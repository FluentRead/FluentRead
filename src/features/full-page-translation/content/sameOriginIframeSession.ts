/**
 * @file src/features/full-page-translation/content/sameOriginIframeSession.ts
 * 文件职责：封装全文翻译会话与可见同源 iframe 之间的观察器选择、子文档卸载清理及站点禁用判定，保持 runtime.ts 精简。
 * 主要内容：导出 getCandidateIntersectionObserver、unmountIframeDocument 与 attachSameOriginIframesToSession。
 * 模块边界：不持有模块级单例，通过显式端口接收会话回调与站点配置读取函数。
 */
import {getOpenShadowRoots} from '@/src/core/translation/public';
import {isExtensionDisabledOnSite, isSameOriginIframeDisabledOnSite} from '@/src/core/site-rules/domain';
import {FULL_PAGE_PREFETCH_MARGIN_PX} from './fullPagePriority';
import {bumpFullPageQueueLayoutEpoch, queueFullPageCandidate, removeFullPagePending} from './fullPageQueue';
import type {FullPageSession} from './fullPageSession';
import {clearOrphanedTranslationArtifacts} from './orphanArtifacts';
import {candidateLifecycleSource, removeCandidateObservation} from './runtimeMutationOwnership';
import {createSameOriginIframeCoordinator} from './sameOriginIframes';
import {getTranslationState, restoreTranslation} from './state';
import {attachTranslationDocumentStyles} from './styleRoots';

export interface SameOriginIframeSessionPorts {
    readonly session: FullPageSession;
    readonly isCurrentSession: () => boolean;
    readonly isDisabledOnTopPage: () => boolean;
    readonly onIntersection: IntersectionObserverCallback;
    readonly observeRoot: (root: Node) => void;
    readonly enqueueRescan: (root: Node) => void;
    readonly forgetCandidate: (candidate: import('@/src/core/translation/public').TranslationCandidate) => void;
    readonly unregisterTarget: (target: HTMLElement) => void;
    readonly publishProgress: () => void;
}

export function isSameOriginIframeBlockedOnUrl(
    href: string,
    disabledExtensionDomains: unknown,
    sameOriginIframeDisabledDomains: unknown,
): boolean {
    return isExtensionDisabledOnSite(href, disabledExtensionDomains)
        || isSameOriginIframeDisabledOnSite(href, sameOriginIframeDisabledDomains);
}

export function handleFullPageCandidateIntersection(
    session: FullPageSession,
    entries: IntersectionObserverEntry[],
    isCurrentSession: () => boolean,
    publishProgress: () => void,
    scheduleDrain: () => void,
): void {
    if (!session.active || !isCurrentSession()) return;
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
    publishProgress();
    scheduleDrain();
}

/** 为跨文档锚点惰性创建所属 iframe 视口的 IntersectionObserver，顶层锚点直接复用 session.observer。 */
export function getCandidateIntersectionObserver(
    session: FullPageSession,
    anchor: HTMLElement,
    onIntersection: IntersectionObserverCallback,
): IntersectionObserver {
    const ownerDoc = anchor.ownerDocument;
    if (!ownerDoc || ownerDoc === document) return session.observer;
    const existing = session.iframeObservers.get(ownerDoc);
    if (existing) return existing;
    const prefetchMargin = session.translationConfig.service === 'localTranslation' ? 160 : FULL_PAGE_PREFETCH_MARGIN_PX;
    const ObserverCtor = ownerDoc.defaultView?.IntersectionObserver ?? IntersectionObserver;
    const docObserver = new ObserverCtor(onIntersection, {
        root: null,
        rootMargin: `${prefetchMargin}px 0px`,
        threshold: 0.01,
    });
    session.iframeObservers.set(ownerDoc, docObserver);
    return docObserver;
}

/** 在 iframe 导航、失格或移除时彻底清理所属观察器、候选、状态目标与可选残余译文产物。 */
export function unmountIframeDocument(
    ports: SameOriginIframeSessionPorts,
    doc: Document,
    restore: boolean,
): void {
    const {session} = ports;
    const docObserver = session.iframeObservers.get(doc);
    if (docObserver) {
        docObserver.disconnect();
        session.iframeObservers.delete(doc);
    }
    for (const root of Array.from(session.roots)) {
        if (root === doc || root.ownerDocument === doc) session.roots.delete(root);
    }
    for (const root of Array.from(session.dirtyRoots)) {
        if (root === doc || root.ownerDocument === doc) session.dirtyRoots.delete(root);
    }
    if (session.activeDiscovery && (session.activeDiscovery.root === doc || session.activeDiscovery.root.ownerDocument === doc)) {
        session.activeDiscovery = null;
    }
    for (const candidate of Array.from(session.scheduled.values())) {
        if (candidate.element.ownerDocument === doc) ports.forgetCandidate(candidate);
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
            ports.unregisterTarget(target);
            if (restore && getTranslationState(target)) restoreTranslation(target);
        }
    }
    if (restore && doc.documentElement) {
        clearOrphanedTranslationArtifacts(doc.documentElement);
        for (const shadowRoot of getOpenShadowRoots(doc.documentElement)) {
            clearOrphanedTranslationArtifacts(shadowRoot);
        }
    }
    ports.publishProgress();
}

/** 在顶层页面且未命中站点禁用名单时为全文会话挂载同源 iframe 懒观察协调器。 */
export function attachSameOriginIframesToSession(
    ports: SameOriginIframeSessionPorts,
    topRoot: HTMLElement,
): void {
    if (window.top !== window || ports.isDisabledOnTopPage()) return;
    const {session} = ports;
    const prefetchMarginPx = session.translationConfig.service === 'localTranslation' ? 160 : FULL_PAGE_PREFETCH_MARGIN_PX;
    session.sameOriginIframes = createSameOriginIframeCoordinator({
        topDocument: document,
        topUrl: () => window.location.href,
        prefetchMarginPx,
        eager: session.translationMode === 'all',
        isActive: () => session.active && ports.isCurrentSession(),
        isSiteDisabled: ports.isDisabledOnTopPage,
        observeRoot: (frameRoot) => {
            ports.observeRoot(frameRoot);
            for (const shadowRoot of getOpenShadowRoots(frameRoot)) ports.observeRoot(shadowRoot);
        },
        enqueueRescan: ports.enqueueRescan,
        attachStyles: attachTranslationDocumentStyles,
        onDocumentUnmounted: (doc, restore) => unmountIframeDocument(ports, doc, restore),
    });
    session.sameOriginIframes.observeContainer(topRoot);
}
