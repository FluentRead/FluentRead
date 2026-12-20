import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MathMLToLaTeX} from 'mathml-to-latex';
import {
    extractArxivHtmlPaperIndex,
    extractLatexFromMathElement,
    mountArxivHtmlPaperOverlay,
} from '@/src/features/document-translation/content/arxivHtmlPaperOverlay';
import {mountPaperReading} from '@/src/app/content/paperReading';
import {PAPER_SYMBOL_HIGHLIGHT_NAME} from '@/src/features/document-translation/ui/paperSymbolHighlight';

const ARXIV_HTML_URL = 'https://arxiv.org/html/1706.03762v7';

const SAMPLE_ARXIV_HTML = `<!doctype html>
<html>
<head></head>
<body>
  <article class="ltx_document">
    <blockquote class="abstract">Large Language Models (LLMs) rely on adaptive decoding.</blockquote>
    <blockquote class="abstract"><p>Nested abstract paragraph.</p></blockquote>
    <section class="ltx_section" id="S1">
      <p id="S1.p1">
        We study Retrieval-Augmented Generation (<abbr id="abbr-rag">RAG</abbr>) and <abbr id="abbr-llms">LLMs</abbr>
        <abbr id="abbr-unknown">UNKNOWN</abbr>
        <cite class="ltx_cite"><a href="#bib.bib1" class="ltx_ref">[1]</a></cite>
        <cite class="ltx_cite"><a href="#bib.bib2" class="ltx_ref">[2]</a></cite>
        <cite class="ltx_cite"><a href="#bib.missing" class="ltx_ref">[99]</a></cite>
        where
        <math id="m1"><semantics><msub><mi>θ</mi><mi>t</mi></msub><annotation encoding="application/x-tex">\\theta_t</annotation></semantics></math>
        denotes the decoder state, and let
        <math id="m-cal" alttext="\\mathcal{L}_{\\text{cal}}"><msub><mi>ℒ</mi><mtext>cal</mtext></msub></math>
        denote the calibration loss, where
        <math id="m2">α</math>
        represents the scaling factor. Also
        <math id="m3"><mi>123</mi></math>
        and <math id="m4">   </math> are ignored.
      </p>
      <p class="ltx_p">Heuristic symbol <math id="m5">γ</math> without id or expansion, plus repeated <math id="m1-b" alttext="\\theta_t"><msub><mi>θ</mi><mi>t</mi></msub></math>.</p>
      <p id="S1.p2" class="ltx_p">   </p>
    </section>
    <section class="ltx_bibliography">
      <p>Ignored bibliography paragraph.</p>
      <ul class="ltx_biblist">
        <li id="bib.bib1" class="ltx_bibitem"><span class="ltx_tag_bibitem">[1]</span> Ashish Vaswani. (2017). "Attention Is All You Need". NeurIPS.</li>
        <li id="bib.bib2" class="ltx_bibitem">Anonymous entry without year or period</li>
        <li class="ltx_bibitem">Short</li>
        <li class="ltx_bibitem"><span class="ltx_tag_bibitem">[X]</span> Unnumbered bibliography without year or dots here</li>
        <li class="ltx_bibitem">Unnumbered plain bibliography without tag or year here</li>
        <li class="ltx_bibitem">Lewis, P. (2020). Retrieval Augmented Generation Paper Title.</li>
      </ul>
    </section>
  </article>
</body>
</html>`;

function installMockRange(doc: Document): void {
    Object.defineProperty(doc, 'createRange', {
        configurable: true,
        value: () => ({
            startContainer: null as Node | null,
            startOffset: 0,
            endContainer: null as Node | null,
            endOffset: 0,
            setStart(node: Node, offset: number) {this.startContainer = node; this.startOffset = offset;},
            setEnd(node: Node, offset: number) {this.endContainer = node; this.endOffset = offset;},
        }),
    });
}

describe('ArXiv HTML LaTeXML paper overlay', () => {
    beforeEach(() => {vi.useFakeTimers();});
    afterEach(() => {vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();});

    it('extracts LaTeX from MathML annotation, alttext attribute, mathml-to-latex fallback, error catch, and plain text fallback', () => {
        const {document} = parseHTML(`
            <math id="a"><semantics><mi>x</mi><annotation encoding="application/x-tex">\\theta_t</annotation></semantics></math>
            <math id="alt" alttext="\\mathcal{L}_{\\text{cal}}"><msub><mi>ℒ</mi><mtext>cal</mtext></msub></math>
            <math id="b"><msub><mi>W</mi><mi>Q</mi></msub></math>
            <math id="c">α</math>
            <math id="d">   </math>
        `);
        expect(extractLatexFromMathElement(document.getElementById('a')!)).toBe('\\theta_t');
        expect(extractLatexFromMathElement(document.getElementById('alt')!)).toBe('\\mathcal{L}_{\\text{cal}}');
        expect(extractLatexFromMathElement(document.getElementById('b')!)).toBeTruthy();
        expect(extractLatexFromMathElement(document.getElementById('c')!)).toBe('α');
        expect(extractLatexFromMathElement(document.getElementById('d')!)).toBeUndefined();

        vi.spyOn(MathMLToLaTeX, 'convert').mockImplementationOnce(() => {throw new Error('malformed mathml');});
        expect(extractLatexFromMathElement(document.getElementById('b')!)).toBe('WQ');
    });

    it('extracts citations, math symbols, and acronyms from LaTeXML document and enforces math node cap', () => {
        const empty = {querySelector: () => null, body: null} as unknown as Document;
        expect(extractArxivHtmlPaperIndex(empty, 'empty').index.stats.citationCount).toBe(0);

        const {document} = parseHTML(SAMPLE_ARXIV_HTML);
        const extracted = extractArxivHtmlPaperIndex(document as unknown as Document, '1706.03762');
        expect(extracted.citationIdByHref.get('#bib.bib1')).toBe('cit:bib.bib1');
        expect(extracted.index.citations.get('cit:bib.bib1')?.title).toBe('Attention Is All You Need');
        expect(extracted.index.acronyms.get('acr:RAG')?.expansion).toBe('Retrieval-Augmented Generation');
        expect(extracted.index.acronyms.get('acr:LLM')?.expansion).toBe('Large Language Models');
        expect(extracted.index.symbols.has('sym:θ_t')).toBe(true);
        expect(extracted.index.symbols.get('sym:L_cal')?.definitions[0]?.confidence).toBe('explicit');
        expect(extracted.mathSymbolsByElement.get(document.getElementById('m1')!)).toBe('sym:θ_t');
        expect(extracted.mathSymbolsByElement.get(document.getElementById('m-cal')!)).toBe('sym:L_cal');

        const capped = extractArxivHtmlPaperIndex(document as unknown as Document, '1706.03762', {maxMathNodes: 1});
        expect(capped.mathSymbolsByElement.size).toBe(1);
    });

    it('returns undefined for non-arXiv HTML pages, missing article, or aborted signals', () => {
        const {document} = parseHTML(SAMPLE_ARXIV_HTML);
        const controller = new AbortController();
        expect(mountArxivHtmlPaperOverlay(document as unknown as Document, 'https://arxiv.org/abs/1706.03762', controller.signal)).toBeUndefined();
        expect(mountArxivHtmlPaperOverlay(parseHTML('<html><body></body></html>').document as unknown as Document, ARXIV_HTML_URL, controller.signal)).toBeUndefined();
        controller.abort();
        expect(mountArxivHtmlPaperOverlay(document as unknown as Document, ARXIV_HTML_URL, controller.signal)).toBeUndefined();
    });

    it('mounts Shadow DOM popover with hover/pin/jump/Alt+Left/highlight/copy and cleans up completely on abort', () => {
        const {document, window: win} = parseHTML(SAMPLE_ARXIV_HTML);
        const doc = document as unknown as Document;
        installMockRange(doc);
        const registry = new Map<string, Set<Range>>();
        class MockHighlight extends Set<Range> {
            constructor(...ranges: Range[]) {super(ranges);}
        }
        vi.stubGlobal('Highlight', MockHighlight);
        vi.stubGlobal('CSS', {highlights: registry});

        const scrollTo = vi.fn();
        Object.assign(win, {
            innerWidth: 1280,
            innerHeight: 720,
            scrollY: 420,
            scrollTo,
            getComputedStyle: () => ({color: 'rgb(240, 244, 248)'}),
        });
        const writeText = vi.fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('clipboard denied'));
        vi.stubGlobal('navigator', {clipboard: {writeText}});

        // 模拟支持 attachShadow 与实测尺寸反馈的宿主节点
        const rawCreateElement = document.createElement.bind(document);
        let measurePopover = false;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = rawCreateElement(tag);
            if (tag === 'div' && typeof (el as any).attachShadow !== 'function') {
                const shadowHost = rawCreateElement('div');
                (el as any).attachShadow = () => {
                    (el as any).shadowRoot = shadowHost;
                    return shadowHost;
                };
            }
            if (tag === 'section') {
                el.getBoundingClientRect = () => (measurePopover
                    ? {left: 0, top: 0, width: 396, height: 260, right: 396, bottom: 260, x: 0, y: 0, toJSON: () => ({})}
                    : {left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({})});
            }
            return el;
        });

        const controller = new AbortController();
        const handle = mountArxivHtmlPaperOverlay(doc, ARXIV_HTML_URL, controller.signal, {language: 'en-US'})!;
        expect(handle).toBeDefined();

        const host = document.querySelector('[data-fluentread-arxiv-paper-overlay]')!;
        expect(host.parentElement).toBe(document.documentElement);
        expect(host.getAttribute('translate')).toBe('no');
        expect(host.getAttribute('data-theme')).toBe('dark');
        const root = (host.shadowRoot ?? host) as unknown as ParentNode;
        const cssText = root.querySelector('style')?.textContent ?? '';
        expect(cssText).toContain('all:initial!important');
        expect(cssText).toContain(':host([data-theme="dark"]){color-scheme:dark!important}');
        expect(cssText).toContain('.fr-paper-popover,.fr-paper-return-pill{pointer-events:auto}');

        const citeLink = document.querySelector<HTMLAnchorElement>('a[href="#bib.bib1"]')!;
        const bareCiteLink = document.querySelector<HTMLAnchorElement>('a[href="#bib.bib2"]')!;
        const mathNode = document.getElementById('m1')!;
        const calMathNode = document.getElementById('m-cal')!;
        const alphaNode = document.getElementById('m2')!;
        const abbrNode = document.getElementById('abbr-rag')!;
        const llmsAbbrNode = document.getElementById('abbr-llms')!;
        expect(calMathNode.getAttribute('data-fr-paper-entity-id')).toBe('sym:L_cal');
        expect(llmsAbbrNode.getAttribute('data-fr-paper-entity-id')).toBe('acr:LLM');
        const bibItem = document.getElementById('bib.bib1')!;
        const scrollIntoView = vi.fn();
        bibItem.scrollIntoView = scrollIntoView;

        // 悬停非实体节点与快速重悬停 + 触发文本子节点冒泡
        document.getElementById('S1.p2')!.dispatchEvent(new win.Event('pointerover', {bubbles: true}));
        citeLink.firstChild!.dispatchEvent(new win.Event('pointerover', {bubbles: true}));
        citeLink.dispatchEvent(new win.Event('pointerover', {bubbles: true}));
        vi.advanceTimersByTime(180);
        const card = root.querySelector<HTMLElement>('[data-fr-paper-popover]')!;
        expect(card.getAttribute('data-entity-kind')).toBe('citation');

        // 移出等待 180ms 自动关闭（覆盖 onPointerOut 关闭定时回调）
        citeLink.dispatchEvent(new win.Event('pointerout', {bubbles: true}));
        vi.advanceTimersByTime(180);
        expect(root.querySelector('[data-fr-paper-popover]')).toBeNull();

        // 再次悬停打开 -> 移出后移入卡片保活 -> 再移出关闭
        citeLink.dispatchEvent(new win.Event('pointerover', {bubbles: true}));
        vi.advanceTimersByTime(180);
        const card2 = root.querySelector<HTMLElement>('[data-fr-paper-popover]')!;
        document.getElementById('S1.p2')!.dispatchEvent(new win.Event('pointerout', {bubbles: true}));
        citeLink.dispatchEvent(new win.Event('pointerout', {bubbles: true}));
        vi.advanceTimersByTime(80);
        card2.dispatchEvent(new win.Event('pointerenter'));
        vi.advanceTimersByTime(300);
        expect(root.querySelector('[data-fr-paper-popover]')).not.toBeNull();
        card2.dispatchEvent(new win.Event('pointerleave'));
        vi.advanceTimersByTime(180);
        expect(root.querySelector('[data-fr-paper-popover]')).toBeNull();

        // 检查无标题文献与无 LaTeX 单希腊符号展示 + 目标节点被移除时的安全跳转
        bareCiteLink.dispatchEvent(new win.Event('click', {bubbles: true, cancelable: true}));
        document.getElementById('bib.bib2')!.remove();
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-jump"]')?.click();
        alphaNode.dispatchEvent(new win.Event('click', {bubbles: true, cancelable: true}));
        expect(root.querySelector('.fr-paper-entity-label')?.textContent).toBe('α');
        // 无 id 段落中的启发式符号：无 expansion 且无 targetDomId
        document.getElementById('m5')!.dispatchEvent(new win.Event('click', {bubbles: true, cancelable: true}));
        expect(root.querySelector('[data-testid="arxiv-popover-jump"]')).toBeNull();
        // 触发高亮返回 count===0 分支（无匹配文本）
        Object.defineProperty(doc, 'createTreeWalker', {configurable: true, value: () => ({nextNode: () => null})});
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-highlight"]')?.click();
        delete (doc as any).createTreeWalker;

        // 点击非实体节点无副作用；点击钉住文献卡 -> 跳转文献 -> 出现返回条 -> Alt+← 返回
        document.getElementById('S1.p2')!.dispatchEvent(new win.Event('click', {bubbles: true, cancelable: true}));
        citeLink.dispatchEvent(new win.Event('click', {bubbles: true, cancelable: true}));
        // pinned 状态下 pointerover / pointerout / pointerleave 均不关闭
        citeLink.dispatchEvent(new win.Event('pointerover', {bubbles: true}));
        citeLink.dispatchEvent(new win.Event('pointerout', {bubbles: true}));
        root.querySelector('[data-fr-paper-popover]')!.dispatchEvent(new win.Event('pointerleave'));
        vi.advanceTimersByTime(200);
        expect(root.querySelector('[data-fr-paper-popover]')).not.toBeNull();

        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-jump"]')!.click();
        expect(scrollIntoView).toHaveBeenCalledTimes(1);
        expect(root.querySelector('[data-testid="arxiv-return-jump"]')).not.toBeNull();

        // 无关按键忽略，Alt+← 返回
        document.dispatchEvent(Object.assign(new win.Event('keydown'), {key: 'a'}));
        document.dispatchEvent(Object.assign(new win.Event('keydown'), {key: 'ArrowLeft', altKey: true}));
        expect(scrollTo).toHaveBeenCalledWith({top: 420});
        expect(handle.returnBack()).toBe(false);

        // 再次跳转并用胶囊按钮返回与隐藏（含返回胶囊可见时触发二次实测重排定位）
        measurePopover = true;
        handle.inspectElement(citeLink, true);
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-jump"]')?.click();
        handle.inspectElement(calMathNode, true);
        expect(root.querySelector('.fr-paper-entity-label.is-math')?.textContent).toBe('ℒ_cal');
        expect(root.querySelector('.fr-paper-entity-label.is-math')?.getAttribute('title')).toBe('\\mathcal{L}_{\\text{cal}}');
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-return-jump"]')?.click();
        expect(scrollTo).toHaveBeenCalledTimes(2);
        measurePopover = false;

        handle.inspectElement(citeLink, true);
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-jump"]')?.click();
        root.querySelector<HTMLButtonElement>('.fr-paper-return-dismiss')?.click();
        expect(root.querySelector('[data-testid="arxiv-return-jump"]')).toBeNull();

        // 点击缩写节点 -> 展示全称 + 高亮同词 + 复制（含剪贴板失败兜底）
        abbrNode.dispatchEvent(new win.Event('click', {bubbles: true, cancelable: true}));
        expect(root.querySelector('[data-fr-paper-popover]')?.getAttribute('data-entity-kind')).toBe('acronym');
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-copy"]')?.click();
        expect(writeText).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1600);

        // 点击数学符号 -> 优雅可读标题 θₜ + 图钉切换 + 高亮全文 MathML 同符号 -> 取消高亮 -> 第二次复制触发 catch -> Esc 关闭
        mathNode.dispatchEvent(new win.Event('click', {bubbles: true, cancelable: true}));
        expect(root.querySelector('[data-fr-paper-popover]')?.getAttribute('data-entity-kind')).toBe('symbol');
        expect(root.querySelector('.fr-paper-entity-label.is-math')?.textContent).toBe('θₜ');
        expect(root.querySelectorAll('.fr-paper-chip')).toHaveLength(2);
        const pinBtn = root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-pin"]')!;
        expect(pinBtn.getAttribute('aria-pressed')).toBe('true');
        pinBtn.click();
        expect(root.querySelector('[data-testid="arxiv-popover-pin"]')?.getAttribute('aria-pressed')).toBe('false');
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-pin"]')!.click();
        expect(root.querySelector('[data-testid="arxiv-popover-pin"]')?.getAttribute('aria-pressed')).toBe('true');
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-highlight"]')?.click();
        expect(registry.has(PAPER_SYMBOL_HIGHLIGHT_NAME)).toBe(true);
        expect(root.querySelector('.fr-paper-count-pill')?.textContent).toBe('(2)');
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-highlight"]')?.click();
        expect(registry.has(PAPER_SYMBOL_HIGHLIGHT_NAME)).toBe(false);
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-copy"]')?.click();
        expect(writeText).toHaveBeenCalledTimes(2);

        document.dispatchEvent(Object.assign(new win.Event('keydown'), {key: 'Escape'}));
        expect(root.querySelector('[data-fr-paper-popover]')).toBeNull();

        // 关闭按钮交互 & 未知元素返回 false
        handle.inspectElement(mathNode, true);
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-close"]')?.click();
        expect(root.querySelector('[data-fr-paper-popover]')).toBeNull();
        expect(handle.inspectElement(document.body)).toBe(false);

        // 双击或存在非折叠选区时点击实体不误钉住悬浮卡且不拦截默认事件
        const dblEvent = new win.Event('click', {bubbles: true, cancelable: true});
        Object.assign(dblEvent, {detail: 2});
        citeLink.dispatchEvent(dblEvent);
        expect(dblEvent.defaultPrevented).toBe(false);
        expect(root.querySelector('[data-fr-paper-popover]')).toBeNull();

        let selectionCollapsed = false;
        Object.assign(win, {getSelection: () => ({isCollapsed: selectionCollapsed})});
        const selectedClick = new win.Event('click', {bubbles: true, cancelable: true});
        Object.assign(selectedClick, {detail: 1});
        citeLink.dispatchEvent(selectedClick);
        expect(selectedClick.defaultPrevented).toBe(false);
        expect(root.querySelector('[data-fr-paper-popover]')).toBeNull();

        selectionCollapsed = true;
        const cleanClick = new win.Event('click', {bubbles: true, cancelable: true});
        Object.assign(cleanClick, {detail: 1});
        citeLink.dispatchEvent(cleanClick);
        expect(cleanClick.defaultPrevented).toBe(true);
        expect(root.querySelector('[data-fr-paper-popover]')).not.toBeNull();
        root.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-close"]')?.click();
        delete (win as {getSelection?: unknown}).getSelection;

        // Abort 彻底清理宿主节点、属性与高亮（幂等）
        controller.abort();
        handle.dispose();
        expect(document.querySelector('[data-fluentread-arxiv-paper-overlay]')).toBeNull();
        expect(citeLink.hasAttribute('data-fr-paper-entity-id')).toBe(false);
        expect(handle.inspectElement(mathNode)).toBe(false);
    });

    it('handles light host page, non-rgb computed style, and lazy mount via mountPaperReading', async () => {
        const {document, window: win} = parseHTML(SAMPLE_ARXIV_HTML);
        Object.assign(win, {getComputedStyle: () => ({color: 'inherit'})});
        const controller = new AbortController();
        mountPaperReading(document as unknown as Document, ARXIV_HTML_URL, controller.signal, {
            bilingualLabel: 'Bilingual',
            pdfLabel: 'PDF',
            uiLanguage: 'zh-CN',
            openPdf: async () => true,
            onPdfOpenFailed: vi.fn(),
            startBilingual: vi.fn(),
        });
        await vi.dynamicImportSettled();
        const host = document.querySelector('[data-fluentread-arxiv-paper-overlay]');
        expect(host).not.toBeNull();
        expect(host?.getAttribute('data-theme')).toBeNull();
        // 无 getComputedStyle、默认视口尺寸回退、scrollY=0 与无 clipboard 路径
        const {document: docNoStyle, window: winNoStyle} = parseHTML(SAMPLE_ARXIV_HTML);
        Object.assign(winNoStyle, {getComputedStyle: undefined, innerWidth: 0, innerHeight: 0, scrollY: 0, scrollTo: vi.fn()});
        vi.stubGlobal('navigator', {});
        const ctrlNoStyle = new AbortController();
        const noStyleHandle = mountArxivHtmlPaperOverlay(docNoStyle as unknown as Document, ARXIV_HTML_URL, ctrlNoStyle.signal)!;
        const noStyleCite = docNoStyle.querySelector<HTMLAnchorElement>('a[href="#bib.bib1"]')!;
        const noStyleBib = docNoStyle.getElementById('bib.bib1')!;
        noStyleBib.scrollIntoView = vi.fn();
        noStyleHandle.inspectElement(noStyleCite, true);
        const noStyleHost = docNoStyle.querySelector('[data-fluentread-arxiv-paper-overlay]')!;
        const noStyleRoot = noStyleHost.shadowRoot ?? noStyleHost;
        noStyleRoot.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-copy"]')!.click();
        noStyleRoot.querySelector<HTMLButtonElement>('[data-testid="arxiv-popover-jump"]')!.click();
        ctrlNoStyle.abort();

        controller.abort();
        expect(document.querySelector('[data-fluentread-arxiv-paper-overlay]')).toBeNull();
    });
});
