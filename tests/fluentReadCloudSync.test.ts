import 'fake-indexeddb/auto';
import {afterEach, describe, expect, it} from 'vitest';
import {Config} from '@/src/core/config/model';
import {EMPTY_DICTIONARY_FIELDS, defaultDictionaryWorkspace} from '@/src/core/config/dictionaryWorkspace';
import {projectDriveSyncConfig} from '@/src/core/config/driveSync';
import {buildLearningSyncDiff, LEARNING_SYNC_FORMAT, LEARNING_SYNC_VERSION, type LearningSyncBundle, type LearningSyncScope} from '@/src/core/config/learningSync';
import {
    createVaultKeyStore,
    FLUENTREAD_CLOUD_AUTO_SYNC_ALARM,
    FLUENTREAD_CLOUD_DEFAULT_API_URL,
    FLUENTREAD_CLOUD_KEY_DB_NAME,
    FLUENTREAD_CLOUD_SESSION_WRAP_DB_NAME,
    type EncryptedSlotEnvelope,
    type FluentReadCloudSlot,
    type VaultMetaPayload,
} from '@/src/platform/fluentread-cloud';
import {
    checkFirefoxPiiDataCollectionConsent,
    createFluentReadCloudSync,
    FLUENTREAD_CLOUD_STATE_KEY,
    type FluentReadCloudAlarmApi,
} from '@/src/services/config/fluentReadCloudSync';
import type {LearningCloudSyncService} from '@/src/services/config/learningCloudSync';

function createMemoryStorage() {
    const map = new Map<string, unknown>();
    return {
        map,
        async getItem<T>(key: string): Promise<T | null> {
            return (map.has(key) ? structuredClone(map.get(key)) : null) as T | null;
        },
        async setItem<T>(key: string, value: T): Promise<void> {
            map.set(key, structuredClone(value));
        },
    };
}

function createMockAlarms(): FluentReadCloudAlarmApi & {
    active: Map<string, {name: string; periodInMinutes: number}>;
    fire(name: string): void;
} {
    const listeners: Array<(alarm: {name: string}) => void> = [];
    const active = new Map<string, {name: string; periodInMinutes: number}>();
    return {
        active,
        onAlarm: {
            addListener(listener) {
                listeners.push(listener);
            },
        },
        async get(name) {
            return active.get(name);
        },
        async create(name, info) {
            active.set(name, {name, periodInMinutes: info.periodInMinutes});
        },
        async clear(name) {
            return active.delete(name);
        },
        fire(name) {
            for (const listener of listeners) listener({name});
        },
    };
}

function createFakeCloudServer() {
    let vaultMeta: VaultMetaPayload | null = null;
    let nextVaultVersion = 1;
    let metaEtag = '';
    const slots = new Map<FluentReadCloudSlot, {envelope: EncryptedSlotEnvelope; etag: string; revision: number; byteSize: number; updatedAt: string}>();
    let userId = 'user-1';
    let quotaExceeded = false;
    let failNextQuotaGet = false;
    let failNextMetaGet = false;
    let putCount = 0;
    let getSlotCount = 0;
    let getQuotaCount = 0;
    let accountDeletedCount = 0;
    let lastStepUpPurpose: string | null = null;
    let lastResetOtp: string | null = null;
    let lastDeleteOtp: string | null = null;

    function wireQuota() {
        let activeBytes = 0;
        for (const item of slots.values()) activeBytes += item.byteSize;
        return {
            active_bytes: activeBytes,
            snapshot_bytes: 0,
            total_bytes: activeBytes,
            max_storage_bytes: 1_048_576,
            max_payload_bytes: 1_048_576,
            slot_count: slots.size,
            max_slots: 4,
            snapshot_count: slots.size,
            max_snapshots_per_slot: 5,
        };
    }

    function metaWithSlots(): VaultMetaPayload {
        return {
            ...vaultMeta!,
            slots: Array.from(slots.entries()).map(([slot, item]) => ({
                slot,
                revision: item.revision,
                etag: item.etag,
                byte_size: item.byteSize,
                updated_at: item.updatedAt,
            })),
        };
    }

    const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        const bodyText = typeof init?.body === 'string' ? init.body : '';

        if (url.pathname === '/healthz') {
            return new Response(JSON.stringify({status: 'ok', env: 'test'}), {status: 200});
        }
        if (url.pathname === '/v1/auth/otp/request' && method === 'POST') {
            return new Response(JSON.stringify({expires_in_sec: 600}), {status: 202});
        }
        if (url.pathname === '/v1/auth/otp/verify' && method === 'POST') {
            const req = JSON.parse(bodyText) as {email: string};
            return new Response(JSON.stringify({
                user: {id: userId, email: req.email},
                access_token: 'access-1',
                access_expires_in: 900,
                refresh_token: 'refresh-1',
                refresh_expires_in: 86_400,
                session_id: 'sess-1',
                has_vault: vaultMeta !== null,
            }), {status: 200});
        }
        if (url.pathname === '/v1/auth/logout' && method === 'POST') {
            return new Response(null, {status: 204});
        }
        if (url.pathname === '/v1/auth/step-up/request' && method === 'POST') {
            const req = JSON.parse(bodyText) as {purpose: string};
            lastStepUpPurpose = req.purpose;
            return new Response(JSON.stringify({expires_in_sec: 600}), {status: 202});
        }
        if (url.pathname === '/v1/account' && method === 'DELETE') {
            const req = JSON.parse(bodyText) as {confirm: string; otp_code: string};
            if (req.confirm !== 'DELETE_ACCOUNT' || !/^\d{6}$/u.test(req.otp_code)) {
                return new Response(JSON.stringify({error: {code: 'INVALID_OTP', message: 'bad otp'}}), {status: 400});
            }
            lastDeleteOtp = req.otp_code;
            accountDeletedCount += 1;
            vaultMeta = null;
            metaEtag = '';
            slots.clear();
            return new Response(null, {status: 204});
        }
        if (url.pathname === '/v1/vault/quota' && method === 'GET') {
            getQuotaCount += 1;
            if (failNextQuotaGet) {
                failNextQuotaGet = false;
                return new Response(JSON.stringify({error: {code: 'SERVER_ERROR', message: 'quota temp fail'}}), {status: 500});
            }
            return new Response(JSON.stringify(wireQuota()), {status: 200});
        }
        if (url.pathname === '/v1/vault/meta' && method === 'GET') {
            if (failNextMetaGet) {
                failNextMetaGet = false;
                return new Response(JSON.stringify({error: {code: 'SERVER_ERROR', message: 'meta temp fail'}}), {status: 500});
            }
            if (!vaultMeta) {
                return new Response(JSON.stringify({
                    error: {code: 'VAULT_NOT_INITIALIZED', message: 'not initialized', details: {next_vault_version: nextVaultVersion}},
                }), {status: 404});
            }
            return new Response(JSON.stringify(metaWithSlots()), {status: 200, headers: {ETag: metaEtag}});
        }
        if (url.pathname === '/v1/vault/meta' && method === 'PUT') {
            const incoming = JSON.parse(bodyText) as VaultMetaPayload;
            const ifNoneMatch = headers.get('If-None-Match');
            const ifMatch = headers.get('If-Match');
            if (ifNoneMatch === '*' && vaultMeta) {
                return new Response(JSON.stringify({error: {code: 'PRECONDITION_FAILED', message: 'already exists'}}), {status: 412});
            }
            if (ifMatch && ifMatch !== metaEtag) {
                return new Response(JSON.stringify({error: {code: 'PRECONDITION_FAILED', message: 'etag mismatch'}}), {status: 412});
            }
            vaultMeta = incoming;
            metaEtag = `"vv-${incoming.vault_version}-kw-${incoming.key_wrap_version}"`;
            return new Response(JSON.stringify(metaWithSlots()), {status: ifNoneMatch === '*' ? 201 : 200, headers: {ETag: metaEtag}});
        }
        if (url.pathname === '/v1/vault/reset' && method === 'POST') {
            const req = JSON.parse(bodyText) as {expected_vault_version: number; otp_code?: string};
            if (!vaultMeta || vaultMeta.vault_version !== req.expected_vault_version) {
                return new Response(JSON.stringify({error: {code: 'VAULT_VERSION_MISMATCH', message: 'mismatch'}}), {status: 409});
            }
            lastResetOtp = req.otp_code ?? null;
            nextVaultVersion = req.expected_vault_version + 1;
            vaultMeta = null;
            metaEtag = '';
            slots.clear();
            return new Response(JSON.stringify({next_vault_version: nextVaultVersion}), {status: 200});
        }
        if (url.pathname.startsWith('/v1/vault/slots/')) {
            const slot = url.pathname.split('/').at(-1) as FluentReadCloudSlot;
            if (method === 'GET') {
                getSlotCount += 1;
                const entry = slots.get(slot);
                if (!entry) {
                    return new Response(JSON.stringify({error: {code: 'SLOT_NOT_FOUND', message: 'missing'}}), {status: 404});
                }
                return new Response(JSON.stringify(entry.envelope), {
                    status: 200,
                    headers: {
                        ETag: entry.etag,
                        'X-Vault-Version': String(entry.envelope.vault_version),
                        'X-Vault-Revision': String(entry.revision),
                    },
                });
            }
            if (method === 'PUT') {
                putCount += 1;
                if (quotaExceeded) {
                    return new Response(JSON.stringify({error: {code: 'QUOTA_EXCEEDED', message: 'storage full'}}), {status: 507});
                }
                const envelope = JSON.parse(bodyText) as EncryptedSlotEnvelope;
                const vv = Number(headers.get('X-Vault-Version'));
                if (!vaultMeta || vv !== vaultMeta.vault_version) {
                    return new Response(JSON.stringify({error: {code: 'VAULT_VERSION_MISMATCH', message: 'vault reset'}}), {status: 409});
                }
                const existing = slots.get(slot);
                const ifNoneMatch = headers.get('If-None-Match');
                const ifMatch = headers.get('If-Match');
                if (ifNoneMatch === '*' && existing) {
                    return new Response(JSON.stringify({error: {code: 'PRECONDITION_FAILED', message: 'exists'}}), {status: 412});
                }
                if (ifMatch && (!existing || existing.etag !== ifMatch)) {
                    return new Response(JSON.stringify({error: {code: 'PRECONDITION_FAILED', message: 'stale etag'}}), {status: 412});
                }
                const etag = `"v${vv}-r${envelope.revision}"`;
                const byteSize = new TextEncoder().encode(bodyText).byteLength;
                const updatedAt = `2026-12-08T15:00:0${envelope.revision}Z`;
                slots.set(slot, {envelope, etag, revision: envelope.revision, byteSize, updatedAt});
                return new Response(JSON.stringify({
                    slot,
                    vault_version: vv,
                    revision: envelope.revision,
                    etag,
                    byte_size: byteSize,
                    updated_at: updatedAt,
                    quota: wireQuota(),
                }), {status: existing ? 200 : 201, headers: {ETag: etag}});
            }
        }
        return new Response(JSON.stringify({error: {code: 'SERVER_ERROR', message: 'unhandled'}}), {status: 500});
    };

    return {
        fetch: fetchImpl,
        setUserId: (id: string) => {userId = id;},
        setQuotaExceeded: (flag: boolean) => {quotaExceeded = flag;},
        setFailNextQuotaGet: () => {failNextQuotaGet = true;},
        setFailNextMetaGet: () => {failNextMetaGet = true;},
        clearVaultExternally: () => {
            nextVaultVersion = (vaultMeta?.vault_version ?? 1) + 1;
            vaultMeta = null;
            metaEtag = '';
            slots.clear();
        },
        deleteSlotExternally: (slot: FluentReadCloudSlot) => {slots.delete(slot);},
        getCounts: () => ({putCount, getSlotCount, getQuotaCount, accountDeletedCount}),
        getStepUpTrace: () => ({lastStepUpPurpose, lastResetOtp, lastDeleteOtp}),
        resetCounts: () => {putCount = 0; getSlotCount = 0; getQuotaCount = 0;},
        getSlotRaw: (slot: FluentReadCloudSlot) => slots.get(slot),
        getVaultMetaRaw: () => vaultMeta,
        setVaultMetaRaw: (next: VaultMetaPayload) => {vaultMeta = next; metaEtag = `"vv-${next.vault_version}-kw-${next.key_wrap_version}"`;},
        setSlotRaw: (slot: FluentReadCloudSlot, entry: {envelope: EncryptedSlotEnvelope; etag: string; revision: number; byteSize: number; updatedAt: string}) => {
            slots.set(slot, entry);
        },
    };
}

function createVocabBundle(terms: string[]): LearningSyncBundle {
    return {
        format: LEARNING_SYNC_FORMAT,
        version: LEARNING_SYNC_VERSION,
        vocabulary: {
            includesContext: true,
            entries: terms.map((term, idx) => ({
                id: `id-${term}`,
                identityKey: `en:${term}`,
                sourceLanguage: 'en',
                term,
                normalizedTerm: term,
                kind: 'expression',
                translations: {'zh-Hans': {text: `译-${term}`, updatedAt: 1000 + idx}},
                phonetic: '',
                partOfSpeech: '',
                contexts: [{capturedAt: 1000 + idx}],
                createdAt: 1000 + idx,
                updatedAt: 1000 + idx,
                lastSeenAt: 1000 + idx,
                encounterCount: 1,
                masteryLevel: 0,
                status: 'learning',
                nextReviewAt: null,
                lastReviewedAt: null,
                reviewCount: 0,
                lapseCount: 0,
                schemaVersion: 1,
            })),
        },
    };
}

function createFakeLearning(initialTerms: string[] | null): Pick<LearningCloudSyncService, 'captureLocal' | 'preview' | 'applyLocal'> & {
    getTerms(): string[];
    setTerms(terms: string[] | null): void;
    getLastScope(): LearningSyncScope | null;
} {
    let current = initialTerms;
    let lastScope: LearningSyncScope | null = null;
    return {
        getTerms: () => current ? [...current] : [],
        setTerms: terms => {current = terms;},
        getLastScope: () => lastScope,
        async captureLocal(scope) {
            lastScope = scope;
            return current ? createVocabBundle(current) : null;
        },
        preview(scope, local, remote) {
            lastScope = scope;
            return buildLearningSyncDiff(scope, local, remote);
        },
        async applyLocal(_direction, scope, _remote, merged) {
            lastScope = scope;
            current = (merged?.vocabulary?.entries ?? []).map(entry => entry.term);
        },
    };
}

function makeConfig(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
    return {...structuredClone(new Config() as unknown as Record<string, unknown>), ...overrides};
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

describe('fluentReadCloudSync end-to-end multi-device workflows', () => {
    it('supports OTP login, setupVault, SHA-256 no-op skip, multi-device unlock, auto-merge, conflict resolution, rotation, and reset', async () => {
        const server = createFakeCloudServer();

        // Device A state
        let configA = makeConfig({theme: 'light', to: 'zh-Hans', token: {openai: 'sk-local-a'}});
        const learningA = createFakeLearning(['alpha']);
        const storageA = createMemoryStorage();
        const alarmsA = createMockAlarms();
        const keyStoreA = createVaultKeyStore({indexedDB: undefined});
        let onlineA = true;
        const deviceA = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: server.fetch,
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
            learning: learningA,
            alarms: alarmsA,
            isOnline: () => onlineA,
            now: () => 10_000,
            randomId: () => 'req-a',
        });

        await deviceA.installAutoSync();
        const initialStatusA = await deviceA.getStatus();
        expect(initialStatusA.authState).toBe('logged-out');
        // P0-6: Safe defaults (all optional/sensitive sync features off by default)
        expect(initialStatusA.preferences).toEqual({
            autoSyncEnabled: false,
            autoSyncIntervalMinutes: 15,
            includeCredentials: false,
            syncVocabulary: false,
            includeVocabularyContext: false,
        });
        expect(await deviceA.checkHealth()).toEqual({ok: true, env: 'test'});
        expect(await deviceA.checkHealth('http://127.0.0.1:8788')).toEqual({ok: true, env: 'test'});

        // Validation guards
        await expect(deviceA.requestOtp('bad-email')).rejects.toMatchObject({code: 'INVALID_INPUT'});
        await expect(deviceA.requestOtp(123 as never)).rejects.toMatchObject({code: 'INVALID_INPUT'});
        await expect(deviceA.verifyOtp('a@b.com', '12')).rejects.toMatchObject({code: 'INVALID_OTP'});
        await expect(deviceA.verifyOtp('a@b.com', 123456 as never)).rejects.toMatchObject({code: 'INVALID_OTP'});
        await expect(deviceA.requestStepUpOtp('bad' as never)).rejects.toMatchObject({code: 'INVALID_INPUT'});
        await expect(deviceA.requestStepUpOtp('vault_reset')).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        await expect(deviceA.setupVault('strong-passphrase-1', 'device')).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        await expect(deviceA.unlockVault('strong-passphrase-1')).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        await expect(deviceA.syncNow()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        await expect(deviceA.resolveConflict('merge')).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        await expect(deviceA.rotatePassphrase('a'.repeat(12), 'b'.repeat(12))).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        await expect(deviceA.resetVault('RESET', '123456')).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        await expect(deviceA.deleteAccount('DELETE', '123456')).rejects.toMatchObject({code: 'UNAUTHORIZED'});

        // Login Device A and explicitly opt in to autoSync & vocabulary for multi-device workflow test
        expect(await deviceA.requestOtp('Alice@Example.com', 'http://127.0.0.1:8788')).toEqual({expiresInSec: 600});
        const loggedInA = await deviceA.verifyOtp('Alice@Example.com', '123456', 'http://127.0.0.1:8787');
        expect(loggedInA.authState).toBe('needs-setup');
        expect(loggedInA.user?.email).toBe('alice@example.com');
        await deviceA.updatePreferences({autoSyncEnabled: true, syncVocabulary: true});

        // syncNow before vault exists returns needs-setup cleanly
        expect((await deviceA.syncNow()).authState).toBe('needs-setup');

        // Setup vault on Device A -> uploads settings (json, without credentials) + vocabulary (gzip+json, without context by default)
        await expect(deviceA.setupVault('passphrase-12345', 'bad' as never)).rejects.toMatchObject({code: 'INVALID_INPUT'});
        const setupStatus = await deviceA.setupVault('correct-horse-battery', 'device');
        expect(setupStatus.authState).toBe('unlocked');
        expect(setupStatus.syncState).toBe('synced');
        expect(setupStatus.slots.settings?.revision).toBe(1);
        expect(setupStatus.slots.vocabulary?.revision).toBe(1);
        expect(learningA.getLastScope()?.includeVocabularyContext).toBe(false);
        expect(server.getSlotRaw('settings')?.envelope.encoding).toBe('gzip+json');
        expect(server.getSlotRaw('vocabulary')?.envelope.encoding).toBe('gzip+json');
        expect(alarmsA.active.has(FLUENTREAD_CLOUD_AUTO_SYNC_ALARM)).toBe(true);

        // Setup again when vault already exists -> PRECONDITION_FAILED
        await expect(deviceA.setupVault('correct-horse-battery', 'device')).rejects.toMatchObject({code: 'PRECONDITION_FAILED'});

        // Second syncNow with no changes -> pure SHA-256 skip (0 PUT, 0 GET slot!)
        server.resetCounts();
        const noopStatus = await deviceA.syncNow();
        expect(noopStatus.syncState).toBe('synced');
        expect(server.getCounts()).toMatchObject({putCount: 0, getSlotCount: 0});

        // getStatus is 100% local-only (0 quota calls!), while refreshQuota explicitly fetches /v1/vault/quota
        server.resetCounts();
        await deviceA.getStatus();
        expect(server.getCounts().getQuotaCount).toBe(0);
        await deviceA.refreshQuota();
        expect(server.getCounts().getQuotaCount).toBe(1);

        // Device B joins the same account
        let configB = makeConfig({theme: 'light', to: 'zh-Hans', token: {openai: 'sk-local-b'}});
        const learningB = createFakeLearning(['beta']);
        const storageB = createMemoryStorage();
        const keyStoreB = createVaultKeyStore({indexedDB: undefined});
        const deviceB = createFluentReadCloudSync({
            storage: storageB,
            keyStore: keyStoreB,
            fetch: server.fetch,
            snapshotConfig: async () => structuredClone(configB),
            applyConfig: async next => {configB = structuredClone(next);},
            learning: learningB,
            now: () => 20_000,
        });

        const loggedInB = await deviceB.verifyOtp('alice@example.com', '123456');
        expect(loggedInB.authState).toBe('locked');
        expect(loggedInB.hasVault).toBe(true);
        await deviceB.updatePreferences({syncVocabulary: true, includeVocabularyContext: true});

        // Locked syncNow without passphrase fails with VAULT_LOCKED
        await expect(deviceB.syncNow()).rejects.toMatchObject({code: 'VAULT_LOCKED'});
        // Wrong passphrase fails with WRONG_PASSPHRASE
        await expect(deviceB.unlockVault('wrong-passphrase-1234')).rejects.toMatchObject({code: 'WRONG_PASSPHRASE'});
        await expect(deviceB.unlockVault('correct-horse-battery', 'bad' as never)).rejects.toMatchObject({code: 'INVALID_INPUT'});

        // Device B unlocks with correct passphrase -> aligns settings & lossless-merges vocabulary ['alpha', 'beta']!
        const unlockedB = await deviceB.unlockVault('correct-horse-battery', 'session');
        expect(unlockedB.authState).toBe('unlocked');
        expect(learningB.getTerms()).toEqual(['alpha', 'beta']);
        expect(learningB.getLastScope()?.includeVocabularyContext).toBe(true);
        expect((configB.token as Record<string, string>).openai).toBe('sk-local-b'); // local credential preserved!

        // Device A pulls remote vocabulary update while local unchanged
        const pulledA = await deviceA.syncNow();
        expect(pulledA.syncState).toBe('synced');
        expect(learningA.getTerms()).toEqual(['alpha', 'beta']);

        // Disjoint settings edits on A (`theme`) and B (`floatingBallPosition`) -> auto-merge with zero conflict!
        configA.theme = 'dark';
        await deviceA.syncNow();
        configB.floatingBallPosition = 'left';
        const autoMergedB = await deviceB.syncNow();
        expect(autoMergedB.syncState).toBe('synced');
        expect(configB.theme).toBe('dark');
        expect(configB.floatingBallPosition).toBe('left');

        // Device A pulls auto-merged settings (local unchanged)
        await deviceA.syncNow();
        expect(configA.floatingBallPosition).toBe('left');
        expect((configA.token as Record<string, string>).openai).toBe('sk-local-a');

        // Overlapping conflict on `theme`: Device A sets 'light', Device B sets 'auto'
        configA.theme = 'light';
        await deviceA.syncNow();
        configB.theme = 'auto';
        const conflictB = await deviceB.syncNow();
        expect(conflictB.syncState).toBe('conflict');
        expect(conflictB.conflicts).toHaveLength(1);
        expect(conflictB.conflicts[0].slot).toBe('settings');

        // Invalid resolution strategy rejected
        await expect(deviceB.resolveConflict('invalid' as never)).rejects.toMatchObject({code: 'INVALID_INPUT'});

        // Resolve via 'merge' (prefers local on conflicting field)
        const resolvedMerge = await deviceB.resolveConflict('merge');
        expect(resolvedMerge.syncState).toBe('synced');
        expect(resolvedMerge.conflicts).toEqual([]);
        expect(configB.theme).toBe('auto');

        // Trigger another conflict and resolve via 'use-cloud'
        configA.theme = 'dark';
        await deviceA.syncNow(); // A was behind -> conflict on A!
        expect((await deviceA.getStatus()).syncState).toBe('conflict');
        const resolvedCloud = await deviceA.resolveConflict('use-cloud');
        expect(resolvedCloud.syncState).toBe('synced');
        expect(configA.theme).toBe('auto');

        // Trigger another conflict and resolve via 'use-local'
        configB.theme = 'light';
        await deviceB.syncNow();
        configA.theme = 'dark';
        await deviceA.syncNow();
        expect((await deviceA.getStatus()).syncState).toBe('conflict');
        const resolvedLocal = await deviceA.resolveConflict('use-local');
        expect(resolvedLocal.syncState).toBe('synced');
        expect(configA.theme).toBe('dark');

        // Calling resolveConflict when no conflict is pending falls back to normal syncNow
        expect((await deviceA.resolveConflict('merge')).syncState).toBe('synced');

        // Rotate passphrase on Device A (O(1) key_wrap_version 1 -> 2)
        await expect(deviceA.rotatePassphrase('a'.repeat(12), 'b'.repeat(12), 'bad' as never)).rejects.toMatchObject({code: 'INVALID_INPUT'});
        const rotatedA = await deviceA.rotatePassphrase('correct-horse-battery', 'new-passphrase-2026-ok');
        expect(rotatedA.keyWrapVersion).toBe(2);

        // Lock Device B and unlock with NEW passphrase -> decrypts existing slots seamlessly!
        await deviceB.lockDevice();
        expect((await deviceB.getStatus()).authState).toBe('locked');
        await deviceB.unlockVault('new-passphrase-2026-ok', 'device');
        expect(configB.theme).toBe('dark');

        // Auto-sync alarm execution: ignores unrelated alarms, runs when unlocked & online, skips when offline/locked
        alarmsA.fire('unrelated-alarm');
        expect(await deviceA.runAutoSync()).toBe(true);
        onlineA = false;
        expect(await deviceA.runAutoSync()).toBe(false);
        onlineA = true;
        await deviceA.lockDevice();
        expect(await deviceA.runAutoSync()).toBe(false);
        // Inline passphrase syncNow unlocks and syncs in one step
        expect((await deviceA.syncNow('new-passphrase-2026-ok')).syncState).toBe('synced');

        // Reset vault from Device A with step-up OTP -> wipes cloud & keyStore, keeps local settings & vocabulary 100% intact!
        expect(await deviceA.requestStepUpOtp('vault_reset')).toEqual({expiresInSec: 600});
        expect(server.getStepUpTrace().lastStepUpPurpose).toBe('vault_reset');
        await expect(deviceA.resetVault('nope', '123456')).rejects.toMatchObject({code: 'INVALID_INPUT'});
        await expect(deviceA.resetVault('清空', 'bad')).rejects.toMatchObject({code: 'INVALID_OTP'});
        const resetA = await deviceA.resetVault('清空', '246810');
        expect(server.getStepUpTrace().lastResetOtp).toBe('246810');
        expect(resetA.authState).toBe('needs-setup');
        expect(resetA.hasVault).toBe(false);
        expect(configA.theme).toBe('dark');
        expect(learningA.getTerms()).toEqual(['alpha', 'beta']);

        // Device A re-initializes vault with vault_version = 2
        const reinitA = await deviceA.setupVault('third-fresh-passphrase', 'device');
        expect(reinitA.vaultVersion).toBe(2);

        // Stale Device B (still on vaultVersion 1) tries to sync -> detects vault version mismatch, locks safely, keeps local data intact!
        const mismatchB = await deviceB.syncNow();
        expect(mismatchB.syncState).toBe('vault-reset');
        expect(mismatchB.authState).toBe('locked');
        expect(mismatchB.lastError?.code).toBe('VAULT_VERSION_MISMATCH');
        expect(configB.theme).toBe('dark');
        expect(learningB.getTerms()).toEqual(['alpha', 'beta']);
    });

    it('covers preferences, includeCredentials, 412 race retries, 507 quota-exceeded, account switch, logout, and recovery edge cases', async () => {
        const server = createFakeCloudServer();
        let configA = makeConfig({theme: 'light', token: {openai: 'sk-secret-key'}});
        const learningA = createFakeLearning(['alpha']);
        const storageA = createMemoryStorage();
        const alarmsA = createMockAlarms();
        const keyStoreA = createVaultKeyStore({indexedDB: undefined});

        // Pre-seed malformed persisted state to verify normalization resilience
        await storageA.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            apiBaseUrl: 'ftp://invalid',
            retentionMode: 'invalid',
            preferences: {autoSyncIntervalMinutes: 1},
            slots: 'not-object',
        });

        const service = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: server.fetch,
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
            learning: learningA,
            alarms: alarmsA,
            now: () => 50_000,
        });

        await service.installAutoSync();
        expect((await service.getStatus()).apiBaseUrl).toBe('http://127.0.0.1:8787');

        // Verify preference validation & updates
        await expect(service.updatePreferences({autoSyncIntervalMinutes: 2})).rejects.toMatchObject({code: 'INVALID_INPUT'});
        await expect(service.updatePreferences({retentionMode: 'bad' as never})).rejects.toMatchObject({code: 'INVALID_INPUT'});
        const prefsStatus = await service.updatePreferences({
            apiBaseUrl: 'http://127.0.0.1:8787/',
            autoSyncEnabled: true,
            autoSyncIntervalMinutes: 30,
            includeCredentials: true,
            syncVocabulary: true,
            retentionMode: 'device',
        });
        expect(prefsStatus.preferences.includeCredentials).toBe(true);
        expect(prefsStatus.preferences.autoSyncIntervalMinutes).toBe(30);

        // Login with failing meta & quota gets tolerated cleanly
        await service.verifyOtp('bob@example.com', '654321');
        await service.setupVault('bob-strong-passphrase', 'device');

        // Quota exceeded (507) sets syncState = 'quota-exceeded'
        configA.theme = 'dark';
        server.setQuotaExceeded(true);
        await expect(service.syncNow()).rejects.toMatchObject({code: 'QUOTA_EXCEEDED'});
        expect((await service.getStatus()).syncState).toBe('quota-exceeded');
        server.setQuotaExceeded(false);

        // Sync succeeds with includeCredentials=true
        server.setFailNextQuotaGet();
        const synced = await service.syncNow();
        expect(synced.syncState).toBe('synced');

        // Alarm fires and triggers auto-sync cleanly
        alarmsA.fire(FLUENTREAD_CLOUD_AUTO_SYNC_ALARM);
        await new Promise(resolve => setTimeout(resolve, 20));

        // Simulate concurrent 412 on both settings and vocabulary slots (remote slot vanished between meta & PUT!)
        server.deleteSlotExternally('settings');
        server.deleteSlotExternally('vocabulary');
        configA.theme = 'auto';
        learningA.setTerms(['alpha', 'gamma']);
        // Force PUT with old ETag -> 412 -> falls back to GET (not-found) -> re-creates slot cleanly!
        const recovered = await service.syncNow();
        expect(recovered.syncState).toBe('synced');

        // Simulate vocabulary local empty + remote deleted -> clean no-op
        server.deleteSlotExternally('vocabulary');
        learningA.setTerms(null);
        await service.syncNow();

        // Simulate vocabulary disabled in preferences
        await service.updatePreferences({syncVocabulary: false, retentionMode: 'none'});
        expect((await service.getStatus()).unlocked).toBe(false);

        // Re-unlock & test resetVault when local vaultVersion was cleared (fetches from server meta)
        await service.unlockVault('bob-strong-passphrase', 'device');
        server.setFailNextQuotaGet();
        await service.resetVault('RESET', '112233');

        // Account switch clears keyStore & slots
        server.setUserId('user-2');
        server.setFailNextMetaGet();
        server.setFailNextQuotaGet();
        const switched = await service.verifyOtp('carol@example.com', '111111');
        expect(switched.user?.id).toBe('user-2');

        // Check health network error fallback
        const offlineService = createFluentReadCloudSync({
            storage: createMemoryStorage(),
            keyStore: createVaultKeyStore({indexedDB: undefined}),
            fetch: async () => {throw new Error('offline');},
            snapshotConfig: async () => makeConfig(),
            applyConfig: async () => undefined,
        });
        expect(await offlineService.checkHealth()).toEqual({ok: false});

        // Logout clears session & alarms
        const loggedOut = await service.logout();
        expect(loggedOut.authState).toBe('logged-out');
        expect(alarmsA.active.size).toBe(0);
    });

    it('handles 409 during resolveConflict, external vault clear, and auth invalidation callbacks', async () => {
        const server = createFakeCloudServer();
        let configA = makeConfig({theme: 'light'});
        const storageA = createMemoryStorage();
        const keyStoreA = createVaultKeyStore({indexedDB: undefined});

        const service = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: server.fetch,
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
        });

        await service.verifyOtp('dave@example.com', '123456');
        await service.setupVault('dave-strong-passphrase', 'device');

        // External vault clear -> next sync detects VAULT_NOT_INITIALIZED or VAULT_VERSION_MISMATCH
        server.clearVaultExternally();
        const afterClear = await service.syncNow();
        expect(afterClear.hasVault).toBe(false);

        // Re-setup (vault_version = 2), then induce 409 on PUT by clearing vault after meta fetch
        await service.setupVault('dave-strong-passphrase', 'device');
        const originalFetch = server.fetch;
        let interceptPut = true;
        const wrappedService = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: async (input, init) => {
                if (interceptPut && String(input).includes('/v1/vault/slots/settings') && init?.method === 'PUT') {
                    interceptPut = false;
                    server.clearVaultExternally();
                    return new Response(JSON.stringify({error: {code: 'VAULT_VERSION_MISMATCH', message: 'reset'}}), {status: 409});
                }
                return originalFetch(input, init);
            },
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
        });
        configA.theme = 'dark';
        const status409 = await wrappedService.syncNow();
        expect(status409.syncState).toBe('vault-reset');

        // Auth invalidation via 401 on refresh logs out cleanly
        const authFailStorage = createMemoryStorage();
        await authFailStorage.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            version: 1,
            apiBaseUrl: 'http://127.0.0.1:8787',
            user: {id: 'u1', email: 'u@e.com'},
            tokens: {accessToken: 'bad', accessExpiresAt: Date.now() + 600_000, refreshToken: 'bad-ref', refreshExpiresAt: Date.now() + 600_000, sessionId: 's1'},
            hasVault: true,
            vaultId: 'v1',
            vaultVersion: 1,
            keyWrapVersion: 1,
            metaEtag: '"vv-1-kw-1"',
            retentionMode: 'device',
            preferences: {autoSyncEnabled: true, autoSyncIntervalMinutes: 15, includeCredentials: false, syncVocabulary: true},
            lastSyncedAt: null,
            lastError: null,
            quota: null,
            slots: {},
        });
        const authFailService = createFluentReadCloudSync({
            storage: authFailStorage,
            keyStore: createVaultKeyStore({indexedDB: undefined}),
            fetch: async () => new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {status: 401}),
            snapshotConfig: async () => makeConfig(),
            applyConfig: async () => undefined,
        });
        await expect(authFailService.syncNow()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        expect((await authFailService.getStatus()).authState).toBe('logged-out');
    });

    it('covers token refresh persistence, vocabulary conditional PUT/412/delete/error, resolveConflict 409, and remaining edge branches', async () => {
        const server = createFakeCloudServer();
        let configA = makeConfig({theme: 'light', token: {openai: 'sk-a'}});
        const learningA = createFakeLearning(['alpha']);
        const storageA = createMemoryStorage();
        const alarmsA = createMockAlarms();
        const keyStoreA = createVaultKeyStore({indexedDB: undefined});

        // Pre-seed state with undefined apiBaseUrl and valid lastError object
        await storageA.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            version: 1,
            lastError: {code: 'NETWORK_ERROR', message: 'prev err'},
            preferences: {autoSyncEnabled: true, autoSyncIntervalMinutes: 15, includeCredentials: true, syncVocabulary: true},
        });

        let forceRefreshOnce = false;
        let forceSettingsPut412ThenDelete = false;
        let forceVocabPut412 = false;
        let forceVocabPut500 = false;
        let forceVocabGet404 = false;
        let forceSettingsPut500 = false;
        let forceNonErrorThrow = false;
        let forceErrorThrow = false;
        let forceZeroNextVaultVersion = false;

        const customFetch: typeof fetch = async (input, init) => {
            const url = new URL(String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/v1/auth/refresh' && method === 'POST') {
                return new Response(JSON.stringify({
                    access_token: 'refreshed-access',
                    access_expires_in: 900,
                    refresh_token: 'refreshed-refresh',
                    refresh_expires_in: 86_400,
                    session_id: 'sess-1',
                }), {status: 200});
            }
            if (forceRefreshOnce && url.pathname === '/v1/vault/quota') {
                forceRefreshOnce = false;
                return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {status: 401});
            }
            if (forceZeroNextVaultVersion && url.pathname === '/v1/vault/meta' && method === 'GET') {
                forceZeroNextVaultVersion = false;
                return new Response(JSON.stringify({
                    error: {code: 'VAULT_NOT_INITIALIZED', message: 'init', details: {next_vault_version: 0}},
                }), {status: 404});
            }
            if (forceSettingsPut412ThenDelete && url.pathname === '/v1/vault/slots/settings' && method === 'PUT') {
                forceSettingsPut412ThenDelete = false;
                server.deleteSlotExternally('settings');
                return new Response(JSON.stringify({error: {code: 'PRECONDITION_FAILED', message: 'race'}}), {status: 412});
            }
            if (forceSettingsPut500 && url.pathname === '/v1/vault/slots/settings' && method === 'PUT') {
                forceSettingsPut500 = false;
                return new Response(JSON.stringify({error: {code: 'SERVER_ERROR', message: 'boom', details: {hint: 1}}}), {status: 500});
            }
            if (forceVocabPut412 && url.pathname === '/v1/vault/slots/vocabulary' && method === 'PUT') {
                forceVocabPut412 = false;
                if (forceVocabGet404) server.deleteSlotExternally('vocabulary');
                return new Response(JSON.stringify({error: {code: 'PRECONDITION_FAILED', message: 'race'}}), {status: 412});
            }
            if (forceVocabPut500 && url.pathname === '/v1/vault/slots/vocabulary' && method === 'PUT') {
                forceVocabPut500 = false;
                return new Response(JSON.stringify({error: {code: 'SERVER_ERROR', message: 'vocab boom'}}), {status: 500});
            }
            if (forceVocabGet404 && url.pathname === '/v1/vault/slots/vocabulary' && method === 'GET') {
                forceVocabGet404 = false;
                return new Response(JSON.stringify({error: {code: 'SLOT_NOT_FOUND', message: 'gone'}}), {status: 404});
            }
            return server.fetch(input, init);
        };

        const service = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: customFetch,
            snapshotConfig: async () => {
                if (forceErrorThrow) {
                    forceErrorThrow = false;
                    throw new Error('snapshot error');
                }
                if (forceNonErrorThrow) {
                    forceNonErrorThrow = false;
                    throw 'non-error';
                }
                return structuredClone(configA);
            },
            applyConfig: async next => {configA = structuredClone(next);},
            learning: learningA,
            alarms: alarmsA,
        });

        // Normalize persisted lastError
        expect((await service.getStatus()).lastError?.code).toBe('NETWORK_ERROR');

        // Login without overrideBaseUrl (exercises requestOtp without apiBaseUrl)
        await service.requestOtp('eve@example.com');
        await service.verifyOtp('eve@example.com', '123456');

        // Trigger token refresh via 401 on refreshQuota -> invokes onTokensRefreshed & updates quota!
        forceRefreshOnce = true;
        await service.refreshQuota();

        // Setup vault when next_vault_version is 0 (falls back to 1)
        forceZeroNextVaultVersion = true;
        await service.setupVault('eve-strong-passphrase', 'device');

        // Local-only vocabulary edit -> conditional PUT with If-Match succeeds!
        learningA.setTerms(['alpha', 'delta']);
        const afterVocabPut = await service.syncNow();
        expect(afterVocabPut.slots.vocabulary?.revision).toBe(2);

        // Vocabulary PUT hits 412 -> falls back to GET (ok) -> merges & uploads!
        learningA.setTerms(['alpha', 'delta', 'epsilon']);
        forceVocabPut412 = true;
        const afterVocab412 = await service.syncNow();
        expect(afterVocab412.slots.vocabulary?.revision).toBe(3);

        // Vocabulary PUT hits 412 -> GET returns 404 (deleted remotely) -> re-creates slot when local exists
        learningA.setTerms(['alpha', 'delta', 'epsilon', 'zeta']);
        forceVocabPut412 = true;
        forceVocabGet404 = true;
        const afterVocabRecreate = await service.syncNow();
        expect(afterVocabRecreate.slots.vocabulary?.revision).toBe(1);

        // Vocabulary remote exists, local empty -> GET returns 404 -> no-op return {}
        learningA.setTerms(null);
        forceVocabGet404 = true;
        await service.syncNow();
        learningA.setTerms(['alpha']);
        await service.syncNow();

        // Vocabulary PUT hits non-412 error (500) -> rethrows
        learningA.setTerms(['alpha', 'omega']);
        forceVocabPut500 = true;
        await expect(service.syncNow()).rejects.toMatchObject({code: 'SERVER_ERROR'});

        // Settings PUT hits 412 -> GET returns 404 -> re-creates settings revision 1!
        configA.theme = 'dark';
        forceSettingsPut412ThenDelete = true;
        const afterSettingsRecreate = await service.syncNow();
        expect(afterSettingsRecreate.slots.settings?.revision).toBe(1);

        // Settings PUT hits non-412 error (500 with details) -> toStatusError includes details
        configA.theme = 'auto';
        forceSettingsPut500 = true;
        await expect(service.syncNow()).rejects.toMatchObject({code: 'SERVER_ERROR', details: {hint: 1}});

        // Non-FluentReadCloudError (Error & non-Error) in syncNow -> toStatusError fallback
        forceErrorThrow = true;
        await expect(service.syncNow()).rejects.toThrow('snapshot error');
        forceNonErrorThrow = true;
        await expect(service.syncNow()).rejects.toBe('non-error');

        // Apply remote settings with includeCredentials = true (exercises includeCredentials branch of applySettingsToLocal)
        let configB = makeConfig({theme: 'light', token: {openai: 'sk-b'}});
        const deviceB = createFluentReadCloudSync({
            storage: createMemoryStorage(),
            keyStore: createVaultKeyStore({indexedDB: undefined}),
            fetch: server.fetch,
            snapshotConfig: async () => structuredClone(configB),
            applyConfig: async next => {configB = structuredClone(next);},
        });
        await deviceB.installAutoSync(); // no alarms port branch
        await deviceB.updatePreferences({includeCredentials: true});
        await deviceB.verifyOtp('eve@example.com', '123456');
        const unlockedB = await deviceB.unlockVault('eve-strong-passphrase', 'device');
        expect(unlockedB.syncState).toBe('conflict');
        await deviceB.resolveConflict('use-cloud');
        expect((configB.token as Record<string, string>).openai).toBe('sk-a');

        // Create conflict on deviceB (no previous baseline -> prevSlot?.syncedAt ?? null & byteSize ?? 0)
        configA.theme = 'light';
        learningA.setTerms(['alpha', 'quota-bump-entry-1', 'quota-bump-entry-2']);
        await service.syncNow();
        // Refreshing quota on deviceB picks up updated server quota!
        const refreshedQuotaStatus = await deviceB.refreshQuota();
        expect(refreshedQuotaStatus.quota?.activeBytes).toBeGreaterThan(0);
        // Logged-out refreshQuota makes no network call
        const loggedOutSvc = createFluentReadCloudSync({
            storage: createMemoryStorage(),
            keyStore: createVaultKeyStore({indexedDB: undefined}),
            fetch: server.fetch,
            snapshotConfig: async () => makeConfig(),
            applyConfig: async () => undefined,
        });
        expect((await loggedOutSvc.refreshQuota()).authState).toBe('logged-out');
        // Failing quota get in refreshQuota returns snapshot gracefully
        server.setFailNextQuotaGet();
        expect((await deviceB.refreshQuota()).authState).toBe('unlocked');
        configB.theme = 'auto';
        const conflictOnB = await deviceB.syncNow();
        expect(conflictOnB.syncState).toBe('conflict');

        // Reset vault from deviceA, re-init vault_version 2 -> resolveConflict on B hits vaultVersion mismatch!
        await expect(service.resetVault(123 as never, '123456')).rejects.toMatchObject({code: 'INVALID_INPUT'});
        // Simulate local vaultVersion null before resetVault so resetVault fetches getVaultMeta()
        const rawState = await storageA.getItem<Record<string, unknown>>(FLUENTREAD_CLOUD_STATE_KEY);
        await storageA.setItem(FLUENTREAD_CLOUD_STATE_KEY, {...rawState, vaultVersion: null});
        const freshA = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: server.fetch,
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
            alarms: alarmsA,
        });
        await freshA.resetVault('RESET_VAULT', '654321');
        await freshA.setupVault('eve-new-passphrase-v2', 'device');

        const conflict409 = await deviceB.resolveConflict('use-cloud');
        expect(conflict409.syncState).toBe('vault-reset');

        // Unlock deviceB against new vault_version 2 (resets stale baselines cleanly!)
        // Seed old vaultVersion=1 to hit resetBaselines true branch
        const storageC = createMemoryStorage();
        const keyStoreC = createVaultKeyStore({indexedDB: undefined});
        await storageC.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            version: 1,
            apiBaseUrl: 'http://127.0.0.1:8787',
            user: {id: 'user-1', email: 'eve@example.com'},
            tokens: {accessToken: 'access-1', accessExpiresAt: Date.now() + 600_000, refreshToken: 'r', refreshExpiresAt: Date.now() + 600_000, sessionId: 's'},
            hasVault: true,
            vaultId: null,
            vaultVersion: null,
            keyWrapVersion: null,
            metaEtag: null,
            retentionMode: 'device',
            preferences: {autoSyncEnabled: true, autoSyncIntervalMinutes: 15, includeCredentials: false, syncVocabulary: false},
            lastSyncedAt: null,
            lastError: null,
            quota: null,
            slots: {},
        });
        const deviceC = createFluentReadCloudSync({
            storage: storageC,
            keyStore: keyStoreC,
            fetch: server.fetch,
            snapshotConfig: async () => makeConfig({theme: 'auto'}),
            applyConfig: async () => undefined,
            alarms: alarmsA,
        });
        // runAutoSync with vaultId === null -> returns false
        expect(await deviceC.runAutoSync()).toBe(false);
        // unlockVault with old vaultVersion triggers resetBaselines
        await storageC.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            ...(await storageC.getItem<Record<string, unknown>>(FLUENTREAD_CLOUD_STATE_KEY)),
            vaultVersion: 1,
        });
        const deviceD = createFluentReadCloudSync({
            storage: storageC,
            keyStore: keyStoreC,
            fetch: server.fetch,
            snapshotConfig: async () => makeConfig({theme: 'auto'}),
            applyConfig: async () => undefined,
        });
        // Unlock against v2 while local had v1, plus resolveConflict('use-cloud') with missing current.slots.settings
        const unlockedD = await deviceD.unlockVault('eve-new-passphrase-v2', 'device');
        expect(unlockedD.syncState).toBe('conflict');
        const resolvedD = await deviceD.resolveConflict('use-cloud');
        expect(resolvedD.syncState).toBe('synced');

        // Alarm listener catches rejected runAutoSync cleanly
        const failingAlarmService = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: async () => {throw new Error('alarm net fail');},
            snapshotConfig: async () => makeConfig(),
            applyConfig: async () => undefined,
            alarms: alarmsA,
        });
        await failingAlarmService.installAutoSync();
        alarmsA.fire(FLUENTREAD_CLOUD_AUTO_SYNC_ALARM);
        await new Promise(resolve => setTimeout(resolve, 20));
    });

    it('enforces P1/P2 hardening: endpoint switch wipe, device->session lock, rollback detection, auth invalidation scrub, credential baseline scrub, deleteAccount, and dictionary sanitization', async () => {
        const server = createFakeCloudServer();
        let configA = makeConfig({theme: 'light', token: {openai: 'sk-top-secret'}});
        const learningA = createFakeLearning(['alpha']);
        const storageA = createMemoryStorage();
        const alarmsA = createMockAlarms();
        const keyStoreA = createVaultKeyStore();

        const service = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: server.fetch,
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
            learning: learningA,
            alarms: alarmsA,
            now: () => 90_000,
        });

        await service.verifyOtp('sec@example.com', '123456');
        await service.updatePreferences({autoSyncEnabled: true, syncVocabulary: true, includeCredentials: true});
        await service.setupVault('sec-hardened-passphrase-1', 'device');

        // Verify baseline currently contains token when includeCredentials=true
        const persistedWithCreds = await storageA.getItem<{slots: {settings?: {baseline?: Record<string, unknown>}}}>(FLUENTREAD_CLOUD_STATE_KEY);
        expect(persistedWithCreds?.slots.settings?.baseline?.token).toBeDefined();

        // P2: Disabling includeCredentials immediately scrubs credentials from slots.settings.baseline!
        await service.updatePreferences({includeCredentials: false});
        const persistedNoCreds = await storageA.getItem<{slots: {settings?: {baseline?: Record<string, unknown>}}}>(FLUENTREAD_CLOUD_STATE_KEY);
        expect(persistedNoCreds?.slots.settings?.baseline?.token).toBeUndefined();

        // P1-2: Downgrading retentionMode device -> session locks immediately AND clears IndexedDB across simulated restarts!
        const downgraded = await service.updatePreferences({retentionMode: 'session'});
        expect(downgraded.unlocked).toBe(false);
        const restartedKeyStore = createVaultKeyStore();
        expect(await restartedKeyStore.load()).toBeNull();

        // Re-unlock in session mode and verify session -> none locks too
        await service.unlockVault('sec-hardened-passphrase-1', 'session');
        expect((await service.getStatus()).unlocked).toBe(true);
        expect((await service.updatePreferences({retentionMode: 'none'})).unlocked).toBe(false);

        // Re-unlock in device mode to test anti-rollback (P1-3)
        await service.unlockVault('sec-hardened-passphrase-1', 'device');
        const settingsRev1 = structuredClone(server.getSlotRaw('settings')!);
        const vocabRev1 = structuredClone(server.getSlotRaw('vocabulary')!);

        // Bump settings & vocab to next revision
        configA.theme = 'dark';
        learningA.setTerms(['alpha', 'beta']);
        const revNextStatus = await service.syncNow();
        expect(revNextStatus.slots.settings?.revision).toBe(3);
        expect(revNextStatus.slots.vocabulary?.revision).toBe(2);

        // Server rolls back settings meta & slot to revision 1 -> ROLLBACK_DETECTED!
        const settingsRevLatest = structuredClone(server.getSlotRaw('settings')!);
        server.setSlotRaw('settings', settingsRev1);
        await expect(service.syncNow()).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});

        // Server lies in meta (revision 3, new etag) but returns revision 1 envelope on GET -> ROLLBACK_DETECTED!
        server.setSlotRaw('settings', {...settingsRev1, etag: '"lied-etag"'});
        const realMeta = structuredClone(server.getVaultMetaRaw()!);
        const liedSettingsFetch: typeof fetch = async (input, init) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/vault/meta' && (!init?.method || init.method === 'GET')) {
                return new Response(JSON.stringify({
                    ...realMeta,
                    slots: [
                        {slot: 'settings', revision: 3, etag: '"lied-etag"', byte_size: 100, updated_at: '2026-12-08T15:00:03Z'},
                        {slot: 'vocabulary', revision: 2, etag: server.getSlotRaw('vocabulary')!.etag, byte_size: 100, updated_at: '2026-12-08T15:00:02Z'},
                    ],
                }), {status: 200});
            }
            return server.fetch(input, init);
        };
        const liedSettingsSvc = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: liedSettingsFetch,
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
            learning: learningA,
            now: () => 90_000,
        });
        await expect(liedSettingsSvc.syncNow()).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});
        server.setSlotRaw('settings', settingsRevLatest);

        // Server rolls back vocabulary slot to revision 1 -> ROLLBACK_DETECTED!
        const vocabRev2 = structuredClone(server.getSlotRaw('vocabulary')!);
        server.setSlotRaw('vocabulary', vocabRev1);
        await expect(service.syncNow()).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});
        server.setSlotRaw('vocabulary', vocabRev2);

        // Rotate passphrase so keyWrapVersion = 2, then simulate server rolling back vault/meta to keyWrapVersion = 1!
        const oldMetaWrap1 = structuredClone(server.getVaultMetaRaw()!);
        const rotatedStatus = await service.rotatePassphrase('sec-hardened-passphrase-1', 'sec-hardened-passphrase-2');
        expect(rotatedStatus.keyWrapVersion).toBe(2);
        server.setVaultMetaRaw(oldMetaWrap1);
        await expect(service.syncNow()).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});
        await expect(service.unlockVault('sec-hardened-passphrase-1')).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});
        await expect(service.rotatePassphrase('sec-hardened-passphrase-1', 'sec-hardened-passphrase-3')).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});

        // Restore keyWrapVersion = 2 and test P1-1: switching apiBaseUrl atomically clears user/tokens/vault/slots/keyStore/alarm!
        const latestMeta = {...oldMetaWrap1, key_wrap_version: 2};
        server.setVaultMetaRaw(latestMeta);
        const switched = await service.updatePreferences({apiBaseUrl: 'https://selfhosted.example.com'});
        expect(switched.apiBaseUrl).toBe('https://selfhosted.example.com');
        expect(switched.authState).toBe('logged-out');
        expect(switched.user).toBeNull();
        expect(switched.vaultId).toBeNull();
        expect(switched.vaultVersion).toBeNull();
        expect(switched.keyWrapVersion).toBeNull();
        expect(switched.slots).toEqual({});
        expect(switched.quota).toBeNull();
        expect(alarmsA.active.size).toBe(0);
        expect(await keyStoreA.load()).toBeNull();

        // P1-1: Switching apiBaseUrl via requestOtp also clears prior session/tokens
        await service.verifyOtp('sec@example.com', '123456', 'http://127.0.0.1:8787');
        expect((await service.getStatus()).user?.email).toBe('sec@example.com');
        await service.requestOtp('sec@example.com', 'http://127.0.0.1:8788');
        expect((await service.getStatus()).user).toBeNull();

        // P2: onAuthInvalidated clears vaultId, vaultVersion, keyWrapVersion, metaEtag, slots, quota!
        const invalidStorage = createMemoryStorage();
        await invalidStorage.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            version: 1,
            apiBaseUrl: 'http://127.0.0.1:8787',
            user: {id: 'user-a', email: 'a@example.com'},
            tokens: {accessToken: 'tok-a', accessExpiresAt: Date.now() + 600_000, refreshToken: 'ref-a', refreshExpiresAt: Date.now() + 600_000, sessionId: 's-a'},
            hasVault: true,
            vaultId: 'vault-a',
            vaultVersion: 3,
            keyWrapVersion: 2,
            metaEtag: '"vv-3-kw-2"',
            retentionMode: 'device',
            preferences: {autoSyncEnabled: true, autoSyncIntervalMinutes: 15, includeCredentials: false, syncVocabulary: false, includeVocabularyContext: false},
            lastSyncedAt: 12345,
            lastError: null,
            quota: {activeBytes: 10, snapshotBytes: 0, totalBytes: 10, maxStorageBytes: 100, maxPayloadBytes: 50, slotCount: 1, maxSlots: 4, snapshotCount: 1, maxSnapshotsPerSlot: 5},
            slots: {settings: {revision: 4, etag: '"e4"', byteSize: 10, updatedAt: '2026-12-08T00:00:00Z', syncedAt: 12345, lastPlaintextSha256: 'abc', baseline: {theme: 'dark'}}},
        });
        const invalidSvc = createFluentReadCloudSync({
            storage: invalidStorage,
            keyStore: createVaultKeyStore({indexedDB: undefined}),
            fetch: async () => new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'revoked'}}), {status: 401}),
            snapshotConfig: async () => makeConfig(),
            applyConfig: async () => undefined,
        });
        await expect(invalidSvc.syncNow()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        const afterInvalid = await invalidSvc.getStatus();
        expect(afterInvalid.authState).toBe('logged-out');
        expect(afterInvalid.vaultId).toBeNull();
        expect(afterInvalid.vaultVersion).toBeNull();
        expect(afterInvalid.keyWrapVersion).toBeNull();
        expect(afterInvalid.slots).toEqual({});
        expect(afterInvalid.quota).toBeNull();
        expect(afterInvalid.lastSyncedAt).toBeNull();

        // Step-up OTP + deleteAccount wipes all local cloud state & keyStore while preserving local config & vocabulary!
        await service.verifyOtp('sec@example.com', '123456', 'http://127.0.0.1:8787');
        expect(await service.requestStepUpOtp('account_delete')).toEqual({expiresInSec: 600});
        expect(server.getStepUpTrace().lastStepUpPurpose).toBe('account_delete');
        await expect(service.deleteAccount('nope', '123456')).rejects.toMatchObject({code: 'INVALID_INPUT'});
        await expect(service.deleteAccount(123 as never, '123456')).rejects.toMatchObject({code: 'INVALID_INPUT'});
        await expect(service.deleteAccount('删除', 'bad')).rejects.toMatchObject({code: 'INVALID_OTP'});

        const deleted = await service.deleteAccount('删除', '789012');
        expect(server.getCounts().accountDeletedCount).toBe(1);
        expect(server.getStepUpTrace().lastDeleteOtp).toBe('789012');
        expect(deleted.authState).toBe('logged-out');
        expect(deleted.user).toBeNull();
        expect(deleted.hasVault).toBe(false);
        expect(deleted.slots).toEqual({});
        expect(deleted.quota).toBeNull();
        expect(deleted.preferences.syncVocabulary).toBe(false);
        expect(configA.theme).toBe('dark');
        expect(learningA.getTerms()).toEqual(['alpha', 'beta']);

        // P2: driveSync projectDriveSyncConfig excludes private selectionDictionaryWorkspace (headers & URL secrets) when includeCredentials=false
        const workspace = defaultDictionaryWorkspace();
        workspace.recipes = [
            {
                id: 'dict-auth',
                name: 'Custom Dict',
                kind: 'json',
                url: 'https://dict.example.com/lookup?word={{word}}&api_key=sec1&Token=sec2&access_token=sec3&key=sec4&apikey=sec5&secret=sec6&auth=sec7&lang=en&&flag#frag',
                headers: {
                    Authorization: 'Bearer sk-header',
                    'Ocp-Apim-Subscription-Key': 'azure-sub-key',
                    'X-Auth': 'custom-token',
                },
                fields: {...EMPTY_DICTIONARY_FIELDS},
                script: '',
                localId: '',
            },
        ];
        const cfgWithDict = makeConfig({selectionDictionaryWorkspace: workspace});
        const projectedNoCreds = projectDriveSyncConfig(cfgWithDict, false);
        expect(projectedNoCreds).not.toHaveProperty('selectionDictionaryWorkspace');
        expect(JSON.stringify(projectedNoCreds)).not.toContain('sk-header');
        expect(JSON.stringify(projectedNoCreds)).not.toContain('api_key=sec1');

        // When includeCredentials=true, selectionDictionaryWorkspace (headers & URL query params) remains intact
        const projectedWithCreds = projectDriveSyncConfig(cfgWithDict, true);
        expect((projectedWithCreds.selectionDictionaryWorkspace as typeof workspace).recipes[0]!.headers).toEqual(workspace.recipes[0]!.headers);
        expect((projectedWithCreds.selectionDictionaryWorkspace as typeof workspace).recipes[0]!.url).toBe(workspace.recipes[0]!.url);
    });

    it('migrates persisted retired official endpoint to the current default and drops stale endpoint-bound session state', async () => {
        const storage = createMemoryStorage();
        await storage.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            version: 1,
            apiBaseUrl: 'HTTPS://Cloud.FluentRead.app/',
            user: {id: 'user-old', email: 'old@example.com'},
            tokens: {accessToken: 'tok-old', accessExpiresAt: 1, refreshToken: 'ref-old', refreshExpiresAt: 1, sessionId: 's-old'},
            hasVault: true,
            vaultId: 'vault-old',
            vaultVersion: 2,
            keyWrapVersion: 1,
            metaEtag: '"vv-2-kw-1"',
            retentionMode: 'session',
            preferences: {autoSyncEnabled: true, autoSyncIntervalMinutes: 30, includeCredentials: true, syncVocabulary: true, includeVocabularyContext: true},
            lastSyncedAt: 999,
            lastError: {code: 'ENDPOINT_NOT_FOUND', message: 'gone'},
            quota: {activeBytes: 1, snapshotBytes: 0, totalBytes: 1, maxStorageBytes: 100, maxPayloadBytes: 50, slotCount: 1, maxSlots: 4, snapshotCount: 0, maxSnapshotsPerSlot: 5},
            slots: {settings: {revision: 1, etag: '"e1"', byteSize: 1, updatedAt: null, syncedAt: 1, lastPlaintextSha256: null}},
            maxSeenVaultVersions: {'https://cloud.thinkstu.com::user-a': 3},
        });
        const requested: string[] = [];
        const service = createFluentReadCloudSync({
            storage,
            keyStore: createVaultKeyStore({indexedDB: undefined}),
            fetch: async input => {
                requested.push(String(input));
                return new Response(JSON.stringify({expires_in_sec: 600}), {status: 202, headers: {'Content-Type': 'application/json'}});
            },
            snapshotConfig: async () => makeConfig(),
            applyConfig: async () => undefined,
        });

        const status = await service.getStatus();
        expect(status.apiBaseUrl).toBe(FLUENTREAD_CLOUD_DEFAULT_API_URL);
        expect(status.apiBaseUrl).not.toContain('cloud.fluentread.app');
        expect(status).toMatchObject({
            authState: 'logged-out',
            user: null,
            hasVault: false,
            vaultId: null,
            vaultVersion: null,
            keyWrapVersion: null,
            lastSyncedAt: null,
            lastError: null,
            quota: null,
            slots: {},
            retentionMode: 'session',
            preferences: {autoSyncEnabled: true, autoSyncIntervalMinutes: 30, includeCredentials: true, syncVocabulary: true, includeVocabularyContext: true},
        });

        await service.requestOtp('new@example.com');
        expect(requested).toEqual([`${FLUENTREAD_CLOUD_DEFAULT_API_URL}/v1/auth/otp/request`]);
    });

    it('enforces RSEC-3/6/8/10 & RUX-2: Firefox PII consent, Traditional Chinese delete, partial-failure persistence, restart conflict recovery, vault-version rollback, quota cap, and endpoint-switch logout', async () => {
        // RSEC-3: checkFirefoxPiiDataCollectionConsent helper matrix
        expect(await checkFirefoxPiiDataCollectionConsent(undefined, false)).toBe(true);
        expect(await checkFirefoxPiiDataCollectionConsent(undefined, true)).toBe(true);
        expect(await checkFirefoxPiiDataCollectionConsent({}, true)).toBe(true);
        expect(await checkFirefoxPiiDataCollectionConsent({contains: async () => true}, true)).toBe(true);
        expect(await checkFirefoxPiiDataCollectionConsent({contains: async () => false}, true)).toBe(false);
        expect(await checkFirefoxPiiDataCollectionConsent({contains: async () => {throw new Error('unsupported');}}, true)).toBe(true);

        const server = createFakeCloudServer();
        let configA = makeConfig({theme: 'light'});
        const learningA = createFakeLearning(['alpha']);
        const storageA = createMemoryStorage();
        const keyStoreA = createVaultKeyStore({indexedDB: undefined});
        let consentGranted = false;
        let logoutCount = 0;

        // Pre-seed valid & invalid maxSeenVaultVersions to verify normalization
        await storageA.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            version: 1,
            apiBaseUrl: 'http://127.0.0.1:8787',
            maxSeenVaultVersions: {
                'http://127.0.0.1:8787\0user-old': 3,
                'bad-zero': 0,
                'bad-float': 1.5,
                'bad-type': '2',
            },
        });

        const trackedFetch: typeof fetch = async (input, init) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/auth/logout' && init?.method === 'POST') {
                logoutCount += 1;
            }
            return server.fetch(input, init);
        };

        const serviceA = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: trackedFetch,
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
            learning: learningA,
            hasPrivacyConsent: async () => consentGranted,
            now: () => 120_000,
        });

        // RSEC-3: requestOtp & verifyOtp reject with PRIVACY_CONSENT_REQUIRED until consent is granted
        await expect(serviceA.requestOtp('consent@example.com')).rejects.toMatchObject({code: 'PRIVACY_CONSENT_REQUIRED'});
        await expect(serviceA.verifyOtp('consent@example.com', '123456')).rejects.toMatchObject({code: 'PRIVACY_CONSENT_REQUIRED'});
        consentGranted = true;

        await serviceA.verifyOtp('consent@example.com', '123456');
        await serviceA.updatePreferences({syncVocabulary: true});
        await serviceA.setupVault('rescan-strong-passphrase-1', 'device');

        // RSEC-6: Partial failure (settings succeeds, vocabulary fails with 507) still persists updated settings slot
        configA.theme = 'dark';
        learningA.setTerms(['alpha', 'beta']);
        let failVocabPutOnce = true;
        const partialFailSvc = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: async (input, init) => {
                if (failVocabPutOnce && String(input).includes('/v1/vault/slots/vocabulary') && init?.method === 'PUT') {
                    failVocabPutOnce = false;
                    return new Response(JSON.stringify({error: {code: 'QUOTA_EXCEEDED', message: 'vocab over quota'}}), {status: 507});
                }
                return trackedFetch(input, init);
            },
            snapshotConfig: async () => structuredClone(configA),
            applyConfig: async next => {configA = structuredClone(next);},
            learning: learningA,
            hasPrivacyConsent: async () => true,
            now: () => 120_000,
        });
        await expect(partialFailSvc.syncNow()).rejects.toMatchObject({code: 'QUOTA_EXCEEDED'});
        const afterPartial = await partialFailSvc.getStatus();
        expect(afterPartial.slots.settings?.revision).toBe(2);
        expect(afterPartial.slots.vocabulary?.revision).toBe(1);
        // Next sync only uploads vocabulary (settings is already converged)
        const afterRecovery = await partialFailSvc.syncNow();
        expect(afterRecovery.slots.settings?.revision).toBe(2);
        expect(afterRecovery.slots.vocabulary?.revision).toBe(2);

        // RSEC-6: MV3 service worker restart clears in-memory pendingConflict; resolveConflict re-probes & resolves cleanly
        let configB = makeConfig({theme: 'light'});
        const storageB = createMemoryStorage();
        const keyStoreB = createVaultKeyStore({indexedDB: undefined});
        const deviceB1 = createFluentReadCloudSync({
            storage: storageB,
            keyStore: keyStoreB,
            fetch: trackedFetch,
            snapshotConfig: async () => structuredClone(configB),
            applyConfig: async next => {configB = structuredClone(next);},
            hasPrivacyConsent: async () => true,
            now: () => 120_000,
        });
        await deviceB1.verifyOtp('consent@example.com', '123456');
        const unlockedB1 = await deviceB1.unlockVault('rescan-strong-passphrase-1', 'device');
        expect(unlockedB1.syncState).toBe('conflict');

        // Simulate SW restart: brand-new service instance on same storageB + keyStoreB has pendingConflict === null!
        const deviceB2 = createFluentReadCloudSync({
            storage: storageB,
            keyStore: keyStoreB,
            fetch: trackedFetch,
            snapshotConfig: async () => structuredClone(configB),
            applyConfig: async next => {configB = structuredClone(next);},
            hasPrivacyConsent: async () => true,
            now: () => 120_000,
        });
        const resolvedAfterRestart = await deviceB2.resolveConflict('use-cloud');
        expect(resolvedAfterRestart.syncState).toBe('synced');
        expect(configB.theme).toBe('dark');

        // Calling resolveConflict after restart when already converged (no conflict on re-probe) commits cleanly
        const deviceB3 = createFluentReadCloudSync({
            storage: storageB,
            keyStore: keyStoreB,
            fetch: trackedFetch,
            snapshotConfig: async () => structuredClone(configB),
            applyConfig: async next => {configB = structuredClone(next);},
            hasPrivacyConsent: async () => true,
            now: () => 120_000,
        });
        expect((await deviceB3.resolveConflict('use-local')).syncState).toBe('synced');

        // Calling resolveConflict after restart when vault was deleted remotely -> rejects with VAULT_NOT_INITIALIZED
        const deviceB4 = createFluentReadCloudSync({
            storage: storageB,
            keyStore: keyStoreB,
            fetch: async (input, init) => {
                if (String(input).includes('/v1/vault/meta')) {
                    return new Response(JSON.stringify({error: {code: 'VAULT_NOT_INITIALIZED', message: 'gone'}}), {status: 404});
                }
                return trackedFetch(input, init);
            },
            snapshotConfig: async () => structuredClone(configB),
            applyConfig: async next => {configB = structuredClone(next);},
            hasPrivacyConsent: async () => true,
            now: () => 120_000,
        });
        await expect(deviceB4.resolveConflict('merge')).rejects.toMatchObject({code: 'VAULT_NOT_INITIALIZED'});

        // RSEC-10: Self-hosted maxPayloadBytes from quota is enforced before upload
        const persistedBeforeCap = await storageA.getItem<Record<string, unknown>>(FLUENTREAD_CLOUD_STATE_KEY);
        await storageA.setItem(FLUENTREAD_CLOUD_STATE_KEY, {
            ...persistedBeforeCap,
            quota: {
                activeBytes: 0,
                snapshotBytes: 0,
                totalBytes: 0,
                maxStorageBytes: 1024,
                maxPayloadBytes: 64,
                slotCount: 0,
                maxSlots: 4,
                snapshotCount: 0,
                maxSnapshotsPerSlot: 5,
            },
        });
        const tinyCapSvc = createFluentReadCloudSync({
            storage: storageA,
            keyStore: keyStoreA,
            fetch: trackedFetch,
            snapshotConfig: async () => structuredClone({...configA, theme: 'auto'}),
            applyConfig: async next => {configA = structuredClone(next);},
            learning: learningA,
            hasPrivacyConsent: async () => true,
            now: () => 120_000,
        });
        await expect(tinyCapSvc.syncNow()).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});
        // Restore quota on storageA
        await storageA.setItem(FLUENTREAD_CLOUD_STATE_KEY, persistedBeforeCap);

        // RSEC-8: Vault-version downgrade (2 -> 1) throws ROLLBACK_DETECTED even after logout/re-login!
        const metaV1 = structuredClone(server.getVaultMetaRaw()!);
        await serviceA.resetVault('RESET', '111111');
        const setupV2 = await serviceA.setupVault('rescan-strong-passphrase-2', 'device');
        expect(setupV2.vaultVersion).toBe(2);
        // Logout preserves maxSeenVaultVersions so re-logging in against a rolled-back v1 meta still detects rollback!
        await serviceA.logout();
        server.setVaultMetaRaw(metaV1);
        await serviceA.verifyOtp('consent@example.com', '123456');
        await expect(serviceA.unlockVault('rescan-strong-passphrase-1')).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});
        await expect(serviceA.syncNow('rescan-strong-passphrase-1')).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});
        await expect(serviceA.resolveConflict('use-cloud', 'rescan-strong-passphrase-1')).rejects.toMatchObject({code: 'ROLLBACK_DETECTED'});

        // RSEC-10: Endpoint switch via updatePreferences and requestOtp revokes old server session via client.logout()
        logoutCount = 0;
        await serviceA.updatePreferences({apiBaseUrl: 'http://127.0.0.1:8788'});
        expect(logoutCount).toBe(1);
        await serviceA.verifyOtp('consent@example.com', '123456', 'http://127.0.0.1:8787');
        logoutCount = 0;
        await serviceA.requestOtp('consent@example.com', 'http://127.0.0.1:8788');
        expect(logoutCount).toBe(1);

        // RUX-2: Traditional Chinese '刪除' is accepted by deleteAccount
        await serviceA.verifyOtp('consent@example.com', '123456', 'http://127.0.0.1:8787');
        const deletedHant = await serviceA.deleteAccount('刪除', '654321');
        expect(deletedHant.authState).toBe('logged-out');
        expect(server.getCounts().accountDeletedCount).toBe(1);
    });

    it('serializes state writes so concurrent token refresh or auth invalidation cannot be overwritten or resurrect a cleared session', async () => {
        const server = createFakeCloudServer();
        const storage = createMemoryStorage();
        const keyStore = createVaultKeyStore();
        let cfg: Record<string, unknown> = {...new Config(), theme: 'light'};
        let forceRefreshOnNextSettingsPut = false;
        let forceStaleRefreshOnNextQuotaGet = false;
        let triggerLogoutAfterSettingsPut = false;
        let triggerInvalidationOnQuotaGet = false;
        let refreshCount = 0;
        let activeSync!: ReturnType<typeof createFluentReadCloudSync>;

        const fetchWithRefresh: typeof fetch = async (input, init) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/auth/refresh' && init?.method === 'POST') {
                refreshCount += 1;
                if (forceStaleRefreshOnNextQuotaGet) {
                    forceStaleRefreshOnNextQuotaGet = false;
                    return new Response(JSON.stringify({
                        access_token: 'stale-acc',
                        access_expires_in: 900,
                        refresh_token: 'stale-ref',
                        refresh_expires_in: 86_400,
                        session_id: 'other-sess',
                    }), {status: 200});
                }
                return new Response(JSON.stringify({
                    access_token: `access-refreshed-${refreshCount}`,
                    access_expires_in: 900,
                    refresh_token: `refresh-refreshed-${refreshCount}`,
                    refresh_expires_in: 86_400,
                    session_id: 'sess-1',
                }), {status: 200});
            }
            if (url.pathname === '/v1/vault/slots/settings' && init?.method === 'PUT' && forceRefreshOnNextSettingsPut) {
                forceRefreshOnNextSettingsPut = false;
                return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {status: 401});
            }
            if (url.pathname === '/v1/vault/slots/settings' && init?.method === 'PUT' && triggerLogoutAfterSettingsPut) {
                triggerLogoutAfterSettingsPut = false;
                const putResponse = await server.fetch(input, init);
                await activeSync.refreshQuota();
                return putResponse;
            }
            if (url.pathname === '/v1/vault/quota' && init?.method === 'GET' && triggerInvalidationOnQuotaGet) {
                triggerInvalidationOnQuotaGet = false;
                await activeSync.refreshQuota();
                return new Response(JSON.stringify({error: {code: 'SERVER_ERROR', message: 'transient'}}), {status: 500});
            }
            return server.fetch(input, init);
        };

        const sync = createFluentReadCloudSync({
            storage,
            keyStore,
            fetch: fetchWithRefresh,
            snapshotConfig: async () => structuredClone(cfg),
            applyConfig: async next => {cfg = structuredClone(next);},
            hasPrivacyConsent: async () => true,
            now: () => 1_000,
        });
        activeSync = sync;

        await sync.verifyOtp('race@example.com', '123456');
        await sync.setupVault('race-strong-passphrase-1', 'device');

        // 同步上传 settings 时触发 401 刷新（含服务端轮换 session_id），收尾 updateState 不得丢弃或回写成旧 token
        cfg = {...cfg, theme: 'dark'};
        forceRefreshOnNextSettingsPut = true;
        await sync.syncNow();
        const afterRefresh = await storage.getItem<{tokens: {accessToken: string; sessionId: string} | null}>(FLUENTREAD_CLOUD_STATE_KEY);
        expect(afterRefresh?.tokens?.accessToken).toBe('access-refreshed-1');

        // 服务端在刷新时轮换新 session_id（expectedSessionId 仍匹配旧 sess-1），必须正常落盘新 session_id
        forceStaleRefreshOnNextQuotaGet = true;
        const rotatedSessionFetch: typeof fetch = async (input, init) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/vault/quota') {
                const auth = new Headers(init?.headers).get('Authorization');
                if (auth === 'Bearer access-refreshed-1') {
                    return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {status: 401});
                }
            }
            return fetchWithRefresh(input, init);
        };
        const rotatedSync = createFluentReadCloudSync({
            storage,
            keyStore,
            fetch: rotatedSessionFetch,
            snapshotConfig: async () => structuredClone(cfg),
            applyConfig: async next => {cfg = structuredClone(next);},
            hasPrivacyConsent: async () => true,
            now: () => 1_000,
        });
        await rotatedSync.refreshQuota();
        const afterRotated = await storage.getItem<{tokens: {accessToken: string; sessionId: string} | null}>(FLUENTREAD_CLOUD_STATE_KEY);
        expect(afterRotated?.tokens?.accessToken).toBe('stale-acc');
        expect(afterRotated?.tokens?.sessionId).toBe('other-sess');

        let releaseQuotaGate!: () => void;
        let quotaEntered!: () => void;
        let logoutClearDone!: () => void;
        const quotaGateStarted = new Promise<void>(resolve => {quotaEntered = resolve;});
        const quotaGate = new Promise<void>(resolve => {releaseQuotaGate = resolve;});
        const logoutClearFinished = new Promise<void>(resolve => {logoutClearDone = resolve;});
        const origSetForRace = storage.setItem.bind(storage);
        let gateQuotaSet = true;
        storage.setItem = async <T>(key: string, value: T) => {
            if (gateQuotaSet && (value as {quota?: {activeBytes?: number}})?.quota?.activeBytes === 777) {
                gateQuotaSet = false;
                quotaEntered();
                await quotaGate;
            }
            return origSetForRace(key, value);
        };
        const raceKeyStore = {
            ...keyStore,
            async clear() {
                await keyStore.clear();
                logoutClearDone();
            },
        };
        let quotaCalls = 0;
        let concurrentLogout!: Promise<unknown>;
        const staleCallbackSync = createFluentReadCloudSync({
            storage,
            keyStore: raceKeyStore,
            fetch: async (input, init) => {
                const url = new URL(String(input));
                if (url.pathname === '/v1/auth/logout' && init?.method === 'POST') {
                    return new Response(null, {status: 204});
                }
                if (url.pathname === '/v1/auth/refresh' && init?.method === 'POST') {
                    concurrentLogout = staleCallbackSync.logout();
                    await logoutClearFinished;
                    // 等 microtasks 确保 logout 的 saveState 已先排入 stateWriteMutex（state.tokens 仍为 other-sess）
                    await Promise.resolve();
                    await Promise.resolve();
                    return new Response(JSON.stringify({
                        access_token: 'late-stale-acc',
                        access_expires_in: 900,
                        refresh_token: 'late-stale-ref',
                        refresh_expires_in: 86_400,
                        session_id: 'other-sess-rotated',
                    }), {status: 200});
                }
                if (url.pathname === '/v1/vault/quota') {
                    quotaCalls += 1;
                    if (quotaCalls === 1) {
                        return new Response(JSON.stringify({
                            active_bytes: 777,
                            snapshot_bytes: 0,
                            total_bytes: 777,
                            max_storage_bytes: 1_048_576,
                            max_payload_bytes: 1_048_576,
                            slot_count: 1,
                            max_slots: 4,
                            snapshot_count: 1,
                            max_snapshots_per_slot: 5,
                        }), {status: 200});
                    }
                    const auth = new Headers(init?.headers).get('Authorization');
                    if (auth === 'Bearer stale-acc') {
                        return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {status: 401});
                    }
                }
                return server.fetch(input, init);
            },
            snapshotConfig: async () => structuredClone(cfg),
            applyConfig: async next => {cfg = structuredClone(next);},
            hasPrivacyConsent: async () => true,
            now: () => 1_000,
        });
        const quotaHoldTask = staleCallbackSync.refreshQuota();
        await quotaGateStarted;
        const refreshTask = staleCallbackSync.refreshQuota();
        await logoutClearFinished;
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        releaseQuotaGate();
        await Promise.all([quotaHoldTask, refreshTask, concurrentLogout]);
        storage.setItem = origSetForRace;
        const storedAfterRace = await storage.getItem<{user: unknown; tokens: unknown}>(FLUENTREAD_CLOUD_STATE_KEY);
        expect(storedAfterRace?.user).toBeNull();
        expect(storedAfterRace?.tokens).toBeNull();

        // 覆盖 performSyncInternal 两处 updateState 守卫（设置槽落盘前与最终收尾前遭遇并发会话失效），并验证闹钟未重建、syncPhase 保持 error
        const alarms = createMockAlarms();
        let failQuotaAuth = false;
        let inNestedQuota = false;
        const invalidatingSync = createFluentReadCloudSync({
            storage,
            keyStore,
            alarms,
            fetch: async (input, init) => {
                const url = new URL(String(input));
                if (url.pathname === '/v1/auth/refresh') {
                    return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'revoked'}}), {status: 401});
                }
                if (failQuotaAuth && url.pathname === '/v1/vault/quota' && init?.method === 'GET') {
                    return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {status: 401});
                }
                if (triggerLogoutAfterSettingsPut && url.pathname === '/v1/vault/slots/settings' && init?.method === 'PUT') {
                    triggerLogoutAfterSettingsPut = false;
                    const response = await server.fetch(input, init);
                    failQuotaAuth = true;
                    await invalidatingSync.refreshQuota();
                    return response;
                }
                if (triggerInvalidationOnQuotaGet && url.pathname === '/v1/vault/quota' && init?.method === 'GET' && !inNestedQuota) {
                    triggerInvalidationOnQuotaGet = false;
                    inNestedQuota = true;
                    failQuotaAuth = true;
                    await invalidatingSync.refreshQuota();
                    inNestedQuota = false;
                    return new Response(JSON.stringify({error: {code: 'SERVER_ERROR', message: 'temp'}}), {status: 500});
                }
                return server.fetch(input, init);
            },
            snapshotConfig: async () => structuredClone(cfg),
            applyConfig: async next => {cfg = structuredClone(next);},
            hasPrivacyConsent: async () => true,
            now: () => 1_000,
        });
        await invalidatingSync.verifyOtp('race@example.com', '123456');
        await invalidatingSync.unlockVault('race-strong-passphrase-1', 'device');
        await invalidatingSync.updatePreferences({autoSyncEnabled: true});
        expect(alarms.active.size).toBe(1);

        // 场景 A：settings PUT 完成后遭遇并发会话失效 -> 两处 updateState 均拒绝复活会话、不重建闹钟、保持 error/logged-out
        cfg = {...cfg, theme: 'sepia'};
        triggerLogoutAfterSettingsPut = true;
        const snapshotA = await invalidatingSync.syncNow();
        expect(snapshotA.authState).toBe('logged-out');
        expect(snapshotA.syncState).toBe('error');
        expect(alarms.active.size).toBe(0);
        const clearedA = await storage.getItem<{user: unknown; tokens: unknown}>(FLUENTREAD_CLOUD_STATE_KEY);
        expect(clearedA?.user).toBeNull();
        expect(clearedA?.tokens).toBeNull();

        // 场景 B：重新登录后在最终 getQuota 期间遭遇并发失效 -> 收尾 updateState 拒绝复活会话、不重建闹钟、保持 error/logged-out
        failQuotaAuth = false;
        await invalidatingSync.verifyOtp('race@example.com', '123456');
        await invalidatingSync.unlockVault('race-strong-passphrase-1', 'device');
        expect(alarms.active.size).toBe(1);
        triggerInvalidationOnQuotaGet = true;
        const snapshotB = await invalidatingSync.syncNow();
        expect(snapshotB.authState).toBe('logged-out');
        expect(snapshotB.syncState).toBe('error');
        expect(alarms.active.size).toBe(0);
        const clearedB = await storage.getItem<{user: unknown; tokens: unknown}>(FLUENTREAD_CLOUD_STATE_KEY);
        expect(clearedB?.user).toBeNull();
        expect(clearedB?.tokens).toBeNull();

        // lockDevice 正常锁定并清理对应明文缓存键
        failQuotaAuth = false;
        await invalidatingSync.verifyOtp('race@example.com', '123456');
        expect((await invalidatingSync.lockDevice()).authState).toBe('locked');

        // stateWriteMutex 在单次 storage.setItem 瞬时失败后不得永久阻塞后续写入
        const origSetItem = storage.setItem.bind(storage);
        let failNextSet = true;
        storage.setItem = async <T>(key: string, value: T) => {
            if (failNextSet) {
                failNextSet = false;
                throw new Error('transient idb write failure');
            }
            return origSetItem(key, value);
        };
        await expect(invalidatingSync.updatePreferences({autoSyncEnabled: true})).rejects.toThrow('transient idb write failure');
        expect((await invalidatingSync.updatePreferences({autoSyncEnabled: false})).preferences.autoSyncEnabled).toBe(false);
        storage.setItem = origSetItem;
    });

    it('guards syncNow catch and onTokensRefreshed against logout/session switch races', async () => {
        const storage = createMemoryStorage();
        const keyStore = createVaultKeyStore({indexedDB: undefined});
        let rejectMeta!: (err: unknown) => void;
        let resolveRefresh!: (resp: Response) => void;
        let metaStarted!: () => void;
        let refreshStarted!: () => void;
        let failQuotaUnauthorized = false;
        let captureMeta = false;
        const metaReady = new Promise<void>(resolve => { metaStarted = resolve; });
        const refreshReady = new Promise<void>(resolve => { refreshStarted = resolve; });
        const metaPromise = new Promise<Response>((_resolve, reject) => { rejectMeta = reject; });
        const refreshPromise = new Promise<Response>(resolve => { resolveRefresh = resolve; });

        const service = createFluentReadCloudSync({
            storage,
            keyStore,
            fetch: async (input) => {
                const url = new URL(String(input));
                if (url.pathname === '/v1/auth/otp/verify') {
                    return new Response(JSON.stringify({
                        user: {id: 'u-race', email: 'race@example.com'},
                        access_token: 'acc-old',
                        access_expires_in: 600,
                        refresh_token: 'ref-old',
                        refresh_expires_in: 86_400,
                        session_id: 'sess-old',
                        has_vault: false,
                    }), {status: 200});
                }
                if (url.pathname === '/v1/auth/logout') {
                    return new Response(JSON.stringify({ok: true}), {status: 200});
                }
                if (url.pathname === '/v1/auth/refresh') {
                    if (failQuotaUnauthorized) {
                        return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'revoked'}}), {status: 401});
                    }
                    refreshStarted();
                    return refreshPromise;
                }
                if (url.pathname === '/v1/vault/quota' && failQuotaUnauthorized) {
                    return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {status: 401});
                }
                if (url.pathname === '/v1/vault/meta' && captureMeta) {
                    metaStarted();
                    return metaPromise;
                }
                return new Response('{}', {status: 200});
            },
            snapshotConfig: async () => makeConfig(),
            applyConfig: async () => undefined,
        });

        await service.verifyOtp('race@example.com', '123456');

        // 1. syncNow catch race: auth invalidation while /v1/vault/meta is in flight -> stale error must NOT clobber new state
        captureMeta = true;
        const syncPromise = service.syncNow();
        await metaReady;
        failQuotaUnauthorized = true;
        await service.refreshQuota();
        rejectMeta(new Error('stale meta failure'));
        await expect(syncPromise).rejects.toMatchObject({code: 'NETWORK_ERROR'});
        const statusAfterStaleCatch = await service.getStatus();
        expect(statusAfterStaleCatch.authState).toBe('logged-out');
        expect(statusAfterStaleCatch.lastError?.code).toBe('UNAUTHORIZED');

        // 2. onTokensRefreshed race: FIFO stateWriteMutex interleaving WITHOUT holding syncMutex -> hits line 431-432
        failQuotaUnauthorized = false;
        await service.verifyOtp('race@example.com', '123456');
        const origSetItem = storage.setItem.bind(storage);
        let releaseHoldWrite!: () => void;
        let holdWriteBlocked!: () => void;
        const holdBlockedReady = new Promise<void>(resolve => { holdWriteBlocked = resolve; });
        const holdGate = new Promise<void>(resolve => { releaseHoldWrite = resolve; });
        let blockNextWrite = false;
        let quotaCalls = 0;
        storage.setItem = async <T>(key: string, value: T) => {
            if (blockNextWrite) {
                blockNextWrite = false;
                holdWriteBlocked();
                await holdGate;
            }
            return origSetItem(key, value);
        };
        const refreshService = createFluentReadCloudSync({
            storage,
            keyStore,
            fetch: async (input) => {
                const url = new URL(String(input));
                if (url.pathname === '/v1/vault/quota') {
                    quotaCalls += 1;
                    if (quotaCalls === 1) {
                        return new Response(JSON.stringify({
                            active_bytes: 123,
                            snapshot_bytes: 0,
                            total_bytes: 123,
                            max_storage_bytes: 1_048_576,
                            max_payload_bytes: 1_048_576,
                            slot_count: 1,
                            max_slots: 4,
                            snapshot_count: 0,
                            max_snapshots_per_slot: 5,
                        }), {status: 200});
                    }
                    return new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {status: 401});
                }
                if (url.pathname === '/v1/auth/refresh') {
                    refreshStarted();
                    return refreshPromise;
                }
                if (url.pathname === '/v1/auth/otp/verify') {
                    return new Response(JSON.stringify({
                        user: {id: 'u-new', email: 'new@example.com'},
                        access_token: 'acc-new',
                        access_expires_in: 600,
                        refresh_token: 'ref-new',
                        refresh_expires_in: 86_400,
                        session_id: 'sess-new',
                        has_vault: false,
                    }), {status: 200});
                }
                return new Response('{}', {status: 200});
            },
            snapshotConfig: async () => makeConfig(),
            applyConfig: async () => undefined,
        });
        // T0: hold stateWriteMutex via refreshQuota (does NOT hold syncMutex!)
        blockNextWrite = true;
        const holdCall = refreshService.refreshQuota();
        await holdBlockedReady;
        // T1: verifyOtp runs immediately (syncMutex is free) and queues saveState(sess-new) onto stateWriteMutex
        const switchCall = refreshService.verifyOtp('new@example.com', '654321');
        await new Promise(resolve => setTimeout(resolve, 10));
        // T2: second refreshQuota gets 401 -> calls /v1/auth/refresh (expectedSessionId = 'sess-old')
        const quotaCall = refreshService.refreshQuota();
        await refreshReady;
        // T3: resolve refresh -> passes client.ts:333 (state.tokens.sessionId is still 'sess-old') -> queues onTokensRefreshed behind verifyOtp!
        resolveRefresh(new Response(JSON.stringify({
            access_token: 'acc-stale-refreshed',
            access_expires_in: 900,
            refresh_token: 'ref-stale-refreshed',
            refresh_expires_in: 86_400,
            session_id: 'sess-old',
        }), {status: 200}));
        await new Promise(resolve => setTimeout(resolve, 10));
        // T4: release gate -> holdCall finishes, verifyOtp sets sess-new, onTokensRefreshed sees mismatch and returns null (line 432)
        releaseHoldWrite();
        await Promise.all([holdCall, switchCall, quotaCall]);
        storage.setItem = origSetItem;
        const postRefreshState = await storage.getItem<{user: {id: string}; tokens: {sessionId: string; accessToken: string}}>(FLUENTREAD_CLOUD_STATE_KEY);
        expect(postRefreshState?.user.id).toBe('u-new');
        expect(postRefreshState?.tokens.sessionId).toBe('sess-new');
        expect(postRefreshState?.tokens.accessToken).toBe('acc-new');
    });
});
