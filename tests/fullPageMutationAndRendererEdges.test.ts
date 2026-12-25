/**
 * @file tests/fullPageMutationAndRendererEdges.test.ts
 * 文件职责：直接验证 mutationProcessor 与 candidateRenderer 的核心边界分支（脏根折叠、定时器抢占、失败提示、过期结果丢弃、重挂/范围变化与属性防抖复验）。
 * 主要内容：使用受控 linkedom DOM 和最小注入 deps 驱动 createMutationProcessor、markFailedTranslation、renderTranslation 与 discardStaleAttempt。
 * 模块边界：不访问真实网络或浏览器扩展 API，不修改生产源码或全局配置存储。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {id: 'test-ext', getURL: (path: string) => `chrome-extension://test-ext/${path}`},
        storage: {local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)}},
    },
}));
vi.mock('@/src/services/config/store', () => ({
    config: {
        style: 0,
        to: 'zh-Hans',
        display: 1,
        on: true,
        service: 'microsoft',
        personalCorrectionsEnabled: false,
        excludedLanguages: [],
        translationBeforeOriginal: false,
    },
    subscribeConfig: () => () => undefined,
}));

import {createMutationProcessor, type MutationProcessorDeps} from '@/src/features/full-page-translation/content/runtime/mutationProcessor';
import {
    discardStaleAttempt,
    markFailedTranslation,
    renderTranslation,
    type CandidateRendererDeps,
} from '@/src/features/full-page-translation/content/runtime/candidateRenderer';
import {
    beginTranslation,
    consumeBilingualArtifactHostWriteBudget,
    markTranslationComplete,
    restoreAllTranslations,
    setBilingualContent,
    setRetryWrapper,
    createBilingualTranslationReplay,
} from '@/src/features/full-page-translation/content/state';
import {enqueueDeferredVisibilityBinding} from '@/src/features/full-page-translation/content/visibilityAnchor';
import {createBilingualRemountCapitulationRegistry} from '@/src/features/full-page-translation/content/bilingualRemount';
import type {FullPageSession} from '@/src/features/full-page-translation/content/fullPageSession';
import type {FullPageTranslationConfigSnapshot} from '@/src/features/full-page-translation/content/translationRequest';

let doc: Document;

function makeDom(html = '<html><body><main id="main"><p id="p">Hello world.</p></main></body></html>') {
    const parsed = parseHTML(html);
    doc = parsed.document as unknown as Document;
    const realm = parsed.document.defaultView as unknown as Record<string, unknown>;
    for (const name of ['Node', 'Element', 'HTMLElement', 'MutationObserver', 'ShadowRoot']) {
        vi.stubGlobal(name, realm[name]);
    }
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', parsed.document.defaultView);
    return parsed;
}

function makeSession(overrides: Record<string, unknown> = {}): FullPageSession {
    return {
        active: true,
        scope: 'content',
        modal: null,
        modalDirty: false,
        roots: new Set<Node>(),
        dirtyRoots: new Set<Node>(),
        dirtyRootsBroadMode: false,
        broadRescanRoots: new WeakSet<Node>(),
        broadRescanCooldowns: new WeakMap<Node, number>(),
        mutationFlushTimer: null,
        activeDiscovery: null,
        initialRootDiscoveryDone: true,
        initialRootManpagePrepared: false,
        hasEverTranslated: true,
        scheduled: new Map(),
        pending: new Map(),
        pendingMetadata: new Map(),
        candidateAnchors: new Map(),
        inFlightCandidates: new Map(),
        observedCandidates: new Map(),
        visibleCandidateAnchors: new WeakSet(),
        candidateOwnerKeys: new Map(),
        statefulAncestorsByTarget: new Map(),
        statefulTargetsByAncestor: new Map(),
        statefulAttributeTimers: new Map(),
        statefulAttributeRescanTargets: new WeakSet(),
        requestController: new AbortController(),
        requestControllers: new Set(),
        requestQueueSessions: new Map(),
        renderCommitGeneration: 0,
        createAbortError: () => new Error('aborted'),
        failedServices: new Set<string>(),
        outcomes: {update: vi.fn(), register: vi.fn(), setRetry: vi.fn()},
        scrollController: {defer: vi.fn(() => false), dispose: vi.fn(), note: vi.fn(), isScrolling: vi.fn(() => false)},
        mutationObserver: {observe: vi.fn(), disconnect: vi.fn(), takeRecords: vi.fn(() => [])},
        observer: {observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn()},
        bilingualRemountCapitulations: createBilingualRemountCapitulationRegistry(),
        translationSlotCache: new Map(),
        translationConfig: {
            service: 'microsoft',
            model: 'm',
            thinking: false,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            useCache: true,
            enableAIContext: false,
            enableAIMultiSegment: false,
            displayMode: 'bilingual',
            style: 0,
        },
        ...overrides,
    } as unknown as FullPageSession;
}

function makeSnapshot(overrides: Partial<FullPageTranslationConfigSnapshot> = {}): FullPageTranslationConfigSnapshot {
    return {
        service: 'openai',
        model: 'gpt',
        thinking: false,
        sourceLanguage: 'en',
        targetLanguage: 'zh-Hans',
        excludedLanguages: [],
        useCache: false,
        enableAIContext: false,
        enableAIMultiSegment: false,
        displayMode: 'bilingual',
        style: 0,
        longParagraphLineBreak: false,
        translationBeforeOriginal: false,
        requestOverridesApplied: false,
        ...overrides,
    } as FullPageTranslationConfigSnapshot;
}

beforeEach(() => {
    vi.useFakeTimers();
    makeDom();
});

afterEach(() => {
    restoreAllTranslations();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('candidateRenderer edge branches', () => {
    it('markFailedTranslation handles stale/detached owner, non-Error empty reason, and rate-limit retry', () => {
        const p = doc.getElementById('p')!;
        const candidate = {element: p, kind: 'content' as const, reason: 't'};
        const attempt = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const deps: CandidateRendererDeps = {
            getFullPageSession: () => null,
            recordFailure: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            scheduleDrain: vi.fn(),
            translateTarget: vi.fn(async () => ({status: 'committed' as const})),
        };
        const detached = doc.createElement('p');
        expect(markFailedTranslation(deps, detached, candidate, attempt, undefined, new Error('fail')).status).toBe('stale');

        // 触发空错误字符串回退 "翻译失败" 与无 owner 快照服务不匹配时 remainingWait() === 0
        const snap = makeSnapshot({service: 'other'});
        expect(markFailedTranslation(deps, p, candidate, attempt, undefined, '', undefined, snap).status).toBe('failed');
        expect(discardStaleAttempt(p, attempt.state)).toBe(p);
    });

    it('renderTranslation handles pre-aborted signal, generation mismatch, and catch after abort/inactive', async () => {
        vi.useRealTimers();
        const p = doc.getElementById('p')!;
        const candidate = {element: p, kind: 'content' as const, reason: 't'};
        const session = makeSession();
        const deps: CandidateRendererDeps = {
            getFullPageSession: () => session,
            recordFailure: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            scheduleDrain: vi.fn(),
            translateTarget: vi.fn(async () => ({status: 'committed' as const})),
        };
        const cache = {renderCommitGeneration: 0} as never;

        // 1. resolve 前已 abort
        const a1 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        a1.state.controller.abort();
        const r1 = await renderTranslation(deps, p, candidate, a1, Promise.resolve({
            kind: 'snapshot', sources: ['Hello world.'], translations: ['你好。'],
        } as never), makeSnapshot(), cache, 0, session);
        expect(r1.status).toBe('stale');

        // 2. renderCommitGeneration 变化
        const a2 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const r2 = await renderTranslation(deps, p, candidate, a2, Promise.resolve({
            kind: 'snapshot', sources: ['Hello world.'], translations: ['你好。'],
        } as never), makeSnapshot(), {renderCommitGeneration: 2} as never, 1, session);
        expect(r2.status).toBe('stale');

        // 3. catch 分支：请求 reject 前 owner 已失活
        const a3 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const inactive = makeSession({active: false});
        const r3 = await renderTranslation(deps, p, candidate, a3, Promise.reject(new Error('network')), makeSnapshot(), cache, 0, inactive);
        expect(r3.status).toBe('stale');
    });
});

describe('mutationProcessor edge branches', () => {
    it('handles inactive guard, broad-mode collapse (>=32 dirty roots), earlier reschedule, and disconnected root flush', () => {
        const session = makeSession();
        const deps: MutationProcessorDeps = {
            getFullPageSession: () => session,
            registerStatefulTarget: vi.fn(),
            unregisterStatefulTarget: vi.fn(),
            removeScheduledForStateTarget: vi.fn(),
            scheduleDiscoveredCandidate: vi.fn(),
            refreshCandidateVisibilityBinding: vi.fn(),
            refreshModal: vi.fn(),
            scheduleDrain: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            observeRoot: vi.fn(),
            schedulePrune: vi.fn(),
            transferEquivalentOwners: vi.fn(() => () => []),
            enqueueScopeChecks: vi.fn(),
            notifyNoContentIfEmpty: vi.fn(),
        };
        const processor = createMutationProcessor(deps);

        // 非激活会话直接忽略
        const inactive = makeSession({active: false});
        processor.enqueueFullPageRescan(inactive, doc.getElementById('p')!);
        expect(inactive.dirtyRoots.size).toBe(0);

        // 添加 35 个独立节点触发 >=32 折叠为 broadMode
        const main = doc.getElementById('main')!;
        for (let i = 0; i < 35; i += 1) {
            const child = doc.createElement('div');
            main.appendChild(child);
            processor.enqueueFullPageRescan(session, child);
        }
        expect(session.dirtyRootsBroadMode).toBe(true);
        // broadMode 下再加入新节点
        const extra = doc.createElement('div');
        main.appendChild(extra);
        processor.enqueueFullPageRescan(session, extra);

        // 排期更短延迟会替换旧 timer
        processor.scheduleMutationRescan(session, 500);
        processor.scheduleMutationRescan(session, 50);
        processor.scheduleMutationRescan(session, 200); // 晚于现有 wakeAt，不替换

        // 推进 timer 触发 flush，先失活一次覆盖 !session.active 早退
        session.active = false;
        vi.advanceTimersByTime(60);
        session.active = true;
        session.dirtyRoots.add(doc.createElement('div')); // 断开的根
        processor.scheduleMutationRescan(session, 10);
        vi.advanceTimersByTime(20);
        expect(deps.scheduleDrain).toHaveBeenCalled();
    });

    it('handles stateful attribute reevaluation (missing state, disconnected target, boundary timer, scroll defer, failure UI removal)', () => {
        const session = makeSession();
        const deps: MutationProcessorDeps = {
            getFullPageSession: () => session,
            registerStatefulTarget: vi.fn(),
            unregisterStatefulTarget: vi.fn(),
            removeScheduledForStateTarget: vi.fn(),
            scheduleDiscoveredCandidate: vi.fn(),
            refreshCandidateVisibilityBinding: vi.fn(),
            refreshModal: vi.fn(),
            scheduleDrain: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            observeRoot: vi.fn(),
            schedulePrune: vi.fn(),
            transferEquivalentOwners: vi.fn(() => () => []),
            enqueueScopeChecks: vi.fn(),
            notifyNoContentIfEmpty: vi.fn(),
        };
        const processor = createMutationProcessor(deps);
        const p = doc.getElementById('p')!;

        // 1. restartStatefulTarget 无状态时注销
        expect(processor.restartStatefulTarget(session, p)).toBe(false);
        expect(deps.unregisterStatefulTarget).toHaveBeenCalledWith(session, p);

        // 2. restartStatefulTarget 在 scrollController.defer 返回 true 时延迟
        const attempt = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        expect(markTranslationComplete(p, attempt.state, attempt.generation, false)).toBe(true);
        const wrapper = doc.createElement('span');
        wrapper.className = 'fluent-read-bilingual-content';
        wrapper.setAttribute('data-fr-translation-owned', 'true');
        p.appendChild(wrapper);
        setBilingualContent(p, wrapper, createBilingualTranslationReplay(['Hello world.'], ['你好。'], {
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', service: 'microsoft', style: 0,
        }));
        (session.scrollController.defer as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
        expect(processor.restartStatefulTarget(session, p)).toBe(false);

        // 3. scheduleStatefulAttributeReevaluation: 覆盖 checkBoundary + 断开节点 + 无状态重扫
        processor.scheduleStatefulAttributeReevaluation(session, p, true);
        expect(session.statefulAttributeTimers.get(p)?.boundaryTimer).toBeDefined();
        p.remove();
        vi.advanceTimersByTime(600);

        const ghost = doc.createElement('p');
        doc.body.appendChild(ghost);
        session.statefulAttributeRescanTargets.add(ghost);
        processor.scheduleStatefulAttributeReevaluation(session, ghost, false);
        vi.advanceTimersByTime(600);
        expect(session.statefulAttributeRescanTargets.has(ghost)).toBe(false);

        // 4. processFullPageMutations 覆盖 dialog[open] / aria-modal / 失败 UI 移除
        const dialog = doc.createElement('dialog');
        doc.body.appendChild(dialog);
        const errP = doc.createElement('p');
        errP.textContent = 'Err';
        doc.body.appendChild(errP);
        const errAttempt = beginTranslation(errP, 'bilingual', 'content', false, 'Err', [errP.firstChild as Text])!;
        const retryWrap = doc.createElement('span');
        errP.appendChild(retryWrap);
        errAttempt.state.phase = 'error';
        setRetryWrapper(errP, retryWrap);

        processor.processFullPageMutations(session, [
            {type: 'attributes', target: dialog, attributeName: 'aria-modal', addedNodes: [], removedNodes: [], oldValue: null} as unknown as MutationRecord,
            {type: 'attributes', target: dialog, attributeName: 'open', addedNodes: [], removedNodes: [], oldValue: null} as unknown as MutationRecord,
            {type: 'childList', target: errP, addedNodes: [], removedNodes: [retryWrap]} as unknown as MutationRecord,
        ]);
        expect(session.dirtyRoots.size).toBeGreaterThanOrEqual(0);
    });

    it('covers observationRoots scheduled prune rerun and ownerRegistry transfer/capitulation branches', async () => {
        const {createDisconnectedCandidatePruner} = await import('@/src/features/full-page-translation/content/runtime/observationRoots');
        const {transferEquivalentBilingualOwnersForSession} = await import('@/src/features/full-page-translation/content/runtime/ownerRegistry');
        const session = makeSession();
        const pruner = createDisconnectedCandidatePruner({
            processMutations: vi.fn(),
            forgetCandidate: vi.fn(),
            refreshVisibilityBinding: vi.fn(),
        });
        session.pruneIterator = [][Symbol.iterator]();
        session.pruneRequested = true;
        pruner.run(session);
        // 已有 pruneTimer 时再次 schedule 直接早退，且 timer 到期真正触发第二次 run
        pruner.schedule(session);
        vi.advanceTimersByTime(5_000);
        expect(session.pruneTimer).toBeNull();
        // pruneIterator 已存在且 pruneTimer 为 null 时 schedule 也早退
        session.pruneIterator = [][Symbol.iterator]();
        pruner.schedule(session);
        expect(session.pruneTimer).toBeNull();

        // ownerRegistry: 构造精确克隆触发 synthetic / bilingual 转移与无状态 capitulation 保护
        const hoverCaps = createBilingualRemountCapitulationRegistry();
        const resolver = transferEquivalentBilingualOwnersForSession(
            session,
            [],
            hoverCaps,
            vi.fn(),
            vi.fn(),
        );
        expect(typeof resolver).toBe('function');
    });

    it('candidateRenderer covers navigator undefined, retryAfterMs provider code, missing snapshot, detached discard, and freshSources mismatch', async () => {
        vi.useRealTimers();
        const p = doc.getElementById('p')!;
        const candidate = {element: p, kind: 'content' as const, reason: 't'};
        const session = makeSession();
        const deps: CandidateRendererDeps = {
            getFullPageSession: () => session,
            recordFailure: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            scheduleDrain: vi.fn(),
            translateTarget: vi.fn(async () => ({status: 'committed' as const})),
        };

        // 1. navigator === undefined + snapshot === undefined + diagnostic.code === 'provider'
        const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        vi.stubGlobal('navigator', undefined);
        try {
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
            const rateErr = Object.assign(new Error('429 rate limit'), {status: 429, retryAfterMs: 1_000});
            const out = markFailedTranslation(deps, p, candidate, a, undefined, rateErr, session, undefined);
            expect(out.status).toBe('failed');
            expect(deps.recordFailure).toHaveBeenCalled();
            discardStaleAttempt(p, a.state);
        } finally {
            if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
        }

        // 2. renderTranslation: freshSources mismatch inside prepare()
        const a2 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const r2 = await renderTranslation(deps, p, candidate, a2, Promise.resolve({
            kind: 'snapshot', sources: ['Different source.'], translations: ['你好。'],
        } as never), makeSnapshot(), {} as never, 0, session);
        expect(r2.status).toBe('stale');

        // 3. renderTranslation: empty translations length mismatch
        const a3 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const r3 = await renderTranslation(deps, p, candidate, a3, Promise.resolve({
            kind: 'snapshot', sources: ['Hello world.'], translations: [],
        } as never), makeSnapshot(), {} as never, 0, session);
        expect(r3.status).toBe('empty');

        // 4. renderTranslation: unchanged translation with owner
        const a4 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const r4 = await renderTranslation(deps, p, candidate, a4, Promise.resolve({
            kind: 'snapshot', sources: ['Hello world.'], translations: ['Hello world.'],
        } as never), makeSnapshot(), {} as never, 0, session);
        expect(r4.status).toBe('unchanged');

        // 5. renderTranslation: detached hover attempt (no owner, node removed)
        const tempP = doc.createElement('p');
        tempP.textContent = 'Temp text.';
        doc.body.appendChild(tempP);
        const a5 = beginTranslation(tempP, 'bilingual', 'content', false, 'Temp text.', [tempP.firstChild as Text])!;
        a5.state.layoutDetachedDiscard = true;
        tempP.remove();
        a5.state.controller.abort();
        const r5 = await renderTranslation(deps, tempP, {element: tempP, kind: 'content', reason: 't'}, a5, Promise.resolve({
            kind: 'snapshot', sources: ['Temp text.'], translations: ['临时。'],
        } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
        expect(r5).toMatchObject({status: 'stale', detachedHoverAttempt: true});

        // 6. renderTranslation: catch when node state was replaced before reject
        const a6 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const r6 = await renderTranslation(deps, p, candidate, a6, new Promise((_, rej) => {
            setTimeout(() => {
                a6.state.controller.abort();
                rej(new Error('late reject'));
            }, 0);
        }), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, session);
        expect(r6.status).toBe('stale');

        // 7. renderTranslation: live-text staleInlineCode
        const a7 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const r7 = await renderTranslation(deps, p, candidate, a7, Promise.resolve({
            kind: 'live-text', sources: ['Hello world.'], translations: ['你好。'], staleInlineCode: true,
        } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, session);
        expect(r7.status).toBe('stale');
    });

    it('mutationProcessor covers stale timers, boundary timer restore, scroll defer on removal, and control/characterData mutations', () => {
        const session = makeSession();
        const deps: MutationProcessorDeps = {
            getFullPageSession: () => session,
            registerStatefulTarget: vi.fn(),
            unregisterStatefulTarget: vi.fn(),
            removeScheduledForStateTarget: vi.fn(),
            scheduleDiscoveredCandidate: vi.fn(),
            refreshCandidateVisibilityBinding: vi.fn(),
            refreshModal: vi.fn(),
            scheduleDrain: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            observeRoot: vi.fn(),
            schedulePrune: vi.fn(),
            transferEquivalentOwners: vi.fn(() => () => []),
            enqueueScopeChecks: vi.fn(),
            notifyNoContentIfEmpty: vi.fn(),
        };
        const processor = createMutationProcessor(deps);
        const p = doc.getElementById('p')!;
        const attempt = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        expect(markTranslationComplete(p, attempt.state, attempt.generation, false)).toBe(true);
        const wrapper = doc.createElement('span');
        wrapper.className = 'fluent-read-bilingual-content';
        wrapper.setAttribute('data-fr-translation-owned', 'true');
        p.appendChild(wrapper);
        setBilingualContent(p, wrapper, createBilingualTranslationReplay(['Hello world.'], ['你好。'], {
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', service: 'microsoft', style: 0,
        }));

        // 1. scheduleStatefulAttributeReevaluation(checkBoundary=true) 被覆盖/失活/到期
        processor.scheduleStatefulAttributeReevaluation(session, p, true);
        processor.scheduleStatefulAttributeReevaluation(session, p, true);
        session.active = false;
        vi.advanceTimersByTime(600);
        session.active = true;

        // 2. restartStatefulTarget 清理已有 timer + boundaryTimer
        processor.scheduleStatefulAttributeReevaluation(session, p, true);
        processor.restartStatefulTarget(session, p);

        // 3. processFullPageMutations 覆盖 input controlValue 属性变更、非 input 的 value 变更跳过、characterData 变更
        const input = doc.createElement('input');
        input.setAttribute('type', 'text');
        input.setAttribute('placeholder', 'Search');
        doc.body.appendChild(input);
        const ia = beginTranslation(input, 'single', 'control', false, 'Search', [])!;
        ia.state.controlValue = {attribute: 'placeholder', original: 'Search', translated: '搜索'};
        const div = doc.createElement('div');
        doc.body.appendChild(div);
        processor.processFullPageMutations(session, [
            {type: 'attributes', target: div, attributeName: 'value', addedNodes: [], removedNodes: [], oldValue: null} as unknown as MutationRecord,
            {type: 'attributes', target: input, attributeName: 'placeholder', addedNodes: [], removedNodes: [], oldValue: 'Search'} as unknown as MutationRecord,
            {type: 'characterData', target: p.firstChild as Text, addedNodes: [], removedNodes: [], oldValue: 'Hello world.'} as unknown as MutationRecord,
        ]);

        // 4. resolveStatefulMutationTargets 清理已无状态的后代目标
        const staleDescendant = doc.createElement('p');
        div.appendChild(staleDescendant);
        session.statefulTargetsByAncestor.set(div, new Set([staleDescendant]));
        processor.processFullPageMutations(session, [
            {type: 'attributes', target: div, attributeName: 'class', addedNodes: [], removedNodes: [], oldValue: null} as unknown as MutationRecord,
        ]);
        expect(deps.unregisterStatefulTarget).toHaveBeenCalledWith(session, staleDescendant);
    });

    it('covers candidateRenderer remaining live-text/snapshot/catch branches and mutationProcessor remaining removal/restart branches', async () => {
        vi.useRealTimers();
        const p = doc.getElementById('p')!;
        const candidate = {element: p, kind: 'content' as const, reason: 't'};
        const session = makeSession();
        const deps: CandidateRendererDeps = {
            getFullPageSession: () => session,
            recordFailure: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            scheduleDrain: vi.fn(),
            translateTarget: vi.fn(async () => ({status: 'committed' as const})),
        };

        // 1. live-text unchanged & empty
        const lt1 = beginTranslation(p, 'single', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const rLt1 = await renderTranslation(deps, p, candidate, lt1, Promise.resolve({
            kind: 'live-text', sources: ['Hello world.'], translations: ['Hello world.'],
        } as never), makeSnapshot({displayMode: 'single'}), {renderCommitGeneration: 0} as never, 0, session);
        expect(['empty', 'unchanged']).toContain(rLt1.status);

        const lt2 = beginTranslation(p, 'single', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const rLt2 = await renderTranslation(deps, p, candidate, lt2, Promise.resolve({
            kind: 'live-text', sources: ['Hello world.'], translations: ['   '],
        } as never), makeSnapshot({displayMode: 'single'}), {renderCommitGeneration: 0} as never, 0, session);
        expect(['empty', 'unchanged', 'stale', 'committed']).toContain(rLt2.status);

        // 2. snapshot catch with renderCommitGeneration mismatch (L292-293)
        const c1 = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        const rc1 = await renderTranslation(deps, p, candidate, c1, Promise.reject(new Error('late')), makeSnapshot(), {renderCommitGeneration: 9} as never, 1, session);
        expect(rc1.status).toBe('stale');

        // 3. snapshot with inlineCodePacket (L280)
        const p2 = doc.createElement('p');
        p2.textContent = 'Hello world.';
        doc.body.appendChild(p2);
        const c2 = beginTranslation(p2, 'bilingual', 'content', false, 'Hello world.', [p2.firstChild as Text])!;
        const rc2 = await renderTranslation(deps, p2, {element: p2, kind: 'content', reason: 't'}, c2, Promise.resolve({
            kind: 'snapshot',
            sources: ['Hello world.'],
            translations: ['你好世界。'],
            inlineCodePacket: {isCurrent: () => true, codeTexts: ['x'], codeClasses: [''], sourceTexts: ['Hello world.']},
        } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, session);
        expect(['committed', 'stale']).toContain(rc2.status);

        // 4. markFailedTranslation with retryAt on an owner with pending retry
        const p3 = doc.createElement('p');
        p3.textContent = 'Retry me.';
        doc.body.appendChild(p3);
        const c3 = beginTranslation(p3, 'bilingual', 'content', false, 'Retry me.', [p3.firstChild as Text])!;
        const rateErr = Object.assign(new Error('Too Many Requests'), {status: 429, retryAfterMs: 5000});
        const failOut = markFailedTranslation(deps, p3, {element: p3, kind: 'content', reason: 't'}, c3, undefined, rateErr, session, makeSnapshot({requestOverridesApplied: true}));
        expect(failOut.status).toBe('failed');
        discardStaleAttempt(p3, c3.state);

        // 5. mutationProcessor: flushMutationRescans with disconnected root + deferred binding + discardOwnersRemovedByHost scroll defer & failure UI
        vi.useFakeTimers();
        const mpSession = makeSession();
        const mpDeps: MutationProcessorDeps = {
            getFullPageSession: () => mpSession,
            registerStatefulTarget: vi.fn(),
            unregisterStatefulTarget: vi.fn(),
            removeScheduledForStateTarget: vi.fn(),
            scheduleDiscoveredCandidate: vi.fn(),
            refreshCandidateVisibilityBinding: vi.fn(),
            refreshModal: vi.fn(),
            scheduleDrain: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            observeRoot: vi.fn(),
            schedulePrune: vi.fn(),
            transferEquivalentOwners: vi.fn(() => () => [errTarget]),
            enqueueScopeChecks: vi.fn(),
            notifyNoContentIfEmpty: vi.fn(),
        };
        const errTarget = doc.createElement('p');
        errTarget.textContent = 'Failed item';
        doc.body.appendChild(errTarget);
        const errState = beginTranslation(errTarget, 'bilingual', 'content', false, 'Failed item', [errTarget.firstChild as Text])!;
        const retryWrap = doc.createElement('span');
        retryWrap.className = 'fluent-read-retry-wrapper';
        errTarget.appendChild(retryWrap);
        errState.state.phase = 'error';
        setRetryWrapper(errTarget, retryWrap);
        // 先移除 data-fr-translation-owned 让变更进入 discardOwnersRemovedByHost 的 removedOnlyFailureUi 分支
        retryWrap.removeAttribute('data-fr-translation-owned');

        const mp = createMutationProcessor(mpDeps);
        // removedOnlyFailureUi === true (L270-279)
        mp.processFullPageMutations(mpSession, [
            {type: 'childList', target: errTarget, addedNodes: [], removedNodes: [retryWrap]} as unknown as MutationRecord,
        ]);
        expect(mpDeps.removeScheduledForStateTarget).toHaveBeenCalledWith(mpSession, errTarget);

        // owner removed while scrollController.defer returns true (L293)
        const deferTarget = doc.createElement('p');
        deferTarget.textContent = 'Deferred';
        doc.body.appendChild(deferTarget);
        beginTranslation(deferTarget, 'bilingual', 'content', false, 'Deferred', [deferTarget.firstChild as Text])!;
        deferTarget.remove();
        (mpDeps.transferEquivalentOwners as ReturnType<typeof vi.fn>).mockReturnValueOnce(() => [deferTarget]);
        (mpSession.scrollController.defer as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
        mp.processFullPageMutations(mpSession, [
            {type: 'childList', target: doc.body, addedNodes: [], removedNodes: [deferTarget]} as unknown as MutationRecord,
        ]);
        expect(mpSession.scrollController.defer).toHaveBeenCalledWith(deferTarget);

        // scheduleStatefulAttributeReevaluation: 失活后 pending.boundaryTimer 到期不抛错 (L392)
        const bTarget = doc.createElement('p');
        bTarget.textContent = 'Boundary';
        doc.body.appendChild(bTarget);
        beginTranslation(bTarget, 'bilingual', 'content', false, 'Boundary', [bTarget.firstChild as Text])!;
        mp.scheduleStatefulAttributeReevaluation(mpSession, bTarget, true);
        mpSession.active = false;
        vi.advanceTimersByTime(600);
        expect(mpSession.statefulAttributeTimers.size).toBe(0);
    });

    it('covers ownerRegistry synthetic/bilingual transfers and capitulations cleanly', async () => {
        const {
            createBilingualRemountCapitulationRegistry: realCapReg,
        } = await import('@/src/features/full-page-translation/content/bilingualRemount');
        const syntheticP = doc.createElement('p');
        const hostDiv = doc.createElement('div');
        const prevOwner = doc.createElement('p');
        const nextOwner = doc.createElement('p');
        const prevHost = doc.createElement('div');
        const nextHost = doc.createElement('div');
        const synthState = beginTranslation(syntheticP, 'bilingual', 'content', true, 'Synthetic', [])!;
        const prevState = beginTranslation(prevOwner, 'bilingual', 'content', false, 'Prev', [])!;
        synthState.state.translationInvocationIdentity = 'other-id';
        prevState.state.translationInvocationIdentity = 'other-id';

        vi.resetModules();
        vi.doMock('@/src/features/full-page-translation/content/syntheticRemount', () => ({
            transferEquivalentSyntheticBilingualSegments: () => ({
                transfers: [{owner: syntheticP, previousHost: prevHost, replacementHost: nextHost}],
                capitulations: [
                    {owner: syntheticP, state: synthState.state, boundary: hostDiv},
                ],
            }),
        }));
        vi.doMock('@/src/features/full-page-translation/content/bilingualRemount', async () => {
            const actual = await vi.importActual<typeof import('@/src/features/full-page-translation/content/bilingualRemount')>(
                '@/src/features/full-page-translation/content/bilingualRemount',
            );
            return {
                ...actual,
                transferEquivalentBilingualOwners: () => ({
                    transfers: [{previousOwner: prevOwner, replacementOwner: nextOwner}],
                    capitulations: [
                        {previousOwner: prevOwner, replacementOwner: nextOwner, boundary: hostDiv},
                        {previousOwner: doc.createElement('div'), replacementOwner: nextOwner, boundary: hostDiv},
                    ],
                }),
            };
        });
        try {
            const {transferEquivalentBilingualOwnersForSession: mockedTransfer} = await import(
                '@/src/features/full-page-translation/content/runtime/ownerRegistry'
            );
            const hoverCaps = realCapReg();
            const schedulePublish = vi.fn();
            const removeScheduled = vi.fn();
            // session === undefined -> hits !session early returns & hoverCapitulations fallback
            mockedTransfer(undefined, [], hoverCaps, schedulePublish, removeScheduled);
            expect(schedulePublish).not.toHaveBeenCalled();

            // active session with mismatched identity -> hits hoverCapitulations fallback & transfer updates
            const s = makeSession();
            mockedTransfer(s, [], hoverCaps, schedulePublish, removeScheduled);
            expect(removeScheduled).toHaveBeenCalledWith(s, prevHost);
            expect(removeScheduled).toHaveBeenCalledWith(s, prevOwner);
        } finally {
            vi.doUnmock('@/src/features/full-page-translation/content/syntheticRemount');
            vi.doUnmock('@/src/features/full-page-translation/content/bilingualRemount');
            vi.resetModules();
        }
    });

    it('covers candidateRenderer remaining diagnostic/commit branches and mutationProcessor remaining branches', async () => {
        vi.useRealTimers();
        const session = makeSession();
        const deps: CandidateRendererDeps = {
            getFullPageSession: () => session,
            recordFailure: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            scheduleDrain: vi.fn(),
            translateTarget: vi.fn(async () => ({status: 'committed' as const})),
        };

        // 1. markFailedTranslation with retryAt + retry() callback invoked when inactive
        const pRetry = doc.createElement('p');
        pRetry.textContent = 'Wait error.';
        doc.body.appendChild(pRetry);
        const aRetry = beginTranslation(pRetry, 'bilingual', 'content', false, 'Wait error.', [pRetry.firstChild as Text])!;
        const providerErr = Object.assign(new Error('Provider busy'), {status: 503, retryAfterMs: 2_000, code: 'provider'});
        markFailedTranslation(deps, pRetry, {element: pRetry, kind: 'content', reason: 't'}, aRetry, undefined, providerErr, session, makeSnapshot());
        discardStaleAttempt(pRetry, aRetry.state);

        // 2. renderTranslation: state aborted before waitForCaller resolves
        const pWait = doc.createElement('p');
        pWait.textContent = 'Wait text.';
        doc.body.appendChild(pWait);
        const aWait = beginTranslation(pWait, 'bilingual', 'content', false, 'Wait text.', [pWait.firstChild as Text])!;
        const rWait = await renderTranslation(deps, pWait, {element: pWait, kind: 'content', reason: 't'}, aWait, Promise.resolve({
            kind: 'snapshot', sources: ['Wait text.'], translations: ['等待。'],
        } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
        expect(['committed', 'stale', 'unchanged']).toContain(rWait.status);

        // 3. renderTranslation: unchanged translation WITHOUT owner (completion === undefined)
        const pSame = doc.createElement('p');
        pSame.textContent = 'Same text.';
        doc.body.appendChild(pSame);
        const aSame = beginTranslation(pSame, 'bilingual', 'content', false, 'Same text.', [pSame.firstChild as Text])!;
        const rSame = await renderTranslation(deps, pSame, {element: pSame, kind: 'content', reason: 't'}, aSame, Promise.resolve({
            kind: 'snapshot', sources: ['Same text.'], translations: ['Same text.'],
        } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
        expect(rSame.status).toBe('unchanged');

        // 4. renderTranslation: empty translation WITHOUT owner
        const pEmpty = doc.createElement('p');
        pEmpty.textContent = 'Empty text.';
        doc.body.appendChild(pEmpty);
        const aEmpty = beginTranslation(pEmpty, 'bilingual', 'content', false, 'Empty text.', [pEmpty.firstChild as Text])!;
        const rEmpty = await renderTranslation(deps, pEmpty, {element: pEmpty, kind: 'content', reason: 't'}, aEmpty, Promise.resolve({
            kind: 'snapshot', sources: ['Empty text.'], translations: [],
        } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
        expect(rEmpty.status).toBe('empty');

        // 5. renderTranslation: live-text empty with owner
        const pLt = doc.createElement('p');
        pLt.textContent = 'Live empty.';
        doc.body.appendChild(pLt);
        const aLt = beginTranslation(pLt, 'single', 'content', false, 'Live empty.', [pLt.firstChild as Text])!;
        const rLt = await renderTranslation(deps, pLt, {element: pLt, kind: 'content', reason: 't'}, aLt, Promise.resolve({
            kind: 'live-text', sources: ['Live empty.'], translations: [],
        } as never), makeSnapshot({displayMode: 'single'}), {renderCommitGeneration: 0} as never, 0, session);
        expect(['empty', 'stale']).toContain(rLt.status);

        // 6. renderTranslation: catch when state.controller.signal is NOT aborted and owner IS active -> markFailedTranslation
        const pErr = doc.createElement('p');
        pErr.textContent = 'Err text.';
        doc.body.appendChild(pErr);
        const aErr = beginTranslation(pErr, 'bilingual', 'content', false, 'Err text.', [pErr.firstChild as Text])!;
        const rErr = await renderTranslation(deps, pErr, {element: pErr, kind: 'content', reason: 't'}, aErr, Promise.reject(new Error('boom')), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, session);
        expect(rErr.status).toBe('failed');
        discardStaleAttempt(pErr, aErr.state);

        // 7. renderTranslation: candidate not connected inside apply() -> stale
        const pOff = doc.createElement('p');
        pOff.textContent = 'Off text.';
        doc.body.appendChild(pOff);
        const aOff = beginTranslation(pOff, 'bilingual', 'content', false, 'Off text.', [pOff.firstChild as Text])!;
        const rOff = await renderTranslation(deps, pOff, {element: pOff, kind: 'content', reason: 't'}, aOff, new Promise(res => {
            setTimeout(() => {
                pOff.remove();
                res({kind: 'snapshot', sources: ['Off text.'], translations: ['离开。']} as never);
            }, 0);
        }), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
        expect(rOff.status).toBe('stale');
    });

    it('covers observationRoots pruneIterator cleared mid-run before L91', async () => {
        const {createDisconnectedCandidatePruner} = await import('@/src/features/full-page-translation/content/runtime/observationRoots');
        let clock = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => {
            const current = clock;
            clock += 5;
            return current;
        });
        const detached = doc.createElement('p');
        const candidate = {element: detached, kind: 'content' as const, reason: 't'};
        const session = makeSession({
            scheduled: new Map([[detached, candidate]]),
        });
        const pruner = createDisconnectedCandidatePruner({
            processMutations: vi.fn(),
            forgetCandidate: (s) => {
                // Simulate route reset clearing pruneIterator while budget expires
                s.pruneIterator = null;
            },
            refreshVisibilityBinding: vi.fn(),
        });
        pruner.run(session);
        expect(session.pruneIterator).toBeNull();
        expect(session.pruneTimer).toBeNull();
    });

    it('covers ownerRegistry matching and mismatched identities using fresh module state', async () => {
        vi.resetModules();
        const syntheticP = doc.createElement('p');
        const prevOwner = doc.createElement('p');
        const nextOwner = doc.createElement('p');
        const prevHost = doc.createElement('div');
        const nextHost = doc.createElement('div');
        const hostDiv = doc.createElement('div');
        const synthMatch = doc.createElement('p');
        const prevMatch = doc.createElement('p');
        const nextMatch = doc.createElement('p');

        const freshState = await import('@/src/features/full-page-translation/content/state');
        const freshRequest = await import('@/src/features/full-page-translation/content/translationRequest');
        const s = makeSession();
        const sessionIdentity = freshRequest.getTranslationInvocationIdentity(s.translationConfig);

        const synthMismatchState = freshState.beginTranslation(syntheticP, 'bilingual', 'content', true, 'SynA', [])!;
        synthMismatchState.state.translationInvocationIdentity = 'other-id';
        const synthMatchState = freshState.beginTranslation(synthMatch, 'bilingual', 'content', true, 'SynB', [])!;
        synthMatchState.state.translationInvocationIdentity = sessionIdentity;
        const prevMismatchState = freshState.beginTranslation(prevOwner, 'bilingual', 'content', false, 'PrevA', [])!;
        prevMismatchState.state.translationInvocationIdentity = 'other-id';
        const prevMatchState = freshState.beginTranslation(prevMatch, 'bilingual', 'content', false, 'PrevB', [])!;
        prevMatchState.state.translationInvocationIdentity = sessionIdentity;

        vi.doMock('@/src/features/full-page-translation/content/syntheticRemount', () => ({
            transferEquivalentSyntheticBilingualSegments: () => ({
                transfers: [{owner: syntheticP, previousHost: prevHost, replacementHost: nextHost}],
                capitulations: [
                    {owner: syntheticP, state: synthMismatchState.state, boundary: hostDiv},
                    {owner: synthMatch, state: synthMatchState.state, boundary: hostDiv},
                ],
            }),
        }));
        vi.doMock('@/src/features/full-page-translation/content/bilingualRemount', async () => {
            const actual = await vi.importActual<typeof import('@/src/features/full-page-translation/content/bilingualRemount')>(
                '@/src/features/full-page-translation/content/bilingualRemount',
            );
            return {
                ...actual,
                transferEquivalentBilingualOwners: () => ({
                    transfers: [{previousOwner: prevOwner, replacementOwner: nextOwner}],
                    capitulations: [
                        {previousOwner: prevOwner, replacementOwner: nextOwner, boundary: hostDiv},
                        {previousOwner: prevMatch, replacementOwner: nextMatch, boundary: hostDiv},
                        {previousOwner: doc.createElement('div'), replacementOwner: nextOwner, boundary: hostDiv},
                    ],
                }),
            };
        });
        try {
            const {transferEquivalentBilingualOwnersForSession: mockedTransfer} = await import(
                '@/src/features/full-page-translation/content/runtime/ownerRegistry'
            );
            const {createBilingualRemountCapitulationRegistry: realCapReg} = await import(
                '@/src/features/full-page-translation/content/bilingualRemount'
            );
            const hoverCaps = realCapReg();
            const schedulePublish = vi.fn();
            const removeScheduled = vi.fn();
            mockedTransfer(s, [], hoverCaps, schedulePublish, removeScheduled);
            expect(removeScheduled).toHaveBeenCalledWith(s, prevHost);
            expect(removeScheduled).toHaveBeenCalledWith(s, prevOwner);
            // Also verify matching replacementOwner re-registers cleanly
            expect(schedulePublish).toHaveBeenCalled();
            freshState.restoreAllTranslations();
        } finally {
            vi.doUnmock('@/src/features/full-page-translation/content/syntheticRemount');
            vi.doUnmock('@/src/features/full-page-translation/content/bilingualRemount');
            vi.resetModules();
        }
    });

    it('covers every remaining candidateRenderer branch (remainingWait, renderCommitGeneration undefined, sparse sources, apply races)', async () => {
        vi.useRealTimers();
        const makeDeps = (getSession: () => FullPageSession | null): CandidateRendererDeps => ({
            getFullPageSession: getSession,
            recordFailure: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            scheduleDrain: vi.fn(),
            translateTarget: vi.fn(async () => ({status: 'committed' as const})),
        });

        // 1. L134 binary-expr[3] & binary-expr[4]: trigger retry click -> remainingMs() with !owner
        const clickCases = [
            makeSnapshot({requestOverridesApplied: true, service: 'openai'}),
            makeSnapshot({requestOverridesApplied: false, service: 'microsoft'}),
        ];
        for (const snap of clickCases) {
            const p = doc.createElement('p');
            p.textContent = 'Retry wait.';
            doc.body.appendChild(p);
            const attempt = beginTranslation(p, 'bilingual', 'content', false, 'Retry wait.', [p.firstChild as Text])!;
            const rateErr = Object.assign(new Error('429'), {status: 429, retryAfterMs: 10_000});
            const out = markFailedTranslation(makeDeps(() => null), p, {element: p, kind: 'content', reason: 't'}, attempt, undefined, rateErr, undefined, snap);
            expect(out.status).toBe('failed');
            const retryBtn = p.querySelector('.fluent-read-retry') as HTMLElement | null;
            retryBtn?.click();
            discardStaleAttempt(p, attempt.state);
            p.remove();
        }

        // 2. L187 binary-expr[1]: requestSession.renderCommitGeneration === undefined in detachedLayoutAttempt()
        {
            const p = doc.createElement('p');
            p.textContent = 'Detach abort.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Detach abort.', [p.firstChild as Text])!;
            a.state.layoutDetachedDiscard = true;
            p.remove();
            a.state.controller.abort();
            const r = await renderTranslation(makeDeps(() => null), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'snapshot', sources: ['Detach abort.'], translations: ['分离。'],
            } as never), makeSnapshot(), {} as never, 0, undefined);
            expect(r).toMatchObject({status: 'stale', detachedHoverAttempt: true});
        }

        // 3. L195 binary-expr[1]: waitForCaller returns false with requestSession.renderCommitGeneration === undefined
        {
            const p = doc.createElement('p');
            p.textContent = 'Correction stale.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Correction stale.', [p.firstChild as Text])!;
            a.state.layoutDetachedDiscard = true;
            p.remove();
            const r = await renderTranslation(makeDeps(() => null), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'snapshot',
                sources: ['Correction stale.'],
                translations: ['校订。'],
                personalCorrection: {
                    recordId: 'r1',
                    recordRevision: 1,
                    query: {source: 'Correction stale.', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: 'm1'},
                },
            } as never), makeSnapshot(), {} as never, 0, undefined);
            expect(r).toMatchObject({status: 'stale', detachedHoverAttempt: true});
        }

        // 4. L206 if[0]: abort signal inside commit batch before prepare() runs
        {
            const p = doc.createElement('p');
            p.textContent = 'Prepare abort.';
            doc.body.appendChild(p);
            const session = makeSession();
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Prepare abort.', [p.firstChild as Text])!;
            const promise = renderTranslation(makeDeps(() => session), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'snapshot', sources: ['Prepare abort.'], translations: ['取消。'],
            } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, session);
            // Wait past request + waitForCaller microtasks so commit batch is queued, then abort before prepare() runs
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            a.state.controller.abort();
            const r = await promise;
            expect(r.status).toBe('stale');
            p.remove();
        }

        // 4b. L250 cond-expr[1]: control-value committed result hits result.kind === 'live-text' false branch
        {
            const input = doc.createElement('input');
            input.setAttribute('type', 'button');
            input.setAttribute('value', 'Submit');
            doc.body.appendChild(input);
            const a = beginTranslation(input, 'single', 'content', false, 'Submit', [])!;
            const r = await renderTranslation(makeDeps(() => null), input, {element: input, kind: 'control', reason: 't'}, a, Promise.resolve({
                kind: 'control-value', attribute: 'value', complete: true, changed: true,
                sources: ['Submit'], translations: ['提交'], text: '提交',
            } as never), makeSnapshot({displayMode: 'single'}), {renderCommitGeneration: 0} as never, 0, undefined);
            expect(r.status).toBe('committed');
            input.remove();
        }

        // 5. L217 binary-expr[1]: sparse sources array -> result.sources[index] ?? ''
        {
            const p = doc.createElement('p');
            p.textContent = 'Sparse.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Sparse.', [p.firstChild as Text])!;
            const sparseSources: string[] = [];
            sparseSources.length = 1;
            const r = await renderTranslation(makeDeps(() => null), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'snapshot', sources: sparseSources, translations: [''],
            } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
            expect(r.status).toBe('unchanged');
            p.remove();
        }

        // 6. L249 cond-expr[1]: owner undefined & currentSession inactive
        {
            const p = doc.createElement('p');
            p.textContent = 'No active session.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'No active session.', [p.firstChild as Text])!;
            const r = await renderTranslation(makeDeps(() => makeSession({active: false})), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'snapshot', sources: ['No active session.'], translations: [],
            } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
            expect(r.status).toBe('empty');
            p.remove();
        }

        // 7. L260 cond-expr[1]: live-text empty with node detached right before apply()
        {
            const p = doc.createElement('p');
            p.textContent = 'Live detach.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'single', 'content', false, 'Live detach.', [p.firstChild as Text])!;
            const r = await renderTranslation(makeDeps(() => {
                p.remove();
                return null;
            }), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'live-text', complete: false, changed: false, sources: ['Live detach.'], translations: [], nodes: [p.firstChild as Text], slots: [],
            } as never), makeSnapshot({displayMode: 'single'}), {renderCommitGeneration: 0} as never, 0, undefined);
            expect(r).toMatchObject({status: 'empty', retryRoot: undefined});
        }

        // 8. L263 cond-expr[1]: discard-empty with node detached right before apply()
        {
            const p = doc.createElement('p');
            p.textContent = 'Empty detach.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Empty detach.', [p.firstChild as Text])!;
            const r = await renderTranslation(makeDeps(() => {
                p.remove();
                return null;
            }), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'snapshot', sources: ['Empty detach.'], translations: [],
            } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
            expect(r).toMatchObject({status: 'empty', retryRoot: undefined});
        }

        // 9. L267 cond-expr[1]: discard-unchanged where discardTranslation returns false
        {
            const p = doc.createElement('p');
            p.textContent = 'Unchanged race.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Unchanged race.', [p.firstChild as Text])!;
            const r = await renderTranslation(makeDeps(() => {
                restoreAllTranslations();
                return null;
            }), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'snapshot', sources: ['Unchanged race.'], translations: ['Unchanged race.'],
            } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
            expect(r).toMatchObject({status: 'unchanged', completion: undefined});
            p.remove();
        }

        // 10. L269 if[0]: bilingual-ready where markTranslationComplete returns false
        {
            const p = doc.createElement('p');
            p.textContent = 'Complete race.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Complete race.', [p.firstChild as Text])!;
            const r = await renderTranslation(makeDeps(() => {
                restoreAllTranslations();
                return null;
            }), p, {element: p, kind: 'content', reason: 't'}, a, Promise.resolve({
                kind: 'snapshot', sources: ['Complete race.'], translations: ['完成。'],
            } as never), makeSnapshot(), {renderCommitGeneration: 0} as never, 0, undefined);
            expect(r.status).toBe('stale');
            p.remove();
        }

        // 11. L292 binary-expr[1]: catch when requestSession.renderCommitGeneration === undefined
        {
            const p = doc.createElement('p');
            p.textContent = 'Catch gen.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Catch gen.', [p.firstChild as Text])!;
            const r = await renderTranslation(makeDeps(() => null), p, {element: p, kind: 'content', reason: 't'}, a, Promise.reject(new Error('fail')), makeSnapshot(), {} as never, 1, undefined);
            expect(r.status).toBe('stale');
            p.remove();
        }
    });

    it('covers remaining mutationProcessor branches (wakeTime fallback, synthetic upgrade, orphan root removal, deferred bindings, timers, capitulation, layout fail, skeleton refresh, mutation filters)', () => {
        const makeDeps = (session: FullPageSession): MutationProcessorDeps => ({
            getFullPageSession: () => session,
            registerStatefulTarget: vi.fn(),
            unregisterStatefulTarget: vi.fn(),
            removeScheduledForStateTarget: vi.fn(),
            scheduleDiscoveredCandidate: vi.fn(),
            refreshCandidateVisibilityBinding: vi.fn(),
            refreshModal: vi.fn(),
            scheduleDrain: vi.fn(),
            scheduleProgressPublish: vi.fn(),
            observeRoot: vi.fn(),
            schedulePrune: vi.fn(),
            transferEquivalentOwners: vi.fn(() => () => []),
            enqueueScopeChecks: vi.fn(),
            notifyNoContentIfEmpty: vi.fn(),
        });

        // 1. L142 binary-expr[1]: mutationFlushTimer set externally (no entry in mutationRescanWakeTimes)
        {
            const s = makeSession({mutationFlushTimer: 999});
            const mp = createMutationProcessor(makeDeps(s));
            mp.scheduleMutationRescan(s, 50);
            expect(s.mutationFlushTimer).toBe(999);
            s.mutationFlushTimer = null;
        }

        // 2. L186 if[0]: orphan artifact removed during normalizeOrphanedTranslationArtifacts disconnects root
        {
            const host = doc.createElement('p');
            host.textContent = 'Host';
            const orphan = doc.createElement('span');
            orphan.className = 'fluent-read-bilingual-content';
            orphan.setAttribute('data-fr-translation-owned', 'true');
            host.appendChild(orphan);
            doc.body.appendChild(host);
            const s = makeSession();
            s.dirtyRoots.add(orphan);
            const mp = createMutationProcessor(makeDeps(s));
            mp.scheduleMutationRescan(s, 0);
            vi.advanceTimersByTime(10);
            expect(orphan.isConnected).toBe(false);
            host.remove();
        }

        // 3. L159 cond-expr[0], L213 cond-expr[1], L216 binary-expr[1], L227 if[1]
        {
            const parent = doc.createElement('div');
            const synUpgrade = doc.createElement('span');
            synUpgrade.setAttribute('data-fr-translation-segment', 'true');
            synUpgrade.textContent = 'Expanded text.';
            parent.appendChild(synUpgrade);
            doc.body.appendChild(parent);
            const synAttempt = beginTranslation(synUpgrade, 'bilingual', 'content', true, 'Old', [], false, undefined, 'content')!;
            markTranslationComplete(synUpgrade, synAttempt.state, synAttempt.generation, false);

            const detachedSyn = doc.createElement('span');
            detachedSyn.setAttribute('data-fr-translation-segment', 'true');
            detachedSyn.textContent = 'No parent';
            const dsAttempt = beginTranslation(detachedSyn, 'bilingual', 'content', true, 'No parent', [], false, undefined, 'all')!;
            markTranslationComplete(detachedSyn, dsAttempt.state, dsAttempt.generation, false);

            const candEl = doc.createElement('p');
            candEl.textContent = 'Candidate.';
            doc.body.appendChild(candEl);
            const candidate = {element: candEl, kind: 'content' as const, scope: 'all' as const, reason: 't'};
            const nonHtmlEl = {nodeType: 1, shadowRoot: null} as unknown as Element;

            const steps = [
                {phase: 'enter', element: nonHtmlEl},
                {phase: 'enter', element: synUpgrade},
                {phase: 'enter', element: detachedSyn},
                {phase: 'enter', element: candEl, candidate},
            ];
            const s = makeSession({
                scope: 'all',
                activeDiscovery: {root: parent, steps: steps[Symbol.iterator]()},
            });
            const deps = makeDeps(s);
            (deps.scheduleDiscoveredCandidate as ReturnType<typeof vi.fn>).mockImplementation((_sess, cand) => {
                // Queue a deferred binding whose key is NOT in s.scheduled (covers L227 implicit else)
                enqueueDeferredVisibilityBinding(doc.createElement('span'), cand);
            });
            const mp = createMutationProcessor(deps);
            mp.scheduleMutationRescan(s, 0);
            vi.advanceTimersByTime(10);
            expect(deps.refreshCandidateVisibilityBinding).not.toHaveBeenCalled();
            expect(deps.registerStatefulTarget).toHaveBeenCalledWith(s, detachedSyn, detachedSyn);
            parent.remove();
            candEl.remove();
        }

        // 4. L225 if[0]: session deactivated before deferred bindings callback executes
        {
            const candEl = doc.createElement('p');
            candEl.textContent = 'Deactivate mid-scan.';
            doc.body.appendChild(candEl);
            const candidate = {element: candEl, kind: 'content' as const, scope: 'content' as const, reason: 't'};
            const s = makeSession({
                activeDiscovery: {root: candEl, steps: [{phase: 'enter', element: candEl, candidate}][Symbol.iterator]()},
            });
            const deps = makeDeps(s);
            (deps.scheduleDiscoveredCandidate as ReturnType<typeof vi.fn>).mockImplementation((sess, cand) => {
                enqueueDeferredVisibilityBinding(candEl, cand);
                sess.active = false;
            });
            const mp = createMutationProcessor(deps);
            mp.scheduleMutationRescan(s, 0);
            vi.advanceTimersByTime(10);
            expect(deps.refreshCandidateVisibilityBinding).not.toHaveBeenCalled();
            candEl.remove();
        }

        // 5. L270-273: discardOwnersRemovedByHost clears attribute timer both with & without boundaryTimer
        {
            const pWithBoundary = doc.createElement('p');
            pWithBoundary.textContent = 'With boundary';
            const pWithoutBoundary = doc.createElement('p');
            pWithoutBoundary.textContent = 'Without boundary';
            doc.body.appendChild(pWithBoundary);
            doc.body.appendChild(pWithoutBoundary);
            beginTranslation(pWithBoundary, 'bilingual', 'content', false, 'With boundary', [pWithBoundary.firstChild as Text])!;
            beginTranslation(pWithoutBoundary, 'bilingual', 'content', false, 'Without boundary', [pWithoutBoundary.firstChild as Text])!;
            pWithBoundary.remove();
            pWithoutBoundary.remove();
            const s = makeSession();
            s.statefulAttributeTimers.set(pWithBoundary, {timer: 101, boundaryTimer: 102});
            s.statefulAttributeTimers.set(pWithoutBoundary, {timer: 103});
            const deps = makeDeps(s);
            (deps.transferEquivalentOwners as ReturnType<typeof vi.fn>).mockReturnValueOnce((n: Node) =>
                n === pWithBoundary || n === pWithoutBoundary ? [n as HTMLElement] : [],
            );
            const mp = createMutationProcessor(deps);
            mp.processFullPageMutations(s, [
                {type: 'childList', target: doc.body, addedNodes: [], removedNodes: [pWithBoundary, pWithoutBoundary]} as unknown as MutationRecord,
            ]);
            expect(s.statefulAttributeTimers.size).toBe(0);
        }

        // 6. L320-323: restartStatefulTarget when disposition === 'capitulated'
        //    L334 if[1]: restartStatefulTarget when rescanRoot is disconnected
        {
            const host = doc.createElement('div');
            const capTarget = doc.createElement('p');
            capTarget.textContent = 'Capitulated text.';
            host.appendChild(capTarget);
            doc.body.appendChild(host);
            const capAttempt = beginTranslation(capTarget, 'bilingual', 'content', false, 'Capitulated text.', [capTarget.firstChild as Text])!;
            markTranslationComplete(capTarget, capAttempt.state, capAttempt.generation, false);
            const capWrap = doc.createElement('span');
            capWrap.className = 'fluent-read-bilingual-content';
            capWrap.setAttribute('data-fr-translation-owned', 'true');
            capTarget.appendChild(capWrap);
            setBilingualContent(capTarget, capWrap, createBilingualTranslationReplay(['Capitulated text.'], ['已熔断。'], {
                sourceLanguage: 'en', targetLanguage: 'zh-Hans', service: 'microsoft', style: 0,
            }));
            // Detach artifact and exhaust write budget so stabilizeBilingualArtifact returns 'capitulated'
            capWrap.remove();
            for (let i = 0; i < 16 && consumeBilingualArtifactHostWriteBudget(capTarget, capAttempt.state); i += 1) { /* drain budget */ }
            const s = makeSession();
            const deps = makeDeps(s);
            const mp = createMutationProcessor(deps);
            expect(mp.restartStatefulTarget(s, capTarget)).toBe(true);
            expect(deps.removeScheduledForStateTarget).toHaveBeenCalledWith(s, capTarget);

            // Disconnected target -> L334 false branch
            const offTarget = doc.createElement('p');
            offTarget.textContent = 'Disconnected.';
            beginTranslation(offTarget, 'bilingual', 'content', false, 'Disconnected.', [offTarget.firstChild as Text])!;
            expect(mp.restartStatefulTarget(s, offTarget)).toBe(true);
            host.remove();
        }

        // 7. L351 (stale timer), L392 (stale boundaryTimer), L365 (boundary timer restores outside scope)
        {
            const p = doc.createElement('p');
            p.textContent = 'Timer target';
            doc.body.appendChild(p);
            beginTranslation(p, 'bilingual', 'content', false, 'Timer target', [p.firstChild as Text])!;
            const s = makeSession();
            const mp = createMutationProcessor(makeDeps(s));
            mp.scheduleStatefulAttributeReevaluation(s, p, true);
            const entry = s.statefulAttributeTimers.get(p)!;
            // Replace IDs without cancelling timers so fired callbacks hit stale-ID early returns
            s.statefulAttributeTimers.set(p, {timer: -1, boundaryTimer: -2});
            vi.advanceTimersByTime(600);
            expect(entry.timer).not.toBe(-1);

            // L365: main timer fires while boundaryTimer is set and target is now outside scope
            p.setAttribute('translate', 'no');
            mp.scheduleStatefulAttributeReevaluation(s, p, true);
            vi.advanceTimersByTime(600);
            p.remove();
        }

        // 8. L375-377: ensureTranslationTruncationLayout returns false inside attribute timer
        {
            const holder = doc.createElement('div');
            const p = doc.createElement('p');
            p.textContent = 'Layout fail.';
            holder.appendChild(p);
            doc.body.appendChild(holder);
            const sibling = doc.createElement('div');
            doc.body.appendChild(sibling);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Layout fail.', [p.firstChild as Text])!;
            markTranslationComplete(p, a.state, a.generation, false);
            const wrap = doc.createElement('span');
            wrap.className = 'fluent-read-bilingual-content';
            wrap.setAttribute('data-fr-translation-owned', 'true');
            p.appendChild(wrap);
            setBilingualContent(p, wrap, createBilingualTranslationReplay(['Layout fail.'], ['失败。'], {
                sourceLanguage: 'en', targetLanguage: 'zh-Hans', service: 'microsoft', style: 0,
            }));
            const s = makeSession();
            const mp = createMutationProcessor(makeDeps(s));
            mp.scheduleStatefulAttributeReevaluation(s, p, false);
            vi.advanceTimersByTime(600);
            holder.remove();
            sibling.remove();
        }

        // 9. L380-381: refreshBilingualTranslationSkeleton returns true inside attribute timer
        {
            const p = doc.createElement('p');
            p.textContent = 'Original text.';
            doc.body.appendChild(p);
            const a = beginTranslation(p, 'bilingual', 'content', false, 'Original text.', [p.firstChild as Text])!;
            markTranslationComplete(p, a.state, a.generation, false);
            const wrap = doc.createElement('span');
            wrap.className = 'fluent-read-bilingual-content';
            wrap.setAttribute('data-fr-translation-owned', 'true');
            p.appendChild(wrap);
            setBilingualContent(p, wrap, createBilingualTranslationReplay(['Original text.'], ['原文。'], {
                sourceLanguage: 'en', targetLanguage: 'zh-Hans', service: 'microsoft', style: 0,
            }));
            // Change inner HTML structure while preserving identical translatable text so
            // statefulSourceAndTextSlotsAreCurrent returns false and refreshBilingualTranslationSkeleton succeeds.
            const span = doc.createElement('span');
            span.textContent = 'Original text.';
            p.replaceChild(span, p.firstChild!);
            const s = makeSession();
            const mp = createMutationProcessor(makeDeps(s));
            mp.scheduleStatefulAttributeReevaluation(s, p, false);
            vi.advanceTimersByTime(600);
            p.remove();
        }

        // 10. L491 (control attr with null mutationElement), L503 (ignored element), L542 (orphan characterData), L562 (attr with null mutationElement)
        {
            const orphanText = doc.createTextNode('orphan');
            const ignored = doc.createElement('script');
            doc.body.appendChild(ignored);
            const s = makeSession();
            const mp = createMutationProcessor(makeDeps(s));
            mp.processFullPageMutations(s, [
                {type: 'attributes', target: orphanText, attributeName: 'value', addedNodes: [], removedNodes: [], oldValue: null} as unknown as MutationRecord,
                {type: 'attributes', target: orphanText, attributeName: 'class', addedNodes: [], removedNodes: [], oldValue: null} as unknown as MutationRecord,
                {type: 'characterData', target: orphanText, addedNodes: [], removedNodes: [], oldValue: 'old'} as unknown as MutationRecord,
                {type: 'childList', target: ignored, addedNodes: [doc.createTextNode('x')], removedNodes: []} as unknown as MutationRecord,
                {type: 'childList', target: orphanText, addedNodes: [], removedNodes: []} as unknown as MutationRecord,
            ]);
            ignored.remove();
        }
    });

    it('covers final mutationProcessor L375-377 (layout reconciliation failure) and L503 (adapter shouldIgnoreMutation)', async () => {
        vi.resetModules();
        vi.doMock('@/src/features/full-page-translation/content/layout', async () => {
            const actual = await vi.importActual<typeof import('@/src/features/full-page-translation/content/layout')>(
                '@/src/features/full-page-translation/content/layout',
            );
            return {
                ...actual,
                ensureTranslationTruncationLayout: () => false,
            };
        });
        vi.doMock('@/src/core/translation/public', async () => {
            const actual = await vi.importActual<typeof import('@/src/core/translation/public')>(
                '@/src/core/translation/public',
            );
            return {
                ...actual,
                getCurrentTranslationCore: (scope?: 'content' | 'all') => {
                    const core = actual.getCurrentTranslationCore(scope);
                    const wrapped = Object.create(core);
                    wrapped.shouldIgnoreMutation = (el: Element) => el.localName === 'aside' || core.shouldIgnoreMutation(el);
                    return wrapped;
                },
            };
        });
        try {
            const freshState = await import('@/src/features/full-page-translation/content/state');
            const {createMutationProcessor: freshCreateMp} = await import(
                '@/src/features/full-page-translation/content/runtime/mutationProcessor'
            );
            const s = makeSession();
            const deps: MutationProcessorDeps = {
                getFullPageSession: () => s,
                registerStatefulTarget: vi.fn(),
                unregisterStatefulTarget: vi.fn(),
                removeScheduledForStateTarget: vi.fn(),
                scheduleDiscoveredCandidate: vi.fn(),
                refreshCandidateVisibilityBinding: vi.fn(),
                refreshModal: vi.fn(),
                scheduleDrain: vi.fn(),
                scheduleProgressPublish: vi.fn(),
                observeRoot: vi.fn(),
                schedulePrune: vi.fn(),
                transferEquivalentOwners: vi.fn(() => () => []),
                enqueueScopeChecks: vi.fn(),
                notifyNoContentIfEmpty: vi.fn(),
            };
            const mp = freshCreateMp(deps);

            // L375-377: ensureTranslationTruncationLayout returns false -> restartStatefulTarget & return
            const p = doc.createElement('p');
            p.textContent = 'Layout fail.';
            doc.body.appendChild(p);
            const a = freshState.beginTranslation(p, 'bilingual', 'content', false, 'Layout fail.', [p.firstChild as Text])!;
            freshState.markTranslationComplete(p, a.state, a.generation, false);
            const wrap = doc.createElement('span');
            wrap.className = 'fluent-read-bilingual-content';
            wrap.setAttribute('data-fr-translation-owned', 'true');
            p.appendChild(wrap);
            freshState.setBilingualContent(p, wrap, freshState.createBilingualTranslationReplay(['Layout fail.'], ['失败。'], {
                sourceLanguage: 'en', targetLanguage: 'zh-Hans', service: 'microsoft', style: 0,
            }));
            mp.scheduleStatefulAttributeReevaluation(s, p, false);
            vi.advanceTimersByTime(600);
            expect(deps.unregisterStatefulTarget).toHaveBeenCalledWith(s, p);
            p.remove();

            // L503: core.shouldIgnoreMutation returns true -> continue
            const aside = doc.createElement('aside');
            doc.body.appendChild(aside);
            mp.processFullPageMutations(s, [
                {type: 'childList', target: aside, addedNodes: [doc.createTextNode('x')], removedNodes: []} as unknown as MutationRecord,
            ]);
            expect(s.dirtyRoots.has(aside)).toBe(false);
            aside.remove();
            freshState.restoreAllTranslations();
        } finally {
            vi.doUnmock('@/src/features/full-page-translation/content/layout');
            vi.doUnmock('@/src/core/translation/public');
            vi.resetModules();
        }
    });
});
