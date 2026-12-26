#ifndef STILL_PCM_FILTER_H
#define STILL_PCM_FILTER_H

/* Shared F64 biquad kernel. Playback and scan must call this module only.
 * State layout is section-major, then channel: for each section, for each
 * channel, two little-endian doubles (z1, z2). Stage 1 (de-emphasis) sections
 * precede Stage 3 (PEQ) sections. */

#define STILL_PCM_DEEMPH_CURVE_ID "deemph-44100-minphase-v1"
#define STILL_PCM_FILTER_MAX_CHANNELS 64
#define STILL_PCM_FILTER_MAX_BANDS 10

typedef enum {
    STILL_PCM_FILTER_PK = 1,
    STILL_PCM_FILTER_LS = 2,
    STILL_PCM_FILTER_HS = 3,
    STILL_PCM_FILTER_HP = 4, /* numerical fixture only; production plans reject it */
    STILL_PCM_FILTER_LP = 5
} StillPcmFilterType;

typedef struct {
    double b0;
    double b1;
    double b2;
    double a1;
    double a2;
} StillPcmBiquad;

typedef struct {
    double z1;
    double z2;
} StillPcmBiquadState;

void still_pcm_filter_enable_denormal_flush(void);

/* 0 on success, -1 if the section is non-finite or not strictly inside the unit circle. */
int still_pcm_filter_design_deemphasis(StillPcmBiquad *out);
int still_pcm_filter_design(StillPcmBiquad *out, int type, double sample_rate, double fc, double gain_db, double q);
int still_pcm_filter_poles_stable(const StillPcmBiquad *biquad);

void still_pcm_filter_reset(StillPcmBiquadState *states, int count);
void still_pcm_filter_process_sample(const StillPcmBiquad *biquad, StillPcmBiquadState *state, double *sample);
void still_pcm_filter_process_frame(const StillPcmBiquad *sections, int section_count,
                                    StillPcmBiquadState *states, int channels, double *interleaved);
int still_pcm_filter_state_doubles(int channels, int sections);
int still_pcm_filter_export_state(const StillPcmBiquadState *states, int count, double *out);
int still_pcm_filter_import_state(StillPcmBiquadState *states, int count, const double *in);

#endif
