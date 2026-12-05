/**
 * @file tests/freeImageBatch.test.ts
 * 文件职责：验证图片翻译免费线路的多句组装分块、行数校验、先探测后并发调度，以及各单文本免费适配器的单请求多行传输行为。
 * 主要内容：覆盖 freeImageBatch 纯函数边界（多行隔离、超长单句、槽包隔离、错行报错、失败与取消中止）及 B站/火山/阿里/360/有道等真实适配器的单次 HTTP 打包验证。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    getFreeImagePackLimits,
    groupPackedImageSources,
    PackedImageBatchAlignmentError,
    parsePackedImageChunk,
    runProbedBoundedChunks,
    serializePackedImageChunk,
} from '@/src/providers/translation/freeImageBatch';
import {serializeTranslationSlots} from '@/src/core/translation/slotProtocol';
import {translateFreeWebText} from '@/src/providers/translation/free-web';
import {resetAlibabaCsrfCache, translateOfficialFreeWebText} from '@/src/providers/translation/free-official-web';
import {translateFreeChineseWebText} from '@/src/providers/translation/free-chinese-web';
import {translatePublicFreeWebText} from '@/src/providers/translation/free-public-web';
import {translateExtendedFreeWebText} from '@/src/providers/translation/free-extended-web';
import {translateBilibiliFree} from '@/src/providers/translation/bilibili-free';

describe('freeImageBatch 纯分块与探测并发调度', () => {
    it('按单线路上限打包相邻单行文本，隔离多行文本、超长单句和已有槽包，并保留原顺序', () => {
        const slotPacket = serializeTranslationSlots(['A', 'B']).payload;
        const oversized = 'x'.repeat(25);
        const sources = [
            'Line 1',
            'Line 2',
            'Line 3',
            'Line 4',
            'Multi\nline',
            'After multi 1',
            'After multi 2',
            oversized,
            slotPacket,
            'Tail',
        ];
        const chunks = groupPackedImageSources(sources, {maxItems: 3, maxCodepoints: 20});
        expect(chunks).toEqual([
            {indexes: [0, 1, 2], sources: ['Line 1', 'Line 2', 'Line 3'], packed: true},
            {indexes: [3], sources: ['Line 4'], packed: false},
            {indexes: [4], sources: ['Multi\nline'], packed: false},
            {indexes: [5], sources: ['After multi 1'], packed: false},
            {indexes: [6], sources: ['After multi 2'], packed: false},
            {indexes: [7], sources: [oversized], packed: false},
            {indexes: [8], sources: [slotPacket], packed: false},
            {indexes: [9], sources: ['Tail'], packed: false},
        ]);
        expect(serializePackedImageChunk(['  Alpha  ', 'Beta'])).toBe('Alpha\nBeta');
        expect(getFreeImagePackLimits('bilibiliFree')).toEqual({maxItems: 12, maxCodepoints: 1500});
        expect(getFreeImagePackLimits('myMemory')).toBeUndefined();
    });

    it('严格校验打包返回行数，兼容多余空行并拒绝错行、空串或非字符串', () => {
        expect(parsePackedImageChunk('译1\n\n译2\r\n译3', 3)).toEqual(['译1', '译2', '译3']);
        for (const bad of ['', '   ', null, 123, '仅一行', '译1\n译2\n译3\n多余行']) {
            expect(() => parsePackedImageChunk(bad, 3)).toThrow(PackedImageBatchAlignmentError);
        }
    });

    it('先执行首块探测，失败不启动余块；首块通过后按有界并发执行并在任一块失败时中止同组在途块', async () => {
        const controller = new AbortController();
        const probeFail = vi.fn(async () => { throw new Error('probe boom'); });
        await expect(runProbedBoundedChunks([1, 2, 3], 2, controller.signal, probeFail)).rejects.toThrow('probe boom');
        expect(probeFail).toHaveBeenCalledOnce();

        let siblingAborted = false;
        const started: number[] = [];
        await expect(runProbedBoundedChunks([0, 1, 2, 3], 2, controller.signal, async (chunk, _idx, chunkSignal) => {
            started.push(chunk);
            if (chunk === 0) return ['ok-0'];
            if (chunk === 1) {
                await new Promise(resolve => setTimeout(resolve, 10));
                throw new Error('chunk-1 failed');
            }
            return new Promise<string[]>((_resolve, reject) => {
                chunkSignal.addEventListener('abort', () => {
                    siblingAborted = true;
                    reject(chunkSignal.reason);
                }, {once: true});
            });
        })).rejects.toThrow('chunk-1 failed');
        expect(started).toEqual([0, 1, 2]);
        expect(siblingAborted).toBe(true);

        // 空分块、预取消、执行中父信号取消（含返回后取消与最终取消）边界
        expect(await runProbedBoundedChunks([], 2, new AbortController().signal, async () => [])).toEqual([]);
        const preAborted = new AbortController();
        preAborted.abort(new Error('pre aborted'));
        await expect(runProbedBoundedChunks([1], 2, preAborted.signal, async () => ['x'])).rejects.toThrow('pre aborted');

        const midAbort = new AbortController();
        await expect(runProbedBoundedChunks([0, 1, 2], 1, midAbort.signal, async chunk => {
            if (chunk === 1) midAbort.abort(new Error('parent aborted mid chunk'));
            return [`r-${chunk}`];
        })).rejects.toThrow('parent aborted mid chunk');

        const loopAbort = new AbortController();
        await expect(runProbedBoundedChunks([0, 1, 2, 3], 2, loopAbort.signal, async chunk => {
            if (chunk === 0) return ['r-0'];
            if (chunk === 1) {
                await new Promise(resolve => setTimeout(resolve, 10));
                return ['r-1'];
            }
            loopAbort.abort(new Error('loop aborted'));
            return ['r-2'];
        })).rejects.toThrow('loop aborted');
    });
});

describe('单文本免费适配器多句合批单请求传输', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        resetAlibabaCsrfCache();
    });

    it('volcengineFree / alibabaFree / icibaFree / so360Free / bilibiliFree 开启多行合批后仅发 1 次翻译 HTTP', async () => {
        const packed = 'Plate Settings\nPlate type\nPrint sequence';
        const translated = '打印板设置\n打印板类型\n打印顺序';

        // 1. 火山网页翻译
        const volcFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
            expect(JSON.parse(String(init?.body)).text).toBe(packed);
            return Response.json({base_resp: {status_code: 0}, translation: translated});
        });
        vi.stubGlobal('fetch', volcFetch);
        await expect(translateFreeWebText('volcengineFree', packed, 'en', 'zh-Hans', undefined, {splitLines: false}))
            .resolves.toBe(translated);
        expect(volcFetch).toHaveBeenCalledOnce();

        // 2. 阿里网页翻译（1 次 CSRF + 1 次翻译 POST）
        resetAlibabaCsrfCache();
        const aliFetch = vi.fn(async (input: unknown, init?: RequestInit) => {
            if (String(input).endsWith('/csrftoken')) {
                return Response.json({token: 'csrf-batch', headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM'});
            }
            expect((init?.body as FormData).get('query')).toBe(packed);
            return Response.json({success: true, data: {translateText: translated}});
        });
        vi.stubGlobal('fetch', aliFetch);
        await expect(translateOfficialFreeWebText('alibabaFree', packed, 'en', 'zh-Hans', undefined, {splitLines: false}))
            .resolves.toBe(translated);
        expect(aliFetch).toHaveBeenCalledTimes(2);

        // 3. 有道网页翻译（单次 GET）
        const youdaoFetch = vi.fn(async (input: unknown) => {
            expect(new URL(String(input)).searchParams.get('q')).toBe(packed);
            return Response.json({fanyi: {tran: translated, type: 'en2zh-CHS'}});
        });
        vi.stubGlobal('fetch', youdaoFetch);
        await expect(translateFreeChineseWebText('youdaoFree', packed, 'en', 'zh-Hans', undefined, {splitLines: false}))
            .resolves.toBe(translated);
        expect(youdaoFetch).toHaveBeenCalledOnce();

        // 4. 360 翻译（单次 POST）
        const so360Fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
            expect(new URLSearchParams(String(init?.body)).get('query')).toBe(packed);
            return Response.json({error: 0, data: {fanyi: translated}});
        });
        vi.stubGlobal('fetch', so360Fetch);
        await expect(translatePublicFreeWebText('so360Free', packed, 'en', 'zh-Hans', undefined, {splitLines: false}))
            .resolves.toBe(translated);
        expect(so360Fetch).toHaveBeenCalledOnce();

        // 5. B站免费翻译（strictLines 单次 POST 且提示要求严格保持行数，不在行数异常时内部串行回退）
        const biliFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
            const prompt: string = JSON.parse(String(init?.body)).messages[0].content;
            expect(prompt).toContain('严格保持与原文相同的行数和换行顺序');
            expect(prompt).toContain(packed);
            return Response.json({choices: [{finish_reason: 'stop', message: {content: '单行错位结果'}}]});
        });
        vi.stubGlobal('fetch', biliFetch);
        await expect(translateBilibiliFree({origin: packed, sourceLanguage: 'en', targetLanguage: 'zh-Hans'}, {strictLines: true}))
            .resolves.toBe('单行错位结果');
        expect(biliFetch).toHaveBeenCalledOnce();

        // 6. 扩展免费适配器（glosbeFree 单次 POST）
        const glosbeFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
            expect(init?.body).toBe(packed);
            return Response.json({translation: translated});
        });
        vi.stubGlobal('fetch', glosbeFetch);
        await expect(translateExtendedFreeWebText('glosbeFree', packed, 'en', 'zh-Hans', undefined, {splitLines: false}))
            .resolves.toBe(translated);
        expect(glosbeFetch).toHaveBeenCalledOnce();
    });
});
