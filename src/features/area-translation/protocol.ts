/**
 * @file src/features/area-translation/protocol.ts
 * 文件职责：定义圈选翻译独立的截图识别和文本结果协议，供内容页、后台与 Offscreen 共用。
 * 主要内容：从 image-translation 单向协议再导出选区几何、识别结果与 OCR 行组装契约，并导出包含译文、模式与独立 AI 校正文的圈选结果类型。
 * 模块边界：协议不挂载 UI、不读取配置、不执行网络或识别；跨 feature 依赖严格保持 area-translation -> image-translation/protocol 单向 DAG。
 */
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
} from '@/src/features/image-translation/protocol';
export type {AreaTranslationMode, AreaTranslationResult} from './types';
