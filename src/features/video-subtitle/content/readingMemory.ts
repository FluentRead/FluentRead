/**
 * @file src/features/video-subtitle/content/readingMemory.ts
 * 文件职责：为视频字幕运行时封装个人阅读记忆预查与相邻 cue 字幕上下文构建逻辑。
 * 主要内容：基于 WeakMap 时间轴索引以 O(1) 构建有界相邻 cue 参考（复用 core/translation/subtitleContext）；先判断阅读记忆启用状态再按末次 href 记忆化规范视频材料 ID（避免逐 cue 重复 SHA-256），并对已确认未命中的条目维护仅存 SHA-256 摘要（零明文）的材料级空命中短路缓存，在个人校订变更广播时即时清空失效。
 * 模块边界：只消费传入的时间轴、配置与翻译端口，不管理播放器 DOM、菜单或字幕绘制生命周期。
 */
import type {Config} from '@/src/core/config/model';
import {buildSubtitleContext} from '@/src/core/translation/subtitleContext';
import {personalCorrections} from '@/src/services/personal-corrections/public';
import {isReadingMemoryEnabled, resolvePersonalCorrection} from '@/src/services/reading-memory/public';
import type {VideoTranslateContextOptions} from '@/src/services/translation/client';
import {sha256Hex} from '@/src/shared/function/sha256';
import {getVideoMaterialId} from './learningSource';
import {isVideoSubtitleInTargetLanguage} from './subtitleLanguage';
import {normalizeVideoCaptionText} from './subtitleLogic';
import {VideoTranslationCache} from './translationCache';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

const cueIndexByTimeline = new WeakMap<readonly VideoSubtitleCue[], Map<string, number>>();
let lastVideoHref: string | undefined;
let lastVideoMaterialId: string | null = null;
const MAX_MISS_MATERIALS = 16;
const MAX_MISS_HASHES_PER_MATERIAL = 512;
const materialMissHashes = new Map<string, Set<string>>();
let missCacheGeneration = 0;
let activeMissSubscribers = 0;

function getCueIndexMap(cues: readonly VideoSubtitleCue[]): Map<string, number> {
    let indexMap = cueIndexByTimeline.get(cues);
    if (!indexMap) {
        indexMap = new Map<string, number>();
        for (let index = 0; index < cues.length; index += 1) {
            const key = normalizeVideoCaptionText(cues[index]!.text);
            if (!indexMap.has(key)) indexMap.set(key, index);
        }
        cueIndexByTimeline.set(cues, indexMap);
    }
    return indexMap;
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
    return materialMissHashes.get(materialId)?.has(digest) === true;
}

function recordVideoMiss(materialId: string, digest: string): void {
    let set = materialMissHashes.get(materialId);
    if (!set) {
        if (materialMissHashes.size >= MAX_MISS_MATERIALS) {
            materialMissHashes.clear();
        }
        set = new Set<string>();
        materialMissHashes.set(materialId, set);
    } else if (set.size >= MAX_MISS_HASHES_PER_MATERIAL) {
        set.clear();
    }
    set.add(digest);
}

function invalidateVideoReadingMemoryMissCache(): void {
    missCacheGeneration += 1;
    materialMissHashes.clear();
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
): string | undefined {
    if (cues.length <= 1 || sources.length === 0) return undefined;
    const indexMap = getCueIndexMap(cues);
    const matchedIndexes: number[] = [];
    const seen = new Set<number>();
    for (const source of sources) {
        const index = indexMap.get(normalizeVideoCaptionText(source));
        if (index === undefined || seen.has(index)) continue;
        seen.add(index);
        matchedIndexes.push(index);
    }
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

export function buildAdjacentVideoSubtitleContext(cues: readonly VideoSubtitleCue[], source: string): string | undefined {
    return buildBatchVideoSubtitleContext(cues, [source]);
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
    ): Promise<string[]>;
    config?: Pick<Config, 'on' | 'personalCorrectionsEnabled'>;
    resolveCorrection?: typeof resolvePersonalCorrection;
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
    const memoryEnabled = Boolean(ports.resolveCorrection) || !ports.config || isReadingMemoryEnabled(ports.config);
    if (!memoryEnabled) return null;
    const materialId = getMemoizedVideoMaterialId(ports.getHref());
    if (!materialId) return null;
    return {
        materialId,
        resolvedSourceLanguage: sourceLanguage || ports.getSourceLanguageFallback() || 'auto',
    };
}

async function lookupVideoMemoryTranslation(
    text: string,
    signal: AbortSignal | undefined,
    targetLanguage: string,
    memoryContext: {materialId: string; resolvedSourceLanguage: string},
    ports: VideoSubtitleMemoryTranslatorPorts,
): Promise<string | undefined> {
    const canUseMissCache = activeMissSubscribers > 0;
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
    if (canUseMissCache && activeMissSubscribers > 0 && match !== undefined && !signal?.aborted && generation === missCacheGeneration) {
        recordVideoMiss(memoryContext.materialId, digest);
    }
    return undefined;
}

function dispatchSingleWithContext(
    text: string,
    signal: AbortSignal | undefined,
    sourceLanguage: string | undefined,
    ports: VideoSubtitleMemoryTranslatorPorts,
    contextOptions?: VideoTranslateContextOptions,
): Promise<string> {
    const subtitleContext = contextOptions?.subtitleContext ?? buildAdjacentVideoSubtitleContext(ports.getCues(), text);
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
): Promise<string> {
    const targetLanguage = ports.getTargetLanguage();
    if (isVideoSubtitleInTargetLanguage(text, targetLanguage)) return Promise.resolve(text);
    const memoryContext = resolveMemoryLookupContext(ports, sourceLanguage);
    if (!memoryContext) {
        return dispatchSingleWithContext(text, signal, sourceLanguage, ports, contextOptions);
    }
    return lookupVideoMemoryTranslation(text, signal, targetLanguage, memoryContext, ports).then(cached => (
        cached !== undefined
            ? cached
            : dispatchSingleWithContext(text, signal, sourceLanguage, ports, contextOptions)
    ));
}

export async function translateVideoSubtitlesBatchWithMemory(
    texts: readonly string[],
    signal: AbortSignal | undefined,
    sourceLanguage: string | undefined,
    ports: VideoSubtitleMemoryTranslatorPorts,
    contextOptions?: VideoTranslateContextOptions,
): Promise<string[]> {
    if (texts.length === 0) return [];
    const targetLanguage = ports.getTargetLanguage();
    const memoryContext = resolveMemoryLookupContext(ports, sourceLanguage);
    const results = new Array<string>(texts.length);
    const pendingIndexes: number[] = [];
    const pendingTexts: string[] = [];

    for (let index = 0; index < texts.length; index += 1) {
        const text = texts[index]!;
        if (isVideoSubtitleInTargetLanguage(text, targetLanguage)) {
            results[index] = text;
            continue;
        }
        if (memoryContext) {
            const cached = await lookupVideoMemoryTranslation(text, signal, targetLanguage, memoryContext, ports);
            if (cached !== undefined) {
                results[index] = cached;
                continue;
            }
        }
        pendingIndexes.push(index);
        pendingTexts.push(text);
    }

    if (pendingTexts.length === 0) return results;
    const effectiveOptions: VideoTranslateContextOptions = {
        ...contextOptions,
        prefetch: contextOptions?.prefetch ?? true,
    };
    if (pendingTexts.length === 1 || !ports.translateBatch) {
        const translated = await Promise.all(pendingTexts.map(text => (
            dispatchSingleWithContext(text, signal, sourceLanguage, ports, effectiveOptions)
        )));
        pendingIndexes.forEach((originalIndex, resultIndex) => {
            results[originalIndex] = translated[resultIndex]!;
        });
        return results;
    }
    const subtitleContext = effectiveOptions.subtitleContext ?? buildBatchVideoSubtitleContext(ports.getCues(), pendingTexts);
    const mergedOptions = mergeVideoContextOptions(subtitleContext, effectiveOptions)!;
    const batchResults = await ports.translateBatch(pendingTexts, signal, sourceLanguage, mergedOptions);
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
    translateBatch?(texts: string[], signal: AbortSignal, sourceLanguage?: string, contextOptions?: VideoTranslateContextOptions): Promise<string[]>;
}

/** 封装带阅读记忆、相邻上下文与可选批量预取的视频字幕翻译缓存与单句端口。 */
export function createVideoSubtitleTranslator(ports: VideoSubtitleCacheTranslatorPorts): {
    translate(text: string, signal: AbortSignal, sourceLanguage?: string, prefetch?: boolean): Promise<string>;
    cache: VideoTranslationCache;
} {
    const memoryPorts: VideoSubtitleMemoryTranslatorPorts = {
        getHref: ports.getHref,
        getSourceLanguageFallback: ports.getSourceLanguageFallback,
        getTargetLanguage: ports.getTargetLanguage,
        getCues: ports.getCues,
        config: ports.config,
        resolveCorrection: ports.resolveCorrection,
        translate: (source, abort, lang, contextOptions) => (
            contextOptions
                ? ports.translate(source, abort!, lang, contextOptions)
                : lang !== undefined
                    ? ports.translate(source, abort!, lang)
                    : ports.translate(source, abort!)
        ),
        ...(ports.translateBatch
            ? {translateBatch: (sources, abort, lang, contextOptions) => ports.translateBatch!(sources, abort!, lang, contextOptions)}
            : {}),
    };
    const translate = (text: string, signal: AbortSignal, sourceLanguage?: string, prefetch?: boolean) => (
        translateVideoSubtitleWithMemory(text, signal, sourceLanguage, memoryPorts, prefetch === undefined ? undefined : {prefetch})
    );
    const cache = new VideoTranslationCache(
        (text, signal, prefetch) => translate(text, signal, ports.getSourceLanguage(), prefetch),
        ports.translateBatch
            ? {translateBatch: (texts, signal, prefetch) => translateVideoSubtitlesBatchWithMemory(texts, signal, ports.getSourceLanguage(), memoryPorts, {prefetch})}
            : undefined,
    );
    return {translate, cache};
}
