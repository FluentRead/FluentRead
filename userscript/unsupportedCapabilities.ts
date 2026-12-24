/** 构建期空适配器：明确隔离必须依赖扩展专属 API 的功能。 */
export function mountAreaTranslator(): undefined {
    return undefined;
}

export function unmountAreaTranslator(): void {}

export function isAreaTranslatorMounted(): boolean {
    return false;
}

export function mountImageTranslator(): void {}

export function unmountImageTranslator(): void {}

/** 再次遇见只在扩展中挂载，油猴构建不包含扫描器和浮层。 */
export function mountVocabularyReencounter(): void {}
export function unmountVocabularyReencounter(): void {}
export function mountCommandPalette(): void {}
export function unmountCommandPalette(): void {}
export function isCommandPaletteMounted(): boolean { return false; }
export async function openCommandPalette(): Promise<void> {}
export function closeCommandPalette(): void {}
export function installWholePageTranslateHotkey(): void {}
export function isWholePageTranslateBarMounted(): boolean { return false; }
export function mountWholePageTranslateBar(): void {}
export function unmountWholePageTranslateBar(): void {}
export function triggerWholePageReplaceTranslation(): boolean { return false; }
export function getWholePageTranslateBarState() {
    return {visible: false, modeActive: false, modeSessionId: null, viewMode: 'original', targetLanguage: 'zh-Hans', dismissedSessionId: null, fullPageActive: false, activeSessionId: 0};
}
export function resetWholePageBarState(): void {}

/** 个人校订需要扩展后台串行写入；复用空适配器以隔离管理面板与内容监听器。 */
export {
    mountVocabularyReencounter as mountPersonalCorrections,
    unmountVocabularyReencounter as unmountPersonalCorrections,
};

export function mountVideoSubtitleTranslation(): () => void {
    return () => undefined;
}

/** Userscript 不注入 YouTube/X MAIN-world bridge，因此始终关闭扩展专属字幕 runtime。 */
export function isSupportedVideoPage(): boolean {
    return false;
}

export function getActiveVideoSubtitleModeController(): null {
    return null;
}

export function videoSubtitleModeLabelKey(): string {
    return 'video.modeOff';
}

export function toggleContextMenuImage(): boolean { return false; }

/** Userscript 没有原生右键菜单，圈选翻译入口始终不可用。 */
export function startAreaTranslationFromContextMenu(): boolean { return false; }

// 设置组件使用自己的 UI 公开入口；这里只保留配置状态与扩展能力的空运行契约。
export {IMAGE_OCR_LANGUAGE_STATE_KEY, normalizeImageOcrLanguageCodes} from '@/src/features/image-translation/ocrLanguages';
export const prepareImageOcrLanguages = async (): Promise<void> => undefined;

export {
    VIDEO_LOCAL_TRANSCRIPTION_MODELS,
    VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY,
    VIDEO_LOCAL_TRANSCRIPTION_STATE_MESSAGE,
    VIDEO_LOCAL_TRANSCRIPTION_RECOMMENDED_MODEL,
    normalizeVideoLocalTranscriptionModels,
} from '@/src/features/video-subtitle/transcription';
export type {VideoLocalTranscriptionModel} from '@/src/features/video-subtitle/transcription';
export {
    VIDEO_AI_SUBTITLE_CACHE_CLEAR_MESSAGE,
    VIDEO_AI_SUBTITLE_CACHE_STATS_MESSAGE,
} from '@/src/features/video-subtitle/transcriptionCache';

/** 油猴没有扩展 OCR/offscreen 能力，悬浮球漫画入口始终不可用。 */
export function toggleMangaTranslation(): boolean { return false; }

/** 油猴不包含文档阅读器与 ArXiv LaTeX 论文浮层，构建期隔离 defuddle / turndown / mathml-to-latex。 */
export async function captureReaderArticle(): Promise<null> { return null; }
export function mountArxivHtmlPaperOverlay(): () => void { return () => undefined; }
export function extractArxivHtmlPaperIndex() { return {formulas: new Map(), citations: new Map(), acronyms: new Map(), bibliography: new Map()}; }
export function extractLatexFromMathElement(): string { return ''; }
export async function loadReadablePageExtractor(): Promise<null> { return null; }
export function setMangaPeekOriginal(_peeking?: boolean): void {}
export function openMangaEntry(): boolean { return false; }
export function openMangaReading(_event: MouseEvent): boolean { return false; }
export function subscribeMangaReading(listener:(open:boolean)=>void):()=>void {listener(false);return ()=>undefined;}
export function isMangaReaderPage(): boolean { return false; }
export function isImageTranslatorNeeded(): boolean { return false; }
export function isImageTranslatorMounted(): boolean { return false; }
export async function mountMangaEntry(): Promise<void> {}
export function unmountMangaEntry(): void {}
export function subscribeMangaTranslation(listener: (status: {available: boolean; active: boolean; pending: boolean; errors: number}) => void): () => void {
    listener({available: false, active: false, pending: false, errors: 0});
    return () => undefined;
}
export function connectMangaTranslationSource(): () => void { return () => undefined; }
export function publishMangaReadingState(): void {}
export function registerMangaEntryOpeners(): void {}
