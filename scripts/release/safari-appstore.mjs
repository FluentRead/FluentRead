#!/usr/bin/env node
/**
 * @file scripts/release/safari-appstore.mjs
 * Safari App Store / TestFlight 预检与上传命令编排工具：
 * 1. 复用 scripts/safari/signing-preflight.mjs 执行本地签名/工具链预检；
 * 2. 严格校验 App Store Connect API Key（推荐）或 Apple ID + App-Specific Password 凭据；
 * 3. 无 shell 组装 xcrun altool (--validate-app / --upload-app) 命令，秘钥绝不进入 argv，
 *    并对日志、输出和报错执行严格脱敏；
 * 4. 支持 --dry-run，在 Linux/macOS 无证书无凭据环境下也可安全演练并输出完整计划。
 */
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {chmod, lstat, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {runSafariSigningPreflight} from '../safari/signing-preflight.mjs';
import {normalizePrivateKey, redactSecrets} from './submit-stores.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const SUPPORTED_SAFARI_PLATFORMS = Object.freeze(['both', 'macos', 'ios']);
export const SUPPORTED_SAFARI_CHANNELS = Object.freeze(['testflight', 'appstore']);
const API_KEY_ID_PATTERN = /^[A-Z0-9]{8,12}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const SAFARI_SECRET_ENV_KEYS = Object.freeze([
    'ASC_API_PRIVATE_KEY',
    'APPLE_APP_SPECIFIC_PASSWORD',
]);

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

export function collectSafariSecretValues(env = {}) {
    const secrets = new Set();
    for (const key of SAFARI_SECRET_ENV_KEYS) {
        if (nonEmptyString(env[key])) {
            const trimmed = env[key].trim();
            secrets.add(trimmed);
            if (trimmed.includes('\n')) secrets.add(trimmed.replace(/\n/gu, '\\n'));
            if (trimmed.includes('\\n')) secrets.add(trimmed.replace(/\\n/gu, '\n'));
        }
    }
    return [...secrets].sort((a, b) => b.length - a.length);
}

export function parseSafariAppStoreArgs(argv) {
    const opts = {
        platform: 'both',
        channel: 'testflight',
        teamId: undefined,
        bundleId: undefined,
        macosPkg: '.output/safari-exports/macos/FluentRead.pkg',
        iosIpa: '.output/safari-exports/ios/FluentRead.ipa',
        validateOnly: false,
        dryRun: false,
        strict: false,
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
        if (arg === '--validate-only') {
            opts.validateOnly = true;
            continue;
        }
        if (arg === '--dry-run') {
            opts.dryRun = true;
            continue;
        }
        if (arg === '--strict') {
            opts.strict = true;
            continue;
        }
        if (arg === '--json') {
            opts.json = true;
            continue;
        }

        const valueFlags = new Set([
            '--platform',
            '--channel',
            '--team-id',
            '--bundle-id',
            '--macos-pkg',
            '--ios-ipa',
        ]);
        assert(valueFlags.has(arg), `Unknown option: ${arg}`);
        assert(!seen.has(arg), `Duplicate option: ${arg}`);
        seen.add(arg);

        const value = argv[i + 1];
        assert(typeof value === 'string' && value.length > 0 && !value.startsWith('--'), `Missing value for ${arg}`);
        i += 1;

        if (arg === '--platform') {
            const normalized = value.trim().toLowerCase();
            assert(SUPPORTED_SAFARI_PLATFORMS.includes(normalized),
                `Unsupported --platform "${value}". Expected one of: ${SUPPORTED_SAFARI_PLATFORMS.join(', ')}`);
            opts.platform = normalized;
        } else if (arg === '--channel') {
            const normalized = value.trim().toLowerCase();
            assert(SUPPORTED_SAFARI_CHANNELS.includes(normalized),
                `Unsupported --channel "${value}". Expected one of: ${SUPPORTED_SAFARI_CHANNELS.join(', ')}`);
            opts.channel = normalized;
        } else if (arg === '--team-id') {
            opts.teamId = value.trim();
        } else if (arg === '--bundle-id') {
            opts.bundleId = value.trim();
        } else if (arg === '--macos-pkg') {
            opts.macosPkg = value;
        } else if (arg === '--ios-ipa') {
            opts.iosIpa = value;
        }
    }

    return opts;
}

export function validateAppStoreCredentials(env = {}, {root = ROOT} = {}) {
    const errors = [];
    const warnings = [];

    const apiKeyId = nonEmptyString(env.ASC_API_KEY_ID) ? env.ASC_API_KEY_ID.trim() : '';
    const apiIssuerId = nonEmptyString(env.ASC_API_ISSUER_ID) ? env.ASC_API_ISSUER_ID.trim() : '';
    const apiPrivateKeyPath = nonEmptyString(env.ASC_API_PRIVATE_KEY_PATH) ? env.ASC_API_PRIVATE_KEY_PATH.trim() : '';
    const apiPrivateKey = nonEmptyString(env.ASC_API_PRIVATE_KEY) ? normalizePrivateKey(env.ASC_API_PRIVATE_KEY) : '';

    const appleId = nonEmptyString(env.APPLE_ID) ? env.APPLE_ID.trim() : '';
    const appSpecificPassword = nonEmptyString(env.APPLE_APP_SPECIFIC_PASSWORD)
        ? env.APPLE_APP_SPECIFIC_PASSWORD.trim()
        : '';

    const hasApiKeySignal = Boolean(apiKeyId || apiIssuerId || apiPrivateKeyPath || apiPrivateKey);
    const hasAppleIdSignal = Boolean(appleId || appSpecificPassword);

    if (hasApiKeySignal) {
        const missing = [];
        if (!apiKeyId) missing.push('ASC_API_KEY_ID');
        else if (!API_KEY_ID_PATTERN.test(apiKeyId)) {
            errors.push(`Invalid ASC_API_KEY_ID format "${apiKeyId}" (expected 8-12 uppercase alphanumeric chars)`);
        }

        if (!apiIssuerId) missing.push('ASC_API_ISSUER_ID');
        else if (!UUID_PATTERN.test(apiIssuerId)) {
            errors.push('Invalid ASC_API_ISSUER_ID format (expected UUID)');
        }

        if (!apiPrivateKeyPath && !apiPrivateKey) {
            missing.push('ASC_API_PRIVATE_KEY_PATH or ASC_API_PRIVATE_KEY');
        }
        if (apiPrivateKeyPath && apiPrivateKey) {
            errors.push('ASC_API_PRIVATE_KEY_PATH and ASC_API_PRIVATE_KEY are mutually exclusive');
        }
        let resolvedKeyPath = null;
        if (apiPrivateKeyPath) {
            resolvedKeyPath = path.resolve(root, apiPrivateKeyPath);
            if (!existsSync(resolvedKeyPath)) {
                errors.push(`ASC_API_PRIVATE_KEY_PATH file not found: ${resolvedKeyPath}`);
            }
        }
        if (apiPrivateKey && (!apiPrivateKey.includes('-----BEGIN') || !apiPrivateKey.includes('PRIVATE KEY-----'))) {
            errors.push('ASC_API_PRIVATE_KEY does not appear to be a valid PEM private key');
        }

        if (missing.length > 0) {
            errors.push(`App Store Connect API Key missing required credentials: ${missing.join(', ')}`);
        }

        return {
            valid: errors.length === 0,
            authMode: 'api-key',
            errors,
            warnings,
            resolved: errors.length === 0
                ? {
                    authMode: 'api-key',
                    apiKeyId,
                    apiIssuerId,
                    apiPrivateKeyPath: resolvedKeyPath,
                    apiPrivateKey: apiPrivateKey || null,
                }
                : null,
        };
    }

    if (hasAppleIdSignal) {
        const missing = [];
        if (!appleId) missing.push('APPLE_ID');
        if (!appSpecificPassword) missing.push('APPLE_APP_SPECIFIC_PASSWORD');
        if (missing.length > 0) {
            errors.push(`Apple ID auth missing required credentials: ${missing.join(', ')}`);
        }
        warnings.push('Using Apple ID + App-Specific Password auth; prefer App Store Connect API Key (ASC_API_KEY_ID / ASC_API_ISSUER_ID / ASC_API_PRIVATE_KEY) for CI.');
        return {
            valid: errors.length === 0,
            authMode: 'apple-id',
            errors,
            warnings,
            resolved: errors.length === 0
                ? {
                    authMode: 'apple-id',
                    appleId,
                    appSpecificPassword,
                }
                : null,
        };
    }

    errors.push('No App Store Connect credentials configured (provide ASC_API_KEY_ID + ASC_API_ISSUER_ID + ASC_API_PRIVATE_KEY[_PATH], or APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD).');
    return {
        valid: false,
        authMode: 'none',
        errors,
        warnings,
        resolved: null,
    };
}

export function buildAltoolInvocation({
    artifactPath,
    platform,
    validateOnly = false,
    credentials,
    privateKeysDir,
    baseEnv = process.env,
}) {
    assert(platform === 'macos' || platform === 'ios', `Unsupported altool platform: ${platform}`);
    assert(nonEmptyString(artifactPath), 'artifactPath is required for altool invocation');

    const actionFlag = validateOnly ? '--validate-app' : '--upload-app';
    const args = ['altool', actionFlag, '-f', artifactPath, '-t', platform];
    const childEnv = {};
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) continue;
        if (key === 'ASC_API_PRIVATE_KEY' || key === 'APPLE_APP_SPECIFIC_PASSWORD') continue;
        childEnv[key] = value;
    }

    if (credentials?.authMode === 'api-key') {
        args.push('--apiKey', credentials.apiKeyId, '--apiIssuer', credentials.apiIssuerId, '--output-format', 'json');
        if (nonEmptyString(privateKeysDir)) {
            childEnv.API_PRIVATE_KEYS_DIR = privateKeysDir;
        }
    } else if (credentials?.authMode === 'apple-id') {
        args.push('-u', credentials.appleId, '-p', '@env:APPLE_APP_SPECIFIC_PASSWORD', '--output-format', 'json');
        childEnv.APPLE_APP_SPECIFIC_PASSWORD = credentials.appSpecificPassword;
    } else {
        args.push('--apiKey', '<ASC_API_KEY_ID>', '--apiIssuer', '<ASC_API_ISSUER_ID>', '--output-format', 'json');
    }

    return {
        command: 'xcrun',
        args,
        env: childEnv,
        platform,
        action: validateOnly ? 'validate' : 'upload',
    };
}

function defaultSpawn(command, args, options) {
    return spawnSync(command, args, {
        encoding: 'utf8',
        shell: false,
        ...options,
    });
}

export async function runSafariAppStore(rawOptions = {}, {
    root = ROOT,
    processEnv = process.env,
    hostPlatform = process.platform,
    runCommand = defaultSpawn,
    log = message => console.log(message),
} = {}) {
    const opts = {
        platform: rawOptions.platform ?? 'both',
        channel: rawOptions.channel ?? 'testflight',
        teamId: rawOptions.teamId,
        bundleId: rawOptions.bundleId,
        macosPkg: rawOptions.macosPkg ?? '.output/safari-exports/macos/FluentRead.pkg',
        iosIpa: rawOptions.iosIpa ?? '.output/safari-exports/ios/FluentRead.ipa',
        validateOnly: Boolean(rawOptions.validateOnly),
        dryRun: Boolean(rawOptions.dryRun),
        strict: Boolean(rawOptions.strict),
        json: Boolean(rawOptions.json),
    };
    const secretValues = collectSafariSecretValues(processEnv);

    try {
        const signingPreflight = await runSafariSigningPreflight({
            teamId: opts.teamId,
            bundleId: opts.bundleId,
            platform: opts.platform,
            method: 'app-store-connect',
            hostPlatform,
            run: runCommand,
            env: processEnv,
        });

        const credentialCheck = validateAppStoreCredentials(processEnv, {root});
        const targetPlatforms = opts.platform === 'both' ? ['macos', 'ios'] : [opts.platform];
        const artifacts = [];
        const artifactErrors = [];

        for (const platform of targetPlatforms) {
            const relPath = platform === 'macos' ? opts.macosPkg : opts.iosIpa;
            const resolvedPath = path.resolve(root, relPath);
            let present = false;
            let size = 0;
            if (existsSync(resolvedPath)) {
                const info = await lstat(resolvedPath);
                present = info.isFile() && info.size > 0;
                size = info.size;
            }
            artifacts.push({platform, path: resolvedPath, present, bytes: size});
            if (!present) {
                artifactErrors.push(`Missing Safari ${platform} package artifact: ${resolvedPath}`);
            }
        }

        const blockers = [
            ...(hostPlatform !== 'darwin' ? ['App Store Connect upload via xcrun altool requires macOS.'] : []),
            ...credentialCheck.errors,
            ...artifactErrors,
        ];

        const plannedInvocations = artifacts.map(item => {
            const keyDir = credentialCheck.resolved?.apiPrivateKeyPath
                ? path.dirname(credentialCheck.resolved.apiPrivateKeyPath)
                : credentialCheck.resolved?.apiPrivateKey
                    ? '<ephemeral-private-keys-dir>'
                    : undefined;
            const inv = buildAltoolInvocation({
                artifactPath: item.path,
                platform: item.platform,
                validateOnly: opts.validateOnly,
                credentials: credentialCheck.resolved,
                privateKeysDir: keyDir,
                baseEnv: processEnv,
            });
            return {
                platform: item.platform,
                action: inv.action,
                command: inv.command,
                args: inv.args,
            };
        });

        if (opts.dryRun) {
            if (opts.strict && blockers.length > 0) {
                throw new Error(`Safari App Store strict dry-run failed:\n- ${blockers.join('\n- ')}`);
            }
            const report = {
                dryRun: true,
                hostPlatform,
                channel: opts.channel,
                validateOnly: opts.validateOnly,
                readyToUpload: blockers.length === 0,
                authMode: credentialCheck.authMode,
                warnings: [...signingPreflight.warnings, ...credentialCheck.warnings],
                blockers,
                signingPreflight: {
                    readyForLocalSigning: signingPreflight.readyForLocalSigning,
                    teamId: signingPreflight.teamId,
                    blockers: signingPreflight.blockers,
                },
                artifacts,
                plannedInvocations,
            };
            if (opts.json) {
                log(redactSecrets(JSON.stringify(report, null, 2), secretValues));
            } else {
                log(`[safari-appstore] Dry-run preview (host=${hostPlatform}, channel=${opts.channel}, auth=${credentialCheck.authMode}, ready=${report.readyToUpload})`);
                for (const inv of plannedInvocations) {
                    log(`[safari-appstore] Planned (${inv.platform}): ${redactSecrets(`${inv.command} ${inv.args.join(' ')}`, secretValues)}`);
                }
                if (blockers.length > 0) {
                    log(`[safari-appstore] Preflight blockers (${blockers.length}):`);
                    for (const b of blockers) log(`  - ${redactSecrets(b, secretValues)}`);
                }
            }
            return report;
        }

        if (blockers.length > 0) {
            throw new Error(`Safari App Store preflight failed:\n- ${blockers.join('\n- ')}`);
        }

        let tempKeyDir = null;
        try {
            let privateKeysDir = credentialCheck.resolved?.apiPrivateKeyPath
                ? path.dirname(credentialCheck.resolved.apiPrivateKeyPath)
                : undefined;

            if (credentialCheck.resolved?.authMode === 'api-key' && credentialCheck.resolved.apiPrivateKey) {
                tempKeyDir = await mkdtemp(path.join(os.tmpdir(), 'fluentread-asc-key-'));
                const keyFile = path.join(tempKeyDir, `AuthKey_${credentialCheck.resolved.apiKeyId}.p8`);
                await writeFile(keyFile, `${credentialCheck.resolved.apiPrivateKey}\n`, {encoding: 'utf8', mode: 0o600});
                await chmod(keyFile, 0o600);
                privateKeysDir = tempKeyDir;
            }

            const executions = [];
            for (const item of artifacts) {
                const inv = buildAltoolInvocation({
                    artifactPath: item.path,
                    platform: item.platform,
                    validateOnly: opts.validateOnly,
                    credentials: credentialCheck.resolved,
                    privateKeysDir,
                    baseEnv: processEnv,
                });
                log(`[safari-appstore] Running (${item.platform}): ${redactSecrets(`${inv.command} ${inv.args.join(' ')}`, secretValues)}`);
                const res = runCommand(inv.command, inv.args, {cwd: root, env: inv.env});
                if (res?.error) throw res.error;
                if (!res || res.status !== 0) {
                    const detail = redactSecrets(`${res?.stderr ?? ''} ${res?.stdout ?? ''}`.trim(), secretValues);
                    throw new Error(`xcrun altool (${item.platform}) failed with exit code ${res?.status ?? 'unknown'}: ${detail.slice(0, 400)}`);
                }
                executions.push({
                    platform: item.platform,
                    action: inv.action,
                    status: 0,
                    stdout: redactSecrets(String(res.stdout ?? '').trim(), secretValues),
                });
            }

            const report = {
                dryRun: false,
                hostPlatform,
                channel: opts.channel,
                validateOnly: opts.validateOnly,
                authMode: credentialCheck.authMode,
                executions,
            };
            if (opts.json) {
                log(redactSecrets(JSON.stringify(report, null, 2), secretValues));
            }
            return report;
        } finally {
            if (tempKeyDir) {
                await rm(tempKeyDir, {recursive: true, force: true});
            }
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(redactSecrets(message, secretValues));
    }
}

export function formatUsage() {
    return [
        'Usage: node scripts/release/safari-appstore.mjs [options]',
        '',
        'Options:',
        '  --platform <both|macos|ios>    Target Safari container platform(s) (default: both)',
        '  --channel <testflight|appstore> Distribution channel label (default: testflight)',
        '  --team-id <10-char TEAM_ID>    Apple Developer Team ID (or APPLE_TEAM_ID env)',
        '  --bundle-id <reverse-dns>      App bundle identifier',
        '  --macos-pkg <path>             Path to exported macOS .pkg (default: .output/safari-exports/macos/FluentRead.pkg)',
        '  --ios-ipa <path>               Path to exported iOS .ipa (default: .output/safari-exports/ios/FluentRead.ipa)',
        '  --validate-only                Run xcrun altool --validate-app instead of --upload-app',
        '  --dry-run                      Run preflight and assemble commands without invoking xcrun altool',
        '  --strict                       Fail --dry-run if preflight blockers exist',
        '  --json                         Print JSON output',
        '  -h, --help                     Show this help message',
    ].join('\n');
}

async function main() {
    const opts = parseSafariAppStoreArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(formatUsage());
        return;
    }
    await runSafariAppStore(opts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        const secretValues = collectSafariSecretValues(process.env);
        console.error(`[safari-appstore] ${redactSecrets(error instanceof Error ? error.message : String(error), secretValues)}`);
        process.exitCode = 1;
    });
}
