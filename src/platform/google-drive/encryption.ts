/**
 * @file src/platform/google-drive/encryption.ts
 * 文件职责：使用应用默认口令或用户自定义端到端口令在本机生成可跨设备解密的云备份密文。
 * 主要内容：以 PBKDF2-SHA256 六十万次迭代派生不可导出的 AES-256-GCM 密钥，
 * 支持 v1 默认加密信封、v2 历史自定义口令信封与 v3 应用绑定自定义口令信封（最低 6 位口令与 FluentRead 应用标识联合派生），提供信封探测、强度评估、单事务不可导出派生密钥复用、随机盐与 IV、配置与预览独立容量上限，并拒绝任意版本或模式降级。
 * 模块边界：只处理 Web Crypto、口令校验与 JSON 信封，不访问配置、浏览器身份、存储或网络；
 * 固定应用口令与自定义口令的持久化策略由调用方服务层管理。
 */
import {
    GOOGLE_DRIVE_APPLICATION_PASSPHRASE,
    GOOGLE_DRIVE_MAX_BYTES,
    GOOGLE_DRIVE_MAX_CONFIG_BYTES,
    GOOGLE_DRIVE_MAX_PREVIEW_BYTES,
} from './constants';

export const DRIVE_ENCRYPTION_FORMAT = 'fluentread-drive-encrypted';
export const DRIVE_ENCRYPTION_ITERATIONS = 600_000;
export const DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH = 6;
export const DRIVE_PASSPHRASE_MAX_LENGTH = 1024;
export type DriveEncryptionKeyMode = 'app' | 'custom';
export type DriveEncryptionErrorCode =
    | 'invalid-passphrase'
    | 'passphrase-required'
    | 'wrong-passphrase'
    | 'unsupported'
    | 'too-large'
    | 'corrupted'
    | 'unavailable';
export type PassphraseStrength = 'too-short' | 'weak' | 'fair' | 'strong';

const AAD_V1 = new TextEncoder().encode('fluentread-drive-encrypted:1:PBKDF2:SHA-256:600000:AES-256-GCM');
const AAD_V2_CUSTOM = new TextEncoder().encode('fluentread-drive-encrypted:2:custom:PBKDF2:SHA-256:600000:AES-256-GCM');
const AAD_V3_CUSTOM = new TextEncoder().encode('fluentread-drive-encrypted:3:custom:app-bound:PBKDF2:SHA-256:600000:AES-256-GCM');

export class DriveEncryptionError extends Error {
    constructor(message: string, readonly code?: DriveEncryptionErrorCode) {
        super(message);
    }
}

export interface DriveEncryptedEnvelopeV1 {
    format: typeof DRIVE_ENCRYPTION_FORMAT;
    version: 1;
    keyMode?: 'app';
    kdf: 'PBKDF2-SHA256';
    iterations: typeof DRIVE_ENCRYPTION_ITERATIONS;
    cipher: 'AES-256-GCM';
    salt: string;
    iv: string;
    ciphertext: string;
}

export interface DriveEncryptedEnvelopeV2 {
    format: typeof DRIVE_ENCRYPTION_FORMAT;
    version: 2;
    keyMode: 'custom';
    kdf: 'PBKDF2-SHA256';
    iterations: typeof DRIVE_ENCRYPTION_ITERATIONS;
    cipher: 'AES-256-GCM';
    salt: string;
    iv: string;
    ciphertext: string;
}

export interface DriveEncryptedEnvelopeV3 {
    format: typeof DRIVE_ENCRYPTION_FORMAT;
    version: 3;
    keyMode: 'custom';
    kdf: 'PBKDF2-SHA256';
    iterations: typeof DRIVE_ENCRYPTION_ITERATIONS;
    cipher: 'AES-256-GCM';
    salt: string;
    iv: string;
    ciphertext: string;
}

export type DriveEncryptedEnvelope = DriveEncryptedEnvelopeV1 | DriveEncryptedEnvelopeV2 | DriveEncryptedEnvelopeV3;

export interface DriveEnvelopeMetadata {
    version: 1 | 2 | 3;
    keyMode: DriveEncryptionKeyMode;
}

export interface DriveEncryptOptions {
    keyMode?: DriveEncryptionKeyMode;
}

export interface DriveDecryptOptions {
    expectedKeyMode?: DriveEncryptionKeyMode;
}

export interface DerivedDriveEncryptionKey {
    readonly key: CryptoKey;
    readonly salt: Uint8Array<ArrayBuffer>;
    readonly saltBase64: string;
    readonly keyMode: DriveEncryptionKeyMode;
    readonly version: 1 | 3;
}

export function validateDrivePassphrase(value: unknown): asserts value is string {
    if (typeof value !== 'string' || value.trim().length < DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH || value.length > DRIVE_PASSPHRASE_MAX_LENGTH) {
        throw new DriveEncryptionError(`同步口令至少需要 ${DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH} 个字符，最多 ${DRIVE_PASSPHRASE_MAX_LENGTH} 个字符`, 'invalid-passphrase');
    }
}

/** 将用户自定义口令与 FluentRead 应用域标识及默认应用口令确定性组合，用于 v3 应用绑定端到端加密派生。 */
export function composeCustomPassphraseMaterial(passphrase: string): string {
    validateDrivePassphrase(passphrase);
    return `fluentread-e2ee-v3:${GOOGLE_DRIVE_APPLICATION_PASSPHRASE}:${passphrase}`;
}

export function evaluatePassphraseStrength(value: string): PassphraseStrength {
    const trimmed = value.trim();
    if (trimmed.length < DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH) return 'too-short';
    let classes = 0;
    if (/[a-z]/u.test(trimmed)) classes++;
    if (/[A-Z]/u.test(trimmed)) classes++;
    if (/[0-9]/u.test(trimmed)) classes++;
    if (/[^a-zA-Z0-9]/u.test(trimmed)) classes++;
    if ((trimmed.length >= 10 && classes >= 3) || (trimmed.length >= 12 && classes >= 2)) return 'strong';
    if ((trimmed.length >= DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH && classes >= 2) || trimmed.length >= 10) return 'fair';
    return 'weak';
}

const CANONICAL_PAD2_RE = /[AQgw]==$/u;
const CANONICAL_PAD1_RE = /[AEIMQUYcgkosw048]=$/u;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/u;
const DERIVED_KEY_CACHE_MAX = 16;
const DERIVED_KEY_CACHE_TTL_MS = 10 * 60_000;

interface CachedDriveKeyEntry {
    readonly key: CryptoKey;
    readonly expiresAt: number;
}

interface DriveKeyCacheBucket {
    readonly pepper: Uint8Array<ArrayBuffer>;
    readonly entries: Map<string, CachedDriveKeyEntry>;
}

const driveKeyCaches = new WeakMap<SubtleCrypto, DriveKeyCacheBucket>();
const utf8Encoder = new TextEncoder();

function getDriveKeyCacheBucket(cryptoApi: Crypto): DriveKeyCacheBucket {
    let bucket = driveKeyCaches.get(cryptoApi.subtle);
    if (!bucket) {
        const pepper = cryptoApi.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
        bucket = {pepper, entries: new Map()};
        driveKeyCaches.set(cryptoApi.subtle, bucket);
    }
    return bucket;
}

async function computeDerivedKeyCacheTag(
    cryptoApi: Crypto,
    bucket: DriveKeyCacheBucket,
    kdfMaterial: string,
    salt: Uint8Array<ArrayBuffer>,
): Promise<string> {
    const materialBytes = utf8Encoder.encode(kdfMaterial);
    const input = new Uint8Array(new ArrayBuffer(bucket.pepper.byteLength + salt.byteLength + materialBytes.byteLength));
    input.set(bucket.pepper, 0);
    input.set(salt, bucket.pepper.byteLength);
    input.set(materialBytes, bucket.pepper.byteLength + salt.byteLength);
    materialBytes.fill(0);
    try {
        const digest = await cryptoApi.subtle.digest('SHA-256', input);
        return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    } finally {
        input.fill(0);
    }
}

/** 清除当前会话内存中的不可导出派生密钥缓存（用于锁定、退出、过期或口令变更）。 */
export function clearDriveKeyCache(): void {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) driveKeyCaches.delete(subtle);
}

function encode(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 32_768) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
    }
    return btoa(binary);
}

function decode(value: unknown, expectedLength?: number): Uint8Array<ArrayBuffer> {
    if (
        typeof value !== 'string'
        || value.length === 0
        || value.length % 4 !== 0
        || !BASE64_BODY_RE.test(value)
        || (value.endsWith('==') ? !CANONICAL_PAD2_RE.test(value) : value.endsWith('=') && !CANONICAL_PAD1_RE.test(value))
    ) {
        throw new DriveEncryptionError('云端密文编码无效', 'corrupted');
    }
    const padLength = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    const decodedLength = (value.length / 4) * 3 - padLength;
    if (expectedLength !== undefined && decodedLength !== expectedLength) {
        throw new DriveEncryptionError('云端密文编码无效', 'corrupted');
    }
    const binary = atob(value);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

function runtime(): Crypto {
    if (!globalThis.crypto?.subtle) throw new DriveEncryptionError('当前浏览器无法安全加密配置，请更新浏览器', 'unavailable');
    return globalThis.crypto;
}

async function deriveKey(crypto: Crypto, passphraseMaterial: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
    const bucket = getDriveKeyCacheBucket(crypto);
    const tag = await computeDerivedKeyCacheTag(crypto, bucket, passphraseMaterial, salt);
    const now = Date.now();
    const cached = bucket.entries.get(tag);
    if (cached && cached.expiresAt > now) {
        bucket.entries.delete(tag);
        bucket.entries.set(tag, cached);
        return cached.key;
    }
    if (cached) bucket.entries.delete(tag);
    const materialBytes = utf8Encoder.encode(passphraseMaterial);
    let material: CryptoKey;
    try {
        material = await crypto.subtle.importKey('raw', materialBytes, 'PBKDF2', false, ['deriveKey']);
    } finally {
        materialBytes.fill(0);
    }
    const derived = await crypto.subtle.deriveKey(
        {name: 'PBKDF2', hash: 'SHA-256', iterations: DRIVE_ENCRYPTION_ITERATIONS, salt},
        material, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt'],
    );
    if (bucket.entries.size >= DERIVED_KEY_CACHE_MAX) {
        const oldestKey = bucket.entries.keys().next().value!;
        bucket.entries.delete(oldestKey);
    }
    bucket.entries.set(tag, {key: derived, expiresAt: now + DERIVED_KEY_CACHE_TTL_MS});
    return derived;
}

function parseEnvelope(content: string): {envelope: DriveEncryptedEnvelope; metadata: DriveEnvelopeMetadata; aad: Uint8Array<ArrayBuffer>} {
    if (typeof content !== 'string' || content.length > GOOGLE_DRIVE_MAX_BYTES) {
        throw new DriveEncryptionError('云端同步文件过大或内容无效', 'too-large');
    }
    let raw: Partial<DriveEncryptedEnvelope>;
    try {raw = JSON.parse(content);} catch {throw new DriveEncryptionError('云端同步文件不是有效密文', 'corrupted');}
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
        || raw.format !== DRIVE_ENCRYPTION_FORMAT) {
        throw new DriveEncryptionError('云端同步文件格式或加密版本不受支持', 'unsupported');
    }
    if (typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version > 3) {
        throw new DriveEncryptionError('云端备份由更新版本的 FluentRead 创建，请先升级扩展后再同步。', 'unsupported');
    }
    if (raw.kdf !== 'PBKDF2-SHA256'
        || raw.iterations !== DRIVE_ENCRYPTION_ITERATIONS
        || raw.cipher !== 'AES-256-GCM') {
        throw new DriveEncryptionError('云端同步文件格式或加密版本不受支持', 'unsupported');
    }
    if (raw.version === 1 && (raw.keyMode === undefined || raw.keyMode === 'app')) {
        return {envelope: raw as DriveEncryptedEnvelopeV1, metadata: {version: 1, keyMode: 'app'}, aad: AAD_V1};
    }
    if (raw.version === 2 && raw.keyMode === 'custom') {
        return {envelope: raw as DriveEncryptedEnvelopeV2, metadata: {version: 2, keyMode: 'custom'}, aad: AAD_V2_CUSTOM};
    }
    if (raw.version === 3 && raw.keyMode === 'custom') {
        return {envelope: raw as DriveEncryptedEnvelopeV3, metadata: {version: 3, keyMode: 'custom'}, aad: AAD_V3_CUSTOM};
    }
    throw new DriveEncryptionError('云端同步文件格式或加密版本不受支持', 'unsupported');
}

/** 仅解析公开信封头以区分默认加密与自定义端到端口令版本，不尝试解密密文。 */
export function inspectDriveEncryptedEnvelope(content: string): DriveEnvelopeMetadata {
    return parseEnvelope(content).metadata;
}

/**
 * 派生不可导出的事务级 AES-256-GCM 密钥，供同一次预览/提交事务内复用，避免重复执行 600,000 次 PBKDF2。
 * 默认模式对应 v1，自定义口令模式自动使用应用绑定材料并对应 v3；每次加密仍生成全新 96-bit 随机 IV，调用方必须在事务结束、取消或过期后立即丢弃引用。
 */
export async function deriveDriveEncryptionKey(
    passphrase: string,
    options?: DriveEncryptOptions & {salt?: Uint8Array<ArrayBuffer>},
): Promise<DerivedDriveEncryptionKey> {
    const keyMode: DriveEncryptionKeyMode = options?.keyMode ?? 'app';
    if (keyMode !== 'app' && keyMode !== 'custom') throw new DriveEncryptionError('不支持的加密口令模式', 'unsupported');
    validateDrivePassphrase(passphrase);
    const crypto = runtime();
    let salt: Uint8Array<ArrayBuffer>;
    if (options?.salt !== undefined) {
        if (!(options.salt instanceof Uint8Array) || options.salt.byteLength !== 16) {
            throw new DriveEncryptionError('加密盐长度无效', 'corrupted');
        }
        salt = new Uint8Array(options.salt);
    } else {
        salt = crypto.getRandomValues(new Uint8Array(16));
    }
    const version: 1 | 3 = keyMode === 'custom' ? 3 : 1;
    const kdfMaterial = keyMode === 'custom' ? composeCustomPassphraseMaterial(passphrase) : passphrase;
    const key = await deriveKey(crypto, kdfMaterial, salt);
    return Object.freeze({
        key,
        salt,
        saltBase64: encode(salt),
        keyMode,
        version,
    });
}

function encodePlaintext(value: unknown, maxPlaintextBytes: number): Uint8Array<ArrayBuffer> {
    const plaintext = new TextEncoder().encode(JSON.stringify(value));
    if (plaintext.length > maxPlaintextBytes) throw new DriveEncryptionError('同步配置过大，请减少自定义设置后重试', 'too-large');
    return plaintext;
}

async function encryptWithKey(
    plaintext: Uint8Array<ArrayBuffer>,
    derivedKey: DerivedDriveEncryptionKey,
): Promise<string> {
    const crypto = runtime();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = derivedKey.keyMode === 'custom' ? AAD_V3_CUSTOM : AAD_V1;
    const encrypted = await crypto.subtle.encrypt({name: 'AES-GCM', iv, additionalData: aad, tagLength: 128}, derivedKey.key, plaintext);
    const base = {
        format: DRIVE_ENCRYPTION_FORMAT as typeof DRIVE_ENCRYPTION_FORMAT,
        kdf: 'PBKDF2-SHA256' as const,
        iterations: DRIVE_ENCRYPTION_ITERATIONS as typeof DRIVE_ENCRYPTION_ITERATIONS,
        cipher: 'AES-256-GCM' as const,
        salt: derivedKey.saltBase64,
        iv: encode(iv),
        ciphertext: encode(new Uint8Array(encrypted)),
    };
    const envelope: DriveEncryptedEnvelope = derivedKey.keyMode === 'custom'
        ? {...base, version: 3, keyMode: 'custom'}
        : {...base, version: 1};
    return JSON.stringify(envelope);
}

async function encrypt(value: unknown, passphrase: string, maxPlaintextBytes: number, options?: DriveEncryptOptions): Promise<string> {
    const keyMode: DriveEncryptionKeyMode = options?.keyMode ?? 'app';
    if (keyMode !== 'app' && keyMode !== 'custom') throw new DriveEncryptionError('不支持的加密口令模式', 'unsupported');
    validateDrivePassphrase(passphrase);
    const plaintext = encodePlaintext(value, maxPlaintextBytes);
    const derivedKey = await deriveDriveEncryptionKey(passphrase, {keyMode});
    return encryptWithKey(plaintext, derivedKey);
}

async function decryptCiphertext(
    crypto: Crypto,
    key: CryptoKey,
    iv: Uint8Array<ArrayBuffer>,
    aad: Uint8Array<ArrayBuffer>,
    ciphertext: Uint8Array<ArrayBuffer>,
    maxPlaintextBytes: number,
): Promise<unknown> {
    let plaintext: ArrayBuffer;
    try {
        plaintext = await crypto.subtle.decrypt({name: 'AES-GCM', iv, additionalData: aad, tagLength: 128}, key, ciphertext);
    } catch {
        throw new DriveEncryptionError('同步口令不正确，或云端配置已损坏；本机配置未被修改', 'wrong-passphrase');
    }
    if (plaintext.byteLength > maxPlaintextBytes) throw new DriveEncryptionError('同步配置过大，请减少自定义设置后重试', 'too-large');
    try {return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(plaintext));}
    catch {throw new DriveEncryptionError('解密后的配置不是有效 JSON', 'corrupted');}
}

async function decryptWithKey(
    content: string,
    passphrase: string,
    maxPlaintextBytes: number,
    options?: DriveDecryptOptions,
): Promise<{value: unknown; derivedKey: DerivedDriveEncryptionKey | null}> {
    validateDrivePassphrase(passphrase);
    const {envelope, metadata, aad} = parseEnvelope(content);
    if (options?.expectedKeyMode && options.expectedKeyMode !== metadata.keyMode) {
        throw new DriveEncryptionError(
            metadata.keyMode === 'custom'
                ? '云端备份使用自定义端到端加密口令保护，请先输入同步口令。'
                : '云端同步文件加密模式与预期不符',
            metadata.keyMode === 'custom' ? 'passphrase-required' : 'unsupported',
        );
    }
    const salt = decode(envelope.salt, 16);
    const iv = decode(envelope.iv, 12);
    const ciphertext = decode(envelope.ciphertext);
    if (ciphertext.length < 16) throw new DriveEncryptionError('云端密文内容不完整', 'corrupted');
    const crypto = runtime();
    // v3 使用应用绑定口令材料；v1 与历史 v2 保持原有派生材料以确保 100% 兼容。
    const kdfMaterial = metadata.version === 3 ? composeCustomPassphraseMaterial(passphrase) : passphrase;
    const key = await deriveKey(crypto, kdfMaterial, salt);
    const value = await decryptCiphertext(crypto, key, iv, aad, ciphertext, maxPlaintextBytes);
    const derivedKey: DerivedDriveEncryptionKey | null = metadata.version === 2
        ? null
        : Object.freeze({
            key,
            salt,
            saltBase64: envelope.salt,
            keyMode: metadata.keyMode,
            version: metadata.version,
        });
    return {value, derivedKey};
}

async function decrypt(content: string, passphrase: string, maxPlaintextBytes: number, options?: DriveDecryptOptions): Promise<unknown> {
    return (await decryptWithKey(content, passphrase, maxPlaintextBytes, options)).value;
}

export function encryptDriveConfig(value: unknown, passphrase: string, options?: DriveEncryptOptions): Promise<string> {
    return encrypt(value, passphrase, GOOGLE_DRIVE_MAX_CONFIG_BYTES, options);
}
export function decryptDriveConfig(content: string, passphrase: string, options?: DriveDecryptOptions): Promise<unknown> {
    return decrypt(content, passphrase, GOOGLE_DRIVE_MAX_CONFIG_BYTES, options);
}
export function decryptDrivePreview(content: string, passphrase: string, options?: DriveDecryptOptions): Promise<unknown> {
    return decrypt(content, passphrase, GOOGLE_DRIVE_MAX_PREVIEW_BYTES, options);
}
/** 解密云端配置并返回其不可导出的派生密钥（v1/v3），供同一事务内以全新随机 IV 复用。 */
export function openDriveConfig(
    content: string,
    passphrase: string,
    options?: DriveDecryptOptions,
): Promise<{value: unknown; derivedKey: DerivedDriveEncryptionKey | null}> {
    return decryptWithKey(content, passphrase, GOOGLE_DRIVE_MAX_CONFIG_BYTES, options);
}
/** 解密预览事务并返回其不可导出的派生密钥（v1/v3），供 MV3 唤醒后直接复用且使用全新随机 IV。 */
export function openDrivePreview(
    content: string,
    passphrase: string,
    options?: DriveDecryptOptions,
): Promise<{value: unknown; derivedKey: DerivedDriveEncryptionKey | null}> {
    return decryptWithKey(content, passphrase, GOOGLE_DRIVE_MAX_PREVIEW_BYTES, options);
}
/** 使用事务内预派生的不可导出密钥加密云端配置，每次调用均使用全新 96-bit 随机 IV。 */
export async function encryptDriveConfigWithKey(value: unknown, derivedKey: DerivedDriveEncryptionKey): Promise<string> {
    return encryptWithKey(encodePlaintext(value, GOOGLE_DRIVE_MAX_CONFIG_BYTES), derivedKey);
}
/** 使用事务内预派生的不可导出密钥加密本机预览事务，每次调用均使用全新 96-bit 随机 IV。 */
export async function encryptDrivePreviewWithKey(value: unknown, derivedKey: DerivedDriveEncryptionKey): Promise<string> {
    return encryptWithKey(encodePlaintext(value, GOOGLE_DRIVE_MAX_PREVIEW_BYTES), derivedKey);
}
