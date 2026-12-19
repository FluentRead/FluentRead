/**
 * @file src/core/config/customScriptProvider.ts
 *
 * 文件职责：定义用户自建“脚本翻译服务”的公开配置契约与纯转换函数，供配置归一化、服务目录、设置表单、凭据绑定与 provider 适配器共同复用。
 * 主要内容：校验 `custom-script:` 稳定 ID，规范化名称、公网 HTTPS 端点、请求构造/响应解析脚本与超时预算，校验设置表单草稿，提供服务选项、查找、高熵 ID 生成、不可变增删改、缓存身份摘要与 provider 注册表回退键。
 * 模块边界：本文件属于 core 领域层，只处理不含凭据的公开 profile；API Key 继续由 Config.token[serviceId] 持有，脚本在 src/core/sandbox 的 QuickJS 沙箱中执行；本文件不读写存储、不访问扩展 API，也不发起网络请求，也不引入沙箱 WASM 依赖。
 */

import {isPublicMirrorHostname} from '@/src/core/edge-ai/mirrorPolicy';
import {isRecord} from '@/src/shared/function/guards';
import {sha256Hex} from '@/src/shared/function/sha256';

export const CUSTOM_SCRIPT_PROVIDER_ID_PREFIX = 'custom-script:' as const;
/** provider registry 中承载所有脚本服务的适配器键；真实服务 ID 带稳定后缀，由适配器从配置快照解析。 */
export const CUSTOM_SCRIPT_PROVIDER_REGISTRY_KEY = 'custom-script' as const;
export const MAX_CUSTOM_SCRIPT_PROVIDERS = 20 as const;
export const MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH = 80 as const;
export const MAX_CUSTOM_SCRIPT_PROVIDER_ENDPOINT_LENGTH = 2_048 as const;
/** 与 QuickJS 沙箱默认的 maxScriptLength 保持一致；此处不导入沙箱以免把 WASM 拉进配置依赖图。 */
export const MAX_CUSTOM_SCRIPT_LENGTH = 16 * 1024;
export const CUSTOM_SCRIPT_TIMEOUT_MIN_MS = 1_000 as const;
export const CUSTOM_SCRIPT_TIMEOUT_MAX_MS = 60_000 as const;
export const DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS = 15_000 as const;

const CUSTOM_SCRIPT_PROVIDER_SUFFIX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const CUSTOM_SCRIPT_PROVIDER_ID_ATTEMPTS = 32;
let fallbackIdSequence = 0;

export interface CustomScriptProvider {
    id: string;
    name: string;
    /** 公网 HTTPS 地址；作为 `input.endpoint` 传给请求构造脚本，真实请求 URL 仍由脚本返回并再次经 SSRF 守卫校验。 */
    endpoint: string;
    buildRequestScript: string;
    parseResponseScript: string;
    /** 单次网络请求预算（毫秒）。 */
    timeoutMs: number;
}

export interface CustomScriptProviderDraft {
    name: string;
    endpoint: string;
    apiKey: string;
    buildRequestScript: string;
    parseResponseScript: string;
    timeoutMs: number | string;
}

export type CustomScriptProviderDraftField = 'name' | 'endpoint' | 'buildRequestScript' | 'parseResponseScript' | 'timeoutMs';

/** 值是 i18n 语义键，供设置界面用 t() 翻译。 */
export type CustomScriptProviderDraftErrors = Partial<Record<CustomScriptProviderDraftField, string>>;

export interface CustomScriptProviderDraftResult {
    valid: boolean;
    errors: CustomScriptProviderDraftErrors;
    value: CustomScriptProviderDraft & {timeoutMs: number};
}

export interface CustomScriptServiceOption {
    value: string;
    label: string;
    description?: string;
    disabled?: boolean;
}

function boundedString(value: unknown, maximumLength: number): string {
    return typeof value === 'string' ? value.trim().slice(0, maximumLength).trim() : '';
}

function ownValue(provider: Record<string, unknown>, field: string): unknown {
    return Object.prototype.hasOwnProperty.call(provider, field) ? provider[field] : undefined;
}

/** 只接受 `custom-script:` 前缀加稳定后缀，截断或空后缀不能变成另一服务。 */
export function isCustomScriptProviderId(value: unknown): value is string {
    return typeof value === 'string'
        && value.startsWith(CUSTOM_SCRIPT_PROVIDER_ID_PREFIX)
        && CUSTOM_SCRIPT_PROVIDER_SUFFIX.test(value.slice(CUSTOM_SCRIPT_PROVIDER_ID_PREFIX.length));
}

/**
 * 端点只做形状预检：必须是不含凭据与哈希的公网 HTTPS。
 * 真正的 SSRF 守卫在运行时由沙箱桥对脚本返回的最终 URL 再执行一次。
 */
export function isValidCustomScriptEndpoint(value: unknown): value is string {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_CUSTOM_SCRIPT_PROVIDER_ENDPOINT_LENGTH) return false;
    try {
        const parsed = new URL(value.trim());
        return parsed.protocol === 'https:'
            && !parsed.username && !parsed.password && !parsed.hash
            && isPublicMirrorHostname(parsed.hostname);
    } catch {
        return false;
    }
}

export function normalizeCustomScriptTimeoutMs(value: unknown): number {
    const numeric = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof numeric === 'number' && Number.isFinite(numeric)
        ? Math.min(CUSTOM_SCRIPT_TIMEOUT_MAX_MS, Math.max(CUSTOM_SCRIPT_TIMEOUT_MIN_MS, Math.trunc(numeric)))
        : DEFAULT_CUSTOM_SCRIPT_TIMEOUT_MS;
}

function normalizeScript(value: unknown): string {
    return typeof value === 'string' && value.trim() && value.length <= MAX_CUSTOM_SCRIPT_LENGTH ? value : '';
}

/**
 * 将导入或存储中的 profile 列表收敛为可持久化结构。脚本缺失/超长或 ID 非法的项被忽略，
 * 重复 ID 保留第一项；不生成随机 ID，可在每次配置读取时安全重复执行。
 */
export function normalizeCustomScriptProviders(value: unknown): CustomScriptProvider[] {
    if (!Array.isArray(value)) return [];
    const providers: CustomScriptProvider[] = [];
    const seenIds = new Set<string>();
    for (const item of value) {
        if (providers.length >= MAX_CUSTOM_SCRIPT_PROVIDERS) break;
        if (!isRecord(item)) continue;
        const rawId = ownValue(item, 'id');
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!isCustomScriptProviderId(id) || seenIds.has(id)) continue;
        const buildRequestScript = normalizeScript(ownValue(item, 'buildRequestScript'));
        const parseResponseScript = normalizeScript(ownValue(item, 'parseResponseScript'));
        if (!buildRequestScript || !parseResponseScript) continue;
        seenIds.add(id);
        const rawEndpoint = boundedString(ownValue(item, 'endpoint'), MAX_CUSTOM_SCRIPT_PROVIDER_ENDPOINT_LENGTH);
        providers.push({
            id,
            name: boundedString(ownValue(item, 'name'), MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH)
                || `脚本翻译 ${providers.length + 1}`,
            endpoint: isValidCustomScriptEndpoint(rawEndpoint) ? rawEndpoint : '',
            buildRequestScript,
            parseResponseScript,
            timeoutMs: normalizeCustomScriptTimeoutMs(ownValue(item, 'timeoutMs')),
        });
    }
    return providers;
}

/** 校验设置表单草稿；错误值为 i18n 语义键，成功时返回已 trim 的规范值。 */
export function validateCustomScriptProviderDraft(draft: CustomScriptProviderDraft): CustomScriptProviderDraftResult {
    const name = draft.name.trim();
    const endpoint = draft.endpoint.trim();
    const rawTimeout = typeof draft.timeoutMs === 'string' ? draft.timeoutMs.trim() : draft.timeoutMs;
    const timeoutNumber = typeof rawTimeout === 'string' ? (rawTimeout === '' ? Number.NaN : Number(rawTimeout)) : rawTimeout;
    const errors: CustomScriptProviderDraftErrors = {};
    if (!name) errors.name = 'settings.services.script.error.nameRequired';
    else if (name.length > MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH) errors.name = 'settings.services.script.error.nameTooLong';
    if (!isValidCustomScriptEndpoint(endpoint)) errors.endpoint = 'settings.services.script.error.endpointInvalid';
    if (!draft.buildRequestScript.trim()) errors.buildRequestScript = 'settings.services.script.error.scriptRequired';
    else if (draft.buildRequestScript.length > MAX_CUSTOM_SCRIPT_LENGTH) errors.buildRequestScript = 'settings.services.script.error.scriptTooLong';
    if (!draft.parseResponseScript.trim()) errors.parseResponseScript = 'settings.services.script.error.scriptRequired';
    else if (draft.parseResponseScript.length > MAX_CUSTOM_SCRIPT_LENGTH) errors.parseResponseScript = 'settings.services.script.error.scriptTooLong';
    if (!Number.isInteger(timeoutNumber)
        || (timeoutNumber as number) < CUSTOM_SCRIPT_TIMEOUT_MIN_MS
        || (timeoutNumber as number) > CUSTOM_SCRIPT_TIMEOUT_MAX_MS) {
        errors.timeoutMs = 'settings.services.script.error.timeoutInvalid';
    }
    return {
        valid: Object.keys(errors).length === 0,
        errors,
        value: {
            name,
            endpoint,
            apiKey: draft.apiKey.trim(),
            buildRequestScript: draft.buildRequestScript,
            parseResponseScript: draft.parseResponseScript,
            timeoutMs: normalizeCustomScriptTimeoutMs(timeoutNumber),
        },
    };
}

export function getCustomScriptProvider(
    providers: readonly CustomScriptProvider[] | undefined,
    serviceId: string,
): CustomScriptProvider | undefined {
    return providers?.find((provider) => provider.id === serviceId);
}

export function isConfiguredCustomScriptProvider(
    providers: readonly CustomScriptProvider[] | undefined,
    serviceId: string,
): boolean {
    return getCustomScriptProvider(providers, serviceId) !== undefined;
}

export function getCustomScriptProviderLabel(
    providers: readonly CustomScriptProvider[] | undefined,
    serviceId: string,
): string {
    return getCustomScriptProvider(providers, serviceId)?.name || serviceId;
}

export function getCustomScriptServiceOptions(
    providers: readonly CustomScriptProvider[] | undefined,
): CustomScriptServiceOption[] {
    return (providers || []).map((provider) => ({
        value: provider.id,
        label: provider.name,
        description: provider.endpoint || '脚本翻译服务',
    }));
}

/** 在服务目录末尾追加脚本服务；传入列表中陈旧的脚本项会先被剔除，避免重复。 */
export function withCustomScriptServiceOptions<T extends CustomScriptServiceOption>(
    options: readonly T[],
    providers: readonly CustomScriptProvider[] | undefined,
): Array<T | CustomScriptServiceOption> {
    return [
        ...options.filter((option) => !isCustomScriptProviderId(option.value)),
        ...getCustomScriptServiceOptions(providers),
    ];
}

function createCustomScriptProviderIdSuffix(): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
    fallbackIdSequence = (fallbackIdSequence + 1) % Number.MAX_SAFE_INTEGER;
    return [
        Date.now().toString(36),
        fallbackIdSequence.toString(36),
        Math.random().toString(36).slice(2, 14),
    ].join('-');
}

/** 生成高熵且未被占用的稳定 ID；不复用已删除服务的身份，避免历史用量、凭据或缓存误归属。 */
export function createNextCustomScriptProviderId(
    providers: readonly CustomScriptProvider[] | undefined,
    createSuffix: () => string = createCustomScriptProviderIdSuffix,
): string {
    const used = new Set((providers || []).map((provider) => provider.id));
    for (let attempt = 0; attempt < CUSTOM_SCRIPT_PROVIDER_ID_ATTEMPTS; attempt += 1) {
        const rawSuffix = createSuffix();
        const suffix = typeof rawSuffix === 'string' ? rawSuffix.trim() : '';
        const candidate = `${CUSTOM_SCRIPT_PROVIDER_ID_PREFIX}${suffix}`;
        if (isCustomScriptProviderId(candidate) && !used.has(candidate)) return candidate;
    }
    throw new Error('无法生成唯一的脚本服务 ID');
}

export function removeCustomScriptProvider(
    providers: readonly CustomScriptProvider[] | undefined,
    serviceId: string,
): CustomScriptProvider[] {
    return (providers || []).filter((provider) => provider.id !== serviceId).map((provider) => ({...provider}));
}

/** 不可变地更新一个已存在服务的公开字段；未知 ID 返回原内容的副本，结果仍经规范化收敛。 */
export function updateCustomScriptProvider(
    providers: readonly CustomScriptProvider[] | undefined,
    serviceId: string,
    patch: Partial<Omit<CustomScriptProvider, 'id'>>,
): CustomScriptProvider[] {
    return normalizeCustomScriptProviders((providers || []).map((provider) => (
        provider.id === serviceId ? {...provider, ...patch} : provider
    )));
}

/**
 * 翻译缓存与在途去重的身份摘要：端点、两段脚本与超时中任一项变化都必须使旧译文失效，
 * 但摘要本身不包含脚本原文，避免把用户代码写进缓存键。
 */
export function getCustomScriptProviderIdentity(
    providers: readonly CustomScriptProvider[] | undefined,
    serviceId: string,
): string {
    const provider = getCustomScriptProvider(providers, serviceId);
    if (!provider) return '';
    return `script:${provider.endpoint}#${sha256Hex(JSON.stringify([
        provider.buildRequestScript,
        provider.parseResponseScript,
        provider.timeoutMs,
    ])).slice(0, 16)}`;
}

/** 脚本服务不在 registry 中逐 ID 登记；调用方用此键回退到共享脚本适配器。 */
export function getCustomScriptRegistryKey(service: string): typeof CUSTOM_SCRIPT_PROVIDER_REGISTRY_KEY | undefined {
    return isCustomScriptProviderId(service) ? CUSTOM_SCRIPT_PROVIDER_REGISTRY_KEY : undefined;
}
