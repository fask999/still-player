/* Run scripts/build-gstreamer-windows.ps1 -TestHealth with the private SDK.
 * No endpoint: exercise the real period submitter against a bounded fake. */
#ifdef _WIN32
#include "still-wasapi-exclusive.hpp"
#include <cassert>
#include <cstdio>

struct RenderClient final : IAudioRenderClient
{
  BYTE bytes[8] = {};
  HRESULT release = S_OK;
  HRESULT STDMETHODCALLTYPE QueryInterface (REFIID, void **) override { return E_NOINTERFACE; }
  ULONG STDMETHODCALLTYPE AddRef () override { return 1; }
  ULONG STDMETHODCALLTYPE Release () override { return 1; }
  HRESULT STDMETHODCALLTYPE GetBuffer (UINT32 frames, BYTE **buffer) override
  {
    assert (frames == sizeof bytes);
    *buffer = bytes;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE ReleaseBuffer (UINT32 frames, DWORD) override
  {
    assert (frames == sizeof bytes);
    return release;
  }
};

static void
check (const StillWasapiHealth &health, const char *mode, const char *state,
    guint64 submitted, guint64 fill, guint64 xruns, gint timeouts)
{
  auto snapshot = health.Read ();
  assert (snapshot && gst_structure_has_name (snapshot, "still-output-health-v1"));
  assert (g_str_equal (mode, gst_structure_get_string (snapshot, "wasapiMode")));
  assert (g_str_equal (state, gst_structure_get_string (snapshot, "state")));
  guint64 value = 0;
  assert (gst_structure_get_uint64 (snapshot, "submittedFrames", &value) && submitted == value);
  assert (gst_structure_get_uint64 (snapshot, "unexpectedZeroFillFrames", &value) && fill == value);
  assert (gst_structure_get_uint64 (snapshot, "xrunCount", &value) && xruns == value);
  if (timeouts < 0)
    assert (!gst_structure_has_field (snapshot, "driverTimeouts"));
  else
    assert (gst_structure_get_uint64 (snapshot, "driverTimeouts", &value) && static_cast<guint64> (timeouts) == value);
  gst_structure_free (snapshot);
}

int main ()
{
  gst_init (nullptr, nullptr);
  RenderClient client;
  const BYTE pcm[] = {1, 2, 3, 4, 5, 6, 7, 8};
  auto submit = [&] (StillWasapiHealth &health, UINT32 valid, bool started = true,
      bool mute = false, bool digital_silence = false) {
    BYTE staged[8] = {};
    if (!digital_silence)
      std::memcpy (staged, pcm, valid);
    StillWasapiSubmission result;
    const auto hr = still_wasapi_submit_period (&client, 8, 1, 0, staged, valid, mute, false, result);
    assert (hr == client.release);
    StillWasapiPacket packet;
    packet.valid = valid;
    health.Submitted (8, packet, result, started, mute);
    for (UINT32 i = 0; i < 8; ++i)
      assert (client.bytes[i] == (mute ? 0 : staged[i]));
  };

  StillWasapiHealth health;
  assert (!health.Read ());
  health.Configure (false);
  submit (health, 0);
  check (health, "event", "priming", 0, 0, 0, -1);
  health.WaitResult (WAIT_TIMEOUT);
  submit (health, 8, true, false, true); // source silence is still valid PCM
  submit (health, 0, true, true);
  submit (health, 0, false);
  health.Pause ();
  health.WaitResult (WAIT_TIMEOUT);
  submit (health, 0);
  submit (health, 8);
  health.Flush ();
  submit (health, 0);
  submit (health, 8);
  check (health, "event", "running", 24, 0, 0, 0);
  client.release = E_FAIL;
  submit (health, 5);
  client.release = S_OK;
  check (health, "event", "running", 24, 0, 0, 0);
  submit (health, 5);
  submit (health, 0);
  submit (health, 3);
  check (health, "event", "running", 32, 16, 1, 0);
  submit (health, 8);
  submit (health, 0);
  health.WaitResult (WAIT_OBJECT_0);
  health.WaitResult (WAIT_FAILED);
  health.WaitResult (WAIT_TIMEOUT);
  health.WaitResult (WAIT_TIMEOUT);
  check (health, "event", "running", 40, 24, 2, 2);
  health.Drain ();
  submit (health, 3);
  submit (health, 0);
  health.WaitResult (WAIT_TIMEOUT);
  check (health, "event", "draining", 43, 24, 2, 2);
  health.Stop ();
  check (health, "event", "stopped", 43, 24, 2, 2);

  StillWasapiHealth push;
  push.Configure (true);
  submit (push, 8);
  push.WaitResult (WAIT_TIMEOUT);
  push.Drain ();
  submit (push, 2);
  submit (push, 0);
  check (push, "push", "draining", 10, 0, 0, -1);
  push.Invalidate ();
  assert (!push.Read ());
  std::puts ("WASAPI output health: state, faults, timeout evidence and packet bytes passed");
  return 0;
}
#endif
