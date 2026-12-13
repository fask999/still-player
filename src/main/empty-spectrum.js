'use strict';

function emptySpectrum({source = 'local', status = 'unavailable', reason = 'spectrum-unavailable', trackId = null, generation = null} = {}) {
  return {schemaVersion: 1, source, status, available: false, reason, trackId, generation, units: 'dBFS', floorDbfs: -100, ceilingDbfs: 0,
    calibration: 'rms-full-scale-1', analyzedSampleRate: null, fftSize: 4096, window: 'hann-periodic', channels: null,
    streamId: null, sequence: null, ageMs: null, bands: []};
}

module.exports = {emptySpectrum};
