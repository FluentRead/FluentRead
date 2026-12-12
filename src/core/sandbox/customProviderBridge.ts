/**
 * @file src/core/sandbox/customProviderBridge.ts
 * 文件职责：封装自定义翻译 Provider 的 QuickJS 沙箱请求构造与响应解析管线，提供严格网络安全与结果契约守卫。
 * 主要内容：实现 `buildCustomProviderRequest`、`parseCustomProviderResponse`、单句/批量执行管线、公网 HTTPS SSRF 校验、受限 HTTP 头过滤与稳定错误映射。
 * 模块边界：位于 src/core/sandbox 纯领域适配层，通过调用方注入传输端口执行请求，不直接调用全局 fetch、不读取配置存储且不进入 src/providers/translation。
 */

import {isPublicMirrorHostname} from '@/src/core/edge-ai/mirrorPolicy';
import {getErrorMessage, isPlainRecord} from '@/src/shared/function/guards';
import {SandboxError, type QuickJsSandboxLimits, type SandboxErrorCode} from './quickjs';
import {runProviderTransformScript} from './transforms';

export type CustomProviderBridgeErrorCode =
    | 'INVALID_REQUEST_URL'
    | 'INVALID_HEADERS'
    | 'INVALID_METHOD'
    | 'INVALID_REQUEST_SPEC'
    | 'INVALID_RESPONSE_RESULT'
    | 'SANDBOX_ERROR'
    | 'TRANSPORT_ERROR';

export class CustomProviderBridgeError extends Error {
    readonly code: CustomProviderBridgeErrorCode;
    readonly sandboxCode?: SandboxErrorCode;

    constructor(code: CustomProviderBridgeErrorCode, message: string, sandboxCode?: SandboxErrorCode) {
        super(message);
        this.name = 'CustomProviderBridgeError';
        this.code = code;
        if (sandboxCode !== undefined) this.sandboxCode = sandboxCode;
    }
}

export type CustomProviderHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH';

export interface CustomProviderTranslationInput {
    texts: readonly string[];
    from: string;
    to: string;
    apiKey?: string;
    model?: string;
    endpoint?: string;
    extra?: Record<string, unknown>;
}

export interface CustomProviderHttpRequest {
    url: string;
    method: CustomProviderHttpMethod;
    headers: Record<string, string>;
    body?: string;
}

export interface CustomProviderHttpResponse {
    status: number;
    headers: Record<string, string>;
    body: string;
    json?: unknown;
}

export interface CustomProviderScriptConfig {
    buildRequestScript: string;
    parseResponseScript: string;
    limits?: Partial<QuickJsSandboxLimits>;
}

export type CustomProviderTransport = (request: CustomProviderHttpRequest) => Promise<CustomProviderHttpResponse>;

const ALLOWED_METHODS = new Set<CustomProviderHttpMethod>(['GET', 'POST', 'PUT', 'PATCH']);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]{1,64}$/u;
const HEADER_CRLF_RE = /[\r\n\0]/u;
const MAX_URL_LENGTH = 2048;
const MAX_HEADER_COUNT = 32;
const MAX_HEADER_VALUE_LENGTH = 4096;

const FORBIDDEN_HEADER_NAMES = new Set([
    'host',
    'cookie',
    'cookie2',
    'set-cookie',
    'origin',
    'referer',
    'connection',
    'keep-alive',
    'transfer-encoding',
    'content-length',
    'te',
    'trailer',
    'upgrade',
    'proxy-authorization',
    'proxy-connection',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'forwarded',
]);

function isForbiddenHeaderName(name: string): boolean {
    const lower = name.toLowerCase();
    return FORBIDDEN_HEADER_NAMES.has(lower) || lower.startsWith('sec-') || lower.startsWith('proxy-');
}

/** 校验自定义 Provider 目标地址：强制公网 HTTPS、禁止认证信息与哈希、阻断内网/回环 SSRF。 */
export function validateCustomProviderUrl(rawUrl: unknown): string {
    if (typeof rawUrl !== 'string') {
        throw new CustomProviderBridgeError('INVALID_REQUEST_URL', 'Custom provider request URL must be a string');
    }
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
        throw new CustomProviderBridgeError('INVALID_REQUEST_URL', 'Custom provider request URL is empty or too long');
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new CustomProviderBridgeError('INVALID_REQUEST_URL', 'Custom provider request URL is invalid');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
        throw new CustomProviderBridgeError('INVALID_REQUEST_URL', 'Custom provider URL must be HTTPS without credentials or hash');
    }
    const rawHostMatch = /^https:\/\/([^/?#@]+)/iu.exec(trimmed);
    const rawHost = rawHostMatch![1]!.replace(/:\d+$/u, '');
    if (!isPublicMirrorHostname(rawHost) || !isPublicMirrorHostname(parsed.hostname)) {
        throw new CustomProviderBridgeError('INVALID_REQUEST_URL', 'Custom provider URL must target a public host');
    }
    return parsed.toString();
}

/** 过滤自定义 Provider 脚本输出的 HTTP 请求头，剔除受限安全头并拒绝非法头名或 CRLF 注入。 */
export function sanitizeCustomProviderHeaders(rawHeaders: unknown): Record<string, string> {
    if (rawHeaders === undefined) return {};
    if (!isPlainRecord(rawHeaders)) {
        throw new CustomProviderBridgeError('INVALID_HEADERS', 'Custom provider headers must be a plain object');
    }
    const entries = Object.entries(rawHeaders);
    if (entries.length > MAX_HEADER_COUNT) {
        throw new CustomProviderBridgeError('INVALID_HEADERS', 'Custom provider headers exceed maximum count');
    }
    const sanitized: Record<string, string> = {};
    for (const [rawName, rawValue] of entries) {
        const name = rawName.trim();
        if (!HEADER_NAME_RE.test(name)) {
            throw new CustomProviderBridgeError('INVALID_HEADERS', `Invalid HTTP header name: ${rawName}`);
        }
        if (isForbiddenHeaderName(name)) continue;
        if (typeof rawValue !== 'string' || rawValue.length > MAX_HEADER_VALUE_LENGTH || HEADER_CRLF_RE.test(rawValue)) {
            throw new CustomProviderBridgeError('INVALID_HEADERS', `Invalid HTTP header value for ${name}`);
        }
        sanitized[name] = rawValue;
    }
    return sanitized;
}

function mapSandboxError(error: unknown, stage: string): never {
    if (error instanceof SandboxError) {
        throw new CustomProviderBridgeError('SANDBOX_ERROR', `Custom provider ${stage} failed: ${error.message}`, error.code);
    }
    throw new CustomProviderBridgeError('SANDBOX_ERROR', `Custom provider ${stage} failed: ${getErrorMessage(error)}`);
}

/** 在沙箱中执行 `buildRequest` 脚本，并校验生成的安全 HTTPS 请求描述。 */
export async function buildCustomProviderRequest(
    script: string,
    input: CustomProviderTranslationInput,
    limits?: Partial<QuickJsSandboxLimits>,
): Promise<CustomProviderHttpRequest> {
    let rawSpec: unknown;
    try {
        rawSpec = await runProviderTransformScript(script, input, limits);
    } catch (error) {
        mapSandboxError(error, 'buildRequest');
    }

    if (!isPlainRecord(rawSpec)) {
        throw new CustomProviderBridgeError('INVALID_REQUEST_SPEC', 'buildRequest script must return an object');
    }

    const url = validateCustomProviderUrl(rawSpec.url);
    const rawMethod = rawSpec.method === undefined ? 'POST' : rawSpec.method;
    if (typeof rawMethod !== 'string') {
        throw new CustomProviderBridgeError('INVALID_METHOD', 'HTTP method must be a string');
    }
    const method = rawMethod.trim().toUpperCase() as CustomProviderHttpMethod;
    if (!ALLOWED_METHODS.has(method)) {
        throw new CustomProviderBridgeError('INVALID_METHOD', `Unsupported HTTP method: ${rawMethod}`);
    }

    const headers = sanitizeCustomProviderHeaders(rawSpec.headers);
    let body: string | undefined;
    if (rawSpec.body !== undefined) {
        if (method === 'GET') {
            throw new CustomProviderBridgeError('INVALID_REQUEST_SPEC', 'GET request cannot include a body');
        }
        if (typeof rawSpec.body === 'string') {
            body = rawSpec.body;
        } else if (isPlainRecord(rawSpec.body) || Array.isArray(rawSpec.body)) {
            body = JSON.stringify(rawSpec.body);
        } else {
            throw new CustomProviderBridgeError('INVALID_REQUEST_SPEC', 'Request body must be a string, array, or plain object');
        }
    }

    return body === undefined ? {url, method, headers} : {url, method, headers, body};
}

/** 在沙箱中执行 `parseResponse` 脚本，将单句或批量译文结果归一化为定长字符串数组。 */
export async function parseCustomProviderResponse(
    script: string,
    response: CustomProviderHttpResponse,
    expectedCount: number,
    limits?: Partial<QuickJsSandboxLimits>,
): Promise<string[]> {
    let rawOutput: unknown;
    try {
        rawOutput = await runProviderTransformScript(
            script,
            {
                status: response.status,
                headers: response.headers,
                body: response.body,
                json: response.json,
                expectedCount,
            },
            limits,
        );
    } catch (error) {
        mapSandboxError(error, 'parseResponse');
    }

    if (expectedCount === 1 && typeof rawOutput === 'string') {
        return [rawOutput];
    }
    if (Array.isArray(rawOutput)
        && rawOutput.length === expectedCount
        && rawOutput.every((item): item is string => typeof item === 'string')) {
        return rawOutput;
    }
    throw new CustomProviderBridgeError(
        'INVALID_RESPONSE_RESULT',
        `parseResponse script must return ${expectedCount === 1 ? 'a string or ' : ''}a string array of length ${expectedCount}`,
    );
}

function tryParseJson(body: string): unknown {
    try {
        return JSON.parse(body);
    } catch {
        return undefined;
    }
}

/** 执行完整的自定义 Provider 批量翻译沙箱管线：构造请求 -> 调用传输端口 -> 解析译文。 */
export async function executeCustomProviderTranslation(
    config: CustomProviderScriptConfig,
    input: CustomProviderTranslationInput,
    transport: CustomProviderTransport,
): Promise<string[]> {
    if (input.texts.length === 0) return [];
    const request = await buildCustomProviderRequest(config.buildRequestScript, input, config.limits);
    let response: CustomProviderHttpResponse;
    try {
        response = await transport(request);
    } catch (error) {
        throw new CustomProviderBridgeError('TRANSPORT_ERROR', `Custom provider transport failed: ${getErrorMessage(error)}`);
    }
    const enriched: CustomProviderHttpResponse = response.json === undefined
        ? {...response, json: tryParseJson(response.body)}
        : response;
    return parseCustomProviderResponse(config.parseResponseScript, enriched, input.texts.length, config.limits);
}

/** 执行单句自定义 Provider 翻译沙箱管线，返回唯一译文字符串。 */
export async function executeCustomProviderSingle(
    config: CustomProviderScriptConfig,
    input: Omit<CustomProviderTranslationInput, 'texts'> & {text: string},
    transport: CustomProviderTransport,
): Promise<string> {
    const {text, ...rest} = input;
    const results = await executeCustomProviderTranslation(config, {...rest, texts: [text]}, transport);
    return results[0]!;
}
