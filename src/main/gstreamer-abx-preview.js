'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {createHash, randomUUID} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {createHifiAnalysis} = require('./hifi-analysis');
const {createAbxService} = require('./hifi-abx');
const {createMediaFileReader} = require('./media-file-safety');
const {childEnvironment, createGStreamerTransport, encodeNativeText} = require('./gstreamer-transport');
const {integer, validVolume, decodePcm, decodeSubmittedSignalPath} = require('./gstreamer-protocol');
const {errorWith} = require('./transport-primitives');

const previewProblem = () => errorWith('ABX_PREVIEW_FAILED', '盲听预览未确认按已验证的路线运行。');
const releaseProblem = () => errorWith('ABX_RELEASE_UNVERIFIED', '盲听预览的设备释放尚未确认。');
const abxDigest = bytes => createHash('sha256').update(bytes).digest('hex');
const frameAt = (ns, rate) => Number((BigInt(ns) * BigInt(rate) + 500000000n) / 1000000000n);
const timeAt = (frame, rate) => Number((BigInt(frame) * 1000000000n + BigInt(rate) / 2n) / BigInt(rate));

function privateEnvironment(runtime) {
  return {...runtime, GST_DEBUG: '0', GST_DEBUG_FILE: undefined, GST_TRACERS: undefined,
    STILL_WASAPI_DIAGNOSTIC: undefined, STILL_WASAPI_CAPTURE_ENDPOINT: undefined,
    STILL_WASAPI_CAPTURE_DIR: undefined, STILL_WASAPI_FORCE_PUSH: undefined};
}

async function writePreviewWave({executable, environment, source, row, outputPath, rate, channels, gain, signal}) {
  const {frames} = row.measurement;
  const maxBytes = 128 * 1024 * 1024;
  const expectedSamples = frames * channels;
  const expectedWidth = row.measurement.resampled || row.source.sampleType === 'float' ? 8 : 4;
  const expectedPcmBytes = expectedSamples * expectedWidth;
  const dataBytes = expectedSamples * 3;
  const padded = dataBytes % 2;
  const totalWavBytes = 44 + dataBytes + padded;
  if (signal.aborted || !Number.isSafeInteger(expectedPcmBytes) || expectedPcmBytes <= 0 ||
      expectedPcmBytes > maxBytes || !Number.isSafeInteger(totalWavBytes) || totalWavBytes > 0xffffffff) {
    throw previewProblem();
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(totalWavBytes - 8, 4);
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * channels * 3, 28);
  header.writeUInt16LE(channels * 3, 32); header.writeUInt16LE(24, 34);
  header.write('data', 36); header.writeUInt32LE(dataBytes, 40);

  const handle = await fs.open(outputPath, 'wx', 0o600);
  const env = childEnvironment(environment);
  const processHandle = spawn(executable, ['--hifi-scan-v1'], {env, windowsHide: true, shell: false,
    stdio: ['pipe', 'pipe', 'ignore']});
  let failed = false, killTimer = null;
  const stop = () => {
    failed = true;
    try { processHandle.kill(); } catch {}
    if (process.platform !== 'win32' && !killTimer) {
      killTimer = setTimeout(() => { try { processHandle.kill('SIGKILL'); } catch {} }, 1500);
      killTimer.unref?.();
    }
    try { processHandle.stdout.destroy(); } catch {}
  };
  const exited = new Promise(resolve => {
    processHandle.once('error', () => { failed = true; resolve(-1); });
    processHandle.once('close', code => resolve(code ?? -1));
  });
  const timeout = setTimeout(stop, 20000);
  signal.addEventListener('abort', stop, {once: true});
  processHandle.stdin.on('error', stop);
  try {
    await handle.write(header, 0, 44);
    if (signal.aborted) { stop(); throw previewProblem(); }
    processHandle.stdin.end([pathToFileURL(source.path).href, source.witness, source.startNs, source.stopNs,
      row.measurement.resampled ? rate : 0].join('\t') + '\n');

    const hash = createHash('sha256');
    let headerBuf = Buffer.alloc(0);
    let width = 0;
    let remainder = Buffer.alloc(0);
    let pcmBytesSeen = 0;
    let peak = 0;

    const consumePcm = async part => {
      if (!part.length) return;
      pcmBytesSeen += part.length;
      if (pcmBytesSeen > expectedPcmBytes) throw previewProblem();
      hash.update(part);
      const data = remainder.length ? Buffer.concat([remainder, part]) : part;
      const sampleCount = Math.floor(data.length / width);
      const consumed = sampleCount * width;
      remainder = consumed < data.length ? Buffer.from(data.subarray(consumed)) : Buffer.alloc(0);
      if (!sampleCount) return;
      const out = Buffer.allocUnsafe(sampleCount * 3);
      for (let i = 0, outOffset = 0; i < consumed; i += width, outOffset += 3) {
        const val = width === 4 ? data.readInt32LE(i) / 2147483648 : data.readDoubleLE(i);
        const scaled = Math.round(val * gain * 8388608);
        if (!Number.isSafeInteger(scaled) || scaled < -8388608 || scaled > 8388607) throw previewProblem();
        out.writeIntLE(scaled, outOffset, 3);
        peak = Math.max(peak, Math.abs(scaled) / 8388608);
      }
      await handle.write(out, 0, out.length);
    };

    for await (const chunk of processHandle.stdout) {
      if (failed || signal.aborted) throw previewProblem();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!width) {
        headerBuf = headerBuf.length ? Buffer.concat([headerBuf, buf]) : buf;
        const newline = headerBuf.indexOf(10);
        if (newline < 0) {
          if (headerBuf.length > 16384) throw previewProblem();
          continue;
        }
        if (newline < 1 || newline > 16384) throw previewProblem();
        const meta = JSON.parse(headerBuf.toString('utf8', 0, newline));
        width = meta.streamFormat === 'S32LE' ? 4 : meta.streamFormat === 'F64LE' ? 8 : 0;
        if (!width || width !== expectedWidth || meta.streamRate !== rate ||
            meta.gstreamer !== row.measurement.gstreamer ||
            JSON.stringify(meta.source.layout) !== JSON.stringify(row.source.layout)) {
          throw previewProblem();
        }
        const tail = headerBuf.subarray(newline + 1);
        headerBuf = Buffer.alloc(0);
        await consumePcm(tail);
      } else {
        await consumePcm(buf);
      }
    }

    const exit = await exited;
    if (exit !== 0 || failed || signal.aborted || !width ||
        pcmBytesSeen !== expectedPcmBytes || remainder.length !== 0 ||
        hash.digest('hex') !== row.measuredPcmSha256) {
      throw previewProblem();
    }
    if (padded) await handle.write(Buffer.alloc(1), 0, 1);
    return {peak};
  } catch (error) {
    stop();
    await exited;
    throw error?.code === 'ABX_PREVIEW_FAILED' ? error : previewProblem();
  } finally {
    clearTimeout(timeout);
    if (killTimer) clearTimeout(killTimer);
    signal.removeEventListener('abort', stop);
    await handle.close().catch(() => {});
  }
}

const ABX_MIN_DURATION_SECONDS = 0.2;
const ABX_MAX_DURATION_SECONDS = 10;

function createGStreamerAbxPreview({dataDir, executable, runtimeEnvironment, readRoute, reserveOutput,
  peakLimitDbfs = -12, previewSpawn, offlineTest = false, chooseX, onPreviewProof} = {}) {
  const environment = privateEnvironment(runtimeEnvironment);
  const privateAnalysis = createHifiAnalysis({executable, runtimeEnvironment: environment});
  const reader = createMediaFileReader();
  let activeLease;
  const serialize = async (lease, work) => {
    const task = lease.tail.then(work);
    lease.tail = task.catch(() => {});
    return task;
  };
  const checkedRoute = async route => {
    const current = await readRoute();
    if (!current?.id || current.id !== route.id || current.volume !== route.volume || current.version !== route.version)
      throw previewProblem();
  };

  async function analyzePair({a, b, range, signal}) {
    const route = await readRoute();
    if (!route || route.mode !== 'wasapi-exclusive' || !validVolume(route.volume) || route.volume <= 0) throw previewProblem();
    const ar = await privateAnalysis.analyze(a, {signal}), br = await privateAnalysis.analyze(b, {signal});
    const rate = ar.source.rate;
    const layout = JSON.stringify(ar.source.layout);
    if (rate !== br.source.rate || layout !== JSON.stringify(br.source.layout) ||
        ![1, 2].includes(ar.source.channels) || range.endFrame - range.startFrame < Math.ceil(rate * ABX_MIN_DURATION_SECONDS) ||
        range.endFrame - range.startFrame > rate * ABX_MAX_DURATION_SECONDS) throw previewProblem();
    const sourceClip = (source, row) => {
      if (range.endFrame > row.range.frames) throw previewProblem();
      const first = row.range.startFrame + range.startFrame, last = row.range.startFrame + range.endFrame;
      return {...source, startNs: timeAt(first, rate), stopNs: timeAt(last, rate)};
    };
    const clipA = sourceClip(a, ar), clipB = sourceClip(b, br);
    const comparison = await privateAnalysis.compare(clipA, clipB, {signal, alignmentMode: 'abx'});
    if (!['equal', 'different'].includes(comparison.status) || comparison.offsetFrames !== 0 ||
        comparison.alignment.unmatchedA !== 0 || comparison.alignment.unmatchedB !== 0) throw previewProblem();
    const select = (source, row) => ({source: {source, row, route}, sampleRate: row.source.rate, channels: row.source.channels,
      channelLayout: layout, range, frameCount: row.range.frames, measurement: row.measurement,
      truePeakDbtp: row.truePeakDbtp ?? -Infinity, integratedLufs: row.integratedLufs});
    const left = await privateAnalysis.analyze(clipA, {signal}), right = await privateAnalysis.analyze(clipB, {signal});
    if (left.measurement.frames !== right.measurement.frames ||
        left.range.startFrame !== frameAt(clipA.startNs, rate) || right.range.startFrame !== frameAt(clipB.startNs, rate))
      throw previewProblem();
    const routeKey = abxDigest(JSON.stringify([route.id, route.volume, route.version, rate, layout, 24]));
    return {alignment: 'aligned', offsetFrames: 0, routeKey, previewFrameCount: left.measurement.frames,
      a: select(clipA, left), b: select(clipB, right)};
  }

  async function preparePair({a, b, routeKey, previewFrameCount, gainDb, signal}) {
    const directory = await fs.mkdtemp(path.join(dataDir, 'gstreamer-preview-'));
    const files = [path.join(directory, randomUUID() + '.wav'), path.join(directory, randomUUID() + '.wav')];
    let disposed = false;
    const dispose = async () => {
      if (disposed) return;
      for (const file of files) await fs.unlink(file).catch(error => {if (error.code !== 'ENOENT') throw error;});
      await fs.rmdir(directory).catch(error => {if (error.code !== 'ENOENT') throw error;});
      disposed = true;
    };
    try {
      const clips = [];
      for (const [index, clip] of [a, b].entries()) {
        const {source, row, route} = clip.source;
        const gain = route.volume * 10 ** ((gainDb[index === 0 ? 'a' : 'b'] - 0.25) / 20);
        if (!validVolume(gain)) throw previewProblem();
        const packed = await writePreviewWave({executable, environment, source, row, outputPath: files[index],
          rate: clip.sampleRate, channels: clip.channels, gain, signal});
        const inspected = await reader.inspect(files[index]);
        const asset = Object.freeze({path: inspected.path, witness: inspected.identity, rate: clip.sampleRate,
          channels: clip.channels, route, routeKey, frames: previewFrameCount});
        const playbackWave = await privateAnalysis.analyze(asset, {signal});
        const peak = Math.max(packed.peak > 0 ? 20 * Math.log10(packed.peak) : -Infinity,
          playbackWave.truePeakDbtp ?? -Infinity);
        if (playbackWave.range.frames !== previewFrameCount || playbackWave.source.validBits !== 24 ||
            playbackWave.source.rate !== asset.rate || peak > peakLimitDbfs) throw previewProblem();
        clips.push({asset, routeKey, peakDbfs: peak, frameCount: previewFrameCount});
      }
      await checkedRoute(a.source.route);
      if (signal.aborted) throw previewProblem();
      return {a: clips[0], b: clips[1], dispose};
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  function inspectPreviewState(row) {
    if (!(row.ok && integer(row.token, 1) && integer(row.epoch, 1) &&
        ['playing', 'paused', 'stopped'].includes(row.state) && typeof row.released === 'boolean')) throw previewProblem();
    return row;
  }

  async function proveClipReleased(lease, quit = false) {
    const {host, operation} = lease;
    if (!host) return;
    const previouslyEnded = operation?.ended;
    if (!host.exitEvidence() && !host.failure()) {
      if (quit) host.expectExit();
      try {
        const row = inspectPreviewState(await host.request(quit ? 'quit' : 'stop', [], {timeoutMs: 4000}));
        if (row.state !== 'stopped' || !row.released ||
            (operation && (row.token !== operation.token || row.epoch < operation.epoch)))
          throw releaseProblem();
        onPreviewProof?.({stage: quit ? 'quit' : 'stop', session: host.sessionId, token: row.token, epoch: row.epoch});
        if (!quit) return;
      } catch (error) {
        if (!previouslyEnded) lease.failed = true;
        host.fault(error);
      }
    }
    if (host.failure() && !previouslyEnded) lease.failed = true;
    if (!host.exitEvidence() && quit && !host.failure()) {
      try {await host.waitForExit(4000);}
      catch {host.requestTermination();}
    }
    const exit = await host.waitForExit(4000);
    onPreviewProof?.({stage: 'owned-exit', session: host.sessionId, evidence: exit});
    lease.host = null;
  }

  function previewHost(lease) {
    if (lease.host) return lease.host;
    let host;
    host = createGStreamerTransport({executable, runtimeEnvironment: environment, spawnImpl: previewSpawn,
      onFailure() {if (lease.host === host && !lease.operation?.ended) lease.failed = true;},
      onEvent(event) {
        const op = lease.operation;
        if (lease.host !== host || !op || event.token !== op.token || !integer(event.epoch, op.epoch + 1) ||
            !['error', 'end'].includes(event.event)) return;
        if (event.event === 'error' || event.released !== true) lease.failed = true;
        if (event.released === true) {
          op.ended = true;
          op.epoch = event.epoch;
        }
      }});
    lease.host = host;
    return host;
  }

  async function openClip(lease, operation, signal) {
    const {asset} = operation;
    await checkedRoute(asset.route);
    if (signal.aborted || lease.failed || lease.released) throw previewProblem();
    const host = previewHost(lease);
    operation.token = ++lease.sequence;
    operation.epoch = 0;
    operation.ended = false;
    const id = offlineTest ? 'default' : asset.route.id;
    const args = [operation.token, encodeNativeText(pathToFileURL(asset.path).href), operation.offsetNs, -1,
      encodeNativeText(id), 1, encodeNativeText(asset.witness), 'paused=1', 'precision=preserve'];
    const armed = inspectPreviewState(await host.request('open', args));
    if (armed.token !== operation.token || armed.state !== 'paused' || armed.released) throw previewProblem();
    operation.epoch = armed.epoch;
    const shapeMatches = output => output?.sampleRate === asset.rate && output.bitsPerSample >= 24 &&
      (output.channels === asset.channels || (!offlineTest && asset.channels === 1 && output.channels === 2));
    const fingerprint = ({format, sampleRate, bitsPerSample, containerBits, channels, layout}) =>
      JSON.stringify([format, sampleRate, bitsPerSample, containerBits, channels, layout]);
    if (!shapeMatches(armed.signalPath?.output)) throw previewProblem();
    if (!offlineTest) {
      const hardware = armed.signalPath?.hardware;
      if (armed.signalPath?.mode !== 'wasapi-exclusive' || !shapeMatches(hardware)) throw previewProblem();
      const configured = fingerprint(decodePcm(hardware));
      if (lease.format !== undefined && lease.format !== configured) throw previewProblem();
      lease.format = configured;
    }
    onPreviewProof?.({stage: 'armed-paused', session: host.sessionId, token: armed.token, epoch: armed.epoch});
    if (signal.aborted || lease.failed) throw previewProblem();
    const started = inspectPreviewState(await host.request('resume', []));
    if (started.token !== operation.token || started.epoch <= armed.epoch ||
        started.state !== 'playing' || started.released) throw previewProblem();
    operation.epoch = Math.max(operation.epoch, started.epoch);
    if (offlineTest) {
      onPreviewProof?.({stage: 'start-offline', session: host.sessionId, token: operation.token, epoch: operation.epoch});
      return;
    }
    const until = performance.now() + 2500;
    let row = started;
    while (!signal.aborted && !lease.failed && !operation.ended && performance.now() < until) {
      const submitted = decodeSubmittedSignalPath(row.submittedSignalPath, row.token, row.epoch);
      if (submitted && fingerprint(submitted.hardware) === lease.format && submitted.precisionLoss === 'none' &&
          submitted.submission.quantization === 'none' &&
          !submitted.submission.gainRamp && submitted.submission.gainFirst === 1 && submitted.submission.gainLast === 1) {
        onPreviewProof?.({stage: 'start-submitted', session: host.sessionId, token: row.token, epoch: row.epoch});
        return;
      }
      await delay(20, undefined, {signal});
      if (operation.ended && !lease.failed && !signal.aborted) {
        onPreviewProof?.({stage: 'start-ended', session: host.sessionId, token: operation.token, epoch: operation.epoch});
        return;
      }
      row = inspectPreviewState(await host.request('state', [], {timeoutMs: 3000}));
      if (row.token === operation.token && row.state === 'stopped' && row.released && !lease.failed) {
        operation.ended = true;
        operation.epoch = Math.max(operation.epoch, row.epoch);
        onPreviewProof?.({stage: 'start-ended', session: host.sessionId, token: row.token, epoch: row.epoch});
        return;
      }
      if (row.token !== operation.token || row.epoch !== operation.epoch) throw previewProblem();
    }
    if (operation.ended && !lease.failed && !signal.aborted) {
      onPreviewProof?.({stage: 'start-ended', session: host.sessionId, token: operation.token, epoch: operation.epoch});
      return;
    }
    throw previewProblem();
  }

  async function acquireOutput({leaseId, signal}) {
    if (activeLease || signal.aborted) throw releaseProblem();
    const relinquish = await reserveOutput({leaseId, signal});
    const lease = {id: leaseId, signal, host: null, tail: Promise.resolve(), sequence: 0, released: false, failed: false};
    activeLease = lease;
    return {leaseId, normalReleased: true,
      play: ({operationId, asset, routeKey, signal: playSignal}) => serialize(lease, async () => {
        if (activeLease !== lease || lease.operation || asset.routeKey !== routeKey) throw previewProblem();
        const operation = {id: operationId, asset, offsetNs: 0};
        lease.operation = operation;
        await openClip(lease, operation, playSignal);
        return {operationId, routeKey, started: true};
      }),
      stop: ({operationId}) => serialize(lease, async () => {
        if (activeLease !== lease || lease.operation?.id !== operationId) throw releaseProblem();
        await proveClipReleased(lease);
        lease.operation = null;
        return {operationId, released: true, previewFailed: lease.failed};
      }),
      release: ({leaseId: requested}) => serialize(lease, async () => {
        if (activeLease !== lease || leaseId !== requested) throw releaseProblem();
        await proveClipReleased(lease, true);
        relinquish();
        activeLease = null;
        lease.released = true;
        return {leaseId, released: true, previewFailed: lease.failed};
      })};
  }

  const core = createAbxService({analyzePair, preparePair, acquireOutput, peakLimitDbfs, chooseX});
  return {...core,
    setPaused({sessionId, trial, paused}) {
      const publicState = core.state();
      if (publicState.status !== 'active' || publicState.sessionId !== sessionId || publicState.trial !== trial)
        throw errorWith('ABX_STALE', '该盲听试次已失效。');
      const lease = activeLease;
      if (!lease) return {accepted: true};
      const task = serialize(lease, async () => {
        const op = lease.operation;
        if (activeLease !== lease || !op || op.ended || !!op.paused === paused ||
            core.state().sessionId !== sessionId || core.state().trial !== trial) return;
        if (paused) {
          if (!lease.host) return;
          let state;
          try {
            state = inspectPreviewState(await lease.host.request('pause', [], {timeoutMs: 4000}));
          } catch (error) {
            if (error?.code === 'NO_PLAYBACK' && error?.released === true) {
              op.ended = true;
              return;
            }
            throw error;
          }
          if (state.token !== op.token || state.epoch <= op.epoch || state.state !== 'paused' ||
              !integer(state.positionNs, 0)) throw previewProblem();
          op.epoch = state.epoch;
          op.offsetNs = state.positionNs;
          await proveClipReleased(lease);
          op.paused = true;
        } else {
          await openClip(lease, op, lease.signal);
          op.paused = false;
        }
      });
      task.catch(() => {lease.failed = true;});
      return {accepted: true};
    }
  };
}

module.exports = {createGStreamerAbxPreview, ABX_MIN_DURATION_SECONDS, ABX_MAX_DURATION_SECONDS};
