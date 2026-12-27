/**
 * @file src/features/full-page-translation/content/runtime/candidateRenderer.ts
 * 文件职责：负责单条翻译候选的结果提交、失败重试提示渲染以及失效尝试的清理与锚点保护。
 * 主要内容：导出 discardStaleAttempt、markFailedTranslation 与 renderTranslation，通过显式依赖注入完成双语骨架纯读准备、批内写入提交、实时文本槽写回、个人校订登记与诊断统计上报。
 * 模块边界：不拥有全局 fullPageSession、观察器或调度队列，所有会话级回调均经 deps 注入，避免与 runtime.ts 形成循环依赖。
 */
import {diagnoseFailure} from '@/src/services/diagnostics';
import {
    createTranslationSourceSnapshot,
    getCurrentTranslationCore,
    getTranslationCandidateKey,
    type InlineCodePacket,
    type TranslationCandidate,
} from '@/src/core/translation/public';
import {hasDistinctTargetTranslation as hasDistinctTranslation} from '@/src/core/translation/targetResult';
import {config} from '@/src/services/config/store';
import {insertFailedTip} from '@/src/features/full-page-translation/ui/translationIndicators';
import {
    appendBilingualTranslation,
    isNativeBilingualAppender,
    populateBilingualSnapshotClone,
    prepareBilingualTranslationContent,
    runAfterBilingualRenderCommit,
    withBilingualRenderCommitBatch,
    type BilingualTranslationRenderOptions,
} from '../renderer';
import {renderLiveTextResult} from '../liveTextRender';
import {
    reconcileTightBilingualClip,
    resolveCurrentSiteTranslationDisplay,
    syncTranslationDisplayMode,
} from '../displayMode';
import {
    beginTranslation,
    createBilingualTranslationReplay,
    discardTranslation,
    getTranslationState,
    markTranslationComplete,
    markTranslationError,
    setBilingualContent,
    setRenderedStyleAttribute,
    setRetryWrapper,
    type TranslationState,
} from '../state';
import {
    getTranslationInvocationIdentity,
    waitForCaller,
    type FullPageTranslationConfigSnapshot,
    type FullPageTranslationSessionCache,
} from '../translationRequest';
import {runInFullPageCommitBatch, withFullPageViewportAnchor} from '../viewportStability';
import {queueFullPageFailedCandidate} from '../fullPageQueue';
import {
    createAcceptedUnchangedCompletion,
    getCurrentTranslationStateTextNodes,
    getTranslationStateProtectionBoundary,
    getTranslationTextProtectionOptions,
    isTranslationCandidateCurrent as candidateIsCurrent,
    isTranslationStateSourceCurrent as attemptSourceIsCurrent,
    withCoreReadCache,
    type AcceptedUnchangedCompletion,
} from '../translationStability';
import type {TranslationResult} from '../liveTextTranslation';
import {invalidateSessionDiscoveryReadCache} from '../visibilityAnchor';
import {personalCorrectionIsCurrent, registerPersonalCorrectionResult} from '../personalCorrections';
import type {FullPageSession} from '../fullPageSession';
import {
    resolveTranslationUnchangedSkipReason,
    type TranslationUnchangedSkipReason,
} from '../runtimeDiagnostics';
import {styles} from '@/src/core/config/constants';

export type TranslationTargetOutcome =
    | {status: "committed" | "failed" | "owned"}
    | {status: "unchanged"; source: string; attemptNode?: HTMLElement; completion?: AcceptedUnchangedCompletion; skipReason?: TranslationUnchangedSkipReason}
    | {
        status: "stale" | "not-current" | "empty";
        retryRoot?: Node;
        /** 尝试 owner，用于在较新的 generation 接管后拒绝旧重试。 */
        attemptNode?: HTMLElement;
        /** 仅在未取消的悬浮请求确认 owner 已脱离时允许受限重挂重试。 */
        detachedHoverAttempt?: boolean;
    };

export interface CandidateRendererDeps {
    getFullPageSession: () => FullPageSession | null;
    recordFailure: (session: FullPageSession, node: HTMLElement, entry: {diagnostic: ReturnType<typeof diagnoseFailure>; state: TranslationState; retryAt?: number}) => void;
    scheduleProgressPublish: (session: FullPageSession) => void;
    scheduleDrain: (session: FullPageSession) => void;
    translateTarget: (
        candidate: TranslationCandidate,
        displayMode: "bilingual" | "single",
        slide: boolean,
        owner?: FullPageSession,
        translationConfigOverride?: FullPageTranslationConfigSnapshot,
        forceFailedRequest?: boolean,
    ) => Promise<TranslationTargetOutcome>;
}

export function discardStaleAttempt(
    node: HTMLElement,
    state: TranslationState,
): Node | undefined {
    const rescanRoot = state.syntheticSegment ? node.parentElement : node;
    if (getTranslationState(node) === state) {
        withFullPageViewportAnchor(() => discardTranslation(node, state), [node]);
    }
    return rescanRoot?.isConnected ? rescanRoot : undefined;
}

export function markFailedTranslation(
    deps: CandidateRendererDeps,
    node: HTMLElement,
    candidate: TranslationCandidate,
    attempt: NonNullable<ReturnType<typeof beginTranslation>>,
    spinner: HTMLElement | undefined,
    error: unknown,
    owner?: FullPageSession,
    snapshot?: FullPageTranslationConfigSnapshot,
): TranslationTargetOutcome {
    if (!node.isConnected ||
        !attemptSourceIsCurrent(node, attempt.state) ||
        !markTranslationError(node, attempt.state, attempt.generation, false)) {
        return {
            status: "stale",
            retryRoot: discardStaleAttempt(node, attempt.state),
            attemptNode: node,
        };
    }
    const retryIsCurrent = () => node.isConnected && getTranslationState(node) === attempt.state && attempt.state.phase === 'error'
        && (!owner || owner.active && deps.getFullPageSession() === owner);
    const diagnostic = diagnoseFailure(error, {online: typeof navigator === 'undefined' ? undefined : navigator.onLine});
    const retryAt = diagnostic.retryAfterMs ? Date.now() + diagnostic.retryAfterMs : undefined;
    const remainingWait = () => retryAt === undefined || (!retryIsCurrent())
        || (!owner && !snapshot?.requestOverridesApplied && snapshot?.service !== config.service)
        ? 0 : Math.max(0, retryAt - Date.now());
    if (owner?.active && deps.getFullPageSession() === owner && diagnostic.code !== 'cancelled') {
        owner.failedServices.add(snapshot?.service ?? owner.translationConfig.service);
        deps.recordFailure(owner, node, {diagnostic, state: attempt.state, retryAt});
    }
    const retry = (): boolean => {
        const fallbackConfig = owner?.pendingFallbackConfig;
        if (!retryIsCurrent() || (!fallbackConfig && remainingWait() > 0)) return false;
        if (owner) return queueFullPageFailedCandidate(owner, candidate, attempt.state.sourceText,
            () => { deps.scheduleProgressPublish(owner); deps.scheduleDrain(owner); }, retryIsCurrent, fallbackConfig);
        const retrySnapshot = snapshot?.requestOverridesApplied ? snapshot : undefined;
        void deps.translateTarget(candidate,
            retrySnapshot?.displayMode ?? (resolveCurrentSiteTranslationDisplay(config) === styles.bilingualTranslation ? "bilingual" : "single"),
            false, undefined, retrySnapshot, true);
        return true;
    };
    const failedServiceId = snapshot?.service ?? owner?.translationConfig.service;
    const retryWrapper = withFullPageViewportAnchor(() => {
        spinner?.remove();
        const message = error instanceof Error ? error.message : String(error || "翻译失败");
        return retryAt === undefined ? insertFailedTip(node, message, retry, undefined, failedServiceId) : insertFailedTip(node, message, retry, {
            remainingMs: remainingWait, code: diagnostic.code === 'provider' ? 'provider' : 'rate-limit',
        }, failedServiceId);
    }, [node]);
    if (owner?.active) {
        owner.outcomes.setRetry(node, retry);
        deps.scheduleProgressPublish(owner);
    }
    setRetryWrapper(node, retryWrapper);
    setRenderedStyleAttribute(node);
    return {status: "failed"};
}

export async function renderTranslation(
    deps: CandidateRendererDeps,
    node: HTMLElement,
    candidate: TranslationCandidate,
    attempt: NonNullable<ReturnType<typeof beginTranslation>>,
    request: Promise<TranslationResult>,
    snapshot: FullPageTranslationConfigSnapshot,
    requestSession: FullPageTranslationSessionCache,
    requestCommitGeneration: number,
    owner?: FullPageSession,
): Promise<TranslationTargetOutcome> {
    const { state, generation } = attempt;

    const staleOutcome = (detachedHoverAttempt = false): TranslationTargetOutcome => ({
        status: "stale",
        retryRoot: discardStaleAttempt(node, state),
        attemptNode: node,
        ...(detachedHoverAttempt ? {detachedHoverAttempt: true} : {}),
    });
    const detachedLayoutAttempt = () => !owner && !node.isConnected && state.layoutDetachedDiscard === true &&
        (requestSession.renderCommitGeneration ?? 0) === requestCommitGeneration;

    try {
        const result = await request;
        if (state.controller.signal.aborted) return staleOutcome(detachedLayoutAttempt());
        if (import.meta.env.BROWSER !== 'userscript' && !await waitForCaller(
            personalCorrectionIsCurrent(result.personalCorrection, node), state.controller.signal,
        )) {
            const detached = !owner && !node.isConnected && (requestSession.renderCommitGeneration ?? 0) === requestCommitGeneration &&
                (state.layoutDetachedDiscard === true || (!state.controller.signal.aborted && getTranslationState(node) === state));
            return staleOutcome(detached);
        }
        type PreparedCommit =
            | {kind: 'outcome'; outcome: TranslationTargetOutcome} | {kind: 'live-text'} | {kind: 'discard-empty'}
            | {kind: 'discard-unchanged'; completion?: AcceptedUnchangedCompletion}
            | {kind: 'bilingual-ready'; spinner: HTMLElement | undefined; translatedText: string; renderOptions: BilingualTranslationRenderOptions; nextSourceTextNodes: Text[]; sameTextNodes: boolean; inlineCodePacket?: InlineCodePacket};

        const prepare = (): PreparedCommit => {
            if (state.controller.signal.aborted || getTranslationState(node) !== state || (owner && !owner.active)) return {kind: 'outcome', outcome: staleOutcome(detachedLayoutAttempt())};
            if ((requestSession.renderCommitGeneration ?? 0) !== requestCommitGeneration) return {kind: 'outcome', outcome: staleOutcome()};
            const core = getCurrentTranslationCore(candidate.scope);
            if (!node.isConnected) return {kind: 'outcome', outcome: staleOutcome(!owner)};
            const stillCurrent = withCoreReadCache(core, () =>
                attemptSourceIsCurrent(node, state) &&
                !(node === candidate.element && !candidate.nodes?.length && !candidateIsCurrent(candidate)) &&
                !((result.kind === 'snapshot' || result.kind === 'live-text') && (result.staleInlineCode || (result.inlineCodePacket && !result.inlineCodePacket.isCurrent()))),
            );
            if (!stillCurrent) return {kind: 'outcome', outcome: staleOutcome()};
            if (result.kind === "control-value" || result.kind === "live-text") return {kind: 'live-text'};
            if (result.sources.length === 0 || result.translations.length !== result.sources.length) return {kind: 'discard-empty'};
            if (!result.translations.some((translation, index) => hasDistinctTranslation(result.sources[index] ?? '', translation, snapshot.targetLanguage, snapshot.excludedLanguages))) {
                const currentSession = deps.getFullPageSession();
                const completion = owner && currentSession === owner && owner.scheduled.get(getTranslationCandidateKey(candidate)) === candidate
                    ? createAcceptedUnchangedCompletion(node, candidate, state, generation, result.sources, result.translations,
                        {...snapshot, sessionId: owner.progressSessionId, renderCommitGeneration: requestCommitGeneration, configIdentity: getTranslationInvocationIdentity(snapshot)}) : undefined;
                return {kind: 'discard-unchanged', completion};
            }
            const freshSnapshot = withCoreReadCache(core, () => createTranslationSourceSnapshot(
                node, core.shouldStayOriginal, getTranslationStateProtectionBoundary(node, state),
                getTranslationTextProtectionOptions(state.allowTopLevelApplicationShell, node, state.scope), core.shouldOmitFromTranslation,
            ));
            const freshSources = freshSnapshot.slots.map((slot) => slot.source);
            if (freshSources.length !== result.sources.length || freshSources.some((source, index) => source !== result.sources[index])) return {kind: 'outcome', outcome: staleOutcome()};
            const translatedText = populateBilingualSnapshotClone(freshSnapshot, result.translations);
            const nextSourceTextNodes = getCurrentTranslationStateTextNodes(node, state);
            const sameTextNodes = state.sourceTextNodes?.length === nextSourceTextNodes.length && state.sourceTextNodes.every((item, index) => item === nextSourceTextNodes[index]);
            const renderOptions: BilingualTranslationRenderOptions = {
                sourceSkeleton: freshSnapshot.clone, targetLanguage: snapshot.targetLanguage, style: snapshot.style,
                sourceText: result.sources.join('\n'), longParagraphLineBreak: snapshot.longParagraphLineBreak, translationBeforeOriginal: snapshot.translationBeforeOriginal,
            };
            if (freshSnapshot.clone && isNativeBilingualAppender(appendBilingualTranslation)) prepareBilingualTranslationContent(node, translatedText, renderOptions);
            return {kind: 'bilingual-ready', spinner: state.spinner, translatedText, renderOptions, nextSourceTextNodes, sameTextNodes, inlineCodePacket: result.inlineCodePacket};
        };

        const apply = (prepared: PreparedCommit): TranslationTargetOutcome => {
            if (prepared.kind === 'outcome') return prepared.outcome;
            const currentSession = deps.getFullPageSession();
            invalidateSessionDiscoveryReadCache(owner ?? (currentSession?.active ? currentSession : undefined));
            if (prepared.kind === 'live-text') {
                const commitStatus = renderLiveTextResult(node, state, generation, result as Exclude<TranslationResult, {kind: 'snapshot'}>, candidate.scope, snapshot.targetLanguage);
                if (commitStatus === "committed") {
                    if (state.kind === 'content') {
                        const inlineCodePacket = result.kind === 'live-text' ? result.inlineCodePacket : undefined;
                        state.bilingualReplay = createBilingualTranslationReplay(result.sources, result.translations, {
                            ...snapshot, inlineCodeTexts: inlineCodePacket?.codeTexts, inlineCodeClasses: inlineCodePacket?.codeClasses, inlineCodeSourceTexts: inlineCodePacket?.sourceTexts,
                        });
                    } else if (snapshot.displayModeOverridden) { state.displayModeOverridden = true; state.requestedDisplayMode = snapshot.displayMode; }
                    syncTranslationDisplayMode(node, state, resolveCurrentSiteTranslationDisplay(config), false, config.translationBeforeOriginal);
                    return {status: "committed"};
                }
                if (commitStatus === "stale") return staleOutcome();
                if (commitStatus === "unchanged") return {status: "unchanged", source: state.sourceText, attemptNode: node, skipReason: resolveTranslationUnchangedSkipReason(state.sourceText, snapshot.targetLanguage, snapshot.excludedLanguages, snapshot) ?? 'provider-unchanged'};
                return {status: "empty", retryRoot: node.isConnected ? node : undefined, attemptNode: node};
            }
            if (prepared.kind === 'discard-empty') {
                withFullPageViewportAnchor(() => discardTranslation(node, state), [node]);
                return {status: "empty", retryRoot: node.isConnected ? node : undefined, attemptNode: node};
            }
            if (prepared.kind === 'discard-unchanged') {
                const discarded = withFullPageViewportAnchor(() => discardTranslation(node, state), [node]);
                return {status: "unchanged", source: state.sourceText, attemptNode: node, completion: discarded ? prepared.completion : undefined, skipReason: resolveTranslationUnchangedSkipReason(state.sourceText, snapshot.targetLanguage, snapshot.excludedLanguages, snapshot) ?? 'provider-unchanged'};
            }
            if (!markTranslationComplete(node, state, generation, false)) return staleOutcome();
            const previousSourceHTML = state.sourceHTML;
            state.sourceTextNodes = prepared.nextSourceTextNodes;
            let liveSourceHTML = previousSourceHTML;
            const content = withFullPageViewportAnchor(() => {
                prepared.spinner?.remove();
                liveSourceHTML = node.innerHTML;
                state.sourceHTML = liveSourceHTML;
                return appendBilingualTranslation(node, prepared.translatedText, prepared.renderOptions);
            }, [node]);
            const skipSourceSignature = prepared.sameTextNodes && liveSourceHTML === previousSourceHTML;
            const snapshotInlineCode = prepared.inlineCodePacket;
            setBilingualContent(node, content, createBilingualTranslationReplay(result.sources, result.translations,
                {...snapshot, inlineCodeTexts: snapshotInlineCode?.codeTexts, inlineCodeClasses: snapshotInlineCode?.codeClasses, inlineCodeSourceTexts: snapshotInlineCode?.sourceTexts}), undefined, skipSourceSignature);
            setRenderedStyleAttribute(node);
            if (import.meta.env.BROWSER !== 'userscript') registerPersonalCorrectionResult(node, state, result.personalCorrection);
            syncTranslationDisplayMode(node, state, resolveCurrentSiteTranslationDisplay(config), false, config.translationBeforeOriginal);
            runAfterBilingualRenderCommit(() => reconcileTightBilingualClip(node));
            return {status: "committed"};
        };
        return owner ? await runInFullPageCommitBatch(node, {prepare, apply}, withBilingualRenderCommitBatch) : apply(prepare());
    } catch (error) {
        if (state.controller.signal.aborted || getTranslationState(node) !== state || (owner && !owner.active)) return staleOutcome(detachedLayoutAttempt());
        if ((requestSession.renderCommitGeneration ?? 0) !== requestCommitGeneration) return staleOutcome();
        if (node === candidate.element && !candidate.nodes?.length && !candidateIsCurrent(candidate)) return staleOutcome();
        return markFailedTranslation(deps, node, candidate, attempt, state.spinner, error, owner, snapshot);
    }
}
