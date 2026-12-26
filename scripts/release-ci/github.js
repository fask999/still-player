'use strict';
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const {checkedPath} = require('./files');
const {repository, repositoryId} = require('../../installer/release-tools.json');

async function checkedJson(response) {
  if (!response.ok) throw new Error('GitHub API returned HTTP ' + response.status);
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > 8 * 1024 ** 2) throw new Error('GitHub API response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function client(token, {writable = false, request = fetch} = {}) {
  assert(token && !/[\r\n]/.test(token), 'Missing GitHub token');
  const base = 'https://api.github.com/repos/' + repository;
  const headers = {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'STILL-release'};
  const options = {headers, redirect: 'error'};
  function api(endpoint, method = 'GET', data) {
    assert(method === 'GET' || writable, 'Read-only job cannot write');
    return request(base + endpoint, {...options, method, signal: AbortSignal.timeout(60000),
      ...(data === undefined ? {} : {headers: {...headers, 'Content-Type': 'application/json'}, body: JSON.stringify(data)})});
  }
  return {
    async get(endpoint) {return checkedJson(await api(endpoint));},
    async write(endpoint, method, data) {return checkedJson(await api(endpoint, method, data));},
    async assertAvailable(tag, commit) {
      assert(writable);
      const repo = await checkedJson(await api(''));
      assert(repo.id === repositoryId && repo.full_name === repository && repo.fork === false, 'Wrong repository');
      // This API requires Contents: write and does not create a release.
      const notes = await checkedJson(await api('/releases/generate-notes', 'POST', {tag_name: tag, target_commitish: commit}));
      assert.equal(typeof notes.body, 'string');
      const ids = new Set();
      for (let page = 1; page <= 20; page++) {
        const response = await api('/releases?per_page=100&page=' + page);
        const items = await checkedJson(response);
        assert(Array.isArray(items) && items.length <= 100, 'Unexpected release listing');
        for (const item of items) {
          assert(Number.isSafeInteger(item.id) && !ids.has(item.id) && typeof item.tag_name === 'string' &&
            typeof item.draft === 'boolean', 'Release listing changed');
          ids.add(item.id);
          assert.notEqual(item.tag_name, tag, 'An existing draft or release must be reviewed manually');
        }
        if (items.length < 100) {
          assert(!response.headers.get('link')?.includes('rel="next"'), 'Incomplete release listing');
          return;
        }
      }
      throw new Error('Release listing exceeds page limit');
    },
    async upload(id, name, filename) {
      assert(writable && Number.isSafeInteger(id) && /^[\w.-]+$/.test(name));
      const body = await fs.openAsBlob(checkedPath(filename));
      return checkedJson(await request(`https://uploads.github.com/repos/${repository}/releases/${id}/assets?name=${encodeURIComponent(name)}`,
        {...options, method: 'POST', headers: {...headers, 'Content-Type': 'application/octet-stream',
          'Content-Length': String(body.size)}, body, signal: AbortSignal.timeout(600000)}));
    },
    async verifyDownload(id, expected) {
      assert(Number.isSafeInteger(id) && id > 0);
      const signal = AbortSignal.timeout(600000);
      let response = await request(base + '/releases/assets/' + id, {
        headers: {...headers, Accept: 'application/octet-stream'}, redirect: 'manual', signal});
      if (response.status === 302) {
        // The temporary storage URL must never receive the repository token.
        const url = new URL(response.headers.get('location'));
        assert(url.protocol === 'https:' && !url.port && !url.username && !url.password &&
          (['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname) ||
            /^[a-z0-9-]+\.blob\.core\.windows\.net$/.test(url.hostname)), 'Unexpected storage host');
        response = await request(url.href, {redirect: 'error', signal});
      }
      assert.equal(response.status, 200, 'Cannot read uploaded asset');
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        assert(bytes <= expected.bytes, 'Oversize remote asset');
        hash.update(chunk);
      }
      assert.equal(bytes, expected.bytes, 'Remote length mismatch');
      assert.equal(hash.digest('hex'), expected.sha256, 'Remote SHA-256 mismatch');
    }
  };
}

module.exports = {client};
