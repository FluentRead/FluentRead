/**
 * @file src/core/site-adaptation/signature.ts
 * 文件职责：提供远程站点规则包的 WebCrypto ECDSA P-256 签名验证、多密钥轮换公钥导入与确定性载荷规范化。
 * 主要内容：支持按 keyId 索引多组受信公钥实现零停机密钥轮换；兼容 base64/base64url/PEM SPKI 公钥与 64 字节 IEEE P1363 原始签名解码，对未知 keyId、畸形密钥、篡改载荷或签名不匹配返回结构化错误原因。
 * 模块边界：位于 src/core/site-adaptation 纯领域层，仅依赖标准 WebCrypto SubtleCrypto 与 TextEncoder，零网络、存储及 DOM 副作用。
 */

export const RULE_PACK_SIGNING_CONTEXT = 'FluentRead site rule pack v1\n';
export const RULE_PACK_SIGNATURE_BYTES = 64;

const KEY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const STANDARD_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u;
const PEM_PUBLIC_KEY_HEADER = '-----BEGIN PUBLIC KEY-----';
const PEM_PUBLIC_KEY_FOOTER = '-----END PUBLIC KEY-----';
const MAX_SPKI_PUBLIC_KEY_BYTES = 256;
const textEncoder = new TextEncoder();

export type RulePackSignatureErrorCode =
    | 'crypto-unavailable'
    | 'invalid-key-id'
    | 'unknown-key-id'
    | 'invalid-public-key'
    | 'invalid-signature'
    | 'invalid-payload'
    | 'signature-mismatch';

export type RulePackSignatureVerificationResult =
    | {ok: true; keyId: string; canonicalPayload: string}
    | {ok: false; code: RulePackSignatureErrorCode; reason: string};

export interface RulePackSignatureEnvelope {
    keyId: string;
    signature: string;
    payload: string | Record<string, unknown>;
}

export interface VerifyRulePackSignatureOptions {
    /** 按 keyId 索引的受信公钥表（支持 base64、base64url、PEM SPKI 或预导入 CryptoKey）。 */
    trustedKeys: Readonly<Record<string, string | CryptoKey>>;
    /** 可选域分隔上下文，默认附加 RULE_PACK_SIGNING_CONTEXT；传空字符串时直接验证原始载荷字节。 */
    signingContext?: string;
    /** 可选 SubtleCrypto 注入点，便于测试或环境覆盖。 */
    subtle?: SubtleCrypto | null;
}

/** 严格解码标准 base64 或 base64url 字符串为字节数组，拒绝混用字符集、非法填充与非规范尾位。 */
function decodeBase64OrBase64Url(value: unknown, maxDecodedBytes: number): Uint8Array<ArrayBuffer> | null {
    if (typeof value !== 'string' || value.length === 0) return null;
    const hasStandardChars = /[+/]/u.test(value);
    const hasUrlChars = /[-_]/u.test(value);
    if (hasStandardChars && hasUrlChars) return null;

    const normalized = value.replace(/-/gu, '+').replace(/_/gu, '/');
    const remainder = normalized.length % 4;
    if (remainder === 1) return null;
    const padded = remainder === 0 ? normalized : normalized + '='.repeat(4 - remainder);
    if (!STANDARD_BASE64_RE.test(padded)) return null;

    const decoded = atob(padded);
    if (decoded.length > maxDecodedBytes || btoa(decoded) !== padded) {
        return null;
    }
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i += 1) {
        bytes[i] = decoded.charCodeAt(i);
    }
    return bytes;
}

function extractSpkiKeyBytes(rawKey: string): Uint8Array<ArrayBuffer> | null {
    const trimmed = rawKey.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith(PEM_PUBLIC_KEY_HEADER) && trimmed.endsWith(PEM_PUBLIC_KEY_FOOTER)) {
        const body = trimmed
            .slice(PEM_PUBLIC_KEY_HEADER.length, trimmed.length - PEM_PUBLIC_KEY_FOOTER.length)
            .replace(/\s+/gu, '');
        return decodeBase64OrBase64Url(body, MAX_SPKI_PUBLIC_KEY_BYTES);
    }
    return decodeBase64OrBase64Url(trimmed, MAX_SPKI_PUBLIC_KEY_BYTES);
}

function canonicalizeJsonValue(value: unknown, seen: Set<object>): string | null {
    if (value === null) return 'null';
    if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : null;
    if (typeof value !== 'object') return null;

    if (seen.has(value)) return null;
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            const parts: string[] = [];
            for (const item of value) {
                const encoded = canonicalizeJsonValue(item, seen);
                if (encoded === null) return null;
                parts.push(encoded);
            }
            return `[${parts.join(',')}]`;
        }
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return null;
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        const entries: string[] = [];
        for (const key of keys) {
            const entryValue = record[key];
            if (entryValue === undefined) continue;
            const encoded = canonicalizeJsonValue(entryValue, seen);
            if (encoded === null) return null;
            entries.push(`${JSON.stringify(key)}:${encoded}`);
        }
        return `{${entries.join(',')}}`;
    } finally {
        seen.delete(value);
    }
}

/** 规范化规则包待验签载荷：非空原始字符串按原样保留，纯对象递归按键名排序序列化为确定性 JSON。 */
export function canonicalizeRulePackPayload(payload: unknown): string | null {
    if (typeof payload === 'string') {
        return payload.length > 0 ? payload : null;
    }
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        return canonicalizeJsonValue(payload, new Set());
    }
    return null;
}

/** 导入或校验用于 ECDSA P-256 验签的 SPKI 公钥（兼容 base64、base64url、PEM 及已导入 CryptoKey）。 */
export async function importEcdsaPublicKey(
    publicKey: string | CryptoKey,
    subtle: SubtleCrypto | null | undefined = globalThis.crypto?.subtle,
): Promise<CryptoKey | null> {
    if (typeof publicKey !== 'string') {
        if (!publicKey || typeof publicKey !== 'object') return null;
        const candidate = publicKey as {
            type?: unknown;
            algorithm?: {name?: unknown; namedCurve?: unknown};
            usages?: unknown;
        };
        const isValidCryptoKey = candidate.type === 'public'
            && candidate.algorithm?.name === 'ECDSA'
            && candidate.algorithm?.namedCurve === 'P-256'
            && Array.isArray(candidate.usages)
            && candidate.usages.includes('verify');
        return isValidCryptoKey ? publicKey : null;
    }
    if (!subtle) return null;
    const spkiBytes = extractSpkiKeyBytes(publicKey);
    if (!spkiBytes) return null;
    try {
        return await subtle.importKey(
            'spki',
            spkiBytes,
            {name: 'ECDSA', namedCurve: 'P-256'},
            false,
            ['verify'],
        );
    } catch {
        return null;
    }
}

/** 使用受信密钥表按 keyId 验证远程规则包的 ECDSA P-256 + SHA-256 原始 64 字节签名。 */
export async function verifyRulePackSignature(
    envelope: RulePackSignatureEnvelope,
    options: VerifyRulePackSignatureOptions,
): Promise<RulePackSignatureVerificationResult> {
    const subtle = options.subtle === undefined ? globalThis.crypto?.subtle : options.subtle;
    if (!subtle) {
        return {ok: false, code: 'crypto-unavailable', reason: 'crypto-unavailable'};
    }
    if (typeof envelope.keyId !== 'string' || !KEY_ID_RE.test(envelope.keyId)) {
        return {ok: false, code: 'invalid-key-id', reason: 'invalid-key-id'};
    }
    const keyEntry = Object.hasOwn(options.trustedKeys, envelope.keyId)
        ? options.trustedKeys[envelope.keyId]
        : undefined;
    if (keyEntry === undefined) {
        return {ok: false, code: 'unknown-key-id', reason: `unknown-key-id:${envelope.keyId}`};
    }
    const canonicalPayload = canonicalizeRulePackPayload(envelope.payload);
    if (!canonicalPayload) {
        return {ok: false, code: 'invalid-payload', reason: 'invalid-payload'};
    }
    const signatureBytes = decodeBase64OrBase64Url(envelope.signature, RULE_PACK_SIGNATURE_BYTES);
    if (!signatureBytes || signatureBytes.byteLength !== RULE_PACK_SIGNATURE_BYTES) {
        return {ok: false, code: 'invalid-signature', reason: 'invalid-signature'};
    }
    const cryptoKey = await importEcdsaPublicKey(keyEntry, subtle);
    if (!cryptoKey) {
        return {ok: false, code: 'invalid-public-key', reason: 'invalid-public-key'};
    }
    const context = options.signingContext ?? RULE_PACK_SIGNING_CONTEXT;
    const payloadBytes = textEncoder.encode(context + canonicalPayload);
    try {
        const verified = await subtle.verify(
            {name: 'ECDSA', hash: 'SHA-256'},
            cryptoKey,
            signatureBytes,
            payloadBytes,
        );
        return verified
            ? {ok: true, keyId: envelope.keyId, canonicalPayload}
            : {ok: false, code: 'signature-mismatch', reason: 'signature-mismatch'};
    } catch {
        return {ok: false, code: 'signature-mismatch', reason: 'signature-mismatch'};
    }
}
