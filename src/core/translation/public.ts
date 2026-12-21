/**
 * @file src/core/translation/public.ts
 *
 * 文件职责：作为翻译候选核心的唯一公共入口，稳定暴露候选类、类型和经过批准的 DOM、布局、序列化能力。
 * 主要内容：相同译文保留原文且不重复展示；导出 TranslationCandidateCore、站点 registry、语言解析、表单与 `<option>` 安全保护、双语紧凑控件降级及紧裁切回退判定、文本槽序列化、文档字面值与数学表达式保护、同步布局测量上下文及声明式适配器，隐藏 internal.ts 等实现细节。 聚合导出保留生产实际消费的公共能力。
 * 模块边界：本文件属于可独立测试的 core 候选领域；可以读取传入 DOM 以计算结果，但不访问配置存储、不调用 provider、不注册页面监听器，也不负责译文渲染或 feature 生命周期。
 */

export {hasDistinctTranslation} from './result';
export {createInlineCodePacket, type InlineCodePacket} from './inlineCodeProtocol';


export {
    getTranslationCandidateKey,
    selectPreferredTranslationCandidate,
    TranslationCandidateCore,
} from './engine';
export type {TranslationDiscoveryStep} from './engine';
export {
    getElementTagName,
    getComposedParent,
    maxComposedAncestorDepth,
    getOpenShadowRoots,
    getTranslatableControlValueAttribute,
    isProtectedDescendantElement,
    isTopLevelApplicationShell,
} from './dom';
export type {TranslationTextProtectionOptions} from './dom';
export {
    IMPLICIT_OPTION_VALUE_ATTR,
    getImplicitOptionValue,
    preserveImplicitOptionValue,
    restoreImplicitOptionValue,
} from './formSafety';
export {
    hasTightBilingualClip,
    isCompactSingleTranslationCandidate,
    isLongOrMultiSentenceProseText,
    shouldUseSingleTranslationInBilingualMode,
} from './layout';
export {
    createTranslationTextProtectionCache,
    extractTranslationText,
    extractTranslationTextFromNodes,
    isMeaningfulTranslationText,
    isTranslationTextElementProtected,
    normalizeTranslationText,
    setMinimumTranslationTextLength,
} from './text';
export type {TranslationTextProtectionCache} from './text';
export {createTranslationLayoutMeasurements} from './layoutMeasurements';
export type {TranslationLayoutMeasurements} from './layoutMeasurements';
export {
    applyTranslationsToSnapshot,
    buildSingleTranslationSlots,
    buildWholeBlockTranslationSource,
    collectLiveTranslationTextSlots,
    createTranslationSourceSnapshot,
    hasActiveTranslationLineClamp,
    hasActiveTranslationTruncation,
    parseTranslationSlots,
    serializeTranslationSlots,
    translationTruncationStyleOverrides,
} from './serialization';
export type {
    SerializedTranslationSlots,
    TranslationSourceSnapshot,
    TranslationStyleOverride,
    TranslationTextSlot,
    WholeBlockTranslationSourceOptions,
} from './serialization';
export {createDeclarativeAdapter} from './adapters/declarative';
export {
    getCurrentTranslationCore,
    createCurrentTranslationResolverBatch,
    setCurrentTranslationAdapters,
    setCurrentTranslationExcludedSelectors,
    setCurrentTranslationSidebarRegions,
    resolveTranslationCandidateAtPoint,
} from './current';
export type * from './types';
export {findDocumentLiteralTerms} from './documentLiterals';
export {protectDocumentMathText} from './documentMathProtection';
export {normalizeParagraphTranslationSource, unwrapSoftLineBreaks, unwrapWrappedParagraphs} from './wrappedParagraphs';
export {DocumentInlineMarkerError, documentInlineMarkerRanges, normalizeDocumentInlineMarkers, validateDocumentInlineMarkers} from './documentInlineMarkers';
export type {DocumentInlineValidationContext} from './documentInlineMarkers';
