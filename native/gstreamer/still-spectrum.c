#include "still-spectrum.h"

#include <math.h>
#include <string.h>

#define FFT_SIZE STILL_SPECTRUM_FRAMES
#define FFT_BINS (FFT_SIZE / 2 + 1)
#define FLOOR_DBFS (-100.0)
#define MAX_DBFS 60.0

struct StillSpectrum {
    guint bit_reverse[FFT_SIZE];
    gdouble window[FFT_SIZE];
    gdouble twiddle_real[FFT_SIZE / 2];
    gdouble twiddle_imag[FFT_SIZE / 2];
    gdouble real[FFT_SIZE];
    gdouble imag[FFT_SIZE];
    gdouble power[FFT_BINS];
    gdouble window_energy;
};

StillSpectrum *
still_spectrum_new(void)
{
    StillSpectrum *spectrum = g_new0(StillSpectrum, 1);

    for (guint i = 0; i < FFT_SIZE; i++) {
        const gdouble phase = 2.0 * G_PI * i / FFT_SIZE;
        guint reversed = 0;

        for (guint source = i, remaining = FFT_SIZE; remaining > 1; remaining >>= 1) {
            reversed = (reversed << 1) | (source & 1);
            source >>= 1;
        }
        spectrum->bit_reverse[i] = reversed;
        spectrum->window[i] = 0.5 - 0.5 * cos(phase);
        spectrum->window_energy += spectrum->window[i] * spectrum->window[i];
        if (i < FFT_SIZE / 2) {
            spectrum->twiddle_real[i] = cos(phase);
            spectrum->twiddle_imag[i] = -sin(phase);
        }
    }
    return spectrum;
}

void
still_spectrum_free(StillSpectrum *spectrum)
{
    g_free(spectrum);
}

static gboolean
channel_power(StillSpectrum *spectrum, const gfloat *pcm, guint channels, guint channel)
{
    for (guint i = 0; i < FFT_SIZE; i++) {
        const gfloat value = pcm[i * channels + channel];
        if (!isfinite(value))
            return FALSE;
        spectrum->real[spectrum->bit_reverse[i]] = value * spectrum->window[i];
    }
    memset(spectrum->imag, 0, sizeof(spectrum->imag));

    for (guint width = 2; width <= FFT_SIZE; width <<= 1) {
        const guint half = width / 2;
        const guint step = FFT_SIZE / width;

        for (guint i = 0; i < FFT_SIZE; i += width) {
            for (guint j = 0; j < half; j++) {
                const guint a = i + j;
                const guint b = a + half;
                const gdouble wr = spectrum->twiddle_real[j * step];
                const gdouble wi = spectrum->twiddle_imag[j * step];
                const gdouble real = wr * spectrum->real[b] - wi * spectrum->imag[b];
                const gdouble imag = wr * spectrum->imag[b] + wi * spectrum->real[b];

                spectrum->real[b] = spectrum->real[a] - real;
                spectrum->imag[b] = spectrum->imag[a] - imag;
                spectrum->real[a] += real;
                spectrum->imag[a] += imag;
            }
        }
    }

    for (guint i = 1; i < FFT_BINS; i++) {
        const gdouble real = spectrum->real[i];
        const gdouble imag = spectrum->imag[i];
        const gdouble sides = i == FFT_SIZE / 2 ? 1.0 : 2.0;
        spectrum->power[i] += sides * (real * real + imag * imag);
    }
    return TRUE;
}

gboolean
still_spectrum_measure(StillSpectrum *spectrum, const gfloat *pcm,
                       guint sample_rate, guint channels,
                       StillSpectrumBand bands[STILL_SPECTRUM_BANDS])
{
    gdouble integrated[STILL_SPECTRUM_BANDS] = { 0 };
    gdouble upper_edges[STILL_SPECTRUM_BANDS];
    const gdouble high = MIN(20000.0, sample_rate / 2.0);
    const gdouble normalizer = FFT_SIZE * spectrum->window_energy * channels;
    guint band = 0;

    memset(bands, 0, sizeof(*bands) * STILL_SPECTRUM_BANDS);
    if (sample_rate < STILL_SPECTRUM_MIN_RATE || sample_rate > STILL_SPECTRUM_MAX_RATE ||
        channels < 1 || channels > STILL_SPECTRUM_MAX_CHANNELS)
        return FALSE;

    memset(spectrum->power, 0, sizeof(spectrum->power));
    for (guint channel = 0; channel < channels; channel++) {
        if (!channel_power(spectrum, pcm, channels, channel))
            return FALSE;
    }

    for (guint i = 0; i < STILL_SPECTRUM_BANDS - 1; i++)
        upper_edges[i] = 20.0 * pow(high / 20.0, (i + 1.0) / STILL_SPECTRUM_BANDS);
    upper_edges[STILL_SPECTRUM_BANDS - 1] = high;

    for (guint bin = 1; bin < FFT_BINS; bin++) {
        const gdouble hz = (gdouble) bin * sample_rate / FFT_SIZE;

        if (hz < 20.0)
            continue;
        if (hz > high)
            break;
        while (band < STILL_SPECTRUM_BANDS - 1 && hz >= upper_edges[band])
            band++;
        bands[band].has_bins = TRUE;
        integrated[band] += spectrum->power[bin] / normalizer;
    }

    for (guint i = 0; i < STILL_SPECTRUM_BANDS; i++) {
        if (bands[i].has_bins) {
            const gdouble dbfs = 10.0 * log10(MAX(1.0e-10, integrated[i]));

            if (!isfinite(dbfs) || dbfs > MAX_DBFS)
                return FALSE;
            bands[i].dbfs = MAX(FLOOR_DBFS, dbfs);
        }
    }
    return TRUE;
}
