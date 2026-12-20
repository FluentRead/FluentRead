import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    buildNextReviewState,
    buildWebhookPayload,
    collectWatchSecretValues,
    deliverWebhookNotifications,
    detectReviewTransitions,
    formatReviewSummaryMarkdown,
    parseStoreWatchArgs,
    resolveWebhookChannels,
    runStoreReviewWatch,
} from '../scripts/release/watch-store-review.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

async function createWatchFixture(t) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'fluentread-store-watch-'));
    t.after(() => rm(tmp, {recursive: true, force: true}));
    const root = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    await mkdir(path.join(root, 'scripts/release'), {recursive: true});
    await mkdir(homeDir, {recursive: true});
    await cp(
        path.join(REPO_ROOT, 'scripts/release/ecosystem-compatibility.json'),
        path.join(root, 'scripts/release/ecosystem-compatibility.json'),
    );
    return {tmp, root, homeDir};
}

test('parseStoreWatchArgs accepts thunderbird and rejects unknown targets or flags', () => {
    const parsed = parseStoreWatchArgs([
        '--targets', 'chrome,edge,firefox,thunderbird',
        '--state-file', 'reports/release/state.json',
        '--skip-unconfigured',
        '--dry-run',
    ]);
    assert.deepEqual(parsed.targets, ['chrome', 'edge', 'firefox', 'thunderbird']);
    assert.equal(parsed.stateFile, 'reports/release/state.json');
    assert.equal(parsed.skipUnconfigured, true);
    assert.equal(parsed.dryRun, true);

    assert.throws(() => parseStoreWatchArgs(['--targets', 'safari']), /Unsupported store target/u);
    assert.throws(() => parseStoreWatchArgs(['--unknown-flag']), /Unknown option/u);
});

test('detectReviewTransitions identifies initial, pending->published, pending->rejected, and suppresses duplicates', () => {
    const emptyState = {schemaVersion: 1, updatedAt: null, targets: {}};
    const round1 = [
        {target: 'chrome', state: 'pending', rawStatus: 'PENDING_REVIEW', version: '0.0.45'},
        {target: 'firefox', state: 'pending', rawStatus: 'awaiting_review', version: '0.0.45'},
        {target: 'thunderbird', state: 'unconfigured', skipped: true},
    ];
    const tr1 = detectReviewTransitions(emptyState, round1);
    assert.equal(tr1.length, 2);
    assert.equal(tr1[0].kind, 'initial');

    const state1 = buildNextReviewState(emptyState, round1, '2026-12-20T00:00:00Z');
    assert.equal(state1.targets.chrome.state, 'pending');
    assert.equal(state1.targets.thunderbird, undefined);

    // Same state -> 0 transitions (no duplicate alert)
    const trDuplicate = detectReviewTransitions(state1, round1);
    assert.equal(trDuplicate.length, 0);

    // pending -> published and pending -> rejected
    const round2 = [
        {target: 'chrome', state: 'published', rawStatus: 'PUBLISHED', version: '0.0.45'},
        {target: 'firefox', state: 'rejected', rawStatus: 'disabled', version: '0.0.45'},
    ];
    const tr2 = detectReviewTransitions(state1, round2);
    assert.equal(tr2.length, 2);
    assert.deepEqual(tr2[0], {
        target: 'chrome',
        kind: 'state_change',
        fromState: 'pending',
        toState: 'published',
        fromVersion: '0.0.45',
        toVersion: '0.0.45',
        severity: 'success',
    });
    assert.equal(tr2[1].severity, 'alert');
    assert.equal(tr2[1].toState, 'rejected');

    const md = formatReviewSummaryMarkdown({
        checkedAt: '2026-12-20T06:00:00Z',
        dryRun: false,
        results: round2,
        transitions: tr2,
    });
    assert.ok(md.includes('`pending` -> `published`'));
    assert.ok(md.includes('`pending` -> `rejected`'));
});

test('resolveWebhookChannels validates HTTPS and deliverWebhookNotifications formats payloads & redacts secrets', async () => {
    assert.throws(
        () => resolveWebhookChannels({SLACK_WEBHOOK_URL: 'http://insecure.example.com/hook'}),
        /must use https:\/\//u,
    );

    const env = {
        STORE_WATCH_WEBHOOK_URL: 'https://hooks.example.com/generic/SECRET_GENERIC_TOKEN',
        FEISHU_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/SECRET_FEISHU',
        SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T000/B000/SECRET_SLACK',
        DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/SECRET_DISCORD',
        TELEGRAM_BOT_TOKEN: '999999:SECRET_TG_TOKEN',
        TELEGRAM_CHAT_ID: '-100123456',
    };
    const channels = resolveWebhookChannels(env);
    assert.deepEqual(channels.map(c => c.type), ['generic', 'feishu', 'slack', 'discord', 'telegram']);

    const secrets = collectWatchSecretValues(env);
    const report = {checkedAt: '2026-12-20T06:00:00Z', transitions: [], results: []};
    const summaryMarkdown = '## Store Review Watch Summary\nAll good';

    // Dry-run sends 0 HTTP requests
    let calls = 0;
    const dryDeliveries = await deliverWebhookNotifications({
        env,
        summaryMarkdown,
        report,
        dryRun: true,
        secretValues: secrets,
        fetchImpl: async () => {
            calls += 1;
            return {ok: true, status: 200};
        },
    });
    assert.equal(calls, 0);
    assert.equal(dryDeliveries.length, 5);
    assert.ok(dryDeliveries.every(d => d.dryRun && !d.sent));

    // Verify payload shapes and error redaction when one channel fails
    const sentBodies = [];
    const liveDeliveries = await deliverWebhookNotifications({
        env,
        summaryMarkdown,
        report,
        dryRun: false,
        secretValues: secrets,
        fetchImpl: async (url, init) => {
            sentBodies.push({url, body: JSON.parse(init.body)});
            if (url.includes('telegram')) {
                throw new Error(`Failed request to ${url} with token 999999:SECRET_TG_TOKEN`);
            }
            return {ok: true, status: 200};
        },
    });
    assert.equal(liveDeliveries.filter(d => d.sent).length, 4);
    const tgResult = liveDeliveries.find(d => d.channel === 'telegram');
    assert.equal(tgResult.sent, false);
    assert.ok(!tgResult.error.includes('SECRET_TG_TOKEN'));
    assert.ok(tgResult.error.includes('[REDACTED]'));
    assert.equal(buildWebhookPayload(channels[1], {summaryMarkdown, report}).msg_type, 'text');
    assert.equal(buildWebhookPayload(channels[4], {summaryMarkdown, report}).chat_id, '-100123456');
});

test('runStoreReviewWatch polls all 4 stores, persists state, detects transitions, and skips duplicate alerts', async t => {
    const {root, homeDir} = await createWatchFixture(t);
    const stateFile = path.join(root, 'reports/release/store-review-state.json');
    const outFile = path.join(root, 'reports/release/store-review-report.json');
    const mdFile = path.join(root, 'reports/release/store-review-summary.md');

    const env = {
        CHROME_PUBLISHER_ID: 'pub-1',
        CHROME_SERVICE_ACCOUNT_ACCESS_TOKEN: 'ya29.fake-chrome-access-token',
        EDGE_PRODUCT_ID: 'edge-prod-1',
        EDGE_CLIENT_ID: 'edge-client-1',
        EDGE_API_KEY: 'SUPER_SECRET_EDGE_WATCH_KEY',
        FIREFOX_JWT_ISSUER: 'user:1:1',
        FIREFOX_JWT_SECRET: 'SUPER_SECRET_FF_WATCH_KEY',
        THUNDERBIRD_JWT_ISSUER: 'user:2:2',
        THUNDERBIRD_JWT_SECRET: 'SUPER_SECRET_TB_WATCH_KEY',
        SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T1/B1/SECRET_SLACK_HOOK',
    };

    let chromeState = 'PENDING_REVIEW';
    let webhookPosts = 0;
    const mockFetch = async url => {
        if (url.startsWith('https://hooks.slack.com/')) {
            webhookPosts += 1;
            return {ok: true, status: 200};
        }
        if (url.includes('chromewebstore.googleapis.com')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    submittedItemRevisionStatus: {
                        state: chromeState,
                        distributionChannels: [{crxVersion: '0.0.45'}],
                    },
                }),
            };
        }
        if (url.includes('api.addons.microsoftedge.microsoft.com')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({status: 'InProgress', version: '0.0.45'}),
            };
        }
        if (url.includes('addons.mozilla.org')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({results: [{version: '0.0.45', file: {status: 'public'}}]}),
            };
        }
        if (url.includes('addons.thunderbird.net')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({results: [{version: '0.0.45', file: {status: 'awaiting_review'}}]}),
            };
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    // Pass 1: initial snapshot -> writes state file & sends 1 webhook
    const logs = [];
    const first = await runStoreReviewWatch({
        targets: ['chrome', 'edge', 'firefox', 'thunderbird'],
        stateFile,
        outFile,
        markdownFile: mdFile,
    }, {
        root,
        homeDir,
        processEnv: env,
        fetchImpl: mockFetch,
        nowIso: '2026-12-20T01:00:00Z',
        log: msg => logs.push(msg),
    });
    assert.equal(first.results.length, 4);
    assert.equal(first.results.find(r => r.target === 'chrome').state, 'pending');
    assert.equal(first.results.find(r => r.target === 'edge').state, 'pending');
    assert.equal(first.results.find(r => r.target === 'firefox').state, 'published');
    assert.equal(first.results.find(r => r.target === 'thunderbird').state, 'pending');
    assert.equal(first.transitions.length, 4);
    assert.equal(webhookPosts, 1);
    assert.ok(existsSync(stateFile));
    assert.ok(existsSync(outFile));
    assert.ok(existsSync(mdFile));
    assert.ok(logs.every(line => !line.includes('SUPER_SECRET_') && !line.includes('SECRET_SLACK_HOOK')));

    // Pass 2: unchanged state -> 0 transitions, 0 additional webhook posts
    const second = await runStoreReviewWatch({
        targets: ['chrome', 'edge', 'firefox', 'thunderbird'],
        stateFile,
    }, {
        root,
        homeDir,
        processEnv: env,
        fetchImpl: mockFetch,
        nowIso: '2026-12-20T02:00:00Z',
        log: () => {},
    });
    assert.equal(second.transitions.length, 0);
    assert.equal(second.shouldNotify, false);
    assert.equal(webhookPosts, 1);

    // Pass 3: chrome transitions pending -> published -> triggers webhook
    chromeState = 'PUBLISHED';
    const third = await runStoreReviewWatch({
        targets: ['chrome', 'edge', 'firefox', 'thunderbird'],
        stateFile,
    }, {
        root,
        homeDir,
        processEnv: env,
        fetchImpl: mockFetch,
        nowIso: '2026-12-20T03:00:00Z',
        log: () => {},
    });
    assert.equal(third.transitions.length, 1);
    assert.equal(third.transitions[0].target, 'chrome');
    assert.equal(third.transitions[0].fromState, 'pending');
    assert.equal(third.transitions[0].toState, 'published');
    assert.equal(webhookPosts, 2);

    const savedState = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(savedState.targets.chrome.state, 'published');

    // Dry-run with empty env succeeds cleanly without network calls or writing state
    const dryStateFile = path.join(root, 'reports/release/should-not-exist.json');
    const dry = await runStoreReviewWatch({dryRun: true, stateFile: dryStateFile}, {
        root,
        homeDir,
        processEnv: {},
        fetchImpl: async () => {
            throw new Error('Should not call fetch in dry-run');
        },
        log: () => {},
    });
    assert.equal(dry.dryRun, true);
    assert.equal(existsSync(dryStateFile), false);
});
