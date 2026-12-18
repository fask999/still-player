#if defined(_WIN32) && !defined(COBJMACROS)
#define COBJMACROS
#endif

#include "gst-output.h"
#include <string.h>

#ifdef G_OS_WIN32
#include <windows.h>
#include <mmdeviceapi.h>
#include <propsys.h>
#elif defined(__linux__)
#include <alsa/asoundlib.h>
#include <stdio.h>
#endif

static void append_json_string(GString *json, const gchar *value)
{
    if (!value) {
        g_string_append(json, "null");
        return;
    }

    gchar *valid = g_utf8_make_valid(value, -1);
    g_string_append_c(json, '"');
    for (const guchar *p = (const guchar *) valid; *p; p++) {
        if (*p == '"' || *p == '\\') {
            g_string_append_c(json, '\\');
            g_string_append_c(json, (gchar) *p);
        } else if (*p < 0x20) {
            g_string_append_printf(json, "\\u%04x", (guint) *p);
        } else {
            g_string_append_c(json, (gchar) *p);
        }
    }
    g_string_append_c(json, '"');
    g_free(valid);
}

static void append_output(GString *json, const gchar *id, const gchar *name,
                          const gchar *mode, gboolean exclusive, const gchar *device)
{
    g_string_append(json, "{\"id\":");
    append_json_string(json, id);
    g_string_append(json, ",\"name\":");
    append_json_string(json, name);
    g_string_append(json, ",\"mode\":");
    append_json_string(json, mode);
    g_string_append(json, exclusive ? ",\"exclusive\":true" : ",\"exclusive\":false");
    g_string_append(json, ",\"device\":");
    append_json_string(json, device);
    g_string_append_c(json, '}');
}

#if defined(G_OS_WIN32) || defined(__linux__)
typedef struct {
    gchar *id;
    gchar *name;
    gchar *target;
#ifdef __linux__
    gint card;
    gint pcm;
#endif
} StillOutput;

static gchar *clean_label(const gchar *name)
{
    gchar *label = g_utf8_make_valid(name, -1);
    for (guchar *p = (guchar *) label; *p; p++) {
        if (*p < 0x20 || *p == 0x7f)
            *p = ' ';
    }
    return g_strstrip(label);
}

static void free_output(gpointer data)
{
    StillOutput *output = data;
    g_free(output->id);
    g_free(output->name);
    g_free(output->target);
    g_free(output);
}

static const StillOutput *find_output(const GPtrArray *outputs, const gchar *id)
{
    const StillOutput *match = NULL;
    for (guint i = 0; i < outputs->len; i++) {
        const StillOutput *output = g_ptr_array_index(outputs, i);
        if (g_str_equal(output->id, id)) {
            if (match)
                return NULL;
            match = output;
        }
    }
    return match;
}

static gboolean has_rw_property(GstElement *sink, const gchar *name, GType type)
{
    GParamSpec *property = g_object_class_find_property(G_OBJECT_GET_CLASS(sink), name);
    return property && G_PARAM_SPEC_VALUE_TYPE(property) == type &&
        (property->flags & G_PARAM_READWRITE) == G_PARAM_READWRITE &&
        !(property->flags & G_PARAM_CONSTRUCT_ONLY);
}
#endif

#ifdef G_OS_WIN32
static const gchar output_prefix[] = "wasapi:";
static const gchar output_mode[] = "wasapi-exclusive";

static gboolean has_true_readonly_property(GstElement *sink, const gchar *name)
{
    GParamSpec *property = g_object_class_find_property(G_OBJECT_GET_CLASS(sink), name);
    if (!property || G_PARAM_SPEC_VALUE_TYPE(property) != G_TYPE_BOOLEAN ||
        (property->flags & G_PARAM_READWRITE) != G_PARAM_READABLE)
        return FALSE;

    gboolean enabled = FALSE;
    g_object_get(sink, name, &enabled, NULL);
    return enabled;
}

static const CLSID mmdevice_enumerator_class = {
    0xbcde0395, 0xe52f, 0x467c, {0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}
};
static const IID mmdevice_enumerator_iid = {
    0xa95664d2, 0x9614, 0x4f35, {0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}
};
/* PKEY_Device_FriendlyName */
static const PROPERTYKEY endpoint_friendly_name = {
    {0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 14
};

static gchar *windows_endpoint_name(IMMDevice *endpoint)
{
    IPropertyStore *store = NULL;
    if (FAILED(IMMDevice_OpenPropertyStore(endpoint, STGM_READ, &store)))
        return NULL;

    gchar *name = NULL;
    PROPVARIANT value;
    PropVariantInit(&value);
    if (SUCCEEDED(IPropertyStore_GetValue(store, &endpoint_friendly_name, &value)) &&
        value.vt == VT_LPWSTR && value.pwszVal) {
        gchar *utf8_name = g_utf16_to_utf8((const gunichar2 *) value.pwszVal, -1, NULL, NULL, NULL);
        if (utf8_name) {
            name = clean_label(utf8_name);
            g_free(utf8_name);
        }
    }
    PropVariantClear(&value);
    IPropertyStore_Release(store);
    return name;
}

static gboolean collect_outputs(GPtrArray *outputs, GError **error)
{
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    gboolean uninitialize = SUCCEEDED(hr);
    if (FAILED(hr) && hr != RPC_E_CHANGED_MODE)
        goto fail;

    IMMDeviceEnumerator *enumerator = NULL;
    hr = CoCreateInstance(&mmdevice_enumerator_class, NULL, CLSCTX_INPROC_SERVER,
                          &mmdevice_enumerator_iid, (void **) &enumerator);
    if (FAILED(hr))
        goto fail;

    IMMDeviceCollection *endpoints = NULL;
    hr = IMMDeviceEnumerator_EnumAudioEndpoints(enumerator, eRender, DEVICE_STATE_ACTIVE, &endpoints);
    IMMDeviceEnumerator_Release(enumerator);
    if (FAILED(hr))
        goto fail;

    UINT count = 0;
    hr = IMMDeviceCollection_GetCount(endpoints, &count);
    for (UINT i = 0; SUCCEEDED(hr) && i < count; i++) {
        IMMDevice *endpoint = NULL;
        if (FAILED(IMMDeviceCollection_Item(endpoints, i, &endpoint)))
            continue;

        LPWSTR wide_id = NULL;
        if (SUCCEEDED(IMMDevice_GetId(endpoint, &wide_id)) && wide_id) {
            gchar *target = g_utf16_to_utf8((const gunichar2 *) wide_id, -1, NULL, NULL, NULL);
            if (target && *target) {
                StillOutput *output = g_new0(StillOutput, 1);
                output->target = target;
                output->id = g_strconcat(output_prefix, target, NULL);
                output->name = windows_endpoint_name(endpoint);
                if (!output->name || !*output->name) {
                    g_free(output->name);
                    output->name = g_strdup_printf("Windows audio output %u", (guint) i + 1);
                }
                g_ptr_array_add(outputs, output);
            } else {
                g_free(target);
            }
        }
        CoTaskMemFree(wide_id);
        IMMDevice_Release(endpoint);
    }
    IMMDeviceCollection_Release(endpoints);
    if (FAILED(hr))
        goto fail;

    if (uninitialize)
        CoUninitialize();
    return TRUE;

fail:
    if (uninitialize)
        CoUninitialize();
    g_set_error(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_OPEN_WRITE,
                "Could not enumerate active Windows audio outputs (0x%08x).", (guint) hr);
    return FALSE;
}

static GstElement *make_platform_sink(GError **error)
{
    GstElement *sink = gst_element_factory_make("wasapi2sink", NULL);
    /* Upstream can reopen a failed exclusive stream in shared mode. An older
     * private plugin can keep the endpoint exclusive but accept only mix-format PCM. */
    if (sink && has_rw_property(sink, "device", G_TYPE_STRING) &&
        has_rw_property(sink, "exclusive", G_TYPE_BOOLEAN) &&
        has_rw_property(sink, "volume", G_TYPE_DOUBLE) &&
        has_rw_property(sink, "continue-on-error", G_TYPE_BOOLEAN) &&
        has_true_readonly_property(sink, "strict-exclusive") &&
        has_true_readonly_property(sink, "exact-exclusive"))
        return sink;
    if (sink)
        gst_object_unref(sink);

    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                        "The private WASAPI sink required for exact exclusive playback is unavailable.");
    return NULL;
}

static gboolean configure_sink(GstElement *sink, const StillOutput *output, GError **error)
{
    g_object_set(sink, "device", output->target, "exclusive", TRUE, "continue-on-error", FALSE, NULL);

    gchar *device = NULL;
    gboolean exclusive = FALSE;
    gboolean continue_on_error = TRUE;
    g_object_get(sink, "device", &device, "exclusive", &exclusive, "continue-on-error", &continue_on_error, NULL);
    gboolean configured = exclusive && !continue_on_error && g_strcmp0(device, output->target) == 0;
    g_free(device);
    if (!configured)
        g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                            "GStreamer rejected the selected WASAPI exclusive configuration.");
    return configured;
}

#elif defined(__linux__)
static const gchar output_prefix[] = "alsa:";
static const gchar output_mode[] = "alsa-hw";

static gchar *alsa_card_location(gint card)
{
    const gchar *by_path = "/dev/snd/by-path";
    GDir *dir = g_dir_open(by_path, 0, NULL);
    if (dir) {
        gchar *control = g_strdup_printf("controlC%d", card);
        gchar *match = NULL;
        const gchar *entry;
        while ((entry = g_dir_read_name(dir))) {
            gchar *link = g_build_filename(by_path, entry, NULL);
            gchar *target = g_file_read_link(link, NULL);
            gchar *basename = target ? g_path_get_basename(target) : NULL;
            if (g_strcmp0(control, basename) == 0 && (!match || strcmp(link, match) < 0)) {
                g_free(match);
                match = g_strdup(link);
            }
            g_free(basename);
            g_free(target);
            g_free(link);
        }
        g_free(control);
        g_dir_close(dir);
        if (match)
            return match;
    }

    gchar *path = g_strdup_printf("/sys/class/sound/card%d/device", card);
    gchar *location = g_file_read_link(path, NULL);
    g_free(path);
    return location;
}

static gchar *alsa_usb_serial(gint card)
{
    gchar *path = g_strdup_printf("/sys/class/sound/card%d/device/../serial", card);
    gchar *serial = NULL;
    g_file_get_contents(path, &serial, NULL, NULL);
    g_free(path);
    return serial ? g_strstrip(serial) : NULL;
}

static gchar *alsa_output_id(const gchar *location, const gchar *serial,
                             const snd_ctl_card_info_t *info, gint pcm)
{
    gchar *pcm_id = g_strdup_printf("%d", pcm);
    const gchar *const identity[] = {
        location ? "location" : "card-id",
        location ? location : snd_ctl_card_info_get_id(info),
        serial ? serial : "",
        snd_ctl_card_info_get_driver(info), snd_ctl_card_info_get_name(info),
        snd_ctl_card_info_get_components(info), pcm_id
    };
    GChecksum *checksum = g_checksum_new(G_CHECKSUM_SHA256);
    for (guint i = 0; i < G_N_ELEMENTS(identity); i++)
        g_checksum_update(checksum, (const guchar *) identity[i], strlen(identity[i]) + 1);
    gchar *id = g_strconcat(output_prefix, g_checksum_get_string(checksum), NULL);
    g_checksum_free(checksum);
    g_free(pcm_id);
    return id;
}

static void collect_alsa_card(GPtrArray *outputs, snd_ctl_t *ctl, gint card)
{
    snd_ctl_card_info_t *card_info;
    snd_ctl_card_info_alloca(&card_info);
    if (snd_ctl_type(ctl) != SND_CTL_TYPE_HW || snd_ctl_card_info(ctl, card_info) < 0 ||
        snd_ctl_card_info_get_card(card_info) != card)
        return;

    const gchar *card_id = snd_ctl_card_info_get_id(card_info);
    const gchar *id_chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    if (!*card_id || strspn(card_id, id_chars) != strlen(card_id) ||
        snd_card_get_index(card_id) != card)
        return;

    gchar *location = alsa_card_location(card);
    gchar *serial = alsa_usb_serial(card);
    gchar *card_name = clean_label(snd_ctl_card_info_get_name(card_info));
    snd_pcm_info_t *pcm_info;
    snd_pcm_info_alloca(&pcm_info);

    gint pcm = -1;
    while (snd_ctl_pcm_next_device(ctl, &pcm) >= 0 && pcm >= 0) {
        snd_pcm_info_set_device(pcm_info, (guint) pcm);
        snd_pcm_info_set_subdevice(pcm_info, 0);
        snd_pcm_info_set_stream(pcm_info, SND_PCM_STREAM_PLAYBACK);
        if (snd_ctl_pcm_info(ctl, pcm_info) < 0)
            continue;

        gchar *pcm_name = clean_label(snd_pcm_info_get_name(pcm_info));
        StillOutput *output = g_new0(StillOutput, 1);
        output->id = alsa_output_id(location, serial, card_info, pcm);
        output->target = g_strdup_printf("hw:CARD=%s,DEV=%d", card_id, pcm);
        output->card = card;
        output->pcm = pcm;

        const gchar *label = *card_name ? card_name : card_id;
        if (*pcm_name && !g_str_equal(label, pcm_name))
            output->name = g_strdup_printf("%s - %s (%s, %d)", label, pcm_name, card_id, pcm);
        else
            output->name = g_strdup_printf("%s (%s, %d)", label, card_id, pcm);
        g_free(pcm_name);
        g_ptr_array_add(outputs, output);
    }

    g_free(card_name);
    g_free(serial);
    g_free(location);
}

static gboolean collect_outputs(GPtrArray *outputs, GError **error)
{
    gint result;
    gint card = -1;
    while ((result = snd_card_next(&card)) >= 0 && card >= 0) {
        gchar *device = g_strdup_printf("hw:%d", card);
        snd_ctl_t *ctl = NULL;
        gint opened = snd_ctl_open(&ctl, device, SND_CTL_READONLY | SND_CTL_NONBLOCK);
        g_free(device);
        if (opened >= 0) {
            collect_alsa_card(outputs, ctl, card);
            snd_ctl_close(ctl);
        }
    }
    if (result < 0) {
        g_set_error(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_OPEN_WRITE,
                    "Could not enumerate ALSA audio outputs (%s).", snd_strerror(result));
        return FALSE;
    }
    return TRUE;
}

static GstElement *make_platform_sink(GError **error)
{
    GstElement *sink = gst_element_factory_make("alsasink", NULL);
    if (sink && has_rw_property(sink, "device", G_TYPE_STRING))
        return sink;
    if (sink)
        gst_object_unref(sink);

    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                        "GStreamer does not have an ALSA sink with hardware device selection.");
    return NULL;
}

static gboolean alsa_config_is_direct(const StillOutput *output)
{
    snd_config_t *config;
    if (snd_config_update_ref(&config) < 0)
        return FALSE;

    snd_config_t *pcm;
    gboolean direct = FALSE;
    if (snd_config_search_definition(config, "pcm", output->target, &pcm) >= 0) {
        snd_config_t *field;
        const gchar *type;
        const gchar *card_id;
        long card_number;
        long device_number;
        if (snd_config_search(pcm, "type", &field) >= 0 &&
            snd_config_get_string(field, &type) >= 0 && g_strcmp0(type, "hw") == 0 &&
            snd_config_search(pcm, "device", &field) >= 0 &&
            snd_config_get_integer(field, &device_number) >= 0 && device_number == output->pcm &&
            snd_config_search(pcm, "card", &field) >= 0) {
            if (snd_config_get_string(field, &card_id) >= 0)
                direct = snd_card_get_index(card_id) == output->card;
            else if (snd_config_get_integer(field, &card_number) >= 0)
                direct = card_number == output->card;
        }
        snd_config_delete(pcm);
    }
    snd_config_unref(config);
    return direct;
}

static gboolean configure_sink(GstElement *sink, const StillOutput *output, GError **error)
{
    if (!alsa_config_is_direct(output)) {
        g_set_error(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                    "ALSA could not resolve %s to the selected direct hardware PCM.", output->target);
        return FALSE;
    }
    g_object_set(sink, "device", output->target, NULL);
    g_object_set_data_full(G_OBJECT(sink), "still-alsa-pcm-proc",
        g_strdup_printf("/proc/asound/card%d/pcm%dp", output->card, output->pcm), g_free);
    return TRUE;
}

static GHashTable *alsa_proc_fields(const gchar *contents)
{
    GHashTable *fields = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, g_free);
    gchar **lines = g_strsplit(contents, "\n", -1);
    for (gchar **line = lines; *line; line++) {
        gchar *separator = strchr(*line, ':');
        if (separator) {
            *separator = '\0';
            g_hash_table_insert(fields, g_strdup(g_strstrip(*line)), g_strdup(g_strstrip(separator + 1)));
        }
    }
    g_strfreev(lines);
    return fields;
}

static gchar *alsa_owned_hw_params(const gchar *pcm_dir, const gchar *tasks_dir)
{
    GDir *dir = g_dir_open(pcm_dir, 0, NULL);
    if (!dir)
        return NULL;

    gboolean found = FALSE;
    gchar *params = NULL;
    const gchar *entry;
    while ((entry = g_dir_read_name(dir))) {
        if (!g_str_has_prefix(entry, "sub") || !entry[3] || strspn(entry + 3, "0123456789") != strlen(entry + 3))
            continue;
        gchar *status_path = g_build_filename(pcm_dir, entry, "status", NULL);
        gchar *status = NULL;
        const gboolean read = g_file_get_contents(status_path, &status, NULL, NULL);
        g_free(status_path);
        if (!read)
            continue;
        GHashTable *fields = alsa_proc_fields(status);
        g_free(status);
        const gchar *owner = g_hash_table_lookup(fields, "owner_pid");
        guint64 tid;
        gboolean owned = FALSE;
        if (owner && g_ascii_string_to_unsigned(owner, 10, 1, G_MAXINT, &tid, NULL)) {
            gchar *task = g_strdup_printf("%s/%" G_GUINT64_FORMAT, tasks_dir, tid);
            owned = g_file_test(task, G_FILE_TEST_IS_DIR);
            g_free(task);
        }
        g_hash_table_unref(fields);
        if (!owned)
            continue;
        /* Only one subdevice may be open in this helper. */
        if (found) {
            g_clear_pointer(&params, g_free);
            break;
        }
        found = TRUE;
        gchar *path = g_build_filename(pcm_dir, entry, "hw_params", NULL);
        g_file_get_contents(path, &params, NULL, NULL);
        g_free(path);
    }
    g_dir_close(dir);
    return params;
}

static const gchar *alsa_format_name(GstAudioFormat format)
{
    switch (format) {
        case GST_AUDIO_FORMAT_U8: return "U8";
        case GST_AUDIO_FORMAT_S8: return "S8";
        case GST_AUDIO_FORMAT_S16LE: return "S16_LE";
        case GST_AUDIO_FORMAT_S18LE: return "S18_3LE";
        case GST_AUDIO_FORMAT_S20LE: return "S20_3LE";
#if GST_CHECK_VERSION(1, 28, 0)
        case GST_AUDIO_FORMAT_S20_32LE: return "S20_LE";
#endif
        case GST_AUDIO_FORMAT_S24LE: return "S24_3LE";
        case GST_AUDIO_FORMAT_S24_32LE: return "S24_LE";
        case GST_AUDIO_FORMAT_S32LE: return "S32_LE";
        case GST_AUDIO_FORMAT_F32LE: return "FLOAT_LE";
        case GST_AUDIO_FORMAT_F64LE: return "FLOAT64_LE";
        default: return NULL;
    }
}

static gboolean alsa_hw_params_match(GHashTable *fields, const GstAudioInfo *info,
                                     guint64 *period, guint64 *buffer)
{
    const gchar *access = g_hash_table_lookup(fields, "access");
    const gchar *format = g_hash_table_lookup(fields, "format");
    const gchar *subformat = g_hash_table_lookup(fields, "subformat");
    const gchar *expected_format = alsa_format_name(GST_AUDIO_INFO_FORMAT(info));
    const gchar *rate_field = g_hash_table_lookup(fields, "rate");
    const gchar *channel_field = g_hash_table_lookup(fields, "channels");
    const gchar *period_field = g_hash_table_lookup(fields, "period_size");
    const gchar *buffer_field = g_hash_table_lookup(fields, "buffer_size");
    const guint expected_rate = (guint) GST_AUDIO_INFO_RATE(info);
    guint rate, rate_num, rate_den;
    guint64 channels;
    return expected_format && g_strcmp0(format, expected_format) == 0 &&
        g_strcmp0(access, "RW_INTERLEAVED") == 0 && g_strcmp0(subformat, "STD") == 0 &&
        rate_field && sscanf(rate_field, "%u (%u/%u)", &rate, &rate_num, &rate_den) == 3 &&
        rate == expected_rate && ((rate_num == 0 && rate_den == 0) ||
                                 (rate_den && rate_num == (guint64) expected_rate * rate_den)) &&
        channel_field && g_ascii_string_to_unsigned(channel_field, 10, 1, 64, &channels, NULL) &&
        channels == (guint) GST_AUDIO_INFO_CHANNELS(info) &&
        period_field && g_ascii_string_to_unsigned(period_field, 10, 1, G_MAXUINT64, period, NULL) &&
        buffer_field && g_ascii_string_to_unsigned(buffer_field, 10, *period, G_MAXUINT64, buffer, NULL);
}
#endif

gboolean still_output_verify_alsa_pcm(GstElement *sink, const GstAudioInfo *info,
                                      gchar **summary, GError **error)
{
#ifdef __linux__
    const gchar *pcm_dir = g_object_get_data(G_OBJECT(sink), "still-alsa-pcm-proc");
    GstAudioRingBuffer *ring = GST_AUDIO_BASE_SINK(sink)->ringbuffer;
    if (ring && ring->need_reorder) {
        g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                            "ALSA hardware would reorder the decoded PCM channels.");
        return FALSE;
    }
    gchar *params = pcm_dir ? alsa_owned_hw_params(pcm_dir, "/proc/self/task") : NULL;
    if (params) {
        guint64 period, buffer;
        GHashTable *fields = alsa_proc_fields(params);
        const gboolean exact = alsa_hw_params_match(fields, info, &period, &buffer);
        if (exact) {
            *summary = g_strdup_printf("Exact ALSA render: endpoint %d Hz %d ch %d/%d bits, %s, "
                "period %" G_GUINT64_FORMAT " frames, buffer %" G_GUINT64_FORMAT " frames",
                GST_AUDIO_INFO_RATE(info), GST_AUDIO_INFO_CHANNELS(info), GST_AUDIO_INFO_DEPTH(info),
                GST_AUDIO_INFO_WIDTH(info), alsa_format_name(GST_AUDIO_INFO_FORMAT(info)), period, buffer);
        } else {
            g_set_error(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                "ALSA did not open the exact PCM format %s at %d Hz with %d channels. Hardware parameters: %s",
                GST_AUDIO_INFO_NAME(info), GST_AUDIO_INFO_RATE(info), GST_AUDIO_INFO_CHANNELS(info), params);
        }
        g_hash_table_unref(fields);
        g_free(params);
        return exact;
    }
#else
    (void) sink;
    (void) info;
    (void) summary;
#endif
    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                        "Could not verify the open ALSA hardware PCM parameters.");
    return FALSE;
}

gchar *still_outputs_json(gboolean include_platform)
{
    GString *json = g_string_new("[");
    append_output(json, "default", "System Default", "default", FALSE, NULL);

#if defined(G_OS_WIN32) || defined(__linux__)
    GstElement *sink = include_platform ? make_platform_sink(NULL) : NULL;
    if (sink) {
        gst_object_unref(sink);
        GPtrArray *outputs = g_ptr_array_new_with_free_func(free_output);
        if (collect_outputs(outputs, NULL)) {
            for (guint i = 0; i < outputs->len; i++) {
                const StillOutput *output = g_ptr_array_index(outputs, i);
                if (!find_output(outputs, output->id))
                    continue;
                g_string_append_c(json, ',');
                append_output(json, output->id, output->name, output_mode, TRUE, output->name);
            }
        }
        g_ptr_array_unref(outputs);
    }
#else
    (void) include_platform;
#endif

    g_string_append_c(json, ']');
    return g_string_free(json, FALSE);
}

gboolean still_output_uses_exact_pcm(const gchar *id)
{
#if defined(G_OS_WIN32) || defined(__linux__)
    return id && g_str_has_prefix(id, output_prefix);
#else
    (void) id;
    return FALSE;
#endif
}

gboolean still_output_has_exact_sink_gain(const gchar *id)
{
#ifdef G_OS_WIN32
    return still_output_uses_exact_pcm(id);
#else
    (void) id;
    return FALSE;
#endif
}

gboolean still_output_sink_has_volume(GstElement *sink)
{
#ifdef G_OS_WIN32
    return sink != NULL &&
        has_rw_property(sink, "volume", G_TYPE_DOUBLE) &&
        has_true_readonly_property(sink, "exact-exclusive");
#else
    (void) sink;
    return FALSE;
#endif
}

const gchar *still_output_mode(const gchar *id)
{
#if defined(G_OS_WIN32) || defined(__linux__)
    if (still_output_uses_exact_pcm(id))
        return output_mode;
#else
    (void) id;
#endif
    return "default";
}

#ifdef G_OS_WIN32
static gpointer duplicate_pcm_structure(gpointer data, gpointer unused)
{
    (void) unused;
    return data ? gst_structure_copy(data) : NULL;
}
#endif

GstStructure *still_output_endpoint_pcm(GstElement *sink)
{
#ifdef G_OS_WIN32
    return g_object_dup_data(G_OBJECT(sink), "still-wasapi-endpoint-pcm", duplicate_pcm_structure, NULL);
#else
    (void) sink;
    return NULL;
#endif
}

gboolean still_output_has_precision_policy(GstElement *sink)
{
#ifdef G_OS_WIN32
    return sink && has_rw_property(sink, "still-precision-policy", G_TYPE_STRING) &&
        has_rw_property(sink, "still-source-valid-bits", G_TYPE_UINT);
#else
    (void) sink;
    return FALSE;
#endif
}

gboolean still_output_has_submissions(GstElement *sink)
{
#ifdef G_OS_WIN32
    if (!sink)
        return FALSE;
    GParamSpec *data = g_object_class_find_property(G_OBJECT_GET_CLASS(sink), "still-submission");
    GParamSpec *version = g_object_class_find_property(G_OBJECT_GET_CLASS(sink), "still-submission-version");
    if (!data || G_PARAM_SPEC_VALUE_TYPE(data) != GST_TYPE_STRUCTURE || !(data->flags & G_PARAM_READABLE) ||
        !version || G_PARAM_SPEC_VALUE_TYPE(version) != G_TYPE_UINT || !(version->flags & G_PARAM_READABLE))
        return FALSE;
    guint supported = 0;
    g_object_get(sink, "still-submission-version", &supported, NULL);
    return supported == 1;
#else
    (void) sink;
    return FALSE;
#endif
}

/* Versioned, optional boxed property. Never query a missing property on an
 * older private plugin or on the upstream wasapi2sink. */
static gboolean has_output_health(GstElement *sink)
{
#ifdef G_OS_WIN32
    if (!sink)
        return FALSE;
    GParamSpec *data = g_object_class_find_property(G_OBJECT_GET_CLASS(sink), "still-output-health-v1");
    return data && G_PARAM_SPEC_VALUE_TYPE(data) == GST_TYPE_STRUCTURE && (data->flags & G_PARAM_READABLE);
#else
    (void) sink;
    return FALSE;
#endif
}

GstStructure *still_output_health(GstElement *sink)
{
    GstStructure *snapshot = NULL;
    if (has_output_health(sink))
        g_object_get(sink, "still-output-health-v1", &snapshot, NULL);
    return snapshot;
}

void still_output_wasapi_capabilities(gboolean *precision, gboolean *submission, gboolean *health)
{
    GstElement *sink = NULL;
#ifdef G_OS_WIN32
    sink = gst_element_factory_make("wasapi2sink", NULL);
#endif
    *precision = still_output_has_precision_policy(sink);
    *submission = *precision && still_output_has_submissions(sink);
    *health = has_output_health(sink);
    g_clear_pointer(&sink, gst_object_unref);
}

GstStructure *still_output_submission(GstElement *sink)
{
    GstStructure *snapshot = NULL;
    if (still_output_has_submissions(sink))
        g_object_get(sink, "still-submission", &snapshot, NULL);
    return snapshot;
}

static GstElement *make_default_sink(GError **error)
{
    GstElement *sink = NULL;
#ifdef G_OS_WIN32
    sink = gst_element_factory_make("wasapi2sink", NULL);
    if (!sink)
        sink = gst_element_factory_make("wasapisink", NULL);
    if (sink && has_rw_property(sink, "exclusive", G_TYPE_BOOLEAN))
        g_object_set(sink, "exclusive", FALSE, NULL);
    if (sink && has_rw_property(sink, "continue-on-error", G_TYPE_BOOLEAN))
        g_object_set(sink, "continue-on-error", FALSE, NULL);
#elif defined(__linux__)
    sink = gst_element_factory_make("pulsesink", NULL);
    if (!sink) {
        sink = gst_element_factory_make("alsasink", NULL);
        if (sink)
            g_object_set(sink, "device", "default", NULL);
    }
#endif
    if (!sink) {
        g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_SETTINGS,
                            "GStreamer could not load the system default audio sink.");
    }
    return sink;
}

GstElement *still_output_create(const gchar *id, GError **error)
{
    if (!id || g_str_equal(id, "default"))
        return make_default_sink(error);

#if defined(G_OS_WIN32) || defined(__linux__)
    if (g_str_has_prefix(id, output_prefix)) {
        GstElement *sink = make_platform_sink(error);
        if (!sink)
            return NULL;

        GPtrArray *outputs = g_ptr_array_new_with_free_func(free_output);
        gboolean enumerated = collect_outputs(outputs, error);
        const StillOutput *output = enumerated ? find_output(outputs, id) : NULL;
        gboolean configured = output && configure_sink(sink, output, error);
        if (enumerated && !output) {
            g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_NOT_FOUND,
                                "The selected audio output is no longer available.");
        }
        g_ptr_array_unref(outputs);
        if (configured)
            return sink;
        gst_object_unref(sink);
        return NULL;
    }
#endif

    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_NOT_FOUND,
                        "The selected audio output is unavailable on this platform.");
    return NULL;
}
