/**
 * @file src/features/full-page-translation/content/runtime.ts
 * 文件职责：实现全文翻译的页面级会话引擎，负责候选发现、可见性调度、批量请求、动态 DOM 重扫、失败重试、缓存复用和恢复原文。
 * 主要内容：编排 runtime/ 子模块（candidateRenderer 结果提交与失败提示、observationRoots 观察根与断连候选剪枝、mutationProcessor 动态 DOM 重扫与属性防抖复验），并对外提供 translateTarget、autoTranslateEnglishPage、restoreOriginalContent、handleTranslation、resetFullPageTranslationRouteState 等全部会话入口与状态查询。
 * 模块边界：这是 content 侧编排层，不实现 provider 协议、纯候选算法或底层状态存储；对外保留与拆解前完全一致的导出集合与函数签名。
 */
import {resetPageDiscourseContext} from '@/src/services/translation/context/pageDiscourse';
import {prepareManpageContent, restoreManpageContent} from './manpagePreparation';
import {getFullPageTranslationStateRevision, getFullPageTranslationDiagnostic, notifyFullPageTranslationDiagnostic, notifyFullPageTranslationState} from './stateNotification';
import {diagnoseFailure} from '@/src/services/diagnostics';
import type {FrameTranslationState} from './frameSession';
import {checkConfig} from "@/src/features/full-page-translation/content/configCheck";
import {showTranslationRetryWait} from '@/src/features/full-page-translation/ui/translationIndicators';
import {FULL_PAGE_LOADING_DELAY_MS, HOVER_LOADING_DELAY_MS, scheduleTranslationLoadingIndicator} from './loadingIndicator';
import {syncModalTranslationHint} from '../ui/modalProgressHint';
import {
    collectLiveTranslationTextSlots,
    getComposedParent,
    getCurrentTranslationCore,
    getOpenShadowRoots,
    getTranslationCandidateKey,
    resolveTranslationCandidateAtPoint,
    selectPreferredTranslationCandidate,
    type TranslationCandidate,
    type TranslationScope,
} from "@/src/core/translation/public";
import {getElementTagName, getTranslatableControlValueAttribute} from "@/src/core/translation/dom";
import {config} from "@/src/services/config/store";
import type {FullPageTranslationMode} from "@/src/core/config/model";
import {consumeEagerTranslationBudget} from "@/src/features/full-page-translation/content/eagerTranslation";
import {cancelTranslationQueueSession, createTranslationQueueSession} from "@/src/services/translation/queue";
import {
    finishFullPageTranslationProgress,
    getFullPageTranslationProgress,
    startFullPageTranslationProgress,
} from '@/src/features/full-page-translation/progress';
import {bindFullPageOutcomeRecovery} from './outcomeSession';
import {materializeCandidate, materializeVisualTranslationCandidate} from "@/src/features/full-page-translation/content/renderer";
import {ensureTranslationTruncationLayout} from "@/src/features/full-page-translation/content/layout";
import {
    blocksBilingualRemountCandidate,
    createBilingualRemountCapitulationRegistry,
    forgetBilingualRemountCandidate,
    stabilizeBilingualArtifact,
} from '@/src/features/full-page-translation/content/bilingualRemount';
import {
    refreshTranslationDisplayMode as refreshBilingualTranslationSkeleton,
    resolveCandidateDisplayMode,
    syncPageTranslationDisplayMode,
} from './displayMode';
import {isAnchorNearViewport, TranslationSourceStabilityGate} from './sourceStabilityGate';
import {
    beginBilingualArtifactHostWriteGesture,
    beginTranslation,
    getOwnedTranslationCandidateAtPoint,
    getTranslationState,
    isTranslationApplicationShellPolicyCurrent,
    resetAllBilingualArtifactHostWriteBudgets,
    resetBilingualArtifactHostWriteBudget,
    resolveTranslationStateNode,
    restoreTranslation,
    setBilingualArtifactCapitulationHandler,
    setBilingualLifecycleExternalManager,
    setBilingualOwnerRemountHandler,
    setBilingualSkeletonRefreshHandler,
    setCompactSingle,
    syncTranslationLayoutObservers,
} from "@/src/features/full-page-translation/content/state";
import {
    captureFullPageTranslationConfig,
    getFullPageTranslationCandidateConcurrency,
    getTranslationInvocationIdentity,
    waitForCaller,
    type FullPageTranslationConfigSnapshot,
    type PageTranslationConfigOverrides,
} from '@/src/features/full-page-translation/content/translationRequest';
import {
    startFullPageTitleTranslation,
    stopFullPageTitleTranslation,
} from '@/src/features/full-page-translation/content/titleTranslation';
import {
    createFullPageScrollController,
    withFullPageViewportAnchor,
} from '@/src/features/full-page-translation/content/viewportStability';
import {
    bumpFullPageQueueLayoutEpoch,
    createFullPageDispatchPlan,
    getFullPageQueueLayoutEpoch,
    queueFullPageCandidate,
    removeFullPagePending,
    type FullPageDispatchPlan,
} from '@/src/features/full-page-translation/content/fullPageQueue';
import {FULL_PAGE_PREFETCH_MARGIN_PX} from '@/src/features/full-page-translation/content/fullPagePriority';
import {
    createLifecycleRetry,
    createTranslationMutationStabilityChecks,
    extractCandidateSourceText as candidateSourceText,
    getCandidateTranslationTextProtectionOptions,
    getTranslationStateProtectionBoundary,
    getTranslationTextProtectionOptions,
    inheritTranslationApplicationShellPolicy,
    isTranslationCandidateCurrent as candidateIsCurrent,
    normalizeComparableText,
    readAcceptedUnchangedCompletion,
    sameLifecycleRetry,
    withCoreReadCache,
} from '@/src/features/full-page-translation/content/translationStability';
import {createTranslationRequest} from '@/src/features/full-page-translation/content/liveTextTranslation';
import {clearOrphanedTranslationArtifacts, restorePageTranslationContent, normalizeOrphanedTranslationOwner} from '@/src/features/full-page-translation/content/orphanArtifacts';
import {createSameOriginIframeCoordinator} from './sameOriginIframes';
import {attachTranslationDocumentStyles} from './styleRoots';
import {isExtensionDisabledOnSite, isSameOriginIframeDisabledOnSite} from '@/src/core/site-rules/domain';
import {
    bindFullPageRequestSessionAttempt,
    createAbortError,
    getHoverTranslationRequestSession,
    invalidateContextSensitiveRequestCache,
    invalidateFullPageRequestSessionCache,
    invalidateHoverTranslationRequestSession,
    resetHoverTranslationRequestSession,
} from '@/src/features/full-page-translation/content/requestSession';
import {resetFullPageRouteSession} from './routeLifecycle';
import type {HoverTranslationInvocation} from './hoverScheduler';
import {
    enqueueDeferredVisibilityBinding,
    flushDeferredVisibilityBindingForKey,
    releaseSessionDiscoveryReadCache,
    resolveFullPageVisibilityAnchor,
} from './visibilityAnchor';
import {getFeatureModelOverrideById} from '@/src/core/config/featureServices';
import {createHoverRemountDispatch} from './hoverRemountDispatch';
import {asHTMLElement, createScopeRevalidationRegistry, isElementNode} from './mutationObservation';
import {isWithinTranslationModal} from './modalPriority';
import {refreshModalSession} from './modalSession';
import {createNonlocalAttributeRevalidation} from './attributeMutationBatch';
import {createFullPageSessionState, type FullPageSession} from './fullPageSession';
import {runFullPageFallbackRetry} from './failureRecovery';
import {allowsPageSourceLanguage} from './translationConfigSnapshot';
import {
    createFullPageDiagnosticTracker,
    dismissHoverSameLanguageNotice,
    notifyHoverSameLanguageSkipped,
    persistTargetLanguagePatch,
    recordFullPageParagraphOutcome,
    resetSameLanguageNoticeState,
    resolveTranslationUnchangedSkipReason,
    scheduleFullPageProgressPublish as publishFullPageProgress,
    type TranslationUnchangedSkipReason,
} from './runtimeDiagnostics';
import {
    addCandidateOwnerKey,
    candidateLifecycleSource,
    forgetScheduledCandidate,
    isUserCancelledCandidate,
    rememberUserCancelledCandidate,
    removeCandidateObservation,
    removeCandidateOwnerKey,
    removeScheduledForStateTarget as removeScheduledForTarget,
    resolveFullPageRetryCandidate,
} from './runtimeMutationOwnership';
import {attachFullPageSessionEvents} from './runtimeSessionEvents';
import {renderTranslation, type CandidateRendererDeps, type TranslationTargetOutcome} from './runtime/candidateRenderer';
import {createDisconnectedCandidatePruner, observeFullPageRoot, refreshFullPageObservationRoots} from './runtime/observationRoots';
import {createMutationProcessor} from './runtime/mutationProcessor';
import {
    registerSessionStatefulTarget as registerOwnerTarget,
    transferEquivalentBilingualOwnersForSession,
    unregisterSessionStatefulTarget as unregisterOwnerTarget,
} from './runtime/ownerRegistry';

export type {TranslationTargetOutcome, TranslationUnchangedSkipReason};
export type PageTranslationInvocation = PageTranslationConfigOverrides & {fullPageMode?: FullPageTranslationMode; scope?: TranslationScope; automatic?: boolean};

const FULL_PAGE_LIFECYCLE_RETRY_LIMIT = 2;

const translationSourceStability = new TranslationSourceStabilityGate<FullPageSession>({
    isCurrent: session => session.active && fullPageSession === session,
    resolve: resolveFullPageRetryCandidate,
    discover: scheduleDiscoveredCandidate,
    source: candidateLifecycleSource,
    queue: queueFullPageCandidate,
    drain: scheduleFullPageDrain,
});

function captureHoverTranslationConfig(overrides: PageTranslationConfigOverrides): FullPageTranslationConfigSnapshot {
    const service = overrides.service?.trim() || config.hoverTranslationService || config.service;
    const model = overrides.model?.trim()
        || (!overrides.service?.trim() ? getFeatureModelOverrideById(config, 'hover', service) : '');
    return captureFullPageTranslationConfig({...overrides, service, ...(model ? {model} : {})});
}

const hoverRemountDispatch = createHoverRemountDispatch({
    isAvailable: () => document.visibilityState !== 'hidden' && config.on !== false,
    isFullPageActive: () => fullPageSession?.active === true,
    captureCommitGuard: () => {
        const session = getHoverTranslationRequestSession();
        const generation = session.renderCommitGeneration;
        return () => getHoverTranslationRequestSession() === session && session.renderCommitGeneration === generation;
    },
    currentScope: () => config.translationScope,
    resolve: (x, y, scope) => getOwnedTranslationCandidateAtPoint(document, x, y) ?? resolveTranslationCandidateAtPoint(x, y, scope),
    captureConfig: captureHoverTranslationConfig,
    identity: getTranslationInvocationIdentity,
    checkConfig,
    noteGesture: beginBilingualArtifactHostWriteGesture,
    translate: (candidate, snapshot, continuous) => translateTarget(candidate, snapshot.displayMode, continuous, undefined, snapshot),
    onCommitted: dismissHoverSameLanguageNotice,
    onSameLanguageSkipped: (candidate, snapshot, reason, continuous) => notifyHoverSameLanguageSkipped({
        reason,
        targetLanguage: snapshot.targetLanguage,
        continuous,
        onSwitchTargetLanguage: async nextTo => {
            await persistTargetLanguagePatch(nextTo);
            if (!candidate.element.isConnected || config.on === false) return;
            const next = captureHoverTranslationConfig({});
            void translateTarget(candidate, next.displayMode, false, undefined, next).catch(error => console.warn('[FluentRead] hover translation failed:', error));
        },
    }),
    hasState: candidate => {
        const node = resolveTranslationStateNode(candidate);
        return Boolean(node && getTranslationState(node));
    },
    warn: error => console.warn('[FluentRead] hover translation failed:', error),
});

let fullPageSession: FullPageSession | null = null;
const isCurrentFullPageSession = (session: FullPageSession): boolean => fullPageSession === session;
let hoverBilingualRemountCapitulations = createBilingualRemountCapitulationRegistry();

const pendingScopeChecks = createScopeRevalidationRegistry<FullPageSession, HTMLElement>(session => ({
    active: () => session.active && fullPageSession === session,
    now: () => performance.now(),
    schedule: (run, delay) => window.setTimeout(run, delay),
    clear: timer => window.clearTimeout(timer),
    withBatch: run => withCoreReadCache(getCurrentTranslationCore(session.scope), invalidateReadCache => {
        const checks = createTranslationMutationStabilityChecks();
        const reads = {...checks, invalidate: () => {invalidateReadCache(); checks.invalidate();}};
        run(createNonlocalAttributeRevalidation({
            readState: getTranslationState,
            sourceIsCurrent: reads.sourceIsCurrent,
            restoreOutsideScope: target => mutationProcessor.restoreStatefulTargetOutsideScope(session, target, reads),
            refreshSkeleton: (target, state) => withFullPageViewportAnchor(() =>
                (reads.invalidate(), refreshBilingualTranslationSkeleton(target, state)), [target]),
            restart: target => {reads.invalidate(); mutationProcessor.restartStatefulTarget(session, target);},
        }));
    }),
}));

const diagnosticTracker = createFullPageDiagnosticTracker({
    onSwitchTargetLanguage: async (session, nextTo) => {
        await persistTargetLanguagePatch(nextTo);
        if (fullPageSession !== session || !session.active || config.on === false) return;
        const {translationMode, scope} = session;
        diagnosticTracker.resetManualAttemptStreak();
        restoreOriginalContent();
        autoTranslateEnglishPage({fullPageMode: translationMode, scope});
    },
});

const candidateRendererDeps: CandidateRendererDeps = {
    getFullPageSession: () => fullPageSession,
    recordFailure: (session, node, entry) => diagnosticTracker.recordFailure(session, node, entry),
    scheduleProgressPublish: session => scheduleFullPageProgressPublish(session),
    scheduleDrain: session => scheduleFullPageDrain(session),
    translateTarget: (candidate, displayMode, slide, owner, override, force) =>
        translateTarget(candidate, displayMode, slide, owner, override, force),
};

const removeScheduledForStateTarget = (session: FullPageSession, target: HTMLElement): void =>
    removeScheduledForTarget(session, target, scheduleFullPageProgressPublish);

const disconnectedCandidatePruner = createDisconnectedCandidatePruner({
    processMutations: (session, mutations) => mutationProcessor.processFullPageMutations(session, mutations),
    forgetCandidate: (session, candidate) => forgetCandidate(session, candidate),
    refreshVisibilityBinding: (session, key, candidate) => refreshCandidateVisibilityBinding(session, key, candidate),
});

const mutationProcessor = createMutationProcessor({
    getFullPageSession: () => fullPageSession,
    registerStatefulTarget: (session, candidateOwner, target) => registerSessionStatefulTarget(session, candidateOwner, target),
    unregisterStatefulTarget: (session, target, preserveOutcome) => unregisterSessionStatefulTarget(session, target, preserveOutcome),
    removeScheduledForStateTarget,
    scheduleDiscoveredCandidate: (session, candidate) => scheduleDiscoveredCandidate(session, candidate),
    refreshCandidateVisibilityBinding: (session, key, candidate, boxCache) => refreshCandidateVisibilityBinding(session, key, candidate, boxCache),
    refreshModal: session => refreshFullPageModal(session),
    scheduleDrain: session => scheduleFullPageDrain(session),
    scheduleProgressPublish: session => scheduleFullPageProgressPublish(session),
    observeRoot: (session, root) => observeFullPageRoot(session, root),
    schedulePrune: session => disconnectedCandidatePruner.schedule(session),
    transferEquivalentOwners: (session, mutations) => transferEquivalentBilingualOwners(session, mutations),
    enqueueScopeChecks: (session, targets) => pendingScopeChecks.enqueue(session, targets),
    notifyNoContentIfEmpty: session => diagnosticTracker.notifyNoContentIfEmpty(session),
});

setBilingualLifecycleExternalManager(() => fullPageSession?.active === true);
setBilingualOwnerRemountHandler((mutations) => transferEquivalentBilingualOwners(undefined, mutations));
setBilingualSkeletonRefreshHandler((owner, state) => refreshBilingualTranslationSkeleton(owner, state));
setBilingualArtifactCapitulationHandler((owner, state) => {
    const session = fullPageSession?.active ? fullPageSession : undefined;
    const sessionIdentity = session ? getTranslationInvocationIdentity(session.translationConfig) : undefined;
    const registry = session && state.translationInvocationIdentity === sessionIdentity
        ? session.bilingualRemountCapitulations : hoverBilingualRemountCapitulations;
    const identityOwner = state.syntheticSegment ? state.syntheticHost : owner;
    const boundary = identityOwner?.parentNode;
    if (boundary) registry.remember(boundary, owner, state);
});

function scheduleFullPageProgressPublish(session: FullPageSession): void {
    publishFullPageProgress(session, isCurrentFullPageSession, diagnosticTracker);
}

function transferEquivalentBilingualOwners(session: FullPageSession | undefined, mutations: readonly MutationRecord[]) {
    return transferEquivalentBilingualOwnersForSession(
        session,
        mutations,
        hoverBilingualRemountCapitulations,
        scheduleFullPageProgressPublish,
        removeScheduledForStateTarget,
    );
}

function unregisterSessionStatefulTarget(session: FullPageSession | undefined, target: HTMLElement, preserveOutcome = false): void {
    unregisterOwnerTarget(session, target, scheduleFullPageProgressPublish, preserveOutcome);
}

function registerSessionStatefulTarget(session: FullPageSession | undefined, candidateOwner: HTMLElement, target: HTMLElement): void {
    registerOwnerTarget(session, candidateOwner, target, scheduleFullPageProgressPublish);
}

function refreshCandidateVisibilityBinding(
    session: FullPageSession,
    key: Node,
    candidate: TranslationCandidate,
    boxCache?: WeakMap<HTMLElement, boolean>,
): void {
    if (enqueueDeferredVisibilityBinding(key, candidate)) return;
    if (session.translationMode === "all" || (session.modal && isWithinTranslationModal(session.modal, candidate.element)) || consumeEagerTranslationBudget(session, key, candidate)) {
        removeCandidateObservation(session, key);
        queueFullPageCandidate(session, key, candidate, candidateLifecycleSource(candidate));
        scheduleFullPageDrain(session);
        return;
    }

    const target = asHTMLElement(candidate.element);
    const nextAnchor = target?.isConnected ? resolveFullPageVisibilityAnchor(target, boxCache) : null;
    const currentAnchor = session.candidateAnchors.get(key) ?? null;

    if (currentAnchor === nextAnchor && (nextAnchor !== null || session.pending.has(key))) return;
    removeCandidateObservation(session, key);

    if (!nextAnchor) {
        if (!session.pending.has(key)) {
            queueFullPageCandidate(session, key, candidate, candidateLifecycleSource(candidate));
        }
        scheduleFullPageProgressPublish(session);
        scheduleFullPageDrain(session);
        return;
    }

    let observed = session.observedCandidates.get(nextAnchor);
    const alreadyObserved = Boolean(observed);
    if (!observed) {
        observed = new Map();
        session.observedCandidates.set(nextAnchor, observed);
    }
    observed.set(key, candidate);
    session.candidateAnchors.set(key, nextAnchor);
    getCandidateIntersectionObserver(session, nextAnchor).observe(nextAnchor);
    if (session.visibleCandidateAnchors.has(nextAnchor) &&
        (alreadyObserved || isAnchorNearViewport(nextAnchor))) {
        queueFullPageCandidate(session, key, candidate, candidateLifecycleSource(candidate));
        scheduleFullPageDrain(session);
    } else if (!alreadyObserved) {
        session.visibleCandidateAnchors.delete(nextAnchor);
    }
    scheduleFullPageProgressPublish(session);
}

function forgetCandidate(session: FullPageSession | undefined, candidate: TranslationCandidate): void {
    forgetScheduledCandidate(session, candidate, scheduleFullPageProgressPublish);
}

export async function translateTarget(
    candidate: TranslationCandidate,
    displayMode: "bilingual" | "single",
    slide: boolean,
    owner?: FullPageSession,
    translationConfigOverride?: FullPageTranslationConfigSnapshot,
    forceFailedRequest = false,
): Promise<TranslationTargetOutcome> {
    if (!candidate.element.isConnected) return {status: "not-current"};
    const statefulSession = owner?.active ? owner : fullPageSession?.active ? fullPageSession : undefined;
    statefulSession?.unchangedCandidates.delete(getTranslationCandidateKey(candidate));
    const remountCapitulations = statefulSession?.bilingualRemountCapitulations ?? hoverBilingualRemountCapitulations;
    const translationConfig = translationConfigOverride ?? (owner?.active ? owner.translationConfig : captureFullPageTranslationConfig());
    const stateInvocationIdentity = getTranslationInvocationIdentity(owner?.active ? owner.translationConfig : translationConfig);
    const requestOwner = owner?.active ? owner : (statefulSession?.active && getTranslationInvocationIdentity(statefulSession.translationConfig) === getTranslationInvocationIdentity(translationConfig) ? statefulSession : undefined);
    const requestSession = requestOwner ?? getHoverTranslationRequestSession();
    const requestCommitGeneration = requestSession.renderCommitGeneration ?? 0;
    const existingNode = resolveTranslationStateNode(candidate);
    const current = existingNode ? getTranslationState(existingNode) : undefined;
    if (!isTranslationApplicationShellPolicyCurrent(candidate.element, candidate) ||
        (current && existingNode && !isTranslationApplicationShellPolicyCurrent(existingNode, current))) {
        if (existingNode && current) {
            unregisterSessionStatefulTarget(statefulSession, existingNode);
            withFullPageViewportAnchor(() => restoreTranslation(existingNode), [existingNode]);
        }
        return {status: 'not-current'};
    }
    if (current?.applicationShellPolicyId && !candidate.applicationShellPolicyId) {
        candidate = {...candidate, applicationShellPolicyId: current.applicationShellPolicyId};
    }
    if (existingNode && (current?.phase === "loading" || current?.phase === "translated")) {
        const nextIdentity = stateInvocationIdentity;
        const shouldSwitchProfile = Boolean(nextIdentity && current.translationInvocationIdentity !== nextIdentity);
        if (current.phase === "loading" && !shouldSwitchProfile) return {status: "owned"};
        const retryAnchor = candidate.nodes?.[0] ?? existingNode;

        if (current.phase === "translated" && slide && !shouldSwitchProfile) {
            const disposition = stabilizeBilingualArtifact(
                existingNode, current, remountCapitulations, ensureTranslationTruncationLayout);
            if (disposition === 'current') return {status: "committed"};
            if (refreshBilingualTranslationSkeleton(existingNode, current)) return {status: 'committed'};

            unregisterSessionStatefulTarget(statefulSession, existingNode);
            withFullPageViewportAnchor(() => restoreTranslation(existingNode), [existingNode]);
            if (disposition === 'capitulated') return {status: 'owned'};
            if (!retryAnchor.isConnected) {
                return {status: "not-current", retryRoot: candidate.element.isConnected ? candidate.element : undefined};
            }
            const refreshedCandidate = inheritTranslationApplicationShellPolicy(candidate, getCurrentTranslationCore(candidate.scope).resolve(retryAnchor));
            return refreshedCandidate
                ? translateTarget(refreshedCandidate, displayMode, slide, owner, translationConfigOverride, forceFailedRequest)
                : {status: "not-current", retryRoot: candidate.element.isConnected ? candidate.element : undefined};
        }

        if (statefulSession?.active && fullPageSession === statefulSession) {
            rememberUserCancelledCandidate(statefulSession, candidate, existingNode, current);
        }
        unregisterSessionStatefulTarget(statefulSession, existingNode);
        resetPageDiscourseContext();
        withFullPageViewportAnchor(() => restoreTranslation(existingNode), [existingNode]);
        if (shouldSwitchProfile && retryAnchor.isConnected) {
            const refreshedCandidate = inheritTranslationApplicationShellPolicy(candidate, getCurrentTranslationCore(candidate.scope).resolve(retryAnchor));
            if (refreshedCandidate) return translateTarget(
                refreshedCandidate, displayMode, slide, owner, translationConfigOverride, forceFailedRequest);
        }
        return {status: current.phase === "loading" ? "owned" : "committed"};
    }
    if (current?.phase === "error" && existingNode) {
        if (slide && current.translationInvocationIdentity === stateInvocationIdentity) return {status: 'owned'};
        if (current.syntheticSegment) {
            const sourceNodes = Array.from(existingNode.childNodes).filter((node) =>
                !isElementNode(node) || !node.matches('[data-fr-translation-owned="true"]'),
            );
            const sourceAnchor = sourceNodes.find((node) =>
                normalizeComparableText(node.textContent ?? node.nodeValue ?? "").length > 0,
            ) ?? sourceNodes[0];
            const retryRoot = existingNode.parentElement ?? undefined;
            unregisterSessionStatefulTarget(statefulSession, existingNode);
            withFullPageViewportAnchor(() => restoreTranslation(existingNode), [existingNode]);
            if (!sourceAnchor?.isConnected) return {status: "not-current", retryRoot};
            const refreshedCandidate = inheritTranslationApplicationShellPolicy(candidate, getCurrentTranslationCore(candidate.scope).resolve(sourceAnchor));
            if (!refreshedCandidate) return {status: "not-current", retryRoot};
            return translateTarget(refreshedCandidate, displayMode, slide, owner, translationConfigOverride, forceFailedRequest);
        }
        unregisterSessionStatefulTarget(statefulSession, existingNode);
        withFullPageViewportAnchor(() => restoreTranslation(existingNode), [existingNode]);
    }

    if (!candidateIsCurrent(candidate)) {
        return {
            status: "not-current",
            retryRoot: candidate.element.isConnected ? candidate.element : undefined,
        };
    }

    const core = getCurrentTranslationCore(candidate.scope);
    const candidateProtectionOptions = getCandidateTranslationTextProtectionOptions(candidate);
    const precheck = withCoreReadCache(core, () => {
        const extracted = candidateSourceText(candidate, core, candidateProtectionOptions);
        if (!normalizeComparableText(extracted)) return {kind: 'empty' as const};
        if (owner?.active && translationSourceStability.blocks(candidate, extracted, owner)) {
            return {kind: 'unchanged' as const, source: extracted, skipReason: 'stability' as const};
        }
        if (slide && displayMode === 'bilingual' && blocksBilingualRemountCandidate(remountCapitulations, candidate.element, extracted,
            candidate.allowTopLevelApplicationShell === true,
            stateInvocationIdentity, candidate.nodes, candidate.scope)) return {kind: 'owned' as const};
        if (!slide) {
            resetBilingualArtifactHostWriteBudget(candidate.element);
            forgetBilingualRemountCandidate(remountCapitulations, candidate.element, extracted,
                candidate.allowTopLevelApplicationShell === true, stateInvocationIdentity,
                candidate.nodes, candidate.scope);
        }
        const tag = getElementTagName(candidate.element);
        const firstChild = candidate.element.firstChild;
        const detectionSource = !candidate.nodes?.length && !candidate.visualRange
            && candidate.element.childNodes.length === 1
            && firstChild?.nodeType === 3
            && tag !== 'code'
            && !candidate.element.closest?.('code')
            && !getTranslatableControlValueAttribute(candidate.element)
            && !/[\r\n]/u.test(firstChild.nodeValue ?? '')
            ? extracted
            : candidateSourceText(candidate, core, {...candidateProtectionOptions, includeInlineCodeForLanguage: true});
        const skipReason = !allowsPageSourceLanguage(translationConfig, extracted)
            ? 'source-language-filtered' as const
            : resolveTranslationUnchangedSkipReason(detectionSource, translationConfig.targetLanguage, translationConfig.excludedLanguages);
        if (skipReason) return {kind: 'unchanged' as const, source: extracted, skipReason};
        return {kind: 'proceed' as const, source: extracted};
    });
    if (precheck.kind === 'empty') {
        return {status: "empty", retryRoot: candidate.element.isConnected ? candidate.element : undefined};
    }
    if (precheck.kind === 'unchanged') return {status: 'unchanged', source: precheck.source, skipReason: precheck.skipReason};
    if (precheck.kind === 'owned') return {status: 'owned'};
    const sourceText = precheck.source;

    if (candidate.visualRange) {
        const visualCandidate = withFullPageViewportAnchor(
            () => materializeVisualTranslationCandidate(candidate),
            [candidate.element],
        );
        if (!visualCandidate) {
            return {status: "not-current", retryRoot: candidate.element.isConnected ? candidate.element : undefined};
        }
        candidate = visualCandidate;
    }
    const effectiveDisplayMode = withCoreReadCache(core, () => resolveCandidateDisplayMode(candidate, displayMode, candidateProtectionOptions, core.shouldStayOriginal));
    const materialized = candidate.nodes?.length && !candidate.manualChunk
        ? withFullPageViewportAnchor(() => materializeCandidate(candidate, effectiveDisplayMode === 'bilingual'), [candidate.element])
        : materializeCandidate(candidate, effectiveDisplayMode === 'bilingual');
    if (!materialized) {
        return {status: "not-current", retryRoot: candidate.element.isConnected ? candidate.element : undefined};
    }
    const {node, synthetic} = materialized;
    normalizeOrphanedTranslationOwner(node);

    const kind = candidate.kind;
    const preparedRequest = withCoreReadCache(core, () => {
        const requestProtectionOptions = getTranslationTextProtectionOptions(candidate.allowTopLevelApplicationShell, node, candidate.scope);
        const sourceSlots = collectLiveTranslationTextSlots(
            node,
            core.shouldStayOriginal,
            synthetic ? node : undefined,
            requestProtectionOptions,
        );
        const sourceTextNodes = sourceSlots.map((slot) => slot.node);
        const attempt = beginTranslation(
            node,
            effectiveDisplayMode,
            kind,
            synthetic,
            sourceText,
            sourceTextNodes,
            candidate.allowTopLevelApplicationShell === true,
            stateInvocationIdentity,
            candidate.scope,
            candidate.applicationShellPolicyId,
        );
        if (!attempt) return null;
        if (effectiveDisplayMode !== displayMode) setCompactSingle(node);
        const queueSession = createTranslationQueueSession();
        const signal = attempt.state.controller.signal;
        const releaseRequestSession = bindFullPageRequestSessionAttempt(requestSession, attempt.state.controller);
        const cancelQueuedRequest = () => cancelTranslationQueueSession(queueSession, createAbortError());
        signal.addEventListener('abort', cancelQueuedRequest, {once: true});
        const request = waitForCaller(createTranslationRequest(
            node,
            kind,
            effectiveDisplayMode,
            translationConfig,
            signal,
            queueSession,
            requestSession,
            requestProtectionOptions,
            forceFailedRequest,
            candidate.scope,
            () => getTranslationState(node) === attempt.state ? attempt.state.spinner : undefined,
            getTranslationStateProtectionBoundary(node, attempt.state),
            sourceSlots,
        ), signal)
            .finally(() => { signal.removeEventListener('abort', cancelQueuedRequest); });
        return {attempt, releaseRequestSession, request};
    });
    if (!preparedRequest) {
        if (synthetic) {
            withFullPageViewportAnchor(() => node.replaceWith(...Array.from(node.childNodes)), [node]);
        }
        return {status: "owned"};
    }
    const {attempt, releaseRequestSession, request} = preparedRequest;
    if (synthetic) node.setAttribute('data-fr-translation-segment', 'true');
    const cancelLoading = scheduleTranslationLoadingIndicator(
        node,
        attempt.state,
        owner ? FULL_PAGE_LOADING_DELAY_MS : HOVER_LOADING_DELAY_MS,
    );
    registerSessionStatefulTarget(statefulSession, candidate.element, node);
    const outcome = await renderTranslation(
        candidateRendererDeps,
        node,
        candidate,
        attempt,
        request.finally(cancelLoading),
        translationConfig,
        requestSession,
        requestCommitGeneration,
        requestOwner,
    ).finally(() => {
        releaseRequestSession();
        if (statefulSession) scheduleFullPageProgressPublish(statefulSession);
    });
    if ((outcome.status === "stale" || outcome.status === "not-current" || outcome.status === "empty" ||
        outcome.status === "unchanged") && (!getTranslationState(node) || getTranslationState(node) === attempt.state)) {
        unregisterSessionStatefulTarget(statefulSession, node);
    }
    return outcome;
}

function finalizeFullPageCandidate(
    session: FullPageSession,
    candidate: TranslationCandidate,
    outcome: TranslationTargetOutcome,
    expectedCommitGeneration: number,
): void {
    const originalKey = getTranslationCandidateKey(candidate);
    if (!session.active || fullPageSession !== session
        || session.renderCommitGeneration !== expectedCommitGeneration
        || session.scheduled.get(originalKey) !== candidate) return;

    if (outcome.status !== "stale" && outcome.status !== "not-current" && outcome.status !== "empty") {
        session.lifecycleRetries.delete(originalKey);
        recordFullPageParagraphOutcome(candidate.element, outcome);
        if (outcome.status === "unchanged") {
            if (outcome.skipReason === 'same-target') session.sameTargetSkippedCount += 1;
            else if (outcome.skipReason === 'excluded-language') session.excludedLanguageSkippedCount += 1;
            if (outcome.attemptNode && session.statefulAttributeTimers.has(outcome.attemptNode)) {
                session.statefulAttributeRescanTargets.add(outcome.attemptNode);
            }
            session.unchangedCandidates.set(
                originalKey,
                createLifecycleRetry(candidate, outcome.source, 0, outcome.completion),
            );
        } else {
            session.unchangedCandidates.delete(originalKey);
        }
        forgetCandidate(session, candidate);
        return;
    }

    session.unchangedCandidates.delete(originalKey);
    if (outcome.attemptNode && getTranslationState(outcome.attemptNode)) {
        session.lifecycleRetries.delete(originalKey);
        forgetCandidate(session, candidate);
        return;
    }
    if (outcome.attemptNode && session.statefulAttributeTimers.has(outcome.attemptNode)) {
        session.statefulAttributeRescanTargets.add(outcome.attemptNode);
        forgetCandidate(session, candidate);
        return;
    }

    const fresh = resolveFullPageRetryCandidate(candidate, outcome.retryRoot);
    if (fresh && candidate.element.isConnected && (
        fresh.element !== candidate.element ||
        fresh.kind !== candidate.kind ||
        getTranslationCandidateKey(fresh) !== originalKey
    )) {
        invalidateContextSensitiveRequestCache(session);
    }
    const retryCandidate = fresh ?? candidate;
    const retryKey = fresh ? getTranslationCandidateKey(fresh) : originalKey;
    const source = candidateLifecycleSource(retryCandidate);
    const previous = session.lifecycleRetries.get(retryKey) ?? session.lifecycleRetries.get(originalKey);
    const attempts = sameLifecycleRetry(previous, retryCandidate, source)
        ? previous!.attempts + 1
        : 1;
    const retryState = createLifecycleRetry(retryCandidate, source, attempts);

    if (retryKey !== originalKey) session.lifecycleRetries.delete(originalKey);
    session.unchangedCandidates.delete(retryKey);
    session.lifecycleRetries.set(retryKey, retryState);
    forgetCandidate(session, candidate);

    if (attempts > FULL_PAGE_LIFECYCLE_RETRY_LIMIT) return;

    if (fresh) {
        scheduleDiscoveredCandidate(session, fresh);
        if (session.scheduled.get(retryKey) === fresh) {
            queueFullPageCandidate(session, retryKey, fresh, candidateLifecycleSource(fresh));
            scheduleFullPageDrain(session);
        }
        return;
    }

    if (outcome.retryRoot?.isConnected) mutationProcessor.enqueueFullPageRescan(session, outcome.retryRoot);
}

function scheduleFullPageDrain(session: FullPageSession): void {
    if (!session.active || session.flushTimer !== null) return;
    session.flushTimer = window.setTimeout(() => {
        session.flushTimer = null;
        drainFullPage(session);
    }, session.scrollController.isScrolling ? 120 : 0);
}

function refreshFullPageModal(session: FullPageSession): void {
    const wasDirty = session.modalDirty;
    refreshModalSession(session, {
        forget: candidate => forgetCandidate(session, candidate),
        unregister: target => unregisterSessionStatefulTarget(session, target),
        discover: candidate => scheduleDiscoveredCandidate(session, candidate),
        promote: (key, candidate) => refreshCandidateVisibilityBinding(session, key, candidate),
        rescan: root => mutationProcessor.enqueueFullPageRescan(session, root),
        publish: () => scheduleFullPageProgressPublish(session),
        drain: () => scheduleFullPageDrain(session),
    });
    if (wasDirty) bumpFullPageQueueLayoutEpoch(session);
}

function drainFullPage(session: FullPageSession): void {
    if (!session.active || session.draining) return;
    const scrolling = session.scrollController.isScrolling;
    const localReading = session.translationMode === 'viewport' && session.translationConfig.service === 'localTranslation';
    if (localReading && document.visibilityState === 'hidden') return;
    refreshFullPageModal(session);
    session.draining = true;
    const maxConcurrent = scrolling && localReading ? 1
        : getFullPageTranslationCandidateConcurrency(session.translationConfig, config.maxConcurrentTranslations);
    const startedAt = performance.now();
    let scrollingDispatches = 0;
    let needsAnotherSlice = false;

    let plan: FullPageDispatchPlan | undefined;
    while (session.active && session.inFlightCandidates.size < maxConcurrent && session.pending.size > 0) {
        plan ??= createFullPageDispatchPlan(session, {
            now: Date.now(),
            viewportHeight: window.innerHeight,
            visibleOnly: scrolling,
            layoutEpoch: getFullPageQueueLayoutEpoch(session),
            isEligible: candidate => !session.modal || isWithinTranslationModal(session.modal, candidate.element),
            resolveSource: candidateLifecycleSource,
        });
        const selection = plan.next();
        if (!selection) break;
        const {key, candidate, priority} = selection;
        if (session.pendingMetadata.get(key)?.retryIsCurrent?.() === false) {
            forgetCandidate(session, candidate);
            continue;
        }
        const pendingMeta = session.pendingMetadata.get(key);
        const forceFailedRequest = pendingMeta?.forceFailedRequest === true;
        if (session.activeDiscovery?.root === document.documentElement && !session.modal && !forceFailedRequest
            && !scrolling && (priority.readingRank ?? 0) <= 0 && priority.ageMs < 160) break;
        removeFullPagePending(session, key, candidate);
        session.inFlightCandidates.set(key, candidate);
        if (priority.band === 'background') session.foregroundDispatchesSinceBackground = 0;
        else session.foregroundDispatchesSinceBackground += 1;
        const dispatchCommitGeneration = session.renderCommitGeneration;
        void translateTarget(candidate, session.translationConfig.displayMode, !forceFailedRequest, session, pendingMeta?.translationConfigOverride, forceFailedRequest)
            .then(
                (outcome) => finalizeFullPageCandidate(session, candidate, outcome, dispatchCommitGeneration),
                (error) => {
                    if (session.active && fullPageSession === session) {
                        const diagnostic = diagnoseFailure(error, {online: typeof navigator === 'undefined' ? undefined : navigator.onLine});
                        notifyFullPageTranslationDiagnostic(diagnostic.code === 'cancelled' ? undefined : diagnostic);
                    }
                    forgetCandidate(session, candidate);
                },
            )
            .finally(() => {
                if (session.inFlightCandidates.get(key) === candidate) {
                    session.inFlightCandidates.delete(key);
                }
                if (session.active) {
                    scheduleFullPageProgressPublish(session);
                    scheduleFullPageDrain(session);
                }
            });
        if ((scrolling && ++scrollingDispatches >= 3) || performance.now() - startedAt >= 8) {
            needsAnotherSlice = session.inFlightCandidates.size < maxConcurrent && session.pending.size > 0;
            break;
        }
    }
    session.draining = false;
    if (needsAnotherSlice) scheduleFullPageDrain(session);
    scheduleFullPageProgressPublish(session);
}

function scheduleDiscoveredCandidate(session: FullPageSession, candidate: TranslationCandidate): void {
    diagnosticTracker.markDiscovered(session);
    if (getFullPageTranslationDiagnostic()?.code === 'no-content') notifyFullPageTranslationDiagnostic(undefined);
    const target = asHTMLElement(candidate.element);
    if (!session.active || !target || !target.isConnected) return;
    const key = getTranslationCandidateKey(candidate);
    if (isUserCancelledCandidate(session, candidate)) {
        const queuedCandidate = session.scheduled.get(key);
        if (queuedCandidate) forgetCandidate(session, queuedCandidate);
        else if (session.pending.get(key) === candidate) {
            removeFullPagePending(session, key, candidate);
            removeCandidateObservation(session, key);
            scheduleFullPageProgressPublish(session);
        }
        return;
    }
    if (session.scope === 'all') {
        let ancestor = getComposedParent(target);
        while (ancestor) {
            const ancestorState = getTranslationState(ancestor as HTMLElement);
            if (ancestorState) {
                registerSessionStatefulTarget(session, ancestor as HTMLElement, ancestor as HTMLElement);
                return;
            }
            ancestor = getComposedParent(ancestor);
        }
    }
    const targetState = getTranslationState(target);
    if (targetState) {
        registerSessionStatefulTarget(session, candidate.element, target);
        mutationProcessor.scheduleStatefulAttributeReevaluation(session, target);
        return;
    }
    if (session.translationConfig.displayMode === 'bilingual' && blocksBilingualRemountCandidate(
        session.bilingualRemountCapitulations,
        target,
        candidateLifecycleSource(candidate),
        candidate.allowTopLevelApplicationShell === true,
        getTranslationInvocationIdentity(session.translationConfig),
        candidate.nodes,
        candidate.scope,
    )) return;
    const unchanged = session.unchangedCandidates.get(key);
    const cappedRetry = session.lifecycleRetries.get(key);
    if (unchanged || (cappedRetry && cappedRetry.attempts > FULL_PAGE_LIFECYCLE_RETRY_LIMIT)) {
        const source = candidateLifecycleSource(candidate);
        if (sameLifecycleRetry(unchanged ?? cappedRetry, candidate, source)) return;
        session.unchangedCandidates.delete(key);
        session.lifecycleRetries.delete(key);
    }

    const keyedTarget = asHTMLElement(key);
    if (keyedTarget && getTranslationState(keyedTarget)) {
        registerSessionStatefulTarget(session, candidate.element, keyedTarget);
        mutationProcessor.scheduleStatefulAttributeReevaluation(session, keyedTarget);
        return;
    }

    const existing = session.scheduled.get(key);
    if (existing) {
        if (selectPreferredTranslationCandidate(existing, candidate) === existing) {
            refreshCandidateVisibilityBinding(session, key, existing);
            return;
        }
        flushDeferredVisibilityBindingForKey<Node, TranslationCandidate>(key, (pendingKey, pendingCandidate) => refreshCandidateVisibilityBinding(session, pendingKey, pendingCandidate));
        removeCandidateObservation(session, key);
        removeCandidateOwnerKey(session, existing.element, key);
        if (session.pending.has(key)) {
            queueFullPageCandidate(session, key, candidate, candidateLifecycleSource(candidate));
        }
    }
    session.scheduled.set(key, candidate);
    addCandidateOwnerKey(session, target, key);
    refreshCandidateVisibilityBinding(session, key, candidate);
    scheduleFullPageProgressPublish(session);
}

function handleCandidateIntersection(session: FullPageSession, entries: IntersectionObserverEntry[]): void {
    if (!session.active || fullPageSession !== session) return;
    for (const entry of entries) {
        const node = entry.target as HTMLElement;
        const candidates = session.observedCandidates.get(node);
        if (!candidates) continue;
        if (entry.isIntersecting) session.visibleCandidateAnchors.add(node);
        else session.visibleCandidateAnchors.delete(node);
        candidates.forEach((candidate, key) => {
            if (entry.isIntersecting) queueFullPageCandidate(session, key, candidate, candidateLifecycleSource(candidate));
            else removeFullPagePending(session, key, candidate);
        });
    }
    bumpFullPageQueueLayoutEpoch(session);
    scheduleFullPageProgressPublish(session);
    scheduleFullPageDrain(session);
}

function getCandidateIntersectionObserver(session: FullPageSession, anchor: HTMLElement): IntersectionObserver {
    const ownerDoc = anchor.ownerDocument;
    if (!ownerDoc || ownerDoc === document) return session.observer;
    const existing = session.iframeObservers.get(ownerDoc);
    if (existing) return existing;
    const local = session.translationConfig.service === 'localTranslation';
    const prefetchMargin = local ? 160 : FULL_PAGE_PREFETCH_MARGIN_PX;
    const ObserverCtor = ownerDoc.defaultView?.IntersectionObserver ?? IntersectionObserver;
    const docObserver = new ObserverCtor((entries) => handleCandidateIntersection(session, entries), {
        root: null,
        rootMargin: `${prefetchMargin}px 0px`,
        threshold: 0.01,
    });
    session.iframeObservers.set(ownerDoc, docObserver);
    return docObserver;
}

function unmountIframeDocument(session: FullPageSession, doc: Document, restore: boolean): void {
    const docObserver = session.iframeObservers.get(doc);
    if (docObserver) {
        docObserver.disconnect();
        session.iframeObservers.delete(doc);
    }
    for (const root of Array.from(session.roots)) {
        if (root === doc || root.ownerDocument === doc) {
            session.roots.delete(root);
        }
    }
    for (const root of Array.from(session.dirtyRoots)) {
        if (root === doc || root.ownerDocument === doc) {
            session.dirtyRoots.delete(root);
        }
    }
    if (session.activeDiscovery && (session.activeDiscovery.root === doc || session.activeDiscovery.root.ownerDocument === doc)) {
        session.activeDiscovery = null;
    }
    for (const candidate of Array.from(session.scheduled.values())) {
        if (candidate.element.ownerDocument === doc) {
            forgetCandidate(session, candidate);
        }
    }
    for (const [owner, keys] of Array.from(session.candidateOwnerKeys.entries())) {
        if (owner.ownerDocument === doc) {
            keys.forEach((key) => removeCandidateObservation(session, key));
            session.candidateOwnerKeys.delete(owner);
        }
    }
    for (const targets of Array.from(session.statefulTargetsByAncestor.values())) {
        for (const target of Array.from(targets)) {
            if (target.ownerDocument !== doc) continue;
            unregisterSessionStatefulTarget(session, target);
            if (restore && getTranslationState(target)) {
                restoreTranslation(target);
            }
        }
    }
    if (restore && doc.documentElement) {
        clearOrphanedTranslationArtifacts(doc.documentElement);
        for (const shadowRoot of getOpenShadowRoots(doc.documentElement)) {
            clearOrphanedTranslationArtifacts(shadowRoot);
        }
    }
    scheduleFullPageProgressPublish(session);
}

function isSameOriginIframeBlockedOnTopPage(): boolean {
    const href = typeof window === 'undefined' ? '' : window.location?.href ?? '';
    return isExtensionDisabledOnSite(href, config.disabledExtensionDomains)
        || isSameOriginIframeDisabledOnSite(href, config.sameOriginIframeDisabledDomains);
}

function createFullPageSession(
    root: HTMLElement,
    settings: {translationMode: FullPageTranslationMode; scope: TranslationScope; automatic: boolean; translationConfig: FullPageTranslationConfigSnapshot},
    progressSessionId: number,
): FullPageSession {
    let session!: FullPageSession;
    const local = settings.translationConfig.service === 'localTranslation';
    const prefetchMargin = local ? 160 : FULL_PAGE_PREFETCH_MARGIN_PX;
    const observer = new IntersectionObserver(
        (entries) => handleCandidateIntersection(session, entries),
        {root: null, rootMargin: `${prefetchMargin}px 0px`, threshold: 0.01},
    );
    const mutationObserver = new MutationObserver(mutations => mutationProcessor.processFullPageMutations(session, mutations));
    const scrollController = createFullPageScrollController({
        isActive: () => session.active && fullPageSession === session,
        onIdle: (targets) => {
            targets.forEach((target) => {
                if (getTranslationState(target)) mutationProcessor.restartStatefulTarget(session, target);
            });
            if (session.dirtyRoots.size > 0 && session.mutationFlushTimer === null) {
                mutationProcessor.scheduleMutationRescan(session, 0);
            }
        },
        afterIdle: () => scheduleFullPageDrain(session),
    });

    session = createFullPageSessionState({
        root,
        translationMode: settings.translationMode,
        scope: settings.scope,
        automatic: settings.automatic,
        translationConfig: local ? {...settings.translationConfig, priority: 'batch'} : settings.translationConfig,
        progressSessionId,
        observer,
        mutationObserver,
        scrollController,
        createAbortError,
        clearTimeout: timer => window.clearTimeout(timer),
        clearModalPresentation: () => syncModalTranslationHint(null, 'none', false),
        releaseSourceStability: current => {pendingScopeChecks.cancel(current); translationSourceStability.dispose(current);},
        finishProgress: finishFullPageTranslationProgress,
    });
    session.unsubscribeOutcomeChanges = bindFullPageOutcomeRecovery(
        session,
        () => fullPageSession === session,
        () => scheduleFullPageProgressPublish(session),
        () => showTranslationRetryWait(getFullPageTranslationDiagnostic()),
        (retryAll) => runFullPageFallbackRetry(session, config, diagnosticTracker.getLatestFailure(session)?.diagnostic.code, retryAll),
    );
    return session;
}

function stopFullPageSession(): void {
    const session = fullPageSession;
    if (!session) return;
    fullPageSession = null;
    diagnosticTracker.clearSession(session);
    releaseSessionDiscoveryReadCache(session);
    session.dispose();
    syncTranslationLayoutObservers();
}

export function invalidateFullPageTranslationSessionCache(): void {
    if (fullPageSession?.active) invalidateFullPageRequestSessionCache(fullPageSession);
}

/** 新路由取消旧请求并重扫当前 DOM；旧页面的熔断和无需变更判定不能压住新页面。 */
export function resetFullPageTranslationRouteState(): void {
    notifyFullPageTranslationDiagnostic(undefined);
    resetSameLanguageNoticeState();
    diagnosticTracker.resetManualAttemptStreak();
    if (fullPageSession) {
        fullPageSession.routeDriven = true;
        fullPageSession.failedServices.clear();
        diagnosticTracker.clearSession(fullPageSession);
        disconnectedCandidatePruner.schedule(fullPageSession);
    }
    cancelPendingHoverTranslation();
    translationSourceStability.reset();
    hoverBilingualRemountCapitulations = createBilingualRemountCapitulationRegistry();
    invalidateHoverTranslationRequestSession();
    resetFullPageRouteSession(fullPageSession, document.documentElement, {
        unregisterDisconnectedTarget: (session, target) => unregisterSessionStatefulTarget(session, target),
        publishProgress: (session) => scheduleFullPageProgressPublish(session),
        observe: (session, root) => {
            refreshFullPageObservationRoots(session, (s, m) => mutationProcessor.processFullPageMutations(s, m), true);
            observeFullPageRoot(session, root);
        },
        rescan: (session, root) => mutationProcessor.enqueueFullPageRescan(session, root),
    });
    resetAllBilingualArtifactHostWriteBudgets();
}

/** 恢复全文翻译。 */
export function restoreOriginalContent(): void {
    const mountedIframeDocs = fullPageSession?.sameOriginIframes?.getMountedDocuments() ?? [];
    cancelPendingHoverTranslation();
    stopFullPageTitleTranslation();
    stopFullPageSession();
    resetHoverTranslationRequestSession(createAbortError());
    hoverBilingualRemountCapitulations = createBilingualRemountCapitulationRegistry();
    restorePageTranslationContent(mountedIframeDocs);
    restoreManpageContent();
    notifyFullPageTranslationState(false);
}

/** 启动全文翻译会话。 */
export function autoTranslateEnglishPage(invocation: PageTranslationInvocation = {}, inheritedConfig?: FullPageTranslationConfigSnapshot): number | undefined {
    if (fullPageSession?.active) {
        if (invocation.automatic !== true && fullPageSession.routeDriven) fullPageSession.routeDriven = false;
        return;
    }
    if (!checkConfig(invocation, true)) return;
    const root = document.documentElement;
    if (!root) return;

    const core = getCurrentTranslationCore(invocation.scope ?? config.translationScope);
    prepareManpageContent(root, core.url, core.adapters);

    const settings = {
        translationMode: invocation.fullPageMode ?? config.fullPageTranslationMode,
        scope: invocation.scope ?? config.translationScope,
        automatic: invocation.automatic === true,
        translationConfig: inheritedConfig ? {...inheritedConfig} : captureFullPageTranslationConfig(invocation),
    };
    const stateRevision = getFullPageTranslationStateRevision();
    const progressSessionId = startFullPageTranslationProgress();
    const progress = getFullPageTranslationProgress();
    if (fullPageSession?.active || progress.sessionId !== progressSessionId || !progress.active
        || getFullPageTranslationStateRevision() !== stateRevision) {
        finishFullPageTranslationProgress(progressSessionId);
        return;
    }
    let session: FullPageSession;
    try { session = createFullPageSession(root, settings, progressSessionId); }
    catch (error) { finishFullPageTranslationProgress(progressSessionId); throw error; }
    fullPageSession = session;
    session.initialRootManpagePrepared = true;
    syncTranslationLayoutObservers();
    if (config.pageTitleTranslationEnabled !== false) startFullPageTitleTranslation(session.translationConfig);
    attachFullPageSessionEvents(session, {
        isCurrentSession: isCurrentFullPageSession,
        observeRoot: observeFullPageRoot,
        enqueueRescan: (s, r) => mutationProcessor.enqueueFullPageRescan(s, r),
        refreshModal: refreshFullPageModal,
        scheduleDrain: scheduleFullPageDrain,
    });
    observeFullPageRoot(session, root);
    for (const shadowRoot of getOpenShadowRoots(root)) observeFullPageRoot(session, shadowRoot);
    if (window.top === window && !isSameOriginIframeBlockedOnTopPage()) {
        const local = session.translationConfig.service === 'localTranslation';
        session.sameOriginIframes = createSameOriginIframeCoordinator({
            topDocument: document,
            topUrl: () => window.location.href,
            prefetchMarginPx: local ? 160 : FULL_PAGE_PREFETCH_MARGIN_PX,
            eager: session.translationMode === 'all',
            isActive: () => session.active && fullPageSession === session,
            isSiteDisabled: isSameOriginIframeBlockedOnTopPage,
            observeRoot: (frameRoot) => {
                observeFullPageRoot(session, frameRoot);
                for (const shadowRoot of getOpenShadowRoots(frameRoot)) observeFullPageRoot(session, shadowRoot);
            },
            enqueueRescan: (frameRoot) => mutationProcessor.enqueueFullPageRescan(session, frameRoot),
            attachStyles: attachTranslationDocumentStyles,
            onDocumentUnmounted: (doc, restore) => unmountIframeDocument(session, doc, restore),
        });
        session.sameOriginIframes.observeContainer(root);
    }
    refreshFullPageModal(session);
    mutationProcessor.enqueueFullPageRescan(session, root);
    notifyFullPageTranslationState(true);
    return fullPageSession === session && session.active ? session.progressSessionId : undefined;
}

export function getFullPageTranslationSessionId(): number | undefined {
    return fullPageSession?.active ? fullPageSession.progressSessionId : undefined;
}

export function getFullPageTranslationFrameState(): Omit<FrameTranslationState, 'enabled'> {
    const session = fullPageSession?.active ? fullPageSession : null;
    const revision = getFullPageTranslationStateRevision();
    return session ? {revision, sessionId: session.progressSessionId, translationConfig: {...session.translationConfig}, fullPageMode: session.translationMode, scope: session.scope} : {revision, sessionId: null};
}

export function readFullPageUnchangedCompletion(owner: HTMLElement, sessionId: number, source: string) {
    const session = fullPageSession?.active ? fullPageSession : undefined;
    return readAcceptedUnchangedCompletion(owner, session?.unchangedCandidates.get(owner), {
        sessionId,
        currentSessionId: session?.progressSessionId,
        renderCommitGeneration: session?.renderCommitGeneration,
        configIdentity: session && getTranslationInvocationIdentity(session.translationConfig),
        source,
        cancelled: session?.userCancelledCandidates.has(owner) === true,
    });
}

export function isFullPageTranslationActive(): boolean {
    return fullPageSession?.active === true;
}

export function switchActiveFullPageDisplayMode(mode: 'single' | 'bilingual'): boolean {
    const session = fullPageSession?.active ? fullPageSession : null;
    if (!session) return false;
    session.translationConfig = {...session.translationConfig, displayMode: mode, displayModeOverridden: true};
    syncPageTranslationDisplayMode(mode === 'single' ? 0 : 1, config.translationBeforeOriginal, false, true);
    return true;
}

export function restoreTranslationOwner(owner: HTMLElement): boolean {
    hoverRemountDispatch.cancelOwner(owner);
    const state = getTranslationState(owner);
    const session = fullPageSession?.active ? fullPageSession : undefined;
    if (!state) return false;
    resetPageDiscourseContext();
    if (session) {
        rememberUserCancelledCandidate(session, {
            element: owner,
            kind: state.kind,
            reason: 'section-restore',
            ...(state.syntheticSegment && state.sourceTextNodes?.length ? {nodes: state.sourceTextNodes} : {}),
        }, owner, state);
    }
    unregisterSessionStatefulTarget(session, owner);
    return withFullPageViewportAnchor(() => restoreTranslation(owner), [owner]);
}

export function cancelPendingHoverTranslation(): void {
    hoverRemountDispatch.scheduler.cancel();
}

export function handleTranslation(
    mouseX: number,
    mouseY: number,
    invocation: HoverTranslationInvocation = {},
): void {
    const core = getCurrentTranslationCore(invocation.scope ?? config.translationScope);
    prepareManpageContent(document.documentElement, core.url, core.adapters);
    hoverRemountDispatch.scheduler.handle(mouseX, mouseY, invocation);
}
