import {describe, expect, it, vi} from 'vitest';
import {VideoTranslationScheduler} from '@/src/features/video-subtitle/content/translationScheduler';

const tick = () => new Promise<void>(r => setTimeout(r, 0));
describe('VideoTranslationScheduler', () => {
  it('重复预取复用原任务，不占用额外名额', async () => {
    let complete!: (value: string) => void;
    const translate = vi.fn(() => new Promise<string>(resolve => {complete = resolve;}));
    const scheduler = new VideoTranslationScheduler(translate), first = scheduler.request('same', true);
    expect(scheduler.request('same', true)).toBe(first); await tick(); expect(translate).toHaveBeenCalledOnce();
    complete('译文'); await expect(first).resolves.toBe('译文');
  });
  it('跳转后删除旧的未启动预取，保留在途、当前优先请求和新窗口', async () => {
    const calls: string[] = [];
    const releases = new Map<string, (text: string) => void>();
    const scheduler = new VideoTranslationScheduler(source => new Promise(resolve => {calls.push(source); releases.set(source, resolve);}));
    const jobs = [scheduler.request('active-a', true), scheduler.request('active-b', true), scheduler.request('obsolete', true), scheduler.request('promoted', true), scheduler.request('upcoming', true)];
    const settled = Promise.allSettled(jobs);
    const promoted = scheduler.request('promoted');
    await tick();
    expect(calls).toEqual(['active-a', 'active-b', 'promoted']);
    expect(scheduler.retainPrefetches(new Set(['upcoming']))).toEqual(['obsolete']);
    releases.get('active-a')!('A'); releases.get('active-b')!('B'); releases.get('promoted')!('P');
    await tick();
    expect(calls).toEqual(['active-a', 'active-b', 'promoted', 'upcoming']);
    releases.get('upcoming')!('U');
    expect(await settled).toEqual([
      {status: 'fulfilled', value: 'A'}, {status: 'fulfilled', value: 'B'},
      {status: 'rejected', reason: expect.objectContaining({name: 'AbortError'})},
      {status: 'fulfilled', value: 'P'}, {status: 'fulfilled', value: 'U'},
    ]);
    await expect(promoted).resolves.toBe('P');
    expect(scheduler.retainPrefetches(new Set())).toEqual([]);
  });

  it('合并重复请求并提升 current lane 优先级', async () => {
    const calls: string[] = [];
    const scheduler = new VideoTranslationScheduler(async source => { calls.push(source); return source.toUpperCase(); });
    const a = scheduler.request('a', true); const b = scheduler.request('b', true); const a2 = scheduler.request('a');
    await expect(Promise.all([a, a2, b])).resolves.toEqual(['A', 'A', 'B']);
    expect(calls).toEqual(['a', 'b']);
  });
  it('clear 会 abort、拒绝旧 promise，并允许新一轮请求', async () => {
    let resolve!: (value: string) => void;
    const scheduler = new VideoTranslationScheduler((_s, signal) => new Promise<string>((r, reject) => { resolve = r; signal.addEventListener('abort', () => reject(new Error('aborted'))); }));
    const old = scheduler.request('old'); await tick(); scheduler.clear();
    await expect(old).rejects.toMatchObject({name: 'AbortError'});
    const next = scheduler.request('new');
    await tick();
    resolve('new-value');
    await tick();
    await expect(next).resolves.toBe('new-value');
  });
  it('预取最多占两路，第三路等待；已取消任务不会调用 translate', async () => {
    let calls = 0;
    const scheduler = new VideoTranslationScheduler(async () => { calls += 1; return 'ok'; });
    const waiting = [scheduler.request('a', true), scheduler.request('b', true), scheduler.request('c', true)];
    scheduler.clear();
    await Promise.allSettled(waiting);
    expect(calls).toBeLessThanOrEqual(2);
    const cancelled = scheduler.request('cancel');
    scheduler.clear();
    await expect(cancelled).rejects.toMatchObject({name: 'AbortError'});
  });

  it('满载重复提升不枚举任务，释放后保留当前优先级与同级顺序', async () => {
    const calls: string[] = [];
    const releases = new Map<string, (text: string) => void>();
    const requests: Promise<string>[] = [];
    const scheduler = new VideoTranslationScheduler(source => new Promise(resolve => {
      calls.push(source);
      releases.set(source, resolve);
    }));
    const observe = (request: Promise<string>) => {
      requests.push(request);
      void request.catch(() => undefined);
      return request;
    };
    let restoreValuesSpy: (() => void) | undefined;
    try {
      observe(scheduler.request('active-a', true));
      observe(scheduler.request('active-b', true));
      observe(scheduler.request('active-current'));
      observe(scheduler.request('queued-first', true));
      const promoted = observe(scheduler.request('queued-promoted', true));
      observe(scheduler.request('queued-last', true));
      await tick();
      expect(calls).toEqual(['active-a', 'active-b', 'active-current']);

      // 同步窗口只调用真实 scheduler.request；断言和异步清理均在恢复原生 Map 方法后执行。
      const valuesSpy = vi.spyOn(Map.prototype, 'values');
      restoreValuesSpy = () => valuesSpy.mockRestore();
      let samePromise = true;
      let enumerationCalls: number;
      try {
        for (let index = 0; index < 100; index += 1) {
          const repeated = scheduler.request('queued-promoted');
          samePromise = repeated === promoted && samePromise;
        }
        enumerationCalls = valuesSpy.mock.calls.length;
      } finally {
        valuesSpy.mockRestore();
        restoreValuesSpy = undefined;
      }
      expect(samePromise).toBe(true);
      observe(scheduler.request('queued-current-later'));
      await tick();
      expect(calls).toEqual(['active-a', 'active-b', 'active-current']);

      releases.get('active-a')!('A');
      await tick();
      expect(calls).toEqual(['active-a', 'active-b', 'active-current', 'queued-promoted']);
      releases.get('active-b')!('B');
      await tick();
      expect(calls.at(-1)).toBe('queued-current-later');
      releases.get('active-current')!('C');
      await tick();
      expect(calls).toHaveLength(5);
      releases.get('queued-promoted')!('P');
      await tick();
      expect(calls.at(-1)).toBe('queued-first');
      releases.get('queued-current-later')!('L');
      await tick();
      expect(calls.at(-1)).toBe('queued-last');
      releases.get('queued-first')!('F');
      releases.get('queued-last')!('Q');
      await expect(Promise.all(requests)).resolves.toEqual(['A', 'B', 'C', 'F', 'P', 'Q', 'L']);
      expect(calls).toEqual(['active-a', 'active-b', 'active-current', 'queued-promoted', 'queued-current-later', 'queued-first', 'queued-last']);
      expect(enumerationCalls).toBe(0);
    } finally {
      restoreValuesSpy?.();
      scheduler.clear();
      releases.forEach(resolve => resolve('cleanup'));
      await Promise.allSettled(requests);
      await tick();
    }
  });

  it('clear 保留未收口的三路真实占用，旧 finally 可启动同 key 新请求', async () => {
    const providers: {source: string; signal: AbortSignal; resolve: (text: string) => void}[] = [];
    const requests: Promise<string>[] = [];
    const scheduler = new VideoTranslationScheduler((source, signal) => new Promise(resolve => {
      // 此端口故意不响应 abort；调度器不能把底层仍在途的名额提前交还。
      providers.push({source, signal, resolve});
    }));
    const observe = (request: Promise<string>) => {
      requests.push(request);
      void request.catch(() => undefined);
      return request;
    };
    try {
      const old = ['same-key', 'old-b', 'old-c'].map(source => observe(scheduler.request(source)));
      await tick();
      expect(providers.map(item => item.source)).toEqual(['same-key', 'old-b', 'old-c']);
      scheduler.clear();
      expect(providers.every(item => item.signal.aborted)).toBe(true);
      expect(await Promise.allSettled(old)).toEqual(old.map(() => ({status: 'rejected',
        reason: expect.objectContaining({name: 'AbortError', message: '视频字幕轨道已切换'})})));

      const next = observe(scheduler.request('same-key'));
      await tick();
      expect(providers).toHaveLength(3);
      providers[0].resolve('old-late-result');
      await tick();
      expect(providers.map(item => item.source)).toEqual(['same-key', 'old-b', 'old-c', 'same-key']);
      expect(scheduler.request('same-key')).toBe(next);
      expect(providers[3].signal.aborted).toBe(false);
      providers[3].resolve('new-result');
      providers[1].resolve('old-b-late');
      providers[2].resolve('old-c-late');
      await expect(next).resolves.toBe('new-result');
    } finally {
      scheduler.clear();
      providers.forEach(item => item.resolve('cleanup'));
      await Promise.allSettled(requests);
      await tick();
    }
  });

  it('两路预取已满且无等待当前句时不枚举任务，新当前句或提升预取可立即占用第三路', async () => {
    const calls: string[] = [];
    const releases = new Map<string, (text: string) => void>();
    const scheduler = new VideoTranslationScheduler(source => new Promise(resolve => {
      calls.push(source);
      releases.set(source, resolve);
    }));
    const jobs = [
      scheduler.request('p1', true),
      scheduler.request('p2', true),
    ];
    await tick();
    expect(calls).toEqual(['p1', 'p2']);

    const valuesSpy = vi.spyOn(Map.prototype, 'values');
    try {
      jobs.push(scheduler.request('p3', true));
      jobs.push(scheduler.request('p4', true));
      expect(valuesSpy).not.toHaveBeenCalled();
    } finally {
      valuesSpy.mockRestore();
    }

    // 提升已排队预取到 current lane，立即启动占用第三路。
    const promoted = scheduler.request('p4');
    await tick();
    expect(calls).toEqual(['p1', 'p2', 'p4']);
    // 对已启动任务重复按 current 请求不重复计数。
    expect(scheduler.request('p4')).toBe(promoted);
    expect(scheduler.request('p1')).toBe(jobs[0]);

    releases.get('p1')!('1');
    releases.get('p2')!('2');
    releases.get('p4')!('4');
    await tick();
    expect(calls).toEqual(['p1', 'p2', 'p4', 'p3']);
    releases.get('p3')!('3');
    await expect(Promise.all(jobs)).resolves.toEqual(['1', '2', '3', '4']);
  });

  it('abortPrefetchesNotIn 立即移除未启动旧预取并中止离开窗口的在途请求（含 priority=0），降级仍在窗口内的 current 请求', async () => {
    const started: Array<{source: string; signal: AbortSignal; resolve: (text: string) => void; reject: (err: unknown) => void}> = [];
    const scheduler = new VideoTranslationScheduler((source, signal) => new Promise((resolve, reject) => {
      started.push({source, signal, resolve, reject});
    }));

    const activeKeep = scheduler.request('keep-active', true);
    const activeDrop = scheduler.request('drop-active', true);
    const currentJob = scheduler.request('current-job', false);
    const waitingDrop = scheduler.request('drop-waiting', true);
    const waitingKeep = scheduler.request('keep-waiting', true);
    const waitingCurrentDrop = scheduler.request('current-waiting-drop', false);
    const waitingCurrentKeep = scheduler.request('current-waiting-keep', false);
    await tick();

    expect(started.map(item => item.source)).toEqual(['keep-active', 'drop-active', 'current-job']);
    const removed = scheduler.abortPrefetchesNotIn(new Set(['keep-active', 'keep-waiting', 'current-waiting-keep']));
    expect(removed).toEqual(['drop-active', 'current-job', 'drop-waiting', 'current-waiting-drop']);
    await expect(waitingDrop).rejects.toMatchObject({name: 'AbortError'});
    await expect(waitingCurrentDrop).rejects.toMatchObject({name: 'AbortError'});

    // 在途旧请求（含 priority=0）已收到 abort，但尚未结算时不提前腾出并发槽；立即重请求同 key 不复用已中止任务。
    const dropEntry = started.find(item => item.source === 'drop-active')!;
    const keepEntry = started.find(item => item.source === 'keep-active')!;
    const currentEntry = started.find(item => item.source === 'current-job')!;
    expect(dropEntry.signal.aborted).toBe(true);
    expect(currentEntry.signal.aborted).toBe(true);
    expect(keepEntry.signal.aborted).toBe(false);

    const reRequestedDrop = scheduler.request('drop-active', false);
    expect(reRequestedDrop).not.toBe(activeDrop);
    await tick();
    // 三个槽位仍被旧 transport 占满，新请求必须等待旧任务结算后才启动。
    expect(started).toHaveLength(3);

    // 底层响应 abort 后转为 AbortError 并释放槽位，立即启动新的高优先级同 key 请求。
    dropEntry.reject(new Error('network cancelled'));
    await expect(activeDrop).rejects.toMatchObject({name: 'AbortError'});
    currentEntry.reject(new Error('current cancelled'));
    await expect(currentJob).rejects.toMatchObject({name: 'AbortError'});
    await tick();
    expect(started).toHaveLength(4);
    expect(started[3]!.source).toBe('drop-active');
    expect(started[3]!.signal.aborted).toBe(false);
    started[3]!.resolve('D-NEW');
    await expect(reRequestedDrop).resolves.toBe('D-NEW');

    keepEntry.resolve('K');
    await tick();
    const keepWaitingEntry = started.find(item => item.source === 'keep-waiting')!;
    expect(keepWaitingEntry).toBeDefined();
    keepWaitingEntry.resolve('KW');
    await tick();
    const downgradedKeepEntry = started.find(item => item.source === 'current-waiting-keep')!;
    expect(downgradedKeepEntry).toBeDefined();
    downgradedKeepEntry.resolve('CWK');
    await expect(Promise.all([activeKeep, waitingKeep, waitingCurrentKeep])).resolves.toEqual(['K', 'KW', 'CWK']);

    // 在微任务启动前中止已标记 started 的预取，不调用 translate 且以 AbortError 拒绝。
    const neverCalled = vi.fn(async () => 'never');
    const preMicrotask = new VideoTranslationScheduler(neverCalled);
    const p = preMicrotask.request('pre-microtask', true);
    expect(preMicrotask.abortPrefetchesNotIn(new Set())).toEqual(['pre-microtask']);
    await expect(p).rejects.toMatchObject({name: 'AbortError'});
    expect(neverCalled).not.toHaveBeenCalled();
  });

  it('将等待中的多条预取合并为 2-32 条批量请求（默认上限 24），透传 prefetch，支持拆分与异常/空项/数量不匹配回退单句', async () => {
    const singleCalls: Array<{source: string; prefetch?: boolean}> = [];
    const batchCalls: Array<{sources: string[]; prefetch: boolean}> = [];
    const scheduler = new VideoTranslationScheduler(
      async (source, _signal, prefetch) => {
        singleCalls.push({source, prefetch});
        return `single:${source}`;
      },
      {
        translateBatch: async (sources, _signal, prefetch) => {
          batchCalls.push({sources, prefetch});
          return sources.map(item => `batch:${item}`);
        },
        minBatchSize: 2,
        maxBatchSize: 4,
        batchCoalesceMs: 0,
      },
    );

    // 1. Single active cue bypasses batching and passes prefetch: false; single prefetch passes prefetch: true.
    await expect(scheduler.request('active-now', false)).resolves.toBe('single:active-now');
    await expect(scheduler.request('solo-prefetch', true)).resolves.toBe('single:solo-prefetch');
    expect(singleCalls).toEqual([
      {source: 'active-now', prefetch: false},
      {source: 'solo-prefetch', prefetch: true},
    ]);
    expect(batchCalls).toEqual([]);

    // 2. 6 queued prefetches split into batches of 4 and 2 (maxBatchSize = 4).
    const six = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'].map(text => scheduler.request(text, true));
    await expect(Promise.all(six)).resolves.toEqual(['batch:b1', 'batch:b2', 'batch:b3', 'batch:b4', 'batch:b5', 'batch:b6']);
    expect(batchCalls).toEqual([
      {sources: ['b1', 'b2', 'b3', 'b4'], prefetch: true},
      {sources: ['b5', 'b6'], prefetch: true},
    ]);

    // 3. Batch throwing error falls back all non-aborted members to single-cue translate.
    singleCalls.length = 0;
    const errScheduler = new VideoTranslationScheduler(
      async (source, _signal, prefetch) => {
        singleCalls.push({source, prefetch});
        return `ok:${source}`;
      },
      {
        translateBatch: async () => { throw new Error('batch down'); },
        batchCoalesceMs: 0,
      },
    );
    const errJobs = [errScheduler.request('e1', true), errScheduler.request('e2', true)];
    await expect(Promise.all(errJobs)).resolves.toEqual(['ok:e1', 'ok:e2']);
    expect(singleCalls).toEqual([
      {source: 'e1', prefetch: true},
      {source: 'e2', prefetch: true},
    ]);

    // 4. Count mismatch triggers single-cue fallback; partial empty item falls back only that item; promoted item keeps prefetch: false.
    singleCalls.length = 0;
    const mismatchScheduler = new VideoTranslationScheduler(
      async (source, _signal, prefetch) => {
        singleCalls.push({source, prefetch});
        return `fb:${source}`;
      },
      {
        translateBatch: async (sources) => {
          if (sources[0] === 'm1') return ['only-one'];
          return ['valid-1', '   ', 123 as unknown as string];
        },
        batchCoalesceMs: 0,
      },
    );
    await expect(Promise.all([mismatchScheduler.request('m1', true), mismatchScheduler.request('m2', true)]))
      .resolves.toEqual(['fb:m1', 'fb:m2']);
    const pValid = mismatchScheduler.request('k1', true);
    const pBlank = mismatchScheduler.request('k2', true);
    const pWrong = mismatchScheduler.request('k3', true);
    await expect(Promise.all([pValid, pBlank, pWrong])).resolves.toEqual(['valid-1', 'fb:k2', 'fb:k3']);

    // 5. Partial abort inside a 2-cue in-flight batch (50% kept, not strict majority) keeps batch alive; aborting remaining member aborts batch signal.
    let batchSignal!: AbortSignal;
    let resolveBatch!: (values: string[]) => void;
    const abortScheduler = new VideoTranslationScheduler(
      async (source, _signal, prefetch) => `single:${source}:${String(prefetch)}`,
      {
        translateBatch: (_sources, signal) => {
          batchSignal = signal;
          return new Promise<string[]>(resolve => { resolveBatch = resolve; });
        },
        batchCoalesceMs: 0,
      },
    );
    const j1 = abortScheduler.request('keep-1', true);
    const j2 = abortScheduler.request('drop-2', true);
    await tick();
    expect(abortScheduler.abortPrefetchesNotIn(new Set(['keep-1']))).toEqual(['drop-2']);
    expect(batchSignal.aborted).toBe(false);
    // Abort remaining member -> batch signal aborts and both reject with AbortError.
    expect(abortScheduler.abortPrefetchesNotIn(new Set())).toEqual(['keep-1', 'drop-2']);
    expect(batchSignal.aborted).toBe(true);
    resolveBatch(['A', 'B']);
    await expect(j1).rejects.toMatchObject({name: 'AbortError'});
    await expect(j2).rejects.toMatchObject({name: 'AbortError'});

    // One member aborted while the other stays wanted -> kept resolves, aborted rejects.
    let resolvePartial!: (values: string[]) => void;
    const partialScheduler = new VideoTranslationScheduler(
      async (source, _signal, prefetch) => `s:${source}:${String(prefetch)}`,
      {translateBatch: () => new Promise<string[]>(resolve => { resolvePartial = resolve; }), batchCoalesceMs: 0},
    );
    const pk = partialScheduler.request('pk', true);
    const pd = partialScheduler.request('pd', true);
    await tick();
    partialScheduler.abortPrefetchesNotIn(new Set(['pk']));
    resolvePartial(['PK-OK', 'PD-DROP']);
    await expect(pk).resolves.toBe('PK-OK');
    await expect(pd).rejects.toMatchObject({name: 'AbortError'});

    // Clear before batch microtask runs prevents translateBatch invocation.
    const unusedBatch = vi.fn(async () => ['never']);
    const clearScheduler = new VideoTranslationScheduler(async () => 'never', {translateBatch: unusedBatch, batchCoalesceMs: 0});
    const c1 = clearScheduler.request('c1', true);
    const c2 = clearScheduler.request('c2', true);
    clearScheduler.clear();
    await expect(c1).rejects.toMatchObject({name: 'AbortError'});
    await expect(c2).rejects.toMatchObject({name: 'AbortError'});
    expect(unusedBatch).not.toHaveBeenCalled();

    // Active batch error while one member was promoted to priority 0 and another aborted.
    let rejectPromotedBatch!: (error: unknown) => void;
    const promotedSingleCalls: Array<{source: string; prefetch?: boolean}> = [];
    const promotedScheduler = new VideoTranslationScheduler(
      async (source, _signal, prefetch) => {
        promotedSingleCalls.push({source, prefetch});
        return `promoted:${source}`;
      },
      {
        translateBatch: () => new Promise<string[]>((_resolve, reject) => {
          rejectPromotedBatch = reject;
        }),
        batchCoalesceMs: 0,
      },
    );
    const pm1 = promotedScheduler.request('pm1', true);
    const pm2 = promotedScheduler.request('pm2', true);
    await tick();
    promotedScheduler.request('pm1', false);
    // Keep pm1 in window while dropping pm2 (1/2 stale, batch stays alive then fails).
    promotedScheduler.abortPrefetchesNotIn(new Set(['pm1']));
    promotedScheduler.request('pm1', false);
    rejectPromotedBatch(new Error('batch failed'));
    await expect(pm1).resolves.toBe('promoted:pm1');
    await expect(pm2).rejects.toMatchObject({name: 'AbortError'});
    expect(promotedSingleCalls).toEqual([{source: 'pm1', prefetch: false}]);

    // Pre-microtask batch abort when active slots filled right before flushPrefetchBatch runs.
    let heldResolve1!: (v: string) => void;
    let heldResolve2!: (v: string) => void;
    const busyScheduler = new VideoTranslationScheduler(
      (source) => new Promise<string>(resolve => {
        if (source === 'h1') heldResolve1 = resolve;
        else heldResolve2 = resolve;
      }),
      {translateBatch: async (sources) => sources.map(s => `b:${s}`), batchCoalesceMs: 0},
    );
    const h1 = busyScheduler.request('h1', false);
    const bWait1 = busyScheduler.request('bw1', true);
    const bWait2 = busyScheduler.request('bw2', true);
    const h2 = busyScheduler.request('h2', false);
    await tick();
    heldResolve1('H1');
    heldResolve2('H2');
    await expect(Promise.all([h1, h2, bWait1, bWait2])).resolves.toEqual(['H1', 'H2', 'b:bw1', 'b:bw2']);

    // Single-job non-abort error propagates unchanged.
    const singleErrScheduler = new VideoTranslationScheduler(async () => { throw new Error('single boom'); });
    await expect(singleErrScheduler.request('boom', false)).rejects.toThrow('single boom');

    // Batch aborted before microtask runs skips translateBatch and hits catch aborted branch.
    const skippedBatchSpy = vi.fn(async () => ['never']);
    const preAbortBatch = new VideoTranslationScheduler(async () => 'never', {translateBatch: skippedBatchSpy, batchCoalesceMs: 0});
    const pa1 = preAbortBatch.request('pa1', true);
    const pa2 = preAbortBatch.request('pa2', true);
    await Promise.resolve();
    preAbortBatch.abortPrefetchesNotIn(new Set());
    await expect(pa1).rejects.toMatchObject({name: 'AbortError'});
    await expect(pa2).rejects.toMatchObject({name: 'AbortError'});
    expect(skippedBatchSpy).not.toHaveBeenCalled();

    // Active slots = 1 with minBatchSize = 3 and 2 candidates hits single-cue loop cap at active === 2.
    const capResolvers: Array<(v: string) => void> = [];
    const capScheduler = new VideoTranslationScheduler(
      () => new Promise<string>(resolve => { capResolvers.push(resolve); }),
      {translateBatch: async (s) => s, minBatchSize: 3, maxBatchSize: 4, batchCoalesceMs: 0},
    );
    const capActive = capScheduler.request('cap-0', false);
    const cap1 = capScheduler.request('cap-1', true);
    const cap2 = capScheduler.request('cap-2', true);
    await tick();
    expect(capResolvers).toHaveLength(2);
    capResolvers.shift()!('C0');
    capResolvers.shift()!('C1');
    await tick();
    capResolvers.shift()!('C2');
    await expect(Promise.all([capActive, cap1, cap2])).resolves.toEqual(['C0', 'C1', 'C2']);
  });

  it('支持最大 32 条合批、50ms 合并窗口（满块立即微任务冲洗）、onSegment 流式回填与多数过期整批抢占', async () => {
    vi.useFakeTimers();
    try {
      // 1. maxBatchSize clamped up to 32 (40 requested -> 32).
      const bigBatchSizes: number[] = [];
      const bigScheduler = new VideoTranslationScheduler(
        async s => `s:${s}`,
        {
          translateBatch: async (sources) => {
            bigBatchSizes.push(sources.length);
            return sources.map(s => `b:${s}`);
          },
          maxBatchSize: 99,
        },
      );
      const thirtyFive = Array.from({length: 35}, (_, i) => bigScheduler.request(`big-${i}`, true));
      // Full block (>= 32) flushes immediately via microtask without waiting 50ms!
      await Promise.resolve();
      await Promise.resolve();
      expect(bigBatchSizes).toEqual([32]);
      await vi.advanceTimersByTimeAsync(50);
      await expect(Promise.all(thirtyFive)).resolves.toHaveLength(35);
      expect(bigBatchSizes).toEqual([32, 3]);

      // 2. 50ms coalescing merges staggered prefetches, cancels timer on abort/clear, and flushes immediately if full block arrives mid-timer.
      const coalescedCalls: string[][] = [];
      const coalescedScheduler = new VideoTranslationScheduler(
        async s => `s:${s}`,
        {
          translateBatch: async (sources) => {
            coalescedCalls.push(sources);
            return sources.map(s => `c:${s}`);
          },
          maxBatchSize: 4,
          batchCoalesceMs: 50,
        },
      );
      const p1 = coalescedScheduler.request('t1', true);
      await vi.advanceTimersByTimeAsync(20);
      expect(coalescedCalls).toEqual([]);
      const p2 = coalescedScheduler.request('t2', true);
      await vi.advanceTimersByTimeAsync(30);
      expect(coalescedCalls).toEqual([['t1', 't2']]);
      await expect(Promise.all([p1, p2])).resolves.toEqual(['c:t1', 'c:t2']);

      // Timer cancelled cleanly when all queued prefetches are aborted, and retained when one candidate survives
      const keepTimer = coalescedScheduler.request('keep-timer', true);
      const dropPart = coalescedScheduler.request('drop-part', true);
      coalescedScheduler.abortPrefetchesNotIn(new Set(['keep-timer']));
      await expect(dropPart).rejects.toMatchObject({name: 'AbortError'});
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(50);
      await expect(keepTimer).resolves.toBe('s:keep-timer');

      const emptyDrop = coalescedScheduler.request('drop-only', true);
      const keepActive = coalescedScheduler.request('keep-active', false);
      coalescedScheduler.abortPrefetchesNotIn(new Set(['keep-active']));
      await expect(emptyDrop).rejects.toMatchObject({name: 'AbortError'});
      expect(vi.getTimerCount()).toBe(0);
      await expect(keepActive).resolves.toBe('s:keep-active');

      // Reaching maxBatchSize (or ready block >= 8) cancels pending timer and flushes via microtask
      const r1 = coalescedScheduler.request('m1', true);
      const r2 = coalescedScheduler.request('m2', true);
      const r3 = coalescedScheduler.request('m3', true);
      const r4 = coalescedScheduler.request('m4', true);
      await Promise.resolve();
      await Promise.resolve();
      expect(coalescedCalls).toHaveLength(2);
      await expect(Promise.all([r1, r2, r3, r4])).resolves.toEqual(['c:m1', 'c:m2', 'c:m3', 'c:m4']);

      // Ready block of 8 (< maxBatchSize=24) flushes immediately at 0ms microtask without 50ms stall
      const eightCalls: number[] = [];
      const eightScheduler = new VideoTranslationScheduler(
        async s => `s:${s}`,
        {translateBatch: async sources => { eightCalls.push(sources.length); return sources.map(s => `e:${s}`); }},
      );
      const eightJobs = Array.from({length: 8}, (_, i) => eightScheduler.request(`e-${i}`, true));
      await Promise.resolve();
      await Promise.resolve();
      expect(eightCalls).toEqual([8]);
      await expect(Promise.all(eightJobs)).resolves.toHaveLength(8);

      // 3. onSegment resolves individual jobs early and ignores out-of-range/duplicate/blank/aborted segments
      let emitSeg!: (index: number, value: string) => void;
      let finishStream!: (values: string[]) => void;
      const streamScheduler = new VideoTranslationScheduler(
        async s => `fallback:${s}`,
        {
          translateBatch: (_sources, _signal, _prefetch, onSegment) => {
            emitSeg = onSegment!;
            return new Promise<string[]>(resolve => { finishStream = resolve; });
          },
          batchCoalesceMs: 0,
        },
      );
      const s0 = streamScheduler.request('seg-0', true);
      const s1 = streamScheduler.request('seg-1', true);
      const s2 = streamScheduler.request('seg-2', true);
      await Promise.resolve();
      await Promise.resolve();
      emitSeg(-1, 'bad');
      emitSeg(99, 'bad');
      emitSeg(1, '   ');
      emitSeg(0, 'EARLY-0');
      emitSeg(0, 'DUPLICATE-0');
      await expect(s0).resolves.toBe('EARLY-0');
      streamScheduler.abortPrefetchesNotIn(new Set(['seg-1']));
      emitSeg(2, 'IGNORED-ABORTED');
      finishStream(['FINAL-0', 'FINAL-1', 'FINAL-2']);
      await expect(s1).resolves.toBe('FINAL-1');
      await expect(s2).rejects.toMatchObject({name: 'AbortError'});

      // Mid-stream batch rejection after segment 0 emitted keeps segment 0 resolved and falls back segment 1.
      let emitDropSeg!: (index: number, value: string) => void;
      let rejectDropStream!: (error: unknown) => void;
      const dropScheduler = new VideoTranslationScheduler(
        async s => `fallback:${s}`,
        {
          translateBatch: (_sources, _signal, _prefetch, onSegment) => {
            emitDropSeg = onSegment!;
            return new Promise<string[]>((_resolve, reject) => { rejectDropStream = reject; });
          },
          batchCoalesceMs: 0,
        },
      );
      const d0 = dropScheduler.request('drop-0', true);
      const d1 = dropScheduler.request('drop-1', true);
      await Promise.resolve();
      await Promise.resolve();
      emitDropSeg(0, 'STREAMED-0');
      rejectDropStream(new Error('stream interrupted'));
      await expect(d0).resolves.toBe('STREAMED-0');
      await expect(d1).resolves.toBe('fallback:drop-1');

      // 4. Majority-stale batch aborts even when 1 recurring word ("Okay") stays in window; surviving job requeues for batching (not permanent single)
      const batchCalls4: Array<{sources: string[]; signal: AbortSignal}> = [];
      const rejectors4: Array<(err: unknown) => void> = [];
      const resolvers4: Array<(vals: string[]) => void> = [];
      const staleScheduler = new VideoTranslationScheduler(
        async s => `single:${s}`,
        {
          translateBatch: (sources, signal) => new Promise<string[]>((resolve, reject) => {
            batchCalls4.push({sources, signal});
            resolvers4.push(resolve);
            rejectors4.push(reject);
          }),
          batchCoalesceMs: 0,
        },
      );
      const old1 = staleScheduler.request('old-1', true);
      const old2 = staleScheduler.request('old-2', true);
      const okay = staleScheduler.request('Okay', true);
      await Promise.resolve();
      await Promise.resolve();
      // Promote Okay? First keep Okay as priority=0 while old-1 & old-2 are dropped (2/3 stale -> strict majority!)
      staleScheduler.request('Okay', false);
      staleScheduler.abortPrefetchesNotIn(new Set(['Okay']));
      staleScheduler.request('Okay', false);
      expect(batchCalls4[0]!.signal.aborted).toBe(true);
      rejectors4[0]!(new Error('aborted stale batch'));
      await expect(old1).rejects.toMatchObject({name: 'AbortError'});
      await expect(old2).rejects.toMatchObject({name: 'AbortError'});
      await vi.advanceTimersByTimeAsync(10);
      await expect(okay).resolves.toBe('single:Okay');

      // Surviving prefetch in majority-stale batch stays batch-eligible and coalesces with newly queued cues
      const staleCoalesced: string[][] = [];
      let rejectStaleBatch!: (err: unknown) => void;
      const staleBatchScheduler = new VideoTranslationScheduler(
        async s => `single:${s}`,
        {
          translateBatch: (sources, signal) => {
            staleCoalesced.push(sources);
            if (staleCoalesced.length === 1) {
              return new Promise<string[]>((_resolve, reject) => {
                rejectStaleBatch = reject;
                signal.addEventListener('abort', () => undefined, {once: true});
              });
            }
            return Promise.resolve(sources.map(s => `B:${s}`));
          },
          batchCoalesceMs: 50,
        },
      );
      const b1 = staleBatchScheduler.request('stale-a', true);
      const b2 = staleBatchScheduler.request('stale-b', true);
      const bKeep = staleBatchScheduler.request('Okay-keep', true);
      await vi.advanceTimersByTimeAsync(50);
      staleBatchScheduler.abortPrefetchesNotIn(new Set(['Okay-keep']));
      rejectStaleBatch(new Error('cancelled stale batch'));
      const bNew = staleBatchScheduler.request('fresh-new', true);
      await expect(b1).rejects.toMatchObject({name: 'AbortError'});
      await expect(b2).rejects.toMatchObject({name: 'AbortError'});
      await vi.advanceTimersByTimeAsync(60);
      expect(staleCoalesced[1]).toEqual(['Okay-keep', 'fresh-new']);
      await expect(Promise.all([bKeep, bNew])).resolves.toEqual(['B:Okay-keep', 'B:fresh-new']);
    } finally {
      vi.useRealTimers();
    }
  });
});
