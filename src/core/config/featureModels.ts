/**
 * @file src/core/config/featureModels.ts
 * 文件职责：定义按功能模型覆盖与供应商模型目录发现的纯数据契约、规范化规则、文本翻译适配排序及服务能力判定。
 * 主要内容：规范化 featureModels 与 discoveredModels 映射，合并内置预设、已发现目录与手动自定义模型列表，按是否适合文本翻译排序目录结果（过滤向量、生图、语音、审核等非文本模型并把通用文本输出模型排在前列），判定服务是否支持自动刷新模型目录。
 * 模块边界：本文件属于 core 配置领域层，只包含纯函数与常量，不发起网络请求、不访问存储或 Vue 状态。
 */
import {customModelString, models, resolveConfiguredModel, services, servicesType} from './catalog';
import {
    CUSTOM_OPENAI_RESERVED_MODEL_ID,
    getCustomOpenAIProvider,
    isCustomOpenAIProviderId,
    MAX_CUSTOM_OPENAI_MODEL_LENGTH,
    type CustomOpenAIProvider,
} from './customOpenAI';
import {isCompositeTranslationProviderId} from './compositeTranslation';

export const FEATURE_MODEL_MAP_IDS = ['hover', 'selection', 'video', 'document', 'image', 'area'] as const;
export type FeatureModelMapId = typeof FEATURE_MODEL_MAP_IDS[number];
export type FeatureModelOverrides = Record<string, Record<string, string>>;

export const MAX_DISCOVERED_MODELS_PER_PROVIDER = 200 as const;

const FEATURE_MODEL_MAP_ID_SET = new Set<string>(FEATURE_MODEL_MAP_IDS);

export interface ServiceModelListSource {
    readonly model?: Readonly<Record<string, string>>;
    readonly customModel?: Readonly<Record<string, string>>;
    readonly customModels?: Readonly<Record<string, readonly string[]>>;
    readonly discoveredModels?: Readonly<Record<string, readonly string[]>>;
    readonly customOpenAIProviders?: readonly CustomOpenAIProvider[];
}

export interface ProviderCatalogModelEntry {
    readonly id: string;
    readonly supportedGenerationMethods?: readonly string[];
    readonly outputModalities?: readonly string[];
    readonly type?: string;
}

const EXCLUDED_MODEL_TYPES = new Set([
    'embedding',
    'embeddings',
    'image',
    'audio',
    'video',
    'rerank',
    'moderation',
    'transcription',
    'tts',
    'speech',
]);

const EXCLUDED_MODEL_ID_PATTERN = /(?:^|[-_/:.])(?:text-)?embedding(?:s)?(?:$|[-_/:.\d])|(?:^|[-_/:.])(?:embed|imagen|veo|lyria|dall-e|sora|whisper|tts|transcribe|transcription|moderation|omni-moderation|rerank|aqa|babbage|davinci|flux|sdxl|stable-diffusion|cogview|wanx|kling|speech|realtime|native-audio|gpt-image)(?:$|[-_/:.\d])|(?:^|[-_/:.])audio(?:[-_/:.]preview)?$|(?:^|[-_/:.])image(?:[-_/:.](?:preview|generation))?$/i;

const SECONDARY_MODEL_ID_PATTERN = /(?:^|[-_/:.])(?:robotics|computer-use|deep-research|codex|learnlm|live|search|edit|instruct-only)(?:$|[-_/:.\d])/i;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeModelIdentifierValue(value: unknown): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim().slice(0, MAX_CUSTOM_OPENAI_MODEL_LENGTH).trim();
    return !trimmed || trimmed === CUSTOM_OPENAI_RESERVED_MODEL_ID ? '' : trimmed;
}

export function isFeatureModelOverrideService(service: string): boolean {
    return Boolean(service)
        && !isCompositeTranslationProviderId(service)
        && service !== services.localTranslation
        && servicesType.isUseModel(service);
}

/** 规范化按功能、按服务保存的模型覆盖映射；丢弃无效功能名、不支持服务和空模型。 */
export function normalizeFeatureModels(
    value: unknown,
    isSupportedService: (service: string) => boolean,
): FeatureModelOverrides {
    if (!isRecord(value)) return {};
    const result: FeatureModelOverrides = {};
    for (const [featureId, rawMapping] of Object.entries(value)) {
        if (!FEATURE_MODEL_MAP_ID_SET.has(featureId) || !isRecord(rawMapping)) continue;
        const normalizedEntries: Record<string, string> = {};
        for (const [service, rawModel] of Object.entries(rawMapping)) {
            if (!isSupportedService(service) || !isFeatureModelOverrideService(service)) continue;
            const model = normalizeModelIdentifierValue(rawModel);
            if (model) normalizedEntries[service] = model;
        }
        if (Object.keys(normalizedEntries).length > 0) result[featureId] = normalizedEntries;
    }
    return result;
}

/** 规范化各服务自动发现的模型目录，保留顺序、去重并限制上限。 */
export function normalizeDiscoveredModels(
    value: unknown,
    isSupportedService: (service: string) => boolean,
): Record<string, string[]> {
    if (!isRecord(value)) return {};
    const result: Record<string, string[]> = {};
    for (const [service, rawModels] of Object.entries(value)) {
        if (!isSupportedService(service)
            || !isFeatureModelOverrideService(service)
            || service === services.chatgptPlan
            || !Array.isArray(rawModels)) continue;
        const list: string[] = [];
        const seen = new Set<string>();
        for (const item of rawModels) {
            const model = normalizeModelIdentifierValue(item);
            if (!model || seen.has(model)) continue;
            seen.add(model);
            list.push(model);
            if (list.length >= MAX_DISCOVERED_MODELS_PER_PROVIDER) break;
        }
        if (list.length > 0) result[service] = list;
    }
    return result;
}

/** 统一派生某服务当前可选的完整模型列表：内置预设、已发现目录、手动自定义和当前保留值。 */
export function getAvailableServiceModels(
    source: ServiceModelListSource,
    service: string,
    extraModels: readonly string[] = [],
): string[] {
    if (!service) return [];
    const configured = resolveConfiguredModel(source.model?.[service], source.customModel?.[service]).trim();
    const discovered = source.discoveredModels?.[service] || [];
    const customProvider = getCustomOpenAIProvider(source.customOpenAIProviders, service);
    const candidates: string[] = customProvider
        ? [...customProvider.models, ...discovered, configured, ...extraModels]
        : service === services.chatgptPlan
            ? [configured, ...extraModels]
            : [
                ...(models.get(service) || []).filter((item) => item !== customModelString),
                ...discovered,
                ...(source.customModels?.[service] || []),
                configured,
                ...extraModels,
            ];
    const result: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
        const model = normalizeModelIdentifierValue(candidate);
        if (!model || seen.has(model)) continue;
        seen.add(model);
        result.push(model);
    }
    return result;
}

/** 按文本输出与翻译适用性对供应商返回的模型分类；非文本或不支持生成接口的模型直接排除。 */
export function classifyProviderModelSuitability(entry: ProviderCatalogModelEntry): 'text' | 'other' | 'excluded' {
    const id = normalizeModelIdentifierValue(entry.id);
    if (!id) return 'excluded';
    if (Array.isArray(entry.supportedGenerationMethods)) {
        const supportsGenerate = entry.supportedGenerationMethods.some(
            (method) => typeof method === 'string' && method.trim().toLowerCase() === 'generatecontent',
        );
        if (!supportsGenerate) return 'excluded';
    }
    if (Array.isArray(entry.outputModalities) && entry.outputModalities.length > 0) {
        const supportsText = entry.outputModalities.some(
            (modality) => typeof modality === 'string' && modality.trim().toLowerCase() === 'text',
        );
        if (!supportsText) return 'excluded';
    }
    if (typeof entry.type === 'string' && EXCLUDED_MODEL_TYPES.has(entry.type.trim().toLowerCase())) {
        return 'excluded';
    }
    if (EXCLUDED_MODEL_ID_PATTERN.test(id)) return 'excluded';
    if (SECONDARY_MODEL_ID_PATTERN.test(id)) return 'other';
    return 'text';
}

/** 过滤并排序供应商模型目录：适合翻译的文本输出模型排在最前，其余可用模型随后。 */
export function rankProviderCatalogModels(entries: readonly ProviderCatalogModelEntry[]): string[] {
    const primary: string[] = [];
    const secondary: string[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
        const id = normalizeModelIdentifierValue(entry.id);
        if (!id || seen.has(id)) continue;
        const classification = classifyProviderModelSuitability(entry);
        if (classification === 'excluded') continue;
        seen.add(id);
        if (classification === 'text') primary.push(id);
        else secondary.push(id);
    }
    return [...primary, ...secondary].slice(0, MAX_DISCOVERED_MODELS_PER_PROVIDER);
}

/** 判定指定翻译服务是否支持从供应商拉取模型目录。 */
export function supportsProviderModelCatalog(service: string): boolean {
    if (!service || isCompositeTranslationProviderId(service)) return false;
    if (service === services.gemini
        || service === services.claude
        || service === services.deepseek
        || service === services.tongyi) return true;
    if (service === services.perplexity) return false;
    return isCustomOpenAIProviderId(service) || servicesType.isAiSdk(service);
}
