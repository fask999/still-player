'use strict';
require('./helpers/test-effect-guard.cjs').installTestEffectGuard();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHandlers} = require('../src/main/main');

test('the GStreamer renderer opens without the old preparation module or a backend setup action', async () => {
  const root = path.join(__dirname, '../src/renderer');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /backend-setup\.js|backendSetupControls/);
  assert.match(html, /id="connectionStrip"/);
  assert.match(html, /id="retryLocal"/);
  const handlers = createHandlers({localEngine: {getState: async () => ({available: false})}});
  assert.equal((await handlers['backend:setupStatus']({})).state, 'not-applicable');
  for (const name of ['backend:setupBegin', 'backend:setupComplete', 'backend:setupCancel']) {
    await assert.rejects(handlers[name]({}), /不提供公开安装向导/);
  }
});
