/**
 * @file src/core/site-adaptation/hostIndex.ts
 * 文件职责：为站点适配规则提供基于逆序域名标签的 O(labels) 倒排索引与按需惰性编译缓存，消除规则规模化后的全量编译与线性扫描瓶颈。
 * 主要内容：实现主机名归一化、零正则路径通配匹配、逆序标签前缀树（同时支持精确域名与 *.子域后缀匹配）、去重与稳定优先级排序，以及按规则标识惰性编译并缓存 TranslationSiteAdapter 的 HostnameSuffixIndex。
 * 模块边界：纯内存索引与路径匹配算法，不访问浏览器全局对象、配置存储或网络，不直接持有或操作 DOM 节点。
 */

import type {TranslationSiteAdapter} from '@/src/core/translation/types';
import type {SiteRule, SiteRulePack} from './types';

export interface IndexedSiteRuleEntry {
    readonly order: number;
    readonly rule: SiteRule;
    readonly pack: SiteRulePack;
    readonly isBuiltin: boolean;
}

interface CompiledIndexedSiteRuleEntry {
    readonly entry: IndexedSiteRuleEntry;
    readonly includePaths: readonly (readonly string[])[];
    readonly excludePaths: readonly (readonly string[])[];
}

interface HostLabelTrieNode {
    children: Map<string, HostLabelTrieNode>;
    exact: CompiledIndexedSiteRuleEntry[];
    wildcard: CompiledIndexedSiteRuleEntry[];
}

function createTrieNode(): HostLabelTrieNode {
    return {
        children: new Map(),
        exact: [],
        wildcard: [],
    };
}

/** 规范化主机名为小写并去除末尾根点，保证索引建表与查询口径一致。 */
export function normalizeRuleHost(hostname: string): string {
    return hostname.trim().toLowerCase().replace(/\.+$/u, '');
}

function matchesCompiledPathParts(pathname: string, parts: readonly string[]): boolean {
    if (!pathname.startsWith(parts[0]!)) return false;
    if (parts.length === 1) return pathname === parts[0]!;
    let offset = parts[0]!.length;
    for (let index = 1; index < parts.length - 1; index += 1) {
        const position = pathname.indexOf(parts[index]!, offset);
        if (position < 0) return false;
        offset = position + parts[index]!.length;
    }
    const suffix = parts[parts.length - 1]!;
    return pathname.length - suffix.length >= offset && pathname.endsWith(suffix);
}

/** 仅 * 具有通配含义；其余字符按字面匹配，绝不构造用户提供的正则表达式。 */
export function matchesRulePath(pathname: string, pattern: string): boolean {
    return matchesCompiledPathParts(pathname, pattern.split('*'));
}

function matchesCompiledRulePaths(pathname: string, compiled: CompiledIndexedSiteRuleEntry): boolean {
    if (compiled.includePaths.length > 0
        && !compiled.includePaths.some((parts) => matchesCompiledPathParts(pathname, parts))) {
        return false;
    }
    if (compiled.excludePaths.some((parts) => matchesCompiledPathParts(pathname, parts))) {
        return false;
    }
    return true;
}

export interface PrebuiltHostnameSuffixTrie {
    readonly root: HostLabelTrieNode;
    readonly entries: readonly IndexedSiteRuleEntry[];
    readonly bucketCount: number;
}

function insertTrieEntry(root: HostLabelTrieNode, entry: IndexedSiteRuleEntry): number {
    let addedBuckets = 0;
    const compiled: CompiledIndexedSiteRuleEntry = {
        entry,
        includePaths: entry.rule.match.paths?.length
            ? entry.rule.match.paths.map((pattern) => pattern.split('*'))
            : [],
        excludePaths: entry.rule.match.excludePaths?.length
            ? entry.rule.match.excludePaths.map((pattern) => pattern.split('*'))
            : [],
    };
    for (const rawHost of entry.rule.match.hosts) {
        const trimmed = rawHost.trim().toLowerCase();
        const isWildcard = trimmed.startsWith('*.');
        const domain = normalizeRuleHost(isWildcard ? trimmed.slice(2) : trimmed);
        if (!domain || domain === '*') continue;
        const labels = domain.split('.');
        let node = root;
        for (let index = labels.length - 1; index >= 0; index -= 1) {
            const label = labels[index]!;
            let child = node.children.get(label);
            if (!child) {
                child = createTrieNode();
                node.children.set(label, child);
            }
            node = child;
        }
        const bucket = isWildcard ? node.wildcard : node.exact;
        if (bucket.length === 0) addedBuckets += 1;
        bucket.push(compiled);
    }
    return addedBuckets;
}

/** 预构建不可变的主机名后缀倒排前缀树，供只读规则包跨页面会话 O(1) 复用。 */
export function buildHostnameSuffixTrie(entries: readonly IndexedSiteRuleEntry[]): PrebuiltHostnameSuffixTrie {
    const root = createTrieNode();
    let bucketCount = 0;
    for (const entry of entries) {
        bucketCount += insertTrieEntry(root, entry);
    }
    return {root, entries, bucketCount};
}

/**
 * 基于逆序域名标签的站点规则倒排索引。
 * 建表复杂度 O(total hosts * labels)，查询复杂度 O(url hostname labels)，
 * 并按 rule.id 惰性编译和缓存命中的适配器，避免冷启动编译未访问站点的规则。
 */
export class HostnameSuffixIndex {
    private readonly root: HostLabelTrieNode;
    private readonly entries: readonly IndexedSiteRuleEntry[];
    private readonly compileEntry: (entry: IndexedSiteRuleEntry) => TranslationSiteAdapter;
    private readonly compiledCache = new Map<string, TranslationSiteAdapter>();
    private readonly bucketCount: number;

    constructor(
        entriesOrTrie: readonly IndexedSiteRuleEntry[] | PrebuiltHostnameSuffixTrie,
        compileEntry: (entry: IndexedSiteRuleEntry) => TranslationSiteAdapter,
    ) {
        const trie = Array.isArray(entriesOrTrie)
            ? buildHostnameSuffixTrie(entriesOrTrie)
            : entriesOrTrie as PrebuiltHostnameSuffixTrie;
        this.root = trie.root;
        this.entries = trie.entries;
        this.bucketCount = trie.bucketCount;
        this.compileEntry = compileEntry;
    }

    /** 已纳入索引的有效规则总数。 */
    get size(): number {
        return this.entries.length;
    }

    /** 索引中实际存储规则的主机名/后缀桶数量。 */
    get hostBucketCount(): number {
        return this.bucketCount;
    }

    /** 返回当前已惰性编译并缓存的适配器数量。 */
    getCompiledCount(): number {
        return this.compiledCache.size;
    }

    /** 清空已编译适配器缓存，不影响已建好的主机名倒排索引。 */
    clearCompiledCache(): void {
        this.compiledCache.clear();
    }

    /** 返回按声明顺序排列的全部规则条目快照。 */
    getEntries(): readonly IndexedSiteRuleEntry[] {
        return this.entries;
    }

    /** 查询与指定 URL 匹配的全部规则条目（按声明顺序返回，不触发适配器编译）。 */
    matchEntries(url: URL): IndexedSiteRuleEntry[] {
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return [];
        const hostname = normalizeRuleHost(url.hostname);
        if (!hostname) return [];
        const labels = hostname.split('.');
        let node: HostLabelTrieNode | undefined = this.root;
        const matchedByOrder = new Map<number, IndexedSiteRuleEntry>();

        for (let index = labels.length - 1; index >= 0; index -= 1) {
            const label = labels[index]!;
            node = node.children.get(label);
            if (!node) break;
            for (const compiled of node.wildcard) {
                if (!matchedByOrder.has(compiled.entry.order) && matchesCompiledRulePaths(url.pathname, compiled)) {
                    matchedByOrder.set(compiled.entry.order, compiled.entry);
                }
            }
            if (index === 0) {
                for (const compiled of node.exact) {
                    if (!matchedByOrder.has(compiled.entry.order) && matchesCompiledRulePaths(url.pathname, compiled)) {
                        matchedByOrder.set(compiled.entry.order, compiled.entry);
                    }
                }
            }
        }

        return [...matchedByOrder.values()].sort((left, right) => left.order - right.order);
    }

    /** 查询命中的规则 ID 列表（按声明顺序，用于零编译路由边界变更检测）。 */
    matchRuleIds(url: URL): string[] {
        return this.matchEntries(url).map((entry) => entry.rule.id);
    }

    /** 将已命中的规则条目按优先级降序 + 声明顺序稳定编译为适配器，避免调用方重复查询倒排树。 */
    compileMatchedEntries(entries: readonly IndexedSiteRuleEntry[]): TranslationSiteAdapter[] {
        if (entries.length === 0) return [];
        const sorted = entries.length > 1
            ? [...entries].sort((left, right) => (right.rule.priority ?? 0) - (left.rule.priority ?? 0) || left.order - right.order)
            : entries;
        return sorted.map((entry) => this.getOrCompile(entry));
    }

    /** 查询并按需惰性编译命中当前 URL 的适配器（按优先级降序 + 声明顺序稳定排序）。 */
    matchAdapters(url: URL): TranslationSiteAdapter[] {
        return this.compileMatchedEntries(this.matchEntries(url));
    }

    /** 按规则标识获取或惰性编译单条规则的适配器。 */
    getOrCompile(entry: IndexedSiteRuleEntry): TranslationSiteAdapter {
        let adapter = this.compiledCache.get(entry.rule.id);
        if (!adapter) {
            adapter = this.compileEntry(entry);
            this.compiledCache.set(entry.rule.id, adapter);
        }
        return adapter;
    }
}
