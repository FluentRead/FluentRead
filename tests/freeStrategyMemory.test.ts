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
        memory.recordSuccess('bilibiliFree', first.mode);
        first.releaseProbe();
        expect(memory.peekMode('bilibiliFree')).toBe('normal');
        expect(await memory.getSnapshot()).toEqual([]);
        await Promise.resolve();
        expect(persisted).toEqual([]);
    });

    it('重启后从本地存储恢复有效策略，自动丢弃过期/非法记录，存储挂起不阻塞，且支持手动重置', async () => {
        const now = 100_000_000;
        const stored: unknown[] = [
            {
                providerId: 'youdaoFree',
                mode: 'disabled',
                failures: 1,
                reason: 'alignment',
                updatedAt: now - 10_000,
                resetAt: now + 3_600_000,
            },
            {
                providerId: 'icibaFree',
                mode: 'reduced',
                failures: 1,
                reason: 'timeout',
                updatedAt: now - MAX_FREE_STRATEGY_AGE_MS - 1_000,
                resetAt: now - 1_000,
            },
            {providerId: 'unknownProvider', mode: 'disabled', failures: 1, reason: 'alignment', updatedAt: now, resetAt: now + 1000},
            'corrupted-entry',
        ];
        const save = vi.fn(async () => undefined);
        const memory = createFreeStrategyMemory({
            now: () => now,
            persistence: {load: async () => stored, save},
        });

        await memory.ensureLoaded();
        expect(memory.peekMode('youdaoFree')).toBe('disabled');
        expect(memory.peekMode('icibaFree')).toBe('normal');
        expect(await memory.getSnapshot()).toHaveLength(1);
        expect(save).toHaveBeenCalled();

        await memory.reset('youdaoFree');
        expect(memory.peekMode('youdaoFree')).toBe('normal');
        expect(await memory.getSnapshot()).toEqual([]);

        // 存储挂起时有界返回，不阻塞翻译链路
        const hungMemory = createFreeStrategyMemory({
            persistence: {load: () => new Promise(() => {}), save: async () => undefined},
        });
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
