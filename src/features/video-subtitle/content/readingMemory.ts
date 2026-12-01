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

export function buildAdjacentVideoSubtitleContext(cues: readonly VideoSubtitleCue[], source: string): string | undefined {
    if (cues.length <= 1) return undefined;
    const normalized = normalizeVideoCaptionText(source);
    const currentIndex = getCueIndexMap(cues).get(normalized);
    if (currentIndex === undefined) return undefined;
    const start = Math.max(0, currentIndex - 6);
    const end = Math.min(cues.length, currentIndex + 7);
    const windowCues = cues.slice(start, end).map((cue, offset) => ({
        id: start + offset,
        source: cue.text,
        timeStart: formatCueTime(cue.startMs),
        timeEnd: formatCueTime(cue.startMs + Math.max(1000, cue.durationMs)),
    }));
    const positions = new Map(windowCues.map((cue, offset) => [cue.id, offset]));
    const targetCue = windowCues[currentIndex - start]!;
    return buildSubtitleContext(windowCues, [targetCue], positions);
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
    config?: Pick<Config, 'on' | 'personalCorrectionsEnabled'>;
    resolveCorrection?: typeof resolvePersonalCorrection;
}

export function translateVideoSubtitleWithMemory(
    text: string,
    signal: AbortSignal | undefined,
    sourceLanguage: string | undefined,
    ports: VideoSubtitleMemoryTranslatorPorts,
): Promise<string> {
    const targetLanguage = ports.getTargetLanguage();
    if (isVideoSubtitleInTargetLanguage(text, targetLanguage)) return Promise.resolve(text);
    const dispatchProvider = (): Promise<string> => {
        const subtitleContext = buildAdjacentVideoSubtitleContext(ports.getCues(), text);
        return subtitleContext
            ? ports.translate(text, signal, sourceLanguage, {subtitleContext})
            : ports.translate(text, signal, sourceLanguage);
    };
    if (import.meta.env.BROWSER === 'userscript') return dispatchProvider();
    const memoryEnabled = Boolean(ports.resolveCorrection) || !ports.config || isReadingMemoryEnabled(ports.config);
    if (!memoryEnabled) return dispatchProvider();
    const materialId = getMemoizedVideoMaterialId(ports.getHref());
    if (!materialId) return dispatchProvider();
    const resolvedSourceLanguage = sourceLanguage || ports.getSourceLanguageFallback() || 'auto';
    const canUseMissCache = activeMissSubscribers > 0;
    const digest = canUseMissCache ? videoMissDigest(resolvedSourceLanguage, targetLanguage, text) : '';
    if (canUseMissCache && hasRecordedVideoMiss(materialId, digest)) return dispatchProvider();
    const generation = missCacheGeneration;
    const lookup = ports.resolveCorrection ?? resolvePersonalCorrection;
    return lookup({
        source: text,
        sourceLanguage: resolvedSourceLanguage,
        targetLanguage,
        context: '',
        materialId,
    }, {
        signal,
        ...(ports.config ? {enabled: () => isReadingMemoryEnabled(ports.config!)} : {}),
    }).then(match => {
        if (match?.exact?.translation) return match.exact.translation;
        if (canUseMissCache && activeMissSubscribers > 0 && match !== undefined && !signal?.aborted && generation === missCacheGeneration) {
            recordVideoMiss(materialId, digest);
        }
        return dispatchProvider();
    });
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
