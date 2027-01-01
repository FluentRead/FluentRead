/**
 * @file src/features/image-translation/ocr/recognitionPipeline.ts
 * 文件职责：提供可插拔的阶段式图片与扫描文档文字识别管线（预处理 → 识别供应商注册表 → 区域分组策略），统一路由本地 PaddleOCR 与 AI 视觉识图（Vision LLM）。
 * 主要内容：定义 `TextRecognitionProvider`、`TextRecognitionRegistry` 与 `RegionGroupingRegistry` 契约；提供默认 `createPaddleOcrProvider`（自动识别本地词典覆盖语系，拒识韩/俄/阿/希伯来语并交给下游视觉供应商）与 `createVisionLlmOcrProvider`（复用扩展视觉大模型能力，支持结构化 JSON 文本框与纯文本多行回退解析，并为文档场景补齐 baseline/fontSize）；提供 `createRegionGroupingRegistry` 以可插拔方式按场景切换网页合段、漫画气泡或扫描文档行直通。
 * 模块边界：本模块通过依赖注入接收底层 OCR/Vision 传输端口，不直接发起网络请求、不读取全局配置、不操作 DOM 或 Offscreen 消息总线。
 */
import type {OcrLine} from '@/src/shared/image/types';
import {getUnsupportedLocalOcrLanguageLabel} from '../ocrLanguages';
import {groupImageParagraphs, type ImageTextRegion} from '../paragraphs';
import {estimateDocumentLineMetrics, type DocumentOcrLayout} from './documentOcrPostProcess';

export type ImageRecognitionProfile = 'image' | 'manga' | 'area' | 'document' | 'document-sparse';

export interface ImageRecognitionContext {
    readonly sourceLanguage: string;
    readonly profile: ImageRecognitionProfile;
    readonly width: number;
    readonly height: number;
    readonly signal?: AbortSignal;
    readonly preferVision?: boolean;
    readonly useCache?: boolean;
    readonly onProgress?: (percent: number) => void;
}

export interface TextRecognitionResult {
    readonly providerId: string;
    readonly kind: 'local-ocr' | 'vision-llm';
    readonly lines: OcrLine[];
}

export interface TextRecognitionProvider {
    readonly id: string;
    readonly kind: 'local-ocr' | 'vision-llm';
    supports(context: ImageRecognitionContext): boolean;
    recognize(image: string, context: ImageRecognitionContext): Promise<OcrLine[]>;
}

export interface TextRecognitionRegistry {
    register(provider: TextRecognitionProvider): void;
    unregister(id: string): boolean;
    list(): readonly TextRecognitionProvider[];
    resolve(context: ImageRecognitionContext): TextRecognitionProvider | undefined;
    recognize(image: string, context: ImageRecognitionContext): Promise<TextRecognitionResult>;
}

export interface LocalOcrRecognizePort {
    (
        image: string,
        sourceLanguage: string,
        signal?: AbortSignal,
        options?: {
            useCache?: boolean;
            profile?: 'image' | 'area' | 'document';
            documentLayout?: DocumentOcrLayout;
            onProgress?: (percent: number) => void;
        },
    ): Promise<OcrLine[]>;
}

export interface VisionLlmOcrRequest {
    readonly image: string;
    readonly prompt: string;
    readonly sourceLanguage: string;
    readonly signal?: AbortSignal;
}

export type VisionLlmOcrTransport = (request: VisionLlmOcrRequest) => Promise<string>;

export interface RegionGroupingStrategy {
    readonly id: string;
    supports(profile: ImageRecognitionProfile): boolean;
    group(lines: ImageTextRegion[]): ImageTextRegion[];
}

export interface RegionGroupingRegistry {
    register(strategy: RegionGroupingStrategy): void;
    group(profile: ImageRecognitionProfile, lines: ImageTextRegion[]): ImageTextRegion[];
}

/** 构造适用于普通图、漫画与扫描文档的视觉大模型 OCR 提示词。 */
export function buildVisionOcrPrompt(profile: ImageRecognitionProfile, sourceLanguage: string): string {
    const languageHint = sourceLanguage && sourceLanguage !== 'auto'
        ? `Primary source language: ${sourceLanguage}.`
        : 'Detect the source language automatically.';
    const taskHint = profile === 'document' || profile === 'document-sparse'
        ? 'Preserve all numbers, formulas, table cells, symbols, and reading order accurately.'
        : profile === 'manga'
            ? 'Preserve comic speech bubbles and dialogue reading order accurately.'
            : 'Transcribe every visible text line in reading order accurately.';
    return [
        'Extract all visible text from the image without translating.',
        languageHint,
        taskHint,
        'Return a JSON array of objects: [{"text": "...", "bbox": [x0, y0, x1, y1], "vertical": false}] using normalized 0..1000 coordinates, or plain lines if coordinates are unavailable.',
    ].join(' ');
}

function clampCoordinate(value: number, limit: number): number {
    return Math.max(0, Math.min(limit, value));
}

function parseVisionJsonLines(raw: string, width: number, height: number, isDocument: boolean): OcrLine[] | undefined {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw);
    const candidate = (fenced ? fenced[1] : raw).trim();
    if (!candidate.startsWith('[')) return undefined;
    let parsed: unknown[];
    try {
        parsed = JSON.parse(candidate) as unknown[];
    } catch {
        return undefined;
    }
    const lines: OcrLine[] = [];
    for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const record = item as {text?: unknown; bbox?: unknown; vertical?: unknown};
        if (typeof record.text !== 'string') continue;
        const text = record.text.replace(/\s+/gu, ' ').trim();
        if (!text) continue;
        const box = Array.isArray(record.bbox) && record.bbox.length === 4 && record.bbox.every(n => typeof n === 'number' && Number.isFinite(n))
            ? record.bbox as [number, number, number, number]
            : undefined;
        let bbox: OcrLine['bbox'];
        if (box) {
            const normalized = box[0] >= 0 && box[1] >= 0 && box[2] <= 1000 && box[3] <= 1000;
            const scaleX = normalized ? width / 1000 : 1;
            const scaleY = normalized ? height / 1000 : 1;
            const x0 = clampCoordinate(box[0] * scaleX, width);
            const y0 = clampCoordinate(box[1] * scaleY, height);
            const x1 = clampCoordinate(box[2] * scaleX, width);
            const y1 = clampCoordinate(box[3] * scaleY, height);
            bbox = x1 > x0 && y1 > y0 ? {x0, y0, x1, y1} : {x0: 0, y0: 0, x1: width, y1: height};
        } else {
            bbox = {x0: 0, y0: 0, x1: width, y1: height};
        }
        const vertical = record.vertical === true;
        const metrics = isDocument ? estimateDocumentLineMetrics(text, bbox, vertical) : undefined;
        lines.push({
            text,
            bbox,
            ...(vertical ? {vertical: true as const} : {}),
            ...(metrics ? {baseline: metrics.baseline, fontSize: metrics.fontSize} : {}),
        });
    }
    return lines;
}

/** 将视觉大模型返回的结构化 JSON 或多行纯文本安全解析为 `OcrLine[]`。 */
export function parseVisionOcrResponse(
    raw: string,
    width: number,
    height: number,
    profile: ImageRecognitionProfile,
): OcrLine[] {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return [];
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const isDocument = profile === 'document' || profile === 'document-sparse';
    const structured = parseVisionJsonLines(trimmed, width, height, isDocument);
    if (structured) return structured;

    const rawLines = trimmed
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(Boolean);
    const bandHeight = height / rawLines.length;
    const maxY0 = Math.max(0, height - 1);
    return rawLines.map((text, index) => {
        const y0 = Math.min(maxY0, Math.round(index * bandHeight));
        const y1 = Math.min(height, Math.max(y0 + 1, Math.round((index + 1) * bandHeight)));
        const bbox: OcrLine['bbox'] = {
            x0: 0,
            y0,
            x1: width,
            y1,
        };
        const metrics = isDocument ? estimateDocumentLineMetrics(text, bbox, false) : undefined;
        return {
            text,
            bbox,
            ...(metrics ? {baseline: metrics.baseline, fontSize: metrics.fontSize} : {}),
        };
    });
}

/** 本地 PaddleOCR 供应商适配器：自动识别受支持语系并将 profile 精准路由到底层运行时。 */
export function createPaddleOcrProvider(recognizePort: LocalOcrRecognizePort): TextRecognitionProvider {
    return {
        id: 'paddle-local',
        kind: 'local-ocr',
        supports(context) {
            return !getUnsupportedLocalOcrLanguageLabel(context.sourceLanguage);
        },
        recognize(image, context) {
            const isDocument = context.profile === 'document' || context.profile === 'document-sparse';
            const profile: 'image' | 'area' | 'document' = isDocument
                ? 'document'
                : context.profile === 'area'
                    ? 'area'
                    : 'image';
            const documentLayout: DocumentOcrLayout | undefined = isDocument
                ? (context.profile === 'document-sparse' ? 'sparse' : 'auto')
                : undefined;
            return recognizePort(image, context.sourceLanguage, context.signal, {
                useCache: context.useCache,
                profile,
                ...(documentLayout ? {documentLayout} : {}),
                onProgress: context.onProgress,
            });
        },
    };
}

/** AI 视觉识图供应商适配器：覆盖本地词典未收录的韩/俄/阿/希伯来语及复杂扫描公式。 */
export function createVisionLlmOcrProvider(
    transport: VisionLlmOcrTransport,
    options: {readonly isConfigured?: () => boolean} = {},
): TextRecognitionProvider {
    return {
        id: 'vision-llm',
        kind: 'vision-llm',
        supports() {
            return options.isConfigured ? options.isConfigured() : true;
        },
        async recognize(image, context) {
            context.signal?.throwIfAborted();
            const prompt = buildVisionOcrPrompt(context.profile, context.sourceLanguage);
            const raw = await transport({
                image,
                prompt,
                sourceLanguage: context.sourceLanguage,
                signal: context.signal,
            });
            context.signal?.throwIfAborted();
            return parseVisionOcrResponse(raw, context.width, context.height, context.profile);
        },
    };
}

/** 创建可插拔文字识别供应商注册表，支持按偏好优先级选择及本地不支持语系自动切换视觉识图。 */
export function createTextRecognitionRegistry(
    initialProviders: readonly TextRecognitionProvider[] = [],
): TextRecognitionRegistry {
    const providers = [...initialProviders];
    const resolve = (context: ImageRecognitionContext): TextRecognitionProvider | undefined => {
        const preferredKind = context.preferVision ? 'vision-llm' : 'local-ocr';
        const ordered = [
            ...providers.filter(provider => provider.kind === preferredKind),
            ...providers.filter(provider => provider.kind !== preferredKind),
        ];
        return ordered.find(provider => provider.supports(context));
    };
    return {
        register(provider) {
            const existing = providers.findIndex(item => item.id === provider.id);
            if (existing >= 0) providers[existing] = provider;
            else providers.push(provider);
        },
        unregister(id) {
            const index = providers.findIndex(item => item.id === id);
            if (index < 0) return false;
            providers.splice(index, 1);
            return true;
        },
        list() {
            return [...providers];
        },
        resolve,
        async recognize(image, context) {
            context.signal?.throwIfAborted();
            const provider = resolve(context);
            if (!provider) {
                const unsupported = getUnsupportedLocalOcrLanguageLabel(context.sourceLanguage);
                throw new Error(
                    unsupported
                        ? `当前本地 PaddleOCR 暂不支持${unsupported}文字识别，请配置并启用 AI 视觉识图翻译`
                        : '没有可用的图片文字识别引擎',
                );
            }
            const lines = await provider.recognize(image, context);
            return {providerId: provider.id, kind: provider.kind, lines};
        },
    };
}

/** 创建可插拔区域分组注册表：网页图片合段、扫描文档直通排序、可扩展自定义策略。 */
export function createRegionGroupingRegistry(
    customStrategies: readonly RegionGroupingStrategy[] = [],
): RegionGroupingRegistry {
    const strategies: RegionGroupingStrategy[] = [
        ...customStrategies,
        {
            id: 'document-passthrough',
            supports: profile => profile === 'document' || profile === 'document-sparse',
            group: lines => [...lines].sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0),
        },
        {
            id: 'web-paragraph',
            supports: profile => profile === 'image' || profile === 'area',
            group: lines => groupImageParagraphs(lines),
        },
    ];
    return {
        register(strategy) {
            const existing = strategies.findIndex(item => item.id === strategy.id);
            if (existing >= 0) strategies[existing] = strategy;
            else strategies.unshift(strategy);
        },
        group(profile, lines) {
            const strategy = strategies.find(item => item.supports(profile));
            return strategy ? strategy.group(lines) : [...lines];
        },
    };
}
