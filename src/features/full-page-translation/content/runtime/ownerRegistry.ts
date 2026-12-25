/**
 * @file src/features/full-page-translation/content/runtime/ownerRegistry.ts
 * 文件职责：管理全文翻译会话中的有状态目标祖先索引、等价双语 owner 迁移登记与候选择优忘却辅助。
 * 主要内容：导出 unregisterSessionStatefulTarget、registerSessionStatefulTarget 与 transferEquivalentBilingualOwnersForSession，将状态机重挂回调与会话索引更新收口为纯编排模块。
 * 模块边界：不持有全局 fullPageSession 单例，也不发起翻译请求或操作观察器定时器；仅经传入的 session、进度发布回调与熔断注册表完成索引同步。
 */
import {getComposedParent} from '@/src/core/translation/public';
import {ensureTranslationTruncationLayout} from '../layout';
import {
    createBilingualRemountPreparationBatch,
    createRemovedTranslationOwnerResolver,
    transferEquivalentBilingualOwners as adoptEquivalentBilingualOwners,
    type BilingualRemountCapitulationRegistry,
    type RemovedTranslationOwnerResolver,
} from '../bilingualRemount';
import {transferEquivalentSyntheticBilingualSegments} from '../syntheticRemount';
import {getTranslationState} from '../state';
import {getTranslationInvocationIdentity} from '../translationRequest';
import {registerFullPageOutcomeTarget} from '../outcomeSession';
import {prepareTranslationStyleRoot} from '../styleRoots';
import type {FullPageSession} from '../fullPageSession';

export function unregisterSessionStatefulTarget(
    session: FullPageSession | undefined,
    target: HTMLElement,
    scheduleProgressPublish: (session: FullPageSession) => void,
    preserveOutcome = false,
): void {
    if (!session) return;
    if (!preserveOutcome) session.outcomes.update(target);
    const ancestors = session.statefulAncestorsByTarget.get(target);
    if (!ancestors) return;
    scheduleProgressPublish(session);
    session.statefulAncestorsByTarget.delete(target);
    for (const ancestor of ancestors) {
        const targets = session.statefulTargetsByAncestor.get(ancestor);
        targets?.delete(target);
        if (targets?.size === 0) session.statefulTargetsByAncestor.delete(ancestor);
    }
}

export function registerSessionStatefulTarget(
    session: FullPageSession | undefined,
    candidateOwner: HTMLElement,
    target: HTMLElement,
    scheduleProgressPublish: (session: FullPageSession) => void,
): void {
    prepareTranslationStyleRoot(target);
    if (!session?.active) return;
    const existing = session.statefulAncestorsByTarget.get(target);
    const ancestors: Element[] = [];
    let sameChain = Boolean(existing);
    for (let current: Element | null = candidateOwner, depth = 0; current && depth < 512; current = getComposedParent(current), depth += 1) {
        if (sameChain && existing![depth] !== current) sameChain = false;
        ancestors.push(current);
    }
    if (sameChain && existing!.length === ancestors.length) {
        registerFullPageOutcomeTarget(session, target, getTranslationInvocationIdentity(session.translationConfig));
        return;
    }
    unregisterSessionStatefulTarget(session, target, scheduleProgressPublish, true);
    for (const ancestor of ancestors) {
        let targets = session.statefulTargetsByAncestor.get(ancestor);
        if (!targets) session.statefulTargetsByAncestor.set(ancestor, targets = new Set());
        targets.add(target);
    }
    session.statefulAncestorsByTarget.set(target, ancestors);
    registerFullPageOutcomeTarget(session, target, getTranslationInvocationIdentity(session.translationConfig));
    scheduleProgressPublish(session);
}

export function transferEquivalentBilingualOwnersForSession(
    session: FullPageSession | undefined,
    mutations: readonly MutationRecord[],
    hoverCapitulations: BilingualRemountCapitulationRegistry,
    scheduleProgressPublish: (session: FullPageSession) => void,
    removeScheduledForStateTarget: (session: FullPageSession, target: HTMLElement) => void,
): RemovedTranslationOwnerResolver {
    const resolveRemovedOwners = createRemovedTranslationOwnerResolver();
    const sessionIdentity = session ? getTranslationInvocationIdentity(session.translationConfig) : undefined;
    const synthetic = transferEquivalentSyntheticBilingualSegments(
        mutations, ensureTranslationTruncationLayout, resolveRemovedOwners);
    synthetic.transfers.forEach(({owner, previousHost, replacementHost}) => {
        if (!session) return;
        unregisterSessionStatefulTarget(session, owner, scheduleProgressPublish);
        registerSessionStatefulTarget(session, replacementHost, owner, scheduleProgressPublish);
        removeScheduledForStateTarget(session, previousHost);
    });
    synthetic.capitulations.forEach(({owner, state, boundary}) => {
        (session && state.translationInvocationIdentity === sessionIdentity
            ? session.bilingualRemountCapitulations : hoverCapitulations)
            .remember(boundary, owner, state);
    });
    const result = adoptEquivalentBilingualOwners(mutations, createBilingualRemountPreparationBatch(), resolveRemovedOwners);
    result.transfers.forEach(({previousOwner, replacementOwner}) => {
        if (!session) return;
        unregisterSessionStatefulTarget(session, previousOwner, scheduleProgressPublish);
        removeScheduledForStateTarget(session, previousOwner);
        if (getTranslationState(replacementOwner)?.translationInvocationIdentity === sessionIdentity) {
            registerSessionStatefulTarget(session, replacementOwner, replacementOwner, scheduleProgressPublish);
        }
    });
    result.capitulations.forEach(({previousOwner, replacementOwner, boundary}) => {
        const state = getTranslationState(previousOwner);
        if (state) {
            (session && state.translationInvocationIdentity === sessionIdentity
                ? session.bilingualRemountCapitulations : hoverCapitulations)
                .remember(boundary, replacementOwner, state);
        }
    });
    return resolveRemovedOwners;
}
