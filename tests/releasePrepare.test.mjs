import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    categorizeCommits,
    collectCommitsSinceRef,
    generateFirefoxAmoReviewerNotes,
    generateGitHubReleaseNotes,
    generateStoreBilingualNotes,
    parseCommitEntry,
    parsePrepareReleaseArgs,
    runPrepareRelease,
    truncateCodePoints,
} from '../scripts/release/prepare-release.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('parsePrepareReleaseArgs validates version, mutually exclusive flags, and default dry-run', () => {
    const defaults = parsePrepareReleaseArgs([]);
    assert.equal(defaults.dryRun, true);
    assert.equal(defaults.apply, false);
    assert.equal(defaults.toRef, 'HEAD');
    assert.equal(defaults.storeMaxChars, 500);

    const parsed = parsePrepareReleaseArgs([
        '--version', '0.0.45',
        '--since-tag', 'v0.0.44',
        '--out-dir', 'reports/release/prepare',
        '--store-max-chars', '320',
        '--apply',
    ]);
    assert.equal(parsed.version, '0.0.45');
    assert.equal(parsed.sinceTag, 'v0.0.44');
    assert.equal(parsed.outDir, 'reports/release/prepare');
    assert.equal(parsed.storeMaxChars, 320);
    assert.equal(parsed.apply, true);
    assert.equal(parsed.dryRun, false);

    assert.throws(() => parsePrepareReleaseArgs(['--dry-run', '--apply']), /cannot be combined/u);
    assert.throws(() => parsePrepareReleaseArgs(['--since-tag', 'v0.0.44', '--from-ref', 'abc123']), /not both/u);
    assert.throws(() => parsePrepareReleaseArgs(['--version', '0.0.45-beta.1']), /Invalid --version/u);
    assert.throws(() => parsePrepareReleaseArgs(['--store-max-chars', '20']), /Invalid --store-max-chars/u);
});

test('parseCommitEntry categorizes conventional commits, merge PR commits, and breaking changes', () => {
    const feat = parseCommitEntry({
        sha: '1111111111111111111111111111111111111111',
        subject: 'feat(video): add subtitle bilingual cue alignment (#1701)',
    });
    assert.equal(feat.category, 'feat');
    assert.equal(feat.scope, 'video');
    assert.equal(feat.prNumber, 1701);
    assert.equal(feat.summary, 'add subtitle bilingual cue alignment');
    assert.equal(feat.breaking, false);

    const breakingFix = parseCommitEntry({
        sha: '2222222222222222222222222222222222222222',
        subject: 'fix(storage)!: migrate key envelope schema (#1702)',
    });
    assert.equal(breakingFix.category, 'fix');
    assert.equal(breakingFix.breaking, true);
    assert.equal(breakingFix.prNumber, 1702);

    const mergePr = parseCommitEntry({
        sha: '3333333333333333333333333333333333333333',
        subject: 'Merge pull request #1703 from FluentRead/perf/cache',
        body: 'perf(cache): halve IndexedDB lookup latency\n\nDetails here.',
    });
    assert.equal(mergePr.category, 'perf');
    assert.equal(mergePr.scope, 'cache');
    assert.equal(mergePr.prNumber, 1703);
    assert.equal(mergePr.summary, 'halve IndexedDB lookup latency');

    const docsCommit = parseCommitEntry({sha: '4444444444', subject: 'docs: refresh release guide'});
    const testCommit = parseCommitEntry({sha: '5555555555', subject: 'test(release): add store watch tests'});
    const refactorCommit = parseCommitEntry({sha: '6666666666', subject: 'refactor(core): simplify queue'});
    const {buckets, breaking} = categorizeCommits([feat, breakingFix, mergePr, docsCommit, testCommit, refactorCommit]);

    assert.equal(buckets.feat.length, 1);
    assert.equal(buckets.fix.length, 1);
    assert.equal(buckets.perf.length, 1);
    assert.equal(buckets.refactor.length, 1);
    assert.equal(buckets.docs.length, 1);
    assert.equal(buckets.test.length, 1);
    assert.equal(breaking.length, 1);
});

test('release note generators produce GitHub technical notes, bounded bilingual store notes, and AMO reviewer notes', async () => {
    const matrix = JSON.parse(await readFile(path.join(REPO_ROOT, 'scripts/release/ecosystem-compatibility.json'), 'utf8'));
    const commits = [
        parseCommitEntry({sha: 'aaaaaaaaa1', subject: 'feat(release): add multi-store review watcher (#1801)'}),
        parseCommitEntry({sha: 'bbbbbbbbb2', subject: 'fix(firefox): preserve braced GUID in AMO URL (#1802)'}),
        parseCommitEntry({sha: 'ccccccccc3', subject: 'perf(wasm): warm ONNX worker pool faster (#1803)'}),
        parseCommitEntry({sha: 'ddddddddd4', subject: 'refactor(sync): unify webhook payload serializer (#1804)'}),
        parseCommitEntry({sha: 'eeeeeeeee5', subject: 'docs(release): document store-release environment (#1805)'}),
        parseCommitEntry({sha: 'fffffffff6', subject: 'test(release): add releasePrepare contract tests (#1806)'}),
    ];

    const ghNotes = generateGitHubReleaseNotes({
        version: '0.0.45',
        fromRef: 'v0.0.44',
        repository: 'FluentRead/FluentRead',
        commits,
        componentVersions: {userscript: '2.0.2', zotero: '0.1.0', obsidian: '0.1.0'},
    });
    assert.ok(ghNotes.includes('# FluentRead v0.0.45'));
    assert.ok(ghNotes.includes('## Features'));
    assert.ok(ghNotes.includes('## Fixes'));
    assert.ok(ghNotes.includes('## Performance'));
    assert.ok(ghNotes.includes('## Refactor'));
    assert.ok(ghNotes.includes('## Docs'));
    assert.ok(ghNotes.includes('## Tests'));
    assert.ok(ghNotes.includes('https://github.com/FluentRead/FluentRead/pull/1801'));
    assert.ok(ghNotes.includes('https://github.com/FluentRead/FluentRead/compare/v0.0.44...v0.0.45'));

    const storeNotes = generateStoreBilingualNotes({version: '0.0.45', commits, maxChars: 140});
    assert.ok(storeNotes.zhCNLength <= 140, `zh-CN exceeded 140 chars: ${storeNotes.zhCNLength}`);
    assert.ok(storeNotes.enUSLength <= 140, `en-US exceeded 140 chars: ${storeNotes.enUSLength}`);
    assert.ok(storeNotes.zhCN.includes('FluentRead v0.0.45'));
    assert.ok(storeNotes.enUS.includes('FluentRead v0.0.45'));
    assert.ok(storeNotes.markdown.includes('## zh-CN'));
    assert.ok(storeNotes.markdown.includes('## en-US'));

    // Surrogate-pair safe truncation check
    const emojiText = 'FluentRead 🚀🎉🔥✨'.repeat(5);
    const truncated = truncateCodePoints(emojiText, 24);
    assert.equal([...truncated].length, 24);
    assert.ok(truncated.endsWith('…'));

    const amo = generateFirefoxAmoReviewerNotes({version: '0.0.45', commits, ecosystemMatrix: matrix});
    assert.ok(amo.text.includes('scripts/amo/README.md'));
    assert.ok(amo.text.includes('pnpm install --frozen-lockfile'));
    assert.ok(amo.text.includes('npm run build-for-amo'));
    assert.ok(amo.text.includes('.output/firefox-mv2'));
    assert.ok(amo.text.includes(matrix.toolchain.nvmrc));
    assert.equal(amo.metadataJson.version.approval_notes, amo.text.trim());
});

test('runPrepareRelease stays read-only in --dry-run, writes 5 output files, and bumps package.json only with --apply', async t => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'fluentread-prepare-'));
    t.after(() => rm(tmp, {recursive: true, force: true}));

    // Run dry-run directly against the real repo worktree without touching package.json
    const outDir = path.join(tmp, 'notes-out');
    const pkgBefore = await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8');
    const logs = [];
    const dryResult = await runPrepareRelease({
        version: '0.0.99',
        sinceTag: 'v0.0.44',
        outDir,
        dryRun: true,
    }, {
        root: REPO_ROOT,
        log: msg => logs.push(msg),
        runGit: args => {
            if (args[0] === 'log') {
                return {
                    status: 0,
                    stdout: 'abcdef1234567890\x1ffeat(release): automate changelog (#1900)\x1f\x1e',
                };
            }
            return {status: 0, stdout: 'v0.0.44\n'};
        },
    });

    assert.equal(dryResult.dryRun, true);
    assert.equal(dryResult.applied, false);
    assert.equal(dryResult.targetVersion, '0.0.99');
    assert.equal(dryResult.versionChanges.length, 1);
    assert.equal(dryResult.writtenFiles.length, 5);
    assert.equal(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'), pkgBefore, 'dry-run MUST NOT modify package.json');
    assert.ok(existsSync(path.join(outDir, 'github-release-notes.md')));
    assert.ok(existsSync(path.join(outDir, 'store-notes.md')));
    assert.ok(existsSync(path.join(outDir, 'store-notes.json')));
    assert.ok(existsSync(path.join(outDir, 'firefox-amo-reviewer-notes.md')));
    assert.ok(existsSync(path.join(outDir, 'firefox-amo-metadata.json')));

    // Verify collectCommitsSinceRef fails closed on non-zero git exit
    assert.throws(
        () => collectCommitsSinceRef({root: REPO_ROOT, fromRef: 'v0.0.44', runGit: () => ({status: 128, stderr: 'bad revision'})}),
        /git log failed/u,
    );

    // Verify --apply bumps package.json inside an isolated copied fixture repo
    const fixtureRoot = path.join(tmp, 'fixture-repo');
    await mkdir(fixtureRoot, {recursive: true});
    const requiredPaths = [
        '.nvmrc',
        'package.json',
        'wxt.config.ts',
        'scripts/release/ecosystem-compatibility.json',
        'scripts/release/manifest.mjs',
        'scripts/testing/wxt-manifest-helpers.ts',
        'scripts/thunderbird/package.mjs',
        'scripts/safari/package.mjs',
        'scripts/safari/xcode-project.mjs',
        'userscript/metadata.ts',
        'integrations/zotero/manifest.json',
        'integrations/zotero/package.mjs',
        'integrations/zotero/vite.config.ts',
        'integrations/zotero/updates.json',
        'integrations/obsidian/manifest.json',
        'integrations/obsidian/versions.json',
        'integrations/chatgpt-plan/bridge.mjs',
        'src/platform/google-drive/constants.ts',
        'src/core/config/credentials.ts',
        'src/core/config/driveSync.ts',
        'src/core/config/learningSync.ts',
        'src/core/personal-corrections/model.ts',
        'src/core/glossary/transfer.ts',
        'src/core/site-adaptation/types.ts',
        'src/core/site-adaptation/manifest.ts',
        'src/core/config/localTranslation.ts',
        'src/core/config/localCompanion.ts',
        'src/core/archive/manifest.ts',
    ];
    for (const rel of requiredPaths) {
        const src = path.join(REPO_ROOT, rel);
        const dest = path.join(fixtureRoot, rel);
        await mkdir(path.dirname(dest), {recursive: true});
        await cp(src, dest);
    }

    // Pin fixture package.json to a prior version so this test stays independent of live package.json bumps.
    const fixturePkgPath = path.join(fixtureRoot, 'package.json');
    const fixturePkg = JSON.parse(await readFile(fixturePkgPath, 'utf8'));
    fixturePkg.version = '0.0.44';
    await writeFile(fixturePkgPath, `${JSON.stringify(fixturePkg, null, 2)}\n`, 'utf8');

    const applyResult = await runPrepareRelease({
        version: '0.0.45',
        apply: true,
    }, {
        root: fixtureRoot,
        log: () => {},
        runGit: args => {
            if (args[0] === 'describe') return {status: 0, stdout: 'v0.0.44\n'};
            return {status: 0, stdout: '1234567890abcdef\x1ffix(ui): polish badge (#1901)\x1f\x1e'};
        },
    });
    assert.equal(applyResult.applied, true);
    const bumpedPkg = JSON.parse(await readFile(path.join(fixtureRoot, 'package.json'), 'utf8'));
    assert.equal(bumpedPkg.version, '0.0.45');
});
