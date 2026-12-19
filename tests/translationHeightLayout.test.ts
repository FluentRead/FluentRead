import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('@/src/services/config/store', () => ({config: {style: 1, to: 'zh-Hans'}}));
vi.mock('@/src/core/config/catalog', () => ({options: {styles: []}}));

import {appendBilingualTranslation} from '@/src/features/full-page-translation/content/renderer';
import {
    acquireTranslationLayoutOverride,
    beginTranslation,
    ensureTranslationTruncationLayout,
    getTranslationState,
    restoreTranslation,
    setBilingualContent,
} from '@/src/features/full-page-translation/content/state';
import {
    hasTranslationHeightOverflow,
    isMediaMixedHeightContainer,
    resolveTranslationHeightStyleOverrides,
    translationHeightFlowRootStyleOverrides,
    translationHeightStyleOverrides,
    translationTruncationStyleOverrides,
} from '@/src/core/translation/serialization';
import {createTranslationLayoutMeasurements} from '@/src/core/translation/layoutMeasurements';

const owners: HTMLElement[] = [];
afterEach(() => {
    owners.splice(0).forEach(owner => { if (getTranslationState(owner)) restoreTranslation(owner); });
    vi.unstubAllGlobals();
});

function fixture() {
    const {document, window} = parseHTML(`<html><body>
      <div id="outside"><div id="scroll"><div id="card" style="height:176px;color:red">
        <div id="inner"><div id="clamp"><p id="first">A detailed model description.</p>
          <p id="second">Another model description.</p></div></div>
      </div></div></div>
    </body></html>`);
    const elements = Object.fromEntries(['outside', 'scroll', 'card', 'inner', 'clamp', 'first', 'second']
        .map(id => [id, document.getElementById(id)!])) as Record<string, HTMLElement>;
    const {outside, scroll, card, inner, clamp, first, second} = elements;
    let contentHeight = 340;
    const translated = () => document.querySelectorAll('.fluent-read-bilingual-content').length > 0;
    const innerHeight = () => translated() && clamp.style.getPropertyValue('-webkit-line-clamp') === 'unset'
        ? contentHeight : 120;
    const cardHeight = () => card.style.height === 'auto' ? innerHeight() : parseFloat(card.style.height || '176');
    const rect = (top: number, height: number) => ({top, bottom: top + height, height, left: 0, right: 600, width: 600}) as DOMRect;
    Object.values(elements).forEach(element => {
        Object.defineProperty(element, 'getBoundingClientRect', {configurable: true, value: () => {
            if (element === card) return rect(100, cardHeight());
            if (element === inner) return rect(100 + (cardHeight() - innerHeight()) / 2, innerHeight());
            return rect(0, 1000);
        }});
        Object.defineProperties(element, {
            clientHeight: {configurable: true, get: () => element === card ? cardHeight() : 1000},
            scrollHeight: {configurable: true, get: () => element === card ? Math.max(cardHeight(), innerHeight()) : 1000},
        });
    });
    Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: (element: HTMLElement) => {
        const lineClamp = element === clamp ? element.style.getPropertyValue('-webkit-line-clamp') || '2' : 'none';
        return {
            height: `${element === card ? cardHeight() : 1000}px`,
            maxHeight: 'none', display: element === card ? 'flex' : 'block',
            position: element.style.position || 'static', transform: 'none',
            overflowY: element.style.overflow || (element === clamp ? 'hidden' : 'visible'),
            overflow: element.style.overflow || (element === clamp ? 'hidden' : 'visible'),
            webkitLineClamp: lineClamp,
            getPropertyValue: (property: string) => property.includes('line-clamp') ? lineClamp : '',
        } as CSSStyleDeclaration;
    }});
    // linkedom 的 defaultView 是动态 Proxy；固定本测试的 realm 方法，避免跨用例绑定到旧 Document。
    const view = {
        Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node, ShadowRoot: window.ShadowRoot,
        MutationObserver: window.MutationObserver, Event: window.Event, getComputedStyle: window.getComputedStyle,
        addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
        dispatchEvent: window.dispatchEvent.bind(window),
    };
    Object.defineProperty(document, 'defaultView', {configurable: true, value: view});
    const realm = view as unknown as Record<string, unknown>;
    const bindings = Object.fromEntries(['Element', 'HTMLElement', 'Node', 'ShadowRoot', 'MutationObserver']
        .map(name => [name, realm[name]]));
    Object.entries({document, window: view, ...bindings}).forEach(([name, value]) => vi.stubGlobal(name, value));
    vi.stubGlobal('DOMParser', class {
        parseFromString(source: string) { return parseHTML(`<html><body>${source}</body></html>`).document; }
    });
    return {document, window: view, outside, scroll, card, inner, clamp, first, second, setContentHeight: (height: number) => {contentHeight = height;}};
}

function translate(owner: HTMLElement) {
    owners.push(owner);
    const attempt = beginTranslation(owner, 'bilingual')!;
    const wrapper = appendBilingualTranslation(owner, '模型的详细中文说明，翻译后需要更多的纵向空间。');
    setBilingualContent(owner, wrapper);
    attempt.state.phase = 'translated';
    return wrapper;
}

async function flush() {
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    await Promise.resolve();
}

describe('双语固定高度卡片的共享布局生命周期', () => {
    it('先插入译文并解除内层 clamp，再同步展开外层固定高度，恢复后可再次翻译', () => {
        const {first, card, clamp} = fixture();
        const original = card.getAttribute('style');
        translate(first);
        expect(clamp.style.getPropertyValue('-webkit-line-clamp')).toBe('unset');
        expect(card.style.height).toBe('auto');
        expect(restoreTranslation(first)).toBe(true);
        expect(card.getAttribute('style')).toBe(original);
        expect(clamp.getAttribute('style')).toBeNull();
        translate(first);
        expect(card.style.height).toBe('auto');
        expect(first.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
    });

    it('两个段落共享高度租约，恢复第一个不折叠仍有译文的卡片', () => {
        const {first, second, card} = fixture();
        const original = card.getAttribute('style');
        translate(first);
        translate(second);
        restoreTranslation(first);
        expect(card.style.height).toBe('auto');
        expect(second.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        restoreTranslation(second);
        expect(card.getAttribute('style')).toBe(original);
    });

    it('同一元素的截断租约可以追加高度属性，仍精确恢复首份 style 快照', () => {
        const {first, card} = fixture();
        const original = card.getAttribute('style');
        owners.push(first);
        beginTranslation(first, 'bilingual');
        acquireTranslationLayoutOverride(first, card, translationTruncationStyleOverrides);
        acquireTranslationLayoutOverride(first, card, translationHeightStyleOverrides);
        expect(card.style.height).toBe('auto');
        restoreTranslation(first);
        expect(card.getAttribute('style')).toBe(original);
    });

    it('宿主修改已租用的高度和无关样式后，恢复保留新的宿主值', async () => {
        const {first, card} = fixture();
        translate(first);
        card.setAttribute('style', 'height:240px;border-left:7px solid orange');
        await flush();
        expect(getTranslationState(first)).toBeDefined();
        expect(card.style.height).toBe('auto');
        expect(card.style.getPropertyValue('border-left')).toBe('7px solid orange');
        restoreTranslation(first);
        expect(card.style.height).toBe('240px');
        expect(card.style.getPropertyValue('border-left')).toBe('7px solid orange');
    });

    it('后续所有者加入前的宿主样式变更也不被租约追加掩盖', () => {
        const {first, second, card} = fixture();
        translate(first);
        card.style.setProperty('height', '240px');
        translate(second);
        restoreTranslation(first);
        restoreTranslation(second);
        expect(card.style.height).toBe('240px');
    });

    it('只展开独立滚动容器内部的卡片，不改写滚动容器及其外层高度', () => {
        const {first, card, scroll, outside} = fixture();
        scroll.style.setProperty('overflow', 'auto');
        scroll.style.setProperty('height', '430px');
        const original = scroll.getAttribute('style');
        translate(first);
        expect(card.style.height).toBe('auto');
        expect(scroll.getAttribute('style')).toBe(original);
        expect(outside.getAttribute('style')).toBeNull();
    });

    it('移除唯一 owner 后释放卡片高度及布局资源', async () => {
        const {first, card} = fixture();
        translate(first);
        first.remove();
        await flush();
        expect(card.style.height).toBe('176px');
        expect(getTranslationState(first)).toBeUndefined();
    });

    it.each(['auto', 'scroll'])('宿主把已展开卡片改为 overflow:%s 时撤销共享高度覆盖', async overflow => {
        const {first, second, card} = fixture();
        translate(first);
        translate(second);
        card.setAttribute('style', `height:auto;overflow:${overflow};color:blue`);
        await flush();
        expect(card.style.height).toBe('176px');
        expect(first.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        expect(second.querySelectorAll('.fluent-read-bilingual-content')).toHaveLength(1);
        restoreTranslation(first);
        restoreTranslation(second);
        expect(card.style.height).toBe('176px');
        expect(card.style.overflow).toBe(overflow);
        expect(card.style.color).toBe('blue');
    });

    it('宿主修改高度并将卡片改为定位容器时，采用新的宿主高度', async () => {
        const {first, card} = fixture();
        translate(first);
        card.setAttribute('style', 'height:240px;position:absolute');
        await flush();
        expect(card.style.height).toBe('240px');
        restoreTranslation(first);
        expect(card.style.height).toBe('240px');
        expect(card.style.position).toBe('absolute');
    });

    it('翻译后窗口变窄造成溢出时重新计算，恢复后移除 resize 监听', async () => {
        const {first, card, window, setContentHeight} = fixture();
        const removeListener = vi.fn(window.removeEventListener.bind(window));
        Object.defineProperty(window, 'removeEventListener', {configurable: true, value: removeListener});
        setContentHeight(150);
        translate(first);
        expect(card.style.height).toBe('176px');
        setContentHeight(340);
        window.dispatchEvent(new window.Event('resize'));
        await flush();
        expect(card.style.height).toBe('auto');
        restoreTranslation(first);
        expect(removeListener).toHaveBeenCalledWith('resize', expect.any(Function));
        window.dispatchEvent(new window.Event('resize'));
        await flush();
        expect(card.style.height).toBe('176px');
    });

    it('等待或失败的翻译没有双语工件时不申请高度租约', () => {
        const {first, card} = fixture();
        owners.push(first);
        const attempt = beginTranslation(first, 'bilingual')!;
        ensureTranslationTruncationLayout(first);
        expect(card.style.height).toBe('176px');
        attempt.state.phase = 'error';
        ensureTranslationTruncationLayout(first);
        expect(card.style.height).toBe('176px');
    });

    it('媒体混合固定高度卡片（SVG/IMG/PICTURE/CANVAS）不解除祖先 height/max-height，内层纯文本仍展开并无损恢复（#1606）', () => {
        const {document, card, inner, clamp, first} = fixture();
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 512 512');
        svg.setAttribute('style', 'height:100%;width:auto');
        card.insertBefore(svg, inner);
        const originalCardStyle = card.getAttribute('style');

        // 含相对尺寸 SVG 图标的卡片：不解除外层固定高度，但内层纯文本 clamp 仍正常展开。
        translate(first);
        expect(clamp.style.getPropertyValue('-webkit-line-clamp')).toBe('unset');
        expect(card.style.height).toBe('176px');
        expect(card.getAttribute('style')).toBe(originalCardStyle);
        expect(isMediaMixedHeightContainer(card, inner)).toBe(true);
        expect(hasTranslationHeightOverflow(card, inner)).toBe(false);

        expect(restoreTranslation(first)).toBe(true);
        expect(card.getAttribute('style')).toBe(originalCardStyle);
        expect(clamp.getAttribute('style')).toBeNull();

        // 显式固定内联像素尺寸的图标不会随容器放开而放大，仍允许卡片正常扩高。
        svg.remove();
        const fixedImg = document.createElement('img');
        fixedImg.style.width = '24px';
        fixedImg.style.height = '24px';
        const formulaWrap = document.createElement('span');
        formulaWrap.className = 'katex';
        formulaWrap.appendChild(document.createElement('img'));
        const ownedArtifact = document.createElement('span');
        ownedArtifact.setAttribute('data-fr-translation-owned', 'true');
        ownedArtifact.appendChild(document.createElement('img'));
        const nestedHolder = document.createElement('div');
        nestedHolder.appendChild(fixedImg);
        nestedHolder.appendChild(formulaWrap);
        nestedHolder.appendChild(ownedArtifact);
        card.insertBefore(nestedHolder, inner);
        expect(isMediaMixedHeightContainer(card, inner)).toBe(false);
        translate(first);
        expect(card.style.height).toBe('auto');

        // 若宿主动态插入未锁定像素尺寸的媒体（picture/canvas），刷新时立即撤销已申请的 height 覆盖。
        const canvas = document.createElement('canvas');
        const level2 = document.createElement('div');
        level2.appendChild(canvas);
        nestedHolder.appendChild(level2);
        expect(isMediaMixedHeightContainer(card, inner)).toBe(true);
        ensureTranslationTruncationLayout(first);
        expect(card.style.height).toBe('176px');
        restoreTranslation(first);

        // 超过扫描深度的深层无关节点不阻塞检测边界；祖先带 max-height 或 line-clamp 时也只解除安全项。
        canvas.remove();
        const deep1 = document.createElement('div');
        const deep2 = document.createElement('div');
        const deep3 = document.createElement('div');
        deep3.appendChild(document.createElement('picture'));
        deep2.appendChild(deep3);
        deep1.appendChild(deep2);
        nestedHolder.replaceChildren(deep1);
        expect(isMediaMixedHeightContainer(card, inner)).toBe(false);
        expect(isMediaMixedHeightContainer(inner, inner)).toBe(false);
    });

    it('媒体混合祖先带有 max-height 或 line-clamp 截断时不写入 max-height:unset/height:auto（#1606）', () => {
        const {document, window, card, inner, first} = fixture();
        const picture = document.createElement('picture');
        picture.appendChild(document.createElement('img'));
        card.insertBefore(picture, inner);

        let cardClamp = 'none';
        Object.defineProperty(window, 'getComputedStyle', {
            configurable: true,
            value: (element: HTMLElement) => ({
                height: element === card ? '64px' : '120px',
                maxHeight: element === card ? '64px' : 'none',
                display: element === card ? 'flex' : 'block',
                position: 'static',
                transform: 'none',
                overflowY: element === card ? 'hidden' : 'visible',
                overflow: element === card ? 'hidden' : 'visible',
                webkitLineClamp: element === card ? cardClamp : 'none',
                getPropertyValue: (property: string) => (element === card && property.includes('line-clamp') ? cardClamp : ''),
            } as CSSStyleDeclaration),
        });
        Object.defineProperties(card, {
            clientHeight: {configurable: true, value: 64},
            scrollHeight: {configurable: true, value: 180},
        });

        // 仅 max-height 溢出：完全跳过，不改写 card 样式。
        const original = card.getAttribute('style');
        translate(first);
        expect(card.getAttribute('style')).toBe(original);
        restoreTranslation(first);

        // 含 line-clamp：仅解除 line-clamp，绝不解除 max-height 或 height。
        cardClamp = '2';
        translate(first);
        expect(card.style.getPropertyValue('-webkit-line-clamp')).toBe('unset');
        expect(card.style.getPropertyValue('max-height') || '').toBe('');
        expect(card.style.height).toBe('176px');
        restoreTranslation(first);
        expect(card.getAttribute('style')).toBe(original);
    });
});

function floatNavFixture(options: {cssSupportsFlowRoot?: boolean} = {}) {
    const {document, window} = parseHTML(`<html><body>
      <div class="nav-container-about"><div class="nav-top-container">
        <div class="nav-top">
          <ul id="top-left">
            <li><a id="uninstall">Uninstall Tool</a></li>
            <li><a id="mfc-top">Macs Fan Control</a></li>
          </ul>
          <ul class="float-right" id="top-right">
            <li><a id="store">Store</a></li>
            <li><a id="home">Home</a></li>
          </ul>
        </div>
      </div></div>
      <div class="nav-secondary-container">
        <div class="nav-secondary">
          <ul class="logo" id="sec-logo">
            <li><a id="logo-icon"><span class="icon-32 icon-32-macs-fan-control"></span></a></li>
            <li><a id="logo-text">Macs Fan Control</a></li>
          </ul>
          <ul id="sec-actions">
            <li><a id="overview">Overview</a></li>
          </ul>
        </div>
      </div>
    </body></html>`);
    const navTop = document.querySelector('.nav-top') as HTMLElement;
    const navSecondary = document.querySelector('.nav-secondary') as HTMLElement;
    const topLeft = document.getElementById('top-left')!;
    const topRight = document.getElementById('top-right')!;
    const secLogo = document.getElementById('sec-logo')!;
    const secActions = document.getElementById('sec-actions')!;
    const uninstall = document.getElementById('uninstall')!;
    const store = document.getElementById('store')!;
    const logoText = document.getElementById('logo-text')!;
    const hasTranslation = (el: HTMLElement) => el.querySelectorAll('.fluent-read-bilingual-content').length > 0;
    const floated = new Set<Element>([
        topRight,
        secLogo,
        secActions,
        ...Array.from(document.querySelectorAll('li')),
    ]);
    const rect = (top: number, height: number) => ({top, bottom: top + height, height, left: 0, right: 960, width: 960}) as DOMRect;
    const allEls = Array.from(document.querySelectorAll('*')) as HTMLElement[];
    for (const el of allEls) {
        Object.defineProperty(el, 'getBoundingClientRect', {configurable: true, value: () => {
            if (el === navTop) {
                const isFlowRoot = el.style.getPropertyValue('display') === 'flow-root';
                const expanded = isFlowRoot && hasTranslation(el);
                return rect(0, expanded ? 96 : el.style.height === 'auto' ? 0 : 40);
            }
            if (el === navSecondary) {
                const isFlowRoot = el.style.getPropertyValue('display') === 'flow-root';
                const expanded = isFlowRoot && hasTranslation(el);
                return rect(40, expanded ? 156 : el.style.height === 'auto' ? 0 : 70);
            }
            if (el === topRight) return rect(0, hasTranslation(topRight) ? 96 : 40);
            if (el === topLeft) return rect(0, 0);
            if (el === secLogo) return rect(40, hasTranslation(secLogo) ? 156 : 81.5);
            if (el === secActions) return rect(40, hasTranslation(secActions) ? 140 : 70);
            return rect(0, 40);
        }});
        Object.defineProperties(el, {
            clientHeight: {configurable: true, get: () => el === navTop ? 40 : el === navSecondary ? 70 : 40},
            scrollHeight: {configurable: true, get: () => el === navTop && hasTranslation(el) ? 96 : el === navSecondary && hasTranslation(el) ? 156 : 40},
        });
    }
    const styleOverrides = new Map<Element, Partial<Record<string, string>>>();
    Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: (el: HTMLElement) => {
        const extra = styleOverrides.get(el) ?? {};
        const display = extra.display ?? (el.style.getPropertyValue('display') || 'block');
        const cssFloat = extra.cssFloat ?? (floated.has(el) ? (el === topRight || el === secActions ? 'right' : 'left') : 'none');
        const position = extra.position ?? (el.style.position || 'static');
        const overflow = extra.overflow ?? (el.style.overflow || 'visible');
        const overflowX = extra.overflowX ?? overflow;
        const overflowY = extra.overflowY ?? overflow;
        const height = extra.height ?? (
            el === navTop ? (el.style.height === 'auto' ? (display === 'flow-root' ? '96px' : '0px') : '40px')
                : el === navSecondary ? (el.style.height === 'auto' ? (display === 'flow-root' ? '156px' : '0px') : '70px')
                    : el === topLeft ? '0px' : '40px'
        );
        const lineClamp = extra.webkitLineClamp ?? (el.style.getPropertyValue('-webkit-line-clamp') || 'none');
        return {
            display,
            cssFloat,
            position,
            transform: 'none',
            translate: 'none',
            rotate: 'none',
            scale: 'none',
            overflow,
            overflowX,
            overflowY,
            height,
            maxHeight: extra.maxHeight ?? (el.style.getPropertyValue('max-height') || 'none'),
            webkitLineClamp: lineClamp,
            contain: extra.contain ?? (el.style.getPropertyValue('contain') || 'none'),
            columnCount: extra.columnCount ?? (el.style.getPropertyValue('column-count') || 'auto'),
            getPropertyValue: (prop: string) => {
                if (prop === 'float') return extra.floatProp ?? cssFloat;
                if (prop.includes('line-clamp')) return lineClamp;
                return '';
            },
        } as CSSStyleDeclaration;
    }});
    const view: Record<string, unknown> = {
        Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node, ShadowRoot: window.ShadowRoot,
        MutationObserver: window.MutationObserver, Event: window.Event, getComputedStyle: window.getComputedStyle,
        addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
        dispatchEvent: window.dispatchEvent.bind(window),
    };
    if (options.cssSupportsFlowRoot !== undefined) {
        view.CSS = {
            supports: (property: string, value: string) =>
                property === 'display' && value === 'flow-root' ? options.cssSupportsFlowRoot : true,
        };
    }
    Object.defineProperty(document, 'defaultView', {configurable: true, value: view});
    ['Element', 'HTMLElement', 'Node', 'ShadowRoot', 'MutationObserver'].forEach(name => vi.stubGlobal(name, view[name]));
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', view);
    vi.stubGlobal('DOMParser', class {
        parseFromString(source: string) { return parseHTML(`<html><body>${source}</body></html>`).document; }
    });
    return {document, window: view, navTop, navSecondary, topLeft, topRight, secLogo, secActions, uninstall, store, logoText, styleOverrides};
}

describe('固定高度浮动导航容器的 flow-root 扩高保护', () => {
    it('Crystalidea 双导航结构扩高时配对 display:flow-root，避免坍缩为 0px，支持共享租约、恢复和重复切换', () => {
        const {navTop, navSecondary, store, uninstall, logoText} = floatNavFixture({cssSupportsFlowRoot: true});
        const setPropSpy = vi.spyOn(navTop.style, 'setProperty');
        // 首次翻译：.nav-top 与 .nav-secondary 同时获得 height:auto 与 display:flow-root。
        translate(store);
        translate(logoText);
        expect(setPropSpy).toHaveBeenCalledWith('height', 'auto', 'important');
        expect(setPropSpy).toHaveBeenCalledWith('display', 'flow-root', 'important');
        expect(navTop.style.getPropertyValue('height')).toBe('auto');
        expect(navTop.style.getPropertyValue('display')).toBe('flow-root');
        expect(navSecondary.style.getPropertyValue('height')).toBe('auto');
        expect(navSecondary.style.getPropertyValue('display')).toBe('flow-root');

        // 第二个 owner 加入共享租约，恢复第一个不会提前卸掉 flow-root。
        translate(uninstall);
        expect(restoreTranslation(store)).toBe(true);
        expect(navTop.style.getPropertyValue('display')).toBe('flow-root');
        expect(navTop.style.getPropertyValue('height')).toBe('auto');

        // 全部恢复后精确还原原始无 style 属性状态，并可重复翻译。
        expect(restoreTranslation(uninstall)).toBe(true);
        expect(restoreTranslation(logoText)).toBe(true);
        expect(navTop.getAttribute('style')).toBeNull();
        expect(navSecondary.getAttribute('style')).toBeNull();

        translate(store);
        expect(navTop.style.getPropertyValue('display')).toBe('flow-root');
        expect(restoreTranslation(store)).toBe(true);
        expect(navTop.getAttribute('style')).toBeNull();
    });

    it('宿主将已展开浮动容器改为 overflow:auto 或带原有 display 时，同步释放 height 和 display', async () => {
        const {navTop, store} = floatNavFixture({cssSupportsFlowRoot: true});
        navTop.setAttribute('style', 'height: 40px; display: block; color: navy');
        translate(store);
        expect(navTop.style.getPropertyValue('display')).toBe('flow-root');
        expect(navTop.style.getPropertyValue('height')).toBe('auto');

        navTop.style.setProperty('overflow', 'auto');
        ensureTranslationTruncationLayout(store);
        expect(navTop.style.getPropertyValue('height')).toBe('40px');
        expect(navTop.style.getPropertyValue('display')).toBe('block');
        expect(navTop.style.getPropertyValue('color')).toBe('navy');
        restoreTranslation(store);
        expect(navTop.style.getPropertyValue('height')).toBe('40px');
        expect(navTop.style.getPropertyValue('display')).toBe('block');
    });

    it('宿主未经过 reconcile 改写样式或出现过期租户时，releaseTranslationHeightOverride 仍安全恢复并跳过无效租户', () => {
        const {document, navTop, store, uninstall} = floatNavFixture({cssSupportsFlowRoot: true});
        translate(store);
        // 制造一个尚未把 navTop 纳入 layoutOverrideElements 的新 owner，模拟宿主刚改写 style 后进入释放路径。
        translate(uninstall);
        const rawStore = navTop.getAttribute('style') ?? '';
        expect(rawStore).toContain('display:flow-root');
        // 宿主将 navTop 改成非覆盖状态：使用媒体混合 + 外部样式改写触发 releaseTranslationHeightOverride 的保留分支。
        const img = document.createElement('img');
        navTop.appendChild(img);
        const prevGetAttr = navTop.getAttribute.bind(navTop);
        let flip = true;
        vi.spyOn(navTop, 'getAttribute').mockImplementation((name: string) => {
            if (name === 'style' && flip) {
                flip = false;
                return 'height:50px;display:flex;color:green';
            }
            return prevGetAttr(name);
        });
        ensureTranslationTruncationLayout(store);
        restoreTranslation(store);
        restoreTranslation(uninstall);
        expect(navTop.style.getPropertyValue('color') || '').toBe('');
    });

    it('宿主把带 max-height 截断的浮动容器改为媒体混合容器时，释放 height/display 并保留 max-height 租约', () => {
        const {document, navTop, store, styleOverrides} = floatNavFixture({cssSupportsFlowRoot: true});
        styleOverrides.set(navTop, {maxHeight: '40px', webkitLineClamp: '2', overflow: 'clip', overflowX: 'clip', overflowY: 'clip'});
        translate(store);
        expect(navTop.style.getPropertyValue('-webkit-line-clamp')).toBe('unset');
        expect(navTop.style.getPropertyValue('height')).toBe('auto');
        expect(navTop.style.getPropertyValue('display')).toBe('flow-root');

        // 宿主动态注入未锁定尺寸的 img，使 navTop 变为 mediaMixedAncestor。
        navTop.appendChild(document.createElement('img'));
        ensureTranslationTruncationLayout(store);
        expect(navTop.style.getPropertyValue('height') || '').toBe('');
        expect(navTop.style.getPropertyValue('display') || '').toBe('');
        expect(navTop.style.getPropertyValue('max-height')).toBe('unset');
        restoreTranslation(store);
        expect(navTop.getAttribute('style')).toBeNull();
    });

    it('不支持 display:flow-root 的旧引擎跳过 height:auto，避免浮动导航坍缩为 0px', () => {
        const {navTop, store, styleOverrides} = floatNavFixture({cssSupportsFlowRoot: false});
        translate(store);
        expect(navTop.getAttribute('style')).toBeNull();
        restoreTranslation(store);

        // line-clamp 路径同样保留 line-clamp/max-height 解除，但不追加会导致坍缩的 height:auto。
        styleOverrides.set(navTop, {maxHeight: '40px', webkitLineClamp: '2', overflow: 'clip', overflowX: 'clip', overflowY: 'clip'});
        translate(store);
        expect(navTop.style.getPropertyValue('-webkit-line-clamp')).toBe('unset');
        expect(navTop.style.getPropertyValue('max-height')).toBe('unset');
        expect(navTop.style.getPropertyValue('height') || '').toBe('');
        expect(navTop.style.getPropertyValue('display') || '').toBe('');
    });

    it('resolveTranslationHeightStyleOverrides 覆盖 BFC 判定、非块级、深层浮动与扫描上限分支', () => {
        const {document, navTop, topLeft, topRight, styleOverrides} = floatNavFixture();
        const measurements = createTranslationLayoutMeasurements();

        // 缺少样式或非 block（如 -webkit-box）沿用纯 height:auto。
        expect(resolveTranslationHeightStyleOverrides({} as HTMLElement, topLeft)).toBe(translationHeightStyleOverrides);
        styleOverrides.set(navTop, {display: '-webkit-box'});
        expect(resolveTranslationHeightStyleOverrides(navTop, topRight, measurements)).toBe(translationHeightStyleOverrides);

        // 各类已有 BFC 的 display:block 容器不追加 display:flow-root。
        for (const extra of [
            {display: 'block', position: 'fixed'},
            {display: 'block', cssFloat: 'left'},
            {display: 'block', overflowX: 'hidden', overflowY: 'visible'},
            {display: 'block', overflowX: 'visible', overflowY: 'scroll'},
            {display: 'block', contain: 'style layout'},
            {display: 'block', columnCount: '2'},
        ]) {
            measurements.invalidate();
            styleOverrides.set(navTop, extra);
            expect(resolveTranslationHeightStyleOverrides(navTop, topRight, measurements)).toBe(translationHeightStyleOverrides);
        }

        // overflow:clip 与 contain:style 不构成 BFC，通过 branch === topLeft 下非直接浮动后代命中 flow-root。
        measurements.invalidate();
        styleOverrides.set(navTop, {display: 'block', overflow: 'clip', contain: 'style', columnCount: 'auto'});
        expect(resolveTranslationHeightStyleOverrides(navTop, topLeft, measurements)).toBe(translationHeightFlowRootStyleOverrides);

        // 空容器与不含浮动的容器沿用纯 height:auto；同时覆盖 element === branch 和 artifact/formula 跳过。
        const plain = document.createElement('div');
        const artifact = document.createElement('span');
        artifact.setAttribute('data-fr-translation-owned', 'true');
        const formula = document.createElement('span');
        formula.className = 'katex';
        const child = document.createElement('div');
        const grandArtifact = document.createElement('span');
        grandArtifact.setAttribute('data-fr-translation-owned', 'true');
        const grandPlain = document.createElement('div');
        child.appendChild(grandArtifact);
        child.appendChild(grandPlain);
        plain.appendChild(artifact);
        plain.appendChild(formula);
        plain.appendChild(child);
        document.body.appendChild(plain);
        measurements.invalidate();
        expect(resolveTranslationHeightStyleOverrides(plain, plain, measurements)).toBe(translationHeightStyleOverrides);

        // cssFloat 为空时回退 getPropertyValue('float')；absolute/fixed 子元素即便 mock 含 float 也不触发。
        const floatChild = document.createElement('span');
        plain.appendChild(floatChild);
        styleOverrides.set(floatChild, {cssFloat: '', floatProp: 'inline-start', position: 'absolute'});
        measurements.invalidate();
        expect(resolveTranslationHeightStyleOverrides(plain, plain, measurements)).toBe(translationHeightStyleOverrides);

        // 子元素缺失样式、处于 inner BFC 或超过扫描深度时均不会误判。
        styleOverrides.set(floatChild, {cssFloat: '', floatProp: 'inline-end', position: 'static'});
        measurements.invalidate();
        expect(resolveTranslationHeightStyleOverrides(plain, plain, measurements)).toBe(translationHeightFlowRootStyleOverrides);

        // inner BFC (flow-root) 隔断后代浮动。
        floatChild.remove();
        const bfcBox = document.createElement('div');
        const hiddenFloat = document.createElement('span');
        bfcBox.appendChild(hiddenFloat);
        plain.appendChild(bfcBox);
        styleOverrides.set(bfcBox, {display: 'flow-root'});
        styleOverrides.set(hiddenFloat, {cssFloat: 'left'});
        measurements.invalidate();
        expect(resolveTranslationHeightStyleOverrides(plain, plain, measurements)).toBe(translationHeightStyleOverrides);

        // 超过深度 3 的后代浮动不受扫描影响；以及 childStyle 为 undefined 的容错分支。
        bfcBox.remove();
        const d1 = document.createElement('div');
        const d2 = document.createElement('div');
        const d3 = document.createElement('div');
        const d4 = document.createElement('span');
        d3.appendChild(d4);
        d2.appendChild(d3);
        d1.appendChild(d2);
        plain.appendChild(d1);
        styleOverrides.set(d4, {cssFloat: 'left'});
        measurements.invalidate();
        expect(resolveTranslationHeightStyleOverrides(plain, plain, measurements)).toBe(translationHeightStyleOverrides);

        // 覆盖 childStyle 缺失与 overflowX/overflowY 回退到 overflow 以及 getFloatValue 空字符串。
        const orphan = document.createElement('div');
        styleOverrides.set(plain, {display: 'block', overflow: '', overflowX: '', overflowY: '', cssFloat: '', floatProp: '', columnCount: ''});
        plain.replaceChildren(orphan);
        const origGetComputedStyle = (window as {getComputedStyle: (el: HTMLElement) => CSSStyleDeclaration}).getComputedStyle;
        Object.defineProperty(window, 'getComputedStyle', {
            configurable: true,
            value: (el: HTMLElement) => el === orphan ? undefined : origGetComputedStyle(el),
        });
        measurements.invalidate();
        expect(resolveTranslationHeightStyleOverrides(plain, plain, measurements)).toBe(translationHeightStyleOverrides);

        // 覆盖子元素 display/position 为空字符串时的默认值分支。
        const blankChild = document.createElement('div');
        styleOverrides.set(blankChild, {display: '', position: '', cssFloat: '', floatProp: ''});
        Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: origGetComputedStyle});
        plain.replaceChildren(blankChild);
        measurements.invalidate();
        expect(resolveTranslationHeightStyleOverrides(plain, plain, measurements)).toBe(translationHeightStyleOverrides);
    });

    it('cssFloat/overflowX/contain/columnCount 惰性缓存字段读取正常', () => {
        const {navTop, styleOverrides} = floatNavFixture();
        styleOverrides.set(navTop, {cssFloat: 'left', overflowX: 'auto', contain: 'paint', columnCount: '3'});
        const measurements = createTranslationLayoutMeasurements();
        const snap = measurements.style(navTop)!;
        expect(snap.cssFloat).toBe('left');
        expect(snap.overflowX).toBe('auto');
        expect(snap.contain).toBe('paint');
        expect(snap.columnCount).toBe('3');
    });
});
