import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@/src/services/config/store', () => ({
    config: {style: 0, to: 'zh-Hans', display: 0, on: true, matchSourceFont: false},
    subscribeConfig: () => () => undefined,
}));
vi.mock('@/src/core/config/catalog', () => ({options: {styles: []}}));

import {appendSingleTranslationSlots} from '@/src/features/full-page-translation/content/renderer';
import {
    cleanupSingleSlotCopy,
    registerSingleSlotCopyRoot,
} from '@/src/features/full-page-translation/content/singleSlotCopy';
import {readVisibleTranslationRoot} from '@/src/features/full-page-translation/content/visibleTranslation';

interface StyleMapEntry {
    display?: string;
    visibility?: string;
    userSelect?: string;
    whiteSpace?: string;
    fontFamily?: string;
}

function createEnv(html = '<html><head></head><body><main></main></body></html>') {
    const {document} = parseHTML(html);
    const rawView = document.defaultView as unknown as Record<string, unknown>;
    const styles = new WeakMap<Element, StyleMapEntry>();
    const setStyle = (el: Element, value: StyleMapEntry) => styles.set(el, value);
    const selectionState: {
        rangeCount: number;
        range: {commonAncestorContainer: Node} | null;
        composed: StaticRange[];
        calls: ShadowRoot[][];
    } = {
        rangeCount: 0,
        range: null,
        composed: [],
        calls: [],
    };
    const view: Record<string, unknown> = {
        Event: rawView.Event,
        getComputedStyle: (el: Element) => {
            const entry = styles.get(el) ?? {};
            return {
                display: entry.display ?? 'inline',
                visibility: entry.visibility ?? 'visible',
                userSelect: entry.userSelect ?? 'auto',
                whiteSpace: entry.whiteSpace ?? '',
                fontFamily: entry.fontFamily ?? 'Arial',
            };
        },
        getSelection: () => ({
            rangeCount: selectionState.rangeCount,
            getRangeAt: () => selectionState.range!,
            getComposedRanges: (opts?: {shadowRoots?: ShadowRoot[]}) => {
                selectionState.calls.push(opts?.shadowRoots ? [...opts.shadowRoots] : []);
                return selectionState.composed;
            },
        }),
    };
    Object.defineProperty(document, 'defaultView', {value: view, configurable: true});
    return {document, rawView, view, styles, setStyle, selectionState};
}

function stubGlobals(env: ReturnType<typeof createEnv>) {
    for (const name of ['Node', 'Element', 'HTMLElement', 'ShadowRoot']) {
        vi.stubGlobal(name, env.rawView[name]);
    }
    vi.stubGlobal('document', env.document);
    vi.stubGlobal('window', env.rawView);
}

function createClosedSlot(doc: Document, parent: Element, original: string, translated: string) {
    const origNode = doc.createTextNode(original);
    parent.appendChild(origNode);
    const host = doc.createElement('span');
    host.classList.add('fluent-read-single-slot');
    host.setAttribute('data-fr-translation-owned', 'true');
    const shadow = host.attachShadow({mode: 'closed'});
    const span = doc.createElement('span');
    span.classList.add('fluent-read-single-content');
    span.textContent = translated;
    shadow.appendChild(span);
    parent.insertBefore(host, origNode);
    host.appendChild(origNode);
    registerSingleSlotCopyRoot(host, shadow);
    return {host, shadow, origNode, translatedNode: span.firstChild as Text};
}

function dispatchCopy(
    doc: Document,
    target: EventTarget | null = doc.body,
    options: {
        defaultPrevented?: boolean;
        hasClipboardData?: boolean;
        composedPath?: () => EventTarget[];
    } = {},
) {
    let copiedText: string | undefined;
    const setData = vi.fn((type: string, value: string) => {
        if (type === 'text/plain') copiedText = value;
    });
    const event = new (doc.defaultView!.Event as typeof Event)('copy', {bubbles: true, cancelable: true});
    const nativePreventDefault = event.preventDefault.bind(event);
    const preventDefault = vi.fn(() => nativePreventDefault());
    Object.defineProperty(event, 'clipboardData', {
        value: options.hasClipboardData === false ? null : {setData},
        configurable: true,
    });
    if (options.defaultPrevented) nativePreventDefault();
    if (options.composedPath) {
        Object.defineProperty(event, 'composedPath', {value: options.composedPath, configurable: true});
    }
    Object.defineProperty(event, 'preventDefault', {
        value: preventDefault,
        configurable: true,
    });
    if (target && typeof (target as EventTarget).dispatchEvent === 'function' && (target as Node).isConnected) {
        (target as EventTarget).dispatchEvent(event);
    } else {
        doc.dispatchEvent(event);
    }
    return {event, preventDefault, setData, copiedText};
}

describe('singleSlotCopy 仅译文闭合 ShadowRoot 复制修复', () => {
    let env: ReturnType<typeof createEnv>;

    beforeEach(() => {
        env = createEnv();
        stubGlobals(env);
    });

    afterEach(() => {
        cleanupSingleSlotCopy();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    });

    it('单槽部分选区与完整选区均从闭合 ShadowRoot 提取译文且绝不读取隐藏原文', () => {
        const p = env.document.createElement('p');
        env.document.querySelector('main')!.appendChild(p);
        const slot = createClosedSlot(env.document, p, 'Original English', '你好世界翻译');

        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: slot.translatedNode};
        env.selectionState.composed = [{
            startContainer: slot.translatedNode,
            startOffset: 1,
            endContainer: slot.translatedNode,
            endOffset: 4,
            collapsed: false,
        } as StaticRange];
        const partial = dispatchCopy(env.document, slot.host);
        expect(partial.preventDefault).toHaveBeenCalledOnce();
        expect(partial.copiedText).toBe('好世界');

        env.selectionState.range = {commonAncestorContainer: slot.host};
        env.selectionState.composed = [{
            startContainer: slot.host,
            startOffset: 0,
            endContainer: slot.host,
            endOffset: 1,
            collapsed: false,
        } as StaticRange];
        const full = dispatchCopy(env.document, slot.host);
        expect(full.preventDefault).toHaveBeenCalledOnce();
        expect(full.copiedText).toBe('你好世界翻译');
        expect(slot.origNode.nodeValue).toBe('Original English');
    });

    it('多槽 Wikipedia 风格段落（含 b/a/sup.reference）即使 range 被截断至首槽也能复制全部译文', () => {
        const p = env.document.createElement('p');
        const bold = env.document.createElement('b');
        const link = env.document.createElement('a');
        link.setAttribute('href', 'https://example.test');
        const sup = env.document.createElement('sup');
        sup.className = 'reference';
        sup.textContent = '[1]';
        p.append(bold, link, sup);
        env.document.querySelector('main')!.appendChild(p);

        const s1 = createClosedSlot(env.document, p, 'First', '甲');
        p.insertBefore(s1.host, bold);
        const s2 = createClosedSlot(env.document, bold, 'Second', '乙');
        const s3 = createClosedSlot(env.document, link, 'Third', '丙');

        // 模拟 Chromium 将 getRangeAt(0) 截断到首槽内部的情况
        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: s1.translatedNode};
        env.selectionState.composed = [{
            startContainer: s1.translatedNode,
            startOffset: 0,
            endContainer: s3.translatedNode,
            endOffset: 1,
            collapsed: false,
        } as StaticRange];

        const result = dispatchCopy(env.document, s1.host);
        expect(env.selectionState.calls[0]).toEqual(expect.arrayContaining([s1.shadow, s2.shadow, s3.shadow]));
        expect(result.copiedText).toBe('甲乙丙');
        expect(result.preventDefault).toHaveBeenCalledOnce();

        // 延伸至上标引用
        env.selectionState.range = {commonAncestorContainer: p};
        env.selectionState.composed = [{
            startContainer: s1.translatedNode,
            startOffset: 0,
            endContainer: sup.firstChild as Text,
            endOffset: 3,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).copiedText).toBe('甲乙丙[1]');
    });

    it('支持轻 DOM + 双语块 + 仅译文槽混排、块级分隔、br 以及无首尾空行', () => {
        const container = env.document.createElement('section');
        const p1 = env.document.createElement('p');
        const leadingBr = env.document.createElement('br');
        p1.appendChild(leadingBr);
        const light = env.document.createTextNode('  Hello   world  ');
        p1.appendChild(light);
        const innerBr = env.document.createElement('br');
        p1.appendChild(innerBr);
        createClosedSlot(env.document, p1, 'Alpha', '  第一句 ');
        const trailingBr = env.document.createElement('br');
        p1.appendChild(trailingBr);

        const bilingual = env.document.createElement('span');
        bilingual.className = 'fluent-read-bilingual-content';
        bilingual.setAttribute('data-fr-personal-correction', 'true');
        bilingual.setAttribute('data-fr-personal-correction-label', '个人校订');
        bilingual.textContent = '双语译文';
        p1.appendChild(bilingual);

        const emptyDiv = env.document.createElement('div');
        const spacer = env.document.createTextNode('   \n  ');
        const flexBox = env.document.createElement('span');
        env.setStyle(flexBox, {display: 'flex'});
        createClosedSlot(env.document, flexBox, 'Beta', '第二块');

        container.append(p1, emptyDiv, spacer, flexBox);
        env.document.querySelector('main')!.appendChild(container);

        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: container};
        env.selectionState.composed = [{
            startContainer: container,
            startOffset: 0,
            endContainer: container,
            endOffset: container.childNodes.length,
            collapsed: false,
        } as StaticRange];

        const result = dispatchCopy(env.document, container);
        expect(result.copiedText).toBe('Hello world\n第一句\n双语译文\n第二块');
        expect(result.copiedText).not.toContain('个人校订');
        expect(result.copiedText).not.toContain('Alpha');
        expect(result.copiedText).not.toContain('Beta');

        // 显式连续两个 <br> 保留空行，且选区起点之前的 <br> 不产生换行
        const doubleBr = env.document.createElement('p');
        doubleBr.appendChild(env.document.createElement('br'));
        const db1 = createClosedSlot(env.document, doubleBr, 'X', '上');
        doubleBr.append(env.document.createElement('br'), env.document.createElement('br'));
        const db2 = createClosedSlot(env.document, doubleBr, 'Y', '下');
        env.document.querySelector('main')!.appendChild(doubleBr);
        env.selectionState.range = {commonAncestorContainer: doubleBr};
        env.selectionState.composed = [{
            startContainer: db1.translatedNode,
            startOffset: 0,
            endContainer: db2.translatedNode,
            endOffset: 1,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, doubleBr).copiedText).toBe('上\n\n下');
    });

    it('跳过 script/style/noscript/template/title 及 display:none、visibility:hidden、user-select:none', () => {
        const p = env.document.createElement('p');
        const s1 = createClosedSlot(env.document, p, 'A', '前文');
        const script = env.document.createElement('script');
        script.textContent = 'alert(1)';
        const style = env.document.createElement('style');
        style.textContent = '.a{}';
        const noscript = env.document.createElement('noscript');
        noscript.textContent = 'nojs';
        const template = env.document.createElement('template');
        template.textContent = 'tpl';
        const title = env.document.createElement('title');
        title.textContent = 'ttl';
        const hiddenDisplay = env.document.createElement('span');
        hiddenDisplay.textContent = 'hidden';
        env.setStyle(hiddenDisplay, {display: 'none'});
        const hiddenVis = env.document.createElement('span');
        hiddenVis.textContent = 'invisible';
        env.setStyle(hiddenVis, {visibility: 'hidden'});
        const editBtn = env.document.createElement('span');
        editBtn.className = 'mw-editsection';
        editBtn.textContent = '[edit]';
        env.setStyle(editBtn, {userSelect: 'none'});
        const s2 = createClosedSlot(env.document, p, 'B', '后文');
        p.append(script, style, noscript, template, title, hiddenDisplay, hiddenVis, editBtn, s2.host);
        env.document.querySelector('main')!.appendChild(p);

        // 当 getComputedStyle 不可用时，仍跳过脚本标签且保留可见元素
        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: p};
        env.selectionState.composed = [{
            startContainer: s1.translatedNode,
            startOffset: 0,
            endContainer: s2.translatedNode,
            endOffset: 2,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).copiedText).toBe('前文后文');

        const savedGetter = env.view.getComputedStyle;
        env.view.getComputedStyle = undefined;
        try {
            expect(dispatchCopy(env.document, p).copiedText).toBe('前文hiddeninvisible[edit]后文');
        } finally {
            env.view.getComputedStyle = savedGetter;
        }
    });

    it('按 white-space 规则处理 pre / pre-wrap / break-spaces / pre-line / normal 空白', () => {
        const main = env.document.querySelector('main')!;
        const pre = env.document.createElement('pre');
        env.setStyle(pre, {whiteSpace: 'pre'});
        const sPre = createClosedSlot(env.document, pre, 'raw', '  a\n  b  ');
        main.appendChild(pre);

        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: pre};
        env.selectionState.composed = [{
            startContainer: sPre.translatedNode,
            startOffset: 0,
            endContainer: sPre.translatedNode,
            endOffset: sPre.translatedNode.nodeValue!.length,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, pre).copiedText).toBe('  a\n  b  ');

        const preLine = env.document.createElement('div');
        env.setStyle(preLine, {whiteSpace: 'pre-line'});
        const sLine = createClosedSlot(env.document, preLine, 'raw', 'a   \t  b\nc   d');
        main.appendChild(preLine);
        env.selectionState.range = {commonAncestorContainer: preLine};
        env.selectionState.composed = [{
            startContainer: sLine.translatedNode,
            startOffset: 0,
            endContainer: sLine.translatedNode,
            endOffset: sLine.translatedNode.nodeValue!.length,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, preLine).copiedText).toBe('a b\nc d');

        const wrap = env.document.createElement('div');
        env.setStyle(wrap, {whiteSpace: 'pre-wrap'});
        const sWrap = createClosedSlot(env.document, wrap, 'raw', 'x  y');
        main.appendChild(wrap);
        env.selectionState.range = {commonAncestorContainer: wrap};
        env.selectionState.composed = [{
            startContainer: sWrap.translatedNode,
            startOffset: 0,
            endContainer: sWrap.translatedNode,
            endOffset: 4,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, wrap).copiedText).toBe('x  y');

        // 选区父容器高于 <pre> 时，visit 下钻并继承子元素 white-space: pre
        const wrapper = env.document.createElement('section');
        const nestedPre = env.document.createElement('pre');
        env.setStyle(nestedPre, {whiteSpace: 'pre'});
        createClosedSlot(env.document, nestedPre, 'raw', '  m\n  n  ');
        wrapper.appendChild(nestedPre);
        main.appendChild(wrapper);
        env.selectionState.range = {commonAncestorContainer: wrapper};
        env.selectionState.composed = [{
            startContainer: wrapper,
            startOffset: 0,
            endContainer: wrapper,
            endOffset: 1,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, wrapper).copiedText).toBe('  m\n  n  ');
    });

    it('支持开放 ShadowRoot（含嵌套开放根）与 <slot> 投影和后备内容', () => {
        const main = env.document.querySelector('main')!;
        const outerHost = env.document.createElement('outer-widget');
        const outerRoot = outerHost.attachShadow({mode: 'open'});
        const innerHost = env.document.createElement('inner-widget');
        const innerRoot = innerHost.attachShadow({mode: 'open'});
        outerRoot.appendChild(innerHost);
        main.appendChild(outerHost);

        const sInner = createClosedSlot(env.document, innerRoot as unknown as Element, 'Inner', '内层译文');
        const slotWithAssigned = env.document.createElement('slot');
        const assignedText = env.document.createTextNode('投影');
        Object.defineProperty(assignedText, 'assignedSlot', {value: slotWithAssigned, configurable: true});
        Object.defineProperty(slotWithAssigned, 'assignedNodes', {
            value: () => [assignedText],
            configurable: true,
        });
        const slotFallback = env.document.createElement('slot');
        Object.defineProperty(slotFallback, 'assignedNodes', {
            value: () => [],
            configurable: true,
        });
        slotFallback.appendChild(env.document.createTextNode('后备'));
        innerRoot.append(slotWithAssigned, slotFallback);

        // 从轻 DOM <main> 跨越嵌套开放根（含前置轻 DOM 文本以触发 el.shadowRoot 下钻）
        const leadText = env.document.createTextNode('前导');
        main.insertBefore(leadText, outerHost);
        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: main};
        env.selectionState.composed = [{
            startContainer: leadText,
            startOffset: 0,
            endContainer: slotFallback.firstChild as Text,
            endOffset: 2,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, main).copiedText).toBe('前导内层译文投影后备');

        // 选区公共祖先为外层开放根内的 Text 节点（无 querySelectorAll），触发 ancestorReachesOpenRoot 命中 hostRoot/root
        const outerNote = env.document.createTextNode('外层');
        outerRoot.insertBefore(outerNote, innerHost);
        env.selectionState.range = {commonAncestorContainer: outerNote};
        env.selectionState.composed = [{
            startContainer: outerNote,
            startOffset: 0,
            endContainer: sInner.translatedNode,
            endOffset: 4,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, outerHost).copiedText).toBe('外层内层译文');

        // 选区落在内层开放根内的 Text 节点（linkedom 不跨 ShadowRoot 冒泡，从轻 DOM 宿主派发）
        const innerNote = env.document.createTextNode('内层文本');
        innerRoot.insertBefore(innerNote, sInner.host);
        env.selectionState.range = {commonAncestorContainer: innerNote};
        env.selectionState.composed = [{
            startContainer: innerNote,
            startOffset: 0,
            endContainer: slotFallback.firstChild as Text,
            endOffset: 2,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, outerHost).copiedText).toBe('内层文本内层译文投影后备');

        // 选区落在外层开放根内，仍能到达内层开放根
        env.selectionState.range = {commonAncestorContainer: outerRoot};
        env.selectionState.composed = [{
            startContainer: sInner.translatedNode,
            startOffset: 0,
            endContainer: slotFallback.firstChild as Text,
            endOffset: 2,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, outerHost).copiedText).toBe('内层译文投影后备');

        // 开放根内仅存在未登记的伪单槽时，slotRoots.has(el) 为 false 不误接管
        const fakeOpenHost = env.document.createElement('fake-open');
        const fakeOpenRoot = fakeOpenHost.attachShadow({mode: 'open'});
        const fakeOpenNote = env.document.createTextNode('fake');
        const fakeOpenSlot = env.document.createElement('span');
        fakeOpenSlot.className = 'fluent-read-single-slot';
        fakeOpenSlot.setAttribute('data-fr-translation-owned', 'true');
        fakeOpenRoot.append(fakeOpenNote, fakeOpenSlot);
        main.appendChild(fakeOpenHost);
        const realInsideFake = createClosedSlot(env.document, fakeOpenRoot as unknown as Element, 'Real', '真');
        realInsideFake.host.remove();
        env.selectionState.range = {commonAncestorContainer: fakeOpenNote};
        env.selectionState.composed = [{
            startContainer: fakeOpenNote,
            startOffset: 0,
            endContainer: fakeOpenNote,
            endOffset: 2,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, fakeOpenHost).preventDefault).not.toHaveBeenCalled();
        fakeOpenHost.remove();

        // 选区从投影节点到同级文本，校验 findFlatCommonAncestor 走 assignedSlot
        env.selectionState.range = {commonAncestorContainer: main};
        env.selectionState.composed = [{
            startContainer: assignedText,
            startOffset: 0,
            endContainer: slotFallback.firstChild as Text,
            endOffset: 2,
            collapsed: false,
        } as StaticRange];
        const projectedOnly = dispatchCopy(env.document, main);
        expect(projectedOnly.preventDefault).not.toHaveBeenCalled();

        // 无关兄弟节点在轻 DOM 下不触发开放根扫描
        const unrelated = env.document.createElement('p');
        unrelated.textContent = 'Unrelated';
        main.appendChild(unrelated);
        env.selectionState.range = {commonAncestorContainer: unrelated};
        env.selectionState.calls = [];
        const skip = dispatchCopy(env.document, unrelated);
        expect(skip.preventDefault).not.toHaveBeenCalled();
        expect(env.selectionState.calls).toHaveLength(0);

        // 断开开放根宿主时会在下次 copy 自动清理弱引用
        outerHost.remove();
        env.selectionState.range = {commonAncestorContainer: main};
        expect(dispatchCopy(env.document, main).preventDefault).not.toHaveBeenCalled();
    });

    it('宿主自有闭合 ShadowRoot 内登记单槽时停在非开放边界且支持通过 composedPath 识别', () => {
        const main = env.document.querySelector('main')!;
        const closedHost = env.document.createElement('closed-widget');
        const closedRoot = closedHost.attachShadow({mode: 'closed'});
        main.appendChild(closedHost);
        const slot = createClosedSlot(env.document, closedRoot as unknown as Element, 'Hidden', '闭合中');

        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: env.document.createTextNode('outside')};
        env.selectionState.composed = [{
            startContainer: slot.translatedNode,
            startOffset: 0,
            endContainer: slot.translatedNode,
            endOffset: 3,
            collapsed: false,
        } as StaticRange];
        const hit = dispatchCopy(env.document, closedHost, {
            composedPath: () => [slot.host, closedRoot, closedHost, main],
        });
        expect(hit.copiedText).toBe('闭合中');

        // 未命中槽的 composedPath 及无 composedPath 属性的事件直接放行
        const miss = dispatchCopy(env.document, main, {
            composedPath: () => [main],
        });
        expect(miss.preventDefault).not.toHaveBeenCalled();

        const noComposedEvent = new (env.document.defaultView!.Event as typeof Event)('copy', {bubbles: true, cancelable: true});
        Object.defineProperty(noComposedEvent, 'clipboardData', {value: {setData: vi.fn()}, configurable: true});
        Object.defineProperty(noComposedEvent, 'composedPath', {value: undefined, configurable: true});
        const noComposedPrevent = vi.fn();
        Object.defineProperty(noComposedEvent, 'preventDefault', {value: noComposedPrevent, configurable: true});
        env.document.dispatchEvent(noComposedEvent);
        expect(noComposedPrevent).not.toHaveBeenCalled();

        // 祖先为闭合根内的子节点时，walk parentNode -> shadow.host 命中已登记槽
        env.selectionState.range = {commonAncestorContainer: slot.host.firstChild as Text};
        expect(dispatchCopy(env.document, closedHost).copiedText).toBe('闭合中');

        // 未登记的 .fluent-read-single-slot 不会误判为已登记槽
        const fakeWrapper = env.document.createElement('div');
        const fakeSlot = env.document.createElement('span');
        fakeSlot.className = 'fluent-read-single-slot';
        fakeSlot.setAttribute('data-fr-translation-owned', 'true');
        fakeSlot.textContent = 'clone';
        fakeWrapper.appendChild(fakeSlot);
        main.appendChild(fakeWrapper);
        env.selectionState.range = {commonAncestorContainer: fakeWrapper};
        env.selectionState.calls = [];
        expect(dispatchCopy(env.document, fakeWrapper).preventDefault).not.toHaveBeenCalled();
        expect(env.selectionState.calls).toHaveLength(0);
    });

    it('覆盖 Element 边界偏移、null nodeValue、跨树无公共祖先、非相交选区与纯空白选区放行', () => {
        const main = env.document.querySelector('main')!;
        const p = env.document.createElement('p');
        const before = env.document.createTextNode('Before ');
        const s = createClosedSlot(env.document, p, 'Orig', '译');
        p.insertBefore(before, s.host);
        const after = env.document.createTextNode(' After');
        p.appendChild(after);
        main.appendChild(p);

        // startOffset === children.length 且 endOffset === 0 在前序节点边界生效
        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: p};
        const emptySpan = env.document.createElement('span');
        p.insertBefore(emptySpan, s.host);
        env.selectionState.composed = [{
            startContainer: emptySpan,
            startOffset: 0,
            endContainer: s.host,
            endOffset: 0,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        // startOffset === slotText.length 到后续文本：未实际选中单槽内容，让原生复制运行
        env.selectionState.composed = [{
            startContainer: s.translatedNode,
            startOffset: 1,
            endContainer: after,
            endOffset: 6,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        // 仅选中单槽前的轻 DOM 文本（未进入单槽）
        env.selectionState.composed = [{
            startContainer: before,
            startOffset: 0,
            endContainer: before,
            endOffset: 6,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        // 选中纯空白单槽内容（!text）不拦截原生复制
        const wsSlot = createClosedSlot(env.document, p, ' ', '   ');
        env.selectionState.composed = [{
            startContainer: wsSlot.translatedNode,
            startOffset: 0,
            endContainer: wsSlot.translatedNode,
            endOffset: 3,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        // 端点在两个分离树上时 findFlatCommonAncestor 返回 null
        const detachedText = env.document.createTextNode('detached');
        env.selectionState.composed = [{
            startContainer: s.translatedNode,
            startOffset: 0,
            endContainer: detachedText,
            endOffset: 2,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        // Text nodeValue 为 null、同点 from >= to
        const nullText = env.document.createTextNode('');
        Object.defineProperty(nullText, 'nodeValue', {value: null, configurable: true});
        p.appendChild(nullText);
        env.selectionState.composed = [{
            startContainer: nullText,
            startOffset: 0,
            endContainer: nullText,
            endOffset: 0,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        // 选中到容器最后一个子节点之后（endOffset === children.length）
        env.selectionState.composed = [{
            startContainer: s.host,
            startOffset: 0,
            endContainer: p,
            endOffset: p.childNodes.length,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).copiedText).toBe('译 After');

        // 选中单槽与尾部之前文本并验证隐藏原文节点不被视为闭合槽内部
        env.selectionState.range = {commonAncestorContainer: s.origNode};
        env.selectionState.composed = [{
            startContainer: s.origNode,
            startOffset: 0,
            endContainer: s.origNode,
            endOffset: 4,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, s.host).preventDefault).not.toHaveBeenCalled();

        // getComposedRanges 返回空数组或 collapsed range
        env.selectionState.range = {commonAncestorContainer: p};
        env.selectionState.composed = [];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();
        env.selectionState.composed = [{
            startContainer: s.translatedNode,
            startOffset: 0,
            endContainer: s.translatedNode,
            endOffset: 0,
            collapsed: true,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        // 断开后的孤立宿主虽命中祖先链，但 collectLiveClosedRoots 返回 []
        p.remove();
        env.selectionState.range = {commonAncestorContainer: p};
        env.selectionState.composed = [{
            startContainer: s.translatedNode,
            startOffset: 0,
            endContainer: s.translatedNode,
            endOffset: 1,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();
    });

    it('快路径拦截 defaultPrevented、缺 clipboardData、输入框、空选区及无 getComposedRanges', () => {
        const p = env.document.createElement('p');
        env.document.querySelector('main')!.appendChild(p);
        const s = createClosedSlot(env.document, p, 'Orig', '译文');
        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: p};
        env.selectionState.composed = [{
            startContainer: s.translatedNode,
            startOffset: 0,
            endContainer: s.translatedNode,
            endOffset: 2,
            collapsed: false,
        } as StaticRange];

        expect(dispatchCopy(env.document, p, {defaultPrevented: true}).preventDefault).not.toHaveBeenCalled();
        expect(dispatchCopy(env.document, p, {hasClipboardData: false}).preventDefault).not.toHaveBeenCalled();

        const input = env.document.createElement('input');
        env.document.body.appendChild(input);
        expect(dispatchCopy(env.document, input).preventDefault).not.toHaveBeenCalled();

        const textarea = env.document.createElement('textarea');
        env.document.body.appendChild(textarea);
        Object.defineProperty(env.document, 'activeElement', {value: textarea, configurable: true});
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();
        Object.defineProperty(env.document, 'activeElement', {value: null, configurable: true});

        // target 为无 tagName 的普通对象
        expect(dispatchCopy(env.document, null).copiedText).toBe('译文');

        env.selectionState.rangeCount = 0;
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        env.selectionState.rangeCount = 1;
        env.view.getSelection = () => ({
            rangeCount: 1,
            getRangeAt: () => ({commonAncestorContainer: p}),
            getComposedRanges: () => { throw new Error('detached shadow root'); },
        });
        expect(() => dispatchCopy(env.document, p)).not.toThrow();
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        env.view.getSelection = () => ({
            rangeCount: 1,
            getRangeAt: () => ({commonAncestorContainer: p}),
            getComposedRanges: () => undefined as unknown as StaticRange[],
        });
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        env.view.getSelection = () => ({rangeCount: 1, getRangeAt: () => ({commonAncestorContainer: p})});
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();

        env.view.getSelection = undefined;
        expect(dispatchCopy(env.document, p).preventDefault).not.toHaveBeenCalled();
    });

    it('支持单文档/全文档清理、重复登记、重注册以及 WeakRef 回收与 64 次周期剪枝', () => {
        const env2 = createEnv();
        const p1 = env.document.createElement('p');
        const p2 = env2.document.createElement('p');
        env.document.querySelector('main')!.appendChild(p1);
        env2.document.querySelector('main')!.appendChild(p2);

        const s1 = createClosedSlot(env.document, p1, 'One', '一');
        // 重复登记同一槽不产生重复监听或重复根
        registerSingleSlotCopyRoot(s1.host, s1.shadow);
        const s2 = createClosedSlot(env2.document, p2, 'Two', '二');

        // 清理未登记文档安全无副作用
        cleanupSingleSlotCopy(createEnv().document);

        // 单文档清理仅移除 env.document，env2.document 保持可用
        cleanupSingleSlotCopy(env.document);
        env.selectionState.rangeCount = 1;
        env.selectionState.range = {commonAncestorContainer: p1};
        env.selectionState.composed = [{
            startContainer: s1.translatedNode,
            startOffset: 0,
            endContainer: s1.translatedNode,
            endOffset: 1,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env.document, p1).preventDefault).not.toHaveBeenCalled();

        env2.selectionState.rangeCount = 1;
        env2.selectionState.range = {commonAncestorContainer: p2};
        env2.selectionState.composed = [{
            startContainer: s2.translatedNode,
            startOffset: 0,
            endContainer: s2.translatedNode,
            endOffset: 1,
            collapsed: false,
        } as StaticRange];
        expect(dispatchCopy(env2.document, p2).copiedText).toBe('二');

        // 清理后可重新登记同一闭合根
        registerSingleSlotCopyRoot(s1.host, s1.shadow);
        expect(dispatchCopy(env.document, p1).copiedText).toBe('一');

        // 覆盖 64 次登记触发剪枝及 WeakRef.deref() 返回 undefined（含开放根、闭合根、文档）
        const openHost = env.document.createElement('open-box');
        const openRoot = openHost.attachShadow({mode: 'open'});
        env.document.querySelector('main')!.appendChild(openHost);
        const sOpen = createClosedSlot(env.document, openRoot as unknown as Element, 'Open', '开');
        registerSingleSlotCopyRoot(sOpen.host, sOpen.shadow);

        const origDeref = WeakRef.prototype.deref;
        let forceDead = true;
        const deadTargets = new Set<object>([env2.document, sOpen.shadow, openRoot]);
        vi.spyOn(WeakRef.prototype, 'deref').mockImplementation(function (this: WeakRef<object>) {
            const val = origDeref.call(this);
            if (forceDead && val && deadTargets.has(val)) return undefined;
            return val;
        });
        try {
            // 触发 openRoots 中的 !root 分支（使用无后代槽的 Text 祖先，避免提前返回）
            env.selectionState.range = {commonAncestorContainer: env.document.createTextNode('none')};
            expect(dispatchCopy(env.document, env.document.body).preventDefault).not.toHaveBeenCalled();

            // 触发 closedRoots 中的 !root 分支
            env.selectionState.range = {commonAncestorContainer: env.document.querySelector('main')!};
            expect(dispatchCopy(env.document, env.document.querySelector('main')!).copiedText).toBe('一');

            // 先触发全量清理遇到已回收的 env2.document WeakRef，再重新登记验证 64 次剪枝
            cleanupSingleSlotCopy();
            const env3 = createEnv();
            const p3 = env3.document.createElement('p');
            env3.document.querySelector('main')!.appendChild(p3);
            createClosedSlot(env3.document, p3, 'Three', '三');
            forceDead = false;
            registerSingleSlotCopyRoot(s1.host, s1.shadow);
            deadTargets.add(env3.document);
            forceDead = true;
            for (let i = 0; i < 65; i += 1) {
                createClosedSlot(env.document, p1, `S${i}`, `译${i}`);
            }
            cleanupSingleSlotCopy();
        } finally {
            forceDead = false;
            vi.restoreAllMocks();
        }

        // 全量清理后 env.document 监听已卸载
        expect(dispatchCopy(env.document, p1).preventDefault).not.toHaveBeenCalled();
    });

    it('userscript 环境下 appendSingleTranslationSlots 仍启用仅译文复制修复且不注册 visibleTranslation', () => {
        vi.stubEnv('BROWSER', 'userscript');
        const roots = new Map<HTMLElement, ShadowRoot>();
        const nativeAttach = HTMLElement.prototype.attachShadow;
        const attach = vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement, options) {
            const root = nativeAttach.call(this, options);
            roots.set(this, root);
            return root;
        });
        try {
            const p = env.document.createElement('p');
            const orig = env.document.createTextNode('Machine translation');
            p.appendChild(orig);
            env.document.querySelector('main')!.appendChild(p);
            const [host] = appendSingleTranslationSlots(p, [{node: orig, text: '机器翻译'}], {targetLanguage: 'zh-Hans'});
            expect(host!.shadowRoot).toBeNull();
            expect(readVisibleTranslationRoot(host!)).toBeUndefined();
            const shadow = roots.get(host!)!;
            const translatedText = shadow.firstElementChild!.firstChild as Text;

            env.selectionState.rangeCount = 1;
            env.selectionState.range = {commonAncestorContainer: p};
            env.selectionState.composed = [{
                startContainer: translatedText,
                startOffset: 0,
                endContainer: translatedText,
                endOffset: 4,
                collapsed: false,
            } as StaticRange];
            const result = dispatchCopy(env.document, p);
            expect(result.copiedText).toBe('机器翻译');
            expect(result.preventDefault).toHaveBeenCalledOnce();
        } finally {
            attach.mockRestore();
        }
    });
});
