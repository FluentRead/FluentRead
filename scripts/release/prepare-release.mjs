#!/usr/bin/env node
/**
 * @file scripts/release/prepare-release.mjs
 * 发布准备与多渠道变更说明生成器：
 * 1. 无 shell 读取自上次 v* 标签（或 --since-tag / --from-ref）以来的 Git 提交与合并 PR；
 * 2. 生成三份定制发布说明：
 *    (a) GitHub 技术向 Release Notes（按 Features/Fixes/Perf/Refactor/Docs/Tests 分类）
 *    (b) 商店精简中英双语更新说明（zh-CN + en-US，严格遵守字数上限）
 *    (c) Firefox AMO 审核员说明（可复现构建命令 + 本版核心改动摘要）及 metadata JSON；
 * 3. 支持 --version X.Y.Z 检查/同步 package.json 版本并校验 ecosystem-compatibility.json，
 *    默认 --dry-run，仅在显式传入 --apply 时才修改仓库版本文件。
 */
import {spawnSync} from 'node:child_process';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {checkEcosystemMatrix} from './check-ecosystem-matrix.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const DEFAULT_REPOSITORY = 'FluentRead/FluentRead';
export const DEFAULT_STORE_MAX_CHARS = 500;
export const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const REF_PATTERN = /^[A-Za-z0-9._/^~-]+$/u;

const CATEGORY_ORDER = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'other'];
const CATEGORY_META = Object.freeze({
    feat: {heading: 'Features', zh: '新增功能', en: 'New features'},
    fix: {heading: 'Fixes', zh: '问题修复', en: 'Bug fixes'},
    perf: {heading: 'Performance', zh: '性能优化', en: 'Performance improvements'},
    refactor: {heading: 'Refactor', zh: '架构重构', en: 'Refactoring'},
    docs: {heading: 'Docs', zh: '文档更新', en: 'Documentation'},
    test: {heading: 'Tests', zh: '测试加固', en: 'Testing'},
    other: {heading: 'Maintenance', zh: '工程维护', en: 'Maintenance'},
});

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

export function truncateCodePoints(text, maxChars) {
    assert(Number.isInteger(maxChars) && maxChars >= 20, 'maxChars must be an integer >= 20');
    const chars = [...String(text ?? '')];
    if (chars.length <= maxChars) return chars.join('');
    return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

export function parsePrepareReleaseArgs(argv) {
    const opts = {
        version: undefined,
        userscriptVersion: undefined,
        sinceTag: undefined,
        fromRef: undefined,
        toRef: 'HEAD',
        outDir: undefined,
        repository: DEFAULT_REPOSITORY,
        storeMaxChars: DEFAULT_STORE_MAX_CHARS,
        dryRun: true,
        apply: false,
        json: false,
        help: false,
    };
    let explicitDryRun = false;
    const seen = new Set();

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') {
            return {...opts, help: true};
        }
        if (arg === '--dry-run') {
            explicitDryRun = true;
            opts.dryRun = true;
            continue;
        }
        if (arg === '--apply') {
            opts.apply = true;
            opts.dryRun = false;
            continue;
        }
        if (arg === '--json') {
            opts.json = true;
            continue;
        }

        const valueFlags = new Set([
            '--version',
            '--userscript-version',
            '--since-tag',
            '--from-ref',
            '--to-ref',
            '--out-dir',
            '--repo',
            '--store-max-chars',
        ]);
        assert(valueFlags.has(arg), `Unknown option: ${arg}`);
        assert(!seen.has(arg), `Duplicate option: ${arg}`);
        seen.add(arg);

        const value = argv[i + 1];
        assert(typeof value === 'string' && value.length > 0 && !value.startsWith('--'), `Missing value for ${arg}`);
        i += 1;

        if (arg === '--version') {
            assert(SEMVER_PATTERN.test(value), `Invalid --version "${value}". Expected numeric X.Y.Z`);
            opts.version = value;
        } else if (arg === '--userscript-version') {
            assert(SEMVER_PATTERN.test(value), `Invalid --userscript-version "${value}". Expected numeric X.Y.Z`);
            opts.userscriptVersion = value;
        } else if (arg === '--since-tag') {
            assert(REF_PATTERN.test(value), `Invalid --since-tag ref: "${value}"`);
            opts.sinceTag = value;
        } else if (arg === '--from-ref') {
            assert(REF_PATTERN.test(value), `Invalid --from-ref ref: "${value}"`);
            opts.fromRef = value;
        } else if (arg === '--to-ref') {
            assert(REF_PATTERN.test(value), `Invalid --to-ref ref: "${value}"`);
            opts.toRef = value;
        } else if (arg === '--out-dir') {
            opts.outDir = value;
        } else if (arg === '--repo') {
            assert(REPOSITORY_PATTERN.test(value), `Invalid --repo "${value}". Expected owner/repo`);
            opts.repository = value;
        } else if (arg === '--store-max-chars') {
            const parsed = Number.parseInt(value, 10);
            assert(Number.isInteger(parsed) && parsed >= 80 && parsed <= 4000,
                `Invalid --store-max-chars "${value}". Expected integer between 80 and 4000`);
            opts.storeMaxChars = parsed;
        }
    }

    assert(!(explicitDryRun && opts.apply), '--dry-run cannot be combined with --apply');
    assert(!(opts.sinceTag && opts.fromRef), 'Use either --since-tag or --from-ref, not both');
    return opts;
}

function defaultRunGit(args, {cwd = ROOT} = {}) {
    return spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        shell: false,
        maxBuffer: 16 * 1024 * 1024,
    });
}

export function findLatestVersionTag({root = ROOT, toRef = 'HEAD', runGit = defaultRunGit} = {}) {
    const result = runGit(['describe', '--tags', '--abbrev=0', '--match', 'v*', toRef], {cwd: root});
    if (result?.status === 0 && nonEmptyString(result.stdout)) {
        return result.stdout.trim();
    }
    const tagList = runGit(['tag', '--list', 'v*', '--sort=-v:refname'], {cwd: root});
    if (tagList?.status === 0 && nonEmptyString(tagList.stdout)) {
        const first = tagList.stdout.split(/\r?\n/u).map(line => line.trim()).find(Boolean);
        if (first) return first;
    }
    return null;
}

export function parseCommitEntry({sha, subject, body = ''}) {
    const cleanSubject = String(subject ?? '').trim();
    const cleanBody = String(body ?? '').trim();
    const shortSha = String(sha ?? '').trim().slice(0, 9);

    let effectiveSubject = cleanSubject;
    let prNumber = null;

    const mergeMatch = /^Merge pull request #(\d+)\s+from\s+\S+/u.exec(cleanSubject);
    if (mergeMatch) {
        prNumber = Number.parseInt(mergeMatch[1], 10);
        const firstBodyLine = cleanBody.split(/\r?\n/u).map(line => line.trim()).find(Boolean);
        if (firstBodyLine) {
            effectiveSubject = firstBodyLine;
        }
    }

    if (prNumber === null) {
        const suffixPr = /\(#(\d+)\)\s*$/u.exec(effectiveSubject);
        if (suffixPr) {
            prNumber = Number.parseInt(suffixPr[1], 10);
        }
    }

    const conventional = /^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/u.exec(effectiveSubject);
    let rawType = 'other';
    let scope = null;
    let breaking = /BREAKING CHANGE:/u.test(cleanBody);
    let summary = effectiveSubject;

    if (conventional) {
        rawType = conventional[1].toLowerCase();
        scope = conventional[2]?.trim() || null;
        if (conventional[3] === '!') breaking = true;
        summary = conventional[4].trim();
    }

    // Strip trailing "(#123)" from summary so PR link is rendered consistently.
    summary = summary.replace(/\s*\(#\d+\)\s*$/u, '').trim();

    let category = 'other';
    if (rawType === 'feat' || rawType === 'feature') category = 'feat';
    else if (rawType === 'fix' || rawType === 'bugfix' || rawType === 'hotfix') category = 'fix';
    else if (rawType === 'perf') category = 'perf';
    else if (rawType === 'refactor') category = 'refactor';
    else if (rawType === 'docs' || rawType === 'doc') category = 'docs';
    else if (rawType === 'test' || rawType === 'tests') category = 'test';

    return {
        sha: String(sha ?? '').trim(),
        shortSha,
        rawType,
        category,
        scope,
        breaking,
        prNumber,
        subject: cleanSubject,
        summary,
    };
}

export function collectCommitsSinceRef({
    root = ROOT,
    fromRef,
    toRef = 'HEAD',
    runGit = defaultRunGit,
    maxFallbackCommits = 50,
} = {}) {
    const RECORD_SEP = '\x1e';
    const FIELD_SEP = '\x1f';
    const rangeArgs = fromRef ? [`${fromRef}..${toRef}`] : ['-n', String(maxFallbackCommits), toRef];
    const args = ['log', '--no-merges', `--pretty=format:%H${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`, ...rangeArgs];
    const result = runGit(args, {cwd: root});
    if (result?.error) throw result.error;
    assert(result && result.status === 0,
        `git log failed (exit ${result?.status ?? 'unknown'}): ${String(result?.stderr ?? '').trim()}`);

    const entries = [];
    for (const rawRecord of String(result.stdout ?? '').split(RECORD_SEP)) {
        const trimmed = rawRecord.trim();
        if (!trimmed) continue;
        const [sha = '', subject = '', body = ''] = trimmed.split(FIELD_SEP);
        if (!sha.trim() || !subject.trim()) continue;
        entries.push(parseCommitEntry({sha, subject, body}));
    }
    return entries;
}

export function categorizeCommits(commits) {
    const buckets = Object.fromEntries(CATEGORY_ORDER.map(key => [key, []]));
    const breaking = [];
    for (const commit of commits) {
        const key = CATEGORY_ORDER.includes(commit.category) ? commit.category : 'other';
        buckets[key].push(commit);
        if (commit.breaking) breaking.push(commit);
    }
    return {buckets, breaking};
}

export function generateGitHubReleaseNotes({
    version,
    fromRef,
    toRef = 'HEAD',
    repository = DEFAULT_REPOSITORY,
    commits,
    componentVersions = {},
}) {
    const {buckets, breaking} = categorizeCommits(commits);
    const tag = `v${version}`;
    const lines = [`# FluentRead ${tag}`, ''];

    const rangeLabel = fromRef ? `\`${fromRef}..${toRef}\`` : `\`${toRef}\``;
    lines.push(`> Release range: ${rangeLabel} (${commits.length} commits)`);
    lines.push('');

    if (breaking.length > 0) {
        lines.push('## Breaking Changes');
        for (const item of breaking) {
            const scopePrefix = item.scope ? `**${item.scope}**: ` : '';
            const prSuffix = item.prNumber ? ` ([#${item.prNumber}](https://github.com/${repository}/pull/${item.prNumber}))` : '';
            lines.push(`- ${scopePrefix}${item.summary}${prSuffix} (\`${item.shortSha}\`)`);
        }
        lines.push('');
    }

    let hasAnySection = false;
    for (const key of CATEGORY_ORDER) {
        const list = buckets[key];
        if (!list.length) continue;
        hasAnySection = true;
        lines.push(`## ${CATEGORY_META[key].heading}`);
        for (const item of list) {
            const scopePrefix = item.scope ? `**${item.scope}**: ` : '';
            const prSuffix = item.prNumber ? ` ([#${item.prNumber}](https://github.com/${repository}/pull/${item.prNumber}))` : '';
            lines.push(`- ${scopePrefix}${item.summary}${prSuffix} (\`${item.shortSha}\`)`);
        }
        lines.push('');
    }

    if (!hasAnySection) {
        lines.push('## Changes');
        lines.push('- Maintenance and release packaging updates.');
        lines.push('');
    }

    if (Object.keys(componentVersions).length > 0) {
        lines.push('## Ecosystem Component Versions');
        lines.push('| Target | Version |');
        lines.push('| --- | --- |');
        lines.push(`| Browser Extensions (Chrome / Edge / Firefox / Safari / Thunderbird) | \`${version}\` |`);
        if (componentVersions.userscript) lines.push(`| Userscript | \`${componentVersions.userscript}\` |`);
        if (componentVersions.zotero) lines.push(`| Zotero Plugin | \`${componentVersions.zotero}\` |`);
        if (componentVersions.obsidian) lines.push(`| Obsidian Plugin | \`${componentVersions.obsidian}\` |`);
        lines.push('');
    }

    if (fromRef) {
        lines.push(`**Full Changelog**: https://github.com/${repository}/compare/${fromRef}...${tag}`);
        lines.push('');
    }

    return `${lines.join('\n').trimEnd()}\n`;
}

function buildCompactLocaleHighlights({version, buckets, locale, maxChars}) {
    const isZh = locale === 'zh-CN';
    const header = isZh ? `FluentRead v${version} 更新内容：` : `FluentRead v${version} updates:`;
    const highlightOrder = ['feat', 'fix', 'perf', 'refactor'];
    const bullets = [];

    for (const key of highlightOrder) {
        const items = buckets[key] ?? [];
        if (items.length === 0) continue;
        const label = isZh ? CATEGORY_META[key].zh : CATEGORY_META[key].en;
        for (const item of items.slice(0, 3)) {
            const scopePart = item.scope ? `[${item.scope}] ` : '';
            bullets.push(`- ${label}: ${scopePart}${item.summary}`);
        }
    }

    if (bullets.length === 0) {
        bullets.push(isZh
            ? '- 稳定性、兼容性与打包体验优化。'
            : '- Stability, compatibility, and packaging refinements.');
    }

    const assembled = [header];
    for (const bullet of bullets) {
        const candidate = `${assembled.join('\n')}\n${bullet}`;
        if ([...candidate].length <= maxChars) {
            assembled.push(bullet);
        } else {
            break;
        }
    }

    if (assembled.length === 1) {
        return truncateCodePoints(`${header}\n${bullets[0]}`, maxChars);
    }
    return truncateCodePoints(assembled.join('\n'), maxChars);
}

export function generateStoreBilingualNotes({
    version,
    commits,
    maxChars = DEFAULT_STORE_MAX_CHARS,
}) {
    const {buckets} = categorizeCommits(commits);
    const zhCN = buildCompactLocaleHighlights({version, buckets, locale: 'zh-CN', maxChars});
    const enUS = buildCompactLocaleHighlights({version, buckets, locale: 'en-US', maxChars});

    const markdown = [
        `# Store Release Notes (v${version})`,
        '',
        `> Character limit enforced: <= ${maxChars} characters per locale (Chrome Web Store / Edge Add-ons / Firefox AMO).`,
        '',
        `## zh-CN (${[...zhCN].length}/${maxChars} chars)`,
        '',
        zhCN,
        '',
        `## en-US (${[...enUS].length}/${maxChars} chars)`,
        '',
        enUS,
        '',
    ].join('\n');

    return {
        version,
        maxChars,
        zhCN,
        enUS,
        zhCNLength: [...zhCN].length,
        enUSLength: [...enUS].length,
        markdown,
    };
}

export function generateFirefoxAmoReviewerNotes({
    version,
    commits,
    ecosystemMatrix,
}) {
    const {buckets} = categorizeCommits(commits);
    const nvmrc = ecosystemMatrix?.toolchain?.nvmrc ?? '22.23.4';
    const pnpmEngine = ecosystemMatrix?.toolchain?.pnpmEngine ?? '>=12.18.0';
    const minGecko = ecosystemMatrix?.targets?.firefox?.minHost?.gecko ?? '140.0';

    const lines = [
        `FluentRead v${version} — Firefox AMO Reviewer & Build Reproducibility Notes`,
        '',
        '1. Build & Reproducibility Instructions',
        '- Full reproduction guide: scripts/amo/README.md inside the attached sources ZIP.',
        `- Toolchain: Node.js ${nvmrc} (.nvmrc) and pnpm (${pnpmEngine}, pinned in package.json).`,
        '- Commands from extracted sources ZIP root:',
        '  pnpm install --frozen-lockfile',
        '  npm run build-for-amo',
        '- Output directory: .output/firefox-mv2',
        `- Compatibility: Firefox Desktop >= ${minGecko} (gecko_android is intentionally omitted).`,
        '',
        '2. Summary of Key Changes in This Release',
    ];

    const changeLines = [];
    for (const key of ['feat', 'fix', 'perf', 'refactor']) {
        for (const item of (buckets[key] ?? []).slice(0, 6)) {
            const scopePart = item.scope ? `(${item.scope}) ` : '';
            changeLines.push(`- [${CATEGORY_META[key].heading}] ${scopePart}${item.summary} (${item.shortSha})`);
        }
    }
    if (changeLines.length === 0) {
        changeLines.push('- Maintenance, build reproducibility, and packaging updates only.');
    }
    lines.push(...changeLines, '');

    const text = `${lines.join('\n').trimEnd()}\n`;
    const metadataJson = {
        version: {
            approval_notes: text.trim(),
        },
    };
    return {
        text,
        metadataJson,
    };
}

export async function runPrepareRelease(rawOptions = {}, {
    root = ROOT,
    runGit = defaultRunGit,
    log = message => console.log(message),
} = {}) {
    const opts = {
        version: rawOptions.version,
        userscriptVersion: rawOptions.userscriptVersion,
        sinceTag: rawOptions.sinceTag,
        fromRef: rawOptions.fromRef,
        toRef: rawOptions.toRef ?? 'HEAD',
        outDir: rawOptions.outDir,
        repository: rawOptions.repository ?? DEFAULT_REPOSITORY,
        storeMaxChars: rawOptions.storeMaxChars ?? DEFAULT_STORE_MAX_CHARS,
        dryRun: rawOptions.apply ? false : (rawOptions.dryRun ?? true),
        apply: Boolean(rawOptions.apply),
        json: Boolean(rawOptions.json),
    };

    const pkgPath = path.join(root, 'package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    assert(SEMVER_PATTERN.test(pkg.version), `package.json has invalid version: ${JSON.stringify(pkg.version)}`);

    const targetVersion = opts.version ?? pkg.version;
    assert(SEMVER_PATTERN.test(targetVersion), `Invalid target version: ${targetVersion}`);
    const targetUserscriptVersion = opts.userscriptVersion ?? pkg.userscriptVersion;
    if (targetUserscriptVersion !== undefined) {
        assert(SEMVER_PATTERN.test(targetUserscriptVersion), `Invalid userscript version: ${targetUserscriptVersion}`);
    }

    const versionChanges = [];
    if (targetVersion !== pkg.version) {
        versionChanges.push({file: 'package.json', field: 'version', from: pkg.version, to: targetVersion});
    }
    if (opts.userscriptVersion && opts.userscriptVersion !== pkg.userscriptVersion) {
        versionChanges.push({
            file: 'package.json',
            field: 'userscriptVersion',
            from: pkg.userscriptVersion,
            to: opts.userscriptVersion,
        });
    }

    const matrixPath = path.join(root, 'scripts/release/ecosystem-compatibility.json');
    const ecosystemMatrix = JSON.parse(await readFile(matrixPath, 'utf8'));

    // Validate ecosystem-compatibility.json before any writes.
    const preMatrixCheck = await checkEcosystemMatrix({root});

    let applied = false;
    if (opts.apply && versionChanges.length > 0) {
        pkg.version = targetVersion;
        if (opts.userscriptVersion) {
            pkg.userscriptVersion = opts.userscriptVersion;
        }
        await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
        await checkEcosystemMatrix({root});
        applied = true;
    }

    const baseRef = opts.sinceTag ?? opts.fromRef ?? findLatestVersionTag({root, toRef: opts.toRef, runGit});
    const commits = collectCommitsSinceRef({root, fromRef: baseRef, toRef: opts.toRef, runGit});
    const {buckets, breaking} = categorizeCommits(commits);

    const componentVersions = {
        userscript: targetUserscriptVersion,
        zotero: preMatrixCheck.versions?.zotero,
        obsidian: preMatrixCheck.versions?.obsidian,
    };

    const githubNotes = generateGitHubReleaseNotes({
        version: targetVersion,
        fromRef: baseRef,
        toRef: opts.toRef,
        repository: opts.repository,
        commits,
        componentVersions,
    });
    const storeNotes = generateStoreBilingualNotes({
        version: targetVersion,
        commits,
        maxChars: opts.storeMaxChars,
    });
    const firefoxAmoNotes = generateFirefoxAmoReviewerNotes({
        version: targetVersion,
        commits,
        ecosystemMatrix,
    });

    const writtenFiles = [];
    if (nonEmptyString(opts.outDir)) {
        const resolvedOutDir = path.resolve(root, opts.outDir);
        await mkdir(resolvedOutDir, {recursive: true});
        const outputs = [
            ['github-release-notes.md', githubNotes],
            ['store-notes.md', storeNotes.markdown],
            ['store-notes.json', `${JSON.stringify({
                version: storeNotes.version,
                maxChars: storeNotes.maxChars,
                zhCN: storeNotes.zhCN,
                enUS: storeNotes.enUS,
            }, null, 2)}\n`],
            ['firefox-amo-reviewer-notes.md', firefoxAmoNotes.text],
            ['firefox-amo-metadata.json', `${JSON.stringify(firefoxAmoNotes.metadataJson, null, 2)}\n`],
        ];
        for (const [name, content] of outputs) {
            const filePath = path.join(resolvedOutDir, name);
            await writeFile(filePath, content, 'utf8');
            writtenFiles.push(filePath);
        }
    }

    const result = {
        dryRun: opts.dryRun,
        applied,
        currentVersion: pkg.version,
        targetVersion,
        tag: `v${targetVersion}`,
        fromRef: baseRef,
        toRef: opts.toRef,
        commitCount: commits.length,
        breakingCount: breaking.length,
        categoryCounts: Object.fromEntries(CATEGORY_ORDER.map(key => [key, buckets[key].length])),
        versionChanges,
        ecosystemMatrixSha256: preMatrixCheck.compatibilityMatrixSha256,
        writtenFiles,
        notes: {
            github: githubNotes,
            store: storeNotes,
            firefoxAmo: firefoxAmoNotes,
        },
    };

    if (opts.json) {
        log(JSON.stringify(result, null, 2));
    } else {
        log(`[prepare-release] Target: v${targetVersion} (fromRef: ${baseRef ?? '<initial>'}, commits: ${commits.length}, mode: ${opts.apply ? 'apply' : 'dry-run'})`);
        if (versionChanges.length > 0) {
            for (const change of versionChanges) {
                log(`[prepare-release] ${applied ? 'Updated' : 'Planned'}: ${change.file}#${change.field} ${change.from} -> ${change.to}`);
            }
        }
        if (writtenFiles.length > 0) {
            log(`[prepare-release] Wrote ${writtenFiles.length} release-note files to ${path.resolve(root, opts.outDir)}`);
        } else {
            log('\n--- GitHub Release Notes ---\n' + githubNotes.trimEnd());
            log('\n--- Store Bilingual Notes ---\n' + storeNotes.markdown.trimEnd());
            log('\n--- Firefox AMO Reviewer Notes ---\n' + firefoxAmoNotes.text.trimEnd());
        }
    }

    return result;
}

export function formatUsage() {
    return [
        'Usage: node scripts/release/prepare-release.mjs [options]',
        '',
        'Options:',
        '  --version <X.Y.Z>              Target product version (default: package.json#version)',
        '  --userscript-version <X.Y.Z>   Optional target userscriptVersion',
        '  --since-tag <tag>              Base git tag for changelog (default: latest v* tag)',
        '  --from-ref <ref>               Base git ref for changelog (mutually exclusive with --since-tag)',
        '  --to-ref <ref>                 End git ref for changelog (default: HEAD)',
        '  --out-dir <dir>                Write generated release notes files into directory',
        '  --repo <owner/repo>            GitHub repository (default: FluentRead/FluentRead)',
        '  --store-max-chars <N>          Max characters per locale for store notes (default: 500)',
        '  --dry-run                      Preview without mutating package.json (default)',
        '  --apply                        Apply version bump to package.json and re-verify ecosystem matrix',
        '  --json                         Print machine-readable JSON output',
        '  -h, --help                     Show this help message',
    ].join('\n');
}

async function main() {
    const opts = parsePrepareReleaseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log(formatUsage());
        return;
    }
    await runPrepareRelease(opts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => {
        console.error(`[prepare-release] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
