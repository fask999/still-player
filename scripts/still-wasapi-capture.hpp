/* SPDX-License-Identifier: LGPL-2.1-or-later */
#pragma once

#include <array>
#include <memory>
#include <string>
#include <vector>
#include "still-wasapi-exclusive.hpp"

class StillWasapiCapture
{
public:
  StillWasapiCapture (const char *directory, const std::string &device,
      guint64 generation, bool silent, bool force_push)
      : directory_ (directory), device_ (device), generation_ (generation),
        silent_ (silent), force_push_ (force_push)
  {
    LARGE_INTEGER frequency = {};
    QueryPerformanceFrequency (&frequency);
    frequency_ = frequency.QuadPart;
  }

  bool Silent () const { return silent_; }
  bool ForcePush () const { return force_push_; }

  void Configure (const StillWasapiFormat &format, UINT32 period, UINT32 capacity, bool push)
  {
    format_ = format;
    period_ = period;
    capacity_ = capacity;
    mode_ = push ? "push" : "event";
    bytes_.resize (8 * 1024 * 1024);
    periods_.reserve (8192);
    if (silent_)
      proposed_.resize (bytes_.size ());
  }

  void Event (const char *stage, const char *mode, const StillWasapiFormat &format,
      HRESULT hr, bool has_result = true)
  {
    const guint64 tick = still_wasapi_qpc ();
    if (event_count_ == events_.size ()) {
      ++dropped_events_;
      return;
    }
    const auto &wave = format.wave.Format;
    events_[event_count_++] = {stage, mode, tick, hr, has_result, wave.nSamplesPerSec,
        wave.wBitsPerSample, format.packing.endpoint_valid_bits};
  }

  void ClockService (HRESULT result) { clock_service_hr_ = result; }
  void ClockFrequency (HRESULT result, guint64 frequency)
  {
    clock_frequency_hr_ = result;
    clock_frequency_ = frequency;
  }

  void ObserveClock (HRESULT result, guint64 position, guint64 position_qpc,
      guint64 written_frames, bool after_start)
  {
    clock_position_hr_ = result;
    if (result != S_OK)
      return;
    last_ = {position, position_qpc, still_wasapi_qpc (), written_frames};
    if (after_start && !first_.qpc)
      first_ = last_;
    else if (after_start && !advanced_.qpc && position > first_.position)
      advanced_ = last_;
  }

  void Record (bool prefill, UINT32 frames, const BYTE *staged,
      const StillWasapiPacket &packet, const StillWasapiSubmission &result)
  {
    if (periods_.size () == periods_.capacity ()) {
      ++dropped_periods_;
      return;
    }

    const gsize size = static_cast<gsize> (frames) * format_.wave.Format.nBlockAlign;
    const BYTE silence_byte = format_.packing.endpoint_bytes == 1 ? 0x80 : 0;
    Period period {prefill, frames, packet, result};
    if (result.qpc) {
      if (size <= bytes_.size () - byte_count_) {
        period.offset = byte_count_;
        if (result.flags)
          std::memset (bytes_.data () + byte_count_, silence_byte, size);
        else
          std::memcpy (bytes_.data () + byte_count_, staged, size);
        if (silent_) {
          if (result.program_flags)
            std::memset (proposed_.data () + byte_count_, silence_byte, size);
          else
            std::memcpy (proposed_.data () + byte_count_, staged, size);
        }
        byte_count_ += size;
      } else {
        ++dropped_periods_;
      }
    }
    periods_.push_back (period);
  }

  void Save () const
  {
    gchar *stem = g_strdup_printf ("wasapi-%lu-%" G_GUINT64_FORMAT,
        GetCurrentProcessId (), generation_);
    gchar *path = g_build_filename (directory_.c_str (), stem, nullptr);
    gchar *pcm = g_strconcat (path, ".pcm", nullptr);
    gchar *proposed = g_strconcat (path, ".proposed.pcm", nullptr);
    gchar *json = g_strconcat (path, ".json", nullptr);

    auto output = g_string_new ("{\"version\":1,\"device\":");
    AppendString (output, device_.c_str ());
    g_string_append_printf (output, ",\"generation\":\"%" G_GUINT64_FORMAT
        "\",\"qpcFrequency\":\"%" G_GUINT64_FORMAT "\",\"diagnostic\":\"%s\",\"mode\":",
        generation_, frequency_, silent_ ? "silent" : "submit");
    AppendString (output, mode_);

    const auto &wave = format_.wave.Format;
    const auto &pack = format_.packing;
    g_string_append_printf (output,
        ",\"rate\":%lu,\"hostChannels\":%u,\"channels\":%u,\"channelMask\":%lu,"
        "\"containerBits\":%u,\"validBits\":%u,\"floatingPoint\":%s,"
        "\"bytesPerFrame\":%u,\"periodFrames\":%u,\"capacityFrames\":%u,"
        "\"precisionLoss\":\"%s\",\"droppedPeriods\":%" G_GUINT64_FORMAT
        ",\"droppedEvents\":%" G_GUINT64_FORMAT ",\"channelOrder\":[",
        wave.nSamplesPerSec, pack.source_channels, static_cast<guint> (wave.nChannels),
        pack.layout.mask, static_cast<guint> (wave.wBitsPerSample), pack.endpoint_valid_bits,
        pack.endpoint_floating ? "true" : "false", static_cast<guint> (wave.nBlockAlign),
        period_, capacity_, still_wasapi_quantization_name (still_wasapi_precision_loss (pack)),
        dropped_periods_, dropped_events_);
    for (guint i = 0; i < pack.layout.channels; ++i)
      g_string_append_printf (output, "%s%u", i ? "," : "", pack.layout.source_order[i]);

    g_string_append (output, "],\"events\":[");
    for (gsize i = 0; i < event_count_; ++i) {
      const auto &event = events_[i];
      g_string_append_printf (output, "%s{\"stage\":\"%s\",\"mode\":", i ? "," : "", event.stage);
      AppendString (output, event.mode);
      g_string_append_printf (output, ",\"qpc\":\"%" G_GUINT64_FORMAT
          "\",\"rate\":%lu,\"validBits\":%u,\"containerBits\":%u,\"hresult\":",
          event.qpc, event.rate, event.valid, event.width);
      AppendResult (output, event.hr, event.has_result);
      g_string_append_c (output, '}');
    }
    g_string_append (output, "],\"periods\":[");
    for (gsize i = 0; i < periods_.size (); ++i) {
      if (i)
        g_string_append_c (output, ',');
      AppendPeriod (output, periods_[i]);
    }
    g_string_append_printf (output, "],\"clock\":{\"frequency\":\"%" G_GUINT64_FORMAT
        "\",\"serviceHr\":", clock_frequency_);
    AppendResult (output, clock_service_hr_, clock_service_hr_ != E_PENDING);
    g_string_append (output, ",\"frequencyHr\":");
    AppendResult (output, clock_frequency_hr_, clock_frequency_hr_ != E_PENDING);
    g_string_append (output, ",\"lastPositionHr\":");
    AppendResult (output, clock_position_hr_, clock_position_hr_ != E_PENDING);
    g_string_append (output, ",\"firstAfterStart\":");
    AppendClock (output, first_);
    g_string_append (output, ",\"firstAdvancedAfterStart\":");
    AppendClock (output, advanced_);
    g_string_append (output, ",\"last\":");
    AppendClock (output, last_);
    g_string_append (output, "}}\n");

    GError *error = nullptr;
    const auto save_pcm = [this, &error] (const char *file, const std::vector<BYTE> &buffer) {
      const char *data = byte_count_ ? reinterpret_cast<const char *> (buffer.data ()) : "";
      return g_file_set_contents (file, data, byte_count_, &error);
    };
    if (!save_pcm (pcm, bytes_) || (silent_ && !save_pcm (proposed, proposed_)) ||
        !g_file_set_contents (json, output->str, output->len, &error)) {
      g_warning ("Could not save the WASAPI capture: %s", error->message);
      g_clear_error (&error);
    }
    g_string_free (output, TRUE);
    g_free (json);
    g_free (proposed);
    g_free (pcm);
    g_free (path);
    g_free (stem);
  }

private:
  struct Period
  {
    bool prefill;
    UINT32 frames;
    StillWasapiPacket packet;
    StillWasapiSubmission result;
    gsize offset = G_MAXSIZE;
  };
  struct TimedEvent
  {
    const char *stage;
    const char *mode;
    guint64 qpc;
    HRESULT hr;
    bool has_result;
    DWORD rate;
    guint width;
    guint valid;
  };
  struct Clock
  {
    guint64 position = 0;
    guint64 position_qpc = 0;
    guint64 qpc = 0;
    guint64 written_frames = 0;
  };

  void AppendPeriod (GString *output, const Period &period) const
  {
    const auto &result = period.result;
    const bool success = result.qpc != 0;
    const auto &packet = period.packet;
    const auto &gain = packet.processing;
    const guint source = success ? packet.valid : 0;
    const guint actual = silent_ ? 0 : source;
    const bool quiet = success && (result.flags & AUDCLNT_BUFFERFLAGS_SILENT);
    g_string_append_printf (output,
        "{\"kind\":\"%s\",\"prefill\":%s,\"frames\":%u,\"validFrames\":%u,"
        "\"fillFrames\":%u,\"validOffsetFrames\":%u,\"discontinuous\":%s,\"sourceKnown\":%s,"
        "\"silent\":%s,\"releaseFlags\":%lu,\"flags\":%lu,\"programFlags\":%lu,"
        "\"getResult\":%ld,\"releaseHr\":",
        period.prefill ? "prefill" : "render", period.prefill ? "true" : "false",
        period.frames, actual, success ? period.frames - actual : 0,
        actual ? packet.first_offset : 0, actual && !packet.contiguous ? "true" : "false",
        success && packet.source_known ? "true" : "false",
        quiet ? "true" : "false", result.flags, result.flags, result.program_flags, result.get);
    AppendResult (output, result.release, result.released);
    g_string_append (output, ",\"releaseResult\":");
    AppendResult (output, result.release, result.released);
    g_string_append (output, ",\"qpc\":");
    if (success)
      g_string_append_printf (output, "\"%" G_GUINT64_FORMAT "\"", result.qpc);
    else
      g_string_append (output, "null");

    g_string_append (output, ",\"byteOffset\":");
    AppendOffset (output, period.offset);
    g_string_append (output, ",\"pcmOffset\":");
    AppendOffset (output, period.offset);
    gchar first[G_ASCII_DTOSTR_BUF_SIZE], last[G_ASCII_DTOSTR_BUF_SIZE];
    g_string_append_printf (output, ",\"gainFirst\":%s,\"gainLast\":%s,\"gainRamp\":%s,"
        "\"tpdfSamples\":%" G_GUINT64_FORMAT ",\"quantization\":\"%s\"",
        g_ascii_dtostr (first, sizeof (first), actual && !quiet ? gain.gain_first : 0.0),
        g_ascii_dtostr (last, sizeof (last), actual && !quiet ? gain.gain_last : 0.0),
        actual && !quiet && gain.gain_ramp ? "true" : "false",
        actual && !quiet ? gain.tpdf_samples : guint64 {0},
        success ? still_wasapi_quantization_name (
            still_wasapi_packet_quantization (format_.packing, packet, result.flags)) : "unknown");
    if (actual && packet.contiguous) {
      g_string_append_printf (output, ",\"sourceStartFrame\":\"%" G_GUINT64_FORMAT
          "\",\"sourceEndFrame\":\"%" G_GUINT64_FORMAT "\"", packet.source_first, packet.source_end);
    }
    if (silent_) {
      g_string_append_printf (output, ",\"proposedValidFrames\":%u,"
          "\"proposedTpdfSamples\":%" G_GUINT64_FORMAT ",\"proposedByteOffset\":",
          source, source ? gain.tpdf_samples : guint64 {0});
      AppendOffset (output, period.offset);
    }
    g_string_append_c (output, '}');
  }

  static void AppendOffset (GString *output, gsize offset)
  {
    if (offset == G_MAXSIZE)
      g_string_append (output, "null");
    else
      g_string_append_printf (output, "%" G_GSIZE_FORMAT, offset);
  }

  static void AppendResult (GString *output, HRESULT hr, bool present)
  {
    if (present)
      g_string_append_printf (output, "%ld", hr);
    else
      g_string_append (output, "null");
  }

  static void AppendClock (GString *output, const Clock &clock)
  {
    if (!clock.qpc) {
      g_string_append (output, "null");
      return;
    }
    g_string_append_printf (output, "{\"position\":\"%" G_GUINT64_FORMAT
        "\",\"positionQpc100ns\":\"%" G_GUINT64_FORMAT "\",\"qpc\":\"%" G_GUINT64_FORMAT
        "\",\"writtenFrames\":\"%" G_GUINT64_FORMAT "\",\"hresult\":0}",
        clock.position, clock.position_qpc, clock.qpc, clock.written_frames);
  }

  static void AppendString (GString *output, const char *value)
  {
    if (!value) {
      g_string_append (output, "null");
      return;
    }
    g_string_append_c (output, '"');
    for (const auto *p = reinterpret_cast<const guchar *> (value); *p; ++p) {
      if (*p < 0x20)
        g_string_append_printf (output, "\\u%04x", static_cast<guint> (*p));
      else {
        if (*p == '"' || *p == '\\')
          g_string_append_c (output, '\\');
        g_string_append_c (output, *p);
      }
    }
    g_string_append_c (output, '"');
  }

  std::string directory_;
  std::string device_;
  guint64 generation_;
  bool silent_;
  bool force_push_;
  guint64 frequency_ = 0;
  const char *mode_ = nullptr;
  StillWasapiFormat format_;
  UINT32 period_ = 0;
  UINT32 capacity_ = 0;
  gsize byte_count_ = 0;
  guint64 dropped_periods_ = 0;
  guint64 dropped_events_ = 0;
  std::vector<BYTE> bytes_;
  std::vector<BYTE> proposed_;
  std::vector<Period> periods_;
  std::array<TimedEvent, 256> events_ = {};
  gsize event_count_ = 0;
  HRESULT clock_service_hr_ = E_PENDING;
  HRESULT clock_frequency_hr_ = E_PENDING;
  HRESULT clock_position_hr_ = E_PENDING;
  guint64 clock_frequency_ = 0;
  Clock first_, advanced_, last_;
};
