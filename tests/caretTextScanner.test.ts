import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    collectOpenShadowRoots,
    computeZoomScale,
    scanTextAtPoint,
} from '@/src/features/selection-translation/domain/caretTextScanner';

interface RectBox {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

function makeRange(doc: Document, rectMap: (start: number, end: number) => RectBox[]): () => Range {
    return () => {
        let startContainer: Node = doc.body;
        let startOffset = 0;
        let endContainer: Node = doc.body;
        let endOffset = 0;
        return {
            get startContainer() { return startContainer; },
            get startOffset() { return startOffset; },
            get endContainer() { return endContainer; },
            get endOffset() { return endOffset; },
            setStart(node: Node, offset: number) { startContainer = node; startOffset = offset; },
            setEnd(node: Node, offset: number) { endContainer = node; endOffset = offset; },
            getClientRects() {
                return rectMap(startOffset, endOffset) as unknown as DOMRectList;
            },
        } as unknown as Range;
    };
}

function createDoc(html: string) {
    const {document, window} = parseHTML(html);
    Object.defineProperty(document, 'defaultView', {value: window, configurable: true});
    return {document, window};
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('caretTextScanner', () => {
    it('拒绝非有限坐标并处理缺失 caret API 的文档', () => {
        const {document} = createDoc('<html><body><p>Hello</p></body></html>');
        expect(scanTextAtPoint(document, Number.NaN, 10)).toBeNull();
        expect(scanTextAtPoint(document, 10, Number.POSITIVE_INFINITY)).toBeNull();
        expect(scanTextAtPoint(document, 10, 10)).toBeNull();
    });

    it('通过 caretPositionFromPoint({shadowRoots}) 递归发现开放 ShadowRoot 并尊重上限', () => {
        const {document} = createDoc('<html><body><div id="host"></div></body></html>');
        const host = document.getElementById('host')!;
        const sr1 = host.attachShadow({mode: 'open'});
        sr1.innerHTML = '<div id="inner"></div>';
        const inner = sr1.querySelector('#inner')!;
        const sr2 = inner.attachShadow({mode: 'open'});
        sr2.innerHTML = '<p>don\'t stop</p>';
        const textNode = sr2.querySelector('p')!.firstChild as Text;

        expect(collectOpenShadowRoots(host)).toEqual([sr1, sr2]);
        expect(collectOpenShadowRoots(host, 1)).toEqual([sr1]);
        expect(collectOpenShadowRoots(sr1)).toEqual([sr2]);

        const caretSpy = vi.fn((_x: number, _y: number, opts?: {shadowRoots?: ShadowRoot[]}) => {
            if (!opts?.shadowRoots?.length) return {offsetNode: host, offset: 0};
            return {offsetNode: textNode, offset: 2};
        });
        (document as any).caretPositionFromPoint = caretSpy;
        document.createRange = makeRange(document, (s) => [{left: s * 10, top: 0, right: (s + 1) * 10, bottom: 20}]);

        const scan = scanTextAtPoint(document, 25, 10);
        expect(scan?.word).toBe("don't");
        expect(scan?.script).toBe('space');
        expect(caretSpy).toHaveBeenCalledWith(25, 10, {shadowRoots: [sr1, sr2]});
    });

    it('caretPositionFromPoint 抛异常或返回空节点时回退 caretRangeFromPoint，并处理回退异常', () => {
        const {document} = createDoc('<html><body><p id="p">co-op world</p></body></html>');
        const textNode = document.getElementById('p')!.firstChild as Text;
        document.createRange = makeRange(document, (s) => [{left: s * 10, top: 0, right: (s + 1) * 10, bottom: 20}]);

        (document as any).caretPositionFromPoint = vi.fn(() => { throw new Error('insecure'); });
        (document as any).caretRangeFromPoint = vi.fn(() => ({startContainer: textNode, startOffset: 5}));
        // offset 5 是空格，前一个字符 offset 4 是 'p'（命中回退字符检查）
        const hit = scanTextAtPoint(document, 45, 10);
        expect(hit?.word).toBe('co-op');

        (document as any).caretPositionFromPoint = vi.fn(() => ({offsetNode: null, offset: 0}));
        (document as any).caretRangeFromPoint = vi.fn(() => { throw new Error('boom'); });
        expect(scanTextAtPoint(document, 45, 10)).toBeNull();
    });

    it('穿透透明遮罩层（opacity:0 / visibility:hidden / 无文本透明背景）并在 finally 始终还原行内样式', () => {
        const {document, window} = createDoc(
            '<html><body><div id="cover1" style="color: red"></div><div id="cover2"></div><div id="cover3"></div><div id="opaque"></div><p id="p">target</p></body></html>',
        );
        const cover1 = document.getElementById('cover1')!;
        const cover2 = document.getElementById('cover2')!;
        const cover3 = document.getElementById('cover3')!;
        const opaque = document.getElementById('opaque')!;
        const textNode = document.getElementById('p')!.firstChild as Text;
        document.createRange = makeRange(document, (s) => [{left: s * 10, top: 0, right: (s + 1) * 10, bottom: 20}]);

        (window as any).getComputedStyle = (el: Element) => {
            if (el === cover1) return {opacity: '0', visibility: 'visible', backgroundImage: 'none', backgroundColor: 'rgb(0, 0, 0)', getPropertyValue: () => ''};
            if (el === cover2) return {opacity: '1', visibility: 'hidden', backgroundImage: 'none', backgroundColor: 'rgb(0, 0, 0)', getPropertyValue: () => ''};
            if (el === cover3 || el === coverWithEmptyText) return {opacity: '1', visibility: 'visible', backgroundImage: 'none', backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => ''};
            return {opacity: '1', visibility: 'visible', backgroundImage: 'none', backgroundColor: 'rgb(255, 255, 255)', getPropertyValue: () => ''};
        };

        // cover1/cover2/cover3 均需穿透，且含重复项、body、无 style 节点与含文本子节点的透明容器
        const coverWithEmptyText = document.createElement('div');
        const emptyText = document.createTextNode('');
        Object.defineProperty(emptyText, 'nodeValue', {value: null, configurable: true});
        coverWithEmptyText.appendChild(emptyText);
        document.body.appendChild(coverWithEmptyText);
        cover3.appendChild(document.createElement('span'));
        const plainNode = {tagName: 'SVG'} as unknown as Element;
        (document as any).elementsFromPoint = () => [document.body, document.documentElement, plainNode, cover1, cover1, cover2, cover3, coverWithEmptyText, opaque];

        let attempts = 0;
        (document as any).caretPositionFromPoint = () => {
            attempts += 1;
            if (attempts <= 3) return {offsetNode: cover1, offset: 0};
            return {offsetNode: textNode, offset: 1};
        };

        const scan = scanTextAtPoint(document, 15, 10);
        expect(scan?.word).toBe('target');
        expect(cover1.style.getPropertyValue('color')).toBe('red');
        expect(cover1.style.getPropertyValue('pointer-events') || '').toBe('');
        expect(cover2.hasAttribute('style')).toBe(false);
        expect(cover3.hasAttribute('style')).toBe(false);

        // 穿透上限与无更多可穿透层时返回 null 且不泄露样式
        (document as any).caretPositionFromPoint = () => null;
        expect(scanTextAtPoint(document, 15, 10)).toBeNull();
        expect(cover1.style.getPropertyValue('color')).toBe('red');
        expect(cover1.style.getPropertyValue('pointer-events') || '').toBe('');
        expect(cover2.hasAttribute('style')).toBe(false);

        // 超过 MAX_PIERCED_LAYERS 层透明遮罩后停止穿透
        const manyCovers = Array.from({length: 10}, () => {
            const d = document.createElement('div');
            document.body.appendChild(d);
            return d;
        });
        (window as unknown as {getComputedStyle: () => unknown}).getComputedStyle = () => ({opacity: '0', visibility: 'visible', backgroundImage: 'none', backgroundColor: 'transparent', getPropertyValue: () => ''});
        (document as any).elementsFromPoint = () => manyCovers;
        expect(scanTextAtPoint(document, 15, 10)).toBeNull();
        expect(manyCovers.every(el => !el.hasAttribute('style'))).toBe(true);

        // elementsFromPoint 抛异常或缺少 defaultView 时安全返回 null
        (document as any).elementsFromPoint = () => { throw new Error('blocked'); };
        expect(scanTextAtPoint(document, 15, 10)).toBeNull();

        (document as any).elementsFromPoint = () => [cover1];
        Object.defineProperty(document, 'defaultView', {value: null, configurable: true});
        expect(scanTextAtPoint(document, 15, 10)).toBeNull();
    });

    it('跳过 <rt>、非正文元素、可编辑区、标点与矩形外坐标', () => {
        const {document} = createDoc('<html><body><ruby>漢<rt id="rt">かん</rt></ruby><div id="ed">edit</div><p id="punct">!!!</p></body></html>');
        const rtText = document.getElementById('rt')!.firstChild as Text;
        const edEl = document.getElementById('ed')!;
        Object.defineProperty(edEl, 'isContentEditable', {value: true});
        const edText = edEl.firstChild as Text;
        const punctText = document.getElementById('punct')!.firstChild as Text;
        document.createRange = makeRange(document, (s) => [{left: s * 10, top: 0, right: (s + 1) * 10, bottom: 20}]);

        (document as any).caretPositionFromPoint = () => ({offsetNode: rtText, offset: 0});
        expect(scanTextAtPoint(document, 5, 10)).toBeNull();

        (document as any).caretPositionFromPoint = () => ({offsetNode: edText, offset: 0});
        expect(scanTextAtPoint(document, 5, 10)).toBeNull();

        (document as any).caretPositionFromPoint = () => ({offsetNode: punctText, offset: 1});
        expect(scanTextAtPoint(document, 15, 10)).toBeNull();

        // 命中坐标不在任何字符矩形内，且覆盖 caretOffset=0 与 detached zoom 节点边界
        (document as any).caretPositionFromPoint = () => ({offsetNode: punctText, offset: 0});
        expect(scanTextAtPoint(document, 999, 999)).toBeNull();
        expect(computeZoomScale(document.createTextNode('detached'), document)).toBe(1);
    });

    it('正确归一化跨 ShadowRoot 的 CSS zoom 缩放并处理 CJK 分词、代理对和缺失 Segmenter 回退', () => {
        const {document, window} = createDoc('<html><body><div id="outer"><div id="host"></div></div></body></html>');
        const zoomStyle: Record<string, string> = {zoom: '1'};
        Object.defineProperty(document.documentElement, 'style', {configurable: true, value: zoomStyle});
        const outer = document.getElementById('outer')!;
        const host = document.getElementById('host')!;
        const sr = host.attachShadow({mode: 'open'});
        sr.innerHTML = '<span id="s">日本語のテスト\u{20000}</span>';
        const span = sr.querySelector('#s')!;
        const textNode = span.firstChild as Text;

        (window as any).getComputedStyle = (el: Element) => ({
            getPropertyValue(prop: string) {
                if (prop !== 'zoom') return '';
                if (el === outer) return '2';
                if (el === host) return '1.5';
                if (el === span) return 'invalid';
                return '';
            },
        });
        expect(computeZoomScale(textNode, document)).toBe(3);
        expect(computeZoomScale(document.createTextNode('detached'), document)).toBe(1);

        document.createRange = makeRange(document, (s) => [{left: s * 10, top: 0, right: (s + 1) * 10, bottom: 20}]);
        (document as any).caretPositionFromPoint = (_x: number, _y: number, opts?: {shadowRoots?: ShadowRoot[]}) =>
            opts?.shadowRoots?.length ? {offsetNode: textNode, offset: 1} : {offsetNode: host, offset: 0};

        // 视口坐标 45 / zoom 3 = 15 -> 落在字符 1 的 [10, 20)
        const cjk = scanTextAtPoint(document, 45, 15);
        expect(cjk?.script).toBe('cjk');
        expect(cjk?.word.length).toBeGreaterThanOrEqual(1);

        // 命中高代理对低位下标（UTF-16 偏移指向代理对后半段）
        const lowSurrogateOffset = textNode.data.length - 1;
        (document as any).caretPositionFromPoint = () => ({offsetNode: textNode, offset: lowSurrogateOffset});
        const extB = scanTextAtPoint(document, (lowSurrogateOffset - 1) * 30 + 15, 15);
        expect(extB?.word).toBe('\u{20000}');

        // Intl.Segmenter 返回非词片段时退化单字
        const originalSegmenter = Intl.Segmenter;
        (Intl as any).Segmenter = class {
            segment() { return {containing: () => ({index: 0, segment: '日', isWordLike: false})}; }
        };
        (document as any).caretPositionFromPoint = () => ({offsetNode: textNode, offset: 0});
        expect(scanTextAtPoint(document, 15, 15)?.word).toBe('日');

        // 缺少 Intl.Segmenter 时退化单字
        (Intl as any).Segmenter = undefined;
        expect(scanTextAtPoint(document, 15, 15)?.word).toBe('日');
        (Intl as any).Segmenter = originalSegmenter;

        // 无 zoom 支持时 scale 恒为 1
        delete (document.documentElement.style as any).zoom;
        expect(computeZoomScale(textNode, document)).toBe(1);
    });

    it('带自有文本的透明元素不会被误判为透明遮罩穿透', () => {
        const {document, window} = createDoc('<html><body><div id="text-overlay">own label</div></body></html>');
        const overlay = document.getElementById('text-overlay')!;
        (window as unknown as {getComputedStyle: () => unknown}).getComputedStyle = () => ({
            opacity: '1',
            visibility: 'visible',
            backgroundImage: 'none',
            backgroundColor: 'rgba(0, 0, 0, 0)',
        });
        (document as any).elementsFromPoint = () => [overlay];
        (document as any).caretPositionFromPoint = () => null;
        expect(scanTextAtPoint(document, 10, 10)).toBeNull();
        expect(overlay.getAttribute('style')).toBeNull();
    });

    it('覆盖无 createTreeWalker 回退、超过最大透明穿透层数、以及无优先级的内联 pointer-events 恢复', () => {
        const {document, window} = createDoc('<html><body><div id="l1"></div><div id="l2"></div><div id="l3"></div><div id="l4"></div><div id="l5"></div><div id="l6"></div><div id="host"></div></body></html>');
        const host = document.getElementById('host')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p>shadow</p>';
        Object.defineProperty(document, 'createTreeWalker', {configurable: true, value: undefined});
        (window as unknown as {getComputedStyle: () => unknown}).getComputedStyle = () => ({
            opacity: '1',
            visibility: 'visible',
            backgroundImage: 'none',
            backgroundColor: 'rgba(0, 0, 0, 0)',
        });
        const layers = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'].map((id) => document.getElementById(id)!);
        // 缺少 getPropertyPriority 且已有普通 pointer-events 值时应原样恢复
        layers[0].style.setProperty('pointer-events', 'auto');
        Object.defineProperty(layers[0].style, 'getPropertyPriority', {configurable: true, value: undefined});
        (document as unknown as {elementsFromPoint: () => Element[]}).elementsFromPoint = () => [...layers, host];
        (document as unknown as {caretPositionFromPoint: (_x: number, _y: number, opts?: {shadowRoots?: ShadowRoot[]}) => unknown}).caretPositionFromPoint = (_x: number, _y: number, opts?: {shadowRoots?: ShadowRoot[]}) =>
            opts?.shadowRoots?.length ? null : {offsetNode: host, offset: 0};
        expect(scanTextAtPoint(document, 10, 10)).toBeNull();
        expect(layers[0].style.getPropertyValue('pointer-events')).toBe('auto');
        expect(layers[1].getAttribute('style')).toBeNull();

        // 限制 collectOpenShadowRoots 的扫描上限（构造 > 160 个元素）
        const big = createDoc('<html><body><div id="root"></div></body></html>');
        const root = big.document.getElementById('root')!;
        for (let i = 0; i < 6; i += 1) {
            const h = big.document.createElement('div');
            const sr = h.attachShadow({mode: 'open'});
            sr.appendChild(big.document.createElement('span'));
            root.appendChild(h);
        }
        (big.document as unknown as {caretPositionFromPoint: () => unknown}).caretPositionFromPoint = () => ({offsetNode: root, offset: 0});
        expect(scanTextAtPoint(big.document, 10, 10)).toBeNull();

        // 覆盖无 ownerDocument 的 shadow 收集回退 + 已有 inline priority 恢复 + 空 style 属性保持
        const f3 = createDoc('<html><body><div id="cover"></div></body></html>');
        const cover = f3.document.getElementById('cover')!;
        (f3.window as unknown as {getComputedStyle: () => unknown}).getComputedStyle = () => ({
            opacity: '1',
            visibility: 'visible',
            backgroundImage: 'none',
            backgroundColor: 'rgba(0, 0, 0, 0)',
        });
        const setProp = vi.fn();
        const fakeStyle = {
            cssText: '',
            getPropertyValue: () => 'auto',
            getPropertyPriority: () => 'important',
            setProperty: setProp,
            removeProperty: vi.fn(),
        };
        Object.defineProperty(cover, 'style', {configurable: true, value: fakeStyle});
        (f3.document as unknown as {elementsFromPoint: () => Element[]}).elementsFromPoint = () => [cover];
        (f3.document as unknown as {caretPositionFromPoint: () => unknown}).caretPositionFromPoint = () => null;
        expect(scanTextAtPoint(f3.document, 10, 10)).toBeNull();
        expect(setProp).toHaveBeenCalledWith('pointer-events', 'auto', 'important');

        // 触发 MAX_SCAN_ELEMENTS 与 limit 截断 (caretTextScanner.ts:70,81)
        const manyShadow = createDoc('<html><body><div id="container"></div></body></html>');
        const container = manyShadow.document.getElementById('container')!;
        for (let i = 0; i < 40; i += 1) {
            const h = manyShadow.document.createElement('div');
            h.attachShadow({mode: 'open'}).appendChild(manyShadow.document.createElement('span'));
            container.appendChild(h);
        }
        (manyShadow.document as unknown as {caretPositionFromPoint: () => unknown}).caretPositionFromPoint = () => ({offsetNode: container, offset: 0});
        expect(scanTextAtPoint(manyShadow.document, 10, 10)).toBeNull();
        // 触发 MAX_SCAN_ELEMENTS (500) 截断 (caretTextScanner.ts:70)
        const hugeDoc = createDoc('<html><body><div id="huge"></div></body></html>');
        const huge = hugeDoc.document.getElementById('huge')!;
        for (let i = 0; i < 520; i += 1) huge.appendChild(hugeDoc.document.createElement('i'));
        const sh = hugeDoc.document.createElement('div');
        sh.attachShadow({mode: 'open'}).appendChild(hugeDoc.document.createElement('span'));
        huge.appendChild(sh);
        (hugeDoc.document as unknown as {caretPositionFromPoint: () => unknown}).caretPositionFromPoint = () => ({offsetNode: huge, offset: 0});
        expect(scanTextAtPoint(hugeDoc.document, 10, 10)).toBeNull();
    });
});
