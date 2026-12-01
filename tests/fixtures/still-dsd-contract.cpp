#ifdef STILL_DSD_LINK_ONLY
#include "../../native/gstreamer/still-dsd-win.h"
#else
#include "../../native/gstreamer/still-dsd-win.cpp"
#endif
#include "../../native/gstreamer/still-dop-guard.h"

#include <gst/app/gstappsink.h>
#include <gst/app/gstappsrc.h>
#include <gst/audio/audio.h>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#define CHECK(statement) do { if (!(statement)) {                              \
    std::fprintf(stderr, "%s:%d failed %s\n", __FILE__, __LINE__, #statement);   \
    std::exit(1); } } while (false)

namespace {

using Bytes = std::vector<uint8_t>;
constexpr uint32_t rate64 = 2822400;

void write_file(const std::filesystem::path &filename, const Bytes &data)
{
    std::ofstream output(filename, std::ios::binary | std::ios::trunc);
    CHECK(output.write(reinterpret_cast<const char *>(data.data()), static_cast<std::streamsize>(data.size())));
    output.close();
    CHECK(output.good());
}

void ok(const char *name)
{
    std::printf("ok %s\n", name);
    std::fflush(stdout);
}

} // namespace

#ifdef STILL_DSD_LINK_ONLY
int main(int argc, char **argv)
{
    gst_init(&argc, &argv);
    GstElement *guard = still_dop_guard_new();
    CHECK(guard);
    gst_object_unref(guard);
    const auto path = std::filesystem::absolute("link-pcm.wav");
    write_file(path, {'R', 'I', 'F', 'F'});
    const auto utf8 = path.u8string();
    StillDsdError error{};
    StillDsdInfo source{};
    CHECK(still_dsd_win_probe(utf8.c_str(), &source, &error) == STILL_DSD_PROBE_PCM);
    StillDsdRequest request{};
    request.path_utf8 = utf8.c_str();
    CHECK(!still_dsd_win_open(&request, &error) && error.code == STILL_DSD_ERROR_SOURCE);
    StillDsdState state{};
    CHECK(!still_dsd_win_state(nullptr, &state, &error) && error.code == STILL_DSD_ERROR_STATE);
    CHECK(!still_dsd_win_stop(nullptr, &error) && error.code == STILL_DSD_ERROR_STATE);
    ok("production objects linked and loaded; probe/open/state/stop C ABI");
    return 0;
}
#else
#include <mutex>
#include <thread>

namespace {

void integer(Bytes &out, uint64_t value, size_t length, bool little)
{
    for (size_t n = 0; n < length; ++n)
        out.push_back(static_cast<uint8_t>(value >> (8 * (little ? n : length - n - 1))));
}

void text(Bytes &out, const std::string &value)
{
    out.insert(out.end(), value.begin(), value.end());
}

void chunk(Bytes &out, const char *id, const Bytes &data)
{
    text(out, id);
    integer(out, data.size(), 8, false);
    out.insert(out.end(), data.begin(), data.end());
    if (data.size() % 2)
        out.push_back(0);
}

Bytes pattern(size_t bytes)
{
    Bytes body;
    for (size_t n = 0; n < bytes; ++n) {
        body.push_back(static_cast<uint8_t>(17 * n + 0x12));
        body.push_back(static_cast<uint8_t>(31 * n + 0x27));
    }
    return body;
}

uint8_t mirror(uint8_t value)
{
    uint8_t out = 0;
    for (unsigned bit = 0; bit < 8; ++bit)
        out = static_cast<uint8_t>(out | (((value >> bit) & 1) << (7 - bit)));
    return out;
}

Bytes make_dsf(const Bytes &samples, uint64_t sample_count, bool lsb = true, uint32_t bit_rate = rate64)
{
    const uint64_t per_channel = 4096 * ((samples.size() / 2 + 4095) / 4096);
    Bytes out;
    text(out, "DSD ");
    integer(out, 28, 8, true);
    integer(out, 92 + per_channel * 2, 8, true);
    integer(out, 0, 8, true);
    text(out, "fmt ");
    integer(out, 52, 8, true);
    for (uint32_t value : {1u, 0u, 2u, 2u, bit_rate, lsb ? 1u : 8u})
        integer(out, value, 4, true);
    integer(out, sample_count, 8, true);
    integer(out, 4096, 4, true);
    integer(out, 0, 4, true);
    text(out, "data");
    integer(out, 12 + per_channel * 2, 8, true);
    for (size_t offset = 0; offset < per_channel; offset += 4096)
        for (size_t ch = 0; ch < 2; ++ch)
            for (size_t n = offset; n < offset + 4096; ++n) {
                const uint8_t value = n * 2 + ch < samples.size() ? samples[n * 2 + ch] : 0;
                out.push_back(lsb ? mirror(value) : value);
            }
    return out;
}

Bytes make_dff(const Bytes &samples, bool dst = false, const char *layout = "SLFTSRGT")
{
    Bytes sound, sample_rate, channels, compression, version, form, out;
    text(sound, "SND ");
    integer(sample_rate, rate64, 4, false);
    chunk(sound, "FS  ", sample_rate);
    integer(channels, 2, 2, false);
    text(channels, layout);
    chunk(sound, "CHNL", channels);
    text(compression, dst ? "DST " : "DSD ");
    const std::string codec = dst ? "DST Encoded" : "not compressed";
    compression.push_back(static_cast<uint8_t>(codec.size()));
    text(compression, codec);
    chunk(sound, "CMPR", compression);
    text(form, "DSD ");
    integer(version, 0x01050000, 4, false);
    chunk(form, "FVER", version);
    chunk(form, "PROP", sound);
    chunk(form, "TEST", {8, 3, 5});
    chunk(form, dst ? "DST " : "DSD ", samples);
    chunk(out, "FRM8", form);
    return out;
}

struct FixtureFile {
    std::filesystem::path path;
    std::string utf8;
    std::string witness;

    FixtureFile(const std::filesystem::path &name, const Bytes &bytes) : path(std::filesystem::absolute(name)), utf8(path.u8string())
    {
        write_file(path, bytes);
        HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        CHECK(file != INVALID_HANDLE_VALUE);
        BY_HANDLE_FILE_INFORMATION info{};
        FILE_BASIC_INFO times{};
        CHECK(GetFileInformationByHandle(file, &info));
        CHECK(GetFileInformationByHandleEx(file, FileBasicInfo, &times, sizeof(times)));
        CHECK(CloseHandle(file));
        const auto as_ns = [](LARGE_INTEGER time) {
            return (time.QuadPart - INT64_C(116444736000000000)) * 100;
        };
        const auto uint64_from_words = [](DWORD high, DWORD low) {
            return (static_cast<uint64_t>(high) << 32) | low;
        };
        witness = std::to_string(info.dwVolumeSerialNumber) + ":" +
            std::to_string(uint64_from_words(info.nFileIndexHigh, info.nFileIndexLow)) + ":" +
            std::to_string(uint64_from_words(info.nFileSizeHigh, info.nFileSizeLow)) + ":" +
            std::to_string(as_ns(times.LastWriteTime)) + ":" + std::to_string(as_ns(times.ChangeTime));
    }
};

StillDsdRequest request_for(const FixtureFile &file, StillDsdRoute route)
{
    StillDsdRequest request{};
    request.path_utf8 = file.utf8.c_str();
    request.file_witness = file.witness.c_str();
    request.route = route;
    request.endpoint_verified = 1;
    request.endpoint_id = route == STILL_DSD_WASAPI_DOP ? "fixture-exclusive-render" : "Fixture Hardware ASIO";
    request.asio_clsid = "{DF020E4F-A267-4C45-AE43-036057D21302}";
    request.verified_dop_bit_rate = rate64;
    request.wasapi_mode = STILL_DSD_EVENT;
    request.dop_container_bits = 24;
    request.stop_ns = -1;
    return request;
}

StillDsdWin *open_ok(const StillDsdRequest &request)
{
    StillDsdError error{};
    StillDsdWin *stream = still_dsd_win_open(&request, &error);
    if (!stream)
        std::fprintf(stderr, "open %s %s native=%ld\n", error.stage, error.message, static_cast<long>(error.native_code));
    CHECK(stream && !error.code);
    return stream;
}

void open_error(const StillDsdRequest &request, StillDsdErrorCode code, const char *stage)
{
    StillDsdError error{};
    CHECK(!still_dsd_win_open(&request, &error));
    if (error.code != code || std::strcmp(error.stage, stage))
        std::fprintf(stderr, "expected %d/%s got %d/%s %s native=%ld\n", code, stage,
            error.code, error.stage, error.message, static_cast<long>(error.native_code));
    CHECK(error.code == code && !std::strcmp(error.stage, stage));
}

StillDsdState state_of(StillDsdWin *stream)
{
    StillDsdState state{};
    StillDsdError error{};
    const int result = still_dsd_win_state(stream, &state, &error);
    if (!result)
        std::fprintf(stderr, "state %s %s native=%ld\n", error.stage, error.message, static_cast<long>(error.native_code));
    CHECK(result);
    return state;
}

template<typename Predicate>
StillDsdState wait_state(StillDsdWin *stream, const Predicate &predicate)
{
    for (unsigned tries = 0; tries < 500; ++tries) {
        const auto state = state_of(stream);
        if (predicate(state))
            return state;
        Sleep(2);
    }
    CHECK(false);
    return {};
}

void play(StillDsdWin *stream, bool playing)
{
    StillDsdError error{};
    CHECK(still_dsd_win_set_playing(stream, playing, &error));
    CHECK(!!state_of(stream).playing == playing);
}

void stopped(StillDsdWin *stream)
{
    StillDsdError error{};
    CHECK(still_dsd_win_stop(stream, &error));
    CHECK(still_dsd_win_stop(stream, &error));
    const auto state = state_of(stream);
    CHECK(!state.playing && state.released && state.release_qpc >= state.last_submit_qpc);
    still_dsd_win_free(stream);
}

void contract_sources()
{
    const auto input = pattern(4102);
    const uint64_t tail_bits = input.size() / 2 * 8 - 5;
    const FixtureFile lsb(L"streaming-\u6d4b\u8bd5.dsf", make_dsf(input, tail_bits));
    const FixtureFile msb("streaming-msb.dsf", make_dsf(input, input.size() / 2 * 8, false));
    const FixtureFile dff("streaming-dff.dff", make_dff(input));
    const FixtureFile renamed("dsf-as-wav.wav", make_dsf(input, input.size() / 2 * 8));
    const FixtureFile bad_suffix("pcm-as-dff.dff", {'R', 'I', 'F', 'F'});
    const FixtureFile dst("dst-as-flac.flac", make_dff(input, true));
    const FixtureFile unusual("dff-channel-order.dff", make_dff(input, false, "SRGTSLFT"));
    const FixtureFile rate("unsupported-rate.dsf", make_dsf(input, tail_bits, true, 12345));
    auto truncated = make_dsf(input, tail_bits);
    truncated.pop_back();
    const FixtureFile broken("truncated.dsf", truncated);
    StillDsdInfo info{};
    StillDsdError error{};
    for (const auto *file : {&lsb, &msb, &dff, &renamed}) {
        Source source;
        CHECK(still_dsd_win_probe(file->utf8.c_str(), &info, &error) == STILL_DSD_PROBE_DSD);
        CHECK(!error.code && info.bit_rate == rate64 && info.channels == 2 && info.duration_ns > 0);
        CHECK(!!info.lsb_first == (file == &lsb || file == &renamed));
        CHECK(info.container == (file == &dff ? STILL_DSD_DFF : STILL_DSD_DSF));
        CHECK(source.inspect(file->utf8.c_str(), file->witness.c_str(), error) == STILL_DSD_PROBE_DSD);
        Bytes actual(18);
        CHECK(source.read_bytes(4093, 9, info.samples_per_channel, actual.data()));
        Bytes expected(input.begin() + 4093 * 2, input.end());
        if (file == &lsb)
            for (size_t ch = 0; ch < 2; ++ch)
                expected[16 + ch] = static_cast<uint8_t>((expected[16 + ch] & 0xE0) | (0x69 & 0x1F));
        CHECK(actual == expected);
    }
    for (const auto *file : {&bad_suffix, &dst, &rate, &broken})
        CHECK(still_dsd_win_probe(file->utf8.c_str(), &info, &error) == STILL_DSD_PROBE_ERROR && error.message[0]);
    CHECK(still_dsd_win_probe(dst.utf8.c_str(), &info, &error) == STILL_DSD_PROBE_ERROR &&
        error.code == STILL_DSD_ERROR_UNSUPPORTED_SOURCE && !std::strcmp(error.stage, "dff-dst"));
    CHECK(still_dop_guard_is_dsd_source(renamed.utf8.c_str(), reinterpret_cast<const guint8 *>("DSD "), 4));
    CHECK(still_dop_guard_is_dsd_source(bad_suffix.utf8.c_str(), nullptr, 0));
    CHECK(!still_dop_guard_is_dsd_source("plain.wav", reinterpret_cast<const guint8 *>("RIFF"), 4));
    open_error(request_for(unusual, STILL_DSD_WASAPI_DOP), STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dsd-channels");
    auto request = request_for(lsb, STILL_DSD_WASAPI_DOP);
    request.file_witness = dff.witness.c_str();
    open_error(request, STILL_DSD_ERROR_SOURCE, "file-witness");
    request.file_witness = lsb.witness.c_str();
    request.endpoint_verified = 0;
    open_error(request, STILL_DSD_ERROR_NOT_AUTHORIZED, "route-authorization");
    request.endpoint_verified = 1;
    request.verified_dop_bit_rate = 1;
    open_error(request, STILL_DSD_ERROR_NOT_AUTHORIZED, "dop-authorization");
    const Bytes silence(705600 * 2, 0x69);
    write_file("fixed-dsd64-silence.dsf", make_dsf(silence, 705600 * 8));
    write_file("fixed-dsd64-silence.dff", make_dff(silence));
    ok("DSF LSB/MSB, Unicode, DFF chunks, cross-block samples, partial tail, rates, DST, spoofing and source pin");
}

void contract_packing()
{
    Bytes input{0xAB, 0x12, 0xCD, 0x34, 0xEF, 0x56};
    Bytes packed(18);
    uint8_t phase = 0x05;
    pack_dop(packed.data(), 1, 2, 3, phase, input.data(), 2, 0);
    pack_dop(packed.data() + 6, 2, 2, 3, phase, input.data() + 4, 1, 0);
    CHECK(packed == Bytes({0xCD, 0xAB, 0x05, 0x34, 0x12, 0x05, 0x69, 0xEF, 0xFA,
        0x69, 0x56, 0xFA, 0x69, 0x69, 0x05, 0x69, 0x69, 0x05}));
    Bytes aligned(16);
    phase = 0x05;
    pack_dop(aligned.data(), 2, 2, 4, phase, input.data(), 2, 1);
    CHECK(aligned == Bytes({0, 0x69, 0x69, 0x05, 0, 0x69, 0x69, 0x05,
        0, 0xCD, 0xAB, 0xFA, 0, 0x34, 0x12, 0xFA}));
    ok("DoP marker phase, chronological DoP 1.1 payload, 24LE and left-aligned 24-in-32");
}

struct FakeWasapi final : IMMDevice, IAudioClient, IAudioRenderClient {
    struct Packet { uint32_t frames; Bytes data; };
    ULONG refs = 1;
    std::vector<Packet> packets;
    std::array<uint32_t, 2> durations{};
    bool alignment_needed = true;
    HRESULT format_result = S_OK;
    HRESULT start_result = S_OK;
    uint32_t activations = 0, initializes = 0, starts = 0, stops = 0, resets = 0;
    UINT32 capacity = 75;
    uint32_t bits = 24;
    bool event_mode = true;
    HANDLE ready = nullptr;
    Bytes active;
    std::atomic<UINT32> requested{0};

    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override { return --refs; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID, void **) override { return E_NOINTERFACE; }
    HRESULT STDMETHODCALLTYPE Activate(REFIID iid, DWORD context, PROPVARIANT *options, void **out) override
    {
        CHECK(iid == __uuidof(IAudioClient) && context == CLSCTX_INPROC_SERVER && !options);
        ++activations;
        AddRef();
        *out = static_cast<IAudioClient *>(this);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OpenPropertyStore(DWORD, IPropertyStore **) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetId(LPWSTR *) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetState(DWORD *) override { return E_NOTIMPL; }
    void check_format(const WAVEFORMATEX *raw) const
    {
        const auto *format = reinterpret_cast<const WAVEFORMATEXTENSIBLE *>(raw);
        CHECK(raw->wFormatTag == WAVE_FORMAT_EXTENSIBLE && raw->cbSize == 22);
        CHECK(raw->nChannels == 2 && raw->nSamplesPerSec == 176400 && raw->wBitsPerSample == bits);
        CHECK(raw->nBlockAlign == bits / 4 && raw->nAvgBytesPerSec == 176400u * raw->nBlockAlign);
        CHECK(format->Samples.wValidBitsPerSample == 24 && format->dwChannelMask == 3);
        CHECK(format->SubFormat.Data1 == 1 && format->SubFormat.Data3 == 0x10 && format->SubFormat.Data4[0] == 0x80);
    }
    HRESULT STDMETHODCALLTYPE Initialize(AUDCLNT_SHAREMODE mode, DWORD flags, REFERENCE_TIME duration,
        REFERENCE_TIME interval, const WAVEFORMATEX *format, LPCGUID session) override
    {
        check_format(format);
        CHECK(mode == AUDCLNT_SHAREMODE_EXCLUSIVE && !session);
        CHECK(flags == (event_mode ? static_cast<DWORD>(AUDCLNT_STREAMFLAGS_EVENTCALLBACK) : 0u));
        CHECK(duration > 0 && interval == (event_mode ? duration : 0));
        durations[initializes] = static_cast<uint32_t>(duration);
        ++initializes;
        return alignment_needed && initializes == 1 ? AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED : S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetBufferSize(UINT32 *out) override { *out = capacity; return S_OK; }
    HRESULT STDMETHODCALLTYPE GetStreamLatency(REFERENCE_TIME *) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetCurrentPadding(UINT32 *out) override
    {
        CHECK(!event_mode);
        *out = capacity - requested.load();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE IsFormatSupported(AUDCLNT_SHAREMODE mode, const WAVEFORMATEX *format,
        WAVEFORMATEX **closest) override
    {
        CHECK(mode == AUDCLNT_SHAREMODE_EXCLUSIVE && !closest);
        check_format(format);
        return format_result;
    }
    HRESULT STDMETHODCALLTYPE GetMixFormat(WAVEFORMATEX **) override { CHECK(false); return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetDevicePeriod(REFERENCE_TIME *normal, REFERENCE_TIME *minimum) override
    {
        *normal = 100000;
        *minimum = 50000;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Start() override { ++starts; return start_result; }
    HRESULT STDMETHODCALLTYPE Stop() override { ++stops; return S_OK; }
    HRESULT STDMETHODCALLTYPE Reset() override { ++resets; return S_OK; }
    HRESULT STDMETHODCALLTYPE SetEventHandle(HANDLE event) override
    {
        CHECK(event_mode);
        ready = event;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetService(REFIID iid, void **out) override
    {
        CHECK(iid == __uuidof(IAudioRenderClient));
        AddRef();
        *out = static_cast<IAudioRenderClient *>(this);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetBuffer(UINT32 frames, BYTE **out) override
    {
        CHECK(frames && frames <= capacity);
        CHECK(!event_mode || frames == capacity);
        requested.store(0);
        active.assign(static_cast<size_t>(frames) * bits / 4, 0xA5);
        *out = active.data();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE ReleaseBuffer(UINT32 frames, DWORD flags) override
    {
        CHECK(!flags && active.size() == static_cast<size_t>(frames) * bits / 4);
        packets.push_back({frames, std::move(active)});
        return S_OK;
    }
};

FakeWasapi *fake_wasapi = nullptr;

HRESULT create_fixture_device(const std::wstring &id, IMMDevice **out)
{
    if (id != L"fixture-exclusive-render")
        return HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
    CHECK(fake_wasapi);
    fake_wasapi->AddRef();
    *out = fake_wasapi;
    return S_OK;
}

void drive_dop(const FixtureFile &source, const Bytes &samples, bool use_event, uint32_t bits)
{
    FakeWasapi fixture;
    fixture.event_mode = use_event;
    fixture.bits = bits;
    fixture.alignment_needed = use_event;
    fake_wasapi = &fixture;
    auto request = request_for(source, STILL_DSD_WASAPI_DOP);
    request.wasapi_mode = use_event ? STILL_DSD_EVENT : STILL_DSD_PUSH;
    request.dop_container_bits = bits;
    auto *stream = open_ok(request);
    auto state = state_of(stream);
    CHECK(!state.playing && !state.eos && !state.released && !state.submissions);
    const HANDLE attempted_write = CreateFileW(source.path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
        OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    CHECK(attempted_write == INVALID_HANDLE_VALUE && GetLastError() == ERROR_SHARING_VIOLATION);
    CHECK(state.endpoint_rate == 176400 && state.container_bits == bits && state.valid_bits == 24);
    CHECK(state.wasapi_mode == request.wasapi_mode && state.channel_mask == 3);
    CHECK(fixture.activations == (use_event ? 2u : 1u));
    CHECK(fixture.initializes == fixture.activations && fixture.durations[0] == (use_event ? 50000u : 400000u));
    if (use_event)
        CHECK(fixture.durations[1] == 4252);
    open_error(request, STILL_DSD_ERROR_RELEASE, "dsd-owned");
    play(stream, true);
    state = state_of(stream);
    CHECK(state.submissions == 1 && state.source_bits_submitted == 11 * 16);
    play(stream, false);
    CHECK(state_of(stream).submissions == state.submissions);
    play(stream, true);
    CHECK(state_of(stream).submissions == state.submissions);

    for (unsigned step = 0; !state.eos && step < 30; ++step) {
        if (use_event)
            CHECK(SetEvent(fixture.ready));
        else
            fixture.requested.store(step % 2 ? 33 : 57);
        const uint64_t previous = state.submissions;
        state = wait_state(stream, [previous](const StillDsdState &current) {
            return current.eos || current.submissions > previous;
        });
    }
    CHECK(state.eos && state.released && !state.playing && state.source_bits_submitted == samples.size() * 4);
    CHECK(state.position_ns == state.source.duration_ns && state.qpc_frequency > 0 && state.first_submit_qpc > 0);
    CHECK(state.first_submit_qpc <= state.last_submit_qpc && state.last_submit_qpc <= state.release_qpc);
    CHECK(fixture.starts == 2 && fixture.stops == 2 && fixture.refs == 1);
    CHECK(fixture.packets.size() == state.submissions);
    const HANDLE released_write = CreateFileW(source.path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
        OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    CHECK(released_write != INVALID_HANDLE_VALUE && CloseHandle(released_write));
    size_t frame = 0;
    Bytes capture, decoded;
    const size_t stride = bits / 8;
    for (const auto &packet : fixture.packets) {
        capture.insert(capture.end(), packet.data.begin(), packet.data.end());
        for (size_t n = 0; n < packet.frames; ++n, ++frame) {
            const uint8_t expected_marker = frame % 2 ? 0xFA : 0x05;
            for (size_t ch = 0; ch < 2; ++ch) {
                const uint8_t *sample = packet.data.data() + (n * 2 + ch) * stride;
                CHECK(sample[stride - 1] == expected_marker);
                if (stride == 4)
                    CHECK(sample[0] == 0);
                if (frame < 64 || (frame - 64) * 4 >= samples.size()) {
                    CHECK(sample[stride - 2] == 0x69 && sample[stride - 3] == 0x69);
                } else {
                    const size_t index = (frame - 64) * 4 + ch;
                    CHECK(sample[stride - 2] == samples[index]);
                    CHECK(sample[stride - 3] == (index + 2 < samples.size() ? samples[index + 2] : 0x69));
                    decoded.push_back(sample[stride - 2]);
                }
            }
            if (frame >= 64 && (frame - 64) * 4 + 2 < samples.size())
                for (size_t ch = 0; ch < 2; ++ch)
                    decoded.push_back(packet.data[(n * 2 + ch) * stride + stride - 3]);
        }
    }
    CHECK(decoded == samples && frame == state.transport_frames);
    CHECK(std::memcmp(capture.data(), state.first_payload, state.first_payload_size) == 0);
    write_file(use_event ? "offline-wasapi-event-24le.bin" : "offline-wasapi-push-24in32.bin", capture);
    std::printf("wasapi mode=%s submitted packet frames:", use_event ? "event" : "push");
    for (const auto &packet : fixture.packets)
        std::printf(" %u", packet.frames);
    std::puts("");
    std::printf("wasapi mode=%s format=24/%u sourceBits=%llu transportFrames=%llu packets=%llu firstQpc=%llu lastQpc=%llu releaseQpc=%llu\n",
        use_event ? "event" : "push", bits, state.source_bits_submitted, state.transport_frames,
        state.submissions, state.first_submit_qpc, state.last_submit_qpc, state.release_qpc);
    stopped(stream);
}

void contract_wasapi()
{
    fixture_device = create_fixture_device;
    const auto original = pattern(381);
    const FixtureFile dsf("wasapi-dsf.dsf", make_dsf(original, 381 * 8));
    const FixtureFile dff("wasapi-dff.dff", make_dff(original));
    drive_dop(dsf, original, true, 24);
    drive_dop(dff, original, false, 32);

    FakeWasapi fixture;
    fake_wasapi = &fixture;
    auto request = request_for(dsf, STILL_DSD_WASAPI_DOP);
    request.endpoint_id = "unmatched-endpoint";
    open_error(request, STILL_DSD_ERROR_DEVICE, "wasapi-endpoint");
    request.endpoint_id = "fixture-exclusive-render";
    fixture.format_result = AUDCLNT_E_UNSUPPORTED_FORMAT;
    open_error(request, STILL_DSD_ERROR_NO_CAPABILITY, "wasapi-format");
    CHECK(!fixture.initializes);
    fixture.format_result = S_OK;
    auto *stream = open_ok(request);
    play(stream, true);
    const uint64_t seek = 500000;
    StillDsdError error{};
    CHECK(still_dsd_win_seek_ns(stream, seek, &error));
    const auto state = state_of(stream);
    CHECK(state.playing && state.position_ns >= seek && state.submissions == 1 && fixture.resets == 2);
    CHECK(fixture.packets.size() == 2);
    const auto &post_seek = fixture.packets.back().data;
    CHECK(post_seek[2] == 0x05 && post_seek[64 * 6 + 2] == 0x05);
    CHECK(post_seek[64 * 6 + 1] == original[178 * 2]);
    CHECK(fixture.packets.front().data != post_seek);
    CHECK(!still_dsd_win_seek_ms(stream, 9000, &error) && !std::strcmp(error.stage, "dsd-seek"));
    CHECK(state_of(stream).playing);
    stopped(stream);

    FakeWasapi starting;
    fake_wasapi = &starting;
    starting.start_result = AUDCLNT_E_DEVICE_INVALIDATED;
    stream = open_ok(request);
    CHECK(!still_dsd_win_set_playing(stream, 1, &error) && !std::strcmp(error.stage, "wasapi-start"));
    StillDsdState ended{};
    CHECK(!still_dsd_win_state(stream, &ended, &error) && ended.released);
    CHECK(starting.stops == 1 && starting.refs == 1);
    still_dsd_win_free(stream);
    ok("exclusive WASAPI COM negotiation, alignment, push and event, pause/seek/release, failures and all submitted bytes");
}

struct FakeAsio final : AsioDriver {
    static constexpr long samples_per_packet = 2048;
    static constexpr size_t bytes_per_packet = samples_per_packet / 8;
    ULONG refs = 1;
    long sample_type = 33;
    long can_dsd = 0x3f4847a0;
    bool wrong_mode = false, wrong_rate = false, stop_failure = false, dispose_failure = false;
    bool init_seen = false;
    DWORD thread = 0;
    long starts = 0, stops = 0, disposes = 0, creates = 0, reads = 0;
    double rate = 0;
    AsioCallbacks callbacks{};
    std::array<std::array<Bytes, 2>, 2> buffer;
    std::vector<long> future_calls;
    std::atomic<bool> hold_output_ready{false}, callback_waiting{false};

    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override { return --refs; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID, void **) override { return E_NOINTERFACE; }
    long init(void *window) override
    {
        thread = GetCurrentThreadId();
        CHECK(IsWindow(static_cast<HWND>(window)));
        init_seen = true;
        return 1;
    }
    void get_driver_name(char *) override {}
    long get_driver_version() override { return 1; }
    void get_error_message(char *) override {}
    long start() override
    {
        CHECK(GetCurrentThreadId() == thread && creates);
        ++starts;
        return 0;
    }
    long stop() override
    {
        CHECK(GetCurrentThreadId() == thread && starts);
        ++stops;
        return stop_failure ? -999 : 0;
    }
    long get_channels(long *input, long *output) override
    {
        *input = 0;
        *output = 2;
        return 0;
    }
    long get_latencies(long *input, long *output) override
    {
        *input = 0;
        *output = samples_per_packet;
        return 0;
    }
    long get_buffer_size(long *minimum, long *maximum, long *preferred, long *granularity) override
    {
        *minimum = *maximum = *preferred = samples_per_packet;
        *granularity = 0;
        return 0;
    }
    long can_sample_rate(double value) override { CHECK(value == 2822400); return 0; }
    long get_sample_rate(double *out) override
    {
        CHECK(rate == 2822400);
        ++reads;
        *out = wrong_rate ? 352800 : rate;
        return 0;
    }
    long set_sample_rate(double value) override { CHECK(value == 2822400); rate = value; return 0; }
    long get_clock_sources(AsioClock *, long *) override { return -1000; }
    long set_clock_source(long) override { return -1000; }
    long get_sample_position(AsioPosition *, AsioPosition *) override { return -1000; }
    long get_channel_info(AsioChannel *channel) override
    {
        CHECK(channel->channel == 0 || channel->channel == 1);
        CHECK(!channel->input);
        channel->sample_type = sample_type;
        return 0;
    }
    long create_buffers(AsioBuffer *info, long channels, long samples, AsioCallbacks *cb) override
    {
        CHECK(channels == 2 && samples == 2048 && rate == 2822400);
        CHECK(future_calls.size() == 3);
        CHECK(cb->message(1, 2, nullptr, nullptr) == 1 && cb->message(2, 0, nullptr, nullptr) == 2);
        callbacks = *cb;
        for (size_t ch = 0; ch < 2; ++ch) {
            CHECK(!info[ch].input && info[ch].channel == static_cast<long>(ch));
            for (size_t slot = 0; slot < 2; ++slot) {
                buffer[ch][slot].assign(bytes_per_packet + 2, 0xA5);
                info[ch].memory[slot] = buffer[ch][slot].data() + 1;
            }
        }
        ++creates;
        return 0;
    }
    long dispose_buffers() override
    {
        CHECK(GetCurrentThreadId() == thread && creates);
        ++disposes;
        return dispose_failure ? -999 : 0;
    }
    long control_panel() override { CHECK(false); return -1000; }
    long future(long code, void *params) override
    {
        future_calls.push_back(code);
        auto *data = static_cast<uint8_t *>(params);
        long mode = 0;
        std::memcpy(&mode, data, 4);
        for (size_t byte = 4; byte < 512; ++byte)
            CHECK(data[byte] == 0);
        if (code == 0x23112004) {
            CHECK(mode == 1 && future_calls.size() == 1);
            return can_dsd;
        }
        if (code == 0x23111961) {
            CHECK(mode == 1 && future_calls.size() == 2);
            return 0x3f4847a0;
        }
        CHECK(code == 0x23111983 && mode == -1);
        mode = wrong_mode ? 0 : 1;
        std::memcpy(data, &mode, 4);
        return 0x3f4847a0;
    }
    long output_ready() override
    {
        if (hold_output_ready.load()) {
            callback_waiting.store(true);
            while (hold_output_ready.load())
                Sleep(1);
        }
        return 0;
    }
    Bytes channel(size_t ch, size_t slot) const
    {
        const auto &data = buffer[ch][slot];
        CHECK(data.front() == 0xA5 && data.back() == 0xA5);
        return Bytes(data.begin() + 1, data.end() - 1);
    }
    void buffer_switch(size_t slot)
    {
        if (slot)
            CHECK(callbacks.time_switch(nullptr, 1, 0) == nullptr);
        else
            callbacks.buffer_switch(0, 0);
    }
};

FakeAsio *fake_asio = nullptr;

bool create_fixture_asio(const StillDsdRequest &request, AsioDriver **out, StillDsdError &)
{
    CHECK(fake_asio && std::strcmp(request.endpoint_id, "Fixture Hardware ASIO") == 0);
    fake_asio->AddRef();
    *out = fake_asio;
    return true;
}

void drive_asio(const FixtureFile &source, const Bytes &samples, long sample_type)
{
    FakeAsio fixture;
    fixture.sample_type = sample_type;
    fake_asio = &fixture;
    auto *stream = open_ok(request_for(source, STILL_DSD_ASIO_NATIVE));
    CHECK(fixture.init_seen && fixture.thread != GetCurrentThreadId() && fixture.reads == 2);
    const auto opened = state_of(stream);
    CHECK(!opened.playing && !opened.released && !opened.eos && !opened.submissions);
    CHECK(opened.endpoint_rate == 2822400 && opened.callback_buffer_frames == 2048);
    CHECK(opened.container_bits == 8 && opened.valid_bits == 1 && opened.asio_sample_type == static_cast<uint32_t>(sample_type));
    const uint8_t silence = sample_type == 32 ? 0x96 : 0x69;
    CHECK(fixture.channel(1, 1) == Bytes(256, silence));
    play(stream, true);
    Bytes capture[2], reconstructed;
    const auto consume = [&](size_t slot, size_t start, size_t count) {
        fixture.buffer_switch(slot);
        for (size_t ch = 0; ch < 2; ++ch) {
            const auto bytes = fixture.channel(ch, slot);
            for (size_t n = 0; n < count; ++n) {
                uint8_t expected = samples[(start + n) * 2 + ch];
                if (sample_type == 32)
                    expected = mirror(expected);
                CHECK(bytes[n] == expected);
            }
            for (size_t n = count; n < 256; ++n)
                CHECK(bytes[n] == silence);
            capture[ch].insert(capture[ch].end(), bytes.begin(), bytes.end());
        }
        for (size_t n = 0; n < count; ++n)
            for (size_t ch = 0; ch < 2; ++ch) {
                const uint8_t actual = capture[ch][capture[ch].size() - 256 + n];
                reconstructed.push_back(sample_type == 32 ? mirror(actual) : actual);
            }
    };
    consume(0, 0, 256);
    play(stream, false);
    fixture.buffer_switch(1);
    CHECK(fixture.channel(0, 1) == Bytes(256, silence));
    CHECK(state_of(stream).source_bits_submitted == 2048);
    play(stream, true);
    size_t cursor = 256, slot = 0;
    for (; cursor < samples.size() / 2; slot ^= 1) {
        const size_t count = (std::min)(size_t{256}, samples.size() / 2 - cursor);
        consume(slot, cursor, count);
        cursor += count;
        CHECK(state_of(stream).source_bits_submitted == cursor * 8);
    }
    for (unsigned n = 0; n < 3; ++n, slot ^= 1)
        consume(slot, cursor, 0);
    const auto ended = wait_state(stream, [](const StillDsdState &state) { return state.eos != 0; });
    CHECK(ended.released && !ended.playing && ended.position_ns == ended.source.duration_ns);
    CHECK(ended.source_bits_submitted == cursor * 8 && ended.release_qpc >= ended.last_submit_qpc);
    CHECK(fixture.starts == 1 && fixture.stops == 1 && fixture.disposes == 1 && fixture.refs == 1);
    const auto after = fixture.buffer;
    fixture.callbacks.buffer_switch(0, 0);
    CHECK(fixture.buffer == after);
    CHECK(reconstructed == samples);
    write_file(sample_type == 32 ? "offline-asio-lsb-left.bin" : "offline-asio-msb-left.bin", capture[0]);
    write_file(sample_type == 32 ? "offline-asio-lsb-right.bin" : "offline-asio-msb-right.bin", capture[1]);
    std::printf("asio ABI=%ld sampleRate=%u callbackSamples=%u sourceBits=%llu callbacks=%llu firstQpc=%llu lastQpc=%llu releaseQpc=%llu\n",
        sample_type, ended.endpoint_rate, ended.callback_buffer_frames, ended.source_bits_submitted, ended.submissions,
        ended.first_submit_qpc, ended.last_submit_qpc, ended.release_qpc);
    stopped(stream);
}

void contract_asio()
{
    const auto lsb = pattern(4231);
    const auto msb = pattern(66973);
    const FixtureFile dsf("asio-dsf.dsf", make_dsf(lsb, lsb.size() * 4));
    const FixtureFile dff("asio-dff.dff", make_dff(msb));
    auto request = request_for(dsf, STILL_DSD_ASIO_NATIVE);
    request.endpoint_id = "Still Contract Unregistered Hardware 46616617";
    open_error(request, STILL_DSD_ERROR_NO_DRIVER, "asio-registry");  // read-only x64 registry, no activation
    request.endpoint_id = "DSDTranscoder";
    open_error(request, STILL_DSD_ERROR_NOT_AUTHORIZED, "asio-wrapper");
    request.endpoint_id = "Fixture Hardware ASIO";
    fixture_asio = create_fixture_asio;

    FakeAsio unsupported;
    fake_asio = &unsupported;
    unsupported.can_dsd = -1000;
    open_error(request, STILL_DSD_ERROR_NO_CAPABILITY, "asio-can-dsd");
    CHECK(unsupported.disposes == 0 && unsupported.refs == 1);
    FakeAsio wrong_mode;
    fake_asio = &wrong_mode;
    wrong_mode.wrong_mode = true;
    open_error(request, STILL_DSD_ERROR_NO_CAPABILITY, "asio-get-dsd");
    FakeAsio wrong_rate;
    fake_asio = &wrong_rate;
    wrong_rate.wrong_rate = true;
    open_error(request, STILL_DSD_ERROR_NO_CAPABILITY, "asio-get-rate");
    FakeAsio pcm_types;
    fake_asio = &pcm_types;
    pcm_types.sample_type = 18;
    open_error(request, STILL_DSD_ERROR_NO_CAPABILITY, "asio-channel-type");
    FakeAsio eight_bit_words;
    fake_asio = &eight_bit_words;
    eight_bit_words.sample_type = 40;
    open_error(request, STILL_DSD_ERROR_NO_CAPABILITY, "asio-channel-type");

    drive_asio(dsf, lsb, 32);
    drive_asio(dff, msb, 33);

    FakeAsio seek;
    fake_asio = &seek;
    auto *stream = open_ok(request);
    play(stream, true);
    seek.buffer_switch(0);
    CHECK(state_of(stream).source_bits_submitted == 2048);
    StillDsdError error{};
    CHECK(still_dsd_win_seek_ms(stream, 1, &error));
    CHECK(state_of(stream).playing && !state_of(stream).source_bits_submitted && seek.stops == 1 && seek.starts == 2);
    seek.buffer_switch(1);
    CHECK(seek.channel(0, 1).front() == lsb[353 * 2]);
    stopped(stream);
    const auto stale = seek.callbacks;

    FakeAsio concurrent;
    fake_asio = &concurrent;
    stream = open_ok(request);
    play(stream, true);
    stale.buffer_switch(0, 0);
    CHECK(!state_of(stream).submissions);
    concurrent.hold_output_ready.store(true);
    std::thread callback([&concurrent] { concurrent.buffer_switch(0); });
    for (unsigned tries = 0; tries < 1000 && !concurrent.callback_waiting.load(); ++tries)
        Sleep(1);
    CHECK(concurrent.callback_waiting.load());
    std::atomic<bool> returned{false};
    std::thread release([stream, &returned] {
        StillDsdError stop_error{};
        CHECK(still_dsd_win_stop(stream, &stop_error));
        returned.store(true);
    });
    Sleep(10);
    CHECK(!returned.load());
    concurrent.hold_output_ready.store(false);
    callback.join();
    release.join();
    stopped(stream);
    CHECK(concurrent.disposes == 1 && concurrent.refs == 1);
    ok("ASIO absence versus capability, DSD mode/rate/type readback, packed LSB/MSB, seek, pause and quiescent release");
}

void contract_failed_release()
{
    const FixtureFile file("asio-release-fault.dff", make_dff(pattern(1811)));
    auto request = request_for(file, STILL_DSD_ASIO_NATIVE);
    // Driver storage survives until process exit, just like the poisoned owner.
    auto *fixture = new FakeAsio;
    fake_asio = fixture;
    auto *stream = open_ok(request);
    play(stream, true);
    fixture->buffer_switch(0);
    fixture->stop_failure = true;
    StillDsdError error{};
    CHECK(!still_dsd_win_stop(stream, &error) && error.code == STILL_DSD_ERROR_RELEASE);
    CHECK(!std::strcmp(error.stage, "asio-stop"));
    StillDsdState state{};
    CHECK(!still_dsd_win_state(stream, &state, &error) && !state.released);
    still_dsd_win_free(stream);
    CHECK(!fixture->disposes && fixture->refs == 2);
    fixture->buffer_switch(1);
    CHECK(fixture->channel(0, 1) == Bytes(256, 0x69));
    open_error(request, STILL_DSD_ERROR_RELEASE, "dsd-owned");
    ok("failed ASIO Stop preserves callback silence, lifetime and endpoint ownership until helper retirement");
}

Bytes pcm_frames(unsigned count, unsigned first = 0)
{
    Bytes output;
    for (unsigned n = first; n < count + first; ++n) {
        for (unsigned ch = 0; ch < 2; ++ch) {
            output.push_back(static_cast<uint8_t>(n * (ch + 3)));
            output.push_back(static_cast<uint8_t>(n * 31 + ch * 91));
            output.push_back(n % 13 == 0 ? 0x05 : 0x02);
        }
    }
    return output;
}

Bytes marked_frames(unsigned count, unsigned first = 0, bool mixed = false, bool paired = false)
{
    Bytes output;
    for (unsigned n = first; n < count + first; ++n) {
        for (unsigned ch = 0; ch < 2; ++ch) {
            const unsigned phase = (n & 1) ^ (mixed ? ch : 0);
            uint8_t marker = paired ? 0x06 : 0x05;
            if (phase)
                marker ^= 0xFF;
            output.insert(output.end(), {0x69, 0x69, marker});
        }
    }
    return output;
}

Bytes padded(const Bytes &packed, bool left, bool be = false)
{
    CHECK(packed.size() % 3 == 0);
    Bytes output;
    for (size_t index = 0; index < packed.size(); index += 3) {
        const uint8_t low = packed[index], high = packed[index + 1], marker = packed[index + 2];
        const uint8_t sign = marker & 0x80 ? 0xFF : 0;
        if (left) {
            if (be)
                output.insert(output.end(), {marker, high, low, 0});
            else
                output.insert(output.end(), {0, low, high, marker});
        } else {
            if (be)
                output.insert(output.end(), {sign, marker, high, low});
            else
                output.insert(output.end(), {low, high, marker, sign});
        }
    }
    return output;
}

class GuardPads {
public:
    GstElement *pipeline = gst_pipeline_new(nullptr);
    GstElement *guard = still_dop_guard_new();
    GstPad *source = gst_pad_new(nullptr, GST_PAD_SRC);
    GstPad *sink = gst_pad_new(nullptr, GST_PAD_SINK);
    Bytes captured;
    guint64 last_pts = GST_CLOCK_TIME_NONE;

    explicit GuardPads(const char *format = "S24LE", int rate = 176400)
    {
        CHECK(gst_bin_add(GST_BIN(pipeline), guard));
        gst_pad_set_element_private(sink, this);
        gst_pad_set_chain_function(sink, receive);
        gst_pad_set_event_function(sink, event);
        gst_pad_set_active(source, TRUE);
        gst_pad_set_active(sink, TRUE);
        auto *in = gst_element_get_static_pad(guard, "sink");
        auto *out = gst_element_get_static_pad(guard, "src");
        CHECK(gst_pad_link(source, in) == GST_PAD_LINK_OK && gst_pad_link(out, sink) == GST_PAD_LINK_OK);
        gst_object_unref(in);
        gst_object_unref(out);
        CHECK(gst_element_set_state(pipeline, GST_STATE_PLAYING) != GST_STATE_CHANGE_FAILURE);
        CHECK(gst_pad_push_event(source, gst_event_new_stream_start("isolated-dop-contract")));
        GstCaps *caps = gst_caps_new_simple("audio/x-raw", "format", G_TYPE_STRING, format,
            "layout", G_TYPE_STRING, "interleaved", "channels", G_TYPE_INT, 2, "rate", G_TYPE_INT, rate, nullptr);
        CHECK(gst_pad_push_event(source, gst_event_new_caps(caps)));
        gst_caps_unref(caps);
        segment(0);
    }

    ~GuardPads()
    {
        gst_element_set_state(pipeline, GST_STATE_NULL);
        gst_pad_set_active(source, FALSE);
        gst_pad_set_active(sink, FALSE);
        gst_object_unref(source);
        gst_object_unref(sink);
        gst_object_unref(pipeline);
    }

    void segment(guint64 start)
    {
        GstSegment segment{};
        gst_segment_init(&segment, GST_FORMAT_TIME);
        segment.start = start;
        segment.position = start;
        CHECK(gst_pad_push_event(source, gst_event_new_segment(&segment)));
    }

    GstFlowReturn push(const Bytes &data, guint64 pts = 0)
    {
        GstBuffer *buffer = gst_buffer_new_allocate(nullptr, data.size(), nullptr);
        CHECK(gst_buffer_fill(buffer, 0, data.data(), data.size()) == data.size());
        GST_BUFFER_PTS(buffer) = pts;
        return gst_pad_push(source, buffer);
    }

    void check_error(int code)
    {
        GstBus *bus = gst_element_get_bus(pipeline);
        GstMessage *message = gst_bus_timed_pop_filtered(bus, 0, GST_MESSAGE_ERROR);
        CHECK(message);
        GError *error = nullptr;
        gst_message_parse_error(message, &error, nullptr);
        CHECK(error->domain == STILL_DOP_GUARD_ERROR && error->code == code);
        g_error_free(error);
        gst_message_unref(message);
        gst_object_unref(bus);
    }

private:
    static GstFlowReturn receive(GstPad *pad, GstObject *, GstBuffer *buffer)
    {
        auto *object = static_cast<GuardPads *>(gst_pad_get_element_private(pad));
        GstMapInfo map{};
        CHECK(gst_buffer_map(buffer, &map, GST_MAP_READ));
        object->captured.insert(object->captured.end(), map.data, map.data + map.size);
        object->last_pts = GST_BUFFER_PTS(buffer);
        gst_buffer_unmap(buffer, &map);
        gst_buffer_unref(buffer);
        return GST_FLOW_OK;
    }

    static gboolean event(GstPad *, GstObject *, GstEvent *event)
    {
        gst_event_unref(event);
        return TRUE;
    }
};

void contract_guard_pads()
{
    {
        GuardPads guard;
        auto pcm = pcm_frames(64);
        for (size_t index = 2; index < pcm.size(); index += 3)
            pcm[index] = 0x05; // Exact marker values and long runs of DC are valid PCM.
        Bytes expected;
        for (unsigned n = 0; n < 4; ++n) {
            CHECK(guard.push(pcm, n * 5000) == GST_FLOW_OK);
            expected.insert(expected.end(), pcm.begin(), pcm.end());
        }
        CHECK(guard.captured.size() == pcm.size() * 3);
        CHECK(gst_pad_push_event(guard.source, gst_event_new_eos()));
        CHECK(guard.captured == expected && guard.last_pts == 15000);
    }
    {
        GuardPads guard;
        CHECK(guard.push(marked_frames(2)) == GST_FLOW_OK && guard.captured.empty());
        CHECK(guard.push(marked_frames(12, 2)) == GST_FLOW_ERROR && guard.captured.empty());
        guard.check_error(STILL_DOP_GUARD_ENCODED);
    }
    {
        GuardPads guard;
        const auto pcm = pcm_frames(64);
        CHECK(guard.push(pcm) == GST_FLOW_OK);
        CHECK(guard.push(marked_frames(3, 0, true)) == GST_FLOW_OK && guard.captured == pcm);
        CHECK(guard.push(marked_frames(16, 3, true)) == GST_FLOW_ERROR && guard.captured == pcm);
        guard.check_error(STILL_DOP_GUARD_MALFORMED);
    }
    {
        GuardPads guard("S24_32LE", 44100);
        auto raw = padded(marked_frames(4, 0, false, true), false);
        CHECK(guard.push(raw) == GST_FLOW_OK && guard.captured.empty());
        CHECK(!gst_pad_push_event(guard.source, gst_event_new_eos()));
        guard.check_error(STILL_DOP_GUARD_MALFORMED);
    }
    {
        GuardPads guard("S32LE", 352800);
        CHECK(guard.push(padded(marked_frames(3), true)) == GST_FLOW_OK && guard.captured.empty());
        CHECK(gst_pad_push_event(guard.source, gst_event_new_flush_start()));
        CHECK(gst_pad_push_event(guard.source, gst_event_new_flush_stop(TRUE)));
        guard.segment(100000000);
        auto pcm = padded(pcm_frames(64, 1), true);
        CHECK(guard.push(pcm, 100000000) == GST_FLOW_OK && guard.captured == pcm);
        CHECK(guard.push(padded(marked_frames(12), true), 100000500) == GST_FLOW_ERROR);
        CHECK(guard.captured == pcm);
        guard.check_error(STILL_DOP_GUARD_ENCODED);
    }
    {
        GuardPads guard("S32BE", 352800);
        CHECK(guard.push(padded(marked_frames(12), false, true)) == GST_FLOW_ERROR && guard.captured.empty());
        guard.check_error(STILL_DOP_GUARD_ENCODED);
    }
    ok("PCM guard holdback, exact clean PCM, split/short/mixed/paired markers, flush seek and big-endian/right-aligned carriers");
}

Bytes make_wav(const Bytes &samples, bool aligned = false)
{
    Bytes output;
    text(output, "RIFF");
    integer(output, (aligned ? 60 : 36) + samples.size(), 4, true);
    text(output, "WAVEfmt ");
    integer(output, aligned ? 40 : 16, 4, true);
    integer(output, aligned ? 0xFFFE : 1, 2, true);
    integer(output, 2, 2, true);
    integer(output, 176400, 4, true);
    integer(output, 176400 * (aligned ? 8 : 6), 4, true);
    integer(output, aligned ? 8 : 6, 2, true);
    integer(output, aligned ? 32 : 24, 2, true);
    if (aligned) {
        integer(output, 22, 2, true);
        integer(output, 24, 2, true);
        integer(output, 3, 4, true);
        const Bytes guid{1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71};
        output.insert(output.end(), guid.begin(), guid.end());
    }
    text(output, "data");
    integer(output, samples.size(), 4, true);
    output.insert(output.end(), samples.begin(), samples.end());
    return output;
}

GstMessage *terminal(GstElement *pipeline)
{
    GstBus *bus = gst_element_get_bus(pipeline);
    auto *message = gst_bus_timed_pop_filtered(bus, 5 * GST_SECOND,
        static_cast<GstMessageType>(GST_MESSAGE_ERROR | GST_MESSAGE_EOS));
    gst_object_unref(bus);
    CHECK(message);
    return message;
}

void encode_flac(const char *wav, const char *flac)
{
    std::string description = std::string("filesrc location=") + wav + " ! wavparse ! flacenc ! filesink location=" + flac;
    GError *parse_error = nullptr;
    GstElement *pipeline = gst_parse_launch(description.c_str(), &parse_error);
    CHECK(!parse_error && pipeline);
    CHECK(gst_element_set_state(pipeline, GST_STATE_PLAYING) != GST_STATE_CHANGE_FAILURE);
    GstMessage *message = terminal(pipeline);
    if (GST_MESSAGE_TYPE(message) == GST_MESSAGE_ERROR) {
        GError *error = nullptr;
        gst_message_parse_error(message, &error, nullptr);
        std::fprintf(stderr, "FLAC fixture generation: %s\n", error->message);
        g_error_free(error);
    }
    CHECK(GST_MESSAGE_TYPE(message) == GST_MESSAGE_EOS);
    gst_message_unref(message);
    gst_element_set_state(pipeline, GST_STATE_NULL);
    gst_object_unref(pipeline);
}

void decoded_pad(GstElement *, GstPad *pad, gpointer info)
{
    GstElement *guard = GST_ELEMENT(info);
    GstPad *sink = gst_element_get_static_pad(guard, "sink");
    CHECK(gst_pad_link(pad, sink) == GST_PAD_LINK_OK);
    gst_object_unref(sink);
}

void guard_decoded_file(const std::string &path, bool reject, unsigned pcm_frames_expected = 0)
{
    GstElement *pipeline = gst_pipeline_new(nullptr);
    GstElement *decode = gst_element_factory_make("uridecodebin", nullptr);
    GstElement *guard = still_dop_guard_new();
    GstElement *sink = gst_element_factory_make("appsink", nullptr);
    CHECK(decode && sink && guard);
    gchar *uri = gst_filename_to_uri(path.c_str(), nullptr);
    CHECK(uri);
    g_object_set(decode, "uri", uri, nullptr);
    g_free(uri);
    g_object_set(sink, "sync", FALSE, "wait-on-eos", FALSE, nullptr);
    gst_bin_add_many(GST_BIN(pipeline), decode, guard, sink, nullptr);
    CHECK(gst_element_link(guard, sink));
    g_signal_connect(decode, "pad-added", G_CALLBACK(decoded_pad), guard);
    CHECK(gst_element_set_state(pipeline, GST_STATE_PLAYING) != GST_STATE_CHANGE_FAILURE);
    GstMessage *message = terminal(pipeline);
    if (reject) {
        CHECK(GST_MESSAGE_TYPE(message) == GST_MESSAGE_ERROR);
        GError *error = nullptr;
        gst_message_parse_error(message, &error, nullptr);
        if (error->domain != STILL_DOP_GUARD_ERROR)
            std::fprintf(stderr, "unexpected decoder error from %s: %s\n", path.c_str(), error->message);
        CHECK(error->domain == STILL_DOP_GUARD_ERROR && error->code == STILL_DOP_GUARD_ENCODED);
        CHECK(!gst_app_sink_try_pull_sample(GST_APP_SINK(sink), 0));
        g_error_free(error);
    } else {
        if (GST_MESSAGE_TYPE(message) == GST_MESSAGE_ERROR) {
            GError *error = nullptr;
            gst_message_parse_error(message, &error, nullptr);
            std::fprintf(stderr, "normal PCM decoder error: %s\n", error->message);
            g_error_free(error);
        }
        CHECK(GST_MESSAGE_TYPE(message) == GST_MESSAGE_EOS);
        size_t count = 0;
        for (GstSample *sample; (sample = gst_app_sink_try_pull_sample(GST_APP_SINK(sink), 0)) != nullptr;) {
            GstAudioInfo actual{};
            CHECK(gst_audio_info_from_caps(&actual, gst_sample_get_caps(sample)));
            count += gst_buffer_get_size(gst_sample_get_buffer(sample)) / static_cast<size_t>(actual.bpf);
            gst_sample_unref(sample);
        }
        CHECK(count == pcm_frames_expected);
    }
    gst_message_unref(message);
    gst_element_set_state(pipeline, GST_STATE_NULL);
    gst_object_unref(pipeline);
}

Bytes read_fixture_file(const std::filesystem::path &path)
{
    std::ifstream input(path, std::ios::binary);
    CHECK(input.good());
    const auto size = std::filesystem::file_size(path);
    Bytes data(static_cast<size_t>(size));
    CHECK(input.read(reinterpret_cast<char *>(data.data()), static_cast<std::streamsize>(data.size())));
    return data;
}

std::filesystem::path environment_path(const wchar_t *variable)
{
    const DWORD size = GetEnvironmentVariableW(variable, nullptr, 0);
    CHECK(size > 1);
    std::wstring result(size, L'\0');
    const DWORD copied = GetEnvironmentVariableW(variable, result.data(), size);
    CHECK(copied + 1 == size);
    result.pop_back();
    return result;
}

void contract_decoders()
{
    const FixtureFile dop_wav("encoded-dop.wav", make_wav(marked_frames(500)));
    const FixtureFile dop_aligned_wav("encoded-dop-24in32.wav", make_wav(padded(marked_frames(700), true), true));
    const FixtureFile pcm_wav("ordinary-pcm.wav", make_wav(pcm_frames(530)));
    guard_decoded_file(dop_wav.utf8, true);
    guard_decoded_file(dop_aligned_wav.utf8, true);
    guard_decoded_file(pcm_wav.utf8, false, 530);
    encode_flac("encoded-dop.wav", "encoded-temp.flac");
    encode_flac("ordinary-pcm.wav", "ordinary-temp.flac");
    const FixtureFile dop_flac("encoded-dop.flac", read_fixture_file("encoded-temp.flac"));
    const FixtureFile disguised("encoded-flac.wav", read_fixture_file("encoded-temp.flac"));
    const FixtureFile pcm_flac("ordinary-pcm.flac", read_fixture_file("ordinary-temp.flac"));
    guard_decoded_file(dop_flac.utf8, true);
    guard_decoded_file(disguised.utf8, true);
    guard_decoded_file(pcm_flac.utf8, false, 530);
    std::array<wchar_t, 32768> module{};
    const DWORD module_size = GetModuleFileNameW(GetModuleHandleW(L"gstreamer-1.0-0.dll"), module.data(),
        static_cast<DWORD>(module.size()));
    CHECK(module_size && module_size < module.size());
    const auto runtime = environment_path(L"STILL_DSD_CONTRACT_RUNTIME");
    const std::filesystem::path dll = module.data();
    CHECK(std::filesystem::equivalent(dll, runtime / "bin/gstreamer-1.0-0.dll"));
    guint major = 0, minor = 0, micro = 0, release = 0;
    gst_version(&major, &minor, &micro, &release);
    CHECK(major == 1 && minor == 28 && micro == 9);
    std::printf("GStreamer %u.%u.%u from %s\n", major, minor, micro, dll.u8string().c_str());
    ok("real WAV and FLAC decoding before the common guard, renamed FLAC, and ordinary WAV/FLAC PCM");
}

void contract_approved_corpus()
{
    const auto root = environment_path(L"STILL_DSD_CONTRACT_CORPUS");
    for (const char *name : {"silence.dsf", "silence.dff"}) {
        const std::string path = (root / name).u8string();
        Source source;
        StillDsdError error{};
        CHECK(source.inspect(path.c_str(), nullptr, error) == STILL_DSD_PROBE_DSD);
        CHECK(source.info.channels == 2 && source.info.bit_rate == rate64 &&
            source.info.samples_per_channel == 3145728 && source.standard_layout);
        CHECK(source.info.lsb_first == (source.info.container == STILL_DSD_DSF));
        Bytes canonical(8192);
        for (uint64_t offset = 0; offset < 393216; offset += canonical.size() / 2) {
            CHECK(source.read_bytes(offset, canonical.size() / 2, source.info.samples_per_channel, canonical.data()));
            for (uint8_t sample : canonical)
                CHECK(sample == 0x69);
        }
    }
    for (const char *name : {"silence-dop-wav.wav", "silence-dop-24in32.wav", "silence-dop-flac.flac"})
        guard_decoded_file((root / name).u8string(), true);
    ok("approved corpus: DSF and DFF match every documented silence byte; existing DoP WAV, 24-in-32 WAV and FLAC reject before PCM");
}

} // namespace

int main(int argc, char **argv)
{
    gst_init(&argc, &argv);
    contract_sources();
    contract_packing();
    contract_guard_pads();
    contract_decoders();
    contract_approved_corpus();
    contract_wasapi();
    contract_asio();
    contract_failed_release();
    ok("all offline DSD contract checks");
    return 0;
}
#endif
