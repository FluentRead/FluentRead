import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    buildReviewsDigest,
    classifyReviewThemes,
    collectStoreReviewsDigest,
    fetchChromeWebStoreReviews,
    fetchEdgeAddonsReviews,
    fetchFirefoxAmoReviews,
    getIsoWeekKey,
    loadStoreConfig,
    publishDigest,
    redactSecrets,
    renderMarkdownDigest,
} from '../scripts/community/store-reviews-digest.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TEST_DIR, '..');
const NOW = new Date('2026-12-20T12:00:00.000Z');

function jsonResponse(payload, status = 200, contentType = 'application/json') {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null)},
        json: async () => (typeof payload === 'string' ? JSON.parse(payload) : payload),
        text: async () => text,
    };
}

test('loadStoreConfig reads Chrome and Firefox IDs from ecosystem-compatibility.json and supports env overrides', () => {
    const defaults = loadStoreConfig({env: {}});
    assert.equal(defaults.chrome.id, 'djnlaiohfaaifbibleebjggkghlmcpcj');
    assert.equal(defaults.firefox.id, '{3096bd53-3bda-4556-b076-ebf47442a5c1}');
    assert.equal(defaults.edge.id, 'kakgmllfpjldjhcnkghpplmlbnmcoflp');

    const overridden = loadStoreConfig({
        env: {
            CHROME_EXTENSION_ID: 'customchromeid',
            EDGE_STORE_ID: 'customedgeid',
            FIREFOX_EXTENSION_ID: 'custom@firefox',
            CHROME_REVIEWS_ENDPOINT: 'https://reviews.example.org/chrome.json',
            EDGE_REVIEWS_ENDPOINT: 'https://reviews.example.org/edge.json',
        },
    });
    assert.equal(overridden.chrome.id, 'customchromeid');
    assert.equal(overridden.chrome.customEndpoint, 'https://reviews.example.org/chrome.json');
    assert.equal(overridden.edge.id, 'customedgeid');
    assert.equal(overridden.edge.customEndpoint, 'https://reviews.example.org/edge.json');
    assert.equal(overridden.firefox.id, 'custom@firefox');
});

test('Firefox AMO adapter normalizes v5 ratings and stops pagination after cutoff date', async () => {
    const config = loadStoreConfig({env: {}}).firefox;
    const requestedUrls = [];
    const fetchImpl = async (url) => {
        requestedUrls.push(url);
        if (requestedUrls.length === 1) {
            return jsonResponse({
                next: 'https://addons.mozilla.org/api/v5/ratings/rating/?page=2',
                results: [
                    {
                        id: 1001,
                        score: 5,
                        body: 'Best open-source bilingual translator! Super clean UI.',
                        created: '2026-12-19T10:00:00Z',
                        user: {name: 'Alice'},
                        version: {version: '0.0.44'},
                    },
                    {
                        id: 1002,
                        score: 2,
                        body: 'YouTube 双语字幕排版错乱，希望修复。',
                        created: '2026-12-18T08:00:00Z',
                        user: {name: 'Bob'},
                        version: {version: '0.0.44'},
                    },
                ],
            });
        }
        return jsonResponse({
            next: 'https://addons.mozilla.org/api/v5/ratings/rating/?page=3',
            results: [
                {
                    id: 1003,
                    score: 4,
                    body: 'Older review outside window',
                    created: '2026-11-01T00:00:00Z',
                    user: {name: 'OldUser'},
                    version: {version: '0.0.40'},
                },
            ],
        });
    };

    const cutoffDate = new Date('2026-12-13T12:00:00Z');
    const result = await fetchFirefoxAmoReviews(config, {fetchImpl, cutoffDate});
    assert.equal(result.status, 'ok');
    assert.equal(requestedUrls.length, 2, 'Should stop once older review exceeds cutoff');
    assert.equal(result.reviews.length, 3);
    assert.equal(result.reviews[0].version, '0.0.44');
});

test('Edge Add-ons and Chrome Web Store adapters handle normal payloads and graceful degradation on block/rate-limit', async () => {
    const config = loadStoreConfig({
        env: {CHROME_REVIEWS_ENDPOINT: 'https://feed.example.org/cws.json'},
    });

    const edgeOk = await fetchEdgeAddonsReviews(config.edge, {
        fetchImpl: async () => jsonResponse({
            reviews: [
                {
                    reviewId: 'edge-1',
                    rating: 1,
                    reviewTitle: 'API Key error 429',
                    reviewText: 'OpenAI API key keeps hitting rate limit and crashing.',
                    reviewerName: 'EdgeUser',
                    createdDate: '2026-12-17T09:00:00Z',
                },
            ],
        }),
    });
    assert.equal(edgeOk.status, 'ok');
    assert.equal(edgeOk.reviews.length, 1);
    assert.equal(edgeOk.reviews[0].rating, 1);

    const edgeRateLimited = await fetchEdgeAddonsReviews(config.edge, {
        fetchImpl: async () => jsonResponse('Too Many Requests', 429, 'text/plain'),
    });
    assert.equal(edgeRateLimited.status, 'rate-limited');
    assert.equal(edgeRateLimited.reviews.length, 0);

    // Edge SPA fallback HTML degrades cleanly and enriches with live public catalog metadata instead of JSON SyntaxError
    const edgeHtmlCalls = [];
    const edgeHtmlFallback = await fetchEdgeAddonsReviews(config.edge, {
        fetchImpl: async (url) => {
            edgeHtmlCalls.push(url);
            if (url.includes('getproductdetailsbycrxid')) {
                return jsonResponse({version: '0.0.44', averageRating: 3.2, ratingCount: 8, activeInstallCount: 14267});
            }
            return jsonResponse('\r\n<!DOCTYPE html><html><body>Edge Store SPA</body></html>', 200, 'text/html; charset=utf-8');
        },
    });
    assert.equal(edgeHtmlCalls.length, 2);
    assert.equal(edgeHtmlFallback.status, 'degraded');
    assert.equal(edgeHtmlFallback.reviews.length, 0);
    assert.doesNotMatch(edgeHtmlFallback.error, /Unexpected token/i);
    assert.match(edgeHtmlFallback.error, /v0\.0\.44.*3\.2★.*8 ratings.*14267 installs/);
    assert.deepEqual(edgeHtmlFallback.metadata, {version: '0.0.44', averageRating: 3.2, ratingCount: 8, activeInstallCount: 14267});

    // Edge custom feed non-JSON response reports clear config error without calling product details fallback
    const edgeCustomNonJson = await fetchEdgeAddonsReviews(
        {...config.edge, customEndpoint: 'https://feed.example.org/edge.html'},
        {
            fetchImpl: async () => jsonResponse('<html>not json</html>', 200, 'text/html'),
        },
    );
    assert.equal(edgeCustomNonJson.status, 'degraded');
    assert.equal(edgeCustomNonJson.error, 'EDGE_REVIEWS_ENDPOINT did not return JSON');

    // Edge custom feed JSON response parses normally
    const edgeCustomOk = await fetchEdgeAddonsReviews(
        {...config.edge, customEndpoint: 'https://feed.example.org/edge.json'},
        {
            fetchImpl: async (url) => {
                assert.equal(url, 'https://feed.example.org/edge.json');
                return jsonResponse({reviews: [{id: 'e-feed-1', rating: 4, body: 'Good', createdAt: '2026-12-19T00:00:00Z'}]});
            },
        },
    );
    assert.equal(edgeCustomOk.status, 'ok');
    assert.equal(edgeCustomOk.reviews.length, 1);

    // Edge metadata fallback failure degrades silently without throwing
    const edgeHtmlMetaFail = await fetchEdgeAddonsReviews(config.edge, {
        fetchImpl: async (url) => {
            if (url.includes('getproductdetailsbycrxid')) {
                throw new Error('network error');
            }
            return jsonResponse('<!DOCTYPE html><html></html>', 200, 'text/html');
        },
    });
    assert.equal(edgeHtmlMetaFail.status, 'degraded');
    assert.equal(edgeHtmlMetaFail.metadata, undefined);
    assert.match(edgeHtmlMetaFail.error, /does not expose a public individual reviews JSON API/);

    const chromeFeedOk = await fetchChromeWebStoreReviews(config.chrome, {
        fetchImpl: async () => jsonResponse({
            reviews: [
                {
                    id: 'cws-1',
                    rating: 3,
                    body: '翻译质量不错，但是网页太长的时候有点卡顿。',
                    author: 'ChromeReader',
                    createdAt: '2026-12-19T15:00:00Z',
                },
            ],
        }),
    });
    assert.equal(chromeFeedOk.status, 'ok');
    assert.equal(chromeFeedOk.reviews.length, 1);

    // Chrome anti-bot gate degrades gracefully without any bypass attempt
    const chromeBlocked = await fetchChromeWebStoreReviews(
        {...config.chrome, customEndpoint: null},
        {
            fetchImpl: async () => jsonResponse('<html><body>Please verify you are human - reCAPTCHA</body></html>', 200, 'text/html'),
        },
    );
    assert.equal(chromeBlocked.status, 'blocked');
    assert.match(chromeBlocked.error, /anti-bot/i);

    // Chrome JSON-LD extraction fallback works when structured data is present
    const chromeJsonLd = await fetchChromeWebStoreReviews(
        {...config.chrome, customEndpoint: null},
        {
            fetchImpl: async () => jsonResponse(
                '<html><script type="application/ld+json">{"@type":"SoftwareApplication","review":[{"@type":"Review","reviewRating":{"ratingValue":5},"reviewBody":"Great extension!","author":{"name":"LDUser"},"datePublished":"2026-12-19T00:00:00Z"}]}</script></html>',
                200,
                'text/html',
            ),
        },
    );
    assert.equal(chromeJsonLd.status, 'ok');
    assert.equal(chromeJsonLd.reviews.length, 1);
    assert.equal(chromeJsonLd.reviews[0].author, 'LDUser');
});

test('buildReviewsDigest filters by --days, clusters themes, highlights <=3 star complaints, and renders Markdown', () => {
    const storeResults = [
        {
            store: 'firefox',
            name: 'Firefox Add-ons (AMO)',
            storeUrl: 'https://addons.mozilla.org/en-US/firefox/addon/fluentread/reviews/',
            status: 'ok',
            reviews: [
                {
                    store: 'firefox',
                    id: 'ff-1',
                    rating: 5,
                    title: 'Awesome!',
                    body: 'Love the clean floating ball UI and fast translation.',
                    author: 'Alice',
                    version: '0.0.44',
                    createdAt: '2026-12-19T10:00:00.000Z',
                },
                {
                    store: 'firefox',
                    id: 'ff-2',
                    rating: 2,
                    title: '排版错乱',
                    body: 'GitHub 页面排版错乱，部分正文漏翻。',
                    author: 'Bob',
                    version: '0.0.44',
                    createdAt: '2026-12-18T10:00:00.000Z',
                },
                {
                    store: 'firefox',
                    id: 'ff-old',
                    rating: 1,
                    title: 'Very old complaint',
                    body: 'Should be excluded by 7-day window',
                    author: 'Old',
                    version: '0.0.30',
                    createdAt: '2026-11-01T10:00:00.000Z',
                },
            ],
        },
        {
            store: 'edge',
            name: 'Microsoft Edge Add-ons',
            storeUrl: 'https://microsoftedge.microsoft.com/addons/detail/kakgmllfpjldjhcnkghpplmlbnmcoflp',
            status: 'ok',
            reviews: [
                {
                    store: 'edge',
                    id: 'ed-1',
                    rating: 1,
                    title: 'OpenAI 429',
                    body: 'API key configuration fails and throws 429 error.',
                    author: 'Carol',
                    version: '0.0.44',
                    createdAt: '2026-12-19T12:00:00.000Z',
                },
            ],
        },
        {
            store: 'chrome',
            name: 'Chrome Web Store',
            storeUrl: 'https://chromewebstore.google.com/detail/djnlaiohfaaifbibleebjggkghlmcpcj/reviews',
            status: 'blocked',
            error: 'HTTP 403',
            reviews: [],
        },
    ];

    const digest = buildReviewsDigest(storeResults, {days: 7, now: NOW});
    assert.equal(digest.weekKey, getIsoWeekKey(NOW));
    assert.equal(digest.overall.count, 3, 'Old review outside 7-day window must be filtered out');
    assert.equal(digest.overall.actionableCount, 2);
    assert.equal(digest.overall.healthyStores, 2);
    assert.equal(digest.overall.totalStores, 3);
    assert.deepEqual(digest.overall.distribution, {1: 1, 2: 1, 3: 0, 4: 0, 5: 1});
    assert.equal(digest.actionableComplaints[0].id, 'ed-1', '1-star review sorted before 2-star');
    assert.equal(digest.actionableComplaints[1].id, 'ff-2');

    const themeIds = digest.themes.map((t) => t.id);
    assert.ok(themeIds.includes('site-compatibility'));
    assert.ok(themeIds.includes('api-config'));
    assert.ok(themeIds.includes('praise'));

    const markdown = renderMarkdownDigest(digest);
    assert.ok(markdown.startsWith(digest.marker));
    assert.match(markdown, /Per-Store Breakdown/);
    assert.match(markdown, /Store Fetch Status Notes/);
    assert.match(markdown, /Actionable Complaints \(<= 3★\)/);
    assert.match(markdown, /\[EDGE\] ★☆☆☆☆ \(1\/5\)/);
    assert.match(markdown, /\[FIREFOX\] ★★☆☆☆ \(2\/5\)/);
    assert.equal(markdown.includes('Very old complaint'), false);
});

test('classifyReviewThemes categorizes bilingual reviews properly', () => {
    assert.ok(classifyReviewThemes({rating: 2, title: '', body: '翻译不准，机翻味太重'}).includes('translation-quality'));
    assert.ok(classifyReviewThemes({rating: 1, title: '', body: 'Too slow and high memory crash'}).includes('performance'));
    assert.deepEqual(classifyReviewThemes({rating: 5, title: '', body: '👍'}), ['praise']);
    assert.deepEqual(classifyReviewThemes({rating: 2, title: '', body: 'meh'}), ['other']);
});

test('publishDigest honors --dry-run, creates/updates weekly issue idempotently, and redacts webhook URLs', async () => {
    const {digest, markdown} = await collectStoreReviewsDigest({
        days: 7,
        now: NOW,
        fixtureReviewsByStore: {
            chrome: [],
            edge: [],
            firefox: [{id: 'f1', rating: 3, body: 'Slightly slow on long pages', createdAt: '2026-12-19T00:00:00Z'}],
        },
    });

    // Dry-run performs no network requests
    const dryPublish = await publishDigest(digest, markdown, {
        publishIssue: true,
        webhookUrl: 'https://hooks.example.org/webhook/secret-path-token',
        repo: 'FluentRead/FluentRead',
        dryRun: true,
        fetchImpl: async () => {
            throw new Error('Must not fetch in dry-run');
        },
    });
    assert.equal(dryPublish.mode, 'dry-run');
    assert.equal(dryPublish.issue.action, 'dry-run');
    assert.equal(dryPublish.webhook.action, 'dry-run');

    // Apply creates issue when marker not found, and posts webhook
    const calls = [];
    const env = {GITHUB_TOKEN: 'fixture-token-not-real', GITHUB_REPOSITORY: 'FluentRead/FluentRead'};
    const created = await publishDigest(digest, markdown, {
        publishIssue: true,
        webhookUrl: 'https://hooks.example.org/webhook/secret-token-xyz',
        env,
        dryRun: false,
        fetchImpl: async (url, init) => {
            calls.push({url, method: init.method});
            if (init.method === 'GET') return jsonResponse([]);
            if (url.includes('/issues')) return jsonResponse({number: 88});
            return jsonResponse({ok: true});
        },
    });
    assert.equal(created.issue.action, 'created');
    assert.equal(created.issue.issueNumber, 88);
    assert.equal(created.webhook.action, 'posted');

    // Apply updates existing weekly issue instead of creating duplicate
    const updated = await publishDigest(digest, markdown, {
        publishIssue: true,
        env,
        dryRun: false,
        fetchImpl: async (url, init) => {
            if (init.method === 'GET') {
                return jsonResponse([{number: 88, body: `${digest.marker}\nOld body`}]);
            }
            assert.equal(init.method, 'PATCH');
            assert.match(url, /\/issues\/88$/);
            return jsonResponse({number: 88});
        },
    });
    assert.equal(updated.issue.action, 'updated');
    assert.equal(updated.issue.issueNumber, 88);

    // Webhook secret redaction
    const redacted = redactSecrets('Failed POST https://hooks.slack.com/services/T000/B000/SUPERSECRET');
    assert.equal(redacted.includes('SUPERSECRET'), false);
    assert.match(redacted, /\[REDACTED_WEBHOOK\]/);
});

test('CLI supports --help, --dry-run offline fixtures, output files, and $GITHUB_STEP_SUMMARY', () => {
    const scriptPath = path.join(PROJECT_ROOT, 'scripts/community/store-reviews-digest.mjs');
    const helpRes = spawnSync(process.execPath, [scriptPath, '--help'], {encoding: 'utf8'});
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--days/);
    assert.match(helpRes.stdout, /--dry-run/);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'fluentread-reviews-test-'));
    try {
        const fixturesPath = path.join(tmpDir, 'fixtures.json');
        const outMd = path.join(tmpDir, 'digest.md');
        const outJson = path.join(tmpDir, 'digest.json');
        const summaryFile = path.join(tmpDir, 'step-summary.md');
        const nowIso = new Date().toISOString();

        writeFileSync(fixturesPath, JSON.stringify({
            chrome: [{id: 'c1', rating: 5, body: 'Great bilingual reading!', createdAt: nowIso}],
            edge: [{id: 'e1', rating: 2, body: 'Layout broken on Reddit', createdAt: nowIso}],
            firefox: [{id: 'f1', rating: 4, body: '好用，感谢开源', createdAt: nowIso}],
        }));

        const runRes = spawnSync(
            process.execPath,
            [
                scriptPath,
                '--dry-run',
                '--days', '7',
                '--fixtures-json', fixturesPath,
                '--out-md', outMd,
                '--out-json', outJson,
                '--step-summary',
            ],
            {
                encoding: 'utf8',
                env: {...process.env, GITHUB_STEP_SUMMARY: summaryFile},
            },
        );
        assert.equal(runRes.status, 0, runRes.stderr);
        assert.match(runRes.stdout, /\[reviews-digest\] mode=dry-run/);

        const mdContent = readFileSync(outMd, 'utf8');
        const jsonContent = JSON.parse(readFileSync(outJson, 'utf8'));
        const summaryContent = readFileSync(summaryFile, 'utf8');
        assert.equal(jsonContent.digest.overall.count, 3);
        assert.equal(jsonContent.digest.overall.actionableCount, 1);
        assert.match(mdContent, /Layout broken on Reddit/);
        assert.equal(summaryContent.trim(), mdContent.trim());
    } finally {
        rmSync(tmpDir, {recursive: true, force: true});
    }
});

test('store-reviews-digest workflow meets security, schedule, and artifact invariants', () => {
    const workflow = readFileSync(path.join(PROJECT_ROOT, '.github/workflows/store-reviews-digest.yml'), 'utf8');
    assert.match(workflow, /cron:\s*'0 2 \* \* 1'/u);
    assert.match(workflow, /workflow_dispatch:/u);
    assert.match(workflow, /permissions:\s*\n\s*contents:\s*read\s*\n\s*issues:\s*write/u);
    assert.match(workflow, /concurrency:/u);
    assert.match(workflow, /timeout-minutes:\s*\d+/u);
    assert.match(workflow, /persist-credentials:\s*false/u);
    assert.match(workflow, /actions\/checkout@v6/u);
    assert.match(workflow, /actions\/setup-node@v6/u);
    assert.match(workflow, /actions\/upload-artifact@v4/u);

    const runBlocks = [...workflow.matchAll(/run:\s*\|\n((?:[ \t]+.*\n?)*)/gu)].map((m) => m[1]);
    assert.ok(runBlocks.length > 0);
    for (const block of runBlocks) {
        assert.equal(/\$\{\{/u.test(block), false, 'run: block must not interpolate GitHub expressions');
    }
});
