/**
 * @file tests/fullPageBatchBackpressure.test.ts
 * 验证全文翻译 AI 合批队列的限流背压合并（冷却提示驱动的延后冲刷、上限、满批旁路、服务隔离、取消）与输出超长快速二分拆批/逐槽回退。
 */
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

type Fn = (...args: any[]) => any;

const rateLimit = (retryAfterMs: number) => Object.assign(new Error('rate limited'), {
    kind: 'rate-limit', statusCode: 429, retryAfterMs,
});
const outputLimit = () => Object.assign(new Error('批量翻译返回格式异常'), {
    kind: 'response', code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', outputLengthExceeded: true, finishReason: 'length',
});

async function loadQueue(mocks: {translateText: Fn; translateTextBatch: Fn; translateTextBatchStreaming?: Fn}) {
    vi.resetModules();
    const {document} = parseHTML('<!doctype html><html><head><title>Backpressure</title></head><body></body></html>');
    vi.stubGlobal('document', document);
    vi.doMock('@/src/services/translation/client', () => ({
        translateText: mocks.translateText,
        translateTextBatch: mocks.translateTextBatch,
        translateTextBatchStreaming: mocks.translateTextBatchStreaming ?? vi.fn(),
    }));
    return import('@/src/features/full-page-translation/content/batchQueue');
}

function snapshot(overrides: Record<string, unknown> = {}) {
    return {
        service: 'openai',
        model: 'gpt-test',
        thinking: 'off',
        sourceLanguage: 'en',
        targetLanguage: 'zh-Hans',
        excludedLanguages: [],
        useCache: true,
        enableAIContext: false,
        enableNativeBatch: false,
        aiMultiSegmentEnabled: true,
        aiMultiSegmentMaxSegments: 8,
        aiMultiSegmentMaxCharacters: 4_000,
        glossaryRevision: 'rev-1',
        glossaryIds: [],
        compositeConnectionFingerprint: '',
        ...overrides,
    } as never;
}

function echoText() {
    return vi.fn(async (text: string) => `T:${text}`);
}

afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('@/src/services/translation/client');
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('全文 AI 合批队列：限流背压合并', () => {
    it('限流冷却期间未满批次延后冲刷并吸收新段落，冷却结束后合成一次请求', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const translateText = echoText();
        translateText.mockRejectedValueOnce(rateLimit(600));
        const translateTextBatch = vi.fn(async (origins: string[]) => origins.map(text => `T:${text}`));
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const session = {} as never;
        const snap = snapshot();

        // 首个段落触发限流：t=32 发出并失败，冷却到 t=632。
        const first = enqueueTranslationBatchTask(['P0'], snap, undefined, undefined, session).catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        expect(await first).toMatchObject({kind: 'rate-limit'});

        // 冷却期间：到期的常规收集窗口不再冲刷小批次，后到段落并入同一待发批次。
        const p1 = enqueueTranslationBatchTask(['P1'], snap, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(32);
        expect(translateTextBatch).not.toHaveBeenCalled();
        const p2 = enqueueTranslationBatchTask(['P2'], snap, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(40);
        const p3 = enqueueTranslationBatchTask(['P3'], snap, undefined, undefined, session);
        expect(translateTextBatch).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(600);
        await expect(Promise.all([p1, p2, p3])).resolves.toEqual([['T:P1'], ['T:P2'], ['T:P3']]);
        expect(translateTextBatch).toHaveBeenCalledTimes(1);
        expect(translateTextBatch.mock.calls[0]![0]).toEqual(['P1', 'P2', 'P3']);
    });

    it('冷却提示异常偏大时保持不超过总保持上限，到期后强制冲刷', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const translateText = echoText();
        translateText.mockRejectedValueOnce(rateLimit(60_000));
        const translateTextBatch = vi.fn(async (origins: string[]) => origins.map(text => `T:${text}`));
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const session = {} as never;
        const snap = snapshot();

        const first = enqueueTranslationBatchTask(['P0'], snap, undefined, undefined, session).catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        await first;

        const a = enqueueTranslationBatchTask(['A'], snap, undefined, undefined, session);
        const b = enqueueTranslationBatchTask(['B'], snap, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(7_960);
        expect(translateTextBatch).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        await expect(Promise.all([a, b])).resolves.toEqual([['T:A'], ['T:B']]);
        expect(translateTextBatch.mock.calls[0]![0]).toEqual(['A', 'B']);
    });

    it('已达段数或字符上限的批次组成已定，不受背压影响立即冲刷', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const translateText = echoText();
        translateText.mockRejectedValueOnce(rateLimit(5_000));
        const translateTextBatch = vi.fn(async (origins: string[]) => origins.map(text => `T:${text}`));
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const session = {} as never;
        const snap = snapshot({aiMultiSegmentMaxSegments: 2});

        const first = enqueueTranslationBatchTask(['P0'], snap, undefined, undefined, session).catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        await first;

        // 段数达到 2：t=64 立即发出，不等待 5 秒冷却。
        const a = enqueueTranslationBatchTask(['A'], snap, undefined, undefined, session);
        const b = enqueueTranslationBatchTask(['B'], snap, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(32);
        await expect(Promise.all([a, b])).resolves.toEqual([['T:A'], ['T:B']]);
        expect(translateTextBatch.mock.calls[0]![0]).toEqual(['A', 'B']);

        // 字符数达到下限 500：单个长段同样直接冲刷。
        const long = 'x'.repeat(600);
        const callsBefore = translateText.mock.calls.length;
        const c = enqueueTranslationBatchTask([long], snapshot({aiMultiSegmentMaxCharacters: 500}), undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(32);
        await expect(c).resolves.toEqual([`T:${long}`]);
        expect(translateText.mock.calls.length).toBe(callsBefore + 1);
    });

    it('背压只影响受限流的服务；其他服务正常发送，且被保持的批次取消后清理计时器', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const translateText = echoText();
        translateText.mockRejectedValueOnce(rateLimit(1_000));
        const translateTextBatch = vi.fn(async (origins: string[]) => origins.map(text => `T:${text}`));
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const session = {} as never;
        const openai = snapshot();
        const claude = snapshot({service: 'claude', model: 'claude-test'});

        const first = enqueueTranslationBatchTask(['P0'], openai, undefined, undefined, session).catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        await first;

        const held = enqueueTranslationBatchTask(['Held'], openai, undefined, undefined, session);
        const other = enqueueTranslationBatchTask(['Other'], claude, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(32);
        await expect(other).resolves.toEqual(['T:Other']);
        expect(translateText).toHaveBeenLastCalledWith('Other', expect.any(String), expect.anything());
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(held).resolves.toEqual(['T:Held']);

        // 再次限流后保持中的任务全部取消：计时器随之清理。
        translateText.mockRejectedValueOnce(rateLimit(5_000));
        const retry = enqueueTranslationBatchTask(['P1'], openai, undefined, undefined, session).catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        await retry;
        const idleTimers = vi.getTimerCount();
        const controller = new AbortController();
        const cancelled = enqueueTranslationBatchTask(['Cancelled'], openai, controller.signal, undefined, session)
            .catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        expect(vi.getTimerCount()).toBe(idleTimers + 1);
        controller.abort();
        expect(await cancelled).toMatchObject({name: 'AbortError'});
        expect(vi.getTimerCount()).toBe(idleTimers);
    });

    it('冲刷时已取消的任务直接丢弃，仅保持仍有效的任务', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const translateText = echoText();
        translateText.mockRejectedValueOnce(rateLimit(500));
        const translateTextBatch = vi.fn(async (origins: string[]) => origins.map(text => `T:${text}`));
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const session = {} as never;
        const snap = snapshot();

        const first = enqueueTranslationBatchTask(['P0'], snap, undefined, undefined, session).catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        await first;

        const controller = new AbortController();
        const dropped = enqueueTranslationBatchTask(['Dropped'], snap, controller.signal, undefined, session).catch(error => error);
        const kept = enqueueTranslationBatchTask(['Kept'], snap, undefined, undefined, session);
        controller.abort();
        expect(await dropped).toMatchObject({name: 'AbortError'});
        await vi.advanceTimersByTimeAsync(600);
        await expect(kept).resolves.toEqual(['T:Kept']);
        expect(translateText).toHaveBeenLastCalledWith('Kept', expect.any(String), expect.anything());
        expect(translateTextBatch).not.toHaveBeenCalled();
    });

    it('背压保持后的批次使用稳态上限，不再按渐进式 [2,2,2,2] 拆成碎片', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const translateText = echoText();
        translateText.mockRejectedValueOnce(rateLimit(600));
        const translateTextBatch = vi.fn(async (origins: string[]) => origins.map(text => `T:${text}`));
        const batches: string[][] = [];
        const translateTextBatchStreaming = vi.fn(async (
            origins: string[], _context: string, _options: unknown, onSegment?: (index: number, text: string) => void,
        ) => {
            batches.push([...origins]);
            origins.forEach((text, index) => onSegment?.(index, `S:${text}`));
            return origins.map(text => `S:${text}`);
        });
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch, translateTextBatchStreaming});
        const session = {} as never;
        const snap = snapshot({aiProgressiveStreaming: true});

        const first = enqueueTranslationBatchTask(['P0'], snap, undefined, undefined, session).catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        await first;

        const tasks = ['A', 'B', 'C', 'D', 'E'].map(text => enqueueTranslationBatchTask([text], snap, undefined, undefined, session));
        await vi.advanceTimersByTimeAsync(700);
        await expect(Promise.all(tasks)).resolves.toEqual([['S:A'], ['S:B'], ['S:C'], ['S:D'], ['S:E']]);
        expect(batches).toEqual([['A', 'B', 'C', 'D', 'E']]);
    });
});

describe('全文 AI 合批队列：输出超长快速拆批', () => {
    it('多任务批次输出被截断时立即二分拆批、不整批重试、不触发协议熔断', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const translateText = echoText();
        const calls: string[][] = [];
        const translateTextBatch = vi.fn(async (origins: string[]) => {
            calls.push([...origins]);
            if (origins.length > 2) throw outputLimit();
            return origins.map(text => `T:${text}`);
        });
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const session = {} as never;
        const snap = snapshot();

        const tasks = ['aaaa', 'bbbb', 'cccc', 'dddd'].map(text => enqueueTranslationBatchTask([text], snap, undefined, undefined, session));
        await vi.advanceTimersByTimeAsync(32);
        await expect(Promise.all(tasks)).resolves.toEqual([['T:aaaa'], ['T:bbbb'], ['T:cccc'], ['T:dddd']]);
        expect(calls).toEqual([['aaaa', 'bbbb', 'cccc', 'dddd'], ['aaaa', 'bbbb'], ['cccc', 'dddd']]);
        expect(translateText).not.toHaveBeenCalled();

        // 协议未被熔断：后续批次仍先尝试合批，再继续拆到单段（单段走单条请求）。
        const next = ['eeee', 'ffff', 'gggg'].map(text => enqueueTranslationBatchTask([text], snap, undefined, undefined, session));
        await vi.advanceTimersByTimeAsync(32);
        await expect(Promise.all(next)).resolves.toEqual([['T:eeee'], ['T:ffff'], ['T:gggg']]);
        expect(calls.slice(3)).toEqual([['eeee', 'ffff', 'gggg'], ['ffff', 'gggg']]);
        expect(translateText).toHaveBeenCalledWith('eeee', expect.any(String), expect.anything());
    });

    it('单候选输出被截断时改为逐槽请求且不熔断；逐槽失败仍向调用方拒绝', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const packetCalls: string[] = [];
        const translateText = vi.fn(async (text: string) => {
            if (text.includes('___FLUENTREAD_')) {
                packetCalls.push(text);
                throw outputLimit();
            }
            if (text === 'bad') throw new Error('slot failed');
            return `T:${text}`;
        });
        const translateTextBatch = vi.fn(async (origins: string[]) => origins.map(text => `T:${text}`));
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const session = {} as never;
        const snap = snapshot();

        const ok = enqueueTranslationBatchTask(['a', 'b'], snap, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(32);
        await expect(ok).resolves.toEqual(['T:a', 'T:b']);
        const again = enqueueTranslationBatchTask(['c', 'd'], snap, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(32);
        await expect(again).resolves.toEqual(['T:c', 'T:d']);
        expect(packetCalls).toHaveLength(2);

        const failing = enqueueTranslationBatchTask(['bad', 'ok'], snap, undefined, undefined, session).catch(error => error);
        await vi.advanceTimersByTimeAsync(32);
        expect(await failing).toMatchObject({message: 'slot failed'});
    });

    it('输出截断拆批前若部分任务已中止导致空半批，应安静忽略空半批并继续翻译剩余任务', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const translateText = echoText();
        const abortA = new AbortController();
        const translateTextBatch = vi.fn(async () => {
            abortA.abort();
            throw outputLimit();
        });
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const session = {} as never;
        const snap = snapshot();

        const taskA = enqueueTranslationBatchTask(['alpha'], snap, abortA.signal, undefined, session).catch(error => error);
        const taskB = enqueueTranslationBatchTask(['beta'], snap, undefined, undefined, session);
        await vi.advanceTimersByTimeAsync(32);
        expect(await taskA).toMatchObject({name: 'AbortError'});
        await expect(taskB).resolves.toEqual(['T:beta']);
    });
});
