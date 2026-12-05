#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif

#include "gst-media-source.h"
#include "still-dop-guard.h"

#include <gst/app/gstappsrc.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

typedef struct {
  guint64 device;
  guint64 inode;
  guint64 size;
  gint64 modified;
  gint64 changed;
} MediaIdentity;

typedef struct {
  gint references;
  MediaIdentity identity;
#ifdef _WIN32
  HANDLE file;
#else
  int file;
#endif
} MediaSource;

typedef struct {
  MediaSource *source;
  GMutex lock;
  guint64 offset;
  guint64 seek_generation;
} MediaReader;

typedef struct {
  StillMediaEntry entry;
  gchar *stream_uri;
  MediaSource *source;
  gint64 duration_ns;
} SequenceItem;

struct _StillMediaSequence {
  GMutex lock;
  StillMediaPcm pcm;
  guint first;
  guint count;
  SequenceItem *items[STILL_MEDIA_WINDOW];
  guint offered;
  gboolean preparing;
  gboolean cancelled;
  gboolean ended;
};

#ifdef _WIN32
static gboolean
file_time_ns(LARGE_INTEGER stamp, gint64 *result)
{
  const gint64 epoch = G_GINT64_CONSTANT(116444736000000000);
  const gint64 value = stamp.QuadPart;
  if (value < epoch + G_MININT64 / 100 || value > epoch + G_MAXINT64 / 100)
    return FALSE;
  *result = (value - epoch) * 100;
  return TRUE;
}

static gboolean
read_identity(MediaSource *source, MediaIdentity *identity)
{
  BY_HANDLE_FILE_INFORMATION file;
  FILE_BASIC_INFO basic;

  if (!GetFileInformationByHandle(source->file, &file) ||
      !GetFileInformationByHandleEx(source->file, FileBasicInfo, &basic, sizeof(basic)) ||
      (file.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
      file.nNumberOfLinks != 1)
    return FALSE;
  identity->device = file.dwVolumeSerialNumber;
  identity->inode = ((guint64) file.nFileIndexHigh << 32) | file.nFileIndexLow;
  identity->size = ((guint64) file.nFileSizeHigh << 32) | file.nFileSizeLow;
  return file_time_ns(basic.LastWriteTime, &identity->modified) &&
      file_time_ns(basic.ChangeTime, &identity->changed);
}

static gboolean
open_media(MediaSource *source, const gchar *filename)
{
  gchar *extended_path;
  if (g_str_has_prefix(filename, "\\\\?\\")) {
    extended_path = g_strdup(filename);
  } else if (g_str_has_prefix(filename, "\\\\")) {
    extended_path = g_strconcat("\\\\?\\UNC\\", filename + 2, NULL);
  } else {
    extended_path = g_strconcat("\\\\?\\", filename, NULL);
  }
  gunichar2 *wide_path;
  for (gchar *cursor = extended_path + 4; *cursor != '\0'; cursor++) {
    if (*cursor == '/')
      *cursor = '\\';
  }
  wide_path = g_utf8_to_utf16(extended_path, -1, NULL, NULL, NULL);
  g_free(extended_path);
  if (wide_path == NULL)
    return FALSE;
  source->file = CreateFileW((const WCHAR *) wide_path, GENERIC_READ, FILE_SHARE_READ, NULL,
      OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_RANDOM_ACCESS, NULL);
  g_free(wide_path);
  /* The disk handle is fixed for the lifetime of the verified source. */
  return source->file != INVALID_HANDLE_VALUE && GetFileType(source->file) == FILE_TYPE_DISK;
}

static void
close_media(MediaSource *source)
{
  if (source->file != NULL && source->file != INVALID_HANDLE_VALUE) {
    CloseHandle(source->file);
    source->file = INVALID_HANDLE_VALUE;
  }
}

static gboolean
read_at(MediaSource *source, guint8 *bytes, gsize length, guint64 offset)
{
  OVERLAPPED position = {0};
  DWORD read;

  /* A synchronous handle completes the read before this structure goes out of scope. */
  position.Offset = (DWORD) offset;
  position.OffsetHigh = (DWORD) (offset >> 32);
  return ReadFile(source->file, bytes, (DWORD) length, &read, &position) && read == length;
}
#else
static gboolean
timespec_ns(struct timespec stamp, gint64 *result)
{
  const gint64 scale = G_GINT64_CONSTANT(1000000000);
  if (stamp.tv_sec < G_MININT64 / scale || stamp.tv_sec > (G_MAXINT64 - stamp.tv_nsec) / scale)
    return FALSE;
  *result = ((gint64) stamp.tv_sec) * scale + stamp.tv_nsec;
  return TRUE;
}

static gboolean
read_identity(MediaSource *source, MediaIdentity *identity)
{
  struct stat file;

  if (fstat(source->file, &file) != 0 || !S_ISREG(file.st_mode) || file.st_nlink != 1 || file.st_size < 0)
    return FALSE;
  identity->device = (guint64) file.st_dev;
  identity->inode = (guint64) file.st_ino;
  identity->size = (guint64) file.st_size;
  return timespec_ns(file.st_mtim, &identity->modified) &&
      timespec_ns(file.st_ctim, &identity->changed);
}

static gboolean
open_media(MediaSource *source, const gchar *filename)
{
  source->file = open(filename, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
  return source->file >= 0;
}

static void
close_media(MediaSource *source)
{
  if (source->file >= 0)
    close(source->file);
}

static gboolean
read_at(MediaSource *source, guint8 *bytes, gsize length, guint64 offset)
{
  gsize done = 0;
  while (done < length) {
    const ssize_t size = pread(source->file, bytes + done, length - done, (off_t) (offset + done));
    if (size < 0 && errno == EINTR)
      continue;
    if (size <= 0)
      return FALSE;
    done += (gsize) size;
  }
  return TRUE;
}
#endif

static gboolean
identity_matches(MediaSource *source)
{
  MediaIdentity actual;
  const MediaIdentity *expected = &source->identity;
  return read_identity(source, &actual) && actual.device == expected->device &&
      actual.inode == expected->inode && actual.size == expected->size &&
      actual.modified == expected->modified && actual.changed == expected->changed;
}

static gboolean
wave_pcm(MediaSource *source, const guint8 *header, StillMediaPcm *pcm)
{
  const guint64 end = (guint64) GST_READ_UINT32_LE(header + 4) + 8;
  guint64 offset = 12;
  guint frame_bytes = 0;
  if (end > source->identity.size || end < offset || memcmp(header + 8, "WAVE", 4) != 0)
    return FALSE;

  for (guint chunk = 0; chunk < 64 && offset + 8 <= end; chunk++) {
    guint8 item[8];
    if (!read_at(source, item, sizeof(item), offset))
      return FALSE;
    const guint64 length = GST_READ_UINT32_LE(item + 4);
    offset += sizeof(item);
    if (length > end - offset)
      return FALSE;
    if (memcmp(item, "fmt ", 4) == 0) {
      guint8 fmt[40] = {0};
      if (frame_bytes || length < 16 || !read_at(source, fmt, (gsize) MIN(length, sizeof(fmt)), offset))
        return FALSE;
      guint format = GST_READ_UINT16_LE(fmt);
      pcm->channels = GST_READ_UINT16_LE(fmt + 2);
      pcm->rate = GST_READ_UINT32_LE(fmt + 4);
      frame_bytes = GST_READ_UINT16_LE(fmt + 12);
      pcm->container_bits = GST_READ_UINT16_LE(fmt + 14);
      pcm->valid_bits = pcm->container_bits;
      if (format == 0xfffe) {
        const guint8 subtype_tail[] = {0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71};
        const guint extension = GST_READ_UINT16_LE(fmt + 16);
        if (length < sizeof(fmt) || extension < 22 || extension > length - 18 ||
            memcmp(fmt + 26, subtype_tail, sizeof(subtype_tail)) != 0)
          return FALSE;
        pcm->valid_bits = GST_READ_UINT16_LE(fmt + 18);
        pcm->channel_mask = GST_READ_UINT32_LE(fmt + 20);
        format = GST_READ_UINT16_LE(fmt + 24);
      }
      if ((format != 1 && format != 3) || pcm->channels == 0 || pcm->channels > 64 ||
          pcm->rate < 1 || pcm->rate > 768000 ||
          pcm->valid_bits == 0 || pcm->valid_bits > pcm->container_bits ||
          (format == 3 ? ((pcm->container_bits != 32 && pcm->container_bits != 64) ||
                         pcm->valid_bits != pcm->container_bits) :
                         (pcm->container_bits < 8 || pcm->container_bits > 32 || pcm->container_bits % 8 != 0)) ||
          frame_bytes != pcm->channels * (pcm->container_bits / 8) ||
          GST_READ_UINT32_LE(fmt + 8) != pcm->rate * frame_bytes)
        return FALSE;
      guint mask_channels = 0;
      for (guint mask = pcm->channel_mask; mask; mask &= mask - 1)
        mask_channels++;
      if (pcm->channel_mask && mask_channels != pcm->channels)
        return FALSE;
      pcm->format = format == 1 ? STILL_MEDIA_PCM_WAVE : STILL_MEDIA_PCM_FLOAT;
    } else if (memcmp(item, "data", 4) == 0) {
      if (!frame_bytes || !length || length % frame_bytes != 0)
        return FALSE;
      pcm->frames = length / frame_bytes;
      return TRUE;
    }
    offset += length + (length & 1u);
  }
  return FALSE;
}

static gboolean
inspect_pcm(MediaSource *source, StillMediaPcm *pcm)
{
  guint8 header[42];
  StillMediaPcm found = {0};
  if (source->identity.size < sizeof(header) ||
      !read_at(source, header, sizeof(header), 0))
    return FALSE;

  if (memcmp(header, "RIFF", 4) == 0) {
    if (!wave_pcm(source, header, &found))
      return FALSE;
  } else if (memcmp(header, "fLaC", 4) == 0 && (header[4] & 0x7fu) == 0 &&
             header[5] == 0 && header[6] == 0 && header[7] == 34) {
    const guint64 info = GST_READ_UINT64_BE(header + 18);
    found.format = STILL_MEDIA_PCM_FLAC;
    found.rate = (guint) (info >> 44);
    found.channels = (guint) ((info >> 41) & 7u) + 1;
    found.valid_bits = (guint) ((info >> 36) & 31u) + 1;
    found.frames = info & ((G_GUINT64_CONSTANT(1) << 36) - 1);
    const guint min_block = GST_READ_UINT16_BE(header + 8);
    const guint max_block = GST_READ_UINT16_BE(header + 10);
    if (found.rate == 0 || found.rate > 655350 || found.valid_bits < 4 ||
        min_block < 16 || max_block < min_block)
      return FALSE;
  } else {
    return FALSE;
  }

  if (gst_util_uint64_scale_round(found.frames, GST_SECOND, found.rate) > G_GUINT64_CONSTANT(9007199254740991) ||
      !identity_matches(source))
    return FALSE;
  *pcm = found;
  return TRUE;
}

gboolean
still_media_pcm_matches(const StillMediaPcm *pcm, const GstAudioInfo *decoded)
{
  if (pcm->format == STILL_MEDIA_PCM_UNKNOWN ||
      pcm->rate != (guint) GST_AUDIO_INFO_RATE(decoded) ||
      pcm->channels != (guint) GST_AUDIO_INFO_CHANNELS(decoded))
    return FALSE;

  const guint width = (guint) GST_AUDIO_INFO_WIDTH(decoded);
  const guint depth = (guint) GST_AUDIO_INFO_DEPTH(decoded);
  if (pcm->format == STILL_MEDIA_PCM_FLAC)
    return GST_AUDIO_INFO_IS_INTEGER(decoded) && GST_AUDIO_INFO_IS_SIGNED(decoded) && depth >= pcm->valid_bits;

  /* The pinned wavparse emits the RIFF words without repacking. A reduced
   * valid count describes left-aligned data in the full-width decoded word. */
  return GST_AUDIO_INFO_LAYOUT(decoded) == GST_AUDIO_LAYOUT_INTERLEAVED &&
      width == pcm->container_bits && depth == width &&
      (width == 8 || GST_AUDIO_INFO_IS_LITTLE_ENDIAN(decoded)) &&
      (pcm->format == STILL_MEDIA_PCM_FLOAT ? GST_AUDIO_INFO_IS_FLOAT(decoded) :
       GST_AUDIO_INFO_IS_INTEGER(decoded) && GST_AUDIO_INFO_IS_SIGNED(decoded) == (width != 8));
}

static gboolean
same_pcm_format(const StillMediaPcm *a, const StillMediaPcm *b)
{
  return a->format == b->format && a->rate == b->rate && a->channels == b->channels &&
      a->valid_bits == b->valid_bits && a->container_bits == b->container_bits &&
      a->channel_mask == b->channel_mask && b->frames != 0;
}

static void
media_source_unref(gpointer data)
{
  MediaSource *source = data;
  if (g_atomic_int_dec_and_test(&source->references)) {
    close_media(source);
    g_free(source);
  }
}

static void
media_reader_free(gpointer data)
{
  MediaReader *reader = data;
  media_source_unref(reader->source);
  g_mutex_clear(&reader->lock);
  g_free(reader);
}

static gboolean
seek_source(GstAppSrc *appsrc, guint64 offset, gpointer data)
{
  MediaReader *reader = data;
  (void) appsrc;
  if (offset > reader->source->identity.size)
    return FALSE;
  g_mutex_lock(&reader->lock);
  reader->offset = offset;
  reader->seek_generation++;
  g_mutex_unlock(&reader->lock);
  return TRUE;
}

static void
read_source(GstAppSrc *appsrc, guint requested, gpointer data)
{
  const gsize max_read = 16 * 1024 * 1024;
  MediaReader *reader = data;
  MediaSource *source = reader->source;
  GstBuffer *buffer = NULL;
  GstMapInfo region;
  gsize length;
  guint64 start, generation;
  gboolean valid = FALSE;

  g_mutex_lock(&reader->lock);
  start = reader->offset;
  generation = reader->seek_generation;
  const guint64 want = requested ? (guint64) requested : 65536u;
  length = (gsize) MIN(MIN(want, (guint64) max_read), source->identity.size - start);
  const gboolean at_end = start == source->identity.size;
  if (at_end) {
    valid = identity_matches(source);
  } else if (length > 0 && length <= max_read) {
    buffer = gst_buffer_new_allocate(NULL, length, NULL);
    if (buffer != NULL && gst_buffer_map(buffer, &region, GST_MAP_WRITE)) {
      /* Validate before publishing bytes from the pinned handle. Windows denies
       * shared writes, while POSIX writers can change the inode during pread. */
      valid = read_at(source, region.data, length, start) && identity_matches(source);
      gst_buffer_unmap(buffer, &region);
    }
    if (valid) {
      GST_BUFFER_OFFSET(buffer) = start;
      GST_BUFFER_OFFSET_END(buffer) = start + length;
    }
  }
  g_mutex_unlock(&reader->lock);

  if (valid && at_end) {
    gst_app_src_end_of_stream(appsrc);
  } else if (valid) {
    /* A flushing seek can refuse a pushed buffer. Keep the read position
     * matched to bytes accepted by appsrc, and never overwrite a newer seek. */
    if (gst_app_src_push_buffer(appsrc, buffer) == GST_FLOW_OK) {
      g_mutex_lock(&reader->lock);
      if (reader->seek_generation == generation && reader->offset == start)
        reader->offset = start + length;
      g_mutex_unlock(&reader->lock);
    }
  } else {
    if (buffer != NULL)
      gst_buffer_unref(buffer);
    GST_ELEMENT_ERROR(appsrc, RESOURCE, READ, ("The opened local audio file changed or could not be read."), (NULL));
    gst_app_src_end_of_stream(appsrc);
  }
}

static void
set_up_source(GstElement *pipeline, GstElement *source_element, gpointer data)
{
  MediaSource *source = data;
  GstAppSrcCallbacks callbacks = {0};
  (void) pipeline;

  if (!GST_IS_APP_SRC(source_element))
    return;

  GstAppSrc *appsrc = GST_APP_SRC(source_element);
  /* Each appsrc has its own position even when it shares the verified handle. */
  MediaReader *reader = g_new0(MediaReader, 1);
  g_atomic_int_inc(&source->references);
  reader->source = source;
  g_mutex_init(&reader->lock);
  callbacks.need_data = read_source;
  callbacks.seek_data = seek_source;
  g_object_set(appsrc, "blocksize", (guint) 65536, NULL);
  gst_app_src_set_size(appsrc, (gint64) source->identity.size);
  gst_app_src_set_stream_type(appsrc, GST_APP_STREAM_TYPE_RANDOM_ACCESS);
  gst_app_src_set_callbacks(appsrc, &callbacks, reader, media_reader_free);
}

static MediaSource *
open_verified_media(const gchar *uri, const gchar *file_witness, GError **error)
{
  MediaSource *source;
  gchar *filename, *actual;
  gboolean matches;

  filename = g_filename_from_uri(uri, NULL, NULL);
  if (filename == NULL || !g_path_is_absolute(filename)) {
    g_free(filename);
    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_OPEN_READ, "The local audio URI is invalid.");
    return NULL;
  }
  source = g_new0(MediaSource, 1);
#ifdef _WIN32
  source->file = INVALID_HANDLE_VALUE;
#else
  source->file = -1;
#endif
  source->references = 1;
  if (!open_media(source, filename) || !read_identity(source, &source->identity) ||
      source->identity.inode == 0 || source->identity.size == 0 || source->identity.size > G_MAXINT64) {
    g_free(filename);
    media_source_unref(source);
    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_OPEN_READ,
        "The verified local audio file could not be opened.");
    return NULL;
  }
  g_free(filename);
  actual = g_strdup_printf("%" G_GUINT64_FORMAT ":%" G_GUINT64_FORMAT ":%" G_GUINT64_FORMAT ":%" G_GINT64_FORMAT
      ":%" G_GINT64_FORMAT, source->identity.device, source->identity.inode, source->identity.size,
      source->identity.modified, source->identity.changed);
  matches = g_strcmp0(actual, file_witness) == 0;
  g_free(actual);
  if (!matches) {
    media_source_unref(source);
    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_OPEN_READ,
        "The verified local audio file changed before opening.");
    return NULL;
  }
  return source;
}

static gboolean
reject_dsd(MediaSource *source, const gchar *uri, GError **error)
{
  guint8 header[16];
  const gsize size = (gsize) MIN(source->identity.size, sizeof(header));
  if (!read_at(source, header, size, 0)) {
    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_READ, "The verified source header could not be read.");
    return FALSE;
  }
  gchar *filename = g_filename_from_uri(uri, NULL, NULL);
  const gboolean dsd = still_dop_guard_is_dsd_source(filename, header, size);
  g_free(filename);
  if (dsd)
    g_set_error_literal(error, STILL_DOP_GUARD_ERROR, STILL_DOP_GUARD_ENCODED,
        "DSD requires a verified dedicated output. PCM playback is prohibited.");
  return !dsd;
}

gboolean
still_media_source_bind(GstElement *pipeline, const gchar *uri,
    const gchar *file_witness, StillMediaPcm *pcm, GError **error)
{
  if (file_witness == NULL) {
    /* The caller admits this path only in explicit native test mode. */
    g_object_set(pipeline, "uri", uri, NULL);
    return TRUE;
  }
  MediaSource *source = open_verified_media(uri, file_witness, error);
  if (!source)
    return FALSE;
  if (!reject_dsd(source, uri, error)) {
    media_source_unref(source);
    return FALSE;
  }
  inspect_pcm(source, pcm);
  g_object_set_data_full(G_OBJECT(pipeline), "still-pinned-media", source, media_source_unref);
  g_signal_connect(pipeline, "source-setup", G_CALLBACK(set_up_source), source);
  g_object_set(pipeline, "uri", "appsrc://", NULL);
  return TRUE;
}

static void
free_sequence_item(SequenceItem *item)
{
  g_free((gchar *) item->entry.uri);
  g_free((gchar *) item->entry.witness);
  g_free(item->stream_uri);
  g_clear_pointer(&item->source, media_source_unref);
  g_free(item);
}

static SequenceItem *
sequence_item(StillMediaSequence *sequence, guint index)
{
  return sequence->items[index % STILL_MEDIA_WINDOW];
}

static void
append_sequence_item(StillMediaSequence *sequence, const StillMediaEntry *entry)
{
  SequenceItem *item = g_new0(SequenceItem, 1);
  item->entry.token = entry->token;
  item->entry.uri = g_strdup(entry->uri);
  item->entry.witness = g_strdup(entry->witness);
  item->stream_uri = g_strdup_printf("appsrc://still-album/%u", sequence->count);
  item->duration_ns = -1;
  sequence->items[sequence->count++ % STILL_MEDIA_WINDOW] = item;
}

static void
free_media_sequence(gpointer data)
{
  StillMediaSequence *sequence = data;
  for (guint i = sequence->first; i < sequence->count; i++)
    free_sequence_item(sequence_item(sequence, i));
  g_mutex_clear(&sequence->lock);
  g_free(sequence);
}

static void
set_up_sequence_source(GstElement *pipeline, GstElement *element, gpointer data)
{
  StillMediaSequence *sequence = data;
  if (!GST_IS_APP_SRC(element))
    return;

  gchar *uri = gst_uri_handler_get_uri(GST_URI_HANDLER(element));
  gboolean bound = FALSE;
  g_mutex_lock(&sequence->lock);
  for (guint i = sequence->first; i <= sequence->offered; i++) {
    SequenceItem *item = sequence_item(sequence, i);
    if (item->source && g_strcmp0(uri, item->stream_uri) == 0) {
      set_up_source(pipeline, element, item->source);
      if (i > sequence->first)
        g_clear_pointer(&sequence_item(sequence, i - 1)->source, media_source_unref);
      bound = TRUE;
      break;
    }
  }
  g_mutex_unlock(&sequence->lock);
  g_free(uri);
  if (!bound) {
    GST_ELEMENT_ERROR(element, RESOURCE, OPEN_READ,
                      ("The requested album source has no verified file handle."), (NULL));
    gst_app_src_end_of_stream(GST_APP_SRC(element));
  }
}

static void
offer_sequence_source(GstElement *pipeline, gpointer data)
{
  StillMediaSequence *sequence = data;
  gchar *current_uri = NULL;
  g_object_get(pipeline, "current-uri", &current_uri, NULL);
  g_mutex_lock(&sequence->lock);
  const guint next = sequence->offered + 1;
  const gboolean same_stream = g_strcmp0(current_uri, sequence_item(sequence, sequence->offered)->stream_uri) == 0;
  if (same_stream && next >= sequence->count)
    sequence->ended = TRUE;
  if (sequence->cancelled || sequence->preparing || sequence->ended || !same_stream) {
    g_mutex_unlock(&sequence->lock);
    g_free(current_uri);
    return;
  }
  sequence->preparing = TRUE;
  SequenceItem *item = sequence_item(sequence, next);
  g_mutex_unlock(&sequence->lock);
  g_free(current_uri);

  MediaSource *source = open_verified_media(item->entry.uri, item->entry.witness, NULL);
  StillMediaPcm pcm = {0};
  const gboolean compatible = source && reject_dsd(source, item->entry.uri, NULL) && inspect_pcm(source, &pcm) && same_pcm_format(&sequence->pcm, &pcm);

  g_mutex_lock(&sequence->lock);
  const gchar *uri = NULL;
  if (compatible && !sequence->cancelled) {
    item->source = g_steal_pointer(&source);
    item->duration_ns = (gint64) gst_util_uint64_scale_round(pcm.frames, GST_SECOND, pcm.rate);
    sequence->offered = next;
    uri = item->stream_uri;
  } else {
    sequence->cancelled = TRUE;
  }
  sequence->preparing = FALSE;
  g_mutex_unlock(&sequence->lock);
  g_clear_pointer(&source, media_source_unref);
  if (uri)
    g_object_set(pipeline, "uri", uri, NULL);
}

StillMediaSequence *
still_media_sequence_bind(GstElement *pipeline, const StillMediaEntry *entries, guint count,
    StillMediaPcm *pcm, GError **error)
{
  if (!entries || count == 0 || count > STILL_MEDIA_WINDOW) {
    g_set_error_literal(error, GST_RESOURCE_ERROR, GST_RESOURCE_ERROR_OPEN_READ, "The media sequence count is invalid.");
    return NULL;
  }
  MediaSource *source = open_verified_media(entries[0].uri, entries[0].witness, error);
  if (!source)
    return NULL;

  if (!reject_dsd(source, entries[0].uri, error)) {
    media_source_unref(source);
    return NULL;
  }
  StillMediaSequence *sequence = g_new0(StillMediaSequence, 1);
  g_mutex_init(&sequence->lock);
  for (guint i = 0; i < count; i++)
    append_sequence_item(sequence, &entries[i]);
  SequenceItem *first = sequence_item(sequence, 0);
  first->source = source;
  inspect_pcm(source, &sequence->pcm);
  *pcm = sequence->pcm;
  if (!pcm->frames || pcm->channels > 2) {
    sequence->cancelled = TRUE;
  } else {
    first->duration_ns = (gint64) gst_util_uint64_scale_round(sequence->pcm.frames, GST_SECOND, sequence->pcm.rate);
  }
  g_object_set_data_full(G_OBJECT(pipeline), "still-pinned-media-sequence", sequence, free_media_sequence);
  g_signal_connect(pipeline, "source-setup", G_CALLBACK(set_up_sequence_source), sequence);
  g_signal_connect(pipeline, "about-to-finish", G_CALLBACK(offer_sequence_source), sequence);
  g_object_set(pipeline, "uri", first->stream_uri, NULL);
  return sequence;
}

gboolean
still_media_sequence_entry(StillMediaSequence *sequence, guint index, StillMediaEntry *entry, gint64 *duration_ns)
{
  g_mutex_lock(&sequence->lock);
  const gboolean available = index >= sequence->first && index <= sequence->offered;
  if (available) {
    SequenceItem *item = sequence_item(sequence, index);
    *entry = item->entry;
    *duration_ns = item->duration_ns;
  }
  g_mutex_unlock(&sequence->lock);
  return available;
}

gboolean
still_media_sequence_append(StillMediaSequence *sequence, guint current_index, gint64 tail_token,
    const StillMediaEntry *entries, guint count)
{
  g_mutex_lock(&sequence->lock);
  gboolean allowed = !sequence->cancelled && !sequence->ended && current_index >= sequence->first &&
      current_index <= sequence->offered && count <= G_MAXUINT - sequence->count &&
      sequence->count - current_index + count <= STILL_MEDIA_WINDOW &&
      sequence_item(sequence, sequence->count - 1)->entry.token == tail_token;
  for (guint i = 0; allowed && i < count; i++) {
    allowed = entries[i].token > tail_token;
    tail_token = entries[i].token;
  }
  if (allowed) {
    while (sequence->first < current_index) {
      free_sequence_item(sequence_item(sequence, sequence->first));
      sequence->first++;
    }
    for (guint i = 0; i < count; i++)
      append_sequence_item(sequence, &entries[i]);
  }
  g_mutex_unlock(&sequence->lock);
  return allowed;
}

gboolean
still_media_sequence_cancel(StillMediaSequence *sequence, guint current_index)
{
  g_mutex_lock(&sequence->lock);
  const gboolean in_current = sequence->offered == current_index;
  if (in_current)
    sequence->cancelled = TRUE;
  g_mutex_unlock(&sequence->lock);
  return in_current;
}
