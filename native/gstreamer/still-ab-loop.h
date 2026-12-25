#ifndef STILL_AB_LOOP_H
#define STILL_AB_LOOP_H

#include <gst/gst.h>

typedef enum {
    STILL_AB_LOOP_OFF = 0,
    STILL_AB_LOOP_MARKED,
    STILL_AB_LOOP_PREPARING,
    STILL_AB_LOOP_ACTIVE,
    STILL_AB_LOOP_CLEARING
} StillAbLoopPhase;

typedef struct {
    StillAbLoopPhase phase;
    guint64 command_seq;
    gboolean has_a;
    gboolean has_b;
    gboolean has_logical;
    gboolean has_commit;
    guint64 a_frame;
    guint64 b_frame;
    guint64 crossfade_frames;
    guint64 effective_period_frames;
    guint64 logical_frame;
    guint64 output_frames;
    guint64 commit_frame;
    guint32 sample_rate;
    const gchar *last_error_code;
} StillAbLoopSnapshot;

typedef struct _StillAbLoop StillAbLoop;

#define STILL_TYPE_AB_LOOP (still_ab_loop_get_type())
GType still_ab_loop_get_type(void);

GstElement *still_ab_loop_new(void);

void still_ab_loop_configure(StillAbLoop *self, const gchar *uri, const gchar *witness,
                             gint64 range_start_ns, gint64 range_stop_ns, gint64 duration_ns);
void still_ab_loop_set_duration(StillAbLoop *self, gint64 duration_ns);

gboolean still_ab_loop_set(StillAbLoop *self, guint64 command_seq, gboolean has_b,
                           guint64 a_frame, guint64 b_frame,
                           const gchar **error_code, const gchar **error_message);

gboolean still_ab_loop_clear(StillAbLoop *self, guint64 command_seq,
                             const gchar **error_code, const gchar **error_message);

void still_ab_loop_reset(StillAbLoop *self, gboolean keep_seq);
void still_ab_loop_prepare_stop(StillAbLoop *self);

gboolean still_ab_loop_position_ns(StillAbLoop *self, gint64 sink_position_ns, gint64 *logical_ns);
void still_ab_loop_snapshot(StillAbLoop *self, StillAbLoopSnapshot *out);
const gchar *still_ab_loop_phase_name(StillAbLoopPhase phase);

#endif
