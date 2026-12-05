/**
 * @file src/features/document-translation/content/arxivHtmlPaperOverlay.ts
 * 文件职责：为 ArXiv HTML（LaTeXML）论文页面提供零云端学术实体索引、Shadow DOM 隔离的文献/缩写/符号就地悬浮卡与同符号高亮增强。
 * 主要内容：直接从 LaTeXML `<math>`（优先 annotation[encoding="application/x-tex"]，回退 mathml-to-latex）、`<cite class="ltx_cite">` 与 `#bib.bibN` 文献项及正文段落构建 PaperEntityIndex；提供 180ms 防误触悬停与移入保活、视口边缘防遮挡定位、定位出处与 Alt+← 返回原位胶囊、CSS.highlights 同符号高亮，以及页面卸载/AbortSignal 中止时的彻底清理。
 * 模块边界：仅在 ArXiv HTML 页面按需激活，严格使用 Shadow DOM 隔离浮层样式与 shadow-tokens.css 语义变量，不污染宿主页面样式、不发起网络请求也不直接读写扩展存储。
 */

import {MathMLToLaTeX} from 'mathml-to-latex';
import {translate, type UiLanguage} from '@/src/core/i18n';
import {
    buildPaperEntityIndex,
    createReadingPositionStack,
    formatEntityCopyText,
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

const HOST_ATTRIBUTE = 'data-fluentread-arxiv-paper-overlay';
const ENTITY_BIND_ATTRIBUTE = 'data-fr-paper-entity-id';
const HOVER_OPEN_DELAY_MS = 180;
const HOVER_CLOSE_DELAY_MS = 180;
const MAX_PARAGRAPHS = 400;
const MAX_MATH_NODES = 600;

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

/** 从 LaTeXML `<math>` 节点抽取 LaTeX 源码（优先 annotation，失败回退 mathml-to-latex）。 */
export function extractLatexFromMathElement(node: Element): string | undefined {
    const annotation = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (annotation) return annotation;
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
        const citeKey = base?.citeKey ?? item.querySelector('.ltx_tag_bibitem')?.textContent?.trim() ?? `[${idx + 1}]`;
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
    const paragraphs = Array.from(article.querySelectorAll('p.ltx_p, div.ltx_para > p')).slice(0, paragraphCap);
    const blocks: PaperBlockInput[] = [];
    let mathCount = 0;

    for (let idx = 0; idx < paragraphs.length; idx += 1) {
        const paragraph = paragraphs[idx]!;
        const latexTokens: string[] = [];
        for (const mathNode of Array.from(paragraph.querySelectorAll('math'))) {
            if (mathCount >= mathCap) break;
            mathCount += 1;
            const latex = extractLatexFromMathElement(mathNode);
            if (!latex) continue;
            const normalized = normalizeSymbolKey(latex);
            if (!normalized) continue;
            latexTokens.push(latex);
            mathSymbolsByElement.set(mathNode, `sym:${normalized.canonicalKey}`);
        }
        const text = paragraph.textContent!.replace(/\s+/gu, ' ').trim();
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

    for (const anchor of Array.from(article.querySelectorAll('cite.ltx_cite a[href^="#"], a.ltx_ref[href^="#bib."]'))) {
        const targetHref = anchor.getAttribute('href')!;
        const entityId = citationIdByHref.get(targetHref);
        if (!entityId) continue;
        elementToEntityId.set(anchor, entityId);
        anchor.setAttribute(ENTITY_BIND_ATTRIBUTE, entityId);
        interactiveElements.push(anchor);
    }

    for (const [mathNode, entityId] of mathSymbolsByElement) {
        elementToEntityId.set(mathNode, entityId);
        mathNode.setAttribute(ENTITY_BIND_ATTRIBUTE, entityId);
        interactiveElements.push(mathNode);
    }

    for (const abbr of Array.from(article.querySelectorAll('abbr, span.ltx_acronym'))) {
        const code = abbr.textContent!.trim();
        const entityId = `acr:${code}`;
        if (!getPaperEntity(index, entityId)) continue;
        elementToEntityId.set(abbr, entityId);
        abbr.setAttribute(ENTITY_BIND_ATTRIBUTE, entityId);
        interactiveElements.push(abbr);
    }

    const host = document.createElement('div');
    host.setAttribute(HOST_ATTRIBUTE, 'true');
    host.setAttribute('data-fluent-read-ui', 'true');
    if (isDarkHostPage(document)) host.setAttribute('data-theme', 'dark');
    const shadow = host.attachShadow({mode: 'open'});
    const styleEl = document.createElement('style');
    styleEl.textContent = `${shadowTokensCss}\n${paperPopoverCss}\n.fr-paper-return-pill { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); margin: 0; }`;
    shadow.appendChild(styleEl);

    const container = document.createElement('div');
    shadow.appendChild(container);
    document.body.appendChild(host);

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
            const backBtn = document.createElement('button');
            backBtn.type = 'button';
            backBtn.className = 'fr-paper-return-trigger';
            backBtn.setAttribute('data-testid', 'arxiv-return-jump');
            const labelSpan = document.createElement('span');
            labelSpan.textContent = t('paperIndex.returnPill.section');
            const kbd = document.createElement('kbd');
            kbd.textContent = t('paperIndex.returnPill.shortcut');
            backBtn.append(labelSpan, kbd);
            backBtn.addEventListener('click', () => {returnBack();});
            const dismissBtn = document.createElement('button');
            dismissBtn.type = 'button';
            dismissBtn.className = 'fr-paper-return-dismiss';
            dismissBtn.setAttribute('aria-label', t('paperIndex.returnPill.dismiss'));
            dismissBtn.textContent = '×';
            dismissBtn.addEventListener('click', () => {stack.clear(); render();});
            pill.append(backBtn, dismissBtn);
            container.appendChild(pill);
        }

        if (!activeEntity || !activeAnchorRect) return;
        const pos = computePaperPopoverPosition(
            activeAnchorRect,
            {width: 380, height: 230},
            {width: document.defaultView!.innerWidth || 1280, height: document.defaultView!.innerHeight || 720},
        );
        const card = document.createElement('section');
        card.className = 'fr-paper-popover';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-label', t('paperIndex.popover.dialogLabel'));
        card.setAttribute('data-fr-paper-popover', 'true');
        card.setAttribute('data-entity-kind', activeEntity.kind);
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
        label.className = `fr-paper-entity-label${activeEntity.kind === 'symbol' ? ' is-mono' : ''}`;
        label.textContent = activeEntity.kind === 'citation'
            ? activeEntity.citeKey
            : activeEntity.kind === 'acronym'
                ? activeEntity.acronym
                : (activeEntity.displayLatex ?? activeEntity.displayText);
        titleGroup.append(badge, label);

        const controls = document.createElement('div');
        controls.className = 'fr-paper-header-controls';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'fr-paper-icon-btn';
        closeBtn.setAttribute('aria-label', t('paperIndex.action.close'));
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', () => closePopover());
        controls.append(closeBtn);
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
            const variants = activeEntity.kind === 'symbol' && activeEntity.displayLatex ? [activeEntity.displayLatex] : [];
            const active = highlightedTerm === term;
            const hlBtn = document.createElement('button');
            hlBtn.type = 'button';
            hlBtn.className = 'fr-paper-action-btn';
            hlBtn.setAttribute('data-testid', 'arxiv-popover-highlight');
            hlBtn.setAttribute('aria-pressed', String(active));
            hlBtn.disabled = !highlighter.isSupported();
            hlBtn.textContent = active
                ? `${t('paperIndex.action.clearHighlight')} (${highlightCount})`
                : t('paperIndex.action.highlightAll');
            hlBtn.addEventListener('click', () => {
                if (highlightedTerm === term) {
                    highlighter.clear();
                    highlightedTerm = undefined;
                    highlightCount = 0;
                } else {
                    const result = highlighter.highlight(term, variants);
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
