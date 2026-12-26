/**
 * @file src/features/area-translation/types.ts
 * 文件职责：声明圈选翻译的本地识别模式、告警字面量与独立文本结果，供后台、内容页和 Offscreen 共享静态契约。
 * 主要内容：复用 image-translation 协议中规范的 AreaRecognitionResult，并扩展出保留原文、译文、可选校正文、明确模式提示及本次服务模型快照的 AreaTranslationResult 类型。
 * 模块边界：该文件仅包含 TypeScript 类型，不执行校验、OCR、网络请求或 UI 渲染；跨 feature 仅单向引用 image-translation/protocol。
 */
import type {AreaRecognitionResult} from '@/src/features/image-translation/protocol';

export type {AreaRecognitionResult};
export type AreaTranslationMode = 'standard' | 'ai';
export type AreaTranslationWarning = 'standard-quality' | 'ai-text-only';
export interface AreaTranslationResult extends AreaRecognitionResult {
    /** 本次请求冻结的公开服务信息；不包含端点或凭据。 */
    service: string;
    serviceName: string;
    /** 非模型服务为空字符串。 */
    model: string;
    sourceText: string;
    translatedText: string;
    correctedText?: string;
    mode: AreaTranslationMode;
    warnings: AreaTranslationWarning[];
}
