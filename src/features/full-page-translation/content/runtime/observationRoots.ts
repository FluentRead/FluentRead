/**
 * @file src/features/full-page-translation/content/runtime/observationRoots.ts
 * 文件职责：维护全文翻译 MutationObserver 的活观察根登记、路由切换选项刷新以及已脱离文档候选的分片剪枝调度。
 * 主要内容：导出 observeFullPageRoot、refreshFullPageObservationRoots 与 createDisconnectedCandidatePruner，按阈值安全重连观察根并在每帧 4ms 预算内增量清理断连候选。
 * 模块边界：不直接解析 MutationRecord 或操作翻译状态机；依赖回调传入的 processMutations、forgetCandidate 与 refreshVisibilityBinding，避免与 runtime.ts 形成循环依赖。
 */
import {
    getCurrentTranslationCore,
    getTranslationCandidateKey,
    type TranslationCandidate,
} from '@/src/core/translation/public';
import {
    computePruneScheduleDelayMs,
    getCachedSiteMutationMetadata,
    isConnectedMutationRoot,
    shouldReconnectObservationRoots,
} from '../mutationObservation';
import type {FullPageSession} from '../fullPageSession';

const CANDIDATE_PRUNE_BUDGET_MS = 4;

export interface ObservationRootDeps {
    processMutations: (session: FullPageSession, mutations: readonly MutationRecord[]) => void;
    forgetCandidate: (session: FullPageSession, candidate: TranslationCandidate) => void;
    refreshVisibilityBinding: (session: FullPageSession, key: Node, candidate: TranslationCandidate) => void;
}

export function observeFullPageRoot(session: FullPageSession, root: Node): void {
    if (!isConnectedMutationRoot(root) || session.roots.has(root)) return;
    session.roots.add(root);
    session.modalDirty = true;
    session.mutationObserver.observe(root, getCachedSiteMutationMetadata(getCurrentTranslationCore(session.scope).adapters).observerOptions);
}

/** 路由切换刷新所有活树的属性依赖；卸载组件达到阈值后才断开旧 ShadowRoot，避免单次卸载触发全量重观察。 */
export function refreshFullPageObservationRoots(
    session: FullPageSession,
    processMutations: (session: FullPageSession, mutations: readonly MutationRecord[]) => void,
    refreshOptions = false,
): void {
    const totalRoots = session.roots.size;
    let removedCount = 0;
    for (const root of session.roots) {
        if (isConnectedMutationRoot(root)) continue;
        session.dirtyRoots.delete(root);
        if (session.activeDiscovery?.root === root) session.activeDiscovery = null;
        removedCount += 1;
    }
    if (!shouldReconnectObservationRoots(removedCount, totalRoots, refreshOptions)) return;
    if (removedCount > 0) session.roots.forEach(root => { if (!isConnectedMutationRoot(root)) session.roots.delete(root); });
    const pending = removedCount > 0 ? session.mutationObserver.takeRecords() : [];
    if (removedCount > 0) session.mutationObserver.disconnect();
    const options = getCachedSiteMutationMetadata(getCurrentTranslationCore(session.scope).adapters).observerOptions;
    session.roots.forEach(root => session.mutationObserver.observe(root, options));
    if (pending.length) processMutations(session, pending);
}

export function createDisconnectedCandidatePruner(deps: ObservationRootDeps) {
    const pruneLastRunAt = new WeakMap<FullPageSession, number>();

    const run = (session: FullPageSession): void => {
        session.pruneTimer = null;
        if (!session.active) return;
        const now = performance.now();
        if (!session.pruneIterator) {
            pruneLastRunAt.set(session, now);
            session.sameOriginIframes?.pruneDisconnected();
            session.pruneIterator = session.scheduled.values();
            session.pruneRequested = false;
            refreshFullPageObservationRoots(session, deps.processMutations);
        }
        while (session.pruneIterator) {
            const next = session.pruneIterator.next();
            if (next.done) {
                session.pruneIterator = null;
                if (session.pruneRequested && session.pruneTimer === null) {
                    const delay = computePruneScheduleDelayMs(pruneLastRunAt.get(session), performance.now());
                    session.pruneTimer = window.setTimeout(() => run(session), delay);
                }
                return;
            }
            const candidate = next.value;
            if (!candidate.element.isConnected || candidate.nodes?.some((node) => !node.isConnected)) {
                deps.forgetCandidate(session, candidate);
            } else {
                const key = getTranslationCandidateKey(candidate);
                const anchor = session.candidateAnchors.get(key);
                if (anchor && !anchor.isConnected) deps.refreshVisibilityBinding(session, key, candidate);
            }
            if (performance.now() - now >= CANDIDATE_PRUNE_BUDGET_MS) break;
        }
        if (session.pruneIterator && session.pruneTimer === null) {
            session.pruneTimer = window.setTimeout(() => run(session), 16);
        }
    };

    const schedule = (session: FullPageSession): void => {
        if (!session.active) return;
        session.pruneRequested = true;
        if (session.pruneTimer !== null || session.pruneIterator) return;
        const delay = computePruneScheduleDelayMs(pruneLastRunAt.get(session), performance.now());
        session.pruneTimer = window.setTimeout(() => run(session), delay);
    };

    return {run, schedule};
}
