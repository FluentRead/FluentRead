import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    ALLOWED_CONTENT_UI_CSS_PATHS,
    CONTENT_UI_CSS_MESSAGE_TYPE,
    createContentUiCssHandler,
} from '@/src/app/background/handlers/contentUiCss';

describe('content UI CSS background fallback handler', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('rejects foreign senders and non-allowlisted paths', async () => {
        const fetchImpl = vi.fn();
        const handler = createContentUiCssHandler({
            runtimeId: 'fluentread-id',
            getUrl: path => `safari-web-extension://fluentread-id${path}`,
            fetchImpl: fetchImpl as unknown as typeof fetch,
        });

        expect(handler.type).toBe(CONTENT_UI_CSS_MESSAGE_TYPE);
        expect(ALLOWED_CONTENT_UI_CSS_PATHS.has('/content-scripts/content.css')).toBe(true);
        expect(ALLOWED_CONTENT_UI_CSS_PATHS.has('/content-scripts/neteaseMailFrame.css')).toBe(true);

        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: '/content-scripts/content.css'},
            {sender: {id: 'other-ext'}},
        )).resolves.toEqual({success: false, error: '当前上下文无权读取内容界面样式'});

        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: '/content-scripts/content.css'},
            undefined,
        )).resolves.toEqual({success: false, error: '当前上下文无权读取内容界面样式'});

        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: '/manifest.json'},
            {sender: {id: 'fluentread-id'}},
        )).resolves.toEqual({success: false, error: '不支持的内容界面样式路径'});

        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: 123 as unknown as string},
            {sender: {id: 'fluentread-id'}},
        )).resolves.toEqual({success: false, error: '不支持的内容界面样式路径'});

        await expect(handler.handle(
            undefined as unknown as Parameters<typeof handler.handle>[0],
            {sender: {id: 'fluentread-id'}},
        )).resolves.toEqual({success: false, error: '不支持的内容界面样式路径'});

        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('loads allowlisted CSS via default browser.runtime.getURL and fetch, caches non-empty CSS, and handles empty/HTTP/network failures', async () => {
        const getURL = vi.fn((path: string) => `safari-web-extension://fluentread-id${path}`);
        const fetchSpy = vi.fn();
        vi.stubGlobal('browser', {runtime: {getURL}});
        vi.stubGlobal('fetch', fetchSpy);

        const handler = createContentUiCssHandler({runtimeId: 'fluentread-id'});
        const senderContext = {sender: {id: 'fluentread-id'}};

        // 1. Empty CSS is returned without caching
        fetchSpy.mockResolvedValueOnce({ok: true, status: 200, text: async () => ''});
        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: '/content-scripts/content.css'},
            senderContext,
        )).resolves.toEqual({success: true, css: ''});

        // 2. Non-empty CSS is fetched once and cached for subsequent requests
        fetchSpy.mockResolvedValueOnce({ok: true, status: 200, text: async () => '.fr-selection-indicator{position:fixed}'});
        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: '/content-scripts/content.css'},
            senderContext,
        )).resolves.toEqual({success: true, css: '.fr-selection-indicator{position:fixed}'});
        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: '/content-scripts/content.css'},
            senderContext,
        )).resolves.toEqual({success: true, css: '.fr-selection-indicator{position:fixed}'});
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(getURL).toHaveBeenCalledWith('/content-scripts/content.css');

        // 3. Non-2xx response returns error without caching
        fetchSpy.mockResolvedValueOnce({ok: false, status: 404, text: async () => ''});
        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: '/content-scripts/neteaseMailFrame.css'},
            senderContext,
        )).resolves.toEqual({success: false, error: '样式读取失败 (HTTP 404)'});

        // 4. Network/fetch rejection returns safe error message
        fetchSpy.mockRejectedValueOnce(new TypeError('Load failed'));
        await expect(handler.handle(
            {type: CONTENT_UI_CSS_MESSAGE_TYPE, path: '/content-scripts/neteaseMailFrame.css'},
            senderContext,
        )).resolves.toEqual({success: false, error: '读取内容界面样式失败'});
    });
});
