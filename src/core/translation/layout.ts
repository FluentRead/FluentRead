/**
 * @file src/core/translation/layout.ts
 *
 * 文件职责：判定页面元素的语义块、内联关系和可重组边界，为候选引擎选择合理翻译粒度并保护页面布局；站点非原子行内容器保留直属正文，受信 man 手册说明段在悬浮和全文中共享正文块边界，并在通用层识别旧式连续换行分段容器（含 inline font/span 包装）。
 * 主要内容：按统一的按钮语义（原生 button/option/optgroup、按钮型 input、ARIA 控件角色、按钮类名）与呈标签形态的交互外壳及紧凑导航/工具栏控件区分正文与控件，在默认 `content` 范围内对无 `tabindex >= 0` 且无按钮语义的 `<a>` 仅在紧凑 UI 区域（非正文祖先）、硬裁切/紧高度或 flex/grid + nowrap/pre 单行约束下判为控件以保护普通链接双语对照，在标签形态判定中豁免被 flex/grid 块化的内联子标签并避免导航/工具栏控件被外层 `<a>`/`<li>` 误屏蔽（内层非交互标签主动让位于紧凑区域 `<a>` 控件），识别包裹语义正文块或长段多句正文卡片的伪按钮以保留双语阅读；导出紧凑单译文候选与双语紧裁切回退检测函数（跳过扩展自身双语译文产物并避开正文与 line-clamp）；识别 heading、block、inline、纯文本正文 pre、结构标签、嵌入式 aside、可选放开的侧边栏区域和 reparent 边界，保持交互控件对内部标签的翻译所有权，并在 tooltip 边界停止向外归属，限制直接子节点探测数量，复验已渲染候选时把已验证原文槽视为透明包装，提供候选目标、双语模式单译文降级判定、旧式双 br 分段屏障及内联 run 相关的布局函数。 可核对的公开符号包括 isSemanticHeadingElement、getElementDisplay、isBlockBoundary、isStructuralContainer、hasStructuralAncestor、isLongOrMultiSentenceProseText、isTranslationControlElement、shouldUseSingleTranslationInBilingualMode、isCompactSingleTranslationCandidate、hasTightBilingualClip、findTranslationControlOwner、hasDirectReadableText、hasReadableBlockChild、collectDoubleBrParagraphBarriers。
 * 模块边界：本文件属于可独立测试的 core 候选领域；可以读取传入 DOM 以计算结果，但不访问配置存储、不调用 provider、不注册页面监听器，也不负责译文渲染或 feature 生命周期。
 */

import {
    hasAccessibleSplitHeading,
    isAccessibleSplitHeadingLine,
    getActiveDomReadCache,
    getCachedComputedStyle,
    getComposedParent,
    getElementTagName,
    getTranslatableControlValueAttribute,
    isTranslationTooltip,
    isDocumentSurface,
    isPlainTextDocumentPre,
    isProtectedTextElement,
    maxComposedAncestorDepth,
} from './dom';
import {
    hasMeaningfulTranslationTextInNodes,
    readTranslationElementText,
    readTranslationTextNode,
} from './text';
import type {TranslationTextProtectionCache} from './text';
import type {TranslationTextProtectionOptions} from './dom';
import type {TranslationLayoutMeasurements} from './layoutMeasurements';
import type {TranslationCandidateKind, TranslationScope} from './types';
import {isPreparedManpageParagraph} from './manpage';

// 这些上限把同步布局分类限制为有界工作；超限时按保守边界处理，避免大型页面阻塞主线程。
const maxDirectRunNodes = 2048;
const maxBlockChildrenToProbe = 128;

const semanticBlockTags = new Set([
    'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt',
    'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'li', 'main', 'nav', 'ol', 'p', 'section', 'table', 'tbody',
    'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);

// 即使站点样式把这些元素设为 inline 或 display:contents，它们仍是语义内容单元。
// 将其移入合成内联 run wrapper 会破坏直接子选择器，甚至重挂整块文档区域
// （MDN 就以 display:contents 渲染 <main>）。通用 <div> 仍按实际布局判断，
// 因为透明 div wrapper 很常见；其余语义块均作为安全的重挂边界。
const semanticReparentBoundaryTags = new Set(
    [...semanticBlockTags].filter((tag) => tag !== 'div'),
);

const inlineTags = new Set([
    'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'em', 'font', 'i', 'img',
    'mark', 'q', 'ruby', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u',
    'wbr',
]);

// 旧式静态网页与 CMS 常把整篇按 <br><br> 分段的正文放进透明 inline <font>/<span> 包装中。
const genericBrInlineWrapperTags = new Set(['font', 'span']);
const minGenericDoubleBrParagraphs = 3;

const inlineDisplays = new Set([
    'inline', 'inline-block', 'inline-flex', 'inline-grid', 'ruby', 'ruby-base',
    'ruby-base-container', 'ruby-text', 'ruby-text-container',
]);

const structuralTags = new Set(['aside', 'footer', 'header', 'nav']);
const semanticHeadingTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const embeddedAsideClassTokens = new Set([
    'admonition', 'callout', 'caution', 'important', 'note', 'notice', 'tip', 'warning',
]);

/**
 * 标题是作者明确提供的内容地标。页面可能把标题放在语义 `<header>`，甚至导航外壳中，
 * 因此结构祖先不能屏蔽标题本身；硬守卫与站点裁剪决策仍具有更高优先级。
 */
export function isSemanticHeadingElement(element: Element): boolean {
    return semanticHeadingTags.has(getElementTagName(element));
}

export function getElementDisplay(element: Element): string {
    const style = getCachedComputedStyle(element);
    return style?.display ? style.display.trim().toLowerCase() : '';
}

function computeBlockBoundary(element: Element): boolean {
    const tag = getElementTagName(element);
    if (isPreparedManpageParagraph(element)) return true;
    if (isPlainTextDocumentPre(element)) return true;
    if (semanticReparentBoundaryTags.has(tag)) return true;
    const display = getElementDisplay(element);
    if (display) {
        if (display === 'none') return false;
        // 透明布局 div 仍是 DOM 所有权边界；即使自身不生成盒子，把它移到合成 span 下
        // 也会改变 grid/flex 的直接子节点和 CSS 选择器结果。
        if (display === 'contents') return tag === 'div';
        if (inlineDisplays.has(display) || display.startsWith('inline')) return false;
        return true;
    }
    if (inlineTags.has(tag)) return false;
    return semanticBlockTags.has(tag);
}

export function isBlockBoundary(element: Element): boolean {
    const cache = getActiveDomReadCache();
    if (cache) {
        const cached = cache.blockBoundaries?.get(element);
        if (cached !== undefined) return cached;
    }
    const result = computeBlockBoundary(element);
    if (cache) (cache.blockBoundaries ??= new WeakMap()).set(element, result);
    return result;
}

function hasComposedAncestor(
    element: Element,
    predicate: (ancestor: Element) => boolean,
    stop?: (ancestor: Element) => boolean,
): boolean {
    let current: Element | null = getComposedParent(element);
    let depth = 0;
    while (current && !isDocumentSurface(current)) {
        depth += 1;
        // 祖先过深而无法安全分类时，不授予内容上下文例外；发现流程使用相同的硬深度上限。
        if (depth > maxComposedAncestorDepth) return false;
        if (stop?.(current)) return false;
        if (predicate(current)) return true;
        current = getComposedParent(current);
    }
    return false;
}

function hasArticleAncestor(element: Element): boolean {
    return hasComposedAncestor(element, (ancestor) =>
        getElementTagName(ancestor) === 'article' ||
        ancestor.getAttribute('role')?.trim().toLowerCase() === 'article');
}

function hasMainAncestor(element: Element): boolean {
    return hasComposedAncestor(element, (ancestor) =>
        getElementTagName(ancestor) === 'main' ||
        ancestor.getAttribute('role')?.trim().toLowerCase() === 'main');
}

function hasClassTokenInSet(classList: DOMTokenList, tokens: ReadonlySet<string>): boolean {
    if (classList.length === 0) return false;
    for (const token of classList) {
        if (tokens.has(token.toLowerCase())) return true;
    }
    return false;
}

function isEmbeddedContentAside(element: Element): boolean {
    if (hasArticleAncestor(element)) return true;
    if (!hasMainAncestor(element)) return false;
    if (element.getAttribute('role')?.trim().toLowerCase() === 'note') return true;
    return hasClassTokenInSet(element.classList, embeddedAsideClassTokens);
}

/** 侧边栏翻译开启后，aside 与 nav 不再被当作只读页面框架。 */
export interface StructuralRegionOptions {
    includeSidebarRegions?: boolean;
}

/** An enabled nav/aside owns its descendants even when nested in a header or footer shell. */
export function isIncludedSidebarRegion(
    element: Element,
    regionOptions?: StructuralRegionOptions,
): boolean {
    if (regionOptions?.includeSidebarRegions !== true) return false;
    const tag = getElementTagName(element);
    return tag === 'aside' || tag === 'nav';
}

function computeStructuralContainer(
    element: Element,
    regionOptions?: StructuralRegionOptions,
): boolean {
    const tag = getElementTagName(element);
    if (!structuralTags.has(tag)) return false;
    // 用户显式要求翻译侧边栏时，只放开侧栏与导航；header/footer 仍是页面框架。
    if (regionOptions?.includeSidebarRegions && (tag === 'aside' || tag === 'nav')) return false;
    // 导航即使挂在文章内容内，仍属于页面框架控件。
    if (tag === 'nav') return true;
    // article 拥有其相关 aside；文档引擎也会在没有 article 的 <main> 下输出 note/callout
    // aside（例如 Swift DocC 的 <aside class="note">）。通用 main 级 aside 仍视为结构区域，
    // 因为其中常包含相关工具等页面框架。header/footer 同样保持为框架区域：文章 header
    // 经常混合可读 H1、元数据和编辑工具，H1 例外会单独分类。
    if (tag === 'aside' && isEmbeddedContentAside(element)) return false;
    return true;
}

export function isStructuralContainer(
    element: Element,
    regionOptions?: StructuralRegionOptions,
): boolean {
    const cache = getActiveDomReadCache();
    const bucket = cache
        ? (regionOptions?.includeSidebarRegions
            ? (cache.sidebarStructuralContainers ??= new WeakMap())
            : (cache.structuralContainers ??= new WeakMap()))
        : undefined;
    if (bucket) {
        const cached = bucket.get(element);
        if (cached !== undefined) return cached;
    }
    const result = computeStructuralContainer(element, regionOptions);
    bucket?.set(element, result);
    return result;
}

const structuralAncestorCaches = new WeakMap<
    NonNullable<ReturnType<typeof getActiveDomReadCache>>,
    {default: WeakMap<Element, boolean>; sidebar: WeakMap<Element, boolean>}
>();

function getStructuralAncestorBucket(regionOptions?: StructuralRegionOptions): WeakMap<Element, boolean> | undefined {
    const cache = getActiveDomReadCache();
    if (!cache) return undefined;
    let pair = structuralAncestorCaches.get(cache);
    if (!pair) {
        pair = {default: new WeakMap(), sidebar: new WeakMap()};
        structuralAncestorCaches.set(cache, pair);
    }
    return regionOptions?.includeSidebarRegions ? pair.sidebar : pair.default;
}

export function hasStructuralAncestor(
    element: Element,
    regionOptions?: StructuralRegionOptions,
): boolean {
    if (isIncludedSidebarRegion(element, regionOptions)) return false;
    const bucket = getStructuralAncestorBucket(regionOptions);
    if (bucket) {
        const cached = bucket.get(element);
        if (cached !== undefined) return cached;
    }
    const chain: Element[] = bucket ? [element] : [];
    let current: Element | null = getComposedParent(element);
    let depth = 0;
    let result = false;
    while (current && !isDocumentSurface(current)) {
        depth += 1;
        // 对恶意超深子树保守按结构区域处理；全文发现也会通过同一硬深度守卫裁剪它。
        if (depth > maxComposedAncestorDepth) return true;
        if (isIncludedSidebarRegion(current, regionOptions)) {
            result = false;
            break;
        }
        if (isStructuralContainer(current, regionOptions)) {
            result = true;
            break;
        }
        if (bucket) {
            const cached = bucket.get(current);
            if (cached !== undefined) {
                result = cached;
                break;
            }
            chain.push(current);
        }
        current = getComposedParent(current);
    }
    if (bucket) {
        for (const item of chain) bucket.set(item, result);
    }
    return result;
}

/**
 * 明确的按钮语义：原生 button/option/optgroup、按钮型 input，以及 ARIA 明确声明为操作控件的角色。
 * 这些元素的文字通常是操作名而不是正文，宿主样式往往把它们钉在固定高度的一行里，
 * 因此除包裹长段/多句正文卡片的按钮容器外，都归属为控件并采用紧凑替换式译文。
 */
const nativeControlTags = new Set(['button', 'option', 'optgroup']);
const alwaysCompactControlTags = new Set(['option', 'optgroup']);

const nativeControlRoles = new Set([
    'button', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'tab', 'switch', 'option', 'treeitem', 'radio', 'checkbox',
]);

// 包裹文章卡片或长段多句摘要的 <button>/[role="button"] 不应被压成单译文，仍保留双语对照。
const proseCardBlockTags = new Set([
    'article', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'li', 'ol', 'p', 'section', 'ul',
]);
const maxProseProbeNodes = 64;
const maxCompactControlTextLength = 120;
const multiSentenceLatinPattern = /\p{L}{3,}[.!?]\s+\p{L}/u;
const multiSentenceCjkPattern = /[。！？]\s*\p{L}/u;

/**
 * Bootstrap、Primer、Tailwind 生态统一用 `btn`/`button` 这两个精确 class token 标记
 * 按钮化的链接与容器（如 GitHub 的 `a.btn.btn-primary`）。token 是全等匹配，
 * 因此 `btn-group`、`button-label` 等包装类不会被误判；这类元素也从不出现在正文行内，
 * 可以安全地充当控件所有权边界。
 */
const buttonClassTokens = new Set(['btn', 'button']);
const buttonDataComponents = new Set(['button', 'iconbutton', 'linkbutton']);

const UPPERCASE_ASCII_RE = /[A-Z]/;

function hasButtonClassToken(element: Element): boolean {
    const classList = element.classList;
    if (classList.length === 0) return false;
    if (classList.contains('btn') || classList.contains('button')) return true;
    const raw = element.getAttribute('class');
    if (raw !== null && !UPPERCASE_ASCII_RE.test(raw)) return false;
    return hasClassTokenInSet(classList, buttonClassTokens);
}

function hasButtonDataComponent(element: Element): boolean {
    return buttonDataComponents.has(element.getAttribute('data-component')?.trim().toLowerCase() ?? '');
}

function hasProseBlockDescendant(element: Element): boolean {
    const pending: Element[] = [];
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
        pending.push(child);
    }
    let visited = 0;
    while (pending.length > 0 && visited < maxProseProbeNodes) {
        const current = pending.pop()!;
        visited += 1;
        if (proseCardBlockTags.has(getElementTagName(current))) return true;
        for (let child = current.firstElementChild; child; child = child.nextElementSibling) {
            pending.push(child);
        }
    }
    return false;
}

/** 识别超长单段或多句正文文本，避免把包裹完整摘要卡片的按钮压成单译文。 */
export function isLongOrMultiSentenceProseText(value: string): boolean {
    const text = value.replace(/[\s\u3000]+/gu, ' ').trim();
    if (text.length > maxCompactControlTextLength) return true;
    if (text.length >= 40 && multiSentenceLatinPattern.test(text)) return true;
    return text.length >= 16 && multiSentenceCjkPattern.test(text);
}

function isRawTranslationControlElement(element: Element): boolean {
    const tag = getElementTagName(element);
    if (nativeControlTags.has(tag)) return true;
    if (getTranslatableControlValueAttribute(element)) return true;
    const role = element.getAttribute('role')?.trim().toLowerCase();
    if (role) return nativeControlRoles.has(role);
    return hasButtonClassToken(element) || hasButtonDataComponent(element);
}

function isProseWrappingControl(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    const tag = getElementTagName(element);
    if (alwaysCompactControlTags.has(tag) || getTranslatableControlValueAttribute(element)) return false;
    if (hasProseBlockDescendant(element)) return true;
    return isLongOrMultiSentenceProseText(readTranslationElementText(element, protectionOptions));
}

export function isTranslationControlElement(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    return isRawTranslationControlElement(element) && !isProseWrappingControl(element, protectionOptions);
}

const allScopeControlRoles = new Set([
    'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'tab', 'treeitem', 'option', 'checkbox', 'radio', 'switch',
]);
const allScopeControlTags = new Set(['a', 'button', 'label', 'summary', 'legend']);
const allScopeProseTags = new Set([
    'article', 'p', 'blockquote', 'address', 'figcaption', 'li', 'dt', 'dd', 'td', 'th',
]);
const allScopeUIRoles = new Set([
    'navigation', 'menu', 'menubar', 'tablist', 'tree', 'toolbar', 'listbox',
]);
const compactUIRegionRoles = new Set([
    'navigation', 'menu', 'menubar', 'tablist', 'toolbar', 'listbox',
]);
const compactUIRegionProseAncestorTags = new Set([
    'p', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'article', 'figcaption', 'dt', 'dd', 'td', 'th',
]);
const blockifiableInlineLabelTags = new Set([
    'span', 'b', 'strong', 'em', 'i', 'small', 'mark', 'abbr',
    'time', 'sub', 'sup', 'font', 'u', 'cite', 'q', 'bdi', 'bdo',
]);
const flexOrGridDisplays = new Set(['flex', 'inline-flex', 'grid', 'inline-grid']);
const strictCompactProseTags = new Set([
    'p', 'blockquote', 'article', 'section', 'figcaption', 'dd', 'dt',
]);
const compactListOrCellTags = new Set(['li', 'td', 'th']);
const proseTextOwnerTags = new Set([
    'p', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'figcaption', 'dd', 'dt',
]);
const hiddenClipValues = new Set(['hidden', 'clip']);
const compactNowrapTags = new Set(['span', 'a', 'label', 'summary', 'button']);
const compactNowrapSelfDisplays = new Set(['inline-block', 'inline-flex', 'flex', 'inline-grid', 'grid']);
const compactNowrapDivDisplays = new Set(['inline-block', 'inline-flex', 'inline-grid']);
const compactInteractiveAncestors = new Set(['a', 'summary', 'label']);
const maxCompactInteractiveAncestorDepth = 3;
const maxCompactNowrapLabelLength = 40;
const maxTightClipAncestorDepth = 4;
const POSITIVE_PX_PATTERN = /^(\d+(?:\.\d+)?)px$/iu;
const bilingualArtifactClasses = [
    'fluent-read-bilingual-content',
    'fluent-read-loading',
    'fluent-read-retry-wrapper',
] as const;

type ClipStyleLike = Partial<CSSStyleDeclaration> & {getPropertyValue: (name: string) => string};
type TightBilingualClipMeasurements = Pick<TranslationLayoutMeasurements, 'style' | 'rect'> & Partial<Pick<TranslationLayoutMeasurements, 'boxMetrics'>>;

function isBilingualArtifactElement(element: Element): boolean {
    if (element.getAttribute('data-fr-translation-owned') === 'true') return true;
    const classList = element.classList;
    if (classList.length === 0) return false;
    for (const className of bilingualArtifactClasses) {
        if (classList.contains(className)) return true;
    }
    return false;
}

function readElementTextWithoutBilingualArtifacts(element: Element): string {
    const parts: string[] = [];
    const stack: Node[] = [];
    for (let child = element.lastChild; child; child = child.previousSibling) stack.push(child);
    while (stack.length > 0) {
        const node = stack.pop()!;
        if (node.nodeType === 3) {
            if (node.nodeValue) parts.push(node.nodeValue);
            continue;
        }
        if (node.nodeType !== 1 || isBilingualArtifactElement(node as Element)) continue;
        for (let child = node.lastChild; child; child = child.previousSibling) stack.push(child);
    }
    return parts.join('');
}

/** 识别 flex/grid 容器按 CSS 规范块化的纯内联标签子元素，避免误判按钮/标签外壳包含正文块。 */
function isFlexOrGridBlockifiedInlineChild(child: Element, parent: Element): boolean {
    return blockifiableInlineLabelTags.has(getElementTagName(child)) &&
        flexOrGridDisplays.has(getElementDisplay(parent)) &&
        !hasProseBlockDescendant(child);
}

function isCompactUIRegionContainer(element: Element): boolean {
    return getElementTagName(element) === 'nav' ||
        compactUIRegionRoles.has(element.getAttribute('role')?.trim().toLowerCase() ?? '');
}

function isArticleBoundary(element: Element): boolean {
    return getElementTagName(element) === 'article' ||
        element.getAttribute('role')?.trim().toLowerCase() === 'article';
}

function hasCompactUIRegionAncestor(element: Element): boolean {
    return hasComposedAncestor(element, isCompactUIRegionContainer, isArticleBoundary);
}

function hasCompactUIRegionProseAncestor(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    return hasComposedAncestor(
        element,
        (ancestor) =>
            compactUIRegionProseAncestorTags.has(getElementTagName(ancestor)) ||
            isArticleBoundary(ancestor) ||
            collectDoubleBrParagraphBarriers(ancestor, shouldStayOriginal, protectionCache, protectionOptions) !== null,
        isCompactUIRegionContainer,
    );
}

function isCompactUIRegionControl(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    if (!hasCompactUIRegionAncestor(element)) return false;
    return isControlLabelSurface(element, shouldStayOriginal, protectionCache, protectionOptions);
}

function findCompactUIRegionAnchorOwner(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): Element | null {
    for (let current = getComposedParent(element); current && !isCompactUIRegionContainer(current); current = getComposedParent(current)) {
        if (getElementTagName(current) === 'a' &&
            !shouldStayOriginal?.(current) &&
            !isProtectedTextElement(current) &&
            isCompactUIRegionControl(current, shouldStayOriginal, protectionCache, protectionOptions) &&
            !hasNestedTranslationControl(current, protectionOptions)) {
            return current;
        }
    }
    return null;
}

function isRawAllScopeControl(element: Element): boolean {
    return allScopeControlTags.has(getElementTagName(element)) ||
        allScopeControlRoles.has(element.getAttribute('role')?.trim().toLowerCase() ?? '');
}

function isAllScopeControl(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    if (isProseWrappingControl(element, protectionOptions)) return false;
    return isRawAllScopeControl(element);
}

/**
 * 交互外壳：链接、表单标签、折叠摘要以及被作者手动设为可 Tab 聚焦的容器。
 * 它们既可能是工具栏里的操作标签，也可能是 FAQ 问句这类正文，因此不能像原生按钮那样
 * 无条件替换，必须再通过"标签形态"判定。`tabindex="-1"` 只用于程序化聚焦（模态、跳转锚点），
 * 不代表可操作，排除后可避免把整段内容区当成控件。
 */
function hasFocusableTabIndex(element: Element): boolean {
    const value = element.getAttribute('tabindex');
    if (value === null) return false;
    const index = Number.parseInt(value.trim(), 10);
    return Number.isFinite(index) && index >= 0;
}

function isInteractiveSurface(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    return isAllScopeControl(element, protectionOptions) || hasFocusableTabIndex(element);
}

// 控件标签是操作名，不是句子。超出该长度或带句末标点的文本按正文处理，保留双语对照。
const maxControlLabelLength = 64;
const sentenceEndingPattern = /[.!?。！？；;]$/u;

/**
 * 正文里的链接、FAQ 折叠标题等交互外壳仍然是要读的内容，双语对照有价值；
 * 工具栏里的短标签则和按钮一样受固定尺寸约束，插入第二行会撑破宿主布局。
 * 以"无可读块级子节点（豁免 flex/grid 块化的内联标签）+ 标签形态文本"区分两者，避免把整段正文误判成控件。
 */
function hasNonEmptyNonBlockSurface(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
    ignoreBilingualArtifacts = false,
): string | null {
    if (hasReadableBlockChildInternal(
        element,
        shouldStayOriginal,
        protectionCache,
        protectionOptions,
        true,
        ignoreBilingualArtifacts,
    )) return null;
    const rawText = ignoreBilingualArtifacts
        ? readElementTextWithoutBilingualArtifacts(element)
        : readTranslationElementText(element, protectionOptions);
    const text = rawText.replace(/[\s\u3000]+/gu, ' ').trim();
    return text.length > 0 ? text : null;
}

function isControlLabelSurface(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    const text = hasNonEmptyNonBlockSurface(element, shouldStayOriginal, protectionCache, protectionOptions);
    return text !== null && text.length <= maxControlLabelLength && !sentenceEndingPattern.test(text);
}

function isActiveLineClampValue(value: string): boolean {
    const normalized = value.trim().toLowerCase();
    if (!normalized || ['none', 'normal', 'auto', 'unset', 'initial'].includes(normalized)) return false;
    const lineCount = Number.parseFloat(normalized);
    return Number.isFinite(lineCount) && lineCount > 0;
}

function hasElementLineClamp(style: ClipStyleLike): boolean {
    return [
        style.webkitLineClamp || '',
        style.getPropertyValue('-webkit-line-clamp') || '',
        style.getPropertyValue('line-clamp') || '',
    ].some(isActiveLineClampValue);
}

function readStyleProp(style: ClipStyleLike, value: string | undefined, kebab: string): string {
    return (value || style.getPropertyValue(kebab)).trim().toLowerCase();
}

function parsePositivePx(value: string): number | null {
    const match = POSITIVE_PX_PATTERN.exec(value.trim());
    if (!match) return null;
    const parsed = Number.parseFloat(match[1]!);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseNonNegativePx(value: string): number {
    const parsed = Number.parseFloat(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function getEffectiveLineHeight(style: ClipStyleLike): number {
    const parsedLineHeight = parsePositivePx(readStyleProp(style, style.lineHeight, 'line-height'));
    if (parsedLineHeight !== null) return parsedLineHeight;
    const parsedFontSize = parsePositivePx(readStyleProp(style, style.fontSize, 'font-size'));
    return parsedFontSize !== null ? parsedFontSize * 1.5 : 24;
}

function getInnerVerticalSpace(rawHeightPx: number, style: ClipStyleLike): number {
    if (readStyleProp(style, style.boxSizing, 'box-sizing') !== 'border-box') return rawHeightPx;
    const verticalInset =
        parseNonNegativePx(readStyleProp(style, style.paddingTop, 'padding-top')) +
        parseNonNegativePx(readStyleProp(style, style.paddingBottom, 'padding-bottom')) +
        parseNonNegativePx(readStyleProp(style, style.borderTopWidth, 'border-top-width')) +
        parseNonNegativePx(readStyleProp(style, style.borderBottomWidth, 'border-bottom-width'));
    return rawHeightPx - verticalInset;
}

function matchesTightExplicitHeight(element: Element, style: ClipStyleLike): boolean {
    const effectiveLineHeight = getEffectiveLineHeight(style);
    const maxHeightPx = parsePositivePx(readStyleProp(style, style.maxHeight, 'max-height'));
    if (maxHeightPx !== null && getInnerVerticalSpace(maxHeightPx, style) <= effectiveLineHeight * 1.9) {
        return true;
    }
    const inlineStyle = (element as Partial<HTMLElement>).style;
    const explicitInlineHeight = (inlineStyle?.height || inlineStyle?.blockSize || '').trim().toLowerCase();
    if (explicitInlineHeight !== '' && explicitInlineHeight !== 'auto') {
        const heightPx = parsePositivePx(readStyleProp(style, style.height, 'height'));
        if (heightPx !== null && getInnerVerticalSpace(heightPx, style) <= effectiveLineHeight * 1.9) {
            return true;
        }
    }
    return false;
}

function matchesHardClipCompactStyle(element: Element, style: ClipStyleLike): boolean {
    const whiteSpace = readStyleProp(style, style.whiteSpace, 'white-space');
    const isNowrap = whiteSpace === 'nowrap' || whiteSpace === 'pre';
    const overflow = readStyleProp(style, style.overflow, 'overflow');
    const overflowX = readStyleProp(style, style.overflowX, 'overflow-x') || overflow;
    const overflowY = readStyleProp(style, style.overflowY, 'overflow-y') || overflow;
    const textOverflow = readStyleProp(style, style.textOverflow, 'text-overflow');
    if (isNowrap && (hiddenClipValues.has(overflowX) || hiddenClipValues.has(overflowY) || textOverflow === 'ellipsis')) {
        return true;
    }
    return hiddenClipValues.has(overflowY) && matchesTightExplicitHeight(element, style);
}

function matchesNowrapBadgeStyle(element: Element, style: ClipStyleLike, text: string): boolean {
    const whiteSpace = readStyleProp(style, style.whiteSpace, 'white-space');
    if (whiteSpace !== 'nowrap' && whiteSpace !== 'pre') return false;
    if (text.length > maxCompactNowrapLabelLength) return false;
    const tag = getElementTagName(element);
    const display = readStyleProp(style, style.display, 'display');
    if (tag === 'div') return compactNowrapDivDisplays.has(display);
    if (!compactNowrapTags.has(tag)) return false;
    if (compactNowrapSelfDisplays.has(display)) return true;
    const parent = getComposedParent(element);
    return parent !== null && flexOrGridDisplays.has(getElementDisplay(parent));
}

function findCompactInteractiveAncestor(element: Element): Element | null {
    let current = getComposedParent(element);
    for (let depth = 0; current && depth < maxCompactInteractiveAncestorDepth; depth += 1) {
        const ancestorTag = getElementTagName(current);
        if (compactInteractiveAncestors.has(ancestorTag)) return current;
        if (!inlineTags.has(ancestorTag)) return null;
        current = getComposedParent(current);
    }
    return null;
}

/**
 * 渲染前识别受单行截断、紧凑高度裁切或位于 flex/grid 交互外壳内的短标签，
 * 供双语模式改用 `.fluent-read-single-slot` 安全单译文展示而不改动宿主文本节点。
 * 硬 CSS 裁切分支不限制 64 字符或句末标点；列表/表格单元格仅在硬裁切时命中，语义标题、正文容器、line-clamp 卡片以及正文语义祖先内的链接始终保留双语阅读。
 */
export function isCompactSingleTranslationCandidate(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
): boolean {
    if (isSemanticHeadingElement(element)) return false;
    const tag = getElementTagName(element);
    if (strictCompactProseTags.has(tag)) return false;
    if (isProseWrappingControl(element, protectionOptions)) return false;
    const style = getCachedComputedStyle(element) as ClipStyleLike | undefined;
    if (!style || hasElementLineClamp(style)) return false;
    const surfaceText = hasNonEmptyNonBlockSurface(element, shouldStayOriginal, protectionCache, protectionOptions);
    if (surfaceText === null) return false;
    if (hasComposedAncestor(element, (ancestor) => proseTextOwnerTags.has(getElementTagName(ancestor)))) {
        return false;
    }
    if (compactListOrCellTags.has(tag)) return matchesHardClipCompactStyle(element, style);
    if (matchesHardClipCompactStyle(element, style)) return true;
    if (surfaceText.length > maxControlLabelLength || sentenceEndingPattern.test(surfaceText)) return false;
    if (matchesNowrapBadgeStyle(element, style, surfaceText)) return true;

    if (!inlineTags.has(tag)) return false;
    const interactive = findCompactInteractiveAncestor(element);
    if (!interactive) return false;
    const interactiveStyle = getCachedComputedStyle(interactive) as ClipStyleLike | undefined;
    if (!interactiveStyle || !flexOrGridDisplays.has(readStyleProp(interactiveStyle, interactiveStyle.display, 'display'))) {
        return false;
    }
    if (hasProseBlockDescendant(interactive)) return false;
    if (getElementTagName(interactive) === 'summary' || hasButtonDataComponent(interactive)) return true;
    const interactiveWhiteSpace = readStyleProp(interactiveStyle, interactiveStyle.whiteSpace, 'white-space');
    if (interactiveWhiteSpace === 'nowrap' || interactiveWhiteSpace === 'pre') return true;
    return matchesTightExplicitHeight(interactive, interactiveStyle);
}

function getClipStyle(
    element: HTMLElement,
    measurements?: TightBilingualClipMeasurements,
): ClipStyleLike | undefined {
    return (measurements ? measurements.style(element) : getCachedComputedStyle(element)) as ClipStyleLike | undefined;
}

function getElementRect(
    element: HTMLElement,
    measurements?: TightBilingualClipMeasurements,
): DOMRect | undefined {
    if (measurements) return measurements.rect(element);
    try {
        return element.getBoundingClientRect();
    } catch {
        return undefined;
    }
}

/**
 * 双语渲染后的紧裁切回退检测：识别外部样式表定义的固定高度 `overflow: hidden|clip`
 * 或未随内容增高的 `overflow: visible` 容器是否已将非块级内容双语裁切或溢出（不受 64 字符或句末标点限制），
 * 同时跳过标题、正文、line-clamp 卡片、滚动与定位边界；列表/表格单元格仅在硬裁切时触发。
 */
export function hasTightBilingualClip(
    owner: HTMLElement,
    measurements?: TightBilingualClipMeasurements,
): boolean {
    if (isSemanticHeadingElement(owner)) return false;
    const ownerTag = getElementTagName(owner);
    if (strictCompactProseTags.has(ownerTag)) return false;
    const ownerRequiresHardClip = compactListOrCellTags.has(ownerTag);
    if (hasNonEmptyNonBlockSurface(owner, undefined, undefined, undefined, true) === null) return false;

    const doc = owner.ownerDocument;
    let current: Element | null = owner;
    for (let depth = 0; current && depth <= maxTightClipAncestorDepth; depth += 1) {
        if (current === doc?.documentElement || current === doc?.body) return false;
        const element = current as HTMLElement;
        const style = getClipStyle(element, measurements);
        if (!style || hasElementLineClamp(style)) return false;
        const overflowY = readStyleProp(style, style.overflowY, 'overflow-y') || readStyleProp(style, style.overflow, 'overflow');
        if (overflowY === 'auto' || overflowY === 'scroll') return false;
        const position = readStyleProp(style, style.position, 'position');
        if (position === 'absolute' || position === 'fixed' || position === 'sticky') return false;

        const clipsOverflow = hiddenClipValues.has(overflowY);
        const elementTag = getElementTagName(element);
        if (clipsOverflow || (!ownerRequiresHardClip && !strictCompactProseTags.has(elementTag) && !compactListOrCellTags.has(elementTag))) {
            const box = measurements?.boxMetrics
                ? measurements.boxMetrics(element)
                : {clientHeight: element.clientHeight, scrollHeight: element.scrollHeight};
            const clientHeight = box?.clientHeight ?? 0;
            let innerHeight: number | null = null;
            if (clientHeight > 0) {
                const verticalPadding =
                    parseNonNegativePx(readStyleProp(style, style.paddingTop, 'padding-top')) +
                    parseNonNegativePx(readStyleProp(style, style.paddingBottom, 'padding-bottom'));
                const paddedInner = clientHeight - verticalPadding;
                innerHeight = paddedInner > 0 ? paddedInner : clientHeight;
            } else {
                const heightPx = parsePositivePx(readStyleProp(style, style.height, 'height'));
                if (heightPx !== null) innerHeight = getInnerVerticalSpace(heightPx, style);
            }
            const effectiveLineHeight = getEffectiveLineHeight(style);
            if (innerHeight !== null && innerHeight > 0 && innerHeight <= effectiveLineHeight * 1.9) {
                if (clipsOverflow && clientHeight > 0 && box!.scrollHeight > clientHeight + 1) return true;
                const ownerRect = getElementRect(owner, measurements);
                const currentRect = element === owner ? ownerRect : getElementRect(element, measurements);
                if (ownerRect && currentRect && ownerRect.height > 0 && currentRect.height > 0 &&
                    (ownerRect.bottom > currentRect.bottom + 1 || ownerRect.top < currentRect.top - 1)) {
                    return true;
                }
            }
        }
        current = getComposedParent(current);
    }
    return false;
}

function computeAllScopeCandidateKind(element: Element): TranslationCandidateKind {
    if (isPreparedManpageParagraph(element)) return 'content';
    if (isSemanticHeadingElement(element)) return 'content';
    if (isStructuralContainer(element) ||
        allScopeUIRoles.has(element.getAttribute('role')?.trim().toLowerCase() ?? '')) return 'control';
    if (!allScopeProseTags.has(getElementTagName(element)) &&
        element.getAttribute('role')?.trim().toLowerCase() !== 'article' &&
        !hasArticleAncestor(element)) return 'control';
    return hasComposedAncestor(element, (ancestor) =>
        isStructuralContainer(ancestor) ||
        isAllScopeControl(ancestor) ||
        allScopeUIRoles.has(ancestor.getAttribute('role')?.trim().toLowerCase() ?? ''))
        ? 'control'
        : 'content';
}

/** 全部节点仍把完整段落/标题交给正文渲染；导航列表和应用标签使用原位文本槽。 */
export function getAllScopeCandidateKind(element: Element): TranslationCandidateKind {
    const cache = getActiveDomReadCache();
    if (cache) {
        const cached = cache.allScopeKinds?.get(element);
        if (cached !== undefined) return cached;
    }
    const result = computeAllScopeCandidateKind(element);
    if (cache) (cache.allScopeKinds ??= new WeakMap()).set(element, result);
    return result;
}

const allScopeSemanticOwnerCaches = new WeakMap<TranslationTextProtectionCache, WeakMap<Element, boolean>>();
const readableBlockChildCaches = new WeakMap<TranslationTextProtectionCache, WeakMap<Element, boolean>>();
const controlLabelBlockChildCaches = new WeakMap<TranslationTextProtectionCache, WeakMap<Element, boolean>>();

/**
 * 内联强调和链接沿用最近正文/控件的文本所有权，避免扩大范围后把现有段落细分成嵌套
 * 译文。普通应用 div/span 不形成该语义边界，因此独立标签仍可作为原位控件发现。
 */
function hasAllScopeSemanticOwner(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    const parent = getComposedParent(element);
    let cache: WeakMap<Element, boolean> | undefined;
    if (protectionCache && parent) {
        cache = allScopeSemanticOwnerCaches.get(protectionCache);
        if (!cache) {
            cache = new WeakMap();
            allScopeSemanticOwnerCaches.set(protectionCache, cache);
        }
        const cached = cache.get(parent);
        if (cached !== undefined) return cached;
    }
    const isUIBoundary = (ancestor: Element): boolean =>
        isStructuralContainer(ancestor) ||
        allScopeUIRoles.has(ancestor.getAttribute('role')?.trim().toLowerCase() ?? '');
    const result = hasComposedAncestor(
        element,
        (ancestor) =>
            isRawAllScopeControl(ancestor) ||
            getAllScopeCandidateKind(ancestor) === 'content' ||
            collectDoubleBrParagraphBarriers(ancestor, shouldStayOriginal, protectionCache, protectionOptions) !== null,
        isUIBoundary,
    );
    cache?.set(parent!, result);
    return result;
}

function hasMeaningfulDirectTextSiblingInInlineRun(
    child: ChildNode,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    const textNodes: Text[] = [];
    let count = 0;
    const scanDirection = (step: (node: ChildNode) => ChildNode | null): void => {
        for (let current = step(child); current && count < maxDirectRunNodes; current = step(current)) {
            count += 1;
            if (current.nodeType === 1) {
                if (isBlockBoundary(current as Element)) break;
                continue;
            }
            if (current.nodeType === 3 && readTranslationTextNode(current as Text, protectionOptions).trim().length > 0) {
                textNodes.push(current as Text);
            }
        }
    };
    scanDirection((node) => node.previousSibling);
    scanDirection((node) => node.nextSibling);
    return textNodes.length > 0 && hasMeaningfulTranslationTextInNodes(
        textNodes,
        shouldStayOriginal,
        protectionCache,
        protectionOptions,
    );
}

/**
 * 通用 div 等无语义块标签内的行内交互链接（如论文文献引用），只要在同一内联 run 中
 * 拥有有效直属文本兄弟，就归属为该正文段的行内成员，避免在引用链接处切碎整段。
 */
function hasInlineProseBlockOwner(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    let current: Element = element;
    let parent = getComposedParent(current);
    let depth = 0;
    let hasProseSiblingText = false;
    while (parent && !isDocumentSurface(parent) && depth < maxComposedAncestorDepth) {
        depth += 1;
        if (isStructuralContainer(parent) ||
            allScopeUIRoles.has(parent.getAttribute('role')?.trim().toLowerCase() ?? '')) {
            return false;
        }
        if (!hasProseSiblingText && current.parentElement === parent &&
            hasMeaningfulDirectTextSiblingInInlineRun(current, shouldStayOriginal, protectionCache, protectionOptions)) {
            hasProseSiblingText = true;
        }
        if (isBlockBoundary(parent)) return hasProseSiblingText;
        current = parent;
        parent = getComposedParent(current);
    }
    return false;
}

function isCompactSensitiveAnchor(element: Element): boolean {
    return getElementTagName(element) === 'a' && !hasFocusableTabIndex(element);
}

function hasDirectNonWhitespaceText(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3 && readTranslationTextNode(child as Text, protectionOptions).trim().length > 0) {
            return true;
        }
    }
    return false;
}

/**
 * 默认 `content` 范围内，未归属任何语义正文块且最近块级祖先因存在可读块级子节点而无法整体翻译的
 * 独立普通 `<a>`（例如与块级元素并列或包在行内自定义元素中）保留为 `content` 候选，
 * 既避免漏译又在双语模式下保留原文与译文；若行内链或块级宿主含直接文本兄弟，则让位给行内分段。
 */
function isOrphanReadableAnchor(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    let current = element;
    let parent = getComposedParent(current);
    while (parent && !isBlockBoundary(parent)) {
        if (hasDirectNonWhitespaceText(parent, protectionOptions)) return false;
        current = parent;
        parent = getComposedParent(current);
    }
    if (!parent) return true;
    if (hasDirectNonWhitespaceText(parent, protectionOptions)) return false;
    return hasReadableBlockChild(parent, shouldStayOriginal, protectionCache, protectionOptions) ||
        hasNestedTranslationControl(parent, protectionOptions);
}

/**
 * 默认 `content` 范围内，普通内联/块级/可换行 `<a>` 仍属可读链接，不应被原位替换丢失原文；
 * 仅在紧凑 UI 区域（非正文祖先）、硬裁切/紧高度约束或 flex/grid + nowrap/pre 单行布局下按控件处理。
 */
function isCompactAnchorControl(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
    preloadedStyle?: ClipStyleLike,
): boolean {
    if (hasCompactUIRegionAncestor(element) &&
        !hasCompactUIRegionProseAncestor(element, shouldStayOriginal, protectionCache, protectionOptions)) {
        return true;
    }
    const style = preloadedStyle ?? (getCachedComputedStyle(element) as ClipStyleLike | undefined);
    if (!style) return false;
    if (matchesHardClipCompactStyle(element, style) || matchesTightExplicitHeight(element, style)) {
        return true;
    }
    const display = readStyleProp(style, style.display, 'display');
    const whiteSpace = readStyleProp(style, style.whiteSpace, 'white-space');
    return flexOrGridDisplays.has(display) && (whiteSpace === 'nowrap' || whiteSpace === 'pre');
}

/**
 * 普通 `inline-flex`/`inline-grid` `<a>` 会被 CSS 块化其直接内联标签子项；
 * 若子项抢先成为独立 `content` 块，会在水平链接行内各自插入双语行导致竖排挤压。
 * 让位给非控件、非紧凑、未受保护的 `<a>` 及其外层块级宿主后，整句保持为单一双语块。
 */
function shouldYieldToInlineFlexAnchor(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    if (!blockifiableInlineLabelTags.has(getElementTagName(element)) || hasFocusableTabIndex(element)) {
        return false;
    }
    const parent = getComposedParent(element);
    if (!parent || getElementTagName(parent) !== 'a' || isBlockBoundary(parent)) return false;
    const parentStyle = getCachedComputedStyle(parent) as ClipStyleLike | undefined;
    if (!parentStyle || !flexOrGridDisplays.has(readStyleProp(parentStyle, parentStyle.display, 'display'))) {
        return false;
    }
    return !isRawTranslationControlElement(parent) &&
        !shouldStayOriginal?.(parent) &&
        !isProtectedTextElement(parent) &&
        !isCompactAnchorControl(parent, shouldStayOriginal, protectionCache, protectionOptions, parentStyle) &&
        !hasProseBlockDescendant(element) &&
        !hasNestedTranslationControl(parent, protectionOptions);
}

/**
 * 判定元素在双语模式下是否应自动降级为紧凑单译文模式，避免第二行译文撑破固定高度的交互控件。
 * 覆盖原生/ARIA 控件（含 `<option>`/`<optgroup>`）、紧凑导航/工具栏标签以及标签形态的交互外壳；
 * 普通 `<a>` 链接、包裹长段或多句正文的按钮卡片、标题与正文块仍保持双语对照。
 */
export function shouldUseSingleTranslationInBilingualMode(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    if (isTranslationControlElement(element, protectionOptions)) return true;
    if (findTranslationControlOwner(element, protectionOptions) !== null) return true;
    if (isSemanticHeadingElement(element)) return false;
    if (isProseWrappingControl(element, protectionOptions)) return false;
    if (isInteractiveSurface(element, protectionOptions) &&
        isControlLabelSurface(element, undefined, undefined, protectionOptions) &&
        (!isCompactSensitiveAnchor(element) ||
            isCompactAnchorControl(element, undefined, undefined, protectionOptions))) {
        return true;
    }
    return isBlockBoundary(element) &&
        isCompactUIRegionControl(element, undefined, undefined, protectionOptions) &&
        !hasCompactUIRegionProseAncestor(element, undefined, undefined, protectionOptions);
}

/**
 * 控件内的 flex/grid 标签属于同一个交互语义单元，不能因为生成块盒就成为双语段落。
 * 使用 composed 祖先也能覆盖开放 Shadow DOM 中的标签；保持与核心硬守卫相同的深度上限。
 */
export function findTranslationControlOwner(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): Element | null {
    const cache = getActiveDomReadCache();
    const controlOwners = cache && !protectionOptions?.sourceTextValues
        ? (cache.controlOwners ??= new WeakMap())
        : undefined;
    if (controlOwners?.has(element)) return controlOwners.get(element)!;
    const chain: Element[] = [];
    let current: Element | null = element;
    let depth = 0;
    let owner: Element | null = null;
    while (current && !isDocumentSurface(current)) {
        if (depth > maxComposedAncestorDepth) return null;
        if (controlOwners?.has(current)) {
            owner = controlOwners.get(current)!;
            break;
        }
        if (isTranslationTooltip(current)) break;
        if (isTranslationControlElement(current, protectionOptions)) {
            owner = current;
            break;
        }
        chain.push(current);
        current = getComposedParent(current);
        depth += 1;
    }
    if (controlOwners) {
        for (const item of chain) controlOwners.set(item, owner);
        if (current && !isDocumentSurface(current)) controlOwners.set(current, owner);
    }
    return owner;
}

/**
 * 可点击卡片或菜单项可能包含独立操作按钮；这些边界不能被外层控件整块吞并。
 * 扫描超限时同样选择拆分标签，避免对异常宽深控件执行无界探测。
 */
function computeHasNestedTranslationControl(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    const pending: Element[] = [element];
    let visited = 0;
    while (pending.length > 0) {
        const current = pending.pop()!;
        if (current !== element && isTranslationControlElement(current, protectionOptions)) return true;
        visited += 1;
        const children = current.children;
        const shadowChildren = current.shadowRoot?.children;
        if (visited + pending.length + children.length + (shadowChildren?.length ?? 0) > maxDirectRunNodes) return true;
        for (let index = 0; index < children.length; index += 1) pending.push(children[index]!);
        if (shadowChildren) {
            for (let index = 0; index < shadowChildren.length; index += 1) pending.push(shadowChildren[index]!);
        }
    }
    return false;
}

function hasNestedTranslationControl(
    element: Element,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    const cache = getActiveDomReadCache();
    const useCache = cache && !protectionOptions?.sourceTextValues;
    if (useCache) {
        const cached = cache.nestedControls?.get(element);
        if (cached !== undefined) return cached;
    }
    const result = computeHasNestedTranslationControl(element, protectionOptions);
    if (useCache) (cache.nestedControls ??= new WeakMap()).set(element, result);
    return result;
}

export function hasDirectReadableText(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    let inlineNodes: ChildNode[] | undefined;
    let count = 0;
    for (let child = element.firstChild; child; child = child.nextSibling) {
        count += 1;
        if (count > maxDirectRunNodes) return false;
        if (child.nodeType === 3) {
            if (readTranslationTextNode(child as Text, protectionOptions).trim().length > 0) {
                (inlineNodes ??= []).push(child);
            }
        } else if (child.nodeType === 1 && !isBlockBoundary(child as Element)) {
            (inlineNodes ??= []).push(child);
        }
    }
    if (!inlineNodes) return false;
    return hasMeaningfulTranslationTextInNodes(
        inlineNodes,
        shouldStayOriginal,
        protectionCache,
        protectionOptions,
    );
}

function hasReadableBlockChildInternal(
    element: Element,
    shouldStayOriginal: ((element: Element) => boolean) | undefined,
    protectionCache: TranslationTextProtectionCache | undefined,
    protectionOptions: TranslationTextProtectionOptions | undefined,
    ignoreFlexOrGridBlockifiedInline: boolean,
    ignoreBilingualArtifacts: boolean,
): boolean {
    const cacheMap = ignoreFlexOrGridBlockifiedInline ? controlLabelBlockChildCaches : readableBlockChildCaches;
    let cache: WeakMap<Element, boolean> | undefined;
    if (protectionCache && !ignoreBilingualArtifacts) {
        cache = cacheMap.get(protectionCache);
        if (!cache) {
            cache = new WeakMap();
            cacheMap.set(protectionCache, cache);
        }
        const cached = cache.get(element);
        if (cached !== undefined) return cached;
    }
    let result = false;
    let count = 0;
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
        count += 1;
        if (count > maxBlockChildrenToProbe) {
            result = true;
            break;
        }
        // flex/grid 会把自有原文槽 blockify；已验证的槽是渲染包装，不是独立正文块。
        // 只信任调用方完成来源与节点身份校验后提供的集合，不按 class 放行。
        if (protectionOptions?.sourceTextSlotHosts?.has(child)) continue;
        if (ignoreBilingualArtifacts && isBilingualArtifactElement(child)) continue;
        if (!isBlockBoundary(child)) continue;
        if (ignoreFlexOrGridBlockifiedInline && isFlexOrGridBlockifiedInlineChild(child, element)) continue;
        if (hasMeaningfulTranslationTextInNodes(
            [child],
            shouldStayOriginal,
            protectionCache,
            protectionOptions,
        )) {
            result = true;
            break;
        }
    }
    cache?.set(element, result);
    return result;
}

export function hasReadableBlockChild(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): boolean {
    return hasReadableBlockChildInternal(
        element,
        shouldStayOriginal,
        protectionCache,
        protectionOptions,
        false,
        false,
    );
}

const doubleBrBarrierCaches = new WeakMap<TranslationTextProtectionCache, WeakMap<Element, ReadonlySet<Element> | null>>();

function computeDoubleBrParagraphBarriers(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): ReadonlySet<Element> | null {
    // 至少两组双 <br> 才会产生三段；沿 firstChild/nextSibling 单趟扫描并在超限时立即退出，
    // 避免在宽容器上分配 childNodes/children 集合，也不对普通节点触发 getComputedStyle。
    let count = 0;
    let barriers: Set<Element> | null = null;
    let firstBr: Element | null = null;
    for (let child = element.firstChild; child; child = child.nextSibling) {
        count += 1;
        if (count > maxDirectRunNodes) return null;
        if (child.nodeType === 1 && getElementTagName(child as Element) === 'br') {
            const br = child as Element;
            if (!firstBr) {
                firstBr = br;
            } else {
                barriers ??= new Set();
                barriers.add(firstBr);
                barriers.add(br);
            }
            continue;
        }
        if ((child.nodeType === 3 && !/\S/u.test((child as Text).data)) || child.nodeType === 8) {
            continue;
        }
        firstBr = null;
    }
    if (!barriers || barriers.size < 4) return null;

    const tag = getElementTagName(element);
    if (!isBlockBoundary(element) && !genericBrInlineWrapperTags.has(tag)) return null;

    let paragraphs = 0;
    let current: ChildNode[] = [];
    const flushParagraph = () => {
        if (current.length > 0 && (
            current.some((node) => node.nodeType === 1 &&
                (node as Element).matches('[data-fr-translation-segment="true"]')) ||
            hasMeaningfulTranslationTextInNodes(current, shouldStayOriginal, protectionCache, protectionOptions)
        )) {
            paragraphs += 1;
        }
        current = [];
    };

    for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1 && (barriers.has(child as Element) || isBlockBoundary(child as Element))) {
            flushParagraph();
            continue;
        }
        current.push(child);
    }
    flushParagraph();
    return paragraphs >= minGenericDoubleBrParagraphs ? barriers : null;
}

/**
 * 识别由连续 `<br>`（至少两个直接子级换行标签，中间仅隔空白或注释）构成的旧式段落边界。
 * 只有分出至少三段有效内容或已物化分段槽时才返回屏障集合，避免拆开常规双段评论、短推文或诗行。
 */
export function collectDoubleBrParagraphBarriers(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
): ReadonlySet<Element> | null {
    let cache: WeakMap<Element, ReadonlySet<Element> | null> | undefined;
    if (protectionCache) {
        cache = doubleBrBarrierCaches.get(protectionCache);
        if (!cache) {
            cache = new WeakMap();
            doubleBrBarrierCaches.set(protectionCache, cache);
        }
        if (cache.has(element)) return cache.get(element)!;
    }
    const result = computeDoubleBrParagraphBarriers(element, shouldStayOriginal, protectionCache, protectionOptions);
    cache?.set(element, result);
    return result;
}

/**
 * 只切分混合块的直接内联内容。块级子节点作为屏障并保留自己的候选；受保护的内联节点
 * 以原子源结构留在 run 中，但其文本不会进入翻译请求。
 */
export function getDirectInlineRuns(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    skipStructuralAncestorCheck = false,
    isAdditionalBarrier?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
    scope: TranslationScope = 'content',
    allowInlineContainer = false,
    regionOptions?: StructuralRegionOptions,
): ChildNode[][] {
    if (scope === 'content' && (isDocumentSurface(element) || isStructuralContainer(element, regionOptions) ||
        (!skipStructuralAncestorCheck && hasStructuralAncestor(element, regionOptions)))) return [];
    if (shouldStayOriginal?.(element) || isProtectedTextElement(element) ||
        (scope === 'content' && !allowInlineContainer && !isBlockBoundary(element))) return [];
    // 控件只能走保留宿主标签/图标的实时文本槽路径，不能拆出会增加第二行的内联段落。
    const controlOwner = findTranslationControlOwner(element, protectionOptions);
    if (controlOwner && !hasNestedTranslationControl(controlOwner, protectionOptions)) return [];
    if (element.childNodes.length > maxDirectRunNodes) return [];
    if (!hasDirectReadableText(element, shouldStayOriginal, protectionCache, protectionOptions)) return [];
    const hasBlockBarrier = hasReadableBlockChild(element, shouldStayOriginal, protectionCache, protectionOptions);
    let hasAdditionalBarrier = false;
    if (!hasBlockBarrier && isAdditionalBarrier) {
        for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
            if (isAdditionalBarrier(child)) {
                hasAdditionalBarrier = true;
                break;
            }
        }
    }
    if (!hasBlockBarrier && !hasAdditionalBarrier &&
        !(scope === 'all' && isDocumentSurface(element))) return [];

    const runs: ChildNode[][] = [];
    let current: ChildNode[] = [];
    const flush = () => {
        if (current.length > 0 &&
            hasMeaningfulTranslationTextInNodes(
                current,
                shouldStayOriginal,
                protectionCache,
                protectionOptions,
            )) {
            runs.push(current);
        }
        current = [];
    };

    for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1 &&
            (isBlockBoundary(child as Element) || isAdditionalBarrier?.(child as Element))) {
            flush();
            continue;
        }
        current.push(child);
    }
    flush();
    return runs;
}

export interface GenericClassification {
    kind: 'content' | 'control';
    reason: string;
}

/**
 * 页面发现与悬浮共用的纯本地候选分类；刻意将边界分类与渲染布局分离。
 */
export function classifyGenericCandidate(
    element: Element,
    shouldStayOriginal?: (element: Element) => boolean,
    skipStructuralAncestorCheck = false,
    protectionCache?: TranslationTextProtectionCache,
    protectionOptions?: TranslationTextProtectionOptions,
    scope: TranslationScope = 'content',
    regionOptions?: StructuralRegionOptions,
): GenericClassification | null {
    const semanticHeading = isSemanticHeadingElement(element);
    if (isDocumentSurface(element) || (scope === 'content' && (isStructuralContainer(element, regionOptions) ||
        (!skipStructuralAncestorCheck && hasStructuralAncestor(element, regionOptions) && !semanticHeading)))) {
        return null;
    }
    if (shouldStayOriginal?.(element) || isAccessibleSplitHeadingLine(element)) return null;

    // 按钮型 input 的标签写在 value 属性里，元素内部没有任何 Text 节点，因此必须先于
    // 表单文本保护判定，交由控件属性渲染路径处理。
    if (getTranslatableControlValueAttribute(element)) {
        return {kind: 'control', reason: 'generic-control-value'};
    }
    if (isProtectedTextElement(element)) return null;

    // 全部节点范围保持既有的"整页即界面"判定；正文范围只放开呈标签形态的交互外壳与
    // 紧凑导航/工具栏标签，同时排除包裹长段或多句正文的按钮卡片，让正文继续保留双语对照。
    const hasRawControlSemantics = isRawTranslationControlElement(element);
    const proseWrappingControl = hasRawControlSemantics && isProseWrappingControl(element, protectionOptions);
    const blockBoundary = isBlockBoundary(element);
    const compactUIRegionControl = !hasRawControlSemantics && !semanticHeading && blockBoundary &&
        isCompactUIRegionControl(element, shouldStayOriginal, protectionCache, protectionOptions) &&
        !hasCompactUIRegionProseAncestor(element, shouldStayOriginal, protectionCache, protectionOptions);
    const scopeAllInteractive = !hasRawControlSemantics &&
        scope === 'all' &&
        isAllScopeControl(element, protectionOptions);
    const labelInteractive = !hasRawControlSemantics && !scopeAllInteractive &&
        isInteractiveSurface(element, protectionOptions) &&
        isControlLabelSurface(element, shouldStayOriginal, protectionCache, protectionOptions);
    const interactiveControl = scopeAllInteractive || labelInteractive;
    let semanticOwner: boolean | undefined;
    const hasSemanticOwner = () => (semanticOwner ??=
        hasAllScopeSemanticOwner(element, shouldStayOriginal, protectionCache, protectionOptions) ||
        (!blockBoundary && hasInlineProseBlockOwner(element, shouldStayOriginal, protectionCache, protectionOptions)));
    const ownsInteractiveControl = interactiveControl &&
        !hasSemanticOwner() &&
        (scopeAllInteractive ||
            !isCompactSensitiveAnchor(element) ||
            isCompactAnchorControl(element, shouldStayOriginal, protectionCache, protectionOptions));
    if ((hasRawControlSemantics && !proseWrappingControl) ||
        compactUIRegionControl ||
        ownsInteractiveControl) {
        // 紧凑导航/工具栏内的非交互子标签（如 flex <a> 下的 blockified <span>）让位于外层 <a>，
        // 避免子标签在后序遍历中抢先成为独立候选。
        if (compactUIRegionControl && !interactiveControl &&
            findCompactUIRegionAnchorOwner(element, shouldStayOriginal, protectionCache, protectionOptions)) {
            return null;
        }
        // 内层按钮保留独立候选，避免外层控件吞并独立操作。
        if (hasNestedTranslationControl(element, protectionOptions)) return null;
        if (!hasMeaningfulTranslationTextInNodes(
            [element],
            shouldStayOriginal,
            protectionCache,
            protectionOptions,
        )) return null;
        return {kind: 'control', reason: 'generic-control'};
    }

    const block = blockBoundary || proseWrappingControl;
    const orphanReadableAnchor = !block && scope === 'content' &&
        labelInteractive &&
        isCompactSensitiveAnchor(element) &&
        !hasSemanticOwner() &&
        isOrphanReadableAnchor(element, shouldStayOriginal, protectionCache, protectionOptions);
    if (!block && !orphanReadableAnchor && (scope === 'content' || hasSemanticOwner())) return null;
    if (scope === 'content' && !hasRawControlSemantics && blockBoundary &&
        shouldYieldToInlineFlexAnchor(element, shouldStayOriginal, protectionCache, protectionOptions)) {
        return null;
    }
    // GitHub Primer 等组件用 display:flex 的 span 排版按钮标签。后序发现必须等到
    // 控件本身再选 control，否则标签会抢先成为 content 并在固定高度按钮里插入双语行。
    const controlOwner = findTranslationControlOwner(element, protectionOptions);
    if (controlOwner && !hasNestedTranslationControl(controlOwner, protectionOptions)) return null;
    if (!hasMeaningfulTranslationTextInNodes(
        [element],
        shouldStayOriginal,
        protectionCache,
        protectionOptions,
    )) return null;
    // 含可读块级子节点的容器是结构边界，不是回退目标。若悬浮时选中它，实际命中位于
    // header/aside 子节点时可能误翻译整个应用外壳。
    if (!hasAccessibleSplitHeading(element) &&
        hasReadableBlockChild(element, shouldStayOriginal, protectionCache, protectionOptions)) return null;
    return {
        kind: controlOwner ? 'control' : proseWrappingControl ? 'content' : scope === 'all' ? getAllScopeCandidateKind(element) : 'content',
        reason: controlOwner ? 'generic-control-label' : block ? 'generic-readable-block' : 'generic-readable-label',
    };
}
