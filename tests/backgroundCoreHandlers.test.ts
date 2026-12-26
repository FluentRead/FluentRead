import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
    CONFIG_HISTORY_MESSAGE_TYPE,
    createConfigHistoryHandler,
} from '@/src/app/background/handlers/configHistory';
import {
    CLEAR_TRANSLATION_CACHE_MESSAGE,
    TRANSLATION_CACHE_CLEARED_MESSAGE,
    createTranslationCacheHandler,
    createTranslationCacheInvalidationBroadcaster,
    createTranslationCacheHandlers,
    createTranslationCacheSenderGuards,
    GET_TRANSLATION_CACHE_STATS_MESSAGE,
} from '@/src/app/background/handlers/translationCache';
import {createBackgroundMessageRouter} from '@/src/services/messaging/backgroundRouter';

describe('background core message handlers', () => {
    it('返回后台真实缓存用量，统计失败由 router 边界报告', async () => {
        const stats = {bytes: 1024, entries: 2, maxBytes: 5242880, maxEntries: 2000};
        const read = vi.fn().mockResolvedValueOnce(stats).mockRejectedValueOnce(new Error('stats unavailable'));
        const router = createBackgroundMessageRouter(createTranslationCacheHandlers(async () => undefined, read, async () => undefined));
        await expect(router.dispatch({type: GET_TRANSLATION_CACHE_STATS_MESSAGE}, undefined)).resolves.toEqual({
            handled: true, response: {success: true, stats},
        });
        await expect(router.dispatch({type: GET_TRANSLATION_CACHE_STATS_MESSAGE}, undefined)).rejects.toThrow('stats unavailable');
    });
    it('按发送者边界拒绝未授权的缓存统计和缓存清理请求', async () => {
        const clear = vi.fn(async () => undefined);
        const read = vi.fn(async () => ({bytes: 0, entries: 0, maxBytes: 100, maxEntries: 10}));
        const broadcast = vi.fn(async () => undefined);
        const router = createBackgroundMessageRouter<{sender?: {id?: string; url?: string; tab?: {id?: number}}}>(createTranslationCacheHandlers(
            clear,
            read,
            broadcast,
            createTranslationCacheSenderGuards('ext', 'chrome-extension://ext/'),
        ));
        await expect(router.dispatch({type: GET_TRANSLATION_CACHE_STATS_MESSAGE}, {sender: {id: 'ext', url: 'https://example.com', tab: {id: 1}}}))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权读取翻译缓存统计'}});
        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, {sender: {id: 'foreign', url: 'https://example.com', tab: {id: 1}}}))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权清理翻译缓存'}});
        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, {sender: {id: 'ext', url: 'javascript:alert(1)', tab: {id: 1}}}))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权清理翻译缓存'}});
        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, {sender: {id: 'ext', url: 'https://example.com', tab: {id: -1}}}))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权清理翻译缓存'}});
        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, {}))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权清理翻译缓存'}});
        expect(read).not.toHaveBeenCalled();
        expect(clear).not.toHaveBeenCalled();
        expect(broadcast).not.toHaveBeenCalled();

        await expect(router.dispatch({type: GET_TRANSLATION_CACHE_STATS_MESSAGE}, {sender: {id: 'ext', url: 'chrome-extension://ext/options.html'}}))
            .resolves.toEqual({handled: true, response: {success: true, stats: {bytes: 0, entries: 0, maxBytes: 100, maxEntries: 10}}});
        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, {sender: {id: 'ext', url: 'chrome-extension://ext/popup.html'}}))
            .resolves.toEqual({handled: true, response: {success: true}});
        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, {sender: {id: 'ext', url: 'https://example.com/article', tab: {id: 1}}}))
            .resolves.toEqual({handled: true, response: {success: true}});
        expect(read).toHaveBeenCalledOnce();
        expect(clear).toHaveBeenCalledTimes(2);
        expect(broadcast).toHaveBeenCalledTimes(2);
    });
    it('清理 broker 缓存成功后返回明确响应', async () => {
        const clear = vi.fn(async () => undefined);
        const broadcast = vi.fn(async () => undefined);
        const router = createBackgroundMessageRouter([
            createTranslationCacheHandler(clear, broadcast),
        ]);

        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, undefined)).resolves.toEqual({
            handled: true,
            response: {success: true},
        });
        expect(clear).toHaveBeenCalledOnce();
        expect(broadcast).toHaveBeenCalledOnce();
        expect(clear.mock.invocationCallOrder[0]).toBeLessThan(broadcast.mock.invocationCallOrder[0]!);
    });

    it('缓存清理失败时把错误交给统一 router 边界', async () => {
        const failure = new Error('clear failed');
        const broadcast = vi.fn(async () => undefined);
        const router = createBackgroundMessageRouter([
            createTranslationCacheHandler(async () => { throw failure; }, broadcast),
        ]);

        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, undefined)).rejects.toBe(failure);
        expect(broadcast).not.toHaveBeenCalled();
    });

    it('清理成功后向所有有效 tab 广播会话缓存失效', async () => {
        const sendTabMessage = vi.fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('restricted page'));
        const warn = vi.fn();
        const broadcast = createTranslationCacheInvalidationBroadcaster({
            queryTabs: async () => [{id: 3}, {}, {id: 9}],
            sendTabMessage,
            warn,
        });

        await expect(broadcast()).resolves.toBeUndefined();
        expect(sendTabMessage).toHaveBeenCalledTimes(2);
        expect(sendTabMessage).toHaveBeenNthCalledWith(1, 3, {type: TRANSLATION_CACHE_CLEARED_MESSAGE});
        expect(sendTabMessage).toHaveBeenNthCalledWith(2, 9, {type: TRANSLATION_CACHE_CLEARED_MESSAGE});
        expect(warn).not.toHaveBeenCalled();

        const queryFailure = new Error('tabs unavailable');
        const failedBroadcast = createTranslationCacheInvalidationBroadcaster({
            queryTabs: async () => { throw queryFailure; },
            sendTabMessage,
            warn,
        });
        await expect(failedBroadcast()).resolves.toBe(true);
        expect(warn).toHaveBeenCalledWith(
            '[FluentRead] 翻译缓存清理完成广播失败',
            queryFailure,
        );
    });

    it.each([
        ['undo', 8],
        ['redo', undefined],
        ['restore', undefined],
    ] as const)('执行有效配置历史操作 %s', async (action, expectedVersion) => {
        const apply = vi.fn(async () => ({action, version: expectedVersion}));
        const router = createBackgroundMessageRouter([
            createConfigHistoryHandler(apply),
        ]);
        const version = action === 'undo' ? 8 : action === 'redo' ? Number.NaN : 'latest';

        await expect(router.dispatch({
            type: CONFIG_HISTORY_MESSAGE_TYPE,
            action,
            version,
        }, undefined)).resolves.toEqual({
            handled: true,
            response: {
                success: true,
                history: {action, version: expectedVersion},
            },
        });
        expect(apply).toHaveBeenCalledWith(action, expectedVersion);
    });

    it('拒绝未知配置历史操作且不调用 service', async () => {
        const apply = vi.fn();
        const router = createBackgroundMessageRouter([
            createConfigHistoryHandler(apply),
        ]);

        await expect(router.dispatch({
            type: CONFIG_HISTORY_MESSAGE_TYPE,
            action: 'drop-all',
        }, undefined)).resolves.toEqual({
            handled: true,
            response: {success: false, error: '无效的配置历史操作'},
        });
        expect(apply).not.toHaveBeenCalled();
    });

    it('配置历史 service 失败时保留原始错误', async () => {
        const failure = new Error('history failed');
        const router = createBackgroundMessageRouter([
            createConfigHistoryHandler(async () => { throw failure; }),
        ]);

        await expect(router.dispatch({
            type: CONFIG_HISTORY_MESSAGE_TYPE,
            action: 'undo',
        }, undefined)).rejects.toBe(failure);
    });
});

describe('缓存清理后的页面失效宽限', () => {
    beforeEach(() => {vi.useFakeTimers();});
    afterEach(() => {
        expect(vi.getTimerCount()).toBe(0);
        vi.useRealTimers();
    });

    it('清库挂起不启动广播或宽限，底层完成后才开始等待页面', async () => {
        let finishClear!: () => void;
        let finishBroadcast!: () => void;
        const clear = new Promise<void>(resolve => {finishClear = resolve;});
        const broadcast = vi.fn(() => new Promise<void>(resolve => {finishBroadcast = resolve;}));
        const settled = vi.fn();
        const handler = createTranslationCacheHandler(() => clear, broadcast);
        const request = Promise.resolve(handler.handle({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, undefined)).then(settled);
        try {
            await vi.advanceTimersByTimeAsync(60_000);
            expect(settled).not.toHaveBeenCalled();
            expect(broadcast).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);
            finishClear();
            await vi.advanceTimersByTimeAsync(0);
            expect(broadcast).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(999);
            expect(settled).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(settled).toHaveBeenCalledWith({success: true, invalidationPending: true});
        } finally {
            finishClear();
            finishBroadcast();
            await request;
        }
    });

    it.each([undefined, false, true])('广播在宽限内返回 %s 时保留明确的完成状态', async result => {
        const handler = createTranslationCacheHandler(async () => undefined, async () => result);
        await expect(handler.handle({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, undefined)).resolves.toEqual(
            result === true ? {success: true, invalidationPending: true} : {success: true},
        );
    });

    it('广播在第999毫秒完成时返回完整成功并释放宽限计时器', async () => {
        let finish!: () => void;
        const handler = createTranslationCacheHandler(async () => undefined, () => new Promise<void>(resolve => {finish = resolve;}));
        const request = handler.handle({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, undefined);
        await vi.advanceTimersByTimeAsync(999);
        finish();
        await expect(request).resolves.toEqual({success: true});
    });

    it.each(['sync', 'async'] as const)('注入广播在宽限内%s拒绝时仍把原错误交给router', async kind => {
        const failure = new Error('injected broadcast failed');
        const broadcast = () => {
            if (kind === 'sync') throw failure;
            return Promise.reject(failure);
        };
        const router = createBackgroundMessageRouter([createTranslationCacheHandler(async () => undefined, broadcast)]);
        await expect(router.dispatch({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, undefined)).rejects.toBe(failure);
    });

    it('宽限后注入广播的迟到拒绝已被观察，不能二次回复', async () => {
        let fail!: (error: Error) => void;
        const settled = vi.fn();
        const handler = createTranslationCacheHandler(async () => undefined, () => new Promise<void>((_, reject) => {fail = reject;}));
        const request = Promise.resolve(handler.handle({type: CLEAR_TRANSLATION_CACHE_MESSAGE}, undefined)).then(settled);
        try {
            await vi.advanceTimersByTimeAsync(1_000);
            expect(settled).toHaveBeenCalledWith({success: true, invalidationPending: true});
        } finally {
            fail(new Error('late injected broadcast failure'));
            await request;
        }
        await vi.advanceTimersByTimeAsync(10_000);
        expect(settled).toHaveBeenCalledTimes(1);
    });

    it('bulkLookupTranslationCache enforces extension sender guard, validates payload, and returns aligned hits', async () => {
        const {
            BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE,
            TRANSLATION_CACHE_BULK_LOOKUP_MAX_ORIGINS,
            createTranslationCacheBulkLookupHandler,
        } = await import('@/src/app/background/handlers/translationCache');
        const bulkLookup = vi.fn(async (request: {origins: readonly string[]}) => request.origins.map(item => item === 'hit' ? '命中' : null));
        const router = createBackgroundMessageRouter<{sender?: {id?: string; url?: string; tab?: {id?: number}}}>(createTranslationCacheHandlers(
            async () => undefined,
            async () => ({bytes: 0, entries: 0, maxBytes: 100, maxEntries: 10}),
            async () => undefined,
            createTranslationCacheSenderGuards('ext', 'chrome-extension://ext/'),
            bulkLookup,
        ));
        const extSender = {sender: {id: 'ext', url: 'chrome-extension://ext/document-translation.html'}};
        const webSender = {sender: {id: 'ext', url: 'https://example.com/article', tab: {id: 1}}};
        await expect(router.dispatch({type: BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE, request: {origins: ['hit']}}, webSender))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权批量读取翻译缓存'}});
        for (const request of [
            undefined,
            {origins: 'bad'},
            {origins: [123]},
            {origins: Array.from({length: TRANSLATION_CACHE_BULK_LOOKUP_MAX_ORIGINS + 1}, () => 'x')},
        ]) {
            await expect(router.dispatch({type: BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE, request}, extSender))
                .resolves.toEqual({handled: true, response: {success: false, error: '批量缓存查询参数无效'}});
        }
        await expect(router.dispatch({type: BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE, request: {origins: []}}, extSender))
            .resolves.toEqual({handled: true, response: {success: true, translations: []}});
        expect(bulkLookup).not.toHaveBeenCalled();

        await expect(router.dispatch({type: BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE, request: {origins: ['hit', 'miss']}}, extSender))
            .resolves.toEqual({handled: true, response: {success: true, translations: ['命中', null]}});
        expect(bulkLookup).toHaveBeenCalledOnce();

        // Fallback to isStatsSender when isBulkLookupSender is omitted, and direct handler without guards
        const guarded = createBackgroundMessageRouter<{sender?: {id?: string; url?: string; tab?: {id?: number}}}>(createTranslationCacheHandlers(
            async () => undefined,
            async () => ({bytes: 0, entries: 0, maxBytes: 100, maxEntries: 10}),
            async () => undefined,
            {isStatsSender: sender => sender?.id === 'ok'},
            bulkLookup,
        ));
        await expect(guarded.dispatch({type: BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE, request: {origins: ['hit']}}, {sender: {id: 'no'}}))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权批量读取翻译缓存'}});
        const unguarded = createTranslationCacheBulkLookupHandler(bulkLookup);
        await expect(unguarded.handle({type: BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE, request: {origins: ['hit']}}, undefined))
            .resolves.toEqual({success: true, translations: ['命中']});
    });

    it('bulkLookupVideoTranslationCache allows content tabs and extension pages, blocks non-video fields, and sanitizes requests', async () => {
        const {
            BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE,
            GET_TRANSLATION_CACHE_STATS_MESSAGE,
            BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE,
            TRANSLATION_CACHE_BULK_LOOKUP_MAX_ORIGINS,
            createVideoTranslationCacheBulkLookupHandler,
        } = await import('@/src/app/background/handlers/translationCache');
        const bulkLookupVideo = vi.fn(async (request: {origins: readonly string[]}) => request.origins.map(item => item === 'cue' ? '字幕' : null));
        const router = createBackgroundMessageRouter<{sender?: {id?: string; url?: string; tab?: {id?: number}}}>(createTranslationCacheHandlers(
            async () => undefined,
            async () => ({bytes: 0, entries: 0, maxBytes: 100, maxEntries: 10}),
            async () => undefined,
            createTranslationCacheSenderGuards('ext', 'chrome-extension://ext/'),
            async () => ['nope'],
            bulkLookupVideo,
        ));
        const extSender = {sender: {id: 'ext', url: 'chrome-extension://ext/options.html'}};
        const httpsTab = {sender: {id: 'ext', url: 'https://www.youtube.com/watch?v=1', tab: {id: 7}}};
        const httpTab = {sender: {id: 'ext', url: 'http://localhost:3000/video', tab: {id: 0}}};
        const fileTab = {sender: {id: 'ext', url: 'file:///tmp/demo.html', tab: {id: 2}}};

        // Web tabs still cannot read stats or non-video bulk cache
        await expect(router.dispatch({type: GET_TRANSLATION_CACHE_STATS_MESSAGE}, httpsTab))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权读取翻译缓存统计'}});
        await expect(router.dispatch({type: BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE, request: {origins: ['cue']}}, httpsTab))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权批量读取翻译缓存'}});

        // Unauthorized senders rejected for video bulk lookup
        for (const badSender of [
            {sender: {id: 'other', url: 'https://example.com', tab: {id: 1}}},
            {sender: {id: 'ext', url: 'chrome://settings', tab: {id: 1}}},
            {sender: {id: 'ext', url: 'https://example.com'}},
            {sender: {id: 'ext', url: 'https://example.com', tab: {id: -1}}},
        ]) {
            await expect(router.dispatch({type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE, request: {origins: ['cue']}}, badSender))
                .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权批量读取视频翻译缓存'}});
        }

        // Reject malformed or forbidden non-video fields
        for (const badRequest of [
            undefined,
            [],
            {origins: 'bad'},
            {origins: [123]},
            {origins: Array.from({length: TRANSLATION_CACHE_BULK_LOOKUP_MAX_ORIGINS + 1}, () => 'x')},
            {origins: ['cue'], documentBatch: true},
            {origins: ['cue'], pageContext: 'secret'},
            {origins: ['cue'], pageContextId: 'id-1'},
            {origins: ['cue'], discourseContext: 'disc'},
            {origins: ['cue'], subtitleContext: 'sub'},
            {origins: ['cue'], aiMultiSegment: true},
            {origins: ['cue'], glossaryContext: 'page'},
            {origins: ['cue'], serviceOverride: 1},
            {origins: ['cue'], sourceLanguage: 1},
            {origins: ['cue'], targetLanguage: 1},
            {origins: ['cue'], modelOverride: 1},
            {origins: ['cue'], context: 1},
            {origins: ['cue'], enableNativeBatch: 'yes'},
            {origins: ['cue'], glossaryIds: 'bad'},
            {origins: ['cue'], glossaryIds: [123]},
        ]) {
            await expect(router.dispatch({type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE, request: badRequest}, httpsTab))
                .resolves.toEqual({handled: true, response: {success: false, error: '批量缓存查询参数无效'}});
        }

        // Empty origins short-circuits without invoking handler
        await expect(router.dispatch({type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE, request: {origins: []}}, extSender))
            .resolves.toEqual({handled: true, response: {success: true, translations: []}});
        expect(bulkLookupVideo).not.toHaveBeenCalled();

        // Allowed senders succeed and unknown fields are stripped
        await expect(router.dispatch({
            type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE,
            request: {
                origins: ['cue', 'miss'],
                glossaryContext: 'video',
                serviceOverride: 'openai',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                modelOverride: 'gpt-4o-mini',
                enableNativeBatch: false,
                context: '视频字幕：Demo',
                glossaryIds: ['g1'],
                extraInjected: 'must-drop',
            },
        }, httpsTab)).resolves.toEqual({handled: true, response: {success: true, translations: ['字幕', null]}});
        expect(bulkLookupVideo).toHaveBeenCalledWith({
            origins: ['cue', 'miss'],
            serviceOverride: 'openai',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            modelOverride: 'gpt-4o-mini',
            enableNativeBatch: false,
            context: '视频字幕：Demo',
            glossaryIds: ['g1'],
        });
        await expect(router.dispatch({type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE, request: {origins: ['cue'], glossaryIds: null}}, httpTab))
            .resolves.toEqual({handled: true, response: {success: true, translations: ['字幕']}});
        await expect(router.dispatch({type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE, request: {origins: ['cue']}}, fileTab))
            .resolves.toEqual({handled: true, response: {success: true, translations: ['字幕']}});
        await expect(router.dispatch({type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE, request: {origins: ['cue']}}, extSender))
            .resolves.toEqual({handled: true, response: {success: true, translations: ['字幕']}});

        // Fallback to isClearSender when isVideoBulkLookupSender is omitted, plus unguarded handler
        const fallbackRouter = createBackgroundMessageRouter<{sender?: {id?: string; url?: string; tab?: {id?: number}}}>(createTranslationCacheHandlers(
            async () => undefined,
            async () => ({bytes: 0, entries: 0, maxBytes: 100, maxEntries: 10}),
            async () => undefined,
            {isClearSender: sender => sender?.id === 'clear-ok'},
            undefined,
            bulkLookupVideo,
        ));
        await expect(fallbackRouter.dispatch({type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE, request: {origins: ['cue']}}, {sender: {id: 'no'}}))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前上下文无权批量读取视频翻译缓存'}});
        const unguarded = createVideoTranslationCacheBulkLookupHandler(bulkLookupVideo);
        await expect(unguarded.handle({type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE, request: {origins: ['cue']}}, undefined))
            .resolves.toEqual({success: true, translations: ['字幕']});
    });
});
