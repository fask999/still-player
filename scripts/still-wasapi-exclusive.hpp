/* SPDX-License-Identifier: LGPL-2.1-or-later */
#pragma once

#include <array>
#include <atomic>
#include <cmath>
#include <cstring>
#include <float.h>
#include <gst/audio/audio.h>
#include <windows.h>
#include <audioclient.h>

#define STILL_WASAPI_EXACT_CAPS "audio/x-raw, " \
    "format=(string){ U8, S8, S16LE, S18LE, S20LE, S20_32LE, S24LE, S24_32LE, S32LE, F32LE, F64LE }, " \
    "layout=(string)interleaved, rate=(int)[1,MAX], channels=(int)[1,18]"

struct StillWasapiLayout
{
  DWORD mask = 0;
  guint channels = 0;
  bool legacy = false;
  bool mono = false;
  std::array<guint, 18> source_order = {};
};

struct StillWasapiPacking
{
  GstAudioFormat source_format = GST_AUDIO_FORMAT_UNKNOWN;
  guint source_bits = 0;
  guint source_padding_bits = 0;
  guint source_bytes = 0;
  guint source_channels = 0;
  guint endpoint_bytes = 0;
  guint endpoint_valid_bits = 0;
  bool source_floating = false;
  bool endpoint_floating = false;
  bool direct_copy = false;
  StillWasapiLayout layout;
};

struct StillWasapiFormat
{
  WAVEFORMATEXTENSIBLE wave = {};
  StillWasapiPacking packing;
};

struct StillWasapiGainRamp
{
  double current = 1.0;
  double start = 1.0;
  double target = 1.0;
  guint pos = 0;
  guint total = 0;
  guint ramp_frames = 720;
  bool active = false;
  bool initialized = false;
  guint64 prng = 0x9E3779B97F4A7C15ULL;

  void Init (double initial_gain, DWORD rate)
  {
    const double clamped = std::isfinite (initial_gain) ?
        CLAMP (initial_gain, 0.0, 1.0) : 0.0;
    current = clamped;
    start = clamped;
    target = clamped;
    pos = 0;
    total = 0;
    ramp_frames = rate > 0 ?
        CLAMP (static_cast<guint> ((static_cast<guint64> (rate) * 15) / 1000),
            64u, 4096u) : 720u;
    active = false;
    initialized = true;
  }

  void SetTarget (double new_target)
  {
    const double clamped = std::isfinite (new_target) ?
        CLAMP (new_target, 0.0, 1.0) : 0.0;
    if (!initialized) {
      Init (clamped, 48000);
      return;
    }
    if (std::abs (clamped - target) > 1e-12) {
      start = current;
      target = clamped;
      pos = 0;
      total = ramp_frames > 0 ? ramp_frames : 720u;
      active = (std::abs (target - start) > 1e-12);
      if (!active)
        current = target;
    }
  }

  bool IsSettledSilent () const
  {
    return !active && current == 0.0 && target == 0.0;
  }

  bool IsSettledUnity () const
  {
    return !active && current == 1.0 && target == 1.0;
  }

  double NextTPDF ()
  {
    const double first = NextUniform ();
    return first - NextUniform ();
  }

private:
  double NextUniform ()
  {
    guint64 x = prng;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    prng = x;
    const guint64 y = x * 0x2545F4914F6CDD1DULL;
    return static_cast<double> (y >> 11) * (1.0 / 9007199254740992.0);
  }
};

struct StillWasapiScopedFpControl
{
  unsigned int saved = 0;
  bool ok = false;

  StillWasapiScopedFpControl ()
  {
    unsigned int unused = 0;
    ok = (_controlfp_s (&saved, 0, 0) == 0) &&
        (_controlfp_s (&unused, _DN_FLUSH, _MCW_DN | _MCW_RC) == 0);
  }

  ~StillWasapiScopedFpControl ()
  {
    if (ok) {
      unsigned int unused = 0;
      _controlfp_s (&unused, saved, _MCW_DN | _MCW_RC);
    }
  }
};

enum class StillWasapiQuantization : guint
{
  None, IntegerNarrowing, FloatNarrowing, FloatToInteger, Gain, Silence
};

static inline const char *
still_wasapi_quantization_name (StillWasapiQuantization kind)
{
  switch (kind) {
    case StillWasapiQuantization::IntegerNarrowing: return "integer-narrowing";
    case StillWasapiQuantization::FloatNarrowing: return "float-narrowing";
    case StillWasapiQuantization::FloatToInteger: return "float-to-integer";
    case StillWasapiQuantization::Gain: return "gain";
    case StillWasapiQuantization::Silence: return "silence";
    default: return "none";
  }
}

static inline StillWasapiQuantization
still_wasapi_precision_loss (const StillWasapiPacking &pack)
{
  if (pack.source_floating && !pack.endpoint_floating)
    return StillWasapiQuantization::FloatToInteger;
  if (pack.source_floating && pack.source_bits > pack.endpoint_valid_bits)
    return StillWasapiQuantization::FloatNarrowing;
  if (!pack.source_floating && pack.source_bits > pack.endpoint_valid_bits)
    return StillWasapiQuantization::IntegerNarrowing;
  return StillWasapiQuantization::None;
}

static inline guint64
still_wasapi_qpc ()
{
  LARGE_INTEGER tick = {};
  QueryPerformanceCounter (&tick);
  return static_cast<guint64> (tick.QuadPart);
}

static inline GstStructure *
still_wasapi_endpoint_pcm (const StillWasapiFormat &format, guint64 generation)
{
  const auto &wave = format.wave;
  const auto &base = wave.Format;
  const gint width = base.wBitsPerSample;
  const gint depth = base.wFormatTag == WAVE_FORMAT_EXTENSIBLE ?
      wave.Samples.wValidBitsPerSample : width;
  gchar name[24];
  if (width != depth)
    g_snprintf (name, sizeof (name), "S%d_%dLE", depth, width);
  else if (width == 8)
    g_strlcpy (name, "U8", sizeof (name));
  else
    g_snprintf (name, sizeof (name), "%c%dLE",
        format.packing.endpoint_floating ? 'F' : 'S', width);

  return gst_structure_new ("still-endpoint-pcm",
      "format", G_TYPE_STRING, name,
      "sampleRate", G_TYPE_INT, static_cast<gint> (base.nSamplesPerSec),
      "channels", G_TYPE_INT, static_cast<gint> (base.nChannels),
      "bitsPerSample", G_TYPE_INT, depth,
      "containerBits", G_TYPE_INT, width,
      "layout", G_TYPE_STRING, "interleaved",
      "channel-mask", G_TYPE_UINT, static_cast<guint> (format.packing.layout.mask),
      "precision-loss", G_TYPE_STRING,
          still_wasapi_quantization_name (still_wasapi_precision_loss (format.packing)),
      "generation", G_TYPE_UINT64, generation, nullptr);
}

static inline bool
still_wasapi_describe_source (const GstAudioInfo &info, StillWasapiPacking &pack)
{
  if (GST_AUDIO_INFO_LAYOUT (&info) != GST_AUDIO_LAYOUT_INTERLEAVED ||
      GST_AUDIO_INFO_RATE (&info) <= 0 || GST_AUDIO_INFO_CHANNELS (&info) <= 0 ||
      GST_AUDIO_INFO_CHANNELS (&info) > static_cast<gint> (pack.layout.source_order.size ()))
    return false;

  auto format = GST_AUDIO_INFO_FORMAT (&info);
  switch (format) {
    case GST_AUDIO_FORMAT_U8:
    case GST_AUDIO_FORMAT_S8:
    case GST_AUDIO_FORMAT_S16LE:
    case GST_AUDIO_FORMAT_S18LE:
    case GST_AUDIO_FORMAT_S20LE:
    case GST_AUDIO_FORMAT_S20_32LE:
    case GST_AUDIO_FORMAT_S24LE:
    case GST_AUDIO_FORMAT_S24_32LE:
    case GST_AUDIO_FORMAT_S32LE:
    case GST_AUDIO_FORMAT_F32LE:
    case GST_AUDIO_FORMAT_F64LE:
      break;
    default:
      return false;
  }

  pack.source_format = format;
  pack.source_bits = GST_AUDIO_INFO_DEPTH (&info);
  pack.source_bytes = GST_AUDIO_INFO_WIDTH (&info) / 8;
  pack.source_channels = GST_AUDIO_INFO_CHANNELS (&info);
  pack.source_floating = GST_AUDIO_INFO_IS_FLOAT (&info);
  pack.endpoint_floating = pack.source_floating;
  return GST_AUDIO_INFO_BPF (&info) ==
      static_cast<gint> (pack.source_bytes * pack.source_channels);
}

static inline HRESULT
still_wasapi_make_wave (DWORD rate, WORD bits, WORD valid_bits,
    bool extensible, StillWasapiFormat &format)
{
  auto &pack = format.packing;
  auto &wave = format.wave;
  auto &base = wave.Format;
  const auto alignment = (bits / 8) * pack.layout.channels;
  if (rate == 0 || bits == 0 || bits % 8 != 0 || valid_bits == 0 ||
      valid_bits > bits ||
      (pack.endpoint_floating && valid_bits != bits) ||
      alignment == 0 || alignment > G_MAXUINT16 ||
      static_cast<guint64> (rate) * alignment > G_MAXUINT32 ||
      (!extensible && (!pack.layout.legacy || pack.layout.mask == 0 || valid_bits != bits)))
    return AUDCLNT_E_UNSUPPORTED_FORMAT;

  wave = {};
  base.wFormatTag = extensible ? WAVE_FORMAT_EXTENSIBLE :
      (pack.endpoint_floating ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM);
  base.nChannels = static_cast<WORD> (pack.layout.channels);
  base.nSamplesPerSec = rate;
  base.nBlockAlign = static_cast<WORD> (alignment);
  base.nAvgBytesPerSec = rate * alignment;
  base.wBitsPerSample = bits;
  if (extensible) {
    base.cbSize = sizeof (WAVEFORMATEXTENSIBLE) - sizeof (WAVEFORMATEX);
    wave.Samples.wValidBitsPerSample = valid_bits;
    wave.dwChannelMask = pack.layout.mask;
    wave.SubFormat = { static_cast<ULONG> (pack.endpoint_floating ? WAVE_FORMAT_IEEE_FLOAT :
        WAVE_FORMAT_PCM), 0, 0x0010, { 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71 } };
  }

  pack.endpoint_bytes = bits / 8;
  pack.endpoint_valid_bits = valid_bits;
  pack.direct_copy = pack.source_bytes == pack.endpoint_bytes &&
      pack.source_floating == pack.endpoint_floating &&
      (pack.source_floating || (pack.source_bits == bits && valid_bits == bits)) &&
      pack.source_channels == pack.layout.channels &&
      pack.source_format != GST_AUDIO_FORMAT_S8;
  for (guint i = 0; i < pack.layout.channels; ++i)
    pack.direct_copy = pack.direct_copy && pack.layout.source_order[i] == i;
  return S_OK;
}

template <typename OpenCandidate>
static inline HRESULT
still_wasapi_select_format (const GstAudioInfo &info,
    const StillWasapiLayout &layout, guint source_valid_bits, bool compatible,
    StillWasapiFormat &format, OpenCandidate open)
{
  if (!still_wasapi_describe_source (info, format.packing) ||
      layout.channels == 0 || layout.channels > layout.source_order.size ())
    return AUDCLNT_E_UNSUPPORTED_FORMAT;

  auto &pack = format.packing;
  // Only S32LE can carry a separately verified, high-justified integer source.
  if (pack.source_format == GST_AUDIO_FORMAT_S32LE && source_valid_bits > 0 &&
      source_valid_bits < pack.source_bits) {
    pack.source_padding_bits = pack.source_bits - source_valid_bits;
    pack.source_bits = source_valid_bits;
  }
  struct Precision { WORD container, valid; };
  const DWORD rate = GST_AUDIO_INFO_RATE (&info);
  const auto try_precision = [&] (Precision precision) {
    for (bool extensible : {true, false}) {
      if (still_wasapi_make_wave (rate, precision.container, precision.valid,
              extensible, format) != S_OK)
        continue;
      bool rejected = false;
      const HRESULT hr = open (format, rejected);
      if (!rejected)
        return hr;
    }
    return S_FALSE;
  };

  const auto try_integer_lossless = [&] () -> HRESULT {
    const Precision candidates[] = {
      {32, 32},
      {32, 24},
      {24, 24},
      {32, 20},
      {24, 20},
      {32, 18},
      {24, 18},
      {16, 16},
      {8, 8},
    };
    for (const auto &c : candidates) {
      if (c.valid < pack.source_bits)
        continue;
      const auto hr = try_precision (c);
      if (hr != S_FALSE)
        return hr;
    }
    return S_FALSE;
  };

  const auto try_integer_narrowing = [&] () -> HRESULT {
    const Precision candidates[] = {
      {32, 24},
      {24, 24},
      {16, 16},
      {8, 8},
    };
    for (const auto &c : candidates) {
      if (c.valid >= pack.source_bits)
        continue;
      const auto hr = try_precision (c);
      if (hr != S_FALSE)
        return hr;
    }
    return S_FALSE;
  };

  bool float_narrow_32int_only = false;
  const auto try_layout = [&] (bool allow_narrowing) -> HRESULT {
    if (pack.endpoint_floating) {
      if (allow_narrowing)
        return pack.source_bits == 64 ? try_precision ({32, 32}) : S_FALSE;
      if (pack.source_bits == 32) {
        const auto hr = try_precision ({32, 32});
        if (hr != S_FALSE)
          return hr;
      }
      return try_precision ({64, 64});
    }
    if (pack.source_floating) {
      if (float_narrow_32int_only)
        return try_precision ({32, 32});
      const Precision candidates[] = {
        {32, 32},
        {32, 24},
        {24, 24},
        {16, 16},
        {8, 8},
      };
      for (const auto &c : candidates) {
        const auto hr = try_precision (c);
        if (hr != S_FALSE)
          return hr;
      }
      return S_FALSE;
    }
    return allow_narrowing ? try_integer_narrowing () : try_integer_lossless ();
  };

  const auto try_routing_pass = [&] (bool allow_narrowing) -> HRESULT {
    pack.layout = layout;
    auto hr = try_layout (allow_narrowing);
    if (hr == S_FALSE && layout.mask != 0 &&
        (layout.channels != 2 || !layout.legacy)) {
      pack.layout = layout;
      pack.layout.mask = 0;
      pack.layout.legacy = false;
      hr = try_layout (allow_narrowing);
    }
    // True mono has no speaker position to preserve. Duplicate it to L/R only
    // when the endpoint rejects the matching native mono formats.
    if (hr != S_FALSE || !layout.mono)
      return hr;
    pack.layout = layout;
    pack.layout.mono = false;
    pack.layout.channels = 2;
    pack.layout.mask = 0x3; // SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT
    pack.layout.legacy = true;
    pack.layout.source_order[1] = 0;
    return try_layout (allow_narrowing);
  };

  auto hr = try_routing_pass (false);
  if (hr != S_FALSE)
    return hr;
  if (!compatible)
    return AUDCLNT_E_UNSUPPORTED_FORMAT;
  if (pack.source_floating && pack.source_bits == 64) {
    // S32LE preserves 32 bits of precision versus F32LE's 24-bit mantissa, so
    // try 32-bit integer before narrowing F64LE to F32LE.
    pack.endpoint_floating = false;
    float_narrow_32int_only = true;
    hr = try_routing_pass (true);
    float_narrow_32int_only = false;
    if (hr != S_FALSE)
      return hr;
    pack.endpoint_floating = true;
  }
  hr = try_routing_pass (true);
  if (hr == S_FALSE && pack.source_floating) {
    pack.endpoint_floating = false;
    hr = try_routing_pass (true);
  }
  return hr == S_FALSE ? AUDCLNT_E_UNSUPPORTED_FORMAT : hr;
}

struct StillWasapiProcessing
{
  guint64 tpdf_samples = 0;
  double gain_first = 0.0;
  double gain_last = 0.0;
  bool gain_ramp = false;
  guint frames = 0;

  void Add (double gain, bool ramp, guint count = 1)
  {
    if (!frames)
      gain_first = gain;
    gain_last = gain;
    gain_ramp = gain_ramp || ramp;
    frames += count;
  }
};

static inline void
still_wasapi_pack_frames_ramped (const StillWasapiPacking &pack, BYTE *dst,
    const BYTE *src, guint frames, double target_gain, StillWasapiGainRamp &ramp,
    StillWasapiProcessing *processing = nullptr, bool dither = true)
{
  ramp.SetTarget (target_gain);
  if (frames == 0)
    return;

  const guint source_stride = pack.source_channels * pack.source_bytes;
  if (ramp.IsSettledSilent ()) {
    if (processing)
      processing->Add (0.0, false, frames);
    std::memset (dst, pack.endpoint_bytes == 1 ? 0x80 : 0,
        static_cast<gsize> (frames) * pack.endpoint_bytes * pack.layout.channels);
    return;
  }

  const bool narrowing = !pack.source_floating &&
      pack.source_bits > pack.endpoint_valid_bits;
  if (ramp.IsSettledUnity () && !narrowing &&
      (!pack.source_floating || pack.source_bits <= pack.endpoint_valid_bits)) {
    if (pack.direct_copy) {
      if (processing)
        processing->Add (1.0, false, frames);
      std::memcpy (dst, src, static_cast<gsize> (frames) * source_stride);
      return;
    }
    if (pack.source_floating && pack.endpoint_floating &&
        pack.source_bytes == pack.endpoint_bytes) {
      if (processing)
        processing->Add (1.0, false, frames);
      for (guint frame = 0; frame < frames; ++frame, src += source_stride) {
        for (guint channel = 0; channel < pack.layout.channels; ++channel,
            dst += pack.endpoint_bytes) {
          const BYTE *sample = src + pack.layout.source_order[channel] * pack.source_bytes;
          std::memcpy (dst, sample, pack.source_bytes);
        }
      }
      return;
    }
    if (!pack.source_floating) {
      if (processing)
        processing->Add (1.0, false, frames);
      const guint shift = (8 * pack.endpoint_bytes) - pack.source_bits;
      for (guint frame = 0; frame < frames; ++frame, src += source_stride) {
        for (guint channel = 0; channel < pack.layout.channels; ++channel,
            dst += pack.endpoint_bytes) {
          const BYTE *sample = src + pack.layout.source_order[channel] * pack.source_bytes;
          guint32 value = 0;
          for (guint i = 0; i < pack.source_bytes; ++i)
            value |= static_cast<guint32> (sample[i]) << (8 * i);
          if (pack.source_format == GST_AUDIO_FORMAT_U8)
            value ^= 0x80;
          if (pack.endpoint_bytes == 1)
            value ^= 0x80;
          value = (value >> pack.source_padding_bits) << shift;
          for (guint i = 0; i < pack.endpoint_bytes; ++i)
            dst[i] = static_cast<BYTE> (value >> (8 * i));
        }
      }
      return;
    }
  }

  // A unity floating widening/reduction uses the native rounding mode and
  // preserves signed zero, infinities, and NaNs as floating values.
  if (ramp.IsSettledUnity () && pack.source_floating && pack.endpoint_floating) {
    if (processing)
      processing->Add (1.0, false, frames);
    for (guint frame = 0; frame < frames; ++frame, src += source_stride) {
      for (guint channel = 0; channel < pack.layout.channels; ++channel,
          dst += pack.endpoint_bytes) {
        const BYTE *sample = src + pack.layout.source_order[channel] * pack.source_bytes;
        if (pack.source_bytes == sizeof (float)) {
          float input;
          std::memcpy (&input, sample, sizeof (input));
          const double output = input;
          std::memcpy (dst, &output, sizeof (output));
        } else {
          double input;
          std::memcpy (&input, sample, sizeof (input));
          const float output = static_cast<float> (input);
          std::memcpy (dst, &output, sizeof (output));
        }
      }
    }
    return;
  }

  StillWasapiScopedFpControl fp_guard;
  const guint64 source_range = pack.source_floating ? 0 : guint64 { 1 } << pack.source_bits;
  const gint64 endpoint_peak = pack.endpoint_floating ? 0 :
      gint64 { 1 } << (pack.endpoint_valid_bits - 1);
  const gint shift_exp = static_cast<gint> (pack.endpoint_valid_bits) -
      static_cast<gint> (pack.source_bits);
  const bool dither_eligible = dither && !pack.endpoint_floating && pack.endpoint_valid_bits <= 24;
  const bool always_quantizes = pack.source_floating || narrowing;
  const double min_neg = -static_cast<double> (endpoint_peak);
  const double max_pos = static_cast<double> (endpoint_peak - 1);
  const double f_peak = static_cast<double> (endpoint_peak);

  for (guint frame = 0; frame < frames; ++frame, src += source_stride) {
    double g = ramp.current;
    const bool ramping = ramp.active;
    if (ramping) {
      const double t = static_cast<double> (ramp.pos + 1) / static_cast<double> (ramp.total);
      const double alpha = 0.5 * (1.0 + std::sin ((t - 0.5) * 3.14159265358979323846));
      g = ramp.start + (ramp.target - ramp.start) * alpha;
      ramp.current = g;
      ++ramp.pos;
      if (ramp.pos >= ramp.total) {
        ramp.current = ramp.target;
        ramp.active = false;
        g = ramp.target;
      }
    }

    const bool apply_dither = dither_eligible && g > 0.0 && (always_quantizes || g != 1.0);
    if (processing) {
      processing->Add (g, ramping);
      if (apply_dither)
        processing->tpdf_samples += pack.layout.channels;
    }
    const double int_scale = pack.source_floating ? (g * f_peak) : std::ldexp (g, shift_exp);

    for (guint channel = 0; channel < pack.layout.channels; ++channel,
        dst += pack.endpoint_bytes) {
      const BYTE *sample = src + pack.layout.source_order[channel] * pack.source_bytes;
      guint32 value = 0;
      guint sample_bits = pack.source_bits;
      if (pack.source_floating) {
        double widened;
        if (pack.source_bytes == sizeof (float)) {
          float f_val;
          std::memcpy (&f_val, sample, sizeof (f_val));
          widened = f_val;
        } else {
          std::memcpy (&widened, sample, sizeof (widened));
        }
        if (!std::isfinite (widened))
          widened = 0.0;
        if (pack.endpoint_floating) {
          const double out = (g == 1.0) ? widened : (widened * g);
          if (pack.endpoint_bytes == sizeof (float)) {
            const float f_out = static_cast<float> (out);
            std::memcpy (dst, &f_out, sizeof (f_out));
          } else {
            std::memcpy (dst, &out, sizeof (out));
          }
          continue;
        }
        double scaled = widened * int_scale;
        if (apply_dither)
          scaled += ramp.NextTPDF ();
        const auto rounded = static_cast<gint64> (std::llrint (CLAMP (scaled, min_neg, max_pos)));
        value = static_cast<guint32> (rounded);
        sample_bits = pack.endpoint_valid_bits;
      } else {
        // Gst packs low-justified two's-complement integers; WASAPI PCM uses
        // the high bits. Work with unsigned values until gain needs a sign.
        for (guint i = 0; i < pack.source_bytes; ++i)
          value |= static_cast<guint32> (sample[i]) << (8 * i);
        if (pack.source_format == GST_AUDIO_FORMAT_U8)
          value ^= 0x80;
        value >>= pack.source_padding_bits;
        if (narrowing || g != 1.0) {
          const guint64 bits = value & (source_range - 1);
          const auto signed_value = static_cast<gint64> (bits) -
              ((bits & (source_range >> 1)) ? static_cast<gint64> (source_range) : 0);
          double scaled = static_cast<double> (signed_value) * int_scale;
          if (apply_dither)
            scaled += ramp.NextTPDF ();
          const auto rounded = static_cast<gint64> (std::llrint (CLAMP (scaled, min_neg, max_pos)));
          value = static_cast<guint32> (rounded);
          sample_bits = pack.endpoint_valid_bits;
        }
      }
      if (pack.endpoint_bytes == 1)
        value ^= 0x80;
      value <<= (8 * pack.endpoint_bytes) - sample_bits;
      for (guint i = 0; i < pack.endpoint_bytes; ++i)
        dst[i] = static_cast<BYTE> (value >> (8 * i));
    }
  }
}

static inline void
still_wasapi_pack_frames (const StillWasapiPacking &pack, BYTE *dst,
    const BYTE *src, guint frames, double gain = 1.0)
{
  StillWasapiGainRamp ramp;
  ramp.Init (gain, 48000);
  still_wasapi_pack_frames_ramped (pack, dst, src, frames, gain, ramp);
}

struct StillWasapiSubmission
{
  HRESULT get = E_UNEXPECTED;
  HRESULT release = E_UNEXPECTED;
  DWORD flags = AUDCLNT_BUFFERFLAGS_SILENT;
  DWORD program_flags = AUDCLNT_BUFFERFLAGS_SILENT;
  bool released = false;
  guint64 qpc = 0;
};

static inline HRESULT
still_wasapi_submit_period (IAudioRenderClient *client, UINT32 frames,
    guint frame_bytes, BYTE silence, const BYTE *staged, UINT32 valid_frames,
    bool mute, bool force_silent, StillWasapiSubmission &result)
{
  result = {};
  if (!client || frames == 0 || frame_bytes == 0 || valid_frames > frames ||
      (valid_frames != 0 && !staged))
    return E_INVALIDARG;

  BYTE *data = nullptr;
  result.get = client->GetBuffer (frames, &data);
  if (result.get != S_OK)
    return FAILED (result.get) ? result.get : E_UNEXPECTED;

  const bool silent = mute || valid_frames == 0;
  if (data && !silent)
    result.program_flags = 0;
  result.flags = force_silent ? AUDCLNT_BUFFERFLAGS_SILENT : result.program_flags;
  if (data) {
    const gsize total = static_cast<gsize> (frames) * frame_bytes;
    const gsize used = result.flags ? 0 : static_cast<gsize> (valid_frames) * frame_bytes;
    if (used)
      std::memcpy (data, staged, used);
    if (used < total)
      std::memset (data + used, silence, total - used);
  }

  result.release = client->ReleaseBuffer (frames, result.flags);
  if (result.release == S_OK && data)
    result.qpc = still_wasapi_qpc ();
  result.released = true;
  if (result.release != S_OK)
    return FAILED (result.release) ? result.release : E_UNEXPECTED;
  return data ? S_OK : E_POINTER;
}

struct StillWasapiPacket
{
  StillWasapiProcessing processing;
  guint64 source_first = 0;
  guint64 source_end = 0;
  UINT32 valid = 0;
  UINT32 first_offset = 0;
  bool contiguous = true;
  bool source_known = true;

  void AddSource (UINT32 offset, guint64 start, UINT32 count)
  {
    if (valid == 0) {
      first_offset = offset;
      source_first = start;
    } else if (offset != first_offset + valid || start != source_end) {
      contiguous = false;
    }
    source_end = start + count;
    valid += count;
  }
};

static inline StillWasapiQuantization
still_wasapi_packet_quantization (const StillWasapiPacking &pack,
    const StillWasapiPacket &packet, DWORD flags)
{
  if (flags & AUDCLNT_BUFFERFLAGS_SILENT)
    return StillWasapiQuantization::Silence;
  const auto loss = still_wasapi_precision_loss (pack);
  if (loss != StillWasapiQuantization::None)
    return loss;
  const auto &gain = packet.processing;
  return gain.gain_ramp || gain.gain_first != 1.0 || gain.gain_last != 1.0
      ? StillWasapiQuantization::Gain : StillWasapiQuantization::None;
}

// One ring per open, including any flush seeks and gapless continuations.
// The control/streaming threads only gate the supply phase. Only the I/O
// worker writes counters. Never inspect sample values to infer starvation.
class StillWasapiHealth
{
  static_assert (ATOMIC_LLONG_LOCK_FREE == 2 && ATOMIC_INT_LOCK_FREE == 2 && ATOMIC_BOOL_LOCK_FREE == 2,
      "WASAPI health requires lock-free counters and phase");
  enum Phase : guint { Priming, Running, Draining, Stopped };
  enum Mode : guint { Unknown, Event, Push };
  std::atomic<guint> mode_ {Unknown}, phase_ {Stopped};
  std::atomic<guint64> sequence_ {0}, submitted_ {0}, fill_ {0}, xruns_ {0}, timeouts_ {0};
  std::atomic<bool> waited_ {false}, unavailable_ {false};
  bool starved_ = false; // I/O worker only

public:
  void Configure (bool push)
  {
    phase_ = Priming;
    mode_ = push ? Push : Event;
  }

  void Invalidate () { unavailable_ = true; }
  void Start ()
  {
    // A short stream can already be draining when the ring starts.
    guint stopped = Stopped;
    phase_.compare_exchange_strong (stopped, Priming);
  }
  void Flush ()
  {
    if (phase_ != Stopped)
      phase_ = Priming;
  }
  void Drain () { phase_ = Draining; }
  void Stop () { phase_ = Stopped; }
  void Pause ()
  {
    guint running = Running;
    phase_.compare_exchange_strong (running, Priming);
  }

  void WaitResult (DWORD result)
  {
    if (mode_ != Event)
      return;
    if (result == WAIT_TIMEOUT && phase_ == Running)
      ++timeouts_;
    if (!waited_)
      waited_ = true;
  }

  void Submitted (UINT32 frames, const StillWasapiPacket &packet,
      const StillWasapiSubmission &result, bool started, bool muted)
  {
    if (!result.released || result.release != S_OK || !packet.source_known)
      return;
    ++sequence_;
    if (!(result.flags & AUDCLNT_BUFFERFLAGS_SILENT))
      submitted_ += packet.valid;
    guint phase = phase_.load ();
    if (started && phase == Priming && packet.valid)
      phase_.compare_exchange_strong (phase, Running);
    // The first supplied period arms monitoring for the *next* period.
    // Untagged slots before that point are startup/seek padding, not loss.
    const bool short_period = started && phase == Running && !muted && packet.valid < frames;
    if (short_period) {
      fill_ += frames - packet.valid;
      if (!starved_)
        ++xruns_;
    }
    starved_ = short_period;
    ++sequence_;
  }

  // Called only from the non-real-time property reader.
  GstStructure *Read () const
  {
    const guint64 before = sequence_;
    const guint mode = mode_, phase = phase_;
    const bool waited = waited_;
    const guint64 submitted = submitted_, fill = fill_, xruns = xruns_, timeouts = timeouts_;
    if (mode == Unknown || unavailable_ || (before & 1) || before != sequence_)
      return nullptr;
    const char *states[] = {"priming", "running", "draining", "stopped"};
    auto snapshot = gst_structure_new ("still-output-health-v1",
        "wasapiMode", G_TYPE_STRING, mode == Push ? "push" : "event",
        "state", G_TYPE_STRING, states[phase],
        "submittedFrames", G_TYPE_UINT64, submitted,
        "unexpectedZeroFillFrames", G_TYPE_UINT64, fill,
        "xrunCount", G_TYPE_UINT64, xruns, nullptr);
    if (mode == Event && waited)
      gst_structure_set (snapshot, "driverTimeouts", G_TYPE_UINT64, timeouts, nullptr);
    return snapshot;
  }
};

// Single I/O writer. All payload words are atomic, so an overlapping poll can
// discard an incomplete sample without blocking the render thread.
class StillWasapiObservation
{
public:
  guint64 Revision () const { return revision_.load (); }
  void Invalidate () { ++revision_; }

  void Publish (guint64 revision, guint64 generation, guint64 frequency,
      UINT32 frames, bool prefill, const StillWasapiPacking &pack,
      const StillWasapiPacket &packet, const StillWasapiSubmission &result)
  {
    if (!result.qpc || !packet.valid || revision != Revision ())
      return;

    ++sequence_;
    published_revision_ = revision;
    generation_ = generation;
    valid_ = packet.valid;
    fill_ = frames - packet.valid;
    tpdf_ = result.flags ? 0 : packet.processing.tpdf_samples;
    qpc_ = result.qpc;
    frequency_ = frequency;
    release_flags_ = result.flags;
    gain_first_ = result.flags ? 0.0 : packet.processing.gain_first;
    gain_last_ = result.flags ? 0.0 : packet.processing.gain_last;
    gain_ramp_ = !result.flags && packet.processing.gain_ramp;
    prefill_ = prefill;
    quantization_ = still_wasapi_packet_quantization (pack, packet, result.flags);
    source_first_ = packet.source_first;
    source_end_ = packet.contiguous ? packet.source_end : packet.source_first;
    ++sequence_;
  }

  GstStructure *Read () const
  {
    const guint64 before = sequence_;
    if (before == 0 || (before & 1))
      return nullptr;

    const guint64 revision = published_revision_;
    const guint64 generation = generation_, valid = valid_, fill = fill_, tpdf = tpdf_;
    const guint64 qpc = qpc_, frequency = frequency_;
    const guint64 source_first = source_first_, source_end = source_end_;
    const guint flags = release_flags_;
    const double gain_first = gain_first_, gain_last = gain_last_;
    const bool ramp = gain_ramp_, prefill = prefill_;
    const auto quantization = quantization_.load ();
    if (sequence_ != before || revision != Revision ())
      return nullptr;

    auto structure = gst_structure_new ("still-wasapi-submission",
        "generation", G_TYPE_UINT64, generation,
        "valid-frames", G_TYPE_UINT64, valid,
        "fill-frames", G_TYPE_UINT64, fill,
        "tpdf-samples", G_TYPE_UINT64, tpdf,
        "qpc", G_TYPE_UINT64, qpc,
        "qpc-frequency", G_TYPE_UINT64, frequency,
        "release-flags", G_TYPE_UINT, flags,
        "gain-first", G_TYPE_DOUBLE, gain_first,
        "gain-last", G_TYPE_DOUBLE, gain_last,
        "gain-ramp", G_TYPE_BOOLEAN, static_cast<gboolean> (ramp),
        "silent", G_TYPE_BOOLEAN, static_cast<gboolean> ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0),
        "prefill", G_TYPE_BOOLEAN, static_cast<gboolean> (prefill),
        "quantization", G_TYPE_STRING, still_wasapi_quantization_name (quantization), nullptr);
    if (source_end > source_first) {
      gst_structure_set (structure,
          "source-start-frame", G_TYPE_UINT64, source_first,
          "source-end-frame", G_TYPE_UINT64, source_end, nullptr);
    }
    return structure;
  }

private:
  std::atomic<guint64> sequence_ {0}, revision_ {1}, published_revision_ {0};
  std::atomic<guint64> generation_ {0}, valid_ {0}, fill_ {0}, tpdf_ {0}, qpc_ {0}, frequency_ {0};
  std::atomic<guint64> source_first_ {0}, source_end_ {0};
  std::atomic<guint> release_flags_ {0};
  std::atomic<double> gain_first_ {0.0}, gain_last_ {0.0};
  std::atomic<bool> gain_ramp_ {false}, prefill_ {false};
  std::atomic<StillWasapiQuantization> quantization_ {StillWasapiQuantization::None};
};
