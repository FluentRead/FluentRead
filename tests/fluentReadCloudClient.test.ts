import {describe, expect, it, vi} from 'vitest';
const runtimeMocks = vi.hoisted(() => ({sendMessage: vi.fn()}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: runtimeMocks.sendMessage}}}));
import {
    createFluentReadCloudClient,
    FLUENTREAD_CLOUD_DEFAULT_API_URL,
    FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES,
    FLUENTREAD_CLOUD_MESSAGE_TYPE,
    FluentReadCloudError,
    isLoopbackCloudHost,
    normalizeCloudApiBaseUrl,
    type CloudAuthTokens,
    type CloudSyncStatusSnapshot,
    type EncryptedSlotEnvelope,
    type VaultMetaPayload,
} from '@/src/platform/fluentread-cloud';
import {createFluentReadCloudBridge, fluentReadCloudBridge} from '@/src/services/config/fluentReadCloudBridge';
import type {FluentReadCloudSyncService} from '@/src/services/config/fluentReadCloudSync';
import {createFluentReadCloudSyncHandler} from '@/src/app/background/handlers/fluentReadCloudSync';

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {'Content-Type': 'application/json', ...headers},
    });
}

const sampleMeta: VaultMetaPayload = {
    format: 'fluentread-vault-meta',
    version: 1,
    vault_id: 'vault-1',
    vault_version: 1,
    key_wrap_version: 1,
    kdf: {alg: 'PBKDF2-HMAC-SHA256', iterations: 600_000, salt_b64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='},
    wrapped_vmk: {cipher: 'AES-256-GCM', iv_b64: 'AAAAAAAAAAAAAAAA', ciphertext_b64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'},
};

const sampleEnvelope: EncryptedSlotEnvelope = {
    format: 'fluentread-e2ee-slot',
    version: 1,
    vault_id: 'vault-1',
    vault_version: 1,
    slot: 'settings',
    schema_version: 1,
    revision: 1,
    encoding: 'json',
    kdf_info: 'fluentread:e2ee:v1:slot:settings',
    hkdf_salt_b64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    cipher: 'AES-256-GCM',
    iv_b64: 'AAAAAAAAAAAAAAAA',
    ciphertext_b64: 'AAAAAAAAAAAAAAAAAAAAAA==',
};

const sampleWireQuota = {
    active_bytes: 128,
    snapshot_bytes: 64,
    total_bytes: 192,
    max_storage_bytes: 1_048_576,
    max_payload_bytes: 1_048_576,
    slot_count: 1,
    max_slots: 4,
    snapshot_count: 1,
    max_snapshots_per_slot: 5,
};

describe('fluentread-cloud HTTP client', () => {
    it('normalizes and validates API base URLs with strict HTTPS enforcement', () => {
        expect(normalizeCloudApiBaseUrl('')).toBe(FLUENTREAD_CLOUD_DEFAULT_API_URL);
        expect(normalizeCloudApiBaseUrl('  https://cloud.example.com/api/// ')).toBe('https://cloud.example.com/api');
        expect(normalizeCloudApiBaseUrl('http://localhost:8787/')).toBe('http://localhost:8787');
        expect(normalizeCloudApiBaseUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
        expect(normalizeCloudApiBaseUrl('http://[::1]:8787/')).toBe('http://[::1]:8787');
        expect(isLoopbackCloudHost('localhost')).toBe(true);
        expect(isLoopbackCloudHost('cloud.example.com')).toBe(false);

        expect(() => normalizeCloudApiBaseUrl(42)).toThrowError(expect.objectContaining({code: 'INVALID_API_URL'}));
        expect(() => normalizeCloudApiBaseUrl('not-a-url')).toThrowError(expect.objectContaining({code: 'INVALID_API_URL'}));
        expect(() => normalizeCloudApiBaseUrl('ftp://example.com')).toThrowError(expect.objectContaining({code: 'INVALID_API_URL'}));
        expect(() => normalizeCloudApiBaseUrl('https://user:pass@example.com')).toThrowError(expect.objectContaining({code: 'INVALID_API_URL'}));
        expect(() => normalizeCloudApiBaseUrl('http://cloud.example.com')).toThrowError(expect.objectContaining({code: 'INSECURE_API_URL'}));
        expect(() => normalizeCloudApiBaseUrl('http://localhost.evil.com:8787')).toThrowError(expect.objectContaining({code: 'INSECURE_API_URL'}));
    });

    it('reports a missing OTP endpoint as ENDPOINT_NOT_FOUND instead of SLOT_NOT_FOUND', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        const client = createFluentReadCloudClient({
            fetch: fetchMock,
            getBaseUrl: () => 'https://cloud.thinkstu.com',
            getTokens: () => null,
            onTokensRefreshed: () => undefined,
            onAuthInvalidated: () => undefined,
        });

        // 已下线的托管部署返回纯文本 404（无 JSON 错误体）。
        fetchMock.mockResolvedValueOnce(new Response('The deployment could not be found on Vercel.\n\nDEPLOYMENT_NOT_FOUND', {
            status: 404,
            headers: {'Content-Type': 'text/plain; charset=utf-8'},
        }));
        await expect(client.requestOtp('user@example.com', 'https://cloud.example.com/')).rejects.toMatchObject({
            code: 'ENDPOINT_NOT_FOUND',
            status: 404,
            message: '云服务接口不存在（HTTP 404），请检查服务地址是否正确。',
        });
        expect(fetchMock).toHaveBeenLastCalledWith('https://cloud.example.com/v1/auth/otp/request', expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({email: 'user@example.com'}),
            redirect: 'error',
        }));

        // FluentRead 云服务端的未知路由返回 {error:{code:'NOT_FOUND'}}，同样归为端点不存在并保留服务端说明。
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'NOT_FOUND', message: 'endpoint not found'}}, 404));
        await expect(client.requestOtp('user@example.com')).rejects.toMatchObject({
            code: 'ENDPOINT_NOT_FOUND',
            status: 404,
            message: 'endpoint not found',
        });
        expect(fetchMock).toHaveBeenLastCalledWith('https://cloud.thinkstu.com/v1/auth/otp/request', expect.anything());

        // v1.2 后端新增的访问控制与实例容量错误码透传校验
        for (const [code, status] of [
            ['ACCOUNT_SUSPENDED', 403],
            ['REGISTRATION_CLOSED', 403],
            ['EMAIL_NOT_ALLOWED', 403],
            ['REGISTRATION_LIMIT_REACHED', 503],
            ['INSTANCE_STORAGE_FULL', 507],
        ] as const) {
            fetchMock.mockResolvedValueOnce(jsonResponse({error: {code, message: `err ${code}`}}, status));
            await expect(client.requestOtp('user@example.com')).rejects.toMatchObject({code, status});
        }
    });

    it('handles health, OTP login, logout, and error responses', async () => {
        let tokens: CloudAuthTokens | null = null;
        const fetchMock = vi.fn<typeof fetch>();
        const client = createFluentReadCloudClient({
            fetch: fetchMock,
            getBaseUrl: () => 'http://127.0.0.1:8787',
            getTokens: () => tokens,
            onTokensRefreshed: next => {tokens = next;},
            onAuthInvalidated: () => {tokens = null;},
            now: () => 1_000_000,
        });

        fetchMock.mockResolvedValueOnce(jsonResponse({status: 'ok', env: 'dev'}));
        expect(await client.checkHealth()).toEqual({ok: true, env: 'dev'});
        expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('error');

        fetchMock.mockResolvedValueOnce(jsonResponse({status: 'ok'}));
        expect(await client.checkHealth('http://127.0.0.1:8788')).toEqual({ok: true, env: undefined});

        fetchMock.mockResolvedValueOnce(new Response('bad', {status: 500}));
        expect(await client.checkHealth()).toEqual({ok: false});

        fetchMock.mockResolvedValueOnce(new Response('not-json', {status: 200}));
        expect(await client.checkHealth()).toEqual({ok: false});

        fetchMock.mockResolvedValueOnce(jsonResponse({expires_in_sec: 600}, 202));
        expect(await client.requestOtp('user@example.com')).toEqual({expiresInSec: 600});

        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'RATE_LIMITED', message: 'slow down', details: {retry_after: 30}}}, 429));
        await expect(client.requestOtp('user@example.com')).rejects.toMatchObject({code: 'RATE_LIMITED', status: 429, details: {retry_after: 30}});

        fetchMock.mockResolvedValueOnce(jsonResponse({
            user: {id: 'u1', email: 'user@example.com'},
            access_token: 'acc-1',
            access_expires_in: 900,
            refresh_token: 'ref-1',
            refresh_expires_in: 86400,
            session_id: 's1',
            has_vault: false,
        }));
        const verified = await client.verifyOtp({
            email: 'user@example.com',
            code: '123456',
            deviceName: 'Chrome',
            platform: 'ext',
        });
        expect(verified.user).toEqual({id: 'u1', email: 'user@example.com'});
        expect(verified.tokens.accessToken).toBe('acc-1');
        expect(verified.hasVault).toBe(false);

        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'INVALID_OTP', message: 'wrong code'}}, 401));
        await expect(client.verifyOtp({email: 'u@e.com', code: '000000', deviceName: 'd', platform: 'p'})).rejects.toMatchObject({code: 'INVALID_OTP'});

        // Logout with no token is a no-op
        await client.logout();
        expect(fetchMock).toHaveBeenCalledTimes(8);

        // Logout with token tolerates network failure
        tokens = verified.tokens;
        fetchMock.mockRejectedValueOnce(new Error('offline'));
        await client.logout();
    });

    it('uses singleflight refresh lock for concurrent 401s and proactive expiry refresh', async () => {
        let nowMs = 1_000_000;
        let tokens: CloudAuthTokens | null = {
            accessToken: 'expired-acc',
            accessExpiresAt: nowMs + 120_000,
            refreshToken: 'ref-1',
            refreshExpiresAt: nowMs + 86_400_000,
            sessionId: 's1',
        };
        const invalidated = vi.fn();
        let refreshCalls = 0;

        const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
            const target = String(url);
            if (target.endsWith('/v1/auth/refresh')) {
                refreshCalls += 1;
                await new Promise(resolve => setTimeout(resolve, 10));
                return jsonResponse({
                    access_token: 'fresh-acc',
                    access_expires_in: 900,
                    refresh_token: 'ref-2',
                    refresh_expires_in: 86400,
                    session_id: 's1',
                });
            }
            const auth = new Headers(init?.headers).get('Authorization');
            if (auth === 'Bearer expired-acc') {
                return jsonResponse({error: {code: 'UNAUTHORIZED', message: 'expired'}}, 401);
            }
            return jsonResponse(sampleWireQuota);
        });

        const client = createFluentReadCloudClient({
            fetch: fetchMock,
            getBaseUrl: () => 'http://127.0.0.1:8787',
            getTokens: () => tokens,
            onTokensRefreshed: next => {tokens = next;},
            onAuthInvalidated: invalidated,
            now: () => nowMs,
        });

        // 3 concurrent calls all hit 401 -> only ONE /v1/auth/refresh call!
        const [q1, q2, q3] = await Promise.all([client.getQuota(), client.getQuota(), client.getQuota()]);
        expect(refreshCalls).toBe(1);
        expect(q1.totalBytes).toBe(192);
        expect(q2.totalBytes).toBe(192);
        expect(q3.totalBytes).toBe(192);
        expect(tokens?.accessToken).toBe('fresh-acc');

        // Advance time near expiry -> proactive refresh before sending request
        nowMs += 890_000;
        await client.getQuota();
        expect(refreshCalls).toBe(2);

        // Missing access token -> UNAUTHORIZED
        tokens = null;
        await expect(client.getQuota()).rejects.toMatchObject({code: 'UNAUTHORIZED'});

        // Missing refresh token on 401 -> invalidates session
        tokens = {accessToken: 'expired-acc', accessExpiresAt: nowMs + 600_000, refreshToken: '', refreshExpiresAt: nowMs + 600_000, sessionId: 's1'};
        await expect(client.getQuota()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        expect(invalidated).toHaveBeenCalledTimes(1);

        // Refresh returns 401 -> invalidates session
        tokens = {accessToken: 'expired-acc', accessExpiresAt: nowMs + 600_000, refreshToken: 'bad-ref', refreshExpiresAt: nowMs + 600_000, sessionId: 's1'};
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'expired'}}, 401));
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'revoked'}}, 401));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        expect(invalidated).toHaveBeenCalledTimes(2);

        // Retry after refresh still returns 401 -> invalidates session
        tokens = {accessToken: 'expired-acc', accessExpiresAt: nowMs + 600_000, refreshToken: 'ref-ok', refreshExpiresAt: nowMs + 600_000, sessionId: 's1'};
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'expired'}}, 401));
        fetchMock.mockResolvedValueOnce(jsonResponse({access_token: 'acc-x', access_expires_in: 900, refresh_token: 'ref-x', refresh_expires_in: 86400, session_id: 's1'}));
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'still denied'}}, 401));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        expect(invalidated).toHaveBeenCalledTimes(3);

        // Refresh returns 500 (non-401) -> does not invalidate session
        tokens = {accessToken: 'expired-acc', accessExpiresAt: nowMs + 600_000, refreshToken: 'ref-ok', refreshExpiresAt: nowMs + 600_000, sessionId: 's1'};
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'expired'}}, 401));
        fetchMock.mockResolvedValueOnce(new Response('oops', {status: 500}));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'SERVER_ERROR'});
        expect(invalidated).toHaveBeenCalledTimes(3);

        // RSEC-5: Retried 401 with INVALID_OTP (e.g. step-up deleteAccount with wrong OTP after token refresh) must NOT invalidate session
        tokens = {accessToken: 'expired-acc', accessExpiresAt: nowMs + 600_000, refreshToken: 'ref-ok', refreshExpiresAt: nowMs + 600_000, sessionId: 's1'};
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'expired'}}, 401));
        fetchMock.mockResolvedValueOnce(jsonResponse({access_token: 'acc-stepup', access_expires_in: 900, refresh_token: 'ref-stepup', refresh_expires_in: 86400, session_id: 's1'}));
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'INVALID_OTP', message: 'wrong otp'}}, 401));
        await expect(client.deleteAccount('000000')).rejects.toMatchObject({code: 'INVALID_OTP'});
        expect(invalidated).toHaveBeenCalledTimes(3);

        // RSEC-10: logout() refreshes an expired access token before revoking the session on the server
        tokens = {accessToken: 'expired-acc', accessExpiresAt: nowMs - 1_000, refreshToken: 'ref-logout', refreshExpiresAt: nowMs + 600_000, sessionId: 's1'};
        fetchMock.mockResolvedValueOnce(jsonResponse({access_token: 'acc-logout-fresh', access_expires_in: 900, refresh_token: 'ref-logout-2', refresh_expires_in: 86400, session_id: 's1'}));
        fetchMock.mockResolvedValueOnce(new Response(null, {status: 204}));
        await client.logout();
        const logoutCall = fetchMock.mock.calls.at(-1)!;
        expect(String(logoutCall[0])).toContain('/v1/auth/logout');
        expect(new Headers(logoutCall[1]?.headers).get('Authorization')).toBe('Bearer acc-logout-fresh');
    });

    it('covers vault meta, slots, delete, reset, and HTTP status error mappings', async () => {
        const tokens: CloudAuthTokens = {
            accessToken: 'tok',
            accessExpiresAt: Date.now() + 600_000,
            refreshToken: 'ref',
            refreshExpiresAt: Date.now() + 86_400_000,
            sessionId: 's1',
        };
        const fetchMock = vi.fn<typeof fetch>();
        const client = createFluentReadCloudClient({
            fetch: fetchMock,
            getBaseUrl: () => 'http://127.0.0.1:8787',
            getTokens: () => tokens,
            onTokensRefreshed: () => undefined,
            onAuthInvalidated: () => undefined,
        });

        fetchMock.mockResolvedValueOnce(jsonResponse(sampleMeta, 200, {ETag: '"vv-1-kw-1"'}));
        expect((await client.getVaultMeta()).etag).toBe('"vv-1-kw-1"');

        fetchMock.mockResolvedValueOnce(jsonResponse(sampleMeta, 200));
        expect((await client.getVaultMeta()).etag).toBe('"vv-1-kw-1"');

        fetchMock.mockResolvedValueOnce(jsonResponse(sampleMeta, 201, {ETag: '"vv-1-kw-1"'}));
        expect((await client.putVaultMeta(sampleMeta, {ifNoneMatch: '*'})).meta.vault_id).toBe('vault-1');

        fetchMock.mockResolvedValueOnce(jsonResponse(sampleMeta, 200));
        expect((await client.putVaultMeta(sampleMeta, {ifMatch: '"vv-1-kw-1"'})).etag).toBe('"vv-1-kw-1"');

        fetchMock.mockResolvedValueOnce(jsonResponse({expires_in_sec: 600}, 202));
        expect(await client.requestStepUpOtp('vault_reset')).toEqual({expiresInSec: 600});
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'RATE_LIMITED', message: 'slow'}}, 429));
        await expect(client.requestStepUpOtp('account_delete')).rejects.toMatchObject({code: 'RATE_LIMITED'});

        fetchMock.mockResolvedValueOnce(jsonResponse({next_vault_version: 2}));
        expect(await client.resetVault(1, '123456')).toEqual({nextVaultVersion: 2});

        fetchMock.mockResolvedValueOnce(new Response(null, {status: 204}));
        await client.deleteAccount('654321');
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'INVALID_OTP', message: 'bad otp'}}, 401));
        await expect(client.deleteAccount('000000')).rejects.toMatchObject({code: 'INVALID_OTP'});

        // Malformed vault meta from server is rejected via parseVaultMetaPayload
        fetchMock.mockResolvedValueOnce(jsonResponse({...sampleMeta, kdf: {...sampleMeta.kdf, iterations: 100}}, 200));
        await expect(client.getVaultMeta()).rejects.toMatchObject({code: 'UNSUPPORTED_ENVELOPE'});

        // Response size cap (Content-Length valid & oversized, streaming body overflow + failing cancel, and body-less text() fallback)
        const quotaBody = JSON.stringify(sampleWireQuota);
        fetchMock.mockResolvedValueOnce(new Response(quotaBody, {
            status: 200,
            headers: {'Content-Type': 'application/json', 'Content-Length': String(quotaBody.length)},
        }));
        expect((await client.getQuota()).totalBytes).toBe(192);

        fetchMock.mockResolvedValueOnce(new Response('{}', {
            status: 200,
            headers: {'Content-Length': String(FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES + 1)},
        }));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});

        // Hung 200 stream body times out via readResponseTextBounded timeoutMs
        const shortTimeoutClient = createFluentReadCloudClient({
            fetch: async () => new Response(new ReadableStream<Uint8Array>({start() {}}), {status: 200}),
            getBaseUrl: () => 'http://127.0.0.1:8787',
            getTokens: () => tokens,
            onTokensRefreshed: () => undefined,
            onAuthInvalidated: () => undefined,
            timeoutMs: 30,
        });
        await expect(shortTimeoutClient.getQuota()).rejects.toMatchObject({code: 'NETWORK_ERROR'});

        const hugeStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES + 16));
                controller.close();
            },
            cancel() {
                throw new Error('cancel error ignored');
            },
        });
        fetchMock.mockResolvedValueOnce(new Response(hugeStream, {status: 200}));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});

        const bodylessOversized = {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: null,
            text: async () => 'x'.repeat(FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES + 1),
        } as unknown as Response;
        fetchMock.mockResolvedValueOnce(bodylessOversized);
        await expect(client.getQuota()).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});

        const bodylessValid = {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: null,
            text: async () => JSON.stringify(sampleWireQuota),
        } as unknown as Response;
        fetchMock.mockResolvedValueOnce(bodylessValid);
        expect((await client.getQuota()).totalBytes).toBe(192);

        // getSlot: 304, 404 SLOT_NOT_FOUND, 404 VAULT_NOT_INITIALIZED, 200 with headers, 200 without headers
        fetchMock.mockResolvedValueOnce(new Response(null, {status: 304}));
        expect(await client.getSlot('settings', '"etag-1"')).toEqual({status: 'not-modified'});

        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'SLOT_NOT_FOUND', message: 'missing'}}, 404));
        expect(await client.getSlot('settings')).toEqual({status: 'not-found'});

        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'VAULT_NOT_INITIALIZED', message: 'no vault'}}, 404));
        await expect(client.getSlot('settings')).rejects.toMatchObject({code: 'VAULT_NOT_INITIALIZED'});

        // 无服务端错误码的裸 404（如错误服务地址）不得被当作空槽位，避免误判为可初始化上传。
        fetchMock.mockResolvedValueOnce(new Response('Not Found', {status: 404}));
        await expect(client.getSlot('settings')).rejects.toMatchObject({code: 'ENDPOINT_NOT_FOUND', status: 404});

        fetchMock.mockResolvedValueOnce(jsonResponse(sampleEnvelope, 200, {ETag: '"e1"', 'X-Vault-Version': '1', 'X-Vault-Revision': '1'}));
        expect(await client.getSlot('settings')).toMatchObject({status: 'ok', etag: '"e1"', vaultVersion: 1, revision: 1});

        fetchMock.mockResolvedValueOnce(jsonResponse(sampleEnvelope, 200));
        expect(await client.getSlot('settings')).toMatchObject({status: 'ok', etag: '', vaultVersion: 1, revision: 1});

        // putSlot with If-None-Match and If-Match + Idempotency-Key
        fetchMock.mockResolvedValueOnce(jsonResponse({
            slot: 'settings',
            vault_version: 1,
            revision: 1,
            etag: '"e1"',
            byte_size: 128,
            updated_at: '2026-12-08T00:00:00Z',
            quota: sampleWireQuota,
        }, 201, {ETag: '"e1"'}));
        const putRes = await client.putSlot('settings', {
            envelope: sampleEnvelope,
            vaultVersion: 1,
            ifNoneMatch: '*',
            idempotencyKey: 'idem-1',
        });
        expect(putRes.etag).toBe('"e1"');

        fetchMock.mockResolvedValueOnce(jsonResponse({
            slot: 'settings',
            vault_version: 1,
            revision: 2,
            etag: '"e2"',
            byte_size: 128,
            updated_at: '2026-12-08T00:00:01Z',
            quota: sampleWireQuota,
        }, 200));
        const putRes2 = await client.putSlot('settings', {
            envelope: sampleEnvelope,
            vaultVersion: 1,
            ifMatch: '"e1"',
        });
        expect(putRes2.etag).toBe('"e2"');

        // deleteSlot success & error
        fetchMock.mockResolvedValueOnce(new Response(null, {status: 204}));
        await client.deleteSlot('settings', '"e2"');

        // Status fallback error mappings without JSON body
        const statusCases: Array<[number, string]> = [
            [400, 'INVALID_INPUT'],
            [401, 'UNAUTHORIZED'],
            [404, 'ENDPOINT_NOT_FOUND'],
            [409, 'VAULT_VERSION_MISMATCH'],
            [412, 'PRECONDITION_FAILED'],
            [413, 'PAYLOAD_TOO_LARGE'],
            [429, 'RATE_LIMITED'],
            [507, 'QUOTA_EXCEEDED'],
            [502, 'SERVER_ERROR'],
        ];
        for (const [status, expectedCode] of statusCases) {
            if (status === 401) {
                fetchMock.mockResolvedValueOnce(new Response('', {status: 401}));
                await expect(client.requestOtp('u@example.com')).rejects.toMatchObject({code: expectedCode});
                continue;
            }
            fetchMock.mockResolvedValueOnce(new Response('', {status}));
            await expect(client.deleteSlot('settings', '"e2"')).rejects.toMatchObject({code: expectedCode});
        }

        // Non-JSON 200 response -> SERVER_ERROR
        fetchMock.mockResolvedValueOnce(new Response('not-json', {status: 200}));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'SERVER_ERROR'});

        // Network failure -> NETWORK_ERROR
        fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'NETWORK_ERROR'});

        // Error with error body without details/message
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNKNOWN_CUSTOM', message: ''}}, 500));
        await expect(client.putVaultMeta(sampleMeta, {})).rejects.toMatchObject({code: 'SERVER_ERROR'});
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'QUOTA_EXCEEDED', message: 'full'}}, 507));
        await expect(client.putSlot('settings', {envelope: sampleEnvelope, vaultVersion: 1})).rejects.toMatchObject({code: 'QUOTA_EXCEEDED'});
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'VAULT_VERSION_MISMATCH', message: 'stale'}}, 409));
        await expect(client.resetVault(1, '123456')).rejects.toMatchObject({code: 'VAULT_VERSION_MISMATCH'});
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'VAULT_NOT_INITIALIZED', message: 'none'}}, 404));
        await expect(client.getVaultMeta()).rejects.toMatchObject({code: 'VAULT_NOT_INITIALIZED'});
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'SERVER_ERROR', message: 'boom'}}, 500));
        await expect(client.getSlot('settings')).rejects.toMatchObject({code: 'SERVER_ERROR'});
    });
});

describe('fluentReadCloudBridge & background handler', () => {
    const sampleStatus: CloudSyncStatusSnapshot = {
        authState: 'unlocked',
        syncState: 'synced',
        apiBaseUrl: 'http://127.0.0.1:8787',
        user: {id: 'u1', email: 'a@b.com'},
        vaultId: 'v1',
        vaultVersion: 1,
        keyWrapVersion: 1,
        hasVault: true,
        unlocked: true,
        retentionMode: 'device',
        preferences: {
            autoSyncEnabled: false,
            autoSyncIntervalMinutes: 15,
            includeCredentials: false,
            syncVocabulary: false,
            includeVocabularyContext: false,
        },
        lastSyncedAt: 1000,
        lastError: null,
        quota: null,
        slots: {},
        conflicts: [],
    };

    function createMockService(): FluentReadCloudSyncService {
        return {
            getStatus: vi.fn(async () => sampleStatus),
            refreshQuota: vi.fn(async () => sampleStatus),
            checkHealth: vi.fn(async () => ({ok: true, env: 'dev'})),
            requestOtp: vi.fn(async () => ({expiresInSec: 600})),
            verifyOtp: vi.fn(async () => sampleStatus),
            requestStepUpOtp: vi.fn(async () => ({expiresInSec: 600})),
            logout: vi.fn(async () => sampleStatus),
            setupVault: vi.fn(async () => sampleStatus),
            unlockVault: vi.fn(async () => sampleStatus),
            syncNow: vi.fn(async () => sampleStatus),
            resolveConflict: vi.fn(async () => sampleStatus),
            rotatePassphrase: vi.fn(async () => sampleStatus),
            resetVault: vi.fn(async () => sampleStatus),
            deleteAccount: vi.fn(async () => sampleStatus),
            lockDevice: vi.fn(async () => sampleStatus),
            updatePreferences: vi.fn(async () => sampleStatus),
            installAutoSync: vi.fn(async () => undefined),
            runAutoSync: vi.fn(async () => true),
        };
    }

    it('round-trips all bridge methods through the trusted background handler', async () => {
        const service = createMockService();
        const handler = createFluentReadCloudSyncHandler(service, () => true);
        const bridge = createFluentReadCloudBridge({
            sendMessage: async msg => handler.handle(msg, {sender: {id: 'ext', url: 'chrome-extension://ext/options.html'}}),
        });

        expect(await bridge.getStatus()).toEqual(sampleStatus);
        expect(await bridge.refreshQuota()).toEqual(sampleStatus);
        expect(await bridge.checkHealth()).toEqual({ok: true, env: 'dev'});
        expect(await bridge.checkHealth('http://127.0.0.1:8788')).toEqual({ok: true, env: 'dev'});
        expect(await bridge.requestOtp('a@b.com')).toEqual({expiresInSec: 600});
        expect(await bridge.requestOtp('a@b.com', 'http://127.0.0.1:8788')).toEqual({expiresInSec: 600});
        expect(await bridge.verifyOtp('a@b.com', '123456')).toEqual(sampleStatus);
        expect(await bridge.verifyOtp('a@b.com', '123456', 'http://127.0.0.1:8788')).toEqual(sampleStatus);
        expect(await bridge.requestStepUpOtp('vault_reset')).toEqual({expiresInSec: 600});
        expect(await bridge.logout()).toEqual(sampleStatus);
        expect(await bridge.setupVault('passphrase-1234', 'device')).toEqual(sampleStatus);
        expect(await bridge.unlockVault('passphrase-1234')).toEqual(sampleStatus);
        expect(await bridge.unlockVault('passphrase-1234', 'session')).toEqual(sampleStatus);
        expect(await bridge.syncNow()).toEqual(sampleStatus);
        expect(await bridge.syncNow('passphrase-1234')).toEqual(sampleStatus);
        expect(await bridge.resolveConflict('merge')).toEqual(sampleStatus);
        expect(await bridge.resolveConflict('use-cloud', 'passphrase-1234')).toEqual(sampleStatus);
        expect(await bridge.rotatePassphrase('old-passphrase-1', 'new-passphrase-2')).toEqual(sampleStatus);
        expect(await bridge.rotatePassphrase('old-passphrase-1', 'new-passphrase-2', 'none')).toEqual(sampleStatus);
        expect(await bridge.resetVault('RESET', '123456')).toEqual(sampleStatus);
        expect(await bridge.deleteAccount('DELETE', '654321')).toEqual(sampleStatus);
        expect(await bridge.lockDevice()).toEqual(sampleStatus);
        expect(await bridge.updatePreferences({autoSyncEnabled: false})).toEqual(sampleStatus);

        runtimeMocks.sendMessage.mockResolvedValueOnce({success: true, data: sampleStatus});
        expect(await fluentReadCloudBridge.getStatus()).toEqual(sampleStatus);
    });

    it('enforces trusted sender, parameter validation, and structured error mapping', async () => {
        const service = createMockService();
        const untrustedHandler = createFluentReadCloudSyncHandler(service, () => false);
        const untrustedBridge = createFluentReadCloudBridge({
            sendMessage: async msg => untrustedHandler.handle(msg, {sender: {id: 'other'}}),
        });
        await expect(untrustedBridge.getStatus()).rejects.toMatchObject({code: 'UNAUTHORIZED'});

        const handler = createFluentReadCloudSyncHandler(service, () => true);
        const sendRaw = (msg: Record<string, unknown>) =>
            handler.handle(msg as never, {sender: {id: 'ext'}});

        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'unknown'})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'checkHealth', apiBaseUrl: 123})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'requestOtp', email: 123})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'setupVault', passphrase: 'a'.repeat(12), retentionMode: 'bad'})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'unlockVault', passphrase: 'a'.repeat(12), retentionMode: 'bad'})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'resolveConflict', strategy: 'bad'})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'rotatePassphrase', currentPassphrase: 'a'.repeat(12), newPassphrase: 'b'.repeat(12), retentionMode: 'bad'})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'requestStepUpOtp', purpose: 'bad'})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'resetVault', confirmText: 'RESET'})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'deleteAccount', confirmText: 'DELETE'})).toMatchObject({success: false, code: 'INVALID_INPUT'});
        expect(await sendRaw({type: FLUENTREAD_CLOUD_MESSAGE_TYPE, action: 'updatePreferences', preferences: []})).toMatchObject({success: false, code: 'INVALID_INPUT'});

        // Known FluentReadCloudError preserves code & details
        vi.mocked(service.syncNow).mockRejectedValueOnce(new FluentReadCloudError('QUOTA_EXCEEDED', 'quota full', {details: {used: 100}}));
        const bridge = createFluentReadCloudBridge({
            sendMessage: async msg => handler.handle(msg, {sender: {id: 'ext'}}),
        });
        await expect(bridge.syncNow()).rejects.toMatchObject({code: 'QUOTA_EXCEEDED', details: {used: 100}});

        // Unknown error sanitized to SERVER_ERROR
        vi.mocked(service.lockDevice).mockRejectedValueOnce(new Error('raw internal stack'));
        await expect(bridge.lockDevice()).rejects.toMatchObject({code: 'SERVER_ERROR'});

        // Transport failure -> UNAVAILABLE; empty failure response -> SERVER_ERROR fallback
        const failingBridge = createFluentReadCloudBridge({
            sendMessage: async () => {throw new Error('disconnected');},
        });
        await expect(failingBridge.getStatus()).rejects.toMatchObject({code: 'UNAVAILABLE'});

        const emptyResponseBridge = createFluentReadCloudBridge({
            sendMessage: async () => undefined,
        });
        await expect(emptyResponseBridge.getStatus()).rejects.toMatchObject({code: 'SERVER_ERROR'});
    });

    it('enforces request timeout, cancels oversized bodies non-blockingly, and guards session changes during refresh', async () => {
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
        try {
            let capturedSignal: AbortSignal | undefined;
            const hangingClient = createFluentReadCloudClient({
                fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
                    capturedSignal = init?.signal ?? undefined;
                    capturedSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {once: true});
                }),
                getBaseUrl: () => 'http://127.0.0.1:8787',
                getTokens: () => null,
                onTokensRefreshed: () => undefined,
                onAuthInvalidated: () => undefined,
                timeoutMs: 25,
            });
            const healthPromise = hangingClient.requestOtp('timeout@example.com');
            const assertion = expect(healthPromise).rejects.toMatchObject({
                code: 'NETWORK_ERROR',
                message: expect.stringContaining('超时'),
            });
            await vi.advanceTimersByTimeAsync(25);
            await assertion;
            expect(capturedSignal?.aborted).toBe(true);
        } finally {
            vi.useRealTimers();
        }

        // Content-Length 超限应在抛错前取消未读响应体；chunked 超限不等待挂起的 reader.cancel()
        let contentLengthCancelled = false;
        let chunkedCancelCalled = false;
        const fetchMock = vi.fn<typeof fetch>();
        let tokens: CloudAuthTokens | null = {
            accessToken: 'acc-1',
            accessExpiresAt: 10_000_000,
            refreshToken: 'ref-1',
            refreshExpiresAt: 20_000_000,
            sessionId: 'sess-1',
        };
        const onTokensRefreshed = vi.fn((next: CloudAuthTokens) => { tokens = next; });
        const onAuthInvalidated = vi.fn(() => { tokens = null; });
        const client = createFluentReadCloudClient({
            fetch: fetchMock,
            getBaseUrl: () => 'http://127.0.0.1:8787',
            getTokens: () => tokens,
            onTokensRefreshed,
            onAuthInvalidated,
            now: () => 1_000_000,
        });

        const declaredStream = new ReadableStream<Uint8Array>({
            cancel() { contentLengthCancelled = true; },
        });
        fetchMock.mockResolvedValueOnce(new Response(declaredStream, {
            status: 200,
            headers: {'Content-Length': String(FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES + 1)},
        }));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});
        expect(contentLengthCancelled).toBe(true);

        const hangingCancelStream = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(new Uint8Array(FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES + 1));
            },
            cancel() {
                chunkedCancelCalled = true;
                return new Promise(() => undefined);
            },
        });
        fetchMock.mockResolvedValueOnce(new Response(hangingCancelStream, {status: 200}));
        await expect(client.getQuota()).rejects.toMatchObject({code: 'PAYLOAD_TOO_LARGE'});
        expect(chunkedCancelCalled).toBe(true);

        // 刷新返回 401 时若会话已被切换，不得调用 onAuthInvalidated 误清当前新会话
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'expired'}}, 401));
        fetchMock.mockImplementationOnce(async () => {
            tokens = {...tokens!, sessionId: 'sess-2', accessToken: 'acc-2'};
            return jsonResponse({error: {code: 'UNAUTHORIZED', message: 'old revoked'}}, 401);
        });
        await expect(client.getQuota()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        expect(onAuthInvalidated).not.toHaveBeenCalled();

        // 刷新成功返回时若会话已退出或切换，不得调用 onTokensRefreshed 回写旧会话
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'expired'}}, 401));
        fetchMock.mockImplementationOnce(async () => {
            tokens = null;
            return jsonResponse({
                access_token: 'acc-stale',
                access_expires_in: 900,
                refresh_token: 'ref-stale',
                refresh_expires_in: 86_400,
                session_id: 'sess-2',
            });
        });
        await expect(client.getQuota()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        expect(onTokensRefreshed).not.toHaveBeenCalled();

        // 刷新成功后重试仍 401，但会话在重试途中已切换时不得误清当前新会话
        tokens = {
            accessToken: 'acc-old',
            accessExpiresAt: 10_000_000,
            refreshToken: 'ref-old',
            refreshExpiresAt: 20_000_000,
            sessionId: 'sess-3',
        };
        fetchMock.mockResolvedValueOnce(jsonResponse({error: {code: 'UNAUTHORIZED', message: 'expired'}}, 401));
        fetchMock.mockResolvedValueOnce(jsonResponse({
            access_token: 'acc-refreshed',
            access_expires_in: 900,
            refresh_token: 'ref-refreshed',
            refresh_expires_in: 86_400,
            session_id: 'sess-3',
        }));
        fetchMock.mockImplementationOnce(async () => {
            tokens = {...tokens!, sessionId: 'sess-4', accessToken: 'acc-new'};
            return jsonResponse({error: {code: 'UNAUTHORIZED', message: 'stale retry 401'}}, 401);
        });
        await expect(client.getQuota()).rejects.toMatchObject({code: 'UNAUTHORIZED'});
        expect(onAuthInvalidated).not.toHaveBeenCalled();
    });

    it('cancels the discarded 401 response body before retrying after token refresh', async () => {
        let cancelCalled = 0;
        const firstResponse = new Response(JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'expired'}}), {
            status: 401,
            headers: {'content-type': 'application/json'},
        });
        const origClone = firstResponse.clone.bind(firstResponse);
        vi.spyOn(firstResponse, 'clone').mockImplementation(() => {
            const cloned = origClone();
            // Response.clone() replaces firstResponse.body with a tee branch; spy on the post-clone branch.
            const postCloneBody = firstResponse.body!;
            const origCancel = postCloneBody.cancel.bind(postCloneBody);
            vi.spyOn(postCloneBody, 'cancel').mockImplementation(async (reason) => {
                cancelCalled += 1;
                return origCancel(reason);
            });
            return cloned;
        });
        let tokens: CloudAuthTokens | null = {
            accessToken: 'acc-1',
            accessExpiresAt: 10_000_000,
            refreshToken: 'ref-1',
            refreshExpiresAt: 20_000_000,
            sessionId: 'sess-1',
        };
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(firstResponse)
            .mockResolvedValueOnce(jsonResponse({
                access_token: 'acc-2',
                access_expires_in: 900,
                refresh_token: 'ref-2',
                refresh_expires_in: 86_400,
                session_id: 'sess-1',
            }))
            .mockResolvedValueOnce(jsonResponse(sampleWireQuota));
        const client = createFluentReadCloudClient({
            fetch: fetchMock,
            getBaseUrl: () => 'http://127.0.0.1:8787',
            getTokens: () => tokens,
            onTokensRefreshed: (next) => { tokens = next; },
            onAuthInvalidated: () => { tokens = null; },
            now: () => 1_000_000,
        });
        await expect(client.getQuota()).resolves.toMatchObject({totalBytes: 192});
        expect(cancelCalled).toBe(1);
    });

    it('preserves AbortError when caller signal cancels checkHealth', async () => {
        const controller = new AbortController();
        const reason = new DOMException('cancelled by caller', 'AbortError');
        const client = createFluentReadCloudClient({
            fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(reason), {once: true});
            }),
            getBaseUrl: () => 'http://127.0.0.1:8787',
            getTokens: () => null,
            onTokensRefreshed: () => undefined,
            onAuthInvalidated: () => undefined,
        });
        const pending = client.checkHealth(undefined, controller.signal);
        controller.abort(reason);
        await expect(pending).rejects.toBe(reason);
    });
});
