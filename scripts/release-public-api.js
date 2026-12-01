'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {ROOT, GST_VERSION, GST_ARCHIVE, fileRecordAt, regularBytes, sha256, assertNoLinks} = require('./package-public');
const {loadRecipe} = require('./prepare-release-tools');
const {artifactName, gitState, promotionFromJson, verifyCandidateDirectory} = require('./release-public');
const {COMMIT, integer, CANDIDATE_ZIP_LIMIT, extractZip, safeZipEntries, writeEntries, HASH, assertNames} = require('./release-public-integrity');
const API_VERSION = '2026-03-10';
const RELEASE_PAGE_SIZE = 100;
const MAX_RELEASE_PAGES = 20;
const MAIN_REF = 'refs/heads/main';
const PUBLISH_WORKFLOW = '.github/workflows/release-publish.yml';
const RECOVERY = Object.freeze({
  ref: 'refs/heads/release-recovery/v1.1.0-contents-write',
  tagName: 'v1.1.0',
  tagSha: '63019947608a858732215453ad6e8dee989b331a',
  commit: '6954d1158129ff509a134c738229158ee3c7f770',
  promotionSha256: 'db431e2bfe2d435c4e49a8daf027f184ca0c145cc629a99b82a526c781f230f4'
});

function releasePageLinks(link, base, repositoryId, page) {
  if (link === null && page === 1) return {};
  const links = {};
  for (const part of (link || '').split(',')) {
    const match = /^<([^<>\s]+)>;\s*rel="(next|prev|first|last)"$/.exec(part.trim());
    if (!match || Object.hasOwn(links, match[2])) throw new Error('Unknown release pagination Link');
    const url = new URL(match[1]);
    const keys = [...url.searchParams.keys()].sort();
    const value = url.searchParams.get('page');
    if (url.origin !== 'https://api.github.com' || url.username || url.password || url.hash ||
        ![`${base}/releases`, `/repositories/${repositoryId}/releases`].includes(url.pathname) ||
        keys.join(',') !== 'page,per_page' || url.searchParams.get('per_page') !== String(RELEASE_PAGE_SIZE) || !/^[1-9]\d*$/.test(value || '')) throw new Error('Untrusted release pagination Link');
    links[match[2]] = integer(value, 'release page');
  }
  if ((links.next !== undefined && links.next !== page + 1) ||
      (links.prev !== undefined && (page === 1 || links.prev !== page - 1)) ||
      (links.first !== undefined && links.first !== 1) ||
      (links.last !== undefined && links.last < (links.next || page))) throw new Error('Inconsistent release pagination Link');
  return links;
}

function makeClient({token, writable = false, fetcher = fetch} = {}) {
  if (!token || /[\r\n]/.test(token)) throw new Error('A scoped API token is required');
  const headers = {Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': API_VERSION, 'User-Agent': 'STILL-exact-artifact-release'};
  async function request(method, endpoint, body, {download, transfer, releasePage, expectedStatus, maxJsonBytes = 8 * 1024 ** 2} = {}) {
    if (!endpoint.startsWith('/repos/') || endpoint.includes('..') || /[^a-zA-Z0-9_.\/-]/.test(endpoint)) throw new Error('Invalid fixed GitHub API endpoint');
    if (method !== 'GET' && !writable) throw new Error('Read-only promotion verifier cannot write');
    const query = releasePage === undefined ? '' : `?per_page=${RELEASE_PAGE_SIZE}&page=${releasePage}`;
    const binaryAsset = download === 'release asset';
    const operation = download === 'artifact' ? ' Actions artifact ZIP' : binaryAsset ? ' release asset' : ` ${endpoint}`;
    const status = download === 'artifact' ? 302 : binaryAsset ? 200 : expectedStatus;
    const response = await fetcher(`https://api.github.com${endpoint}${query}`, {method, redirect: 'manual', headers: {...headers, ...(body ? {'Content-Type': 'application/json'} : {}), ...(binaryAsset ? {Accept: 'application/octet-stream'} : {})}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120000)});
    if (download && response.status === 302) {
      const url = URL.parse(response.headers.get('location'));
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
          !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname) && !/^[a-z0-9-]+\.blob\.core\.windows\.net$/.test(url.hostname)) throw new Error('Unapproved artifact/asset download host');
      // Never forward the repository token to a signed storage URL.
      const storage = await fetcher(url.href, {redirect: 'error', signal: AbortSignal.timeout(120000)});
      if (storage.status !== 200) throw new Error(`GitHub storage${operation} failed: HTTP ${storage.status}`);
      return transfer ? streamVerified(storage, transfer) : boundedBytes(storage, CANDIDATE_ZIP_LIMIT);
    }
    if (!response.ok || (status !== undefined && response.status !== status)) throw new Error(`GitHub API ${method}${operation} failed: HTTP ${response.status}`);
    if (download) return transfer ? streamVerified(response, transfer) : boundedBytes(response, CANDIDATE_ZIP_LIMIT);
    const bytes = await boundedBytes(response, maxJsonBytes);
    let data;
    try {data = JSON.parse(bytes.toString('utf8'));}
    catch {throw new Error('GitHub API returned invalid JSON');}
    return releasePage === undefined ? data : {data, link: response.headers.get('link')};
  }
  async function download(repository, id, kind, transfer) {
    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository) || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid fixed GitHub download identity');
    const resource = kind === 'artifact' ? `actions/artifacts/${id}/zip` : `releases/assets/${id}`;
    return request('GET', `/repos/${repository}/${resource}`, undefined, {download: kind, transfer});
  }
  return {
    get: endpoint => request('GET', endpoint),
    downloadArtifact: (repository, id, transfer) => download(repository, id, 'artifact', transfer),
    downloadReleaseAsset: (repository, id, transfer) => download(repository, id, 'release asset', transfer),
    assertNoRelease: async ({repository, repositoryId}, tagName, commit, {log = () => {}} = {}) => {
      if (!writable || !COMMIT.test(commit) || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) throw new Error('A write-authorized release listing is required');
      const base = `/repos/${repository}`, identity = await request('GET', base, undefined, {expectedStatus: 200});
      if (identity?.id !== repositoryId || identity.full_name !== repository || identity.fork !== false) throw new Error('Release repository identity differs');
      const permissions = identity.permissions;
      if (permissions !== undefined && (!permissions || typeof permissions !== 'object' || Array.isArray(permissions) ||
          Object.values(permissions).some(flag => typeof flag !== 'boolean'))) throw new Error('Repository permission metadata has an invalid shape');
      log(`GitHub repository permissions.push=${permissions?.push ?? 'absent'}.`);
      // The repository push flag is metadata. This non-persistent endpoint checks Contents: write for the same token.
      const notes = await request('POST', `${base}/releases/generate-notes`, {tag_name: tagName, target_commitish: commit}, {expectedStatus: 200, maxJsonBytes: 1024 * 1024});
      if (typeof notes?.name !== 'string' || typeof notes.body !== 'string') throw new Error('Cannot confirm release write capability from generated notes response');
      log('GitHub generate-notes verified Contents: write (HTTP 200).');
      const seen = new Set();
      let last;
      for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
        const {data, link} = await request('GET', `${base}/releases`, undefined, {releasePage: page, expectedStatus: 200});
        const links = releasePageLinks(link, base, repositoryId, page);
        if (links.last !== undefined && last !== undefined && last !== links.last) throw new Error('Release pagination changed during listing');
        last = links.last ?? last;
        if (!Array.isArray(data) || data.length > RELEASE_PAGE_SIZE || (page > 1 && data.length === 0) || (links.next && data.length !== RELEASE_PAGE_SIZE) ||
            (last !== undefined && Boolean(links.next) !== (page < last))) throw new Error('Incomplete or unknown release listing page');
        for (const release of data) {
          if (!release || !Number.isSafeInteger(release.id) || release.id < 1 || typeof release.tag_name !== 'string' || typeof release.draft !== 'boolean' || seen.has(release.id)) throw new Error('Unknown or repeated release in listing');
          seen.add(release.id);
          if (release.tag_name === tagName) throw new Error('An existing release/draft for this tag must be handled by the CEO; no automatic resume');
        }
        if (!links.next) return;
        if (last > MAX_RELEASE_PAGES) break;
      }
      throw new Error('Release listing exceeds the reviewed pagination bound');
    },
    write: (method, endpoint, body) => request(method, endpoint, body),
    upload: async (repository, releaseId, name, bytes, fromDisk) => {
      if (!writable || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) throw new Error('Invalid release upload authority');
      integer(releaseId, 'draft release ID');
      if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error('Invalid closed asset name');
      const url = `https://uploads.github.com/repos/${repository}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`;
      const body = fromDisk ? await fs.openAsBlob(assertNoLinks(fromDisk)) : bytes;
      const length = fromDisk ? body.size : body.length;
      if (fromDisk && length !== bytes) throw new Error('Release asset length changed before upload');
      const response = await fetcher(url, {method: 'POST', redirect: 'error', headers: {...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': String(length)}, body, signal: AbortSignal.timeout(600000)});
      if (!response.ok) throw new Error(`GitHub asset upload failed: HTTP ${response.status}`);
      return JSON.parse((await boundedBytes(response, 1024 * 1024)).toString('utf8'));
    }
  };
}
async function streamVerified(response, {bytes, sha256: expectedHash, destination}) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > CANDIDATE_ZIP_LIMIT || !HASH.test(expectedHash) || !response.body) throw new Error('Invalid HTTP asset bound');
  const length = response.headers.get('content-length');
  if (length !== null && length !== String(bytes)) throw new Error('HTTP asset length header differs');
  const encoding = response.headers.get('content-encoding');
  if (encoding !== null && encoding !== 'identity') throw new Error('Unexpected HTTP asset encoding');
  let file;
  if (destination) {
    const target = assertNoLinks(destination, {allowMissing: true}), parent = assertNoLinks(path.dirname(target));
    const space = fs.statfsSync(parent, {bigint: true});
    if (space.bavail * space.bsize < BigInt(bytes) + 32n * 1024n ** 2n) throw new Error('Insufficient space for HTTP asset download');
    file = await fs.promises.open(target, 'wx');
  }
  try {
    const digest = createHash('sha256'); let total = 0;
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > bytes) throw new Error('HTTP asset exceeds exact size');
      digest.update(chunk);
      if (file) {
        let offset = 0;
        while (offset < chunk.length) {
          const {bytesWritten} = await file.write(chunk, offset, chunk.length - offset);
          if (!bytesWritten) throw new Error('HTTP asset disk write stalled');
          offset += bytesWritten;
        }
      }
    }
    if (total !== bytes || digest.digest('hex') !== expectedHash) throw new Error('HTTP asset bytes differ');
    return {bytes, sha256: expectedHash};
  } finally {if (file) await file.close();}
}
async function boundedBytes(response, maximum) {
  if (!response.body) throw new Error('Missing API/download response body');
  const chunks = []; let total = 0;
  for await (const chunk of response.body) {total += chunk.length; if (total > maximum) throw new Error('API/download response exceeds bound'); chunks.push(chunk);}
  return Buffer.concat(chunks);
}
function isAuthorizedNewPush(event, env, policy) {
  return env.GITHUB_EVENT_NAME === 'push' && event?.created === true && event.forced === false && event.deleted === false && event.before === '0'.repeat(40) &&
    env.GITHUB_REPOSITORY === policy.repository && event.repository?.full_name === policy.repository && event.repository?.id === policy.repositoryId && event.repository?.fork === false &&
    policy.allowedActors.includes(env.GITHUB_ACTOR) && policy.allowedActors.includes(env.GITHUB_TRIGGERING_ACTOR || env.GITHUB_ACTOR) && policy.allowedActors.includes(event.sender?.login) &&
    env.GITHUB_REF === event.ref && COMMIT.test(event.after || '');
}
function verifyTagEvent(event, env, policy) {
  if (!isAuthorizedNewPush(event, env, policy) || !/^refs\/tags\/v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(event.ref || '')) throw new Error('Release requires an authorized new non-forced annotated tag push');
  return event.ref.slice('refs/tags/'.length);
}
function verifyRecoveryEvent(event, env, policy) {
  if (!isAuthorizedNewPush(event, env, policy) || event.ref !== RECOVERY.ref || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.GITHUB_REPOSITORY_ID !== String(policy.repositoryId) || !policy.allowedActors.includes(env.GITHUB_TRIGGERING_ACTOR) ||
      env.GITHUB_SHA !== event.after || env.GITHUB_WORKFLOW_SHA !== event.after ||
      env.GITHUB_WORKFLOW_REF !== `${policy.repository}/${PUBLISH_WORKFLOW}@${RECOVERY.ref}`) throw new Error('Recovery requires the authorized first push of the fixed v1.1.0 recovery branch');
}
async function verifyRecoveryRefs(client, base, commit) {
  for (const ref of [RECOVERY.ref, MAIN_REF]) {
    const remote = await client.get(`${base}/git/ref/${ref.slice('refs/'.length)}`);
    if (remote?.ref !== ref || remote.object?.type !== 'commit' || remote.object.sha !== commit) throw new Error('Recovery branch and main must both identify the verified recovery commit');
  }
}
function verifyTagCheckout(root, ref, tagSha, commit, runGit) {
  const localTag = runGit('git', ['rev-parse', '--verify', `${ref}^{tag}`], {cwd: root, encoding: 'utf8', windowsHide: true});
  if (localTag.error || localTag.status !== 0 || localTag.stdout.trim() !== tagSha || gitState(root, runGit) !== commit) throw new Error('Checked-out tag object or clean source commit differs');
}
function verifyRecoveryTagMessage(sourceRoot, runGit) {
  const tag = runGit('git', ['cat-file', 'tag', RECOVERY.tagSha], {cwd: sourceRoot, windowsHide: true, maxBuffer: 8192});
  const boundary = Buffer.isBuffer(tag.stdout) ? tag.stdout.indexOf('\n\n') : -1;
  if (tag.error || tag.status !== 0 || boundary < 0 || sha256(tag.stdout.subarray(boundary + 2)) !== RECOVERY.promotionSha256) throw new Error('Local tag message does not match the accepted promotion bytes');
}
async function verifyPromotion({root = ROOT, event, env = process.env, client, writable = false, outputDirectory, runGit = spawnSync, verifyBundle = verifyCandidateDirectory} = {}) {
  const policy = loadRecipe(root), base = `/repos/${policy.repository}`;
  const recovery = event?.ref === RECOVERY.ref;
  if (recovery) verifyRecoveryEvent(event, env, policy);
  const tagName = recovery ? RECOVERY.tagName : verifyTagEvent(event, env, policy);
  const tagRef = `refs/tags/${tagName}`;
  const repository = await client.get(base);
  if (repository.id !== policy.repositoryId || repository.full_name !== policy.repository || repository.fork !== false) throw new Error('Release repository identity differs');
  if (recovery) {
    if (repository.default_branch !== 'main' || gitState(root, runGit) !== event.after) throw new Error('Clean recovery checkout or default branch differs');
    await verifyRecoveryRefs(client, base, event.after);
  }
  const ref = await client.get(`${base}/git/ref/tags/${encodeURIComponent(tagName)}`);
  if (ref.ref !== tagRef || ref.object?.type !== 'tag' || !COMMIT.test(ref.object.sha || '')) throw new Error('Release ref must identify an exact annotated tag object');
  const tag = await client.get(`${base}/git/tags/${ref.object.sha}`);
  if (tag.sha !== ref.object.sha || tag.tag !== tagName || tag.object?.type !== 'commit' || !COMMIT.test(tag.object.sha)) throw new Error('Tag is not a direct annotated commit promotion');
  const promotion = promotionFromJson(tag.message);
  if (`v${promotion.version}` !== tagName || promotion.commit !== tag.object.sha) throw new Error('Annotated tag version/commit differs');
  if (recovery) {
    if (tag.sha !== RECOVERY.tagSha || promotion.commit !== RECOVERY.commit || sha256(Buffer.from(`${JSON.stringify(promotion)}\n`)) !== RECOVERY.promotionSha256) throw new Error('Recovery tag or canonical promotion differs from the accepted v1.1.0 candidate');
  } else {
    if (env.GITHUB_SHA !== promotion.commit || env.GITHUB_WORKFLOW_SHA !== promotion.commit) throw new Error('Annotated tag version/commit differs');
    if (event.after !== tag.sha && event.after !== promotion.commit) throw new Error('Push SHA differs from the verified tag object and target commit');
  }
  if (writable && (env.STILL_VERIFIED_TAG_OBJECT !== tag.sha || env.STILL_VERIFIED_TAG_COMMIT !== promotion.commit)) throw new Error('Tag object or commit differs from the read-only verification job');
  const sourceRoot = recovery ? assertNoLinks(path.join(root, 'tools/release-recovery-source')) : root;
  verifyTagCheckout(sourceRoot, tagRef, tag.sha, promotion.commit, runGit);
  if (recovery) verifyRecoveryTagMessage(sourceRoot, runGit);
  const run = await client.get(`${base}/actions/runs/${promotion.candidate_run_id}/attempts/${promotion.candidate_run_attempt}`);
  if (run.id !== promotion.candidate_run_id || run.run_attempt !== promotion.candidate_run_attempt || run.status !== 'completed' || run.conclusion !== 'success' || run.event !== 'push' ||
      run.head_sha !== promotion.commit || run.head_branch !== `release-candidate/${promotion.version}` || run.path !== policy.candidateWorkflow || run.repository?.id !== policy.repositoryId || run.head_repository?.id !== policy.repositoryId ||
      !policy.allowedActors.includes(run.actor?.login) || !policy.allowedActors.includes(run.triggering_actor?.login || run.actor?.login)) throw new Error('Exact candidate workflow attempt is not an approved successful own-repository push');
  if (promotion.version === GST_VERSION) {
    const jobs = await client.get(base + '/actions/runs/' + promotion.candidate_run_id + '/attempts/' + promotion.candidate_run_attempt + '/jobs');
    if (jobs.total_count !== 2 || !Array.isArray(jobs.jobs) || jobs.jobs.length !== 2 ||
        !['candidate', 'Exact Setup install and rollback (Windows x64)'].every(name => jobs.jobs.some(job => job.name === name &&
          job.head_sha === promotion.commit && job.run_id === promotion.candidate_run_id &&
          job.status === 'completed' && job.conclusion === 'success'))) throw new Error('The exact candidate attempt lacks its successful build and Setup rollback jobs');
  }
  const artifact = await client.get(`${base}/actions/artifacts/${promotion.artifact_id}`);
  if (artifact.id !== promotion.artifact_id || artifact.expired !== false || artifact.name !== artifactName(promotion.version, promotion.commit) || artifact.digest !== promotion.artifact_digest ||
      artifact.workflow_run?.id !== promotion.candidate_run_id || artifact.workflow_run?.head_sha !== promotion.commit || artifact.workflow_run?.repository_id !== policy.repositoryId || artifact.workflow_run?.head_repository_id !== policy.repositoryId ||
      !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes < 1 || artifact.size_in_bytes > CANDIDATE_ZIP_LIMIT) throw new Error('Exact candidate artifact identity/digest differs');
  const target = assertNoLinks(outputDirectory || path.join(root, 'tools/release-promotion-candidate'), {allowMissing: true});
  if (promotion.version === GST_VERSION) {
    const destination = target + '.zip';
    const expected = {bytes: artifact.size_in_bytes, sha256: artifact.digest.slice(7)};
    await client.downloadArtifact(policy.repository, promotion.artifact_id, {...expected, destination});
    if (JSON.stringify(fileRecordAt(path.dirname(destination), path.basename(destination), CANDIDATE_ZIP_LIMIT)) !== JSON.stringify(expected)) throw new Error('Downloaded artifact ZIP differs from the accepted digest');
    await extractZip(destination, target);
    if (JSON.stringify(fileRecordAt(path.dirname(destination), path.basename(destination), CANDIDATE_ZIP_LIMIT)) !== JSON.stringify(expected)) throw new Error('Accepted ZIP changed during extraction');
  } else {
    const archive = await client.downloadArtifact(policy.repository, promotion.artifact_id);
    if (archive.length !== artifact.size_in_bytes || 'sha256:' + sha256(archive) !== promotion.artifact_digest) throw new Error('Downloaded artifact ZIP differs from the accepted digest');
    writeEntries(safeZipEntries(archive), target);
  }
  const verified = verifyBundle(target, {sourceRoot, expected: promotion, policy});
  return {policy, base, tagName, tagSha: tag.sha, promotion, artifact, verified, outputDirectory: target, recoveryCommit: recovery ? event.after : null};
}
async function publishVerified(result, client, {log = value => process.stdout.write(`${value}\n`)} = {}) {
  const {policy, base, tagName, tagSha, promotion, verified, recoveryCommit} = result;
  await client.assertNoRelease(policy, tagName, promotion.commit, {log});
  if (recoveryCommit) await verifyRecoveryRefs(client, base, recoveryCommit);
  const currentRef = await client.get(`${base}/git/ref/tags/${encodeURIComponent(tagName)}`);
  if (currentRef.ref !== `refs/tags/${tagName}` || currentRef.object?.type !== 'tag' || currentRef.object.sha !== tagSha) throw new Error('Tag changed before draft creation');
  const gstreamer = promotion.version === GST_VERSION;
  const changes = promotion.version === '1.1.1' ? `

### 1.1.1 界面更新

播放源连接状态、本地播放内核的准备进度和重试入口已移到左下角的 **音频与设置**。收起内核设置后，状态更新会保持面板收起，重新打开设置可再次查看。

从旧版升级时，先关闭 STILL 并卸载旧版程序，再安装 1.1.1。曲库、设置、登录状态和专属播放内核保留在 \`%LOCALAPPDATA%\\STILL\`。` : '';
  const release = await client.write('POST', `${base}/releases`, {tag_name: tagName, name: `STILL ${promotion.version}`, draft: true, prerelease: false,
    body: gstreamer ? [
      'STILL · 静室是 Windows x64 本地音频播放器。', '',
      '### 安装', '',
      '在 Windows 10 或更新的 x64 版本上运行 STILL-1.1.3-Setup-x64.exe。升级时先关闭并卸载旧版程序。曲库、设置和音频文件会保留。Setup 未签名，可按 SHA256SUMS.txt 校验。', '',
      '### 播放', '',
      '随包的 GStreamer 1.28.9 支持本地文件和 CUE 子曲。音频设置提供输出设备、WASAPI 独占模式和信号路径。Hi-Fi 提供分析、响度、处理规则和 ABX。具体格式、模式和硬件边界见使用指南。', '',
      '[使用指南](https://github.com/' + policy.repository + '/blob/' + tagName + '/docs/public-user-guide.md)', '',
      '### 验证范围', '',
      '历史 DX5 II 实机记录覆盖 WASAPI Event／Push 双向各 20/20，以及 DSF／DFF 的 Event DoP 驱动提交和释放。DX5 II 缺少匹配的原生 ASIO 驱动。DAC 锁态、USB 电气和模拟回采没有测量。', '',
      '1.1.3 的发行验收针对同一提交和官方 Setup，覆盖软件回归、离线安装、从正常入口播放和换曲、歌词偏移读回及卸载回滚。此版本未重测 DX5 II 的物理链路。', '',
      '对应源和构建配方随同发布，见 ' + GST_ARCHIVE.name + '。',
      '构建来自 CI 运行 ' + promotion.candidate_run_id + ' 第 ' + promotion.candidate_run_attempt + ' 次尝试，工件 ' + promotion.artifact_id + '，提交 ' + promotion.commit + '。'
    ].join('\n') : `STILL · 静室是一款独立 Windows 音乐播放器。${changes}

### 安装

需要 Windows 10 或更新版本（x64）及 .NET Framework 4.8 或更新版本。下载并运行 \`STILL-${promotion.version}-Setup-x64.exe\`。首次启动会使用原封不动的官方 foobar2000 安装文件自动准备独立播放内核，无需预装 Node.js 或 foobar2000。

### 主要功能

- 支持 CUE 原生子曲导入。
- 支持原文、译文与内嵌歌词，并可实时调整歌词偏移。
- 读取内嵌封面和同目录封面，使用分级缓存。
- 记住窗口位置，可设置播放时防止系统睡眠与定时停止。
- 支持 Windows 媒体控件和媒体键。

### 音频与兼容性

- USB DAC 授权可选择硬件实例或本机当前 Windows 端点。范围取决于 Windows 能核验的身份和当前连接，所选操作须由用户审阅并确认，结果以实际验证为准。
- Apple Music 官方网页会话需要 Microsoft Edge WebView2 Runtime，经 Windows 系统音频输出。本版尚未提供可验证的 Apple Music 独占输出。

### 校验与指南

Setup 未签名，Windows 可能显示未知发布者。请用 \`SHA256SUMS.txt\` 校验下载文件。

[使用指南](https://github.com/${policy.repository}/blob/${tagName}/docs/public-user-guide.md)

构建来自固定 CI 候选运行 ${promotion.candidate_run_id} 的第 ${promotion.candidate_run_attempt} 次尝试，Artifact ${promotion.artifact_id}，源码 \`${promotion.commit}\`。`});
  integer(release.id, 'new draft release ID');
  if (release.tag_name !== tagName || release.draft !== true || release.assets?.length) throw new Error('New draft identity is unexpected; retain for manual review');
  log(`Created own draft release ${release.id}; failures retain it for CEO review.`);
  const uploaded = [];
  for (const [name, expected] of Object.entries(verified.assets)) {
    let asset;
    if (gstreamer) {
      if (JSON.stringify(fileRecordAt(verified.releaseRoot, name)) !== JSON.stringify(expected)) throw new Error('Accepted asset changed before upload; own draft retained');
      asset = await client.upload(policy.repository, release.id, name, expected.bytes, path.join(verified.releaseRoot, name));
    } else {
      const bytes = regularBytes(verified.releaseRoot, name);
      if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256) throw new Error('Accepted asset changed before upload; own draft retained');
      asset = await client.upload(policy.repository, release.id, name, bytes);
    }
    if (!Number.isSafeInteger(asset.id) || asset.name !== name || asset.size !== expected.bytes || asset.state !== 'uploaded') throw new Error('Uploaded asset metadata differs; own draft retained');
    uploaded.push({id: asset.id, name, ...expected});
  }
  const remote = await client.get(`${base}/releases/${release.id}`);
  if (remote.draft !== true || remote.tag_name !== tagName || remote.id !== release.id) throw new Error('Draft state changed before verification');
  assertNames((remote.assets || []).map(asset => asset.name), Object.keys(verified.assets), gstreamer ? 'remote six-asset release namespace' : 'remote five-asset release namespace');
  for (const expected of uploaded) {
    const asset = remote.assets.find(item => item.id === expected.id && item.name === expected.name);
    if (!asset || asset.size !== expected.bytes || asset.state !== 'uploaded') throw new Error('Remote asset identity/size differs; own draft retained');
    const expectedBytes = {bytes: expected.bytes, sha256: expected.sha256};
    const remoteBytes = gstreamer ? await client.downloadReleaseAsset(policy.repository, asset.id, expectedBytes) : null;
    const bytes = gstreamer ? null : await client.downloadReleaseAsset(policy.repository, asset.id);
    if ((gstreamer ? JSON.stringify(remoteBytes) !== JSON.stringify(expectedBytes) : bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256) ||
        asset.digest && asset.digest !== `sha256:${expected.sha256}`) throw new Error('Remote asset bytes differ; own draft retained');
  }
  if (recoveryCommit) await verifyRecoveryRefs(client, base, recoveryCommit);
  const finalRef = await client.get(`${base}/git/ref/tags/${encodeURIComponent(tagName)}`);
  if (finalRef.ref !== `refs/tags/${tagName}` || finalRef.object?.type !== 'tag' || finalRef.object.sha !== tagSha) throw new Error('Tag changed before publication; own draft retained');
  const published = await client.write('PATCH', `${base}/releases/${release.id}`, {draft: false});
  if (published.id !== release.id || published.draft !== false || published.tag_name !== tagName) throw new Error('Publication response differs; manual review required');
  log(`Published verified release ${release.id}.`);
  return {id: release.id, assets: uploaded.map(asset => ({id: asset.id, name: asset.name, sha256: asset.sha256}))};
}
async function main(args = process.argv.slice(2)) {
  if (args.length !== 1 || !['verify', 'publish'].includes(args[0])) throw new Error('Usage: node scripts/release-public-api.js verify|publish');
  if (!process.env.GITHUB_EVENT_PATH) throw new Error('A fixed Actions push event file is required');
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const writable = args[0] === 'publish';
  const token = writable ? process.env.GH_TOKEN : process.env.GH_READ_TOKEN;
  const client = makeClient({token, writable});
  const result = await verifyPromotion({event, client, writable});
  if (writable) await publishVerified(result, client);
  else {
    if (!process.env.GITHUB_OUTPUT) throw new Error('A fixed Actions step output file is required');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `tag_object_sha=${result.tagSha}\ntag_commit_sha=${result.promotion.commit}\n`);
    process.stdout.write(`Exact promotion verified: run ${result.promotion.candidate_run_id}, artifact ${result.promotion.artifact_id}.\n`);
  }
}
if (require.main === module) main().catch(error => {process.stderr.write(`${error.message}\n`); process.exitCode = 1;});
module.exports = {makeClient, boundedBytes, streamVerified, verifyTagEvent, verifyPromotion, publishVerified};
