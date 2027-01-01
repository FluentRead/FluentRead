/**
 * @file src/features/selection-translation/core.ts
 * 文件职责：聚合导出划词翻译的纯交互、方向状态、开放 Shadow DOM 选区解析、受保护内容过滤与弹窗锚点定位领域模块。
 * 主要内容：作为纯导出门面，统一转发 domain/directionAndState、domain/shadowSelection、domain/selectionFilter 与 domain/popupPosition 的全部公开函数与类型。
 * 模块边界：仅作模块再导出，不含可执行业务逻辑，不监听 document selection、不发消息、不渲染 Vue 或播放音频。
 */

export {
    selectionReverseTarget,
    selectionTargetShortLabel,
    buildSelectionTargetOptions,
    resolveSelectionDirection,
    SelectionRequestTokenGate,
    canUseBundledDictionaryFallback,
    resolveSelectionDictionaryFallback,
    resolveSelectionVocabularyAnswer,
    getSelectionPresentationDelayRemaining,
    reconcileSelectionPresentation,
    isSameLanguage,
    normalizeSpeechLanguage,
    type SelectionContentRequest,
    type SelectionTargetLanguageOption,
    type SelectionDirectionInput,
    type SelectionDirection,
    type SelectionAnswerCandidate,
    type SelectionPresentationState,
    type SelectionPresentationTrigger,
} from './domain/directionAndState';

export {
    collectEventShadowRoots,
    resolveActiveSelection,
    type ResolvedSelection,
    type ResolveActiveSelectionOptions,
} from './domain/shadowSelection';

export {
    normalizeSelectionText,
    summarizeSelectionContext,
    readSelectionParts,
    readSelectionText,
    translateSelectionParts,
    isSelectionExcludedTagName,
    isSingleStrayLetterSelection,
    getEditableSelectionRoot,
    shouldIgnoreSelection,
    type SelectionTextPart,
} from './domain/selectionFilter';

export {
    MIN_MOUSE_SELECTION_DRAG_PX,
    MULTI_CLICK_MAX_INTERVAL_MS,
    MULTI_CLICK_MAX_DISTANCE_PX,
    MOUSE_DOWN_CORRELATION_WINDOW_MS,
    isPureModifierSelectionShortcut,
    createPendingModifierShortcutTracker,
    createMouseSelectionGestureTracker,
    shouldAutoTriggerMouseSelection,
    isKeyboardSelectionKeydown,
    isSameSelectionIdentity,
    type PureModifierSelectionShortcut,
    type ModifierKeyEventInput,
    type PendingModifierShortcutTracker,
    type MousePointerPoint,
    type MouseDownDetailInput,
    type MouseSelectionGesture,
    type MouseSelectionDecisionOptions,
    type MouseSelectionGestureTracker,
    type SelectionGestureIdentity,
} from './domain/selectionGesture';

export {
    filterSelectionClientRects,
    chooseSelectionRect,
    getSelectionPopupAnchor,
    calculateSelectionPopupPosition,
    type SelectionRect,
    type PopupSize,
    type ViewportSize,
    type PopupPosition,
    type SelectionPopupPositionOptions,
} from './domain/popupPosition';

export {
    collectOpenShadowRoots,
    computeZoomScale,
    scanTextAtPoint,
    type PointTextScan,
} from './domain/caretTextScanner';
