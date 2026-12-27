#!/usr/bin/env node

/**
 * @file scripts/testing/perf-system-ratchet.mjs
 * 文件职责：全系统性能回归棘轮（ratchet），在源码与构建产物上执行确定性只读校验并输出结构化 scorecard。
 * 主要内容：
 * - 零调用助手棘轮：校验 11 个关键助手（localCooperativePacerOptions、createWhisperAutoLanguageLock、
 *   installLocalMediaBinaryChannel、preparePreprocessedOcrInputAsync、runStrip、compileSharedWasmModule、
 *   localHighThroughputWasmThreads、createNeuralLamaPort、encodeVisionUploadJpeg、selectRecognitionModel、
 *   synthesizeCompositeCanvas）在 src/ 中均至少存在 1 个生产调用点；
 * - 原生 shim 与卫生棘轮：校验 src/ 与 entrypoints/ 中 @ctrl/tinycolor、x-fetch、crypto-js 均为 0 导入；
 *   src/providers/translation/gemini.ts 中 0 JSON.parse(；src/ui/components/UiSelectLite.vue 中 0 原始 #hex 颜色；
 *   PopupDrawer.ts、PopupLanguageSelect.vue、sidepanel/index.ts、TranslationCenter.vue、GlossaryLibrarySelect.vue 以及
 *   src/app/document-translation 与 src/features/document-translation/ui 全目录均 0 element-plus 导入；
 * - 图片翻译专项棘轮：校验 src/features/image-translation/services 与已退役的 inpainting.ts / backgroundRepairPipeline.ts 均已移除、
 *   handlers.ts 无 renderSkipped: true 死胡同、offscreenAdapter.ts 在 createImageMirrorStateSync 的 EDGE_AI_SYNC_MIRROR_STATE 前
 *   存在摘要/纪元去重守卫且使用 getDocumentEpoch、handlers.ts 的 IMAGE_CANCEL_MESSAGE_TYPE 通过 cancelOperation 转发且
 *   offscreenAdapter.ts::cancelOperation 通过 sendIfPresent 发送 OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE、
 *   modelRouter.ts 识别输出预算 <= 64 MiB 且 computeSafeRecBatchSize 至少存在 1 个生产调用点、
 *   src/features/image-translation/ 对 area-translation 零值/类型反向导入；
 * - 视频字幕专项棘轮：校验 PR-1（Bilibili 分 P 隔离与 youtubeTrackHelpers 拆分）、
 *   PR-2（批译块大小/流式回退与直播有界防抖）、PR-3（2048 分片批量缓存预查）、
 *   PR-4（12000 条有界时间轴与作用域化 DOM 观察器）、
 *   PR-5（SenseVoice->small 就绪守卫、60ms 词级时间戳到 locateVideoKaraokeWordPosition 的单调对齐，以及 content 零 offscreen 反向导入）、
 *   PR-6（runtime.ts 懒加载 platformRuntimeLoader/bilibiliAiLauncher 与 videoAiCaptureFactory，platformRuntime.ts 拆分控制菜单/浮层/媒体发现子模块）；
 * - 构建产物棘轮（当 --output-dir 或默认 .output/chrome-mv3 存在时执行）：
 *   content-scripts/content.css 与 neteaseMailFrame.css 不存在（0 B）；content-scripts 下零 onnxruntime-web 引用；
 *   content.esm.js 静态 JS 闭包 <= 15,000 B；popup.html（含动态 PopupApp）、sidepanel.html（含动态 SidepanelApp）与
 *   document.html（含动态 DocumentLanding/DocumentWorkspace/DocumentSegmentEditor/DocumentConfigPopover）闭包无 vendor-element-plus；
 *   document.html 静态 JS 闭包 <= 520,000 B 且无重型冷启动泄漏；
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
    {name: 'createNeuralLamaPort', callPattern: /\bcreateNeuralLamaPort\s*\(/gu},
    {name: 'encodeVisionUploadJpeg', callPattern: /\bencodeVisionUploadJpeg\s*\(/gu},
    {name: 'selectRecognitionModel', callPattern: /\bselectRecognitionModel\s*\(/gu},
    {name: 'synthesizeCompositeCanvas', callPattern: /\bsynthesizeCompositeCanvas\s*\(/gu},
]);

export const RETIRED_IMAGE_FILES = Object.freeze([
    'src/features/image-translation/inpainting/inpainting.ts',
    'src/features/image-translation/inpainting/backgroundRepairPipeline.ts',
]);

export const FORBIDDEN_PACKAGES = Object.freeze(['@ctrl/tinycolor', 'x-fetch', 'crypto-js']);
export const ELEMENT_PLUS_FREE_FILES = Object.freeze([
    'src/app/popup/PopupDrawer.ts',
    'src/app/popup/PopupLanguageSelect.vue',
    'src/app/sidepanel/index.ts',
    'src/features/translation-center/ui/TranslationCenter.vue',
    'src/ui/components/GlossaryLibrarySelect.vue',
]);
export const ELEMENT_PLUS_FREE_DIRS = Object.freeze([
    'src/app/document-translation',
    'src/features/document-translation/ui',
]);
export const DOCUMENT_ASYNC_CHUNK_PATTERNS = Object.freeze([
    /^DocumentLanding-.*\.js$/u,
    /^DocumentWorkspace-.*\.js$/u,
    /^DocumentSegmentEditor-.*\.js$/u,
    /^DocumentConfigPopover-.*\.js$/u,
]);
export const DOCUMENT_COLD_START_FORBIDDEN_PATTERNS = Object.freeze([
    {label: 'vendor-jszip', pattern: /vendor-jszip/iu},
    {label: 'vendor-saxes', pattern: /vendor-saxes/iu},
    {label: 'pdfPageClassifier', pattern: /pdfPageClassifier/iu},
    {label: 'pdfParse', pattern: /pdfParse/iu},
    {label: 'DocumentWorkspace', pattern: /DocumentWorkspace/iu},
    {label: 'workspaceApi', pattern: /workspaceApi/iu},
]);
export const LAZY_CONTENT_CHUNKS = Object.freeze([
    {label: 'FloatingBall', pattern: /^FloatingBall-.*\.js$/u},
    {label: 'WritingPanel', pattern: /^WritingPanel-.*\.js$/u},
    {label: 'editors', pattern: /^editors-.*\.js$/u},
]);

export const BUNDLE_LIMITS = Object.freeze({
    contentEsmMaxBytes: 15_000,
    popupDrawerMaxBytes: 4_000,
    documentHtmlMaxBytes: 520_000,
});

export const MAX_REC_OUTPUT_BYTES = 64 * 1024 * 1024;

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

    for (const dirRel of ELEMENT_PLUS_FREE_DIRS) {
        const dirSources = loadRawSources(root, [dirRel], cache);
        if (dirSources.length === 0) {
            checks.push(makeCheck(`no-element-plus-dir:${dirRel}`, 'hygiene', false, 'missing', 'directory has source files', {dir: dirRel}));
            continue;
        }
        const hits = [];
        for (const entry of dirSources) {
            if (!entry.raw.includes('element-plus')) continue;
            const found = collectImportsForPackage(getStrippedCode(entry), 'element-plus');
            if (found.length > 0) {
                hits.push({file: entry.rel, count: found.length, matches: found});
            }
        }
        const total = hits.reduce((sum, h) => sum + h.count, 0);
        checks.push(makeCheck(
            `no-element-plus-dir:${dirRel}`,
            'hygiene',
            total === 0,
            total,
            '== 0 element-plus imports',
            {dir: dirRel, checkedFiles: dirSources.length, hits},
        ));
    }

    return checks;
}

function parseByteBudgetExpression(expr) {
    const cleaned = expr.replace(/[\s_]+/gu, '');
    if (!cleaned) return Number.NaN;
    const parts = cleaned.split('*');
    let total = 1;
    for (const part of parts) {
        if (!/^\d+$/u.test(part)) return Number.NaN;
        const factor = Number(part);
        if (!Number.isSafeInteger(factor) || factor <= 0) return Number.NaN;
        total *= factor;
    }
    return Number.isSafeInteger(total) ? total : Number.NaN;
}

function collectAnyImportsMatching(code, fragment) {
    if (!code.includes(fragment)) return [];
    const escaped = fragment.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const re = new RegExp(
        `(?:\\b(?:import|export)\\s+(?:type\\s+)?(?:\\{[^}]{0,600}\\}\\s+from\\s+|[^;\\n]{0,600}?\\s+from\\s+)?|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*)["'][^"']*${escaped}[^"']*["']`,
        'gu',
    );
    const matches = [];
    for (const m of code.matchAll(re)) matches.push(m[0].trim().slice(0, 120));
    return matches;
}

function countAllFiles(dir) {
    if (!existsSync(dir)) return 0;
    let total = 0;
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) total += countAllFiles(abs);
        else if (entry.isFile()) total += 1;
    }
    return total;
}

function extractBraceBlock(code, openBraceIdx) {
    if (openBraceIdx < 0 || code[openBraceIdx] !== '{') return '';
    let depth = 0;
    for (let i = openBraceIdx; i < code.length; i += 1) {
        const ch = code[i];
        if (ch === '"' || ch === "'") {
            const quote = ch;
            i += 1;
            while (i < code.length) {
                if (code[i] === '\\') i += 2;
                else if (code[i] === quote) break;
                else i += 1;
            }
            continue;
        }
        if (ch === '`') {
            i += 1;
            while (i < code.length) {
                if (code[i] === '\\') {
                    i += 2;
                } else if (code[i] === '$' && code[i + 1] === '{') {
                    const inner = extractBraceBlock(code, i + 1);
                    if (!inner) return '';
                    i += 1 + inner.length;
                } else if (code[i] === '`') {
                    break;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
            depth -= 1;
            if (depth === 0) return code.slice(openBraceIdx, i + 1);
        }
    }
    return '';
}

export function checkImageTranslationRatchets(root, cache = new Map()) {
    const checks = [];
    const getCode = (abs) => {
        if (!cache.has(abs)) {
            const rel = path.relative(root, abs).replaceAll(path.sep, '/');
            cache.set(abs, {rel, raw: readFileSync(abs, 'utf8'), stripped: null});
        }
        return getStrippedCode(cache.get(abs));
    };

    const servicesRel = 'src/features/image-translation/services';
    const servicesAbs = path.join(root, servicesRel);
    const servicesExists = existsSync(servicesAbs);
    const servicesFileCount = servicesExists && statSync(servicesAbs).isDirectory()
        ? countAllFiles(servicesAbs)
        : (servicesExists ? 1 : 0);
    checks.push(makeCheck(
        'image:services-dir-absent',
        'image-translation',
        !servicesExists,
        servicesExists ? `${servicesFileCount} files (dir exists)` : 0,
        'absent (0 files)',
        {path: servicesRel, exists: servicesExists, fileCount: servicesFileCount},
    ));

    for (const rel of RETIRED_IMAGE_FILES) {
        const abs = path.join(root, rel);
        const exists = existsSync(abs);
        checks.push(makeCheck(
            `image:retired-file-absent:${rel}`,
            'image-translation',
            !exists,
            exists ? 'exists' : 0,
            'absent',
            {path: rel},
        ));
    }

    const handlersRel = 'src/features/image-translation/background/handlers.ts';
    const handlersAbs = path.join(root, handlersRel);
    const handlersExists = existsSync(handlersAbs);
    const handlersCode = handlersExists ? getCode(handlersAbs) : null;
    if (handlersCode !== null) {
        const hits = (handlersCode.match(/\brenderSkipped\s*:\s*true\b/gu) || []).length;
        checks.push(makeCheck(
            'image:no-render-skipped-dead-end',
            'image-translation',
            hits === 0,
            hits,
            '== 0 literal renderSkipped: true',
            {file: handlersRel},
        ));
    } else {
        checks.push(makeCheck('image:no-render-skipped-dead-end', 'image-translation', false, 'missing', 'file exists', {file: handlersRel}));
    }

    const adapterRel = 'src/features/image-translation/background/offscreenAdapter.ts';
    const adapterAbs = path.join(root, adapterRel);
    const adapterExists = existsSync(adapterAbs);
    const adapterCode = adapterExists ? getCode(adapterAbs) : null;
    if (adapterCode !== null) {
        const syncIdx = adapterCode.indexOf('EDGE_AI_SYNC_MIRROR_STATE');
        const before = syncIdx >= 0 ? adapterCode.slice(0, syncIdx) : '';
        const hasGuard = syncIdx >= 0
            && /\bif\s*\([^)]*\b(?:lastSyncedDigest|lastSyncedEpoch|mirrorSyncEpoch)\b[^)]*\)\s*return\b/u.test(before);
        checks.push(makeCheck(
            'image:mirror-sync-guard',
            'image-translation',
            hasGuard,
            hasGuard ? 'guarded' : (syncIdx < 0 ? 'sync-message-missing' : 'guard-missing'),
            'digest/epoch guard before EDGE_AI_SYNC_MIRROR_STATE',
            {file: adapterRel},
        ));

        const syncFnIdx = adapterCode.indexOf('createImageMirrorStateSync');
        const nextExportIdx = syncFnIdx >= 0 ? adapterCode.indexOf('\nexport ', syncFnIdx + 1) : -1;
        const mirrorSlice = syncFnIdx >= 0
            ? adapterCode.slice(syncFnIdx, nextExportIdx >= 0 ? nextExportIdx : adapterCode.length)
            : '';
        const localSyncIdx = mirrorSlice.indexOf('EDGE_AI_SYNC_MIRROR_STATE');
        const hasEpoch = localSyncIdx >= 0
            && /\bgetDocumentEpoch\s*(?:\?\.)?\s*\(/u.test(mirrorSlice.slice(0, localSyncIdx));
        checks.push(makeCheck(
            'image:mirror-sync-epoch',
            'image-translation',
            hasEpoch,
            hasEpoch ? 'epoch-keyed' : (syncFnIdx < 0 ? 'mirror-sync-fn-missing' : (localSyncIdx < 0 ? 'sync-message-missing' : 'epoch-missing')),
            'getDocumentEpoch used in createImageMirrorStateSync before EDGE_AI_SYNC_MIRROR_STATE',
            {file: adapterRel},
        ));
    } else {
        checks.push(makeCheck('image:mirror-sync-guard', 'image-translation', false, 'missing', 'file exists', {file: adapterRel}));
        checks.push(makeCheck('image:mirror-sync-epoch', 'image-translation', false, 'missing', 'file exists', {file: adapterRel}));
    }

    let handlersHasCancelOperation = false;
    if (handlersCode !== null) {
        const cancelTypeIdx = handlersCode.search(/\btype\s*:\s*IMAGE_CANCEL_MESSAGE_TYPE\b/u);
        const handlerOpenIdx = cancelTypeIdx >= 0 ? handlersCode.lastIndexOf('{', cancelTypeIdx) : -1;
        const handlerBlock = extractBraceBlock(handlersCode, handlerOpenIdx);
        handlersHasCancelOperation = /\bdependencies\.cancelOperation\s*\(/u.test(handlerBlock);
    }
    let adapterHasOffscreenCancel = false;
    if (adapterCode !== null) {
        const cancelOpMatch = adapterCode.match(/\basync\s+cancelOperation\s*\([^)]*\)/u);
        const cancelOpOpenIdx = cancelOpMatch
            ? adapterCode.indexOf('{', cancelOpMatch.index + cancelOpMatch[0].length)
            : -1;
        const cancelOpBlock = extractBraceBlock(adapterCode, cancelOpOpenIdx);
        adapterHasOffscreenCancel = /\bOFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE\b/u.test(cancelOpBlock)
            && /\bsendIfPresent\b/u.test(cancelOpBlock);
    }
    const cancelForwardingOk = handlersHasCancelOperation && adapterHasOffscreenCancel;
    let cancelForwardingStatus = 'ok';
    if (handlersCode === null && adapterCode === null) cancelForwardingStatus = 'missing-both';
    else if (handlersCode === null) cancelForwardingStatus = 'missing-handlers';
    else if (adapterCode === null) cancelForwardingStatus = 'missing-adapter';
    else if (!handlersHasCancelOperation && !adapterHasOffscreenCancel) cancelForwardingStatus = 'missing-both-links';
    else if (!handlersHasCancelOperation) cancelForwardingStatus = 'missing-handler-cancel';
    else if (!adapterHasOffscreenCancel) cancelForwardingStatus = 'missing-adapter-cancel';
    checks.push(makeCheck(
        'image:cancel-operation-forwarding',
        'image-translation',
        cancelForwardingOk,
        cancelForwardingStatus,
        'handlers.ts forwards via cancelOperation to OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE',
        {
            handlersFile: handlersRel,
            adapterFile: adapterRel,
            handlersHasCancelOperation,
            adapterHasOffscreenCancel,
        },
    ));

    const routerRel = 'src/features/image-translation/ocr/modelRouter.ts';
    const routerAbs = path.join(root, routerRel);
    if (existsSync(routerAbs)) {
        const code = getCode(routerAbs);
        const match = code.match(/\bexport\s+const\s+DEFAULT_REC_MAX_OUTPUT_BYTES\s*=\s*([^;\n]+);/u);
        const bytes = match ? parseByteBudgetExpression(match[1]) : Number.NaN;
        const ok = Number.isFinite(bytes) && bytes > 0 && bytes <= MAX_REC_OUTPUT_BYTES;
        checks.push(makeCheck(
            'image:rec-batch-budget',
            'image-translation',
            ok,
            Number.isFinite(bytes) ? bytes : (match ? match[1].trim() : 'missing'),
            `<= ${MAX_REC_OUTPUT_BYTES} B`,
            {file: routerRel},
        ));
    } else {
        checks.push(makeCheck('image:rec-batch-budget', 'image-translation', false, 'missing', 'file exists', {file: routerRel}));
    }

    const imageSources = loadRawSources(root, ['src/features/image-translation'], cache);
    const declRe = /\bexport\s+(?:async\s+)?function\s+computeSafeRecBatchSize\s*\(/gu;
    const callers = [];
    const reverseHits = [];
    for (const entry of imageSources) {
        if (entry.raw.includes('computeSafeRecBatchSize')) {
            const code = getStrippedCode(entry);
            if (code.includes('computeSafeRecBatchSize')) {
                const withoutDecls = code.replace(declRe, 'export function __DECL__(');
                const count = (withoutDecls.match(/\bcomputeSafeRecBatchSize\s*\(/gu) || []).length;
                if (count > 0) callers.push({file: entry.rel, count});
            }
        }
        if (entry.raw.includes('area-translation')) {
            const found = collectAnyImportsMatching(getStrippedCode(entry), 'area-translation');
            if (found.length > 0) reverseHits.push({file: entry.rel, count: found.length, matches: found.slice(0, 5)});
        }
    }
    const totalCallers = callers.reduce((sum, c) => sum + c.count, 0);
    checks.push(makeCheck(
        'image:compute-safe-rec-batch-caller',
        'image-translation',
        totalCallers >= 1,
        totalCallers,
        '>= 1 production caller',
        {callers},
    ));
    const totalReverse = reverseHits.reduce((sum, h) => sum + h.count, 0);
    checks.push(makeCheck(
        'image:no-reverse-area-translation-import',
        'image-translation',
        totalReverse === 0,
        totalReverse,
        '== 0 value/type imports',
        {hits: reverseHits},
    ));

    const renderPlanRel = 'src/features/image-translation/rendering/renderPlan.ts';
    const renderPlanAbs = path.join(root, renderPlanRel);
    if (existsSync(renderPlanAbs)) {
        const rpCode = getCode(renderPlanAbs);
        const concurrencyMatch = rpCode.match(/\bconst\s+PATCH_ENCODE_CONCURRENCY\s*=\s*(\d+)\s*;/u);
        const concurrency = concurrencyMatch ? Number(concurrencyMatch[1]) : Number.NaN;
        const hasParallelHelper = Number.isInteger(concurrency) && concurrency >= 2 && concurrency <= 8
            && /\bencodeTexturePatches\s*\(/u.test(rpCode)
            && /\bencodeDirtyRectPatchPng\s*\(/u.test(rpCode)
            && /\bPromise\.all\s*\(\s*workers\s*\)/u.test(rpCode);
        checks.push(makeCheck(
            'image:parallel-patch-encoding',
            'image-translation',
            hasParallelHelper,
            hasParallelHelper ? concurrency : 'missing-or-serial',
            'bounded PATCH_ENCODE_CONCURRENCY (2..8) with encodeTexturePatches + Promise.all(workers)',
            {file: renderPlanRel},
        ));
    } else {
        checks.push(makeCheck('image:parallel-patch-encoding', 'image-translation', false, 'missing', 'file exists', {file: renderPlanRel}));
    }

    const mangaOcrRel = 'src/features/image-translation/ocr/mangaOcr.ts';
    const mangaDetectionRel = 'src/features/image-translation/ocr/mangaOcrDetection.ts';
    const mangaOcrAbs = path.join(root, mangaOcrRel);
    const mangaDetectionAbs = path.join(root, mangaDetectionRel);
    const hasDetectionSplit = existsSync(mangaDetectionAbs)
        && existsSync(mangaOcrAbs)
        && /from\s+["']\.\/mangaOcrDetection["']/u.test(getCode(mangaOcrAbs));
    checks.push(makeCheck(
        'image:manga-ocr-detection-split',
        'image-translation',
        hasDetectionSplit,
        hasDetectionSplit ? 'split' : (!existsSync(mangaDetectionAbs) ? 'detection-module-missing' : 'import-missing'),
        'mangaOcrDetection.ts exists and mangaOcr.ts imports ./mangaOcrDetection',
        {file: mangaOcrRel, splitFile: mangaDetectionRel},
    ));

    return checks;
}

export const VIDEO_RATCHET_LIMITS = Object.freeze({
    llmBatchMin: 12,
    llmBatchMax: 32,
    mtBatchMin: 12,
    mtBatchMax: 40,
    liveSettleMaxMs: 400,
    liveWaitMaxMs: 1_000,
    hydrationChunkMax: 4_096,
    maxCueCountCap: 20_000,
});

export function checkVideoSubtitleRatchets(root, cache = new Map()) {
    const checks = [];
    const getCode = (abs) => {
        if (!cache.has(abs)) {
            const rel = path.relative(root, abs).replaceAll(path.sep, '/');
            cache.set(abs, {rel, raw: readFileSync(abs, 'utf8'), stripped: null});
        }
        return getStrippedCode(cache.get(abs));
    };

    const readRel = (rel) => {
        const abs = path.join(root, rel);
        return existsSync(abs) ? getCode(abs) : null;
    };

    const parseNumericConst = (code, name) => {
        const match = code.match(new RegExp(`\\bexport\\s+const\\s+${name}\\s*=\\s*([\\d_]+)\\s*;`, 'u'));
        return match ? Number(match[1].replaceAll('_', '')) : Number.NaN;
    };

    // PR-1: Bilibili multi-P part isolation & YouTube track helper split
    const biliAiRel = 'src/features/video-subtitle/content/bilibiliAiSource.ts';
    const biliAiCode = readRel(biliAiRel);
    const biliIsolated = biliAiCode !== null
        && /\bsync\s*\(\s*key\s*:\s*string\s*,\s*part\s*=\s*key\s*\)/u.test(biliAiCode)
        && /\bgetCid\s*\(\s*this\.part\b/u.test(biliAiCode)
        && /bilibili:\$\{this\.part\}:\$\{cid\}/u.test(biliAiCode);
    checks.push(makeCheck(
        'video:bilibili-part-isolation',
        'video-subtitle',
        biliIsolated,
        biliIsolated ? 'isolated' : (biliAiCode === null ? 'missing' : 'unisolated'),
        'sync(key, part = key) isolates this.part for getCid and mediaId',
        {file: biliAiRel},
    ));

    const ytHelpersRel = 'src/features/video-subtitle/content/youtubeTrackHelpers.ts';
    const ytRuntimeRel = 'src/features/video-subtitle/content/runtime.ts';
    const ytHumanRel = 'src/features/video-subtitle/content/youtubeHumanCaptions.ts';
    const ytHelpersExists = existsSync(path.join(root, ytHelpersRel));
    const ytRuntimeCode = readRel(ytRuntimeRel);
    const ytHumanCode = readRel(ytHumanRel);
    const ytSplitOk = ytHelpersExists
        && ytRuntimeCode !== null && /from\s+["']\.\/youtubeTrackHelpers["']/u.test(ytRuntimeCode)
        && ytHumanCode !== null && /from\s+["']\.\/youtubeTrackHelpers["']/u.test(ytHumanCode);
    checks.push(makeCheck(
        'video:youtube-track-helpers-split',
        'video-subtitle',
        ytSplitOk,
        ytSplitOk ? 'split' : (!ytHelpersExists ? 'helper-missing' : 'import-missing'),
        'youtubeTrackHelpers.ts exists and is imported by runtime.ts and youtubeHumanCaptions.ts',
        {file: ytHelpersRel},
    ));

    // PR-2: block batching & bounded YouTube live debounce
    const batchRel = 'src/features/video-subtitle/content/videoBatchTranslate.ts';
    const batchCode = readRel(batchRel);
    if (batchCode !== null) {
        const llmSize = parseNumericConst(batchCode, 'VIDEO_LLM_BATCH_SIZE');
        const mtSize = parseNumericConst(batchCode, 'VIDEO_MT_BATCH_SIZE');
        const hasStream = /\btranslateTextBatchStreaming\b/u.test(batchCode)
            && /\btranslateVideoTextBatch\s*\(/u.test(batchCode);
        const ok = Number.isInteger(llmSize) && llmSize >= VIDEO_RATCHET_LIMITS.llmBatchMin && llmSize <= VIDEO_RATCHET_LIMITS.llmBatchMax
            && Number.isInteger(mtSize) && mtSize >= VIDEO_RATCHET_LIMITS.mtBatchMin && mtSize <= VIDEO_RATCHET_LIMITS.mtBatchMax
            && hasStream;
        checks.push(makeCheck(
            'video:batch-translate-block-sizes',
            'video-subtitle',
            ok,
            {llmSize: Number.isFinite(llmSize) ? llmSize : 'missing', mtSize: Number.isFinite(mtSize) ? mtSize : 'missing', hasStream},
            `LLM ${VIDEO_RATCHET_LIMITS.llmBatchMin}..${VIDEO_RATCHET_LIMITS.llmBatchMax}, MT ${VIDEO_RATCHET_LIMITS.mtBatchMin}..${VIDEO_RATCHET_LIMITS.mtBatchMax}, streaming fallback`,
            {file: batchRel},
        ));
    } else {
        checks.push(makeCheck('video:batch-translate-block-sizes', 'video-subtitle', false, 'missing', 'file exists', {file: batchRel}));
    }

    const liveRel = 'src/features/video-subtitle/content/liveCaptionDebounce.ts';
    const liveCode = readRel(liveRel);
    if (liveCode !== null) {
        const settleMs = parseNumericConst(liveCode, 'LIVE_CAPTION_SETTLE_MS');
        const maxWaitMs = parseNumericConst(liveCode, 'LIVE_CAPTION_MAX_WAIT_MS');
        const ok = Number.isFinite(settleMs) && settleMs > 0 && settleMs <= VIDEO_RATCHET_LIMITS.liveSettleMaxMs
            && Number.isFinite(maxWaitMs) && maxWaitMs >= settleMs && maxWaitMs <= VIDEO_RATCHET_LIMITS.liveWaitMaxMs
            && /\bresolveCaptionStabilityDelay\s*\(/u.test(liveCode);
        checks.push(makeCheck(
            'video:live-caption-bounded-debounce',
            'video-subtitle',
            ok,
            {settleMs: Number.isFinite(settleMs) ? settleMs : 'missing', maxWaitMs: Number.isFinite(maxWaitMs) ? maxWaitMs : 'missing'},
            `settle <= ${VIDEO_RATCHET_LIMITS.liveSettleMaxMs}ms, maxWait <= ${VIDEO_RATCHET_LIMITS.liveWaitMaxMs}ms`,
            {file: liveRel},
        ));
    } else {
        checks.push(makeCheck('video:live-caption-bounded-debounce', 'video-subtitle', false, 'missing', 'file exists', {file: liveRel}));
    }

    // PR-3: bulk track cache hydration
    const hydrationRel = 'src/features/video-subtitle/content/trackCacheHydration.ts';
    const hydrationCode = readRel(hydrationRel);
    const hydrationWired = hydrationCode !== null
        && ytRuntimeCode !== null
        && /from\s+["']\.\/trackCacheHydration["']/u.test(ytRuntimeCode);
    if (hydrationCode !== null) {
        const chunkSize = parseNumericConst(hydrationCode, 'VIDEO_TRACK_HYDRATION_CHUNK_SIZE');
        const hasBulkLookup = /\bbulkLookupVideoTranslationCache\b/u.test(hydrationCode);
        const ok = Number.isInteger(chunkSize) && chunkSize > 0 && chunkSize <= VIDEO_RATCHET_LIMITS.hydrationChunkMax
            && hasBulkLookup
            && hydrationWired;
        checks.push(makeCheck(
            'video:track-cache-bulk-hydration',
            'video-subtitle',
            ok,
            {chunkSize: Number.isFinite(chunkSize) ? chunkSize : 'missing', hasBulkLookup, wiredInRuntime: hydrationWired},
            `chunkSize 1..${VIDEO_RATCHET_LIMITS.hydrationChunkMax} with bulkLookupVideoTranslationCache wired in runtime.ts`,
            {file: hydrationRel},
        ));
    } else {
        checks.push(makeCheck('video:track-cache-bulk-hydration', 'video-subtitle', false, 'missing', 'file exists', {file: hydrationRel}));
    }

    // PR-4: bounded cue timeline & scoped DOM observer
    const cueRel = 'src/features/video-subtitle/content/video-ai/cueTimeline.ts';
    const cueCode = readRel(cueRel);
    if (cueCode !== null) {
        const maxCueCount = parseNumericConst(cueCode, 'VIDEO_AI_MAX_CUE_COUNT');
        const boundedSlice = /\.slice\(\s*-VIDEO_AI_MAX_CUE_COUNT\s*\)/u.test(cueCode);
        const ok = Number.isInteger(maxCueCount) && maxCueCount > 0 && maxCueCount <= VIDEO_RATCHET_LIMITS.maxCueCountCap && boundedSlice;
        checks.push(makeCheck(
            'video:cue-timeline-bounded-cap',
            'video-subtitle',
            ok,
            {maxCueCount: Number.isFinite(maxCueCount) ? maxCueCount : 'missing', boundedSlice},
            `VIDEO_AI_MAX_CUE_COUNT 1..${VIDEO_RATCHET_LIMITS.maxCueCountCap} with .slice(-VIDEO_AI_MAX_CUE_COUNT)`,
            {file: cueRel},
        ));
    } else {
        checks.push(makeCheck('video:cue-timeline-bounded-cap', 'video-subtitle', false, 'missing', 'file exists', {file: cueRel}));
    }

    const lifecycleRel = 'src/features/video-subtitle/content/platformCaptionLifecycle.ts';
    const platformRuntimeRel = 'src/features/video-subtitle/content/platformRuntime.ts';
    const lifecycleCode = readRel(lifecycleRel);
    const platformRuntimeCode = readRel(platformRuntimeRel);
    let scopedObserverOk = false;
    let scopedObserverStatus = 'missing';
    if (lifecycleCode !== null && platformRuntimeCode !== null) {
        const rootObserveMatch = lifecycleCode.match(/\brootObserver\.observe\s*\([^)]*\{([^}]*)\}\s*\)/u);
        const rootWithoutCharData = Boolean(rootObserveMatch) && !/\bcharacterData\s*:\s*true\b/u.test(rootObserveMatch[1]);
        const importedByPlatform = /from\s+["']\.\/platformCaptionLifecycle["']/u.test(platformRuntimeCode);
        scopedObserverOk = rootWithoutCharData && /\bexport\s+function\s+createPlatformCaptionObserver\s*\(/u.test(lifecycleCode) && importedByPlatform;
        scopedObserverStatus = scopedObserverOk
            ? 'scoped'
            : (!rootWithoutCharData ? 'global-character-data' : 'import-missing');
    } else if (lifecycleCode === null && platformRuntimeCode === null) {
        scopedObserverStatus = 'missing-both';
    } else if (lifecycleCode === null) {
        scopedObserverStatus = 'missing-lifecycle';
    } else {
        scopedObserverStatus = 'missing-platform-runtime';
    }
    checks.push(makeCheck(
        'video:platform-scoped-observer',
        'video-subtitle',
        scopedObserverOk,
        scopedObserverStatus,
        'rootObserver omits characterData:true and platformRuntime.ts imports ./platformCaptionLifecycle',
        {file: lifecycleRel, consumer: platformRuntimeRel},
    ));

    // PR-5: SenseVoice -> small readiness guard
    const offscreenTransRel = 'src/features/video-subtitle/offscreen/transcription.ts';
    const workerTransRel = 'src/features/video-subtitle/offscreen/transcription.worker.ts';
    const offscreenTransCode = readRel(offscreenTransRel);
    const workerTransCode = readRel(workerTransRel);
    const hasReadinessGuard = (code) => code !== null
        && /\bassertWhisperSmallReadyForSenseVoiceFallback\s*\(/u.test(code)
        && /\breadCachedVideoAiModelState\s*\(\s*\[\s*['"]small['"]\s*\]\s*\)/u.test(code);
    const offscreenGuarded = hasReadinessGuard(offscreenTransCode);
    const workerGuarded = hasReadinessGuard(workerTransCode);
    const guardOk = offscreenGuarded && workerGuarded;
    let guardStatus = 'guarded';
    if (!offscreenGuarded && !workerGuarded) guardStatus = 'missing-both';
    else if (!offscreenGuarded) guardStatus = 'missing-offscreen';
    else if (!workerGuarded) guardStatus = 'missing-worker';
    checks.push(makeCheck(
        'video:sensevoice-small-readiness-guard',
        'video-subtitle',
        guardOk,
        guardStatus,
        'both transcription.ts and transcription.worker.ts verify small cache readiness before SenseVoice fallback',
        {offscreenFile: offscreenTransRel, workerFile: workerTransRel, offscreenGuarded, workerGuarded},
    ));

    // PR-5: SenseVoice 60ms word timestamps -> locateVideoKaraokeWordPosition
    const svRel = 'src/features/video-subtitle/offscreen/senseVoiceRunner.ts';
    const karaokeRel = 'src/features/video-subtitle/content/karaokeLogic.ts';
    const svCode = readRel(svRel);
    const karaokeCode = readRel(karaokeRel);
    const svEmitsWords = svCode !== null
        && /\blfrWindowShift\s*\*\s*10\b/u.test(svCode)
        && /\bOPENING_PUNCTUATION_PATTERN\b/u.test(svCode)
        && /\bwords\s*:\s*segWords\b/u.test(svCode);
    const workerShiftsWords = workerTransCode !== null
        && /\bshiftSenseVoiceWords\s*\(/u.test(workerTransCode);
    const karaokeAligned = karaokeCode !== null
        && /\bexport\s+function\s+locateVideoKaraokeWordPosition\s*\(/u.test(karaokeCode)
        && /\bnormalizeMonotonicWordTimings\s*\(/u.test(karaokeCode);
    const wordsPipelineOk = svEmitsWords && workerShiftsWords && karaokeAligned;
    checks.push(makeCheck(
        'video:sensevoice-60ms-words-to-karaoke',
        'video-subtitle',
        wordsPipelineOk,
        {svEmitsWords, workerShiftsWords, karaokeAligned},
        'senseVoiceRunner emits 60ms words, worker shifts monotonically, karaokeLogic guards monotonic alignment',
        {svFile: svRel, workerFile: workerTransRel, karaokeFile: karaokeRel},
    ));

    // PR-5: content layer must never import offscreen/ modules (neither value nor type)
    const videoContentSources = loadRawSources(root, ['src/features/video-subtitle/content'], cache);
    const offscreenHits = [];
    for (const entry of videoContentSources) {
        if (!entry.raw.includes('offscreen/')) continue;
        const found = collectAnyImportsMatching(getStrippedCode(entry), 'offscreen/');
        if (found.length > 0) offscreenHits.push({file: entry.rel, count: found.length, matches: found.slice(0, 5)});
    }
    const offscreenTotal = offscreenHits.reduce((sum, h) => sum + h.count, 0);
    checks.push(makeCheck(
        'video:no-offscreen-import-in-content',
        'video-subtitle',
        offscreenTotal === 0,
        offscreenTotal,
        '== 0 value/type imports',
        {checkedFiles: videoContentSources.length, hits: offscreenHits},
    ));

    // PR-6: lazy platform runtime loader & Bilibili AI adapter split
    const platformLoaderRel = 'src/features/video-subtitle/content/platformRuntimeLoader.ts';
    const bilibiliLauncherRel = 'src/features/video-subtitle/content/bilibiliAiLauncher.ts';
    const platformLoaderExists = existsSync(path.join(root, platformLoaderRel));
    const bilibiliLauncherExists = existsSync(path.join(root, bilibiliLauncherRel));
    const hasStaticPlatformImport = ytRuntimeCode !== null
        && /\bfrom\s+["']\.\/(?:platformRuntime|bilibiliAiSource|bilibiliAudio|bilibiliCaptionBridge)["']/u.test(ytRuntimeCode);
    const hasLazyPlatformImport = ytRuntimeCode !== null
        && /\bimport\s*\(\s*["']\.\/platformRuntimeLoader["']\s*\)/u.test(ytRuntimeCode);
    const platformLazySplitOk = platformLoaderExists && bilibiliLauncherExists && hasLazyPlatformImport && !hasStaticPlatformImport;
    checks.push(makeCheck(
        'video:lazy-platform-runtime-split',
        'video-subtitle',
        platformLazySplitOk,
        {platformLoaderExists, bilibiliLauncherExists, hasLazyPlatformImport, hasStaticPlatformImport},
        'runtime.ts dynamically imports ./platformRuntimeLoader with 0 static platformRuntime/bilibili imports',
        {loaderFile: platformLoaderRel, bilibiliFile: bilibiliLauncherRel},
    ));

    // PR-6: lazy AI capture factory split out of runtime.ts and runtimeAiController.ts
    const aiFactoryRel = 'src/features/video-subtitle/content/videoAiCaptureFactory.ts';
    const aiControllerRel = 'src/features/video-subtitle/content/runtimeAiController.ts';
    const aiFactoryExists = existsSync(path.join(root, aiFactoryRel));
    const aiControllerCode = readRel(aiControllerRel);
    const heavyAiStaticRe = /\bimport\s+(?!type\s)(?:[^;]{0,600}?\s+from\s+)?["']\.\/video-ai\/(?:fullCapture|webStreamAudio|cueTimeline|audioWindow)["']/u;
    const runtimeImportsHeavyAi = ytRuntimeCode !== null && heavyAiStaticRe.test(ytRuntimeCode);
    const aiControllerImportsHeavyAi = aiControllerCode !== null && heavyAiStaticRe.test(aiControllerCode);
    const aiControllerLazyFactory = aiControllerCode !== null
        && /\bimport\s*\(\s*["']\.\/videoAiCaptureFactory["']\s*\)/u.test(aiControllerCode);
    const aiLazySplitOk = aiFactoryExists && aiControllerLazyFactory && !runtimeImportsHeavyAi && !aiControllerImportsHeavyAi;
    checks.push(makeCheck(
        'video:lazy-ai-capture-split',
        'video-subtitle',
        aiLazySplitOk,
        {aiFactoryExists, aiControllerLazyFactory, runtimeImportsHeavyAi, aiControllerImportsHeavyAi},
        'runtimeAiController.ts dynamically imports ./videoAiCaptureFactory with 0 eager heavy video-ai imports',
        {factoryFile: aiFactoryRel, controllerFile: aiControllerRel},
    ));

    // PR-6: platformRuntime.ts modular split (control menu, overlay, media discovery)
    const platformSplitModules = [
        {rel: 'src/features/video-subtitle/content/platformControlMenu.ts', spec: './platformControlMenu'},
        {rel: 'src/features/video-subtitle/content/platformCaptionOverlay.ts', spec: './platformCaptionOverlay'},
        {rel: 'src/features/video-subtitle/content/platformMediaDiscovery.ts', spec: './platformMediaDiscovery'},
    ];
    const missingModules = platformSplitModules
        .filter(({rel, spec}) => !existsSync(path.join(root, rel))
            || platformRuntimeCode === null
            || !new RegExp(`from\\s+["']${spec.replace('.', '\\.')}["']`, 'u').test(platformRuntimeCode))
        .map(({spec}) => spec);
    checks.push(makeCheck(
        'video:platform-runtime-modular-split',
        'video-subtitle',
        missingModules.length === 0,
        missingModules.length === 0 ? 'split' : missingModules.join(','),
        'platformRuntime.ts imports ./platformControlMenu, ./platformCaptionOverlay, and ./platformMediaDiscovery',
        {consumer: platformRuntimeRel, missingModules},
    ));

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
    const documentEntries = extractHtmlJsEntries(outputDir, 'document.html');
    if (!documentEntries) {
        checks.push(makeCheck('bundle:no-element-plus:document.html', 'bundle', false, 'missing', 'no vendor-element-plus chunk', {htmlFile: 'document.html'}));
        checks.push(makeCheck('bundle:document-html-size', 'bundle', false, 'missing', `<= ${limits.documentHtmlMaxBytes} B`, {htmlFile: 'document.html'}));
        checks.push(makeCheck('bundle:document-cold-start-leaks', 'bundle', false, 'missing', '== 0 cold-start leaks', {htmlFile: 'document.html'}));
    } else {
        const closure = traceStaticJsClosure(outputDir, documentEntries);
        let extraCheckedFiles = [];
        const checkedAsyncChunks = [];
        const chunksDir = path.join(outputDir, 'chunks');
        if (existsSync(chunksDir)) {
            const chunkNames = readdirSync(chunksDir);
            const documentAsyncChunks = chunkNames
                .filter(name => DOCUMENT_ASYNC_CHUNK_PATTERNS.some(pattern => pattern.test(name)))
                .sort()
                .map(name => `chunks/${name}`);
            if (documentAsyncChunks.length > 0) {
                checkedAsyncChunks.push(...documentAsyncChunks);
                extraCheckedFiles = traceStaticJsClosure(outputDir, documentAsyncChunks).files;
            }
        }
        const allFiles = [...new Set([...closure.files, ...extraCheckedFiles])].sort();
        const elHits = allFiles.filter(f => /vendor-element-plus/iu.test(f));
        const leakHits = [];
        for (const forbidden of DOCUMENT_COLD_START_FORBIDDEN_PATTERNS) {
            const matchedFiles = closure.files.filter(f => forbidden.pattern.test(f));
            if (matchedFiles.length > 0) {
                leakHits.push({label: forbidden.label, files: matchedFiles});
            }
        }
        telemetry['document.htmlStaticJsBytes'] = closure.bytes;
        telemetry['document.htmlStaticChunkCount'] = closure.files.length;
        checks.push(makeCheck(
            'bundle:no-element-plus:document.html',
            'bundle',
            elHits.length === 0,
            elHits.length,
            '== 0 vendor-element-plus chunks',
            {hits: elHits, staticFileCount: closure.files.length, checkedAsyncChunks},
        ));
        checks.push(makeCheck(
            'bundle:document-html-size',
            'bundle',
            closure.bytes <= limits.documentHtmlMaxBytes,
            closure.bytes,
            `<= ${limits.documentHtmlMaxBytes} B`,
            {staticFileCount: closure.files.length},
        ));
        checks.push(makeCheck(
            'bundle:document-cold-start-leaks',
            'bundle',
            leakHits.length === 0,
            leakHits.length,
            '== 0 cold-start leaks',
            {hits: leakHits, staticFileCount: closure.files.length},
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

    const contentScriptJsFiles = walkMatchingFiles(path.join(outputDir, 'content-scripts'), BUILT_JS_FILE_RE);
    const onnxHits = [];
    for (const abs of contentScriptJsFiles) {
        const raw = readFileSync(abs, 'utf8');
        if (raw.includes('onnxruntime-web')) {
            onnxHits.push(path.relative(outputDir, abs).replaceAll(path.sep, '/'));
        }
    }
    checks.push(makeCheck(
        'bundle:no-onnx-in-content-scripts',
        'bundle',
        onnxHits.length === 0,
        onnxHits.length,
        '== 0 onnxruntime-web references',
        {checkedFiles: contentScriptJsFiles.length, hits: onnxHits},
    ));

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
    const imageChecks = checkImageTranslationRatchets(root, sourceCache);
    const videoChecks = checkVideoSubtitleRatchets(root, sourceCache);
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

    const checks = [...helperChecks, ...hygieneChecks, ...imageChecks, ...videoChecks, ...bundleChecks];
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
