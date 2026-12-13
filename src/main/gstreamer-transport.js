'use strict';

const {ChildProcess, spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const path = require('node:path');
const {boundedMilliseconds, errorWith} = require('./transport-primitives');

const MAX_LINE = 65536;
const SIGKILL_GRACE_MS = 1500;
const EXIT_DRAIN_GRACE_MS = 500;
const decoder = new TextDecoder('utf-8', {fatal: true});
const encodeNativeText = value => Buffer.from(value, 'utf8').toString('base64');
const protocolError = () => errorWith('STILL_GSTREAMER_PROTOCOL', '本地 GStreamer 进程返回了无效的协议消息。');

function childEnvironment(overrides) {
  const env = {...process.env};
  const normalize = process.platform === 'win32' ? key => key.toUpperCase() : key => key;
  const changes = new Set(Object.keys(overrides || {}).map(normalize));
  for (const key of Object.keys(env)) if (changes.has(normalize(key))) delete env[key];
  for (const [key, value] of Object.entries(overrides || {})) if (value !== undefined) env[key] = value;
  return env;
}

function createGStreamerTransport({executable, runtimeEnvironment, spawnImpl = spawn, onEvent, onFailure, onExit, onDiagnostic}) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) {
    throw errorWith('STILL_GSTREAMER_UNAVAILABLE', '未配置可用的本地 GStreamer 播放进程。');
  }
  const child = spawnImpl(executable, [], {
    env: childEnvironment(runtimeEnvironment), cwd: path.dirname(executable), windowsHide: true,
    shell: false, stdio: ['pipe', 'pipe', 'pipe']
  });
  const isNativeChild = child instanceof ChildProcess;
  const sessionId = randomUUID();
  const pending = new Map();
  let requestId = 0, failure = null, exitEvidence = null, exiting = false;
  let pid = child.pid, remainder = Buffer.alloc(0);
  let pendingExit = null, exitDrainTimer = null, killTimer = null;
  let resolveExit;
  const exit = new Promise(resolve => {resolveExit = resolve;});

  function notify(callback, ...args) {
    try {callback?.(...args);} catch {}
  }
  function rejectPending(error) {
    for (const row of pending.values()) {clearTimeout(row.timer); row.reject(error);}
    pending.clear();
  }
  function clearTimers() {
    if (exitDrainTimer) {clearTimeout(exitDrainTimer); exitDrainTimer = null;}
    if (killTimer) {clearTimeout(killTimer); killTimer = null;}
  }
  function requestTermination() {
    exiting = true;
    if (exitEvidence) return;
    try {child.kill();} catch {}
    if (process.platform !== 'win32' && !killTimer) {
      killTimer = setTimeout(() => {
        killTimer = null;
        if (!exitEvidence) {try {child.kill('SIGKILL');} catch {}}
      }, SIGKILL_GRACE_MS);
      killTimer.unref?.();
    }
  }
  function fault(error) {
    if (failure || exitEvidence) return;
    failure = error;
    requestTermination();
    rejectPending(error);
    notify(onFailure, error);
  }
  function accept(line) {
    const message = JSON.parse(decoder.decode(line));
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw protocolError();
    if (!Object.hasOwn(message, 'id')) {
      if (!['spectrum', 'transition', 'end', 'error'].includes(message.event)) throw protocolError();
      try {
        onEvent?.(message);
      } catch (error) {
        if (error?.code === 'STILL_GSTREAMER_PROTOCOL') throw error;
        notify(onDiagnostic, {kind: 'gstreamer-event-handler-error', code: error?.code || 'ERR_EVENT_HANDLER'});
      }
      return;
    }
    const row = pending.get(message.id);
    if (!row || Object.hasOwn(message, 'event') || typeof message.ok !== 'boolean') throw protocolError();
    if (!message.ok && (typeof message.code !== 'string' || !/^[A-Z0-9_:-]{1,64}$/i.test(message.code) ||
        typeof message.message !== 'string' || message.message.length > 8192 || typeof message.released !== 'boolean')) throw protocolError();
    row.receive?.(message);
    clearTimeout(row.timer);
    pending.delete(message.id);
    if (message.ok) row.resolve(message);
    else row.reject(errorWith(message.code, message.message || 'GStreamer 操作失败。', {released: message.released}));
  }
  function onData(chunk) {
    if (failure || exitEvidence) return;
    try {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      while (start < buffer.length) {
        const newline = buffer.indexOf(10, start);
        const part = buffer.subarray(start, newline < 0 ? undefined : newline);
        if (remainder.length + part.length >= MAX_LINE) throw protocolError();
        const line = remainder.length ? Buffer.concat([remainder, part]) : part;
        if (newline < 0) {remainder = Buffer.from(line); return;}
        remainder = Buffer.alloc(0);
        accept(line);
        if (failure || exitEvidence) return;
        start = newline + 1;
      }
    } catch {fault(protocolError());}
  }
  function recordExit(evidence) {
    if (exitEvidence) return;
    clearTimers();
    const expected = exiting;
    exitEvidence = Object.freeze({...evidence, sessionId});
    const error = failure || errorWith('STILL_GSTREAMER_EXITED', '本地 GStreamer 播放进程已退出。');
    rejectPending(error);
    resolveExit(exitEvidence);
    notify(onExit, exitEvidence, expected ? failure : error);
  }
  function finalizePendingExit() {
    if (pendingExit && !exitEvidence) recordExit(pendingExit);
  }
  child.once('spawn', () => {pid = child.pid;});
  child.once('exit', (code, signal) => {
    const evidence = {kind: 'owned-process-exit', pid, exitCode: code, signal};
    pendingExit = evidence;
    const stdoutOpen = Boolean(child.stdout && !child.stdout.destroyed && !child.stdout.readableEnded);
    const shouldDrain = stdoutOpen && (isNativeChild || child.stdout.readableLength > 0);
    if (!shouldDrain) {
      recordExit(evidence);
      return;
    }
    if (!exitDrainTimer) {
      exitDrainTimer = setTimeout(finalizePendingExit, isNativeChild ? EXIT_DRAIN_GRACE_MS : 50);
      exitDrainTimer.unref?.();
    }
  });
  child.once('close', (code, signal) => {
    recordExit(pendingExit || {kind: 'owned-process-exit', pid, exitCode: code, signal});
  });
  child.stdout?.once?.('end', finalizePendingExit);
  child.on('error', error => {
    if (!pid) {
      failure = errorWith('STILL_GSTREAMER_UNAVAILABLE', `本地 GStreamer 播放进程无法启动。${error.message}`);
      recordExit({kind: 'process-not-started'});
    } else fault(errorWith('STILL_TRANSPORT_UNCERTAIN', '本地 GStreamer 进程通信中断。'));
  });
  child.stdout.on('data', onData);
  child.stdout.on('error', () => fault(errorWith('STILL_TRANSPORT_UNCERTAIN', '无法读取本地 GStreamer 进程消息。')));
  child.stdin.on('error', () => {
    if (exiting && !pending.size) return;
    fault(errorWith('STILL_TRANSPORT_UNCERTAIN', '无法向本地 GStreamer 进程写入控制命令。'));
  });
  child.stderr.on('data', chunk => notify(onDiagnostic, {kind: 'native-stderr', message: String(chunk).slice(0, 2048)}));
  child.stderr.on('error', () => {});

  function request(command, args = [], {receive, timeoutMs} = {}) {
    if (failure || exitEvidence) return Promise.reject(failure || errorWith('STILL_GSTREAMER_EXITED', '本地 GStreamer 播放进程已退出。'));
    const id = ++requestId;
    const line = [id, command, ...args].join('\t') + '\n';
    if (pending.size >= 16 || Buffer.byteLength(line, 'utf8') > MAX_LINE) return Promise.reject(protocolError());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fault(errorWith('STILL_TRANSPORT_UNCERTAIN', '本地 GStreamer 命令超时，正在核验进程退出。')),
        boundedMilliseconds(timeoutMs, 20000));
      pending.set(id, {resolve, reject, receive, timer});
      try {child.stdin.write(line, error => {
        if (error && pending.has(id)) fault(errorWith('STILL_TRANSPORT_UNCERTAIN', '本地 GStreamer 命令写入失败。'));
      });} catch {fault(errorWith('STILL_TRANSPORT_UNCERTAIN', '本地 GStreamer 命令写入失败。'));}
    });
  }
  function waitForExit(timeoutMs) {
    if (exitEvidence) return Promise.resolve(exitEvidence);
    let timer;
    return Promise.race([exit, new Promise((_, reject) => {
      timer = setTimeout(() => reject(errorWith('STILL_OUTPUT_RELEASE_UNVERIFIED', '未能确认本地 GStreamer 进程已退出。')),
        boundedMilliseconds(timeoutMs, 4000));
    })]).finally(() => clearTimeout(timer));
  }

  return {sessionId, request, waitForExit, requestTermination, fault,
    expectExit() {exiting = true;}, exitEvidence: () => exitEvidence, failure: () => failure, pid: () => pid ?? null};
}

module.exports = {MAX_LINE, childEnvironment, createGStreamerTransport, encodeNativeText, protocolError};
