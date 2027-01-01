/**
 * @file src/providers/translation/modelCatalog.ts
 * 文件职责：以只读 GET 请求拉取各多模型翻译供应商的可用模型目录，按适合文本翻译的程度过滤并排序，绝不触发计费生成请求。
 * 主要内容：支持 Google Gemini Models API（含 supportedGenerationMethods 过滤与 nextPageToken 分页）、Anthropic Claude Models API（含 has_more/last_id 分页）以及 OpenAI 与各类 OpenAI-compatible/自定义端点（含 data 数组与顶层数组格式）；复用配置快照、API Key 行修订校验与超时取消上下文，对 404/405/501 安全回退为不支持目录发现。
 * 模块边界：本文件位于 provider 适配层，只负责拉取并规范化模型目录；不修改 Config、不写入存储、不执行翻译或连接测试，错误脱敏与消息路由由 background handler 承担。
 */
import {services} from '@/src/core/config/catalog';
import {method, urls} from '@/src/core/config/constants';
import {getServiceApiKeyRows} from '@/src/core/config/apiKeys';
import {matchesApiKeyCheckRevision} from '@/src/core/config/apiKeyCheckIdentity';
import {parseCustomHeaders, mergeCustomHeaders} from '@/src/core/config/customHeaders';
import {isCustomOpenAIProviderId} from '@/src/core/config/customOpenAI';
import {
    rankProviderCatalogModels,
    supportsProviderModelCatalog,
    type ProviderCatalogModelEntry,
} from '@/src/core/config/featureModels';
import {createHttpStatusError, readJsonResponse} from '@/src/platform/http/errors';
import {
    abortErrorFromSignal,
    cancelUnreadResponseBody,
    createRuntimeAbortContext,
    runtimeFetch,
} from '@/src/platform/http/runtime';
import {createTranslationAbortError} from '@/src/services/translation/errors';
import type {TranslationProviderConfigSnapshot} from '@/src/services/translation/types';
import {appendOptionalBearer, appendOptionalHeader, resolveGeminiEndpoint, resolveHttpProxyUrl} from './auth';
import {parseChatCompletionsEndpoint, resolveOpenAICompatibleEndpoint} from './ai-sdk/endpoints';

export const MODEL_CATALOG_TIMEOUT_MS = 15_000;
const MAX_MODEL_CATALOG_PAGES = 5;

export interface ProviderModelCatalogOptions {
    config?: TranslationProviderConfigSnapshot;
    configSnapshot?: TranslationProviderConfigSnapshot;
    keyIndex?: number;
    keyRevision?: string;
    now?: () => number;
    signal?: AbortSignal;
    timeoutMs?: number;
}

export interface ProviderModelCatalogResult {
    supported: boolean;
    models: string[];
    durationMs: number;
}

interface CatalogRequestPlan {
    protocol: 'gemini' | 'claude' | 'openai';
    url: string;
    headers: Headers;
}

function normalizeTimeoutMs(value: number | undefined): number {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.max(1, Math.min(MODEL_CATALOG_TIMEOUT_MS, Math.trunc(value)))
        : MODEL_CATALOG_TIMEOUT_MS;
}

function resolveGeminiCatalogPlan(snapshot: TranslationProviderConfigSnapshot, apiKey: string): CatalogRequestPlan | null {
    const officialUrl = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000';
    const headers = new Headers();
    let resolved: ReturnType<typeof resolveGeminiEndpoint>;
    try {
        resolved = resolveGeminiEndpoint({
            rawProxy: snapshot.proxy?.[services.gemini],
            officialUrl,
            model: 'model-placeholder',
            apiKey,
        });
    } catch {
        return null;
    }
    if (resolved.usesOfficialEndpoint) {
        appendOptionalHeader(headers, 'x-goog-api-key', apiKey);
        return {
            protocol: 'gemini',
            url: resolved.url,
            headers,
        };
    }
    const parsed = new URL(resolved.url);
    const cleanPath = parsed.pathname.replace(/\/+$/u, '');
    const modelsSegment = cleanPath.match(/^(.*)\/models(?:\/.*)?$/u);
    if (modelsSegment) {
        parsed.pathname = `${modelsSegment[1]}/models`;
    } else if (/\/v1(?:beta)?$/u.test(cleanPath)) {
        parsed.pathname = `${cleanPath}/models`;
    } else {
        return null;
    }
    if (!parsed.searchParams.has('pageSize')) parsed.searchParams.set('pageSize', '1000');
    // 与 gemini.ts 及 credentialBinding 对齐：自定义代理不自动附带 x-goog-api-key，需由 {key} 显式配置。
    return {protocol: 'gemini', url: parsed.toString(), headers};
}

function resolveClaudeCatalogPlan(snapshot: TranslationProviderConfigSnapshot, apiKey: string): CatalogRequestPlan | null {
    let endpoint: string;
    try {
        endpoint = resolveHttpProxyUrl(snapshot.proxy?.[services.claude], String(urls[services.claude]), 'Claude 代理地址');
    } catch {
        return null;
    }
    const parsed = new URL(endpoint);
    const cleanPath = parsed.pathname.replace(/\/+$/u, '');
    if (/\/messages$/u.test(cleanPath)) {
        parsed.pathname = cleanPath.replace(/\/messages$/u, '/models');
    } else if (/\/v1$/u.test(cleanPath)) {
        parsed.pathname = `${cleanPath}/models`;
    } else {
        return null;
    }
    if (!parsed.searchParams.has('limit')) parsed.searchParams.set('limit', '100');
    const headers = new Headers();
    appendOptionalHeader(headers, 'x-api-key', apiKey);
    headers.set('anthropic-version', '2023-06-01');
    headers.set('anthropic-dangerous-direct-browser-access', 'true');
    return {protocol: 'claude', url: parsed.toString(), headers};
}

function resolveOpenAICatalogPlan(
    service: string,
    snapshot: TranslationProviderConfigSnapshot,
    apiKey: string,
): CatalogRequestPlan | null {
    let resolved: ReturnType<typeof resolveOpenAICompatibleEndpoint>;
    try {
        if (service === services.deepseek || service === services.tongyi) {
            const endpoint = snapshot.proxy?.[service]?.trim() || String(urls[service]);
            resolved = parseChatCompletionsEndpoint(endpoint, `${service} 接口地址`);
        } else {
            resolved = resolveOpenAICompatibleEndpoint(service, snapshot);
        }
    } catch {
        return null;
    }
    if (resolved.exactEndpoint) return null;
    const url = new URL(`${resolved.baseURL}/models`);
    if (url.hostname === 'opencode.ai') {
        url.pathname = url.pathname.replace(/^\/inference(\/go)?\/openai\/v1\/models$/u, '/inference$1/v1/models');
    }
    if (resolved.queryParams) {
        for (const [key, value] of Object.entries(resolved.queryParams)) {
            url.searchParams.set(key, value);
        }
    }
    const baseHeaders: Record<string, string> = {};
    if (service === services.azureOpenai && apiKey) baseHeaders['api-key'] = apiKey;
    if (service === services.openrouter) {
        baseHeaders['HTTP-Referer'] = 'https://read.thinkstu.com';
        baseHeaders['X-Title'] = 'FluentRead';
    }
    const customHeaders = isCustomOpenAIProviderId(service) ? parseCustomHeaders(snapshot.customHeaders?.[service]) : undefined;
    const mergedRecord = customHeaders ? mergeCustomHeaders(baseHeaders, customHeaders) : baseHeaders;
    const headers = new Headers(mergedRecord);
    if (service !== services.azureOpenai && !headers.has('authorization')) appendOptionalBearer(headers, apiKey);
    return {protocol: 'openai', url: url.toString(), headers};
}

function resolveCatalogPlan(
    service: string,
    snapshot: TranslationProviderConfigSnapshot,
    apiKey: string,
): CatalogRequestPlan | null {
    if (!supportsProviderModelCatalog(service)) return null;
    if (service === services.gemini) return resolveGeminiCatalogPlan(snapshot, apiKey);
    if (service === services.claude) return resolveClaudeCatalogPlan(snapshot, apiKey);
    return resolveOpenAICatalogPlan(service, snapshot, apiKey);
}

function extractOutputModalities(raw: Record<string, unknown>): string[] | undefined {
    const architecture = raw.architecture && typeof raw.architecture === 'object' && !Array.isArray(raw.architecture)
        ? raw.architecture as Record<string, unknown>
        : undefined;
    if (Array.isArray(architecture?.output_modalities)) {
        const list = architecture.output_modalities.filter((item): item is string => typeof item === 'string');
        if (list.length > 0) return list;
    }
    if (typeof architecture?.modality === 'string' && architecture.modality.includes('->')) {
        const output = architecture.modality.split('->')[1]?.trim();
        if (output) return output.split('+').map((item) => item.trim()).filter(Boolean);
    }
    return undefined;
}

function parseGeminiCatalogEntries(payload: unknown): {entries: ProviderCatalogModelEntry[]; nextPageToken: string} {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Gemini 模型目录返回格式异常');
    }
    const record = payload as Record<string, unknown>;
    const list = Array.isArray(record.models) ? record.models : [];
    const entries: ProviderCatalogModelEntry[] = [];
    for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const modelRecord = item as Record<string, unknown>;
        const rawName = typeof modelRecord.name === 'string' ? modelRecord.name.trim() : '';
        if (!rawName) continue;
        const id = rawName.replace(/^models\//u, '');
        const supportedGenerationMethods = Array.isArray(modelRecord.supportedGenerationMethods)
            ? modelRecord.supportedGenerationMethods.filter((value): value is string => typeof value === 'string')
            : undefined;
        entries.push({id, ...(supportedGenerationMethods ? {supportedGenerationMethods} : {})});
    }
    const nextPageToken = typeof record.nextPageToken === 'string' ? record.nextPageToken.trim() : '';
    return {entries, nextPageToken};
}

function parseClaudeCatalogEntries(payload: unknown): {entries: ProviderCatalogModelEntry[]; nextAfterId: string} {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Claude 模型目录返回格式异常');
    }
    const record = payload as Record<string, unknown>;
    const list = Array.isArray(record.data) ? record.data : [];
    const entries: ProviderCatalogModelEntry[] = [];
    for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const modelRecord = item as Record<string, unknown>;
        const id = typeof modelRecord.id === 'string' ? modelRecord.id.trim() : '';
        if (id) entries.push({id});
    }
    const nextAfterId = record.has_more === true && typeof record.last_id === 'string' ? record.last_id.trim() : '';
    return {entries, nextAfterId};
}

function parseOpenAICatalogEntries(payload: unknown, service: string): ProviderCatalogModelEntry[] {
    const rawList = Array.isArray(payload)
        ? payload
        : payload && typeof payload === 'object' && Array.isArray((payload as Record<string, unknown>).data)
            ? (payload as Record<string, unknown>).data as unknown[]
            : null;
    if (!rawList) throw new Error('模型目录返回格式异常');
    const entries: ProviderCatalogModelEntry[] = [];
    for (const item of rawList) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const modelRecord = item as Record<string, unknown>;
        const rawId = typeof modelRecord.id === 'string'
            ? modelRecord.id.trim()
            : typeof modelRecord.name === 'string'
                ? modelRecord.name.trim()
                : '';
        if (!rawId) continue;
        const id = rawId.replace(/^models\//u, '');
        if (service === services.llmhub) {
            // LLM Hub 以 openai 标记 Chat Completions，openai-response 单独表示 Responses。
            // 兼容没有协议元数据的目录。部分图像模型也会声明 openai。
            const types = modelRecord.supported_endpoint_types;
            if (Array.isArray(types) && types.length > 0 && !types.includes('openai')) continue;
            if (/^gemini-nano-banana(?:-|$)/iu.test(id)) continue;
        }
        const supportedGenerationMethods = Array.isArray(modelRecord.supportedGenerationMethods)
            ? modelRecord.supportedGenerationMethods.filter((value): value is string => typeof value === 'string')
            : undefined;
        const outputModalities = extractOutputModalities(modelRecord);
        const type = typeof modelRecord.type === 'string' ? modelRecord.type : undefined;
        entries.push({
            id,
            ...(supportedGenerationMethods ? {supportedGenerationMethods} : {}),
            ...(outputModalities ? {outputModalities} : {}),
            ...(type ? {type} : {}),
        });
    }
    return entries;
}

function buildPagedUrl(baseUrl: string, param: string, token: string): string {
    const next = new URL(baseUrl);
    next.searchParams.set(param, token);
    return next.toString();
}

function selectCatalogApiKey(
    snapshot: TranslationProviderConfigSnapshot,
    service: string,
    keyIndex?: number,
): string {
    const rows = getServiceApiKeyRows(snapshot, service);
    if (keyIndex !== undefined) {
        return rows[keyIndex]?.trim() || '';
    }
    return rows.find((key) => Boolean(key.trim()))?.trim() || snapshot.token?.[service]?.trim() || '';
}

/** 从供应商的模型目录接口获取可用模型列表并按翻译适用性排序。 */
export async function fetchProviderModelCatalog(
    service: string,
    options: ProviderModelCatalogOptions = {},
): Promise<ProviderModelCatalogResult> {
    if (options.signal?.aborted) throw createTranslationAbortError('模型目录请求已取消');
    const now = options.now ?? Date.now;
    const startedAt = now();
    const snapshot = options.config ?? options.configSnapshot;
    if (options.keyIndex !== undefined && (!Number.isSafeInteger(options.keyIndex) || options.keyIndex < 0)) {
        throw new Error('模型目录 Key 序号无效');
    }
    if (!snapshot) throw new Error('模型目录缺少配置快照');
    if (options.keyRevision !== undefined && !matchesApiKeyCheckRevision(snapshot, service, options.keyRevision)) {
        throw new Error('服务配置已更改，请重新刷新模型列表');
    }
    const apiKey = selectCatalogApiKey(snapshot, service, options.keyIndex);
    const plan = resolveCatalogPlan(service, snapshot, apiKey);
    if (!plan) {
        return {supported: false, models: [], durationMs: Math.max(0, now() - startedAt)};
    }

    const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
    const abortContext = createRuntimeAbortContext(timeoutMs, options.signal);
    try {
        const collected: ProviderCatalogModelEntry[] = [];
        let pageUrl = plan.url;
        const seenTokens = new Set<string>();
        for (let page = 0; page < MAX_MODEL_CATALOG_PAGES; page += 1) {
            const response = await runtimeFetch(pageUrl, {
                method: method.GET,
                headers: plan.headers,
                signal: abortContext.signal,
            });
            if (!response.ok) {
                if (response.status === 404 || response.status === 405 || response.status === 501) {
                    cancelUnreadResponseBody(response);
                    return {supported: false, models: [], durationMs: Math.max(0, now() - startedAt)};
                }
                const error = createHttpStatusError(response, '获取模型列表失败');
                cancelUnreadResponseBody(response);
                throw error;
            }
            const payload = await readJsonResponse<unknown>(response, '模型目录返回的不是有效 JSON', abortContext.signal);
            if (abortContext.signal.aborted) throw abortErrorFromSignal(abortContext.signal);
            if (plan.protocol === 'gemini') {
                const parsed = parseGeminiCatalogEntries(payload);
                collected.push(...parsed.entries);
                if (!parsed.nextPageToken || seenTokens.has(parsed.nextPageToken)) break;
                seenTokens.add(parsed.nextPageToken);
                pageUrl = buildPagedUrl(plan.url, 'pageToken', parsed.nextPageToken);
            } else if (plan.protocol === 'claude') {
                const parsed = parseClaudeCatalogEntries(payload);
                collected.push(...parsed.entries);
                if (!parsed.nextAfterId || seenTokens.has(parsed.nextAfterId)) break;
                seenTokens.add(parsed.nextAfterId);
                pageUrl = buildPagedUrl(plan.url, 'after_id', parsed.nextAfterId);
            } else {
                collected.push(...parseOpenAICatalogEntries(payload, service));
                break;
            }
        }
        return {
            supported: true,
            models: rankProviderCatalogModels(collected),
            durationMs: Math.max(0, now() - startedAt),
        };
    } catch (error) {
        if (abortContext.didTimeout()) {
            throw Object.assign(new Error('获取模型列表超时，请稍后重试。'), {
                name: 'TimeoutError',
                kind: 'timeout',
                retryable: true,
            });
        }
        throw error;
    } finally {
        abortContext.cleanup();
    }
}
