'use strict';

const {errorWith} = require('./transport-primitives');
const {workGroupKey, MAX_WORK_MEMBERS} = require('./listening-unit');

// Entries, not track IDs, distinguish duplicate occurrences in the frozen playlist.
function createPlaybackBoundary() {
  let plan = null, state = 'idle';
  const armed = () => state === 'armed';
  const albumAvailable = (load, order) => Boolean(load?.playlist && load.entry.track.editionKey && order < 2);
  const workAvailable = (load, order) => Boolean(load?.playlist && workGroupKey(load.entry?.track) && order < 2);
  function prepare(mode, load, order) {
    if (mode !== 'track' && mode !== 'album' && mode !== 'work') throw new TypeError('播完即停模式无效。');
    let terminal = load.entry, terminalIndex = Number.isInteger(load.index) ? load.index : null;
    let editionKey = null, workKey = null, work = null, workComposer = null;
    if (mode === 'album') {
      if (!albumAvailable(load, order)) throw errorWith('STILL_ALBUM_BOUNDARY_UNAVAILABLE', '当前播放顺序无法确定专辑终点。');
      editionKey = load.entry.track.editionKey;
      const entries = load.playlist.entries;
      for (let step = 1; step < entries.length; step++) {
        const index = order === 1 ? (load.index + step) % entries.length : load.index + step;
        if (entries[index]?.track.editionKey !== editionKey) break;
        terminal = entries[index];
        terminalIndex = index;
      }
    } else if (mode === 'work') {
      if (!workAvailable(load, order)) throw errorWith('STILL_WORK_BOUNDARY_UNAVAILABLE', '当前播放顺序无法确定作品终点。');
      workKey = workGroupKey(load.entry.track);
      editionKey = load.entry.track.editionKey || null;
      work = typeof load.entry.track.work === 'string' ? load.entry.track.work.trim() : null;
      workComposer = typeof load.entry.track.workComposer === 'string' && load.entry.track.workComposer.trim()
        ? load.entry.track.workComposer.trim() : null;
      const entries = load.playlist.entries;
      const maxSteps = Math.min(entries.length, MAX_WORK_MEMBERS);
      for (let step = 1; step < maxSteps; step++) {
        const index = load.index + step;
        if (index >= entries.length || workGroupKey(entries[index]?.track) !== workKey) break;
        terminal = entries[index];
        terminalIndex = index;
      }
    }
    return {mode, playlist: load.playlist, playbackOccurrence: load.proof, terminal, terminalIndex, editionKey, workKey, work, workComposer};
  }
  function allows(previous, next, candidate = armed() ? plan : null) {
    if (!candidate) return true;
    if (previous.entry === candidate.terminal || next.playlist !== candidate.playlist) return false;
    if (candidate.mode === 'album') return next.entry.track.editionKey === candidate.editionKey;
    if (candidate.mode === 'work') return workGroupKey(next.entry.track) === candidate.workKey;
    return false;
  }
  function reset() {plan = null; state = 'idle';}
  return {
    prepare, allows, reset, armed,
    arm(candidate) {plan = candidate; state = 'armed';},
    terminal: load => armed() && plan.terminal === load?.entry,
    finish(released) {state = released ? 'completed' : 'error';},
    orderChanged(order) {if (armed() && (plan.mode === 'album' || plan.mode === 'work') && order >= 2) reset();},
    snapshot(load, order) {
      const snap = {mode: armed() ? plan.mode : 'off', state, playbackOccurrence: plan?.playbackOccurrence ?? null,
        editionKey: plan?.editionKey ?? null, work: plan?.work ?? null, workComposer: plan?.workComposer ?? null,
        terminalTrackId: plan?.terminal.track.id ?? null,
        canArmTrack: !!load, canArmAlbum: albumAvailable(load, order), canArmWork: workAvailable(load, order),
        error: state === 'error' ? '已停播，独占释放未确认' : null};
      Object.defineProperty(snap, 'terminalIndex', {
        value: Number.isInteger(plan?.terminalIndex) ? plan.terminalIndex : null,
        enumerable: false
      });
      return snap;
    }
  };
}

module.exports = {createPlaybackBoundary};
