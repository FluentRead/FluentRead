import {describe, expect, it, vi} from 'vitest';
import type {CloudSyncRemote} from '@/src/core/config/cloudSync';
import {
    compareSyncEnvelopes,
    computeKeyFingerprint,
    createEncryptedSyncEnvelope,
    decryptEnvelopeValue,
    encryptEnvelopeValue,
    ensureEnvelopeUnchanged,
    ENVELOPE_CRYPTO_ALG,
    ENVELOPE_CRYPTO_ITERATIONS,
    ENVELOPE_CRYPTO_KDF,
    ENVELOPE_CRYPTO_VERSION,
    EnvelopeCryptoError,
    inspectSyncEnvelope,
    openEncryptedSyncEnvelope,
    parseEncryptedValuePayload,
    parseSyncEnvelopeRecord,
    rotateEnvelopePassphrase,
    type SyncEnvelopeRecord,
} from '@/src/services/config/envelopeCrypto';
import {createRemoteConfigSync, type DriveSyncPorts} from '@/src/services/config/remoteConfigSync';
import {createWebDavBackup} from '@/src/services/config/webDavBackup';
import {createGitHubGistSync} from '@/src/services/config/githubGistSync';

const PASS_A = 'Alpha-Passphrase-2026!';
const PASS_B = 'Beta-Passphrase-2026!';

describe('envelopeCrypto', () => {
    it('encrypts only the value payload while keeping key, updatedAt, version and keyFingerprint plaintext', async () => {
        const plaintext = JSON.stringify({theme: 'dark', apiKey: 'secret-token'});
        const envelope = await createEncryptedSyncEnvelope({
            key: 'fluentread-settings',
            plaintext,
            passphrase: PASS_A,
            updatedAt: 1_700_000_000_000,
        });

        expect(envelope.key).toBe('fluentread-settings');
        expect(envelope.updatedAt).toBe(1_700_000_000_000);
        expect(envelope.version).toBe(ENVELOPE_CRYPTO_VERSION);
        expect(envelope.keyFingerprint).toMatch(/^[0-9a-f]{32}$/);
        expect(envelope.value).not.toContain('secret-token');

        const parsedPayload = parseEncryptedValuePayload(envelope.value);
        expect(parsedPayload).toMatchObject({
            encrypted: true,
            version: ENVELOPE_CRYPTO_VERSION,
            alg: ENVELOPE_CRYPTO_ALG,
            kdf: ENVELOPE_CRYPTO_KDF,
            iterations: ENVELOPE_CRYPTO_ITERATIONS,
        });

        // Deterministic fingerprint for same passphrase, distinct for different passphrase
        expect(await computeKeyFingerprint(PASS_A)).toBe(envelope.keyFingerprint);
        expect(await computeKeyFingerprint(PASS_B)).not.toBe(envelope.keyFingerprint);

        // Fresh random salt & IV on each encryption
        const secondValue = await encryptEnvelopeValue(plaintext, PASS_A, 1_699_000_000_000);
        expect(secondValue).not.toBe(envelope.value);

        const opened = await openEncryptedSyncEnvelope(envelope, PASS_A);
        expect(opened).toEqual({
            key: 'fluentread-settings',
            plaintext,
            updatedAt: 1_700_000_000_000,
            version: 1,
            keyFingerprint: envelope.keyFingerprint,
            encrypted: true,
        });

        const withContentTs = await createEncryptedSyncEnvelope({
            key: 'rules',
            plaintext: '[]',
            passphrase: PASS_A,
            updatedAt: 2000,
            version: 3,
            contentUpdatedAt: 1500,
        });
        expect(inspectSyncEnvelope(withContentTs)).toEqual({
            key: 'rules',
            updatedAt: 2000,
            version: 3,
            keyFingerprint: envelope.keyFingerprint,
            encrypted: true,
            contentUpdatedAt: 1500,
        });
        expect((await openEncryptedSyncEnvelope(withContentTs, PASS_A)).contentUpdatedAt).toBe(1500);
    });

    it('inspects and compares plaintext envelope metadata without decrypting and supports legacy plaintext values', async () => {
        const legacyRecord: SyncEnvelopeRecord = {
            key: 'settings',
            value: '{"legacy":true}',
            updatedAt: 1000,
            version: 1,
            keyFingerprint: '',
        };
        expect(inspectSyncEnvelope(legacyRecord)).toEqual({
            key: 'settings',
            updatedAt: 1000,
            version: 1,
            keyFingerprint: '',
            encrypted: false,
        });
        expect(await openEncryptedSyncEnvelope(legacyRecord, PASS_A)).toEqual({
            key: 'settings',
            plaintext: '{"legacy":true}',
            updatedAt: 1000,
            version: 1,
            keyFingerprint: '',
            encrypted: false,
        });

        expect(parseEncryptedValuePayload('not-json')).toBeNull();
        expect(parseEncryptedValuePayload('null')).toBeNull();
        expect(parseEncryptedValuePayload('123')).toBeNull();
        expect(parseEncryptedValuePayload('[1,2,3]')).toBeNull();
        expect(parseEncryptedValuePayload('{"encrypted":false}')).toBeNull();

        const serialized = JSON.stringify(legacyRecord);
        expect(parseSyncEnvelopeRecord(serialized)).toEqual(legacyRecord);
        expect(parseSyncEnvelopeRecord('not-json')).toBeNull();
        expect(parseSyncEnvelopeRecord('[]')).toBeNull();
        expect(parseSyncEnvelopeRecord(JSON.stringify({...legacyRecord, updatedAt: 'bad'}))).toBeNull();

        expect(compareSyncEnvelopes({updatedAt: 200, version: 1}, {updatedAt: 100, version: 5})).toBe('local-newer');
        expect(compareSyncEnvelopes({updatedAt: 100, version: 5}, {updatedAt: 200, version: 1})).toBe('remote-newer');
        expect(compareSyncEnvelopes({updatedAt: 200, version: 2}, {updatedAt: 200, version: 1})).toBe('local-newer');
        expect(compareSyncEnvelopes({updatedAt: 200, version: 1}, {updatedAt: 200, version: 2})).toBe('remote-newer');
        expect(compareSyncEnvelopes({updatedAt: 200, version: 2}, {updatedAt: 200, version: 2})).toBe('equal');
    });

    it('rejects invalid passphrases, unsupported formats, wrong keys, and unavailable Web Crypto', async () => {
        await expect(computeKeyFingerprint('   ')).rejects.toMatchObject({
            name: 'EnvelopeCryptoError',
            code: 'invalid-passphrase',
        });

        const encrypted = await encryptEnvelopeValue('hello', PASS_A);
        await expect(decryptEnvelopeValue(encrypted, PASS_B)).rejects.toMatchObject({
            code: 'decrypt-failed',
        });

        const unsupported = JSON.stringify({
            encrypted: true,
            version: 99,
            alg: ENVELOPE_CRYPTO_ALG,
            kdf: ENVELOPE_CRYPTO_KDF,
            iterations: ENVELOPE_CRYPTO_ITERATIONS,
            salt: 'AAAA',
            iv: 'AAAA',
            data: 'AAAA',
        });
        await expect(decryptEnvelopeValue(unsupported, PASS_A)).rejects.toMatchObject({
            code: 'unsupported-format',
        });

        const originalCrypto = globalThis.crypto;
        vi.stubGlobal('crypto', undefined);
        try {
            await expect(computeKeyFingerprint(PASS_A)).rejects.toMatchObject({
                code: 'unavailable',
            });
        } finally {
            vi.stubGlobal('crypto', originalCrypto);
        }
    });

    it('rotates passphrases with optimistic concurrency checks and blocks concurrent edits', async () => {
        const initial = await createEncryptedSyncEnvelope({
            key: 'settings',
            plaintext: '{"lang":"zh-Hans"}',
            passphrase: PASS_A,
            updatedAt: 5000,
            version: 1,
        });

        // Same passphrase rejected
        await expect(rotateEnvelopePassphrase({
            oldPassphrase: PASS_A,
            newPassphrase: PASS_A,
            expectedUpdatedAt: 5000,
            readCurrent: async () => initial,
            writeRotated: async () => undefined,
        })).rejects.toMatchObject({code: 'invalid-passphrase'});

        // Missing or stale expectedUpdatedAt rejected before decryption
        await expect(rotateEnvelopePassphrase({
            oldPassphrase: PASS_A,
            newPassphrase: PASS_B,
            expectedUpdatedAt: 5000,
            readCurrent: async () => null,
            writeRotated: async () => undefined,
        })).rejects.toMatchObject({code: 'conflict'});

        await expect(rotateEnvelopePassphrase({
            oldPassphrase: PASS_A,
            newPassphrase: PASS_B,
            expectedUpdatedAt: 4999,
            readCurrent: async () => initial,
            writeRotated: async () => undefined,
        })).rejects.toMatchObject({code: 'conflict'});

        // ensureEnvelopeUnchanged checks
        expect(() => ensureEnvelopeUnchanged(initial, initial)).not.toThrow();
        expect(() => ensureEnvelopeUnchanged(null, initial)).toThrow(EnvelopeCryptoError);
        expect(() => ensureEnvelopeUnchanged({...initial, updatedAt: 5001}, initial)).toThrow(EnvelopeCryptoError);
        expect(() => ensureEnvelopeUnchanged({...initial, value: 'changed'}, initial)).toThrow(EnvelopeCryptoError);

        // Concurrent edit mid-rotation is caught before writeRotated is ever invoked
        let readCount = 0;
        const writeSpy = vi.fn();
        await expect(rotateEnvelopePassphrase({
            oldPassphrase: PASS_A,
            newPassphrase: PASS_B,
            expectedUpdatedAt: 5000,
            readCurrent: async () => {
                readCount += 1;
                return readCount === 1 ? initial : {...initial, updatedAt: 5005};
            },
            writeRotated: writeSpy,
        })).rejects.toMatchObject({code: 'conflict'});
        expect(writeSpy).not.toHaveBeenCalled();

        // Successful first rotation (writeRotated returns void -> falls back to rotated; clock behind -> advances by +1)
        let stored: SyncEnvelopeRecord = initial;
        const rotatedOnce = await rotateEnvelopePassphrase({
            oldPassphrase: PASS_A,
            newPassphrase: PASS_B,
            expectedUpdatedAt: 5000,
            now: () => 4000,
            readCurrent: async () => stored,
            writeRotated: async (next) => {
                stored = next;
            },
        });
        expect(rotatedOnce.updatedAt).toBe(5001);
        expect(rotatedOnce.version).toBe(2);
        expect(rotatedOnce.keyFingerprint).not.toBe(initial.keyFingerprint);
        const openedOnce = await openEncryptedSyncEnvelope(rotatedOnce, PASS_B);
        expect(openedOnce.plaintext).toBe('{"lang":"zh-Hans"}');
        expect(openedOnce.contentUpdatedAt).toBe(5000);

        // Second rotation preserves original contentUpdatedAt and uses writeRotated return value + default Date.now()
        const rotatedTwice = await rotateEnvelopePassphrase({
            oldPassphrase: PASS_B,
            newPassphrase: PASS_A,
            expectedUpdatedAt: rotatedOnce.updatedAt,
            readCurrent: async () => stored,
            writeRotated: async (next) => {
                stored = next;
                return next;
            },
        });
        expect(rotatedTwice.version).toBe(3);
        const openedTwice = await openEncryptedSyncEnvelope(rotatedTwice, PASS_A);
        expect(openedTwice.plaintext).toBe('{"lang":"zh-Hans"}');
        expect(openedTwice.contentUpdatedAt).toBe(5000);
    });

    it('wires rotateEnvelopePassphrase live into remoteConfigSync, webDavBackup, and githubGistSync', async () => {
        const envelope = await createEncryptedSyncEnvelope({
            key: 'fluentread-config',
            plaintext: '{"from":"auto","to":"en"}',
            passphrase: PASS_A,
            updatedAt: 10_000,
            version: 1,
        });

        let remote: CloudSyncRemote | null = {
            file: {id: 'file-1', version: 'v1', etag: '"e1"', modifiedTime: '2026-12-19T00:00:00Z'},
            content: JSON.stringify(envelope),
        };
        let state: unknown = null;
        const disconnect = vi.fn(async () => undefined);

        const basePorts: DriveSyncPorts = {
            auth: {
                availability: () => ({available: true, reason: ''}),
                open: async () => ({account: {id: 'acc-1', email: 'u@example.com'}, request: vi.fn()}),
                disconnect,
            },
            api: {
                read: async () => remote,
                write: async (_session, content, previous) => {
                    const nextFile = {id: previous?.id ?? 'file-1', version: 'v2', etag: '"e2"', modifiedTime: '2026-12-19T00:01:00Z'};
                    remote = {file: nextFile, content};
                    return nextFile;
                },
                remove: async () => {
                    remote = null;
                },
            },
            snapshot: async () => ({}),
            apply: async () => undefined,
            readState: async () => state,
            writeState: async (next) => {
                state = next;
            },
            now: () => 20_000,
        };

        // 1. Direct remoteConfigSync wiring
        const sync = createRemoteConfigSync(basePorts);
        const rotated = await sync.rotateEnvelopePassphrase({
            oldPassphrase: PASS_A,
            newPassphrase: PASS_B,
            expectedUpdatedAt: 10_000,
        });
        expect(rotated.updatedAt).toBe(20_000);
        expect(rotated.version).toBe(2);
        expect(disconnect).toHaveBeenCalledTimes(1);
        expect((await openEncryptedSyncEnvelope(parseSyncEnvelopeRecord(remote!.content)!, PASS_B)).plaintext)
            .toBe('{"from":"auto","to":"en"}');

        // 2. WebDAV backup wiring
        const webDavConn = {
            url: 'https://dav.example.com',
            backupPath: 'fluentread',
            username: 'alice',
            password: 'pw',
            allowInsecure: false,
            revision: 'rev-1',
        };
        const webDav = createWebDavBackup({
            connections: {
                read: async () => webDavConn,
                write: async () => undefined,
                remove: async () => undefined,
            },
            api: {
                test: async () => undefined,
                read: async () => remote,
                write: async (_session: unknown, content: string, previous: {id?: string} | null) => {
                    const nextFile = {id: previous?.id ?? 'file-1', version: 'v3', etag: '"e3"', modifiedTime: '2026-12-19T00:02:00Z'};
                    remote = {file: nextFile, content};
                    return nextFile;
                },
                remove: async () => {
                    remote = null;
                },
            } as unknown as Parameters<typeof createWebDavBackup>[0]['api'],
            snapshot: async () => ({}),
            apply: async () => undefined,
            readState: async () => state,
            writeState: async (next) => {
                state = next;
            },
            removeState: async () => {
                state = null;
            },
            now: () => 30_000,
        });
        const rotatedWebDav = await webDav.rotateEnvelopePassphrase({
            oldPassphrase: PASS_B,
            newPassphrase: PASS_A,
            expectedUpdatedAt: 20_000,
        });
        expect(rotatedWebDav.updatedAt).toBe(30_000);
        expect(rotatedWebDav.version).toBe(3);

        // 3. GitHub Gist sync wiring
        const gistConn = {
            token: 'ghp_1234567890abcdef1234567890abcdef',
            username: 'octocat',
            gistId: 'gist-1',
            gistUrl: 'https://gist.github.com/octocat/gist-1',
            revision: 'gist-rev-1',
        };
        const gist = createGitHubGistSync({
            connections: {
                read: async () => gistConn,
                write: async () => undefined,
                remove: async () => undefined,
            },
            api: {
                test: async () => ({username: 'octocat', gistId: 'gist-1', gistUrl: gistConn.gistUrl}),
                read: async () => remote,
                write: async (_session: unknown, content: string, previous: {id?: string} | null) => {
                    const nextFile = {id: previous?.id ?? 'gist-1', version: 'v4', etag: '"e4"', modifiedTime: '2026-12-19T00:03:00Z'};
                    remote = {file: nextFile, content};
                    return nextFile;
                },
                remove: async () => {
                    remote = null;
                },
            } as unknown as Parameters<typeof createGitHubGistSync>[0]['api'],
            snapshot: async () => ({}),
            apply: async () => undefined,
            readState: async () => state,
            writeState: async (next) => {
                state = next;
            },
            removeState: async () => {
                state = null;
            },
            now: () => 40_000,
        });
        const rotatedGist = await gist.rotateEnvelopePassphrase({
            oldPassphrase: PASS_A,
            newPassphrase: PASS_B,
            expectedUpdatedAt: 30_000,
        });
        expect(rotatedGist.updatedAt).toBe(40_000);
        expect(rotatedGist.version).toBe(4);
        expect((await openEncryptedSyncEnvelope(parseSyncEnvelopeRecord(remote!.content)!, PASS_B)).plaintext)
            .toBe('{"from":"auto","to":"en"}');

        // 4. Missing remote triggers conflict and still cleans up session
        remote = null;
        await expect(sync.rotateEnvelopePassphrase({
            oldPassphrase: PASS_B,
            newPassphrase: PASS_A,
            expectedUpdatedAt: 40_000,
        })).rejects.toMatchObject({code: 'conflict'});
        expect(disconnect).toHaveBeenCalledTimes(2);
    });

    it('covers envelopeCrypto cache hit/expiry/LRU eviction, clearEnvelopeCryptoCache, and canonical base64 rejection', async () => {
        const {clearEnvelopeCryptoCache} = await import('@/src/services/config/envelopeCrypto');
        clearEnvelopeCryptoCache();
        let nowMs = 2_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
        const deriveBitsSpy = vi.spyOn(crypto.subtle, 'deriveBits').mockResolvedValue(new Uint8Array(16).buffer);
        const deriveKeySpy = vi.spyOn(crypto.subtle, 'deriveKey').mockResolvedValue({} as CryptoKey);
        const importSpy = vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey);
        try {
            await computeKeyFingerprint(PASS_A);
            await computeKeyFingerprint(PASS_A);
            expect(deriveBitsSpy).toHaveBeenCalledTimes(1);

            nowMs += 11 * 60_000;
            await computeKeyFingerprint(PASS_A);
            expect(deriveBitsSpy).toHaveBeenCalledTimes(2);

            for (let i = 0; i < 16; i += 1) {
                await computeKeyFingerprint(`${PASS_A}-${i}`);
            }
            expect(deriveBitsSpy).toHaveBeenCalledTimes(18);
            // Trigger expired derived key branch via encrypt + decrypt with same salt
            const encSpy = vi.spyOn(crypto.subtle, 'encrypt').mockResolvedValue(new Uint8Array(24).buffer);
            const decSpy = vi.spyOn(crypto.subtle, 'decrypt').mockResolvedValue(new TextEncoder().encode('ok').buffer);
            const envJson = await encryptEnvelopeValue('ok', PASS_A);
            await decryptEnvelopeValue(envJson, PASS_A);
            expect(deriveKeySpy).toHaveBeenCalledTimes(1);
            nowMs += 11 * 60_000;
            await decryptEnvelopeValue(envJson, PASS_A);
            expect(deriveKeySpy).toHaveBeenCalledTimes(2);
            clearEnvelopeCryptoCache();
            encSpy.mockRestore();
            decSpy.mockRestore();
        } finally {
            deriveBitsSpy.mockRestore();
            deriveKeySpy.mockRestore();
            importSpy.mockRestore();
            vi.restoreAllMocks();
        }

        // Canonical base64 rejection (length % 4, pad-2, pad-1)
        const mkEnv = (salt: string) => JSON.stringify({
            encrypted: true,
            version: ENVELOPE_CRYPTO_VERSION,
            alg: ENVELOPE_CRYPTO_ALG,
            kdf: ENVELOPE_CRYPTO_KDF,
            iterations: ENVELOPE_CRYPTO_ITERATIONS,
            salt,
            iv: 'AAAAAAAAAAAAAAAA',
            data: 'AAAAAAAAAAAAAAAAAAAAAAAA',
        });
        await expect(decryptEnvelopeValue(mkEnv('a'), PASS_A)).rejects.toMatchObject({code: 'decrypt-failed'});
        await expect(decryptEnvelopeValue(mkEnv('YR=='), PASS_A)).rejects.toMatchObject({code: 'decrypt-failed'});
        await expect(decryptEnvelopeValue(mkEnv('YWJ='), PASS_A)).rejects.toMatchObject({code: 'decrypt-failed'});
        vi.stubGlobal('crypto', undefined);
        try {
            expect(() => clearEnvelopeCryptoCache()).not.toThrow();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
