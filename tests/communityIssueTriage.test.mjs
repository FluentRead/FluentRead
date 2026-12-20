import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    TRIAGE_MARKER,
    analyzeIssue,
    applyTriage,
    checkReproductionInfo,
    classifyIssue,
    detectPrimaryLanguage,
    extractUrlsAndHosts,
    fetchGitHubIssueContext,
    findSimilarIssues,
    loadSiteAdaptationCatalog,
    matchSiteRulesForTargets,
    parseIssueFormFields,
    redactSecrets,
} from '../scripts/community/triage-issue.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TEST_DIR, '..');
const CATALOG_DIR = path.join(PROJECT_ROOT, 'src/core/site-adaptation/catalog');

test('parseIssueFormFields parses bilingual form sections and ignores _No response_', () => {
    const body = [
        '### Browser / 浏览器',
        '',
        'Chrome',
        '',
        '### FluentRead Version / 扩展版本',
        '',
        '0.0.44',
        '',
        '### Affected URL / 问题页面链接',
        '',
        '_No response_',
        '',
        '### Steps to Reproduce / 复现步骤',
        '',
        '1. Open https://news.example.org/post/1',
        '2. Click Translate page',
    ].join('\n');

    const fields = parseIssueFormFields(body);
    assert.equal(fields.browser, 'Chrome');
    assert.equal(fields.version, '0.0.44');
    assert.equal(fields.url, undefined);
    assert.match(fields.steps, /Click Translate page/);
});

test('extractUrlsAndHosts extracts valid public hosts while ignoring screenshot/repo attachments', () => {
    const text = [
        'Screenshot: https://user-images.githubusercontent.com/123/img.png',
        'Attachment: https://github.com/user-attachments/assets/abc',
        'Repo link: https://github.com/FluentRead/FluentRead/issues/1',
        'Affected page: https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API.',
        'Also broken on https://news.ycombinator.com/item?id=42)',
    ].join('\n');

    const targets = extractUrlsAndHosts(text, {url: 'example.org/blog/post'});
    const hosts = targets.map((t) => t.hostname);
    assert.deepEqual(hosts, ['developer.mozilla.org', 'news.ycombinator.com', 'example.org']);
    assert.equal(targets[0].pathname, '/en-US/docs/Web/API/Fetch_API');
});

test('classifyIssue classifies Chinese & English issues accurately and flags needs-info when bug lacks repro details', () => {
    const incompleteBug = {
        number: 101,
        title: '[Bug]: 翻译报错无法使用',
        body: '点击翻译后直接报错，完全不能用了。',
        labels: [],
    };
    const res1 = classifyIssue(incompleteBug);
    assert.equal(res1.language, 'zh');
    assert.ok(res1.labels.includes('bug'));
    assert.ok(res1.labels.includes('needs-info'));
    assert.equal(res1.reproCheck.needsInfo, true);
    assert.ok(res1.reproCheck.missing.includes('version'));
    assert.ok(res1.reproCheck.missing.includes('steps'));

    const completeBug = {
        number: 102,
        title: '[Bug]: DeepL fails with 500 error',
        body: [
            '### Browser / 浏览器',
            'Firefox',
            '### FluentRead Version / 扩展版本',
            '0.0.44',
            '### Affected URL / 问题页面链接',
            'https://example.com/article',
            '### Translation Service / 翻译服务',
            'DeepL / DeepLX',
            '### Steps to Reproduce / 复现步骤',
            '1. Open https://example.com/article\n2. Press Alt+K and trigger full-page translation.',
        ].join('\n'),
        labels: [],
    };
    const res2 = classifyIssue(completeBug);
    assert.equal(res2.language, 'en');
    assert.deepEqual(res2.labels, ['bug']);
    assert.equal(res2.reproCheck.needsInfo, false);

    const i18nIssue = classifyIssue({
        number: 103,
        title: '[i18n] 界面翻译文案错误 - 日文界面设置项拼写问题',
        body: '设置页中的日文界面翻译存在错别字，希望能修正语言包文案。',
        labels: [],
    });
    assert.ok(i18nIssue.labels.includes('i18n'));

    const questionIssue = classifyIssue({
        number: 104,
        title: 'How do I configure Ollama local model with FluentRead?',
        body: 'Question: where can I enter my local Ollama endpoint in settings?',
        labels: [],
    });
    assert.deepEqual(questionIssue.labels, ['question']);

    const featureIssue = classifyIssue({
        number: 105,
        title: '[Feature]: 希望增加导出双语 EPUB 电子书功能',
        body: '### Feature Area / 功能模块\nDocument Translation\n### Proposed Solution / 建议方案\n希望增加一键导出双语 EPUB。',
        labels: [],
    });
    assert.deepEqual(featureIssue.labels, ['enhancement']);
});

test('findSimilarIssues detects duplicates in both English and Chinese using tokens, trigrams, and domain overlap', () => {
    const openIssues = [
        {
            number: 12,
            state: 'open',
            title: '[Site]: layout break on news.ycombinator.com comments',
            body: 'Comments overlap with vote arrows on https://news.ycombinator.com/item?id=99',
            html_url: 'https://github.com/FluentRead/FluentRead/issues/12',
        },
        {
            number: 18,
            state: 'open',
            title: 'YouTube 双语字幕在全屏模式下位置偏移',
            body: '在 https://www.youtube.com/watch?v=abc 全屏播放时双语字幕重叠偏移',
            html_url: 'https://github.com/FluentRead/FluentRead/issues/18',
        },
        {
            number: 25,
            state: 'open',
            title: 'PR should be ignored',
            body: 'https://news.ycombinator.com/item?id=99',
            pull_request: {url: 'https://api.github.com/repos/x/y/pulls/25'},
        },
        {
            number: 30,
            state: 'closed',
            title: '[Site]: layout break on news.ycombinator.com comments',
            body: 'Closed duplicate',
        },
    ];

    const enMatches = findSimilarIssues({
        number: 99,
        title: 'Hacker News layout broken on news.ycombinator.com',
        body: 'Comments overlap on https://news.ycombinator.com/item?id=100',
    }, openIssues);
    assert.equal(enMatches.length, 1);
    assert.equal(enMatches[0].number, 12);
    assert.deepEqual(enMatches[0].sharedHosts, ['news.ycombinator.com']);

    const zhMatches = findSimilarIssues({
        number: 100,
        title: 'YouTube 全屏播放双语字幕位置重叠偏移',
        body: '打开 https://www.youtube.com/watch?v=xyz 全屏看视频时字幕位置偏移重叠',
    }, openIssues);
    assert.equal(zhMatches.length, 1);
    assert.equal(zhMatches[0].number, 18);
    assert.deepEqual(zhMatches[0].sharedHosts, ['www.youtube.com']);
});

test('site-adaptation lookup matches built-in established/websites rules and drafts starter pack for unknown hosts', () => {
    const catalog = loadSiteAdaptationCatalog(CATALOG_DIR);
    assert.ok(catalog.length > 20, 'Expected real built-in site adaptation catalog rules');

    // Established rule match (discord.com /channels/*)
    const discordLookup = matchSiteRulesForTargets(
        [{hostname: 'discord.com', pathname: '/channels/123/456'}],
        catalog,
    );
    assert.ok(discordLookup.exactMatches.some((r) => r.id === 'discord-server-rail' && r.source === 'established'));

    // Websites rule match vs excluded path (MDN)
    const mdnDocs = matchSiteRulesForTargets(
        [{hostname: 'developer.mozilla.org', pathname: '/en-US/docs/Web/JavaScript'}],
        catalog,
    );
    assert.ok(mdnDocs.exactMatches.some((r) => r.id === 'mdn' && r.source === 'websites'));

    const mdnLogin = matchSiteRulesForTargets(
        [{hostname: 'developer.mozilla.org', pathname: '/login'}],
        catalog,
    );
    assert.ok(mdnLogin.hostOnlyMatches.some((r) => r.id === 'mdn' && r.pathMatched === false));

    // Unknown site -> drafts schema-valid starter rule pack
    const unknownSiteAnalysis = analyzeIssue({
        number: 201,
        title: '[Site]: Sidebar buttons should not be translated on docs.example-site.dev',
        body: [
            '### Target URL or Domain / 目标网址或域名',
            'https://docs.example-site.dev/guide/start',
            '### Issue Type / 适配问题类型',
            'Should exclude (UI, code, handles) / 应排除不应翻译（菜单、代码、用户名等）',
            '### Expected Behavior / 预期翻译效果',
            'Keep nav menu and code blocks untranslated.',
        ].join('\n'),
        labels: [],
    }, {catalogRules: catalog});

    assert.ok(unknownSiteAnalysis.labels.includes('site-adaptation'));
    assert.equal(unknownSiteAnalysis.siteAdaptation.hasExistingRule, false);
    assert.equal(unknownSiteAnalysis.siteAdaptation.starterPack.version, 1);
    assert.deepEqual(unknownSiteAnalysis.siteAdaptation.starterPack.rules[0].match.hosts, ['docs.example-site.dev']);
    assert.ok(Array.isArray(unknownSiteAnalysis.siteAdaptation.starterPack.rules[0].exclude));
    assert.ok(unknownSiteAnalysis.comment.startsWith(TRIAGE_MARKER));
    assert.match(unknownSiteAnalysis.comment, /Disable extension on this website/);
});

test('applyTriage respects --dry-run, applies via REST API with idempotency, and never double-comments', async () => {
    const issue = {
        number: 55,
        title: '[Bug]: 翻译失败',
        body: '直接报错，无法翻译。',
        labels: [],
    };
    const analysis = analyzeIssue(issue, {catalogRules: []});

    // Dry-run makes zero network calls
    let fetchCalls = 0;
    const dryRes = await applyTriage(analysis, {
        issue,
        comments: [],
        repo: 'FluentRead/FluentRead',
        dryRun: true,
        fetchImpl: async () => {
            fetchCalls += 1;
            throw new Error('fetch must not be called during dry-run');
        },
    });
    assert.equal(dryRes.mode, 'dry-run');
    assert.equal(fetchCalls, 0);
    assert.equal(dryRes.commentAction, 'create');

    // First --apply posts labels + comment
    const requests = [];
    const mockFetch = async (url, init) => {
        requests.push({url, method: init.method, body: init.body ? JSON.parse(init.body) : null});
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({id: 9001}),
        };
    };
    const env = {GITHUB_TOKEN: 'fixture-token-not-real', GITHUB_REPOSITORY: 'FluentRead/FluentRead'};
    const firstApply = await applyTriage(analysis, {
        issue,
        comments: [],
        env,
        dryRun: false,
        fetchImpl: mockFetch,
    });
    assert.equal(firstApply.mode, 'apply');
    assert.equal(firstApply.commentAction, 'create');
    assert.equal(firstApply.commentId, 9001);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, 'POST');
    assert.match(requests[0].url, /\/issues\/55\/labels$/);
    assert.equal(requests[1].method, 'POST');
    assert.match(requests[1].url, /\/issues\/55\/comments$/);

    // Second --apply with identical existing triage comment skips comment POST and label POST
    requests.length = 0;
    const secondApply = await applyTriage(analysis, {
        issue: {...issue, labels: analysis.labels.map((name) => ({name}))},
        comments: [{id: 9001, body: analysis.comment}],
        env,
        dryRun: false,
        fetchImpl: mockFetch,
    });
    assert.equal(secondApply.commentAction, 'skip-identical');
    assert.equal(requests.length, 0);

    // Edited issue that now supplies repro details removes needs-info and PATCHes existing comment (no duplicate POST)
    const editedIssue = {
        number: 55,
        title: '[Bug]: 翻译失败',
        body: '浏览器：Chrome 137\n版本：0.0.44\n网址：https://example.com\n复现步骤：\n1. 打开网页并点击全页翻译按钮\n2. 出现错误提示',
        labels: [{name: 'bug'}, {name: 'needs-info'}],
    };
    const editedAnalysis = analyzeIssue(editedIssue, {catalogRules: []});
    assert.equal(editedAnalysis.labels.includes('needs-info'), false);

    requests.length = 0;
    const thirdApply = await applyTriage(editedAnalysis, {
        issue: editedIssue,
        comments: [{id: 9001, body: analysis.comment}],
        env,
        dryRun: false,
        fetchImpl: mockFetch,
    });
    assert.equal(thirdApply.commentAction, 'update');
    assert.deepEqual(thirdApply.labelsRemoved, ['needs-info']);
    assert.equal(requests.some((r) => r.method === 'DELETE' && r.url.endsWith('/labels/needs-info')), true);
    assert.equal(requests.some((r) => r.method === 'PATCH' && r.url.endsWith('/issues/comments/9001')), true);
    assert.equal(requests.some((r) => r.method === 'POST' && r.url.endsWith('/comments')), false);
});

test('applyTriage falls back to no-shell gh invocation when token is absent and fetchGitHubIssueContext works', async () => {
    const ghCalls = [];
    const runGh = (args, opts) => {
        ghCalls.push({args, input: opts.input});
        if (args.at(-1).endsWith('/comments?per_page=100')) {
            return {status: 0, stdout: '[]', stderr: ''};
        }
        if (args.at(-1).includes('state=open')) {
            return {status: 0, stdout: '[]', stderr: ''};
        }
        if (args.at(-1).endsWith('/issues/7')) {
            return {status: 0, stdout: JSON.stringify({number: 7, title: '[Bug]: test', body: 'Broken', labels: []}), stderr: ''};
        }
        return {status: 0, stdout: JSON.stringify({id: 77}), stderr: ''};
    };

    const ctx = await fetchGitHubIssueContext({
        repo: 'FluentRead/FluentRead',
        issueNumber: 7,
        env: {},
        fetchImpl: undefined,
        runGh,
    });
    assert.equal(ctx.issue.number, 7);

    const analysis = analyzeIssue(ctx.issue, {catalogRules: []});
    ghCalls.length = 0;
    const applied = await applyTriage(analysis, {
        issue: ctx.issue,
        comments: [],
        repo: 'FluentRead/FluentRead',
        env: {},
        dryRun: false,
        fetchImpl: undefined,
        runGh,
    });
    assert.equal(applied.commentAction, 'create');
    assert.equal(ghCalls.length, 2);
    assert.equal(ghCalls[1].args[0], 'api');
    assert.ok(ghCalls[1].args.includes('--input'));
    assert.ok(JSON.parse(ghCalls[1].input).body.includes(TRIAGE_MARKER));
});

test('redactSecrets strips GitHub tokens, Bearer headers, and API keys', () => {
    const syntheticGh = `ghp_${'a'.repeat(36)}`;
    const syntheticOpenAi = `sk-proj-THIS_IS_A_SYNTHETIC_EXAMPLE_KEY`;
    const output = redactSecrets(`Authorization: Bearer secretToken123456 ${syntheticGh} ${syntheticOpenAi}`);
    assert.equal(output.includes(syntheticGh), false);
    assert.equal(output.includes('secretToken123456'), false);
    assert.match(output, /\[REDACTED_GH_TOKEN\]/);
    assert.match(output, /\[REDACTED_TOKEN\]/);
});

test('CLI supports --help and --dry-run offline execution cleanly', () => {
    const scriptPath = path.join(PROJECT_ROOT, 'scripts/community/triage-issue.mjs');
    const helpRes = spawnSync(process.execPath, [scriptPath, '--help'], {encoding: 'utf8'});
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--issue-json/);
    assert.match(helpRes.stdout, /--dry-run/);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'fluentread-triage-test-'));
    try {
        const issuePath = path.join(tmpDir, 'issue.json');
        const openPath = path.join(tmpDir, 'open.json');
        writeFileSync(issuePath, JSON.stringify({
            number: 404,
            title: '[Site]: untranslated article body on docs.example.net',
            body: 'URL: https://docs.example.net/intro\nArticle paragraphs are untranslated.',
            labels: [],
        }));
        writeFileSync(openPath, JSON.stringify([]));

        const dryRes = spawnSync(
            process.execPath,
            [scriptPath, '--dry-run', '--issue-json', issuePath, '--open-issues-json', openPath, '--json'],
            {encoding: 'utf8'},
        );
        assert.equal(dryRes.status, 0, dryRes.stderr);
        const parsed = JSON.parse(dryRes.stdout);
        assert.equal(parsed.action.mode, 'dry-run');
        assert.ok(parsed.analysis.labels.includes('site-adaptation'));
        assert.ok(parsed.analysis.comment.includes(TRIAGE_MARKER));
    } finally {
        rmSync(tmpDir, {recursive: true, force: true});
    }
});

test('issue-triage workflow and issue templates satisfy security and schema invariants', () => {
    const workflow = readFileSync(path.join(PROJECT_ROOT, '.github/workflows/issue-triage.yml'), 'utf8');
    assert.match(workflow, /permissions:\s*\n\s*contents:\s*read\s*\n\s*issues:\s*write/u);
    assert.match(workflow, /concurrency:/u);
    assert.match(workflow, /timeout-minutes:\s*\d+/u);
    assert.match(workflow, /persist-credentials:\s*false/u);
    assert.match(workflow, /actions\/checkout@v6/u);
    assert.match(workflow, /actions\/setup-node@v6/u);
    // Ensure untrusted issue title/body are NEVER interpolated anywhere in the workflow
    assert.equal(/\$\{\{[^}]*github\.event\.issue\.(?:title|body)/u.test(workflow), false);
    // Ensure run: block has zero ${{ ... }} interpolations
    const runBlocks = [...workflow.matchAll(/run:\s*\|\n((?:[ \t]+.*\n?)*)/gu)].map((m) => m[1]);
    assert.ok(runBlocks.length > 0);
    for (const block of runBlocks) {
        assert.equal(/\$\{\{/u.test(block), false, 'run: block must not interpolate GitHub expressions');
    }

    for (const template of ['bug_report.yml', 'site_adaptation.yml', 'feature_request.yml', 'config.yml']) {
        const content = readFileSync(path.join(PROJECT_ROOT, '.github/ISSUE_TEMPLATE', template), 'utf8');
        assert.ok(content.trim().length > 50, `${template} should be non-empty`);
    }
    assert.equal(detectPrimaryLanguage('你好世界，FluentRead 翻译测试'), 'zh');
    assert.equal(detectPrimaryLanguage('Hello world, FluentRead translation test'), 'en');
    assert.equal(checkReproductionInfo({title: '', body: ''}).needsInfo, true);
});
