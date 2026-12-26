/**
 * @file src/features/image-translation/protocol.ts
 * 文件职责：汇总图片与圈选翻译共用的可取消 OCR 消息契约与选区识别纯契约，避免其他 feature 通过 UI 公共入口加载图片翻译组件。
 * 主要内容：再导出 content 客户端取消发送器、background 操作注册表、Offscreen 操作参数、进度阶段消息常量与类型，以及供圈选单向复用的选区几何、识别结果与 OCR 行组装契约。
 * 模块边界：本文件只声明跨 feature 的协议出口，不挂载 UI、不注册 runtime listener，也不直接运行 OCR Worker 或反向导入 area-translation。
 */
export {
    createImageOperationRegistry,
    type ImageOperationOptions,
} from './background/handlers';
export {
    createImageMirrorStateSync,
    type ImageOffscreenAdapterOptions,
    type ImageOffscreenOperationOptions,
} from './background/offscreenAdapter';
export {
    sendCancellableImageOperation,
    type ImageExtensionOperationOptions,
} from './runtime/content/client';
export {
    IMAGE_PROGRESS_MESSAGE_TYPE,
    type ImageTranslationStage,
} from './progress';
export {
    areaRectToImageCrop,
    assembleAreaOcrLines,
    type AreaOcrLine,
    type AreaOcrParagraphRegion,
    type AreaRecognitionResult,
    type AreaRect,
    type AreaTranslationSelection,
    type AssembleAreaOcrOptions,
    type ImageCropRect,
} from './core/areaContract';
