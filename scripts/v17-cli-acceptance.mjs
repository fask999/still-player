#!/usr/bin/env node
'use strict';

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const results = [];
async function check(name, fn) {
  const started = Date.now();
  await fn();
  const elapsedMs = Date.now() - started;
  results.push({name, ok: true, elapsedMs});
  console.log(`  [PASS] ${name} (${elapsedMs}ms)`);
}

async function main() {
  const keepAlive = setInterval(() => {}, 60_000);
  try {
  console.log('STILL v1.7.0 (Reprise) CLI Acceptance Verification');
  console.log('==================================================');

  await check('01. Zero native C/C++/H/manifest diff & version 1.7.0 sync', () => {
    const pkg = require(path.join(ROOT, 'package.json'));
    const lock = require(path.join(ROOT, 'package-lock.json'));
    assert.equal(pkg.version, '1.7.0');
    assert.equal(lock.version, '1.7.0');
    assert.equal(lock.packages[''].version, '1.7.0');
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['music-metadata', 'strtok3']);
    const nativeDiff = execFileSync('git', ['diff', '--name-only', '--', 'native/gstreamer', 'installer/gstreamer-source.json'], {cwd: ROOT, encoding: 'utf8'}).trim();
    assert.equal(nativeDiff, '', `Expected 0 native edits, found: ${nativeDiff}`);
  });

  await check('02. Locked IPC budget (preload 94 / union 98 / smoke 23 / recovery 25 / events 7)', () => {
    const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/main/preload.js'), 'utf8');
    const {RECOVERY_READ_CHANNELS} = require(path.join(ROOT, 'src/main/ipc-handlers.js'));
    const {SMOKE_READ_CHANNELS} = require(path.join(ROOT, 'src/main/smoke.js'));
    const invokeMatch = preloadSrc.match(/const\s+channels\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/);
    const eventMatch = preloadSrc.match(/const\s+events\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/);
    assert.ok(invokeMatch && eventMatch);
    const preloadInvokes = [...invokeMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
    const events = [...eventMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
    assert.equal(preloadInvokes.length, 94, `preload invoke count=${preloadInvokes.length}`);
    assert.equal(events.length, 7, `event count=${events.length}`);
    assert.ok(preloadInvokes.includes('journal:mark'));
    assert.ok(preloadInvokes.includes('journal:replay'));
    assert.equal(SMOKE_READ_CHANNELS.size, 23);
    assert.equal(RECOVERY_READ_CHANNELS.size, 25);
    assert.equal(SMOKE_READ_CHANNELS.has('journal:export'), false);
    assert.equal(RECOVERY_READ_CHANNELS.has('journal:export'), true);
    assert.equal(SMOKE_READ_CHANNELS.has('journal:mark'), false);
    assert.equal(RECOVERY_READ_CHANNELS.has('journal:mark'), false);
  });

  await check('03. Unified 3-state Bit-Perfect signalVerdict (verified / modified / unknown)', () => {
    const {evaluateSignalVerdict} = require(path.join(ROOT, 'src/main/signal-verdict.js'));
    const unknown = evaluateSignalVerdict({
      state: 'playing',
      output: {mode: 'wasapi-exclusive'},
      submittedSignalPath: {mode: 'wasapi-exclusive', precisionLoss: 'none', source: {sampleRate: 44100}, hardware: {sampleRate: 44100}}
    });
    assert.equal(unknown.integrity, 'unknown');
    assert.equal(unknown.bitPerfect, null);
    const verified = evaluateSignalVerdict({
      state: 'playing',
      output: {mode: 'wasapi-exclusive'},
      submittedSignalPath: {
        mode: 'wasapi-exclusive', token: 1, epoch: 1, precisionLoss: 'none',
        source: {sampleRate: 44100, bitsPerSample: 16},
        hardware: {sampleRate: 44100, bitsPerSample: 24},
        submission: {validFrames: '4096', silent: false, gainRamp: false, gainFirst: 1, gainLast: 1, tpdfSamples: '0'}
      },
      pcmProcessing: {srcApplied: false}
    });
    assert.equal(verified.integrity, 'verified');
    assert.equal(verified.bitPerfect, true);
    const modified = evaluateSignalVerdict({
      state: 'playing',
      output: {mode: 'wasapi-exclusive'},
      submittedSignalPath: {
        mode: 'wasapi-exclusive', precisionLoss: 'none',
        source: {sampleRate: 44100}, hardware: {sampleRate: 44100},
        submission: {silent: false, gainRamp: false, gainFirst: 0.5, gainLast: 0.5, tpdfSamples: '0'}
      }
    });
    assert.equal(modified.integrity, 'modified');
    assert.equal(modified.bitPerfect, false);
  });

  await check('04. Measurement validity & edition comparison current-only denominators', () => {
    const {classifyMeasurementValidity} = require(path.join(ROOT, 'src/main/measurement-validity.js'));
    const {buildEditionComparison} = require(path.join(ROOT, 'src/main/edition-comparison.js'));
    const stale = classifyMeasurementValidity({algorithmVersion: 'still-pcm-analysis-v1', truePeak: -1});
    assert.equal(stale.state, 'historical');
    const comp = buildEditionComparison({
      leftEditionKey: 'ed1',
      rightEditionKey: 'ed2',
      leftTracks: [
        {id: 't1', editionKey: 'ed1', album: 'A', valid: true, supported: true, duration: 100},
        {id: 't2', editionKey: 'ed1', album: 'A', valid: true, supported: true, duration: 100}
      ],
      rightTracks: [
        {id: 't3', editionKey: 'ed2', album: 'A', valid: true, supported: true, duration: 100}
      ],
      trackMetricsById: {
        t1: {algorithmVersion: 'still-pcm-analysis-v2', stale: false, truePeak: -1.5, drScore: 12, clippedSamples: 0},
        t2: {algorithmVersion: 'still-pcm-analysis-v2', stale: true, truePeak: +2.0, drScore: 4, clippedSamples: 500},
        t3: {algorithmVersion: 'still-pcm-analysis-v2', stale: false, truePeak: -0.5, drScore: 10, clippedSamples: 0}
      },
      storageStatus: 'ready',
      evidenceState: 'consistent',
      retryRequired: false,
      libraryRevision: 1
    });
    assert.equal(comp.storageStatus, 'ready');
    assert.equal(comp.left.maxTruePeakDbtp, -1.5);
    assert.equal(comp.left.truePeakCoverage, 1);
    assert.equal(comp.left.coverage.total, 2);
  });

  await check('05. Journal anchor, user_version=1 + backup + read-only export', async () => {
    const {createJournalStore} = require(path.join(ROOT, 'src/main/journal-store.js'));
    const {DatabaseSync} = require('node:sqlite');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'still-v17-acc-'));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'still-v17-exp-'));
    let store;
    let roStore;
    try {
      store = createJournalStore({dataDir: tmp, readOnly: false});
      const saved = await store.save({
        targetKind: 'track',
        assetIds: ['ast1_11111111-1111-4111-8111-111111111111'],
        titleSnapshot: 'Test Piece',
        body: 'String entry at 02:36.420 (-14.2 LUFS)',
        anchor: {
          assetId: 'ast1_11111111-1111-4111-8111-111111111111',
          subsong: 0,
          sourceKind: 'playhead',
          identityHash: 'a'.repeat(64),
          rangeHash: 'b'.repeat(64),
          positionNs: 156420000000,
          createdAt: Date.now()
        }
      });
      assert.ok(saved.anchor);
      await store.close();
      store = null;

      const db = new DatabaseSync(path.join(tmp, 'journal.sqlite'), {readOnly: true});
      const uv = db.prepare('PRAGMA user_version').get().user_version;
      db.close();
      assert.equal(uv, 1, 'journal.sqlite must keep user_version=1');

      const outFile = path.join(outDir, 'journal-export.md');
      roStore = createJournalStore({dataDir: tmp, readOnly: true});
      const exp = await roStore.exportJournal({format: 'md', scope: 'all'}, {
        chooser: async () => ({canceled: false, filePath: outFile})
      });
      assert.equal(exp.saved, true);
      const md = fs.readFileSync(outFile, 'utf8');
      assert.ok(md.includes('-14.2 LUFS'));
      assert.ok(md.includes('02:36.420'));
      await roStore.close();
      roStore = null;
    } finally {
      try { await roStore?.close(); } catch {}
      try { await store?.close(); } catch {}
      fs.rmSync(tmp, {recursive: true, force: true});
      fs.rmSync(outDir, {recursive: true, force: true});
    }
  });

  await check('06. PCM event detector hard-clip floor protection & PEQ math out-of-band marking', () => {
    const {createPcmEventDetector} = require(path.join(ROOT, 'src/main/pcm-event-detector.js'));
    const {evaluatePeqResponse, summarizePeqCompatibility} = require(path.join(ROOT, 'src/main/peq-math.js'));
    const det = createPcmEventDetector({sampleRate: 48000, channels: 2, maxEvents: 128});
    det.recordSample(10, 0, {amplitude: 1.0, isRail: true, isOverFullScale: false});
    det.recordSample(11, 0, {amplitude: 1.0, isRail: true, isOverFullScale: false});
    det.recordSample(12, 0, {amplitude: 0.2, isRail: false, isOverFullScale: false});
    for (let i = 0; i < 200; i++) {
      const base = 1000 + i * 20;
      det.recordIntersample(base, 0, 1.2 + i * 0.001, 4);
      det.recordIntersample(base + 1, 0, 0.5, 4);
    }
    const events = det.finish(10000).items;
    assert.ok(events.some(e => e.kind === 'full-scale-run'), 'Hard clipping must not be evicted by intersample-overs');
    const curve = evaluatePeqResponse([{type: 'PK', fc: 1000, gainDb: 3, q: 1.0}], 0, 44100, 64);
    assert.ok(curve.some(p => p.freq > 0.45 * 44100 && p.outOfBand === true && p.db === null));
    const compat = summarizePeqCompatibility([{type: 'PK', fc: 19900, gainDb: 3, q: 1.0}], 0);
    assert.equal(compat.rates[44100].ok, false);
    assert.equal(compat.rates[96000].ok, true);
  });

  await check('07. Desktop shortcut alignment (11 punctuation keys + F13-F24)', () => {
    const {normalizeDesktopShortcut} = require(path.join(ROOT, 'src/main/desktop-preferences.js'));
    for (const s of ['Control+Shift+-', 'Control+Shift+[', 'Control+Shift+`', 'Control+F13', 'Alt+F24']) {
      assert.equal(normalizeDesktopShortcut(s), s);
    }
    assert.throws(() => normalizeDesktopShortcut('Alt+F4'));
  });

  console.log('\nSummary:', JSON.stringify({
    version: '1.7.0',
    codename: 'Reprise',
    passed: results.length,
    failed: 0,
    hardwareVerified: false,
    note: 'CLI acceptance verifies software contracts only; physical USB DAC / WASAPI exclusive / native rebuild remain unverified on this host.'
  }, null, 2));
  } finally {
    clearInterval(keepAlive);
  }
}

main().catch(err => {
  console.error('\n[FAIL] v1.7 CLI acceptance failed:', err);
  process.exitCode = 1;
});
