#include "gst-media-source.h"
#include "gst-output.h"
#include "still-ab-loop.h"
#include "still-spectrum.h"
#include "still-dop-guard.h"
#include "still-hifi-scan.h"
#include "still-pcm-processing.h"
#ifdef G_OS_WIN32
#include "still-dsd-win.h"
#endif

#include <errno.h>
#include <gst/app/gstappsink.h>
#include <gst/app/gstappsrc.h>
#include <gst/audio/audio.h>
#include <gst/base/gstbasesink.h>
#include <gst/gst.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>

#ifdef G_OS_WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <glib/gwin32.h>
#include <fcntl.h>
#include <io.h>
#else
#include <unistd.h>
#endif

#define MAX_LINE 65536
#define MAX_PENDING 64
#define MAX_CONTINUATIONS 98
#define MAX_SEQUENCE_FILES STILL_MEDIA_WINDOW
#define FILE_CLOCK_SLOTS (2 * STILL_MEDIA_WINDOW)
#define MAX_PCM_QUEUE 32
#define MAX_MONITOR_QUEUE 512
#define PCM_INTERVAL_US 35000
#define PCM_STALE_US 250000
#define POLL_US 10000
#define STATE_TIMEOUT_US (8 * G_USEC_PER_SEC)
#define MAX_WIRE_INTEGER G_GINT64_CONSTANT(9007199254740991)

GST_DEBUG_CATEGORY_STATIC(still_native_debug);
#define GST_CAT_DEFAULT still_native_debug

static const gchar *const exact_formats[] = {
    "U8", "S8", "S16LE", "S18LE", "S20LE", "S20_32LE", "S24LE", "S24_32LE", "S32LE", "F32LE", "F64LE"
};

typedef struct {
    gchar *text;
    gboolean malformed;
} InputLine;

typedef struct {
    GAsyncQueue *lines;
    gint eof;
    gint failed;
} Input;

typedef struct {
    GMutex lock;
    GCond changed;
    GQueue controls;
    gchar *spectrum;
    gint64 spectrum_time;
    gboolean stopping;
    gboolean drained;
    gint failed;
} Wire;

typedef struct {
    GstSample *sample;
    gint64 monotonic_us;
    gint64 utc_us;
} PcmSample;

typedef struct {
    StillSpectrumBand bands[STILL_SPECTRUM_BANDS];
    guint sample_rate;
    guint channels;
    gint64 monotonic_us;
    gint64 utc_us;
} PcmFrame;

typedef struct {
    GMutex lock;
    GCond changed;
    GQueue samples;
    Wire *wire;
    guint64 generation;
    gboolean enabled;
    gboolean stopping;
    gboolean ready;
    PcmFrame latest;
} PcmFeed;

typedef struct {
    StillSpectrum *analyzer;
    gfloat *ring;
    gfloat *window;
    guint sample_rate;
    guint channels;
    guint cursor;
    guint used;
    guint64 generation;
    GstClockTime expected_pts;
    gint64 last_capture;
} PcmWorker;

typedef struct {
    GMutex lock;
    GstElement *element;
    GstAudioInfo info;
    GstSegment segment;
    gint64 start_ns;
    gint64 stop_ns;
    gint64 last_pcm_ns;
    guint32 segment_seqnum;
    gboolean watch_frontier;
    gboolean shortened;
    gboolean eos_sent;
    gboolean failed;
    gboolean exact_pcm;
    gboolean allow_widening;
    GstCaps *exact_caps;
    GstPad *output_pad;
    GstElement *precision_sink;
    StillMediaPcm media_pcm;
    gboolean precision_layout;
    gboolean check_padding;
} RangeGuard;

typedef struct {
    GMutex lock;
    gdouble volume;
    gdouble current_volume;
    gdouble ramp_start;
    gdouble ramp_target;
    guint ramp_pos;
    guint ramp_total;
    gboolean ramping;
    GstAudioInfo info;
    GstElement *element;
    gboolean verify_alsa;
    GstCaps *verified_hardware;
    gboolean verified;
    gboolean failed;
} PcmGain;

typedef struct {
    gint64 token;
    gint64 start_ns;
    gint64 stop_ns;
} CueRange;

typedef struct {
    guint count;
    CueRange ranges[MAX_CONTINUATIONS];
} CuePlan;

typedef struct {
    guint count;
    StillMediaEntry entries[MAX_SEQUENCE_FILES];
} FilePlan;

typedef struct {
    GMutex lock;
    GstSegment segment;
    guint group;
    guint count;
    GstClockTime boundary[FILE_CLOCK_SLOTS];
} FileTimeline;

typedef struct {
    GstElement *pipeline;
    GstElement *native_sink;
    GstElement *pcm_sink;
    GstBus *bus;
    RangeGuard *guard;
    PcmGain *gain;
    StillAbLoop *ab_loop;
    StillPcmProcessing *processing;
    StillPcmLoudness loudness;
#ifdef G_OS_WIN32
    StillDsdWin *dsd;
    StillDsdState dsd_state;
#endif
    GstElement *monitor_volume;
    GstPad *decoded_pad;
    Input *input;
    Wire *wire;
    PcmFeed *feed;
    GError *pipeline_error;
    const gchar *pipeline_error_code;
    gint64 token;
    guint64 epoch;
    guint64 ab_last_command_seq;
    guint64 sequence;
    guint32 seek_seqnum;
    gint64 start_ns;
    gint64 stop_ns;
    gint64 run_stop_ns;
    gint64 position_ns;
    gint64 duration_ns;
    CuePlan plan;
    guint next_range;
    StillMediaSequence *file_sequence;
    FileTimeline *file_timeline;
    guint current_file;
    gchar *output_id;
    gboolean playing;
    gboolean native_eos;
    gboolean pcm_eos;
    gboolean teardown_failed;
    gboolean test_audio_sink;
    gboolean test_exclusive_sink;
    const gchar *test_capture;
    const gchar *output_mode;
    const gchar *precision_policy;
    guint64 submission_fence_qpc;
    gboolean precision_supported;
    gboolean submission_supported;
    gboolean health_supported;
    gboolean health_live;
    gint64 health_token;
    GstStructure *final_health;
    gdouble volume;
    gboolean exact_pcm;
    gboolean exact_sink_gain;
    gboolean gain_preroll_stale;
} Playback;

static volatile sig_atomic_t interrupted;

static guint64
submission_qpc_now(void)
{
#ifdef G_OS_WIN32
    LARGE_INTEGER now;
    if (QueryPerformanceCounter(&now) && now.QuadPart > 0)
        return (guint64) now.QuadPart;
#endif
    return 0;
}

static void
interrupt_handler(int signal_number)
{
    (void) signal_number;
    interrupted = 1;
}

static gpointer
read_input(gpointer data)
{
    Input *input = data;
    GString *line = g_string_sized_new(128);
    gboolean malformed = FALSE;
    int byte;

    while ((byte = fgetc(stdin)) != EOF) {
        if (byte != '\n') {
            if (byte == '\0' || line->len == MAX_LINE)
                malformed = TRUE;
            else
                g_string_append_c(line, (gchar) byte);
            continue;
        }

        if (line->len > 0 && line->str[line->len - 1] == '\r')
            g_string_truncate(line, line->len - 1);
        InputLine *request = g_new(InputLine, 1);
        request->text = g_strdup(line->str);
        request->malformed = malformed;
        g_async_queue_lock(input->lines);
        if (g_async_queue_length_unlocked(input->lines) >= MAX_PENDING) {
            g_async_queue_unlock(input->lines);
            g_free(request->text);
            g_free(request);
            g_atomic_int_set(&input->failed, 1);
            break;
        }
        g_async_queue_push_unlocked(input->lines, request);
        g_async_queue_unlock(input->lines);
        g_string_truncate(line, 0);
        malformed = FALSE;
    }

    if (ferror(stdin))
        g_atomic_int_set(&input->failed, 1);
    g_string_free(line, TRUE);
    g_atomic_int_set(&input->eof, 1);
    return NULL;
}

static gboolean
write_line(const gchar *line)
{
    gsize remaining = strlen(line);
    while (remaining > 0) {
#ifdef G_OS_WIN32
        const int written = _write(_fileno(stdout), line, (unsigned int) remaining);
#else
        const ssize_t written = write(STDOUT_FILENO, line, remaining);
#endif
        if (written < 0 && errno == EINTR)
            continue;
        if (written <= 0)
            return FALSE;
        remaining -= written;
        line += written;
    }
    return TRUE;
}

static gpointer
write_wire(gpointer data)
{
    Wire *wire = data;

    g_mutex_lock(&wire->lock);
    for (;;) {
        gchar *line;
        gint64 sample_time = 0;

        while (g_queue_is_empty(&wire->controls) && !wire->spectrum && !wire->stopping)
            g_cond_wait(&wire->changed, &wire->lock);

        line = g_queue_pop_head(&wire->controls);
        if (!line) {
            line = g_steal_pointer(&wire->spectrum);
            sample_time = wire->spectrum_time;
        }
        if (!line)
            break;

        g_mutex_unlock(&wire->lock);
        const gboolean fresh = !sample_time || g_get_monotonic_time() - sample_time < PCM_STALE_US;
        const gboolean sent = !fresh || write_line(line);
        g_free(line);
        g_mutex_lock(&wire->lock);
        if (!sent) {
            g_atomic_int_set(&wire->failed, 1);
            break;
        }
    }
    wire->drained = TRUE;
    g_cond_broadcast(&wire->changed);
    g_mutex_unlock(&wire->lock);
    return NULL;
}

static void
wire_control(Wire *wire, gchar *line)
{
    g_mutex_lock(&wire->lock);
    if (g_queue_get_length(&wire->controls) >= MAX_PENDING || g_atomic_int_get(&wire->failed)) {
        g_atomic_int_set(&wire->failed, 1);
        g_free(line);
    } else {
        g_queue_push_tail(&wire->controls, line);
        g_cond_signal(&wire->changed);
    }
    g_mutex_unlock(&wire->lock);
}

static void
wire_spectrum(Wire *wire, gchar *line, gint64 sample_time)
{
    g_mutex_lock(&wire->lock);
    g_free(wire->spectrum);
    wire->spectrum = line;
    wire->spectrum_time = sample_time;
    g_cond_signal(&wire->changed);
    g_mutex_unlock(&wire->lock);
}

static gboolean
wire_shutdown(Wire *wire)
{
    const gint64 deadline = g_get_monotonic_time() + G_USEC_PER_SEC;

    g_mutex_lock(&wire->lock);
    g_clear_pointer(&wire->spectrum, g_free);
    wire->stopping = TRUE;
    g_cond_signal(&wire->changed);
    while (!wire->drained && g_cond_wait_until(&wire->changed, &wire->lock, deadline))
        continue;
    const gboolean flushed = wire->drained && !g_atomic_int_get(&wire->failed);
    g_mutex_unlock(&wire->lock);
    return flushed;
}

static gchar *
json_string(const gchar *text)
{
    if (!text)
        return g_strdup("null");
    gchar *valid = g_utf8_make_valid(text, -1);
    GString *escaped = g_string_new("\"");

    for (const guchar *byte = (const guchar *) valid; *byte; byte++) {
        if (*byte == '\\' || *byte == '"')
            g_string_append_c(escaped, '\\');
        if (*byte < 0x20)
            g_string_append_printf(escaped, "\\u%04x", (guint) *byte);
        else
            g_string_append_c(escaped, (gchar) *byte);
    }
    g_string_append_c(escaped, '"');
    g_free(valid);
    return g_string_free(escaped, FALSE);
}

static void
pcm_sample_free(gpointer data)
{
    PcmSample *sample = data;
    gst_sample_unref(sample->sample);
    g_free(sample);
}

static void
pcm_reset_locked(PcmFeed *feed)
{
    feed->generation++;
    g_queue_clear_full(&feed->samples, pcm_sample_free);
    feed->ready = FALSE;
    wire_spectrum(feed->wire, NULL, 0);
}

static void
pcm_enable(PcmFeed *feed, gboolean enabled)
{
    g_mutex_lock(&feed->lock);
    pcm_reset_locked(feed);
    feed->enabled = enabled;
    g_mutex_unlock(&feed->lock);
}

static GstFlowReturn
pcm_enqueue(GstAppSink *sink, gpointer data)
{
    PcmFeed *feed = data;

    g_mutex_lock(&feed->lock);
    GstSample *sample = gst_app_sink_try_pull_sample(sink, 0);
    if (sample) {
        if (feed->enabled && !feed->stopping) {
            PcmSample *item = g_new(PcmSample, 1);
            item->sample = sample;
            item->monotonic_us = g_get_monotonic_time();
            item->utc_us = g_get_real_time();
            if (g_queue_get_length(&feed->samples) >= MAX_PCM_QUEUE)
                pcm_reset_locked(feed);
            g_queue_push_tail(&feed->samples, item);
            g_cond_signal(&feed->changed);
        } else {
            gst_sample_unref(sample);
        }
    }
    g_mutex_unlock(&feed->lock);
    return GST_FLOW_OK;
}

static GstPadProbeReturn
pcm_observe_events(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    PcmFeed *feed = data;
    GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
    (void) pad;

    switch (GST_EVENT_TYPE(event)) {
        case GST_EVENT_CAPS:
        case GST_EVENT_SEGMENT:
        case GST_EVENT_FLUSH_START:
        case GST_EVENT_FLUSH_STOP:
            g_mutex_lock(&feed->lock);
            pcm_reset_locked(feed);
            g_mutex_unlock(&feed->lock);
            break;
        default:
            break;
    }
    return GST_PAD_PROBE_OK;
}

static void
pcm_worker_reset(PcmWorker *worker)
{
    worker->expected_pts = GST_CLOCK_TIME_NONE;
    worker->used = 0;
    worker->cursor = 0;
    worker->last_capture = 0;
}

static void
pcm_copy(gfloat *destination, const guint8 *source, gsize samples)
{
#if G_BYTE_ORDER == G_LITTLE_ENDIAN
    memcpy(destination, source, samples * sizeof(gfloat));
#else
    for (gsize index = 0; index < samples; index++) {
        const guint32 bits = GST_READ_UINT32_LE(source + index * sizeof(gfloat));
        memcpy(destination + index, &bits, sizeof(gfloat));
    }
#endif
}

static gboolean
pcm_append(PcmWorker *worker, GstSample *sample)
{
    GstBuffer *buffer = gst_sample_get_buffer(sample);
    GstCaps *caps = gst_sample_get_caps(sample);
    GstAudioInfo audio;
    GstMapInfo map;

    if (!buffer || !caps || !gst_audio_info_from_caps(&audio, caps) ||
        GST_AUDIO_INFO_FORMAT(&audio) != GST_AUDIO_FORMAT_F32LE ||
        GST_AUDIO_INFO_LAYOUT(&audio) != GST_AUDIO_LAYOUT_INTERLEAVED ||
        GST_AUDIO_INFO_CHANNELS(&audio) < 1 || GST_AUDIO_INFO_CHANNELS(&audio) > STILL_SPECTRUM_MAX_CHANNELS ||
        GST_AUDIO_INFO_RATE(&audio) < STILL_SPECTRUM_MIN_RATE ||
        GST_AUDIO_INFO_RATE(&audio) > STILL_SPECTRUM_MAX_RATE ||
        !GST_BUFFER_PTS_IS_VALID(buffer) ||
        GST_BUFFER_FLAG_IS_SET(buffer, GST_BUFFER_FLAG_GAP | GST_BUFFER_FLAG_CORRUPTED | GST_BUFFER_FLAG_DECODE_ONLY) ||
        !gst_buffer_map(buffer, &map, GST_MAP_READ)) {
        pcm_worker_reset(worker);
        return FALSE;
    }

    const guint channels = GST_AUDIO_INFO_CHANNELS(&audio);
    const guint rate = GST_AUDIO_INFO_RATE(&audio);
    const guint bpf = GST_AUDIO_INFO_BPF(&audio);
    const GstClockTime pts = GST_BUFFER_PTS(buffer);
    const GstClockTime tolerance = gst_util_uint64_scale_ceil(2, GST_SECOND, rate);
    if (worker->sample_rate != rate || worker->channels != channels ||
        GST_BUFFER_FLAG_IS_SET(buffer, GST_BUFFER_FLAG_DISCONT) ||
        (GST_CLOCK_TIME_IS_VALID(worker->expected_pts) &&
         ABS(GST_CLOCK_DIFF(worker->expected_pts, pts)) > (GstClockTimeDiff) tolerance))
        pcm_worker_reset(worker);
    worker->sample_rate = rate;
    worker->channels = channels;

    const gsize frames = map.size / bpf;
    if (frames == 0 || map.size % bpf != 0) {
        gst_buffer_unmap(buffer, &map);
        pcm_worker_reset(worker);
        return FALSE;
    }
    worker->expected_pts = pts + gst_util_uint64_scale_round(frames, GST_SECOND, rate);
    const guint take = (guint) MIN(frames, STILL_SPECTRUM_FRAMES);
    const guint first = MIN(take, STILL_SPECTRUM_FRAMES - worker->cursor);
    const guint8 *tail = map.data + (frames - take) * bpf;

    pcm_copy(worker->ring + worker->cursor * channels, tail, (gsize) first * channels);
    pcm_copy(worker->ring, tail + first * bpf, (gsize) (take - first) * channels);
    worker->used = MIN(worker->used + take, STILL_SPECTRUM_FRAMES);
    worker->cursor = (worker->cursor + take) % STILL_SPECTRUM_FRAMES;
    gst_buffer_unmap(buffer, &map);
    return TRUE;
}

static gboolean
pcm_measure(PcmWorker *worker, const PcmSample *sample, PcmFrame *frame, gboolean *attempted)
{
    if (sample->monotonic_us - worker->last_capture < PCM_INTERVAL_US ||
        worker->used < STILL_SPECTRUM_FRAMES)
        return FALSE;

    *attempted = TRUE;
    worker->last_capture = sample->monotonic_us;
    const guint channels = worker->channels;
    const guint first = (STILL_SPECTRUM_FRAMES - worker->cursor) * channels;
    memcpy(worker->window, worker->ring + worker->cursor * channels, first * sizeof(gfloat));
    memcpy(worker->window + first, worker->ring, worker->cursor * channels * sizeof(gfloat));
    frame->monotonic_us = sample->monotonic_us;
    frame->utc_us = sample->utc_us;
    frame->sample_rate = worker->sample_rate;
    frame->channels = channels;
    return still_spectrum_measure(worker->analyzer, worker->window, worker->sample_rate, channels,
                                  frame->bands);
}

static gpointer
pcm_analyze(gpointer data)
{
    PcmFeed *feed = data;
    PcmWorker worker = { 0 };
    const gsize capacity = STILL_SPECTRUM_FRAMES * STILL_SPECTRUM_MAX_CHANNELS;

    worker.analyzer = still_spectrum_new();
    worker.ring = g_new(gfloat, capacity);
    worker.window = g_new(gfloat, capacity);
    g_mutex_lock(&feed->lock);
    while (!feed->stopping) {
        PcmSample *sample = g_queue_pop_head(&feed->samples);
        if (!sample) {
            g_cond_wait(&feed->changed, &feed->lock);
            continue;
        }
        if (worker.generation != feed->generation) {
            worker.generation = feed->generation;
            pcm_worker_reset(&worker);
        }
        g_mutex_unlock(&feed->lock);
        PcmFrame frame = { 0 };
        gboolean attempted = FALSE;
        const gboolean appended = pcm_append(&worker, sample->sample);
        const gboolean produced = appended && pcm_measure(&worker, sample, &frame, &attempted);
        pcm_sample_free(sample);
        g_mutex_lock(&feed->lock);
        if (feed->enabled && feed->generation == worker.generation) {
            if (!appended || worker.used < STILL_SPECTRUM_FRAMES || (attempted && !produced))
                feed->ready = FALSE;
            if (produced) {
                feed->latest = frame;
                feed->ready = TRUE;
            }
        }
    }
    g_mutex_unlock(&feed->lock);
    g_free(worker.window);
    g_free(worker.ring);
    still_spectrum_free(worker.analyzer);
    return NULL;
}

static void
range_guard_free(gpointer data)
{
    RangeGuard *guard = data;
    gst_clear_caps(&guard->exact_caps);
    g_clear_pointer(&guard->output_pad, gst_object_unref);
    g_mutex_clear(&guard->lock);
    g_free(guard);
}

static void
range_guard_set(RangeGuard *guard, gint64 start_ns, gint64 stop_ns, gboolean watch_frontier)
{
    g_mutex_lock(&guard->lock);
    guard->start_ns = start_ns;
    guard->stop_ns = stop_ns;
    guard->watch_frontier = watch_frontier;
    guard->shortened = FALSE;
    guard->eos_sent = FALSE;
    guard->last_pcm_ns = -1;
    g_mutex_unlock(&guard->lock);
}

static gboolean
range_guard_shorten(RangeGuard *guard, gint64 stop_ns)
{
    g_mutex_lock(&guard->lock);
    const gboolean safe = guard->watch_frontier && guard->last_pcm_ns < stop_ns - 1;
    if (safe) {
        guard->stop_ns = stop_ns;
        guard->shortened = TRUE;
        guard->watch_frontier = FALSE;
    }
    g_mutex_unlock(&guard->lock);
    return safe;
}

static guint64
frames_before_boundary(guint64 distance_ns, gint rate)
{
    /* Independently rounded segment and buffer timestamps can differ by one
     * nanosecond at a sample boundary. Place that sample in the later range. */
    return gst_util_uint64_scale_ceil(distance_ns - 1, rate, GST_SECOND);
}

static gboolean
range_pcm_position(RangeGuard *guard, GstBuffer *buffer, gint64 *position_ns)
{
    const GstClockTime pts = GST_BUFFER_PTS(buffer);
    guint64 stream_magnitude = 0;
    const gint sign = guard->segment.format == GST_FORMAT_TIME && GST_CLOCK_TIME_IS_VALID(pts)
        ? gst_segment_to_stream_time_full(&guard->segment, GST_FORMAT_TIME, pts, &stream_magnitude) : 0;
    if (!sign || stream_magnitude > MAX_WIRE_INTEGER)
        return FALSE;
    *position_ns = sign == 1 ? (gint64) stream_magnitude : -(gint64) stream_magnitude;
    return TRUE;
}

static GstBuffer *
range_clip(RangeGuard *guard, GstBuffer *buffer, gboolean *past_end)
{
    const gint rate = GST_AUDIO_INFO_RATE(&guard->info);
    const gint bpf = GST_AUDIO_INFO_BPF(&guard->info);
    const gint64 start_ns = guard->start_ns;
    const gint64 stop_ns = guard->stop_ns;
    gint64 stream_ns = 0;

    if (rate <= 0 || bpf <= 0 || !range_pcm_position(guard, buffer, &stream_ns) || guard->segment.rate != 1.0 ||
        guard->segment.applied_rate != 1.0 || gst_buffer_get_size(buffer) % bpf != 0) {
        if (!guard->failed) {
            GST_ELEMENT_ERROR(guard->element, STREAM, FAILED,
                              ("Cannot enforce the requested audio range on this stream"), (NULL));
            guard->failed = TRUE;
        }
        return NULL;
    }

    const gsize frames = gst_buffer_get_size(buffer) / bpf;
    guint64 first = 0;
    guint64 end = frames;

    if (stream_ns < start_ns)
        first = frames_before_boundary((guint64) (start_ns - stream_ns), rate);
    if (stop_ns >= 0) {
        if (stream_ns >= stop_ns) {
            *past_end = TRUE;
            return NULL;
        }
        end = MIN(end, frames_before_boundary((guint64) (stop_ns - stream_ns), rate));
        if (end == 0 && frames > 0)
            *past_end = TRUE;
    }

    if (first >= end)
        return NULL;
    if (guard->watch_frontier) {
        const guint64 time_offset = gst_util_uint64_scale_round(end - 1, GST_SECOND, rate);
        if (time_offset <= MAX_WIRE_INTEGER)
            guard->last_pcm_ns = MAX(guard->last_pcm_ns, stream_ns + (gint64) time_offset);
    }
    if (first == 0 && end == frames)
        return gst_buffer_ref(buffer);

    GstBuffer *result = gst_buffer_copy_region(buffer, GST_BUFFER_COPY_ALL,
                                               (gsize) first * bpf, (gsize) (end - first) * bpf);
    if (!result) {
        if (!guard->failed) {
            GST_ELEMENT_ERROR(guard->element, STREAM, FAILED,
                              ("Cannot trim decoded PCM to the requested audio range"), (NULL));
            guard->failed = TRUE;
        }
        return NULL;
    }

    const GstClockTime offset = gst_util_uint64_scale_ceil(first, GST_SECOND, rate);
    GST_BUFFER_PTS(result) = GST_BUFFER_PTS(buffer) + offset;
    GST_BUFFER_DTS(result) = GST_BUFFER_DTS_IS_VALID(buffer) ? GST_BUFFER_DTS(buffer) + offset : GST_CLOCK_TIME_NONE;
    GST_BUFFER_DURATION(result) = gst_util_uint64_scale_round(end - first, GST_SECOND, rate);
    GST_BUFFER_OFFSET(result) = GST_BUFFER_OFFSET_IS_VALID(buffer) ? GST_BUFFER_OFFSET(buffer) + first : GST_BUFFER_OFFSET_NONE;
    GST_BUFFER_OFFSET_END(result) = GST_BUFFER_OFFSET_IS_VALID(buffer) ? GST_BUFFER_OFFSET(buffer) + end : GST_BUFFER_OFFSET_NONE;
    return result;
}

static gboolean
range_check_padding(RangeGuard *guard, GstBuffer *buffer)
{
    if (!guard->check_padding)
        return TRUE;

    const gint depth = GST_AUDIO_INFO_DEPTH(&guard->info);
    const gint width = GST_AUDIO_INFO_WIDTH(&guard->info);
    const gint padding = depth - (gint) guard->media_pcm.valid_bits;
    if (padding <= 0)
        return TRUE;

    const guint32 mask = ((guint32) 1 << padding) - 1;
    const gsize bytes = (gsize) (width / 8);
    GstMapInfo map;
    if (bytes >= 1 && bytes <= 4 && gst_buffer_map(buffer, &map, GST_MAP_READ)) {
        gboolean aligned = map.size % bytes == 0;
        for (gsize i = 0; aligned && i < map.size; i += bytes) {
            guint32 word = 0;
            for (gsize j = 0; j < bytes; j++)
                word |= (guint32) map.data[i + j] << (j * 8);
            aligned = (word & mask) == 0;
        }
        gst_buffer_unmap(buffer, &map);
        if (aligned)
            return TRUE;
    }
    guard->failed = TRUE;
    GST_ELEMENT_ERROR(guard->element, STREAM, FORMAT,
                      ("The source PCM does not match its declared sample alignment"), (NULL));
    return FALSE;
}

static GstAudioFormat
exact_little_endian_format(const GstAudioInfo *audio)
{
    GstAudioFormat format = GST_AUDIO_INFO_FORMAT(audio);
    if (GST_AUDIO_INFO_IS_BIG_ENDIAN(audio)) {
        if (GST_AUDIO_INFO_IS_FLOAT(audio))
            format = GST_AUDIO_INFO_WIDTH(audio) == 32 ? GST_AUDIO_FORMAT_F32LE : GST_AUDIO_FORMAT_F64LE;
        else if (GST_AUDIO_INFO_IS_INTEGER(audio))
            format = gst_audio_format_build_integer(GST_AUDIO_INFO_IS_SIGNED(audio), G_LITTLE_ENDIAN,
                GST_AUDIO_INFO_WIDTH(audio), GST_AUDIO_INFO_DEPTH(audio));
    }
    if (format != GST_AUDIO_FORMAT_UNKNOWN) {
        const gchar *name = gst_audio_format_to_string(format);
        for (guint i = 0; i < G_N_ELEMENTS(exact_formats); i++) {
            if (g_strcmp0(name, exact_formats[i]) == 0)
                return format;
        }
    }
    return GST_AUDIO_FORMAT_UNKNOWN;
}

static void
pin_pcm_formats(GstCaps *caps, GstAudioFormat preferred, GstPad *output)
{
    GstAudioFormat chosen = preferred;
    if (output) {
        const GstAudioFormatInfo *input = gst_audio_format_get_info(preferred);
        gint best_depth = 0;
        gst_structure_remove_field(gst_caps_get_structure(caps, 0), "format");
        GstCaps *available = gst_pad_query_caps(output, caps);
        for (guint i = 0; i < G_N_ELEMENTS(exact_formats); i++) {
            const GstAudioFormat candidate = gst_audio_format_from_string(exact_formats[i]);
            if (candidate == GST_AUDIO_FORMAT_UNKNOWN)
                continue;
            const GstAudioFormatInfo *target = gst_audio_format_get_info(candidate);
            const gint depth = GST_AUDIO_FORMAT_INFO_DEPTH(target);
            if (GST_AUDIO_FORMAT_INFO_IS_FLOAT(input) != GST_AUDIO_FORMAT_INFO_IS_FLOAT(target) ||
                depth < GST_AUDIO_FORMAT_INFO_DEPTH(input) || depth < best_depth ||
                (depth == best_depth && candidate != preferred))
                continue;
            gst_caps_set_simple(caps, "format", G_TYPE_STRING, exact_formats[i], NULL);
            if (gst_caps_can_intersect(available, caps)) {
                best_depth = depth;
                chosen = candidate;
            }
        }
        gst_caps_unref(available);
    }
    gst_caps_set_simple(caps, "format", G_TYPE_STRING, gst_audio_format_to_string(chosen), NULL);
}

static GstPadProbeReturn
pin_exact_pcm(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    RangeGuard *guard = data;
    GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
    (void) pad;
    if (GST_EVENT_TYPE(event) != GST_EVENT_CAPS)
        return GST_PAD_PROBE_OK;

    GstCaps *input;
    GstAudioInfo audio;
    gst_event_parse_caps(event, &input);
    GstAudioFormat preferred = gst_audio_info_from_caps(&audio, input)
        ? exact_little_endian_format(&audio) : GST_AUDIO_FORMAT_UNKNOWN;
    if (preferred == GST_AUDIO_FORMAT_UNKNOWN) {
        GST_ELEMENT_ERROR(guard->element, STREAM, FORMAT,
                          ("The exclusive output cannot preserve the decoded PCM format"),
                          ("Decoded caps: %" GST_PTR_FORMAT, (gpointer) input));
        guard->failed = TRUE;
        return GST_PAD_PROBE_DROP;
    }

    GST_INFO_OBJECT(guard->element, "exclusive decoded PCM caps: %" GST_PTR_FORMAT, (gpointer) input);
    guard->check_padding = still_media_pcm_matches(&guard->media_pcm, &audio) &&
        guard->media_pcm.valid_bits < (guint) GST_AUDIO_INFO_DEPTH(&audio);
    if (guard->check_padding && guard->precision_layout)
        preferred = GST_AUDIO_FORMAT_S32LE;
    if (guard->precision_sink) {
        const guint hint = preferred == GST_AUDIO_FORMAT_S32LE && guard->check_padding ? guard->media_pcm.valid_bits : 0;
        g_object_set(guard->precision_sink, "still-source-valid-bits", hint, NULL);
    }
    GST_INFO_OBJECT(guard->element, "pinned PCM kind=%u valid-bits=%u container-bits=%u verified=%d",
        (guint) guard->media_pcm.format, guard->media_pcm.valid_bits, guard->media_pcm.container_bits,
        still_media_pcm_matches(&guard->media_pcm, &audio));
    /* Change only layout and byte packing. Copy the fixed rate, channels, mask,
     * and all other source fields directly from the decoder's CAPS event. */
    GstCaps *allowed = gst_caps_copy(input);
    gst_caps_set_simple(allowed, "layout", G_TYPE_STRING, "interleaved", NULL);
    pin_pcm_formats(allowed, preferred, guard->allow_widening ? guard->output_pad : NULL);
    if (!guard->exact_caps || !gst_caps_is_equal(guard->exact_caps, allowed)) {
        gst_caps_replace(&guard->exact_caps, allowed);
        g_object_set(guard->element, "caps", allowed, NULL);
    }
    gst_caps_unref(allowed);
    return GST_PAD_PROBE_OK;
}

static GstPadProbeReturn
range_enforce(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    RangeGuard *guard = data;
    const GstPadProbeType type = GST_PAD_PROBE_INFO_TYPE(probe);
    (void) pad;

    if (type & GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM) {
        GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
        switch (GST_EVENT_TYPE(event)) {
            case GST_EVENT_CAPS: {
                GstCaps *caps;
                gst_audio_info_init(&guard->info);
                gst_event_parse_caps(event, &caps);
                const gboolean parsed = gst_audio_info_from_caps(&guard->info, caps);
                            if (guard->exact_pcm) {
                    if (!parsed || !guard->exact_caps || !gst_caps_is_subset(caps, guard->exact_caps)) {
                        GST_ELEMENT_ERROR(guard->element, STREAM, FORMAT,
                                          ("The exclusive output could not preserve the decoded PCM caps"),
                                          ("Negotiated caps: %" GST_PTR_FORMAT, (gpointer) caps));
                        guard->failed = TRUE;
                        return GST_PAD_PROBE_DROP;
                    }
                    GST_INFO_OBJECT(guard->element, "exclusive interleaved PCM caps: %" GST_PTR_FORMAT, (gpointer) caps);
                }
                break;
            }
            case GST_EVENT_SEGMENT: {
                const GstSegment *segment;
                gst_event_parse_segment(event, &segment);
                g_mutex_lock(&guard->lock);
                gst_segment_copy_into(segment, &guard->segment);
                guard->segment_seqnum = gst_event_get_seqnum(event);
                guard->last_pcm_ns = -1;
                g_mutex_unlock(&guard->lock);
                            break;
            }
            default:
                break;
        }
        return GST_PAD_PROBE_OK;
    }

    if (guard->failed)
        return GST_PAD_PROBE_DROP;
    if (type & GST_PAD_PROBE_TYPE_BUFFER) {
        GstBuffer *buffer = GST_PAD_PROBE_INFO_BUFFER(probe);
        if (!range_check_padding(guard, buffer))
            return GST_PAD_PROBE_DROP;
    } else if (guard->exact_pcm) {
        GstBufferList *list = GST_PAD_PROBE_INFO_BUFFER_LIST(probe);
        const guint length = gst_buffer_list_length(list);
        for (guint i = 0; i < length; i++) {
            GstBuffer *buffer = gst_buffer_list_get(list, i);
            if (!range_check_padding(guard, buffer))
                return GST_PAD_PROBE_DROP;
        }
    }

    g_mutex_lock(&guard->lock);
    if (guard->start_ns == 0 && guard->stop_ns < 0 && !guard->watch_frontier) {
        g_mutex_unlock(&guard->lock);
        return GST_PAD_PROBE_OK;
    }

    gboolean past_end = FALSE;
    gboolean empty = FALSE;
    if (type & GST_PAD_PROBE_TYPE_BUFFER) {
        GstBuffer *buffer = GST_PAD_PROBE_INFO_BUFFER(probe);
        GstBuffer *clipped = range_clip(guard, buffer, &past_end);
        empty = clipped == NULL;
        if (clipped) {
            gst_buffer_unref(buffer);
            GST_PAD_PROBE_INFO_DATA(probe) = clipped;
        }
    } else if (type & GST_PAD_PROBE_TYPE_BUFFER_LIST) {
        GstBufferList *list = GST_PAD_PROBE_INFO_BUFFER_LIST(probe);
        const guint length = gst_buffer_list_length(list);
        GstBufferList *clipped_list = gst_buffer_list_new_sized(length);
        for (guint i = 0; i < length; i++) {
            GstBuffer *clipped = range_clip(guard, gst_buffer_list_get(list, i), &past_end);
            if (clipped)
                gst_buffer_list_add(clipped_list, clipped);
        }
        empty = gst_buffer_list_length(clipped_list) == 0;
        if (empty) {
            gst_buffer_list_unref(clipped_list);
        } else {
            gst_buffer_list_unref(list);
            GST_PAD_PROBE_INFO_DATA(probe) = clipped_list;
        }
    }
    const gboolean send_eos = empty && past_end && guard->shortened && !guard->eos_sent;
    if (send_eos)
        guard->eos_sent = TRUE;
    g_mutex_unlock(&guard->lock);

    if (send_eos) {
        /* The current track's final buffer is already downstream. End both
         * clocked branches without a flushing seek or a decoder restart. */
        GstEvent *eos = gst_event_new_eos();
        gst_event_set_seqnum(eos, guard->segment_seqnum);
        if (gst_pad_push_event(pad, eos)) {
            gst_mini_object_unref(GST_PAD_PROBE_INFO_DATA(probe));
            GST_PAD_PROBE_INFO_DATA(probe) = NULL;
            GST_PAD_PROBE_INFO_FLOW_RETURN(probe) = GST_FLOW_EOS;
            return GST_PAD_PROBE_HANDLED;
        }
    }
    if (empty)
        return GST_PAD_PROBE_DROP;
    return GST_PAD_PROBE_OK;
}

static void
pcm_gain_free(gpointer data)
{
    PcmGain *gain = data;
    gst_clear_caps(&gain->verified_hardware);
    g_mutex_clear(&gain->lock);
    g_free(gain);
}

static gboolean
pcm_gain_set(PcmGain *gain, gdouble volume)
{
    g_mutex_lock(&gain->lock);
    const gboolean changed = gain->volume != volume;
    gain->volume = volume;
    g_mutex_unlock(&gain->lock);
    return changed;
}

static guint32
read_integer_pcm(const guint8 *sample, guint width, gboolean big_endian)
{
    switch (width) {
        case 1: return *sample;
        case 2: return big_endian ? GST_READ_UINT16_BE(sample) : GST_READ_UINT16_LE(sample);
        case 3: return big_endian ? GST_READ_UINT24_BE(sample) : GST_READ_UINT24_LE(sample);
        default: return big_endian ? GST_READ_UINT32_BE(sample) : GST_READ_UINT32_LE(sample);
    }
}

static void
write_integer_pcm(guint8 *sample, guint width, guint32 value, gboolean big_endian)
{
    if (big_endian) {
        switch (width) {
            case 2: GST_WRITE_UINT16_BE(sample, (guint16) value); return;
            case 3: GST_WRITE_UINT24_BE(sample, value); return;
            case 4: GST_WRITE_UINT32_BE(sample, value); return;
            default: break;
        }
    }
    switch (width) {
        case 1: *sample = (guint8) value; break;
        case 2: GST_WRITE_UINT16_LE(sample, (guint16) value); break;
        case 3: GST_WRITE_UINT24_LE(sample, value); break;
        default: GST_WRITE_UINT32_LE(sample, value); break;
    }
}

static gdouble
next_gain_frame(PcmGain *gain)
{
    if (!gain->ramping)
        return gain->current_volume;
    gain->ramp_pos++;
    if (gain->ramp_pos >= gain->ramp_total) {
        gain->current_volume = gain->ramp_target;
        gain->ramping = FALSE;
    } else {
        const gdouble t = (gdouble) gain->ramp_pos / (gdouble) gain->ramp_total;
        const gdouble alpha = CLAMP(0.5 * (1.0 + sin((t - 0.5) * G_PI)), 0.0, 1.0);
        gain->current_volume = gain->ramp_start + (gain->ramp_target - gain->ramp_start) * alpha;
    }
    return gain->current_volume;
}

static gboolean
attenuate_pcm(GstBuffer *buffer, const GstAudioInfo *info, PcmGain *gain)
{
    GstMapInfo map;
    const gint bpf = GST_AUDIO_INFO_BPF(info);
    const gint channels_signed = GST_AUDIO_INFO_CHANNELS(info);
    const guint width = (guint) GST_AUDIO_INFO_WIDTH(info) / 8;
    const gsize size = gst_buffer_get_size(buffer);
    if (bpf <= 0 || channels_signed <= 0 || width == 0 ||
        (gsize) channels_signed * width != (gsize) bpf || size % (gsize) bpf != 0)
        return FALSE;
    if (!GST_AUDIO_INFO_IS_FLOAT(info) &&
        (GST_AUDIO_INFO_DEPTH(info) < 1 || GST_AUDIO_INFO_DEPTH(info) > 32))
        return FALSE;
    if (size == 0)
        return TRUE;
    if (!gst_buffer_map(buffer, &map, GST_MAP_READWRITE))
        return FALSE;

    const guint channels = (guint) channels_signed;
    const gsize frames = map.size / (gsize) bpf;
    const gboolean big_endian = GST_AUDIO_INFO_IS_BIG_ENDIAN(info);
    const gboolean unsigned_pcm = GST_AUDIO_INFO_IS_INTEGER(info) && !GST_AUDIO_INFO_IS_SIGNED(info);
    if (!gain->ramping && gain->current_volume == 0.0 && !unsigned_pcm) {
        memset(map.data, 0, map.size);
    } else if (GST_AUDIO_INFO_IS_FLOAT(info) && width == 4) {
        for (gsize frame = 0; frame < frames; frame++) {
            const gdouble frame_gain = next_gain_frame(gain);
            guint8 *frame_ptr = map.data + frame * (gsize) bpf;
            for (guint ch = 0; ch < channels; ch++) {
                guint8 *sample = frame_ptr + (gsize) ch * width;
                const gfloat value = big_endian ? GST_READ_FLOAT_BE(sample) : GST_READ_FLOAT_LE(sample);
                if (big_endian)
                    GST_WRITE_FLOAT_BE(sample, (gfloat) (value * frame_gain));
                else
                    GST_WRITE_FLOAT_LE(sample, (gfloat) (value * frame_gain));
            }
        }
    } else if (GST_AUDIO_INFO_IS_FLOAT(info) && width == 8) {
        for (gsize frame = 0; frame < frames; frame++) {
            const gdouble frame_gain = next_gain_frame(gain);
            guint8 *frame_ptr = map.data + frame * (gsize) bpf;
            for (guint ch = 0; ch < channels; ch++) {
                guint8 *sample = frame_ptr + (gsize) ch * width;
                const gdouble value = big_endian ? GST_READ_DOUBLE_BE(sample) : GST_READ_DOUBLE_LE(sample);
                if (big_endian)
                    GST_WRITE_DOUBLE_BE(sample, value * frame_gain);
                else
                    GST_WRITE_DOUBLE_LE(sample, value * frame_gain);
            }
        }
    } else {
        const guint32 sign = (guint32) 1 << (GST_AUDIO_INFO_DEPTH(info) - 1);
        const gint64 min_sample = -(gint64) sign;
        const gint64 max_sample = (gint64) (sign - 1);
        for (gsize frame = 0; frame < frames; frame++) {
            const gdouble frame_gain = next_gain_frame(gain);
            guint8 *frame_ptr = map.data + frame * (gsize) bpf;
            for (guint ch = 0; ch < channels; ch++) {
                guint8 *sample = frame_ptr + (gsize) ch * width;
                const guint32 bits = read_integer_pcm(sample, width, big_endian);
                const gint64 value = unsigned_pcm ? (gint64) (bits & (sign | (sign - 1))) - (gint64) sign
                    : (gint64) (bits & (sign - 1)) - (gint64) (bits & sign);
                const gint64 scaled = CLAMP((gint64) round((gdouble) value * frame_gain), min_sample, max_sample);
                write_integer_pcm(sample, width, (guint32) (scaled + (unsigned_pcm ? (gint64) sign : 0)), big_endian);
            }
        }
    }
    gst_buffer_unmap(buffer, &map);
    return TRUE;
}

static GstPadProbeReturn
pcm_gain_probe(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    PcmGain *gain = data;
    const GstPadProbeType type = GST_PAD_PROBE_INFO_TYPE(probe);
    (void) pad;

    if (type & GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM) {
        GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
        if (GST_EVENT_TYPE(event) != GST_EVENT_CAPS)
            return GST_PAD_PROBE_OK;

        GstCaps *caps;
        gst_event_parse_caps(event, &caps);
        gain->verified = FALSE;
        g_mutex_lock(&gain->lock);
        gst_clear_caps(&gain->verified_hardware);
        g_mutex_unlock(&gain->lock);
        if (gst_audio_info_from_caps(&gain->info, caps) &&
            GST_AUDIO_INFO_LAYOUT(&gain->info) == GST_AUDIO_LAYOUT_INTERLEAVED)
            return GST_PAD_PROBE_OK;
    } else if (!gain->failed && GST_AUDIO_INFO_IS_VALID(&gain->info)) {
        if (gain->verify_alsa && !gain->verified) {
            GError *error = NULL;
            gchar *summary = NULL;
            if (!still_output_verify_alsa_pcm(gain->element, &gain->info, &summary, &error)) {
                GST_ELEMENT_ERROR(gain->element, RESOURCE, SETTINGS, ("%s", error->message), (NULL));
                g_clear_error(&error);
                gain->failed = TRUE;
                return GST_PAD_PROBE_DROP;
            }
            GST_INFO_OBJECT(gain->element, "%s", summary);
            g_free(summary);
            gain->verified = TRUE;
            g_mutex_lock(&gain->lock);
            gain->verified_hardware = gst_audio_info_to_caps(&gain->info);
            g_mutex_unlock(&gain->lock);
        }
        g_mutex_lock(&gain->lock);
        const gdouble target = gain->volume;
        g_mutex_unlock(&gain->lock);
        if (target != gain->ramp_target) {
            const gint rate = GST_AUDIO_INFO_RATE(&gain->info);
            gain->ramp_start = gain->current_volume;
            gain->ramp_target = target;
            gain->ramp_pos = 0;
            gain->ramp_total = rate > 0 ? (guint) CLAMP((gint64) rate * 15 / 1000, 64, 4096) : 64u;
            gain->ramping = TRUE;
        }
        /* The unity path leaves both the bytes and the buffer untouched. */
        if (target == 1.0 && !gain->ramping && gain->current_volume == 1.0)
            return GST_PAD_PROBE_OK;

        if (type & GST_PAD_PROBE_TYPE_BUFFER) {
            GstBuffer *buffer = gst_buffer_make_writable(GST_PAD_PROBE_INFO_BUFFER(probe));
            GST_PAD_PROBE_INFO_DATA(probe) = buffer;
            if (buffer && attenuate_pcm(buffer, &gain->info, gain))
                return GST_PAD_PROBE_OK;
        } else {
            GstBufferList *list = gst_buffer_list_make_writable(GST_PAD_PROBE_INFO_BUFFER_LIST(probe));
            GST_PAD_PROBE_INFO_DATA(probe) = list;
            if (list) {
                const guint length = gst_buffer_list_length(list);
                guint i = 0;
                for (; i < length; i++) {
                    GstBuffer *buffer = gst_buffer_list_get_writable(list, i);
                    if (!buffer || !attenuate_pcm(buffer, &gain->info, gain))
                        break;
                }
                if (i == length)
                    return GST_PAD_PROBE_OK;
            }
        }
    }

    if (!gain->failed) {
        GST_ELEMENT_ERROR(gain->element, STREAM, FAILED,
                          ("Cannot safely apply the playback level to the negotiated PCM"), (NULL));
        gain->failed = TRUE;
    }
    return GST_PAD_PROBE_DROP;
}

static PcmGain *
install_pcm_gain(GstElement *sink, gdouble volume, gboolean verify_alsa)
{
    PcmGain *gain = g_new0(PcmGain, 1);
    g_mutex_init(&gain->lock);
    gain->element = sink;
    gain->volume = volume;
    gain->current_volume = volume;
    gain->ramp_start = volume;
    gain->ramp_target = volume;
    gain->ramping = FALSE;
    gain->verify_alsa = verify_alsa;
    gst_audio_info_init(&gain->info);
    GstPad *pad = gst_element_get_static_pad(sink, "sink");
    gst_pad_add_probe(pad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM |
                      GST_PAD_PROBE_TYPE_BUFFER | GST_PAD_PROBE_TYPE_BUFFER_LIST,
                      pcm_gain_probe, gain, pcm_gain_free);
    gst_object_unref(pad);
    return gain;
}

static GstElement *
create_audio_bin(Playback *playback, const gchar *output_id, gdouble volume, gboolean file_sequence,
                 const StillPcmPlan *plan, GError **error)
{
    GstElement *native = playback->test_audio_sink
        ? gst_element_factory_make(playback->test_capture ? "filesink" : "fakesink", "still-test-output")
        : still_output_create(output_id, error);
    if (!native) {
        if (!*error)
            g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_NOT_FOUND,
                                "The requested audio output could not be created");
        return NULL;
    }

    playback->exact_sink_gain = !playback->test_audio_sink && still_output_sink_has_volume(native);
    const gboolean exact = playback->exact_pcm;
    const gboolean precision_sink = g_str_equal(playback->output_mode, "wasapi-exclusive") &&
        still_output_has_precision_policy(native);
    if (precision_sink) {
        gchar *accepted_policy = NULL;
        g_object_set(native, "still-precision-policy", playback->precision_policy, NULL);
        g_object_get(native, "still-precision-policy", &accepted_policy, NULL);
        const gboolean accepted = g_strcmp0(accepted_policy, playback->precision_policy) == 0;
        g_free(accepted_policy);
        if (!accepted) {
            g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                                "WASAPI did not accept the requested precision policy");
            gst_object_unref(native);
            return NULL;
        }
    }
    if (exact && !playback->test_audio_sink) {
        if (!GST_IS_AUDIO_BASE_SINK(native)) {
            g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                                "The exact WASAPI output is not a clocked PCM sink");
            gst_object_unref(native);
            return NULL;
        }
        gst_audio_base_sink_set_slave_method(GST_AUDIO_BASE_SINK(native), GST_AUDIO_BASE_SINK_SLAVE_NONE);
        /* GstAudioBaseSink floors time twice at ring offset zero. A duration
         * rounded down to nanoseconds otherwise loses the first source frame. */
        g_object_set(native, "ts-offset", (gint64) 1, NULL);
    }
    if (playback->exact_sink_gain)
        g_object_set(native, "volume", volume, NULL);

    GstElement *bin = gst_bin_new("still-audio");
    gst_object_ref_sink(bin);
    g_object_set(bin, "message-forward", TRUE, NULL);
    GstElement *convert = gst_element_factory_make("audioconvert", "still-monitor-format");
    GstElement *capsfilter = gst_element_factory_make("capsfilter", "still-monitor-caps");
    GstElement *tee = gst_element_factory_make("tee", "still-pcm-tee");
    GstElement *audio_queue = gst_element_factory_make("queue", "still-audio-queue");
    GstElement *dop_guard = still_dop_guard_new();
    GstElement *out_convert = (exact || plan) ? NULL : gst_element_factory_make("audioconvert", "still-output-format");
    GstElement *out_resample = (exact || plan) ? NULL : gst_element_factory_make("audioresample", "still-output-rate");
    GstElement *range_caps = gst_element_factory_make("capsfilter", "still-input-caps");
    GstElement *ab_loop = still_ab_loop_new();
    GstElement *layout_convert = gst_element_factory_make("audioconvert", "still-input-layout");
    GstElement *monitor_volume = gst_element_factory_make("volume", "still-monitor-volume");
    GstElement *monitor_split = gst_element_factory_make("audiobuffersplit", "still-monitor-split");
    GstElement *pcm_queue = gst_element_factory_make("queue", "still-pcm-queue");
    GstElement *appsink = gst_element_factory_make("appsink", "still-pcm-reader");
    GstElement *elements[] = { native, convert, capsfilter, tee, audio_queue, pcm_queue, appsink,
                               range_caps, ab_loop, layout_convert, monitor_volume, dop_guard, out_convert, out_resample };
    const guint element_count = G_N_ELEMENTS(elements) - ((exact || plan) ? 2 : 0);
    gboolean complete = TRUE;

    for (guint i = 0; i < element_count; i++) {
        if (!elements[i]) {
            complete = FALSE;
        } else if (!gst_bin_add(GST_BIN(bin), elements[i])) {
            gst_object_unref(elements[i]);
            complete = FALSE;
        }
    }
    if (monitor_split) {
        if (!gst_bin_add(GST_BIN(bin), monitor_split)) {
            gst_object_unref(monitor_split);
            monitor_split = NULL;
        } else {
            gst_util_set_object_arg(G_OBJECT(monitor_split), "output-buffer-duration", "1/20");
        }
    }
    if (!complete) {
        g_set_error_literal(error, GST_CORE_ERROR, GST_CORE_ERROR_MISSING_PLUGIN,
                            "The installed GStreamer runtime is missing an audio pipeline element");
        gst_object_unref(bin);
        return NULL;
    }

    GstCaps *caps = gst_caps_new_simple("audio/x-raw", "format", G_TYPE_STRING, "F32LE",
                                      "layout", G_TYPE_STRING, "interleaved", NULL);
    g_object_set(capsfilter, "caps", caps, NULL);
    gst_caps_unref(caps);
    caps = gst_caps_new_simple("audio/x-raw", "layout", G_TYPE_STRING, "interleaved", NULL);
    g_object_set(range_caps, "caps", caps, NULL);
    gst_caps_unref(caps);
    gst_util_set_object_arg(G_OBJECT(layout_convert), "dithering", "none");
    gst_util_set_object_arg(G_OBJECT(layout_convert), "noise-shaping", "none");
    g_object_set(monitor_volume, "volume", volume, NULL);
    /* A short-file sequence can cross segment boundaries while decoding
     * ahead. Independently bound the number of queued buffers in that case. */
    g_object_set(audio_queue, "max-size-buffers", file_sequence ? 64u : 0u, "max-size-bytes", 0u,
                 "max-size-time", (guint64) (400 * GST_MSECOND), NULL);
    if (out_resample)
        g_object_set(out_resample, "quality", 10, NULL);
    /* The monitor must absorb the full clocked output queue + hardware sink
     * ring buffer without starving appsink. Keep generous headroom and leak
     * upstream (future buffers) so the current-time head buffer is never
     * discarded into a ~1s resonant sleep cycle. */
    g_object_set(pcm_queue, "max-size-buffers", (guint) MAX_MONITOR_QUEUE,
                 "max-size-bytes", 32u * 1024u * 1024u, "max-size-time",
                 (guint64) (4 * GST_SECOND), NULL);
    gst_util_set_object_arg(G_OBJECT(pcm_queue), "leaky", "upstream");
    g_object_set(appsink, "sync", TRUE, "async", TRUE, "max-buffers", 4u,
                 "drop", TRUE, "wait-on-eos", FALSE, "enable-last-sample", FALSE, NULL);
    if (playback->test_audio_sink)
        g_object_set(native, "sync", TRUE, "async", TRUE, "enable-last-sample", FALSE, NULL);
    if (playback->test_capture)
        g_object_set(native, "location", playback->test_capture, NULL);

    GstElement *processing_element = NULL;
    if (plan) {
        playback->processing = still_pcm_processing_new(plan, output_id,
            g_str_equal(playback->precision_policy, "preserve"), 0, native,
            playback->test_audio_sink ? NULL : still_output_endpoint_pcm, error);
        if (!playback->processing) {
            gst_object_unref(bin);
            return NULL;
        }
        playback->loudness = plan->loudness;
        processing_element = still_pcm_processing_element(playback->processing);
        if (!gst_bin_add(GST_BIN(bin), processing_element)) {
            g_set_error_literal(error, GST_CORE_ERROR, GST_CORE_ERROR_NEGOTIATION, "Could not attach the PCM processing branch.");
            gst_object_unref(bin);
            return NULL;
        }
    }
    const gboolean monitor_linked = monitor_split
        ? gst_element_link_many(tee, pcm_queue, convert, capsfilter, monitor_volume, monitor_split, appsink, NULL)
        : gst_element_link_many(tee, pcm_queue, convert, capsfilter, monitor_volume, appsink, NULL);
    const gboolean linked = gst_element_link_many(dop_guard, layout_convert, range_caps, ab_loop, tee, NULL) &&
        monitor_linked &&
        (plan ? gst_element_link_many(tee, audio_queue, processing_element, native, NULL)
              : exact ? gst_element_link_many(tee, audio_queue, native, NULL)
                      : gst_element_link_many(tee, audio_queue, out_convert, out_resample, native, NULL));
    if (!linked) {
        g_set_error_literal(error, GST_CORE_ERROR, GST_CORE_ERROR_NEGOTIATION,
                            "The audio output and PCM analysis branches could not be linked");
        gst_object_unref(bin);
        return NULL;
    }

    GstPad *sink_pad = gst_element_get_static_pad(dop_guard, "sink");
    GstPad *ghost = gst_ghost_pad_new("sink", sink_pad);
    gst_object_unref(sink_pad);
    if (!ghost || !gst_element_add_pad(bin, ghost)) {
        g_clear_pointer(&ghost, gst_object_unref);
        g_set_error_literal(error, GST_CORE_ERROR, GST_CORE_ERROR_PAD,
                            "The audio output bin could not expose its input pad");
        gst_object_unref(bin);
        return NULL;
    }

    RangeGuard *guard = g_new0(RangeGuard, 1);
    g_mutex_init(&guard->lock);
    gst_audio_info_init(&guard->info);
    gst_segment_init(&guard->segment, GST_FORMAT_UNDEFINED);
    guard->element = range_caps;
    guard->exact_pcm = exact;
    guard->precision_layout = precision_sink || playback->test_exclusive_sink;
    guard->precision_sink = precision_sink && !plan ? native : NULL;
    guard->allow_widening = exact && !plan && !playback->exact_sink_gain && !playback->test_audio_sink;
    if (exact)
        guard->output_pad = gst_element_get_static_pad(native, "sink");
    guard->stop_ns = -1;
    GstPad *pcm_source = gst_element_get_static_pad(guard->element, "src");
    gst_pad_add_probe(pcm_source, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM |
                     GST_PAD_PROBE_TYPE_BUFFER | GST_PAD_PROBE_TYPE_BUFFER_LIST,
                     range_enforce, guard, range_guard_free);
    gst_object_unref(pcm_source);
    playback->decoded_pad = gst_element_get_static_pad(layout_convert, "sink");
    if (exact)
        gst_pad_add_probe(playback->decoded_pad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM, pin_exact_pcm, guard, NULL);

    GstAppSinkCallbacks callbacks = { 0 };
    callbacks.new_sample = pcm_enqueue;
    gst_app_sink_set_callbacks(GST_APP_SINK(appsink), &callbacks, playback->feed, NULL);
    GstPad *pcm_sink = gst_element_get_static_pad(appsink, "sink");
    gst_pad_add_probe(pcm_sink, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM | GST_PAD_PROBE_TYPE_EVENT_FLUSH,
                     pcm_observe_events, playback->feed, NULL);
    gst_object_unref(pcm_sink);
    playback->guard = guard;
    playback->ab_loop = gst_object_ref(ab_loop);
    playback->native_sink = gst_object_ref(native);
    playback->pcm_sink = appsink;
    if (!playback->exact_sink_gain && !plan)
        playback->gain = install_pcm_gain(native, volume, exact && !playback->test_audio_sink);
    playback->monitor_volume = monitor_volume;
    return bin;
}

static const gchar *
media_error_code(gint64 start_ns, gint64 stop_ns)
{
    return start_ns > 0 || stop_ns >= 0
        ? "STILL_CUE_PLAYBACK_REVALIDATION_REQUIRED" : "STILL_MEDIA_IDENTITY_CHANGED";
}

static void
playback_invalidate(Playback *playback)
{
    playback->epoch++;
    pcm_enable(playback->feed, FALSE);
}

static gboolean
holds_output(const Playback *playback)
{
#ifdef G_OS_WIN32
    if (playback->dsd)
        return TRUE;
#endif
    return playback->pipeline != NULL || playback->teardown_failed;
}

static void update_position(Playback *playback);

static gboolean
playback_release(Playback *playback)
{
#ifdef G_OS_WIN32
    if (playback->dsd) {
        StillDsdError error = {0};
        const gboolean stopped = still_dsd_win_stop(playback->dsd, &error) != 0;
        StillDsdState released = {0};
        still_dsd_win_state(playback->dsd, &released, &error);
        playback->dsd_state = released;
        playback->position_ns = (gint64) released.position_ns;
        if (!stopped || !released.released) {
            playback->teardown_failed = TRUE;
            return FALSE;
        }
        g_clear_pointer(&playback->dsd, still_dsd_win_free);
        playback->playing = FALSE;
    }
#endif
    if (!playback->pipeline)
        return !playback->teardown_failed;

    /* Once NULL, the sink clock and logical A-B position are unavailable. */
    if (!playback->teardown_failed)
        update_position(playback);
    still_ab_loop_prepare_stop(playback->ab_loop);
    GstState current = GST_STATE_VOID_PENDING;
    GstState pending = GST_STATE_VOID_PENDING;
    const GstStateChangeReturn stopped = gst_element_set_state(playback->pipeline, GST_STATE_NULL);
    const GstStateChangeReturn verified = gst_element_get_state(playback->pipeline, &current, &pending, 0);
    const gboolean pipeline_closed = stopped == GST_STATE_CHANGE_SUCCESS && verified == GST_STATE_CHANGE_SUCCESS &&
        current == GST_STATE_NULL && pending == GST_STATE_VOID_PENDING;
    const gboolean sink_closed = !playback->native_sink ||
        (gst_element_get_state(playback->native_sink, &current, &pending, 0) == GST_STATE_CHANGE_SUCCESS &&
         current == GST_STATE_NULL && pending == GST_STATE_VOID_PENDING);
    /* The private sink retains counters after NULL, when the last callback
     * has finished. Never replace them with a failed open's preroll. */
    if (playback->health_live) {
        g_clear_pointer(&playback->final_health, gst_structure_free);
        playback->final_health = still_output_health(playback->native_sink);
        playback->health_token = playback->token;
        playback->health_live = FALSE;
    }
    playback->teardown_failed = !pipeline_closed || !sink_closed;
    if (playback->teardown_failed)
        return FALSE;

    playback->playing = FALSE;
    playback->native_eos = FALSE;
    playback->pcm_eos = FALSE;
    playback->plan.count = 0;
    playback->next_range = 0;
    playback->file_sequence = NULL;
    playback->file_timeline = NULL;
    playback->current_file = 0;
    g_clear_pointer(&playback->output_id, g_free);
    playback->seek_seqnum = GST_SEQNUM_INVALID;
    playback->guard = NULL;
    playback->gain = NULL;
    playback->monitor_volume = NULL;
    playback->exact_pcm = FALSE;
    playback->exact_sink_gain = FALSE;
    playback->gain_preroll_stale = FALSE;
    playback->pcm_sink = NULL;
    playback->output_mode = NULL;
    playback->submission_fence_qpc = 0;
    playback->ab_last_command_seq = 0;
    g_clear_pointer(&playback->ab_loop, gst_object_unref);
    g_clear_pointer(&playback->processing, still_pcm_processing_free);
    g_clear_pointer(&playback->bus, gst_object_unref);
    g_clear_pointer(&playback->decoded_pad, gst_object_unref);
    g_clear_pointer(&playback->native_sink, gst_object_unref);
    g_clear_pointer(&playback->pipeline, gst_object_unref);
    g_clear_error(&playback->pipeline_error);
    playback->pipeline_error_code = NULL;
    return TRUE;
}

static gboolean
should_interrupt(Playback *playback)
{
    return interrupted || g_atomic_int_get(&playback->input->failed) || g_atomic_int_get(&playback->wire->failed) ||
        (g_atomic_int_get(&playback->input->eof) && g_async_queue_length(playback->input->lines) <= 0);
}

static void
consume_sink_eos(Playback *playback, GstMessage *message)
{
    if (!gst_message_has_name(message, "GstBinForwarded"))
        return;

    const GstStructure *structure = gst_message_get_structure(message);
    const GValue *payload = gst_structure_get_value(structure, "message");
    GstMessage *forwarded = payload && G_VALUE_HOLDS(payload, GST_TYPE_MESSAGE)
        ? g_value_get_boxed(payload) : NULL;
    if (!forwarded || GST_MESSAGE_TYPE(forwarded) != GST_MESSAGE_EOS)
        return;

    /* A flush seek may leave an old EOS inside the bus or bin. Use each
     * clocked sink's message because the bin can aggregate mixed sequences. */
    if (playback->seek_seqnum != GST_SEQNUM_INVALID &&
        gst_util_seqnum_compare(gst_message_get_seqnum(forwarded), playback->seek_seqnum) < 0)
        return;
    if (GST_MESSAGE_SRC(forwarded) == GST_OBJECT(playback->native_sink))
        playback->native_eos = TRUE;
    else if (GST_MESSAGE_SRC(forwarded) == GST_OBJECT(playback->pcm_sink))
        playback->pcm_eos = TRUE;
}

static void
consume_bus(Playback *playback)
{
    if (!playback->bus)
        return;

    for (guint count = 0; count < 256; count++) {
        GstMessage *message = gst_bus_pop(playback->bus);
        if (!message)
            break;

        switch (GST_MESSAGE_TYPE(message)) {
            case GST_MESSAGE_ERROR: {
                GError *error = NULL;
                gchar *debug = NULL;
                gst_message_parse_error(message, &error, &debug);
                g_printerr("GStreamer %s: %s%s%s\n", GST_OBJECT_NAME(GST_MESSAGE_SRC(message)),
                           error->message, debug ? "\n" : "", debug ? debug : "");
                if (!playback->pipeline_error) {
                    const gchar *pcm_code = still_pcm_error_code(error);
                    if (pcm_code)
                        playback->pipeline_error_code = pcm_code;
                    else if (error->domain == STILL_DOP_GUARD_ERROR)
                        playback->pipeline_error_code = error->code == STILL_DOP_GUARD_MALFORMED
                            ? "DSD_DOP_MALFORMED" : "EXCLUSIVE_DSD_UNSUPPORTED";
                    else if (GST_IS_APP_SRC(GST_MESSAGE_SRC(message)) &&
                        g_error_matches(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_READ))
                        playback->pipeline_error_code = media_error_code(playback->start_ns, playback->stop_ns);
                    else if (playback->exact_pcm &&
                             (GST_MESSAGE_SRC(message) == GST_OBJECT(playback->pipeline) ||
                              (playback->guard && GST_MESSAGE_SRC(message) == GST_OBJECT(playback->guard->element))) &&
                             g_error_matches(error, GST_STREAM_ERROR, GST_STREAM_ERROR_WRONG_TYPE))
                        playback->pipeline_error_code = "EXCLUSIVE_DSD_UNSUPPORTED";
                    else if (playback->exact_pcm &&
                             g_error_matches(error, GST_CORE_ERROR, GST_CORE_ERROR_MISSING_PLUGIN) &&
                             debug && strstr(debug, "Missing decoder:")) {
                        playback->pipeline_error_code = "EXCLUSIVE_FORMAT_UNSUPPORTED";
                        g_clear_error(&error);
                        error = g_error_new_literal(GST_STREAM_ERROR, GST_STREAM_ERROR_FORMAT,
                            "No available decoder can supply a supported native PCM format for exclusive playback.");
                    } else if (playback->exact_pcm &&
                             (g_error_matches(error, GST_CORE_ERROR, GST_CORE_ERROR_NEGOTIATION) ||
                              g_error_matches(error, GST_STREAM_ERROR, GST_STREAM_ERROR_FORMAT) ||
                              (debug && strstr(debug, "not-negotiated")))) {
                        playback->pipeline_error_code = "EXCLUSIVE_FORMAT_UNSUPPORTED";
                        g_prefix_error(&error, "The exclusive output could not preserve this decoded PCM format. ");
                    }
                    playback->pipeline_error = g_steal_pointer(&error);
                }
                g_clear_error(&error);
                g_free(debug);
                break;
            }
            case GST_MESSAGE_ELEMENT:
                consume_sink_eos(playback, message);
                break;
            case GST_MESSAGE_LATENCY:
                gst_bin_recalculate_latency(GST_BIN(playback->pipeline));
                break;
            default:
                break;
        }
        gst_message_unref(message);
    }
}

static gboolean
wait_state(Playback *playback, GstState target, gint64 deadline)
{
    do {
        GstState current = GST_STATE_VOID_PENDING;
        GstState pending = GST_STATE_VOID_PENDING;
        const GstStateChangeReturn state = gst_element_get_state(playback->pipeline, &current, &pending,
                                                                  20 * GST_MSECOND);
        consume_bus(playback);
        if (state == GST_STATE_CHANGE_FAILURE || playback->pipeline_error || should_interrupt(playback))
            return FALSE;
        if (state == GST_STATE_CHANGE_SUCCESS && current == target && pending == GST_STATE_VOID_PENDING)
            return TRUE;
        if (state == GST_STATE_CHANGE_NO_PREROLL)
            return FALSE;
    } while (g_get_monotonic_time() < deadline);
    return FALSE;
}

static gboolean
set_state(Playback *playback, GstState target, gint64 deadline)
{
    gboolean reached = FALSE;
    if (gst_element_set_state(playback->pipeline, target) == GST_STATE_CHANGE_FAILURE) {
        consume_bus(playback);
    } else {
        reached = wait_state(playback, target, deadline);
    }
    return reached;
}

static gboolean
seek_paused(Playback *playback, gint64 position_ns, gint64 deadline)
{
    range_guard_set(playback->guard, position_ns, playback->run_stop_ns,
                    playback->next_range < playback->plan.count);
    playback->native_eos = FALSE;
    playback->pcm_eos = FALSE;

    /* Seek upstream once, before the split. Sending to the whole bin makes
     * both sinks forward the same flush seek to the decoder. A regular
     * bounded seek posts pipeline EOS after the clocked sinks drain. */
    GstPad *upstream = gst_element_get_static_pad(playback->guard->element, "src");
    GstEvent *seek = gst_event_new_seek(1.0, GST_FORMAT_TIME,
                                       GST_SEEK_FLAG_FLUSH | GST_SEEK_FLAG_ACCURATE,
                                       GST_SEEK_TYPE_SET, position_ns,
                                       playback->run_stop_ns >= 0 ? GST_SEEK_TYPE_SET : GST_SEEK_TYPE_NONE,
                                       playback->run_stop_ns);
    playback->seek_seqnum = gst_event_get_seqnum(seek);
    const gboolean accepted = gst_pad_send_event(upstream, seek);
    gst_object_unref(upstream);
    if (!accepted) {
        consume_bus(playback);
        return FALSE;
    }
    if (!wait_state(playback, GST_STATE_PAUSED, deadline))
        return FALSE;
    playback->gain_preroll_stale = FALSE;
    playback->position_ns = position_ns;
    /* The flush invalidates the plugin's old snapshot. Also exclude a
     * racing packet from before the new segment completed preroll. */
    playback->submission_fence_qpc = submission_qpc_now();
    return TRUE;
}

static void
file_timeline_free(gpointer data)
{
    FileTimeline *timeline = data;
    g_mutex_clear(&timeline->lock);
    g_free(timeline);
}

static GstPadProbeReturn
observe_file_timeline(GstPad *pad, GstPadProbeInfo *probe, gpointer data)
{
    FileTimeline *timeline = data;
    const GstPadProbeType type = GST_PAD_PROBE_INFO_TYPE(probe);
    (void) pad;
    g_mutex_lock(&timeline->lock);
    if (type & GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM) {
        GstEvent *event = GST_PAD_PROBE_INFO_EVENT(probe);
        guint group;
        if (GST_EVENT_TYPE(event) == GST_EVENT_STREAM_START && gst_event_parse_group_id(event, &group) &&
            (!timeline->count || group != timeline->group) && timeline->count < G_MAXUINT) {
            timeline->group = group;
            timeline->boundary[timeline->count % FILE_CLOCK_SLOTS] = GST_CLOCK_TIME_NONE;
            timeline->count++;
            gst_segment_init(&timeline->segment, GST_FORMAT_UNDEFINED);
        } else if (GST_EVENT_TYPE(event) == GST_EVENT_SEGMENT) {
            const GstSegment *segment;
            gst_event_parse_segment(event, &segment);
            gst_segment_copy_into(segment, &timeline->segment);
        }
    } else if (timeline->count && timeline->segment.format == GST_FORMAT_TIME &&
               !GST_CLOCK_TIME_IS_VALID(timeline->boundary[(timeline->count - 1) % FILE_CLOCK_SLOTS])) {
        GstBuffer *buffer = NULL;
        if (type & GST_PAD_PROBE_TYPE_BUFFER) {
            buffer = GST_PAD_PROBE_INFO_BUFFER(probe);
        } else {
            GstBufferList *list = GST_PAD_PROBE_INFO_BUFFER_LIST(probe);
            if (gst_buffer_list_length(list))
                buffer = gst_buffer_list_get(list, 0);
        }
        if (buffer && GST_BUFFER_PTS_IS_VALID(buffer))
            timeline->boundary[(timeline->count - 1) % FILE_CLOCK_SLOTS] = gst_segment_to_running_time(
                &timeline->segment, GST_FORMAT_TIME, GST_BUFFER_PTS(buffer));
    }
    g_mutex_unlock(&timeline->lock);
    return GST_PAD_PROBE_OK;
}

static FileTimeline *
watch_file_timeline(GstElement *sink)
{
    GstPad *pad = gst_element_get_static_pad(sink, "sink");
    if (!pad)
        return NULL;
    FileTimeline *timeline = g_new0(FileTimeline, 1);
    g_mutex_init(&timeline->lock);
    gst_segment_init(&timeline->segment, GST_FORMAT_UNDEFINED);
    for (guint i = 0; i < G_N_ELEMENTS(timeline->boundary); i++)
        timeline->boundary[i] = GST_CLOCK_TIME_NONE;
    gst_pad_add_probe(pad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM | GST_PAD_PROBE_TYPE_BUFFER |
                     GST_PAD_PROBE_TYPE_BUFFER_LIST, observe_file_timeline, timeline, file_timeline_free);
    gst_object_unref(pad);
    return timeline;
}

static GstClockTime
file_boundary(FileTimeline *timeline, guint index)
{
    if (!timeline)
        return GST_CLOCK_TIME_NONE;
    g_mutex_lock(&timeline->lock);
    const GstClockTime time = index < timeline->count && timeline->count - index <= FILE_CLOCK_SLOTS
        ? timeline->boundary[index % FILE_CLOCK_SLOTS] : GST_CLOCK_TIME_NONE;
    g_mutex_unlock(&timeline->lock);
    return time;
}

static void append_pcm_processing(GString *json, Playback *playback);
static void append_ab_loop(GString *json, Playback *playback);

static void
send_transition(Playback *playback, gint64 previous_token, gint64 position_ns)
{
    playback->epoch++;
    playback->submission_fence_qpc = submission_qpc_now();
    pcm_enable(playback->feed, playback->playing);
    GString *event = g_string_sized_new(384);
    g_string_append_printf(event,
        "{\"event\":\"transition\",\"previousToken\":%" G_GINT64_FORMAT ",\"token\":%" G_GINT64_FORMAT
        ",\"epoch\":%" G_GUINT64_FORMAT ",\"positionNs\":%" G_GINT64_FORMAT
        ",\"durationNs\":%" G_GINT64_FORMAT,
        previous_token, playback->token, playback->epoch, position_ns, playback->duration_ns);
    if (playback->processing)
        append_pcm_processing(event, playback);
    if (playback->ab_loop)
        append_ab_loop(event, playback);
    g_string_append(event, "}\n");
    wire_control(playback->wire, g_string_free(event, FALSE));
}

static GstClockTime
playback_running_time(Playback *playback)
{
    GstClockTime elapsed = gst_element_get_start_time(playback->pipeline);
    if (playback->playing) {
        GstClock *clock = gst_element_get_clock(playback->pipeline);
        if (!clock)
            return GST_CLOCK_TIME_NONE;
        const GstClockTime now = gst_clock_get_time(clock);
        const GstClockTime base = gst_element_get_base_time(playback->pipeline);
        gst_object_unref(clock);
        if (!GST_CLOCK_TIME_IS_VALID(now) || !GST_CLOCK_TIME_IS_VALID(base))
            return GST_CLOCK_TIME_NONE;
        elapsed = now > base ? now - base : 0;
    }
    const GstClockTime latency = GST_IS_BASE_SINK(playback->native_sink)
        ? gst_base_sink_get_latency(GST_BASE_SINK(playback->native_sink)) : 0;
    if (GST_CLOCK_TIME_IS_VALID(elapsed) && GST_CLOCK_TIME_IS_VALID(latency))
        elapsed = elapsed > latency ? elapsed - latency : 0;
    return elapsed;
}

static void
update_file_position(Playback *playback, gboolean drained)
{
    const GstClockTime running = playback_running_time(playback);
    if (!drained && !GST_CLOCK_TIME_IS_VALID(running))
        return;
    GstClockTime boundary;
    while (GST_CLOCK_TIME_IS_VALID(boundary = file_boundary(playback->file_timeline, playback->current_file + 1)) &&
           (drained || running >= boundary)) {
        StillMediaEntry next;
        gint64 duration_ns;
        if (!still_media_sequence_entry(playback->file_sequence, playback->current_file + 1, &next, &duration_ns))
            break;
        const gint64 previous_token = playback->token;
        playback->current_file++;
        playback->token = next.token;
        playback->duration_ns = duration_ns;
        playback->position_ns = 0;
        send_transition(playback, previous_token, 0);
    }
    boundary = file_boundary(playback->file_timeline, playback->current_file);
    if (drained && playback->duration_ns >= 0) {
        playback->position_ns = playback->duration_ns;
    } else if (GST_CLOCK_TIME_IS_VALID(running) && GST_CLOCK_TIME_IS_VALID(boundary) && running >= boundary &&
               running - boundary <= (GstClockTime) MAX_WIRE_INTEGER) {
        const gint64 position = (gint64) (running - boundary);
        playback->position_ns = playback->duration_ns >= 0 ? MIN(position, playback->duration_ns) : position;
    }
}

static void
update_playing_position(Playback *playback)
{
    if (!playback->pipeline || playback->pipeline_error)
        return;

    gint64 pos = -1;
    const gboolean continuing = playback->plan.count > 0;
    GstElement *clocked = continuing ? playback->native_sink : playback->pipeline;
    if (gst_element_query_position(clocked, GST_FORMAT_TIME, &pos) &&
        pos >= 0 && pos <= MAX_WIRE_INTEGER) {
        gint64 logical_ns = pos;
        if (playback->ab_loop && still_ab_loop_position_ns(playback->ab_loop, pos, &logical_ns))
            pos = logical_ns;
        pos = MAX(playback->start_ns, pos);
        if (playback->run_stop_ns >= 0)
            pos = MIN(playback->run_stop_ns, pos);
        playback->position_ns = pos;
    } else if (playback->ab_loop) {
        gint64 logical_ns = -1;
        if (still_ab_loop_position_ns(playback->ab_loop, -1, &logical_ns) && logical_ns >= 0) {
            logical_ns = MAX(playback->start_ns, logical_ns);
            if (playback->run_stop_ns >= 0)
                logical_ns = MIN(playback->run_stop_ns, logical_ns);
            playback->position_ns = logical_ns;
        }
    }
}

static void
update_position(Playback *playback)
{
    if (playback->file_sequence && !playback->pipeline_error) {
        update_file_position(playback, FALSE);
        return;
    }
    if (playback->pipeline && !playback->pipeline_error) {
        gint64 duration_ns = -1;
        if (gst_element_query_duration(playback->pipeline, GST_FORMAT_TIME, &duration_ns) &&
            duration_ns >= 0 && duration_ns <= MAX_WIRE_INTEGER)
            playback->duration_ns = duration_ns;
    }
    update_playing_position(playback);
}

static void
advance_cue_ranges(Playback *playback)
{
    while (playback->next_range < playback->plan.count) {
        const CueRange *next = &playback->plan.ranges[playback->next_range];
        if (playback->position_ns < next->start_ns)
            break;

        const gint64 previous_token = playback->token;
        playback->next_range++;
        playback->token = next->token;
        playback->start_ns = next->start_ns;
        playback->stop_ns = next->stop_ns;
        send_transition(playback, previous_token, next->start_ns);
    }
}

static void
update_continuation(Playback *playback)
{
    if (playback->file_sequence && !playback->pipeline_error) {
        update_file_position(playback, FALSE);
    } else if (playback->pipeline && !playback->pipeline_error && playback->next_range < playback->plan.count) {
        update_playing_position(playback);
        advance_cue_ranges(playback);
    }
}

static gboolean
enable_audio_flags(GstElement *playbin)
{
    GParamSpec *flags = g_object_class_find_property(G_OBJECT_GET_CLASS(playbin), "flags");
    if (!flags || !G_IS_PARAM_SPEC_FLAGS(flags))
        return FALSE;

    GFlagsClass *values = G_PARAM_SPEC_FLAGS(flags)->flags_class;
    const GFlagsValue *audio = g_flags_get_value_by_nick(values, "audio");
    /* The audio bin owns format negotiation and gain. GstPlaySink otherwise
     * adds converters and chooses the stream volume element independently. */
    const GFlagsValue *mode = g_flags_get_value_by_nick(values, "native-audio");
    if (!audio || !mode)
        return FALSE;

    g_object_set(playbin, "flags", audio->value | mode->value, NULL);
    return TRUE;
}

static gboolean
is_fake_sink(GstElement *element)
{
    GstElementFactory *factory = gst_element_get_factory(element);
    return factory && strcmp(gst_plugin_feature_get_name(GST_PLUGIN_FEATURE(factory)), "fakesink") == 0;
}

static gboolean
has_real_output(GstElement *output)
{
    if (is_fake_sink(output))
        return FALSE;
    if (!GST_IS_BIN(output))
        return TRUE;

    GstIterator *children = gst_bin_iterate_recurse(GST_BIN(output));
    GValue child = G_VALUE_INIT;
    gboolean real = TRUE;
    for (;;) {
        switch (gst_iterator_next(children, &child)) {
            case GST_ITERATOR_OK:
                real = !is_fake_sink(g_value_get_object(&child));
                g_value_reset(&child);
                if (real)
                    continue;
                break;
            case GST_ITERATOR_RESYNC:
                gst_iterator_resync(children);
                continue;
            case GST_ITERATOR_ERROR:
                real = FALSE;
                break;
            case GST_ITERATOR_DONE:
                break;
        }
        break;
    }
    if (G_IS_VALUE(&child))
        g_value_unset(&child);
    gst_iterator_free(children);
    return real;
}

static GstCaps *
current_caps(GstPad *pad)
{
    return pad ? gst_pad_get_current_caps(pad) : NULL;
}

static void
append_audio_format(GString *json, const gchar *format, gint rate, gint channels,
                    gint depth, gint width, const gchar *layout, const guint *channel_mask)
{
    gchar *name = json_string(format);
    gchar *packing = json_string(layout);
    g_string_append_printf(json,
        "{\"format\":%s,\"sampleRate\":%d,\"channels\":%d,\"bitsPerSample\":%d,\"containerBits\":",
        name, rate, channels, depth);
    if (width)
        g_string_append_printf(json, "%d", width);
    else
        g_string_append(json, "null");
    g_string_append_printf(json, ",\"layout\":%s", packing);
    if (channel_mask)
        g_string_append_printf(json, ",\"channelMask\":%u", *channel_mask);
    g_string_append_c(json, '}');
    g_free(packing);
    g_free(name);
}

static void
append_audio_info(GString *json, const GstAudioInfo *info)
{
    append_audio_format(json, GST_AUDIO_INFO_NAME(info), GST_AUDIO_INFO_RATE(info),
        GST_AUDIO_INFO_CHANNELS(info), GST_AUDIO_INFO_DEPTH(info), GST_AUDIO_INFO_WIDTH(info),
        GST_AUDIO_INFO_LAYOUT(info) == GST_AUDIO_LAYOUT_INTERLEAVED ? "interleaved" : "non-interleaved", NULL);
}

static gboolean
append_endpoint(GString *json, const GstStructure *endpoint, const guint *channel_mask)
{
    if (!endpoint || !gst_structure_has_name(endpoint, "still-endpoint-pcm"))
        return FALSE;
    const gchar *format = gst_structure_get_string(endpoint, "format");
    const gchar *layout = gst_structure_get_string(endpoint, "layout");
    gint rate, channels, depth, width;
    if (!format || !layout ||
        !gst_structure_get_int(endpoint, "sampleRate", &rate) ||
        !gst_structure_get_int(endpoint, "channels", &channels) ||
        !gst_structure_get_int(endpoint, "bitsPerSample", &depth) ||
        !gst_structure_get_int(endpoint, "containerBits", &width) ||
        rate <= 0 || channels <= 0 || depth <= 0 || width < depth)
        return FALSE;
    append_audio_format(json, format, rate, channels, depth, width, layout, channel_mask);
    return TRUE;
}

static void
append_hardware_info(GString *json, Playback *playback)
{
    GstAudioInfo info;
    GstCaps *alsa = NULL;
    if (playback->gain) {
        g_mutex_lock(&playback->gain->lock);
        if (playback->gain->verified_hardware)
            alsa = gst_caps_ref(playback->gain->verified_hardware);
        g_mutex_unlock(&playback->gain->lock);
    }
    if (alsa && gst_audio_info_from_caps(&info, alsa)) {
        append_audio_info(json, &info);
        gst_caps_unref(alsa);
        return;
    }
    gst_clear_caps(&alsa);

    GstStructure *endpoint = still_output_endpoint_pcm(playback->native_sink);
    if (!append_endpoint(json, endpoint, NULL))
        g_string_append(json, "null");
    g_clear_pointer(&endpoint, gst_structure_free);
}

static void
append_signal_path(GString *json, Playback *playback)
{
    g_string_append(json, ",\"signalPath\":");
    GstAudioInfo source, output;
    GstCaps *input = current_caps(playback->decoded_pad);
    const gboolean have_source = input && gst_audio_info_from_caps(&source, input);
    gst_clear_caps(&input);
    if (!have_source || !playback->native_sink || !playback->output_mode) {
        g_string_append(json, "null");
        return;
    }

    g_string_append_printf(json, "{\"mode\":\"%s\",\"source\":", playback->output_mode);
    append_audio_info(json, &source);
    g_string_append(json, ",\"output\":");
    GstPad *sink = gst_element_get_static_pad(playback->native_sink, "sink");
    GstCaps *caps = current_caps(sink);
    g_clear_pointer(&sink, gst_object_unref);
    if (caps && gst_audio_info_from_caps(&output, caps))
        append_audio_info(json, &output);
    else
        g_string_append(json, "null");
    gst_clear_caps(&caps);
    g_string_append(json, ",\"hardware\":");
    if (playback->exact_pcm && !playback->test_audio_sink)
        append_hardware_info(json, playback);
    else
        g_string_append(json, "null");
    gchar volume[G_ASCII_DTOSTR_BUF_SIZE];
    g_ascii_dtostr(volume, sizeof(volume), playback->volume);
    g_string_append_printf(json, ",\"volume\":%s}", volume);
}

static GstClockTime
cue_running_time(const GstSegment *segment, guint64 stream_ns)
{
    guint64 position, running;
    if (segment->format != GST_FORMAT_TIME || segment->rate != 1.0 || segment->applied_rate != 1.0 ||
        gst_segment_position_from_stream_time_full(segment, GST_FORMAT_TIME, stream_ns, &position) != 1 ||
        gst_segment_to_running_time_full(segment, GST_FORMAT_TIME, position, &running) != 1)
        return GST_CLOCK_TIME_NONE;
    return running;
}

static gboolean
submission_matches_track(Playback *playback, gboolean has_range, guint64 start, guint64 end, gint rate)
{
    GstClockTime lower, upper;
    if (playback->file_sequence) {
        lower = file_boundary(playback->file_timeline, playback->current_file);
        upper = file_boundary(playback->file_timeline, playback->current_file + 1);
        if (!GST_CLOCK_TIME_IS_VALID(upper) && GST_CLOCK_TIME_IS_VALID(lower) && playback->duration_ns > 0 &&
            (guint64) playback->duration_ns < GST_CLOCK_TIME_NONE - lower)
            upper = lower + (guint64) playback->duration_ns;
    } else if (playback->plan.count > 0) {
        GstSegment segment;
        g_mutex_lock(&playback->guard->lock);
        gst_segment_copy_into(&playback->guard->segment, &segment);
        g_mutex_unlock(&playback->guard->lock);
        lower = cue_running_time(&segment, MAX((guint64) playback->start_ns, segment.time));
        if (playback->stop_ns >= 0) {
            upper = cue_running_time(&segment, (guint64) playback->stop_ns);
        } else {
            return has_range && GST_CLOCK_TIME_IS_VALID(lower) &&
                start >= gst_util_uint64_scale_ceil(lower, (guint64) rate, GST_SECOND);
        }
    } else {
        /* This physical stream has no other logical track in its ring. */
        return TRUE;
    }
    /* Do not attribute packets spanning a track boundary. Round inward
     * when comparing nanosecond boundaries with native running-time frames. */
    return has_range && GST_CLOCK_TIME_IS_VALID(lower) && GST_CLOCK_TIME_IS_VALID(upper) &&
        start >= gst_util_uint64_scale_ceil(lower, (guint64) rate, GST_SECOND) &&
        end <= gst_util_uint64_scale(upper, (guint64) rate, GST_SECOND);
}

static gboolean
append_submission(GString *json, Playback *playback, const GstStructure *submission, const GstStructure *endpoint)
{
    if (!submission || !endpoint || !gst_structure_has_name(submission, "still-wasapi-submission"))
        return FALSE;

    const gchar *loss = gst_structure_get_string(endpoint, "precision-loss");
    const gchar *quantization = gst_structure_get_string(submission, "quantization");
    guint64 generation, endpoint_generation, frames, fill, tpdf, qpc, frequency;
    guint64 source_start = 0, source_end = 0;
    guint flags, channel_mask;
    gint rate;
    gdouble gain_first, gain_last;
    gboolean ramp, silent, prefill;
    if (!loss || !quantization ||
        !gst_structure_get_uint64(endpoint, "generation", &endpoint_generation) ||
        !gst_structure_get_uint(endpoint, "channel-mask", &channel_mask) ||
        !gst_structure_get_int(endpoint, "sampleRate", &rate) || rate <= 0 ||
        !gst_structure_get_uint64(submission, "generation", &generation) || !generation || generation != endpoint_generation ||
        !gst_structure_get_uint64(submission, "valid-frames", &frames) || !frames ||
        !gst_structure_get_uint64(submission, "fill-frames", &fill) ||
        !gst_structure_get_uint64(submission, "tpdf-samples", &tpdf) ||
        !gst_structure_get_uint64(submission, "qpc", &qpc) || qpc <= playback->submission_fence_qpc ||
        !gst_structure_get_uint64(submission, "qpc-frequency", &frequency) || !frequency ||
        !gst_structure_get_uint(submission, "release-flags", &flags) ||
        !gst_structure_get_double(submission, "gain-first", &gain_first) || !isfinite(gain_first) ||
        !gst_structure_get_double(submission, "gain-last", &gain_last) || !isfinite(gain_last) ||
        !gst_structure_get_boolean(submission, "gain-ramp", &ramp) ||
        !gst_structure_get_boolean(submission, "silent", &silent) ||
        !gst_structure_get_boolean(submission, "prefill", &prefill))
        return FALSE;

    const gboolean has_range = gst_structure_get_uint64(submission, "source-start-frame", &source_start) &&
        gst_structure_get_uint64(submission, "source-end-frame", &source_end) &&
        source_end > source_start && source_end - source_start == frames;
    if (!submission_matches_track(playback, has_range, source_start, source_end, rate))
        return FALSE;

    GstPad *pad = gst_element_get_static_pad(playback->native_sink, "sink");
    GstCaps *caps = current_caps(pad);
    g_clear_pointer(&pad, gst_object_unref);
    GstAudioInfo output = {0}, decoded = {0};
    const gboolean have_output = caps && gst_audio_info_from_caps(&output, caps);
    gst_clear_caps(&caps);
    if (!have_output || GST_AUDIO_INFO_RATE(&output) != rate)
        return FALSE;
    const StillMediaPcm *pcm = &playback->guard->media_pcm;
    caps = current_caps(playback->decoded_pad);
    const gboolean source_known = caps && gst_audio_info_from_caps(&decoded, caps) &&
        still_media_pcm_matches(pcm, &decoded);
    gst_clear_caps(&caps);

    const gsize saved = json->len;
    g_string_append_printf(json,
        "{\"token\":%" G_GINT64_FORMAT ",\"epoch\":%" G_GUINT64_FORMAT ",\"mode\":\"wasapi-exclusive\","
        "\"precisionPolicy\":\"%s\",\"precisionLoss\":\"%s\",\"hardware\":",
        playback->token, playback->epoch, playback->precision_policy, loss);
    if (!append_endpoint(json, endpoint, &channel_mask)) {
        g_string_truncate(json, saved);
        return FALSE;
    }
    g_string_append(json, ",\"source\":");
    if (source_known) {
        const gchar *source_format = pcm->format == STILL_MEDIA_PCM_FLAC ? "FLAC" :
            pcm->format == STILL_MEDIA_PCM_FLOAT ? "IEEE_FLOAT" : "PCM";
        append_audio_format(json, source_format, (gint) pcm->rate, (gint) pcm->channels,
            (gint) pcm->valid_bits, (gint) pcm->container_bits, "interleaved", NULL);
    } else {
        g_string_append(json, "null");
    }
    g_string_append(json, ",\"output\":");
    const gint depth = source_known && GST_AUDIO_INFO_IS_INTEGER(&output) ? (gint) pcm->valid_bits : GST_AUDIO_INFO_DEPTH(&output);
    append_audio_format(json, GST_AUDIO_INFO_NAME(&output), rate, GST_AUDIO_INFO_CHANNELS(&output),
        depth, GST_AUDIO_INFO_WIDTH(&output), "interleaved", NULL);
    gchar first[G_ASCII_DTOSTR_BUF_SIZE], last[G_ASCII_DTOSTR_BUF_SIZE];
    g_ascii_dtostr(first, sizeof(first), gain_first);
    g_ascii_dtostr(last, sizeof(last), gain_last);
    g_string_append_printf(json,
        ",\"submission\":{\"generation\":\"%" G_GUINT64_FORMAT "\",\"qpc\":\"%" G_GUINT64_FORMAT
        "\",\"qpcFrequency\":\"%" G_GUINT64_FORMAT "\",\"validFrames\":\"%" G_GUINT64_FORMAT
        "\",\"fillFrames\":\"%" G_GUINT64_FORMAT "\",\"tpdfSamples\":\"%" G_GUINT64_FORMAT
        "\",\"releaseFlags\":%u,\"gainFirst\":%s,\"gainLast\":%s,\"gainRamp\":%s,\"silent\":%s,"
        "\"prefill\":%s,\"quantization\":\"%s\"",
        generation, qpc, frequency, frames, fill, tpdf, flags, first, last,
        ramp ? "true" : "false", silent ? "true" : "false", prefill ? "true" : "false", quantization);
    if (has_range)
        g_string_append_printf(json, ",\"sourceStartFrame\":\"%" G_GUINT64_FORMAT
            "\",\"sourceEndFrame\":\"%" G_GUINT64_FORMAT "\"", source_start, source_end);
    g_string_append(json, "}}");
    return TRUE;
}

static void
append_submitted_signal_path(GString *json, Playback *playback)
{
    g_string_append(json, ",\"submittedSignalPath\":");
    gboolean appended = FALSE;
    if (playback->playing && !playback->pipeline_error && playback->native_sink &&
        g_strcmp0(playback->output_mode, "wasapi-exclusive") == 0) {
        GstStructure *submission = still_output_submission(playback->native_sink);
        GstStructure *endpoint = submission ? still_output_endpoint_pcm(playback->native_sink) : NULL;
        appended = append_submission(json, playback, submission, endpoint);
        g_clear_pointer(&endpoint, gst_structure_free);
        g_clear_pointer(&submission, gst_structure_free);
    }
    if (!appended)
        g_string_append(json, "null");
}

static void
append_pcm_processing(GString *json, Playback *playback)
{
    g_string_append(json, ",\"pcmProcessing\":");
    if (!playback->processing || playback->pipeline_error) {
        g_string_append(json, "null");
        return;
    }
    StillPcmStats stats = {0};
    still_pcm_processing_snapshot(playback->processing, &stats);
    const gchar *loudness = playback->loudness == STILL_PCM_LOUDNESS_TRACK ? "track" :
        playback->loudness == STILL_PCM_LOUDNESS_ALBUM ? "album" : "off";
    gchar pre[G_ASCII_DTOSTR_BUF_SIZE], post[G_ASCII_DTOSTR_BUF_SIZE];
    g_string_append_printf(json, "{\"token\":%" G_GINT64_FORMAT ",\"epoch\":%" G_GUINT64_FORMAT
        ",\"sourceRate\":%u,\"outputRate\":%u,\"sourceValidBits\":%u,\"endpointValidBits\":%u"
        ",\"sourceFrames\":\"%" G_GUINT64_FORMAT "\",\"processedFrames\":\"%" G_GUINT64_FORMAT "\""
        ",\"sourceFullScaleSamples\":\"%" G_GUINT64_FORMAT "\",\"sourceOverFullScaleSamples\":\"%" G_GUINT64_FORMAT "\""
        ",\"preGainOverFullScaleSamples\":\"%" G_GUINT64_FORMAT "\",\"outputOverFullScaleSamples\":\"%" G_GUINT64_FORMAT "\""
        ",\"preGainSamplePeak\":%s,\"outputSamplePeak\":%s,\"loudness\":\"%s\""
        ",\"rangeMatched\":%s,\"srcApplied\":%s,\"gainApplied\":%s,\"endpointVerified\":%s"
        ",\"deemphasisApplied\":%s,\"peqApplied\":%s,\"peakGuardActive\":%s,"
        "\"warmupDroppedFrames\":\"%" G_GUINT64_FORMAT "\"}",
        playback->token, playback->epoch, stats.source_rate, stats.output_rate, stats.source_valid_bits,
        stats.endpoint_valid_bits, stats.source_frames, stats.processed_frames, stats.source_full_scale_samples,
        stats.source_over_full_scale_samples, stats.pre_gain_over_full_scale_samples, stats.output_over_full_scale_samples,
        g_ascii_dtostr(pre, sizeof(pre), stats.pre_gain_sample_peak), g_ascii_dtostr(post, sizeof(post), stats.output_sample_peak),
        loudness, stats.range_matched ? "true" : "false", stats.src_applied ? "true" : "false",
        stats.gain_applied ? "true" : "false", stats.endpoint_verified ? "true" : "false",
        stats.deemphasis_applied ? "true" : "false", stats.peq_applied ? "true" : "false",
        stats.peak_guard_active ? "true" : "false", stats.warmup_dropped_frames);
}

static void
append_ab_loop(GString *json, Playback *playback)
{
    g_string_append(json, ",\"abLoop\":");
    if (!playback->ab_loop) {
        g_string_append(json, "null");
        return;
    }
    StillAbLoopSnapshot snap = {0};
    still_ab_loop_snapshot(playback->ab_loop, &snap);
    g_string_append_printf(json, "{\"phase\":\"%s\",\"commandSeq\":%" G_GUINT64_FORMAT ",\"aFrame\":",
        still_ab_loop_phase_name(snap.phase), snap.command_seq);
    if (snap.has_a)
        g_string_append_printf(json, "%" G_GUINT64_FORMAT, snap.a_frame);
    else
        g_string_append(json, "null");
    g_string_append(json, ",\"bFrame\":");
    if (snap.has_b)
        g_string_append_printf(json, "%" G_GUINT64_FORMAT, snap.b_frame);
    else
        g_string_append(json, "null");
    g_string_append_printf(json,
        ",\"crossfadeFrames\":%" G_GUINT64_FORMAT ",\"effectivePeriodFrames\":%" G_GUINT64_FORMAT
        ",\"logicalFrame\":",
        snap.crossfade_frames, snap.effective_period_frames);
    if (snap.has_logical)
        g_string_append_printf(json, "%" G_GUINT64_FORMAT, snap.logical_frame);
    else
        g_string_append(json, "null");
    g_string_append_printf(json, ",\"outputFrames\":\"%" G_GUINT64_FORMAT "\",\"commitFrame\":",
        snap.output_frames);
    if (snap.has_commit)
        g_string_append_printf(json, "%" G_GUINT64_FORMAT, snap.commit_frame);
    else
        g_string_append(json, "null");
    g_string_append_c(json, '}');
}

#ifdef G_OS_WIN32
static void
append_dsd_state(GString *json, Playback *playback)
{
    const StillDsdState *state = &playback->dsd_state;
    if (!state->source.bit_rate)
        return;
    const gboolean dop = state->route == STILL_DSD_WASAPI_DOP;
    const gchar *mode = dop ? (state->wasapi_mode == STILL_DSD_EVENT ? "event" : "push") : "callback";
    g_string_append_printf(json, ",\"dsdTransport\":{\"token\":%" G_GINT64_FORMAT ",\"epoch\":%" G_GUINT64_FORMAT
        ",\"source\":\"%s\",\"bitRate\":%u,\"channels\":%u,\"lsbFirst\":%s"
        ",\"route\":\"%s\",\"mode\":\"%s\",\"endpointRate\":%u,\"validBits\":%u,\"containerBits\":%u"
        ",\"channelMask\":%u,\"callbackBufferFrames\":%u,\"asioSampleType\":%u"
        ",\"eos\":%s,\"released\":%s,\"sourceBitsSubmitted\":\"%" G_GUINT64_FORMAT "\""
        ",\"transportFrames\":\"%" G_GUINT64_FORMAT "\",\"submissions\":\"%" G_GUINT64_FORMAT "\""
        ",\"firstSubmitQpc\":\"%" G_GUINT64_FORMAT "\",\"lastSubmitQpc\":\"%" G_GUINT64_FORMAT "\""
        ",\"releaseQpc\":\"%" G_GUINT64_FORMAT "\",\"qpcFrequency\":\"%" G_GUINT64_FORMAT "\",\"firstPayload\":\"",
        playback->token, playback->epoch, state->source.container == STILL_DSD_DSF ? "DSF" : "DFF",
        state->source.bit_rate, state->source.channels, state->source.lsb_first ? "true" : "false",
        dop ? "dop" : "asio-native", mode, state->endpoint_rate, state->valid_bits, state->container_bits,
        state->channel_mask, state->callback_buffer_frames, state->asio_sample_type,
        state->eos ? "true" : "false", state->released ? "true" : "false",
        state->source_bits_submitted, state->transport_frames, state->submissions,
        state->first_submit_qpc, state->last_submit_qpc, state->release_qpc, state->qpc_frequency);
    for (guint i = 0; i < MIN(state->first_payload_size, sizeof(state->first_payload)); ++i)
        g_string_append_printf(json, "%02x", (guint) state->first_payload[i]);
    g_string_append(json, "\"}");
}
#endif

static void
finish_playback_reply(Playback *playback, GString *reply)
{
    GstStructure *live = playback->health_live ? still_output_health(playback->native_sink) : NULL;
    const GstStructure *health = playback->health_live ? live : playback->final_health;
    const gint64 token = playback->health_live ? playback->token : playback->health_token;
    const gchar *mode = health ? gst_structure_get_string(health, "wasapiMode") : NULL;
    const gchar *phase = health ? gst_structure_get_string(health, "state") : NULL;
    guint64 frames, fill, xruns, timeouts;
    g_string_append(reply, ",\"outputHealth\":");
    if (health && gst_structure_has_name(health, "still-output-health-v1") &&
        mode && (g_str_equal(mode, "event") || g_str_equal(mode, "push")) &&
        phase && (g_str_equal(phase, "priming") || g_str_equal(phase, "running") ||
                  g_str_equal(phase, "draining") || g_str_equal(phase, "stopped")) &&
        gst_structure_get_uint64(health, "submittedFrames", &frames) &&
        gst_structure_get_uint64(health, "unexpectedZeroFillFrames", &fill) &&
        gst_structure_get_uint64(health, "xrunCount", &xruns)) {
        g_string_append_printf(reply, "{\"token\":%" G_GINT64_FORMAT ",\"epoch\":%" G_GUINT64_FORMAT
            ",\"wasapiMode\":\"%s\",\"state\":\"%s\",\"submittedFrames\":\"%" G_GUINT64_FORMAT
            "\",\"unexpectedZeroFillFrames\":\"%" G_GUINT64_FORMAT "\",\"xrunCount\":\"%" G_GUINT64_FORMAT
            "\",\"driverTimeouts\":", token, playback->epoch, mode, phase, frames, fill, xruns);
        if (g_str_equal(mode, "event") && gst_structure_get_uint64(health, "driverTimeouts", &timeouts))
            g_string_append_printf(reply, "\"%" G_GUINT64_FORMAT "\"", timeouts);
        else
            g_string_append(reply, "null");
        g_string_append_c(reply, '}');
    } else {
        g_string_append(reply, "null");
    }
    g_clear_pointer(&live, gst_structure_free);
    g_string_append(reply, "}\n");
    wire_control(playback->wire, g_string_free(reply, FALSE));
}

static void
send_state_at_position(Playback *playback, gint64 id)
{
    const gchar *state = playback->teardown_failed || !holds_output(playback) ? "stopped" : playback->playing ? "playing" : "paused";
    GString *reply = g_string_sized_new(384);
    g_string_append_printf(reply,
        "{\"id\":%" G_GINT64_FORMAT ",\"ok\":true,\"token\":%" G_GINT64_FORMAT
        ",\"epoch\":%" G_GUINT64_FORMAT ",\"state\":\"%s\",\"positionNs\":%" G_GINT64_FORMAT
        ",\"durationNs\":%" G_GINT64_FORMAT ",\"released\":%s",
        id, playback->token, playback->epoch, state, playback->position_ns,
        playback->duration_ns, holds_output(playback) ? "false" : "true");
    append_signal_path(reply, playback);
    append_submitted_signal_path(reply, playback);
    append_pcm_processing(reply, playback);
    append_ab_loop(reply, playback);
#ifdef G_OS_WIN32
    append_dsd_state(reply, playback);
#endif
    finish_playback_reply(playback, reply);
}

#ifdef G_OS_WIN32
static void update_dsd_progress(Playback *playback);
#endif

static void
send_state(Playback *playback, gint64 id)
{
#ifdef G_OS_WIN32
    update_dsd_progress(playback);
#endif
    update_position(playback);
    advance_cue_ranges(playback);
    send_state_at_position(playback, id);
}

static gchar *
error_text(const gchar *message)
{
    gchar *bounded = g_strndup(message, 4096);
    gchar *quoted = json_string(bounded);
    g_free(bounded);
    return quoted;
}

static void
send_error(Playback *playback, gint64 id, const gchar *code, const gchar *message)
{
    gchar *quoted = error_text(message);
    GString *reply = g_string_new(NULL);
    g_string_append_printf(reply,
        "{\"id\":%" G_GINT64_FORMAT ",\"ok\":false,\"code\":\"%s\",\"message\":%s,\"released\":%s",
        id, code, quoted, holds_output(playback) ? "false" : "true");
    finish_playback_reply(playback, reply);
    g_free(quoted);
}

static void
fail_and_release(Playback *playback, gint64 id, const gchar *code, const gchar *message)
{
    gchar *detail = g_strdup(playback->pipeline_error ? playback->pipeline_error->message : message);
    const gchar *pcm_code = still_pcm_error_code(playback->pipeline_error);
    const gchar *reason = playback->pipeline_error_code ? playback->pipeline_error_code : pcm_code ? pcm_code : code;
    if (playback->pipeline_error && playback->pipeline_error->domain == STILL_DOP_GUARD_ERROR)
        reason = playback->pipeline_error->code == STILL_DOP_GUARD_MALFORMED
            ? "DSD_DOP_MALFORMED" : "EXCLUSIVE_DSD_UNSUPPORTED";
    pcm_enable(playback->feed, FALSE);
    const gboolean released = playback_release(playback);
    send_error(playback, id, released ? reason : "RELEASE_FAILED", detail);
    g_free(detail);
}

#ifdef G_OS_WIN32
static void
update_dsd_progress(Playback *playback)
{
    if (!playback->dsd || playback->teardown_failed)
        return;
    StillDsdError error = {0};
    const gboolean healthy = still_dsd_win_state(playback->dsd, &playback->dsd_state, &error) != 0;
    const StillDsdState *observed = &playback->dsd_state;
    playback->position_ns = (gint64) observed->position_ns;
    playback->playing = observed->playing != 0;
    if (healthy && !observed->eos && !observed->released)
        return;

    /* Resolve this terminal snapshot once on the protocol thread. Release
     * obtains the final teardown proof before either event or ACK is sent. */
    const gboolean ended = healthy && observed->eos;
    playback_invalidate(playback);
    const gboolean released = playback_release(playback);
    GString *event = g_string_new(NULL);
    g_string_append_printf(event, "{\"event\":\"%s\",\"token\":%" G_GINT64_FORMAT
        ",\"epoch\":%" G_GUINT64_FORMAT ",\"released\":%s",
        ended && released ? "end" : "error", playback->token, playback->epoch, released ? "true" : "false");
    if (!ended || !released) {
        gchar *detail = error.message[0]
            ? g_strdup_printf("%s [%s: 0x%08x]", error.message, error.stage, (guint) error.native_code)
            : g_strdup(released ? "The DSD output stopped before EOS." : "The DSD output could not be released.");
        gchar *quoted = error_text(detail);
        g_string_append_printf(event, ",\"code\":\"%s\",\"message\":%s", released ? "DSD_PLAYBACK_FAILED" : "RELEASE_FAILED", quoted);
        g_free(quoted);
        g_free(detail);
    }
    append_dsd_state(event, playback);
    finish_playback_reply(playback, event);
}
#endif

static void
dispatch_terminal(Playback *playback)
{
#ifdef G_OS_WIN32
    if (playback->dsd) {
        update_dsd_progress(playback);
        return;
    }
#endif
    if (!playback->pipeline || playback->teardown_failed ||
        ((!playback->native_eos || !playback->pcm_eos) && !playback->pipeline_error))
        return;

    gchar *detail = playback->pipeline_error ? g_strdup(playback->pipeline_error->message) : NULL;
    const gchar *reason = playback->pipeline_error_code ? playback->pipeline_error_code : "PLAYBACK_FAILED";
    if (!detail) {
        if (playback->file_sequence)
            update_file_position(playback, TRUE);
        else
            update_position(playback);
    }
    playback_invalidate(playback);
    const gboolean released = playback_release(playback);
    playback->playing = FALSE;

    GString *event = g_string_new(NULL);
    g_string_append_printf(event, "{\"event\":\"%s\",\"token\":%" G_GINT64_FORMAT
        ",\"epoch\":%" G_GUINT64_FORMAT ",\"released\":%s",
        detail || !released ? "error" : "end", playback->token, playback->epoch, released ? "true" : "false");
    if (detail || !released) {
        gchar *quoted = error_text(detail ? detail : "The audio sink did not close after playback completed");
        g_string_append_printf(event, ",\"code\":\"%s\",\"message\":%s", released ? reason : "RELEASE_FAILED", quoted);
        g_free(quoted);
        g_free(detail);
        g_clear_error(&playback->pipeline_error);
    }
    finish_playback_reply(playback, event);
}

static void
dispatch_spectrum(Playback *playback)
{
    if (!playback->playing || !playback->pipeline)
        return;

    PcmFeed *feed = playback->feed;
    PcmFrame frame = { 0 };
    g_mutex_lock(&feed->lock);
    const gboolean ready = feed->ready;
    const guint64 generation = feed->generation;
    if (ready) {
        frame = feed->latest;
        feed->ready = FALSE;
    }
    g_mutex_unlock(&feed->lock);
    if (!ready || g_get_monotonic_time() - frame.monotonic_us >= PCM_STALE_US)
        return;

    GString *wire = g_string_sized_new(768);
    g_string_append_printf(wire,
        "{\"event\":\"spectrum\",\"token\":%" G_GINT64_FORMAT ",\"epoch\":%" G_GUINT64_FORMAT
        ",\"sequence\":%" G_GUINT64_FORMAT ",\"capturedAtUnixMs\":%" G_GINT64_FORMAT
        ",\"sampleRate\":%u,\"channels\":%u,\"bands\":[", playback->token, playback->epoch,
        ++playback->sequence, frame.utc_us / 1000, frame.sample_rate, frame.channels);
    for (guint i = 0; i < STILL_SPECTRUM_BANDS; i++) {
        if (i != 0)
            g_string_append_c(wire, ',');
        if (frame.bands[i].has_bins) {
            gchar number[G_ASCII_DTOSTR_BUF_SIZE];
            g_ascii_formatd(number, sizeof(number), "%.5f", frame.bands[i].dbfs);
            g_string_append(wire, number);
        } else {
            g_string_append(wire, "null");
        }
    }
    g_string_append(wire, "]}\n");
    gchar *line = g_string_free(wire, FALSE);
    g_mutex_lock(&feed->lock);
    if (generation == feed->generation)
        wire_spectrum(playback->wire, line, frame.monotonic_us);
    else
        g_free(line);
    g_mutex_unlock(&feed->lock);
}

static gboolean
parse_nonnegative(const gchar *text, gint64 *value)
{
    if (!text || !*text || strlen(text) > 16)
        return FALSE;
    for (const gchar *digit = text; *digit; digit++) {
        if (!g_ascii_isdigit(*digit))
            return FALSE;
    }
    *value = g_ascii_strtoll(text, NULL, 10);
    return *value <= MAX_WIRE_INTEGER;
}

static gboolean
parse_volume(const gchar *text, gdouble *value)
{
    if (!text || !*text || strlen(text) > 32)
        return FALSE;
    for (const gchar *byte = text; *byte; byte++) {
        if (!g_ascii_isdigit(*byte) && !strchr(".eE+-", *byte))
            return FALSE;
    }
    gchar *end = NULL;
    *value = g_ascii_strtod(text, &end);
    return *end == '\0' && isfinite(*value) && *value >= 0.0 && *value <= 1.0;
}

static gchar *
decode_text(const gchar *text, gsize limit)
{
    const gsize encoded_bytes = strlen(text);
    if (!encoded_bytes || encoded_bytes % 4 != 0 || encoded_bytes > (limit + 2) / 3 * 4)
        return NULL;

    gsize length = 0;
    guchar *decoded = g_base64_decode(text, &length);
    gchar *canonical = g_base64_encode(decoded, length);
    const gboolean valid = strcmp(canonical, text) == 0 && length > 0 && length <= limit &&
        !memchr(decoded, '\0', length) && g_utf8_validate((const gchar *) decoded, length, NULL);
    g_free(canonical);
    gchar *result = valid ? g_strndup((const gchar *) decoded, length) : NULL;
    g_free(decoded);
    return result;
}

static gchar *
local_file_uri(const gchar *uri)
{
    gchar *host = NULL;
    gchar *filename = g_filename_from_uri(uri, &host, NULL);
    gchar *canonical = NULL;
    if (filename && g_path_is_absolute(filename) &&
        (!host || !*host || g_ascii_strcasecmp(host, "localhost") == 0))
        canonical = gst_filename_to_uri(filename, NULL);
    g_free(filename);
    g_free(host);
    return canonical;
}

static gboolean
has_dsd_extension(const gchar *uri)
{
    gchar *filename = g_filename_from_uri(uri, NULL, NULL);
    const gchar *extension = filename ? strrchr(filename, '.') : NULL;
    const gboolean dsd = extension &&
        (g_ascii_strcasecmp(extension, ".dsf") == 0 || g_ascii_strcasecmp(extension, ".dff") == 0);
    g_free(filename);
    return dsd;
}

static gboolean
parse_cue_plan(const gchar *text, gint64 initial_token, gint64 stop_ns, CuePlan *plan)
{
    gchar **entries = g_strsplit(text, ",", MAX_CONTINUATIONS + 1);
    const guint count = g_strv_length(entries);
    gboolean valid = count > 0 && count <= MAX_CONTINUATIONS && stop_ns >= 0;
    for (guint i = 0; valid && i < count; i++) {
        gchar **fields = g_strsplit(entries[i], ":", 4);
        CueRange *track = &plan->ranges[i];
        track->stop_ns = -1;
        valid = g_strv_length(fields) == 3 &&
            parse_nonnegative(fields[0], &track->token) && track->token > 0 && track->token != initial_token &&
            parse_nonnegative(fields[1], &track->start_ns) && track->start_ns == stop_ns &&
            ((i + 1 == count && strcmp(fields[2], "-1") == 0) ||
             (parse_nonnegative(fields[2], &track->stop_ns) && track->stop_ns > track->start_ns));
        for (guint j = 0; valid && j < i; j++)
            valid = track->token != plan->ranges[j].token;
        stop_ns = track->stop_ns;
        g_strfreev(fields);
    }
    g_strfreev(entries);
    if (valid)
        plan->count = count;
    return valid;
}

static gboolean
has_supported_cue_plan(const Playback *playback)
{
    if (playback->plan.count == 0)
        return TRUE;
    const CueRange *last = &playback->plan.ranges[playback->plan.count - 1];
    return playback->duration_ns > last->start_ns &&
        (last->stop_ns < 0 || last->stop_ns <= playback->duration_ns);
}

static gboolean
parse_file_plan(const gchar *text, FilePlan *plan)
{
    gchar **entries = g_strsplit(text, ",", MAX_SEQUENCE_FILES);
    const guint count = g_strv_length(entries);
    gboolean valid = count > 0 && count < MAX_SEQUENCE_FILES;
    for (guint i = 0; valid && i < count; i++) {
        gchar **fields = g_strsplit(entries[i], ":", 4);
        if (g_strv_length(fields) == 3) {
            StillMediaEntry *entry = &plan->entries[i + 1];
            gchar *raw_uri = decode_text(fields[1], 32768);
            entry->uri = raw_uri ? local_file_uri(raw_uri) : NULL;
            g_free(raw_uri);
            entry->witness = decode_text(fields[2], 160);
            plan->count = i + 2;
            valid = parse_nonnegative(fields[0], &entry->token) && entry->token > 0 &&
                entry->uri && entry->witness;
            for (guint j = 0; valid && j <= i; j++)
                valid = entry->token != plan->entries[j].token;
        } else {
            valid = FALSE;
        }
        g_strfreev(fields);
    }
    g_strfreev(entries);
    return valid;
}

static void
free_file_plan(FilePlan *plan)
{
    for (guint i = 1; i < plan->count; i++) {
        g_free((gchar *) plan->entries[i].uri);
        g_free((gchar *) plan->entries[i].witness);
    }
}

static void
handle_append_files(Playback *playback, gint64 id, const gchar *token, const gchar *text)
{
    FilePlan files = {0};
    gint64 tail;
    if (!parse_nonnegative(token, &tail) || tail == 0) {
        send_error(playback, id, "INVALID_CONTINUATION", "An active album tail token is required");
        return;
    }
    files.entries[0].token = tail;
    if (!parse_file_plan(text, &files)) {
        send_error(playback, id, "INVALID_CONTINUATION", "Additional album entries are invalid");
    } else if (!playback->file_sequence || !still_media_sequence_append(playback->file_sequence,
        playback->current_file, tail, files.entries + 1, files.count - 1)) {
        send_error(playback, id, "CONTINUATION_UNSUPPORTED", "The album's remaining tracks cannot be extended");
    } else {
        wire_control(playback->wire, g_strdup_printf("{\"id\":%" G_GINT64_FORMAT ",\"ok\":true}\n", id));
    }
    free_file_plan(&files);
}

static void
reject_dsd_elements(GstElement *pipeline, GstElement *element, gpointer data)
{
    (void) data;
    GstElementFactory *factory = gst_element_get_factory(element);
    if (!factory)
        return;
    const gchar *name = gst_plugin_feature_get_name(GST_PLUGIN_FEATURE(factory));
    if (g_str_has_prefix(name, "avdec_dsd_") || g_str_equal(name, "avdemux_dsf") ||
        g_str_equal(name, "dsddec") || g_str_equal(name, "dsdparse") ||
        g_str_equal(name, "dsfparse") || g_str_equal(name, "dsdiffparse")) {
        GST_ELEMENT_ERROR(pipeline, STREAM, WRONG_TYPE,
                          ("Exclusive playback supports PCM. Native DSD playback is unavailable."),
                          ("DSD element: %s", name));
    }
}

#ifdef G_OS_WIN32
static void
fail_dsd(Playback *playback, gint64 id, const StillDsdError *error)
{
    const gchar *code = "DSD_PLAYBACK_FAILED";
    switch (error->code) {
        case STILL_DSD_ERROR_SOURCE: code = "DSD_SOURCE_INVALID"; break;
        case STILL_DSD_ERROR_UNSUPPORTED_SOURCE: code = "DSD_SOURCE_UNSUPPORTED"; break;
        case STILL_DSD_ERROR_NOT_AUTHORIZED: code = "DSD_ROUTE_UNVERIFIED"; break;
        case STILL_DSD_ERROR_NO_DRIVER: code = "DSD_DRIVER_UNAVAILABLE"; break;
        case STILL_DSD_ERROR_NO_CAPABILITY: code = "DSD_CAPABILITY_UNAVAILABLE"; break;
        case STILL_DSD_ERROR_RELEASE: code = "RELEASE_FAILED"; break;
        default: break;
    }
    if (!playback_release(playback))
        code = "RELEASE_FAILED";
    gchar *message = g_strdup_printf("%s [%s: 0x%08x]", error->message, error->stage, (guint) error->native_code);
    send_error(playback, id, code, message);
    g_free(message);
}

static gboolean
open_dsd_if_needed(Playback *playback, gint64 id, gint64 token, const gchar *uri,
                   const gchar *witness, const gchar *output, gint64 start, gint64 stop,
                   gdouble volume, const gchar *wire, gboolean conflicting)
{
    gchar *filename = g_filename_from_uri(uri, NULL, NULL);
    StillDsdInfo info = {0};
    StillDsdError error = {0};
    const StillDsdProbe kind = still_dsd_win_probe(filename, &info, &error);
    if (kind == STILL_DSD_PROBE_PCM) {
        g_free(filename);
        if (wire)
            send_error(playback, id, "DSD_SOURCE_INVALID", "The selected file did not contain DSF or uncompressed DSDIFF.");
        return wire != NULL;
    }
    if (kind == STILL_DSD_PROBE_ERROR) {
        g_free(filename);
        if (!wire && !has_dsd_extension(uri)) {
            if (!witness)
                return FALSE;
            if (g_str_has_prefix(error.stage, "file-")) {
                send_error(playback, id, media_error_code(start, stop), error.message);
                return TRUE;
            }
        }
        fail_dsd(playback, id, &error);
        return TRUE;
    }
    if (!wire || !witness || playback->test_audio_sink || conflicting ||
        !g_str_has_prefix(output, "wasapi:") || !output[7]) {
        g_free(filename);
        send_error(playback, id, "EXCLUSIVE_DSD_UNSUPPORTED", "Select and enable a verified DSD route for this endpoint and bit rate.");
        return TRUE;
    }

    StillDsdRequest request = {
        .path_utf8 = filename, .file_witness = witness, .endpoint_verified = 1,
        .start_ns = (guint64) start, .stop_ns = stop
    };
    gchar *driver = NULL, *clsid = NULL;
    gchar **fields = g_strsplit(wire, "|", 6);
    const guint length = g_strv_length(fields);
    if (length == 4 && g_str_equal(fields[0], "dop")) {
        gint64 rate, width;
        if (parse_nonnegative(fields[1], &rate) && rate == info.bit_rate &&
            parse_nonnegative(fields[3], &width) && (width == 24 || width == 32) &&
            (g_str_equal(fields[2], "event") || g_str_equal(fields[2], "push"))) {
            request.route = STILL_DSD_WASAPI_DOP;
            request.endpoint_id = output + 7;
            request.verified_dop_bit_rate = (guint32) rate;
            request.wasapi_mode = g_str_equal(fields[2], "event") ? STILL_DSD_EVENT : STILL_DSD_PUSH;
            request.dop_container_bits = (guint32) width;
        }
    } else if (length == 3 && g_str_equal(fields[0], "asio-native")) {
        driver = decode_text(fields[1], 256);
        clsid = decode_text(fields[2], 64);
        if (driver && clsid) {
            request.route = STILL_DSD_ASIO_NATIVE;
            request.endpoint_id = driver;
            request.asio_clsid = clsid;
        }
    }
    if (request.route != 0)
        playback->dsd = still_dsd_win_open(&request, &error);
    g_strfreev(fields);
    g_free(driver);
    g_free(clsid);
    g_free(filename);

    if (request.route == 0)
        send_error(playback, id, "DSD_ROUTE_UNVERIFIED", "The route has no verified DSD parameters for the source.");
    else if (!playback->dsd) {
        playback->teardown_failed = error.code == STILL_DSD_ERROR_RELEASE;
        fail_dsd(playback, id, &error);
    } else {
        playback->token = token;
        playback->start_ns = start;
        playback->stop_ns = stop;
        playback->duration_ns = (gint64) info.duration_ns;
        playback->volume = volume;
        if (!still_dsd_win_set_playing(playback->dsd, TRUE, &error))
            fail_dsd(playback, id, &error);
        else {
            g_clear_pointer(&playback->final_health, gst_structure_free);
            send_state(playback, id);
        }
    }
    return TRUE;
}
#endif

static void
open_audio(Playback *playback, gint64 id, gint64 token, const gchar *uri,
           gint64 start_ns, gint64 stop_ns, const gchar *output_id, gdouble volume,
           const gchar *witness, const gchar *precision_policy, const CuePlan *plan, const FilePlan *files,
           gint64 position_ns, gboolean play, const StillPcmPlan *pcm, const gchar *dsd_wire,
           const gchar *checkpoint_wire)
{
    playback_invalidate(playback);
    if (!playback_release(playback)) {
        send_error(playback, id, "RELEASE_FAILED", "The previous audio sink did not close");
        return;
    }

#ifdef G_OS_WIN32
    playback->dsd_state = (StillDsdState) {0};
    if (open_dsd_if_needed(playback, id, token, uri, witness, output_id, start_ns, stop_ns, volume,
                           dsd_wire, pcm || plan->count || (files && files->count > 1)))
        return;
#else
    if (dsd_wire || has_dsd_extension(uri)) {
        send_error(playback, id, "EXCLUSIVE_DSD_UNSUPPORTED", "DSD requires a verified Windows output.");
        return;
    }
#endif
    const gboolean exact = playback->test_exclusive_sink || still_output_uses_exact_pcm(output_id);
    if (pcm && !(playback->test_exclusive_sink ||
                 (exact && playback->precision_supported && g_str_has_prefix(output_id, "wasapi:")))) {
        send_error(playback, id, "PCM_ROUTE_UNSUPPORTED", "The PCM processing plan requires an exact WASAPI output.");
        return;
    }
    if (pcm && playback->test_audio_sink && volume != 1.0) {
        send_error(playback, id, "PCM_INVALID_PLAN", "The isolated DSP capture requires unity device gain.");
        return;
    }
    playback->exact_pcm = exact;
    playback->output_mode = still_output_mode(output_id);
    playback->precision_policy = precision_policy;
    playback->volume = volume;
    playback->token = token;
    playback->start_ns = start_ns;
    playback->stop_ns = stop_ns;
    playback->plan = *plan;
    playback->next_range = 0;
    playback->run_stop_ns = plan->count > 0 ? plan->ranges[plan->count - 1].stop_ns : stop_ns;
    playback->position_ns = position_ns;
    playback->duration_ns = -1;
    playback->pipeline = gst_element_factory_make("playbin", "still-playback");
    if (!playback->pipeline || !enable_audio_flags(playback->pipeline)) {
        fail_and_release(playback, id, "MISSING_PLUGIN", "The installed GStreamer runtime has no compatible playbin");
        return;
    }
    gst_object_ref_sink(playback->pipeline);
    playback->bus = gst_element_get_bus(playback->pipeline);
    GstElement *audio = create_audio_bin(playback, output_id, volume, files && files->count > 1, pcm,
                                         &playback->pipeline_error);
    if (!audio) {
        fail_and_release(playback, id, "OUTPUT_FAILED", "The requested audio pipeline could not be constructed");
        return;
    }

    g_object_set(playback->pipeline, "audio-sink", audio, NULL);
    g_signal_connect(playback->pipeline, "element-setup", G_CALLBACK(reject_dsd_elements), NULL);
    gst_object_unref(audio);
    if (files && files->count > 1) {
        playback->file_timeline = watch_file_timeline(playback->native_sink);
        playback->file_sequence = still_media_sequence_bind(playback->pipeline, files->entries, files->count,
                                                             &playback->guard->media_pcm,
                                                             &playback->pipeline_error);
        if (!playback->file_sequence) {
            fail_and_release(playback, id, media_error_code(start_ns, stop_ns), "The audio file could not be verified");
            return;
        }
        StillMediaEntry first;
        still_media_sequence_entry(playback->file_sequence, 0, &first, &playback->duration_ns);
        playback->output_id = g_strdup(output_id);
    } else if (!still_media_source_bind(playback->pipeline, uri, witness, &playback->guard->media_pcm,
                                       &playback->pipeline_error)) {
        fail_and_release(playback, id, media_error_code(start_ns, stop_ns), "The audio file could not be verified");
        return;
    }
    if (playback->ab_loop)
        still_ab_loop_configure(playback->ab_loop,
            (!files || files->count <= 1) ? uri : NULL,
            (!files || files->count <= 1) ? witness : NULL,
            start_ns, stop_ns, playback->duration_ns);
    if (pcm) {
        const guint verified_int_bits = (playback->guard->media_pcm.format == STILL_MEDIA_PCM_WAVE ||
            playback->guard->media_pcm.format == STILL_MEDIA_PCM_FLAC) ? playback->guard->media_pcm.valid_bits : 0u;
        still_pcm_processing_set_source_valid_bits(playback->processing, verified_int_bits);
        still_pcm_processing_expect_range(playback->processing, position_ns, playback->run_stop_ns);
        if (checkpoint_wire && !still_pcm_processing_set_checkpoint(playback->processing, checkpoint_wire,
                                                                    &playback->pipeline_error)) {
            fail_and_release(playback, id, "PCM_INVALID_PLAN", playback->pipeline_error
                ? playback->pipeline_error->message : "The PCM checkpoint was rejected.");
            return;
        }
    } else if (checkpoint_wire) {
        fail_and_release(playback, id, "PCM_INVALID_PLAN", "A checkpoint requires a filtered PCM plan.");
        return;
    }
    const gint64 deadline = g_get_monotonic_time() + STATE_TIMEOUT_US;
    if (!set_state(playback, GST_STATE_PAUSED, deadline)) {
        fail_and_release(playback, id, "OPEN_FAILED", "The audio pipeline did not preroll");
        return;
    }
    if (!playback->test_audio_sink && !has_real_output(playback->native_sink)) {
        fail_and_release(playback, id, "OUTPUT_FAILED", "The requested sink did not open a real audio output");
        return;
    }
    gint audio_streams = 0;
    if (!playback->file_sequence) {
        g_object_get(playback->pipeline, "n-audio", &audio_streams, NULL);
        if (audio_streams <= 0) {
            fail_and_release(playback, id, "NO_AUDIO", "The file has no playable audio stream");
            return;
        }
    }
    if (exact && !playback->test_audio_sink) {
        GstClock *clock = gst_element_provide_clock(playback->native_sink);
        if (!clock) {
            fail_and_release(playback, id, "OUTPUT_FAILED", "The exclusive output did not provide its PCM clock");
            return;
        }
        gst_pipeline_use_clock(GST_PIPELINE(playback->pipeline), clock);
        gst_object_unref(clock);
    }
    if (playback->file_sequence && !GST_CLOCK_TIME_IS_VALID(file_boundary(playback->file_timeline, 0))) {
        fail_and_release(playback, id, "CONTINUATION_UNSUPPORTED", "The album decoder did not provide a clocked PCM stream");
        return;
    }
    if (playback->file_sequence && playback->duration_ns < 0) {
        gint64 duration_ns = -1;
        if (gst_element_query_duration(playback->pipeline, GST_FORMAT_TIME, &duration_ns) &&
            duration_ns >= 0 && duration_ns <= MAX_WIRE_INTEGER)
            playback->duration_ns = duration_ns;
    }
    update_position(playback);
    if (playback->ab_loop)
        still_ab_loop_set_duration(playback->ab_loop, playback->duration_ns);
    if (playback->duration_ns >= 0 && position_ns >= playback->duration_ns) {
        fail_and_release(playback, id, "INVALID_RANGE", "The requested range starts past the end of the audio file");
        return;
    }
    if (!has_supported_cue_plan(playback)) {
        fail_and_release(playback, id, "CONTINUATION_UNSUPPORTED",
                         "The file duration does not cover the planned audio ranges");
        return;
    }
    if ((position_ns > 0 || stop_ns >= 0) && !seek_paused(playback, position_ns, deadline)) {
        fail_and_release(playback, id, plan->count > 0 ? "CONTINUATION_UNSUPPORTED" : "SEEK_FAILED",
                         "The audio pipeline did not accept the requested range");
        return;
    }

    if (pcm) {
        StillPcmStats stats = {0};
        still_pcm_processing_snapshot(playback->processing, &stats);
        if (!stats.range_matched || (!playback->test_audio_sink && !stats.endpoint_verified)) {
            fail_and_release(playback, id, "PCM_RANGE_UNVERIFIED", "The planned PCM range or its exact endpoint was not verified before start.");
            return;
        }
    }
    if (play) {
        pcm_enable(playback->feed, TRUE);
        if (!set_state(playback, GST_STATE_PLAYING, deadline)) {
            fail_and_release(playback, id, "OPEN_FAILED", "The audio pipeline did not start");
            return;
        }
    }
    playback->playing = play;
    g_clear_pointer(&playback->final_health, gst_structure_free);
    playback->health_live = playback->health_supported && !playback->test_audio_sink &&
        g_str_equal(playback->output_mode, "wasapi-exclusive");
    if (plan->count > 0 || playback->file_sequence)
        send_state_at_position(playback, id);
    else
        send_state(playback, id);
}

static void
handle_open(Playback *playback, gint64 id, gchar **args, guint count)
{
    gint64 token = 0;
    gint64 start_ns = 0;
    gint64 stop_ns = -1;
    gdouble volume = 0.0;
    CuePlan plan = { 0 };
    FilePlan files = { 0 };
    const gboolean explicit_policy = count > 8 && g_str_has_prefix(args[count - 1], "precision=");
    const gchar *precision_policy = "preserve";
    if (explicit_policy) {
        const gchar *policy = args[--count] + strlen("precision=");
        if (g_str_equal(policy, "compatible"))
            precision_policy = "compatible";
        else if (!g_str_equal(policy, "preserve")) {
            send_error(playback, id, "INVALID_PRECISION_POLICY", "Expected preserve or compatible");
            return;
        }
    }

    const gboolean start_paused = count > 9 && g_str_equal(args[count - 1], "paused=1");
    if (start_paused)
        count--;
    const gboolean explicit_dsd = count > 9 && g_str_has_prefix(args[count - 1], "dsd=");
    gchar *dsd_wire = explicit_dsd ? decode_text(args[--count] + 4, 8192) : NULL;
    const gboolean explicit_checkpoint = count > 9 && g_str_has_prefix(args[count - 1], "checkpoint=");
    gchar *checkpoint_wire = explicit_checkpoint ? decode_text(args[--count] + 11, 16384) : NULL;
    const gboolean explicit_pcm = count > 9 && g_str_has_prefix(args[count - 1], "pcm=");
    gchar *pcm_wire = explicit_pcm ? decode_text(args[--count] + 4, 8192) : NULL;
    if ((explicit_dsd && !dsd_wire) || (explicit_pcm && !pcm_wire) || (explicit_checkpoint && !checkpoint_wire) ||
        (explicit_dsd && explicit_pcm) || (explicit_checkpoint && !explicit_pcm) || (explicit_dsd && start_paused)) {
        g_free(pcm_wire);
        g_free(dsd_wire);
        g_free(checkpoint_wire);
        send_error(playback, id, explicit_dsd ? "INVALID_DSD_ROUTE" : "PCM_INVALID_PLAN",
                   "Invalid or conflicting explicit audio processing options");
        return;
    }
    if (count > 10 || !parse_nonnegative(args[2], &token) || token == 0 ||
        !parse_nonnegative(args[4], &start_ns) ||
        (strcmp(args[5], "-1") != 0 && !parse_nonnegative(args[5], &stop_ns)) ||
        (stop_ns >= 0 && stop_ns <= start_ns) || !parse_volume(args[7], &volume)) {
        g_free(pcm_wire);
        g_free(dsd_wire);
        g_free(checkpoint_wire);
        send_error(playback, id, "INVALID_OPEN", "Invalid token, audio range, or volume");
        return;
    }
    const gboolean file_plan = count == 10 && g_str_has_prefix(args[9], "files,");
    if (count == 10 && !file_plan && !parse_cue_plan(args[9], token, stop_ns, &plan)) {
        g_free(pcm_wire);
        g_free(dsd_wire);
        g_free(checkpoint_wire);
        send_error(playback, id, "INVALID_CONTINUATION", "The planned audio ranges are not contiguous and unique");
        return;
    }

    StillPcmPlan pcm = {0};
    GError *pcm_error = NULL;
    gchar *raw_uri = decode_text(args[3], 32768);
    gchar *output = decode_text(args[6], 4096);
    gchar *uri = raw_uri ? local_file_uri(raw_uri) : NULL;
    gchar *witness = count >= 9 ? decode_text(args[8], 160) : NULL;
    const gboolean offline_pcm = playback->test_exclusive_sink && explicit_pcm && output &&
        g_str_has_prefix(output, "wasapi:") && output[7];
    if (!uri || !output || (playback->test_audio_sink && !offline_pcm && strcmp(output, "default") != 0))
        send_error(playback, id, "INVALID_OPEN", "The audio source must be a local file URI with a valid output ID");
    else if (explicit_policy && !playback->test_exclusive_sink &&
             (g_strcmp0(still_output_mode(output), "wasapi-exclusive") != 0 || !playback->precision_supported))
        send_error(playback, id, "PRECISION_POLICY_UNAVAILABLE", "The selected output has no WASAPI precision policy");
    else if (!witness && (count >= 9 || !playback->test_audio_sink))
        send_error(playback, id, media_error_code(start_ns, stop_ns),
                   "A valid audio file identity is required");
    else if ((dsd_wire && count != 9) || (pcm_wire && (count < 9 || count > 10 || file_plan)))
        send_error(playback, id, "INVALID_CONTINUATION",
                   dsd_wire ? "DSD requires independently opened segments"
                            : "Processed PCM supports only a single segment or contiguous same-source CUE plan");
    else if (pcm_wire && !still_pcm_plan_parse(pcm_wire, &pcm, &pcm_error))
        send_error(playback, id, "PCM_INVALID_PLAN", pcm_error->message);
    else if (pcm_wire && pcm.filter_plan && plan.count > 0)
        send_error(playback, id, "INVALID_CONTINUATION",
                   "Filtered PCM plans cannot use contiguous CUE continuations");
    else {
        files.entries[0] = (StillMediaEntry) { token, uri, witness };
        if (file_plan && (start_ns != 0 || stop_ns != -1 || !parse_file_plan(args[9] + 6, &files)))
            send_error(playback, id, "INVALID_CONTINUATION", "An album continuation needs distinct whole-file entries");
        else
            open_audio(playback, id, token, uri, start_ns, stop_ns, output, volume, witness, precision_policy, &plan, &files,
                       start_ns, !start_paused, pcm_wire ? &pcm : NULL, dsd_wire, checkpoint_wire);
    }
    g_clear_error(&pcm_error);
    still_pcm_plan_clear(&pcm);
    g_free(pcm_wire);
    g_free(dsd_wire);
    g_free(checkpoint_wire);
    free_file_plan(&files);
    g_free(witness);
    g_free(uri);
    g_free(output);
    g_free(raw_uri);
}

static void
restart_current_file(Playback *playback, gint64 id, gint64 position_ns, gboolean play)
{
    StillMediaEntry item;
    gint64 duration_ns;
    if (!still_media_sequence_entry(playback->file_sequence, playback->current_file, &item, &duration_ns)) {
        fail_and_release(playback, id, "SEEK_FAILED", "The current album file could not be restored");
        return;
    }
    gchar *uri = g_strdup(item.uri);
    gchar *witness = g_strdup(item.witness);
    gchar *output = g_strdup(playback->output_id);
    const CuePlan empty = {0};
    if (duration_ns > 0)
        position_ns = CLAMP(position_ns, 0, duration_ns - 1);
    open_audio(playback, id, item.token, uri, 0, -1, output, playback->volume, witness, playback->precision_policy, &empty,
               NULL, position_ns, play, NULL, NULL, NULL);
    g_free(output);
    g_free(witness);
    g_free(uri);
}

static gboolean
detach_file_continuation(Playback *playback)
{
    if (!still_media_sequence_cancel(playback->file_sequence, playback->current_file))
        return FALSE;
    playback->file_sequence = NULL;
    playback->file_timeline = NULL;
    g_clear_pointer(&playback->output_id, g_free);
    return TRUE;
}

static void
handle_pause_resume(Playback *playback, gint64 id, gboolean play)
{
#ifdef G_OS_WIN32
    if (playback->dsd) {
        StillDsdError error = {0};
        if (playback->playing != play) {
            playback_invalidate(playback);
            if (!still_dsd_win_set_playing(playback->dsd, play, &error)) {
                fail_dsd(playback, id, &error);
                return;
            }
        }
        send_state(playback, id);
        return;
    }
#endif
    if (!playback->pipeline) {
        send_error(playback, id, "NO_PLAYBACK", "There is no audio pipeline to control");
        return;
    }
    if (playback->playing != play) {
        playback_invalidate(playback);
        const gint64 deadline = g_get_monotonic_time() + STATE_TIMEOUT_US;
        if (play && playback->gain_preroll_stale) {
            /* A sink can already be holding one attenuated preroll buffer.
             * Refresh it at the same playback position before resuming. */
            update_position(playback);
            advance_cue_ranges(playback);
            if (playback->file_sequence && !detach_file_continuation(playback)) {
                restart_current_file(playback, id, playback->position_ns, TRUE);
                return;
            }
            const gint64 stop = playback->stop_ns >= 0 ? playback->stop_ns : playback->duration_ns;
            if ((stop < 0 || playback->position_ns < stop) &&
                !seek_paused(playback, playback->position_ns, deadline)) {
                fail_and_release(playback, id, "RESUME_FAILED", "The audio pipeline could not refresh the playback level");
                return;
            }
        }
        if (play)
            pcm_enable(playback->feed, TRUE);
        playback->submission_fence_qpc = submission_qpc_now();
        const GstState target = play ? GST_STATE_PLAYING : GST_STATE_PAUSED;
        if (!set_state(playback, target, deadline)) {
            fail_and_release(playback, id, play ? "RESUME_FAILED" : "PAUSE_FAILED",
                             "The audio pipeline did not reach the requested state");
            return;
        }
        playback->playing = play;
    }
    send_state(playback, id);
}

static void
handle_seek(Playback *playback, gint64 id, const gchar *text, const gchar *expected)
{
    gint64 position_ns = 0;
    if (!holds_output(playback)) {
        send_error(playback, id, "NO_PLAYBACK", "There is no audio pipeline to seek");
        return;
    }
    gint64 token = 0;
    if (expected && (!parse_nonnegative(expected, &token) || token == 0)) {
        send_error(playback, id, "INVALID_COMMAND", "A valid seek token is required");
        return;
    }
    if (expected && token != playback->token) {
        send_error(playback, id, "STALE_PLAYBACK", "The requested audio range is no longer playing");
        return;
    }
    if (!parse_nonnegative(text, &position_ns) || position_ns < playback->start_ns ||
        (playback->stop_ns >= 0 && position_ns >= playback->stop_ns) ||
        (playback->duration_ns >= 0 && position_ns >= playback->duration_ns)) {
        send_error(playback, id, "INVALID_RANGE", "The seek position is outside the current audio range");
        return;
    }

#ifdef G_OS_WIN32
    if (playback->dsd) {
        StillDsdError error = {0};
        if (!still_dsd_win_seek_ns(playback->dsd, (guint64) position_ns, &error)) {
            if (g_str_equal(error.stage, "dsd-seek")) {
                send_error(playback, id, "INVALID_RANGE", error.message);
                return;
            }
            playback_invalidate(playback);
            fail_dsd(playback, id, &error);
            return;
        }
        playback_invalidate(playback);
        send_state(playback, id);
        return;
    }
#endif
    if (playback->processing) {
        send_error(playback, id, "PCM_SEEK_REOPEN_REQUIRED", "Reopen the range with a new processing plan before seeking.");
        return;
    }
    if (playback->ab_loop)
        still_ab_loop_reset(playback->ab_loop, TRUE);
    playback_invalidate(playback);
    const gboolean play = playback->playing;
    const gint64 deadline = g_get_monotonic_time() + STATE_TIMEOUT_US;
    if (play && !set_state(playback, GST_STATE_PAUSED, deadline)) {
        fail_and_release(playback, id, "SEEK_FAILED", "The audio pipeline did not complete the seek");
        return;
    }
    playback->playing = FALSE;
    const gint64 seek_token = playback->token;
    update_continuation(playback);
    const gboolean stale = seek_token != playback->token;
    if (!stale && playback->file_sequence && !detach_file_continuation(playback)) {
        restart_current_file(playback, id, position_ns, play);
        return;
    }
    if (!stale && !seek_paused(playback, position_ns, deadline)) {
        fail_and_release(playback, id, "SEEK_FAILED", "The audio pipeline did not complete the seek");
        return;
    }
    if (play) {
        pcm_enable(playback->feed, TRUE);
        if (!set_state(playback, GST_STATE_PLAYING, deadline)) {
            fail_and_release(playback, id, "SEEK_FAILED", "The audio pipeline did not resume after the seek");
            return;
        }
        playback->playing = TRUE;
    }
    if (stale)
        send_error(playback, id, "STALE_PLAYBACK", "The requested audio range is no longer playing");
    else
        send_state(playback, id);
}

static void
send_continuation_too_late(Playback *playback, gint64 id)
{
    wire_control(playback->wire, g_strdup_printf(
        "{\"id\":%" G_GINT64_FORMAT ",\"ok\":false,\"code\":\"CONTINUATION_TOO_LATE\","
        "\"message\":\"The next audio range may already be queued for output\",\"released\":false,"
        "\"token\":%" G_GINT64_FORMAT ",\"epoch\":%" G_GUINT64_FORMAT ",\"positionNs\":%" G_GINT64_FORMAT "}\n",
        id, playback->token, playback->epoch, playback->position_ns));
}

static void
discard_continuation(Playback *playback)
{
    playback->plan.count = 0;
    playback->next_range = 0;
    playback->run_stop_ns = playback->stop_ns;
}

static void
handle_clear_next(Playback *playback, gint64 id, const gchar *text, gboolean force)
{
    gint64 token = 0;
    if (!parse_nonnegative(text, &token) || token == 0) {
        send_error(playback, id, "INVALID_COMMAND", "A valid current token is required");
        return;
    }
    if (!playback->pipeline) {
        send_error(playback, id, "NO_PLAYBACK", "There is no audio continuation to clear");
        return;
    }
    if (token != playback->token) {
        send_continuation_too_late(playback, id);
        return;
    }
    if (playback->file_sequence) {
        if (still_media_sequence_cancel(playback->file_sequence, playback->current_file)) {
            send_state(playback, id);
            return;
        }
    } else {
        if (playback->next_range >= playback->plan.count) {
            send_state(playback, id);
            return;
        }
        const gboolean dsp_can_shorten = !playback->processing ||
            still_pcm_processing_can_shorten(playback->processing, playback->stop_ns);
        if (dsp_can_shorten && range_guard_shorten(playback->guard, playback->stop_ns)) {
            if (playback->processing)
                still_pcm_processing_shorten_range(playback->processing, playback->stop_ns);
            discard_continuation(playback);
            send_state(playback, id);
            return;
        }
        if (playback->processing) {
            update_continuation(playback);
            send_continuation_too_late(playback, id);
            return;
        }
    }
    if (!force) {
        send_continuation_too_late(playback, id);
        return;
    }

    const gboolean was_playing = playback->playing;
    const gint64 deadline = g_get_monotonic_time() + STATE_TIMEOUT_US;
    playback_invalidate(playback);
    if (was_playing && !set_state(playback, GST_STATE_PAUSED, deadline)) {
        fail_and_release(playback, id, "SEEK_FAILED", "The audio output could not pause to clear the next audio range");
        return;
    }
    playback->playing = FALSE;
    update_continuation(playback);
    const gboolean entered = token != playback->token;
    if (!entered) {
        if (playback->file_sequence) {
            restart_current_file(playback, id, playback->position_ns, was_playing);
            return;
        }
        discard_continuation(playback);
        const gint64 position_ns = CLAMP(playback->position_ns, playback->start_ns, playback->stop_ns - 1);
        if (!seek_paused(playback, position_ns, deadline)) {
            fail_and_release(playback, id, "SEEK_FAILED", "The audio output could not clear the queued audio range");
            return;
        }
    }
    if (was_playing) {
        pcm_enable(playback->feed, TRUE);
        if (!set_state(playback, GST_STATE_PLAYING, deadline)) {
            fail_and_release(playback, id, "SEEK_FAILED", "The audio output could not resume");
            return;
        }
        playback->playing = TRUE;
    }
    if (entered)
        send_continuation_too_late(playback, id);
    else
        send_state(playback, id);
}

static void
handle_set_ab_loop(Playback *playback, gint64 id, gchar **args, guint count)
{
    gint64 token = 0, epoch = 0, command_seq = 0, a_frame = 0, b_frame = 0;
    if (!parse_nonnegative(args[2], &token) || token == 0 ||
        !parse_nonnegative(args[3], &epoch) || epoch == 0 ||
        !parse_nonnegative(args[4], &command_seq) || command_seq == 0) {
        send_error(playback, id, "INVALID_COMMAND", "A valid token, epoch, and commandSeq are required");
        return;
    }
    if (!holds_output(playback)) {
        send_error(playback, id, "NO_PLAYBACK", "There is no active playback for A-B loop");
        return;
    }
    if (token != playback->token || (guint64) epoch != playback->epoch) {
        send_error(playback, id, "STALE_PLAYBACK", "The requested playback token or epoch is no longer active");
        return;
    }
    if ((guint64) command_seq <= playback->ab_last_command_seq) {
        send_error(playback, id, "STALE_COMMAND", "The A-B loop command sequence is older than the latest accepted command");
        return;
    }
    const gboolean is_arm = strcmp(args[5], "arm") == 0;
    const gboolean is_set = strcmp(args[5], "set") == 0;
    if ((!is_arm && !is_set) || (is_arm && count != 7) || (is_set && count != 8) ||
        !parse_nonnegative(args[6], &a_frame) || (is_set && !parse_nonnegative(args[7], &b_frame))) {
        send_error(playback, id, "INVALID_COMMAND", "Expected set-ab-loop with arm <aFrame> or set <aFrame> <bFrame>");
        return;
    }
    if (!playback->ab_loop || playback->processing || playback->file_sequence
#ifdef G_OS_WIN32
        || playback->dsd
#endif
        ) {
        send_error(playback, id, "AB_LOOP_UNSUPPORTED", "A-B loop is supported only on single-source unprocessed PCM playback");
        return;
    }
    if (playback->next_range < playback->plan.count) {
        send_error(playback, id, "AB_LOOP_BUSY", "Clear queued track continuations before enabling A-B loop");
        return;
    }
    update_position(playback);
    still_ab_loop_set_duration(playback->ab_loop, playback->duration_ns);
    const gchar *code = "AB_LOOP_RANGE";
    const gchar *message = "The A-B loop command was rejected";
    if (!still_ab_loop_set(playback->ab_loop, (guint64) command_seq, is_set,
                           (guint64) a_frame, (guint64) b_frame, &code, &message)) {
        send_error(playback, id, code, message);
        return;
    }
    playback->ab_last_command_seq = (guint64) command_seq;
    send_state_at_position(playback, id);
}

static void
handle_clear_ab_loop(Playback *playback, gint64 id, gchar **args)
{
    gint64 token = 0, epoch = 0, command_seq = 0;
    if (!parse_nonnegative(args[2], &token) || token == 0 ||
        !parse_nonnegative(args[3], &epoch) || epoch == 0 ||
        !parse_nonnegative(args[4], &command_seq) || command_seq == 0) {
        send_error(playback, id, "INVALID_COMMAND", "A valid token, epoch, and commandSeq are required");
        return;
    }
    if (!holds_output(playback)) {
        send_error(playback, id, "NO_PLAYBACK", "There is no active playback for A-B loop");
        return;
    }
    if (token != playback->token || (guint64) epoch != playback->epoch) {
        send_error(playback, id, "STALE_PLAYBACK", "The requested playback token or epoch is no longer active");
        return;
    }
    if ((guint64) command_seq <= playback->ab_last_command_seq) {
        send_error(playback, id, "STALE_COMMAND", "The A-B loop command sequence is older than the latest accepted command");
        return;
    }
    if (!playback->ab_loop
#ifdef G_OS_WIN32
        || playback->dsd
#endif
        ) {
        send_error(playback, id, "AB_LOOP_UNSUPPORTED", "A-B loop is unavailable on the current playback route");
        return;
    }
    const gchar *code = "AB_LOOP_UNSUPPORTED";
    const gchar *message = "The A-B loop could not be cleared";
    if (!still_ab_loop_clear(playback->ab_loop, (guint64) command_seq, &code, &message)) {
        send_error(playback, id, code, message);
        return;
    }
    playback->ab_last_command_seq = (guint64) command_seq;
    send_state_at_position(playback, id);
}

static void
handle_stop(Playback *playback, gint64 id)
{
    if (holds_output(playback)) {
        playback_invalidate(playback);
        if (!playback_release(playback)) {
            send_error(playback, id, "RELEASE_FAILED", "The audio sink did not close");
            return;
        }
    }
    send_state(playback, id);
}

static gboolean
handle_command(Playback *playback, const InputLine *line)
{
    gchar **args = g_strsplit(line->text, "\t", 16);
    const guint count = g_strv_length(args);
    const gchar *command = count >= 2 ? args[1] : "";
    gint64 id = 0;
    gboolean quit = FALSE;
    dispatch_terminal(playback);
    update_continuation(playback);

    if (count == 0 || !parse_nonnegative(args[0], &id) || id == 0) {
        g_printerr("Ignored GStreamer helper input without a valid request ID\n");
    } else if (line->malformed) {
        send_error(playback, id, "INVALID_COMMAND", "The request exceeded the line limit or contained a NUL byte");
    } else if (strcmp(command, "hello") == 0 && count == 2) {
        gchar *version = gst_version_string();
        gchar *quoted = json_string(version);
        wire_control(playback->wire, g_strdup_printf(
            "{\"id\":%" G_GINT64_FORMAT ",\"ok\":true,\"protocol\":1,\"gstreamerVersion\":%s,"
            "\"capabilities\":{\"signalPath\":true,\"contiguousCue\":true,\"gapless\":true,\"gaplessRefill\":true,"
            "\"precisionPolicy\":%d,\"submittedSignalPath\":%d,\"outputHealth\":%d,\"hifiAnalysis\":1,\"pcmProcessing\":%d,"
            "\"pcmFilterPlan\":%d,\"filteredScan\":%d,\"peakGuard\":%d,\"dspGapless\":%d,\"abLoop\":1,\"dsdTransport\":%d}}\n",
            id, quoted, playback->precision_supported, playback->submission_supported, playback->health_supported,
            playback->precision_supported || playback->test_exclusive_sink,
            playback->precision_supported || playback->test_exclusive_sink,
            playback->precision_supported || playback->test_exclusive_sink,
            playback->precision_supported || playback->test_exclusive_sink,
            playback->precision_supported || playback->test_exclusive_sink,
#ifdef G_OS_WIN32
            !playback->test_audio_sink
#else
            0
#endif
            ));
        g_free(quoted);
        g_free(version);
    } else if (strcmp(command, "outputs") == 0 && count == 2) {
        gchar *outputs = still_outputs_json(!playback->test_audio_sink);
        if (outputs) {
            wire_control(playback->wire, g_strdup_printf(
                "{\"id\":%" G_GINT64_FORMAT ",\"ok\":true,\"outputs\":%s}\n", id, outputs));
            g_free(outputs);
        } else {
            send_error(playback, id, "OUTPUTS_FAILED", "The audio outputs could not be enumerated");
        }
    } else if (strcmp(command, "open") == 0 && count >= 8 && count <= 15) {
        handle_open(playback, id, args, count);
    } else if (playback->teardown_failed && strcmp(command, "stop") != 0 && strcmp(command, "quit") != 0) {
        send_error(playback, id, "RELEASE_FAILED", "The audio sink did not close");
    } else if (strcmp(command, "pause") == 0 && count == 2) {
        handle_pause_resume(playback, id, FALSE);
    } else if (strcmp(command, "resume") == 0 && count == 2) {
        handle_pause_resume(playback, id, TRUE);
    } else if (strcmp(command, "seek") == 0 && (count == 3 || count == 4)) {
        handle_seek(playback, id, args[2], count == 4 ? args[3] : NULL);
    } else if (strcmp(command, "clear-next") == 0 &&
               (count == 3 || (count == 4 && strcmp(args[3], "force") == 0))) {
        handle_clear_next(playback, id, args[2], count == 4);
    } else if (strcmp(command, "set-ab-loop") == 0 && (count == 7 || count == 8)) {
        handle_set_ab_loop(playback, id, args, count);
    } else if (strcmp(command, "clear-ab-loop") == 0 && count == 5) {
        handle_clear_ab_loop(playback, id, args);
    } else if (strcmp(command, "append-files") == 0 && count == 4) {
        handle_append_files(playback, id, args[2], args[3]);
    } else if (strcmp(command, "volume") == 0 && count == 3) {
        gdouble volume;
        if (!parse_volume(args[2], &volume)) {
            send_error(playback, id, "INVALID_VOLUME", "The volume must be a finite value from zero to one");
        } else {
            if (playback->pipeline) {
                if (playback->gain) {
                    if (pcm_gain_set(playback->gain, volume) && !playback->playing)
                        playback->gain_preroll_stale = TRUE;
                } else if (playback->exact_sink_gain) {
                    g_object_set(playback->native_sink, "volume", volume, NULL);
                }
                g_object_set(playback->monitor_volume, "volume", volume, NULL);
                playback->volume = volume;
            }
            send_state(playback, id);
        }
    } else if (strcmp(command, "state") == 0 && count == 2) {
        send_state(playback, id);
    } else if ((strcmp(command, "stop") == 0 || strcmp(command, "quit") == 0) && count == 2) {
        handle_stop(playback, id);
        quit = strcmp(command, "quit") == 0;
    } else {
        send_error(playback, id, "INVALID_COMMAND", "Unrecognized command or wrong argument count");
    }
    g_strfreev(args);
    return quit;
}

int
main(int argc, char **argv)
{
    if (argc == 2 && g_str_equal(argv[1], STILL_HIFI_SCAN_ARGUMENT))
        return still_hifi_scan_main();
    const gboolean test_exclusive_capture = argc == 3 && strcmp(argv[1], "--test-exclusive-audio-capture") == 0;
    const gboolean test_exclusive_sink = test_exclusive_capture ||
        (argc == 2 && strcmp(argv[1], "--test-exclusive-audio-sink") == 0);
    const gboolean test_capture = test_exclusive_capture ||
        (argc == 3 && strcmp(argv[1], "--test-audio-capture") == 0);
    const gboolean test_audio_sink = test_capture || test_exclusive_sink ||
        (argc == 2 && strcmp(argv[1], "--test-audio-sink") == 0);
    if (argc != 1 && !test_audio_sink) {
        g_printerr("Invalid argument to still-gstreamer\n");
        return 1;
    }

#ifdef G_OS_WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1) {
        g_printerr("Could not open the GStreamer helper protocol pipes\n");
        return 1;
    }
#else
    signal(SIGPIPE, SIG_IGN);
#endif
    signal(SIGINT, interrupt_handler);
    signal(SIGTERM, interrupt_handler);

    GError *init_error = NULL;
    g_set_prgname("still-gstreamer");
    if (!gst_init_check(NULL, NULL, &init_error)) {
        g_printerr("GStreamer initialization failed: %s\n", init_error->message);
        g_error_free(init_error);
        return 1;
    }
    GST_DEBUG_CATEGORY_INIT(still_native_debug, "still-native", 0, "STILL native playback");
#ifdef G_OS_WIN32
    gchar **capture_args = test_capture ? g_win32_get_command_line() : NULL;
    if (test_capture && (!capture_args || g_strv_length(capture_args) != 3)) {
        g_strfreev(capture_args);
        return 1;
    }
    if (capture_args)
        argv = capture_args;
#endif

    /* Pipe threads may be in OS I/O at exit, so their state lives until process exit. */
    Input *input = g_new0(Input, 1);
    input->lines = g_async_queue_new();
    Wire *wire = g_new0(Wire, 1);
    g_mutex_init(&wire->lock);
    g_cond_init(&wire->changed);
    g_queue_init(&wire->controls);
    PcmFeed *feed = g_new0(PcmFeed, 1);
    g_mutex_init(&feed->lock);
    g_cond_init(&feed->changed);
    g_queue_init(&feed->samples);
    feed->wire = wire;

    g_thread_unref(g_thread_new("still-input", read_input, input));
    g_thread_unref(g_thread_new("still-wire", write_wire, wire));
    GThread *analyzer = g_thread_new("still-spectrum", pcm_analyze, feed);
    Playback playback = {
        .input = input, .wire = wire, .feed = feed, .duration_ns = -1, .stop_ns = -1,
        .test_audio_sink = test_audio_sink, .test_exclusive_sink = test_exclusive_sink,
        .test_capture = test_capture ? argv[2] : NULL
    };
    still_output_wasapi_capabilities(&playback.precision_supported, &playback.submission_supported,
                                     &playback.health_supported);

    while (!should_interrupt(&playback)) {
        consume_bus(&playback);
        update_continuation(&playback);
        dispatch_terminal(&playback);
        dispatch_spectrum(&playback);
        InputLine *line = g_async_queue_timeout_pop(input->lines, POLL_US);
        if (!line)
            continue;
        const gboolean quit = handle_command(&playback, line);
        g_free(line->text);
        g_free(line);
        if (quit)
            break;
    }

    if (holds_output(&playback))
        playback_invalidate(&playback);
    const gboolean released = playback_release(&playback);
    g_clear_pointer(&playback.final_health, gst_structure_free);
    g_mutex_lock(&feed->lock);
    feed->stopping = TRUE;
    g_cond_signal(&feed->changed);
    g_mutex_unlock(&feed->lock);
    g_thread_join(analyzer);
#ifdef G_OS_WIN32
    g_strfreev(capture_args);
#endif
    const gboolean flushed = wire_shutdown(wire);
    return released && flushed && !g_atomic_int_get(&input->failed) ? 0 : 1;
}
