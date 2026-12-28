/**
 * @file src/features/full-page-translation/content/runtime/mutationProcessor.ts
 * 文件职责：处理全文翻译会话中的动态 DOM 变更、脏根合并与分片重扫、属性防抖复验、宿主删除回收与范围升级。
 * 主要内容：导出 createMutationProcessor，封装 enqueueFullPageRescan、scheduleMutationRescan、flushMutationRescans、discardOwnersRemovedByHost、restartStatefulTarget、scheduleStatefulAttributeReevaluation、resolveStatefulMutationTargets、restoreStatefulTargetOutsideScope 与 processFullPageMutations。
 * 模块边界：通过 MutationProcessorDeps 注入会话读取、候选登记/遗忘、模态框刷新与等价重挂处理，不持有全局 fullPageSession 单例，也不与 runtime.ts 形成循环依赖。
 */
import {
    collectLiveTranslationTextSlots,
    getCurrentTranslationCore,
    type TranslationCandidate,
} from '@/src/core/translation/public';
import {resolveSiteAttributeMutationRoots} from '@/src/core/site-adaptation/compiler';
import {prepareManpageContent} from '../manpagePreparation';
import {ensureTranslationTruncationLayout} from '../layout';
import {
    stabilizeBilingualArtifact,
    type RemovedTranslationOwnerResolver,
} from '../bilingualRemount';
import {refreshTranslationDisplayMode as refreshBilingualTranslationSkeleton} from '../displayMode';
import {
    detachFailedTranslationUi,
    discardTranslation,
    getTranslationOwnersForRemovedNode,
    getTranslationState,
    hasActiveTranslations,
    restoreTranslation,
    type TranslationState,
} from '../state';
import {withFullPageViewportAnchor} from '../viewportStability';
import {bumpFullPageQueueLayoutEpoch} from '../fullPageQueue';
import {
    canKeepTranslationAttempt,
    createTranslationMutationStabilityChecks,
    getTranslationStateProtectionBoundary,
    getTranslationTextProtectionOptions,
    hasCurrentTranslationSource,
    isTranslationArtifact,
    isTranslationArtifactCurrent,
    isTranslationStateCandidateCurrent,
    isTranslationStateSourceCurrent as attemptSourceIsCurrent,
    mutationTouchesCurrentTranslationArtifact,
    statefulSourceAndTextSlotsAreCurrent,
    withCoreReadCache,
} from '../translationStability';
import {
    isTextEquivalentHostReplacement,
    normalizeOrphanedSingleSlots,
    normalizeOrphanedTranslationArtifacts,
} from '../orphanArtifacts';
import {invalidateContextSensitiveRequestCache} from '../requestSession';
import {
    getSessionDiscoveryReadCache,
    invalidateSessionDiscoveryReadCache,
    releaseSessionDiscoveryReadCache,
    runDeferredVisibilityDiscovery,
} from '../visibilityAnchor';
import {
    allMutationNodesMatch,
    asHTMLElement,
    collapseMutationRescanRoot as broadRescanRoot,
    createMutationRescanSelector,
    createTranslationAttributeMutationFilter,
    getCachedSiteMutationMetadata,
    isConnectedMutationRoot,
    isNoopMutationRecord,
    mutationRootContains as nodeContains,
    mutationTargetElement,
} from '../mutationObservation';
import {mayChangeTranslationModal} from '../modalPriority';
import {createAttributeMutationBatch} from '../attributeMutationBatch';
import type {FullPageSession} from '../fullPageSession';
import {
    isOwnTranslationMutation,
    resolveStatefulMutationTarget,
} from '../runtimeMutationOwnership';

const BROAD_RESCAN_COOLDOWN_MS = 1_000;
const STATEFUL_ATTRIBUTE_DEBOUNCE_MS = 500;

export interface MutationProcessorDeps {
    getFullPageSession: () => FullPageSession | null;
    registerStatefulTarget: (session: FullPageSession | undefined, candidateOwner: HTMLElement, target: HTMLElement) => void;
    unregisterStatefulTarget: (session: FullPageSession | undefined, target: HTMLElement, preserveOutcome?: boolean) => void;
    removeScheduledForStateTarget: (session: FullPageSession, target: HTMLElement) => void;
    scheduleDiscoveredCandidate: (session: FullPageSession, candidate: TranslationCandidate) => void;
    refreshCandidateVisibilityBinding: (
        session: FullPageSession,
        key: Node,
        candidate: TranslationCandidate,
        boxCache?: WeakMap<HTMLElement, boolean>,
    ) => void;
    refreshModal: (session: FullPageSession) => void;
    scheduleDrain: (session: FullPageSession) => void;
    scheduleProgressPublish: (session: FullPageSession) => void;
    observeRoot: (session: FullPageSession, root: Node) => void;
    schedulePrune: (session: FullPageSession) => void;
    transferEquivalentOwners: (session: FullPageSession, mutations: readonly MutationRecord[]) => RemovedTranslationOwnerResolver;
    enqueueScopeChecks: (session: FullPageSession, targets: HTMLElement[]) => void;
    notifyNoContentIfEmpty: (session: FullPageSession) => void;
}

export function createMutationProcessor(deps: MutationProcessorDeps) {
    const mutationRescanWakeTimes = new WeakMap<FullPageSession, number>();

    const enqueueFullPageRescan = (session: FullPageSession, changedNode: Node): void => {
        if (!session.active) return;
        const root = changedNode.nodeType === 3 ? changedNode.parentElement : changedNode;
        if (!root || !isConnectedMutationRoot(root)) return;

        const dirtyRoot: Node = root;
        if (session.dirtyRootsBroadMode) {
            const collapsed = broadRescanRoot(dirtyRoot);
            session.dirtyRoots.add(collapsed);
            session.broadRescanRoots.add(collapsed);
        } else if (session.dirtyRoots.size >= 32) {
            const collapsedRoots = new Set<Node>(
                [...session.dirtyRoots, dirtyRoot].map(broadRescanRoot),
            );
            session.dirtyRoots.clear();
            collapsedRoots.forEach((collapsed) => {
                session.dirtyRoots.add(collapsed);
                session.broadRescanRoots.add(collapsed);
            });
            session.dirtyRootsBroadMode = true;
        } else {
            for (const existing of session.dirtyRoots) {
                if (nodeContains(existing, dirtyRoot)) return;
                if (nodeContains(dirtyRoot, existing)) session.dirtyRoots.delete(existing);
            }
            session.dirtyRoots.add(dirtyRoot);
        }
        const queuedRoot = session.dirtyRootsBroadMode ? broadRescanRoot(dirtyRoot) : dirtyRoot;
        const notBefore = session.broadRescanRoots.has(queuedRoot)
            ? session.broadRescanCooldowns.get(queuedRoot) ?? 0 : 0;
        const isInitialColdScan = !session.initialRootDiscoveryDone && queuedRoot === document.documentElement && notBefore === 0;
        scheduleMutationRescan(session, isInitialColdScan ? 0 : Math.max(50, notBefore - performance.now()));
    };

    const scheduleMutationRescan = (session: FullPageSession, delay: number): void => {
        const wakeAt = performance.now() + delay;
        if (session.mutationFlushTimer !== null) {
            if ((mutationRescanWakeTimes.get(session) ?? 0) <= wakeAt) return;
            window.clearTimeout(session.mutationFlushTimer);
        }
        mutationRescanWakeTimes.set(session, wakeAt);
        session.mutationFlushTimer = window.setTimeout(() => flushMutationRescans(session), delay);
    };

    const upgradeFullPageTargetScope = (session: FullPageSession, target: HTMLElement, state: TranslationState): boolean => {
        if (session.scope !== 'all' || state.scope === 'all') return false;
        const core = getCurrentTranslationCore('all');
        const changesKind = state.kind === 'content' && core.resolve(target)?.kind === 'control';
        const previousNodes = new Set(state.sourceTextNodes);
        const expandsText = collectLiveTranslationTextSlots(target, core.shouldStayOriginal,
            getTranslationStateProtectionBoundary(target, state),
            getTranslationTextProtectionOptions(state.allowTopLevelApplicationShell, target, state.scope),
        ).some((slot) => !previousNodes.has(slot.node));
        if (!changesKind && !expandsText) return false;
        const root = state.syntheticSegment ? target.parentElement : target;
        deps.unregisterStatefulTarget(session, target);
        deps.removeScheduledForStateTarget(session, target);
        withFullPageViewportAnchor(() => restoreTranslation(target), [target]);
        if (root?.isConnected) enqueueFullPageRescan(session, root);
        return true;
    };

    const flushMutationRescans = (session: FullPageSession): void => {
        session.mutationFlushTimer = null;
        mutationRescanWakeTimes.delete(session);
        if (!session.active) return;
        const selection = createMutationRescanSelector(session, () => performance.now(), session.activeDiscovery !== null);
        const pinnedReadCache = getSessionDiscoveryReadCache(session, getCurrentTranslationCore(session.scope));
        runDeferredVisibilityDiscovery<Node, TranslationCandidate>(() => pinnedReadCache.run(() => {
            while (session.activeDiscovery || session.dirtyRoots.size > 0) {
                if (!session.activeDiscovery) {
                    const root = selection.take();
                    if (!root) break;
                    const skipColdInitialMaintenance = root === document.documentElement
                        && !session.initialRootDiscoveryDone
                        && !session.hasEverTranslated
                        && !hasActiveTranslations();
                    if (!skipColdInitialMaintenance) {
                        normalizeOrphanedTranslationArtifacts(root);
                        normalizeOrphanedSingleSlots(root);
                    }
                    if (!isConnectedMutationRoot(root)) { pinnedReadCache.invalidate(); continue; }
                    const core = getCurrentTranslationCore(session.scope);
                    if (root === document.documentElement && session.initialRootManpagePrepared) {
                        session.initialRootManpagePrepared = false;
                        if (!skipColdInitialMaintenance) pinnedReadCache.invalidate();
                    } else {
                        prepareManpageContent(root, core.url, core.adapters);
                        pinnedReadCache.invalidate();
                    }
                    session.activeDiscovery = {root, steps: core.discoverSteps(root)};
                }
                const active = session.activeDiscovery;
                if (!isConnectedMutationRoot(active.root)) { session.activeDiscovery = null; continue; }
                const step = active.steps.next();
                if (step.done) {
                    if (active.root === document.documentElement && document.readyState !== 'loading') {
                        session.initialRootDiscoveryDone = true;
                        deps.notifyNoContentIfEmpty(session);
                        deps.scheduleProgressPublish(session);
                    }
                    if (session.broadRescanRoots.has(active.root)) session.broadRescanCooldowns.set(active.root, performance.now() + BROAD_RESCAN_COOLDOWN_MS);
                    session.activeDiscovery = null;
                    continue;
                }
                if (step.value.element.shadowRoot) deps.observeRoot(session, step.value.element.shadowRoot);
                if (step.value.phase === "enter") {
                    const statefulStepTarget = asHTMLElement(step.value.element);
                    const statefulStepState = statefulStepTarget ? getTranslationState(statefulStepTarget) : undefined;
                    if (statefulStepTarget && statefulStepState) {
                        if (upgradeFullPageTargetScope(session, statefulStepTarget, statefulStepState)) { pinnedReadCache.invalidate(); continue; }
                        const candidateOwner = statefulStepState.syntheticSegment ? asHTMLElement(statefulStepTarget.parentElement) ?? statefulStepTarget : statefulStepTarget;
                        deps.registerStatefulTarget(session, candidateOwner, statefulStepTarget);
                        scheduleStatefulAttributeReevaluation(session, statefulStepTarget);
                    }
                }
                if (step.value.candidate) deps.scheduleDiscoveredCandidate(session, step.value.candidate);
                if (selection.shouldYield()) break;
            }
        }), (deferredBindings, boxCache) => {
            if (!session.active) return;
            for (const {key, candidate} of deferredBindings) {
                if (session.scheduled.get(key) === candidate) deps.refreshCandidateVisibilityBinding(session, key, candidate, boxCache);
            }
        });

        if (session.activeDiscovery || session.dirtyRoots.size > 0) {
            scheduleMutationRescan(session, selection.delay());
        } else {
            session.dirtyRootsBroadMode = false;
            releaseSessionDiscoveryReadCache(session);
        }
        deps.scheduleDrain(session);
    };

    const discardOwnersRemovedByHost = (
        session: FullPageSession,
        removedNodes: ArrayLike<Node>,
        resolveRemovedOwners: RemovedTranslationOwnerResolver = getTranslationOwnersForRemovedNode,
        beforeHostWrite?: () => void,
    ): {removedAny: boolean; shouldRescan: boolean} => {
        const owners = new Set<HTMLElement>();
        let shouldRescan = false;
        for (let index = 0; index < removedNodes.length; index += 1) {
            const removed = removedNodes[index]!;
            const syntheticParent = removed.parentElement;
            const syntheticState = syntheticParent?.matches('[data-fr-translation-segment="true"]')
                ? getTranslationState(syntheticParent as HTMLElement)
                : undefined;
            if (removed.isConnected && syntheticState?.syntheticSegment === true) continue;
            resolveRemovedOwners(removed).forEach((owner) => owners.add(owner));
        }
        if (owners.size > 0) beforeHostWrite?.();
        owners.forEach((owner) => {
            const state = getTranslationState(owner);
            if (!state) {
                deps.unregisterStatefulTarget(session, owner);
                return;
            }
            const removedOnlyFailureUi = state.phase === "error" &&
                owner.isConnected &&
                Boolean(state.retryWrapper) &&
                removedNodes.length === 1 &&
                removedNodes[0] === state.retryWrapper;
            const attributeTimer = session.statefulAttributeTimers.get(owner);
            if (attributeTimer !== undefined) {
                window.clearTimeout(attributeTimer.timer);
                if (attributeTimer.boundaryTimer !== undefined) window.clearTimeout(attributeTimer.boundaryTimer);
                session.statefulAttributeTimers.delete(owner);
            }
            session.statefulAttributeRescanTargets.delete(owner);
            if (removedOnlyFailureUi) {
                deps.removeScheduledForStateTarget(session, owner);
                detachFailedTranslationUi(owner, state);
                return;
            }
            const disposition = state.phase === 'translated' && state.mode === 'bilingual' && state.kind === 'content'
                ? stabilizeBilingualArtifact(owner, state, session.bilingualRemountCapitulations, ensureTranslationTruncationLayout) : 'retry';
            if (disposition === 'current') return;
            if (disposition === 'capitulated') {
                deps.unregisterStatefulTarget(session, owner);
                deps.removeScheduledForStateTarget(session, owner);
                withFullPageViewportAnchor(() => discardTranslation(owner, state), [owner]);
                shouldRescan = true;
                return;
            }
            if (canKeepTranslationAttempt(owner, state, attemptSourceIsCurrent,
                statefulSourceAndTextSlotsAreCurrent)) return;
            if (session.scrollController.defer(owner)) return;
            deps.unregisterStatefulTarget(session, owner);
            shouldRescan = true;
            deps.removeScheduledForStateTarget(session, owner);
            withFullPageViewportAnchor(() => discardTranslation(owner, state), [owner]);
        });
        return {removedAny: owners.size > 0, shouldRescan};
    };

    const restartStatefulTarget = (session: FullPageSession, target: HTMLElement): boolean => {
        const attributeTimer = session.statefulAttributeTimers.get(target);
        if (attributeTimer !== undefined) {
            window.clearTimeout(attributeTimer.timer);
            if (attributeTimer.boundaryTimer !== undefined) window.clearTimeout(attributeTimer.boundaryTimer);
            session.statefulAttributeTimers.delete(target);
        }
        session.statefulAttributeRescanTargets.delete(target);
        const state = getTranslationState(target);
        if (!state) { deps.unregisterStatefulTarget(session, target); return false; }
        if (session.scrollController.defer(target)) return false;
        deps.unregisterStatefulTarget(session, target);
        const disposition = state.phase === 'translated' && state.mode === 'bilingual' && state.kind === 'content'
            ? stabilizeBilingualArtifact(target, state, session.bilingualRemountCapitulations, ensureTranslationTruncationLayout) : 'retry';
        if (disposition === 'current') {
            deps.registerStatefulTarget(session, target, target);
            return false;
        }
        if (disposition === 'capitulated') {
            deps.removeScheduledForStateTarget(session, target);
            withFullPageViewportAnchor(() => restoreTranslation(target), [target]);
            return true;
        }
        invalidateContextSensitiveRequestCache(session);
        const rescanRoot = state.syntheticSegment ? target.parentElement : target;
        deps.removeScheduledForStateTarget(session, target);

        if (state.phase === "loading") {
            withFullPageViewportAnchor(() => discardTranslation(target, state), [target]);
        } else {
            withFullPageViewportAnchor(() => restoreTranslation(target), [target]);
        }
        if (rescanRoot?.isConnected) enqueueFullPageRescan(session, rescanRoot);
        return true;
    };

    const scheduleStatefulAttributeReevaluation = (
        session: FullPageSession,
        target: HTMLElement,
        checkBoundary = false,
    ): void => {
        const currentTimer = session.statefulAttributeTimers.get(target);
        if (currentTimer !== undefined) window.clearTimeout(currentTimer.timer);
        const scheduledState = getTranslationState(target);
        const scheduledPhase = scheduledState?.phase;
        const rescanRoot = scheduledState?.syntheticSegment ? target.parentElement : target;

        const timer = window.setTimeout(() => {
            const pending = session.statefulAttributeTimers.get(target);
            if (pending?.timer !== timer) return;
            session.statefulAttributeTimers.delete(target);
            if (pending.boundaryTimer !== undefined) window.clearTimeout(pending.boundaryTimer);
            if (!session.active) return;
            const state = getTranslationState(target);
            if (!state) {
                if (session.statefulAttributeRescanTargets.has(target) && rescanRoot?.isConnected) {
                    session.statefulAttributeRescanTargets.delete(target);
                    enqueueFullPageRescan(session, rescanRoot);
                }
                return;
            }
            session.statefulAttributeRescanTargets.delete(target);
            if (!target.isConnected) return;
            if (pending.boundaryTimer !== undefined && restoreStatefulTargetOutsideScope(session, target)) return;

            if (scheduledState === state && scheduledPhase === "loading" &&
                hasCurrentTranslationSource(target, state, attemptSourceIsCurrent)) return;

            const shouldReconcileBilingualLayout =
                state.phase === "translated" &&
                state.mode === "bilingual" &&
                state.kind === "content" &&
                state.bilingualContent?.isConnected;
            if (shouldReconcileBilingualLayout && !ensureTranslationTruncationLayout(target)) {
                restartStatefulTarget(session, target);
                return;
            }
            let sourceCurrent = statefulSourceAndTextSlotsAreCurrent(target, state);
            if (!sourceCurrent && withFullPageViewportAnchor(() =>
                refreshBilingualTranslationSkeleton(target, state), [target])) sourceCurrent = true;
            if ((sourceCurrent &&
                (state.phase !== 'translated' || isTranslationArtifactCurrent(target, state))) ||
                canKeepTranslationAttempt(target, state, attemptSourceIsCurrent,
                    statefulSourceAndTextSlotsAreCurrent)) return;
            restartStatefulTarget(session, target);
        }, STATEFUL_ATTRIBUTE_DEBOUNCE_MS);
        const pending = {timer, boundaryTimer: currentTimer?.boundaryTimer};
        if (checkBoundary && pending.boundaryTimer === undefined) {
            const boundaryTimer = window.setTimeout(() => {
                const current = session.statefulAttributeTimers.get(target);
                if (current?.boundaryTimer !== boundaryTimer) return;
                delete current.boundaryTimer;
                if (!session.active) return;
                if (restoreStatefulTargetOutsideScope(session, target)) {
                    window.clearTimeout(current.timer);
                    session.statefulAttributeTimers.delete(target);
                    session.statefulAttributeRescanTargets.delete(target);
                }
            }, STATEFUL_ATTRIBUTE_DEBOUNCE_MS);
            pending.boundaryTimer = boundaryTimer;
        }
        session.statefulAttributeTimers.set(target, pending);
    };

    const resolveStatefulMutationTargets = (session: FullPageSession, element: Element): HTMLElement[] => {
        const direct = resolveStatefulMutationTarget(element);
        const descendants = session.statefulTargetsByAncestor.get(element);
        if (!descendants) return direct ? [direct] : [];
        const targets: HTMLElement[] = direct ? [direct] : [];
        for (const target of descendants) {
            if (target === direct) continue;
            if (getTranslationState(target)) targets.push(target);
            else deps.unregisterStatefulTarget(session, target);
        }
        return targets;
    };

    const restoreStatefulTargetOutsideScope = (
        session: FullPageSession,
        target: HTMLElement,
        checks?: ReturnType<typeof createTranslationMutationStabilityChecks>,
    ): boolean => {
        const state = getTranslationState(target);
        if (!state || state.syntheticSegment || (checks?.scopeIsCurrent(target, state) ??
            isTranslationStateCandidateCurrent(target, state))) return false;
        checks?.invalidate();
        deps.unregisterStatefulTarget(session, target);
        deps.removeScheduledForStateTarget(session, target);
        withFullPageViewportAnchor(() => restoreTranslation(target), [target]);
        return true;
    };

    const processFullPageMutations = (session: FullPageSession, mutations: readonly MutationRecord[]): void => {
        if (!session.active || deps.getFullPageSession() !== session) return;
        const core = getCurrentTranslationCore(session.scope);
        const {siteAttributes, siteDependencySet, hasScopeAnchors, siteChildListAdapters} = getCachedSiteMutationMetadata(core.adapters);
        const loadingSyntheticChecks = new WeakMap<TranslationState, boolean>();
        const shouldCheckAttribute = createTranslationAttributeMutationFilter();
        let sawExternalMutation = false;
        withCoreReadCache(core, (invalidateReadCache) => {
            const resolveRemovedOwners = deps.transferEquivalentOwners(session, mutations);
            const stabilityReads = createTranslationMutationStabilityChecks();
            const attributeBatch = createAttributeMutationBatch({
                resolveTargets: root => resolveStatefulMutationTargets(session, root),
                readState: getTranslationState,
                restoreOutsideScope: target => restoreStatefulTargetOutsideScope(session, target, reads),
                sourceIsCurrent: (target, state) => reads.sourceIsCurrent(target, state),
                isArtifact: isTranslationArtifact,
                refreshSkeleton: (target, state) => withFullPageViewportAnchor(() =>
                    (reads.invalidate(), refreshBilingualTranslationSkeleton(target, state)), [target]),
                restart: target => {
                    reads.invalidate();
                    restartStatefulTarget(session, target);
                },
                rescan: root => enqueueFullPageRescan(session, root),
                schedule: (target, boundary) => scheduleStatefulAttributeReevaluation(session, target, boundary),
                deferNonlocal: targets => {reads.invalidate(); deps.enqueueScopeChecks(session, [...targets]);},
                isActive: () => session.active && deps.getFullPageSession() === session,
                hasTargetsOnlyAdapter: core.adapters.some(adapter => adapter.genericCandidatePolicy === 'targets-only'),
            });
            const reads = {
                ...stabilityReads,
                invalidate: () => {
                    invalidateReadCache();
                    stabilityReads.invalidate();
                    attributeBatch.invalidate();
                },
            };
            const siteChildListRoots = siteChildListAdapters.length ? new WeakSet<Element>() : null;
            const adapterScopeRoots = new Set<Element>();
            for (const mutation of mutations) {
                if (isNoopMutationRecord(mutation)) continue;
                if (isOwnTranslationMutation(mutation, loadingSyntheticChecks)) continue;
                if (!sawExternalMutation) {
                    sawExternalMutation = true;
                    invalidateSessionDiscoveryReadCache(session);
                    bumpFullPageQueueLayoutEpoch(session);
                }
                const mutationElement = mutationTargetElement(mutation.target);
                if (mutation.type === 'attributes' && mutationElement && mutation.attributeName &&
                    !shouldCheckAttribute(mutationElement, mutation.attributeName)) continue;
                if (mutation.type === 'childList' && mutation.removedNodes.length > 0) {
                    deps.schedulePrune(session);
                }
                if (!session.modalDirty && mayChangeTranslationModal(mutation, session.modal)) session.modalDirty = true;
                const siteAttributeMutation = mutation.type === 'attributes' && mutation.attributeName !== null &&
                    (siteDependencySet === null || siteDependencySet.has(mutation.attributeName));
                const controlAttributeMutation = mutation.type === 'attributes' &&
                    (mutation.attributeName === 'value' || mutation.attributeName === 'placeholder' || mutation.attributeName === 'type' || mutation.attributeName === 'name');
                if (controlAttributeMutation && !['input', 'textarea'].includes(mutationElement?.localName ?? '') && !siteAttributeMutation) continue;
                if (!siteAttributeMutation && mutation.type === 'attributes' && (mutation.attributeName === 'aria-modal' ||
                    (mutation.attributeName === 'open' && mutationElement?.localName === 'dialog'))) {
                    enqueueFullPageRescan(session, mutation.target);
                    continue;
                }
                const preservesContext = isTextEquivalentHostReplacement(mutation, resolveRemovedOwners);
                const removedOwners = mutation.type === "childList" && mutation.removedNodes.length > 0
                    ? discardOwnersRemovedByHost(session, mutation.removedNodes, resolveRemovedOwners, reads.invalidate)
                    : {removedAny: false, shouldRescan: false};
                if (removedOwners.shouldRescan && mutationElement) enqueueFullPageRescan(session, mutationElement);
                let statefulTarget: HTMLElement | false | undefined;
                if (!siteAttributeMutation && mutationElement && !(statefulTarget = resolveStatefulMutationTarget(mutationElement)) && core.shouldIgnoreMutation(mutationElement)) continue;
                if (!preservesContext) invalidateContextSensitiveRequestCache(session);
                if (mutation.type === "childList") {
                    if (session.sameOriginIframes && mutation.addedNodes.length > 0) {
                        for (let index = 0; index < mutation.addedNodes.length; index += 1) {
                            const added = mutation.addedNodes[index];
                            if (added && added.nodeType === 1) session.sameOriginIframes.observeContainer(added);
                        }
                    }
                    const mutationDoc = mutationElement?.ownerDocument ?? document;
                    const mutationDocRoot = mutationDoc.documentElement;
                    for (const adapter of siteChildListAdapters) {
                        const root = adapter.childListRescanRoot?.(mutation, {url: core.url});
                        if (root && root.ownerDocument === mutationDoc && root.isConnected && !siteChildListRoots!.has(root)) {
                            siteChildListRoots!.add(root);
                            enqueueFullPageRescan(session, root);
                        }
                    }
                    if (core.adapters.length && mutationElement && !allMutationNodesMatch(mutation, n => n.nodeType !== 1 || isTranslationArtifact(n))) {
                        for (const scopedRoot of resolveSiteAttributeMutationRoots(mutationElement, siteAttributes, hasScopeAnchors, mutationDocRoot)) adapterScopeRoots.add(scopedRoot);
                    }
                    const changedTarget = statefulTarget ?? false;
                    const changedState = changedTarget ? getTranslationState(changedTarget) : undefined;
                    if (changedTarget && changedState) {
                        const touchesArtifact = isTranslationArtifact(mutation.target) ||
                            mutationTouchesCurrentTranslationArtifact(mutation, changedState);
                        let sourceAndSlotsCurrent = reads.sourceIsCurrent(changedTarget, changedState);
                        if (!touchesArtifact && !sourceAndSlotsCurrent && withFullPageViewportAnchor(() =>
                            (reads.invalidate(), refreshBilingualTranslationSkeleton(changedTarget, changedState)), [changedTarget])) {
                            sourceAndSlotsCurrent = true;
                        }
                        const canKeepAttempt = canKeepTranslationAttempt(
                            changedTarget,
                            changedState,
                            attemptSourceIsCurrent,
                            statefulSourceAndTextSlotsAreCurrent,
                            !touchesArtifact || isTranslationArtifactCurrent(changedTarget, changedState),
                        );
                        if ((touchesArtifact || !sourceAndSlotsCurrent) && !canKeepAttempt) {
                            reads.invalidate();
                            restartStatefulTarget(session, changedTarget);
                        }
                    }
                    enqueueFullPageRescan(session, mutation.target);
                } else if (mutation.type === "characterData") {
                    const target = mutation.target.parentElement
                        ? resolveStatefulMutationTarget(mutation.target.parentElement)
                        : false;
                    if (target) {
                        const state = getTranslationState(target);
                        const touchesArtifact = isTranslationArtifact(mutation.target);
                        let sourceCurrent = state && reads.sourceIsCurrent(target, state);
                        if (state && !touchesArtifact && !sourceCurrent && withFullPageViewportAnchor(() =>
                            (reads.invalidate(), refreshBilingualTranslationSkeleton(target, state)), [target])) sourceCurrent = true;
                        if (!state || touchesArtifact || !sourceCurrent || !canKeepTranslationAttempt(
                            target,
                            state,
                            attemptSourceIsCurrent,
                            statefulSourceAndTextSlotsAreCurrent,
                        )) {
                            reads.invalidate();
                            restartStatefulTarget(session, target);
                        }
                    } else {
                        enqueueFullPageRescan(session, mutation.target);
                    }
                } else {
                    if (!mutationElement) continue;
                    if ((mutationElement.localName === 'input' || mutationElement.localName === 'textarea') && controlAttributeMutation) {
                        const target = asHTMLElement(mutationElement);
                        if (target && getTranslationState(target)?.controlValue) {
                            restoreStatefulTargetOutsideScope(session, target, reads);
                        }
                    }
                    const affectedRoots = siteAttributeMutation
                        ? resolveSiteAttributeMutationRoots(mutationElement, siteAttributes, hasScopeAnchors, mutationElement.ownerDocument.documentElement)
                        : [mutationElement];
                    for (const affectedRoot of affectedRoots) attributeBatch.process(affectedRoot, mutationElement, mutation.target, mutation.attributeName, siteAttributeMutation);
                }
            }
            if (adapterScopeRoots.size) {
                reads.invalidate();
                const roots = adapterScopeRoots.has(document.documentElement) ? [document.documentElement] : [...adapterScopeRoots];
                deps.enqueueScopeChecks(session, roots.flatMap(root => resolveStatefulMutationTargets(session, root)));
            }
            deps.refreshModal(session);
            attributeBatch.flush();
        });
    };

    return {
        enqueueFullPageRescan,
        scheduleMutationRescan,
        restartStatefulTarget,
        scheduleStatefulAttributeReevaluation,
        restoreStatefulTargetOutsideScope,
        processFullPageMutations,
    };
}
