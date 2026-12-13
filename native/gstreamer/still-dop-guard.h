#ifndef STILL_DOP_GUARD_H
#define STILL_DOP_GUARD_H

#include <gst/gst.h>

G_BEGIN_DECLS

typedef enum {
  STILL_DOP_GUARD_ENCODED = 1,
  STILL_DOP_GUARD_MALFORMED = 2
} StillDopGuardError;

#define STILL_DOP_GUARD_ERROR (still_dop_guard_error_quark())
GQuark still_dop_guard_error_quark(void);

/* Pre-decode rejection on platforms without the native DSD transport. A
 * verified caller can pass the first 16 bytes from its own pinned file. */
gboolean still_dop_guard_is_dsd_source(const gchar *path_utf8,
    const guint8 *header, gsize size);

/* Insert directly after raw decoding and before any caps conversion, segment
 * trimming, channel mapping, saving, analysis, preview, or output DSP. Uses
 * unchanged buffers and preserves caps, segments and timestamps. A confirmed
 * or sufficiently suspicious carrier terminates the stream with this domain. */
GstElement *still_dop_guard_new(void);

G_END_DECLS

#endif
