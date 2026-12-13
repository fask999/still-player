'use strict';

// Shared transport limits and errors. A caller timeout never proves release.
const MAX_TRANSPORT_WAIT_MS = 25000;
const boundedMilliseconds = (value, fallback) => Number.isFinite(value) && value > 0
  ? Math.max(1, Math.min(MAX_TRANSPORT_WAIT_MS, Math.floor(value))) : fallback;
const errorWith = (code, message, extra = {}) => Object.assign(new Error(message), {code, ...extra});

const SAFETY_CODES = new Set(['STILL_BACKEND_IDENTITY_MISMATCH', 'STILL_BACKEND_INVALID_RESPONSE',
  'STILL_BACKEND_ACCESS_DENIED', 'STILL_BACKEND_REDIRECT_REJECTED']);
const isSafetyError = error => SAFETY_CODES.has(error?.code);

// Quiescing is permanent. Only the private, single-use stop closure gets a permit.
function createShutdownWriteGate({isOwned, onQuiesce, stop}) {
  const permit = Object.freeze({});
  let quiesced = false, used = false;
  const closedError = () => errorWith('STILL_SHUTDOWN_WRITES_CLOSED', '播放服务已进入关闭只读阶段；未发送新的写入。');
  const shutdown = Object.freeze({stop() {
    if (used) return Promise.reject(closedError()); used = true;
    if (!isOwned()) return Promise.reject(errorWith('STILL_SHUTDOWN_NOT_OWNED', '没有同一专属 owned 会话证明；未发送关闭停止写入。'));
    try {return Promise.resolve(stop(permit));} catch (error) {return Promise.reject(error);}
  }});
  return {begin() {if (!quiesced) {quiesced = true; onQuiesce();} return shutdown;},
    assert(route, extra = {}) {
      if (!quiesced) return;
      if (route === 'player/stop' && extra.shutdownPermit === permit && isOwned()) return;
      throw closedError();
    },
    get quiesced() {return quiesced;}};
}

module.exports = {MAX_TRANSPORT_WAIT_MS, boundedMilliseconds, errorWith, isSafetyError, createShutdownWriteGate};
