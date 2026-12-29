import {withProviderSnapshot} from './helpers/providerSnapshot';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

afterEach(() => {
    vi.unstubAllGlobals();
});

const mocks = vi.hoisted(() => ({
    config: {from: 'auto', to: 'zh-Hans'},
    createRequestId: vi.fn(() => 'chrome-request-1'),
    send: vi.fn(),
}));

vi.mock('webextension-polyfill', () => ({default: {storage: {
    session: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined), remove: vi.fn(async () => undefined)},
    onChanged: {addListener: vi.fn(), removeListener: vi.fn()},
}}}));

vi.mock('@/src/services/config/store', () => ({config: mocks.config}));

import defaultChromeTranslator, {
    createChromeTranslationRequestId,
    createChromeTranslator,
} from '@/src/providers/translation/chrome-translator';
import {buildChromeOffscreenTranslationData} from '@/src/providers/translation/chromeTranslatorRequest';
import browser from 'webextension-polyfill';

const chromeTranslator = createChromeTranslator({
    capabilities: {browserTranslation: true},
    offscreenClient: {send: mocks.send},
    createRequestId: mocks.createRequestId,
});

describe('Chrome translator 请求级语言回归', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.send.mockReset();
        Object.assign(mocks.config, {from: 'auto', to: 'zh-Hans'});
        mocks.createRequestId.mockReturnValue('chrome-request-1');
        mocks.send.mockImplementation(async (request: {requestId?: unknown}) => ({
            success: true,
            result: '翻译结果',
            requestId: request.requestId,
        }));
    });

    it('纯 payload builder 保留标记正文与独立检测样本，并只在 auto 源语言下携带样本', () => {
        const markedText = [
            '___FLUENTREAD_test_0_BEGIN___',
            'Bonjour le monde.',
            '___FLUENTREAD_test_0_END___',
        ].join('\n');
        expect(buildChromeOffscreenTranslationData({
            origin: markedText,
            sourceLanguage: 'auto',
            targetLanguage: 'zh-Hans',
            sourceLanguageDetectionText: 'Bonjour le monde.',
        }, {sourceLanguage: 'en', targetLanguage: 'ja'})).toEqual({
            text: markedText,
            from: 'auto',
            to: 'zh-Hans',
            sourceLanguageDetectionText: 'Bonjour le monde.',
        });
        expect(buildChromeOffscreenTranslationData({
            origin: 'hello',
            sourceLanguage: ' en ',
            targetLanguage: ' ja ',
            sourceLanguageDetectionText: 'Bonjour le monde.',
        }, {sourceLanguage: 'auto', targetLanguage: 'zh-Hans'})).toEqual({
            text: 'hello', from: 'en', to: 'ja',
        });
        expect(buildChromeOffscreenTranslationData({
            origin: 'hello', sourceLanguage: ' ', targetLanguage: undefined,
        }, {sourceLanguage: 'auto', targetLanguage: 'zh-Hans'})).toEqual({
            text: 'hello', from: 'auto', to: 'zh-Hans',
        });
        expect(() => buildChromeOffscreenTranslationData({origin: null}, {
            sourceLanguage: 'auto', targetLanguage: 'zh-Hans',
        })).toThrow('翻译文本不能为空');
        expect(() => buildChromeOffscreenTranslationData({origin: '   '}, {
            sourceLanguage: 'auto', targetLanguage: 'zh-Hans',
        })).toThrow('翻译文本不能为空');
        expect(() => buildChromeOffscreenTranslationData({
            origin: 'hello',
            sourceLanguageDetectionText: ['forged'],
        }, {sourceLanguage: 'auto', targetLanguage: 'zh-Hans'})).toThrow('检测文本必须是字符串');
    });

    it('真实 provider 发往 offscreen 的标记正文和纯检测样本彼此独立，并为首次下载保留五分钟', async () => {
        const markedText = '___FLUENTREAD_test_0_BEGIN___\nBonjour\n___FLUENTREAD_test_0_END___';
        await expect(chromeTranslator(withProviderSnapshot({
            origin: markedText,
            sourceLanguage: 'auto',
            targetLanguage: 'ja',
            sourceLanguageDetectionText: 'Bonjour',
        }, mocks.config))).resolves.toBe('翻译结果');

        expect(mocks.send).toHaveBeenCalledWith({
            type: 'CHROME_TRANSLATE_OFFSCREEN',
            requestId: 'chrome-request-1',
            data: {
                text: markedText,
                from: 'auto',
                to: 'ja',
                sourceLanguageDetectionText: 'Bonjour',
            },
        }, {
            signal: undefined,
            timeoutMs: 300_000,
            cancelMessage: {
                type: 'CANCEL_CHROME_TRANSLATE_OFFSCREEN',
                requestId: 'chrome-request-1',
            },
        });
    });

    it('未覆盖语言时仍使用当前配置，非法原文不会发消息', async () => {
        await expect(chromeTranslator(withProviderSnapshot({origin: 'hello'}, mocks.config))).resolves.toBe('翻译结果');
        expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({
            data: {text: 'hello', from: 'auto', to: 'zh-Hans'},
        }), expect.any(Object));

        mocks.send.mockClear();
        await expect(chromeTranslator(withProviderSnapshot({origin: ''}, mocks.config))).rejects.toThrow('翻译文本不能为空');
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('默认 unknown 构建保守拒绝 Chrome provider，且不会触碰 Offscreen', async () => {
        await expect(defaultChromeTranslator(withProviderSnapshot({origin: 'hello'}, mocks.config)))
            .rejects.toThrow('当前环境无法使用浏览器内置翻译');
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('AbortSignal 仅作为 client 控制参数传递，runtime payload 保持可克隆', async () => {
        const controller = new AbortController();
        let receivedOptions: {signal?: AbortSignal} | undefined;
        mocks.send.mockImplementationOnce((_request: unknown, options: {signal?: AbortSignal}) => {
            receivedOptions = options;
            return new Promise((_resolve, reject) => {
                options.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {once: true});
            });
        });

        const pending = chromeTranslator(withProviderSnapshot({
            origin: 'hello',
            abortSignal: controller.signal,
            requestTimeoutMs: 1_234,
        }, mocks.config));
        await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
        const [runtimePayload, options] = mocks.send.mock.calls[0] as unknown as [
            Record<string, unknown>,
            Record<string, unknown>,
        ];
        expect(runtimePayload).not.toHaveProperty('abortSignal');
        expect(runtimePayload).toEqual(expect.objectContaining({requestId: 'chrome-request-1'}));
        expect(options).toMatchObject({signal: controller.signal, timeoutMs: 1_234});
        expect(receivedOptions?.signal).toBe(controller.signal);

        controller.abort();
        await expect(pending).rejects.toThrow('浏览器内置翻译失败：cancelled');
    });

    it('拒绝缺失或错配 requestId 的迟到响应', async () => {
        mocks.send.mockResolvedValueOnce({success: true, result: '旧结果', requestId: 'old-request'});
        await expect(chromeTranslator(withProviderSnapshot({origin: 'hello'}, mocks.config))).rejects.toThrow('requestId 不匹配');

        mocks.send.mockResolvedValueOnce({success: false, error: '请求已取消', requestId: 'chrome-request-1'});
        await expect(chromeTranslator(withProviderSnapshot({origin: 'hello'}, mocks.config))).rejects.toThrow('请求已取消');

        mocks.send.mockResolvedValueOnce({success: false, requestId: 'chrome-request-1'});
        await expect(chromeTranslator(withProviderSnapshot({origin: 'hello'}, mocks.config))).rejects.toThrow('无效的翻译响应');

        mocks.send.mockRejectedValueOnce('string failure');
        await expect(chromeTranslator(withProviderSnapshot({origin: 'hello'}, mocks.config))).rejects.toThrow('未知错误');
    });

    it('收到待准备 pair 时写入 session 状态，取消请求不写入', async () => {
        const set = vi.fn(async () => undefined);
        const provider = createChromeTranslator({
            capabilities: {browserTranslation: true},
            offscreenClient: {send: mocks.send},
            createRequestId: mocks.createRequestId,
            preparationStore: {set},
        });
        mocks.send.mockResolvedValueOnce({
            success: false,
            requestId: 'chrome-request-1',
            errorCode: 'preparation-required',
            errorName: 'ChromePreparationRequiredError',
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            error: 'prepare',
        });
        await expect(provider(withProviderSnapshot({origin: 'hello'}, mocks.config))).rejects.toMatchObject({message: 'prepare', code: 'browser-translation-preparation-required', retryable: false});
        expect(set).toHaveBeenCalledWith({sourceLanguage: 'en', targetLanguage: 'zh'});

        set.mockClear();
        const controller = new AbortController();
        controller.abort();
        mocks.send.mockClear();
        await expect(provider(withProviderSnapshot({origin: 'hello', abortSignal: controller.signal}, mocks.config))).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.send).not.toHaveBeenCalled();
        expect(set).not.toHaveBeenCalled();
    });

    it('不保存无效的待准备语言对，并向调用者提供缺省提示', async () => {
        const set = vi.fn(async () => undefined);
        const provider = createChromeTranslator({
            capabilities: {browserTranslation: true}, offscreenClient: {send: mocks.send},
            createRequestId: mocks.createRequestId, preparationStore: {set},
        });
        mocks.send.mockResolvedValueOnce({
            success: false, requestId: 'chrome-request-1', errorCode: 'preparation-required',
            sourceLanguage: 'auto', targetLanguage: 'zh',
        });
        await expect(provider(withProviderSnapshot({origin: 'hello'}, mocks.config)))
            .rejects.toMatchObject({code: 'browser-translation-preparation-required', retryable: false, message: expect.stringContaining('准备语言包')});
        expect(set).not.toHaveBeenCalled();
    });

    it('未注入准备存储时使用生产会话存储，保存规范化语言对', async () => {
        mocks.send.mockResolvedValueOnce({
            success: false, requestId: 'chrome-request-1', errorCode: 'preparation-required',
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', error: 'prepare',
        });
        await expect(chromeTranslator(withProviderSnapshot({origin: 'hello'}, mocks.config)))
            .rejects.toThrow('prepare');
        expect(browser.storage.session.set).toHaveBeenCalledWith({
            'fluentread.chromeTranslationPreparation.en:zh': {
                sourceLanguage: 'en', targetLanguage: 'zh', updatedAt: expect.any(Number),
            },
        });
    });

    it('生产 requestId 使用浏览器安全随机 UUID', () => {
        const randomUUID = vi.fn(() => '00000000-0000-4000-8000-000000000001');
        vi.stubGlobal('crypto', {randomUUID});
        expect(createChromeTranslationRequestId()).toBe('00000000-0000-4000-8000-000000000001');
        expect(randomUUID).toHaveBeenCalledOnce();
    });
});

it('Chrome provider 请求级简繁体互译不被全局目标覆盖', async () => {
    mocks.send.mockReset();
    mocks.send.mockImplementation(async (request: {requestId?: unknown}) => ({success: true, result: '繁體譯文', requestId: request.requestId}));
    await expect(chromeTranslator(withProviderSnapshot({origin: '简体中文', sourceLanguage: 'zh-Hans', targetLanguage: 'zh-Hant'}, mocks.config))).resolves.toBe('繁體譯文');
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({data: {text: '简体中文', from: 'zh-Hans', to: 'zh-Hant'}}), expect.any(Object));
});

it('Chrome 批量翻译通过 CHROME_TRANSLATE_BATCH 单次往返并覆盖分块、取消、错误、旧端回退与原生批封装', async () => {
    const {CHROME_TRANSLATE_BATCH_MESSAGE_TYPE, createChromeBatchTranslator} = await import('@/src/providers/translation/chrome-translator');
    const set = vi.fn(async () => undefined);
    let seq = 0;
    const batchTranslator = createChromeBatchTranslator({
        capabilities: {browserTranslation: true},
        offscreenClient: {send: mocks.send},
        createRequestId: () => `batch-${++seq}`,
        preparationStore: {set},
    });
    const makeMsg = (origin: unknown, extra: Record<string, unknown> = {}) =>
        withProviderSnapshot({origin, sourceLanguage: 'en', targetLanguage: 'ja', ...extra}, mocks.config);

    expect(await batchTranslator([])).toEqual([]);
    const disabled = createChromeBatchTranslator({
        capabilities: {browserTranslation: false},
        offscreenClient: {send: mocks.send},
        createRequestId: () => 'x',
    });
    await expect(disabled([makeMsg('hi')])).rejects.toThrow('当前环境无法使用浏览器内置翻译');

    const preAborted = new AbortController();
    preAborted.abort();
    const midAborted = new AbortController();
    mocks.send
        .mockImplementationOnce(async (msg: any, opts: any) => {
            expect(msg.type).toBe(CHROME_TRANSLATE_BATCH_MESSAGE_TYPE);
            expect(opts.timeoutMs).toBe(4_321);
            midAborted.abort();
            return {
                success: true,
                requestId: msg.requestId,
                results: msg.items.map((item: any) => ({success: true, result: `tr:${item.data.text}`})),
            };
        })
        .mockImplementationOnce(async (msg: any) => ({
            success: true,
            requestId: msg.requestId,
            results: [
                {success: false, errorCode: 'preparation-required', sourceLanguage: 'en', targetLanguage: 'ja', error: 'prep'},
                {success: false, cancelled: true, error: 'stopped'},
            ],
        }));

    const outcomes = await batchTranslator([
        makeMsg('   '),
        makeMsg('pre', {abortSignal: preAborted.signal}),
        makeMsg('bad', {sourceLanguageDetectionText: 123}),
        makeMsg('mid', {abortSignal: midAborted.signal, requestTimeoutMs: 4_321}),
        makeMsg('ok'),
        makeMsg('prep'),
        makeMsg('cancelled-slot'),
    ], {maxItems: 2, maxConcurrency: 3});

    expect(outcomes[0]).toMatchObject({success: false});
    expect(outcomes[1]).toMatchObject({success: false, cancelled: true, error: {name: 'AbortError'}});
    expect(outcomes[2]).toMatchObject({success: false});
    expect(outcomes[3]).toMatchObject({success: false, cancelled: true, error: {name: 'AbortError'}});
    expect(outcomes[4]).toEqual({success: true, result: 'tr:ok'});
    expect(outcomes[5]).toMatchObject({success: false, error: {code: 'browser-translation-preparation-required', retryable: false}});
    expect(outcomes[6]).toMatchObject({success: false, cancelled: true});
    expect(set).toHaveBeenCalledWith({sourceLanguage: 'en', targetLanguage: 'ja'});

    // Distinct signals vs mixed undefined/defined signal.
    const sigA = new AbortController();
    const sigB = new AbortController();
    mocks.send.mockImplementationOnce(async (msg: any, opts: any) => {
        sigA.abort();
        expect(opts.signal.aborted).toBe(false);
        sigB.abort();
        expect(opts.signal.aborted).toBe(true);
        return {success: true, requestId: msg.requestId, results: msg.items.map(() => ({success: true, result: 'done'}))};
    });
    await batchTranslator([makeMsg('a', {abortSignal: sigA.signal}), makeMsg('b', {abortSignal: sigB.signal})]);

    // Legacy undefined response fallback (success, abort, generic error).
    mocks.send
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async (msg: any) => ({success: true, requestId: msg.requestId, result: 'fallback-1'}))
        .mockRejectedValueOnce(Object.assign(new Error('cancelled'), {name: 'AbortError'}))
        .mockRejectedValueOnce(new Error('boom'));
    const fallbackRes = await batchTranslator([makeMsg('f1'), makeMsg('f2'), makeMsg('f3')]);
    expect(fallbackRes[0]).toEqual({success: true, result: 'fallback-1'});
    expect(fallbackRes[1]).toMatchObject({success: false, cancelled: true});
    expect(fallbackRes[2]).toMatchObject({success: false, error: {message: '浏览器内置翻译失败：boom'}});

    // requestId mismatch & malformed batch response & send abort error.
    mocks.send.mockResolvedValueOnce({success: true, requestId: 'wrong', results: []});
    expect((await batchTranslator([makeMsg('bad-id')]))[0]).toMatchObject({success: false});
    mocks.send.mockImplementationOnce(async (msg: any) => ({success: false, requestId: msg.requestId, errorCode: 'model-unavailable', error: 'no model'}));
    expect((await batchTranslator([makeMsg('no-model')]))[0]).toMatchObject({success: false, error: {code: 'browser-translation-unavailable', retryable: false}});
    mocks.send.mockRejectedValueOnce(Object.assign(new Error('aborted'), {name: 'AbortError'}));
    expect((await batchTranslator([makeMsg('ab')]))[0]).toMatchObject({success: false, cancelled: true});

    // translateChromeTextBatch (via fresh module with browserTranslation enabled).
    vi.stubGlobal('crypto', {randomUUID: vi.fn(() => 'batch-uuid')});
    vi.resetModules();
    vi.doMock('@/src/platform/browser/capabilities', async (importOriginal) => {
        const actual = await importOriginal<typeof import('@/src/platform/browser/capabilities')>();
        return {...actual, browserCapabilities: {...actual.browserCapabilities, browserTranslation: true}};
    });
    try {
        const fresh = await import('@/src/providers/translation/chrome-translator');
        const {withProviderSnapshot: freshSnapshot} = await import('./helpers/providerSnapshot');
        const freshClient = (await import('@/src/platform/offscreen/client')).chromeOffscreenClient;
        const freshSpy = vi.spyOn(freshClient, 'send').mockResolvedValueOnce({
            success: true, requestId: 'batch-uuid', results: [{success: true, result: 'hello-ja'}],
        });
        await expect(fresh.translateChromeTextBatch(
            freshSnapshot({origin: ['hello', '   '], sourceLanguage: 'en', targetLanguage: 'ja'}, mocks.config),
        )).resolves.toEqual(['hello-ja', '   ']);
        freshSpy.mockResolvedValueOnce({
            success: true, requestId: 'batch-uuid', results: [{success: false, error: 'failed-item'}],
        });
        await expect(fresh.translateChromeTextBatch(
            freshSnapshot({origin: ['hello'], sourceLanguage: 'en', targetLanguage: 'ja'}, mocks.config),
        )).rejects.toThrow('failed-item');
        // resolveBatchTimeoutMs takes Math.max across finite numeric timeouts instead of last item
        const timeoutSpy = mocks.send.mockImplementationOnce(async (msg: any) => ({
            success: true,
            requestId: msg.requestId,
            results: msg.items.map(() => ({success: true, result: 'ok'})),
        }));
        await batchTranslator([
            makeMsg('a', {requestTimeoutMs: 5_000}),
            makeMsg('b', {requestTimeoutMs: 1_000}),
            makeMsg('c', {requestTimeoutMs: Number.NaN}),
            makeMsg('d', {requestTimeoutMs: Number.POSITIVE_INFINITY}),
        ]);
        expect(timeoutSpy.mock.calls.at(-1)?.[1]?.timeoutMs).toBe(5_000);
        // Non-positive finite timeout clamps to 1
        timeoutSpy.mockImplementationOnce(async (msg: any) => ({
            success: true,
            requestId: msg.requestId,
            results: msg.items.map(() => ({success: true, result: 'ok'})),
        }));
        await batchTranslator([
            makeMsg('zero', {requestTimeoutMs: 0}),
        ]);
        expect(timeoutSpy.mock.calls.at(-1)?.[1]?.timeoutMs).toBe(1);

        // Per-item abort forwards OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE via sendIfPresent (swallowing reject).
        const itemCancel = new AbortController();
        const sendIfPresent = vi.fn(async () => { throw new Error('closed'); });
        const cancelBatchTranslator = fresh.createChromeBatchTranslator({
            capabilities: {browserTranslation: true},
            offscreenClient: {
                send: vi.fn(async (msg: any) => {
                    itemCancel.abort();
                    return {success: true, requestId: msg.requestId, results: msg.items.map(() => ({success: true, result: 'ok'}))};
                }) as any,
                sendIfPresent,
            },
            createRequestId: () => `cc-${++seq}`,
        });
        await cancelBatchTranslator([
            freshSnapshot({origin: 'x', sourceLanguage: 'en', targetLanguage: 'ja', abortSignal: itemCancel.signal}, mocks.config),
            freshSnapshot({origin: 'y', sourceLanguage: 'en', targetLanguage: 'ja'}, mocks.config),
        ]);
        expect(sendIfPresent).toHaveBeenCalledWith({
            type: 'CANCEL_CHROME_TRANSLATE_OFFSCREEN',
            requestId: expect.any(String),
        });

        // On-device Chrome batch lifts artificial 4,000-char aggregate IPC cap (still capped at maxItems: 32).
        const bigA = 'A'.repeat(3_000);
        const bigB = 'B'.repeat(3_000);
        freshSpy.mockResolvedValueOnce({
            success: true,
            requestId: 'batch-uuid',
            results: [{success: true, result: 'ja-A'}, {success: true, result: 'ja-B'}],
        });
        const callsBefore = freshSpy.mock.calls.length;
        await expect(fresh.translateChromeTextBatch(
            freshSnapshot({origin: [bigA, bigB], sourceLanguage: 'en', targetLanguage: 'ja'}, mocks.config),
        )).resolves.toEqual(['ja-A', 'ja-B']);
        expect(freshSpy.mock.calls.length - callsBefore).toBe(1);

        // Single chromeTranslator rejects with AbortError if aborted while send resolves.
        const singleAbort = new AbortController();
        const singleAbortTranslator = fresh.createChromeTranslator({
            capabilities: {browserTranslation: true},
            offscreenClient: {
                send: vi.fn(async (msg: any) => {
                    singleAbort.abort();
                    return {success: true, requestId: msg.requestId, result: 'late'};
                }) as any,
            },
            createRequestId: () => 'single-abort',
        });
        await expect(singleAbortTranslator(
            freshSnapshot({origin: 'x', sourceLanguage: 'en', targetLanguage: 'ja', abortSignal: singleAbort.signal}, mocks.config),
        )).rejects.toMatchObject({name: 'AbortError'});
        freshSpy.mockRestore();
    } finally {
        vi.doUnmock('@/src/platform/browser/capabilities');
        vi.resetModules();
    }
});
