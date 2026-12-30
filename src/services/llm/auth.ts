/**
 * @file src/services/llm/auth.ts
 * 文件职责：提供共享 LLM 鉴权头、代理 URL 校验、Gemini 代理端点策略以及智谱 JWT 签名与缓存工具。
 * 主要内容：导出 appendOptionalBearer、appendOptionalHeader、appendVendorSessionHeaders、resolveHttpProxyUrl、resolveGeminiEndpoint、signZhipuJwt 与 clearZhipuJwtCache，供翻译 provider 与阅读/写作 Harness 共用。
 * 模块边界：位于 src/services/llm 共享协议层，零 config/store 依赖；不访问网络、不管理页面 DOM 或配置持久化。
 */

import {services} from '@/src/core/config/catalog';
import {hmacSha256Base64Url} from '@/src/shared/crypto/lightCrypto';
import {bytesToBase64Url} from '@/src/shared/function/base64';
import {sha256Hex} from '@/src/shared/function/sha256';

const UTF8_ENCODER = new TextEncoder();
const ZHIPU_JWT_TTL_MS = 24 * 60 * 60 * 1000;
const ZHIPU_JWT_REFRESH_BUFFER_MS = 60 * 1000;
const ZHIPU_JWT_CACHE_MAX_ENTRIES = 64;
const zhipuJwtCache = new Map<string, {token: string; expiresAt: number}>();

export function appendOptionalBearer(headers: Headers, token?: string): void {
    const trimmedToken = token?.trim();
    appendOptionalHeader(headers, 'Authorization', trimmedToken ? `Bearer ${trimmedToken}` : '');
}

export function appendOptionalHeader(headers: Headers, name: string, value?: string): void {
    const trimmedValue = value?.trim();
    if (trimmedValue) headers.set(name, trimmedValue);
}

function safeHostname(endpointUrl: string): string {
    try {
        return new URL(endpointUrl).hostname.toLowerCase();
    } catch {
        return '';
    }
}

/** 仅对精确官方域名附加逐请求随机临时会话头，避免跨站点关联并满足服务端必填校验。 */
export function appendVendorSessionHeaders(
    headers: Record<string, string>,
    service: string,
    endpointUrl: string,
): void {
    const hostname = safeHostname(endpointUrl);
    if ((service === services.opencodeZen || service === services.opencodeGo) && hostname === 'opencode.ai') {
        headers['x-opencode-session'] = `ses_fr_${crypto.randomUUID()}`;
    }
    if (service === services.commandcode && hostname === 'api.commandcode.ai') {
        headers['CommandCode-Session-Id'] = `fr_${crypto.randomUUID()}`;
    }
}

/**
 * 统一规范化并校验可选代理 URL：纯空白回退官方地址，非空地址必须为合法 http/https URL 并剥离 fragment。
 */
export function resolveHttpProxyUrl(
    rawProxy: string | undefined,
    fallbackUrl: string,
    label = '代理地址',
): string {
    const trimmed = rawProxy?.trim() || '';
    if (!trimmed) return fallbackUrl;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`${label}格式不正确`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`${label}仅支持 HTTP 或 HTTPS 协议`);
    }
    parsed.hash = '';
    return parsed.toString();
}

export interface GeminiEndpointOptions {
    rawProxy?: string;
    officialUrl: string;
    model?: string;
    apiKey?: string;
}

export interface ResolvedGeminiEndpoint {
    url: string;
    usesOfficialEndpoint: boolean;
}

/**
 * 统一 Gemini 端点解析：仅官方直连可自动附带 x-goog-api-key，自定义代理须通过 {key} 显式传递，
 * 与 credentialBinding 保留 Gemini Key 的安全边界保持一致。
 */
export function resolveGeminiEndpoint(options: GeminiEndpointOptions): ResolvedGeminiEndpoint {
    const trimmedProxy = options.rawProxy?.trim() || '';
    if (!trimmedProxy) {
        return {url: options.officialUrl, usesOfficialEndpoint: true};
    }
    const expanded = trimmedProxy
        .replace(/\{model\}/gu, () => encodeURIComponent(options.model ?? ''))
        .replace(/\{key\}/gu, () => encodeURIComponent(options.apiKey ?? ''));
    return {
        url: resolveHttpProxyUrl(expanded, options.officialUrl, 'Gemini 代理地址'),
        usesOfficialEndpoint: false,
    };
}

/**
 * 统一签发并缓存智谱 BigModel JWT：先 trim、使用 UTF-8 安全 Base64URL、以 SHA-256 哈希作缓存键，
 * 并在到期前 60 秒提前重签，避免边界 401 与明文 Key 滞留 Map 键。
 */
export function signZhipuJwt(apiKey: string | undefined, scope = 'zhipu'): string {
    const trimmed = apiKey?.trim() || '';
    const dotIndex = trimmed.indexOf('.');
    const id = dotIndex > 0 ? trimmed.slice(0, dotIndex) : '';
    const secret = dotIndex > 0 ? trimmed.slice(dotIndex + 1) : '';
    if (!id || !secret) {
        throw new Error('无法生成令牌：智谱 API Key 格式不正确，应为 id.secret');
    }

    const nowMs = Date.now();
    const cacheKey = sha256Hex(`${scope}\0${trimmed}`);
    const cached = zhipuJwtCache.get(cacheKey);
    if (cached && cached.expiresAt - ZHIPU_JWT_REFRESH_BUFFER_MS > nowMs) {
        return cached.token;
    }

    const nowSec = Math.floor(nowMs / 1000);
    const expSec = nowSec + Math.floor(ZHIPU_JWT_TTL_MS / 1000);
    const encodedHeader = bytesToBase64Url(UTF8_ENCODER.encode(JSON.stringify({alg: 'HS256', sign_type: 'SIGN', typ: 'JWT'})));
    const encodedPayload = bytesToBase64Url(UTF8_ENCODER.encode(JSON.stringify({api_key: id, exp: expSec, timestamp: nowSec})));
    const signature = hmacSha256Base64Url(`${encodedHeader}.${encodedPayload}`, secret);
    const token = `${encodedHeader}.${encodedPayload}.${signature}`;

    zhipuJwtCache.delete(cacheKey);
    zhipuJwtCache.set(cacheKey, {token, expiresAt: expSec * 1000});
    if (zhipuJwtCache.size > ZHIPU_JWT_CACHE_MAX_ENTRIES) {
        zhipuJwtCache.delete(zhipuJwtCache.keys().next().value!);
    }
    return token;
}

/** 仅供测试清理智谱内存 JWT 缓存。 */
export function clearZhipuJwtCache(): void {
    zhipuJwtCache.clear();
}
