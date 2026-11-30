/**
 * @file tests/freeOfficialWebProviders.test.ts
 * 文件职责：验证阿里翻译与 Lara 官方匿名服务的请求协议、CSRF 短时缓存、固定节点边界、错误和取消。
 * 主要内容：覆盖两家服务的语言、分块、空白、槽协议、阿里 CSRF 5 分钟 TTL 缓存与失效单次重试、业务错误及取消边界。
 * 模块边界：使用可替换 HTTP 端口验证协议；真实可用性另由低频在线探测与隔离浏览器报告佐证。
 */
import {protectedDocumentLongMathParagraph} from './fixtures/documentLongMathParagraph';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {resetAlibabaCsrfCache, translateOfficialFreeWebText, translateOfficialFreeWebProvider, type OfficialFreeWebProvider} from '@/src/providers/translation/free-official-web';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {parseTranslationSlots, serializeTranslationSlots} from '@/src/core/translation/serialization';

const providers: OfficialFreeWebProvider[] = ['alibabaFree', 'laraFree'];
const fetchMock = vi.fn<typeof fetch>();
function response(provider: OfficialFreeWebProvider, translation: unknown = '中文译文'): Response {
    return Response.json(provider === 'alibabaFree'
        ? {success: true, data: {translateText: translation}}
        : {status: 200, content: {translations: [{translation}]}});
}
function install(provider: OfficialFreeWebProvider, token = 'anonymous-csrf'): void {
    fetchMock.mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith('/csrftoken')) return Response.json({token, headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'});
        return response(provider);
    });
}
const responseStages = [
    ['alibabaFree', 'csrf'], ['alibabaFree', 'translation'],
    ['laraFree', 'translation'],
] as const;

function installBeforeResponse(provider: OfficialFreeWebProvider, stage: typeof responseStages[number][1]): void {
    if (provider === 'alibabaFree' && stage === 'translation') {
        fetchMock.mockResolvedValueOnce(Response.json({token: 'anonymous-csrf', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}));
    }
}

function streamingResponse(status: number) {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({start(controller) {body = controller;}, cancel}), {
        status, headers: {'Retry-After': '60'},
    });
    return {response, body, cancel};
}
beforeEach(() => {vi.restoreAllMocks(); vi.useRealTimers(); resetAlibabaCsrfCache(); fetchMock.mockReset(); setRuntimeFetch(fetchMock);});
afterEach(() => {resetAlibabaCsrfCache(); vi.useRealTimers(); setRuntimeFetch();});

describe('official anonymous web translation providers', () => {
    it.each(responseStages)('%s %s cancels a streaming HTTP failure without waiting for EOF or cleanup', async (provider, stage) => {
        installBeforeResponse(provider, stage);
        const {response, cancel} = streamingResponse(429);
        fetchMock.mockResolvedValueOnce(response);
        const pending = translateOfficialFreeWebText(provider, 'Hello', 'en', 'zh-Hans')
            .catch(error => error);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        expect(cancel).toHaveBeenCalledOnce();
        await expect(pending).resolves.toMatchObject({statusCode: 429, retryAfterMs: 60000});
        expect(fetchMock).toHaveBeenCalledTimes(stage === 'translation' && provider === 'alibabaFree' ? 2 : 1);
    });

    it.each(responseStages)('%s %s cancels a late response and preserves owner cancellation if cleanup rejects', async (provider, stage) => {
        installBeforeResponse(provider, stage);
        const controller = new AbortController();
        const reason = new Error('owner cancelled before headers');
        const {response, cancel} = streamingResponse(200);
        cancel.mockImplementationOnce(() => Promise.reject(new Error('cleanup failure')));
        let deliver!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {deliver = resolve;}));
        const pending = translateOfficialFreeWebText(provider, 'Hello', 'en', 'zh-Hans', controller.signal)
            .catch(error => error);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        controller.abort(reason);
        deliver(response);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        expect(cancel).toHaveBeenCalledOnce();
        await expect(pending).resolves.toBe(reason);
        expect(fetchMock).toHaveBeenCalledTimes(stage === 'translation' && provider === 'alibabaFree' ? 2 : 1);
    });

    it.each(providers)('%s sends every actual mathematical token intact across bounded requests', async provider => {
        const packet = protectedDocumentLongMathParagraph(), observed: string[] = [];
        fetchMock.mockImplementation(async (input, init) => {
            const url = String(input);
            if (url.endsWith('/csrftoken')) return Response.json({token: 'anonymous-csrf', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'});
            const text = provider === 'alibabaFree' ? (init!.body as FormData).get('query') as string : JSON.parse(String(init?.body)).q;
            observed.push(text); return response(provider, text);
        });
        const slots = serializeTranslationSlots([packet.text, 'tail'], 'protected-official');
        expect(parseTranslationSlots(slots, await translateOfficialFreeWebText(provider, slots.payload, 'en', 'zh-Hans'))).toEqual([packet.text, 'tail']);
        expect(observed.every(text => [...text].length <= 1000 && !text.includes('___FLUENTREAD'))).toBe(true);
        for (const token of packet.tokens) expect(observed.filter(text => text.includes(token))).toHaveLength(1);
    });

    it.each(providers)('%s 直连官方节点且保留换行、空白和完整文本槽', async provider => {
        install(provider);
        const slots = serializeTranslationSlots([' Hello \r\n World ', '  ', 'Next'], 'official-test');
        const translated = await translateOfficialFreeWebText(provider, slots.payload, 'en', 'zh-Hans');
        expect(parseTranslationSlots(slots, translated)).toEqual([' 中文译文 \r\n 中文译文 ', '  ', '中文译文']);
        const domains = new Set(['translate.alibaba.com', 'webapi.laratranslate.com']);
        for (const [url, init] of fetchMock.mock.calls) {
            expect(domains.has(new URL(String(url)).hostname)).toBe(true);
            expect(init?.credentials).toBe('omit');
            expect(init?.headers ?? {}).not.toHaveProperty('Cookie');
        }
    });

    it('阿里只接受固定 CSRF 头并用 multipart 正确发送文本和语言', async () => {
        install('alibabaFree');
        await translateOfficialFreeWebText('alibabaFree', 'Hello', 'auto', 'zh-Hant');
        const init = fetchMock.mock.calls[1]![1]!;
        expect(init.headers).toEqual({'X-XSRF-TOKEN_PROPERTY_ITEM': 'anonymous-csrf'});
        expect(init.body).toBeInstanceOf(FormData);
        expect(Object.fromEntries((init.body as FormData).entries())).toEqual({query: 'Hello', srcLang: 'auto', tgtLang: 'zh-tw', domain: 'general', _csrf: 'anonymous-csrf'});
    });

    it('阿里短时缓存 CSRF 并在 5 分钟 TTL 过期后重新拉取', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
        let tokenCount = 0;
        fetchMock.mockImplementation(async input => {
            if (String(input).endsWith('/csrftoken')) {
                tokenCount += 1;
                return Response.json({token: `csrf-${tokenCount}`, headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'});
            }
            return response('alibabaFree');
        });
        await expect(translateOfficialFreeWebText('alibabaFree', '😀'.repeat(1001), 'en', 'zh')).resolves.toBe('中文译文中文译文');
        await expect(translateOfficialFreeWebText('alibabaFree', 'Second', 'en', 'zh')).resolves.toBe('中文译文');
        expect(tokenCount).toBe(1);
        vi.advanceTimersByTime(5 * 60_000 - 1);
        await expect(translateOfficialFreeWebText('alibabaFree', 'Before expiry', 'en', 'zh')).resolves.toBe('中文译文');
        expect(tokenCount).toBe(1);
        vi.advanceTimersByTime(1);
        await expect(translateOfficialFreeWebText('alibabaFree', 'After expiry', 'en', 'zh')).resolves.toBe('中文译文');
        expect(tokenCount).toBe(2);
    });

    it.each([
        {name: 'HTTP 403', reject: () => new Response('forbidden', {status: 403})},
        {name: 'HTTP 401', reject: () => new Response('unauthorized', {status: 401})},
        {name: 'CSRF 业务码', reject: () => Response.json({success: false, httpStatusCode: 500, code: 'INVALID_CSRF_TOKEN'})},
        {name: 'XSRF 业务消息', reject: () => Response.json({success: false, httpStatusCode: 500, message: 'xsrf expired'})},
    ])('阿里命中缓存后遇到 $name 失效会清缓存并刷新重试一次', async ({reject}) => {
        let tokenCount = 0;
        let failOnce = false;
        fetchMock.mockImplementation(async input => {
            if (String(input).endsWith('/csrftoken')) {
                tokenCount += 1;
                return Response.json({token: `csrf-${tokenCount}`, headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'});
            }
            if (failOnce) {
                failOnce = false;
                return reject();
            }
            return response('alibabaFree');
        });
        await expect(translateOfficialFreeWebText('alibabaFree', 'Warmup', 'en', 'zh')).resolves.toBe('中文译文');
        expect(tokenCount).toBe(1);
        failOnce = true;
        await expect(translateOfficialFreeWebText('alibabaFree', 'Retry once', 'en', 'zh')).resolves.toBe('中文译文');
        expect(tokenCount).toBe(2);
        const lastPost = fetchMock.mock.calls.at(-1)![1]!;
        expect(lastPost.headers).toEqual({'X-XSRF-TOKEN_PROPERTY_ITEM': 'csrf-2'});
    });

    it('阿里新拉取的 CSRF 遇到 403 不原地死循环重试，且非 CSRF 错误不清空缓存', async () => {
        fetchMock
            .mockResolvedValueOnce(Response.json({token: 'fresh-bad', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}))
            .mockResolvedValueOnce(new Response('forbidden', {status: 403}))
            .mockResolvedValueOnce(Response.json({token: 'fresh-good', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}))
            .mockResolvedValueOnce(response('alibabaFree'))
            .mockResolvedValueOnce(new Response('server error', {status: 500}))
            .mockResolvedValueOnce(response('alibabaFree'));
        await expect(translateOfficialFreeWebText('alibabaFree', 'First', 'en', 'zh')).rejects.toMatchObject({statusCode: 403});
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await expect(translateOfficialFreeWebText('alibabaFree', 'Second', 'en', 'zh')).resolves.toBe('中文译文');
        await expect(translateOfficialFreeWebText('alibabaFree', 'Transient 500', 'en', 'zh')).rejects.toMatchObject({statusCode: 500});
        await expect(translateOfficialFreeWebText('alibabaFree', 'Still cached', 'en', 'zh')).resolves.toBe('中文译文');
        expect(fetchMock).toHaveBeenCalledTimes(6);
    });

    it('阿里并发缓存失效不会误清其他请求已刷新的新 CSRF，且取消后不发起刷新重试', async () => {
        install('alibabaFree', 'stale-token');
        await translateOfficialFreeWebText('alibabaFree', 'Warmup', 'en', 'zh');
        fetchMock.mockReset();

        // 模拟并发：请求 A 拿着旧缓存收到 403 时，缓存已被其他调用替换为新令牌。
        let releasePost!: (value: Response) => void;
        fetchMock
            .mockImplementationOnce(() => new Promise<Response>(resolve => {releasePost = resolve;}))
            .mockResolvedValueOnce(Response.json({token: 'newer-token', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}))
            .mockResolvedValueOnce(response('alibabaFree'));
        const pending = translateOfficialFreeWebText('alibabaFree', 'In flight', 'en', 'zh');
        resetAlibabaCsrfCache();
        releasePost(new Response('forbidden', {status: 403}));
        await expect(pending).resolves.toBe('中文译文');

        // 取消信号生效时遇到 403 不得发起刷新。
        const controller = new AbortController();
        fetchMock.mockReset().mockImplementationOnce(async () => {
            controller.abort();
            return new Response('forbidden', {status: 403});
        });
        await expect(translateOfficialFreeWebText('alibabaFree', 'Cancelled', 'en', 'zh', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('阿里刷新重试仍遇 CSRF 拒绝时清理失效令牌缓存，非对象错误安全传播，重试遇 500 保留新缓存', async () => {
        // 预热缓存 csrf-1
        install('alibabaFree', 'csrf-1');
        await expect(translateOfficialFreeWebText('alibabaFree', 'Warmup', 'en', 'zh')).resolves.toBe('中文译文');

        // 1) 缓存令牌 403 -> 刷新得 csrf-2 -> 重试也 403 -> 必须清空 csrf-2，下次请求重新拉取 csrf-3。
        fetchMock.mockReset()
            .mockResolvedValueOnce(new Response('forbidden', {status: 403}))
            .mockResolvedValueOnce(Response.json({token: 'csrf-2', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}))
            .mockResolvedValueOnce(new Response('forbidden again', {status: 403}))
            .mockResolvedValueOnce(Response.json({token: 'csrf-3', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}))
            .mockResolvedValueOnce(response('alibabaFree'));
        await expect(translateOfficialFreeWebText('alibabaFree', 'Double 403', 'en', 'zh')).rejects.toMatchObject({statusCode: 403});
        await expect(translateOfficialFreeWebText('alibabaFree', 'Fresh after clear', 'en', 'zh')).resolves.toBe('中文译文');
        expect(fetchMock.mock.calls.at(-1)![1]!.headers).toEqual({'X-XSRF-TOKEN_PROPERTY_ITEM': 'csrf-3'});

        // 2) 重试遇 403 前缓存已被其他请求替换时，不误清较新的缓存。
        let releaseRetry!: (value: Response) => void;
        fetchMock.mockReset()
            .mockResolvedValueOnce(new Response('forbidden', {status: 403}))
            .mockResolvedValueOnce(Response.json({token: 'csrf-4', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}))
            .mockImplementationOnce(() => new Promise<Response>(resolve => {releaseRetry = resolve;}))
            .mockResolvedValueOnce(Response.json({token: 'csrf-5', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}))
            .mockResolvedValueOnce(response('alibabaFree'))
            .mockResolvedValueOnce(response('alibabaFree'));
        const pendingRetry = translateOfficialFreeWebText('alibabaFree', 'Concurrent retry', 'en', 'zh');
        await vi.waitFor(() => expect(releaseRetry).toBeTypeOf('function'));
        resetAlibabaCsrfCache();
        await expect(translateOfficialFreeWebText('alibabaFree', 'Concurrent winner', 'en', 'zh')).resolves.toBe('中文译文');
        releaseRetry(new Response('forbidden stale retry', {status: 403}));
        await expect(pendingRetry).rejects.toMatchObject({statusCode: 403});
        await expect(translateOfficialFreeWebText('alibabaFree', 'Reuse csrf-5', 'en', 'zh')).resolves.toBe('中文译文');
        expect(fetchMock.mock.calls.at(-1)![1]!.headers).toEqual({'X-XSRF-TOKEN_PROPERTY_ITEM': 'csrf-5'});

        // 3) 重试遇 500（非 CSRF 错误）时保留刷新后的新缓存。
        fetchMock.mockReset()
            .mockResolvedValueOnce(new Response('forbidden', {status: 403}))
            .mockResolvedValueOnce(Response.json({token: 'csrf-6', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}))
            .mockResolvedValueOnce(new Response('server error', {status: 500}))
            .mockResolvedValueOnce(response('alibabaFree'));
        await expect(translateOfficialFreeWebText('alibabaFree', 'Retry 500', 'en', 'zh')).rejects.toMatchObject({statusCode: 500});
        await expect(translateOfficialFreeWebText('alibabaFree', 'Reuse csrf-6', 'en', 'zh')).resolves.toBe('中文译文');
        expect(fetchMock.mock.calls.at(-1)![1]!.headers).toEqual({'X-XSRF-TOKEN_PROPERTY_ITEM': 'csrf-6'});

        // 4) 非对象 / null 拒绝值由 isCsrfRejection 安全返回 false 并原样抛出。
        fetchMock.mockReset()
            .mockRejectedValueOnce(null)
            .mockRejectedValueOnce('raw string rejection');
        await expect(translateOfficialFreeWebText('alibabaFree', 'Null reject', 'en', 'zh')).rejects.toBeNull();
        await expect(translateOfficialFreeWebText('alibabaFree', 'String reject', 'en', 'zh')).rejects.toBe('raw string rejection');
    });

    it('Lara 拼接完整句子结果并显式保留自动来源与繁体目标语言', async () => {
        fetchMock.mockResolvedValueOnce(Response.json({status: 200, content: {translations: [{translation: '第一句。'}, {translation: '第二句。'}]}}));
        await expect(translateOfficialFreeWebText('laraFree', 'First. Second.', 'auto', 'zh-cn')).resolves.toBe('第一句。第二句。');
        expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({q: 'First. Second.', source: '', target: 'zh-CN'});
        install('laraFree');
        await translateOfficialFreeWebText('laraFree', 'Hello', 'en', 'zh-Hant');
        expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).target).toBe('zh-TW');
    });

    it.each(providers)('%s 按 Unicode 码点分块并处理普通语言方向', async provider => {
        install(provider);
        await expect(translateOfficialFreeWebText(provider, '😀'.repeat(1001), 'en', 'fr')).resolves.toBe('中文译文中文译文');
        const calls = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
        expect(calls).toHaveLength(2);
        const texts = calls.map(([, init]) => init?.body instanceof FormData ? init.body.get('query') : JSON.parse(String(init?.body)).q);
        expect(texts).toEqual(['😀'.repeat(1000), '😀']);
    });

    it.each(providers)('%s 不请求空白、相同语言或非法输入', async provider => {
        await expect(translateOfficialFreeWebText(provider, ' \r\n', 'auto', 'zh')).resolves.toBe(' \r\n');
        await expect(translateOfficialFreeWebText(provider, 'Hello', 'en', 'en')).resolves.toBe('Hello');
        for (const [text, from, to] of [[42, 'en', 'zh'], ['Hello', 'en', 'auto'], ['Hello', 'bad@lang', 'zh'], ['Hello', 'en', '']]) {
            await expect(translateOfficialFreeWebText(provider, text as string, String(from), String(to))).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(providers)('%s 拒绝空译文及 malformed 响应', async provider => {
        for (const value of ['', null, 123, '   ']) {
            resetAlibabaCsrfCache();
            install(provider);
            if (provider === 'alibabaFree') fetchMock.mockResolvedValueOnce(Response.json({token: 'anonymous-csrf', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}));
            fetchMock.mockResolvedValueOnce(response(provider, value));
            await expect(translateOfficialFreeWebText(provider, 'Hello', 'en', 'zh')).rejects.toMatchObject({freeFailure: 'unavailable'});
        }
    });

    it.each([null, {}, {token: 'secret', headerName: 'Authorization'}, {token: '\r\nunsafe', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}])('阿里拒绝错误的网页参数 %#', async value => {
        fetchMock.mockResolvedValue(Response.json(value));
        await expect(translateOfficialFreeWebText('alibabaFree', 'Hello', 'en', 'zh')).rejects.toMatchObject({statusCode: 502});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([null, {}, {status: 200}, {status: 200, content: {translations: []}}, {status: 200, content: {translations: [null]}}])('Lara 拒绝不完整结果 %#', async value => {
        fetchMock.mockResolvedValue(Response.json(value));
        await expect(translateOfficialFreeWebText('laraFree', 'Hello', 'en', 'zh')).rejects.toMatchObject({statusCode: 502});
    });

    it.each([400, 401, 402, 429, 456, 503])('业务状态 %s 正确分类且不泄漏正文', async status => {
        for (const provider of providers) {
            resetAlibabaCsrfCache();
            fetchMock.mockReset(); install(provider);
            if (provider === 'alibabaFree') fetchMock.mockResolvedValueOnce(Response.json({token: 'anonymous-csrf', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'}));
            fetchMock.mockResolvedValueOnce(Response.json(provider === 'alibabaFree'
                ? {success: false, httpStatusCode: status, message: 'private text'}
                : {status, message: 'private text'}));
            const error = await translateOfficialFreeWebText(provider, 'Hello', 'en', 'zh').catch(error => error);
            expect(error.statusCode).toBe(status);
            expect(error.message).not.toContain('private');
        }
    });

    it.each(providers)('%s 保留 HTTP Retry-After 和 JSON 安全错误', async provider => {
        fetchMock.mockResolvedValue(new Response('private text', {status: 429, headers: {'Retry-After': '60'}}));
        await expect(translateOfficialFreeWebText(provider, 'Hello', 'en', 'zh')).rejects.toMatchObject({statusCode: 429, retryAfterMs: 60000});
        fetchMock.mockResolvedValue(new Response('private text'));
        await expect(translateOfficialFreeWebText(provider, 'Hello', 'en', 'zh')).rejects.not.toThrow('private');
    });

    it.each(providers)('%s 取消后不请求下一块或读取迟到结果', async provider => {
        const controller = new AbortController(); controller.abort();
        await expect(translateOfficialFreeWebText(provider, 'Hello', 'en', 'zh', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).not.toHaveBeenCalled();
        const later = new AbortController();
        fetchMock.mockImplementation(async () => {later.abort(); return response(provider);});
        await expect(translateOfficialFreeWebText(provider, 'Hello', 'en', 'zh', later.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('provider 请求边界传递冻结语言与取消信号', async () => {
        install('laraFree'); const controller = new AbortController();
        await expect(translateOfficialFreeWebProvider('laraFree', {origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans', abortSignal: controller.signal})).resolves.toBe('中文译文');
        expect(fetchMock.mock.calls[0]![1]?.signal).toBe(controller.signal);
    });
});
