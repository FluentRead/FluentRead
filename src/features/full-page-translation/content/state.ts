/**
 * @file src/features/full-page-translation/content/state.ts
 * 文件职责：维护每个被翻译 DOM 节点的可恢复状态、请求代次、译文工件和共享布局覆盖所有权，确保重复翻译、宿主变更和移除节点都能安全收敛。
 * 主要内容：编排 state/ 子模块（类型常量、WeakRef 所有权索引、结构指纹、tooltip 穿透、重放契约、工件信任与写回熔断、共享布局租约），并实现 begin/complete/error/discard 状态机、工件修复、布局观察器（ShadowRoot WeakRef 断连释放与全文 resize 分波批处理）、单文本槽解包以及全量恢复。
 * 模块边界：该模块不发现候选、不请求翻译也不生成译文 HTML；对外保留与拆解前完全一致的导出集合与函数签名；runtime 负责会话编排，renderer 负责内容创建，本文件仅拥有 DOM 状态机、布局观察器与可逆样式资源。
 */
import {
    createSynchronousDomReadCache,
    getActiveDomReadCache,
    getTranslatableControlValueAttribute,
    readControlValueSource,
    setActiveDomReadCache,
    withSynchronousDomReadCache,
} from "@/src/core/translation/dom";
import {
    IMPLICIT_OPTION_VALUE_ATTR,
    preserveImplicitOptionValue,
    restoreImplicitOptionValue,
} from "@/src/core/translation/formSafety";
import {getSiteAdapterAttributeFilter} from '@/src/core/site-adaptation/compiler';
import {cloneTranslationElementInert} from '@/src/core/translation/inertClone';
import {clearTranslationFailedHost} from "@/src/features/full-page-translation/core/hostMarkers";
import {cancelQueuedFullPageCommits, resetViewportScrollDirections, withFullPageRestorationAnchors} from './viewportStability';
import {disableBilingualRenderingContainment} from './renderingContainment';
import {cleanupSingleSlotCopy} from './singleSlotCopy';
import {isPreparedManpageParagraph} from '@/src/core/translation/manpage';
import {alignManpageTranslation} from './manpageLayout';
import {alignInsideListTranslation} from './insideListLayout';
import {
    hasTranslationHeightOverflow,
    isMediaMixedHeightContainer,
    isTranslationHeightBoundary,
    resolveTranslationHeightStyleOverrides,
    translationLineClampStyleOverrides,
} from "@/src/core/translation/serialization";
import {
    createTranslationLayoutMeasurements,
    getCurrentTranslationCore,
    hasActiveTranslationLineClamp,
    hasActiveTranslationTruncation,
    isProtectedDescendantElement,
    translationTruncationStyleOverrides,
    getComposedParent,
    type TranslationScope,
    type TranslationLayoutMeasurements,
} from "@/src/core/translation/public";
import {
    BILINGUAL_ARTIFACT_SELECTOR,
    OWNED_SINGLE_TEXT_SOURCE_SELECTOR,
    SINGLE_TEXT_SLOT_SELECTOR,
    SOURCE_MUTATION_ANCESTOR_DEPTH_BUDGET,
    SOURCE_STRUCTURE_ATTRIBUTES,
    type BilingualArtifactRepairResult,
    type BilingualTranslationReplay,
    type CompactOriginalTooltipLifecycle,
    type TranslationAttempt,
    type TranslationDisplayMode,
    type TranslationLayoutObserverRoot,
    type TranslationLayoutRootObserver,
    type TranslationLayoutStyleOverride,
    type TranslationPhase,
    type TranslationState,
} from './state/types';
import {
    activeNodeRefs,
    activeRefsByNode,
    clearOwnershipIndex,
    forEachActiveNode,
    getOwnedTranslationCandidateAtPoint,
    getTranslationOwnersForIndexedNode,
    getTranslationOwnersForRemovedNode,
    getTranslationOwnersWithin,
    getTranslationState,
    hasActiveTranslations,
    notifyTranslationStateChange,
    refreshOwnershipIndex,
    resolveTranslationStateNode,
    stateOwnerForMutation,
    states,
    subscribeTranslationStateChanges,
    trackActiveNode,
} from './state/ownershipIndex';
import {
    dirtyOverflowOwnerForMutation,
    getTranslationOverflowGenerationIdentity,
    getTranslationSourceStructureSignature,
    isTranslationSourceStructureOverflow,
    rebindOverflowSourceTextNodes,
    semanticStructureClasses,
    semanticVisibilityStyle,
} from './state/sourceStructureSignature';
import {
    attachTooltipPassthrough,
    collectTranslationTooltips,
    detachTooltipPassthrough,
} from './state/tooltipPassthrough';
import {
    createBilingualTranslationReplay,
    inlineCodeReplaySourceIsCurrent,
    isTranslationApplicationShellPolicyCurrent,
} from './state/replayContract';
import {
    beginBilingualArtifactHostWriteGesture,
    bilingualArtifactTrust,
    consumeBilingualArtifactHostWriteBudget,
    currentBilingualSourceStructureMatches,
    hasBilingualArtifactHostWriteBudget,
    inheritBilingualArtifactRepairBudget,
    isBilingualArtifactDriftOnly,
    isBilingualArtifactHostWriteBudgetCapitulated,
    isOwnedBilingualArtifactAttached,
    isTrustedBilingualArtifactWithHostClass,
    resetAllBilingualArtifactHostWriteBudgets,
    resetBilingualArtifactHostWriteBudget,
} from './state/artifactTrust';
import {
    acquireSharedTranslationLayoutOverride,
    bumpLayoutStyleVersion,
    getLayoutStyleVersion,
    isTranslationLayoutOverrideMutation,
    liveSharedTranslationLayoutOverride,
    reconcileSharedTranslationLayoutOverrides,
    releaseTranslationHeightOverride,
    releaseTranslationLayoutOverride,
    sharedLayoutOverrides,
    synchronizeTranslationLayoutMeasurements,
    translationLayoutAncestorChain,
    translationLayoutObserverRoots,
} from './state/layoutOverrides';

export {
    BILINGUAL_ARTIFACT_SELECTOR,
    OWNED_SINGLE_TEXT_SOURCE_SELECTOR,
    beginBilingualArtifactHostWriteGesture,
    consumeBilingualArtifactHostWriteBudget,
    createBilingualTranslationReplay,
    getOwnedTranslationCandidateAtPoint,
    getTranslationOverflowGenerationIdentity,
    getTranslationOwnersForIndexedNode,
    getTranslationOwnersForRemovedNode,
    getTranslationOwnersWithin,
    getTranslationSourceStructureSignature,
    getTranslationState,
    hasActiveTranslations,
    hasBilingualArtifactHostWriteBudget,
    inheritBilingualArtifactRepairBudget,
    inlineCodeReplaySourceIsCurrent,
    isBilingualArtifactDriftOnly,
    isBilingualArtifactHostWriteBudgetCapitulated,
    isOwnedBilingualArtifactAttached,
    isTranslationApplicationShellPolicyCurrent,
    isTranslationLayoutOverrideMutation,
    isTranslationSourceStructureOverflow,
    isTrustedBilingualArtifactWithHostClass,
    resetAllBilingualArtifactHostWriteBudgets,
    resetBilingualArtifactHostWriteBudget,
    resolveTranslationStateNode,
    subscribeTranslationStateChanges,
    type BilingualArtifactRepairResult,
    type BilingualTranslationReplay,
    type CompactOriginalTooltipLifecycle,
    type TranslationLayoutStyleOverride,
    type TranslationState,
};

type TranslationTargetKind = "content" | "control";

const layoutObserversByRoot = new WeakMap<TranslationLayoutObserverRoot, TranslationLayoutRootObserver>();
const layoutObserverEntries = new Set<WeakRef<TranslationLayoutRootObserver>>();
const pendingLayoutRefreshes = new Set<HTMLElement>();
let layoutRefreshBatchScheduled = false;
let bilingualOwnerRemountHandler: ((mutations: readonly MutationRecord[]) => void) | undefined;
let bilingualArtifactCapitulationHandler:
    ((owner: HTMLElement, state: TranslationState) => void) | undefined;
let bilingualLifecycleExternallyManaged: (() => boolean) | undefined;
let bilingualSkeletonRefreshHandler: ((owner: HTMLElement, state: TranslationState) => boolean) | undefined;
let compactOriginalTooltipLifecycle: CompactOriginalTooltipLifecycle | undefined;
let listViewHeadingMarked = false;
let singleSlotCreated = false;

export function setBilingualOwnerRemountHandler(
    handler: ((mutations: readonly MutationRecord[]) => void) | undefined,
): void {
    bilingualOwnerRemountHandler = handler;
}

export function setBilingualArtifactCapitulationHandler(
    handler: ((owner: HTMLElement, state: TranslationState) => void) | undefined,
): void {
    bilingualArtifactCapitulationHandler = handler;
}

function disposeLayoutObserverEntry(
    entry: TranslationLayoutRootObserver,
    liveRoot: TranslationLayoutObserverRoot | undefined,
): void {
    entry.observer.disconnect();
    entry.releaseResizeListener();
    layoutObserverEntries.delete(entry.ref);
    if (liveRoot) layoutObserversByRoot.delete(liveRoot);
}

function isDetachedShadowRoot(root: TranslationLayoutObserverRoot | undefined): boolean {
    return Boolean(root && root.nodeType === 11 && !(root as ShadowRoot).host?.isConnected);
}

function isExternalLayoutOwnerEligible(owner: HTMLElement): boolean {
    const state = states.get(owner);
    return Boolean(state && owner.isConnected && state.phase === 'translated' &&
        state.mode === 'bilingual' && state.kind === 'content' &&
        state.bilingualContent?.parentNode === owner);
}

/** 外部全文会话接管期间暂停独立布局观察器的 MutationObserver，交还后恢复观察以消除双份全文档记录。 */
export function syncTranslationLayoutObservers(): void {
    const external = Boolean(bilingualLifecycleExternallyManaged?.());
    for (const ref of layoutObserverEntries) {
        const entry = ref.deref();
        if (!entry) {
            layoutObserverEntries.delete(ref);
            continue;
        }
        const liveRoot = entry.rootRef.deref();
        const liveTarget = entry.targetRef.deref();
        if (!liveRoot || !liveTarget || isDetachedShadowRoot(liveRoot)) {
            disposeLayoutObserverEntry(entry, liveRoot);
            continue;
        }
        if (external && !entry.paused) {
            entry.observer.disconnect();
            entry.cancelPendingResize();
            entry.paused = true;
        } else if (!external && entry.paused) {
            entry.observer.observe(liveTarget, entry.options);
            entry.paused = false;
        }
    }
}

export function setBilingualLifecycleExternalManager(handler: (() => boolean) | undefined): void {
    const hadManager = bilingualLifecycleExternallyManaged !== undefined;
    bilingualLifecycleExternallyManaged = handler;
    syncTranslationLayoutObservers();
    // 接管期间旧根的 records 不属于独立管理器；明确交还时重登记当前根并释放旧租约。
    if (hadManager && !handler?.()) {
        activeNodeRefs.forEach((ref) => {
            const owner = ref.deref();
            if (owner) scheduleTranslationLayoutRefresh(owner);
        });
    }
}

/** 只有登记原文提示的显示层需要注入；未注入时不存在任何已登记提示，换代与恢复无需清理。 */
export function setCompactOriginalTooltipLifecycle(lifecycle: CompactOriginalTooltipLifecycle | undefined): void {
    compactOriginalTooltipLifecycle = lifecycle;
}

export function setBilingualSkeletonRefreshHandler(
    handler: ((owner: HTMLElement, state: TranslationState) => boolean) | undefined,
): void {
    bilingualSkeletonRefreshHandler = handler;
}

export function markListViewHeadingBilingual(): void {
    listViewHeadingMarked = true;
}

function cleanupListViewHeadingBilingualMarker(node: HTMLElement): void {
    if (!listViewHeadingMarked) return;
    const heading = node.closest?.('[data-listview-item-title-container="true"] > h3[data-fr-listview-bilingual="true"]');
    if (heading && !heading.querySelector('.fluent-read-bilingual-content[data-fr-translation-owned="true"]')) {
        heading.removeAttribute('data-fr-listview-bilingual');
    }
}

/**
 * 开始一次新的节点翻译请求。
 * loading 状态不能重复发起请求；error 状态可以被调用方先恢复后重试。
 */
export function beginTranslation(
    node: HTMLElement,
    mode: TranslationDisplayMode,
    kind: TranslationTargetKind = "content",
    syntheticSegment = false,
    sourceText = node.textContent ?? "",
    sourceTextNodes?: readonly Text[],
    allowTopLevelApplicationShell = false,
    translationInvocationIdentity?: string,
    scope?: TranslationScope,
    applicationShellPolicyId?: string,
): TranslationAttempt | null {
    if (applicationShellPolicyId && !getCurrentTranslationCore(scope).isApplicationShellPolicyCurrent(node, applicationShellPolicyId)) return null;
    const previous = states.get(node);
    if (previous?.phase === "loading") return null;

    previous?.controller.abort();
    if (previous) compactOriginalTooltipLifecycle?.unregister(node);

    const originalTextValues: Array<{node: Text; value: string}> = [];
    if ((mode === "single" || kind === "control") && node.ownerDocument?.createTreeWalker) {
        const textWalker = node.ownerDocument.createTreeWalker(node, 4);
        let textNode = textWalker.nextNode();
        while (textNode) {
            originalTextValues.push({node: textNode as Text, value: textNode.nodeValue ?? ""});
            textNode = textWalker.nextNode();
        }
    }

    const controlValueAttribute = getTranslatableControlValueAttribute(node);
    const sourceHTML = node.innerHTML;
    const sourceStructureSignature = getTranslationSourceStructureSignature(
        node,
        allowTopLevelApplicationShell,
        sourceTextNodes?.length ? sourceTextNodes : undefined,
        scope,
    );
    const state: TranslationState = {
        mode,
        kind,
        phase: "loading",
        generation: (previous?.generation ?? 0) + 1,
        sourceText,
        sourceTextNodes: sourceTextNodes ? [...sourceTextNodes] : undefined,
        sourceHTML,
        sourceStructureSignature,
        sourceOverflowGenerationIdentity: isTranslationSourceStructureOverflow(sourceStructureSignature)
            ? getTranslationOverflowGenerationIdentity(node) : undefined,
        translationInvocationIdentity,
        scope,
        syntheticSegment,
        allowTopLevelApplicationShell: allowTopLevelApplicationShell || undefined,
        applicationShellPolicyId,
        syntheticSourceNodes: syntheticSegment ? Array.from(node.childNodes) : undefined,
        syntheticHost: syntheticSegment ? node.parentElement ?? undefined : undefined,
        originalStyleAttribute: node.getAttribute("style"),
        originalClassAttribute: node.getAttribute("class"),
        originalTextValues,
        controlValue: controlValueAttribute
            ? {
                attribute: controlValueAttribute,
                original: readControlValueSource(node, controlValueAttribute),
                ...(node.hasAttribute(controlValueAttribute) ? {} : {originalAbsent: true as const}),
            }
            : undefined,
        controller: new AbortController(),
    };
    if (controlValueAttribute === 'label') {
        preserveImplicitOptionValue(node);
        if (node.getAttribute(IMPLICIT_OPTION_VALUE_ATTR) === 'true') state.controlValue!.implicitOptionValue = true;
    }

    const tooltips = collectTranslationTooltips(node);
    if (tooltips.length > 0) {
        state.originalTooltipTranslationAttribute = previous?.originalTooltipTranslationAttribute !== undefined
            ? previous.originalTooltipTranslationAttribute
            : node.getAttribute('data-fr-tooltip-translation-active');
        node.setAttribute('data-fr-tooltip-translation-active', 'true');
        attachTooltipPassthrough(node, tooltips);
    }
    states.set(node, state);
    trackActiveNode(node);
    refreshOwnershipIndex(node, state);
    notifyTranslationStateChange(node, state);
    return { state, generation: state.generation };
}

/** 异步请求返回后，确认它仍然属于当前节点的当前一代请求。 */
export function isCurrentTranslation(
    node: HTMLElement,
    state: TranslationState,
    generation: number,
    validateSourceHTML = true,
): boolean {
    return (
        states.get(node) === state &&
        state.generation === generation &&
        !state.controller.signal.aborted &&
        node.isConnected &&
        isTranslationApplicationShellPolicyCurrent(node, state) &&
        (!validateSourceHTML || node.innerHTML === state.sourceHTML)
    );
}

export function markTranslationComplete(
    node: HTMLElement,
    state: TranslationState,
    generation: number,
    validateSourceHTML = true,
): boolean {
    return transitionPhase(node, state, generation, "translated", validateSourceHTML);
}

export function markTranslationError(
    node: HTMLElement,
    state: TranslationState,
    generation: number,
    validateSourceHTML = true,
): boolean {
    return transitionPhase(node, state, generation, "error", validateSourceHTML);
}

function transitionPhase(
    node: HTMLElement,
    state: TranslationState,
    generation: number,
    phase: Extract<TranslationPhase, "translated" | "error">,
    validateSourceHTML: boolean,
): boolean {
    if (!isCurrentTranslation(node, state, generation, validateSourceHTML)) return false;
    state.phase = phase;
    state.settledSpinner = state.spinner;
    state.spinner = undefined;
    refreshOwnershipIndex(node, state);
    notifyTranslationStateChange(node, state);
    return true;
}

type TranslationArtifactKey = "spinner" | "bilingualContent" | "retryWrapper";

function setArtifact(node: HTMLElement, key: TranslationArtifactKey, artifact: HTMLElement): void {
    const state = states.get(node);
    if (!state) return;
    state[key] = artifact;
    refreshOwnershipIndex(node, state);
}

export function setSpinner(node: HTMLElement, spinner: HTMLElement): void {
    setArtifact(node, "spinner", spinner);
}

export function setBilingualContent(
    node: HTMLElement,
    content: HTMLElement,
    replay?: BilingualTranslationReplay,
    trustedTemplate?: HTMLElement,
    skipSourceSignatureRecompute = false,
): void {
    setArtifact(node, "bilingualContent", content);
    const state = states.get(node);
    if (!state) return;
    const template = (trustedTemplate ?? content).cloneNode(true) as HTMLElement;
    if (trustedTemplate) {
        disableBilingualRenderingContainment(content);
        disableBilingualRenderingContainment(template);
    }
    state.bilingualHTML = content.innerHTML;
    state.bilingualOuterHTML = content.outerHTML;
    state.bilingualBeforeSource = content === node.firstChild;
    state.bilingualContentTemplate = template;
    if (state.syntheticSegment) {
        state.syntheticHost = node.parentElement ?? state.syntheticHost;
        state.syntheticSourceNodes = Array.from(node.childNodes).filter((child) =>
            child.nodeType !== 1 || !(child as Element).matches('[data-fr-translation-owned="true"]'));
        const sourceClone = cloneTranslationElementInert(node, false);
        state.syntheticSourceNodes.forEach((child) => sourceClone.appendChild(
            sourceClone.ownerDocument.importNode(child, true),
        ));
        state.sourceHTML = sourceClone.innerHTML;
    }
    if (replay) state.bilingualReplay = {
        ...replay,
        sources: [...replay.sources],
        translations: [...replay.translations],
        ...(replay.inlineCodeTexts ? {inlineCodeTexts: [...replay.inlineCodeTexts]} : {}),
        ...(replay.inlineCodeClasses ? {inlineCodeClasses: [...replay.inlineCodeClasses]} : {}),
        ...(replay.inlineCodeSourceTexts ? {inlineCodeSourceTexts: [...replay.inlineCodeSourceTexts]} : {}),
    };
    if (!skipSourceSignatureRecompute || state.syntheticSegment || state.sourceStructureDirty) {
        state.sourceStructureSignature = getTranslationSourceStructureSignature(
            node,
            state.allowTopLevelApplicationShell === true,
            state.sourceTextNodes?.length ? state.sourceTextNodes : undefined,
            state.scope,
        );
        state.sourceOverflowGenerationIdentity = isTranslationSourceStructureOverflow(
            state.sourceStructureSignature,
        ) ? getTranslationOverflowGenerationIdentity(node) : undefined;
    }
    state.sourceStructureDirty = false;
}

/** 批量渲染隔离完成后同步更新可信工件快照，仅同步外层 3 个隔离属性，避免整段译文深克隆。 */
export function refreshBilingualContainmentSnapshot(node: HTMLElement, content: HTMLElement): void {
    const state = states.get(node);
    if (!state || state.bilingualContent !== content) return;
    state.bilingualOuterHTML = content.outerHTML;
    const template = state.bilingualContentTemplate;
    if (!template) {
        state.bilingualContentTemplate = content.cloneNode(true) as HTMLElement;
        return;
    }
    const intrinsic = content.style.getPropertyValue('contain-intrinsic-block-size');
    const visibility = content.style.getPropertyValue('content-visibility');
    if (intrinsic) template.style.setProperty('contain-intrinsic-block-size', intrinsic);
    if (visibility) template.style.setProperty('content-visibility', visibility);
    const contained = content.getAttribute('data-fr-rendering-contained');
    if (contained !== null) template.setAttribute('data-fr-rendering-contained', contained);
}

export function setRetryWrapper(node: HTMLElement, wrapper: HTMLElement): void {
    setArtifact(node, "retryWrapper", wrapper);
}

/** 宿主页只移除了扩展的失败 UI 时，保留错误墓碑，避免通用发现把永久服务错误变成自动重试。 */
export function detachFailedTranslationUi(node: HTMLElement, state: TranslationState): boolean {
    if (states.get(node) !== state || state.phase !== "error") return false;
    removeExtensionNode(state.retryWrapper);
    state.retryWrapper = undefined;
    detachTooltipPassthrough(node);
    if (state.originalTooltipTranslationAttribute !== undefined &&
        node.getAttribute('data-fr-tooltip-translation-active') === 'true') {
        if (state.originalTooltipTranslationAttribute === null) node.removeAttribute('data-fr-tooltip-translation-active');
        else node.setAttribute('data-fr-tooltip-translation-active', state.originalTooltipTranslationAttribute);
    }
    restoreOriginalStyle(node, state);
    restoreOriginalClass(node, state);
    state.renderedStyleAttribute = node.getAttribute("style");
    state.renderedClassAttribute = node.getAttribute("class");
    refreshOwnershipIndex(node, state);
    return true;
}

/** 记录插件完成渲染后的内联样式。 */
export function setRenderedStyleAttribute(node: HTMLElement): void {
    const state = states.get(node);
    if (state) {
        state.renderedStyleAttribute = node.getAttribute("style");
        state.renderedClassAttribute = node.getAttribute("class");
    }
}

/** 克隆 owner 接管前只撤销本 generation 真正持有的展示写入，保留宿主新增 class/style。 */
export function restoreClonedTranslationOwnerPresentation(
    previousOwner: HTMLElement,
    replacementOwner: HTMLElement,
    state: TranslationState,
    layoutElementPairs: readonly (readonly [HTMLElement, HTMLElement])[] = [[previousOwner, replacementOwner]],
): void {
    if (states.get(previousOwner) !== state) return;
    clearTranslationFailedHost(replacementOwner);
    layoutElementPairs.forEach(([previousElement, replacementElement]) => {
        if (state.layoutOverrideElements?.has(previousElement)) {
            const override = sharedLayoutOverrides.get(previousElement);
            override?.properties.forEach((property) => {
                const currentValue = replacementElement.style.getPropertyValue(property.property) ?? "";
                const currentPriority = typeof replacementElement.style.getPropertyPriority === "function"
                    ? replacementElement.style.getPropertyPriority(property.property) : "";
                if (currentValue !== property.appliedValue || currentPriority !== property.appliedPriority) return;
                if (property.originalValue) {
                    replacementElement.style.setProperty(
                        property.property,
                        property.originalValue,
                        property.originalPriority,
                    );
                } else replacementElement.style.removeProperty(property.property);
            });
            if (replacementElement.getAttribute('style') === '') replacementElement.removeAttribute('style');
        }
    });
}

/** 仅对已通过可信模板复验的重挂工件撤下旧尺寸隔离，同时保留其余属性。 */
function releaseReboundBilingualRendering(content: HTMLElement, state: TranslationState): void {
    if (!disableBilingualRenderingContainment(content)) return;
    const template = state.bilingualContentTemplate!.cloneNode(true) as HTMLElement;
    disableBilingualRenderingContainment(template);
    state.bilingualContentTemplate = template;
}

/** 仅重新度量已提交的手册或列表工件，并同步可信模板；宿主篡改不能借布局复核升级信任。 */
function refreshBilingualSourceLayout(owner: HTMLElement, state: TranslationState): void {
    if ((!isPreparedManpageParagraph(owner) && owner.localName !== 'li') || state.phase !== 'translated' ||
        state.mode !== 'bilingual' || state.kind !== 'content' ||
        !isOwnedBilingualArtifactAttached(owner, state)) return;
    const content = state.bilingualContent!;
    if (bilingualArtifactTrust(content, state) === 'tampered') return;
    const layoutAttributes = ['style', 'data-fr-inside-list-layout', 'data-fr-inside-list-inset', 'data-fr-inside-list-source-size'];
    const before = layoutAttributes.map(name => content.getAttribute(name));
    alignManpageTranslation(owner, content);
    alignInsideListTranslation(owner, content);
    if (layoutAttributes.every((name, index) => content.getAttribute(name) === before[index])) return;
    disableBilingualRenderingContainment(content);
    const template = state.bilingualContentTemplate!.cloneNode(true) as HTMLElement;
    for (const name of layoutAttributes) {
        const value = content.getAttribute(name);
        if (value === null) template.removeAttribute(name);
        else template.setAttribute(name, value);
    }
    template.removeAttribute('data-fr-rendering-contained');
    state.bilingualContentTemplate = template;
    state.bilingualOuterHTML = content.outerHTML;
    bumpLayoutStyleVersion();
}

/** 外观规则改变前撤下旧尺寸记忆，并在 CSS 更新后复核手册和列表布局；保留译文及请求代次。 */
export function releaseDocumentBilingualRenderingContainment(document: Document): void {
    forEachActiveNode((owner, state) => {
        const content = state.bilingualContent;
        if (owner.ownerDocument !== document || state.phase !== 'translated' ||
            state.mode !== 'bilingual' || state.kind !== 'content' || !content ||
            !isOwnedBilingualArtifactAttached(owner, state) ||
            bilingualArtifactTrust(content, state) === 'tampered') return;
        if (content.getAttribute('data-fr-rendering-contained') === 'true') {
            releaseReboundBilingualRendering(content, state);
            state.bilingualOuterHTML = content.outerHTML;
        }
        if (isPreparedManpageParagraph(owner) || owner.localName === 'li') scheduleTranslationLayoutRefresh(owner);
    });
}

/** 在 MutationObserver 的同一个渲染检查点内重挂已有译文或容忍无害属性漂移。 */
export function tryRepairBilingualTranslationArtifact(
    node: HTMLElement,
    state: TranslationState,
    reconcileLayout?: (owner: HTMLElement) => boolean,
): BilingualArtifactRepairResult {
    if (
        states.get(node) !== state ||
        state.phase !== 'translated' ||
        state.mode !== 'bilingual' ||
        state.kind !== 'content' ||
        !node.isConnected || !isTranslationApplicationShellPolicyCurrent(node, state) ||
        state.sourceStructureDirty ||
        !inlineCodeReplaySourceIsCurrent(node, state) ||
        !currentBilingualSourceStructureMatches(node, state)
    ) return 'not-repairable';

    const wrapper = state.bilingualContent;
    const directOwnedArtifacts = Array.from(node.children)
        .filter((child) => child.matches('[data-fr-translation-owned="true"]')) as HTMLElement[];
    const directWrappers = directOwnedArtifacts.filter((child) => child.matches(BILINGUAL_ARTIFACT_SELECTOR));
    const currentArtifact = directOwnedArtifacts.length === 1 && directWrappers.length === 1
        ? directWrappers[0] : undefined;
    if (currentArtifact) {
        const trust = bilingualArtifactTrust(currentArtifact, state);
        if (trust === 'trusted') {
            if (currentArtifact !== wrapper) releaseReboundBilingualRendering(currentArtifact, state);
            state.bilingualContent = currentArtifact;
            state.bilingualOuterHTML = currentArtifact.outerHTML;
            refreshOwnershipIndex(node, state);
            return 'repaired';
        }
        if (trust === 'drift') {
            if (currentArtifact !== wrapper) {
                releaseReboundBilingualRendering(currentArtifact, state);
                state.bilingualOuterHTML = currentArtifact.outerHTML;
            }
            state.bilingualContent = currentArtifact;
            refreshOwnershipIndex(node, state);
            return 'tolerated';
        }
    }
    const detachedTrustedWrapper = wrapper?.parentNode === null &&
        isTrustedBilingualArtifactWithHostClass(wrapper, state) ? wrapper : undefined;
    const trustedTemplate = state.bilingualContentTemplate;
    if (!trustedTemplate || !isTrustedBilingualArtifactWithHostClass(trustedTemplate, state)) {
        return 'not-repairable';
    }
    if (isTranslationSourceStructureOverflow(state.sourceStructureSignature)) {
        rebindOverflowSourceTextNodes(node, state);
    }
    const artifactWasTampered = directOwnedArtifacts.length > 0 ||
        Boolean(wrapper && wrapper.parentNode !== null) || Boolean(wrapper && !detachedTrustedWrapper);
    if (!consumeBilingualArtifactHostWriteBudget(node, state, artifactWasTampered)) {
        directOwnedArtifacts.forEach((artifact) => artifact.remove());
        if (wrapper?.parentNode) wrapper.remove();
        return 'capitulated';
    }

    directOwnedArtifacts.forEach((artifact) => artifact.remove());
    if (wrapper?.parentNode) wrapper.remove();
    const content = detachedTrustedWrapper ?? trustedTemplate.cloneNode(true) as HTMLElement;
    releaseReboundBilingualRendering(content, state);
    if (state.bilingualBeforeSource) node.insertBefore(content, node.firstChild);
    else node.appendChild(content);
    if (reconcileLayout && !reconcileLayout(node)) {
        content.remove();
        return 'rejected-after-write';
    }
    state.bilingualContent = content;
    state.bilingualOuterHTML = content.outerHTML;
    state.renderedStyleAttribute = node.getAttribute('style');
    state.renderedClassAttribute = node.getAttribute('class');
    refreshOwnershipIndex(node, state);
    return 'repaired';
}

function currentTranslationOwnerIsProtected(owner: HTMLElement, state: TranslationState): boolean {
    const identityOwner = state.syntheticSegment ? state.syntheticHost : owner;
    if (!identityOwner?.isConnected || !isTranslationApplicationShellPolicyCurrent(identityOwner, state)) return true;
    const options = getCurrentTranslationCore(state.scope).textOptions({
        allowTopLevelApplicationShell: state.allowTopLevelApplicationShell, protectedElement: identityOwner,
    });
    let current: Element | null = identityOwner;
    let depth = 0;
    while (current && depth < SOURCE_MUTATION_ANCESTOR_DEPTH_BUDGET) {
        if (isProtectedDescendantElement(current, false, options)) return true;
        current = getComposedParent(current);
        depth += 1;
    }
    return current !== null;
}

function mutationChangesDescendantEligibility(
    mutation: MutationRecord,
    hasForceTranslateAdapters = getCurrentTranslationCore().adapters.some(adapter => adapter.forceTranslate?.length),
): boolean {
    if (mutation.type !== 'attributes' || mutation.target.nodeType !== 1) return false;
    if (hasForceTranslateAdapters) return true;
    if (mutation.attributeName === 'class') {
        return semanticStructureClasses(mutation.oldValue) !==
            semanticStructureClasses((mutation.target as Element).getAttribute('class'));
    }
    if (mutation.attributeName === 'style') {
        return semanticVisibilityStyle(mutation.target as Element, mutation.oldValue) !==
            semanticVisibilityStyle(
                mutation.target as Element,
                (mutation.target as Element).getAttribute('style'),
            );
    }
    return true;
}

function flushTranslationLayoutRefreshOwner(
    owner: HTMLElement,
    ensureTruncation: (target: HTMLElement) => boolean,
    invalidateBatchCaches: () => void,
): void {
    const state = states.get(owner);
    if (!state) return;
    if (bilingualLifecycleExternallyManaged?.()) {
        if (isExternalLayoutOwnerEligible(owner)) ensureTruncation(owner);
        return;
    }
    if (!owner.isConnected) {
        if (state.phase === 'loading' && !state.controller.signal.aborted) state.layoutDetachedDiscard = true;
        discardTranslation(owner, state);
        invalidateBatchCaches();
        return;
    }
    if (state.kind === 'content' && currentTranslationOwnerIsProtected(owner, state)) {
        restoreTranslation(owner);
        invalidateBatchCaches();
        return;
    }
    if (state.phase === 'translated' && state.mode === 'bilingual' && state.kind === 'content') {
        if (!currentBilingualSourceStructureMatches(owner, state)) {
            if (bilingualSkeletonRefreshHandler?.(owner, state)) {
                invalidateBatchCaches();
                return;
            }
            restoreTranslation(owner);
            invalidateBatchCaches();
            return;
        }
        const previousWrapper = state.bilingualContent;
        const wasAttached = previousWrapper?.parentNode === owner;
        const repair = tryRepairBilingualTranslationArtifact(owner, state);
        if ((repair === 'repaired' || repair === 'tolerated') && !(wasAttached && state.bilingualContent === previousWrapper)) {
            invalidateBatchCaches();
        }
        if (repair !== 'repaired' && repair !== 'tolerated') {
            if (repair === 'capitulated') bilingualArtifactCapitulationHandler?.(owner, state);
            restoreTranslation(owner);
            invalidateBatchCaches();
            return;
        }
    }
    if (state.sourceStructureDirty) {
        restoreTranslation(owner);
        invalidateBatchCaches();
        return;
    }

    const expectedArtifact = state.phase === "translated" && state.mode === "bilingual"
        ? state.bilingualContent
        : state.phase === "loading"
            ? state.spinner
            : state.phase === "error"
                ? state.retryWrapper
                : undefined;
    if (expectedArtifact && expectedArtifact.parentNode !== owner) {
        restoreTranslation(owner);
        invalidateBatchCaches();
        return;
    }

    if (state.phase === "translated" && state.mode === "bilingual" &&
        state.kind === "content" && state.bilingualContent?.parentNode === owner &&
        !ensureTruncation(owner)) {
        restoreTranslation(owner);
        invalidateBatchCaches();
    }
}

function flushPendingLayoutRefreshes(): void {
    layoutRefreshBatchScheduled = false;
    if (pendingLayoutRefreshes.size === 0) return;
    const batch = Array.from(pendingLayoutRefreshes);
    pendingLayoutRefreshes.clear();
    // 全文接管模式下统一走分波批处理，避免逐 owner 读写交替触发同步回流。
    if (bilingualLifecycleExternallyManaged?.()) {
        const externalOwners = batch.filter(isExternalLayoutOwnerEligible);
        if (externalOwners.length > 0) ensureTranslationTruncationLayoutsBatch(externalOwners);
        return;
    }
    const ensureTruncation = createTranslationTruncationLayoutBatch();
    let readCache = createSynchronousDomReadCache();
    const invalidateBatchCaches = () => {
        bumpLayoutStyleVersion();
        readCache = createSynchronousDomReadCache();
        setActiveDomReadCache(readCache);
    };
    for (const owner of batch) {
        const versionBefore = getLayoutStyleVersion();
        withSynchronousDomReadCache(readCache, () =>
            flushTranslationLayoutRefreshOwner(owner, ensureTruncation, invalidateBatchCaches),
        );
        if (getLayoutStyleVersion() !== versionBefore) readCache = createSynchronousDomReadCache();
    }
}

function scheduleTranslationLayoutRefresh(owner: HTMLElement): void {
    if (pendingLayoutRefreshes.has(owner)) return;
    pendingLayoutRefreshes.add(owner);
    if (layoutRefreshBatchScheduled) return;
    layoutRefreshBatchScheduled = true;
    const enqueue = globalThis.queueMicrotask ?? ((callback: VoidFunction) => Promise.resolve().then(callback));
    enqueue(flushPendingLayoutRefreshes);
}

function createTranslationLayoutRootObserver(root: TranslationLayoutObserverRoot): TranslationLayoutRootObserver | undefined {
    const document = root.nodeType === 9 ? root as Document : (root as ShadowRoot).ownerDocument;
    const Observer = document.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    const target = root.nodeType === 9 ? (root as Document).documentElement : root;
    if (typeof Observer !== "function" || !target) return undefined;
    const owners = new Set<WeakRef<HTMLElement>>();
    const rootRef = new WeakRef(root);
    const targetRef = new WeakRef(target);

    const observer = new Observer((mutations) => {
        if (bilingualLifecycleExternallyManaged?.()) return;
        bilingualOwnerRemountHandler?.(mutations);
        const checkedEligibilityElements = new Set<Element>();
        let hasForceTranslateAdapters: boolean | undefined;
        mutations.forEach((mutation) => {
            const mutationOwner = stateOwnerForMutation(mutation, owners);
            if (mutationOwner) {
                const state = states.get(mutationOwner);
                if (state) dirtyOverflowOwnerForMutation(mutationOwner, state, mutation);
                scheduleTranslationLayoutRefresh(mutationOwner);
            }
            if (mutation.type === "childList") {
                mutation.removedNodes.forEach((removed) => {
                    getTranslationOwnersForRemovedNode(removed)
                        .forEach((owner) => scheduleTranslationLayoutRefresh(owner));
                });
                return;
            }
            if (mutation.type !== "attributes" || mutation.target.nodeType !== 1) return;

            const element = mutation.target as HTMLElement;
            const override = sharedLayoutOverrides.get(element);
            if (mutation.attributeName === "style" && override &&
                element.getAttribute("style") === override.renderedStyleAttribute) return;

            getTranslationOwnersForIndexedNode(element).forEach((owner) => {
                const state = states.get(owner);
                if (state && (element === owner || state.layoutWatchElements?.has(element))) {
                    scheduleTranslationLayoutRefresh(owner);
                }
            });
            if (!checkedEligibilityElements.has(element)) {
                hasForceTranslateAdapters ??= getCurrentTranslationCore().adapters.some(adapter => adapter.forceTranslate?.length);
                if (mutationChangesDescendantEligibility(mutation, hasForceTranslateAdapters)) {
                    checkedEligibilityElements.add(element);
                    owners.forEach((ref) => {
                        const owner = ref.deref();
                        const state = owner ? states.get(owner) : undefined;
                        if (!owner || !state) {
                            owners.delete(ref);
                            return;
                        }
                        if (pendingLayoutRefreshes.has(owner)) return;
                        const identityOwner = state.syntheticSegment ? state.syntheticHost : owner;
                        if (identityOwner && element.contains(identityOwner)) {
                            scheduleTranslationLayoutRefresh(owner);
                        }
                    });
                }
            }
        });
    });
    const attributeFilter = getSiteAdapterAttributeFilter(
        getCurrentTranslationCore().adapters.filter(adapter => adapter.forceTranslate?.length),
        ["style", "class", "id", ...SOURCE_STRUCTURE_ATTRIBUTES],
    );
    const options: MutationObserverInit = {
        childList: true,
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        ...(attributeFilter ? {attributeFilter} : {}),
        characterData: true,
    };
    const paused = Boolean(bilingualLifecycleExternallyManaged?.());
    if (!paused) observer.observe(target, options);

    // resize 闭包仅对 ShadowRoot/target/entry 持有 WeakRef，避免 window 强引用 ShadowRoot 导致 SPA 内存泄漏。
    const view = document.defaultView;
    let resizeFrame: number | undefined;
    let entryRef: WeakRef<TranslationLayoutRootObserver> | undefined;
    const cancelPendingResize = () => {
        if (resizeFrame !== undefined) {
            view?.cancelAnimationFrame?.(resizeFrame);
            resizeFrame = undefined;
        }
    };
    const releaseResizeListener = () => {
        cancelPendingResize();
        view?.removeEventListener("resize", handleResize);
    };
    const cleanupDetached = (): boolean => {
        const currentEntry = entryRef?.deref();
        const liveRoot = rootRef.deref();
        if (!currentEntry) {
            releaseResizeListener();
            return true;
        }
        if (!liveRoot || isDetachedShadowRoot(liveRoot)) {
            disposeLayoutObserverEntry(currentEntry, liveRoot);
            return true;
        }
        return false;
    };
    const runResizeRefresh = (flushImmediately: boolean) => {
        if (cleanupDetached()) return;
        const currentEntry = entryRef!.deref()!;
        const liveRoot = rootRef.deref()!;
        const liveOwners: HTMLElement[] = [];
        owners.forEach((ref) => {
            const owner = ref.deref();
            if (!owner || !states.has(owner)) {
                owners.delete(ref);
                return;
            }
            liveOwners.push(owner);
        });
        if (owners.size === 0) {
            disposeLayoutObserverEntry(currentEntry, liveRoot);
            return;
        }
        if (bilingualLifecycleExternallyManaged?.()) {
            const externalOwners = liveOwners.filter(isExternalLayoutOwnerEligible);
            if (externalOwners.length > 0) ensureTranslationTruncationLayoutsBatch(externalOwners);
            return;
        }
        if (flushImmediately) {
            liveOwners.forEach((owner) => pendingLayoutRefreshes.add(owner));
            flushPendingLayoutRefreshes();
            return;
        }
        liveOwners.forEach((owner) => scheduleTranslationLayoutRefresh(owner));
    };
    const handleResize = () => {
        const liveRoot = rootRef.deref();
        if (liveRoot && isDetachedShadowRoot(liveRoot)) {
            cleanupDetached();
            return;
        }
        if (typeof view?.requestAnimationFrame === "function" && typeof view.cancelAnimationFrame === "function") {
            if (resizeFrame !== undefined) return;
            resizeFrame = view.requestAnimationFrame(() => {
                resizeFrame = undefined;
                runResizeRefresh(true);
            });
            return;
        }
        runResizeRefresh(false);
    };
    view?.addEventListener("resize", handleResize);
    const entry: TranslationLayoutRootObserver = {
        observer,
        owners,
        releaseResizeListener,
        cancelPendingResize,
        rootRef,
        targetRef,
        options,
        paused,
        ref: undefined as unknown as WeakRef<TranslationLayoutRootObserver>,
    };
    entryRef = new WeakRef(entry);
    entry.ref = entryRef;
    return entry;
}

function retainTranslationLayoutRoot(owner: HTMLElement, root: TranslationLayoutObserverRoot): void {
    let observerState = layoutObserversByRoot.get(root);
    if (!observerState) {
        observerState = createTranslationLayoutRootObserver(root);
        if (!observerState) return;
        layoutObserversByRoot.set(root, observerState);
        layoutObserverEntries.add(observerState.ref);
    }
    observerState.owners.add(trackActiveNode(owner));
}

function releaseTranslationLayoutRoot(owner: HTMLElement, root: TranslationLayoutObserverRoot): void {
    const observerState = layoutObserversByRoot.get(root);
    if (!observerState) return;
    const ownerRef = activeRefsByNode.get(owner);
    if (ownerRef) observerState.owners.delete(ownerRef);
    for (const ref of observerState.owners) {
        const candidate = ref.deref();
        if (candidate && states.has(candidate)) return;
        observerState.owners.delete(ref);
    }
    disposeLayoutObserverEntry(observerState, root);
}

const discardDisconnectedOwner = (owner: HTMLElement, state: TranslationState): void => {
    discardTranslation(owner, state);
};

export function hasTranslationLayoutOverride(element: HTMLElement): boolean {
    return liveSharedTranslationLayoutOverride(element, discardDisconnectedOwner) !== undefined;
}

function updateTranslationLayoutObservers(
    owner: HTMLElement,
    state: TranslationState,
    watchElements: ReadonlySet<HTMLElement>,
): void {
    const previousRoots = state.layoutObserverRoots ?? new Set<TranslationLayoutObserverRoot>();
    const nextRoots = translationLayoutObserverRoots(owner, watchElements);
    previousRoots.forEach((root) => {
        if (!nextRoots.has(root)) releaseTranslationLayoutRoot(owner, root);
    });
    nextRoots.forEach((root) => {
        if (!previousRoots.has(root)) retainTranslationLayoutRoot(owner, root);
    });
    state.layoutObserverRoots = nextRoots;
}

export function acquireTranslationLayoutOverride(
    owner: HTMLElement,
    element: HTMLElement,
    overrides: readonly TranslationLayoutStyleOverride[],
): boolean {
    return acquireSharedTranslationLayoutOverride(owner, element, overrides, discardDisconnectedOwner);
}

export function reconcileTranslationLayoutOverrides(owner: HTMLElement): boolean {
    return reconcileSharedTranslationLayoutOverrides(owner, discardDisconnectedOwner);
}

interface PreparedTranslationLayoutOwner {
    owner: HTMLElement;
    state: TranslationState;
    chain: HTMLElement[];
    releasedAnyOverride: boolean;
    heightBoundary: boolean;
    branch: HTMLElement;
}

function prepareTranslationLayoutOwner(
    owner: HTMLElement,
    measurements: TranslationLayoutMeasurements,
): PreparedTranslationLayoutOwner | null {
    const state = states.get(owner);
    if (!state || !owner.isConnected) return null;
    refreshBilingualSourceLayout(owner, state);
    synchronizeTranslationLayoutMeasurements(measurements);

    const ancestors = translationLayoutAncestorChain(owner);
    const previousWatch = state.layoutWatchElements;
    let watchChanged = !previousWatch || previousWatch.size !== ancestors.length;
    if (!watchChanged) {
        for (const ancestor of ancestors) {
            if (!previousWatch!.has(ancestor)) { watchChanged = true; break; }
        }
    }
    const watchElements = watchChanged ? new Set(ancestors) : previousWatch!;
    if (watchChanged) state.layoutWatchElements = watchElements;
    refreshOwnershipIndex(owner, state);
    const ownerRootNode = owner.getRootNode();
    const ownerObserverRoot = ownerRootNode.nodeType === 9
        ? ownerRootNode as Document
        : ownerRootNode.nodeType === 11 && "host" in ownerRootNode
            ? ownerRootNode as ShadowRoot
            : undefined;
    if (watchChanged || !state.layoutObserverRoots?.size ||
        (ownerObserverRoot && !state.layoutObserverRoots.has(ownerObserverRoot))) {
        updateTranslationLayoutObservers(owner, state, watchElements);
    }

    const chain = [owner, ...ancestors];
    let releasedAnyOverride = false;
    for (const element of Array.from(state.layoutOverrideElements ?? [])) {
        if (!chain.includes(element)) {
            releaseTranslationLayoutOverride(owner, state, element);
            releasedAnyOverride = true;
        }
    }
    if (!reconcileTranslationLayoutOverrides(owner)) return null;
    synchronizeTranslationLayoutMeasurements(measurements);
    const hasBilingualContent = state.mode === "bilingual" && state.kind === "content" && (
        (Boolean(state.bilingualContent?.isConnected) &&
            state.bilingualContent!.classList.contains('fluent-read-bilingual-content') &&
            state.bilingualContent!.getAttribute('data-fr-translation-owned') === 'true' &&
            owner.contains(state.bilingualContent!)) ||
        Boolean(owner.querySelector(BILINGUAL_ARTIFACT_SELECTOR))
    );
    return {owner, state, chain, releasedAnyOverride, heightBoundary: !hasBilingualContent, branch: owner};
}

function collectElementLayoutActions(
    ctx: PreparedTranslationLayoutOwner,
    element: HTMLElement,
    measurements: TranslationLayoutMeasurements,
    onRelease: (target: HTMLElement) => void,
    onAcquire: (owner: HTMLElement, target: HTMLElement, overrides: readonly TranslationLayoutStyleOverride[]) => void,
): void {
    if (sharedLayoutOverrides.has(element)) onAcquire(ctx.owner, element, []);
    const elementIsBoundary = isTranslationHeightBoundary(element, measurements);
    const mediaMixedAncestor = isMediaMixedHeightContainer(element, ctx.branch);
    if (elementIsBoundary || mediaMixedAncestor) onRelease(element);
    if (hasActiveTranslationTruncation(element, measurements)) {
        const lineClamp = hasActiveTranslationLineClamp(element, measurements);
        const overrides = mediaMixedAncestor
            ? (lineClamp ? translationLineClampStyleOverrides : [])
            : lineClamp
                ? [...translationTruncationStyleOverrides, ...resolveTranslationHeightStyleOverrides(element, ctx.branch, measurements)]
                : translationTruncationStyleOverrides;
        if (overrides.length > 0) onAcquire(ctx.owner, element, overrides);
    }
    ctx.heightBoundary ||= elementIsBoundary;
    if (!ctx.heightBoundary && !mediaMixedAncestor && hasTranslationHeightOverflow(element, ctx.branch, measurements)) {
        const heightOverrides = resolveTranslationHeightStyleOverrides(element, ctx.branch, measurements);
        if (heightOverrides.length > 0) onAcquire(ctx.owner, element, heightOverrides);
    }
    ctx.branch = element;
}

/** 从内向外解除实际截断及高度溢出，保留滚动/定位边界，并释放重挂后过期的租约。 */
export function ensureTranslationTruncationLayout(
    owner: HTMLElement,
    measurements: TranslationLayoutMeasurements = createTranslationLayoutMeasurements(),
): boolean {
    const ctx = prepareTranslationLayoutOwner(owner, measurements);
    if (!ctx) return false;
    for (const element of ctx.chain) {
        collectElementLayoutActions(
            ctx,
            element,
            measurements,
            (target) => { releaseTranslationHeightOverride(target); synchronizeTranslationLayoutMeasurements(measurements); },
            (actionOwner, target, overrides) => { acquireTranslationLayoutOverride(actionOwner, target, overrides); synchronizeTranslationLayoutMeasurements(measurements); },
        );
    }
    if (ctx.releasedAnyOverride) refreshOwnershipIndex(ctx.owner, ctx.state);
    const reconciled = reconcileTranslationLayoutOverrides(ctx.owner);
    synchronizeTranslationLayoutMeasurements(measurements);
    return reconciled;
}

/** 同一同步挂载批次共享祖先读数；每次布局写入立即失效，不跨任务复用。 */
export function createTranslationTruncationLayoutBatch(): (owner: HTMLElement) => boolean {
    const measurements = createTranslationLayoutMeasurements();
    return (owner) => ensureTranslationTruncationLayout(owner, measurements);
}

/** 按祖先深度分波读写分离解除截断：每波统一读完所有元素后再统一写入，保留先内后外语义并避免 O(B×D) 同步重排。 */
export function ensureTranslationTruncationLayoutsBatch(owners: readonly HTMLElement[]): boolean[] {
    if (owners.length === 0) return [];
    const measurements = createTranslationLayoutMeasurements();
    if (owners.length === 1) return [ensureTranslationTruncationLayout(owners[0]!, measurements)];
    return withSynchronousDomReadCache(
        getActiveDomReadCache() ?? createSynchronousDomReadCache(),
        () => {
            const results = new Array<boolean>(owners.length).fill(false);
            const active: Array<{index: number; ctx: PreparedTranslationLayoutOwner}> = [];
            let maxDepth = 0;
            for (let index = 0; index < owners.length; index += 1) {
                const ctx = prepareTranslationLayoutOwner(owners[index]!, measurements);
                if (!ctx) continue;
                if (ctx.chain.length > maxDepth) maxDepth = ctx.chain.length;
                active.push({index, ctx});
            }
            for (let depth = 0; depth < maxDepth; depth += 1) {
                const pendingReleases = new Set<HTMLElement>();
                const pendingAcquires: Array<{owner: HTMLElement; element: HTMLElement; overrides: readonly TranslationLayoutStyleOverride[]}> = [];
                for (const {ctx} of active) {
                    if (depth >= ctx.chain.length) continue;
                    collectElementLayoutActions(
                        ctx,
                        ctx.chain[depth]!,
                        measurements,
                        (target) => { pendingReleases.add(target); },
                        (actionOwner, target, overrides) => { pendingAcquires.push({owner: actionOwner, element: target, overrides}); },
                    );
                }
                for (const target of pendingReleases) releaseTranslationHeightOverride(target);
                for (const item of pendingAcquires) acquireTranslationLayoutOverride(item.owner, item.element, item.overrides);
                if (pendingReleases.size > 0 || pendingAcquires.length > 0) synchronizeTranslationLayoutMeasurements(measurements);
            }
            for (const {index, ctx} of active) {
                if (ctx.releasedAnyOverride) refreshOwnershipIndex(ctx.owner, ctx.state);
                results[index] = reconcileTranslationLayoutOverrides(ctx.owner);
            }
            synchronizeTranslationLayoutMeasurements(measurements);
            return results;
        },
    );
}

function releaseTranslationLayoutOverrides(owner: HTMLElement, state: TranslationState): void {
    state.layoutObserverRoots?.forEach((root) => releaseTranslationLayoutRoot(owner, root));
    state.layoutObserverRoots = undefined;
    Array.from(state.layoutOverrideElements ?? [])
        .forEach((element) => releaseTranslationLayoutOverride(owner, state, element));
    state.layoutOverrideElements?.clear();
    state.layoutWatchElements = undefined;
}

function removeExtensionNode(node: Node | undefined): void {
    if (node?.parentNode) node.parentNode.removeChild(node);
}

function clearState(node: HTMLElement): void {
    const previousState = states.get(node);
    states.delete(node);
    clearOwnershipIndex(node);
    const ref = activeRefsByNode.get(node);
    if (ref) activeNodeRefs.delete(ref);
    activeRefsByNode.delete(node);
    notifyTranslationStateChange(node, undefined, previousState);
}

function unwrapSyntheticSegment(node: HTMLElement, state: TranslationState): void {
    if (!state.syntheticSegment || !node.parentNode) return;
    const parent = node.parentNode;
    while (node.firstChild) parent.insertBefore(node.firstChild, node);
    parent.removeChild(node);
}

function restoreOriginalStyle(node: HTMLElement, state: TranslationState): void {
    if (state.originalStyleAttribute === null && node.getAttribute("style") === "") {
        bumpLayoutStyleVersion();
        node.removeAttribute("style");
        return;
    }
    if (state.renderedStyleAttribute === undefined) return;
    if (node.getAttribute("style") !== state.renderedStyleAttribute ||
        state.originalStyleAttribute === state.renderedStyleAttribute) return;
    bumpLayoutStyleVersion();
    if (state.originalStyleAttribute === null) node.removeAttribute("style");
    else node.setAttribute("style", state.originalStyleAttribute);
}

function restoreOriginalClass(node: HTMLElement, state: TranslationState): void {
    if (state.renderedClassAttribute === undefined) return;
    clearTranslationFailedHost(node);
}

/** 恢复单个节点并清理状态。 */
export function restoreTranslation(node: HTMLElement): boolean {
    const state = states.get(node);
    if (!state) return false;
    teardownAttempt(node, state, true);
    return true;
}

/** 丢弃一个已经失效的请求，但保留站点在请求期间写入的内容。 */
export function discardTranslation(node: HTMLElement, state: TranslationState): boolean {
    if (states.get(node) !== state) return false;
    teardownAttempt(node, state, false);
    return true;
}

/** 清理前解包宿主克隆产生的无主 single-slot，同时保留精确注册给活跃 owner 的真实槽。 */
export function unwrapUnownedSingleTextSlots(root: Node): void {
    const slots: Element[] = [];
    if (root.nodeType === 1 && (root as Element).matches(SINGLE_TEXT_SLOT_SELECTOR)) slots.push(root as Element);
    const queryRoot = root as Node & ParentNode;
    if (typeof queryRoot.querySelectorAll === 'function') {
        slots.push(...Array.from(queryRoot.querySelectorAll(SINGLE_TEXT_SLOT_SELECTOR)));
    }
    slots.forEach((slot) => {
        if (!slot.parentNode || states.has(slot as HTMLElement) ||
            getTranslationOwnersForIndexedNode(slot).some((owner) =>
                states.get(owner)?.singleTextSlotHosts?.some(({host}) => host === slot))) return;
        const parent = slot.parentNode;
        while (slot.firstChild) parent.insertBefore(slot.firstChild, slot);
        parent.removeChild(slot);
    });
}

function teardownAttempt(node: HTMLElement, state: TranslationState, restoreTextSlots: boolean): void {
    state.generation += 1;
    state.controller.abort();
    compactOriginalTooltipLifecycle?.unregister(node);

    unwrapOwnedSingleTextSlots(node, state);
    if (singleSlotCreated && node.childElementCount > 0) unwrapUnownedSingleTextSlots(node);

    removeExtensionNode(state.spinner);
    removeExtensionNode(state.settledSpinner);
    removeExtensionNode(state.bilingualContent);
    removeExtensionNode(state.retryWrapper);
    Array.from(node.children ?? [])
        .filter((child) => child.matches('[data-fr-translation-owned="true"]') &&
            !child.matches(SINGLE_TEXT_SLOT_SELECTOR))
        .forEach((artifact) => artifact.remove());
    releaseTranslationLayoutOverrides(node, state);

    if (restoreTextSlots && state.textSlotsApplied) {
        state.originalTextValues.forEach(({node: textNode, value}) => {
            if (!node.contains(textNode)) return;
            const translatedValue = state.translatedTextValues?.get(textNode);
            if (translatedValue === undefined || textNode.nodeValue === translatedValue) {
                textNode.nodeValue = value;
            }
        });
        const controlValue = state.controlValue;
        if (controlValue?.translated !== undefined &&
            node.getAttribute(controlValue.attribute) === controlValue.translated) {
            if (controlValue.originalAbsent) node.removeAttribute(controlValue.attribute);
            else node.setAttribute(controlValue.attribute, controlValue.original);
        }
    }
    if (state.controlValue?.implicitOptionValue) restoreImplicitOptionValue(node);

    detachTooltipPassthrough(node);
    if (state.originalTooltipTranslationAttribute !== undefined &&
        node.getAttribute('data-fr-tooltip-translation-active') === 'true') {
        if (state.originalTooltipTranslationAttribute === null) node.removeAttribute('data-fr-tooltip-translation-active');
        else node.setAttribute('data-fr-tooltip-translation-active', state.originalTooltipTranslationAttribute);
    }
    cleanupListViewHeadingBilingualMarker(node);
    restoreOriginalStyle(node, state);
    restoreOriginalClass(node, state);
    clearState(node);
    unwrapSyntheticSegment(node, state);
}

/** 提交实时文本前，把恢复快照原子绑定到已校验的当前来源节点。 */
export function setLiveTranslationSourceSnapshot(node: HTMLElement, textNodes: readonly Text[]): void {
    const state = states.get(node);
    if (!state) return;
    state.sourceTextNodes = [...textNodes];
    state.sourceHTML = node.innerHTML;
    state.originalTextValues = textNodes.map((textNode) => ({node: textNode, value: textNode.nodeValue ?? ""}));
}

export function setTextSlotsApplied(node: HTMLElement, translatedTextNodes?: readonly Text[]): void {
    const state = states.get(node);
    if (state) {
        state.textSlotsApplied = true;
        state.translatedTextNodes = translatedTextNodes
            ? [...translatedTextNodes]
            : state.originalTextValues.map(({node: textNode}) => textNode);
        state.translatedTextValues = new WeakMap(
            state.originalTextValues.map(({node: textNode}) => [textNode, textNode.nodeValue ?? ""]),
        );
    }
}

/** 按钮型 input 的译文写入属性后没有 Text 槽；用空文本槽集合复用同一套已渲染判定。 */
export function setControlValueApplied(node: HTMLElement, text: string): void {
    const state = states.get(node);
    if (!state?.controlValue) return;
    state.controlValue = {...state.controlValue, translated: text};
    setTextSlotsApplied(node, []);
}

export function setSingleTextSlotHosts(node: HTMLElement, hosts: readonly HTMLElement[]): void {
    const state = states.get(node);
    if (!state) return;
    if (hosts.length > 0) singleSlotCreated = true;
    const originalValues = new WeakMap(
        state.originalTextValues.map(({node: textNode, value}) => [textNode, value]),
    );
    state.singleTextSlotHosts = hosts.flatMap((host) => {
        const source = Array.from(host.childNodes).find((child): child is Text => child.nodeType === 3);
        if (!source) return [];
        return [{host, source, sourceValue: originalValues.get(source) ?? source.nodeValue ?? ""}];
    });
    refreshOwnershipIndex(node, state);
}

function unwrapOwnedSingleTextSlots(node: HTMLElement, state: TranslationState): void {
    state.singleTextSlotHosts?.forEach(({host}) => {
        const parent = host.parentNode;
        if (!parent || !node.contains(host)) return;
        while (host.firstChild) parent.insertBefore(host.firstChild, host);
        parent.removeChild(host);
    });
}

/** 只撤下当前显示工件，保留 generation、原始节点、请求身份和恢复原文所有权。 */
export function resetTranslationPresentation(node: HTMLElement, state: TranslationState, mode: TranslationDisplayMode): void {
    compactOriginalTooltipLifecycle?.hide(node);
    unwrapOwnedSingleTextSlots(node, state);
    state.bilingualContent?.remove();
    releaseTranslationLayoutOverrides(node, state);
    state.singleTextSlotHosts = undefined;
    state.bilingualContent = undefined;
    state.bilingualContentTemplate = undefined;
    state.bilingualHTML = undefined;
    state.bilingualOuterHTML = undefined;
    state.textSlotsApplied = undefined;
    state.translatedTextNodes = undefined;
    state.translatedTextValues = undefined;
    state.mode = mode;
    refreshOwnershipIndex(node, state);
}

/** 标记当前代的正文 owner 在双语模式下改用紧凑单译文；状态换代后由新请求重新判定。 */
export function setCompactSingle(node: HTMLElement): void {
    const state = states.get(node);
    if (state) state.compactSingle = true;
}

/** 恢复所有由指定节点翻译状态机管理的节点。 */
export function restoreAllTranslations(): void {
    const nodes: HTMLElement[] = [];
    forEachActiveNode((node) => nodes.push(node));
    withFullPageRestorationAnchors(() => nodes.forEach((node) => restoreTranslation(node)), nodes);
    cancelQueuedFullPageCommits();
    compactOriginalTooltipLifecycle?.cleanup();
    cleanupSingleSlotCopy();
    resetViewportScrollDirections();
}
