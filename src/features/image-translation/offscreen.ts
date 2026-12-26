/**
 * @file src/features/image-translation/offscreen.ts
 * 文件职责：为扩展 Offscreen 文档与文档翻译运行时提供图片翻译离屏能力的单一公开门面，收口对内部子目录模块的深层引用。
 * 主要内容：再导出远程图片读取、OCR 语言包与文档识别运行时、离屏整图/圈选/预识别重绘入口、漫画模型生命周期与推理客户端、统一背景修补管线、PDF 插图重绘入口，以及 Hybrid-B 路由与归一化框缩放辅助工具。
 * 模块边界：仅作为静态与动态重导出门面，不监听 runtime 消息、不持有 Worker 或全局状态，也不反向导入 app 或 area-translation。
 */
export {
    fetchImageInOffscreen,
} from './core/remoteImage';
export {
    downloadImageOcrLanguages,
    removeImageOcrLanguages,
    disposeImageOcrWorker,
    recognizeDocumentImage,
} from './ocr/ocrRuntime';
export {
    configureImageOffscreenBackgroundRuntime,
    cropAreaInOffscreen,
    renderPreRecognizedImageInOffscreen,
    translateAreaInOffscreen,
    translateImageInOffscreen,
    type PreRecognizedImageRegionInput,
    type RenderPreRecognizedImageInput,
} from './runtime/offscreen/offscreenRuntime';
export {mangaOcrModelStatus} from './runtime/offscreen/mangaOcrAssets';
export {mangaInferenceClient} from './runtime/offscreen/mangaInferenceClient';
export {
    removeMangaModels,
    removeMangaModelAsset,
    disposeMangaModels,
} from './runtime/offscreen/mangaModelLifecycle';
export {runUnifiedBackgroundRepairSync} from './inpainting/pipeline';
export {
    renderTranslatedDocumentFigure,
    rerenderDocumentFigureLines,
    type DocumentFigureRenderedLine,
} from './runtime/offscreen/documentFigureRender';
export {
    routeImageTranslationTier,
    type ImageOcrEngineMode,
} from './cloud/hybridRouter';
export {scaleNormalizedBox} from './cloud/visionParser';
export {getUnsupportedLocalOcrLanguageLabel} from './ocrLanguages';
