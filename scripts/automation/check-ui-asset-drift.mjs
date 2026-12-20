#!/usr/bin/env node

/**
 * @file scripts/automation/check-ui-asset-drift.mjs
 * 文件职责：检测 UI 与文档截图/宣传素材的源码变更漂移，校验资产清单与哈希完整性，并输出 JSON/Markdown 报告。
 * 主要内容：
 * - 基于 Git 基准提交或显式变更文件列表，将变更精准映射到 `capture-docs-ui.cjs` 与 `capture-product-assets.cjs` 采集目标；
 * - 校验 `docs/maintainers/marketing/asset-manifest.json` 与 `docs/.vitepress/theme/guide-ui.json` 中登记的输出文件存在性、尺寸字节与 SHA-256 摘要；
 * - 默认 `--dry-run` 只读巡检；显式传入 `--capture` 且提供采集运行时参数时，可串行执行采集并对比采集前后输出哈希差异。
 * 模块边界：默认不启动浏览器、不修改仓库截图或配置；所有子进程调用使用参数数组且禁用 shell。
 */

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const DOCS_UI_SOURCE_FILES = Object.freeze([
    'src/features/translation-center/ui/TranslationCenter.vue',
    'src/ui/components/UiLanguageOnboarding.vue',
    'src/app/popup/PopupApp.vue',
    'src/features/settings/ui/SettingsSections.vue',
    'src/features/settings/ui/services/ServiceConfiguration.vue',
    'src/features/settings/ui/services/ServiceCatalog.vue',
]);

export const CAPTURE_TARGETS = Object.freeze({
    'docs-ui': Object.freeze({
        id: 'docs-ui',
        label: 'Docs UI screenshots (capture-docs-ui.cjs)',
        script: 'scripts/capture-docs-ui.cjs',
        manifest: 'docs/.vitepress/theme/guide-ui.json',
        patterns: [
            /^src\/app\/popup\//u,
            /^src\/app\/options\//u,
            /^src\/features\/settings\/ui\//u,
            /^src\/features\/translation-center\/ui\//u,
            /^src\/ui\//u,
            /^src\/core\/i18n\/messages\/(?:zh-CN|en-US)\.ts$/u,
            /^src\/core\/i18n\/messages\/onboarding/u,
            /^docs\/\.vitepress\/theme\/guide-ui\.json$/u,
            /^docs\/public\/screenshots\/ui\//u,
            /^scripts\/capture-docs-ui\.cjs$/u,
        ],
    }),
    'product-assets': Object.freeze({
        id: 'product-assets',
        label: 'Product & store marketing assets (capture-product-assets.cjs + build-product-assets.cjs)',
        script: 'scripts/capture-product-assets.cjs',
        buildScript: 'scripts/build-product-assets.cjs',
        manifest: 'docs/maintainers/marketing/asset-manifest.json',
        patterns: [
            /^src\/app\/popup\//u,
            /^src\/features\/settings\/ui\//u,
            /^src\/features\/document-translation\//u,
            /^src\/features\/selection-translation\//u,
            /^src\/features\/reading-card\//u,
            /^src\/ui\/styles\//u,
            /^src\/core\/i18n\/messages\/brand-taglines\.json$/u,
            /^src\/core\/i18n\/messages\/product-descriptions\.json$/u,
            /^assets\/brand\//u,
            /^public\/icon\//u,
            /^docs\/maintainers\/marketing\//u,
            /^docs\/public\/screenshots\/(?!ui\/)/u,
            /^scripts\/(?:capture|build)-product-assets\.cjs$/u,
        ],
    }),
});

const SECRET_PATTERNS = [
    /\b(gh[pousr]_[A-Za-z0-9_]{16,})\b/gu,
    /\b(github_pat_[A-Za-z0-9_]{20,})\b/gu,
    /\b(sk-[A-Za-z0-9_-]{20,})\b/gu,
    /(Bearer\s+)[A-Za-z0-9._-]{16,}/giu,
];

export function redactSecrets(input, extraSecrets = []) {
    let text = String(input ?? '');
    for (const secret of extraSecrets) {
        if (typeof secret === 'string' && secret.length >= 6) {
            text = text.split(secret).join('[REDACTED]');
        }
    }
    for (const pattern of SECRET_PATTERNS) {
        text = text.replace(pattern, (match, group1) => (
            group1 && match.startsWith(group1) && group1.toLowerCase().startsWith('bearer')
                ? `${group1}[REDACTED]`
                : '[REDACTED]'
        ));
    }
    return text;
}

export function computeFileSha256(filePath) {
    const hash = createHash('sha256');
    hash.update(readFileSync(filePath));
    return hash.digest('hex');
}

export function normalizeRepoPath(filePath) {
    return String(filePath ?? '').trim().replaceAll('\\', '/').replace(/^\.\//u, '');
}

export function parseArgs(argv) {
    const options = {
        root: DEFAULT_ROOT,
        base: 'HEAD^',
        changedFiles: null,
        capture: false,
        dryRun: true,
        runtime: process.env.PLAYWRIGHT_ROOT || '',
        helper: process.env.FOCUS_SAFE_HELPER || '',
        reportJson: '',
        reportMd: '',
        strict: false,
        json: false,
        help: false,
    };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') {
            options.help = true;
            return options;
        }
        if (arg === '--dry-run') {
            options.dryRun = true;
            options.capture = false;
            continue;
        }
        if (arg === '--capture') {
            options.capture = true;
            options.dryRun = false;
            continue;
        }
        if (arg === '--strict') {
            options.strict = true;
            continue;
        }
        if (arg === '--json') {
            options.json = true;
            continue;
        }
        if (['--root', '--base', '--changed-files', '--runtime', '--helper', '--report-json', '--report-md'].includes(arg)) {
            const value = argv[++index];
            if (value === undefined || value.startsWith('--')) {
                throw new Error(`Missing value for ${arg}`);
            }
            if (arg === '--root') options.root = path.resolve(value);
            else if (arg === '--base') options.base = value.trim();
            else if (arg === '--changed-files') {
                options.changedFiles = value.split(',').map(normalizeRepoPath).filter(Boolean);
            } else if (arg === '--runtime') options.runtime = value.trim();
            else if (arg === '--helper') options.helper = value.trim();
            else if (arg === '--report-json') options.reportJson = value.trim();
            else if (arg === '--report-md') options.reportMd = value.trim();
            continue;
        }
        throw new Error(`Unknown argument: ${arg}`);
    }

    return options;
}

export function getHelpText() {
    return [
        'Usage: node scripts/automation/check-ui-asset-drift.mjs [options]',
        '',
        'Detect UI/docs source changes affecting FluentRead screenshots & marketing assets,',
        'verify asset manifests and file hashes, and emit JSON/Markdown drift reports.',
        '',
        'Options:',
        '  --root <dir>            Repository root directory (default: repo root)',
        '  --base <git-ref>        Git base ref/SHA for diff detection (default: HEAD^)',
        '  --changed-files <csv>   Override changed files list (comma-separated repo paths)',
        '  --dry-run               Read-only inspection mode (default)',
        '  --capture               Execute capture scripts for affected targets and hash-diff outputs',
        '  --runtime <dir>         Playwright/sharp runtime root for --capture mode',
        '  --helper <path>         Focus-safe browser helper script path for --capture mode',
        '  --report-json <path>    Write JSON drift report to file',
        '  --report-md <path>      Write Markdown drift report to file',
        '  --strict                Exit with code 1 when drift or manifest errors are detected',
        '  --json                  Print JSON report to stdout',
        '  --help, -h              Show this help message',
    ].join('\n');
}

function defaultRunCommand(command, args, {cwd, env} = {}) {
    return spawnSync(command, args, {
        cwd,
        env,
        encoding: 'utf8',
        shell: false,
        timeout: 120_000,
    });
}

export function detectChangedFilesFromGit({root = DEFAULT_ROOT, base = 'HEAD^', runCommand = defaultRunCommand} = {}) {
    const normalizedBase = !base || /^0+$/u.test(base) ? 'HEAD^' : base;
    if (normalizedBase.startsWith('-')) {
        return {
            resolvedBase: null,
            files: [],
            warning: `Ignored unsafe git base ref starting with '-': ${normalizedBase}`,
        };
    }

    const revParse = runCommand('git', ['rev-parse', '--verify', `${normalizedBase}^{commit}`], {cwd: root});
    if (!revParse || revParse.error || revParse.status !== 0) {
        return {
            resolvedBase: null,
            files: [],
            warning: `Unable to resolve git base '${normalizedBase}'; falling back to empty diff`,
        };
    }
    const resolvedBase = String(revParse.stdout ?? '').trim();
    const diff = runCommand('git', ['diff', '--name-only', '--no-renames', resolvedBase, '--'], {cwd: root});
    if (!diff || diff.error || diff.status !== 0) {
        return {
            resolvedBase,
            files: [],
            warning: `git diff failed against ${resolvedBase}: ${redactSecrets(diff?.stderr || diff?.error?.message || 'unknown error')}`,
        };
    }
    const files = String(diff.stdout ?? '')
        .split(/\r?\n/u)
        .map(normalizeRepoPath)
        .filter(Boolean);
    return {resolvedBase, files: [...new Set(files)].sort(), warning: null};
}

export function classifyChangedFiles(changedFiles) {
    const affectedTargets = {};
    for (const target of Object.values(CAPTURE_TARGETS)) {
        const matched = [];
        for (const rawFile of changedFiles) {
            const file = normalizeRepoPath(rawFile);
            if (target.patterns.some(pattern => pattern.test(file))) {
                matched.push(file);
            }
        }
        if (matched.length > 0) {
            affectedTargets[target.id] = {
                id: target.id,
                label: target.label,
                script: target.script,
                ...(target.buildScript ? {buildScript: target.buildScript} : {}),
                manifest: target.manifest,
                matchedFiles: [...new Set(matched)].sort(),
            };
        }
    }
    return affectedTargets;
}

export function verifyAssetManifest(root) {
    const manifestRel = CAPTURE_TARGETS['product-assets'].manifest;
    const manifestAbs = path.join(root, manifestRel);
    const result = {
        manifest: manifestRel,
        exists: existsSync(manifestAbs),
        totalEntries: 0,
        verifiedEntries: 0,
        missingFiles: [],
        sizeMismatches: [],
        invalidEntries: [],
        hashes: {},
    };
    if (!result.exists) {
        return result;
    }

    let parsed;
    try {
        parsed = JSON.parse(readFileSync(manifestAbs, 'utf8'));
    } catch (error) {
        result.invalidEntries.push(`Malformed JSON in ${manifestRel}: ${error instanceof Error ? error.message : String(error)}`);
        return result;
    }

    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    result.totalEntries = entries.length;

    for (const entry of entries) {
        if (!entry || typeof entry.file !== 'string' || !entry.file.trim()) {
            result.invalidEntries.push('Asset manifest entry missing valid "file" path');
            continue;
        }
        const rel = normalizeRepoPath(entry.file);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            result.invalidEntries.push(`Unsafe asset path in manifest: ${rel}`);
            continue;
        }
        const abs = path.join(root, rel);
        if (!existsSync(abs)) {
            result.missingFiles.push(rel);
            continue;
        }
        const stat = statSync(abs);
        if (!stat.isFile() || stat.size === 0) {
            result.invalidEntries.push(`Asset is not a non-empty file: ${rel}`);
            continue;
        }
        if (typeof entry.bytes === 'number' && Number.isFinite(entry.bytes) && entry.bytes !== stat.size) {
            result.sizeMismatches.push({
                file: rel,
                expectedBytes: entry.bytes,
                actualBytes: stat.size,
            });
        }
        result.hashes[rel] = computeFileSha256(abs);
        result.verifiedEntries++;
    }

    return result;
}

export function verifyGuideUiManifest(root) {
    const manifestRel = CAPTURE_TARGETS['docs-ui'].manifest;
    const manifestAbs = path.join(root, manifestRel);
    const result = {
        manifest: manifestRel,
        exists: existsSync(manifestAbs),
        totalEntries: 0,
        verifiedEntries: 0,
        missingFiles: [],
        invalidEntries: [],
        hashes: {},
    };
    if (!result.exists) {
        return result;
    }

    let parsed;
    try {
        parsed = JSON.parse(readFileSync(manifestAbs, 'utf8'));
    } catch (error) {
        result.invalidEntries.push(`Malformed JSON in ${manifestRel}: ${error instanceof Error ? error.message : String(error)}`);
        return result;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        result.invalidEntries.push(`${manifestRel} root must be an object keyed by locale`);
        return result;
    }

    for (const [locale, screenshots] of Object.entries(parsed)) {
        if (!screenshots || typeof screenshots !== 'object' || Array.isArray(screenshots)) {
            result.invalidEntries.push(`Locale '${locale}' must map to screenshot records`);
            continue;
        }
        for (const [name, meta] of Object.entries(screenshots)) {
            result.totalEntries++;
            if (!meta || typeof meta.src !== 'string' || !meta.src.startsWith('/')) {
                result.invalidEntries.push(`${locale}.${name}: invalid src`);
                continue;
            }
            const rel = normalizeRepoPath(path.posix.join('docs/public', meta.src.replace(/^\/+/u, '')));
            if (rel.startsWith('..')) {
                result.invalidEntries.push(`${locale}.${name}: unsafe src path ${meta.src}`);
                continue;
            }
            const abs = path.join(root, rel);
            if (!existsSync(abs)) {
                result.missingFiles.push(rel);
                continue;
            }
            const stat = statSync(abs);
            if (!stat.isFile() || stat.size === 0) {
                result.invalidEntries.push(`${locale}.${name}: empty or non-file asset ${rel}`);
                continue;
            }
            if (!(typeof meta.width === 'number' && meta.width > 0 && typeof meta.height === 'number' && meta.height > 0)) {
                result.invalidEntries.push(`${locale}.${name}: missing positive width/height`);
                continue;
            }
            result.hashes[rel] = computeFileSha256(abs);
            result.verifiedEntries++;
        }
    }

    return result;
}

export function hashTrackedSourceFiles(root) {
    const hashes = {};
    for (const rel of DOCS_UI_SOURCE_FILES) {
        const abs = path.join(root, rel);
        if (existsSync(abs) && statSync(abs).isFile()) {
            hashes[rel] = computeFileSha256(abs);
        }
    }
    return hashes;
}

function buildCaptureCommands(affectedTargetIds, {runtime, helper}) {
    const commands = [];
    const runtimeArg = runtime || '<PLAYWRIGHT_ROOT>';
    const helperArg = helper || '<FOCUS_SAFE_HELPER>';
    if (affectedTargetIds.includes('docs-ui')) {
        commands.push({
            target: 'docs-ui',
            command: 'node',
            args: ['scripts/capture-docs-ui.cjs', '--runtime', runtimeArg, '--helper', helperArg],
        });
    }
    if (affectedTargetIds.includes('product-assets')) {
        commands.push({
            target: 'product-assets',
            command: 'node',
            args: ['scripts/capture-product-assets.cjs', '--runtime', runtimeArg, '--helper', helperArg],
        });
        commands.push({
            target: 'product-assets',
            command: 'node',
            args: ['scripts/capture-product-assets.cjs', '--locale', 'en', '--runtime', runtimeArg, '--helper', helperArg],
        });
        commands.push({
            target: 'product-assets',
            command: 'node',
            args: ['scripts/build-product-assets.cjs', '--runtime', runtimeArg],
        });
    }
    return commands;
}

function diffHashMaps(beforeHashes, afterHashes) {
    const keys = new Set([...Object.keys(beforeHashes), ...Object.keys(afterHashes)]);
    const changed = [];
    const added = [];
    const removed = [];
    for (const key of [...keys].sort()) {
        if (!(key in beforeHashes)) added.push(key);
        else if (!(key in afterHashes)) removed.push(key);
        else if (beforeHashes[key] !== afterHashes[key]) changed.push(key);
    }
    return {changed, added, removed};
}

export function formatDriftMarkdown(report) {
    const lines = [
        '## UI & Docs Asset Drift Report',
        '',
        `- **Status**: \`${report.status}\``,
        `- **Mode**: \`${report.mode}\``,
        `- **Git base**: \`${report.baseMode === 'explicit-list' ? 'explicit-list' : (report.resolvedBase || report.base)}\``,
        `- **Changed files scanned**: ${report.changedFilesCount}`,
        `- **Affected capture targets**: ${report.affectedTargetIds.length > 0 ? report.affectedTargetIds.map(id => `\`${id}\``).join(', ') : 'none'}`,
        '',
    ];

    if (report.warning) {
        lines.push(`> [!WARNING]`, `> ${report.warning}`, '');
    }

    lines.push('### Manifest & Asset Integrity', '');
    lines.push('| Manifest | Entries | Verified | Missing | Size Mismatches | Invalid |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    lines.push(`| \`${report.manifests.guideUi.manifest}\` | ${report.manifests.guideUi.totalEntries} | ${report.manifests.guideUi.verifiedEntries} | ${report.manifests.guideUi.missingFiles.length} | 0 | ${report.manifests.guideUi.invalidEntries.length} |`);
    lines.push(`| \`${report.manifests.productAssets.manifest}\` | ${report.manifests.productAssets.totalEntries} | ${report.manifests.productAssets.verifiedEntries} | ${report.manifests.productAssets.missingFiles.length} | ${report.manifests.productAssets.sizeMismatches.length} | ${report.manifests.productAssets.invalidEntries.length} |`);
    lines.push('');

    if (report.affectedTargetIds.length > 0) {
        lines.push('### Affected Targets & Triggering Files', '');
        for (const id of report.affectedTargetIds) {
            const detail = report.affectedTargets[id];
            lines.push(`#### \`${id}\` — ${detail.label}`, '');
            for (const file of detail.matchedFiles) {
                lines.push(`- \`${file}\``);
            }
            lines.push('');
        }
    }

    if (report.integrityErrors.length > 0) {
        lines.push('### Integrity Errors', '');
        for (const err of report.integrityErrors) {
            lines.push(`- ${err}`);
        }
        lines.push('');
    }

    if (report.recommendedCommands.length > 0) {
        lines.push('### Recommended Refresh Commands', '', '```bash');
        for (const item of report.recommendedCommands) {
            lines.push([item.command, ...item.args].join(' '));
        }
        lines.push('```', '');
    }

    if (report.captureExecution) {
        lines.push('### Capture Comparison', '');
        lines.push(`- **Executed commands**: ${report.captureExecution.executed.length}`);
        lines.push(`- **Changed outputs**: ${report.captureExecution.outputDiff.changed.length}`);
        lines.push(`- **Added outputs**: ${report.captureExecution.outputDiff.added.length}`);
        lines.push(`- **Removed outputs**: ${report.captureExecution.outputDiff.removed.length}`);
        lines.push('');
    }

    return `${lines.join('\n').trimEnd()}\n`;
}

export function checkUiAssetDrift({
    root = DEFAULT_ROOT,
    base = 'HEAD^',
    changedFiles = null,
    capture = false,
    dryRun = !capture,
    runtime = '',
    helper = '',
    runCommand = defaultRunCommand,
} = {}) {
    const resolvedRoot = path.resolve(root);
    let resolvedBase = null;
    let warning = null;
    let files;

    if (Array.isArray(changedFiles)) {
        files = [...new Set(changedFiles.map(normalizeRepoPath).filter(Boolean))].sort();
    } else {
        const gitResult = detectChangedFilesFromGit({root: resolvedRoot, base, runCommand});
        resolvedBase = gitResult.resolvedBase;
        warning = gitResult.warning;
        files = gitResult.files;
    }

    const affectedTargets = classifyChangedFiles(files);
    const affectedTargetIds = Object.keys(affectedTargets).sort();

    const guideUiBefore = verifyGuideUiManifest(resolvedRoot);
    const productAssetsBefore = verifyAssetManifest(resolvedRoot);
    const beforeHashes = {
        ...guideUiBefore.hashes,
        ...productAssetsBefore.hashes,
    };

    const recommendedCommands = buildCaptureCommands(affectedTargetIds, {runtime, helper});

    let captureExecution = null;
    let guideUi = guideUiBefore;
    let productAssets = productAssetsBefore;

    if (capture && !dryRun && affectedTargetIds.length > 0) {
        if (!runtime || !helper) {
            throw new Error('--capture requires both --runtime <PLAYWRIGHT_ROOT> and --helper <FOCUS_SAFE_HELPER>');
        }
        const executed = [];
        for (const item of recommendedCommands) {
            const res = runCommand(item.command, item.args, {cwd: resolvedRoot});
            const status = res?.status ?? 1;
            executed.push({
                target: item.target,
                command: item.command,
                args: item.args,
                status,
                error: res?.error ? redactSecrets(res.error.message) : null,
            });
            if (res?.error || status !== 0) {
                throw new Error(`Capture command failed (${item.args[0]}): ${redactSecrets(res?.stderr || res?.error?.message || `exit ${status}`)}`);
            }
        }
        guideUi = verifyGuideUiManifest(resolvedRoot);
        productAssets = verifyAssetManifest(resolvedRoot);
        const afterHashes = {
            ...guideUi.hashes,
            ...productAssets.hashes,
        };
        captureExecution = {
            executed,
            outputDiff: diffHashMaps(beforeHashes, afterHashes),
        };
    }

    const integrityErrors = [];
    for (const missing of guideUi.missingFiles) {
        integrityErrors.push(`Missing guide-ui screenshot: ${missing}`);
    }
    for (const invalid of guideUi.invalidEntries) {
        integrityErrors.push(`Invalid guide-ui entry: ${invalid}`);
    }
    for (const missing of productAssets.missingFiles) {
        integrityErrors.push(`Missing product asset: ${missing}`);
    }
    for (const mismatch of productAssets.sizeMismatches) {
        integrityErrors.push(`Size mismatch for ${mismatch.file}: manifest=${mismatch.expectedBytes} actual=${mismatch.actualBytes}`);
    }
    for (const invalid of productAssets.invalidEntries) {
        integrityErrors.push(`Invalid asset-manifest entry: ${invalid}`);
    }

    const hasDrift = affectedTargetIds.length > 0 || integrityErrors.length > 0;
    const status = integrityErrors.length > 0
        ? 'integrity-error'
        : affectedTargetIds.length > 0
            ? 'drift-detected'
            : 'clean';

    return {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        mode: capture && !dryRun ? 'capture' : 'dry-run',
        status,
        hasDrift,
        baseMode: Array.isArray(changedFiles) ? 'explicit-list' : 'git-diff',
        base,
        resolvedBase,
        warning,
        changedFilesCount: files.length,
        changedFiles: files,
        affectedTargetIds,
        affectedTargets,
        sourceHashes: hashTrackedSourceFiles(resolvedRoot),
        manifests: {
            guideUi,
            productAssets,
        },
        integrityErrors,
        recommendedCommands,
        captureExecution,
    };
}

function writeOutputFile(filePath, content) {
    const resolved = path.resolve(filePath);
    mkdirSync(path.dirname(resolved), {recursive: true});
    writeFileSync(resolved, content, 'utf8');
}

export function main(argv = process.argv.slice(2)) {
    const options = parseArgs(argv);
    if (options.help) {
        console.log(getHelpText());
        return 0;
    }

    const report = checkUiAssetDrift({
        root: options.root,
        base: options.base,
        changedFiles: options.changedFiles,
        capture: options.capture,
        dryRun: options.dryRun,
        runtime: options.runtime,
        helper: options.helper,
    });
    const markdown = formatDriftMarkdown(report);

    if (options.reportJson) {
        writeOutputFile(options.reportJson, `${JSON.stringify(report, null, 2)}\n`);
    }
    if (options.reportMd) {
        writeOutputFile(options.reportMd, markdown);
    }

    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(markdown);
    }

    if (options.strict && report.hasDrift) {
        return 1;
    }
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        process.exitCode = main();
    } catch (error) {
        console.error(`[check-ui-asset-drift] ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
        process.exitCode = 1;
    }
}
