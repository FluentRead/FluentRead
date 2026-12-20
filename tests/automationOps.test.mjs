import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
    checkUiAssetDrift,
    classifyChangedFiles,
    formatDriftMarkdown,
    parseArgs as parseDriftArgs,
    redactSecrets as redactDriftSecrets,
    verifyAssetManifest,
    verifyGuideUiManifest,
} from '../scripts/automation/check-ui-asset-drift.mjs';
import {
    buildTodoPack,
    extractPlaceholders,
    formatI18nReportMarkdown,
    normalizeLocaleCode,
    parseArgs as parseI18nArgs,
    runI18nSyncCheck,
    scanI18nCatalogs,
    SUPPORTED_LOCALES,
} from '../scripts/i18n/check-i18n-sync.mjs';
import {
    CHANNEL_FILES,
    generateAnnouncements,
    normalizeTag,
    parseArgs as parseAnnouncementArgs,
    parseReleaseNotes,
    redactSecrets as redactAnnouncementSecrets,
    writeAnnouncements,
} from '../scripts/release/generate-announcements.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const PILLAR4_WORKFLOWS = [
    '.github/workflows/refresh-ui-assets.yml',
    '.github/workflows/i18n-sync-check.yml',
    '.github/workflows/dependabot-auto-merge.yml',
    '.github/workflows/release-announcements.yml',
    '.github/workflows/update-contributors.yml',
];

async function makeTempDir(t, prefix) {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => rm(dir, {recursive: true, force: true}));
    return dir;
}

function runNodeScript(relScript, args = []) {
    return spawnSync(process.execPath, [path.join(REPO_ROOT, relScript), ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        shell: false,
        timeout: 30_000,
    });
}

// ---------------------------------------------------------------------------
// 1. UI Asset Drift Automation (scripts/automation/check-ui-asset-drift.mjs)
// ---------------------------------------------------------------------------

test('check-ui-asset-drift: parseArgs validates flags and defaults to dry-run', () => {
    const defaults = parseDriftArgs([]);
    assert.equal(defaults.dryRun, true);
    assert.equal(defaults.capture, false);
    assert.equal(defaults.strict, false);

    const parsed = parseDriftArgs([
        '--capture',
        '--base', 'origin/main',
        '--changed-files', 'src/app/popup/PopupApp.vue,docs/maintainers/marketing/asset-manifest.json',
        '--runtime', '/opt/pw',
        '--helper', '/opt/helper.cjs',
        '--strict',
        '--json',
    ]);
    assert.equal(parsed.capture, true);
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.base, 'origin/main');
    assert.deepEqual(parsed.changedFiles, [
        'src/app/popup/PopupApp.vue',
        'docs/maintainers/marketing/asset-manifest.json',
    ]);
    assert.equal(parsed.strict, true);
    assert.equal(parsed.json, true);

    assert.equal(parseDriftArgs(['--help']).help, true);
    assert.throws(() => parseDriftArgs(['--unknown-flag']), /Unknown argument/u);
    assert.throws(() => parseDriftArgs(['--base']), /Missing value/u);
});

test('check-ui-asset-drift: classifyChangedFiles maps UI/docs sources to exact capture targets', () => {
    const both = classifyChangedFiles(['src/app/popup/PopupApp.vue']);
    assert.deepEqual(Object.keys(both).sort(), ['docs-ui', 'product-assets']);

    const docsOnly = classifyChangedFiles(['src/ui/components/UiLanguageOnboarding.vue']);
    assert.deepEqual(Object.keys(docsOnly), ['docs-ui']);

    const productOnly = classifyChangedFiles(['assets/brand/icon-512.png']);
    assert.deepEqual(Object.keys(productOnly), ['product-assets']);

    const none = classifyChangedFiles(['README.md', 'scripts/release/publish.mjs']);
    assert.deepEqual(Object.keys(none), []);
});

test('check-ui-asset-drift: verifies asset manifests, detects missing/size-drifted files, and diffs hashes on capture', async t => {
    const root = await makeTempDir(t, 'fluentread-drift-fixture-');
    await mkdir(path.join(root, 'docs/public/screenshots/ui/zh-CN'), {recursive: true});
    await mkdir(path.join(root, 'docs/public/screenshots'), {recursive: true});
    await mkdir(path.join(root, 'docs/.vitepress/theme'), {recursive: true});
    await mkdir(path.join(root, 'docs/maintainers/marketing'), {recursive: true});

    const uiShot = path.join(root, 'docs/public/screenshots/ui/zh-CN/popup.webp');
    const prodShot = path.join(root, 'docs/public/screenshots/translation.webp');
    await writeFile(uiShot, Buffer.from('UI-WEBP-V1'));
    await writeFile(prodShot, Buffer.from('PROD-WEBP-V1'));

    await writeFile(path.join(root, 'docs/.vitepress/theme/guide-ui.json'), JSON.stringify({
        'zh-CN': {
            popup: {src: '/screenshots/ui/zh-CN/popup.webp', width: 640, height: 924, points: []},
        },
    }, null, 2));
    await writeFile(path.join(root, 'docs/maintainers/marketing/asset-manifest.json'), JSON.stringify({
        entries: [
            {
                file: 'docs/public/screenshots/translation.webp',
                source: 'docs/maintainers/marketing/source/screenshots/translation.png',
                kind: 'web-lossless',
                bytes: Buffer.from('PROD-WEBP-V1').length,
            },
        ],
    }, null, 2));

    // Clean manifests + unrelated changed file
    const cleanReport = checkUiAssetDrift({root, changedFiles: ['README.md']});
    assert.equal(cleanReport.status, 'clean');
    assert.equal(cleanReport.hasDrift, false);
    assert.equal(cleanReport.manifests.guideUi.verifiedEntries, 1);
    assert.equal(cleanReport.manifests.productAssets.verifiedEntries, 1);

    // Dry-run drift report with UI change
    const driftReport = checkUiAssetDrift({root, changedFiles: ['src/ui/components/UiLanguageOnboarding.vue']});
    assert.equal(driftReport.status, 'drift-detected');
    assert.equal(driftReport.hasDrift, true);
    assert.deepEqual(driftReport.affectedTargetIds, ['docs-ui']);
    assert.equal(driftReport.mode, 'dry-run');
    const md = formatDriftMarkdown(driftReport);
    assert.match(md, /UI & Docs Asset Drift Report/u);
    assert.match(md, /capture-docs-ui\.cjs/u);

    // Capture mode requires runtime & helper
    assert.throws(() => checkUiAssetDrift({
        root,
        changedFiles: ['src/ui/components/UiLanguageOnboarding.vue'],
        capture: true,
        dryRun: false,
    }), /--capture requires both/u);

    // Capture mode with injected runCommand updates screenshot and reports hash diff
    const invoked = [];
    const capturedReport = checkUiAssetDrift({
        root,
        changedFiles: ['src/ui/components/UiLanguageOnboarding.vue'],
        capture: true,
        dryRun: false,
        runtime: '/fake/runtime',
        helper: '/fake/helper.cjs',
        runCommand: (cmd, args) => {
            invoked.push([cmd, ...args]);
            return spawnSync(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(uiShot)}, 'UI-WEBP-V2-UPDATED')`], {
                encoding: 'utf8',
                shell: false,
            });
        },
    });
    assert.equal(invoked.length, 1);
    assert.equal(capturedReport.mode, 'capture');
    assert.deepEqual(capturedReport.captureExecution.outputDiff.changed, [
        'docs/public/screenshots/ui/zh-CN/popup.webp',
    ]);

    // Size mismatch & missing file detection
    await writeFile(prodShot, Buffer.from('PROD-WEBP-V2-LONGER'));
    await rm(uiShot);
    const brokenGuide = verifyGuideUiManifest(root);
    const brokenAssets = verifyAssetManifest(root);
    assert.deepEqual(brokenGuide.missingFiles, ['docs/public/screenshots/ui/zh-CN/popup.webp']);
    assert.equal(brokenAssets.sizeMismatches.length, 1);
    const brokenReport = checkUiAssetDrift({root, changedFiles: []});
    assert.equal(brokenReport.status, 'integrity-error');
    assert.equal(brokenReport.hasDrift, true);
});

test('check-ui-asset-drift: redacts secrets and handles unsafe git refs cleanly', () => {
    const fakeGhToken = `${'ghp'}_${'a'.repeat(24)}`;
    const redacted = redactDriftSecrets(`Authorization: Bearer secret_token_1234567890 and ${fakeGhToken}`);
    assert.ok(!redacted.includes('secret_token_1234567890'));
    assert.ok(!redacted.includes(fakeGhToken));
    assert.match(redacted, /\[REDACTED\]/u);

    const report = checkUiAssetDrift({root: REPO_ROOT, base: '--malicious-flag'});
    assert.match(report.warning || '', /Ignored unsafe git base ref/u);
});

test('check-ui-asset-drift: CLI --help and real repo --dry-run succeed with exit 0', () => {
    const helpRes = runNodeScript('scripts/automation/check-ui-asset-drift.mjs', ['--help']);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /Usage: node scripts\/automation\/check-ui-asset-drift\.mjs/u);

    const dryRes = runNodeScript('scripts/automation/check-ui-asset-drift.mjs', ['--dry-run', '--changed-files', 'README.md', '--json']);
    assert.equal(dryRes.status, 0);
    const report = JSON.parse(dryRes.stdout);
    assert.equal(report.status, 'clean');
    assert.ok(report.manifests.guideUi.verifiedEntries > 0);
    assert.ok(report.manifests.productAssets.verifiedEntries > 0);
});

// ---------------------------------------------------------------------------
// 2. i18n Incremental Sync Automation (scripts/i18n/check-i18n-sync.mjs)
// ---------------------------------------------------------------------------

test('check-i18n-sync: placeholder extraction and locale normalization', () => {
    assert.deepEqual(extractPlaceholders('Hello {name}, {count} items (%s, {{extra}})'), ['%s', '{count}', '{name}', '{{extra}}']);
    assert.deepEqual(extractPlaceholders('Plain text without params'), []);
    assert.equal(normalizeLocaleCode('en'), 'en-US');
    assert.equal(normalizeLocaleCode('zh'), 'zh-CN');
    assert.equal(normalizeLocaleCode('ja-JP'), 'ja-JP');

    const args = parseI18nArgs(['--canonical', 'en', '--strict', '--dry-run', '--catalog', 'dictionary-workspace']);
    assert.equal(args.canonical, 'en-US');
    assert.equal(args.strict, true);
    assert.equal(args.dryRun, true);
    assert.deepEqual(args.catalogs, ['dictionary-workspace']);
    assert.throws(() => parseI18nArgs(['--canonical', 'xx-YY']), /Unsupported canonical locale/u);
});

test('check-i18n-sync: detects missing, extra, empty, placeholder mismatch, scaffold stub, and writes non-destructive todo pack', async t => {
    const root = await makeTempDir(t, 'fluentread-i18n-fixture-');
    const messagesDir = path.join(root, 'src/core/i18n/messages');
    const featureDir = path.join(messagesDir, 'sample-feature');
    await mkdir(featureDir, {recursive: true});

    const canonicalPayload = {
        'sample.title': '示例标题',
        'sample.greeting': '你好 {name}，共 {count} 条',
        'sample.emptyCheck': '非空文案',
        'sample.stubCheck': '脚手架文案',
    };

    for (const locale of SUPPORTED_LOCALES) {
        let payload = {...canonicalPayload};
        if (locale === 'en-US') {
            payload = {
                'sample.title': 'Sample Title',
                // missing 'sample.greeting'
                'sample.emptyCheck': '   ',
                'sample.stubCheck': '[en-US] sample.stubCheck',
                'sample.orphanKey': 'Orphan value',
            };
        } else if (locale === 'ja-JP') {
            payload = {
                'sample.title': 'サンプル',
                'sample.greeting': 'こんにちは {user}', // placeholder mismatch: missing {count}, wrong {user}
                'sample.emptyCheck': '空でない',
                'sample.stubCheck': 'テキスト',
            };
        }
        await writeFile(path.join(featureDir, `${locale}.json`), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }

    const beforeEnContent = await readFile(path.join(featureDir, 'en-US.json'), 'utf8');
    const todoPath = path.join(root, 'out/todo.json');
    const reportJsonPath = path.join(root, 'out/report.json');
    const reportMdPath = path.join(root, 'out/report.md');

    const {report, markdown, todoPack} = runI18nSyncCheck({
        root,
        dir: messagesDir,
        canonical: 'zh-CN',
        writeTodo: todoPath,
        reportJson: reportJsonPath,
        reportMd: reportMdPath,
        dryRun: false,
    });

    assert.equal(report.status, 'drift-detected');
    assert.equal(report.hasIssues, true);
    assert.equal(report.totals.missingKeys, 1);
    assert.equal(report.totals.extraKeys, 1);
    assert.equal(report.totals.emptyValues, 1);
    assert.equal(report.totals.placeholderMismatches, 1);
    assert.equal(report.totals.scaffoldStubs, 1);
    assert.match(markdown, /<!-- fluentread-i18n-sync -->/u);
    assert.match(markdown, /sample-feature/u);

    // Todo pack captures actionable translation tasks without modifying existing locale files
    assert.equal(todoPack.totalTasks, 4);
    assert.equal(todoPack.locales['en-US'].length, 3);
    assert.equal(todoPack.locales['ja-JP'].length, 1);
    assert.equal(existsSync(todoPath), true);
    assert.equal(existsSync(reportJsonPath), true);
    assert.equal(existsSync(reportMdPath), true);
    assert.equal(await readFile(path.join(featureDir, 'en-US.json'), 'utf8'), beforeEnContent);

    // Verify dry-run writes nothing
    const dryTodoPath = path.join(root, 'out/dry-todo.json');
    runI18nSyncCheck({
        root,
        dir: messagesDir,
        canonical: 'zh-CN',
        writeTodo: dryTodoPath,
        dryRun: true,
    });
    assert.equal(existsSync(dryTodoPath), false);
});

test('check-i18n-sync: real FluentRead stable catalogs pass strict check cleanly', () => {
    const report = scanI18nCatalogs({root: REPO_ROOT});
    assert.equal(report.status, 'clean');
    assert.equal(report.totals.totalIssues, 0);
    assert.ok(report.totals.catalogsScanned >= 50);
    assert.match(formatI18nReportMarkdown(report), /`clean`/u);

    const cli = runNodeScript('scripts/i18n/check-i18n-sync.mjs', ['--strict', '--dry-run']);
    assert.equal(cli.status, 0);
});

// ---------------------------------------------------------------------------
// 3. Release Announcements (scripts/release/generate-announcements.mjs)
// ---------------------------------------------------------------------------

test('generate-announcements: parses notes, redacts secrets, and generates all 4 channels', async t => {
    const outDir = await makeTempDir(t, 'fluentread-announce-');
    const args = parseAnnouncementArgs(['--tag', 'v0.0.44', '--dry-run', '--out-dir', outDir]);
    assert.equal(args.tag, 'v0.0.44');
    assert.equal(args.dryRun, true);
    assert.throws(() => normalizeTag('not-a-tag'), /Invalid release tag/u);
    assert.equal(normalizeTag('0.0.45-rc.1').prerelease, true);

    const rawNotes = [
        '<!-- fluentread-release {"schemaVersion":1} -->',
        '# FluentRead v0.0.44',
        '',
        '## Highlights',
        '- Added subdomain exclusion rules for site translation.',
        '- Improved PDF formula preservation and streaming latency.',
        '',
        '## Fixes',
        `- Fixed leaked token handling (example: ${'ghp'}_${'b'.repeat(24)}).`,
    ].join('\n');

    const parsed = parseReleaseNotes(rawNotes);
    assert.equal(parsed.highlights.length, 3);
    assert.ok(!parsed.raw.includes(`${'ghp'}_${'b'.repeat(24)}`));
    assert.ok(redactAnnouncementSecrets('Bearer abcdefghijklmnop1234').includes('[REDACTED]'));

    const manifest = {
        tag: 'v0.0.44',
        productVersion: '0.0.44',
        assets: [
            {name: 'fluent-read-0.0.44-chrome.zip', target: 'chrome', version: '0.0.44', bytes: 2_450_000, sha256: 'a'.repeat(64)},
            {name: 'fluent-read-0.0.44-firefox.zip', target: 'firefox', version: '0.0.44', bytes: 2_310_000, sha256: 'b'.repeat(64)},
        ],
    };

    const bundle = generateAnnouncements({
        notesMarkdown: rawNotes,
        manifest,
        tag: 'v0.0.44',
        date: '2026-12-20',
        root: REPO_ROOT,
    });

    assert.equal(bundle.tag, 'v0.0.44');
    assert.equal(bundle.assetCount, 2);
    assert.deepEqual(Object.keys(bundle.channels).sort(), Object.values(CHANNEL_FILES).sort());

    assert.match(bundle.channels['docs-changelog.md'], /## v0\.0\.44 \(2026-12-20\)/u);
    assert.match(bundle.channels['docs-changelog.md'], /fluent-read-0\.0\.44-chrome\.zip/u);
    assert.match(bundle.channels['github-discussion.md'], /FluentRead v0\.0\.44 发布公告/u);
    assert.match(bundle.channels['github-discussion.md'], /aaaaaaaaaaaa/u);
    assert.match(bundle.channels['community-notice.md'], /【流畅阅读 FluentRead v0\.0\.44 正式版发布】/u);
    assert.match(bundle.channels['community-notice.md'], /让语言更近，让世界更大。/u);
    assert.match(bundle.channels['social-posts.md'], /## X \(Twitter\)/u);
    assert.match(bundle.channels['social-posts.md'], /## 即刻 \(Jike\)/u);
    assert.match(bundle.channels['social-posts.md'], /## 小红书 \(Xiaohongshu\)/u);

    const written = writeAnnouncements(bundle, outDir);
    assert.equal(written.length, 4);
    for (const file of written) {
        assert.equal(existsSync(file), true);
    }

    const cliHelp = runNodeScript('scripts/release/generate-announcements.mjs', ['--help']);
    assert.equal(cliHelp.status, 0);
    const cliDry = runNodeScript('scripts/release/generate-announcements.mjs', ['--dry-run', '--tag', 'v0.0.44', '--json']);
    assert.equal(cliDry.status, 0);
    assert.equal(JSON.parse(cliDry.stdout).dryRun, true);
});

// ---------------------------------------------------------------------------
// 4. Dependabot & Pillar 4 Workflow Security / Hygiene Verification
// ---------------------------------------------------------------------------

test('dependabot.yml: valid configuration with weekly grouped updates and WASM/runtime major-upgrade guards', async () => {
    const depPath = path.join(REPO_ROOT, '.github/dependabot.yml');
    const content = await readFile(depPath, 'utf8');

    assert.match(content, /^version:\s*2$/mu);
    assert.match(content, /package-ecosystem:\s*"npm"/u);
    assert.match(content, /package-ecosystem:\s*"github-actions"/u);
    assert.match(content, /interval:\s*"weekly"/u);
    assert.match(content, /groups:/u);
    assert.match(content, /onnxruntime-web/u);
    assert.match(content, /pdfjs-dist/u);
    assert.match(content, /@huggingface\/transformers/u);
    assert.match(content, /@wllama\/wllama/u);
    assert.match(content, /version-update:semver-major/u);
});

test('Pillar 4 workflows: enforce permissions, timeouts, concurrency, Action versions, persist-credentials:false, and zero shell injection', async () => {
    for (const relPath of PILLAR4_WORKFLOWS) {
        const content = await readFile(path.join(REPO_ROOT, relPath), 'utf8');

        assert.match(content, /^permissions:/mu, `${relPath}: missing top-level permissions`);
        assert.match(content, /^concurrency:/mu, `${relPath}: missing concurrency block`);
        assert.match(content, /timeout-minutes:\s*\d+/u, `${relPath}: missing timeout-minutes`);

        // Verify repo Action versions
        for (const match of content.matchAll(/uses:\s*actions\/checkout@([^\s]+)/gu)) {
            assert.equal(match[1], 'v6', `${relPath}: actions/checkout must use @v6`);
        }
        for (const match of content.matchAll(/uses:\s*actions\/setup-node@([^\s]+)/gu)) {
            assert.equal(match[1], 'v6', `${relPath}: actions/setup-node must use @v6`);
        }
        for (const match of content.matchAll(/uses:\s*pnpm\/action-setup@([^\s]+)/gu)) {
            assert.equal(match[1], 'v6', `${relPath}: pnpm/action-setup must use @v6`);
        }

        // Every checkout step must set persist-credentials: false
        const checkoutBlocks = content.split(/uses:\s*actions\/checkout@v6/u).slice(1);
        for (const block of checkoutBlocks) {
            const snippet = block.slice(0, 260);
            assert.match(snippet, /persist-credentials:\s*false/u, `${relPath}: actions/checkout@v6 must set persist-credentials: false`);
        }

        // Never expose git auth headers on CLI argv
        assert.ok(!/git\s+-c\s+["']?http\.[^"']*extraheader/iu.test(content), `${relPath}: must pass git extraheader via GIT_CONFIG_* env, not -c argv`);

        // Verify zero ${{ github.event.* }} or ${{ inputs.* }} interpolation inside run: blocks
        const lines = content.split(/\r?\n/u);
        let inRunBlock = false;
        let runIndent = 0;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const runMatch = /^(\s*)run:\s*(.*)$/u.exec(line);
            if (runMatch) {
                const inline = runMatch[2].trim();
                assert.ok(!/\$\{\{\s*(?:github\.event|inputs)\./u.test(inline), `${relPath}:${i + 1}: unsafe inline expression in run:`);
                if (inline === '|' || inline === '|-' || inline === '>' || inline === '>-') {
                    inRunBlock = true;
                    runIndent = runMatch[1].length;
                } else {
                    inRunBlock = false;
                }
                continue;
            }
            if (inRunBlock) {
                if (line.trim() === '') continue;
                const indent = /^(\s*)/u.exec(line)[1].length;
                if (indent <= runIndent) {
                    inRunBlock = false;
                } else {
                    assert.ok(!/\$\{\{\s*(?:github\.event|inputs)\./u.test(line), `${relPath}:${i + 1}: unsafe expression inside run block`);
                }
            }
        }
    }

    // Specific security invariants for dependabot-auto-merge.yml
    const autoMerge = await readFile(path.join(REPO_ROOT, '.github/workflows/dependabot-auto-merge.yml'), 'utf8');
    assert.ok(!autoMerge.includes('pull_request_target'), 'dependabot-auto-merge.yml must use workflow_run instead of pull_request_target');
    assert.ok(!autoMerge.includes('actions/checkout'), 'dependabot-auto-merge.yml must not check out untrusted PR head');
    assert.match(autoMerge, /workflow_run:/u);
    assert.match(autoMerge, /"Extension quality"/u);
    assert.match(autoMerge, /"Release packages"/u);
    assert.match(autoMerge, /"Build and deploy documentation"/u);
    assert.match(autoMerge, /github\.event\.workflow_run\.event == 'pull_request'/u);
    assert.match(autoMerge, /github\.event\.workflow_run\.conclusion == 'success'/u);
    assert.match(autoMerge, /github\.event\.workflow_run\.actor\.login == 'dependabot\[bot\]'/u);
    assert.match(autoMerge, /semver-patch/u);
    assert.match(autoMerge, /semver-minor/u);
    assert.match(autoMerge, /execFileSync\('gh', \['pr', 'merge', '--squash', '--match-head-commit'/u);
});
