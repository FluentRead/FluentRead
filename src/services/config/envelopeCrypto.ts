/**
 * @file src/services/config/envelopeCrypto.ts
 * 文件职责：实现仅加密 value 载荷的端到端同步信封加解密与带乐观并发校验的口令轮换。
 * 主要内容：使用 PBKDF2-SHA-256（100,000 次迭代）+ AES-GCM-256 仅加密 value，保持外层 key、updatedAt、version 与 keyFingerprint 明文以便 WebDAV/Gist 后端免解密比对时间戳与冲突；提供 rotateEnvelopePassphrase 在重加密写入前校验 expectedUpdatedAt 与远端快照未变。
 * 模块边界：仅依赖 Web Crypto API 与纯类型定义，不直接操作浏览器存储或网络请求。
 */

export const ENVELOPE_CRYPTO_VERSION = 1;
export const ENVELOPE_CRYPTO_ALG = 'AES-GCM';
export const ENVELOPE_CRYPTO_KDF = 'PBKDF2-SHA-256';
export const ENVELOPE_CRYPTO_ITERATIONS = 100_000;
export const ENVELOPE_CRYPTO_SALT_BYTES = 16;
export const ENVELOPE_CRYPTO_IV_BYTES = 12;

export type EnvelopeCryptoErrorCode =
    | 'invalid-passphrase'
    | 'unsupported-format'
    | 'decrypt-failed'
    | 'conflict'
    | 'unavailable';

export class EnvelopeCryptoError extends Error {
    constructor(message: string, readonly code: EnvelopeCryptoErrorCode) {
        super(message);
        this.name = 'EnvelopeCryptoError';
    }
}

export interface EncryptedValuePayload {
    encrypted: true;
    version: number;
    alg: string;
    kdf: string;
    iterations: number;
    salt: string;
    iv: string;
    data: string;
    contentUpdatedAt?: number;
}

export interface SyncEnvelopeRecord {
    key: string;
    value: string;
    updatedAt: number;
    version: number;
    keyFingerprint: string;
}

export interface SyncEnvelopeInspection {
    key: string;
    updatedAt: number;
    version: number;
    keyFingerprint: string;
    encrypted: boolean;
    contentUpdatedAt?: number;
}

export interface DecryptedEnvelopeValue {
    value: string;
    encrypted: boolean;
    contentUpdatedAt?: number;
}

export interface CreateEncryptedSyncEnvelopeInput {
    key: string;
    plaintext: string;
    passphrase: string;
    updatedAt: number;
    version?: number;
    contentUpdatedAt?: number;
}

export interface OpenedSyncEnvelope {
    key: string;
    plaintext: string;
    updatedAt: number;
    version: number;
    keyFingerprint: string;
    encrypted: boolean;
    contentUpdatedAt?: number;
}

export interface RotateEnvelopePassphraseOptions {
    oldPassphrase: string;
    newPassphrase: string;
    expectedUpdatedAt: number;
    readCurrent: () => Promise<SyncEnvelopeRecord | null>;
    writeRotated: (next: SyncEnvelopeRecord, expected: SyncEnvelopeRecord) => Promise<SyncEnvelopeRecord | void>;
    now?: () => number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const FINGERPRINT_DOMAIN_SALT = textEncoder.encode('fluentread-envelope-fingerprint-v1');

function requireCrypto(): Crypto {
    if (!globalThis.crypto?.subtle) {
        throw new EnvelopeCryptoError('Web Crypto API is not available', 'unavailable');
    }
    return globalThis.crypto;
}

function assertPassphrase(passphrase: string): void {
    if (typeof passphrase !== 'string' || passphrase.trim().length === 0) {
        throw new EnvelopeCryptoError('Sync passphrase must not be empty', 'invalid-passphrase');
    }
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

const ENVELOPE_CACHE_MAX = 16;
const ENVELOPE_CACHE_TTL_MS = 10 * 60_000;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u;
const PAD2_RE = /[AQgw]==$/u;
const PAD1_RE = /[AEIMQUYcgkosw048]=$/u;

interface EnvelopeCacheBucket {
    readonly pepper: Uint8Array<ArrayBuffer>;
    readonly fingerprints: Map<string, {value: string; expiresAt: number}>;
    readonly keys: Map<string, {value: CryptoKey; expiresAt: number}>;
}

const envelopeCaches = new WeakMap<SubtleCrypto, EnvelopeCacheBucket>();

function getEnvelopeCacheBucket(cryptoApi: Crypto): EnvelopeCacheBucket {
    let bucket = envelopeCaches.get(cryptoApi.subtle);
    if (!bucket) {
        const pepper = cryptoApi.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
        bucket = {pepper, fingerprints: new Map(), keys: new Map()};
        envelopeCaches.set(cryptoApi.subtle, bucket);
    }
    return bucket;
}

function setBoundedCache<T>(map: Map<string, {value: T; expiresAt: number}>, tag: string, value: T, now: number): void {
    if (map.size >= ENVELOPE_CACHE_MAX) {
        map.delete(map.keys().next().value!);
    }
    map.set(tag, {value, expiresAt: now + ENVELOPE_CACHE_TTL_MS});
}

async function computeCacheTag(
    cryptoApi: Crypto,
    bucket: EnvelopeCacheBucket,
    passphrase: string,
    salt: Uint8Array<ArrayBuffer>,
): Promise<string> {
    const passBytes = textEncoder.encode(passphrase);
    const input = new Uint8Array(new ArrayBuffer(bucket.pepper.byteLength + salt.byteLength + passBytes.byteLength));
    input.set(bucket.pepper, 0);
    input.set(salt, bucket.pepper.byteLength);
    input.set(passBytes, bucket.pepper.byteLength + salt.byteLength);
    passBytes.fill(0);
    try {
        const digest = await cryptoApi.subtle.digest('SHA-256', input);
        return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    } finally {
        input.fill(0);
    }
}

/** 清除当前会话内存中的信封派生密钥与指纹缓存。 */
export function clearEnvelopeCryptoCache(): void {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) envelopeCaches.delete(subtle);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
    if (
        base64.length === 0
        || base64.length % 4 !== 0
        || !BASE64_RE.test(base64)
        || (base64.endsWith('==') ? !PAD2_RE.test(base64) : base64.endsWith('=') && !PAD1_RE.test(base64))
    ) {
        throw new EnvelopeCryptoError('Invalid base64 encoding', 'decrypt-failed');
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function importPbkdf2KeyMaterial(subtle: SubtleCrypto, passphrase: string): Promise<CryptoKey> {
    const raw = textEncoder.encode(passphrase);
    try {
        return await subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveKey', 'deriveBits']);
    } finally {
        raw.fill(0);
    }
}

async function deriveAesGcmKey(cryptoApi: Crypto, passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
    const bucket = getEnvelopeCacheBucket(cryptoApi);
    const tag = await computeCacheTag(cryptoApi, bucket, passphrase, salt);
    const now = Date.now();
    const cached = bucket.keys.get(tag);
    if (cached && cached.expiresAt > now) {
        bucket.keys.delete(tag);
        bucket.keys.set(tag, cached);
        return cached.value;
    }
    if (cached) bucket.keys.delete(tag);
    const material = await importPbkdf2KeyMaterial(cryptoApi.subtle, passphrase);
    const key = await cryptoApi.subtle.deriveKey(
        {name: 'PBKDF2', salt, iterations: ENVELOPE_CRYPTO_ITERATIONS, hash: 'SHA-256'},
        material,
        {name: ENVELOPE_CRYPTO_ALG, length: 256},
        false,
        ['encrypt', 'decrypt'],
    );
    setBoundedCache(bucket.keys, tag, key, now);
    return key;
}

export async function computeKeyFingerprint(passphrase: string): Promise<string> {
    assertPassphrase(passphrase);
    const cryptoApi = requireCrypto();
    const bucket = getEnvelopeCacheBucket(cryptoApi);
    const tag = await computeCacheTag(cryptoApi, bucket, passphrase, FINGERPRINT_DOMAIN_SALT);
    const now = Date.now();
    const cached = bucket.fingerprints.get(tag);
    if (cached && cached.expiresAt > now) {
        bucket.fingerprints.delete(tag);
        bucket.fingerprints.set(tag, cached);
        return cached.value;
    }
    if (cached) bucket.fingerprints.delete(tag);
    const material = await importPbkdf2KeyMaterial(cryptoApi.subtle, passphrase);
    const bits = await cryptoApi.subtle.deriveBits(
        {name: 'PBKDF2', salt: FINGERPRINT_DOMAIN_SALT, iterations: ENVELOPE_CRYPTO_ITERATIONS, hash: 'SHA-256'},
        material,
        128,
    );
    const fingerprint = Array.from(new Uint8Array(bits), (byte) => byte.toString(16).padStart(2, '0')).join('');
    setBoundedCache(bucket.fingerprints, tag, fingerprint, now);
    return fingerprint;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseEncryptedValuePayload(value: string): EncryptedValuePayload | null {
    try {
        const parsed = JSON.parse(value);
        if (
            isPlainRecord(parsed)
            && parsed.encrypted === true
            && typeof parsed.version === 'number'
            && typeof parsed.alg === 'string'
            && typeof parsed.kdf === 'string'
            && typeof parsed.data === 'string'
        ) {
            return parsed as unknown as EncryptedValuePayload;
        }
    } catch {
        // Legacy plaintext values may not be JSON objects.
    }
    return null;
}

export function parseSyncEnvelopeRecord(raw: string): SyncEnvelopeRecord | null {
    try {
        const parsed = JSON.parse(raw);
        if (
            isPlainRecord(parsed)
            && typeof parsed.key === 'string'
            && typeof parsed.value === 'string'
            && typeof parsed.updatedAt === 'number'
            && Number.isFinite(parsed.updatedAt)
            && typeof parsed.version === 'number'
            && Number.isFinite(parsed.version)
            && typeof parsed.keyFingerprint === 'string'
        ) {
            return {
                key: parsed.key,
                value: parsed.value,
                updatedAt: parsed.updatedAt,
                version: parsed.version,
                keyFingerprint: parsed.keyFingerprint,
            };
        }
    } catch {
        // Non-JSON remote content is not a SyncEnvelopeRecord.
    }
    return null;
}

export function inspectSyncEnvelope(record: SyncEnvelopeRecord): SyncEnvelopeInspection {
    const payload = parseEncryptedValuePayload(record.value);
    return {
        key: record.key,
        updatedAt: record.updatedAt,
        version: record.version,
        keyFingerprint: record.keyFingerprint,
        encrypted: payload !== null,
        ...(payload?.contentUpdatedAt !== undefined ? {contentUpdatedAt: payload.contentUpdatedAt} : {}),
    };
}

export function compareSyncEnvelopes(
    local: Pick<SyncEnvelopeRecord, 'updatedAt' | 'version'>,
    remote: Pick<SyncEnvelopeRecord, 'updatedAt' | 'version'>,
): 'local-newer' | 'remote-newer' | 'equal' {
    if (local.updatedAt !== remote.updatedAt) {
        return local.updatedAt > remote.updatedAt ? 'local-newer' : 'remote-newer';
    }
    if (local.version !== remote.version) {
        return local.version > remote.version ? 'local-newer' : 'remote-newer';
    }
    return 'equal';
}

export async function encryptEnvelopeValue(
    plaintext: string,
    passphrase: string,
    contentUpdatedAt?: number,
): Promise<string> {
    assertPassphrase(passphrase);
    const cryptoApi = requireCrypto();
    const salt = cryptoApi.getRandomValues(new Uint8Array(ENVELOPE_CRYPTO_SALT_BYTES));
    const iv = cryptoApi.getRandomValues(new Uint8Array(ENVELOPE_CRYPTO_IV_BYTES));
    const key = await deriveAesGcmKey(cryptoApi, passphrase, salt);
    const encrypted = await cryptoApi.subtle.encrypt(
        {name: ENVELOPE_CRYPTO_ALG, iv},
        key,
        textEncoder.encode(plaintext),
    );
    const payload: EncryptedValuePayload = {
        encrypted: true,
        version: ENVELOPE_CRYPTO_VERSION,
        alg: ENVELOPE_CRYPTO_ALG,
        kdf: ENVELOPE_CRYPTO_KDF,
        iterations: ENVELOPE_CRYPTO_ITERATIONS,
        ...(contentUpdatedAt !== undefined ? {contentUpdatedAt} : {}),
        salt: bytesToBase64(salt),
        iv: bytesToBase64(iv),
        data: bytesToBase64(new Uint8Array(encrypted)),
    };
    return JSON.stringify(payload);
}

export async function decryptEnvelopeValue(
    value: string,
    passphrase: string,
): Promise<DecryptedEnvelopeValue> {
    const envelope = parseEncryptedValuePayload(value);
    if (!envelope) {
        return {value, encrypted: false};
    }
    assertPassphrase(passphrase);
    if (
        envelope.version !== ENVELOPE_CRYPTO_VERSION
        || envelope.alg !== ENVELOPE_CRYPTO_ALG
        || envelope.kdf !== ENVELOPE_CRYPTO_KDF
        || envelope.iterations !== ENVELOPE_CRYPTO_ITERATIONS
        || typeof envelope.salt !== 'string'
        || typeof envelope.iv !== 'string'
    ) {
        throw new EnvelopeCryptoError('Unsupported sync envelope encryption format', 'unsupported-format');
    }
    const cryptoApi = requireCrypto();
    try {
        const key = await deriveAesGcmKey(cryptoApi, passphrase, base64ToBytes(envelope.salt));
        const decrypted = await cryptoApi.subtle.decrypt(
            {name: ENVELOPE_CRYPTO_ALG, iv: base64ToBytes(envelope.iv)},
            key,
            base64ToBytes(envelope.data),
        );
        return {
            value: textDecoder.decode(decrypted),
            encrypted: true,
            ...(envelope.contentUpdatedAt !== undefined ? {contentUpdatedAt: envelope.contentUpdatedAt} : {}),
        };
    } catch {
        throw new EnvelopeCryptoError('Failed to decrypt sync envelope value', 'decrypt-failed');
    }
}

export async function createEncryptedSyncEnvelope(
    input: CreateEncryptedSyncEnvelopeInput,
): Promise<SyncEnvelopeRecord> {
    const [value, keyFingerprint] = await Promise.all([
        encryptEnvelopeValue(input.plaintext, input.passphrase, input.contentUpdatedAt),
        computeKeyFingerprint(input.passphrase),
    ]);
    return {
        key: input.key,
        value,
        updatedAt: input.updatedAt,
        version: input.version ?? ENVELOPE_CRYPTO_VERSION,
        keyFingerprint,
    };
}

export async function openEncryptedSyncEnvelope(
    record: SyncEnvelopeRecord,
    passphrase: string,
): Promise<OpenedSyncEnvelope> {
    const decrypted = await decryptEnvelopeValue(record.value, passphrase);
    return {
        key: record.key,
        plaintext: decrypted.value,
        updatedAt: record.updatedAt,
        version: record.version,
        keyFingerprint: record.keyFingerprint,
        encrypted: decrypted.encrypted,
        ...(decrypted.contentUpdatedAt !== undefined ? {contentUpdatedAt: decrypted.contentUpdatedAt} : {}),
    };
}

export function ensureEnvelopeUnchanged(
    current: SyncEnvelopeRecord | null,
    expected: Pick<SyncEnvelopeRecord, 'updatedAt' | 'value'>,
): void {
    if (!current || current.updatedAt !== expected.updatedAt || current.value !== expected.value) {
        throw new EnvelopeCryptoError('Cloud data changed during passphrase rotation', 'conflict');
    }
}

export async function rotateEnvelopePassphrase(
    options: RotateEnvelopePassphraseOptions,
): Promise<SyncEnvelopeRecord> {
    assertPassphrase(options.oldPassphrase);
    assertPassphrase(options.newPassphrase);
    if (options.oldPassphrase === options.newPassphrase) {
        throw new EnvelopeCryptoError('New passphrase must differ from current passphrase', 'invalid-passphrase');
    }

    const current = await options.readCurrent();
    if (!current || current.updatedAt !== options.expectedUpdatedAt) {
        throw new EnvelopeCryptoError('Cloud data changed before passphrase rotation', 'conflict');
    }

    const decrypted = await decryptEnvelopeValue(current.value, options.oldPassphrase);
    const nowMs = options.now ? options.now() : Date.now();
    const nextUpdatedAt = Math.max(nowMs, current.updatedAt + 1);
    const rotated = await createEncryptedSyncEnvelope({
        key: current.key,
        plaintext: decrypted.value,
        passphrase: options.newPassphrase,
        updatedAt: nextUpdatedAt,
        version: current.version + 1,
        contentUpdatedAt: decrypted.contentUpdatedAt ?? current.updatedAt,
    });

    const latest = await options.readCurrent();
    ensureEnvelopeUnchanged(latest, current);

    const written = await options.writeRotated(rotated, current);
    return written ?? rotated;
}
