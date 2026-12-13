#ifndef STILL_SPECTRUM_H
#define STILL_SPECTRUM_H

#include <glib.h>

#define STILL_SPECTRUM_FRAMES 4096
#define STILL_SPECTRUM_BANDS 48
#define STILL_SPECTRUM_MAX_CHANNELS 32
#define STILL_SPECTRUM_MIN_RATE 8000
#define STILL_SPECTRUM_MAX_RATE 768000

typedef struct StillSpectrum StillSpectrum;

typedef struct {
    gboolean has_bins;
    gdouble dbfs;
} StillSpectrumBand;

StillSpectrum *still_spectrum_new(void);
void still_spectrum_free(StillSpectrum *spectrum);
gboolean still_spectrum_measure(StillSpectrum *spectrum, const gfloat *pcm,
                                guint sample_rate, guint channels,
                                StillSpectrumBand bands[STILL_SPECTRUM_BANDS]);

#endif
