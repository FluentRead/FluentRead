/**
 * @file integrations/zotero/translationCache.ts
 * 文件职责：为 Zotero 阅读器划词与侧栏标题/摘要翻译提供可持久化的有界 LRU 内存缓存与去重请求调度。
 * 主要内容：按翻译服务、端点、模型、思考强度、学术风格、自定义提示词、语言对、术语表摘要与规范化原文构造缓存键；提供同步 peek 命中、防抖持久化与关闭时 flush，单条上限 16 KB、总量上限 2 MB、条目上限 1024。
 * 模块边界：不直接访问磁盘或 Zotero 全局；持久化回调由 runner/native 注入，不存储 API 密钥。
 */
import type {TranslationSettings} from './contracts';
import {getZoteroServiceDefinition, resolveEffectiveEndpoint, resolveEffectiveModel} from './serviceCatalog';

const DEFAULT_MAX_ENTRIES = 1024;
const DEFAULT_PERSIST_DEBOUNCE_MS = 1500;
const MAX_ENTRY_BYTES = 16 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

export type PersistedTranslationCacheEntry = readonly [key: string, value: string];

export interface ZoteroTranslationCacheOptions {
    maxEntries?: number;
    persistDebounceMs?: number;
    onPersist?: (entries: PersistedTranslationCacheEntry[]) => Promise<void> | void;
}

function quickHash(input: string): string {
    let hash = 2166136261;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
}

function utf8ByteLength(text: string): number {
    return text.length * 2;
}

export function translationCacheKey(text: string, settings: Pick<
    TranslationSettings,
    'service' | 'endpoint' | 'model' | 'sourceLanguage' | 'targetLanguage' | 'glossary' | 'thinkingEffort' | 'translationStyle' | 'customPrompt'
>): string {
    const normalizedText = text.trim();
    const glossaryDigest = settings.glossary ? quickHash(settings.glossary.trim()) : '';
    const promptDigest = settings.customPrompt?.trim() ? quickHash(settings.customPrompt.trim()) : '';
    const def = getZoteroServiceDefinition(settings.service);
    return [
        settings.service,
        def.supportsCustomEndpoint ? resolveEffectiveEndpoint(def.id, settings.endpoint) : '',
        def.supportsModel ? resolveEffectiveModel(def.id, settings.model) : '',
        def.supportsThinkingEffort ? (settings.thinkingEffort ?? 'auto') : '',
        def.isAi ? (settings.translationStyle ?? 'academic') : '',
        def.isAi ? promptDigest : '',
        settings.sourceLanguage,
        settings.targetLanguage,
        glossaryDigest,
        normalizedText,
    ].join('\u001f');
}

export class ZoteroTextTranslationCache {
    private readonly entries = new Map<string, string>();
    private readonly inflight = new Map<string, Promise<string>>();
    private readonly maxEntries: number;
    private readonly persistDebounceMs: number;
    private readonly onPersist?: (entries: PersistedTranslationCacheEntry[]) => Promise<void> | void;
    private persistTimer?: ReturnType<typeof setTimeout>;
    private dirty = false;

    constructor(maxEntriesOrOptions: number | ZoteroTranslationCacheOptions = DEFAULT_MAX_ENTRIES) {
        if (typeof maxEntriesOrOptions === 'number') {
            this.maxEntries = Math.max(1, Math.floor(maxEntriesOrOptions));
            this.persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS;
        } else {
            this.maxEntries = Math.max(1, Math.floor(maxEntriesOrOptions.maxEntries ?? DEFAULT_MAX_ENTRIES));
            this.persistDebounceMs = Math.max(0, Math.floor(maxEntriesOrOptions.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS));
            this.onPersist = maxEntriesOrOptions.onPersist;
        }
    }

    private schedulePersist(): void {
        this.dirty = true;
        if (!this.onPersist || this.persistTimer !== undefined) return;
        this.persistTimer = setTimeout(() => {
            this.persistTimer = undefined;
            void this.flush().catch(() => undefined);
        }, this.persistDebounceMs);
    }

    /** 同步读取缓存命中而不触发网络请求（用于切换 Zotero 条目后瞬间回显标题与摘要译文）。 */
    peek(key: string): string | undefined {
        return this.entries.get(key);
    }

    /** 按原文与设置快照同步查询缓存命中。 */
    peekText(text: string, settings: Pick<
        TranslationSettings,
        'service' | 'endpoint' | 'model' | 'sourceLanguage' | 'targetLanguage' | 'glossary' | 'thinkingEffort' | 'translationStyle' | 'customPrompt'
    >): string | undefined {
        if (!text.trim()) return undefined;
        return this.peek(translationCacheKey(text, settings));
    }

    get(key: string): string | undefined {
        const hit = this.entries.get(key);
        if (hit === undefined) return undefined;
        // LRU 提升为最近使用
        this.entries.delete(key);
        this.entries.set(key, hit);
        return hit;
    }

    set(key: string, value: string, persist = true): void {
        if (!key || !value.trim()) return;
        if (utf8ByteLength(key) + utf8ByteLength(value) > MAX_ENTRY_BYTES) return;
        if (this.entries.has(key)) this.entries.delete(key);
        this.entries.set(key, value);
        while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined) this.entries.delete(oldest);
            else break;
        }
        if (persist) this.schedulePersist();
    }

    /** 从持久化的 cache.json 快照安全水合，自动裁剪超长条目与超额总量。 */
    hydrate(raw: unknown): number {
        const list = Array.isArray(raw)
            ? raw
            : (raw && typeof raw === 'object' && Array.isArray((raw as {entries?: unknown}).entries))
                ? (raw as {entries: unknown[]}).entries
                : [];
        if (!list.length) return 0;
        let totalBytes = 0;
        let loaded = 0;
        const start = Math.max(0, list.length - this.maxEntries);
        for (let i = start; i < list.length; i++) {
            const item = list[i];
            if (!Array.isArray(item) || item.length < 2) continue;
            const [key, value] = item;
            if (typeof key !== 'string' || typeof value !== 'string' || !key || !value.trim()) continue;
            const entryBytes = utf8ByteLength(key) + utf8ByteLength(value);
            if (entryBytes > MAX_ENTRY_BYTES) continue;
            if (totalBytes + entryBytes > MAX_TOTAL_BYTES) break;
            this.set(key, value, false);
            totalBytes += entryBytes;
            loaded++;
        }
        return loaded;
    }

    /** 导出有界快照（保留最近使用的条目，严格不超过 1024 条 / 单条 16 KB / 总量 2 MB）。 */
    serialize(): PersistedTranslationCacheEntry[] {
        const all = Array.from(this.entries.entries());
        const picked: PersistedTranslationCacheEntry[] = [];
        let totalBytes = 0;
        for (let i = all.length - 1; i >= 0 && picked.length < this.maxEntries; i--) {
            const [key, value] = all[i];
            const entryBytes = utf8ByteLength(key) + utf8ByteLength(value);
            if (entryBytes > MAX_ENTRY_BYTES) continue;
            if (totalBytes + entryBytes > MAX_TOTAL_BYTES) break;
            picked.push([key, value]);
            totalBytes += entryBytes;
        }
        picked.reverse();
        return picked;
    }

    /** 立即落盘尚未写入的缓存变更（在插件关闭或清理缓存时调用）。 */
    async flush(): Promise<void> {
        if (this.persistTimer !== undefined) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
        }
        if (!this.dirty || !this.onPersist) return;
        this.dirty = false;
        await this.onPersist(this.serialize());
    }

    async getOrTranslate(
        text: string,
        settings: TranslationSettings,
        fetcher: (signal: AbortSignal) => Promise<string>,
        signal?: AbortSignal,
        bypassCache = false,
    ): Promise<string> {
        signal?.throwIfAborted();
        const key = translationCacheKey(text, settings);
        if (!bypassCache) {
            const cached = this.get(key);
            if (cached !== undefined) return cached;

            const existing = this.inflight.get(key);
            if (existing) {
                if (!signal) return existing;
                return await new Promise<string>((resolve, reject) => {
                    const onAbort = () => reject(new DOMException('翻译已取消', 'AbortError'));
                    if (signal.aborted) {onAbort(); return;}
                    signal.addEventListener('abort', onAbort, {once: true});
                    existing.then(
                        value => {signal.removeEventListener('abort', onAbort); resolve(value);},
                        error => {signal.removeEventListener('abort', onAbort); reject(error);},
                    );
                });
            }
        }

        const controller = new AbortController();
        const onCallerAbort = () => controller.abort();
        signal?.addEventListener('abort', onCallerAbort, {once: true});
        const pending = fetcher(controller.signal)
            .then(result => {
                this.set(key, result, true);
                return result;
            })
            .finally(() => {
                signal?.removeEventListener('abort', onCallerAbort);
                if (this.inflight.get(key) === pending) this.inflight.delete(key);
            });
        if (!bypassCache) this.inflight.set(key, pending);
        return await pending;
    }

    clear(persist = false): void {
        if (this.persistTimer !== undefined) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
        }
        this.entries.clear();
        this.inflight.clear();
        this.dirty = false;
        if (persist && this.onPersist) {
            void Promise.resolve(this.onPersist([])).catch(() => undefined);
        }
    }

    get size(): number {
        return this.entries.size;
    }
}
