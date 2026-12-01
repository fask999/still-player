#ifndef STILL_GST_MEDIA_SOURCE_H
#define STILL_GST_MEDIA_SOURCE_H

#include <gst/gst.h>
#include <gst/audio/audio.h>

#define STILL_MEDIA_WINDOW 17

typedef struct {
  gint64 token;
  const gchar *uri;
  const gchar *witness;
} StillMediaEntry;

typedef struct _StillMediaSequence StillMediaSequence;

typedef enum {
  STILL_MEDIA_PCM_UNKNOWN,
  STILL_MEDIA_PCM_WAVE,
  STILL_MEDIA_PCM_FLOAT,
  STILL_MEDIA_PCM_FLAC
} StillMediaPcmFormat;

typedef struct {
  StillMediaPcmFormat format;
  guint rate;
  guint channels;
  guint valid_bits;
  guint container_bits;
  guint channel_mask;
  guint64 frames;
} StillMediaPcm;

gboolean still_media_source_bind(GstElement *pipeline, const gchar *uri,
    const gchar *file_witness, StillMediaPcm *pcm, GError **error);
gboolean still_media_pcm_matches(const StillMediaPcm *pcm, const GstAudioInfo *decoded);

/* The pipeline owns the sequence. Entries are copied; each file is opened
 * and identity-checked before a source URI can enter the decoder. */
StillMediaSequence *still_media_sequence_bind(GstElement *pipeline,
    const StillMediaEntry *entries, guint count, StillMediaPcm *pcm, GError **error);

gboolean still_media_sequence_entry(StillMediaSequence *sequence, guint index,
    StillMediaEntry *entry, gint64 *duration_ns);

gboolean still_media_sequence_append(StillMediaSequence *sequence, guint current_index,
    gint64 tail_token, const StillMediaEntry *entries, guint count);

/* False means playbin can already be decoding a future track, requiring a
 * fresh pipeline to apply the cancellation to the logical current track. */
gboolean still_media_sequence_cancel(StillMediaSequence *sequence, guint current_index);

#endif
