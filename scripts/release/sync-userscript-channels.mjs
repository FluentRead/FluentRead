#!/usr/bin/env node
/**
 * @file scripts/release/sync-userscript-channels.mjs
 * 独立油猴脚本分发渠道校验与同步工具（Greasy Fork / ScriptCat）：
 * 1. 校验构建后的 userscript 元信息（@version / @updateURL / @downloadURL / 零远程 @require）及可选 release-manifest.json 摘要；
 * 2. 支持通过无 shell 的原生 fetch 向 Greasy Fork / ScriptCat 触发 Webhook 或同步接口（可选 HMAC-SHA256 签名）；
 * 3. 支持 --dry-run 预览与严格秘钥/Webhook URL 脱敏。
 */
import {createHash, createHmac} from 'node:crypto';
import {existsSync} from 'node:fs';
import {lstat, readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {redactSecrets} from './submit-stores.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const SUPPORTED_USERSCRIPT_CHANNELS = Object.freeze(['greasyfork', 'scriptcat']);
export const DEFAULT_REPOSITORY = 'FluentRead/FluentRead';
export const DEFAULT_ARTIFACT_RELATIVE = '.output/userscript/fluent-read.user.js';
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export const USERSCRIPT_CHANNEL_SECRET_KEYS = Object.freeze([
    'GREASYFORK_WEBHOOK_URL',
    'GREASYFORK_WEBHOOK_SECRET',
    'GREASYFORK_API_TOKEN',
    'SCRIPTCAT_WEBHOOK_URL',
    'SCRIPTCAT_WEBHOOK_SECRET',
    'SCRIPTCAT_API_TOKEN',
    'GH_TOKEN',
    'GITHUB_TOKEN',
]);

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

export function collectUserscriptChannelSecrets(env = {}) {
    const secrets = new Set();
    for (const key of USERSCRIPT_CHANNEL_SECRET_KEYS) {
        if (nonEmptyString(env[key])) {
            secrets.add(env[key].trim());
        }
    }
    return [...secrets].sort((a, b) => b.length - a.length);
}

export function parseSyncUserscriptArgs(argv) {
    const opts = {
        artifact: undefined,
        manifest: undefined,
        channels: undefined,
        expectedVersion: undefined,
        releaseTag: undefined,
        repository: DEFAULT_REPOSITORY,
        verifyUrls: false,
        dryRun: false,
        json: false,
        help: false,
    };
    const seen = new Set();

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') {
            return {...opts, help: true};
        }
        if (arg === '--dry-run') {
            opts.dryRun = true;
            continue;
        }
        if (arg === '--verify-urls') {
            opts.verifyUrls = true;
            continue;
        }
        if (arg === '--json') {
            opts.json = true;
            continue;
        }

        const valueFlags = new Set([
            '--artifact',
            '--manifest',
            '--channels',
            '--expected-version',
            '--release-tag',
            '--repo',
        ]);
        assert(valueFlags.has(arg), `Unknown option: ${arg}`);
        assert(!seen.has(arg), `Duplicate option: ${arg}`);
        seen.add(arg);

        const value = argv[i + 1];
        assert(typeof value === 'string' && value.length > 0 && !value.startsWith('--'), `Missing value for ${arg}`);
        i += 1;

        if (arg === '--artifact') {
            opts.artifact = value;
        } else if (arg === '--manifest') {
            opts.manifest = value;
        } else if (arg === '--channels') {
            const parsed = value.split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
            assert(parsed.length > 0, `--channels must list at least one channel (${SUPPORTED_USERSCRIPT_CHANNELS.join(', ')})`);
            for (const ch of parsed) {
                assert(SUPPORTED_USERSCRIPT_CHANNELS.includes(ch),
                    `Unsupported userscript channel "${ch}". Expected subset of: ${SUPPORTED_USERSCRIPT_CHANNELS.join(', ')}`);
            }
            opts.channels = [...new Set(parsed)];
        } else if (arg === '--expected-version') {
            assert(SEMVER_PATTERN.test(value), `Invalid --expected-version "${value}". Expected X.Y.Z`);
            opts.expectedVersion = value;
        } else if (arg === '--release-tag') {
            opts.releaseTag = value;
        } else if (arg === '--repo') {
            assert(REPOSITORY_PATTERN.test(value), `Invalid --repo "${value}". Expected owner/repo`);
            opts.repository = value;
        }
    }

    return opts;
}

export function parseUserscriptMetadata(source) {
    assert(typeof source === 'string' && source.startsWith('// ==UserScript=='),
        'Userscript artifact must start with // ==UserScript== metadata header');
    const endMarker = '// ==/UserScript==';
    const endIdx = source.indexOf(endMarker);
    assert(endIdx > 0, 'Userscript artifact is missing closing // ==/UserScript== marker');
    assert(source.split('// ==UserScript==').length === 2, 'Userscript metadata header must appear exactly once');

    const header = source.slice(0, endIdx + endMarker.length);
    const directives = new Map();
    for (const line of header.split(/\r?\n/u)) {
        const match = /^\/\/\s*@([A-Za-z0-9:_-]+)\s+(.+?)\s*$/u.exec(line);
        if (!match) continue;
        const [, key, value] = match;
        if (!directives.has(key)) directives.set(key, []);
        directives.get(key).push(value);
    }

    const first = key => directives.get(key)?.[0] ?? null;
    return {
        header: `${header}\n`,
        name: first('name'),
        version: first('version'),
        namespace: first('namespace'),
        updateURL: first('updateURL'),
        downloadURL: first('downloadURL'),
        homepageURL: first('homepageURL'),
        license: first('license'),
        requires: directives.get('require') ?? [],
        grants: directives.get('grant') ?? [],
        connects: directives.get('connect') ?? [],
    };
}

function assertHttpsUrl(url, label) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(`${label} is not a valid URL: ${url}`);
    }
    assert(parsed.protocol === 'https:', `${label} must use https:// protocol`);
    return parsed.toString();
}

export async function validateUserscriptArtifact({
    root = ROOT,
    artifactPath,
    manifestPath,
    expectedVersion,
    repository = DEFAULT_REPOSITORY,
} = {}) {
    const resolvedArtifact = path.resolve(root, artifactPath ?? DEFAULT_ARTIFACT_RELATIVE);
    assert(existsSync(resolvedArtifact), `Userscript artifact not found: ${resolvedArtifact}`);
    const info = await lstat(resolvedArtifact);
    assert(info.isFile() && info.size > 0, `Userscript artifact must be a non-empty regular file: ${resolvedArtifact}`);

    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const targetVersion = expectedVersion ?? pkg.userscriptVersion;
    assert(SEMVER_PATTERN.test(targetVersion), `Invalid expected userscript version: ${JSON.stringify(targetVersion)}`);

    const bytes = await readFile(resolvedArtifact);
    const source = bytes.toString('utf8');
    const metadata = parseUserscriptMetadata(source);

    assert(metadata.version === targetVersion,
        `Userscript @version mismatch: expected ${targetVersion}, actual ${JSON.stringify(metadata.version)}`);
    assert(metadata.requires.length === 0,
        `Standalone userscript must not declare remote @require entries (found ${metadata.requires.length})`);
    assert(nonEmptyString(metadata.updateURL), 'Userscript metadata is missing @updateURL');
    assert(nonEmptyString(metadata.downloadURL), 'Userscript metadata is missing @downloadURL');

    const updateURL = assertHttpsUrl(metadata.updateURL, '@updateURL');
    const downloadURL = assertHttpsUrl(metadata.downloadURL, '@downloadURL');

    const metaPath = path.join(path.dirname(resolvedArtifact), 'fluent-read.meta.js');
    let metaSidecarVerified = false;
    if (existsSync(metaPath)) {
        const metaText = await readFile(metaPath, 'utf8');
        assert(metaText === metadata.header,
            'fluent-read.meta.js does not match fluent-read.user.js metadata header byte-for-byte');
        metaSidecarVerified = true;
    }

    const digest = sha256Hex(bytes);
    let manifestVerified = false;
    if (nonEmptyString(manifestPath)) {
        const resolvedManifest = path.resolve(root, manifestPath);
        const manifest = JSON.parse(await readFile(resolvedManifest, 'utf8'));
        const entry = (manifest.assets ?? []).find(
            asset => asset.target === 'userscript' && (asset.name === 'fluent-read.user.js' || asset.name.endsWith('.user.js')),
        );
        assert(Boolean(entry), `release-manifest.json missing userscript asset entry (${resolvedManifest})`);
        assert(entry.version === targetVersion,
            `release-manifest.json userscript version mismatch: expected ${targetVersion}, actual ${entry.version}`);
        assert(entry.sha256 === digest,
            `Userscript SHA-256 does not match release-manifest.json (${entry.sha256} vs ${digest})`);
        manifestVerified = true;
    }

    return {
        artifactPath: resolvedArtifact,
        version: targetVersion,
        repository,
        bytes: bytes.length,
        sha256: digest,
        updateURL,
        downloadURL,
        metaSidecarVerified,
        manifestVerified,
        metadata,
    };
}

export function resolveUserscriptChannels(env = {}, requestedChannels) {
    const selected = requestedChannels ?? [...SUPPORTED_USERSCRIPT_CHANNELS];
    const configured = [];

    for (const channel of selected) {
        if (channel === 'greasyfork') {
            const webhookUrl = nonEmptyString(env.GREASYFORK_WEBHOOK_URL) ? env.GREASYFORK_WEBHOOK_URL.trim() : '';
            const scriptId = nonEmptyString(env.GREASYFORK_SCRIPT_ID) ? env.GREASYFORK_SCRIPT_ID.trim() : '';
            const secret = nonEmptyString(env.GREASYFORK_WEBHOOK_SECRET) ? env.GREASYFORK_WEBHOOK_SECRET.trim() : '';
            const apiToken = nonEmptyString(env.GREASYFORK_API_TOKEN) ? env.GREASYFORK_API_TOKEN.trim() : '';
            const endpoint = webhookUrl || (scriptId ? `https://greasyfork.org/en/scripts/${encodeURIComponent(scriptId)}/sync_update` : '');
            if (!endpoint) {
                configured.push({channel: 'greasyfork', configured: false, reason: 'GREASYFORK_WEBHOOK_URL / GREASYFORK_SCRIPT_ID unset'});
                continue;
            }
            configured.push({
                channel: 'greasyfork',
                configured: true,
                scriptId: scriptId || null,
                endpoint: assertHttpsUrl(endpoint, 'GREASYFORK_WEBHOOK_URL'),
                hasSecret: Boolean(secret),
                secret,
                apiToken,
            });
        } else if (channel === 'scriptcat') {
            const webhookUrl = nonEmptyString(env.SCRIPTCAT_WEBHOOK_URL) ? env.SCRIPTCAT_WEBHOOK_URL.trim() : '';
            const scriptId = nonEmptyString(env.SCRIPTCAT_SCRIPT_ID) ? env.SCRIPTCAT_SCRIPT_ID.trim() : '';
            const secret = nonEmptyString(env.SCRIPTCAT_WEBHOOK_SECRET) ? env.SCRIPTCAT_WEBHOOK_SECRET.trim() : '';
            const apiToken = nonEmptyString(env.SCRIPTCAT_API_TOKEN) ? env.SCRIPTCAT_API_TOKEN.trim() : '';
            const endpoint = webhookUrl || (scriptId ? `https://scriptcat.org/api/v2/scripts/${encodeURIComponent(scriptId)}/webhook` : '');
            if (!endpoint) {
                configured.push({channel: 'scriptcat', configured: false, reason: 'SCRIPTCAT_WEBHOOK_URL / SCRIPTCAT_SCRIPT_ID unset'});
                continue;
            }
            configured.push({
                channel: 'scriptcat',
                configured: true,
                scriptId: scriptId || null,
                endpoint: assertHttpsUrl(endpoint, 'SCRIPTCAT_WEBHOOK_URL'),
                hasSecret: Boolean(secret),
                secret,
                apiToken,
            });
        }
    }

    return configured;
}

export async function runUserscriptChannelSync(rawOptions = {}, {
    root = ROOT,
    processEnv = process.env,
    fetchImpl = globalThis.fetch,
    log = message => console.log(message),
} = {}) {
    const opts = {
        artifact: rawOptions.artifact,
        manifest: rawOptions.manifest,
        channels: rawOptions.channels,
        expectedVersion: rawOptions.expectedVersion,
        releaseTag: rawOptions.releaseTag,
        repository: rawOptions.repository ?? DEFAULT_REPOSITORY,
        verifyUrls: Boolean(rawOptions.verifyUrls),
        dryRun: Boolean(rawOptions.dryRun),
        json: Boolean(rawOptions.json),
    };
    const secretValues = collectUserscriptChannelSecrets(processEnv);

    try {
        const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
        const resolvedArtifactPath = path.resolve(root, opts.artifact ?? DEFAULT_ARTIFACT_RELATIVE);
        const artifactExists = existsSync(resolvedArtifactPath);

        let validation;
        if (artifactExists) {
            validation = await validateUserscriptArtifact({
                root,
                artifactPath: resolvedArtifactPath,
                manifestPath: opts.manifest,
                expectedVersion: opts.expectedVersion,
                repository: opts.repository,
            });
        } else if (opts.dryRun && !opts.artifact) {
            const version = opts.expectedVersion ?? pkg.userscriptVersion;
            assert(SEMVER_PATTERN.test(version), `Invalid userscriptVersion in package.json: ${JSON.stringify(version)}`);
            validation = {
                artifactPath: resolvedArtifactPath,
                artifactPresent: false,
                version,
                repository: opts.repository,
                bytes: 0,
                sha256: null,
                updateURL: `https://github.com/${opts.repository}/releases/latest/download/fluent-read.meta.js`,
                downloadURL: `https://github.com/${opts.repository}/releases/latest/download/fluent-read.user.js`,
                metaSidecarVerified: false,
                manifestVerified: false,
            };
        } else {
            throw new Error(`Userscript artifact not found: ${resolvedArtifactPath}. Build it first with "pnpm build:userscript".`);
        }

        const urlChecks = [];
        if (opts.verifyUrls && !opts.dryRun) {
            assert(typeof fetchImpl === 'function', 'fetch implementation is required for URL verification');
            for (const [label, url] of [['updateURL', validation.updateURL], ['downloadURL', validation.downloadURL]]) {
                const resp = await fetchImpl(url, {method: 'HEAD'});
                assert(resp.ok, `Userscript ${label} check failed (${resp.status}): ${url}`);
                urlChecks.push({label, url, status: resp.status, ok: true});
            }
        }

        const channels = resolveUserscriptChannels(processEnv, opts.channels);
        const syncResults = [];
        for (const ch of channels) {
            if (!ch.configured) {
                syncResults.push({channel: ch.channel, skipped: true, reason: ch.reason});
                continue;
            }
            const payload = {
                event: 'release',
                repository: opts.repository,
                releaseTag: opts.releaseTag ?? `v${pkg.version}`,
                userscriptVersion: validation.version,
                updateURL: validation.updateURL,
                downloadURL: validation.downloadURL,
                sha256: validation.sha256,
            };
            const body = JSON.stringify(payload);
            const headers = {
                'Content-Type': 'application/json',
                'User-Agent': `FluentRead-Userscript-Sync/${validation.version}`,
            };
            if (ch.secret) {
                const sig = createHmac('sha256', ch.secret).update(body).digest('hex');
                headers['X-Hub-Signature-256'] = `sha256=${sig}`;
            }
            if (ch.apiToken) {
                headers.Authorization = `Bearer ${ch.apiToken}`;
            }

            if (opts.dryRun) {
                syncResults.push({
                    channel: ch.channel,
                    dryRun: true,
                    synced: false,
                    scriptId: ch.scriptId,
                    signed: Boolean(ch.secret),
                    authenticated: Boolean(ch.apiToken),
                });
                continue;
            }

            assert(typeof fetchImpl === 'function', `fetch implementation is required to sync ${ch.channel}`);
            const response = await fetchImpl(ch.endpoint, {
                method: 'POST',
                headers,
                body,
            });
            if (!response.ok) {
                const detail = await response.text().catch(() => '');
                throw new Error(`${ch.channel} sync failed (HTTP ${response.status}): ${detail.slice(0, 200)}`);
            }
            syncResults.push({
                channel: ch.channel,
                dryRun: false,
                synced: true,
                scriptId: ch.scriptId,
                status: response.status,
            });
        }

        const summary = {
            dryRun: opts.dryRun,
            artifactPresent: artifactExists,
            version: validation.version,
            sha256: validation.sha256,
            updateURL: validation.updateURL,
            downloadURL: validation.downloadURL,
            metaSidecarVerified: validation.metaSidecarVerified,
            manifestVerified: validation.manifestVerified,
            urlChecks,
            channels: syncResults,
        };

        if (opts.json) {
            log(redactSecrets(JSON.stringify(summary, null, 2), secretValues));
        } else {
            log(`[userscript-sync] Version: ${summary.version} (artifactPresent: ${summary.artifactPresent}, dryRun: ${summary.dryRun})`);
            for (const item of syncResults) {
                const statusText = item.skipped
                    ? `skipped (${item.reason})`
                    : item.dryRun
                        ? 'dry-run ready'
                        : `synced (HTTP ${item.status})`;
                log(`[userscript-sync] ${item.channel}: ${statusText}`);
            }
        }

        return summary;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(redactSecrets(message, secretValues));
    }
}

export function formatUsage() {
    return [
        'Usage: node scripts/release/sync-userscript-channels.mjs [options]',
        '',
        'Options:',
        '  --artifact <path>           Path to built fluent-read.user.js (default: .output/userscript/fluent-read.user.js)',
        '  --manifest <path>           Optional release-manifest.json to cross-check SHA-256 and version',
        '  --channels <list>           Comma-separated subset of: greasyfork,scriptcat (default: all)',
        '  --expected-version <X.Y.Z>  Override expected userscriptVersion (default: package.json#userscriptVersion)',
        '  --release-tag <vX.Y.Z>      GitHub release tag included in webhook payload',
        '  --repo <owner/repo>         GitHub repository (default: FluentRead/FluentRead)',
        '  --verify-urls               Perform HTTPS HEAD checks on @updateURL and @downloadURL (skipped in --dry-run)',
        '  --dry-run                   Validate metadata/config and preview channel sync without HTTP requests',
        '  --json                      Print JSON report to stdout',
        '  -h, --help                  Show this help message',
    ].join('\n');
}

async function main() {
    const opts = parseSyncUserscriptArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(formatUsage());
        return;
    }
    await runUserscriptChannelSync(opts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        const secretValues = collectUserscriptChannelSecrets(process.env);
        console.error(`[userscript-sync] ${redactSecrets(error instanceof Error ? error.message : String(error), secretValues)}`);
        process.exitCode = 1;
    });
}
