/**
 * @file tests/batchQueueBackpressure.test.ts
 * 验证 requestScheduler.getNextDispatchEtaMs、batchPolicy 纯策略（输出超长识别/二分拆批/背压保持/限流冷却追踪）、错误元数据跨 runtime 透传及各 AI provider 截断标记。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {
    createTranslationRequestScheduler,
    type TranslationRequestSchedulerConfig,
} from '@/src/services/translation/requestScheduler';
import {
    createDispatchBackpressureTracker,
    isOutputLengthLimitError,
    isRateLimitSignal,
    resolveBackpressureHold,
    splitBatchForOutputLimit,
} from '@/src/services/translation/batchPolicy';
import {
    serializeTranslationError,
    TranslationRequestError,
    unwrapTranslationResponse,
} from '@/src/services/translation/errors';
import {TRANSLATION_COMPACT_BATCH} from '@/src/services/translation/types';
import {attachTranslationProviderConfig, createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import deepseek from '@/src/providers/translation/deepseek';
import gemini from '@/src/providers/translation/gemini';
import zhipu from '@/src/providers/translation/zhipu';
import {translateWithOpenAICompatibleAiSdk} from '@/src/providers/translation/ai-sdk/openai-compatible';

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return {promise, resolve};
}

async function flushMicrotasks(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
}

describe('requestScheduler.getNextDispatchEtaMs', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(10_000);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('空闲返回 0，并发占满返回 Infinity，热更新服务级限额后立即按新配额重算（支持字符串与对象身份）', async () => {
        const config: TranslationRequestSchedulerConfig = {
            maxConcurrentTranslations: 2,
            translationRequestsPerSecond: 0,
            translationRequestsPerMinute: 0,
        };
        const scheduler = createTranslationRequestScheduler(() => config);
        expect(scheduler.getNextDispatchEtaMs()).toBe(0);
        expect(scheduler.getNextDispatchEtaMs('openai')).toBe(0);

        const blockers = [deferred<void>(), deferred<void>()];
        const jobs = blockers.map((blocker) => scheduler.schedule(() => blocker.promise, {
            identity: {service: 'openai'},
        }));
        expect(scheduler.getNextDispatchEtaMs({service: 'openai'})).toBe(Number.POSITIVE_INFINITY);

        config.serviceRequestLimits = {
            openai: {
                enabled: true,
                limits: {maxConcurrentTranslations: 3, translationRequestsPerSecond: 0, translationRequestsPerMinute: 0},
            },
        };
        expect(scheduler.getNextDispatchEtaMs('openai')).toBe(0);

        blockers.forEach((blocker) => blocker.resolve());
        await Promise.all(jobs);
    });

    it('跳过已滑出 1 秒窗口但仍在 60 秒保留期内的启动记录', async () => {
        const config: TranslationRequestSchedulerConfig = {
            maxConcurrentTranslations: 10,
            translationRequestsPerSecond: 1,
            translationRequestsPerMinute: 10,
        };
        const scheduler = createTranslationRequestScheduler(() => config);
        await scheduler.schedule(async () => 'ok', {identity: {service: 'openai'}});
        await flushMicrotasks();

        // 1.5 秒后该启动点已滑出 1 秒窗口但仍被 60 秒窗口保留，应跳过并返回 0。
        vi.setSystemTime(11_500);
        expect(scheduler.getNextDispatchEtaMs({service: 'openai'})).toBe(0);
    });

    it('按滑动窗口计算每秒限速等待，并计入同 bucket 排队积压（忽略取消槽位、非计速与其他 bucket 的等待项）', async () => {
        const config: TranslationRequestSchedulerConfig = {
            maxConcurrentTranslations: 10,
            translationRequestsPerSecond: 2,
            translationRequestsPerMinute: 0,
            serviceRequestLimits: {
                other: {
                    enabled: true,
                    limits: {maxConcurrentTranslations: 1, translationRequestsPerSecond: 1, translationRequestsPerMinute: 0},
                },
            },
        };
        const scheduler = createTranslationRequestScheduler(() => config);
        const openai = {service: 'openai'};

        const job1 = scheduler.schedule(async () => '1', {identity: openai});
        vi.setSystemTime(10_300);
        const job2 = scheduler.schedule(async () => '2', {identity: openai});
        await Promise.all([job1, job2]);
        await flushMicrotasks();

        // 窗口内有 2 个启动点（10_000、10_300），无排队：等最早启动点滑出 1 秒窗口。
        vi.setSystemTime(10_400);
        expect(scheduler.getNextDispatchEtaMs(openai)).toBe(600);

        const cancel = new AbortController();
        const qa = scheduler.schedule(async () => 'qa', {identity: openai});
        const qb = scheduler.schedule(async () => 'qb', {identity: openai, countRate: false});
        const qc = scheduler.schedule(async () => 'qc', {identity: openai, signal: cancel.signal});
        const qd = scheduler.schedule(async () => 'qd', {identity: openai});
        const otherBlocker = deferred<void>();
        const o1 = scheduler.schedule(() => otherBlocker.promise, {identity: {service: 'other'}});
        const o2 = scheduler.schedule(async () => 'o2', {identity: {service: 'other'}});
        const cancelled = qc.catch((error: unknown) => error);
        cancel.abort();
        expect(await cancelled).toMatchObject({name: 'AbortError'});

        // 有效排队 qa、qd（qb 不计速、qc 已取消、o2 属于其他 bucket）：1 个窗口基础等待 600ms + 额外 1 个窗口。
        expect(scheduler.getNextDispatchEtaMs(openai)).toBe(1_600);
        expect(scheduler.getNextDispatchEtaMs('other')).toBe(Number.POSITIVE_INFINITY);

        otherBlocker.resolve();
        await vi.advanceTimersByTimeAsync(5_000);
        await Promise.all([qa, qb, qd, o1, o2]);
    });

    it('按每分钟窗口计算等待，窗口滑出后恢复为 0', async () => {
        const scheduler = createTranslationRequestScheduler(() => ({
            maxConcurrentTranslations: 10,
            translationRequestsPerSecond: 0,
            translationRequestsPerMinute: 2,
        }));
        const identity = {service: 'openai'};
        await scheduler.schedule(async () => '1', {identity});
        vi.setSystemTime(10_500);
        await scheduler.schedule(async () => '2', {identity});
        await flushMicrotasks();

        expect(scheduler.getNextDispatchEtaMs(identity)).toBe(59_500);
        vi.setSystemTime(69_999);
        expect(scheduler.getNextDispatchEtaMs(identity)).toBe(1);
        vi.setSystemTime(70_000);
        expect(scheduler.getNextDispatchEtaMs(identity)).toBe(0);
    });

    it('反映 429 冷却剩余时间（含冷却期排队积压）并在 429 冷却后探测请求在途时返回 Infinity', async () => {
        const scheduler = createTranslationRequestScheduler(() => ({
            maxConcurrentTranslations: 4,
            translationRequestsPerSecond: 1,
            translationRequestsPerMinute: 0,
        }));
        const identity = {service: 'openai', quotaScope: 'scope-429'};
        scheduler.observeResponse(identity, {status: 429, headers: new Headers({'retry-after': '5'})});
        expect(scheduler.getNextDispatchEtaMs(identity)).toBe(5_000);

        const queued = scheduler.schedule(async () => 'after-cooldown', {identity});
        expect(scheduler.getNextDispatchEtaMs(identity)).toBe(5_000);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(queued).resolves.toBe('after-cooldown');
    });

    it('冷却到期后未探测时为 0，探测请求在途为 Infinity，探测成功后恢复为 0', async () => {
        const scheduler = createTranslationRequestScheduler(() => ({
            maxConcurrentTranslations: 4,
            translationRequestsPerSecond: 0,
            translationRequestsPerMinute: 0,
        }));
        const identity = {service: 'openai', quotaScope: 'scope-probe'};
        scheduler.observeResponse(identity, {status: 429, headers: new Headers({'retry-after': '2'})});
        vi.setSystemTime(12_000);
        expect(scheduler.getNextDispatchEtaMs(identity)).toBe(0);

        const probeBlocker = deferred<string>();
        const probe = scheduler.schedule(() => probeBlocker.promise, {identity});
        expect(scheduler.getNextDispatchEtaMs(identity)).toBe(Number.POSITIVE_INFINITY);
        probeBlocker.resolve('ok');
        await probe;
        await flushMicrotasks();
        expect(scheduler.getNextDispatchEtaMs(identity)).toBe(0);
    });
});

describe('batchPolicy 纯策略', () => {
    it('识别各类模型输出截断标志、finish_reason、code、文案与 cause 链，忽略普通异常', () => {
        expect(isOutputLengthLimitError(null)).toBe(false);
        expect(isOutputLengthLimitError(undefined)).toBe(false);
        expect(isOutputLengthLimitError(42)).toBe(false);
        expect(isOutputLengthLimitError('regular error')).toBe(false);
        expect(isOutputLengthLimitError('Stopped because finish_reason: length')).toBe(true);
        expect(isOutputLengthLimitError({outputLengthExceeded: true})).toBe(true);
        expect(isOutputLengthLimitError({finishReason: 'MAX_TOKENS'})).toBe(true);
        expect(isOutputLengthLimitError({finish_reason: 'length'})).toBe(true);
        expect(isOutputLengthLimitError({stop_reason: 'max_tokens'})).toBe(true);
        expect(isOutputLengthLimitError({incompleteReason: 'max_output_tokens'})).toBe(true);
        expect(isOutputLengthLimitError({finishReason: 'stop', code: 'OTHER', message: 'fine'})).toBe(false);
        expect(isOutputLengthLimitError({code: 'OUTPUT_LENGTH_EXCEEDED'})).toBe(true);
        expect(isOutputLengthLimitError({code: 'max_tokens'})).toBe(true);
        expect(isOutputLengthLimitError(new Error('Output was truncated due to length limit'))).toBe(true);
        expect(isOutputLengthLimitError(new Error('批量输出被截断'))).toBe(true);
        expect(isOutputLengthLimitError(new Error('outer', {cause: {finish_reason: 'length'}}))).toBe(true);
        expect(isOutputLengthLimitError(new Error('outer', {cause: 'max_tokens reached'}))).toBe(true);
        expect(isOutputLengthLimitError(new Error('network failure'))).toBe(false);
        expect(isOutputLengthLimitError({cause: {cause: {cause: {cause: {outputLengthExceeded: true}}}}})).toBe(false);
    });

    it('按字符权重二分批次，保持顺序且最小权重为 1', () => {
        expect(splitBatchForOutputLimit(['a'], () => 1)).toEqual([['a'], []]);
        expect(splitBatchForOutputLimit<string>([], () => 1)).toEqual([[], []]);
        expect(splitBatchForOutputLimit(['a', 'b', 'c', 'd'], () => 4)).toEqual([['a', 'b'], ['c', 'd']]);
        expect(splitBatchForOutputLimit(['a', 'b', 'c'], () => 1)).toEqual([['a'], ['b', 'c']]);
        expect(splitBatchForOutputLimit([100, 1, 1, 1], (weight) => weight)).toEqual([[100], [1, 1, 1]]);
        expect(splitBatchForOutputLimit(['x', 'y'], () => 0)).toEqual([['x'], ['y']]);
    });

    it('背压保持决策：空闲按常规延迟，背压期延后（受单次与总保持上限约束），NaN/负 ETA 视为空闲', () => {
        const base = {batchDelayMs: 32, maxBackpressureDelayMs: 1_000, maxHoldMs: 8_000};
        // 尚未到常规延迟且下游空闲：继续等常规延迟剩余时间。
        expect(resolveBackpressureHold({...base, etaMs: 0, ageMs: 10})).toEqual({hold: true, waitMs: 22});
        // 到期且空闲：冲刷。
        expect(resolveBackpressureHold({...base, etaMs: 0, ageMs: 32})).toEqual({hold: false, waitMs: 0});
        expect(resolveBackpressureHold({...base, etaMs: Number.NaN, ageMs: 40})).toEqual({hold: false, waitMs: 0});
        expect(resolveBackpressureHold({...base, etaMs: -5, ageMs: 40})).toEqual({hold: false, waitMs: 0});
        // 背压：等待 ETA，但单次不超过 maxBackpressureDelayMs。
        expect(resolveBackpressureHold({...base, etaMs: 600, ageMs: 40})).toEqual({hold: true, waitMs: 600});
        expect(resolveBackpressureHold({...base, etaMs: 5_000, ageMs: 40})).toEqual({hold: true, waitMs: 1_000});
        expect(resolveBackpressureHold({...base, etaMs: Number.POSITIVE_INFINITY, ageMs: 40})).toEqual({hold: true, waitMs: 1_000});
        // 接近总保持上限：只再等剩余时间；超过上限：强制冲刷。
        expect(resolveBackpressureHold({...base, etaMs: 5_000, ageMs: 7_800})).toEqual({hold: true, waitMs: 200});
        expect(resolveBackpressureHold({...base, etaMs: 5_000, ageMs: 8_000})).toEqual({hold: false, waitMs: 0});
        // 尚未到常规延迟且处于背压：等待取常规延迟剩余与背压的较大者。
        expect(resolveBackpressureHold({...base, etaMs: 10, ageMs: 0})).toEqual({hold: true, waitMs: 32});
    });

    it('限流信号仅识别 429、rate-limit 类型与带 Retry-After 的 503', () => {
        expect(isRateLimitSignal(null)).toBe(false);
        expect(isRateLimitSignal('429')).toBe(false);
        expect(isRateLimitSignal({kind: 'rate-limit'})).toBe(true);
        expect(isRateLimitSignal({statusCode: 429})).toBe(true);
        expect(isRateLimitSignal({statusCode: 503, retryAfterMs: 3_000})).toBe(true);
        expect(isRateLimitSignal({statusCode: 503})).toBe(false);
        expect(isRateLimitSignal({statusCode: 503, retryAfterMs: 0})).toBe(false);
        expect(isRateLimitSignal({statusCode: 503, retryAfterMs: Number.NaN})).toBe(false);
        expect(isRateLimitSignal({statusCode: 500, retryAfterMs: 1_000})).toBe(false);
    });

    it('限流冷却追踪：Retry-After 优先、默认指数退避、冷却内不重复加级、成功清除、过期回收与有界容量', () => {
        let now = 1_000;
        const tracker = createDispatchBackpressureTracker(() => now);
        expect(tracker.getNextDispatchEtaMs('k')).toBe(0);

        // 非限流错误被忽略。
        tracker.observeFailure('k', new Error('HTTP 500'));
        expect(tracker.getNextDispatchEtaMs('k')).toBe(0);

        // 首次限流默认 2 秒；冷却内重复限流不加级但不会缩短；到期后再次限流加级为 4 秒。
        tracker.observeFailure('k', {kind: 'rate-limit'});
        expect(tracker.getNextDispatchEtaMs('k')).toBe(2_000);
        now = 1_500;
        tracker.observeFailure('k', {statusCode: 429});
        expect(tracker.getNextDispatchEtaMs('k')).toBe(2_000);
        now = 3_500;
        expect(tracker.getNextDispatchEtaMs('k')).toBe(0);
        tracker.observeFailure('k', {statusCode: 429});
        expect(tracker.getNextDispatchEtaMs('k')).toBe(4_000);

        // 显式 Retry-After 优先，非法值回退默认退避；成功立即清除。
        tracker.observeSuccess('k');
        expect(tracker.getNextDispatchEtaMs('k')).toBe(0);
        tracker.observeFailure('k', {statusCode: 429, retryAfterMs: 750});
        expect(tracker.getNextDispatchEtaMs('k')).toBe(750);
        tracker.observeSuccess('k');
        for (const invalid of [Number.NaN, -1, '3000']) {
            tracker.observeFailure('k', {statusCode: 429, retryAfterMs: invalid});
            expect(tracker.getNextDispatchEtaMs('k')).toBe(2_000);
            tracker.observeSuccess('k');
        }

        // 指数退避上限 60 秒。
        const capped = createDispatchBackpressureTracker(() => now);
        for (let index = 0; index < 8; index += 1) {
            capped.observeFailure('cap', {statusCode: 429});
            now += capped.getNextDispatchEtaMs('cap');
        }
        capped.observeFailure('cap', {statusCode: 429});
        expect(capped.getNextDispatchEtaMs('cap')).toBe(60_000);

        // 冷却结束后一分钟内保留加级记忆，超过恢复窗口后回收。
        const recover = createDispatchBackpressureTracker(() => now);
        recover.observeFailure('r', {statusCode: 429, retryAfterMs: 1_000});
        now += 1_001;
        expect(recover.getNextDispatchEtaMs('r')).toBe(0);
        recover.observeFailure('r', {statusCode: 429});
        expect(recover.getNextDispatchEtaMs('r')).toBe(4_000);
        now += 4_000 + 60_001;
        expect(recover.getNextDispatchEtaMs('r')).toBe(0);
        recover.observeFailure('r', {statusCode: 429});
        expect(recover.getNextDispatchEtaMs('r')).toBe(2_000);

        // 条目总数有界：超过 32 个 key 时淘汰最久未更新者。
        const bounded = createDispatchBackpressureTracker(() => now);
        for (let index = 0; index < 33; index += 1) bounded.observeFailure(`key-${index}`, {statusCode: 429});
        expect(bounded.getNextDispatchEtaMs('key-0')).toBe(0);
        expect(bounded.getNextDispatchEtaMs('key-32')).toBe(2_000);
    });

    it('缺省使用系统时钟创建追踪器', () => {
        const tracker = createDispatchBackpressureTracker();
        tracker.observeFailure('real-clock', {statusCode: 429, retryAfterMs: 60_000});
        expect(tracker.getNextDispatchEtaMs('real-clock')).toBeGreaterThan(0);
    });
});

describe('errors.ts 保留输出超长元数据', () => {
    it('serializeTranslationError 与 TranslationRequestError 按需透传 outputLengthExceeded 与 finishReason', () => {
        const serialized = serializeTranslationError({
            message: '批量翻译返回格式异常',
            kind: 'response',
            retryable: false,
            code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
            statusCode: 200,
            outputLengthExceeded: true,
            finishReason: 'max_tokens',
        });
        expect(serialized).toMatchObject({outputLengthExceeded: true, finishReason: 'max_tokens'});
        const restored = (() => {
            try {
                return unwrapTranslationResponse(serialized);
            } catch (error) {
                return error;
            }
        })();
        expect(restored).toBeInstanceOf(TranslationRequestError);
        expect(isOutputLengthLimitError(restored)).toBe(true);
        expect((restored as TranslationRequestError).finishReason).toBe('max_tokens');

        const plain = serializeTranslationError(new Error('plain failure'));
        expect(plain).not.toHaveProperty('outputLengthExceeded');
        expect(plain).not.toHaveProperty('finishReason');
        const plainRestored = new TranslationRequestError(plain);
        expect(plainRestored.outputLengthExceeded).toBeUndefined();
        expect(plainRestored.finishReason).toBeUndefined();
    });
});

describe('各 AI Provider 截断错误统一标记 outputLengthExceeded 与 finishReason', () => {
    afterEach(() => setRuntimeFetch());

    it('DeepSeek Responses、Gemini、智谱与 OpenAI 兼容截断错误均可被 isOutputLengthLimitError 识别', async () => {
        const defaults = new Config();
        const base = createTranslationProviderConfigSnapshot(Object.assign(new Config(), {
            from: 'en',
            to: 'zh-Hans',
            token: {
                ...defaults.token,
                [services.deepseek]: 'sk-ds',
                [services.gemini]: 'AIza-gem',
                [services.zhipu]: 'id.secret',
                [services.openai]: 'sk-oai',
            },
            model: {
                ...defaults.model,
                [services.deepseek]: 'deepseek-chat',
                [services.gemini]: 'gemini-2.5-flash',
                [services.zhipu]: 'glm-4.6-flash',
                [services.openai]: 'gpt-5.6-luna',
            },
        }));
        const compact = Object.freeze({...base, [TRANSLATION_COMPACT_BATCH]: true as const});
        const compactResponses = Object.freeze({...compact, deepseekApiType: 'responses' as const});
        const normalResponses = Object.freeze({...base, deepseekApiType: 'responses' as const});
        const json = (body: unknown) => new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
        const request = (service: string, origin: string) => ({
            origin, serviceOverride: service, sourceLanguage: 'en', targetLanguage: 'zh-Hans', requestTimeoutMs: 5_000,
        });

        const incomplete = {
            status: 'incomplete',
            incomplete_details: {reason: 'max_output_tokens'},
            output: [{type: 'message', status: 'incomplete', content: [{type: 'output_text', text: '部分'}]}],
        };
        setRuntimeFetch(async () => json(incomplete));
        const dsCompact = await deepseek(attachTranslationProviderConfig(request(services.deepseek, '[[0,"Hello"]]'), compactResponses)).catch(err => err);
        expect(dsCompact).toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', outputLengthExceeded: true, finishReason: 'max_output_tokens'});
        expect(isOutputLengthLimitError(dsCompact)).toBe(true);

        const dsSingle = await deepseek(attachTranslationProviderConfig(request(services.deepseek, 'Hello'), normalResponses)).catch(err => err);
        expect(dsSingle).toMatchObject({kind: 'response', retryable: false, outputLengthExceeded: true, finishReason: 'max_output_tokens'});
        expect(dsSingle.code).toBeUndefined();

        // 其他未完成原因不被误判为输出超长。
        setRuntimeFetch(async () => json({...incomplete, incomplete_details: {reason: 'content_filter'}}));
        const dsFiltered = await deepseek(attachTranslationProviderConfig(request(services.deepseek, 'Hello'), normalResponses)).catch(err => err);
        expect(dsFiltered.outputLengthExceeded).toBeUndefined();
        expect(isOutputLengthLimitError(dsFiltered)).toBe(false);

        setRuntimeFetch(async () => json({candidates: [{content: {parts: [{text: '[[0,"部分'}]}, finishReason: 'MAX_TOKENS'}]}));
        const gemErr = await gemini(attachTranslationProviderConfig(request(services.gemini, '[[0,"Hello"]]'), compact)).catch(err => err);
        expect(gemErr).toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', outputLengthExceeded: true, finishReason: 'MAX_TOKENS'});
        expect(isOutputLengthLimitError(gemErr)).toBe(true);

        setRuntimeFetch(async () => json({choices: [{message: {content: '[[0,"部分'}, finish_reason: 'length'}]}));
        const zhipuErr = await zhipu(attachTranslationProviderConfig(request(services.zhipu, '[[0,"Hello"]]'), compact)).catch(err => err);
        expect(zhipuErr).toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', outputLengthExceeded: true, finishReason: 'length'});
        expect(isOutputLengthLimitError(zhipuErr)).toBe(true);

        setRuntimeFetch(async () => json({choices: [{message: {role: 'assistant', content: '[[0,"部分'}, finish_reason: 'length'}]}));
        const oaiErr = await translateWithOpenAICompatibleAiSdk(attachTranslationProviderConfig(request(services.openai, '[[0,"Hello"]]'), compact)).catch(err => err);
        expect(oaiErr).toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', outputLengthExceeded: true, finishReason: 'length'});
        expect(isOutputLengthLimitError(oaiErr)).toBe(true);

        // 内容过滤等不可用输出不带截断标记。
        setRuntimeFetch(async () => json({choices: [{message: {role: 'assistant', content: 'x'}, finish_reason: 'content_filter'}]}));
        const filtered = await translateWithOpenAICompatibleAiSdk(attachTranslationProviderConfig(request(services.openai, '[[0,"Hello"]]'), compact)).catch(err => err);
        expect(filtered.outputLengthExceeded).toBeUndefined();
        expect(isOutputLengthLimitError(filtered)).toBe(false);
    });
});
