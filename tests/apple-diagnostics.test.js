'use strict';
require('./helpers/test-effect-guard.cjs').installTestEffectGuard();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {createCanonicalTemp} = require('./helpers/canonical-temp.cjs');
const {createDiagnosticsService} = require('../src/main/diagnostics');

test('retired diagnostics scopes fail before reads and the local export excludes old provider state', async t => {
  const {root, parent} = createCanonicalTemp('still-retired-scope-');
  t.after(async () => {
    assert.equal(path.dirname(root), parent);
    assert.ok(path.basename(root).startsWith('still-retired-scope-'));
    await fs.rm(root, {recursive: true, force: true});
  });
  let reads = 0;
  const sentinel = 'SYNTHETIC_PROVIDER_DATA';
  const snapshot = {
    player: {state: 'paused', source: 'local'},
    sources: {selectedSource: 'local', sources: {local: {available: true}, apple: {status: sentinel}}},
    apple: {tokens: sentinel}
  };
  const service = createDiagnosticsService({dataDir: root, getSnapshot: () => {reads++; return snapshot;}});
  t.after(() => service.close());
  for (const option of [{scope: 'apple'}, {scope: 'all'}]) await assert.rejects(service.exportSnapshot(option), {code: 'DIAGNOSTICS_WRITE_FAILED'});
  assert.equal(reads, 0);
  assert.deepEqual(await fs.readdir(root), []);
  const result = await service.exportSnapshot();
  const record = await fs.readFile(result.filePath, 'utf8');
  assert.equal(reads, 1);
  assert.equal(JSON.parse(record).snapshot.player.source, 'local');
  assert.equal(JSON.parse(record).snapshot.apple, undefined);
  assert.ok(!record.includes(sentinel));
});
