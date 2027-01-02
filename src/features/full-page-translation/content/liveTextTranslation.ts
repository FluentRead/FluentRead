/**
 * @file src/features/full-page-translation/content/liveTextTranslation.ts
 * 文件职责：按候选类型、展示模式和识别范围选择文本槽请求，保留异步提交所需的来源与译文快照。
 * 主要内容：合并当前范围的网站禁译覆盖，精确相同译文和有同目标或排除语言证据的排版回显保留原文且不重复展示；冻结整个请求与回退链路的配置，透传合成行内段的自有扩展边界以避免在提取文本槽、构建快照或整段语言预检时误将自身过滤为空；为正文双语与仅译文统一构造可无损拍平多槽的整段原文与整块请求（仅译文保留可点击链接与原生换行不拍平），对简单行内代码在双语与仅译文均发起整句占位试探，对无法拍平的多槽候选在逐槽回退前完成整段语言预检跳过，为交互控件构造带前后缀的实时 Text 槽结果，为按钮型 input 构造属性替换结果，统一传递取消、重试、范围与会话参数。
 * 模块边界：本文件不管理 DOM 状态、不决定候选、不监听 mutation；runtime 负责 generation 校验和最终渲染。
 */
import {
    buildSingleTranslationSlots,
    buildWholeBlockTranslationSource,
    collectLiveTranslationTextSlots,
    createInlineCodePacket,
    createTranslationSourceSnapshot,
    getCurrentTranslationCore,
    getTranslatableControlValueAttribute,
    normalizeParagraphTranslationSource,
    normalizeTranslationText,
} from '@/src/core/translation/public';
import type {InlineCodePacket, TranslationScope, TranslationTextProtectionOptions, TranslationTextSlot} from '@/src/core/translation/public';
import {createSynchronousDomReadCache, getActiveDomReadCache, getCachedComputedStyle, readControlValueSource, withSynchronousDomReadCache} from '@/src/core/translation/dom';
import {shouldSkipTranslationForTarget} from '@/src/core/language/detect';
import {extractTranslationText} from '@/src/core/translation/text';
import {hasDistinctTargetTranslation as hasDistinctTranslation} from '@/src/core/translation/targetResult';
import {isClearlyWrongLanguageResponse, isUnchangedTranslationResponse} from '@/src/core/translation/resultValidation';
import type {TranslationQueueSession} from '@/src/services/translation/queue';
import {allowsPageSourceLanguage, copyFullPageTranslationConfigSnapshot} from './translationConfigSnapshot';
import {isPersonalCorrectionEnabled, lookupPersonalCorrection, type PersonalCorrectionSnapshot} from './personalCorrections';
import * as translationRequest from './translationRequest';
import type {
    FullPageTranslationConfigSnapshot,
    FullPageTranslationSessionCache,
} from './translationRequest';

export interface LiveTextTranslationResult {
    kind: 'live-text';
    complete: boolean;
    changed: boolean;
    sources: readonly string[];
    translations: readonly string[];
    nodes: readonly Text[];
    slots: readonly {node: Text; text: string}[];
    inlineCodePacket?: InlineCodePacket;
    staleInlineCode?: true;
}

export interface ControlValueTranslationResult {
    kind: 'control-value';
    /** 承载按钮标签的属性名；恢复原文与复验都以同一属性为准。 */
    attribute: string;
    complete: boolean;
    changed: boolean;
    sources: readonly string[];
    translations: readonly string[];
    /** 写回宿主属性的最终文本。 */
    text: string;
}

/** 宿主以 pre 系列保留源码换行时，文本里的换行也是可见断行，整段原文需要原样保留。 */
function preservesSourceNewlines(node: HTMLElement): boolean {
    const whiteSpace = getCachedComputedStyle(node)?.whiteSpace ?? '';
    return /^(?:pre|pre-wrap|pre-line|break-spaces)$/u.test(whiteSpace);
}

/**
 * 把多槽候选改成一次整块请求：整段原文作为单个 origin 送出，整段译文落到首个槽位、
 * 其余槽位留空，由 applyTranslationsToSnapshot 按纯文本渲染。跨语系翻译时逐片段请求
 * 会得到脱离上下文的碎片译文，这里以牺牲译文侧的内联格式换取通顺的整段译文。
 * 只有骨架可无损拍平（无行内代码、受保护术语、公式、图片等）时才整块请求；
 * 返回 null 表示整块请求不可用，调用方仍按槽位请求；译文与原段相同时返回原文数组，
 * 让上层直接判定为未变化，不再重复请求。
 */
async function translateSnapshotAsWholeBlock(
    node: HTMLElement,
    origins: readonly string[],
    source: string,
    snapshot: FullPageTranslationConfigSnapshot,
    signal?: AbortSignal,
    queueSession?: TranslationQueueSession,
    fullPageSession?: FullPageTranslationSessionCache,
    forceFailedRequest = false,
): Promise<string[] | null> {
    const [translation = ''] = await translationRequest.translateTextSlots(
        [source], snapshot, signal, queueSession, fullPageSession, forceFailedRequest,
        ...(snapshot.enableAIContext || (fullPageSession && snapshot.enableAIMultiSegment) ? [node] : []),
    );
    if (!normalizeTranslationText(translation)) return null;
    if (!hasDistinctTranslation(source, translation, snapshot.targetLanguage, snapshot.excludedLanguages)) return [...origins];
    return origins.map((_, index) => index === 0 ? translation : '');
}

/**
 * 按钮型 input 没有可写入的 Text 节点，只能整体替换属性文本。
 * 这与其他控件的产品语义一致：按钮尺寸由宿主样式钉死，只呈现译文，不做双语对照。
 */
export async function translateControlValue(
    node: HTMLElement,
    attribute: string,
    snapshot: FullPageTranslationConfigSnapshot,
    signal?: AbortSignal,
    queueSession?: TranslationQueueSession,
    fullPageSession?: FullPageTranslationSessionCache,
    forceFailedRequest = false,
): Promise<ControlValueTranslationResult> {
    const source = readControlValueSource(node, attribute);
    const translations = await translationRequest.translateTextSlots(
        [source], snapshot, signal, queueSession, fullPageSession, forceFailedRequest,
        ...(snapshot.enableAIContext || (fullPageSession && snapshot.enableAIMultiSegment) ? [node] : []),
    );
    const text = translations[0] ?? source;
    return {
        kind: 'control-value',
        attribute,
        complete: translations.length === 1,
        changed: hasDistinctTranslation(source, text, snapshot.targetLanguage, snapshot.excludedLanguages),
        sources: [source],
        translations,
        text,
    };
}

export async function translateLiveText(
    node: HTMLElement,
    snapshot: FullPageTranslationConfigSnapshot,
    signal?: AbortSignal,
    queueSession?: TranslationQueueSession,
    fullPageSession?: FullPageTranslationSessionCache,
    protectionOptions?: TranslationTextProtectionOptions,
    forceFailedRequest = false,
    scope?: TranslationScope,
    ignoredExtensionElement?: Element,
    precollectedParts?: readonly TranslationTextSlot[],
): Promise<LiveTextTranslationResult> {
    protectionOptions = getCurrentTranslationCore(scope).textOptions(protectionOptions);
    const parts = precollectedParts ?? collectLiveTranslationTextSlots(
        node,
        getCurrentTranslationCore(scope).shouldStayOriginal,
        ignoredExtensionElement,
        protectionOptions,
    );
    if (parts.length === 0) return {
        kind: 'live-text',
        complete: false,
        changed: false,
        sources: [],
        translations: [],
        nodes: [],
        slots: [],
    };

    const origins = parts.map((part) => part.source);
    const preserveNewlines = preservesSourceNewlines(node);
    const requestOrigins = origins.map((origin) => normalizeParagraphTranslationSource(origin, preserveNewlines));
    const translations = await translationRequest.translateTextSlots(
        requestOrigins,
        snapshot,
        signal,
        queueSession,
        fullPageSession,
        forceFailedRequest,
        ...(snapshot.enableAIContext || (fullPageSession && snapshot.enableAIMultiSegment) ? [node] : []),
    );
    const changed = translations.some((translation, index) =>
        hasDistinctTranslation(requestOrigins[index]!, translation, snapshot.targetLanguage, snapshot.excludedLanguages),
    );

    return {
        kind: 'live-text',
        complete: translations.length === origins.length,
        changed,
        sources: origins,
        translations,
        nodes: parts.map((part) => part.node),
        slots: parts.map((part, index) => ({
            node: part.node,
            text: `${part.prefix}${translations[index] ?? part.source}${part.suffix}`,
        })),
    };
}

export type TranslationResult = (LiveTextTranslationResult | ControlValueTranslationResult | {
    kind: 'snapshot';
    sources: readonly string[];
    translations: readonly string[];
    inlineCodePacket?: InlineCodePacket;
    staleInlineCode?: true;
}) & {personalCorrection?: PersonalCorrectionSnapshot};

/** 统一冻结候选范围；异步期间其他会话的范围变化不能改变本次请求的文本槽。 */
export async function createTranslationRequest(
    node: HTMLElement,
    kind: 'content' | 'control',
    mode: 'bilingual' | 'single',
    snapshot: FullPageTranslationConfigSnapshot,
    signal?: AbortSignal,
    queueSession?: TranslationQueueSession,
    fullPageSession?: FullPageTranslationSessionCache,
    protectionOptions?: TranslationTextProtectionOptions,
    forceFailedRequest = false,
    scope?: TranslationScope,
    getIgnoredArtifact?: () => Element | undefined,
    ignoredExtensionElement?: Element,
    precollectedParts?: readonly TranslationTextSlot[],
    onTokenDelta?: (delta: string, accumulated: string) => void,
): Promise<TranslationResult> {
    const core = getCurrentTranslationCore(scope);
    protectionOptions = core.textOptions(protectionOptions);
    snapshot = copyFullPageTranslationConfigSnapshot(snapshot);
    const controlValueAttribute = getTranslatableControlValueAttribute(node);
    if (controlValueAttribute) {
        return translateControlValue(node, controlValueAttribute, snapshot, signal,
            queueSession, fullPageSession, forceFailedRequest);
    }
    if (kind === 'control') {
        return translateLiveText(node, snapshot, signal, queueSession, fullPageSession,
            protectionOptions, forceFailedRequest, scope, ignoredExtensionElement, precollectedParts);
    }
    const prepared = withSynchronousDomReadCache(
        getActiveDomReadCache() ?? createSynchronousDomReadCache(),
        () => {
            const parts = precollectedParts ?? collectLiveTranslationTextSlots(node, core.shouldStayOriginal,
                ignoredExtensionElement, protectionOptions);
            const origins = parts.map((part) => part.source);
            if (origins.length === 0) return null;
            const preserveNewlines = preservesSourceNewlines(node);
            const requestOrigins = origins.map((origin) => normalizeParagraphTranslationSource(origin, preserveNewlines));
            let source: string | null = null;
            let inlineCodePacket: InlineCodePacket | null = null;
            if (origins.length > 1 || (mode === 'bilingual' && import.meta.env.BROWSER !== 'userscript' && isPersonalCorrectionEnabled())) {
                const skeleton = createTranslationSourceSnapshot(node, core.shouldStayOriginal, ignoredExtensionElement,
                    protectionOptions, core.shouldOmitFromTranslation);
                const skeletonMatches = skeleton.slots.length === origins.length
                    && skeleton.slots.every((slot, index) => slot.source === origins[index]);
                if (skeletonMatches) {
                    // 仅译文不展示原文副本：保留可点击链接与原生 <br> 换行不拍平，其余纯行内强调整段送翻以保持完整语境。
                    source = origins.length === 1 && !skeleton.clone.firstElementChild ? requestOrigins[0]!
                        : buildWholeBlockTranslationSource(skeleton, {
                            preserveNewlines,
                            ...(mode === 'single' ? {preserveInteractiveAndBreaks: true} : {}),
                        });
                    if (!source) {
                        inlineCodePacket = createInlineCodePacket(node, skeleton, core.shouldStayOriginal, {
                            targetLanguage: snapshot.targetLanguage, protectionOptions, getIgnoredArtifact,
                        });
                    }
                }
            }
            return {parts, origins, requestOrigins, source, inlineCodePacket};
        },
    );
    if (!prepared) {
        return mode === 'single'
            ? {kind: 'live-text', complete: false, changed: false, sources: [], translations: [], nodes: [], slots: []}
            : {kind: 'snapshot', sources: [], translations: []};
    }
    const {parts, origins, requestOrigins, inlineCodePacket} = prepared;
    let {source} = prepared;
    if (source && !allowsPageSourceLanguage(snapshot, source)) source = null;
    const personalCorrection = mode === 'bilingual' && import.meta.env.BROWSER !== 'userscript' && source
        ? await lookupPersonalCorrection(node, source, snapshot.sourceLanguage, snapshot.targetLanguage, signal) : undefined;
    if (personalCorrection?.translation) {
        const discourseLanguageKey = snapshot.enableAIContext ? JSON.stringify([
            snapshot.service, snapshot.model, snapshot.sourceLanguage, snapshot.targetLanguage,
            snapshot.glossaryRevision, snapshot.glossaryIds,
            ...(snapshot.compositeConnectionFingerprint ? [snapshot.compositeConnectionFingerprint] : []),
        ]) : undefined;
        return {kind: 'snapshot', sources: origins,
            translations: origins.map((_, index) => index === 0 ? personalCorrection.translation! : ''),
            personalCorrection: {...personalCorrection, ...(discourseLanguageKey ? {discourseLanguageKey} : {})}};
    }
    const finish = (
        translations: readonly string[],
        options: {inlineCodePacket?: InlineCodePacket; changed?: boolean} = {},
    ): TranslationResult => {
        if (mode === 'single') {
            const changed = options.changed ?? translations.some((translation, index) =>
                hasDistinctTranslation(requestOrigins[index]!, translation, snapshot.targetLanguage, snapshot.excludedLanguages));
            return {
                kind: 'live-text',
                complete: translations.length === origins.length,
                changed,
                sources: origins,
                translations,
                nodes: parts.map((part) => part.node),
                slots: buildSingleTranslationSlots(node, parts, translations),
                ...(options.inlineCodePacket ? {inlineCodePacket: options.inlineCodePacket} : {}),
            };
        }
        return {
            kind: 'snapshot',
            sources: origins,
            translations,
            ...(options.inlineCodePacket ? {inlineCodePacket: options.inlineCodePacket}
                : import.meta.env.BROWSER !== 'userscript' && personalCorrection
                    ? {personalCorrection: {...personalCorrection, baseline: [...translations]}} : {}),
        };
    };
    if (parts.length > 1 && source) {
        const wholeBlock = await translateSnapshotAsWholeBlock(node, origins, source, snapshot, signal, queueSession,
            fullPageSession, forceFailedRequest);
        if (wholeBlock) {
            return finish(wholeBlock, {changed: wholeBlock.some((translation, index) => translation !== origins[index])});
        }
    }
    if (inlineCodePacket) {
        let languageSkipped = false;
        const translated = await translationRequest.tryTranslateInlineCodeSentence(inlineCodePacket.source,
            inlineCodePacket.decode, snapshot, signal, queueSession, inlineCodePacket.isCurrent,
            () => { languageSkipped = true; });
        if (!inlineCodePacket.isCurrent()) {
            return mode === 'single'
                ? {kind: 'live-text', complete: false, changed: false, sources: origins, translations: [], nodes: parts.map(part => part.node), slots: [], staleInlineCode: true}
                : {kind: 'snapshot', sources: origins, translations: [], staleInlineCode: true};
        }
        if (languageSkipped) return finish(origins, {changed: false});
        if (translated?.length === origins.length &&
            !isUnchangedTranslationResponse(origins.join(' '), translated.join(' ')) &&
            !isClearlyWrongLanguageResponse(origins.join(' '), translated.join(' '), snapshot.targetLanguage) &&
            translated.some((text, index) => hasDistinctTranslation(origins[index]!, text, snapshot.targetLanguage, snapshot.excludedLanguages))) {
            return finish(translated, {inlineCodePacket, changed: true});
        }
    } else if (parts.length > 1 && !source) {
        const detectionText = extractTranslationText(node, core.shouldStayOriginal, ignoredExtensionElement,
            {...protectionOptions, includeInlineCodeForLanguage: true});
        if (shouldSkipTranslationForTarget(detectionText, snapshot.targetLanguage, snapshot.excludedLanguages)
            || ('shouldSkipTranslationWithEvidence' in translationRequest
                && await translationRequest.shouldSkipTranslationWithEvidence(detectionText, snapshot.targetLanguage, snapshot.excludedLanguages, signal))) {
            return finish(origins, {changed: false});
        }
    }
    const batchOwner = snapshot.enableAIContext || (fullPageSession && snapshot.enableAIMultiSegment) ? node : undefined;
    const tokenDelta = mode === 'bilingual' && requestOrigins.length === 1 ? onTokenDelta : undefined;
    const translations = tokenDelta
        ? await translationRequest.translateTextSlots(
            requestOrigins, snapshot, signal, queueSession, fullPageSession, forceFailedRequest, batchOwner, tokenDelta,
        )
        : await translationRequest.translateTextSlots(
            requestOrigins, snapshot, signal, queueSession, fullPageSession, forceFailedRequest,
            ...(batchOwner ? [batchOwner] as const : [] as const),
        );
    return finish(translations);
}
