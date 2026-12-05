/**
 * @file src/features/document-translation/ui/readAlongHighlight.ts
 * 文件职责：管理 Read-Along 听读同步的跨文档原生 CSS.highlights 高亮隔离与不抢滚动的智能跟随器。
 * 主要内容：针对 EPUB 与富文本 `<iframe :srcdoc>` 场景，显式在 `iframe.contentWindow.CSS.highlights` 上注册句级与词级 Highlight（绝不误注册到父窗口），支持定位带 `data-segment-id` 的原文/译文节点并构造精准 DOM Range；提供用户手动滚动侦测（wheel/touchstart/pointerdown）以自动暂停跟随并在用户点击“回到朗读位置”后恢复；在切章、暂停、停止或卸载时完整清空注册项与事件监听器。
 * 模块边界：仅负责高亮绘制、视口跟随与事件清理，不驱动音频播放、不修改文档模型或发起网络请求。
 */

import type {SpeechProgress} from '@/src/core/tts/speechProgress';

export const READ_ALONG_SENTENCE_HIGHLIGHT_NAME = 'fluentread-read-along';
export const READ_ALONG_WORD_HIGHLIGHT_NAME = 'fluentread-read-along-word';

/** 注入净化后 `srcdoc` 文档的 Read-Along 语义高亮样式，自动适配亮色/护眼/羊皮纸/暗色主题。 */
export const READ_ALONG_HIGHLIGHT_CSS = `
::highlight(${READ_ALONG_SENTENCE_HIGHLIGHT_NAME}) { background-color: color-mix(in srgb, var(--reader-accent, #d83160) 16%, transparent); }
::highlight(${READ_ALONG_WORD_HIGHLIGHT_NAME}) { background-color: color-mix(in srgb, var(--reader-accent, #d83160) 34%, transparent); text-decoration: underline; text-decoration-color: var(--reader-accent, #d83160); text-decoration-thickness: 2px; }
`;

type HighlightWindow = Omit<Window, 'CSS' | 'Highlight'> & {
    Highlight?: new (...ranges: Range[]) => Set<Range>;
    CSS?: {highlights?: Map<string, Set<Range>>};
};

export interface ReadAlongHighlightTarget {
    readonly segmentIndex: number;
    readonly role: 'source' | 'translated';
    readonly sentenceText: string;
    readonly progress?: SpeechProgress;
}

export interface ReadAlongHighlighter {
    attach(doc: Document | null | undefined): void;
    highlight(target: ReadAlongHighlightTarget, options?: {readonly followViewport?: boolean}): boolean;
    scrollToActive(): boolean;
    clear(): void;
    dispose(): void;
}

export interface ReadAlongHighlighterOptions {
    readonly onUserScrollInterrupt?: () => void;
    readonly reducedMotion?: () => boolean;
}

const TRANSLATION_SELECTOR = '.reader-translation, .fluentread-translation, [data-fluent-read-document-translation="true"]';
const SOURCE_SELECTOR = '.reader-source, .document-source';

function collectTextNodes(root: Node): Text[] {
    const nodes: Text[] = [];
    const visit = (node: Node) => {
        if (node.nodeType === 3) {
            if (node.nodeValue && node.nodeValue.length > 0) nodes.push(node as Text);
            return;
        }
        if (node.nodeType !== 1) return;
        for (let i = 0; i < node.childNodes.length; i += 1) {
            visit(node.childNodes[i]!);
        }
    };
    visit(root);
    return nodes;
}

function buildRangeInElement(doc: Document, container: Element, startOffset: number, endOffset: number): Range | null {
    if (endOffset <= startOffset) return null;
    const textNodes = collectTextNodes(container);
    let cursor = 0;
    let startNode: Text | null = null;
    let startPos = 0;
    let endNode: Text | null = null;
    let endPos = 0;
    for (const node of textNodes) {
        const len = node.nodeValue!.length;
        const nextCursor = cursor + len;
        if (!startNode && startOffset < nextCursor) {
            startNode = node;
            startPos = Math.max(0, startOffset - cursor);
        }
        if (startNode && endOffset <= nextCursor) {
            endNode = node;
            endPos = Math.max(0, endOffset - cursor);
            break;
        }
        cursor = nextCursor;
    }
    if (!startNode || !endNode || typeof doc.createRange !== 'function') return null;
    const range = doc.createRange();
    if (typeof range?.setStart !== 'function' || typeof range?.setEnd !== 'function') return null;
    range.setStart(startNode, startPos);
    range.setEnd(endNode, endPos);
    return range;
}

function resolveSegmentContainer(doc: Document, segmentIndex: number, role: 'source' | 'translated'): Element | null {
    const unit = doc.querySelector(`[data-segment-id="${segmentIndex}"], [data-segment="${segmentIndex}"]`);
    if (!unit) return null;
    if (role === 'translated') {
        if (unit.matches(TRANSLATION_SELECTOR)) return unit;
        return unit.querySelector(TRANSLATION_SELECTOR) ?? unit;
    }
    if (unit.matches(SOURCE_SELECTOR)) return unit;
    return unit.querySelector(SOURCE_SELECTOR) ?? unit;
}

/** 创建跨文档安全隔离的 Read-Along 高亮管理器，支持主文档与 EPUB `srcdoc` iframe 独立 `CSS.highlights` 生命周期。 */
export function createReadAlongHighlighter(options: ReadAlongHighlighterOptions = {}): ReadAlongHighlighter {
    let attachedDoc: Document | null = null;
    let sentenceHighlight: Set<Range> | null = null;
    let wordHighlight: Set<Range> | null = null;
    let activeContainer: Element | null = null;
    let programmaticScroll = false;
    let scrollReleaseTimer: ReturnType<typeof setTimeout> | undefined;

    const getView = (): HighlightWindow | null => (attachedDoc?.defaultView as HighlightWindow | null) ?? null;

    const clearHighlightsOnly = () => {
        const registry = getView()?.CSS?.highlights;
        if (sentenceHighlight) {
            sentenceHighlight.clear();
            if (registry?.get(READ_ALONG_SENTENCE_HIGHLIGHT_NAME) === sentenceHighlight) {
                registry.delete(READ_ALONG_SENTENCE_HIGHLIGHT_NAME);
            }
            sentenceHighlight = null;
        }
        if (wordHighlight) {
            wordHighlight.clear();
            if (registry?.get(READ_ALONG_WORD_HIGHLIGHT_NAME) === wordHighlight) {
                registry.delete(READ_ALONG_WORD_HIGHLIGHT_NAME);
            }
            wordHighlight = null;
        }
        activeContainer = null;
    };

    const handleUserScrollSignal = () => {
        if (programmaticScroll) return;
        options.onUserScrollInterrupt?.();
    };

    const detachListeners = () => {
        if (scrollReleaseTimer !== undefined) {
            clearTimeout(scrollReleaseTimer);
            scrollReleaseTimer = undefined;
        }
        programmaticScroll = false;
        const view = getView();
        if (view && typeof view.removeEventListener === 'function') {
            view.removeEventListener('wheel', handleUserScrollSignal);
            view.removeEventListener('touchmove', handleUserScrollSignal);
        }
    };

    const attach = (doc: Document | null | undefined) => {
        const nextDoc = doc ?? null;
        if (attachedDoc === nextDoc) return;
        clearHighlightsOnly();
        detachListeners();
        attachedDoc = nextDoc;
        const view = getView();
        if (view && typeof view.addEventListener === 'function') {
            view.addEventListener('wheel', handleUserScrollSignal, {passive: true});
            view.addEventListener('touchmove', handleUserScrollSignal, {passive: true});
        }
    };

    const scrollToActive = (): boolean => {
        if (!activeContainer || typeof activeContainer.scrollIntoView !== 'function') return false;
        programmaticScroll = true;
        if (scrollReleaseTimer !== undefined) clearTimeout(scrollReleaseTimer);
        const behavior: ScrollBehavior = options.reducedMotion?.() ? 'auto' : 'smooth';
        activeContainer.scrollIntoView({block: 'center', behavior});
        scrollReleaseTimer = setTimeout(() => {
            programmaticScroll = false;
            scrollReleaseTimer = undefined;
        }, 350);
        return true;
    };

    const highlight = (target: ReadAlongHighlightTarget, highlightOptions?: {readonly followViewport?: boolean}): boolean => {
        const doc = attachedDoc;
        const view = getView();
        if (!doc || !view) return false;
        const container = resolveSegmentContainer(doc, target.segmentIndex, target.role);
        if (!container) {
            clearHighlightsOnly();
            return false;
        }
        activeContainer = container;

        const registry = view.CSS?.highlights;
        const HighlightCtor = view.Highlight;
        if (registry && typeof HighlightCtor === 'function') {
            const fullText = container.textContent || '';
            const sentenceStart = target.sentenceText ? fullText.indexOf(target.sentenceText) : -1;
            const rangeStart = sentenceStart >= 0 ? sentenceStart : 0;
            const rangeEnd = sentenceStart >= 0 ? sentenceStart + target.sentenceText.length : fullText.length;
            const sentenceRange = buildRangeInElement(doc, container, rangeStart, rangeEnd);

            if (!sentenceHighlight) sentenceHighlight = new HighlightCtor() as unknown as Set<Range>;
            sentenceHighlight.clear();
            if (sentenceRange) {
                sentenceHighlight.add(sentenceRange);
                registry.set(READ_ALONG_SENTENCE_HIGHLIGHT_NAME, sentenceHighlight);
            } else {
                registry.delete(READ_ALONG_SENTENCE_HIGHLIGHT_NAME);
            }

            if (target.progress) {
                const wordStart = rangeStart + target.progress.start;
                const wordEnd = rangeStart + target.progress.end;
                const wordRange = buildRangeInElement(doc, container, wordStart, wordEnd);
                if (!wordHighlight) wordHighlight = new HighlightCtor() as unknown as Set<Range>;
                wordHighlight.clear();
                if (wordRange) {
                    wordHighlight.add(wordRange);
                    registry.set(READ_ALONG_WORD_HIGHLIGHT_NAME, wordHighlight);
                } else {
                    registry.delete(READ_ALONG_WORD_HIGHLIGHT_NAME);
                }
            } else if (wordHighlight) {
                wordHighlight.clear();
                registry.delete(READ_ALONG_WORD_HIGHLIGHT_NAME);
            }
        }

        if (highlightOptions?.followViewport) {
            scrollToActive();
        }
        return true;
    };

    const clear = () => {
        clearHighlightsOnly();
    };

    const dispose = () => {
        clearHighlightsOnly();
        detachListeners();
        attachedDoc = null;
    };

    return {attach, highlight, scrollToActive, clear, dispose};
}
