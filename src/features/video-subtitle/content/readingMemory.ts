/**
 * @file src/features/video-subtitle/content/readingMemory.ts
 * 文件职责：为视频字幕运行时封装个人阅读记忆预查与相邻 cue 字幕上下文构建逻辑。
 * 主要内容：基于当前视频时间轴构造有界相邻 cue 参考（复用 core/translation/subtitleContext），在调用 provider 前按规范视频材料 ID 命中个人校订（绝不写入公共缓存），并提供向后兼容的 translateVideoText 参数透传。
 * 模块边界：只消费传入的时间轴、配置与翻译端口，不管理播放器 DOM、菜单或字幕绘制生命周期。
 */
import type {Config} from '@/src/core/config/model';
import {buildSubtitleContext} from '@/src/core/translation/subtitleContext';
import {personalCorrections} from '@/src/services/personal-corrections/public';
import {isReadingMemoryEnabled, resolvePersonalCorrection} from '@/src/services/reading-memory/public';
import type {VideoTranslateContextOptions} from '@/src/services/translation/client';
import {getVideoMaterialId} from './learningSource';
import {isVideoSubtitleInTargetLanguage} from './subtitleLanguage';
import {normalizeVideoCaptionText} from './subtitleLogic';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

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
    const currentIndex = cues.findIndex(cue => normalizeVideoCaptionText(cue.text) === normalized);
    if (currentIndex < 0) return undefined;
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
    const materialId = getVideoMaterialId(ports.getHref());
    const canLookup = Boolean(materialId) && (Boolean(ports.resolveCorrection) || !ports.config || isReadingMemoryEnabled(ports.config));
    if (!canLookup) return dispatchProvider();
    const lookup = ports.resolveCorrection ?? resolvePersonalCorrection;
    return lookup({
        source: text,
        sourceLanguage: sourceLanguage || ports.getSourceLanguageFallback() || 'auto',
        targetLanguage,
        context: '',
        materialId: materialId!,
    }, {
        signal,
        ...(ports.config ? {enabled: () => isReadingMemoryEnabled(ports.config!)} : {}),
    }).then(match => match?.exact?.translation || dispatchProvider());
}

/** 订阅跨标签页个人校订变更以清空视频翻译缓存并触发重渲染；userscript 构建静态裁剪为空操作。 */
export function subscribeVideoReadingMemoryChanges(
    onChanged: () => void,
    subscribe: typeof personalCorrections.subscribe = personalCorrections.subscribe,
    isUserscript = import.meta.env.BROWSER === 'userscript',
): () => void {
    if (isUserscript) return () => undefined;
    return subscribe(onChanged);
}
