'use strict';

const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {normalizePcmPreferences, pcmMeasurementProfile, projectPcmMeasurement, resolvePcmPolicy,
  encodePcmPlan, pcmPlansCanContinue} = require('../src/main/hifi-pcm-policy');

const fixtureDevice = 'wasapi:{0.0.0.00000000}.{fixture-device}';
const other = 'wasapi:{0.0.0.00000000}.{other}';
const fixed = (deviceId, sourceRate, targetRate) => ({deviceId, sourceRate, mode: 'fixed', targetRate});
const preferences = (rateRules = [], mode = 'off', targetLufs = -18, truePeakDbtp = -1) =>
  ({version: 1, rateRules, loudness: {mode, targetLufs, truePeakDbtp}});
const route = (settings, more) => resolvePcmPolicy({preferences: settings, deviceId: fixtureDevice, sourceRate: 44100, ...more});
const db = value => 20 * Math.log10(value);
const hash = value => createHash('sha256').update(value).digest('hex');

function analyzed({witness, startNs = 0, stopNs = -1, sourceRate = 48000, measuredRate = sourceRate,
  integratedLufs, truePeakDbtp, totalFrames = sourceRate, layout = ['FL', 'FR']}) {
  const startFrame = Math.round(startNs / 1e9 * sourceRate);
  const endFrame = stopNs === -1 ? totalFrames : Math.round(stopNs / 1e9 * sourceRate);
  const profile = pcmMeasurementProfile(measuredRate);
  const key = hash(JSON.stringify([witness, startNs, stopNs, profile, layout]));
  return {key, fileWitness: witness, source: {rate: sourceRate, layout, totalFrames},
    range: {requestedStartNs: startNs, requestedStopNs: stopNs, startFrame, endFrame, frames: endFrame - startFrame},
    measurement: {profile, rate: measuredRate, resampled: sourceRate !== measuredRate},
    integratedLufs, truePeakDbtp};
}

test('matches stable device and actual source rate without using another device or a default rule', () => {
  const saved = preferences([fixed(fixtureDevice, 44100, 48000), fixed(fixtureDevice, 48000, 96000), fixed(other, 44100, 192000)]);
  for (const [deviceId, sourceRate, expected] of [[fixtureDevice, 44100, 48000], [fixtureDevice, 48000, 96000], [other, 44100, 192000]]) {
    const plan = route(saved, {deviceId, sourceRate});
    assert.deepEqual(plan.rate, {status: 'pending-open', sourceRate, targetRate: expected, quality: 10});
    assert.equal(plan.measurementProfile, pcmMeasurementProfile(expected));
  }
  assert.equal(route(saved, {deviceId: other, sourceRate: 48000}).rate.status, 'follow-source');
  assert.equal(route(saved, {deviceId: 'default'}).active, false);
  assert.equal(route(saved, {sourceRate: undefined}).status, 'pending-source-rate');
  assert.equal(route(saved, {sourceRate: 88200}).measurementProfile, pcmMeasurementProfile(88200));
});

test('persists normalized rule and normalization settings across independent reads and accepts P0 data', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'still-pcm-prefs-'));
  const file = path.join(folder, 'preferences.json');
  t.after(() => {fs.rmSync(file, {force: true}); fs.rmdirSync(folder);});
  const original = normalizePcmPreferences(preferences([fixed(fixtureDevice, 44100, 48000)], 'album', -69.6, -1));
  fs.writeFileSync(file, JSON.stringify(original));
  const restarted = normalizePcmPreferences(JSON.parse(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(restarted, original);
  assert.deepEqual(normalizePcmPreferences({version: 1, precisionPolicy: 'preserve'}), preferences());
  assert.deepEqual(normalizePcmPreferences(undefined), preferences());
  assert.throws(() => normalizePcmPreferences({version: 2}), {code: 'PCM_INVALID_SETTINGS'});
});

test('reports conflicting and malformed rules, unavailable or changed endpoints, and disabled rules', () => {
  assert.equal(route(preferences([fixed(fixtureDevice, 44100, 48000), fixed(fixtureDevice, 44100, 96000)])).errorCode,
    'PCM_CONFLICTING_RULES');
  for (const bad of [fixed(fixtureDevice, '44100', 48000), fixed(fixtureDevice, 44100, NaN), fixed('default', 44100, 48000),
    {deviceId: fixtureDevice, sourceRate: 44100, mode: 'off', targetRate: 48000}])
    assert.equal(route(preferences([bad])).errorCode, 'PCM_INVALID_RULE');
  const saved = preferences([fixed(fixtureDevice, 44100, 48000)]);
  assert.equal(route(saved, {endpoint: {id: other}}).errorCode, 'PCM_DEVICE_CHANGED');
  assert.equal(route(saved, {endpoint: {id: fixtureDevice, available: false}}).errorCode, 'PCM_DEVICE_CHANGED');
  assert.equal(route(saved, {endpoint: {id: fixtureDevice, supportedRates: [44100]}}).errorCode, 'PCM_TARGET_RATE_UNSUPPORTED');
  assert.equal(route(saved, {endpoint: {id: fixtureDevice, supportedRates: [48000]}}).rate.status, 'pending-open');
  const disabled = route(preferences([{deviceId: fixtureDevice, sourceRate: 44100, mode: 'off'}]));
  assert.equal(disabled.rate.status, 'disabled');
  assert.equal(encodePcmPlan(disabled), null);
  assert.equal(encodePcmPlan(route(preferences([fixed(fixtureDevice, 44100, 44100)]))), null);
});

test('bypasses PCM policy for native DSD and DoP, and tracks a pending unity-gain measurement', () => {
  const saved = preferences([fixed(fixtureDevice, 44100, 48000)], 'track');
  for (const transport of ['dsd', 'dop']) assert.equal(route(saved, {transport}).status, 'not-pcm');
  const srcOnly = route(saved);
  assert.equal(srcOnly.loudness.status, 'pending-measurement');
  assert.equal(encodePcmPlan(srcOnly).split('|').slice(2).join('|'), '44100|48000|off|1|0|0');
  const missing = route(preferences([], 'album'), {sourceRate: 48000});
  assert.equal(missing.status, 'pending-measurement');
  assert.equal(missing.loudness.peakProtection, 'unverified');
  assert.equal(encodePcmPlan(missing), null);
});

test('only grants measured gain to a matching witness, half-open CUE range and destination profile', () => {
  const segment = {witness: 'one', startNs: 120000000, stopNs: 800000000};
  const profile = pcmMeasurementProfile(48000);
  const analysis = analyzed({...segment, sourceRate: 44100, measuredRate: 48000, integratedLufs: -35, truePeakDbtp: 0.8});
  const argumentsFor = {mode: 'track', analysis, segment, sourceRate: 44100, profile, sourceLayout: ['FL', 'FR']};
  const measurement = projectPcmMeasurement(argumentsFor);
  assert.equal(measurement.sourceKey, analysis.key);
  for (const wrong of [{segment: {...segment, startNs: 121000000}}, {segment: {...segment, witness: 'two'}},
    {profile: pcmMeasurementProfile(44100)}, {sourceLayout: ['FR', 'FL']},
    {analysis: {...analysis, range: {...analysis.range, startFrame: 0}}}]) {
    assert.equal(projectPcmMeasurement({...argumentsFor, ...wrong}), null);
  }
  const saved = preferences([fixed(fixtureDevice, 44100, 48000)], 'track', -18, -1);
  const options = {measurement, sourceKey: measurement.sourceKey};
  const protectedRoute = route(saved, options);
  assert.equal(protectedRoute.loudness.requestedGainDb, 17);
  assert.equal(protectedRoute.loudness.peakProtection, 'gain-limited');
  assert(protectedRoute.loudness.gain < 1);
  assert.equal(route(preferences([], 'track'), options).status, 'pending-measurement');
  assert.equal(route(saved, {...options, sourceKey: hash('stale')}).loudness.status, 'pending-measurement');
});

test('uses the same gain for the ordered mixed-profile album and disallows DSP across a queue boundary', () => {
  const saved = preferences([fixed(fixtureDevice, 44100, 48000)], 'album', -69.6);
  const tracks = [analyzed({witness: 'one', sourceRate: 44100, measuredRate: 48000,
    integratedLufs: -65, truePeakDbtp: -65}), analyzed({witness: 'two', sourceRate: 96000,
    integratedLufs: -61, truePeakDbtp: -61})];
  const orderedMembers = tracks.map(track => ({segment: {witness: track.fileWitness}, sourceRate: track.source.rate,
    profile: track.measurement.profile}));
  const analysis = {key: hash(tracks.map(track => track.key).join(',')), tracks, measurement: {scope: 'album', profile: null,
    rate: null, profiles: tracks.map(track => track.measurement.profile)}, integratedLufs: -62.6, truePeakDbtp: -61};
  const plans = orderedMembers.map((member, memberIndex) => {
    const params = {...member, mode: 'album', analysis, orderedMembers, memberIndex};
    const measurement = projectPcmMeasurement(params);
    assert.equal(projectPcmMeasurement({...params, orderedMembers: [...orderedMembers].reverse()}), null);
    return route(saved, {sourceRate: member.sourceRate, sourceKey: measurement.sourceKey, albumKey: measurement.key, measurement});
  });
  assert(plans.every(plan => Math.abs(plan.loudness.gainDb + 7) < 1e-9));
  assert.equal(pcmPlansCanContinue(...plans), false);
  assert.equal(pcmPlansCanContinue(plans[0], plans[0]), false);
  assert.equal(pcmPlansCanContinue(route(preferences()), route(preferences())), true);
  assert.equal(pcmPlansCanContinue(route(preferences()), route(preferences(), {deviceId: other})), false);
});

const nativeFixture = String.raw`
#include "still-pcm-processing.h"
#include <gst/base/gstbasesink.h>
#include <stdio.h>
#include <stdlib.h>

typedef struct MockSink {
    GstBaseSink parent;
    gchar *policy;
    guint rate;
    guint bits;
    guint renders;
} MockSink;
typedef GstBaseSinkClass MockSinkClass;
G_DEFINE_TYPE(MockSink, mock_sink, GST_TYPE_BASE_SINK)
static GstStaticPadTemplate mock_pad =
    GST_STATIC_PAD_TEMPLATE("sink", GST_PAD_SINK, GST_PAD_ALWAYS, GST_STATIC_CAPS_ANY);

static void mock_set(GObject *object, guint id, const GValue *value, GParamSpec *spec)
{
    (void) id;
    (void) spec;
    MockSink *sink = (MockSink *) object;
    g_free(sink->policy);
    sink->policy = g_value_dup_string(value);
}

static void mock_get(GObject *object, guint id, GValue *value, GParamSpec *spec)
{
    (void) id;
    (void) spec;
    g_value_set_string(value, ((MockSink *) object)->policy);
}

static GstFlowReturn mock_render(GstBaseSink *base, GstBuffer *buffer)
{
    (void) buffer;
    ++((MockSink *) base)->renders;
    return GST_FLOW_OK;
}

static void mock_finalize(GObject *object)
{
    g_free(((MockSink *) object)->policy);
    G_OBJECT_CLASS(mock_sink_parent_class)->finalize(object);
}

static void mock_sink_class_init(MockSinkClass *klass)
{
    GObjectClass *object = G_OBJECT_CLASS(klass);
    object->set_property = mock_set;
    object->get_property = mock_get;
    object->finalize = mock_finalize;
    g_object_class_install_property(object, 1, g_param_spec_string("still-precision-policy",
        "Precision policy", "Mode", "preserve", G_PARAM_READWRITE));
    gst_element_class_add_static_pad_template(GST_ELEMENT_CLASS(klass), &mock_pad);
    gst_element_class_set_static_metadata(GST_ELEMENT_CLASS(klass), "PCM contract sink", "Sink", "Offline sink", "STILL");
    klass->render = mock_render;
}

static void mock_sink_init(MockSink *sink)
{
    sink->policy = g_strdup("preserve");
    gst_base_sink_set_sync(GST_BASE_SINK(sink), FALSE);
}

static GstStructure *mock_endpoint(GstElement *element)
{
    MockSink *sink = (MockSink *) element;
    GstPad *pad = gst_element_get_static_pad(element, "sink");
    GstCaps *caps = gst_pad_get_current_caps(pad);
    gst_object_unref(pad);
    if (!caps)
        return NULL;
    gst_caps_unref(caps);
    if (!sink->rate)
        return NULL;
    return gst_structure_new("still-endpoint-pcm", "format", G_TYPE_STRING,
      sink->bits == 24 ? "S24_32LE" : "S32LE", "sampleRate", G_TYPE_INT, (gint) sink->rate,
      "bitsPerSample", G_TYPE_INT, (gint) sink->bits, "containerBits", G_TYPE_INT, 32,
      "channels", G_TYPE_INT, 2, "layout", G_TYPE_STRING, "interleaved", NULL);
}

int main(int argc, char **argv)
{
    gst_init(NULL, NULL);
    if (argc != 10)
        return 2;
    StillPcmPlan plan = {0};
    GError *error = NULL;
    const gchar *status = "OK";
    guint renders = 0;
    const gint64 start = g_ascii_strtoll(argv[4], NULL, 10), stop = g_ascii_strtoll(argv[5], NULL, 10);
    GstElement *pipeline = gst_pipeline_new(NULL);
    GstElement *source = gst_element_factory_make("filesrc", NULL);
    GstElement *parser = gst_element_factory_make("wavparse", NULL);
    const gboolean mock = !g_str_equal(argv[7], "file");
    GstElement *sink = mock ? g_object_new(mock_sink_get_type(), NULL) : gst_element_factory_make("filesink", NULL);
    if (!pipeline || !source || !parser || !sink)
        return 3;
    g_object_set(source, "location", argv[1], NULL);
    if (mock) {
        ((MockSink *) sink)->rate = (guint) g_ascii_strtoull(argv[7], NULL, 10);
        ((MockSink *) sink)->bits = (guint) g_ascii_strtoull(argv[8], NULL, 10);
    } else {
        g_object_set(sink, "location", argv[2], "sync", FALSE, NULL);
    }
    gst_bin_add_many(GST_BIN(pipeline), source, parser, sink, NULL);
    StillPcmProcessing *pcm = NULL;
    StillPcmStats stats = {0};
    if (still_pcm_plan_parse(argv[3], &plan, &error)) {
        pcm = still_pcm_processing_new(&plan, argv[9], TRUE, (guint) g_ascii_strtoull(argv[6], NULL, 10),
            sink, mock ? mock_endpoint : NULL, &error);
    }
    if (!pcm) {
        status = still_pcm_error_code(error);
        goto done;
    }
    GstElement *bin = still_pcm_processing_element(pcm);
    gst_bin_add(GST_BIN(pipeline), bin);
    if (!gst_element_link_many(source, parser, bin, sink, NULL)) {
        status = "LINK";
        goto done;
    }
    still_pcm_processing_expect_range(pcm, start, stop);
    GstBus *bus = gst_element_get_bus(pipeline);
    if (start || stop >= 0) {
        gst_element_set_state(pipeline, GST_STATE_PAUSED);
        if (gst_element_get_state(pipeline, NULL, NULL, 3 * GST_SECOND) == GST_STATE_CHANGE_SUCCESS) {
            if (!gst_element_seek(pipeline, 1.0, GST_FORMAT_TIME, GST_SEEK_FLAG_FLUSH | GST_SEEK_FLAG_ACCURATE,
                GST_SEEK_TYPE_SET, start, stop < 0 ? GST_SEEK_TYPE_NONE : GST_SEEK_TYPE_SET, stop)) {
                status = "SEEK";
                gst_object_unref(bus);
                goto done;
            }
        }
    }
    gst_element_set_state(pipeline, GST_STATE_PLAYING);
    GstMessage *message = gst_bus_timed_pop_filtered(bus, 5 * GST_SECOND, GST_MESSAGE_ERROR | GST_MESSAGE_EOS);
    if (!message) {
        status = "TIMEOUT";
    } else if (GST_MESSAGE_TYPE(message) == GST_MESSAGE_ERROR) {
        gchar *debug = NULL;
        gst_message_parse_error(message, &error, &debug);
        status = still_pcm_error_code(error);
        if (!status) {
            status = "PIPELINE";
            fprintf(stderr, "%s\n%s\n", error->message, debug ? debug : "");
        }
        g_free(debug);
    }
    g_clear_pointer(&message, gst_message_unref);
    gst_object_unref(bus);
    still_pcm_processing_snapshot(pcm, &stats);
    if (mock)
        renders = ((MockSink *) sink)->renders;
done:
    gst_element_set_state(pipeline, GST_STATE_NULL);
    gst_object_unref(pipeline);
    still_pcm_processing_free(pcm);
    still_pcm_plan_clear(&plan);
    g_clear_error(&error);
    printf("{\"status\":\"%s\",\"sourceRate\":%u,\"outputRate\":%u,\"sourceBits\":%u,"
           "\"sourceFrames\":%" G_GUINT64_FORMAT ",\"sourceFull\":%" G_GUINT64_FORMAT
           ",\"sourceOver\":%" G_GUINT64_FORMAT ",\"frames\":%" G_GUINT64_FORMAT
           ",\"preOver\":%" G_GUINT64_FORMAT ",\"outOver\":%" G_GUINT64_FORMAT
           ",\"outPeak\":%.17g,\"rangeMatched\":%d,\"appliedSrc\":%d,\"appliedGain\":%d,"
           "\"verified\":%d,\"endpointBits\":%u,\"renders\":%u}\n",
           status ? status : "UNKNOWN", stats.source_rate, stats.output_rate, stats.source_valid_bits,
           stats.source_frames, stats.source_full_scale_samples, stats.source_over_full_scale_samples,
           stats.processed_frames, stats.pre_gain_over_full_scale_samples, stats.output_over_full_scale_samples,
           stats.output_sample_peak, stats.range_matched, stats.src_applied, stats.gain_applied,
           stats.endpoint_verified, stats.endpoint_valid_bits, renders);
    return 0;
}
`;

const quantizerFixture = String.raw`
#include <windows.h>
#include <audioclient.h>
#include <gst/audio/audio.h>
#include <cstdio>
#include <cstdlib>
#include "still-wasapi-exclusive.hpp"

int main(int argc, char **argv)
{
    if (argc != 4)
        return 2;
    const auto depth = static_cast<guint>(std::strtoul(argv[3], nullptr, 10));
    gchar *input = nullptr;
    gsize bytes = 0;
    if ((depth != 24 && depth != 32) || !g_file_get_contents(argv[1], &input, &bytes, nullptr) ||
        bytes % (sizeof(double) * 2))
        return 3;
    GstAudioInfo info;
    gst_audio_info_init(&info);
    gst_audio_info_set_format(&info, GST_AUDIO_FORMAT_F64LE, 48000, 2, nullptr);
    StillWasapiLayout layout;
    layout.channels = 2;
    layout.mask = 3;
    layout.legacy = true;
    layout.source_order[1] = 1;
    StillWasapiFormat format;
    const HRESULT opened = still_wasapi_select_format(info, layout, 0, true, format,
        [depth](const StillWasapiFormat &candidate, bool &reject) {
            reject = candidate.packing.endpoint_floating || candidate.packing.endpoint_bytes != 4 ||
                     candidate.packing.endpoint_valid_bits != depth;
            return reject ? AUDCLNT_E_UNSUPPORTED_FORMAT : S_OK;
        });
    if (opened != S_OK)
        return 5;
    const auto frames = static_cast<guint>(bytes / (sizeof(double) * 2));
    auto *output = g_new(BYTE, static_cast<gsize>(frames) * 8);
    StillWasapiGainRamp ramp;
    StillWasapiProcessing stats;
    ramp.Init(1.0, 48000);
    still_wasapi_pack_frames_ramped(format.packing, output, reinterpret_cast<BYTE *>(input), frames, 1.0, ramp, &stats);
    const gboolean saved = g_file_set_contents(argv[2], reinterpret_cast<gchar *>(output), static_cast<gssize>(frames) * 8, nullptr);
    printf("{\"frames\":%u,\"depth\":%u,\"tpdf\":%" G_GUINT64_FORMAT ",\"gain\":%.17g}\n",
        stats.frames, depth, stats.tpdf_samples, stats.gain_last);
    g_free(output);
    g_free(input);
    return saved ? 0 : 6;
}
`;

const emitNativeFixtures = process.argv[2] === '--emit-native-fixtures';
if (emitNativeFixtures) {
  const destination = process.argv[3];
  if (!path.isAbsolute(destination)) throw new TypeError('Pass an isolated absolute directory.');
  fs.writeFileSync(path.join(destination, 'pcm-contract.c'), nativeFixture, {flag: 'wx'});
  fs.writeFileSync(path.join(destination, 'pcm-quantizer.cpp'), quantizerFixture, {flag: 'wx'});
}

const {STILL_PCM_CONTRACT: contract, STILL_PCM_WASAPI_QUANT: quantizer, STILL_PCM_GST_LAUNCH: gstLaunch,
  STILL_PCM_CORPUS: corpus, STILL_PCM_EVIDENCE_DIR: evidence} = process.env;
const offlineOptions = {skip: (emitNativeFixtures ||
    ![contract, quantizer, gstLaunch, corpus, evidence].every(value => value && path.isAbsolute(value)))
  && 'Compile the isolated fixtures and set STILL_PCM_* paths to run offline PCM captures.'};

function loggedRun(label, executable, args) {
  const result = spawnSync(executable, args, {cwd: evidence, encoding: 'utf8', windowsHide: true, timeout: 15000});
  const {status, signal, stdout, stderr, error} = result;
  fs.writeFileSync(path.join(evidence, `${label}.run.json`),
    JSON.stringify({executable, args, status, signal, stdout, stderr, error: error?.message}, null, 2));
  assert.equal(error, undefined, `${label}: ${error?.message}`);
  assert.equal(status, 0, `${label}: ${stderr}`);
  return stdout;
}

function corpusManifest() {
  return JSON.parse(fs.readFileSync(path.join(corpus, 'manifest.json'), 'utf8'));
}

function copyFixture(manifest, id) {
  const file = manifest.files[id];
  const bytes = fs.readFileSync(path.join(corpus, file.path));
  assert.equal(hash(bytes), file.sha256);
  fs.writeFileSync(path.join(evidence, file.path), bytes);
  return file;
}

function native(label, input, wire, {start = 0, stop = -1, bits = 24, mode = 'file', endpointBits = 0,
  device = fixtureDevice} = {}) {
  const raw = `${label}.f64le`;
  const stats = JSON.parse(loggedRun(label, contract,
    [input, raw, wire, String(start), String(stop), String(bits), String(mode), String(endpointBits), device]));
  const bytes = mode === 'file' && stats.status === 'OK' ? fs.readFileSync(path.join(evidence, raw)) : null;
  return {raw, stats, bytes};
}

function reference(label, input, targetRate = null, sourceRate = null) {
  const raw = `${label}.f64le`;
  const f64 = 'audio/x-raw,format=F64LE,layout=interleaved';
  const parse = sourceRate ? ['rawaudioparse', 'format=pcm', 'pcm-format=f64le', 'num-channels=2',
    `sample-rate=${sourceRate}`] : ['wavparse'];
  const src = targetRate ? ['!', 'audioresample', 'quality=10', '!', `${f64},rate=${targetRate}`] : [];
  loggedRun(label, gstLaunch, ['-q', 'filesrc', `location=${input}`, '!', ...parse, '!', 'audioconvert',
    'dithering=none', 'noise-shaping=none', '!', f64, ...src, '!', 'filesink', `location=${raw}`, 'sync=false']);
  return fs.readFileSync(path.join(evidence, raw));
}

function summarize(label, stats) {
  fs.writeFileSync(path.join(evidence, `${label}.json`), JSON.stringify(stats, null, 2));
}

function peak(bytes, startFrame = 0, endFrame = bytes.length / 16) {
  let maximum = 0;
  for (let i = startFrame * 16; i < endFrame * 16; i += 8)
    maximum = Math.max(maximum, Math.abs(bytes.readDoubleLE(i)));
  return maximum;
}

function quantize(label, captured, depth) {
  const raw = `${label}.s32le`;
  const stats = JSON.parse(loggedRun(label, quantizer, [captured.raw, raw, String(depth)]));
  return {bytes: fs.readFileSync(path.join(evidence, raw)), stats};
}

function maxRescalingError(source, output, gain) {
  assert.equal(source.length, output.length);
  let maximum = 0;
  for (let i = 0; i < source.length; i += 8)
    maximum = Math.max(maximum, Math.abs(source.readDoubleLE(i) * gain - output.readDoubleLE(i)));
  return maximum;
}

test('native SRC matches independent F64 q10 output from the frozen source and checks the actual format', offlineOptions, () => {
  const manifest = corpusManifest();
  const source = copyFixture(manifest, 'm441-wav');
  const plan = route(preferences([fixed(fixtureDevice, 44100, 48000)]));
  const wire = encodePcmPlan(plan);
  const actual = native('src-output', source.path, wire);
  assert.equal(actual.stats.status, 'OK');
  assert.equal(actual.stats.sourceRate, 44100);
  assert.equal(actual.stats.outputRate, 48000);
  assert.equal(actual.stats.appliedSrc, 1);
  assert.equal(actual.stats.appliedGain, 0);
  assert.equal(actual.stats.sourceFrames, source.frames);
  assert.equal(actual.stats.frames, manifest.cases['src-match'].reference.frames);
  assert.equal(actual.stats.verified, 0);
  assert(db(peak(actual.bytes)) <= -60);
  const expected = reference('src-reference', source.path, 48000);
  assert.equal(hash(actual.bytes), hash(expected));
  const measured = quantize('src-quantized32', actual, 32);
  const original = fs.readFileSync(path.join(corpus, manifest.files['src-match-reference'].path));
  assert.equal(hash(original), manifest.cases['src-match'].reference.pcmSha256);
  assert.equal(measured.bytes.length, original.length);
  let maxError = 0, sumSquared = 0, differences = 0;
  for (let i = 0; i < measured.bytes.length; i += 4) {
    const delta = measured.bytes.readInt32LE(i) - original.readInt32LE(i);
    maxError = Math.max(maxError, Math.abs(delta));
    sumSquared += delta * delta;
    if (delta) ++differences;
  }
  assert(maxError <= 1);
  assert.equal(measured.stats.tpdf, 0);
  const limited = quantize('src-quantized24', actual, 24);
  let maxResidual = 0, sumResidual = 0;
  for (let i = 0; i < limited.bytes.length; i += 4) {
    const output = limited.bytes.readInt32LE(i) / 256;
    const residual = output - actual.bytes.readDoubleLE(i * 2) * 8388608;
    maxResidual = Math.max(maxResidual, Math.abs(residual));
    sumResidual += residual;
  }
  const meanResidual = sumResidual / (limited.bytes.length / 4);
  assert.equal(limited.stats.tpdf, limited.bytes.length / 4);
  assert(maxResidual <= 1.5);
  assert(Math.abs(meanResidual) <= 0.05);
  const accepted = native('endpoint-valid', source.path, wire, {mode: 48000, endpointBits: 24});
  assert.equal(accepted.stats.status, 'OK');
  assert.equal(accepted.stats.verified, 1);
  assert.equal(accepted.stats.endpointBits, 24);
  assert(accepted.stats.renders > 0);
  const s32 = copyFixture(manifest, 'b441-wav');
  const rejected = [
    [wire, {mode: 44100, endpointBits: 32}, 'PCM_TARGET_RATE_MISMATCH'],
    [wire, {mode: 48000, endpointBits: 24, bits: 0, input: s32.path}, 'PCM_PRECISION_UNSUPPORTED'],
    [wire, {mode: 0, endpointBits: 32}, 'PCM_TARGET_OPEN_UNVERIFIED'],
    [wire, {mode: 48000, endpointBits: 32, device: other}, 'PCM_DEVICE_CHANGED'],
    [wire.replace('|44100|', '|96000|'), {mode: 48000, endpointBits: 32}, 'PCM_SOURCE_CHANGED'],
    [wire.replace('|off|1|', '|off|2|'), {mode: 48000, endpointBits: 32}, 'PCM_INVALID_PLAN']
  ];
  for (const [badWire, options, code] of rejected) {
    const blocked = native(code.toLowerCase(), options.input || source.path, badWire, options);
    assert.equal(blocked.stats.status, code);
    assert.equal(blocked.stats.renders, 0);
  }
  summarize('src-result', {wire, sourceSha256: source.sha256, actual: {...actual.stats, sha256: hash(actual.bytes)},
    independentF64Sha256: hash(expected), capturedPeakDbfs: db(peak(actual.bytes)), quantized32: {
      ...measured.stats, sha256: hash(measured.bytes), differences, maxError, rms: Math.sqrt(sumSquared / (original.length / 4))
    }, quantized24: {...limited.stats, sha256: hash(limited.bytes), maxResidual, meanResidual},
    endpointMock: {accepted: accepted.stats, rejected: rejected.map(entry => entry[2])}});
});

test('native applied gain on a CUE range uses precisely that frozen half-open source interval', offlineOptions, () => {
  const manifest = corpusManifest();
  const source = copyFixture(manifest, 'm441-wav');
  const cue = manifest.cases['same-source-cue'].tracks[1];
  const measurement = analyzed({witness: source.sha256, startNs: cue.startNs, stopNs: cue.stopNs,
    sourceRate: source.sampleRate, integratedLufs: -60, truePeakDbtp: -60, totalFrames: source.frames});
  const projected = projectPcmMeasurement({mode: 'track', analysis: measurement,
    segment: {witness: source.sha256, startNs: cue.startNs, stopNs: cue.stopNs},
    sourceRate: source.sampleRate, profile: pcmMeasurementProfile(source.sampleRate)});
  const policy = route(preferences([], 'track', -63), {sourceKey: projected.sourceKey, measurement: projected});
  const wire = encodePcmPlan(policy);
  const actual = native('cue-gain', source.path, wire, {start: cue.startNs, stop: cue.stopNs});
  const expected = reference('cue-reference', source.path).subarray(cue.range[0] * 16, cue.range[1] * 16);
  assert.equal(actual.stats.status, 'OK');
  assert.equal(actual.stats.rangeMatched, 1);
  assert.equal(actual.stats.frames, cue.range[1] - cue.range[0]);
  assert.equal(actual.stats.sourceFrames, actual.stats.frames);
  assert.equal(actual.stats.appliedGain, 1);
  assert.equal(actual.stats.appliedSrc, 0);
  assert(maxRescalingError(expected, actual.bytes, policy.loudness.gain) < 1e-15);
  const fixedSettings = preferences([fixed(fixtureDevice, 44100, 48000)], 'track', -65);
  const srcAnalysis = analyzed({witness: source.sha256, startNs: cue.startNs, stopNs: cue.stopNs,
    sourceRate: source.sampleRate, measuredRate: 48000, integratedLufs: -60, truePeakDbtp: -60, totalFrames: source.frames});
  const srcEvidence = projectPcmMeasurement({mode: 'track', analysis: srcAnalysis,
    segment: {witness: source.sha256, startNs: cue.startNs, stopNs: cue.stopNs},
    sourceRate: source.sampleRate, profile: pcmMeasurementProfile(48000)});
  const fixedPolicy = route(fixedSettings, {measurement: srcEvidence, sourceKey: srcEvidence.sourceKey});
  const fixedActual = native('cue-src-and-gain', source.path, encodePcmPlan(fixedPolicy),
    {start: cue.startNs, stop: cue.stopNs});
  fs.writeFileSync(path.join(evidence, 'cue-reference-before-src.f64le'), expected);
  const fixedExpected = reference('cue-resampled-reference', 'cue-reference-before-src.f64le', 48000, 44100);
  assert.equal(fixedActual.stats.status, 'OK');
  assert.equal(fixedActual.stats.rangeMatched, 1);
  assert.equal(fixedActual.stats.sourceFrames, actual.stats.sourceFrames);
  assert.equal(fixedActual.stats.appliedSrc, 1);
  assert.equal(fixedActual.stats.appliedGain, 1);
  const srcAndGainMaxError = maxRescalingError(fixedExpected, fixedActual.bytes, fixedPolicy.loudness.gain);
  assert(srcAndGainMaxError < 1e-15);
  summarize('cue-result', {sourceSha256: source.sha256, cue, wire, stats: actual.stats,
    actualSha256: hash(actual.bytes), referenceSourceSegmentSha256: hash(expected),
    srcAndGain: {wire: encodePcmPlan(fixedPolicy), actualSha256: hash(fixedActual.bytes),
      referenceSegmentSha256: hash(fixedExpected), srcAndGainMaxError, stats: fixedActual.stats}});
});

test('native peak protection attenuates measured intersample overs, and quantization proves real clipping when overdriven',
  offlineOptions, () => {
    const manifest = corpusManifest();
    const source = copyFixture(manifest, 'true-peak');
    const referenceOversampled = reference('peak-input-reference', source.path, 192000);
    const interior = manifest.cases['true-peak'].sustainedInterior.map(frame => frame * 4);
    const inputPeakDbtp = db(peak(referenceOversampled, ...interior));
    const measuredDbtp = db(peak(referenceOversampled));
    assert(Math.abs(inputPeakDbtp - manifest.cases['true-peak'].analyticalTruePeakDbtp) < 0.3);
    assert(measuredDbtp > 0 && source.peakDbfs < 0);
    const analysis = analyzed({witness: source.sha256, integratedLufs: -22, truePeakDbtp: measuredDbtp,
      sourceRate: source.sampleRate, totalFrames: source.frames});
    const measurement = projectPcmMeasurement({mode: 'track', analysis, segment: {witness: source.sha256},
      sourceRate: source.sampleRate, profile: pcmMeasurementProfile(source.sampleRate)});
    const policy = route(preferences([], 'track', -12, -1), {sourceRate: 48000, sourceKey: analysis.key, measurement});
    assert.equal(policy.loudness.peakProtection, 'gain-limited');
    const normalized = native('peak-gain', source.path, encodePcmPlan(policy));
    assert.equal(normalized.stats.status, 'OK');
    const after = reference('peak-after-reference', normalized.raw, 192000, 48000);
    const afterDbtp = db(peak(after));
    assert(afterDbtp <= -1);
    assert(Math.abs(afterDbtp - measuredDbtp - policy.loudness.gainDb) < 1e-6);
    assert.equal(normalized.stats.outOver, 0);
    const protectedPacked = quantize('peak-protected-quantized', normalized, 24);
    const quantizedFloat = Buffer.alloc(normalized.bytes.length);
    for (let i = 0; i < protectedPacked.bytes.length; i += 4)
      quantizedFloat.writeDoubleLE(protectedPacked.bytes.readInt32LE(i) / 2147483648, i * 2);
    fs.writeFileSync(path.join(evidence, 'peak-protected-quantized.f64le'), quantizedFloat);
    const reconstructed = reference('peak-protected-quantized-oversampled', 'peak-protected-quantized.f64le', 192000, 48000);
    const quantizedDbtp = db(peak(reconstructed));
    assert(quantizedDbtp <= -1);
    assert(Math.abs(quantizedDbtp - afterDbtp) < 0.001);
    const hotPlan = route(preferences([fixed(fixtureDevice, 48000, 192000)]), {sourceRate: 48000});
    const hot = native('peak-unprotected-src', source.path, encodePcmPlan(hotPlan));
    assert.equal(hot.stats.status, 'OK');
    assert(hot.stats.outOver > 0 && hot.stats.sourceOver === 0);
    assert.equal(hash(hot.bytes), hash(referenceOversampled));
    const quantized = quantize('peak-clipping', hot, 32);
    let clips = 0;
    for (let i = 0; i < hot.bytes.length; i += 8) {
      const value = hot.bytes.readDoubleLE(i);
      if (value > 1 || value < -1) {
        ++clips;
        assert.equal(quantized.bytes.readInt32LE(i / 2), value > 0 ? 2147483647 : -2147483648);
      }
    }
    assert.equal(clips, hot.stats.outOver);
    const rail = copyFixture(manifest, 'full-scale');
    const full = native('peak-source-full-scale', rail.path, encodePcmPlan(hotPlan));
    assert.equal(full.stats.status, 'OK');
    assert.equal(full.stats.sourceFull, 4);
    assert.equal(full.stats.sourceOver, 0);
    summarize('peak-result', {sourceSha256: source.sha256, samplePeakDbfs: source.peakDbfs, inputPeakDbtp,
      measuredDbtp, requestedGainDb: policy.loudness.requestedGainDb, actualGainDb: policy.loudness.gainDb,
      ceilingDbtp: -1, afterDbtp, afterSha256: hash(after), quantizedDbtp, actualProtected: normalized.stats,
      actualProtectedQuantized: {...protectedPacked.stats, sha256: hash(protectedPacked.bytes)}, actualUnprotected: hot.stats,
      actualSourceRails: full.stats, quantizer: {...quantized.stats, actualSaturatedSamples: clips,
        sha256: hash(quantized.bytes)}});
  });

// Fixed BS.1770 two-channel 48 kHz reference coefficients, independently
// applied in direct form with 400 ms blocks and a 100 ms hop.
function blocks48(bytes) {
  const coefficients = [
    [[1.53512485958697, -2.69169618940638, 1.19839281085285], [-1.69065929318241, 0.73248077421585]],
    [[1, -2, 1], [-1.99004745483398, 0.99007225036621]]
  ];
  const filters = [0, 1].map(() => coefficients.map(([b, a]) => {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    return x => {
      const y = b[0] * x + b[1] * x1 + b[2] * x2 - a[0] * y1 - a[1] * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      return y;
    };
  }));
  const frames = bytes.length / 16;
  const energy = new Float64Array(frames + 1);
  for (let frame = 0; frame < frames; ++frame) {
    energy[frame + 1] = energy[frame];
    for (let c = 0; c < 2; ++c) {
      const [shelf, highPass] = filters[c];
      const filtered = highPass(shelf(bytes.readDoubleLE(frame * 16 + c * 8)));
      energy[frame + 1] += filtered ** 2;
    }
  }
  const blocks = [];
  for (let first = 0; first + 19200 <= frames; first += 4800)
    blocks.push((energy[first + 19200] - energy[first]) / 19200);
  return blocks;
}

function lufs48(blocks) {
  const absolute = blocks.filter(power => -0.691 + 10 * Math.log10(power) > -70);
  if (!absolute.length) return null;
  const mean = powers => powers.reduce((sum, power) => sum + power, 0) / powers.length;
  const threshold = mean(absolute) / 10;
  return -0.691 + 10 * Math.log10(mean(absolute.filter(power => power > threshold)));
}

test('native processing applies curve and album gains from independently measured frozen attenuation vectors',
  offlineOptions, () => {
    const manifest = corpusManifest();
    const album = manifest.cases.album;
    const profile = pcmMeasurementProfile(48000);
    const sources = album.order.map(id => {
      const source = copyFixture(manifest, id);
      const bytes = reference(`${id}-input`, source.path);
      const integratedLufs = lufs48(blocks48(bytes));
      const truePeakDbtp = db(peak(reference(`${id}-tp`, source.path, 192000)));
      return {id, source, bytes, analysis: analyzed({witness: source.sha256, totalFrames: source.frames, integratedLufs, truePeakDbtp})};
    });
    const tracks = sources.map(entry => entry.analysis);
    const orderedMembers = tracks.map(track => ({segment: {witness: track.fileWitness}, sourceRate: 48000, profile}));
    const analysis = {key: hash(tracks.map(track => track.key).join(',')), tracks, measurement: {scope: 'album',
      rate: 48000, profile, profiles: tracks.map(() => profile)},
    integratedLufs: lufs48(sources.flatMap(entry => blocks48(entry.bytes))),
    truePeakDbtp: Math.max(...tracks.map(track => track.truePeakDbtp))};
    const trackTarget = tracks[0].integratedLufs + album.trackProfile.gainsDb[0];
    const albumTarget = analysis.integratedLufs + album.albumProfile.gainDb;
    const results = [];
    for (const [memberIndex, entry] of sources.entries()) {
      for (const [mode, target, expectedGainDb] of [
        ['track', trackTarget, album.trackProfile.gainsDb[memberIndex]],
        ['album', albumTarget, album.albumProfile.gainDb]
      ]) {
        const measurement = projectPcmMeasurement({...orderedMembers[memberIndex], mode, orderedMembers, memberIndex,
          analysis: mode === 'album' ? analysis : entry.analysis});
        const settings = preferences([], mode, target);
        const policy = route(settings, {sourceRate: 48000, measurement, sourceKey: measurement.sourceKey, albumKey: analysis.key});
        const label = `${entry.id}-${mode}-processed`;
        const wire = encodePcmPlan(policy);
        const actual = native(label, entry.source.path, wire);
        assert.equal(actual.stats.status, 'OK');
        assert.equal(actual.stats.frames, entry.source.frames);
        assert.equal(actual.stats.appliedSrc, 0);
        assert.equal(actual.stats.appliedGain, 1);
        assert.equal(actual.stats.outOver, 0);
        assert(policy.loudness.gain <= 1);
        assert(Math.abs(policy.loudness.gainDb - expectedGainDb) < 0.02);
        assert(maxRescalingError(entry.bytes, actual.bytes, policy.loudness.gain) < 1e-15);
        assert(db(peak(actual.bytes)) <= -60);
        const quantized = quantize(`${label}-quantized`, actual, 32);
        const submitted = Buffer.alloc(actual.bytes.length);
        for (let i = 0; i < quantized.bytes.length; i += 4)
          submitted.writeDoubleLE(quantized.bytes.readInt32LE(i) / 2147483648, i * 2);
        const submittedError = maxRescalingError(entry.bytes, submitted, policy.loudness.gain);
        assert(submittedError <= 0.5 / 2147483648);
        fs.writeFileSync(path.join(evidence, `${label}-quantized.f64le`), submitted);
        const peakDbtp = db(peak(reference(`${label}-tp`, `${label}-quantized.f64le`, 192000, 48000)));
        assert(peakDbtp <= -60);
        const outputLufs = lufs48(blocks48(submitted));
        const expectedLufs = entry.analysis.integratedLufs + policy.loudness.gainDb;
        if (expectedLufs < -70) assert.equal(outputLufs, null);
        else assert(Math.abs(outputLufs - expectedLufs) < 0.02);
        results.push({id: entry.id, sourceSha256: entry.source.sha256, mode, wire, target, expectedGainDb,
          actualGainDb: policy.loudness.gainDb, peakDbtp, outputLufs, expectedLufs, submittedError, stats: actual.stats,
          actualSha256: hash(actual.bytes), quantizedSha256: hash(quantized.bytes)});
      }
    }
    summarize('album-result', {trackTarget, albumTarget, albumIntegratedLufs: analysis.integratedLufs,
      albumTruePeakDbtp: analysis.truePeakDbtp, tracks: tracks.map(track => track.integratedLufs), results});
  });
