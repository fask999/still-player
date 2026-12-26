param(
  [Parameter(Mandatory)][string]$CacheDirectory,
  [Parameter(Mandatory)][string]$BuildDirectory
)

$ErrorActionPreference = 'Stop'
$version = '1.28.9'
$archiveName = "gst-plugins-bad-$version.tar.xz"
$archiveHash = '4A4E0B7BF84F868378C48F143A7AC3A98923B488A5B74F1A35BA46BC3C43F6B1'
$archive = Join-Path $CacheDirectory $archiveName
if (!(Test-Path -LiteralPath $archive -PathType Leaf) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $archiveHash) {
  $download = Join-Path $BuildDirectory $archiveName
  & curl.exe -fsSL --retry 2 --connect-timeout 30 -o $download "https://gstreamer.freedesktop.org/src/gst-plugins-bad/$archiveName"
  if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $archiveHash) {
    throw 'GStreamer WASAPI2 source download failed or its SHA256 does not match.'
  }
  Copy-Item -LiteralPath $download -Destination $archive -Force
}

$sourcePath = "gst-plugins-bad-$version/sys/wasapi2"
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
Write-Host "Extracting the verified WASAPI2 sources with $tar"
& $tar -xf $archive -C $BuildDirectory $sourcePath
if ($LASTEXITCODE -ne 0) {throw 'Could not extract the pinned GStreamer WASAPI2 source.'}
Write-Host 'Applying the reviewed WASAPI2 changes'
$source = Join-Path $BuildDirectory $sourcePath
$utf8 = [Text.UTF8Encoding]::new($false)

function Update-WasapiSource([string]$contents, [string]$before, [string]$after) {
  $before = $before.Replace("`r`n", "`n")
  $first = $contents.IndexOf($before, [StringComparison]::Ordinal)
  if ($first -lt 0 -or $first -ne $contents.LastIndexOf($before, [StringComparison]::Ordinal)) {
    throw "The pinned WASAPI2 source no longer matches the expected code near '$($before.Split("`n")[0])'."
  }
  return $contents.Replace($before, $after.Replace("`r`n", "`n"))
}

function Set-WasapiSection([string]$contents, [string]$start, [string]$next, [string]$body) {
  $start = $start.Replace("`r`n", "`n")
  $next = $next.Replace("`r`n", "`n")
  $first = $contents.IndexOf($start, [StringComparison]::Ordinal)
  $last = $contents.IndexOf($next, [StringComparison]::Ordinal)
  if ($first -lt 0 -or $last -lt $first -or
      $first -ne $contents.LastIndexOf($start, [StringComparison]::Ordinal) -or
      $last -ne $contents.LastIndexOf($next, [StringComparison]::Ordinal)) {
    throw "The pinned WASAPI2 source no longer matches the expected section near '$start'."
  }
  return $contents.Substring(0, $first) + $body.Replace("`r`n", "`n") + "`n`n" + $contents.Substring($last)
}

foreach ($header in @('still-wasapi-exclusive.hpp', 'still-wasapi-capture.hpp')) {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $header) -Destination $source -Force
}

$sinkPath = Join-Path $source 'gstwasapi2sink.cpp'
$sink = [IO.File]::ReadAllText($sinkPath, $utf8).Replace("`r`n", "`n")
$sink = Update-WasapiSource $sink @'
#include "gstwasapi2util.h"
#include "gstwasapi2rbuf.h"
'@ @'
#include "gstwasapi2util.h"
#include "gstwasapi2rbuf.h"
#include "still-wasapi-exclusive.hpp"

void still_wasapi_rbuf_set_precision (GstWasapi2Rbuf *rbuf, bool compatible);
bool still_wasapi_rbuf_get_precision (GstWasapi2Rbuf *rbuf);
void still_wasapi_rbuf_set_source_bits (GstWasapi2Rbuf *rbuf, guint bits);
guint still_wasapi_rbuf_get_source_bits (GstWasapi2Rbuf *rbuf);
GstStructure *still_wasapi_rbuf_get_submission (GstWasapi2Rbuf *rbuf);
StillWasapiHealth &still_wasapi_rbuf_health (GstWasapi2Rbuf *rbuf);
'@
$sink = Update-WasapiSource $sink @'
  PROP_EXCLUSIVE,
};
'@ @'
  PROP_EXCLUSIVE,
  PROP_STRICT_EXCLUSIVE,
  PROP_EXACT_EXCLUSIVE,
  PROP_SILENT_CAPTURE,
  PROP_STILL_PRECISION,
  PROP_STILL_SOURCE_BITS,
  PROP_STILL_SUBMISSION_VERSION,
  PROP_STILL_SUBMISSION,
  PROP_STILL_OUTPUT_HEALTH,
};
'@
$sink = Update-WasapiSource $sink @'
  gst_element_class_add_static_pad_template (element_class, &sink_template);
'@ @'
  g_object_class_install_property (gobject_class, PROP_STRICT_EXCLUSIVE,
      g_param_spec_boolean ("strict-exclusive", "Strict exclusive",
          "Exclusive playback fails if the device cannot be opened exclusively",
          TRUE, (GParamFlags) (G_PARAM_READABLE | G_PARAM_STATIC_STRINGS)));
  g_object_class_install_property (gobject_class, PROP_EXACT_EXCLUSIVE,
      g_param_spec_boolean ("exact-exclusive", "Exact exclusive",
          "Exclusive render negotiates native PCM at the source sample rate",
          TRUE, (GParamFlags) (G_PARAM_READABLE | G_PARAM_STATIC_STRINGS)));
  g_object_class_install_property (gobject_class, PROP_SILENT_CAPTURE,
      g_param_spec_boolean ("silent-capture", "Silent capture",
          "An authorized diagnostic is releasing render buffers as silence",
          FALSE, (GParamFlags) (G_PARAM_READABLE | G_PARAM_STATIC_STRINGS)));
  g_object_class_install_property (gobject_class, PROP_STILL_PRECISION,
      g_param_spec_string ("still-precision-policy", "Precision policy",
          "Exclusive format selection policy: preserve or compatible", "preserve",
          (GParamFlags) (G_PARAM_READWRITE | G_PARAM_STATIC_STRINGS)));
  g_object_class_install_property (gobject_class, PROP_STILL_SOURCE_BITS,
      g_param_spec_uint ("still-source-valid-bits", "Source valid bits",
          "Verified high-justified integer precision in S32LE input, or zero",
          0, 32, 0, (GParamFlags) (G_PARAM_READWRITE | G_PARAM_STATIC_STRINGS)));
  g_object_class_install_property (gobject_class, PROP_STILL_SUBMISSION_VERSION,
      g_param_spec_uint ("still-submission-version", "Submission ABI version",
          "Version of the exclusive PCM submission snapshot", 1, 1, 1,
          (GParamFlags) (G_PARAM_READABLE | G_PARAM_STATIC_STRINGS)));
  g_object_class_install_property (gobject_class, PROP_STILL_OUTPUT_HEALTH,
      g_param_spec_boxed ("still-output-health-v1", "PCM output health",
          "Exclusive PCM counters for this sink lifetime", GST_TYPE_STRUCTURE,
          (GParamFlags) (G_PARAM_READABLE | G_PARAM_STATIC_STRINGS)));
  // The parent's EOS handler may block until the device drains. The bus EOS
  // arrives too late to distinguish normal final-period padding from loss.
  basesink_class->event = [] (GstBaseSink *sink, GstEvent *event) -> gboolean {
    auto &health = still_wasapi_rbuf_health (GST_WASAPI2_SINK (sink)->priv->rbuf);
    if (GST_EVENT_TYPE (event) == GST_EVENT_EOS)
      health.Drain ();
    else if (GST_EVENT_TYPE (event) == GST_EVENT_FLUSH_START)
      health.Flush ();
    return GST_BASE_SINK_CLASS (parent_class)->event (sink, event);
  };
  g_object_class_install_property (gobject_class, PROP_STILL_SUBMISSION,
      g_param_spec_boxed ("still-submission", "PCM submission",
          "Most recent successful source PCM submission for the current stream",
          GST_TYPE_STRUCTURE, (GParamFlags) (G_PARAM_READABLE | G_PARAM_STATIC_STRINGS)));

  gst_element_class_add_static_pad_template (element_class, &sink_template);
'@
$sink = Update-WasapiSource $sink @'
      g_value_set_boolean (value, priv->exclusive);
      break;
'@ @'
      g_value_set_boolean (value, priv->exclusive);
      break;
    case PROP_STRICT_EXCLUSIVE:
    case PROP_EXACT_EXCLUSIVE:
      g_value_set_boolean (value, TRUE);
      break;
    case PROP_SILENT_CAPTURE:
      g_value_set_boolean (value, priv->exclusive &&
          g_strcmp0 (g_getenv ("STILL_WASAPI_DIAGNOSTIC"), "silent") == 0 &&
          priv->device_id && *priv->device_id &&
          g_strcmp0 (priv->device_id, g_getenv ("STILL_WASAPI_CAPTURE_ENDPOINT")) == 0);
      break;
    case PROP_STILL_PRECISION:
      g_value_set_static_string (value,
          still_wasapi_rbuf_get_precision (priv->rbuf) ? "compatible" : "preserve");
      break;
    case PROP_STILL_SOURCE_BITS:
      g_value_set_uint (value, still_wasapi_rbuf_get_source_bits (priv->rbuf));
      break;
    case PROP_STILL_SUBMISSION_VERSION:
      g_value_set_uint (value, 1);
      break;
    case PROP_STILL_OUTPUT_HEALTH:
      g_value_take_boxed (value, still_wasapi_rbuf_health (priv->rbuf).Read ());
      break;
    case PROP_STILL_SUBMISSION:
      g_value_take_boxed (value, still_wasapi_rbuf_get_submission (priv->rbuf));
      break;
'@
$sink = Update-WasapiSource $sink @'
      gst_wasapi2_sink_set_device (self, updated);
      break;
    }
    default:
'@ @'
      gst_wasapi2_sink_set_device (self, updated);
      break;
    }
    case PROP_STILL_PRECISION:
      still_wasapi_rbuf_set_precision (priv->rbuf,
          g_strcmp0 (g_value_get_string (value), "compatible") == 0);
      break;
    case PROP_STILL_SOURCE_BITS:
      still_wasapi_rbuf_set_source_bits (priv->rbuf, g_value_get_uint (value));
      break;
    default:
'@
[IO.File]::WriteAllText($sinkPath, $sink, $utf8)

$utilPath = Join-Path $source 'gstwasapi2util.cpp'
$util = [IO.File]::ReadAllText($utilPath, $utf8).Replace("`r`n", "`n")
$util = Update-WasapiSource $util @'
#include "gstwasapi2util.h"
'@ @'
#include "gstwasapi2util.h"
#include "still-wasapi-exclusive.hpp"
'@
$util = Update-WasapiSource $util @'
static const gchar *
hresult_to_string_fallback (HRESULT hr)
'@ @'
bool
still_wasapi_describe_layout (const GstAudioInfo &info, StillWasapiLayout &layout)
{
  const gint channels = GST_AUDIO_INFO_CHANNELS (&info);
  if (channels <= 0 || channels > static_cast<gint> (layout.source_order.size ()))
    return false;

  layout = {};
  if (channels == 1 && info.position[0] == GST_AUDIO_CHANNEL_POSITION_MONO) {
    layout.channels = 1;
    layout.mask = SPEAKER_FRONT_CENTER;
    layout.legacy = true;
    layout.mono = true;
    return true;
  }
  if (GST_AUDIO_INFO_IS_UNPOSITIONED (&info)) {
    layout.channels = static_cast<guint> (channels);
    layout.mask = (static_cast<gsize> (channels) < G_N_ELEMENTS (default_ch_masks))
        ? default_ch_masks[channels] : 0;
    layout.legacy = (channels == 2 && layout.mask == KSAUDIO_SPEAKER_STEREO);
    for (gint channel = 0; channel < channels; ++channel)
      layout.source_order[channel] = static_cast<guint> (channel);
    return true;
  }

  // WASAPI interleaves in ascending mask-bit order, which can differ from Gst.
  for (const auto &position : wasapi_to_gst_pos) {
    for (gint channel = 0; channel < channels; ++channel) {
      if (info.position[channel] == position.gst_pos) {
        if (layout.mask & position.wasapi_pos)
          return false;
        layout.mask |= static_cast<DWORD> (position.wasapi_pos);
        layout.source_order[layout.channels++] = channel;
      }
    }
  }
  layout.legacy = channels == 2 && layout.mask == KSAUDIO_SPEAKER_STEREO;
  return layout.channels == static_cast<guint> (channels);
}

static const gchar *
hresult_to_string_fallback (HRESULT hr)
'@
[IO.File]::WriteAllText($utilPath, $util, $utf8)

$rbufPath = Join-Path $source 'gstwasapi2rbuf.cpp'
$rbuf = [IO.File]::ReadAllText($rbufPath, $utf8).Replace("`r`n", "`n")
$rbuf = Update-WasapiSource $rbuf @'
#include <avrt.h>
'@ @'
#include <avrt.h>
#include <mmsystem.h>
#include "still-wasapi-exclusive.hpp"
#include "still-wasapi-capture.hpp"

bool still_wasapi_describe_layout (const GstAudioInfo & info, StillWasapiLayout & layout);
'@
$rbuf = Update-WasapiSource $rbuf @'
  size_t exclusive_staging_filled = 0;
  size_t exclusive_period_bytes = 0;
'@ @'
  ComPtr<IAudioClock> audio_clock;
  UINT64 clock_freq = 0;
  std::wstring friendly_name;
  StillWasapiFormat exact_format;
  StillWasapiGainRamp gain_ramp;
  size_t exclusive_staging_filled = 0;
  bool exclusive_staging_silent = false;
  guint64 hw_written_frames = 0;
  guint exclusive_buffer_misses = 0;
  HANDLE push_timer = nullptr;
  REFERENCE_TIME push_period = 0;
  LARGE_INTEGER push_next_due = {};
  bool push_timer_period_held = false;
  bool client_dirty = false;
  bool stream_paused = false;
  guint64 generation = 0;
  guint64 qpc_frequency = 0;
  StillWasapiObservation *observation = nullptr;
  std::unique_ptr<StillWasapiCapture> capture;
  StillWasapiGainRamp staged_ramp;
  StillWasapiPacket staged_packet;
  guint64 staged_revision = 0;
  UINT32 staged_ring_frames = 0;

  const char *Mode () const { return push_timer ? "push" : "event"; }

  void Trace (const char *stage, const char *mode, HRESULT hr, bool has_result = true)
  {
    if (capture)
      capture->Event (stage, mode, exact_format, hr, has_result);
  }
'@
$rbuf = Update-WasapiSource $rbuf @'
    Stop ();

    if (volume_callback && endpoint_volume)
'@ @'
    const auto released_mode = Mode ();
    if (running || client_dirty) {
      Stop (true);
    } else {
      if (push_timer)
        CancelWaitableTimer (push_timer);
      ReleasePushTimerPeriod ();
    }
    if (push_timer) {
      CloseHandle (push_timer);
      push_timer = nullptr;
    }

    if (volume_callback && endpoint_volume)
'@
$rbuf = Update-WasapiSource $rbuf @'
    auto hr = client->Start ();
    if (!gst_wasapi2_result (hr))
      return hr;

    if (dummy_client) {
      hr = dummy_client->Start ();
      if (!gst_wasapi2_result (hr)) {
        client->Stop ();
        client->Reset ();

        return hr;
      }
    }
'@ @'
    Trace ("start-enter", Mode (), S_OK, false);
    auto hr = client->Start ();
    Trace ("start-return", Mode (), hr);
    GST_DEBUG ("IAudioClient::Start endpoint %s: 0x%08x",
        device_id.c_str (), (guint) hr);
    if (!gst_wasapi2_result (hr))
      return hr;

    client_dirty = true;
    if (dummy_client) {
      hr = dummy_client->Start ();
      if (!gst_wasapi2_result (hr)) {
        client->Stop ();
        if (SUCCEEDED (client->Reset ())) {
          client_dirty = false;
          hw_written_frames = 0;
        }

        return hr;
      }
    }
'@
$rbuf = Update-WasapiSource $rbuf @'
  HRESULT Stop ()
  {
    HRESULT hr = S_OK;
    if (client) {
      hr = client->Stop ();
      /* Process loopback client does not resume capture after Reset() */
      if (gst_wasapi2_result (hr) &&
          !gst_wasapi2_is_process_loopback_class (endpoint_class))
        client->Reset ();
    }
'@ @'
  HANDLE RenderWaitable () const
  {
    return push_timer ? push_timer : render_event;
  }

  void AcquirePushTimerPeriod ()
  {
    if (!push_timer_period_held && push_timer &&
        push_period > 0 && push_period < 200000) {
      if (timeBeginPeriod (1) == TIMERR_NOERROR)
        push_timer_period_held = true;
    }
  }

  void ReleasePushTimerPeriod ()
  {
    if (push_timer_period_held) {
      timeEndPeriod (1);
      push_timer_period_held = false;
    }
  }

  HRESULT Stop (bool reset = true)
  {
    HRESULT hr = S_OK;
    if (push_timer)
      CancelWaitableTimer (push_timer);
    ReleasePushTimerPeriod ();
    if (client && init_done) {
      if (running || (reset && client_dirty)) {
        if (capture && audio_clock) {
          UINT64 position = 0, tick = 0;
          const auto clock_hr = audio_clock->GetPosition (&position, &tick);
          capture->ObserveClock (clock_hr, position, tick, hw_written_frames, false);
        }
        hr = client->Stop ();
        Trace ("stop-return", Mode (), hr);
        GST_DEBUG ("IAudioClient::Stop endpoint %s: 0x%08x",
            device_id.c_str (), (guint) hr);
      }
      /* Process loopback client does not resume capture after Reset() */
      if (gst_wasapi2_result (hr) && reset && client_dirty &&
          !gst_wasapi2_is_process_loopback_class (endpoint_class)) {
        const auto reset_hr = client->Reset ();
        GST_DEBUG ("IAudioClient::Reset endpoint %s: 0x%08x",
            device_id.c_str (), (guint) reset_hr);
        if (gst_wasapi2_result (reset_hr)) {
          client_dirty = false;
          stream_paused = false;
          hw_written_frames = 0;
          exclusive_staging_filled = 0;
          exclusive_staging_silent = false;
        } else if (is_exclusive &&
            endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER) {
          hr = reset_hr;
        }
      }
    }
    if (reset) {
      gain_ramp.initialized = false;
      gain_ramp.active = false;
    }
'@
$rbuf = Update-WasapiSource $rbuf @'
static HRESULT
initialize_audio_client_exclusive (IMMDevice * device,
'@ @'
static const char *
exclusive_mode_name (bool event_driven)
{
  return event_driven ? "Event" : "Push";
}

static HRESULT
exclusive_mode_duration (RbufCtx &ctx, bool event_driven,
    REFERENCE_TIME device_min, REFERENCE_TIME requested, REFERENCE_TIME &duration)
{
  const char *mode = exclusive_mode_name (event_driven);
  duration = requested;
  ComPtr<IAudioClient2> client2;
  auto hr = ctx.client.As (&client2);
  GST_DEBUG ("Exclusive %s QueryInterface(IAudioClient2): 0x%08x",
      mode, (guint) hr);
  if (hr == E_NOINTERFACE)
    return S_OK;
  if (hr != S_OK)
    return FAILED (hr) ? hr : E_UNEXPECTED;

  REFERENCE_TIME minimum = 0, maximum = 0;
  hr = client2->GetBufferSizeLimits (ctx.mix_format, event_driven,
      &minimum, &maximum);
  GST_INFO ("Exclusive %s GetBufferSizeLimits: 0x%08x, min %"
      G_GINT64_FORMAT ", max %" G_GINT64_FORMAT " (100 ns)",
      mode, (guint) hr, minimum, maximum);
  if (hr == AUDCLNT_E_OFFLOAD_MODE_ONLY || hr == E_NOTIMPL ||
      hr == AUDCLNT_E_UNSUPPORTED_FORMAT ||
      hr == HRESULT_FROM_WIN32 (ERROR_NOT_SUPPORTED))
    return S_OK;
  if (hr != S_OK)
    return FAILED (hr) ? hr : E_UNEXPECTED;
  if (minimum <= 0 || maximum < minimum || maximum < device_min) {
    GST_WARNING ("Exclusive %s returned unusable buffer limits; keeping the requested duration", mode);
    return S_OK;
  }

  duration = CLAMP (requested, MAX (minimum, device_min), maximum);
  if (duration != requested)
    GST_INFO ("Exclusive %s buffer limit adjusted target from %" G_GINT64_FORMAT
        " to %" G_GINT64_FORMAT " (100 ns)", mode, requested, duration);
  return S_OK;
}

static bool
exclusive_timing_rejected (HRESULT hr)
{
  return hr == AUDCLNT_E_BUFFER_SIZE_ERROR ||
      hr == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED ||
      hr == AUDCLNT_E_INVALID_DEVICE_PERIOD ||
      hr == AUDCLNT_E_BUFDURATION_PERIOD_NOT_EQUAL ||
      hr == AUDCLNT_E_EVENTHANDLE_NOT_EXPECTED || hr == E_NOTIMPL ||
      hr == HRESULT_FROM_WIN32 (ERROR_NOT_SUPPORTED);
}

static HRESULT
exclusive_reactivate (RbufCtx &ctx)
{
  ctx.client.Reset ();
  const auto hr = ctx.device->Activate (__uuidof (IAudioClient), CLSCTX_ALL,
      nullptr, &ctx.client);
  GST_INFO ("Exclusive Activate endpoint %s: 0x%08x",
      ctx.device_id.c_str (), (guint) hr);
  return hr == S_OK && ctx.client ? S_OK : FAILED (hr) ? hr : E_UNEXPECTED;
}

static HRESULT
exclusive_initialize_mode (RbufCtx &ctx, bool event_driven, REFERENCE_TIME duration,
    REFERENCE_TIME device_min, bool &timing_rejected, bool &format_rejected)
{
  const char *mode = exclusive_mode_name (event_driven);
  const auto rate = ctx.mix_format->nSamplesPerSec;
  const DWORD flags = event_driven ? AUDCLNT_STREAMFLAGS_EVENTCALLBACK : 0;
  REFERENCE_TIME interval = event_driven ? duration : 0;
  timing_rejected = false;
  format_rejected = false;

  const auto initialize = [&] {
    const char *trace_mode = event_driven ? "event" : "push";
    ctx.Trace ("initialize-enter", trace_mode, S_OK, false);
    const auto result = ctx.client->Initialize (AUDCLNT_SHAREMODE_EXCLUSIVE, flags,
        duration, interval, ctx.mix_format, nullptr);
    ctx.Trace ("initialize-return", trace_mode, result);
    GST_INFO ("Exclusive %s Initialize: 0x%08x, duration %" G_GINT64_FORMAT
        ", service period %" G_GINT64_FORMAT " (100 ns), flags 0x%08lx",
        mode, (guint) result, duration, interval, flags);
    return result;
  };

  auto hr = initialize ();
  if (hr == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED) {
    UINT32 aligned = 0;
    hr = ctx.client->GetBufferSize (&aligned);
    GST_INFO ("Exclusive %s alignment GetBufferSize: 0x%08x, %u frames",
        mode, (guint) hr, aligned);
    if (hr != S_OK || !aligned)
      return FAILED (hr) ? hr : E_UNEXPECTED;

    const REFERENCE_TIME aligned_hns = static_cast<REFERENCE_TIME> (
        (10000000.0 / static_cast<double> (rate)) * static_cast<double> (aligned) + 0.5);
    if (aligned_hns <= 0)
      return E_UNEXPECTED;

    duration = aligned_hns;
    interval = event_driven ? aligned_hns : 0;
    hr = initialize ();
    if (hr == AUDCLNT_E_ALREADY_INITIALIZED || exclusive_timing_rejected (hr)) {
      GST_INFO ("Exclusive %s in-place aligned Initialize failed (0x%08x), reactivating",
          mode, (guint) hr);
      hr = exclusive_reactivate (ctx);
      if (hr != S_OK)
        return hr;
      hr = initialize ();
    }
  }
  if (hr != S_OK) {
    timing_rejected = exclusive_timing_rejected (hr);
    format_rejected = hr == AUDCLNT_E_UNSUPPORTED_FORMAT;
    return FAILED (hr) ? hr : E_UNEXPECTED;
  }

  if (event_driven) {
    hr = ctx.client->SetEventHandle (ctx.render_event);
    GST_INFO ("Exclusive Event SetEventHandle: 0x%08x", (guint) hr);
    if (hr != S_OK) {
      timing_rejected = exclusive_timing_rejected (hr);
      return FAILED (hr) ? hr : E_UNEXPECTED;
    }
  }

  UINT32 frames = 0;
  hr = ctx.client->GetBufferSize (&frames);
  GST_INFO ("Exclusive %s GetBufferSize: 0x%08x, %u frames",
      mode, (guint) hr, frames);
  if (hr != S_OK || !frames)
    return FAILED (hr) ? hr : E_UNEXPECTED;

  ctx.client_buf_size = frames;
  if (event_driven) {
    ctx.period = frames;
    return S_OK;
  }

  const auto actual_hns = static_cast<REFERENCE_TIME> (
      gst_util_uint64_scale_round (frames, GST_SECOND / 100, rate));
  const REFERENCE_TIME lo = MIN (device_min, actual_hns);
  const REFERENCE_TIME hi = MIN (static_cast<REFERENCE_TIME> (1000000), actual_hns);
  ctx.push_period = CLAMP (actual_hns / 4, lo, MAX (lo, hi));
  ctx.period = static_cast<UINT32> (CLAMP (
          gst_util_uint64_scale_round (ctx.push_period, rate, GST_SECOND / 100),
          guint64 { 1 }, static_cast<guint64> (frames)));
  ctx.push_timer = CreateWaitableTimerExW (nullptr, nullptr,
      CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_MODIFY_STATE | SYNCHRONIZE);
  if (!ctx.push_timer)
    ctx.push_timer = CreateWaitableTimerW (nullptr, FALSE, nullptr);
  if (!ctx.push_timer) {
    hr = HRESULT_FROM_WIN32 (GetLastError ());
    GST_ERROR ("Exclusive Push CreateWaitableTimer: 0x%08x", (guint) hr);
    return FAILED (hr) ? hr : E_FAIL;
  }
  return S_OK;
}

static HRESULT
initialize_exclusive_render (RbufCtx &ctx, bool &format_rejected)
{
  format_rejected = false;
  REFERENCE_TIME default_period = 0, device_min = 0;
  auto hr = ctx.client->GetDevicePeriod (&default_period, &device_min);
  GST_INFO ("Exclusive GetDevicePeriod: 0x%08x, shared default %" G_GINT64_FORMAT
      ", exclusive minimum %" G_GINT64_FORMAT " (100 ns)",
      (guint) hr, default_period, device_min);
  if (hr != S_OK || device_min <= 0)
    return FAILED (hr) ? hr : E_UNEXPECTED;

  bool prefer_event = true;
  REFERENCE_TIME target = ctx.low_latency ? device_min : MAX (default_period, device_min);
  if (ctx.friendly_name.find (L"Intel SST Audio") != std::wstring::npos ||
      ctx.friendly_name.find (L"RME ADI-2 Pro") != std::wstring::npos) {
    prefer_event = false;
    target = MAX (device_min, static_cast<REFERENCE_TIME> (1000000));
  } else if (ctx.friendly_name.find (L"FOSTEX") != std::wstring::npos) {
    prefer_event = true;
    target = MAX (device_min, static_cast<REFERENCE_TIME> (500000));
  }

  if (ctx.capture && ctx.capture->ForcePush ()) {
    prefer_event = false;
    target = MAX (device_min, static_cast<REFERENCE_TIME> (1000000));
  }

  REFERENCE_TIME duration = target;
  hr = exclusive_mode_duration (ctx, prefer_event, device_min, target, duration);
  if (hr != S_OK)
    return hr;

  bool timing_rejected = false;
  hr = exclusive_initialize_mode (ctx, prefer_event, duration, device_min,
      timing_rejected, format_rejected);
  if (hr == S_OK || !prefer_event || !timing_rejected)
    return hr;

  GST_INFO ("Exclusive Event timing rejected (0x%08x), trying Push on a fresh client",
      (guint) hr);
  hr = exclusive_reactivate (ctx);
  if (hr != S_OK)
    return hr;

  const REFERENCE_TIME push_target = MAX (device_min, static_cast<REFERENCE_TIME> (1000000));
  REFERENCE_TIME push_duration = push_target;
  hr = exclusive_mode_duration (ctx, false, device_min, push_target, push_duration);
  if (hr != S_OK)
    return hr;

  return exclusive_initialize_mode (ctx, false, push_duration, device_min,
      timing_rejected, format_rejected);
}

static HRESULT
open_exclusive_render (RbufCtx &ctx, const GstAudioInfo &info,
    const StillWasapiLayout &layout, guint source_bits, bool compatible)
{
  bool reactivate = false;
  const auto open = [&] (StillWasapiFormat &format, bool &rejected) -> HRESULT {
    if (reactivate) {
      const auto hr = exclusive_reactivate (ctx);
      if (hr != S_OK)
        return hr;
      reactivate = false;
    }
    auto &wave = format.wave.Format;
    auto hr = ctx.client->IsFormatSupported (AUDCLNT_SHAREMODE_EXCLUSIVE, &wave, nullptr);
    ctx.Trace ("format-probe", nullptr, hr);
    if (hr != S_OK) {
      rejected = hr == AUDCLNT_E_UNSUPPORTED_FORMAT || hr == S_FALSE;
      return rejected ? AUDCLNT_E_UNSUPPORTED_FORMAT : FAILED (hr) ? hr : E_UNEXPECTED;
    }
    gst_wasapi2_clear_wfx (&ctx.mix_format);
    ctx.mix_format = gst_wasapi2_copy_wfx (&wave);
    if (!ctx.mix_format)
      return E_OUTOFMEMORY;

    hr = initialize_exclusive_render (ctx, rejected);
    // The client may have been changed by the timing retry, and a rejected
    // Initialize can leave it unusable even though IsFormatSupported passed.
    reactivate = rejected;
    return hr;
  };
  return still_wasapi_select_format (info, layout, source_bits, compatible, ctx.exact_format, open);
}

static HRESULT
initialize_audio_client_exclusive (IMMDevice * device,
'@
$rbuf = Update-WasapiSource $rbuf @'
  DWORD stream_flags =
      AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_NOPERSIST;
'@ @'
  DWORD stream_flags =
      AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
'@
$rbuf = Update-WasapiSource $rbuf @'
  Start,
  Stop,
  GetCaps,
'@ @'
  Start,
  Pause,
  Stop,
  GetCaps,
'@
$rbuf = Update-WasapiSource $rbuf @'
    case CommandType::Stop:
      return "Stop";
'@ @'
    case CommandType::Pause:
      return "Pause";
    case CommandType::Stop:
      return "Stop";
'@
$rbuf = Update-WasapiSource $rbuf @'
static gboolean
gst_wasapi2_rbuf_ctx_init (RbufCtxPtr & ctx, WAVEFORMATEX * selected_format)
'@ @'
static HRESULT
render_padding (RbufCtx &ctx, UINT32 &padding)
{
  const bool event_exclusive = ctx.is_exclusive && !ctx.push_timer;
  const char *mode = ctx.is_exclusive ? exclusive_mode_name (event_exclusive) : "Shared";
  const auto hr = ctx.client->GetCurrentPadding (&padding);
  if (hr != S_OK) {
    GST_WARNING ("%s GetCurrentPadding: 0x%08x, capacity %u frames",
        mode, (guint) hr, ctx.client_buf_size);
    return FAILED (hr) ? hr : E_UNEXPECTED;
  }
  // In exclusive Event mode the notification owns the entire packet.
  // Its padding cannot be used to decide how much data to request.
  if (!event_exclusive && padding > ctx.client_buf_size) {
    GST_WARNING ("%s GetCurrentPadding: %u frames exceeds capacity %u",
        mode, padding, ctx.client_buf_size);
    return AUDCLNT_E_INCORRECT_BUFFER_SIZE;
  }
  GST_LOG ("%s GetCurrentPadding: %u/%u frames", mode, padding, ctx.client_buf_size);
  return S_OK;
}

static void
log_render_submission (RbufCtx &ctx, UINT32 frames,
    const StillWasapiSubmission &result, HRESULT hr)
{
  const char *mode = ctx.is_exclusive ? exclusive_mode_name (!ctx.push_timer) : "Shared";
  if (hr != S_OK) {
    if (result.released) {
      GST_WARNING ("%s ReleaseBuffer(%u): 0x%08x, submission 0x%08x",
          mode, frames, (guint) result.release, (guint) hr);
    } else {
      GST_WARNING ("%s GetBuffer(%u): 0x%08x", mode, frames, (guint) result.get);
    }
  } else {
    GST_LOG ("%s GetBuffer/ReleaseBuffer: %u frames, flags 0x%08lx",
        mode, frames, result.flags);
  }
}

static gboolean
gst_wasapi2_rbuf_ctx_init (RbufCtxPtr & ctx, WAVEFORMATEX * selected_format)
'@
$rbuf = Update-WasapiSource $rbuf @'
static gboolean
gst_wasapi2_rbuf_ctx_init (RbufCtxPtr & ctx, WAVEFORMATEX * selected_format)
'@ @'
static gboolean
gst_wasapi2_rbuf_ctx_init (RbufCtxPtr & ctx, WAVEFORMATEX * selected_format,
    const GstAudioInfo * exact_info = nullptr, HRESULT * exclusive_result = nullptr,
    guint source_bits = 0, bool compatible = false)
'@
$rbuf = Update-WasapiSource $rbuf @'
  if (!selected_format) {
    GST_ERROR ("No selected format");
    return FALSE;
  }

  HRESULT hr;
  if (ctx->is_exclusive) {
'@ @'
  const bool exact_render = ctx->is_exclusive &&
      ctx->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER;
  if (exact_render ? !exact_info : !selected_format) {
    GST_ERROR ("No selected format");
    return FALSE;
  }

  HRESULT hr;
  if (exact_render) {
    StillWasapiLayout layout;
    hr = still_wasapi_describe_layout (*exact_info, layout) ?
        open_exclusive_render (*ctx, *exact_info, layout, source_bits, compatible) :
        AUDCLNT_E_UNSUPPORTED_FORMAT;
    if (hr != S_OK) {
      GST_WARNING ("Exclusive open endpoint %s: 0x%08x",
          ctx->device_id.c_str (), (guint) hr);
      *exclusive_result = hr;
      return FALSE;
    }

    auto &wave = ctx->exact_format.wave;
    ctx->caps = gst_audio_info_to_caps (exact_info);
    if (!ctx->caps) {
      *exclusive_result = E_OUTOFMEMORY;
      return FALSE;
    }

    GST_INFO ("Exact exclusive render mode %s, endpoint %s: source %s %d Hz %d ch, "
        "wire %s %lu Hz %u ch mask 0x%lx %u/%u bits, tag 0x%x, "
        "buffer %u frames (%.3f ms), segment %u frames",
        exclusive_mode_name (!ctx->push_timer), ctx->device_id.c_str (),
        gst_audio_format_to_string (GST_AUDIO_INFO_FORMAT (exact_info)),
        GST_AUDIO_INFO_RATE (exact_info), GST_AUDIO_INFO_CHANNELS (exact_info),
        ctx->exact_format.packing.endpoint_floating ? "float" : "integer",
        wave.Format.nSamplesPerSec, (guint) wave.Format.nChannels,
        ctx->exact_format.packing.layout.mask,
        (guint) (wave.Format.wFormatTag == WAVE_FORMAT_EXTENSIBLE ?
            wave.Samples.wValidBitsPerSample : wave.Format.wBitsPerSample),
        (guint) wave.Format.wBitsPerSample, (guint) wave.Format.wFormatTag,
        ctx->client_buf_size, 1000.0 * ctx->client_buf_size / wave.Format.nSamplesPerSec,
        ctx->period);
  } else if (ctx->is_exclusive) {
'@
$rbuf = Update-WasapiSource $rbuf @'
    hr = ctx->client->SetEventHandle (ctx->render_event);
    if (!gst_wasapi2_result (hr)) {
      GST_ERROR ("Couldn't set event handle");
      return FALSE;
    }

    hr = ctx->client->GetService (IID_PPV_ARGS (&ctx->render_client));
    if (!gst_wasapi2_result (hr)) {
      GST_ERROR ("Couldn't get render client handle");
      return FALSE;
    }
'@ @'
    if (!exact_render) {
      hr = ctx->client->SetEventHandle (ctx->render_event);
      if (!gst_wasapi2_result (hr)) {
        GST_ERROR ("Couldn't set event handle");
        return FALSE;
      }
    }

    hr = ctx->client->GetService (IID_PPV_ARGS (&ctx->render_client));
    if (!gst_wasapi2_result (hr) || !ctx->render_client) {
      GST_ERROR ("GetService(IAudioRenderClient): 0x%08x", (guint) hr);
      if (exact_render)
        *exclusive_result = FAILED (hr) ? hr : E_UNEXPECTED;
      return FALSE;
    }
'@
$rbuf = Update-WasapiSource $rbuf @'
  hr = ctx->client->GetBufferSize (&ctx->client_buf_size);
  if (!gst_wasapi2_result (hr)) {
    GST_ERROR ("Couldn't get buffer size");
    return FALSE;
  }
'@ @'
  if (!exact_render) {
    hr = ctx->client->GetBufferSize (&ctx->client_buf_size);
    if (!gst_wasapi2_result (hr)) {
      GST_ERROR ("Couldn't get buffer size");
      return FALSE;
    }
  }

  if (ctx->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER && !ctx->dummy_client) {
    hr = ctx->client->GetService (IID_PPV_ARGS (&ctx->audio_clock));
    if (ctx->capture)
      ctx->capture->ClockService (hr == S_OK && !ctx->audio_clock ? E_POINTER : hr);
    if (gst_wasapi2_result (hr) && ctx->audio_clock) {
      hr = ctx->audio_clock->GetFrequency (&ctx->clock_freq);
      if (ctx->capture)
        ctx->capture->ClockFrequency (hr == S_OK && !ctx->clock_freq ? E_UNEXPECTED : hr,
            ctx->clock_freq);
      if (!gst_wasapi2_result (hr) || ctx->clock_freq == 0) {
        GST_WARNING ("IAudioClock::GetFrequency failed: 0x%08x", (guint) hr);
        ctx->audio_clock.Reset ();
        ctx->clock_freq = 0;
      } else {
        GST_DEBUG ("IAudioClock frequency %" G_GUINT64_FORMAT " Hz", ctx->clock_freq);
      }
    } else {
      ctx->audio_clock.Reset ();
      ctx->clock_freq = 0;
    }
  }
'@
$rbuf = Update-WasapiSource $rbuf @'
    target = (GST_SECOND / 100) * buffer_size / wfx->nSamplesPerSec;
'@ @'
    target = gst_util_uint64_scale_round (buffer_size, GST_SECOND / 100,
        wfx->nSamplesPerSec);
'@
$rbuf = Update-WasapiSource $rbuf @'
  if (max_hns == 0)
    max_hns = default_period;

  REFERENCE_TIME target = min_hns;
  if (!low_latency && latency_time > 0)
    target = latency_time * 10;
'@ @'
  if (max_hns == 0)
    max_hns = default_period;
  max_hns = MAX (max_hns, min_hns);

  REFERENCE_TIME target = min_hns;
  if (!low_latency && latency_time > 0)
    target = MIN (latency_time, G_MAXINT64 / 10) * 10;
'@
$rbuf = Update-WasapiSource $rbuf @'
  auto endpoint_class = desc->endpoint_class;

  if ((endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_LOOPBACK_CAPTURE ||
'@ @'
  auto endpoint_class = desc->endpoint_class;
  const bool exact_render = desc->exclusive &&
      endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER;

  if (exact_render && (desc->device_id.empty () ||
          is_equal_device_id (desc->device_id.c_str (),
              gst_wasapi2_get_default_device_id (eRender)))) {
    GST_ERROR ("Exact exclusive render requires an explicit endpoint ID");
    return;
  }

  const auto diagnostic = g_getenv ("STILL_WASAPI_DIAGNOSTIC");
  const auto capture_device = g_getenv ("STILL_WASAPI_CAPTURE_ENDPOINT");
  const auto capture_dir = g_getenv ("STILL_WASAPI_CAPTURE_DIR");
  const bool force_push = g_strcmp0 (g_getenv ("STILL_WASAPI_FORCE_PUSH"), "1") == 0;
  const bool silent = g_strcmp0 (diagnostic, "silent") == 0;
  const bool capture = silent || g_strcmp0 (diagnostic, "submit") == 0;
  if (exact_render && ((diagnostic && !capture) || (force_push && !capture) ||
          (capture && (!capture_device || desc->device_id != capture_device ||
              !capture_dir || !g_file_test (capture_dir, G_FILE_TEST_IS_DIR))))) {
    GST_ERROR ("WASAPI diagnostics require an explicit mode, authorized endpoint and existing directory");
    return;
  }

  if ((endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_LOOPBACK_CAPTURE ||
'@
$rbuf = Update-WasapiSource $rbuf @'
  auto ctx = std::make_shared<RbufCtx> (desc->device_id);
'@ @'
  auto ctx = std::make_shared<RbufCtx> (desc->device_id);
  if (exact_render) {
    static std::atomic<guint64> serial {0};
    ctx->generation = ++serial;
    LARGE_INTEGER frequency = {};
    QueryPerformanceFrequency (&frequency);
    ctx->qpc_frequency = frequency.QuadPart;
    if (capture)
      ctx->capture.reset (new StillWasapiCapture (capture_dir, desc->device_id,
          ctx->generation, silent, force_push));
  }
'@
$rbuf = Update-WasapiSource $rbuf @'
  if (desc->exclusive) {
    if (!device) {
'@ @'
  if (desc->exclusive && !exact_render) {
    if (!device) {
'@
$rbuf = Update-WasapiSource $rbuf @'
  ctx->supported_caps = gst_wasapi2_wfx_list_to_caps (ctx->formats);
'@ @'
  ctx->supported_caps = exact_render ? gst_caps_from_string (STILL_WASAPI_EXACT_CAPS) :
      gst_wasapi2_wfx_list_to_caps (ctx->formats);
'@
$rbuf = Update-WasapiSource $rbuf @'
  ctx->device = device;
'@ @'
  ctx->device = device;
  if (device) {
    static const PROPERTYKEY still_pkey_friendly_name = {
      { 0xa45c254e, 0xdf1c, 0x4efd, { 0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0 } },
      14
    };
    ComPtr<IPropertyStore> name_props;
    if (SUCCEEDED (device->OpenPropertyStore (STGM_READ, &name_props)) && name_props) {
      PROPVARIANT var;
      PropVariantInit (&var);
      if (SUCCEEDED (name_props->GetValue (still_pkey_friendly_name, &var)) &&
          var.vt == VT_LPWSTR && var.pwszVal) {
        ctx->friendly_name = var.pwszVal;
      }
      PropVariantClear (&var);
    }
  }
'@
$rbuf = Update-WasapiSource $rbuf @'
  if (!desc->mix_format) {
'@ @'
  if (exact_render || !desc->mix_format) {
'@
$rbuf = Update-WasapiSource $rbuf @'
            priv->configured_allow_dummy = priv->allow_dummy;
'@ @'
            priv->configured_allow_dummy = priv->allow_dummy &&
                !(priv->exclusive &&
                    priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER);
'@
$rbuf = Update-WasapiSource $rbuf @'
        if (!priv->configured_allow_dummy)
          return FALSE;

        priv->ctx = nullptr;
'@ @'
        if (!priv->configured_allow_dummy) {
          gst_clear_caps (&rbuf_caps);
          return FALSE;
        }

        priv->ctx = nullptr;
'@
$rbuf = Set-WasapiSection $rbuf @'
  /* Preroll data with silent data */
'@ @'
  /* Warm up device, first Start() call may take long if device is in idle state.
'@ @'
  /* Exact exclusive render preloads separately on the worker's Start command. */
  if (ctx->render_client && !ctx->dummy_client && !exact_render) {
    UINT32 padding = 0;
    hr = render_padding (*ctx, padding);
    if (hr != S_OK)
      return FALSE;
    const auto frames = MIN (ctx->client_buf_size - padding, ctx->period);
    if (frames) {
      const BYTE silence = ctx->mix_format->wBitsPerSample == 8 ? 0x80 : 0;
      StillWasapiSubmission result;
      hr = still_wasapi_submit_period (ctx->render_client.Get (), frames,
          ctx->mix_format->nBlockAlign, silence, nullptr, 0, true, false, result);
      log_render_submission (*ctx, frames, result, hr);
      if (hr != S_OK)
        return FALSE;
      ctx->client_dirty = true;
      ctx->hw_written_frames += frames;
    }
  }
'@
$rbuf = Update-WasapiSource $rbuf @'
  /* Allocates staging buffer for exclusive mode, since we should fill
   * endpoint buffer at once */
  if (ctx->is_exclusive && ctx->render_client) {
    ctx->exclusive_period_bytes = ctx->period * GST_AUDIO_INFO_BPF (&info);
    ctx->exclusive_staging.resize (ctx->exclusive_period_bytes);
    ctx->exclusive_staging_filled = 0;
  }
'@ @'
  if (exact_render) {
    if (!ctx->period || ctx->period > ctx->client_buf_size ||
        ctx->client_buf_size > static_cast<guint> (G_MAXINT / GST_AUDIO_INFO_BPF (exact_info))) {
      *exclusive_result = E_INVALIDARG;
      return FALSE;
    }

    const auto bpf = ctx->exact_format.wave.Format.nBlockAlign;
    const gsize staging_frames = static_cast<gsize> (MAX (ctx->period, ctx->client_buf_size));
    ctx->exclusive_staging.resize (staging_frames * bpf);
    ctx->exclusive_staging_filled = 0;
    ctx->exclusive_staging_silent = false;
    if (ctx->capture)
      ctx->capture->Configure (ctx->exact_format, ctx->period, ctx->client_buf_size,
          ctx->push_timer != nullptr);
  }
'@
$rbuf = Update-WasapiSource $rbuf @'
struct GstWasapi2RbufPrivate
'@ @'
struct DelayClock
{
  guint base_delay = 0;
  UINT32 rate = 0;
  LARGE_INTEGER qpc = {};
  bool running = false;
};

struct GstWasapi2RbufPrivate
'@
$rbuf = Set-WasapiSection $rbuf @'
static HRESULT
gst_wasapi2_rbuf_process_write (GstWasapi2Rbuf * self)
'@ @'
static HRESULT
fill_loopback_silence
'@ @'
static void
clear_delay_clock (GstWasapi2Rbuf * self)
{
  auto priv = self->priv;
  std::lock_guard<std::mutex> lk (priv->delay_lock);
  priv->delay_clock = {};
}

static void
update_delay_clock (GstWasapi2Rbuf * self, bool running,
    const UINT32 * known_padding = nullptr)
{
  auto priv = self->priv;
  if (!priv->ctx || !priv->ctx->init_done || !priv->ctx->mix_format) {
    clear_delay_clock (self);
    return;
  }

  auto &ctx = *priv->ctx;
  const UINT32 rate = ctx.mix_format->nSamplesPerSec;
  guint base_delay = 0;
  bool have_delay = false;

  if (ctx.audio_clock && ctx.clock_freq > 0) {
    UINT64 pos = 0, clock_qpc = 0;
    const auto hr = ctx.audio_clock->GetPosition (&pos, ctx.capture ? &clock_qpc : nullptr);
    if (ctx.capture)
      ctx.capture->ObserveClock (hr, pos, clock_qpc, ctx.hw_written_frames, ctx.running);
    if (SUCCEEDED (hr)) {
      const guint64 played = gst_util_uint64_scale_round (pos, rate, ctx.clock_freq);
      guint64 queued = ctx.hw_written_frames > played ?
          (ctx.hw_written_frames - played) : 0;
      const guint64 max_queued = static_cast<guint64> (ctx.client_buf_size) * 4;
      if (queued > max_queued)
        queued = max_queued;
      base_delay = static_cast<guint> (MIN (queued, static_cast<guint64> (G_MAXUINT)));
      have_delay = true;
    }
  }

  if (!have_delay) {
    UINT32 padding = 0;
    if (known_padding) {
      padding = *known_padding;
      have_delay = true;
    } else if (render_padding (ctx, padding) == S_OK) {
      have_delay = true;
    }
    if (have_delay) {
      base_delay = (ctx.is_exclusive && !ctx.push_timer && padding == 0) ?
          ctx.period : padding;
    } else {
      base_delay = ctx.is_exclusive ? ctx.period : 0;
    }
  }

  LARGE_INTEGER now = {};
  QueryPerformanceCounter (&now);
  std::lock_guard<std::mutex> lk (priv->delay_lock);
  priv->delay_clock.base_delay = base_delay;
  priv->delay_clock.rate = rate;
  priv->delay_clock.qpc = now;
  priv->delay_clock.running = running;
}

static HRESULT
arm_next_exclusive_push_timer (RbufCtx &ctx, const LARGE_INTEGER &qpc_freq)
{
  LARGE_INTEGER now = {};
  QueryPerformanceCounter (&now);
  LONGLONG qpc_step = (ctx.push_period * qpc_freq.QuadPart + 5000000LL) / 10000000LL;
  if (qpc_step < 1)
    qpc_step = 1;
  ctx.push_next_due.QuadPart += qpc_step;
  LONGLONG delay_100ns = ctx.push_period;
  if (ctx.push_next_due.QuadPart <= now.QuadPart) {
    ctx.push_next_due.QuadPart = now.QuadPart + qpc_step;
  } else {
    const LONGLONG delta_qpc = ctx.push_next_due.QuadPart - now.QuadPart;
    delay_100ns = (delta_qpc * 10000000LL) / qpc_freq.QuadPart;
    if (delay_100ns < 1000)
      delay_100ns = 1000;
  }

  LARGE_INTEGER due_time;
  due_time.QuadPart = -delay_100ns;
  if (!SetWaitableTimer (ctx.push_timer, &due_time, 0, nullptr, nullptr, FALSE)) {
    const auto hr = HRESULT_FROM_WIN32 (GetLastError ());
    GST_ERROR ("Exclusive Push SetWaitableTimer: 0x%08x", (guint) hr);
    return FAILED (hr) ? hr : E_FAIL;
  }
  return S_OK;
}

static HRESULT
gst_wasapi2_rbuf_process_write (GstWasapi2Rbuf * self)
{
  auto rb = GST_AUDIO_RING_BUFFER_CAST (self);
  auto priv = self->priv;
  auto &ctx = *priv->ctx;
  if (!ctx.render_client)
    return E_UNEXPECTED;

  UINT32 padding = 0;
  auto hr = render_padding (ctx, padding);
  if (hr != S_OK)
    return hr;

  const auto bpf = GST_AUDIO_INFO_BPF (&rb->spec.info);
  const auto muted = priv->mute.load (std::memory_order_acquire) ||
      priv->volume.load (std::memory_order_acquire) == 0.0;
  const BYTE silence = ctx.mix_format->wBitsPerSample == 8 ? 0x80 : 0;
  auto remaining = ctx.client_buf_size - padding;
  while (remaining) {
    gint segment = 0, len = 0;
    guint8 *source = nullptr;
    const bool has_segment = gst_audio_ring_buffer_prepare_read (rb, &segment,
        &source, &len);
    auto frames = remaining;
    if (has_segment) {
      len -= priv->segoffset;
      if (len <= 0 || len % bpf != 0)
        return E_UNEXPECTED;
      frames = MIN (remaining, static_cast<UINT32> (len / bpf));
      source += priv->segoffset;
    }

    StillWasapiSubmission result;
    BYTE *data = nullptr;
    result.get = ctx.render_client->GetBuffer (frames, &data);
    if (result.get != S_OK) {
      hr = FAILED (result.get) ? result.get : E_UNEXPECTED;
      log_render_submission (ctx, frames, result, hr);
      return hr;
    }
    const auto bytes = static_cast<gsize> (frames) * bpf;
    if (!data || muted || !has_segment) {
      if (data)
        std::memset (data, silence, bytes);
    } else {
      result.flags = 0;
      if (ctx.is_s24in32)
        s24lsb_to_s24_msb (data, source, bytes);
      else
        std::memcpy (data, source, bytes);
    }

    result.release = ctx.render_client->ReleaseBuffer (frames, result.flags);
    result.released = true;
    hr = result.release != S_OK ?
        (FAILED (result.release) ? result.release : E_UNEXPECTED) :
        (data ? S_OK : E_POINTER);
    log_render_submission (ctx, frames, result, hr);
    if (hr != S_OK)
      return hr;

    priv->write_frame_offset += frames;
    ctx.hw_written_frames += frames;
    remaining -= frames;
    if (has_segment) {
      priv->segoffset += static_cast<gint> (bytes);
      if (priv->segoffset == rb->spec.segsize) {
        gst_audio_ring_buffer_clear (rb, segment);
        gst_audio_ring_buffer_advance (rb, 1);
        priv->segoffset = 0;
      }
    }
  }
  update_delay_clock (self, true);
  return S_OK;
}

static HRESULT
gst_wasapi2_rbuf_submit_exclusive (GstWasapi2Rbuf *self, RbufCtx &ctx,
    UINT32 frames, bool settled_silent, bool prefill)
{
  const auto &pack = ctx.exact_format.packing;
  const BYTE silence = pack.endpoint_bytes == 1 ? 0x80 : 0;
  const bool force_silent = ctx.capture && ctx.capture->Silent ();
  StillWasapiSubmission result;
  const auto hr = still_wasapi_submit_period (ctx.render_client.Get (),
      frames, ctx.exact_format.wave.Format.nBlockAlign, silence,
      ctx.exclusive_staging.data (), settled_silent ? 0 : frames,
      settled_silent, force_silent, result);
  if (hr != S_OK)
    log_render_submission (ctx, frames, result, hr);
  const StillWasapiPacket empty;
  const auto &packet = prefill ? empty : ctx.staged_packet;
  if (hr == S_OK && !prefill && !force_silent) {
    auto rb = GST_AUDIO_RING_BUFFER_CAST (self);
    const bool started = ctx.staged_ring_frames && ctx.staged_revision == self->priv->observation.Revision () &&
        g_atomic_int_get (&rb->state) == GST_AUDIO_RING_BUFFER_STATE_STARTED;
    self->priv->health.Submitted (frames, packet, result, started, ctx.staged_ramp.target == 0.0);
  }
  if (ctx.capture)
    ctx.capture->Record (prefill, frames, ctx.exclusive_staging.data (), packet, result);
  if (!force_silent && ctx.observation)
    ctx.observation->Publish (ctx.staged_revision, ctx.generation,
        ctx.qpc_frequency, frames, prefill, pack, packet, result);

  // Retain staging, ring offsets and PRNG state until a ReleaseBuffer succeeds.
  if (!prefill && (result.get == AUDCLNT_E_BUFFER_ERROR ||
          result.get == AUDCLNT_E_BUFFER_TOO_LARGE) &&
      ++ctx.exclusive_buffer_misses < 3)
    return S_FALSE;
  if (hr == S_OK)
    ctx.exclusive_buffer_misses = 0;
  return hr;
}

static void
stage_exclusive_period (GstAudioRingBuffer *rb, GstWasapi2RbufPrivate &priv,
    RbufCtx &ctx, UINT32 frames, double target_gain)
{
  const auto &pack = ctx.exact_format.packing;
  const auto bpf = GST_AUDIO_INFO_BPF (&rb->spec.info);
  const auto wire_bpf = ctx.exact_format.wave.Format.nBlockAlign;
  const BYTE silence = pack.endpoint_bytes == 1 ? 0x80 : 0;
  const auto segment_frames = static_cast<guint> (rb->samples_per_seg);
  const auto segment_count = static_cast<guint> (rb->spec.segtotal);
  const auto read_offset = static_cast<guint> (priv.segoffset / bpf);

  ctx.staged_revision = priv.observation.Revision ();
  ctx.staged_ramp = ctx.gain_ramp;
  ctx.staged_ramp.SetTarget (target_gain);
  ctx.staged_packet = {};
  ctx.exclusive_staging_filled = frames;
  ctx.staged_ring_frames = 0;
  ctx.exclusive_staging_silent = true;
  std::memset (ctx.exclusive_staging.data (), silence, static_cast<gsize> (frames) * wire_bpf);

  if (g_atomic_int_get (&rb->state) != GST_AUDIO_RING_BUFFER_STATE_STARTED ||
      !segment_frames || !segment_count)
    return;

  const bool tracked = priv.committed && priv.tracked_commit.load ();
  ctx.staged_packet.source_known = tracked;
  const guint64 segment = gst_audio_ring_buffer_get_segdone (rb) -
      (tracked ? gst_audio_ring_buffer_get_segbase (rb) : 0);
  const guint64 first_frame = segment * segment_frames + read_offset;
  ctx.staged_ring_frames = MIN (frames, segment_frames * segment_count - read_offset);
  bool has_source = false;
  for (UINT32 offset = 0; offset < ctx.staged_ring_frames;) {
    const guint64 frame = first_frame + offset;
    const gsize slot = static_cast<gsize> (frame / segment_frames % segment_count);
    const guint in_segment = frame % segment_frames;
    const guint nframes = MIN (ctx.staged_ring_frames - offset, segment_frames - in_segment);
    const gsize ring_frame = slot * segment_frames + in_segment;
    for (guint i = 0; i < nframes;) {
      if (tracked && priv.committed[ring_frame + i].load (std::memory_order_acquire) != frame + i + 1) {
        ++i;
        continue;
      }
      const guint start = i++;
      while (i < nframes && (!tracked ||
              priv.committed[ring_frame + i].load (std::memory_order_acquire) == frame + i + 1))
        ++i;
      const guint count = i - start;
      has_source = true;
      if (tracked)
        ctx.staged_packet.AddSource (offset + start, frame + start, count);
      still_wasapi_pack_frames_ramped (pack,
          ctx.exclusive_staging.data () + static_cast<gsize> (offset + start) * wire_bpf,
          rb->memory + (ring_frame + start) * bpf, count, target_gain, ctx.staged_ramp,
          &ctx.staged_packet.processing);
    }
    offset += nframes;
  }
  ctx.exclusive_staging_silent = !has_source ||
      (!ctx.staged_packet.processing.gain_ramp &&
          ctx.staged_packet.processing.gain_first == 0.0 &&
          ctx.staged_packet.processing.gain_last == 0.0);
}

static void
consume_exclusive_period (GstAudioRingBuffer *rb, GstWasapi2RbufPrivate &priv, RbufCtx &ctx)
{
  if (ctx.staged_ring_frames != 0) {
    auto bytes = priv.segoffset + static_cast<guint64> (ctx.staged_ring_frames) *
        GST_AUDIO_INFO_BPF (&rb->spec.info);
    const guint segments = static_cast<guint> (bytes / rb->spec.segsize);
    const guint64 current = gst_audio_ring_buffer_get_segdone (rb);
    const bool tracked = priv.committed && priv.tracked_commit.load ();
    const guint64 base = tracked ? gst_audio_ring_buffer_get_segbase (rb) : 0;
    for (guint i = 0; i < segments; ++i)
      gst_audio_ring_buffer_clear (rb, static_cast<gint> ((current - base + i) % rb->spec.segtotal));
    priv.segoffset = static_cast<gint> (bytes % rb->spec.segsize);
    if (segments)
      gst_audio_ring_buffer_advance (rb, segments);
  }
  ctx.gain_ramp = ctx.staged_ramp;
  ctx.exclusive_staging_filled = 0;
}

static HRESULT
gst_wasapi2_rbuf_process_write_exclusive (GstWasapi2Rbuf * self)
{
  auto rb = GST_AUDIO_RING_BUFFER_CAST (self);
  auto priv = self->priv;
  auto &ctx = *priv->ctx;
  UINT32 padding = 0;
  auto hr = render_padding (ctx, padding);
  if (hr != S_OK)
    return hr;

  const bool push = ctx.push_timer != nullptr;
  if (push) {
    hr = arm_next_exclusive_push_timer (ctx, priv->qpc_freq);
    if (hr != S_OK)
      return hr;
  }
  if ((push && padding == ctx.client_buf_size) ||
      (!push && static_cast<UINT64> (padding) >= static_cast<UINT64> (ctx.client_buf_size) * 2)) {
    update_delay_clock (self, true, &padding);
    return S_OK;
  }

  const UINT32 available = push ? ctx.client_buf_size - padding : ctx.client_buf_size;
  if (ctx.exclusive_staging_filled && ctx.staged_revision != priv->observation.Revision ())
    ctx.exclusive_staging_filled = 0;

  if (!ctx.exclusive_staging_filled) {
    const double target_gain = priv->mute.load (std::memory_order_acquire) ? 0.0 :
        priv->volume.load (std::memory_order_acquire);
    stage_exclusive_period (rb, *priv, ctx, available, target_gain);
    if (push && ctx.staged_packet.source_known) {
      // Push can send an exact partial packet; send only enough fill when
      // no source data is available to maintain the endpoint queue.
      auto &packet = ctx.staged_packet;
      if (!packet.valid && padding >= ctx.period) {
        ctx.exclusive_staging_filled = 0;
        update_delay_clock (self, true, &padding);
        return S_OK;
      }
      const UINT32 frames = packet.valid ? (packet.contiguous ?
          packet.first_offset + packet.valid : available) : MIN (available, ctx.period - padding);
      ctx.exclusive_staging_filled = frames;
      ctx.staged_ring_frames = MIN (ctx.staged_ring_frames, frames);
    }
  }

  const auto frames = static_cast<UINT32> (ctx.exclusive_staging_filled);
  if (frames > available) {
    update_delay_clock (self, true, &padding);
    return S_OK;
  }
  hr = gst_wasapi2_rbuf_submit_exclusive (self, ctx, frames, ctx.exclusive_staging_silent, false);
  if (hr == S_FALSE)
    return S_OK;
  if (hr != S_OK)
    return hr;

  consume_exclusive_period (rb, *priv, ctx);
  priv->write_frame_offset += frames;
  ctx.hw_written_frames += frames;
  update_delay_clock (self, true);
  return S_OK;
}
'@
$rbuf = Update-WasapiSource $rbuf @'
  std::atomic<float> volume = { 1.0 };
  std::atomic<bool> mute = { false };
'@ @'
  std::atomic<double> volume = { 1.0 };
  std::atomic<bool> mute = { false };
  std::atomic<bool> needs_reset = { false };
  std::mutex delay_lock;
  DelayClock delay_clock;
  StillWasapiObservation observation;
  StillWasapiHealth health;
  std::atomic<bool> compatible {false};
  std::atomic<guint> source_bits {0};
  // Tags distinguish actual producer writes from untouched ring silence or
  // recycled contents. Index by logical segment (the default commit's layout).
  std::unique_ptr<std::atomic<guint64>[]> committed;
  gsize committed_size = 0;
  std::atomic<bool> tracked_commit {true};
'@
$rbuf = Update-WasapiSource $rbuf @'
  priv->volume = (float) volume;
'@ @'
  priv->volume.store (std::isfinite (volume) ? CLAMP (volume, 0.0, 1.0) : 0.0,
      std::memory_order_release);
'@
$rbuf = Update-WasapiSource $rbuf @'
static guint gst_wasapi2_rbuf_delay (GstAudioRingBuffer * buf);
'@ @'
static guint gst_wasapi2_rbuf_delay (GstAudioRingBuffer * buf);
static void gst_wasapi2_rbuf_clear_all (GstAudioRingBuffer * buf);
static guint gst_wasapi2_rbuf_commit (GstAudioRingBuffer *buf, guint64 *sample,
    guint8 *data, gint in_samples, gint out_samples, gint *accum);
'@
$rbuf = Update-WasapiSource $rbuf @'
  ring_buffer_class->delay = GST_DEBUG_FUNCPTR (gst_wasapi2_rbuf_delay);
'@ @'
  ring_buffer_class->delay = GST_DEBUG_FUNCPTR (gst_wasapi2_rbuf_delay);
  ring_buffer_class->clear_all = GST_DEBUG_FUNCPTR (gst_wasapi2_rbuf_clear_all);
  ring_buffer_class->commit = GST_DEBUG_FUNCPTR (gst_wasapi2_rbuf_commit);
'@
$rbuf = Set-WasapiSection $rbuf @'
static guint
gst_wasapi2_rbuf_delay (GstAudioRingBuffer * buf)
'@ @'
GstWasapi2Rbuf *
gst_wasapi2_rbuf_new
'@ @'
static void
gst_wasapi2_rbuf_clear_all (GstAudioRingBuffer * buf)
{
  auto priv = GST_WASAPI2_RBUF (buf)->priv;
  priv->health.Flush ();
  priv->observation.Invalidate ();
  GST_AUDIO_RING_BUFFER_CLASS (parent_class)->clear_all (buf);
  for (gsize i = 0; i < priv->committed_size; ++i)
    priv->committed[i].store (0, std::memory_order_relaxed);
  priv->tracked_commit = true;
  // A flush while paused invalidates both staged data and the endpoint queue.
  priv->needs_reset.store (true, std::memory_order_release);
}

void
still_wasapi_rbuf_set_precision (GstWasapi2Rbuf *rbuf, bool compatible)
{
  rbuf->priv->compatible = compatible;
}

bool
still_wasapi_rbuf_get_precision (GstWasapi2Rbuf *rbuf)
{
  return rbuf->priv->compatible.load ();
}

void
still_wasapi_rbuf_set_source_bits (GstWasapi2Rbuf *rbuf, guint bits)
{
  rbuf->priv->source_bits = bits;
}

guint
still_wasapi_rbuf_get_source_bits (GstWasapi2Rbuf *rbuf)
{
  return rbuf->priv->source_bits.load ();
}

StillWasapiHealth &
still_wasapi_rbuf_health (GstWasapi2Rbuf *rbuf)
{
  return rbuf->priv->health;
}

GstStructure *
still_wasapi_rbuf_get_submission (GstWasapi2Rbuf *rbuf)
{
  return rbuf->priv->observation.Read ();
}

static guint
gst_wasapi2_rbuf_commit (GstAudioRingBuffer *buf, guint64 *sample, guint8 *data,
    gint in_samples, gint out_samples, gint *accum)
{
  const auto commit = GST_AUDIO_RING_BUFFER_CLASS (parent_class)->commit;
  auto priv = GST_WASAPI2_RBUF (buf)->priv;
  if (!priv->committed || in_samples <= 0)
    return commit (buf, sample, data, in_samples, out_samples, accum);

  if (in_samples != out_samples || !priv->tracked_commit.load ()) {
    // Keep upstream trick-play/resampling behavior. Such frames do not have
    // the 1:1 timeline provenance advertised by the ordinary exact path.
    priv->tracked_commit = false;
    priv->health.Invalidate ();
    priv->observation.Invalidate ();
    return commit (buf, sample, data, in_samples, out_samples, accum);
  }

  const auto sps = static_cast<guint> (buf->samples_per_seg);
  const auto bpf = GST_AUDIO_INFO_BPF (&buf->spec.info);
  guint written = 0;
  while (written < static_cast<guint> (in_samples)) {
    const guint64 start = *sample;
    const guint count = MIN (static_cast<guint> (in_samples) - written,
        sps - static_cast<guint> (start % sps));
    const auto accepted = commit (buf, sample, data + static_cast<gsize> (written) * bpf,
        count, count, accum);
    if (accepted > count)
      return accepted;
    const auto logical_read = gst_audio_ring_buffer_get_segdone (buf) -
        gst_audio_ring_buffer_get_segbase (buf);
    if (start / sps >= logical_read) {
      const auto slot = (start / sps % buf->spec.segtotal) * sps + start % sps;
      for (guint i = 0; i < accepted; ++i)
        priv->committed[slot + i].store (start + i + 1, std::memory_order_release);
    }
    written += accepted;
    if (accepted != count)
      break;
  }
  return written;
}

static guint
gst_wasapi2_rbuf_delay (GstAudioRingBuffer * buf)
{
  auto priv = GST_WASAPI2_RBUF (buf)->priv;
  DelayClock snap;
  {
    std::lock_guard<std::mutex> lk (priv->delay_lock);
    snap = priv->delay_clock;
  }
  if (!snap.running || snap.base_delay == 0 || snap.rate == 0 ||
      priv->qpc_freq.QuadPart <= 0)
    return snap.base_delay;

  LARGE_INTEGER now = {};
  QueryPerformanceCounter (&now);
  const LONGLONG elapsed_qpc = now.QuadPart - snap.qpc.QuadPart;
  if (elapsed_qpc <= 0)
    return snap.base_delay;

  const guint64 elapsed_frames = gst_util_uint64_scale (
      static_cast<guint64> (elapsed_qpc), snap.rate,
      static_cast<guint64> (priv->qpc_freq.QuadPart));
  return elapsed_frames >= snap.base_delay ?
      0u : static_cast<guint> (snap.base_delay - elapsed_frames);
}
'@
$rbuf = Update-WasapiSource $rbuf @'
static void
gst_wasapi2_rbuf_post_open_error (GstWasapi2Rbuf * self,
'@ @'
static void
gst_wasapi2_rbuf_publish_endpoint_pcm (GstWasapi2Rbuf * self,
    const RbufCtx *ctx)
{
  if (!ctx)
    self->priv->observation.Invalidate ();
  auto parent = g_weak_ref_get (&self->priv->parent);
  if (!parent)
    return;
  g_object_set_data_full (G_OBJECT (parent), "still-wasapi-endpoint-pcm",
      ctx ? still_wasapi_endpoint_pcm (ctx->exact_format, ctx->generation) : nullptr,
      [] (gpointer data) { gst_structure_free (static_cast<GstStructure *> (data)); });
  g_object_unref (parent);
}

static void
gst_wasapi2_rbuf_post_open_error (GstWasapi2Rbuf * self,
'@
$rbuf = Update-WasapiSource $rbuf @'
  auto error_msg = gst_wasapi2_util_get_error_message (hr);
'@ @'
  gst_wasapi2_rbuf_publish_endpoint_pcm (self, nullptr);
  auto error_msg = gst_wasapi2_util_get_error_message (hr);
'@
$rbuf = Update-WasapiSource $rbuf @'
  guint client_buf_size = 0;
  gint period_frames = 480;
'@ @'
  guint client_buf_size = 0;
  gint period_frames = 480;
  const bool exact_render = priv->exclusive &&
      priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER;
  if (exact_render)
    gst_wasapi2_rbuf_publish_endpoint_pcm (self, nullptr);
'@
$rbuf = Update-WasapiSource $rbuf @'
  gst_audio_format_info_fill_silence (buf->spec.info.finfo,
      buf->memory, buf->size);

  return TRUE;
'@ @'
  gst_audio_format_info_fill_silence (buf->spec.info.finfo,
      buf->memory, buf->size);

  if (exact_render && priv->ctx && priv->ctx->init_done) {
    priv->committed_size = buf->size / GST_AUDIO_INFO_BPF (&spec->info);
    priv->committed.reset (new std::atomic<guint64>[priv->committed_size]);
    for (gsize i = 0; i < priv->committed_size; ++i)
      priv->committed[i].store (0, std::memory_order_relaxed);
    priv->tracked_commit = true;
    if (!priv->ctx->capture || !priv->ctx->capture->Silent ())
      priv->health.Configure (priv->ctx->push_timer != nullptr);
    gst_wasapi2_rbuf_publish_endpoint_pcm (self, priv->ctx.get ());
  }
  return TRUE;
'@
$rbuf = Set-WasapiSection $rbuf @'
      WAVEFORMATEX *matching = nullptr;
'@ @'
      if (!ret) {
        GST_WARNING_OBJECT (self, "Couldn't initialize ctx");
'@ @'
      WAVEFORMATEX *matching = nullptr;
      if (!exact_render) {
        for (guint i = 0; i < priv->ctx->formats->len && !matching; i++) {
          GstCaps *format_caps = nullptr;
          auto format = (WAVEFORMATEX *) g_ptr_array_index (priv->ctx->formats, i);
          gst_wasapi2_util_parse_waveformatex (format, &format_caps, nullptr);
          if (format_caps && gst_caps_can_intersect (rbuf_caps, format_caps))
            matching = gst_wasapi2_copy_wfx (format);
          gst_clear_caps (&format_caps);
        }

        if (!matching)
          matching = gst_wasapi2_audio_info_to_wfx (&spec->info);

        if (!matching) {
          GST_ERROR_OBJECT (self, "Couldn't build wave format from caps %"
              GST_PTR_FORMAT, rbuf_caps);
          gst_clear_caps (&rbuf_caps);
          return FALSE;
        }
      }

      HRESULT exclusive_result = E_FAIL;
      auto ret = gst_wasapi2_rbuf_ctx_init (priv->ctx, matching,
          exact_render ? &spec->info : nullptr, &exclusive_result,
          priv->source_bits.load (), priv->compatible.load ());
      if (exact_render)
        priv->ctx->Trace ("open-result", ret ? priv->ctx->Mode () : nullptr,
            ret ? S_OK : exclusive_result);
      gst_wasapi2_free_wfx (matching);

      if (!ret && exact_render) {
        auto parent = g_weak_ref_get (&priv->parent);
        if (parent) {
          if (exclusive_result == AUDCLNT_E_UNSUPPORTED_FORMAT) {
            GST_ELEMENT_ERROR (parent, STREAM, FORMAT,
                ("The selected device does not support this audio format in exclusive mode."),
                ("Endpoint %s, source %" GST_PTR_FORMAT ", HRESULT 0x%08x",
                    priv->device_id.c_str (), rbuf_caps, (guint) exclusive_result));
          } else {
            GST_ELEMENT_ERROR (parent, RESOURCE, OPEN_WRITE,
                ("Could not open the selected device for exact exclusive playback."),
                ("Endpoint %s, source %" GST_PTR_FORMAT ", HRESULT 0x%08x",
                    priv->device_id.c_str (), rbuf_caps, (guint) exclusive_result));
          }
          g_object_unref (parent);
        }
        gst_caps_unref (rbuf_caps);
        return FALSE;
      }
'@
$rbuf = Update-WasapiSource $rbuf @'
  gint target_frames = rate / 2;        /* 500ms duration */
'@ @'
  gint target_frames = rate;            /* 1000ms duration */
'@
$rbuf = Update-WasapiSource $rbuf @'
  GstAudioChannelPosition *position = nullptr;
  gst_wasapi2_util_waveformatex_to_channel_mask (priv->mix_format, &position);
  if (position)
    gst_audio_ring_buffer_set_channel_positions (buf, position);
  g_free (position);
'@ @'
  if (exact_render) {
    // The packer applies the Windows channel order after reading the Gst ring.
    gst_audio_ring_buffer_set_channel_positions (buf, spec->info.position);
  } else {
    GstAudioChannelPosition *position = nullptr;
    gst_wasapi2_util_waveformatex_to_channel_mask (priv->mix_format, &position);
    if (position)
      gst_audio_ring_buffer_set_channel_positions (buf, position);
    g_free (position);
  }
'@
$rbuf = Update-WasapiSource $rbuf @'
  spec->seglatency = 2;
'@ @'
  spec->seglatency = priv->ctx && priv->ctx->push_timer ?
      MAX (2u, 1u + (client_buf_size - 1) / period_frames) : 2;
'@
$rbuf = Set-WasapiSection $rbuf @'
static gboolean
gst_wasapi2_rbuf_stop_internal (GstWasapi2Rbuf * self)
'@ @'
static inline gint32
rshift8_32
'@ @'
static gboolean
gst_wasapi2_rbuf_stop_internal (GstAudioRingBuffer * buf, bool pause)
{
  auto self = GST_WASAPI2_RBUF (buf);
  self->priv->health.Pause ();
  auto cmd = std::make_shared < CommandData > (
      pause ? CommandType::Pause : CommandType::Stop);
  gst_wasapi2_rbuf_push_command (self, cmd);

  // The I/O worker may be finishing gst_audio_ring_buffer_advance(), which
  // takes the ring lock to wake a blocked producer.
  GST_OBJECT_UNLOCK (buf);
  WaitForSingleObject (cmd->event_handle, INFINITE);
  GST_OBJECT_LOCK (buf);

  return !pause || gst_wasapi2_result (cmd->hr);
}

static gboolean
gst_wasapi2_rbuf_stop (GstAudioRingBuffer * buf)
{
  GST_DEBUG_OBJECT (buf, "Stop");
  return gst_wasapi2_rbuf_stop_internal (buf, false);
}

static gboolean
gst_wasapi2_rbuf_pause (GstAudioRingBuffer * buf)
{
  GST_DEBUG_OBJECT (buf, "Pause");
  return gst_wasapi2_rbuf_stop_internal (buf, true);
}
'@
$rbuf = Update-WasapiSource $rbuf @'
static void
gst_wasapi2_rbuf_start_monitor_timer (GstWasapi2Rbuf * self)
{
  auto priv = self->priv;

  if (priv->monitor_timer_armed)
    return;
'@ @'
static void
gst_wasapi2_rbuf_start_monitor_timer (GstWasapi2Rbuf * self)
{
  auto priv = self->priv;

  if (priv->monitor_timer_armed || (priv->ctx && priv->ctx->is_exclusive &&
          priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER))
    return;
'@
$rbuf = Set-WasapiSection $rbuf @'
static HRESULT
gst_wasapi2_rbuf_process_start (GstWasapi2Rbuf * self, gboolean reset_offset)
'@ @'
static void
gst_wasapi2_rbuf_discard_frames
'@ @'
static HRESULT
prefill_exclusive (GstWasapi2Rbuf *self, RbufCtx &ctx)
{
  const bool push = ctx.push_timer != nullptr;
  if (!push && !ResetEvent (ctx.render_event)) {
    const auto hr = HRESULT_FROM_WIN32 (GetLastError ());
    GST_WARNING_OBJECT (self, "Exclusive Event ResetEvent: 0x%08x", (guint) hr);
    return FAILED (hr) ? hr : E_FAIL;
  }

  UINT32 padding = 0;
  auto hr = render_padding (ctx, padding);
  if (hr != S_OK)
    return hr;
  const auto frames = push ? ctx.client_buf_size - padding : ctx.client_buf_size;
  if (frames) {
    hr = gst_wasapi2_rbuf_submit_exclusive (self, ctx, frames, true, true);
    if (hr != S_OK)
      return hr;
    ctx.client_dirty = true;
    ctx.hw_written_frames += frames;
  }
  return S_OK;
}

static HRESULT
start_exclusive_push_timer (RbufCtx &ctx, const LARGE_INTEGER &qpc_freq)
{
  ctx.AcquirePushTimerPeriod ();
  LARGE_INTEGER now = {};
  QueryPerformanceCounter (&now);
  LONGLONG qpc_step = (ctx.push_period * qpc_freq.QuadPart + 5000000LL) / 10000000LL;
  if (qpc_step < 1)
    qpc_step = 1;
  ctx.push_next_due.QuadPart = now.QuadPart + qpc_step;

  LARGE_INTEGER due_time;
  due_time.QuadPart = -ctx.push_period;
  if (!SetWaitableTimer (ctx.push_timer, &due_time, 0, nullptr, nullptr, FALSE)) {
    ctx.ReleasePushTimerPeriod ();
    const auto hr = HRESULT_FROM_WIN32 (GetLastError ());
    GST_ERROR ("Exclusive Push SetWaitableTimer: 0x%08x", (guint) hr);
    return FAILED (hr) ? hr : E_FAIL;
  }
  GST_DEBUG ("Exclusive Push one-shot timer armed at %.3f ms", ctx.push_period / 10000.0);
  return S_OK;
}

static HRESULT
gst_wasapi2_rbuf_process_start (GstWasapi2Rbuf * self, gboolean reset_offset)
{
  auto priv = self->priv;

  if (!priv->ctx && !priv->configured_allow_dummy) {
    GST_WARNING_OBJECT (self, "No context to start");
    return E_FAIL;
  }

  if (priv->running)
    return S_OK;

  priv->is_first = true;
  if (reset_offset && !(priv->ctx && priv->ctx->stream_paused))
    priv->segoffset = 0;
  priv->write_frame_offset = 0;
  priv->expected_position = 0;

  if (priv->ctx) {
    auto &ctx = *priv->ctx;
    const bool exact_render = ctx.is_exclusive &&
        ctx.endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER;
    if (exact_render) {
      priv->health.Start ();
      ctx.observation = &priv->observation;
      ctx.exclusive_buffer_misses = 0;
      const double initial_gain = priv->mute.load (std::memory_order_acquire) ? 0.0 :
          priv->volume.load (std::memory_order_acquire);
      if (!ctx.gain_ramp.initialized) {
        const DWORD rate = ctx.mix_format ? ctx.mix_format->nSamplesPerSec : 48000;
        ctx.gain_ramp.Init (initial_gain, rate);
      }

      HRESULT hr = S_OK;
      if (ctx.stream_paused) {
        if (priv->needs_reset.exchange (false, std::memory_order_acq_rel)) {
          hr = ctx.client->Reset ();
          GST_DEBUG_OBJECT (self, "Exclusive reset after ring clear: 0x%08x", (guint) hr);
          if (SUCCEEDED (hr)) {
            ctx.stream_paused = false;
            ctx.client_dirty = false;
            ctx.hw_written_frames = 0;
            ctx.exclusive_staging_filled = 0;
            ctx.exclusive_staging_silent = false;
            ctx.gain_ramp.Init (initial_gain, ctx.mix_format ? ctx.mix_format->nSamplesPerSec : 48000);
            priv->segoffset = 0;
          }
        }
      } else {
        priv->needs_reset.store (false, std::memory_order_release);
      }

      if (SUCCEEDED (hr) && !ctx.stream_paused)
        hr = prefill_exclusive (self, ctx);
      if (hr != S_OK) {
        gst_wasapi2_rbuf_post_io_error (self, hr, TRUE);
        return hr;
      }

      ctx.device_fifo_bytes = 0;
      ctx.host_fifo_bytes = 0;
      ctx.device_fifo.clear ();
      ctx.host_fifo.clear ();
      if (ctx.conv)
        gst_audio_converter_reset (ctx.conv);

      hr = ctx.Start ();
      if (!gst_wasapi2_result (hr) && ctx.stream_paused) {
        GST_WARNING_OBJECT (self,
            "Exclusive resume Start() failed (0x%08x), resetting and prefilling", (guint) hr);
        const auto reset_hr = ctx.client->Reset ();
        if (SUCCEEDED (reset_hr)) {
          ctx.stream_paused = false;
          ctx.client_dirty = false;
          ctx.hw_written_frames = 0;
          ctx.exclusive_staging_filled = 0;
          ctx.exclusive_staging_silent = false;
          priv->segoffset = 0;
          hr = prefill_exclusive (self, ctx);
          if (hr == S_OK)
            hr = ctx.Start ();
        }
      }
      if (!gst_wasapi2_result (hr)) {
        GST_WARNING_OBJECT (self, "Couldn't start device, HRESULT 0x%08x", (guint) hr);
        gst_wasapi2_rbuf_post_open_error (self, ctx.device_id.c_str ());
        return hr;
      }
      ctx.stream_paused = false;
      if (ctx.push_timer) {
        hr = start_exclusive_push_timer (ctx, priv->qpc_freq);
        if (hr != S_OK) {
          ctx.Stop (true);
          clear_delay_clock (self);
          gst_wasapi2_rbuf_post_io_error (self, hr, TRUE);
          return hr;
        }
      }
      update_delay_clock (self, true);
    } else {
      priv->needs_reset.store (false, std::memory_order_release);
      ctx.exclusive_staging_filled = 0;
      ctx.exclusive_staging_silent = false;
      ctx.device_fifo_bytes = 0;
      ctx.host_fifo_bytes = 0;
      ctx.device_fifo.clear ();
      ctx.host_fifo.clear ();
      if (ctx.conv)
        gst_audio_converter_reset (ctx.conv);

      auto hr = ctx.Start ();
      if (!gst_wasapi2_result (hr)) {
        GST_WARNING_OBJECT (self, "Couldn't start device, HRESULT 0x%08x", (guint) hr);
        gst_wasapi2_rbuf_post_open_error (self, ctx.device_id.c_str ());
        if (!priv->configured_allow_dummy)
          return hr;
        gst_wasapi2_rbuf_start_fallback_timer (self);
      } else if (ctx.endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER && !ctx.dummy_client) {
        update_delay_clock (self, true);
      }
    }
  } else {
    gst_wasapi2_rbuf_start_fallback_timer (self);
  }

  gst_wasapi2_rbuf_start_monitor_timer (self);
  priv->running = true;
  return S_OK;
}

static HRESULT
gst_wasapi2_rbuf_process_stop (GstWasapi2Rbuf * self, bool pause = false)
{
  auto priv = self->priv;
  HRESULT hr = S_OK;
  if (pause)
    priv->health.Pause ();
  else
    priv->health.Stop ();
  const bool pause_exclusive_render = pause && priv->ctx && priv->ctx->is_exclusive &&
      priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER;
  if (priv->ctx) {
    auto &ctx = *priv->ctx;
    hr = ctx.Stop (!pause_exclusive_render);
    if (!pause_exclusive_render || FAILED (hr))
      priv->observation.Invalidate ();
    if (pause_exclusive_render)
      ctx.stream_paused = SUCCEEDED (hr);
    else
      ctx.stream_paused = false;
  }

  priv->running = false;
  priv->is_first = true;
  if (!pause_exclusive_render || FAILED (hr)) {
    priv->needs_reset.store (false, std::memory_order_release);
    clear_delay_clock (self);
    priv->segoffset = 0;
  } else {
    update_delay_clock (self, false);
  }
  priv->write_frame_offset = 0;
  priv->expected_position = 0;

  gst_wasapi2_rbuf_stop_fallback_timer (self);
  gst_wasapi2_rbuf_stop_monitor_timer (self);
  return FAILED (hr) ? hr : S_OK;
}
'@
$rbuf = Update-WasapiSource $rbuf @'
  auto task_handle = AvSetMmThreadCharacteristicsW (L"Pro Audio", &task_idx);
'@ @'
  auto task_handle = AvSetMmThreadCharacteristicsW (L"Pro Audio", &task_idx);
  if (!SetThreadPriority (GetCurrentThread (), THREAD_PRIORITY_TIME_CRITICAL)) {
    GST_WARNING_OBJECT (self, "SetThreadPriority(TIME_CRITICAL) failed: %lu",
        GetLastError ());
  }
'@
$rbuf = Update-WasapiSource $rbuf @'
  auto default_format = gst_wasapi2_get_default_mix_format ();
  GstCaps *default_caps;
  gst_wasapi2_util_parse_waveformatex (default_format, &default_caps, nullptr);

  while (loop_running) {
    auto wait_ret = WaitForMultipleObjects (G_N_ELEMENTS (waitables),
        waitables, FALSE, INFINITE);

    switch (wait_ret) {
'@ @'
  guint exclusive_event_stalls = 0;

  while (loop_running) {
    const bool exclusive_event_running = priv->running && priv->ctx &&
        priv->ctx->is_exclusive && !priv->ctx->push_timer &&
        priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER;
    if (!exclusive_event_running)
      exclusive_event_stalls = 0;
    const DWORD wait_timeout = exclusive_event_running ? 2000 : INFINITE;
    auto wait_ret = WaitForMultipleObjects (G_N_ELEMENTS (waitables),
        waitables, FALSE, wait_timeout);
    if (exclusive_event_running)
      priv->health.WaitResult (wait_ret);

    switch (wait_ret) {
'@
$rbuf = Update-WasapiSource $rbuf @'
      case WAIT_OBJECT_0 + 4:
        /* Wakeup event for event processing */
        break;
      default:
'@ @'
      case WAIT_OBJECT_0 + 4:
        /* Wakeup event for event processing */
        break;
      case WAIT_TIMEOUT:
        if (priv->running && priv->ctx && priv->ctx->is_exclusive &&
            !priv->ctx->push_timer &&
            priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER) {
          UINT32 dummy = 0;
          const auto hr = render_padding (*priv->ctx, dummy);
          if ((hr == AUDCLNT_E_DEVICE_INVALIDATED || FAILED (hr) ||
                  ++exclusive_event_stalls >= 2) &&
              !priv->ctx->error_posted) {
            const HRESULT err_hr = FAILED (hr) ? hr : AUDCLNT_E_DEVICE_INVALIDATED;
            GST_ERROR_OBJECT (self,
                "Exclusive Event render timed out (padding 0x%08x, stalls %u)",
                (guint) hr, exclusive_event_stalls);
            priv->ctx->error_posted = true;
            gst_wasapi2_rbuf_post_io_error (self, err_hr, TRUE);
            gst_wasapi2_rbuf_process_stop (self);
          } else {
            GST_WARNING_OBJECT (self,
                "Exclusive Event wait timed out (2000 ms), padding %u frames (stall %u)",
                dummy, exclusive_event_stalls);
          }
        }
        break;
      default:
'@
$rbuf = Update-WasapiSource $rbuf @'
          case CommandType::Stop:
            cmd->hr = gst_wasapi2_rbuf_process_stop (self);
'@ @'
          case CommandType::Pause:
            exclusive_event_stalls = 0;
            cmd->hr = gst_wasapi2_rbuf_process_stop (self, true);
            if (FAILED (cmd->hr) && priv->ctx && priv->ctx->is_exclusive &&
                priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER)
              gst_wasapi2_rbuf_post_io_error (self, cmd->hr, TRUE);
            else
              cmd->hr = S_OK;
            SetEvent (cmd->event_handle);
            break;
          case CommandType::Stop:
            exclusive_event_stalls = 0;
            cmd->hr = gst_wasapi2_rbuf_process_stop (self);
'@
$rbuf = Update-WasapiSource $rbuf @'
          case CommandType::Start:
            cmd->hr = gst_wasapi2_rbuf_process_start (self, TRUE);
'@ @'
          case CommandType::Start:
            exclusive_event_stalls = 0;
            cmd->hr = gst_wasapi2_rbuf_process_start (self, TRUE);
'@
$rbuf = $rbuf.Replace('waitables[0] = priv->ctx->render_event;', 'waitables[0] = priv->ctx->RenderWaitable ();')
$rbuf = Update-WasapiSource $rbuf @'
                if (priv->mute)
                  priv->ctx->SetVolume (0);
                else
                  priv->ctx->SetVolume (priv->volume);
'@ @'
                if (priv->mute.load (std::memory_order_acquire))
                  priv->ctx->SetVolume (0.0f);
                else
                  priv->ctx->SetVolume (static_cast<float> (priv->volume.load (std::memory_order_acquire)));
'@
$rbuf = Update-WasapiSource $rbuf @'
              if (priv->mute)
                priv->ctx->SetVolume (0);
              else
                priv->ctx->SetVolume (priv->volume);
            } else {
'@ @'
              if (priv->mute.load (std::memory_order_acquire))
                priv->ctx->SetVolume (0.0f);
              else
                priv->ctx->SetVolume (static_cast<float> (priv->volume.load (std::memory_order_acquire)));
            } else {
'@
$rbuf = Update-WasapiSource $rbuf @'
          case CommandType::UpdateVolume:
            if (priv->ctx) {
              if (priv->mute)
                priv->ctx->SetVolume (0);
              else
                priv->ctx->SetVolume (priv->volume);
            }
'@ @'
          case CommandType::UpdateVolume:
            if (priv->ctx) {
              if (priv->mute.load (std::memory_order_acquire))
                priv->ctx->SetVolume (0.0f);
              else
                priv->ctx->SetVolume (static_cast<float> (priv->volume.load (std::memory_order_acquire)));
            }
'@
$rbuf = Update-WasapiSource $rbuf @'
        UINT32 dummy;
        auto hr = priv->ctx->client->GetCurrentPadding (&dummy);
        if (hr == AUDCLNT_E_DEVICE_INVALIDATED && !priv->ctx->error_posted) {
          priv->ctx->error_posted = true;
          gst_wasapi2_rbuf_post_io_error (self, AUDCLNT_E_DEVICE_INVALIDATED,
              priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER);
          gst_wasapi2_rbuf_start_fallback_timer (self);
'@ @'
        if (priv->ctx->is_exclusive &&
            priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER)
          break;
        UINT32 dummy = 0;
        auto hr = priv->ctx->client->GetCurrentPadding (&dummy);
        if (hr == AUDCLNT_E_DEVICE_INVALIDATED && !priv->ctx->error_posted) {
          priv->ctx->error_posted = true;
          gst_wasapi2_rbuf_post_io_error (self, AUDCLNT_E_DEVICE_INVALIDATED,
              priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER);
          gst_wasapi2_rbuf_start_fallback_timer (self);
'@
$rbuf = Update-WasapiSource $rbuf @'
            waitables[1] = dummy_capture;
            priv->ctx = nullptr;
            gst_clear_caps (&priv->caps);
'@ @'
            waitables[1] = dummy_capture;
            if (priv->ctx && priv->ctx->push_timer)
              gst_wasapi2_rbuf_process_stop (self);
            clear_delay_clock (self);
            priv->ctx = nullptr;
            gst_clear_caps (&priv->caps);
'@
$rbuf = Update-WasapiSource $rbuf @'
                gst_caps_replace (&priv->caps, default_caps);
'@ @'
                auto default_format = gst_wasapi2_get_default_mix_format ();
                if (default_format) {
                  gst_clear_caps (&priv->caps);
                  gst_wasapi2_util_parse_waveformatex (default_format, &priv->caps, nullptr);
                  gst_wasapi2_free_wfx (default_format);
                }
'@
$rbuf = Update-WasapiSource $rbuf @'
  gst_wasapi2_free_wfx (default_format);
  gst_clear_caps (&default_caps);
'@ ''
$rbuf = Update-WasapiSource $rbuf @'
      case WAIT_OBJECT_0:
        if (priv->running) {
'@ @'
      case WAIT_OBJECT_0:
        exclusive_event_stalls = 0;
        if (priv->running && priv->ctx) {
'@
$rbuf = Update-WasapiSource $rbuf @'
      case WAIT_OBJECT_0 + 1:
        if (priv->running) {
'@ @'
      case WAIT_OBJECT_0 + 1:
        if (priv->running && priv->ctx) {
'@
$rbuf = Update-WasapiSource $rbuf @'
                  hr == AUDCLNT_E_DEVICE_INVALIDATED) && priv->ctx->is_default
              && !gst_wasapi2_is_loopback_class (priv->ctx->endpoint_class)) {
            GST_WARNING_OBJECT (self, "Ignore write error from default device");
'@ @'
                  hr == AUDCLNT_E_DEVICE_INVALIDATED) && priv->ctx->is_default
              && !priv->ctx->is_exclusive
              && !gst_wasapi2_is_loopback_class (priv->ctx->endpoint_class)) {
            GST_WARNING_OBJECT (self, "Ignore write error from default device");
'@
$rbuf = Update-WasapiSource $rbuf @'
            gst_wasapi2_rbuf_post_io_error (self, hr, TRUE);
            gst_wasapi2_rbuf_start_fallback_timer (self);
'@ @'
            gst_wasapi2_rbuf_post_io_error (self, hr, TRUE);
            if (priv->ctx->is_exclusive)
              gst_wasapi2_rbuf_process_stop (self);
            else
              gst_wasapi2_rbuf_start_fallback_timer (self);
'@
$rbuf = Update-WasapiSource $rbuf @'
            if (!gst_wasapi2_rbuf_process_acquire (self, acquire_cmd->spec)) {
              cmd->hr = E_FAIL;
'@ @'
            if (!gst_wasapi2_rbuf_process_acquire (self, acquire_cmd->spec)) {
              if (priv->exclusive &&
                  priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER) {
                // The event handles belong to the context being released.
                waitables[0] = dummy_render;
                waitables[1] = dummy_capture;
                clear_delay_clock (self);
                priv->ctx = nullptr;
                gst_clear_caps (&priv->caps);
              }
              cmd->hr = E_FAIL;
'@
$rbuf = Update-WasapiSource $rbuf @'
            gst_wasapi2_util_parse_waveformatex (priv->mix_format,
                &priv->caps, nullptr);
'@ @'
            if (priv->ctx && priv->ctx->is_exclusive &&
                priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER)
              priv->caps = gst_caps_ref (priv->ctx->supported_caps);
            else
              gst_wasapi2_util_parse_waveformatex (priv->mix_format,
                  &priv->caps, nullptr);
'@
$rbuf = Update-WasapiSource $rbuf @'
          case CommandType::Close:
            waitables[0] = dummy_render;
'@ @'
          case CommandType::Close:
            gst_wasapi2_rbuf_publish_endpoint_pcm (self, nullptr);
            clear_delay_clock (self);
            waitables[0] = dummy_render;
'@
$rbuf = Update-WasapiSource $rbuf @'
          case CommandType::Release:
            cmd->hr = gst_wasapi2_rbuf_process_release (self);
'@ @'
          case CommandType::Release:
            gst_wasapi2_rbuf_publish_endpoint_pcm (self, nullptr);
            if (priv->ctx && priv->ctx->is_exclusive &&
                priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER) {
              // The next caps may differ. Dispose of the existing wire
              // format and the event handles before accepting those caps.
              waitables[0] = dummy_render;
              waitables[1] = dummy_capture;
              gst_wasapi2_rbuf_process_stop (self);
              priv->ctx = nullptr;
              gst_wasapi2_clear_wfx (&priv->mix_format);
            }
            clear_delay_clock (self);
            cmd->hr = gst_wasapi2_rbuf_process_release (self);
'@
$rbuf = Update-WasapiSource $rbuf @'
              priv->ctx = ucmd->ctx;

              if (priv->ctx && !priv->ctx->init_done && priv->mix_format) {
                if (!gst_wasapi2_rbuf_ctx_init (priv->ctx, priv->mix_format)) {
                  GST_WARNING_OBJECT (self, "Couldn't initialize context");
                  priv->ctx = nullptr;
                }
              }
'@ @'
              const bool exact_render = priv->exclusive &&
                  priv->endpoint_class == GST_WASAPI2_ENDPOINT_CLASS_RENDER;
              if (exact_render && priv->ctx && priv->ctx->init_done) {
                // Switching endpoints must renegotiate the output and ring
                // geometry before the new stream can consume any PCM.
                gst_wasapi2_rbuf_publish_endpoint_pcm (self, nullptr);
                waitables[0] = dummy_render;
                waitables[1] = dummy_capture;
                gst_wasapi2_rbuf_process_stop (self);
                priv->ctx = nullptr;
              } else {
                priv->ctx = ucmd->ctx;

                if (!exact_render && priv->ctx && !priv->ctx->init_done &&
                    priv->mix_format &&
                    !gst_wasapi2_rbuf_ctx_init (priv->ctx, priv->mix_format)) {
                  GST_WARNING_OBJECT (self, "Couldn't initialize context");
                  priv->ctx = nullptr;
                }
              }
'@

$rbuf = Update-WasapiSource $rbuf @'
    g_ptr_array_unref (formats);
  }
'@ @'
    g_ptr_array_unref (formats);
    if (capture) {
      audio_clock.Reset ();
      render_client.Reset ();
      endpoint_volume.Reset ();
      client.Reset ();
      Trace ("release-confirmed", init_done ? released_mode : nullptr, S_OK);
      // Finalize on an ordinary worker, after returning the COM endpoint.
      auto writer = g_thread_new ("wasapi-evidence", [] (gpointer data) -> gpointer {
        static_cast<StillWasapiCapture *> (data)->Save ();
        return nullptr;
      }, capture.get ());
      g_thread_join (writer);
    }
  }
'@

$rbuf = Update-WasapiSource $rbuf @'
gst_wasapi2_rbuf_process_release (GstWasapi2Rbuf * self)
{
  auto buf = GST_AUDIO_RING_BUFFER (self);
'@ @'
gst_wasapi2_rbuf_process_release (GstWasapi2Rbuf * self)
{
  auto buf = GST_AUDIO_RING_BUFFER (self);
  self->priv->committed_size = 0;
  self->priv->committed.reset ();
'@
$rbuf = Update-WasapiSource $rbuf @'
gst_wasapi2_rbuf_post_io_error (GstWasapi2Rbuf * self, HRESULT hr,
    gboolean is_write)
{
  auto priv = self->priv;
'@ @'
gst_wasapi2_rbuf_post_io_error (GstWasapi2Rbuf * self, HRESULT hr,
    gboolean is_write)
{
  auto priv = self->priv;
  if (is_write && priv->exclusive)
    priv->observation.Invalidate ();
'@
[IO.File]::WriteAllText($rbufPath, $rbuf, $utf8)

@'
#define PACKAGE "gst-plugins-bad"
#define VERSION "1.28.9"
#define GST_PACKAGE_NAME "GStreamer Bad Plug-ins (STILL WASAPI2)"
#define GST_PACKAGE_ORIGIN "https://gstreamer.freedesktop.org/"
#define GST_PACKAGE_RELEASE_DATETIME "2026-11-06"
'@ | Set-Content -LiteralPath (Join-Path $source 'config.h') -Encoding ASCII
