import {afterEach, describe, expect, it, vi} from 'vitest';
import {decryptDriveConfig, deriveDriveEncryptionKey, DRIVE_ENCRYPTION_FORMAT, DRIVE_ENCRYPTION_ITERATIONS, encryptDriveConfig, encryptDrivePreviewWithKey, inspectDriveEncryptedEnvelope, openDrivePreview, validateDrivePassphrase} from '@/src/platform/google-drive/encryption';
import {GOOGLE_DRIVE_MAX_BYTES, GOOGLE_DRIVE_MAX_CONFIG_BYTES, GOOGLE_DRIVE_MAX_PREVIEW_BYTES} from '@/src/platform/google-drive/constants';

const password = 'fixture only long passphrase';
afterEach(() => vi.unstubAllGlobals());
describe('Google Drive 本机认证加密', () => {
    it('真实 Web Crypto 加密完整私密内容，随机化密文，并在另一端完整恢复', async () => {
        const value = {token: 'fixture-oauth-token', apiKeys: ['fixture-key'], headers: {Authorization: 'fixture-header'}, body: 'fixture-body', url: 'https://fixture.invalid/?auth=fixture-query'};
        const first = await encryptDriveConfig(value, password);
        const second = await encryptDriveConfig(value, password);
        expect(first).not.toBe(second);
        for (const privateValue of Object.values(value).flatMap(value => typeof value === 'string' ? [value] : Object.values(value))) expect(first).not.toContain(privateValue);
        expect(JSON.parse(first)).toMatchObject({format: DRIVE_ENCRYPTION_FORMAT, iterations: DRIVE_ENCRYPTION_ITERATIONS, cipher: 'AES-256-GCM'});
        expect(await decryptDriveConfig(first, password)).toEqual(value);
        await expect(decryptDriveConfig(first, 'a different fixture password')).rejects.toThrow('口令不正确');
        const tampered = JSON.parse(first);
        const bytes = Uint8Array.from(atob(tampered.ciphertext), c => c.charCodeAt(0));
        bytes[0] ^= 1;
        tampered.ciphertext = btoa(String.fromCharCode(...bytes));
        await expect(decryptDriveConfig(JSON.stringify(tampered), password)).rejects.toThrow('已损坏');
    });
    it('拒绝短口令、空格、超长口令和非字符串，保留合法口令的空格', async () => {
        for (const invalid of [null, 12, '', '12345', '      ', 'a'.repeat(1025)]) expect(() => validateDrivePassphrase(invalid)).toThrow('6');
        validateDrivePassphrase('123456');
        const content = await encryptDriveConfig({a: 1}, `  ${password}  `);
        await expect(decryptDriveConfig(content, password)).rejects.toThrow('口令不正确');
    });
    it('拒绝明文、降级版本、非法长度与无效编码', async () => {
        const content = await encryptDriveConfig({a: 1}, password);
        const envelope = JSON.parse(content);
        for (const invalid of ['broken', 'null', '[]', '{}', JSON.stringify({format: 'plaintext'}), JSON.stringify({...envelope, version: 2}), JSON.stringify({...envelope, kdf: 'none'}), JSON.stringify({...envelope, iterations: 1}), JSON.stringify({...envelope, cipher: 'AES-CBC'})]) await expect(decryptDriveConfig(invalid, password)).rejects.toThrow();
        for (const patch of [{salt: null}, {salt: '???'}, {salt: 'a'}, {salt: 'YQ=='}, {iv: 'YQ=='}, {ciphertext: 'YQ=='}, {ciphertext: 'YR=='}]) await expect(decryptDriveConfig(JSON.stringify({...envelope, ...patch}), password)).rejects.toThrow();
        await expect(decryptDriveConfig('x'.repeat(GOOGLE_DRIVE_MAX_BYTES + 1), password)).rejects.toThrow('过大');
        await expect(decryptDriveConfig(null as unknown as string, password)).rejects.toThrow('无效');
        await expect(encryptDriveConfig({x: 'x'.repeat(GOOGLE_DRIVE_MAX_BYTES)}, password)).rejects.toThrow('过大');
    });
    it('浏览器缺少 Web Crypto 时拒绝同步', async () => {
        vi.stubGlobal('crypto', undefined);
        await expect(encryptDriveConfig({a: 1}, password)).rejects.toThrow('安全加密');
        vi.stubGlobal('crypto', {});
        await expect(encryptDriveConfig({a: 1}, password)).rejects.toThrow('安全加密');
    });
    it('拒绝认证后仍不是有效 JSON 的负载', async () => {
        const content = await encryptDriveConfig(undefined, password);
        await expect(decryptDriveConfig(content, password)).rejects.toThrow('有效 JSON');
    });
    it('20 MiB 配置边界及预览独立预算，超过配置上限的暂存不能冒充云端配置', async () => {
        const value = {x: 'x'.repeat(GOOGLE_DRIVE_MAX_CONFIG_BYTES - 8)};
        const content = await encryptDriveConfig(value, password);
        expect(content.length).toBeLessThan(GOOGLE_DRIVE_MAX_BYTES);
        expect(await decryptDriveConfig(content, password)).toEqual(value);
        const derivedKey = await deriveDriveEncryptionKey(password);
        const transaction = await encryptDrivePreviewWithKey({local: value, metadata: 'fixture'}, derivedKey);
        expect((await openDrivePreview(transaction, password)).value).toEqual({local: value, metadata: 'fixture'});
        await expect(decryptDriveConfig(transaction, password)).rejects.toThrow('过大');
        await expect(encryptDriveConfig({x: value.x + 'x'}, password)).rejects.toThrow('过大');
        await expect(encryptDrivePreviewWithKey({x: 'x'.repeat(GOOGLE_DRIVE_MAX_PREVIEW_BYTES)}, derivedKey)).rejects.toThrow('过大');
    }, 30_000);

    it('遇到更高版本（v4+）信封时明确提示升级 FluentRead 扩展', async () => {
        const futureEnvelope = JSON.stringify({
            format: DRIVE_ENCRYPTION_FORMAT,
            version: 4,
            keyMode: 'custom',
            kdf: 'Argon2id',
            iterations: 1,
            cipher: 'AES-256-GCM',
            salt: 'AAAA',
            iv: 'AAAA',
            ciphertext: 'AAAA',
        });
        expect(() => inspectDriveEncryptedEnvelope(futureEnvelope)).toThrow(
            '云端备份由更新版本的 FluentRead 创建，请先升级扩展后再同步。',
        );
        await expect(decryptDriveConfig(futureEnvelope, password)).rejects.toMatchObject({
            code: 'unsupported',
            message: '云端备份由更新版本的 FluentRead 创建，请先升级扩展后再同步。',
        });
    });

    it('会话密钥缓存命中、过期失效、16 条 LRU 淘汰、clearDriveKeyCache 与规范 Base64 校验', async () => {
        const {clearDriveKeyCache} = await import('@/src/platform/google-drive/encryption');
        clearDriveKeyCache();
        let nowMs = 1_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
        const fakeKey = {} as CryptoKey;
        const deriveSpy = vi.spyOn(crypto.subtle, 'deriveKey').mockResolvedValue(fakeKey);
        const importSpy = vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey);
        try {
            const salt0 = new Uint8Array(16).fill(0);
            const first = await deriveDriveEncryptionKey(password, {salt: salt0});
            const second = await deriveDriveEncryptionKey(password, {salt: salt0});
            expect(first.key).toBe(second.key);
            expect(deriveSpy).toHaveBeenCalledTimes(1);

            // 过期后重新派生
            nowMs += 11 * 60_000;
            await deriveDriveEncryptionKey(password, {salt: salt0});
            expect(deriveSpy).toHaveBeenCalledTimes(2);

            // 填满 16 条触发 LRU 淘汰最旧条目
            for (let i = 1; i <= 16; i += 1) {
                await deriveDriveEncryptionKey(password, {salt: new Uint8Array(16).fill(i)});
            }
            expect(deriveSpy).toHaveBeenCalledTimes(18);
            // salt0 已被淘汰，重新调用会再次派生
            await deriveDriveEncryptionKey(password, {salt: salt0});
            expect(deriveSpy).toHaveBeenCalledTimes(19);

            // clearDriveKeyCache 后立即失效
            clearDriveKeyCache();
            await deriveDriveEncryptionKey(password, {salt: salt0});
            expect(deriveSpy).toHaveBeenCalledTimes(20);
        } finally {
            deriveSpy.mockRestore();
            importSpy.mockRestore();
            vi.restoreAllMocks();
        }
        // 非规范 1-pad 与非法 salt
        const badPad1 = JSON.stringify({
            format: DRIVE_ENCRYPTION_FORMAT,
            version: 1,
            kdf: 'PBKDF2-SHA256',
            iterations: DRIVE_ENCRYPTION_ITERATIONS,
            cipher: 'AES-256-GCM',
            salt: 'YWJ=',
            iv: 'AAAAAAAAAAAAAAAA',
            ciphertext: 'AAAAAAAAAAAAAAAAAAAAAA==',
        });
        await expect(decryptDriveConfig(badPad1, password)).rejects.toThrow('编码无效');
        await expect(deriveDriveEncryptionKey(password, {salt: new Uint8Array(8)})).rejects.toThrow('盐长度');
        await expect(deriveDriveEncryptionKey(password, {salt: 'not-bytes' as unknown as Uint8Array<ArrayBuffer>})).rejects.toThrow('盐长度');
        await expect(deriveDriveEncryptionKey(password, {keyMode: 'invalid' as unknown as 'app'})).rejects.toThrow('加密口令模式');
        vi.stubGlobal('crypto', undefined);
        expect(() => clearDriveKeyCache()).not.toThrow();
    });
});
