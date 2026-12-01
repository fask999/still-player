'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function exists(file) {
  try {return fs.statSync(file).isFile();}
  catch {return false;}
}

function appDataDirectory({publicDataDir, runtimeRoot, env = process.env, platform = process.platform, home = os.homedir()} = {}) {
  if (publicDataDir) return publicDataDir;
  if (env.STILL_DATA_DIR) return path.resolve(env.STILL_DATA_DIR);
  if (platform === 'linux') {
    const dataHome = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
    return path.join(dataHome, 'STILL');
  }
  return path.join(runtimeRoot, 'data');
}

function gstreamerRuntime({appRoot, dataDir, platform = process.platform, arch = process.arch, env = process.env} = {}) {
  const nativeRoot = path.join(appRoot, 'native', 'gstreamer');
  const target = `${platform}-${arch}`, bundledRoot = path.join(appRoot, '..', 'gstreamer', target);
  const runtimeEnvironment = {
    GST_REGISTRY: path.join(dataDir, `gstreamer-${target}-registry.bin`),
    GST_PLUGIN_PATH: '', GST_PLUGIN_PATH_1_0: '', GST_PLUGIN_FEATURE_RANK: undefined, GST_DEBUG_FILE: undefined,
    GST_REGISTRY_UPDATE: undefined, GST_PLUGIN_LOADING_WHITELIST: undefined
  };
  if (platform === 'win32') {
    const runtimeRoot = env.STILL_GSTREAMER_ROOT ? path.resolve(env.STILL_GSTREAMER_ROOT) : bundledRoot;
    const bin = path.join(runtimeRoot, 'bin');
    const executable = path.join(nativeRoot, 'bin', target, 'still-gstreamer.exe');
    const scanner = path.join(runtimeRoot, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner.exe');
    const pluginDir = path.join(runtimeRoot, 'lib', 'gstreamer-1.0');
    const [pathKey, systemPath] = Object.entries(env).find(([key]) => key.toLowerCase() === 'path') || ['Path', ''];
    Object.assign(runtimeEnvironment, {[pathKey]: [bin, systemPath].filter(Boolean).join(';'),
      GST_PLUGIN_SYSTEM_PATH: pluginDir, GST_PLUGIN_SYSTEM_PATH_1_0: pluginDir,
      GST_PLUGIN_SCANNER: scanner, GST_PLUGIN_SCANNER_1_0: scanner});
    return {executable, runtimeRoot, runtimeEnvironment};
  }
  const executable = path.join(nativeRoot, 'bin', target, 'still-gstreamer');
  const multiarch = {x64: 'x86_64-linux-gnu', arm64: 'aarch64-linux-gnu'}[arch];
  if (platform === 'linux' && multiarch) {
    const pluginDir = path.join('/usr/lib', multiarch, 'gstreamer-1.0');
    const scanner = path.join(pluginDir, 'gst-plugin-scanner');
    Object.assign(runtimeEnvironment, {GST_PLUGIN_SYSTEM_PATH: pluginDir, GST_PLUGIN_SYSTEM_PATH_1_0: pluginDir,
      GST_PLUGIN_SCANNER: exists(scanner) ? scanner : undefined, GST_PLUGIN_SCANNER_1_0: exists(scanner) ? scanner : undefined});
  }
  return {executable, runtimeRoot: null, runtimeEnvironment};
}

module.exports = {appDataDirectory, gstreamerRuntime};
