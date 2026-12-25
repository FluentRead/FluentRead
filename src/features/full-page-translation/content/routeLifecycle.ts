/**
 * @file src/features/full-page-translation/content/routeLifecycle.ts
 * 文件职责：在全文翻译会话跨 SPA 页面时重置旧页面的请求取消域、发现工作和临时判定。
 * 主要内容：清理重试熔断、无需变更证据、旧发现迭代器和扫描冷却；使旧请求失效并登记当前文档根的增量重扫，保留已提交译文和用户局部恢复的所有权。
 * 模块边界：只操作传入会话和既有请求生命周期；DOM 观察与发现由 runtime 注入，不扫描页面、不请求 provider，也不决定网站规则或手动恢复意图。
 */
import type {TranslationDiscoveryStep} from '@/src/core/translation/public';
import {createBilingualRemountCapitulationRegistry} from './bilingualRemount';
import {bumpFullPageQueueLayoutEpoch, clearFullPageQueueState, type FullPageQueueState} from './fullPageQueue';
import {invalidateFullPageRequestSessionForRoute, type FullPageRequestSessionState} from './requestSession';
import type {FullPageTranslationCacheEntry} from './translationRequest';
import type {FullPageLifecycleRetry} from './translationStability';

export interface FullPageRouteLifecycleSession extends FullPageRequestSessionState {
    active: boolean;
    translationSlotCache: Map<string, FullPageTranslationCacheEntry>;
    bilingualRemountCapitulations: ReturnType<typeof createBilingualRemountCapitulationRegistry>;
    lifecycleRetries: WeakMap<Node, FullPageLifecycleRetry>;
    unchangedCandidates: WeakMap<Node, FullPageLifecycleRetry>;
    activeDiscovery: {root: Node; steps: Generator<TranslationDiscoveryStep>} | null;
    dirtyRoots: Set<Node>;
    dirtyRootsBroadMode: boolean;
    broadRescanCooldowns: WeakMap<Node, number>;
    scheduled: Map<Node, unknown>;
    pending: Map<Node, unknown>;
    pendingMetadata: Map<Node, unknown>;
    candidateAnchors?: Map<Node, HTMLElement>;
    inFlightCandidates?: Map<Node, unknown>;
    surfaceScrollPositions?: WeakMap<EventTarget, number>;
    observedCandidates?: Map<HTMLElement, Map<Node, unknown>>;
    visibleCandidateAnchors?: WeakSet<HTMLElement>;
    candidateOwnerKeys?: Map<HTMLElement, Set<Node>>;
    observer?: Pick<IntersectionObserver, 'unobserve'>;
    statefulTargetsByAncestor?: Map<Element, Set<HTMLElement>>;
    statefulAttributeTimers?: Map<HTMLElement, {timer: number; boundaryTimer?: number}>;
    statefulAttributeRescanTargets?: WeakSet<HTMLElement>;
    pruneTimer?: number | null;
    pruneIterator?: Iterator<unknown> | null;
    pruneRequested?: boolean;
    modalDirty: boolean;
}

interface FullPageRouteRootHooks<TSession extends FullPageRouteLifecycleSession> {
    observe(session: TSession, root: Node): void;
    rescan(session: TSession, root: Node): void;
    unregisterDisconnectedTarget?(session: TSession, target: HTMLElement): void;
    publishProgress?(session: TSession): void;
}

/** 新路由只登记一个脏根；既有 discoverSteps 将分片发现开放 ShadowRoot 并挂载观察器。 */
export function resetFullPageRouteSession<TSession extends FullPageRouteLifecycleSession>(
    session: TSession | null,
    root: Node | null,
    hooks: FullPageRouteRootHooks<TSession>,
): void {
    if (!session?.active) return;
    session.bilingualRemountCapitulations = createBilingualRemountCapitulationRegistry();
    session.lifecycleRetries = new WeakMap();
    session.unchangedCandidates = new WeakMap();
    invalidateFullPageRequestSessionForRoute(session);
    session.activeDiscovery = null;
    session.dirtyRoots.clear();
    session.dirtyRootsBroadMode = false;
    session.broadRescanCooldowns = new WeakMap();
    session.scheduled.clear();
    if (session.candidateAnchors) clearFullPageQueueState(session as unknown as FullPageQueueState);
    else {
        session.pending.clear();
        session.pendingMetadata.clear();
    }
    bumpFullPageQueueLayoutEpoch(session);
    session.observedCandidates?.forEach((_, anchor) => session.observer?.unobserve(anchor));
    session.observedCandidates?.clear();
    if (session.visibleCandidateAnchors) session.visibleCandidateAnchors = new WeakSet();
    session.candidateOwnerKeys?.clear();
    if (session.statefulAttributeTimers) {
        for (const pending of session.statefulAttributeTimers.values()) {
            clearTimeout(pending.timer);
            if (pending.boundaryTimer !== undefined) clearTimeout(pending.boundaryTimer);
        }
        session.statefulAttributeTimers.clear();
    }
    if (session.statefulAttributeRescanTargets) session.statefulAttributeRescanTargets = new WeakSet();
    if (session.pruneTimer !== undefined && session.pruneTimer !== null) {
        clearTimeout(session.pruneTimer);
        session.pruneTimer = null;
    }
    if (session.pruneIterator !== undefined) session.pruneIterator = null;
    if (session.pruneRequested !== undefined) session.pruneRequested = false;
    session.inFlightCandidates?.clear();
    if (session.statefulTargetsByAncestor && hooks.unregisterDisconnectedTarget) {
        const disconnectedTargets = new Set<HTMLElement>();
        for (const targets of session.statefulTargetsByAncestor.values()) {
            for (const target of targets) {
                if (!target.isConnected) disconnectedTargets.add(target);
            }
        }
        disconnectedTargets.forEach((target) => hooks.unregisterDisconnectedTarget!(session, target));
    }
    session.modalDirty = true;
    hooks.publishProgress?.(session);
    // URL 可以改变站点适配规则；宿主复用原节点而未产生 mutation 时也需要重扫。
    if (!root) return;
    hooks.observe(session, root);
    hooks.rescan(session, root);
}
