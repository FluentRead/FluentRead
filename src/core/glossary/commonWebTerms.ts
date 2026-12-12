/**
 * @file src/core/glossary/commonWebTerms.ts
 * 文件职责：提供网页翻译默认保留的常用技术术语与分级编程语言专名，供纯标签判断和正文术语保护共用。
 * 主要内容：Tier 1 按大小写保护无歧义缩写、格式、产品名及编程语言专名（含转义符号型语言名 C++/C#/F#/Objective-C），Tier 2 仅在独立短标签中保护含日常词义的编程语言专名并在多语言并列枚举中保护 Go；使用单遍预编译正则预筛代替逐词扫描并复用词库的完整词边界与长词优先规则，已命中的用户词条优先。
 * 模块边界：只处理传入文字和用户条目，不依赖网址、配置存储、DOM 或翻译服务。
 */
import {findGlossaryMatches} from './match';
import type {GlossaryProtectionEntry} from './protection';

const commonProgrammingLanguages = [
    'JavaScript', 'TypeScript',
    'Python', 'Java', 'Kotlin', 'PHP', 'C++', 'C#', 'F#', 'Objective-C',
    'PowerShell', 'GraphQL', 'MATLAB', 'Scala', 'Haskell', 'Elixir', 'Clojure',
    'OCaml', 'Erlang', 'Fortran', 'COBOL', 'Solidity', 'Groovy',
    'Dockerfile', 'Makefile', 'WebAssembly', 'WASM',
] as const;

const commonTerms = new Set<string>([
    'API', 'APIs', 'SDK', 'SDKs', 'HTTP', 'HTTPS', 'HTML', 'CSS', 'JSON', 'XML', 'YAML', 'CSV',
    'URL', 'URLs', 'SQL', 'DNS', 'SSH', 'CPU', 'GPU', 'PDF', 'SVG', 'CLI', 'LLM',
    'OpenAI', 'ChatGPT', 'GitHub',
    ...commonProgrammingLanguages,
]);

// 含普通英文词义的编程语言专名：仅用于独立首字母大写短标签，避免误伤普通英文正文。
const standaloneLanguageTerms = new Set<string>([
    'Rust', 'Swift', 'Ruby', 'Dart', 'Perl', 'Lua', 'Zig',
]);

// 与 Go 并列出现时可确认其为编程语言枚举的语言名集合（排除普通网页缩写如 API/SDK）。
const pairedProgrammingLanguages = new Set<string>([
    'HTML', 'CSS', 'SQL',
    ...commonProgrammingLanguages,
    ...standaloneLanguageTerms,
]);

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const entries: readonly GlossaryProtectionEntry[] = [...commonTerms].map(source => ({source, target: '', caseSensitive: true}));
const entryBySource = new Map<string, GlossaryProtectionEntry>(entries.map(entry => [entry.source, entry]));
// 避免 HTTPS 吃掉 HTTP、APIs 吃掉 API、JavaScript 吃掉 Java 等长词覆盖较短术语时漏掉同一文本中并存的较短词条。
const prefixFallbacks = new Map<string, GlossaryProtectionEntry>([
    ['HTTPS', entryBySource.get('HTTP')!],
    ['APIs', entryBySource.get('API')!],
    ['SDKs', entryBySource.get('SDK')!],
    ['URLs', entryBySource.get('URL')!],
    ['JavaScript', entryBySource.get('Java')!],
]);
// 长词置前并转义正则元字符，单遍扫描即可筛出出现过的候选，避免逐词全串 includes。
const commonTermPrefilter = new RegExp(
    [...commonTerms].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'),
    'gu',
);
const labelTokenPattern = /[\p{L}\p{N}\p{M}_]+(?:-[\p{L}\p{N}\p{M}_]+)*(?:[+#]+[\p{L}\p{N}\p{M}_-]*)*/gu;

/** 短标签中的所有词都必须是词表内的完整写法；允许原有分隔符与标点。 */
export function hasOnlyCommonWebTerms(text: unknown): boolean {
    if (typeof text !== 'string') return false;
    const words = text.match(labelTokenPattern);
    if (!words) return false;
    let hasGo = false;
    let hasOtherProgrammingLanguage = false;
    for (const word of words) {
        if (word === 'Go') {
            hasGo = true;
            continue;
        }
        if (!commonTerms.has(word) && !standaloneLanguageTerms.has(word)) return false;
        if (pairedProgrammingLanguages.has(word)) hasOtherProgrammingLanguage = true;
    }
    return !hasGo || hasOtherProgrammingLanguage;
}

export function matchCommonWebTerms(
    source: string | readonly string[],
    userEntries: readonly GlossaryProtectionEntry[] = [],
): GlossaryProtectionEntry[] {
    const texts = typeof source === 'string' ? [source]
        : Array.isArray(source) ? source.filter(text => typeof text === 'string') : [];
    const seen = new Set<GlossaryProtectionEntry>();
    for (const text of texts) {
        commonTermPrefilter.lastIndex = 0;
        let hit: RegExpExecArray | null;
        while ((hit = commonTermPrefilter.exec(text))) {
            const term = hit[0];
            seen.add(entryBySource.get(term)!);
            const fallback = prefixFallbacks.get(term);
            if (fallback) seen.add(fallback);
        }
    }
    if (!seen.size) return [];
    const candidates = entries.filter(entry => seen.has(entry));
    const ordered = [...userEntries, ...candidates];
    const matched = new Set(texts.flatMap(text => findGlossaryMatches(text.normalize('NFC'), ordered).map(match => match.entry)));
    return candidates.filter(entry => matched.has(entry));
}
