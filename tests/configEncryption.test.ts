import {describe, expect, it} from 'vitest';
import {
    CONFIG_ENCRYPTION_ALGORITHM,
    CONFIG_ENCRYPTION_FORMAT,
    CONFIG_ENCRYPTION_LEGACY_VERSION,
    CONFIG_ENCRYPTION_VERSION,
    FLUENTREAD_CONFIG_ENCRYPTION_KEY,
    clearConfigEncryptionCaches,
    decryptConfigValue,
    encryptConfigValue,
    invalidateDecryptedConfigCache,
    isEncryptedConfigPayload,
    type V2EncryptedConfigPayload,
} from '@/src/platform/storage/configEncryption';

function flipLastByte(encoded: string): string {
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    bytes[bytes.length - 1] ^= 1;
    return btoa(String.fromCharCode(...bytes));
}

describe('配置 AES-GCM 加密', () => {
    it('默认使用 v2（随机盐 + HKDF + 版本绑定 AAD）往返完整 Unicode 配置，并兼容 v1 解密', async () => {
        const value = {
            service: 'openai',
            token: {openai: 'sk-sensitive-sentinel'},
            user_role: {openai: '请翻译成自然中文'},
            system_role: {openai: '你是专业译者'},
            sites: ['例子.测试'],
        };

        const encrypted = await encryptConfigValue(value);

        expect(FLUENTREAD_CONFIG_ENCRYPTION_KEY).toBe('FluentReadEncryption');
        expect(CONFIG_ENCRYPTION_LEGACY_VERSION).toBe(1);
        expect(CONFIG_ENCRYPTION_VERSION).toBe(2);
        expect(encrypted).toMatchObject({
            format: CONFIG_ENCRYPTION_FORMAT,
            version: CONFIG_ENCRYPTION_VERSION,
            algorithm: CONFIG_ENCRYPTION_ALGORITHM,
        });
        expect((encrypted as V2EncryptedConfigPayload).salt.length).toBeGreaterThan(0);
        expect(JSON.stringify(encrypted)).not.toContain('sk-sensitive-sentinel');
        await expect(decryptConfigValue(encrypted)).resolves.toEqual(value);

        const legacy = await encryptConfigValue(value, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, 'db\0local:config', {
            version: CONFIG_ENCRYPTION_LEGACY_VERSION,
        });
        expect(legacy.version).toBe(1);
        expect('salt' in legacy).toBe(false);
        await expect(decryptConfigValue(legacy, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, 'db\0local:config')).resolves.toEqual(value);

        const legacyNoAad = await encryptConfigValue(value, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, '', {
            version: CONFIG_ENCRYPTION_LEGACY_VERSION,
        });
        await expect(decryptConfigValue(legacyNoAad, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, '')).resolves.toEqual(value);

        await expect(encryptConfigValue(value, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, '', {
            version: 99 as 2,
        })).rejects.toThrow('不支持的配置加密版本');
    });

    it('相同明文每次生成不同盐、IV 和密文', async () => {
        const first = await encryptConfigValue({to: 'zh-Hans'}) as V2EncryptedConfigPayload;
        const second = await encryptConfigValue({to: 'zh-Hans'}) as V2EncryptedConfigPayload;

        expect(first.salt).not.toBe(second.salt);
        expect(first.iv).not.toBe(second.iv);
        expect(first.ciphertext).not.toBe(second.ciphertext);
        await expect(decryptConfigValue(first)).resolves.toEqual({to: 'zh-Hans'});
        await expect(decryptConfigValue(second)).resolves.toEqual({to: 'zh-Hans'});
    });

    it('密钥、AAD、盐、IV、版本或密文被篡改与降级伪造时拒绝解密', async () => {
        const aad = 'FluentReadConfiguration\0local:config';
        const encrypted = await encryptConfigValue(
            {secret: 'value'},
            undefined,
            'install-random-key',
            aad,
        ) as V2EncryptedConfigPayload;
        const tamperedCiphertext = {
            ...encrypted,
            ciphertext: flipLastByte(encrypted.ciphertext),
        };
        const tamperedIv = {
            ...encrypted,
            iv: flipLastByte(encrypted.iv),
        };
        const tamperedSalt = {
            ...encrypted,
            salt: flipLastByte(encrypted.salt),
        };
        const shortSalt = {
            ...encrypted,
            salt: btoa('1234'),
        };
        const downgradedToV1 = {
            format: encrypted.format,
            version: CONFIG_ENCRYPTION_LEGACY_VERSION,
            algorithm: encrypted.algorithm,
            iv: encrypted.iv,
            ciphertext: encrypted.ciphertext,
        };

        await expect(decryptConfigValue(encrypted, undefined, 'wrong-key', aad)).rejects.toThrow('配置密文校验失败');
        await expect(decryptConfigValue(encrypted, undefined, 'install-random-key', 'FluentReadConfiguration\0local:credentials')).rejects.toThrow('配置密文校验失败');
        await expect(decryptConfigValue(tamperedCiphertext, undefined, 'install-random-key', aad)).rejects.toThrow('配置密文校验失败');
        await expect(decryptConfigValue(tamperedIv, undefined, 'install-random-key', aad)).rejects.toThrow('配置密文校验失败');
        await expect(decryptConfigValue(tamperedSalt, undefined, 'install-random-key', aad)).rejects.toThrow('配置密文校验失败');
        await expect(decryptConfigValue(shortSalt, undefined, 'install-random-key', aad)).rejects.toThrow('配置密文校验失败');
        await expect(decryptConfigValue(downgradedToV1, undefined, 'install-random-key', aad)).rejects.toThrow('配置密文校验失败');

        // v1 密文篡改密钥/AAD/伪造升级到 v2 也必须拒绝
        const legacy = await encryptConfigValue({secret: 'v1'}, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, aad, {
            version: CONFIG_ENCRYPTION_LEGACY_VERSION,
        });
        await expect(decryptConfigValue(legacy, undefined, 'wrong-key', aad)).rejects.toThrow('配置密文校验失败');
        await expect(decryptConfigValue(legacy, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, 'other-aad')).rejects.toThrow('配置密文校验失败');
        await expect(decryptConfigValue({...legacy, version: 2}, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, aad)).rejects.toThrow('配置密文格式无效');
        await expect(decryptConfigValue({...legacy, version: 2, salt: encrypted.salt}, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, aad)).rejects.toThrow('配置密文校验失败');
    });

    it('IV 编码以 AA 结尾时，相同编码仍能解密，单比特修改必须拒绝', async () => {
        const runtime = {
            crypto: {
                subtle: globalThis.crypto.subtle,
                getRandomValues: (bytes: Uint8Array) => bytes.fill(0),
            },
            encoder: new TextEncoder(),
            decoder: new TextDecoder(),
        } as unknown as Parameters<typeof encryptConfigValue>[1];
        const value = {secret: 'value'};
        const encrypted = await encryptConfigValue(value, runtime);
        const unchanged = {...encrypted, iv: `${encrypted.iv.slice(0, -2)}AA`};
        expect(unchanged.iv).toBe(encrypted.iv);
        await expect(decryptConfigValue(unchanged, runtime)).resolves.toEqual(value);

        const tampered = {...encrypted, iv: flipLastByte(encrypted.iv)};
        expect(tampered.iv).not.toBe(encrypted.iv);
        expect(atob(tampered.iv).length).toBe(atob(encrypted.iv).length);
        await expect(decryptConfigValue(tampered, runtime)).rejects.toThrow('配置密文校验失败');
    });

    it('拒绝未知格式、空字段、缺盐 v2、未知版本和解密后非 JSON 内容', async () => {
        const validV2 = await encryptConfigValue({on: true}) as V2EncryptedConfigPayload;
        const validV1 = await encryptConfigValue({on: true}, undefined, FLUENTREAD_CONFIG_ENCRYPTION_KEY, '', {
            version: CONFIG_ENCRYPTION_LEGACY_VERSION,
        });
        expect(isEncryptedConfigPayload(validV2)).toBe(true);
        expect(isEncryptedConfigPayload(validV1)).toBe(true);
        expect(isEncryptedConfigPayload(null)).toBe(false);
        expect(isEncryptedConfigPayload([])).toBe(false);
        expect(isEncryptedConfigPayload({...validV2, format: 'unknown'})).toBe(false);
        expect(isEncryptedConfigPayload({...validV2, version: 3})).toBe(false);
        expect(isEncryptedConfigPayload({...validV2, salt: ''})).toBe(false);
        expect(isEncryptedConfigPayload({...validV1, version: 2})).toBe(false);
        expect(isEncryptedConfigPayload({...validV2, algorithm: 'AES-CBC'})).toBe(false);
        expect(isEncryptedConfigPayload({...validV2, iv: ''})).toBe(false);
        expect(isEncryptedConfigPayload({...validV2, ciphertext: ''})).toBe(false);
        await expect(decryptConfigValue({plaintext: {on: true}})).rejects.toThrow('配置密文格式无效');

        const nonJson = await encryptConfigValue('not-json');
        const invalidJsonRuntime = {
            crypto: {
                subtle: {
                    importKey: globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle),
                    deriveKey: globalThis.crypto.subtle.deriveKey.bind(globalThis.crypto.subtle),
                    decrypt: async () => new TextEncoder().encode('not-json').buffer,
                },
            },
            encoder: new TextEncoder(),
            decoder: new TextDecoder(),
        } as unknown as Parameters<typeof decryptConfigValue>[1];
        await expect(decryptConfigValue(nonJson, invalidJsonRuntime)).rejects.toThrow('配置明文不是有效 JSON');
    });

    it('浏览器缺少 Web Crypto 时明确拒绝写入且缓存清理安全无副作用', async () => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        Object.defineProperty(globalThis, 'crypto', {configurable: true, value: undefined});
        try {
            await expect(encryptConfigValue({on: true})).rejects.toThrow('不支持配置加密');
            expect(() => invalidateDecryptedConfigCache('db\0local:config')).not.toThrow();
            expect(() => clearConfigEncryptionCaches()).not.toThrow();
        } finally {
            if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
        }
    });

    it('支持按需禁用敏感键明文缓存，并支持按 AAD 驱逐与全量清空缓存', async () => {
        let decryptCalls = 0;
        let importKeyCalls = 0;
        const runtime = {
            crypto: {
                getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
                subtle: {
                    digest: globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle),
                    importKey: async (...args: Parameters<SubtleCrypto['importKey']>) => {
                        importKeyCalls += 1;
                        return globalThis.crypto.subtle.importKey(...args);
                    },
                    deriveKey: globalThis.crypto.subtle.deriveKey.bind(globalThis.crypto.subtle),
                    encrypt: globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle),
                    decrypt: async (algo: AlgorithmIdentifier, key: CryptoKey, data: BufferSource) => {
                        decryptCalls += 1;
                        return globalThis.crypto.subtle.decrypt(algo, key, data);
                    },
                },
            },
            encoder: new TextEncoder(),
            decoder: new TextDecoder(),
        } as unknown as Parameters<typeof encryptConfigValue>[1];

        // 空缓存时清理直接返回
        invalidateDecryptedConfigCache('db\0local:config', runtime);
        clearConfigEncryptionCaches(runtime);

        const publicPayload = await encryptConfigValue({theme: 'light'}, runtime, 'k1', 'db\0local:config');
        const otherPublicPayload = await encryptConfigValue({items: [1]}, runtime, 'k1', 'db\0local:configHistory');
        const secretPayload = await encryptConfigValue({token: 'sk-secret'}, runtime, 'k1', 'db\0local:customSensitive');
        expect(importKeyCalls).toBe(1);

        // 非敏感键命中缓存；敏感键（cacheable: false）绝不写入或读取明文缓存
        await expect(decryptConfigValue(publicPayload, runtime, 'k1', 'db\0local:config')).resolves.toEqual({theme: 'light'});
        await expect(decryptConfigValue(publicPayload, runtime, 'k1', 'db\0local:config')).resolves.toEqual({theme: 'light'});
        await expect(decryptConfigValue(otherPublicPayload, runtime, 'k1', 'db\0local:configHistory')).resolves.toEqual({items: [1]});
        expect(decryptCalls).toBe(2);

        await expect(decryptConfigValue(secretPayload, runtime, 'k1', 'db\0local:customSensitive', {cacheable: false})).resolves.toEqual({token: 'sk-secret'});
        await expect(decryptConfigValue(secretPayload, runtime, 'k1', 'db\0local:customSensitive', {cacheable: false})).resolves.toEqual({token: 'sk-secret'});
        expect(decryptCalls).toBe(4);

        // 仅驱逐 local:config，local:configHistory 仍命中缓存
        invalidateDecryptedConfigCache('db\0local:config', runtime);
        await expect(decryptConfigValue(otherPublicPayload, runtime, 'k1', 'db\0local:configHistory')).resolves.toEqual({items: [1]});
        expect(decryptCalls).toBe(4);
        await expect(decryptConfigValue(publicPayload, runtime, 'k1', 'db\0local:config')).resolves.toEqual({theme: 'light'});
        expect(decryptCalls).toBe(5);

        // 无参数驱逐清空全部明文缓存，不清空基础密钥缓存
        invalidateDecryptedConfigCache(undefined, runtime);
        await expect(decryptConfigValue(otherPublicPayload, runtime, 'k1', 'db\0local:configHistory')).resolves.toEqual({items: [1]});
        expect(decryptCalls).toBe(6);
        expect(importKeyCalls).toBe(1);

        // clearConfigEncryptionCaches 清空明文与派生密钥两级缓存
        clearConfigEncryptionCaches(runtime);
        await expect(decryptConfigValue(otherPublicPayload, runtime, 'k1', 'db\0local:configHistory')).resolves.toEqual({items: [1]});
        expect(decryptCalls).toBe(7);
        expect(importKeyCalls).toBe(2);

        // 默认全局 crypto 上的清理调用同样安全
        invalidateDecryptedConfigCache('db\0local:config');
        clearConfigEncryptionCaches();
    });

    it('按密钥材料与密文内容缓存派生密钥与解密结果，并支持上限淘汰与失败清理', async () => {
        let decryptCalls = 0;
        let failFirstDigest = true;
        const runtime = {
            crypto: {
                getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
                subtle: {
                    digest: async (algo: AlgorithmIdentifier, data: BufferSource) => {
                        if (failFirstDigest) {
                            failFirstDigest = false;
                            throw new Error('transient digest failure');
                        }
                        return globalThis.crypto.subtle.digest(algo, data);
                    },
                    importKey: globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle),
                    deriveKey: globalThis.crypto.subtle.deriveKey.bind(globalThis.crypto.subtle),
                    encrypt: globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle),
                    decrypt: async (algo: AlgorithmIdentifier, key: CryptoKey, data: BufferSource) => {
                        decryptCalls += 1;
                        return globalThis.crypto.subtle.decrypt(algo, key, data);
                    },
                },
            },
            encoder: new TextEncoder(),
            decoder: new TextDecoder(),
        } as unknown as Parameters<typeof encryptConfigValue>[1];

        // 首次派生失败应自动驱逐缓存，后续使用同一密钥材料能够恢复成功。
        await expect(encryptConfigValue(undefined)).rejects.toThrow('可序列化 JSON');
        await expect(encryptConfigValue({ok: true}, runtime, 'recover-key', '', {version: 1})).rejects.toThrow('transient digest failure');
        const encrypted = await encryptConfigValue({nested: {flag: true}}, runtime, 'recover-key', '', {version: 1});
        const first = await decryptConfigValue(encrypted, runtime, 'recover-key') as {nested: {flag: boolean}};
        first.nested.flag = false;
        const second = await decryptConfigValue(encrypted, runtime, 'recover-key') as {nested: {flag: boolean}};
        expect(second).toEqual({nested: {flag: true}});
        expect(decryptCalls).toBe(1);

        // 超过明文缓存上限与派生密钥缓存上限时按 FIFO 淘汰且保持正确解密。
        for (let i = 0; i < 18; i += 1) {
            const payload = await encryptConfigValue({index: i}, runtime, `key-${i}`);
            await expect(decryptConfigValue(payload, runtime, `key-${i}`)).resolves.toEqual({index: i});
        }
    });

    it('陈旧失败的密钥派生 Promise 不会误删后来同键的新有效缓存条目', async () => {
        let rejectSlow!: (error: Error) => void;
        let slowStarted = false;
        let raceKeyImportCalls = 0;
        const raceRuntime = {
            crypto: {
                getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
                subtle: {
                    digest: globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle),
                    importKey: async (
                        format: KeyFormat,
                        keyData: BufferSource,
                        algorithm: AlgorithmIdentifier,
                        extractable: boolean,
                        keyUsages: KeyUsage[],
                    ) => {
                        const text = new TextDecoder().decode(keyData as ArrayBufferView);
                        if (text.endsWith('\0race-key')) {
                            raceKeyImportCalls += 1;
                            if (!slowStarted) {
                                slowStarted = true;
                                return new Promise<CryptoKey>((_resolve, reject) => {
                                    rejectSlow = reject;
                                });
                            }
                        }
                        return globalThis.crypto.subtle.importKey(format as 'raw', keyData, algorithm, extractable, keyUsages);
                    },
                    deriveKey: globalThis.crypto.subtle.deriveKey.bind(globalThis.crypto.subtle),
                    encrypt: globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle),
                    decrypt: globalThis.crypto.subtle.decrypt.bind(globalThis.crypto.subtle),
                },
            },
            encoder: new TextEncoder(),
            decoder: new TextDecoder(),
        } as unknown as Parameters<typeof encryptConfigValue>[1];

        const slowFailure = encryptConfigValue({step: 'stale'}, raceRuntime, 'race-key');
        // 写入 16 个不同密钥淘汰仍在途的旧条目，使同键新请求建立独立的新缓存项。
        for (let i = 0; i < 16; i += 1) {
            await encryptConfigValue({pad: i}, raceRuntime, `pad-key-${i}`);
        }
        const freshPayload = await encryptConfigValue({step: 'fresh'}, raceRuntime, 'race-key');
        expect(raceKeyImportCalls).toBe(2);

        rejectSlow(new Error('stale importKey rejected'));
        await expect(slowFailure).rejects.toThrow('stale importKey rejected');

        // 旧 Promise 拒绝后不得删除 fresh 缓存；再次使用同键应直接命中缓存（importKey 次数保持为 2）。
        await expect(encryptConfigValue({step: 'reuse'}, raceRuntime, 'race-key')).resolves.toBeTruthy();
        expect(raceKeyImportCalls).toBe(2);
        await expect(decryptConfigValue(freshPayload, raceRuntime, 'race-key')).resolves.toEqual({step: 'fresh'});
    });

    it('敏感凭据、会话记录与自定义 E2EE 口令跳过明文缓存，普通配置命中缓存时按 LRU 刷新避免被冷键挤出', async () => {
        let decryptCalls = 0;
        const runtime = {
            crypto: {
                getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
                subtle: {
                    digest: globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle),
                    importKey: globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle),
                    deriveKey: globalThis.crypto.subtle.deriveKey.bind(globalThis.crypto.subtle),
                    encrypt: globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle),
                    decrypt: async (algo: AlgorithmIdentifier, key: CryptoKey, data: BufferSource) => {
                        decryptCalls += 1;
                        return globalThis.crypto.subtle.decrypt(algo, key, data);
                    },
                },
            },
            encoder: new TextEncoder(),
            decoder: new TextDecoder(),
        } as unknown as Parameters<typeof encryptConfigValue>[1];

        for (const sensitiveAad of [
            'FluentReadConfiguration\0local:credentials',
            'FluentReadConfiguration\0local:fluentReadCloudSyncState',
            'FluentReadConfiguration\0session:credentials',
            'FluentReadConfiguration\0local:cloudSyncCustomPassphrase:webdav',
        ]) {
            const before = decryptCalls;
            const payload = await encryptConfigValue({secret: sensitiveAad}, runtime, 'k-sens', sensitiveAad);
            await expect(decryptConfigValue(payload, runtime, 'k-sens', sensitiveAad)).resolves.toEqual({secret: sensitiveAad});
            await expect(decryptConfigValue(payload, runtime, 'k-sens', sensitiveAad)).resolves.toEqual({secret: sensitiveAad});
            // 每次读取均执行真实解密，绝不驻留明文缓存
            expect(decryptCalls - before).toBe(2);
        }

        // LRU 刷新：先放入 hotKey，再写入 7 个冷键并回访 hotKey，随后再写入 1 个冷键淘汰最久未用的 cold-0 而非 hotKey
        const hotAad = 'FluentReadConfiguration\0local:config';
        const hotPayload = await encryptConfigValue({hot: true}, runtime, 'k-lru', hotAad);
        await decryptConfigValue(hotPayload, runtime, 'k-lru', hotAad);
        const coldPayloads = [];
        for (let i = 0; i < 8; i += 1) {
            coldPayloads.push(await encryptConfigValue({cold: i}, runtime, 'k-lru', `FluentReadConfiguration\0local:other${i}`));
        }
        for (let i = 0; i < 7; i += 1) {
            await decryptConfigValue(coldPayloads[i]!, runtime, 'k-lru', `FluentReadConfiguration\0local:other${i}`);
        }
        // 回访 hotPayload 刷新其 LRU 位置（应命中缓存）
        const callsBeforeHotHit = decryptCalls;
        await expect(decryptConfigValue(hotPayload, runtime, 'k-lru', hotAad)).resolves.toEqual({hot: true});
        expect(decryptCalls).toBe(callsBeforeHotHit);
        // 写入第 9 个不同条目触发淘汰，被淘汰的应是 cold-0，hotPayload 仍命中缓存
        await decryptConfigValue(coldPayloads[7]!, runtime, 'k-lru', 'FluentReadConfiguration\0local:other7');
        const callsAfterEviction = decryptCalls;
        await expect(decryptConfigValue(hotPayload, runtime, 'k-lru', hotAad)).resolves.toEqual({hot: true});
        expect(decryptCalls).toBe(callsAfterEviction);
    });
});
