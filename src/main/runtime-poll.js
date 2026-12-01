'use strict';

function withoutProbeTime({lastCheckedAt, ...connection}) {return connection;}

// Revisions order deliveries, and read timestamps/counters describe the latest
// observation. They are carried on each delivery without triggering one.
function comparablePlayer({revision, readAt, lastGoodAt, consecutiveReadFailures, ...player}) {
  if (player.outputConnection) player.outputConnection = withoutProbeTime(player.outputConnection);
  return player;
}

function comparableSources(value) {
  if (!value.sources?.local) return value;
  const {lastGoodAt, consecutiveReadFailures, ...local} = value.sources.local;
  if (local.outputConnection) local.outputConnection = withoutProbeTime(local.outputConnection);
  return {...value, sources: {...value.sources, local}};
}

// One timer with an independent in-flight read per source. Imports start nothing.
function createRuntimePoll({read, publish, sources = [undefined], onError = () => {}, intervalMs = 600,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval} = {}) {
  let timer = null, epoch = 0, running = false;
  const inFlight = new Set();
  async function tickSource(source, requested) {
    const current = () => running && requested === epoch;
    if (!current() || inFlight.has(source)) return;
    inFlight.add(source);
    try {
      const value = await read(current, source);
      if (current() && value != null) await publish(value, current, source);
    } catch (error) {if (current()) onError(error, source);}
    finally {inFlight.delete(source);}
  }
  async function tick() {
    const requested = epoch;
    await Promise.all(sources.map(source => tickSource(source, requested)));
  }
  function stop() {
    running = false; epoch++;
    if (timer !== null) {clearIntervalFn(timer); timer = null;}
    // Keep each flight until it settles, including across stop/start.
  }
  function start() {
    if (running) return;
    running = true; epoch++;
    const scheduledEpoch = epoch;
    timer = setIntervalFn(() => {if (running && scheduledEpoch === epoch) void tick();}, intervalMs);
  }
  return {start, stop, tick, state: () => ({running, inFlight: inFlight.size > 0, hasTimer: timer !== null, epoch})};
}
module.exports = {createRuntimePoll, comparablePlayer, comparableSources};
