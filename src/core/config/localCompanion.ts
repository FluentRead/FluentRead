/**
 * @file src/core/config/localCompanion.ts
 * 文件职责：定义 FOCP v1.1 本地算力伴侣（Local Companion）的协议版本常量、回环地址校验、配对码校验、能力清单解析与脱敏同步契约。
 * 主要内容：限定仅允许 http://127.0.0.1:<port> 或 http://[::1]:<port> 回环地址，拒绝远程域名、凭据与 Userscript 上下文直连以守住 Origin 防线；提供 192-bit 配对码校验与令牌掩码脱敏、FOCP v1.1 能力发现解析以及自动剥离所有敏感密钥字段的同步信封构造器。
 * 模块边界：纯核心配置与协议校验模块，不发起任何 fetch 网络请求、不访问 browser.storage 或 DOM，供平台客户端、路由器、后台处理器与设置界面共同消费。
 */

import {isSensitiveConfigKey} from './sensitiveKeys';

export const LOCAL_COMPANION_SCHEMA_VERSION = 1 as const;
export const LOCAL_COMPANION_PROTOCOL_NAME = 'fluentread-companion' as const;
export const LOCAL_COMPANION_PROTOCOL_VERSION = '1.1' as const;
export const FOCP_PROTOCOL_ID = 'fluentread-open-capability' as const;
export const DEFAULT_LOCAL_COMPANION_BASE_URL = 'http://127.0.0.1:18745' as const;
export const LOCAL_COMPANION_PAIRING_STORAGE_KEY = 'fluentread.localCompanion.pairing.v1' as const;
export const LOCAL_COMPANION_PREFS_STORAGE_KEY = 'fluentread.localCompanion.prefs.v1' as const;
export const LOCAL_COMPANION_MESSAGE_TYPE = 'fluentReadLocalCompanion' as const;

export const LOCAL_COMPANION_CAPABILITIES = [
    'nmt',
    'lint',
    'ocr',
    'inpainting',
    'asr',
    'tts',
    'llm',
    'stateSync',
] as const;

export type LocalCompanionCapability = typeof LOCAL_COMPANION_CAPABILITIES[number];
export type LocalCompanionConnectionState = 'disabled' | 'disconnected' | 'ready' | 'fallback-browser';

export type LocalCompanionRoutingToggles = Readonly<Record<LocalCompanionCapability, boolean>>;

export interface LocalCompanionPreferences {
    readonly enabled: boolean;
    readonly baseUrl: string;
    readonly routing: LocalCompanionRoutingToggles;
}

export interface CompanionCapabilityDescriptor {
    readonly protocol: string;
    readonly endpoint: string;
    readonly engine?: string;
    readonly model?: string;
    readonly languages?: readonly string[];
    readonly supportsInlineMarkup?: boolean;
}

export function companionChatModel(descriptor?: CompanionCapabilityDescriptor): string | undefined {
    return descriptor?.protocol === 'openai-chat-completions' ? descriptor.model : undefined;
}

export interface CompanionCapabilitiesManifest {
    readonly protocol: typeof FOCP_PROTOCOL_ID;
    readonly version: '1.0' | '1.1';
    readonly service: {
        readonly id: string;
        readonly name: string;
        readonly version: string;
        readonly hardware?: string;
    };
    readonly auth: {
        readonly required: boolean;
        readonly type: 'bearer';
        readonly pairEndpoint: string;
    };
    readonly capabilities: Readonly<Partial<Record<LocalCompanionCapability, CompanionCapabilityDescriptor>>>;
}

export interface CompanionSyncEnvelope {
    readonly schemaVersion: 1;
    readonly source: 'extension' | 'companion';
    readonly revision: string;
    readonly updatedAt: number;
    readonly preferences?: Readonly<Record<string, unknown>>;
    readonly glossary?: {
        readonly revision: string;
        readonly libraries: readonly unknown[];
    };
    readonly vocabularyDelta?: {
        readonly sinceCursor: number;
        readonly nextCursor: number;
        readonly upserts: readonly unknown[];
        readonly deletedIds: readonly string[];
    };
}

export const DEFAULT_LOCAL_COMPANION_ROUTING: LocalCompanionRoutingToggles = {
    nmt: true,
    lint: true,
    ocr: true,
    inpainting: true,
    asr: true,
    tts: true,
    llm: true,
    stateSync: true,
};

export const DEFAULT_LOCAL_COMPANION_PREFERENCES: LocalCompanionPreferences = {
    enabled: false,
    baseUrl: DEFAULT_LOCAL_COMPANION_BASE_URL,
    routing: DEFAULT_LOCAL_COMPANION_ROUTING,
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);
const PAIRING_CODE_192BIT_HEX = /^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{8}){5}$/u;
const PAIRING_CODE_HIGH_ENTROPY = /^[A-Za-z0-9_-]{24,128}$/u;

/** Userscript 运行于任意网页上下文，无受信扩展 Origin，严禁直连 Local Companion。 */
export function isLocalCompanionAllowedContext(browserTarget: string | undefined): boolean {
    return browserTarget !== 'userscript';
}

/**
 * 严格校验本机回环地址：只允许 http://127.0.0.1:<port> 或 http://[::1]:<port>，
 * 拒绝任意远程域名、localhost（防 DNS/hosts 劫持）、https、凭据、查询参数与路径穿越。
 */
export function normalizeLocalCompanionBaseUrl(value: unknown): string {
    if (typeof value !== 'string' || value.length > 256) return '';
    if (/[\u0000-\u001f\u007f]/u.test(value)) return '';
    const trimmed = value.trim();
    if (!trimmed || /\s/u.test(trimmed)) return '';
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:') return '';
        if (!LOOPBACK_HOSTS.has(parsed.hostname)) return '';
        if (!parsed.port) return '';
        const port = Number(parsed.port);
        if (port < 1 || port > 65535) return '';
        if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
        if (parsed.pathname !== '' && parsed.pathname !== '/') return '';
        return parsed.origin;
    } catch {
        return '';
    }
}

export function isValidLocalCompanionBaseUrl(value: unknown): boolean {
    return normalizeLocalCompanionBaseUrl(value) !== '';
}

/** 校验 192-bit 一次性配对码（兼容 6×8 Hex 分组或高熵 base64url 字符串）。 */
export function isValidCompanionPairingCode(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return PAIRING_CODE_192BIT_HEX.test(trimmed) || PAIRING_CODE_HIGH_ENTROPY.test(trimmed);
}

/** 对 Bearer Token 生成脱敏掩码（仅保留末尾 4 位，不向界面暴露完整凭证）。 */
export function maskCompanionToken(token: string | undefined): string {
    if (!token || token.length < 8) return '';
    return `••••${token.slice(-4)}`;
}

/** 归一化本地伴侣持久化偏好，确保默认关闭且端口/路由开关保持合法形态。 */
export function normalizeLocalCompanionPreferences(value: unknown): LocalCompanionPreferences {
    const raw = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Partial<LocalCompanionPreferences>
        : {};
    const normalizedBaseUrl = normalizeLocalCompanionBaseUrl(raw.baseUrl) || DEFAULT_LOCAL_COMPANION_BASE_URL;
    const rawRouting = raw.routing && typeof raw.routing === 'object' && !Array.isArray(raw.routing)
        ? raw.routing as Partial<Record<LocalCompanionCapability, unknown>>
        : {};
    const routing = Object.fromEntries(
        LOCAL_COMPANION_CAPABILITIES.map(cap => [cap, rawRouting[cap] !== false]),
    ) as LocalCompanionRoutingToggles;

    return {
        enabled: raw.enabled === true,
        baseUrl: normalizedBaseUrl,
        routing,
    };
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function isSafeCompanionEndpoint(value: unknown): value is string {
    return typeof value === 'string'
        && value.startsWith('/v1/fluentread/')
        && value.length <= 160
        && !value.includes('..')
        && !/[\u0000-\u0020\u007f?#]/u.test(value);
}

/** 校验并解析伴侣返回的 FOCP v1.0 / v1.1 能力发现清单。 */
export function parseCompanionCapabilities(raw: unknown): CompanionCapabilitiesManifest | null {
    const data = asRecord(raw);
    if (!data) return null;
    if (data.protocol !== FOCP_PROTOCOL_ID) return null;
    if (data.version !== '1.0' && data.version !== '1.1') return null;

    const service = asRecord(data.service);
    if (!service || typeof service.id !== 'string' || !service.id.trim()
        || typeof service.name !== 'string' || !service.name.trim()
        || typeof service.version !== 'string' || !service.version.trim()) {
        return null;
    }

    const auth = asRecord(data.auth);
    if (!auth || typeof auth.required !== 'boolean' || auth.type !== 'bearer'
        || !isSafeCompanionEndpoint(auth.pairEndpoint)) {
        return null;
    }

    const rawCaps = asRecord(data.capabilities);
    if (!rawCaps) return null;

    const capabilities: Partial<Record<LocalCompanionCapability, CompanionCapabilityDescriptor>> = {};
    for (const cap of LOCAL_COMPANION_CAPABILITIES) {
        const entry = asRecord(rawCaps[cap]);
        if (!entry) continue;
        const endpointCandidate = entry.endpoint ?? entry.snapshotEndpoint;
        if (typeof entry.protocol !== 'string' || !isSafeCompanionEndpoint(endpointCandidate)) continue;
        const languages = Array.isArray(entry.languages)
            ? entry.languages.filter((lang): lang is string => typeof lang === 'string' && lang.length <= 32)
            : undefined;
        capabilities[cap] = {
            protocol: entry.protocol,
            endpoint: endpointCandidate,
            ...(typeof entry.model === 'string' ? {model: entry.model} : {}),
            ...(typeof entry.engine === 'string' && entry.engine.trim() ? {engine: entry.engine.trim().slice(0, 64)} : {}),
            ...(languages && languages.length > 0 ? {languages} : {}),
            ...(entry.supportsInlineMarkup === true ? {supportsInlineMarkup: true} : {}),
        };
    }

    return {
        protocol: FOCP_PROTOCOL_ID,
        version: data.version,
        service: {
            id: service.id.trim().slice(0, 64),
            name: service.name.trim().slice(0, 80),
            version: service.version.trim().slice(0, 32),
            ...(typeof service.hardware === 'string' && service.hardware.trim()
                ? {hardware: service.hardware.trim().slice(0, 64)}
                : {}),
        },
        auth: {
            required: auth.required,
            type: 'bearer',
            pairEndpoint: auth.pairEndpoint,
        },
        capabilities,
    };
}

const SAFE_SYNC_PREFERENCE_KEYS = new Set([
    'targetLanguage',
    'sourceLanguage',
    'defaultService',
    'theme',
    'uiLanguage',
    'disabledExtensionDomains',
]);

function stripSensitiveFields(value: unknown, depth = 0): unknown {
    if (depth > 6 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => stripSensitiveFields(item, depth + 1));
    const cleaned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (isSensitiveConfigKey(key)) continue;
        cleaned[key] = stripSensitiveFields(entry, depth + 1);
    }
    return cleaned;
}

/**
 * 构造发送给 Local Companion 的脱敏增量同步信封：
 * 严格白名单保留偏好并递归剥离所有 API Key / Token / Secret 字段，杜绝明文云端密钥下发伴侣。
 */
export function buildDesensitizedSyncEnvelope(input: {
    readonly revision: string;
    readonly updatedAt: number;
    readonly preferences?: Readonly<Record<string, unknown>>;
    readonly glossary?: {readonly revision: string; readonly libraries: readonly unknown[]};
    readonly vocabularyDelta?: {
        readonly sinceCursor: number;
        readonly nextCursor: number;
        readonly upserts: readonly unknown[];
        readonly deletedIds: readonly string[];
    };
}): CompanionSyncEnvelope {
    let safePreferences: Record<string, unknown> | undefined;
    if (input.preferences) {
        const filtered: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(input.preferences)) {
            if (!SAFE_SYNC_PREFERENCE_KEYS.has(key) || isSensitiveConfigKey(key)) continue;
            filtered[key] = stripSensitiveFields(value);
        }
        if (Object.keys(filtered).length > 0) safePreferences = filtered;
    }

    return {
        schemaVersion: LOCAL_COMPANION_SCHEMA_VERSION,
        source: 'extension',
        revision: input.revision,
        updatedAt: input.updatedAt,
        ...(safePreferences ? {preferences: safePreferences} : {}),
        ...(input.glossary
            ? {
                glossary: {
                    revision: input.glossary.revision,
                    libraries: stripSensitiveFields(input.glossary.libraries) as readonly unknown[],
                },
            }
            : {}),
        ...(input.vocabularyDelta
            ? {
                vocabularyDelta: {
                    sinceCursor: input.vocabularyDelta.sinceCursor,
                    nextCursor: input.vocabularyDelta.nextCursor,
                    upserts: stripSensitiveFields(input.vocabularyDelta.upserts) as readonly unknown[],
                    deletedIds: [...input.vocabularyDelta.deletedIds],
                },
            }
            : {}),
    };
}
