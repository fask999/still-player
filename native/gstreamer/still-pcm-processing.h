#ifndef STILL_PCM_PROCESSING_H
#define STILL_PCM_PROCESSING_H

#include <gst/gst.h>
#include "still-pcm-filter.h"

typedef enum {
    STILL_PCM_LOUDNESS_OFF,
    STILL_PCM_LOUDNESS_TRACK,
    STILL_PCM_LOUDNESS_ALBUM
} StillPcmLoudness;

typedef struct {
    gchar *device_id;
    guint source_rate;
    guint target_rate; /* zero leaves the source rate unlocked */
    StillPcmLoudness loudness;
    gdouble gain;
    gdouble ceiling_dbtp;
    gdouble measured_dbtp;
    gboolean filter_plan;
    gboolean silent_peak;
    gboolean has_deemphasis;
    gchar *deemphasis_id;
    gchar *peq_spec;
    gchar *plan_digest;
    gdouble preamp_db;
    StillPcmBiquad deemphasis;
    StillPcmBiquad peq[STILL_PCM_FILTER_MAX_BANDS];
    gint peq_count;
} StillPcmPlan;

typedef struct {
    guint source_rate;
    guint output_rate;
    guint source_valid_bits;
    guint endpoint_valid_bits;
    guint64 source_frames;
    guint64 source_full_scale_samples;
    guint64 source_over_full_scale_samples;
    guint64 processed_frames;
    guint64 pre_gain_over_full_scale_samples;
    guint64 output_over_full_scale_samples;
    gdouble pre_gain_sample_peak;
    gdouble output_sample_peak;
    gboolean source_floating;
    gboolean range_matched;
    gboolean src_applied;
    gboolean gain_applied;
    gboolean endpoint_verified;
    gboolean deemphasis_applied;
    gboolean peq_applied;
    gboolean peak_guard_active;
    guint64 warmup_dropped_frames;
} StillPcmStats;

typedef struct StillPcmProcessing StillPcmProcessing;
typedef GstStructure *(*StillPcmEndpointRead)(GstElement *sink);

/* The destination must be initially zeroed. It owns the parsed device ID. */
gboolean still_pcm_plan_parse(const gchar *wire, StillPcmPlan *plan, GError **error);
void still_pcm_plan_clear(StillPcmPlan *plan);
const gchar *still_pcm_error_code(const GError *error);

/* Link queue -> still_pcm_processing_element -> native_sink with no other
 * converter or resampler. The caller has already selected the sink and set the
 * user's precision policy. The DSP branch uses the P0 floating transport while
 * this module independently enforces the original precision on actual open.
 * A NULL endpoint reader is reserved for the isolated file or fake test sink. */
StillPcmProcessing *still_pcm_processing_new(const StillPcmPlan *plan, const gchar *selected_device_id,
                                              gboolean preserve, guint verified_source_valid_bits,
                                              GstElement *native_sink, StillPcmEndpointRead endpoint_read,
                                              GError **error);
GstElement *still_pcm_processing_element(StillPcmProcessing *processing); /* borrowed */

/* Optional source header hint, only after the media witness is pinned and
 * before starting the pipeline. A zero hint uses the decoded precision. */
void still_pcm_processing_set_source_valid_bits(StillPcmProcessing *processing, guint valid_bits);

/* Set before preroll if the evidence or output requires a specific range.
 * Only the matching downstream TIME segment may pass audible samples.
 * Activation by another segment requires a new matching plan/evidence. */
void still_pcm_processing_expect_range(StillPcmProcessing *processing, gint64 start_ns, gint64 stop_ns);
/* Same-rate Plan v2 only. Wire is the decoded ASCII checkpoint, not a second base64 layer. */
gboolean still_pcm_processing_set_checkpoint(StillPcmProcessing *processing, const gchar *wire, GError **error);
gboolean still_pcm_processing_can_shorten(StillPcmProcessing *processing, gint64 stop_ns);
gboolean still_pcm_processing_shorten_range(StillPcmProcessing *processing, gint64 stop_ns);
void still_pcm_processing_snapshot(StillPcmProcessing *processing, StillPcmStats *stats);
void still_pcm_processing_free(StillPcmProcessing *processing); /* after pipeline is stopped */

#endif
