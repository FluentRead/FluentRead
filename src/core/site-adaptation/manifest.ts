/**
 * @file src/core/site-adaptation/manifest.ts
 * 文件职责：定义并验证站点适配热更新清单 v2（Manifest v2）的签名信封、防路径穿越规则与社区订阅源安全边界。
 * 主要内容：实现 SAFE_MANIFEST_ARTIFACT_PATH_RE 严格相对路径校验、ECDSA P-256 多密钥轮换验签、扩展最低版本门槛检查、复用 mirrorPolicy.ts 的 L4 社区订阅源公网 HTTPS SSRF 校验，以及 Safari MV2 未授权宿主降级状态分类。
 * 模块边界：纯协议解析与加密验签逻辑，不直接发起网络请求、不读写持久存储、不操作 DOM，也不包含任何脚本执行能力。
 */

import {normalizeCustomMirrorUrl} from '@/src/core/edge-ai/mirrorPolicy';
import {parseSiteRulePack, SITE_RULE_LIMITS} from './schema';
import type {SiteRulePack} from './types';

export const SITE_RULE_MANIFEST_FORMAT = 2 as const;
export const MANIFEST_SIGNING_CONTEXT = 'FluentRead site rules manifest v2\n';
export const SITE_RULE_MANIFEST_MAX_BYTES = 64 * 1024;

/** 严格相对路径白名单：仅允许 full/ 与 diffs/ 下的单层 JSON 文件，禁止 ..、前导 /、协议头、查询串与反斜杠。 */
export const SAFE_MANIFEST_ARTIFACT_PATH_RE = /^(?:full|diffs)\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.json$/u;

export const COMMUNITY_SUBSCRIPTION_LIMITS = Object.freeze({
    maxSources: 8,
    maxRules: 500,
    maxBytes: 512 * 1024,
});

export type SiteRuleChannel = 'official' | 'community-curated';

export type SiteRuleSourceStatus =
    | 'ok'
    | 'not-modified'
    | 'network-error'
    | 'permission-required'
    | 'verification-failed';

export interface SiteRuleManifestArtifact {
    path: string;
    sha256: string;
    byteLength: number;
}

export interface SiteRuleManifestDiffEntry extends SiteRuleManifestArtifact {
    fromRevision: number;
}

export interface SiteRuleManifestPayload {
    channel: SiteRuleChannel;
    revision: number;
    publishedAt: string;
    minimumExtensionVersion: string;
    minDiffBaseRevision: number;
    fullPack: SiteRuleManifestArtifact;
    diffs: SiteRuleManifestDiffEntry[];
    emergencyDisabledRuleIds?: string[];
    revokedRevisions?: number[];
}

export interface SignedSiteRuleManifestEnvelope {
    format: typeof SITE_RULE_MANIFEST_FORMAT;
    payload: string;
    signature: string;
    keyId: string;
}

export interface VerifiedSiteRuleManifest {
    keyId: string;
    payload: SiteRuleManifestPayload;
}

export interface PersistedRuleSourceState {
    sourceId: string;
    etag: string | null;
    lastManifestRevision: number;
    activePackRevision: number;
    activePackSha256: string;
    lastSuccessAt: number;
    nextRetryAt: number;
    consecutiveFailures: number;
    lastStatus: SiteRuleSourceStatus;
}

export type CommunitySubscriptionValidationResult =
    | {ok: true; pack: SiteRulePack}
    | {ok: false; reason: string};

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/u;
const KEY_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const VERSION_PATTERN = /^\d{1,5}(?:\.\d{1,5}){1,3}$/u;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const MAX_MANIFEST_DIFFS = 64;
const MAX_REVOKED_REVISIONS = 128;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function readAllowedRecord(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> | null {
    if (!isPlainRecord(value) || Object.getOwnPropertySymbols(value).length > 0) return null;
    const result: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
        if (DANGEROUS_KEYS.has(key) || !allowedKeys.includes(key)) return null;
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if (!('value' in descriptor)) return null;
        result[key] = descriptor.value;
    }
    return result;
}

function readCanonicalBase64(value: unknown, maxLength: number): Uint8Array<ArrayBuffer> | null {
    if (typeof value !== 'string' || !value.length || value.length > maxLength
        || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) {
        return null;
    }
    const decoded = atob(value);
    return btoa(decoded) === value ? Uint8Array.from(decoded, (character) => character.charCodeAt(0)) : null;
}

/** 校验清单工件路径满足严格相对路径白名单，且不含任何路径穿越序列 `..`。 */
export function isSafeManifestArtifactPath(value: unknown): value is string {
    return typeof value === 'string'
        && SAFE_MANIFEST_ARTIFACT_PATH_RE.test(value)
        && !value.includes('..');
}

/** 校验小写 64 位十六进制 SHA-256 摘要。 */
export function isSha256Hex(value: unknown): value is string {
    return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

/** 比较四段式数字扩展版本号，判断当前版本是否满足最低版本门槛。 */
export function isCompatibleExtensionVersion(current: string, minimum: string): boolean {
    if (!VERSION_PATTERN.test(current) || !VERSION_PATTERN.test(minimum)) return false;
    const running = current.split('.').map(Number);
    const required = minimum.split('.').map(Number);
    for (let index = 0; index < 4; index += 1) {
        const diff = (running[index] ?? 0) - (required[index] ?? 0);
        if (diff !== 0) return diff > 0;
    }
    return true;
}

function parseArtifact(value: unknown, allowedKeys: readonly string[]): SiteRuleManifestArtifact | null {
    const data = readAllowedRecord(value, allowedKeys);
    if (!data) return null;
    if (!isSafeManifestArtifactPath(data.path)
        || !isSha256Hex(data.sha256)
        || typeof data.byteLength !== 'number'
        || !Number.isSafeInteger(data.byteLength)
        || data.byteLength < 2
        || data.byteLength > SITE_RULE_LIMITS.bytes) {
        return null;
    }
    return {
        path: data.path,
        sha256: data.sha256,
        byteLength: data.byteLength,
    };
}

/** 严格按白名单解析 Manifest v2 载荷对象，拒绝任意未知键、非法路径或非单调修订号。 */
export function parseSiteRuleManifestPayload(value: unknown): SiteRuleManifestPayload | null {
    const data = readAllowedRecord(value, [
        'channel',
        'revision',
        'publishedAt',
        'minimumExtensionVersion',
        'minDiffBaseRevision',
        'fullPack',
        'diffs',
        'emergencyDisabledRuleIds',
        'revokedRevisions',
    ]);
    if (!data) return null;
    if (data.channel !== 'official' && data.channel !== 'community-curated') return null;
    if (typeof data.revision !== 'number' || !Number.isSafeInteger(data.revision) || data.revision < 1) return null;
    if (typeof data.publishedAt !== 'string'
        || !ISO_TIMESTAMP_RE.test(data.publishedAt)
        || Number.isNaN(Date.parse(data.publishedAt))) {
        return null;
    }
    if (typeof data.minimumExtensionVersion !== 'string' || !VERSION_PATTERN.test(data.minimumExtensionVersion)) {
        return null;
    }
    if (typeof data.minDiffBaseRevision !== 'number'
        || !Number.isSafeInteger(data.minDiffBaseRevision)
        || data.minDiffBaseRevision < 1
        || data.minDiffBaseRevision > data.revision) {
        return null;
    }

    const fullPack = parseArtifact(data.fullPack, ['path', 'sha256', 'byteLength']);
    if (!fullPack || !fullPack.path.startsWith('full/')) return null;

    if (!Array.isArray(data.diffs) || data.diffs.length > MAX_MANIFEST_DIFFS) return null;
    const diffs: SiteRuleManifestDiffEntry[] = [];
    const seenFromRevisions = new Set<number>();
    for (const item of data.diffs) {
        const artifact = parseArtifact(item, ['fromRevision', 'path', 'sha256', 'byteLength']);
        if (!artifact || !artifact.path.startsWith('diffs/')) return null;
        const fromRevision = (item as Record<string, unknown>).fromRevision;
        if (typeof fromRevision !== 'number'
            || !Number.isSafeInteger(fromRevision)
            || fromRevision < data.minDiffBaseRevision
            || fromRevision >= data.revision
            || seenFromRevisions.has(fromRevision)) {
            return null;
        }
        seenFromRevisions.add(fromRevision);
        diffs.push({fromRevision, ...artifact});
    }

    const payload: SiteRuleManifestPayload = {
        channel: data.channel,
        revision: data.revision,
        publishedAt: data.publishedAt,
        minimumExtensionVersion: data.minimumExtensionVersion,
        minDiffBaseRevision: data.minDiffBaseRevision,
        fullPack,
        diffs,
    };

    if (data.emergencyDisabledRuleIds !== undefined) {
        if (!Array.isArray(data.emergencyDisabledRuleIds) || data.emergencyDisabledRuleIds.length > SITE_RULE_LIMITS.rules) {
            return null;
        }
        const ids: string[] = [];
        for (const item of data.emergencyDisabledRuleIds) {
            if (typeof item !== 'string' || !ID_PATTERN.test(item) || DANGEROUS_KEYS.has(item)) return null;
            ids.push(item);
        }
        payload.emergencyDisabledRuleIds = [...new Set(ids)];
    }

    if (data.revokedRevisions !== undefined) {
        if (!Array.isArray(data.revokedRevisions) || data.revokedRevisions.length > MAX_REVOKED_REVISIONS) {
            return null;
        }
        const revoked: number[] = [];
        for (const item of data.revokedRevisions) {
            if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1 || item >= data.revision) {
                return null;
            }
            revoked.push(item);
        }
        payload.revokedRevisions = [...new Set(revoked)];
    }

    return payload;
}

/** 使用受信公钥表（支持 keyId 轮换）验证 Manifest v2 ECDSA P-256 签名与扩展版本门槛。 */
export async function verifySignedSiteRuleManifest(
    envelope: string,
    trustedPublicKeys: Readonly<Record<string, string>>,
    extensionVersion: string,
    subtle: SubtleCrypto | null | undefined = globalThis.crypto?.subtle,
): Promise<VerifiedSiteRuleManifest | null> {
    if (!subtle || typeof envelope !== 'string' || !envelope.length || envelope.length > SITE_RULE_MANIFEST_MAX_BYTES) {
        return null;
    }
    const encoder = new TextEncoder();
    if (encoder.encode(envelope).byteLength > SITE_RULE_MANIFEST_MAX_BYTES) return null;

    let parsedEnvelope: unknown;
    try {
        parsedEnvelope = JSON.parse(envelope);
    } catch {
        return null;
    }
    const fields = readAllowedRecord(parsedEnvelope, ['format', 'payload', 'signature', 'keyId']);
    if (!fields
        || fields.format !== SITE_RULE_MANIFEST_FORMAT
        || typeof fields.payload !== 'string'
        || !fields.payload.length
        || typeof fields.keyId !== 'string'
        || !KEY_ID_PATTERN.test(fields.keyId)) {
        return null;
    }
    const trustedPublicKey = Object.hasOwn(trustedPublicKeys, fields.keyId)
        ? trustedPublicKeys[fields.keyId]
        : undefined;
    if (!trustedPublicKey) return null;

    const signature = readCanonicalBase64(fields.signature, 88);
    const publicKeyBytes = readCanonicalBase64(trustedPublicKey, 256);
    if (signature?.byteLength !== 64 || !publicKeyBytes) return null;

    try {
        const key = await subtle.importKey('spki', publicKeyBytes, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['verify']);
        const verified = await subtle.verify(
            {name: 'ECDSA', hash: 'SHA-256'},
            key,
            signature,
            encoder.encode(MANIFEST_SIGNING_CONTEXT + fields.payload),
        );
        if (!verified) return null;
        const parsedPayload = parseSiteRuleManifestPayload(JSON.parse(fields.payload));
        if (!parsedPayload || !isCompatibleExtensionVersion(extensionVersion, parsedPayload.minimumExtensionVersion)) {
            return null;
        }
        return {keyId: fields.keyId, payload: parsedPayload};
    } catch {
        return null;
    }
}

/** 校验并规范化 L4 社区订阅源地址：复用 mirrorPolicy 的公网 HTTPS SSRF 守卫，拦截私网/环回/非规范 IP 伪装。 */
export function normalizeCommunitySubscriptionUrl(value: unknown): string | null {
    return normalizeCustomMirrorUrl(value) ?? null;
}

/** 校验 L4 社区订阅源规则包容量与安全边界：禁止超限、禁止 allScopes 越权、禁止全站通配符与覆盖核心受保护规则。 */
export function validateCommunitySubscriptionPack(
    value: unknown,
    protectedRuleIds: ReadonlySet<string>,
): CommunitySubscriptionValidationResult {
    const parsed = parseSiteRulePack(value);
    if (!parsed.ok) {
        return {ok: false, reason: `invalid-schema:${parsed.issues[0]!.path}`};
    }
    const {pack} = parsed;
    if (pack.rules.length > COMMUNITY_SUBSCRIPTION_LIMITS.maxRules) {
        return {ok: false, reason: 'too-many-rules'};
    }
    const byteLength = new TextEncoder().encode(JSON.stringify(pack)).byteLength;
    if (byteLength > COMMUNITY_SUBSCRIPTION_LIMITS.maxBytes) {
        return {ok: false, reason: 'pack-too-large'};
    }
    for (const rule of pack.rules) {
        if (protectedRuleIds.has(rule.id)) {
            return {ok: false, reason: `protected-rule-override:${rule.id}`};
        }
        if (rule.allScopes === true) {
            return {ok: false, reason: `disallowed-all-scopes:${rule.id}`};
        }
        for (const host of rule.match.hosts) {
            const domain = host.startsWith('*.') ? host.slice(2) : host;
            if (!domain.includes('.')) {
                return {ok: false, reason: `broad-host-rejected:${host}`};
            }
        }
    }
    return {ok: true, pack};
}

/** 识别 Safari MV2 缺少第三方订阅源宿主授权时的失败状态，引导降级提示且不阻塞官方源与内置规则。 */
export function classifySubscriptionFetchError(
    error: unknown,
    browser: 'chrome' | 'edge' | 'firefox' | 'safari' | 'userscript',
): 'permission-required' | 'network-error' {
    if (browser !== 'safari') return 'network-error';
    const record = error && typeof error === 'object' ? error as Record<string, unknown> : {};
    const name = typeof record.name === 'string' ? record.name : '';
    const code = typeof record.code === 'string' ? record.code : '';
    const message = typeof record.message === 'string' ? record.message : typeof error === 'string' ? error : '';
    if (code === 'permission-required'
        || name === 'NotAllowedError'
        || name === 'SecurityError'
        || /permission|not allowed|access control|cross-origin|blocked by host/iu.test(message)) {
        return 'permission-required';
    }
    return 'network-error';
}
