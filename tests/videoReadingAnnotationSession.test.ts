import {describe, expect, it, vi} from 'vitest';
import {
  DEFAULT_READING_CACHE_MAX_CHARACTERS,
  DEFAULT_READING_CACHE_MAX_ENTRIES,
  VideoReadingAnnotationSession,
  type VideoReadingAnnotator,
  type VideoReadingAnnotation,
} from '@/src/features/video-subtitle/content/readingAnnotationSession';
import type {ReadingAnnotationBatchItemOutcome, ReadingAnnotationInput} from '@/src/core/messaging/readingAnnotation';
import {normalizeVideoSubtitleAppearance} from '@/src/core/config/videoSubtitleAppearance';

const result = (text: string, language = 'ja'): VideoReadingAnnotation => ({text, language, scheme: 'hepburn'});
const flush = async () => { for (let index = 0; index < 6; index += 1) await Promise.resolve(); };
const deferred = () => {
  let resolve!: (value: VideoReadingAnnotation | null) => void, reject!: (error?: unknown) => void;
  return {promise: new Promise<VideoReadingAnnotation | null>((yes, no) => { resolve = yes; reject = no; }),
    resolve: (value: VideoReadingAnnotation | null) => resolve(value), reject: (error?: unknown) => reject(error)};
};

describe('视频读音标注会话', () => {
  it.each([false, true])('同句重复请求保留当前或预取归属，不重复运行引擎（prefetch=%s）', async prefetch => {
    const pending = deferred(), annotate = vi.fn(() => pending.promise), session = new VideoReadingAnnotationSession(annotate);
    const first = session.request('same', 'ja', prefetch); await flush();
    expect(session.request(' same ', 'JA', prefetch)).toBe(first); expect(annotate).toHaveBeenCalledOnce();
    pending.resolve(result('same')); await expect(first).resolves.toEqual(result('same')); session.destroy();
  });
  it('读音偏好默认关闭，只接受显式布尔值且独立于逐字高亮', () => {
    expect(normalizeVideoSubtitleAppearance(undefined).readingAnnotation).toBe(false);
    expect(normalizeVideoSubtitleAppearance({readingAnnotation: 'true'}).readingAnnotation).toBe(false);
    expect(normalizeVideoSubtitleAppearance({readingAnnotation: true, karaoke: false})).toMatchObject({readingAnnotation: true, karaoke: false});
  });

  it('规范化同文同语言，缓存无需标注结果，区分语言且不调用空输入或过长输入', async () => {
    const annotate = vi.fn(async (text: string, language: string) => text === 'none' ? null : result(text, language));
    const session = new VideoReadingAnnotationSession(annotate);
    await expect(session.request('', 'ja')).resolves.toBeNull();
    await expect(session.request('text', ' ')).resolves.toBeNull();
    await expect(session.request('a'.repeat(3001), 'ja')).resolves.toBeNull();
    expect(session.peek('none', 'ja')).toBeUndefined();
    await expect(session.request('none', 'ja')).resolves.toBeNull();
    expect(session.peek('none', 'ja')).toBeNull();
    await session.request(' none ', 'ja');
    await expect(session.request(' おはよう\n 世界 ', ' JA_JP ')).resolves.toEqual(result('おはよう 世界', 'ja-jp'));
    await expect(session.request('おはよう 世界', 'zh')).resolves.toEqual(result('おはよう 世界', 'zh'));
    expect(annotate).toHaveBeenCalledTimes(3);
    expect(session.revision).toBe(3);
  });

  it('同句在途合并，已经开始的预取提升为当前句后不会重复运行或阻塞下一句', async () => {
    const pending = deferred();
    const annotate = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(result('next'));
    const session = new VideoReadingAnnotationSession(annotate);
    const first = session.request('same', 'ja', true); await flush();
    const second = session.request(' same ', 'JA');
    expect(second).toBe(first);
    pending.resolve(result('same')); await first;
    await expect(session.request('next', 'ja')).resolves.toEqual(result('next'));
    expect(annotate).toHaveBeenCalledTimes(2);
  });

  it('最新当前句中止旧句，不合作引擎的迟到结果不能覆盖新任务或缓存', async () => {
    const old = deferred(), fresh = deferred();
    const annotate = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const session = new VideoReadingAnnotationSession(annotate);
    const a = session.request('a', 'ja'); const aRejected = expect(a).rejects.toMatchObject({name: 'AbortError'}); await flush();
    const b = session.request('b', 'ja'); await aRejected; await flush();
    expect(annotate.mock.calls[0][2].aborted).toBe(true);
    old.resolve(result('late')); await flush();
    expect(session.peek('a', 'ja')).toBeUndefined();
    fresh.resolve(result('b')); await expect(b).resolves.toEqual(result('b'));
    expect(session.peek('b', 'ja')).toEqual(result('b'));
  });

  it('当前缓存命中也中止旧任务，取消后保留成功缓存且clear清空', async () => {
    const annotate = vi.fn().mockResolvedValueOnce(result('saved')).mockImplementation(() => new Promise(() => undefined));
    const session = new VideoReadingAnnotationSession(annotate);
    await session.request('saved', 'ja');
    const pending = session.request('pending', 'ja'); const rejected = expect(pending).rejects.toMatchObject({name: 'AbortError'}); await flush();
    await expect(session.request('saved', 'ja')).resolves.toEqual(result('saved'));
    await rejected;
    session.cancelPending(); expect(session.peek('saved', 'ja')).toEqual(result('saved'));
    session.clear(); expect(session.peek('saved', 'ja')).toBeUndefined(); expect(session.revision).toBe(2);
    session.clear(); expect(session.revision).toBe(2);
  });

  it('排队预取提升当前优先级，中止旧在途预取并只保留四个排队预取', async () => {
    const running = deferred();
    const annotate = vi.fn().mockReturnValueOnce(running.promise).mockImplementation(async (text: string) => result(text));
    const session = new VideoReadingAnnotationSession(annotate);
    const active = session.request('active', 'ja', true); const activeRejected = expect(active).rejects.toMatchObject({name: 'AbortError'}); await flush();
    const obsolete = session.request('obsolete', 'ja', true); const obsoleteRejected = expect(obsolete).rejects.toMatchObject({name: 'AbortError'});
    const queued = ['q1', 'q2', 'q3', 'q4'].map(text => session.request(text, 'ja', true));
    await obsoleteRejected;
    expect(session.request('q3', 'ja')).toBe(queued[2]);
    await activeRejected; await Promise.all(queued);
    expect(annotate.mock.calls.map(call => call[0])).toEqual(['active', 'q3', 'q1', 'q2', 'q4']);
    running.reject(new Error('late')); await flush();
  });

  it('播放窗口丢弃过期预取但不取消当前句，并跳过同轮就失效的昂贵引擎调用', async () => {
    const annotate = vi.fn(async (text: string) => result(text));
    const session = new VideoReadingAnnotationSession(annotate);
    const obsolete = session.request('old', 'ja', true); const rejected = expect(obsolete).rejects.toMatchObject({name: 'AbortError'});
    const current = session.request('current', 'ja');
    const kept = session.request('kept', 'ja', true);
    const removed = session.request('removed', 'ja', true); const removedRejected = expect(removed).rejects.toMatchObject({name: 'AbortError'});
    session.retainPrefetches([{text: ' kept ', language: 'JA'}]);
    await rejected; await removedRejected; await Promise.all([current, kept]);
    expect(annotate.mock.calls.map(call => call[0])).toEqual(['current', 'kept']);
  });

  it('clear使相同输入的旧响应失效，destroy永久拒绝新请求并清空缓存', async () => {
    const old = deferred(), next = deferred();
    const annotate = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const session = new VideoReadingAnnotationSession(annotate);
    const first = session.request('same', 'ja'); const rejected = expect(first).rejects.toMatchObject({name: 'AbortError'}); await flush();
    session.clear(); await rejected;
    const second = session.request('same', 'ja'); await flush();
    old.resolve(result('old')); await flush(); expect(session.peek('same', 'ja')).toBeUndefined();
    next.resolve(result('new')); await second;
    session.destroy(); session.destroy();
    expect(session.peek('same', 'ja')).toBeUndefined();
    await expect(session.request('same', 'ja')).rejects.toMatchObject({name: 'AbortError'});
  });

  it('引擎抛错与无值拒绝均原样失败，失败不进入缓存且下一次可以重试', async () => {
    const annotate = vi.fn().mockRejectedValueOnce(new Error('failed')).mockRejectedValueOnce(undefined).mockResolvedValue(result('ok'));
    const session = new VideoReadingAnnotationSession(annotate);
    await expect(session.request('same', 'ja')).rejects.toThrow('failed');
    await expect(session.request('same', 'ja')).rejects.toBeUndefined();
    expect(session.peek('same', 'ja')).toBeUndefined();
    await expect(session.request('same', 'ja')).resolves.toEqual(result('ok'));
  });

  it('默认 LRU 容量扩至 1000 条 / 256000 字符且达到上限后才淘汰最旧条目', async () => {
    expect(DEFAULT_READING_CACHE_MAX_ENTRIES).toBe(1_000);
    expect(DEFAULT_READING_CACHE_MAX_CHARACTERS).toBe(256_000);
    const annotate = vi.fn(async (text: string) => result(text));
    const session = new VideoReadingAnnotationSession(annotate);
    for (let i = 0; i < 1_000; i += 1) {
      await session.request(`s${i}`, 'ja');
    }
    expect(session.peek('s0', 'ja')).toEqual(result('s0'));
    await session.request('s1000', 'ja');
    expect(session.peek('s1', 'ja')).toBeUndefined();
    expect(session.peek('s0', 'ja')).toEqual(result('s0'));
    expect(session.peek('s1000', 'ja')).toEqual(result('s1000'));
    session.destroy();
  });

  it('batchAnnotate 合并同轮预取、保留条目级错误隔离、单条退回 annotate 并尊重取消与当前句优先级', async () => {
    const annotate = vi.fn<VideoReadingAnnotator>(async (text: string) => result(`S:${text}`));
    const batchAnnotate = vi.fn(async (items: readonly ReadingAnnotationInput[], _signal: AbortSignal): Promise<ReadingAnnotationBatchItemOutcome[]> => [
      {ok: true, result: result(`B:${items[0]!.text}`)},
      {ok: true, result: null},
      {ok: false, error: 'item failed'},
      {ok: false, error: ''},
    ]);
    const session = new VideoReadingAnnotationSession(annotate, {batchAnnotate});

    // 同轮 4 条预取合并为 1 次批量调用，各条独立成功/空/失败且失败不入缓存。
    const batchPromises = [
      session.request('p1', 'ja', true),
      session.request('p2', 'ja', true),
      session.request('p3', 'ja', true),
      session.request('p4', 'ja', true),
    ];
    const [r1, r2, r3, r4] = await Promise.allSettled(batchPromises);
    expect(batchAnnotate).toHaveBeenCalledTimes(1);
    expect(annotate).not.toHaveBeenCalled();
    expect(r1).toEqual({status: 'fulfilled', value: result('B:p1')});
    expect(r2).toEqual({status: 'fulfilled', value: null});
    expect(r3).toMatchObject({status: 'rejected', reason: {message: 'item failed'}});
    expect(r4).toMatchObject({status: 'rejected', reason: {message: '读音暂不可用'}});
    expect(session.peek('p3', 'ja')).toBeUndefined();

    // 仅 1 条预取时走单条 annotate。
    await expect(session.request('only', 'ja', true)).resolves.toEqual(result('S:only'));
    expect(annotate).toHaveBeenCalledOnce();
    expect(batchAnnotate).toHaveBeenCalledTimes(1);

    // 同轮预取后立即来当前句时，当前句优先于预取批次执行；微任务看到 activeJobs 非空后退出，并在完成后派发剩余预取。
    const curDeferred = deferred();
    annotate.mockReturnValueOnce(curDeferred.promise);
    batchAnnotate.mockResolvedValueOnce([{ok: true, result: result('B:x1')}, {ok: true, result: result('B:x2')}]);
    const px1 = session.request('x1', 'ja', true);
    const px2 = session.request('x2', 'ja', true);
    const cur = session.request('cur', 'ja', false);
    await flush();
    expect(annotate).toHaveBeenCalledTimes(2);
    expect(batchAnnotate).toHaveBeenCalledTimes(1);
    curDeferred.resolve(result('S:cur'));
    await expect(cur).resolves.toEqual(result('S:cur'));
    await expect(Promise.all([px1, px2])).resolves.toEqual([result('B:x1'), result('B:x2')]);
    expect(batchAnnotate).toHaveBeenCalledTimes(2);

    // 在途批次中 retainPrefetches 剔除部分项不中止整批；提升在途项为当前句保留批次继续完成；剔除最后一项才中止。
    let resolveBatch!: (value: ReadingAnnotationBatchItemOutcome[]) => void;
    let activeBatchSignal!: AbortSignal;
    batchAnnotate.mockImplementationOnce((_items, signal) => {
      activeBatchSignal = signal;
      return new Promise(resolve => { resolveBatch = resolve; });
    });
    const k1 = session.request('k1', 'ja', true);
    const k1Rejected = expect(k1).rejects.toMatchObject({name: 'AbortError'});
    const k2 = session.request('k2', 'ja', true);
    await flush();
    session.retainPrefetches([{text: 'k2', language: 'ja'}]);
    await k1Rejected;
    expect(activeBatchSignal.aborted).toBe(false);
    expect(session.request('k2', 'ja', false)).toBe(k2);
    expect(activeBatchSignal.aborted).toBe(false);
    resolveBatch([{ok: true, result: result('B:k1')}, {ok: true, result: result('B:k2')}]);
    await expect(k2).resolves.toEqual(result('B:k2'));

    // 当前句不在在途批次时取消整批；retainPrefetches 清空在途批次时也中止信号。
    let cancelSignal!: AbortSignal;
    batchAnnotate.mockImplementationOnce((_items, signal) => {
      cancelSignal = signal;
      return new Promise(() => undefined);
    });
    const z1 = session.request('z1', 'ja', true);
    const z2 = session.request('z2', 'ja', true);
    const z1Rejected = expect(z1).rejects.toMatchObject({name: 'AbortError'});
    const z2Rejected = expect(z2).rejects.toMatchObject({name: 'AbortError'});
    await flush();
    session.retainPrefetches([]);
    await z1Rejected; await z2Rejected;
    expect(cancelSignal.aborted).toBe(true);

    // 批量返回数量不匹配或直接拒绝时，所有未结算项均失败。
    batchAnnotate.mockResolvedValueOnce([{ok: true, result: result('only-one')}]);
    const mm = await Promise.allSettled([session.request('m1', 'ja', true), session.request('m2', 'ja', true)]);
    expect(mm.every(item => item.status === 'rejected')).toBe(true);
    batchAnnotate.mockRejectedValueOnce(new Error('batch boom'));
    const br = await Promise.allSettled([session.request('e1', 'ja', true), session.request('e2', 'ja', true)]);
    expect(br).toMatchObject([
      {status: 'rejected', reason: {message: 'batch boom'}},
      {status: 'rejected', reason: {message: 'batch boom'}},
    ]);

    // 预取批次在微任务前被提升为当前句时，微任务改为走 dispatchSingle。
    const promo = session.request('promo', 'ja', true);
    const promoNow = session.request('promo', 'ja', false);
    expect(promoNow).toBe(promo);
    await expect(promoNow).resolves.toEqual(result('S:promo'));

    // 预取微任务排队期间若触发 destroy，微任务安全跳过。
    const d1 = session.request('d1', 'ja', true);
    const d1Rejected = expect(d1).rejects.toMatchObject({name: 'AbortError'});
    session.destroy();
    await d1Rejected;
    await flush();
  });

  it('LRU读取保留近期条目，条数和字符量独立有界，超预算结果不留存', async () => {
    const annotate = vi.fn(async (text: string) => result(text));
    const session = new VideoReadingAnnotationSession(annotate, {maxEntries: 2});
    await session.request('a', 'ja'); await session.request('b', 'ja'); session.peek('a', 'ja'); await session.request('c', 'ja');
    expect(session.peek('a', 'ja')).toEqual(result('a')); expect(session.peek('b', 'ja')).toBeUndefined();
    const bounded = new VideoReadingAnnotationSession(annotate, {maxCharacters: 15});
    await bounded.request('a', 'ja'); await bounded.request('b', 'ja');
    expect(bounded.peek('a', 'ja')).toBeUndefined(); expect(bounded.peek('b', 'ja')).toEqual(result('b'));
    await bounded.request('too-long-to-cache', 'ja'); expect(bounded.peek('too-long-to-cache', 'ja')).toBeUndefined();
    const invalid = new VideoReadingAnnotationSession(annotate, {maxEntries: NaN, maxCharacters: 0});
    await invalid.request('a', 'ja'); expect(invalid.peek('a', 'ja')).toEqual(result('a'));
  });
});
