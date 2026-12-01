/**
 * @file tests/freePublicWebProviders.test.ts
 * 文件职责：验证 360 翻译、iTranslate、Translate.com、PONS 与 Wikimedia MinT 五个免密钥官方节点的请求协议、语言守卫、分块、错误与取消边界。
 * 主要内容：覆盖五家服务的匿名端点、语言映射、360 中英守卫、Translate.com 自动检测、Wikimedia MinT 本地语种识别与繁体目标拒绝、全文文本槽与空白保留、业务错误、流式失败响应体取消和中止语义。
 * 模块边界：使用可替换 HTTP 端口验证确定性协议；真实在线可用性另由低频实测佐证。
 */
import {protectedDocumentLongMathParagraph} from './fixtures/documentLongMathParagraph';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {translatePublicFreeWebText, translatePublicFreeWebProvider, type PublicFreeWebProvider} from '@/src/providers/translation/free-public-web';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {parseTranslationSlots, serializeTranslationSlots} from '@/src/core/translation/serialization';

const providers: PublicFreeWebProvider[] = ['so360Free', 'itranslateFree', 'translateComFree', 'ponsFree', 'wikimediaMintFree'];
const fetchMock = vi.fn<typeof fetch>();

function response(provider: PublicFreeWebProvider, translation: unknown = '中文译文'): Response {
    if (provider === 'so360Free') return Response.json({error: 0, data: {fanyi: translation}});
    if (provider === 'itranslateFree') return Response.json({target: {text: translation}});
    if (provider === 'translateComFree') return Response.json({result: 'success', translated_text: translation});
    if (provider === 'ponsFree') return Response.json({text: translation});
    return Response.json({translation});
}

function install(provider: PublicFreeWebProvider): void {
    fetchMock.mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith('/ajax_lang_auto_detect')) return Response.json({result: 'success', language: 'en'});
        return response(provider);
    });
}

function streamingResponse(status: number) {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const resp = new Response(new ReadableStream<Uint8Array>({start(controller) {body = controller;}, cancel}), {
        status, headers: {'Retry-After': '60'},
    });
    return {response: resp, body, cancel};
}

function extractRequestedText(provider: PublicFreeWebProvider, init?: RequestInit): string {
    if (provider === 'so360Free') return new URLSearchParams(String(init?.body)).get('query')!;
    if (provider === 'translateComFree') return new URLSearchParams(String(init?.body)).get('text_to_translate')!;
    const body = JSON.parse(String(init?.body));
    if (provider === 'itranslateFree') return body.source.text;
    if (provider === 'ponsFree') return body.text;
    return body.content;
}

beforeEach(() => {vi.restoreAllMocks(); fetchMock.mockReset(); setRuntimeFetch(fetchMock);});
afterEach(() => setRuntimeFetch());

describe('public anonymous web translation providers', () => {
    it.each(providers)('%s cancels a streaming HTTP failure without waiting for EOF or cleanup', async provider => {
        const {response: resp, cancel} = streamingResponse(429);
        fetchMock.mockResolvedValueOnce(resp);
        const pending = translatePublicFreeWebText(provider, 'Hello', 'en', 'zh-Hans').catch(error => error);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        expect(cancel).toHaveBeenCalledOnce();
        await expect(pending).resolves.toMatchObject({statusCode: 429, retryAfterMs: 60000});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each(providers)('%s cancels a late response and preserves owner cancellation if cleanup rejects', async provider => {
        const controller = new AbortController();
        const reason = new Error('owner cancelled before headers');
        const {response: resp, cancel} = streamingResponse(200);
        cancel.mockImplementationOnce(() => Promise.reject(new Error('cleanup failure')));
        let deliver!: (value: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {deliver = resolve;}));
        const pending = translatePublicFreeWebText(provider, 'Hello', 'en', 'zh-Hans', controller.signal).catch(error => error);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        controller.abort(reason);
        deliver(resp);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        expect(cancel).toHaveBeenCalledOnce();
        await expect(pending).resolves.toBe(reason);
    });

    it.each(providers)('%s sends every mathematical token intact across bounded requests', async provider => {
        const packet = protectedDocumentLongMathParagraph();
        const observed: string[] = [];
        fetchMock.mockImplementation(async (_input, init) => {
            const text = extractRequestedText(provider, init);
            observed.push(text);
            return response(provider, text);
        });
        const slots = serializeTranslationSlots([packet.text, 'tail'], 'protected-public');
        expect(parseTranslationSlots(slots, await translatePublicFreeWebText(provider, slots.payload, 'en', 'zh-Hans'))).toEqual([packet.text, 'tail']);
        expect(observed.every(text => [...text].length <= 1000 && !text.includes('___FLUENTREAD'))).toBe(true);
        for (const token of packet.tokens) expect(observed.filter(text => text.includes(token))).toHaveLength(1);
    });

    it.each(providers)('%s 直连固定官方节点且保留换行、空白和完整文本槽', async provider => {
        install(provider);
        const slots = serializeTranslationSlots([' Hello \r\n World ', '  ', 'Next'], 'public-test');
        const translated = await translatePublicFreeWebText(provider, slots.payload, 'en', 'zh-Hans');
        expect(parseTranslationSlots(slots, translated)).toEqual([' 中文译文 \r\n 中文译文 ', '  ', '中文译文']);
        const domains = new Set(['fanyi.so.com', 'web-api.itranslateapp.com', 'www.translate.com', 'api.pons.com', 'translate.wmcloud.org']);
        for (const [url, init] of fetchMock.mock.calls) {
            expect(domains.has(new URL(String(url)).hostname)).toBe(true);
            expect(init?.credentials).toBe('omit');
            expect(init?.headers ?? {}).not.toHaveProperty('Cookie');
        }
    });

    it('360 翻译处理中英互译、自动检测并拒绝非中英、繁体及同向输入', async () => {
        install('so360Free');
        await translatePublicFreeWebText('so360Free', 'Good morning', 'auto', 'zh-Hans');
        expect(new URLSearchParams(String(fetchMock.mock.calls[0]![1]?.body)).get('eng')).toBe('1');
        expect(fetchMock.mock.calls[0]![1]?.headers).toEqual({'Content-Type': 'application/x-www-form-urlencoded', pro: 'fanyi'});

        await translatePublicFreeWebText('so360Free', '今天天气真好', 'auto', 'en');
        expect(new URLSearchParams(String(fetchMock.mock.calls[1]![1]?.body)).get('eng')).toBe('0');

        await translatePublicFreeWebText('so360Free', '今天天气真好', 'zh-CN', 'en');
        expect(new URLSearchParams(String(fetchMock.mock.calls[2]![1]?.body)).get('eng')).toBe('0');

        // 单个希腊字母属于科技文本，不误判为不支持的文字体系
        await translatePublicFreeWebText('so360Free', 'α particle speed', 'auto', 'zh-Hans');
        expect(fetchMock).toHaveBeenCalledTimes(4);

        fetchMock.mockClear();
        for (const [text, from, to] of [
            ['おはようございます', 'auto', 'zh-Hans'],
            ['Bonjour tout le monde comment allez-vous aujourd’hui', 'auto', 'zh-Hans'],
            ['繁體中文測試內容', 'auto', 'en'],
            ['Hello', 'en', 'en'],
            ['Hello', 'en', 'zh-Hant'],
            ['Hello', 'fr', 'zh-Hans'],
            ['Hello', 'en', 'ja'],
        ]) {
            await expect(translatePublicFreeWebText('so360Free', text, from, to)).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('iTranslate 与 PONS 支持原生 auto、简繁体目标及其他语种', async () => {
        install('itranslateFree');
        await translatePublicFreeWebText('itranslateFree', 'Hello', 'auto', 'zh-Hans');
        expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({source: {dialect: 'auto', text: 'Hello'}, target: {dialect: 'zh-CN'}});
        await translatePublicFreeWebText('itranslateFree', 'Hello', 'en', 'zh-Hant');
        expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({source: {dialect: 'en', text: 'Hello'}, target: {dialect: 'zh-TW'}});
        await translatePublicFreeWebText('itranslateFree', 'Hello', 'en', 'ja');
        expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toEqual({source: {dialect: 'en', text: 'Hello'}, target: {dialect: 'ja'}});

        fetchMock.mockClear();
        install('ponsFree');
        await translatePublicFreeWebText('ponsFree', 'Hello', 'auto', 'zh-Hans');
        const autoBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
        expect(autoBody).toMatchObject({targetLanguage: 'zh-cn', text: 'Hello'});
        expect(autoBody).not.toHaveProperty('sourceLanguage');
        await translatePublicFreeWebText('ponsFree', 'Hello', 'en-US', 'zh-Hant');
        expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toMatchObject({sourceLanguage: 'en', targetLanguage: 'zh-tw', text: 'Hello'});
        await translatePublicFreeWebText('ponsFree', 'Hello', 'en', 'de');
        expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toMatchObject({sourceLanguage: 'en', targetLanguage: 'de', text: 'Hello'});
    });

    it('Translate.com 在 auto 时先检测一次语种，映射简繁体并在同语种时短路返回', async () => {
        install('translateComFree');
        await translatePublicFreeWebText('translateComFree', 'Hello world', 'auto', 'zh-Hans');
        expect(String(fetchMock.mock.calls[0]![0])).toContain('/ajax_lang_auto_detect');
        const translateBody = new URLSearchParams(String(fetchMock.mock.calls[1]![1]?.body));
        expect(Object.fromEntries(translateBody.entries())).toEqual({
            text_to_translate: 'Hello world',
            source_lang: 'en',
            translated_lang: 'zh',
            use_cache_only: 'false',
        });

        fetchMock.mockClear();
        install('translateComFree');
        await translatePublicFreeWebText('translateComFree', 'Hello world', 'en-US', 'zh-Hant');
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(new URLSearchParams(String(fetchMock.mock.calls[0]![1]?.body)).get('translated_lang')).toBe('zh-TW');

        // 自动检测发现与目标语种相同时直接返回原文
        fetchMock.mockClear();
        install('translateComFree');
        await expect(translatePublicFreeWebText('translateComFree', 'Hello world', 'auto', 'en')).resolves.toBe('Hello world');
        expect(fetchMock).toHaveBeenCalledOnce();

        // 自动检测返回异常结构或 must_log_in 业务错误
        fetchMock.mockResolvedValueOnce(Response.json({result: 'error'}));
        await expect(translatePublicFreeWebText('translateComFree', 'Hello', 'auto', 'zh-Hans')).rejects.toMatchObject({statusCode: 502, freeFailure: 'unavailable'});

        fetchMock.mockResolvedValueOnce(Response.json({result: 'error', message: 'must_log_in'}));
        await expect(translatePublicFreeWebText('translateComFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 403, freeFailure: 'blocked'});

        fetchMock.mockResolvedValueOnce(Response.json({result: 'error', message: 'other'}));
        await expect(translatePublicFreeWebText('translateComFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502, freeFailure: 'unavailable'});
    });

    it('Wikimedia MinT 使用本地高置信度识别处理 auto，接受繁体源文并拒绝繁体目标', async () => {
        install('wikimediaMintFree');
        const englishSentence = 'Good morning, this is a complete English sentence that should be clearly identified as English for machine translation.';
        await translatePublicFreeWebText('wikimediaMintFree', englishSentence, 'auto', 'zh-Hans');
        expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
            content: englishSentence,
            source_language: 'en',
            target_language: 'zh',
            format: 'text',
        });

        await translatePublicFreeWebText('wikimediaMintFree', '今天天氣真不錯，適合出去散步。', 'auto', 'en');
        expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toMatchObject({source_language: 'zh', target_language: 'en'});

        await translatePublicFreeWebText('wikimediaMintFree', '今天天氣真不錯', 'zh-Hant', 'en');
        expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toMatchObject({source_language: 'zh', target_language: 'en'});

        fetchMock.mockClear();
        // 繁体目标显式拒绝；低置信度短词无法可靠识别源语言时也交回换线
        await expect(translatePublicFreeWebText('wikimediaMintFree', 'Hello world', 'en', 'zh-Hant')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        await expect(translatePublicFreeWebText('wikimediaMintFree', 'ok', 'auto', 'zh-Hans')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(providers)('%s 按 Unicode 码点分块并正确处理空白与非法输入', async provider => {
        install(provider);
        await expect(translatePublicFreeWebText(provider, '😀'.repeat(1001), 'en', 'zh-Hans')).resolves.toBe('中文译文中文译文');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls.map(([, init]) => extractRequestedText(provider, init))).toEqual(['😀'.repeat(1000), '😀']);

        fetchMock.mockClear();
        await expect(translatePublicFreeWebText(provider, ' \r\n', 'auto', 'zh')).resolves.toBe(' \r\n');
        for (const [text, from, to] of [[42, 'en', 'zh'], ['Hello', 'en', 'auto'], ['Hello', 'bad@lang', 'zh'], ['Hello', 'en', '']]) {
            await expect(translatePublicFreeWebText(provider, text as string, String(from), String(to))).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(providers)('%s 拒绝空译文、异常业务码、破坏文本槽和非法 JSON', async provider => {
        for (const value of ['', null, 123, '   ']) {
            fetchMock.mockResolvedValueOnce(response(provider, value));
            await expect(translatePublicFreeWebText(provider, 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'unavailable'});
        }
        fetchMock.mockResolvedValueOnce(new Response('not json'));
        await expect(translatePublicFreeWebText(provider, 'Hello', 'en', 'zh-Hans')).rejects.not.toThrow('not json');

        // 译文夹带本包槽标记时重建失败并抛出 unavailable
        const slots = serializeTranslationSlots(['Hello'], 'slot-corrupt');
        fetchMock.mockResolvedValueOnce(response(provider, slots.starts[0]));
        await expect(translatePublicFreeWebText(provider, slots.payload, 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502, freeFailure: 'unavailable'});
    });

    it('360 业务错误码非 0 时抛出 unavailable', async () => {
        fetchMock.mockResolvedValueOnce(Response.json({error: 1, data: {fanyi: 'ignored'}}));
        await expect(translatePublicFreeWebText('so360Free', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502, freeFailure: 'unavailable'});
    });

    it.each(providers)('%s 取消后不请求且不消费迟到结果', async provider => {
        const controller = new AbortController();
        controller.abort();
        await expect(translatePublicFreeWebText(provider, 'Hello', 'en', 'zh-Hans', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).not.toHaveBeenCalled();

        const later = new AbortController();
        fetchMock.mockImplementation(async () => {later.abort(); return response(provider);});
        await expect(translatePublicFreeWebText(provider, 'Hello', 'en', 'zh-Hans', later.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('provider 请求边界传递冻结语言与取消信号', async () => {
        install('ponsFree');
        const controller = new AbortController();
        await expect(translatePublicFreeWebProvider('ponsFree', {
            origin: 'Hello',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            abortSignal: controller.signal,
        })).resolves.toBe('中文译文');
        expect(fetchMock.mock.calls[0]![1]?.signal).toBe(controller.signal);
    });
});
