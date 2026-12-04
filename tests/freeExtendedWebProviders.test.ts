/**
 * @file tests/freeExtendedWebProviders.test.ts
 * 文件职责：验证讯飞听见、Vivaldi Mimir、Glosbe、LINDAT、TartuNLP、DuckDuckGo 与 Mirai 七家免密钥直连适配器的完整协议与 100% 分支覆盖。
 * 主要内容：覆盖语言映射、本地自动语种检测、方向预过滤、原生数组合批、术语占位符还原与拒收、DuckDuckGo 临时 vqd 缓存与单次刷新、Mirai 访客会话刷新与限流、文本槽、取消与错误分类。
 * 模块边界：仅使用可替换 runtimeFetch 进行确定性协议验证，不访问真实公网或读取用户配置。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
    isKnownUnsupportedIflyrecDirection,
    isKnownUnsupportedLindatDirection,
    isKnownUnsupportedMiraiDirection,
    isKnownUnsupportedTartuNlpDirection,
    normalizeIflyrecProtectedTokens,
    normalizeTartuNlpProtectedTokens,
    resetExtendedFreeWebRuntimeForTests,
    translateExtendedFreeWebProvider,
    translateExtendedFreeWebText,
    translateIflyrecBatch,
    translateVivaldiBatch,
} from '@/src/providers/translation/free-extended-web';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {MIRAI_GUEST_HEADER} from '@/src/platform/http/freeGuestHeaders';
import {serializeTranslationSlots, parseTranslationSlots} from '@/src/core/translation/serialization';
import {attachTranslationProviderConfig, createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import {providerConfigFixture} from './helpers/providerSnapshot';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
    fetchMock.mockReset();
    resetExtendedFreeWebRuntimeForTests();
    setRuntimeFetch(fetchMock);
});
afterEach(() => {
    resetExtendedFreeWebRuntimeForTests();
    setRuntimeFetch();
});

describe('free extended web providers', () => {
    describe('direction pre-filters & protected token normalizers', () => {
        it('prefilters unsupported directions for iflyrec, lindat, tartuNlp and mirai', () => {
            expect(isKnownUnsupportedIflyrecDirection('en', 'zh-Hans')).toBe(false);
            expect(isKnownUnsupportedIflyrecDirection('auto', 'zh-Hans')).toBe(false);
            expect(isKnownUnsupportedIflyrecDirection('zh-Hant', 'en')).toBe(false);
            expect(isKnownUnsupportedIflyrecDirection('en', 'zh-Hant')).toBe(true);
            expect(isKnownUnsupportedIflyrecDirection('en', 'fr')).toBe(true);
            expect(isKnownUnsupportedIflyrecDirection('en', 'en')).toBe(true);
            expect(isKnownUnsupportedIflyrecDirection('bad!', 'zh-Hans')).toBe(true);

            expect(isKnownUnsupportedLindatDirection('en', 'fr')).toBe(false);
            expect(isKnownUnsupportedLindatDirection('auto', 'cs')).toBe(false);
            expect(isKnownUnsupportedLindatDirection('en', 'zh-Hans')).toBe(true);
            expect(isKnownUnsupportedLindatDirection('de', 'fr')).toBe(true);
            expect(isKnownUnsupportedLindatDirection('en', 'auto')).toBe(true);

            expect(isKnownUnsupportedTartuNlpDirection('en', 'de')).toBe(false);
            expect(isKnownUnsupportedTartuNlpDirection('auto', 'fi')).toBe(false);
            expect(isKnownUnsupportedTartuNlpDirection('en', 'zh-Hans')).toBe(true);
            expect(isKnownUnsupportedTartuNlpDirection('de', 'de')).toBe(true);
            expect(isKnownUnsupportedTartuNlpDirection('fr', 'de')).toBe(true);
            expect(isKnownUnsupportedTartuNlpDirection('en', 'bad!')).toBe(true);

            expect(isKnownUnsupportedMiraiDirection('en', 'ja')).toBe(false);
            expect(isKnownUnsupportedMiraiDirection('ja', 'zh-Hans')).toBe(false);
            expect(isKnownUnsupportedMiraiDirection('auto', 'ja')).toBe(false);
            expect(isKnownUnsupportedMiraiDirection('ja', 'zh-Hant')).toBe(true);
            expect(isKnownUnsupportedMiraiDirection('en', 'zh-Hans')).toBe(true);
            expect(isKnownUnsupportedMiraiDirection('ja', 'ar')).toBe(true);
            expect(isKnownUnsupportedMiraiDirection('ja', 'ja')).toBe(true);
            expect(isKnownUnsupportedMiraiDirection('en', 'bad!')).toBe(true);
        });

        it('restores uppercased iFLYREC tokens and single-trailing-underscore TartuNLP tokens strictly', () => {
            const token = '__FRTERM_abcdef123456_0__';
            expect(normalizeIflyrecProtectedTokens('plain', 'plain')).toBe('plain');
            expect(normalizeIflyrecProtectedTokens(`Keep ${token}`, '保留 __FRTERM_ABCDEF123456_0__')).toBe(`保留 ${token}`);
            expect(() => normalizeIflyrecProtectedTokens(`Keep ${token}`, '保留 __FRTERM_000000000000_0__')).toThrow();

            expect(normalizeTartuNlpProtectedTokens('plain', 'plain')).toBe('plain');
            expect(normalizeTartuNlpProtectedTokens(`Keep ${token}`, `Halten ${token} intakt`)).toBe(`Halten ${token} intakt`);
            expect(normalizeTartuNlpProtectedTokens(`Keep ${token}`, 'Halten __FRTERM_abcdef123456_0_ intakt')).toBe(`Halten ${token} intakt`);
            expect(() => normalizeTartuNlpProtectedTokens(`Keep ${token}`, 'Halten __FRTERM_000000000000_0_ intakt')).toThrow();
        });
    });

    describe('common input, slot, and cancellation guards', () => {
        it('rejects non-string inputs, blank texts, and pre-aborted signals', async () => {
            await expect(translateExtendedFreeWebText('vivaldiFree', null as unknown as string, 'en', 'zh-Hans'))
                .rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
            await expect(translateExtendedFreeWebText('vivaldiFree', '   \n ', 'en', 'zh-Hans')).resolves.toBe('   \n ');
            const controller = new AbortController();
            controller.abort();
            await expect(translateExtendedFreeWebText('vivaldiFree', 'Hello', 'en', 'zh-Hans', controller.signal))
                .rejects.toMatchObject({name: 'AbortError'});
        });

        it('preserves text slots and rejects corrupted slot payloads', async () => {
            const packet = serializeTranslationSlots(['First paragraph.', 'Second paragraph.'], 'extslot');
            fetchMock
                .mockResolvedValueOnce(Response.json({translatedText: '第一段。'}))
                .mockResolvedValueOnce(Response.json({translatedText: '第二段。'}));
            const out = await translateExtendedFreeWebText('vivaldiFree', packet.payload, 'en', 'zh-Hans');
            expect(parseTranslationSlots(packet, out)).toEqual(['第一段。', '第二段。']);

            fetchMock
                .mockResolvedValueOnce(Response.json({translatedText: `bad ${packet.ends[0]}`}))
                .mockResolvedValueOnce(Response.json({translatedText: 'ok'}));
            await expect(translateExtendedFreeWebText('vivaldiFree', packet.payload, 'en', 'zh-Hans'))
                .rejects.toMatchObject({statusCode: 502});
        });

        it('translates via provider wrapper with request snapshot', async () => {
            fetchMock.mockResolvedValueOnce(Response.json({translatedText: '你好'}));
            const request = attachTranslationProviderConfig(
                {origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'},
                createTranslationProviderConfigSnapshot(providerConfigFixture({})),
            );
            const result = await translateExtendedFreeWebProvider('vivaldiFree', request);
            expect(result).toBe('你好');
        });
    });

    describe('iflyrecFree (single + native batch)', () => {
        it('translates single text, auto-detects Simplified/Traditional Chinese & English, restores uppercased tokens, and handles errors', async () => {
            const token = '__FRTERM_abcdef123456_0__';
            fetchMock.mockResolvedValueOnce(Response.json({code: '000000', biz: [{translateResult: `保留 ${token.toUpperCase()} 文本`}]}));
            await expect(translateExtendedFreeWebText('iflyrecFree', `Keep ${token} text`, 'en', 'zh-Hans')).resolves.toBe(`保留 ${token} 文本`);

            fetchMock.mockResolvedValueOnce(Response.json({code: '000000', biz: [{translateResult: 'Hello world.'}]}));
            await expect(translateExtendedFreeWebText('iflyrecFree', '这是一个完整的中文测试句子。', 'auto', 'en')).resolves.toBe('Hello world.');

            fetchMock.mockResolvedValueOnce(Response.json({code: '000000', biz: [{translateResult: 'Traditional Chinese text.'}]}));
            await expect(translateExtendedFreeWebText('iflyrecFree', '這是一個繁體中文測試句子。', 'auto', 'en')).resolves.toBe('Traditional Chinese text.');

            fetchMock.mockResolvedValueOnce(Response.json({code: '000000', biz: [{translateResult: '测试中文。'}]}));
            await expect(translateExtendedFreeWebText('iflyrecFree', 'This is a clear English sentence for language detection.', 'auto', 'zh-Hans')).resolves.toBe('测试中文。');

            // Unidentifiable short auto text
            await expect(translateExtendedFreeWebText('iflyrecFree', 'x', 'auto', 'zh-Hans')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
            // Unsupported directions & targets
            await expect(translateExtendedFreeWebText('iflyrecFree', 'Hello', 'en', 'zh-Hant')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
            await expect(translateExtendedFreeWebText('iflyrecFree', 'Hello', 'en', 'fr')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
            await expect(translateExtendedFreeWebText('iflyrecFree', 'Hello', 'en', 'pt')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
            // Business & response errors
            fetchMock.mockResolvedValueOnce(Response.json({code: '200004'}));
            await expect(translateExtendedFreeWebText('iflyrecFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
            fetchMock.mockResolvedValueOnce(Response.json({code: '500000'}));
            await expect(translateExtendedFreeWebText('iflyrecFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502, freeFailure: 'unavailable'});
            fetchMock.mockResolvedValueOnce(Response.json({}));
            await expect(translateExtendedFreeWebText('iflyrecFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502, freeFailure: 'unavailable'});
            fetchMock.mockResolvedValueOnce(Response.json({code: '000000', biz: []}));
            await expect(translateExtendedFreeWebText('iflyrecFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502});
            fetchMock.mockResolvedValueOnce(Response.json({code: '000000', biz: [{translateResult: '   '}]}));
            await expect(translateExtendedFreeWebText('iflyrecFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502});
            fetchMock.mockResolvedValueOnce(Response.json({code: '000000', biz: [{translateResult: 'missing token'}]}));
            await expect(translateExtendedFreeWebText('iflyrecFree', `Keep ${token}`, 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'request'});
        });

        it('supports native array batch and validates batch boundaries', async () => {
            expect(await translateIflyrecBatch([], 'en', 'zh-Hans')).toEqual([]);
            fetchMock.mockResolvedValueOnce(Response.json({
                code: '000000',
                biz: [{translateResult: '第一句'}, {translateResult: '第二句'}],
            }));
            expect(await translateIflyrecBatch(['First', 'Second'], 'en', 'zh-Hans')).toEqual(['第一句', '第二句']);
            await expect(translateIflyrecBatch([''], 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
            await expect(translateIflyrecBatch(['a'.repeat(1001)], 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
            const slotPayload = serializeTranslationSlots(['One'], 'bat').payload;
            await expect(translateIflyrecBatch([slotPayload], 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        });
    });

    describe('vivaldiFree (single + native batch)', () => {
        it('translates single and native batch with auto, zh-Hans, zh-Hant, same-language short-circuit, and error guards', async () => {
            fetchMock.mockResolvedValueOnce(Response.json({translatedText: '繁體中文'}));
            expect(await translateExtendedFreeWebText('vivaldiFree', 'Hello', 'auto', 'zh-Hant')).toBe('繁體中文');
            const singleBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
            expect(singleBody).toEqual({q: 'Hello', target: 'zh-Hant'});

            expect(await translateExtendedFreeWebText('vivaldiFree', 'Same', 'en', 'en')).toBe('Same');
            expect(await translateVivaldiBatch([], 'en', 'zh-Hans')).toEqual([]);
            expect(await translateVivaldiBatch(['Same'], 'en', 'en')).toEqual(['Same']);

            fetchMock.mockResolvedValueOnce(Response.json({translatedText: ['一', '二']}));
            expect(await translateVivaldiBatch(['One', 'Two'], 'en', 'zh-Hans')).toEqual(['一', '二']);

            await expect(translateVivaldiBatch([''], 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400});
            fetchMock.mockResolvedValueOnce(Response.json({translatedText: ''}));
            await expect(translateExtendedFreeWebText('vivaldiFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502});
            fetchMock.mockResolvedValueOnce(Response.json({translatedText: ['only-one']}));
            await expect(translateVivaldiBatch(['One', 'Two'], 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502});
            fetchMock.mockResolvedValueOnce(new Response('bad', {status: 503}));
            await expect(translateExtendedFreeWebText('vivaldiFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 503});
        });
    });

    describe('glosbeFree, lindatFree, and tartuNlpFree', () => {
        it('handles Glosbe translation, auto detection, same-language short-circuit, zh-Hant rejection, and empty responses', async () => {
            fetchMock.mockResolvedValueOnce(Response.json({translation: '现代浏览器'}));
            expect(await translateExtendedFreeWebText('glosbeFree', 'This software keeps every reader preference available after the application restarts.', 'auto', 'zh-Hans')).toBe('现代浏览器');
            expect(await translateExtendedFreeWebText('glosbeFree', 'Hello', 'en', 'en')).toBe('Hello');
            await expect(translateExtendedFreeWebText('glosbeFree', 'Hello', 'en', 'zh-Hant')).rejects.toMatchObject({statusCode: 400});
            fetchMock.mockResolvedValueOnce(Response.json({translation: '  '}));
            await expect(translateExtendedFreeWebText('glosbeFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502});
        });

        it('handles LINDAT CUBBITT models, auto detection, invalid payloads, and unsupported pairs', async () => {
            fetchMock.mockResolvedValueOnce(Response.json(['Bonjour ', 'le monde.\n']));
            expect(await translateExtendedFreeWebText('lindatFree', 'Hello world from an English documentation page.', 'auto', 'fr')).toBe('Bonjour le monde.');
            await expect(translateExtendedFreeWebText('lindatFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400});
            fetchMock.mockResolvedValueOnce(Response.json({bad: true}));
            await expect(translateExtendedFreeWebText('lindatFree', 'Hello', 'en', 'fr')).rejects.toMatchObject({statusCode: 502});
            fetchMock.mockResolvedValueOnce(Response.json(['   ']));
            await expect(translateExtendedFreeWebText('lindatFree', 'Hello', 'en', 'fr')).rejects.toMatchObject({statusCode: 502});
        });

        it('handles TartuNLP translation, token restoration, auto detection, and error branches', async () => {
            const token = '__FRTERM_abcdef123456_0__';
            fetchMock.mockResolvedValueOnce(Response.json({result: 'Halten __FRTERM_abcdef123456_0_ intakt.'}));
            expect(await translateExtendedFreeWebText('tartuNlpFree', `Keep ${token} intact in this English sentence.`, 'auto', 'de'))
                .toBe(`Halten ${token} intakt.`);
            await expect(translateExtendedFreeWebText('tartuNlpFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400});
            fetchMock.mockResolvedValueOnce(Response.json({result: '   '}));
            await expect(translateExtendedFreeWebText('tartuNlpFree', 'Hello', 'en', 'de')).rejects.toMatchObject({statusCode: 502});
            fetchMock.mockResolvedValueOnce(Response.json({result: 'token dropped'}));
            await expect(translateExtendedFreeWebText('tartuNlpFree', `Keep ${token}`, 'en', 'de')).rejects.toMatchObject({freeFailure: 'request'});
        });
    });

    describe('duckDuckGoFree', () => {
        it('bootstraps and caches vqd, refreshes once on 400/403, and handles errors and cancellations', async () => {
            fetchMock
                .mockResolvedValueOnce(new Response('<script>vqd="4-1111111111"</script>'))
                .mockResolvedValueOnce(Response.json({translated: '你好世界'}))
                .mockResolvedValueOnce(Response.json({translated: '再次你好'}));
            expect(await translateExtendedFreeWebText('duckDuckGoFree', 'Hello world', 'en', 'zh-Hans')).toBe('你好世界');
            // Second call reuses cached vqd without re-fetching init page
            expect(await translateExtendedFreeWebText('duckDuckGoFree', 'Hello again', 'auto', 'zh-Hant')).toBe('再次你好');
            expect(fetchMock).toHaveBeenCalledTimes(3);
            expect(String(fetchMock.mock.calls[1][0])).toContain('from=en');
            expect(String(fetchMock.mock.calls[2][0])).not.toContain('from=');

            // Same-language short-circuit
            expect(await translateExtendedFreeWebText('duckDuckGoFree', 'Hello', 'en', 'en')).toBe('Hello');

            // 403 triggers single vqd refresh and succeeds
            fetchMock
                .mockResolvedValueOnce(new Response('stale', {status: 403}))
                .mockResolvedValueOnce(new Response('vqd=4-2222222222'))
                .mockResolvedValueOnce(Response.json({translated: '刷新成功'}));
            expect(await translateExtendedFreeWebText('duckDuckGoFree', 'Refresh', 'en', 'zh-Hans')).toBe('刷新成功');

            // Consecutive 400 fails on second attempt
            fetchMock
                .mockResolvedValueOnce(new Response('bad1', {status: 400}))
                .mockResolvedValueOnce(new Response('vqd="4-3333333333"'))
                .mockResolvedValueOnce(new Response('bad2', {status: 400}));
            await expect(translateExtendedFreeWebText('duckDuckGoFree', 'Fail', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400});

            // Init HTTP error / missing vqd / empty translation
            resetExtendedFreeWebRuntimeForTests();
            fetchMock.mockResolvedValueOnce(new Response('down', {status: 503}));
            await expect(translateExtendedFreeWebText('duckDuckGoFree', 'Fail', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 503});

            fetchMock.mockResolvedValueOnce(new Response('<html>no token here</html>'));
            await expect(translateExtendedFreeWebText('duckDuckGoFree', 'Fail', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502});

            fetchMock
                .mockResolvedValueOnce(new Response('vqd="4-4444444444"'))
                .mockResolvedValueOnce(Response.json({translated: '  '}));
            await expect(translateExtendedFreeWebText('duckDuckGoFree', 'Fail', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 502});
        });
    });

    describe('miraiFree', () => {
        const miraiPage = (cookie = 'sess1', tran = 'rc6gCOOmJS2TUO3lSLHwFy3T5sgv8CF8') =>
            new Response(`<script>var tran="${tran}";</script>`, {headers: {'set-cookie': `translate_session=${cookie}; Path=/; HttpOnly`}});

        it('bootstraps guest session, sends MIRAI_GUEST_HEADER, refreshes once on unauthorized_access, and maps limit/errors', async () => {
            fetchMock
                .mockResolvedValueOnce(miraiPage('sess1'))
                .mockResolvedValueOnce(Response.json({status: 'success', outputs: [{output: [{translation: 'こんにちは世界'}]}]}));
            expect(await translateExtendedFreeWebText('miraiFree', 'This software keeps every reader preference available after the application restarts.', 'auto', 'ja')).toBe('こんにちは世界');
            expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get(MIRAI_GUEST_HEADER)).toBe('sess1');

            fetchMock
                .mockResolvedValueOnce(miraiPage('sess2'))
                .mockResolvedValueOnce(Response.json({status: 'success', outputs: [{output: [{translation: '你好世界'}]}]}));
            expect(await translateExtendedFreeWebText('miraiFree', 'こんにちは世界', 'ja', 'zh-Hans')).toBe('你好世界');

            // Refresh once on unauthorized_access
            fetchMock
                .mockResolvedValueOnce(miraiPage('oldSess'))
                .mockResolvedValueOnce(Response.json({status: 'failed', error_msg: 'unauthorized_access'}))
                .mockResolvedValueOnce(miraiPage('newSess'))
                .mockResolvedValueOnce(Response.json({status: 'success', outputs: [{output: [{translation: '更新済み'}]}]}));
            expect(await translateExtendedFreeWebText('miraiFree', 'Updated', 'en', 'ja')).toBe('更新済み');

            // Second unauthorized_access fails with 403 blocked
            fetchMock
                .mockResolvedValueOnce(miraiPage('s1'))
                .mockResolvedValueOnce(Response.json({status: 'failed', error_msg: 'unauthorized_access'}))
                .mockResolvedValueOnce(miraiPage('s2'))
                .mockResolvedValueOnce(Response.json({status: 'failed', error_msg: 'unauthorized_access'}));
            await expect(translateExtendedFreeWebText('miraiFree', 'Blocked', 'en', 'ja')).rejects.toMatchObject({statusCode: 403, freeFailure: 'blocked'});

            // Rate limit -> 429
            fetchMock
                .mockResolvedValueOnce(miraiPage('s1'))
                .mockResolvedValueOnce(Response.json({status: 'limit'}));
            await expect(translateExtendedFreeWebText('miraiFree', 'Limit', 'en', 'ja')).rejects.toMatchObject({statusCode: 429, freeFailure: 'rate-limit'});

            // Other failure & empty output
            fetchMock
                .mockResolvedValueOnce(miraiPage('s1'))
                .mockResolvedValueOnce(Response.json({status: 'failed', error_msg: 'other'}));
            await expect(translateExtendedFreeWebText('miraiFree', 'Err', 'en', 'ja')).rejects.toMatchObject({statusCode: 502});

            fetchMock
                .mockResolvedValueOnce(miraiPage('s1'))
                .mockResolvedValueOnce(Response.json({status: 'success', outputs: [{output: [{translation: '  '}]}]}));
            await expect(translateExtendedFreeWebText('miraiFree', 'Empty', 'en', 'ja')).rejects.toMatchObject({statusCode: 502});

            // Bootstrap HTTP error & missing token/cookie
            fetchMock.mockResolvedValueOnce(new Response('err', {status: 502}));
            await expect(translateExtendedFreeWebText('miraiFree', 'Down', 'en', 'ja')).rejects.toMatchObject({statusCode: 502});
            fetchMock.mockResolvedValueOnce(new Response('<html>no tran</html>'));
            await expect(translateExtendedFreeWebText('miraiFree', 'NoTran', 'en', 'ja')).rejects.toMatchObject({statusCode: 502});

            // Unsupported directions
            await expect(translateExtendedFreeWebText('miraiFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400});
            await expect(translateExtendedFreeWebText('miraiFree', 'こんにちは', 'ja', 'zh-Hant')).rejects.toMatchObject({statusCode: 400});
        });
    });
});
