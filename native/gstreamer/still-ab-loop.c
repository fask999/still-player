#include "still-ab-loop.h"
#include "gst-media-source.h"

#include <gst/app/gstappsink.h>
#include <gst/audio/audio.h>
#include <math.h>
#include <string.h>

#define AB_LOOP_MAX_SECONDS 120u
#define AB_LOOP_MAX_BYTES ((gsize) (96u * 1024u * 1024u))
#define AB_LOOP_QUEUE_OVERHEAD ((gsize) (256u * 1024u))
#define AB_LOOP_INITIAL_HISTORY_BYTES ((gsize) (256u * 1024u))
#define AB_LOOP_MAX_CHANNELS 64
#define AB_LOOP_MAX_RATE 768000u

typedef struct {
    GstMiniObject *object;
    gboolean is_event;
} PendingItem;

typedef struct _BackfillJob BackfillJob;

struct _BackfillJob {
    StillAbLoop *owner;
    gchar *uri;
    gchar *witness;
    GstAudioInfo info;
    guint64 generation;
    guint64 a_frame;
    guint64 b_frame;
    guint bpf;
    guint8 *buffer;
    gsize buffer_bytes;
    gint cancelled;
    gboolean ok;
    const gchar *error_code;
    GThread *thread;
};

struct _StillAbLoop {
    GstElement parent;
    GstPad *sink;
    GstPad *src;

    GMutex lock;
    GCond cond;

    /* Source configuration */
    gchar *uri;
    gchar *witness;
    gint64 range_start_ns;
    gint64 range_stop_ns;
    gint64 duration_ns;

    /* Negotiated PCM format */
    GstAudioInfo info;
    GstCaps *caps;
    gboolean format_valid;
    gboolean format_supported;
    guint32 sample_rate;
    guint32 channels;
    guint32 bpf;

    /* Upstream segment & frame tracking */
    GstSegment segment;
    guint32 segment_seqnum;
    gboolean have_segment;
    gboolean downstream_seg_widened;
    gboolean have_expected_pts;
    GstClockTime expected_pts;
    guint64 next_source_frame;
    guint64 downstream_frame;
    GstClockTime last_linear_pts;
    guint64 last_linear_offset;
    gboolean have_last_linear_offset;

    /* Post-loop monotonic output adjustment */
    GstClockTimeDiff pts_offset;
    guint64 frame_offset;
    gboolean have_output_offset;

    /* Loop state */
    StillAbLoopPhase phase;
    guint64 command_seq;
    guint64 generation;
    gboolean has_a;
    gboolean has_b;
    gboolean has_logical;
    gboolean has_commit;
    guint64 a_frame;
    guint64 b_frame;
    guint64 crossfade_frames;
    guint64 effective_period_frames;
    guint64 commit_frame;
    guint64 logical_frame;
    guint64 output_frames;
    const gchar *last_error_code;

    /* Bounded PCM buffer used for both marked history and active loop */
    guint8 *pcm_buf;
    gsize pcm_cap;
    gsize pcm_bytes;
    guint64 hist_start_frame;
    guint64 hist_end_frame;
    gboolean hist_recording;
    gboolean hist_valid;
    gboolean hist_overflow;

    /* Backfill worker */
    BackfillJob *backfill;
    gboolean needs_backfill;
    gboolean backfill_ready;
    gboolean backfill_failed;

    /* Active loop playback cursor */
    guint64 cursor;
    guint64 cf_index;
    gboolean in_crossfade;
    gboolean clear_requested;
    GstClockTime output_pts_cursor;
    guint64 output_offset_cursor;
    gboolean have_output_cursor;
    guint64 chunk_frames;
    guint8 *scratch_buf;
    gsize scratch_bytes;

    /* Held bytes between [B-F, B) if waiting for B/EOS */
    guint64 held_tail_start;
    guint64 held_tail_end;
    gboolean holding_tail;

    /* Pending upstream items starting at frame B (or EOS) */
    GQueue pending_items;

    /* Coordination flags */
    gboolean paused;
    gboolean flushing;
    gboolean stopping;
    gboolean task_running;
    gboolean eos_forwarded;
};

typedef GstElementClass StillAbLoopClass;

G_DEFINE_TYPE(StillAbLoop, still_ab_loop, GST_TYPE_ELEMENT)

static GstStaticPadTemplate sink_template = GST_STATIC_PAD_TEMPLATE(
    "sink", GST_PAD_SINK, GST_PAD_ALWAYS, GST_STATIC_CAPS("audio/x-raw"));
static GstStaticPadTemplate src_template = GST_STATIC_PAD_TEMPLATE(
    "src", GST_PAD_SRC, GST_PAD_ALWAYS, GST_STATIC_CAPS("audio/x-raw"));

const gchar *
still_ab_loop_phase_name(StillAbLoopPhase phase)
{
    switch (phase) {
        case STILL_AB_LOOP_MARKED: return "marked";
        case STILL_AB_LOOP_PREPARING: return "preparing";
        case STILL_AB_LOOP_ACTIVE: return "active";
        case STILL_AB_LOOP_CLEARING: return "clearing";
        case STILL_AB_LOOP_OFF:
        default: return "off";
    }
}

static gboolean
is_supported_format(const GstAudioInfo *info)
{
    if (!GST_AUDIO_INFO_IS_VALID(info) ||
        GST_AUDIO_INFO_LAYOUT(info) != GST_AUDIO_LAYOUT_INTERLEAVED)
        return FALSE;
    const gint rate = GST_AUDIO_INFO_RATE(info);
    const gint channels = GST_AUDIO_INFO_CHANNELS(info);
    const gint bpf = GST_AUDIO_INFO_BPF(info);
    if (rate <= 0 || rate > (gint) AB_LOOP_MAX_RATE ||
        channels <= 0 || channels > AB_LOOP_MAX_CHANNELS || bpf <= 0)
        return FALSE;
    const GstAudioFormat fmt = GST_AUDIO_INFO_FORMAT(info);
    switch (fmt) {
        case GST_AUDIO_FORMAT_S16LE:
            return bpf == channels * 2;
        case GST_AUDIO_FORMAT_S24LE:
            return bpf == channels * 3;
        case GST_AUDIO_FORMAT_S24_32LE:
        case GST_AUDIO_FORMAT_S32LE:
        case GST_AUDIO_FORMAT_F32LE:
            return bpf == channels * 4;
        case GST_AUDIO_FORMAT_F64LE:
            return bpf == channels * 8;
        default:
            return FALSE;
    }
}

static void
pending_item_free(gpointer data)
{
    PendingItem *item = data;
    if (item->object)
        gst_mini_object_unref(item->object);
    g_free(item);
}

static void
clear_buffers_locked(StillAbLoop *self)
{
    g_clear_pointer(&self->pcm_buf, g_free);
    self->pcm_cap = 0;
    self->pcm_bytes = 0;
    g_clear_pointer(&self->scratch_buf, g_free);
    self->scratch_bytes = 0;
    self->chunk_frames = 0;
    self->hist_start_frame = 0;
    self->hist_end_frame = 0;
    self->hist_recording = FALSE;
    self->hist_valid = FALSE;
    self->hist_overflow = FALSE;
    self->holding_tail = FALSE;
    self->held_tail_start = 0;
    self->held_tail_end = 0;
    self->needs_backfill = FALSE;
    self->backfill_ready = FALSE;
    self->backfill_failed = FALSE;
    self->cursor = 0;
    self->cf_index = 0;
    self->in_crossfade = FALSE;
    self->clear_requested = FALSE;
    self->have_output_cursor = FALSE;
    self->output_pts_cursor = GST_CLOCK_TIME_NONE;
    self->output_offset_cursor = 0;
}

static void
clear_range_metadata_locked(StillAbLoop *self)
{
    self->has_a = FALSE;
    self->has_b = FALSE;
    self->has_logical = FALSE;
    self->has_commit = FALSE;
    self->a_frame = 0;
    self->b_frame = 0;
    self->crossfade_frames = 0;
    self->effective_period_frames = 0;
    self->commit_frame = 0;
    self->logical_frame = 0;
}

static BackfillJob *
detach_backfill_locked(StillAbLoop *self)
{
    BackfillJob *job = self->backfill;
    self->backfill = NULL;
    if (job)
        g_atomic_int_set(&job->cancelled, 1);
    return job;
}

static void
free_backfill_job(BackfillJob *job)
{
    if (!job)
        return;
    if (job->thread)
        g_thread_join(job->thread);
    g_free(job->uri);
    g_free(job->witness);
    g_free(job->buffer);
    g_free(job);
}

static gboolean
compute_budget(guint32 rate, guint32 bpf, guint64 loop_frames, guint64 crossfade,
               gsize *out_loop_bytes, gsize *out_chunk_frames, gsize *out_scratch_bytes,
               const gchar **error_code, const gchar **error_message)
{
    const guint64 max_frames = (guint64) rate * (guint64) AB_LOOP_MAX_SECONDS;
    if (loop_frames > max_frames) {
        *error_code = "AB_LOOP_BUDGET";
        *error_message = "The A-B loop duration exceeds the 120-second limit.";
        return FALSE;
    }
    if (bpf == 0 || loop_frames > (guint64) AB_LOOP_MAX_BYTES / (guint64) bpf) {
        *error_code = "AB_LOOP_BUDGET";
        *error_message = "The A-B loop memory requirement exceeds the 96 MiB budget.";
        return FALSE;
    }
    const gsize loop_bytes = (gsize) (loop_frames * (guint64) bpf);
    if (crossfade > (guint64) AB_LOOP_MAX_BYTES / (guint64) bpf) {
        *error_code = "AB_LOOP_BUDGET";
        *error_message = "The A-B crossfade buffer exceeds the 96 MiB budget.";
        return FALSE;
    }
    const gsize crossfade_bytes = (gsize) (crossfade * (guint64) bpf);
    const guint64 target_chunk = MAX((guint64) 1u, MIN((guint64) (rate / 20u), (guint64) 4096u));
    const gsize chunk_frames = (gsize) MIN(loop_frames, target_chunk);
    const gsize scratch_bytes = chunk_frames * (gsize) bpf;
    if (crossfade_bytes > AB_LOOP_MAX_BYTES - AB_LOOP_QUEUE_OVERHEAD ||
        scratch_bytes > AB_LOOP_MAX_BYTES - AB_LOOP_QUEUE_OVERHEAD - crossfade_bytes ||
        loop_bytes > AB_LOOP_MAX_BYTES - AB_LOOP_QUEUE_OVERHEAD - crossfade_bytes - scratch_bytes) {
        *error_code = "AB_LOOP_BUDGET";
        *error_message = "The total A-B loop memory requirement exceeds the 96 MiB budget.";
        return FALSE;
    }
    *out_loop_bytes = loop_bytes;
    *out_chunk_frames = chunk_frames;
    *out_scratch_bytes = scratch_bytes;
    return TRUE;
}

static gboolean
compute_authorized_bounds_locked(const StillAbLoop *self, guint64 *start_frame,
                                 gboolean *has_end, guint64 *end_frame)
{
    if (!self->format_valid || self->sample_rate == 0)
        return FALSE;
    const guint64 start_ns = self->range_start_ns > 0 ? (guint64) self->range_start_ns : 0u;
    *start_frame = gst_util_uint64_scale_round(start_ns, (guint64) self->sample_rate, GST_SECOND);
    gint64 stop_ns = -1;
    if (self->range_stop_ns >= 0)
        stop_ns = self->range_stop_ns;
    else if (self->duration_ns >= 0)
        stop_ns = self->duration_ns;
    if (stop_ns >= 0) {
        *has_end = TRUE;
        *end_frame = gst_util_uint64_scale_round((guint64) stop_ns, (guint64) self->sample_rate, GST_SECOND);
    } else {
        *has_end = FALSE;
        *end_frame = 0;
    }
    return TRUE;
}

static gboolean
buffer_stream_ns(const GstSegment *segment, GstClockTime pts, guint64 *stream_ns)
{
    if (segment->format != GST_FORMAT_TIME || !GST_CLOCK_TIME_IS_VALID(pts))
        return FALSE;
    const gint sign = gst_segment_to_stream_time_full(segment, GST_FORMAT_TIME, pts, stream_ns);
    return sign == 1;
}

static void
crossfade_samples(GstAudioFormat format, guint32 channels, guint32 bpf,
                  const guint8 *tail_base, const guint8 *head_base,
                  guint8 *dest, guint64 cf_start, guint64 count, guint64 cf_total)
{
    const gdouble denom = (gdouble) (cf_total - 1u);
    for (guint64 k = 0; k < count; ++k) {
        const guint64 i = cf_start + k;
        const gdouble head_w = 0.5 * (1.0 - cos(G_PI * (gdouble) i / denom));
        const gdouble tail_w = 1.0 - head_w;
        const guint8 *tp = tail_base + (gsize) (i * (guint64) bpf);
        const guint8 *hp = head_base + (gsize) (i * (guint64) bpf);
        guint8 *dp = dest + (gsize) (k * (guint64) bpf);

        switch (format) {
            case GST_AUDIO_FORMAT_S16LE:
                for (guint32 ch = 0; ch < channels; ++ch) {
                    const gdouble tv = (gdouble) (gint16) GST_READ_UINT16_LE(tp + (gsize) ch * 2u);
                    const gdouble hv = (gdouble) (gint16) GST_READ_UINT16_LE(hp + (gsize) ch * 2u);
                    gint64 v = (gint64) llround(tv * tail_w + hv * head_w);
                    if (v < -32768)
                        v = -32768;
                    else if (v > 32767)
                        v = 32767;
                    GST_WRITE_UINT16_LE(dp + (gsize) ch * 2u, (guint16) (gint16) v);
                }
                break;
            case GST_AUDIO_FORMAT_S24LE:
                for (guint32 ch = 0; ch < channels; ++ch) {
                    guint32 tu = GST_READ_UINT24_LE(tp + (gsize) ch * 3u);
                    guint32 hu = GST_READ_UINT24_LE(hp + (gsize) ch * 3u);
                    if (tu & 0x00800000u)
                        tu |= 0xFF000000u;
                    if (hu & 0x00800000u)
                        hu |= 0xFF000000u;
                    const gdouble tv = (gdouble) (gint32) tu;
                    const gdouble hv = (gdouble) (gint32) hu;
                    gint64 v = (gint64) llround(tv * tail_w + hv * head_w);
                    if (v < -8388608)
                        v = -8388608;
                    else if (v > 8388607)
                        v = 8388607;
                    GST_WRITE_UINT24_LE(dp + (gsize) ch * 3u, ((guint32) (gint32) v) & 0x00FFFFFFu);
                }
                break;
            case GST_AUDIO_FORMAT_S24_32LE:
                for (guint32 ch = 0; ch < channels; ++ch) {
                    guint32 tu = GST_READ_UINT32_LE(tp + (gsize) ch * 4u) & 0x00FFFFFFu;
                    guint32 hu = GST_READ_UINT32_LE(hp + (gsize) ch * 4u) & 0x00FFFFFFu;
                    if (tu & 0x00800000u)
                        tu |= 0xFF000000u;
                    if (hu & 0x00800000u)
                        hu |= 0xFF000000u;
                    const gdouble tv = (gdouble) (gint32) tu;
                    const gdouble hv = (gdouble) (gint32) hu;
                    gint64 v = (gint64) llround(tv * tail_w + hv * head_w);
                    if (v < -8388608)
                        v = -8388608;
                    else if (v > 8388607)
                        v = 8388607;
                    GST_WRITE_UINT32_LE(dp + (gsize) ch * 4u, (guint32) (gint32) v);
                }
                break;
            case GST_AUDIO_FORMAT_S32LE:
                for (guint32 ch = 0; ch < channels; ++ch) {
                    const gdouble tv = (gdouble) (gint32) GST_READ_UINT32_LE(tp + (gsize) ch * 4u);
                    const gdouble hv = (gdouble) (gint32) GST_READ_UINT32_LE(hp + (gsize) ch * 4u);
                    gint64 v = (gint64) llround(tv * tail_w + hv * head_w);
                    if (v < (gint64) G_MININT32)
                        v = (gint64) G_MININT32;
                    else if (v > (gint64) G_MAXINT32)
                        v = (gint64) G_MAXINT32;
                    GST_WRITE_UINT32_LE(dp + (gsize) ch * 4u, (guint32) (gint32) v);
                }
                break;
            case GST_AUDIO_FORMAT_F32LE:
                for (guint32 ch = 0; ch < channels; ++ch) {
                    const gdouble tv = (gdouble) GST_READ_FLOAT_LE(tp + (gsize) ch * 4u);
                    const gdouble hv = (gdouble) GST_READ_FLOAT_LE(hp + (gsize) ch * 4u);
                    gdouble v = tv * tail_w + hv * head_w;
                    if (!isfinite(v))
                        v = 0.0;
                    else if (v < -1.0)
                        v = -1.0;
                    else if (v > 1.0)
                        v = 1.0;
                    GST_WRITE_FLOAT_LE(dp + (gsize) ch * 4u, (gfloat) v);
                }
                break;
            case GST_AUDIO_FORMAT_F64LE:
                for (guint32 ch = 0; ch < channels; ++ch) {
                    const gdouble tv = GST_READ_DOUBLE_LE(tp + (gsize) ch * 8u);
                    const gdouble hv = GST_READ_DOUBLE_LE(hp + (gsize) ch * 8u);
                    gdouble v = tv * tail_w + hv * head_w;
                    if (!isfinite(v))
                        v = 0.0;
                    else if (v < -1.0)
                        v = -1.0;
                    else if (v > 1.0)
                        v = 1.0;
                    GST_WRITE_DOUBLE_LE(dp + (gsize) ch * 8u, v);
                }
                break;
            default:
                break;
        }
    }
}

static gboolean
append_history_locked(StillAbLoop *self, guint64 frame_start, const guint8 *data, guint64 frames)
{
    if (!self->hist_recording || self->hist_overflow || frames == 0)
        return FALSE;
    const guint64 frame_end = frame_start + frames;
    if (frame_end <= self->hist_start_frame)
        return TRUE;
    if (frame_start > self->hist_end_frame) {
        self->hist_valid = FALSE;
        self->hist_recording = FALSE;
        return FALSE;
    }
    const guint64 take_start = MAX(frame_start, self->hist_end_frame);
    if (take_start >= frame_end)
        return TRUE;
    const guint64 src_skip = take_start - frame_start;
    const guint64 take_frames = frame_end - take_start;
    const guint64 max_frames = (self->phase == STILL_AB_LOOP_PREPARING && self->has_b)
        ? (self->b_frame - self->a_frame)
        : (guint64) self->sample_rate * (guint64) AB_LOOP_MAX_SECONDS;
    const guint64 current_frames = self->hist_end_frame - self->hist_start_frame;
    if (current_frames >= max_frames) {
        if (self->phase == STILL_AB_LOOP_PREPARING)
            return TRUE;
        self->hist_overflow = TRUE;
        self->hist_recording = FALSE;
        return FALSE;
    }
    const guint64 clamped_take = MIN(take_frames, max_frames - current_frames);
    const gsize max_bytes = self->phase == STILL_AB_LOOP_PREPARING
        ? self->pcm_cap
        : (AB_LOOP_MAX_BYTES - AB_LOOP_QUEUE_OVERHEAD - (gsize) (512u * 1024u));
    if (clamped_take > (guint64) max_bytes / (guint64) self->bpf) {
        self->hist_overflow = TRUE;
        self->hist_recording = FALSE;
        return FALSE;
    }
    const gsize add_bytes = (gsize) (clamped_take * (guint64) self->bpf);
    if (self->pcm_bytes > max_bytes || add_bytes > max_bytes - self->pcm_bytes) {
        self->hist_overflow = TRUE;
        self->hist_recording = FALSE;
        return FALSE;
    }
    const gsize needed = self->pcm_bytes + add_bytes;
    if (needed > self->pcm_cap) {
        gsize new_cap = self->pcm_cap ? self->pcm_cap : AB_LOOP_INITIAL_HISTORY_BYTES;
        while (new_cap < needed && new_cap < max_bytes) {
            if (new_cap > max_bytes / 2u) {
                new_cap = max_bytes;
                break;
            }
            new_cap *= 2u;
        }
        if (new_cap < needed)
            new_cap = needed;
        guint8 *grown = g_try_realloc(self->pcm_buf, new_cap);
        if (!grown) {
            self->hist_overflow = TRUE;
            self->hist_recording = FALSE;
            return FALSE;
        }
        self->pcm_buf = grown;
        self->pcm_cap = new_cap;
    }
    memcpy(self->pcm_buf + self->pcm_bytes, data + (gsize) (src_skip * (guint64) self->bpf), add_bytes);
    self->pcm_bytes += add_bytes;
    self->hist_end_frame += clamped_take;
    self->hist_valid = TRUE;
    return TRUE;
}

static gboolean
enable_aux_audio_flags(GstElement *playbin)
{
    GParamSpec *flags = g_object_class_find_property(G_OBJECT_GET_CLASS(playbin), "flags");
    if (!flags || !G_IS_PARAM_SPEC_FLAGS(flags))
        return FALSE;
    GFlagsClass *values = G_PARAM_SPEC_FLAGS(flags)->flags_class;
    const GFlagsValue *audio = g_flags_get_value_by_nick(values, "audio");
    const GFlagsValue *mode = g_flags_get_value_by_nick(values, "native-audio");
    if (!audio || !mode)
        return FALSE;
    g_object_set(playbin, "flags", audio->value | mode->value, NULL);
    return TRUE;
}

static gpointer
run_backfill(gpointer data)
{
    BackfillJob *job = data;
    GstElement *pipeline = gst_element_factory_make("playbin", "still-ab-backfill");
    GstElement *bin = NULL;
    GstElement *appsink = NULL;
    GstCaps *target_caps = NULL;
    StillMediaPcm aux_pcm = {0};
    GError *err = NULL;
    gboolean ok = FALSE;
    const gchar *error_code = "AB_LOOP_TOO_LATE";
    GstSegment aux_segment;
    gst_segment_init(&aux_segment, GST_FORMAT_UNDEFINED);
    gboolean have_expected = FALSE;
    GstClockTime expected_pts = GST_CLOCK_TIME_NONE;
    guint64 next_frame = 0;
    const guint64 total_frames = job->b_frame - job->a_frame;
    guint64 copied_frames = 0;
    const guint32 rate = (guint32) GST_AUDIO_INFO_RATE(&job->info);

    if (!pipeline || !enable_aux_audio_flags(pipeline))
        goto done;
    gst_object_ref_sink(pipeline);

    bin = gst_bin_new("still-ab-backfill-bin");
    gst_object_ref_sink(bin);
    GstElement *conv = gst_element_factory_make("audioconvert", NULL);
    GstElement *capsf = gst_element_factory_make("capsfilter", NULL);
    appsink = gst_element_factory_make("appsink", NULL);
    if (!conv || !capsf || !appsink) {
        if (conv)
            gst_object_unref(conv);
        if (capsf)
            gst_object_unref(capsf);
        if (appsink) {
            gst_object_unref(appsink);
            appsink = NULL;
        }
        goto done;
    }
    gst_util_set_object_arg(G_OBJECT(conv), "dithering", "none");
    gst_util_set_object_arg(G_OBJECT(conv), "noise-shaping", "none");
    target_caps = gst_audio_info_to_caps(&job->info);
    g_object_set(capsf, "caps", target_caps, NULL);
    g_object_set(appsink, "sync", FALSE, "async", FALSE, "max-buffers", 4u, "drop", FALSE,
                 "enable-last-sample", FALSE, NULL);
    if (!gst_bin_add(GST_BIN(bin), conv) || !gst_bin_add(GST_BIN(bin), capsf) ||
        !gst_bin_add(GST_BIN(bin), appsink) ||
        !gst_element_link_many(conv, capsf, appsink, NULL))
        goto done;
    GstPad *sink_pad = gst_element_get_static_pad(conv, "sink");
    GstPad *ghost = gst_ghost_pad_new("sink", sink_pad);
    gst_object_unref(sink_pad);
    if (!ghost || !gst_element_add_pad(bin, ghost)) {
        g_clear_pointer(&ghost, gst_object_unref);
        goto done;
    }
    g_object_set(pipeline, "audio-sink", bin, NULL);
    gst_clear_object(&bin);

    if (!still_media_source_bind(pipeline, job->uri, job->witness, &aux_pcm, &err))
        goto done;
    if (g_atomic_int_get(&job->cancelled))
        goto done;

    if (gst_element_set_state(pipeline, GST_STATE_PAUSED) == GST_STATE_CHANGE_FAILURE)
        goto done;
    GstState cur = GST_STATE_VOID_PENDING;
    GstState pend = GST_STATE_VOID_PENDING;
    if (gst_element_get_state(pipeline, &cur, &pend, 3 * GST_SECOND) != GST_STATE_CHANGE_SUCCESS ||
        cur != GST_STATE_PAUSED)
        goto done;
    if (g_atomic_int_get(&job->cancelled))
        goto done;

    const guint64 a_ns = gst_util_uint64_scale(job->a_frame, GST_SECOND, (guint64) rate);
    const guint64 seek_start = a_ns > 50u * GST_MSECOND ? a_ns - 50u * GST_MSECOND : 0u;
    const guint64 b_ns = gst_util_uint64_scale_ceil(job->b_frame, GST_SECOND, (guint64) rate);
    const guint64 seek_stop = b_ns + 50u * GST_MSECOND;
    GstEvent *seek = gst_event_new_seek(1.0, GST_FORMAT_TIME,
        GST_SEEK_FLAG_FLUSH | GST_SEEK_FLAG_ACCURATE,
        GST_SEEK_TYPE_SET, (gint64) seek_start,
        GST_SEEK_TYPE_SET, (gint64) seek_stop);
    const gboolean sought = gst_element_send_event(pipeline, seek);
    if (!sought)
        goto done;
    if (gst_element_get_state(pipeline, &cur, &pend, 3 * GST_SECOND) != GST_STATE_CHANGE_SUCCESS ||
        cur != GST_STATE_PAUSED)
        goto done;
    if (gst_element_set_state(pipeline, GST_STATE_PLAYING) == GST_STATE_CHANGE_FAILURE)
        goto done;

    const GstClockTime tolerance = gst_util_uint64_scale_ceil(2u, GST_SECOND, (guint64) rate);
    while (!g_atomic_int_get(&job->cancelled) && copied_frames < total_frames) {
        GstSample *sample = gst_app_sink_try_pull_sample(GST_APP_SINK(appsink), 20 * GST_MSECOND);
        if (!sample) {
            if (gst_app_sink_is_eos(GST_APP_SINK(appsink)))
                break;
            continue;
        }
        const GstSegment *seg = gst_sample_get_segment(sample);
        if (seg)
            gst_segment_copy_into(seg, &aux_segment);
        GstCaps *scaps = gst_sample_get_caps(sample);
        GstAudioInfo sinfo;
        if (!scaps || !gst_audio_info_from_caps(&sinfo, scaps) ||
            !gst_audio_info_is_equal(&sinfo, &job->info)) {
            gst_sample_unref(sample);
            error_code = "AB_LOOP_UNSUPPORTED";
            break;
        }
        GstBuffer *buf = gst_sample_get_buffer(sample);
        GstMapInfo map;
        if (!buf || !GST_BUFFER_PTS_IS_VALID(buf) || !gst_buffer_map(buf, &map, GST_MAP_READ)) {
            gst_sample_unref(sample);
            break;
        }
        if (map.size % job->bpf != 0) {
            gst_buffer_unmap(buf, &map);
            gst_sample_unref(sample);
            break;
        }
        const guint64 frames = map.size / job->bpf;
        if (frames > 0) {
            const GstClockTime pts = GST_BUFFER_PTS(buf);
            guint64 buf_start = 0;
            if (!have_expected || GST_BUFFER_FLAG_IS_SET(buf, GST_BUFFER_FLAG_DISCONT) ||
                !GST_CLOCK_TIME_IS_VALID(expected_pts) ||
                ABS(GST_CLOCK_DIFF(expected_pts, pts)) > (GstClockTimeDiff) tolerance) {
                guint64 stream_ns = 0;
                if (!buffer_stream_ns(&aux_segment, pts, &stream_ns)) {
                    gst_buffer_unmap(buf, &map);
                    gst_sample_unref(sample);
                    break;
                }
                buf_start = gst_util_uint64_scale_round(stream_ns, (guint64) rate, GST_SECOND);
                have_expected = TRUE;
            } else {
                buf_start = next_frame;
            }
            next_frame = buf_start + frames;
            expected_pts = pts + gst_util_uint64_scale_round(frames, GST_SECOND, (guint64) rate);

            const guint64 want_frame = job->a_frame + copied_frames;
            if (buf_start > want_frame) {
                gst_buffer_unmap(buf, &map);
                gst_sample_unref(sample);
                break;
            }
            if (next_frame > want_frame) {
                const guint64 skip = want_frame - buf_start;
                const guint64 take = MIN(next_frame - want_frame, total_frames - copied_frames);
                memcpy(job->buffer + (gsize) (copied_frames * (guint64) job->bpf),
                       map.data + (gsize) (skip * (guint64) job->bpf),
                       (gsize) (take * (guint64) job->bpf));
                copied_frames += take;
            }
        }
        gst_buffer_unmap(buf, &map);
        gst_sample_unref(sample);
    }

    ok = !g_atomic_int_get(&job->cancelled) && copied_frames == total_frames;

done:
    if (pipeline) {
        gst_element_set_state(pipeline, GST_STATE_NULL);
        gst_object_unref(pipeline);
    }
    gst_clear_object(&bin);
    gst_clear_caps(&target_caps);
    g_clear_error(&err);

    StillAbLoop *self = job->owner;
    g_mutex_lock(&self->lock);
    if (self->backfill == job && self->generation == job->generation &&
        !g_atomic_int_get(&job->cancelled)) {
        self->backfill = NULL;
        if (ok) {
            g_free(self->pcm_buf);
            self->pcm_buf = job->buffer;
            self->pcm_cap = job->buffer_bytes;
            self->pcm_bytes = job->buffer_bytes;
            job->buffer = NULL;
            self->hist_start_frame = job->a_frame;
            self->hist_end_frame = job->b_frame;
            self->hist_valid = TRUE;
            self->backfill_ready = TRUE;
            self->backfill_failed = FALSE;
        } else {
            self->backfill_failed = TRUE;
            self->last_error_code = error_code;
        }
        g_cond_broadcast(&self->cond);
        g_mutex_unlock(&self->lock);
        if (job->thread) {
            g_thread_unref(job->thread);
            job->thread = NULL;
        }
        g_free(job->uri);
        g_free(job->witness);
        g_free(job->buffer);
        g_free(job);
    } else {
        g_mutex_unlock(&self->lock);
    }
    return NULL;
}

static GstBuffer *
apply_output_offset(StillAbLoop *self, GstBuffer *buf)
{
    if (!self->have_output_offset || (self->pts_offset == 0 && self->frame_offset == 0))
        return buf;
    buf = gst_buffer_make_writable(buf);
    if (!buf)
        return NULL;
    if (GST_BUFFER_PTS_IS_VALID(buf)) {
        const GstClockTime pts = GST_BUFFER_PTS(buf);
        const gint64 shifted = (gint64) pts + self->pts_offset;
        GST_BUFFER_PTS(buf) = shifted >= 0 ? (GstClockTime) shifted : 0;
    }
    if (GST_BUFFER_DTS_IS_VALID(buf)) {
        const GstClockTime dts = GST_BUFFER_DTS(buf);
        const gint64 shifted = (gint64) dts + self->pts_offset;
        GST_BUFFER_DTS(buf) = shifted >= 0 ? (GstClockTime) shifted : 0;
    }
    if (GST_BUFFER_OFFSET_IS_VALID(buf))
        GST_BUFFER_OFFSET(buf) += self->frame_offset;
    if (GST_BUFFER_OFFSET_END_IS_VALID(buf))
        GST_BUFFER_OFFSET_END(buf) += self->frame_offset;
    return buf;
}

static void
maybe_widen_downstream_segment(StillAbLoop *self)
{
    GstSegment seg;
    guint32 seqnum;
    g_mutex_lock(&self->lock);
    if (!self->have_segment || self->downstream_seg_widened ||
        self->segment.format != GST_FORMAT_TIME ||
        !GST_CLOCK_TIME_IS_VALID(self->segment.stop)) {
        g_mutex_unlock(&self->lock);
        return;
    }
    gst_segment_copy_into(&self->segment, &seg);
    seg.stop = GST_CLOCK_TIME_NONE;
    seqnum = self->segment_seqnum;
    self->downstream_seg_widened = TRUE;
    g_mutex_unlock(&self->lock);

    GstEvent *event = gst_event_new_segment(&seg);
    gst_event_set_seqnum(event, seqnum);
    gst_pad_push_event(self->src, event);
}

static void
still_ab_loop_task(gpointer data)
{
    StillAbLoop *self = data;
    g_mutex_lock(&self->lock);

    if (self->flushing || self->stopping) {
        self->task_running = FALSE;
        g_cond_broadcast(&self->cond);
        g_mutex_unlock(&self->lock);
        gst_pad_pause_task(self->src);
        return;
    }
    while (self->paused && !self->flushing && !self->stopping &&
           self->phase != STILL_AB_LOOP_OFF) {
        g_cond_wait(&self->cond, &self->lock);
    }
    if (self->flushing || self->stopping || self->phase == STILL_AB_LOOP_OFF) {
        self->task_running = FALSE;
        g_cond_broadcast(&self->cond);
        g_mutex_unlock(&self->lock);
        gst_pad_pause_task(self->src);
        return;
    }

    if (self->phase == STILL_AB_LOOP_CLEARING && !self->holding_tail &&
        !self->pcm_buf && g_queue_is_empty(&self->pending_items)) {
        clear_buffers_locked(self);
        clear_range_metadata_locked(self);
        self->phase = STILL_AB_LOOP_OFF;
        self->task_running = FALSE;
        g_cond_broadcast(&self->cond);
        g_mutex_unlock(&self->lock);
        gst_pad_pause_task(self->src);
        return;
    }

    if (self->holding_tail) {
        const guint64 end_off = self->held_tail_end - self->a_frame;
        const guint64 remaining = end_off > self->cursor ? end_off - self->cursor : 0u;
        if (remaining > 0) {
            const guint64 emit = MIN(remaining, self->chunk_frames);
            const gsize bytes = (gsize) (emit * (guint64) self->bpf);
            GstBuffer *buf = gst_buffer_new_allocate(NULL, bytes, NULL);
            if (!buf) {
                self->flushing = TRUE;
                self->task_running = FALSE;
                g_cond_broadcast(&self->cond);
                g_mutex_unlock(&self->lock);
                gst_pad_pause_task(self->src);
                return;
            }
            gst_buffer_fill(buf, 0, self->pcm_buf + (gsize) (self->cursor * (guint64) self->bpf), bytes);
            const GstClockTime pts = self->output_pts_cursor;
            const GstClockTime dur = gst_util_uint64_scale_round(emit, GST_SECOND, (guint64) self->sample_rate);
            GST_BUFFER_PTS(buf) = pts;
            GST_BUFFER_DURATION(buf) = dur;
            if (self->have_output_cursor) {
                GST_BUFFER_OFFSET(buf) = self->output_offset_cursor;
                GST_BUFFER_OFFSET_END(buf) = self->output_offset_cursor + emit;
                self->output_offset_cursor += emit;
            }
            self->output_pts_cursor = pts + dur;
            self->cursor += emit;
            self->logical_frame = self->a_frame + self->cursor - 1u;
            self->has_logical = TRUE;
            g_mutex_unlock(&self->lock);
            gst_pad_push(self->src, buf);
            return;
        }
        self->holding_tail = FALSE;
        self->phase = STILL_AB_LOOP_CLEARING;
        g_clear_pointer(&self->pcm_buf, g_free);
        self->pcm_cap = 0;
        self->pcm_bytes = 0;
        g_clear_pointer(&self->scratch_buf, g_free);
        self->scratch_bytes = 0;
        if (g_queue_is_empty(&self->pending_items)) {
            clear_buffers_locked(self);
            clear_range_metadata_locked(self);
            self->phase = STILL_AB_LOOP_OFF;
            self->task_running = FALSE;
            g_cond_broadcast(&self->cond);
            g_mutex_unlock(&self->lock);
            gst_pad_pause_task(self->src);
            return;
        }
    }

    const guint64 loop_frames = self->b_frame - self->a_frame;
    const guint64 cf = self->crossfade_frames;
    const gboolean finishing_loop = (self->phase == STILL_AB_LOOP_CLEARING);

    if (self->pcm_buf && (!finishing_loop || self->in_crossfade || self->cursor < loop_frames)) {
        guint64 emit = 0;
        GstBuffer *buf = NULL;
        guint64 logical_end = 0;
        const guint32 rate = self->sample_rate;
        const guint32 bpf = self->bpf;

        if (self->in_crossfade) {
            const guint64 rem = cf - self->cf_index;
            emit = MIN(rem, self->chunk_frames);
            const gsize bytes = (gsize) (emit * (guint64) bpf);
            const guint8 *tail_base = self->pcm_buf + (gsize) ((loop_frames - cf) * (guint64) bpf);
            const guint8 *head_base = self->pcm_buf;
            crossfade_samples(GST_AUDIO_INFO_FORMAT(&self->info), self->channels, bpf,
                              tail_base, head_base, self->scratch_buf, self->cf_index, emit, cf);
            buf = gst_buffer_new_allocate(NULL, bytes, NULL);
            if (buf)
                gst_buffer_fill(buf, 0, self->scratch_buf, bytes);
            logical_end = self->b_frame - cf + self->cf_index + emit - 1u;
            self->cf_index += emit;
            if (self->cf_index >= cf) {
                self->in_crossfade = FALSE;
                self->cf_index = 0;
                self->cursor = cf;
            }
        } else if (!finishing_loop && self->cursor >= loop_frames - cf) {
            self->in_crossfade = TRUE;
            self->cf_index = 0;
            g_mutex_unlock(&self->lock);
            return;
        } else {
            const guint64 limit = finishing_loop ? loop_frames : (loop_frames - cf);
            const guint64 rem = limit - self->cursor;
            emit = MIN(rem, self->chunk_frames);
            const gsize bytes = (gsize) (emit * (guint64) bpf);
            buf = gst_buffer_new_allocate(NULL, bytes, NULL);
            if (buf)
                gst_buffer_fill(buf, 0, self->pcm_buf + (gsize) (self->cursor * (guint64) bpf), bytes);
            logical_end = self->a_frame + self->cursor + emit - 1u;
            self->cursor += emit;
        }

        if (!buf) {
            self->flushing = TRUE;
            self->task_running = FALSE;
            g_cond_broadcast(&self->cond);
            g_mutex_unlock(&self->lock);
            gst_pad_pause_task(self->src);
            return;
        }

        const GstClockTime pts = self->output_pts_cursor;
        const GstClockTime dur = gst_util_uint64_scale_round(emit, GST_SECOND, (guint64) rate);
        GST_BUFFER_PTS(buf) = pts;
        GST_BUFFER_DURATION(buf) = dur;
        if (self->have_output_cursor) {
            GST_BUFFER_OFFSET(buf) = self->output_offset_cursor;
            GST_BUFFER_OFFSET_END(buf) = self->output_offset_cursor + emit;
            self->output_offset_cursor += emit;
        }
        self->output_pts_cursor = pts + dur;
        self->output_frames += emit;
        self->logical_frame = logical_end;
        self->has_logical = TRUE;
        g_mutex_unlock(&self->lock);

        const GstFlowReturn flow = gst_pad_push(self->src, buf);
        if (flow != GST_FLOW_OK) {
            g_mutex_lock(&self->lock);
            if (flow == GST_FLOW_FLUSHING || flow == GST_FLOW_EOS) {
                self->flushing = TRUE;
                self->task_running = FALSE;
                g_cond_broadcast(&self->cond);
                g_mutex_unlock(&self->lock);
                gst_pad_pause_task(self->src);
                return;
            }
            g_mutex_unlock(&self->lock);
        }
        return;
    }

    /* Finishing clear: drain held linear items starting at B (or EOS). */
    PendingItem *item = g_queue_pop_head(&self->pending_items);
    if (item) {
        if (!item->is_event) {
            GstBuffer *buf = GST_BUFFER_CAST(item->object);
            item->object = NULL;
            if (!self->have_output_offset && self->have_output_cursor && GST_BUFFER_PTS_IS_VALID(buf)) {
                self->pts_offset = (GstClockTimeDiff) self->output_pts_cursor - (GstClockTimeDiff) GST_BUFFER_PTS(buf);
                if (GST_BUFFER_OFFSET_IS_VALID(buf))
                    self->frame_offset = self->output_offset_cursor - GST_BUFFER_OFFSET(buf);
                self->have_output_offset = TRUE;
            }
            buf = apply_output_offset(self, buf);
            const gsize size = buf ? gst_buffer_get_size(buf) : 0;
            const guint64 frames = self->bpf ? size / self->bpf : 0;
            self->logical_frame = self->b_frame;
            self->has_logical = TRUE;
            if (frames)
                self->output_offset_cursor += frames;
            g_free(item);
            g_mutex_unlock(&self->lock);
            if (buf)
                gst_pad_push(self->src, buf);
            return;
        } else {
            GstEvent *event = GST_EVENT_CAST(item->object);
            item->object = NULL;
            if (GST_EVENT_TYPE(event) == GST_EVENT_EOS)
                self->eos_forwarded = TRUE;
            g_free(item);
            g_mutex_unlock(&self->lock);
            gst_pad_push_event(self->src, event);
            return;
        }
    }

    /* All held items drained; cleanly return control to upstream chain(). */
    clear_buffers_locked(self);
    self->has_a = FALSE;
    self->has_b = FALSE;
    self->has_commit = FALSE;
    self->crossfade_frames = 0;
    self->effective_period_frames = 0;
    self->commit_frame = 0;
    self->downstream_frame = MAX(self->downstream_frame, self->next_source_frame);
    self->phase = STILL_AB_LOOP_OFF;
    self->task_running = FALSE;
    g_cond_broadcast(&self->cond);
    g_mutex_unlock(&self->lock);
    gst_pad_pause_task(self->src);
}

static GstFlowReturn
still_ab_loop_chain(GstPad *pad, GstObject *parent, GstBuffer *buffer)
{
    (void) pad;
    StillAbLoop *self = (StillAbLoop *) parent;

    g_mutex_lock(&self->lock);
    if (self->stopping || self->flushing) {
        g_mutex_unlock(&self->lock);
        gst_buffer_unref(buffer);
        return GST_FLOW_FLUSHING;
    }

    /* Wait until any active output task finishes draining back to OFF. */
    if (self->task_running && (self->phase == STILL_AB_LOOP_CLEARING || self->phase == STILL_AB_LOOP_OFF)) {
        while (self->task_running && !self->flushing && !self->stopping)
            g_cond_wait(&self->cond, &self->lock);
        if (self->flushing || self->stopping) {
            g_mutex_unlock(&self->lock);
            gst_buffer_unref(buffer);
            return GST_FLOW_FLUSHING;
        }
    }

    if (self->phase == STILL_AB_LOOP_ACTIVE) {
        PendingItem *item = g_new0(PendingItem, 1);
        item->object = GST_MINI_OBJECT_CAST(buffer);
        item->is_event = FALSE;
        g_queue_push_tail(&self->pending_items, item);
        g_cond_broadcast(&self->cond);
        while (self->phase == STILL_AB_LOOP_ACTIVE && !self->flushing && !self->stopping)
            g_cond_wait(&self->cond, &self->lock);
        if (self->task_running && self->phase == STILL_AB_LOOP_CLEARING) {
            while (self->task_running && !self->flushing && !self->stopping)
                g_cond_wait(&self->cond, &self->lock);
        }
        const gboolean flush = self->flushing || self->stopping;
        g_mutex_unlock(&self->lock);
        return flush ? GST_FLOW_FLUSHING : GST_FLOW_OK;
    }

    const gsize size = gst_buffer_get_size(buffer);
    if (!self->format_valid || !self->format_supported || self->bpf == 0 || size % self->bpf != 0) {
        if (self->phase == STILL_AB_LOOP_OFF) {
            GstBuffer *out = apply_output_offset(self, buffer);
            g_mutex_unlock(&self->lock);
            return out ? gst_pad_push(self->src, out) : GST_FLOW_ERROR;
        }
        g_mutex_unlock(&self->lock);
        return gst_pad_push(self->src, buffer);
    }

    const guint64 frames = size / self->bpf;
    const GstClockTime pts = GST_BUFFER_PTS(buffer);
    guint64 buf_start = self->next_source_frame;
    if (frames > 0 && GST_CLOCK_TIME_IS_VALID(pts)) {
        const GstClockTime tolerance = gst_util_uint64_scale_ceil(2u, GST_SECOND, (guint64) self->sample_rate);
        if (!self->have_expected_pts || GST_BUFFER_FLAG_IS_SET(buffer, GST_BUFFER_FLAG_DISCONT) ||
            !GST_CLOCK_TIME_IS_VALID(self->expected_pts) ||
            ABS(GST_CLOCK_DIFF(self->expected_pts, pts)) > (GstClockTimeDiff) tolerance) {
            guint64 stream_ns = 0;
            if (buffer_stream_ns(&self->segment, pts, &stream_ns))
                buf_start = gst_util_uint64_scale_round(stream_ns, (guint64) self->sample_rate, GST_SECOND);
            self->have_expected_pts = TRUE;
        }
        self->next_source_frame = buf_start + frames;
        self->expected_pts = pts + gst_util_uint64_scale_round(frames, GST_SECOND, (guint64) self->sample_rate);
    }
    const guint64 buf_end = buf_start + frames;

    if (self->phase == STILL_AB_LOOP_OFF || frames == 0) {
        self->downstream_frame = MAX(self->downstream_frame, buf_end);
        self->last_linear_pts = pts;
        self->have_last_linear_offset = GST_BUFFER_OFFSET_IS_VALID(buffer);
        if (self->have_last_linear_offset)
            self->last_linear_offset = GST_BUFFER_OFFSET(buffer);
        GstBuffer *out = apply_output_offset(self, buffer);
        g_mutex_unlock(&self->lock);
        return out ? gst_pad_push(self->src, out) : GST_FLOW_ERROR;
    }

    if (self->phase == STILL_AB_LOOP_MARKED) {
        if (self->hist_recording) {
            GstMapInfo map;
            if (gst_buffer_map(buffer, &map, GST_MAP_READ)) {
                append_history_locked(self, buf_start, map.data, frames);
                gst_buffer_unmap(buffer, &map);
            }
        }
        self->downstream_frame = MAX(self->downstream_frame, buf_end);
        GstBuffer *out = apply_output_offset(self, buffer);
        g_mutex_unlock(&self->lock);
        return out ? gst_pad_push(self->src, out) : GST_FLOW_ERROR;
    }

    /* STILL_AB_LOOP_PREPARING */
    if (!self->needs_backfill && self->hist_recording) {
        GstMapInfo map;
        if (gst_buffer_map(buffer, &map, GST_MAP_READ)) {
            append_history_locked(self, buf_start, map.data, frames);
            gst_buffer_unmap(buffer, &map);
        }
    }

    if (buf_end <= self->commit_frame) {
        self->downstream_frame = MAX(self->downstream_frame, buf_end);
        GstBuffer *out = apply_output_offset(self, buffer);
        g_mutex_unlock(&self->lock);
        return out ? gst_pad_push(self->src, out) : GST_FLOW_ERROR;
    }

    /* This buffer reaches or crosses commit_frame (B - F). */
    while (self->needs_backfill && !self->backfill_ready && !self->backfill_failed &&
           self->phase == STILL_AB_LOOP_PREPARING && !self->flushing && !self->stopping) {
        g_cond_wait(&self->cond, &self->lock);
    }

    if (self->flushing || self->stopping) {
        g_mutex_unlock(&self->lock);
        gst_buffer_unref(buffer);
        return GST_FLOW_FLUSHING;
    }

    if (self->phase != STILL_AB_LOOP_PREPARING || self->backfill_failed ||
        (!self->needs_backfill && (!self->hist_valid || self->hist_start_frame > self->a_frame))) {
        clear_buffers_locked(self);
        clear_range_metadata_locked(self);
        self->phase = STILL_AB_LOOP_OFF;
        self->downstream_frame = MAX(self->downstream_frame, buf_end);
        GstBuffer *out = apply_output_offset(self, buffer);
        g_mutex_unlock(&self->lock);
        return out ? gst_pad_push(self->src, out) : GST_FLOW_ERROR;
    }

    /* Push any linear prefix [buf_start, commit_frame) unchanged before holding tail. */
    GstBuffer *prefix = NULL;
    guint64 hold_start = buf_start;
    if (!self->holding_tail && buf_start < self->commit_frame) {
        const guint64 pre_frames = self->commit_frame - buf_start;
        prefix = gst_buffer_copy_region(buffer, GST_BUFFER_COPY_ALL,
                                        0, (gsize) (pre_frames * (guint64) self->bpf));
        if (prefix) {
            const GstClockTime pre_dur = gst_util_uint64_scale_round(pre_frames, GST_SECOND, (guint64) self->sample_rate);
            GST_BUFFER_DURATION(prefix) = pre_dur;
            if (GST_BUFFER_OFFSET_IS_VALID(buffer))
                GST_BUFFER_OFFSET_END(prefix) = GST_BUFFER_OFFSET(buffer) + pre_frames;
            self->output_pts_cursor = pts + pre_dur;
            self->have_output_cursor = GST_BUFFER_PTS_IS_VALID(buffer);
            if (GST_BUFFER_OFFSET_IS_VALID(buffer))
                self->output_offset_cursor = GST_BUFFER_OFFSET(buffer) + pre_frames;
            prefix = apply_output_offset(self, prefix);
        }
        hold_start = self->commit_frame;
        self->downstream_frame = MAX(self->downstream_frame, self->commit_frame);
        self->held_tail_start = self->commit_frame;
        self->held_tail_end = self->commit_frame;
        self->cursor = self->commit_frame - self->a_frame;
        self->holding_tail = TRUE;
    } else if (!self->holding_tail) {
        self->output_pts_cursor = pts;
        self->have_output_cursor = GST_BUFFER_PTS_IS_VALID(buffer);
        if (GST_BUFFER_OFFSET_IS_VALID(buffer))
            self->output_offset_cursor = GST_BUFFER_OFFSET(buffer);
        self->held_tail_start = MAX(buf_start, self->commit_frame);
        self->held_tail_end = MAX(buf_start, self->commit_frame);
        self->cursor = self->held_tail_start - self->a_frame;
        self->holding_tail = TRUE;
    }

    if (hold_start < self->b_frame) {
        const guint64 tail_end = MIN(buf_end, self->b_frame);
        self->held_tail_end = MAX(self->held_tail_end, tail_end);
    }

    if (buf_end < self->b_frame) {
        g_mutex_unlock(&self->lock);
        gst_buffer_unref(buffer);
        return prefix ? gst_pad_push(self->src, prefix) : GST_FLOW_OK;
    }

    /* Frame B has arrived! We have both [A, B) in pcm_buf AND linear frame B. */
    const guint64 loop_frames = self->b_frame - self->a_frame;
    const gsize expected_bytes = (gsize) (loop_frames * (guint64) self->bpf);
    if (!self->pcm_buf || self->pcm_bytes < expected_bytes || self->hist_start_frame != self->a_frame ||
        self->hist_end_frame < self->b_frame) {
        clear_buffers_locked(self);
        clear_range_metadata_locked(self);
        self->phase = STILL_AB_LOOP_OFF;
        self->last_error_code = "AB_LOOP_RANGE";
        g_mutex_unlock(&self->lock);
        if (prefix)
            gst_pad_push(self->src, prefix);
        return gst_pad_push(self->src, buffer);
    }

    GstBuffer *from_b = NULL;
    if (buf_start < self->b_frame) {
        const guint64 skip_frames = self->b_frame - buf_start;
        const guint64 rem_frames = buf_end - self->b_frame;
        if (rem_frames > 0) {
            from_b = gst_buffer_copy_region(buffer, GST_BUFFER_COPY_ALL,
                                            (gsize) (skip_frames * (guint64) self->bpf),
                                            (gsize) (rem_frames * (guint64) self->bpf));
            if (from_b) {
                const GstClockTime skip_ns = gst_util_uint64_scale_round(skip_frames, GST_SECOND, (guint64) self->sample_rate);
                if (GST_BUFFER_PTS_IS_VALID(buffer))
                    GST_BUFFER_PTS(from_b) = GST_BUFFER_PTS(buffer) + skip_ns;
                if (GST_BUFFER_DTS_IS_VALID(buffer))
                    GST_BUFFER_DTS(from_b) = GST_BUFFER_DTS(buffer) + skip_ns;
                GST_BUFFER_DURATION(from_b) = gst_util_uint64_scale_round(rem_frames, GST_SECOND, (guint64) self->sample_rate);
                if (GST_BUFFER_OFFSET_IS_VALID(buffer)) {
                    GST_BUFFER_OFFSET(from_b) = GST_BUFFER_OFFSET(buffer) + skip_frames;
                    GST_BUFFER_OFFSET_END(from_b) = GST_BUFFER_OFFSET(buffer) + frames;
                }
            }
        }
        gst_buffer_unref(buffer);
    } else {
        from_b = buffer;
    }

    if (from_b) {
        PendingItem *item = g_new0(PendingItem, 1);
        item->object = GST_MINI_OBJECT_CAST(from_b);
        item->is_event = FALSE;
        g_queue_push_tail(&self->pending_items, item);
    }

    self->holding_tail = FALSE;
    self->hist_recording = FALSE;
    self->cursor = loop_frames - self->crossfade_frames;
    self->cf_index = 0;
    self->in_crossfade = FALSE;
    self->phase = STILL_AB_LOOP_ACTIVE;
    self->task_running = TRUE;
    self->logical_frame = self->commit_frame;
    self->has_logical = TRUE;
    g_mutex_unlock(&self->lock);

    if (prefix)
        gst_pad_push(self->src, prefix);
    maybe_widen_downstream_segment(self);
    gst_pad_start_task(self->src, still_ab_loop_task, self, NULL);

    g_mutex_lock(&self->lock);
    while (self->task_running && !self->flushing && !self->stopping &&
           (self->phase == STILL_AB_LOOP_ACTIVE || self->phase == STILL_AB_LOOP_CLEARING)) {
        g_cond_wait(&self->cond, &self->lock);
    }
    const gboolean flush = self->flushing || self->stopping;
    g_mutex_unlock(&self->lock);
    return flush ? GST_FLOW_FLUSHING : GST_FLOW_OK;
}

static gboolean
still_ab_loop_sink_event(GstPad *pad, GstObject *parent, GstEvent *event)
{
    (void) pad;
    StillAbLoop *self = (StillAbLoop *) parent;

    switch (GST_EVENT_TYPE(event)) {
        case GST_EVENT_CAPS: {
            GstCaps *caps = NULL;
            gst_event_parse_caps(event, &caps);
            GstAudioInfo info;
            gst_audio_info_init(&info);
            const gboolean parsed = caps && gst_audio_info_from_caps(&info, caps);
            g_mutex_lock(&self->lock);
            gst_caps_replace(&self->caps, caps);
            if (parsed) {
                self->info = info;
                self->format_valid = TRUE;
                self->format_supported = is_supported_format(&info);
                self->sample_rate = (guint32) GST_AUDIO_INFO_RATE(&info);
                self->channels = (guint32) GST_AUDIO_INFO_CHANNELS(&info);
                self->bpf = (guint32) GST_AUDIO_INFO_BPF(&info);
            } else {
                gst_audio_info_init(&self->info);
                self->format_valid = FALSE;
                self->format_supported = FALSE;
                self->sample_rate = 0;
                self->channels = 0;
                self->bpf = 0;
            }
            g_mutex_unlock(&self->lock);
            break;
        }
        case GST_EVENT_SEGMENT: {
            const GstSegment *seg = NULL;
            gst_event_parse_segment(event, &seg);
            g_mutex_lock(&self->lock);
            if (seg) {
                gst_segment_copy_into(seg, &self->segment);
                self->have_segment = TRUE;
                self->segment_seqnum = gst_event_get_seqnum(event);
                self->downstream_seg_widened = FALSE;
                self->have_expected_pts = FALSE;
                self->expected_pts = GST_CLOCK_TIME_NONE;
                self->have_output_offset = FALSE;
                self->pts_offset = 0;
                self->frame_offset = 0;
                self->eos_forwarded = FALSE;
                if (seg->format == GST_FORMAT_TIME && self->format_valid && self->sample_rate > 0) {
                    const guint64 start_ns = seg->start != GST_CLOCK_TIME_NONE ? seg->start : 0u;
                    self->next_source_frame = gst_util_uint64_scale_round(start_ns, (guint64) self->sample_rate, GST_SECOND);
                    self->downstream_frame = self->next_source_frame;
                }
            }
            g_mutex_unlock(&self->lock);
            break;
        }
        case GST_EVENT_FLUSH_START: {
            BackfillJob *job;
            g_mutex_lock(&self->lock);
            self->flushing = TRUE;
            job = detach_backfill_locked(self);
            g_cond_broadcast(&self->cond);
            g_mutex_unlock(&self->lock);
            free_backfill_job(job);
            gst_pad_stop_task(self->src);
            break;
        }
        case GST_EVENT_FLUSH_STOP: {
            g_mutex_lock(&self->lock);
            self->flushing = FALSE;
            self->task_running = FALSE;
            g_queue_clear_full(&self->pending_items, pending_item_free);
            clear_buffers_locked(self);
            clear_range_metadata_locked(self);
            self->phase = STILL_AB_LOOP_OFF;
            self->have_expected_pts = FALSE;
            self->expected_pts = GST_CLOCK_TIME_NONE;
            self->have_output_offset = FALSE;
            self->pts_offset = 0;
            self->frame_offset = 0;
            self->downstream_seg_widened = FALSE;
            self->eos_forwarded = FALSE;
            g_cond_broadcast(&self->cond);
            g_mutex_unlock(&self->lock);
            break;
        }
        case GST_EVENT_EOS: {
            g_mutex_lock(&self->lock);
            if (self->phase == STILL_AB_LOOP_PREPARING && self->holding_tail) {
                const guint64 loop_frames = self->b_frame - self->a_frame;
                const gsize expected_bytes = (gsize) (loop_frames * (guint64) self->bpf);
                if (self->pcm_buf && self->pcm_bytes >= expected_bytes &&
                    self->hist_start_frame == self->a_frame &&
                    self->hist_end_frame >= self->b_frame) {
                    PendingItem *item = g_new0(PendingItem, 1);
                    item->object = GST_MINI_OBJECT_CAST(event);
                    item->is_event = TRUE;
                    g_queue_push_tail(&self->pending_items, item);
                    self->holding_tail = FALSE;
                    self->hist_recording = FALSE;
                    self->cursor = loop_frames - self->crossfade_frames;
                    self->cf_index = 0;
                    self->in_crossfade = FALSE;
                    self->phase = STILL_AB_LOOP_ACTIVE;
                    self->task_running = TRUE;
                    self->logical_frame = self->commit_frame;
                    self->has_logical = TRUE;
                    g_mutex_unlock(&self->lock);
                    maybe_widen_downstream_segment(self);
                    gst_pad_start_task(self->src, still_ab_loop_task, self, NULL);
                    g_mutex_lock(&self->lock);
                    while (self->task_running && !self->flushing && !self->stopping &&
                           (self->phase == STILL_AB_LOOP_ACTIVE || self->phase == STILL_AB_LOOP_CLEARING)) {
                        g_cond_wait(&self->cond, &self->lock);
                    }
                    g_mutex_unlock(&self->lock);
                    return TRUE;
                }
                clear_buffers_locked(self);
                clear_range_metadata_locked(self);
                self->phase = STILL_AB_LOOP_OFF;
                self->last_error_code = "AB_LOOP_RANGE";
            } else if (self->phase == STILL_AB_LOOP_ACTIVE || self->phase == STILL_AB_LOOP_CLEARING) {
                PendingItem *item = g_new0(PendingItem, 1);
                item->object = GST_MINI_OBJECT_CAST(event);
                item->is_event = TRUE;
                g_queue_push_tail(&self->pending_items, item);
                g_cond_broadcast(&self->cond);
                while (self->task_running && !self->flushing && !self->stopping)
                    g_cond_wait(&self->cond, &self->lock);
                g_mutex_unlock(&self->lock);
                return TRUE;
            } else if (self->phase == STILL_AB_LOOP_MARKED || self->phase == STILL_AB_LOOP_PREPARING) {
                BackfillJob *job = detach_backfill_locked(self);
                clear_buffers_locked(self);
                clear_range_metadata_locked(self);
                self->phase = STILL_AB_LOOP_OFF;
                g_mutex_unlock(&self->lock);
                free_backfill_job(job);
                return gst_pad_push_event(self->src, event);
            }
            g_mutex_unlock(&self->lock);
            break;
        }
        default:
            break;
    }

    return gst_pad_push_event(self->src, event);
}

static GstStateChangeReturn
still_ab_loop_change_state(GstElement *element, GstStateChange transition)
{
    StillAbLoop *self = (StillAbLoop *) element;
    switch (transition) {
        case GST_STATE_CHANGE_PLAYING_TO_PAUSED:
            g_mutex_lock(&self->lock);
            self->paused = TRUE;
            g_cond_broadcast(&self->cond);
            g_mutex_unlock(&self->lock);
            break;
        case GST_STATE_CHANGE_PAUSED_TO_PLAYING:
            g_mutex_lock(&self->lock);
            self->paused = FALSE;
            g_cond_broadcast(&self->cond);
            g_mutex_unlock(&self->lock);
            break;
        case GST_STATE_CHANGE_PAUSED_TO_READY: {
            BackfillJob *job;
            g_mutex_lock(&self->lock);
            self->stopping = TRUE;
            self->paused = FALSE;
            job = detach_backfill_locked(self);
            g_cond_broadcast(&self->cond);
            g_mutex_unlock(&self->lock);
            free_backfill_job(job);
            gst_pad_stop_task(self->src);
            g_mutex_lock(&self->lock);
            self->task_running = FALSE;
            g_queue_clear_full(&self->pending_items, pending_item_free);
            clear_buffers_locked(self);
            clear_range_metadata_locked(self);
            self->phase = STILL_AB_LOOP_OFF;
            g_mutex_unlock(&self->lock);
            break;
        }
        case GST_STATE_CHANGE_READY_TO_PAUSED:
            g_mutex_lock(&self->lock);
            self->stopping = FALSE;
            self->flushing = FALSE;
            self->paused = TRUE;
            g_mutex_unlock(&self->lock);
            break;
        default:
            break;
    }
    return GST_ELEMENT_CLASS(still_ab_loop_parent_class)->change_state(element, transition);
}

static void
still_ab_loop_finalize(GObject *object)
{
    StillAbLoop *self = (StillAbLoop *) object;
    BackfillJob *job = detach_backfill_locked(self);
    free_backfill_job(job);
    g_queue_clear_full(&self->pending_items, pending_item_free);
    clear_buffers_locked(self);
    gst_clear_caps(&self->caps);
    g_free(self->uri);
    g_free(self->witness);
    g_cond_clear(&self->cond);
    g_mutex_clear(&self->lock);
    G_OBJECT_CLASS(still_ab_loop_parent_class)->finalize(object);
}

static void
still_ab_loop_class_init(StillAbLoopClass *klass)
{
    GstElementClass *element_class = GST_ELEMENT_CLASS(klass);
    GObjectClass *object_class = G_OBJECT_CLASS(klass);
    gst_element_class_add_static_pad_template(element_class, &sink_template);
    gst_element_class_add_static_pad_template(element_class, &src_template);
    element_class->change_state = still_ab_loop_change_state;
    object_class->finalize = still_ab_loop_finalize;
}

static void
still_ab_loop_init(StillAbLoop *self)
{
    g_mutex_init(&self->lock);
    g_cond_init(&self->cond);
    g_queue_init(&self->pending_items);
    gst_audio_info_init(&self->info);
    gst_segment_init(&self->segment, GST_FORMAT_UNDEFINED);
    self->range_stop_ns = -1;
    self->duration_ns = -1;
    self->expected_pts = GST_CLOCK_TIME_NONE;
    self->last_linear_pts = GST_CLOCK_TIME_NONE;
    self->output_pts_cursor = GST_CLOCK_TIME_NONE;

    self->sink = gst_pad_new_from_static_template(&sink_template, "sink");
    self->src = gst_pad_new_from_static_template(&src_template, "src");
    gst_pad_set_chain_function(self->sink, still_ab_loop_chain);
    gst_pad_set_event_function(self->sink, still_ab_loop_sink_event);
    gst_pad_use_fixed_caps(self->src);
    GST_PAD_SET_PROXY_CAPS(self->sink);
    GST_PAD_SET_PROXY_ALLOCATION(self->sink);
    GST_PAD_SET_PROXY_CAPS(self->src);
    gst_element_add_pad(GST_ELEMENT(self), self->sink);
    gst_element_add_pad(GST_ELEMENT(self), self->src);
}

GstElement *
still_ab_loop_new(void)
{
    return GST_ELEMENT(g_object_new(STILL_TYPE_AB_LOOP, NULL));
}

void
still_ab_loop_configure(StillAbLoop *self, const gchar *uri, const gchar *witness,
                        gint64 range_start_ns, gint64 range_stop_ns, gint64 duration_ns)
{
    g_mutex_lock(&self->lock);
    g_free(self->uri);
    g_free(self->witness);
    self->uri = g_strdup(uri);
    self->witness = g_strdup(witness);
    self->range_start_ns = range_start_ns;
    self->range_stop_ns = range_stop_ns;
    self->duration_ns = duration_ns;
    g_mutex_unlock(&self->lock);
}

void
still_ab_loop_set_duration(StillAbLoop *self, gint64 duration_ns)
{
    g_mutex_lock(&self->lock);
    if (duration_ns >= 0)
        self->duration_ns = duration_ns;
    g_mutex_unlock(&self->lock);
}

gboolean
still_ab_loop_set(StillAbLoop *self, guint64 command_seq, gboolean has_b,
                  guint64 a_frame, guint64 b_frame,
                  const gchar **error_code, const gchar **error_message)
{
    g_mutex_lock(&self->lock);

    if (command_seq <= self->command_seq) {
        g_mutex_unlock(&self->lock);
        *error_code = "STALE_COMMAND";
        *error_message = "The A-B loop command sequence is older than the latest accepted command.";
        return FALSE;
    }
    if (!self->format_valid || !self->format_supported) {
        g_mutex_unlock(&self->lock);
        *error_code = "AB_LOOP_UNSUPPORTED";
        *error_message = "The negotiated PCM format is not supported for A-B looping.";
        return FALSE;
    }

    guint64 auth_start = 0;
    guint64 auth_end = 0;
    gboolean has_end = FALSE;
    if (!compute_authorized_bounds_locked(self, &auth_start, &has_end, &auth_end)) {
        g_mutex_unlock(&self->lock);
        *error_code = "AB_LOOP_UNSUPPORTED";
        *error_message = "The audio range is not yet available for A-B looping.";
        return FALSE;
    }

    if (!has_b) {
        if (self->phase != STILL_AB_LOOP_OFF && self->phase != STILL_AB_LOOP_MARKED) {
            g_mutex_unlock(&self->lock);
            *error_code = "AB_LOOP_BUSY";
            *error_message = "Clear the current A-B loop before marking a new start point.";
            return FALSE;
        }
        if (a_frame < auth_start || (has_end && a_frame >= auth_end)) {
            g_mutex_unlock(&self->lock);
            *error_code = "AB_LOOP_RANGE";
            *error_message = "The A marker is outside the authorized playback range.";
            return FALSE;
        }
        if (a_frame < self->downstream_frame && (!self->uri || !self->witness)) {
            g_mutex_unlock(&self->lock);
            *error_code = "AB_LOOP_TOO_LATE";
            *error_message = "The A marker has already passed and cannot be re-read without a verified source witness.";
            return FALSE;
        }
        clear_buffers_locked(self);
        self->a_frame = a_frame;
        self->has_a = TRUE;
        self->has_b = FALSE;
        self->has_commit = FALSE;
        self->crossfade_frames = 0;
        self->effective_period_frames = 0;
        self->commit_frame = 0;
        self->logical_frame = a_frame;
        self->has_logical = TRUE;
        self->hist_start_frame = a_frame;
        self->hist_end_frame = a_frame;
        self->hist_recording = (a_frame >= self->downstream_frame);
        self->hist_valid = FALSE;
        self->hist_overflow = FALSE;
        self->phase = STILL_AB_LOOP_MARKED;
        self->command_seq = command_seq;
        self->last_error_code = NULL;
        g_mutex_unlock(&self->lock);
        return TRUE;
    }

    /* phase == set */
    if (self->phase != STILL_AB_LOOP_OFF && self->phase != STILL_AB_LOOP_MARKED) {
        g_mutex_unlock(&self->lock);
        *error_code = "AB_LOOP_BUSY";
        *error_message = "Clear the current A-B loop before setting a new range.";
        return FALSE;
    }
    if (b_frame <= a_frame || a_frame < auth_start || (has_end && b_frame > auth_end)) {
        g_mutex_unlock(&self->lock);
        *error_code = "AB_LOOP_RANGE";
        *error_message = "The A-B range must satisfy start <= A < B <= end within the authorized playback range.";
        return FALSE;
    }
    const guint64 loop_frames = b_frame - a_frame;
    const guint64 f_raw = (guint64) llround((gdouble) self->sample_rate * 0.010);
    const guint64 f_cap = loop_frames / 4u;
    const guint64 crossfade = MIN(f_raw, f_cap);
    if (loop_frames < 8u || crossfade < 2u) {
        g_mutex_unlock(&self->lock);
        *error_code = "AB_LOOP_RANGE";
        *error_message = "The A-B loop range is too short for the minimum complementary crossfade.";
        return FALSE;
    }

    gsize loop_bytes = 0;
    gsize chunk_frames = 0;
    gsize scratch_bytes = 0;
    if (!compute_budget(self->sample_rate, self->bpf, loop_frames, crossfade,
                        &loop_bytes, &chunk_frames, &scratch_bytes, error_code, error_message)) {
        g_mutex_unlock(&self->lock);
        return FALSE;
    }

    const guint64 commit_frame = b_frame - crossfade;
    if (self->downstream_frame > commit_frame) {
        g_mutex_unlock(&self->lock);
        *error_code = "AB_LOOP_TOO_LATE";
        *error_message = "Linear playback has already passed the A-B crossfade commit point.";
        return FALSE;
    }

    const gboolean have_live_history =
        self->phase == STILL_AB_LOOP_MARKED && self->hist_valid &&
        self->hist_start_frame <= a_frame &&
        self->hist_end_frame >= self->downstream_frame &&
        !self->hist_overflow;
    const gboolean future_a = (a_frame >= self->downstream_frame);
    const gboolean needs_backfill = !have_live_history && !future_a;

    if (needs_backfill && (!self->uri || !self->witness)) {
        g_mutex_unlock(&self->lock);
        *error_code = "AB_LOOP_TOO_LATE";
        *error_message = "The A marker has already passed and no verified source witness is available to prepare it.";
        return FALSE;
    }

    guint8 *scratch = g_try_malloc(scratch_bytes);
    if (!scratch) {
        g_mutex_unlock(&self->lock);
        *error_code = "AB_LOOP_BUDGET";
        *error_message = "Insufficient memory for the A-B crossfade scratch buffer.";
        return FALSE;
    }

    guint8 *backfill_buf = NULL;
    guint8 *new_pcm = NULL;
    gsize new_pcm_bytes = 0;
    if (needs_backfill) {
        backfill_buf = g_try_malloc(loop_bytes);
        if (!backfill_buf) {
            g_free(scratch);
            g_mutex_unlock(&self->lock);
            *error_code = "AB_LOOP_BUDGET";
            *error_message = "Insufficient memory for the A-B loop PCM buffer.";
            return FALSE;
        }
    } else if (have_live_history && a_frame == self->hist_start_frame && self->pcm_buf) {
        const guint64 keep = self->hist_end_frame > a_frame ? (self->hist_end_frame - a_frame) : 0u;
        const gsize keep_bytes = MIN(loop_bytes, (gsize) (keep * (guint64) self->bpf));
        guint8 *resized = loop_bytes <= self->pcm_cap ? self->pcm_buf : g_try_realloc(self->pcm_buf, loop_bytes);
        if (!resized) {
            g_free(scratch);
            g_mutex_unlock(&self->lock);
            *error_code = "AB_LOOP_BUDGET";
            *error_message = "Insufficient memory for the A-B loop PCM buffer.";
            return FALSE;
        }
        self->pcm_buf = NULL;
        self->pcm_cap = 0;
        self->pcm_bytes = 0;
        new_pcm = resized;
        new_pcm_bytes = keep_bytes;
    } else if (have_live_history) {
        const guint64 skip = a_frame - self->hist_start_frame;
        const guint64 keep = self->hist_end_frame > a_frame ? (self->hist_end_frame - a_frame) : 0u;
        const gsize keep_bytes = MIN(loop_bytes, (gsize) (keep * (guint64) self->bpf));
        new_pcm = g_try_malloc(loop_bytes);
        if (!new_pcm) {
            g_free(scratch);
            g_mutex_unlock(&self->lock);
            *error_code = "AB_LOOP_BUDGET";
            *error_message = "Insufficient memory for the A-B loop PCM buffer.";
            return FALSE;
        }
        if (keep_bytes > 0)
            memcpy(new_pcm, self->pcm_buf + (gsize) (skip * (guint64) self->bpf), keep_bytes);
        new_pcm_bytes = keep_bytes;
    } else {
        new_pcm = g_try_malloc(loop_bytes);
        if (!new_pcm) {
            g_free(scratch);
            g_mutex_unlock(&self->lock);
            *error_code = "AB_LOOP_BUDGET";
            *error_message = "Insufficient memory for the A-B loop PCM buffer.";
            return FALSE;
        }
    }

    clear_buffers_locked(self);
    self->scratch_buf = scratch;
    self->scratch_bytes = scratch_bytes;
    self->chunk_frames = chunk_frames;
    self->a_frame = a_frame;
    self->b_frame = b_frame;
    self->has_a = TRUE;
    self->has_b = TRUE;
    self->crossfade_frames = crossfade;
    self->effective_period_frames = loop_frames - crossfade;
    self->commit_frame = commit_frame;
    self->has_commit = TRUE;
    self->logical_frame = self->downstream_frame;
    self->has_logical = TRUE;
    self->output_frames = 0;
    self->phase = STILL_AB_LOOP_PREPARING;
    self->command_seq = command_seq;
    self->generation++;
    self->last_error_code = NULL;

    if (needs_backfill) {
        self->needs_backfill = TRUE;
        self->backfill_ready = FALSE;
        self->backfill_failed = FALSE;
        BackfillJob *job = g_new0(BackfillJob, 1);
        job->owner = self;
        job->uri = g_strdup(self->uri);
        job->witness = g_strdup(self->witness);
        job->info = self->info;
        job->generation = self->generation;
        job->a_frame = a_frame;
        job->b_frame = b_frame;
        job->bpf = self->bpf;
        job->buffer = backfill_buf;
        job->buffer_bytes = loop_bytes;
        self->backfill = job;
        job->thread = g_thread_new("still-ab-backfill", run_backfill, job);
    } else {
        self->pcm_buf = new_pcm;
        self->pcm_cap = loop_bytes;
        self->pcm_bytes = new_pcm_bytes;
        self->hist_start_frame = a_frame;
        self->hist_end_frame = a_frame + (new_pcm_bytes / (gsize) self->bpf);
        self->hist_recording = TRUE;
        self->hist_valid = (new_pcm_bytes > 0);
        self->hist_overflow = FALSE;
    }

    g_mutex_unlock(&self->lock);
    return TRUE;
}

gboolean
still_ab_loop_clear(StillAbLoop *self, guint64 command_seq,
                    const gchar **error_code, const gchar **error_message)
{
    BackfillJob *job = NULL;
    g_mutex_lock(&self->lock);

    if (command_seq <= self->command_seq) {
        g_mutex_unlock(&self->lock);
        *error_code = "STALE_COMMAND";
        *error_message = "The A-B loop command sequence is older than the latest accepted command.";
        return FALSE;
    }
    self->command_seq = command_seq;
    self->last_error_code = NULL;

    if (self->phase == STILL_AB_LOOP_OFF) {
        g_mutex_unlock(&self->lock);
        return TRUE;
    }

    if (self->phase == STILL_AB_LOOP_MARKED ||
        (self->phase == STILL_AB_LOOP_PREPARING && !self->holding_tail)) {
        job = detach_backfill_locked(self);
        self->generation++;
        clear_buffers_locked(self);
        clear_range_metadata_locked(self);
        self->phase = STILL_AB_LOOP_OFF;
        g_cond_broadcast(&self->cond);
        g_mutex_unlock(&self->lock);
        free_backfill_job(job);
        return TRUE;
    }

    if (self->phase == STILL_AB_LOOP_PREPARING && self->holding_tail) {
        job = detach_backfill_locked(self);
        self->generation++;
        self->clear_requested = TRUE;
        self->phase = STILL_AB_LOOP_CLEARING;
        self->task_running = TRUE;
        g_cond_broadcast(&self->cond);
        g_mutex_unlock(&self->lock);
        free_backfill_job(job);
        gst_pad_start_task(self->src, still_ab_loop_task, self, NULL);
        return TRUE;
    }

    /* ACTIVE or CLEARING */
    self->clear_requested = TRUE;
    self->phase = STILL_AB_LOOP_CLEARING;
    g_cond_broadcast(&self->cond);
    g_mutex_unlock(&self->lock);
    return TRUE;
}

void
still_ab_loop_reset(StillAbLoop *self, gboolean keep_seq)
{
    if (!self)
        return;
    BackfillJob *job;
    g_mutex_lock(&self->lock);
    job = detach_backfill_locked(self);
    self->generation++;
    self->flushing = TRUE;
    if (!keep_seq)
        self->command_seq = 0;
    self->last_error_code = NULL;
    g_cond_broadcast(&self->cond);
    g_mutex_unlock(&self->lock);

    free_backfill_job(job);
    gst_pad_stop_task(self->src);

    g_mutex_lock(&self->lock);
    self->task_running = FALSE;
    self->flushing = FALSE;
    g_queue_clear_full(&self->pending_items, pending_item_free);
    clear_buffers_locked(self);
    clear_range_metadata_locked(self);
    self->phase = STILL_AB_LOOP_OFF;
    self->output_frames = 0;
    self->pts_offset = 0;
    self->frame_offset = 0;
    self->have_output_offset = FALSE;
    self->downstream_seg_widened = FALSE;
    g_cond_broadcast(&self->cond);
    g_mutex_unlock(&self->lock);
}

void
still_ab_loop_prepare_stop(StillAbLoop *self)
{
    if (!self)
        return;
    BackfillJob *job;
    g_mutex_lock(&self->lock);
    self->stopping = TRUE;
    self->paused = FALSE;
    job = detach_backfill_locked(self);
    g_cond_broadcast(&self->cond);
    g_mutex_unlock(&self->lock);
    free_backfill_job(job);
}

gboolean
still_ab_loop_position_ns(StillAbLoop *self, gint64 sink_position_ns, gint64 *logical_ns)
{
    if (!self || !logical_ns)
        return FALSE;
    g_mutex_lock(&self->lock);
    if ((self->phase == STILL_AB_LOOP_ACTIVE || self->phase == STILL_AB_LOOP_CLEARING) &&
        self->has_logical && self->sample_rate > 0) {
        *logical_ns = (gint64) gst_util_uint64_scale_round(self->logical_frame, GST_SECOND,
                                                           (guint64) self->sample_rate);
        g_mutex_unlock(&self->lock);
        return TRUE;
    }
    if (self->have_output_offset && self->pts_offset > 0 && sink_position_ns >= 0) {
        const gint64 adjusted = sink_position_ns - self->pts_offset;
        *logical_ns = adjusted >= 0 ? adjusted : 0;
        g_mutex_unlock(&self->lock);
        return TRUE;
    }
    g_mutex_unlock(&self->lock);
    return FALSE;
}

void
still_ab_loop_snapshot(StillAbLoop *self, StillAbLoopSnapshot *out)
{
    memset(out, 0, sizeof(*out));
    if (!self)
        return;
    g_mutex_lock(&self->lock);
    out->phase = self->phase;
    out->command_seq = self->command_seq;
    out->has_a = self->has_a;
    out->has_b = self->has_b;
    out->has_logical = self->has_logical;
    out->has_commit = self->has_commit;
    out->a_frame = self->a_frame;
    out->b_frame = self->b_frame;
    out->crossfade_frames = self->crossfade_frames;
    out->effective_period_frames = self->effective_period_frames;
    out->logical_frame = self->logical_frame;
    out->output_frames = self->output_frames;
    out->commit_frame = self->commit_frame;
    out->sample_rate = self->sample_rate;
    out->last_error_code = self->last_error_code;
    g_mutex_unlock(&self->lock);
}
