/**
 * @file scripts/i18n/popupScopedCatalog.ts
 * 文件职责：在构建期自动追踪 Popup 入口及其全部静态/动态子组件与运行依赖闭包，零手工清单地派生 Popup 专属的简体中文目录与非中文语言包子集。
 * 主要内容：从 entrypoints/popup/main.ts、src/app/popup/** 与 popupViewModelMirror.ts 出发递归解析站内本地导入（排除全量词典目录），抽取 TS 脚本与 Vue 模板表达式/文本，复用 scopedChineseCatalogPlugin 的 TypeScript 词法索引自动筛选可达的 zh-CN 键、legacyText 与完整 legacyPatterns。
 * 模块边界：纯构建期 Node 静态分析模块，供 scopedChineseCatalogPlugin 与 extensionLanguageBundles 共用，不进入浏览器运行时。
 */

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {UiLanguageBundle} from '../../src/core/i18n/types';
import {zhCNMessages as fullZhCNMessages} from '../../src/core/i18n/messages/zh-CN';
import {
    extractBundleLookupIndex,
    groupStemPrefixesBySegment,
    type BundleLookupIndex,
} from './scopedChineseCatalogPlugin';

const IMPORT_SPECIFIER_PATTERN = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/gu;
const SKIPPED_NON_UI_PATHS: readonly RegExp[] = [
    /^src\/core\/i18n\/messages\/(?!onboarding(?:\.ts)?$|thunderbirdPopup(?:\.ts)?$)/u,
    /^src\/core\/i18n\/bundles(?:\.ts)?$/u,
    /^src\/core\/config\/catalog\/prompts(?:\.ts)?$/u,
    /^src\/core\/config\/model(?:\/|\.ts$|$)/u,
    /^src\/core\/harness\//u,
    /^src\/core\/glossary\//u,
    /^src\/core\/site-adaptation\//u,
    /^src\/platform\/storage\//u,
    /^src\/services\/config\//u,
    /^src\/services\/interfaceFonts(?:\.ts)?$/u,
];

export interface PopupScopeCatalog {
    readonly files: readonly string[];
    readonly sourceDigest: string;
    readonly zhCNMessages: Record<string, string>;
    readonly lookup: BundleLookupIndex;
    readonly zhValues: ReadonlySet<string>;
}

interface DerivedScopeFilterData {
    readonly exactReachable: ReadonlySet<string>;
    readonly patternCorpus: string;
}

const scopeCache = new Map<string, PopupScopeCatalog>();
const derivedFilterDataCache = new WeakMap<PopupScopeCatalog, DerivedScopeFilterData>();

function normalizeRel(root: string, absPath: string): string {
    return path.relative(root, absPath).replaceAll(path.sep, '/');
}

function resolveLocalSourceFile(
    root: string,
    fromFile: string,
    specifier: string,
    cache: Map<string, string | null>,
): string | null {
    const isAlias = specifier.startsWith('@/');
    if (!isAlias && !specifier.startsWith('.')) return null;
    const cacheKey = isAlias ? `@\0${specifier}` : `.\0${path.dirname(fromFile)}\0${specifier}`;
    if (cache.has(cacheKey)) {
        return cache.get(cacheKey)!;
    }

    const targetAbs = isAlias
        ? path.join(root, specifier.slice(2))
        : path.resolve(path.dirname(path.join(root, fromFile)), specifier);
    const cleanRel = normalizeRel(root, targetAbs).split('?', 1)[0] ?? '';
    let resolved: string | null = null;
    if (cleanRel && !cleanRel.startsWith('..') && !cleanRel.includes('node_modules')
        && !SKIPPED_NON_UI_PATHS.some(pattern => pattern.test(cleanRel))) {
        const candidates = [cleanRel, `${cleanRel}.ts`, `${cleanRel}.vue`, `${cleanRel}/index.ts`];
        for (const candidate of candidates) {
            if (!/\.(?:ts|vue)$/u.test(candidate)) continue;
            const abs = path.join(root, candidate);
            if (fs.statSync(abs, {throwIfNoEntry: false})?.isFile()) {
                resolved = candidate;
                break;
            }
        }
    }
    cache.set(cacheKey, resolved);
    return resolved;
}

/** 从 Vue SFC 中提取所有脚本与模板中的 JS 表达式、字面量及中文文案，确保词法扫描器可见全部 t()/translateLegacy()/模板字面量键。 */
function extractVueScannableCode(source: string): string {
    const chunks: string[] = [];
    for (const match of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gu)) {
        chunks.push(match[1]!);
    }
    const templateStart = source.indexOf('<template>');
    const templateEnd = source.lastIndexOf('</template>');
    if (templateStart >= 0 && templateEnd > templateStart) {
        const template = source.slice(templateStart + '<template>'.length, templateEnd)
            .replace(/<!--[\s\S]*?-->/gu, '');
        for (const mustache of template.matchAll(/\{\{([\s\S]*?)\}\}/gu)) {
            chunks.push(`(${mustache[1]});`);
        }
        for (const attr of template.matchAll(/(?:[:@]|v-[a-z0-9-]+(?::[a-z0-9-]+)?=)(?:[a-zA-Z0-9_.:-]+=)?"([^"]*)"/gu)) {
            chunks.push(`(${attr[1]});`);
        }
        for (const attr of template.matchAll(/(?:[:@]|v-[a-z0-9-]+(?::[a-z0-9-]+)?=)(?:[a-zA-Z0-9_.:-]+=)?'([^']*)'/gu)) {
            chunks.push(`(${attr[1]});`);
        }
        // Static attributes and raw text nodes (including any Han text or dotted tokens).
        for (const staticAttr of template.matchAll(/\s[a-zA-Z][a-zA-Z0-9_-]*="([^"]+)"/gu)) {
            chunks.push(`${JSON.stringify(staticAttr[1])};`);
        }
        for (const textNode of template.matchAll(/>([^<>]+)</gu)) {
            const trimmed = textNode[1]!.trim();
            if (trimmed) chunks.push(`${JSON.stringify(trimmed)};`);
        }
    }
    return chunks.join('\n');
}

function collectSeedFiles(root: string): string[] {
    const seeds = new Set<string>(['entrypoints/popup/main.ts']);
    const popupDir = path.join(root, 'src/app/popup');
    if (fs.existsSync(popupDir)) {
        for (const entry of fs.readdirSync(popupDir).sort()) {
            if (/\.(?:ts|vue)$/u.test(entry)) {
                seeds.add(`src/app/popup/${entry}`);
            }
        }
    }
    const mirrorFile = 'src/app/background/popupViewModelMirror.ts';
    if (fs.existsSync(path.join(root, mirrorFile))) {
        seeds.add(mirrorFile);
    }
    return [...seeds].filter(rel => fs.existsSync(path.join(root, rel))).sort();
}

/** 递归收集 Popup 全部源码闭包并派生可达的简体中文目录与词法索引。 */
export function getPopupScopeCatalog(root: string, options: {forceRefresh?: boolean} = {}): PopupScopeCatalog {
    const normalizedRoot = path.resolve(root);
    if (!options.forceRefresh) {
        const cached = scopeCache.get(normalizedRoot);
        if (cached) return cached;
    }

    const visited = new Set<string>();
    const queue = collectSeedFiles(normalizedRoot);
    const fileContents = new Map<string, string>();
    const resolvedImportCache = new Map<string, string | null>();

    let head = 0;
    while (head < queue.length) {
        const current = queue[head]!;
        head += 1;
        if (visited.has(current)) continue;
        visited.add(current);
        const abs = path.join(normalizedRoot, current);
        const raw = fs.readFileSync(abs, 'utf8');
        fileContents.set(current, raw);
        IMPORT_SPECIFIER_PATTERN.lastIndex = 0;
        for (const match of raw.matchAll(IMPORT_SPECIFIER_PATTERN)) {
            const resolved = resolveLocalSourceFile(normalizedRoot, current, match[1]!, resolvedImportCache);
            if (resolved && !visited.has(resolved)) {
                queue.push(resolved);
            }
        }
    }

    const sortedFiles = [...visited].sort();
    const hasher = createHash('sha256').update('popup-scope-v3');
    const codeParts: string[] = [];
    for (const rel of sortedFiles) {
        const raw = fileContents.get(rel)!;
        hasher.update('\0').update(rel).update('\0').update(raw);
        codeParts.push(rel.endsWith('.vue') ? extractVueScannableCode(raw) : raw);
    }

    const combinedCode = codeParts.join('\n;\n');
    const lookup = extractBundleLookupIndex(combinedCode);
    const exactReachable = buildExactStringsFromLookup(lookup);
    const stemPrefixesBySegment = groupStemPrefixesBySegment(lookup.stemPrefixes);
    const zhCNMessages: Record<string, string> = {};
    for (const [key, value] of Object.entries(fullZhCNMessages)) {
        if (isPopupChineseKeyReachable(key, value, lookup, exactReachable, stemPrefixesBySegment)) {
            zhCNMessages[key] = value;
        }
    }
    const zhValues = new Set(Object.values(zhCNMessages));

    const result: PopupScopeCatalog = {
        files: sortedFiles,
        sourceDigest: hasher.digest('hex'),
        zhCNMessages,
        lookup,
        zhValues,
    };
    for (const value of zhValues) exactReachable.add(value);
    const patternCorpus = `${lookup.hanCorpus}\n${[...zhValues].join('\n')}`;
    derivedFilterDataCache.set(result, {exactReachable, patternCorpus});
    scopeCache.set(normalizedRoot, result);
    return result;
}

const HAN_RUN_PATTERN = /[\u3400-\u9FFF\uF900-\uFAFF]{2,}/gu;

function buildExactStringsFromLookup(lookup: BundleLookupIndex): Set<string> {
    const exact = new Set<string>(lookup.exactStrings);
    for (const text of lookup.hanStrings) {
        exact.add(text);
        const trimmed = text.trim();
        if (trimmed) exact.add(trimmed);
        for (const sep of [' · ', ' → ', '；', '\n']) {
            if (!text.includes(sep)) continue;
            for (const part of text.split(sep)) {
                const piece = part.trim();
                if (piece) exact.add(piece);
            }
        }
    }
    return exact;
}

function isPopupChineseKeyReachable(
    key: string,
    value: string,
    lookup: BundleLookupIndex,
    exactReachable: ReadonlySet<string>,
    stemPrefixesBySegment: Map<string, string[]> | null,
): boolean {
    if (lookup.exactStrings.has(key) || lookup.keyTokens.has(key)) return true;
    const pluralIndex = key.indexOf('.plural.');
    if (pluralIndex > 0) {
        const pluralBase = key.slice(0, pluralIndex);
        if (lookup.exactStrings.has(pluralBase) || lookup.keyTokens.has(pluralBase)) return true;
    }
    let dot = key.indexOf('.');
    while (dot > 0) {
        if (lookup.dotPrefixes.has(key.slice(0, dot + 1))) return true;
        dot = key.indexOf('.', dot + 1);
    }
    if (stemPrefixesBySegment !== null) {
        const firstDot = key.indexOf('.');
        const bucket = stemPrefixesBySegment.get(firstDot > 0 ? key.slice(0, firstDot) : key);
        if (bucket !== undefined) {
            for (const stem of bucket) {
                if (key.startsWith(stem)) return true;
            }
        }
    }
    return value.length > 0 && exactReachable.has(value);
}

function getDerivedScopeFilterData(scope: PopupScopeCatalog): DerivedScopeFilterData {
    const cached = derivedFilterDataCache.get(scope);
    if (cached) return cached;
    const exactReachable = buildExactStringsFromLookup(scope.lookup);
    for (const value of scope.zhValues) exactReachable.add(value);
    const patternCorpus = `${scope.lookup.hanCorpus}\n${[...scope.zhValues].join('\n')}`;
    const derived: DerivedScopeFilterData = {exactReachable, patternCorpus};
    derivedFilterDataCache.set(scope, derived);
    return derived;
}

function isLegacyPatternReachable(regexSource: string, hanCorpus: string): boolean {
    const runs = regexSource.match(HAN_RUN_PATTERN);
    if (!runs || runs.length === 0) return true;
    // Strip regex alternation/optional complexity by accepting if any run matches when | or ? is present,
    // otherwise require every literal Han anchor run to appear in the popup closure's Han corpus.
    if (regexSource.includes('|') || regexSource.includes('?')) {
        return runs.some(run => hanCorpus.includes(run));
    }
    return runs.every(run => hanCorpus.includes(run));
}

/** 按 Popup 自动派生闭包过滤单种非中文语言包，保留全部可达键、可达旧文案与可达动态正则模板。 */
export function filterPopupUiLanguageBundle(full: UiLanguageBundle, scope: PopupScopeCatalog): UiLanguageBundle {
    const messages: Record<string, string> = {};
    for (const [key, value] of Object.entries(full.messages)) {
        if (Object.hasOwn(scope.zhCNMessages, key)) {
            messages[key] = value;
        }
    }
    const {exactReachable, patternCorpus} = getDerivedScopeFilterData(scope);
    const legacyText: Record<string, string> = {};
    for (const [source, target] of Object.entries(full.legacyText)) {
        if (exactReachable.has(source)) {
            legacyText[source] = target;
        }
    }
    return {
        messages,
        legacyText,
        legacyPatterns: {
            early: full.legacyPatterns.early.filter(entry => isLegacyPatternReachable(entry[0], patternCorpus)),
            late: full.legacyPatterns.late.filter(entry => isLegacyPatternReachable(entry[0], patternCorpus)),
        },
    };
}
