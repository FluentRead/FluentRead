/**
 * @file src/services/reading-memory/readingMemory.ts
 * 文件职责：为网页、文档与视频三个翻译界面提供统一的阅读记忆查询、术语库提升规划与篇章证据注入服务。
 * 主要内容：封装启用开关、无痕窗口与 userscript 隔离的单条/分片批量个人校订解析（绝不写入公共翻译缓存）；提供纯函数 planGlossaryPromotion 复用术语库领域模型与重叠判断，将确认的短词/术语提升到跨载体术语库并通过 requestConfigPatch 生效。
 * 模块边界：位于 services 编排层，只依赖 core、services/config、services/personal-corrections 与 platform/browser；不接触 DOM、Vue 组件或具体翻译供应商，也不直接操作 Dexie 数据库。
 */
import type {Config} from '@/src/core/config/model';
import {
    cleanGlossaryText,
    createGlossaryEntry,
    createGlossaryLibrary,
    GLOSSARY_LIMITS,
    glossarySourcesOverlap,
    normalizeGlossaryLanguage,
    normalizeGlossaryLibraries,
    type GlossaryEntry,
    type GlossaryLibrary,
} from '@/src/core/glossary';
import {
    PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT,
    type CorrectionQuery,
    type PersonalCorrectionLookup,
} from '@/src/core/personal-corrections/public';
import {config, requestConfigPatch} from '@/src/services/config/store';
import {personalCorrections} from '@/src/services/personal-corrections/public';

interface RuntimeBrowserGlobal {
    browser?: {
        extension?: {inIncognitoContext?: boolean};
        runtime?: {sendMessage?: (message: unknown) => Promise<unknown>};
    };
}

export type ReadingMemorySurface = 'web' | 'document' | 'video';

export interface ResolveReadingMemoryOptions {
    enabled?: () => boolean;
    privateContext?: () => boolean;
    client?: Pick<typeof personalCorrections, 'lookup' | 'lookupBatch'>;
    signal?: AbortSignal;
    isUserscript?: boolean;
    /** 仅执行精确匹配并跳过倒排索引近似推荐与冲突列表序列化（供文档翻译热路径使用）。 */
    exactOnly?: boolean;
}

export interface GlossaryPromotionInput {
    source: string;
    target: string;
    sourceLanguage?: string;
    targetLanguage?: string;
    surface?: ReadingMemorySurface;
    libraryId?: string;
    caseSensitive?: boolean;
    defaultLibraryName?: string;
}

export type GlossaryPromotionConfigSnapshot = Pick<
    Config,
    'glossaryEnabled' | 'glossaryLibraries' | 'documentGlossaryIds' | 'videoGlossaryIds'
>;

export type GlossaryPromotionPatch = Partial<GlossaryPromotionConfigSnapshot>;

export type GlossaryPromotionPlan =
    | {ok: false; reason: 'empty' | 'too-long' | 'limit-exceeded'}
    | {
        ok: true;
        action: 'added' | 'updated' | 'unchanged';
        libraryId: string;
        entry: GlossaryEntry;
        patch: GlossaryPromotionPatch;
    };

export interface PromoteGlossaryOptions {
    getConfig?: () => GlossaryPromotionConfigSnapshot;
    patchConfig?: (patch: GlossaryPromotionPatch) => Promise<unknown>;
    privateContext?: () => boolean;
    isUserscript?: boolean;
}

const DEFAULT_PROMOTION_LIBRARY_NAME = '阅读记忆术语';

function createAbortError(): DOMException {
    return new DOMException('阅读记忆查询已取消', 'AbortError');
}

export function isReadingMemoryEnabled(currentConfig: Pick<Config, 'on' | 'personalCorrectionsEnabled'> = config): boolean {
    return currentConfig.on === true && currentConfig.personalCorrectionsEnabled === true;
}

export function isPrivateReadingContext(): boolean {
    return Boolean((globalThis as RuntimeBrowserGlobal).browser?.extension?.inIncognitoContext);
}

/** 仅短词/术语长度适合提升到全局术语库；整段译文继续留在个人校订记忆中。 */
export function canPromoteToGlossary(source: string, target: string): boolean {
    const cleanSource = cleanGlossaryText(source);
    const cleanTarget = cleanGlossaryText(target);
    if (!cleanSource || !cleanTarget) return false;
    return Array.from(cleanSource).length <= GLOSSARY_LIMITS.termLength
        && Array.from(cleanTarget).length <= GLOSSARY_LIMITS.termLength;
}

function canUseReadingMemory(options?: Pick<ResolveReadingMemoryOptions, 'enabled' | 'privateContext' | 'isUserscript'>): boolean {
    const isUserscript = options?.isUserscript ?? (import.meta.env.BROWSER === 'userscript');
    if (isUserscript) return false;
    const isPrivate = options?.privateContext ?? isPrivateReadingContext;
    if (isPrivate()) return false;
    const isEnabled = options?.enabled ?? (() => isReadingMemoryEnabled());
    return isEnabled();
}

/** 单条阅读记忆查询；仅在非无痕且开启时读取，未取消的失败优雅降级为空，永不写入公共缓存。 */
export async function resolvePersonalCorrection(
    query: CorrectionQuery,
    options: ResolveReadingMemoryOptions = {},
): Promise<PersonalCorrectionLookup | undefined> {
    if (options.signal?.aborted) throw createAbortError();
    if (!canUseReadingMemory(options)) return undefined;
    const client = options.client ?? personalCorrections;
    let result: PersonalCorrectionLookup;
    try {
        result = await client.lookup(query);
    } catch {
        if (options.signal?.aborted) throw createAbortError();
        return undefined;
    }
    if (options.signal?.aborted) throw createAbortError();
    if (!canUseReadingMemory(options)) return undefined;
    return result;
}

const PERSONAL_CORRECTION_LOOKUP_MAX_CONCURRENCY = 4;

/** 批量阅读记忆查询；按 512 条上限分片并最多 4 路并发请求，供文档与字幕批处理在调 provider 前集中命中个人校订。 */
export async function resolvePersonalCorrectionBatch(
    queries: readonly CorrectionQuery[],
    options: ResolveReadingMemoryOptions = {},
): Promise<Array<PersonalCorrectionLookup | undefined>> {
    if (options.signal?.aborted) throw createAbortError();
    if (queries.length === 0) return [];
    if (!canUseReadingMemory(options)) return queries.map(() => undefined);
    const client = options.client ?? personalCorrections;
    const lookupOptions = options.exactOnly ? {exactOnly: true} : undefined;
    const results: Array<PersonalCorrectionLookup | undefined> = new Array(queries.length).fill(undefined);
    const chunks: Array<{offset: number; slice: readonly CorrectionQuery[]}> = [];
    for (let offset = 0; offset < queries.length; offset += PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT) {
        chunks.push({offset, slice: queries.slice(offset, offset + PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT)});
    }
    let nextChunk = 0;
    let disabledMidFlight = false;
    let abortedMidFlight = false;
    const worker = async () => {
        while (!disabledMidFlight && !abortedMidFlight) {
            if (options.signal?.aborted) {
                abortedMidFlight = true;
                throw createAbortError();
            }
            if (!canUseReadingMemory(options)) {
                disabledMidFlight = true;
                return;
            }
            const chunk = chunks[nextChunk++];
            if (!chunk) return;
            try {
                const batch = lookupOptions
                    ? await client.lookupBatch(chunk.slice, lookupOptions)
                    : await client.lookupBatch(chunk.slice);
                if (options.signal?.aborted) {
                    abortedMidFlight = true;
                    throw createAbortError();
                }
                if (!canUseReadingMemory(options)) {
                    disabledMidFlight = true;
                    return;
                }
                for (let index = 0; index < chunk.slice.length; index += 1) {
                    results[chunk.offset + index] = batch[index];
                }
            } catch {
                if (options.signal?.aborted) {
                    abortedMidFlight = true;
                    throw createAbortError();
                }
            }
        }
    };
    await Promise.all(Array.from({length: Math.min(PERSONAL_CORRECTION_LOOKUP_MAX_CONCURRENCY, chunks.length)}, worker));
    if (disabledMidFlight) return queries.map(() => undefined);
    return results;
}

function libraryMatchesLanguages(library: GlossaryLibrary, sourceLanguage: string, targetLanguage: string): boolean {
    const sourceOk = !library.sourceLanguage || library.sourceLanguage === sourceLanguage;
    const targetOk = !library.targetLanguage || library.targetLanguage === targetLanguage;
    return sourceOk && targetOk;
}

/** 纯规划函数：把已确认的术语校订并入跨载体术语库配置补丁，复重校验与上限约束完全沿用 glossary 领域模型。 */
export function planGlossaryPromotion(
    input: GlossaryPromotionInput,
    currentConfig: GlossaryPromotionConfigSnapshot,
): GlossaryPromotionPlan {
    const source = cleanGlossaryText(input.source);
    const target = cleanGlossaryText(input.target);
    if (!source || !target) return {ok: false, reason: 'empty'};
    if (Array.from(source).length > GLOSSARY_LIMITS.termLength
        || Array.from(target).length > GLOSSARY_LIMITS.termLength) {
        return {ok: false, reason: 'too-long'};
    }
    const sourceLanguage = normalizeGlossaryLanguage(input.sourceLanguage);
    const targetLanguage = normalizeGlossaryLanguage(input.targetLanguage);
    const caseSensitive = input.caseSensitive === true;
    const defaultName = cleanGlossaryText(input.defaultLibraryName) || DEFAULT_PROMOTION_LIBRARY_NAME;
    const libraries = normalizeGlossaryLibraries(currentConfig.glossaryLibraries);

    // 步骤 1：优先命中调用方指定的库，否则选择无域名限制且语言兼容的启用库，保证网页/文档/视频即时共享。
    let targetIndex = input.libraryId
        ? libraries.findIndex(library => library.id === input.libraryId)
        : -1;
    if (targetIndex < 0) {
        targetIndex = libraries.findIndex(library => library.enabled && library.domains.length === 0
            && library.name === defaultName && libraryMatchesLanguages(library, sourceLanguage, targetLanguage));
    }
    if (targetIndex < 0) {
        targetIndex = libraries.findIndex(library => library.enabled && library.domains.length === 0
            && libraryMatchesLanguages(library, sourceLanguage, targetLanguage));
    }

    const nextLibraries = libraries.map(library => ({
        ...library,
        domains: [...library.domains],
        entries: library.entries.map(entry => ({...entry})),
    }));
    let targetLibrary: GlossaryLibrary;
    if (targetIndex >= 0) {
        targetLibrary = nextLibraries[targetIndex]!;
        targetLibrary.enabled = true;
    } else {
        if (nextLibraries.length >= GLOSSARY_LIMITS.libraries) return {ok: false, reason: 'limit-exceeded'};
        const created = createGlossaryLibrary(nextLibraries);
        created.name = defaultName;
        created.sourceLanguage = sourceLanguage;
        created.targetLanguage = targetLanguage;
        nextLibraries.push(created);
        targetLibrary = created;
    }

    // 步骤 2：使用核心 glossarySourcesOverlap 去重，避免产生重复原词冲突；超限时拒绝截断。
    const candidate = {source, caseSensitive};
    const existingIndex = targetLibrary.entries.findIndex(entry => glossarySourcesOverlap(entry, candidate));
    let action: 'added' | 'updated' | 'unchanged';
    let entry: GlossaryEntry;
    if (existingIndex >= 0) {
        const existing = targetLibrary.entries[existingIndex]!;
        if (existing.source === source && existing.target === target && existing.caseSensitive === caseSensitive) {
            action = 'unchanged';
            entry = existing;
        } else {
            entry = {...existing, source, target, caseSensitive};
            targetLibrary.entries[existingIndex] = entry;
            action = 'updated';
        }
    } else {
        const totalEntries = nextLibraries.reduce((sum, library) => sum + library.entries.length, 0);
        if (targetLibrary.entries.length >= GLOSSARY_LIMITS.entriesPerLibrary || totalEntries >= GLOSSARY_LIMITS.totalEntries) {
            return {ok: false, reason: 'limit-exceeded'};
        }
        entry = {...createGlossaryEntry(targetLibrary.entries), source, target, caseSensitive};
        targetLibrary.entries.push(entry);
        action = 'added';
    }

    // 步骤 3：若文档或视频显式指定了术语库子集，自动纳入目标库，确保提升后的术语立即可跨界面生效。
    const patch: GlossaryPromotionPatch = {
        glossaryEnabled: true,
        glossaryLibraries: nextLibraries,
    };
    if (input.surface === 'document' && Array.isArray(currentConfig.documentGlossaryIds)
        && !currentConfig.documentGlossaryIds.includes(targetLibrary.id)
        && currentConfig.documentGlossaryIds.length < GLOSSARY_LIMITS.libraries) {
        patch.documentGlossaryIds = [...currentConfig.documentGlossaryIds, targetLibrary.id];
    }
    if (input.surface === 'video' && Array.isArray(currentConfig.videoGlossaryIds)
        && !currentConfig.videoGlossaryIds.includes(targetLibrary.id)
        && currentConfig.videoGlossaryIds.length < GLOSSARY_LIMITS.libraries) {
        patch.videoGlossaryIds = [...currentConfig.videoGlossaryIds, targetLibrary.id];
    }
    return {ok: true, action, libraryId: targetLibrary.id, entry, patch};
}

/** 执行术语库提升并提交权威配置补丁；无痕与 userscript 环境默认拒绝写配置。 */
export async function promoteTermToGlossary(
    input: GlossaryPromotionInput,
    options: PromoteGlossaryOptions = {},
): Promise<GlossaryPromotionPlan> {
    const isUserscript = options.isUserscript ?? (import.meta.env.BROWSER === 'userscript');
    const isPrivate = options.privateContext ?? isPrivateReadingContext;
    if (isUserscript || isPrivate()) throw new Error('当前上下文无法修改术语库');
    const current = (options.getConfig ?? (() => config))();
    const plan = planGlossaryPromotion(input, current);
    if (!plan.ok) return plan;
    const previousLibrary = normalizeGlossaryLibraries(current.glossaryLibraries).find(library => library.id === plan.libraryId);
    const libraryStateChanged = !previousLibrary || !previousLibrary.enabled;
    const needsSurfaceUpdate = plan.patch.documentGlossaryIds !== undefined || plan.patch.videoGlossaryIds !== undefined;
    if (plan.action !== 'unchanged' || !current.glossaryEnabled || libraryStateChanged || needsSurfaceUpdate) {
        const commit = options.patchConfig ?? (async patch => {
            const {sendRuntimeMessage} = await import('@/src/platform/browser/runtimeMessages');
            return requestConfigPatch(patch, sendRuntimeMessage);
        });
        await commit(plan.patch);
    }
    return plan;
}
