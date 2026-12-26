'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {root, checkoutCommit, verifyFile} = require('./files');
const {client} = require('./github');
const {version, names, publicNames, identityFor, verifyBundle} = require('./bundle');
const policy = require('../../installer/release-tools.json');

const tag = 'v' + version;
const sha = /^[0-9a-f]{40}$/;

// Only a new maintainer tag can authorize a write. Manual dispatch is always a rehearsal.
function modeFor(event, env) {
  assert(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === policy.repository &&
    event.repository?.id === policy.repositoryId && event.repository?.full_name === policy.repository &&
    event.repository.fork === false, 'Unexpected repository');
  for (const actor of [env.GITHUB_ACTOR, env.GITHUB_TRIGGERING_ACTOR, event.sender?.login]) {
    assert(policy.allowedActors.includes(actor), 'Unauthorized release actor');
  }
  assert.match(env.GITHUB_SHA, sha);
  assert.equal(env.GITHUB_WORKFLOW_SHA, env.GITHUB_SHA, 'Workflow and checkout must match');
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main') return 'rehearsal';
  assert(env.GITHUB_EVENT_NAME === 'push' && event.ref === env.GITHUB_REF && event.deleted === false &&
    event.forced === false, 'Not a normal push');
  if (event.ref === 'refs/heads/release-candidate/' + version) return 'candidate';
  assert.equal(event.ref, 'refs/tags/' + tag, 'Tag must match the package version');
  assert(event.created === true && event.before === '0'.repeat(40), 'Not a new version tag');
  return 'tag';
}

async function checkTag(api, commit, after, expectedTag) {
  const ref = await api.get('/git/ref/tags/' + tag);
  assert.equal(ref.ref, 'refs/tags/' + tag);
  assert.equal(ref.object?.type, 'tag', 'An annotated version tag is required');
  const id = ref.object.sha;
  assert.match(id, sha);
  if (expectedTag) assert.equal(id, expectedTag, 'Tag changed during release');
  assert(after === id || after === commit, 'Push and checkout differ');
  const annotated = await api.get('/git/tags/' + id);
  assert(annotated.sha === id && annotated.tag === tag && annotated.object?.type === 'commit' &&
    annotated.object.sha === commit, 'Tag must point directly to the checked-out commit');
  // A tag approving specific existing bytes cannot authorize a fresh build.
  const message = annotated.message?.trim();
  assert(message && !message.startsWith('{') && !/\b[0-9a-f]{64}\b/i.test(message),
    'Use a plain annotated tag for a new build. Pinned candidates require manual review.');
  return id;
}

function notesFor(meta) {
  const log = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').replaceAll('\r\n', '\n');
  const section = log.split(/^## /m).slice(1).find(block => block.startsWith('[' + version + ']'));
  const changes = section?.split('\n').slice(1).join('\n').trim();
  assert(changes && changes.length < 90000, 'Add a CHANGELOG section for ' + version);
  const base = 'https://github.com/' + policy.repository;
  const download = base + '/releases/download/' + tag + '/';
  return [
    '[Windows x64 安装包](' + download + names.installer + ') · [SHA-256](' + download + names.sums +
      ') · [GStreamer 配套源码](' + download + names.source + ')',
    '升级前请先退出播放器并备份数据目录。旧版用户请正常卸载并保留数据，再安装到空的专用目录。安装包未签名。',
    changes,
    '安装包 SHA-256 为 `' + meta.assets[names.installer].sha256 + '`。',
    '[构建和安装验收](' + base + '/actions/runs/' + meta.runId + ') · [源码](' + base + '/tree/' + meta.commit + ')'
  ].join('\n\n');
}

async function checkArtifact(api, identity, env) {
  assert.match(env.ARTIFACT_ID, /^[1-9]\d*$/);
  assert.match(env.ARTIFACT_DIGEST, /^[a-f0-9]{64}$/);
  const record = await api.get('/actions/artifacts/' + env.ARTIFACT_ID);
  assert.equal(String(record.id), env.ARTIFACT_ID);
  assert.equal(record.expired, false);
  assert.equal(record.digest, 'sha256:' + env.ARTIFACT_DIGEST);
  assert.equal(record.name, 'still-public-' + identity.commit + '-' + identity.attempt);
  assert.equal(String(record.workflow_run?.id), identity.runId);
  assert.equal(record.workflow_run.head_sha, identity.commit);
  assert.equal(record.workflow_run.repository_id, policy.repositoryId);
  assert.equal(record.workflow_run.head_repository_id, policy.repositoryId);
}

function assertDraft(release, id, expected, assets) {
  assert(release.id === id && release.tag_name === tag && release.target_commitish === expected.target_commitish &&
    release.draft === true && release.prerelease === false && release.name === expected.name &&
    release.body.replaceAll('\r\n', '\n') === expected.body, 'Unexpected draft or changed release notes');
  assert.deepEqual(release.assets.map(item => item.name).sort(), Object.keys(assets).sort(), 'Unexpected remote asset set');
  for (const item of release.assets) {
    const local = assets[item.name];
    assert(item.id === local.id && item.size === local.bytes && item.digest === 'sha256:' + local.sha256 &&
      item.state === 'uploaded', 'Remote asset changed: ' + item.name);
  }
}

async function publish(api, dir, meta, checkRef) {
  const expected = {tag_name: tag, target_commitish: meta.commit, name: 'STILL ' + version,
    body: notesFor(meta), draft: true, prerelease: false};
  await api.assertAvailable(tag, meta.commit);
  await checkRef();
  const created = await api.write('/releases', 'POST', expected);
  const id = created.id;
  assert(Number.isSafeInteger(id) && id > 0);
  assertDraft(created, id, expected, {});
  const endpoint = '/releases/' + id;
  // Never delete or adopt a draft. Any failure leaves it for maintainer review.
  const uploaded = {};
  for (const name of publicNames) {
    const file = path.join(dir, name);
    verifyFile(file, meta.assets[name]);
    const asset = await api.upload(id, name, file);
    assert(asset.name === name && asset.state === 'uploaded' && Number.isSafeInteger(asset.id) && asset.id > 0);
    uploaded[name] = {id: asset.id, ...meta.assets[name]};
  }
  assertDraft(await api.get(endpoint), id, expected, uploaded);
  for (const asset of Object.values(uploaded)) await api.verifyDownload(asset.id, asset);
  assertDraft(await api.get(endpoint), id, expected, uploaded);
  await checkRef();
  const published = await api.write(endpoint, 'PATCH', {draft: false, make_latest: 'true'});
  assert(published.id === id && published.tag_name === tag && published.draft === false && published.prerelease === false);
  return published.html_url;
}

async function run(task, env) {
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const mode = modeFor(event, env);
  const identity = identityFor(checkoutCommit(), env);
  assert(['preflight', 'accept', 'verify', 'publish'].includes(task));
  const output = (key, value) => fs.appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n');
  if (task === 'preflight') {
    const tagObject = mode === 'tag' ? await checkTag(client(env.GH_READ_TOKEN), identity.commit, event.after) : '';
    output('tag_object', tagObject);
    output('mode', mode);
    return;
  }
  const dir = path.join(env.RUNNER_TEMP, 'still-bundle');
  const meta = verifyBundle(dir, identity, env.MANIFEST_SHA);
  const notes = notesFor(meta);
  if (task === 'accept') return;
  const writable = task === 'publish';
  if (writable) assert.equal(mode, 'tag', 'Only a new annotated tag push may publish');
  const api = client(writable ? env.GH_TOKEN : env.GH_READ_TOKEN, {writable});
  await checkArtifact(api, identity, env);
  const checkRef = async () => {
    assert.match(env.TAG_OBJECT, sha);
    await checkTag(api, identity.commit, event.after, env.TAG_OBJECT);
  };
  if (mode === 'tag') await checkRef();
  if (writable) {
    const url = await publish(api, dir, meta, checkRef);
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, 'Published ' + url + '\n');
  } else {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, 'Verified artifact ' + env.ARTIFACT_ID + ' for ' + identity.commit +
      ' (' + mode + ').\n\n### Release notes preview\n\n' + notes + '\n');
  }
}

if (require.main === module) run(process.argv[2], process.env).catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});

module.exports = {checkTag, checkArtifact, modeFor, publish, notesFor};
