#include "still-dop-guard.h"

#include <gst/audio/audio.h>
#include <string.h>

/* A receiver may lock after 32 frames. Quarantine earlier than that and
 * keep lookahead across buffer boundaries. Short, highly coherent cuts
 * are also rejected at the end of the segment. */
#define WINDOW 12u
#define STRONG 8u
#define SHORT_RUN 4u
#define WINDOW_MASK ((1u << WINDOW) - 1u)
#define EVEN_MASK 0x555u
#define ODD_MASK 0xAAAu
#define MAX_CHANNELS 64

typedef struct {
  GstMiniObject *item;
  guint64 end_frame;
} Pending;

typedef struct {
  guint16 recent[2];
  guint8 last;
  guint8 streak;
} ChannelMarkers;

typedef struct {
  ChannelMarkers channel[MAX_CHANNELS];
  guint8 last;
  guint8 streak;
} MarkerLayout;

typedef struct _StillDopGuard {
  GstElement parent;
  GstPad *out;
  GstAudioInfo info;
  GQueue pending;
  MarkerLayout layouts[2];
  guint64 frames;
  guint byte_offsets[2];
  guint layout_count;
  gboolean right_aligned_alternative;
  gboolean failed;
} StillDopGuard;

typedef GstElementClass StillDopGuardClass;

G_DEFINE_TYPE(StillDopGuard, still_dop_guard, GST_TYPE_ELEMENT)
G_DEFINE_QUARK(still-dop-guard-error, still_dop_guard_error)

static GstStaticPadTemplate input_template = GST_STATIC_PAD_TEMPLATE(
    "sink", GST_PAD_SINK, GST_PAD_ALWAYS, GST_STATIC_CAPS("audio/x-raw"));
static GstStaticPadTemplate output_template = GST_STATIC_PAD_TEMPLATE(
    "src", GST_PAD_SRC, GST_PAD_ALWAYS, GST_STATIC_CAPS("audio/x-raw"));

gboolean
still_dop_guard_is_dsd_source(const gchar *path_utf8, const guint8 *header, gsize size)
{
  const gchar *extension = path_utf8 ? strrchr(path_utf8, '.') : NULL;
  return (extension && (g_ascii_strcasecmp(extension, ".dsf") == 0 ||
                        g_ascii_strcasecmp(extension, ".dff") == 0)) ||
      (header && ((size >= 4 && memcmp(header, "DSD ", 4) == 0) ||
                  (size >= 16 && memcmp(header, "FRM8", 4) == 0 &&
                   memcmp(header + 12, "DSD ", 4) == 0)));
}

static void
reset_markers(StillDopGuard *self)
{
  memset(self->layouts, 0, sizeof(self->layouts));
  self->frames = 0;
}

static void
drop_pending(StillDopGuard *self)
{
  Pending *item;
  while ((item = g_queue_pop_head(&self->pending)) != NULL) {
    gst_mini_object_unref(item->item);
    g_free(item);
  }
}

static GstFlowReturn
reject_carrier(StillDopGuard *self, StillDopGuardError code)
{
  GError *error;
  const gchar *message = code == STILL_DOP_GUARD_ENCODED
      ? "This file contains DoP-encoded audio. Use a DSF or uncompressed DSDIFF source on an enabled DSD route."
      : "This file contains inconsistent or truncated DoP markers. PCM playback and analysis were blocked.";
  self->failed = TRUE;
  drop_pending(self);
  error = g_error_new_literal(STILL_DOP_GUARD_ERROR, code, message);
  gst_element_post_message(GST_ELEMENT(self),
      gst_message_new_error(GST_OBJECT(self), error, "DoP guard before PCM processing"));
  g_error_free(error);
  return GST_FLOW_ERROR;
}

static void
queue_item(StillDopGuard *self, GstMiniObject *item)
{
  Pending *pending = g_new(Pending, 1);
  *pending = (Pending) { item, self->frames };
  g_queue_push_tail(&self->pending, pending);
}

static GstFlowReturn
push_ready(StillDopGuard *self, guint64 through)
{
  Pending *pending;
  GstFlowReturn result = GST_FLOW_OK;
  while ((pending = g_queue_peek_head(&self->pending)) != NULL && pending->end_frame <= through) {
    g_queue_pop_head(&self->pending);
    if (GST_IS_BUFFER(pending->item))
      result = gst_pad_push(self->out, GST_BUFFER_CAST(pending->item));
    else if (!gst_pad_push_event(self->out, GST_EVENT_CAST(pending->item)))
      result = GST_FLOW_ERROR;
    g_free(pending);
    if (result != GST_FLOW_OK) {
      drop_pending(self);
      break;
    }
  }
  return result;
}

static gboolean
is_marker(guint8 value)
{
  /* Also quarantine DoP 1.1's paired-channel 0x06/0xF9 variant. */
  return value == 0x05 || value == 0xFA || value == 0x06 || value == 0xF9;
}

static guint
marker_run(guint8 marker, guint8 last, guint8 count)
{
  if (!marker)
    return 0;
  return last == (255u ^ marker) ? MIN((guint) count + 1, WINDOW) : 1;
}

static guint
count_matches(guint bits)
{
  guint count = 0;
  while (bits) {
    bits &= bits - 1;
    ++count;
  }
  return count;
}

static StillDopGuardError
scan_layout(StillDopGuard *self, const GstAudioBuffer *audio, gsize frame, guint index)
{
  MarkerLayout *layout = &self->layouts[index];
  const guint channels = (guint) GST_AUDIO_INFO_CHANNELS(&self->info);
  const guint width = (guint) GST_AUDIO_INFO_WIDTH(&self->info) / 8;
  const gboolean planar = GST_AUDIO_INFO_LAYOUT(&self->info) == GST_AUDIO_LAYOUT_NON_INTERLEAVED;
  guint8 common = 0;
  gboolean suspicious = FALSE;

  for (guint ch = 0; ch < channels; ++ch) {
    ChannelMarkers *history = &layout->channel[ch];
    const guint8 *samples = audio->planes[planar ? ch : 0];
    const guint8 *sample = samples + (planar ? frame : frame * channels + ch) * width;
    guint8 marker = sample[self->byte_offsets[index]];
    if (index == 1 && self->right_aligned_alternative) {
      const guint msb = GST_AUDIO_INFO_IS_LITTLE_ENDIAN(&self->info) ? 3 : 0;
      if (sample[msb] != ((marker & 0x80) ? 0xFF : 0))
        marker = 0;
    }
    if (!is_marker(marker))
      marker = 0;
    if (ch == 0)
      common = marker;
    else if (marker != common)
      common = 0;

    history->streak = (guint8) marker_run(marker, history->last, history->streak);
    history->last = marker;
    const guint phase = (guint) ((self->frames & 1u) ^ (marker >> 7));
    for (guint polarity = 0; polarity < 2; ++polarity) {
      const guint hits = ((guint) history->recent[polarity] << 1 |
          (guint) (marker && phase == polarity)) & WINDOW_MASK;
      history->recent[polarity] = (guint16) hits;
      if ((hits & EVEN_MASK) && (hits & ODD_MASK) && count_matches(hits) >= STRONG)
        suspicious = TRUE;
    }
  }
  layout->streak = (guint8) marker_run(common, layout->last, layout->streak);
  layout->last = common;
  if (layout->streak >= STRONG)
    return STILL_DOP_GUARD_ENCODED;
  return suspicious ? STILL_DOP_GUARD_MALFORMED : 0;
}

static guint
lookahead_frames(const StillDopGuard *self)
{
  guint evidence = 0;
  for (guint i = 0; i < self->layout_count; ++i) {
    const MarkerLayout *layout = &self->layouts[i];
    for (gint ch = 0; ch < GST_AUDIO_INFO_CHANNELS(&self->info); ++ch)
      evidence |= layout->channel[ch].recent[0] | layout->channel[ch].recent[1];
  }
  /* A hit at the oldest window position cannot enter a future window. */
  evidence &= WINDOW_MASK >> 1;
  guint frames = 0;
  for (; evidence; evidence >>= 1)
    ++frames;
  return frames;
}

static GstFlowReturn
finish_segment(StillDopGuard *self)
{
  for (guint i = 0; i < self->layout_count; ++i) {
    const MarkerLayout *layout = &self->layouts[i];
    for (gint ch = 0; ch < GST_AUDIO_INFO_CHANNELS(&self->info); ++ch)
      if (layout->channel[ch].streak >= SHORT_RUN)
        return reject_carrier(self, STILL_DOP_GUARD_MALFORMED);
  }
  const GstFlowReturn result = push_ready(self, G_MAXUINT64);
  reset_markers(self);
  return result;
}

static GstFlowReturn
guard_chain(GstPad *pad, GstObject *parent, GstBuffer *buffer)
{
  StillDopGuard *self = (StillDopGuard *) parent;
  GstAudioBuffer audio;
  StillDopGuardError suspicious = 0;
  (void) pad;
  if (self->failed) {
    gst_buffer_unref(buffer);
    return GST_FLOW_ERROR;
  }
  if (!GST_AUDIO_INFO_IS_VALID(&self->info)) {
    gst_buffer_unref(buffer);
    return GST_FLOW_NOT_NEGOTIATED;
  }
  if (!self->layout_count)
    return gst_pad_push(self->out, buffer);

  if ((GST_AUDIO_INFO_LAYOUT(&self->info) == GST_AUDIO_LAYOUT_INTERLEAVED &&
       gst_buffer_get_size(buffer) % (gsize) GST_AUDIO_INFO_BPF(&self->info)) ||
      !gst_audio_buffer_map(&audio, &self->info, buffer, GST_MAP_READ)) {
    gst_buffer_unref(buffer);
    return reject_carrier(self, STILL_DOP_GUARD_MALFORMED);
  }
  for (gsize frame = 0; frame < audio.n_samples && !suspicious; ++frame, ++self->frames) {
    for (guint i = 0; i < self->layout_count; ++i) {
      const StillDopGuardError result = scan_layout(self, &audio, frame, i);
      if (result == STILL_DOP_GUARD_ENCODED || !suspicious)
        suspicious = result;
    }
    /* A short run embedded inside PCM can be a real cut. */
    for (guint i = 0; i < self->layout_count && !suspicious; ++i)
      if (self->layouts[i].streak >= SHORT_RUN && GST_AUDIO_INFO_RATE(&self->info) >= 176400)
        suspicious = STILL_DOP_GUARD_ENCODED;
  }
  gst_audio_buffer_unmap(&audio);
  if (suspicious) {
    gst_buffer_unref(buffer);
    return reject_carrier(self, suspicious);
  }
  queue_item(self, GST_MINI_OBJECT_CAST(buffer));
  return push_ready(self, self->frames - lookahead_frames(self));
}

static gboolean
set_caps(StillDopGuard *self, GstCaps *caps)
{
  if (!gst_audio_info_from_caps(&self->info, caps) ||
      GST_AUDIO_INFO_CHANNELS(&self->info) > MAX_CHANNELS)
    return FALSE;
  self->layout_count = 0;
  self->right_aligned_alternative = FALSE;
  const gint depth = GST_AUDIO_INFO_DEPTH(&self->info);
  if (!GST_AUDIO_INFO_IS_INTEGER(&self->info) || (depth != 24 && depth != 32))
    return TRUE;
  const guint width = (guint) GST_AUDIO_INFO_WIDTH(&self->info) / 8;
  const gboolean le = GST_AUDIO_INFO_IS_LITTLE_ENDIAN(&self->info);
  self->byte_offsets[0] = le ? (guint) depth / 8 - 1 : width - (guint) depth / 8;
  self->layout_count = 1;
  if (depth == 32) {
    self->byte_offsets[1] = le ? 2 : 1;
    self->layout_count = 2;
    self->right_aligned_alternative = TRUE;
  }
  return TRUE;
}

static gboolean
guard_event(GstPad *pad, GstObject *parent, GstEvent *event)
{
  StillDopGuard *self = (StillDopGuard *) parent;
  (void) pad;
  switch (GST_EVENT_TYPE(event)) {
    case GST_EVENT_FLUSH_START:
      /* Non-serialized: unblock a concurrent downstream push. */
      break;
    case GST_EVENT_FLUSH_STOP:
      drop_pending(self);
      reset_markers(self);
      break;
    case GST_EVENT_STREAM_START:
    case GST_EVENT_SEGMENT:
    case GST_EVENT_CAPS:
    case GST_EVENT_EOS:
      if (self->failed || finish_segment(self) != GST_FLOW_OK) {
        gst_event_unref(event);
        return FALSE;
      }
      if (GST_EVENT_TYPE(event) == GST_EVENT_CAPS) {
        GstCaps *caps;
        gst_event_parse_caps(event, &caps);
        if (!set_caps(self, caps)) {
          gst_event_unref(event);
          return FALSE;
        }
      }
      break;
    default:
      if (GST_EVENT_IS_SERIALIZED(event) && !g_queue_is_empty(&self->pending)) {
        queue_item(self, GST_MINI_OBJECT_CAST(event));
        return TRUE;
      }
      break;
  }
  return gst_pad_push_event(self->out, event);
}

static GstStateChangeReturn
guard_change_state(GstElement *element, GstStateChange transition)
{
  const GstStateChangeReturn result =
      GST_ELEMENT_CLASS(still_dop_guard_parent_class)->change_state(element, transition);
  if (transition == GST_STATE_CHANGE_PAUSED_TO_READY) {
    StillDopGuard *self = (StillDopGuard *) element;
    drop_pending(self);
    reset_markers(self);
    gst_audio_info_init(&self->info);
    self->layout_count = 0;
    self->failed = FALSE;
  }
  return result;
}

static void
guard_finalize(GObject *object)
{
  drop_pending((StillDopGuard *) object);
  G_OBJECT_CLASS(still_dop_guard_parent_class)->finalize(object);
}

static void
still_dop_guard_class_init(StillDopGuardClass *klass)
{
  GstElementClass *element = GST_ELEMENT_CLASS(klass);
  gst_element_class_set_static_metadata(element, "Still DoP guard", "Filter/Audio",
      "Rejects DSD carrier data before the PCM route", "Still");
  gst_element_class_add_static_pad_template(element, &input_template);
  gst_element_class_add_static_pad_template(element, &output_template);
  element->change_state = guard_change_state;
  G_OBJECT_CLASS(klass)->finalize = guard_finalize;
}

static void
still_dop_guard_init(StillDopGuard *self)
{
  GstPad *in = gst_pad_new_from_static_template(&input_template, "sink");
  self->out = gst_pad_new_from_static_template(&output_template, "src");
  GST_PAD_SET_PROXY_CAPS(in);
  GST_PAD_SET_PROXY_CAPS(self->out);
  GST_PAD_SET_PROXY_ALLOCATION(in);
  gst_pad_set_chain_function(in, GST_DEBUG_FUNCPTR(guard_chain));
  gst_pad_set_event_function(in, GST_DEBUG_FUNCPTR(guard_event));
  gst_element_add_pad(GST_ELEMENT(self), in);
  gst_element_add_pad(GST_ELEMENT(self), self->out);
  gst_audio_info_init(&self->info);
  g_queue_init(&self->pending);
}

GstElement *
still_dop_guard_new(void)
{
  return GST_ELEMENT(g_object_new(still_dop_guard_get_type(), NULL));
}
