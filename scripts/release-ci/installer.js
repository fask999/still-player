'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {root, sha256, list, validateName, verifyFile, record} = require('./files');
const toolchain = require('../../installer/nsis-toolchain.json');

// Preserve the audited NSIS per-file create, conflict and uninstall checks.
const nsisString = value => value.replaceAll('$', () => '$$').replaceAll('"', '$\\"').replaceAll('\r', '').replaceAll('\n', '');
function generatePayloadIncludes(packageDirectory, files) {
  const names = [...files].sort();
  if (!names.length || new Set(names.map(name => name.toLowerCase())).size !== names.length) throw new Error('Invalid installer file list');
  names.forEach(validateName);
  const directories = new Set();
  for (const name of names) {
    for (let directory = path.posix.dirname(name); directory !== '.'; directory = path.posix.dirname(directory)) directories.add(directory);
  }
  const asWindows = value => nsisString(value.replaceAll('/', '\\'));
  const payload = ['; -*- coding: utf-8 -*-', '; Generated exact public payload. CopyFileW atomically refuses an existing destination.'];
  let previousDirectory;
  for (const [index, name] of names.entries()) {
    const directory = path.posix.dirname(name), targetDirectory = directory === '.' ? '$INSTDIR' : `$INSTDIR\\${asWindows(directory)}`;
    if (directory !== previousDirectory) {
      payload.push(`Push "${targetDirectory}"`, 'Call CheckNoReparse', 'ClearErrors', `CreateDirectory "${targetDirectory}"`, '${If} ${Errors}',
        '!insertmacro STILL_FATAL "" 24 "The installation directory could not be created. No existing application data was changed."', '${EndIf}');
      previousDirectory = directory;
    }
    const temporary = `$PLUGINSDIR\\STILL-payload\\payload-${String(index).padStart(4, '0')}.bin`, destination = `$INSTDIR\\${asWindows(name)}`;
    for (const leaf of [temporary, destination]) payload.push(`Push "${leaf}"`, 'Call CheckNoReparse',
      `System::Call 'kernel32::GetFileAttributesW(w "${leaf}") i.r0'`, '${If} $0 != -1',
      '!insertmacro STILL_FATAL "" 23 "A setup destination already exists. It will not be overwritten. Close setup and preserve the conflicting file."', '${EndIf}');
    payload.push('ClearErrors', `File /oname=payload-${String(index).padStart(4, '0')}.bin "${nsisString(path.join(packageDirectory, name))}"`, '${If} ${Errors}',
      '!insertmacro STILL_FATAL "" 24 "A packaged file could not be extracted. Setup did not overwrite an existing destination."', '${EndIf}',
      `Push "${temporary}"`, 'Call CheckNoReparse', `Push "${destination}"`, 'Call CheckNoReparse',
      `System::Call 'kernel32::CopyFileW(w "${temporary}", w "${destination}", i 1) i.r0'`, '${If} $0 == 0',
      '!insertmacro STILL_FATAL "" 24 "A setup file could not be created, or a destination appeared while setup was running. Existing files will not be overwritten."', '${EndIf}');
  }
  const preflight = ['; -*- coding: utf-8 -*-', '; Complete preflight before the program fence, log preservation, or any deletion.'];
  const uninstall = ['; -*- coding: utf-8 -*-', '; Generated exact installed-file removal. User data is outside $INSTDIR.'];
  // Preflight the complete list before removal; unknown entries are untouched.
  for (const name of ['Uninstall.exe', 'INSTALL-RECEIPT.ini', ...names]) preflight.push(`Push "$INSTDIR\\${asWindows(name)}"`, 'Call un.CheckNoReparse');
  for (const name of ['INSTALL-RECEIPT.ini', ...names]) preflight.push(`Push "$INSTDIR\\${asWindows(name)}"`, 'Call un.CheckFileAvailable');
  for (const name of names) uninstall.push('ClearErrors', `Delete "$INSTDIR\\${asWindows(name)}"`, '${If} ${Errors}',
    'Call un.ReleasePublicProgramFence', 'MessageBox MB_OK|MB_ICONSTOP "Close STILL before uninstalling. Some application files could not be removed; your data is retained."', 'Abort', '${EndIf}');
  const deepestFirst = [...directories].sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a, 'en'));
  const removeDirectories = deepestFirst.map(directory => `RMDir "$INSTDIR\\${asWindows(directory)}"`);
  const publicExecutables = names.filter(name => /\.exe$/i.test(name) && path.posix.basename(name).toLowerCase() !== 'uninstall.exe');
  const executableMacro = ['; -*- coding: utf-8 -*-', '!macro STILL_PUBLIC_EXECUTABLES ACTION',
    ...publicExecutables.map(name => '!insertmacro ${ACTION} "$INSTDIR\\' + asWindows(name) + '"'),
    '!macroend'];
  return {payload: `${payload.join('\r\n')}\r\n`, preflight: `${preflight.join('\r\n')}\r\n`, uninstall: `${uninstall.join('\r\n')}\r\n`,
    removeDirectories: `${removeDirectories.join('\r\n')}\r\n`, executableMacro: `${executableMacro.join('\r\n')}\r\n`, publicExecutables, files: names, directories: deepestFirst};
}

function checkTools(dir) {
  assert.deepEqual(list(dir), toolchain.files.map(f => f.path).sort(), 'NSIS file set differs');
  for (const row of toolchain.files) verifyFile(path.join(dir, row.path), row);
}

function compile({stage, pkg, output, version, nsis}) {
  const work = path.join(stage, 'installer');
  fs.mkdirSync(work);
  checkTools(nsis);
  assert(!fs.existsSync(output), 'Refusing to replace an installer');
  const includes = generatePayloadIncludes(pkg, list(pkg));
  const install = file => path.join(root, 'installer', file);
  const inputs = ['still.nsi', 'preserve-runtime-log.nsh', 'install-directory.nsh', 'nonui-install.nsh'];
  const buildId = sha256([record(path.join(pkg, 'BUILD-INFO.json')).sha256,
    ...inputs.map(file => record(install(file)).sha256), record(install('nsis-toolchain.json')).sha256].join('\n'));
  const defines = {
    VERSION: version, INSTALL_BUILD_ID: buildId, OUTPUT: output,
    NONUI_HELPER_INCLUDE: install('nonui-install.nsh'), LOG_HELPER_INCLUDE: install('preserve-runtime-log.nsh'),
    DIRECTORY_HELPER_INCLUDE: install('install-directory.nsh')
  };
  for (const [name, key] of Object.entries({
    payload: 'payload', preflight: 'preflight', uninstall: 'uninstall',
    'remove-directories': 'removeDirectories', executables: 'executableMacro'
  })) {
    const file = path.join(work, name + '.nsh');
    fs.writeFileSync(file, includes[key], {flag: 'wx'});
    defines[name.toUpperCase().replace('-', '_') + '_INCLUDE'] = file;
  }
  const script = path.join(work, 'compile.nsi');
  fs.writeFileSync(script, ['!define STILL_BUNDLED_GSTREAMER',
    ...Object.entries(defines).map(([k, v]) => '!define STILL_' + k + ' "' + nsisString(v) + '"'),
    '!include "' + nsisString(install('still.nsi')) + '"', ''].join('\r\n'), {flag: 'wx'});
  execFileSync(path.join(nsis, 'makensis.exe'), ['/NOCONFIG', '/INPUTCHARSET', 'UTF8', '/V3', script],
    {cwd: work, windowsHide: true, stdio: 'inherit', timeout: 600000, env: {...process.env, NSISDIR: nsis}});
  checkTools(nsis);
  assert(record(output).bytes > 1024, 'Empty installer');
  return buildId;
}

module.exports = {compile, generatePayloadIncludes};
