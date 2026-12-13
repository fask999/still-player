#ifndef STILL_DSD_WIN_H
#define STILL_DSD_WIN_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct StillDsdWin StillDsdWin;

typedef enum {
    STILL_DSD_PROBE_ERROR = -1,
    STILL_DSD_PROBE_PCM = 0,
    STILL_DSD_PROBE_DSD = 1
} StillDsdProbe;

typedef enum {
    STILL_DSD_DSF = 1,
    STILL_DSD_DFF = 2
} StillDsdContainer;

typedef enum {
    STILL_DSD_WASAPI_DOP = 1,
    STILL_DSD_ASIO_NATIVE = 2
} StillDsdRoute;

typedef enum {
    STILL_DSD_EVENT = 1,
    STILL_DSD_PUSH = 2
} StillDsdWasapiMode;

typedef enum {
    STILL_DSD_ERROR_SOURCE = 1,
    STILL_DSD_ERROR_UNSUPPORTED_SOURCE,
    STILL_DSD_ERROR_NOT_AUTHORIZED,
    STILL_DSD_ERROR_NO_DRIVER,
    STILL_DSD_ERROR_NO_CAPABILITY,
    STILL_DSD_ERROR_DEVICE,
    STILL_DSD_ERROR_STATE,
    STILL_DSD_ERROR_RELEASE
} StillDsdErrorCode;

typedef struct {
    StillDsdErrorCode code;
    int32_t native_code;
    char stage[40];
    char message[256];
} StillDsdError;

typedef struct {
    StillDsdContainer container;
    uint32_t bit_rate;
    uint32_t channels;
    int lsb_first;
    uint64_t samples_per_channel;
    uint64_t duration_ns;
} StillDsdInfo;

typedef struct {
    const char *path_utf8;       /* Absolute local pathname. */
    const char *file_witness;    /* Existing Still Windows file identity. Required. */
    StillDsdRoute route;
    int endpoint_verified;      /* Explicit, independently established device/driver match. */
    const char *endpoint_id;    /* Exact IMMDevice ID, or HKLM ASIO registration name. */
    const char *asio_clsid;     /* Explicit match for the selected ASIO registration. */
    uint32_t verified_dop_bit_rate;  /* DSD bits per second, from the selected device's ability. */
    StillDsdWasapiMode wasapi_mode;
    uint32_t dop_container_bits;    /* 24 packed or 32 with 24 valid high bits. */
    uint64_t start_ns;          /* Rounded up to a transport boundary. */
    int64_t stop_ns;            /* Exclusive. -1 means the end of the source. */
} StillDsdRequest;

typedef struct {
    StillDsdInfo source;
    StillDsdRoute route;
    StillDsdWasapiMode wasapi_mode;
    uint32_t endpoint_rate;     /* Carrier frames/s for DoP, 1-bit samples/s for ASIO. */
    uint32_t container_bits;    /* 24/32 for DoP, 8 for packed ASIO. */
    uint32_t valid_bits;        /* 24 for DoP, 1 for ASIO. */
    uint32_t channel_mask;
    uint32_t callback_buffer_frames; /* ASIO: 1-bit samples per channel. */
    uint32_t asio_sample_type;  /* ASIO ABI value 32 or 33. */
    int playing;
    int eos;
    int released;
    uint64_t position_ns;      /* Successful submit cursor, no DAC clock inference. */
    uint64_t source_bits_submitted; /* Per channel, since open/seek. Excludes padding. */
    uint64_t transport_frames;  /* DoP carrier frames or ASIO packed bytes per channel. */
    uint64_t submissions;      /* Successful ReleaseBuffer calls, or ASIO buffer callbacks. */
    uint64_t first_submit_qpc;
    uint64_t last_submit_qpc;
    uint64_t release_qpc;
    uint64_t qpc_frequency;
    uint32_t first_payload_size;
    uint8_t first_payload[24];  /* Raw byte prefix in submit order (ASIO channel 0). */
} StillDsdState;

/* The probe reads a bounded header from a fixed handle. A DSD signature or a
 * DSF/DFF suffix on other content cannot fall through to PCM. DoP in decoded
 * WAV/FLAC is handled by still_dop_guard_new before PCM transformations. */
StillDsdProbe still_dsd_win_probe(const char *path_utf8, StillDsdInfo *info,
    StillDsdError *error);

/* Open negotiates on a dedicated Windows thread, initially paused. Control
 * calls are serialized by the caller. State remains readable after stop.
 * On RELEASE failure the process must be retired before another output is
 * admitted. The driver and callback state may deliberately survive until exit. */
StillDsdWin *still_dsd_win_open(const StillDsdRequest *request, StillDsdError *error);
int still_dsd_win_set_playing(StillDsdWin *stream, int playing, StillDsdError *error);
int still_dsd_win_seek_ns(StillDsdWin *stream, uint64_t position_ns, StillDsdError *error);
int still_dsd_win_seek_ms(StillDsdWin *stream, uint64_t position_ms, StillDsdError *error);
int still_dsd_win_state(StillDsdWin *stream, StillDsdState *state, StillDsdError *error);
int still_dsd_win_stop(StillDsdWin *stream, StillDsdError *error);
void still_dsd_win_free(StillDsdWin *stream);

#ifdef __cplusplus
}
#endif

#endif
