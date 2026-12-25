/**
 * @file src/features/full-page-translation/content/displayMode.ts
 * 文件职责：复用已提交的原译文槽即时切换网页双语、仅译文、上下顺序与原文字体对齐，保留宿主原文身份与恢复能力。
 * 主要内容：复验来源及现有工件后，仅替换扩展自己的双语容器或闭合 Shadow 文本槽；普通网页优先应用网站仅译文偏好，沿用冻结的语言与样式，明确同步当前译文位置与原文字体对齐开关，单语顺序变化仅更新重放偏好，字体对齐切换触发原位重绘并撤下旧尺寸隔离，同值回声不遍历页面；模式切换跳过显式快捷方案，校订更新可原位重绘当前模式；紧凑单译文 owner 始终保持单译文，并与交互控件一起按请求的展示模式登记原文提示；双语工件在同批截断复核后若仍被紧裁切则原位降级为紧凑单译文。
 * 模块边界：不请求 provider、不修改会话配置、不创建消息或订阅；content 现有配置订阅与 runtime 提交入口调用本模块。
 */
import {applyTranslationsToSnapshot, buildSingleTranslationSlots, collectLiveTranslationTextSlots, createTranslationSourceSnapshot,
    getCurrentTranslationCore, hasTightBilingualClip, isCompactSingleTranslationCandidate, type TranslationCandidate,
    type TranslationTextProtectionOptions} from '@/src/core/translation/public';
import {config} from '@/src/services/config/store';
import {resolveSiteTranslationDisplay, type SiteTranslationDisplayConfig} from '@/src/core/site-rules/domain';
import {refreshBilingualTranslationSkeleton} from './bilingualReplay';
import {cleanupCompactOriginalTooltip, hideCompactOriginalTooltip, registerCompactOriginalTooltip,
    unregisterCompactOriginalTooltip} from './compactOriginalTooltip';
import {appendBilingualTranslation, appendSingleTranslationSlots, runAfterBilingualRenderCommit,
    withBilingualRenderCommitBatch} from './renderer';
import {getTranslationOwnersWithin, getTranslationState, releaseDocumentBilingualRenderingContainment, resetTranslationPresentation,
    setBilingualContent, setCompactOriginalTooltipLifecycle, setCompactSingle, setLiveTranslationSourceSnapshot, setRenderedStyleAttribute,
    setSingleTextSlotHosts, type TranslationState} from './state';
import {getTranslationStateProtectionBoundary, getTranslationTextProtectionOptions,
    isTranslationArtifactCurrent, statefulSourceAndTextSlotsAreCurrent} from './translationStability';
import {withFullPageViewportAnchor} from './viewportStability';

type TranslationDisplayMode = 'single' | 'bilingual';
type TightBilingualClipMeasurements = Parameters<typeof hasTightBilingualClip>[1];

// 原文提示只由本模块登记；状态层经注入钩子在换代、恢复、丢弃与全量恢复时注销和清理，避免依赖 UI 配置。
setCompactOriginalTooltipLifecycle({
    unregister: unregisterCompactOriginalTooltip,
    hide: hideCompactOriginalTooltip,
    cleanup: cleanupCompactOriginalTooltip,
});

const COMPACT_ORIGINAL_SKIPPED_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg']);

/**
 * 惰性读取原文：按钮型 input 读取属性原值；其余紧凑正文与交互控件按 DOM 顺序遍历轻 DOM
 * （跳过脚本/样式/SVG 与非单译文槽的扩展工件，并进入 `.fluent-read-single-slot` 读取原 Text），
 * 控件实时替换槽映射回翻译前原值、未改写的受保护行内节点保留当前文本，直接拼接以保持宿主词间空白。
 */
function readCompactOriginalText(node: HTMLElement, state: TranslationState): string | null {
    let raw: string;
    if (state.controlValue) {
        raw = state.controlValue.original;
    } else {
        const originalValues = state.kind === 'control' && state.textSlotsApplied
            ? new Map(state.originalTextValues.map(({node: textNode, value}) => [textNode, value]))
            : undefined;
        const chunks: string[] = [];
        const stack: Node[] = [node];
        while (stack.length > 0) {
            const current = stack.pop()!;
            if (current.nodeType === 3) {
                const textNode = current as Text;
                chunks.push(originalValues?.get(textNode) ?? textNode.data);
                continue;
            }
            if (current.nodeType !== 1) continue;
            const element = current as Element;
            if (element !== node && (COMPACT_ORIGINAL_SKIPPED_TAGS.has(element.localName) ||
                (element.getAttribute('data-fr-translation-owned') === 'true' &&
                    !element.classList.contains('fluent-read-single-slot')))) continue;
            for (let index = current.childNodes.length - 1; index >= 0; index -= 1) {
                stack.push(current.childNodes[index]!);
            }
        }
        raw = chunks.length > 0
            ? chunks.join('')
            : (state.originalTextValues.map(({value}) => value).join('') || state.sourceText);
    }
    const text = raw.replace(/[\s\u3000]+/gu, ' ').trim();
    return text || null;
}

/**
 * 按请求的展示模式维护原文提示：仅已提交的交互控件或紧凑单译文正文在双语请求下登记，
 * 其余情况（仅译文、加载/失败、已脱离）一律注销。读取时复验状态仍是登记时的同一代。
 */
export function syncCompactOriginalTooltip(node: HTMLElement, requestedMode: TranslationDisplayMode): void {
    const state = getTranslationState(node);
    if (!state || state.phase !== 'translated' || !node.isConnected || requestedMode !== 'bilingual' ||
        (state.kind !== 'control' && !state.compactSingle)) {
        unregisterCompactOriginalTooltip(node);
        return;
    }
    registerCompactOriginalTooltip(node, () => getTranslationState(node) === state ? readCompactOriginalText(node, state) : null);
}

/**
 * 渲染前的紧凑单译文判定：双语请求中受单行截断、紧凑高度裁切或位于 flex/grid 按钮链接内的整块短标签
 * 改用单译文槽，避免双语行撑破或被宿主裁掉；合成行内段、手动分块与控件保持请求的展示模式。
 */
export function resolveCandidateDisplayMode(candidate: TranslationCandidate, displayMode: TranslationDisplayMode,
    protectionOptions?: TranslationTextProtectionOptions, shouldStayOriginal?: (element: Element) => boolean): TranslationDisplayMode {
    return displayMode === 'bilingual' && candidate.kind === 'content' && !candidate.nodes?.length && !candidate.manualChunk &&
        isCompactSingleTranslationCandidate(candidate.element, protectionOptions, shouldStayOriginal) ? 'single' : displayMode;
}

function getProtectionOptionsWithSlots(
    node: HTMLElement,
    state: TranslationState,
    protection: TranslationTextProtectionOptions | undefined = getTranslationTextProtectionOptions(state.allowTopLevelApplicationShell, node, state.scope),
): TranslationTextProtectionOptions {
    return {
        ...protection,
        sourceTextSlotHosts: new Set((state.singleTextSlotHosts || []).map(({host}) => host)),
    };
}

/** 按目标模式复用已提交的原译文槽重绘当前工件；不触碰原文提示登记。 */
function prepareTranslationDisplayMode(node: HTMLElement, state: TranslationState, mode: TranslationDisplayMode,
    refresh: boolean, translationBeforeOriginal?: boolean): {
        node: HTMLElement;
        state: TranslationState;
        mode: TranslationDisplayMode;
        currentReplay: NonNullable<TranslationState['bilingualReplay']>;
        parts: ReturnType<typeof collectLiveTranslationTextSlots>;
        core: ReturnType<typeof getCurrentTranslationCore>;
        boundary: ReturnType<typeof getTranslationStateProtectionBoundary>;
        protection: TranslationTextProtectionOptions | undefined;
    } | 'order-only' | null {
    const replay = state.bilingualReplay;
    const orderChanged = translationBeforeOriginal !== undefined && Boolean(replay?.translationBeforeOriginal) !== translationBeforeOriginal;
    if (!node.isConnected || state.kind !== 'content' || state.phase !== 'translated' || !replay ||
        (!refresh && state.mode === mode && !orderChanged)) return null;
    if ((!statefulSourceAndTextSlotsAreCurrent(node, state) && !refreshBilingualTranslationSkeleton(node, state)) ||
        !isTranslationArtifactCurrent(node, state)) return null;
    const core = getCurrentTranslationCore(state.scope);
    const boundary = getTranslationStateProtectionBoundary(node, state);
    const protection = getTranslationTextProtectionOptions(state.allowTopLevelApplicationShell, node, state.scope);
    const parts = collectLiveTranslationTextSlots(node, core.shouldStayOriginal, boundary,
        getProtectionOptionsWithSlots(node, state, protection));
    if (parts.length !== replay.sources.length || replay.translations.length !== parts.length ||
        parts.some((part, index) => part.source !== replay.sources[index])) return null;

    const currentReplay = orderChanged ? {...replay, translationBeforeOriginal} : replay;
    if (orderChanged && !refresh && state.mode === mode && mode === 'single') {
        state.bilingualReplay = currentReplay;
        return 'order-only';
    }
    return {node, state, mode, currentReplay, parts, core, boundary, protection};
}

function commitPreparedTranslationDisplayMode(
    prepared: Exclude<ReturnType<typeof prepareTranslationDisplayMode>, 'order-only' | null>,
    deferClipCheck?: HTMLElement[],
): void {
    const {node, state, mode, currentReplay, parts, core, boundary, protection} = prepared;
    state.bilingualReplay = currentReplay;
    resetTranslationPresentation(node, state, mode);
    if (mode === 'single') {
        setLiveTranslationSourceSnapshot(node, parts.map(({node: source}) => source));
        setSingleTextSlotHosts(node, appendSingleTranslationSlots(node,
            buildSingleTranslationSlots(node, parts, currentReplay.translations), currentReplay));
    } else {
        // 必须先解包自有文本槽：原始 Text 身份不变，安全骨架仍从当前宿主属性构建。
        const snapshot = createTranslationSourceSnapshot(node, core.shouldStayOriginal, boundary,
            protection, core.shouldOmitFromTranslation);
        const text = applyTranslationsToSnapshot(snapshot, currentReplay.translations);
        const content = appendBilingualTranslation(node, text, {...currentReplay,
            sourceSkeleton: snapshot.clone, sourceText: currentReplay.sources.join('\n')});
        setBilingualContent(node, content, currentReplay);
    }
    setRenderedStyleAttribute(node);
    // 重新挂出的双语译文在截断复核与渲染隔离完成后再检查紧裁切，必要时降级为紧凑单译文。
    if (mode === 'bilingual') {
        if (deferClipCheck) deferClipCheck.push(node);
        else runAfterBilingualRenderCommit(() => reconcileTightBilingualClip(node));
    }
}

function presentTranslationDisplayMode(node: HTMLElement, state: TranslationState, mode: TranslationDisplayMode,
    refresh: boolean, translationBeforeOriginal?: boolean): boolean {
    const prepared = prepareTranslationDisplayMode(node, state, mode, refresh, translationBeforeOriginal);
    if (!prepared) return false;
    if (prepared === 'order-only') return true;
    withFullPageViewportAnchor(() => commitPreparedTranslationDisplayMode(prepared), [node]);
    return true;
}

/**
 * 请求与显示解耦：显式模式覆盖默认沿用本次请求，顶部翻译条主动切换时允许原位覆盖。
 * 紧凑单译文 owner 始终保持单译文；请求的展示模式只决定是否为其（及交互控件）登记原文提示。
 */
export function syncTranslationDisplayMode(node: HTMLElement, state: TranslationState, display: number, refresh = false,
    translationBeforeOriginal?: boolean, forceOverride = false): boolean {
    // 显式快捷方案只约束显示模式；全局上下顺序与字体对齐仍应能应用于其现有结果，顶部条主动切换时放行。
    // 紧凑单译文与交互控件均以请求模式决定原文提示，顶部条强制切换后记住最新请求模式避免后续非强制同步回弹。
    const overridden = Boolean(state.bilingualReplay?.displayModeOverridden || state.displayModeOverridden);
    const requestedMode: TranslationDisplayMode = overridden && !forceOverride
        ? (state.requestedDisplayMode ?? (state.compactSingle ? 'bilingual' : state.mode))
        : display === 0 ? 'single' : 'bilingual';
    if (forceOverride) state.requestedDisplayMode = requestedMode;
    if (state.kind === 'content' && state.phase === 'translated' && state.mode === 'single' &&
        requestedMode === 'bilingual' && !state.compactSingle && !state.syntheticSegment && node.isConnected &&
        isCompactSingleTranslationCandidate(node, getProtectionOptionsWithSlots(node, state), getCurrentTranslationCore(state.scope).shouldStayOriginal)) {
        setCompactSingle(node);
    }
    const presented = presentTranslationDisplayMode(node, state, state.compactSingle ? 'single' : requestedMode,
        refresh, translationBeforeOriginal);
    if (state.kind === 'control' || state.compactSingle) syncCompactOriginalTooltip(node, requestedMode);
    return presented;
}

/** 校订底稿更新只重绘当前模式，显式快捷方案的模式、请求身份与原文提示登记保持不变。 */
export function refreshTranslationPresentation(node: HTMLElement, state: TranslationState): boolean {
    return presentTranslationDisplayMode(node, state, state.mode, true);
}

/**
 * 双语提交后的批量紧裁切回退：先统一只读测量全部候选，再统一降级为紧凑单译文，
 * 避免每段交替读写触发布局抖动。无法重绘时撤销标记，保持现有双语工件。
 */
export function reconcileTightBilingualClipsBatch(
    nodes: readonly HTMLElement[],
    measurements?: TightBilingualClipMeasurements,
): number {
    const toDowngrade: Array<{node: HTMLElement; state: TranslationState}> = [];
    for (const node of nodes) {
        const state = getTranslationState(node);
        if (!state || state.phase !== 'translated' || state.mode !== 'bilingual' || state.kind !== 'content' ||
            state.compactSingle || !state.bilingualReplay || !node.isConnected) continue;
        if (hasTightBilingualClip(node, measurements)) toDowngrade.push({node, state});
    }
    if (toDowngrade.length === 0) return 0;
    const preparedList: Array<{
        node: HTMLElement;
        state: TranslationState;
        prepared: Exclude<ReturnType<typeof prepareTranslationDisplayMode>, 'order-only' | null>;
    }> = [];
    for (const {node, state} of toDowngrade) {
        setCompactSingle(node);
        const prepared = prepareTranslationDisplayMode(node, state, 'single', false);
        if (!prepared || prepared === 'order-only') {
            state.compactSingle = undefined;
            continue;
        }
        preparedList.push({node, state, prepared});
    }
    let downgraded = 0;
    if (preparedList.length > 0) {
        withFullPageViewportAnchor(() => withBilingualRenderCommitBatch(() => {
            for (const {node, prepared} of preparedList) {
                commitPreparedTranslationDisplayMode(prepared);
                // 仅当前显示为双语时才会进入此处，因此请求的展示模式就是双语。
                syncCompactOriginalTooltip(node, 'bilingual');
                downgraded += 1;
            }
        }), preparedList.map(({node}) => node));
    }
    return downgraded;
}

/**
 * 双语提交后的紧裁切回退：外部样式表把短标签固定在单行高度并裁掉双语内容时，
 * 原位改用紧凑单译文并释放布局租约；无法重绘时撤销标记，保持现有双语工件。
 */
export function reconcileTightBilingualClip(node: HTMLElement, measurements?: TightBilingualClipMeasurements): boolean {
    return reconcileTightBilingualClipsBatch([node], measurements) > 0;
}

let cachedSiteDisplayHref: string | undefined;
let cachedSiteDisplayMode: number | undefined;
let cachedSiteDisplayDomains: readonly string[] = [];
let cachedSiteDisplayResult = 0;

function sameDomainEntries(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

/** 缓存当前页面地址与站点仅译文名单的解析结果，避免每段译文提交时重复运行域名解析。 */
export function resolveCurrentSiteTranslationDisplay(
    settings: SiteTranslationDisplayConfig,
    href: string = typeof location === 'undefined' ? '' : location.href,
): number {
    const domains = settings.translationOnlyDomains ?? [];
    if (domains.length === 0) return settings.display;
    if (cachedSiteDisplayHref === href
        && cachedSiteDisplayMode === settings.display
        && sameDomainEntries(cachedSiteDisplayDomains, domains)) {
        return cachedSiteDisplayResult;
    }
    const resolved = resolveSiteTranslationDisplay(settings, href);
    cachedSiteDisplayHref = href;
    cachedSiteDisplayMode = settings.display;
    cachedSiteDisplayDomains = domains.slice();
    cachedSiteDisplayResult = resolved;
    return resolved;
}

/** 迟到的安全骨架重放完成后补齐当前显示偏好，避免同值配置去重留下旧模式。 */
export function refreshTranslationDisplayMode(node: HTMLElement, state: TranslationState): boolean {
    if (!refreshBilingualTranslationSkeleton(node, state)) return false;
    syncTranslationDisplayMode(node, state, resolveCurrentSiteTranslationDisplay(config), false, config.translationBeforeOriginal);
    return true;
}

/** 只遍历现有活动所有者，包含开放 ShadowRoot；拆分为「只读准备 → 统一写入 → 批后收尾」三阶段消除交替回流。 */
export function syncPageTranslationDisplayMode(display: number, translationBeforeOriginal?: boolean, refresh = false, forceOverride = false): void {
    const owners = getTranslationOwnersWithin(document);
    if (owners.length === 0) return;
    // 阶段 1：统一只读准备，先完成紧凑单译文判定与来源快照读取，不穿插 DOM 写入。
    const preparedWrites: Array<Exclude<ReturnType<typeof prepareTranslationDisplayMode>, 'order-only' | null>> = [];
    const tooltipUpdates: Array<{owner: HTMLElement; requestedMode: TranslationDisplayMode}> = [];
    for (const owner of owners) {
        const state = getTranslationState(owner)!;
        const overridden = Boolean(state.bilingualReplay?.displayModeOverridden || state.displayModeOverridden);
        const requestedMode: TranslationDisplayMode = overridden && !forceOverride
            ? (state.requestedDisplayMode ?? (state.compactSingle ? 'bilingual' : state.mode))
            : display === 0 ? 'single' : 'bilingual';
        if (forceOverride) state.requestedDisplayMode = requestedMode;
        let markedCompactSingle = false;
        const orderChanged = translationBeforeOriginal !== undefined
            && Boolean(state.bilingualReplay?.translationBeforeOriginal) !== translationBeforeOriginal;
        if (state.kind === 'content' && state.phase === 'translated' && state.mode === 'single' &&
            requestedMode === 'bilingual' && !state.compactSingle && !state.syntheticSegment && owner.isConnected &&
            isCompactSingleTranslationCandidate(owner, getProtectionOptionsWithSlots(owner, state), getCurrentTranslationCore(state.scope).shouldStayOriginal)) {
            setCompactSingle(owner);
            markedCompactSingle = true;
        }
        const prepared = prepareTranslationDisplayMode(owner, state, state.compactSingle ? 'single' : requestedMode,
            refresh, translationBeforeOriginal);
        if (markedCompactSingle && !prepared && (refresh || orderChanged || !state.bilingualReplay)) {
            state.compactSingle = undefined;
        }
        if (prepared && prepared !== 'order-only') preparedWrites.push(prepared);
        if (state.kind === 'control' || state.compactSingle) tooltipUpdates.push({owner, requestedMode});
    }
    // 阶段 2 & 3：统一 DOM 写入 + 批后单次批量紧裁切复核。
    const pendingClipChecks: HTMLElement[] = [];
    withFullPageViewportAnchor(() => withBilingualRenderCommitBatch(() => {
        for (const prepared of preparedWrites) {
            commitPreparedTranslationDisplayMode(prepared, pendingClipChecks);
        }
        for (const {owner, requestedMode} of tooltipUpdates) {
            syncCompactOriginalTooltip(owner, requestedMode);
        }
        if (pendingClipChecks.length > 0) {
            runAfterBilingualRenderCommit(() => reconcileTightBilingualClipsBatch(pendingClipChecks));
        }
    }), owners);
}

/** 配置订阅只在显示、顺序或原文字体对齐变化时遍历工件，三个 content 装配入口共用同一去重规则。 */
export function createPageTranslationDisplayModeSync<
    T extends SiteTranslationDisplayConfig & {translationBeforeOriginal?: boolean; matchSourceFont?: boolean},
>(
    initial: T,
    applyPreferences: (next: T) => void,
): (next: T) => void {
    const display = (settings: T) => resolveCurrentSiteTranslationDisplay(settings);
    let previous = display(initial);
    let previousOrder = Boolean(initial.translationBeforeOriginal);
    let previousMatchSourceFont = initial.matchSourceFont !== false;
    return next => {
        // 先完成候选范围、站点规则与生命周期的现有协调，再重排仍存活的工件。
        applyPreferences(next);
        const nextOrder = Boolean(next.translationBeforeOriginal);
        const nextDisplay = display(next);
        const nextMatchSourceFont = next.matchSourceFont !== false;
        const fontAlignmentChanged = nextMatchSourceFont !== previousMatchSourceFont;
        if (nextDisplay === previous && nextOrder === previousOrder && !fontAlignmentChanged) return;
        previous = nextDisplay;
        previousOrder = nextOrder;
        previousMatchSourceFont = nextMatchSourceFont;
        if (fontAlignmentChanged) releaseDocumentBilingualRenderingContainment(document);
        syncPageTranslationDisplayMode(nextDisplay, next.translationBeforeOriginal, fontAlignmentChanged);
    };
}
