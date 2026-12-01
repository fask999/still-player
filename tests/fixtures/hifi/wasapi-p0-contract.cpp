#include "generated-offline-rbuf.inc"
#include <algorithm>
#include <cwchar>
#include <limits>

GST_DEBUG_CATEGORY (gst_wasapi2_debug);

struct BufferLimits
{
  HRESULT result = S_OK;
  REFERENCE_TIME minimum = 150000;
  REFERENCE_TIME maximum = 650000;
};

struct AudioScript
{
  BufferLimits event_limits;
  BufferLimits push_limits;
  HRESULT query_client2 = S_OK;
  HRESULT initialize = S_OK;
  HRESULT event_handle = S_OK;
  HRESULT get_size = S_OK;
  HRESULT get_padding = S_OK;
  UINT32 frames = 1920;
  UINT32 padding = 0;
  REFERENCE_TIME minimum = 30000;
  REFERENCE_TIME duration = 0;
  REFERENCE_TIME periodicity = 0;
  DWORD flags = 0;
  unsigned event_queries = 0;
  unsigned push_queries = 0;
  unsigned initializations = 0;
  unsigned event_handles = 0;
  unsigned size_queries = 0;
  unsigned padding_queries = 0;
  unsigned destructions = 0;
  unsigned starts = 0;
  unsigned stops = 0;
  unsigned resets = 0;
  bool running = false;
  IAudioRenderClient *render = nullptr;
  bool alignment_needs_new_client = false;
  WORD required_channels = 2;
  WORD required_width = 16;
  WORD required_precision = 16;
  DWORD required_mask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
  bool required_float = false;
  unsigned mono_probes = 0;
  unsigned float_probes = 0;
};

class AudioClientMock final : public IAudioClient2
{
public:
  explicit AudioClientMock (AudioScript &script) : script (script) {}

  HRESULT STDMETHODCALLTYPE QueryInterface (REFIID iid, void **object) override
  {
    *object = nullptr;
    if (iid == __uuidof (IAudioClient2) && script.query_client2 != S_OK)
      return script.query_client2;
    if (iid != __uuidof (IAudioClient2) && iid != __uuidof (IAudioClient) && iid != __uuidof (IUnknown))
      return E_NOINTERFACE;
    *object = static_cast<IAudioClient2 *> (this);
    AddRef ();
    return S_OK;
  }

  ULONG STDMETHODCALLTYPE AddRef () override { return ++refs; }
  ULONG STDMETHODCALLTYPE Release () override
  {
    const auto remaining = --refs;
    if (remaining == 0) {
      ++script.destructions;
      delete this;
    }
    return remaining;
  }

  HRESULT STDMETHODCALLTYPE Initialize (AUDCLNT_SHAREMODE mode, DWORD flags,
      REFERENCE_TIME duration, REFERENCE_TIME periodicity, const WAVEFORMATEX *format,
      LPCGUID session) override
  {
    g_assert_nonnull (format);
    g_assert_null (session);
    g_assert_cmpint (mode, ==, AUDCLNT_SHAREMODE_EXCLUSIVE);
    g_assert_cmpuint (format->nSamplesPerSec, ==, 48000);
    if (++script.initializations == 2 && script.alignment_needs_new_client)
      return AUDCLNT_E_ALREADY_INITIALIZED;
    g_assert_cmpuint (script.initializations, ==, 1);
    script.flags = flags;
    script.duration = duration;
    script.periodicity = periodicity;
    return script.initialize;
  }

  HRESULT STDMETHODCALLTYPE GetBufferSize (UINT32 *frames) override
  {
    ++script.size_queries;
    *frames = script.frames;
    return script.get_size;
  }

  HRESULT STDMETHODCALLTYPE GetDevicePeriod (REFERENCE_TIME *normal, REFERENCE_TIME *minimum) override
  {
    *normal = 400000;
    *minimum = script.minimum;
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE GetCurrentPadding (UINT32 *padding) override
  {
    ++script.padding_queries;
    *padding = script.padding;
    return script.get_padding;
  }

  HRESULT STDMETHODCALLTYPE SetEventHandle (HANDLE handle) override
  {
    g_assert_nonnull (handle);
    g_assert_true ((script.flags & AUDCLNT_STREAMFLAGS_EVENTCALLBACK) != 0);
    ++script.event_handles;
    return script.event_handle;
  }

  HRESULT STDMETHODCALLTYPE GetBufferSizeLimits (const WAVEFORMATEX *format,
      BOOL event_driven, REFERENCE_TIME *minimum, REFERENCE_TIME *maximum) override
  {
    g_assert_nonnull (format);
    if (event_driven)
      ++script.event_queries;
    else
      ++script.push_queries;
    const auto &limits = event_driven ? script.event_limits : script.push_limits;
    *minimum = limits.minimum;
    *maximum = limits.maximum;
    return limits.result;
  }

  HRESULT STDMETHODCALLTYPE IsFormatSupported (AUDCLNT_SHAREMODE mode,
      const WAVEFORMATEX *format, WAVEFORMATEX **closest) override
  {
    g_assert_cmpint (mode, ==, AUDCLNT_SHAREMODE_EXCLUSIVE);
    g_assert_null (closest);
    g_assert_cmpuint (format->nSamplesPerSec, ==, 48000);
    if (format->nChannels == 1)
      ++script.mono_probes;
    if (format->wFormatTag != WAVE_FORMAT_EXTENSIBLE)
      return AUDCLNT_E_UNSUPPORTED_FORMAT;
    const auto wave = reinterpret_cast<const WAVEFORMATEXTENSIBLE *> (format);
    const bool is_float = wave->SubFormat.Data1 == WAVE_FORMAT_IEEE_FLOAT;
    if (is_float)
      ++script.float_probes;
    if (format->nChannels != script.required_channels ||
        format->wBitsPerSample != script.required_width ||
        wave->Samples.wValidBitsPerSample != script.required_precision ||
        wave->dwChannelMask != script.required_mask || is_float != script.required_float)
      return AUDCLNT_E_UNSUPPORTED_FORMAT;
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE GetStreamLatency (REFERENCE_TIME *) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetMixFormat (WAVEFORMATEX **) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE Start () override
  {
    g_assert_false (script.running);
    script.running = true;
    ++script.starts;
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE Stop () override
  {
    ++script.stops;
    if (!script.running)
      return S_FALSE;
    script.running = false;
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE Reset () override
  {
    g_assert_false (script.running);
    script.padding = 0;
    ++script.resets;
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE GetService (REFIID iid, void **value) override
  {
    *value = nullptr;
    if (iid == __uuidof (IAudioRenderClient) && script.render) {
      *value = script.render;
      script.render->AddRef ();
      return S_OK;
    }
    return E_NOINTERFACE;
  }
  HRESULT STDMETHODCALLTYPE IsOffloadCapable (AUDIO_STREAM_CATEGORY, BOOL *) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE SetClientProperties (const AudioClientProperties *) override { return E_NOTIMPL; }

private:
  AudioScript &script;
  ULONG refs = 1;
};

class DeviceMock final : public IMMDevice
{
public:
  DeviceMock (AudioScript &original, AudioScript *replacement, AudioScript *restoration,
      unsigned &activations)
    : scripts { &original, replacement, restoration }, activations (activations) {}

  HRESULT STDMETHODCALLTYPE QueryInterface (REFIID, void **) override { return E_NOINTERFACE; }
  ULONG STDMETHODCALLTYPE AddRef () override { return ++refs; }
  ULONG STDMETHODCALLTYPE Release () override
  {
    const auto remaining = --refs;
    if (remaining == 0)
      delete this;
    return remaining;
  }

  HRESULT STDMETHODCALLTYPE Activate (REFIID iid, DWORD context, PROPVARIANT *parameters,
      void **object) override
  {
    g_assert_true (iid == __uuidof (IAudioClient));
    g_assert_cmpuint (context, ==, CLSCTX_ALL);
    g_assert_null (parameters);
    // The previous IAudioClient must be released before retrying exclusive mode.
    g_assert_cmpuint (activations + 1, <, G_N_ELEMENTS (scripts));
    g_assert_cmpuint (scripts[activations]->destructions, ==, 1);
    auto replacement = scripts[++activations];
    g_assert_nonnull (replacement);
    *object = static_cast<IAudioClient *> (new AudioClientMock (*replacement));
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE OpenPropertyStore (DWORD, IPropertyStore **) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetId (LPWSTR *) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetState (DWORD *) override { return E_NOTIMPL; }

private:
  AudioScript *scripts[3];
  unsigned &activations;
  ULONG refs = 1;
};

struct Packet
{
  UINT32 frames;
  DWORD flags;
  std::vector<BYTE> bytes;
};

class RenderClientMock final : public IAudioRenderClient
{
public:
  explicit RenderClientMock (UINT32 frame_bytes) : frame_bytes (frame_bytes) {}

  HRESULT STDMETHODCALLTYPE QueryInterface (REFIID, void **) override { return E_NOINTERFACE; }
  ULONG STDMETHODCALLTYPE AddRef () override { return ++refs; }
  ULONG STDMETHODCALLTYPE Release () override
  {
    const auto remaining = --refs;
    if (remaining == 0)
      delete this;
    return remaining;
  }

  HRESULT STDMETHODCALLTYPE GetBuffer (UINT32 frames, BYTE **data) override
  {
    g_assert_false (outstanding);
    requested.push_back (frames);
    *data = nullptr;
    if (get_result != S_OK)
      return get_result;
    outstanding = true;
    storage.assign (2 + frames * frame_bytes, 0xa5);
    *data = storage.data () + 1;
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE ReleaseBuffer (UINT32 frames, DWORD flags) override
  {
    g_assert_true (outstanding);
    g_assert_cmpuint (frames, ==, requested.back ());
    g_assert_cmphex (storage.front (), ==, 0xa5);
    g_assert_cmphex (storage.back (), ==, 0xa5);
    outstanding = false;
    packets.push_back ({ frames, flags, { storage.begin () + 1, storage.end () - 1 } });
    return release_result;
  }

  HRESULT get_result = S_OK;
  HRESULT release_result = S_OK;
  std::vector<UINT32> requested;
  std::vector<Packet> packets;

private:
  const UINT32 frame_bytes;
  ULONG refs = 1;
  bool outstanding = false;
  std::vector<BYTE> storage;
};

static void
attach_initialization (RbufCtx &ctx, AudioScript &original, AudioScript *replacement,
    unsigned &activations, AudioScript *restoration = nullptr)
{
  WAVEFORMATEX wave = {};
  wave.wFormatTag = WAVE_FORMAT_PCM;
  wave.nChannels = 2;
  wave.nSamplesPerSec = 48000;
  wave.nAvgBytesPerSec = 192000;
  wave.nBlockAlign = 4;
  wave.wBitsPerSample = 16;
  ctx.mix_format = gst_wasapi2_copy_wfx (&wave);
  ctx.is_exclusive = true;
  ctx.endpoint_class = GST_WASAPI2_ENDPOINT_CLASS_RENDER;
  ctx.client.Attach (new AudioClientMock (original));
  ctx.device.Attach (new DeviceMock (original, replacement, restoration, activations));
}

static HRESULT
initialize_timing (RbufCtx &ctx)
{
  bool format_rejected = false;
  return initialize_exclusive_render (ctx, format_rejected);
}

static void
expect_mode (const AudioScript &script, REFERENCE_TIME duration, REFERENCE_TIME periodicity,
    bool event, unsigned event_handles)
{
  const DWORD flags = event ? AUDCLNT_STREAMFLAGS_EVENTCALLBACK : 0;
  g_assert_cmpuint (script.initializations, ==, 1);
  g_assert_cmpint (script.duration, ==, duration);
  g_assert_cmpint (script.periodicity, ==, periodicity);
  g_assert_cmphex (script.flags, ==, flags);
  g_assert_cmpuint (script.event_handles, ==, event_handles);
}

static void
test_event_default ()
{
  for (const auto limit_status : { S_OK, AUDCLNT_E_OFFLOAD_MODE_ONLY, E_NOTIMPL }) {
    AudioScript original;
    original.event_limits.result = limit_status;
    unsigned activations = 0;
    RbufCtx ctx ("offline-event-default");
    attach_initialization (ctx, original, nullptr, activations);
    g_assert_cmpint (initialize_timing (ctx), ==, S_OK);
    expect_mode (original, 400000, 400000, true, 1);
    g_assert_cmpuint (original.event_queries, ==, 1);
    g_assert_cmpuint (original.push_queries, ==, 0);
    g_assert_cmpuint (activations, ==, 0);
    g_assert_cmpuint (ctx.period, ==, 1920);
    g_assert_true (ctx.RenderWaitable () == ctx.render_event);
    g_print ("PASS Event 40 ms and 1920 frames with GetBufferSizeLimits status 0x%08lx\n", limit_status);
  }
}

static void
test_offset_limits ()
{
  AudioScript original;
  original.event_limits = { S_OK, 150000, 350000 };
  original.frames = 1680;
  unsigned activations = 0;
  RbufCtx ctx ("offline-offset-limits");
  attach_initialization (ctx, original, nullptr, activations);
  g_assert_cmpint (initialize_timing (ctx), ==, S_OK);
  expect_mode (original, 350000, 350000, true, 1);
  g_assert_cmpuint (original.event_queries, ==, 1);
  g_assert_cmpuint (original.push_queries, ==, 0);
  g_assert_cmpuint (activations, ==, 0);
  g_assert_null (ctx.push_timer);
  g_assert_cmpuint (ctx.period, ==, 1680);
  g_print ("PASS Event limits reduce the 40 ms target to 35 ms and the in-range Event is kept\n");
}

static void
test_event_alignment ()
{
  AudioScript original, replacement;
  original.initialize = AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED;
  original.alignment_needs_new_client = true;
  original.frames = replacement.frames = 2048;
  unsigned activations = 0;
  RbufCtx ctx ("offline-alignment");
  attach_initialization (ctx, original, &replacement, activations);
  g_assert_cmpint (initialize_timing (ctx), ==, S_OK);
  g_assert_cmpuint (original.initializations, ==, 2);
  g_assert_cmpuint (original.event_handles, ==, 0);
  expect_mode (replacement, 426667, 426667, true, 1);
  g_assert_cmpuint (original.size_queries, ==, 1);
  g_assert_cmpuint (replacement.size_queries, ==, 1);
  g_assert_cmpuint (activations, ==, 1);
  g_assert_cmpuint (ctx.client_buf_size, ==, 2048);
  g_assert_cmpuint (ctx.period, ==, 2048);
  g_print ("PASS Event alignment releases the previous client and retries on 2048 frames (42.6667 ms)\n");
}

static void
test_event_fallback_and_errors ()
{
  for (const bool fail_set_event : { false, true }) {
    AudioScript original, replacement;
    if (fail_set_event)
      original.event_handle = AUDCLNT_E_EVENTHANDLE_NOT_EXPECTED;
    else
      original.initialize = AUDCLNT_E_INVALID_DEVICE_PERIOD;
    replacement.push_limits.result = AUDCLNT_E_OFFLOAD_MODE_ONLY;
    unsigned activations = 0;
    RbufCtx ctx ("offline-fallback");
    attach_initialization (ctx, original, &replacement, activations);
    g_assert_cmpint (initialize_timing (ctx), ==, S_OK);
    expect_mode (original, 400000, 400000, true, fail_set_event ? 1 : 0);
    expect_mode (replacement, 1000000, 0, false, 0);
    g_assert_cmpuint (original.push_queries, ==, 0);
    g_assert_cmpuint (replacement.push_queries, ==, 1);
    g_assert_cmpuint (activations, ==, 1);
    g_assert_nonnull (ctx.push_timer);
    g_print ("PASS Event %s rejection reactivates Push with flags=0 and periodicity=0\n",
        fail_set_event ? "SetEventHandle" : "Initialize");
  }

  for (const auto direct : { AUDCLNT_E_DEVICE_IN_USE, AUDCLNT_E_DEVICE_INVALIDATED,
      AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED, E_ACCESSDENIED, AUDCLNT_E_UNSUPPORTED_FORMAT }) {
    AudioScript original;
    original.initialize = direct;
    unsigned activations = 0;
    RbufCtx ctx ("offline-error");
    attach_initialization (ctx, original, nullptr, activations);
    g_assert_cmpint (initialize_timing (ctx), ==, direct);
    expect_mode (original, 400000, 400000, true, 0);
    g_assert_cmpuint (activations, ==, 0);
    g_assert_cmpuint (original.push_queries, ==, 0);
    g_assert_null (ctx.push_timer);
    g_print ("PASS Event Initialize status 0x%08lx returns directly without fallback\n", direct);
  }
}

class WriteFixture
{
public:
  explicit WriteFixture (bool push = true)
  {
    self = static_cast<GstWasapi2Rbuf *> (g_object_new (GST_TYPE_WASAPI2_RBUF, nullptr));
    rb = GST_AUDIO_RING_BUFFER_CAST (self);
    owner = std::make_shared<RbufCtx> ("offline-write");
    self->priv->ctx = owner;
    self->priv->exclusive = true;
    self->priv->endpoint_class = GST_WASAPI2_ENDPOINT_CLASS_RENDER;
    auto &ctx = *owner;
    ctx.endpoint_class = GST_WASAPI2_ENDPOINT_CLASS_RENDER;
    ctx.is_exclusive = true;
    ctx.init_done = true;
    ctx.period = push ? 4 : 10;
    ctx.client_buf_size = 10;
    if (push) {
      ctx.push_timer = CreateWaitableTimerW (nullptr, FALSE, nullptr);
      g_assert_nonnull (ctx.push_timer);
      ctx.push_period = 100000;
      self->priv->monitor_timer = CreateWaitableTimerW (nullptr, FALSE, nullptr);
      g_assert_nonnull (self->priv->monitor_timer);
    }
    audio.required_channels = 2;
    audio.required_width = 16;
    audio.required_precision = 16;
    audio.required_mask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
    ctx.client.Attach (new AudioClientMock (audio));
    gst_audio_info_set_format (&rb->spec.info, GST_AUDIO_FORMAT_S16LE, 48000, 2, nullptr);
    StillWasapiLayout layout;
    g_assert_true (still_wasapi_describe_layout (rb->spec.info, layout));
    ctx.exact_format.packing.layout = layout;
    g_assert_true (still_wasapi_describe_source (rb->spec.info, ctx.exact_format.packing));
    g_assert_cmpint (still_wasapi_make_wave (48000, 16, 16, true, ctx.exact_format), ==, S_OK);
    const auto frame_bytes = ctx.exact_format.wave.Format.nBlockAlign;
    output = new RenderClientMock (frame_bytes);
    ctx.render_client.Attach (output);
    ctx.exclusive_staging.resize (ctx.client_buf_size * frame_bytes);
    ctx.observation = &self->priv->observation;
    ctx.generation = 77;
    LARGE_INTEGER frequency = {};
    QueryPerformanceFrequency (&frequency);
    ctx.qpc_frequency = frequency.QuadPart;
    ctx.mix_format = gst_wasapi2_copy_wfx (&ctx.exact_format.wave.Format);
    rb->spec.segsize = ctx.period * GST_AUDIO_INFO_BPF (&rb->spec.info);
    rb->spec.segtotal = 4;
    rb->samples_per_seg = ctx.period;
    rb->size = rb->spec.segsize * rb->spec.segtotal;
    rb->memory = static_cast<guint8 *> (g_malloc0 (rb->size));
    rb->empty_seg = static_cast<guint8 *> (g_malloc0 (rb->spec.segsize));
    rb->acquired = TRUE;
    rb->flushing = FALSE;
    QueryPerformanceFrequency (&self->priv->qpc_freq);
    self->priv->monitor_timer = self->priv->monitor_timer ? self->priv->monitor_timer :
        CreateWaitableTimerW (nullptr, FALSE, nullptr);
    g_atomic_int_set (&rb->state, GST_AUDIO_RING_BUFFER_STATE_STARTED);
    self->priv->committed_size = rb->size / 4;
    self->priv->committed.reset (new std::atomic<guint64>[self->priv->committed_size]);
    for (gsize i = 0; i < self->priv->committed_size; ++i)
      self->priv->committed[i] = 0;
  }

  ~WriteFixture ()
  {
    rb->acquired = FALSE;
    g_atomic_int_set (&rb->state, GST_AUDIO_RING_BUFFER_STATE_STOPPED);
    g_clear_pointer (&rb->memory, g_free);
    g_clear_pointer (&rb->empty_seg, g_free);
    if (self->priv->monitor_timer)
      CloseHandle (self->priv->monitor_timer);
    self->priv->ctx.reset ();
    owner.reset ();
    gst_object_unref (self);
  }

  HRESULT write () { return gst_wasapi2_rbuf_process_write_exclusive (self); }

  void expect_position (guint64 frames, gint segment, gint offset) const
  {
    g_assert_cmpuint (self->priv->write_frame_offset, ==, frames);
    g_assert_cmpuint (gst_audio_ring_buffer_get_segdone (rb), ==, static_cast<guint64> (segment));
    g_assert_cmpint (self->priv->segoffset, ==, offset);
  }

  void Fill (guint64 start, guint count)
  {
    std::vector<BYTE> values (count * 4);
    for (guint i = 0; i < count * 4; ++i)
      values[i] = static_cast<BYTE> (start * 4 + i + 1);
    gint accum = 0;
    auto frame = start;
    g_assert_cmpuint (gst_audio_ring_buffer_commit (rb, &frame, values.data (), count, count, &accum),
        ==, count);
  }

  AudioScript audio;
  std::shared_ptr<RbufCtx> owner;
  GstWasapi2Rbuf *self;
  GstAudioRingBuffer *rb;
  RenderClientMock *output;
};

static void
expect_audio (const Packet &packet, UINT32 frames, BYTE first_byte)
{
  g_assert_cmpuint (packet.frames, ==, frames);
  g_assert_cmpuint (packet.flags, ==, 0);
  g_assert_cmpuint (packet.bytes.size (), ==, 4 * frames);
  for (size_t i = 0; i < packet.bytes.size (); ++i)
    g_assert_cmpuint (packet.bytes[i], ==, first_byte + i);
}

static void
expect_silence (const Packet &packet, UINT32 frames)
{
  g_assert_cmpuint (packet.frames, ==, frames);
  g_assert_cmpuint (packet.flags, ==, AUDCLNT_BUFFERFLAGS_SILENT);
  g_assert_cmpuint (packet.bytes.size (), ==, 4 * frames);
  for (const auto byte : packet.bytes)
    g_assert_cmphex (byte, ==, 0);
}


static std::vector<BYTE>
read_file (const char *filename)
{
  gchar *data = nullptr;
  gsize size = 0;
  GError *error = nullptr;
  if (!g_file_get_contents (filename, &data, &size, &error))
    g_error ("%s: %s", filename, error->message);
  std::vector<BYTE> bytes (data, data + size);
  g_free (data);
  return bytes;
}

struct WaveInput
{
  std::vector<BYTE> bytes;
  guint frames;
};

static WaveInput
read_corpus_wave (const char *directory, const std::string &manifest, const char *name,
    guint expected_width, guint expected_depth)
{
  gchar *path = g_build_filename (directory, name, nullptr);
  const auto file = read_file (path);
  g_free (path);
  g_assert_true (manifest.find (name) != std::string::npos);
  gchar *hash = g_compute_checksum_for_data (G_CHECKSUM_SHA256, file.data (), file.size ());
  g_assert_true (manifest.find (hash) != std::string::npos);
  g_print ("INPUT %s %s\n", name, hash);
  g_free (hash);

  g_assert_cmpuint (file.size (), >, 44);
  g_assert_cmpint (std::memcmp (file.data (), "RIFF", 4), ==, 0);
  g_assert_cmpint (std::memcmp (file.data () + 8, "WAVE", 4), ==, 0);
  guint width = 0;
  for (gsize pos = 12; pos + 8 <= file.size ();) {
    const auto header = file.data () + pos;
    const auto size = GST_READ_UINT32_LE (header + 4);
    g_assert_cmpuint (size, <=, file.size () - pos - 8);
    const auto data = header + 8;
    if (!std::memcmp (header, "fmt ", 4)) {
      g_assert_cmpuint (size, >=, 16);
      const guint tag = GST_READ_UINT16_LE (data);
      g_assert_true (tag == WAVE_FORMAT_PCM || tag == WAVE_FORMAT_EXTENSIBLE);
      g_assert_cmpuint (GST_READ_UINT16_LE (data + 2), ==, 2);
      g_assert_cmpuint (GST_READ_UINT32_LE (data + 4), ==, 48000);
      width = GST_READ_UINT16_LE (data + 14);
      g_assert_cmpuint (width, ==, expected_width);
      if (tag == WAVE_FORMAT_EXTENSIBLE) {
        g_assert_cmpuint (size, >=, 40);
        g_assert_cmpuint (GST_READ_UINT16_LE (data + 18), ==, expected_depth);
        g_assert_cmpuint (GST_READ_UINT32_LE (data + 24), ==, WAVE_FORMAT_PCM);
      } else {
        g_assert_cmpuint (width, ==, expected_depth);
      }
    } else if (!std::memcmp (header, "data", 4)) {
      g_assert_cmpuint (width, !=, 0);
      const auto frame_bytes = width / 4;
      g_assert_cmpuint (size % frame_bytes, ==, 0);
      return {{data, data + size}, size / frame_bytes};
    }
    pos += 8 + size + (size & 1u);
  }
  g_error ("Missing data chunk: %s", name);
}

static GstAudioInfo
audio_info (GstAudioFormat format, guint channels = 2)
{
  GstAudioInfo info;
  gst_audio_info_set_format (&info, format, 48000, channels, nullptr);
  return info;
}

static HRESULT
open_for_info (RbufCtx &ctx, const GstAudioInfo &info, guint source_bits = 0,
    bool compatible = false)
{
  StillWasapiLayout layout;
  g_assert_true (still_wasapi_describe_layout (info, layout));
  return open_exclusive_render (ctx, info, layout, source_bits, compatible);
}

static void
test_fixed_corpus (const WaveInput &lossless, const WaveInput &s32, const WaveInput &rounded)
{
  const auto input_info = audio_info (GST_AUDIO_FORMAT_S32LE);
  AudioScript refused, next;
  refused.required_width = refused.required_precision = 32;
  refused.initialize = AUDCLNT_E_UNSUPPORTED_FORMAT;
  next.required_width = 32;
  next.required_precision = 24;
  unsigned activations = 0;
  ComPtr<IAudioRenderClient> render;
  render.Attach (new RenderClientMock (8));
  next.render = render.Get ();
  auto ctx = std::make_shared<RbufCtx> ("fixture-endpoint");
  attach_initialization (*ctx, refused, &next, activations);
  HRESULT hr = E_FAIL;
  g_assert_true (gst_wasapi2_rbuf_ctx_init (ctx, nullptr, &input_info, &hr, 24, false));
  g_assert_cmpuint (activations, ==, 1);
  g_assert_cmpuint (refused.initializations, ==, 1);
  g_assert_cmphex (static_cast<guint32> (refused.initialize), ==, 0x88890008);
  g_assert_cmpuint (next.initializations, ==, 1);
  g_assert_cmpuint (ctx->exact_format.wave.Format.nSamplesPerSec, ==, 48000);
  g_assert_cmpuint (ctx->exact_format.packing.source_bits, ==, 24);
  g_assert_cmpuint (ctx->exact_format.packing.endpoint_valid_bits, ==, 24);
  g_assert_cmpstr (still_wasapi_quantization_name (
      still_wasapi_precision_loss (ctx->exact_format.packing)), ==, "none");

  std::vector<BYTE> canonical (lossless.frames * 8);
  for (guint i = 0; i < lossless.frames * 2; ++i)
    std::memcpy (canonical.data () + 4 * i + 1, lossless.bytes.data () + 3 * i, 3);
  std::vector<BYTE> out (canonical.size ());
  StillWasapiGainRamp ramp;
  ramp.Init (1.0, 48000);
  StillWasapiProcessing processing;
  still_wasapi_pack_frames_ramped (ctx->exact_format.packing, out.data (), canonical.data (),
      lossless.frames, 1.0, ramp, &processing);
  g_assert_true (out == canonical);
  g_assert_cmpuint (processing.tpdf_samples, ==, 0);
  for (guint offset = 0; offset < lossless.frames;) {
    const guint frames = MIN (ctx->period, lossless.frames - offset);
    StillWasapiSubmission submitted;
    g_assert_cmpint (still_wasapi_submit_period (ctx->render_client.Get (), frames, 8, 0,
        out.data () + offset * 8, frames, false, false, submitted), ==, S_OK);
    g_assert_cmpuint (submitted.qpc, >, 0);
    const auto &wire = static_cast<RenderClientMock *> (render.Get ())->packets.back ().bytes;
    g_assert_true (std::equal (wire.begin (), wire.end (), canonical.data () + offset * 8));
    offset += frames;
  }
  g_print ("PASS 32/32 probe then Initialize 0x88890008, fresh same endpoint/rate 24/32, "
      "%u frames byte-equal, TPDF=0\n", lossless.frames);

  AudioScript s32_driver;
  s32_driver.required_width = 32;
  s32_driver.required_precision = 24;
  unsigned unchanged = 0;
  RbufCtx s32_ctx ("fixture-endpoint");
  attach_initialization (s32_ctx, s32_driver, nullptr, unchanged);
  g_assert_cmpint (open_for_info (s32_ctx, input_info), ==, AUDCLNT_E_UNSUPPORTED_FORMAT);
  g_assert_cmpuint (s32_driver.initializations, ==, 0);
  g_assert_true (s32.frames == rounded.frames && s32.bytes.size () == rounded.bytes.size ());
  g_assert_true (s32.bytes != rounded.bytes);
  g_assert_cmpint (open_for_info (s32_ctx, input_info, 0, true), ==, S_OK);
  g_assert_cmpstr (still_wasapi_quantization_name (
      still_wasapi_precision_loss (s32_ctx.exact_format.packing)), ==, "integer-narrowing");
  out.resize (s32.bytes.size ());
  ramp.Init (1.0, 48000);
  processing = {};
  still_wasapi_pack_frames_ramped (s32_ctx.exact_format.packing, out.data (), s32.bytes.data (),
      s32.frames, 1.0, ramp, &processing, false);
  g_assert_cmpuint (processing.tpdf_samples, ==, 0);
  g_assert_true (out == rounded.bytes);

  processing = {};
  still_wasapi_pack_frames_ramped (s32_ctx.exact_format.packing, out.data (), s32.bytes.data (),
      s32.frames, 1.0, ramp, &processing);
  double maximum = 0.0, sum = 0.0;
  const guint samples = s32.frames * 2;
  for (guint i = 0; i < samples; ++i) {
    const auto word = out.data () + 4 * i;
    g_assert_cmpuint (word[0], ==, 0);
    const gint32 output = static_cast<gint32> (GST_READ_UINT32_LE (word));
    const gint32 input = static_cast<gint32> (GST_READ_UINT32_LE (s32.bytes.data () + 4 * i));
    const double e = static_cast<double> (output) / 256.0 - static_cast<double> (input) / 256.0;
    maximum = MAX (maximum, std::abs (e));
    sum += e;
  }
  g_assert_cmpuint (processing.tpdf_samples, ==, samples);
  g_assert_cmpfloat (maximum, <=, 1.5);
  g_assert_cmpfloat (std::abs (sum / samples), <=, 0.05);
  g_print ("PASS true S32 strict reject, compatible nearest-even corpus equal with TPDF disabled, "
      "TPDF=%" G_GUINT64_FORMAT " max_abs_e=%.12f signed_mean_e=%.12f LSB\n",
      processing.tpdf_samples, maximum, sum / samples);
}

static void
test_float_and_channels ()
{
  AudioScript driver;
  driver.required_width = driver.required_precision = 32;
  driver.required_float = true;
  unsigned activations = 0;
  RbufCtx ctx ("fixture-float-narrow");
  attach_initialization (ctx, driver, nullptr, activations);
  const auto f64 = audio_info (GST_AUDIO_FORMAT_F64LE);
  g_assert_cmpint (open_for_info (ctx, f64, 24), ==, AUDCLNT_E_UNSUPPORTED_FORMAT);
  g_assert_cmpuint (driver.initializations, ==, 0);
  g_assert_cmpint (open_for_info (ctx, f64, 0, true), ==, S_OK);
  g_assert_cmpstr (still_wasapi_quantization_name (
      still_wasapi_precision_loss (ctx.exact_format.packing)), ==, "float-narrowing");

  AudioScript wide;
  wide.required_width = wide.required_precision = 64;
  wide.required_float = true;
  RbufCtx widening ("fixture-float-widen");
  attach_initialization (widening, wide, nullptr, activations);
  const auto mono = audio_info (GST_AUDIO_FORMAT_F32LE, 1);
  g_assert_cmpint (open_for_info (widening, mono), ==, S_OK);
  g_assert_cmpuint (widening.exact_format.packing.layout.source_order[1], ==, 0);
  float input[] = {-0.125f, 0.375f, -0.0f, std::numeric_limits<float>::denorm_min ()};
  double output[4][2] = {};
  still_wasapi_pack_frames (widening.exact_format.packing,
      reinterpret_cast<BYTE *> (output), reinterpret_cast<const BYTE *> (input), G_N_ELEMENTS (input));
  for (guint i = 0; i < G_N_ELEMENTS (input); ++i) {
    for (const auto value : output[i]) {
      g_assert_cmpfloat (value, ==, static_cast<double> (input[i]));
      g_assert_true (std::signbit (value) == std::signbit (input[i]));
    }
  }

  AudioScript integer;
  integer.required_width = 32;
  integer.required_precision = 24;
  RbufCtx quantized ("fixture-float-to-int");
  attach_initialization (quantized, integer, nullptr, activations);
  g_assert_cmpint (open_for_info (quantized, mono), ==, AUDCLNT_E_UNSUPPORTED_FORMAT);
  g_assert_cmpint (open_for_info (quantized, mono, 0, true), ==, S_OK);
  g_assert_cmpstr (still_wasapi_quantization_name (
      still_wasapi_precision_loss (quantized.exact_format.packing)), ==, "float-to-integer");

  AudioScript gain;
  gain.required_width = gain.required_precision = 32;
  RbufCtx expansion ("fixture-int-widen");
  attach_initialization (expansion, gain, nullptr, activations);
  g_assert_cmpint (open_for_info (expansion, audio_info (GST_AUDIO_FORMAT_S16LE)), ==, S_OK);
  const gint16 s16[] = {-32768, 32767, -3, 1};
  gint32 s32[4] = {};
  still_wasapi_pack_frames (expansion.exact_format.packing,
      reinterpret_cast<BYTE *> (s32), reinterpret_cast<const BYTE *> (s16), 2);
  for (guint i = 0; i < G_N_ELEMENTS (s16); ++i)
    g_assert_cmpint (s32[i], ==, s16[i] * 65536);

  auto multi = audio_info (GST_AUDIO_FORMAT_S16LE, 6);
  const GstAudioChannelPosition positions[] = {
      GST_AUDIO_CHANNEL_POSITION_FRONT_LEFT, GST_AUDIO_CHANNEL_POSITION_FRONT_RIGHT,
      GST_AUDIO_CHANNEL_POSITION_FRONT_CENTER, GST_AUDIO_CHANNEL_POSITION_LFE1,
      GST_AUDIO_CHANNEL_POSITION_SIDE_RIGHT, GST_AUDIO_CHANNEL_POSITION_SIDE_LEFT };
  GST_AUDIO_INFO_FLAGS (&multi) = GST_AUDIO_FLAG_NONE;
  std::copy (std::begin (positions), std::end (positions), multi.position);
  StillWasapiLayout layout;
  g_assert_true (still_wasapi_describe_layout (multi, layout));
  g_assert_cmpuint (layout.source_order[4], ==, 5);
  g_assert_cmpuint (layout.source_order[5], ==, 4);
  g_print ("PASS F64 narrowing, F32 widening/conversion, mono duplication, "
      "multichannel ordering, and exact S16 expansion\n");
}

static guint64
field (GstStructure *structure, const char *name)
{
  guint64 value = 0;
  g_assert_nonnull (structure);
  g_assert_true (gst_structure_get_uint64 (structure, name, &value));
  return value;
}

static void
test_push_transaction_and_generation ()
{
  WriteFixture f;
  auto &audio = f.audio;
  auto &render = *f.output;
  auto &ctx = *f.owner;
  auto &obs = f.self->priv->observation;
  f.Fill (0, 12);
  g_assert_null (obs.Read ());
  audio.padding = 10;
  g_assert_cmpint (f.write (), ==, S_OK);
  g_assert_true (render.requested.empty ());
  audio.padding = 11;
  g_assert_cmpint (f.write (), ==, AUDCLNT_E_INCORRECT_BUFFER_SIZE);
  audio.padding = 7;
  g_assert_cmpint (prefill_exclusive (f.self, ctx), ==, S_OK);
  expect_silence (render.packets.back (), 3);
  g_assert_null (obs.Read ());
  g_assert_cmpint (f.write (), ==, S_OK);
  expect_audio (render.packets.back (), 3, 1);
  f.expect_position (3, 0, 12);
  auto first = obs.Read ();
  g_assert_cmpuint (field (first, "source-start-frame"), ==, 0);
  g_assert_cmpuint (field (first, "source-end-frame"), ==, 3);
  const auto first_qpc = field (first, "qpc");
  gst_structure_free (first);

  audio.padding = 6;
  render.get_result = AUDCLNT_E_BUFFER_ERROR;
  for (const auto expected : {S_OK, S_OK, AUDCLNT_E_BUFFER_ERROR}) {
    g_assert_cmpint (f.write (), ==, expected);
    f.expect_position (3, 0, 12);
  }
  render.get_result = S_OK;
  render.release_result = AUDCLNT_E_DEVICE_INVALIDATED;
  g_assert_cmpint (f.write (), ==, AUDCLNT_E_DEVICE_INVALIDATED);
  f.expect_position (3, 0, 12);
  auto unchanged = obs.Read ();
  g_assert_cmpuint (field (unchanged, "qpc"), ==, first_qpc);
  gst_structure_free (unchanged);

  render.release_result = S_OK;
  g_assert_cmpint (f.write (), ==, S_OK);
  expect_audio (render.packets.back (), 4, 13);
  f.expect_position (7, 1, 12);
  auto second = obs.Read ();
  g_assert_cmpuint (field (second, "valid-frames"), ==, 4);
  g_assert_cmpuint (field (second, "source-start-frame"), ==, 3);
  g_assert_cmpuint (field (second, "source-end-frame"), ==, 7);
  g_assert_cmpuint (field (second, "generation"), ==, ctx.generation);
  g_assert_cmpuint (field (second, "qpc"), >=, first_qpc);
  auto endpoint = still_wasapi_endpoint_pcm (ctx.exact_format, ctx.generation);
  g_assert_cmpuint (field (endpoint, "generation"), ==, field (second, "generation"));
  gst_structure_free (endpoint);
  gst_structure_free (second);

  audio.padding = 6;
  gst_wasapi2_rbuf_clear_all (f.rb);
  g_assert_null (obs.Read ());
  g_assert_cmpint (f.write (), ==, S_OK);
  g_assert_null (obs.Read ());
  f.Fill (7, 2);
  audio.padding = 9;
  g_assert_cmpint (f.write (), ==, S_OK);
  auto replacement = obs.Read ();
  g_assert_cmpuint (field (replacement, "source-start-frame"), ==, 7);
  g_assert_cmpuint (field (replacement, "source-end-frame"), ==, 8);
  g_assert_cmpuint (field (replacement, "generation"), ==, ctx.generation);
  gst_structure_free (replacement);
  g_assert_cmpint (gst_wasapi2_rbuf_process_start (f.self, FALSE), ==, S_OK);
  g_assert_cmpint (gst_wasapi2_rbuf_process_stop (f.self, true), ==, S_OK);
  auto paused = obs.Read ();
  g_assert_cmpuint (field (paused, "generation"), ==, ctx.generation);
  gst_structure_free (paused);
  g_assert_cmpint (gst_wasapi2_rbuf_process_start (f.self, TRUE), ==, S_OK);
  g_assert_cmpuint (f.audio.resets, ==, 0);
  g_assert_cmpint (gst_wasapi2_rbuf_process_stop (f.self, true), ==, S_OK);
  gst_wasapi2_rbuf_clear_all (f.rb);
  g_assert_null (obs.Read ());
  g_assert_cmpint (gst_wasapi2_rbuf_process_start (f.self, TRUE), ==, S_OK);
  g_assert_cmpuint (f.audio.resets, ==, 1);
  g_assert_null (obs.Read ());
  g_assert_cmpint (gst_wasapi2_rbuf_process_stop (f.self), ==, S_OK);
  g_assert_null (obs.Read ());
  g_print ("PASS Push prefill, transient GetBuffer, failed Release, transactional retry across "
      "segments, endpoint/observation generation, flush/stop invalidate until replacement\n");
}

static void
test_event_tail_and_gain ()
{
  WriteFixture f (false);
  auto &ctx = *f.owner;
  f.Fill (0, 7);
  f.audio.padding = 7;
  g_assert_cmpint (prefill_exclusive (f.self, ctx), ==, S_OK);
  expect_silence (f.output->packets.back (), 10);
  g_assert_cmpint (f.write (), ==, S_OK);
  const auto &packet = f.output->packets.back ();
  g_assert_cmpuint (packet.frames, ==, 10);
  for (guint i = 0; i < packet.bytes.size (); ++i)
    g_assert_cmpuint (packet.bytes[i], ==, i < 28 ? i + 1 : 0);
  auto snapshot = f.self->priv->observation.Read ();
  g_assert_cmpuint (field (snapshot, "valid-frames"), ==, 7);
  g_assert_cmpuint (field (snapshot, "fill-frames"), ==, 3);
  g_assert_cmpuint (field (snapshot, "source-end-frame"), ==, 7);
  gst_structure_free (snapshot);

  gst_wasapi2_rbuf_set_volume (f.self, 0.25);
  ctx.gain_ramp.Init (1.0, 48000);
  f.Fill (10, 10);
  g_assert_cmpint (f.write (), ==, S_OK);
  snapshot = f.self->priv->observation.Read ();
  double first = 0, last = 0;
  gboolean ramp = FALSE;
  g_assert_true (gst_structure_get_double (snapshot, "gain-first", &first));
  g_assert_true (gst_structure_get_double (snapshot, "gain-last", &last));
  g_assert_true (gst_structure_get_boolean (snapshot, "gain-ramp", &ramp));
  g_assert_true (ramp);
  g_assert_true (last < first && first < 1.0 && last > 0.25);
  g_assert_cmpuint (field (snapshot, "tpdf-samples"), ==, 20);
  gst_structure_free (snapshot);

  gst_wasapi2_rbuf_set_volume (f.self, 0.0);
  ctx.gain_ramp.Init (0.0, 48000);
  f.Fill (20, 10);
  g_assert_cmpint (f.write (), ==, S_OK);
  expect_silence (f.output->packets.back (), 10);
  snapshot = f.self->priv->observation.Read ();
  g_assert_cmpuint (field (snapshot, "tpdf-samples"), ==, 0);
  g_assert_cmpuint (field (snapshot, "valid-frames"), ==, 10);
  g_assert_cmpstr (gst_structure_get_string (snapshot, "quantization"), ==, "silence");
  gst_structure_free (snapshot);
  gst_wasapi2_rbuf_set_volume (f.self, 1.0);
  ctx.gain_ramp.Init (1.0, 48000);
  f.Fill (31, 1);
  f.Fill (33, 1);
  g_assert_cmpint (f.write (), ==, S_OK);
  snapshot = f.self->priv->observation.Read ();
  g_assert_cmpuint (field (snapshot, "valid-frames"), ==, 2);
  g_assert_false (gst_structure_has_field (snapshot, "source-start-frame"));
  g_assert_false (gst_structure_has_field (snapshot, "source-end-frame"));
  gst_structure_free (snapshot);
  g_print ("PASS Event startup silence, 7 valid + 3 fill, discontinuity omits frame range, ramp endpoints "
      "%.9f %.9f and 20 TPDF applications, settled-zero silence\n", first, last);
}

static void
test_capture ()
{
  for (const bool silent : {false, true}) {
    WriteFixture f (false);
    auto &ctx = *f.owner;
    gchar *dir = g_get_current_dir ();
    const guint64 generation = silent ? 8002 : 8001;
    ctx.generation = generation;
    ctx.capture.reset (new StillWasapiCapture (dir, ctx.device_id, generation, silent, false));
    g_free (dir);
    ctx.capture->Configure (ctx.exact_format, ctx.period, ctx.client_buf_size, false);
    f.Fill (0, 3);
    g_assert_cmpint (gst_wasapi2_rbuf_process_start (f.self, TRUE), ==, S_OK);
    f.output->release_result = E_ACCESSDENIED;
    g_assert_cmpint (f.write (), ==, E_ACCESSDENIED);
    f.output->release_result = S_OK;
    g_assert_cmpint (f.write (), ==, S_OK);
    if (silent) {
      expect_silence (f.output->packets.back (), 10);
      g_assert_null (f.self->priv->observation.Read ());
    }
    g_assert_cmpint (gst_wasapi2_rbuf_process_stop (f.self), ==, S_OK);
    f.self->priv->ctx.reset ();
    f.owner.reset (); // Releases COM before saving outside the render callback.

    gchar *stem = g_strdup_printf ("wasapi-%lu-%" G_GUINT64_FORMAT, GetCurrentProcessId (), generation);
    gchar *pcm = g_strconcat (stem, ".pcm", nullptr);
    gchar *json = g_strconcat (stem, ".json", nullptr);
    const auto actual = read_file (pcm);
    g_assert_cmpuint (actual.size (), ==, 80);
    for (guint i = 0; i < actual.size (); ++i)
      g_assert_cmpuint (actual[i], ==, !silent && i >= 40 && i < 52 ? i - 39 : 0);
    if (silent) {
      gchar *proposed = g_strconcat (stem, ".proposed.pcm", nullptr);
      const auto hypothetical = read_file (proposed);
      g_assert_cmpuint (hypothetical.size (), ==, 80);
      for (guint i = 0; i < hypothetical.size (); ++i)
        g_assert_cmpuint (hypothetical[i], ==, i >= 40 && i < 52 ? i - 39 : 0);
      g_free (proposed);
    }
    const auto capture = read_file (json);
    const std::string text (capture.begin (), capture.end ());
    g_assert_true (text.find ("\"releaseHr\":-2147024891") != std::string::npos);
    g_assert_true (text.find ("\"qpc\":null,\"byteOffset\":null") != std::string::npos);
    g_assert_true (text.find ("\"stage\":\"start-enter\"") != std::string::npos);
    g_assert_true (text.find ("\"stage\":\"start-return\"") != std::string::npos);
    g_assert_true (text.find ("\"stage\":\"stop-return\"") != std::string::npos);
    g_assert_true (text.find ("\"stage\":\"release-confirmed\"") != std::string::npos);
    g_print ("PASS %s diagnostic snapshot %s / %s\n", silent ? "silent" : "submit", json, pcm);
    g_free (json);
    g_free (pcm);
    g_free (stem);
  }
}

int
wmain (int argc, wchar_t **argv)
{
  if (argc != 3 || std::wcscmp (argv[1], L"--corpus")) {
    g_printerr ("Usage: wasapi-p0-contract.exe --corpus <absolute path to manifest.json>\n");
    return 2;
  }
  gchar *manifest_path = g_utf16_to_utf8 (reinterpret_cast<const gunichar2 *> (argv[2]),
      -1, nullptr, nullptr, nullptr);
  g_assert_nonnull (manifest_path);
  g_assert_true (g_path_is_absolute (manifest_path));
  gchar *directory = g_path_get_dirname (manifest_path);
  const auto raw_manifest = read_file (manifest_path);
  const std::string manifest (raw_manifest.begin (), raw_manifest.end ());
  const auto lossless = read_corpus_wave (directory, manifest, "m480-wav.wav", 24, 24);
  const auto s32 = read_corpus_wave (directory, manifest, "b480-wav.wav", 32, 32);
  const auto rounded = read_corpus_wave (directory, manifest, "b480-compatible24.wav", 32, 24);
  g_free (directory);
  g_free (manifest_path);

  gst_init (nullptr, nullptr);
  GST_DEBUG_CATEGORY_INIT (gst_wasapi2_rbuf_debug, "wasapi2ringbuffer", 0, "WASAPI2 offline contract");
  GST_DEBUG_CATEGORY_INIT (gst_wasapi2_debug, "wasapi2-contract", 0, "WASAPI2 offline contract");
  test_event_default ();
  test_offset_limits ();
  test_event_alignment ();
  test_event_fallback_and_errors ();
  test_fixed_corpus (lossless, s32, rounded);
  test_float_and_channels ();
  test_push_transaction_and_generation ();
  test_event_tail_and_gain ();
  test_capture ();
  g_print ("PASS WASAPI2 P0 offline COM contract\n");
  return 0;
}
