/**
 * @file src/platform/fluentread-cloud/vaultCrypto.ts
 * 文件职责：实现 FluentRead 零知识云同步的客户端密码学原语、信封校验、分槽子密钥派生与有界压缩。
 * 主要内容：UTF-8 NFC 口令规范化、PBKDF2-HMAC-SHA256 六十万次迭代包裹随机 256 位 VMK、HKDF-SHA256 逐次上传子密钥、AES-256-GCM 严格 AAD 绑定、受上限保护的 gzip 流式解压与明文 SHA-256 摘要。
 * 模块边界：仅依赖 Web Crypto API、标准流式压缩与 pako 回退，不访问网络、浏览器存储或业务配置对象。
 */
import {gzip as pakoGzip, Inflate as PakoInflate} from 'pako';
import {
    FLUENTREAD_CLOUD_CIPHER,
    FLUENTREAD_CLOUD_DEFAULT_MAX_PAYLOAD_BYTES,
    FLUENTREAD_CLOUD_KDF_ALG,
    FLUENTREAD_CLOUD_MAX_PASSPHRASE_LENGTH,
    FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
    FLUENTREAD_CLOUD_PBKDF2_ITERATIONS,
    FLUENTREAD_CLOUD_SLOT_ENVELOPE_FORMAT,
    FLUENTREAD_CLOUD_SLOT_SCHEMA_VERSION,
    FLUENTREAD_CLOUD_VAULT_META_FORMAT,
    FluentReadCloudError,
    isFluentReadCloudSlot,
    type CloudPassphraseStrengthLevel,
    type CloudPassphraseStrengthResult,
    type CloudSlotEncoding,
    type EncryptedSlotEnvelope,
    type FluentReadCloudSlot,
    type VaultMetaPayload,
} from './types';

export const VAULT_SALT_BYTES = 32;
export const VAULT_VMK_BYTES = 32;
export const VAULT_GCM_IV_BYTES = 12;
export const VAULT_GCM_TAG_BYTES = 16;
export const VAULT_DEFAULT_MAX_PLAINTEXT_BYTES = 10 * 1024 * 1024;
const CLOUD_IDENTIFIER_RE = /^[A-Za-z0-9._-]{1,128}$/u;

const COMMON_WEAK_PASSPHRASE_ROOTS = new Set([
    'password',
    'passphrase',
    'fluentread',
    'qwerty',
    'qwertyuiop',
    'asdfghjkl',
    'zxcvbnm',
    'admin',
    'administrator',
    'welcome',
    'letmein',
    'iloveyou',
    'changeme',
    'default',
    'secret',
]);

const KEYBOARD_AND_ALPHA_SEQUENCES = [
    'abcdefghijklmnopqrstuvwxyz',
    'zyxwvutsrqponmlkjihgfedcba',
    '01234567890123456789',
    '98765432109876543210',
    'qwertyuiopasdfghjklzxcvbnm',
    'mnbvcxzlkjhgfdsapoiuytrewq',
];

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});

export function isValidCloudIdentifier(value: unknown): value is string {
    return typeof value === 'string' && CLOUD_IDENTIFIER_RE.test(value);
}

function assertValidCloudIdentifier(value: string, label: string): string {
    if (!isValidCloudIdentifier(value)) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', `${label}格式不合法。`);
    }
    return value;
}

function isSequentialWeakPattern(lower: string): boolean {
    if (KEYBOARD_AND_ALPHA_SEQUENCES.some(seq => seq.includes(lower))) {
        return true;
    }
    let ascending = true;
    let descending = true;
    for (let i = 1; i < lower.length; i += 1) {
        const diff = lower.charCodeAt(i) - lower.charCodeAt(i - 1);
        if (diff !== 1) ascending = false;
        if (diff !== -1) descending = false;
        if (!ascending && !descending) return false;
    }
    return true;
}

function isWeakPassphrasePattern(trimmed: string): boolean {
    const lower = trimmed.toLowerCase();
    if (new Set(lower).size < 4) return true;
    if (/^\d+$/u.test(trimmed)) return true;
    if (/^(.{1,4})\1+$/u.test(lower)) return true;
    if (isSequentialWeakPattern(lower)) return true;
    const lettersOnly = lower.replace(/[^a-z]+/gu, '');
    if (
        lettersOnly.length > 0
        && COMMON_WEAK_PASSPHRASE_ROOTS.has(lettersOnly)
        && /^[a-z0-9!@#$%^&*._-]+$/u.test(lower)
        && trimmed.length < 18
    ) {
        return true;
    }
    return false;
}

export function evaluateCloudPassphraseStrength(passphrase: string): CloudPassphraseStrengthResult {
    const normalized = typeof passphrase === 'string' ? passphrase.normalize('NFC') : '';
    const trimmed = normalized.trim();
    if (trimmed.length < FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH) {
        return {
            level: 'too-short',
            score: 0,
            minLength: FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
            isWeakPattern: false,
        };
    }
    if (isWeakPassphrasePattern(trimmed)) {
        return {
            level: 'weak',
            score: 1,
            minLength: FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
            isWeakPattern: true,
        };
    }
    let classes = 0;
    if (/[a-z]/u.test(trimmed)) classes += 1;
    if (/[A-Z]/u.test(trimmed)) classes += 1;
    if (/\d/u.test(trimmed)) classes += 1;
    if (/[^A-Za-z0-9]/u.test(trimmed)) classes += 1;

    let score = classes >= 2 ? 2 : 1;
    if (trimmed.length >= 16) score += 1;
    if (classes >= 3 || (trimmed.length >= 16 && classes >= 2)) score += 1;
    if (classes >= 4 && score < 4) score = 4;

    const level: CloudPassphraseStrengthLevel = score >= 4 ? 'strong' : score >= 2 ? 'fair' : 'weak';
    return {
        level,
        score,
        minLength: FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
        isWeakPattern: false,
    };
}

export interface VaultCryptoRuntime {
    crypto?: Crypto;
    CompressionStream?: typeof globalThis.CompressionStream;
    DecompressionStream?: typeof globalThis.DecompressionStream;
}

function getCrypto(runtime?: VaultCryptoRuntime): Crypto {
    const target = runtime?.crypto ?? globalThis.crypto;
    if (!target?.subtle) {
        throw new FluentReadCloudError('UNAVAILABLE', '当前浏览器不支持 Web Crypto 端到端加密。');
    }
    return target;
}

export function normalizeCloudPassphrase(value: unknown, options?: {rejectWeakPattern?: boolean}): string {
    if (typeof value !== 'string') {
        throw new FluentReadCloudError('INVALID_PASSPHRASE', '加密密钥至少需要 12 个字符。');
    }
    const normalized = value.normalize('NFC');
    if (
        normalized.trim().length < FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH
        || normalized.length > FLUENTREAD_CLOUD_MAX_PASSPHRASE_LENGTH
    ) {
        throw new FluentReadCloudError('INVALID_PASSPHRASE', '加密密钥长度须在 12 至 1024 个字符之间。');
    }
    if (options?.rejectWeakPattern && evaluateCloudPassphraseStrength(normalized).isWeakPattern) {
        throw new FluentReadCloudError('INVALID_PASSPHRASE', '加密密钥过于简单（请避免纯数字、重复字符、连续序列或常见弱口令）。');
    }
    return normalized;
}

export function encodeBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 32_768) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
    }
    return btoa(binary);
}

export function decodeBase64(value: unknown, expectedLength?: number): Uint8Array<ArrayBuffer> {
    if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '密文字段 Base64 编码无效。');
    }
    let decoded: string;
    try {
        decoded = atob(value);
    } catch {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '密文字段 Base64 解码失败。');
    }
    const bytes = new Uint8Array(new ArrayBuffer(decoded.length));
    for (let i = 0; i < decoded.length; i += 1) {
        bytes[i] = decoded.charCodeAt(i);
    }
    if (encodeBase64(bytes) !== value || (expectedLength !== undefined && bytes.length !== expectedLength)) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '密文字段长度或编码格式不合法。');
    }
    return bytes;
}

export function buildWrapAad(params: {
    userId: string;
    vaultId: string;
    vaultVersion: number;
    keyWrapVersion: number;
    kdfAlg?: string;
    kdfIterations?: number;
}): Uint8Array<ArrayBuffer> {
    const userId = assertValidCloudIdentifier(params.userId, '用户标识');
    const vaultId = assertValidCloudIdentifier(params.vaultId, '保险库标识');
    const alg = params.kdfAlg ?? FLUENTREAD_CLOUD_KDF_ALG;
    const iterations = params.kdfIterations ?? FLUENTREAD_CLOUD_PBKDF2_ITERATIONS;
    const text = `fr-vault-wrap|v1|${userId}|${vaultId}|${params.vaultVersion}|${params.keyWrapVersion}|${alg}|${iterations}`;
    const encoded = encoder.encode(text);
    const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    out.set(encoded);
    return out;
}

export function buildSlotKdfInfo(slot: FluentReadCloudSlot): string {
    return `fluentread:e2ee:v1:slot:${slot}`;
}

export function buildSlotAad(params: {
    userId: string;
    vaultId: string;
    vaultVersion: number;
    slot: FluentReadCloudSlot;
    schemaVersion: number;
    revision: number;
    encoding: CloudSlotEncoding;
}): Uint8Array<ArrayBuffer> {
    const userId = assertValidCloudIdentifier(params.userId, '用户标识');
    const vaultId = assertValidCloudIdentifier(params.vaultId, '保险库标识');
    const text = `fr-slot-env|v1|${userId}|${vaultId}|${params.vaultVersion}|${params.slot}|${params.schemaVersion}|${params.revision}|${params.encoding}`;
    const encoded = encoder.encode(text);
    const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    out.set(encoded);
    return out;
}

export function defaultEncodingForSlot(slot: FluentReadCloudSlot): CloudSlotEncoding {
    return slot === 'settings' ? 'json' : 'gzip+json';
}

export async function sha256Hex(input: string | Uint8Array, runtime?: VaultCryptoRuntime): Promise<string> {
    const cryptoApi = getCrypto(runtime);
    const raw = typeof input === 'string' ? encoder.encode(input) : input;
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(raw);
    const digest = await cryptoApi.subtle.digest('SHA-256', copy);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function deriveKek(
    cryptoApi: Crypto,
    passphrase: string,
    salt: Uint8Array<ArrayBuffer>,
    iterations: number,
): Promise<CryptoKey> {
    const encoded = encoder.encode(passphrase);
    let material: CryptoKey;
    try {
        material = await cryptoApi.subtle.importKey('raw', encoded, 'PBKDF2', false, ['deriveKey']);
    } finally {
        encoded.fill(0);
    }
    return cryptoApi.subtle.deriveKey(
        {name: 'PBKDF2', hash: 'SHA-256', iterations, salt},
        material,
        {name: 'AES-GCM', length: 256},
        false,
        ['encrypt', 'decrypt'],
    );
}

export async function importVmkCryptoKey(
    rawVmk: Uint8Array,
    runtime?: VaultCryptoRuntime,
): Promise<CryptoKey> {
    if (rawVmk.byteLength !== VAULT_VMK_BYTES) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '保险库主密钥长度无效。');
    }
    const cryptoApi = getCrypto(runtime);
    const copy = new Uint8Array(new ArrayBuffer(rawVmk.byteLength));
    copy.set(rawVmk);
    try {
        return await cryptoApi.subtle.importKey('raw', copy, 'HKDF', false, ['deriveKey']);
    } finally {
        copy.fill(0);
    }
}

export function parseVaultMetaPayload(raw: unknown): VaultMetaPayload {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '保险库元数据格式无效。');
    }
    const candidate = raw as Partial<VaultMetaPayload>;
    if (
        candidate.format !== FLUENTREAD_CLOUD_VAULT_META_FORMAT
        || candidate.version !== 1
        || !isValidCloudIdentifier(candidate.vault_id)
        || typeof candidate.vault_version !== 'number'
        || !Number.isSafeInteger(candidate.vault_version)
        || candidate.vault_version < 1
        || typeof candidate.key_wrap_version !== 'number'
        || !Number.isSafeInteger(candidate.key_wrap_version)
        || candidate.key_wrap_version < 1
    ) {
        throw new FluentReadCloudError('UNSUPPORTED_ENVELOPE', '不支持的保险库元数据版本或格式。');
    }
    const kdf = candidate.kdf;
    const wrapped = candidate.wrapped_vmk;
    if (
        !kdf || typeof kdf !== 'object' || Array.isArray(kdf)
        || kdf.alg !== FLUENTREAD_CLOUD_KDF_ALG
        || kdf.iterations !== FLUENTREAD_CLOUD_PBKDF2_ITERATIONS
        || !wrapped || typeof wrapped !== 'object' || Array.isArray(wrapped)
        || wrapped.cipher !== FLUENTREAD_CLOUD_CIPHER
    ) {
        throw new FluentReadCloudError('UNSUPPORTED_ENVELOPE', '保险库加密参数不受支持或存在降级。');
    }
    decodeBase64(kdf.salt_b64, VAULT_SALT_BYTES);
    decodeBase64(wrapped.iv_b64, VAULT_GCM_IV_BYTES);
    const ciphertext = decodeBase64(wrapped.ciphertext_b64);
    if (ciphertext.byteLength !== VAULT_VMK_BYTES + VAULT_GCM_TAG_BYTES) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '保险库主密钥密文长度异常。');
    }
    return candidate as VaultMetaPayload;
}

export async function createVaultMetaPayload(params: {
    userId: string;
    passphrase: string;
    vaultId?: string;
    vaultVersion?: number;
    keyWrapVersion?: number;
    rawVmk?: Uint8Array;
    runtime?: VaultCryptoRuntime;
}): Promise<{meta: VaultMetaPayload; vmkKey: CryptoKey; rawVmk: Uint8Array<ArrayBuffer>}> {
    const normalizedPassphrase = normalizeCloudPassphrase(params.passphrase, {rejectWeakPattern: true});
    const cryptoApi = getCrypto(params.runtime);
    const vaultId = params.vaultId ?? cryptoApi.randomUUID();
    const vaultVersion = params.vaultVersion ?? 1;
    const keyWrapVersion = params.keyWrapVersion ?? 1;
    const salt = new Uint8Array(new ArrayBuffer(VAULT_SALT_BYTES));
    cryptoApi.getRandomValues(salt);
    const iv = new Uint8Array(new ArrayBuffer(VAULT_GCM_IV_BYTES));
    cryptoApi.getRandomValues(iv);
    const rawVmk = new Uint8Array(new ArrayBuffer(VAULT_VMK_BYTES));
    if (params.rawVmk) {
        if (params.rawVmk.byteLength !== VAULT_VMK_BYTES) {
            throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '保险库主密钥长度无效。');
        }
        rawVmk.set(params.rawVmk);
    } else {
        cryptoApi.getRandomValues(rawVmk);
    }

    const kek = await deriveKek(cryptoApi, normalizedPassphrase, salt, FLUENTREAD_CLOUD_PBKDF2_ITERATIONS);
    const aad = buildWrapAad({
        userId: params.userId,
        vaultId,
        vaultVersion,
        keyWrapVersion,
    });
    const encrypted = await cryptoApi.subtle.encrypt(
        {name: 'AES-GCM', iv, additionalData: aad, tagLength: 128},
        kek,
        rawVmk,
    );
    const vmkKey = await importVmkCryptoKey(rawVmk, params.runtime);
    const meta: VaultMetaPayload = {
        format: FLUENTREAD_CLOUD_VAULT_META_FORMAT,
        version: 1,
        vault_id: vaultId,
        vault_version: vaultVersion,
        key_wrap_version: keyWrapVersion,
        kdf: {
            alg: FLUENTREAD_CLOUD_KDF_ALG,
            iterations: FLUENTREAD_CLOUD_PBKDF2_ITERATIONS,
            salt_b64: encodeBase64(salt),
        },
        wrapped_vmk: {
            cipher: FLUENTREAD_CLOUD_CIPHER,
            iv_b64: encodeBase64(iv),
            ciphertext_b64: encodeBase64(new Uint8Array(encrypted)),
        },
    };
    return {meta, vmkKey, rawVmk};
}

export async function unwrapVaultMasterKey(params: {
    userId: string;
    meta: unknown;
    passphrase: string;
    runtime?: VaultCryptoRuntime;
}): Promise<{meta: VaultMetaPayload; vmkKey: CryptoKey; rawVmk: Uint8Array<ArrayBuffer>}> {
    const normalizedPassphrase = normalizeCloudPassphrase(params.passphrase);
    const meta = parseVaultMetaPayload(params.meta);
    const cryptoApi = getCrypto(params.runtime);
    const salt = decodeBase64(meta.kdf.salt_b64, VAULT_SALT_BYTES);
    const iv = decodeBase64(meta.wrapped_vmk.iv_b64, VAULT_GCM_IV_BYTES);
    const ciphertext = decodeBase64(meta.wrapped_vmk.ciphertext_b64, VAULT_VMK_BYTES + VAULT_GCM_TAG_BYTES);
    const kek = await deriveKek(cryptoApi, normalizedPassphrase, salt, meta.kdf.iterations);
    const aad = buildWrapAad({
        userId: params.userId,
        vaultId: meta.vault_id,
        vaultVersion: meta.vault_version,
        keyWrapVersion: meta.key_wrap_version,
        kdfAlg: meta.kdf.alg,
        kdfIterations: meta.kdf.iterations,
    });
    let decrypted: ArrayBuffer;
    try {
        decrypted = await cryptoApi.subtle.decrypt(
            {name: 'AES-GCM', iv, additionalData: aad, tagLength: 128},
            kek,
            ciphertext,
        );
    } catch {
        throw new FluentReadCloudError('WRONG_PASSPHRASE', '加密密钥不正确，无法解锁云端保险库。');
    }
    const rawVmk = new Uint8Array(new ArrayBuffer(decrypted.byteLength));
    try {
        rawVmk.set(new Uint8Array(decrypted));
    } finally {
        new Uint8Array(decrypted).fill(0);
    }
    const vmkKey = await importVmkCryptoKey(rawVmk, params.runtime);
    return {meta, vmkKey, rawVmk};
}

export async function rewrapVaultMasterKey(params: {
    userId: string;
    currentMeta: unknown;
    currentPassphrase: string;
    newPassphrase: string;
    runtime?: VaultCryptoRuntime;
}): Promise<{meta: VaultMetaPayload; vmkKey: CryptoKey; rawVmk: Uint8Array<ArrayBuffer>}> {
    const unwrapped = await unwrapVaultMasterKey({
        userId: params.userId,
        meta: params.currentMeta,
        passphrase: params.currentPassphrase,
        runtime: params.runtime,
    });
    try {
        return await createVaultMetaPayload({
            userId: params.userId,
            passphrase: params.newPassphrase,
            vaultId: unwrapped.meta.vault_id,
            vaultVersion: unwrapped.meta.vault_version,
            keyWrapVersion: unwrapped.meta.key_wrap_version + 1,
            rawVmk: unwrapped.rawVmk,
            runtime: params.runtime,
        });
    } finally {
        unwrapped.rawVmk.fill(0);
    }
}

function concatUint8Arrays(chunks: Uint8Array[], totalLength: number): Uint8Array<ArrayBuffer> {
    const merged = new Uint8Array(new ArrayBuffer(totalLength));
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

export async function compressGzipBytes(
    input: Uint8Array,
    runtime?: VaultCryptoRuntime,
): Promise<Uint8Array<ArrayBuffer>> {
    const CompressionCtor = runtime && 'CompressionStream' in runtime
        ? runtime.CompressionStream
        : globalThis.CompressionStream;
    if (typeof CompressionCtor === 'function') {
        const stream = new CompressionCtor('gzip');
        const writer = stream.writable.getWriter();
        const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
        copy.set(input);
        const writeDone = writer.write(copy).then(() => writer.close());
        const reader = stream.readable.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
            const {done, value} = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.byteLength;
        }
        await writeDone;
        return concatUint8Arrays(chunks, total);
    }
    const compressed = pakoGzip(input);
    const out = new Uint8Array(new ArrayBuffer(compressed.byteLength));
    out.set(compressed);
    return out;
}

export async function decompressGzipBytesBounded(
    input: Uint8Array,
    maxBytes: number,
    runtime?: VaultCryptoRuntime,
): Promise<Uint8Array<ArrayBuffer>> {
    const DecompressionCtor = runtime && 'DecompressionStream' in runtime
        ? runtime.DecompressionStream
        : globalThis.DecompressionStream;
    if (typeof DecompressionCtor === 'function') {
        const stream = new DecompressionCtor('gzip');
        const writer = stream.writable.getWriter();
        const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
        copy.set(input);
        const writeDone = writer.write(copy).then(() => writer.close()).catch(() => undefined);
        const reader = stream.readable.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            while (true) {
                const {done, value} = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > maxBytes) {
                    void writer.abort().catch(() => undefined);
                    await reader.cancel();
                    throw new FluentReadCloudError('PAYLOAD_TOO_LARGE', '云端解压数据超过安全上限。');
                }
                chunks.push(value);
            }
            await writeDone;
            return concatUint8Arrays(chunks, total);
        } catch (error) {
            if (error instanceof FluentReadCloudError) throw error;
            throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '云端压缩数据已损坏。');
        }
    }

    const inflater = new PakoInflate();
    const chunks: Uint8Array[] = [];
    let total = 0;
    inflater.onData = (chunk: Uint8Array) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
            throw new FluentReadCloudError('PAYLOAD_TOO_LARGE', '云端解压数据超过安全上限。');
        }
        chunks.push(chunk.slice());
    };
    inflater.push(input, true);
    if (inflater.err !== 0 || !inflater.ended) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '云端压缩数据已损坏。');
    }
    return concatUint8Arrays(chunks, total);
}

export function parseEncryptedSlotEnvelope(
    raw: unknown,
    expected?: {
        vaultId?: string;
        vaultVersion?: number;
        slot?: FluentReadCloudSlot;
        revision?: number;
    },
): EncryptedSlotEnvelope {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '槽位密文信封格式无效。');
    }
    const candidate = raw as Partial<EncryptedSlotEnvelope>;
    if (
        candidate.format !== FLUENTREAD_CLOUD_SLOT_ENVELOPE_FORMAT
        || candidate.version !== 1
        || !isValidCloudIdentifier(candidate.vault_id)
        || typeof candidate.vault_version !== 'number'
        || !Number.isSafeInteger(candidate.vault_version)
        || candidate.vault_version < 1
        || !isFluentReadCloudSlot(candidate.slot)
        || candidate.schema_version !== FLUENTREAD_CLOUD_SLOT_SCHEMA_VERSION
        || typeof candidate.revision !== 'number'
        || !Number.isSafeInteger(candidate.revision)
        || candidate.revision < 1
        || (candidate.encoding !== 'json' && candidate.encoding !== 'gzip+json')
        || candidate.cipher !== FLUENTREAD_CLOUD_CIPHER
    ) {
        throw new FluentReadCloudError('UNSUPPORTED_ENVELOPE', '槽位密文格式或加密版本不受支持。');
    }
    if (candidate.slot === 'settings' && candidate.encoding !== 'json') {
        throw new FluentReadCloudError('UNSUPPORTED_ENVELOPE', '配置槽位禁止压缩编码。');
    }
    if (candidate.kdf_info !== buildSlotKdfInfo(candidate.slot)) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '槽位密钥派生上下文不匹配。');
    }
    if (expected?.vaultId !== undefined && candidate.vault_id !== expected.vaultId) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '槽位密文所属保险库标识不匹配。');
    }
    if (expected?.vaultVersion !== undefined && candidate.vault_version !== expected.vaultVersion) {
        throw new FluentReadCloudError('VAULT_VERSION_MISMATCH', '云端保险库版本已变更。');
    }
    if (expected?.slot !== undefined && candidate.slot !== expected.slot) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '槽位密文目标槽位不匹配。');
    }
    if (expected?.revision !== undefined && candidate.revision !== expected.revision) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '槽位密文版本号不匹配。');
    }
    decodeBase64(candidate.hkdf_salt_b64, VAULT_SALT_BYTES);
    decodeBase64(candidate.iv_b64, VAULT_GCM_IV_BYTES);
    const ciphertext = decodeBase64(candidate.ciphertext_b64);
    if (ciphertext.byteLength < VAULT_GCM_TAG_BYTES) {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '槽位密文不完整。');
    }
    return candidate as EncryptedSlotEnvelope;
}

async function deriveSlotSubkey(
    cryptoApi: Crypto,
    vmkKey: CryptoKey,
    hkdfSalt: Uint8Array<ArrayBuffer>,
    kdfInfo: string,
    usages: KeyUsage[],
): Promise<CryptoKey> {
    const infoBytes = encoder.encode(kdfInfo);
    const infoCopy = new Uint8Array(new ArrayBuffer(infoBytes.byteLength));
    infoCopy.set(infoBytes);
    return cryptoApi.subtle.deriveKey(
        {name: 'HKDF', hash: 'SHA-256', salt: hkdfSalt, info: infoCopy},
        vmkKey,
        {name: 'AES-GCM', length: 256},
        false,
        usages,
    );
}

export async function encryptSlotPayload(params: {
    userId: string;
    vaultId: string;
    vaultVersion: number;
    slot: FluentReadCloudSlot;
    revision: number;
    payload: unknown;
    vmkKey: CryptoKey;
    maxPayloadBytes?: number;
    runtime?: VaultCryptoRuntime;
}): Promise<{envelope: EncryptedSlotEnvelope; serialized: string; plaintextSha256: string}> {
    const cryptoApi = getCrypto(params.runtime);
    const encoding = defaultEncodingForSlot(params.slot);
    const kdfInfo = buildSlotKdfInfo(params.slot);
    const jsonText = JSON.stringify(params.payload);
    const plaintextSha256 = await sha256Hex(jsonText, params.runtime);
    const jsonBytes = encoder.encode(jsonText);
    const bodyBytes = encoding === 'gzip+json'
        ? await compressGzipBytes(jsonBytes, params.runtime)
        : (() => {
            const copy = new Uint8Array(new ArrayBuffer(jsonBytes.byteLength));
            copy.set(jsonBytes);
            return copy;
        })();

    const hkdfSalt = new Uint8Array(new ArrayBuffer(VAULT_SALT_BYTES));
    cryptoApi.getRandomValues(hkdfSalt);
    const iv = new Uint8Array(new ArrayBuffer(VAULT_GCM_IV_BYTES));
    cryptoApi.getRandomValues(iv);

    const subkey = await deriveSlotSubkey(cryptoApi, params.vmkKey, hkdfSalt, kdfInfo, ['encrypt']);
    const aad = buildSlotAad({
        userId: params.userId,
        vaultId: params.vaultId,
        vaultVersion: params.vaultVersion,
        slot: params.slot,
        schemaVersion: FLUENTREAD_CLOUD_SLOT_SCHEMA_VERSION,
        revision: params.revision,
        encoding,
    });
    const encrypted = await cryptoApi.subtle.encrypt(
        {name: 'AES-GCM', iv, additionalData: aad, tagLength: 128},
        subkey,
        bodyBytes,
    );
    const envelope: EncryptedSlotEnvelope = {
        format: FLUENTREAD_CLOUD_SLOT_ENVELOPE_FORMAT,
        version: 1,
        vault_id: params.vaultId,
        vault_version: params.vaultVersion,
        slot: params.slot,
        schema_version: FLUENTREAD_CLOUD_SLOT_SCHEMA_VERSION,
        revision: params.revision,
        encoding,
        kdf_info: kdfInfo,
        hkdf_salt_b64: encodeBase64(hkdfSalt),
        cipher: FLUENTREAD_CLOUD_CIPHER,
        iv_b64: encodeBase64(iv),
        ciphertext_b64: encodeBase64(new Uint8Array(encrypted)),
    };
    const serialized = JSON.stringify(envelope);
    const maxBytes = params.maxPayloadBytes ?? FLUENTREAD_CLOUD_DEFAULT_MAX_PAYLOAD_BYTES;
    if (encoder.encode(serialized).byteLength > maxBytes) {
        throw new FluentReadCloudError('PAYLOAD_TOO_LARGE', '待同步的加密数据超过单槽位体积上限。');
    }
    return {envelope, serialized, plaintextSha256};
}

export async function decryptSlotPayload<T = unknown>(params: {
    userId: string;
    vaultId: string;
    vaultVersion: number;
    slot: FluentReadCloudSlot;
    expectedRevision?: number;
    envelope: unknown;
    vmkKey: CryptoKey;
    maxPlaintextBytes?: number;
    runtime?: VaultCryptoRuntime;
}): Promise<{payload: T; envelope: EncryptedSlotEnvelope; plaintextSha256: string}> {
    const parsed = parseEncryptedSlotEnvelope(params.envelope, {
        vaultId: params.vaultId,
        vaultVersion: params.vaultVersion,
        slot: params.slot,
        revision: params.expectedRevision,
    });
    const cryptoApi = getCrypto(params.runtime);
    const hkdfSalt = decodeBase64(parsed.hkdf_salt_b64, VAULT_SALT_BYTES);
    const iv = decodeBase64(parsed.iv_b64, VAULT_GCM_IV_BYTES);
    const ciphertext = decodeBase64(parsed.ciphertext_b64);
    const subkey = await deriveSlotSubkey(cryptoApi, params.vmkKey, hkdfSalt, parsed.kdf_info, ['decrypt']);
    const aad = buildSlotAad({
        userId: params.userId,
        vaultId: parsed.vault_id,
        vaultVersion: parsed.vault_version,
        slot: parsed.slot,
        schemaVersion: parsed.schema_version,
        revision: parsed.revision,
        encoding: parsed.encoding,
    });
    let decryptedBuffer: ArrayBuffer;
    try {
        decryptedBuffer = await cryptoApi.subtle.decrypt(
            {name: 'AES-GCM', iv, additionalData: aad, tagLength: 128},
            subkey,
            ciphertext,
        );
    } catch {
        throw new FluentReadCloudError('WRONG_PASSPHRASE', '槽位密文认证失败，密钥不匹配或密文已被篡改。');
    }
    const maxPlaintext = params.maxPlaintextBytes ?? VAULT_DEFAULT_MAX_PLAINTEXT_BYTES;
    const rawBytes = new Uint8Array(decryptedBuffer);
    const plainBytes = parsed.encoding === 'gzip+json'
        ? await decompressGzipBytesBounded(rawBytes, maxPlaintext, params.runtime)
        : rawBytes;
    if (plainBytes.byteLength > maxPlaintext) {
        throw new FluentReadCloudError('PAYLOAD_TOO_LARGE', '解密后的明文体积超过安全上限。');
    }
    let jsonText: string;
    let payload: T;
    try {
        jsonText = decoder.decode(plainBytes);
        payload = JSON.parse(jsonText) as T;
    } catch {
        throw new FluentReadCloudError('CORRUPTED_ENVELOPE', '解密后的槽位内容不是有效 UTF-8 JSON。');
    }
    const plaintextSha256 = await sha256Hex(jsonText, params.runtime);
    return {payload, envelope: parsed, plaintextSha256};
}
