import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    createDropboxAuth,
    DropboxError,
    type DropboxIdentity,
} from '@/src/platform/dropbox/auth';
import {
    DROPBOX_AUTH_SESSION_KEY,
    DROPBOX_AUTHORIZE_ENDPOINT,
    DROPBOX_SCOPES,
    DROPBOX_TOKEN_ENDPOINT,
} from '@/src/platform/dropbox/constants';
import type {PkceSessionStorage} from '@/src/platform/oauth/pkceSession';

const validAppKey = 'fixtureDropboxAppKey123';
const redirect = 'https://fixture-extension.chromiumapp.org/dropbox';

function jsonResponse(value: unknown, status = 200) {
    return new Response(JSON.stringify(value), {
        status,
        headers: {'Content-Type': 'application/json'},
    });
}

function tokenPayload(overrides: Record<string, unknown> = {}) {
    return {
        access_token: 'synthetic-dropbox-token',
        token_type: 'bearer',
        expires_in: 14400,
        scope: DROPBOX_SCOPES.join(' '),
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

function createFixture(overrides: {appKey?: string; identity?: DropboxIdentity; omitNow?: boolean} = {}) {
    let time = 10_000;
    const {storage, store} = createMemorySessionStorage();
    const identity: DropboxIdentity = overrides.identity ?? {
        getRedirectURL: vi.fn(() => redirect),
        launchWebAuthFlow: vi.fn(async ({url}) => {
            const authUrl = new URL(url);
            return `${redirect}?${new URLSearchParams({
                code: 'fixture-dropbox-code',
                state: authUrl.searchParams.get('state')!,
            })}`;
        }),
    };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
        if (String(url) === DROPBOX_TOKEN_ENDPOINT) return jsonResponse(tokenPayload());
        return jsonResponse({account_id: 'dbid:AAA111', email: 'db@example.invalid'});
    });
    const auth = createDropboxAuth({
        appKey: overrides.appKey ?? validAppKey,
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

describe('Dropbox browser OAuth + PKCE + session storage', () => {
    it('gates unsupported runtimes and missing or malformed App keys', async () => {
        for (const identity of [undefined, {}, {getRedirectURL: () => redirect}, {launchWebAuthFlow: async () => redirect}]) {
            const auth = createDropboxAuth({
                appKey: validAppKey,
                identity: identity as unknown as DropboxIdentity,
                fetch,
            });
            expect(auth.availability()).toEqual({
                available: false,
                reason: 'settings.dropbox.error.unsupported',
            });
            await expect(auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.unsupported',
            });
        }

        for (const badKey of ['', 'abc', 'bad/key']) {
            const f = createFixture({appKey: badKey});
            expect(f.auth.availability()).toEqual({
                available: false,
                reason: 'settings.dropbox.error.notConfigured',
            });
            await expect(f.auth.open(false)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.notConfigured',
            });
        }
    });

    it('uses S256 PKCE with online token_access_type, no client secret, and survives MV3 restart via session storage', async () => {
        const f = createFixture();
        expect(f.auth.availability()).toEqual({available: true, reason: ''});

        const session = await f.auth.open(true);
        expect(session.account).toEqual({id: 'dropbox:dbid:AAA111', email: 'db@example.invalid'});
        expect(JSON.stringify(session)).not.toContain('synthetic-dropbox-token');

        const authUrl = new URL(vi.mocked(f.identity.launchWebAuthFlow).mock.calls[0]![0].url);
        expect(`${authUrl.origin}${authUrl.pathname}`).toBe(DROPBOX_AUTHORIZE_ENDPOINT);
        expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
        expect(authUrl.searchParams.get('token_access_type')).toBe('online');
        expect(authUrl.searchParams.get('scope')).toBe(DROPBOX_SCOPES.join(' '));

        const form = new URLSearchParams(String(f.fetcher.mock.calls[0]![1]!.body));
        expect(form.get('client_id')).toBe(validAppKey);
        expect(form.has('client_secret')).toBe(false);
        expect(form.has('refresh_token')).toBe(false);
        const expectedChallenge = Buffer.from(
            await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.get('code_verifier')!)),
        ).toString('base64url');
        expect(authUrl.searchParams.get('code_challenge')).toBe(expectedChallenge);
        expect(f.store.has(DROPBOX_AUTH_SESSION_KEY)).toBe(true);

        // Simulate MV3 restart with fresh auth instance sharing browser.storage.session
        const restarted = createDropboxAuth({
            appKey: validAppKey,
            identity: f.identity,
            sessionStorage: f.storage,
            fetch: f.fetcher,
            now: () => 20_000,
        });
        const resumed = await restarted.open(false);
        expect(resumed.account).toEqual(session.account);
        expect(await resumed.request(async token => token)).toBe('synthetic-dropbox-token');
        expect(f.identity.launchWebAuthFlow).toHaveBeenCalledTimes(1);

        // Session request fails once expired or after disconnect
        f.setTime(10_000 + 20 * 60_000);
        await expect(session.request(async () => 'secret')).rejects.toMatchObject({
            errorKey: 'settings.dropbox.error.expired',
        });

        await f.auth.disconnect();
        expect(f.store.has(DROPBOX_AUTH_SESSION_KEY)).toBe(false);
    });

    it('detects missing session, account switches, invalid callbacks, missing scopes, and API errors', async () => {
        // Non-interactive open with empty session -> expired
        {
            const f = createFixture({omitNow: true});
            await expect(f.auth.open(false)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.expired',
            });
        }

        // Non-interactive open when verified account changed -> accountChanged & session cleared
        {
            const f = createFixture();
            await f.auth.open(true);
            f.fetcher.mockResolvedValueOnce(jsonResponse({account_id: 'dbid:OTHER', email: 'other@example.invalid'}));
            await expect(f.auth.open(false)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.accountChanged',
            });
            expect(f.store.has(DROPBOX_AUTH_SESSION_KEY)).toBe(false);
        }

        // Non-string email defaults to empty string
        {
            const f = createFixture();
            f.fetcher
                .mockResolvedValueOnce(jsonResponse(tokenPayload()))
                .mockResolvedValueOnce(jsonResponse({account_id: 'dbid:NOEMAIL'}));
            const session = await f.auth.open(true);
            expect(session.account).toEqual({id: 'dropbox:dbid:NOEMAIL', email: ''});
        }

        // Invalid redirect / throwing getRedirectURL / callback / canceled
        {
            const f = createFixture();
            vi.mocked(f.identity.getRedirectURL).mockImplementationOnce(() => {throw new Error('unsupported redirect');});
            expect(f.auth.availability()).toEqual({available: false, reason: 'settings.dropbox.error.callback'});
            vi.mocked(f.identity.getRedirectURL).mockReturnValueOnce('http://insecure.invalid/dropbox');
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.callback',
            });

            vi.mocked(f.identity.launchWebAuthFlow).mockResolvedValueOnce(undefined);
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.canceled',
            });
        }

        // Missing required Dropbox scope
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse(tokenPayload({scope: 'account_info.read'})));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.scope',
            });
        }

        // Token endpoint failures: 401, 403, 429, 500, invalid payload, network
        for (const [status, key] of [
            [401, 'expired'],
            [403, 'permission'],
            [429, 'rateLimit'],
            [500, 'authorization'],
        ] as const) {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse({error: 'private'}, status));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: `settings.dropbox.error.${key}`,
                status,
            });
        }
        {
            const f = createFixture();
            f.fetcher.mockResolvedValueOnce(jsonResponse({access_token: ''}));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.authorization',
            });
            f.fetcher.mockRejectedValueOnce(new Error('offline'));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.network',
            });
        }

        // Account endpoint failures: 401, 403, 429, 500, invalid payload, network
        for (const [status, key] of [
            [401, 'expired'],
            [403, 'permission'],
            [429, 'rateLimit'],
            [500, 'authorization'],
        ] as const) {
            const f = createFixture();
            f.fetcher
                .mockResolvedValueOnce(jsonResponse(tokenPayload()))
                .mockResolvedValueOnce(jsonResponse({error: 'private'}, status));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: `settings.dropbox.error.${key}`,
                status,
            });
        }
        {
            const f = createFixture();
            f.fetcher
                .mockResolvedValueOnce(jsonResponse(tokenPayload()))
                .mockResolvedValueOnce(jsonResponse({account_id: ''}));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.account',
            });
            f.fetcher
                .mockResolvedValueOnce(jsonResponse(tokenPayload()))
                .mockRejectedValueOnce(new Error('offline'));
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.network',
            });
        }

        // Unexpected synchronous throw from getRedirectURL inside launchAndExchange (after availability() passes)
        {
            const f = createFixture();
            vi.mocked(f.identity.getRedirectURL)
                .mockReturnValueOnce(redirect)
                .mockImplementationOnce(() => {
                    throw new Error('boom');
                });
            await expect(f.auth.open(true)).rejects.toMatchObject({
                errorKey: 'settings.dropbox.error.network',
            });
        }
    });

    it('isolates disconnect during in-flight auth and honors AbortSignal', async () => {
        const f = createFixture();
        let resolveAccount!: (res: Response) => void;
        f.fetcher
            .mockResolvedValueOnce(jsonResponse(tokenPayload()))
            .mockImplementationOnce(() => new Promise(resolve => {resolveAccount = resolve;}));
        const pending = f.auth.open(true);
        await vi.waitFor(() => expect(resolveAccount).toBeTypeOf('function'));
        await f.auth.disconnect();
        resolveAccount(jsonResponse({account_id: 'dbid:AAA111', email: 'db@example.invalid'}));
        await expect(pending).rejects.toBeInstanceOf(DropboxError);
        expect(f.store.has(DROPBOX_AUTH_SESSION_KEY)).toBe(false);

        // Pre-aborted and mid-flight aborted signals
        const g = createFixture();
        const preAborted = new AbortController();
        preAborted.abort(new Error('pre-cancelled'));
        await expect(g.auth.open(true, preAborted.signal)).rejects.toThrow('pre-cancelled');

        const midAbort = new AbortController();
        g.fetcher
            .mockResolvedValueOnce(jsonResponse(tokenPayload()))
            .mockImplementationOnce((_url, init) => new Promise((_res, rej) => {
                init!.signal!.addEventListener('abort', () => rej(new Error('fetch-abort')));
            }));
        const pendingAbort = g.auth.open(true, midAbort.signal);
        await vi.waitFor(() => expect(g.fetcher).toHaveBeenCalledTimes(2));
        midAbort.abort(new Error('mid-cancelled'));
        await expect(pendingAbort).rejects.toThrow('mid-cancelled');
    });
});
