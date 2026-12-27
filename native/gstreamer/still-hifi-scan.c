#include "still-hifi-scan.h"
#include "gst-media-source.h"
#include "still-dop-guard.h"
#include "still-pcm-filter.h"

#include <gst/app/gstappsink.h>
#include <gst/app/gstappsrc.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#ifdef _WIN32
#include "still-dsd-win.h"
#include <fcntl.h>
#include <io.h>
#endif

#define SCAN_CHANNELS 8
#define SCAN_BUFFER_BYTES (16u * 1024 * 1024)
#define SCAN_MAX_SECONDS (2 * 60 * 60)
#define SCAN_MAX_FRAMES G_GUINT64_CONSTANT(400000000)
#define SCAN_MAX_FILE_BYTES G_GUINT64_CONSTANT(8589934592)
#define SCAN_WAIT (100 * GST_MSECOND)

typedef struct {
  GstElement *pipeline;
  GstAppSrc *input;
  GstAppSink *output;
  GThread *drain;
  guint64 frames_in;
  gint stopping;
  const gchar *error; /* Read only after the drain thread has finished. */
} ScanResampler;

typedef struct {
  guint64 start_ns;
  gint64 stop_ns;
  guint64 start;
  guint64 end;
  guint64 inspect_end;
  guint64 decoded;
  StillMediaPcm pcm;
  GstAudioInfo info;
  guint target_rate;
  ScanResampler src;
  gboolean formatted;
  gboolean filter_active;
  gboolean has_deemphasis;
  gint peq_count;
  guint64 checkpoint_stride;
  guint checkpoint_count;
  StillPcmBiquad deemphasis;
  StillPcmBiquad peq[STILL_PCM_FILTER_MAX_BANDS];
  StillPcmBiquadState deemph_state[SCAN_CHANNELS];
  StillPcmBiquadState peq_state[SCAN_CHANNELS * STILL_PCM_FILTER_MAX_BANDS];
  GString *checkpoints;
  gchar *peq_spec;
} Scan;

static gboolean
parse_integer(const gchar *value, gint64 min, gint64 max, gint64 *result)
{
  return value && g_ascii_string_to_signed(value, 10, min, max, result, NULL);
}

static gboolean
valid_witness(const gchar *witness)
{
  gchar **parts = g_strsplit(witness, ":", 6);
  gboolean valid = g_strv_length(parts) == 5;
  guint64 field;
  gint64 stamp;
  if (valid) {
    valid = g_ascii_string_to_unsigned(parts[0], 10, 0, G_MAXUINT64, &field, NULL) &&
        g_ascii_string_to_unsigned(parts[1], 10, 1, G_MAXUINT64, &field, NULL) &&
        g_ascii_string_to_unsigned(parts[2], 10, 1, SCAN_MAX_FILE_BYTES, &field, NULL) &&
        parse_integer(parts[3], G_MININT64, G_MAXINT64, &stamp) &&
        parse_integer(parts[4], G_MININT64, G_MAXINT64, &stamp);
  }
  g_strfreev(parts);
  return valid;
}

static void
link_audio(GstElement *decoder, GstPad *pad, gpointer data)
{
  GstCaps *caps = gst_pad_get_current_caps(pad);
  (void) decoder;
  if (caps && !gst_caps_is_empty(caps) &&
      gst_structure_has_name(gst_caps_get_structure(caps, 0), "audio/x-raw")) {
    GstPad *sink_pad = gst_element_get_static_pad(GST_ELEMENT(data), "sink");
    if (!gst_pad_is_linked(sink_pad))
      (void) gst_pad_link(pad, sink_pad);
    gst_object_unref(sink_pad);
  }
  if (caps)
    gst_caps_unref(caps);
}

static const gchar *
position_name(GstAudioChannelPosition position)
{
  switch (position) {
    case GST_AUDIO_CHANNEL_POSITION_MONO: return "MONO";
    case GST_AUDIO_CHANNEL_POSITION_FRONT_LEFT: return "FL";
    case GST_AUDIO_CHANNEL_POSITION_FRONT_RIGHT: return "FR";
    case GST_AUDIO_CHANNEL_POSITION_FRONT_CENTER: return "FC";
    case GST_AUDIO_CHANNEL_POSITION_LFE1: return "LFE1";
    case GST_AUDIO_CHANNEL_POSITION_LFE2: return "LFE2";
    case GST_AUDIO_CHANNEL_POSITION_REAR_LEFT: return "RL";
    case GST_AUDIO_CHANNEL_POSITION_REAR_RIGHT: return "RR";
    case GST_AUDIO_CHANNEL_POSITION_REAR_CENTER: return "RC";
    case GST_AUDIO_CHANNEL_POSITION_SIDE_LEFT: return "SL";
    case GST_AUDIO_CHANNEL_POSITION_SIDE_RIGHT: return "SR";
    case GST_AUDIO_CHANNEL_POSITION_FRONT_LEFT_OF_CENTER: return "FLC";
    case GST_AUDIO_CHANNEL_POSITION_FRONT_RIGHT_OF_CENTER: return "FRC";
    default: return "UNKNOWN";
  }
}

static const gchar *
set_range(Scan *scan)
{
  const guint rate = scan->pcm.rate;
  const guint64 total = scan->pcm.frames;
  if (!total || rate < 8000 || rate > 768000 || scan->pcm.channels > SCAN_CHANNELS)
    return "UNSUPPORTED_FORMAT";

  scan->start = gst_util_uint64_scale_round(scan->start_ns, rate, GST_SECOND);
  scan->end = scan->stop_ns < 0 ? total :
      gst_util_uint64_scale_round((guint64) scan->stop_ns, rate, GST_SECOND);
  if (scan->start >= scan->end || scan->end > total)
    return "RANGE";
  /* Check enough adjacent words to recognize a carrier even for a short CUE. */
  scan->inspect_end = scan->pcm.format != STILL_MEDIA_PCM_FLOAT &&
      rate >= 176400 && scan->pcm.valid_bits >= 24 ? MIN(total, scan->end + 31) : scan->end;
  if (scan->inspect_end > MIN(SCAN_MAX_FRAMES, (guint64) rate * SCAN_MAX_SECONDS))
    return "LIMIT";
  return NULL;
}

static gboolean
write_format(const Scan *scan, const GstAudioInfo *info)
{
  const StillMediaPcm *pcm = &scan->pcm;
  const gboolean float_pcm = GST_AUDIO_INFO_IS_FLOAT(info);
  const gboolean resampled = scan->target_rate != scan->pcm.rate;
  const gchar *container_bits = pcm->format == STILL_MEDIA_PCM_FLAC ? "null" : NULL;
  const gchar *significand = float_pcm ? (pcm->valid_bits == 32 ? "24" : "53") : "null";
  guint major, minor, micro, nano;
  gst_version(&major, &minor, &micro, &nano);
  gchar bits[4];
  if (!container_bits) {
    g_snprintf(bits, sizeof(bits), "%u", pcm->container_bits);
    container_bits = bits;
  }
  if (fprintf(stdout,
      "{\"source\":{\"container\":\"%s\",\"sampleType\":\"%s\",\"rate\":%u,\"channels\":%u,"
      "\"validBits\":%u,\"containerBits\":%s,\"significandBits\":%s,\"decodedFormat\":\"%s\",\"decodedBits\":%d,"
      "\"channelMask\":%u,\"totalFrames\":%" G_GUINT64_FORMAT ",\"layout\":[",
      pcm->format == STILL_MEDIA_PCM_FLAC ? "flac" : "wave",
      float_pcm ? "float" : "integer", pcm->rate, pcm->channels,
      pcm->valid_bits, container_bits, significand, GST_AUDIO_INFO_NAME(info), GST_AUDIO_INFO_WIDTH(info),
      pcm->channel_mask, pcm->frames) < 0)
    return FALSE;

  for (guint i = 0; i < pcm->channels; i++) {
    if (fprintf(stdout, "%s\"%s\"", i ? "," : "", position_name(info->position[i])) < 0)
      return FALSE;
  }
  return fprintf(stdout,
      "]},\"range\":{\"startFrame\":%" G_GUINT64_FORMAT ",\"endFrame\":%" G_GUINT64_FORMAT
      ",\"frames\":%" G_GUINT64_FORMAT "},\"streamFormat\":\"%s\",\"streamRate\":%u,\"gstreamer\":\"%u.%u.%u\"}\n",
      scan->start, scan->end, scan->end - scan->start,
      float_pcm || resampled || scan->filter_active ? "F64LE" : "S32LE",
      scan->target_rate,
      major, minor, micro) >= 0 && fflush(stdout) == 0;
}

static gpointer
drain_resampler(gpointer data)
{
  Scan *scan = data;
  ScanResampler *src = &scan->src;
  GstBus *bus = gst_element_get_bus(src->pipeline);
  while (!g_atomic_int_get(&src->stopping)) {
    GstSample *sample = gst_app_sink_try_pull_sample(src->output, SCAN_WAIT);
    GstMessage *failure = gst_bus_pop_filtered(bus, GST_MESSAGE_ERROR);
    if (failure) {
      gst_message_unref(failure);
      src->error = "SRC";
    } else if (sample) {
      GstAudioInfo info;
      GstBuffer *buffer = gst_sample_get_buffer(sample);
      GstCaps *caps = gst_sample_get_caps(sample);
      GstMapInfo map;
      if (!buffer || !caps || !gst_audio_info_from_caps(&info, caps) ||
          GST_AUDIO_INFO_FORMAT(&info) != GST_AUDIO_FORMAT_F64LE ||
          GST_AUDIO_INFO_LAYOUT(&info) != GST_AUDIO_LAYOUT_INTERLEAVED ||
          GST_AUDIO_INFO_RATE(&info) != (gint) scan->target_rate ||
          GST_AUDIO_INFO_CHANNELS(&info) != (gint) scan->pcm.channels ||
          memcmp(info.position, scan->info.position,
              scan->pcm.channels * sizeof(info.position[0])) != 0 ||
          gst_buffer_get_size(buffer) > SCAN_BUFFER_BYTES ||
          !gst_buffer_map(buffer, &map, GST_MAP_READ)) {
        src->error = "SRC";
      } else {
        if (map.size % (scan->pcm.channels * 8)) {
          src->error = "SRC";
        } else if (scan->filter_active && scan->peq_count > 0) {
          guint8 *filtered = g_malloc(map.size);
          const guint channels = scan->pcm.channels;
          memcpy(filtered, map.data, map.size);
          for (gsize offset = 0; offset < map.size; offset += (gsize) channels * 8u) {
            gdouble frame[SCAN_CHANNELS];
            guint channel;
            for (channel = 0; channel < channels; channel++) {
              const guint64 bits = GST_READ_UINT64_LE(filtered + offset + (gsize) channel * 8u);
              memcpy(&frame[channel], &bits, sizeof(frame[channel]));
            }
            still_pcm_filter_process_frame(scan->peq, scan->peq_count, scan->peq_state, (int) channels, frame);
            for (channel = 0; channel < channels; channel++) {
              guint64 bits;
              memcpy(&bits, &frame[channel], sizeof(bits));
              GST_WRITE_UINT64_LE(filtered + offset + (gsize) channel * 8u, bits);
            }
          }
          if (fwrite(filtered, 1, map.size, stdout) != map.size)
            src->error = "PIPE";
          g_free(filtered);
        } else if (fwrite(map.data, 1, map.size, stdout) != map.size) {
          src->error = "PIPE";
        }
        gst_buffer_unmap(buffer, &map);
      }
    }
    if (sample)
      gst_sample_unref(sample);
    if (src->error || (!sample && gst_app_sink_is_eos(src->output)))
      break;
  }
  if (src->error)
    gst_element_set_state(src->pipeline, GST_STATE_NULL);
  gst_object_unref(bus);
  return NULL;
}

static const gchar *
start_resampler(Scan *scan)
{
  ScanResampler *src = &scan->src;
  GstElement *pipeline = gst_pipeline_new(NULL);
  GstElement *input = gst_element_factory_make("appsrc", NULL);
  GstElement *resample = gst_element_factory_make("audioresample", NULL);
  GstElement *output = gst_element_factory_make("appsink", NULL);
  if (!pipeline || !input || !resample || !output) {
    if (pipeline) gst_object_unref(pipeline);
    if (input) gst_object_unref(input);
    if (resample) gst_object_unref(resample);
    if (output) gst_object_unref(output);
    return "UNAVAILABLE";
  }
  src->pipeline = pipeline;
  src->input = GST_APP_SRC(input);
  src->output = GST_APP_SINK(output);
  GstAudioInfo info;
  gst_audio_info_set_format(&info, GST_AUDIO_FORMAT_F64LE, (gint) scan->pcm.rate,
      (gint) scan->pcm.channels, scan->info.position);
  GstCaps *in_caps = gst_audio_info_to_caps(&info);
  GST_AUDIO_INFO_RATE(&info) = (gint) scan->target_rate;
  GstCaps *out_caps = gst_audio_info_to_caps(&info);
  gst_app_src_set_caps(src->input, in_caps);
  gst_app_sink_set_caps(src->output, out_caps);
  gst_caps_unref(in_caps);
  gst_caps_unref(out_caps);
  g_object_set(input, "format", GST_FORMAT_TIME, "block", TRUE, "max-bytes", (guint64) 131072, NULL);
  g_object_set(resample, "quality", 10, NULL);
  g_object_set(output, "sync", FALSE, "async", FALSE, "max-buffers", 2u,
      "wait-on-eos", TRUE, "enable-last-sample", FALSE, NULL);
  gst_bin_add_many(GST_BIN(pipeline), input, resample, output, NULL);
  if (!gst_element_link_many(input, resample, output, NULL) ||
      gst_element_set_state(pipeline, GST_STATE_PLAYING) == GST_STATE_CHANGE_FAILURE)
    return "SRC";
  src->drain = g_thread_new("still-scan-src", drain_resampler, scan);
  return NULL;
}

static const gchar *
resampler_finish(ScanResampler *src, const gchar *error)
{
  if (!src->pipeline)
    return error;
  if (src->drain) {
    if (!error && gst_app_src_end_of_stream(src->input) != GST_FLOW_OK)
      error = "SRC";
    if (error)
      g_atomic_int_set(&src->stopping, TRUE);
    g_thread_join(src->drain);
    if (!error || (strcmp(error, "SRC") == 0 && src->error))
      error = src->error;
  }
  gst_element_set_state(src->pipeline, GST_STATE_NULL);
  gst_object_unref(src->pipeline);
  return error;
}

static gboolean
emit_frames(Scan *scan, const guint8 *data, gsize size)
{
  if (!size)
    return TRUE;
  ScanResampler *src = &scan->src;
  if (!src->input)
    return fwrite(data, 1, size, stdout) == size;
  GstBuffer *buffer = gst_buffer_new_allocate(NULL, size, NULL);
  if (!buffer)
    return FALSE;
  gst_buffer_fill(buffer, 0, data, size);
  const guint64 begin = src->frames_in;
  src->frames_in += size / (scan->pcm.channels * 8);
  GST_BUFFER_PTS(buffer) = gst_util_uint64_scale(begin, GST_SECOND, scan->pcm.rate);
  GST_BUFFER_DURATION(buffer) = gst_util_uint64_scale(src->frames_in, GST_SECOND, scan->pcm.rate) -
      GST_BUFFER_PTS(buffer);
  GST_BUFFER_OFFSET(buffer) = begin;
  GST_BUFFER_OFFSET_END(buffer) = src->frames_in;
  return gst_app_src_push_buffer(src->input, buffer) == GST_FLOW_OK;
}

static guint32
unpack_word(const guint8 *bytes, guint width, gboolean little_endian)
{
  guint32 word = 0;
  for (guint i = 0; i < width; i++)
    word |= (guint32) bytes[little_endian ? i : width - 1 - i] << (i * 8);
  return word;
}

static gboolean
configure_scan_peq(Scan *scan)
{
  gdouble fc_max = 20000.0;
  const gdouble output_rate = scan->target_rate;
  const gdouble nyquist_cap = 0.45 * output_rate;
  gchar **bands;
  guint count, index;
  gboolean ok;
  if (nyquist_cap < fc_max)
    fc_max = nyquist_cap;
  if (!scan->peq_spec || g_str_equal(scan->peq_spec, "0")) {
    scan->peq_count = 0;
    return TRUE;
  }
  bands = g_strsplit(scan->peq_spec, ";", 12);
  count = g_strv_length(bands);
  ok = count >= 1 && count <= STILL_PCM_FILTER_MAX_BANDS && !strchr(scan->peq_spec, '|');
  for (index = 0; ok && index < count; ++index) {
    gchar **parts = g_strsplit(bands[index], ",", 5);
    gdouble fc = 0.0, gain_db = 0.0, q = 0.0;
    int type = 0;
    if (g_strv_length(parts) != 4)
      ok = FALSE;
    else if (g_str_equal(parts[0], "PK"))
      type = STILL_PCM_FILTER_PK;
    else if (g_str_equal(parts[0], "LS"))
      type = STILL_PCM_FILTER_LS;
    else if (g_str_equal(parts[0], "HS"))
      type = STILL_PCM_FILTER_HS;
    else
      ok = FALSE;
    ok = ok && parts[1] && parts[2] && parts[3];
    if (ok) {
      gchar *end = NULL;
      fc = g_ascii_strtod(parts[1], &end);
      ok = end && *end == '\0';
      end = NULL;
      gain_db = g_ascii_strtod(parts[2], &end);
      ok = ok && end && *end == '\0' && isfinite(fc) && isfinite(gain_db);
      end = NULL;
      q = g_ascii_strtod(parts[3], &end);
      ok = ok && end && *end == '\0' && isfinite(q);
    }
    ok = ok && fc >= 20.0 && fc <= fc_max && gain_db >= -12.0 && gain_db <= 12.0 && q >= 0.25 && q <= 10.0 &&
        still_pcm_filter_design(&scan->peq[index], type, output_rate, fc, gain_db, q) == 0;
    g_strfreev(parts);
  }
  g_strfreev(bands);
  if (ok)
    scan->peq_count = (gint) count;
  return ok;
}

static gboolean
parse_filter_field(Scan *scan, const gchar *encoded)
{
  gsize bytes = 0;
  guchar *raw = encoded ? g_base64_decode(encoded, &bytes) : NULL;
  gchar *text = NULL;
  gchar **parts = NULL;
  gint64 stride = 0;
  gboolean ok = FALSE;
  if (!raw || !bytes || memchr(raw, '\0', bytes) || !g_utf8_validate((const gchar *) raw, (gssize) bytes, NULL))
    goto done;
  text = g_strndup((const gchar *) raw, bytes);
  parts = g_strsplit(text, "|", 4);
  if (g_strv_length(parts) != 3 ||
      (!g_str_equal(parts[0], "none") && !g_str_equal(parts[0], STILL_PCM_DEEMPH_CURVE_ID)) ||
      !parse_integer(parts[2], 0, 400000000, &stride))
    goto done;
  scan->has_deemphasis = g_str_equal(parts[0], STILL_PCM_DEEMPH_CURVE_ID);
  if (scan->has_deemphasis && still_pcm_filter_design_deemphasis(&scan->deemphasis) != 0)
    goto done;
  scan->peq_spec = g_strdup(parts[1]);
  scan->checkpoint_stride = (guint64) stride;
  scan->filter_active = scan->has_deemphasis || !g_str_equal(parts[1], "0") || stride > 0;
  ok = TRUE;
done:
  g_strfreev(parts);
  g_free(text);
  g_free(raw);
  return ok;
}

static const gchar *
remember_checkpoint(Scan *scan, guint64 frame)
{
  gdouble packed[SCAN_CHANNELS * (1 + STILL_PCM_FILTER_MAX_BANDS) * 2];
  const gint deemph_states = scan->has_deemphasis ? (gint) scan->pcm.channels : 0;
  const gint peq_states = scan->peq_count * (gint) scan->pcm.channels;
  gchar *encoded;
  if (scan->checkpoint_count >= 7200)
    return "LIMIT";
  if (deemph_states &&
      still_pcm_filter_export_state(scan->deemph_state, deemph_states, packed) != 0)
    return "INVALID_SAMPLE";
  if (peq_states &&
      still_pcm_filter_export_state(scan->peq_state, peq_states, packed + deemph_states * 2) != 0)
    return "INVALID_SAMPLE";
  encoded = g_base64_encode((const guchar *) packed, (gsize) (deemph_states + peq_states) * 2u * sizeof(gdouble));
  if (!scan->checkpoints)
    scan->checkpoints = g_string_new("[");
  else
    g_string_append_c(scan->checkpoints, ',');
  g_string_append_printf(scan->checkpoints, "{\"frame\":%" G_GUINT64_FORMAT ",\"stateBase64\":\"%s\"}",
      frame, encoded);
  g_free(encoded);
  scan->checkpoint_count++;
  return NULL;
}

static const gchar *
write_frames(Scan *scan, const GstMapInfo *map, guint64 available)
{
  guint8 output[16 * 1024];
  gsize used = 0;
  const GstAudioInfo *info = &scan->info;
  const guint width = (guint) GST_AUDIO_INFO_WIDTH(info) / 8;
  const guint depth = (guint) GST_AUDIO_INFO_DEPTH(info);
  const guint bpf = (guint) GST_AUDIO_INFO_BPF(info);
  const gboolean floating = GST_AUDIO_INFO_IS_FLOAT(info);
  const gboolean msb_first = width > 1 && !GST_AUDIO_INFO_IS_LITTLE_ENDIAN(info);
  const gboolean resampled = scan->target_rate != scan->pcm.rate;
  const gboolean filtering = scan->filter_active;
  const guint bytes_per_sample = floating || resampled || filtering ? 8 : 4;
  const guint bytes_per_frame = bytes_per_sample * scan->pcm.channels;
  const guint32 padding_mask = floating || depth == scan->pcm.valid_bits ? 0 :
      ((guint32) 1 << (depth - scan->pcm.valid_bits)) - 1;
  const guint64 stop = MIN(scan->decoded + available, scan->end);

  for (guint64 cursor = MAX(scan->start, scan->decoded); cursor < stop; cursor++) {
    const guint8 *input = map->data + (gsize) (cursor - scan->decoded) * bpf;
    guint8 *frame = output + used;
    if (filtering) {
      gdouble samples[SCAN_CHANNELS];
      const gchar *checkpoint_error = NULL;
      for (guint channel = 0; channel < scan->pcm.channels; channel++) {
        const guint8 *sample_in = input + (gsize) channel * width;
        if (floating) {
          if (width == 4) {
            const guint32 bits = unpack_word(sample_in, width, !msb_first);
            gfloat sample;
            memcpy(&sample, &bits, sizeof(sample));
            samples[channel] = sample;
          } else {
            const guint64 bits = msb_first ? GST_READ_UINT64_BE(sample_in) : GST_READ_UINT64_LE(sample_in);
            memcpy(&samples[channel], &bits, sizeof(samples[channel]));
          }
        } else {
          guint32 word = unpack_word(sample_in, width, !msb_first);
          gint32 signed_word;
          if (padding_mask && (word & padding_mask) != 0)
            return "INVALID_PADDING";
          if (!GST_AUDIO_INFO_IS_SIGNED(info))
            word ^= (guint32) 1 << (depth - 1);
          word <<= 32 - depth;
          memcpy(&signed_word, &word, sizeof(word));
          samples[channel] = (gdouble) signed_word / 2147483648.0;
        }
        if (!isfinite(samples[channel]) || fabs(samples[channel]) > 1e6)
          return "INVALID_SAMPLE";
      }
      if (!resampled && scan->checkpoint_stride &&
          (cursor - scan->start) % scan->checkpoint_stride == 0 &&
          (checkpoint_error = remember_checkpoint(scan, cursor)))
        return checkpoint_error;
      if (scan->has_deemphasis)
        still_pcm_filter_process_frame(&scan->deemphasis, 1, scan->deemph_state, (int) scan->pcm.channels, samples);
      if (!resampled && scan->peq_count > 0)
        still_pcm_filter_process_frame(scan->peq, scan->peq_count, scan->peq_state, (int) scan->pcm.channels, samples);
      for (guint channel = 0; channel < scan->pcm.channels; channel++) {
        guint64 bits;
        memcpy(&bits, &samples[channel], sizeof(bits));
        GST_WRITE_UINT64_LE(frame + channel * 8, bits);
      }
      used += bytes_per_frame;
      if (used > sizeof(output) - bytes_per_frame) {
        if (!emit_frames(scan, output, used))
          return resampled ? "SRC" : "PIPE";
        used = 0;
      }
      continue;
    }

    for (guint channel = 0; channel < scan->pcm.channels; channel++, input += width) {
      if (floating) {
        gdouble value;
        if (width == 4) {
          const guint32 bits = unpack_word(input, width, !msb_first);
          gfloat sample;
          memcpy(&sample, &bits, sizeof(sample));
          value = sample;
        } else {
          const guint64 bits = msb_first ? GST_READ_UINT64_BE(input) : GST_READ_UINT64_LE(input);
          memcpy(&value, &bits, sizeof(value));
        }
        /* Keep sums and finite JSON representable while allowing real float overs. */
        if (!isfinite(value) || fabs(value) > 1e6)
          return "INVALID_SAMPLE";
        guint64 bits;
        memcpy(&bits, &value, sizeof(bits));
        GST_WRITE_UINT64_LE(frame + channel * 8, bits);
      } else {
        guint32 word = unpack_word(input, width, !msb_first);
        if (padding_mask && (word & padding_mask) != 0)
          return "INVALID_PADDING";
        if (!GST_AUDIO_INFO_IS_SIGNED(info))
          word ^= (guint32) 1 << (depth - 1);
        word <<= 32 - depth;
        if (resampled) {
          gint32 signed_word;
          guint64 bits;
          memcpy(&signed_word, &word, sizeof(word));
          const gdouble value = (gdouble) signed_word / 2147483648.0;
          memcpy(&bits, &value, sizeof(bits));
          GST_WRITE_UINT64_LE(frame + channel * 8, bits);
        } else {
          GST_WRITE_UINT32_LE(frame + channel * 4, word);
        }
      }
    }
    used += bytes_per_frame;
    if (used > sizeof(output) - bytes_per_frame) {
      if (!emit_frames(scan, output, used))
        return resampled ? "SRC" : "PIPE";
      used = 0;
    }
  }
  return emit_frames(scan, output, used) ? NULL : resampled ? "SRC" : "PIPE";
}

static const gchar *
consume_sample(Scan *scan, GstSample *sample)
{
  GstAudioInfo info;
  GstMapInfo map;
  GstBuffer *buffer = gst_sample_get_buffer(sample);
  GstCaps *caps = gst_sample_get_caps(sample);
  if (!buffer || !caps || !gst_audio_info_from_caps(&info, caps) ||
      !still_media_pcm_matches(&scan->pcm, &info) ||
      GST_AUDIO_INFO_LAYOUT(&info) != GST_AUDIO_LAYOUT_INTERLEAVED)
    return "UNSUPPORTED_FORMAT";

  if (!scan->formatted) {
    scan->info = info;
    if (!write_format(scan, &info))
      return "PIPE";
    if (scan->target_rate != scan->pcm.rate) {
      const gchar *error = start_resampler(scan);
      if (error)
        return error;
    }
    scan->formatted = TRUE;
  } else if (!gst_audio_info_is_equal(&scan->info, &info)) {
    return "FORMAT_CHANGED";
  }

  const guint bpf = (guint) GST_AUDIO_INFO_BPF(&info);
  const gsize size = gst_buffer_get_size(buffer);
  if (!bpf || size % bpf != 0 || size > SCAN_BUFFER_BYTES)
    return "DECODE";
  if (GST_BUFFER_FLAG_IS_SET(buffer, GST_BUFFER_FLAG_CORRUPTED | GST_BUFFER_FLAG_GAP) ||
      (scan->decoded && GST_BUFFER_FLAG_IS_SET(buffer, GST_BUFFER_FLAG_DISCONT)) ||
      !GST_BUFFER_PTS_IS_VALID(buffer) ||
      gst_util_uint64_scale_round(GST_BUFFER_PTS(buffer), scan->pcm.rate, GST_SECOND) != scan->decoded)
    return "DISCONTINUITY";
  const guint64 frames = size / bpf;
  if (frames > scan->pcm.frames - scan->decoded)
    return "DECODE";
  if (!gst_buffer_map(buffer, &map, GST_MAP_READ))
    return "DECODE";
  const gchar *error = write_frames(scan, &map, frames);
  gst_buffer_unmap(buffer, &map);
  scan->decoded += frames;
  return error;
}

static const gchar *
consume_pipeline(GstElement *pipeline, GstAppSink *sink, GstBus *bus, Scan *scan)
{
  if (gst_element_set_state(pipeline, GST_STATE_PLAYING) == GST_STATE_CHANGE_FAILURE)
    return "DECODE";
  const gint64 deadline = g_get_monotonic_time() + 600 * G_USEC_PER_SEC;
  while (g_get_monotonic_time() < deadline) {
    GstSample *sample = gst_app_sink_try_pull_sample(sink, SCAN_WAIT);
    GstMessage *failure = gst_bus_pop_filtered(bus, GST_MESSAGE_ERROR);
    const gchar *error = NULL;
    if (failure) {
      GError *detail = NULL;
      gst_message_parse_error(failure, &detail, NULL);
      if (detail && detail->domain == STILL_DOP_GUARD_ERROR)
        error = detail->code == STILL_DOP_GUARD_MALFORMED ? "DOP_MALFORMED" : "DSD";
      else
        error = detail && detail->domain == GST_RESOURCE_ERROR ? "FILE_CHANGED" : "DECODE";
      g_clear_error(&detail);
      gst_message_unref(failure);
    } else if (sample) {
      error = consume_sample(scan, sample);
    }
    if (sample)
      gst_sample_unref(sample);
    if (error)
      return error;
    if (scan->decoded >= scan->inspect_end && scan->inspect_end < scan->pcm.frames)
      return NULL;
    if (!sample && gst_app_sink_is_eos(sink))
      return scan->decoded == scan->pcm.frames && scan->formatted ? NULL : "DECODE";
  }
  return "TIMEOUT";
}

static const gchar *
run_scan(const gchar *uri, const gchar *witness, Scan *scan)
{
  gchar *path = g_filename_from_uri(uri, NULL, NULL);
  if (!path)
    return "REQUEST";
#ifdef _WIN32
  const StillDsdProbe probe = still_dsd_win_probe(path, NULL, NULL);
  g_free(path);
  if (probe != STILL_DSD_PROBE_PCM)
    return probe == STILL_DSD_PROBE_DSD ? "DSD" : "SOURCE_PROBE";
#else
  const gboolean dsd_suffix = still_dop_guard_is_dsd_source(path, NULL, 0);
  g_free(path);
  if (dsd_suffix)
    return "DSD";
#endif
  GstElement *pipeline = gst_pipeline_new(NULL);
  GstElement *decoder = gst_element_factory_make("uridecodebin", NULL);
  GstElement *guard = still_dop_guard_new();
  GstElement *sink = gst_element_factory_make("appsink", NULL);
  if (!pipeline || !decoder || !guard || !sink) {
    if (pipeline) gst_object_unref(pipeline);
    if (decoder) gst_object_unref(decoder);
    if (guard) gst_object_unref(guard);
    if (sink) gst_object_unref(sink);
    return "UNAVAILABLE";
  }

  gst_bin_add_many(GST_BIN(pipeline), decoder, guard, sink, NULL);
  GstBus *bus = gst_element_get_bus(pipeline);
  GstCaps *caps = gst_caps_from_string("audio/x-raw");
  g_object_set(decoder, "caps", caps, "expose-all-streams", FALSE, NULL);
  gst_caps_unref(caps);
  g_object_set(sink, "sync", FALSE, "async", FALSE, "max-buffers", 2u,
      "wait-on-eos", TRUE, "enable-last-sample", FALSE, NULL);
  g_signal_connect(decoder, "pad-added", G_CALLBACK(link_audio), guard);

  GError *detail = NULL;
  const gchar *error;
  if (!gst_element_link(guard, sink)) {
    error = "UNAVAILABLE";
  } else if (!still_media_source_bind(decoder, uri, witness, &scan->pcm, &detail)) {
    error = (detail && detail->domain == STILL_DOP_GUARD_ERROR) ? "DSD" : "FILE_CHANGED";
    g_clear_error(&detail);
  } else if (scan->pcm.format == STILL_MEDIA_PCM_UNKNOWN) {
    /* The same pinned handle supplies the header and appsrc. The RIFF/FLAC
     * allowlist excludes DSF/DFF signatures even under a disguised suffix. */
    error = "UNSUPPORTED_FORMAT";
  } else {
    if (!scan->target_rate)
      scan->target_rate = scan->pcm.rate;
    still_pcm_filter_enable_denormal_flush();
    error = set_range(scan);
    if (!error && scan->filter_active && !configure_scan_peq(scan))
      error = "REQUEST";
    if (!error &&
        gst_util_uint64_scale_ceil(scan->end - scan->start, scan->target_rate, scan->pcm.rate) > SCAN_MAX_FRAMES)
      error = "LIMIT";
    if (!error && scan->filter_active) {
      const guint64 frames = scan->end - scan->start;
      if (scan->pcm.channels == 0 || scan->pcm.channels > SCAN_CHANNELS)
        error = "UNSUPPORTED_FORMAT";
      else if (scan->has_deemphasis && (scan->pcm.rate != 44100 || scan->pcm.channels != 2))
        error = "REQUEST";
      else if (scan->checkpoint_stride && scan->target_rate == scan->pcm.rate &&
          frames / scan->checkpoint_stride + 1u > 7200u)
        error = "LIMIT";
    }
    if (!error)
      error = consume_pipeline(pipeline, GST_APP_SINK(sink), bus, scan);
    if (!error && scan->filter_active && scan->checkpoint_stride && scan->target_rate == scan->pcm.rate) {
      if (!scan->checkpoints)
        scan->checkpoints = g_string_new("[");
      g_string_append_c(scan->checkpoints, ']');
      if (fprintf(stdout, "\n{\"checkpoints\":%s}\n", scan->checkpoints->str) < 0)
        error = "PIPE";
    }
  }
  gst_element_set_state(pipeline, GST_STATE_NULL);
  gst_object_unref(bus);
  gst_object_unref(pipeline);
  return resampler_finish(&scan->src, error);
}

int
still_hifi_scan_main(void)
{
  gchar line[16384];
  Scan scan = {0};
  const gchar *error = "REQUEST";
#ifdef _WIN32
  if (_setmode(_fileno(stdout), _O_BINARY) == -1)
    return 1;
#endif
  if (fgets(line, sizeof(line), stdin) && g_str_has_suffix(line, "\n")) {
    g_strchomp(line);
    gchar **fields = g_strsplit(line, "\t", 7);
    const guint field_count = g_strv_length(fields);
    gint64 start_ns, target_rate;
    if ((field_count == 5 || field_count == 6) && g_str_has_prefix(fields[0], "file:///") &&
        valid_witness(fields[1]) && parse_integer(fields[2], 0, G_GINT64_CONSTANT(9007199254740991), &start_ns) &&
        parse_integer(fields[3], -1, G_GINT64_CONSTANT(9007199254740991), &scan.stop_ns) &&
        (scan.stop_ns == -1 || scan.stop_ns > start_ns) &&
        parse_integer(fields[4], 0, 768000, &target_rate) && (target_rate == 0 || target_rate >= 8000)) {
      scan.start_ns = (guint64) start_ns;
      scan.target_rate = (guint) target_rate;
      if (field_count == 6 && !parse_filter_field(&scan, fields[5])) {
        error = "REQUEST";
      } else if (gst_init_check(NULL, NULL, NULL)) {
#ifdef _WIN32
        /* This process serves one scan. Retire idle workers before Windows
         * starts unloading DLLs, even when a bounded range ends before EOS. */
        g_thread_pool_set_max_unused_threads(0);
#endif
        error = run_scan(fields[0], fields[1], &scan);
#ifdef _WIN32
        gst_deinit();
#endif
      } else {
        error = "UNAVAILABLE";
      }
    }
    g_strfreev(fields);
  }
  if (scan.checkpoints)
    g_string_free(scan.checkpoints, TRUE);
  g_free(scan.peq_spec);
  if (!error && fflush(stdout) != 0)
    error = "PIPE";
  if (error) {
    fprintf(stderr, "STILL_HIFI_V1 %s\n", error);
    return 1;
  }
  return 0;
}
