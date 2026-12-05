/**
 * @file tests/freeStrategyMemory.test.ts
 * 文件职责：验证免费翻译本地策略记忆的持久化、渐进降级、自动定期重置单探测、并发防踩踏、脏数据清理与手动重置能力。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    createFreeStrategyMemory,
    FREE_STRATEGY_ALIGNMENT_TTLS_MS,
    FREE_STRATEGY_TIMEOUT_TTLS_MS,
    MAX_FREE_STRATEGY_AGE_MS,
    MAX_FREE_STRATEGY_TTL_MS,
    type PersistedFreeStrategyEntry,
} from '@/src/services/translation/freeStrategyMemory';

describe('freeStrategyMemory 本地策略记忆与定期重置', () => {
    it('对齐/协议失败直接记住 disabled 并按 6h -> 12h -> 24h 指数退避封顶 24h', async () => {
        let clock = 1_000_000;
        const saved: Array<readonly PersistedFreeStrategyEntry[]> = [];
        const memory = createFreeStrategyMemory({
            now: () => clock,
            persistence: {
                load: async () => [],
                save: async entries => { saved.push(entries); },
            },
        });

        memory.recordFailure('youdaoFree', 'alignment');
        expect(memory.peekMode('youdaoFree')).toBe('disabled');
        let snapshot = await memory.getSnapshot();
        expect(snapshot).toEqual([{
            providerId: 'youdaoFree',
            mode: 'disabled',
            failures: 1,
            reason: 'alignment',
            updatedAt: 1_000_000,
            resetAt: 1_000_000 + FREE_STRATEGY_ALIGNMENT_TTLS_MS[0]!,
        }]);

        // 到期前继续记住 disabled，到期后单探测失败则退避到 12h，再失败封顶 24h
        clock += FREE_STRATEGY_ALIGNMENT_TTLS_MS[0]!;
        memory.recordFailure('youdaoFree', 'alignment');
        snapshot = await memory.getSnapshot();
        expect(snapshot[0]!.resetAt - clock).toBe(FREE_STRATEGY_ALIGNMENT_TTLS_MS[1]);

        clock += FREE_STRATEGY_ALIGNMENT_TTLS_MS[1]!;
        memory.recordFailure('youdaoFree', 'alignment');
        snapshot = await memory.getSnapshot();
        expect(snapshot[0]!.resetAt - clock).toBe(MAX_FREE_STRATEGY_TTL_MS);

        clock += MAX_FREE_STRATEGY_TTL_MS;
        memory.recordFailure('youdaoFree', 'alignment');
        snapshot = await memory.getSnapshot();
        expect(snapshot[0]!.resetAt - clock).toBe(MAX_FREE_STRATEGY_TTL_MS);
        expect(saved.length).toBeGreaterThan(0);
    });

    it('超时失败先降级为 reduced（30m -> 2h），连续 3 次升级为 disabled', async () => {
        let clock = 2_000_000;
        const memory = createFreeStrategyMemory({now: () => clock});

        memory.recordFailure('alibabaFree', 'timeout');
        expect(memory.peekMode('alibabaFree')).toBe('reduced');
        expect((await memory.getSnapshot())[0]!.resetAt - clock).toBe(FREE_STRATEGY_TIMEOUT_TTLS_MS[0]);

        clock += FREE_STRATEGY_TIMEOUT_TTLS_MS[0]!;
        memory.recordFailure('alibabaFree', 'timeout');
        expect(memory.peekMode('alibabaFree')).toBe('reduced');
        expect((await memory.getSnapshot())[0]!.resetAt - clock).toBe(FREE_STRATEGY_TIMEOUT_TTLS_MS[1]);

        clock += FREE_STRATEGY_TIMEOUT_TTLS_MS[1]!;
        memory.recordFailure('alibabaFree', 'timeout');
        expect(memory.peekMode('alibabaFree')).toBe('disabled');
        expect((await memory.getSnapshot())[0]!.resetAt - clock).toBe(FREE_STRATEGY_ALIGNMENT_TTLS_MS[0]);
    });

    it('TTL 到期后仅放行一次单探测恢复，并发请求不踩踏；探测成功即清空记录并持久化', async () => {
        let clock = 5_000_000;
        let persisted: readonly PersistedFreeStrategyEntry[] = [];
        const memory = createFreeStrategyMemory({
            now: () => clock,
            persistence: {
                load: async () => persisted,
                save: async entries => { persisted = entries; },
            },
        });

        memory.recordFailure('bilibiliFree', 'timeout');
        expect(memory.acquireStrategy('bilibiliFree').mode).toBe('reduced');

        // 到期后第一个请求获得单探测权，并发的第二个请求仍走安全的 reduced
        clock += FREE_STRATEGY_TIMEOUT_TTLS_MS[0]!;
        const first = memory.acquireStrategy('bilibiliFree');
        const second = memory.acquireStrategy('bilibiliFree');
        expect(first.mode).toBe('normal');
        expect(first.probing).toBe(true);
        expect(second.mode).toBe('reduced');
        expect(second.probing).toBe(false);

        // 探测成功 -> 恢复为 normal 并清空本地降级记录
        expect(memory.peekMode('bilibiliFree')).toBe('reduced');
        memory.recordSuccess('bilibiliFree', first.mode);
        first.releaseProbe();
        first.releaseProbe();
        expect(memory.peekMode('bilibiliFree')).toBe('normal');
        expect(await memory.getSnapshot()).toEqual([]);
        await Promise.resolve();
        expect(persisted).toEqual([]);
    });

    it('重启后从本地存储恢复有效策略，自动丢弃过期/非法记录，存储挂起与取消安全处理，且支持单条/全量重置', async () => {
        let clock = 1_000_000_000;
        const stored: unknown[] = [
            {
                providerId: 'youdaoFree',
                mode: 'disabled',
                failures: 1,
                reason: 'alignment',
                updatedAt: clock - 10_000,
                resetAt: clock + 3_600_000,
            },
            {
                providerId: 'icibaFree',
                mode: 'reduced',
                failures: 1,
                reason: 'timeout',
                updatedAt: clock - MAX_FREE_STRATEGY_AGE_MS - 1_000,
                resetAt: clock - 1_000,
            },
            {
                providerId: 'alibabaFree',
                mode: 'reduced',
                failures: 1,
                reason: 'timeout',
                updatedAt: clock - 5_000,
                resetAt: clock + 100_000,
            },
            {providerId: 'unknownProvider', mode: 'disabled', failures: 1, reason: 'alignment', updatedAt: clock, resetAt: clock + 1000},
            'corrupted-entry',
        ];
        const save = vi.fn(async () => undefined);
        let releaseLoad!: (value: unknown) => void;
        const memory = createFreeStrategyMemory({
            now: () => clock,
            persistence: {load: () => new Promise(resolve => { releaseLoad = resolve; }), save},
        });

        // 在迟到加载落地前先写入更新状态，确保磁盘旧值不会覆盖新写入
        memory.recordFailure('alibabaFree', 'alignment');
        memory.recordFailure('invalid-provider', 'alignment');
        const loading = memory.ensureLoaded();
        await Promise.resolve();
        releaseLoad(stored);
        await loading;
        expect(memory.peekMode('youdaoFree')).toBe('disabled');
        expect(memory.peekMode('alibabaFree')).toBe('disabled');
        expect(memory.peekMode('icibaFree')).toBe('normal');
        expect(await memory.getSnapshot()).toHaveLength(2);
        expect(save).toHaveBeenCalled();

        // 超过 7 天后快照自动清理陈旧条目
        clock += MAX_FREE_STRATEGY_AGE_MS + 1_000;
        expect(await memory.getSnapshot()).toEqual([]);

        // 重置不存在的条目与全量重置
        memory.recordFailure('youdaoFree', 'alignment');
        await memory.reset('google');
        expect(memory.peekMode('youdaoFree')).toBe('disabled');
        await memory.reset('youdaoFree');
        expect(memory.peekMode('youdaoFree')).toBe('normal');
        memory.recordFailure('youdaoFree', 'alignment');
        await memory.reset();
        expect(await memory.getSnapshot()).toEqual([]);

        // 预取消与等待中取消、以及存储读失败和挂起均安全处理
        const preAborted = new AbortController();
        preAborted.abort(new Error('already aborted'));
        const failingMemory = createFreeStrategyMemory({
            persistence: {load: async () => { throw new Error('disk boom'); }, save: async () => undefined},
        });
        await expect(failingMemory.ensureLoaded(preAborted.signal)).rejects.toThrow('already aborted');
        await expect(failingMemory.ensureLoaded()).resolves.toBeUndefined();

        const abortDuringLoad = new AbortController();
        const hungMemory = createFreeStrategyMemory({
            persistence: {load: () => new Promise(() => {}), save: async () => undefined},
        });
        const pendingAbort = hungMemory.ensureLoaded(abortDuringLoad.signal, 1_000);
        abortDuringLoad.abort(new Error('abort mid load'));
        await expect(pendingAbort).rejects.toThrow('abort mid load');
        await expect(hungMemory.ensureLoaded(undefined, 15)).resolves.toBeUndefined();
    });

    it('freeTranslationStrategyStorage 使用独立本地键读写匿名策略快照', async () => {
        vi.resetModules();
        const getItem = vi.fn();
        const setItem = vi.fn();
        vi.doMock('@wxt-dev/storage', () => ({storage: {getItem, setItem}}));
        try {
            const {
                freeTranslationStrategyStorage,
                FREE_TRANSLATION_STRATEGY_STORAGE_KEY,
            } = await import('@/src/platform/storage/freeTranslationStrategyStorage');
            const entries: PersistedFreeStrategyEntry[] = [{
                providerId: 'youdaoFree',
                mode: 'disabled',
                failures: 1,
                reason: 'alignment',
                updatedAt: 1000,
                resetAt: 2000,
            }];
            getItem.mockResolvedValue(entries);
            await expect(freeTranslationStrategyStorage.load()).resolves.toBe(entries);
            expect(getItem).toHaveBeenCalledWith(FREE_TRANSLATION_STRATEGY_STORAGE_KEY);
            await freeTranslationStrategyStorage.save(entries);
            expect(setItem).toHaveBeenCalledWith('local:freeTranslationStrategy:v1', entries);
        } finally {
            vi.doUnmock('@wxt-dev/storage');
        }
    });
});
