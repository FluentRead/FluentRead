#!/usr/bin/env node
/**
 * @file scripts/release/publish.mjs
 * 先核对本地发行清单与校验和，再通过无 shell 的 gh 调用建立草稿、补齐附件并发布。
 * 仅恢复具有相同 tag、源码提交和清单摘要的草稿；已公开发行只能在附件完全相同时返回。
 * 不创建 Git tag、不替换附件、不处理商店签名；调用流水线负责确认远端 tag 对应源码提交。
 */
import {createHash} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseReleaseTag} from './manifest.mjs';

const WORKFLOW = 'automatic-release-packages';
const MANIFEST = 'release-manifest.json';
const CHECKSUMS = 'SHA256SUMS.txt';
const NOTES = 'release-notes.md';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const DEFAULT_CONSISTENCY_DELAYS_MS = [500, 1000, 2000, 4000];
const DEFAULT_MUTATION_RETRY_DELAYS_MS = [500, 1500, 3500];
const DEFAULT_UPLOAD_CONCURRENCY = 3;
const TRANSIENT_ERROR_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE']);
const DETERMINISTIC_HTTP_ERROR_PATTERN = /\bHTTP(?:\/[\d.]+)?\s+(?:400|401|404|409|422)\b/iu;
const TRANSIENT_GH_ERROR_PATTERN = /\b(?:HTTP(?:\/[\d.]+)?\s+(?:429|500|502|503|504)|50[0234]\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)|rate limit|secondary rate limit|abuse detection|timed out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|TLS handshake timeout|connection reset by peer|unexpected EOF|temporary failure|Could not resolve host)\b/iu;
const ALREADY_EXISTS_PATTERN = /\balready[_\s]exists\b/iu;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

export function isTransientGhError(result) {
  if (!result || result.status === 0) return false;
  if (result.error?.code && TRANSIENT_ERROR_CODES.has(result.error.code)) return true;
  if (result.signal === 'SIGTERM' || result.signal === 'ETIMEDOUT') return true;
  const output = `${String(result.stderr ?? '')}\n${String(result.stdout ?? '')}`.trim();
  if (!output) return false;
  if (TRANSIENT_GH_ERROR_PATTERN.test(output)) return true;
  if (DETERMINISTIC_HTTP_ERROR_PATTERN.test(output)) return false;
  return false;
}

function summarizeGhFailure(result) {
  if (result?.error?.message) return ` (${result.error.message})`;
  if (result?.signal) return ` (signal ${result.signal})`;
  const text = String(result?.stderr ?? '').trim().replace(/\s+/gu, ' ');
  if (text) return ` (${text.slice(0, 200)})`;
  return '';
}

function buildGhEnv(env) {
  return {...env, GH_PROMPT_DISABLED: '1'};
}

export function parsePublishArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index], value = argv[index + 1];
    requireValue(['--tag', '--assets-dir'].includes(name) && !values.has(name)
      && typeof value === 'string' && value.length > 0 && !value.startsWith('--'), 'Expected --tag <vX.Y.Z[-preview.N]> --assets-dir <directory>');
    values.set(name, value);
  }
  requireValue(values.size === 2, 'Expected --tag <vX.Y.Z[-preview.N]> --assets-dir <directory>');
  return {tag: values.get('--tag'), assetsDir: values.get('--assets-dir')};
}

export function validatePreparedRelease({tag, assetsDir, env = process.env}) {
  const parsedTag = parseReleaseTag(tag);
  requireValue(Boolean(parsedTag), 'Release tag must be vX.Y.Z or vX.Y.Z-<preview|alpha|beta|rc>.<N>');
  requireValue(typeof assetsDir === 'string' && assetsDir.trim().length > 0, 'An explicit assets directory is required');
  const repository = env.GITHUB_REPOSITORY;
  requireValue(typeof repository === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(repository), 'GITHUB_REPOSITORY must be owner/repository');
  requireValue(typeof env.GH_TOKEN === 'string' && env.GH_TOKEN.trim().length > 0, 'GH_TOKEN is required');
  requireValue(typeof env.GITHUB_SHA === 'string' && /^[a-f0-9]{40}$/u.test(env.GITHUB_SHA), 'GITHUB_SHA must identify the prepared source commit');
  const directory = path.resolve(assetsDir);
  requireValue(lstatSync(directory).isDirectory(), 'Assets directory must be an ordinary directory');
  const files = readdirSync(directory);
  for (const name of files) {
    requireValue(NAME.test(name) && lstatSync(path.join(directory, name)).isFile(), 'Release assets must be ordinary files with safe basenames');
  }
  const manifestBytes = readFileSync(path.join(directory, MANIFEST));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  requireValue(manifest.schemaVersion === 1 && manifest.workflow === WORKFLOW
    && manifest.repository === repository && manifest.tag === tag
    && manifest.productVersion === parsedTag.productVersion
    && (manifest.prerelease === undefined || typeof manifest.prerelease === 'boolean')
    && (manifest.prerelease ?? false) === parsedTag.prerelease
    && manifest.sourceCommit === env.GITHUB_SHA, 'Prepared manifest does not match this release, repository, workflow or source commit');
  requireValue(Array.isArray(manifest.assets) && manifest.assets.length > 0, 'Manifest must list the release packages');
  const assets = new Map();
  for (const asset of manifest.assets) {
    requireValue(asset && typeof asset.name === 'string' && NAME.test(asset.name)
      && ![MANIFEST, CHECKSUMS, NOTES].includes(asset.name) && !assets.has(asset.name)
      && typeof asset.sha256 === 'string' && SHA256.test(asset.sha256)
      && Number.isSafeInteger(asset.bytes) && asset.bytes > 0, 'Manifest contains an invalid or duplicate package');
    const absolute = path.join(directory, asset.name);
    const bytes = readFileSync(absolute);
    requireValue(bytes.length === asset.bytes && sha256(bytes) === asset.sha256, `Prepared package does not match its manifest: ${asset.name}`);
    assets.set(asset.name, {name: asset.name, absolute, bytes: asset.bytes, sha256: asset.sha256});
  }
  const manifestSha256 = sha256(manifestBytes);
  assets.set(MANIFEST, {name: MANIFEST, absolute: path.join(directory, MANIFEST), bytes: manifestBytes.length, sha256: manifestSha256});
  const checksumBytes = readFileSync(path.join(directory, CHECKSUMS));
  const checksumEntries = new Map();
  for (const line of checksumBytes.toString('utf8').trimEnd().split(/\r?\n/u)) {
    const match = /^([a-f0-9]{64}) {2}([A-Za-z0-9][A-Za-z0-9._-]*)$/u.exec(line);
    requireValue(match && !checksumEntries.has(match[2]), 'SHA256SUMS.txt contains invalid or duplicate entries');
    checksumEntries.set(match[2], match[1]);
  }
  requireValue(checksumEntries.size === assets.size && [...assets.values()].every(asset => checksumEntries.get(asset.name) === asset.sha256), 'SHA256SUMS.txt must match all packages and release-manifest.json');
  assets.set(CHECKSUMS, {name: CHECKSUMS, absolute: path.join(directory, CHECKSUMS), bytes: checksumBytes.length, sha256: sha256(checksumBytes)});
  requireValue(files.length === assets.size + 1 && files.every(name => assets.has(name) || name === NOTES), 'Assets directory contains missing or unexpected files');
  const notes = readFileSync(path.join(directory, NOTES), 'utf8');
  requireValue(notes.trim().length > 0 && !notes.includes('\0'), 'release-notes.md must contain installation and version notes');
  const marker = `<!-- fluentread-release ${JSON.stringify({schemaVersion: 1, workflow: WORKFLOW, repository, tag,
    prerelease: parsedTag.prerelease, sourceCommit: manifest.sourceCommit, manifestSha256})} -->`;
  return {tag, prerelease: parsedTag.prerelease, repository, sourceCommit: manifest.sourceCommit, assets: [...assets.values()], marker, notes: `${marker}\n\n${notes}`};
}

function executeGh(args, {env, maxBuffer = 16 * 1024 * 1024} = {}) {
  return spawnSync('gh', args, {env: buildGhEnv(env), encoding: null,
    shell: false, timeout: 180_000, maxBuffer});
}

function executeGhAsync(args, {env, maxBuffer = 16 * 1024 * 1024} = {}) {
  return new Promise(resolve => {
    const child = spawn('gh', args, {env: buildGhEnv(env), shell: false, stdio: ['ignore', 'pipe', 'pipe']});
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let settled = false;
    let timedOut = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, 180_000);
    child.stdout.on('data', chunk => {
      stdoutLen += chunk.length;
      if (stdoutLen <= maxBuffer) stdoutChunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      stderrLen += chunk.length;
      if (stderrLen <= maxBuffer) stderrChunks.push(chunk);
    });
    child.on('error', error => finish({status: null, signal: null, error, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)}));
    child.on('close', (status, signal) => finish({
      status,
      signal: timedOut ? 'SIGTERM' : signal,
      stdout: Buffer.concat(stdoutChunks),
      stderr: Buffer.concat(stderrChunks),
      ...(stdoutLen > maxBuffer || stderrLen > maxBuffer ? {error: new Error('gh output exceeded maxBuffer')} : {}),
    }));
  });
}

function defaultSleepMs(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultSleepMsAsync(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createReleaseHelpers(prepared) {
  const base = `repos/${prepared.repository}/releases`;
  function parseApiResult(result, {allowMissing = false} = {}) {
    const output = String(result.stdout ?? '');
    const header = /^HTTP\/[\d.]+ (\d{3})[^\r\n]*\r?\n/u.exec(output);
    requireValue(header, 'GitHub API response did not include an HTTP status');
    const status = Number(header[1]);
    if (allowMissing && status === 404) return null;
    requireValue(result.status === 0 && status === 200, `GitHub API read failed with HTTP ${status}`);
    const bodyStart = /\r?\n\r?\n/u.exec(output);
    requireValue(bodyStart, 'GitHub API response headers are incomplete');
    return JSON.parse(output.slice(bodyStart.index + bodyStart[0].length));
  }
  function assertOwned(release) {
    requireValue(release && Number.isSafeInteger(release.id) && release.id > 0 && release.tag_name === prepared.tag
      && typeof release.draft === 'boolean' && typeof release.prerelease === 'boolean'
      && release.prerelease === prepared.prerelease
      && typeof release.body === 'string' && release.body.includes(prepared.marker),
    'Existing release does not belong to this exact prepared pipeline output (preserve the line-1 <!-- fluentread-release {...} --> ownership marker verbatim when editing release notes manually)');
  }
  function assertLatestUntouched(latest) {
    requireValue(!latest || latest.tag_name !== prepared.tag,
      `Prerelease ${prepared.tag} must not become the repository Latest release`);
  }
  function inspectAssets(remote, {complete}) {
    const expected = new Map(prepared.assets.map(asset => [asset.name, asset]));
    const present = new Set();
    const downloads = [];
    for (const asset of remote) {
      const local = expected.get(asset.name);
      requireValue(local && !present.has(asset.name) && asset.state === 'uploaded' && asset.size === local.bytes
        && Number.isSafeInteger(asset.id) && asset.id > 0, 'Existing release contains unexpected, incomplete or different assets');
      if (typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')) {
        requireValue(asset.digest === `sha256:${local.sha256}`, `Existing release asset digest differs: ${asset.name}`);
      } else {
        downloads.push({asset, local});
      }
      present.add(asset.name);
    }
    requireValue(!complete || present.size === expected.size, 'Published release is missing prepared assets; refusing to modify it');
    return {downloads, missing: prepared.assets.filter(asset => !present.has(asset.name))};
  }
  function buildCreateArgs(notesFile) {
    const createArgs = ['release', 'create', prepared.tag, '--repo', prepared.repository, '--draft', '--verify-tag', '--generate-notes',
      '--target', prepared.sourceCommit, '--title', prepared.tag, '--notes-file', notesFile];
    if (prepared.prerelease) createArgs.push('--prerelease', '--latest=false');
    return createArgs;
  }
  function buildEditArgs() {
    const editArgs = ['release', 'edit', prepared.tag, '--repo', prepared.repository, '--draft=false'];
    if (prepared.prerelease) editArgs.push('--prerelease', '--latest=false');
    return editArgs;
  }
  return {base, parseApiResult, assertOwned, assertLatestUntouched, inspectAssets, buildCreateArgs, buildEditArgs};
}

function withTemporaryNotes(prepared, run) {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'fluentread-release-notes-'));
  const notes = path.join(temporary, NOTES);
  writeFileSync(notes, prepared.notes, {mode: 0o600});
  const cleanup = () => rmSync(temporary, {recursive: true, force: true});
  try {
    const value = run(notes);
    if (value && typeof value.finally === 'function') return value.finally(cleanup);
    cleanup();
    return value;
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function publishRelease(options, {
  runGh = executeGh,
  env = process.env,
  sleepMs = defaultSleepMs,
  consistencyDelaysMs = DEFAULT_CONSISTENCY_DELAYS_MS,
  mutationRetryDelaysMs = DEFAULT_MUTATION_RETRY_DELAYS_MS,
} = {}) {
  // 所有本地输入必须先验证完，不能在清单损坏时提前查询或改写远端。
  const prepared = validatePreparedRelease({...options, env});
  const {base, parseApiResult, assertOwned, assertLatestUntouched, inspectAssets, buildCreateArgs, buildEditArgs} = createReleaseHelpers(prepared);
  function invoke(args, extra = {}) {
    const result = runGh(args, {env, ...extra});
    requireValue(result && !result.error && !result.signal && Number.isInteger(result.status), `Unable to execute gh ${args[0]}`);
    return result;
  }
  function api(endpoint, {allowMissing = false} = {}) {
    return parseApiResult(invoke(['api', '--include', '--method', 'GET', endpoint]), {allowMissing});
  }
  function verifyLatestUntouched() {
    if (!prepared.prerelease) return;
    assertLatestUntouched(api(`${base}/latest`, {allowMissing: true}));
  }
  function findRelease() {
    const published = api(`${base}/tags/${prepared.tag}`, {allowMissing: true});
    if (published) return published;
    // tag 端点只保证返回公开发行；已认证列表才能可靠发现失败后保留的草稿。
    const matches = [];
    for (let page = 1; page <= 100; page++) {
      const releases = api(`${base}?per_page=100&page=${page}`);
      requireValue(Array.isArray(releases), 'GitHub returned an invalid release list');
      matches.push(...releases.filter(release => release.tag_name === prepared.tag));
      requireValue(matches.length <= 1, 'Multiple existing releases use this tag; refusing an ambiguous draft');
      if (releases.length < 100) return matches[0] ?? null;
    }
    throw new Error('Release listing exceeded the supported page limit');
  }
  function remoteAssets(release) {
    const collected = [];
    for (let page = 1; page <= 100; page++) {
      const assets = api(`${base}/${release.id}/assets?per_page=100&page=${page}`);
      requireValue(Array.isArray(assets), 'GitHub returned an invalid asset list');
      collected.push(...assets);
      if (assets.length < 100) return collected;
    }
    throw new Error('Release asset listing exceeded the supported page limit');
  }
  function verifyAssets(release, {complete}) {
    const {downloads, missing} = inspectAssets(remoteAssets(release), {complete});
    for (const {asset, local} of downloads) {
      const download = invoke(['api', '--method', 'GET', `${base}/assets/${asset.id}`, '--header', 'Accept: application/octet-stream'],
        {maxBuffer: Math.max(1024, local.bytes + 1)});
      const bytes = Buffer.isBuffer(download.stdout) ? download.stdout : Buffer.from(download.stdout ?? '');
      requireValue(download.status === 0 && bytes.length === local.bytes && sha256(bytes) === local.sha256,
        `Unable to verify existing release asset bytes: ${asset.name}`);
    }
    return missing;
  }
  function mutation(args, {allowAlreadyExistsAfterRetry = false} = {}) {
    let lastResult;
    for (let attempt = 0; attempt <= mutationRetryDelaysMs.length; attempt++) {
      const result = runGh(args, {env});
      if (result && !result.error && !result.signal && result.status === 0) return;
      lastResult = result;
      if (allowAlreadyExistsAfterRetry && attempt > 0
        && ALREADY_EXISTS_PATTERN.test(`${String(result?.stderr ?? '')}\n${String(result?.stdout ?? '')}`)) {
        return;
      }
      if (attempt < mutationRetryDelaysMs.length && isTransientGhError(result)) {
        sleepMs(mutationRetryDelaysMs[attempt]);
        continue;
      }
      if (!result || result.error || result.signal || !Number.isInteger(result.status)) {
        throw new Error(`Unable to execute gh ${args[0]}${summarizeGhFailure(result)}`);
      }
      throw new Error(`gh ${args[0]} ${args[1]} failed${summarizeGhFailure(result)}; release remains unmodified or draft`);
    }
    throw new Error(`gh ${args[0]} ${args[1]} failed${summarizeGhFailure(lastResult)}; release remains unmodified or draft`);
  }
  function waitForRelease(predicate) {
    let found = findRelease();
    for (const delay of consistencyDelaysMs) {
      if (predicate(found)) return found;
      // 仅对写操作后的最终一致性延迟重试（例如刚创建尚未进入读副本，或刚公开仍短暂显示草稿）；
      // 若已读到不属于本次流水线的发行记录，立即交给 assertOwned 拒绝，不做无效等待。
      if (found && !found.body?.includes(prepared.marker)) return found;
      sleepMs(delay);
      found = findRelease();
    }
    return found;
  }

  let release = findRelease();
  if (release) {
    assertOwned(release);
    if (!release.draft) {
      verifyAssets(release, {complete: true});
      verifyLatestUntouched();
      return {status: 'already-published', tag: prepared.tag, prerelease: prepared.prerelease};
    }
  } else {
    withTemporaryNotes(prepared, notes => mutation(buildCreateArgs(notes)));
    release = waitForRelease(found => Boolean(found));
    assertOwned(release);
    requireValue(release.draft, 'New release must remain a draft until all assets are verified');
  }
  const missing = verifyAssets(release, {complete: false});
  for (const asset of missing) {
    mutation(['release', 'upload', prepared.tag, asset.absolute, '--repo', prepared.repository], {allowAlreadyExistsAfterRetry: true});
  }
  release = waitForRelease(found => Boolean(found));
  assertOwned(release);
  verifyAssets(release, {complete: true});
  if (!release.draft) {
    verifyLatestUntouched();
    return {status: 'already-published', tag: prepared.tag, prerelease: prepared.prerelease};
  }
  mutation(buildEditArgs());
  release = waitForRelease(found => Boolean(found && found.draft === false));
  assertOwned(release);
  requireValue(release.draft === false, 'GitHub has not confirmed the release is published');
  verifyLatestUntouched();
  return {status: 'published', tag: prepared.tag, prerelease: prepared.prerelease, assets: prepared.assets.length};
}

async function runWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(items.length || 1, Math.trunc(concurrency) || 1));
  let nextIndex = 0;
  let firstError = null;
  const workers = Array.from({length: limit}, async () => {
    while (!firstError && nextIndex < items.length) {
      const current = items[nextIndex++];
      try {
        await worker(current);
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
  });
  await Promise.all(workers);
  if (firstError) throw firstError;
}

export async function publishReleaseAsync(options, {
  runGh = executeGhAsync,
  env = process.env,
  sleepMs = defaultSleepMsAsync,
  consistencyDelaysMs = DEFAULT_CONSISTENCY_DELAYS_MS,
  mutationRetryDelaysMs = DEFAULT_MUTATION_RETRY_DELAYS_MS,
  uploadConcurrency = DEFAULT_UPLOAD_CONCURRENCY,
} = {}) {
  const prepared = validatePreparedRelease({...options, env});
  const {base, parseApiResult, assertOwned, assertLatestUntouched, inspectAssets, buildCreateArgs, buildEditArgs} = createReleaseHelpers(prepared);
  async function invoke(args, extra = {}) {
    const result = await runGh(args, {env, ...extra});
    requireValue(result && !result.error && !result.signal && Number.isInteger(result.status), `Unable to execute gh ${args[0]}`);
    return result;
  }
  async function api(endpoint, {allowMissing = false} = {}) {
    return parseApiResult(await invoke(['api', '--include', '--method', 'GET', endpoint]), {allowMissing});
  }
  async function verifyLatestUntouched() {
    if (!prepared.prerelease) return;
    assertLatestUntouched(await api(`${base}/latest`, {allowMissing: true}));
  }
  async function findRelease() {
    const published = await api(`${base}/tags/${prepared.tag}`, {allowMissing: true});
    if (published) return published;
    const matches = [];
    for (let page = 1; page <= 100; page++) {
      const releases = await api(`${base}?per_page=100&page=${page}`);
      requireValue(Array.isArray(releases), 'GitHub returned an invalid release list');
      matches.push(...releases.filter(release => release.tag_name === prepared.tag));
      requireValue(matches.length <= 1, 'Multiple existing releases use this tag; refusing an ambiguous draft');
      if (releases.length < 100) return matches[0] ?? null;
    }
    throw new Error('Release listing exceeded the supported page limit');
  }
  async function remoteAssets(release) {
    const collected = [];
    for (let page = 1; page <= 100; page++) {
      const assets = await api(`${base}/${release.id}/assets?per_page=100&page=${page}`);
      requireValue(Array.isArray(assets), 'GitHub returned an invalid asset list');
      collected.push(...assets);
      if (assets.length < 100) return collected;
    }
    throw new Error('Release asset listing exceeded the supported page limit');
  }
  async function verifyAssets(release, {complete}) {
    const {downloads, missing} = inspectAssets(await remoteAssets(release), {complete});
    for (const {asset, local} of downloads) {
      const download = await invoke(['api', '--method', 'GET', `${base}/assets/${asset.id}`, '--header', 'Accept: application/octet-stream'],
        {maxBuffer: Math.max(1024, local.bytes + 1)});
      const bytes = Buffer.isBuffer(download.stdout) ? download.stdout : Buffer.from(download.stdout ?? '');
      requireValue(download.status === 0 && bytes.length === local.bytes && sha256(bytes) === local.sha256,
        `Unable to verify existing release asset bytes: ${asset.name}`);
    }
    return missing;
  }
  async function mutation(args, {allowAlreadyExistsAfterRetry = false} = {}) {
    let lastResult;
    for (let attempt = 0; attempt <= mutationRetryDelaysMs.length; attempt++) {
      const result = await runGh(args, {env});
      if (result && !result.error && !result.signal && result.status === 0) return;
      lastResult = result;
      if (allowAlreadyExistsAfterRetry && attempt > 0
        && ALREADY_EXISTS_PATTERN.test(`${String(result?.stderr ?? '')}\n${String(result?.stdout ?? '')}`)) {
        return;
      }
      if (attempt < mutationRetryDelaysMs.length && isTransientGhError(result)) {
        await sleepMs(mutationRetryDelaysMs[attempt]);
        continue;
      }
      if (!result || result.error || result.signal || !Number.isInteger(result.status)) {
        throw new Error(`Unable to execute gh ${args[0]}${summarizeGhFailure(result)}`);
      }
      throw new Error(`gh ${args[0]} ${args[1]} failed${summarizeGhFailure(result)}; release remains unmodified or draft`);
    }
    throw new Error(`gh ${args[0]} ${args[1]} failed${summarizeGhFailure(lastResult)}; release remains unmodified or draft`);
  }
  async function waitForRelease(predicate) {
    let found = await findRelease();
    for (const delay of consistencyDelaysMs) {
      if (predicate(found)) return found;
      if (found && !found.body?.includes(prepared.marker)) return found;
      await sleepMs(delay);
      found = await findRelease();
    }
    return found;
  }

  let release = await findRelease();
  if (release) {
    assertOwned(release);
    if (!release.draft) {
      await verifyAssets(release, {complete: true});
      await verifyLatestUntouched();
      return {status: 'already-published', tag: prepared.tag, prerelease: prepared.prerelease};
    }
  } else {
    await withTemporaryNotes(prepared, notes => mutation(buildCreateArgs(notes)));
    release = await waitForRelease(found => Boolean(found));
    assertOwned(release);
    requireValue(release.draft, 'New release must remain a draft until all assets are verified');
  }
  const missing = await verifyAssets(release, {complete: false});
  await runWithConcurrency(missing, uploadConcurrency, asset =>
    mutation(['release', 'upload', prepared.tag, asset.absolute, '--repo', prepared.repository], {allowAlreadyExistsAfterRetry: true}));
  release = await waitForRelease(found => Boolean(found));
  assertOwned(release);
  await verifyAssets(release, {complete: true});
  if (!release.draft) {
    await verifyLatestUntouched();
    return {status: 'already-published', tag: prepared.tag, prerelease: prepared.prerelease};
  }
  await mutation(buildEditArgs());
  release = await waitForRelease(found => Boolean(found && found.draft === false));
  assertOwned(release);
  requireValue(release.draft === false, 'GitHub has not confirmed the release is published');
  await verifyLatestUntouched();
  return {status: 'published', tag: prepared.tag, prerelease: prepared.prerelease, assets: prepared.assets.length};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  publishReleaseAsync(parsePublishArgs(process.argv.slice(2)))
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => {console.error(`[release-publish] ${error.message}`);process.exitCode = 1;});
}
