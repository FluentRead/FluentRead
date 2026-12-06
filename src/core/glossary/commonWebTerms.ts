/**
 * @file src/core/glossary/commonWebTerms.ts
 * 文件职责：提供网页翻译默认保留的常用技术术语，供纯标签判断和正文术语保护共用。
 * 主要内容：按大小写匹配明确的缩写、格式及产品名称，使用单遍预编译正则预筛代替逐词扫描并复用词库的完整词边界与长词优先规则，已命中的用户词条优先。
 * 模块边界：只处理传入文字和用户条目，不依赖网址、配置存储、DOM 或翻译服务。
 */
import {findGlossaryMatches} from './match';
import type {GlossaryProtectionEntry} from './protection';

const commonTerms = new Set([
    'API', 'APIs', 'SDK', 'SDKs', 'HTTP', 'HTTPS', 'HTML', 'CSS', 'JSON', 'XML', 'YAML', 'CSV',
    'URL', 'URLs', 'SQL', 'DNS', 'SSH', 'CPU', 'GPU', 'PDF', 'SVG', 'CLI', 'LLM',
    'OpenAI', 'ChatGPT', 'GitHub', 'JavaScript', 'TypeScript',
]);
const entries: readonly GlossaryProtectionEntry[] = [...commonTerms].map(source => ({source, target: '', caseSensitive: true}));
const entryBySource = new Map<string, GlossaryProtectionEntry>(entries.map(entry => [entry.source, entry]));
// 避免 HTTPS 吃掉 HTTP、APIs 吃掉 API 等长词覆盖较短术语时漏掉同一文本中并存的较短词条。
const prefixFallbacks = new Map<string, GlossaryProtectionEntry>([
    ['HTTPS', entryBySource.get('HTTP')!],
    ['APIs', entryBySource.get('API')!],
    ['SDKs', entryBySource.get('SDK')!],
    ['URLs', entryBySource.get('URL')!],
]);
// 长词置前，单遍扫描即可筛出出现过的候选，避免每段执行 28 次全串 includes。
const commonTermPrefilter = new RegExp(
    [...commonTerms].sort((a, b) => b.length - a.length).join('|'),
    'gu',
);

/** 短标签中的所有词都必须是词表内的完整写法；允许原有分隔符与标点。 */
export function hasOnlyCommonWebTerms(text: unknown): boolean {
    if (typeof text !== 'string') return false;
    const words = text.match(/[\p{L}\p{N}\p{M}_]+/gu);
    return Boolean(words?.every(word => commonTerms.has(word)));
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
