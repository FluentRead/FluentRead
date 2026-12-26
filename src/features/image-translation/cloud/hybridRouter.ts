/**
 * @file src/features/image-translation/cloud/hybridRouter.ts
 * 文件职责：实现 Option A 图片翻译混合智能路由（local / hybrid / vision），在本地 PaddleOCR 与云端 AI 视觉模型之间做出确定性分层决策。
 * 主要内容：根据引擎模式、视觉模型就绪状态、隐私授权、源/目标语言（复用 ocrLanguages 的韩/俄/阿/希伯来语守卫）、运行时 WASM 线程能力（Firefox 等单线程受限场景）以及图像复杂度线索（密集文档、图表、徽标密集、低置信度 OCR 回退）返回 tier 与结构化 reason。
 * 模块边界：本模块为无副作用纯决策函数，不发起网络请求、不读取存储或配置单例，也不导入 app、area-translation 或 ONNX 运行时二进制。
 */
import {localWasmThreads} from '@/src/shared/onnx/resources';
import {getUnsupportedLocalOcrLanguageLabel} from '../ocrLanguages';

export type ImageOcrEngineMode = 'paddle' | 'hybrid' | 'vision';
export type HybridRoutingTier = 'local' | 'vision';

export type HybridRoutingReason =
    | 'mode-paddle'
    | 'mode-vision'
    | 'vision-unavailable'
    | 'privacy-blocked'
    | 'unsupported-local-script'
    | 'low-confidence-fallback'
    | 'dense-document'
    | 'diagram'
    | 'logo-heavy'
    | 'thread-constrained'
    | 'local-default';

export interface ImageComplexityHints {
    readonly denseDocument?: boolean;
    readonly isDiagram?: boolean;
    readonly logoHeavy?: boolean;
    readonly lowConfidenceOcr?: boolean;
    readonly ocrConfidence?: number;
}

export interface HybridRouteInput {
    readonly mode: ImageOcrEngineMode;
    readonly visionReady: boolean;
    readonly privacyAllowed: boolean;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly wasmThreads?: number;
    readonly crossOriginIsolated?: boolean;
    readonly complexity?: ImageComplexityHints;
    readonly lowConfidenceThreshold?: number;
}

export interface HybridRouteDecision {
    readonly tier: HybridRoutingTier;
    readonly reason: HybridRoutingReason;
}

export const DEFAULT_LOW_CONFIDENCE_THRESHOLD = 0.72;

/** 按 Option A 策略在本地 PaddleOCR 与云端 AI 视觉模型之间选择执行层级与原因。 */
export function routeImageTranslationTier(input: HybridRouteInput): HybridRouteDecision {
    if (input.mode === 'paddle') {
        return {tier: 'local', reason: 'mode-paddle'};
    }
    if (!input.visionReady) {
        return {tier: 'local', reason: 'vision-unavailable'};
    }
    if (!input.privacyAllowed) {
        return {tier: 'local', reason: 'privacy-blocked'};
    }
    if (input.mode === 'vision') {
        return {tier: 'vision', reason: 'mode-vision'};
    }

    if (getUnsupportedLocalOcrLanguageLabel(input.sourceLanguage)) {
        return {tier: 'vision', reason: 'unsupported-local-script'};
    }

    const threshold = input.lowConfidenceThreshold ?? DEFAULT_LOW_CONFIDENCE_THRESHOLD;
    const complexity = input.complexity;
    if (
        complexity?.lowConfidenceOcr === true
        || (typeof complexity?.ocrConfidence === 'number'
            && Number.isFinite(complexity.ocrConfidence)
            && complexity.ocrConfidence < threshold)
    ) {
        return {tier: 'vision', reason: 'low-confidence-fallback'};
    }
    if (complexity?.denseDocument === true) {
        return {tier: 'vision', reason: 'dense-document'};
    }
    if (complexity?.isDiagram === true) {
        return {tier: 'vision', reason: 'diagram'};
    }
    if (complexity?.logoHeavy === true) {
        return {tier: 'vision', reason: 'logo-heavy'};
    }

    const threads = input.wasmThreads ?? localWasmThreads();
    if (threads <= 1 || input.crossOriginIsolated === false) {
        return {tier: 'vision', reason: 'thread-constrained'};
    }

    return {tier: 'local', reason: 'local-default'};
}
