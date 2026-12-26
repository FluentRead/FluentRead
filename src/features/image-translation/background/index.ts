/**
 * @file src/features/image-translation/background/index.ts
 * 文件职责：汇总图片翻译后台所需的消息处理器、OCR 语言状态仓库、Offscreen 传输适配器与统一云端视觉引擎，为 background composition root 提供单一稳定引用路径。
 * 主要内容：完整再导出 handlers 与 ocrLanguageRepository，并按需再导出 offscreenAdapter、visionOcrBridge、cloud/visionEngine 与 encodeVisionUploadJpeg，收口 app/background 对内部子模块的深层导入。
 * 模块边界：这里只建立公共出口，不注册 browser.runtime 监听或创建全局实例，也不反向导入 app 或 area-translation；具体副作用必须通过注入边界组装。
 */
export * from './handlers';
export * from './ocrLanguageRepository';
export {
    createImageMirrorStateSync,
    createImageSourceVerifier,
    createImageTranslationOffscreenAdapter,
    imageTranslationOffscreenAdapter,
    imageTranslationProgressTransport,
    imageTranslationSourceTransport,
    type ImageOffscreenAdapterOptions,
    type ImageOffscreenOperationOptions,
    type OffscreenImageTranslationOutput,
} from './offscreenAdapter';
export {
    createIndexedDbVisionCache,
    createVisionLlmOcrBridge,
    VISION_CACHE_DB_NAME,
    VISION_CACHE_STORE_NAME,
    type VisionIndexedDbCacheOptions,
    type VisionOcrBridge,
    type VisionOcrBridgeDependencies,
    type VisionOcrBridgeRequest,
    type VisionStructuredTranslateRequest,
} from './visionOcrBridge';
export {
    buildVisionCacheKey,
    computeVisionImageHash,
    createUnifiedVisionEngine,
    DEFAULT_VISION_JPEG_QUALITY,
    DEFAULT_VISION_MAX_SIDE,
    DEFAULT_VISION_TIMEOUT_MS,
    type ScaledVisionRegion,
    type UnifiedVisionEngine,
    type VisionCacheEntry,
    type VisionCacheKeyInput,
    type VisionCachePort,
    type VisionEncodedImage,
    type VisionEngineDependencies,
    type VisionEngineRequest,
    type VisionEngineResult,
    type VisionImageEncodeOptions,
    type VisionImageEncodePort,
} from '../cloud/visionEngine';
export {encodeVisionUploadJpeg} from '../rendering/imageIo';
