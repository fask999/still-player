'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {validatePeqPreset} = require('./peq-presets');
const {summarizePeqCompatibility} = require('./peq-math');

const MAX_IMPORT_BYTES = 64 * 1024;
const MAX_IMPORT_LINES = 256;
const MAX_LINE_BYTES = 512;
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const FILTER_LINE = /^Filter\s+(\d+)\s*:\s*(ON|OFF)\s+(PK|LS|LSC|HS|HSC)\s+Fc\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*Hz\s+Gain\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*dB\s+Q\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*$/i;
const OFF_NONE_LINE = /^Filter\s+(\d+)\s*:\s*OFF\s+None\s*$/i;
const SLOPE_SHELF_LINE = /^Filter\s+\d+\s*:\s*(?:ON|OFF)\s+(?:LS|LSC|HS|HSC)\b/i;
const PREAMP_LINE = /^Preamp\s*:\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*dB\s*$/i;
const REJECT_LINE = /^(Include|Device|Channel|Convolution|GraphicEQ)\s*:/i;
const URL_OR_PATH = /(?:https?:\/\/|file:\/\/|[a-zA-Z]:[\\/]|\\\\|\/(?:usr|home|tmp|var|opt)\/)/i;

function importError(code, message) {
  return Object.assign(new Error(message), {code});
}

function finiteNumber(text) {
  if (typeof text !== 'string' || /nan|inf/i.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function parseAutoEqText(text, options = {}) {
  if (typeof text !== 'string') throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本无效。');
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_IMPORT_BYTES) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本超过 64 KiB 上限。');
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.length > MAX_IMPORT_LINES) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本超过 256 行上限。');
  const outputRate = Number.isFinite(options.outputRate) ? options.outputRate : null;
  const fcMax = outputRate ? Math.min(20000, 0.45 * outputRate) : 20000;
  let preampDb = 0;
  let sawPreamp = false;
  const seen = new Set();
  const bands = [];
  let ignoredOffCount = 0;
  for (const raw of lines) {
    if (Buffer.byteLength(raw) > MAX_LINE_BYTES) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 单行超过 512 字节上限。');
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#') || line.startsWith(';')) continue;
    if (REJECT_LINE.test(line) || URL_OR_PATH.test(line) || /[<>]/.test(line))
      throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本包含不受支持的指令或外部引用。');
    const offNone = OFF_NONE_LINE.exec(line);
    if (offNone) {
      const idx = Number(offNone[1]);
      if (!Number.isInteger(idx) || idx < 1) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 滤波序号无效。');
      if (seen.has(idx)) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本包含重复的滤波序号。');
      seen.add(idx);
      ignoredOffCount++;
      continue;
    }
    const preamp = PREAMP_LINE.exec(line);
    if (preamp) {
      if (sawPreamp) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本包含重复的 Preamp。');
      const value = finiteNumber(preamp[1]);
      if (value == null || value < -24 || value > 0) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 前级无效或越界。');
      preampDb = value;
      sawPreamp = true;
      continue;
    }
    const filter = FILTER_LINE.exec(line);
    if (!filter) {
      if (SLOPE_SHELF_LINE.test(line)) {
        throw importError('ERR_PEQ_IMPORT', '搁架滤波（LS/LSC/HS/HSC）必须使用显式 Q 值语法（不支持斜率 S 或 dB/oct 写法）。');
      }
      throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本包含无法识别的行。');
    }
    const index = Number(filter[1]);
    if (!Number.isInteger(index) || index < 1) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 滤波序号无效。');
    if (seen.has(index)) throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本包含重复的滤波序号。');
    seen.add(index);
    const enabled = filter[2].toUpperCase() === 'ON';
    const type = filter[3].toUpperCase().replace(/C$/, '');
    const fc = finiteNumber(filter[4]);
    const gainDb = finiteNumber(filter[5]);
    const q = finiteNumber(filter[6]);
    if (fc == null || gainDb == null || q == null)
      throw importError('ERR_PEQ_IMPORT', 'AutoEQ 滤波参数不是有限数值。');
    if (fc < 20 || fc > fcMax || gainDb < -12 || gainDb > 12 || q < 0.25 || q > 10)
      throw importError('ERR_PEQ_IMPORT', 'AutoEQ 滤波参数越界。');
    if (!enabled) {ignoredOffCount++; continue;}
    bands.push({type, fc, gainDb, q});
  }
  if (bands.length < 1 || bands.length > 10)
    throw importError('ERR_PEQ_IMPORT', 'AutoEQ 必须包含 1 到 10 个启用的滤波段。');
  const preset = validatePeqPreset({name: options.name || 'Imported PEQ', preampDb, bands});
  return {preampDb: preset.preampDb, bands: preset.bands, ignoredOffCount, lineCount: lines.length, byteSize: bytes};
}

async function readPlainUtf8(filePath) {
  const absolute = path.resolve(filePath);
  const stat = await fs.lstat(absolute);
  if (stat.isSymbolicLink() || !stat.isFile())
    throw importError('ERR_PEQ_IMPORT', '只能导入普通 UTF-8 文本文件。');
  if (stat.size > MAX_IMPORT_BYTES)
    throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文本超过 64 KiB 上限。');
  const real = await fs.realpath(absolute);
  if (path.resolve(real) !== absolute)
    throw importError('ERR_PEQ_IMPORT', '只能导入普通 UTF-8 文本文件。');
  const handle = await fs.open(absolute, 'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > MAX_IMPORT_BYTES)
      throw importError('ERR_PEQ_IMPORT', '只能导入普通 UTF-8 文本文件。');
    const bytes = Buffer.alloc(opened.size);
    const {bytesRead} = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== opened.size) throw importError('ERR_PEQ_IMPORT', '读取 AutoEQ 文本失败。');
    const text = bytes.toString('utf8');
    if (Buffer.from(text, 'utf8').compare(bytes) !== 0)
      throw importError('ERR_PEQ_IMPORT', 'AutoEQ 文件必须是普通 UTF-8 文本。');
    return {text, byteSize: bytes.length, name: path.basename(absolute, path.extname(absolute)).trim().slice(0, 64).trim() || 'Imported PEQ'};
  } finally {
    await handle.close();
  }
}

function createPeqImport({dialog, window, peqPresets, now = Date.now} = {}) {
  const tokens = new Map();

  function sweep() {
    const stamp = now();
    for (const [token, row] of tokens) if (row.expiresAt <= stamp) tokens.delete(token);
  }

  return {
    parseAutoEqText,
    async preview() {
      if (!dialog || typeof dialog.showOpenDialog !== 'function')
        throw importError('ERR_PEQ_IMPORT', '当前模式无法打开文件对话框。');
      const result = await dialog.showOpenDialog(typeof window === 'function' ? window() : window, {
        title: '导入 AutoEQ 文本', properties: ['openFile'],
        filters: [{name: 'AutoEQ', extensions: ['txt']}]
      });
      if (result.canceled || !result.filePaths?.length) return {canceled: true};
      const file = await readPlainUtf8(result.filePaths[0]);
      const parsed = parseAutoEqText(file.text, {name: file.name});
      sweep();
      const previewToken = randomUUID();
      tokens.set(previewToken, {parsed, name: file.name, expiresAt: now() + PREVIEW_TTL_MS});
      return {
        canceled: false, previewToken, name: file.name, preampDb: parsed.preampDb, bands: parsed.bands,
        ignoredOffCount: parsed.ignoredOffCount, lineCount: parsed.lineCount, byteSize: file.byteSize,
        compatibility: summarizePeqCompatibility(parsed.bands, parsed.preampDb)
      };
    },
    async confirm(previewToken, nameOverride) {
      sweep();
      if (typeof previewToken !== 'string' || !previewToken) throw importError('ERR_PEQ_EXPIRED', '导入预览已失效，请重新选择文件。');
      const row = tokens.get(previewToken);
      if (!row || row.expiresAt <= now()) {
        tokens.delete(previewToken);
        throw importError('ERR_PEQ_EXPIRED', '导入预览已失效，请重新选择文件。');
      }
      const finalName = typeof nameOverride === 'string' && nameOverride.trim() ? nameOverride.trim() : row.name;
      // Only consume previewToken AFTER savePreset succeeds so validation errors allow retry.
      const preset = await peqPresets.savePreset({name: finalName, preampDb: row.parsed.preampDb, bands: row.parsed.bands});
      tokens.delete(previewToken);
      return {saved: true, preset, list: peqPresets.list()};
    }
  };
}

module.exports = {parseAutoEqText, createPeqImport};
