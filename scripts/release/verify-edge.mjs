#!/usr/bin/env node
/**
 * @file scripts/release/verify-edge.mjs
 * 校验独立 Edge MV3 发布目录与 ZIP 的清单、后台目标、界面资源及逐文件字节一致性。
 * 拒绝包内嵌套的 GZIP/ZIP 文件，复用已有本地化与 frame 样式契约；不修改产物、不签名、不提交商店。
 */
import assert from 'node:assert/strict';
import {lstat, readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {crc32 as nativeCrc32, inflateRawSync} from 'node:zlib';
import JSZip from 'jszip';
import {
  verifyDedicatedWorkersIsolation,
  verifyFrameUiStyles,
  verifyLocalizedExtensionMetadata,
  verifyServiceWorkerNoDynamicImport,
  verifySharedContentScriptChunks,
} from '../testing/verify-extension-manifests.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const marker = '__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:edge:mv3__';
const compressedSignatures = [
  {format: 'GZIP', bytes: Buffer.from([0x1f, 0x8b, 0x08])},
  ...[[0x03, 0x04], [0x05, 0x06], [0x07, 0x08]].map(suffix => ({
    format: 'ZIP', bytes: Buffer.from([0x50, 0x4b, ...suffix]),
  })),
];

function validRelativePath(value, directory = false) {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('\0') || path.posix.isAbsolute(value)) return false;
  const normalized = directory && value.endsWith('/') ? value.slice(0, -1) : value;
  return normalized.length > 0 && normalized.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes(':'));
}

async function listBuildFiles(directory, current = directory) {
  assert((await lstat(current)).isDirectory(), 'Edge 产物目录必须是普通目录，不能为符号链接');
  const files = [];
  for (const entry of await readdir(current, {withFileTypes: true})) {
    const absolute = path.join(current, entry.name);
    const relative = path.relative(directory, absolute).split(path.sep).join('/');
    assert(validRelativePath(relative), `Edge 产物路径无效：${relative}`);
    if (entry.isDirectory()) files.push(...await listBuildFiles(directory, absolute));
    else {
      assert(entry.isFile(), `Edge 产物不能包含符号链接或特殊文件：${relative}`);
      files.push(relative);
    }
  }
  return files.sort();
}

export function verifyEdgeManifest(manifest, expectedVersion) {
  assert(manifest.manifest_version === 3, 'Edge 发布产物必须是 Manifest V3');
  assert(manifest.minimum_chrome_version === '137', 'Edge MV3 必须声明 minimum_chrome_version 为 137 以匹配 ONNX JSPI 变体');
  assert(manifest.version === expectedVersion, 'Edge 清单版本必须与根 package.json 一致');
  assert(!Object.hasOwn(manifest, 'oauth2') && !Object.hasOwn(manifest, 'key'), 'Edge 清单不得包含 Chrome OAuth 或固定 key');
  assert(Array.isArray(manifest.permissions)
    && manifest.permissions.filter(permission => permission === 'identity').length === 1
    && manifest.permissions.filter(permission => permission === 'offscreen').length === 1,
  'Edge 必须仅声明一次 offscreen 与 identity 权限');
  assert(!manifest.browser_specific_settings?.gecko && !manifest.browser_specific_settings?.safari,
    'Edge 清单不得包含 Firefox 或 Safari 身份字段');
  assert(validRelativePath(manifest.background?.service_worker), 'Edge MV3 必须声明包内后台 service_worker');
  if (manifest.web_accessible_resources !== undefined) {
    assert(Array.isArray(manifest.web_accessible_resources), 'Edge MV3 web_accessible_resources 必须为数组');
    const chunkRules = manifest.web_accessible_resources.filter(rule => typeof rule === 'object' && rule !== null
      && Array.isArray(rule.resources) && rule.resources.includes('content-scripts/chunks/*.js'));
    assert(chunkRules.length >= 1 && chunkRules.every(rule => rule.use_dynamic_url !== true),
      'Edge MV3 必须在 web_accessible_resources 中稳定公开 content-scripts/chunks/*.js 且不得设 use_dynamic_url: true');
  }
  return manifest;
}

export function verifyEdgeBackground(source, {module = false} = {}) {
  assert(source.includes(marker), 'Edge 后台缺少 edge/MV3 runtime capability 构建标记');
  assert(!/__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:(?!edge:mv3__)/u.test(source), 'Edge 后台混入其他浏览器的构建标记');
  const hasForbiddenImportMeta = module ? /\bimport\.meta\.env\b/u.test(source) : source.includes('import.meta');
  assert(!hasForbiddenImportMeta && !/\bprocess\.env\.(?:VUE_APP_VERSION|NODE_ENV|WXT_[A-Z_]+)/u.test(source),
    module ? 'Edge ESM 后台残留未替换的构建环境变量' : 'Edge classic 后台残留未替换的构建环境变量');
}

function makeZipUnsupportedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function inspectEdgeExtra(extra) {
  for (let offset = 0; offset < extra.length;) {
    assert(offset + 4 <= extra.length, 'Edge ZIP 附加字段不完整');
    const tag = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    assert(offset + 4 + size <= extra.length, 'Edge ZIP 附加字段长度无效');
    if (tag === 1) throw makeZipUnsupportedError('Edge ZIP 使用了 ZIP64', 'ZIP64');
    offset += 4 + size;
  }
}

function parseStandardEdgeZip(bytes) {
  let endOffset = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) {
      endOffset = offset;
      break;
    }
  }
  assert(endOffset >= 0, 'Edge ZIP 缺少完整的 EOCD');
  const count = bytes.readUInt16LE(endOffset + 10);
  const centralSize = bytes.readUInt32LE(endOffset + 12);
  const centralOffset = bytes.readUInt32LE(endOffset + 16);
  assert(bytes.readUInt16LE(endOffset + 4) === 0 && bytes.readUInt16LE(endOffset + 6) === 0 &&
    bytes.readUInt16LE(endOffset + 8) === count, 'Edge ZIP 不支持多盘归档');
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw makeZipUnsupportedError('Edge ZIP 使用了 ZIP64', 'ZIP64');
  }
  assert(centralOffset + centralSize === endOffset, 'Edge ZIP 目录位置或长度无效');
  const entries = [];
  const names = new Set();
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    assert(cursor + 46 <= endOffset, 'Edge ZIP 目录记录不完整');
    assert(bytes.readUInt32LE(cursor) === 0x02014b50, 'Edge ZIP 目录签名无效');
    const versionMadeBy = bytes.readUInt16LE(cursor + 4);
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const crc32 = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const originalSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const externalAttributes = bytes.readUInt32LE(cursor + 38);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const length = 46 + nameLength + extraLength + commentLength;
    assert(cursor + length <= endOffset, 'Edge ZIP 目录可变字段不完整');
    assert((flags & 0x41) === 0, 'Edge ZIP 不支持加密条目');
    if ((flags & 8) !== 0) throw makeZipUnsupportedError('Edge ZIP 使用了数据描述符', 'DATA_DESCRIPTOR');
    assert(bytes.readUInt16LE(cursor + 34) === 0, 'Edge ZIP 不支持多盘条目');
    if (compressedSize === 0xffffffff || originalSize === 0xffffffff || localOffset === 0xffffffff) {
      throw makeZipUnsupportedError('Edge ZIP 使用了 ZIP64', 'ZIP64');
    }
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = nameBytes.toString('utf8');
    assert(Buffer.from(name, 'utf8').equals(nameBytes) && !names.has(name), 'Edge ZIP 文件名编码无效或重复');
    names.add(name);
    inspectEdgeExtra(bytes.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength));
    assert(localOffset + 30 <= centralOffset, 'Edge ZIP 本地记录位置无效');
    assert(bytes.readUInt32LE(localOffset) === 0x04034b50, 'Edge ZIP 本地记录签名无效');
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    assert(dataOffset + compressedSize <= centralOffset, 'Edge ZIP 本地数据越过目录');
    assert(bytes.readUInt16LE(localOffset + 6) === flags &&
      bytes.readUInt16LE(localOffset + 8) === method &&
      bytes.readUInt32LE(localOffset + 14) === crc32 &&
      bytes.readUInt32LE(localOffset + 18) === compressedSize &&
      bytes.readUInt32LE(localOffset + 22) === originalSize,
    'Edge ZIP 本地记录与目录不一致');
    assert(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes), 'Edge ZIP 本地文件名不一致');
    inspectEdgeExtra(bytes.subarray(localOffset + 30 + localNameLength, dataOffset));
    const unixPermissions = (versionMadeBy >> 8) === 3 ? (externalAttributes >>> 16) : 0;
    entries.push({name, dir: name.endsWith('/'), unixPermissions, method, crc32, dataOffset, compressedSize, originalSize});
    cursor += length;
  }
  assert(cursor === endOffset, 'Edge ZIP 目录条目数量不一致');
  return entries;
}

function readStandardEdgeZipEntry(bytes, entry) {
  const payload = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  let data;
  if (entry.method === 0) {
    assert(entry.compressedSize === entry.originalSize, `Edge ZIP STORE 条目长度不一致：${entry.name}`);
    data = payload;
  } else if (entry.method === 8) {
    data = inflateRawSync(payload, {maxOutputLength: entry.originalSize + 1});
    assert(data.length === entry.originalSize, `Edge ZIP 解压长度不一致：${entry.name}`);
  } else {
    throw new Error(`Edge ZIP 不支持的压缩方法 ${entry.method}：${entry.name}`);
  }
  assert((nativeCrc32(data) >>> 0) === entry.crc32, `Edge ZIP CRC32 校验失败：${entry.name}`);
  return data;
}

export async function verifyEdgeArchive(zipBytes, directory, expectedManifest) {
  const files = await listBuildFiles(directory);
  const buffer = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes);
  let standardEntries;
  try {
    standardEntries = parseStandardEdgeZip(buffer);
  } catch (error) {
    if (error?.code !== 'DATA_DESCRIPTOR' && error?.code !== 'ZIP64') throw error;
    standardEntries = undefined;
  }

  let readArchivedEntry;
  if (standardEntries) {
    const entryByName = new Map();
    for (const entry of standardEntries) {
      assert(validRelativePath(entry.name, entry.dir), 'Edge ZIP 不得包含越界或非规范路径');
      const type = Number(entry.unixPermissions ?? 0) & 0o170000;
      assert(type === 0 || type === (entry.dir ? 0o040000 : 0o100000), 'Edge ZIP 不得包含符号链接或特殊文件');
      if (!entry.dir) entryByName.set(entry.name, entry);
    }
    const names = [...entryByName.keys()].sort();
    assert.deepEqual(names, files, 'Edge ZIP 的文件条目必须与构建目录一致');
    const manifestEntry = entryByName.get('manifest.json');
    assert(manifestEntry, 'Edge ZIP 缺少 manifest.json');
    assert.deepEqual(JSON.parse(readStandardEdgeZipEntry(buffer, manifestEntry).toString('utf8')), expectedManifest, 'Edge ZIP 清单与已校验清单不一致');
    readArchivedEntry = async (name) => readStandardEdgeZipEntry(buffer, entryByName.get(name));
  } else {
    const archive = await JSZip.loadAsync(buffer, {checkCRC32: true});
    const entries = Object.values(archive.files);
    for (const entry of entries) {
      assert(validRelativePath(entry.name, entry.dir) && (!entry.unsafeOriginalName || entry.unsafeOriginalName === entry.name),
        'Edge ZIP 不得包含越界或非规范路径');
      const type = Number(entry.unixPermissions ?? 0) & 0o170000;
      assert(type === 0 || type === (entry.dir ? 0o040000 : 0o100000), 'Edge ZIP 不得包含符号链接或特殊文件');
    }
    const names = entries.filter(entry => !entry.dir).map(entry => entry.name).sort();
    assert.deepEqual(names, files, 'Edge ZIP 的文件条目必须与构建目录一致');
    const manifestEntry = archive.file('manifest.json');
    assert(manifestEntry, 'Edge ZIP 缺少 manifest.json');
    assert.deepEqual(JSON.parse(await manifestEntry.async('string')), expectedManifest, 'Edge ZIP 清单与已校验清单不一致');
    readArchivedEntry = (name) => archive.file(name).async('nodebuffer');
  }

  for (const name of files) {
    const archived = await readArchivedEntry(name);
    // 按文件内容识别，改扩展名不能让嵌套压缩包通过；外层安装 ZIP 的 DEFLATE 不受影响。
    const compressed = compressedSignatures.find(signature => archived.subarray(0, signature.bytes.length).equals(signature.bytes));
    assert(!compressed, `Edge 安装包不得包含嵌套压缩文件：${name} (${compressed?.format})`);
    const local = await readFile(path.join(directory, name));
    assert(archived.equals(local), `Edge ZIP 文件内容与构建目录不一致：${name}`);
  }
  return {files: files.length};
}

async function readEdgeBackgroundBundle(directory, manifest) {
  const entry = manifest.background?.service_worker;
  assert(typeof entry === 'string' && entry.length > 0, 'Edge MV3 缺少后台 service_worker');
  if (manifest.background?.type === 'module') {
    const visited = new Set();
    const sources = [];
    const visit = async (relativeFile) => {
      const normalized = relativeFile.replace(/^\/+/u, '');
      if (visited.has(normalized)) return;
      visited.add(normalized);
      const code = await readFile(path.join(directory, normalized), 'utf8');
      sources.push(code);
      for (const match of code.matchAll(/\b(?:import|export)\s*(?:[^;"']*?\bfrom\s*)?["']([^"']+\.js)["']/gu)) {
        const target = match[1];
        const resolved = target.startsWith('/')
          ? target.slice(1)
          : path.posix.normalize(path.posix.join(path.posix.dirname(normalized), target));
        await visit(resolved);
      }
    };
    await visit(entry);
    return sources.join('\n');
  }
  return readFile(path.join(directory, entry), 'utf8');
}

export async function verifyEdgeBuild({directory = path.join(root, '.output/edge-mv3'), archivePath} = {}) {
  const {version} = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const archive = archivePath ?? path.join(root, `.output/fluent-read-${version}-edge.zip`);
  const files = await listBuildFiles(directory);
  assert(files.includes('manifest.json') && files.includes('offscreen.html'), 'Edge 产物缺少清单或 offscreen 页面');
  const manifest = verifyEdgeManifest(JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8')), version);
  assert(files.includes(manifest.background.service_worker), 'Edge 产物缺少清单声明的后台脚本');
  verifyEdgeBackground(await readEdgeBackgroundBundle(directory, manifest), {module: manifest.background?.type === 'module'});
  await verifyServiceWorkerNoDynamicImport(directory, manifest, 'Edge');
  await verifyDedicatedWorkersIsolation(directory, 'Edge');
  const locales = await verifyLocalizedExtensionMetadata(directory, manifest);
  const scripts = Object.fromEntries(await Promise.all(files.filter(file => file.startsWith('content-scripts/') && file.endsWith('.js'))
    .map(async file => [file, await readFile(path.join(directory, file), 'utf8')])));
  verifySharedContentScriptChunks(manifest, files, scripts, 'Edge');
  verifyFrameUiStyles(manifest, files, scripts, 'Edge');
  assert((await lstat(archive)).isFile(), 'Edge ZIP 必须是普通文件，不能为符号链接');
  const result = await verifyEdgeArchive(await readFile(archive), directory, manifest);
  return {verified: true, target: 'edge-mv3', version, locales, archive: path.basename(archive), ...result};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  verifyEdgeBuild().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    console.error(`[edge-release] ${error.message}`);
    process.exitCode = 1;
  });
}
