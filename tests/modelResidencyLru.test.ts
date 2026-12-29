/**
 * @file tests/modelResidencyLru.test.ts
 * 文件职责：验证 Offscreen 跨引擎常驻 Worker LRU 内存总闸的动态容量、活跃锁、LRU 驱逐、错误隔离与真实引擎接入。
 * 主要内容：覆盖 deviceMemory 动态容量分档（<=4GB:1、<=8GB:2、>8GB:3）、活跃推理防驱逐、LRU 空闲回收顺序、同步/异步驱逐错误隔离、重复/过期 release 幂等性、快照统计与重置，以及 local-tts 与 offscreen/runtime 的跨引擎联动驱逐。
 * 模块边界：纯内存测试，使用可控假 Worker 与内存 CacheStorage，不加载真实模型也不修改全局持久状态。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    createLocalModelResidencyCoordinator,
    estimateLocalModelEngineBytes,
    localModelIdleMs,
    localModelMemoryBudgetBytes,
    localModelResidencyLimit,
    sharedLocalModelResidency,
} from '@/src/shared/onnx/modelResidency';
import {
    evictIdleOffscreenModels,
    getOffscreenModelResidencySnapshot,
} from '@/src/app/offscreen/runtime';
import {
    disposeLocalTtsWorker,
    synthesizeLocalTts,
} from '@/src/features/local-tts/offscreen/tts';

class FakeTtsWorker {
    static instances: FakeTtsWorker[] = [];
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    terminated = false;
    lastMessage: {requestId: number} | undefined;

    constructor() { FakeTtsWorker.instances.push(this); }
    postMessage(message: {requestId: number}): void { this.lastMessage = message; }
    terminate(): void { this.terminated = true; }
    reply(response: Record<string, unknown>): void { this.onmessage?.({data: response} as MessageEvent); }
}

afterEach(() => {
    disposeLocalTtsWorker();
    sharedLocalModelResidency.reset();
    FakeTtsWorker.instances = [];
    vi.unstubAllGlobals();
    vi.clearAllTimers();
    vi.useRealTimers();
});

describe('localModelIdleMs and localModelResidencyLimit tiers', () => {
    it('computes dynamic residency limits and idle durations from deviceMemory', () => {
        expect(localModelIdleMs(4)).toBe(60_000);
        expect(localModelIdleMs(8)).toBe(180_000);
        expect(localModelIdleMs(undefined)).toBe(120_000);

        expect(localModelResidencyLimit(2)).toBe(1);
        expect(localModelResidencyLimit(4)).toBe(1);
        expect(localModelResidencyLimit(6)).toBe(2);
        expect(localModelResidencyLimit(8)).toBe(2);
        expect(localModelResidencyLimit(16)).toBe(3);
        expect(localModelResidencyLimit(32)).toBe(3);

        for (const invalid of [undefined, null, 0, -4, Number.NaN, Number.POSITIVE_INFINITY, '8']) {
            expect(localModelResidencyLimit(invalid)).toBe(2);
        }

        vi.stubGlobal('navigator', {deviceMemory: 4});
        expect(localModelResidencyLimit()).toBe(1);
        expect(localModelIdleMs()).toBe(60_000);

        vi.stubGlobal('navigator', {deviceMemory: 16});
        expect(localModelResidencyLimit()).toBe(3);
        expect(localModelIdleMs()).toBe(180_000);

        // hardwareConcurrency tiering solves Chromium's 8GB deviceMemory privacy cap
        expect(localModelResidencyLimit(8, 4)).toBe(2);
        expect(localModelResidencyLimit(8, 8)).toBe(3);
        expect(localModelResidencyLimit(8, 12)).toBe(4);
        expect(localModelResidencyLimit(4, 16)).toBe(1);

        expect(localModelMemoryBudgetBytes(null, 8)).toBe(512 * 1024 * 1024);
        expect(localModelMemoryBudgetBytes(4, 16)).toBe(384 * 1024 * 1024);
        expect(localModelMemoryBudgetBytes(8, 4)).toBe(512 * 1024 * 1024);
        expect(localModelMemoryBudgetBytes(8, 8)).toBe(768 * 1024 * 1024);
        expect(localModelMemoryBudgetBytes(8, 12)).toBe(1024 * 1024 * 1024);
        expect(localModelMemoryBudgetBytes(16, 4)).toBe(1024 * 1024 * 1024);

        vi.stubGlobal('navigator', {deviceMemory: 8, hardwareConcurrency: 12});
        expect(localModelMemoryBudgetBytes()).toBe(1024 * 1024 * 1024);

        expect(estimateLocalModelEngineBytes('manga-ocr')).toBe(31 * 1024 * 1024);
        expect(estimateLocalModelEngineBytes('whisper-tiny')).toBe(40 * 1024 * 1024);
        expect(estimateLocalModelEngineBytes('local-tts')).toBe(160 * 1024 * 1024);
        expect(estimateLocalModelEngineBytes('local-translation')).toBe(240 * 1024 * 1024);
        expect(estimateLocalModelEngineBytes('qwen-llm')).toBe(512 * 1024 * 1024);
        expect(estimateLocalModelEngineBytes('custom-engine')).toBe(128 * 1024 * 1024);
    });

    it('enforces byte-weighted memory budgets and prefers evicting cooled idle engines over recently used ones', () => {
        let clock = 10_000;
        const evicted: string[] = [];
        const coordinator = createLocalModelResidencyCoordinator({
            memoryBudgetBytes: 300 * 1024 * 1024,
            evictionCooldownMs: 2_000,
            now: () => clock,
        });

        vi.stubGlobal('navigator', {deviceMemory: 8, hardwareConcurrency: 12});
        // 3 lightweight engines (31MB + 40MB + 160MB = 231MB <= 300MB) stay resident concurrently
        coordinator.markResident('manga-ocr', () => { evicted.push('manga-ocr'); });
        clock += 500;
        coordinator.markResident('whisper-tiny', () => { evicted.push('whisper-tiny'); });
        clock += 500;
        coordinator.markResident('local-tts', () => { evicted.push('local-tts'); });
        expect(evicted).toEqual([]);
        expect(coordinator.getSnapshot()).toMatchObject({
            capacity: 4,
            residentCount: 3,
            estimatedBytes: (31 + 40 + 160) * 1024 * 1024,
            memoryBudgetBytes: 300 * 1024 * 1024,
        });

        // Adding a 240MB translation engine exceeds 300MB budget -> evicts oldest cooled engines until <= 300MB
        clock += 3_000;
        coordinator.markResident('local-translation', () => { evicted.push('local-translation'); });
        expect(evicted).toEqual(['manga-ocr', 'whisper-tiny', 'local-tts']);

        // Register with explicit estimatedBytes & lease with estimatedBytes
        coordinator.register({id: 'custom-big', evict: () => { evicted.push('custom-big'); }, estimatedBytes: 120 * 1024 * 1024});
        coordinator.acquireLease('custom-big', 'lease-1', {estimatedBytes: 100 * 1024 * 1024, timeoutMs: 0});
        expect(coordinator.getSnapshot().entries.find(e => e.id === 'custom-big')?.estimatedBytes).toBe(100 * 1024 * 1024);
        coordinator.releaseLease('custom-big', 'lease-1');

        // Dynamic invalid memoryBudgetBytes falls back to Infinity (unbounded)
        const dynamicBudget = createLocalModelResidencyCoordinator({
            memoryBudgetBytes: () => Number.NaN,
            evictionCooldownMs: 0,
            now: () => clock,
        });
        dynamicBudget.markResident('a');
        expect(dynamicBudget.getSnapshot().memoryBudgetBytes).toBe(Number.POSITIVE_INFINITY);
        expect(dynamicBudget.evictIdle(10, -5)).toBe(1);
    });
});

describe('createLocalModelResidencyCoordinator', () => {
    it('protects active engines from eviction and evicts the oldest idle LRU engine on release', () => {
        let tick = 1000;
        const evicted: string[] = [];
        const coordinator = createLocalModelResidencyCoordinator({
            capacity: 2,
            now: () => (tick += 10),
        });

        const unregisterA = coordinator.register({id: 'engine-a', evict: () => { evicted.push('engine-a'); }});
        coordinator.register({id: 'engine-b', evict: () => { evicted.push('engine-b'); }});
        coordinator.register({id: 'engine-c', evict: () => { evicted.push('engine-c'); }});

        // 两个未活跃过的已注册引擎（order 均为 0）在快照中按 id 字典序稳定排列
        expect(coordinator.getSnapshot().entries.map(item => item.id)).toEqual(['engine-a', 'engine-b', 'engine-c']);

        // engine-a 和 engine-b 先后进入常驻，随后再次使用 engine-a，使 engine-b 成为最久未用
        const releaseA1 = coordinator.acquire('engine-a');
        releaseA1();
        // 幂等重复释放无副作用
        releaseA1();

        const releaseB = coordinator.acquire('engine-b');
        releaseB();

        const releaseA2 = coordinator.acquire('engine-a');
        // 保持 engine-a 处于活跃状态，同时让 engine-c 也活跃：此时 residentCount=3 > capacity=2，只能驱逐空闲的 engine-b
        const releaseC = coordinator.acquire('engine-c');
        expect(evicted).toEqual(['engine-b']);
        expect(coordinator.getSnapshot()).toMatchObject({
            capacity: 2,
            residentCount: 2,
            activeEngineCount: 2,
            totalEvictions: 1,
            totalEvictionErrors: 0,
        });

        // 再启动 engine-d：engine-a 与 engine-c 均在推理中，不可被驱逐
        const releaseD = coordinator.acquire('engine-d', () => { evicted.push('engine-d'); });
        expect(evicted).toEqual(['engine-b']);
        expect(coordinator.getSnapshot()).toMatchObject({residentCount: 3, activeEngineCount: 3});

        // 释放 engine-a 后立即成为唯一空闲且超限的引擎 -> 被立刻驱逐以恢复容量上限 2
        releaseA2();
        expect(evicted).toEqual(['engine-b', 'engine-a']);
        expect(coordinator.getSnapshot()).toMatchObject({residentCount: 2, activeEngineCount: 2, totalEvictions: 2});

        releaseC();
        releaseD();
        expect(coordinator.getSnapshot()).toMatchObject({residentCount: 2, activeEngineCount: 0});

        // markDisposed 对已注册和未注册 ID 均安全
        coordinator.markDisposed('engine-c');
        coordinator.markDisposed('non-existent');
        expect(coordinator.getSnapshot().residentCount).toBe(1);

        // unregister 后再调用旧 release 安全无副作用
        const releaseA3 = coordinator.acquire('engine-a');
        unregisterA();
        releaseA3();
    });

    it('handles LRU selection across multiple idle candidates, dynamic capacity, invalid limits and stale release after reset', () => {
        let limit = 3;
        const evicted: string[] = [];
        const coordinator = createLocalModelResidencyCoordinator({
            capacity: () => limit,
            now: () => 5000,
        });

        // 按顺序写入 a(1), b(2), c(3)，然后刷新 a(4)：此时 Map 迭代顺序为 a(4), b(2), c(3)
        // 触发驱逐时先见 a(4)，再见 b(2) < a(4)（命中更小分支），再见 c(3) > b(2)（命中非更小分支）
        coordinator.markResident('a', () => { evicted.push('a'); });
        coordinator.markResident('b', () => { evicted.push('b'); });
        coordinator.markResident('c', () => { evicted.push('c'); });
        coordinator.markResident('a');
        // 重新注册覆盖 evict 回调
        coordinator.register({id: 'b', evict: () => { evicted.push('b-updated'); }});
        // 未注册且未传 evict 的引擎使用 noopEvict，驱逐时不抛错
        const releaseNoop = coordinator.acquire('noop-engine');
        expect(evicted).toEqual(['b-updated']);
        releaseNoop();

        // 动态调小容量并调用无参 evictIdle()
        limit = 1;
        expect(coordinator.evictIdle()).toBe(2);
        expect(evicted).toEqual(['b-updated', 'c', 'a']);

        // 非法容量函数返回值按 1 兜底，非法 targetCapacity 按 0 兜底
        limit = Number.NaN;
        expect(coordinator.getSnapshot().capacity).toBe(1);
        expect(coordinator.evictIdle(Number.NaN)).toBe(1);
        expect(coordinator.getSnapshot().residentCount).toBe(0);

        // acquire -> reset -> markResident -> 调用旧 release：命中 current.activeCount === 0 保护分支
        const staleRelease = coordinator.acquire('reused');
        coordinator.reset();
        coordinator.markResident('reused');
        staleRelease();
        expect(coordinator.getSnapshot().entries).toEqual([
            {id: 'reused', resident: true, activeCount: 0, lastUsedAt: 5000, estimatedBytes: 128 * 1024 * 1024},
        ]);
    });

    it('isolates sync throws, async rejections, resolved promises and throwing error hooks during eviction', async () => {
        const errors: Array<{id: string; message: string}> = [];
        const evicted: string[] = [];
        const coordinator = createLocalModelResidencyCoordinator({
            capacity: 1,
            onEvictionError: (id, error) => {
                errors.push({id, message: error instanceof Error ? error.message : String(error)});
                if (id === 'sync-boom') throw new Error('hook crashed');
            },
        });

        coordinator.markResident('sync-boom', () => { throw new Error('sync dispose failed'); });
        coordinator.markResident('async-boom', () => Promise.reject(new Error('async dispose failed')));
        coordinator.markResident('async-ok', async () => { evicted.push('async-ok'); });
        coordinator.markResident('survivor', () => { evicted.push('survivor'); });

        await Promise.resolve();
        await Promise.resolve();

        expect(evicted).toEqual(['async-ok']);
        expect(errors).toEqual([
            {id: 'sync-boom', message: 'sync dispose failed'},
            {id: 'async-boom', message: 'async dispose failed'},
        ]);
        expect(coordinator.getSnapshot()).toMatchObject({
            capacity: 1,
            residentCount: 1,
            totalEvictions: 3,
            totalEvictionErrors: 2,
        });

        // 无 onEvictionError 钩子且默认参数构造（使用 navigator.deviceMemory 与 Date.now）
        vi.stubGlobal('navigator', {deviceMemory: 4});
        const defaultCoordinator = createLocalModelResidencyCoordinator();
        defaultCoordinator.markResident('bad', () => { throw new Error('ignored'); });
        defaultCoordinator.markResident('good');
        expect(defaultCoordinator.getSnapshot()).toMatchObject({
            capacity: 1,
            residentCount: 1,
            totalEvictions: 1,
            totalEvictionErrors: 1,
        });

        // 静态非法 capacity (0) 夹紧为 1
        const clamped = createLocalModelResidencyCoordinator({capacity: 0});
        expect(clamped.getSnapshot().capacity).toBe(1);
    });
});

describe('Offscreen cross-engine residency integration', () => {
    it('protects active local-tts worker and evicts it once idle under 4GB memory limit', async () => {
        vi.stubGlobal('navigator', {deviceMemory: 4});
        vi.stubGlobal('Worker', FakeTtsWorker);
        vi.stubGlobal('window', {location: {href: 'chrome-extension://test/offscreen.html'}, setTimeout, clearTimeout});
        vi.stubGlobal('caches', {
            open: vi.fn(async () => ({
                match: vi.fn(async () => new Response(new Uint8Array([1]))),
            })),
        });

        const pending = synthesizeLocalTts('hello', 'en-US', 'auto');
        await vi.waitFor(() => expect(FakeTtsWorker.instances[0]?.lastMessage).toBeDefined());
        const worker = FakeTtsWorker.instances[0]!;

        // 活跃推理期间其他引擎申请常驻，不得驱逐正在合成的 local-tts Worker
        const releaseOther = sharedLocalModelResidency.acquire('video-transcription');
        expect(worker.terminated).toBe(false);
        expect(getOffscreenModelResidencySnapshot()).toMatchObject({
            capacity: 1,
            activeEngineCount: 2,
        });
        releaseOther();

        // 合成完成后 local-tts 进入空闲保温状态，随后另一引擎进入时按 LRU 立刻驱逐 local-tts
        worker.reply({requestId: worker.lastMessage!.requestId, success: true, audio: new ArrayBuffer(8)});
        await pending;
        expect(worker.terminated).toBe(false);

        const releaseNewEngine = sharedLocalModelResidency.acquire('manga-inference');
        expect(worker.terminated).toBe(true);
        releaseNewEngine();

        // runtime 暴露的 evictIdleOffscreenModels 可主动回收空闲常驻引擎
        expect(evictIdleOffscreenModels()).toBe(1);
        expect(getOffscreenModelResidencySnapshot().residentCount).toBe(0);
    });

    it('manages session-scoped leases with renewal, safety expiry, idempotent release, and cleanup', () => {
        vi.useFakeTimers();
        const evicted: string[] = [];
        const coordinator = createLocalModelResidencyCoordinator({capacity: 1});

        const unregisterA = coordinator.register({id: 'asr', evict: () => { evicted.push('asr'); }});
        coordinator.acquireLease('asr', 'stream-1', {timeoutMs: 5_000});
        // 续租同 leaseId 会重置旧超时而不累加 activeCount。
        coordinator.acquireLease('asr', 'stream-1', {timeoutMs: 5_000});
        expect(coordinator.getSnapshot().entries.find(e => e.id === 'asr')?.activeCount).toBe(1);
        // 活跃租约期间其他引擎抢占也不得驱逐 asr；tts 释放后空闲超限立即被回收。
        const releaseB = coordinator.acquire('tts', () => { evicted.push('tts'); });
        expect(evicted).toEqual([]);
        releaseB();
        expect(evicted).toEqual(['tts']);

        // 再让另一个引擎进入常驻（仍保持 capacity=1），asr 在租约到期前受保护，到期自动释放租约并按 LRU 驱逐更旧的空闲引擎 c。
        coordinator.markResident('c', () => { evicted.push('c'); });
        expect(evicted).toEqual(['tts']);
        vi.advanceTimersByTime(4_999);
        expect(evicted).toEqual(['tts']);
        vi.advanceTimersByTime(1);
        expect(evicted).toEqual(['tts', 'c']);
        expect(coordinator.getSnapshot().entries.find(e => e.id === 'asr')?.activeCount).toBe(0);

        // 对不存在引擎或不存在 leaseId 调用 releaseLease 保持幂等安全。
        coordinator.releaseLease('missing', 's');
        coordinator.releaseLease('asr', 'missing-lease');

        // timeoutMs: 0 不创建定时器；unregister / reset / markDisposed 均清理已登记租约与定时器。
        coordinator.acquireLease('asr', 'no-timer', {timeoutMs: 0});
        expect(vi.getTimerCount()).toBe(0);
        coordinator.markDisposed('asr');
        coordinator.acquireLease('asr', 'no-timer', {timeoutMs: 0});
        coordinator.releaseLease('asr', 'no-timer');
        expect(vi.getTimerCount()).toBe(0);

        coordinator.acquireLease('asr', 'timer-unregister', {timeoutMs: 10_000});
        expect(vi.getTimerCount()).toBe(1);
        unregisterA();
        unregisterA();
        expect(vi.getTimerCount()).toBe(0);

        coordinator.acquireLease('other', 'timer-reset');
        expect(vi.getTimerCount()).toBe(1);
        coordinator.reset();
        expect(vi.getTimerCount()).toBe(0);

        coordinator.acquireLease('other', 'timer-dispose', {timeoutMs: 10_000});
        expect(vi.getTimerCount()).toBe(1);
        coordinator.markDisposed('other');
        expect(vi.getTimerCount()).toBe(0);
    });
});
