'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {smokeWindowOptions, setSmokeViewport} = require('../src/main/smoke');

const primary = {id: 1, bounds: {x: 0, y: 0, width: 1920, height: 1080}};
const screenWith = (...displays) => ({
  getPrimaryDisplay: () => primary,
  getAllDisplays: () => [{...primary, workArea: primary.bounds}, ...displays]
});

test('smoke refuses a single or mirrored display before creating a window', () => {
  assert.throws(() => smokeWindowOptions(screenWith()), /secondary display/);
  assert.throws(() => smokeWindowOptions(screenWith({id: 2, workArea: primary.bounds})), /secondary display/);
});

test('smoke stays hidden and unfocusable inside the secondary work area in every orientation', () => {
  for (const [x, y] of [[1920, -194], [-720, 0], [50, -1280], [0, 1080]]) {
    const workArea = {x, y, width: 720, height: 1280};
    const options = smokeWindowOptions(screenWith({id: 2, workArea}));
    assert.equal(options.show, false);
    assert.equal(options.focusable, false);
    assert.equal(options.skipTaskbar, true);
    assert.ok(options.x >= x && options.x + options.width <= x + workArea.width);
    assert.ok(options.y >= y && options.y + options.height <= y + workArea.height);
  }
});

test('smoke resizes the viewport without growing the native window or changing product minimums', () => {
  const requests = [];
  const win = {getContentSize: () => [520, 760], webContents: {enableDeviceEmulation: params => requests.push(params)}};
  const minimum = [480, 680];
  const small = {width: 360, height: 640};
  setSmokeViewport(win, {width: 1500, height: 900}, minimum);
  setSmokeViewport(win, small, minimum);
  setSmokeViewport(win, {...small, allowBelowMinimum: true}, minimum);
  assert.deepEqual(requests.map(r => r.viewSize), [{width: 1500, height: 900}, {width: 480, height: 680}, small]);
  assert.equal(requests[0].scale, 520 / 1500);
  assert.equal(requests[2].scale, 1);
  assert.deepEqual(minimum, [480, 680]);
});
