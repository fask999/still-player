#ifndef STILL_GST_OUTPUT_H
#define STILL_GST_OUTPUT_H

#include <gst/audio/audio.h>
#include <gst/gst.h>

/* Caller owns the returned JSON array. */
gchar *still_outputs_json(gboolean include_platform);

gboolean still_output_uses_exact_pcm(const gchar *id);
gboolean still_output_has_exact_sink_gain(const gchar *id);
gboolean still_output_sink_has_volume(GstElement *sink);
const gchar *still_output_mode(const gchar *id);
GstStructure *still_output_endpoint_pcm(GstElement *sink);
gboolean still_output_has_precision_policy(GstElement *sink);
gboolean still_output_has_submissions(GstElement *sink);
void still_output_wasapi_capabilities(gboolean *precision, gboolean *submission, gboolean *health);
GstStructure *still_output_health(GstElement *sink);
GstStructure *still_output_submission(GstElement *sink);

/* Called once the sink has acquired the PCM. Caller owns the returned summary. */
gboolean still_output_verify_alsa_pcm(GstElement *sink, const GstAudioInfo *info,
                                      gchar **summary, GError **error);

/* The returned sink is in GST_STATE_NULL. The pipeline opens its device. */
GstElement *still_output_create(const gchar *id, GError **error);

#endif
