#!/usr/bin/env node
/**
 * @file scripts/release/watch-store-review.mjs
 * 多商店审核状态巡检与状态跃迁通知工具（Chrome / Edge / Firefox / Thunderbird）：
 * 1. 复用 submit-stores.mjs 的凭据加载、校验、脱敏与各商店状态查询能力；
 * 2. 通过 --state-file 持久化上次审核状态，仅在发生状态跃迁（如 pending -> published / rejected / action_required）
 *    或版本变化时触发通知，避免重复告警；
 * 3. 输出 Markdown + JSON 摘要，支持可选 Webhook 投递（Generic JSON / Feishu / Slack / Discord / Telegram），
 *    支持 --dry-run 且严格脱敏所有凭据与 Webhook URL。
 */
import {existsSync} from 'node:fs';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
    SUPPORTED_STORE_TARGETS,
    collectSecretValues,
    detectConfiguredTargets,
    loadEcosystemStoreDefaults,
    loadStoreEnv,
    queryAmoAddonStatus,
    queryChromeStoreStatus,
    queryEdgeSubmissionStatus,
    redactSecrets,
    validateStoreCredentials,
} from './submit-stores.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const WATCH_SECRET_ENV_KEYS = Object.freeze([
    'STORE_WATCH_WEBHOOK_URL',
    'WEBHOOK_URL',
    'FEISHU_WEBHOOK_URL',
    'SLACK_WEBHOOK_URL',
    'DISCORD_WEBHOOK_URL',
    'TELEGRAM_BOT_TOKEN',
]);

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

export function collectWatchSecretValues(env = {}) {
    const secrets = new Set(collectSecretValues(env));
    for (const key of WATCH_SECRET_ENV_KEYS) {
        if (nonEmptyString(env[key])) {
            secrets.add(env[key].trim());
        }
    }
    return [...secrets].sort((a, b) => b.length - a.length);
}

export function parseStoreWatchArgs(argv) {
    const opts = {
        targets: undefined,
        envFile: undefined,
        stateFile: undefined,
        outFile: undefined,
        markdownFile: undefined,
        edgeOperationId: undefined,
        dryRun: false,
        json: false,
        notifyAlways: false,
        skipUnconfigured: false,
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
        if (arg === '--json') {
            opts.json = true;
            continue;
        }
        if (arg === '--notify-always') {
            opts.notifyAlways = true;
            continue;
        }
        if (arg === '--skip-unconfigured') {
            opts.skipUnconfigured = true;
            continue;
        }

        const valueFlags = new Set([
            '--targets',
            '--env-file',
            '--state-file',
            '--out-file',
            '--markdown-file',
            '--edge-operation-id',
        ]);
        assert(valueFlags.has(arg), `Unknown option: ${arg}`);
        assert(!seen.has(arg), `Duplicate option: ${arg}`);
        seen.add(arg);

        const value = argv[i + 1];
        assert(typeof value === 'string' && value.length > 0 && !value.startsWith('--'), `Missing value for ${arg}`);
        i += 1;

        if (arg === '--targets') {
            const parsed = value.split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
            assert(parsed.length > 0, `--targets must list at least one target (${SUPPORTED_STORE_TARGETS.join(', ')})`);
            for (const target of parsed) {
                assert(SUPPORTED_STORE_TARGETS.includes(target),
                    `Unsupported store target "${target}". Expected subset of: ${SUPPORTED_STORE_TARGETS.join(', ')}`);
            }
            opts.targets = [...new Set(parsed)];
        } else if (arg === '--env-file') {
            opts.envFile = value;
        } else if (arg === '--state-file') {
            opts.stateFile = value;
        } else if (arg === '--out-file') {
            opts.outFile = value;
        } else if (arg === '--markdown-file') {
            opts.markdownFile = value;
        } else if (arg === '--edge-operation-id') {
            opts.edgeOperationId = value;
        }
    }

    return opts;
}

export async function loadReviewState(stateFilePath) {
    if (!nonEmptyString(stateFilePath) || !existsSync(stateFilePath)) {
        return {schemaVersion: 1, updatedAt: null, targets: {}};
    }
    const parsed = JSON.parse(await readFile(stateFilePath, 'utf8'));
    assert(parsed && typeof parsed === 'object' && !Array.isArray(parsed),
        `Invalid store review state file: ${stateFilePath}`);
    return {
        schemaVersion: 1,
        updatedAt: parsed.updatedAt ?? null,
        targets: parsed.targets && typeof parsed.targets === 'object' && !Array.isArray(parsed.targets)
            ? parsed.targets
            : {},
    };
}

export function detectReviewTransitions(previousState, currentResults) {
    const prevTargets = previousState?.targets ?? {};
    const transitions = [];

    for (const current of currentResults) {
        if (current.skipped || current.state === 'unconfigured' || current.state === 'dry_run') {
            continue;
        }
        const prev = prevTargets[current.target] ?? null;
        if (!prev) {
            transitions.push({
                target: current.target,
                kind: 'initial',
                fromState: null,
                toState: current.state,
                fromVersion: null,
                toVersion: current.version ?? null,
                severity: ['rejected', 'action_required'].includes(current.state) ? 'alert' : 'info',
            });
            continue;
        }

        const stateChanged = prev.state !== current.state;
        const versionChanged = (prev.version ?? null) !== (current.version ?? null);
        if (stateChanged || versionChanged) {
            const severity = ['rejected', 'action_required'].includes(current.state)
                ? 'alert'
                : current.state === 'published'
                    ? 'success'
                    : 'info';
            transitions.push({
                target: current.target,
                kind: stateChanged ? 'state_change' : 'version_change',
                fromState: prev.state,
                toState: current.state,
                fromVersion: prev.version ?? null,
                toVersion: current.version ?? null,
                severity,
            });
        }
    }

    return transitions;
}

export function buildNextReviewState(previousState, currentResults, nowIso = new Date().toISOString()) {
    const nextTargets = {...(previousState?.targets ?? {})};
    for (const item of currentResults) {
        if (item.skipped || item.state === 'unconfigured' || item.state === 'dry_run' || item.error) {
            continue;
        }
        nextTargets[item.target] = {
            state: item.state,
            rawStatus: item.rawStatus ?? null,
            version: item.version ?? null,
            checkedAt: nowIso,
        };
    }
    return {
        schemaVersion: 1,
        updatedAt: nowIso,
        targets: nextTargets,
    };
}

export function formatReviewSummaryMarkdown({checkedAt, dryRun, results, transitions}) {
    const lines = [
        `## Store Review Watch Summary${dryRun ? ' (Dry Run)' : ''}`,
        '',
        `- Checked at: \`${checkedAt}\``,
        `- Transitions detected: **${transitions.length}**`,
        '',
        '| Store | State | Raw Status | Version | Notes |',
        '| --- | --- | --- | --- | --- |',
    ];

    for (const item of results) {
        const note = item.error
            ? `Error: ${item.error}`
            : item.skipped
                ? (item.reason ?? 'Skipped')
                : item.dryRun
                    ? 'Dry-run preview'
                    : 'OK';
        lines.push(`| ${item.target} | \`${item.state}\` | \`${item.rawStatus ?? '-'}\` | \`${item.version ?? '-'}\` | ${note} |`);
    }

    if (transitions.length > 0) {
        lines.push('', '### State Transitions', '');
        for (const tr of transitions) {
            const fromLabel = tr.fromState ?? 'none';
            const versionNote = tr.toVersion ? ` (v${tr.toVersion})` : '';
            lines.push(`- **${tr.target}**: \`${fromLabel}\` -> \`${tr.toState}\`${versionNote} [${tr.kind}]`);
        }
    }

    lines.push('');
    return lines.join('\n');
}

function assertHttpsWebhookUrl(url, label) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(`${label} is not a valid URL`);
    }
    assert(parsed.protocol === 'https:', `${label} must use https:// protocol`);
    return parsed.toString();
}

export function resolveWebhookChannels(env = {}) {
    const channels = [];
    const genericUrl = nonEmptyString(env.STORE_WATCH_WEBHOOK_URL)
        ? env.STORE_WATCH_WEBHOOK_URL.trim()
        : nonEmptyString(env.WEBHOOK_URL)
            ? env.WEBHOOK_URL.trim()
            : '';
    if (genericUrl) {
        channels.push({type: 'generic', url: assertHttpsWebhookUrl(genericUrl, 'STORE_WATCH_WEBHOOK_URL')});
    }
    if (nonEmptyString(env.FEISHU_WEBHOOK_URL)) {
        channels.push({type: 'feishu', url: assertHttpsWebhookUrl(env.FEISHU_WEBHOOK_URL.trim(), 'FEISHU_WEBHOOK_URL')});
    }
    if (nonEmptyString(env.SLACK_WEBHOOK_URL)) {
        channels.push({type: 'slack', url: assertHttpsWebhookUrl(env.SLACK_WEBHOOK_URL.trim(), 'SLACK_WEBHOOK_URL')});
    }
    if (nonEmptyString(env.DISCORD_WEBHOOK_URL)) {
        channels.push({type: 'discord', url: assertHttpsWebhookUrl(env.DISCORD_WEBHOOK_URL.trim(), 'DISCORD_WEBHOOK_URL')});
    }
    if (nonEmptyString(env.TELEGRAM_BOT_TOKEN) && nonEmptyString(env.TELEGRAM_CHAT_ID)) {
        channels.push({
            type: 'telegram',
            url: `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN.trim()}/sendMessage`,
            chatId: env.TELEGRAM_CHAT_ID.trim(),
        });
    }
    return channels;
}

export function buildWebhookPayload(channel, {summaryMarkdown, report}) {
    if (channel.type === 'feishu') {
        return {
            msg_type: 'text',
            content: {text: summaryMarkdown},
        };
    }
    if (channel.type === 'slack') {
        return {text: summaryMarkdown};
    }
    if (channel.type === 'discord') {
        return {content: summaryMarkdown.slice(0, 1950)};
    }
    if (channel.type === 'telegram') {
        return {
            chat_id: channel.chatId,
            text: summaryMarkdown.slice(0, 4000),
            disable_web_page_preview: true,
        };
    }
    return {
        event: 'fluentread.store_review_watch',
        checkedAt: report.checkedAt,
        transitions: report.transitions,
        results: report.results,
        summaryMarkdown,
    };
}

export async function deliverWebhookNotifications({
    env = {},
    summaryMarkdown,
    report,
    dryRun = false,
    fetchImpl = globalThis.fetch,
    secretValues = [],
}) {
    const channels = resolveWebhookChannels(env);
    const deliveries = [];

    for (const channel of channels) {
        const payload = buildWebhookPayload(channel, {summaryMarkdown, report});
        if (dryRun) {
            deliveries.push({
                channel: channel.type,
                dryRun: true,
                sent: false,
            });
            continue;
        }
        assert(typeof fetchImpl === 'function', 'fetch implementation is required for webhook delivery');
        try {
            const response = await fetchImpl(channel.url, {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload),
            });
            if (!response.ok) {
                const detail = await response.text().catch(() => '');
                throw new Error(`HTTP ${response.status}: ${detail.slice(0, 200)}`);
            }
            deliveries.push({
                channel: channel.type,
                dryRun: false,
                sent: true,
                status: response.status,
            });
        } catch (error) {
            const rawMessage = error instanceof Error ? error.message : String(error);
            deliveries.push({
                channel: channel.type,
                dryRun: false,
                sent: false,
                error: redactSecrets(rawMessage, secretValues),
            });
        }
    }
    return deliveries;
}

export async function runStoreReviewWatch(rawOptions = {}, {
    root = ROOT,
    homeDir = os.homedir(),
    processEnv = process.env,
    fetchImpl = globalThis.fetch,
    nowIso = new Date().toISOString(),
    log = message => console.log(message),
} = {}) {
    const opts = {
        targets: rawOptions.targets,
        envFile: rawOptions.envFile,
        stateFile: rawOptions.stateFile,
        outFile: rawOptions.outFile,
        markdownFile: rawOptions.markdownFile,
        edgeOperationId: rawOptions.edgeOperationId,
        dryRun: Boolean(rawOptions.dryRun),
        json: Boolean(rawOptions.json),
        notifyAlways: Boolean(rawOptions.notifyAlways),
        skipUnconfigured: Boolean(rawOptions.skipUnconfigured),
    };

    const defaults = await loadEcosystemStoreDefaults({root});
    const loaded = await loadStoreEnv({
        root,
        homeDir,
        envFile: opts.envFile,
        processEnv,
        targets: opts.targets,
    });
    const secretValues = collectWatchSecretValues(loaded.env);

    try {
        const configuredTargets = detectConfiguredTargets(loaded.env);
        const requestedTargets = opts.targets ?? (configuredTargets.length > 0 ? configuredTargets : [...SUPPORTED_STORE_TARGETS]);
        const resolvedStatePath = opts.stateFile ? path.resolve(root, opts.stateFile) : null;
        const previousState = resolvedStatePath ? await loadReviewState(resolvedStatePath) : {schemaVersion: 1, updatedAt: null, targets: {}};

        const results = [];
        for (const target of requestedTargets) {
            const isConfigured = configuredTargets.includes(target);
            if (!isConfigured) {
                if (opts.skipUnconfigured || opts.dryRun || !opts.targets) {
                    results.push({
                        target,
                        state: 'unconfigured',
                        rawStatus: null,
                        version: null,
                        skipped: true,
                        reason: 'Credentials not configured',
                    });
                    continue;
                }
                throw new Error(`${target}: credentials not configured (pass --skip-unconfigured to skip)`);
            }

            const credCheck = validateStoreCredentials({
                targets: [target],
                env: loaded.env,
                defaults,
                statusMode: false,
            });
            if (!credCheck.valid) {
                if (opts.dryRun || opts.skipUnconfigured) {
                    results.push({
                        target,
                        state: 'unconfigured',
                        rawStatus: null,
                        version: null,
                        skipped: true,
                        reason: redactSecrets(credCheck.errors.join('; '), secretValues),
                    });
                    continue;
                }
                throw new Error(credCheck.errors.join('; '));
            }

            if (target === 'chrome' && credCheck.resolved.chrome?.apiVersion !== 'v2') {
                const reason = 'Chrome status watch requires Chrome Web Store API v2 credentials';
                if (opts.dryRun || opts.skipUnconfigured) {
                    results.push({target, state: 'unconfigured', rawStatus: null, version: null, skipped: true, reason});
                    continue;
                }
                throw new Error(reason);
            }

            if (opts.dryRun) {
                results.push({
                    target,
                    state: 'dry_run',
                    rawStatus: 'dry_run',
                    version: previousState.targets?.[target]?.version ?? null,
                    dryRun: true,
                });
                continue;
            }

            try {
                if (target === 'chrome') {
                    const status = await queryChromeStoreStatus({
                        ...credCheck.resolved.chrome,
                        fetchImpl,
                    });
                    results.push(status);
                } else if (target === 'edge') {
                    const status = await queryEdgeSubmissionStatus({
                        ...credCheck.resolved.edge,
                        operationId: opts.edgeOperationId ?? loaded.env.EDGE_OPERATION_ID,
                        fetchImpl,
                    });
                    results.push(status);
                } else if (target === 'firefox') {
                    const status = await queryAmoAddonStatus({
                        target: 'firefox',
                        extensionId: credCheck.resolved.firefox.extensionId,
                        jwtIssuer: credCheck.resolved.firefox.jwtIssuer,
                        jwtSecret: credCheck.resolved.firefox.jwtSecret,
                        fetchImpl,
                    });
                    results.push(status);
                } else if (target === 'thunderbird') {
                    const status = await queryAmoAddonStatus({
                        target: 'thunderbird',
                        extensionId: credCheck.resolved.thunderbird.extensionId,
                        jwtIssuer: credCheck.resolved.thunderbird.jwtIssuer,
                        jwtSecret: credCheck.resolved.thunderbird.jwtSecret,
                        apiBaseUrl: credCheck.resolved.thunderbird.apiBaseUrl,
                        fetchImpl,
                    });
                    results.push(status);
                }
            } catch (error) {
                const message = redactSecrets(error instanceof Error ? error.message : String(error), secretValues);
                results.push({
                    target,
                    state: 'unknown',
                    rawStatus: 'error',
                    version: null,
                    error: message,
                });
            }
        }

        const transitions = detectReviewTransitions(previousState, results);
        const shouldNotify = opts.notifyAlways || transitions.length > 0;
        const summaryMarkdown = formatReviewSummaryMarkdown({
            checkedAt: nowIso,
            dryRun: opts.dryRun,
            results,
            transitions,
        });

        const nextState = buildNextReviewState(previousState, results, nowIso);
        if (resolvedStatePath && !opts.dryRun) {
            await mkdir(path.dirname(resolvedStatePath), {recursive: true});
            await writeFile(resolvedStatePath, `${JSON.stringify(nextState, null, 2)}\n`, 'utf8');
        }

        const report = {
            checkedAt: nowIso,
            dryRun: opts.dryRun,
            targets: requestedTargets,
            results,
            transitions,
            hasTransitions: transitions.length > 0,
            shouldNotify,
            stateFile: resolvedStatePath,
            webhooks: [],
        };

        if (shouldNotify || opts.dryRun) {
            report.webhooks = await deliverWebhookNotifications({
                env: loaded.env,
                summaryMarkdown,
                report,
                dryRun: opts.dryRun,
                fetchImpl,
                secretValues,
            });
        }

        if (nonEmptyString(opts.outFile)) {
            const outPath = path.resolve(root, opts.outFile);
            await mkdir(path.dirname(outPath), {recursive: true});
            await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        }
        if (nonEmptyString(opts.markdownFile)) {
            const mdPath = path.resolve(root, opts.markdownFile);
            await mkdir(path.dirname(mdPath), {recursive: true});
            await writeFile(mdPath, summaryMarkdown, 'utf8');
        }

        if (opts.json) {
            log(redactSecrets(JSON.stringify(report, null, 2), secretValues));
        } else {
            log(redactSecrets(summaryMarkdown.trimEnd(), secretValues));
        }

        return {
            ...report,
            summaryMarkdown,
            nextState,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(redactSecrets(message, secretValues));
    }
}

export function formatUsage() {
    return [
        'Usage: node scripts/release/watch-store-review.mjs [options]',
        '',
        'Options:',
        '  --targets <list>            Comma-separated subset of: chrome,edge,firefox,thunderbird',
        '  --env-file <path>           Credentials env file (default: ~/.config/fluentread/store-submit.env, then .env.submit)',
        '  --state-file <path>         JSON file tracking previous store review states to detect transitions',
        '  --out-file <path>           Write machine-readable JSON report to file',
        '  --markdown-file <path>      Write Markdown summary report to file',
        '  --edge-operation-id <id>    Optional Microsoft Edge Partner Center operation ID',
        '  --skip-unconfigured         Skip targets whose credentials are unset instead of failing',
        '  --notify-always             Send webhook notifications even when no state transition occurred',
        '  --dry-run                   Preview configured targets and webhooks without network requests or state writes',
        '  --json                      Print JSON report to stdout',
        '  -h, --help                  Show this help message',
    ].join('\n');
}

async function main() {
    const opts = parseStoreWatchArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(formatUsage());
        return;
    }
    await runStoreReviewWatch(opts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        const secretValues = collectWatchSecretValues(process.env);
        console.error(`[store-watch] ${redactSecrets(error instanceof Error ? error.message : String(error), secretValues)}`);
        process.exitCode = 1;
    });
}
