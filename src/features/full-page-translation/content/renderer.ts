/**
 * @file src/features/full-page-translation/content/renderer.ts
 * 文件职责：把翻译返回的受限 HTML 或纯文本安全插入原页面，构造 FluentRead 双语与仅译文节点，为学习标记保留逐行文字片段，同时保护链接属性并触发布局截断修复。
 * 主要内容：渲染前通知组合根为开放 ShadowRoot 安装公共翻译样式，并登记文档、开放根与自有闭合仅译文根供当前页字体覆盖；包含复验来源连续顺序的安全候选物化、纯文本 flex/grid 的共同原译文行容器与显式原文行容器、URL 协议白名单、仅从本地骨架保留的链接颜色、保留强调与删除线语义的内联标签和可复制属性集合、显式迭代节点净化、本地公式可视骨架的无递归受限克隆与辅助副本排除、纯文本快速路径 DocumentFragment 创建、不改写宿主 class 的双语 wrapper 与批量读写分离提交、跨 CJK 书写体系时前置目标字体族、man7 译文的原文缩进对齐与自然换行、inside 列表前置译文与原生标记同排、可选的译文前置与长段落按句换行、长页新译文的保守屏外渲染隔离、批次截断复核与隔离完成后的同步后置回调，以及通过 Shadow DOM 保留宿主原文的仅译文文本槽。
 * 模块边界：本文件只负责安全渲染，不发起翻译或管理请求状态；服务调用归 runtime，节点所有权归 state，配置仅用于展示选项，任意脚本、事件属性和危险链接都不得穿过净化边界。
 */
import type {TranslationCandidate} from "@/src/core/translation/types";
import {
    buildWholeBlockTranslationSource,
    normalizeTranslationText,
    type TranslationSourceSnapshot,
} from "@/src/core/translation/public";
import {
    createSynchronousDomReadCache,
    getActiveDomReadCache,
    getCachedComputedStyle,
    withSynchronousDomReadCache,
} from "@/src/core/translation/dom";
import {getElementDisplay} from "@/src/core/translation/layout";
import { options } from "@/src/core/config/catalog";
import { normalizeUiLanguage, translateLegacyText } from "@/src/core/i18n";
import { config } from "@/src/services/config/store";
import {
    ensureTranslationTruncationLayout,
    ensureTranslationTruncationLayoutsBatch,
    markListViewHeadingBilingual,
    refreshBilingualContainmentSnapshot,
} from "@/src/features/full-page-translation/content/layout";
import {applyLongParagraphLineBreaks} from "@/src/core/translation/lineBreak";
import {resolveTranslationFontFamily} from "@/src/core/translation/font";
import {prepareTranslationStyleRoot} from './styleRoots';
import {prepareTranslationFontStyleRoot} from './fontStyleRoots';
import {registerVisibleTranslationRoot} from './visibleTranslation';
import {registerSingleSlotCopyRoot} from './singleSlotCopy';
import {
    enableBilingualRenderingContainment,
    enableBilingualRenderingContainmentBatch,
} from './renderingContainment';
import {prepareManpageTranslation, alignManpageTranslation, withManpageLayoutBatch} from './manpageLayout';
import {prepareBilingualFlowLayout} from './bilingualFlowLayout';
import {prepareInsideListTranslation} from './insideListLayout';

type TranslationStyleEntry = (typeof options.styles)[number];
let cachedStylesRef: typeof options.styles | null = null;
let cachedStylesLength = -1;
let cachedStylesLast: TranslationStyleEntry | undefined;
let cachedStylesMap = new Map<TranslationStyleEntry['value'], TranslationStyleEntry>();

function getStyleByValue(value: TranslationStyleEntry['value']): TranslationStyleEntry | undefined {
    const styles = options.styles;
    const last = styles.at(-1);
    if (styles !== cachedStylesRef || styles.length !== cachedStylesLength || last !== cachedStylesLast) {
        cachedStylesRef = styles;
        cachedStylesLength = styles.length;
        cachedStylesLast = last;
        cachedStylesMap = new Map();
        for (const item of styles) {
            if (!item.disabled && !cachedStylesMap.has(item.value)) cachedStylesMap.set(item.value, item);
        }
    }
    return cachedStylesMap.get(value);
}

/**
 * 译文允许保留的内联元素。
 * 翻译服务返回的结构不是可信 HTML，因此不直接把响应写入 innerHTML。
 */
const allowedTags = new Set([
    "a", "abbr", "b", "bdi", "bdo", "br", "cite", "em", "font",
    "code", "del", "i", "kbd", "mark", "q", "ruby", "s", "samp", "small", "span",
    "strong", "sub", "sup", "time", "u", "var", "wbr",
]);

const blockedTags = new Set([
    "iframe", "object", "script", "style", "template", "xmp",
]);

function isSafeHref(value: string, sourceSkeleton: boolean): boolean {
    try {
        const url = new URL(value, document.baseURI);
        if (["http:", "https:", "mailto:"].includes(url.protocol)) return true;
        // 仅在宿主页本身为 file:// 且链接来自本地原文骨架时保留相对/同协议文件链接（如离线 cargo doc 交叉引用），
        // 严禁远端译文输出在 http/https 页面注入 file:// 链接。
        return sourceSkeleton && url.protocol === "file:" && document.location?.protocol === "file:";
    } catch {
        return false;
    }
}

function copySafeAttributes(source: Element, target: HTMLElement, sourceSkeleton: boolean): void {
    if (source.tagName.toLowerCase() === "a") {
        const href = source.getAttribute("href");
        if (href && isSafeHref(href, sourceSkeleton)) target.setAttribute("href", href);

        const title = source.getAttribute("title");
        if (title) target.setAttribute("title", title);

        // 来源快照已读取原链接的实际颜色；服务 HTML 不能自行提供样式或 class。
        if (sourceSkeleton) {
            const color = (source as HTMLElement).style.color;
            if (color) target.style.color = color;
        }
    }
}

// 公式只能来自本地快照，不能根据 provider 返回的 HTML 升级信任。
const formulaSelector = 'math, mjx-container, .MathJax, .MathJax_Display, .MathJax_SVG, .MathJax_CHTML, .katex, .mwe-math-element, .ltx_Math';
const formulaTags = new Set((
    'span div nobr img math semantics annotation mi mn mo mrow mfrac msqrt mroot mstyle merror ' +
    'mpadded mphantom mfenced menclose msub msup msubsup munder mover munderover mmultiscripts ' +
    'mprescripts none mtable mtr mtd mlabeledtr mtext mspace svg g defs path use rect line polyline ' +
    'polygon circle ellipse'
).split(' '));
const formulaAttributes = new Set((
    'class title role aria-hidden alt width height viewbox preserveaspectratio jax size s texclass d transform x y x1 y1 ' +
    'x2 y2 cx cy r rx ry points fill stroke stroke-width opacity focusable display mathvariant ' +
    'mathsize mathcolor mathbackground displaystyle scriptlevel stretchy symmetric largeop movablelimits ' +
    'accent accentunder fence separator form lspace rspace minsize maxsize linethickness bevelled ' +
    'rowalign columnalign rowspacing columnspacing columnspan rowspan depth voffset encoding '
).trim().split(' '));
let formulaCloneSequence = 0;

/** 保留公式排版所需的惰性节点，丢弃脚本、外部 SVG 引用、事件和可聚焦控件。 */
function cloneSourceFormula(source: Element): Element | null {
    const ids = new Map<string, string>();
    const prefix = `fr-formula-${++formulaCloneSequence}-`;
    for (const element of [source, ...Array.from(source.querySelectorAll('[id]'))]) {
        const id = element.getAttribute('id');
        if (id) ids.set(id, `${prefix}${ids.size}`);
    }
    const clone = (element: Element): Element | null => {
        // 译文只保留可视排版，避免辅助 MathML/TeX 副本重复显示或再次排版。
        if (element.matches('.MJX_Assistive_MathML, mjx-assistive-mml, .katex-mathml, annotation, annotation-xml')) return null;
        const tag = element.localName.toLowerCase();
        // MathJax CHTML 使用无脚本语义的 mjx-* 自定义排版元素。
        if (!formulaTags.has(tag) && !allowedTags.has(tag) && !/^mjx-[a-z0-9-]+$/u.test(tag)) return null;
        const target = document.createElementNS(element.namespaceURI, element.localName);
        for (const {name, value} of Array.from(element.attributes)) {
            const lower = name.toLowerCase();
            if (lower === 'id') {
                target.setAttribute('id', ids.get(value)!);
            } else if (lower === 'href' || lower === 'xlink:href') {
                if (tag === 'use' && /^#[\w.:-]+$/u.test(value)) {
                    target.setAttributeNS(lower === 'xlink:href' ? 'http://www.w3.org/1999/xlink' : null,
                        name, `#${ids.get(value.slice(1)) ?? value.slice(1)}`);
                }
            } else if (lower === 'src' && tag === 'img') {
                try {
                    const url = new URL(value, document.baseURI || undefined);
                    if (['http:', 'https:'].includes(url.protocol)) target.setAttribute('src', url.href);
                } catch { /* 非法图片地址不能进入克隆。 */ }
            } else if (lower === 'style') {
                // 公式布局需要 renderer 的字体、尺寸与相对定位；不接受 URL、转义或执行语法。
                const safe = value.split(';').filter((declaration) => {
                    const [property, ...parts] = declaration.split(':');
                    return /^(?:--[a-z0-9-]+|[a-z-]+)$/iu.test(property.trim()) && parts.length > 0 &&
                        !/(?:url|expression|behavior|binding|import|javascript|[\\<>@])/iu.test(parts.join(':')) &&
                        !/^(?:position)\s*:\s*(?:fixed|sticky)/iu.test(declaration.trim());
                }).join(';');
                if (safe) target.setAttribute('style', safe);
            } else if (formulaAttributes.has(lower) || /^data-(?:mjx|mml|c)(?:-|$)/u.test(lower)) {
                if (!/(?:url\s*\(|javascript:)/iu.test(value)) target.setAttribute(name, value);
            }
        }
        return target;
    };
    const root = clone(source);
    if (!root) return null;
    const stack: Array<{children: Iterator<ChildNode>; target: Element}> = [
        {children: source.childNodes[Symbol.iterator](), target: root},
    ];
    while (stack.length) {
        const frame = stack[stack.length - 1]!;
        const next = frame.children.next();
        if (next.done) { stack.pop(); continue; }
        const child = next.value;
        if (child.nodeType === Node.TEXT_NODE) frame.target.appendChild(document.createTextNode((child as Text).data));
        else if (child.nodeType === Node.ELEMENT_NODE) {
            const safe = clone(child as Element);
            if (!safe) continue;
            frame.target.appendChild(safe);
            stack.push({children: child.childNodes[Symbol.iterator](), target: safe});
        }
    }
    return root;
}

/** 深度优先迁移，每个来源节点只访问一次；未知标签就地展开，避免 flatMap 的深层反复复制。 */
function sanitizeChildren(sourceRoot: Node, targetRoot: Node, sourceSkeleton = false): void {
    const stack: Array<{children: Iterator<ChildNode>; target: Node}> = [
        {children: sourceRoot.childNodes[Symbol.iterator](), target: targetRoot},
    ];
    while (stack.length) {
        const frame = stack[stack.length - 1]!;
        const next = frame.children.next();
        if (next.done) { stack.pop(); continue; }
        const node = next.value;
        if (node.nodeType === Node.TEXT_NODE) {
            frame.target.appendChild(document.createTextNode(node.nodeValue ?? ""));
            continue;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const source = node as Element;
        const tag = source.tagName.toLowerCase();
        if (blockedTags.has(tag)) continue;
        if (sourceSkeleton && source.matches(formulaSelector)) {
            const formula = cloneSourceFormula(source);
            if (formula) frame.target.appendChild(formula);
            continue;
        }
        let target = frame.target;
        if (allowedTags.has(tag)) {
            target = document.createElement(tag);
            copySafeAttributes(source, target as HTMLElement, sourceSkeleton);
            frame.target.appendChild(target);
        }
        stack.push({children: source.childNodes[Symbol.iterator](), target});
    }
}

/**
 * 将服务响应解析为安全的 DocumentFragment。
 * 不含 HTML 标签/实体字符与回车的纯文本直接创建 Text 节点，其余内容由 DOMParser 解析并按白名单迁移。
 */
function createSafeTranslationFragment(text: string): DocumentFragment {
    const fragment = document.createDocumentFragment();
    if (text && !text.includes('<') && !text.includes('&') && !text.includes('\r')) {
        fragment.appendChild(document.createTextNode(text));
        return fragment;
    }
    const parsed = new DOMParser().parseFromString(text || "", "text/html");
    sanitizeChildren(parsed.body, fragment);
    return fragment;
}

/**
 * 双语模式：译文仍放在目标段落内部，以保持现有 DOM 断言和页面布局习惯；
 * 但具体节点由状态机保存，恢复时只移除这一份 wrapper。
 */
export interface BilingualTranslationRenderOptions {
    personalCorrectionId?: string;
    /** 全文会话启动时冻结的目标语言；普通悬浮翻译缺省仍读取当前配置。 */
    targetLanguage?: string;
    /** 全文会话启动时冻结的长段落换行开关；缺省读取当前配置。 */
    longParagraphLineBreak?: boolean;
    /** 全文会话启动时冻结的译文位置；缺省读取当前配置。 */
    translationBeforeOriginal?: boolean;
    /** 仅接受本地 createTranslationSourceSnapshot 的克隆，文本槽已经安全写入。 */
    sourceSkeleton?: HTMLElement;
    /** 全文会话启动时冻结的译文样式。 */
    style?: number;
    /** 本次请求的原文，仅用于判断译文是否需要改用目标书写体系的字体。 */
    sourceText?: string;
    /** 显式指定是否按原文字体风格对齐译文；缺省读取当前全局配置。 */
    matchSourceFont?: boolean;
}

/**
 * 为译文应用目标书写体系及原文字体风格对齐。
 * 关闭对齐或样式自带专属字体时，仅在跨 CJK 书写体系场景下读取宿主计算样式并保护字形一致性（Issue #47）；
 * 开启对齐时读取宿主字体栈，按衬线、无衬线、等宽、手写与圆体风格映射到目标书写体系（Issue #1442）。
 */
function hostFontFamily(host: Element): string {
    // 分离文档、已卸载节点或受限视图都可能拿不到计算样式；拿不到就退回默认字体栈。
    return getCachedComputedStyle(host)?.fontFamily ?? "";
}

function applyTranslationFontFamily(
    translated: HTMLElement,
    host: Element,
    sourceText: string | undefined,
    matchSourceFont: boolean,
    presetUsesFont = false,
): void {
    if (!sourceText || !sourceText.trim()) return;
    const alignSourceFont = matchSourceFont && !presetUsesFont;
    // 关闭对齐且非跨 CJK 书写体系时，常见的拉丁原文不强制计算宿主样式。
    if (!alignSourceFont && !resolveTranslationFontFamily(sourceText, translated.lang, '', {matchSourceFont: false})) return;
    const resolved = resolveTranslationFontFamily(sourceText, translated.lang, hostFontFamily(host), {
        matchSourceFont: alignSourceFont,
    });
    if (resolved) translated.style.fontFamily = resolved;
}

export interface SingleTranslationSlot {
    node: Text;
    text: string;
}

/**
 * 仅译文模式不再改写宿主 Text.nodeValue。React、GitHub relative-time
 * 等动态组件会把被改写的文本立即校正回原文，与 MutationObserver
 * 重译形成无限往返。这里把原 Text 移入轻 DOM，但只渲染闭合
 * ShadowRoot 中的译文：宿主仍能读到原 textContent 和原节点身份，
 * 用户看到的则是可选中、可复制且继承页面样式的译文。
 */
export function appendSingleTranslationSlots(
    owner: HTMLElement,
    slots: readonly SingleTranslationSlot[],
    renderOptions: BilingualTranslationRenderOptions = {},
): HTMLElement[] {
    if (slots.some(({node}) => !node.parentNode || !owner.contains(node))) return [];
    const targetLang = (renderOptions.targetLanguage ?? config.to) || "";
    const matchSourceFont = renderOptions.matchSourceFont ?? (config.matchSourceFont !== false);
    // 阶段 1：纯只读提取各槽原父元素字体并构造离线闭合 Shadow 节点，避免插入与 getComputedStyle 交替重排。
    const prepared = withSynchronousDomReadCache(
        getActiveDomReadCache() ?? createSynchronousDomReadCache(),
        () => slots.map((slot) => {
            const parent = slot.node.parentNode!;
            const host = owner.ownerDocument.createElement("span");
            host.classList.add("fluent-read-single-slot");
            host.setAttribute("data-fr-translation-owned", "true");
            host.setAttribute("translate", "no");
            host.setAttribute("aria-label", slot.text);
            host.lang = targetLang;
            host.dir = "auto";
            const shadow = host.attachShadow({mode: "closed"});
            if (import.meta.env.BROWSER !== 'userscript') registerVisibleTranslationRoot(host, shadow);
            const translated = owner.ownerDocument.createElement("span");
            if (import.meta.env.BROWSER !== 'userscript') translated.classList.add('fluent-read-single-content');
            translated.setAttribute("data-fr-translation-owned", "true");
            translated.setAttribute("translate", "no");
            translated.lang = targetLang;
            translated.dir = "auto";
            translated.textContent = slot.text;
            // 原文文本节点随后被移入 host 的 light DOM，字体判定优先取其原父元素，缺省退回宿主段落。
            applyTranslationFontFamily(
                translated,
                parent.nodeType === 1 ? (parent as Element) : owner,
                slot.node.nodeValue || undefined,
                matchSourceFont,
            );
            shadow.appendChild(translated);
            if (import.meta.env.BROWSER !== 'userscript') prepareTranslationFontStyleRoot(shadow);
            return {slot, parent, host, shadow};
        }),
    );
    // 阶段 2：集中执行 DOM 写入，消除同段内读写交错。
    const hosts: HTMLElement[] = [];
    for (const {slot, parent, host, shadow} of prepared) {
        parent.insertBefore(host, slot.node);
        host.appendChild(slot.node);
        registerSingleSlotCopyRoot(host, shadow);
        hosts.push(host);
    }
    return hosts;
}

function createBilingualTranslationContent(
    node: HTMLElement,
    text: string,
    renderOptions: BilingualTranslationRenderOptions = {},
): HTMLElement {
    prepareTranslationStyleRoot(node);
    const root = node.getRootNode();
    if (import.meta.env.BROWSER !== 'userscript' &&
        (root.nodeType === 9 || (root.nodeType === 11 && 'host' in root && (root as ShadowRoot).host.shadowRoot === root))) {
        prepareTranslationFontStyleRoot(root as Document | ShadowRoot);
    }
    const content = node.ownerDocument.createElement("span");
    content.classList.add("fluent-read-bilingual-content");
    content.setAttribute("data-fr-translation-owned", "true");
    content.setAttribute("translate", "no");
    content.lang = (renderOptions.targetLanguage ?? config.to) || "";
    content.dir = "auto";

    const styleValue = renderOptions.style ?? config.style;
    const style = getStyleByValue(styleValue);
    if (style?.class) content.classList.add(style.class);

    if (import.meta.env.BROWSER !== 'userscript' && renderOptions.personalCorrectionId) {
        content.setAttribute('data-fr-personal-correction', 'true');
        content.setAttribute('data-fr-personal-correction-label', translateLegacyText('个人校订', normalizeUiLanguage(config.uiLanguage)));
    }
    // 纯只读构建阶段共用单次计算样式缓存，避免字体对齐、流动布局与 inside 列表重复触发 getComputedStyle。
    withSynchronousDomReadCache(
        getActiveDomReadCache() ?? createSynchronousDomReadCache(),
        () => {
            applyTranslationFontFamily(
                content,
                node,
                renderOptions.sourceText,
                renderOptions.matchSourceFont ?? (config.matchSourceFont !== false),
                style?.usesFont === true,
            );

            // 本地骨架已把 provider 输出写为文本节点，直接做白名单迁移以保留公式命名空间。
            // 其他调用方传入的 HTML 仍经过 DOMParser，并使用更严格的普通内联白名单。
            const fragment = renderOptions.sourceSkeleton
                ? document.createDocumentFragment()
                : createSafeTranslationFragment(text);
            if (renderOptions.sourceSkeleton) {
                sanitizeChildren(renderOptions.sourceSkeleton, fragment, true);
            }
            content.appendChild(fragment);
            prepareManpageTranslation(node, content);
            // 换行只作用于本次渲染出的译文容器，原文 DOM 不受影响。
            if (renderOptions.longParagraphLineBreak ?? config.longParagraphLineBreakEnabled) {
                applyLongParagraphLineBreaks(content);
            }
            if (style?.inlineText) {
                // 块容器负责换行，行内副本负责逐行标记；避免渐变覆盖整个段落底部和行尾留白。
                const markedText = node.ownerDocument.createElement('span');
                markedText.className = 'fluent-read-translation-text';
                while (content.firstChild) markedText.appendChild(content.firstChild);
                content.appendChild(markedText);
            }
            prepareBilingualFlowLayout(node, content);
            prepareInsideListTranslation(node, content, renderOptions.translationBeforeOriginal ?? config.translationBeforeOriginal ?? false);
        },
    );
    return content;
}

function syncListViewHeadingBilingualMarker(node: HTMLElement): void {
    const heading = node.closest?.('[data-listview-item-title-container="true"] > h3');
    if (heading) {
        heading.setAttribute('data-fr-listview-bilingual', 'true');
        markListViewHeadingBilingual();
    }
}

function insertPreparedBilingualTranslationContent(
    node: HTMLElement,
    content: HTMLElement,
    renderOptions: BilingualTranslationRenderOptions = {},
): void {
    // clone/remount 可能复制轻 DOM wrapper 却丢失 WeakMap；只替换直属工件。
    let child = node.firstElementChild;
    while (child) {
        const next = child.nextElementSibling;
        if (child.classList.contains('fluent-read-bilingual-content') &&
            child.getAttribute('data-fr-translation-owned') === 'true') {
            child.remove();
        }
        child = next;
    }
    // 译文在先只改变插入位置；节点所有权、恢复和重挂载仍按同一个 wrapper 处理。
    if (renderOptions.translationBeforeOriginal ?? config.translationBeforeOriginal) {
        node.insertBefore(content, node.firstChild);
    } else {
        node.appendChild(content);
    }
    syncListViewHeadingBilingualMarker(node);
}

/** 直接把译文写入脱离文档的快照克隆，避免为 sourceSkeleton 路径执行无用的 innerHTML 序列化。 */
export function populateBilingualSnapshotClone(
    snapshot: TranslationSourceSnapshot,
    translations: readonly string[],
): string {
    if (!snapshot.clone) return translations.join('');
    const slotCount = snapshot.slots.length;
    const isWholeBlock = slotCount > 1
        && translations.length === slotCount
        && Boolean(normalizeTranslationText(translations[0]!))
        && translations.slice(1).every((translation) => !normalizeTranslationText(translation))
        && buildWholeBlockTranslationSource(snapshot) !== null;
    if (isWholeBlock) {
        const doc = snapshot.clone.ownerDocument;
        const nodes: Node[] = [];
        translations[0]!.trim().split(/\r?\n/u).forEach((line, index) => {
            if (index > 0) nodes.push(doc.createElement('br'));
            if (line) nodes.push(doc.createTextNode(line));
        });
        snapshot.clone.replaceChildren(...nodes);
        return translations[0]!;
    }
    snapshot.slots.forEach((slot, index) => {
        const translation = translations[index];
        if (translation !== undefined) slot.node.nodeValue = `${slot.prefix}${translation}${slot.suffix}`;
    });
    return translations.join('');
}

const preparedBilingualBySkeleton = new WeakMap<HTMLElement, {readonly node: HTMLElement; readonly content: HTMLElement}>();

/** 阶段 1 纯只读构建双语译文包装器并按 sourceSkeleton 登记，供阶段 2 appendBilingualTranslation 零重排复用。 */
export function prepareBilingualTranslationContent(
    node: HTMLElement,
    text: string,
    renderOptions: BilingualTranslationRenderOptions = {},
): HTMLElement {
    const content = createBilingualTranslationContent(node, text, renderOptions);
    if (renderOptions.sourceSkeleton) {
        preparedBilingualBySkeleton.set(renderOptions.sourceSkeleton, {node, content});
    }
    return content;
}

function insertBilingualTranslationContent(
    node: HTMLElement,
    text: string,
    renderOptions: BilingualTranslationRenderOptions = {},
): HTMLElement {
    const prebuilt = renderOptions.sourceSkeleton ? preparedBilingualBySkeleton.get(renderOptions.sourceSkeleton) : undefined;
    const content = prebuilt && prebuilt.node === node
        ? (preparedBilingualBySkeleton.delete(renderOptions.sourceSkeleton!), prebuilt.content)
        : createBilingualTranslationContent(node, text, renderOptions);
    insertPreparedBilingualTranslationContent(node, content, renderOptions);
    if (!activeBilingualRenderBatch) alignManpageTranslation(node, content);
    return content;
}

export interface BilingualTranslationBatchEntry {
    node: HTMLElement;
    text: string;
    renderOptions?: BilingualTranslationRenderOptions;
}

interface DeferredBilingualPostCommit {
    readonly node: HTMLElement;
    readonly content: HTMLElement;
}

let activeBilingualRenderBatch: DeferredBilingualPostCommit[] | null = null;
let activeBilingualPostCommitCallbacks: Array<() => void> | null = null;

/**
 * 在当前双语渲染批次完成截断复核与屏外渲染隔离之后同步执行回调；无活动批次时立即执行。
 * 用于依赖最终布局的后续判定（如紧裁切回退），避免读到批次中途尚未展开的几何。
 */
export function runAfterBilingualRenderCommit(callback: () => void): void {
    if (activeBilingualPostCommitCallbacks) activeBilingualPostCommitCallbacks.push(callback);
    else callback();
}

/** 合并同帧或整页切换中多段双语译文的截断布局复核与屏外渲染隔离，避免逐段同步重排。 */
export function withBilingualRenderCommitBatch<T>(callback: () => T): T {
    if (activeBilingualRenderBatch) return callback();
    const pending: DeferredBilingualPostCommit[] = [];
    const postCommitCallbacks: Array<() => void> = [];
    activeBilingualRenderBatch = pending;
    activeBilingualPostCommitCallbacks = postCommitCallbacks;
    try {
        return callback();
    } finally {
        activeBilingualRenderBatch = null;
        activeBilingualPostCommitCallbacks = null;
        if (pending.length > 0) {
            const connected = pending.filter((entry) => entry.node.isConnected && entry.content.isConnected);
            if (connected.length > 0) {
                withManpageLayoutBatch(() => {
                    for (const entry of connected) alignManpageTranslation(entry.node, entry.content);
                });
                ensureTranslationTruncationLayoutsBatch(connected.map((entry) => entry.node));
                const contained = enableBilingualRenderingContainmentBatch(connected.map((entry) => entry.content));
                for (let index = 0; index < connected.length; index += 1) {
                    if (contained[index]) refreshBilingualContainmentSnapshot(connected[index]!.node, connected[index]!.content);
                }
            }
        }
        for (const postCommit of postCommitCallbacks) postCommit();
    }
}

/** 批量提交双语译文：先集中只读构建，再集中插入 DOM，最后统一执行截断布局复核与屏外渲染隔离。 */
export function appendBilingualTranslationsBatch(
    entries: readonly BilingualTranslationBatchEntry[],
): HTMLElement[] {
    const prepared = withSynchronousDomReadCache(
        getActiveDomReadCache() ?? createSynchronousDomReadCache(),
        () => entries.map((entry) => createBilingualTranslationContent(entry.node, entry.text, entry.renderOptions)),
    );
    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index]!;
        insertPreparedBilingualTranslationContent(entry.node, prepared[index]!, entry.renderOptions);
    }
    withManpageLayoutBatch(() => {
        for (let index = 0; index < entries.length; index += 1) {
            alignManpageTranslation(entries[index]!.node, prepared[index]!);
        }
    });
    ensureTranslationTruncationLayoutsBatch(entries.map((entry) => entry.node));
    enableBilingualRenderingContainmentBatch(prepared);
    return prepared;
}

const REAL_BILINGUAL_APPENDER = Symbol('fluentread-real-bilingual-appender');

/** 区分真实双语渲染器与单测替身，避免仅替换 appendBilingualTranslation 的测试误触发阶段 1 真实字体渲染。 */
export function isNativeBilingualAppender(fn: unknown): boolean {
    return Boolean(fn && (fn as Record<symbol, boolean>)[REAL_BILINGUAL_APPENDER]);
}

export function appendBilingualTranslation(
    node: HTMLElement,
    text: string,
    renderOptions: BilingualTranslationRenderOptions = {},
): HTMLElement {
    const content = insertBilingualTranslationContent(node, text, renderOptions);
    if (activeBilingualRenderBatch) {
        activeBilingualRenderBatch.push({node, content});
        return content;
    }
    // 先插入再测量：译文与解除 line-clamp 都可能使固定高度祖先发生新的纵向溢出。
    ensureTranslationTruncationLayout(node);
    // 首次普通布局得到准确占位高度后才隔离自有译文；原文、公式和控件不参与。
    // 同步完成属性写入，调用方随后保存的可信工件快照包含这些渲染属性。
    enableBilingualRenderingContainment(content);
    return content;
}
(appendBilingualTranslation as unknown as Record<symbol, boolean>)[REAL_BILINGUAL_APPENDER] = true;

/** 来源骨架变化但 provider 槽未变时，就地更新 wrapper，避免原文帧和重复请求。 */
export function refreshBilingualTranslation(
    node: HTMLElement,
    content: HTMLElement,
    text: string,
    renderOptions: BilingualTranslationRenderOptions = {},
): HTMLElement {
    const replacement = createBilingualTranslationContent(node, text, renderOptions);
    Array.from(content.attributes).forEach(({name}) => content.removeAttribute(name));
    Array.from(replacement.attributes).forEach(({name, value}) => content.setAttribute(name, value));
    content.replaceChildren(...Array.from(replacement.childNodes));
    alignManpageTranslation(node, content);
    ensureTranslationTruncationLayout(node);
    // 原元素可能仍持有浏览器的旧尺寸记忆。刷新后沿用普通布局，避免屏外新内容
    // 被旧占位高度覆盖；下一次完整翻译会创建新元素并重新取得准确尺寸。
    return content;
}


const directTextLayoutDisplays = new Set(['flex', 'inline-flex', 'grid', 'inline-grid']);
const directLayoutIconTags = new Set(['svg', 'img']);

function isDirectLayoutIcon(node: Node): boolean {
    return node.nodeType === 1 &&
        (node as Element).getAttribute('data-fr-translation-owned') !== 'true' &&
        directLayoutIconTags.has((node as Element).localName.toLowerCase());
}

/**
 * 纯文本或图标（svg/img）与连续直属文本混排的 flex/grid 容器：把连续直属文本收拢到
 * fluent-read-source-line 中，让原译文共享同一布局项而不挤压或拉伸相邻图标。
 */
function groupDirectLayoutText(candidate: TranslationCandidate): TranslationCandidate {
    if (candidate.kind !== 'content' || candidate.nodes?.length || candidate.element.childNodes.length > 2048) return candidate;
    const nodes = Array.from(candidate.element.childNodes);
    let firstText = -1;
    let lastText = -1;
    let hasIcon = false;
    for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes[index]!;
        if (node.nodeType === 3) {
            if (node.nodeValue?.trim()) {
                if (firstText === -1) firstText = index;
                lastText = index;
            }
            continue;
        }
        if (node.nodeType === 8) continue;
        if (!isDirectLayoutIcon(node)) return candidate;
        hasIcon = true;
    }
    if (firstText === -1 || !directTextLayoutDisplays.has(getElementDisplay(candidate.element))) return candidate;
    if (!hasIcon) return {...candidate, nodes, sourceLine: true};
    for (let index = firstText + 1; index < lastText; index += 1) {
        const node = nodes[index]!;
        if (node.nodeType !== 3 && node.nodeType !== 8) return candidate;
    }
    return {...candidate, nodes: nodes.slice(firstText, lastText + 1), sourceLine: true};
}

/** 在宿主仍拥有连续有序的原文节点时物化候选；恢复由 state 解包自建容器。 */
export function materializeCandidate(candidate: TranslationCandidate, groupLayoutText = true): {node: HTMLElement; synthetic: boolean} | null {
    if (candidate.manualChunk) return {node: candidate.element, synthetic: true};
    if (groupLayoutText) candidate = groupDirectLayoutText(candidate);
    if (!candidate.nodes?.length) return {node: candidate.element, synthetic: false};
    const first = candidate.nodes[0];
    if (!first) return null;
    let expected: Node | null = first;
    for (const node of candidate.nodes) {
        // 必须先完整复验再写 DOM，避免跨过新宿主节点、逆序或重复物化；
        // for-of 同时拒绝稀疏数组中的空槽，不能让 some/forEach 静默跳过。
        if (!node || node.parentNode !== candidate.element || node !== expected) return null;
        expected = node.nextSibling;
    }
    const wrapper = candidate.element.ownerDocument.createElement('span');
    if (candidate.sourceLine) wrapper.classList.add('fluent-read-source-line');
    candidate.element.insertBefore(wrapper, first);
    candidate.nodes.forEach((node) => wrapper.appendChild(node));
    return {node: wrapper, synthetic: true};
}

/** Materialize a bounded visual hover range without exposing an intermediate source mutation to the provider. */
export function materializeVisualTranslationCandidate(candidate: TranslationCandidate): TranslationCandidate | null {
    const visualRange = candidate.visualRange;
    if (!visualRange) return candidate;
    const owner = candidate.element;
    const document = owner.ownerDocument;
    const {startContainer, startOffset, endContainer, endOffset} = visualRange;
    if (!owner.isConnected || !owner.contains(startContainer) || !owner.contains(endContainer)) return null;
    try {
        const range = document.createRange();
        range.setStart(startContainer, startOffset);
        range.setEnd(endContainer, endOffset);
        const sourceText = range.toString().trim();
        if (!sourceText) return null;
        const fragment = range.extractContents();
        const wrapper = document.createElement('span');
        wrapper.setAttribute('data-fr-translation-manual', 'true');
        wrapper.append(...Array.from(fragment.childNodes));
        range.insertNode(wrapper);
        return {
            ...candidate,
            element: wrapper,
            visualRange: undefined,
            visualSourceText: undefined,
            manualChunk: true,
        };
    } catch {
        return null;
    }
}
