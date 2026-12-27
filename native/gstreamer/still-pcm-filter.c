#include "still-pcm-filter.h"

#include <math.h>
#ifdef _WIN32
#include <float.h>
#endif

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

static int finite_double(double value)
{
    return value == value && value - value == 0.0;
}

void still_pcm_filter_enable_denormal_flush(void)
{
#ifdef _WIN32
    unsigned int prev_fp = 0;
    (void)_controlfp_s(&prev_fp, _DN_FLUSH, _MCW_DN);
#endif
}

int still_pcm_filter_poles_stable(const StillPcmBiquad *biquad)
{
    if (!biquad || !finite_double(biquad->b0) || !finite_double(biquad->b1) || !finite_double(biquad->b2) ||
        !finite_double(biquad->a1) || !finite_double(biquad->a2))
        return 0;
    if (!(fabs(biquad->a2) < 1.0 - 1e-6))
        return 0;
    if (!(fabs(biquad->a1) < 1.0 + biquad->a2 - 1e-6))
        return 0;
    return 1;
}

static int normalize_biquad(StillPcmBiquad *out, double b0, double b1, double b2, double a0, double a1, double a2)
{
    if (!out || !finite_double(a0) || a0 == 0.0)
        return -1;
    out->b0 = b0 / a0;
    out->b1 = b1 / a0;
    out->b2 = b2 / a0;
    out->a1 = a1 / a0;
    out->a2 = a2 / a0;
    return still_pcm_filter_poles_stable(out) ? 0 : -1;
}

static int design_shelf(StillPcmBiquad *out, int high, double sample_rate, double fc, double gain_db, double alpha)
{
    const double amplitude = pow(10.0, gain_db / 40.0);
    const double w0 = 2.0 * M_PI * fc / sample_rate;
    const double cosine = cos(w0);
    const double root = 2.0 * sqrt(amplitude) * alpha;
    double b0, b1, b2, a0, a1, a2;
    if (!finite_double(amplitude) || !finite_double(alpha) || alpha < 0.0)
        return -1;
    if (high) {
        b0 = amplitude * ((amplitude + 1.0) + (amplitude - 1.0) * cosine + root);
        b1 = -2.0 * amplitude * ((amplitude - 1.0) + (amplitude + 1.0) * cosine);
        b2 = amplitude * ((amplitude + 1.0) + (amplitude - 1.0) * cosine - root);
        a0 = (amplitude + 1.0) - (amplitude - 1.0) * cosine + root;
        a1 = 2.0 * ((amplitude - 1.0) - (amplitude + 1.0) * cosine);
        a2 = (amplitude + 1.0) - (amplitude - 1.0) * cosine - root;
    } else {
        b0 = amplitude * ((amplitude + 1.0) - (amplitude - 1.0) * cosine + root);
        b1 = 2.0 * amplitude * ((amplitude - 1.0) - (amplitude + 1.0) * cosine);
        b2 = amplitude * ((amplitude + 1.0) - (amplitude - 1.0) * cosine - root);
        a0 = (amplitude + 1.0) + (amplitude - 1.0) * cosine + root;
        a1 = -2.0 * ((amplitude - 1.0) + (amplitude + 1.0) * cosine);
        a2 = (amplitude + 1.0) + (amplitude - 1.0) * cosine - root;
    }
    return normalize_biquad(out, b0, b1, b2, a0, a1, a2);
}

int still_pcm_filter_design_deemphasis(StillPcmBiquad *out)
{
    const double sample_rate = 44100.0;
    const double fc = 5283.0;
    const double gain_db = -9.477;
    const double slope = 0.4845;
    const double amplitude = pow(10.0, gain_db / 40.0);
    const double w0 = 2.0 * M_PI * fc / sample_rate;
    const double alpha = sin(w0) / 2.0 * sqrt((amplitude + 1.0 / amplitude) * (1.0 / slope - 1.0) + 2.0);
    double dc_num;
    double dc_den;
    if (!out || design_shelf(out, 1, sample_rate, fc, gain_db, alpha) != 0)
        return -1;
    dc_num = out->b0 + out->b1 + out->b2;
    dc_den = 1.0 + out->a1 + out->a2;
    if (!finite_double(dc_num) || !finite_double(dc_den) || dc_num == 0.0 || dc_den == 0.0)
        return -1;
    /* Cookbook high-shelf is unity at DC. Force that identity so the frozen curve cannot drift. */
    {
        const double scale = dc_den / dc_num;
        out->b0 *= scale;
        out->b1 *= scale;
        out->b2 *= scale;
    }
    return still_pcm_filter_poles_stable(out) && fabs((out->b0 + out->b1 + out->b2) / (1.0 + out->a1 + out->a2) - 1.0) <= 1e-12
        ? 0 : -1;
}

int still_pcm_filter_design(StillPcmBiquad *out, int type, double sample_rate, double fc, double gain_db, double q)
{
    double w0, cosine, sine, alpha, amplitude, a0;
    if (!out || !finite_double(sample_rate) || sample_rate < 8000.0 || sample_rate > 768000.0 ||
        !finite_double(fc) || !finite_double(q) || q <= 0.0 || fc <= 0.0 || fc >= sample_rate * 0.5)
        return -1;
    w0 = 2.0 * M_PI * fc / sample_rate;
    cosine = cos(w0);
    sine = sin(w0);
    alpha = sine / (2.0 * q);
    if (type == STILL_PCM_FILTER_PK) {
        if (!finite_double(gain_db))
            return -1;
        amplitude = pow(10.0, gain_db / 40.0);
        return normalize_biquad(out,
            1.0 + alpha * amplitude, -2.0 * cosine, 1.0 - alpha * amplitude,
            1.0 + alpha / amplitude, -2.0 * cosine, 1.0 - alpha / amplitude);
    }
    if (type == STILL_PCM_FILTER_LS || type == STILL_PCM_FILTER_HS) {
        if (!finite_double(gain_db))
            return -1;
        return design_shelf(out, type == STILL_PCM_FILTER_HS, sample_rate, fc, gain_db, alpha);
    }
    if (type == STILL_PCM_FILTER_HP || type == STILL_PCM_FILTER_LP) {
        a0 = 1.0 + alpha;
        if (type == STILL_PCM_FILTER_HP) {
            const double head = (1.0 + cosine) / 2.0;
            return normalize_biquad(out, head, -(1.0 + cosine), head, a0, -2.0 * cosine, 1.0 - alpha);
        }
        {
            const double head = (1.0 - cosine) / 2.0;
            return normalize_biquad(out, head, 1.0 - cosine, head, a0, -2.0 * cosine, 1.0 - alpha);
        }
    }
    return -1;
}

void still_pcm_filter_reset(StillPcmBiquadState *states, int count)
{
    int index;
    if (!states || count <= 0)
        return;
    for (index = 0; index < count; ++index)
        states[index] = (StillPcmBiquadState) {0.0, 0.0};
}

void still_pcm_filter_process_sample(const StillPcmBiquad *biquad, StillPcmBiquadState *state, double *sample)
{
    const double input = *sample;
    const double output = biquad->b0 * input + state->z1;
    state->z1 = biquad->b1 * input - biquad->a1 * output + state->z2;
    state->z2 = biquad->b2 * input - biquad->a2 * output;
    *sample = output;
}

void still_pcm_filter_process_frame(const StillPcmBiquad *sections, int section_count,
                                    StillPcmBiquadState *states, int channels, double *interleaved)
{
    int channel, section;
    if (!interleaved || channels <= 0 || section_count <= 0 || !sections || !states)
        return;
    for (channel = 0; channel < channels; ++channel) {
        double sample = interleaved[channel];
        for (section = 0; section < section_count; ++section) {
            still_pcm_filter_process_sample(&sections[section],
                &states[(section * channels) + channel], &sample);
        }
        interleaved[channel] = sample;
    }
}

int still_pcm_filter_state_doubles(int channels, int sections)
{
    if (channels <= 0 || sections < 0 || channels > STILL_PCM_FILTER_MAX_CHANNELS ||
        sections > 1 + STILL_PCM_FILTER_MAX_BANDS)
        return -1;
    return channels * sections * 2;
}

int still_pcm_filter_export_state(const StillPcmBiquadState *states, int count, double *out)
{
    int index;
    if (!out || count < 0 || (count > 0 && !states))
        return -1;
    for (index = 0; index < count; ++index) {
        if (!finite_double(states[index].z1) || !finite_double(states[index].z2))
            return -1;
        out[index * 2] = states[index].z1;
        out[index * 2 + 1] = states[index].z2;
    }
    return 0;
}

int still_pcm_filter_import_state(StillPcmBiquadState *states, int count, const double *in)
{
    int index;
    if (!states || count < 0 || (count > 0 && !in))
        return -1;
    for (index = 0; index < count; ++index) {
        const double z1 = in[index * 2];
        const double z2 = in[index * 2 + 1];
        if (!finite_double(z1) || !finite_double(z2))
            return -1;
        states[index].z1 = z1;
        states[index].z2 = z2;
    }
    return 0;
}
