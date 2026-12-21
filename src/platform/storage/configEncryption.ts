/**
 * @file src/platform/storage/configEncryption.ts
 *
 * 文件职责：把配置存储值封装为带完整性校验的 AES-GCM 密文，并在读取时恢复运行态明文。
 * 主要内容：支持 v2（每记录独立 128 位随机盐 + HKDF-SHA-256 + 版本绑定 AAD + 96 位随机 IV）与 v1 历史兼容解密，缓存不可导出基础密钥并支持按需禁用明文缓存、LRU 刷新与按 AAD/全局驱逐。
 * 模块边界：本文件只处理配置值的可逆加解密与密文格式，不访问 IndexedDB、浏览器 storage、runtime 消息或配置领域模型；持久化、密钥来源与迁移由 configRepository 负责。
 */

import {base64ToBytes, bytesToBase64} from '@/src/shared/function/base64';
import {sha256Hex} from '@/src/shared/function/sha256';

export const FLUENTREAD_CONFIG_ENCRYPTION_KEY = 'FluentReadEncryption' as const;
export const CONFIG_ENCRYPTION_FORMAT = 'fluentread-config' as const;
export const CONFIG_ENCRYPTION_LEGACY_VERSION = 1 as const;
export const CONFIG_ENCRYPTION_VERSION = 2 as const;
export const CONFIG_ENCRYPTION_ALGORITHM = 'AES-GCM' as const;

const CONFIG_ENCRYPTION_V2_SALT_BYTES = 16;

export type ConfigEncryptionVersion =
    | typeof CONFIG_ENCRYPTION_LEGACY_VERSION
    | typeof CONFIG_ENCRYPTION_VERSION;

export interface LegacyEncryptedConfigPayload {
    format: typeof CONFIG_ENCRYPTION_FORMAT;
    version: typeof CONFIG_ENCRYPTION_LEGACY_VERSION;
    algorithm: typeof CONFIG_ENCRYPTION_ALGORITHM;
    iv: string;
    ciphertext: string;
}

export interface V2EncryptedConfigPayload {
    format: typeof CONFIG_ENCRYPTION_FORMAT;
    version: typeof CONFIG_ENCRYPTION_VERSION;
    algorithm: typeof CONFIG_ENCRYPTION_ALGORITHM;
    salt: string;
    iv: string;
    ciphertext: string;
}

export type EncryptedConfigPayload = LegacyEncryptedConfigPayload | V2EncryptedConfigPayload;

export interface EncryptConfigValueOptions {
    version?: ConfigEncryptionVersion;
}

export interface DecryptConfigValueOptions {
    /** 凭据、连接密钥与同步口令等敏感键必须设为 false，避免明文滞留堆内存。 */
    cacheable?: boolean;
}

export interface ConfigCryptoRuntime {
    readonly crypto: Crypto;
    readonly encoder: TextEncoder;
    readonly decoder: TextDecoder;
}

export function isEncryptedConfigPayload(value: unknown): value is EncryptedConfigPayload {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const candidate = value as Record<string, unknown>;
    if (
        candidate.format !== CONFIG_ENCRYPTION_FORMAT
        || candidate.algorithm !== CONFIG_ENCRYPTION_ALGORITHM
        || typeof candidate.iv !== 'string'
        || candidate.iv.length === 0
        || typeof candidate.ciphertext !== 'string'
        || candidate.ciphertext.length === 0
    ) {
        return false;
    }
    if (candidate.version === CONFIG_ENCRYPTION_LEGACY_VERSION) return true;
    if (candidate.version === CONFIG_ENCRYPTION_VERSION) {
        return typeof candidate.salt === 'string' && candidate.salt.length > 0;
    }
    return false;
}

interface CachedPlaintextEntry {
    readonly additionalData: string;
    readonly json: string;
}

const DEFAULT_TEXT_ENCODER = new TextEncoder();
const DEFAULT_TEXT_DECODER = new TextDecoder();
const DERIVED_KEY_CACHE_LIMIT = 16;
const DECRYPTED_JSON_CACHE_LIMIT = 8;
const SENSITIVE_DECRYPT_CACHE_AAD_PATTERN = /(?:^|\0)(?:session:|local:credentials$|local:fluentReadCloudSyncState$|local:cloudSyncCustomPassphrase:)/u;
const derivedKeyCache = new WeakMap<Crypto, Map<string, Promise<CryptoKey>>>();
const decryptedJsonCache = new WeakMap<Crypto, Map<string, CachedPlaintextEntry>>();

function isSensitiveAdditionalData(additionalData: string): boolean {
    return additionalData.length > 0 && SENSITIVE_DECRYPT_CACHE_AAD_PATTERN.test(additionalData);
}

function createDefaultRuntime(): ConfigCryptoRuntime {
    if (!globalThis.crypto?.subtle) throw new Error('当前浏览器不支持配置加密');
    return {
        crypto: globalThis.crypto,
        encoder: DEFAULT_TEXT_ENCODER,
        decoder: DEFAULT_TEXT_DECODER,
    };
}

function getCacheBucket<T>(store: WeakMap<Crypto, Map<string, T>>, cryptoInstance: Crypto): Map<string, T> {
    let bucket = store.get(cryptoInstance);
    if (!bucket) {
        bucket = new Map();
        store.set(cryptoInstance, bucket);
    }
    return bucket;
}

function buildV2Context(additionalData: string): string {
    return `${CONFIG_ENCRYPTION_FORMAT}:v2\0${additionalData}`;
}

function deriveCachedKey(
    runtime: ConfigCryptoRuntime,
    cacheKey: string,
    factory: () => Promise<CryptoKey>,
): Promise<CryptoKey> {
    const bucket = getCacheBucket(derivedKeyCache, runtime.crypto);
    const cached = bucket.get(cacheKey);
    if (cached) return cached;
    const pending = Promise.resolve().then(factory);
    if (bucket.size >= DERIVED_KEY_CACHE_LIMIT) bucket.delete(bucket.keys().next().value!);
    bucket.set(cacheKey, pending);
    void pending.catch(() => {
        if (bucket.get(cacheKey) === pending) bucket.delete(cacheKey);
    });
    return pending;
}

function deriveV1Key(runtime: ConfigCryptoRuntime, keyMaterial: string): Promise<CryptoKey> {
    return deriveCachedKey(runtime, `v1\0${keyMaterial}`, async () => {
        const digest = await runtime.crypto.subtle.digest(
            'SHA-256',
            runtime.encoder.encode(keyMaterial),
        );
        return runtime.crypto.subtle.importKey('raw', digest, CONFIG_ENCRYPTION_ALGORITHM, false, ['encrypt', 'decrypt']);
    });
}

function deriveV2BaseKey(runtime: ConfigCryptoRuntime, keyMaterial: string): Promise<CryptoKey> {
    return deriveCachedKey(runtime, `v2\0${keyMaterial}`, () => (
        runtime.crypto.subtle.importKey(
            'raw',
            runtime.encoder.encode(`${CONFIG_ENCRYPTION_FORMAT}:v2:ikm\0${keyMaterial}`),
            'HKDF',
            false,
            ['deriveKey'],
        )
    ));
}

function deriveV2RecordKey(
    runtime: ConfigCryptoRuntime,
    baseKey: CryptoKey,
    salt: Uint8Array<ArrayBuffer>,
    context: string,
    usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
    return runtime.crypto.subtle.deriveKey(
        {
            name: 'HKDF',
            hash: 'SHA-256',
            salt,
            info: runtime.encoder.encode(context),
        },
        baseKey,
        {name: CONFIG_ENCRYPTION_ALGORITHM, length: 256},
        false,
        [usage],
    );
}

export function invalidateDecryptedConfigCache(
    additionalData?: string,
    runtime?: Pick<ConfigCryptoRuntime, 'crypto'>,
): void {
    const cryptoInstance = runtime?.crypto ?? globalThis.crypto;
    if (!cryptoInstance) return;
    const bucket = decryptedJsonCache.get(cryptoInstance);
    if (!bucket) return;
    if (additionalData === undefined) {
        bucket.clear();
        return;
    }
    for (const [cacheKey, entry] of bucket) {
        if (entry.additionalData === additionalData) bucket.delete(cacheKey);
    }
}

export function clearConfigEncryptionCaches(
    runtime?: Pick<ConfigCryptoRuntime, 'crypto'>,
): void {
    const cryptoInstance = runtime?.crypto ?? globalThis.crypto;
    if (!cryptoInstance) return;
    decryptedJsonCache.get(cryptoInstance)?.clear();
    derivedKeyCache.get(cryptoInstance)?.clear();
}

export async function encryptConfigValue(
    value: unknown,
    runtime: ConfigCryptoRuntime = createDefaultRuntime(),
    keyMaterial: string = FLUENTREAD_CONFIG_ENCRYPTION_KEY,
    additionalData = '',
    options: EncryptConfigValueOptions = {},
): Promise<EncryptedConfigPayload> {
    const version = options.version ?? CONFIG_ENCRYPTION_VERSION;
    if (version !== CONFIG_ENCRYPTION_LEGACY_VERSION && version !== CONFIG_ENCRYPTION_VERSION) {
        throw new TypeError('不支持的配置加密版本');
    }
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('配置值不是可序列化 JSON');
    const iv = runtime.crypto.getRandomValues(new Uint8Array(12));
    const plaintext = runtime.encoder.encode(serialized);
    if (version === CONFIG_ENCRYPTION_LEGACY_VERSION) {
        const key = await deriveV1Key(runtime, keyMaterial);
        const ciphertext = await runtime.crypto.subtle.encrypt(
            {
                name: CONFIG_ENCRYPTION_ALGORITHM,
                iv,
                ...(additionalData ? {additionalData: runtime.encoder.encode(additionalData)} : {}),
            },
            key,
            plaintext,
        );
        return {
            format: CONFIG_ENCRYPTION_FORMAT,
            version: CONFIG_ENCRYPTION_LEGACY_VERSION,
            algorithm: CONFIG_ENCRYPTION_ALGORITHM,
            iv: bytesToBase64(iv),
            ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
        };
    }
    const salt = runtime.crypto.getRandomValues(new Uint8Array(CONFIG_ENCRYPTION_V2_SALT_BYTES));
    const context = buildV2Context(additionalData);
    const baseKey = await deriveV2BaseKey(runtime, keyMaterial);
    const key = await deriveV2RecordKey(runtime, baseKey, salt, context, 'encrypt');
    const ciphertext = await runtime.crypto.subtle.encrypt(
        {
            name: CONFIG_ENCRYPTION_ALGORITHM,
            iv,
            additionalData: runtime.encoder.encode(context),
        },
        key,
        plaintext,
    );
    return {
        format: CONFIG_ENCRYPTION_FORMAT,
        version: CONFIG_ENCRYPTION_VERSION,
        algorithm: CONFIG_ENCRYPTION_ALGORITHM,
        salt: bytesToBase64(salt),
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    };
}

export async function decryptConfigValue(
    value: unknown,
    runtime: ConfigCryptoRuntime = createDefaultRuntime(),
    keyMaterial: string = FLUENTREAD_CONFIG_ENCRYPTION_KEY,
    additionalData = '',
    options: DecryptConfigValueOptions = {},
): Promise<unknown> {
    if (!isEncryptedConfigPayload(value)) throw new TypeError('配置密文格式无效或版本不受支持');
    // 每次 AES-GCM 写入都生成随机 IV（v2 还包含随机盐）；完整密文元组唯一确定明文，
    // 非敏感公开配置并发读取时跳过重复解密并返回新解析副本；凭据、会话记录与自定义 E2EE 口令及显式 cacheable=false 跳过明文缓存。
    const cacheable = options.cacheable !== false && !isSensitiveAdditionalData(additionalData);
    let cache: {bucket: Map<string, CachedPlaintextEntry>; key: string} | null = null;
    if (cacheable) {
        const bucket = getCacheBucket(decryptedJsonCache, runtime.crypto);
        const saltSegment = value.version === CONFIG_ENCRYPTION_VERSION ? value.salt : '';
        const key = sha256Hex(
            `${value.version}\0${keyMaterial.length}\0${keyMaterial}\0${additionalData.length}\0${additionalData}\0${saltSegment.length}\0${saltSegment}\0${value.iv}\0${value.ciphertext.length}\0${value.ciphertext}`,
        );
        const cached = bucket.get(key);
        if (cached !== undefined) {
            bucket.delete(key);
            bucket.set(key, cached);
            return JSON.parse(cached.json);
        }
        cache = {bucket, key};
    }
    let plaintext: ArrayBuffer;
    if (value.version === CONFIG_ENCRYPTION_LEGACY_VERSION) {
        const key = await deriveV1Key(runtime, keyMaterial);
        try {
            plaintext = await runtime.crypto.subtle.decrypt(
                {
                    name: CONFIG_ENCRYPTION_ALGORITHM,
                    iv: base64ToBytes(value.iv),
                    ...(additionalData ? {additionalData: runtime.encoder.encode(additionalData)} : {}),
                },
                key,
                base64ToBytes(value.ciphertext),
            );
        } catch {
            throw new Error('配置密文校验失败');
        }
    } else {
        const baseKey = await deriveV2BaseKey(runtime, keyMaterial);
        const context = buildV2Context(additionalData);
        try {
            const saltBytes = base64ToBytes(value.salt);
            if (saltBytes.length !== CONFIG_ENCRYPTION_V2_SALT_BYTES) {
                throw new Error('invalid salt length');
            }
            const key = await deriveV2RecordKey(runtime, baseKey, saltBytes, context, 'decrypt');
            plaintext = await runtime.crypto.subtle.decrypt(
                {
                    name: CONFIG_ENCRYPTION_ALGORITHM,
                    iv: base64ToBytes(value.iv),
                    additionalData: runtime.encoder.encode(context),
                },
                key,
                base64ToBytes(value.ciphertext),
            );
        } catch {
            throw new Error('配置密文校验失败');
        }
    }
    const decoded = runtime.decoder.decode(plaintext);
    try {
        const parsed = JSON.parse(decoded);
        if (cache) {
            if (cache.bucket.size >= DECRYPTED_JSON_CACHE_LIMIT) {
                cache.bucket.delete(cache.bucket.keys().next().value!);
            }
            cache.bucket.set(cache.key, {additionalData, json: decoded});
        }
        return parsed;
    } catch {
        throw new Error('配置明文不是有效 JSON');
    }
}
