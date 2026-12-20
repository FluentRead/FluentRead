#!/usr/bin/env node

/**
 * @file scripts/i18n/check-i18n-sync.mjs
 * 文件职责：扫描 FluentRead 的模块化与顶层多语言 JSON 目录，检查缺失键、多余键、占位符插值不一致、空值与未翻译脚手架占位符，并生成结构化翻译待办包。
 * 主要内容：
 * - 自动识别 `src/core/i18n/messages/` 下的 8 语言扁平模块、8 语言 `{messages, legacy}` 嵌套模块、7 语言旧中文键目录与顶层按语言索引的 JSON；
 * - 对比基准语言（默认 `zh-CN`，7 语言旧目录自动以 `en-US` 为基准）与其余目标语言，提取 `{name}`、`{{name}}`、`%s`/`%d` 等占位符集合；
 * - 支持 `--report-json`、`--report-md`、`--write-todo`（仅输出独立待办包，不改写既有语言文件）、`--dry-run` 与 `--strict` 退出码。
 * 模块边界：纯静态文件检查与报告生成，不发起网络请求、不调用外部翻译 API、不修改 `src/core/i18n/` 下任何现有目录文件。
 */

import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const SUPPORTED_LOCALES = Object.freeze([
    'zh-CN',
    'zh-TW',
    'en-US',
    'ja-JP',
    'ko-KR',
    'fr-FR',
    'ru-RU',
    'es-ES',
]);

const LOCALE_ALIASES = Object.freeze({
    en: 'en-US',
    'en-us': 'en-US',
    zh: 'zh-CN',
    'zh-cn': 'zh-CN',
    'zh-tw': 'zh-TW',
    ja: 'ja-JP',
    'ja-jp': 'ja-JP',
    ko: 'ko-KR',
    'ko-kr': 'ko-KR',
    fr: 'fr-FR',
    'fr-fr': 'fr-FR',
    ru: 'ru-RU',
    'ru-ru': 'ru-RU',
    es: 'es-ES',
    'es-es': 'es-ES',
});

// Intentionally single-locale special directories in src/core/i18n/messages/.
const SINGLE_LOCALE_SPECIAL_DIRS = new Set(['zh-tw-legacy', 'count-forms']);

// Per-locale legacy Chinese-text override maps where locales intentionally carry language-specific entries.
const LEGACY_TEXT_OVERRIDE_DIRS = new Set(['legacy-corrections', 'legacy-overrides', 'runtime-feedback']);

// Top-level files that are regex/pattern rules rather than locale message catalogs.
const IGNORED_TOP_LEVEL_JSON = new Set(['config-diff-patterns.json']);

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

export function normalizeLocaleCode(value) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (SUPPORTED_LOCALES.includes(trimmed)) return trimmed;
    const aliased = LOCALE_ALIASES[trimmed.toLowerCase()];
    if (aliased) return aliased;
    return trimmed;
}

export function extractPlaceholders(text) {
    if (typeof text !== 'string' || text.length === 0) return [];
    const tokens = [];
    // Double-brace placeholders {{name}}
    const doubleBrace = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/gu;
    let remaining = text.replace(doubleBrace, (_match, name) => {
        tokens.push(`{{${name}}}`);
        return ' ';
    });
    // Single-brace placeholders {name} matching FluentRead's TEMPLATE_PARAM_PATTERN
    const singleBrace = /\{([a-zA-Z0-9_]+)\}/gu;
    remaining = remaining.replace(singleBrace, (_match, name) => {
        tokens.push(`{${name}}`);
        return ' ';
    });
    // Printf-style placeholders (%s, %d, %1$s, %.2f)
    const printfPattern = /%(?:[1-9]\d*\$)?[+-]?(?:\d+)?(?:\.\d+)?[sdifuxXo]/gu;
    for (const match of remaining.matchAll(printfPattern)) {
        tokens.push(match[0]);
    }
    return tokens.sort();
}

export function isScaffoldStubValue(locale, key, value) {
    if (typeof value !== 'string') return false;
    return value.trim() === `[${locale}] ${key}`;
}

export function parseArgs(argv) {
    const options = {
        root: DEFAULT_ROOT,
        dir: '',
        canonical: 'zh-CN',
        locales: null,
        catalogs: null,
        reportJson: '',
        reportMd: '',
        writeTodo: '',
        includeLegacy: false,
        strict: false,
        dryRun: false,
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
        if (arg === '--strict') {
            options.strict = true;
            continue;
        }
        if (arg === '--include-legacy') {
            options.includeLegacy = true;
            continue;
        }
        if (arg === '--dry-run') {
            options.dryRun = true;
            continue;
        }
        if (arg === '--json') {
            options.json = true;
            continue;
        }
        if (['--root', '--dir', '--canonical', '--locales', '--catalog', '--report-json', '--report-md', '--write-todo'].includes(arg)) {
            const value = argv[++index];
            if (value === undefined || value.startsWith('--')) {
                throw new Error(`Missing value for ${arg}`);
            }
            if (arg === '--root') options.root = path.resolve(value);
            else if (arg === '--dir') options.dir = path.resolve(value);
            else if (arg === '--canonical') {
                const normalized = normalizeLocaleCode(value);
                if (!SUPPORTED_LOCALES.includes(normalized)) {
                    throw new Error(`Unsupported canonical locale '${value}'. Expected one of: ${SUPPORTED_LOCALES.join(', ')}`);
                }
                options.canonical = normalized;
            } else if (arg === '--locales') {
                const parsed = value.split(',').map(normalizeLocaleCode).filter(Boolean);
                for (const loc of parsed) {
                    if (!SUPPORTED_LOCALES.includes(loc)) {
                        throw new Error(`Unsupported locale '${loc}' in --locales`);
                    }
                }
                options.locales = [...new Set(parsed)];
            } else if (arg === '--catalog') {
                options.catalogs = [...new Set(value.split(',').map(s => s.trim()).filter(Boolean))];
            } else if (arg === '--report-json') options.reportJson = value.trim();
            else if (arg === '--report-md') options.reportMd = value.trim();
            else if (arg === '--write-todo') options.writeTodo = value.trim();
            continue;
        }
        throw new Error(`Unknown argument: ${arg}`);
    }

    if (!options.dir) {
        options.dir = path.join(options.root, 'src/core/i18n/messages');
    }
    return options;
}

export function getHelpText() {
    return [
        'Usage: node scripts/i18n/check-i18n-sync.mjs [options]',
        '',
        'Audit FluentRead i18n message catalogs across all 8 locales for missing keys,',
        'orphan/extra keys, empty values, placeholder mismatches, and scaffold stubs.',
        '',
        'Options:',
        '  --root <dir>           Repository root (default: repo root)',
        '  --dir <dir>            Messages directory (default: <root>/src/core/i18n/messages)',
        '  --canonical <locale>   Canonical locale (default: zh-CN; alias: en -> en-US)',
        '  --locales <csv>        Filter checked target locales (comma-separated)',
        '  --catalog <csv>        Filter specific catalog names (comma-separated)',
        '  --report-json <path>   Write structured JSON audit report to file',
        '  --report-md <path>     Write concise Markdown report to file',
        '  --write-todo <path>    Write structured translation todo pack (never modifies locale files)',
        '  --include-legacy       Also audit per-locale legacy Chinese-text override maps',
        '  --strict               Exit with code 1 when any sync issues are detected',
        '  --dry-run              Analyze and report without writing any files',
        '  --json                 Print JSON report to stdout',
        '  --help, -h             Show this help message',
    ].join('\n');
}

function isPlainRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function compareKeyedCatalog({
    catalogName,
    sourcePath,
    canonicalLocale,
    expectedLocales,
    localeMaps,
    targetLocaleFilter,
}) {
    const canonicalMap = localeMaps[canonicalLocale];
    const issues = {
        missingLocaleFiles: [],
        missingKeys: [],
        extraKeys: [],
        emptyValues: [],
        placeholderMismatches: [],
        scaffoldStubs: [],
    };

    if (!isPlainRecord(canonicalMap)) {
        issues.missingLocaleFiles.push({
            catalog: catalogName,
            locale: canonicalLocale,
            sourcePath,
            reason: `Canonical locale '${canonicalLocale}' missing`,
        });
        return {
            catalog: catalogName,
            sourcePath,
            canonicalLocale,
            canonicalKeyCount: 0,
            checkedLocales: [],
            issues,
        };
    }

    const canonicalKeys = Object.keys(canonicalMap).sort();
    const canonicalKeySet = new Set(canonicalKeys);
    const canonicalPlaceholders = new Map();
    for (const key of canonicalKeys) {
        const val = canonicalMap[key];
        if (typeof val !== 'string' || val.trim() === '') {
            issues.emptyValues.push({catalog: catalogName, locale: canonicalLocale, key});
            canonicalPlaceholders.set(key, []);
        } else {
            canonicalPlaceholders.set(key, extractPlaceholders(val));
        }
    }

    const checkedLocales = expectedLocales.filter(locale => (
        locale !== canonicalLocale && (!targetLocaleFilter || targetLocaleFilter.includes(locale))
    ));

    for (const locale of checkedLocales) {
        const targetMap = localeMaps[locale];
        if (!isPlainRecord(targetMap)) {
            issues.missingLocaleFiles.push({
                catalog: catalogName,
                locale,
                sourcePath,
                reason: `Locale '${locale}' missing in catalog '${catalogName}'`,
            });
            for (const key of canonicalKeys) {
                issues.missingKeys.push({
                    catalog: catalogName,
                    locale,
                    key,
                    canonicalValue: String(canonicalMap[key] ?? ''),
                });
            }
            continue;
        }

        const targetKeys = Object.keys(targetMap).sort();
        const targetKeySet = new Set(targetKeys);

        for (const key of canonicalKeys) {
            if (!targetKeySet.has(key)) {
                issues.missingKeys.push({
                    catalog: catalogName,
                    locale,
                    key,
                    canonicalValue: String(canonicalMap[key] ?? ''),
                });
                continue;
            }
            const value = targetMap[key];
            if (typeof value !== 'string' || value.trim() === '') {
                issues.emptyValues.push({
                    catalog: catalogName,
                    locale,
                    key,
                    canonicalValue: String(canonicalMap[key] ?? ''),
                });
                continue;
            }
            if (isScaffoldStubValue(locale, key, value)) {
                issues.scaffoldStubs.push({
                    catalog: catalogName,
                    locale,
                    key,
                    value,
                    canonicalValue: String(canonicalMap[key] ?? ''),
                });
            }
            const expectedPh = canonicalPlaceholders.get(key) ?? [];
            const actualPh = extractPlaceholders(value);
            if (expectedPh.length !== actualPh.length || expectedPh.some((item, i) => item !== actualPh[i])) {
                issues.placeholderMismatches.push({
                    catalog: catalogName,
                    locale,
                    key,
                    expected: expectedPh,
                    actual: actualPh,
                    canonicalValue: String(canonicalMap[key] ?? ''),
                    value,
                });
            }
        }

        for (const key of targetKeys) {
            if (!canonicalKeySet.has(key)) {
                issues.extraKeys.push({catalog: catalogName, locale, key});
            }
        }
    }

    return {
        catalog: catalogName,
        sourcePath,
        canonicalLocale,
        canonicalKeyCount: canonicalKeys.length,
        checkedLocales,
        issues,
    };
}

function readJsonSafe(filePath, parseErrors, relPath) {
    try {
        return JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (error) {
        parseErrors.push({
            file: relPath,
            error: error instanceof Error ? error.message : String(error),
        });
        return null;
    }
}

export function scanI18nCatalogs({
    dir,
    root = DEFAULT_ROOT,
    canonical = 'zh-CN',
    locales = null,
    catalogs = null,
    includeLegacy = false,
} = {}) {
    const messagesDir = path.resolve(dir || path.join(root, 'src/core/i18n/messages'));
    const canonicalLocale = normalizeLocaleCode(canonical) || 'zh-CN';
    const targetLocaleFilter = Array.isArray(locales) && locales.length > 0 ? locales.map(normalizeLocaleCode) : null;
    const catalogFilter = Array.isArray(catalogs) && catalogs.length > 0 ? new Set(catalogs) : null;

    if (!existsSync(messagesDir)) {
        throw new Error(`Messages directory does not exist: ${messagesDir}`);
    }

    const entries = readdirSync(messagesDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name));
    const catalogReports = [];
    const parseErrors = [];

    // 1. Scan modular subdirectories
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (SINGLE_LOCALE_SPECIAL_DIRS.has(entry.name)) continue;
        if (!includeLegacy && LEGACY_TEXT_OVERRIDE_DIRS.has(entry.name)) continue;

        const subDir = path.join(messagesDir, entry.name);
        const jsonFiles = readdirSync(subDir).filter(name => name.endsWith('.json')).sort();
        const localeFiles = jsonFiles.filter(name => SUPPORTED_LOCALES.includes(name.slice(0, -5)));
        if (localeFiles.length === 0) continue;

        const loadedByLocale = {};
        for (const file of localeFiles) {
            const loc = file.slice(0, -5);
            const abs = path.join(subDir, file);
            const rel = path.relative(root, abs).replaceAll(path.sep, '/');
            const parsed = readJsonSafe(abs, parseErrors, rel);
            if (isPlainRecord(parsed)) {
                loadedByLocale[loc] = parsed;
            }
        }

        const hasZhCn = Object.hasOwn(loadedByLocale, 'zh-CN');
        const sampleRecord = loadedByLocale['zh-CN'] || loadedByLocale['en-US'] || Object.values(loadedByLocale)[0];
        const isNestedMessagesLegacy = isPlainRecord(sampleRecord) && isPlainRecord(sampleRecord.messages);
        const relDir = path.relative(root, subDir).replaceAll(path.sep, '/');

        if (isNestedMessagesLegacy) {
            // Compare .messages across all 8 locales
            const messagesCatalogName = `${entry.name}:messages`;
            if (!catalogFilter || catalogFilter.has(entry.name) || catalogFilter.has(messagesCatalogName)) {
                const msgMaps = {};
                for (const [loc, doc] of Object.entries(loadedByLocale)) {
                    if (isPlainRecord(doc.messages)) msgMaps[loc] = doc.messages;
                }
                const chosenCanonical = Object.hasOwn(msgMaps, canonicalLocale) ? canonicalLocale : 'zh-CN';
                catalogReports.push(compareKeyedCatalog({
                    catalogName: messagesCatalogName,
                    sourcePath: relDir,
                    canonicalLocale: chosenCanonical,
                    expectedLocales: SUPPORTED_LOCALES,
                    localeMaps: msgMaps,
                    targetLocaleFilter,
                }));
            }

            // Compare .legacy only when --include-legacy is enabled (legacy maps hold per-locale Chinese-text overrides).
            if (includeLegacy) {
                const legacyMaps = {};
                for (const [loc, doc] of Object.entries(loadedByLocale)) {
                    if (isPlainRecord(doc.legacy)) legacyMaps[loc] = doc.legacy;
                }
                const zhLegacyCount = Object.keys(legacyMaps['zh-CN'] || {}).length;
                const enLegacyCount = Object.keys(legacyMaps['en-US'] || {}).length;
                if (zhLegacyCount > 0 || enLegacyCount > 0) {
                    const legacyCatalogName = `${entry.name}:legacy`;
                    if (!catalogFilter || catalogFilter.has(entry.name) || catalogFilter.has(legacyCatalogName)) {
                        const expectedLocales = zhLegacyCount > 0
                            ? SUPPORTED_LOCALES
                            : SUPPORTED_LOCALES.filter(loc => loc !== 'zh-CN');
                        const chosenCanonical = zhLegacyCount > 0
                            ? (expectedLocales.includes(canonicalLocale) ? canonicalLocale : 'zh-CN')
                            : (expectedLocales.includes(canonicalLocale) ? canonicalLocale : 'en-US');
                        catalogReports.push(compareKeyedCatalog({
                            catalogName: legacyCatalogName,
                            sourcePath: relDir,
                            canonicalLocale: chosenCanonical,
                            expectedLocales,
                            localeMaps: legacyMaps,
                            targetLocaleFilter,
                        }));
                    }
                }
            }
        } else {
            if (catalogFilter && !catalogFilter.has(entry.name)) continue;
            const expectedLocales = hasZhCn
                ? SUPPORTED_LOCALES
                : SUPPORTED_LOCALES.filter(loc => loc !== 'zh-CN');
            const chosenCanonical = expectedLocales.includes(canonicalLocale)
                ? canonicalLocale
                : (hasZhCn ? 'zh-CN' : 'en-US');
            catalogReports.push(compareKeyedCatalog({
                catalogName: entry.name,
                sourcePath: relDir,
                canonicalLocale: chosenCanonical,
                expectedLocales,
                localeMaps: loadedByLocale,
                targetLocaleFilter,
            }));
        }
    }

    // 2. Scan top-level locale-keyed JSON files
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        if (IGNORED_TOP_LEVEL_JSON.has(entry.name)) continue;

        const catalogName = entry.name.slice(0, -5);
        if (catalogFilter && !catalogFilter.has(catalogName) && !catalogFilter.has(entry.name)) continue;

        const abs = path.join(messagesDir, entry.name);
        const rel = path.relative(root, abs).replaceAll(path.sep, '/');
        const parsed = readJsonSafe(abs, parseErrors, rel);
        if (!isPlainRecord(parsed)) continue;

        const topKeys = Object.keys(parsed);
        const allLocaleKeys = topKeys.length > 0 && topKeys.every(k => SUPPORTED_LOCALES.includes(k));
        if (allLocaleKeys) {
            const firstValue = parsed[topKeys[0]];
            if (typeof firstValue === 'string') {
                // e.g. brand-taglines.json: { "zh-CN": "...", "en-US": "..." }
                const localeMaps = {};
                for (const loc of topKeys) {
                    localeMaps[loc] = {[catalogName]: parsed[loc]};
                }
                catalogReports.push(compareKeyedCatalog({
                    catalogName,
                    sourcePath: rel,
                    canonicalLocale,
                    expectedLocales: SUPPORTED_LOCALES,
                    localeMaps,
                    targetLocaleFilter,
                }));
            } else if (isPlainRecord(firstValue)) {
                // e.g. count-forms.json: { "zh-CN": { key: val }, ... }
                catalogReports.push(compareKeyedCatalog({
                    catalogName,
                    sourcePath: rel,
                    canonicalLocale,
                    expectedLocales: SUPPORTED_LOCALES,
                    localeMaps: parsed,
                    targetLocaleFilter,
                }));
            }
        } else {
            // e.g. command-descriptions.json: { openPopup: { "zh-CN": "...", ... } }
            const isNestedByCommand = topKeys.length > 0 && topKeys.every(key => {
                const inner = parsed[key];
                return isPlainRecord(inner) && Object.keys(inner).some(k => SUPPORTED_LOCALES.includes(k));
            });
            if (isNestedByCommand) {
                const localeMaps = {};
                for (const loc of SUPPORTED_LOCALES) {
                    const map = {};
                    let hasAny = false;
                    for (const key of topKeys) {
                        if (Object.hasOwn(parsed[key], loc)) {
                            map[key] = parsed[key][loc];
                            hasAny = true;
                        }
                    }
                    if (hasAny) localeMaps[loc] = map;
                }
                catalogReports.push(compareKeyedCatalog({
                    catalogName,
                    sourcePath: rel,
                    canonicalLocale,
                    expectedLocales: SUPPORTED_LOCALES,
                    localeMaps,
                    targetLocaleFilter,
                }));
            }
        }
    }

    // 3. Aggregate totals
    const totals = {
        catalogsScanned: catalogReports.length,
        canonicalKeys: 0,
        parseErrors: parseErrors.length,
        missingLocaleFiles: 0,
        missingKeys: 0,
        extraKeys: 0,
        emptyValues: 0,
        placeholderMismatches: 0,
        scaffoldStubs: 0,
        totalIssues: parseErrors.length,
    };

    const byLocale = {};
    for (const loc of SUPPORTED_LOCALES) {
        byLocale[loc] = {
            missingLocaleFiles: 0,
            missingKeys: 0,
            extraKeys: 0,
            emptyValues: 0,
            placeholderMismatches: 0,
            scaffoldStubs: 0,
        };
    }

    for (const report of catalogReports) {
        totals.canonicalKeys += report.canonicalKeyCount;
        for (const kind of ['missingLocaleFiles', 'missingKeys', 'extraKeys', 'emptyValues', 'placeholderMismatches', 'scaffoldStubs']) {
            const list = report.issues[kind];
            totals[kind] += list.length;
            totals.totalIssues += list.length;
            for (const item of list) {
                if (byLocale[item.locale]) {
                    byLocale[item.locale][kind]++;
                }
            }
        }
    }

    return {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        messagesDir: path.relative(root, messagesDir).replaceAll(path.sep, '/') || '.',
        canonicalLocale,
        status: totals.totalIssues === 0 ? 'clean' : 'drift-detected',
        hasIssues: totals.totalIssues > 0,
        totals,
        byLocale,
        parseErrors,
        catalogs: catalogReports.filter(item => (
            item.issues.missingLocaleFiles.length > 0
            || item.issues.missingKeys.length > 0
            || item.issues.extraKeys.length > 0
            || item.issues.emptyValues.length > 0
            || item.issues.placeholderMismatches.length > 0
            || item.issues.scaffoldStubs.length > 0
        )),
    };
}

export function buildTodoPack(report) {
    const tasksByLocale = {};
    for (const catalog of report.catalogs) {
        const pushTask = (locale, entry) => {
            if (!tasksByLocale[locale]) tasksByLocale[locale] = [];
            tasksByLocale[locale].push(entry);
        };
        for (const item of catalog.issues.missingKeys) {
            pushTask(item.locale, {
                reason: 'missing-key',
                catalog: item.catalog,
                sourcePath: catalog.sourcePath,
                key: item.key,
                canonicalLocale: catalog.canonicalLocale,
                canonicalValue: item.canonicalValue,
                placeholders: extractPlaceholders(item.canonicalValue),
                translation: '',
            });
        }
        for (const item of catalog.issues.emptyValues) {
            pushTask(item.locale, {
                reason: 'empty-value',
                catalog: item.catalog,
                sourcePath: catalog.sourcePath,
                key: item.key,
                canonicalLocale: catalog.canonicalLocale,
                canonicalValue: item.canonicalValue ?? '',
                placeholders: extractPlaceholders(item.canonicalValue ?? ''),
                translation: '',
            });
        }
        for (const item of catalog.issues.placeholderMismatches) {
            pushTask(item.locale, {
                reason: 'placeholder-mismatch',
                catalog: item.catalog,
                sourcePath: catalog.sourcePath,
                key: item.key,
                canonicalLocale: catalog.canonicalLocale,
                canonicalValue: item.canonicalValue,
                currentValue: item.value,
                expectedPlaceholders: item.expected,
                actualPlaceholders: item.actual,
                translation: '',
            });
        }
        for (const item of catalog.issues.scaffoldStubs) {
            pushTask(item.locale, {
                reason: 'scaffold-stub',
                catalog: item.catalog,
                sourcePath: catalog.sourcePath,
                key: item.key,
                canonicalLocale: catalog.canonicalLocale,
                canonicalValue: item.canonicalValue,
                currentValue: item.value,
                placeholders: extractPlaceholders(item.canonicalValue),
                translation: '',
            });
        }
    }

    const totalTasks = Object.values(tasksByLocale).reduce((sum, list) => sum + list.length, 0);
    return {
        schemaVersion: 1,
        generatedAt: report.generatedAt,
        canonicalLocale: report.canonicalLocale,
        totalTasks,
        locales: tasksByLocale,
    };
}

export function formatI18nReportMarkdown(report) {
    const lines = [
        '<!-- fluentread-i18n-sync -->',
        '## i18n Incremental Sync Check',
        '',
        `- **Status**: \`${report.status}\``,
        `- **Canonical locale**: \`${report.canonicalLocale}\``,
        `- **Catalogs scanned**: ${report.totals.catalogsScanned} (${report.totals.canonicalKeys} canonical keys)`,
        `- **Total issues**: ${report.totals.totalIssues}`,
        '',
        '| Issue Type | Count |',
        '| --- | ---: |',
        `| Missing locale files | ${report.totals.missingLocaleFiles} |`,
        `| Missing keys | ${report.totals.missingKeys} |`,
        `| Extra / orphan keys | ${report.totals.extraKeys} |`,
        `| Empty values | ${report.totals.emptyValues} |`,
        `| Placeholder mismatches | ${report.totals.placeholderMismatches} |`,
        `| Untranslated scaffold stubs | ${report.totals.scaffoldStubs} |`,
        `| JSON parse errors | ${report.totals.parseErrors} |`,
        '',
    ];

    if (report.totals.totalIssues > 0) {
        lines.push('### Breakdown by Locale', '');
        lines.push('| Locale | Missing Files | Missing Keys | Extra Keys | Empty | Placeholder | Stubs |');
        lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
        for (const locale of SUPPORTED_LOCALES) {
            const row = report.byLocale[locale];
            const sum = row.missingLocaleFiles + row.missingKeys + row.extraKeys + row.emptyValues + row.placeholderMismatches + row.scaffoldStubs;
            if (sum === 0) continue;
            lines.push(`| \`${locale}\` | ${row.missingLocaleFiles} | ${row.missingKeys} | ${row.extraKeys} | ${row.emptyValues} | ${row.placeholderMismatches} | ${row.scaffoldStubs} |`);
        }
        lines.push('');

        if (report.catalogs.length > 0) {
            lines.push('### Affected Catalogs (top 20)', '');
            for (const catalog of report.catalogs.slice(0, 20)) {
                const parts = [];
                if (catalog.issues.missingLocaleFiles.length) parts.push(`${catalog.issues.missingLocaleFiles.length} missing files`);
                if (catalog.issues.missingKeys.length) parts.push(`${catalog.issues.missingKeys.length} missing keys`);
                if (catalog.issues.extraKeys.length) parts.push(`${catalog.issues.extraKeys.length} extra keys`);
                if (catalog.issues.emptyValues.length) parts.push(`${catalog.issues.emptyValues.length} empty`);
                if (catalog.issues.placeholderMismatches.length) parts.push(`${catalog.issues.placeholderMismatches.length} placeholder`);
                if (catalog.issues.scaffoldStubs.length) parts.push(`${catalog.issues.scaffoldStubs.length} stubs`);
                lines.push(`- \`${catalog.catalog}\` (\`${catalog.sourcePath}\`): ${parts.join(', ')}`);
            }
            lines.push('');
        }
    }

    return `${lines.join('\n').trimEnd()}\n`;
}

function writeOutputFile(filePath, content) {
    const resolved = path.resolve(filePath);
    mkdirSync(path.dirname(resolved), {recursive: true});
    writeFileSync(resolved, content, 'utf8');
}

export function runI18nSyncCheck(options) {
    const report = scanI18nCatalogs({
        dir: options.dir,
        root: options.root,
        canonical: options.canonical,
        locales: options.locales,
        catalogs: options.catalogs,
        includeLegacy: options.includeLegacy,
    });
    const markdown = formatI18nReportMarkdown(report);
    const todoPack = buildTodoPack(report);

    if (!options.dryRun) {
        if (options.reportJson) {
            writeOutputFile(options.reportJson, `${JSON.stringify(report, null, 2)}\n`);
        }
        if (options.reportMd) {
            writeOutputFile(options.reportMd, markdown);
        }
        if (options.writeTodo) {
            writeOutputFile(options.writeTodo, `${JSON.stringify(todoPack, null, 2)}\n`);
        }
    }

    return {report, markdown, todoPack};
}

export function main(argv = process.argv.slice(2)) {
    const options = parseArgs(argv);
    if (options.help) {
        console.log(getHelpText());
        return 0;
    }

    const {report, markdown} = runI18nSyncCheck(options);
    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(markdown);
    }

    if (options.strict && report.hasIssues) {
        return 1;
    }
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        process.exitCode = main();
    } catch (error) {
        console.error(`[check-i18n-sync] ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
        process.exitCode = 1;
    }
}
