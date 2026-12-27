/**
 * @file tests/fullPageRuntimeHelpers.test.ts
 * 文件职责：针对全文翻译运行时拆分出的事件接线（runtimeSessionEvents）与变更归属判定（runtimeMutationOwnership）提供直接分支单元测试。
 * 主要内容：覆盖开放 ShadowRoot 发现、滚动回调、扩展自有 transition/animation 过滤、close/toggle 立即刷新与 rAF 合并及取消；以及候选遗忘、节点归属匹配、错误兜底提取、用户取消记忆、加载期合成子列表校验与错误/加载/单语态 MutationRecord 归属判定。
 * 模块边界：仅操作 linkedom DOM 与最小 FullPageSession 内存对象，不触发真实翻译网络或后台消息通道。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';

const helperMocks = vi.hoisted(() => ({
    requestConfigPatch: vi.fn(async () => undefined),
}));

vi.mock('@/src/services/config/store', () => ({
    config: {uiLanguage: 'zh-CN', theme: 'auto'},
    requestConfigPatch: helperMocks.requestConfigPatch,
}));
vi.mock('@/src/features/full-page-translation/content/translationRequest', () => ({
    getTranslationInvocationIdentity: () => 'test-identity',
    clearFullPageTranslationRequestCache: () => undefined,
}));
import {
    createFullPageDiagnosticTracker,
    dismissHoverSameLanguageNotice,
    FULL_PAGE_NO_CONTENT_NOTICE_KEY,
    notifyHoverSameLanguageSkipped,
    openTranslationSettingsPage,
    persistTargetLanguagePatch,
    resetSameLanguageNoticeState,
    resolveTranslationUnchangedSkipReason,
    scheduleFullPageProgressPublish,
} from '@/src/features/full-page-translation/content/runtimeDiagnostics';
import {
    getFullPageTranslationDiagnostic,
    notifyFullPageTranslationDiagnostic,
} from '@/src/features/full-page-translation/content/stateNotification';
import {
    attachFullPageSessionEvents,
} from '@/src/features/full-page-translation/content/runtimeSessionEvents';
import {
    candidateLifecycleSource,
    forgetScheduledCandidate,
    isIntactLoadingSyntheticChildList,
    isOwnTranslationMutation,
    rememberUserCancelledCandidate,
    removeScheduledForStateTarget,
} from '@/src/features/full-page-translation/content/runtimeMutationOwnership';
import {normalizeOrphanedTranslationOwner} from '@/src/features/full-page-translation/content/orphanArtifacts';
import {createFullPageQueueState} from '@/src/features/full-page-translation/content/fullPageQueue';
import {
    beginTranslation,
    getTranslationState,
    markTranslationComplete,
    markTranslationError,
    restoreAllTranslations,
    setBilingualContent,
    type TranslationState,
} from '@/src/features/full-page-translation/content/state';
import {createFullPageSessionState, type FullPageSession} from '@/src/features/full-page-translation/content/fullPageSession';
import {services} from '@/src/core/config/catalog';
import type {TranslationCandidate} from '@/src/core/translation/public';

function installDom(html = '<!doctype html><html><body><div id="root"><p id="p1">Hello world</p></div></body></html>') {
    const dom = parseHTML(html);
    const {window, document} = dom;
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('Text', window.Text);
    return {window, document};
}

function createMinimalSession(): FullPageSession {
    return {
        ...createFullPageQueueState(),
        active: true,
        automatic: false,
        routeDriven: false,
        initialRootDiscoveryDone: false,
        hasEverTranslated: false,
        sameTargetSkippedCount: 0,
        excludedLanguageSkippedCount: 0,
        recordedSameLanguageAttempt: false,
        notifiedSameLanguage: false,
        translationConfig: {targetLanguage: 'en', service: 'microsoft', displayMode: 'bilingual'},
        modal: null,
        modalDirty: false,
        dirtyRoots: new Set(),
        activeDiscovery: null,
        flushTimer: null,
        mutationFlushTimer: null,
        shadowEventController: new AbortController(),
        scrollController: {note: vi.fn(), isScrolling: () => false, reset: vi.fn()},
        scheduled: new Map(),
        inFlightCandidates: new Map(),
        statefulTargetsByAncestor: new Map(),
        candidateAnchors: new Map(),
        observedCandidates: new Map(),
        candidateOwnerKeys: new Map(),
        observer: {observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn()},
        userCancelledCandidates: new WeakMap(),
    } as unknown as FullPageSession;
}

function dispatchDocEvent(window: Window & {Event: typeof Event}, document: Document, type: string, target: EventTarget) {
    const ev = new window.Event(type, {bubbles: true});
    if (target === document) {
        document.dispatchEvent(ev);
    } else {
        target.dispatchEvent(ev);
    }
}

afterEach(() => {
    try {restoreAllTranslations();} catch { /* ignore */ }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('runtimeSessionEvents 完整事件分支', () => {
    it('覆盖 shadowRoot 发现、滚动、自有过渡过滤、rAF 合并、close/toggle 立即刷新与 abort 取消', () => {
        const {window, document} = installDom();
        let nextFrameId = 1;
        const frames = new Map<number, FrameRequestCallback>();
        window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
            const id = nextFrameId++;
            frames.set(id, cb);
            return id;
        });
        window.cancelAnimationFrame = vi.fn((id: number) => {
            frames.delete(id);
        });

        const session = createMinimalSession();
        let current = true;
        const callbacks = {
            isCurrentSession: () => current,
            observeRoot: vi.fn(),
            enqueueRescan: vi.fn(),
            refreshModal: vi.fn(),
            scheduleDrain: vi.fn(),
        };

        attachFullPageSessionEvents(session, callbacks);

        // 1. shadow root 事件：非 Element 目标（document）、无 shadowRoot 目标、有效 shadowRoot 目标
        dispatchDocEvent(window, document, 'fluentread-open-shadow-root', document);
        expect(callbacks.observeRoot).not.toHaveBeenCalled();

        const hostWithoutShadow = document.createElement('div');
        document.body.appendChild(hostWithoutShadow);
        dispatchDocEvent(window, document, 'fluentread-open-shadow-root', hostWithoutShadow);
        expect(callbacks.observeRoot).not.toHaveBeenCalled();

        const hostWithShadow = document.createElement('div');
        const fakeShadow = document.createElement('div');
        Object.defineProperty(hostWithShadow, 'shadowRoot', {configurable: true, value: fakeShadow});
        document.body.appendChild(hostWithShadow);
        dispatchDocEvent(window, document, 'fluentread-open-shadow-root', hostWithShadow);
        expect(callbacks.observeRoot).toHaveBeenCalledWith(session, fakeShadow);
        expect(callbacks.enqueueRescan).toHaveBeenCalledWith(session, fakeShadow);
        expect(callbacks.refreshModal).toHaveBeenCalledTimes(1);

        // 2. scroll 事件（含内部滚动容器 target 透传）
        const innerScroller = document.createElement('div');
        let innerTop = 300;
        Object.defineProperty(innerScroller, 'scrollTop', {configurable: true, get: () => innerTop});
        document.body.appendChild(innerScroller);
        dispatchDocEvent(window, document, 'scroll', innerScroller);
        innerTop = 180;
        dispatchDocEvent(window, document, 'scroll', innerScroller);
        expect(session.scrollDirection).toBe('backward');
        document.dispatchEvent(new window.Event('scroll'));
        expect(session.scrollController.note).toHaveBeenCalled();
        expect(callbacks.scheduleDrain).toHaveBeenCalled();

        // 3. transitionend / animationend：扩展自有节点被过滤；普通节点与非 Element 节点安排 rAF
        const owned = document.createElement('div');
        owned.setAttribute('data-fr-translation-owned', 'true');
        document.body.appendChild(owned);
        dispatchDocEvent(window, document, 'transitionend', owned);
        expect(frames.size).toBe(0);

        const plain = document.createElement('div');
        document.body.appendChild(plain);
        dispatchDocEvent(window, document, 'animationend', plain);
        expect(session.modalDirty).toBe(true);
        expect(frames.size).toBe(1);

        // 重复 resize 合并到同一帧
        window.dispatchEvent(new window.Event('resize'));
        expect(frames.size).toBe(1);

        // 非 Element 目标触发 transitionend（覆盖 isElementNode false 分支）
        dispatchDocEvent(window, document, 'transitionend', document);

        // rAF 回调执行（活跃态）
        const [[firstId, firstCb]] = Array.from(frames.entries());
        frames.delete(firstId);
        firstCb(16);
        expect(callbacks.refreshModal).toHaveBeenCalledTimes(2);

        // 4. close 与 toggle 取消已有 rAF 并立即刷新（以及无挂起帧时的 toggle）
        window.dispatchEvent(new window.Event('resize'));
        expect(frames.size).toBe(1);
        dispatchDocEvent(window, document, 'close', plain);
        expect(window.cancelAnimationFrame).toHaveBeenCalledTimes(1);
        expect(callbacks.refreshModal).toHaveBeenCalledTimes(3);

        dispatchDocEvent(window, document, 'toggle', plain);
        expect(callbacks.refreshModal).toHaveBeenCalledTimes(4);

        // 5. rAF 回调触发时会话已失活 -> 不再刷新
        window.dispatchEvent(new window.Event('resize'));
        const [[secondId, secondCb]] = Array.from(frames.entries());
        frames.delete(secondId);
        current = false;
        secondCb(32);
        expect(callbacks.refreshModal).toHaveBeenCalledTimes(4);

        // 失活态事件全部短路
        window.dispatchEvent(new window.Event('resize'));
        dispatchDocEvent(window, document, 'fluentread-open-shadow-root', hostWithShadow);

        // 6. 活跃态排帧后 abort 取消 rAF
        current = true;
        window.dispatchEvent(new window.Event('resize'));
        expect(frames.size).toBe(1);
        session.shadowEventController.abort();
        expect(window.cancelAnimationFrame).toHaveBeenCalledTimes(2);
    });
});

describe('runtimeMutationOwnership 边界与变更归属判定', () => {
    it('覆盖候选遗忘、过期 owner key、节点包含匹配、异常回退提取与用户取消记录', () => {
        const {document} = installDom();
        const session = createMinimalSession();
        const p1 = document.getElementById('p1') as HTMLElement;
        const innerSpan = document.createElement('span');
        innerSpan.textContent = 'Inner';
        p1.appendChild(innerSpan);
        const otherDiv = document.createElement('div');
        otherDiv.textContent = 'Other';
        document.body.appendChild(otherDiv);

        const onProgress = vi.fn();
        const candA: TranslationCandidate = {element: p1, scope: 'main', nodes: [innerSpan]} as unknown as TranslationCandidate;
        const candB: TranslationCandidate = {element: otherDiv, scope: 'main', nodes: [otherDiv]} as unknown as TranslationCandidate;

        // 1. session 为 undefined 时直接返回
        forgetScheduledCandidate(undefined, candA, onProgress);
        expect(onProgress).not.toHaveBeenCalled();

        // 2. 不在 scheduled 中但在 pending 中 -> 触发 onProgressChange
        session.pending.set(innerSpan, candA);
        forgetScheduledCandidate(session, candA, onProgress);
        expect(onProgress).toHaveBeenCalledTimes(1);

        // 3. removeScheduledForStateTarget：包含已失效 key（!candidate）、仅靠 candidate.nodes 命中、以及不命中分支
        const staleKey = document.createTextNode('stale');
        const candByNode: TranslationCandidate = {element: otherDiv, scope: 'main', nodes: [innerSpan]} as unknown as TranslationCandidate;
        session.scheduled.set(innerSpan, candByNode);
        session.scheduled.set(otherDiv, candB);
        session.candidateOwnerKeys.set(p1, new Set<Node>([staleKey, innerSpan, otherDiv]));
        removeScheduledForStateTarget(session, p1, onProgress);
        expect(session.scheduled.has(innerSpan)).toBe(false);
        expect(session.scheduled.has(otherDiv)).toBe(true);

        // 4. candidateLifecycleSource 异常回退（非空与 null textContent）
        const throwingEl = document.createElement('p');
        throwingEl.textContent = 'Fallback text';
        const badCand = {element: throwingEl, scope: 'main', get nodes() {throw new Error('boom');}} as unknown as TranslationCandidate;
        expect(candidateLifecycleSource(badCand)).toBe('Fallback text');
        Object.defineProperty(throwingEl, 'textContent', {configurable: true, value: null});
        expect(candidateLifecycleSource(badCand)).toBe('');

        // 5. rememberUserCancelledCandidate: 空 state.sourceText 回退 + null 节点忽略
        rememberUserCancelledCandidate(
            session,
            {element: p1, scope: 'main'} as unknown as TranslationCandidate,
            p1,
            {sourceText: '', syntheticSourceNodes: [null as unknown as Node]} as never,
        );
        expect(session.userCancelledCandidates.get(p1)).toBeDefined();
    });

    it('覆盖合成加载期子列表校验与 isOwnTranslationMutation 全部状态分支', () => {
        const {document} = installDom();
        const root = document.getElementById('root') as HTMLElement;
        const p1 = document.getElementById('p1') as HTMLElement;
        const checks = new WeakMap<TranslationState, boolean>();

        // 0. 同值属性复写（oldValue === getAttribute(attributeName)）直接视为无变化自有/噪声记录 -> true
        const unchangedAttr = document.createElement('div');
        unchangedAttr.setAttribute('data-state', 'open');
        root.appendChild(unchangedAttr);
        expect(isOwnTranslationMutation({
            type: 'attributes',
            target: unchangedAttr,
            attributeName: 'data-state',
            oldValue: 'open',
            addedNodes: [],
            removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);

        // 1. 孤儿 owner class mutation 消费返回 true
        const orphanOwner = document.createElement('div');
        orphanOwner.className = 'keep fluent-read-bilingual';
        const orphanArt = document.createElement('span');
        orphanArt.className = 'fluent-read-bilingual-content';
        orphanArt.setAttribute('data-fr-translation-owned', 'true');
        orphanOwner.appendChild(orphanArt);
        root.appendChild(orphanOwner);
        normalizeOrphanedTranslationOwner(orphanOwner);
        expect(isOwnTranslationMutation({
            type: 'attributes',
            target: orphanOwner,
            attributeName: 'class',
            oldValue: null,
            addedNodes: [],
            removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);

        // 2. 非 childList 且落在非 bilingual-content 的扩展自有节点 -> true
        const ownedSpinner = document.createElement('span');
        ownedSpinner.setAttribute('data-fr-translation-owned', 'true');
        root.appendChild(ownedSpinner);
        expect(isOwnTranslationMutation({
            type: 'attributes',
            target: ownedSpinner,
            attributeName: 'style',
            oldValue: null,
            addedNodes: [],
            removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);

        // 3. mutationElement 为 null（孤立文本节点） -> false
        const detachedText = document.createTextNode('orphan');
        expect(isOwnTranslationMutation({
            type: 'characterData',
            target: detachedText,
            oldValue: null,
            addedNodes: [],
            removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(false);

        // 4. isIntactLoadingSyntheticChildList：缺失 syntheticSourceNodes、伪造额外产物、缺失 sourceTextNodes
        const synth = document.createElement('span');
        synth.setAttribute('data-fr-translation-segment', 'true');
        const txt = document.createTextNode('abc');
        synth.appendChild(txt);
        root.appendChild(synth);
        expect(isIntactLoadingSyntheticChildList(synth, {syntheticSegment: true} as never)).toBe(false);

        const fakeArt = document.createElement('span');
        fakeArt.className = 'fluent-read-loading';
        fakeArt.setAttribute('data-fr-translation-owned', 'true');
        synth.appendChild(fakeArt);
        expect(isIntactLoadingSyntheticChildList(synth, {
            syntheticSegment: true,
            syntheticSourceNodes: [txt, fakeArt],
            sourceHTML: synth.innerHTML,
        } as never)).toBe(false);
        fakeArt.remove();
        expect(isIntactLoadingSyntheticChildList(synth, {
            syntheticSegment: true,
            syntheticSourceNodes: [txt],
            sourceHTML: 'abc',
            sourceTextNodes: undefined,
        } as never)).toBe(false);

        // 5. loading 态 class attribute mutation
        const loadingAttempt = beginTranslation(p1, 'bilingual')!;
        expect(isOwnTranslationMutation({
            type: 'attributes',
            target: p1,
            attributeName: 'class',
            oldValue: 'old',
            addedNodes: [],
            removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);

        // 6. error 态 class / style / childList / characterData
        expect(markTranslationError(p1, loadingAttempt.state, loadingAttempt.generation, false)).toBe(true);
        const errorState = getTranslationState(p1)!;
        const retryEl = document.createElement('span');
        retryEl.className = 'fluent-read-retry-wrapper';
        retryEl.setAttribute('data-fr-translation-owned', 'true');
        p1.appendChild(retryEl);
        errorState.retryWrapper = retryEl;
        errorState.renderedClassAttribute = p1.getAttribute('class');
        errorState.renderedStyleAttribute = p1.getAttribute('style');
        // 只忽略当前反馈框内部的变化，不能放过同名克隆、身份标记被删或反馈框从正文移除。
        const changed = (target: Node) => isOwnTranslationMutation({
            type: 'childList', target, addedNodes: [document.createTextNode('重试')], removedNodes: [], oldValue: null,
        } as unknown as MutationRecord, checks);
        expect(changed(retryEl)).toBe(true);
        const copy = retryEl.cloneNode(true) as HTMLElement;
        p1.appendChild(copy);
        expect(changed(copy)).toBe(false);
        copy.remove();
        retryEl.removeAttribute('data-fr-translation-owned');
        expect(changed(retryEl)).toBe(false);
        retryEl.setAttribute('data-fr-translation-owned', 'true');
        retryEl.remove();
        expect(isOwnTranslationMutation({
            type: 'childList', target: p1, addedNodes: [], removedNodes: [retryEl], oldValue: null,
        } as unknown as MutationRecord, checks)).toBe(false);
        p1.appendChild(retryEl);
        expect(isOwnTranslationMutation({
            type: 'attributes', target: p1, attributeName: 'class', oldValue: 'other', addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);
        expect(isOwnTranslationMutation({
            type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);
        expect(isOwnTranslationMutation({
            type: 'childList', target: p1, oldValue: null, addedNodes: [retryEl], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);
        // error 态非产物 / 子元素节点分支
        expect(isOwnTranslationMutation({
            type: 'childList', target: p1, oldValue: null, addedNodes: [document.createElement('i')], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(false);
        expect(isOwnTranslationMutation({
            type: 'characterData', target: p1.firstChild!, oldValue: null, addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(false);

        // 7. 非 error/loading/translated 阶段 -> false
        (errorState as unknown as {phase: string}).phase = 'restored';
        expect(isOwnTranslationMutation({
            type: 'characterData', target: p1.firstChild!, oldValue: null, addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(false);
        restoreAllTranslations();

        // 8. translated + single 模式 characterData（textSlotsApplied true/false + nodeValue 为 null 与字符串）
        const p2 = document.createElement('p');
        const singleText = document.createTextNode('Original');
        p2.appendChild(singleText);
        root.appendChild(p2);
        const singleAttempt = beginTranslation(p2, 'single')!;
        expect(markTranslationComplete(p2, singleAttempt.state, singleAttempt.generation, false)).toBe(true);
        singleAttempt.state.textSlotsApplied = true;
        singleAttempt.state.translatedTextValues = new Map([[singleText, 'Original']]);
        expect(isOwnTranslationMutation({
            type: 'characterData', target: singleText, oldValue: 'Old', addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);

        singleAttempt.state.translatedTextValues = new Map([[singleText, '']]);
        Object.defineProperty(singleText, 'nodeValue', {configurable: true, value: null});
        expect(isOwnTranslationMutation({
            type: 'characterData', target: singleText, oldValue: 'Old', addedNodes: [], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);
    });

    it('忽略挂在 document.body 上的自有 UI 浮层 childList 变更，同时不放过宿主普通节点或混合变更', () => {
        const {document} = installDom();
        const checks = new WeakMap<TranslationState, boolean>();
        const tooltipHost = document.createElement('div');
        tooltipHost.id = 'fluent-read-original-tooltip-container';
        tooltipHost.setAttribute('data-fluent-read-ui', 'true');
        tooltipHost.setAttribute('data-fr-translation-owned', 'true');

        expect(isOwnTranslationMutation({
            type: 'childList', target: document.body, oldValue: null, addedNodes: [tooltipHost], removedNodes: [],
        } as unknown as MutationRecord, checks)).toBe(true);
        expect(isOwnTranslationMutation({
            type: 'childList', target: document.body, oldValue: null, addedNodes: [], removedNodes: [tooltipHost],
        } as unknown as MutationRecord, checks)).toBe(true);

        const regularDiv = document.createElement('div');
        const onlyUiAttr = document.createElement('div');
        onlyUiAttr.setAttribute('data-fluent-read-ui', 'true');
        const onlyOwnedAttr = document.createElement('div');
        onlyOwnedAttr.setAttribute('data-fr-translation-owned', 'true');
        const looseText = document.createTextNode('plain');

        for (const mutation of [
            {addedNodes: [regularDiv], removedNodes: []},
            {addedNodes: [], removedNodes: [regularDiv]},
            {addedNodes: [looseText], removedNodes: []},
            {addedNodes: [onlyUiAttr], removedNodes: []},
            {addedNodes: [onlyOwnedAttr], removedNodes: []},
            {addedNodes: [tooltipHost, regularDiv], removedNodes: []},
            {addedNodes: [], removedNodes: []},
        ]) {
            expect(isOwnTranslationMutation({
                type: 'childList', target: document.body, oldValue: null, ...mutation,
            } as unknown as MutationRecord, checks)).toBe(false);
        }
    });
});

describe('runtimeDiagnostics 零候选非静默提示生命周期（#1421）', () => {
    it('手动全文发现零候选时展示自动消失的页内通知，动态候选到达、路由切换及卸载立即清理', () => {
        vi.useFakeTimers();
        try {
            const {window, document} = installDom();
            Object.defineProperty(window, 'setTimeout', {configurable: true, value: globalThis.setTimeout});
            Object.defineProperty(window, 'clearTimeout', {configurable: true, value: globalThis.clearTimeout});
            notifyFullPageTranslationDiagnostic(undefined);
            const tracker = createFullPageDiagnosticTracker();

            // 1. 存在 pending 或 inFlight 候选时不误报无正文
            const busySession = createMinimalSession();
            const p1 = document.getElementById('p1')!;
            busySession.pending.set(p1, {element: p1, kind: 'content', reason: 'test'} as TranslationCandidate);
            tracker.notifyNoContentIfEmpty(busySession);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            busySession.pending.clear();
            busySession.inFlightCandidates.set(p1, {element: p1, kind: 'content', reason: 'test'} as TranslationCandidate);
            tracker.notifyNoContentIfEmpty(busySession);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();

            // 2. 自动触发会话仅写诊断，不弹页内通知
            const autoSession = createMinimalSession();
            autoSession.automatic = true;
            tracker.notifyNoContentIfEmpty(autoSession);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('no-content');
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            notifyFullPageTranslationDiagnostic(undefined);

            // 3. 子帧不弹重复页内通知
            const subframeSession = createMinimalSession();
            Object.defineProperty(window, 'top', {configurable: true, value: {}});
            tracker.notifyNoContentIfEmpty(subframeSession);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('no-content');
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            Object.defineProperty(window, 'top', {configurable: true, value: window});
            notifyFullPageTranslationDiagnostic(undefined);

            // 4. 手动触发零候选 -> 弹出轻通知，同会话重复调用不重复弹，动态 DOM 发现新候选后立即撤下
            const manualSession = createMinimalSession();
            tracker.notifyNoContentIfEmpty(manualSession);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('no-content');
            const host = document.getElementById('fluent-read-page-notice-host');
            expect(host).not.toBeNull();
            expect(host?.shadowRoot?.querySelector('.notice-detail')?.textContent).toContain('没有找到可翻译的正文');
            expect(FULL_PAGE_NO_CONTENT_NOTICE_KEY).toBe('full-page-no-content');
            tracker.notifyNoContentIfEmpty(manualSession);
            expect(host?.shadowRoot?.querySelectorAll('.page-notice')).toHaveLength(1);

            tracker.markDiscovered(manualSession);
            expect(host?.shadowRoot?.querySelector('.page-notice')?.classList.contains('is-leaving')).toBe(true);
            vi.advanceTimersByTime(200);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 5. 路由切换 clearSession 撤下通知
            const routeSession = createMinimalSession();
            tracker.notifyNoContentIfEmpty(routeSession);
            expect(document.getElementById('fluent-read-page-notice-host')).not.toBeNull();
            tracker.clearSession(routeSession);
            vi.advanceTimersByTime(200);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 6. 恢复/卸载 abort signal 立即销毁通知且无残留
            const abortSession = createMinimalSession();
            tracker.notifyNoContentIfEmpty(abortSession);
            expect(document.getElementById('fluent-read-page-notice-host')).not.toBeNull();
            abortSession.shadowEventController.abort();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 7. 静置自动消失（4500ms + 180ms 退场）
            const autoDismissSession = createMinimalSession();
            tracker.notifyNoContentIfEmpty(autoDismissSession);
            expect(document.getElementById('fluent-read-page-notice-host')).not.toBeNull();
            vi.advanceTimersByTime(4700);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
        } finally {
            notifyFullPageTranslationDiagnostic(undefined);
            vi.useRealTimers();
        }
    });

    it('syncSameLanguage 仅在连续手动空译出尝试时弹出提示，保留关闭恢复连击，并在产出译文或路由重置后清零', async () => {
        vi.useFakeTimers();
        try {
            const {window, document} = installDom();
            Object.defineProperty(window, 'top', {configurable: true, value: window});
            Object.defineProperty(window, 'setTimeout', {configurable: true, value: globalThis.setTimeout});
            Object.defineProperty(window, 'clearTimeout', {configurable: true, value: globalThis.clearTimeout});
            notifyFullPageTranslationDiagnostic(undefined);
            resetSameLanguageNoticeState();

            const onSwitchTargetLanguage = vi.fn();
            const onOpenSettings = vi.fn();
            const tracker = createFullPageDiagnosticTracker({onSwitchTargetLanguage, onOpenSettings});

            // 1. 非当前会话或未完成初扫/仍在忙碌/存在失败/无跳过计数均不触发
            const s1 = createMinimalSession();
            tracker.syncSameLanguage(s1, () => false, false, 0, 0);
            s1.active = false;
            tracker.syncSameLanguage(s1, () => true, false, 0, 0);
            s1.active = true;
            tracker.syncSameLanguage(s1, () => true, false, 0, 0);
            s1.initialRootDiscoveryDone = true;
            s1.sameTargetSkippedCount = 2;
            tracker.syncSameLanguage(s1, () => true, true, 0, 0);
            tracker.syncSameLanguage(s1, () => true, false, 0, 1);
            s1.sameTargetSkippedCount = 0;
            tracker.syncSameLanguage(s1, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 2. 自动会话仅发布诊断，不弹页内通知，也不累计手动尝试次数
            const autoSession = createMinimalSession();
            autoSession.automatic = true;
            autoSession.initialRootDiscoveryDone = true;
            autoSession.sameTargetSkippedCount = 3;
            tracker.syncSameLanguage(autoSession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            tracker.syncSameLanguage(autoSession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
            notifyFullPageTranslationDiagnostic(undefined);

            // 3. 子帧仅发布诊断，不弹页内通知
            const subframeSession = createMinimalSession();
            subframeSession.initialRootDiscoveryDone = true;
            subframeSession.sameTargetSkippedCount = 1;
            Object.defineProperty(window, 'top', {configurable: true, value: {}});
            tracker.syncSameLanguage(subframeSession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            Object.defineProperty(window, 'top', {configurable: true, value: window});
            notifyFullPageTranslationDiagnostic(undefined);

            // 4. 首次手动触发全因同目标语言跳过 -> 仅发布诊断、不弹提示；同会话重复同步不叠加连击
            const firstManual = createMinimalSession();
            firstManual.initialRootDiscoveryDone = true;
            firstManual.sameTargetSkippedCount = 4;
            tracker.syncSameLanguage(firstManual, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
            expect(firstManual.recordedSameLanguageAttempt).toBe(true);
            expect(firstManual.notifiedSameLanguage).toBe(false);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            tracker.syncSameLanguage(firstManual, () => true, false, 0, 0);
            expect(firstManual.notifiedSameLanguage).toBe(false);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 模拟用户关闭全文翻译（clearSession）：清空会话字段但保留连续尝试计数
            tracker.clearSession(firstManual);
            expect(firstManual.initialRootDiscoveryDone).toBe(false);
            expect(firstManual.sameTargetSkippedCount).toBe(0);
            expect(firstManual.excludedLanguageSkippedCount).toBe(0);
            expect(firstManual.notifiedSameLanguage).toBe(false);
            expect(firstManual.hasEverTranslated).toBe(false);
            expect(firstManual.recordedSameLanguageAttempt).toBe(false);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();

            // 5. 30 秒内第 2 次手动触发 -> 弹出可操作提示，点击触发一键切换；同会话再次同步不重弹
            const secondManual = createMinimalSession();
            secondManual.initialRootDiscoveryDone = true;
            secondManual.sameTargetSkippedCount = 4;
            tracker.syncSameLanguage(secondManual, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
            expect(secondManual.notifiedSameLanguage).toBe(true);
            const host = document.getElementById('fluent-read-page-notice-host');
            expect(host).not.toBeNull();
            const actionBtn = host?.shadowRoot?.querySelector<HTMLButtonElement>('.notice-action');
            expect(actionBtn).not.toBeNull();
            actionBtn?.click();
            expect(onSwitchTargetLanguage).toHaveBeenCalledWith(secondManual, 'zh-Hans');
            vi.advanceTimersByTime(200);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            tracker.syncSameLanguage(secondManual, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 6. 遵守冷却（不再 bypassCooldown）：冷却期内第 3 次尝试被静默抑制，过冷却后排除语言尝试可正常弹出
            const cooldownSession = createMinimalSession();
            cooldownSession.initialRootDiscoveryDone = true;
            cooldownSession.sameTargetSkippedCount = 2;
            tracker.syncSameLanguage(cooldownSession, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            vi.advanceTimersByTime(12_500);
            const excludedSession = createMinimalSession();
            excludedSession.initialRootDiscoveryDone = true;
            excludedSession.excludedLanguageSkippedCount = 2;
            tracker.syncSameLanguage(excludedSession, () => true, false, 0, 0);
            const excludedHost = document.getElementById('fluent-read-page-notice-host');
            expect(excludedHost).not.toBeNull();
            excludedHost?.shadowRoot?.querySelector<HTMLButtonElement>('.notice-action')?.click();
            expect(onOpenSettings).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(200);

            // 7. 后续产出译文（completed > 0）-> 标记 hasEverTranslated、清除诊断、撤销通知并重置连击
            vi.advanceTimersByTime(12_500);
            const mixedSession = createMinimalSession();
            mixedSession.initialRootDiscoveryDone = true;
            mixedSession.sameTargetSkippedCount = 2;
            tracker.syncSameLanguage(mixedSession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
            expect(document.getElementById('fluent-read-page-notice-host')).not.toBeNull();
            tracker.syncSameLanguage(mixedSession, () => true, false, 1, 0);
            expect(mixedSession.hasEverTranslated).toBe(true);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            vi.advanceTimersByTime(200);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            // 诊断已清时 completed > 0 保持幂等
            tracker.syncSameLanguage(mixedSession, () => true, false, 2, 0);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();

            // 产出译文重置了连击，下一次手动尝试重新从第 1 次计起（静默不弹）
            vi.advanceTimersByTime(12_500);
            const afterSuccess = createMinimalSession();
            afterSuccess.initialRootDiscoveryDone = true;
            afterSuccess.sameTargetSkippedCount = 2;
            tracker.syncSameLanguage(afterSuccess, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 8. 超过 30 秒窗口后连击自动过期，新尝试重新从第 1 次计起
            vi.advanceTimersByTime(31_000);
            const expiredAttempt = createMinimalSession();
            expiredAttempt.initialRootDiscoveryDone = true;
            expiredAttempt.sameTargetSkippedCount = 2;
            tracker.syncSameLanguage(expiredAttempt, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 9. resetManualAttemptStreak（路由切换）清空连击；默认 tracker 连续 2 次触发可弹并被 clearSession 撤下
            const defaultTracker = createFullPageDiagnosticTracker();
            const firstDefault = createMinimalSession();
            firstDefault.initialRootDiscoveryDone = true;
            firstDefault.sameTargetSkippedCount = 1;
            defaultTracker.syncSameLanguage(firstDefault, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            defaultTracker.resetManualAttemptStreak();
            const afterRouteReset = createMinimalSession();
            afterRouteReset.initialRootDiscoveryDone = true;
            afterRouteReset.sameTargetSkippedCount = 1;
            defaultTracker.syncSameLanguage(afterRouteReset, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            const clearTarget = createMinimalSession();
            clearTarget.initialRootDiscoveryDone = true;
            clearTarget.sameTargetSkippedCount = 1;
            defaultTracker.syncSameLanguage(clearTarget, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
            expect(document.getElementById('fluent-read-page-notice-host')).not.toBeNull();
            defaultTracker.clearSession(clearTarget);
            expect(clearTarget.initialRootDiscoveryDone).toBe(false);
            expect(clearTarget.sameTargetSkippedCount).toBe(0);
            expect(clearTarget.excludedLanguageSkippedCount).toBe(0);
            expect(clearTarget.notifiedSameLanguage).toBe(false);
            expect(clearTarget.hasEverTranslated).toBe(false);
            expect(clearTarget.recordedSameLanguageAttempt).toBe(false);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            vi.advanceTimersByTime(200);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
        } finally {
            resetSameLanguageNoticeState();
            notifyFullPageTranslationDiagnostic(undefined);
            vi.useRealTimers();
        }
    });

    it('syncSameLanguage 屏蔽路由驱动、弹窗作用域、未完成工作、虚拟列表卸载与已有译文场景的误报', async () => {
        vi.useFakeTimers();
        try {
            const {window, document} = installDom();
            Object.defineProperty(window, 'top', {configurable: true, value: window});
            Object.defineProperty(window, 'setTimeout', {configurable: true, value: globalThis.setTimeout});
            Object.defineProperty(window, 'clearTimeout', {configurable: true, value: globalThis.clearTimeout});
            notifyFullPageTranslationDiagnostic(undefined);
            resetSameLanguageNoticeState();

            const tracker = createFullPageDiagnosticTracker();
            const p1 = document.getElementById('p1')!;

            // 预热连击到 1，确保若无屏蔽保护，下一次手动尝试会直接弹提示
            vi.stubGlobal('location', {origin: 'https://x.com', pathname: '/eladgil/status/1', search: '?s=20'});
            const seed = createMinimalSession();
            seed.initialRootDiscoveryDone = true;
            seed.sameTargetSkippedCount = 1;
            tracker.syncSameLanguage(seed, () => true, false, 0, 0);
            // 同会话二次调用受 recordedSameLanguageAttempt 保护，不重复累加连击
            tracker.syncSameLanguage(seed, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            notifyFullPageTranslationDiagnostic(undefined);

            // 切换到另一页面 URL 后连击重新从 1 计起，不会因前一页尝试而首触即弹
            vi.stubGlobal('location', {origin: 'https://x.com', pathname: '/eladgil/status/2', search: ''});
            const otherPageSession = createMinimalSession();
            otherPageSession.initialRootDiscoveryDone = true;
            otherPageSession.sameTargetSkippedCount = 1;
            tracker.syncSameLanguage(otherPageSession, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            notifyFullPageTranslationDiagnostic(undefined);

            // 无 location 时回退 default 页面键
            vi.stubGlobal('location', undefined);
            const noLocSession = createMinimalSession();
            noLocSession.initialRootDiscoveryDone = true;
            noLocSession.sameTargetSkippedCount = 1;
            tracker.syncSameLanguage(noLocSession, () => true, false, 0, 0);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            notifyFullPageTranslationDiagnostic(undefined);

            // 1. routeDriven = true（SPA 导航 / X.com 媒体灯箱）：不弹页内通知
            const routeDrivenSession = createMinimalSession();
            routeDrivenSession.routeDriven = true;
            routeDrivenSession.initialRootDiscoveryDone = true;
            routeDrivenSession.sameTargetSkippedCount = 3;
            tracker.syncSameLanguage(routeDrivenSession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()?.code).toBe('same-target-language');
            expect(routeDrivenSession.notifiedSameLanguage).toBe(false);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            notifyFullPageTranslationDiagnostic(undefined);

            // 2. session.modal !== null 与 context.hasModalScope：诊断与通知均不触发
            const modalSession = createMinimalSession();
            modalSession.initialRootDiscoveryDone = true;
            modalSession.sameTargetSkippedCount = 2;
            modalSession.modal = document.createElement('div') as unknown as FullPageSession['modal'];
            tracker.syncSameLanguage(modalSession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            modalSession.modal = null;
            tracker.syncSameLanguage(modalSession, () => true, false, 0, 0, {hasModalScope: true});
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 3. 未完成工作（offscreen / scheduled / observedCandidates / activeDiscovery / dirtyRoots / flushTimer / mutationFlushTimer）
            const unsettledCases: Array<(s: FullPageSession) => void> = [
                s => s.scheduled.set(p1, {element: p1, kind: 'content', reason: 'test'} as TranslationCandidate),
                s => s.observedCandidates.set(p1, new Map([[p1, {element: p1, kind: 'content', reason: 'test'} as TranslationCandidate]])),
                s => { s.activeDiscovery = {root: document.documentElement, steps: (function* () {})()}; },
                s => s.dirtyRoots.add(document.body),
                s => { s.flushTimer = 1; },
                s => { s.mutationFlushTimer = 2; },
            ];
            for (const mutate of unsettledCases) {
                const s = createMinimalSession();
                s.initialRootDiscoveryDone = true;
                s.sameTargetSkippedCount = 2;
                mutate(s);
                tracker.syncSameLanguage(s, () => true, false, 0, 0);
                expect(getFullPageTranslationDiagnostic()).toBeUndefined();
                expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            }
            const offscreenContextSession = createMinimalSession();
            offscreenContextSession.initialRootDiscoveryDone = true;
            offscreenContextSession.sameTargetSkippedCount = 2;
            tracker.syncSameLanguage(offscreenContextSession, () => true, false, 0, 0, {hasUnsettledWork: true});
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 4. 虚拟列表卸载后 completed 1 -> 0（hasEverTranslated === true）：不触发诊断与通知
            const virtualizedSession = createMinimalSession();
            virtualizedSession.initialRootDiscoveryDone = true;
            virtualizedSession.sameTargetSkippedCount = 2;
            tracker.syncSameLanguage(virtualizedSession, () => true, false, 1, 0);
            expect(virtualizedSession.hasEverTranslated).toBe(true);
            tracker.syncSameLanguage(virtualizedSession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 5. 页面已存在译文（statefulTargetsByAncestor 含未译/已译节点、双语译文、单语槽、译图覆盖、排除语兜底）
            const statefulSession = createMinimalSession();
            statefulSession.initialRootDiscoveryDone = true;
            statefulSession.sameTargetSkippedCount = 2;
            const untouched = document.createElement('p');
            document.body.appendChild(untouched);
            const attempt = beginTranslation(p1, 'bilingual')!;
            markTranslationComplete(p1, attempt.state, attempt.generation, false);
            statefulSession.statefulTargetsByAncestor.set(document.documentElement, new Set([untouched, p1]));
            tracker.syncSameLanguage(statefulSession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            untouched.remove();
            restoreAllTranslations();

            const excludedMarker = document.createElement('span');
            excludedMarker.className = 'fluent-read-bilingual-content';
            document.body.appendChild(excludedMarker);
            const excludedOnlySession = createMinimalSession();
            excludedOnlySession.initialRootDiscoveryDone = true;
            excludedOnlySession.excludedLanguageSkippedCount = 1;
            tracker.syncSameLanguage(excludedOnlySession, () => true, false, 0, 0);
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            excludedMarker.remove();

            for (const markerHtml of [
                '<span class="fluent-read-bilingual-content">已译</span>',
                '<span class="fluent-read-single-slot" data-fr-translation-owned="true">已译</span>',
                '<div data-fluent-read-ui="image-translation-bitmap"></div>',
                '<div id="fluent-read-image-translation-root" data-fluent-read-ui="image-translation" data-fr-has-translated-images="true"></div>',
            ]) {
                const marker = document.createElement('div');
                marker.innerHTML = markerHtml;
                document.body.appendChild(marker);
                const s = createMinimalSession();
                s.initialRootDiscoveryDone = true;
                s.sameTargetSkippedCount = 2;
                tracker.syncSameLanguage(s, () => true, false, 0, 0);
                expect(getFullPageTranslationDiagnostic()).toBeUndefined();
                expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
                marker.remove();
            }

            // 6. scheduleFullPageProgressPublish 把 outcomes.loading > 0 视为忙碌，不误触 syncSameLanguage
            const loadingSession = createMinimalSession();
            loadingSession.initialRootDiscoveryDone = true;
            loadingSession.sameTargetSkippedCount = 2;
            loadingSession.progressSessionId = 99;
            loadingSession.progressPublishScheduled = false;
            loadingSession.failedServices = new Set();
            loadingSession.outcomes = {
                snapshot: () => ({loading: 1, completed: 0, failed: 0}),
                countFailures: () => 0,
            } as unknown as FullPageSession['outcomes'];
            const syncSpy = vi.spyOn(tracker, 'syncSameLanguage');
            scheduleFullPageProgressPublish(loadingSession, () => true, tracker);
            await Promise.resolve();
            expect(syncSpy).toHaveBeenCalledWith(
                loadingSession,
                expect.any(Function),
                true,
                0,
                0,
                {hasUnsettledWork: false, hasModalScope: false},
            );
            expect(getFullPageTranslationDiagnostic()).toBeUndefined();
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 7. scheduleFullPageProgressPublish 在 outcomes.failed > 0 且无 latestFailure / 无备用服务时回退 'unknown' 与 null
            const failedSession = createMinimalSession();
            failedSession.progressSessionId = 100;
            failedSession.progressPublishScheduled = false;
            failedSession.failedServices = new Set(Object.values(services));
            failedSession.outcomes = {
                snapshot: () => ({loading: 0, completed: 0, failed: 1, retryable: 0, phases: []}),
                countFailures: () => 1,
            } as unknown as FullPageSession['outcomes'];
            scheduleFullPageProgressPublish(failedSession, () => true, tracker);
            await Promise.resolve();
        } finally {
            vi.unstubAllGlobals();
            restoreAllTranslations();
            resetSameLanguageNoticeState();
            notifyFullPageTranslationDiagnostic(undefined);
            vi.useRealTimers();
        }
    });

    it('覆盖 runtimeDiagnostics 同语种辅助导出与 fullPageSession 幂等 dispose 分支', async () => {
        vi.useFakeTimers();
        try {
            const {window, document} = installDom();
            Object.defineProperty(window, 'setTimeout', {configurable: true, value: globalThis.setTimeout});
            Object.defineProperty(window, 'clearTimeout', {configurable: true, value: globalThis.clearTimeout});
            resetSameLanguageNoticeState();

            // 1. resolveTranslationUnchangedSkipReason：同目标语、排除语、中文段落兜底、正常需翻译
            expect(resolveTranslationUnchangedSkipReason('This is a clear English sentence for translation.', 'en')).toBe('same-target');
            expect(resolveTranslationUnchangedSkipReason('これは日本語のテスト文章です。', 'zh-Hans', ['ja'])).toBe('excluded-language');
            // 短纯中文疑问句（含 emoji，跳过统计识别但命中段落兜底）与中文同语种目标：覆盖 shouldSkipChineseTargetParagraph 兜底分支
            expect(resolveTranslationUnchangedSkipReason('🤔移动？', 'zh-Hans')).toBe('same-target');
            expect(resolveTranslationUnchangedSkipReason('本文完整段落保留原文。', 'zh-Hant')).toBe('same-target');
            expect(resolveTranslationUnchangedSkipReason('This English paragraph should be translated into Chinese.', 'zh-Hans')).toBeNull();
            // 开启只翻译指定源语言时，不匹配源语言的文本优先归因为 source-language-filtered，不误报 same-target；匹配源语言且等于目标语言时仍返回 same-target
            expect(resolveTranslationUnchangedSkipReason('这是一段中文测试段落，不应误触发同语种改译英文提示。', 'zh-Hans', [], {sourceLanguage: 'ja', sourceLanguageOnly: true})).toBe('source-language-filtered');
            expect(resolveTranslationUnchangedSkipReason('这是一段中文测试段落，源语言与目标语言均为简体中文。', 'zh-Hans', [], {sourceLanguage: 'zh-Hans', sourceLanguageOnly: true})).toBe('same-target');
            expect(resolveTranslationUnchangedSkipReason('This English paragraph should be translated into Chinese.', 'zh-Hans', [], {sourceLanguage: 'en', sourceLanguageOnly: true})).toBeNull();

            // 2. persistTargetLanguagePatch：browser 缺失、sendMessage 存在与缺失三个分支
            helperMocks.requestConfigPatch.mockClear();
            vi.stubGlobal('browser', undefined);
            await persistTargetLanguagePatch('en');
            expect(helperMocks.requestConfigPatch).toHaveBeenLastCalledWith({to: 'en'}, undefined);

            const sendSpy = vi.fn(async () => undefined);
            const browserRuntime: {sendMessage?: (message: unknown) => Promise<unknown>} = {sendMessage: sendSpy};
            vi.stubGlobal('browser', {runtime: browserRuntime});
            await persistTargetLanguagePatch('zh-Hans');
            expect(helperMocks.requestConfigPatch).toHaveBeenLastCalledWith({to: 'zh-Hans'}, expect.any(Function));

            browserRuntime.sendMessage = undefined;
            await persistTargetLanguagePatch('en');
            expect(helperMocks.requestConfigPatch).toHaveBeenLastCalledWith({to: 'en'}, undefined);

            // 3. openTranslationSettingsPage：browser 缺失、sendMessage 缺失、成功、异步拒绝、同步抛错五个分支
            vi.stubGlobal('browser', undefined);
            openTranslationSettingsPage();
            vi.stubGlobal('browser', {runtime: browserRuntime});
            openTranslationSettingsPage();
            browserRuntime.sendMessage = sendSpy;
            openTranslationSettingsPage();
            expect(sendSpy).toHaveBeenCalledWith({type: 'openOptionsPage'});

            browserRuntime.sendMessage = vi.fn(() => Promise.reject(new Error('disconnected')));
            openTranslationSettingsPage();
            await Promise.resolve();

            browserRuntime.sendMessage = vi.fn(() => { throw new Error('context invalidated'); });
            expect(() => openTranslationSettingsPage()).not.toThrow();
            browserRuntime.sendMessage = sendSpy;

            // 4. notifyHoverSameLanguageSkipped：子帧跳过、3 次阈值门槛、窗口过期、路由变化、撤销重置、冷却抑制与连续模式
            const onSwitch = vi.fn();
            Object.defineProperty(window, 'top', {configurable: true, value: {}});
            notifyHoverSameLanguageSkipped({
                reason: 'same-target', targetLanguage: 'en', continuous: false, onSwitchTargetLanguage: onSwitch,
            });
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            Object.defineProperty(window, 'top', {configurable: true, value: window});

            // 前 2 次不弹通知；窗口超过 15s 后计数重置，仍需重新累计 3 次
            notifyHoverSameLanguageSkipped({
                reason: 'same-target', targetLanguage: 'en', continuous: false, onSwitchTargetLanguage: onSwitch,
            });
            notifyHoverSameLanguageSkipped({
                reason: 'same-target', targetLanguage: 'en', continuous: false, onSwitchTargetLanguage: onSwitch,
            });
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            vi.advanceTimersByTime(15_001);
            notifyHoverSameLanguageSkipped({
                reason: 'same-target', targetLanguage: 'en', continuous: false, onSwitchTargetLanguage: onSwitch,
            });
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // 路由变化重置计数，重新累计 3 次才弹出
            vi.stubGlobal('location', {origin: 'https://example.test', pathname: '/hover-same-lang-next', search: ''});
            notifyHoverSameLanguageSkipped({
                reason: 'same-target', targetLanguage: 'en', continuous: false, onSwitchTargetLanguage: onSwitch,
            });
            notifyHoverSameLanguageSkipped({
                reason: 'same-target', targetLanguage: 'en', continuous: false, onSwitchTargetLanguage: onSwitch,
            });
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            notifyHoverSameLanguageSkipped({
                reason: 'same-target', targetLanguage: 'en', continuous: false, onSwitchTargetLanguage: onSwitch,
            });
            const hoverHost = document.getElementById('fluent-read-page-notice-host');
            expect(hoverHost).not.toBeNull();

            // 撤销会同时清零计数；冷却期内即使再次连续触发 3 次也不会重弹
            dismissHoverSameLanguageNotice();
            vi.advanceTimersByTime(200);
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();
            for (let i = 0; i < 3; i += 1) {
                notifyHoverSameLanguageSkipped({
                    reason: 'same-target', targetLanguage: 'en', continuous: false, onSwitchTargetLanguage: onSwitch,
                });
            }
            expect(document.getElementById('fluent-read-page-notice-host')).toBeNull();

            // resetSameLanguageNoticeState 清空冷却与计数后，连续模式满 3 次弹出并触发自定义 onOpenSettings
            resetSameLanguageNoticeState();
            const customOpenSettings = vi.fn();
            for (let i = 0; i < 3; i += 1) {
                notifyHoverSameLanguageSkipped({
                    reason: 'excluded-language', targetLanguage: 'zh-Hans', continuous: true,
                    onSwitchTargetLanguage: onSwitch, onOpenSettings: customOpenSettings,
                });
            }
            const excludedHost = document.getElementById('fluent-read-page-notice-host');
            excludedHost?.shadowRoot?.querySelector<HTMLButtonElement>('.notice-action')?.click();
            expect(customOpenSettings).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(200);

            // 5. createFullPageSessionState 幂等 dispose
            const realSession = createFullPageSessionState({
                progressSessionId: 1,
                translationConfig: {
                    service: 'microsoft', model: 'm', thinking: false, sourceLanguage: 'auto',
                    targetLanguage: 'en', useCache: true, enableAIContext: false, enableAIMultiSegment: false,
                    displayMode: 'bilingual', style: 0,
                },
                translationMode: 'viewport',
                scope: 'content',
                automatic: false,
                root: document.documentElement,
                observer: {disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn()} as unknown as IntersectionObserver,
                mutationObserver: {disconnect: vi.fn(), observe: vi.fn(), takeRecords: vi.fn(() => [])} as unknown as MutationObserver,
                scrollController: {dispose: vi.fn(), note: vi.fn(), isScrolling: vi.fn(() => false)} as never,
                clearModalPresentation: vi.fn(),
                createAbortError: () => new Error('aborted'),
                clearTimeout: vi.fn(),
                releaseSourceStability: vi.fn(),
                finishProgress: vi.fn(),
            });
            realSession.routeDriven = true;
            realSession.hasEverTranslated = true;
            realSession.recordedSameLanguageAttempt = true;
            realSession.dispose();
            realSession.dispose();
            expect(realSession.active).toBe(false);
            expect(realSession.routeDriven).toBe(false);
            expect(realSession.hasEverTranslated).toBe(false);
            expect(realSession.recordedSameLanguageAttempt).toBe(false);
        } finally {
            vi.unstubAllGlobals();
            resetSameLanguageNoticeState();
            vi.useRealTimers();
        }
    });

    it('isOwnTranslationMutation 接受 Dark Reader 内联标记并保持真实篡改与 undefined style 基线拒绝', () => {
        const {document} = installDom('<!doctype html><html><head></head><body><div id="root"><p id="p1" style="color:red">Hello <a href="/a" style="color:blue">world</a></p></div></body></html>');
        const checks = new WeakMap<TranslationState, boolean>();
        const p1 = document.getElementById('p1')!;
        try {
            // loading 阶段：owner 上 Dark Reader style 变量变化视为无害，真实修改或 undefined 基线仍拒绝
            const loadingAttempt = beginTranslation(p1, 'bilingual')!;
            p1.setAttribute('style', 'color: red; --darkreader-inline-color: #3391ff;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(true);
            p1.setAttribute('style', 'color:green; --darkreader-inline-color: #3391ff;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            (loadingAttempt.state as {originalStyleAttribute?: string | null}).originalStyleAttribute = undefined;
            p1.setAttribute('style', 'color: red; --darkreader-inline-color: #3391ff;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            loadingAttempt.state.originalStyleAttribute = 'color:red';

            // error 阶段：owner 上 Dark Reader style 变量变化视为无害，真实修改或 undefined 基线仍拒绝
            expect(markTranslationError(p1, loadingAttempt.state, loadingAttempt.generation, false)).toBe(true);
            loadingAttempt.state.renderedStyleAttribute = 'color:red';
            p1.setAttribute('style', 'color: red; --darkreader-inline-color: #e8e6e3 !important;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(true);
            p1.setAttribute('style', 'display:none; --darkreader-inline-color: #e8e6e3;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            loadingAttempt.state.renderedStyleAttribute = undefined;
            p1.setAttribute('style', 'color: red; --darkreader-inline-color: #e8e6e3;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            restoreAllTranslations();

            // translated 阶段：wrapper、后代与 owner 叠加 Dark Reader 标记均被识别为无害变更
            p1.setAttribute('style', 'color:red');
            const translatedAttempt = beginTranslation(p1, 'bilingual')!;
            const wrapper = document.createElement('span');
            wrapper.className = 'fluent-read-bilingual-content';
            wrapper.setAttribute('data-fr-translation-owned', 'true');
            wrapper.innerHTML = '你好 <a href="/a" style="color:blue">世界</a>';
            p1.appendChild(wrapper);
            setBilingualContent(p1, wrapper);
            expect(markTranslationComplete(p1, translatedAttempt.state, translatedAttempt.generation, false)).toBe(true);
            translatedAttempt.state.renderedStyleAttribute = 'color:red';

            const link = wrapper.querySelector('a')!;
            wrapper.setAttribute('data-darkreader-inline-color', '');
            wrapper.setAttribute('style', '--darkreader-inline-color: #e8e6e3;');
            link.setAttribute('data-darkreader-inline-color', '');
            link.setAttribute('style', 'color: blue; --darkreader-inline-color: #3391ff;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: wrapper, attributeName: 'style', oldValue: null, addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(true);
            expect(isOwnTranslationMutation({
                type: 'attributes', target: link, attributeName: 'style', oldValue: 'color:blue', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(true);

            // childList artifact 更新在 wrapper 带 Dark Reader 标记时同样返回 true
            const settled = document.createElement('span');
            settled.className = 'fluent-read-loading';
            settled.setAttribute('data-fr-translation-owned', 'true');
            expect(isOwnTranslationMutation({
                type: 'childList', target: p1, oldValue: null, addedNodes: [], removedNodes: [settled],
            } as unknown as MutationRecord, checks)).toBe(true);

            // owner style 注入 Dark Reader 变量返回 true；undefined 或真实样式篡改返回 false
            p1.setAttribute('style', 'color: red; --darkreader-inline-color: #e8e6e3;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(true);
            p1.setAttribute('style', 'display:none');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            translatedAttempt.state.renderedStyleAttribute = undefined;
            p1.setAttribute('style', 'color: red; --darkreader-inline-color: #e8e6e3;');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: p1, attributeName: 'style', oldValue: 'color:red', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);

            // 真实篡改（href/text/非空 data-darkreader-inline-*）仍必须返回 false
            link.setAttribute('href', '/evil');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: link, attributeName: 'href', oldValue: '/a', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            expect(isOwnTranslationMutation({
                type: 'childList', target: p1, oldValue: null, addedNodes: [], removedNodes: [settled],
            } as unknown as MutationRecord, checks)).toBe(false);
            link.setAttribute('href', '/a');
            link.setAttribute('data-darkreader-inline-color', 'tamper');
            expect(isOwnTranslationMutation({
                type: 'attributes', target: link, attributeName: 'data-darkreader-inline-color', oldValue: '', addedNodes: [], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            link.setAttribute('data-darkreader-inline-color', '');

            // <style class="darkreader darkreader--inline"> 插入/更新/移除在 head/body 不属于译文 owner 变更
            const drStyle = document.createElement('style');
            drStyle.className = 'darkreader darkreader--inline';
            drStyle.textContent = '[data-darkreader-inline-color] { color: var(--darkreader-inline-color) !important; }';
            document.head.appendChild(drStyle);
            expect(isOwnTranslationMutation({
                type: 'childList', target: document.head, oldValue: null, addedNodes: [drStyle], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            expect(getTranslationState(p1)).toBe(translatedAttempt.state);
            drStyle.remove();
            document.body.appendChild(drStyle);
            expect(isOwnTranslationMutation({
                type: 'childList', target: document.body, oldValue: null, addedNodes: [drStyle], removedNodes: [],
            } as unknown as MutationRecord, checks)).toBe(false);
            expect(wrapper.isConnected).toBe(true);
        } finally {
            restoreAllTranslations();
            vi.unstubAllGlobals();
            resetSameLanguageNoticeState();
        }
    });
});
