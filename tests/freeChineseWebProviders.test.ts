/**
 * @file tests/freeChineseWebProviders.test.ts
 * 文件职责：验证有道网页和金山词霸匿名 adapter 的协议、方向、槽位格式、错误状态和取消行为。
 * 主要内容：使用可替换 runtime fetch 检查请求不带凭据，构造词霸 AES 响应，并覆盖边缘空白、换行、多槽和失败分支。
 * 模块边界：测试 provider 适配器，不把 mock 响应当作真实服务可用性或浏览器扩展端到端证据。
 */
import {protectedDocumentLongMathParagraph} from './fixtures/documentLongMathParagraph';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import AES from 'crypto-js/aes';
import encUtf8 from 'crypto-js/enc-utf8';
import modeECB from 'crypto-js/mode-ecb';
import padPkcs7 from 'crypto-js/pad-pkcs7';
import {createCipheriv} from 'node:crypto';
import {normalizeYoudaoProtectedTokens, translateFreeChineseWebText} from '@/src/providers/translation/free-chinese-web';
import {md5Bytes} from '@/src/shared/crypto/lightCrypto';
import {YOUDAO_GUEST_HEADER} from '@/src/platform/http/freeGuestHeaders';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {serializeTranslationSlots, parseTranslationSlots} from '@/src/core/translation/serialization';
import {detectChineseScript} from '@/src/core/language/detect';
import {createFreeFallbackRunner} from '@/src/services/translation/freeFallback';
import youdaoMarkerFixtures from './fixtures/translation-quality/youdao-marker-separators.json';
import {protectGlossaryText} from '@/src/core/glossary/protection';
import {prepareGlossaryRequest} from '@/src/services/translation/glossaryProtection';
import {createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import {providerConfigFixture} from './helpers/providerSnapshot';
import {findEmojiLiteralRanges} from '@/src/core/translation/emojiLiterals';
import * as sha256 from '@/src/shared/function/sha256';
import observedResidue from './fixtures/translation-quality/observed-ar-fr-residue.json';

const fetchMock = vi.fn<typeof fetch>();
const responseKey = 'aahc3TfyfCEmER33';
const encryptedIciba = (value: unknown) => AES.encrypt(JSON.stringify(value), encUtf8.parse(responseKey), {mode: modeECB, padding: padPkcs7}).toString();
const icibaResponse = (value: unknown = {err_no: 0, out: '译文'}) => Response.json({content: encryptedIciba(value)});
const flush = async () => {for (let step = 0; step < 20; step += 1) await Promise.resolve();};
function streamResponse(status: number) {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({start(controller) {
        body = controller;
        controller.enqueue(new TextEncoder().encode('private incomplete response'));
    }, cancel}), {status, headers: {'Retry-After': '2'}});
    return {response, body, cancel};
}
beforeEach(() => { fetchMock.mockReset(); setRuntimeFetch(fetchMock); });
afterEach(() => setRuntimeFetch());

describe('free Chinese web providers', () => {
    describe('Youdao protected marker separator normalization', () => {
        const token = '__FRTERM_ba0a31bfeba6_0__';
        it.each(['FRTERM ba0a31bfeba60', 'FRTERM ba0a31bfeba6 0', 'FRTERM_ba0a31bfeba6_0', token])('restores the full known identity in %s without changing surrounding prose', marker => {
            expect(normalizeYoudaoProtectedTokens(`The ${token} symbol.`, `前文。${marker}符号，后文。`)).toBe(`前文。${token}符号，后文。`);
        });
        it('leaves ordinary unprotected requests unchanged', () => {
            expect(normalizeYoudaoProtectedTokens('ordinary source', 'FRTERM ba0a31bfeba60')).toBe('FRTERM ba0a31bfeba60');
        });
        it('supports independent indices, collision suffixes and repeated source tokens', () => {
            const other = '__FRTERM_b28e1c582e74_x12__';
            expect(normalizeYoudaoProtectedTokens(`${token} ${other} ${token}`, 'FRTERM b28e1c582e74x 12、FRTERM ba0a31bfeba60、FRTERM ba0a31bfeba6 0'))
                .toBe(`${other}、${token}、${token}`);
        });
        it('handles collision prefixes produced by the actual protection factory', () => {
            const hash = vi.spyOn(sha256, 'sha256Hex').mockReturnValue('a'.repeat(12) + '0'.repeat(52));
            try {
                const source = '__FRTERM_aaaaaaaaaaaa_ __FRTERM_aaaaaaaaaaaa_x 🚚';
                const packet = protectGlossaryText(source, [], 'emoji-0', [], undefined, findEmojiLiteralRanges(source));
                expect(packet.tokens).toEqual(['__FRTERM_aaaaaaaaaaaa_xx0__']);
                expect(packet.restore(normalizeYoudaoProtectedTokens(packet.text, '观察员 FRTERM aaaaaaaaaaaaxx0'))).toBe('观察员 🚚');
            } finally {hash.mockRestore();}
        });
        it('preserves ordinary adjacent underscores and ASCII prose around intact tokens', () => {
            const query = `before__${token}__after`;
            expect(normalizeYoudaoProtectedTokens(query, query)).toBe(query);
            const other = '__FRTERM_b28e1c582e74_12__';
            expect(normalizeYoudaoProtectedTokens(`${query} ${other}`, `${query} FRTERM b28e1c582e7412`)).toBe(`${query} ${other}`);
        });
        it.each(youdaoMarkerFixtures.samples)('restores the unchanged saved $sampleId response offline, preserving every other character', sample => {
            const packet = protectGlossaryText(sample.source, [], 'emoji-0', [], undefined, findEmojiLiteralRanges(sample.source));
            expect(packet.text).toBe(sample.preparedText);
            expect(() => packet.restore(sample.rawTranslation)).toThrowError('翻译服务未完整保留术语');
            const normalized = normalizeYoudaoProtectedTokens(packet.text, sample.rawTranslation);
            const restored = packet.restore(normalized);
            expect(restored.split(sample.emoji)).toHaveLength(2);
            expect(restored.replace(sample.emoji, packet.tokens[0])).toBe(normalized);
        });
        it.each([
            '', 'FRTERM ba0a31bfeba6', 'FRTERM ba0a31bfeba6 1', 'FRTERM ba0a31bfeba6 00',
            'FRTERM ba0a31bfeba6 01', 'FRTERM ca0a31bfeba6 0', 'FRTERM ba0a31bfeba6x 0',
            'frterm ba0a31bfeba60', 'FRTERM BA0A31BFEBA60', 'FRTERM ba0a31bfeba 0',
            'FRTERM ba0a31bfeba6\n0', 'xFRTERM ba0a31bfeba60', 'FRTERM ba0a31bfeba60x',
            '_FRTERM ba0a31bfeba60', 'FRTERM ba0a31bfeba60_',
            `${token} FRTERM ba0a31bfeba60`, `${token} __FRTERM_ca0a31bfeba6_0__`,
            `${token} FRTERM ca0a31bfeba60`,
        ])('keeps missing, changed, duplicate and foreign identities rejected: %s', response => {
            expect(() => normalizeYoudaoProtectedTokens(token, response)).toThrowError('翻译服务未完整保留术语');
        });
        it('normalizes through the actual adapter before returning to the free pool', async () => {
            fetchMock.mockResolvedValueOnce(Response.json({fanyi: {type: 'en2zh-chs', tran: 'FRTERM ba0a31bfeba60符号'}}));
            await expect(translateFreeChineseWebText('youdaoFree', `The ${token} symbol`, 'en', 'zh-Hans')).resolves.toBe(`${token}符号`);
            expect(fetchMock).toHaveBeenCalledOnce();
        });
        it('真实准备、adapter 和恢复链允许 emoji 标记后直接出现英文译文', async () => {
            const current = createTranslationProviderConfigSnapshot(providerConfigFixture({from: 'zh-Hans', to: 'en'}));
            const packet = prepareGlossaryRequest({origin: '看🙂猫'}, current);
            const prepared = String(packet.message.origin);
            const translated = prepared.replace('看', 'see ').replace('猫', 'cat');
            expect(prepared).toMatch(/^看__FRTERM_[a-f0-9]{12}_0__猫$/u);
            fetchMock.mockResolvedValueOnce(Response.json({fanyi: {type: 'zh-chs2en', tran: translated}}));
            const result = await translateFreeChineseWebText('youdaoFree', prepared, 'zh-Hans', 'en');
            expect(result).toBe(translated);
            expect(packet.restore(result)).toBe('see 🙂cat');
            expect(fetchMock).toHaveBeenCalledOnce();
        });
        it('still rejects an explicitly opposite direction even with recoverable markers', async () => {
            fetchMock.mockResolvedValueOnce(Response.json({fanyi: {type: 'zh-chs2en', tran: 'FRTERM ba0a31bfeba60'}}));
            await expect(translateFreeChineseWebText('youdaoFree', token, 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'request'});
        });
        it.each(['标记丢失', 'FRTERM ba0a31bfeba60 FRTERM ba0a31bfeba60', 'FRTERM ca0a31bfeba60'])('keeps rejected markers local to the text and leaves the actual free-pool line ready: %s', response => {
            return (async () => {
                fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: response}}));
                const run = createFreeFallbackRunner(1);
                let rejected: unknown;
                const first = {identity: 'youdao-marker', label: 'Youdao', translate: async (signal: AbortSignal) => {
                    try {return await translateFreeChineseWebText('youdaoFree', token, 'en', 'zh-Hans', signal);}
                    catch (error) {rejected = error;throw error;}
                }};
                const options = {timeoutMs: 1_000, cooldownMs: 60_000, mode: 'sequential' as const};
                await expect(run([first, {identity: 'fallback', label: 'fallback', translate: async () => '替补译文'}], options)).resolves.toBe('替补译文');
                expect(rejected).toMatchObject({code: 'GLOSSARY_PLACEHOLDER_INVALID', freeFailure: 'request', retryable: false});
                const health = (await run.getHealthSnapshot()).find(entry => entry.identity === first.identity);
                expect(health?.failures ?? 0).toBe(0);expect(health?.retryAt ?? 0).toBe(0);
                fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: '下一段正常译文'}}));
                await expect(run([{...first, translate: signal => translateFreeChineseWebText('youdaoFree', 'Next ordinary paragraph.', 'en', 'zh-Hans', signal)}], options)).resolves.toBe('下一段正常译文');
                expect(fetchMock).toHaveBeenCalledTimes(2);
            })();
        });
    });

    it.each(['youdaoFree', 'icibaFree'] as const)('%s cancels an endless failure without waiting for the cancellation handshake', async provider => {
        const {response, cancel} = streamResponse(429);
        fetchMock.mockResolvedValueOnce(response);
        const request = translateFreeChineseWebText(provider, 'Hello', 'en', 'zh-Hans').catch(error => error);
        await flush();
        expect(cancel).toHaveBeenCalledOnce();
        await expect(request).resolves.toMatchObject({statusCode: 429, freeFailure: 'rate-limit', retryAfterMs: 2_000});
        expect((await request).message).not.toContain('private incomplete response');
    });

    it.each(['youdaoFree', 'icibaFree'] as const)('%s cancels late unread headers and releases capacity for the next route', async provider => {
        const run = createFreeFallbackRunner(1);
        const owner = new AbortController();
        const {response, cancel} = streamResponse(200);
        let deliverHeaders!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {deliverHeaders = resolve;}));
        const first = run([{identity: 'late-headers', label: provider,
            translate: signal => translateFreeChineseWebText(provider, 'a'.repeat(1_001), 'en', 'zh-Hans', signal)}],
        {signal: owner.signal, timeoutMs: 5_000, cooldownMs: 1_000}).catch(error => error);
        await flush();
        expect(fetchMock).toHaveBeenCalledOnce();
        owner.abort();
        await expect(first).resolves.toMatchObject({name: 'AbortError'});
        deliverHeaders(response);
        fetchMock.mockResolvedValueOnce(provider === 'youdaoFree' ? Response.json({fanyi: {tran: '译文'}}) : icibaResponse());
        const next = run([{identity: 'after-late-headers', label: provider,
            translate: signal => translateFreeChineseWebText(provider, 'next source', 'en', 'zh-Hans', signal)}], {timeoutMs: 5_000, cooldownMs: 1_000});
        await flush();
        expect(cancel).toHaveBeenCalledOnce();
        await expect(next).resolves.toBe('译文');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each(['youdaoFree', 'icibaFree'] as const)('%s preserves the original HTTP or abort error when an unread body fails', async provider => {
        const http = streamResponse(429);
        http.cancel.mockImplementationOnce(() => Promise.reject(new Error('cleanup failure')));
        fetchMock.mockResolvedValueOnce(http.response);
        const rejected = translateFreeChineseWebText(provider, 'Hello', 'en', 'zh-Hans').catch(error => error);
        await flush();
        expect(http.cancel).toHaveBeenCalledOnce();
        await expect(rejected).resolves.toMatchObject({statusCode: 429, freeFailure: 'rate-limit', retryAfterMs: 2_000});

        const owner = new AbortController(), reason = new Error('cancelled before late headers');
        const aborted = streamResponse(503);
        aborted.cancel.mockImplementationOnce(() => Promise.reject(new Error('late cleanup failure')));
        fetchMock.mockImplementationOnce(async () => {owner.abort(reason); return aborted.response;});
        const cancelled = translateFreeChineseWebText(provider, 'Hello', 'en', 'zh-Hans', owner.signal).catch(error => error);
        await flush();
        expect(aborted.cancel).toHaveBeenCalledOnce();
        await expect(cancelled).resolves.toBe(reason);
    });

    it('preserves minimal fake Response compatibility and never rereads a consumed success body', async () => {
        fetchMock.mockResolvedValueOnce({ok: false, status: 429, statusText: 'Too Many Requests', headers: new Headers()} as Response);
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 429, freeFailure: 'rate-limit'});
        const response = icibaResponse(), clone = vi.spyOn(response, 'clone');
        fetchMock.mockResolvedValueOnce(response);
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hans')).resolves.toBe('译文');
        expect(response.bodyUsed).toBe(true);
        expect(clone).not.toHaveBeenCalled();
    });

    it.each(['youdaoFree', 'icibaFree'] as const)('%s sends all 52 actual tokens within its codepoint budget', async provider => {
        const packet = protectedDocumentLongMathParagraph(), observed: string[] = [];
        fetchMock.mockImplementation(async (input, init) => {
            const text = provider === 'youdaoFree' ? new URL(String(input)).searchParams.get('q')! : new URLSearchParams(String(init?.body)).get('q')!;
            observed.push(text);
            return provider === 'youdaoFree' ? Response.json({fanyi: {tran: text}}) : icibaResponse({err_no: 0, out: text});
        });
        const slots = serializeTranslationSlots([packet.text, 'tail'], 'protected-chinese');
        expect(parseTranslationSlots(slots, await translateFreeChineseWebText(provider, slots.payload, 'en', 'zh-Hans'))).toEqual([packet.text, 'tail']);
        expect(observed.every(text => [...text].length <= (provider === 'youdaoFree' ? 500 : 1000) && !text.includes('___FLUENTREAD'))).toBe(true);
        for (const token of packet.tokens) expect(observed.filter(text => text.includes(token))).toHaveLength(1);
    });

    it('uses anonymous Youdao GET query data and reads fanyi.tran', async () => {
        fetchMock.mockResolvedValue(Response.json({fanyi: {tran: '译文'}}));
        await expect(translateFreeChineseWebText('youdaoFree', ' Hello ', 'en', 'zh-Hans')).resolves.toBe(' 译文 ');
        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({credentials: 'omit', method: 'GET'});
        expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();
        const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
        expect(url.searchParams.get('keyfrom')).toBe('webfanyi.webmain');
        expect(url.searchParams.get('from')).toBe('en');
        expect(url.searchParams.get('to')).toBe('zh-CHS');
    });

    it.each([
        ['en', 'zh-Hans', 'zh-CHS2en'],
        ['zh-Hans', 'en', 'en2zh-CHS'],
    ])('rejects a declared Youdao reverse direction for %s → %s', async (source, target, type) => {
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {type, tran: 'Keep the API name unchanged. 请保留 API 名称。'}}));
        const error = await translateFreeChineseWebText('youdaoFree', 'Keep the API name unchanged. 请保留 API 名称。', source, target).catch(value => value);
        expect(error).toMatchObject({freeFailure: 'request', message: '有道返回的翻译方向与请求不一致'});
        expect(error.statusCode).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([
        ['en', 'zh-Hans', 'en2zh-CHS', '这是中文译文。'],
        ['zh-Hans', 'en', ' ZH-CHS2EN ', 'This is an English translation.'],
    ])('accepts the matching declared Youdao direction for %s → %s', async (source, target, type, tran) => {
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {type, tran}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Original source 原文', source, target)).resolves.toBe(tran);
    });

    it.each([undefined, null, 42, '', 'auto', 'future-protocol'])('does not infer a reversed direction from unknown Youdao type %s', async type => {
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {type, tran: '可用译文'}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Original source', 'en', 'zh-Hans')).resolves.toBe('可用译文');
    });

    it('falls back after a real Youdao adapter rejects reversed output without cooling the provider for the next text', async () => {
        const run = createFreeFallbackRunner(1);
        const backup = vi.fn(async () => '备用服务的中文译文');
        let source = 'Keep the API name unchanged. 请保留 API 名称。';
        const candidates = [
            {identity: 'youdao-direction', label: '有道', translate: (signal: AbortSignal) =>
                translateFreeChineseWebText('youdaoFree', source, 'en', 'zh-Hans', signal)},
            {identity: 'backup-direction', label: '备用', translate: backup},
        ];
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {type: 'zh-CHS2en', tran: 'Keep the API name unchanged.'}}));
        const options = {timeoutMs: 5000, cooldownMs: 60_000, mode: 'sequential' as const};
        await expect(run(candidates, options)).resolves.toBe('备用服务的中文译文');
        expect(backup).toHaveBeenCalledOnce();
        expect((await run.getHealthSnapshot()).find(item => item.identity === 'youdao-direction')?.retryAt ?? 0).toBe(0);
        source = 'Keep the API name unchanged.';
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {type: 'en2zh-CHS', tran: '请保持 API 名称不变。'}}));
        await expect(run(candidates, options)).resolves.toBe('请保持 API 名称不变。');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.get('q')).toBe(source);
        expect(backup).toHaveBeenCalledOnce();
    });

    it('keeps the end of long Youdao paragraphs when the upstream silently truncates oversized requests', async () => {
        // 真实匿名接口对 685 字符段落返回了在约 600 字符处截止的结果；此端口模拟该边界。
        fetchMock.mockImplementation(async input => Response.json({fanyi: {tran: new URL(String(input)).searchParams.get('q')!.slice(0, 598)}}));
        const source = `${'x'.repeat(600)} The final prediction depends only on earlier positions.`;
        await expect(translateFreeChineseWebText('youdaoFree', source, 'en', 'zh-Hans')).resolves.toBe(source);
        const queries = fetchMock.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('q')!);
        expect(queries).toHaveLength(2);
        expect(queries.map(query => query.length)).toEqual([500, source.length - 500]);
        expect(queries.join('')).toBe(source);
    });

    it('respects the Youdao boundary without splitting non-BMP characters and keeps Iciba chunks at 1000 codepoints', async () => {
        fetchMock.mockImplementation(async input => Response.json({fanyi: {tran: new URL(String(input)).searchParams.get('q')!}}));
        const source = '😀'.repeat(501);
        await expect(translateFreeChineseWebText('youdaoFree', source, 'en', 'zh-Hans')).resolves.toBe(source);
        const queries = fetchMock.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('q')!);
        expect(queries.map(query => Array.from(query).length)).toEqual([500, 1]);
        expect(queries.every(query => !/[\uD800-\uDBFF]$/u.test(query) && !/^[\uDC00-\uDFFF]/u.test(query))).toBe(true);

        fetchMock.mockClear();
        fetchMock.mockImplementation(async (_input, init) => icibaResponse({err_no: 0, out: new URLSearchParams(String(init?.body)).get('q')}));
        const icibaSource = '😀'.repeat(1001);
        await expect(translateFreeChineseWebText('icibaFree', icibaSource, 'en', 'zh-Hans', new AbortController().signal)).resolves.toBe(icibaSource);
        const icibaQueries = fetchMock.mock.calls.map(([_input, init]) => new URLSearchParams(String(init?.body)).get('q')!);
        expect(icibaQueries.map(query => Array.from(query).length)).toEqual([1000, 1]);
    });

    it('does not start a second Youdao request after cancellation at its safe chunk boundary', async () => {
        const controller = new AbortController();
        fetchMock.mockImplementationOnce(async input => {
            expect(new URL(String(input)).searchParams.get('q')).toHaveLength(500);
            controller.abort();
            return Response.json({fanyi: {tran: 'first'}});
        });
        await expect(translateFreeChineseWebText('youdaoFree', 'a'.repeat(501), 'en', 'zh-Hans', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('prefers sentence endings and then whitespace within the safe bound without losing source characters', async () => {
        fetchMock.mockImplementation(async input => Response.json({fanyi: {tran: new URL(String(input)).searchParams.get('q')!}}));
        const sentence = `${'x'.repeat(480)}. `;
        const source = `${sentence}This masking keeps the final complete prediction. ${'z'.repeat(150)}`;
        await expect(translateFreeChineseWebText('youdaoFree', source, 'en', 'zh-Hans')).resolves.toBe(source);
        expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get('q')).toBe(sentence.trim());

        fetchMock.mockClear();
        const words = 'longword '.repeat(75);
        await expect(translateFreeChineseWebText('youdaoFree', words, 'en', 'zh-Hans')).resolves.toBe(words);
        expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get('q')).toBe('longword '.repeat(55).trim());

        fetchMock.mockClear();
        const chinese = `${'中'.repeat(480)}。${'文'.repeat(100)}`;
        await expect(translateFreeChineseWebText('youdaoFree', chinese, 'zh-Hans', 'en')).resolves.toBe(chinese);
        expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get('q')).toBe(`${'中'.repeat(480)}。`);
    });

    it('decrypts Iciba out and preserves multiple slots and line whitespace', async () => {
        const slots = serializeTranslationSlots([' Hello  ', '第二行'], 'iciba-test');
        fetchMock.mockImplementation(async () => icibaResponse());
        const output = await translateFreeChineseWebText('icibaFree', `${slots.payload}\r\n`, 'en', 'zh-Hans');
        expect(parseTranslationSlots(slots, output.trim())).toEqual([' 译文  ', '译文']);
    });

    it('rejects unsupported or same directions before network', async () => {
        expect(detectChineseScript('這是一個完整的繁體中文測試句子。')).toBe('Hant');
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hant')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        await expect(translateFreeChineseWebText('youdaoFree', '這是一個完整的繁體中文測試句子。', 'zh-Hant', 'auto')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'en')).rejects.toMatchObject({statusCode: 400});
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves auto direction from local Chinese script evidence', async () => {
        fetchMock.mockResolvedValue(Response.json({fanyi: {tran: 'English'}}));
        await translateFreeChineseWebText('youdaoFree', '这是一个完整的中文测试句子。', 'auto', 'auto');
        const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
        expect(url.searchParams.get('from')).toBe('zh-CHS');
        expect(url.searchParams.get('to')).toBe('en');
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: '中文'}}));
        await translateFreeChineseWebText('youdaoFree', 'Hello from auto detection', 'auto', 'zh-Hans');
        const fallbackUrl = new URL(String(fetchMock.mock.calls.at(-1)?.[0]));
        expect(fallbackUrl.searchParams.get('from')).toBe('en');
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: '自动目标'}}));
        await translateFreeChineseWebText('youdaoFree', 'English with an automatic target', 'en', 'auto');
        const autoTarget = new URL(String(fetchMock.mock.calls.at(-1)?.[0]));
        expect(autoTarget.searchParams.get('from')).toBe('en');
        expect(autoTarget.searchParams.get('to')).toBe('zh-CHS');
        await expect(translateFreeChineseWebText('youdaoFree', 'Plain auto text', 'auto', 'en')).rejects.toMatchObject({statusCode: 400});
    });

    it('propagates abort and classifies HTTP rate limits', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'zh-Hans', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        fetchMock.mockResolvedValue(new Response('', {status: 429}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 429, freeFailure: 'rate-limit'});
    });

    it('classifies every HTTP status family without exposing response text', async () => {
        for (const [status, freeFailure] of [[401, 'blocked'], [403, 'blocked'], [404, 'blocked'], [410, 'blocked'], [408, 'unavailable'], [429, 'rate-limit'], [402, 'quota'], [456, 'quota'], [500, 'unavailable'], [400, 'request']] as const) {
            fetchMock.mockResolvedValueOnce(new Response('private response body', {status}));
            await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: status, freeFailure});
        }
    });

    it('classifies transport and malformed responses as unavailable', async () => {
        fetchMock.mockRejectedValueOnce(new Error('network detail')); 
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'unavailable'});
        fetchMock.mockResolvedValueOnce(new Response('{broken', {headers: {'Content-Type': 'application/json'}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'zh-Hans')).rejects.toThrow('有道返回的不是有效 JSON');
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: '   '}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'unavailable'});
        fetchMock.mockResolvedValueOnce(Response.json({content: 'bad cipher'}));
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'unavailable'});
        fetchMock.mockResolvedValueOnce(Response.json({content: ''}));
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'unavailable'});
        fetchMock.mockResolvedValueOnce(Response.json({content: encryptedIciba([])}));
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'unavailable'});
        fetchMock.mockResolvedValueOnce(Response.json({content: encryptedIciba({err_no: 0, out: ''})}));
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'unavailable'});
    });

    it('classifies Iciba business statuses and sends no credential headers', async () => {
        for (const [errNo, freeFailure] of [[429, 'rate-limit'], [403, 'blocked'], [402, 'quota'], [7, 'request']] as const) {
            fetchMock.mockResolvedValueOnce(icibaResponse({err_no: errNo, out: ''}));
            await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: errNo, freeFailure});
        }
        fetchMock.mockResolvedValueOnce(icibaResponse({err_no: 'unknown', out: ''}));
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hans')).rejects.toMatchObject({freeFailure: 'request'});
        fetchMock.mockResolvedValueOnce(icibaResponse());
        await translateFreeChineseWebText('icibaFree', '中文测试句子', 'zh-Hans', 'en');
        fetchMock.mockResolvedValueOnce(icibaResponse());
        await translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hans');
        const [, init] = fetchMock.mock.calls.at(-1)!;
        expect(init?.credentials).toBe('omit');
        expect(init?.headers).toEqual({'Content-Type': 'application/x-www-form-urlencoded'});
    });

    it('handles non-string and blank input without a request', async () => {
        await expect(translateFreeChineseWebText('youdaoFree', 42 as unknown as string, 'en', 'zh-Hans')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        await expect(translateFreeChineseWebText('youdaoFree', ' \r\n\t ', 'en', 'zh-Hans')).resolves.toBe(' \r\n\t ');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('preserves cancellation during transport and between long chunks', async () => {
        const rejectedController = new AbortController();
        fetchMock.mockImplementationOnce(async () => {
            rejectedController.abort();
            throw new Error('cancelled transport');
        });
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'zh-Hans', rejectedController.signal)).rejects.toMatchObject({name: 'AbortError'});

        const chunkController = new AbortController();
        fetchMock.mockImplementationOnce(async () => {
            chunkController.abort();
            return Response.json({fanyi: {tran: '译文'}});
        });
        await expect(translateFreeChineseWebText('youdaoFree', '😀'.repeat(1001), 'en', 'zh-Hans', chunkController.signal)).rejects.toMatchObject({name: 'AbortError'});
    });

    it('preserves empty lines, empty slots, edge whitespace and non-BMP chunks', async () => {
        fetchMock.mockImplementation(async () => Response.json({fanyi: {tran: '译文'}}));
        const source = `  ${'😀'.repeat(1101)}  `;
        const packet = serializeTranslationSlots(['', source, '\n\t'], 'format-test');
        const output = await translateFreeChineseWebText('youdaoFree', packet.payload, 'en', 'zh-Hans');
        expect(parseTranslationSlots(packet, output)).toEqual(['', `  ${'译文'.repeat(3)}  `, '\n\t']);
        expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
        for (const [, init] of fetchMock.mock.calls) expect(init?.credentials).toBe('omit');
    });

    it('serializes slots so a pending slot does not start the next slot', async () => {
        let resolveFirst!: (value: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveFirst = resolve; }));
        const packet = serializeTranslationSlots(['first', 'second'], 'ordered-slots');
        const request = translateFreeChineseWebText('youdaoFree', packet.payload, 'en', 'zh-Hans');
        await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledOnce();
        resolveFirst(Response.json({fanyi: {tran: 'one'}}));
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: 'two'}}));
        await expect(request).resolves.toContain('two');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not start later slots or chunks after cancellation', async () => {
        const controller = new AbortController();
        fetchMock.mockImplementationOnce(async () => { controller.abort(); return Response.json({fanyi: {tran: 'one'}}); });
        const packet = serializeTranslationSlots(['first', 'second'], 'cancel-slots');
        await expect(translateFreeChineseWebText('youdaoFree', packet.payload, 'en', 'zh-Hans', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('checks cancellation after JSON parsing before starting the next chunk', async () => {
        const controller = new AbortController();
        const response = Response.json({fanyi: {tran: '第一段'}});
        response.json = async () => {
            controller.abort();
            return {fanyi: {tran: '第一段'}};
        };
        fetchMock.mockResolvedValueOnce(response);
        await expect(translateFreeChineseWebText('youdaoFree', 'a'.repeat(1001), 'en', 'zh-Hans', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('does not decrypt or request the remaining Iciba chunks when response parsing is cancelled', async () => {
        const controller = new AbortController();
        const response = icibaResponse();
        response.json = async () => {
            controller.abort();
            return {content: encryptedIciba({err_no: 0, out: 'first'})};
        };
        fetchMock.mockResolvedValueOnce(response);
        await expect(translateFreeChineseWebText('icibaFree', 'a'.repeat(1001), 'en', 'zh-Hans', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('stops at the next chunk if the caller cancels as the first parsed response settles', async () => {
        const controller = new AbortController();
        const response = Response.json({fanyi: {tran: 'first'}});
        response.json = async () => {
            queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => controller.abort())));
            return {fanyi: {tran: 'first'}};
        };
        fetchMock.mockResolvedValueOnce(response);
        await expect(translateFreeChineseWebText('youdaoFree', 'a'.repeat(501), 'en', 'zh-Hans', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });
});


describe('free Chinese web providers multilingual & webtranslate upgrades', () => {
    const keySecret = 'test-secret-key';
    const aesKeyStr = 'ydsecret://query/key/test-key';
    const aesIvStr = 'ydsecret://query/iv/test-iv';
    const keyOk = () => Response.json({code: 0, data: {secretKey: keySecret, aesKey: aesKeyStr, aesIv: aesIvStr}});
    const encryptYoudaoWeb = (payload: unknown) => {
        const cipher = createCipheriv('aes-128-cbc', md5Bytes(aesKeyStr), md5Bytes(aesIvStr));
        const raw = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString('base64');
        return raw.replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/gu, '');
    };

    it('icibaFree natively supports multilingual pairs and auto detection while rejecting zh-Hant targets and invalid/same directions', async () => {
        fetchMock.mockImplementation(async () => icibaResponse({err_no: 0, out: 'おはようございます'}));
        await expect(translateFreeChineseWebText('icibaFree', 'Good morning', 'en', 'ja')).resolves.toBe('おはようございます');
        const params = new URLSearchParams(String(fetchMock.mock.calls[0][1]?.body));
        expect(params.get('from')).toBe('en');
        expect(params.get('to')).toBe('ja');

        fetchMock.mockResolvedValueOnce(icibaResponse({err_no: 0, out: '你好世界'}));
        await expect(translateFreeChineseWebText('icibaFree', 'Bonjour le monde', 'auto', 'zh-Hans')).resolves.toBe('你好世界');
        const autoParams = new URLSearchParams(String(fetchMock.mock.calls[1][1]?.body));
        expect(autoParams.get('from')).toBe('auto');
        expect(autoParams.get('to')).toBe('zh');

        fetchMock.mockResolvedValueOnce(icibaResponse({err_no: 0, out: 'Hello world'}));
        await expect(translateFreeChineseWebText('icibaFree', '繁體中文來源', 'zh-Hant', 'en')).resolves.toBe('Hello world');
        expect(new URLSearchParams(String(fetchMock.mock.calls[2][1]?.body)).get('from')).toBe('zh');

        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'zh-Hant')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'auto')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'en', 'en')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        await expect(translateFreeChineseWebText('icibaFree', 'Hello', 'bad!', 'en')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
    });

    it('youdaoFree keeps fast jsonapi_s for en<->zh-Hans and auto-upgrades multilingual, zh-Hant, and non-en/zh auto texts to AES-CBC webtranslate', async () => {
        // Explicit en -> zh-Hant uses webtranslate with YOUDAO_GUEST_HEADER
        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockResolvedValueOnce(new Response(encryptYoudaoWeb({code: 0, translateResult: [[{tgt: '現代瀏覽器'}]]})));
        await expect(translateFreeChineseWebText('youdaoFree', 'Modern browser', 'en', 'zh-Hant')).resolves.toBe('現代瀏覽器');
        expect(String(fetchMock.mock.calls[0][0])).toContain('/webtranslate/key');
        expect(String(fetchMock.mock.calls[1][0])).toBe('https://dict.youdao.com/webtranslate');
        expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get(YOUDAO_GUEST_HEADER)).toMatch(/^-\d+@10\.108\.162\.139$/u);
        const bodyParams = new URLSearchParams(String(fetchMock.mock.calls[1][1]?.body));
        expect(bodyParams.get('from')).toBe('en');
        expect(bodyParams.get('to')).toBe('zh-CHT');

        // Auto with Japanese / Arabic / Traditional Chinese text routes to webtranslate
        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockResolvedValueOnce(new Response(encryptYoudaoWeb({code: 0, translateResult: [[{tgt: '你好'}]]})));
        await expect(translateFreeChineseWebText('youdaoFree', observedResidue.pairs[0].origin, 'auto', 'zh-Hans')).resolves.toBe('你好');

        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockResolvedValueOnce(new Response(encryptYoudaoWeb({code: 0, translateResult: [[{tgt: '早安'}]]})));
        await expect(translateFreeChineseWebText('youdaoFree', 'Nagi-chan おはよ〜', 'auto', 'zh-Hans')).resolves.toBe('早安');

        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockResolvedValueOnce(new Response(encryptYoudaoWeb({code: 0, translateResult: [[{tgt: 'Traditional'}]]})));
        await expect(translateFreeChineseWebText('youdaoFree', '繁體中文內容測試', 'auto', 'en')).resolves.toBe('Traditional');

        // Explicit same language or auto Chinese -> Chinese rejected without HTTP
        fetchMock.mockClear();
        await expect(translateFreeChineseWebText('youdaoFree', '这是一个完整的中文测试句子。', 'auto', 'zh-Hans')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        await expect(translateFreeChineseWebText('youdaoFree', 'English', 'en-US', 'en-GB')).rejects.toMatchObject({statusCode: 400, freeFailure: 'request'});
        expect(fetchMock).not.toHaveBeenCalled();

        // Plain English (including single Greek math symbols) auto -> zh-Hans still uses zero-DNR jsonapi_s
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: '中文译文'}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Set α = 0.5 and β = 1.', 'auto', 'zh-Hans')).resolves.toBe('中文译文');
        expect(String(fetchMock.mock.calls[0][0])).toContain('/jsonapi_s');

        // Chinese auto -> en uses zero-DNR jsonapi_s
        const packet = serializeTranslationSlots(['这是一个完整的中文测试句子。'], 'english_protocol');
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: 'A complete Chinese test sentence.'}}));
        expect(parseTranslationSlots(packet, await translateFreeChineseWebText('youdaoFree', packet.payload, 'auto', 'en'))).toEqual(['A complete Chinese test sentence.']);
    });

    it('youdaoFree webtranslate handles key/HTTP/decrypt/business errors and aborts cleanly', async () => {
        // Key fetch network failure & HTTP failure & invalid JSON
        fetchMock.mockRejectedValueOnce(new TypeError('network down'));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja')).rejects.toMatchObject({freeFailure: 'unavailable'});

        const preKeyAbort = new AbortController();
        fetchMock.mockImplementationOnce(async () => { preKeyAbort.abort(); throw new TypeError('aborted'); });
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja', preKeyAbort.signal)).rejects.toMatchObject({name: 'AbortError'});

        fetchMock.mockResolvedValueOnce(new Response('err', {status: 503}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja')).rejects.toMatchObject({statusCode: 503, freeFailure: 'unavailable'});

        fetchMock.mockResolvedValueOnce(Response.json({code: 1, data: {}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja')).rejects.toMatchObject({freeFailure: 'unavailable'});

        // Translate fetch: guest unavailable error passes through; generic network failure mapped; abort preserved
        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockRejectedValueOnce(Object.assign(new Error('no dnr'), {freeFailure: 'unavailable', freeGuestUnavailable: true}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja')).rejects.toMatchObject({freeGuestUnavailable: true});

        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockRejectedValueOnce(new TypeError('socket closed'));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja')).rejects.toMatchObject({freeFailure: 'unavailable'});

        const trAbort = new AbortController();
        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockImplementationOnce(async () => { trAbort.abort(); throw new TypeError('aborted'); });
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja', trAbort.signal)).rejects.toMatchObject({name: 'AbortError'});

        // HTTP error on translate
        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockResolvedValueOnce(new Response('rate limited', {status: 429}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja')).rejects.toMatchObject({statusCode: 429, freeFailure: 'rate-limit'});

        // Bad ciphertext, non-object JSON, business code 50 (blocked), business code 99 (unavailable), malformed translateResult
        for (const [body, expectedFailure] of [
            ['not-valid-cipher', 'unavailable'],
            [encryptYoudaoWeb(['array']), 'unavailable'],
            [encryptYoudaoWeb({code: 50}), 'blocked'],
            [encryptYoudaoWeb({code: 99}), 'unavailable'],
            [encryptYoudaoWeb({code: 0, translateResult: []}), 'unavailable'],
            [encryptYoudaoWeb({code: 0, translateResult: ['bad-paragraph']}), 'unavailable'],
            [encryptYoudaoWeb({code: 0, translateResult: [[{tgt: 123}]]}), 'unavailable'],
            [encryptYoudaoWeb({code: 0, translateResult: [[{tgt: '   '}]]}), 'unavailable'],
        ] as const) {
            fetchMock.mockResolvedValueOnce(keyOk()).mockResolvedValueOnce(new Response(body));
            await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja')).rejects.toMatchObject({freeFailure: expectedFailure});
        }

        // Mid-flight aborts after key/translate response headers and body read
        const abortKeyHeaders = new AbortController();
        fetchMock.mockImplementationOnce(async () => { abortKeyHeaders.abort(); return keyOk(); });
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja', abortKeyHeaders.signal)).rejects.toMatchObject({name: 'AbortError'});

        const abortKeyJson = new AbortController();
        const keyResp = keyOk();
        keyResp.json = async () => { abortKeyJson.abort(); return {code: 0, data: {secretKey: keySecret, aesKey: aesKeyStr, aesIv: aesIvStr}}; };
        fetchMock.mockResolvedValueOnce(keyResp);
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja', abortKeyJson.signal)).rejects.toMatchObject({name: 'AbortError'});

        const abortTrHeaders = new AbortController();
        fetchMock
            .mockResolvedValueOnce(keyOk())
            .mockImplementationOnce(async () => { abortTrHeaders.abort(); return new Response('cipher'); });
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja', abortTrHeaders.signal)).rejects.toMatchObject({name: 'AbortError'});

        const abortTrText = new AbortController();
        const trResp = new Response('cipher');
        trResp.text = async () => { abortTrText.abort(); return 'cipher'; };
        fetchMock.mockResolvedValueOnce(keyOk()).mockResolvedValueOnce(trResp);
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello', 'en', 'ja', abortTrText.signal)).rejects.toMatchObject({name: 'AbortError'});

        // Auto target with explicit zh-Hans source routes to en via jsonapi_s; invalid explicit language rejected
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: 'English output'}}));
        await expect(translateFreeChineseWebText('youdaoFree', '中文内容', 'zh-Hans', 'auto')).resolves.toBe('English output');

        // Regional English & uppercase AUTO normalization and same-language rejection
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: '规范化译文'}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello regional English', 'en-US', 'zh-CN')).resolves.toBe('规范化译文');
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: 'Normalized'}}));
        await expect(translateFreeChineseWebText('youdaoFree', '中文测试句子', 'zh-CN', 'en-GB')).resolves.toBe('Normalized');
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: '规范化译文'}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello uppercase', 'EN', 'zh-Hans')).resolves.toBe('规范化译文');
        fetchMock.mockResolvedValueOnce(Response.json({fanyi: {tran: '规范化译文'}}));
        await expect(translateFreeChineseWebText('youdaoFree', 'Hello auto uppercase', 'AUTO', 'zh-CN')).resolves.toBe('规范化译文');
        await expect(translateFreeChineseWebText('youdaoFree', 'Same English', 'en-US', 'en-GB')).rejects.toMatchObject({freeFailure: 'request', statusCode: 400});
        await expect(translateFreeChineseWebText('icibaFree', 'Same English', 'en-US', 'en-GB')).rejects.toMatchObject({freeFailure: 'request', statusCode: 400});
    });
});
