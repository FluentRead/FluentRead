/**
 * @file src/features/full-page-translation/content/runtimeDiagnostics.ts
 *
 * 文件职责：管理全文翻译会话的内容发现标记、失败诊断记录及防抖微任务进度与工具栏状态发布。
 * 主要内容：提供 createFullPageDiagnosticTracker 维护每个 FullPageSession 的发现与失败诊断映射，以及 scheduleFullPageProgressPublish 统一发布弹窗优先进度、失败计数和工具栏状态。
 * 模块边界：仅协调全文翻译会话的只读摘要与进度通知，不执行 DOM 翻译、不触发网络请求，也不持有全局会话单例。
 */

import {
    classifyTranslationSkipReason,
    shouldSkipChineseTargetParagraph,
    type TranslationSkipReason,
} from '@/src/core/language/detect';
import {diagnoseFailure, getDiagnosticText, type Diagnostic} from '@/src/services/diagnostics';
import {config, requestConfigPatch} from '@/src/services/config/store';
import {updateFullPageTranslationProgress} from '@/src/features/full-page-translation/progress';
import {
    dismissPageNotice,
    dismissSameLanguageNotice,
    notifySameLanguageSkipped,
    resetSameLanguageNoticeCooldowns,
    showPageNotice,
} from '@/src/features/page-notice/public';
import {countFullPageTranslationWork, resolveTranslationToolbarStatus} from '../toolbarStatus';
import {syncModalTranslationHint} from '../ui/modalProgressHint';
import {classifyFullPageFailureReason, resolveFullPageFallbackService} from './failureRecovery';
import type {FullPageSession} from './fullPageSession';
import {isWithinTranslationModal} from './modalPriority';
import {clearParagraphDiagnosis, recordParagraphVerdict, type ParagraphVerdict} from './paragraphDiagnosis';
import {getFullPageModalOutcomePhases, getFullPageOutcomeSummary} from './outcomeSession';
import {getTranslationState, type TranslationState} from './state';
import {
    getFullPageTranslationDiagnostic,
    notifyFullPageTranslationDiagnostic,
    notifyTranslationToolbarStatus,
} from './stateNotification';
import {getTranslationInvocationIdentity} from './translationRequest';
import {allowsPageSourceLanguage, type FullPageTranslationConfigSnapshot} from './translationConfigSnapshot';

export interface FullPageFailureDiagnostic {
    diagnostic: Diagnostic;
    state: TranslationState;
    retryAt?: number;
}

export interface FullPageDiagnosticTrackerOptions {
    onSwitchTargetLanguage?: (session: FullPageSession, nextTargetLanguage: string) => void | Promise<void>;
    onOpenSettings?: () => void | Promise<void>;
}

export interface SyncSameLanguageContext {
    hasUnsettledWork?: boolean;
    hasModalScope?: boolean;
}

export interface FullPageDiagnosticTracker {
    markDiscovered(session: FullPageSession): void;
    recordFailure(session: FullPageSession, node: HTMLElement, failure: FullPageFailureDiagnostic): void;
    syncFailure(session: FullPageSession, isCurrentSession: (session: FullPageSession) => boolean): void;
    syncSameLanguage(
        session: FullPageSession,
        isCurrentSession: (session: FullPageSession) => boolean,
        busy: boolean,
        completed: number,
        failed: number,
        context?: SyncSameLanguageContext,
    ): void;
    resetManualAttemptStreak(): void;
    getLatestFailure(session: FullPageSession): FullPageFailureDiagnostic | undefined;
    clearSession(session: FullPageSession): void;
    notifyNoContentIfEmpty(session: FullPageSession): void;
}

export const FULL_PAGE_NO_CONTENT_NOTICE_KEY = 'full-page-no-content';
const FULL_PAGE_NO_CONTENT_NOTICE_DURATION_MS = 4500;
const FULL_PAGE_SAME_LANGUAGE_NOTICE_DURATION_MS = 4000;
const SAME_LANGUAGE_MANUAL_ATTEMPT_WINDOW_MS = 30_000;
const SAME_LANGUAGE_MANUAL_ATTEMPT_THRESHOLD = 2;
const EXISTING_TRANSLATION_CONTENT_SELECTOR = [
    '.fluent-read-bilingual-content',
    '.fluent-read-single-slot[data-fr-translation-owned="true"]',
    '[data-fluent-read-ui="image-translation-bitmap"]',
    '[data-fluent-read-ui="image-translation"][data-fr-has-translated-images="true"]',
].join(', ');
const HOVER_SAME_LANGUAGE_ATTEMPT_THRESHOLD = 3;
const HOVER_SAME_LANGUAGE_ATTEMPT_WINDOW_MS = 15_000;
const HOVER_SAME_LANGUAGE_NOTICE_DURATION_MS = 3200;
const HOVER_SAME_LANGUAGE_SINGLE_COOLDOWN_MS = 15_000;
const HOVER_SAME_LANGUAGE_CONTINUOUS_COOLDOWN_MS = 20_000;

let hoverSameLanguageAttempt: {pageKey: string; count: number; lastAttemptAt: number} | null = null;

function getCurrentSameLanguagePageIdentity(): string {
    const loc = globalThis.location;
    return loc ? `${loc.origin}${loc.pathname}${loc.search}` : 'default';
}

function hasExistingTranslatedContent(
    session: FullPageSession,
    completed: number,
    sameTargetCount: number,
    excludedCount: number,
): boolean {
    if (completed > 0 || session.hasEverTranslated) return true;
    for (const targets of session.statefulTargetsByAncestor.values()) {
        for (const target of targets) {
            if (target.isConnected && getTranslationState(target)?.phase === 'translated') {
                return true;
            }
        }
    }
    return (sameTargetCount > 0 || excludedCount > 0)
        && typeof document !== 'undefined'
        && document.querySelector(EXISTING_TRANSLATION_CONTENT_SELECTOR) !== null;
}

export type TranslationUnchangedSkipReason =
    | TranslationSkipReason
    | 'source-language-filtered'
    | 'stability'
    | 'provider-unchanged';

export function resolveTranslationUnchangedSkipReason(
    text: string,
    targetLanguage: string,
    excludedLanguages?: readonly string[],
    sourceFilter?: Pick<FullPageTranslationConfigSnapshot, 'sourceLanguage' | 'sourceLanguageOnly'>,
): TranslationSkipReason | 'source-language-filtered' | null {
    if (sourceFilter && !allowsPageSourceLanguage(sourceFilter, text)) return 'source-language-filtered';
    return classifyTranslationSkipReason(text, targetLanguage, excludedLanguages)
        ?? (shouldSkipChineseTargetParagraph(text, targetLanguage) ? 'same-target' : null);
}

const SKIP_REASON_VERDICTS: ReadonlyMap<string, ParagraphVerdict> = new Map([
    ['same-target', 'sameTarget'],
    ['excluded-language', 'excludedLanguage'],
    ['empty', 'noProse'],
]);

/** 把段落终态映射为判定登记表的枚举；过渡态（stale / empty / owned 等）不属于终态，返回 null。 */
export function resolveParagraphVerdict(outcome: {status: string; skipReason?: string}): ParagraphVerdict | null {
    if (outcome.status === 'committed') return 'translated';
    if (outcome.status === 'failed') return 'error';
    if (outcome.status !== 'unchanged') return null;
    return SKIP_REASON_VERDICTS.get(outcome.skipReason ?? '') ?? 'unchanged';
}

/** 全文翻译每个候选段落到达终态时登记一次弱引用判定，供自助诊断回答“为什么没翻译”。 */
export function recordFullPageParagraphOutcome(element: Node, outcome: {status: string; skipReason?: string}): void {
    const verdict = resolveParagraphVerdict(outcome);
    if (verdict) recordParagraphVerdict(element, verdict);
}

export async function persistTargetLanguagePatch(nextTargetLanguage: string): Promise<void> {
    const send = typeof browser !== 'undefined' && typeof browser.runtime?.sendMessage === 'function'
        ? browser.runtime.sendMessage.bind(browser.runtime) : undefined;
    await requestConfigPatch({to: nextTargetLanguage}, send);
}

export function openTranslationSettingsPage(): void {
    try {
        if (typeof browser === 'undefined' || typeof browser.runtime?.sendMessage !== 'function') return;
        void Promise.resolve(browser.runtime.sendMessage({type: 'openOptionsPage'})).catch(() => undefined);
    } catch { /* 扩展上下文失效时不影响页面。 */ }
}

function recordHoverSameLanguageAttempt(): number {
    const now = Date.now();
    const pageKey = getCurrentSameLanguagePageIdentity();
    if (
        !hoverSameLanguageAttempt
        || hoverSameLanguageAttempt.pageKey !== pageKey
        || now - hoverSameLanguageAttempt.lastAttemptAt > HOVER_SAME_LANGUAGE_ATTEMPT_WINDOW_MS
    ) {
        hoverSameLanguageAttempt = {pageKey, count: 1, lastAttemptAt: now};
        return 1;
    }
    hoverSameLanguageAttempt = {
        pageKey,
        count: hoverSameLanguageAttempt.count + 1,
        lastAttemptAt: now,
    };
    return hoverSameLanguageAttempt.count;
}

export function dismissHoverSameLanguageNotice(): void {
    hoverSameLanguageAttempt = null;
    dismissSameLanguageNotice('hover');
}

export function resetSameLanguageNoticeState(): void {
    hoverSameLanguageAttempt = null;
    resetSameLanguageNoticeCooldowns();
    dismissSameLanguageNotice('hover');
}

export function notifyHoverSameLanguageSkipped(options: {
    reason: 'same-target' | 'excluded-language';
    targetLanguage: string;
    continuous: boolean;
    onSwitchTargetLanguage: (nextTargetLanguage: string) => void | Promise<void>;
    onOpenSettings?: () => void | Promise<void>;
}): void {
    if (typeof window !== 'undefined' && window.top && window.top !== window) return;
    if (recordHoverSameLanguageAttempt() < HOVER_SAME_LANGUAGE_ATTEMPT_THRESHOLD) return;
    if (notifySameLanguageSkipped({
        scene: 'hover',
        reason: options.reason,
        targetLanguage: options.targetLanguage,
        uiLanguage: config.uiLanguage,
        durationMs: HOVER_SAME_LANGUAGE_NOTICE_DURATION_MS,
        cooldownMs: options.continuous
            ? HOVER_SAME_LANGUAGE_CONTINUOUS_COOLDOWN_MS
            : HOVER_SAME_LANGUAGE_SINGLE_COOLDOWN_MS,
        onSwitchTargetLanguage: options.onSwitchTargetLanguage,
        onOpenSettings: options.onOpenSettings ?? openTranslationSettingsPage,
    })) {
        hoverSameLanguageAttempt = null;
    }
}

export function createFullPageDiagnosticTracker(
    options: FullPageDiagnosticTrackerOptions = {},
): FullPageDiagnosticTracker {
    // 只记录当前路由是否真实发现过候选；目标语言预检和离屏调度均不能把正文误判为空。
    const sessionsWithDiscoveredContent = new WeakSet<FullPageSession>();
    const sessionsNotifiedNoContentNotice = new WeakSet<FullPageSession>();
    const sessionFailureDiagnostics = new WeakMap<FullPageSession, Map<HTMLElement, FullPageFailureDiagnostic>>();
    const sessionPublishedFailureDiagnostic = new WeakMap<FullPageSession, FullPageFailureDiagnostic>();
    let manualSameLanguageAttempt: {pageKey: string; count: number; lastAttemptAt: number} | null = null;

    const resetManualAttemptStreak = () => {
        manualSameLanguageAttempt = null;
    };

    const recordManualSameLanguageAttempt = (): number => {
        const now = Date.now();
        const pageKey = getCurrentSameLanguagePageIdentity();
        if (
            !manualSameLanguageAttempt
            || manualSameLanguageAttempt.pageKey !== pageKey
            || now - manualSameLanguageAttempt.lastAttemptAt > SAME_LANGUAGE_MANUAL_ATTEMPT_WINDOW_MS
        ) {
            manualSameLanguageAttempt = {pageKey, count: 1, lastAttemptAt: now};
            return 1;
        }
        manualSameLanguageAttempt = {
            pageKey,
            count: manualSameLanguageAttempt.count + 1,
            lastAttemptAt: now,
        };
        return manualSameLanguageAttempt.count;
    };

    return {
        markDiscovered(session) {
            sessionsWithDiscoveredContent.add(session);
            if (sessionsNotifiedNoContentNotice.delete(session)) {
                dismissPageNotice(FULL_PAGE_NO_CONTENT_NOTICE_KEY);
            }
        },
        recordFailure(session, node, failure) {
            const failures = sessionFailureDiagnostics.get(session) ?? new Map();
            failures.delete(node);
            failures.set(node, failure);
            sessionFailureDiagnostics.set(session, failures);
        },
        /** 按仍真实失败的 owner 保留最近分类；其他段成功、最后失败恢复或局部取消均不误用旧错误。 */
        syncFailure(session, isCurrentSession) {
            const failures = sessionFailureDiagnostics.get(session);
            if (!failures || !isCurrentSession(session) || !session.active) return;
            let latest: FullPageFailureDiagnostic | undefined;
            for (const [node, failure] of failures) {
                if (!node.isConnected || getTranslationState(node) !== failure.state || failure.state.phase !== 'error') {
                    failures.delete(node);
                } else {
                    latest = failure;
                }
            }
            if (!latest) {
                sessionFailureDiagnostics.delete(session);
                sessionPublishedFailureDiagnostic.delete(session);
                notifyFullPageTranslationDiagnostic(undefined);
                return;
            }
            if (sessionPublishedFailureDiagnostic.get(session) === latest) return;
            sessionPublishedFailureDiagnostic.set(session, latest);
            const {retryAfterMs: _originalWait, ...diagnostic} = latest.diagnostic;
            const remaining = Math.max(0, (latest.retryAt ?? 0) - Date.now());
            notifyFullPageTranslationDiagnostic({...diagnostic, ...(remaining > 0 ? {retryAfterMs: remaining} : {})});
        },
        syncSameLanguage(session, isCurrentSession, busy, completed, failed, context) {
            if (!isCurrentSession(session) || !session.active) return;
            const sameTargetCount = session.sameTargetSkippedCount;
            const excludedCount = session.excludedLanguageSkippedCount;
            if (hasExistingTranslatedContent(session, completed, sameTargetCount, excludedCount)) {
                if (completed > 0) session.hasEverTranslated = true;
                if (getFullPageTranslationDiagnostic()?.code === 'same-target-language') {
                    notifyFullPageTranslationDiagnostic(undefined);
                }
                dismissSameLanguageNotice('full-page');
                resetManualAttemptStreak();
                return;
            }
            const hasUnsettledWork = Boolean(context?.hasUnsettledWork)
                || session.scheduled.size > 0
                || session.observedCandidates.size > 0
                || session.activeDiscovery != null
                || session.dirtyRoots.size > 0
                || session.flushTimer != null
                || session.mutationFlushTimer != null;
            const hasModalScope = Boolean(context?.hasModalScope || session.modal);
            if (!session.initialRootDiscoveryDone || busy || hasUnsettledWork || hasModalScope || failed > 0) return;
            if (sameTargetCount <= 0 && excludedCount <= 0) return;
            if (getFullPageTranslationDiagnostic()?.code !== 'same-target-language') {
                notifyFullPageTranslationDiagnostic(diagnoseFailure(undefined, {reason: 'same-target-language'}));
            }
            if (session.automatic || session.routeDriven || session.notifiedSameLanguage) return;
            if (typeof window !== 'undefined' && window.top && window.top !== window) return;
            if (session.recordedSameLanguageAttempt) return;
            session.recordedSameLanguageAttempt = true;
            const attemptCount = recordManualSameLanguageAttempt();
            if (attemptCount < SAME_LANGUAGE_MANUAL_ATTEMPT_THRESHOLD) return;
            session.notifiedSameLanguage = true;
            notifySameLanguageSkipped({
                scene: 'full-page',
                reason: sameTargetCount > 0 ? 'same-target' : 'excluded-language',
                targetLanguage: session.translationConfig.targetLanguage,
                uiLanguage: config.uiLanguage,
                signal: session.shadowEventController?.signal,
                durationMs: FULL_PAGE_SAME_LANGUAGE_NOTICE_DURATION_MS,
                bypassCooldown: false,
                ...(options.onSwitchTargetLanguage ? {
                    onSwitchTargetLanguage: (nextTargetLanguage) => options.onSwitchTargetLanguage!(session, nextTargetLanguage),
                } : {}),
                onOpenSettings: options.onOpenSettings ?? openTranslationSettingsPage,
            });
        },
        resetManualAttemptStreak,
        getLatestFailure(session) {
            return sessionPublishedFailureDiagnostic.get(session);
        },
        clearSession(session) {
            sessionsWithDiscoveredContent.delete(session);
            sessionFailureDiagnostics.delete(session);
            sessionPublishedFailureDiagnostic.delete(session);
            clearParagraphDiagnosis();
            session.initialRootDiscoveryDone = false;
            session.sameTargetSkippedCount = 0;
            session.excludedLanguageSkippedCount = 0;
            session.notifiedSameLanguage = false;
            session.hasEverTranslated = false;
            session.recordedSameLanguageAttempt = false;
            if (sessionsNotifiedNoContentNotice.delete(session)) {
                dismissPageNotice(FULL_PAGE_NO_CONTENT_NOTICE_KEY);
            }
            if (getFullPageTranslationDiagnostic()?.code === 'same-target-language') {
                notifyFullPageTranslationDiagnostic(undefined);
            }
            dismissSameLanguageNotice('full-page');
        },
        notifyNoContentIfEmpty(session) {
            if (sessionsWithDiscoveredContent.has(session) ||
                session.statefulTargetsByAncestor.size > 0 ||
                session.pending.size > 0 ||
                session.inFlightCandidates.size > 0) return;
            notifyFullPageTranslationDiagnostic(diagnoseFailure(undefined, {reason: 'no-content'}));
            if (session.automatic || sessionsNotifiedNoContentNotice.has(session)) return;
            if (typeof window !== 'undefined' && window.top && window.top !== window) return;
            sessionsNotifiedNoContentNotice.add(session);
            const copy = getDiagnosticText({code: 'no-content'}, config.uiLanguage);
            showPageNotice(`${copy.title} · ${copy.detail}`, 'error', {
                key: FULL_PAGE_NO_CONTENT_NOTICE_KEY,
                signal: session.shadowEventController.signal,
                durationMs: FULL_PAGE_NO_CONTENT_NOTICE_DURATION_MS,
            });
        },
    };
}

export function scheduleFullPageProgressPublish(
    session: FullPageSession,
    isCurrentSession: (session: FullPageSession) => boolean,
    diagnostics: FullPageDiagnosticTracker,
): void {
    if (!session.active || session.progressPublishScheduled) return;
    session.progressPublishScheduled = true;
    queueMicrotask(() => {
        session.progressPublishScheduled = false;
        if (!session.active || !isCurrentSession(session)) return;

        const modal = session.modal;
        const eligible = (node: Node) => !modal || isWithinTranslationModal(modal, node);
        let scheduled = session.scheduled;
        let pending = session.pending.size;
        if (modal) {
            scheduled = new Map();
            for (const [key, candidate] of session.scheduled) {
                if (eligible(candidate.element)) scheduled.set(key, candidate);
            }
            pending = 0;
            for (const candidate of session.pending.values()) {
                if (eligible(candidate.element)) pending += 1;
            }
        }
        const work = countFullPageTranslationWork(session.inFlightCandidates, scheduled, pending);
        const deferred = session.scheduled.size - scheduled.size;
        const busy = work.running > 0 || work.queued > 0;
        const outcomes = getFullPageOutcomeSummary(session);
        const sameLanguageBusy = busy || outcomes.loading > 0;
        const hasUnsettledWork = work.offscreen > 0
            || session.scheduled.size > 0
            || session.observedCandidates.size > 0
            || session.activeDiscovery !== null
            || session.dirtyRoots.size > 0
            || session.flushTimer !== null
            || session.mutationFlushTimer !== null;
        const hasModalScope = Boolean(session.modal);
        diagnostics.syncFailure(session, isCurrentSession);
        diagnostics.syncSameLanguage(session, isCurrentSession, sameLanguageBusy, outcomes.completed, outcomes.failed, {
            hasUnsettledWork,
            hasModalScope,
        });
        if (outcomes.failed === 0 && !busy) session.failedServices.clear();
        const latestFailure = outcomes.failed > 0 ? diagnostics.getLatestFailure(session) : undefined;
        const failureReason = outcomes.failed > 0
            ? (classifyFullPageFailureReason(latestFailure?.diagnostic) ?? 'unknown')
            : null;
        const fallbackService = outcomes.failed > 0
            ? (resolveFullPageFallbackService(
                config,
                new Set([session.translationConfig.service, ...session.failedServices]),
                latestFailure?.diagnostic.code,
            ) ?? null)
            : null;
        // 普通页面直接用增量摘要；弹窗仅惰性检查其内部目标，不预先分配整页数组。
        const status = resolveTranslationToolbarStatus(busy, !modal ? outcomes.phases : getFullPageModalOutcomePhases(
            session,
            session.statefulTargetsByAncestor.get(document.documentElement) ?? [],
            getTranslationInvocationIdentity(session.translationConfig),
        ));
        notifyTranslationToolbarStatus(session.modal && status === 'translated' ? 'idle' : status);
        const modalPhase = session.modal ? busy ? 'translating' : 'waiting' : 'none';
        syncModalTranslationHint(session.modal, modalPhase, config.translationProgressPanelEnabled === true);
        updateFullPageTranslationProgress(session.progressSessionId, {
            ...work,
            deferred,
            modalPhase,
            completed: outcomes.completed,
            failed: outcomes.failed,
            retryable: outcomes.retryable,
            failureReason,
            fallbackService,
        });
    });
}
