import 'fake-indexeddb/auto';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    buildSlotAad,
    buildSlotKdfInfo,
    buildWrapAad,
    compressGzipBytes,
    createVaultKeyStore,
    createVaultMetaPayload,
    decodeBase64,
    decompressGzipBytesBounded,
    decryptSlotPayload,
    defaultEncodingForSlot,
    encodeBase64,
    encryptSlotPayload,
    evaluateCloudPassphraseStrength,
    FLUENTREAD_CLOUD_DEFAULT_ENABLED,
    FLUENTREAD_CLOUD_DEV_API_URL,
    FLUENTREAD_CLOUD_FALLBACK_PROD_API_URL,
    FLUENTREAD_CLOUD_RETIRED_API_URLS,
    FLUENTREAD_CLOUD_KEY_DB_NAME,
    FLUENTREAD_CLOUD_PBKDF2_ITERATIONS,
    FLUENTREAD_CLOUD_SESSION_VMK_KEY,
    FLUENTREAD_CLOUD_SESSION_WRAP_DB_NAME,
    FLUENTREAD_CLOUD_SYNC_ENABLED,
    FluentReadCloudError,
    importVmkCryptoKey,
    isCloudConflictResolutionStrategy,
    isCloudKeyRetentionMode,
    isCloudStepUpPurpose,
    isFluentReadCloudSlot,
    isValidCloudIdentifier,
    mapWireQuotaToStatus,
    normalizeCloudPassphrase,
    parseEncryptedSlotEnvelope,
    parseVaultMetaPayload,
    resolveCloudDefaultApiUrl,
    resolveCloudProdApiUrl,
    resolveFluentReadCloudEnabled,
    rewrapVaultMasterKey,
    sha256Hex,
    unwrapVaultMasterKey,
    type VaultKeySessionStorage,
} from '@/src/platform/fluentread-cloud';

function createMemorySessionStorage(options?: {
    throwOnGet?: boolean;
    throwOnSet?: boolean;
    throwOnRemove?: boolean;
    throwOnSetAccessLevel?: boolean;
    omitSetAccessLevel?: boolean;
}): VaultKeySessionStorage & {
    data: Map<string, unknown>;
    accessLevels: string[];
} {
    const data = new Map<string, unknown>();
    const accessLevels: string[] = [];
    const storage: VaultKeySessionStorage & {data: Map<string, unknown>; accessLevels: string[]} = {
        data,
        accessLevels,
        async get(key: string) {
            if (options?.throwOnGet) throw new Error('session get blocked');
            return data.has(key) ? {[key]: data.get(key)} : {};
        },
        async set(items: Record<string, unknown>) {
            if (options?.throwOnSet) throw new Error('session set blocked');
            for (const [k, v] of Object.entries(items)) data.set(k, v);
        },
        async remove(key: string) {
            if (options?.throwOnRemove) throw new Error('session remove blocked');
            data.delete(key);
        },
    };
    if (!options?.omitSetAccessLevel) {
        storage.setAccessLevel = async ({accessLevel}) => {
            if (options?.throwOnSetAccessLevel) throw new Error('setAccessLevel blocked');
            accessLevels.push(accessLevel);
        };
    }
    return storage;
}

function deleteIdb(name: string): Promise<void> {
    return new Promise<void>(resolve => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
    });
}

afterEach(async () => {
    await deleteIdb(FLUENTREAD_CLOUD_KEY_DB_NAME);
    await deleteIdb(FLUENTREAD_CLOUD_SESSION_WRAP_DB_NAME);
});

describe('fluentread-cloud types & crypto primitives', () => {
    it('validates type guards, quota mapping, and error metadata', () => {
        expect(isFluentReadCloudSlot('settings')).toBe(true);
        expect(isFluentReadCloudSlot('vocabulary')).toBe(true);
        expect(isFluentReadCloudSlot('other')).toBe(false);
        expect(isFluentReadCloudSlot(123)).toBe(false);

        expect(isCloudKeyRetentionMode('device')).toBe(true);
        expect(isCloudKeyRetentionMode('session')).toBe(true);
        expect(isCloudKeyRetentionMode('none')).toBe(true);
        expect(isCloudKeyRetentionMode('disk')).toBe(false);

        expect(isCloudConflictResolutionStrategy('merge')).toBe(true);
        expect(isCloudConflictResolutionStrategy('use-cloud')).toBe(true);
        expect(isCloudConflictResolutionStrategy('use-local')).toBe(true);
        expect(isCloudConflictResolutionStrategy('drop')).toBe(false);

        expect(isCloudStepUpPurpose('vault_reset')).toBe(true);
        expect(isCloudStepUpPurpose('account_delete')).toBe(true);
        expect(isCloudStepUpPurpose('login')).toBe(false);

        expect(FLUENTREAD_CLOUD_DEFAULT_ENABLED).toBe(false);
        expect(FLUENTREAD_CLOUD_SYNC_ENABLED).toBe(false);
        expect(resolveFluentReadCloudEnabled()).toBe(false);
        expect(resolveFluentReadCloudEnabled({VITE_FLUENTREAD_CLOUD_ENABLED: 'true'})).toBe(true);
        expect(resolveFluentReadCloudEnabled({VITE_FLUENTREAD_CLOUD_ENABLED: ' 1 '})).toBe(true);
        expect(resolveFluentReadCloudEnabled({VITE_FLUENTREAD_CLOUD_ENABLED: 'false'})).toBe(false);
        expect(resolveFluentReadCloudEnabled({VITE_FLUENTREAD_CLOUD_ENABLED: '0'})).toBe(false);
        expect(resolveFluentReadCloudEnabled({VITE_FLUENTREAD_CLOUD_ENABLED: 'yes'})).toBe(false);

        expect(FLUENTREAD_CLOUD_FALLBACK_PROD_API_URL).toBe('https://cloud.thinkstu.com');
        expect(FLUENTREAD_CLOUD_RETIRED_API_URLS).toEqual(['https://cloud.fluentread.app']);
        expect(resolveCloudProdApiUrl()).toBe(FLUENTREAD_CLOUD_FALLBACK_PROD_API_URL);
        expect(resolveCloudProdApiUrl({VITE_FLUENTREAD_CLOUD_API_URL: '   '})).toBe(FLUENTREAD_CLOUD_FALLBACK_PROD_API_URL);
        expect(resolveCloudProdApiUrl({VITE_FLUENTREAD_CLOUD_API_URL: ' https://sync.example.com '})).toBe('https://sync.example.com');
        expect(resolveCloudDefaultApiUrl({DEV: true})).toBe(FLUENTREAD_CLOUD_DEV_API_URL);
        expect(resolveCloudDefaultApiUrl({DEV: false})).toBe(FLUENTREAD_CLOUD_FALLBACK_PROD_API_URL);
        expect(resolveCloudDefaultApiUrl({DEV: false, VITE_FLUENTREAD_CLOUD_API_URL: 'https://custom.example.com'})).toBe('https://custom.example.com');

        expect(mapWireQuotaToStatus({
            active_bytes: 100,
            snapshot_bytes: 200,
            total_bytes: 300,
            max_storage_bytes: 10_000,
            max_payload_bytes: 2_000,
            slot_count: 2,
            max_slots: 4,
            snapshot_count: 3,
            max_snapshots_per_slot: 5,
        })).toEqual({
            activeBytes: 100,
            snapshotBytes: 200,
            totalBytes: 300,
            maxStorageBytes: 10_000,
            maxPayloadBytes: 2_000,
            slotCount: 2,
            maxSlots: 4,
            snapshotCount: 3,
            maxSnapshotsPerSlot: 5,
        });

        const err = new FluentReadCloudError('QUOTA_EXCEEDED', 'full', {status: 507, details: {used: 10}});
        expect(err.name).toBe('FluentReadCloudError');
        expect(err.code).toBe('QUOTA_EXCEEDED');
        expect(err.status).toBe(507);
        expect(err.details).toEqual({used: 10});
    });

    it('normalizes passphrases with UTF-8 NFC, evaluates strength with 12-char min, and rejects weak patterns', async () => {
        const decomposed = `caf\u0065\u0301-passphrase-123`;
        const composed = `caf\u00e9-passphrase-123`;
        expect(normalizeCloudPassphrase(decomposed)).toBe(composed);
        expect(normalizeCloudPassphrase(decomposed, {rejectWeakPattern: true})).toBe(composed);

        expect(() => normalizeCloudPassphrase(null)).toThrowError(FluentReadCloudError);
        expect(() => normalizeCloudPassphrase('short-key')).toThrowError(FluentReadCloudError);
        expect(() => normalizeCloudPassphrase('   short   ')).toThrowError(FluentReadCloudError);
        expect(() => normalizeCloudPassphrase('a'.repeat(1025))).toThrowError(FluentReadCloudError);

        // Dedicated 12-char strength meter & weak-pattern detection
        expect(evaluateCloudPassphraseStrength(null as never)).toEqual({level: 'too-short', score: 0, minLength: 12, isWeakPattern: false});
        expect(evaluateCloudPassphraseStrength('short123')).toEqual({level: 'too-short', score: 0, minLength: 12, isWeakPattern: false});
        expect(evaluateCloudPassphraseStrength('aaaaaaaaaaaa')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('123456789012')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('abababababab')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('abcdabcdabcd')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('abcdefghijkl')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('lkjihgfedcba')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('qwertyuiopas')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('password1234')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('BCDEFGHIJKLM')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('qazxswedcvfr')).toEqual({level: 'weak', score: 1, minLength: 12, isWeakPattern: false});
        expect(evaluateCloudPassphraseStrength('alpha-bravos')).toEqual({level: 'fair', score: 2, minLength: 12, isWeakPattern: false});
        expect(evaluateCloudPassphraseStrength('ALPHA-BRAVO-1')).toEqual({level: 'fair', score: 3, minLength: 12, isWeakPattern: false});
        expect(evaluateCloudPassphraseStrength('Alpha-bravo1')).toEqual({level: 'strong', score: 4, minLength: 12, isWeakPattern: false});
        expect(evaluateCloudPassphraseStrength('correct-horse-battery')).toEqual({level: 'strong', score: 4, minLength: 12, isWeakPattern: false});

        expect(() => normalizeCloudPassphrase('123456789012', {rejectWeakPattern: true})).toThrowError(FluentReadCloudError);
        await expect(createVaultMetaPayload({userId: 'u1', passphrase: 'password1234'})).rejects.toMatchObject({code: 'INVALID_PASSPHRASE'});
        // Sequential char step test outside alphabet/keyboard table (e.g. symbols)
        expect(evaluateCloudPassphraseStrength('!"#$%&\'()*+,-')).toMatchObject({level: 'weak', isWeakPattern: true});
        expect(evaluateCloudPassphraseStrength('-,+*)(\'&%$#"!')).toMatchObject({level: 'weak', isWeakPattern: true});
    });

    it('handles base64 encode/decode strictly including large buffers and corruption checks', () => {
        const large = new Uint8Array(40_000);
        for (let i = 0; i < large.length; i += 1) large[i] = i & 0xff;
        const encoded = encodeBase64(large);
        expect(decodeBase64(encoded, 40_000)).toEqual(large);

        expect(() => decodeBase64(123)).toThrowError(FluentReadCloudError);
        expect(() => decodeBase64('')).toThrowError(FluentReadCloudError);
        expect(() => decodeBase64('***not-base64***')).toThrowError(FluentReadCloudError);
        expect(() => decodeBase64('A')).toThrowError(FluentReadCloudError); // invalid atob length
        expect(() => decodeBase64('AB==')).toThrowError(FluentReadCloudError); // non-canonical trailing bits
        expect(() => decodeBase64(encodeBase64(new Uint8Array([1, 2, 3])), 4)).toThrowError(FluentReadCloudError);
    });

    it('computes deterministic SHA-256 hex for strings and bytes and rejects unavailable WebCrypto', async () => {
        const h1 = await sha256Hex('fluentread');
        const h2 = await sha256Hex(new TextEncoder().encode('fluentread'));
        expect(h1).toBe(h2);
        expect(h1).toMatch(/^[0-9a-f]{64}$/u);

        await expect(sha256Hex('x', {crypto: {} as Crypto})).rejects.toMatchObject({code: 'UNAVAILABLE'});
        await expect(importVmkCryptoKey(new Uint8Array(16))).rejects.toMatchObject({code: 'CORRUPTED_ENVELOPE'});
    });

    it('builds canonical wrap/slot AADs and slot encodings', () => {
        const wrapAad = new TextDecoder().decode(buildWrapAad({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 2,
            keyWrapVersion: 3,
        }));
        expect(wrapAad).toBe(`fr-vault-wrap|v1|u1|v1|2|3|PBKDF2-HMAC-SHA256|${FLUENTREAD_CLOUD_PBKDF2_ITERATIONS}`);

        const slotAad = new TextDecoder().decode(buildSlotAad({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 2,
            slot: 'vocabulary',
            schemaVersion: 1,
            revision: 4,
            encoding: 'gzip+json',
        }));
        expect(slotAad).toBe('fr-slot-env|v1|u1|v1|2|vocabulary|1|4|gzip+json');
        expect(buildSlotKdfInfo('settings')).toBe('fluentread:e2ee:v1:slot:settings');
        expect(defaultEncodingForSlot('settings')).toBe('gzip+json');
        expect(defaultEncodingForSlot('vocabulary')).toBe('gzip+json');

        // Delimiter injection & identifier validation
        expect(isValidCloudIdentifier('user_1.test-ok')).toBe(true);
        expect(isValidCloudIdentifier('u1|injected')).toBe(false);
        expect(isValidCloudIdentifier('')).toBe(false);
        expect(isValidCloudIdentifier('a'.repeat(129))).toBe(false);
        expect(() => buildWrapAad({userId: 'u1|v2', vaultId: 'v1', vaultVersion: 1, keyWrapVersion: 1})).toThrowError(FluentReadCloudError);
        expect(() => buildSlotAad({
            userId: 'u1',
            vaultId: 'v1|evil',
            vaultVersion: 1,
            slot: 'settings',
            schemaVersion: 1,
            revision: 1,
            encoding: 'json',
        })).toThrowError(FluentReadCloudError);
    });

    it('creates vault meta, unwraps with NFC-equivalent passphrase, re-wraps O(1), and keeps slots decryptable', async () => {
        const userId = 'user-42';
        const passphraseDecomposed = 'my-secret-caf\u0065\u0301-key';
        const passphraseComposed = 'my-secret-caf\u00e9-key';

        const created = await createVaultMetaPayload({
            userId,
            passphrase: passphraseDecomposed,
        });
        expect(created.meta.vault_version).toBe(1);
        expect(created.meta.key_wrap_version).toBe(1);
        expect(created.vmkKey.extractable).toBe(false);

        // Encrypt a settings slot with original VMK
        const encryptedSlot = await encryptSlotPayload({
            userId,
            vaultId: created.meta.vault_id,
            vaultVersion: created.meta.vault_version,
            slot: 'settings',
            revision: 1,
            payload: {theme: 'dark', to: 'zh-Hans'},
            vmkKey: created.vmkKey,
        });
        expect(encryptedSlot.envelope.encoding).toBe('gzip+json');

        // Unwrap using NFC-composed equivalent passphrase
        const unwrapped = await unwrapVaultMasterKey({
            userId,
            meta: created.meta,
            passphrase: passphraseComposed,
        });
        expect(unwrapped.rawVmk).toEqual(created.rawVmk);

        // Wrong passphrase fails GCM auth
        await expect(unwrapVaultMasterKey({
            userId,
            meta: created.meta,
            passphrase: 'completely-wrong-passphrase',
        })).rejects.toMatchObject({code: 'WRONG_PASSPHRASE'});

        // Wrong userId fails AAD binding
        await expect(unwrapVaultMasterKey({
            userId: 'other-user',
            meta: created.meta,
            passphrase: passphraseComposed,
        })).rejects.toMatchObject({code: 'WRONG_PASSPHRASE'});

        // Invalid custom rawVmk length rejected
        await expect(createVaultMetaPayload({
            userId,
            passphrase: passphraseComposed,
            rawVmk: new Uint8Array(8),
        })).rejects.toMatchObject({code: 'CORRUPTED_ENVELOPE'});

        // Re-wrap VMK with a new passphrase (O(1) key rotation)
        const rotated = await rewrapVaultMasterKey({
            userId,
            currentMeta: created.meta,
            currentPassphrase: passphraseComposed,
            newPassphrase: 'brand-new-strong-passphrase-2026',
        });
        expect(rotated.meta.key_wrap_version).toBe(2);
        expect(rotated.meta.vault_id).toBe(created.meta.vault_id);
        expect(rotated.meta.vault_version).toBe(created.meta.vault_version);
        expect(rotated.meta.kdf.salt_b64).not.toBe(created.meta.kdf.salt_b64);

        // Existing slot still decrypts with rotated VMK!
        const decrypted = await decryptSlotPayload<{theme: string; to: string}>({
            userId,
            vaultId: rotated.meta.vault_id,
            vaultVersion: rotated.meta.vault_version,
            slot: 'settings',
            expectedRevision: 1,
            envelope: encryptedSlot.envelope,
            vmkKey: rotated.vmkKey,
        });
        expect(decrypted.payload).toEqual({theme: 'dark', to: 'zh-Hans'});
        expect(decrypted.plaintextSha256).toBe(encryptedSlot.plaintextSha256);
    });

    it('rejects malformed or downgraded vault_meta payloads strictly', async () => {
        const created = await createVaultMetaPayload({
            userId: 'u1',
            passphrase: 'strong-passphrase-1234',
        });
        expect(parseVaultMetaPayload(created.meta).vault_id).toBe(created.meta.vault_id);
        expect(() => parseVaultMetaPayload(null)).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload([])).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({...created.meta, format: 'wrong'})).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({...created.meta, version: 2})).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({...created.meta, vault_id: ''})).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({...created.meta, vault_version: 0})).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({...created.meta, key_wrap_version: 0})).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({...created.meta, kdf: {...created.meta.kdf, iterations: 1000}})).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({...created.meta, kdf: {...created.meta.kdf, alg: 'PBKDF2-SHA1'}})).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({...created.meta, wrapped_vmk: {...created.meta.wrapped_vmk, cipher: 'AES-128-GCM'}})).toThrowError(FluentReadCloudError);
        expect(() => parseVaultMetaPayload({
            ...created.meta,
            wrapped_vmk: {...created.meta.wrapped_vmk, ciphertext_b64: encodeBase64(new Uint8Array(16))},
        })).toThrowError(FluentReadCloudError);
    });

    it('encrypts & decrypts vocabulary slot with gzip+json and enforces zip-bomb/size/envelope guards', async () => {
        const rawVmk = crypto.getRandomValues(new Uint8Array(32));
        const vmkKey = await importVmkCryptoKey(rawVmk);
        const payload = {entries: Array.from({length: 50}, (_, i) => ({id: `w-${i}`, term: 'ephemeral '.repeat(8)}))};

        // Native CompressionStream / DecompressionStream path
        const enc = await encryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'vocabulary',
            revision: 3,
            payload,
            vmkKey,
        });
        expect(enc.envelope.encoding).toBe('gzip+json');

        const dec = await decryptSlotPayload<typeof payload>({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'vocabulary',
            expectedRevision: 3,
            envelope: enc.envelope,
            vmkKey,
        });
        expect(dec.payload).toEqual(payload);

        // Native DecompressionStream zip-bomb maxBytes guard
        await expect(decryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'vocabulary',
            envelope: enc.envelope,
            vmkKey,
            maxPlaintextBytes: 64,
        })).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});

        // pako fallback path (when CompressionStream/DecompressionStream are undefined)
        const pakoRuntime = {CompressionStream: undefined, DecompressionStream: undefined};
        const encPako = await encryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'vocabulary',
            revision: 4,
            payload,
            vmkKey,
            runtime: pakoRuntime,
        });
        const decPako = await decryptSlotPayload<typeof payload>({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'vocabulary',
            envelope: encPako.envelope,
            vmkKey,
            runtime: pakoRuntime,
        });
        expect(decPako.payload).toEqual(payload);

        // pako zip-bomb maxBytes guard
        await expect(decryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'vocabulary',
            envelope: encPako.envelope,
            vmkKey,
            maxPlaintextBytes: 64,
            runtime: pakoRuntime,
        })).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});

        // Direct gzip corruption tests for both native and pako paths
        const badGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0xff, 0x00, 0x01]);
        await expect(decompressGzipBytesBounded(badGzip, 1024)).rejects.toMatchObject({code: 'CORRUPTED_ENVELOPE'});
        await expect(decompressGzipBytesBounded(badGzip, 1024, pakoRuntime)).rejects.toMatchObject({code: 'CORRUPTED_ENVELOPE'});

        const compressedNative = await compressGzipBytes(new TextEncoder().encode('hello world'));
        const decompressedPako = await decompressGzipBytesBounded(compressedNative, 1024, pakoRuntime);
        expect(new TextDecoder().decode(decompressedPako)).toBe('hello world');

        // Encrypt maxPayloadBytes check
        await expect(encryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            revision: 1,
            payload: {big: 'x'.repeat(200)},
            vmkKey,
            maxPayloadBytes: 100,
        })).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});

        // Decrypt uncompressed maxPlaintextBytes check
        const encSettings = await encryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            revision: 1,
            payload: {big: 'x'.repeat(200)},
            vmkKey,
        });
        await expect(decryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            envelope: encSettings.envelope,
            vmkKey,
            maxPlaintextBytes: 32,
        })).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});

        // Wrong VMK fails GCM authentication
        const otherVmk = await importVmkCryptoKey(crypto.getRandomValues(new Uint8Array(32)));
        await expect(decryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            envelope: encSettings.envelope,
            vmkKey: otherVmk,
        })).rejects.toMatchObject({code: 'WRONG_PASSPHRASE'});

        // Invalid JSON inside valid legacy uncompressed ('json') GCM ciphertext -> CORRUPTED_ENVELOPE,
        // and verify valid legacy uncompressed ('json') settings envelopes remain backward-compatible + size-guarded!
        const hkdfSalt = crypto.getRandomValues(new Uint8Array(32));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const subkey = await crypto.subtle.deriveKey(
            {name: 'HKDF', hash: 'SHA-256', salt: hkdfSalt, info: new TextEncoder().encode(buildSlotKdfInfo('settings'))},
            vmkKey,
            {name: 'AES-GCM', length: 256},
            false,
            ['encrypt'],
        );
        const aad = buildSlotAad({userId: 'u1', vaultId: 'v1', vaultVersion: 1, slot: 'settings', schemaVersion: 1, revision: 1, encoding: 'json'});
        const legacyValidCipher = await crypto.subtle.encrypt(
            {name: 'AES-GCM', iv, additionalData: aad, tagLength: 128},
            subkey,
            new TextEncoder().encode(JSON.stringify({legacy: 'ok', pad: 'y'.repeat(64)})),
        );
        const legacyEnvelope = {
            ...encSettings.envelope,
            encoding: 'json' as const,
            hkdf_salt_b64: encodeBase64(hkdfSalt),
            iv_b64: encodeBase64(iv),
            ciphertext_b64: encodeBase64(new Uint8Array(legacyValidCipher)),
        };
        const decLegacy = await decryptSlotPayload<{legacy: string; pad: string}>({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            envelope: legacyEnvelope,
            vmkKey,
        });
        expect(decLegacy.payload.legacy).toBe('ok');
        await expect(decryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            envelope: legacyEnvelope,
            vmkKey,
            maxPlaintextBytes: 16,
        })).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});

        const badJsonCipher = await crypto.subtle.encrypt(
            {name: 'AES-GCM', iv, additionalData: aad, tagLength: 128},
            subkey,
            new TextEncoder().encode('{not-valid-json'),
        );
        await expect(decryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            envelope: {
                ...encSettings.envelope,
                encoding: 'json',
                hkdf_salt_b64: encodeBase64(hkdfSalt),
                iv_b64: encodeBase64(iv),
                ciphertext_b64: encodeBase64(new Uint8Array(badJsonCipher)),
            },
            vmkKey,
        })).rejects.toMatchObject({code: 'CORRUPTED_ENVELOPE'});
    });

    it('strictly validates encrypted slot envelopes against downgrade and tampering', async () => {
        const vmkKey = await importVmkCryptoKey(crypto.getRandomValues(new Uint8Array(32)));
        const {envelope} = await encryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 2,
            slot: 'settings',
            revision: 5,
            payload: {a: 1},
            vmkKey,
        });
        expect(parseEncryptedSlotEnvelope(envelope).revision).toBe(5);
        expect(() => parseEncryptedSlotEnvelope(null)).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope({...envelope, format: 'bad'})).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope({...envelope, encoding: 'brotli' as never})).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope({...envelope, kdf_info: 'fluentread:e2ee:v1:slot:vocabulary'})).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope(envelope, {vaultId: 'other'})).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope(envelope, {vaultVersion: 1})).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope(envelope, {slot: 'vocabulary'})).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope(envelope, {revision: 6})).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope({...envelope, vault_id: 'bad|id'})).toThrowError(FluentReadCloudError);
        expect(() => parseEncryptedSlotEnvelope({...envelope, ciphertext_b64: encodeBase64(new Uint8Array(4))})).toThrowError(FluentReadCloudError);
    });
});

describe('vaultKeyStore retention modes (device / session / none)', () => {
    const binding = {userId: 'u1', vaultId: 'v1', vaultVersion: 1, keyWrapVersion: 1};

    it('persists non-extractable CryptoKey in IndexedDB for device mode and supports lock/clear', async () => {
        const rawVmk = crypto.getRandomValues(new Uint8Array(32));
        const vmkKey = await importVmkCryptoKey(rawVmk);
        const session = createMemorySessionStorage();
        const storeA = createVaultKeyStore({sessionStorage: session, now: () => 1000});

        expect(await storeA.getStatus(binding)).toEqual({unlocked: false, mode: 'none', binding: null});

        await storeA.store({mode: 'device', binding, vmkKey, rawVmk});
        expect(session.data.size).toBe(0);
        expect(await storeA.getStatus(binding)).toEqual({unlocked: true, mode: 'device', binding});

        // Fresh store instance (simulates MV3 service worker wake) loads CryptoKey from IndexedDB
        const storeB = createVaultKeyStore({sessionStorage: session});
        const loaded = await storeB.load(binding);
        expect(loaded?.mode).toBe('device');
        expect(loaded?.vmkKey.extractable).toBe(false);

        // Mismatched bindings return null
        expect(await storeB.load({...binding, userId: 'u2'})).toBeNull();
        expect(await storeB.load({...binding, vaultId: 'v2'})).toBeNull();
        expect(await storeB.load({...binding, vaultVersion: 2})).toBeNull();
        expect(await storeB.load()).not.toBeNull();

        await storeB.clear();
        expect(await storeB.load(binding)).toBeNull();
    });

    it('stores split-key wrapped VMK in session mode with TRUSTED_CONTEXTS and never writes raw vmkB64', async () => {
        const rawVmk = crypto.getRandomValues(new Uint8Array(32));
        const vmkKey = await importVmkCryptoKey(rawVmk);
        const session = createMemorySessionStorage();
        const storeA = createVaultKeyStore({sessionStorage: session, now: () => 2000});

        await storeA.store({mode: 'session', binding, vmkKey, rawVmk});
        expect(session.accessLevels).toEqual(['TRUSTED_CONTEXTS']);
        expect(session.data.has(FLUENTREAD_CLOUD_SESSION_VMK_KEY)).toBe(true);
        const storedSessionRecord = session.data.get(FLUENTREAD_CLOUD_SESSION_VMK_KEY) as Record<string, unknown>;
        expect(storedSessionRecord.version).toBe(2);
        expect(storedSessionRecord.vmkB64).toBeUndefined();
        expect(typeof storedSessionRecord.ivB64).toBe('string');
        expect(typeof storedSessionRecord.wrappedVmkB64).toBe('string');

        // Fresh instance re-unwraps non-extractable HKDF CryptoKey from IDB wrapKey + sessionStorage ciphertext
        const storeB = createVaultKeyStore({sessionStorage: session});
        const loaded = await storeB.load(binding);
        expect(loaded?.mode).toBe('session');
        expect(loaded?.vmkKey.extractable).toBe(false);

        // Encrypt & decrypt proves restored CryptoKey matches original VMK
        const enc = await encryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            revision: 1,
            payload: {ok: true},
            vmkKey: loaded!.vmkKey,
        });
        const dec = await decryptSlotPayload({
            userId: 'u1',
            vaultId: 'v1',
            vaultVersion: 1,
            slot: 'settings',
            envelope: enc.envelope,
            vmkKey,
        });
        expect(dec.payload).toEqual({ok: true});

        // Tampered ciphertext in storage.session fails GCM unwrap cleanly -> returns null
        const storeTampered = createVaultKeyStore({sessionStorage: session});
        session.data.set(FLUENTREAD_CLOUD_SESSION_VMK_KEY, {
            ...storedSessionRecord,
            wrappedVmkB64: encodeBase64(new Uint8Array(48)),
        });
        expect(await storeTampered.load(binding)).toBeNull();

        // Corrupt base64 in storage.session -> returns null
        session.data.set(FLUENTREAD_CLOUD_SESSION_VMK_KEY, {
            ...storedSessionRecord,
            ivB64: '***bad***',
        });
        expect(await storeTampered.load(binding)).toBeNull();

        // Unavailable WebCrypto when reading session -> returns null
        session.data.set(FLUENTREAD_CLOUD_SESSION_VMK_KEY, storedSessionRecord);
        const storeNoCrypto = createVaultKeyStore({sessionStorage: session, cryptoRuntime: {crypto: {} as Crypto}});
        expect(await storeNoCrypto.load(binding)).toBeNull();

        // Deleting wrap DB renders session ciphertext useless -> returns null
        await deleteIdb(FLUENTREAD_CLOUD_SESSION_WRAP_DB_NAME);
        const storeNoWrap = createVaultKeyStore({sessionStorage: session});
        expect(await storeNoWrap.load(binding)).toBeNull();

        // Switching to none wipes session & device & memory
        await storeB.store({mode: 'none', binding, vmkKey});
        expect(session.data.size).toBe(0);
        expect(await storeB.load(binding)).toBeNull();

        // Old/corrupt session record formats are rejected cleanly
        session.data.set(FLUENTREAD_CLOUD_SESSION_VMK_KEY, {version: 1, ...binding, vmkB64: encodeBase64(rawVmk), savedAt: 1});
        expect(await storeB.load(binding)).toBeNull();
        session.data.set(FLUENTREAD_CLOUD_SESSION_VMK_KEY, null);
        expect(await storeB.load(binding)).toBeNull();

        // Session storage without setAccessLevel still works cleanly
        const noAccessLevelSession = createMemorySessionStorage({omitSetAccessLevel: true});
        const storeNoAccess = createVaultKeyStore({sessionStorage: noAccessLevelSession});
        await storeNoAccess.store({mode: 'session', binding, vmkKey, rawVmk});
        expect(noAccessLevelSession.data.has(FLUENTREAD_CLOUD_SESSION_VMK_KEY)).toBe(true);

        // Throwing sessionStorage / setAccessLevel falls back cleanly to memory without writing raw bytes
        const brokenSession = createMemorySessionStorage({throwOnGet: true, throwOnSet: true, throwOnRemove: true, throwOnSetAccessLevel: true});
        const storeC = createVaultKeyStore({sessionStorage: brokenSession});
        await storeC.store({mode: 'session', binding, vmkKey, rawVmk});
        expect((await storeC.load(binding))?.mode).toBe('session');
        await storeC.lock();
        expect(await storeC.load(binding)).toBeNull();

        // Without indexedDB in session mode, stays in memory and never writes raw bytes to sessionStorage
        const memOnlySession = createMemorySessionStorage();
        const storeMemOnly = createVaultKeyStore({sessionStorage: memOnlySession, indexedDB: undefined});
        await storeMemOnly.store({mode: 'session', binding, vmkKey, rawVmk});
        expect(memOnlySession.data.size).toBe(0);
        expect((await storeMemOnly.load(binding))?.mode).toBe('session');
    });

    it('tolerates IndexedDB open/transaction failures gracefully', async () => {
        const rawVmk = crypto.getRandomValues(new Uint8Array(32));
        const vmkKey = await importVmkCryptoKey(rawVmk);
        const failingOpenIdb = {
            open() {
                const req: Record<string, unknown> = {error: null};
                queueMicrotask(() => (req.onerror as (() => void) | undefined)?.());
                return req;
            },
        } as unknown as IDBFactory;

        const store = createVaultKeyStore({indexedDB: failingOpenIdb});
        await store.store({mode: 'device', binding, vmkKey});
        expect((await store.load(binding))?.mode).toBe('device');

        // Session mode with failing IDB refuses to write raw bytes to sessionStorage
        const failWrapSession = createMemorySessionStorage();
        const storeFailWrap = createVaultKeyStore({indexedDB: failingOpenIdb, sessionStorage: failWrapSession});
        await storeFailWrap.store({mode: 'session', binding, vmkKey, rawVmk});
        expect(failWrapSession.data.size).toBe(0);

        // Fresh store with failing IDB returns null cleanly
        const store2 = createVaultKeyStore({indexedDB: failingOpenIdb});
        expect(await store2.load(binding)).toBeNull();

        // IDB transaction request error + onupgradeneeded when store already exists
        const failingTxIdb = {
            open() {
                const req: Record<string, unknown> = {};
                queueMicrotask(() => {
                    req.result = {
                        objectStoreNames: {contains: () => true},
                        createObjectStore() {},
                        transaction() {
                            return {
                                objectStore() {
                                    return {
                                        get() {
                                            const txReq: Record<string, unknown> = {error: null};
                                            queueMicrotask(() => (txReq.onerror as (() => void) | undefined)?.());
                                            return txReq;
                                        },
                                    };
                                },
                            };
                        },
                        close() {},
                    };
                    (req.onupgradeneeded as (() => void) | undefined)?.();
                    (req.onsuccess as (() => void) | undefined)?.();
                });
                return req;
            },
        } as unknown as IDBFactory;
        const store3 = createVaultKeyStore({indexedDB: failingTxIdb});
        expect(await store3.load(binding)).toBeNull();

        // IDB readwrite request error + transaction commit error / abort (with and without tx.error) reject cleanly (RSEC-10)
        const failingCommitIdb = (mode: 'req-error' | 'onerror' | 'onabort', txError: Error | null) => ({
            open() {
                const req: Record<string, unknown> = {};
                queueMicrotask(() => {
                    req.result = {
                        objectStoreNames: {contains: () => true},
                        createObjectStore() {},
                        transaction() {
                            const tx: Record<string, unknown> = {
                                error: txError,
                                objectStore() {
                                    const run = () => {
                                        const txReq: Record<string, unknown> = {result: undefined, error: txError};
                                        queueMicrotask(() => {
                                            if (mode === 'req-error') {
                                                (txReq.onerror as (() => void) | undefined)?.();
                                            } else {
                                                (txReq.onsuccess as (() => void) | undefined)?.();
                                                (tx[mode] as (() => void) | undefined)?.();
                                            }
                                        });
                                        return txReq;
                                    };
                                    return {put: run, delete: run};
                                },
                            };
                            return tx;
                        },
                        close() {},
                    };
                    (req.onsuccess as (() => void) | undefined)?.();
                });
                return req;
            },
        }) as unknown as IDBFactory;
        await createVaultKeyStore({indexedDB: failingCommitIdb('req-error', null)}).store({mode: 'device', binding, vmkKey});
        await createVaultKeyStore({indexedDB: failingCommitIdb('req-error', new Error('req err'))}).store({mode: 'device', binding, vmkKey});
        await createVaultKeyStore({indexedDB: failingCommitIdb('onerror', null)}).store({mode: 'device', binding, vmkKey});
        await createVaultKeyStore({indexedDB: failingCommitIdb('onerror', new Error('tx err'))}).store({mode: 'device', binding, vmkKey});
        await createVaultKeyStore({indexedDB: failingCommitIdb('onabort', null)}).store({mode: 'device', binding, vmkKey});
        await createVaultKeyStore({indexedDB: failingCommitIdb('onabort', new Error('tx abort'))}).store({mode: 'device', binding, vmkKey});

        // Batch 4: subarray copy in vaultCrypto.toOwnedBufferView + canonical base64 rejection
        const {sha256Hex, decodeBase64} = await import('@/src/platform/fluentread-cloud/vaultCrypto');
        const fullBuf = new Uint8Array([9, 1, 2, 3, 4, 9]);
        expect(await sha256Hex(fullBuf.subarray(1, 5))).toBe(await sha256Hex(new Uint8Array([1, 2, 3, 4])));
        expect(() => decodeBase64('YWJ=')).toThrow();
        expect(() => decodeBase64('YR==')).toThrow();
        expect(() => decodeBase64('a')).toThrow();
        expect(() => decodeBase64('YQ==', 2)).toThrow();

        // Batch 4: vaultKeyStore caches IDB connection and evicts cleanly on onclose / onversionchange / stale close
        const openCalls = {count: 0};
        let lastDb: {close: () => void; onclose?: (() => void) | null; onversionchange?: (() => void) | null} | null = null;
        const cachedIdb = {
            open() {
                openCalls.count += 1;
                const req: Record<string, unknown> = {onsuccess: null, onerror: null, onupgradeneeded: null};
                queueMicrotask(() => {
                    const db = {
                        close: vi.fn(),
                        onclose: null as (() => void) | null,
                        onversionchange: null as (() => void) | null,
                        objectStoreNames: {contains: () => true},
                        transaction() {
                            const tx: Record<string, unknown> = {
                                oncomplete: null, onerror: null, onabort: null,
                                objectStore: () => ({
                                    get: () => {
                                        const r: Record<string, unknown> = {result: undefined, onsuccess: null, onerror: null};
                                        queueMicrotask(() => (r.onsuccess as (() => void) | undefined)?.());
                                        return r;
                                    },
                                }),
                            };
                            return tx;
                        },
                    };
                    lastDb = db;
                    req.result = db;
                    (req.onsuccess as (() => void) | undefined)?.();
                });
                return req;
            },
        } as unknown as IDBFactory;
        const cachedStore = createVaultKeyStore({indexedDB: cachedIdb});
        await cachedStore.load();
        await cachedStore.load();
        expect(openCalls.count).toBe(1);
        const firstDb = lastDb!;
        firstDb.onversionchange?.();
        expect(firstDb.close).toHaveBeenCalledOnce();
        await cachedStore.load();
        expect(openCalls.count).toBe(2);
        // Firing stale onclose from firstDb must not evict the new connection
        firstDb.onclose?.();
        await cachedStore.load();
        expect(openCalls.count).toBe(2);
        lastDb!.onclose?.();
        await cachedStore.load();
        expect(openCalls.count).toBe(3);
    });
});
