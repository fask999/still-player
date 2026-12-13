#include "still-dsd-win.h"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <audioclient.h>
#include <ksmedia.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <limits>
#include <memory>
#include <new>
#include <string>
#include <vector>

namespace {

using Microsoft::WRL::ComPtr;

constexpr uint64_t second = 1000000000;
constexpr size_t dsf_block = 4096;
constexpr uint8_t quiet_msb = 0x69;
constexpr uint8_t quiet_lsb = 0x96;

bool fail(StillDsdError &error, StillDsdErrorCode code, const char *stage,
          const char *message, int32_t native_code = 0)
{
    error = {};
    error.code = code;
    error.native_code = native_code;
    std::snprintf(error.stage, sizeof(error.stage), "%s", stage);
    std::snprintf(error.message, sizeof(error.message), "%s", message);
    return false;
}

void copy_error(StillDsdError *dest, const StillDsdError &error)
{
    if (dest)
        *dest = error;
}

struct Handle {
    HANDLE value = nullptr;
    ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
    Handle() = default;
    Handle(const Handle &) = delete;
    Handle &operator=(const Handle &) = delete;
};

std::wstring wide(const char *text)
{
    if (!text || !*text)
        return {};
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, nullptr, 0);
    if (!size)
        return {};
    std::wstring result(static_cast<size_t>(size), L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, result.data(), size))
        return {};
    result.pop_back();
    return result;
}

std::wstring absolute_windows_path(const char *path)
{
    std::wstring name = wide(path);
    std::replace(name.begin(), name.end(), L'/', L'\\');
    if (name.size() >= 3 && name[1] == L':' && name[2] == L'\\')
        return L"\\\\?\\" + name;
    if (name.size() >= 5 && name.compare(0, 2, L"\\\\") == 0 &&
        name[2] != L'.' && name[2] != L'?')
        return L"\\\\?\\UNC\\" + name.substr(2);
    return {};
}

bool file_time_ns(LARGE_INTEGER stamp, int64_t &result)
{
    constexpr int64_t epoch = 116444736000000000;
    if (stamp.QuadPart < epoch + INT64_MIN / 100 || stamp.QuadPart > epoch + INT64_MAX / 100)
        return false;
    result = (stamp.QuadPart - epoch) * 100;
    return true;
}

uint64_t number(const uint8_t *data, size_t size, bool little)
{
    uint64_t result = 0;
    for (size_t n = 0; n < size; ++n)
        result = (result << 8) | data[little ? size - 1 - n : n];
    return result;
}

bool tag(const uint8_t *data, const char *expected)
{
    return std::memcmp(data, expected, 4) == 0;
}

bool known_rate(uint32_t rate)
{
    for (uint32_t multiple : {1u, 2u, 4u, 8u})
        if (rate == 2822400 * multiple || rate == 3072000 * multiple)
            return true;
    return false;
}

uint64_t bits_to_ns(uint64_t bits, uint32_t rate)
{
    return bits / rate * second + bits % rate * second / rate;
}

uint64_t ns_to_bits(uint64_t ns, uint32_t rate)
{
    return ns / second * rate + ns % second * rate / second;
}

uint8_t reverse_bits(uint8_t byte)
{
    byte = static_cast<uint8_t>((byte << 4) | (byte >> 4));
    byte = static_cast<uint8_t>(((byte & 0x33) << 2) | ((byte & 0xCC) >> 2));
    return static_cast<uint8_t>(((byte & 0x55) << 1) | ((byte & 0xAA) >> 1));
}

struct Chunk {
    uint64_t payload = 0;
    uint64_t size = 0;
    uint64_t next = 0;
    uint8_t id[4]{};
};

class Source {
public:
    StillDsdInfo info{};
    bool standard_layout = false;

    StillDsdProbe inspect(const char *path, const char *witness, StillDsdError &error);

    // Produces time-interleaved, MSB-first bytes, masking the final partial
    // byte with legal DSD silence. Byte offsets are always per channel.
    bool read_bytes(uint64_t start, size_t count, uint64_t end_bit, uint8_t *out);
    void release() {
        if (file_.value && file_.value != INVALID_HANDLE_VALUE)
            CloseHandle(file_.value);
        file_.value = nullptr;
    }

private:
    Handle file_;
    uint64_t size_ = 0;
    uint64_t payload_ = 0;
    uint64_t cached_block_ = UINT64_MAX;
    std::array<uint8_t, dsf_block * 6> cache_{};

    bool open(const char *path, const char *witness, StillDsdError &error);
    bool read_at(uint64_t offset, uint8_t *data, size_t length);
    bool dff_chunk(uint64_t offset, uint64_t limit, Chunk &chunk);
    bool dsf(const uint8_t *header, StillDsdError &error);
    bool dff(const uint8_t *header, StillDsdError &error);
    bool dff_properties(const Chunk &properties, StillDsdError &error);
};

bool Source::open(const char *path, const char *witness, StillDsdError &error)
{
    const auto filename = absolute_windows_path(path);
    if (filename.empty())
        return fail(error, STILL_DSD_ERROR_SOURCE, "file-path", "Expected an absolute local audio pathname.");
    file_.value = CreateFileW(filename.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_RANDOM_ACCESS, nullptr);
    if (file_.value == INVALID_HANDLE_VALUE)
        return fail(error, STILL_DSD_ERROR_SOURCE, "file-open",
            "Could not pin the local audio file for reading.", static_cast<int32_t>(GetLastError()));
    BY_HANDLE_FILE_INFORMATION stats{};
    FILE_BASIC_INFO times{};
    if (GetFileType(file_.value) != FILE_TYPE_DISK ||
        !GetFileInformationByHandle(file_.value, &stats) ||
        !GetFileInformationByHandleEx(file_.value, FileBasicInfo, &times, sizeof(times)) ||
        (stats.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
        stats.nNumberOfLinks != 1)
        return fail(error, STILL_DSD_ERROR_SOURCE, "file-identity",
            "Expected a pinned regular file with a single name.");
    size_ = (uint64_t{stats.nFileSizeHigh} << 32) | stats.nFileSizeLow;
    const uint64_t inode = (uint64_t{stats.nFileIndexHigh} << 32) | stats.nFileIndexLow;
    int64_t modified = 0, changed = 0;
    if (size_ > INT64_MAX || !inode ||
        !file_time_ns(times.LastWriteTime, modified) || !file_time_ns(times.ChangeTime, changed))
        return fail(error, STILL_DSD_ERROR_SOURCE, "file-identity", "Invalid audio file identity.");
    if (witness) {
        char actual[128]{};
        std::snprintf(actual, sizeof(actual), "%lu:%llu:%llu:%lld:%lld", stats.dwVolumeSerialNumber,
            static_cast<unsigned long long>(inode), static_cast<unsigned long long>(size_),
            static_cast<long long>(modified), static_cast<long long>(changed));
        if (std::strcmp(witness, actual))
            return fail(error, STILL_DSD_ERROR_SOURCE, "file-witness",
                "The local audio file changed before opening.");
    }
    return true;
}

bool Source::read_at(uint64_t offset, uint8_t *data, size_t length)
{
    if (offset > size_ || length > size_ - offset || length > MAXDWORD)
        return false;
    LARGE_INTEGER seek{};
    seek.QuadPart = static_cast<int64_t>(offset);
    DWORD consumed = 0;
    return SetFilePointerEx(file_.value, seek, nullptr, FILE_BEGIN) &&
        ReadFile(file_.value, data, static_cast<DWORD>(length), &consumed, nullptr) && consumed == length;
}

bool Source::dsf(const uint8_t *header, StillDsdError &error)
{
    uint8_t fmt[52]{};
    const uint64_t metadata = number(header + 20, 8, true);
    if (number(header + 4, 8, true) != 28 || number(header + 12, 8, true) != size_ ||
        !read_at(28, fmt, sizeof(fmt)) || !tag(fmt, "fmt ") ||
        number(fmt + 4, 8, true) != 52)
        return fail(error, STILL_DSD_ERROR_SOURCE, "dsf-header", "Invalid DSF header or chunk lengths.");
    if (number(fmt + 12, 4, true) != 1 || number(fmt + 16, 4, true) != 0 ||
        number(fmt + 44, 4, true) != dsf_block || number(fmt + 48, 4, true) != 0)
        return fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dsf-format",
            "Unsupported DSF version, format ID, or channel block size.");

    const uint64_t channel_type = number(fmt + 20, 4, true);
    const std::array<uint32_t, 8> channel_counts{0, 1, 2, 3, 4, 4, 5, 6};
    const uint32_t channels = static_cast<uint32_t>(number(fmt + 24, 4, true));
    const uint64_t packing = number(fmt + 32, 4, true);
    if (channel_type >= channel_counts.size() || channels == 0 ||
        channels != channel_counts[static_cast<size_t>(channel_type)] || (packing != 1 && packing != 8))
        return fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dsf-layout",
            "Unsupported DSF channel layout or bit packing.");

    uint8_t data[12]{};
    payload_ = 92;
    const uint64_t end = metadata ? metadata : size_;
    if (!read_at(80, data, sizeof(data)) || !tag(data, "data") || end > size_ || end < payload_ ||
        number(data + 4, 8, true) != end - 80)
        return fail(error, STILL_DSD_ERROR_SOURCE, "dsf-data", "Invalid DSF data or metadata extent.");
    const uint64_t samples = number(fmt + 36, 8, true);
    const uint64_t bits_per_block = dsf_block * 8;
    const uint64_t blocks = samples / bits_per_block + (samples % bits_per_block != 0);
    if (!samples || blocks * dsf_block * channels != end - payload_)
        return fail(error, STILL_DSD_ERROR_SOURCE, "dsf-data", "DSF data does not match the sample count.");
    if (metadata) {
        uint8_t id3[10]{};
        if (!read_at(metadata, id3, sizeof(id3)) || std::memcmp(id3, "ID3", 3))
            return fail(error, STILL_DSD_ERROR_SOURCE, "dsf-metadata", "Invalid DSF metadata offset.");
    }
    info.container = STILL_DSD_DSF;
    info.channels = channels;
    info.bit_rate = static_cast<uint32_t>(number(fmt + 28, 4, true));
    info.lsb_first = packing == 1;
    info.samples_per_channel = samples;
    standard_layout = channels <= 2;
    return true;
}

bool Source::dff_chunk(uint64_t offset, uint64_t limit, Chunk &chunk)
{
    uint8_t header[12]{};
    if (offset > limit || limit - offset < sizeof(header) ||
        !read_at(offset, header, sizeof(header)))
        return false;
    chunk.payload = offset + sizeof(header);
    chunk.size = number(header + 4, 8, false);
    if (chunk.size > limit - chunk.payload || (chunk.size & 1u) > limit - chunk.payload - chunk.size)
        return false;
    chunk.next = chunk.payload + chunk.size + (chunk.size & 1u);
    std::memcpy(chunk.id, header, sizeof(chunk.id));
    return true;
}

bool Source::dff_properties(const Chunk &properties, StillDsdError &error)
{
    uint8_t bytes[10]{};
    if (properties.size < 4 || !read_at(properties.payload, bytes, 4) || !tag(bytes, "SND "))
        return fail(error, STILL_DSD_ERROR_SOURCE, "dff-prop", "DSDIFF sound properties are missing.");
    const uint64_t limit = properties.payload + properties.size;
    bool compression = false;
    size_t chunk_count = 0;
    for (uint64_t offset = properties.payload + 4; offset < limit;) {
        Chunk item;
        if (++chunk_count > 65536 || !dff_chunk(offset, limit, item))
            return fail(error, STILL_DSD_ERROR_SOURCE, "dff-prop", "Invalid DSDIFF property chunk bounds.");
        offset = item.next;
        if (tag(item.id, "FS  ")) {
            if (info.bit_rate || item.size != 4 || !read_at(item.payload, bytes, 4))
                return fail(error, STILL_DSD_ERROR_SOURCE, "dff-rate", "Invalid or duplicate DSDIFF sample rate.");
            info.bit_rate = static_cast<uint32_t>(number(bytes, 4, false));
            if (!info.bit_rate)
                return fail(error, STILL_DSD_ERROR_SOURCE, "dff-rate", "DSDIFF sample rate is zero.");
        } else if (tag(item.id, "CHNL")) {
            if (info.channels || item.size < 2 || !read_at(item.payload, bytes, 2))
                return fail(error, STILL_DSD_ERROR_SOURCE, "dff-channels", "Invalid or duplicate DSDIFF channel map.");
            info.channels = static_cast<uint32_t>(number(bytes, 2, false));
            if (!info.channels || item.size != 2 + 4 * info.channels)
                return fail(error, STILL_DSD_ERROR_SOURCE, "dff-channels", "Incomplete DSDIFF channel map.");
            if (info.channels <= 2) {
                if (!read_at(item.payload, bytes, static_cast<size_t>(item.size)))
                    return fail(error, STILL_DSD_ERROR_SOURCE, "dff-channels", "DSDIFF channel map could not be read.");
                standard_layout = info.channels == 1 || (tag(bytes + 2, "SLFT") && tag(bytes + 6, "SRGT"));
            }
        } else if (tag(item.id, "CMPR")) {
            if (compression || item.size < 5 || !read_at(item.payload, bytes, 5) ||
                item.size != uint64_t{5} + bytes[4])
                return fail(error, STILL_DSD_ERROR_SOURCE, "dff-compression", "Invalid DSDIFF compression descriptor.");
            if (tag(bytes, "DST "))
                return fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dff-dst", "DST-compressed DSDIFF is unsupported.");
            if (!tag(bytes, "DSD "))
                return fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dff-compression", "Unsupported DSDIFF compression.");
            compression = true;
        }
    }
    return (compression && info.bit_rate && info.channels) ||
        fail(error, STILL_DSD_ERROR_SOURCE, "dff-prop", "Incomplete DSDIFF sound properties.");
}

bool Source::dff(const uint8_t *header, StillDsdError &error)
{
    if (number(header + 4, 8, false) != size_ - 12)
        return fail(error, STILL_DSD_ERROR_SOURCE, "dff-header", "Invalid DSDIFF form length.");
    bool version = false;
    bool properties = false;
    uint64_t audio_bytes = 0;
    size_t chunk_count = 0;
    for (uint64_t offset = 16; offset < size_;) {
        Chunk item;
        if (++chunk_count > 65536 || !dff_chunk(offset, size_, item))
            return fail(error, STILL_DSD_ERROR_SOURCE, "dff-chunk", "Invalid DSDIFF chunk bounds.");
        offset = item.next;
        if (tag(item.id, "FVER")) {
            uint8_t bytes[4]{};
            if (version || item.size != 4 || !read_at(item.payload, bytes, 4))
                return fail(error, STILL_DSD_ERROR_SOURCE, "dff-version", "Invalid DSDIFF version chunk.");
            if (bytes[0] != 1)
                return fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dff-version", "Unsupported DSDIFF format version.");
            version = true;
        } else if (tag(item.id, "PROP")) {
            if (properties)
                return fail(error, STILL_DSD_ERROR_SOURCE, "dff-prop", "Duplicate DSDIFF properties.");
            if (!dff_properties(item, error))
                return false;
            properties = true;
        } else if (tag(item.id, "DST ")) {
            return fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dff-dst", "DST-compressed DSDIFF is unsupported.");
        } else if (tag(item.id, "DSD ")) {
            if (payload_ || !item.size)
                return fail(error, STILL_DSD_ERROR_SOURCE, "dff-data", "Invalid or duplicate DSDIFF data chunk.");
            payload_ = item.payload;
            audio_bytes = item.size;
        }
    }
    if (!version || !properties || !audio_bytes || audio_bytes % info.channels ||
        audio_bytes / info.channels > UINT64_MAX / 8)
        return fail(error, STILL_DSD_ERROR_SOURCE, "dff-data", "Incomplete or non-interleaved DSDIFF data.");
    info.container = STILL_DSD_DFF;
    info.samples_per_channel = audio_bytes / info.channels * 8;
    return true;
}

StillDsdProbe Source::inspect(const char *path, const char *witness, StillDsdError &error)
{
    if (!open(path, witness, error))
        return STILL_DSD_PROBE_ERROR;
    uint8_t header[28]{};
    const size_t count = static_cast<size_t>((std::min)(uint64_t{sizeof(header)}, size_));
    if (!read_at(0, header, count)) {
        fail(error, STILL_DSD_ERROR_SOURCE, "file-header", "Could not read the source file signature.");
        return STILL_DSD_PROBE_ERROR;
    }
    const bool dsf_header = count >= 4 && tag(header, "DSD ");
    const bool dff_header = count >= 16 && tag(header, "FRM8") && tag(header + 12, "DSD ");
    const char *ext = path ? std::strrchr(path, '.') : nullptr;
    const bool dsf_suffix = ext && _stricmp(ext, ".dsf") == 0;
    const bool dff_suffix = ext && _stricmp(ext, ".dff") == 0;
    if ((dsf_suffix && !dsf_header) || (dff_suffix && !dff_header)) {
        fail(error, STILL_DSD_ERROR_SOURCE, "dsd-signature", "The DSF or DFF extension disagrees with the file signature.");
        return STILL_DSD_PROBE_ERROR;
    }
    if (!dsf_header && !dff_header)
        return STILL_DSD_PROBE_PCM;
    if (dsf_header ? !dsf(header, error) : !dff(header, error))
        return STILL_DSD_PROBE_ERROR;
    if (!known_rate(info.bit_rate) || info.samples_per_channel / info.bit_rate >= INT64_MAX / second) {
        fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dsd-rate",
            "Unsupported DSD rate or duration. Expected DSD64 through DSD512.");
        return STILL_DSD_PROBE_ERROR;
    }
    info.duration_ns = bits_to_ns(info.samples_per_channel, info.bit_rate);
    return STILL_DSD_PROBE_DSD;
}

bool Source::read_bytes(uint64_t start, size_t count, uint64_t end_bit, uint8_t *out)
{
    const uint64_t end = (end_bit + 7) / 8;
    if (start > end || count > end - start || end_bit > info.samples_per_channel)
        return false;
    const size_t channels = info.channels;
    if (info.container == STILL_DSD_DFF) {
        if (!read_at(payload_ + start * channels, out, count * channels))
            return false;
    } else {
        size_t copied = 0;
        while (copied < count) {
            const uint64_t block = (start + copied) / dsf_block;
            const size_t local = static_cast<size_t>((start + copied) % dsf_block);
            const size_t stripe = (std::min)(count - copied, dsf_block - local);
            if (cached_block_ != block) {
                if (!read_at(payload_ + block * dsf_block * channels, cache_.data(), dsf_block * channels))
                    return false;
                cached_block_ = block;
            }
            for (size_t byte = 0; byte < stripe; ++byte)
                for (size_t ch = 0; ch < channels; ++ch) {
                    const uint8_t raw = cache_[ch * dsf_block + local + byte];
                    out[(copied + byte) * channels + ch] = info.lsb_first ? reverse_bits(raw) : raw;
                }
            copied += stripe;
        }
    }
    if (count && start + count == end && end_bit % 8) {
        const uint8_t mask = static_cast<uint8_t>(0xFFu << (8 - end_bit % 8));
        for (size_t ch = 0; ch < channels; ++ch) {
            uint8_t &last = out[(count - 1) * channels + ch];
            last = static_cast<uint8_t>((last & mask) | (quiet_msb & ~mask));
        }
    }
    return true;
}

uint64_t qpc()
{
    LARGE_INTEGER now{};
    QueryPerformanceCounter(&now);
    return static_cast<uint64_t>(now.QuadPart);
}

void reset_submission(StillDsdState &state, uint64_t start_bit)
{
    state.position_ns = bits_to_ns(start_bit, state.source.bit_rate);
    state.source_bits_submitted = 0;
    state.transport_frames = 0;
    state.submissions = 0;
    state.first_submit_qpc = 0;
    state.last_submit_qpc = 0;
    state.first_payload_size = 0;
    std::memset(state.first_payload, 0, sizeof(state.first_payload));
    state.eos = 0;
}

void record_submission(StillDsdState &state, uint64_t frames, uint64_t bit_start,
                       uint64_t bit_count, const uint8_t *prefix, size_t prefix_length)
{
    state.last_submit_qpc = qpc();
    if (!state.submissions) {
        state.first_submit_qpc = state.last_submit_qpc;
        state.first_payload_size = static_cast<uint32_t>((std::min)(prefix_length, sizeof(state.first_payload)));
        std::memcpy(state.first_payload, prefix, state.first_payload_size);
    }
    ++state.submissions;
    state.transport_frames += frames;
    if (bit_count) {
        state.source_bits_submitted += bit_count;
        state.position_ns = bits_to_ns(bit_start + bit_count, state.source.bit_rate);
    }
}

void pack_dop(uint8_t *output, size_t frames, size_t channels, size_t stride,
              uint8_t &marker, const uint8_t *source, size_t source_bytes_per_channel,
              size_t lead_frames)
{
    for (size_t frame = 0; frame < frames; ++frame) {
        const size_t byte = frame >= lead_frames ? (frame - lead_frames) * 2 : source_bytes_per_channel;
        for (size_t ch = 0; ch < channels; ++ch) {
            // DoP 1.1 t0 is the high payload bit. Memory is little endian.
            if (stride == 4)
                *output++ = 0;
            *output++ = byte + 1 < source_bytes_per_channel ? source[(byte + 1) * channels + ch] : quiet_msb;
            *output++ = byte < source_bytes_per_channel ? source[byte * channels + ch] : quiet_msb;
            *output++ = marker;
        }
        marker ^= 0xFF;
    }
}

constexpr GUID pcm_subtype{1, 0, 0x0010, {0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71}};

WAVEFORMATEXTENSIBLE carrier_format(uint32_t rate, uint32_t channels, uint32_t bits)
{
    WAVEFORMATEXTENSIBLE format{};
    format.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
    format.Format.nChannels = static_cast<WORD>(channels);
    format.Format.nSamplesPerSec = rate;
    format.Format.wBitsPerSample = static_cast<WORD>(bits);
    format.Format.nBlockAlign = static_cast<WORD>(channels * bits / 8);
    format.Format.nAvgBytesPerSec = rate * format.Format.nBlockAlign;
    format.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
    format.Samples.wValidBitsPerSample = 24;
    format.dwChannelMask = channels == 1 ? SPEAKER_FRONT_CENTER : SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
    format.SubFormat = pcm_subtype;
    return format;
}

#ifdef STILL_DSD_CONTRACT
HRESULT (*fixture_device)(const std::wstring &, IMMDevice **) = nullptr;
#endif

HRESULT exact_render_endpoint(const std::wstring &id, IMMDevice **out)
{
    if (id.empty())
        return E_INVALIDARG;
#ifdef STILL_DSD_CONTRACT
    if (fixture_device)
        return fixture_device(id, out);
#endif
    ComPtr<IMMDeviceEnumerator> enumerator;
    HRESULT result = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(&enumerator));
    if (result != S_OK)
        return result;
    ComPtr<IMMDevice> device;
    result = enumerator->GetDevice(id.c_str(), &device);
    if (result != S_OK)
        return result;
    ComPtr<IMMEndpoint> endpoint;
    EDataFlow flow = eAll;
    DWORD status = 0;
    if (device.As(&endpoint) != S_OK || endpoint->GetDataFlow(&flow) != S_OK ||
        device->GetState(&status) != S_OK || flow != eRender || status != DEVICE_STATE_ACTIVE)
        return AUDCLNT_E_DEVICE_INVALIDATED;
    *out = device.Detach();
    return S_OK;
}

class Wasapi {
public:
    explicit Wasapi(StillDsdState &state) : state_(state) {}
    bool open(const StillDsdRequest &request, StillDsdError &error);
    bool play(bool playing, Source &source, uint64_t end_bit, StillDsdError &error);
    bool reset(uint64_t start_bit, StillDsdError &error);
    bool tick(bool signaled, Source &source, uint64_t end_bit, StillDsdError &error);
    bool close(StillDsdError &error);
    HANDLE event() const { return event_.value; }
    bool running() const { return running_; }

private:
    StillDsdState &state_;
    Handle event_;
    ComPtr<IAudioClient> client_;
    ComPtr<IAudioRenderClient> render_;
    std::vector<uint8_t> raw_;
    uint32_t capacity_ = 0;
    bool running_ = false;
    bool prefilled_ = false;
    uint8_t marker_ = 0x05;
    uint32_t lead_ = 64;
    uint64_t cursor_ = 0;
    uint64_t quiet_tail_ = 0;
    ULONGLONG last_tick_ = 0;

    bool submit(uint32_t frames, Source &source, uint64_t end_bit, StillDsdError &error);
    bool stop(StillDsdError &error);
};

bool Wasapi::open(const StillDsdRequest &request, StillDsdError &error)
{
    const uint32_t carrier_rate = state_.source.bit_rate / 16;
    if ((request.wasapi_mode != STILL_DSD_EVENT && request.wasapi_mode != STILL_DSD_PUSH) ||
        (request.dop_container_bits != 24 && request.dop_container_bits != 32) ||
        request.verified_dop_bit_rate != state_.source.bit_rate)
        return fail(error, STILL_DSD_ERROR_NOT_AUTHORIZED, "dop-authorization",
            "Select a verified DSD rate, exclusive event or push mode, and a 24-bit DoP carrier layout.");
    auto format = carrier_format(carrier_rate, state_.source.channels, request.dop_container_bits);
    ComPtr<IMMDevice> device;
    HRESULT result = exact_render_endpoint(wide(request.endpoint_id), &device);
    if (result != S_OK)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-endpoint",
            "The specified render endpoint is missing, inactive or inaccessible.", result);
    const auto activate = [&] {
        return device->Activate(__uuidof(IAudioClient), CLSCTX_INPROC_SERVER, nullptr,
            reinterpret_cast<void **>(client_.ReleaseAndGetAddressOf()));
    };
    result = activate();
    if (result != S_OK)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-activate", "Could not activate the selected WASAPI client.", result);
    result = client_->IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &format.Format, nullptr);
    if (result != S_OK)
        return fail(error, result == AUDCLNT_E_UNSUPPORTED_FORMAT || result == S_FALSE
            ? STILL_DSD_ERROR_NO_CAPABILITY : STILL_DSD_ERROR_DEVICE, "wasapi-format",
            "The selected endpoint did not accept the exact exclusive DoP carrier format.", result);

    REFERENCE_TIME minimum = 0, normal = 0;
    result = client_->GetDevicePeriod(&normal, &minimum);
    if (result != S_OK || minimum <= 0 || normal <= 0 || minimum > 10000000 || normal > 10000000)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-period", "Could not resolve a valid WASAPI endpoint period.", result);
    const bool event_mode = request.wasapi_mode == STILL_DSD_EVENT;
    const DWORD flags = event_mode ? AUDCLNT_STREAMFLAGS_EVENTCALLBACK : 0;
    REFERENCE_TIME duration = event_mode ? minimum : (std::max)(normal * 2, REFERENCE_TIME{400000});
    const auto initialize = [&] {
        return client_->Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, flags, duration,
            event_mode ? duration : 0, &format.Format, nullptr);
    };
    result = initialize();
    if (result == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED) {
        UINT32 aligned = 0;
        result = client_->GetBufferSize(&aligned);
        if (result != S_OK || !aligned)
            return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-align", "Could not read the aligned endpoint buffer size.", result);
        duration = static_cast<REFERENCE_TIME>((uint64_t{aligned} * 10000000 + carrier_rate / 2) / carrier_rate);
        result = activate();
        if (result == S_OK)
            result = initialize();
    }
    if (result != S_OK)
        return fail(error, result == AUDCLNT_E_UNSUPPORTED_FORMAT ? STILL_DSD_ERROR_NO_CAPABILITY : STILL_DSD_ERROR_DEVICE,
            "wasapi-initialize", "The selected endpoint could not open the requested exclusive DoP mode.", result);
    result = client_->GetBufferSize(&capacity_);
    if (result != S_OK || !capacity_ || capacity_ > carrier_rate)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-buffer", "Invalid WASAPI endpoint buffer size.", result);
    result = client_->GetService(IID_PPV_ARGS(&render_));
    if (result != S_OK)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-render", "Could not get the exclusive render service.", result);
    if (event_mode) {
        event_.value = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!event_.value)
            return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-event", "Could not create the WASAPI notification event.",
                static_cast<int32_t>(GetLastError()));
        result = client_->SetEventHandle(event_.value);
        if (result != S_OK)
            return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-event", "The endpoint rejected the WASAPI notification event.", result);
    } else {
        event_.value = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
        if (!event_.value)
            event_.value = CreateWaitableTimerW(nullptr, FALSE, nullptr);
        if (!event_.value)
            return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-timer", "Could not create the exclusive DoP push timer.",
                static_cast<int32_t>(GetLastError()));
    }
    raw_.resize(static_cast<size_t>(capacity_) * 2 * state_.source.channels);
    state_.wasapi_mode = request.wasapi_mode;
    state_.endpoint_rate = carrier_rate;
    state_.container_bits = request.dop_container_bits;
    state_.valid_bits = 24;
    state_.channel_mask = format.dwChannelMask;
    state_.callback_buffer_frames = capacity_;
    return true;
}

bool Wasapi::submit(uint32_t frames, Source &source, uint64_t end_bit, StillDsdError &error)
{
    const uint32_t lead = (std::min)(lead_, frames);
    const uint64_t remaining = end_bit > cursor_ * 8 ? end_bit - cursor_ * 8 : 0;
    const size_t count = static_cast<size_t>((std::min)((remaining + 7) / 8, uint64_t{frames - lead} * 2));
    if (count && !source.read_bytes(cursor_, count, end_bit, raw_.data()))
        return fail(error, STILL_DSD_ERROR_SOURCE, "dsd-read", "The pinned DSD payload could not be read.");
    BYTE *output = nullptr;
    HRESULT result = render_->GetBuffer(frames, &output);
    if (result != S_OK)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-get-buffer", "Could not acquire the exclusive DoP buffer.", result);
    const uint32_t stride = state_.container_bits / 8;
    pack_dop(output, frames, state_.source.channels, stride, marker_, raw_.data(), count, lead);
    uint8_t prefix[sizeof(state_.first_payload)]{};
    const size_t length = (std::min)(sizeof(prefix), static_cast<size_t>(frames) * stride * state_.source.channels);
    if (!state_.submissions)
        std::memcpy(prefix, output, length);
    result = render_->ReleaseBuffer(frames, 0);
    if (result != S_OK)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-submit", "The endpoint rejected the exclusive DoP submission.", result);
    record_submission(state_, frames, cursor_ * 8, (std::min)(remaining, uint64_t{count} * 8), prefix, length);
    cursor_ += count;
    lead_ -= lead;
    if (!remaining && !lead_)
        quiet_tail_ += frames - lead;
    last_tick_ = GetTickCount64();
    return true;
}

bool Wasapi::play(bool playing, Source &source, uint64_t end_bit, StillDsdError &error)
{
    if (playing == running_)
        return true;
    if (!playing)
        return stop(error);
    if (!prefilled_) {
        if (!submit(capacity_, source, end_bit, error))
            return false;
        prefilled_ = true;
    }
    running_ = true;  // If Start fails, still attempt Stop before releasing ownership.
    const HRESULT result = client_->Start();
    if (result != S_OK)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-start", "The exclusive DoP stream could not start.", result);
    if (state_.wasapi_mode == STILL_DSD_PUSH) {
        LARGE_INTEGER due{};
        due.QuadPart = -20000;
        if (!SetWaitableTimer(event_.value, &due, 2, nullptr, nullptr, FALSE))
            return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-timer", "Could not start the exclusive DoP push timer.",
                static_cast<int32_t>(GetLastError()));
    }
    state_.playing = 1;
    last_tick_ = GetTickCount64();
    return true;
}

bool Wasapi::stop(StillDsdError &error)
{
    if (running_) {
        const HRESULT result = client_->Stop();
        if (result != S_OK && result != S_FALSE)
            return fail(error, STILL_DSD_ERROR_RELEASE, "wasapi-stop", "The exclusive DoP stream did not confirm stop.", result);
    }
    if (state_.wasapi_mode == STILL_DSD_PUSH && event_.value)
        CancelWaitableTimer(event_.value);
    running_ = false;
    state_.playing = 0;
    return true;
}

bool Wasapi::reset(uint64_t start_bit, StillDsdError &error)
{
    if (!stop(error))
        return false;
    const HRESULT result = client_->Reset();
    if (result != S_OK)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-reset", "Could not flush the prior DoP buffer before seek.", result);
    if (state_.wasapi_mode == STILL_DSD_EVENT && event_.value)
        ResetEvent(event_.value);
    prefilled_ = false;
    marker_ = 0x05;
    lead_ = 64;
    quiet_tail_ = 0;
    cursor_ = start_bit / 8;
    reset_submission(state_, start_bit);
    return true;
}

bool Wasapi::tick(bool signaled, Source &source, uint64_t end_bit, StillDsdError &error)
{
    if (!running_)
        return true;
    uint32_t frames = capacity_;
    if (state_.wasapi_mode == STILL_DSD_EVENT) {
        if (!signaled)
            frames = 0;
    } else {
        UINT32 padding = 0;
        const HRESULT result = client_->GetCurrentPadding(&padding);
        if (result != S_OK || padding > capacity_)
            return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-padding", "Could not get valid exclusive DoP padding.", result);
        frames -= padding;
    }
    if (!frames && GetTickCount64() - last_tick_ > 3000)
        return fail(error, STILL_DSD_ERROR_DEVICE, "wasapi-timeout", "The endpoint stopped accepting DoP buffers.");
    if (frames && !submit(frames, source, end_bit, error))
        return false;
    const uint64_t tail = state_.wasapi_mode == STILL_DSD_EVENT ? uint64_t{capacity_} * 2 : capacity_;
    if (quiet_tail_ >= tail) {
        if (!stop(error))
            return false;
        state_.eos = 1;
    }
    return true;
}

bool Wasapi::close(StillDsdError &error)
{
    const bool stopped = stop(error);
    render_.Reset();
    client_.Reset();
    return stopped;
}

// ABI references, not embedded SDK code:
// Steinberg ASIO 2.3, Appendix F/G and common/asio.h at
// https://github.com/audiosdk/asio/tree/496a0765b8bb9c26f764f22f9a9712a937177db2
// (Steinberg SDK is offered under GPLv3 or its proprietary license).
// Windows activation and layout cross-checked with the installed
// GStreamer 1.28.9 sys/asio sources (Seungha Yang, LGPL-2.0-or-later),
// tarball SHA-256 4a4e0b7bf84f868378c48f143a7ac3a98923b488a5b74f1a35ba46bc3c43f6b1.
#pragma pack(push, 4)
struct AsioPosition { unsigned long hi, lo; };
struct AsioChannel {
    long channel, input, active, group, sample_type;
    char name[32];
};
struct AsioBuffer { long input, channel; void *memory[2]; };
struct AsioIoFormat { long format; uint8_t reserved[508]; };
struct AsioTime;
struct AsioClock;
struct AsioCallbacks {
    void (*buffer_switch)(long, long);
    void (*sample_rate_changed)(double);
    long (*message)(long, long, void *, double *);
    AsioTime *(*time_switch)(AsioTime *, long, long);
};
#pragma pack(pop)

static_assert(sizeof(void *) == 8 && sizeof(long) == 4, "Windows x64 ASIO ABI");
static_assert(sizeof(AsioIoFormat) == 512 && sizeof(AsioChannel) == 52, "ASIO parameter layout");
static_assert(sizeof(AsioBuffer) == 24 && sizeof(AsioCallbacks) == 32, "ASIO callback layout");

struct AsioDriver : IUnknown {
    virtual long init(void *) = 0;
    virtual void get_driver_name(char *) = 0;
    virtual long get_driver_version() = 0;
    virtual void get_error_message(char *) = 0;
    virtual long start() = 0;
    virtual long stop() = 0;
    virtual long get_channels(long *, long *) = 0;
    virtual long get_latencies(long *, long *) = 0;
    virtual long get_buffer_size(long *, long *, long *, long *) = 0;
    virtual long can_sample_rate(double) = 0;
    virtual long get_sample_rate(double *) = 0;
    virtual long set_sample_rate(double) = 0;
    virtual long get_clock_sources(AsioClock *, long *) = 0;
    virtual long set_clock_source(long) = 0;
    virtual long get_sample_position(AsioPosition *, AsioPosition *) = 0;
    virtual long get_channel_info(AsioChannel *) = 0;
    virtual long create_buffers(AsioBuffer *, long, long, AsioCallbacks *) = 0;
    virtual long dispose_buffers() = 0;
    virtual long control_panel() = 0;
    virtual long future(long, void *) = 0;
    virtual long output_ready() = 0;
};

constexpr long asio_ok = 0;
constexpr long asio_success = 0x3f4847a0;
constexpr long asio_set_io = 0x23111961;
constexpr long asio_get_io = 0x23111983;
constexpr long asio_can_io = 0x23112004;
constexpr long asio_dsd = 1;
constexpr long asio_lsb1 = 32, asio_msb1 = 33;
constexpr size_t asio_slots = 8;

#ifdef STILL_DSD_CONTRACT
bool (*fixture_asio)(const StillDsdRequest &, AsioDriver **, StillDsdError &) = nullptr;
#endif

bool open_asio_driver(const StillDsdRequest &request, AsioDriver **out, StillDsdError &error)
{
    std::wstring name = wide(request.endpoint_id);
    std::wstring clsid = wide(request.asio_clsid);
    GUID expected{};
    if (name.empty() || name.find(L'\\') != std::wstring::npos || name.find(L'/') != std::wstring::npos ||
        clsid.size() != 38 || clsid.front() != L'{' || clsid.back() != L'}' ||
        CLSIDFromString(clsid.c_str(), &expected) != S_OK)
        return fail(error, STILL_DSD_ERROR_NO_DRIVER, "asio-selection",
            "Select a matching x64 ASIO hardware registration and CLSID.");
    std::wstring folded = name;
    CharLowerBuffW(folded.data(), static_cast<DWORD>(folded.size()));
    for (const wchar_t *proxy : {L"transcoder", L"asio4all", L"flexasio", L"generic low latency",
                                 L"asio proxy", L"asio bridge"})
        if (folded.find(proxy) != std::wstring::npos)
            return fail(error, STILL_DSD_ERROR_NOT_AUTHORIZED, "asio-wrapper",
                "This ASIO registration is a wrapper, and does not establish a matching hardware route.");
#ifdef STILL_DSD_CONTRACT
    if (fixture_asio)
        return fixture_asio(request, out, error);
#endif
    const std::wstring key = L"SOFTWARE\\ASIO\\" + name;
    wchar_t registered[64]{};
    DWORD size = sizeof(registered);
    LONG status = RegGetValueW(HKEY_LOCAL_MACHINE, key.c_str(), L"CLSID",
        RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, nullptr, registered, &size);
    if (status != ERROR_SUCCESS)
        return fail(error, status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND ?
            STILL_DSD_ERROR_NO_DRIVER : STILL_DSD_ERROR_DEVICE, "asio-registry",
            "Could not read the selected x64 ASIO CLSID in HKLM.", status);
    GUID actual{};
    if (std::wcslen(registered) != 38 || registered[0] != L'{' ||
        CLSIDFromString(registered, &actual) != S_OK || !IsEqualGUID(expected, actual))
        return fail(error, STILL_DSD_ERROR_NO_DRIVER, "asio-clsid",
            "The x64 ASIO registration CLSID disagrees with the verified hardware driver.");
    const std::wstring clsid_key = L"SOFTWARE\\Classes\\CLSID\\" + clsid;
    const std::wstring server_key = clsid_key + L"\\InprocServer32";
    const std::wstring treat_as_key = clsid_key + L"\\TreatAs";
    wchar_t server[4096]{};
    size = sizeof(server);
    status = RegGetValueW(HKEY_LOCAL_MACHINE, server_key.c_str(), nullptr,
        RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_SUBKEY_WOW6464KEY, nullptr, server, &size);
    if (status != ERROR_SUCCESS || !server[0])
        return fail(error, status == ERROR_ACCESS_DENIED ? STILL_DSD_ERROR_DEVICE : STILL_DSD_ERROR_NO_DRIVER,
            "asio-server", "The selected CLSID has no accessible x64 in-process hardware driver.", status);
    HKEY hklm_treat_as = nullptr;
    status = RegOpenKeyExW(HKEY_LOCAL_MACHINE, treat_as_key.c_str(), 0, KEY_QUERY_VALUE | KEY_WOW64_64KEY, &hklm_treat_as);
    if (status == ERROR_SUCCESS)
        RegCloseKey(hklm_treat_as);
    if (status != ERROR_FILE_NOT_FOUND && status != ERROR_PATH_NOT_FOUND)
        return fail(error, STILL_DSD_ERROR_NOT_AUTHORIZED, "asio-treat-as",
            "The selected ASIO hardware driver CLSID has an unverified TreatAs redirection.", status);
    HKEY user_key = nullptr;
    status = RegOpenKeyExW(HKEY_CURRENT_USER, clsid_key.c_str(), 0, KEY_QUERY_VALUE | KEY_WOW64_64KEY, &user_key);
    if (status == ERROR_SUCCESS)
        RegCloseKey(user_key);
    if (status != ERROR_FILE_NOT_FOUND && status != ERROR_PATH_NOT_FOUND)
        return fail(error, STILL_DSD_ERROR_NOT_AUTHORIZED, "asio-user-registration",
            "The selected ASIO hardware driver has an unverified per-user COM override.", status);
    const HRESULT result = CoCreateInstance(actual, nullptr, CLSCTX_INPROC_SERVER, actual, reinterpret_cast<void **>(out));
    if (result != S_OK)
        return fail(error, result == REGDB_E_CLASSNOTREG || result == HRESULT_FROM_WIN32(ERROR_BAD_EXE_FORMAT) ?
            STILL_DSD_ERROR_NO_DRIVER : STILL_DSD_ERROR_DEVICE, "asio-activate",
            "The matching x64 ASIO hardware COM driver could not be activated.", result);
    return true;
}

class Asio;
SRWLOCK callback_gate = SRWLOCK_INIT;
Asio *callback_target = nullptr;
size_t next_callback_slot = 0;
std::atomic<size_t> current_callback_slot{asio_slots};
std::atomic<int> callback_fault{0};
std::atomic<uint32_t> requested_asio_rate{0};

struct CallbackLock {
    CallbackLock() { AcquireSRWLockExclusive(&callback_gate); }
    ~CallbackLock() { ReleaseSRWLockExclusive(&callback_gate); }
};

class Asio {
public:
    explicit Asio(StillDsdState &state, HANDLE wake) : state_(state), wake_(wake) {}
    ~Asio() { if (window_) DestroyWindow(window_); }
    bool open(const StillDsdRequest &request, StillDsdError &error);
    bool play(bool playing, Source &source, uint64_t end_bit, StillDsdError &error);
    bool reset(uint64_t start_bit, uint64_t end_bit, StillDsdError &error);
    bool tick(Source &source, uint64_t end_bit, StillDsdError &error);
    bool close(StillDsdError &error);
    void switch_buffer(long index);

private:
    StillDsdState &state_;
    HANDLE wake_;
    HWND window_ = nullptr;
    ComPtr<AsioDriver> driver_;
    AsioCallbacks callbacks_{};
    AsioBuffer buffers_[2]{};
    std::vector<uint8_t> ring_;
    std::atomic<uint64_t> consumed_{0};
    std::atomic<uint64_t> produced_{0};
    uint64_t start_byte_ = 0;
    uint64_t end_bit_ = 0;
    size_t ring_bytes_ = 0;
    size_t packet_bytes_ = 0;
    size_t channels_ = 0;
    size_t slot_ = asio_slots;
    unsigned quiet_packets_ = 0;
    unsigned drain_packets_ = 2;
    bool prepared_ = false;
    bool running_ = false;
    bool active_ = false;
    bool lsb_ = false;
    bool output_ready_ = false;
    ULONGLONG last_start_tick_ = 0;

    bool verify_mode(StillDsdError &error);
    bool verify_channels(long &sample_type, StillDsdError &error);
    bool fill(Source &source, uint64_t end_bit, StillDsdError &error);
    bool stop(StillDsdError &error);
    void silence_buffers();
    void enable_callbacks();
    void disable_callbacks();
};

template<size_t Slot>
void asio_switch(long index, long)
{
    CallbackLock lock;
    if (callback_target && current_callback_slot.load(std::memory_order_relaxed) == Slot)
        callback_target->switch_buffer(index);
}

template<size_t Slot>
AsioTime *asio_switch_time(AsioTime *, long index, long direct)
{
    asio_switch<Slot>(index, direct);
    return nullptr;
}

template<size_t Slot>
void asio_rate_changed(double rate)
{
    if (current_callback_slot.load() == Slot && rate != requested_asio_rate.load())
        callback_fault.store(1);
}

template<size_t Slot>
long asio_message(long selector, long value, void *, double *)
{
    if (selector == 1)   // kAsioSelectorSupported
        return value == 2 || value == 3 || value == 4 || value == 5 || value == 15;
    if (selector == 2)   // kAsioEngineVersion
        return 2;
    if (selector == 3 || selector == 4 || selector == 5 || selector == 15) {
        if (current_callback_slot.load() == Slot)
            callback_fault.store(static_cast<int>(selector));
        return 1;
    }
    return 0;
}

template<size_t Slot>
constexpr AsioCallbacks callback_set()
{
    return {asio_switch<Slot>, asio_rate_changed<Slot>, asio_message<Slot>, asio_switch_time<Slot>};
}

constexpr AsioCallbacks callback_sets[asio_slots] = {
    callback_set<0>(), callback_set<1>(), callback_set<2>(), callback_set<3>(),
    callback_set<4>(), callback_set<5>(), callback_set<6>(), callback_set<7>()
};

bool Asio::verify_mode(StillDsdError &error)
{
    AsioIoFormat mode{-1, {}};
    const long result = driver_->future(asio_get_io, &mode);
    if (result != asio_success || mode.format != asio_dsd)
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-get-dsd",
            "The selected driver did not read back in native DSD mode.", result);
    double rate = 0;
    const long read = driver_->get_sample_rate(&rate);
    if (read != asio_ok || rate != state_.source.bit_rate)
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-get-rate",
            "The driver readback does not match the DSD bit rate in one-bit samples per second.", read);
    return true;
}

bool Asio::verify_channels(long &sample_type, StillDsdError &error)
{
    sample_type = 0;
    for (size_t ch = 0; ch < channels_; ++ch) {
        AsioChannel channel{};
        channel.channel = static_cast<long>(ch);
        const long result = driver_->get_channel_info(&channel);
        if (result != asio_ok || channel.input || channel.channel != static_cast<long>(ch) ||
            (channel.sample_type != asio_lsb1 && channel.sample_type != asio_msb1) ||
            (ch && sample_type != channel.sample_type))
            return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-channel-type",
                "Output channels must expose matching packed ASIO one-bit DSD sample types (32 or 33).", result);
        sample_type = channel.sample_type;
    }
    return true;
}

bool Asio::open(const StillDsdRequest &request, StillDsdError &error)
{
    if (!open_asio_driver(request, &driver_, error))
        return false;
    window_ = CreateWindowExW(0, L"Static", L"Still ASIO", WS_OVERLAPPED, 0, 0, 0, 0,
        nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!window_)
        return fail(error, STILL_DSD_ERROR_DEVICE, "asio-window", "Could not create the ASIO owner window.",
            static_cast<int32_t>(GetLastError()));
    if (!driver_->init(window_))
        return fail(error, STILL_DSD_ERROR_DEVICE, "asio-init", "The selected ASIO hardware driver did not initialize.");

    AsioIoFormat mode{asio_dsd, {}};
    long result = driver_->future(asio_can_io, &mode);
    if (result != asio_success || mode.format != asio_dsd)
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-can-dsd",
            "The selected ASIO driver does not advertise native DSD using ASIOFuture.", result);
    mode = {asio_dsd, {}};
    result = driver_->future(asio_set_io, &mode);
    if (result != asio_success || mode.format != asio_dsd)
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-set-dsd", "The ASIO driver refused native DSD mode.", result);

    const double rate = state_.source.bit_rate;
    result = driver_->can_sample_rate(rate);
    if (result != asio_ok)
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-can-rate", "The driver refused the native DSD bit rate.", result);
    result = driver_->set_sample_rate(rate);
    if (result != asio_ok)
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-set-rate", "Could not set the native DSD bit rate.", result);
    if (!verify_mode(error))
        return false;
    channels_ = state_.source.channels;
    long inputs = 0, outputs = 0, sample_type = 0;
    result = driver_->get_channels(&inputs, &outputs);
    if (result != asio_ok || outputs < static_cast<long>(channels_))
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-channels", "The native DSD driver lacks enough output channels.", result);
    if (!verify_channels(sample_type, error))
        return false;

    long minimum = 0, maximum = 0, preferred = 0, granularity = 0;
    result = driver_->get_buffer_size(&minimum, &maximum, &preferred, &granularity);
    if (result != asio_ok || minimum <= 0 || minimum > preferred || maximum < preferred ||
        preferred % 8 || preferred > 1048576)
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-buffer-size",
            "Unsupported ASIO DSD buffer size; expected a bounded multiple of eight one-bit samples.", result);
    packet_bytes_ = static_cast<size_t>(preferred) / 8;
    ring_bytes_ = (std::max)(packet_bytes_ * 8, size_t{65536});
    ring_.resize(ring_bytes_ * channels_);
    lsb_ = sample_type == asio_lsb1;
    slot_ = next_callback_slot++ % asio_slots;
    callbacks_ = callback_sets[slot_];
    for (size_t ch = 0; ch < channels_; ++ch)
        buffers_[ch].channel = static_cast<long>(ch);
    result = driver_->create_buffers(buffers_, static_cast<long>(channels_), preferred, &callbacks_);
    if (result != asio_ok)
        return fail(error, STILL_DSD_ERROR_DEVICE, "asio-create-buffers", "The native DSD driver refused its buffers.", result);
    prepared_ = true;
    long prepared_type = 0;
    if (!verify_mode(error) || !verify_channels(prepared_type, error))
        return false;
    if (prepared_type != sample_type)
        return fail(error, STILL_DSD_ERROR_NO_CAPABILITY, "asio-channel-type", "The driver changed its native sample type at prepare.");
    for (size_t ch = 0; ch < channels_; ++ch) {
        if (buffers_[ch].input || buffers_[ch].channel != static_cast<long>(ch))
            return fail(error, STILL_DSD_ERROR_DEVICE, "asio-create-buffers", "The ASIO driver changed the selected output channel map.");
        for (size_t index = 0; index < 2; ++index) {
            if (!buffers_[ch].memory[index])
                return fail(error, STILL_DSD_ERROR_DEVICE, "asio-create-buffers", "The ASIO driver returned a missing DSD buffer.");
            for (size_t position = 0; position < ch * 2 + index; ++position)
                if (buffers_[ch].memory[index] == buffers_[position / 2].memory[position % 2])
                    return fail(error, STILL_DSD_ERROR_DEVICE, "asio-create-buffers", "The ASIO driver returned aliased DSD buffers.");
        }
    }
    long input_latency = 0, latency = 0;
    result = driver_->get_latencies(&input_latency, &latency);
    if (result == asio_ok && latency >= 0 && latency <= static_cast<long>(state_.source.bit_rate * 2))
        drain_packets_ += static_cast<unsigned>((latency + preferred - 1) / preferred);
    silence_buffers();
    output_ready_ = driver_->output_ready() == asio_ok;
    state_.endpoint_rate = state_.source.bit_rate;
    state_.valid_bits = 1;
    state_.container_bits = 8;
    state_.callback_buffer_frames = static_cast<uint32_t>(preferred);
    state_.asio_sample_type = static_cast<uint32_t>(sample_type);
    return true;
}

void Asio::silence_buffers()
{
    for (size_t ch = 0; ch < channels_; ++ch)
        for (void *buffer : buffers_[ch].memory)
            std::memset(buffer, lsb_ ? quiet_lsb : quiet_msb, packet_bytes_);
}

void Asio::enable_callbacks()
{
    CallbackLock lock;
    callback_fault.store(0);
    requested_asio_rate.store(state_.source.bit_rate);
    callback_target = this;
    current_callback_slot.store(slot_);
}

void Asio::disable_callbacks()
{
    CallbackLock lock;  // Drain a callback already inside the buffer critical section.
    if (callback_target == this) {
        current_callback_slot.store(asio_slots);
        callback_target = nullptr;
    }
}

bool Asio::fill(Source &source, uint64_t end_bit, StillDsdError &error)
{
    uint64_t write = produced_.load(std::memory_order_relaxed);
    const uint64_t read = consumed_.load(std::memory_order_acquire);
    const uint64_t last = (end_bit + 7) / 8 - start_byte_;
    const uint64_t limit = (std::min)(last, read + ring_bytes_);
    while (write < limit) {
        const size_t offset = static_cast<size_t>(write % ring_bytes_);
        const size_t count = static_cast<size_t>((std::min)(limit - write, uint64_t{ring_bytes_ - offset}));
        if (!source.read_bytes(start_byte_ + write, count, end_bit, ring_.data() + offset * channels_))
            return fail(error, STILL_DSD_ERROR_SOURCE, "dsd-read", "Could not fill the ASIO queue with the pinned DSD payload.");
        write += count;
        produced_.store(write, std::memory_order_release);
    }
    return true;
}

void Asio::switch_buffer(long index)
{
    if (index != 0 && index != 1) {
        callback_fault.store(16);
        SetEvent(wake_);
        return;
    }
    const bool active = active_ && callback_fault.load() == 0;
    const uint64_t read = consumed_.load(std::memory_order_relaxed);
    const uint64_t write = produced_.load(std::memory_order_acquire);
    const uint64_t start_bit = (start_byte_ + read) * 8;
    const uint64_t remaining = end_bit_ > start_bit ? end_bit_ - start_bit : 0;
    const size_t want = active ? static_cast<size_t>((std::min)((remaining + 7) / 8, uint64_t{packet_bytes_})) : 0;
    const size_t count = (std::min)(want, static_cast<size_t>(write - read));
    for (size_t ch = 0; ch < channels_; ++ch) {
        auto *buffer = static_cast<uint8_t *>(buffers_[ch].memory[index]);
        for (size_t byte = 0; byte < count; ++byte) {
            const uint8_t sample = ring_[static_cast<size_t>((read + byte) % ring_bytes_) * channels_ + ch];
            buffer[byte] = lsb_ ? reverse_bits(sample) : sample;
        }
        std::memset(buffer + count, lsb_ ? quiet_lsb : quiet_msb, packet_bytes_ - count);
    }
    consumed_.store(read + count, std::memory_order_release);
    uint8_t prefix[24]{};
    const size_t prefix_len = (std::min)(packet_bytes_, sizeof(prefix));
    if (prefix_len)
        std::memcpy(prefix, buffers_[0].memory[index], prefix_len);
    bool submitted = true;
    if (output_ready_ && driver_->output_ready() != asio_ok) {
        callback_fault.store(17);
        submitted = false;
    }
    if (submitted)
        record_submission(state_, packet_bytes_, start_bit, (std::min)(remaining, uint64_t{count} * 8),
            prefix, prefix_len);
    if (count < want)
        callback_fault.store(18);
    if (active && !remaining)
        ++quiet_packets_;
    SetEvent(wake_);
}

bool Asio::play(bool playing, Source &source, uint64_t end_bit, StillDsdError &error)
{
    if (playing && !fill(source, end_bit, error))
        return false;
    {
        CallbackLock lock;
        active_ = playing;
        state_.playing = playing;
    }
    if (!playing || running_)
        return true;
    enable_callbacks();
    last_start_tick_ = GetTickCount64();
    running_ = true;  // An unsuccessful Start still needs a confirmed Stop.
    const long result = driver_->start();
    if (result != asio_ok)
        return fail(error, STILL_DSD_ERROR_DEVICE, "asio-start", "The native DSD driver could not start.", result);
    return true;
}

bool Asio::stop(StillDsdError &error)
{
    {
        CallbackLock lock;
        active_ = false;
        state_.playing = 0;
    }
    if (running_) {
        // ASIO 2.3 Stop guarantees no later bufferSwitch after success.
        const long result = driver_->stop();
        if (result != asio_ok)
            return fail(error, STILL_DSD_ERROR_RELEASE, "asio-stop",
                "ASIO Stop did not confirm callback termination. Retire the audio helper.", result);
    }
    running_ = false;
    disable_callbacks();
    return true;
}

bool Asio::reset(uint64_t start_bit, uint64_t end_bit, StillDsdError &error)
{
    if (!stop(error))
        return false;
    silence_buffers();
    start_byte_ = start_bit / 8;
    end_bit_ = end_bit;
    quiet_packets_ = 0;
    produced_.store(0);
    consumed_.store(0);
    reset_submission(state_, start_bit);
    return true;
}

bool Asio::tick(Source &source, uint64_t end_bit, StillDsdError &error)
{
    if (!running_)
        return true;
    if (const int event = callback_fault.load())
        return fail(error, STILL_DSD_ERROR_DEVICE, "asio-callback",
            "Native ASIO stopped after a driver change, invalid callback or buffer underrun.", event);
    bool drained = false, missing = false;
    {
        CallbackLock lock;
        drained = quiet_packets_ >= drain_packets_;
        missing = GetTickCount64() - last_start_tick_ > 3000 &&
            (!state_.last_submit_qpc || qpc() - state_.last_submit_qpc > state_.qpc_frequency * 3);
    }
    if (missing)
        return fail(error, STILL_DSD_ERROR_DEVICE, "asio-timeout", "The native ASIO driver stopped providing callbacks.");
    if (drained) {
        if (!stop(error))
            return false;
        state_.eos = 1;
        return true;
    }
    return fill(source, end_bit, error);
}

bool Asio::close(StillDsdError &error)
{
    if (!stop(error))
        return false;
    if (prepared_) {
        const long result = driver_->dispose_buffers();
        if (result != asio_ok)
            return fail(error, STILL_DSD_ERROR_RELEASE, "asio-dispose",
                "ASIO did not confirm buffer disposal. Retire the audio helper.", result);
        prepared_ = false;
    }
    driver_.Reset();
    return true;
}

} // namespace

namespace {
std::atomic<bool> stream_claimed{false};
enum class Command { open, playing, seek, state, stop, quit };
} // namespace

struct StillDsdWin {
    StillDsdRequest request{};
    StillDsdState state{};
    StillDsdState snapshot{};
    StillDsdError reply{};
    StillDsdError fault{};
    Handle owner;
    Handle control;
    Handle complete;
    Handle wake;
    Source source;
    std::unique_ptr<Wasapi> wasapi;
    std::unique_ptr<Asio> asio;
    Command command = Command::open;
    uint64_t argument = 0;
    uint64_t first_bit = 0;
    uint64_t end_bit = 0;
    bool poisoned = false;

    bool prepare(StillDsdError &error);
    bool execute(StillDsdError &error);
    bool close(StillDsdError &error);
    void pump(bool signaled);
    void run();
    int call(Command next, uint64_t value, StillDsdError *error);
    static DWORD WINAPI owner_main(void *object);
};

bool StillDsdWin::prepare(StillDsdError &error)
{
    if (!request.file_witness || !*request.file_witness)
        return fail(error, STILL_DSD_ERROR_SOURCE, "file-witness", "A verified local DSD file identity is required.");
    const StillDsdProbe result = source.inspect(request.path_utf8, request.file_witness, error);
    if (result != STILL_DSD_PROBE_DSD)
        return result == STILL_DSD_PROBE_ERROR ? false :
            fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dsd-source", "Expected DSF or uncompressed DSDIFF.");
    if (!source.standard_layout)
        return fail(error, STILL_DSD_ERROR_UNSUPPORTED_SOURCE, "dsd-channels",
            "The DSD transport supports mono and standard left/right stereo.");
    if (!request.endpoint_verified || !request.endpoint_id || !*request.endpoint_id)
        return fail(error, STILL_DSD_ERROR_NOT_AUTHORIZED, "route-authorization",
            "Select and enable a verified DSD endpoint or matching hardware ASIO driver.");
    if (request.route != STILL_DSD_WASAPI_DOP && request.route != STILL_DSD_ASIO_NATIVE)
        return fail(error, STILL_DSD_ERROR_NOT_AUTHORIZED, "route-authorization",
            "Select a dedicated DoP or native ASIO route.");
    if (request.start_ns >= source.info.duration_ns ||
        (request.stop_ns != -1 && (request.stop_ns <= 0 || static_cast<uint64_t>(request.stop_ns) <= request.start_ns ||
            static_cast<uint64_t>(request.stop_ns) > source.info.duration_ns)))
        return fail(error, STILL_DSD_ERROR_SOURCE, "dsd-range", "The requested DSD segment is outside the source.");

    state.route = request.route;
    state.source = source.info;
    LARGE_INTEGER frequency{};
    QueryPerformanceFrequency(&frequency);
    state.qpc_frequency = static_cast<uint64_t>(frequency.QuadPart);
    const uint64_t unit = request.route == STILL_DSD_WASAPI_DOP ? 16 : 8;
    const uint64_t from_bit = ns_to_bits(request.start_ns, source.info.bit_rate);
    const uint64_t from_ceil = from_bit + (bits_to_ns(from_bit, source.info.bit_rate) < request.start_ns);
    first_bit = (from_ceil + unit - 1) / unit * unit;
    end_bit = request.stop_ns == -1 || static_cast<uint64_t>(request.stop_ns) == source.info.duration_ns ?
        source.info.samples_per_channel : ns_to_bits(static_cast<uint64_t>(request.stop_ns), source.info.bit_rate);
    if (first_bit >= end_bit)
        return fail(error, STILL_DSD_ERROR_SOURCE, "dsd-range", "The segment contains no aligned DSD source samples.");
    if (request.route == STILL_DSD_WASAPI_DOP) {
        wasapi = std::make_unique<Wasapi>(state);
        return wasapi->open(request, error) && wasapi->reset(first_bit, error);
    }
    asio = std::make_unique<Asio>(state, wake.value);
    return asio->open(request, error) && asio->reset(first_bit, end_bit, error);
}

bool StillDsdWin::close(StillDsdError &error)
{
    if (state.released)
        return true;
    if (poisoned) {
        error = fault;
        return false;
    }
    if ((asio && !asio->close(error)) || (wasapi && !wasapi->close(error))) {
        poisoned = true;
        fault = error;
        return false;
    }
    asio.reset();
    wasapi.reset();
    source.release();
    state.playing = 0;
    state.release_qpc = qpc();
    state.released = 1;
    stream_claimed.store(false);
    return true;
}

bool StillDsdWin::execute(StillDsdError &error)
{
    if (command == Command::open)
        return prepare(error);
    if (command == Command::state) {
        CallbackLock lock;
        snapshot = state;
        error = fault;
        return !fault.code;
    }
    if (command == Command::stop || command == Command::quit)
        return close(error);
    if (state.released || poisoned)
        return fault.code ? (error = fault, false) :
            fail(error, STILL_DSD_ERROR_STATE, "dsd-state", "The DSD stream has ended or was released.");
    if (command == Command::playing)
        return asio ? asio->play(argument != 0, source, end_bit, error) :
            wasapi->play(argument != 0, source, end_bit, error);

    const uint64_t unit = state.route == STILL_DSD_WASAPI_DOP ? 16 : 8;
    if (argument >= source.info.duration_ns)
        return fail(error, STILL_DSD_ERROR_STATE, "dsd-seek", "The seek position is outside the current DSD segment.");
    const uint64_t bit = ns_to_bits(argument, source.info.bit_rate);
    const uint64_t ceil = bit + (bits_to_ns(bit, source.info.bit_rate) < argument);
    const uint64_t start = (ceil + unit - 1) / unit * unit;
    if (start < first_bit || start >= end_bit)
        return fail(error, STILL_DSD_ERROR_STATE, "dsd-seek", "The aligned seek position is outside the current DSD segment.");
    const bool was_playing = state.playing != 0;
    if (asio)
        return asio->reset(start, end_bit, error) && (!was_playing || asio->play(true, source, end_bit, error));
    return wasapi->reset(start, error) && (!was_playing || wasapi->play(true, source, end_bit, error));
}

void StillDsdWin::pump(bool signaled)
{
    if (state.released || poisoned)
        return;
    StillDsdError error{};
    const bool okay = asio ? asio->tick(source, end_bit, error) :
                      !wasapi || wasapi->tick(signaled, source, end_bit, error);
    if (!okay || state.eos) {
        if (!okay)
            fault = error;
        close(error);
    }
}

void StillDsdWin::run()
{
    const HRESULT initialized = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    for (;;) {
        HANDLE signals[] = {control.value, (!poisoned && wasapi) ? wasapi->event() : wake.value};
        const DWORD signal_count = (poisoned || !signals[1]) ? 1u : 2u;
        const DWORD ready = MsgWaitForMultipleObjectsEx(signal_count, signals, 10, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        if (ready == WAIT_OBJECT_0) {
            reply = {};
            try {
                if (command == Command::open && FAILED(initialized))
                    fail(reply, STILL_DSD_ERROR_DEVICE, "com-init", "Could not initialize the audio owner COM apartment.", initialized);
                else
                    execute(reply);
            } catch (const std::bad_alloc &) {
                fail(reply, STILL_DSD_ERROR_DEVICE, "dsd-memory", "Could not allocate the DSD output buffers.");
            }
            if (reply.code && !state.released && (command == Command::open || command == Command::playing ||
                (command == Command::seek && std::strcmp(reply.stage, "dsd-seek") != 0))) {
                StillDsdError cleanup{};
                fault = reply;
                if (!close(cleanup))
                    reply = cleanup;
            }
            // No request pointers outlive the synchronous open call.
            if (command == Command::open)
                request = {};
            const bool quit = command == Command::quit && state.released;
            SetEvent(complete.value);
            if (quit)
                break;
        } else if (ready == WAIT_OBJECT_0 + signal_count) {
            MSG message{};
            for (unsigned n = 0; n < 32 && PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE); ++n) {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        } else if (ready == WAIT_FAILED) {
            if (!fault.code)
                fail(fault, STILL_DSD_ERROR_DEVICE, "dsd-wait", "Could not wait for a DSD playback operation.",
                    static_cast<int32_t>(GetLastError()));
            StillDsdError cleanup{};
            if (!close(cleanup))
                poisoned = true;
            Sleep(10);
        }
        pump(signal_count == 2u && ready == WAIT_OBJECT_0 + 1);
    }
    if (SUCCEEDED(initialized))
        CoUninitialize();
}

DWORD WINAPI StillDsdWin::owner_main(void *object)
{
    static_cast<StillDsdWin *>(object)->run();
    return 0;
}

int StillDsdWin::call(Command next, uint64_t value, StillDsdError *error)
{
    command = next;
    argument = value;
    if (!SetEvent(control.value) || WaitForSingleObject(complete.value, INFINITE) != WAIT_OBJECT_0) {
        StillDsdError wait{};
        fail(wait, STILL_DSD_ERROR_RELEASE, "dsd-control", "Lost the DSD transport owner. Retire the audio helper.",
            static_cast<int32_t>(GetLastError()));
        copy_error(error, wait);
        return 0;
    }
    copy_error(error, reply);
    return !reply.code;
}

namespace {
int invalid_stream(StillDsdError *error, const char *message = "No DSD stream is open.")
{
    StillDsdError reason{};
    fail(reason, STILL_DSD_ERROR_STATE, "dsd-state", message);
    copy_error(error, reason);
    return 0;
}
} // namespace

extern "C" StillDsdProbe still_dsd_win_probe(const char *path_utf8, StillDsdInfo *info, StillDsdError *error)
{
    StillDsdError detail{};
    Source source;
    StillDsdProbe result = STILL_DSD_PROBE_ERROR;
    try {
        result = source.inspect(path_utf8, nullptr, detail);
    } catch (const std::bad_alloc &) {
        fail(detail, STILL_DSD_ERROR_SOURCE, "dsd-memory", "Could not inspect the DSD source.");
    }
    if (info)
        *info = result == STILL_DSD_PROBE_DSD ? source.info : StillDsdInfo{};
    copy_error(error, detail);
    return result;
}

extern "C" StillDsdWin *still_dsd_win_open(const StillDsdRequest *request, StillDsdError *error)
{
    if (!request) {
        invalid_stream(error, "No DSD request was supplied.");
        return nullptr;
    }
    StillDsdError detail{};
    auto *stream = new (std::nothrow) StillDsdWin;
    if (!stream) {
        fail(detail, STILL_DSD_ERROR_DEVICE, "dsd-memory", "Could not allocate the DSD transport.");
        copy_error(error, detail);
        return nullptr;
    }
    if (stream_claimed.exchange(true)) {
        delete stream;
        fail(detail, STILL_DSD_ERROR_RELEASE, "dsd-owned", "Another DSD stream owns the output or failed to release it.");
        copy_error(error, detail);
        return nullptr;
    }
    stream->request = *request;
    stream->control.value = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    stream->complete.value = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    stream->wake.value = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (stream->control.value && stream->complete.value && stream->wake.value)
        stream->owner.value = CreateThread(nullptr, 0, StillDsdWin::owner_main, stream, 0, nullptr);
    if (!stream->owner.value) {
        fail(detail, STILL_DSD_ERROR_DEVICE, "dsd-thread", "Could not start the DSD transport owner.",
            static_cast<int32_t>(GetLastError()));
        stream_claimed.store(false);
        delete stream;
        copy_error(error, detail);
        return nullptr;
    }
    if (stream->call(Command::open, 0, &detail)) {
        copy_error(error, detail);
        return stream;
    }
    // A driver with unconfirmed release retains its apartment and buffers.
    if (detail.code != STILL_DSD_ERROR_RELEASE)
        still_dsd_win_free(stream);
    copy_error(error, detail);
    return nullptr;
}

extern "C" int still_dsd_win_set_playing(StillDsdWin *stream, int playing, StillDsdError *error)
{
    return stream ? stream->call(Command::playing, playing != 0, error) : invalid_stream(error);
}

extern "C" int still_dsd_win_seek_ns(StillDsdWin *stream, uint64_t position_ns, StillDsdError *error)
{
    return stream ? stream->call(Command::seek, position_ns, error) : invalid_stream(error);
}

extern "C" int still_dsd_win_seek_ms(StillDsdWin *stream, uint64_t position_ms, StillDsdError *error)
{
    if (position_ms > UINT64_MAX / 1000000)
        return invalid_stream(error, "The DSD seek time is outside the supported range.");
    return still_dsd_win_seek_ns(stream, position_ms * 1000000, error);
}

extern "C" int still_dsd_win_state(StillDsdWin *stream, StillDsdState *state, StillDsdError *error)
{
    if (!stream || !state)
        return invalid_stream(error);
    const int result = stream->call(Command::state, 0, error);
    *state = stream->snapshot;
    return result;
}

extern "C" int still_dsd_win_stop(StillDsdWin *stream, StillDsdError *error)
{
    return stream ? stream->call(Command::stop, 0, error) : invalid_stream(error);
}

extern "C" void still_dsd_win_free(StillDsdWin *stream)
{
    if (stream && stream->call(Command::quit, 0, nullptr)) {
        WaitForSingleObject(stream->owner.value, INFINITE);
        delete stream;
    }
}
