import {describe, expect, it, vi} from 'vitest';
import {
    commitSubscriptionSnapshot,
    computeSiteRulePackSha256,
    createSubscriptionRegistry,
    isSignedPayloadEnvelope,
    mergeSubscriptionRulePacks,
    recordSubscriptionFailure,
    recordSubscriptionNotModified,
    registerSubscriptionSource,
    removeSubscriptionSource,
    rollbackSubscriptionSource,
    setSubscriptionSourceEnabled,
    SUBSCRIPTION_REGISTRY_LIMITS,
    validateSiteRulePack,
    validateSubscriptionUrl,
    type SiteRuleSubscriptionRegistry,
} from '@/src/core/site-adaptation/subscriptions';
import type {SiteRule, SiteRulePack} from '@/src/core/site-adaptation/types';
import {createCommunitySubscriptionService} from '@/src/services/site-adaptation/communitySubscriptions';

function makeRule(id: string, host: string, extra: Partial<SiteRule> = {}): SiteRule {
    return {
        id,
        name: `Rule ${id}`,
        match: {hosts: [host]},
        mode: 'augment',
        ...extra,
    };
}

function makePack(rules: SiteRule[], profiles?: SiteRulePack['profiles']): SiteRulePack {
    return profiles ? {version: 1, profiles, rules} : {version: 1, rules};
}

describe('site-adaptation multi-source subscription domain', () => {
    it('validates HTTPS-only public subscription URLs and tiered rule packs', () => {
        expect(validateSubscriptionUrl('https://rules.example.com/community/pack.json/')).toBe(
            'https://rules.example.com/community/pack.json',
        );
        expect(validateSubscriptionUrl('http://rules.example.com/pack.json')).toBeNull();
        expect(validateSubscriptionUrl('https://127.0.0.1/pack.json')).toBeNull();
        expect(validateSubscriptionUrl('https://user:pass@rules.example.com/pack.json')).toBeNull();
        expect(validateSubscriptionUrl('https://rules.example.com/pack.json?a=1')).toBeNull();
        expect(validateSubscriptionUrl(42)).toBeNull();

        const validPack = makePack([makeRule('r1', 'news.example.com')]);
        expect(validateSiteRulePack(validPack)).toEqual({ok: true, pack: validPack});
        expect(validateSiteRulePack({version: 2, rules: []}).ok).toBe(false);

        const protectedIds = new Set(['builtin-core']);
        const communityOk = validateSiteRulePack(validPack, 'community', protectedIds);
        expect(communityOk).toEqual({ok: true, pack: validPack});

        const communityProtected = validateSiteRulePack(
            makePack([makeRule('builtin-core', 'news.example.com')]),
            'community',
            protectedIds,
        );
        expect(communityProtected.ok).toBe(false);

        const communityAllScopes = validateSiteRulePack(
            makePack([makeRule('c-all', 'news.example.com', {allScopes: true})]),
            'community',
            protectedIds,
        );
        expect(communityAllScopes.ok).toBe(false);
    });

    it('manages registry registration, validation, toggling, and removal immutably', () => {
        let registry = createSubscriptionRegistry();
        expect(registry).toEqual({version: 1, sources: []});

        expect(registerSubscriptionSource(registry, {
            id: 'bad id',
            name: 'Bad',
            url: 'https://rules.example.com/a.json',
            tier: 'community',
        })).toEqual({ok: false, reason: 'invalid-source-id'});

        expect(registerSubscriptionSource(registry, {
            id: '__proto__',
            name: 'Bad',
            url: 'https://rules.example.com/a.json',
            tier: 'community',
        })).toEqual({ok: false, reason: 'invalid-source-id'});

        expect(registerSubscriptionSource(registry, {
            id: 'empty-name',
            name: '   ',
            url: 'https://rules.example.com/a.json',
            tier: 'community',
        })).toEqual({ok: false, reason: 'invalid-source-name'});

        expect(registerSubscriptionSource(registry, {
            id: 'long-name',
            name: 'n'.repeat(121),
            url: 'https://rules.example.com/a.json',
            tier: 'community',
        })).toEqual({ok: false, reason: 'invalid-source-name'});

        expect(registerSubscriptionSource(registry, {
            id: 'http-source',
            name: 'Insecure',
            url: 'http://rules.example.com/a.json',
            tier: 'community',
        })).toEqual({ok: false, reason: 'invalid-subscription-url'});

        for (const badPriority of [1.5, -1001, 1001]) {
            expect(registerSubscriptionSource(registry, {
                id: 'bad-prio',
                name: 'Prio',
                url: 'https://rules.example.com/a.json',
                tier: 'community',
                priority: badPriority,
            })).toEqual({ok: false, reason: 'invalid-priority'});
        }

        const addedOfficial = registerSubscriptionSource(registry, {
            id: 'official-main',
            name: 'Official Rules',
            url: 'https://read.thinkstu.com/site-rules/official.json',
            tier: 'official',
        });
        expect(addedOfficial.ok).toBe(true);
        registry = addedOfficial.ok ? addedOfficial.value : registry;

        expect(registerSubscriptionSource(registry, {
            id: 'official-main',
            name: 'Duplicate',
            url: 'https://read.thinkstu.com/site-rules/dup.json',
            tier: 'official',
        })).toEqual({ok: false, reason: 'duplicate-source-id'});

        const addedCommunity = registerSubscriptionSource(registry, {
            id: 'community-cn',
            name: 'Community CN',
            url: 'https://community.example.com/cn.json',
            tier: 'community',
            enabled: false,
            priority: 10,
        });
        expect(addedCommunity.ok).toBe(true);
        registry = addedCommunity.ok ? addedCommunity.value : registry;
        expect(registry.sources[1]?.enabled).toBe(false);

        const toggled = setSubscriptionSourceEnabled(registry, 'community-cn', true);
        expect(toggled.ok).toBe(true);
        expect(toggled.ok && toggled.value.sources[1]?.enabled).toBe(true);
        expect(setSubscriptionSourceEnabled(registry, 'missing', false)).toEqual({ok: false, reason: 'source-not-found'});

        const removed = removeSubscriptionSource(registry, 'community-cn');
        expect(removed.ok).toBe(true);
        expect(removed.ok && removed.value.sources.map((s) => s.id)).toEqual(['official-main']);
        expect(removeSubscriptionSource(registry, 'missing')).toEqual({ok: false, reason: 'source-not-found'});

        // 达到上限后拒绝新增订阅源。
        let full = createSubscriptionRegistry();
        for (let i = 0; i < SUBSCRIPTION_REGISTRY_LIMITS.maxSources; i++) {
            const res = registerSubscriptionSource(full, {
                id: `src-${i}`,
                name: `Source ${i}`,
                url: `https://rules.example.com/${i}.json`,
                tier: 'community',
            });
            expect(res.ok).toBe(true);
            if (res.ok) full = res.value;
        }
        expect(registerSubscriptionSource(full, {
            id: 'src-overflow',
            name: 'Overflow',
            url: 'https://rules.example.com/overflow.json',
            tier: 'community',
        })).toEqual({ok: false, reason: 'too-many-sources'});
    });

    it('enforces version monotonicity, SHA-256 verification, failure isolation, and single-source rollback', () => {
        let registry = createSubscriptionRegistry();
        registry = (registerSubscriptionSource(registry, {
            id: 'official',
            name: 'Official',
            url: 'https://read.thinkstu.com/official.json',
            tier: 'official',
        }) as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        registry = (registerSubscriptionSource(registry, {
            id: 'comm-a',
            name: 'Community A',
            url: 'https://community.example.com/a.json',
            tier: 'community',
        }) as {ok: true; value: SiteRuleSubscriptionRegistry}).value;

        const packV1 = makePack([makeRule('rule-a', 'a.example.com')]);
        const rawV1 = JSON.stringify(packV1);
        const shaV1 = computeSiteRulePackSha256(rawV1);

        expect(commitSubscriptionSnapshot(registry, 'missing', {
            rawText: rawV1, pack: packV1, version: 1, now: 100,
        })).toEqual({ok: false, reason: 'source-not-found'});

        expect(commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: rawV1, pack: packV1, version: 0, now: 100,
        })).toEqual({ok: false, reason: 'invalid-version'});

        expect(commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: rawV1, pack: packV1, version: 1, expectedSha256: 'not-hex', now: 100,
        })).toEqual({ok: false, reason: 'sha256-mismatch'});

        expect(commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: rawV1, pack: packV1, version: 1, expectedSha256: '0'.repeat(64), now: 100,
        })).toEqual({ok: false, reason: 'sha256-mismatch'});

        expect(commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: rawV1,
            pack: makePack([makeRule('protected', 'a.example.com')]),
            version: 1,
            now: 100,
            protectedRuleIds: new Set(['protected']),
        })).toEqual({ok: false, reason: 'invalid-pack:$'});

        // 尚未有快照时收到 304 应只更新检查时间。
        const notModEmpty = recordSubscriptionNotModified(registry, 'comm-a', 90, '"etag-0"');
        expect(notModEmpty.ok && notModEmpty.value.sources[1]?.active).toBeNull();
        expect(recordSubscriptionNotModified(registry, 'missing', 90)).toEqual({ok: false, reason: 'source-not-found'});

        // 提交 v1（带大写 SHA-256 校验）。
        const c1 = commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: rawV1,
            pack: packV1,
            version: 1,
            expectedSha256: ` ${shaV1.toUpperCase()} `,
            now: 100,
        });
        expect(c1.ok).toBe(true);
        registry = (c1 as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        expect(registry.sources[1]?.active?.etag).toBeNull();
        expect(rollbackSubscriptionSource(registry, 'comm-a', 105)).toEqual({ok: false, reason: 'no-previous-snapshot'});
        expect(rollbackSubscriptionSource(registry, 'missing', 105)).toEqual({ok: false, reason: 'source-not-found'});

        // 同版本同内容重复提交不覆盖 previous。
        const c1Repeat = commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: rawV1, pack: packV1, version: 1, etag: '"v1"', now: 110,
        });
        expect(c1Repeat.ok).toBe(true);
        registry = (c1Repeat as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        expect(registry.sources[1]?.previous).toBeNull();

        // 304 保留或更新 ETag。
        const nmKeep = recordSubscriptionNotModified(registry, 'comm-a', 115);
        expect(nmKeep.ok && nmKeep.value.sources[1]?.active?.etag).toBe('"v1"');
        const nmUpdate = recordSubscriptionNotModified(registry, 'comm-a', 116, '"v1-new"');
        expect(nmUpdate.ok && nmUpdate.value.sources[1]?.active?.etag).toBe('"v1-new"');

        // 同版本不同内容更新会触发 previous 保存；升级到 v2 并测试版本降级拒绝。
        const packV2 = makePack([makeRule('rule-a', 'b.example.com')]);
        const rawV2 = JSON.stringify(packV2);
        const c2 = commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: rawV2, pack: packV2, version: 2, etag: '"v2"', now: 120,
        });
        expect(c2.ok).toBe(true);
        registry = (c2 as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        expect(registry.sources[1]?.previous?.version).toBe(1);

        // 克隆包含 active 与 previous 的初始注册表。
        const cloned = createSubscriptionRegistry(registry.sources);
        expect(cloned.sources[1]?.previous?.version).toBe(1);

        expect(commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: rawV1, pack: packV1, version: 1, now: 125,
        })).toEqual({ok: false, reason: 'version-downgrade'});

        // 同版本哈希变化也记录 previous。
        const packV2b = makePack([makeRule('rule-a', 'c.example.com')]);
        const c2b = commitSubscriptionSnapshot(registry, 'comm-a', {
            rawText: JSON.stringify(packV2b), pack: packV2b, version: 2, etag: '"v2b"', now: 130,
        });
        expect(c2b.ok).toBe(true);
        registry = (c2b as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        expect(registry.sources[1]?.previous?.etag).toBe('"v2"');

        // 单源记录失败不影响 official。
        expect(recordSubscriptionFailure(registry, 'missing', 'net', 135)).toEqual({ok: false, reason: 'source-not-found'});
        const failed = recordSubscriptionFailure(registry, 'comm-a', 'network-error', 135);
        expect(failed.ok).toBe(true);
        registry = (failed as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        expect(registry.sources[0]?.lastError).toBeNull();
        expect(registry.sources[1]?.lastError).toBe('network-error');

        // 单源独立回滚仅恢复 comm-a。
        const rolled = rollbackSubscriptionSource(registry, 'comm-a', 140);
        expect(rolled.ok).toBe(true);
        registry = (rolled as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        expect(registry.sources[1]?.active?.etag).toBe('"v2"');
        expect(registry.sources[1]?.previous).toBeNull();
        expect(registry.sources[1]?.lastError).toBeNull();
        expect(registry.sources[0]?.active).toBeNull();

        expect(isSignedPayloadEnvelope({version: 1, payload: '{}'})).toBe(true);
        expect(isSignedPayloadEnvelope(null)).toBe(false);
        expect(isSignedPayloadEnvelope({version: 1})).toBe(false);
    });

    it('merges layered sources deterministically with user > official > community > builtin priority', () => {
        let registry = createSubscriptionRegistry();
        for (const item of [
            {id: 'comm-b', name: 'Comm B', url: 'https://community.example.com/b.json', tier: 'community' as const, priority: 5},
            {id: 'comm-a', name: 'Comm A', url: 'https://community.example.com/a.json', tier: 'community' as const, priority: 5},
            {id: 'comm-low', name: 'Comm Low', url: 'https://community.example.com/low.json', tier: 'community' as const, priority: 1},
            {id: 'comm-disabled', name: 'Comm Off', url: 'https://community.example.com/off.json', tier: 'community' as const, enabled: false},
            {id: 'comm-empty', name: 'Comm Empty', url: 'https://community.example.com/empty.json', tier: 'community' as const},
            {id: 'official-main', name: 'Official', url: 'https://read.thinkstu.com/official.json', tier: 'official' as const, priority: 0},
        ]) {
            registry = (registerSubscriptionSource(registry, item) as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        }

        const commit = (id: string, pack: SiteRulePack) => {
            registry = (commitSubscriptionSnapshot(registry, id, {
                rawText: JSON.stringify(pack), pack, version: 1, now: 1000,
            }) as {ok: true; value: SiteRuleSubscriptionRegistry}).value;
        };

        commit('comm-low', makePack([
            makeRule('shared', 'low.example.com'),
            makeRule('protected-core', 'hijack.example.com'),
            makeRule('tie-rule', 'low-tie.example.com'),
        ], {p1: {protect: ['.low']}}));
        commit('comm-a', makePack([makeRule('tie-rule', 'a-tie.example.com')]));
        commit('comm-b', makePack([makeRule('tie-rule', 'b-tie.example.com')]));
        commit('comm-disabled', makePack([makeRule('disabled-src-rule', 'off.example.com')]));
        commit('official-main', makePack([
            makeRule('shared', 'official.example.com'),
            makeRule('user-override', 'official-override.example.com'),
            makeRule('to-disable', 'disable.example.com'),
        ], {p1: {protect: ['.official']}}));

        const merged = mergeSubscriptionRulePacks({
            registry,
            builtinPack: makePack([
                makeRule('protected-core', 'builtin.example.com'),
                makeRule('builtin-only', 'base.example.com'),
            ]),
            userPack: makePack([makeRule('user-override', 'user.example.com')]),
            disabledRuleIds: ['to-disable'],
            protectedRuleIds: new Set(['protected-core']),
        });

        const byId = new Map(merged.rules.map((r) => [r.id, r.match.hosts[0]]));
        expect(byId.get('protected-core')).toBe('builtin.example.com');
        expect(byId.get('builtin-only')).toBe('base.example.com');
        expect(byId.get('tie-rule')).toBe('b-tie.example.com');
        expect(byId.get('shared')).toBe('official.example.com');
        expect(byId.get('user-override')).toBe('user.example.com');
        expect(byId.has('to-disable')).toBe(false);
        expect(byId.has('disabled-src-rule')).toBe(false);
        expect(merged.profiles?.p1).toEqual({protect: ['.official']});

        // 无 profiles 且无可选层时返回紧凑结构。
        const minimal = mergeSubscriptionRulePacks({registry: createSubscriptionRegistry()});
        expect(minimal).toEqual({version: 1, rules: []});
    });
});

describe('community subscription orchestration service', () => {
    function createHarness(options: {
        useDefaults?: boolean;
        protectedRuleIds?: ReadonlySet<string>;
    } = {}) {
        let stored = createSubscriptionRegistry();
        const fetchMock = vi.fn<typeof fetch>();
        let tick = 1000;
        const service = createCommunitySubscriptionService(
            options.useDefaults
                ? {
                    fetch: fetchMock,
                    readRegistry: async () => stored,
                    writeRegistry: async (next) => { stored = next; },
                }
                : {
                    fetch: fetchMock,
                    readRegistry: async () => stored,
                    writeRegistry: async (next) => { stored = next; },
                    now: () => ++tick,
                    timeoutMs: 5000,
                    protectedRuleIds: options.protectedRuleIds ?? new Set(['core-protected']),
                },
        );
        return {service, fetchMock, getStored: () => stored};
    }

    it('orchestrates add, enable/disable, ETag 304, envelope SHA-256, rollback, and merged pack', async () => {
        const {service, fetchMock} = createHarness();

        expect((await service.addSource({
            id: 'official-main',
            name: 'Official Main',
            url: 'https://read.thinkstu.com/site-rules/official.json',
            tier: 'official',
        })).ok).toBe(true);
        expect((await service.addSource({
            id: 'comm-1',
            name: 'Community 1',
            url: 'https://community.example.com/rules.json',
            tier: 'community',
        })).ok).toBe(true);
        expect((await service.addSource({
            id: 'bad',
            name: 'Bad',
            url: 'http://insecure.example.com/rules.json',
            tier: 'community',
        })).ok).toBe(false);

        const officialPack = makePack([makeRule('shared-id', 'official.example.com')]);
        const officialRaw = JSON.stringify(officialPack);
        const officialSha = computeSiteRulePackSha256(officialRaw);

        const commPackV1 = makePack([
            makeRule('shared-id', 'community.example.com'),
            makeRule('comm-only', 'comm-v1.example.com'),
        ]);
        const commPayloadV1 = JSON.stringify(commPackV1);
        const commEnvelopeV1 = JSON.stringify({
            version: 1,
            payload: commPayloadV1,
            sha256: computeSiteRulePackSha256(commPayloadV1),
        });

        fetchMock
            .mockResolvedValueOnce(new Response(officialRaw, {
                status: 200,
                headers: {etag: '"off-1"', 'x-rule-version': '3', 'x-rule-sha256': officialSha},
            }))
            .mockResolvedValueOnce(new Response(commEnvelopeV1, {
                status: 200,
                headers: {etag: '"comm-1"'},
            }));

        const firstResults = await service.refreshAll();
        expect(firstResults).toEqual([
            {sourceId: 'official-main', tier: 'official', status: 'updated', version: 3},
            {sourceId: 'comm-1', tier: 'community', status: 'updated', version: 1},
        ]);

        // 第二次刷新发送 If-None-Match 并处理 304 Not Modified。
        fetchMock.mockResolvedValueOnce(new Response(null, {status: 304, headers: {etag: '"off-1b"'}}));
        const notMod = await service.refreshSource('official-main');
        expect(notMod).toEqual({sourceId: 'official-main', tier: 'official', status: 'not-modified', version: 3});
        expect(fetchMock).toHaveBeenLastCalledWith(
            'https://read.thinkstu.com/site-rules/official.json',
            expect.objectContaining({
                headers: expect.objectContaining({'If-None-Match': '"off-1"'}),
            }),
        );

        // 社区源升级到 v2（空白 x-rule-sha256 视为未指定）。
        const commPackV2 = makePack([makeRule('comm-only', 'comm-v2.example.com')]);
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(commPackV2), {
            status: 200,
            headers: {etag: '"comm-2"', 'x-rule-sha256': '   '},
        }));
        const upgraded = await service.refreshSource('comm-1');
        expect(upgraded).toEqual({sourceId: 'comm-1', tier: 'community', status: 'updated', version: 2});

        const mergedBeforeRollback = await service.getMergedPack();
        expect(mergedBeforeRollback.rules.find((r) => r.id === 'shared-id')?.match.hosts).toEqual(['official.example.com']);
        expect(mergedBeforeRollback.rules.find((r) => r.id === 'comm-only')?.match.hosts).toEqual(['comm-v2.example.com']);

        // 独立回滚社区源，官方源保持 v3 不受影响。
        const rolled = await service.rollbackSource('comm-1');
        expect(rolled.ok).toBe(true);
        const reg = await service.getRegistry();
        expect(reg.sources.find((s) => s.id === 'official-main')?.active?.version).toBe(3);
        expect(reg.sources.find((s) => s.id === 'comm-1')?.active?.version).toBe(1);

        const mergedWithUser = await service.getMergedPack({
            userPack: makePack([makeRule('shared-id', 'user.example.com')]),
            disabledRuleIds: ['comm-only'],
        });
        expect(mergedWithUser.rules.map((r) => [r.id, r.match.hosts[0]])).toEqual([
            ['shared-id', 'user.example.com'],
        ]);

        // 启停与删除编排。
        expect((await service.setSourceEnabled('comm-1', false)).ok).toBe(true);
        expect(await service.refreshSource('comm-1')).toEqual({
            sourceId: 'comm-1',
            tier: 'community',
            status: 'skipped-disabled',
        });
        expect((await service.removeSource('comm-1')).ok).toBe(true);
        expect(await service.refreshSource('comm-1')).toEqual({
            sourceId: 'comm-1',
            tier: 'community',
            status: 'failed',
            reason: 'source-not-found',
        });
    });

    it('isolates community failures from official sources and covers all transport, bound, and validation errors', async () => {
        const {service, fetchMock} = createHarness({useDefaults: true});
        await service.addSource({
            id: 'comm-fail',
            name: 'Community Fail',
            url: 'https://community.example.com/fail.json',
            tier: 'community',
        });
        await service.addSource({
            id: 'official-ok',
            name: 'Official OK',
            url: 'https://read.thinkstu.com/ok.json',
            tier: 'official',
        });

        // 1. 社区超时，官方照常成功。
        const timeoutErr = new Error('timed out');
        timeoutErr.name = 'TimeoutError';
        const okPack = makePack([makeRule('ok-rule', 'ok.example.com')]);
        fetchMock
            .mockRejectedValueOnce(timeoutErr)
            .mockResolvedValueOnce(new Response(JSON.stringify(okPack), {status: 200}));
        const allRes = await service.refreshAll();
        expect(allRes[0]).toEqual({sourceId: 'comm-fail', tier: 'community', status: 'failed', reason: 'timeout'});
        expect(allRes[1]).toEqual({sourceId: 'official-ok', tier: 'official', status: 'updated', version: 1});

        // 2. 通用网络异常。
        fetchMock.mockRejectedValueOnce(new Error('offline'));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'network-error'});

        // 3. 重定向被拦截。
        const redirectedResponse = new Response('redirected', {status: 200});
        Object.defineProperty(redirectedResponse, 'redirected', {value: true});
        fetchMock.mockResolvedValueOnce(redirectedResponse);
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'redirect-blocked'});

        // 4. 非 2xx HTTP 状态（同时覆盖 discardBody cancel 异常分支）。
        fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
            start(controller) { controller.enqueue(Uint8Array.of(65)); },
            cancel() { throw new Error('transport already closed'); },
        }), {status: 503}));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'http-503'});

        // 5. 空响应体、Content-Length 越界、流式体积越界、无效 UTF-8（含 cancel 抛出）。
        fetchMock.mockResolvedValueOnce(new Response(null, {status: 200}));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'empty-body'});

        fetchMock.mockResolvedValueOnce(new Response('big', {
            status: 200,
            headers: {'content-length': String(SUBSCRIPTION_REGISTRY_LIMITS.maxCommunityBytes + 1)},
        }));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'response-too-large'});

        fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(SUBSCRIPTION_REGISTRY_LIMITS.maxCommunityBytes + 1), {
            status: 200,
        }));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'response-too-large'});

        fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
            start(controller) { controller.enqueue(Uint8Array.of(255)); },
            cancel() { throw new Error('broken pipe'); },
        }), {status: 200}));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'read-error'});

        // 6. 非法 JSON、非法信封 payload、非法规则包、非法版本头 / SHA-256 不匹配。
        fetchMock.mockResolvedValueOnce(new Response('{bad-json', {status: 200}));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'invalid-json'});

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({version: 1, payload: '{bad'}), {status: 200}));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'invalid-envelope-payload'});

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            version: 1,
            rules: [makeRule('evil', 'evil.example.com', {allScopes: true})],
        }), {status: 200}));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'invalid-pack:$'});

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(okPack), {
            status: 200,
            headers: {'x-rule-version': 'not-a-number'},
        }));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'invalid-version'});

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(okPack), {
            status: 200,
            headers: {'x-rule-sha256': '0'.repeat(64)},
        }));
        expect(await service.refreshSource('comm-fail')).toMatchObject({status: 'failed', reason: 'sha256-mismatch'});

        // 官方源始终完好无损。
        const registry = await service.getRegistry();
        expect(registry.sources.find((s) => s.id === 'official-ok')?.active?.pack).toEqual(okPack);
        expect(registry.sources.find((s) => s.id === 'official-ok')?.lastError).toBeNull();
    });
});
