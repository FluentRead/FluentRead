/**
 * @file src/features/video-subtitle/content/readingMemory.ts
 * 文件职责：为视频字幕运行时封装个人阅读记忆预查与相邻 cue 字幕上下文构建逻辑。
 * 主要内容：基于 WeakMap 时间轴多出现位置索引与最近连续簇消歧（兼支持显式 cueIndex/cueIndices）构建有界相邻 cue 参考（仅对支持提示词上下文的 AI 服务构建与传输，机器翻译零开销）；批量路径以单次 resolvePersonalCorrectionBatch({exactOnly: true}) 替代串行逐条查询；对空命中与材料空状态维护有界 LRU 缓存（零明文），并在个人校订变更广播时即时失效。
 * 模块边界：只消费传入的时间轴、配置与翻译端口，不管理播放器 DOM、菜单或字幕绘制生命周期。
 */
import type {Config} from '@/src/core/config/model';
import {buildSubtitleContext} from '@/src/core/translation/subtitleContext';
import {personalCorrections, type CorrectionQuery, type PersonalCorrectionState} from '@/src/services/personal-corrections/public';
import {isReadingMemoryEnabled, resolvePersonalCorrection, resolvePersonalCorrectionBatch} from '@/src/services/reading-memory/public';
import type {VideoTranslateContextOptions} from '@/src/services/translation/client';
import {sha256Hex} from '@/src/shared/function/sha256';
import {getVideoMaterialId} from './learningSource';
import {supportsVideoSubtitleContext} from './serviceProfile';
import {isVideoSubtitleInTargetLanguage} from './subtitleLanguage';
import {normalizeVideoCaptionText} from './subtitleLogic';
import {VideoTranslationCache} from './translationCache';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

const cueIndexByTimeline = new WeakMap<readonly VideoSubtitleCue[], Map<string, number[]>>();
let lastVideoHref: string | undefined;
let lastVideoMaterialId: string | null = null;
const MAX_MISS_MATERIALS = 16;
const MAX_MISS_HASHES_PER_MATERIAL = 512;
const materialMissHashes = new Map<string, Set<string>>();
const materialCorrectionPresence = new Map<string, 'empty' | 'non-empty'>();
const inFlightPresenceChecks = new Map<string, {generation: number; promise: Promise<boolean | undefined>}>();
let missCacheGeneration = 0;
let activeMissSubscribers = 0;

function getCueIndexMap(cues: readonly VideoSubtitleCue[]): Map<string, number[]> {
    let indexMap = cueIndexByTimeline.get(cues);
    if (!indexMap) {
        indexMap = new Map<string, number[]>();
        for (let index = 0; index < cues.length; index += 1) {
            const key = normalizeVideoCaptionText(cues[index]!.text);
            const existing = indexMap.get(key);
            if (existing) existing.push(index);
            else indexMap.set(key, [index]);
        }
        cueIndexByTimeline.set(cues, indexMap);
    }
    return indexMap;
}

function findNearestSortedIndex(sorted: readonly number[], target: number): number {
    let low = 0;
    let high = sorted.length - 1;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (sorted[mid]! < target) low = mid + 1;
        else high = mid;
    }
    if (low > 0 && Math.abs(sorted[low - 1]! - target) <= Math.abs(sorted[low]! - target)) {
        return sorted[low - 1]!;
    }
    return sorted[low]!;
}

function resolveCueIndexes(
    cues: readonly VideoSubtitleCue[],
    sources: readonly string[],
    cueIndices?: readonly (number | undefined)[],
): number[] {
    const indexMap = getCueIndexMap(cues);
    const anchors: number[] = [];
    const deferred: Array<{candidates: readonly number[]}> = [];
    for (let i = 0; i < sources.length; i += 1) {
        const explicit = cueIndices?.[i];
        if (explicit !== undefined && Number.isInteger(explicit) && explicit >= 0 && explicit < cues.length) {
            anchors.push(explicit);
            continue;
        }
        const candidates = indexMap.get(normalizeVideoCaptionText(sources[i]!));
        if (!candidates) continue;
        if (candidates.length === 1) anchors.push(candidates[0]!);
        else deferred.push({candidates});
    }
    const matchedIndexes: number[] = [];
    const seen = new Set<number>();
    const addIndex = (index: number) => {
        if (!seen.has(index)) {
            seen.add(index);
            matchedIndexes.push(index);
        }
    };
    for (const anchor of anchors) addIndex(anchor);
    if (deferred.length > 0) {
        let targetAnchor: number;
        if (anchors.length > 0) {
            const sortedAnchors = [...anchors].sort((left, right) => left - right);
            targetAnchor = sortedAnchors[sortedAnchors.length >> 1]!;
        } else {
            const seedList = deferred[0]!.candidates;
            targetAnchor = seedList[0]!;
            if (deferred.length > 1) {
                let bestDist = Infinity;
                for (const seed of seedList) {
                    let dist = 0;
                    for (let i = 1; i < deferred.length; i += 1) {
                        dist += Math.abs(findNearestSortedIndex(deferred[i]!.candidates, seed) - seed);
                    }
                    if (dist < bestDist) {
                        bestDist = dist;
                        targetAnchor = seed;
                    }
                }
            }
        }
        for (const item of deferred) {
            addIndex(findNearestSortedIndex(item.candidates, targetAnchor));
        }
    }
    return matchedIndexes;
}

function getMemoizedVideoMaterialId(href: string): string | null {
    if (href === lastVideoHref) return lastVideoMaterialId;
    lastVideoHref = href;
    lastVideoMaterialId = getVideoMaterialId(href);
    return lastVideoMaterialId;
}

function videoMissDigest(sourceLanguage: string, targetLanguage: string, text: string): string {
    return sha256Hex(`${sourceLanguage}\u0000${targetLanguage}\u0000${text}`);
}

function hasRecordedVideoMiss(materialId: string, digest: string): boolean {
    const set = materialMissHashes.get(materialId);
    if (!set || !set.has(digest)) return false;
    set.delete(digest);
    set.add(digest);
    materialMissHashes.delete(materialId);
    materialMissHashes.set(materialId, set);
    return true;
}

function recordVideoMiss(materialId: string, digest: string): void {
    let set = materialMissHashes.get(materialId);
    if (!set) {
        if (materialMissHashes.size >= MAX_MISS_MATERIALS) {
            materialMissHashes.delete(materialMissHashes.keys().next().value!);
        }
        set = new Set<string>();
    } else {
        materialMissHashes.delete(materialId);
    }
    materialMissHashes.set(materialId, set);
    if (set.has(digest)) {
        set.delete(digest);
    } else if (set.size >= MAX_MISS_HASHES_PER_MATERIAL) {
        set.delete(set.values().next().value!);
    }
    set.add(digest);
}

function setMaterialPresence(materialId: string, presence: 'empty' | 'non-empty'): void {
    if (materialCorrectionPresence.has(materialId)) {
        materialCorrectionPresence.delete(materialId);
    } else if (materialCorrectionPresence.size >= MAX_MISS_MATERIALS) {
        materialCorrectionPresence.delete(materialCorrectionPresence.keys().next().value!);
    }
    materialCorrectionPresence.set(materialId, presence);
}

function invalidateVideoReadingMemoryMissCache(): void {
    missCacheGeneration += 1;
    materialMissHashes.clear();
    materialCorrectionPresence.clear();
    inFlightPresenceChecks.clear();
}

interface RuntimeExtensionGlobal {
    browser?: {extension?: {inIncognitoContext?: boolean}};
    chrome?: {extension?: {inIncognitoContext?: boolean}};
}

function isPrivateContext(): boolean {
    const globals = globalThis as RuntimeExtensionGlobal;
    return Boolean(
        globals.browser?.extension?.inIncognitoContext
        ?? globals.chrome?.extension?.inIncognitoContext,
    );
}

function createAbortError(): DOMException {
    return new DOMException('阅读记忆查询已取消', 'AbortError');
}

function formatCueTime(ms: number): string {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function buildBatchVideoSubtitleContext(
    cues: readonly VideoSubtitleCue[],
    sources: readonly string[],
    cueIndices?: readonly (number | undefined)[],
): string | undefined {
    if (cues.length <= 1 || sources.length === 0) return undefined;
    const matchedIndexes = resolveCueIndexes(cues, sources, cueIndices);
    if (matchedIndexes.length === 0) return undefined;
    let minIndex = matchedIndexes[0]!;
    let maxIndex = matchedIndexes[0]!;
    for (const index of matchedIndexes) {
        if (index < minIndex) minIndex = index;
        if (index > maxIndex) maxIndex = index;
    }
    const start = Math.max(0, minIndex - 6);
    const end = Math.min(cues.length, maxIndex + 7);
    const windowCues = cues.slice(start, end).map((cue, offset) => ({
        id: start + offset,
        source: cue.text,
        timeStart: formatCueTime(cue.startMs),
        timeEnd: formatCueTime(cue.startMs + Math.max(1000, cue.durationMs)),
    }));
    const positions = new Map(windowCues.map((cue, offset) => [cue.id, offset]));
    const targetCues = matchedIndexes.map(index => windowCues[index - start]!);
    return buildSubtitleContext(windowCues, targetCues, positions);
}

export function buildAdjacentVideoSubtitleContext(
    cues: readonly VideoSubtitleCue[],
    source: string,
    cueIndex?: number,
): string | undefined {
    return buildBatchVideoSubtitleContext(cues, [source], cueIndex === undefined ? undefined : [cueIndex]);
}

export interface VideoSubtitleMemoryTranslatorPorts {
    getHref(): string;
    getSourceLanguageFallback(): string;
    getTargetLanguage(): string;
    getCues(): readonly VideoSubtitleCue[];
    translate(
        text: string,
        signal?: AbortSignal,
        sourceLanguage?: string,
        contextOptions?: VideoTranslateContextOptions,
    ): Promise<string>;
    translateBatch?(
        texts: string[],
        signal?: AbortSignal,
        sourceLanguage?: string,
        contextOptions?: VideoTranslateContextOptions,
        onSegment?: (index: number, translation: string) => void,
    ): Promise<string[]>;
    config?: Pick<Config, 'on' | 'personalCorrectionsEnabled'> & Partial<Pick<
        Config,
        'service' | 'videoService' | 'model' | 'customModel' | 'compositeTranslationProviders' | 'disabledTranslationServices' | 'featureModels'
    >>;
    serviceId?: string;
    resolveCorrection?: typeof resolvePersonalCorrection;
    resolveCorrectionBatch?: typeof resolvePersonalCorrectionBatch;
    listCorrections?: () => Promise<Pick<PersonalCorrectionState, 'entries'>>;
}

function shouldAttachVideoSubtitleContext(ports: VideoSubtitleMemoryTranslatorPorts): boolean {
    const activeService = ports.serviceId ?? (ports.config?.videoService || ports.config?.service);
    if (!activeService) return true;
    return supportsVideoSubtitleContext(activeService, ports.config ?? {});
}

function mergeVideoContextOptions(
    subtitleContext: string | undefined,
    contextOptions: VideoTranslateContextOptions | undefined,
): VideoTranslateContextOptions | undefined {
    if (!subtitleContext && !contextOptions?.discourseContext && contextOptions?.prefetch === undefined) {
        return undefined;
    }
    return {
        ...(contextOptions?.discourseContext ? {discourseContext: contextOptions.discourseContext} : {}),
        ...(contextOptions?.prefetch !== undefined ? {prefetch: contextOptions.prefetch} : {}),
        ...(subtitleContext ? {subtitleContext} : {}),
    };
}

function resolveMemoryLookupContext(ports: VideoSubtitleMemoryTranslatorPorts, sourceLanguage: string | undefined) {
    if (import.meta.env.BROWSER === 'userscript') return null;
    const hasInjectedLookup = Boolean(ports.resolveCorrection || ports.resolveCorrectionBatch);
    const memoryEnabled = hasInjectedLookup || !ports.config || isReadingMemoryEnabled(ports.config);
    if (!memoryEnabled) return null;
    const materialId = getMemoizedVideoMaterialId(ports.getHref());
    if (!materialId) return null;
    return {
        materialId,
        resolvedSourceLanguage: sourceLanguage || ports.getSourceLanguageFallback() || 'auto',
    };
}

async function isMaterialKnownEmpty(
    materialId: string,
    ports: VideoSubtitleMemoryTranslatorPorts,
    signal: AbortSignal | undefined,
): Promise<boolean> {
    const hasInjectedLookup = Boolean(ports.resolveCorrection || ports.resolveCorrectionBatch);
    if (!ports.listCorrections && hasInjectedLookup) return false;
    if (isPrivateContext()) return true;
    const cached = materialCorrectionPresence.get(materialId);
    if (cached !== undefined) {
        setMaterialPresence(materialId, cached);
        return cached === 'empty';
    }
    const existing = inFlightPresenceChecks.get(materialId);
    if (existing && existing.generation === missCacheGeneration) {
        const result = await existing.promise;
        if (signal?.aborted) throw createAbortError();
        return result === true;
    }
    const generation = missCacheGeneration;
    const list = ports.listCorrections ?? personalCorrections.list;
    const promise = Promise.resolve().then(() => list()).then(
        state => {
            if (!Array.isArray(state?.entries)) return undefined;
            const empty = state.entries.length === 0;
            if (
                generation === missCacheGeneration
                && activeMissSubscribers > 0
                && (!ports.config || isReadingMemoryEnabled(ports.config))
            ) {
                setMaterialPresence(materialId, empty ? 'empty' : 'non-empty');
            }
            return empty;
        },
        () => undefined,
    ).finally(() => {
        if (inFlightPresenceChecks.get(materialId)?.promise === promise) {
            inFlightPresenceChecks.delete(materialId);
        }
    });
    inFlightPresenceChecks.set(materialId, {generation, promise});
    const result = await promise;
    if (signal?.aborted) throw createAbortError();
    return result === true;
}

async function lookupVideoMemoryTranslation(
    text: string,
    signal: AbortSignal | undefined,
    targetLanguage: string,
    memoryContext: {materialId: string; resolvedSourceLanguage: string},
    ports: VideoSubtitleMemoryTranslatorPorts,
): Promise<string | undefined> {
    const canUseMissCache = activeMissSubscribers > 0;
    if (canUseMissCache && await isMaterialKnownEmpty(memoryContext.materialId, ports, signal)) return undefined;
    const digest = canUseMissCache ? videoMissDigest(memoryContext.resolvedSourceLanguage, targetLanguage, text) : '';
    if (canUseMissCache && hasRecordedVideoMiss(memoryContext.materialId, digest)) return undefined;
    const generation = missCacheGeneration;
    const lookup = ports.resolveCorrection ?? resolvePersonalCorrection;
    const match = await lookup({
        source: text,
        sourceLanguage: memoryContext.resolvedSourceLanguage,
        targetLanguage,
        context: '',
        materialId: memoryContext.materialId,
    }, {
        signal,
        ...(ports.config ? {enabled: () => isReadingMemoryEnabled(ports.config!)} : {}),
    });
    if (match?.exact?.translation) return match.exact.translation;
    if (canUseMissCache && activeMissSubscribers > 0 && match != null && !signal?.aborted && generation === missCacheGeneration) {
        recordVideoMiss(memoryContext.materialId, digest);
    }
    return undefined;
}

async function lookupVideoMemoryBatch(
    texts: readonly string[],
    signal: AbortSignal | undefined,
    targetLanguage: string,
    memoryContext: {materialId: string; resolvedSourceLanguage: string},
    ports: VideoSubtitleMemoryTranslatorPorts,
): Promise<Array<string | undefined>> {
    const matches = new Array<string | undefined>(texts.length);
    const canUseMissCache = activeMissSubscribers > 0;
    if (canUseMissCache && await isMaterialKnownEmpty(memoryContext.materialId, ports, signal)) {
        return matches;
    }
    const queryByKey = new Map<string, {query: CorrectionQuery; digest: string; indexes: number[]}>();
    for (let index = 0; index < texts.length; index += 1) {
        const text = texts[index]!;
        const digest = canUseMissCache ? videoMissDigest(memoryContext.resolvedSourceLanguage, targetLanguage, text) : '';
        if (canUseMissCache && hasRecordedVideoMiss(memoryContext.materialId, digest)) continue;
        const dedupeKey = canUseMissCache ? digest : text;
        const existing = queryByKey.get(dedupeKey);
        if (existing) {
            existing.indexes.push(index);
        } else {
            queryByKey.set(dedupeKey, {
                query: {
                    source: text,
                    sourceLanguage: memoryContext.resolvedSourceLanguage,
                    targetLanguage,
                    context: '',
                    materialId: memoryContext.materialId,
                },
                digest,
                indexes: [index],
            });
        }
    }
    if (queryByKey.size === 0) return matches;
    const pendingEntries = [...queryByKey.values()];
    const generation = missCacheGeneration;
    const lookupOptions = {
        signal,
        ...(ports.config ? {enabled: () => isReadingMemoryEnabled(ports.config!)} : {}),
    };
    const results = ports.resolveCorrection && !ports.resolveCorrectionBatch
        ? await Promise.all(pendingEntries.map(entry => ports.resolveCorrection!(entry.query, lookupOptions)))
        : await (ports.resolveCorrectionBatch ?? resolvePersonalCorrectionBatch)(
            pendingEntries.map(entry => entry.query),
            {...lookupOptions, exactOnly: true},
        );
    for (let i = 0; i < pendingEntries.length; i += 1) {
        const entry = pendingEntries[i]!;
        const match = results[i];
        if (match?.exact?.translation) {
            for (const origIndex of entry.indexes) matches[origIndex] = match.exact.translation;
        } else if (canUseMissCache && activeMissSubscribers > 0 && match != null && !signal?.aborted && generation === missCacheGeneration) {
            recordVideoMiss(memoryContext.materialId, entry.digest);
        }
    }
    return matches;
}

function dispatchSingleWithContext(
    text: string,
    signal: AbortSignal | undefined,
    sourceLanguage: string | undefined,
    ports: VideoSubtitleMemoryTranslatorPorts,
    contextOptions?: VideoTranslateContextOptions,
    cueIndex?: number,
): Promise<string> {
    const subtitleContext = shouldAttachVideoSubtitleContext(ports)
        ? (contextOptions?.subtitleContext ?? buildAdjacentVideoSubtitleContext(ports.getCues(), text, cueIndex))
        : undefined;
    const mergedOptions = mergeVideoContextOptions(subtitleContext, contextOptions);
    return mergedOptions
        ? ports.translate(text, signal, sourceLanguage, mergedOptions)
        : ports.translate(text, signal, sourceLanguage);
}

export function translateVideoSubtitleWithMemory(
    text: string,
    signal: AbortSignal | undefined,
    sourceLanguage: string | undefined,
    ports: VideoSubtitleMemoryTranslatorPorts,
    contextOptions?: VideoTranslateContextOptions,
    cueIndex?: number,
): Promise<string> {
    const targetLanguage = ports.getTargetLanguage();
    if (isVideoSubtitleInTargetLanguage(text, targetLanguage)) return Promise.resolve(text);
    const memoryContext = resolveMemoryLookupContext(ports, sourceLanguage);
    if (!memoryContext) {
        return dispatchSingleWithContext(text, signal, sourceLanguage, ports, contextOptions, cueIndex);
    }
    return lookupVideoMemoryTranslation(text, signal, targetLanguage, memoryContext, ports).then(cached => (
        cached !== undefined
            ? cached
            : dispatchSingleWithContext(text, signal, sourceLanguage, ports, contextOptions, cueIndex)
    ));
}

export async function translateVideoSubtitlesBatchWithMemory(
    texts: readonly string[],
    signal: AbortSignal | undefined,
    sourceLanguage: string | undefined,
    ports: VideoSubtitleMemoryTranslatorPorts,
    contextOptions?: VideoTranslateContextOptions,
    cueIndices?: readonly (number | undefined)[],
    onSegment?: (index: number, translation: string) => void,
): Promise<string[]> {
    if (texts.length === 0) return [];
    const targetLanguage = ports.getTargetLanguage();
    const memoryContext = resolveMemoryLookupContext(ports, sourceLanguage);
    const results = new Array<string>(texts.length);
    const candidateIndexes: number[] = [];
    const candidateTexts: string[] = [];

    for (let index = 0; index < texts.length; index += 1) {
        const text = texts[index]!;
        if (isVideoSubtitleInTargetLanguage(text, targetLanguage)) {
            results[index] = text;
            onSegment?.(index, text);
            continue;
        }
        candidateIndexes.push(index);
        candidateTexts.push(text);
    }

    const pendingIndexes: number[] = [];
    const pendingTexts: string[] = [];
    const pendingCueIndices: Array<number | undefined> | undefined = cueIndices ? [] : undefined;
    if (candidateTexts.length > 0) {
        const memoryHits = memoryContext
            ? await lookupVideoMemoryBatch(candidateTexts, signal, targetLanguage, memoryContext, ports)
            : undefined;
        for (let i = 0; i < candidateIndexes.length; i += 1) {
            const origIndex = candidateIndexes[i]!;
            const cached = memoryHits?.[i];
            if (cached !== undefined) {
                results[origIndex] = cached;
                onSegment?.(origIndex, cached);
                continue;
            }
            pendingIndexes.push(origIndex);
            pendingTexts.push(candidateTexts[i]!);
            pendingCueIndices?.push(cueIndices![origIndex]);
        }
    }

    if (pendingTexts.length === 0) return results;
    const effectiveOptions: VideoTranslateContextOptions = {
        ...contextOptions,
        prefetch: contextOptions?.prefetch ?? true,
    };
    if (pendingTexts.length === 1 || !ports.translateBatch) {
        const translated = await Promise.all(pendingTexts.map(async (text, i) => {
            const value = await dispatchSingleWithContext(text, signal, sourceLanguage, ports, effectiveOptions, pendingCueIndices?.[i]);
            onSegment?.(pendingIndexes[i]!, value);
            return value;
        }));
        pendingIndexes.forEach((originalIndex, resultIndex) => {
            results[originalIndex] = translated[resultIndex]!;
        });
        return results;
    }
    const subtitleContext = shouldAttachVideoSubtitleContext(ports)
        ? (effectiveOptions.subtitleContext ?? buildBatchVideoSubtitleContext(ports.getCues(), pendingTexts, pendingCueIndices))
        : undefined;
    const mergedOptions = mergeVideoContextOptions(subtitleContext, effectiveOptions)!;
    const batchResults = onSegment
        ? await ports.translateBatch(pendingTexts, signal, sourceLanguage, mergedOptions, (subsetIndex, translation) => {
            const origIndex = pendingIndexes[subsetIndex];
            if (origIndex !== undefined) onSegment(origIndex, translation);
        })
        : await ports.translateBatch(pendingTexts, signal, sourceLanguage, mergedOptions);
    if (!Array.isArray(batchResults) || batchResults.length !== pendingTexts.length) {
        throw new Error('批量视频字幕翻译返回数量不匹配');
    }
    pendingIndexes.forEach((originalIndex, resultIndex) => {
        results[originalIndex] = batchResults[resultIndex]!;
    });
    return results;
}

/** 订阅跨标签页个人校订变更以清空视频翻译缓存与空命中短路并触发重渲染；userscript 构建静态裁剪为空操作。 */
export function subscribeVideoReadingMemoryChanges(
    onChanged: () => void,
    subscribe: typeof personalCorrections.subscribe = personalCorrections.subscribe,
    isUserscript = import.meta.env.BROWSER === 'userscript',
): () => void {
    if (isUserscript) return () => undefined;
    const unsubscribe = subscribe(() => {
        invalidateVideoReadingMemoryMissCache();
        onChanged();
    });
    activeMissSubscribers += 1;
    invalidateVideoReadingMemoryMissCache();
    let active = true;
    return () => {
        if (!active) return;
        active = false;
        activeMissSubscribers -= 1;
        invalidateVideoReadingMemoryMissCache();
        unsubscribe();
    };
}

export interface VideoSubtitleCacheTranslatorPorts extends Omit<VideoSubtitleMemoryTranslatorPorts, 'translate' | 'translateBatch'> {
    getSourceLanguage(): string | undefined;
    translate(text: string, signal: AbortSignal, sourceLanguage?: string, contextOptions?: VideoTranslateContextOptions): Promise<string>;
    translateBatch?(
        texts: string[],
        signal: AbortSignal,
        sourceLanguage?: string,
        contextOptions?: VideoTranslateContextOptions,
        onSegment?: (index: number, translation: string) => void,
    ): Promise<string[]>;
}

/** 封装带阅读记忆、相邻上下文与可选批量预取的视频字幕翻译缓存与单句端口。 */
export function createVideoSubtitleTranslator(ports: VideoSubtitleCacheTranslatorPorts): {
    translate(text: string, signal: AbortSignal, sourceLanguage?: string, prefetch?: boolean, cueIndex?: number): Promise<string>;
    cache: VideoTranslationCache;
} {
    const memoryPorts: VideoSubtitleMemoryTranslatorPorts = {
        getHref: ports.getHref,
        getSourceLanguageFallback: ports.getSourceLanguageFallback,
        getTargetLanguage: ports.getTargetLanguage,
        getCues: ports.getCues,
        config: ports.config,
        resolveCorrection: ports.resolveCorrection,
        resolveCorrectionBatch: ports.resolveCorrectionBatch,
        listCorrections: ports.listCorrections,
        ...(ports.serviceId !== undefined ? {serviceId: ports.serviceId} : {}),
        translate: (source, abort, lang, contextOptions) => (
            contextOptions
                ? ports.translate(source, abort!, lang, contextOptions)
                : lang !== undefined
                    ? ports.translate(source, abort!, lang)
                    : ports.translate(source, abort!)
        ),
        ...(ports.translateBatch
            ? {
                translateBatch: (sources, abort, lang, contextOptions, onSegment) => (
                    ports.translateBatch!(sources, abort!, lang, contextOptions, onSegment)
                ),
            }
            : {}),
    };
    const translate = (text: string, signal: AbortSignal, sourceLanguage?: string, prefetch?: boolean, cueIndex?: number) => (
        translateVideoSubtitleWithMemory(text, signal, sourceLanguage, memoryPorts, prefetch === undefined ? undefined : {prefetch}, cueIndex)
    );
    const cache = new VideoTranslationCache(
        (text, signal, prefetch) => translate(text, signal, ports.getSourceLanguage(), prefetch),
        ports.translateBatch
            ? {
                translateBatch: (texts, signal, prefetch, onSegment) => (
                    translateVideoSubtitlesBatchWithMemory(
                        texts, signal, ports.getSourceLanguage(), memoryPorts, {prefetch}, undefined, onSegment,
                    )
                ),
            }
            : undefined,
    );
    return {translate, cache};
}
