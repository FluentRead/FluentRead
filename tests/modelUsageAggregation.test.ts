import {describe, expect, it} from 'vitest';
import {
    cloneUsageTuple,
    convertLegacyModelUsageEvent,
    createEmptyUsageTuple,
    foldModelUsageEventIntoTuple,
    isSameStoredModelUsageEvent,
    mergeModelUsageTuples,
    normalizeStoredModelUsageEvent,
    packModelUsageEvent,
    parseModelUsageTransferDocument,
    requestOutputTokensPerSecond,
    serializedUtf8ByteLength,
    toModelUsageTransferEvent,
    unpackModelUsageEvent,
    USAGE_TUPLE,
} from '@/src/core/stats/modelUsageCodec';
import {
    buildModelUsageSnapshot,
    collectModelUsageDimensions,
    emptyModelUsageSummary,
    normalizeModelUsageFilter,
    tupleToModelUsageSummary,
} from '@/src/core/stats/modelUsageAggregation';
import {localDayKey, localHourMinuteKey, shiftLocalDays} from '@/src/core/stats/timeBuckets';
import {MODEL_USAGE_TRANSFER_FORMAT, MODEL_USAGE_TRANSFER_VERSION} from '@/src/core/stats/modelUsageTypes';

describe('模型用量紧凑元组编解码与备份解析', () => {
    it('校验、压缩解包事件、快速相等比对并解析 v1 备份文档', () => {
        const stored = normalizeStoredModelUsageEvent({
            id: 'evt-1',
            schemaVersion: 1,
            startedAt: 10_000,
            durationMs: 2_000,
            serviceId: 'openai',
            configuredModel: 'gpt-4o',
            actualModel: 'gpt-4o-2026',
            purpose: 'translation',
            outcome: 'success',
            usageAvailability: 'reported',
            inputTokens: 1_000,
            outputTokens: 500,
            totalTokens: 1_550,
            cachedInputTokens: 400,
            cacheWriteTokens: 100,
            reasoningTokens: 120,
            statusCode: 200,
        });
        expect(stored.model).toBe('gpt-4o-2026');
        expect(requestOutputTokensPerSecond(stored)).toBe(250);
        const packed = packModelUsageEvent(stored);
        const unpacked = unpackModelUsageEvent(packed);
        expect(unpacked).toEqual(stored);
        expect(isSameStoredModelUsageEvent(stored, unpacked)).toBe(true);
        expect(isSameStoredModelUsageEvent(stored, {...unpacked, outputTokens: 501})).toBe(false);

        const minimal = normalizeStoredModelUsageEvent({
            startedAt: 12_000,
            durationMs: 500,
            serviceId: 'deepseek',
            configuredModel: '',
            purpose: 'reading',
            outcome: 'error',
            usageAvailability: 'unreported',
        });
        expect(minimal.model).toBe('unknown');
        expect(requestOutputTokensPerSecond(minimal)).toBeNull();
        expect(unpackModelUsageEvent(packModelUsageEvent(minimal))).toEqual(minimal);
        expect(unpackModelUsageEvent({
            id: 'x', t: 1, d: 2, s: 's', cm: 'm', m: 'm', p: 99, o: 99, a: 99,
        })).toMatchObject({purpose: 'translation', outcome: 'success', usageAvailability: 'unreported'});

        // 非法事件校验
        expect(() => normalizeStoredModelUsageEvent(null as never)).toThrow(TypeError);
        expect(() => normalizeStoredModelUsageEvent({...minimal, schemaVersion: 99 as never})).toThrow(TypeError);
        expect(() => normalizeStoredModelUsageEvent({
            ...minimal, usageAvailability: 'reported', inputTokens: 10,
        })).toThrow(TypeError);
        expect(() => normalizeStoredModelUsageEvent({
            ...minimal, usageAvailability: 'unreported', inputTokens: 10,
        })).toThrow(TypeError);
        expect(() => normalizeStoredModelUsageEvent({
            ...stored, cachedInputTokens: 900, cacheWriteTokens: 200,
        })).toThrow(TypeError);

        // 输出速度边界
        expect(requestOutputTokensPerSecond({
            outcome: 'success', usageAvailability: 'reported', outputTokens: 10, durationMs: 0,
        })).toBeNull();
        expect(requestOutputTokensPerSecond({
            outcome: 'success', usageAvailability: 'reported', outputTokens: 10, durationMs: Number.MIN_VALUE,
        })).toBeNull();

        // 元组克隆与合并
        expect(cloneUsageTuple([3, -1])).toEqual([3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        expect(cloneUsageTuple()).toEqual(createEmptyUsageTuple());
        const target = createEmptyUsageTuple();
        mergeModelUsageTuples(target, [2]);
        expect(target[USAGE_TUPLE.REQ]).toBe(2);

        // v1 传输备份兼容
        const transferEvent = toModelUsageTransferEvent(stored);
        expect(transferEvent.schemaVersion).toBe(1);
        expect('model' in transferEvent).toBe(false);
        const doc = {
            format: MODEL_USAGE_TRANSFER_FORMAT,
            version: MODEL_USAGE_TRANSFER_VERSION,
            exportedAt: 20_000,
            events: [transferEvent],
        };
        expect(parseModelUsageTransferDocument(doc)).toEqual(doc);

        expect(() => parseModelUsageTransferDocument(null)).toThrow(TypeError);
        expect(() => parseModelUsageTransferDocument({...doc, extra: 1})).toThrow(TypeError);
        expect(() => parseModelUsageTransferDocument({...doc, format: 'bad'})).toThrow(TypeError);
        expect(() => parseModelUsageTransferDocument({...doc, version: 2})).toThrow(TypeError);
        expect(() => parseModelUsageTransferDocument({...doc, events: 'not-array'})).toThrow(TypeError);
        expect(() => parseModelUsageTransferDocument({...doc, events: [null]})).toThrow(TypeError);
        expect(() => parseModelUsageTransferDocument({...doc, events: [{...transferEvent, unknownKey: 1}]})).toThrow(TypeError);
        expect(() => parseModelUsageTransferDocument({...doc, events: [{...transferEvent, id: '  '}]})).toThrow(TypeError);
        expect(() => parseModelUsageTransferDocument({...doc, events: [{...transferEvent, schemaVersion: 2}]})).toThrow(TypeError);

        const circular: Record<string, unknown> = {};
        circular.self = circular;
        expect(() => serializedUtf8ByteLength(circular)).toThrow(TypeError);

        const tooMany = Array.from({length: 250_001}, () => null);
        expect(() => parseModelUsageTransferDocument({...doc, events: tooMany})).toThrow('最多包含');

        // 超过 128 MiB 限制校验（通过 TextEncoder 拦截验证分支）
        const bigString = 'a'.repeat(10);
        const origEncode = TextEncoder.prototype.encode;
        TextEncoder.prototype.encode = () => new Uint8Array(128 * 1024 * 1024 + 1);
        try {
            expect(() => parseModelUsageTransferDocument({...doc, events: [], exportedAt: 1})).toThrow('128 MiB');
            expect(bigString.length).toBe(10);
        } finally {
            TextEncoder.prototype.encode = origEncode;
        }

        // 旧版迁移转换
        expect(convertLegacyModelUsageEvent(null)).toBeNull();
        expect(convertLegacyModelUsageEvent({bad: true})).toBeNull();
        expect(convertLegacyModelUsageEvent(stored)?.stored.id).toBe('evt-1');
    });

    it('单次遍历紧凑汇总计算精简指标、构成、时间线和 4 列模型分布', () => {
        const now = new Date(2026, 4, 15, 16, 20, 0).getTime();
        const h1 = localHourMinuteKey(new Date(2026, 4, 15, 15, 10, 0).getTime());
        const d1 = localDayKey(now);
        const dOld = localDayKey(shiftLocalDays(now, -40));

        const tOpenAI = createEmptyUsageTuple();
        foldModelUsageEventIntoTuple(tOpenAI, normalizeStoredModelUsageEvent({
            startedAt: now, durationMs: 1_000, serviceId: 'openai', configuredModel: 'gpt-4o',
            purpose: 'translation', outcome: 'success', usageAvailability: 'reported',
            inputTokens: 1_000, outputTokens: 500, totalTokens: 1_600, cachedInputTokens: 400, cacheWriteTokens: 50, reasoningTokens: 80,
        }));
        foldModelUsageEventIntoTuple(tOpenAI, normalizeStoredModelUsageEvent({
            startedAt: now, durationMs: 500, serviceId: 'openai', configuredModel: 'gpt-4o',
            purpose: 'writing', outcome: 'success', usageAvailability: 'reported',
            inputTokens: 400, outputTokens: 100, totalTokens: 500, cachedInputTokens: 0,
        }));
        foldModelUsageEventIntoTuple(tOpenAI, normalizeStoredModelUsageEvent({
            startedAt: now, durationMs: 300, serviceId: 'openai', configuredModel: 'gpt-4o',
            purpose: 'reading', outcome: 'success', usageAvailability: 'reported',
            inputTokens: 200, outputTokens: 50, totalTokens: 250,
        }));
        foldModelUsageEventIntoTuple(tOpenAI, normalizeStoredModelUsageEvent({
            startedAt: now, durationMs: 200, serviceId: 'openai', configuredModel: 'gpt-4o',
            purpose: 'translation', outcome: 'error', usageAvailability: 'unreported',
        }));
        foldModelUsageEventIntoTuple(tOpenAI, normalizeStoredModelUsageEvent({
            startedAt: now, durationMs: 400, serviceId: 'openai', configuredModel: 'gpt-4o',
            purpose: 'translation', outcome: 'timeout', usageAvailability: 'unreported',
        }));
        foldModelUsageEventIntoTuple(tOpenAI, normalizeStoredModelUsageEvent({
            startedAt: now, durationMs: 100, serviceId: 'openai', configuredModel: 'gpt-4o',
            purpose: 'translation', outcome: 'cancelled', usageAvailability: 'malformed',
        }));
        // reported 但缺 token 字段的防御分支
        foldModelUsageEventIntoTuple(createEmptyUsageTuple(), {
            id: 'r', schemaVersion: 2, startedAt: now, durationMs: 100, serviceId: 's', configuredModel: 'm', model: 'm',
            purpose: 'translation', outcome: 'error', usageAvailability: 'reported',
        });

        const tClaude = createEmptyUsageTuple();
        foldModelUsageEventIntoTuple(tClaude, normalizeStoredModelUsageEvent({
            startedAt: now, durationMs: 1_000, serviceId: 'claude', configuredModel: 'sonnet',
            purpose: 'translation', outcome: 'success', usageAvailability: 'reported',
            inputTokens: 500, outputTokens: 200, totalTokens: 700,
        }));

        const snapshot = buildModelUsageSnapshot({
            now,
            filter: {range: '7d'},
            earliestTimestamp: now - 86_400_000,
            logTotalCount: 7,
            rollups: [
                {d: d1, s: 'openai', m: 'gpt-4o', v: tOpenAI},
                {d: d1, s: 'openai', m: 'gpt-4o', v: tClaude},
                {d: d1, s: 'claude', m: 'sonnet', v: tClaude},
                {d: dOld, s: 'old', m: 'm', v: tClaude},
            ],
        });

        expect(snapshot.summary.requestCount).toBe(8);
        expect(snapshot.summary.completed).toBe(5);
        expect(snapshot.summary.errorCount).toBe(1);
        expect(snapshot.summary.timeoutCount).toBe(1);
        expect(snapshot.summary.cancelledCount).toBe(1);
        expect(snapshot.summary.reportedRequestCount).toBe(5);
        expect(snapshot.summary.unreportedRequestCount).toBe(3);
        expect(snapshot.summary.regularInputTokens).toBe(1_000);
        expect(snapshot.summary.cachedInputTokens).toBe(400);
        expect(snapshot.summary.unknownCacheInputTokens).toBe(1_200);
        expect(snapshot.summary.otherTokens).toBe(100);
        expect(snapshot.summary.cacheTokenHitRate).toBeCloseTo(400 / 1_400);
        expect(snapshot.summary.outputTokensPerSecond).toBeCloseTo((500 + 100 + 50 + 200 + 200) / (1000 + 500 + 300 + 1000 + 1000) * 1000);
        expect(snapshot.summary.averageInputTokensPerReportedRequest).toBeCloseTo(2600 / 5);
        expect(snapshot.summary.averageOutputTokensPerReportedRequest).toBeCloseTo(1050 / 5);
        expect(snapshot.breakdown[0]).toMatchObject({serviceId: 'openai', model: 'gpt-4o'});
        expect(snapshot.availableServices).toEqual(['claude', 'old', 'openai']);
        expect(snapshot.availableModels.openai).toEqual(['gpt-4o']);

        // 今日小时模式 + 筛选 + 无 Token 上报时按请求数计算 share + 排序平局
        const tUnreported = createEmptyUsageTuple();
        foldModelUsageEventIntoTuple(tUnreported, normalizeStoredModelUsageEvent({
            startedAt: now, durationMs: 200, serviceId: 'a', configuredModel: 'm',
            purpose: 'translation', outcome: 'error', usageAvailability: 'unreported',
        }));
        const unreportedSnap = buildModelUsageSnapshot({
            now,
            filter: {range: 'today'},
            rollups: [
                {h: h1, s: 'b', m: 'm2', v: tUnreported},
                {h: h1, s: 'a', m: 'm2', v: tUnreported},
                {h: h1, s: 'a', m: 'm1', v: tUnreported},
            ],
        });
        expect(unreportedSnap.breakdown.map((row) => `${row.serviceId}:${row.model}`)).toEqual(['a:m1', 'a:m2', 'b:m2']);
        expect(unreportedSnap.breakdown[0]?.share).toBeCloseTo(1 / 3);

        // 筛选排除分支 & 空汇总 & 维度排序
        const filtered = buildModelUsageSnapshot({
            now,
            filter: {range: '7d', serviceId: 'openai', model: 'gpt-4o'},
            rollups: [
                {d: d1, s: 'claude', m: 'sonnet', v: tClaude},
                {d: d1, s: 'openai', m: 'other', v: tClaude},
                {d: d1, s: 'openai', m: 'gpt-4o', v: createEmptyUsageTuple()},
            ],
            dimensions: [{serviceId: 'empty', models: []}, {serviceId: 'openai', models: ['gpt-4o']}],
        });
        expect(filtered.summary).toEqual(emptyModelUsageSummary());
        expect(filtered.breakdown[0]?.share).toBe(0);
        expect(filtered.availableModels).toEqual({openai: ['gpt-4o']});
        expect(buildModelUsageSnapshot({rollups: []}).summary).toEqual(emptyModelUsageSummary());
        expect(tupleToModelUsageSummary([])).toEqual(emptyModelUsageSummary());

        expect(normalizeModelUsageFilter({range: '30d', serviceId: ' s ', model: ' m '})).toEqual({
            range: '30d', serviceId: 's', model: 'm',
        });
        expect(normalizeModelUsageFilter()).toEqual({range: '7d'});
        expect(collectModelUsageDimensions([
            {serviceId: '', model: 'ignored'},
            {serviceId: 'b', model: 'm2'},
            {serviceId: 'a', model: 'm1'},
            {serviceId: 'b', model: 'm1'},
        ])).toEqual([
            {serviceId: 'a', models: ['m1']},
            {serviceId: 'b', models: ['m1', 'm2']},
        ]);

        // breakdown 排序次级键：inputTokens / outputTokens / requestCount
        const tHighIn = createEmptyUsageTuple();
        tHighIn[USAGE_TUPLE.REQ] = 1;
        tHighIn[USAGE_TUPLE.TOT_TOK] = 100;
        tHighIn[USAGE_TUPLE.IN_TOK] = 80;
        tHighIn[USAGE_TUPLE.OUT_TOK] = 20;
        const tLowIn = createEmptyUsageTuple();
        tLowIn[USAGE_TUPLE.REQ] = 2;
        tLowIn[USAGE_TUPLE.TOT_TOK] = 100;
        tLowIn[USAGE_TUPLE.IN_TOK] = 60;
        tLowIn[USAGE_TUPLE.OUT_TOK] = 40;
        const tSameInHighOut = createEmptyUsageTuple();
        tSameInHighOut[USAGE_TUPLE.REQ] = 1;
        tSameInHighOut[USAGE_TUPLE.TOT_TOK] = 100;
        tSameInHighOut[USAGE_TUPLE.IN_TOK] = 60;
        tSameInHighOut[USAGE_TUPLE.OUT_TOK] = 50;
        const tSameTokMoreReq = createEmptyUsageTuple();
        tSameTokMoreReq[USAGE_TUPLE.REQ] = 5;
        tSameTokMoreReq[USAGE_TUPLE.TOT_TOK] = 100;
        tSameTokMoreReq[USAGE_TUPLE.IN_TOK] = 60;
        tSameTokMoreReq[USAGE_TUPLE.OUT_TOK] = 40;

        const tieBreak = buildModelUsageSnapshot({
            now,
            filter: {range: '7d'},
            rollups: [
                {d: d1, s: 'low-in', m: 'm', v: tLowIn},
                {d: d1, s: 'high-in', m: 'm', v: tHighIn},
                {d: d1, s: 'high-out', m: 'm', v: tSameInHighOut},
                {d: d1, s: 'more-req', m: 'm', v: tSameTokMoreReq},
            ],
        });
        expect(tieBreak.breakdown.map((row) => row.serviceId)).toEqual(['high-in', 'high-out', 'more-req', 'low-in']);
    });
});
