/**
 * @file tests/fullPageCoreCoverageEdges.test.ts
 * 文件职责：补齐全文翻译运行时与状态拆分模块的边界分支回归测试。
 * 主要内容：覆盖 observationRoots 分片剪枝/断开观察根、ownerRegistry 祖先链与重挂迁移、routeLifecycle 定时器清理、mutationObservation 限次重检、orphanArtifacts 预算上限、tooltipPassthrough 多对多引用计数、sourceStructureSignature 预算溢出、replayContract/artifactTrust/ownershipIndex/layoutOverrides/types 防御分支。
 * 模块边界：仅验证纯运行时/状态模块契约，不发起网络请求或依赖真实浏览器。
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
    config: {style: 0, to: 'zh-Hans', display: 1, on: true, personalCorrectionsEnabled: false},
    subscribeConfig: () => () => undefined,
}));
import {
    createDisconnectedCandidatePruner,
    observeFullPageRoot,
    refreshFullPageObservationRoots,
} from '@/src/features/full-page-translation/content/runtime/observationRoots';
import {
    registerSessionStatefulTarget,
    transferEquivalentBilingualOwnersForSession,
    unregisterSessionStatefulTarget,
} from '@/src/features/full-page-translation/content/runtime/ownerRegistry';
import {resetFullPageRouteSession} from '@/src/features/full-page-translation/content/routeLifecycle';
import {
    createBudgetedScopeChecks,
    createMutationRescanSelector,
    mutationTargetElement,
} from '@/src/features/full-page-translation/content/mutationObservation';
import {
    normalizeOrphanedTranslationArtifacts,
    normalizeOrphanedTranslationOwner,
    isTextEquivalentHostReplacement,
} from '@/src/features/full-page-translation/content/orphanArtifacts';
import {
    attachTooltipPassthrough,
    collectTranslationTooltips,
    detachTooltipPassthrough,
    isNonInteractiveTooltip,
} from '@/src/features/full-page-translation/content/state/tooltipPassthrough';
import {
    createBilingualTranslationReplay,
    inlineCodeReplaySourceIsCurrent,
} from '@/src/features/full-page-translation/content/state/replayContract';
import {
    getTranslationSourceStructureSignature,
} from '@/src/features/full-page-translation/content/state/sourceStructureSignature';
import {
    isBilingualArtifactHostWriteBudgetCapitulated,
    isTrustedBilingualArtifactWithHostClass,
} from '@/src/features/full-page-translation/content/state/artifactTrust';
import {
    getStylePropertyPriority,
    getStylePropertyValue,
    type TranslationState,
} from '@/src/features/full-page-translation/content/state/types';
import {
    beginTranslation,
    createBilingualTranslationReplay as createReplay,
    getTranslationOwnersForRemovedNode,
    getTranslationState,
    markTranslationComplete,
    restoreAllTranslations,
    setBilingualContent,
} from '@/src/features/full-page-translation/content/state';
import {
    acquireSharedTranslationLayoutOverride,
    reconcileSharedTranslationLayoutOverrides,
    releaseTranslationHeightOverride,
    translationLayoutAncestorChain,
    translationLayoutObserverRoots,
} from '@/src/features/full-page-translation/content/state/layoutOverrides';
import {
    clearOwnershipIndex,
    getTranslationOwnersForIndexedNode,
    resolveTranslationStateNode,
} from '@/src/features/full-page-translation/content/state/ownershipIndex';
import {createBilingualRemountCapitulationRegistry} from '@/src/features/full-page-translation/content/bilingualRemount';
import type {FullPageSession} from '@/src/features/full-page-translation/content/fullPageSession';

let doc: Document;

function setupDom(html = '<html><body><main id="main"><p id="p">Hello world.</p></main></body></html>') {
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

function makeFakeSession(overrides: Record<string, unknown> = {}): FullPageSession {
    return {
        active: true,
        scope: 'content',
        requestController: new AbortController(),
        requestControllers: new Set(),
        requestQueueSessions: new Map(),
        createAbortError: () => new Error('aborted'),
        renderCommitGeneration: 0,
        roots: new Set<Node>(),
        modalDirty: false,
        dirtyRoots: new Set<Node>(),
        dirtyRootsBroadMode: false,
        broadRescanCooldowns: new WeakMap(),
        broadRescanRoots: new WeakSet(),
        activeDiscovery: null,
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
        pruneTimer: null,
        pruneIterator: null,
        pruneRequested: false,
        mutationObserver: {
            observe: vi.fn(),
            disconnect: vi.fn(),
            takeRecords: vi.fn(() => []),
        },
        observer: {unobserve: vi.fn(), observe: vi.fn(), disconnect: vi.fn()},
        outcomes: {update: vi.fn(), register: vi.fn(), setRetry: vi.fn()},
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
        translationSlotCache: new Map(),
        bilingualRemountCapitulations: createBilingualRemountCapitulationRegistry(),
        lifecycleRetries: new WeakMap(),
        unchangedCandidates: new WeakMap(),
        ...overrides,
    } as unknown as FullPageSession;
}

beforeEach(() => {
    setupDom();
});

afterEach(() => {
    restoreAllTranslations();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('full-page core runtime/state edge coverage', () => {
    it('observationRoots: handles disconnected roots, pending records, and chunked candidate pruning', () => {
        vi.useFakeTimers();
        const processMutations = vi.fn();
        const forgetCandidate = vi.fn();
        const refreshVisibilityBinding = vi.fn();
        const session = makeFakeSession();

        const detached = doc.createElement('div');
        observeFullPageRoot(session, detached);
        expect(session.roots.size).toBe(0);

        const connected = doc.getElementById('main')!;
        observeFullPageRoot(session, connected);
        observeFullPageRoot(session, connected);
        expect(session.roots.size).toBe(1);

        // 断开观察根并触发带 pending records 的重连路径
        session.roots.add(detached);
        session.dirtyRoots.add(detached);
        session.activeDiscovery = {root: detached, steps: (function* () {})()};
        const pendingRecord = {type: 'childList'} as MutationRecord;
        (session.mutationObserver.takeRecords as ReturnType<typeof vi.fn>).mockReturnValueOnce([pendingRecord]);
        refreshFullPageObservationRoots(session, processMutations, true);
        expect(session.activeDiscovery).toBeNull();
        expect(session.dirtyRoots.has(detached)).toBe(false);
        expect(processMutations).toHaveBeenCalledWith(session, [pendingRecord]);

        // pruner: 覆盖非激活早退、节点已断开、anchor 已断开但元素仍连接、以及迭代预算分片与二次调度
        const pruner = createDisconnectedCandidatePruner({processMutations, forgetCandidate, refreshVisibilityBinding});
        session.active = false;
        pruner.schedule(session);
        pruner.run(session);
        expect(session.pruneTimer).toBeNull();

        session.active = true;
        const aliveEl = doc.getElementById('p')!;
        const detachedEl = doc.createElement('p');
        const detachedAnchor = doc.createElement('div');
        const aliveCandidate = {element: aliveEl, kind: 'content' as const, reason: 't'};
        const detachedCandidate = {element: detachedEl, kind: 'content' as const, reason: 't'};
        const detachedNodeCandidate = {element: aliveEl, nodes: [detachedEl], kind: 'content' as const, reason: 't'};
        session.scheduled.set(aliveEl, aliveCandidate);
        session.scheduled.set(detachedEl, detachedCandidate);
        const keyNode = doc.createTextNode('k');
        session.scheduled.set(keyNode, detachedNodeCandidate);
        session.candidateAnchors.set(aliveEl, detachedAnchor);

        let clock = 0;
        const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
            clock += 5;
            return clock;
        });
        pruner.schedule(session);
        expect(session.pruneTimer).not.toBeNull();
        vi.advanceTimersByTime(100);
        // 再次运行直到 pruneIterator 完成，期间标记 pruneRequested=true 以触发收尾重排
        session.pruneRequested = true;
        for (let i = 0; i < 6 && (session.pruneIterator || session.pruneTimer !== null); i += 1) {
            vi.advanceTimersByTime(1000);
        }
        perfSpy.mockRestore();
        // 覆盖 iterator 完成时 pruneRequested 仍为 true -> 重新排期 (L75-77)，以及 schedule 在已有 timer 时早退 (L91)
        const fastPruner = createDisconnectedCandidatePruner({processMutations, forgetCandidate, refreshVisibilityBinding});
        const s2 = makeFakeSession();
        s2.scheduled.set(aliveEl, aliveCandidate);
        s2.pruneIterator = [][Symbol.iterator]();
        s2.pruneRequested = true;
        fastPruner.run(s2); // done === true && pruneRequested === true -> schedules timer
        expect(s2.pruneTimer).not.toBeNull();
        const existingTimer = s2.pruneTimer;
        fastPruner.schedule(s2);
        expect(s2.pruneTimer).toBe(existingTimer);
        clearTimeout(s2.pruneTimer!);
        s2.pruneTimer = null;
        // 覆盖 pruneRequested=true 但 timer 已经空队列结束后仍重排 (L75-77)
        s2.pruneIterator = [][Symbol.iterator]();
        s2.pruneRequested = true;
        fastPruner.run(s2);
        expect(s2.pruneTimer).not.toBeNull();
        clearTimeout(s2.pruneTimer!);
        s2.pruneTimer = null;
    });

    it('ownerRegistry: guards missing/inactive session, preserves outcome on ancestor change, and handles synthetic remounts', () => {
        const scheduleProgressPublish = vi.fn();
        const removeScheduled = vi.fn();
        const p = doc.getElementById('p')!;
        unregisterSessionStatefulTarget(undefined, p, scheduleProgressPublish);
        const inactive = makeFakeSession({active: false});
        registerSessionStatefulTarget(inactive, p, p, scheduleProgressPublish);
        expect(scheduleProgressPublish).not.toHaveBeenCalled();

        const session = makeFakeSession();
        // 注册并再次同链注册命中 fast path
        registerSessionStatefulTarget(session, p, p, scheduleProgressPublish);
        const callsAfterFirst = scheduleProgressPublish.mock.calls.length;
        registerSessionStatefulTarget(session, p, p, scheduleProgressPublish);
        expect(scheduleProgressPublish.mock.calls.length).toBe(callsAfterFirst);

        // 祖先变化触发 preserveOutcome=true 路径
        const wrapper = doc.createElement('section');
        doc.body.appendChild(wrapper);
        wrapper.appendChild(p);
        registerSessionStatefulTarget(session, wrapper, p, scheduleProgressPublish);
        (session.outcomes.update as ReturnType<typeof vi.fn>).mockClear();
        unregisterSessionStatefulTarget(session, p, scheduleProgressPublish, true);
        expect(session.outcomes.update).not.toHaveBeenCalled();

        // transferEquivalentBilingualOwnersForSession 覆盖空 mutation 与 undefined session
        const resolver = transferEquivalentBilingualOwnersForSession(
            undefined,
            [],
            createBilingualRemountCapitulationRegistry(),
            scheduleProgressPublish,
            removeScheduled,
        );
        expect(typeof resolver).toBe('function');
    });

    it('routeLifecycle: clears statefulAttributeTimers including boundaryTimer', () => {
        vi.useFakeTimers();
        const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
        const session = makeFakeSession();
        const p = doc.getElementById('p')!;
        const timer = Number(setTimeout(() => {}, 1000));
        const boundaryTimer = Number(setTimeout(() => {}, 2000));
        const timer2 = Number(setTimeout(() => {}, 1000));
        const p2 = doc.createElement('p');
        session.statefulAttributeTimers.set(p, {timer, boundaryTimer});
        session.statefulAttributeTimers.set(p2, {timer: timer2});
        session.pruneTimer = Number(setTimeout(() => {}, 3000));
        session.pruneIterator = [][Symbol.iterator]();
        session.pruneRequested = true;
        resetFullPageRouteSession(session, null, {observe: vi.fn(), rescan: vi.fn()});
        expect(clearSpy).toHaveBeenCalledWith(timer);
        expect(clearSpy).toHaveBeenCalledWith(boundaryTimer);
        expect(clearSpy).toHaveBeenCalledWith(timer2);
        expect(session.statefulAttributeTimers.size).toBe(0);
    });

    it('mutationObservation: caps per-target scope rechecks to avoid livelock', () => {
        const a = doc.createElement('div');
        const b = doc.createElement('div');
        const tasks: Array<() => void> = [];
        const checks = new Map<HTMLElement, number>();
        const scheduler = createBudgetedScopeChecks<HTMLElement>({
            active: () => true,
            now: () => 0,
            schedule: (fn) => { tasks.push(fn); return tasks.length; },
            cancel: vi.fn(),
            withBatch: (run) => run((target) => {
                checks.set(target, (checks.get(target) ?? 0) + 1);
                return target === b;
            }),
        });
        scheduler.enqueue([a, b]);
        while (tasks.length > 0 && tasks.length < 10) {
            tasks.shift()!();
        }
        expect(checks.get(a)).toBeGreaterThanOrEqual(1);
        expect(checks.get(a)).toBeLessThanOrEqual(4);

        // 覆盖 mutationTargetElement 非元素 Fragment、createMutationRescanSelector 时间片耗尽与空根、以及 inactive flush
        const frag = doc.createDocumentFragment();
        expect(mutationTargetElement(frag)).toBeNull();
        let fakeClock = 0;
        const sel = createMutationRescanSelector(
            {dirtyRoots: new Set([doc.createElement('div')]), broadRescanRoots: new WeakSet(), broadRescanCooldowns: new WeakMap()},
            () => { fakeClock += 10; return fakeClock; },
            false,
        );
        expect(sel.take()).toBeNull();
        expect(sel.delay()).toBe(16);

        let isActive = true;
        const tasks2: Array<() => void> = [];
        const cancel2 = vi.fn();
        const s2 = createBudgetedScopeChecks<HTMLElement>({
            active: () => isActive,
            now: () => 0,
            schedule: (fn) => { tasks2.push(fn); return tasks2.length; },
            cancel: cancel2,
            withBatch: (run) => run(() => false),
        });
        s2.enqueue([a]);
        isActive = false;
        while (tasks2.length) tasks2.shift()!();
        s2.cancel();
    });

    it('orphanArtifacts: rejects replacements exceeding node count or text length budget', () => {
        const p = doc.getElementById('p')!;
        const attempt = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        expect(markTranslationComplete(p, attempt.state, attempt.generation, false)).toBe(true);

        // 构造超长文本节点触发 MAX_EQUIVALENT_TEXT_LENGTH
        const hugeRemoved = doc.createElement('div');
        hugeRemoved.textContent = 'x'.repeat(100_000);
        const hugeAdded = doc.createElement('div');
        hugeAdded.textContent = 'x'.repeat(100_000);
        expect(isTextEquivalentHostReplacement({
            type: 'childList',
            addedNodes: [p, hugeAdded] as unknown as NodeList,
            removedNodes: [p, hugeRemoved] as unknown as NodeList,
        } as MutationRecord)).toBe(false);

        // 构造超过节点预算（MAX_EQUIVALENT_CLONE_NODES = 1000）的子树
        const bigTree = doc.createElement('div');
        for (let i = 0; i < 1050; i += 1) bigTree.appendChild(doc.createElement('span'));
        expect(isTextEquivalentHostReplacement({
            type: 'childList',
            addedNodes: [p, bigTree] as unknown as NodeList,
            removedNodes: [p, bigTree.cloneNode(true)] as unknown as NodeList,
        } as MutationRecord)).toBe(false);

        // 覆盖顶级 NodeList 节点数直接超出 MAX_EQUIVALENT_CLONE_NODES (L123)
        const manyTop = Array.from({length: 1005}, () => doc.createElement('span'));
        expect(isTextEquivalentHostReplacement({
            type: 'childList',
            addedNodes: [p, ...manyTop] as unknown as NodeList,
            removedNodes: [p, ...manyTop] as unknown as NodeList,
        } as MutationRecord)).toBe(false);

        // 覆盖嵌套 manpage feedback 外框清理 (L62-66, L73-77) 与 normalizeOrphanedTranslationArtifacts
        const host = doc.createElement('div');
        const outerFb = doc.createElement('div');
        outerFb.className = 'fluent-read-manpage-feedback';
        outerFb.setAttribute('data-fr-translation-owned', 'true');
        const innerFb = doc.createElement('div');
        innerFb.className = 'fluent-read-manpage-feedback';
        innerFb.setAttribute('data-fr-translation-owned', 'true');
        outerFb.appendChild(innerFb);
        host.appendChild(outerFb);
        doc.body.appendChild(host);
        normalizeOrphanedTranslationOwner(innerFb);
        expect(outerFb.isConnected).toBe(false);

        const detachedParent = doc.createElement('div');
        const soloFb = doc.createElement('div');
        soloFb.className = 'fluent-read-manpage-feedback';
        soloFb.setAttribute('data-fr-translation-owned', 'true');
        detachedParent.appendChild(soloFb);
        normalizeOrphanedTranslationOwner(soloFb);
        expect(soloFb.parentElement).toBeNull();
        normalizeOrphanedTranslationArtifacts(doc.body);
    });

    it('tooltipPassthrough: collects ancestor/descendant tooltips, skips interactive ones, and tracks ref counts', () => {
        const outer = doc.createElement('div');
        outer.setAttribute('role', 'tooltip');
        const inner = doc.createElement('div');
        inner.setAttribute('role', 'tooltip');
        inner.className = 'tooltip';
        const node = doc.createElement('span');
        const childTip = doc.createElement('span');
        childTip.setAttribute('role', 'tooltip');
        node.appendChild(childTip);
        inner.appendChild(node);
        outer.appendChild(inner);
        doc.body.appendChild(outer);

        const tips = collectTranslationTooltips(node);
        expect(tips).toContain(outer);
        expect(tips).toContain(inner);
        expect(tips).toContain(childTip);

        expect(isNonInteractiveTooltip(childTip)).toBe(true);
        const interactive = doc.createElement('div');
        interactive.setAttribute('tabindex', '0');
        expect(isNonInteractiveTooltip(interactive)).toBe(false);

        // 多 owner 共享引用计数
        const node2 = doc.createElement('span');
        attachTooltipPassthrough(node, [childTip, interactive]);
        attachTooltipPassthrough(node2, [childTip]);
        expect(childTip.getAttribute('data-fr-tooltip-passthrough')).toBe('true');
        expect(interactive.getAttribute('data-fr-tooltip-passthrough')).toBeNull();
        detachTooltipPassthrough(node);
        expect(childTip.getAttribute('data-fr-tooltip-passthrough')).toBe('true');
        detachTooltipPassthrough(node2);
        expect(childTip.getAttribute('data-fr-tooltip-passthrough')).toBeNull();
        detachTooltipPassthrough(node2); // 幂等

        // 含非 tooltip 子元素与重复 tooltip 后代分支 (L24-25)
        const holder = doc.createElement('div');
        const nonTip = doc.createElement('span');
        holder.appendChild(nonTip);
        expect(collectTranslationTooltips(holder)).toEqual([]);
        const tipInside = doc.createElement('div');
        tipInside.setAttribute('role', 'tooltip');
        holder.appendChild(tipInside);
        expect(collectTranslationTooltips(holder)).toEqual([tipInside]);
    });

    it('replayContract & types: validates inline-code replay arrays and missing getPropertyPriority', () => {
        const replay = createBilingualTranslationReplay(['a ', ' b'], ['甲', '乙'], {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            style: 0,
            inlineCodeTexts: ['x'],
            inlineCodeClasses: [''],
            inlineCodeSourceTexts: ['a ', ' b'],
        });
        expect(replay.inlineCodeTexts).toEqual(['x']);
        expect(replay.inlineCodeClasses).toEqual(['']);
        expect(replay.inlineCodeSourceTexts).toEqual(['a ', ' b']);

        const p = doc.getElementById('p')!;
        const state = {
            mode: 'bilingual',
            bilingualReplay: {
                ...replay,
                inlineCodeTexts: [],
            },
        } as unknown as TranslationState;
        expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);

        // 无 inlineCodeTexts 长度匹配、hosts 数量不匹配
        const badHosts = {
            ...state,
            mode: 'single',
            singleTextSlotHosts: [],
            bilingualReplay: replay,
        } as unknown as TranslationState;
        expect(inlineCodeReplaySourceIsCurrent(p, badHosts)).toBe(false);

        // 缺少 child 文本节点的非 Text 节点
        const nonTextP = doc.createElement('p');
        nonTextP.append(doc.createElement('em'), doc.createElement('code'), doc.createElement('em'));
        doc.body.appendChild(nonTextP);
        expect(inlineCodeReplaySourceIsCurrent(nonTextP, {
            mode: 'bilingual',
            bilingualReplay: replay,
        } as unknown as TranslationState)).toBe(false);

        // types.ts: getStylePropertyPriority/Value when getPropertyPriority missing, present, or getPropertyValue returns null
        const bareStyle = {getPropertyValue: () => undefined} as unknown as CSSStyleDeclaration;
        expect(getStylePropertyPriority(bareStyle, 'color')).toBe('');
        expect(getStylePropertyValue(bareStyle, 'color')).toBe('');
        const fullStyle = {
            getPropertyPriority: () => 'important',
            getPropertyValue: () => 'red',
        } as unknown as CSSStyleDeclaration;
        expect(getStylePropertyPriority(fullStyle, 'color')).toBe('important');
        expect(getStylePropertyValue(fullStyle, 'color')).toBe('red');
    });

    it('sourceStructureSignature: covers overflow budgets, omitted tags, semantic classes, and whitespace preservation in <pre>', () => {
        const pre = doc.createElement('pre');
        const text = doc.createTextNode('  keep   spaces  ');
        const script = doc.createElement('script');
        script.textContent = 'ignored()';
        const hidden = doc.createElement('span');
        hidden.className = 'sr-only';
        hidden.setAttribute('title', 'hidden');
        hidden.textContent = 'sr';
        pre.append(text, script, hidden);
        doc.body.appendChild(pre);
        const sig = getTranslationSourceStructureSignature(pre);
        expect(sig.startsWith('s64:')).toBe(true);

        // 字符预算溢出
        const huge = doc.createElement('p');
        huge.textContent = 'a'.repeat(140_000);
        doc.body.appendChild(huge);
        expect(getTranslationSourceStructureSignature(huge)).toBe('overflow');

        // 深度预算溢出
        let leaf: HTMLElement = doc.createElement('div');
        const root = leaf;
        for (let i = 0; i < 135; i += 1) {
            const next = doc.createElement('div');
            leaf.appendChild(next);
            leaf = next;
        }
        doc.body.appendChild(root);
        expect(getTranslationSourceStructureSignature(root)).toBe('overflow');

        // 节点预算溢出
        const wide = doc.createElement('div');
        for (let i = 0; i < 4100; i += 1) wide.appendChild(doc.createElement('span'));
        doc.body.appendChild(wide);
        expect(getTranslationSourceStructureSignature(wide)).toBe('overflow');
    });

    it('artifactTrust: handles compat extension attributes, missing attrs, and empty scope budget identity', () => {
        expect(isBilingualArtifactHostWriteBudgetCapitulated(doc.getElementById('p')!, 'hi', 's64:1:1:1', 'id')).toBe(false);

        const template = doc.createElement('span');
        template.className = 'fluent-read-bilingual-content';
        template.setAttribute('data-fr-translation-owned', 'true');
        template.setAttribute('ultimate-bold-correct', '');
        template.setAttribute('data-spai-bg-prepared', '1');
        template.setAttribute('lang', 'zh-Hans');
        template.textContent = '你好';
        const artifact = doc.createElement('span');
        artifact.className = 'fluent-read-bilingual-content';
        artifact.setAttribute('data-fr-translation-owned', 'true');
        artifact.setAttribute('lang', 'zh-Hans');
        artifact.setAttribute('ultimate-bold-correct', '');
        artifact.setAttribute('data-spai-bg-prepared', '1');
        artifact.textContent = '你好';
        const state = {
            bilingualContentTemplate: template,
            bilingualHTML: template.innerHTML,
        } as unknown as TranslationState;
        expect(isTrustedBilingualArtifactWithHostClass(artifact, state)).toBe(true);
        artifact.removeAttribute('lang');
        expect(isTrustedBilingualArtifactWithHostClass(artifact, state)).toBe(false);
        template.removeAttribute('lang');
        expect(isTrustedBilingualArtifactWithHostClass(artifact, state)).toBe(true);
        artifact.setAttribute('data-extra', '1');
        expect(isTrustedBilingualArtifactWithHostClass(artifact, state)).toBe(false);
        // 模板含 compat 属性、artifact 不含 compat 属性 (L292-296)
        artifact.removeAttribute('data-extra');
        artifact.removeAttribute('ultimate-bold-correct');
        artifact.removeAttribute('data-spai-bg-prepared');
        expect(isTrustedBilingualArtifactWithHostClass(artifact, state)).toBe(true);

        // artifact 新增 fluent-read-* class 或语义 class 时拒绝
        artifact.classList.add('fluent-read-forged');
        expect(isTrustedBilingualArtifactWithHostClass(artifact, state)).toBe(false);
        artifact.classList.remove('fluent-read-forged');
        artifact.classList.add('notranslate');
        expect(isTrustedBilingualArtifactWithHostClass(artifact, state)).toBe(false);
        artifact.classList.remove('notranslate');
        expect(isBilingualArtifactHostWriteBudgetCapitulated(doc.getElementById('p')!, 'hi', 's64:1:1:1', undefined, undefined)).toBe(false);
    });

    it('layoutOverrides & ownershipIndex: guards missing state, disconnected/removed owners, and empty style release', () => {
        const orphan = doc.createElement('div');
        expect(reconcileSharedTranslationLayoutOverrides(orphan, () => {})).toBe(false);
        releaseTranslationHeightOverride(orphan);
        clearOwnershipIndex(orphan);
        expect(getTranslationOwnersForIndexedNode(orphan)).toEqual([]);

        const p = doc.getElementById('p')!;
        const attempt = beginTranslation(p, 'bilingual', 'content', false, 'Hello world.', [p.firstChild as Text])!;
        expect(markTranslationComplete(p, attempt.state, attempt.generation, false)).toBe(true);
        const wrapper = doc.createElement('span');
        wrapper.className = 'fluent-read-bilingual-content';
        wrapper.setAttribute('data-fr-translation-owned', 'true');
        p.appendChild(wrapper);
        setBilingualContent(p, wrapper, createReplay(['Hello world.'], ['你好。'], {
            sourceLanguage: 'en', targetLanguage: 'zh-Hans', service: 'microsoft', style: 0,
        }));
        expect(getTranslationOwnersForRemovedNode(wrapper)).toEqual([p]);
        expect(getTranslationState(p)).toBeDefined();

        // acquireSharedTranslationLayoutOverride 追加缺失属性与 releaseTranslationHeightOverride 保留/清空路径
        const container = doc.getElementById('main')!;
        expect(acquireSharedTranslationLayoutOverride(
            p,
            container,
            [{property: 'overflow', value: 'visible', priority: 'important'}],
            () => {},
        )).toBe(true);
        // 宿主篡改 style 后追加新属性 (height) 再释放 height
        container.setAttribute('style', 'overflow: hidden !important; height: 20px');
        expect(acquireSharedTranslationLayoutOverride(
            p,
            container,
            [
                {property: 'overflow', value: 'visible', priority: 'important'},
                {property: 'height', value: 'auto', priority: 'important'},
            ],
            () => {},
        )).toBe(true);
        expect(reconcileSharedTranslationLayoutOverrides(p, () => {})).toBe(true);
        releaseTranslationHeightOverride(container);

        // 只含 height 的覆盖释放后清空并恢复
        const soloBox = doc.createElement('div');
        doc.body.appendChild(soloBox);
        soloBox.appendChild(p);
        acquireSharedTranslationLayoutOverride(
            p,
            soloBox,
            [{property: 'height', value: 'auto', priority: 'important'}],
            () => {},
        );
        soloBox.setAttribute('style', 'color: blue');
        releaseTranslationHeightOverride(soloBox);

        // ancestorChain & observerRoots
        expect(translationLayoutAncestorChain(p).length).toBeGreaterThanOrEqual(1);
        const detachedHost = doc.createElement('div');
        const sr = detachedHost.attachShadow({mode: 'open'});
        const inner = doc.createElement('p');
        sr.appendChild(inner);
        expect(translationLayoutObserverRoots(inner, new Set([inner])).has(sr)).toBe(true);

        // ownershipIndex: resolveTranslationStateNode 含非元素子节点、svg/img 图标、多 synthetic 段
        const host = doc.createElement('div');
        host.appendChild(doc.createElement('svg'));
        host.appendChild(doc.createTextNode('inline text'));
        expect(resolveTranslationStateNode({element: host, kind: 'content', reason: 't'})).toBe(host);
    });
});
