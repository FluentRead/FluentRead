#!/usr/bin/env node
/**
 * @file scripts/release/submit-stores.mjs
 * 本地一键多商店提交入口（Chrome Web Store / Microsoft Edge Add-ons / Firefox AMO）：
 * 1. 从 GitHub Release 定向下载所需安装包、release-manifest.json 与 SHA256SUMS.txt，
 *    并使用 Node crypto 严格校验每一个文件的 SHA-256 与清单一致性；
 * 2. 拒绝 prerelease 标签（含 `-`），除非显式传入 --allow-prerelease；
 * 3. 从 scripts/release/ecosystem-compatibility.json 预填已知扩展 ID 并强制桌面 Firefox 兼容边界；
 * 4. 在调用本地 ./node_modules/.bin/wxt submit 之前校验全部所需凭据，秘钥仅通过子进程环境变量传递且绝不打印；
 * 5. 默认在 finally 中清理 reports/release/store-submit-<tag>-<pid>-* 临时目录。
 */
import {createHash, createHmac, createSign, randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {lstat, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseReleaseTag} from './manifest.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const SUPPORTED_STORE_TARGETS = Object.freeze(['chrome', 'edge', 'firefox', 'thunderbird']);
export const DEFAULT_REPOSITORY = 'FluentRead/FluentRead';
export const DEFAULT_FIREFOX_AMO_API_BASE = 'https://addons.mozilla.org/api/v5';
export const DEFAULT_THUNDERBIRD_ATN_API_BASE = 'https://addons.thunderbird.net/api/v5';
export const DEFAULT_EDGE_ADDONS_API_BASE = 'https://api.addons.microsoftedge.microsoft.com/v1';
export const DEFAULT_CHROME_WEBSTORE_API_BASE = 'https://chromewebstore.googleapis.com/v2';
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SHA256_LINE_PATTERN = /^([a-f0-9]{64}) {2}([A-Za-z0-9][A-Za-z0-9._-]*)$/u;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const STORE_ENV_PREFIXES = ['CHROME_', 'EDGE_', 'FIREFOX_', 'THUNDERBIRD_', 'OPERA_'];

export const SECRET_ENV_KEYS = Object.freeze([
    'CHROME_SERVICE_ACCOUNT_PRIVATE_KEY',
    'CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN',
    'CHROME_CLIENT_SECRET',
    'CHROME_REFRESH_TOKEN',
    'EDGE_API_KEY',
    'FIREFOX_JWT_SECRET',
    'THUNDERBIRD_JWT_SECRET',
    'OPERA_SESSION_ID',
    'GH_TOKEN',
    'GITHUB_TOKEN',
]);

const TARGET_CREDENTIAL_SIGNALS = Object.freeze({
    chrome: [
        'CHROME_PUBLISHER_ID',
        'CHROME_SERVICE_ACCOUNT_KEY_FILE',
        'CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL',
        'CHROME_SERVICE_ACCOUNT_PRIVATE_KEY',
        'CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN',
        'CHROME_CLIENT_ID',
        'CHROME_CLIENT_SECRET',
        'CHROME_REFRESH_TOKEN',
    ],
    edge: [
        'EDGE_PRODUCT_ID',
        'EDGE_CLIENT_ID',
        'EDGE_API_KEY',
    ],
    firefox: [
        'FIREFOX_JWT_ISSUER',
        'FIREFOX_JWT_SECRET',
    ],
    thunderbird: [
        'THUNDERBIRD_JWT_ISSUER',
        'THUNDERBIRD_JWT_SECRET',
    ],
});

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function sha256Hex(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

export function expandHomePath(filePath, homeDir = os.homedir()) {
    if (typeof filePath !== 'string') return filePath;
    if (filePath === '~') return homeDir;
    if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
        return path.join(homeDir, filePath.slice(2));
    }
    return filePath;
}

export function normalizePrivateKey(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\r\n/gu, '\n').replace(/\\n/gu, '\n').trim();
}

export function collectSecretValues(env = {}) {
    const secrets = new Set();
    for (const key of SECRET_ENV_KEYS) {
        const value = env[key];
        if (nonEmptyString(value)) {
            const trimmed = value.trim();
            secrets.add(trimmed);
            if (trimmed.includes('\n')) {
                secrets.add(trimmed.replace(/\n/gu, '\\n'));
            }
            if (trimmed.includes('\\n')) {
                secrets.add(trimmed.replace(/\\n/gu, '\n'));
            }
        }
    }
    return [...secrets].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text, secretValues = []) {
    let result = String(text ?? '');
    result = result.replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
        '[REDACTED_PRIVATE_KEY]',
    );
    for (const secret of secretValues) {
        if (typeof secret === 'string' && secret.length > 0) {
            result = result.split(secret).join('[REDACTED]');
        }
    }
    return result;
}

/**
 * Parse dotenv-style KEY=VALUE content safely:
 * - Supports comments (# ...), blank lines, optional leading `export `
 * - Supports single quotes, double quotes (including multiline values & \n/\r/\t/\"/\\ escapes)
 * - Normalizes literal \n escapes for CHROME_SERVICE_ACCOUNT_PRIVATE_KEY
 */
export function parseEnvContent(content) {
    assert(typeof content === 'string', 'Env content must be a string');
    const result = {};
    const len = content.length;
    let index = 0;

    while (index < len) {
        while (index < len && (content[index] === ' ' || content[index] === '\t' || content[index] === '\r' || content[index] === '\n')) {
            index += 1;
        }
        if (index >= len) break;

        if (content[index] === '#') {
            while (index < len && content[index] !== '\n') index += 1;
            continue;
        }

        if (content.startsWith('export', index) && (content[index + 6] === ' ' || content[index + 6] === '\t')) {
            index += 6;
            while (index < len && (content[index] === ' ' || content[index] === '\t')) index += 1;
        }

        const keyStart = index;
        while (index < len && content[index] !== '=' && content[index] !== '\n' && content[index] !== '\r') {
            index += 1;
        }
        const key = content.slice(keyStart, index).trim();
        if (index >= len || content[index] !== '=') {
            throw new Error(`Invalid env line near "${key || '<empty>'}": missing "="`);
        }
        assert(ENV_KEY_PATTERN.test(key), `Invalid environment variable name: "${key}"`);
        index += 1; // skip '='

        while (index < len && (content[index] === ' ' || content[index] === '\t')) index += 1;

        let value = '';
        if (index < len && (content[index] === '"' || content[index] === "'")) {
            const quote = content[index];
            index += 1;
            let closed = false;
            while (index < len) {
                const ch = content[index];
                if (quote === '"' && ch === '\\' && index + 1 < len) {
                    const next = content[index + 1];
                    if (next === 'n') value += '\n';
                    else if (next === 'r') value += '\r';
                    else if (next === 't') value += '\t';
                    else if (next === '"' || next === '\\') value += next;
                    else value += `\\${next}`;
                    index += 2;
                    continue;
                }
                if (ch === quote) {
                    closed = true;
                    index += 1;
                    break;
                }
                value += ch;
                index += 1;
            }
            assert(closed, `Unterminated ${quote === '"' ? 'double' : 'single'}-quoted value for ${key}`);
            while (index < len && content[index] !== '\n') {
                const tail = content[index];
                if (tail === '#') {
                    while (index < len && content[index] !== '\n') index += 1;
                    break;
                }
                if (tail !== ' ' && tail !== '\t' && tail !== '\r') {
                    throw new Error(`Unexpected trailing characters after quoted value for ${key}`);
                }
                index += 1;
            }
        } else {
            const valStart = index;
            while (index < len && content[index] !== '\n' && content[index] !== '\r') {
                if (content[index] === '#' && index > valStart && (content[index - 1] === ' ' || content[index - 1] === '\t')) {
                    const raw = content.slice(valStart, index).trim();
                    while (index < len && content[index] !== '\n') index += 1;
                    value = raw;
                    break;
                }
                index += 1;
                if (index >= len || content[index] === '\n' || content[index] === '\r') {
                    value = content.slice(valStart, index).trim();
                }
            }
        }

        if (key === 'CHROME_SERVICE_ACCOUNT_PRIVATE_KEY') {
            value = normalizePrivateKey(value);
        }
        result[key] = value;
    }

    return result;
}

export function getDefaultEnvSearchPaths({root = ROOT, homeDir = os.homedir()} = {}) {
    return [
        path.join(homeDir, '.config', 'fluentread', 'store-submit.env'),
        path.join(root, '.env.submit'),
    ];
}

export async function loadStoreEnv({
    root = ROOT,
    homeDir = os.homedir(),
    envFile,
    processEnv = process.env,
    targets,
} = {}) {
    let loadedEnvFile = null;
    let fileValues = {};

    if (envFile !== undefined) {
        const resolved = path.resolve(root, expandHomePath(envFile, homeDir));
        assert(existsSync(resolved), `Env file not found: ${resolved}`);
        const info = await lstat(resolved);
        assert(info.isFile(), `Env file must be a regular file: ${resolved}`);
        fileValues = parseEnvContent(await readFile(resolved, 'utf8'));
        loadedEnvFile = resolved;
    } else {
        for (const candidate of getDefaultEnvSearchPaths({root, homeDir})) {
            let info;
            try {
                if (!existsSync(candidate)) continue;
                info = await lstat(candidate);
            } catch (error) {
                if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOENT')) {
                    continue;
                }
                throw error;
            }
            assert(info.isFile(), `Env file must be a regular file: ${candidate}`);
            fileValues = parseEnvContent(await readFile(candidate, 'utf8'));
            loadedEnvFile = candidate;
            break;
        }
    }

    // process.env overrides values from the env file (standard dotenv precedence).
    const merged = {...fileValues};
    for (const [key, value] of Object.entries(processEnv)) {
        if (value !== undefined) {
            merged[key] = key === 'CHROME_SERVICE_ACCOUNT_PRIVATE_KEY' ? normalizePrivateKey(value) : value;
        }
    }

    // Convenience loader: CHROME_SERVICE_ACCOUNT_KEY_FILE=/path/to/service-account.json
    const shouldLoadChromeKeyFile = !Array.isArray(targets) || targets.includes('chrome');
    let serviceAccountKeyFile = null;
    if (shouldLoadChromeKeyFile && nonEmptyString(merged.CHROME_SERVICE_ACCOUNT_KEY_FILE) && !nonEmptyString(merged.CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN)) {
        const rawKeyPath = expandHomePath(merged.CHROME_SERVICE_ACCOUNT_KEY_FILE.trim(), homeDir);
        const keyFromProcessEnv = nonEmptyString(processEnv.CHROME_SERVICE_ACCOUNT_KEY_FILE);
        const baseDir = !keyFromProcessEnv && loadedEnvFile ? path.dirname(loadedEnvFile) : root;
        const resolvedKeyPath = path.isAbsolute(rawKeyPath) ? rawKeyPath : path.resolve(baseDir, rawKeyPath);
        assert(existsSync(resolvedKeyPath), `Chrome service account JSON file not found: ${resolvedKeyPath}`);
        const keyStat = await lstat(resolvedKeyPath);
        assert(keyStat.isFile(), `Chrome service account JSON path must be a regular file: ${resolvedKeyPath}`);

        let parsedKey;
        try {
            parsedKey = JSON.parse(await readFile(resolvedKeyPath, 'utf8'));
        } catch (error) {
            throw new Error(`Failed to parse Chrome service account JSON (${resolvedKeyPath}): ${error instanceof Error ? error.message : String(error)}`);
        }
        assert(parsedKey && typeof parsedKey === 'object' && !Array.isArray(parsedKey),
            `Chrome service account JSON must be an object: ${resolvedKeyPath}`);
        assert(nonEmptyString(parsedKey.client_email),
            `Chrome service account JSON is missing a non-empty "client_email": ${resolvedKeyPath}`);
        assert(nonEmptyString(parsedKey.private_key),
            `Chrome service account JSON is missing a non-empty "private_key": ${resolvedKeyPath}`);

        if (!nonEmptyString(merged.CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL)) {
            merged.CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL = parsedKey.client_email.trim();
        }
        if (!nonEmptyString(merged.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY)) {
            merged.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY = normalizePrivateKey(parsedKey.private_key);
        }
        serviceAccountKeyFile = resolvedKeyPath;
    }

    return {
        env: merged,
        envFile: loadedEnvFile,
        serviceAccountKeyFile,
    };
}

export function detectConfiguredTargets(env = {}) {
    return SUPPORTED_STORE_TARGETS.filter(target =>
        TARGET_CREDENTIAL_SIGNALS[target].some(key => nonEmptyString(env[key])),
    );
}

export function parseStoreSubmitArgs(argv) {
    const opts = {
        tag: undefined,
        targets: undefined,
        envFile: undefined,
        dryRun: false,
        skipSubmitReview: false,
        status: false,
        keepDownloads: false,
        firefoxNotesFile: undefined,
        allowPrerelease: false,
        repository: DEFAULT_REPOSITORY,
        help: false,
    };
    const seen = new Set();

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') {
            return {...opts, help: true};
        }
        if (arg === '--dry-run') {
            opts.dryRun = true;
            continue;
        }
        if (arg === '--skip-submit-review') {
            opts.skipSubmitReview = true;
            continue;
        }
        if (arg === '--status') {
            opts.status = true;
            continue;
        }
        if (arg === '--keep-downloads') {
            opts.keepDownloads = true;
            continue;
        }
        if (arg === '--allow-prerelease') {
            opts.allowPrerelease = true;
            continue;
        }

        const valueFlags = new Set(['--tag', '--targets', '--env-file', '--firefox-notes-file', '--repo']);
        assert(valueFlags.has(arg), `Unknown option: ${arg}`);
        assert(!seen.has(arg), `Duplicate option: ${arg}`);
        seen.add(arg);

        const value = argv[i + 1];
        assert(typeof value === 'string' && value.length > 0 && !value.startsWith('--'), `Missing value for ${arg}`);
        i += 1;

        if (arg === '--tag') {
            opts.tag = value;
        } else if (arg === '--targets') {
            const parsedTargets = value.split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
            assert(parsedTargets.length > 0, `--targets must list at least one target (${SUPPORTED_STORE_TARGETS.join(', ')})`);
            for (const target of parsedTargets) {
                assert(SUPPORTED_STORE_TARGETS.includes(target),
                    `Unsupported store target "${target}". Expected subset of: ${SUPPORTED_STORE_TARGETS.join(', ')}`);
            }
            opts.targets = [...new Set(parsedTargets)];
        } else if (arg === '--env-file') {
            opts.envFile = value;
        } else if (arg === '--firefox-notes-file') {
            opts.firefoxNotesFile = value;
        } else if (arg === '--repo') {
            assert(REPOSITORY_PATTERN.test(value), `Invalid repository "${value}". Expected owner/repo`);
            opts.repository = value;
        }
    }

    if (opts.status && opts.dryRun) {
        throw new Error('--dry-run cannot be combined with --status (publish-extension status does not support dry-run)');
    }

    return opts;
}

export async function resolveReleaseTag({root = ROOT, tag, allowPrerelease = false} = {}) {
    let resolvedTag = tag;
    let source = 'flag';

    if (!resolvedTag) {
        const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
        assert(nonEmptyString(pkg.version), 'package.json is missing a valid version');
        resolvedTag = `v${pkg.version.trim()}`;
        source = 'package.json';
    }

    if (resolvedTag.includes('-') && !allowPrerelease) {
        throw new Error(
            `Refusing prerelease tag "${resolvedTag}" for store submission. Pass --allow-prerelease only if you intentionally want to submit a prerelease build.`,
        );
    }

    const parsed = parseReleaseTag(resolvedTag);
    assert(Boolean(parsed),
        `Invalid release tag "${resolvedTag}". Expected vX.Y.Z (or vX.Y.Z-<preview|alpha|beta|rc>.<N> with --allow-prerelease)`);
    if (parsed.prerelease && !allowPrerelease) {
        throw new Error(
            `Refusing prerelease tag "${resolvedTag}" for store submission. Pass --allow-prerelease only if you intentionally want to submit a prerelease build.`,
        );
    }

    return {...parsed, source};
}

export async function loadEcosystemStoreDefaults({root = ROOT} = {}) {
    const matrixPath = path.join(root, 'scripts/release/ecosystem-compatibility.json');
    const matrix = JSON.parse(await readFile(matrixPath, 'utf8'));
    const chromeIdentity = matrix?.targets?.chrome?.identity;
    const firefoxIdentity = matrix?.targets?.firefox?.identity;
    const thunderbirdIdentity = matrix?.targets?.thunderbird?.identity;
    const firefoxAndroidDeclared = Boolean(matrix?.targets?.firefox?.androidManifestDeclared);
    const firefoxMinGecko = matrix?.targets?.firefox?.minHost?.gecko ?? '140.0';
    const thunderbirdMinGecko = matrix?.targets?.thunderbird?.minHost?.gecko ?? '140.0';
    const nvmrc = matrix?.toolchain?.nvmrc ?? '22.23.4';
    const pnpmEngine = matrix?.toolchain?.pnpmEngine ?? '>=12.18.0';

    assert(nonEmptyString(chromeIdentity), 'ecosystem-compatibility.json is missing targets.chrome.identity');
    assert(nonEmptyString(firefoxIdentity), 'ecosystem-compatibility.json is missing targets.firefox.identity');
    assert(nonEmptyString(thunderbirdIdentity), 'ecosystem-compatibility.json is missing targets.thunderbird.identity');

    return {
        chromeExtensionId: chromeIdentity,
        firefoxExtensionId: firefoxIdentity,
        thunderbirdExtensionId: thunderbirdIdentity,
        firefoxAndroidDeclared,
        firefoxMinGecko,
        thunderbirdMinGecko,
        nvmrc,
        pnpmEngine,
    };
}

export function validateStoreCredentials({targets, env = {}, defaults, statusMode = false}) {
    assert(Array.isArray(targets) && targets.length > 0, 'At least one store target must be selected');
    const errors = [];
    const warnings = [];
    const resolved = {};

    if (statusMode) {
        const unsupported = targets.filter(target => target !== 'chrome');
        if (!targets.includes('chrome')) {
            errors.push(
                `wxt submit status (publish-browser-extension@6.2.0 / publish-extension CLI) only supports Chrome Web Store API v2; cannot query status for: ${unsupported.join(', ')}`,
            );
            return {valid: false, errors, warnings, resolved};
        }
        if (unsupported.length > 0) {
            warnings.push(
                `publish-browser-extension@6.2.0 (publish-extension CLI) status only supports Chrome Web Store API v2; skipping status query for: ${unsupported.join(', ')}`,
            );
        }
    }

    const targetsToValidate = statusMode ? ['chrome'] : targets;

    for (const target of targetsToValidate) {
        if (target === 'chrome') {
            const extensionId = nonEmptyString(env.CHROME_EXTENSION_ID)
                ? env.CHROME_EXTENSION_ID.trim()
                : defaults.chromeExtensionId;
            const requestedApiVersion = nonEmptyString(env.CHROME_API_VERSION) ? env.CHROME_API_VERSION.trim() : '';
            if (requestedApiVersion && requestedApiVersion !== 'v2' && requestedApiVersion !== 'v1.1') {
                errors.push(`chrome: invalid CHROME_API_VERSION "${requestedApiVersion}" (expected "v2" or "v1.1")`);
                continue;
            }

            const hasV2Signal = [
                'CHROME_PUBLISHER_ID',
                'CHROME_SERVICE_ACCOUNT_KEY_FILE',
                'CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL',
                'CHROME_SERVICE_ACCOUNT_PRIVATE_KEY',
                'CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN',
            ].some(key => nonEmptyString(env[key]));
            const hasV1Signal = [
                'CHROME_CLIENT_ID',
                'CHROME_CLIENT_SECRET',
                'CHROME_REFRESH_TOKEN',
            ].some(key => nonEmptyString(env[key]));

            const apiVersion = requestedApiVersion || (hasV2Signal ? 'v2' : hasV1Signal ? 'v1.1' : 'v2');

            if (statusMode && apiVersion !== 'v2') {
                errors.push('chrome: --status requires Chrome Web Store API v2 (CHROME_PUBLISHER_ID + Service Account credentials)');
                continue;
            }

            if (apiVersion === 'v2') {
                const publisherId = nonEmptyString(env.CHROME_PUBLISHER_ID) ? env.CHROME_PUBLISHER_ID.trim() : '';
                const accessToken = nonEmptyString(env.CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN)
                    ? env.CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN.trim()
                    : '';
                const clientEmail = nonEmptyString(env.CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL)
                    ? env.CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL.trim()
                    : '';
                const privateKey = nonEmptyString(env.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY)
                    ? normalizePrivateKey(env.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY)
                    : '';

                const missing = [];
                if (!nonEmptyString(extensionId)) missing.push('CHROME_EXTENSION_ID');
                if (!publisherId) missing.push('CHROME_PUBLISHER_ID');

                if (accessToken && (clientEmail || privateKey)) {
                    errors.push(
                        'chrome: CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN is mutually exclusive with CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL / CHROME_SERVICE_ACCOUNT_PRIVATE_KEY',
                    );
                } else if (!accessToken) {
                    if (!clientEmail) missing.push('CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL (or CHROME_SERVICE_ACCOUNT_KEY_FILE)');
                    if (!privateKey) missing.push('CHROME_SERVICE_ACCOUNT_PRIVATE_KEY (or CHROME_SERVICE_ACCOUNT_KEY_FILE)');
                }

                if (privateKey && (!privateKey.includes('-----BEGIN') || !privateKey.includes('PRIVATE KEY-----'))) {
                    errors.push('chrome: CHROME_SERVICE_ACCOUNT_PRIVATE_KEY does not appear to be a valid PEM private key');
                }
                if (missing.length > 0) {
                    errors.push(`chrome (API v2): missing required credentials: ${missing.join(', ')}`);
                } else if (!errors.some(msg => msg.startsWith('chrome:'))) {
                    resolved.chrome = {
                        apiVersion: 'v2',
                        extensionId,
                        publisherId,
                        ...(accessToken
                            ? {serviceAccountAccessToken: accessToken}
                            : {serviceAccountClientEmail: clientEmail, serviceAccountPrivateKey: privateKey}),
                        ...(nonEmptyString(env.CHROME_PUBLISH_TYPE) ? {publishType: env.CHROME_PUBLISH_TYPE.trim()} : {}),
                        ...(nonEmptyString(env.CHROME_DEPLOY_PERCENTAGE) ? {deployPercentage: env.CHROME_DEPLOY_PERCENTAGE.trim()} : {}),
                        ...(nonEmptyString(env.CHROME_CANCEL_PENDING) ? {cancelPending: env.CHROME_CANCEL_PENDING.trim()} : {}),
                        ...(nonEmptyString(env.CHROME_SKIP_REVIEW) ? {skipReview: env.CHROME_SKIP_REVIEW.trim()} : {}),
                    };
                }
            } else {
                const clientId = nonEmptyString(env.CHROME_CLIENT_ID) ? env.CHROME_CLIENT_ID.trim() : '';
                const clientSecret = nonEmptyString(env.CHROME_CLIENT_SECRET) ? env.CHROME_CLIENT_SECRET.trim() : '';
                const refreshToken = nonEmptyString(env.CHROME_REFRESH_TOKEN) ? env.CHROME_REFRESH_TOKEN.trim() : '';
                const missing = [];
                if (!nonEmptyString(extensionId)) missing.push('CHROME_EXTENSION_ID');
                if (!clientId) missing.push('CHROME_CLIENT_ID');
                if (!clientSecret) missing.push('CHROME_CLIENT_SECRET');
                if (!refreshToken) missing.push('CHROME_REFRESH_TOKEN');
                if (missing.length > 0) {
                    errors.push(`chrome (API v1.1): missing required credentials: ${missing.join(', ')}`);
                } else {
                    warnings.push('chrome: using deprecated Chrome Web Store API v1.1 OAuth credentials; migrate to API v2 Service Account before Q1 2027 (2026-12-10 new-publisher cutoff, 2027-01-12 deprecation headers, 2027-04-06 acknowledgeDeprecation=true required, 2027-06-30 final shutdown).');
                    resolved.chrome = {
                        apiVersion: 'v1.1',
                        extensionId,
                        clientId,
                        clientSecret,
                        refreshToken,
                        ...(nonEmptyString(env.CHROME_PUBLISH_TARGET) ? {publishTarget: env.CHROME_PUBLISH_TARGET.trim()} : {}),
                        ...(nonEmptyString(env.CHROME_DEPLOY_PERCENTAGE) ? {deployPercentage: env.CHROME_DEPLOY_PERCENTAGE.trim()} : {}),
                        ...(nonEmptyString(env.CHROME_REVIEW_EXEMPTION) ? {reviewExemption: env.CHROME_REVIEW_EXEMPTION.trim()} : {}),
                    };
                }
            }
        } else if (target === 'edge') {
            const productId = nonEmptyString(env.EDGE_PRODUCT_ID) ? env.EDGE_PRODUCT_ID.trim() : '';
            const clientId = nonEmptyString(env.EDGE_CLIENT_ID) ? env.EDGE_CLIENT_ID.trim() : '';
            const apiKey = nonEmptyString(env.EDGE_API_KEY) ? env.EDGE_API_KEY.trim() : '';
            const missing = [];
            if (!productId) missing.push('EDGE_PRODUCT_ID');
            if (!clientId) missing.push('EDGE_CLIENT_ID');
            if (!apiKey) missing.push('EDGE_API_KEY');
            if (missing.length > 0) {
                errors.push(`edge: missing required credentials: ${missing.join(', ')}`);
            } else {
                resolved.edge = {productId, clientId, apiKey};
            }
        } else if (target === 'firefox') {
            const extensionId = nonEmptyString(env.FIREFOX_EXTENSION_ID)
                ? env.FIREFOX_EXTENSION_ID.trim()
                : defaults.firefoxExtensionId;
            const jwtIssuer = nonEmptyString(env.FIREFOX_JWT_ISSUER) ? env.FIREFOX_JWT_ISSUER.trim() : '';
            const jwtSecret = nonEmptyString(env.FIREFOX_JWT_SECRET) ? env.FIREFOX_JWT_SECRET.trim() : '';
            const channel = nonEmptyString(env.FIREFOX_CHANNEL) ? env.FIREFOX_CHANNEL.trim() : 'listed';

            const missing = [];
            if (!nonEmptyString(extensionId)) missing.push('FIREFOX_EXTENSION_ID');
            if (!jwtIssuer) missing.push('FIREFOX_JWT_ISSUER');
            if (!jwtSecret) missing.push('FIREFOX_JWT_SECRET');
            if (missing.length > 0) {
                errors.push(`firefox: missing required credentials: ${missing.join(', ')}`);
            }
            if (channel !== 'listed' && channel !== 'unlisted') {
                errors.push(`firefox: invalid FIREFOX_CHANNEL "${channel}" (expected "listed" or "unlisted")`);
            }

            let compatibility = 'firefox';
            if (nonEmptyString(env.FIREFOX_COMPATIBILITY)) {
                const requested = env.FIREFOX_COMPATIBILITY.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
                const invalidCompat = requested.filter(item => item !== 'firefox' && item !== 'android');
                if (invalidCompat.length > 0) {
                    errors.push(`firefox: invalid FIREFOX_COMPATIBILITY entries: ${invalidCompat.join(', ')}`);
                } else if (!defaults.firefoxAndroidDeclared && requested.includes('android')) {
                    errors.push(
                        'firefox: FIREFOX_COMPATIBILITY includes "android", but ecosystem-compatibility.json marks androidManifestDeclared: false',
                    );
                } else if (requested.length > 0) {
                    compatibility = [...new Set(requested)].join(',');
                }
            }
            if (!defaults.firefoxAndroidDeclared) {
                compatibility = 'firefox';
            }

            if (missing.length === 0 && !errors.some(msg => msg.startsWith('firefox:'))) {
                resolved.firefox = {
                    extensionId,
                    jwtIssuer,
                    jwtSecret,
                    channel,
                    compatibility,
                };
            }
        } else if (target === 'thunderbird') {
            const extensionId = nonEmptyString(env.THUNDERBIRD_EXTENSION_ID)
                ? env.THUNDERBIRD_EXTENSION_ID.trim()
                : defaults.thunderbirdExtensionId;
            const jwtIssuer = nonEmptyString(env.THUNDERBIRD_JWT_ISSUER) ? env.THUNDERBIRD_JWT_ISSUER.trim() : '';
            const jwtSecret = nonEmptyString(env.THUNDERBIRD_JWT_SECRET) ? env.THUNDERBIRD_JWT_SECRET.trim() : '';
            const channel = nonEmptyString(env.THUNDERBIRD_CHANNEL) ? env.THUNDERBIRD_CHANNEL.trim() : 'listed';
            const apiBaseUrl = nonEmptyString(env.THUNDERBIRD_API_BASE_URL)
                ? env.THUNDERBIRD_API_BASE_URL.trim().replace(/\/+$/u, '')
                : DEFAULT_THUNDERBIRD_ATN_API_BASE;

            const missing = [];
            if (!nonEmptyString(extensionId)) missing.push('THUNDERBIRD_EXTENSION_ID');
            if (!jwtIssuer) missing.push('THUNDERBIRD_JWT_ISSUER');
            if (!jwtSecret) missing.push('THUNDERBIRD_JWT_SECRET');
            if (missing.length > 0) {
                errors.push(`thunderbird: missing required credentials: ${missing.join(', ')}`);
            }
            if (channel !== 'listed' && channel !== 'unlisted') {
                errors.push(`thunderbird: invalid THUNDERBIRD_CHANNEL "${channel}" (expected "listed" or "unlisted")`);
            }
            try {
                const parsedUrl = new URL(apiBaseUrl);
                if (parsedUrl.protocol !== 'https:') {
                    errors.push(`thunderbird: THUNDERBIRD_API_BASE_URL must use https:// (got ${parsedUrl.protocol})`);
                }
            } catch {
                errors.push(`thunderbird: invalid THUNDERBIRD_API_BASE_URL "${apiBaseUrl}"`);
            }

            if (missing.length === 0 && !errors.some(msg => msg.startsWith('thunderbird:'))) {
                resolved.thunderbird = {
                    extensionId,
                    jwtIssuer,
                    jwtSecret,
                    channel,
                    apiBaseUrl,
                };
            }
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        resolved,
    };
}

export function getRequiredReleaseFiles(productVersion, targets) {
    const files = ['SHA256SUMS.txt', 'release-manifest.json'];
    if (targets.includes('chrome')) files.push(`fluent-read-${productVersion}-chrome.zip`);
    if (targets.includes('edge')) files.push(`fluent-read-${productVersion}-edge.zip`);
    if (targets.includes('firefox')) {
        files.push(`fluent-read-${productVersion}-firefox.zip`);
        files.push(`fluent-read-${productVersion}-sources.zip`);
    }
    if (targets.includes('thunderbird')) {
        files.push(`fluent-read-${productVersion}-thunderbird.xpi`);
    }
    return files;
}

export function parseSha256Sums(content) {
    assert(typeof content === 'string' && content.trim().length > 0, 'SHA256SUMS.txt is empty');
    const entries = new Map();
    for (const rawLine of content.trimEnd().split(/\r?\n/u)) {
        if (!rawLine.trim()) continue;
        const match = SHA256_LINE_PATTERN.exec(rawLine);
        assert(Boolean(match), `Invalid line in SHA256SUMS.txt: "${rawLine}"`);
        const [, digest, fileName] = match;
        assert(!entries.has(fileName), `Duplicate entry in SHA256SUMS.txt: ${fileName}`);
        entries.set(fileName, digest);
    }
    assert(entries.size > 0, 'SHA256SUMS.txt contains no checksum entries');
    return entries;
}

export async function verifyDownloadedReleaseAssets({
    downloadDir,
    expectedTag,
    expectedProductVersion,
    expectedRepository = DEFAULT_REPOSITORY,
    allowPrerelease = false,
    targets,
}) {
    const requiredFiles = getRequiredReleaseFiles(expectedProductVersion, targets);
    const checksumsPath = path.join(downloadDir, 'SHA256SUMS.txt');
    const manifestPath = path.join(downloadDir, 'release-manifest.json');

    for (const fileName of requiredFiles) {
        const filePath = path.join(downloadDir, fileName);
        assert(existsSync(filePath), `Missing downloaded release file: ${fileName}`);
        const info = await lstat(filePath);
        assert(info.isFile() && !info.isSymbolicLink() && info.size > 0,
            `Downloaded release file must be a non-empty regular file: ${fileName}`);
    }

    const checksumEntries = parseSha256Sums(await readFile(checksumsPath, 'utf8'));
    const verifiedDigests = {};
    const verifiedSizes = {};

    // Verify SHA-256 of EVERY downloaded artifact (manifest + all selected ZIPs) against SHA256SUMS.txt.
    for (const fileName of requiredFiles) {
        if (fileName === 'SHA256SUMS.txt') continue;
        const expectedDigest = checksumEntries.get(fileName);
        assert(Boolean(expectedDigest), `Missing checksum entry in SHA256SUMS.txt for ${fileName}`);
        const bytes = await readFile(path.join(downloadDir, fileName));
        const actualDigest = sha256Hex(bytes);
        assert(actualDigest === expectedDigest,
            `SHA-256 mismatch for ${fileName}: expected ${expectedDigest}, actual ${actualDigest}`);
        verifiedDigests[fileName] = actualDigest;
        verifiedSizes[fileName] = bytes.length;
    }

    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert(manifest && typeof manifest === 'object' && !Array.isArray(manifest),
        'release-manifest.json must be a JSON object');
    assert(manifest.schemaVersion === 1,
        `Unsupported release-manifest.json schemaVersion: ${JSON.stringify(manifest.schemaVersion)}`);
    assert(manifest.tag === expectedTag,
        `release-manifest.json tag mismatch: expected ${expectedTag}, actual ${JSON.stringify(manifest.tag)}`);
    assert(manifest.productVersion === expectedProductVersion,
        `release-manifest.json productVersion mismatch: expected ${expectedProductVersion}, actual ${JSON.stringify(manifest.productVersion)}`);
    assert(manifest.repository === expectedRepository,
        `release-manifest.json repository mismatch: expected ${expectedRepository}, actual ${JSON.stringify(manifest.repository)}`);
    assert(typeof manifest.prerelease === 'boolean',
        `release-manifest.json missing boolean prerelease flag: ${JSON.stringify(manifest.prerelease)}`);
    if (!allowPrerelease) {
        assert(manifest.prerelease === false,
            `Refusing to submit prerelease manifest for ${expectedTag} (manifest.prerelease === true). Pass --allow-prerelease to override.`);
    }
    assert(Array.isArray(manifest.assets) && manifest.assets.length > 0,
        'release-manifest.json contains no assets');

    const assetMap = new Map(manifest.assets.map(asset => [asset.name, asset]));
    const zipChecks = [];
    if (targets.includes('chrome')) {
        zipChecks.push({target: 'chrome', fileName: `fluent-read-${expectedProductVersion}-chrome.zip`});
    }
    if (targets.includes('edge')) {
        zipChecks.push({target: 'edge', fileName: `fluent-read-${expectedProductVersion}-edge.zip`});
    }
    if (targets.includes('firefox')) {
        zipChecks.push({target: 'firefox', fileName: `fluent-read-${expectedProductVersion}-firefox.zip`});
        zipChecks.push({target: 'firefox', fileName: `fluent-read-${expectedProductVersion}-sources.zip`});
    }
    if (targets.includes('thunderbird')) {
        zipChecks.push({target: 'thunderbird', fileName: `fluent-read-${expectedProductVersion}-thunderbird.xpi`});
    }

    for (const {target, fileName} of zipChecks) {
        const entry = assetMap.get(fileName);
        assert(Boolean(entry), `release-manifest.json is missing expected ${target} asset: ${fileName}`);
        assert(entry.target === target,
            `release-manifest.json target mismatch for ${fileName}: expected ${target}, actual ${entry.target}`);
        assert(entry.version === expectedProductVersion,
            `release-manifest.json version mismatch for ${fileName}: expected ${expectedProductVersion}, actual ${entry.version}`);
        assert(entry.sha256 === verifiedDigests[fileName],
            `release-manifest.json sha256 mismatch for ${fileName}`);
        assert(entry.bytes === verifiedSizes[fileName],
            `release-manifest.json byte length mismatch for ${fileName}: expected ${entry.bytes}, actual ${verifiedSizes[fileName]}`);
    }

    const files = {};
    if (targets.includes('chrome')) files.chromeZip = path.join(downloadDir, `fluent-read-${expectedProductVersion}-chrome.zip`);
    if (targets.includes('edge')) files.edgeZip = path.join(downloadDir, `fluent-read-${expectedProductVersion}-edge.zip`);
    if (targets.includes('firefox')) {
        files.firefoxZip = path.join(downloadDir, `fluent-read-${expectedProductVersion}-firefox.zip`);
        files.firefoxSourcesZip = path.join(downloadDir, `fluent-read-${expectedProductVersion}-sources.zip`);
    }
    if (targets.includes('thunderbird')) {
        files.thunderbirdXpi = path.join(downloadDir, `fluent-read-${expectedProductVersion}-thunderbird.xpi`);
    }

    return {
        manifest,
        files,
        digests: verifiedDigests,
    };
}

export async function prepareFirefoxAmoMetadata({
    root = ROOT,
    homeDir = os.homedir(),
    downloadDir,
    firefoxNotesFile,
    env = {},
    defaults,
}) {
    const providedPath = nonEmptyString(firefoxNotesFile)
        ? firefoxNotesFile.trim()
        : nonEmptyString(env.FIREFOX_AMO_METADATA_FILE)
            ? env.FIREFOX_AMO_METADATA_FILE.trim()
            : null;

    if (providedPath) {
        const resolvedPath = path.resolve(root, expandHomePath(providedPath, homeDir));
        assert(existsSync(resolvedPath), `Firefox notes/metadata file not found: ${resolvedPath}`);
        const info = await lstat(resolvedPath);
        assert(info.isFile() && info.size > 0, `Firefox notes/metadata file must be a non-empty regular file: ${resolvedPath}`);

        if (resolvedPath.toLowerCase().endsWith('.json')) {
            const parsed = JSON.parse(await readFile(resolvedPath, 'utf8'));
            assert(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed),
                `Firefox AMO metadata JSON must be an object: ${resolvedPath}`);
            if (parsed.version !== undefined) {
                assert(parsed.version !== null && typeof parsed.version === 'object' && !Array.isArray(parsed.version),
                    `Firefox AMO metadata JSON "version" field must be an object: ${resolvedPath}`);
            }
            return resolvedPath;
        }

        const notesText = (await readFile(resolvedPath, 'utf8')).trim();
        assert(notesText.length > 0, `Firefox review notes file is empty: ${resolvedPath}`);
        const generatedPath = path.join(downloadDir, 'firefox-amo-metadata.json');
        await writeFile(generatedPath, `${JSON.stringify({version: {approval_notes: notesText}}, null, 2)}\n`, 'utf8');
        return generatedPath;
    }

    const defaultNotes = [
        'Source reproduction instructions are documented in scripts/amo/README.md inside the attached sources ZIP.',
        `Toolchain: Node.js ${defaults.nvmrc} (.nvmrc) and pnpm (${defaults.pnpmEngine}, pinned in package.json).`,
        'Build commands from the extracted sources ZIP root:',
        '  pnpm install --frozen-lockfile',
        '  npm run build-for-amo',
        'Output directory: .output/firefox-mv2',
        `Target compatibility: Firefox Desktop >= ${defaults.firefoxMinGecko} (gecko_android is intentionally omitted).`,
    ].join('\n');
    const generatedPath = path.join(downloadDir, 'firefox-amo-metadata.json');
    await writeFile(generatedPath, `${JSON.stringify({version: {approval_notes: defaultNotes}}, null, 2)}\n`, 'utf8');
    return generatedPath;
}

export function buildWxtSubmitInvocation({
    root = ROOT,
    baseEnv = process.env,
    targets,
    credentials,
    files = {},
    firefoxAmoMetadataPath,
    dryRun = false,
    skipSubmitReview = false,
    statusMode = false,
}) {
    const binName = process.platform === 'win32' ? 'wxt.cmd' : 'wxt';
    const command = path.join(root, 'node_modules', '.bin', binName);

    // Strip any ambient store variables from inherited process.env so unselected stores or stale values never leak.
    const childEnv = {};
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) continue;
        if (key === 'DRY_RUN' || STORE_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) continue;
        childEnv[key] = value;
    }
    // Explicitly blank all *_ZIP and DRY_RUN vars so publish-extension's auto `.env.submit` loader (which uses ??=)
    // cannot accidentally activate an unselected store from a repo-local `.env.submit`.
    childEnv.CHROME_ZIP = '';
    childEnv.EDGE_ZIP = '';
    childEnv.FIREFOX_ZIP = '';
    childEnv.OPERA_ZIP = '';
    childEnv.DRY_RUN = dryRun ? 'true' : 'false';

    const args = ['submit'];
    if (statusMode) {
        const chrome = credentials.chrome;
        assert(chrome && chrome.apiVersion === 'v2', 'Status mode requires validated Chrome API v2 credentials');
        args.push(
            'status',
            '--chrome-api-version', 'v2',
            '--chrome-extension-id', chrome.extensionId,
            '--chrome-publisher-id', chrome.publisherId,
        );
        childEnv.CHROME_API_VERSION = 'v2';
        childEnv.CHROME_EXTENSION_ID = chrome.extensionId;
        childEnv.CHROME_PUBLISHER_ID = chrome.publisherId;
        if (chrome.serviceAccountAccessToken) {
            childEnv.CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN = chrome.serviceAccountAccessToken;
        } else {
            childEnv.CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL = chrome.serviceAccountClientEmail;
            childEnv.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY = chrome.serviceAccountPrivateKey;
        }
        return {command, args, env: childEnv};
    }

    if (dryRun) {
        args.push('--dry-run');
    }

    if (targets.includes('chrome')) {
        const chrome = credentials.chrome;
        assert(chrome && nonEmptyString(files.chromeZip), 'Missing validated Chrome credentials or ZIP path');
        args.push(
            '--chrome-api-version', chrome.apiVersion,
            '--chrome-extension-id', chrome.extensionId,
            '--chrome-zip', files.chromeZip,
        );
        if (chrome.apiVersion === 'v2') {
            args.push('--chrome-publisher-id', chrome.publisherId);
            if (chrome.publishType) args.push('--chrome-publish-type', chrome.publishType);
            if (chrome.deployPercentage) args.push('--chrome-deploy-percentage', chrome.deployPercentage);
            if (chrome.cancelPending) args.push('--chrome-cancel-pending', chrome.cancelPending);
            if (chrome.skipReview) args.push('--chrome-skip-review', chrome.skipReview);
            if (chrome.serviceAccountAccessToken) {
                childEnv.CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN = chrome.serviceAccountAccessToken;
            } else {
                childEnv.CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL = chrome.serviceAccountClientEmail;
                childEnv.CHROME_SERVICE_ACCOUNT_PRIVATE_KEY = chrome.serviceAccountPrivateKey;
            }
        } else {
            // Chrome Web Store API v1 shutdown schedule (developer.chrome.com/docs/webstore/api/migration, Dec 2026):
            // - 2026-12-10: new-publisher cutoff (403 Forbidden for newly registered publishers)
            // - 2027-01-12: direct notice + HTTP Deprecation / Sunset headers
            // - 2027-04-06: acknowledgeDeprecation=true required on all v1 requests
            // - 2027-06-30: final shutdown (404 Not Found on all v1 publisher endpoints)
            // Migrate remaining OAuth v1.1 workflows to API v2 Service Account before 2027 Q1.
            if (chrome.publishTarget) args.push('--chrome-publish-target', chrome.publishTarget);
            if (chrome.deployPercentage) args.push('--chrome-deploy-percentage', chrome.deployPercentage);
            if (chrome.reviewExemption) args.push('--chrome-review-exemption', chrome.reviewExemption);
            childEnv.CHROME_CLIENT_ID = chrome.clientId;
            childEnv.CHROME_CLIENT_SECRET = chrome.clientSecret;
            childEnv.CHROME_REFRESH_TOKEN = chrome.refreshToken;
        }
        if (skipSubmitReview) {
            args.push('--chrome-skip-submit-review');
        }
    }

    if (targets.includes('edge')) {
        const edge = credentials.edge;
        assert(edge && nonEmptyString(files.edgeZip), 'Missing validated Edge credentials or ZIP path');
        args.push(
            '--edge-product-id', edge.productId,
            '--edge-zip', files.edgeZip,
        );
        if (skipSubmitReview) {
            args.push('--edge-skip-submit-review');
        }
        childEnv.EDGE_CLIENT_ID = edge.clientId;
        childEnv.EDGE_API_KEY = edge.apiKey;
    }

    if (targets.includes('firefox')) {
        const firefox = credentials.firefox;
        assert(firefox && nonEmptyString(files.firefoxZip) && nonEmptyString(files.firefoxSourcesZip),
            'Missing validated Firefox credentials or ZIP paths');
        // publish-browser-extension@6.2.0 strips leading/trailing `{}` from GUIDs,
        // causing AMO API v5 to 404. Percent-encoding braced GUIDs preserves them in the path.
        const cliFirefoxExtensionId = firefox.extensionId.startsWith('{') && firefox.extensionId.endsWith('}')
            ? encodeURIComponent(firefox.extensionId)
            : firefox.extensionId;
        args.push(
            '--firefox-extension-id', cliFirefoxExtensionId,
            '--firefox-zip', files.firefoxZip,
            '--firefox-sources-zip', files.firefoxSourcesZip,
            '--firefox-compatibility', firefox.compatibility,
            '--firefox-channel', firefox.channel,
        );
        if (nonEmptyString(firefoxAmoMetadataPath)) {
            args.push('--firefox-amo-metadata-file', firefoxAmoMetadataPath);
        }
        if (skipSubmitReview) {
            args.push('--firefox-skip-submit-review');
        }
        childEnv.FIREFOX_JWT_ISSUER = firefox.jwtIssuer;
        childEnv.FIREFOX_JWT_SECRET = firefox.jwtSecret;
    }

    return {command, args, env: childEnv};
}

function base64UrlEncode(input) {
    return Buffer.from(input).toString('base64url');
}

/**
 * Create an HS256 JWT token compatible with Mozilla AMO / Thunderbird ATN v5 API.
 */
export function createAmoJwtToken({
    issuer,
    secret,
    nowSeconds = Math.floor(Date.now() / 1000),
    ttlSeconds = 300,
    jti = randomBytes(16).toString('hex'),
}) {
    assert(nonEmptyString(issuer), 'AMO/ATN JWT issuer is required');
    assert(nonEmptyString(secret), 'AMO/ATN JWT secret is required');
    assert(Number.isFinite(ttlSeconds) && ttlSeconds > 0 && ttlSeconds <= 300,
        'AMO/ATN JWT ttlSeconds must be between 1 and 300');
    const header = base64UrlEncode(JSON.stringify({alg: 'HS256', typ: 'JWT'}));
    const payload = base64UrlEncode(JSON.stringify({
        iss: issuer.trim(),
        jti,
        iat: nowSeconds,
        exp: nowSeconds + Math.floor(ttlSeconds),
    }));
    const signingInput = `${header}.${payload}`;
    const signature = createHmac('sha256', secret.trim()).update(signingInput).digest('base64url');
    return `${signingInput}.${signature}`;
}

function createGoogleServiceAccountJwt({clientEmail, privateKey, scope, nowSeconds = Math.floor(Date.now() / 1000)}) {
    const header = base64UrlEncode(JSON.stringify({alg: 'RS256', typ: 'JWT'}));
    const payload = base64UrlEncode(JSON.stringify({
        iss: clientEmail,
        scope,
        aud: 'https://oauth2.googleapis.com/token',
        iat: nowSeconds,
        exp: nowSeconds + 3600,
    }));
    const signingInput = `${header}.${payload}`;
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(privateKey).toString('base64url');
    return `${signingInput}.${signature}`;
}

export function normalizeStoreReviewState(rawStatus) {
    const normalized = String(rawStatus ?? '').trim().toLowerCase();
    if (!normalized) return 'unknown';
    if (['published', 'public', 'approved', 'succeeded', 'complete', 'completed', 'active'].includes(normalized)) {
        return 'published';
    }
    if (['rejected', 'disabled', 'failed', 'taken_down', 'takedown'].includes(normalized)) {
        return 'rejected';
    }
    if (['action_required', 'needs_attention', 'cancelled', 'canceled', 'suspended'].includes(normalized)) {
        return 'action_required';
    }
    if (['pending', 'pending_review', 'in_review', 'inprogress', 'in_progress', 'awaiting_review', 'nominated', 'unreviewed', 'submitted'].includes(normalized)) {
        return 'pending';
    }
    if (['draft', 'incomplete', 'staged', 'ready_to_publish'].includes(normalized)) {
        return 'draft';
    }
    return 'unknown';
}

export async function submitThunderbirdAtn({
    credentials,
    xpiPath,
    productVersion,
    dryRun = false,
    skipSubmitReview = false,
    approvalNotes,
    fetchImpl = globalThis.fetch,
    maxPollAttempts = 20,
    pollIntervalMs = 2000,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
    assert(credentials && nonEmptyString(credentials.extensionId) && nonEmptyString(credentials.jwtIssuer) && nonEmptyString(credentials.jwtSecret),
        'Missing validated Thunderbird ATN credentials');
    assert(nonEmptyString(xpiPath) && existsSync(xpiPath), `Thunderbird XPI file not found: ${xpiPath}`);
    const info = await lstat(xpiPath);
    assert(info.isFile() && info.size > 0, `Thunderbird XPI must be a non-empty regular file: ${xpiPath}`);

    const apiBaseUrl = (credentials.apiBaseUrl || DEFAULT_THUNDERBIRD_ATN_API_BASE).replace(/\/+$/u, '');
    const encodedAddonId = encodeURIComponent(credentials.extensionId);
    const uploadEndpoint = `${apiBaseUrl}/addons/upload/`;
    const versionEndpoint = `${apiBaseUrl}/addons/addon/${encodedAddonId}/versions/`;
    const channel = credentials.channel || 'listed';
    const token = createAmoJwtToken({issuer: credentials.jwtIssuer, secret: credentials.jwtSecret});

    if (dryRun) {
        return {
            target: 'thunderbird',
            dryRun: true,
            skipSubmitReview: Boolean(skipSubmitReview),
            extensionId: credentials.extensionId,
            productVersion: productVersion ?? null,
            channel,
            xpiPath,
            uploadEndpoint,
            versionEndpoint,
            submitted: false,
        };
    }

    assert(typeof fetchImpl === 'function', 'fetch implementation is required for Thunderbird ATN upload');
    const xpiBytes = await readFile(xpiPath);
    const form = new FormData();
    form.append('upload', new Blob([xpiBytes], {type: 'application/x-xpinstall'}), path.basename(xpiPath));
    form.append('channel', channel);

    const uploadResponse = await fetchImpl(uploadEndpoint, {
        method: 'POST',
        headers: {Authorization: `JWT ${token}`},
        body: form,
    });
    if (!uploadResponse.ok) {
        const detail = await uploadResponse.text().catch(() => '');
        throw new Error(`Thunderbird ATN upload failed (${uploadResponse.status}): ${detail.slice(0, 300)}`);
    }
    const uploadData = await uploadResponse.json();
    const uploadUuid = uploadData?.uuid;
    assert(nonEmptyString(uploadUuid), 'Thunderbird ATN upload response did not include an upload uuid');

    let validation = uploadData;
    for (let attempt = 0; attempt < maxPollAttempts && !validation.processed; attempt += 1) {
        if (pollIntervalMs > 0) await sleep(pollIntervalMs);
        const pollToken = createAmoJwtToken({issuer: credentials.jwtIssuer, secret: credentials.jwtSecret});
        const pollResponse = await fetchImpl(`${uploadEndpoint}${encodeURIComponent(uploadUuid)}/`, {
            method: 'GET',
            headers: {Authorization: `JWT ${pollToken}`},
        });
        if (!pollResponse.ok) {
            const detail = await pollResponse.text().catch(() => '');
            throw new Error(`Thunderbird ATN validation poll failed (${pollResponse.status}): ${detail.slice(0, 300)}`);
        }
        validation = await pollResponse.json();
    }

    assert(validation.processed === true, `Thunderbird ATN upload ${uploadUuid} did not finish processing in time`);
    assert(validation.valid === true, `Thunderbird ATN validation failed for upload ${uploadUuid}`);

    if (skipSubmitReview) {
        return {
            target: 'thunderbird',
            dryRun: false,
            skipSubmitReview: true,
            extensionId: credentials.extensionId,
            productVersion: productVersion ?? null,
            channel,
            uploadUuid,
            submitted: false,
        };
    }

    const versionToken = createAmoJwtToken({issuer: credentials.jwtIssuer, secret: credentials.jwtSecret});
    const versionPayload = {
        upload: uploadUuid,
        compatibility: ['thunderbird'],
        ...(nonEmptyString(approvalNotes) ? {approval_notes: approvalNotes.trim()} : {}),
    };
    const versionResponse = await fetchImpl(versionEndpoint, {
        method: 'POST',
        headers: {
            Authorization: `JWT ${versionToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(versionPayload),
    });
    if (!versionResponse.ok) {
        const detail = await versionResponse.text().catch(() => '');
        throw new Error(`Thunderbird ATN version submission failed (${versionResponse.status}): ${detail.slice(0, 300)}`);
    }
    const createdVersion = await versionResponse.json();
    return {
        target: 'thunderbird',
        dryRun: false,
        skipSubmitReview: false,
        extensionId: credentials.extensionId,
        productVersion: productVersion ?? createdVersion?.version ?? null,
        channel,
        uploadUuid,
        versionId: createdVersion?.id ?? null,
        submitted: true,
    };
}

/**
 * Query latest review/publication status for Firefox AMO or Thunderbird ATN via v5 JWT API.
 */
export async function queryAmoAddonStatus({
    target = 'firefox',
    extensionId,
    jwtIssuer,
    jwtSecret,
    apiBaseUrl,
    fetchImpl = globalThis.fetch,
} = {}) {
    assert(target === 'firefox' || target === 'thunderbird', `Unsupported AMO/ATN target: ${target}`);
    assert(nonEmptyString(extensionId), `${target}: extensionId is required`);
    assert(nonEmptyString(jwtIssuer) && nonEmptyString(jwtSecret), `${target}: JWT issuer and secret are required`);
    assert(typeof fetchImpl === 'function', `${target}: fetch implementation is required`);

    const resolvedBase = (apiBaseUrl || (target === 'thunderbird' ? DEFAULT_THUNDERBIRD_ATN_API_BASE : DEFAULT_FIREFOX_AMO_API_BASE)).replace(/\/+$/u, '');
    const token = createAmoJwtToken({issuer: jwtIssuer, secret: jwtSecret});
    const url = `${resolvedBase}/addons/addon/${encodeURIComponent(extensionId)}/versions/?page_size=1`;
    const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
            Authorization: `JWT ${token}`,
            Accept: 'application/json',
        },
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`${target} status query failed (${response.status}): ${detail.slice(0, 240)}`);
    }
    const data = await response.json();
    const latest = Array.isArray(data?.results) ? data.results[0] : data;
    const rawStatus = latest?.file?.status ?? latest?.status ?? 'unknown';
    return {
        target,
        extensionId,
        version: latest?.version ?? null,
        channel: latest?.channel ?? null,
        rawStatus: String(rawStatus),
        state: normalizeStoreReviewState(rawStatus),
        reviewedAt: latest?.reviewed ?? null,
        url: latest?.edit_url ?? latest?.url ?? null,
    };
}

/**
 * Query Edge Add-ons Partner Center v1.1 submission or operation status.
 */
export async function queryEdgeSubmissionStatus({
    productId,
    clientId,
    apiKey,
    operationId,
    apiBaseUrl = DEFAULT_EDGE_ADDONS_API_BASE,
    fetchImpl = globalThis.fetch,
} = {}) {
    assert(nonEmptyString(productId) && nonEmptyString(clientId) && nonEmptyString(apiKey),
        'edge: productId, clientId, and apiKey are required');
    assert(typeof fetchImpl === 'function', 'edge: fetch implementation is required');

    const base = apiBaseUrl.replace(/\/+$/u, '');
    const encodedProduct = encodeURIComponent(productId);
    const url = nonEmptyString(operationId)
        ? `${base}/products/${encodedProduct}/submissions/operations/${encodeURIComponent(operationId.trim())}`
        : `${base}/products/${encodedProduct}/submissions/draft/package/operations/latest`;

    const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
            Authorization: `ApiKey ${apiKey}`,
            'X-ClientID': clientId,
            Accept: 'application/json',
        },
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`edge status query failed (${response.status}): ${detail.slice(0, 240)}`);
    }
    const data = await response.json();
    const rawStatus = data?.status ?? data?.submissionStatus ?? 'unknown';
    return {
        target: 'edge',
        extensionId: productId,
        version: data?.version ?? data?.packageVersion ?? null,
        rawStatus: String(rawStatus),
        state: normalizeStoreReviewState(rawStatus),
        message: data?.message ?? null,
        operationId: data?.id ?? operationId ?? null,
    };
}

/**
 * Query Chrome Web Store API v2 item review/publication status.
 */
export async function queryChromeStoreStatus({
    extensionId,
    publisherId,
    serviceAccountAccessToken,
    serviceAccountClientEmail,
    serviceAccountPrivateKey,
    apiBaseUrl = DEFAULT_CHROME_WEBSTORE_API_BASE,
    fetchImpl = globalThis.fetch,
} = {}) {
    assert(nonEmptyString(extensionId) && nonEmptyString(publisherId),
        'chrome: extensionId and publisherId are required');
    assert(typeof fetchImpl === 'function', 'chrome: fetch implementation is required');

    let bearerToken = nonEmptyString(serviceAccountAccessToken) ? serviceAccountAccessToken.trim() : '';
    if (!bearerToken) {
        assert(nonEmptyString(serviceAccountClientEmail) && nonEmptyString(serviceAccountPrivateKey),
            'chrome: serviceAccountAccessToken or serviceAccountClientEmail + serviceAccountPrivateKey required');
        const assertion = createGoogleServiceAccountJwt({
            clientEmail: serviceAccountClientEmail.trim(),
            privateKey: normalizePrivateKey(serviceAccountPrivateKey),
            scope: 'https://www.googleapis.com/auth/chromewebstore',
        });
        const tokenResp = await fetchImpl('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion,
            }).toString(),
        });
        if (!tokenResp.ok) {
            const detail = await tokenResp.text().catch(() => '');
            throw new Error(`chrome OAuth token exchange failed (${tokenResp.status}): ${detail.slice(0, 240)}`);
        }
        const tokenJson = await tokenResp.json();
        bearerToken = tokenJson?.access_token ?? '';
        assert(nonEmptyString(bearerToken), 'chrome OAuth token exchange returned empty access_token');
    }

    const base = apiBaseUrl.replace(/\/+$/u, '');
    const url = `${base}/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:fetchStatus`;
    const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${bearerToken}`,
            Accept: 'application/json',
        },
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`chrome status query failed (${response.status}): ${detail.slice(0, 240)}`);
    }
    const data = await response.json();
    const submittedState = data?.submittedItemRevisionStatus?.state;
    const publishedState = data?.publishedItemRevisionStatus?.state;
    const rawStatus = submittedState ?? publishedState ?? data?.state ?? 'unknown';
    const submittedVersion = data?.submittedItemRevisionStatus?.distributionChannels?.[0]?.crxVersion
        ?? data?.publishedItemRevisionStatus?.distributionChannels?.[0]?.crxVersion
        ?? data?.crxVersion
        ?? null;
    return {
        target: 'chrome',
        extensionId,
        publisherId,
        version: submittedVersion,
        rawStatus: String(rawStatus),
        state: normalizeStoreReviewState(rawStatus),
        takenDown: Boolean(data?.takenDown),
        warned: Boolean(data?.warned),
    };
}

function defaultSpawn(command, args, options) {
    return spawnSync(command, args, {
        shell: false,
        stdio: 'inherit',
        ...options,
    });
}

export async function runStoreSubmission(rawOptions = {}, {
    root = ROOT,
    homeDir = os.homedir(),
    processEnv = process.env,
    runCommand = defaultSpawn,
    fetchImpl = globalThis.fetch,
    log = message => console.log(message),
    warn = message => console.warn(message),
} = {}) {
    const opts = {
        tag: rawOptions.tag,
        targets: rawOptions.targets,
        envFile: rawOptions.envFile,
        dryRun: Boolean(rawOptions.dryRun),
        skipSubmitReview: Boolean(rawOptions.skipSubmitReview),
        status: Boolean(rawOptions.status),
        keepDownloads: Boolean(rawOptions.keepDownloads),
        firefoxNotesFile: rawOptions.firefoxNotesFile,
        allowPrerelease: Boolean(rawOptions.allowPrerelease),
        repository: rawOptions.repository ?? DEFAULT_REPOSITORY,
    };

    if (opts.status && opts.dryRun) {
        throw new Error('--dry-run cannot be combined with --status (publish-extension status does not support dry-run)');
    }

    const defaults = await loadEcosystemStoreDefaults({root});
    const loaded = await loadStoreEnv({
        root,
        homeDir,
        envFile: opts.envFile,
        processEnv,
        targets: opts.targets,
    });
    const secretValues = collectSecretValues(loaded.env);

    try {
        let selectedTargets = opts.targets;
        if (!selectedTargets) {
            if (opts.status) {
                selectedTargets = ['chrome'];
            } else {
                selectedTargets = detectConfiguredTargets(loaded.env);
                if (selectedTargets.length === 0) {
                    const searched = getDefaultEnvSearchPaths({root, homeDir}).join(', ');
                    throw new Error(
                        `No store credentials found. Configure ~/.config/fluentread/store-submit.env (see scripts/release/store-submit.env.example) or pass --env-file. Searched: ${searched}`,
                    );
                }
            }
        }

        const credentialCheck = validateStoreCredentials({
            targets: selectedTargets,
            env: loaded.env,
            defaults,
            statusMode: opts.status,
        });
        for (const warning of credentialCheck.warnings) {
            warn(`[store-submit] Warning: ${warning}`);
        }
        if (!credentialCheck.valid) {
            throw new Error(`Store credential validation failed:\n- ${credentialCheck.errors.join('\n- ')}`);
        }

        if (loaded.envFile) {
            log(`[store-submit] Loaded credentials from ${loaded.envFile}`);
        } else {
            log('[store-submit] Using credentials from process environment');
        }
        if (loaded.serviceAccountKeyFile) {
            log(`[store-submit] Loaded Chrome service account key from ${loaded.serviceAccountKeyFile}`);
        }

        if (opts.status) {
            const invocation = buildWxtSubmitInvocation({
                root,
                baseEnv: processEnv,
                targets: ['chrome'],
                credentials: credentialCheck.resolved,
                statusMode: true,
            });
            log(`[store-submit] Running: ${redactSecrets(`${invocation.command} ${invocation.args.join(' ')}`, secretValues)}`);
            const result = runCommand(invocation.command, invocation.args, {
                cwd: root,
                env: invocation.env,
            });
            if (result?.error) throw result.error;
            assert(result && result.status === 0,
                `wxt submit status failed with exit code ${result?.status ?? 'unknown'}`);
            return {
                mode: 'status',
                targets: ['chrome'],
                envFile: loaded.envFile,
                command: invocation.command,
                args: invocation.args,
            };
        }

        const resolvedTag = await resolveReleaseTag({
            root,
            tag: opts.tag,
            allowPrerelease: opts.allowPrerelease,
        });
        log(`[store-submit] Resolved release tag: ${resolvedTag.tag} (source: ${resolvedTag.source}, version: ${resolvedTag.productVersion})`);
        log(`[store-submit] Selected targets: ${selectedTargets.join(', ')}${opts.dryRun ? ' [dry-run]' : ''}${opts.skipSubmitReview ? ' [skip-submit-review]' : ''}`);

        const reportsReleaseDir = path.join(root, 'reports', 'release');
        await mkdir(reportsReleaseDir, {recursive: true});
        const downloadDir = await mkdtemp(path.join(reportsReleaseDir, `store-submit-${resolvedTag.tag}-${process.pid}-`));

        try {
            const requiredFiles = getRequiredReleaseFiles(resolvedTag.productVersion, selectedTargets);
            const ghArgs = [
                'release', 'download', resolvedTag.tag,
                '--repo', opts.repository,
                '--dir', downloadDir,
                '--clobber',
                ...requiredFiles.flatMap(fileName => ['--pattern', fileName]),
            ];
            log(`[store-submit] Downloading ${requiredFiles.length} release files from ${opts.repository}@${resolvedTag.tag} into ${downloadDir}`);
            const ghResult = runCommand('gh', ghArgs, {
                cwd: root,
                env: {...processEnv, GH_PROMPT_DISABLED: '1'},
            });
            if (ghResult?.error) throw ghResult.error;
            assert(ghResult && ghResult.status === 0,
                `gh release download failed with exit code ${ghResult?.status ?? 'unknown'} for ${opts.repository}@${resolvedTag.tag}`);

            const verified = await verifyDownloadedReleaseAssets({
                downloadDir,
                expectedTag: resolvedTag.tag,
                expectedProductVersion: resolvedTag.productVersion,
                expectedRepository: opts.repository,
                allowPrerelease: opts.allowPrerelease,
                targets: selectedTargets,
            });
            log(`[store-submit] Verified release-manifest.json and SHA-256 digests for ${Object.keys(verified.digests).length} files`);

            let firefoxAmoMetadataPath;
            if (selectedTargets.includes('firefox')) {
                firefoxAmoMetadataPath = await prepareFirefoxAmoMetadata({
                    root,
                    homeDir,
                    downloadDir,
                    firefoxNotesFile: opts.firefoxNotesFile,
                    env: loaded.env,
                    defaults,
                });
            }

            const wxtTargets = selectedTargets.filter(target => target !== 'thunderbird');
            let invocation = null;
            if (wxtTargets.length > 0) {
                invocation = buildWxtSubmitInvocation({
                    root,
                    baseEnv: processEnv,
                    targets: wxtTargets,
                    credentials: credentialCheck.resolved,
                    files: verified.files,
                    firefoxAmoMetadataPath,
                    dryRun: opts.dryRun,
                    skipSubmitReview: opts.skipSubmitReview,
                    statusMode: false,
                });
                log(`[store-submit] Running: ${redactSecrets(`${invocation.command} ${invocation.args.join(' ')}`, secretValues)}`);
                const submitResult = runCommand(invocation.command, invocation.args, {
                    cwd: root,
                    env: invocation.env,
                });
                if (submitResult?.error) throw submitResult.error;
                assert(submitResult && submitResult.status === 0,
                    `wxt submit failed with exit code ${submitResult?.status ?? 'unknown'}`);
            }

            let thunderbirdResult = null;
            if (selectedTargets.includes('thunderbird')) {
                log(`[store-submit] Submitting Thunderbird ATN (${credentialCheck.resolved.thunderbird.extensionId})${opts.dryRun ? ' [dry-run]' : ''}`);
                thunderbirdResult = await submitThunderbirdAtn({
                    credentials: credentialCheck.resolved.thunderbird,
                    xpiPath: verified.files.thunderbirdXpi,
                    productVersion: resolvedTag.productVersion,
                    dryRun: opts.dryRun,
                    skipSubmitReview: opts.skipSubmitReview,
                    fetchImpl,
                });
            }

            return {
                mode: 'submit',
                tag: resolvedTag.tag,
                productVersion: resolvedTag.productVersion,
                targets: selectedTargets,
                dryRun: opts.dryRun,
                skipSubmitReview: opts.skipSubmitReview,
                envFile: loaded.envFile,
                downloadDir: opts.keepDownloads ? downloadDir : null,
                digests: verified.digests,
                command: invocation?.command ?? null,
                args: invocation?.args ?? [],
                ...(thunderbirdResult ? {thunderbird: thunderbirdResult} : {}),
            };
        } finally {
            if (opts.keepDownloads) {
                log(`[store-submit] Kept temporary downloads at ${downloadDir}`);
            } else {
                await rm(downloadDir, {recursive: true, force: true});
            }
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(redactSecrets(message, secretValues));
    }
}

export function formatUsage() {
    return [
        'Usage: node scripts/release/submit-stores.mjs [options]',
        '',
        'Options:',
        '  --tag <vX.Y.Z>              Release tag to download and submit (default: v<package.json#version>)',
        '  --targets <list>            Comma-separated subset of: chrome,edge,firefox,thunderbird (default: all configured targets)',
        '  --env-file <path>           Credentials env file (default: ~/.config/fluentread/store-submit.env, then .env.submit)',
        '  --dry-run                   Validate store auth without uploading ZIPs or submitting for review',
        '  --skip-submit-review        Upload ZIPs as drafts without submitting for store review',
        '  --status                    Query Chrome Web Store API v2 submission status without downloading ZIPs',
        '  --firefox-notes-file <path> Path to Firefox AMO metadata JSON or plain-text/Markdown reviewer notes',
        '  --keep-downloads            Keep temporary download directory under reports/release/',
        '  --allow-prerelease          Allow prerelease tags (containing "-") for submission',
        '  --repo <owner/repo>         GitHub repository (default: FluentRead/FluentRead)',
        '  -h, --help                  Show this help message',
    ].join('\n');
}

async function main() {
    const opts = parseStoreSubmitArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(formatUsage());
        return;
    }
    await runStoreSubmission(opts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        const secretValues = collectSecretValues(process.env);
        console.error(`[store-submit] ${redactSecrets(error instanceof Error ? error.message : String(error), secretValues)}`);
        process.exitCode = 1;
    });
}
