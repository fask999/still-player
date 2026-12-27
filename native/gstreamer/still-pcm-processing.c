#include "still-pcm-processing.h"

#include <gst/audio/audio.h>
#include <math.h>
#include <string.h>

#define MAX_PCM_RATE 768000u
#define SRC_QUALITY 10
#define PEAK_MEASUREMENT_MARGIN_DB 0.3
#define QUANTIZATION_MARGIN (6.0 / 128.0)

typedef enum {
    PCM_INVALID_PLAN = 1,
    PCM_DEVICE_CHANGED,
    PCM_ROUTE_UNSUPPORTED,
    PCM_SOURCE_CHANGED,
    PCM_RANGE_UNVERIFIED,
    PCM_OUTPUT_NEGOTIATION_FAILED,
    PCM_TARGET_OPEN_UNVERIFIED,
    PCM_TARGET_RATE_MISMATCH,
    PCM_PRECISION_UNSUPPORTED,
    PCM_PEAK_EVIDENCE_MISMATCH,
    PCM_INVALID_SAMPLE
} PcmError;

struct StillPcmProcessing {
    GstElement *bin;
    GstElement *native_sink;
    GstPad *endpoint_pad;
    GstPad *resampler_src;
    GstPad *stage_pads[3];
    gulong stage_probes[3];
    gulong endpoint_probe;
    StillPcmEndpointRead endpoint_read;
    GMutex lock;
    StillPcmStats stats;
    GstAudioInfo source_info;
    guint source_rate;
    guint output_rate;
    guint verified_source_bits;
    gdouble gain;
    gdouble sample_ceiling;
    gboolean preserve;
    gboolean failed;
    gboolean require_range;
    gboolean primed_range;
    gint64 expected_start_ns;
    gint64 expected_stop_ns;
    gboolean filter_plan;
    gboolean has_deemphasis;
    gboolean filter_ready;
    gboolean checkpoint_set;
    StillPcmBiquad deemphasis;
    StillPcmBiquad peq[STILL_PCM_FILTER_MAX_BANDS];
    gint peq_count;
    gint filter_channels;
    StillPcmBiquadState deemph_state[STILL_PCM_FILTER_MAX_CHANNELS];
    StillPcmBiquadState peq_state[STILL_PCM_FILTER_MAX_CHANNELS * STILL_PCM_FILTER_MAX_BANDS];
    gchar *plan_digest;
    guint64 checkpoint_frame;
    guint64 target_frame;
    guint64 warmup_left;
    gdouble *checkpoint_state;
    gint checkpoint_doubles;
};

static GQuark pcm_error_domain(void)
{
    return g_quark_from_static_string("still-pcm-processing");
}

const gchar *still_pcm_error_code(const GError *error)
{
    if (!error || error->domain != pcm_error_domain())
        return NULL;
    switch ((PcmError) error->code) {
        case PCM_INVALID_PLAN: return "PCM_INVALID_PLAN";
        case PCM_DEVICE_CHANGED: return "PCM_DEVICE_CHANGED";
        case PCM_ROUTE_UNSUPPORTED: return "PCM_ROUTE_UNSUPPORTED";
        case PCM_SOURCE_CHANGED: return "PCM_SOURCE_CHANGED";
        case PCM_RANGE_UNVERIFIED: return "PCM_RANGE_UNVERIFIED";
        case PCM_OUTPUT_NEGOTIATION_FAILED: return "PCM_OUTPUT_NEGOTIATION_FAILED";
        case PCM_TARGET_OPEN_UNVERIFIED: return "PCM_TARGET_OPEN_UNVERIFIED";
        case PCM_TARGET_RATE_MISMATCH: return "PCM_TARGET_RATE_MISMATCH";
        case PCM_PRECISION_UNSUPPORTED: return "PCM_PRECISION_UNSUPPORTED";
        case PCM_PEAK_EVIDENCE_MISMATCH: return "PCM_PEAK_EVIDENCE_MISMATCH";
        case PCM_INVALID_SAMPLE: return "PCM_INVALID_SAMPLE";
    }
    return NULL;
}

static void set_pcm_error(GError **error, PcmError code, const gchar *message)
{
    g_set_error_literal(error, pcm_error_domain(), (gint) code, message);
}

static GstPadProbeReturn reject_pcm(StillPcmProcessing *processing, PcmError code, const gchar *message)
{
    g_mutex_lock(&processing->lock);
    const gboolean first = !processing->failed;
    processing->failed = TRUE;
    g_mutex_unlock(&processing->lock);
    if (first) {
        GError *error = NULL;
        set_pcm_error(&error, code, message);
        gst_element_post_message(processing->bin, gst_message_new_error(GST_OBJECT(processing->bin), error, NULL));
        g_error_free(error);
    }
    return GST_PAD_PROBE_DROP;
}

static gboolean valid_device(const gchar *id, gsize bytes)
{
    if (bytes <= 7 || bytes > 1024 || strncmp(id, "wasapi:", 7) ||
        !g_utf8_validate(id, (gssize) bytes, NULL) || strstr(id, "\xef\xbf\xbd"))
        return FALSE;
    for (gsize i = 0; i < bytes; ++i) {
        const guint8 byte = (guint8) id[i];
        if (byte < 0x20u || byte == 0x7fu)
            return FALSE;
    }
    return TRUE;
}

static gchar *decode_device(const gchar *wire)
{
    gsize bytes = 0;
    guchar *raw = g_base64_decode(wire, &bytes);
    gchar *device = g_strndup((const gchar *) raw, bytes);
    gchar *encoded = g_base64_encode(raw, bytes);
    if (strlen(device) != bytes || !valid_device(device, bytes) || !g_str_equal(wire, encoded))
        g_clear_pointer(&device, g_free);
    g_free(encoded);
    g_free(raw);
    return device;
}

static gboolean parse_rate(const gchar *value, guint *rate)
{
    if (!*value || (value[0] == '0' && value[1]) || strspn(value, "0123456789") != strlen(value))
        return FALSE;
    const guint64 parsed = g_ascii_strtoull(value, NULL, 10);
    if (parsed > MAX_PCM_RATE)
        return FALSE;
    *rate = (guint) parsed;
    return TRUE;
}

static gboolean parse_number(const gchar *text, gdouble *value)
{
    if (!*text || strspn(text, "0123456789-+.eE") != strlen(text))
        return FALSE;
    gchar *end = NULL;
    *value = g_ascii_strtod(text, &end);
    return end != text && *end == '\0' && isfinite(*value);
}

static gdouble amplitude(gdouble decibels)
{
    return pow(10.0, decibels / 20.0);
}

static gboolean hex64(const gchar *text)
{
    return text && strlen(text) == 64 && strspn(text, "0123456789abcdef") == 64;
}

static gboolean valid_filter_plan(const StillPcmPlan *plan)
{
    const guint output_rate = plan->target_rate ? plan->target_rate : plan->source_rate;
    const gdouble limit = amplitude(plan->ceiling_dbtp - PEAK_MEASUREMENT_MARGIN_DB) - QUANTIZATION_MARGIN;
    StillPcmBiquad again;
    gint band;
    if (!plan->source_rate || plan->source_rate > MAX_PCM_RATE || !output_rate || output_rate > MAX_PCM_RATE ||
        plan->target_rate > MAX_PCM_RATE || !isfinite(plan->gain) || plan->gain <= 0.0 || plan->gain > 100000.0 ||
        !isfinite(plan->preamp_db) || plan->preamp_db < -24.0 || plan->preamp_db > 0.0 ||
        !isfinite(plan->ceiling_dbtp) || plan->ceiling_dbtp < -20.0 || plan->ceiling_dbtp > -1.0 ||
        (plan->loudness != STILL_PCM_LOUDNESS_OFF && plan->loudness != STILL_PCM_LOUDNESS_TRACK &&
         plan->loudness != STILL_PCM_LOUDNESS_ALBUM) ||
        plan->peq_count < 0 || plan->peq_count > STILL_PCM_FILTER_MAX_BANDS || !plan->plan_digest || !hex64(plan->plan_digest))
        return FALSE;
    if (plan->has_deemphasis) {
        if (plan->source_rate != 44100 || !still_pcm_filter_poles_stable(&plan->deemphasis) ||
            still_pcm_filter_design_deemphasis(&again) != 0 ||
            memcmp(&again, &plan->deemphasis, sizeof(again)) != 0)
            return FALSE;
    }
    for (band = 0; band < plan->peq_count; ++band) {
        if (!still_pcm_filter_poles_stable(&plan->peq[band]))
            return FALSE;
    }
    if (!(limit > 0.0))
        return FALSE;
    if (plan->silent_peak)
        return plan->gain <= 1.0;
    if (!isfinite(plan->measured_dbtp) || plan->measured_dbtp < -180.0 || plan->measured_dbtp > 120.0)
        return FALSE;
    return amplitude(plan->measured_dbtp) * plan->gain <= limit * (1.0 + 1.e-12);
}

static gboolean valid_parameters(const StillPcmPlan *plan)
{
    if (plan->filter_plan)
        return valid_filter_plan(plan);
    if (!plan->source_rate || plan->source_rate > MAX_PCM_RATE || plan->target_rate > MAX_PCM_RATE ||
        plan->target_rate == plan->source_rate || !isfinite(plan->gain) || plan->gain <= 0 || plan->gain > 100000.0)
        return FALSE;
    if (plan->loudness == STILL_PCM_LOUDNESS_OFF)
        return plan->target_rate && plan->gain == 1.0 && plan->ceiling_dbtp == 0.0 && plan->measured_dbtp == 0.0;
    if ((plan->loudness != STILL_PCM_LOUDNESS_TRACK && plan->loudness != STILL_PCM_LOUDNESS_ALBUM) ||
        !isfinite(plan->ceiling_dbtp) || plan->ceiling_dbtp < -20.0 || plan->ceiling_dbtp > 0.0 ||
        !isfinite(plan->measured_dbtp) || plan->measured_dbtp < -180.0 || plan->measured_dbtp > 120.0)
        return FALSE;
    const gdouble limit = amplitude(plan->ceiling_dbtp - PEAK_MEASUREMENT_MARGIN_DB) - QUANTIZATION_MARGIN;
    return amplitude(plan->measured_dbtp) * plan->gain <= limit * (1.0 + 1.e-12);
}

static gboolean parse_peq_spec(const gchar *spec, gdouble output_rate, StillPcmBiquad *out, gint *count)
{
    gdouble fc_max = 20000.0;
    const gdouble nyquist_cap = 0.45 * output_rate;
    gchar **bands;
    guint band_count, index;
    gboolean ok;
    if (nyquist_cap < fc_max)
        fc_max = nyquist_cap;
    if (g_str_equal(spec, "0")) {
        *count = 0;
        return TRUE;
    }
    if (!*spec || strchr(spec, '|'))
        return FALSE;
    bands = g_strsplit(spec, ";", 12);
    band_count = g_strv_length(bands);
    ok = band_count >= 1 && band_count <= STILL_PCM_FILTER_MAX_BANDS;
    for (index = 0; ok && index < band_count; ++index) {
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
        ok = ok && parse_number(parts[1], &fc) && parse_number(parts[2], &gain_db) && parse_number(parts[3], &q) &&
            fc >= 20.0 && fc <= fc_max && gain_db >= -12.0 && gain_db <= 12.0 && q >= 0.25 && q <= 10.0 &&
            still_pcm_filter_design(&out[index], type, output_rate, fc, gain_db, q) == 0;
        g_strfreev(parts);
    }
    g_strfreev(bands);
    if (ok)
        *count = (gint) band_count;
    return ok;
}

static gboolean digest_matches(gchar **parts)
{
    gchar *saved = parts[11];
    gchar *joined;
    gchar *material;
    gchar *digest;
    gboolean ok;
    parts[11] = NULL;
    joined = g_strjoinv("|", parts);
    parts[11] = saved;
    material = g_strconcat("still-pcm-plan-v2|", joined, NULL);
    digest = g_compute_checksum_for_string(G_CHECKSUM_SHA256, material, -1);
    ok = digest && hex64(saved) && g_str_equal(digest, saved);
    g_free(digest);
    g_free(material);
    g_free(joined);
    return ok;
}

static gboolean parse_plan_v2(const gchar *wire, StillPcmPlan *plan, GError **error)
{
    StillPcmPlan parsed = {0};
    gchar **parts = g_strsplit(wire, "|", 13);
    gdouble output_rate = 0.0;
    gboolean ok = FALSE;
    if (parts && g_strv_length(parts) == 12 && g_str_equal(parts[0], "2") && digest_matches(parts)) {
        parsed.filter_plan = TRUE;
        parsed.device_id = decode_device(parts[1]);
        parsed.deemphasis_id = g_strdup(parts[4]);
        parsed.peq_spec = g_strdup(parts[5]);
        parsed.plan_digest = g_strdup(parts[11]);
        if (g_str_equal(parts[7], "track"))
            parsed.loudness = STILL_PCM_LOUDNESS_TRACK;
        else if (g_str_equal(parts[7], "album"))
            parsed.loudness = STILL_PCM_LOUDNESS_ALBUM;
        parsed.silent_peak = g_str_equal(parts[10], "silent");
        parsed.has_deemphasis = g_str_equal(parts[4], STILL_PCM_DEEMPH_CURVE_ID);
        ok = parsed.device_id && parsed.plan_digest &&
            (parsed.loudness != STILL_PCM_LOUDNESS_OFF || g_str_equal(parts[7], "off")) &&
            (g_str_equal(parts[4], "none") || parsed.has_deemphasis) &&
            parse_rate(parts[2], &parsed.source_rate) && parse_rate(parts[3], &parsed.target_rate) &&
            parse_number(parts[6], &parsed.preamp_db) && parse_number(parts[8], &parsed.gain) &&
            parse_number(parts[9], &parsed.ceiling_dbtp) &&
            (parsed.silent_peak || parse_number(parts[10], &parsed.measured_dbtp));
        output_rate = parsed.target_rate ? (gdouble) parsed.target_rate : (gdouble) parsed.source_rate;
        if (ok && parsed.has_deemphasis)
            ok = parsed.source_rate == 44100 && still_pcm_filter_design_deemphasis(&parsed.deemphasis) == 0;
        if (ok)
            ok = parse_peq_spec(parts[5], output_rate, parsed.peq, &parsed.peq_count) && valid_filter_plan(&parsed);
    }
    g_strfreev(parts);
    if (ok) {
        still_pcm_plan_clear(plan);
        *plan = parsed;
    } else {
        still_pcm_plan_clear(&parsed);
        set_pcm_error(error, PCM_INVALID_PLAN, "The PCM processing plan is invalid or exceeds the measured peak ceiling.");
    }
    return ok;
}

gboolean still_pcm_plan_parse(const gchar *wire, StillPcmPlan *plan, GError **error)
{
    if (wire && wire[0] == '2' && strlen(wire) <= 2048)
        return parse_plan_v2(wire, plan, error);

    StillPcmPlan parsed = {0};
    gchar **parts = wire && strlen(wire) <= 2048 ? g_strsplit(wire, "|", 9) : NULL;
    gboolean ok = FALSE;
    if (parts && g_strv_length(parts) == 8 && g_str_equal(parts[0], "1")) {
        parsed.device_id = decode_device(parts[1]);
        if (g_str_equal(parts[4], "track"))
            parsed.loudness = STILL_PCM_LOUDNESS_TRACK;
        else if (g_str_equal(parts[4], "album"))
            parsed.loudness = STILL_PCM_LOUDNESS_ALBUM;
        ok = parsed.device_id &&
            (parsed.loudness != STILL_PCM_LOUDNESS_OFF || g_str_equal(parts[4], "off")) &&
            parse_rate(parts[2], &parsed.source_rate) && parse_rate(parts[3], &parsed.target_rate) &&
            parse_number(parts[5], &parsed.gain) && parse_number(parts[6], &parsed.ceiling_dbtp) &&
            parse_number(parts[7], &parsed.measured_dbtp) && valid_parameters(&parsed);
    }
    g_strfreev(parts);
    if (ok) {
        still_pcm_plan_clear(plan);
        *plan = parsed;
    } else {
        still_pcm_plan_clear(&parsed);
        set_pcm_error(error, PCM_INVALID_PLAN, "The PCM processing plan is invalid or exceeds the measured peak ceiling.");
    }
    return ok;
}

void still_pcm_plan_clear(StillPcmPlan *plan)
{
    g_free(plan->device_id);
    g_free(plan->deemphasis_id);
    g_free(plan->peq_spec);
    g_free(plan->plan_digest);
    *plan = (StillPcmPlan) {0};
}

static gboolean prepare_filter_state(StillPcmProcessing *processing, guint channels)
{
    const gint sections = (processing->has_deemphasis ? 1 : 0) + processing->peq_count;
    const gint expected = still_pcm_filter_state_doubles((int) channels, sections);
    if (channels == 0 || channels > STILL_PCM_FILTER_MAX_CHANNELS || expected < 0)
        return FALSE;
    if (processing->has_deemphasis && channels != 2)
        return FALSE;
    still_pcm_filter_reset(processing->deemph_state, STILL_PCM_FILTER_MAX_CHANNELS);
    still_pcm_filter_reset(processing->peq_state, STILL_PCM_FILTER_MAX_CHANNELS * STILL_PCM_FILTER_MAX_BANDS);
    if (processing->checkpoint_set) {
        const gdouble *peq_in;
        if (processing->checkpoint_doubles != expected)
            return FALSE;
        if (processing->has_deemphasis &&
            still_pcm_filter_import_state(processing->deemph_state, (int) channels, processing->checkpoint_state) != 0)
            return FALSE;
        peq_in = processing->checkpoint_state + (processing->has_deemphasis ? (gsize) channels * 2u : 0u);
        if (processing->peq_count > 0 &&
            still_pcm_filter_import_state(processing->peq_state, processing->peq_count * (int) channels, peq_in) != 0)
            return FALSE;
        processing->warmup_left = processing->target_frame - processing->checkpoint_frame;
    }
    processing->filter_channels = (gint) channels;
    processing->filter_ready = TRUE;
    return TRUE;
}

static gdouble read_sample(const guint8 *sample)
{
    const guint64 bits = GST_READ_UINT64_LE(sample);
    gdouble value;
    memcpy(&value, &bits, sizeof(value));
    return value;
}

static void write_sample(guint8 *sample, gdouble value)
{
    guint64 bits;
    memcpy(&bits, &value, sizeof(bits));
    GST_WRITE_UINT64_LE(sample, bits);
}

static GstPadProbeReturn apply_deemphasis(StillPcmProcessing *processing, GstPadProbeInfo *probe, guint channels)
{
    const GstPadProbeType type = GST_PAD_PROBE_INFO_TYPE(probe);
    GstBufferList *list = NULL;
    GstBuffer *single = NULL;
    guint count = 1, index;
    if (!processing->has_deemphasis || !processing->filter_ready || channels != 2)
        return GST_PAD_PROBE_OK;
    if (type & GST_PAD_PROBE_TYPE_BUFFER_LIST) {
        list = gst_buffer_list_make_writable(GST_PAD_PROBE_INFO_BUFFER_LIST(probe));
        GST_PAD_PROBE_INFO_DATA(probe) = list;
        count = gst_buffer_list_length(list);
    } else {
        single = gst_buffer_make_writable(GST_PAD_PROBE_INFO_BUFFER(probe));
        GST_PAD_PROBE_INFO_DATA(probe) = single;
    }
    for (index = 0; index < count; ++index) {
        GstBuffer *buffer = list ? gst_buffer_list_get_writable(list, index) : single;
        GstMapInfo map = GST_MAP_INFO_INIT;
        guint channel = 0;
        if (!gst_buffer_map(buffer, &map, GST_MAP_READWRITE) || map.size % (channels * sizeof(gdouble))) {
            if (map.data)
                gst_buffer_unmap(buffer, &map);
            return reject_pcm(processing, PCM_INVALID_SAMPLE, "The processing pipeline received invalid or non-finite PCM.");
        }
        for (gsize i = 0; i < map.size; i += sizeof(gdouble), channel ^= 1u) {
            gdouble sample = read_sample(map.data + i);
            if (!isfinite(sample)) {
                gst_buffer_unmap(buffer, &map);
                return reject_pcm(processing, PCM_INVALID_SAMPLE, "The processing pipeline received invalid or non-finite PCM.");
            }
            still_pcm_filter_process_sample(&processing->deemphasis, &processing->deemph_state[channel], &sample);
            write_sample(map.data + i, sample);
        }
        gst_buffer_unmap(buffer, &map);
    }
    return GST_PAD_PROBE_OK;
}

static GstPadProbeReturn trim_warmup(StillPcmProcessing *processing, GstPadProbeInfo *probe, guint channels)
{
    const gsize frame_bytes = (gsize) channels * sizeof(gdouble);
    guint64 left;
    g_mutex_lock(&processing->lock);
    left = processing->warmup_left;
    g_mutex_unlock(&processing->lock);
    if (!left || !frame_bytes)
        return GST_PAD_PROBE_OK;
    if (GST_PAD_PROBE_INFO_TYPE(probe) & GST_PAD_PROBE_TYPE_BUFFER_LIST) {
        GstBufferList *list = gst_buffer_list_make_writable(GST_PAD_PROBE_INFO_BUFFER_LIST(probe));
        guint index = 0;
        GST_PAD_PROBE_INFO_DATA(probe) = list;
        while (index < gst_buffer_list_length(list) && left) {
            GstBuffer *buffer = gst_buffer_list_get_writable(list, index);
            const gsize size = gst_buffer_get_size(buffer);
            const guint64 frames = size / frame_bytes;
            if (!frames || size % frame_bytes) {
                ++index;
                continue;
            }
            if (frames <= left) {
                gst_buffer_list_remove(list, index, 1);
                left -= frames;
                continue;
            }
            gst_buffer_resize(buffer, (gssize) (left * frame_bytes), (gssize) (size - left * frame_bytes));
            if (GST_BUFFER_PTS_IS_VALID(buffer)) {
                const GstClockTime delta = gst_util_uint64_scale_round(left, GST_SECOND, processing->output_rate);
                GST_BUFFER_PTS(buffer) += delta;
                if (GST_BUFFER_DURATION_IS_VALID(buffer))
                    GST_BUFFER_DURATION(buffer) = GST_BUFFER_DURATION(buffer) > delta ? GST_BUFFER_DURATION(buffer) - delta : 0;
            }
            left = 0;
        }
        g_mutex_lock(&processing->lock);
        processing->stats.warmup_dropped_frames += processing->warmup_left - left;
        processing->warmup_left = left;
        g_mutex_unlock(&processing->lock);
        return gst_buffer_list_length(list) ? GST_PAD_PROBE_OK : GST_PAD_PROBE_DROP;
    }
    {
        GstBuffer *buffer = gst_buffer_make_writable(GST_PAD_PROBE_INFO_BUFFER(probe));
        const gsize size = gst_buffer_get_size(buffer);
        const guint64 frames = size / frame_bytes;
        GST_PAD_PROBE_INFO_DATA(probe) = buffer;
        if (!frames || size % frame_bytes)
            return GST_PAD_PROBE_OK;
        if (frames <= left) {
            g_mutex_lock(&processing->lock);
            processing->stats.warmup_dropped_frames += frames;
            processing->warmup_left -= frames;
            g_mutex_unlock(&processing->lock);
            return GST_PAD_PROBE_DROP;
        }
        gst_buffer_resize(buffer, (gssize) (left * frame_bytes), (gssize) (size - left * frame_bytes));
        if (GST_BUFFER_PTS_IS_VALID(buffer)) {
            const GstClockTime delta = gst_util_uint64_scale_round(left, GST_SECOND, processing->output_rate);
            GST_BUFFER_PTS(buffer) += delta;
            if (GST_BUFFER_DURATION_IS_VALID(buffer))
                GST_BUFFER_DURATION(buffer) = GST_BUFFER_DURATION(buffer) > delta ? GST_BUFFER_DURATION(buffer) - delta : 0;
        }
        g_mutex_lock(&processing->lock);
        processing->stats.warmup_dropped_frames += left;
        processing->warmup_left = 0;
        g_mutex_unlock(&processing->lock);
    }
    return GST_PAD_PROBE_OK;
}

static GstPadProbeReturn read_source_caps(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    (void) pad;
    StillPcmProcessing *processing = data;
    GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
    if (GST_EVENT_TYPE(event) != GST_EVENT_CAPS)
        return GST_PAD_PROBE_OK;
    GstCaps *caps = NULL;
    GstAudioInfo info;
    gst_event_parse_caps(event, &caps);
    if (!gst_audio_info_from_caps(&info, caps) || GST_AUDIO_INFO_LAYOUT(&info) != GST_AUDIO_LAYOUT_INTERLEAVED ||
        GST_AUDIO_INFO_RATE(&info) != (gint) processing->source_rate || GST_AUDIO_INFO_CHANNELS(&info) <= 0 ||
        GST_AUDIO_INFO_CHANNELS(&info) > (gint) G_N_ELEMENTS(info.position))
        return reject_pcm(processing, PCM_SOURCE_CHANGED, "The decoded PCM no longer matches the plan's source rate or format.");
    const gboolean floating = GST_AUDIO_INFO_IS_FLOAT(&info);
    const guint depth = (guint) GST_AUDIO_INFO_DEPTH(&info);
    const guint hint = processing->verified_source_bits;
    if ((!floating && !GST_AUDIO_INFO_IS_INTEGER(&info)) || !depth ||
        (hint && (floating ? hint != depth : hint > depth)))
        return reject_pcm(processing, PCM_SOURCE_CHANGED, "The decoded PCM does not match the verified source precision.");
    if (processing->filter_plan && !processing->filter_ready &&
        !prepare_filter_state(processing, (guint) GST_AUDIO_INFO_CHANNELS(&info)))
        return reject_pcm(processing, PCM_INVALID_PLAN, "The PCM filter checkpoint does not match this plan.");
    g_mutex_lock(&processing->lock);
    if (processing->stats.source_rate && !gst_audio_info_is_equal(&processing->source_info, &info)) {
        g_mutex_unlock(&processing->lock);
        return reject_pcm(processing, PCM_SOURCE_CHANGED, "The decoded source format changed after the PCM route was negotiated.");
    }
    processing->source_info = info;
    processing->stats.source_rate = processing->source_rate;
    processing->stats.source_valid_bits = hint ? hint : depth;
    processing->stats.source_floating = floating;
    processing->stats.endpoint_verified = FALSE;
    g_mutex_unlock(&processing->lock);
    return GST_PAD_PROBE_OK;
}

static gboolean segment_matches(const StillPcmProcessing *processing, const GstSegment *segment)
{
    return segment->format == GST_FORMAT_TIME &&
        (!processing->require_range ||
         (segment->start == (guint64) processing->expected_start_ns &&
          (processing->expected_stop_ns < 0 || segment->stop == (guint64) processing->expected_stop_ns)));
}

static gboolean current_sample_state(StillPcmProcessing *processing, StillPcmStats *stats, guint *channels)
{
    g_mutex_lock(&processing->lock);
    *stats = processing->stats;
    *channels = (guint) GST_AUDIO_INFO_CHANNELS(&processing->source_info);
    const gboolean ok = !processing->failed && *channels > 0;
    g_mutex_unlock(&processing->lock);
    return ok;
}

static PcmError meter_source(StillPcmProcessing *processing, GstBuffer *buffer, const StillPcmStats *state,
                             guint channels)
{
    if (!state->range_matched)
        return 0;
    GstMapInfo map = GST_MAP_INFO_INIT;
    if (!gst_buffer_map(buffer, &map, GST_MAP_READ))
        return PCM_INVALID_SAMPLE;
    guint64 full = 0, over = 0;
    gboolean valid = map.size % (channels * sizeof(gdouble)) == 0;
    const gdouble positive_rail = state->source_floating ? 1.0 : 1.0 - ldexp(1.0, 1 - (gint) state->source_valid_bits);
    for (gsize i = 0; valid && i < map.size; i += sizeof(gdouble)) {
        const gdouble value = read_sample(map.data + i);
        valid = isfinite(value);
        if (value == -1.0 || value == positive_rail)
            ++full;
        else if (fabs(value) > 1.0)
            ++over;
    }
    const guint64 frames = map.size / (channels * sizeof(gdouble));
    gst_buffer_unmap(buffer, &map);
    if (!valid)
        return PCM_INVALID_SAMPLE;
    g_mutex_lock(&processing->lock);
    processing->stats.source_frames += frames;
    processing->stats.source_full_scale_samples += full;
    processing->stats.source_over_full_scale_samples += over;
    g_mutex_unlock(&processing->lock);
    return 0;
}

static PcmError process_samples(StillPcmProcessing *processing, GstBuffer *buffer, const StillPcmStats *state,
                                guint channels, gboolean writable)
{
    GstMapInfo map = GST_MAP_INFO_INIT;
    if (!gst_buffer_map(buffer, &map, writable ? GST_MAP_READWRITE : GST_MAP_READ))
        return PCM_INVALID_SAMPLE;
    const gboolean aligned = map.size % (channels * sizeof(gdouble)) == 0;
    const guint64 frames = map.size / (channels * sizeof(gdouble));
    guint64 pre_over = 0, output_over = 0;
    gdouble pre_peak = 0.0, output_peak = 0.0;
    guint channel = 0;
    PcmError result = aligned ? 0 : PCM_INVALID_SAMPLE;
    if (aligned && !state->range_matched) {
        if (map.size && writable)
            memset(map.data, 0, map.size);
    } else {
        for (gsize i = 0; !result && i < map.size; i += sizeof(gdouble), channel = (channel + 1u) % channels) {
            gdouble sample = read_sample(map.data + i);
            gdouble output;
            gdouble input_abs, output_abs;
            if (state->range_matched && processing->peq_count > 0 && channel < (guint) processing->filter_channels) {
                gint section;
                for (section = 0; section < processing->peq_count; ++section) {
                    still_pcm_filter_process_sample(&processing->peq[section],
                        &processing->peq_state[(section * processing->filter_channels) + (gint) channel], &sample);
                }
            }
            output = sample * processing->gain;
            if (!isfinite(output)) {
                result = PCM_INVALID_SAMPLE;
                break;
            }
            if (processing->sample_ceiling > 0.0 && fabs(output) > processing->sample_ceiling + 1.e-12) {
                result = PCM_PEAK_EVIDENCE_MISMATCH;
                break;
            }
            input_abs = fabs(sample);
            output_abs = fabs(output);
            pre_over += input_abs > 1.0 ? 1u : 0u;
            output_over += output_abs > 1.0 ? 1u : 0u;
            pre_peak = MAX(pre_peak, input_abs);
            output_peak = MAX(output_peak, output_abs);
            if (writable)
                write_sample(map.data + i, output);
        }
    }
    gst_buffer_unmap(buffer, &map);
    if (result || !state->range_matched || !frames)
        return result;
    g_mutex_lock(&processing->lock);
    processing->stats.processed_frames += frames;
    processing->stats.pre_gain_over_full_scale_samples += pre_over;
    processing->stats.output_over_full_scale_samples += output_over;
    processing->stats.pre_gain_sample_peak = MAX(processing->stats.pre_gain_sample_peak, pre_peak);
    processing->stats.output_sample_peak = MAX(processing->stats.output_sample_peak, output_peak);
    processing->stats.src_applied = processing->output_rate != processing->source_rate;
    processing->stats.gain_applied = processing->gain != 1.0;
    g_mutex_unlock(&processing->lock);
    return 0;
}

static GstPadProbeReturn handle_samples(StillPcmProcessing *processing, GstPadProbeInfo *probe, gboolean output)
{
    StillPcmStats state;
    guint channels = 0;
    if (!current_sample_state(processing, &state, &channels))
        return GST_PAD_PROBE_DROP;
    const gboolean writable = output;
    const GstPadProbeType type = GST_PAD_PROBE_INFO_TYPE(probe);
    GstBufferList *list = NULL;
    GstBuffer *single = NULL;
    guint count = 1;
    if (type & GST_PAD_PROBE_TYPE_BUFFER_LIST) {
        list = GST_PAD_PROBE_INFO_BUFFER_LIST(probe);
        if (writable) {
            list = gst_buffer_list_make_writable(list);
            GST_PAD_PROBE_INFO_DATA(probe) = list;
        }
        count = gst_buffer_list_length(list);
    } else {
        single = GST_PAD_PROBE_INFO_BUFFER(probe);
        if (writable) {
            single = gst_buffer_make_writable(single);
            GST_PAD_PROBE_INFO_DATA(probe) = single;
        }
    }
    for (guint i = 0; i < count; ++i) {
        GstBuffer *buffer = list ? (writable ? gst_buffer_list_get_writable(list, i) : gst_buffer_list_get(list, i)) : single;
        const PcmError error = output ? process_samples(processing, buffer, &state, channels, writable)
                                      : meter_source(processing, buffer, &state, channels);
        if (error)
            return reject_pcm(processing, error, error == PCM_PEAK_EVIDENCE_MISMATCH
                ? "The processed PCM exceeded the sample ceiling implied by the true peak evidence."
                : "The processing pipeline received invalid or non-finite PCM.");
    }
    return GST_PAD_PROBE_OK;
}

static GstPadProbeReturn read_source_pcm(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    (void) pad;
    StillPcmProcessing *processing = data;
    if (GST_PAD_PROBE_INFO_TYPE(probe) & GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM) {
        GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
        if (GST_EVENT_TYPE(event) == GST_EVENT_SEGMENT) {
            const GstSegment *segment = NULL;
            gst_event_parse_segment(event, &segment);
            gboolean matched;
            g_mutex_lock(&processing->lock);
            processing->stats.range_matched = segment_matches(processing, segment);
            matched = processing->stats.range_matched;
            const gboolean changed = !matched && processing->stats.processed_frames > 0;
            g_mutex_unlock(&processing->lock);
            if (changed)
                return reject_pcm(processing, PCM_RANGE_UNVERIFIED, "The PCM segment changed after processing began.");
            if (processing->checkpoint_set && matched) {
                const guint64 start_frame = gst_util_uint64_scale_round((guint64) processing->expected_start_ns,
                    processing->source_rate, GST_SECOND);
                if (start_frame != processing->checkpoint_frame)
                    return reject_pcm(processing, PCM_INVALID_PLAN, "The checkpoint does not start at the opened PCM frame.");
            }
        }
        return GST_PAD_PROBE_OK;
    }
    if (processing->resampler_src) {
        g_mutex_lock(&processing->lock);
        const gboolean matched = processing->stats.range_matched;
        const gboolean prime = !matched && !processing->primed_range && !processing->failed &&
            processing->stats.processed_frames == 0;
        const guint channels = (guint) GST_AUDIO_INFO_CHANNELS(&processing->source_info);
        if (prime)
            processing->primed_range = TRUE;
        g_mutex_unlock(&processing->lock);
        if (!matched) {
            if (prime && channels) {
                // The first PAUSED preroll can be outside the requested CUE.
                // Prime the sink without advancing the real resampler's phase.
                const gsize size = channels * sizeof(gdouble);
                GstBuffer *silent = gst_buffer_new_allocate(NULL, size, NULL);
                gst_buffer_memset(silent, 0, 0, size);
                GST_BUFFER_PTS(silent) = 0;
                GST_BUFFER_DURATION(silent) = gst_util_uint64_scale_ceil(1, GST_SECOND, processing->output_rate);
                GST_BUFFER_FLAG_SET(silent, GST_BUFFER_FLAG_GAP);
                const GstFlowReturn flow = gst_pad_push(processing->resampler_src, silent);
                if (flow != GST_FLOW_OK && flow != GST_FLOW_FLUSHING)
                    return reject_pcm(processing, PCM_RANGE_UNVERIFIED, "Could not preroll the output without processing the wrong PCM range.");
            }
            return GST_PAD_PROBE_DROP;
        }
    }
    {
        const GstPadProbeReturn metered = handle_samples(processing, probe, FALSE);
        StillPcmStats state;
        guint channels = 0;
        if (metered != GST_PAD_PROBE_OK)
            return metered;
        if (!current_sample_state(processing, &state, &channels) || !state.range_matched)
            return GST_PAD_PROBE_OK;
        return apply_deemphasis(processing, probe, channels);
    }
}

static GstPadProbeReturn process_output_pcm(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    (void) pad;
    StillPcmProcessing *processing = data;
    if (!(GST_PAD_PROBE_INFO_TYPE(probe) & GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM)) {
        StillPcmStats state;
        guint channels = 0;
        const GstPadProbeReturn processed = handle_samples(processing, probe, TRUE);
        if (processed != GST_PAD_PROBE_OK)
            return processed;
        if (!current_sample_state(processing, &state, &channels) || !state.range_matched)
            return GST_PAD_PROBE_OK;
        return trim_warmup(processing, probe, channels);
    }
    GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
    if (GST_EVENT_TYPE(event) == GST_EVENT_CAPS) {
        GstCaps *caps = NULL;
        GstAudioInfo info;
        gst_event_parse_caps(event, &caps);
        const gint channels = GST_AUDIO_INFO_CHANNELS(&processing->source_info);
        if (!gst_audio_info_from_caps(&info, caps) || GST_AUDIO_INFO_FORMAT(&info) != GST_AUDIO_FORMAT_F64LE ||
            GST_AUDIO_INFO_LAYOUT(&info) != GST_AUDIO_LAYOUT_INTERLEAVED ||
            GST_AUDIO_INFO_RATE(&info) != (gint) processing->output_rate ||
            GST_AUDIO_INFO_CHANNELS(&info) != channels || channels <= 0 ||
            memcmp(info.position, processing->source_info.position, (gsize) channels * sizeof(info.position[0])))
            return reject_pcm(processing, PCM_OUTPUT_NEGOTIATION_FAILED, "The PCM processor did not negotiate its planned rate and layout.");
        g_mutex_lock(&processing->lock);
        processing->stats.output_rate = processing->output_rate;
        g_mutex_unlock(&processing->lock);
    }
    return GST_PAD_PROBE_OK;
}

static GstPadProbeReturn verify_endpoint(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    (void) pad;
    StillPcmProcessing *processing = data;
    if (GST_PAD_PROBE_INFO_TYPE(probe) & (GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM | GST_PAD_PROBE_TYPE_EVENT_FLUSH)) {
        GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
        if (GST_EVENT_TYPE(event) == GST_EVENT_CAPS || GST_EVENT_TYPE(event) == GST_EVENT_FLUSH_STOP) {
            g_mutex_lock(&processing->lock);
            processing->stats.endpoint_verified = FALSE;
            processing->stats.endpoint_valid_bits = 0;
            g_mutex_unlock(&processing->lock);
        }
        return GST_PAD_PROBE_OK;
    }
    StillPcmStats state;
    guint channels = 0;
    if (!current_sample_state(processing, &state, &channels))
        return GST_PAD_PROBE_DROP;
    if (state.endpoint_verified)
        return GST_PAD_PROBE_OK;
    GstStructure *endpoint = processing->endpoint_read(processing->native_sink);
    gint rate = 0, depth = 0, width = 0, output_channels = 0;
    const gchar *format = endpoint ? gst_structure_get_string(endpoint, "format") : NULL;
    const gchar *layout = endpoint ? gst_structure_get_string(endpoint, "layout") : NULL;
    if (!endpoint || !gst_structure_has_name(endpoint, "still-endpoint-pcm") ||
        !gst_structure_get_int(endpoint, "sampleRate", &rate) || !gst_structure_get_int(endpoint, "bitsPerSample", &depth) ||
        !gst_structure_get_int(endpoint, "containerBits", &width) || !gst_structure_get_int(endpoint, "channels", &output_channels) ||
        !format || g_strcmp0(layout, "interleaved") || depth <= 0 || depth > width ||
        (output_channels != (gint) channels && !(channels == 1 && output_channels == 2))) {
        g_clear_pointer(&endpoint, gst_structure_free);
        return reject_pcm(processing, PCM_TARGET_OPEN_UNVERIFIED, "The exact sink did not report its opened PCM format before the first buffer.");
    }
    const gboolean floating = g_str_equal(format, "F32LE") || g_str_equal(format, "F64LE");
    const gint mantissa_bits = floating ? (depth == 64 ? 53 : 24) : depth;
    const gboolean valid_repr = floating ? depth == width && depth == (format[1] == '3' ? 32 : 64)
        : (format[0] == 'S' || format[0] == 'U') && (width == 8 || width == 16 || width == 24 || width == 32);
    g_clear_pointer(&endpoint, gst_structure_free);
    if (!valid_repr)
        return reject_pcm(processing, PCM_TARGET_OPEN_UNVERIFIED, "The sink did not report a supported opened PCM representation.");
    if (rate != (gint) processing->output_rate)
        return reject_pcm(processing, PCM_TARGET_RATE_MISMATCH, "The opened PCM endpoint did not use the planned rate.");
    if (processing->preserve &&
        (state.source_floating ? !floating || (guint) depth < state.source_valid_bits
                               : (guint) mantissa_bits < state.source_valid_bits))
        return reject_pcm(processing, PCM_PRECISION_UNSUPPORTED, "The opened PCM candidate would reduce the original source precision.");
    g_mutex_lock(&processing->lock);
    processing->stats.endpoint_verified = TRUE;
    processing->stats.endpoint_valid_bits = (guint) depth;
    g_mutex_unlock(&processing->lock);
    return GST_PAD_PROBE_OK;
}

static gboolean make_pcm_bin(StillPcmProcessing *processing, gboolean resample)
{
    GstElement *bin = gst_bin_new(NULL);
    processing->bin = gst_object_ref_sink(bin);
    GstElement *convert = gst_element_factory_make("audioconvert", NULL);
    GstElement *input = gst_element_factory_make("capsfilter", NULL);
    GstElement *output = gst_element_factory_make("capsfilter", NULL);
    GstElement *resampler = resample ? gst_element_factory_make("audioresample", NULL) : NULL;
    GstElement *elements[] = {convert, input, output, resampler};
    const guint count = resample ? G_N_ELEMENTS(elements) : G_N_ELEMENTS(elements) - 1;
    gboolean complete = TRUE;
    for (guint i = 0; i < count; ++i) {
        if (!elements[i]) {
            complete = FALSE;
        } else if (!gst_bin_add(GST_BIN(bin), elements[i])) {
            gst_object_unref(elements[i]);
            complete = FALSE;
        }
    }
    if (!complete)
        return FALSE;

    gst_util_set_object_arg(G_OBJECT(convert), "dithering", "none");
    gst_util_set_object_arg(G_OBJECT(convert), "noise-shaping", "none");
    GstCaps *caps = gst_caps_new_simple("audio/x-raw", "format", G_TYPE_STRING, "F64LE",
                                      "layout", G_TYPE_STRING, "interleaved", NULL);
    g_object_set(input, "caps", caps, NULL);
    if (resampler) {
        g_object_set(resampler, "quality", SRC_QUALITY, NULL);
        processing->resampler_src = gst_element_get_static_pad(resampler, "src");
        caps = gst_caps_make_writable(caps);
        gst_caps_set_simple(caps, "rate", G_TYPE_INT, (gint) processing->output_rate, NULL);
    }
    g_object_set(output, "caps", caps, NULL);
    gst_caps_unref(caps);

    if (!gst_element_link(convert, input) ||
        !(resampler ? gst_element_link_many(input, resampler, output, NULL) : gst_element_link(input, output)))
        return FALSE;
    GstPad *sink_pad = processing->stage_pads[0] = gst_element_get_static_pad(convert, "sink");
    GstPad *tap = processing->stage_pads[1] = gst_element_get_static_pad(input, "src");
    GstPad *src_pad = processing->stage_pads[2] = gst_element_get_static_pad(output, "src");
    const GstPadProbeType samples = GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM | GST_PAD_PROBE_TYPE_BUFFER | GST_PAD_PROBE_TYPE_BUFFER_LIST;
    processing->stage_probes[0] = gst_pad_add_probe(sink_pad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM, read_source_caps, processing, NULL);
    processing->stage_probes[1] = gst_pad_add_probe(tap, samples, read_source_pcm, processing, NULL);
    processing->stage_probes[2] = gst_pad_add_probe(src_pad, samples, process_output_pcm, processing, NULL);
    GstPad *sink_ghost = gst_ghost_pad_new("sink", sink_pad);
    GstPad *src_ghost = gst_ghost_pad_new("src", src_pad);
    const gboolean sink_added = sink_ghost && gst_element_add_pad(bin, sink_ghost);
    const gboolean src_added = src_ghost && gst_element_add_pad(bin, src_ghost);
    if (sink_ghost && !sink_added)
        gst_object_unref(sink_ghost);
    if (src_ghost && !src_added)
        gst_object_unref(src_ghost);
    return sink_added && src_added;
}

StillPcmProcessing *still_pcm_processing_new(const StillPcmPlan *plan, const gchar *selected_device_id,
                                              gboolean preserve, guint verified_source_valid_bits,
                                              GstElement *native_sink, StillPcmEndpointRead endpoint_read,
                                              GError **error)
{
    if (!plan || !plan->device_id || !native_sink || !valid_parameters(plan)) {
        set_pcm_error(error, PCM_INVALID_PLAN, "The PCM processing plan is invalid.");
        return NULL;
    }
    if (g_strcmp0(plan->device_id, selected_device_id)) {
        set_pcm_error(error, PCM_DEVICE_CHANGED, "The selected endpoint changed after the PCM route was planned.");
        return NULL;
    }
    if (endpoint_read) {
        GParamSpec *setting = g_object_class_find_property(G_OBJECT_GET_CLASS(native_sink), "still-precision-policy");
        if (!setting || G_PARAM_SPEC_VALUE_TYPE(setting) != G_TYPE_STRING ||
            !(setting->flags & G_PARAM_WRITABLE) || !(setting->flags & G_PARAM_READABLE)) {
            set_pcm_error(error, PCM_ROUTE_UNSUPPORTED, "The exact sink cannot open the high-precision PCM route.");
            return NULL;
        }
        g_object_set(native_sink, "still-precision-policy", "compatible", NULL);
        gchar *mode = NULL;
        g_object_get(native_sink, "still-precision-policy", &mode, NULL);
        const gboolean configured = g_strcmp0(mode, "compatible") == 0;
        g_free(mode);
        if (!configured) {
            set_pcm_error(error, PCM_ROUTE_UNSUPPORTED, "The exact sink rejected the high-precision PCM transport policy.");
            return NULL;
        }
    }

    StillPcmProcessing *processing = g_new0(StillPcmProcessing, 1);
    g_mutex_init(&processing->lock);
    gst_audio_info_init(&processing->source_info);
    processing->native_sink = gst_object_ref(native_sink);
    processing->endpoint_read = endpoint_read;
    processing->preserve = preserve;
    processing->verified_source_bits = verified_source_valid_bits;
    processing->gain = plan->gain;
    processing->sample_ceiling = plan->filter_plan || plan->loudness != STILL_PCM_LOUDNESS_OFF
        ? amplitude(plan->ceiling_dbtp) : 0.0;
    processing->source_rate = plan->source_rate;
    processing->output_rate = plan->target_rate ? plan->target_rate : plan->source_rate;
    processing->filter_plan = plan->filter_plan;
    processing->has_deemphasis = plan->has_deemphasis;
    processing->deemphasis = plan->deemphasis;
    processing->peq_count = plan->peq_count;
    if (plan->peq_count > 0)
        memcpy(processing->peq, plan->peq, (gsize) plan->peq_count * sizeof(plan->peq[0]));
    processing->plan_digest = g_strdup(plan->plan_digest);
    processing->stats.deemphasis_applied = plan->has_deemphasis;
    processing->stats.peq_applied = plan->peq_count > 0;
    processing->stats.peak_guard_active = plan->filter_plan;
    still_pcm_filter_enable_denormal_flush();
    if (!make_pcm_bin(processing, plan->target_rate != 0 && plan->target_rate != plan->source_rate)) {
        set_pcm_error(error, PCM_OUTPUT_NEGOTIATION_FAILED, "Could not build the high-precision PCM conversion pipeline.");
        still_pcm_processing_free(processing);
        return NULL;
    }
    if (endpoint_read) {
        processing->endpoint_pad = gst_element_get_static_pad(native_sink, "sink");
        if (!processing->endpoint_pad) {
            set_pcm_error(error, PCM_ROUTE_UNSUPPORTED, "The exact sink did not expose a PCM input pad.");
            still_pcm_processing_free(processing);
            return NULL;
        }
        processing->endpoint_probe = gst_pad_add_probe(processing->endpoint_pad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM |
            GST_PAD_PROBE_TYPE_EVENT_FLUSH | GST_PAD_PROBE_TYPE_BUFFER | GST_PAD_PROBE_TYPE_BUFFER_LIST,
            verify_endpoint, processing, NULL);
    }
    return processing;
}

GstElement *still_pcm_processing_element(StillPcmProcessing *processing)
{
    return processing->bin;
}

void still_pcm_processing_set_source_valid_bits(StillPcmProcessing *processing, guint valid_bits)
{
    processing->verified_source_bits = valid_bits;
}

void still_pcm_processing_expect_range(StillPcmProcessing *processing, gint64 start_ns, gint64 stop_ns)
{
    g_mutex_lock(&processing->lock);
    processing->require_range = TRUE;
    processing->expected_start_ns = start_ns;
    processing->expected_stop_ns = stop_ns;
    processing->stats.range_matched = FALSE;
    g_mutex_unlock(&processing->lock);
}

static gboolean can_shorten_locked(const StillPcmProcessing *processing, gint64 stop_ns)
{
    return !processing->failed && processing->require_range && processing->stats.range_matched &&
        stop_ns > processing->expected_start_ns &&
        (processing->expected_stop_ns < 0 || stop_ns <= processing->expected_stop_ns);
}

gboolean still_pcm_processing_can_shorten(StillPcmProcessing *processing, gint64 stop_ns)
{
    if (!processing)
        return FALSE;
    g_mutex_lock(&processing->lock);
    const gboolean ok = can_shorten_locked(processing, stop_ns);
    g_mutex_unlock(&processing->lock);
    return ok;
}

gboolean still_pcm_processing_shorten_range(StillPcmProcessing *processing, gint64 stop_ns)
{
    if (!processing)
        return FALSE;
    g_mutex_lock(&processing->lock);
    const gboolean ok = can_shorten_locked(processing, stop_ns);
    if (ok)
        processing->expected_stop_ns = stop_ns;
    g_mutex_unlock(&processing->lock);
    return ok;
}

void still_pcm_processing_snapshot(StillPcmProcessing *processing, StillPcmStats *stats)
{
    g_mutex_lock(&processing->lock);
    *stats = processing->stats;
    g_mutex_unlock(&processing->lock);
}

void still_pcm_processing_free(StillPcmProcessing *processing)
{
    if (!processing)
        return;
    if (processing->endpoint_probe)
        gst_pad_remove_probe(processing->endpoint_pad, processing->endpoint_probe);
    for (guint i = 0; i < G_N_ELEMENTS(processing->stage_pads); ++i) {
        if (processing->stage_probes[i])
            gst_pad_remove_probe(processing->stage_pads[i], processing->stage_probes[i]);
        g_clear_pointer(&processing->stage_pads[i], gst_object_unref);
    }
    g_clear_pointer(&processing->endpoint_pad, gst_object_unref);
    g_clear_pointer(&processing->resampler_src, gst_object_unref);
    g_clear_pointer(&processing->native_sink, gst_object_unref);
    g_clear_pointer(&processing->bin, gst_object_unref);
    g_mutex_clear(&processing->lock);
    g_free(processing->plan_digest);
    g_free(processing->checkpoint_state);
    g_free(processing);
}

gboolean still_pcm_processing_set_checkpoint(StillPcmProcessing *processing, const gchar *wire, GError **error)
{
    gchar **parts = NULL;
    guint64 checkpoint = 0, target = 0, opened = 0;
    gsize bytes = 0;
    guchar *raw = NULL;
    gdouble *copy = NULL;
    gint doubles, index;
    gboolean ok = FALSE;
    if (!processing || !processing->filter_plan || processing->output_rate != processing->source_rate ||
        !processing->plan_digest || !wire || !processing->require_range) {
        set_pcm_error(error, PCM_INVALID_PLAN, "A checkpoint requires a same-rate filtered PCM plan.");
        return FALSE;
    }
    parts = g_strsplit(wire, "|", 6);
    if (!parts || g_strv_length(parts) != 5 || !g_str_equal(parts[0], "1") || !g_str_equal(parts[3], processing->plan_digest) ||
        !g_ascii_string_to_unsigned(parts[1], 10, 0, G_MAXUINT64, &checkpoint, NULL) ||
        !g_ascii_string_to_unsigned(parts[2], 10, 0, G_MAXUINT64, &target, NULL) || target < checkpoint) {
        g_strfreev(parts);
        set_pcm_error(error, PCM_INVALID_PLAN, "The PCM checkpoint is invalid or does not match the plan digest.");
        return FALSE;
    }
    opened = gst_util_uint64_scale_round((guint64) processing->expected_start_ns, processing->source_rate, GST_SECOND);
    if (parts[4][0]) {
        gchar *canonical;
        raw = g_base64_decode(parts[4], &bytes);
        canonical = raw ? g_base64_encode(raw, bytes) : NULL;
        if (!raw || !canonical || !g_str_equal(canonical, parts[4])) {
            g_free(canonical);
            g_free(raw);
            g_strfreev(parts);
            set_pcm_error(error, PCM_INVALID_PLAN, "The PCM checkpoint is invalid or does not match the plan digest.");
            return FALSE;
        }
        g_free(canonical);
    }
    g_strfreev(parts);
    doubles = (!raw && bytes == 0) ? 0 : (bytes % sizeof(gdouble) ? -1 : (gint) (bytes / sizeof(gdouble)));
    if (doubles < 0 || doubles > STILL_PCM_FILTER_MAX_CHANNELS * (1 + STILL_PCM_FILTER_MAX_BANDS) * 2 || opened != checkpoint) {
        g_free(raw);
        set_pcm_error(error, PCM_INVALID_PLAN, "The PCM checkpoint is invalid or does not match the plan digest.");
        return FALSE;
    }
    copy = doubles ? g_new(gdouble, (guint) doubles) : NULL;
    if (doubles)
        memcpy(copy, raw, bytes);
    g_free(raw);
    for (index = 0; index < doubles; ++index) {
        if (!isfinite(copy[index])) {
            g_free(copy);
            set_pcm_error(error, PCM_INVALID_PLAN, "The PCM checkpoint state is not finite.");
            return FALSE;
        }
    }
    g_free(processing->checkpoint_state);
    processing->checkpoint_state = copy;
    processing->checkpoint_doubles = doubles;
    processing->checkpoint_frame = checkpoint;
    processing->target_frame = target;
    processing->warmup_left = target - checkpoint;
    processing->checkpoint_set = TRUE;
    processing->filter_ready = FALSE;
    ok = TRUE;
    return ok;
}
