/**
 * @file src/features/image-translation/cloud/visionEngine.ts
 * 文件职责：实现统一的单往返云端 AI 视觉识别与翻译引擎（含 Hybrid-B 本地锚定框接地重译），复用 FluentRead 共享翻译 broker 请求快照与隐私授权机制。
 * 主要内容：提供内容摘要 computeVisionImageHash、复合缓存键 buildVisionCacheKey 与 createUnifiedVisionEngine；按显式授权附加 allowPrivacyImageInput、覆盖专属 system_role/user_role、冻结 thinkingOverride: false、接入可选图片缩放编码端口（默认 maxSide=1536, JPEG q=0.85）与缓存端口、支持 Hybrid-B 编号锚定框（anchorBoxes）精确坐标回贴、AbortSignal 与空响应/异常结构校验。
 * 模块边界：仅通过注入的 translateWithImage、encodeImage 与 cache 端口协作，不直接发起 HTTP 请求、不读取 browser.storage、不导入 app 或 area-translation，也不在内部吞掉取消或结构错误。
 */
import {resolveConfiguredModel} from '@/src/core/config/catalog';
import {resolveModelVisionCapability, type ModelVisionOverrides} from '@/src/core/config/vision';
import {
    allowPrivacyImageInput,
    attachTranslationImageInput,
    attachTranslationProviderConfig,
    attachTranslationRequestControl,
    createTranslationProviderConfigSnapshot,
    isTranslationProviderConfigSnapshot,
    markTranslationRemainingBudget,
} from '@/src/services/translation/requestSnapshot';
import type {
    TranslationConfigSource,
    TranslationProviderConfigSnapshot,
    TranslationRequestMessage,
} from '@/src/services/translation/types';
import type {ImageBox} from '../core/sceneIr';
import {
    extractVisionJsonPayload,
    parseVisionResponse,
    scaleNormalizedBox,
    type ParsedVisionRegion,
    type ScaledPixelBox,
} from './visionParser';
import {
    buildVisionTranscribePrompt,
    buildVisionTranslatePrompt,
    type VisionGlossaryHint,
    type VisionPromptProfile,
    type VisionWritingMode,
} from './visionPrompt';

export const DEFAULT_VISION_MAX_SIDE = 1536;
export const DEFAULT_VISION_JPEG_QUALITY = 0.85;
export const DEFAULT_VISION_TIMEOUT_MS = 30_000;

export interface VisionEncodedImage {
    readonly dataUrl: string;
    readonly width?: number;
    readonly height?: number;
    readonly sourceWidth?: number;
    readonly sourceHeight?: number;
}

export interface VisionImageEncodeOptions {
    readonly maxSide: number;
    readonly quality: number;
    readonly mimeType: 'image/jpeg';
}

export type VisionImageEncodePort = (
    image: string,
    options: VisionImageEncodeOptions,
    signal?: AbortSignal,
) => Promise<VisionEncodedImage> | VisionEncodedImage;

export interface VisionCacheEntry {
    readonly regions: readonly ParsedVisionRegion[];
    readonly droppedCount: number;
}

export interface VisionCachePort {
    get(key: string): Promise<VisionCacheEntry | undefined> | VisionCacheEntry | undefined;
    set(key: string, entry: VisionCacheEntry): Promise<void> | void;
}

export interface VisionCacheKeyInput {
    readonly imageHash: string;
    readonly targetLang: string;
    readonly service: string;
    readonly model: string;
    readonly mode?: 'translate' | 'transcribe';
    readonly profile?: VisionPromptProfile;
    readonly sourceLanguage?: string;
    readonly glossaryHash?: string;
    readonly anchorHash?: string;
}

export interface ScaledVisionRegion extends ParsedVisionRegion {
    readonly pixelBbox: ScaledPixelBox;
}

export interface VisionEngineDependencies {
    readonly getConfig: () => TranslationConfigSource | TranslationProviderConfigSnapshot;
    readonly getService?: () => string;
    readonly getModel?: (service: string) => string;
    readonly getModelVisionOverrides?: () => ModelVisionOverrides | undefined;
    readonly translateWithImage: (request: TranslationRequestMessage) => Promise<string | string[]>;
    readonly encodeImage?: VisionImageEncodePort;
    readonly cache?: VisionCachePort;
    readonly maxSide?: number;
    readonly jpegQuality?: number;
}

export interface VisionEngineRequest {
    readonly sourceLanguage: string;
    readonly targetLanguage?: string;
    readonly profile?: VisionPromptProfile;
    readonly writingMode?: VisionWritingMode;
    readonly mode?: 'translate' | 'transcribe';
    readonly width?: number;
    readonly height?: number;
    readonly anchorBoxes?: readonly ImageBox[];
    readonly pageTitle?: string;
    readonly imgAlt?: string;
    readonly figcaption?: string;
    readonly surroundingContext?: string;
    readonly glossary?: readonly VisionGlossaryHint[];
    /** 仅当用户显式同意将图片发送至云端视觉模型时为 true。 */
    readonly allowPrivacyImageInput?: boolean;
    readonly imageHash?: string;
    readonly bypassCache?: boolean;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly requestId: string;
}

export interface VisionEngineResult {
    readonly mode: 'translate' | 'transcribe';
    readonly service: string;
    readonly model: string;
    readonly cacheKey: string;
    readonly cached: boolean;
    readonly regions: readonly ParsedVisionRegion[];
    readonly scaledRegions?: readonly ScaledVisionRegion[];
    readonly droppedCount: number;
}

export interface UnifiedVisionEngine {
    isVisionReady(): boolean;
    translate(image: string, options: VisionEngineRequest): Promise<VisionEngineResult>;
}

/** 计算与运行环境无关的图片 data URL 确定性双路 FNV-1a 摘要，用于缓存键构造。 */
export function computeVisionImageHash(image: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let index = 0; index < image.length; index += 1) {
        const code = image.charCodeAt(index);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= code + index;
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}_${image.length.toString(16)}`;
}

function computeGlossaryHash(glossary: readonly VisionGlossaryHint[] | undefined): string {
    if (!glossary?.length) return '';
    const normalized = glossary
        .map(item => `${item.source.trim()}\0${item.target.trim()}`)
        .filter(entry => entry !== '\0')
        .sort()
        .join('\n');
    return normalized ? computeVisionImageHash(normalized) : '';
}

function computeAnchorBoxesHash(anchorBoxes: readonly ImageBox[] | undefined): string {
    if (!anchorBoxes?.length) return '';
    const serialized = anchorBoxes
        .map(box => `${Math.round(box.x0)},${Math.round(box.y0)},${Math.round(box.x1)},${Math.round(box.y1)}`)
        .join(';');
    return computeVisionImageHash(serialized);
}

/** 按图片摘要、目标语言、服务、模型、模式、场景、源语言、术语摘要与可选锚定框摘要生成稳定视觉缓存键。 */
export function buildVisionCacheKey(input: VisionCacheKeyInput): string {
    const mode = input.mode ?? 'translate';
    const profile = input.profile ?? 'image';
    const sourceLanguage = (input.sourceLanguage ?? 'auto').trim().toLowerCase() || 'auto';
    const glossaryHash = (input.glossaryHash ?? '').trim();
    const anchorHash = (input.anchorHash ?? '').trim();
    const parts = [
        'fr-vision:v1',
        encodeURIComponent(mode),
        encodeURIComponent(input.service.trim()),
        encodeURIComponent(input.model.trim()),
        encodeURIComponent(input.targetLang.trim()),
        encodeURIComponent(input.imageHash.trim()),
        encodeURIComponent(profile),
        encodeURIComponent(sourceLanguage),
        encodeURIComponent(glossaryHash),
    ];
    if (anchorHash) {
        parts.push(encodeURIComponent(anchorHash));
    }
    return parts.join(':');
}

function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const error = new Error('AI 视觉翻译请求已取消');
    error.name = 'AbortError';
    throw error;
}

function resolveSnapshot(source: TranslationConfigSource | TranslationProviderConfigSnapshot): TranslationProviderConfigSnapshot {
    return isTranslationProviderConfigSnapshot(source)
        ? source
        : createTranslationProviderConfigSnapshot(source);
}

function resolveTargetDimensions(
    requestedWidth: number | undefined,
    requestedHeight: number | undefined,
    encodedWidth: number | undefined,
    encodedHeight: number | undefined,
): {width: number; height: number} | undefined {
    const width = requestedWidth ?? encodedWidth;
    const height = requestedHeight ?? encodedHeight;
    if (typeof width === 'number' && typeof height === 'number'
        && Number.isFinite(width) && Number.isFinite(height)
        && width > 0 && height > 0) {
        return {width, height};
    }
    return undefined;
}

function attachScaledRegions(
    regions: readonly ParsedVisionRegion[],
    dimensions: {width: number; height: number} | undefined,
    exactPixelBoxes?: ReadonlyMap<string, ScaledPixelBox>,
): readonly ScaledVisionRegion[] | undefined {
    if (!dimensions && !exactPixelBoxes?.size) return undefined;
    if (!dimensions && !regions.every(region => exactPixelBoxes?.has(region.bbox.join(',')))) return undefined;
    return regions.map(region => {
        const exact = exactPixelBoxes?.get(region.bbox.join(','));
        return {
            ...region,
            pixelBbox: exact ?? scaleNormalizedBox(region.bbox, dimensions!.width, dimensions!.height),
        };
    });
}

function normalizeAnchorBoxTo1000(box: ImageBox, width: number, height: number): [number, number, number, number] {
    const clamp = (value: number) => Math.round(Math.max(0, Math.min(1000, value)));
    let x0 = clamp((box.x0 / width) * 1000);
    let y0 = clamp((box.y0 / height) * 1000);
    let x1 = clamp((box.x1 / width) * 1000);
    let y1 = clamp((box.y1 / height) * 1000);
    if (x1 <= x0) x1 = Math.min(1000, x0 + 1);
    if (y1 <= y0) y1 = Math.min(1000, y0 + 1);
    return [x0, y0, x1, y1];
}

function parseAnchoredVisionResponse(
    raw: string,
    anchorBoxes: readonly ImageBox[],
    dimensions: {width: number; height: number} | undefined,
): {regions: readonly ParsedVisionRegion[]; droppedCount: number; exactPixelBoxes: Map<string, ScaledPixelBox>} {
    const payload = extractVisionJsonPayload(raw);
    if (!payload) {
        const parsed = parseVisionResponse(raw, {mode: 'translate'});
        return {...parsed, exactPixelBoxes: new Map()};
    }
    let decoded: unknown;
    try {
        decoded = JSON.parse(payload);
    } catch {
        const parsed = parseVisionResponse(raw, {mode: 'translate'});
        return {...parsed, exactPixelBoxes: new Map()};
    }
    const items = Array.isArray(decoded)
        ? decoded
        : Array.isArray((decoded as {regions?: unknown}).regions)
            ? (decoded as {regions: unknown[]}).regions
            : undefined;
    if (!items) {
        const parsed = parseVisionResponse(raw, {mode: 'translate'});
        return {...parsed, exactPixelBoxes: new Map()};
    }

    const normWidth = dimensions?.width ?? Math.max(1, ...anchorBoxes.map(box => box.x1));
    const normHeight = dimensions?.height ?? Math.max(1, ...anchorBoxes.map(box => box.y1));
    const exactPixelBoxes = new Map<string, ScaledPixelBox>();
    const rewritten = items.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const record = item as Record<string, unknown>;
        const rawIndex = record.anchorIndex;
        if (typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < anchorBoxes.length) {
            const anchor = anchorBoxes[rawIndex];
            const normalizedBbox = normalizeAnchorBoxTo1000(anchor, normWidth, normHeight);
            const hasText = (typeof record.source === 'string' && record.source.trim().length > 0)
                || (typeof record.text === 'string' && record.text.trim().length > 0);
            const key = normalizedBbox.join(',');
            if (hasText && !exactPixelBoxes.has(key)) {
                exactPixelBoxes.set(key, {x0: anchor.x0, y0: anchor.y0, x1: anchor.x1, y1: anchor.y1});
            }
            return {...record, bbox: normalizedBbox};
        }
        return item;
    });
    const parsed = parseVisionResponse(JSON.stringify({regions: rewritten}), {mode: 'translate'});
    return {...parsed, exactPixelBoxes};
}

/** 创建统一 1-RTT 云端 AI 视觉引擎，完整修复隐私标记、系统提示词冲突、缓存与取消问题。 */
export function createUnifiedVisionEngine(deps: VisionEngineDependencies): UnifiedVisionEngine {
    const resolveTarget = () => {
        const snapshot = resolveSnapshot(deps.getConfig());
        const service = (deps.getService?.() ?? snapshot.service).trim();
        const model = (deps.getModel?.(service)
            ?? resolveConfiguredModel(snapshot.model[service], snapshot.customModel[service])).trim();
        const overrides = deps.getModelVisionOverrides?.()
            ?? (snapshot as {modelVision?: ModelVisionOverrides}).modelVision;
        return {snapshot, service, model, overrides};
    };

    const isVisionReady = (): boolean => {
        const {service, model, overrides} = resolveTarget();
        return resolveModelVisionCapability(service, model, overrides) === 'supported';
    };

    const translate = async (image: string, options: VisionEngineRequest): Promise<VisionEngineResult> => {
        throwIfAborted(options.signal);
        const {snapshot, service, model, overrides} = resolveTarget();
        if (resolveModelVisionCapability(service, model, overrides) !== 'supported') {
            throw new Error('当前图片翻译服务模型不支持 AI 视觉识图，请先配置支持识图的 AI 模型或切回本地识别');
        }
        const mode = options.mode ?? 'translate';
        const anchorBoxes = mode === 'translate' && options.anchorBoxes?.length ? options.anchorBoxes : undefined;
        const targetLanguage = (options.targetLanguage ?? snapshot.to).trim() || 'zh-Hans';
        const imageHash = options.imageHash?.trim() || computeVisionImageHash(image);
        const cacheKey = buildVisionCacheKey({
            imageHash,
            targetLang: targetLanguage,
            service,
            model,
            mode,
            profile: options.profile,
            sourceLanguage: options.sourceLanguage,
            glossaryHash: computeGlossaryHash(options.glossary),
            anchorHash: computeAnchorBoxesHash(anchorBoxes),
        });

        if (deps.cache && !options.bypassCache) {
            const hit = await deps.cache.get(cacheKey);
            throwIfAborted(options.signal);
            if (hit) {
                const scaledRegions = attachScaledRegions(
                    hit.regions,
                    resolveTargetDimensions(options.width, options.height, undefined, undefined),
                );
                return {
                    mode,
                    service,
                    model,
                    cacheKey,
                    cached: true,
                    regions: hit.regions,
                    ...(scaledRegions ? {scaledRegions} : {}),
                    droppedCount: hit.droppedCount,
                };
            }
        }

        const encoded = deps.encodeImage
            ? await deps.encodeImage(
                image,
                {
                    maxSide: deps.maxSide ?? DEFAULT_VISION_MAX_SIDE,
                    quality: deps.jpegQuality ?? DEFAULT_VISION_JPEG_QUALITY,
                    mimeType: 'image/jpeg',
                },
                options.signal,
            )
            : {dataUrl: image};
        throwIfAborted(options.signal);

        const targetDimensions = resolveTargetDimensions(
            options.width,
            options.height,
            encoded.sourceWidth ?? encoded.width,
            encoded.sourceHeight ?? encoded.height,
        );
        const promptPair = mode === 'transcribe'
            ? buildVisionTranscribePrompt({
                sourceLanguage: options.sourceLanguage,
                profile: options.profile,
                writingMode: options.writingMode,
            })
            : buildVisionTranslatePrompt({
                sourceLanguage: options.sourceLanguage,
                targetLanguage,
                profile: options.profile,
                writingMode: options.writingMode,
                pageTitle: options.pageTitle,
                imgAlt: options.imgAlt,
                figcaption: options.figcaption,
                surroundingContext: options.surroundingContext,
                glossary: options.glossary,
                anchorBoxes,
                imageWidth: targetDimensions?.width,
                imageHeight: targetDimensions?.height,
            });

        const visionSnapshot = createTranslationProviderConfigSnapshot({
            ...snapshot,
            system_role: {...snapshot.system_role, [service]: promptPair.systemPrompt},
            user_role: {...snapshot.user_role, [service]: promptPair.userPrompt},
        });

        const request = attachTranslationImageInput(
            attachTranslationProviderConfig(
                attachTranslationRequestControl(
                    markTranslationRemainingBudget({
                        origin: promptPair.origin,
                        sourceLanguage: options.sourceLanguage,
                        targetLanguage,
                        serviceOverride: service,
                        modelOverride: model,
                        thinkingOverride: false,
                        enableAIContext: false,
                        pageContext: '',
                        context: '',
                        glossaryIds: [],
                        useCache: false,
                        requestTimeoutMs: Math.max(1, options.timeoutMs ?? DEFAULT_VISION_TIMEOUT_MS),
                    }),
                    {
                        signal: options.signal ?? new AbortController().signal,
                        ownershipKey: `image-vision:${options.requestId}`,
                    },
                ),
                visionSnapshot,
            ),
            encoded.dataUrl,
        );
        if (options.allowPrivacyImageInput === true) {
            allowPrivacyImageInput(request);
        }

        const raw = await deps.translateWithImage(request);
        throwIfAborted(options.signal);
        if (typeof raw !== 'string' || !raw.trim()) {
            throw new Error('AI 视觉模型未返回有效文本');
        }

        const anchoredParsed = anchorBoxes
            ? parseAnchoredVisionResponse(raw, anchorBoxes, targetDimensions)
            : undefined;
        const parsed = anchoredParsed ?? parseVisionResponse(raw, {mode});
        if (deps.cache && (parsed.regions.length > 0 || parsed.droppedCount === 0)) {
            await deps.cache.set(cacheKey, {regions: parsed.regions, droppedCount: parsed.droppedCount});
            throwIfAborted(options.signal);
        }
        const scaledRegions = attachScaledRegions(
            parsed.regions,
            targetDimensions,
            anchoredParsed?.exactPixelBoxes,
        );
        return {
            mode,
            service,
            model,
            cacheKey,
            cached: false,
            regions: parsed.regions,
            ...(scaledRegions ? {scaledRegions} : {}),
            droppedCount: parsed.droppedCount,
        };
    };

    return {isVisionReady, translate};
}
