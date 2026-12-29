/**
 * @file src/features/information-highlight/content/readingText.ts
 * 文件职责：以只读、有界工作迭代器收集页面可见正文和独立译文，并保存原生 Text 到 UTF-16 段落坐标的映射。
 * 主要内容：使用标签 Set 与直接属性快路径排除交互界面、编辑器、代码和公式，沿遍历栈传播 PDF 定位层标记避免重复 closest()，保留内联链接与强调文字，排除过短片段和多链接导航列表；按块及翻译边界流式分段，PDF 原文定位层与按行排好的 PDF 译文把各行并回同一段（中日韩文字间不补空格），限制单段字符与映射节点；块按自身位置裁剪到阅读区域，超高块按文字片段裁剪，检查原节点身份与快照后才生成 Range。
 * 模块边界：不监听页面、不改写宿主属性或原文、不调用模型；闭合译文根由调用方通过只读端口提供，评分与生命周期由 content runtime 管理。
 */
import type {InformationHighlightSpan} from '../protocol';
import {informationSliceEnd} from '../domain/textBoundaries';
export interface InformationTextRun {node: Text; parent: Node; data: string; start: number; end: number; offset: number; anchor?: Element | null}
export interface InformationParagraph {text: string; runs: InformationTextRun[]; root: Document | ShadowRoot; distance: number; continuation?: boolean}
export interface InformationReadingScan {roots: Array<Document | ShadowRoot>}
export const INFORMATION_PARAGRAPH_CHARACTERS = 2400;
const nonReadingSubtrees = 'textarea,input,select,button,form,pre,code,kbd,samp,[role="button"],[role="textbox"],[role="menu"],[role="navigation"],[contenteditable]:not([contenteditable="false"])';
const EXCLUDED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'BUTTON', 'FORM', 'PRE', 'CODE', 'KBD', 'SAMP', 'NAV', 'HEADER', 'FOOTER', 'SVG', 'MATH', 'MJX-CONTAINER']);
const EXCLUDED_ROLES = new Set(['button', 'textbox', 'menu', 'navigation']);
const BLOCK_TAGS = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'DD', 'DETAILS', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'LI', 'MAIN', 'OL', 'P', 'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL']);
const FAST_INLINE_TAGS = new Set(['SPAN', 'EM', 'STRONG', 'B', 'I', 'U', 'S', 'SMALL', 'MARK', 'SUB', 'SUP', 'ABBR', 'CITE', 'Q', 'TIME', 'DATA', 'DFN', 'VAR', 'BDI', 'BDO', 'A']);
const INLINE_DISPLAYS = new Set(['inline', 'contents', 'inline-block', 'inline-flex', 'inline-grid']);
/** PDF.js 的原文定位层与阅读器按行排好的译文：每行一个元素，同属一个段落。 */
const pdfLines = '[data-fluentread-pdf-text],[data-fluentread-pdf-lines]';
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。、；：！？（）《》“”‘’]/u;
interface Frame {next: Node | null; endGroup: boolean; assigned?: Node[]; index: number; translation: boolean; shortTranslation: boolean; tall: boolean; inPdfLines: boolean; root: Document | ShadowRoot; anchor: Element | null}

function isExcludedElement(element: HTMLElement): boolean {
    if (EXCLUDED_TAGS.has(element.tagName.toUpperCase())) return true;
    if (element.hasAttribute('hidden') || element.hasAttribute('inert')
        || element.getAttribute('aria-hidden') === 'true'
        || element.hasAttribute('data-fluent-read-ui')
        || element.hasAttribute('data-fluentread-pdf-decoration')
        || element.id.startsWith('fluent-read-')) return true;
    const role = element.getAttribute('role');
    if (role && EXCLUDED_ROLES.has(role)) return true;
    const editable = element.getAttribute('contenteditable');
    if (editable !== null && editable !== 'false') return true;
    return element.classList.contains('katex') || element.classList.contains('MathJax') || element.classList.contains('mwe-math-element');
}

/** 控件与编辑器内部更新不改变正文；资格属性变化仍须重扫，translate=no 不在此排除受控译文。 */
export function isInformationMutationExcluded(record: MutationRecord): boolean {
    if (record.type === 'attributes' && record.attributeName !== 'style') return false;
    const node = record.target;
    return Boolean((node.nodeType === 1 ? node as Element : node.parentElement)?.closest(nonReadingSubtrees));
}

export function* collectInformationParagraphs(document: Document, readTranslationRoot?: (host: Element) => ShadowRoot | undefined,
    scope: HTMLElement = document.body): Generator<InformationParagraph | undefined, InformationReadingScan> {
    const pending: InformationParagraph[] = [], roots: Array<Document | ShadowRoot> = [document];
    const view = document.defaultView!;
    let current: InformationParagraph | undefined, distance = 0;
    const initialRoot = scope ? (scope.getRootNode() as Document | ShadowRoot) : document;
    const stack: Frame[] = scope ? [{next: scope, endGroup: false, index: 0, translation: false, shortTranslation: false, tall: false, inPdfLines: Boolean(scope.closest?.(pdfLines)), root: initialRoot, anchor: scope.closest?.('a') ?? null}] : [];
    const height = view.innerHeight, away = (top: number, bottom: number) => top > height ? top - height : bottom < 0 ? -bottom : 0;
    // 至少 16 个字符才算正文。短于 40 个字符的片段里，带数字且不足四个词的是日期、计数这类元信息，
    // 只有一个词的是单个标签或用户名（中日韩文字不靠空格分词，不按词数判断），都不上色。
    const readable = (text: string) => {
        if (text.length < 16) return false;
        if (text.length >= 40) return true;
        const words = text.match(/\p{L}{2,}/gu)?.length ?? 0;
        return !(/\p{N}/u.test(text) && words < 4) && (words >= 2 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text));
    };
    // 几乎全由三个以上链接组成的一段是标签、导航或相关链接列表，不是要读的句子；单个链接的标题仍然保留。
    const linkList = (paragraph: InformationParagraph) => {
        const links = new Set<Element>(); let linked = 0;
        for (const run of paragraph.runs) {const link = run.anchor; if (link) {links.add(link); linked += run.end - run.start;}}
        return links.size >= 3 && linked >= paragraph.text.trim().length * 0.8;
    };
    const end = () => {if (current && current.text.trim() && (current.continuation || (readable(current.text.trim()) && !linkList(current)))) pending.push(current); current = undefined;};
    let steps = 0;
    while (stack.length) {
        while (pending.length) yield pending.shift()!;
        if ((++steps & 31) === 0) yield undefined;
        const frame = stack[stack.length - 1], node = frame.next;
        if (!node) {stack.pop(); if (frame.endGroup) end(); continue;}
        frame.next = frame.assigned ? frame.assigned[++frame.index] ?? null : stack.length === 1 ? null : node.nextSibling;
        if (node.nodeType === 3) {
            const text = node as Text, data = text.data;
            const root = frame.root;
            let offset = 0;
            while (offset < data.length) {
                if ((++steps & 31) === 0) yield undefined;
                if (!current || current.root !== root || current.text.length >= INFORMATION_PARAGRAPH_CHARACTERS || current.runs.length >= 96) {
                    end(); while (pending.length) yield pending.shift()!;
                    current = {text: '', runs: [], root, distance, continuation: offset > 0 || frame.shortTranslation};
                }
                // PDF.js 的定位 span 常省略词间空格：空格只存在于分析字符串，永不生成 Text 或写入 DOM。
                // 按行排好的 PDF 译文同理，但中日韩文字换行处本来就没有空格，补了反而把一个词拆开。
                if (offset === 0 && current.runs.length && frame.inPdfLines
                    && !/\s/u.test(current.text.at(-1)!) && !/\s/u.test(data[0]) && !(unspaced.test(current.text.at(-1)!) && unspaced.test(data[0]))) current.text += ' ';
                const length = informationSliceEnd(data, offset, INFORMATION_PARAGRAPH_CHARACTERS - current.text.length) - offset;
                if (current.text.length && current.text.length + length > INFORMATION_PARAGRAPH_CHARACTERS) {
                    end(); while (pending.length) yield pending.shift()!; continue;
                }
                if (frame.tall) {
                    // 所在的块远高于阅读区域：块自身的位置已不能说明这段文字在哪里，改量文字片段。
                    const range = document.createRange(); range.setStart(text, offset); range.setEnd(text, offset + length);
                    const rect = range.getBoundingClientRect();
                    if (rect.bottom < -height || rect.top > height * 2) {end(); offset += length; continue;}
                    if (!current.runs.length) current.distance = away(rect.top, rect.bottom);
                }
                const start = current.text.length;
                current.text += data.slice(offset, offset + length);
                current.runs.push({node: text, parent: text.parentNode!, data, start, end: current.text.length, offset, anchor: frame.anchor});
                offset += length;
            }
            continue;
        }
        if (node.nodeType !== 1) continue;
        const element = node as HTMLElement;
        if (isExcludedElement(element)) {end(); continue;}
        const translationRoot = readTranslationRoot?.(element);
        const owned = element.getAttribute('data-fr-translation-owned') === 'true';
        const translated = owned && element.classList.contains('fluent-read-bilingual-content');
        if (!translationRoot && !translated && !frame.translation && (owned || element.getAttribute('translate') === 'no')) {end(); continue;}
        const inPdfLines = frame.inPdfLines || element.hasAttribute('data-fluentread-pdf-text') || element.hasAttribute('data-fluentread-pdf-lines');
        const blockTag = BLOCK_TAGS.has(element.tagName);
        let tall = frame.tall;
        if (blockTag) {
            const rect = element.getBoundingClientRect();
            if (element !== scope) {
                if (rect.bottom < -height || rect.top > height * 2) {end(); continue;}
                distance = away(rect.top, rect.bottom);
            }
            tall = rect.bottom - rect.top > height * 3;
        }
        // 纯内联语义标签且无自定义 style/class 时跳过 getComputedStyle，减少大规模文档的样式查询。
        const fastInline = FAST_INLINE_TAGS.has(element.tagName) && !element.hasAttribute('style') && element.classList.length === 0;
        const style = fastInline ? undefined : view.getComputedStyle(element);
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {end(); continue;}
        const block = blockTag || translated || element.tagName === 'BR' || (!inPdfLines && Boolean(style?.display) && !INLINE_DISPLAYS.has(style!.display));
        if (block) end();
        const shadow = translationRoot ?? element.shadowRoot;
        let next: Node | null = element.firstChild, assigned: Node[] | undefined;
        let nextRoot = frame.root;
        let nextAnchor = element.tagName === 'A' ? element : frame.anchor;
        if (shadow) {end(); if (!roots.includes(shadow)) roots.push(shadow); next = shadow.firstChild; nextRoot = shadow; nextAnchor = null;}
        else if (element.tagName === 'SLOT' && (element as HTMLSlotElement).assignedNodes) {
            const projected = (element as HTMLSlotElement).assignedNodes({flatten: true});
            if (projected.length) {assigned = projected; next = assigned[0];}
        }
        stack.push({next, assigned, index: 0, tall, inPdfLines, endGroup: block || Boolean(shadow), translation: frame.translation || translated || Boolean(translationRoot), shortTranslation: frame.shortTranslation || Boolean(translationRoot), root: nextRoot, anchor: nextAnchor});
    }
    end(); while (pending.length) yield pending.shift()!;
    return {roots};
}

/** 同文本替换也必须拒绝；仅当当次收集的每个 Text 与父节点仍然存在时允许绘制。 */
export function isInformationParagraphCurrent(paragraph: InformationParagraph): boolean {
    return paragraph.runs.every(run => run.node.isConnected && run.node.parentNode === run.parent && run.node.data === run.data && run.node.getRootNode() === paragraph.root);
}

export function informationRangeFragments<Span extends InformationHighlightSpan>(
    document: Document, paragraph: InformationParagraph, spans: readonly Span[],
): Array<{span: Span; range: Range}> {
    if (!isInformationParagraphCurrent(paragraph)) return [];
    const ranges: Array<{span: Span; range: Range}> = [];
    let runIndex = 0;
    for (const span of spans) {
        while (runIndex < paragraph.runs.length && paragraph.runs[runIndex].end <= span.start) runIndex++;
        for (let i = runIndex; i < paragraph.runs.length; i++) {
            const run = paragraph.runs[i];
            if (run.start >= span.end) break;
            const range = document.createRange();
            range.setStart(run.node, run.offset + Math.max(0, span.start - run.start));
            range.setEnd(run.node, run.offset + Math.min(run.end - run.start, span.end - run.start));
            ranges.push({span, range});
        }
    }
    return ranges;
}
