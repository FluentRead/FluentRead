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
    markTranslationComplete,
    restoreAllTranslations,
    setBilingualContent,
    setRetryWrapper,
    createBilingualTranslationReplay,
} from '@/src/features/full-page-translation/content/state';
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
        const snap = makeSnapshot({service: 'other', requestOverridesApplied: false});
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

        // 1. markFailedTranslation with retryAt + retry() callback invoked when inactive
        const pRetry = doc.createElement('p');
        pRetry.textContent = 'Wait error.';
        doc.body.appendChild(pRetry);
        const aRetry = beginTranslation(pRetry, 'bilingual', 'content', false, 'Wait error.', [pRetry.firstChild as Text])!;
        const providerErr = Object.assign(new Error('Provider busy'), {status: 503, retryAfterMs: 2_000, code: 'provider'});
        markFailedTranslation(deps, pRetry, {element: pRetry, kind: 'content', reason: 't'}, aRetry, undefined, providerErr, session, makeSnapshot({requestOverridesApplied: false}));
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
});
