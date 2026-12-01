'use strict';

const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');

const root = path.resolve(__dirname, '..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const pretty = data => Buffer.from(JSON.stringify(data, null, 2) + '\n');
const fileComponents = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;

function canonical(relative) {
  if (typeof relative !== 'string' || !relative.split('/').every(part =>
    fileComponents.test(part) && !part.endsWith('.') &&
    !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) {
    throw new Error('Invalid manifest path: ' + relative);
  }
  return relative;
}

function uniqueFiles(entries) {
  const keys = new Set();
  for (const entry of entries) {
    const key = canonical(entry.path).toLowerCase();
    if (keys.has(key)) throw new Error('Repeated manifest path: ' + entry.path);
    keys.add(key);
  }
  return entries;
}

function samePath(first, second) {
  return process.platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second;
}

function inspectLocal(name, directory) {
  const absolute = path.resolve(name);
  const stat = fs.lstatSync(absolute);
  if (!samePath(absolute, fs.realpathSync.native(absolute)) || stat.isSymbolicLink() ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    throw new Error('Unexpected file type, link, or redirected path: ' + name);
  }
  return {absolute, stat};
}

function checkedBytes(name, expected = {}) {
  const {absolute, stat} = inspectLocal(name, false);
  if (stat.size > 64 * 1024 * 1024 ||
      (expected.size !== undefined && stat.size !== expected.size)) {
    throw new Error('Unexpected size: ' + name);
  }
  const bytes = fs.readFileSync(absolute);
  if (stat.size !== bytes.length || (expected.sha256 && sha256(bytes) !== expected.sha256)) {
    throw new Error('SHA-256 mismatch: ' + name);
  }
  return bytes;
}

function pe(bytes) {
  if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') throw new Error('Expected a DOS header');
  const coff = bytes.readUInt32LE(0x3c);
  if (coff + 24 > bytes.length || bytes.readUInt32LE(coff) !== 0x4550) throw new Error('Expected a PE header');
  const optional = coff + 24;
  const optionalSize = bytes.readUInt16LE(coff + 20);
  const sections = optional + optionalSize;
  const sectionCount = bytes.readUInt16LE(coff + 6);
  if (sections + sectionCount * 40 > bytes.length || optionalSize < 112 + 16 * 8 ||
      bytes.readUInt16LE(coff + 4) !== 0x8664 || bytes.readUInt16LE(optional) !== 0x20b ||
      bytes.readUInt32LE(optional + 108) < 16) {
    throw new Error('Expected an x64 PE32+ binary');
  }

  function locate(rva, size) {
    for (let index = 0; index < sectionCount; index += 1) {
      const section = sections + index * 40;
      const delta = rva - bytes.readUInt32LE(section + 12);
      const rawSize = bytes.readUInt32LE(section + 16);
      if (delta >= 0 && delta + size <= rawSize) {
        const start = bytes.readUInt32LE(section + 20) + delta;
        if (start + size <= bytes.length) return start;
        break;
      }
    }
    throw new Error('PE data directory is outside its file section');
  }

  const directory = index => {
    const entry = optional + 112 + index * 8;
    return {rva: bytes.readUInt32LE(entry), size: bytes.readUInt32LE(entry + 4)};
  };
  const imports = new Set();
  for (const [index, stride, nameField] of [[1, 20, 12], [13, 32, 4]]) {
    const {rva, size} = directory(index);
    if (!size) continue;
    const start = locate(rva, size);
    for (let entry = start; entry + stride <= start + size; entry += stride) {
      const nameRva = bytes.readUInt32LE(entry + nameField);
      if (!nameRva) break;
      if (index === 13 && bytes.readUInt32LE(entry) !== 1) throw new Error('Expected RVA-based delay imports');
      const name = locate(nameRva, 1);
      const end = bytes.indexOf(0, name);
      const dll = end >= name && end - name <= 255 ? bytes.toString('ascii', name, end).toLowerCase() : '';
      if (!/^[a-z0-9_.-]+\.dll$/.test(dll)) throw new Error('Invalid imported DLL name');
      imports.add(dll);
    }
  }

  const exports = new Set();
  const exportDirectory = directory(0);
  if (exportDirectory.size) {
    const start = locate(exportDirectory.rva, 40);
    const count = bytes.readUInt32LE(start + 24);
    if (count > 0) {
      const names = locate(bytes.readUInt32LE(start + 32), count * 4);
      for (let index = 0; index < count; index += 1) {
        const name = locate(bytes.readUInt32LE(names + index * 4), 1);
        const end = bytes.indexOf(0, name);
        if (end < name || end - name > 4096) throw new Error('Invalid exported name');
        exports.add(bytes.toString('ascii', name, end));
      }
    }
  }

  const codeView = [];
  const debug = directory(6);
  if (debug.size) {
    const start = locate(debug.rva, debug.size);
    if (debug.size % 28) throw new Error('Malformed PE debug directory');
    for (let entry = start; entry < start + debug.size; entry += 28) {
      if (bytes.readUInt32LE(entry + 12) !== 2) continue;
      const size = bytes.readUInt32LE(entry + 16);
      const pointer = bytes.readUInt32LE(entry + 24);
      if (size < 25 || pointer + size > bytes.length ||
          locate(bytes.readUInt32LE(entry + 20), size) !== pointer ||
          bytes.toString('ascii', pointer, pointer + 4) !== 'RSDS') {
        throw new Error('Unexpected PE CodeView record');
      }
      const name = pointer + 24;
      const end = bytes.indexOf(0, name);
      if (end < name || end >= pointer + size) throw new Error('Unterminated PE CodeView path');
      codeView.push({name, size: pointer + size - name, value: bytes.toString('utf8', name, end)});
    }
  }
  return {imports: [...imports].sort(), exports, codeView, signed: directory(4).size !== 0};
}

function vendorBytes(bytes, entry) {
  if (!entry.pe) return bytes;
  const {codeView, signed} = pe(bytes);
  if (entry.source === 'vc' && (!signed || codeView.length !== 1 || codeView[0].value !== entry.publicCodeView)) {
    throw new Error('Microsoft signed CodeView path differs: ' + entry.path);
  }
  for (const record of codeView) {
    const absolute = /^(?:[a-z]:|[\\/])/i.test(record.value);
    if (!absolute) continue;
    if (entry.source === 'vc' && signed && record.value === entry.publicCodeView) continue;
    if (entry.source !== 'sdk' || signed || !/^C:\\projects\\repos\\cerbero\.git\\1\.28\\/i.test(record.value)) {
      throw new Error('Unexpected absolute CodeView path: ' + entry.path);
    }
    const filename = path.win32.basename(record.value);
    if (!/^[a-zA-Z0-9_.-]+\.pdb$/.test(filename)) throw new Error('Unexpected PDB filename: ' + entry.path);
    bytes.fill(0, record.name, record.name + record.size);
    bytes.write(filename, record.name, 'ascii');
  }
  return bytes;
}

function ensureImports(binary, relative, runtime, availableDlls) {
  const checked = pe(binary);
  for (const name of checked.imports) {
    if (!availableDlls.has(name) && !runtime.windowsSystemDlls.includes(name) &&
        !/^api-ms-win-crt-[a-z0-9-]+\.dll$/.test(name)) {
      throw new Error(relative + ' imports an unlisted library: ' + name);
    }
  }
  return checked;
}

function tarHeader(relative, size) {
  const header = Buffer.alloc(512);
  let filename = canonical(relative);
  if (filename.length > 100) {
    const split = filename.lastIndexOf('/');
    if (split < 0 || split > 155 || filename.length - split - 1 > 100) throw new Error('USTAR path is too long');
    header.write(filename.slice(0, split), 345, 'ascii');
    filename = filename.slice(split + 1);
  }
  header.write(filename, 0, 'ascii');
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.fill(32, 148, 156);
  header[156] = 48;
  header.write('ustar\0' + '00', 257, 'ascii');
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return header;
}

async function writeSourceArchive(entries, archive) {
  uniqueFiles(entries);
  entries.sort((first, second) => first.path < second.path ? -1 : first.path > second.path ? 1 : 0);
  const digest = createHash('sha256');
  let size = 0;
  function* archiveBytes() {
    for (const entry of entries) {
      const bytes = entry.bytes();
      yield tarHeader(entry.path, bytes.length);
      yield bytes;
      yield Buffer.alloc((512 - bytes.length % 512) % 512);
    }
    yield Buffer.alloc(1024);
  }
  function* countedBytes() {
    for (const bytes of archiveBytes()) {
      digest.update(bytes);
      size += bytes.length;
      yield bytes;
    }
  }
  const temporary = fs.mkdtempSync(path.join(path.dirname(archive), '.gstreamer-source-'));
  const partial = path.join(temporary, path.basename(archive));
  await pipeline(Readable.from(countedBytes()), fs.createWriteStream(partial, {flags: 'wx'}));
  fs.linkSync(partial, archive);
  fs.unlinkSync(partial);
  fs.rmdirSync(temporary);
  return {name: path.basename(archive), size, sha256: digest.digest('hex')};
}

function fetchGitSource(entry, directory, output) {
  if (!/^[a-f0-9]{40}$/.test(entry.gitCommit) || !/^[a-f0-9]{40}$/.test(entry.gitTree)) {
    throw new Error('Expected fixed Git commit and tree identifiers');
  }
  const gitDirectory = fs.mkdtempSync(path.join(directory, '.source-git-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL'});
  function git(args) {
    const result = spawnSync('git.exe', ['-C', gitDirectory, '-c', 'protocol.allow=never',
      '-c', 'protocol.https.allow=always', ...args], {env, encoding: 'utf8', timeout: 180000, windowsHide: true});
    if (result.error || result.status !== 0) throw new Error('Git source acquisition failed: ' + args[0] + ' ' + entry.file);
    return result.stdout.trim();
  }
  git(['init', '--bare', '--template=']);
  git(['fetch', '--no-tags', '--depth=1', entry.url, entry.gitCommit]);
  if (git(['rev-parse', 'FETCH_HEAD']) !== entry.gitCommit ||
      git(['rev-parse', 'FETCH_HEAD^{tree}']) !== entry.gitTree) {
    throw new Error('Git source commit or tree differs: ' + entry.file);
  }
  git(['archive', '--format=tar.gz', '-6', '--prefix=chromium-ffmpeg/', '--output=' + output, entry.gitCommit]);
}

function fetchSources(source, directory) {
  inspectLocal(path.dirname(directory), true);
  if (!fs.existsSync(directory)) fs.mkdirSync(directory);
  const {absolute} = inspectLocal(directory, true);
  for (const entry of uniqueFiles(source.upstream.map(file => ({...file, path: file.file})))) {
    const output = path.join(absolute, entry.path);
    if (!fs.existsSync(output)) {
      const url = new URL(entry.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new Error('Expected a fixed public HTTPS source URL');
      }
      const temporary = fs.mkdtempSync(path.join(absolute, '.source-download-'));
      const partial = path.join(temporary, entry.path);
      if (entry.gitCommit) {
        fetchGitSource(entry, absolute, partial);
      } else {
        const fd = fs.openSync(partial, 'wx');
        try {
          const fetch = spawnSync('curl.exe', ['--fail', '--silent', '--show-error', '--location', '--max-redirs', '5',
            '--proto', '=https', '--proto-redir', '=https', '--max-time', '180', '--max-filesize', String(entry.size + 65536),
            '--', entry.url], {stdio: ['ignore', fd, 'inherit'], windowsHide: true});
          if (fetch.error || fetch.status !== 0) throw new Error('Could not fetch ' + entry.path);
        } finally {
          fs.closeSync(fd);
        }
      }
      checkedBytes(partial, entry);
      fs.linkSync(partial, output);
      fs.unlinkSync(partial);
      fs.rmdirSync(temporary);
    }
    checkedBytes(output, entry);
    process.stdout.write(entry.path + ' ' + entry.sha256 + '\n');
  }
}

function readNotice(source, sourceDir, entry) {
  const archive = source.upstream.find(input => input.file === entry.archive);
  if (!archive) throw new Error('Unlisted license archive: ' + entry.archive);
  const input = path.join(sourceDir, canonical(archive.file));
  checkedBytes(input, archive);
  const result = spawnSync('tar.exe', ['-xOf', input, canonical(entry.member)], {maxBuffer: 1024 * 1024});
  if (result.error || result.status !== 0 || result.stdout.length !== entry.size ||
      sha256(result.stdout) !== entry.sha256) throw new Error('License bytes differ for ' + entry.path);
  return result.stdout;
}

function getFlags(args, names) {
  const expected = new Set(names);
  const flags = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!expected.delete(key) || !value || value.startsWith('--')) throw new Error('Invalid argument: ' + key);
    flags.set(key, path.resolve(value));
  }
  if (expected.size) throw new Error('Missing arguments: ' + [...expected].join(', '));
  return flags;
}

function sourceWithNotice(bytes, notice) {
  return notice ? Buffer.concat([Buffer.from('/*\n * ' + notice + '\n */\n'), bytes]) : bytes;
}

function completeWasapiBuild(source, flags) {
  const {absolute: build} = inspectLocal(flags.get('--build-dir'), true);
  const {absolute: sdk} = inspectLocal(flags.get('--sdk-root'), true);
  const vcVars = inspectLocal(flags.get('--vc-vars'), false).absolute;
  const buildReceipt = path.join(build, source.wasapiCompilation.receipt);
  if (fs.existsSync(buildReceipt)) throw new Error('Use a fresh BuildOnly output directory');
  const batch = path.join(build, source.wasapiCompilation.batch.path);
  checkedBytes(batch, source.wasapiCompilation.batch);

  const staged = source.generatedWasapi2.map(entry => {
    const filename = path.join(build, canonical(entry.path));
    const expected = entry.beforeNotice || entry;
    const original = checkedBytes(filename, expected);
    const bytes = sourceWithNotice(original, entry.modificationNotice);
    if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) {
      throw new Error('Generated WASAPI2 source differs: ' + entry.path);
    }
    return {filename, bytes, changed: Boolean(entry.modificationNotice)};
  });
  for (const {filename, bytes, changed} of staged) {
    if (changed) fs.writeFileSync(filename, bytes);
  }
  const compilation = spawnSync('cmd.exe', ['/d', '/c', source.wasapiCompilation.batch.path], {
    cwd: build, stdio: 'inherit', windowsHide: true, env: {
      ...process.env, STILL_GST_MSVC_BUILD: vcVars, STILL_GST_SDK_BUILD: sdk
    }
  });
  if (compilation.error || compilation.status !== 0) throw new Error('WASAPI2 notice rebuild failed');
  for (const entry of source.generatedWasapi2) checkedBytes(path.join(build, entry.path), entry);
  const plugin = checkedBytes(path.join(build, 'gstwasapi2.dll'));
  const helper = checkedBytes(path.join(build, 'still-gstreamer.exe'));
  const receipt = {
    schemaVersion: 1, batchSha256: source.wasapiCompilation.batch.sha256,
    modifiedSources: source.generatedWasapi2.filter(entry => entry.modificationNotice),
    patchedPlugin: {size: plugin.length, sha256: sha256(plugin)},
    helper: {size: helper.length, sha256: sha256(helper)}
  };
  fs.writeFileSync(buildReceipt, pretty(receipt), {flag: 'wx'});
  process.stdout.write(JSON.stringify(receipt) + '\n');
}

function extractCrt(runtime, flags) {
  const output = flags.get('--output');
  inspectLocal(path.dirname(output), true);
  if (fs.existsSync(output)) throw new Error('Expected a new CRT output directory');
  const redist = runtime.microsoftRuntime;
  const bytes = checkedBytes(flags.get('--redist-exe'), redist);
  const directCab = bytes.subarray(redist.outerCab.offset, redist.outerCab.offset + redist.outerCab.size);
  if (directCab.length !== redist.outerCab.size || sha256(directCab) !== redist.outerCab.sha256) {
    throw new Error('Microsoft redist cabinet differs');
  }
  const scratch = fs.mkdtempSync(path.join(path.dirname(output), '.gstreamer-crt-'));
  const outer = path.join(scratch, 'redist.cab');
  fs.writeFileSync(outer, directCab, {flag: 'wx'});
  function expand(cabinet, member) {
    const result = spawnSync('expand.exe', ['-F:' + canonical(member), cabinet, scratch], {
      windowsHide: true, encoding: 'utf8', timeout: 60000
    });
    if (result.error || result.status !== 0) throw new Error('Could not extract Microsoft cabinet member ' + member);
    return path.join(scratch, member);
  }
  const minimum = expand(outer, redist.minimumCab.member);
  checkedBytes(minimum, redist.minimumCab);
  const files = runtime.files.filter(entry => entry.source === 'vc').map(entry => {
    const name = canonical(path.posix.basename(entry.path));
    const expanded = expand(minimum, name + '_amd64');
    const raw = checkedBytes(expanded, entry);
    vendorBytes(raw, entry);
    return {expanded, name, raw};
  });
  fs.mkdirSync(output);
  for (const {expanded, name, raw} of files) {
    fs.writeFileSync(path.join(output, name), raw, {flag: 'wx'});
    fs.unlinkSync(expanded);
    process.stdout.write(name + ' ' + sha256(raw) + '\n');
  }
  fs.unlinkSync(minimum);
  fs.unlinkSync(outer);
  fs.rmdirSync(scratch);
}

async function prepare(runtime, source, flags) {
  const sdk = inspectLocal(flags.get('--sdk-root'), true).absolute;
  const sourceDir = inspectLocal(flags.get('--source-dir'), true).absolute;
  const vc = inspectLocal(flags.get('--vc-root'), true).absolute;
  const wasapi = flags.get('--wasapi2');
  const output = flags.get('--output');
  const archive = flags.get('--archive-output');
  inspectLocal(path.dirname(output), true);
  inspectLocal(path.dirname(archive), true);
  if (path.basename(archive) !== source.archiveName || fs.existsSync(archive) || fs.existsSync(output)) {
    throw new Error('Expected a new runtime directory and a new archive named ' + source.archiveName);
  }

  const files = uniqueFiles(runtime.files);
  const availableDlls = new Set(files.filter(entry => /^bin\/[^/]+\.dll$/i.test(entry.path))
    .map(entry => path.posix.basename(entry.path).toLowerCase()));
  const patched = checkedBytes(wasapi);
  const pluginPath = runtime.patchedPlugin.path;
  const receipt = JSON.parse(checkedBytes(path.join(path.dirname(wasapi), source.wasapiCompilation.receipt)).toString('utf8'));
  if (receipt.schemaVersion !== 1 || receipt.batchSha256 !== source.wasapiCompilation.batch.sha256 ||
      receipt.patchedPlugin?.size !== patched.length || receipt.patchedPlugin?.sha256 !== sha256(patched) ||
      JSON.stringify(receipt.modifiedSources) !==
        JSON.stringify(source.generatedWasapi2.filter(entry => entry.modificationNotice))) {
    throw new Error('Missing or changed WASAPI2 notice rebuild receipt');
  }
  const privatePlugin = ensureImports(patched, pluginPath, runtime, availableDlls);
  if (privatePlugin.signed ||
      !privatePlugin.exports.has('gst_plugin_wasapi2_get_desc') ||
      !privatePlugin.exports.has('gst_plugin_wasapi2_register') ||
      !patched.includes(Buffer.from('still-submission-version\0')) ||
      !patched.includes(Buffer.from('still-source-valid-bits\0'))) {
    throw new Error('Expected the rebuilt STILL WASAPI2 plugin with its private property ABI');
  }
  if (privatePlugin.codeView.some(record => /^(?:[a-z]:|[\\/])/i.test(record.value))) {
    throw new Error('The rebuilt WASAPI2 plugin contains an absolute CodeView path');
  }

  const sources = source.upstream.map(entry => ({
    path: 'upstream/' + canonical(entry.file),
    bytes: () => checkedBytes(path.join(sourceDir, entry.file), entry)
  }));
  for (const entry of source.stillInputs) {
    const relative = canonical(entry.path);
    sources.push({path: 'still/' + relative, bytes: () => {
      return checkedBytes(path.join(root, relative), entry);
    }});
  }
  for (const entry of source.generatedWasapi2) {
    const relative = canonical(entry.path);
    sources.push({path: 'still/generated/' + relative, bytes: () =>
      checkedBytes(path.join(path.dirname(wasapi), relative), entry)});
  }
  const batch = source.wasapiCompilation.batch;
  sources.push({path: 'still/generated/' + canonical(batch.path), bytes: () =>
    checkedBytes(path.join(path.dirname(wasapi), batch.path), batch)});
  for (const entry of files.filter(item => item.path.startsWith('share/licenses/'))) {
    sources.push({path: entry.path.slice('share/'.length), bytes: () => checkedBytes(path.join(sdk, entry.path), entry)});
  }
  const extraNotices = source.derivedNotices.map(entry => ({
    path: 'licenses/' + canonical(entry.path), bytes: () => readNotice(source, sourceDir, entry)
  }));
  sources.push(...extraNotices, {path: 'SOURCE-INDEX.json', bytes: () => pretty(source)});
  const prepared = [];
  for (const entry of files) {
    const relative = canonical(entry.path);
    const origin = entry.source === 'vc' ? path.join(vc, path.posix.basename(relative)) :
      path.join(sdk, relative);
    const original = checkedBytes(origin, {size: entry.size, sha256: entry.inputSha256});
    const bytes = vendorBytes(original, entry);
    if (sha256(bytes) !== entry.sha256) throw new Error('Prepared byte hash mismatch: ' + relative);
    if (entry.pe) ensureImports(bytes, relative, runtime, availableDlls);
    prepared.push({relative, bytes});
  }
  const asset = await writeSourceArchive(sources, archive);

  fs.mkdirSync(output);
  for (const {relative, bytes} of prepared) {
    const destination = path.join(output, relative);
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    fs.writeFileSync(destination, bytes, {flag: 'wx'});
  }
  for (const entry of extraNotices) {
    const destination = path.join(output, 'share', entry.path);
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    fs.writeFileSync(destination, entry.bytes(), {flag: 'wx'});
  }

  const plugin = path.join(output, canonical(pluginPath));
  fs.mkdirSync(path.dirname(plugin), {recursive: true});
  fs.writeFileSync(plugin, patched, {flag: 'wx'});
  const release = {
    ...asset,
    url: source.releaseUrl + '/' + asset.name
  };
  const generated = path.join(output, 'share/sources');
  fs.mkdirSync(generated, {recursive: true});
  fs.writeFileSync(path.join(generated, 'gstreamer-source.json'), pretty({...source, release}), {flag: 'wx'});
  process.stdout.write(JSON.stringify({
    runtimeFiles: files.length + extraNotices.length + 2, patchedPlugin: {path: pluginPath, size: patched.length, sha256: sha256(patched)},
    sourceArchive: release
  }) + '\n');
}

async function main(args) {
  const source = require('../installer/gstreamer-source.json');
  if (args[0] === '--fetch') {
    const flags = getFlags(args, ['--fetch']);
    fetchSources(source, flags.get('--fetch'));
    return;
  }
  const runtime = require('../installer/gstreamer-runtime.json');
  if (args[0] === '--extract-crt') {
    extractCrt(runtime, getFlags(args.slice(1), ['--redist-exe', '--output']));
    return;
  }
  if (args[0] === '--complete-wasapi-build') {
    completeWasapiBuild(source, getFlags(args.slice(1), ['--build-dir', '--sdk-root', '--vc-vars']));
    return;
  }
  await prepare(runtime, source, getFlags(args,
    ['--sdk-root', '--wasapi2', '--source-dir', '--output', '--archive-output', '--vc-root']));
}

module.exports = {pe, vendorBytes, sourceWithNotice};

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
}
