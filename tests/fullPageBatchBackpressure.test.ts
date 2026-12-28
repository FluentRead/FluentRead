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

function normalizeLinkedomTreePositions(doc: Document): void {
    let positions = new WeakMap<Node, number>();
    const refresh = () => {
        positions = new WeakMap();
        let index = 0;
        const visit = (node: Node) => {
            positions.set(node, index++);
            for (const child of Array.from(node.childNodes)) visit(child);
        };
        visit(doc);
    };
    refresh();
    for (const element of Array.from(doc.querySelectorAll('*'))) {
        element.compareDocumentPosition = (other: Node) => {
            if (element === other) return 0;
            if (!element.isConnected || !other.isConnected || other.ownerDocument !== doc) return 1;
            if (element.contains(other)) return 20;
            if (other.contains(element)) return 10;
            if (!positions.has(element) || !positions.has(other)) refresh();
            return positions.get(element)! < positions.get(other)! ? 4 : 2;
        };
    }
}

describe('全文 AI 合批队列：Issue #1824 blockquote 正文连续性与 Gemini 代理批译', () => {
    it('跨单段/多段/嵌套 blockquote 及空分隔节点连续合批，保留未提交缺口与独立容器边界', async () => {
        vi.useFakeTimers();
        const translateText = echoText();
        const batches: string[][] = [];
        const translateTextBatch = vi.fn(async (origins: string[]) => {
            batches.push([...origins]);
            return origins.map(text => `T:${text}`);
        });
        const {enqueueTranslationBatchTask} = await loadQueue({translateText, translateTextBatch});
        const {document} = parseHTML(
            '<!doctype html><html><head><title>Issue 1824</title></head><body><main><div class="entry-content">'
            + '<p id="p1">P1</p>'
            + '<figure><img alt=""></figure>'
            + '<blockquote><figure></figure><p id="q1">Q1</p><blockquote><p id="nq1">NQ1</p></blockquote><p id="q2">Q2</p></blockquote>'
            + '<p id="p2">P2</p>'
            + '<blockquote><p id="gap-q">Unqueued</p><p id="q3">Q3</p></blockquote>'
            + '<p id="p3">P3</p>'
            + '<blockquote><p id="q4">Q4</p><cite id="cite-gap">Citation</cite></blockquote>'
            + '<p id="p4">P4</p>'
            + '<p id="tail-a">TA</p>'
            + '<section><p id="sec-p">SEC</p></section>'
            + '</div></main></body></html>',
        );
        normalizeLinkedomTreePositions(document);
        vi.stubGlobal('document', document);

        const snap = snapshot({
            service: 'gemini',
            model: 'gemini-3.5-flash-lite',
            enableAIMultiSegment: true,
            aiMultiSegmentMaxSegments: 32,
            aiMultiSegmentMaxCharacters: 12_000,
        });
        const session = {} as never;

        // 连续流（乱序到达）跨 blockquote 和空 figure 合并为 1 批；未提交缺口与 section 仍然断开。
        const ids = ['p2', 'q1', 'p1', 'nq1', 'q2', 'q3', 'p3', 'q4', 'p4', 'tail-a', 'sec-p'];
        const tasks = ids.map(id => {
            const el = document.querySelector(`#${id}`)!;
            return enqueueTranslationBatchTask([el.textContent!], snap, undefined, undefined, session, el);
        });
        await vi.advanceTimersByTimeAsync(40);
        await Promise.all(tasks);
        expect(batches).toEqual([
            ['P1', 'Q1', 'NQ1', 'Q2', 'P2'],
            ['Q3', 'P3', 'Q4'],
            ['P4', 'TA'],
        ]);
        expect(translateText.mock.calls.map(([text]) => text)).toEqual(['SEC']);

        // p2 之后跳过过多空分隔到达 blockquote 时断开。
        batches.length = 0;
        translateText.mockClear();
        const sepDoc = parseHTML(
            '<!doctype html><html><head><title>Separators</title></head><body><main>'
            + '<p id="a">A</p>' + '<br>'.repeat(9) + '<blockquote><p id="b">B</p></blockquote>'
            + '<p id="c">C</p>'
            + '</main></body></html>',
        ).document;
        normalizeLinkedomTreePositions(sepDoc);
        vi.stubGlobal('document', sepDoc);
        const sepSession = {} as never;
        const a = sepDoc.querySelector('#a')!;
        const b = sepDoc.querySelector('#b')!;
        const c = sepDoc.querySelector('#c')!;
        // 反向比较（b 之后先于 a？不，手动构造无 next 的分离顺序测试父容器终止边界）。
        const sepTasks = [
            enqueueTranslationBatchTask(['A'], snap, undefined, undefined, sepSession, a),
            enqueueTranslationBatchTask(['B'], snap, undefined, undefined, sepSession, b),
            enqueueTranslationBatchTask(['C'], snap, undefined, undefined, sepSession, c),
        ];
        await vi.advanceTimersByTimeAsync(40);
        await Promise.all(sepTasks);
        expect(batches).toEqual([['B', 'C']]);

        // 游离元素与超过 8 层嵌套的 blockquote 安全返回不合批。
        batches.length = 0;
        translateText.mockClear();
        const deepDoc = parseHTML(
            '<!doctype html><html><head><title>Deep</title></head><body><main>'
            + '<p id="root-p">Root</p>'
            + '<blockquote>'.repeat(10) + '<p id="deep-p">Deep</p>' + '</blockquote>'.repeat(10)
            + '</main></body></html>',
        ).document;
        normalizeLinkedomTreePositions(deepDoc);
        const detachedBq = deepDoc.createElement('blockquote');
        const detachedP = deepDoc.createElement('p');
        detachedP.textContent = 'DetachedQ';
        detachedBq.append(detachedP);
        const bareP = deepDoc.createElement('p');
        bareP.textContent = 'Bare';
        const rootP = deepDoc.querySelector('#root-p')!;
        const deepP = deepDoc.querySelector('#deep-p')!;
        vi.stubGlobal('document', deepDoc);
        const deepSession = {} as never;
        await Promise.all([
            enqueueTranslationBatchTask(['Root'], snap, undefined, undefined, deepSession, rootP),
            enqueueTranslationBatchTask(['Deep'], snap, undefined, undefined, deepSession, deepP),
            enqueueTranslationBatchTask(['DetachedQ'], snap, undefined, undefined, deepSession, detachedP),
            enqueueTranslationBatchTask(['Bare'], snap, undefined, undefined, deepSession, bareP),
            vi.advanceTimersByTimeAsync(40),
        ]);
        expect(batches).toEqual([]);
        expect(translateText).toHaveBeenCalledTimes(4);

        // blockquote 内先遇到末尾段落再跳过后面不相邻兄弟时正常抵达容器结尾返回 false。
        batches.length = 0;
        translateText.mockClear();
        const endDoc = parseHTML(
            '<!doctype html><html><head><title>End</title></head><body><main>'
            + '<blockquote><p id="first-q">FirstQ</p></blockquote>'
            + '<div id="blocker">Text</div>'
            + '<blockquote><p id="second-q">SecondQ</p></blockquote>'
            + '</main></body></html>',
        ).document;
        normalizeLinkedomTreePositions(endDoc);
        const firstQ = endDoc.querySelector('#first-q')!;
        const secondQ = endDoc.querySelector('#second-q')!;
        const endSession = {} as never;
        vi.stubGlobal('document', endDoc);
        await Promise.all([
            enqueueTranslationBatchTask(['FirstQ'], snap, undefined, undefined, endSession, firstQ),
            enqueueTranslationBatchTask(['SecondQ'], snap, undefined, undefined, endSession, secondQ),
            vi.advanceTimersByTimeAsync(40),
        ]);
        expect(batches).toEqual([]);
        expect(translateText).toHaveBeenCalledTimes(2);

        // 排序后宿主若把 next 节点移至 previous 之前，前向遍历抵达容器结尾须安全返回 false。
        batches.length = 0;
        translateText.mockClear();
        const reorderedDoc = parseHTML(
            '<!doctype html><html><head><title>Reordered</title></head><body><main>'
            + '<blockquote><p id="earlier-q">EarlierQ</p></blockquote>'
            + '<p id="later-p">LaterP</p>'
            + '</main></body></html>',
        ).document;
        const earlierQ = reorderedDoc.querySelector('#earlier-q')!;
        const laterP = reorderedDoc.querySelector('#later-p')!;
        laterP.compareDocumentPosition = () => 4;
        earlierQ.compareDocumentPosition = () => 2;
        const reorderedSession = {} as never;
        vi.stubGlobal('document', reorderedDoc);
        await Promise.all([
            enqueueTranslationBatchTask(['LaterP'], snap, undefined, undefined, reorderedSession, laterP),
            enqueueTranslationBatchTask(['EarlierQ'], snap, undefined, undefined, reorderedSession, earlierQ),
            vi.advanceTimersByTimeAsync(40),
        ]);
        expect(batches).toEqual([]);
        expect(translateText).toHaveBeenCalledTimes(2);
    });

    it('Gemini + proxy + gemini-3.5-flash-lite + 32/12000 在含 32 段和 blockquote 的 Stratechery 风格文章上大幅合批且不泄漏 API Key', async () => {
        vi.useFakeTimers();
        const {createTranslationBroker} = await import('@/src/services/translation/broker');
        const {buildTranslationCacheKey} = await import('@/src/services/translation/cache');
        const {servicesType, resolveConfiguredModel} = await import('@/src/core/config/catalog');
        const {Config} = await import('@/src/core/config/model');
        const {getTranslationLanguages} = await import('@/src/services/translation/languages');
        const {getMissingCredentialMessage} = await import('@/src/core/config/validation');
        const {buildPageSummaryPrompt, buildPageSummarySystemPrompt} = await import('@/src/core/translation/prompts');
        const {createTranslationProviderConfigSnapshot} = await import('@/src/services/translation/requestSnapshot');
        const {setRuntimeFetch} = await import('@/src/platform/http/runtime');
        const {default: gemini} = await import('@/src/providers/translation/gemini');
        const {preparePageDiscourseContext, resetPageDiscourseContext} = await import('@/src/services/translation/context/pageDiscourse');

        const cfg = new Config();
        cfg.service = 'gemini';
        cfg.model.gemini = 'gemini-3.5-flash-lite';
        cfg.proxy.gemini = 'https://proxy.example/v1beta/models/{model}:generateContent?key={key}';
        cfg.token.gemini = 'secret-gemini-key';
        cfg.from = 'auto';
        cfg.to = 'zh-Hans';
        cfg.enableAIContext = true;
        cfg.enableAIMultiSegment = true;
        cfg.aiMultiSegmentMaxSegments = 32;
        cfg.aiMultiSegmentMaxCharacters = 12_000;

        const httpCalls: Array<{url: string; headers: Headers; segmentCount: number}> = [];
        setRuntimeFetch(async (url, init) => {
            const body = JSON.parse(String(init?.body));
            const userText = body.contents[0].parts[0].text as string;
            const match = userText.match(/(\[\[\d+,[\s\S]*\]\])\s*$/);
            const pairs = match ? JSON.parse(match[1]!) as Array<[number, string]> : null;
            httpCalls.push({url: String(url), headers: init?.headers as Headers, segmentCount: pairs?.length ?? 1});
            const reply = pairs
                ? JSON.stringify(pairs.map(([index, text]) => [index, `译文：${text}`]))
                : `译文：${userText}`;
            return new Response(JSON.stringify({
                modelVersion: 'gemini-3.5-flash-lite',
                candidates: [{content: {parts: [{text: reply}]}, finishReason: 'STOP'}],
            }), {status: 200, headers: {'content-type': 'application/json'}});
        });

        try {
            const broker = createTranslationBroker({
                ready: Promise.resolve(),
                getConfig: () => createTranslationProviderConfigSnapshot(cfg),
                providers: {gemini: gemini as never},
                serviceTypes: servicesType,
                resolveConfiguredModel,
                getTranslationLanguages,
                getMissingCredentialMessage,
                buildTranslationCacheKey,
                promptBuilder: {buildPageSummaryPrompt, buildPageSummarySystemPrompt},
                endpointResolver: {
                    aiSdkTransportProfile: 'ai-sdk-v1',
                    resolveOpenAICompatibleEndpoint: () => ({endpoint: ''}),
                },
                cache: {get: async () => null, set: async () => true, clear: async () => {}, cleanup: async () => {}},
            });

            const {document} = parseHTML(
                '<!doctype html><html><head><title>AI Computers</title></head><body><main><div class="entry-content">'
                + '<h3>Section One</h3>'
                + Array.from({length: 6}, (_, i) => `<p>Intro prose paragraph ${i + 1} about modern computers.</p>`).join('')
                + '<figure><img alt=""></figure>'
                + '<blockquote>' + Array.from({length: 3}, (_, i) => `<p>Quoted paragraph ${i + 1} about AI agents.</p>`).join('') + '</blockquote>'
                + Array.from({length: 7}, (_, i) => `<p>Follow-up prose paragraph ${i + 1} about local devices.</p>`).join('')
                + '<h3>Section Two</h3>'
                + Array.from({length: 5}, (_, i) => `<p>Second section paragraph ${i + 1} about software moats.</p>`).join('')
                + '<blockquote>' + Array.from({length: 3}, (_, i) => `<p>Second quote paragraph ${i + 1} about interfaces.</p>`).join('') + '</blockquote>'
                + Array.from({length: 8}, (_, i) => `<p>Closing prose paragraph ${i + 1} about future chips.</p>`).join('')
                + '</div></main></body></html>',
            );
            normalizeLinkedomTreePositions(document);
            // linkedom 不执行 TreeWalker filter；按浏览器规则遍历以匹配真实浏览器章节判定。
            document.createTreeWalker = ((root: Node, _show: number, filter: {acceptNode(node: Node): number}) => {
                const nodes: Node[] = [];
                const visit = (node: Node) => {
                    for (const child of Array.from(node.childNodes)) {
                        if (filter.acceptNode(child) === 2) continue;
                        nodes.push(child);
                        visit(child);
                    }
                };
                visit(root);
                let index = 0;
                return {nextNode: () => nodes[index++] ?? null};
            }) as typeof document.createTreeWalker;
            Object.defineProperty(document, 'location', {value: {href: 'https://stratechery.com/2026/ai-computers/'}, configurable: true});
            vi.stubGlobal('document', document);

            const {enqueueTranslationBatchTask} = await loadQueue({
                translateText: async (text: string, _ctx: string, opts: Record<string, unknown>) => String(await broker.translateWithCache({
                    origin: text,
                    serviceOverride: 'gemini',
                    modelOverride: 'gemini-3.5-flash-lite',
                    enableAIContext: true,
                    discourseContext: opts?.discourseContext as string | undefined,
                    useCache: false,
                })),
                translateTextBatch: async (origins: string[], _ctx: string, opts: Record<string, unknown>) => (await broker.translateWithCache({
                    origin: origins,
                    serviceOverride: 'gemini',
                    modelOverride: 'gemini-3.5-flash-lite',
                    enableAIContext: true,
                    aiMultiSegment: true,
                    discourseContext: opts?.discourseContext as string | undefined,
                    useCache: false,
                })) as string[],
            });

            const blocks = Array.from(document.querySelectorAll('.entry-content p, .entry-content h3'));
            expect(blocks.length).toBe(34);
            const snap = snapshot({
                service: 'gemini',
                model: 'gemini-3.5-flash-lite',
                enableAIContext: true,
                enableAIMultiSegment: true,
                aiMultiSegmentMaxSegments: 32,
                aiMultiSegmentMaxCharacters: 12_000,
            });
            const session = {} as never;
            const langKey = JSON.stringify(['gemini', 'gemini-3.5-flash-lite', 'auto', 'zh-Hans', '', null]);
            const tasks = blocks.map(el => {
                const text = el.textContent!.trim();
                const ticket = preparePageDiscourseContext(el, [text], langKey);
                return enqueueTranslationBatchTask([text], snap, undefined, undefined, session, el, ticket.context);
            });
            await vi.advanceTimersByTimeAsync(40);
            const results = await Promise.all(tasks);

            expect(results).toHaveLength(34);
            // 2 个章节共 34 段 -> 仅 2 次 Gemini 紧凑批量请求（不再因 blockquote 拆成 6+ 次或逐段 34 次）。
            expect(httpCalls).toHaveLength(2);
            expect(httpCalls.map(call => call.segmentCount)).toEqual([17, 17]);
            for (const call of httpCalls) {
                expect(call.url).toBe('https://proxy.example/v1beta/models/gemini-3.5-flash-lite:generateContent?key=secret-gemini-key');
                expect(call.headers.has('x-goog-api-key')).toBe(false);
            }
            resetPageDiscourseContext();
        } finally {
            setRuntimeFetch();
            resetPageDiscourseContext();
        }
    });
});
