/**
 * @file src/features/document-translation/content/arxivHtmlPaperOverlay.ts
 * 文件职责：为 ArXiv HTML（LaTeXML）论文页面提供零云端学术实体索引、Shadow DOM 隔离的文献/缩写/符号就地悬浮卡与同符号高亮增强。
 * 主要内容：直接从 LaTeXML `<math>`（优先 annotation[encoding="application/x-tex"]，其次标准 alttext 属性，再回退 mathml-to-latex 与纯文本）、`<cite class="ltx_cite">` / `a.ltx_ref`、`abbr` / `span.ltx_acronym` 与 `#bib.bibN` 文献项及正文段落构建 PaperEntityIndex；使用 formatPaperSymbolDisplay 渲染可读数学符号标题，提供线性图钉/关闭/返回箭头 SVG 图标、180ms 防误触悬停与移入保活、视口边缘防遮挡实测精确定位、定位出处与 Alt+← 顶栏居中返回胶囊、支持 MathML 元素的 CSS.highlights 同符号高亮，以及页面卸载/AbortSignal 中止时的彻底清理。
 * 模块边界：仅在 ArXiv HTML 页面按需激活，严格使用 Shadow DOM 隔离浮层样式与 shadow-tokens.css 语义变量，不污染宿主页面样式、不发起网络请求也不直接读写扩展存储。
 */

import {MathMLToLaTeX} from 'mathml-to-latex';
import {translate, type UiLanguage} from '@/src/core/i18n';
import {
    buildPaperEntityIndex,
    createReadingPositionStack,
    formatEntityCopyText,
    formatPaperSymbolDisplay,
    getPaperEntity,
    normalizeSymbolKey,
    parseBibliographyBlock,
    resolveNearestDefinition,
    type PaperBlockInput,
    type PaperCitationEntry,
    type PaperEntityEntry,
    type PaperEntityIndex,
} from '@/src/core/paper-index/public';
import shadowTokensCss from '@/src/ui/styles/shadow-tokens.css?inline';
import {readArxivPaperUrl} from '../core/arxivPaperUrl';
import paperPopoverCss from '../ui/paper-entity-popover.css?inline';
import {computePaperPopoverPosition} from '../ui/paperPopoverPosition';
import {createPaperSymbolHighlightController} from '../ui/paperSymbolHighlight';

const SVG_NS = 'http://www.w3.org/2000/svg';
const HOST_ATTRIBUTE = 'data-fluentread-arxiv-paper-overlay';
const ENTITY_BIND_ATTRIBUTE = 'data-fr-paper-entity-id';
const ARXIV_HOST_RESET_CSS = ':host{all:initial!important;display:block!important;position:fixed!important;inset:0!important;width:0!important;height:0!important;margin:0!important;padding:0!important;border:0!important;overflow:visible!important;pointer-events:none!important;z-index:2147483646!important;color-scheme:light!important;font-family:var(--fr-font-sans,system-ui,sans-serif)!important}:host([data-theme="dark"]){color-scheme:dark!important}*,*::before,*::after{box-sizing:border-box}.fr-paper-popover,.fr-paper-return-pill{pointer-events:auto}';
const HOVER_OPEN_DELAY_MS = 180;
const HOVER_CLOSE_DELAY_MS = 180;
const MAX_PARAGRAPHS = 400;
const MAX_MATH_NODES = 600;

interface SvgPathSpec {
    readonly d: string;
    readonly fill?: string;
    readonly strokeWidth?: string;
    readonly lineJoin?: string;
}

export interface ArxivHtmlOverlayOptions {
    readonly language?: UiLanguage;
    readonly openDelayMs?: number;
    readonly closeDelayMs?: number;
    readonly maxParagraphs?: number;
    readonly maxMathNodes?: number;
}

export interface ArxivHtmlOverlayHandle {
    readonly index: PaperEntityIndex;
    inspectElement(element: Element, pinned?: boolean): boolean;
    returnBack(): boolean;
    dispose(): void;
}

function createSvgIcon(document: Document, size: number, paths: readonly SvgPathSpec[], className = 'fr-paper-icon-svg'): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    for (const spec of paths) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', spec.d);
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', spec.strokeWidth ?? '1.5');
        path.setAttribute('stroke-linecap', 'round');
        if (spec.lineJoin) path.setAttribute('stroke-linejoin', spec.lineJoin);
        if (spec.fill) path.setAttribute('fill', spec.fill);
        svg.appendChild(path);
    }
    return svg;
}

function createPinIcon(document: Document, pinned: boolean): SVGSVGElement {
    return createSvgIcon(document, 14, [
        {
            d: 'M9.5 2.2L13.8 6.5L12.8 7.5L11.9 7.1L9.4 9.6L9.8 11.6L8.7 12.7L3.3 7.3L4.4 6.2L6.4 6.6L8.9 4.1L8.5 3.2Z',
            fill: pinned ? 'currentColor' : 'none',
            strokeWidth: '1.3',
            lineJoin: 'round',
        },
        {d: 'M6 10L2.5 13.5', strokeWidth: '1.45'},
    ]);
}

function createCloseIcon(document: Document, size = 14): SVGSVGElement {
    return createSvgIcon(document, size, [{d: 'M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75'}]);
}

function createReturnIcon(document: Document): SVGSVGElement {
    return createSvgIcon(document, 14, [
        {d: 'M6.5 4L2.5 8L6.5 12', lineJoin: 'round'},
        {d: 'M3 8H10.5A3 3 0 0 1 13.5 11V12', lineJoin: 'round'},
    ], 'fr-paper-return-icon');
}

/** 从 LaTeXML `<math>` 节点抽取 LaTeX 源码（优先 annotation，其次 alttext，失败回退 mathml-to-latex 与纯文本）。 */
export function extractLatexFromMathElement(node: Element): string | undefined {
    const annotation = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (annotation) return annotation;
    const alttext = node.getAttribute('alttext')?.trim();
    if (alttext) return alttext;
    if (node.children.length) {
        try {
            const converted = MathMLToLaTeX.convert(node.outerHTML.replace(/&nbsp;/gu, '&#xA0;')).trim();
            if (converted) return converted;
        } catch {
            // 复杂 MathML 无法转换时安全回退到可见文本。
        }
    }
    const text = node.textContent?.trim();
    return text || undefined;
}

function serializeParagraphText(node: Node, mathCanonicalByElement: ReadonlyMap<Node, string>): string {
    if (node.nodeType === 3) return node.nodeValue!;
    const canonical = mathCanonicalByElement.get(node);
    if (canonical) return canonical;
    let output = '';
    for (const child of Array.from(node.childNodes)) {
        output += serializeParagraphText(child, mathCanonicalByElement);
    }
    return output;
}

/** 从 ArXiv HTML（LaTeXML）DOM 提取参考文献、正文段落与数学符号，生成纯领域 PaperEntityIndex。 */
export function extractArxivHtmlPaperIndex(
    document: Document,
    documentId: string,
    limits: {readonly maxParagraphs?: number; readonly maxMathNodes?: number} = {},
): {
    readonly index: PaperEntityIndex;
    readonly citationIdByHref: ReadonlyMap<string, string>;
    readonly mathSymbolsByElement: ReadonlyMap<Element, string>;
} {
    const article = document.querySelector('article.ltx_document') ?? document.body;
    const citations: Array<Omit<PaperCitationEntry, 'occurrences'>> = [];
    const citationIdByHref = new Map<string, string>();
    const mathSymbolsByElement = new Map<Element, string>();

    if (!article) {
        return {
            index: buildPaperEntityIndex({documentId, pages: []}),
            citationIdByHref,
            mathSymbolsByElement,
        };
    }

    const bibItems = Array.from(article.querySelectorAll('li.ltx_bibitem, [id^="bib.bib"]'));
    for (let idx = 0; idx < bibItems.length; idx += 1) {
        const item = bibItems[idx]!;
        const domId = item.id.trim();
        const raw = item.textContent!.replace(/\s+/gu, ' ').trim();
        if (raw.length < 8) continue;
        const parsed = parseBibliographyBlock(raw, {surface: 'web-html', pageNumber: 1, domAnchorId: domId || undefined});
        const base = parsed[0];
        const entryId = domId ? `cit:${domId}` : base?.id ?? `cit:bib-${idx + 1}`;
        const citeKey = base?.citeKey ?? item.querySelector('.ltx_tag_bibitem, .ltx_tag')?.textContent?.trim() ?? `[${idx + 1}]`;
        citations.push({
            id: entryId,
            kind: 'citation',
            citeKey,
            numericKeys: base?.numericKeys ?? [],
            authorYearKeys: base?.authorYearKeys ?? [],
            rawReference: base?.rawReference ?? raw.slice(0, 1200),
            title: base?.title,
            authors: base?.authors,
            year: base?.year,
            targetAnchor: {surface: 'web-html', pageNumber: 1, domAnchorId: domId || undefined},
        });
        if (domId) citationIdByHref.set(`#${domId}`, entryId);
    }

    const paragraphCap = limits.maxParagraphs ?? MAX_PARAGRAPHS;
    const mathCap = limits.maxMathNodes ?? MAX_MATH_NODES;
    const paragraphs = Array.from(article.querySelectorAll('p, blockquote.abstract'))
        .filter(el => !el.closest('.ltx_bibliography, nav') && (el.tagName.toUpperCase() === 'P' || !el.querySelector('p')))
        .slice(0, paragraphCap);
    const blocks: PaperBlockInput[] = [];
    let mathCount = 0;

    for (let idx = 0; idx < paragraphs.length; idx += 1) {
        const paragraph = paragraphs[idx]!;
        const latexTokens: string[] = [];
        const mathCanonicalByElement = new Map<Element, string>();
        for (const mathNode of Array.from(paragraph.querySelectorAll('math'))) {
            if (mathCount >= mathCap) break;
            mathCount += 1;
            const latex = extractLatexFromMathElement(mathNode);
            if (!latex) continue;
            const normalized = normalizeSymbolKey(latex);
            if (!normalized) continue;
            latexTokens.push(latex);
            mathCanonicalByElement.set(mathNode, normalized.canonicalKey);
            mathSymbolsByElement.set(mathNode, `sym:${normalized.canonicalKey}`);
        }
        const text = serializeParagraphText(paragraph, mathCanonicalByElement).replace(/\s+/gu, ' ').trim();
        if (!text) continue;
        blocks.push({
            text,
            kind: 'text',
            domAnchorId: paragraph.id || undefined,
            latexTokens,
        });
    }

    const index = buildPaperEntityIndex({
        documentId,
        pages: [{pageNumber: 1, surface: 'web-html', blocks}],
        citations,
    });

    return {index, citationIdByHref, mathSymbolsByElement};
}

function isDarkHostPage(document: Document): boolean {
    const view = document.defaultView;
    if (typeof view?.getComputedStyle !== 'function') return false;
    const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/u.exec(String(view.getComputedStyle(document.body).color));
    if (!match) return false;
    return (0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3])) / 255 > 0.6;
}

/**
 * 在 ArXiv HTML 论文页面挂载轻量学术实体悬浮卡与同符号高亮层。
 * 非 ArXiv HTML 页面或缺少 `article.ltx_document` 时安全返回 undefined，零 DOM 改动。
 */
export function mountArxivHtmlPaperOverlay(
    document: Document,
    href: string,
    signal: AbortSignal,
    options: ArxivHtmlOverlayOptions = {},
): ArxivHtmlOverlayHandle | undefined {
    if (signal.aborted) return undefined;
    const paper = readArxivPaperUrl(href);
    const article = document.querySelector('article.ltx_document');
    if (paper?.kind !== 'html' || !article) return undefined;

    const language: UiLanguage = options.language ?? 'zh-CN';
    const openDelay = options.openDelayMs ?? HOVER_OPEN_DELAY_MS;
    const closeDelay = options.closeDelayMs ?? HOVER_CLOSE_DELAY_MS;
    const t = (key: string, params?: Record<string, string | number>) => translate(key, language, params);

    const {index, citationIdByHref, mathSymbolsByElement} = extractArxivHtmlPaperIndex(document, paper.id, {
        maxParagraphs: options.maxParagraphs,
        maxMathNodes: options.maxMathNodes,
    });
    const stack = createReadingPositionStack(20);
    const highlighter = createPaperSymbolHighlightController(document, () => article);
    const interactiveElements: Element[] = [];
    const elementToEntityId = new WeakMap<Element, string>();
    const elementsByEntityId = new Map<string, Element[]>();

    const bindEntityElement = (element: Element, entityId: string): void => {
        elementToEntityId.set(element, entityId);
        element.setAttribute(ENTITY_BIND_ATTRIBUTE, entityId);
        interactiveElements.push(element);
        let group = elementsByEntityId.get(entityId);
        if (!group) {
            group = [];
            elementsByEntityId.set(entityId, group);
        }
        group.push(element);
    };

    for (const anchor of Array.from(article.querySelectorAll('cite.ltx_cite a[href^="#"], a.ltx_ref[href^="#bib."]'))) {
        const targetHref = anchor.getAttribute('href')!;
        const entityId = citationIdByHref.get(targetHref);
        if (!entityId) continue;
        bindEntityElement(anchor, entityId);
    }

    for (const [mathNode, entityId] of mathSymbolsByElement) {
        bindEntityElement(mathNode, entityId);
    }

    for (const abbr of Array.from(article.querySelectorAll('abbr, span.ltx_acronym'))) {
        const code = abbr.textContent!.trim();
        const directId = `acr:${code}`;
        const singularId = code.endsWith('s') ? `acr:${code.slice(0, -1)}` : '';
        const entity = getPaperEntity(index, directId) ?? (singularId ? getPaperEntity(index, singularId) : undefined);
        if (!entity) continue;
        bindEntityElement(abbr, entity.id);
    }

    const host = document.createElement('div');
    host.setAttribute(HOST_ATTRIBUTE, 'true');
    host.setAttribute('data-fluent-read-ui', 'true');
    host.setAttribute('translate', 'no');
    if (isDarkHostPage(document)) host.setAttribute('data-theme', 'dark');
    const shadow = host.attachShadow({mode: 'open'});
    const styleEl = document.createElement('style');
    styleEl.textContent = `${ARXIV_HOST_RESET_CSS}\n${shadowTokensCss}\n${paperPopoverCss}`;
    shadow.appendChild(styleEl);

    const container = document.createElement('div');
    shadow.appendChild(container);
    document.documentElement.appendChild(host);

    let activeEntity: PaperEntityEntry | undefined;
    let activeAnchorRect: {left: number; top: number; width: number; height: number} | undefined;
    let pinned = false;
    let highlightedTerm: string | undefined;
    let highlightCount = 0;
    let copied = false;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let copyTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const clearTimers = (): void => {
        clearTimeout(openTimer); openTimer = undefined;
        clearTimeout(closeTimer); closeTimer = undefined;
        clearTimeout(copyTimer); copyTimer = undefined;
    };

    const render = (): void => {
        container.textContent = '';
        const returnTop = stack.peek();
        if (returnTop) {
            const pill = document.createElement('div');
            pill.className = 'fr-paper-return-pill';
            pill.setAttribute('role', 'status');
            pill.setAttribute('data-fr-paper-return-pill', 'true');
            const backBtn = document.createElement('button');
            backBtn.type = 'button';
            backBtn.className = 'fr-paper-return-trigger';
            backBtn.setAttribute('data-testid', 'arxiv-return-jump');
            const labelSpan = document.createElement('span');
            labelSpan.textContent = t('paperIndex.returnPill.section');
            const kbd = document.createElement('kbd');
            kbd.textContent = t('paperIndex.returnPill.shortcut');
            backBtn.append(createReturnIcon(document), labelSpan, kbd);
            backBtn.addEventListener('click', () => {returnBack();});
            const divider = document.createElement('span');
            divider.className = 'fr-paper-return-divider';
            divider.setAttribute('aria-hidden', 'true');
            const dismissBtn = document.createElement('button');
            dismissBtn.type = 'button';
            dismissBtn.className = 'fr-paper-return-dismiss';
            dismissBtn.setAttribute('aria-label', t('paperIndex.returnPill.dismiss'));
            dismissBtn.setAttribute('title', t('paperIndex.returnPill.dismiss'));
            dismissBtn.appendChild(createCloseIcon(document, 12));
            dismissBtn.addEventListener('click', () => {stack.clear(); render();});
            pill.append(backBtn, divider, dismissBtn);
            container.appendChild(pill);
        }

        if (!activeEntity || !activeAnchorRect) return;
        const viewport = {
            width: document.defaultView!.innerWidth || 1280,
            height: document.defaultView!.innerHeight || 720,
        };
        const posOptions = returnTop ? {topMargin: 58} : undefined;
        const pos = computePaperPopoverPosition(activeAnchorRect, {width: 400, height: 240}, viewport, posOptions);

        const card = document.createElement('section');
        card.className = 'fr-paper-popover';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-label', t('paperIndex.popover.dialogLabel'));
        card.setAttribute('data-fr-paper-popover', 'true');
        card.setAttribute('data-entity-kind', activeEntity.kind);
        card.setAttribute('data-placement', pos.placement);
        card.tabIndex = -1;
        card.style.left = `${pos.left}px`;
        card.style.top = `${pos.top}px`;
        card.addEventListener('pointerenter', () => {
            clearTimeout(closeTimer); closeTimer = undefined;
        });
        card.addEventListener('pointerleave', () => {
            if (pinned) return;
            clearTimeout(closeTimer);
            closeTimer = setTimeout(() => {closeTimer = undefined; closePopover();}, closeDelay);
        });

        const header = document.createElement('header');
        header.className = 'fr-paper-popover-header';
        const titleGroup = document.createElement('div');
        titleGroup.className = 'fr-paper-popover-title-group';
        const badge = document.createElement('span');
        badge.className = `fr-paper-kind-badge is-${activeEntity.kind}`;
        badge.textContent = activeEntity.kind === 'citation'
            ? t('paperIndex.kind.citation')
            : activeEntity.kind === 'acronym'
                ? t('paperIndex.kind.acronym')
                : t('paperIndex.kind.symbol');
        const label = document.createElement('span');
        label.className = `fr-paper-entity-label${activeEntity.kind === 'symbol' ? ' is-math' : ''}`;
        if (activeEntity.kind === 'citation') {
            label.textContent = activeEntity.citeKey;
        } else if (activeEntity.kind === 'acronym') {
            label.textContent = activeEntity.acronym;
        } else {
            label.textContent = formatPaperSymbolDisplay(activeEntity.displayText, activeEntity.displayLatex);
            if (activeEntity.displayLatex) label.setAttribute('title', activeEntity.displayLatex);
        }
        titleGroup.append(badge, label);

        const controls = document.createElement('div');
        controls.className = 'fr-paper-header-controls';
        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = 'fr-paper-icon-btn';
        pinBtn.setAttribute('data-testid', 'arxiv-popover-pin');
        pinBtn.setAttribute('data-action', 'pin');
        pinBtn.setAttribute('aria-pressed', String(pinned));
        const pinLabel = pinned ? t('paperIndex.action.unpin') : t('paperIndex.action.pin');
        pinBtn.setAttribute('aria-label', pinLabel);
        pinBtn.setAttribute('title', pinLabel);
        pinBtn.appendChild(createPinIcon(document, pinned));
        pinBtn.addEventListener('click', () => {
            clearTimeout(closeTimer); closeTimer = undefined;
            pinned = !pinned;
            render();
        });

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'fr-paper-icon-btn';
        closeBtn.setAttribute('data-testid', 'arxiv-popover-close');
        closeBtn.setAttribute('data-action', 'close');
        closeBtn.setAttribute('aria-label', t('paperIndex.action.close'));
        closeBtn.setAttribute('title', t('paperIndex.action.close'));
        closeBtn.appendChild(createCloseIcon(document));
        closeBtn.addEventListener('click', () => closePopover());
        controls.append(pinBtn, closeBtn);
        header.append(titleGroup, controls);

        const body = document.createElement('div');
        body.className = 'fr-paper-popover-body';
        const resolved = activeEntity.kind === 'citation' ? undefined : resolveNearestDefinition(activeEntity.definitions, Number.MAX_SAFE_INTEGER);
        if (activeEntity.kind === 'citation') {
            if (activeEntity.title) {
                const titleEl = document.createElement('p');
                titleEl.className = 'fr-paper-citation-title';
                titleEl.textContent = activeEntity.title;
                body.appendChild(titleEl);
            }
            const quote = document.createElement('p');
            quote.className = 'fr-paper-definition-quote';
            quote.textContent = activeEntity.rawReference;
            body.appendChild(quote);
        } else {
            const expansionText = activeEntity.kind === 'acronym' ? activeEntity.expansion : resolved!.primary.expansion;
            if (expansionText) {
                const expEl = document.createElement('p');
                expEl.className = 'fr-paper-expansion';
                expEl.textContent = expansionText;
                body.appendChild(expEl);
            }
            const quote = document.createElement('p');
            quote.className = 'fr-paper-definition-quote';
            quote.textContent = resolved!.primary.sentence;
            body.appendChild(quote);

            if (activeEntity.kind === 'symbol' && activeEntity.parts.length > 1) {
                const partsRow = document.createElement('div');
                partsRow.className = 'fr-paper-sub-row';
                const partsLabel = document.createElement('span');
                partsLabel.textContent = t('paperIndex.section.subSymbols');
                partsRow.appendChild(partsLabel);
                for (const part of activeEntity.parts) {
                    const chip = document.createElement('span');
                    chip.className = 'fr-paper-chip';
                    chip.textContent = part;
                    partsRow.appendChild(chip);
                }
                body.appendChild(partsRow);
            }

            const metaRow = document.createElement('div');
            metaRow.className = 'fr-paper-sub-row';
            const confSpan = document.createElement('span');
            confSpan.textContent = resolved!.primary.confidence === 'explicit'
                ? t('paperIndex.meta.explicit')
                : t('paperIndex.meta.heuristic');
            metaRow.appendChild(confSpan);
            const occCount = Math.max(activeEntity.occurrences.length, elementsByEntityId.get(activeEntity.id)!.length);
            const occSpan = document.createElement('span');
            occSpan.textContent = `· ${t('paperIndex.meta.occurrences', {count: occCount})}`;
            metaRow.appendChild(occSpan);
            body.appendChild(metaRow);
        }

        const footer = document.createElement('footer');
        footer.className = 'fr-paper-popover-footer';
        const targetDomId = activeEntity.kind === 'citation'
            ? activeEntity.targetAnchor?.domAnchorId
            : resolved?.primary.anchor.domAnchorId;
        if (targetDomId) {
            const jumpBtn = document.createElement('button');
            jumpBtn.type = 'button';
            jumpBtn.className = 'fr-paper-action-btn is-primary';
            jumpBtn.setAttribute('data-testid', 'arxiv-popover-jump');
            jumpBtn.setAttribute('data-action', 'jump');
            jumpBtn.textContent = t('paperIndex.action.jumpSource');
            jumpBtn.addEventListener('click', () => {
                const target = document.getElementById(targetDomId);
                if (target) {
                    stack.push({pageNumber: 0, scrollTop: document.defaultView!.scrollY || 0});
                    closePopover();
                    target.scrollIntoView({block: 'center'});
                    render();
                }
            });
            footer.appendChild(jumpBtn);
        }

        if (activeEntity.kind !== 'citation') {
            const term = activeEntity.kind === 'acronym' ? activeEntity.acronym : activeEntity.canonicalKey;
            const variants: string[] = [];
            if (activeEntity.kind === 'symbol') {
                variants.push(formatPaperSymbolDisplay(activeEntity.displayText, activeEntity.displayLatex));
                if (activeEntity.displayLatex) variants.push(activeEntity.displayLatex);
            }
            const boundNodes = elementsByEntityId.get(activeEntity.id)!;
            const active = highlightedTerm === term;
            const hlBtn = document.createElement('button');
            hlBtn.type = 'button';
            hlBtn.className = 'fr-paper-action-btn';
            hlBtn.setAttribute('data-testid', 'arxiv-popover-highlight');
            hlBtn.setAttribute('data-action', 'highlight');
            hlBtn.setAttribute('aria-pressed', String(active));
            hlBtn.disabled = !highlighter.isSupported();
            const hlText = document.createElement('span');
            hlText.textContent = active ? t('paperIndex.action.clearHighlight') : t('paperIndex.action.highlightAll');
            hlBtn.appendChild(hlText);
            if (active) {
                const countPill = document.createElement('span');
                countPill.className = 'fr-paper-count-pill';
                countPill.textContent = `(${highlightCount})`;
                hlBtn.appendChild(countPill);
            }
            hlBtn.addEventListener('click', () => {
                if (highlightedTerm === term) {
                    highlighter.clear();
                    highlightedTerm = undefined;
                    highlightCount = 0;
                } else {
                    const result = highlighter.highlight(term, variants, boundNodes);
                    highlightedTerm = result.supported && result.count > 0 ? term : undefined;
                    highlightCount = result.count;
                }
                render();
            });
            footer.appendChild(hlBtn);
        }

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'fr-paper-action-btn';
        copyBtn.setAttribute('data-testid', 'arxiv-popover-copy');
        copyBtn.setAttribute('data-action', 'copy');
        copyBtn.textContent = copied ? t('paperIndex.action.copied') : t('paperIndex.action.copyCitation');
        copyBtn.addEventListener('click', () => {
            const text = formatEntityCopyText(activeEntity!, resolved?.primary);
            void globalThis.navigator.clipboard?.writeText(text).catch(() => undefined);
            copied = true;
            render();
            clearTimeout(copyTimer);
            copyTimer = setTimeout(() => {copied = false; copyTimer = undefined; render();}, 1600);
        });
        footer.appendChild(copyBtn);

        card.append(header, body, footer);
        container.appendChild(card);

        const measured = card.getBoundingClientRect();
        if (measured.width > 0 && measured.height > 0) {
            const refined = computePaperPopoverPosition(
                activeAnchorRect,
                {width: measured.width, height: measured.height},
                viewport,
                posOptions,
            );
            card.style.left = `${refined.left}px`;
            card.style.top = `${refined.top}px`;
            card.setAttribute('data-placement', refined.placement);
        }
    };

    const closePopover = (): void => {
        clearTimeout(openTimer); openTimer = undefined;
        clearTimeout(closeTimer); closeTimer = undefined;
        activeEntity = undefined;
        activeAnchorRect = undefined;
        pinned = false;
        copied = false;
        render();
    };

    const inspectElement = (element: Element, shouldPin = false): boolean => {
        if (disposed) return false;
        const entityId = elementToEntityId.get(element);
        const entity = entityId ? getPaperEntity(index, entityId) : undefined;
        if (!entity) return false;
        clearTimeout(openTimer); openTimer = undefined;
        clearTimeout(closeTimer); closeTimer = undefined;
        const rect = element.getBoundingClientRect();
        activeEntity = entity;
        activeAnchorRect = {left: rect.left, top: rect.top, width: Math.max(12, rect.width), height: Math.max(14, rect.height)};
        pinned = shouldPin;
        copied = false;
        render();
        return true;
    };

    const returnBack = (): boolean => {
        const previous = stack.pop();
        if (!previous) return false;
        document.defaultView!.scrollTo({top: previous.scrollTop});
        render();
        return true;
    };

    const findBoundTarget = (target: EventTarget | null): Element | undefined => {
        const node = target as Node | null;
        const el = node && node.nodeType === 1 ? (node as Element) : node?.parentElement;
        return el?.closest(`[${ENTITY_BIND_ATTRIBUTE}]`) ?? undefined;
    };

    const onPointerOver = (event: Event): void => {
        if (pinned) return;
        const target = findBoundTarget(event.target);
        if (!target) return;
        clearTimeout(closeTimer); closeTimer = undefined;
        clearTimeout(openTimer);
        openTimer = setTimeout(() => {openTimer = undefined; inspectElement(target, false);}, openDelay);
    };

    const onPointerOut = (event: Event): void => {
        clearTimeout(openTimer); openTimer = undefined;
        if (pinned || !activeEntity) return;
        if (!findBoundTarget(event.target)) return;
        clearTimeout(closeTimer);
        closeTimer = setTimeout(() => {closeTimer = undefined; closePopover();}, closeDelay);
    };

    const onClick = (event: MouseEvent): void => {
        if (event.detail > 1 || document.defaultView!.getSelection?.()?.isCollapsed === false) return;
        const target = findBoundTarget(event.target);
        if (!target) return;
        event.preventDefault();
        inspectElement(target, true);
    };

    const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape' && activeEntity) {
            event.preventDefault();
            closePopover();
            return;
        }
        if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowLeft' && stack.canGoBack()) {
            event.preventDefault();
            returnBack();
        }
    };

    article.addEventListener('pointerover', onPointerOver);
    article.addEventListener('pointerout', onPointerOut);
    article.addEventListener('click', onClick as EventListener);
    document.addEventListener('keydown', onKeyDown, true);

    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        clearTimers();
        highlighter.dispose();
        stack.clear();
        article.removeEventListener('pointerover', onPointerOver);
        article.removeEventListener('pointerout', onPointerOut);
        article.removeEventListener('click', onClick as EventListener);
        document.removeEventListener('keydown', onKeyDown, true);
        for (const el of interactiveElements) el.removeAttribute(ENTITY_BIND_ATTRIBUTE);
        host.remove();
    };

    signal.addEventListener('abort', dispose, {once: true});

    return {index, inspectElement, returnBack, dispose};
}
