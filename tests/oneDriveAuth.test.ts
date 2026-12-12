import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    createOneDriveAuth,
    OneDriveError,
    type OneDriveIdentity,
} from '@/src/platform/onedrive/auth';
import {
    ONEDRIVE_AUTH_SESSION_KEY,
    ONEDRIVE_AUTHORIZE_ENDPOINT,
    ONEDRIVE_SCOPES,
    ONEDRIVE_TOKEN_ENDPOINT,
} from '@/src/platform/onedrive/constants';
import type {PkceSessionStorage} from '@/src/platform/oauth/pkceSession';

const clientId = '11111111-1111-4111-8111-111111111111';
const redirect = 'https://fixture.chromiumapp.org/onedrive';

function jsonResponse(value: unknown, status = 200) {
    return new Response(JSON.stringify(value), {
        status,
        headers: {'Content-Type': 'application/json'},
    });
}

function tokenPayload(overrides: Record<string, unknown> = {}) {
    return {
        access_token: 'synthetic-onedrive-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: ONEDRIVE_SCOPES.join(' '),
        ...overrides,
    };
}

function createMemorySessionStorage(): {storage: PkceSessionStorage; store: Map<string, unknown>} {
    const store = new Map<string, unknown>();
    return {
        store,
        storage: {
            get: vi.fn(async (key: string) => (store.has(key) ? {[key]: store.get(key)} : {})),
            set: vi.fn(async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) store.set(k, v);
            }),
            remove: vi.fn(async (key: string) => {
                store.delete(key);
            }),
        },
    };
}

function createFixture(overrides: {clientId?: string; identity?: OneDriveIdentity; omitNow?: boolean} = {}) {
    let time = 10_000;
    const {storage, store} = createMemorySessionStorage();
    const identity: OneDriveIdentity = overrides.identity ?? {
        getRedirectURL: vi.fn(() => redirect),
        launchWebAuthFlow: vi.fn(async ({url}) => {
            const authUrl = new URL(url);
            return `${redirect}?${new URLSearchParams({
                code: 'synthetic-auth-code',
                state: authUrl.searchParams.get('state')!,
            })}`;
        }),
    };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
        if (String(url) === ONEDRIVE_TOKEN_ENDPOINT) return jsonResponse(tokenPayload());
        return jsonResponse({id: 'ms-user-1', mail: 'fixture@example.invalid'});
    });
    const auth = createOneDriveAuth({
        clientId: overrides.clientId ?? clientId,
        identity,
        sessionStorage: storage,
        fetch: fetcher,
        ...(overrides.omitNow ? {} : {now: () => time}),
    });
    return {
        auth,
        identity,
        storage,
        store,
        fetcher,
        setTime(next: number) {
            time = next;
        },
    };
}

afterEach(() => {
    vi.useRealTimers();
});

describe('OneDrive browser OAuth + PKCE + session storage', () => {
    it('gates unsupported runtimes and missing or malformed public client IDs', async () => {
        for (const identity of [undefined, {}, {getRedirectURL: () => redirect}, {launchWebAuthFlow: async () => redirect}]) {
            const auth = createOneDriveAuth({
                clientId,
                identity: identity as unknown as OneDriveIdentity,
                fetch,
            });
            expect(auth.availability()).toEqual({
                available: false,
                reason: 'settings.onedrive.error.unsupported',
            });
            await expect(auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.unsupported',
            });
        }

        for (const invalidClientId of ['', 'not-a-uuid', '11111111-1111-4111-8111-11111111111z']) {
            const f = createFixture({clientId: invalidClientId});
            expect(f.auth.availability()).toEqual({
                available: false,
                reason: 'settings.onedrive.error.notConfigured',
            });
            await expect(f.auth.open(false)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.notConfigured',
            });
        }
    });

    it('uses S256 PKCE without client secret or offline_access and persists short-lived session across MV3 restarts', async () => {
        const f = createFixture();
        expect(f.auth.availability()).toEqual({available: true, reason: ''});

        const session = await f.auth.open(true);
        expect(session.account).toEqual({id: 'onedrive:ms-user-1', email: 'fixture@example.invalid'});
        expect(JSON.stringify(session)).not.toContain('synthetic-onedrive-token');

        const authUrl = new URL(vi.mocked(f.identity.launchWebAuthFlow).mock.calls[0]![0].url);
        expect(`${authUrl.origin}${authUrl.pathname}`).toBe(ONEDRIVE_AUTHORIZE_ENDPOINT);
        expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
        expect(authUrl.searchParams.get('prompt')).toBe('select_account');
        expect(authUrl.searchParams.get('response_mode')).toBe('query');
        expect(authUrl.searchParams.get('scope')).toBe(ONEDRIVE_SCOPES.join(' '));
        expect(authUrl.searchParams.get('scope')).not.toContain('offline_access');

        const tokenCall = f.fetcher.mock.calls[0]!;
        const body = new URLSearchParams(String(tokenCall[1]!.body));
        const expectedChallenge = Buffer.from(
            await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.get('code_verifier')!)),
        ).toString('base64url');
        expect(authUrl.searchParams.get('code_challenge')).toBe(expectedChallenge);
        expect(body.has('client_secret')).toBe(false);
        expect(body.has('refresh_token')).toBe(false);
        expect(f.store.has(ONEDRIVE_AUTH_SESSION_KEY)).toBe(true);

        // Simulate MV3 service worker restart with fresh createOneDriveAuth instance sharing browser.storage.session.
        const restarted = createOneDriveAuth({
            clientId,
            identity: f.identity,
            sessionStorage: f.storage,
            fetch: f.fetcher,
            now: () => 20_000,
        });
        const resumed = await restarted.open(false);
        expect(resumed.account).toEqual(session.account);
        expect(await resumed.request(async token => token)).toBe('synthetic-onedrive-token');
        expect(f.identity.launchWebAuthFlow).toHaveBeenCalledTimes(1);

        // After session expiry, non-interactive open performs silent prompt=none re-auth.
        f.setTime(10_000 + 15 * 60_000);
        await f.auth.open(false);
        expect(f.identity.launchWebAuthFlow).toHaveBeenCalledTimes(2);
        const silentUrl = new URL(vi.mocked(f.identity.launchWebAuthFlow).mock.calls[1]![0].url);
        expect(silentUrl.searchParams.get('prompt')).toBe('none');

        await f.auth.disconnect();
        expect(f.store.has(ONEDRIVE_AUTH_SESSION_KEY)).toBe(false);
        await expect(session.request(async () => 'secret')).rejects.toMatchObject({
            errorKey: 'settings.onedrive.error.authorizationExpired',
        });
    });

    it('normalizes Graph-prefixed scopes and falls back to userPrincipalName or empty email', async () => {
        const f = createFixture({omitNow: true});
        f.fetcher.mockImplementationOnce(async () => jsonResponse(tokenPayload({
            scope: 'https://graph.microsoft.com/Files.ReadWrite.AppFolder https://graph.microsoft.com/User.Read',
        }))).mockImplementationOnce(async () => jsonResponse({
            id: 'ms-user-upn',
            mail: null,
            userPrincipalName: 'upn@example.invalid',
        }));
        const first = await f.auth.open(true);
        expect(first.account).toEqual({id: 'onedrive:ms-user-upn', email: 'upn@example.invalid'});

        f.fetcher.mockImplementationOnce(async () => jsonResponse(tokenPayload()))
            .mockImplementationOnce(async () => jsonResponse({id: 'ms-user-no-email'}));
        const second = await f.auth.open(true);
        expect(second.account).toEqual({id: 'onedrive:ms-user-no-email', email: ''});
    });

    it('rejects invalid redirects, bad callbacks, missing scopes, and bad account payloads', async () => {
        // Invalid redirect URI & throwing getRedirectURL
        {
            const f = createFixture();
            vi.mocked(f.identity.getRedirectURL).mockImplementationOnce(() => {throw new Error('unsupported redirect');});
            expect(f.auth.availability()).toEqual({available: false, reason: 'settings.onedrive.error.invalidRedirect'});
            vi.mocked(f.identity.getRedirectURL).mockReturnValue('http://fixture.invalid/onedrive');
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidRedirect',
            });
            expect(f.fetcher).not.toHaveBeenCalled();
        }
        // Interactive cancel & silent cancel
        {
            const f = createFixture();
            vi.mocked(f.identity.launchWebAuthFlow).mockResolvedValueOnce(undefined);
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.authCanceled',
            });
            vi.mocked(f.identity.launchWebAuthFlow).mockImplementationOnce(async ({url}) =>
                `${redirect}?state=${new URL(url).searchParams.get('state')}&error=access_denied`,
            );
            await expect(f.auth.open(false)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.authorizationExpired',
            });
        }
        // Missing required scope
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse(tokenPayload({scope: 'User.Read'})));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.missingPermission',
            });
        }
        // Token exchange failures: 401, 500, invalid JSON, network
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse({error: 'unauthorized'}, 401));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.authorizationExpired',
                status: 401,
            });
            f.fetcher.mockResolvedValueOnce(jsonResponse({error: 'server_error'}, 500));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.authFailed',
                status: 500,
            });
            f.fetcher.mockResolvedValueOnce(jsonResponse({access_token: ''}));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidAuthorization',
            });
            f.fetcher.mockRejectedValueOnce(new Error('offline'));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.networkFailed',
            });
        }
        // Account fetch errors: 401, 403, 429, 500, invalid JSON, network
        for (const [status, key] of [
            [401, 'authorizationExpired'],
            [403, 'accessDenied'],
            [429, 'rateLimit'],
            [500, 'authFailed'],
        ] as const) {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse(tokenPayload()))
                .mockResolvedValueOnce(jsonResponse({error: 'private'}, status));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: `settings.onedrive.error.${key}`,
                status,
            });
        }
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse(tokenPayload()))
                .mockResolvedValueOnce(jsonResponse({id: ''}));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.invalidAccount',
            });
            f.fetcher.mockResolvedValueOnce(jsonResponse(tokenPayload()))
                .mockRejectedValueOnce(new Error('network down'));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.networkFailed',
            });
        }
        // Unexpected synchronous throw from getRedirectURL inside launchAndExchange (after availability() passes)
        {
            const f = createFixture();
            vi.mocked(f.identity.getRedirectURL)
                .mockReturnValueOnce(redirect)
                .mockImplementationOnce(() => {
                    throw new Error('unexpected runtime failure');
                });
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.onedrive.error.networkFailed',
            });
        }
    });

    it('renews once on 401, detects account change, isolates disconnect, and honors AbortSignal', async () => {
        const f = createFixture();
        const session = await f.auth.open(true);

        // Non-401 error propagates directly without retry
        await expect(session.request(async () => {
            throw new OneDriveError('accessDenied', 403);
        })).rejects.toMatchObject({errorKey: 'settings.onedrive.error.accessDenied', status: 403});

        // 401 triggers single silent renewal with same account
        f.fetcher.mockImplementationOnce(async () => jsonResponse(tokenPayload({access_token: 'renewed-token'})))
            .mockImplementationOnce(async () => jsonResponse({id: 'ms-user-1', mail: 'fixture@example.invalid'}));
        let calls = 0;
        const result = await session.request(async token => {
            calls += 1;
            if (calls === 1) throw new OneDriveError('authorizationExpired', 401);
            return token;
        });
        expect(result).toBe('renewed-token');

        // 401 renewal with a different account fails with accountChanged
        f.fetcher.mockImplementationOnce(async () => jsonResponse(tokenPayload({access_token: 'other-token'})))
            .mockImplementationOnce(async () => jsonResponse({id: 'ms-user-2', mail: 'other@example.invalid'}));
        await expect(session.request(async () => {
            throw new OneDriveError('authorizationExpired', 401);
        })).rejects.toMatchObject({errorKey: 'settings.onedrive.error.accountChanged'});
        expect(f.store.has(ONEDRIVE_AUTH_SESSION_KEY)).toBe(false);

        // Disconnect while authorization is in flight invalidates the result
        const g = createFixture();
        let resolveUser!: (response: Response) => void;
        g.fetcher.mockResolvedValueOnce(jsonResponse(tokenPayload()))
            .mockImplementationOnce(() => new Promise(resolve => {resolveUser = resolve;}));
        const pendingAuth = g.auth.open(true);
        await vi.waitFor(() => expect(resolveUser).toBeTypeOf('function'));
        await g.auth.disconnect();
        resolveUser(jsonResponse({id: 'ms-user-1', mail: 'fixture@example.invalid'}));
        await expect(pendingAuth).rejects.toMatchObject({
            errorKey: 'settings.onedrive.error.authorizationExpired',
        });

        // AbortSignal during fetchAccount & open propagates abort reason cleanly
        const h = createFixture();
        const abortController = new AbortController();
        abortController.abort(new Error('user-cancelled'));
        await expect(h.auth.open(true, abortController.signal)).rejects.toThrow('user-cancelled');

        const fetchAbort = new AbortController();
        h.fetcher.mockResolvedValueOnce(jsonResponse(tokenPayload()))
            .mockImplementationOnce((_url, init) => new Promise((_res, rej) => {
                init!.signal!.addEventListener('abort', () => rej(new Error('aborted-fetch')));
            }));
        const pendingFetch = h.auth.open(true, fetchAbort.signal);
        await vi.waitFor(() => expect(h.fetcher).toHaveBeenCalledTimes(2));
        fetchAbort.abort(new Error('mid-flight-abort'));
        await expect(pendingFetch).rejects.toThrow('mid-flight-abort');
    });
});
