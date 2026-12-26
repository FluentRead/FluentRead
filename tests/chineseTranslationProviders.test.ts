import {withProviderSnapshot} from './helpers/providerSnapshot';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
const {config} = vi.hoisted(() => ({config: {} as Record<string, any>}));
vi.mock('@/src/services/config/store', () => ({config}));
import microsoft from '@/src/providers/translation/microsoft';
import tencent from '@/src/providers/translation/tencent';
import hunyuan from '@/src/providers/translation/hunyuan-translation';
import youdao from '@/src/providers/translation/youdao';
import xiaoniu from '@/src/providers/translation/xiaoniu';
import {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {urls} from '@/src/core/config/constants';

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
    Object.assign(config, new Config(), {
        from: 'auto', to: 'zh-Hans',
        tencentSecretId: 'test-secret-id', tencentSecretKey: 'test-secret-key',
        youdaoAppKey: 'test-app-key', youdaoAppSecret: 'test-app-secret',
    });
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const providers = [
    {name: 'Microsoft', service: services.microsoft, run: microsoft, hans: 'zh-Hans', hant: 'zh-Hant', response: [{translations: [{text: 'result'}]}], read: (url: unknown, _body: string) => ({source: new URL(String(url)).searchParams.get('from'), target: new URL(String(url)).searchParams.get('to')})},
    {name: 'Tencent', service: services.tencent, run: tencent, hans: 'zh', hant: 'zh-TW', response: {Response: {TargetText: 'result'}}, read: (_url: unknown, body: string) => ({source: JSON.parse(body).Source, target: JSON.parse(body).Target})},
    {name: 'Hunyuan', service: services.huanYuanTranslation, run: hunyuan, hans: 'zh', hant: 'zh-TR', response: {Response: {Choices: [{Message: {Content: 'result'}}]}}, read: (_url: unknown, body: string) => ({target: JSON.parse(body).Target})},
    {name: 'Youdao', service: services.youdao, run: youdao, hans: 'zh-CHS', hant: 'zh-CHT', response: {errorCode: '0', translation: ['result']}, read: (_url: unknown, body: string) => ({source: new URLSearchParams(body).get('from'), target: new URLSearchParams(body).get('to')})},
    {name: 'NiuTrans', service: services.xiaoniu, run: xiaoniu, hans: 'zh', hant: 'cht', response: {tgt_text: 'result'}, read: (_url: unknown, body: string) => ({source: new URLSearchParams(body).get('from'), target: new URLSearchParams(body).get('to')})},
];

describe('中文书写系统到实际供应商协议的端到端映射', () => {
    describe.each(providers)('$name 中文脚本协议', (provider) => {
        it.each([
            ['en', 'zh-Hans', 'hans'], ['en', 'zh-TW', 'hant'],
            ['zh-Hans', 'zh-Hant', 'hant'], ['zh-Hant', 'zh-Hans', 'hans'],
        ])('请求 %s → %s 保留目标书写系统', async (sourceLanguage, targetLanguage, script) => {
            config.service = provider.service;
            fetchMock.mockResolvedValue(new Response(JSON.stringify(provider.response)));
            await expect(provider.run(withProviderSnapshot({origin: '翻譯测试', sourceLanguage, targetLanguage}, config))).resolves.toBe('result');
            expect(fetchMock).toHaveBeenCalledOnce();
            const [url, init] = fetchMock.mock.calls[0]!;
            const languages = provider.read(url, String(init?.body));
            expect(languages.target).toBe(script === 'hans' ? provider.hans : provider.hant);
            if ('source' in languages) {
                expect(languages.source).toBe(sourceLanguage === 'zh-Hans' ? provider.hans : sourceLanguage === 'zh-Hant' ? provider.hant : 'en');
            }
        });
        it('保留繁体源语言向英语请求', async () => {
            config.service = provider.service;
            fetchMock.mockResolvedValue(new Response(JSON.stringify(provider.response)));
            await provider.run(withProviderSnapshot({origin: '這是翻譯測試', sourceLanguage: 'zh-HK', targetLanguage: 'en'}, config));
            const [url, init] = fetchMock.mock.calls[0]!;
            const languages = provider.read(url, String(init?.body));
            expect(languages.target).toBe('en');
            if ('source' in languages) expect(languages.source).toBe(provider.hant);
        });
    });

    it('混元自动识别繁体后仍将繁转简发往翻译服务，不错误短路', async () => {
        config.service = services.huanYuanTranslation;
        fetchMock.mockResolvedValue(new Response(JSON.stringify(providers[2]!.response)));
        await expect(hunyuan(withProviderSnapshot({origin: '這是一段需要翻譯的繁體中文測試。', sourceLanguage: 'auto', targetLanguage: 'zh-Hans'}, config))).resolves.toBe('result');
        expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).Target).toBe('zh');
    });

    it.each([
        ['Dieser deutsche Absatz beschreibt die verschiedenen Einstellungen der Anwendung und die automatische Übersetzung.', 'de'],
        ['GPT-6 Sol の新しいモデルを発表しました。', 'ja'],
    ])('混元自动识别只在统一判断可信确认同目标时保持原文 %#', async (origin, targetLanguage) => {
        config.service = services.huanYuanTranslation;
        await expect(hunyuan(withProviderSnapshot({origin, sourceLanguage: 'auto', targetLanguage}, config))).resolves.toBe(origin);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('混元自动识别不以统计猜测短路：被 franc 排为葡萄牙语的西班牙语短句仍请求翻译', async () => {
        config.service = services.huanYuanTranslation;
        fetchMock.mockResolvedValue(new Response(JSON.stringify(providers[2]!.response)));
        await expect(hunyuan(withProviderSnapshot({origin: 'Bienvenido a nuestro sitio web.', sourceLanguage: 'auto', targetLanguage: 'pt'}, config))).resolves.toBe('result');
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('混元明确同一繁体书写系统保持原文', async () => {
        config.service = services.huanYuanTranslation;
        await expect(hunyuan(withProviderSnapshot({origin: '繁體中文', sourceLanguage: 'zh-Hant', targetLanguage: 'zh-TW'}, config))).resolves.toBe('繁體中文');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('有道不再把未列出语言静默替换成简体中文', async () => {
        config.service = services.youdao;
        fetchMock.mockResolvedValue(new Response(JSON.stringify(providers[3]!.response)));
        await youdao(withProviderSnapshot({origin: 'hello', sourceLanguage: 'en', targetLanguage: 'eo'}, config));
        expect(new URLSearchParams(String(fetchMock.mock.calls[0]?.[1]?.body)).get('to')).toBe('eo');
    });

    it.each([
        ['108', 'authentication', false],
        ['202', 'authentication', false],
        ['401', 'authentication', false],
        ['101', 'bad-request', false],
        ['412', 'rate-limit', true],
        ['999', 'provider', true],
        [undefined, 'provider', true],
    ] as const)('有道错误码 %s 序列化为结构化 %s (retryable=%s)', async (errorCode, kind, retryable) => {
        const {serializeTranslationError} = await import('@/src/services/translation/errors');
        config.service = services.youdao;
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({errorCode, translation: []})));
        const err = await youdao(withProviderSnapshot({origin: 'hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'}, config))
            .catch(error => error);
        expect(serializeTranslationError(err)).toMatchObject(errorCode ? {kind, retryable, code: errorCode} : {kind, retryable});
    });
});

describe('扩展语言到微软与小牛实际协议', () => {
    it.each(['de', 'pt', 'it', 'ar', 'hi', 'bn', 'ur', 'fa', 'he', 'tr', 'vi', 'th', 'id', 'ms', 'nl', 'pl', 'uk', 'cs', 'sk', 'da', 'sv', 'nb', 'fi', 'el', 'ro', 'hu', 'bg', 'hr', 'sr', 'sl', 'et', 'lv', 'lt', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa', 'ne', 'si', 'sw', 'fil'])('新增 %s 同时正确转换源语言和目标语言', async language => {
        for (const provider of [providers[0]!, providers[4]!]) {
            fetchMock.mockReset();
            config.service = provider.service;
            fetchMock.mockResolvedValue(new Response(JSON.stringify(provider.response)));
            await provider.run(withProviderSnapshot({origin: 'Hello', sourceLanguage: language, targetLanguage: language}, config));
            const [url, init] = fetchMock.mock.calls[0]!;
            const expected = provider.name === 'Microsoft' && language === 'sr' ? 'sr-Cyrl'
                : provider.name === 'NiuTrans' && language === 'nb' ? 'no' : language;
            expect(provider.read(url, String(init?.body))).toEqual({source: expected, target: expected});
            expect(config.to).toBe('zh-Hans');
        }
    });
    it.each([{error_code: '13001', error_msg: 'secret input'}, {}, {tgt_text: ''}, null])('小牛 HTTP 200 业务失败不再作为成功译文返回：%j', async response => {
        config.service = services.xiaoniu;
        fetchMock.mockResolvedValue(new Response(JSON.stringify(response)));
        await expect(xiaoniu(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'no'}, config))).rejects.toThrow('小牛翻译未返回译文');
    });

    it('腾讯、混元与小牛对纯空白代理回退官方地址并拒绝非 HTTP/HTTPS 代理', async () => {
        for (const [service, run, officialUrl, response] of [
            [services.tencent, tencent, 'https://tmt.tencentcloudapi.com/', {Response: {TargetText: '译文'}}],
            [services.huanYuanTranslation, hunyuan, 'https://hunyuan.tencentcloudapi.com/', {Response: {Choices: [{Message: {Content: '译文'}}]}}],
            [services.xiaoniu, xiaoniu, urls[services.xiaoniu], {tgt_text: '译文'}],
        ] as const) {
            fetchMock.mockReset();
            config.service = service;
            config.proxy = {[service]: '   \t '};
            fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(response)));
            await expect(run(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'}, config))).resolves.toBe('译文');
            expect(fetchMock.mock.calls[0]?.[0]).toBe(officialUrl);

            config.proxy = {[service]: 'ftp://proxy.example/translate'};
            await expect(run(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'}, config)))
                .rejects.toThrow('仅支持 HTTP 或 HTTPS 协议');
        }
    });

    it('腾讯、混元、小牛与有道在 JSON 读取期间取消保留 AbortError', async () => {
        for (const [service, run] of [
            [services.tencent, tencent],
            [services.huanYuanTranslation, hunyuan],
            [services.xiaoniu, xiaoniu],
            [services.youdao, youdao],
        ] as const) {
            fetchMock.mockReset();
            config.service = service;
            config.proxy = {};
            const abort = new AbortController();
            fetchMock.mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => {
                    abort.abort();
                    throw new DOMException('aborted', 'AbortError');
                },
            } as unknown as Response);
            await expect(run(withProviderSnapshot({
                origin: 'Hello',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                abortSignal: abort.signal,
            }, config))).rejects.toMatchObject({name: 'AbortError'});
        }
    });
});
