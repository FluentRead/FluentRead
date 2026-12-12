/**
 * @file tests/pkceSession.test.ts
 * 文件职责：验证共享 OAuth 2.0 Authorization Code + S256 PKCE 与短期会话令牌仓库的安全性、异常恢复与全分支行为。
 * 主要内容：覆盖 HTTPS 回调校验、PKCE 挑战生成、拒绝 offline_access/client_secret、回调 state/error/code 严格校验、令牌换取限流与流取消、browser.storage.session 持久化/过期/降级及 AbortSignal 迟到弹窗隔离。
 * 模块边界：纯单元测试，不访问真实 OAuth 服务器或浏览器扩展 API。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    buildPkceAuthorizationUrl,
    computeSafeTokenExpiry,
    createPkceOAuthClient,
    createPkceSessionStore,
    encodeBase64Url,
    exchangePkceAuthorizationCode,
    generateOAuthState,
    generatePkcePair,
    isValidHttpsRedirectUri,
    parsePkceCallbackUrl,
    PkceOAuthError,
    validateHttpsRedirectUri,
    type PkceOAuthIdentity,
    type PkceSessionStorage,
} from '@/src/platform/oauth/pkceSession';

function createMemorySessionStorage(): PkceSessionStorage & {map: Map<string, unknown>} {
    const map = new Map<string, unknown>();
    return {
        map,
        async get(key) {return map.has(key) ? {[key]: structuredClone(map.get(key))} : {};},
        async set(items) {for (const [k, v] of Object.entries(items)) map.set(k, structuredClone(v));},
        async remove(key) {map.delete(key);},
    };
}

describe('Shared OAuth 2.0 S256 PKCE & Session Token Helper', () => {
    it('generates RFC 7636 S256 PKCE pairs and cryptographic state without padding', async () => {
        expect(encodeBase64Url(new Uint8Array([251, 255, 254]))).toBe('-__-');
        const state1 = generateOAuthState();
        const state2 = generateOAuthState();
        expect(state1).toMatch(/^[A-Za-z0-9_-]{32}$/u);
        expect(state1).not.toBe(state2);

        const pair = await generatePkcePair();
        expect(pair.method).toBe('S256');
        expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/u);
        const expectedDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair.verifier));
        expect(pair.challenge).toBe(encodeBase64Url(new Uint8Array(expectedDigest)));
    });

    it('strictly validates HTTPS redirect URIs and rejects unsafe authorization params', () => {
        expect(isValidHttpsRedirectUri('https://ext.chromiumapp.org/onedrive')).toBe(true);
        expect(validateHttpsRedirectUri('https://ext.chromiumapp.org/dropbox').pathname).toBe('/dropbox');
        for (const bad of [
            'not-a-url',
            'http://ext.chromiumapp.org/onedrive',
            'https://user:pass@ext.chromiumapp.org/onedrive',
            'https://user@ext.chromiumapp.org/onedrive',
            'https://:pass@ext.chromiumapp.org/onedrive',
            'https://ext.chromiumapp.org/onedrive?x=1',
            'https://ext.chromiumapp.org/onedrive#frag',
        ]) {
            expect(isValidHttpsRedirectUri(bad)).toBe(false);
            expect(() => validateHttpsRedirectUri(bad)).toThrow(PkceOAuthError);
        }

        const built = new URL(buildPkceAuthorizationUrl({
            authorizeEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
            clientId: 'pub-client',
            redirectUri: 'https://ext.chromiumapp.org/onedrive',
            scopes: ['Files.ReadWrite.AppFolder', 'User.Read'],
            state: 'st-1',
            codeChallenge: 'ch-1',
            extraParams: {prompt: 'select_account', response_mode: 'query'},
        }));
        expect(built.searchParams.get('response_type')).toBe('code');
        expect(built.searchParams.get('code_challenge_method')).toBe('S256');
        expect(built.searchParams.get('prompt')).toBe('select_account');

        expect(() => buildPkceAuthorizationUrl({
            authorizeEndpoint: 'https://auth.example.test/authorize',
            clientId: 'pub-client',
            redirectUri: 'https://ext.chromiumapp.org/cb',
            scopes: ['Files.ReadWrite.AppFolder', 'offline_access'],
            state: 'st',
            codeChallenge: 'ch',
        })).toThrow(/offline_access/u);

        expect(() => buildPkceAuthorizationUrl({
            authorizeEndpoint: 'https://auth.example.test/authorize',
            clientId: 'pub-client',
            redirectUri: 'https://ext.chromiumapp.org/cb',
            scopes: ['files.content.write'],
            state: 'st',
            codeChallenge: 'ch',
            extraParams: {client_secret: 'nope'},
        })).toThrow(/client_secret/u);

        expect(() => buildPkceAuthorizationUrl({
            authorizeEndpoint: 'https://auth.example.test/authorize',
            clientId: 'pub-client',
            redirectUri: 'https://ext.chromiumapp.org/cb',
            scopes: ['files.content.write'],
            state: 'st',
            codeChallenge: 'ch',
            extraParams: {token_access_type: 'offline'},
        })).toThrow(/离线刷新/u);
    });

    it('strictly validates OAuth callback URLs, state, errors, and code constraints', () => {
        const expected = 'https://ext.chromiumapp.org/onedrive';
        expect(parsePkceCallbackUrl(`${expected}?state=good&code=abc123`, expected, 'good')).toEqual({code: 'abc123'});

        for (const bad of [
            'not-a-url',
            'https://evil.example.test/onedrive?state=good&code=abc',
            'https://ext.chromiumapp.org/other?state=good&code=abc',
            'https://u@ext.chromiumapp.org/onedrive?state=good&code=abc',
            'https://:p@ext.chromiumapp.org/onedrive?state=good&code=abc',
            `${expected}?state=good&code=abc#hash`,
            `${expected}?state=wrong&code=abc`,
            `${expected}?state=good&state=good&code=abc`,
            `${expected}?state=good`,
            `${expected}?state=good&code=a&code=b`,
            `${expected}?state=good&code=${'a'.repeat(2049)}`,
        ]) {
            expect(() => parsePkceCallbackUrl(bad, expected, 'good')).toThrow(PkceOAuthError);
        }

        expect(() => parsePkceCallbackUrl(`${expected}?state=good&error=access_denied`, expected, 'good'))
            .toThrow(expect.objectContaining({code: 'denied'}));
        expect(() => parsePkceCallbackUrl(`${expected}?state=good&error=login_required`, expected, 'good'))
            .toThrow(expect.objectContaining({code: 'canceled'}));
    });

    it('exchanges PKCE code with hardened fetch flags, strips refresh_token, enforces size cap, and handles errors', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            access_token: 'short-tok',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'Files.ReadWrite.AppFolder',
            refresh_token: 'must-be-ignored',
        }), {status: 200}));

        const token = await exchangePkceAuthorizationCode({
            fetch: fetchMock,
            tokenEndpoint: 'https://auth.example.test/token',
            clientId: 'pub-client',
            code: 'auth-code',
            codeVerifier: 'verifier-123',
            redirectUri: 'https://ext.chromiumapp.org/cb',
        });
        expect(token).toEqual({accessToken: 'short-tok', expiresIn: 3600, scope: 'Files.ReadWrite.AppFolder'});
        expect('refresh_token' in token).toBe(false);
        const [, init] = fetchMock.mock.calls[0]!;
        expect(init).toMatchObject({
            method: 'POST',
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
        });
        expect(String(init?.body)).not.toContain('client_secret');
        expect(String(init?.body)).toContain('code_verifier=verifier-123');

        // Response without body stream (e.g. minimal mock Response) works and enforces size limit
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            body: null,
            bodyUsed: false,
            text: async () => JSON.stringify({access_token: 'tok2', token_type: 'bearer', expires_in: 600}),
        } as unknown as Response);
        expect(await exchangePkceAuthorizationCode({
            fetch: fetchMock,
            tokenEndpoint: 'https://auth.example.test/token',
            clientId: 'pub-client',
            code: 'c',
            codeVerifier: 'v',
            redirectUri: 'https://ext.chromiumapp.org/cb',
        })).toEqual({accessToken: 'tok2', expiresIn: 600, scope: ''});

        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            body: null,
            bodyUsed: false,
            text: async () => 'x'.repeat(65 * 1024),
        } as unknown as Response);
        await expect(exchangePkceAuthorizationCode({
            fetch: fetchMock,
            tokenEndpoint: 'https://auth.example.test/token',
            clientId: 'pub-client',
            code: 'c',
            codeVerifier: 'v',
            redirectUri: 'https://ext.chromiumapp.org/cb',
        })).rejects.toMatchObject({code: 'invalid-token'});

        // Oversized streaming body cancels reader cleanly
        const bigStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(40 * 1024));
                controller.enqueue(new Uint8Array(40 * 1024));
                controller.close();
            },
        });
        fetchMock.mockResolvedValueOnce(new Response(bigStream, {status: 200}));
        await expect(exchangePkceAuthorizationCode({
            fetch: fetchMock,
            tokenEndpoint: 'https://auth.example.test/token',
            clientId: 'pub-client',
            code: 'c',
            codeVerifier: 'v',
            redirectUri: 'https://ext.chromiumapp.org/cb',
        })).rejects.toMatchObject({code: 'invalid-token'});

        // HTTP 401 -> expired, HTTP 400 -> token-exchange, malformed JSON / invalid fields -> invalid-token
        fetchMock.mockResolvedValueOnce(new Response('unauth', {status: 401}));
        await expect(exchangePkceAuthorizationCode({
            fetch: fetchMock, tokenEndpoint: 'https://auth.example.test/token', clientId: 'c', code: 'c', codeVerifier: 'v', redirectUri: 'https://ext.chromiumapp.org/cb',
        })).rejects.toMatchObject({code: 'expired', status: 401});

        fetchMock.mockResolvedValueOnce(new Response('bad', {status: 400}));
        await expect(exchangePkceAuthorizationCode({
            fetch: fetchMock, tokenEndpoint: 'https://auth.example.test/token', clientId: 'c', code: 'c', codeVerifier: 'v', redirectUri: 'https://ext.chromiumapp.org/cb',
        })).rejects.toMatchObject({code: 'token-exchange', status: 400});

        fetchMock.mockResolvedValueOnce(new Response('{broken', {status: 200}));
        await expect(exchangePkceAuthorizationCode({
            fetch: fetchMock, tokenEndpoint: 'https://auth.example.test/token', clientId: 'c', code: 'c', codeVerifier: 'v', redirectUri: 'https://ext.chromiumapp.org/cb',
        })).rejects.toMatchObject({code: 'invalid-token'});

        for (const payload of [null, [], {access_token: '', token_type: 'Bearer', expires_in: 10}, {access_token: 'a', token_type: 'MAC', expires_in: 10}, {access_token: 'a', token_type: 'Bearer', expires_in: 0}, {access_token: 'a', token_type: 'Bearer', expires_in: 999_999}]) {
            fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(payload), {status: 200}));
            await expect(exchangePkceAuthorizationCode({
                fetch: fetchMock, tokenEndpoint: 'https://auth.example.test/token', clientId: 'c', code: 'c', codeVerifier: 'v', redirectUri: 'https://ext.chromiumapp.org/cb',
            })).rejects.toMatchObject({code: 'invalid-token'});
        }

        // Network failure & caller abort propagation
        fetchMock.mockRejectedValueOnce(new TypeError('offline'));
        await expect(exchangePkceAuthorizationCode({
            fetch: fetchMock, tokenEndpoint: 'https://auth.example.test/token', clientId: 'c', code: 'c', codeVerifier: 'v', redirectUri: 'https://ext.chromiumapp.org/cb',
        })).rejects.toMatchObject({code: 'network'});

        const controller = new AbortController();
        fetchMock.mockImplementationOnce(async () => {
            controller.abort(new Error('user canceled'));
            throw new Error('aborted');
        });
        await expect(exchangePkceAuthorizationCode({
            fetch: fetchMock, tokenEndpoint: 'https://auth.example.test/token', clientId: 'c', code: 'c', codeVerifier: 'v', redirectUri: 'https://ext.chromiumapp.org/cb', signal: controller.signal,
        })).rejects.toThrow('user canceled');
    });

    it('persists short-lived tokens in browser.storage.session, enforces expiry/prefix, and cleans up safely', async () => {
        let clock = 10_000;
        const storage = createMemorySessionStorage();
        const store = createPkceSessionStore({
            sessionKey: 'fluentread:test-session',
            accountIdPrefix: 'onedrive:',
            sessionStorage: storage,
            now: () => clock,
            maxSessionLifetimeMs: 600_000,
        });

        expect(computeSafeTokenExpiry(10_000, 3600, 600_000)).toBe(10_000 + 600_000);
        expect(computeSafeTokenExpiry(10_000, 600, 600_000)).toBe(10_000 + 540_000);
        expect(computeSafeTokenExpiry(10_000, 2, 600_000)).toBe(10_000 + 1_500);

        expect(await store.read()).toBeNull();
        const saved = await store.write({token: 'tok-a', expiresAt: clock + 9_999_999, account: {id: 'onedrive:u1', email: 'u1@test'}});
        expect(saved.expiresAt).toBe(clock + 600_000);
        expect(await store.read()).toEqual(saved);

        // Fresh store instance (MV3 service worker restart) reads from browser.storage.session
        const reloaded = createPkceSessionStore({
            sessionKey: 'fluentread:test-session',
            accountIdPrefix: 'onedrive:',
            sessionStorage: storage,
            now: () => clock,
        });
        expect(await reloaded.read()).toEqual(saved);

        // Matching-token guard prevents wiping a newer token
        await reloaded.clear('other-token');
        expect(await reloaded.read()).toEqual(saved);
        await reloaded.clear('tok-a');
        expect(storage.map.has('fluentread:test-session')).toBe(false);

        // Expired in memory clears automatically, expired/corrupt in sessionStorage gets purged
        await store.write({token: 'tok-b', expiresAt: clock + 5_000, account: {id: 'onedrive:u1', email: 'u1@test'}});
        clock += 6_000;
        expect(await store.read()).toBeNull();
        expect(storage.map.has('fluentread:test-session')).toBe(false);

        for (const corrupt of [null, [], {token: 'x', expiresAt: clock + 5_000, account: {id: 'wrong:1', email: ''}}, {token: 'x', expiresAt: clock + 5_000, account: null}]) {
            storage.map.set('fluentread:test-session', corrupt);
            expect(await store.read()).toBeNull();
            expect(storage.map.has('fluentread:test-session')).toBe(false);
        }

        // Throwing sessionStorage falls back gracefully; clearQuietly suppresses storage error
        const brokenStorage: PkceSessionStorage = {
            get: vi.fn(async () => {throw new Error('denied');}),
            set: vi.fn(async () => {throw new Error('denied');}),
            remove: vi.fn(async () => {throw new Error('denied');}),
        };
        const resilient = createPkceSessionStore({sessionKey: 'k', accountIdPrefix: 'dropbox:', sessionStorage: brokenStorage, now: () => clock});
        expect(await resilient.read()).toBeNull();
        await resilient.write({token: 'mem-tok', expiresAt: clock + 10_000, account: {id: 'dropbox:1', email: 'a@b'}});
        expect((await resilient.read())?.token).toBe('mem-tok');
        await expect(resilient.clear()).rejects.toThrow('denied');
        await expect(resilient.clearQuietly()).resolves.toBeUndefined();

        // Memory-only mode (no sessionStorage)
        const memOnly = createPkceSessionStore({sessionKey: 'k', accountIdPrefix: 'dropbox:'});
        expect(await memOnly.read()).toBeNull();
        await memOnly.write({token: 'mem-only-tok', expiresAt: Date.now() + 60_000, account: {id: 'dropbox:m1', email: 'm@test'}});
        expect((await memOnly.read())?.token).toBe('mem-only-tok');
        await memOnly.clear();
    });

    it('orchestrates full PKCE client flow, scope checks, cancellation, and abandoned popup isolation', async () => {
        const storage = createMemorySessionStorage();
        const fetchMock = vi.fn<typeof fetch>();
        let capturedUrl = '';
        const identity: PkceOAuthIdentity = {
            getRedirectURL: path => `https://ext.chromiumapp.org/${path}`,
            launchWebAuthFlow: vi.fn(async ({url}) => {
                capturedUrl = url;
                const state = new URL(url).searchParams.get('state')!;
                return `https://ext.chromiumapp.org/onedrive?state=${state}&code=fresh-code`;
            }),
        };
        const client = createPkceOAuthClient({
            authorizeEndpoint: 'https://auth.example.test/authorize',
            tokenEndpoint: 'https://auth.example.test/token',
            clientId: 'pub-client',
            redirectPath: 'onedrive',
            scopes: ['Files.ReadWrite.AppFolder'],
            sessionKey: 'fluentread:onedrive',
            accountIdPrefix: 'onedrive:',
            identity,
            sessionStorage: storage,
            fetch: fetchMock,
            now: () => 50_000,
            validateScopes: scope => scope.includes('Files.ReadWrite.AppFolder'),
        });

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            access_token: 'access-1',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'Files.ReadWrite.AppFolder',
        }), {status: 200}));
        const res = await client.launchAndExchange({interactive: true, extraAuthParams: {prompt: 'select_account'}});
        expect(res.accessToken).toBe('access-1');
        expect(new URL(capturedUrl).searchParams.get('code_challenge_method')).toBe('S256');
        expect(client.computeExpiry(3600)).toBe(50_000 + 660_000);

        // Scope validation failure
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            access_token: 'access-2',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'User.Read',
        }), {status: 200}));
        await expect(client.launchAndExchange({interactive: true})).rejects.toMatchObject({code: 'scope-missing'});

        // Missing identity API
        const noIdentityClient = createPkceOAuthClient({
            authorizeEndpoint: 'https://auth.example.test/authorize',
            tokenEndpoint: 'https://auth.example.test/token',
            clientId: 'pub-client',
            redirectPath: 'onedrive',
            scopes: ['Files.ReadWrite.AppFolder'],
            sessionKey: 'k',
            accountIdPrefix: 'onedrive:',
            fetch: fetchMock,
        });
        await expect(noIdentityClient.launchAndExchange({interactive: true})).rejects.toMatchObject({code: 'unsupported'});

        // Empty or rejecting launchWebAuthFlow
        vi.mocked(identity.launchWebAuthFlow).mockResolvedValueOnce(undefined);
        await expect(client.launchAndExchange({interactive: true})).rejects.toMatchObject({code: 'canceled'});
        vi.mocked(identity.launchWebAuthFlow).mockRejectedValueOnce(new Error('popup closed'));
        await expect(client.launchAndExchange({interactive: true})).rejects.toMatchObject({code: 'canceled'});
        vi.mocked(identity.launchWebAuthFlow).mockRejectedValueOnce(new Error('interaction required'));
        await expect(client.launchAndExchange({interactive: false})).rejects.toMatchObject({code: 'expired'});

        // Abort while launchWebAuthFlow is pending -> tracks abandoned flow, clears late callback, blocks overlap until cleaned
        let resolveLate!: (value: string | undefined) => void;
        vi.mocked(identity.launchWebAuthFlow).mockImplementationOnce(() => new Promise(resolve => {resolveLate = resolve;}));
        const controller = new AbortController();
        const pendingFlow = client.launchAndExchange({interactive: true, signal: controller.signal});
        await vi.waitFor(() => expect(resolveLate).toBeTypeOf('function'));
        controller.abort(new Error('tab closed'));
        await expect(pendingFlow).rejects.toThrow('tab closed');
        await expect(client.launchAndExchange({interactive: true})).rejects.toMatchObject({code: 'abandoned'});

        // Resolve late callback; cleanup runs and unblocks subsequent flow
        const removeSpy = vi.spyOn(storage, 'remove');
        resolveLate('https://ext.chromiumapp.org/onedrive?state=old&code=old');
        await vi.waitFor(() => expect(removeSpy).toHaveBeenCalled());

        // Also cover abandoned flow whose cleanup rejects -> disconnect resets abandonedCleanupFailed
        let resolveLate2!: (value: string | undefined) => void;
        vi.mocked(identity.launchWebAuthFlow).mockImplementationOnce(() => new Promise(resolve => {resolveLate2 = resolve;}));
        const controller2 = new AbortController();
        const pendingFlow2 = client.launchAndExchange({interactive: true, signal: controller2.signal});
        await vi.waitFor(() => expect(resolveLate2).toBeTypeOf('function'));
        removeSpy.mockRejectedValueOnce(new Error('cleanup failed'));
        controller2.abort(new Error('cancel2'));
        await expect(pendingFlow2).rejects.toThrow('cancel2');
        resolveLate2('https://ext.chromiumapp.org/onedrive?state=old&code=old');
        await vi.waitFor(() => expect(removeSpy).toHaveBeenCalledTimes(2));
        await expect(client.launchAndExchange({interactive: true})).rejects.toMatchObject({code: 'abandoned'});
        await client.disconnect();

        // Already-aborted signal rejects immediately
        const preAborted = new AbortController();
        preAborted.abort(new Error('pre-aborted'));
        await expect(client.launchAndExchange({interactive: true, signal: preAborted.signal})).rejects.toThrow('pre-aborted');
        // Late rejected launchWebAuthFlow during abort is also swallowed gracefully
        let rejectLate!: (reason?: unknown) => void;
        vi.mocked(identity.launchWebAuthFlow).mockImplementationOnce(() => new Promise((_, reject) => {rejectLate = reject;}));
        const controller3 = new AbortController();
        const pendingFlow3 = client.launchAndExchange({interactive: true, signal: controller3.signal});
        await vi.waitFor(() => expect(rejectLate).toBeTypeOf('function'));
        controller3.abort(new Error('cancel3'));
        await expect(pendingFlow3).rejects.toThrow('cancel3');
        rejectLate(new Error('late popup error'));
        await new Promise(resolve => setTimeout(resolve, 0));
        await client.disconnect();

        // Late undefined resolution during abort skips redundant clear cleanly
        let resolveLateUndefined!: (value: string | undefined) => void;
        vi.mocked(identity.launchWebAuthFlow).mockImplementationOnce(() => new Promise(resolve => {resolveLateUndefined = resolve;}));
        const controller4 = new AbortController();
        const pendingFlow4 = client.launchAndExchange({interactive: true, signal: controller4.signal});
        await vi.waitFor(() => expect(resolveLateUndefined).toBeTypeOf('function'));
        controller4.abort(new Error('cancel4'));
        await expect(pendingFlow4).rejects.toThrow('cancel4');
        // Disconnecting while an abandoned flow is still pending keeps abandoned state intact
        await client.disconnect();
        resolveLateUndefined(undefined);
        await new Promise(resolve => setTimeout(resolve, 0));
        await client.disconnect();
    });
});
