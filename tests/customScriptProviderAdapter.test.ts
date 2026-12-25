import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {withProviderSnapshot} from './helpers/providerSnapshot';

import customScript, {CUSTOM_SCRIPT_MAX_RESPONSE_CHARS} from '@/src/providers/translation/customScript';
import {getCustomScriptTemplate} from '@/src/core/config/customScriptTemplates';
import type {CustomScriptProvider} from '@/src/core/config/customScriptProvider';
import {
    buildCustomProviderRequest,
    CustomProviderBridgeError,
    parseCustomProviderResponse,
} from '@/src/core/sandbox/customProviderBridge';
import {runProviderTransformScript} from '@/src/core/sandbox/transforms';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import type {TranslationProviderRequest} from '@/src/services/translation/types';

const generic = getCustomScriptTemplate('generic-json')!;
const SERVICE = 'custom-script:t1';

const provider = (overrides: Partial<CustomScriptProvider> = {}): CustomScriptProvider => ({
    id: SERVICE,
    name: '脚本',
    endpoint: generic.endpoint,
    buildRequestScript: generic.buildRequestScript,
    parseResponseScript: generic.parseResponseScript,
    timeoutMs: 15_000,
    ...overrides,
});

function request(
    overrides: Record<string, unknown> = {},
    config: {providers?: CustomScriptProvider[]; token?: Record<string, string>; service?: string} = {},
): TranslationProviderRequest<string> {
    return withProviderSnapshot({origin: 'Hello', ...overrides}, {
        service: config.service ?? SERVICE,
        from: 'auto',
        to: 'zh-Hans',
        token: config.token ?? {},
        customScriptProviders: config.providers ?? [provider()],
    }) as TranslationProviderRequest<string>;
}

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), {status: 200, ...init});
const fetchMock = vi.fn<typeof fetch>();

async function nextTick(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
}

beforeAll(async () => {
    // 预热 QuickJS WASM，避免后续假定时器用例把模块初始化计入超时。
    await runProviderTransformScript('return 1;', {});
});

afterEach(() => {
    fetchMock.mockReset();
    setRuntimeFetch();
    vi.useRealTimers();
});

describe('脚本翻译 provider 适配器', () => {
    it('经沙箱构造请求、发出受限 fetch，并由解析脚本得到译文', async () => {
        setRuntimeFetch(fetchMock);
        fetchMock.mockResolvedValue(json({translations: ['你好']}));

        await expect(customScript(request({}, {token: {[SERVICE]: ' key-1 '}}))).resolves.toBe('你好');

        const [url, init] = fetchMock.mock.calls[0]!;
        expect(url).toBe('https://api.example.com/translate');
        expect(init).toMatchObject({
            method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
            headers: {'Content-Type': 'application/json', Authorization: 'Bearer key-1'},
        });
        expect(JSON.parse(String(init!.body))).toMatchObject({text: ['Hello'], target: 'zh-Hans'});
        expect(init!.signal).toBeInstanceOf(AbortSignal);
    });

    it('serviceOverride 优先于默认服务，未配置 Key 时脚本收不到 apiKey，GET 不带 body，响应头与正文传给解析脚本', async () => {
        setRuntimeFetch(fetchMock);
        fetchMock.mockResolvedValue(new Response('plain text', {headers: {'X-Test': 'ok'}}));
        const probe = provider({
            id: 'custom-script:probe',
            buildRequestScript: "return {url: input.endpoint, method: 'GET', headers: {'X-Key': String(input.apiKey)}};",
            parseResponseScript: "return input.headers['x-test'] + ':' + input.body + ':' + String(input.json);",
        });

        await expect(customScript(request(
            {serviceOverride: 'custom-script:probe', requestTimeoutMs: 0},
            {providers: [provider(), probe], service: SERVICE},
        ))).resolves.toBe('ok:plain text:undefined');

        const init = fetchMock.mock.calls[0]![1]!;
        expect(init.method).toBe('GET');
        expect(init).not.toHaveProperty('body');
        expect(init.headers).toEqual({'X-Key': 'undefined'});
    });

    it('服务被删除时在任何网络请求之前失败', async () => {
        setRuntimeFetch(fetchMock);
        await expect(customScript(request({}, {providers: []}))).rejects.toThrow('脚本翻译服务不存在或已被删除');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('非 2xx 只暴露状态码，不回显响应正文', async () => {
        setRuntimeFetch(fetchMock);
        fetchMock.mockResolvedValue(new Response('token=secret-body', {status: 503, headers: {'Retry-After': '3'}}));

        const error = await customScript(request()).catch((failure: Error) => failure);
        expect(error).toMatchObject({message: '脚本翻译服务请求失败: 503', statusCode: 503});
        expect(String((error as Error).message)).not.toContain('secret-body');
    });

    it('拒绝超过上限的响应，无论大小来自 Content-Length 还是实际正文（含 chunked 流截断、取消与无 body 回退）', async () => {
        setRuntimeFetch(fetchMock);
        fetchMock.mockResolvedValueOnce(new Response('x', {headers: {'Content-Length': String(CUSTOM_SCRIPT_MAX_RESPONSE_CHARS * 4 + 1)}}));
        await expect(customScript(request())).rejects.toThrow('脚本翻译服务响应过大');
        // 多字节 CJK 响应字节数大于字符上限但未超过 4x 字节上限时应正常解析通过
        const cjkText = '汉'.repeat(40_000);
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({text: cjkText}), {
            headers: {'content-type': 'application/json', 'Content-Length': '120011'},
        }));
        await expect(customScript(request())).resolves.toBe(cjkText);
        fetchMock.mockResolvedValueOnce(new Response('x'.repeat(CUSTOM_SCRIPT_MAX_RESPONSE_CHARS + 1)));
        await expect(customScript(request())).rejects.toThrow('脚本翻译服务响应过大');

        // 无 Content-Length 的 chunked 流超过 4x 字符字节上限时提前取消底层流
        let cancelled = false;
        let pulled = 0;
        const encoder = new TextEncoder();
        const oversizedStream = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled += 1;
                controller.enqueue(encoder.encode('x'.repeat(120_000)));
            },
            cancel() {
                cancelled = true;
            },
        });
        fetchMock.mockResolvedValueOnce(new Response(oversizedStream, {status: 200}));
        await expect(customScript(request())).rejects.toThrow('脚本翻译服务响应过大');
        expect(cancelled).toBe(true);
        expect(pulled).toBeLessThan(6);

        // 流式读取期间触发取消时保留 AbortError，不误报响应过大
        const controller = new AbortController();
        const abortingStream = new ReadableStream<Uint8Array>({
            start() {
                setTimeout(() => controller.abort(), 5);
            },
            pull() {
                return new Promise(() => undefined);
            },
        });
        fetchMock.mockResolvedValueOnce(new Response(abortingStream, {status: 200}));
        await expect(customScript(request({abortSignal: controller.signal}))).rejects.toMatchObject({name: 'AbortError'});

        // 无 body 的最小 Response 对象回退至 response.text()
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: new Headers({'Content-Type': 'application/json'}),
            body: null,
            text: async () => JSON.stringify({translations: ['你好']}),
        } as unknown as Response);
        await expect(customScript(request())).resolves.toBe('你好');
    });

    it('传输失败保留原始错误；非 Error 抛出被归一为稳定文案', async () => {
        setRuntimeFetch(fetchMock);
        const networkError = new TypeError('Failed to fetch');
        fetchMock.mockRejectedValueOnce(networkError);
        await expect(customScript(request())).rejects.toBe(networkError);
        fetchMock.mockRejectedValueOnce('boom');
        await expect(customScript(request())).rejects.toThrow('脚本翻译服务请求失败');
    });

    it('脚本返回非公网或非 HTTPS 地址时由 SSRF 守卫拒绝，且不发请求', async () => {
        setRuntimeFetch(fetchMock);
        for (const url of ['http://api.example.com/t', 'https://127.0.0.1/t', 'https://localhost/t', 'https://10.0.0.5/t']) {
            const bad = provider({id: 'custom-script:bad', buildRequestScript: `return {url: ${JSON.stringify(url)}};`});
            await expect(customScript(request({}, {providers: [bad], service: 'custom-script:bad'})))
                .rejects.toMatchObject({code: 'INVALID_REQUEST_URL'});
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('脚本异常与非法解析结果映射为稳定桥错误', async () => {
        setRuntimeFetch(fetchMock);
        const throws = provider({id: 'custom-script:throws', buildRequestScript: "throw new Error('leak ' + input.apiKey);"});
        const failure = await customScript(request({}, {providers: [throws], service: 'custom-script:throws', token: {'custom-script:throws': 'sk-secret'}}))
            .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(CustomProviderBridgeError);
        expect(failure).toMatchObject({code: 'SANDBOX_ERROR'});
        expect(String((failure as Error).message)).not.toContain('sk-secret');

        const badParse = provider({id: 'custom-script:badparse', parseResponseScript: 'return 42;'});
        fetchMock.mockResolvedValue(json({translations: ['x']}));
        await expect(customScript(request({}, {providers: [badParse], service: 'custom-script:badparse'})))
            .rejects.toMatchObject({code: 'INVALID_RESPONSE_RESULT'});
    });

    it('调用方已取消时不执行脚本，在途取消保留 AbortError', async () => {
        setRuntimeFetch(fetchMock);
        const already = new AbortController();
        already.abort();
        await expect(customScript(request({abortSignal: already.signal}))).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).not.toHaveBeenCalled();

        fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {once: true});
        }));
        const controller = new AbortController();
        const pending = customScript(request({abortSignal: controller.signal}));
        const assertion = expect(pending).rejects.toMatchObject({name: 'AbortError'});
        while (fetchMock.mock.calls.length === 0) await nextTick();
        controller.abort();
        await assertion;
    });

    it('超过 profile 或 broker 剩余预算时以明确的超时错误失败，并取消底层 fetch', async () => {
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
        setRuntimeFetch(fetchMock);
        let fetchSignal: AbortSignal | undefined;
        fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
            fetchSignal = init!.signal!;
            fetchSignal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {once: true});
        }));

        const profileBudget = customScript(request({}, {providers: [provider({timeoutMs: 1_000})]}));
        const first = expect(profileBudget).rejects.toThrow('请求超时（1 秒）');
        while (fetchMock.mock.calls.length === 0) await nextTick();
        await vi.advanceTimersByTimeAsync(1_000);
        await first;
        expect(fetchSignal!.aborted).toBe(true);

        const brokerBudget = customScript(request({requestTimeoutMs: 2_000}));
        const second = expect(brokerBudget).rejects.toThrow('请求超时（2 秒）');
        while (fetchMock.mock.calls.length < 2) await nextTick();
        await vi.advanceTimersByTimeAsync(2_000);
        await second;
    });
});

describe('内置模板脚本在沙箱中可运行', () => {
    const input = {texts: ['Hello'], from: 'auto', to: 'zh-Hans', apiKey: 'k', endpoint: 'https://api.example.com/t'};
    const response = (json: unknown) => ({status: 200, headers: {}, body: '', json});

    it('JSON REST 模板：Bearer 鉴权、批量输入，并兼容多种响应形状', async () => {
        const built = await buildCustomProviderRequest(generic.buildRequestScript, input);
        expect(built.headers).toMatchObject({Authorization: 'Bearer k'});
        expect(JSON.parse(built.body!)).toEqual({text: ['Hello'], source: 'auto', target: 'zh-Hans'});
        const anonymous = await buildCustomProviderRequest(generic.buildRequestScript, {...input, apiKey: undefined});
        expect(anonymous.headers).not.toHaveProperty('Authorization');

        await expect(parseCustomProviderResponse(generic.parseResponseScript, response({translations: ['你好']}), 1)).resolves.toEqual(['你好']);
        await expect(parseCustomProviderResponse(generic.parseResponseScript, response({translatedText: '你好'}), 1)).resolves.toEqual(['你好']);
        await expect(parseCustomProviderResponse(generic.parseResponseScript, response({translation: [{text: '你好'}]}), 1)).resolves.toEqual(['你好']);
        await expect(parseCustomProviderResponse(generic.parseResponseScript, {status: 200, headers: {}, body: ''}, 1))
            .rejects.toMatchObject({code: 'SANDBOX_ERROR'});
    });

    it('DeepL 模板：语言映射、source_lang 可省略、DeepL-Auth-Key 鉴权', async () => {
        const deepl = getCustomScriptTemplate('deepl')!;
        const auto = await buildCustomProviderRequest(deepl.buildRequestScript, input);
        expect(auto.headers.Authorization).toBe('DeepL-Auth-Key k');
        expect(JSON.parse(auto.body!)).toEqual({text: ['Hello'], target_lang: 'ZH'});
        const traditional = await buildCustomProviderRequest(deepl.buildRequestScript, {...input, from: 'en-US', to: 'zh-Hant'});
        expect(JSON.parse(traditional.body!)).toEqual({text: ['Hello'], target_lang: 'ZH-HANT', source_lang: 'EN'});
        const cn = await buildCustomProviderRequest(deepl.buildRequestScript, {...input, to: 'zh-CN'});
        expect(JSON.parse(cn.body!).target_lang).toBe('ZH');
        const tw = await buildCustomProviderRequest(deepl.buildRequestScript, {...input, to: 'zh-TW'});
        expect(JSON.parse(tw.body!).target_lang).toBe('ZH-HANT');
        const empty = await buildCustomProviderRequest(deepl.buildRequestScript, {...input, from: '', to: 'de'});
        expect(JSON.parse(empty.body!)).toEqual({text: ['Hello'], target_lang: 'DE'});

        await expect(parseCustomProviderResponse(deepl.parseResponseScript, response({translations: [{text: '你好'}]}), 1)).resolves.toEqual(['你好']);
        await expect(parseCustomProviderResponse(deepl.parseResponseScript, {status: 200, headers: {}, body: ''}, 0)).resolves.toEqual([]);
    });

    it('LibreTranslate 模板：语言映射、可选 api_key，单值与数组响应', async () => {
        const libre = getCustomScriptTemplate('libretranslate')!;
        const withKey = await buildCustomProviderRequest(libre.buildRequestScript, input);
        expect(JSON.parse(withKey.body!)).toEqual({q: ['Hello'], source: 'auto', target: 'zh', format: 'text', api_key: 'k'});
        const traditional = await buildCustomProviderRequest(libre.buildRequestScript, {...input, apiKey: undefined, from: 'en-US', to: 'zh-Hant'});
        expect(JSON.parse(traditional.body!)).toEqual({q: ['Hello'], source: 'en', target: 'zt', format: 'text'});
        const tw = await buildCustomProviderRequest(libre.buildRequestScript, {...input, from: '', to: 'zh-TW'});
        expect(JSON.parse(tw.body!)).toMatchObject({source: 'auto', target: 'zt'});
        const cn = await buildCustomProviderRequest(libre.buildRequestScript, {...input, to: 'zh-CN'});
        expect(JSON.parse(cn.body!).target).toBe('zh');

        await expect(parseCustomProviderResponse(libre.parseResponseScript, response({translatedText: ['你好']}), 1)).resolves.toEqual(['你好']);
        await expect(parseCustomProviderResponse(libre.parseResponseScript, response({translatedText: '你好'}), 1)).resolves.toEqual(['你好']);
    });
});
