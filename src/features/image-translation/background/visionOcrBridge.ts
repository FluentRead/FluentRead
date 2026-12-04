/**
 * @file src/features/image-translation/background/visionOcrBridge.ts
 * 文件职责：在后台组合层桥接可插拔识别管线与 FluentRead 既有视觉大模型翻译传输能力，使韩语/俄语/阿拉伯语/希伯来语及显式 AI 视觉识图请求可端到端实时运行。
 * 主要内容：基于 `resolveModelVisionCapability` 判断当前配置的图片翻译服务与模型是否具备视觉输入能力；通过 `createTextRecognitionRegistry` 与 `createVisionLlmOcrProvider` 复用共享 `attachTranslationImageInput` 请求快照执行无译文转录并解析为标准 `OcrLine[]`；在未配置支持视觉的模型时给出明确可执行引导错误。
 * 模块边界：仅通过注入的服务配置与翻译传输端口运行，不直接访问 browser.storage、Offscreen 文档或具体厂商 HTTP 协议。
 */
import {resolveModelVisionCapability, type ModelVisionOverrides} from '@/src/core/config/vision';
import {
    attachTranslationImageInput,
    attachTranslationRequestControl,
    markTranslationRemainingBudget,
} from '@/src/services/translation/requestSnapshot';
import type {TranslationRequestMessage} from '@/src/services/translation/types';
import {
    createTextRecognitionRegistry,
    createVisionLlmOcrProvider,
    type ImageRecognitionProfile,
    type TextRecognitionResult,
} from '../services/recognitionPipeline';

export interface VisionOcrBridgeDependencies {
    readonly getService: () => string;
    readonly getModel: (service: string) => string;
    readonly getModelVisionOverrides?: () => ModelVisionOverrides | undefined;
    readonly translateWithImage: (request: TranslationRequestMessage) => Promise<string | string[]>;
}

export interface VisionOcrBridgeRequest {
    readonly sourceLanguage: string;
    readonly profile: ImageRecognitionProfile;
    readonly width: number;
    readonly height: number;
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
    readonly requestId: string;
}

export interface VisionOcrBridge {
    isVisionAvailable(): boolean;
    recognize(image: string, options: VisionOcrBridgeRequest): Promise<TextRecognitionResult>;
}

/** 创建后台 AI 视觉识图桥接器：实时校验当前服务模型视觉能力并通过共享图片翻译链路执行结构化识别。 */
export function createVisionLlmOcrBridge(dependencies: VisionOcrBridgeDependencies): VisionOcrBridge {
    const isVisionAvailable = (): boolean => {
        const service = dependencies.getService();
        const model = dependencies.getModel(service);
        return resolveModelVisionCapability(service, model, dependencies.getModelVisionOverrides?.()) === 'supported';
    };

    const recognize = async (image: string, options: VisionOcrBridgeRequest): Promise<TextRecognitionResult> => {
        const service = dependencies.getService();
        const model = dependencies.getModel(service);
        const registry = createTextRecognitionRegistry([
            createVisionLlmOcrProvider(
                async ({image: dataUrl, prompt, sourceLanguage, signal}) => {
                    const request = attachTranslationImageInput(
                        attachTranslationRequestControl(
                            markTranslationRemainingBudget({
                                origin: prompt,
                                sourceLanguage,
                                targetLanguage: sourceLanguage === 'auto' ? 'en' : sourceLanguage,
                                serviceOverride: service,
                                modelOverride: model,
                                thinkingOverride: false,
                                enableAIContext: false,
                                pageContext: '',
                                context: '',
                                glossaryIds: [],
                                useCache: false,
                                requestTimeoutMs: Math.max(1, options.timeoutMs),
                            }),
                            {signal: signal ?? new AbortController().signal, ownershipKey: `image-vision:${options.requestId}`},
                        ),
                        dataUrl,
                    );
                    const raw = await dependencies.translateWithImage(request);
                    if (typeof raw !== 'string') {
                        throw new Error('AI 视觉模型未返回有效文本');
                    }
                    return raw;
                },
                {isConfigured: isVisionAvailable},
            ),
        ]);

        return registry.recognize(image, {
            sourceLanguage: options.sourceLanguage,
            profile: options.profile,
            width: options.width,
            height: options.height,
            signal: options.signal,
            preferVision: true,
        });
    };

    return {isVisionAvailable, recognize};
}
