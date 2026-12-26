/**
 * @file src/core/translation/serialization.ts
 *
 * 文件职责：把候选 DOM 安全序列化为可翻译文本槽，并在异步请求后依据源快照恢复到仍然匹配的真实节点。
 * 主要内容：定义 TranslationTextSlot、TranslationSourceSnapshot 与样式覆盖规则，重导出独立的纯文本槽协议，负责活节点收集（排除候选内的独立 tooltip）、译文写入克隆、可无损拍平骨架的整段原文重建、整块译文纯文本降级与仅译文模式下的中性锚槽分配、隐藏/编辑/宿主 metadata 省略、链接实际颜色与可见公式骨架保全、译文产物过滤，以及支持同批样式/几何读数复用，识别 line-clamp 与溢出截断并提供临时解除截断的样式覆盖规则。 可核对的公开符号包括 TranslationTextSlot、TranslationSourceSnapshot、SerializedTranslationSlots、TranslationStyleOverride、translationTruncationStyleOverrides、serializeTranslationSlots、parseTranslationSlots、createTranslationSourceSnapshot、buildWholeBlockTranslationSource、buildSingleTranslationSlots。
 * 模块边界：本文件属于可独立测试的 core 候选领域；可以读取传入 DOM 以计算结果，但不访问配置存储、不调用 provider、不注册页面监听器，也不负责译文渲染或 feature 生命周期。
 */

import {createTranslationTextProtectionCache, isIdentifierLikeText, isTranslationTextNodeProtected, normalizeTranslationText, readTranslationTextNode} from './text';
import {unwrapWrappedParagraphs} from './wrappedParagraphs';
import type {TranslationTextProtectionCache} from './text';
import type {TranslationLayoutMeasurements, TranslationLayoutStyle} from './layoutMeasurements';
import {
    createSynchronousDomReadCache,
    getActiveDomReadCache,
    getCachedComputedStyle,
    getElementTagName,
    hasContentEditableMarker,
    isForeignTranslationBoundary,
    isHardPruneTag,
    isAccessibleSplitHeadingLine,
    isHiddenTranslationElement,
    isIconFontElement,
    isTextInNestedTranslationTooltip,
    isTranslationTooltip,
    withSynchronousDomReadCache,
} from './dom';
import type {TranslationTextProtectionOptions} from './dom';
import {cloneTranslationElementInert} from './inertClone';

const translationArtifactClasses = [
    'fluent-read-bilingual-content',
    'fluent-read-loading',
    'fluent-read-retry-wrapper',
] as const;

// 与 renderer 的本地公式白名单保持一致；内部 aria-hidden 常指可视排版副本，
// 交给公式净化器去掉辅助 MathML/TeX，不能按普通隐藏正文逐节点丢弃。
const sourceFormulaClasses = [
    'MathJax', 'MathJax_Display', 'MathJax_SVG', 'MathJax_CHTML',
    'katex', 'mwe-math-element', 'ltx_Math',
] as const;

function isTranslationArtifactElement(element: Element): boolean {
    if (element.getAttribute('data-fr-translation-owned') === 'true') return true;
    const classList = element.classList;
    if (classList.length === 0) return false;
    for (const className of translationArtifactClasses) {
        if (classList.contains(className)) return true;
    }
    return false;
}

function isSourceFormulaElement(element: Element): boolean {
    const tag = getElementTagName(element);
    if (tag === 'math' || tag === 'mjx-container') return true;
    const classList = element.classList;
    if (classList.length === 0) return false;
    for (const className of sourceFormulaClasses) {
        if (classList.contains(className)) return true;
    }
    return false;
}

export interface TranslationTextSlot {
    node: Text;
    prefix: string;
    suffix: string;
    source: string;
}

export interface TranslationSourceSnapshot {
    clone: HTMLElement;
    slots: TranslationTextSlot[];
}

export {serializeTranslationSlots, parseTranslationSlots, type SerializedTranslationSlots} from './slotProtocol';

export interface TranslationStyleOverride {
    property: string;
    value: string;
    priority: string;
}

export const translationLineClampStyleOverrides: readonly TranslationStyleOverride[] = [
    {property: '-webkit-line-clamp', value: 'unset', priority: 'important'},
    {property: 'line-clamp', value: 'unset', priority: 'important'},
];

export const translationTruncationStyleOverrides: readonly TranslationStyleOverride[] = [
    ...translationLineClampStyleOverrides,
    {property: 'max-height', value: 'unset', priority: 'important'},
];

/** 固定高度且内容向外溢出的自然流容器需要暂时恢复为内容高度。 */
export const translationHeightStyleOverrides: readonly TranslationStyleOverride[] = [
    {property: 'height', value: 'auto', priority: 'important'},
];

/** 固定高度且包含浮动后代的非 BFC 块级容器扩高时须同步建立 BFC，防止高度坍缩并泄漏浮动。 */
export const translationHeightFlowRootStyleOverrides: readonly TranslationStyleOverride[] = [
    ...translationHeightStyleOverrides,
    {property: 'display', value: 'flow-root', priority: 'important'},
];

const FLOAT_ACTIVE_VALUES = new Set(['left', 'right', 'inline-start', 'inline-end']);
const BFC_OVERFLOW_VALUES = new Set(['hidden', 'auto', 'scroll']);
const BFC_CONTAIN_TOKENS = new Set(['layout', 'paint', 'content', 'strict']);
const BFC_DISPLAY_VALUES = new Set([
    'flow-root', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid',
    'table', 'inline-table', 'table-cell', 'table-caption',
]);
const MAX_FLOAT_CONTAINER_SCAN_DEPTH = 3;
const MAX_FLOAT_CONTAINER_SCAN_NODES = 64;

const mediaHeightContainerTags = new Set(['svg', 'img', 'picture', 'canvas']);
const FIXED_INLINE_MEDIA_SIZE_PATTERN = /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.\d*[1-9]\d*)(?:px|rem|em)$/iu;
const MAX_MEDIA_CONTAINER_SCAN_DEPTH = 3;
const MAX_MEDIA_CONTAINER_SCAN_NODES = 24;

function hasFixedInlineMediaDimensions(element: Element): boolean {
    const style = (element as Partial<HTMLElement>).style;
    const width = String(style?.width ?? '').trim();
    const height = String(style?.height ?? '').trim();
    return FIXED_INLINE_MEDIA_SIZE_PATTERN.test(width) && FIXED_INLINE_MEDIA_SIZE_PATTERN.test(height);
}

/**
 * 判定固定高度/最大高度祖先是否在非翻译兄弟分支中包含可能随容器高度解除而放大的图标或媒体。
 * 显式锁定固定内联尺寸（px/rem/em）的媒体不会随祖先高度放开而异常放大。
 */
export function isMediaMixedHeightContainer(element: HTMLElement, branch: HTMLElement): boolean {
    if (element === branch) return false;
    const stack: Array<{node: Element; depth: number}> = [];
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
        if (child === branch || isTranslationArtifactElement(child) || isSourceFormulaElement(child)) continue;
        stack.push({node: child, depth: 1});
    }
    let visited = 0;
    while (stack.length > 0 && visited < MAX_MEDIA_CONTAINER_SCAN_NODES) {
        const {node, depth} = stack.pop()!;
        visited += 1;
        if (mediaHeightContainerTags.has(getElementTagName(node))) {
            if (!hasFixedInlineMediaDimensions(node)) return true;
            continue;
        }
        if (depth >= MAX_MEDIA_CONTAINER_SCAN_DEPTH) continue;
        for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
            if (isTranslationArtifactElement(child) || isSourceFormulaElement(child)) continue;
            stack.push({node: child, depth: depth + 1});
        }
    }
    return false;
}


const naturalFlowDisplays = new Set([
    'block', 'flow-root', 'flex', 'grid', 'inline-block', 'inline-flex', 'inline-grid',
]);

function getLayoutStyle(element: HTMLElement, measurements?: TranslationLayoutMeasurements): TranslationLayoutStyle | undefined {
    if (measurements) return measurements.style(element);
    try {
        return element.ownerDocument?.defaultView?.getComputedStyle(element);
    } catch {
        return undefined;
    }
}

function isPositionedStyle(style: TranslationLayoutStyle): boolean {
    const position = String(style.position || '').trim().toLowerCase();
    if (['absolute', 'fixed', 'sticky'].includes(position)) return true;
    // 独立变换不合并进 computed transform；视觉位移不能作为自然流扩高的依据。
    for (const property of ['transform', 'translate', 'rotate', 'scale'] as const) {
        const value = String(style[property] || '').trim().toLowerCase();
        if (value !== '' && value !== 'none') return true;
    }
    return false;
}

function isHeightBoundaryStyle(element: HTMLElement, style: TranslationLayoutStyle): boolean {
    if (element === element.ownerDocument?.documentElement || element === element.ownerDocument?.body) return true;
    const overflowY = String(style.overflowY || style.overflow || '').trim().toLowerCase();
    return ['auto', 'scroll'].includes(overflowY) || isPositionedStyle(style);
}

/** 不向文档表面、滚动容器或脱离自然流的定位边界扩展固定高度。 */
export function isTranslationHeightBoundary(element: HTMLElement, measurements?: TranslationLayoutMeasurements): boolean {
    const style = getLayoutStyle(element, measurements);
    return !style || isHeightBoundaryStyle(element, style);
}

function hasGeometryOverflow(element: HTMLElement, branch: HTMLElement, measurements?: TranslationLayoutMeasurements): boolean {
    try {
        const elementRect = measurements ? measurements.rect(element) : element.getBoundingClientRect();
        const branchRect = measurements ? measurements.rect(branch) : branch.getBoundingClientRect();
        if (!elementRect || !branchRect) return false;
        return branchRect.top < elementRect.top - 1 || branchRect.bottom > elementRect.bottom + 1;
    } catch {
        return false;
    }
}

function readBoxMetrics(element: HTMLElement, measurements?: TranslationLayoutMeasurements) {
    if (measurements?.boxMetrics) return measurements.boxMetrics(element);
    try {
        return {clientHeight: element.clientHeight, scrollHeight: element.scrollHeight};
    } catch {
        // 某些测试/宿主 DOM 没有完整 layout API，继续使用几何检查。
        return undefined;
    }
}

/**
 * 判定固定高度自然流容器是否因翻译分支实际变高而需要扩高。
 * branch 必须是通向翻译 owner 的直接 composed 子元素；定位/变换分支不作为依据。
 */
export function hasTranslationHeightOverflow(element: HTMLElement, branch: HTMLElement, measurements?: TranslationLayoutMeasurements): boolean {
    if (isMediaMixedHeightContainer(element, branch)) return false;
    // 每个候选的布局复核都会走到这里；同一元素只取一次计算样式，
    // 避免为 boundary、branch 和高度判定重复触发三次样式重算。
    const style = getLayoutStyle(element, measurements);
    if (!style || isHeightBoundaryStyle(element, style)) return false;
    const branchStyle = element === branch ? style : getLayoutStyle(branch, measurements);
    if (!branchStyle || isPositionedStyle(branchStyle)) return false;
    const overflowY = String(style.overflowY || style.overflow || '').trim().toLowerCase();
    if (['hidden', 'clip'].includes(overflowY)) return false;
    const height = Number.parseFloat(String(style.height || ''));
    const display = String(style.display || '').trim().toLowerCase();
    if (!Number.isFinite(height) || height <= 0 || !naturalFlowDisplays.has(display)) return false;
    if (element === branch) {
        const box = readBoxMetrics(element, measurements);
        if (box && box.scrollHeight > box.clientHeight + 1) return true;
    }
    return hasGeometryOverflow(element, branch, measurements);
}

function getFloatValue(style: TranslationLayoutStyle): string {
    const value = style.cssFloat || style.getPropertyValue('float');
    return String(value || '').trim().toLowerCase();
}

function isBfcStyle(style: TranslationLayoutStyle): boolean {
    const display = String(style.display || '').trim().toLowerCase();
    if (BFC_DISPLAY_VALUES.has(display)) return true;
    const position = String(style.position || '').trim().toLowerCase();
    if (position === 'absolute' || position === 'fixed') return true;
    if (FLOAT_ACTIVE_VALUES.has(getFloatValue(style))) return true;
    const overflowX = String(style.overflowX || style.overflow || '').trim().toLowerCase();
    const overflowY = String(style.overflowY || style.overflow || '').trim().toLowerCase();
    // overflow: clip 不会建立新的 BFC。
    if (BFC_OVERFLOW_VALUES.has(overflowX) || BFC_OVERFLOW_VALUES.has(overflowY)) return true;
    const contain = String(style.contain || '').trim().toLowerCase();
    if (contain && contain.split(/\s+/u).some((token) => BFC_CONTAIN_TOKENS.has(token))) return true;
    const columnCount = String(style.columnCount || '').trim().toLowerCase();
    return columnCount !== '' && columnCount !== 'auto' && columnCount !== 'none';
}

function hasFormattingContextFloat(
    element: HTMLElement,
    branch: HTMLElement,
    measurements?: TranslationLayoutMeasurements,
): boolean {
    const stack: Array<{node: HTMLElement; depth: number}> = [];
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
        if (child === branch || isTranslationArtifactElement(child) || isSourceFormulaElement(child)) continue;
        stack.push({node: child as HTMLElement, depth: 1});
    }
    // 优先检查通向译文的 branch，避免兄弟节点较多时错过当前浮动分支。
    if (branch !== element) stack.push({node: branch, depth: 1});
    let visited = 0;
    while (stack.length > 0 && visited < MAX_FLOAT_CONTAINER_SCAN_NODES) {
        const {node, depth} = stack.pop()!;
        visited += 1;
        const childStyle = getLayoutStyle(node, measurements);
        if (!childStyle) continue;
        const childPosition = String(childStyle.position || '').trim().toLowerCase();
        if (childPosition === 'absolute' || childPosition === 'fixed') continue;
        if (FLOAT_ACTIVE_VALUES.has(getFloatValue(childStyle))) return true;
        if (depth >= MAX_FLOAT_CONTAINER_SCAN_DEPTH || isBfcStyle(childStyle)) continue;
        for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
            if (isTranslationArtifactElement(child) || isSourceFormulaElement(child)) continue;
            stack.push({node: child as HTMLElement, depth: depth + 1});
        }
    }
    return false;
}

function supportsFlowRootDisplay(element: HTMLElement): boolean {
    const css = element.ownerDocument?.defaultView?.CSS;
    if (typeof css?.supports !== 'function') return true;
    return css.supports('display', 'flow-root');
}

/**
 * 解析固定高度容器扩高时需要的样式覆盖：
 * - 非 BFC 的 display:block 且含浮动后代时，配对 display:flow-root 保持浮动包裹；
 * - 若宿主引擎不支持 display:flow-root，返回空数组以避免高度放开后坍缩为 0px。
 */
export function resolveTranslationHeightStyleOverrides(
    element: HTMLElement,
    branch: HTMLElement,
    measurements?: TranslationLayoutMeasurements,
): readonly TranslationStyleOverride[] {
    const style = getLayoutStyle(element, measurements);
    if (!style || String(style.display || '').trim().toLowerCase() !== 'block' || isBfcStyle(style)) {
        return translationHeightStyleOverrides;
    }
    if (!hasFormattingContextFloat(element, branch, measurements)) {
        return translationHeightStyleOverrides;
    }
    return supportsFlowRootDisplay(element) ? translationHeightFlowRootStyleOverrides : [];
}

type TranslationTextSlotParts = Omit<TranslationTextSlot, 'node'>;

function isUnicodeWhitespaceCode(code: number): boolean {
    if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0D);
    if (code < 0xA0) return false;
    return code === 0xA0 || code === 0xFEFF || code === 0x3000 || code === 0x1680
        || (code >= 0x2000 && code <= 0x200A)
        || code === 0x2028 || code === 0x2029 || code === 0x202F || code === 0x205F;
}

/** 零正则按 Unicode 空白拆分前后缀与正文，避免每文本节点执行回溯捕获正则。 */
function splitSlotWhitespace(value: string): TranslationTextSlotParts | null {
    const length = value.length;
    let start = 0;
    while (start < length && isUnicodeWhitespaceCode(value.charCodeAt(start))) start += 1;
    if (start === length) return null;
    let end = length;
    while (end > start && isUnicodeWhitespaceCode(value.charCodeAt(end - 1))) end -= 1;
    return {
        prefix: start === 0 ? '' : value.slice(0, start),
        source: start === 0 && end === length ? value : value.slice(start, end),
        suffix: end === length ? '' : value.slice(end),
    };
}

function translationTextSlotParts(
    node: Text,
    shouldStayOriginal: ((element: Element) => boolean) | undefined,
    ignoredExtensionElement: Element | undefined,
    protectionOptions: TranslationTextProtectionOptions | undefined,
    protectionCache: TranslationTextProtectionCache,
): TranslationTextSlotParts | null {
    const parts = splitSlotWhitespace(readTranslationTextNode(node, protectionOptions));
    if (!parts || isTranslationTextNodeProtected(
        node,
        shouldStayOriginal,
        ignoredExtensionElement,
        protectionOptions,
        protectionCache,
    )) return null;
    // 纯网址、域名及其他链接标识符只作为可见骨架保留。把它们逐槽发送给
    // 翻译服务既浪费请求，也会把正常的原样返回误判成翻译失败。
    // 标识符保护仅针对链接，普通正文不必额外规范化整段文本。
    if (node.parentElement?.closest('a[href]') && isIdentifierLikeText(parts.source)) return null;
    return parts;
}

function collectSlots(
    root: HTMLElement,
    shouldStayOriginal?: (element: Element) => boolean,
    ignoredExtensionElement?: Element,
    protectionOptions?: TranslationTextProtectionOptions,
    protectionCache = createTranslationTextProtectionCache(),
): TranslationTextSlot[] {
    if (!getActiveDomReadCache()) {
        return withSynchronousDomReadCache(createSynchronousDomReadCache(), () =>
            collectSlots(root, shouldStayOriginal, ignoredExtensionElement, protectionOptions, protectionCache));
    }
    const slots: TranslationTextSlot[] = [];
    const document = root.ownerDocument;
    if (!document?.createTreeWalker) return slots;
    const walker = document.createTreeWalker(root, 4);
    let current = walker.nextNode();
    while (current) {
        const node = current as Text;
        const parts = translationTextSlotParts(
            node,
            shouldStayOriginal,
            ignoredExtensionElement,
            protectionOptions,
            protectionCache,
        );
        if (parts && !isTextInNestedTranslationTooltip(node, root)) slots.push({node, ...parts});
        current = walker.nextNode();
    }
    return slots;
}

function collectSnapshotSlots(
    liveRoot: HTMLElement,
    cloneRoot: HTMLElement,
    shouldStayOriginal?: (element: Element) => boolean,
    ignoredExtensionElement?: Element,
    protectionOptions?: TranslationTextProtectionOptions,
    protectionCache = createTranslationTextProtectionCache(),
): TranslationTextSlot[] {
    const document = liveRoot.ownerDocument;
    if (!document?.createTreeWalker) return [];

    // cloneNode(true) 会保留文本节点的文档顺序；同步遍历两棵树可在线性复杂度内
    // 将每个实时槽映射到克隆节点，无需为每个槽重建兄弟索引路径。
    const liveWalker = document.createTreeWalker(liveRoot, 4);
    const cloneWalker = document.createTreeWalker(cloneRoot, 4);
    const slots: TranslationTextSlot[] = [];
    let liveNode = liveWalker.nextNode();
    let cloneNode = cloneWalker.nextNode();
    while (liveNode && cloneNode) {
        const parts = translationTextSlotParts(
            liveNode as Text,
            shouldStayOriginal,
            ignoredExtensionElement,
            protectionOptions,
            protectionCache,
        );
        if (parts && !isTextInNestedTranslationTooltip(liveNode, liveRoot)) slots.push({node: cloneNode as Text, ...parts});
        liveNode = liveWalker.nextNode();
        cloneNode = cloneWalker.nextNode();
    }
    return slots;
}

/**
 * 构建本地 DOM 骨架，只暴露可翻译文本槽。因此服务响应永远不能改写链接地址、
 * 行内代码、明确退出翻译的内容、属性或带宿主页事件的节点。
 */
export function createTranslationSourceSnapshot(
    node: HTMLElement,
    shouldStayOriginal?: (element: Element) => boolean,
    ignoredExtensionElement?: Element,
    protectionOptions?: TranslationTextProtectionOptions,
    shouldOmitFromTranslation?: (element: Element) => boolean,
    protectionCache?: TranslationTextProtectionCache,
): TranslationSourceSnapshot {
    return withSynchronousDomReadCache(getActiveDomReadCache() ?? createSynchronousDomReadCache(), () => {
        const clone = cloneTranslationElementInert(node);
        // 外部译文属于展示产物，不是需要保留的 code/notranslate 原文。连同其已接管
        // 的最小来源单元一起省略，防止 sanitizer 去掉标记后再次展示一份旧译文。
        if (isForeignTranslationBoundary(node)) {
            clone.replaceChildren();
            return {clone, slots: []};
        }
        // 每个槽都依据实时 composed tree 判断。脱离文档的克隆已失去站点选择器、继承
        // contenteditable 和 CSS 可见性规则所需的外部祖先，只能作为映射后的输出骨架。
        const slots = collectSnapshotSlots(
            node,
            clone,
            shouldStayOriginal,
            ignoredExtensionElement,
            protectionOptions,
            protectionCache,
        );
        // 先完成文本槽映射，再依据实时状态裁剪展示副本。仅从 provider 槽排除还不够：
        // sanitizer 会去掉宿主 class/hidden/style，并展开 textarea 等非内联标签，
        // 原本隐藏的辅助文字和编辑内容因此会意外出现在双语译文中。
        // 同步并行深度优先遍历 live/clone 子树，直接跳过已移除和公式子树，避免全子树 querySelectorAll('*')。
        const stack: Array<{live: Element | null; cloned: Element | null}> = [
            {live: node.firstElementChild, cloned: clone.firstElementChild},
        ];
        while (stack.length > 0) {
            const frame = stack[stack.length - 1]!;
            const element = frame.live;
            const clonedElement = frame.cloned;
            if (!element || !clonedElement) {
                stack.pop();
                continue;
            }
            frame.live = element.nextElementSibling;
            frame.cloned = clonedElement.nextElementSibling;
            const formula = isSourceFormulaElement(element);
            if (isTranslationArtifactElement(element) || isTranslationTooltip(element) ||
                isForeignTranslationBoundary(element) || isHiddenTranslationElement(element) ||
                hasContentEditableMarker(element) || isIconFontElement(element) ||
                shouldOmitFromTranslation?.(element) || (!formula && isHardPruneTag(element))) {
                clonedElement.remove();
                continue;
            }
            // 浏览器用布局分行，HTML 里的 span 之间可能没有空格；只给脱离页面的请求骨架补词界。
            if (isAccessibleSplitHeadingLine(element) && clonedElement.previousElementSibling) {
                clonedElement.before(clonedElement.ownerDocument.createTextNode(' '));
            }
            if (formula) continue;
            if (element.localName === 'a') {
                // 克隆脱离页面后会失去 class、祖先选择器与继承的颜色；在本地骨架上
                // 固化原链接的实际颜色，renderer 只放行这一项，不复制宿主的整段样式。
                const color = getCachedComputedStyle(element)?.color;
                if (color) (clonedElement as HTMLElement).style.color = color;
            }
            if (element.firstElementChild) {
                stack.push({live: element.firstElementChild, cloned: clonedElement.firstElementChild});
            }
        }
        return {clone, slots};
    });
}

/** 传入缓存只可在判定参数相同的同步只读阶段复用；写 DOM 后必须换新。 */
export function collectLiveTranslationTextSlots(
    node: HTMLElement,
    shouldStayOriginal?: (element: Element) => boolean,
    ignoredExtensionElement?: Element,
    protectionOptions?: TranslationTextProtectionOptions,
    protectionCache?: TranslationTextProtectionCache,
): TranslationTextSlot[] {
    return collectSlots(
        node,
        shouldStayOriginal,
        ignoredExtensionElement,
        protectionOptions,
        protectionCache,
    );
}

/**
 * 整块请求只接受能被纯文本完整表达的骨架：除文本槽和空白外，只允许链接、强调等
 * 不承载独立内容的内联包装与 <br>。行内代码、notranslate 术语、公式、图片、删除线
 * 或块级结构一旦出现，纯文本译文就会吞掉它们，此时必须保留逐槽骨架。
 */
const wholeBlockInlineTags = new Set([
    'a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'data', 'dfn', 'em', 'font', 'i', 'ins',
    'mark', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'wbr',
]);

/** 上下标只有 [1]、[note 2] 这类脚注标记能并入正文；指数或化学式拍平后会被读错。 */
const wholeBlockFootnoteMarker = /^\[[^[\]]{1,24}\]$/u;

export interface WholeBlockTranslationSourceOptions {
    /** 宿主以 pre、pre-wrap 等方式保留源码换行时，文本里的换行本身就是可见断行。 */
    preserveNewlines?: boolean;
    /** 仅译文不展示原文副本：保留可点击链接与原生 <br> 换行，不把含这些标签的骨架拍平。 */
    preserveInteractiveAndBreaks?: boolean;
}

/**
 * 为多槽快照重建整段原文，供一次整块请求使用；骨架无法无损拍平时返回 null，
 * 调用方继续逐槽请求。内联包装无缝拼接（Hello <b>world</b>! 仍是 Hello world!），
 * 源码空白折叠为单个空格，<br> 转为换行。只读取脱离文档的克隆，不修改节点。
 */
export function buildWholeBlockTranslationSource(
    snapshot: TranslationSourceSnapshot,
    options: WholeBlockTranslationSourceOptions = {},
): string | null {
    const document = snapshot.clone.ownerDocument;
    if (snapshot.slots.length < 2 || !document?.createTreeWalker) return null;
    const slots = new Map<Text, TranslationTextSlot>();
    for (let index = 0; index < snapshot.slots.length; index += 1) {
        const slot = snapshot.slots[index]!;
        slots.set(slot.node, slot);
    }
    // 1 | 4 分别是 SHOW_ELEMENT 与 SHOW_TEXT，避免依赖可能缺失的 NodeFilter 全局。
    const walker = document.createTreeWalker(snapshot.clone, 1 | 4);
    const parts: string[] = [];
    let newlines = 0;
    let space = false;
    const addGap = (whitespace: string) => {
        if (!whitespace) return;
        if (options.preserveNewlines && whitespace.includes('\n')) newlines += whitespace.split('\n').length - 1;
        else space = true;
    };
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (current.nodeType === 1) {
            const element = current as Element;
            const tag = element.localName;
            if (tag === 'br') {
                if (options.preserveInteractiveAndBreaks) return null;
                newlines += 1;
                continue;
            }
            if (options.preserveInteractiveAndBreaks && tag === 'a') return null;
            if (!wholeBlockInlineTags.has(tag) || isSourceFormulaElement(element)) return null;
            if ((tag === 'sup' || tag === 'sub') &&
                !wholeBlockFootnoteMarker.test(normalizeTranslationText(element.textContent ?? ''))) return null;
            continue;
        }
        const slot = slots.get(current as Text);
        if (!slot) {
            // 非槽位文本只能是排版空白；受保护但仍显示的文字无法写进纯文本译文。
            if (normalizeTranslationText(current.nodeValue ?? '')) return null;
            addGap(current.nodeValue ?? '');
            continue;
        }
        addGap(slot.prefix);
        if (parts.length > 0 && newlines > 0) parts.push('\n'.repeat(newlines));
        else if (parts.length > 0 && space) parts.push(' ');
        newlines = 0;
        space = false;
        parts.push(slot.source.replace(/\s+/gu, (whitespace) =>
            options.preserveNewlines && whitespace.includes('\n') ? '\n' : ' '));
        addGap(slot.suffix);
    }
    const joined = parts.join('');
    return joined.includes('\n') ? unwrapWrappedParagraphs(joined) : joined;
}

/**
 * 整块译文：整段译文落在首个槽位、其余槽位为空。此时逐槽骨架已不对应任何译文，
 * 直接输出纯译文：否则整段译文会被塞进首个内联元素（链接、加粗）的样式里，并留下
 * 一串空的内联骨架。只有骨架可无损拍平时才降级，含代码、公式等内容的段落即使
 * 其余槽位恰好为空也保留原骨架。空槽判定按“规范化后为空”，以覆盖空格、换行与 &nbsp;。
 */
function hasWholeBlockSlotShape(slotCount: number, translations: readonly string[]): boolean {
    return slotCount > 1
        && translations.length === slotCount
        && Boolean(normalizeTranslationText(translations[0] ?? ''))
        && translations.slice(1).every((translation) => !normalizeTranslationText(translation ?? ''));
}

function isWholeBlockTranslation(snapshot: TranslationSourceSnapshot, translations: readonly string[]): boolean {
    return hasWholeBlockSlotShape(snapshot.slots.length, translations)
        && buildWholeBlockTranslationSource(snapshot) !== null;
}

const singleModeStyledInlineTags = new Set('a abbr b cite code del dfn em font i ins kbd mark q s samp small strong sub sup u var'.split(' '));

function hasStyledInlineAncestor(node: Text, owner: HTMLElement): boolean {
    let current = node.parentElement;
    while (current && current !== owner) {
        if (singleModeStyledInlineTags.has(current.localName)) return true;
        current = current.parentElement;
    }
    return false;
}

/**
 * 为仅译文闭合 Shadow 槽构造每个文本节点的展示文本。
 * 整块译文（首槽承载整段、余槽为空）时，将译文放到首个非强调/非链接的中性槽中，
 * 避免整段继承首词的斜体、加粗或链接样式，且其余空槽不再输出多余前后空白。
 */
export function buildSingleTranslationSlots(
    owner: HTMLElement,
    parts: readonly TranslationTextSlot[],
    translations: readonly string[],
): Array<{node: Text; text: string}> {
    if (hasWholeBlockSlotShape(parts.length, translations)) {
        const neutralIndex = parts.findIndex((part) => !hasStyledInlineAncestor(part.node, owner));
        const anchorIndex = neutralIndex >= 0 ? neutralIndex : 0;
        const wholeText = `${parts[0]!.prefix}${translations[0]!}${parts[parts.length - 1]!.suffix}`;
        return parts.map((part, index) => ({
            node: part.node,
            text: index === anchorIndex ? wholeText : '',
        }));
    }
    return parts.map((part, index) => ({
        node: part.node,
        text: `${part.prefix}${translations[index] ?? part.source}${part.suffix}`,
    }));
}

/**
 * 按纯文本写入整块译文，译文中的换行还原为 <br>，其余内联骨架全部移除。
 * 服务返回的首尾换行不对应任何原文断行，先去掉，避免译文前后多出空行。
 */
function renderWholeBlockTranslation(clone: HTMLElement, translation: string): void {
    const document = clone.ownerDocument;
    const nodes: Node[] = [];
    translation.trim().split(/\r?\n/u).forEach((line, index) => {
        if (index > 0) nodes.push(document.createElement('br'));
        if (line) nodes.push(document.createTextNode(line));
    });
    clone.replaceChildren(...nodes);
}

/** 只修改脱离文档的快照文本节点；没有对应译文的槽位保持原文。 */
export function applyTranslationsToSnapshot(
    snapshot: TranslationSourceSnapshot,
    translations: readonly string[],
): string {
    if (isWholeBlockTranslation(snapshot, translations)) {
        renderWholeBlockTranslation(snapshot.clone, translations[0]!);
        return snapshot.clone.innerHTML;
    }
    snapshot.slots.forEach((slot, index) => {
        const translation = translations[index];
        if (translation !== undefined) slot.node.nodeValue = `${slot.prefix}${translation}${slot.suffix}`;
    });
    return snapshot.clone.innerHTML;
}

function isActiveLineClampValue(value: string): boolean {
    const normalized = value.trim().toLowerCase();
    if (!normalized || ['none', 'normal', 'auto', 'unset', 'initial'].includes(normalized)) return false;
    const lineCount = Number.parseFloat(normalized);
    return Number.isFinite(lineCount) && lineCount > 0;
}

export function hasActiveTranslationLineClamp(element: HTMLElement, measurements?: TranslationLayoutMeasurements): boolean {
    try {
        const style = getLayoutStyle(element, measurements);
        if (!style) return false;
        return [
            style.webkitLineClamp,
            style.getPropertyValue('-webkit-line-clamp'),
            style.getPropertyValue('line-clamp'),
        ].some(isActiveLineClampValue);
    } catch {
        return false;
    }
}

export function hasActiveTranslationTruncation(element: HTMLElement, measurements?: TranslationLayoutMeasurements): boolean {
    if (hasActiveTranslationLineClamp(element, measurements)) return true;
    try {
        const style = getLayoutStyle(element, measurements);
        if (!style) return false;
        const maxHeight = style.maxHeight.trim().toLowerCase();
        if (!maxHeight || ['none', 'auto', 'unset', 'initial', 'max-content'].includes(maxHeight)) return false;
        const overflow = (style.overflowY || style.overflow).trim().toLowerCase();
        if (!['hidden', 'clip'].includes(overflow)) return false;
        const box = readBoxMetrics(element, measurements);
        return Boolean(box && box.scrollHeight > box.clientHeight + 1);
    } catch {
        return false;
    }
}
