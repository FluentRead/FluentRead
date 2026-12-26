#!/usr/bin/env node

/**
 * @file scripts/testing/perf-system-ratchet.mjs
 * 文件职责：全系统性能回归棘轮（ratchet），在源码与构建产物上执行确定性只读校验并输出结构化 scorecard。
 * 主要内容：
 * - 零调用助手棘轮：校验 7 个历史零调用助手（localCooperativePacerOptions、createWhisperAutoLanguageLock、
 *   installLocalMediaBinaryChannel、preparePreprocessedOcrInputAsync、runStrip、compileSharedWasmModule、
 *   localHighThroughputWasmThreads）在 src/ 中均至少存在 1 个生产调用点；
 * - 原生 shim 与卫生棘轮：校验 src/ 与 entrypoints/ 中 @ctrl/tinycolor、x-fetch、crypto-js 均为 0 导入；
 *   src/providers/translation/gemini.ts 中 0 JSON.parse(；src/ui/components/UiSelectLite.vue 中 0 原始 #hex 颜色；
 *   PopupDrawer.ts、PopupLanguageSelect.vue、sidepanel/index.ts、TranslationCenter.vue 中 0 element-plus 导入；
 * - 构建产物棘轮（当 --output-dir 或默认 .output/chrome-mv3 存在时执行）：
 *   content-scripts/content.css 与 neteaseMailFrame.css 不存在（0 B）；
 *   content.esm.js 静态 JS 闭包 <= 15,000 B；popup.html（含动态 PopupApp）与 sidepanel.html（含动态 SidepanelApp）闭包无 vendor-element-plus；
 *   PopupDrawer-*.js <= 4,000 B；FloatingBall、WritingPanel、editors 保持动态分包且不被 startContentApp 静态拉入。
 * 模块边界：纯 Node ESM 只读静态与产物检查，不安装依赖、不修改源码或产物、不启动浏览器。
 */

import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const REQUIRED_HELPERS = Object.freeze([
    {name: 'localCooperativePacerOptions', callPattern: /\blocalCooperativePacerOptions\s*\(/gu},
    {name: 'createWhisperAutoLanguageLock', callPattern: /\bcreateWhisperAutoLanguageLock\s*\(/gu},
    {name: 'installLocalMediaBinaryChannel', callPattern: /\binstallLocalMediaBinaryChannel\s*\(/gu},
    {name: 'preparePreprocessedOcrInputAsync', callPattern: /\bpreparePreprocessedOcrInputAsync\s*\(/gu},
    {name: 'runStrip', callPattern: /\.runStrip\s*\(/gu},
    {name: 'compileSharedWasmModule', callPattern: /\bcompileSharedWasmModule\s*\(/gu},
    {name: 'localHighThroughputWasmThreads', callPattern: /\blocalHighThroughputWasmThreads\s*\(/gu},
]);

export const FORBIDDEN_PACKAGES = Object.freeze(['@ctrl/tinycolor', 'x-fetch', 'crypto-js']);
export const ELEMENT_PLUS_FREE_FILES = Object.freeze([
    'src/app/popup/PopupDrawer.ts',
    'src/app/popup/PopupLanguageSelect.vue',
    'src/app/sidepanel/index.ts',
    'src/features/translation-center/ui/TranslationCenter.vue',
]);
export const LAZY_CONTENT_CHUNKS = Object.freeze([
    {label: 'FloatingBall', pattern: /^FloatingBall-.*\.js$/u},
    {label: 'WritingPanel', pattern: /^WritingPanel-.*\.js$/u},
    {label: 'editors', pattern: /^editors-.*\.js$/u},
]);

export const BUNDLE_LIMITS = Object.freeze({
    contentEsmMaxBytes: 15_000,
    popupDrawerMaxBytes: 4_000,
});

const SOURCE_FILE_RE = /\.(?:ts|mts|cts|js|mjs|cjs|vue)$/u;
const BUILT_JS_FILE_RE = /\.(?:js|mjs)$/u;
const HEX_COLOR_RE = /(?<!url\()#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![\w-])/gu;
const REL_JS_IMPORT_RE = /(?:from|import)\s*["'`]((?:\.\.?\/)[^"'`]+\.js)["'`]/gu;
const SHARED_CHUNK_IMPORT_RE = /\bimport(?:\s+[A-Za-z_$][\w$]*\s*,\s*|\s*)\{([^}]*)\}\s*from\s*["']([^"']*shared-[^"'/]+\.esm\.js)["']/gu;
const EXPORT_CLAUSE_RE = /\bexport\s*\{([^}]*)\}(?:\s*from\s*["'][^"']+["'])?/gu;
const EXPORT_DECL_RE = /\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gu;
const SHARED_CHUNK_REL_RE = /^content-scripts\/chunks\/shared-[^/]+\.esm\.js$/u;

export function parseArgs(argv) {
    const options = {
        root: DEFAULT_ROOT,
        outputDir: null,
        explicitOutputDir: false,
        json: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--') continue;
        if (arg === '--help' || arg === '-h') {
            options.help = true;
            continue;
        }
        if (arg === '--json') {
            options.json = true;
            continue;
        }
        if (arg.startsWith('--output-dir=')) {
            const value = arg.slice('--output-dir='.length);
            if (!value) throw new Error('--output-dir 缺少值');
            options.outputDir = value;
            options.explicitOutputDir = true;
            continue;
        }
        if (arg === '--output-dir') {
            const value = argv[++i];
            if (!value || value.startsWith('--')) throw new Error('--output-dir 缺少值');
            options.outputDir = value;
            options.explicitOutputDir = true;
            continue;
        }
        if (arg.startsWith('--root=')) {
            const value = arg.slice('--root='.length);
            if (!value) throw new Error('--root 缺少值');
            options.root = path.resolve(value);
            continue;
        }
        if (arg === '--root') {
            const value = argv[++i];
            if (!value || value.startsWith('--')) throw new Error('--root 缺少值');
            options.root = path.resolve(value);
            continue;
        }
        throw new Error(`未知参数：${arg}`);
    }
    return options;
}

/** 去除 JS/TS/CSS/HTML 注释，同时保留字符串字面量（避免误删 URL 中的 //）。 */
export function stripComments(source, isVueOrHtml = false) {
    let text = isVueOrHtml ? source.replace(/<!--[\s\S]*?-->/gu, '') : source;
    let out = '';
    let i = 0;
    const len = text.length;
    while (i < len) {
        const ch = text[i];
        const next = text[i + 1];
        if (ch === '/' && next === '/') {
            while (i < len && text[i] !== '\n') i += 1;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < len && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
            i += 2;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            const quote = ch;
            out += ch;
            i += 1;
            while (i < len) {
                const cur = text[i];
                out += cur;
                if (cur === '\\' && i + 1 < len) {
                    i += 1;
                    out += text[i];
                } else if (cur === quote) {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        out += ch;
        i += 1;
    }
    return out;
}

function walkMatchingFiles(dir, pattern, out = []) {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walkMatchingFiles(abs, pattern, out);
        else if (entry.isFile() && pattern.test(entry.name)) out.push(abs);
    }
    return out;
}

function walkFiles(dir, out = []) {
    return walkMatchingFiles(dir, SOURCE_FILE_RE, out);
}

function collectImportsForPackage(code, pkgName) {
    if (!code.includes(pkgName)) return [];
    const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const re = new RegExp(
        `(?:\\b(?:import|export)\\s+(?!type\\s+(?:\\{|\\*|[A-Za-z_$]))(?:[^;]{0,600}?\\s+from\\s+)?|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*)["']${escaped}(?:\\/[^"']*)?["']`,
        'gu',
    );
    const matches = [];
    for (const m of code.matchAll(re)) {
        const stmt = m[0];
        const braced = stmt.match(/^(?:import|export)\s*\{([^}]*)\}\s*from\s/u);
        if (braced) {
            const specs = braced[1].split(',').map(s => s.trim()).filter(Boolean);
            if (specs.length > 0 && specs.every(s => /^type\s+/u.test(s))) continue;
        }
        matches.push(stmt.trim().slice(0, 120));
    }
    return matches;
}

function makeCheck(id, category, passed, value, limit, details = {}) {
    return {id, category, passed: Boolean(passed), value, limit, ...details};
}

function loadRawSources(root, dirs, cache = new Map()) {
    const out = [];
    for (const dirName of dirs) {
        for (const abs of walkFiles(path.join(root, dirName))) {
            if (!cache.has(abs)) {
                const rel = path.relative(root, abs).replaceAll(path.sep, '/');
                cache.set(abs, {rel, raw: readFileSync(abs, 'utf8'), stripped: null});
            }
            out.push(cache.get(abs));
        }
    }
    return out;
}

function getStrippedCode(entry) {
    if (entry.stripped === null) {
        entry.stripped = stripComments(entry.raw, entry.rel.endsWith('.vue'));
    }
    return entry.stripped;
}

export function checkZeroCallerHelpers(root, cache = new Map()) {
    const sources = loadRawSources(root, ['src'], cache);

    const checks = [];
    for (const helper of REQUIRED_HELPERS) {
        const declRe = new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s+${helper.name}\\s*\\(`, 'gu');
        const callers = [];
        for (const entry of sources) {
            if (!entry.raw.includes(helper.name)) continue;
            const code = getStrippedCode(entry);
            if (!code.includes(helper.name)) continue;
            const withoutDecls = code.replace(declRe, 'export function __DECL__(');
            let count = 0;
            for (const _ of withoutDecls.matchAll(helper.callPattern)) count += 1;
            if (count > 0) callers.push({file: entry.rel, count});
        }
        const totalCalls = callers.reduce((sum, c) => sum + c.count, 0);
        checks.push(makeCheck(
            `helper:${helper.name}`,
            'zero-caller-helpers',
            totalCalls >= 1,
            totalCalls,
            '>= 1 production caller',
            {callers},
        ));
    }
    return checks;
}

export function checkNativeShimsAndHygiene(root, cache = new Map()) {
    const checks = [];
    const scanSources = loadRawSources(root, ['src', 'entrypoints'], cache);
    const getCode = (abs) => {
        if (!cache.has(abs)) {
            const rel = path.relative(root, abs).replaceAll(path.sep, '/');
            cache.set(abs, {rel, raw: readFileSync(abs, 'utf8'), stripped: null});
        }
        return getStrippedCode(cache.get(abs));
    };

    for (const pkg of FORBIDDEN_PACKAGES) {
        const hits = [];
        for (const entry of scanSources) {
            if (!entry.raw.includes(pkg)) continue;
            const found = collectImportsForPackage(getStrippedCode(entry), pkg);
            if (found.length > 0) {
                hits.push({file: entry.rel, count: found.length});
            }
        }
        const total = hits.reduce((sum, h) => sum + h.count, 0);
        checks.push(makeCheck(
            `no-import:${pkg}`,
            'native-shims',
            total === 0,
            total,
            '== 0 imports',
            {hits},
        ));
    }

    const geminiRel = 'src/providers/translation/gemini.ts';
    const geminiAbs = path.join(root, geminiRel);
    if (existsSync(geminiAbs)) {
        const code = getCode(geminiAbs);
        const count = (code.match(/\bJSON\.parse\s*\(/gu) || []).length;
        checks.push(makeCheck('hygiene:gemini-no-json-parse', 'hygiene', count === 0, count, '== 0 calls', {file: geminiRel}));
    } else {
        checks.push(makeCheck('hygiene:gemini-no-json-parse', 'hygiene', false, 'missing', 'file exists', {file: geminiRel}));
    }

    const selectRel = 'src/ui/components/UiSelectLite.vue';
    const selectAbs = path.join(root, selectRel);
    if (existsSync(selectAbs)) {
        const code = getCode(selectAbs);
        const rawHex = code.match(HEX_COLOR_RE) || [];
        checks.push(makeCheck(
            'hygiene:ui-select-lite-no-raw-hex',
            'hygiene',
            rawHex.length === 0,
            rawHex.length,
            '== 0 raw #hex colors',
            {file: selectRel, matches: rawHex.slice(0, 10)},
        ));
    } else {
        checks.push(makeCheck('hygiene:ui-select-lite-no-raw-hex', 'hygiene', false, 'missing', 'file exists', {file: selectRel}));
    }

    for (const rel of ELEMENT_PLUS_FREE_FILES) {
        const abs = path.join(root, rel);
        if (!existsSync(abs)) {
            checks.push(makeCheck(`no-element-plus:${rel}`, 'hygiene', false, 'missing', 'file exists', {file: rel}));
            continue;
        }
        const found = collectImportsForPackage(getCode(abs), 'element-plus');
        checks.push(makeCheck(
            `no-element-plus:${rel}`,
            'hygiene',
            found.length === 0,
            found.length,
            '== 0 element-plus imports',
            {file: rel, matches: found},
        ));
    }

    return checks;
}

function traceStaticJsClosure(outputDir, startRels) {
    const seen = new Set();
    const queue = [...startRels];
    let bytes = 0;
    while (queue.length > 0) {
        const rel = queue.shift().replaceAll('\\', '/').replace(/^\/+/u, '');
        if (seen.has(rel)) continue;
        const abs = path.join(outputDir, rel);
        if (!existsSync(abs) || !statSync(abs).isFile()) continue;
        seen.add(rel);
        const raw = readFileSync(abs, 'utf8');
        bytes += Buffer.byteLength(raw);
        const dir = path.posix.dirname(rel);
        for (const m of raw.matchAll(REL_JS_IMPORT_RE)) {
            const next = path.posix.normalize(path.posix.join(dir, m[1]));
            if (!seen.has(next)) queue.push(next);
        }
    }
    return {bytes, files: [...seen].sort()};
}

function extractHtmlJsEntries(outputDir, htmlRel) {
    const abs = path.join(outputDir, htmlRel);
    if (!existsSync(abs)) return null;
    const html = readFileSync(abs, 'utf8');
    const entries = new Set();
    for (const m of html.matchAll(/(?:src|href)=["']\/?([^"'?#]+\.js)["']/gu)) {
        entries.add(m[1].replace(/^\/+/u, ''));
    }
    return [...entries];
}

function directoryBytes(dir) {
    if (!existsSync(dir)) return 0;
    let total = 0;
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) total += directoryBytes(abs);
        else if (entry.isFile()) total += statSync(abs).size;
    }
    return total;
}

function findRuntimeChunk(chunksDir) {
    if (!existsSync(chunksDir)) return null;
    for (const name of readdirSync(chunksDir).sort()) {
        if (!/^runtime-.*\.js$/u.test(name)) continue;
        const text = readFileSync(path.join(chunksDir, name), 'utf8');
        if (text.includes('startContentApp')) return name;
    }
    return null;
}

function unquoteExportName(token) {
    const trimmed = token.trim();
    if (!trimmed) return '';
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

function parseNamedSpecifiers(listText, pickExported) {
    const names = [];
    for (const rawSpec of listText.split(',')) {
        const spec = rawSpec.trim();
        if (!spec) continue;
        const asMatch = spec.match(/^(.+?)\s+as\s+(.+)$/u);
        const picked = asMatch ? (pickExported ? asMatch[2] : asMatch[1]) : spec;
        const name = unquoteExportName(picked);
        if (name) names.push(name);
    }
    return names;
}

function collectModuleExports(source) {
    const exports = new Set();
    for (const m of source.matchAll(EXPORT_CLAUSE_RE)) {
        for (const name of parseNamedSpecifiers(m[1], true)) exports.add(name);
    }
    for (const m of source.matchAll(EXPORT_DECL_RE)) {
        exports.add(m[1]);
    }
    return exports;
}

function resolveBuiltImportRel(importerRel, specifier) {
    if (specifier.startsWith('/')) return path.posix.normalize(specifier.replace(/^\/+/u, ''));
    return path.posix.normalize(path.posix.join(path.posix.dirname(importerRel), specifier));
}

export function checkSharedChunkNamedImports(outputDir) {
    const jsFiles = walkMatchingFiles(outputDir, BUILT_JS_FILE_RE);
    const exportsByChunk = new Map();
    const missing = [];
    let checkedImports = 0;

    for (const abs of jsFiles) {
        const importerRel = path.relative(outputDir, abs).replaceAll(path.sep, '/');
        const raw = readFileSync(abs, 'utf8');
        if (!raw.includes('.esm.js')) continue;
        for (const m of raw.matchAll(SHARED_CHUNK_IMPORT_RE)) {
            const targetRel = resolveBuiltImportRel(importerRel, m[2]);
            if (!SHARED_CHUNK_REL_RE.test(targetRel)) continue;
            const importedNames = parseNamedSpecifiers(m[1], false);
            if (importedNames.length === 0) continue;
            if (!exportsByChunk.has(targetRel)) {
                const targetAbs = path.join(outputDir, targetRel);
                exportsByChunk.set(
                    targetRel,
                    existsSync(targetAbs) ? collectModuleExports(readFileSync(targetAbs, 'utf8')) : null,
                );
            }
            const targetExports = exportsByChunk.get(targetRel);
            for (const name of importedNames) {
                checkedImports += 1;
                if (targetExports === null) {
                    missing.push({importer: importerRel, target: targetRel, name, reason: 'missing-chunk'});
                } else if (!targetExports.has(name)) {
                    missing.push({importer: importerRel, target: targetRel, name, reason: 'missing-export'});
                }
            }
        }
    }

    return makeCheck(
        'bundle:shared-chunk-named-imports',
        'bundle',
        missing.length === 0,
        missing.length,
        '== 0 missing exports',
        {checkedChunks: exportsByChunk.size, checkedImports, missing},
    );
}

export function checkBuiltBundle(outputDir, limits = BUNDLE_LIMITS) {
    const checks = [];
    const telemetry = {};

    checks.push(checkSharedChunkNamedImports(outputDir));

    for (const forbiddenCss of ['content-scripts/content.css', 'content-scripts/neteaseMailFrame.css']) {
        const abs = path.join(outputDir, forbiddenCss);
        const size = existsSync(abs) ? statSync(abs).size : 0;
        checks.push(makeCheck(
            `bundle:absent:${forbiddenCss}`,
            'bundle',
            !existsSync(abs),
            size,
            'absent (0 B)',
            {path: forbiddenCss},
        ));
    }

    const contentEsmRel = 'content-scripts/chunks/content.esm.js';
    const contentEsmAbs = path.join(outputDir, contentEsmRel);
    if (existsSync(contentEsmAbs)) {
        const closure = traceStaticJsClosure(outputDir, [contentEsmRel]);
        telemetry.contentEsmClosureBytes = closure.bytes;
        telemetry.contentEsmClosureFiles = closure.files;
        checks.push(makeCheck(
            'bundle:content-esm-closure',
            'bundle',
            closure.bytes <= limits.contentEsmMaxBytes,
            closure.bytes,
            `<= ${limits.contentEsmMaxBytes} B`,
            {files: closure.files},
        ));
    } else {
        checks.push(makeCheck('bundle:content-esm-closure', 'bundle', false, 'missing', `<= ${limits.contentEsmMaxBytes} B`, {path: contentEsmRel}));
    }

    const popupEntries = extractHtmlJsEntries(outputDir, 'popup.html');
    if (!popupEntries) {
        checks.push(makeCheck('bundle:no-element-plus:popup.html', 'bundle', false, 'missing', 'no vendor-element-plus chunk', {htmlFile: 'popup.html'}));
    } else {
        const closure = traceStaticJsClosure(outputDir, popupEntries);
        // popup.html 动态加载 PopupApp-*.js，额外追踪其静态闭包防止间接引入 vendor-element-plus。
        let extraCheckedFiles = [];
        const chunksDir = path.join(outputDir, 'chunks');
        if (existsSync(chunksDir)) {
            const popupAppChunks = readdirSync(chunksDir)
                .filter(name => /^PopupApp-.*\.js$/u.test(name))
                .map(name => `chunks/${name}`);
            if (popupAppChunks.length > 0) {
                extraCheckedFiles = traceStaticJsClosure(outputDir, popupAppChunks).files;
            }
        }
        const allFiles = [...new Set([...closure.files, ...extraCheckedFiles])].sort();
        const elHits = allFiles.filter(f => /vendor-element-plus/iu.test(f));
        telemetry['popup.htmlStaticJsBytes'] = closure.bytes;
        checks.push(makeCheck(
            'bundle:no-element-plus:popup.html',
            'bundle',
            elHits.length === 0,
            elHits.length,
            '== 0 vendor-element-plus chunks',
            {hits: elHits, staticFileCount: closure.files.length},
        ));
    }
    const sidepanelEntries = extractHtmlJsEntries(outputDir, 'sidepanel.html');
    if (!sidepanelEntries) {
        checks.push(makeCheck('bundle:no-element-plus:sidepanel.html', 'bundle', false, 'missing', 'no vendor-element-plus chunk', {htmlFile: 'sidepanel.html'}));
    } else {
        const closure = traceStaticJsClosure(outputDir, sidepanelEntries);
        let extraCheckedFiles = [];
        const chunksDir = path.join(outputDir, 'chunks');
        if (existsSync(chunksDir)) {
            const sidepanelAppChunks = readdirSync(chunksDir)
                .filter(name => /^SidepanelApp-.*\.js$/u.test(name))
                .map(name => `chunks/${name}`);
            if (sidepanelAppChunks.length > 0) {
                extraCheckedFiles = traceStaticJsClosure(outputDir, sidepanelAppChunks).files;
            }
        }
        const allFiles = [...new Set([...closure.files, ...extraCheckedFiles])].sort();
        const elHits = allFiles.filter(f => /vendor-element-plus/iu.test(f));
        telemetry['sidepanel.htmlStaticJsBytes'] = closure.bytes;
        checks.push(makeCheck(
            'bundle:no-element-plus:sidepanel.html',
            'bundle',
            elHits.length === 0,
            elHits.length,
            '== 0 vendor-element-plus chunks',
            {hits: elHits, staticFileCount: closure.files.length},
        ));
    }

    const pageChunksDir = path.join(outputDir, 'chunks');
    const drawerNames = existsSync(pageChunksDir)
        ? readdirSync(pageChunksDir).filter(name => /^PopupDrawer-.*\.js$/u.test(name)).sort()
        : [];
    if (drawerNames.length === 0) {
        checks.push(makeCheck('bundle:popup-drawer-size', 'bundle', false, 'missing', `<= ${limits.popupDrawerMaxBytes} B`));
    } else {
        const drawerSizes = drawerNames.map(name => ({
            file: `chunks/${name}`,
            bytes: statSync(path.join(pageChunksDir, name)).size,
        }));
        const maxDrawerBytes = Math.max(...drawerSizes.map(d => d.bytes));
        telemetry.popupDrawerBytes = maxDrawerBytes;
        checks.push(makeCheck(
            'bundle:popup-drawer-size',
            'bundle',
            maxDrawerBytes <= limits.popupDrawerMaxBytes,
            maxDrawerBytes,
            `<= ${limits.popupDrawerMaxBytes} B`,
            {chunks: drawerSizes},
        ));
    }

    const contentChunksDir = path.join(outputDir, 'content-scripts/chunks');
    const contentChunkNames = existsSync(contentChunksDir) ? readdirSync(contentChunksDir) : [];
    const runtimeName = findRuntimeChunk(contentChunksDir);
    const runtimeClosure = runtimeName
        ? traceStaticJsClosure(outputDir, [`content-scripts/chunks/${runtimeName}`])
        : {bytes: 0, files: []};
    const runtimeStaticSet = new Set(runtimeClosure.files);
    telemetry.startContentAppClosureBytes = runtimeClosure.bytes;
    telemetry.startContentAppChunkCount = runtimeClosure.files.length;

    for (const target of LAZY_CONTENT_CHUNKS) {
        const matched = contentChunkNames.filter(name => target.pattern.test(name)).sort();
        const eagerlyLoaded = matched.filter(name => runtimeStaticSet.has(`content-scripts/chunks/${name}`));
        const ok = matched.length >= 1 && eagerlyLoaded.length === 0;
        checks.push(makeCheck(
            `bundle:lazy-chunk:${target.label}`,
            'bundle',
            ok,
            {emittedChunks: matched.length, eagerlyImportedByRuntime: eagerlyLoaded.length},
            'emitted >= 1 and 0 static runtime imports',
            {matched, eagerlyLoaded},
        ));
    }

    // 采集全量包体积遥测（用于前后 scorecard 对比，不作为阻断阈值）。
    telemetry.totalBytes = directoryBytes(outputDir);
    const aiDir = path.join(outputDir, 'fluent-read-ai');
    if (existsSync(aiDir)) {
        for (const name of readdirSync(aiDir).sort()) {
            if (name.endsWith('.wasm')) {
                telemetry[`wasm:${name}`] = statSync(path.join(aiDir, name)).size;
            }
        }
    }
    const bgAbs = path.join(outputDir, 'background.js');
    if (existsSync(bgAbs)) telemetry.backgroundJsBytes = statSync(bgAbs).size;
    const optionsEntries = extractHtmlJsEntries(outputDir, 'options.html');
    if (optionsEntries) telemetry['options.htmlStaticJsBytes'] = traceStaticJsClosure(outputDir, optionsEntries).bytes;

    return {checks, telemetry};
}

export function runRatchet(options = {}) {
    const root = path.resolve(options.root ?? DEFAULT_ROOT);
    const explicitOutputDir = Boolean(options.explicitOutputDir);
    const outputDir = options.outputDir
        ? path.resolve(root, options.outputDir)
        : path.join(root, '.output/chrome-mv3');

    const sourceCache = new Map();
    const helperChecks = checkZeroCallerHelpers(root, sourceCache);
    const hygieneChecks = checkNativeShimsAndHygiene(root, sourceCache);
    let bundleChecks = [];
    let telemetry = {};
    let bundleStatus = 'skipped';

    if (existsSync(outputDir)) {
        const res = checkBuiltBundle(outputDir, options.limits ?? BUNDLE_LIMITS);
        bundleChecks = res.checks;
        telemetry = res.telemetry;
        bundleStatus = 'checked';
    } else if (explicitOutputDir) {
        bundleStatus = 'missing';
        bundleChecks = [makeCheck('bundle:output-dir', 'bundle', false, 'missing', 'directory exists', {outputDir})];
    }

    const checks = [...helperChecks, ...hygieneChecks, ...bundleChecks];
    const failed = checks.filter(c => !c.passed);

    return {
        status: failed.length === 0 ? 'passed' : 'failed',
        root,
        outputDir,
        bundleStatus,
        summary: {
            totalChecks: checks.length,
            passed: checks.length - failed.length,
            failed: failed.length,
        },
        telemetry,
        checks,
    };
}

function formatReport(report) {
    const lines = [
        `[perf:system] ${report.status.toUpperCase()} (${report.summary.passed}/${report.summary.totalChecks} checks passed, bundle=${report.bundleStatus})`,
    ];
    for (const check of report.checks) {
        const mark = check.passed ? '✓' : '✗';
        const val = typeof check.value === 'object' ? JSON.stringify(check.value) : String(check.value);
        lines.push(`  ${mark} ${check.id.padEnd(46)} value=${val}  limit=${check.limit}`);
    }
    const teleEntries = Object.entries(report.telemetry).filter(([, v]) => typeof v === 'number');
    if (teleEntries.length > 0) {
        lines.push('  telemetry:');
        for (const [k, v] of teleEntries) {
            lines.push(`    ${k}: ${v} B (${(v / 1000).toFixed(2)} kB)`);
        }
    }
    return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
    const options = parseArgs(argv);
    if (options.help) {
        console.log('用法: node scripts/testing/perf-system-ratchet.mjs [--json] [--output-dir=<dir>] [--root=<dir>]');
        return 0;
    }
    const report = runRatchet(options);
    console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
    return report.status === 'passed' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        process.exitCode = main();
    } catch (error) {
        console.error(`[perf:system] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
}
