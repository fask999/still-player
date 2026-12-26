'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {modeFor, checkTag, checkArtifact, publish, notesFor} = require('../scripts/release-ci/publish');
const {identityFor, names, publicNames, sourceSnapshot, version, closeBundle, verifyBundle} = require('../scripts/release-ci/bundle');
const {client} = require('../scripts/release-ci/github');
const {sha256, pretty, record} = require('../scripts/release-ci/files');
const {generatePayloadIncludes} = require('../scripts/release-ci/installer');
const policy = require('../installer/release-tools.json');

const tag = 'v' + version;
const commit = '1'.repeat(40);
const tagObject = '2'.repeat(40);
const actor = policy.allowedActors[0];
const repository = {id: policy.repositoryId, full_name: policy.repository, fork: false};
const env = {
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/' + tag, GITHUB_ACTOR: actor,
  GITHUB_TRIGGERING_ACTOR: actor, GITHUB_REPOSITORY: policy.repository, GITHUB_SHA: commit,
  GITHUB_WORKFLOW_SHA: commit, GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '2',
  ARTIFACT_ID: '345', ARTIFACT_DIGEST: '4'.repeat(64)
};
const event = {sender: {login: actor}, ref: env.GITHUB_REF, repository,
  created: true, deleted: false, forced: false, before: '0'.repeat(40), after: commit};
const identity = identityFor(commit, env);

test('release workflows reference checked-in scripts and locked Actions on both platforms', () => {
  const root = path.resolve(__dirname, '..');
  const workflow = file => fs.readFileSync(path.join(root, file), 'utf8');
  const candidate = workflow(policy.candidateWorkflow);
  const publisher = workflow('.github/workflows/release-publish.yml');
  assert.ok(publisher.includes('uses: ./' + policy.candidateWorkflow));
  assert.doesNotMatch(candidate, /:\s*write\b/);
  assert.equal(publisher.match(/contents: write/g)?.length, 1);
  assert.match(publisher, /publish:\s+needs: candidate\s+if: >-\s+github\.event_name == 'push'/);
  const actions = new Set(Object.values(policy.actions));
  for (const text of [candidate, publisher]) {
    const scripts = [...text.matchAll(/\b(scripts\/[\w./-]+\.(?:ps1|js))\b/g)];
    assert.ok(scripts.length);
    for (const [, file] of scripts) assert.ok(fs.statSync(path.join(root, file)).isFile(), file);
    for (const [, action] of text.matchAll(/uses: (actions\/\S+)/g)) assert.ok(actions.has(action), action);
    for (const [, node] of text.matchAll(/node-version: '([^']+)'/g)) assert.equal(node, policy.node.version);
  }
});

test('release mode accepts only a new matching maintainer tag, a rehearsal on main or a versioned candidate', () => {
  assert.equal(modeFor(event, env), 'tag');
  const ref = 'refs/heads/release-candidate/' + version;
  assert.equal(modeFor({...event, ref}, {...env, GITHUB_REF: ref}), 'candidate');
  const manual = {...env, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main'};
  assert.equal(modeFor(event, manual), 'rehearsal');
  assert.throws(() => modeFor(event, {...manual, GITHUB_REF: env.GITHUB_REF}));
  for (const changes of [{created: false}, {deleted: true}, {forced: true}, {before: commit},
    {sender: {login: 'other'}}, {repository: {...repository, fork: true}}, {repository: {...repository, id: 0}}]) {
    assert.throws(() => modeFor({...event, ...changes}, env));
  }
  for (const changes of [{GITHUB_TRIGGERING_ACTOR: 'other'}, {GITHUB_ACTOR: 'other'},
    {GITHUB_WORKFLOW_SHA: tagObject}, {GITHUB_EVENT_NAME: 'pull_request'}, {GITHUB_REPOSITORY: 'another/repo'}]) {
    assert.throws(() => modeFor(event, {...env, ...changes}));
  }
  for (const wrong of ['refs/heads/main', 'refs/tags/v0.0.0-rc', 'refs/tags/' + tag + '.1', 'refs/tags/v01.2.3']) {
    assert.throws(() => modeFor({...event, ref: wrong}, {...env, GITHUB_REF: wrong}));
  }
});

test('release checks the annotated object, direct commit and event SHA again before publication', async () => {
  const api = (type = 'tag', target = commit, message = 'STILL ' + tag) => ({get: async url => url.startsWith('/git/ref/') ?
    {ref: event.ref, object: {type, sha: tagObject}} :
    {tag, sha: tagObject, message, object: {type: 'commit', sha: target}}});
  assert.equal(await checkTag(api(), commit, commit), tagObject);
  assert.equal(await checkTag(api(), commit, tagObject, tagObject), tagObject);
  await assert.rejects(checkTag(api('commit'), commit, commit));
  await assert.rejects(checkTag(api('tag', tagObject), commit, commit));
  await assert.rejects(checkTag(api(), commit, '3'.repeat(40)));
  await assert.rejects(checkTag(api(), commit, commit, '4'.repeat(40)));
  for (const message of ['  ', ' {"artifactId":123}', 'Windows Setup SHA-256: ' + 'f'.repeat(64)]) {
    await assert.rejects(checkTag(api('tag', commit, message), commit, commit), /Pinned candidates/);
  }
});

test('the immutable candidate must belong to this repository, run, attempt and commit', async () => {
  const artifact = {id: 345, expired: false, digest: 'sha256:' + env.ARTIFACT_DIGEST,
    name: 'still-public-' + commit + '-2', workflow_run: {id: 1234, head_sha: commit,
      repository_id: policy.repositoryId, head_repository_id: policy.repositoryId}};
  const api = changes => ({get: async url => {
    assert.equal(url, '/actions/artifacts/345');
    return {...artifact, ...changes};
  }});
  await checkArtifact(api({}), identity, env);
  for (const change of [{expired: true}, {id: 456}, {digest: 'sha256:' + '0'.repeat(64)}, {name: artifact.name + '1'},
    ...[{id: 1235}, {head_sha: tagObject}, {repository_id: 1}, {head_repository_id: 1}]
      .map(fields => ({workflow_run: {...artifact.workflow_run, ...fields}}))]) {
    await assert.rejects(checkArtifact(api(change), identity, env));
  }
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'still-release-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, names.installer), 'synthetic setup bytes');
  fs.writeFileSync(path.join(dir, names.source), 'synthetic source bytes');
  const source = record(path.join(dir, names.source));
  fs.writeFileSync(path.join(dir, 'BUILD-INFO.json'), pretty({
    gitCommit: commit, gitDirty: false, version, publicDistribution: true, sourceSnapshotSha256: sha256(pretty(sourceSnapshot())),
    gstreamer: {sourceArchive: {name: names.source, size: source.bytes, sha256: source.sha256}}
  }));
  const digest = closeBundle(dir, identity, 'a'.repeat(64));
  const meta = verifyBundle(dir, identity, digest);
  return {dir, digest, meta};
}

test('only the three named release files can leave the verified bundle', t => {
  const {dir, digest, meta} = fixture(t);
  assert.deepEqual(Object.keys(meta.assets), publicNames);
  const notes = notesFor(meta);
  assert.ok(notes.includes(meta.assets[names.installer].sha256));
  for (const name of publicNames) assert.ok(notes.includes('/download/' + tag + '/' + name));
  for (const field of ['commit', 'attempt', 'runId']) {
    assert.throws(() => verifyBundle(dir, {...identity, [field]: 'changed'}, digest));
  }
  for (const name of [...publicNames, 'BUILD-INFO.json', 'RELEASE-INFO.json']) {
    const file = path.join(dir, name);
    const bytes = fs.readFileSync(file);
    fs.appendFileSync(file, 'extra');
    assert.throws(() => verifyBundle(dir, identity, digest));
    fs.writeFileSync(file, bytes);
  }
  fs.writeFileSync(path.join(dir, 'private.log'), 'unknown');
  assert.throws(() => verifyBundle(dir, identity, digest));
});

test('NSIS uses exact payload names, no legacy backend, and rejects path tricks and case collisions', () => {
  for (const name of ['x/../outside', 'D:/escape', 'x\\other', 'dir/CON', 'a\n!include', 'bad$var']) {
    assert.throws(() => generatePayloadIncludes('.', [name]));
  }
  assert.throws(() => generatePayloadIncludes('.', ['x', 'X']));
  const inc = generatePayloadIncludes('.', ['Still.exe', 'resources/app/package.json']);
  assert.match(inc.payload, /CopyFileW/);
  assert.equal(inc.uninstall.match(/^Delete /gm).length, 2);
  assert.doesNotMatch(inc.uninstall, /^Delete .*[*?]|^RMDir/m);
  assert.doesNotMatch(inc.executableMacro, /foobar2000/);
});

// No requests are sent. Use the same HTTP client and orchestration as the write job.
async function exercise(t, fault) {
  const {dir, meta} = fixture(t);
  const requests = [], downloads = [], uploaded = new Map();
  let draft, checks = 0;
  const api = client('mock-token', {writable: true, request: async (url, options) => {
    const method = options.method || 'GET';
    const u = new URL(url), endpoint = u.pathname.replace('/repos/' + policy.repository, '');
    if (u.hostname === 'release-assets.githubusercontent.com') {
      assert.equal(options.headers, undefined);
      const body = uploaded.get(Number(u.pathname.slice(1)));
      return new Response(fault === 'corrupt' ? Buffer.alloc(body.length) : body);
    }
    assert.equal(options.headers.Authorization, 'Bearer mock-token');
    requests.push(method + ' ' + endpoint);
    if (method === 'GET' && !endpoint) return Response.json(repository);
    if (endpoint === '/releases/generate-notes') return Response.json({name: 'notes', body: 'changes'});
    if (endpoint === '/releases' && method === 'GET') {
      return Response.json(fault === 'existing' ? [{id: 6, tag_name: tag, draft: true}] : []);
    }
    if (endpoint === '/releases' && method === 'POST') {
      const body = JSON.parse(options.body);
      assert.equal(body.draft, true);
      draft = {...body, id: 7, assets: []};
      return Response.json(draft);
    }
    if (endpoint === '/releases/7/assets') {
      assert.equal(u.hostname, 'uploads.github.com');
      const name = u.searchParams.get('name');
      const data = Buffer.from(await options.body.arrayBuffer());
      const item = {id: 100 + uploaded.size, name, size: data.length, state: 'uploaded', digest: 'sha256:' + sha256(data)};
      uploaded.set(item.id, data);
      draft.assets.push(item);
      return Response.json(item);
    }
    if (endpoint.startsWith('/releases/assets/')) {
      const id = Number(endpoint.split('/').pop());
      downloads.push(id);
      return Response.redirect('https://' + (fault === 'redirect' ? 'unexpected.invalid' : 'release-assets.githubusercontent.com') + '/' + id);
    }
    assert.equal(endpoint, '/releases/7');
    if (method === 'GET') return Response.json(fault === 'extra' ? {...draft, assets: [...draft.assets, {name: 'extra'}]} : draft);
    assert.equal(method, 'PATCH');
    assert.deepEqual(JSON.parse(options.body), {draft: false, make_latest: 'true'});
    assert.deepEqual(downloads, [100, 101, 102]);
    assert.equal(checks, 2);
    return Response.json({...draft, draft: false, html_url: 'published'});
  }});
  const result = publish(api, dir, meta, async () => {
    checks++;
    if (fault === 'moved' && checks === 2) throw new Error('tag changed');
  });
  if (fault) {
    await assert.rejects(result);
    assert(!requests.some(r => r.startsWith('PATCH') || r.startsWith('DELETE')));
    if (fault === 'existing') assert.equal(draft, undefined);
  } else {
    assert.equal(await result, 'published');
    assert.deepEqual(draft.assets.map(a => a.name), publicNames);
  }
}

test('release uploads a new draft, verifies downloads without forwarding tokens and publishes once', t => exercise(t));
for (const fault of ['existing', 'corrupt', 'redirect', 'extra', 'moved']) {
  test('release stops without publishing or deleting on ' + fault, t => exercise(t, fault));
}
