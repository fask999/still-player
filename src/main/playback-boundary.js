'use strict';

const {errorWith} = require('./transport-primitives');

// Entries, not track IDs, distinguish duplicate occurrences in the frozen playlist.
function createPlaybackBoundary() {
  let plan = null, state = 'idle';
  const armed = () => state === 'armed';
  const albumAvailable = (load, order) => Boolean(load?.playlist && load.entry.track.editionKey && order < 2);
  function prepare(mode, load, order) {
    if (mode !== 'track' && mode !== 'album') throw new TypeError('播完即停模式无效。');
    let terminal = load.entry, editionKey = null;
    if (mode === 'album') {
      if (!albumAvailable(load, order)) throw errorWith('STILL_ALBUM_BOUNDARY_UNAVAILABLE', '当前播放顺序无法确定专辑终点。');
      editionKey = load.entry.track.editionKey;
      const entries = load.playlist.entries;
      for (let step = 1; step < entries.length; step++) {
        const index = order === 1 ? (load.index + step) % entries.length : load.index + step;
        if (entries[index]?.track.editionKey !== editionKey) break;
        terminal = entries[index];
      }
    }
    return {mode, playlist: load.playlist, playbackOccurrence: load.proof, terminal, editionKey};
  }
  function allows(previous, next, candidate = armed() ? plan : null) {
    if (!candidate) return true;
    return candidate.mode === 'album' && previous.entry !== candidate.terminal && next.playlist === candidate.playlist &&
      next.entry.track.editionKey === candidate.editionKey;
  }
  function reset() {plan = null; state = 'idle';}
  return {
    prepare, allows, reset, armed,
    arm(candidate) {plan = candidate; state = 'armed';},
    terminal: load => armed() && plan.terminal === load?.entry,
    finish(released) {state = released ? 'completed' : 'error';},
    orderChanged(order) {if (armed() && plan.mode === 'album' && order >= 2) reset();},
    snapshot(load, order) {
      return {mode: armed() ? plan.mode : 'off', state, playbackOccurrence: plan?.playbackOccurrence ?? null,
        editionKey: plan?.editionKey ?? null, terminalTrackId: plan?.terminal.track.id ?? null,
        canArmTrack: !!load, canArmAlbum: albumAvailable(load, order),
        error: state === 'error' ? '已停播，独占释放未确认' : null};
    }
  };
}

module.exports = {createPlaybackBoundary};
