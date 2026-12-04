/**
 * @file integrations/zotero/serviceCatalog.ts
 * 文件职责：定义 Zotero 插件支持的 24 项翻译服务目录（免费免密钥、主流大模型预设、专业引擎与本地）、协议分类、默认端点/模型与界面显示辅助函数。
 * 主要内容：复用 FluentRead 官方端点与推荐模型常量，提供按分组渲染所需元数据、能力查询函数（是否需要密钥/端点/模型/思考强度/是否 AI 服务/默认并发与批量上限）以及本地化展示名称格式化。
 * 模块边界：纯静态目录与查询函数，不访问网络、DOM、持久化存储或 Zotero 全局。
 */
import {DEFAULT_OLLAMA_ENDPOINT, urls} from '../../src/core/config/constants';
import {defaultModelIds, services} from '../../src/core/config/catalog';
import {resolveZoteroLocale} from './compat';

export type ZoteroServiceGroupId = 'free' | 'ai' | 'pro';

export type ZoteroServiceProtocol =
    | 'free-pool'
    | 'microsoft'
    | 'google'
    | 'bilibili'
    | 'iflyrec'
    | 'volcengine-free'
    | 'alibaba-free'
    | 'lara-free'
    | 'vivaldi-free'
    | 'openai-compatible'
    | 'claude'
    | 'gemini'
    | 'deepl'
    | 'deeplx';

export type ZoteroServiceId =
    | 'free'
    | 'microsoft'
    | 'bilibili'
    | 'google'
    | 'iflyrec'
    | 'volcengineFree'
    | 'alibabaFree'
    | 'laraFree'
    | 'vivaldiFree'
    | 'deepseek'
    | 'openai'
    | 'claude'
    | 'gemini'
    | 'tongyi'
    | 'zhipu'
    | 'moonshot'
    | 'doubao'
    | 'siliconCloud'
    | 'openrouter'
    | 'groq'
    | 'deepl'
    | 'deeplx'
    | 'ollama'
    | 'compatible';

export interface ZoteroServiceDefinition {
    readonly id: ZoteroServiceId;
    readonly group: ZoteroServiceGroupId;
    readonly protocol: ZoteroServiceProtocol;
    readonly labelZh: string;
    readonly labelEn: string;
    readonly shortLabelZh: string;
    readonly shortLabelEn: string;
    readonly badgeZh?: string;
    readonly badgeEn?: string;
    readonly hintZh: string;
    readonly hintEn: string;
    readonly defaultEndpoint: string;
    readonly defaultModel: string;
    readonly suggestedModels: readonly string[];
    readonly requiresApiKey: boolean;
    readonly optionalApiKey: boolean;
    readonly requiresEndpoint: boolean;
    readonly supportsCustomEndpoint: boolean;
    readonly supportsModel: boolean;
    readonly supportsThinkingEffort: boolean;
    readonly isAi: boolean;
    readonly supportsNativeBatch: boolean;
    readonly defaultConcurrency: number;
    readonly batchLimits?: {readonly items: number; readonly characters: number};
    readonly defaultTimeoutMs: number;
}

export interface ZoteroServiceGroupDefinition {
    readonly id: ZoteroServiceGroupId;
    readonly labelZh: string;
    readonly labelEn: string;
}

export const ZOTERO_SERVICE_GROUPS: readonly ZoteroServiceGroupDefinition[] = Object.freeze([
    {id: 'free', labelZh: '免费免密钥', labelEn: 'Free (No API Key)'},
    {id: 'ai', labelZh: '主流大模型', labelEn: 'AI Models'},
    {id: 'pro', labelZh: '专业引擎与本地', labelEn: 'Pro & Local'},
]);

const openaiPreset = (
    id: ZoteroServiceId,
    labelZh: string,
    labelEn: string,
    shortLabelZh: string,
    shortLabelEn: string,
    defaultEndpoint: string,
    defaultModel: string,
    suggestedModels: readonly string[],
    hintZh: string,
    hintEn: string,
    extra: Partial<ZoteroServiceDefinition> = {},
): ZoteroServiceDefinition => ({
    id,
    group: 'ai',
    protocol: 'openai-compatible',
    labelZh,
    labelEn,
    shortLabelZh,
    shortLabelEn,
    hintZh,
    hintEn,
    defaultEndpoint,
    defaultModel,
    suggestedModels,
    requiresApiKey: true,
    optionalApiKey: false,
    requiresEndpoint: false,
    supportsCustomEndpoint: true,
    supportsModel: true,
    supportsThinkingEffort: true,
    isAi: true,
    supportsNativeBatch: false,
    defaultConcurrency: 3,
    defaultTimeoutMs: 120_000,
    ...extra,
});

const freePreset = (
    id: ZoteroServiceId,
    protocol: ZoteroServiceProtocol,
    labelZh: string,
    labelEn: string,
    shortLabelZh: string,
    shortLabelEn: string,
    badgeZh: string,
    badgeEn: string,
    hintZh: string,
    hintEn: string,
    extra: Partial<ZoteroServiceDefinition> = {},
): ZoteroServiceDefinition => ({
    id,
    group: 'free',
    protocol,
    labelZh,
    labelEn,
    shortLabelZh,
    shortLabelEn,
    badgeZh,
    badgeEn,
    hintZh,
    hintEn,
    defaultEndpoint: '',
    defaultModel: '',
    suggestedModels: [],
    requiresApiKey: false,
    optionalApiKey: false,
    requiresEndpoint: false,
    supportsCustomEndpoint: false,
    supportsModel: false,
    supportsThinkingEffort: false,
    isAi: false,
    supportsNativeBatch: false,
    defaultConcurrency: 3,
    defaultTimeoutMs: 35_000,
    ...extra,
});

export const ZOTERO_SERVICES: readonly ZoteroServiceDefinition[] = Object.freeze([
    // ── 1. 免费免密钥（9 项） ──
    freePreset(
        'free', 'free-pool',
        '智能免费加速池', 'Smart Free Pool',
        '免费加速池', 'Free Pool',
        '智能加速', 'Auto Pool',
        '多路公共免费引擎智能负载均衡，限流/超时自动切换线路，免密钥开箱即用',
        'Auto-balances across free engines with failover on rate-limits or timeouts',
        {supportsNativeBatch: true, defaultConcurrency: 4, defaultTimeoutMs: 45_000},
    ),
    freePreset(
        'microsoft', 'microsoft',
        '微软翻译', 'Microsoft Translate',
        '微软翻译', 'Microsoft',
        '免密钥', 'Free',
        '官方 Edge 批量翻译通道，稳定快速，无需 API Key',
        'Fast native batch translation without API key',
        {supportsNativeBatch: true, defaultConcurrency: 3, defaultTimeoutMs: 30_000},
    ),
    freePreset(
        'bilibili', 'bilibili',
        'B站翻译（大模型）', 'Bilibili Index-Translate',
        'B站翻译', 'Bilibili',
        '免密钥 · AI', 'Free AI',
        'B站 Index-Translate 35B 神经翻译模型，英文论文译中文自然流畅，无需密钥',
        'Bilibili Index-Translate neural LLM, strong EN→ZH paper quality without key',
        {defaultConcurrency: 3, defaultTimeoutMs: 45_000},
    ),
    freePreset(
        'google', 'google',
        'Google 翻译', 'Google Translate',
        'Google 翻译', 'Google',
        '免密钥', 'Free',
        '支持多入口批量翻译与多语种互译，无需 API Key',
        'Multi-endpoint native batch translation without API key',
        {supportsNativeBatch: true, defaultConcurrency: 3, defaultTimeoutMs: 30_000},
    ),
    freePreset(
        'iflyrec', 'iflyrec',
        '讯飞听见翻译', 'iFlyrec Translate',
        '讯飞听见', 'iFlyrec',
        '免密钥', 'Free',
        '国内直连原生批量翻译，中英论文响应稳定',
        'Direct native batch translation for EN↔ZH without API key',
        {supportsNativeBatch: true, defaultConcurrency: 3, defaultTimeoutMs: 30_000},
    ),
    freePreset(
        'volcengineFree', 'volcengine-free',
        '火山翻译（免费）', 'Volcengine Free',
        '火山翻译', 'Volcengine',
        '免密钥', 'Free',
        '字节跳动公共机器翻译通道，国内直连无需密钥',
        'ByteDance public translation channel without API key',
        {defaultConcurrency: 3, defaultTimeoutMs: 30_000},
    ),
    freePreset(
        'alibabaFree', 'alibaba-free',
        '阿里翻译（免费）', 'Alibaba Free',
        '阿里翻译', 'Alibaba',
        '免密钥', 'Free',
        '阿里巴巴公共机器翻译通道，国内直连无需密钥',
        'Alibaba public translation channel without API key',
        {defaultConcurrency: 3, defaultTimeoutMs: 30_000},
    ),
    freePreset(
        'laraFree', 'lara-free',
        'Lara 翻译（免费）', 'Lara Translate Free',
        'Lara 翻译', 'Lara',
        '免密钥', 'Free',
        'Translated 神经学术与通用翻译引擎，无需密钥',
        'Neural translation by Translated without API key',
        {defaultConcurrency: 2, defaultTimeoutMs: 35_000},
    ),
    freePreset(
        'vivaldiFree', 'vivaldi-free',
        'Vivaldi 翻译', 'Vivaldi Translate',
        'Vivaldi', 'Vivaldi',
        '免密钥', 'Free',
        'Lingvanex 驱动的隐私原生批量翻译，无需 API Key',
        'Privacy-focused native batch translation powered by Lingvanex',
        {supportsNativeBatch: true, defaultConcurrency: 3, defaultTimeoutMs: 30_000},
    ),

    // ── 2. 主流大模型预设（11 项） ──
    openaiPreset(
        'deepseek',
        'DeepSeek', 'DeepSeek',
        'DeepSeek', 'DeepSeek',
        urls[services.deepseek],
        defaultModelIds[services.deepseek],
        [defaultModelIds[services.deepseek], 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat', 'deepseek-reasoner'],
        '高性价比学术大模型，自动保留公式与引文结构',
        'High-value reasoning & academic translation model',
    ),
    openaiPreset(
        'openai',
        'OpenAI', 'OpenAI',
        'OpenAI', 'OpenAI',
        urls[services.openai],
        defaultModelIds[services.openai],
        [defaultModelIds[services.openai], 'gpt-5.4-nano', 'gpt-5.6-luna', 'gpt-4o-mini', 'gpt-4.1-mini'],
        'OpenAI 官方接口，支持可选代理地址与思考强度调节',
        'Official OpenAI API with optional proxy and reasoning effort',
    ),
    openaiPreset(
        'claude',
        'Claude (Anthropic)', 'Claude (Anthropic)',
        'Claude', 'Claude',
        urls[services.claude],
        defaultModelIds[services.claude],
        [defaultModelIds[services.claude], 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-4-5', 'claude-sonnet-4-6'],
        'Anthropic 原生 Messages API，长文学术润色表现出色',
        'Native Anthropic Messages API, excels at scholarly prose',
        {protocol: 'claude'},
    ),
    openaiPreset(
        'gemini',
        'Google Gemini', 'Google Gemini',
        'Gemini', 'Gemini',
        'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent',
        defaultModelIds[services.gemini],
        [defaultModelIds[services.gemini], 'gemini-3.8-flash', 'gemini-4-argon', 'gemini-2.5-flash'],
        'Google Gemini 原生 generateContent 接口，长上下文高吞吐',
        'Native Gemini generateContent API with high throughput',
        {protocol: 'gemini'},
    ),
    openaiPreset(
        'tongyi',
        '通义千问 (Qwen)', 'Qwen (DashScope)',
        '通义千问', 'Qwen',
        urls[services.tongyi],
        defaultModelIds[services.tongyi],
        [defaultModelIds[services.tongyi], 'qwen3.8-max', 'qwen-mt-flash', 'qwen-mt-turbo', 'qwen-plus'],
        '阿里云百炼 Qwen 与 Qwen-MT 专用翻译模型，国内直连',
        'Alibaba DashScope Qwen & Qwen-MT models',
    ),
    openaiPreset(
        'zhipu',
        '智谱清言 (GLM)', 'Zhipu GLM',
        '智谱 GLM', 'GLM',
        urls[services.zhipu],
        defaultModelIds[services.zhipu],
        [defaultModelIds[services.zhipu], 'glm-5.3-flash', 'glm-5.3', 'glm-4.7'],
        '智谱开放平台 GLM 系列，含免费 Flash 档位',
        'Zhipu GLM models including fast Flash tier',
    ),
    openaiPreset(
        'moonshot',
        '月之暗面 (Kimi)', 'Moonshot Kimi',
        'Kimi', 'Kimi',
        urls[services.moonshot],
        defaultModelIds[services.moonshot],
        [defaultModelIds[services.moonshot], 'kimi-k3', 'kimi-k2.5', 'moonshot-v1-8k'],
        'Moonshot Kimi 长上下文学术大模型',
        'Moonshot Kimi long-context academic models',
    ),
    openaiPreset(
        'doubao',
        '字节豆包', 'ByteDance Doubao',
        '豆包', 'Doubao',
        urls[services.doubao],
        defaultModelIds[services.doubao],
        [defaultModelIds[services.doubao], 'doubao-seed-2-1-pro-260915', 'doubao-seed-translation-250915'],
        '火山方舟豆包与专用翻译模型（可填模型 ID 或推理接入点 ID）',
        'Volcengine Ark Doubao models or endpoint IDs',
    ),
    openaiPreset(
        'siliconCloud',
        '硅基流动 (SiliconFlow)', 'SiliconFlow',
        '硅基流动', 'SiliconFlow',
        urls[services.siliconCloud],
        defaultModelIds[services.siliconCloud],
        [defaultModelIds[services.siliconCloud], 'Qwen/Qwen3.8-27B', 'deepseek-ai/DeepSeek-V4-Pro', 'zai-org/GLM-5.2'],
        '国内多模型聚合平台，支持 DeepSeek / Qwen / GLM',
        'Multi-model hosting platform for DeepSeek / Qwen / GLM',
    ),
    openaiPreset(
        'openrouter',
        'OpenRouter', 'OpenRouter',
        'OpenRouter', 'OpenRouter',
        urls[services.openrouter],
        defaultModelIds[services.openrouter],
        [defaultModelIds[services.openrouter], 'qwen/qwen3.8-flash', 'deepseek/deepseek-v4.1-flash', 'openai/gpt-5.4-mini', 'anthropic/claude-haiku-5.5'],
        '单密钥路由全球主流开源与闭源大模型',
        'Unified gateway to global open & frontier LLMs',
    ),
    openaiPreset(
        'groq',
        'Groq', 'Groq',
        'Groq', 'Groq',
        urls[services.groq],
        defaultModelIds[services.groq],
        [defaultModelIds[services.groq], 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
        '超低延迟推理加速，适合快速整篇论文翻译',
        'Ultra-low-latency inference for fast full-paper translation',
    ),

    // ── 3. 专业引擎与本地（4 项） ──
    {
        id: 'deepl',
        group: 'pro',
        protocol: 'deepl',
        labelZh: 'DeepL API',
        labelEn: 'DeepL API',
        shortLabelZh: 'DeepL',
        shortLabelEn: 'DeepL',
        hintZh: '官方原生批量 API，按密钥后缀 :fx 自动区分 Free 与 Pro 端点',
        hintEn: 'Official native batch API; auto-detects Free (:fx) vs Pro endpoint',
        defaultEndpoint: urls[services.deepL],
        defaultModel: '',
        suggestedModels: [],
        requiresApiKey: true,
        optionalApiKey: false,
        requiresEndpoint: false,
        supportsCustomEndpoint: true,
        supportsModel: false,
        supportsThinkingEffort: false,
        isAi: false,
        supportsNativeBatch: true,
        defaultConcurrency: 3,
        defaultTimeoutMs: 30_000,
    },
    {
        id: 'deeplx',
        group: 'pro',
        protocol: 'deeplx',
        labelZh: 'DeepLX',
        labelEn: 'DeepLX',
        shortLabelZh: 'DeepLX',
        shortLabelEn: 'DeepLX',
        badgeZh: '自建/本地',
        badgeEn: 'Self-hosted',
        hintZh: '连接本机或自建 DeepLX 接口（默认 http://127.0.0.1:1188/translate）',
        hintEn: 'Local or self-hosted DeepLX endpoint (default http://127.0.0.1:1188/translate)',
        defaultEndpoint: 'http://127.0.0.1:1188/translate',
        defaultModel: '',
        suggestedModels: [],
        requiresApiKey: false,
        optionalApiKey: true,
        requiresEndpoint: false,
        supportsCustomEndpoint: true,
        supportsModel: false,
        supportsThinkingEffort: false,
        isAi: false,
        supportsNativeBatch: false,
        defaultConcurrency: 2,
        defaultTimeoutMs: 30_000,
    },
    openaiPreset(
        'ollama',
        'Ollama 本地模型', 'Ollama Local',
        'Ollama', 'Ollama',
        DEFAULT_OLLAMA_ENDPOINT,
        defaultModelIds[services.ollama],
        [defaultModelIds[services.ollama], 'qwen3:8b', 'qwen2.5:7b', 'llama3.2:3b'],
        '数据完全留在本机，无需 API Key，默认单并发保护本机内存',
        'Fully local private translation, no API key, tuned for local memory',
        {
            group: 'pro',
            badgeZh: '本地',
            badgeEn: 'Local',
            requiresApiKey: false,
            optionalApiKey: true,
            defaultConcurrency: 1,
            batchLimits: {items: 6, characters: 1800},
            defaultTimeoutMs: 180_000,
        },
    ),
    openaiPreset(
        'compatible',
        '自定义模型接口', 'Custom OpenAI-Compatible',
        '自定义模型', 'Custom API',
        '',
        '',
        [],
        '兼容任意 OpenAI Chat Completions 协议（如 New API / One API / vLLM / LM Studio）',
        'Any OpenAI Chat Completions gateway (New API / vLLM / LM Studio)',
        {
            group: 'pro',
            requiresApiKey: false,
            optionalApiKey: true,
            requiresEndpoint: true,
        },
    ),
]);

const SERVICE_MAP = new Map<string, ZoteroServiceDefinition>(
    ZOTERO_SERVICES.map(def => [def.id, def]),
);

export function isValidZoteroService(value: unknown): value is ZoteroServiceId {
    return typeof value === 'string' && SERVICE_MAP.has(value);
}

export function getZoteroServiceDefinition(id: unknown): ZoteroServiceDefinition {
    if (typeof id === 'string') {
        const hit = SERVICE_MAP.get(id);
        if (hit) return hit;
    }
    return SERVICE_MAP.get('microsoft')!;
}

export function serviceRequiresApiKey(id: unknown): boolean {
    return getZoteroServiceDefinition(id).requiresApiKey;
}

export function serviceSupportsApiKey(id: unknown): boolean {
    const def = getZoteroServiceDefinition(id);
    return def.requiresApiKey || def.optionalApiKey;
}

export function serviceSupportsCustomEndpoint(id: unknown): boolean {
    return getZoteroServiceDefinition(id).supportsCustomEndpoint;
}

export function serviceSupportsModel(id: unknown): boolean {
    return getZoteroServiceDefinition(id).supportsModel;
}

export function serviceSupportsThinkingEffort(id: unknown): boolean {
    return getZoteroServiceDefinition(id).supportsThinkingEffort;
}

export function serviceIsAi(id: unknown): boolean {
    return getZoteroServiceDefinition(id).isAi;
}

export function resolveEffectiveModel(service: unknown, model?: string): string {
    const def = getZoteroServiceDefinition(service);
    const trimmed = typeof model === 'string' ? model.trim() : '';
    return trimmed || def.defaultModel;
}

export function resolveEffectiveEndpoint(service: unknown, endpoint?: string, apiKey?: string): string {
    const def = getZoteroServiceDefinition(service);
    const trimmed = typeof endpoint === 'string' ? endpoint.trim() : '';
    if (trimmed) return trimmed;
    if (def.id === 'deepl') {
        const key = typeof apiKey === 'string' ? apiKey.trim() : '';
        return key && !key.endsWith(':fx')
            ? 'https://api.deepl.com/v2/translate'
            : 'https://api-free.deepl.com/v2/translate';
    }
    return def.defaultEndpoint;
}

/** 格式化当前翻译服务的可读摘要，供工作台 Hero、主工具栏确认菜单与右侧信息栏共用。 */
export function formatServiceDisplayName(
    settings: {service?: unknown; model?: string},
    locale?: string,
    options: {includeModel?: boolean; compact?: boolean} = {},
): string {
    const uiLocale = resolveZoteroLocale(locale);
    const def = getZoteroServiceDefinition(settings.service);
    const base = uiLocale === 'en'
        ? (options.compact ? def.shortLabelEn : def.labelEn)
        : (options.compact ? def.shortLabelZh : def.labelZh);
    if (!options.includeModel || !def.supportsModel) return base;
    const model = resolveEffectiveModel(def.id, settings.model);
    if (!model) return base;
    const shortModel = model.includes('/') ? model.split('/').pop() || model : model;
    return `${base} · ${shortModel}`;
}
