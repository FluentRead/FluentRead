/**
 * @file tests/batch6NativeShims.test.ts
 * 文件职责：验证 Batch 6 新增与替换的零依赖适配层（nativeBrowser、colorUtils、deeplxRuntime）达到严格 100% 四维覆盖率并保持历史行为契约。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {getNativeBrowser} from '@/src/platform/browser/nativeBrowser';
import {inputToRGB, readability, rgbToHex, rgbaToHex} from '@/src/core/config/colorUtils';
import {isXFetchError, xfetch, XFetchError} from '@/src/platform/http/deeplxRuntime';
import * as httpRuntime from '@/src/platform/http/runtime';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('nativeBrowser', () => {
    it('prefers globalThis.browser over globalThis.chrome and returns undefined when absent', () => {
        const fakeBrowser = {runtime: {id: 'firefox'}};
        const fakeChrome = {runtime: {id: 'chrome'}};
        vi.stubGlobal('browser', fakeBrowser);
        vi.stubGlobal('chrome', fakeChrome);
        expect(getNativeBrowser()).toBe(fakeBrowser);

        vi.stubGlobal('browser', undefined);
        expect(getNativeBrowser()).toBe(fakeChrome);

        vi.stubGlobal('chrome', undefined);
        expect(getNativeBrowser()).toBeUndefined();
    });

    it('loaderGate falls back to globalThis.chrome when globalThis.browser is undefined', async () => {
        const {startContentLoaderGate} = await import('@/src/app/content/loaderGate');
        const get = vi.fn(async () => ({on: true}));
        vi.stubGlobal('browser', undefined);
        vi.stubGlobal('chrome', {storage: {local: {get}}});
        const startContentApp = vi.fn(async () => undefined);
        await startContentLoaderGate(
            {isInvalid: false, onInvalidated: () => () => undefined} as never,
            undefined,
            {
                document: {contentType: 'text/html', documentElement: {namespaceURI: 'http://www.w3.org/1999/xhtml'}},
                window: {addEventListener: () => undefined, removeEventListener: () => undefined, location: {href: 'https://example.test/'}},
                loadRuntime: async () => ({startContentApp}),
            },
        );
        expect(get).toHaveBeenCalledOnce();
        expect(startContentApp).toHaveBeenCalledOnce();
    });
});

describe('colorUtils', () => {
    it('parses named colors, hex forms, rgb/rgba, hsl/hsla, and rejects invalid syntax', () => {
        expect(inputToRGB('')).toMatchObject({ok: false, format: 'invalid'});
        expect(inputToRGB('not-a-color')).toMatchObject({ok: false, format: 'invalid'});
        expect(inputToRGB('transparent')).toEqual({r: 0, g: 0, b: 0, a: 0, ok: true, format: 'name'});
        expect(inputToRGB('RebeccaPurple')).toEqual({r: 102, g: 51, b: 153, a: 1, ok: true, format: 'name'});
        expect(inputToRGB('#f08')).toEqual({r: 255, g: 0, b: 136, a: 1, ok: true, format: 'hex'});
        expect(inputToRGB('#f088')).toEqual({r: 255, g: 0, b: 136, a: 0x88 / 255, ok: true, format: 'hex'});
        expect(inputToRGB('#112233')).toEqual({r: 17, g: 34, b: 51, a: 1, ok: true, format: 'hex'});
        expect(inputToRGB('#11223344')).toEqual({r: 17, g: 34, b: 51, a: 0x44 / 255, ok: true, format: 'hex'});
        expect(inputToRGB('rgb(100%, 0%, 50%)')).toEqual({r: 255, g: 0, b: 128, a: 1, ok: true, format: 'rgb'});
        expect(inputToRGB('rgba(-5, 300, 10, 50%)')).toEqual({r: 0, g: 255, b: 10, a: 0.5, ok: true, format: 'rgb'});
        expect(inputToRGB('rgba(1, 2, 3, 2)')).toEqual({r: 1, g: 2, b: 3, a: 1, ok: true, format: 'rgb'});
        expect(inputToRGB('rgb(1, 2, 3, 0.5)')).toMatchObject({ok: false});

        // HSL covering s=0, l<0.5, l>=0.5, and all hueToRgb sectors including negative hue wrap
        expect(inputToRGB('hsl(0, 0%, 50%)')).toEqual({r: 128, g: 128, b: 128, a: 1, ok: true, format: 'hsl'});
        expect(inputToRGB('hsl(240, 100%, 25%)')).toEqual({r: 0, g: 0, b: 128, a: 1, ok: true, format: 'hsl'});
        expect(inputToRGB('hsl(-60, 100%, 75%)')).toEqual({r: 255, g: 128, b: 255, a: 1, ok: true, format: 'hsl'});
        expect(inputToRGB('hsl(300, 100%, 50%)')).toEqual({r: 255, g: 0, b: 255, a: 1, ok: true, format: 'hsl'});
        expect(inputToRGB('hsl(30, 100%, 50%)')).toEqual({r: 255, g: 128, b: 0, a: 1, ok: true, format: 'hsl'});
        expect(inputToRGB('hsla(120, 100%, 50%, 25%)')).toEqual({r: 0, g: 255, b: 0, a: 0.25, ok: true, format: 'hsl'});
        expect(rgbToHex(1, 2, 255)).toBe('0102ff');
        expect(rgbaToHex(255, 16, 32, 0.5)).toBe('ff102080');
        expect(readability('#000000', '#ffffff')).toBeCloseTo(21, 5);
        expect(readability('#111111', '#111111')).toBeCloseTo(1, 5);
    });
});

describe('deeplxRuntime', () => {
    it('encodes JSON requests with credentials: omit, handles queries, text/null response types, and empty JSON', async () => {
        const fetchSpy = vi.spyOn(httpRuntime, 'runtimeFetch');
        fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ok: true}), {status: 200}));
        expect(await xfetch('https://example.test/api', {
            method: 'POST',
            body: {text: 'hi'},
            query: {a: 1, skip: null},
        })).toEqual({ok: true});
        const [firstUrl, firstInit] = fetchSpy.mock.calls[0]!;
        expect(firstUrl).toBe('https://example.test/api?a=1');
        expect(firstInit?.credentials).toBe('omit');
        expect((firstInit?.headers as Headers).get('Content-Type')).toBe('application/json');
        expect(firstInit?.body).toBe('{"text":"hi"}');

        // Existing '?' query, custom Content-Type, array body
        fetchSpy.mockResolvedValueOnce(new Response('   ', {status: 200}));
        expect(await xfetch('https://example.test/api?existing=1', {
            method: 'POST',
            body: [1, 2],
            headers: {'Content-Type': 'application/vnd.custom+json'},
            query: {b: '2'},
        })).toBeUndefined();
        expect(fetchSpy.mock.calls[1]![0]).toBe('https://example.test/api?existing=1&b=2');
        expect((fetchSpy.mock.calls[1]![1]?.headers as Headers).get('Content-Type')).toBe('application/vnd.custom+json');

        // text response and null response type
        fetchSpy.mockResolvedValueOnce(new Response('plain-body', {status: 200}));
        expect(await xfetch('https://example.test/text', {type: 'text'})).toBe('plain-body');
        fetchSpy.mockResolvedValueOnce(new Response('raw', {status: 200}));
        expect((await xfetch('https://example.test/raw', {type: null}) as Response).status).toBe(200);
        // Empty query object adds no trailing '?'
        fetchSpy.mockResolvedValueOnce(new Response('""', {status: 200}));
        expect(await xfetch('https://example.test/empty', {query: {x: undefined}})).toBe('');
    });

    it('wraps HTTP, parse, clone, and network errors in branded XFetchError', async () => {
        const fetchSpy = vi.spyOn(httpRuntime, 'runtimeFetch');
        // HTTP error with JSON body
        fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({err: 'bad'}), {status: 429, statusText: 'Too Many'}));
        let caught: unknown;
        try { await xfetch('https://example.test/429'); } catch (e) { caught = e; }
        expect(isXFetchError(caught)).toBe(true);
        expect((caught as XFetchError).message).toBe('Too Many');
        expect((caught as XFetchError).data).toEqual({err: 'bad'});

        // HTTP error with empty statusText and invalid JSON body
        fetchSpy.mockResolvedValueOnce(new Response('oops', {status: 500, statusText: ''}));
        await expect(xfetch('https://example.test/500')).rejects.toMatchObject({message: '500', data: 'oops'});

        // HTTP error when clone().text() rejects (fallback=true returns undefined)
        const brokenClone = new Response('', {status: 502, statusText: 'Bad Gateway'});
        vi.spyOn(brokenClone, 'clone').mockImplementation(() => {
            return {text: async () => { throw new Error('clone broken'); }} as unknown as Response;
        });
        fetchSpy.mockResolvedValueOnce(brokenClone);
        await expect(xfetch('https://example.test/502')).rejects.toMatchObject({message: 'Bad Gateway', data: undefined});

        // 200 OK with invalid JSON -> wraps SyntaxError with fallback raw data
        fetchSpy.mockResolvedValueOnce(new Response('{bad', {status: 200}));
        await expect(xfetch('https://example.test/bad-json')).rejects.toMatchObject({data: '{bad'});

        // Network failure -> wraps Error cause
        fetchSpy.mockRejectedValueOnce(new Error('offline'));
        await expect(xfetch('https://example.test/net')).rejects.toMatchObject({message: 'offline'});

        // Non-Error rejection -> empty message, still branded XFetchError
        fetchSpy.mockRejectedValueOnce('raw-reject');
        let nonError: unknown;
        try { await xfetch('https://example.test/non-error'); } catch (e) { nonError = e; }
        expect(isXFetchError(nonError)).toBe(true);
        expect((nonError as XFetchError).message).toBe('');
        expect(isXFetchError(null)).toBe(false);
        expect(isXFetchError(new Error('plain'))).toBe(false);

        // 200 OK where clone().text() throws (covers fallback=false throw path)
        const okBroken = new Response('', {status: 200});
        vi.spyOn(okBroken, 'clone').mockImplementation(() => {
            return {text: async () => { throw new Error('read failed'); }} as unknown as Response;
        });
        fetchSpy.mockResolvedValueOnce(okBroken);
        await expect(xfetch('https://example.test/ok-broken')).rejects.toMatchObject({message: 'read failed'});

        // HTTP error with type: null (covers type == null inside readResponseData)
        fetchSpy.mockResolvedValueOnce(new Response('x', {status: 400, statusText: 'Bad Request'}));
        await expect(xfetch('https://example.test/400', {type: null})).rejects.toMatchObject({message: 'Bad Request', data: undefined});
    });
});
