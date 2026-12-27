let withProviderSnapshot: typeof import('./helpers/providerSnapshot').withProviderSnapshot;
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@/src/services/config/store', () => ({config: {from: 'auto', to: 'zh-Hans'}}));

const fetchMock = vi.fn<typeof fetch>();
let api: typeof import('@/src/providers/translation/google');
const HTML = 'translate-pa.googleapis.com';
const LIST = 'translate.googleapis.com';
const RPC = 'translate.google.com';
const UK = 'translate.google.co.uk';

function response(body: unknown, status = 200, headers?: Record<string, string>): Response {
    return {ok: status === 200, status, statusText: 'HTTP error',
        headers: new Headers(headers),
        text: vi.fn().mockResolvedValue(typeof body === 'string' ? body : JSON.stringify(body)),
    } as unknown as Response;
}
function rpcResponse(texts: string[], ids = texts.map((_, i) => String(i))): string {
    const records = texts.map((text, i) => ['wrb.fr', 'MkEWBc', JSON.stringify([
        null, [[[null, null, null, null, null, [[text]]]]],
    ]), null, null, null, ids[i]]);
    return `)]}'\n\n${JSON.stringify(records)}`;
}
function requestData(input: RequestInfo | URL, init?: RequestInit): {texts: string[]; from: string; to: string} {
    const url = new URL(String(input));
    if (url.hostname === HTML) {
        const payload = JSON.parse(String(init?.body))[0];
        return {texts: payload[0], from: payload[1], to: payload[2]};
    }
    if (url.hostname === LIST) return {
        texts: new URLSearchParams(String(init?.body)).getAll('q'),
        from: url.searchParams.get('sl')!, to: url.searchParams.get('tl')!,
    };
    const records = JSON.parse(new URLSearchParams(String(init?.body)).get('f.req')!)[0];
    const requests = records.map((record: unknown[]) => JSON.parse(String(record[1]))[0]);
    return {texts: requests.map((item: string[]) => item[0]), from: requests[0][1], to: requests[0][2]};
}
function successfulResponse(input: RequestInfo | URL, texts: string[]): Response {
    const host = new URL(String(input)).hostname;
    return response(host === HTML ? [texts] : host === LIST ? texts : rpcResponse(texts));
}
function hosts(): string[] { return fetchMock.mock.calls.map(([url]) => new URL(String(url)).hostname); }
async function flush<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    void promise.finally(() => { settled = true; }).catch(() => undefined);
    await Promise.resolve();
    for (let step = 0; !settled && step < 100; step++) await vi.advanceTimersToNextTimerAsync();
    return promise;
}

async function scheduledGoogle(maxConcurrentTranslations = 1) {
    const {createTranslationRequestScheduler} = await import('@/src/services/translation/requestScheduler');
    const {attachTranslationRequestScheduler} = await import('@/src/services/translation/requestSnapshot');
    const scheduler = createTranslationRequestScheduler(() => ({
        maxConcurrentTranslations, translationRequestsPerSecond: 0, translationRequestsPerMinute: 0,
    }));
    const identity = {service: 'google'};
    return {
        scheduler,
        start: (origin: string, signal?: AbortSignal, requestTimeoutMs = 5_000) => scheduler.schedule(lease => api.default(
            withProviderSnapshot(attachTranslationRequestScheduler({
                origin, sourceLanguage: 'en', targetLanguage: 'zh-Hans', abortSignal: signal, requestTimeoutMs,
            }, scheduler, identity, lease), {from: 'auto', to: 'zh-Hans'}),
        ), {signal, identity}),
    };
}

beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    api = await import('@/src/providers/translation/google');
    ({withProviderSnapshot} = await import('./helpers/providerSnapshot'));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Google 批量传输与换线', () => {
    async function imageRequest(origin: string[], options: {abortSignal?: AbortSignal; requestTimeoutMs?: number; enableNativeBatch?: boolean; labelSlots?: readonly number[]} = {}) {
        const {markImageTextBatch} = await import('@/src/services/translation/requestSnapshot');
        const {labelSlots, ...requestOptions} = options;
        return api.default(withProviderSnapshot(markImageTextBatch(
            {origin, sourceLanguage: 'en', targetLanguage: 'zh-Hans', ...requestOptions}, labelSlots,
        ), {from: 'en', to: 'zh-Hans'}));
    }
    it('userscript 即使收到内部图片标记或显式邻文选项，也保留普通网页批次和原始换行', async () => {
        vi.stubEnv('BROWSER', 'userscript');
        try {
            fetchMock.mockImplementation(async (url, init) => successfulResponse(url,
                requestData(url, init).texts.map(text => text.replace('FIRST.', '第一。').replace('SECOND.', '第二。'))));
            const sources = ['FIRST.\nSECOND.', 'SECOND.'];
            await expect(flush(imageRequest(sources, {labelSlots: [1]}))).resolves.toEqual(['第一。\n第二。', '第二。']);
            await expect(flush(api.translateGoogleTexts(sources, 'en', 'zh-Hans', undefined, undefined, true, undefined, [1])))
                .resolves.toEqual(['第一。\n第二。', '第二。']);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            for (const [url, init] of fetchMock.mock.calls) {
                expect(requestData(url, init).texts).toEqual(['<pre>FIRST.\nSECOND.</pre>', '<pre>SECOND.</pre>']);
            }
        } finally {vi.unstubAllEnvs();}
    });
    it('同图文字不进入收集窗，保留重复位置、标题和转义纯文本', async () => {
        const started = Date.now();
        fetchMock.mockImplementation(async (url, init) => {
            const {texts} = requestData(url, init);
            expect(Date.now()).toBe(started);
            let position = 0;
            return response([texts.map(html => html.replaceAll('A TITLE', '标题').replaceAll('RIGHT.', () => ++position === 1 ? '对。' : '右边。')
                .replaceAll('TURN.', '转弯。').replaceAll('READ &lt;b&gt; &amp; GO.', '读 &lt;b&gt; 然后走。'))]);
        });
        await expect(flush(imageRequest(['A TITLE', 'RIGHT.', 'TURN.', 'RIGHT.', 'READ <b> & GO.'])))
            .resolves.toEqual(['标题', '对。', '转弯。', '右边。', '读 <b> 然后走。']);
        expect(hosts()).toEqual([HTML]);
        expect(requestData(...fetchMock.mock.calls[0]).texts).toHaveLength(2);
    });
    it('短标签位置正确映射到第二个传输子批次，临时句号随译文回填去掉', async () => {
        const sources = [...Array<string>(32).fill('Wait.'), 'Look at the notary stamp.', 'CHECK THE SEAL', 'Compare the stamp.'];
        fetchMock.mockImplementation(async (url, init) => {
            const {texts} = requestData(url, init);
            return response([texts.map(html => html.replaceAll('Wait.', '等待。')
                .replace('Look at the notary stamp.', '查看公证印章。').replace('CHECK THE SEAL.', '检查印章。')
                .replace('Compare the stamp.', '比对印章。'))]);
        });
        await expect(flush(imageRequest(sources, {labelSlots: [33]}))).resolves.toEqual([
            ...Array<string>(32).fill('等待。'), '查看公证印章。', '检查印章', '比对印章。',
        ]);
        expect(hosts()).toEqual([HTML, HTML]);
        const documents = fetchMock.mock.calls.flatMap(([url, init]) => requestData(url, init).texts);
        expect(documents.find(html => html.includes('CHECK THE SEAL'))).toBe(
            '<p><span data-fr-slot="0">Look at the notary stamp.</span> <span data-fr-slot="1">CHECK THE SEAL.</span> <span data-fr-slot="2">Compare the stamp.</span></p>',
        );
    });
    it.each(['comma', 'missing', 'stray', 'duplicate'] as const)('同图 HTML %s 异常回退普通协议，保留原始文本和顺序', async shape => {
        fetchMock.mockImplementation(async (url, init) => {
            if (new URL(String(url)).hostname !== HTML) {
                expect(requestData(url, init).texts).toEqual(['STEP.', 'HOLD.']);
                return successfulResponse(url, ['走到中间。', '我会扶稳。']);
            }
            if (!requestData(url, init).texts.some(text => text.includes('data-fr-slot'))) {
                expect(requestData(url, init).texts).toEqual(['<pre>STEP.</pre>', '<pre>HOLD.</pre>']);
                return response([['<pre>走到中间。</pre>', '<pre>我会扶稳。</pre>']]);
            }
            const normal = '<p><span data-fr-slot="0">走到中间。</span> <span data-fr-slot="1">我会扶稳。</span></p>';
            const bad = shape === 'comma' ? normal.replace('中间。', '中间，') : shape === 'missing' ? '<p><span data-fr-slot="0">走。</span></p>'
                : shape === 'stray' ? normal.replace('</p>', '多余内容</p>') : normal.replace('slot="1"', 'slot="0"');
            return response([[bad]]);
        });
        await expect(flush(imageRequest(['STEP.', 'HOLD.']))).resolves.toEqual(['走到中间。', '我会扶稳。']);
        expect(hosts()).toEqual([HTML, HTML]);
    });
    it('同图语境与普通 HTML 都失败后才沿原顺序换接口，仍不更改原文', async () => {
        let htmlCalls = 0;
        fetchMock.mockImplementation(async (url, init) => {
            if (new URL(String(url)).hostname === HTML) {
                if (++htmlCalls === 1) return response([['<p><span data-fr-slot="0">第一，</span></p>']]);
                throw new TypeError('network failure');
            }
            expect(requestData(url, init).texts).toEqual(['FIRST.', 'SECOND.']);
            return successfulResponse(url, ['第一。', '第二。']);
        });
        await expect(flush(imageRequest(['FIRST.', 'SECOND.']))).resolves.toEqual(['第一。', '第二。']);
        expect(hosts()).toEqual([HTML, HTML, LIST]);
    });
    it('同时到达的两张图和普通网页请求不会共享图片邻文', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(html => html
            .replaceAll('FIRST.', '第一。').replaceAll('SECOND.', '第二。').replaceAll('THIRD.', '第三。').replaceAll('FOURTH.', '第四。')
            .replaceAll('PAGE.', '网页。'))));
        await expect(flush(Promise.all([
            imageRequest(['FIRST.', 'SECOND.']), imageRequest(['THIRD.', 'FOURTH.']), api.translateGoogleText('PAGE.', 'en', 'zh-Hans'),
        ]))).resolves.toEqual([['第一。', '第二。'], ['第三。', '第四。'], '网页。']);
        const payloads = fetchMock.mock.calls.map(call => requestData(...call).texts.join(' '));
        expect(payloads).toHaveLength(3);
        expect(payloads.filter(text => text.includes('data-fr-slot'))).toHaveLength(2);
        expect(payloads.every(text => !(text.includes('FIRST.') && text.includes('THIRD.')))).toBe(true);
    });
    it('同图协议尊重关闭原生合批和不可序列化的标记边界', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(html => html.replace('FIRST.', '第一。').replace('SECOND.', '第二。'))));
        await expect(flush(imageRequest(['FIRST.', 'SECOND.'], {enableNativeBatch: false}))).resolves.toEqual(['第一。', '第二。']);
        expect(fetchMock.mock.calls.map(call => requestData(...call).texts)).toEqual([['<pre>FIRST.</pre>'], ['<pre>SECOND.</pre>']]);
        fetchMock.mockClear();
        const {markImageTextBatch} = await import('@/src/services/translation/requestSnapshot');
        const publicRequest = JSON.parse(JSON.stringify(markImageTextBatch({origin: ['FIRST.', 'SECOND.'], sourceLanguage: 'en', targetLanguage: 'zh-Hans'})));
        await expect(flush(api.default(withProviderSnapshot(publicRequest, {from: 'en', to: 'zh-Hans'})))).resolves.toEqual(['第一。', '第二。']);
        expect(requestData(...fetchMock.mock.calls[0]).texts).toEqual(['<pre>FIRST.</pre>', '<pre>SECOND.</pre>']);
    });
    it('有界同图批次按项目数和转义后的字符数分组，空批次不发送请求', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(html => html.replaceAll('Source', '来源'))));
        const sources = Array.from({length: 33}, (_, index) => `Source ${index}.`);
        await expect(flush(imageRequest(sources))).resolves.toEqual(sources.map(text => text.replace('Source', '来源')));
        expect(fetchMock.mock.calls).toHaveLength(2);
        fetchMock.mockClear();
        const large = 'Source ' + '&'.repeat(1800) + '.';
        await expect(flush(imageRequest([large, large]))).resolves.toEqual([large.replace('Source', '来源'), large.replace('Source', '来源')]);
        expect(fetchMock.mock.calls).toHaveLength(2);
        expect(fetchMock.mock.calls.every(call => requestData(...call).texts.join('').length <= 10_000)).toBe(true);
        fetchMock.mockClear();
        await expect(flush(imageRequest([]))).resolves.toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('同图请求提前取消不发送，开始后取消立即返回，忽略 abort 的网络仍持有租约', async () => {
        const before = new AbortController(); before.abort();
        await expect(flush(imageRequest(['FIRST.'], {abortSignal: before.signal}))).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).not.toHaveBeenCalled();
        const controller = new AbortController(), pending: Array<() => void> = [], held: Promise<unknown>[] = [];
        fetchMock.mockImplementation((url, init) => new Promise(resolve => {pending.push(() => resolve(successfulResponse(url, requestData(url, init).texts)));}));
        const request = api.translateGoogleTexts(['FIRST.'], 'en', 'zh-Hans', controller.signal, 5000, true, {holdUntil: (transport: Promise<unknown>) => held.push(transport)} as never, true);
        void request.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(held).toHaveLength(1);
        let settled = false; void held[0].finally(() => {settled = true;}).catch(() => undefined);
        controller.abort();
        await expect(request).rejects.toMatchObject({name: 'AbortError'});
        expect(settled).toBe(false);
        pending[0](); await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
    });
    it('同图请求总预算到期立即停止等待，不发送超过剩余时间的回退', async () => {
        fetchMock.mockImplementation(async (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true})));
        await expect(flush(imageRequest(['FIRST.', 'SECOND.'], {requestTimeoutMs: 50}))).rejects.toThrow('总请求时间');
        expect(fetchMock).toHaveBeenCalledOnce();
    });
    it('同图 HTML 冷连接允许四秒，三秒内返回仍使用邻文且不切换独立协议', async () => {
        fetchMock.mockImplementation(async (url, init) => {
            await new Promise(resolve => setTimeout(resolve, 3000));
            return successfulResponse(url, requestData(url, init).texts.map(html => html.replaceAll('FIRST.', '第一。').replaceAll('SECOND.', '第二。')));
        });
        await expect(flush(imageRequest(['FIRST.', 'SECOND.']))).resolves.toEqual(['第一。', '第二。']);
        expect(hosts()).toEqual([HTML]);
    });
    it.each(['constructor', '__proto__'])('未知语言 %s 原样提交，不能继承 Object 原型值', async language => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => 'translated')));
        await expect(flush(api.translateGoogleTexts(['source'], language, language))).resolves.toEqual(['translated']);
        expect(requestData(...fetchMock.mock.calls[0])).toMatchObject({from: language, to: language});
    });
    it('关闭合批时显式数组逐条 HTTP，保留空白并跳过 120ms 收集窗', async () => {
        const starts: number[] = [];
        fetchMock.mockImplementation(async (url, init) => {
            starts.push(Date.now());
            return successfulResponse(url, requestData(url, init).texts.map(text => `译文${text.match(/\d+/)![0]}`));
        });
        const start = Date.now();
        await expect(flush(api.translateGoogleTexts(['Paragraph 1', ' \n', 'Paragraph 2'], 'en', 'zh', undefined, 2_000, false)))
            .resolves.toEqual(['译文1', ' \n', '译文2']);
        expect(fetchMock.mock.calls.map(([url, init]) => requestData(url, init).texts.length)).toEqual([1, 1]);
        expect(starts[0]).toBe(start);
        expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(200);
    });
    it('关闭合批的异步逐条链在入口复制来源，外部修改不能改变后续槽', async () => {
        const origins = ['Paragraph 1', 'Paragraph 2'];
        let release!: () => void;
        const first = new Promise<void>(resolve => {release = resolve;});
        let calls = 0;
        fetchMock.mockImplementation(async (url, init) => {
            if (calls++ === 0) await first;
            return successfulResponse(url, requestData(url, init).texts.map(text => `译文${text.match(/\d+/)![0]}`));
        });
        const request = api.translateGoogleTexts(origins, 'en', 'zh', undefined, 2_000, false);
        await vi.advanceTimersByTimeAsync(0);
        origins[1] = 'Paragraph 99';
        origins.push('Paragraph 100');
        release();
        await expect(flush(request)).resolves.toEqual(['译文1', '译文2']);
        expect(fetchMock.mock.calls.map(([url, init]) => requestData(url, init).texts[0]))
            .toEqual(['<pre>Paragraph 1</pre>', '<pre>Paragraph 2</pre>']);
    });

    it('关闭的 scalar 请求不混入同时打开的 Google 收集批次', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url,
            requestData(url, init).texts.map(text => `译文${text.match(/\d+/)![0]}`)));
        await expect(flush(Promise.all([
            api.default(withProviderSnapshot({origin: 'Paragraph 1', sourceLanguage: 'en', targetLanguage: 'zh', enableNativeBatch: false}, {from: 'auto', to: 'zh-Hans'})),
            api.default(withProviderSnapshot({origin: 'Paragraph 2', sourceLanguage: 'en', targetLanguage: 'zh', enableNativeBatch: true}, {from: 'auto', to: 'zh-Hans'})),
            api.default(withProviderSnapshot({origin: 'Paragraph 3', sourceLanguage: 'en', targetLanguage: 'zh', enableNativeBatch: true}, {from: 'auto', to: 'zh-Hans'})),
        ]))).resolves.toEqual(['译文1', '译文2', '译文3']);
        expect(fetchMock.mock.calls.map(([url, init]) => requestData(url, init).texts.length)).toEqual([1, 2]);
    });
    it('关闭合批后的迟到取消不会返回前面已完成的部分译文', async () => {
        const controller = new AbortController();
        fetchMock.mockImplementation(async (url) => {controller.abort(); return successfulResponse(url, ['迟到译文']);});
        const request = api.translateGoogleTexts(['Paragraph 1', 'Paragraph 2'], 'en', 'zh', controller.signal, 2_000, false);
        await expect(flush(request)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('连续错峰到达的 20 个段落只产生 5 个批次，输出顺序保留', async () => {
        const starts: number[] = [];
        fetchMock.mockImplementation(async (url, init) => {
            starts.push(Date.now());
            return successfulResponse(url, requestData(url, init).texts.map(text => `译文${text.match(/\d+/)![0]}`));
        });
        const requests: Promise<string>[] = [];
        for (let index = 0; index < 20; index++) {
            requests.push(api.translateGoogleText(`Paragraph ${index}`, 'en', 'zh'));
            await vi.advanceTimersByTimeAsync(30);
        }
        await expect(flush(Promise.all(requests))).resolves.toEqual(Array.from({length: 20}, (_, index) => `译文${index}`));
        expect(fetchMock.mock.calls.map(([url, init]) => requestData(url, init).texts.length)).toEqual([4, 4, 4, 4, 4]);
        expect(starts.slice(1).every((at, index) => at - starts[index]! >= 200)).toBe(true);
    });
    it('显式大数组满批立即发送，尾批只等待 HTTP 节流，不再等待收集窗', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url,
            requestData(url, init).texts.map(text => `译文${text.match(/\d+/)![0]}`)));
        const sources = Array.from({length: 65}, (_, index) => `Paragraph ${index}`);
        const request = api.translateGoogleTexts(sources, 'en', 'zh');
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(400);
        await expect(request).resolves.toEqual(sources.map((_, index) => `译文${index}`));
        expect(fetchMock.mock.calls.map(([url, init]) => requestData(url, init).texts.length)).toEqual([32, 32, 1]);
    });
    it('接近一万字符的普通段落可以合批，单个超长段落独立发送并保留完整内容', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '完整译文')));
        await expect(flush(api.translateGoogleTexts(['A'.repeat(4900), 'B'.repeat(4900)], 'en', 'zh'))).resolves.toEqual(['完整译文', '完整译文']);
        expect(fetchMock).toHaveBeenCalledOnce();
        fetchMock.mockClear();
        await expect(flush(api.translateGoogleTexts(['C'.repeat(12_000), 'Next'], 'en', 'zh'))).resolves.toEqual(['完整译文', '完整译文']);
        expect(fetchMock.mock.calls.map(([url, init]) => requestData(url, init).texts.length)).toEqual([1, 1]);
        expect(requestData(...fetchMock.mock.calls[0]!).texts[0]).toBe(`<pre>${'C'.repeat(12_000)}</pre>`);
    });

    it('rejects an RPC slot containing a malformed middle subsegment instead of dropping prose', async () => {
        const records = JSON.parse(rpcResponse(['whole']).split('\n').at(-1)!);
        const payload = JSON.parse(records[0][2]);
        for (const bad of [null, [7], []]) {
            vi.resetModules(); api = await import('@/src/providers/translation/google'); ({withProviderSnapshot} = await import('./helpers/providerSnapshot')); fetchMock.mockReset();
            payload[1][0][0][5] = [['前半句'], bad, ['后半句']];
            records[0][2] = JSON.stringify(payload);
            const badBody = `)]}'\n\n${JSON.stringify(records)}`;
            fetchMock.mockResolvedValueOnce(response('', 502)).mockResolvedValueOnce(response('', 502))
                .mockResolvedValueOnce(response(badBody))
                .mockResolvedValueOnce(response(rpcResponse(['回退译文'])));
            await expect(flush(api.translateGoogleTexts(['whole'], 'en', 'zh'))).resolves.toEqual(['回退译文']);
            expect(hosts()).toEqual([HTML, LIST, RPC, UK]);
        }
    });
    it('all endpoints with broken arrays expose a structural error and permit standalone recovery', async () => {
        fetchMock.mockImplementation(async (url, init) => {
            const data = requestData(url, init);
            return data.texts.length > 1 ? response('[]') : successfulResponse(url, ['恢复译文']);
        });
        await expect(flush(api.translateGoogleTexts(['First', 'Second'], 'en', 'zh')))
            .rejects.toMatchObject({kind: 'response', code: 'NATIVE_BATCH_RESPONSE_INVALID', retryable: false});
        expect(fetchMock).toHaveBeenCalledTimes(4);
        await expect(flush(api.translateGoogleText('First', 'en', 'zh'))).resolves.toBe('恢复译文');
        expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('preserves invisible blank origins locally and rejects invisible empty translations', async () => {
        fetchMock.mockResolvedValueOnce(response([['\u200b']])).mockResolvedValueOnce(response(['译文']));
        await expect(flush(api.translateGoogleTexts(['\u200b', 'Text'], 'en', 'zh')))
            .resolves.toEqual(['\u200b', '译文']);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it('优先浏览器批量接口，纯文本转义、换行与实体只还原一次', async () => {
        fetchMock.mockResolvedValue(response([['<pre>第一行 &amp; &lt;b&gt;\n  第二行\n\n&amp;lt;</pre>']]));
        const request = api.default(withProviderSnapshot({origin: '<b>Hello & world</b>\n  Next line\n\n&lt;'}, {from: 'auto', to: 'zh-Hans'}));
        await expect(flush(request)).resolves.toBe('第一行 & <b>\n  第二行\n\n&lt;');
        expect(hosts()).toEqual([HTML]);
        const init = fetchMock.mock.calls[0]![1]!;
        expect(init.method).toBe('POST');
        expect(init.headers).toMatchObject({'Content-Type': 'application/json+protobuf'});
        expect(JSON.parse(String(init.body))).toEqual([
            [['<pre>&lt;b&gt;Hello &amp; world&lt;/b&gt;\n  Next line\n\n&amp;lt;</pre>'], 'auto', 'zh-CN'], 'wt_lib',
        ]);
    });
    it('还原合法 Unicode 数字实体，保留非法码点与已转义的实体字面量', async () => {
        fetchMock.mockResolvedValue(response([['<pre>&#65; &#x1F642; &#X1F680; &#0; &#xD800; &#1114112; &amp;#65; &QUOT; &apos; &nbsp;</pre>']]));
        await expect(flush(api.translateGoogleText('Unicode character references', 'en', 'zh')))
            .resolves.toBe('A 🙂 🚀 &#0; &#xD800; &#1114112; &#65; " \' \u00a0');
        expect(hosts()).toEqual([HTML]);
    });
    it('并发段落与显式数组共享一批请求，并按原调用者顺序返回', async () => {
        fetchMock.mockResolvedValue(response([['第一段', '第二段', '第三段']]));
        const single = api.translateGoogleText('First paragraph', 'en', 'zh-Hans');
        const batch = api.default(withProviderSnapshot({origin: ['Second paragraph', 'Third paragraph'], sourceLanguage: 'en', targetLanguage: 'zh-Hans'}, {from: 'auto', to: 'zh-Hans'}));
        await expect(flush(Promise.all([single, batch]))).resolves.toEqual(['第一段', ['第二段', '第三段']]);
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))[0][0]).toHaveLength(3);
    });
    it('不同语言隔离，中文书写系统与 Google 别名正确映射', async () => {
        fetchMock.mockImplementation(async (_url, init) => {
            const data = requestData(_url, init);
            return successfulResponse(_url, data.texts.map(() => `${data.from}:${data.to}`));
        });
        const tasks = [api.translateGoogleText('Hello', 'nb', 'zh-Hant'), api.translateGoogleText('Hello', 'fil', 'zh-Hans')];
        await expect(flush(Promise.all(tasks))).resolves.toEqual(['no:zh-TW', 'tl:zh-CN']);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it('合批同时限制条数与转义后的大小，空槽原样保留', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '译文')));
        const many = Array.from({length: 65}, (_, i) => `Paragraph ${i}`);
        await expect(flush(api.translateGoogleTexts(many, 'en', 'zh'))).resolves.toHaveLength(65);
        expect(fetchMock.mock.calls.map(([url, init]) => requestData(url, init).texts.length)).toEqual([32, 32, 1]);
        fetchMock.mockClear();
        await expect(flush(api.translateGoogleTexts(['&'.repeat(1000), '&'.repeat(1000), '  \n', ''], 'en', 'zh')))
            .resolves.toEqual(['译文', '译文', '  \n', '']);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await expect(api.translateGoogleTexts([], 'en', 'zh')).resolves.toEqual([]);
    });
    it('浏览器接口失败后整批换到网页批量接口，不访问淘汰的 single', async () => {
        fetchMock.mockResolvedValueOnce(response('unavailable', 503)).mockResolvedValueOnce(response([['第一段', 'en'], ['第二段', 'en']]));
        await expect(flush(api.translateGoogleTexts(['First paragraph', 'Second paragraph'], 'auto', 'zh'))).resolves.toEqual(['第一段', '第二段']);
        expect(hosts()).toEqual([HTML, LIST]);
        const [url, init] = fetchMock.mock.calls[1]!;
        expect(new URL(String(url)).pathname).toBe('/translate_a/t');
        expect(new URLSearchParams(String(init?.body)).getAll('q')).toEqual(['First paragraph', 'Second paragraph']);
    });
    it('批量返回缺槽、空译文或错误类型时继续换线，不能错配原文', async () => {
        for (const bad of [[['只有一段']], [['', '第二段']], [['<pre></pre>', '第二段']], [[12, '第二段']]]) {
            vi.resetModules(); api = await import('@/src/providers/translation/google'); ({withProviderSnapshot} = await import('./helpers/providerSnapshot')); fetchMock.mockReset();
            fetchMock.mockResolvedValueOnce(response(bad)).mockResolvedValueOnce(response(['第一段', '第二段']));
            await expect(flush(api.translateGoogleTexts(['First', 'Second'], 'en', 'zh'))).resolves.toEqual(['第一段', '第二段']);
            expect(hosts()).toEqual([HTML, LIST]);
        }
    });
    it('RPC 整批回退按编号还原乱序结果，保留换行与服务端片段', async () => {
        fetchMock.mockResolvedValueOnce(response('', 502)).mockResolvedValueOnce(response('', 502))
            .mockResolvedValueOnce(response(rpcResponse(['第二段', '第一段'], ['1', '0'])));
        await expect(flush(api.translateGoogleTexts(['First', 'Second'], 'en', 'zh'))).resolves.toEqual(['第一段', '第二段']);
        expect(hosts()).toEqual([HTML, LIST, RPC]);
        const payload = JSON.parse(new URLSearchParams(String(fetchMock.mock.calls[2]![1]!.body)).get('f.req')!);
        expect(payload[0].map((record: unknown[]) => record[3])).toEqual(['0', '1']);
        expect(JSON.parse(payload[0][1][1])[0]).toEqual(['Second', 'en', 'zh-CN', true]);
    });
    it.each([['0', '0'], ['1'], ['unexpected', '0']].map(ids => ({ids})))('RPC 重复、缺失或非法编号 $ids 不会静默接受', async ({ids}) => {
        fetchMock.mockResolvedValueOnce(response('', 503)).mockResolvedValueOnce(response('', 503))
            .mockResolvedValueOnce(response(rpcResponse(ids.map(() => '错误槽'), ids)))
            .mockResolvedValueOnce(response(rpcResponse(['第一段', '第二段'])));
        await expect(flush(api.translateGoogleTexts(['First', 'Second'], 'en', 'zh'))).resolves.toEqual(['第一段', '第二段']);
        expect(hosts()).toEqual([HTML, LIST, RPC, UK]);
    });
    it('解析 RPC 帧忽略无关记录，且不额外插入空格', async () => {
        const payload = [null, [[[null, null, null, null, null, [['第一句。'], ['第二句！']]]]]];
        const body = `)]}'\n\n120\nnot json\n[broken\n${JSON.stringify([
            ['other'],
            ['wrb.fr', 'Other', '{}'],
            ['wrb.fr', 'MkEWBc', JSON.stringify(payload), null, null, null, '0'],
        ])}`;
        fetchMock.mockResolvedValueOnce(response('', 502)).mockResolvedValueOnce(response('', 502))
            .mockResolvedValueOnce(response(body));
        await expect(flush(api.translateGoogleTexts(['Sentence one. Sentence two!'], 'en', 'zh'))).resolves.toEqual(['第一句。第二句！']);
    });

    it('RPC 批量响应跳过损坏帧，在损坏 record[2]/HTML验证码/非数组响应时回退下一入口；非批模式保留空白段', async () => {
        const badRpcBody = `)]}'\n[broken\n${JSON.stringify([['other'], ['wrb.fr', 'MkEWBc', '{broken', null, null, null, '0']])}`;
        const emptySegPayload = [null, [[[null, null, null, null, null, [['']]]]]];
        for (const malformedRecord2 of [null, 'null', JSON.stringify(emptySegPayload)]) {
            vi.resetModules(); api = await import('@/src/providers/translation/google'); ({withProviderSnapshot} = await import('./helpers/providerSnapshot')); fetchMock.mockReset();
            const malformedBody = `)]}'\n${JSON.stringify([['wrb.fr', 'MkEWBc', malformedRecord2, null, null, null, '0']])}`;
            fetchMock
                .mockResolvedValueOnce(new Response('<html><body>captcha</body></html>', {status: 200}))
                .mockResolvedValueOnce(new Response('{"not":"array"}', {status: 200}))
                .mockResolvedValueOnce(response(badRpcBody))
                .mockResolvedValueOnce(response(malformedBody));
            await expect(flush(api.translateGoogleTexts(['First', 'Second'], 'en', 'zh'))).rejects.toThrow('返回格式异常');
        }

        vi.resetModules(); api = await import('@/src/providers/translation/google'); ({withProviderSnapshot} = await import('./helpers/providerSnapshot')); fetchMock.mockReset();
        fetchMock
            .mockResolvedValueOnce(new Response('<html><body>captcha</body></html>', {status: 200}))
            .mockResolvedValueOnce(new Response('{"not":"array"}', {status: 200}))
            .mockResolvedValueOnce(response(badRpcBody))
            .mockResolvedValueOnce(response(rpcResponse(['第一段', '第二段'])));
        await expect(flush(api.translateGoogleTexts(['First', 'Second'], 'en', 'zh'))).resolves.toEqual(['第一段', '第二段']);

        // 取消同一语言对两条排队请求中的一条，保留另一条正常完成（覆盖 pendingPairStats 递减分支）
        fetchMock.mockReset();
        fetchMock.mockImplementationOnce(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '保留译文')));
        const cancelOne = new AbortController();
        const firstPending = api.translateGoogleText('Drop me', 'en', 'zh', cancelOne.signal).catch(error => error);
        const secondPending = api.translateGoogleText('Keep me', 'en', 'zh');
        cancelOne.abort();
        await expect(firstPending).resolves.toMatchObject({name: 'AbortError'});
        await expect(flush(secondPending)).resolves.toBe('保留译文');

        // 关闭原生批量时，纯空白段落直接原样保留且不发请求，已取消信号直接拒绝
        fetchMock.mockReset();
        fetchMock.mockImplementationOnce(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '有效段')));
        await expect(flush(api.translateGoogleTexts(['   ', 'Actual'], 'en', 'zh', undefined, undefined, false)))
            .resolves.toEqual(['   ', '有效段']);
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(api.translateGoogleTexts(['Skipped'], 'en', 'zh', preAborted.signal, undefined, false))
            .rejects.toMatchObject({name: 'AbortError'});

        // 全部入口冷却、非 Error 抛出、零预算超时，以及响应返回瞬间取消/超时边界
        fetchMock.mockReset();
        fetchMock.mockImplementation(async () => ({
            get ok() {
                throw 'non-error-failure';
            },
        }) as unknown as Response);
        await expect(flush(api.translateGoogleOwnerTexts(['Fail all'], 'en', 'zh', new AbortController().signal)))
            .rejects.toThrow('non-error-failure');
        await expect(api.translateGoogleOwnerTexts(['All cooling'], 'en', 'zh', new AbortController().signal))
            .rejects.toThrow('入口暂时冷却');
        await vi.advanceTimersByTimeAsync(35_000);
        await expect(api.translateGoogleOwnerTexts(['Zero budget'], 'en', 'zh', new AbortController().signal, undefined, 0))
            .rejects.toThrow('总请求时间已耗尽');

        const lateAbort = new AbortController();
        const realJsonParse = JSON.parse;
        const parseSpy = vi.spyOn(JSON, 'parse').mockImplementationOnce((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
            lateAbort.abort();
            return realJsonParse(text, reviver);
        });
        fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(response([['晚到译文']]));
        try {
            await expect(flush(api.translateGoogleOwnerTexts(['Late abort'], 'en', 'zh', lateAbort.signal)))
                .rejects.toMatchObject({name: 'AbortError'});
        } finally {
            parseSpy.mockRestore();
        }

        fetchMock.mockReset();
        fetchMock.mockImplementationOnce(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => {
                vi.setSystemTime(Date.now() + 20_000);
                return JSON.stringify([['超时后返回']]);
            },
        }) as unknown as Response);
        await expect(flush(api.translateGoogleOwnerTexts(['Late deadline'], 'en', 'zh', new AbortController().signal, undefined, 500)))
            .rejects.toThrow('谷歌翻译总请求时间已耗尽');
    });
});

describe('Google 端点健康与预算', () => {
    it('网络失败和 5xx 对后续段落冷却，到期仅一个探测请求', async () => {
        fetchMock.mockRejectedValueOnce(new Error('private transport URL')).mockResolvedValue(response(['后备译文']));
        await expect(flush(api.translateGoogleText('First', 'en', 'zh'))).resolves.toBe('后备译文');
        await expect(flush(api.translateGoogleText('Second', 'en', 'zh'))).resolves.toBe('后备译文');
        expect(hosts()).toEqual([HTML, LIST, LIST]);
        await vi.advanceTimersByTimeAsync(30_000);
        let resolveProbe!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveProbe = resolve; }));
        const probe = api.translateGoogleText('Recovery probe', 'en', 'zh');
        await vi.advanceTimersByTimeAsync(120);
        await expect(flush(api.translateGoogleText('Concurrent paragraph', 'en', 'zh'))).resolves.toBe('后备译文');
        expect(hosts()).toEqual([HTML, LIST, LIST, HTML, LIST]);
        resolveProbe(response([['恢复译文']]));
        await expect(probe).resolves.toBe('恢复译文');
        fetchMock.mockResolvedValue(response([['正常译文']]));
        await expect(flush(api.translateGoogleText('Next', 'en', 'zh'))).resolves.toBe('正常译文');
        expect(hosts().at(-1)).toBe(LIST);
    });
    it('403 与 XSRF 拒绝仍按入口冷却五分钟，普通 400 不淘汰入口', async () => {
        fetchMock.mockResolvedValueOnce(response('bad language', 400)).mockResolvedValueOnce(response(['后备']))
            .mockResolvedValueOnce(response('bad language', 400)).mockResolvedValueOnce(response([['下一段']]));
        await expect(flush(api.translateGoogleText('First', 'en', 'zh'))).resolves.toBe('后备');
        await expect(flush(api.translateGoogleText('Second', 'en', 'zh'))).resolves.toBe('下一段');
        expect(hosts()).toEqual([HTML, LIST, LIST, HTML]);
        fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(response('<html>private</html>', 403)).mockResolvedValueOnce(response('', 403))
            .mockResolvedValueOnce(response('["xsrf"]', 400)).mockResolvedValue(response(rpcResponse(['备用'])));
        await expect(flush(api.translateGoogleText('Third', 'en', 'zh'))).resolves.toBe('备用');
        await expect(flush(api.translateGoogleText('Fourth', 'en', 'zh'))).resolves.toBe('备用');
        expect(hosts()).toEqual([HTML, LIST, RPC, UK, UK]);
        await vi.advanceTimersByTimeAsync(300_000);
        fetchMock.mockResolvedValue(response([['恢复']]));
        await expect(flush(api.translateGoogleText('Fifth', 'en', 'zh'))).resolves.toBe('恢复');
        expect(hosts().at(-1)).toBe(HTML);
    });
    it('较早请求迟到成功不会清掉新请求记录的故障', async () => {
        fetchMock.mockResolvedValueOnce(response([['初始成功']]));
        await flush(api.translateGoogleText('Initial paragraph', 'en', 'zh'));
        fetchMock.mockReset();
        let resolveOld!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
            .mockResolvedValueOnce(response('', 503)).mockResolvedValue(response(['后备']));
        const old = api.translateGoogleText('Old paragraph', 'en', 'zh');
        await vi.advanceTimersByTimeAsync(120);
        await expect(flush(api.translateGoogleText('New paragraph', 'en', 'zh'))).resolves.toBe('后备');
        resolveOld(response([['迟到成功']])); await expect(old).resolves.toBe('迟到成功');
        await expect(flush(api.translateGoogleText('Next paragraph', 'en', 'zh'))).resolves.toBe('后备');
        expect(hosts()).toEqual([HTML, HTML, LIST, LIST]);
    });
    it.each([[400,400,413,422], [503,503,503,503]].map(statuses => ({statuses})))('所有接口失败保留一致 HTTP 分类 $statuses 且不泄露正文', async ({statuses}) => {
        for (const status of statuses) fetchMock.mockResolvedValueOnce(response('<html>private original secret.example/key</html>', status));
        const failure = await flush(api.translateGoogleText('private original', 'en', 'zh')).catch(error => error);
        expect(failure).toMatchObject({statusCode: statuses[0]});
        expect(failure.message).toContain('CAPTCHA');
        expect(failure.message).not.toMatch(/private original|secret.example/);
    });
    it('混合参数错误与服务故障不让单个 400 掩盖可用性问题', async () => {
        for (const status of [400,503,400,400]) fetchMock.mockResolvedValueOnce(response('', status));
        const failure = await flush(api.translateGoogleText('Hello', 'en', 'zh')).catch(error => error);
        expect(failure.statusCode).toBeUndefined();
    });
    it('读取响应体失败与无效 JSON 均会换线，错误只包含安全文案', async () => {
        fetchMock.mockResolvedValueOnce({...response(''), text: vi.fn().mockRejectedValue(new Error('private stream'))} as unknown as Response)
            .mockResolvedValueOnce(response('private malformed JSON')).mockResolvedValueOnce(response('invalid RPC'))
            .mockResolvedValueOnce(response('invalid RPC'));
        const failure = await flush(api.translateGoogleText('Hello', 'en', 'zh')).catch(error => error);
        expect(failure.message).toContain('响应读取失败');
        expect(failure.message).not.toContain('private');
        expect(hosts()).toEqual([HTML, LIST, RPC, UK]);
    });
    it.each([true, false])('成功 headers 后慢正文遵循单次超时，再换线且不采用迟到正文（transport obeys abort=%s）', async obeysAbort => {
        fetchMock.mockImplementationOnce(async (_url, init) => new Response(new ReadableStream<Uint8Array>({start(stream) {
            if (obeysAbort) init!.signal!.addEventListener('abort', () => stream.error(init!.signal!.reason), {once: true});
            else setTimeout(() => {stream.enqueue(new TextEncoder().encode(JSON.stringify([['迟到正文']])));stream.close();}, 2100);
        }}))).mockResolvedValueOnce(response(['按时后备译文']));
        const pending = api.translateGoogleOwnerTexts(['Slow body'], 'en', 'zh', new AbortController().signal);
        await vi.advanceTimersByTimeAsync(1999);
        expect(hosts()).toEqual([HTML]);
        await vi.advanceTimersByTimeAsync(201);
        await expect(pending).resolves.toEqual(['按时后备译文']);
        expect(hosts()).toEqual([HTML, LIST]);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('正文读取拒绝发生在取消之后时保留调用方原因，并停止后续入口', async () => {
        const controller = new AbortController(), reason = new Error('left the document');
        const fetched = new Promise<void>(resolve => fetchMock.mockImplementationOnce(async (_url, init) => {
            const result = new Response(new ReadableStream({start(stream) {
                init!.signal!.addEventListener('abort', () => stream.error(init!.signal!.reason), {once: true});
            }}));
            resolve();return result;
        }));
        const pending = api.translateGoogleOwnerTexts(['Cancelled body'], 'en', 'zh', controller.signal);
        const rejected = expect(pending).rejects.toBe(reason);
        await fetched;controller.abort(reason);await rejected;
        expect(hosts()).toEqual([HTML]);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('每个接口最多两秒，四个候选共享八秒总预算', async () => {
        const signals: AbortSignal[] = [];
        fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
            signals.push(init!.signal!);
            init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {once:true});
        }));
        const request = api.translateGoogleText('Hello', 'en', 'zh');
        const assertion = expect(request).rejects.toThrow('请求超时');
        await vi.advanceTimersByTimeAsync(8_000);
        await assertion;
        expect(hosts()).toEqual([HTML, LIST, RPC, UK]);
        expect(signals.every(signal => signal.aborted)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('Google 所有入口共享限流与恢复', () => {
    it('交付许可后的微任务收到其他入口 429 时重新排队，暂停之后不会再发 HTTP', async () => {
        vi.setSystemTime(0);
        let resolveFirst!: (value: Response) => void;
        let resolveSecond!: (value: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(resolve => {resolveFirst = resolve;}))
            .mockImplementationOnce(() => new Promise(resolve => {resolveSecond = resolve;}))
            .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '恢复译文')));
        const first = api.translateGoogleOwnerTexts(['First'], 'en', 'zh', new AbortController().signal);
        const second = api.translateGoogleOwnerTexts(['Second'], 'fr', 'zh', new AbortController().signal);
        const third = api.translateGoogleOwnerTexts(['Third'], 'es', 'zh', new AbortController().signal);
        await vi.advanceTimersByTimeAsync(400); expect(fetchMock).toHaveBeenCalledTimes(2);
        resolveFirst(response([['第一段']])); await Promise.resolve();
        resolveSecond(response('', 429, {'Retry-After': '1'}));
        await vi.advanceTimersByTimeAsync(0);
        await expect(first).resolves.toEqual(['第一段']);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await expect(flush(Promise.all([second, third]))).resolves.toEqual([['恢复译文'], ['恢复译文']]);
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });
    it('Retry-After 日期在到期前暂停所有语言与入口；恢复只重试原入口', async () => {
        vi.setSystemTime(0);
        const starts: number[] = [];
        fetchMock.mockImplementation(async (url, init) => {
            starts.push(Date.now());
            return starts.length === 1 ? response('private', 429, {'Retry-After': new Date(2000).toUTCString()})
                : successfulResponse(url, requestData(url, init).texts.map(() => '恢复译文'));
        });
        const request = api.translateGoogleText('Hello', 'en', 'zh');
        await vi.advanceTimersByTimeAsync(1999); expect(starts).toEqual([120]);
        await vi.advanceTimersByTimeAsync(1); await expect(request).resolves.toBe('恢复译文');
        expect(starts).toEqual([120, 2000]); expect(hosts()).toEqual([HTML, HTML]);
    });
    it('无 Retry-After 的连续 429 按 1/2/4 秒退避，在原总预算内恢复', async () => {
        vi.setSystemTime(0);
        const starts: number[] = [];
        fetchMock.mockImplementation(async (url, init) => {
            starts.push(Date.now());
            return starts.length <= 3 ? response('<html>private</html>', 429)
                : successfulResponse(url, requestData(url, init).texts.map(() => '恢复译文'));
        });
        await expect(flush(api.translateGoogleText('Hello', 'en', 'zh'))).resolves.toBe('恢复译文');
        expect(starts).toEqual([120, 1120, 3120, 7120]); expect(hosts()).toEqual([HTML, HTML, HTML, HTML]);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('长 Retry-After 立即让所有等待者获得安全 429，免费池可换服务且没有备用域名请求', async () => {
        fetchMock.mockResolvedValue(response('<html>private original secret.example/key</html>', 429, {'Retry-After': '60'}));
        const failures = await flush(Promise.all([
            api.translateGoogleText('Private English', 'en', 'zh').catch(error => error),
            api.translateGoogleText('Private French', 'fr', 'zh').catch(error => error),
        ]));
        expect(failures).toEqual([expect.objectContaining({statusCode: 429, retryAfterMs: 60_000}), expect.objectContaining({statusCode: 429, retryAfterMs: 60_000})]);
        expect(failures.every(failure => !/Private|private original|secret.example/u.test(failure.message))).toBe(true);
        expect(hosts()).toEqual([HTML]); expect(vi.getTimerCount()).toBe(0);
    });
    it('迟到的旧 HTTP 成功不能清除新 429；恢复探测在途时其他语言继续等待', async () => {
        vi.setSystemTime(0);
        let resolveOld!: (value: Response) => void;
        let resolveProbe!: (value: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(resolve => {resolveOld = resolve;}))
            .mockResolvedValueOnce(response('', 429, {'Retry-After': '1'}))
            .mockImplementationOnce(() => new Promise(resolve => {resolveProbe = resolve;}))
            .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '最后译文')));
        const old = api.translateGoogleText('Old prose', 'en', 'zh');
        await vi.advanceTimersByTimeAsync(120);
        const limited = api.translateGoogleText('Limited prose', 'fr', 'zh');
        await vi.advanceTimersByTimeAsync(200); expect(fetchMock).toHaveBeenCalledTimes(2);
        resolveOld(response([['迟到旧译文']])); await expect(old).resolves.toBe('迟到旧译文');
        const queued = api.translateGoogleText('Queued prose', 'es', 'zh');
        await vi.advanceTimersByTimeAsync(999); expect(fetchMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(201); expect(fetchMock).toHaveBeenCalledTimes(3);
        resolveProbe(response(['恢复译文']));
        await expect(limited).resolves.toBe('恢复译文');
        await expect(flush(queued)).resolves.toBe('最后译文');
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });
    it('收集、HTTP 排队与短退避共用 caller 截止时间，预算装不下 429 等待时不发恢复请求', async () => {
        fetchMock.mockResolvedValue(response('', 429, {'Retry-After': '1'}));
        const failure = await flush(api.default(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh', requestTimeoutMs: 1000}, {from: 'auto', to: 'zh-Hans'}))).catch(error => error);
        expect(failure).toMatchObject({statusCode: 429, retryAfterMs: 1000});
        expect(fetchMock).toHaveBeenCalledOnce();
        fetchMock.mockClear();
        const immediateZero = api.translateGoogleTexts(['No budget'], 'en', 'zh', undefined, 0);
        expect(vi.getTimerCount()).toBe(0);
        await expect(immediateZero).rejects.toThrow('请求超时');
        const immediateNegative = api.translateGoogleTexts(['Negative budget'], 'en', 'zh', undefined, -10);
        expect(vi.getTimerCount()).toBe(0);
        await expect(immediateNegative).rejects.toThrow('请求超时');
        const abortedController = new AbortController();
        abortedController.abort();
        await expect(api.translateGoogleTexts(['Aborted zero'], 'en', 'zh', abortedController.signal, 0)).rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    });
    it('允许显式超时预算超过默认 8 秒（上限至免费池总超时），未传时仍默认 8 秒', async () => {
        fetchMock
            .mockResolvedValueOnce(response('', 429, {'Retry-After': '9'}))
            .mockResolvedValueOnce(response([['十二秒预算译文']]));
        await expect(flush(api.translateGoogleTexts(['Extended budget'], 'en', 'zh', undefined, 12_000))).resolves.toEqual(['十二秒预算译文']);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        fetchMock.mockReset();
        fetchMock.mockResolvedValue(response('', 429, {'Retry-After': '9'}));
        await expect(flush(api.translateGoogleTexts(['Default 8s budget'], 'en', 'zh'))).rejects.toMatchObject({statusCode: 429, retryAfterMs: 9_000});
        expect(fetchMock).toHaveBeenCalledOnce();
    });
    it('退避等待中取消立即回收队列，不产生恢复 fetch，也不遗留 timer/listener', async () => {
        fetchMock.mockResolvedValue(response('', 429, {'Retry-After': '1'}));
        const owner = new AbortController();
        const remove = vi.spyOn(owner.signal, 'removeEventListener');
        const request = api.translateGoogleText('Hello', 'en', 'zh', owner.signal);
        const assertion = expect(request).rejects.toMatchObject({name: 'AbortError'});
        await vi.advanceTimersByTimeAsync(500); owner.abort(); await assertion;
        expect(remove).toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(2000); expect(fetchMock).toHaveBeenCalledOnce();
    });
});

describe('Google 动态优先级', () => {
    it('接口仍成功但变慢时降级；更快的备用接口和恢复变快的入口会自动上升', async () => {
        let delayMs = 1400;
        fetchMock.mockImplementation((url, init) => new Promise((resolve, reject) => {
            const onAbort = () => { clearTimeout(timer); reject(init?.signal?.reason); };
            const timer = setTimeout(() => {
                init?.signal?.removeEventListener('abort', onAbort);
                resolve(successfulResponse(url, requestData(url, init).texts.map(() => '有效译文')));
            }, delayMs);
            init?.signal?.addEventListener('abort', onAbort, {once:true});
        }));
        for (const delay of [1400, 100, 1800, 100]) {
            delayMs = delay;
            const assertion = expect(api.translateGoogleText(`Readable paragraph ${delay} ${hosts().length}`, 'en', 'zh')).resolves.toBe('有效译文');
            await vi.advanceTimersByTimeAsync(delay + 120);
            await assertion;
        }
        expect(hosts()).toEqual([HTML, LIST, LIST, HTML]);
    });
    it('每十批用真实请求探索较少使用的备用接口，不额外发探测请求', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '译文')));
        for (let index = 0; index < 30; index++) {
            await expect(flush(api.translateGoogleText(`Readable paragraph ${index}`, 'en', 'zh'))).resolves.toBe('译文');
        }
        expect(fetchMock).toHaveBeenCalledTimes(30);
        expect([hosts()[9], hosts()[19], hosts()[29]]).toEqual([LIST, RPC, UK]);
        expect(hosts().filter(host => host === HTML)).toHaveLength(27);
    });
    it('健康主接口有在途负载时分流；完成后负载计数释放并重新参与排序', async () => {
        let resolveFirst!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(resolve => {resolveFirst = resolve;}))
            .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '译文')));
        const first = api.translateGoogleText('First paragraph', 'en', 'zh');
        await vi.advanceTimersByTimeAsync(120);
        await expect(flush(api.translateGoogleText('Second paragraph', 'en', 'zh'))).resolves.toBe('译文');
        expect(hosts()).toEqual([HTML, LIST]);
        resolveFirst(response([['第一段']])); await expect(first).resolves.toBe('第一段');
        await expect(flush(api.translateGoogleText('Third paragraph', 'en', 'zh'))).resolves.toBe('译文');
        expect(hosts()).toEqual([HTML, LIST, HTML]);
    });
    it('定期探索也跳过访问拒绝冷却的接口', async () => {
        fetchMock.mockImplementation(async (url, init) => new URL(String(url)).hostname === LIST
            ? response('', 403) : successfulResponse(url, requestData(url, init).texts.map(() => '译文')));
        for (let index = 0; index < 30; index++) await flush(api.translateGoogleText(`Readable paragraph ${index}`, 'en', 'zh'));
        expect(hosts().filter(host => host === LIST)).toHaveLength(1);
        expect(hosts()).toContain(RPC);
        expect(hosts()).toContain(UK);
    });
});

describe('Google 合批取消所有权', () => {
    it.each(['resolve', 'reject'] as const)('取消 owner 后等待真实 HTTP %s，再归还用户并发槽', async settlement => {
        let settle!: (response: Response) => void;
        let fail!: (error: unknown) => void;
        fetchMock.mockImplementationOnce(() => new Promise((resolve, reject) => {settle = resolve; fail = reject;}))
            .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '下一条译文')));
        const {start} = await scheduledGoogle();
        const owner = new AbortController();
        const first = start('First readable paragraph', owner.signal).catch(error => error);
        await vi.advanceTimersByTimeAsync(120);
        expect(fetchMock).toHaveBeenCalledOnce();
        owner.abort();
        await expect(first).resolves.toMatchObject({name: 'AbortError'});
        const next = start('Next readable paragraph');
        try {
            await vi.advanceTimersByTimeAsync(200);
            expect(fetchMock).toHaveBeenCalledOnce();
        } finally {
            if (settlement === 'resolve') settle(response([['迟到译文']]));
            else fail(new TypeError('Physical HTTP stopped after owner cancellation'));
            await vi.advanceTimersByTimeAsync(200);
            await expect(next).resolves.toBe('下一条译文');
        }
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('owner 总超时立即返回，真实请求结算前仍占用户并发槽', async () => {
        let fail!: (error: unknown) => void;
        fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => {fail = reject;}))
            .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '后续译文')));
        const {start} = await scheduledGoogle();
        const first = start('Slow readable paragraph', undefined, 500).catch(error => error);
        await vi.advanceTimersByTimeAsync(500);
        await expect(first).resolves.toMatchObject({message: expect.stringContaining('请求超时')});
        expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true);
        const next = start('Another readable paragraph');
        try {
            await vi.advanceTimersByTimeAsync(200);
            expect(fetchMock).toHaveBeenCalledOnce();
        } finally {
            fail(new TypeError('Physical HTTP settled after timeout'));
            await vi.advanceTimersByTimeAsync(200);
            await expect(next).resolves.toBe('后续译文');
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('取消一个共享批次 owner 后，它的用户并发槽仍等整批真实响应结束', async () => {
        let settle!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(resolve => {settle = resolve;}))
            .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '第三条译文')));
        const {start} = await scheduledGoogle(2);
        const owner = new AbortController();
        const first = start('First owner prose', owner.signal).catch(error => error);
        const second = start('Second owner prose');
        await vi.advanceTimersByTimeAsync(120);
        expect(requestData(...fetchMock.mock.calls[0]!).texts).toHaveLength(2);
        owner.abort(); await expect(first).resolves.toMatchObject({name: 'AbortError'});
        expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(false);
        const third = start('Third owner prose');
        try {
            await vi.advanceTimersByTimeAsync(200);
            expect(fetchMock).toHaveBeenCalledOnce();
        } finally {
            settle(response([['第一条译文', '第二条译文']]));
            await expect(second).resolves.toBe('第二条译文');
            await vi.advanceTimersByTimeAsync(200);
            await expect(third).resolves.toBe('第三条译文');
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('取消读取正文中的 owner 后保持并发槽，直到真实响应正文结束', async () => {
        let finishBody!: (body: string) => void;
        const firstResponse = response([['译文']]);
        firstResponse.text = vi.fn(() => new Promise<string>(resolve => {finishBody = resolve;}));
        fetchMock.mockResolvedValueOnce(firstResponse)
            .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '下一条译文')));
        const {start} = await scheduledGoogle();
        const owner = new AbortController();
        const first = start('Paragraph with a slow response body', owner.signal).catch(error => error);
        await vi.advanceTimersByTimeAsync(120);
        expect(firstResponse.text).toHaveBeenCalledOnce();
        owner.abort(); await expect(first).resolves.toMatchObject({name: 'AbortError'});
        const next = start('Paragraph after a slow response body');
        try {
            await vi.advanceTimersByTimeAsync(200);
            expect(fetchMock).toHaveBeenCalledOnce();
        } finally {
            finishBody(JSON.stringify([['迟到正文']]));
            await vi.advanceTimersByTimeAsync(200);
            await expect(next).resolves.toBe('下一条译文');
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([200, 500])('取消后迟到 HTTP %s headers 的正文也结束后才归还用户并发槽', async status => {
        let finishFetch!: (value: Response) => void;
        let finishBody!: (body: string) => void;
        const lateResponse = response('', status);
        lateResponse.text = vi.fn(() => new Promise<string>(resolve => {finishBody = resolve;}));
        fetchMock.mockImplementationOnce(() => new Promise(resolve => {finishFetch = resolve;}))
            .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '后续译文')));
        const {start} = await scheduledGoogle();
        const owner = new AbortController();
        const first = start('Cancelled before response headers', owner.signal).catch(error => error);
        await vi.advanceTimersByTimeAsync(120);
        owner.abort(); await expect(first).resolves.toMatchObject({name: 'AbortError'});
        const next = start('Paragraph after a late response');
        finishFetch(lateResponse);
        try {
            await vi.advanceTimersByTimeAsync(200);
            expect(lateResponse.text).toHaveBeenCalledOnce();
            expect(fetchMock).toHaveBeenCalledOnce();
        } finally {
            finishBody(status === 200 ? JSON.stringify([['迟到译文']]) : 'Late provider failure');
            await vi.advanceTimersByTimeAsync(200);
            await expect(next).resolves.toBe('后续译文');
        }
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('收集窗内取消的 owner 未持有任何物理批次，不阻塞下一个用户请求', async () => {
        fetchMock.mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '唯一译文')));
        const {start} = await scheduledGoogle();
        const owner = new AbortController();
        const cancelled = start('Cancelled in collection window', owner.signal).catch(error => error);
        owner.abort(); await expect(cancelled).resolves.toMatchObject({name: 'AbortError'});
        const next = start('Remaining owner paragraph');
        await vi.advanceTimersByTimeAsync(120);
        await expect(next).resolves.toBe('唯一译文');
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('许可交付到 fetch 前取消或越过绝对截止时间时归还许可并发送零请求', async () => {
        vi.setSystemTime(0);
        const owner = new AbortController();
        const cancelled = api.translateGoogleOwnerTexts(['Cancelled'], 'en', 'zh', owner.signal);
        owner.abort(); await expect(cancelled).rejects.toMatchObject({name: 'AbortError'});
        const expired = api.translateGoogleOwnerTexts(['Expired'], 'en', 'zh', new AbortController().signal);
        vi.setSystemTime(8001);
        await expect(expired).rejects.toMatchObject({googleQueueError: true});
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockResolvedValue(response([['正常译文']]));
        await expect(api.translateGoogleOwnerTexts(['Next'], 'en', 'zh', new AbortController().signal)).resolves.toEqual(['正常译文']);
        expect(hosts()).toEqual([HTML]); expect(vi.getTimerCount()).toBe(0);
    });
    it('排队前/排队中取消不会发送请求', async () => {
        const first = new AbortController(); first.abort();
        await expect(api.translateGoogleText('Hello', 'en', 'zh', first.signal)).rejects.toMatchObject({name:'AbortError'});
        const second = new AbortController();
        const request = api.translateGoogleText('Hello', 'en', 'zh', second.signal);
        const assertion = expect(request).rejects.toMatchObject({name:'AbortError'});
        second.abort(); await assertion;
        await vi.advanceTimersByTimeAsync(120);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('一个调用者取消不影响共用请求的另一个调用者，监听器完成后清理', async () => {
        let resolve!: (response: Response) => void;
        fetchMock.mockImplementationOnce(() => new Promise(done => {resolve = done;}));
        const owner = new AbortController();
        const remove = vi.spyOn(owner.signal, 'removeEventListener');
        const one = api.translateGoogleText('First', 'en', 'zh', owner.signal);
        const assertion = expect(one).rejects.toMatchObject({name:'AbortError'});
        const two = api.translateGoogleText('Second', 'en', 'zh');
        await vi.advanceTimersByTimeAsync(120);
        const transportSignal = fetchMock.mock.calls[0]![1]!.signal!;
        owner.abort(); await assertion;
        expect(transportSignal.aborted).toBe(false);
        resolve(response([['第一段', '第二段']]));
        await expect(two).resolves.toBe('第二段');
        expect(remove).toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
    it('全部调用者取消会终止网络；不会换线或把取消计为端点故障', async () => {
        fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {once:true});
        }));
        const owner = new AbortController();
        const request = api.translateGoogleTexts(['First', 'Second'], 'en', 'zh', owner.signal);
        const assertion = expect(request).rejects.toThrow('broker 预算耗尽');
        await vi.advanceTimersByTimeAsync(120); owner.abort(new Error('broker 预算耗尽')); await assertion;
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true);
        fetchMock.mockResolvedValue(response([['正常']]));
        await expect(flush(api.translateGoogleText('Next', 'en', 'zh'))).resolves.toBe('正常');
        expect(hosts()).toEqual([HTML, HTML]);
    });
});


// 只在受控 HTTP 端口检验 owner 隔离；不访问真实服务，不把候选断言当作原生验证。
describe('Google owner-local native array transport', () => {
    it('overlapping equal groups send distinct paced HTTP requests and cancellation remains with its owner', async () => {
        const pending: Array<{url: RequestInfo | URL; texts: string[]; signal: AbortSignal; resolve: (value: Response) => void}> = [];
        fetchMock.mockImplementation((url, init) => new Promise<Response>((resolve, reject) => {
            const signal = init!.signal!;
            pending.push({url, texts: requestData(url, init).texts, signal, resolve});
            signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        }));
        const sources = Array.from({length: 8}, (_, index) => `Equal owner prose ${index}`);
        const firstOwner = new AbortController();
        const secondOwner = new AbortController();
        const first = api.translateGoogleOwnerTexts(sources, 'en', 'zh-Hans', firstOwner.signal);
        const firstAssertion = expect(first).rejects.toMatchObject({name: 'AbortError'});
        const second = api.translateGoogleOwnerTexts(sources, 'en', 'zh-Hans', secondOwner.signal);
        expect(first).not.toBe(second);
        // native 数组跳过合批窗口，仍受所有 Google HTTP 共用的启动间隔约束。
        await vi.advanceTimersByTimeAsync(200);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(pending.map(item => item.texts.length)).toEqual([8, 8]);
        expect(pending[0]!.signal).not.toBe(pending[1]!.signal);
        sources[0] = 'Caller mutation';
        expect(pending.every(item => !item.texts.some(text => text.includes('Caller mutation')))).toBe(true);
        firstOwner.abort();
        await firstAssertion;
        expect(pending[0]!.signal.aborted).toBe(true);
        expect(pending[1]!.signal.aborted).toBe(false);
        expect(secondOwner.signal.aborted).toBe(false);
        const translated = Array.from({length: 8}, (_, index) => `第二 owner 第${index}槽译文`);
        pending[1]!.resolve(successfulResponse(pending[1]!.url, translated));
        await expect(second).resolves.toEqual(translated);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('native arrays preserve duplicate ordinal slots, HTML text, entities, newlines and language aliases', async () => {
        const origins = ['Same prose', 'Same prose', '<b>& "quoted"</b>\n  Next\n\n&lt;'];
        fetchMock.mockResolvedValue(response([['<pre>第一槽</pre>', '<pre>第二槽</pre>', '<pre>&lt;b&gt;&amp; &quot;译文&quot;&lt;/b&gt;\n  下一行\n\n&amp;lt;</pre>']]));
        await expect(api.translateGoogleOwnerTexts(origins, 'nb', 'zh-Hant', new AbortController().signal))
            .resolves.toEqual(['第一槽', '第二槽', '<b>& "译文"</b>\n  下一行\n\n&lt;']);
        expect(hosts()).toEqual([HTML]);
        expect(requestData(...fetchMock.mock.calls[0]!)).toEqual({
            texts: ['<pre>Same prose</pre>', '<pre>Same prose</pre>', '<pre>&lt;b&gt;&amp; &quot;quoted&quot;&lt;/b&gt;\n  Next\n\n&amp;lt;</pre>'],
            from: 'no', to: 'zh-TW',
        });
        expect(vi.getTimerCount()).toBe(0);
    });

    it('an already-cancelled owner sends no HTTP and does not cool an endpoint for the next owner', async () => {
        const cancelled = new AbortController(); cancelled.abort();
        await expect(api.translateGoogleOwnerTexts(['First prose'], 'en', 'zh-Hans', cancelled.signal))
            .rejects.toMatchObject({name: 'AbortError'});
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockResolvedValue(response([['可用译文']]));
        await expect(api.translateGoogleOwnerTexts(['Next prose'], 'en', 'zh-Hans', new AbortController().signal))
            .resolves.toEqual(['可用译文']);
        expect(hosts()).toEqual([HTML]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('a malformed native response retains existing whole-array endpoint fallback', async () => {
        fetchMock.mockResolvedValueOnce(response([['缺一槽']])).mockResolvedValueOnce(response(['第一槽', '第二槽']));
        await expect(flush(api.translateGoogleOwnerTexts(['First prose', 'Second prose'], 'en', 'zh-Hans', new AbortController().signal)))
            .resolves.toEqual(['第一槽', '第二槽']);
        expect(hosts()).toEqual([HTML, LIST]);
        expect(fetchMock.mock.calls.map(call => requestData(...call).texts.length)).toEqual([2, 2]);
        expect(new URLSearchParams(String(fetchMock.mock.calls[1]![1]!.body)).getAll('q')).toEqual(['First prose', 'Second prose']);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('honors an explicit requestTimeoutMs budget on owner-local batches', async () => {
        fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {once: true});
        }));
        const pending = api.translateGoogleOwnerTexts(['First prose'], 'en', 'zh-Hans', new AbortController().signal, undefined, 600).catch(error => error);
        await vi.advanceTimersByTimeAsync(600);
        const error = await pending;
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain('请求超时（0.6 秒）');
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });
});

it('Google 错误正文以流式方式检查完整内容，不把大错误体整段转为字符串', async () => {
    const encoder = new TextEncoder();
    const prefix = encoder.encode('x'.repeat(65536));
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({pull(controller) {
        reads++;
        if (reads <= 64) controller.enqueue(prefix);
        else if (reads === 65) controller.enqueue(encoder.encode('"xs'));
        else if (reads === 66) controller.enqueue(encoder.encode('rf"'));
        else controller.close();
    }});
    const rejected = new Response(stream, {status: 400});
    const text = vi.spyOn(rejected, 'text');
    fetchMock.mockResolvedValueOnce(rejected).mockResolvedValueOnce(response(['后备译文']));
    await expect(flush(api.translateGoogleText('Source', 'en', 'zh'))).resolves.toBe('后备译文');
    expect(reads).toBe(67); expect(text).not.toHaveBeenCalled();
    expect(hosts()).toEqual([HTML, LIST]);
});

it.each(['close', 'error'] as const)('Google 错误流 owner 已取消时仍持槽直到真实 %s', async outcome => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const rejected = new Response(new ReadableStream<Uint8Array>({start(controller) {body = controller;}}), {status: 500});
    fetchMock.mockResolvedValueOnce(rejected)
        .mockImplementation(async (url, init) => successfulResponse(url, requestData(url, init).texts.map(() => '下一条译文')));
    const {start} = await scheduledGoogle(); const owner = new AbortController();
    const first = start('Slow error body', owner.signal).catch(error => error);
    await vi.advanceTimersByTimeAsync(120); expect(rejected.body?.locked).toBe(true);
    owner.abort(); await expect(first).resolves.toMatchObject({name: 'AbortError'});
    const next = start('Next request');
    try {await vi.advanceTimersByTimeAsync(200); expect(fetchMock).toHaveBeenCalledOnce();}
    finally {
        if (outcome === 'close') {body.enqueue(new TextEncoder().encode('late error')); body.close();}
        else body.error(new Error('late stream error'));
        await vi.advanceTimersByTimeAsync(200); await expect(next).resolves.toBe('下一条译文');
    }
    expect(fetchMock).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
});

it('同图批译放宽 Google 总超时与备用入口单次超时（45s / 4s），避免密集多文本图在 2s/20s 被提前截断', async () => {
    const {markImageTextBatch} = await import('@/src/services/translation/requestSnapshot');
    fetchMock
        .mockResolvedValueOnce(response('upstream unavailable', 503))
        .mockImplementationOnce((url, init) => new Promise((resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {once: true});
            setTimeout(() => resolve(successfulResponse(url, ['译一', '译二'])), 3_000);
        }));
    const pending = api.default(withProviderSnapshot(markImageTextBatch({
        origin: ['First item', 'Second item'],
        sourceLanguage: 'en',
        targetLanguage: 'zh-Hans',
        requestTimeoutMs: 45_000,
    }), {service: 'google'}));
    await expect(flush(pending)).resolves.toEqual(['译一', '译二']);
    expect(hosts()).toEqual([HTML, LIST]);
    expect(vi.getTimerCount()).toBe(0);
});

it('显式短 Retry-After 的连续 429 最多重试 2 次后快速失败，避免循环敲打 Google', async () => {
    fetchMock.mockImplementation(async () => response('rate limited', 429, {'Retry-After': '1'}));
    await expect(flush(api.translateGoogleText('Hello', 'en', 'zh'))).rejects.toMatchObject({statusCode: 429});
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
});

it('显式多条批次跳过 120ms 空等，interactive 单条直通并在同批合并时提升优先级', async () => {
    const starts: number[] = [];
    fetchMock.mockImplementation(async (url, init) => {
        starts.push(Date.now());
        return successfulResponse(url, requestData(url, init).texts.map(text => `译:${text.replace(/^<pre>|<\/pre>$/gu, '')}`));
    });
    const base = Date.now();
    // 先排队一条普通 single（120ms 定时器），再同 tick 提交显式多条批次缩短到 0ms，再补一条 single 验证不会拉长已缩短定时器。
    const pSingle = api.translateGoogleText('First cue', 'en', 'zh');
    const pBatch = api.translateGoogleTexts(['Second cue', 'Third cue'], 'en', 'zh', undefined, 5_000, true, undefined, false, 'interactive');
    const pTrailing = api.translateGoogleText('Fourth cue', 'en', 'zh');
    await vi.advanceTimersByTimeAsync(0);
    await expect(Promise.all([pSingle, pBatch, pTrailing])).resolves.toEqual(['译:First cue', ['译:Second cue', '译:Third cue'], '译:Fourth cue']);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(starts).toEqual([base]);

    // interactive 单条跳过 120ms 收集窗；距上一批满 200ms 网关间隔后立即发送。
    fetchMock.mockClear();
    starts.length = 0;
    await vi.advanceTimersByTimeAsync(200);
    const interactiveAt = Date.now();
    const pInteractive = api.translateGoogleText('Urgent cue', 'en', 'zh', undefined, true, 5_000, undefined, 'interactive');
    await vi.advanceTimersByTimeAsync(0);
    await expect(pInteractive).resolves.toBe('译:Urgent cue');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(starts).toEqual([interactiveAt]);
    expect(vi.getTimerCount()).toBe(0);

    // 全空白多条批次不进入 pendingTexts，不应调度无意义的 0ms flush 定时器。
    fetchMock.mockClear();
    await expect(api.translateGoogleTexts(['   ', ''], 'en', 'zh')).resolves.toEqual(['   ', '']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
});
