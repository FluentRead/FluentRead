import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
    computeImageContentRect,
    createHybridCompositor,
    HYBRID_COMPOSITOR_CANVAS_CLASS,
    HYBRID_COMPOSITOR_CLIP_CLASS,
    HYBRID_COMPOSITOR_HIT_LAYER_CLASS,
    HYBRID_COMPOSITOR_HIT_REGION_CLASS,
    HYBRID_COMPOSITOR_HOST_ATTR,
    HYBRID_COMPOSITOR_HOST_CLASS,
    HYBRID_COMPOSITOR_STAGE_CLASS,
    HYBRID_COMPOSITOR_TOOLTIP_CLASS,
    type HybridCompositeExportCallback,
    type HybridImageRenderPlan,
} from '@/src/features/image-translation/content/hybridCompositor';

type EventHandler = (event?: unknown) => void;

interface MockStyle {
    [key: string]: string;
}

class MockElement {
    tagName: string;
    className = '';
    textContent = '';
    hidden = false;
    tabIndex = -1;
    title = '';
    style: MockStyle = {};
    attrs = new Map<string, string>();
    children: MockElement[] = [];
    parentNode: MockElement | null = null;
    listeners = new Map<string, Set<EventHandler>>();
    shadowRoot: MockShadowRoot | null = null;
    ownerDocument!: MockDocument;
    isConnected = true;
    rect = {left: 10, top: 20, width: 400, height: 200};
    removed = false;

    constructor(tagName: string, ownerDocument: MockDocument) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = ownerDocument;
    }

    setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
    }

    getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        this.attrs.delete(name);
    }

    attachShadow(_init: ShadowRootInit): ShadowRoot {
        const root = new MockShadowRoot();
        this.shadowRoot = root;
        return root as unknown as ShadowRoot;
    }

    append(...nodes: MockElement[]): void {
        for (const node of nodes) this.appendChild(node);
    }

    appendChild(node: MockElement): MockElement {
        node.parentNode = this;
        this.children.push(node);
        return node;
    }

    get parentElement(): MockElement | null {
        return this.parentNode;
    }

    closest(selector: string): MockElement | null {
        let cur: MockElement | null = this;
        const tagMatch = selector.match(/^([a-z0-9]+)(?:\[([a-z-]+)\])?$/iu);
        while (cur) {
            if (tagMatch) {
                const [, tag, attr] = tagMatch;
                if (cur.tagName === tag.toUpperCase() && (!attr || cur.attrs.has(attr))) return cur;
            }
            cur = cur.parentNode;
        }
        return null;
    }

    querySelectorAll(selector: string): MockElement[] {
        const result: MockElement[] = [];
        const visit = (el: MockElement) => {
            for (const child of el.children) {
                if (child.tagName === selector.toUpperCase()) result.push(child);
                visit(child);
            }
        };
        visit(this);
        return result;
    }

    insertBefore(node: MockElement, ref: MockElement): MockElement {
        node.parentNode = this;
        const index = this.children.indexOf(ref);
        if (index >= 0) this.children.splice(index, 0, node);
        else this.children.push(node);
        return node;
    }

    remove(): void {
        this.removed = true;
        if (this.parentNode) {
            const idx = this.parentNode.children.indexOf(this);
            if (idx >= 0) this.parentNode.children.splice(idx, 1);
            this.parentNode = null;
        }
    }

    addEventListener(type: string, handler: EventHandler): void {
        let set = this.listeners.get(type);
        if (!set) this.listeners.set(type, set = new Set());
        set.add(handler);
    }

    removeEventListener(type: string, handler: EventHandler): void {
        this.listeners.get(type)?.delete(handler);
    }

    dispatch(type: string): void {
        for (const handler of Array.from(this.listeners.get(type) ?? [])) handler();
    }

    getBoundingClientRect(): DOMRect {
        return this.rect as DOMRect;
    }
}

class MockCanvas extends MockElement {
    width = 0;
    height = 0;
    ctx: MockContext2D | null;

    constructor(ownerDocument: MockDocument, ctx: MockContext2D | null) {
        super('canvas', ownerDocument);
        this.ctx = ctx;
    }

    getContext(_kind: string): MockContext2D | null {
        return this.ctx;
    }
}

class MockShadowRoot {
    children: MockElement[] = [];

    append(...nodes: MockElement[]): void {
        this.children.push(...nodes);
    }
}

class MockDocument {
    documentElement: MockElement;
    canvasCtx: MockContext2D | null;

    constructor(canvasCtx: MockContext2D | null) {
        this.canvasCtx = canvasCtx;
        this.documentElement = new MockElement('html', this);
    }

    createElement(tag: string): MockElement {
        if (tag.toLowerCase() === 'canvas') return new MockCanvas(this, this.canvasCtx);
        return new MockElement(tag, this);
    }
}

interface DrawOp {
    readonly op: string;
    readonly args: unknown[];
    readonly style?: string;
    readonly font?: string;
    readonly align?: string;
    readonly baseline?: string;
    readonly lineWidth?: number;
}

class MockContext2D {
    ops: DrawOp[] = [];
    fillStyle = '';
    strokeStyle = '';
    font = '';
    textBaseline = '';
    textAlign = '';
    lineWidth = 1;
    lineJoin = '';
    measureCharWidth = 10;

    setTransform(...args: number[]): void {
        this.ops.push({op: 'setTransform', args});
    }

    clearRect(...args: number[]): void {
        this.ops.push({op: 'clearRect', args});
    }

    beginPath(): void {
        this.ops.push({op: 'beginPath', args: []});
    }

    rect(...args: number[]): void {
        this.ops.push({op: 'rect', args});
    }

    clip(): void {
        this.ops.push({op: 'clip', args: []});
    }

    fillRect(...args: number[]): void {
        this.ops.push({op: 'fillRect', args, style: this.fillStyle});
    }

    drawImage(...args: unknown[]): void {
        this.ops.push({op: 'drawImage', args});
    }

    save(): void {
        this.ops.push({op: 'save', args: []});
    }

    restore(): void {
        this.ops.push({op: 'restore', args: []});
    }

    measureText(text: string): {width: number} {
        return {width: text.length * this.measureCharWidth};
    }

    strokeText(...args: unknown[]): void {
        this.ops.push({
            op: 'strokeText',
            args,
            style: this.strokeStyle,
            font: this.font,
            align: this.textAlign,
            baseline: this.textBaseline,
            lineWidth: this.lineWidth,
        });
    }

    fillText(...args: unknown[]): void {
        this.ops.push({
            op: 'fillText',
            args,
            style: this.fillStyle,
            font: this.font,
            align: this.textAlign,
            baseline: this.textBaseline,
        });
    }
}

class MockResizeObserver {
    static instances: MockResizeObserver[] = [];
    callback: () => void;
    observed: unknown[] = [];
    disconnected = false;

    constructor(callback: () => void) {
        this.callback = callback;
        MockResizeObserver.instances.push(this);
    }

    observe(target: unknown): void {
        this.observed.push(target);
    }

    disconnect(): void {
        this.disconnected = true;
    }

    trigger(): void {
        this.callback();
    }
}

class MockMutationObserver {
    static instances: MockMutationObserver[] = [];
    callback: () => void;
    observed: Array<{target: unknown; options: MutationObserverInit}> = [];
    disconnected = false;

    constructor(callback: () => void) {
        this.callback = callback;
        MockMutationObserver.instances.push(this);
    }

    observe(target: unknown, options: MutationObserverInit): void {
        this.observed.push({target, options});
    }

    disconnect(): void {
        this.disconnected = true;
    }

    trigger(): void {
        this.callback();
    }
}

class MockIntersectionObserver {
    static instances: MockIntersectionObserver[] = [];
    callback: (entries: Array<{isIntersecting: boolean}>) => void;
    observed: unknown[] = [];
    disconnected = false;

    constructor(callback: (entries: Array<{isIntersecting: boolean}>) => void) {
        this.callback = callback;
        MockIntersectionObserver.instances.push(this);
    }

    observe(target: unknown): void {
        this.observed.push(target);
    }

    disconnect(): void {
        this.disconnected = true;
    }

    trigger(entries: Array<{isIntersecting: boolean}>): void {
        this.callback(entries);
    }
}

interface MockMediaQueryList {
    media: string;
    handlers: Set<EventHandler>;
    addEventListener: (type: string, handler: EventHandler, options?: {once?: boolean}) => void;
    removeEventListener: (type: string, handler: EventHandler) => void;
    fire: () => void;
}

class MockWindow {
    devicePixelRatio = 2;
    listeners = new Map<string, Set<EventHandler>>();
    mediaQueries: MockMediaQueryList[] = [];

    addEventListener(type: string, handler: EventHandler): void {
        let set = this.listeners.get(type);
        if (!set) this.listeners.set(type, set = new Set());
        set.add(handler);
    }

    removeEventListener(type: string, handler: EventHandler): void {
        this.listeners.get(type)?.delete(handler);
    }

    dispatch(type: string): void {
        for (const handler of Array.from(this.listeners.get(type) ?? [])) handler();
    }

    matchMedia(media: string): MediaQueryList {
        const handlers = new Set<EventHandler>();
        const onceMap = new Map<EventHandler, boolean>();
        const mql: MockMediaQueryList = {
            media,
            handlers,
            addEventListener: (_type, handler, opts) => {
                handlers.add(handler);
                onceMap.set(handler, Boolean(opts?.once));
            },
            removeEventListener: (_type, handler) => {
                handlers.delete(handler);
                onceMap.delete(handler);
            },
            fire: () => {
                for (const handler of Array.from(handlers)) {
                    if (onceMap.get(handler)) {
                        handlers.delete(handler);
                        onceMap.delete(handler);
                    }
                    handler();
                }
            },
        };
        this.mediaQueries.push(mql);
        return mql as unknown as MediaQueryList;
    }
}

const PNG_1PX_BASE64 = 'AQID';

function makePatch(overrides: Partial<HybridImageRenderPlan['texturePatches'][number]> = {}) {
    return {
        x: 5,
        y: 6,
        width: 20,
        height: 12,
        mimeType: 'image/png' as const,
        dataBase64: PNG_1PX_BASE64,
        ...overrides,
    };
}

function makeBitmap(width = 20, height = 12) {
    return {width, height, close: vi.fn()} as unknown as ImageBitmap;
}

function makePlan(overrides: Partial<HybridImageRenderPlan> = {}): HybridImageRenderPlan {
    return {
        width: 200,
        height: 100,
        isOpaquePage: true,
        mode: 'dirty-patches',
        vectorErases: [{x: 0, y: 0, width: 200, height: 100, fill: [255, 255, 255]}],
        highlightErases: [{x: 10, y: 10, width: 80, height: 20, background: [255, 255, 255], highlight: [252, 253, 7]}],
        texturePatches: [],
        textBlocks: [
            {
                id: 1,
                text: 'Hello',
                sourceText: 'Original',
                bbox: {x0: 10, y0: 10, x1: 110, y1: 30},
                align: 'left',
                fontSize: 14,
                lineHeight: 18,
                fontWeight: 700,
                fontStyle: 'serif',
                color: 'rgb(17, 24, 39)',
                strokeColor: 'rgb(255, 255, 255)',
                drawStroke: false,
            },
        ],
        ...overrides,
    };
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

let ctx: MockContext2D;
let doc: MockDocument;
let win: MockWindow;
let img: MockElement;
let createBitmapMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    MockResizeObserver.instances = [];
    MockMutationObserver.instances = [];
    MockIntersectionObserver.instances = [];
    ctx = new MockContext2D();
    doc = new MockDocument(ctx);
    win = new MockWindow();
    img = new MockElement('img', doc);
    img.setAttribute('src', 'https://example.com/a.png');
    doc.documentElement.appendChild(img);
    createBitmapMock = vi.fn(async () => makeBitmap());

    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.stubGlobal('MutationObserver', MockMutationObserver);
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    vi.stubGlobal('createImageBitmap', createBitmapMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('createHybridCompositor', () => {
    it('挂载隔离 Shadow DOM 并使用 fr-/fluent- 前缀与无裸 hex 样式，卸载时完整清理', () => {
        const customContainer = new MockElement('div', doc);
        doc.documentElement.appendChild(customContainer);
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {
            container: customContainer as unknown as HTMLElement,
            zIndex: 999,
            theme: 'dark',
            enableHitLayer: true,
        });

        const host = compositor.host as unknown as MockElement;
        expect(host.className).toBe(HYBRID_COMPOSITOR_HOST_CLASS);
        expect(host.getAttribute('data-fluent-read-ui')).toBe(HYBRID_COMPOSITOR_HOST_ATTR);
        expect(host.getAttribute('data-theme')).toBe('dark');
        expect(host.getAttribute('data-fr-hybrid-visible')).toBe('true');
        expect(host.style.zIndex).toBe('999');
        expect(host.style.display).toBe('none');
        expect(host.style.overflow).toBe('visible');
        expect(customContainer.children).toContain(host);

        const [styleEl, clipEl, tooltipEl] = host.shadowRoot!.children;
        expect(clipEl.className).toBe(HYBRID_COMPOSITOR_CLIP_CLASS);
        expect(tooltipEl.className).toBe(HYBRID_COMPOSITOR_TOOLTIP_CLASS);
        const [stageEl] = clipEl.children;
        expect(stageEl.className).toBe(HYBRID_COMPOSITOR_STAGE_CLASS);
        const [canvasEl, hitLayerEl] = stageEl.children;
        expect(canvasEl.className).toBe(HYBRID_COMPOSITOR_CANVAS_CLASS);
        expect(canvasEl.getAttribute('aria-hidden')).toBe('true');
        expect(hitLayerEl.className).toBe(HYBRID_COMPOSITOR_HIT_LAYER_CLASS);
        // 仅校验组件自身样式段不含裸 #hex（shadow-tokens.css 自身是权威色值定义源）且不含 transition: all。
        const componentCss = styleEl.textContent.slice(styleEl.textContent.indexOf(`.${HYBRID_COMPOSITOR_CLIP_CLASS}`));
        expect(componentCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
        expect(componentCss).not.toMatch(/transition:\s*all/i);
        expect(styleEl.textContent).toContain('--fr-color-surface');

        compositor.destroy();
        compositor.destroy();
        expect(compositor.isDestroyed()).toBe(true);
        expect(host.removed).toBe(true);
        expect((compositor.canvas as unknown as MockCanvas).width).toBe(0);
        expect((compositor.canvas as unknown as MockCanvas).height).toBe(0);
        expect(MockResizeObserver.instances[0].disconnected).toBe(true);
        expect(MockMutationObserver.instances).toHaveLength(1);
        expect(MockMutationObserver.instances[0].disconnected).toBe(true);
        expect(win.listeners.get('scroll')?.size ?? 0).toBe(0);
        expect(win.listeners.get('resize')?.size ?? 0).toBe(0);
        expect(win.mediaQueries[0].handlers.size).toBe(0);
    });

    it('按原生 DPR 缩放画布并严格按纯色擦除→高亮→纹理补丁→条件描边矢量文本（对齐 textBlockDraw 语义）顺序绘制', async () => {
        const patchBitmap = makeBitmap(20, 12);
        createBitmapMock.mockResolvedValueOnce(patchBitmap);
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement);

        await compositor.updatePlan(makePlan({
            texturePatches: [makePatch({dataBase64: `data:image/png;base64,${PNG_1PX_BASE64}`})],
            textBlocks: [
                {
                    id: 1,
                    text: 'NoStroke',
                    bbox: {x0: 10, y0: 10, x1: 110, y1: 30},
                    align: 'left',
                    fontSize: 14,
                    lineHeight: 18,
                    fontWeight: 400,
                    fontStyle: 'sans',
                    color: 'rgb(0, 0, 0)',
                    strokeColor: 'rgb(255, 255, 255)',
                    drawStroke: false,
                },
                {
                    id: 2,
                    text: 'WithStroke',
                    bbox: {x0: 20, y0: 40, x1: 180, y1: 60},
                    align: 'center',
                    fontSize: 10,
                    lineHeight: 0,
                    fontWeight: 700,
                    fontStyle: 'serif',
                    fontFamily: '"Custom Serif", serif',
                    color: 'rgb(10, 10, 10)',
                    strokeColor: 'rgb(255, 255, 255)',
                    drawStroke: true,
                },
                {
                    id: 3,
                    text: 'ExplicitStroke',
                    bbox: {x0: 10, y0: 70, x1: 190, y1: 95},
                    align: 'right',
                    fontSize: 12,
                    lineHeight: 16,
                    fontWeight: 600,
                    fontStyle: 'mono',
                    color: 'rgb(20, 20, 20)',
                    strokeColor: 'rgb(255, 255, 255)',
                    drawStroke: true,
                    strokeWidth: 2.5,
                    lines: ['Line A', 'Line B'],
                },
                {
                    id: 4,
                    text: 'HighlightTop',
                    bbox: {x0: 0, y0: 0, x1: 220, y1: 60},
                    align: 'left',
                    fontSize: 12,
                    lineHeight: 15,
                    fontWeight: 400,
                    fontStyle: 'sans',
                    color: 'rgb(0, 0, 0)',
                    preserveHighlight: true,
                    lines: ['H1', 'H2'],
                },
                {
                    id: 5,
                    text: '',
                    bbox: {x0: 0, y0: 0, x1: 10, y1: 10},
                    align: 'left',
                    fontSize: 12,
                    lineHeight: 15,
                    fontWeight: 400,
                    fontStyle: 'sans',
                    color: 'rgb(0, 0, 0)',
                },
            ],
        }));

        expect(compositor.getStats()).toEqual({
            dpr: 2,
            canvasWidth: 800,
            canvasHeight: 400,
            decodedPatchCount: 1,
            drawCount: 1,
            visible: true,
        });

        const blobArg = createBitmapMock.mock.calls[0][0] as Blob;
        expect(blobArg).toBeInstanceOf(Blob);
        expect(blobArg.type).toBe('image/png');
        expect(new Uint8Array(await blobArg.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));

        const opOrder = ctx.ops.map((entry) => entry.op);
        expect(opOrder).toEqual([
            'setTransform', 'clearRect',
            'save', 'beginPath', 'rect', 'clip', 'setTransform',
            'fillRect', // vectorErases
            'fillRect', // highlightErases
            'drawImage', // texturePatches
            'save', 'beginPath', 'rect', 'clip', 'fillText', 'restore', // NoStroke
            'save', 'beginPath', 'rect', 'clip', 'strokeText', 'fillText', 'restore', // WithStroke (default thin width)
            'save', 'beginPath', 'rect', 'clip', 'strokeText', 'strokeText', 'fillText', 'fillText', 'restore', // ExplicitStroke (all stroke before fill)
            'save', 'beginPath', 'rect', 'clip', 'fillText', 'fillText', 'restore', // HighlightTop (top-aligned multi-line)
            'restore',
        ]);
        expect(ctx.ops[6].args).toEqual([4, 0, 0, 4, 0, 0]);
        expect(ctx.ops[7].style).toBe('rgb(255, 255, 255)');
        expect(ctx.ops[8].style).toBe('rgb(252, 253, 7)');
        expect(ctx.ops[9].args).toEqual([patchBitmap, 5, 6, 20, 12]);
        const strokeOps = ctx.ops.filter((op) => op.op === 'strokeText');
        expect(strokeOps[0].lineWidth).toBeCloseTo(0.4); // Math.max(0.35, 10 * 0.04)
        expect(strokeOps[0].font).toContain('"Custom Serif", serif');
        expect(strokeOps[0].baseline).toBe('middle');
        expect(strokeOps[0].args).toEqual(['WithStroke', 100, 50]); // vertically centered in [40, 60]
        expect(strokeOps[1].lineWidth).toBe(2.5);
        expect(strokeOps[1].args).toEqual(['Line A', 190, 74.5]);
        expect(strokeOps[2].args).toEqual(['Line B', 190, 90.5]);
        const fillOps = ctx.ops.filter((op) => op.op === 'fillText');
        expect(fillOps.at(-2)?.args).toEqual(['H1', 0, 7.5]); // preserveHighlight multi-line top-aligned: 0 + 15 * 0.5
        expect(fillOps.at(-1)?.args).toEqual(['H2', 0, 22.5]);

        // 二次 updatePlan 尺寸不变时仍应重绘一次且关闭旧位图。
        await compositor.updatePlan(makePlan({texturePatches: []}));
        expect(patchBitmap.close).toHaveBeenCalledTimes(1);
        expect(compositor.getStats().decodedPatchCount).toBe(0);
        expect(compositor.getStats().drawCount).toBe(2);
    });

    it('支持换行与空段落折行、非正 DPR 归一化以及 DPR 变更自动重绘', async () => {
        ctx.measureCharWidth = 10;
        let dpr = 0;
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {
            getDevicePixelRatio: () => dpr,
        });
        await compositor.updatePlan(makePlan({
            vectorErases: [],
            highlightErases: [],
            textBlocks: [{
                id: 1,
                text: 'abc def \n\nxyz \n1234 ',
                bbox: {x0: 0, y0: 0, x1: 45, y1: 60},
                align: 'left',
                fontSize: 12,
                lineHeight: 14,
                fontWeight: 400,
                fontStyle: 'sans',
                color: 'rgb(0, 0, 0)',
            }],
        }));
        expect(compositor.getStats().dpr).toBe(1);
        expect(compositor.getStats().canvasWidth).toBe(400);
        const drawn = ctx.ops.filter((op) => op.op === 'fillText').map((op) => op.args[0]);
        expect(drawn).toEqual(['abc', 'def', '', 'xyz', '1234']);

        // 切换至 2x Retina 应重新监听新分辨率并重绘。
        dpr = 2;
        win.mediaQueries[0].fire();
        expect(win.mediaQueries.length).toBe(2);
        expect(win.mediaQueries[1].media).toBe('(resolution: 2dppx)');
        expect(compositor.getStats().canvasWidth).toBe(800);
        expect(compositor.getStats().drawCount).toBe(2);

        // 卸载后再次触发（极端队列竞态）必须无副作用。
        const staleHandler = win.mediaQueries[1];
        const savedFire = Array.from(staleHandler.handlers)[0];
        compositor.destroy();
        savedFire();
        expect(win.mediaQueries.length).toBe(2);
    });

    it('支持 0ms 原译切换且不重复解码或重绘，并在零尺寸/空上下文/无效计划下安全跳过', async () => {
        const decode = vi.fn(async () => makeBitmap());
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {
            decodeBitmap: decode,
            enableHitLayer: true,
        });
        await compositor.updatePlan(makePlan({texturePatches: [makePatch()]}));
        const host = compositor.host as unknown as MockElement;
        const tooltip = host.shadowRoot!.children[2];
        const hitLayer = host.shadowRoot!.children[1].children[0].children[1];
        const region = hitLayer.children[0];
        region.dispatch('pointerenter');
        expect(tooltip.hidden).toBe(false);

        const drawsBefore = compositor.getStats().drawCount;
        compositor.showOriginal(true);
        expect(compositor.isVisible()).toBe(false);
        expect(host.style.display).toBe('none');
        expect(host.getAttribute('data-fr-hybrid-visible')).toBe('false');
        expect(tooltip.hidden).toBe(true);

        compositor.setVisible(false);
        compositor.showOriginal(false);
        expect(compositor.isVisible()).toBe(true);
        expect(host.style.display).toBe('block');
        expect(decode).toHaveBeenCalledTimes(1);
        expect(compositor.getStats().drawCount).toBe(drawsBefore);

        // 零尺寸与无效计划尺寸安全跳过绘制。
        img.rect = {left: 0, top: 0, width: 0, height: 0};
        compositor.syncLayout();
        expect(host.style.display).toBe('none');
        await compositor.updatePlan(makePlan({width: 0, height: 0}));
        img.rect = {left: 0, top: 0, width: 400, height: 200};
        compositor.syncLayout();
        expect(compositor.getStats().drawCount).toBe(drawsBefore);

        // 2D 上下文缺失时不抛错。
        (compositor.canvas as unknown as MockCanvas).ctx = null;
        await compositor.updatePlan(makePlan());
        expect(compositor.getStats().drawCount).toBe(drawsBefore);

        compositor.destroy();
        compositor.setVisible(false);
        compositor.syncLayout();
    });

    it('可选命中层支持无障碍属性、缩放字号、可复制文本、不被裁切的原文 tooltip 与计划替换清理', async () => {
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {enableHitLayer: true});
        await compositor.updatePlan(makePlan({
            textBlocks: [
                {
                    id: 10,
                    text: '你好',
                    sourceText: 'Hello',
                    bbox: {x0: 20, y0: 10, x1: 100, y1: 30},
                    align: 'left',
                    fontSize: 12,
                    lineHeight: 0,
                    fontWeight: 400,
                    fontStyle: 'sans',
                    color: 'rgb(0,0,0)',
                },
                {
                    id: 11,
                    text: 'NoSource',
                    bbox: {x0: 20, y0: 40, x1: 100, y1: 60},
                    align: 'left',
                    fontSize: 12,
                    lineHeight: 16,
                    fontWeight: 400,
                    fontStyle: 'sans',
                    color: 'rgb(0,0,0)',
                },
                {
                    id: 12,
                    text: '',
                    bbox: {x0: 0, y0: 0, x1: 10, y1: 10},
                    align: 'left',
                    fontSize: 12,
                    lineHeight: 16,
                    fontWeight: 400,
                    fontStyle: 'sans',
                    color: 'rgb(0,0,0)',
                },
            ],
        }));

        const host = compositor.host as unknown as MockElement;
        const tooltip = host.shadowRoot!.children[2];
        const hitLayer = host.shadowRoot!.children[1].children[0].children[1];
        expect(hitLayer.children.length).toBe(2); // tooltip lives outside clip/stage!
        const [first, second] = hitLayer.children;
        expect(first.className).toBe(HYBRID_COMPOSITOR_HIT_REGION_CLASS);
        expect(first.getAttribute('role')).toBe('region');
        expect(first.getAttribute('data-fr-block-id')).toBe('10');
        expect(first.getAttribute('aria-label')).toBe('你好');
        expect(first.getAttribute('data-fr-source-text')).toBe('Hello');
        expect(first.title).toBe('你好\nHello');
        expect(first.textContent).toBe('你好');
        expect(first.style.left).toBe('10%');
        expect(first.style.width).toBe('40%');
        // img rect 400x200 vs plan 200x100 => scale 2x => 12 * 2 = 24px
        expect(first.style.fontSize).toBe('24.00px');
        expect(first.style.lineHeight).toBe('30.00px');
        expect(second.getAttribute('data-fr-source-text')).toBeNull();
        expect(second.title).toBe('NoSource');

        first.dispatch('pointerenter');
        expect(tooltip.hidden).toBe(false);
        expect(tooltip.textContent).toBe('Hello');
        expect(first.getAttribute('data-fr-tooltip-open')).toBe('true');
        first.dispatch('pointerleave');
        expect(tooltip.hidden).toBe(true);
        expect(first.getAttribute('data-fr-tooltip-open')).toBeNull();

        first.dispatch('focus');
        expect(tooltip.hidden).toBe(false);
        first.dispatch('blur');
        expect(tooltip.hidden).toBe(true);

        // 替换计划会移除旧区域并解绑旧监听器。
        await compositor.updatePlan(makePlan({textBlocks: []}));
        expect(hitLayer.children).toEqual([]);
        expect(first.listeners.get('pointerenter')?.size ?? 0).toBe(0);
    });

    it('按并发上限解码补丁并在替换取消、销毁取消、尺寸不匹配与解码失败时防泄漏关闭全部位图', async () => {
        // 1. 并发窗口 + 乱序完成 + 替换计划取消上一代
        const resolvers: Array<(value: ImageBitmap) => void> = [];
        const decode = vi.fn(() => new Promise<ImageBitmap>((resolve) => {resolvers.push(resolve);}));
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {
            decodeBitmap: decode,
            decodeConcurrency: 2,
        });

        const firstTask = compositor.updatePlan(makePlan({
            texturePatches: [makePatch({x: 1}), makePatch({x: 2}), makePatch({x: 3})],
        }));
        const firstRejected = expect(firstTask).rejects.toMatchObject({name: 'AbortError'});
        await flushMicrotasks();
        expect(decode).toHaveBeenCalledTimes(2);

        const replacementBitmap = makeBitmap();
        const secondTask = compositor.updatePlan(makePlan({
            texturePatches: [makePatch({x: 9})],
        }));
        await flushMicrotasks();
        const lateFirstA = makeBitmap();
        const lateFirstB = makeBitmap();
        resolvers[0](lateFirstA);
        resolvers[1](lateFirstB);
        resolvers[2](replacementBitmap);
        await firstRejected;
        await secondTask;
        expect(lateFirstA.close).toHaveBeenCalledTimes(1);
        expect(lateFirstB.close).toHaveBeenCalledTimes(1);
        expect(replacementBitmap.close).not.toHaveBeenCalled();

        // 2. 尺寸不匹配时关闭异常位图及同窗已解码位图
        let r0!: (v: ImageBitmap) => void;
        let r1!: (v: ImageBitmap) => void;
        decode.mockReset();
        decode
            .mockImplementationOnce(() => new Promise<ImageBitmap>((resolve) => {r0 = resolve;}))
            .mockImplementationOnce(() => new Promise<ImageBitmap>((resolve) => {r1 = resolve;}));
        const mismatchTask = compositor.updatePlan(makePlan({
            texturePatches: [makePatch({width: 20, height: 12}), makePatch({width: 20, height: 12})],
        }));
        const mismatchRejected = expect(mismatchTask).rejects.toThrow('译图补丁尺寸不匹配');
        await flushMicrotasks();
        const wrong = makeBitmap(10, 12);
        const sibling = makeBitmap(20, 12);
        r1(sibling);
        await flushMicrotasks();
        r0(wrong);
        await mismatchRejected;
        expect(wrong.close).toHaveBeenCalledTimes(1);
        expect(sibling.close).toHaveBeenCalledTimes(1);
        expect(replacementBitmap.close).not.toHaveBeenCalled();

        // 3. 解码中 destroy() 取消任务并关闭迟到位图与先前活跃位图
        let rDestroy!: (v: ImageBitmap) => void;
        decode.mockReset();
        decode.mockImplementationOnce(() => new Promise<ImageBitmap>((resolve) => {rDestroy = resolve;}));
        const pendingDestroyTask = compositor.updatePlan(makePlan({texturePatches: [makePatch()]}));
        const pendingDestroyRejected = expect(pendingDestroyTask).rejects.toMatchObject({name: 'AbortError'});
        await flushMicrotasks();
        compositor.destroy();
        const afterDestroyBitmap = makeBitmap();
        rDestroy(afterDestroyBitmap);
        await pendingDestroyRejected;
        expect(afterDestroyBitmap.close).toHaveBeenCalledTimes(1);
        expect(replacementBitmap.close).toHaveBeenCalledTimes(1);
        await expect(compositor.updatePlan(makePlan())).rejects.toThrow('destroyed');
    });

    it('解码同一微任务内先于 await 完成且遇错时仍可安全取消并关闭迟到位图', async () => {
        const decode = vi.fn();
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {decodeBitmap: decode});

        // 同微任务中在 await entry.promise 前置 aborted。
        let pending!: (v: ImageBitmap) => void;
        decode
            .mockImplementationOnce(async () => {
                throw new Error('decode-boom');
            })
            .mockImplementationOnce(() => new Promise<ImageBitmap>((resolve) => {pending = resolve;}));
        await expect(compositor.updatePlan(makePlan({
            texturePatches: [makePatch(), makePatch(), makePatch()],
        }))).rejects.toThrow('decode-boom');
        const late = makeBitmap();
        pending(late);
        await flushMicrotasks();
        expect(late.close).toHaveBeenCalledTimes(1);

        // 同步销毁导致微任务尚未调用 decodeBitmap：应跳过解码并直接拒绝。
        decode.mockReset();
        const preTask = compositor.updatePlan(makePlan({texturePatches: [makePatch()]}));
        compositor.destroy();
        await expect(preTask).rejects.toMatchObject({name: 'AbortError'});
        expect(decode).not.toHaveBeenCalled();

        // 解码完成同一微任务内销毁也必须关闭位图。
        const img2 = new MockElement('img', doc);
        doc.documentElement.appendChild(img2);
        const c2 = createHybridCompositor(img2 as unknown as HTMLImageElement, {decodeBitmap: decode});
        const resolved = makeBitmap();
        decode.mockReset();
        decode.mockImplementationOnce(() => Promise.resolve(resolved).then((value) => {
            queueMicrotask(() => c2.destroy());
            return value;
        }));
        await expect(c2.updatePlan(makePlan({texturePatches: [makePatch()]}))).rejects.toMatchObject({name: 'AbortError'});
        expect(resolved.close).toHaveBeenCalledTimes(1);

        // 解码槽位已通过内部校验返回，但在外层 await 恢复前被 destroy() 中断（命中外层位图关闭分支）。
        const img3 = new MockElement('img', doc);
        doc.documentElement.appendChild(img3);
        const c3 = createHybridCompositor(img3 as unknown as HTMLImageElement, {decodeBitmap: decode});
        const lateRaceBitmap = makeBitmap();
        decode.mockReset();
        decode.mockImplementationOnce(async () => {
            queueMicrotask(() => queueMicrotask(() => c3.destroy()));
            return lateRaceBitmap;
        });
        await expect(c3.updatePlan(makePlan({texturePatches: [makePatch()]}))).rejects.toMatchObject({name: 'AbortError'});
        expect(lateRaceBitmap.close).toHaveBeenCalledTimes(1);

        // 零补丁计划在同步被销毁取代时仍拒绝为 AbortError。
        const img4 = new MockElement('img', doc);
        doc.documentElement.appendChild(img4);
        const c4 = createHybridCompositor(img4 as unknown as HTMLImageElement, {decodeBitmap: decode});
        const zeroPatchTask = c4.updatePlan(makePlan({texturePatches: []}));
        c4.destroy();
        await expect(zeroPatchTask).rejects.toMatchObject({name: 'AbortError'});
    });

    it('跟踪 ResizeObserver、单节点 MutationObserver（无整页 subtree 观察）、IntersectionObserver 与视口事件并自动销毁', async () => {
        const onAutoDestroy = vi.fn();
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {
            trackIntersection: true,
            onAutoDestroy,
        });
        await compositor.updatePlan(makePlan());
        const host = compositor.host as unknown as MockElement;
        expect(compositor.getStats().drawCount).toBe(1);
        expect(MockMutationObserver.instances).toHaveLength(1);
        expect(MockMutationObserver.instances[0].observed[0].options.subtree).toBeUndefined();

        // 纯滚动位移不触发重绘。
        img.rect = {left: 50, top: 80, width: 400, height: 200};
        win.dispatch('scroll');
        expect(host.style.left).toBe('50px');
        expect(host.style.top).toBe('80px');
        expect(compositor.getStats().drawCount).toBe(1);

        // ResizeObserver 改变尺寸触发重绘。
        img.rect = {left: 50, top: 80, width: 500, height: 250};
        MockResizeObserver.instances[0].trigger();
        expect(compositor.getStats().canvasWidth).toBe(1000);
        expect(compositor.getStats().drawCount).toBe(2);

        // IntersectionObserver 离屏隐藏、空条目忽略、入屏恢复。
        const intersection = MockIntersectionObserver.instances[0];
        intersection.trigger([]);
        expect(host.style.display).toBe('block');
        intersection.trigger([{isIntersecting: false}]);
        expect(host.style.display).toBe('none');
        intersection.trigger([{isIntersecting: true}]);
        expect(host.style.display).toBe('block');

        // style 属性变更同步布局而不销毁。
        const [attrObs] = MockMutationObserver.instances;
        attrObs.trigger();
        expect(compositor.isDestroyed()).toBe(false);

        // src 变化触发 source-changed 自动销毁。
        img.setAttribute('src', 'https://example.com/b.png');
        attrObs.trigger();
        expect(compositor.isDestroyed()).toBe(true);
        expect(onAutoDestroy).toHaveBeenCalledWith('source-changed');

        // 另一实例测试 <picture><source> / detach 通过轻量生命周期检查自动销毁。
        const onDetach = vi.fn();
        const pic = new MockElement('picture', doc);
        const srcEl = new MockElement('source', doc);
        srcEl.setAttribute('srcset', 'https://example.com/v1.webp');
        srcEl.setAttribute('media', '(min-width: 800px)');
        srcEl.setAttribute('type', 'image/webp');
        const img2 = new MockElement('img', doc);
        img2.isConnected = true;
        pic.append(srcEl, img2);
        doc.documentElement.appendChild(pic);
        const c2 = createHybridCompositor(img2 as unknown as HTMLImageElement, {onAutoDestroy: onDetach});
        img2.isConnected = false;
        c2.syncLayout();
        expect(c2.isDestroyed()).toBe(true);
        expect(onDetach).toHaveBeenCalledWith('detached');

        const onPictureChange = vi.fn();
        const img3 = new MockElement('img', doc);
        img3.isConnected = true;
        pic.append(img3);
        const c3 = createHybridCompositor(img3 as unknown as HTMLImageElement, {onAutoDestroy: onPictureChange});
        srcEl.setAttribute('srcset', 'https://example.com/v2.webp');
        c3.syncLayout();
        expect(c3.isDestroyed()).toBe(true);
        expect(onPictureChange).toHaveBeenCalledWith('source-changed');
    });

    it('exportCompositeBlob 委托回调并剥离已解码补丁 base64，同时覆盖全部异常分支', async () => {
        const patchBitmap = makeBitmap();
        const expectedBlob = new Blob([new Uint8Array([7, 8])], {type: 'image/png'});
        const onExportComposite = vi.fn<HybridCompositeExportCallback>(async () => expectedBlob);
        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {
            decodeBitmap: async () => patchBitmap,
            onExportComposite,
            trackViewport: false,
        });

        await expect(compositor.exportCompositeBlob()).rejects.toThrow('No render plan');
        await compositor.updatePlan(makePlan({texturePatches: [makePatch()]}));

        const abortController = new AbortController();
        const blob = await compositor.exportCompositeBlob(abortController.signal);
        expect(blob).toBe(expectedBlob);
        expect(onExportComposite).toHaveBeenCalledTimes(1);
        const req = onExportComposite.mock.calls[0][0];
        expect(req.width).toBe(200);
        expect(req.height).toBe(100);
        expect(req.patchBitmaps).toEqual([patchBitmap]);
        expect(req.plan.texturePatches[0].dataBase64).toBe('');

        abortController.abort();
        await expect(compositor.exportCompositeBlob(abortController.signal)).rejects.toMatchObject({name: 'AbortError'});

        const noCallback = createHybridCompositor(img as unknown as HTMLImageElement);
        await noCallback.updatePlan(makePlan());
        await expect(noCallback.exportCompositeBlob()).rejects.toThrow('not configured');
        noCallback.destroy();

        compositor.destroy();
        await expect(compositor.exportCompositeBlob()).rejects.toThrow('destroyed');
    });

    it('在缺少观察者、matchMedia 或 window 的受限环境中平滑降级', async () => {
        vi.stubGlobal('ResizeObserver', undefined);
        vi.stubGlobal('MutationObserver', undefined);
        vi.stubGlobal('IntersectionObserver', undefined);
        vi.stubGlobal('window', undefined);

        const compositor = createHybridCompositor(img as unknown as HTMLImageElement, {
            trackIntersection: true,
        });
        await compositor.updatePlan(makePlan());
        expect(compositor.getStats().dpr).toBe(1);
        expect(compositor.getStats().canvasWidth).toBe(400);
        compositor.destroy();
        expect(compositor.isDestroyed()).toBe(true);
    });

    it('computeImageContentRect 覆盖 cover/contain/none/scale-down/fill、object-position 与 padding/border', () => {
        expect(computeImageContentRect(200, 100, 100, 100, {objectFit: 'contain'})).toEqual({
            contentX: 0, contentY: 0, contentWidth: 200, contentHeight: 100,
            x: 50, y: 0, width: 100, height: 100,
        });
        expect(computeImageContentRect(200, 100, 100, 100, {objectFit: 'cover', objectPosition: 'top'})).toEqual({
            contentX: 0, contentY: 0, contentWidth: 200, contentHeight: 100,
            x: 0, y: 0, width: 200, height: 200,
        });
        expect(computeImageContentRect(200, 100, 50, 40, {
            objectFit: 'none', objectPosition: 'right bottom',
            paddingLeft: 10, paddingRight: 10, borderTop: 5, borderBottom: 5,
        })).toEqual({
            contentX: 10, contentY: 5, contentWidth: 180, contentHeight: 90,
            x: 140, y: 55, width: 50, height: 40,
        });
        expect(computeImageContentRect(200, 100, 50, 40, {
            objectFit: 'scale-down', objectPosition: 'left 10px',
        })).toEqual({
            contentX: 0, contentY: 0, contentWidth: 200, contentHeight: 100,
            x: 0, y: 10, width: 50, height: 40,
        });
        expect(computeImageContentRect(100, 100, 200, 200, {
            objectFit: 'scale-down', objectPosition: '  ',
        })).toEqual({
            contentX: 0, contentY: 0, contentWidth: 100, contentHeight: 100,
            x: 0, y: 0, width: 100, height: 100,
        });
        expect(computeImageContentRect(100, 100, 100, 100, {
            objectFit: 'fill', objectPosition: 'center',
        })).toEqual({
            contentX: 0, contentY: 0, contentWidth: 100, contentHeight: 100,
            x: 0, y: 0, width: 100, height: 100,
        });
        expect(computeImageContentRect(100, 100, 100, 100, {
            objectFit: 'fill', objectPosition: 'invalid-token',
        })).toEqual({
            contentX: 0, contentY: 0, contentWidth: 100, contentHeight: 100,
            x: 0, y: 0, width: 100, height: 100,
        });
        expect(computeImageContentRect(10, 10, 100, 100, {paddingLeft: 10, paddingRight: 10})).toEqual({
            contentX: 10, contentY: 0, contentWidth: 0, contentHeight: 10,
            x: 10, y: 0, width: 0, height: 10,
        });
        // Negative/zero scale fallback
        expect(computeImageContentRect(100, 50, 100, 50, {scaleX: 0, scaleY: -1}).width).toBe(100);
    });

    it('managedByRuntime 支持 syncPresentation 外观/裁切/变换/容器迁移/link 穿透与 Alt 选择态切换', async () => {
        const link = new MockElement('a', doc);
        link.setAttribute('href', 'https://example.com');
        const linkedImg = new MockElement('img', doc);
        linkedImg.setAttribute('src', 'https://example.com/linked.png');
        link.appendChild(linkedImg);
        doc.documentElement.appendChild(link);
        const modal = new MockElement('dialog', doc);
        doc.documentElement.appendChild(modal);

        const prevGetComputed = (globalThis as unknown as Record<string, unknown>).getComputedStyle;
        vi.stubGlobal('getComputedStyle', () => ({
            objectFit: 'cover', objectPosition: '50% 0%',
            paddingTop: '4px', paddingRight: '4px', paddingBottom: '4px', paddingLeft: '4px',
            borderTopWidth: '2px', borderRightWidth: '2px', borderBottomWidth: '2px', borderLeftWidth: '2px',
        }));

        try {
            const onDestroy = vi.fn();
            let dpr = 2;
            const compositor = createHybridCompositor(linkedImg as unknown as HTMLImageElement, {
                enableHitLayer: true,
                managedByRuntime: true,
                getDevicePixelRatio: () => dpr,
                onAutoDestroy: onDestroy,
            });
            expect(MockResizeObserver.instances).toHaveLength(0);
            expect(MockMutationObserver.instances).toHaveLength(1);
            expect(MockMutationObserver.instances[0].observed[0].options.attributeFilter).toEqual(['src', 'srcset']);

            const host = compositor.host as unknown as MockElement;
            const clipLayer = host.shadowRoot!.children[1];
            const stage = clipLayer.children[0];
            const hitLayer = stage.children[1];
            expect(hitLayer.getAttribute('data-fr-link-passthrough')).toBe('true');

            // Alt key toggles selection mode while link passthrough is active; non-Alt ignored; blur clears.
            const fireWin = (type: string, key?: string) => {
                for (const fn of Array.from(win.listeners.get(type) ?? [])) fn({key});
            };
            fireWin('keydown', 'Shift');
            expect(hitLayer.getAttribute('data-fr-select-active')).toBeNull();
            fireWin('keydown', 'Alt');
            expect(hitLayer.getAttribute('data-fr-select-active')).toBe('true');
            fireWin('keyup', 'Shift');
            expect(hitLayer.getAttribute('data-fr-select-active')).toBe('true');
            fireWin('keyup', 'Alt');
            expect(hitLayer.getAttribute('data-fr-select-active')).toBeNull();
            fireWin('keydown', 'Alt');
            fireWin('blur');
            expect(hitLayer.getAttribute('data-fr-select-active')).toBeNull();

            await compositor.updatePlan(makePlan());
            expect(host.style.display).toBe('none'); // stageWidth still 0 before syncPresentation

            compositor.syncPresentation({
                visible: true, left: 20, top: 30, width: 400, height: 200,
                clipPath: 'inset(10px 0px 0px 0px)', opacity: 0.7,
                borderRadius: '12px', filter: 'contrast(1.1)', imageClipPath: 'circle(50%)',
                objectFit: 'cover', objectPosition: '50% 0%',
                theme: 'dark', container: modal as unknown as HTMLElement, zIndex: '100',
            });
            expect(host.parentNode).toBe(modal);
            expect(host.style.display).toBe('block');
            expect(host.style.zIndex).toBe('100');
            expect(host.getAttribute('data-theme')).toBe('dark');
            expect(clipLayer.style.clipPath).toBe('inset(10px 0px 0px 0px)');
            expect(stage.style.opacity).toBe('0.7');
            expect(stage.style.borderRadius).toBe('12px');
            expect(stage.style.filter).toBe('contrast(1.1)');
            expect(stage.style.clipPath).toBe('circle(50%)');

            // Style change without size change forces redraw; custom transform stage centers stage.
            const drawsBefore = compositor.getStats().drawCount;
            compositor.syncPresentation({
                visible: true, left: 20, top: 30, width: 400, height: 200,
                clipPath: 'inset(0px)', opacity: 1,
                objectFit: 'contain', objectPosition: '50% 50%',
            });
            expect(compositor.getStats().drawCount).toBe(drawsBefore + 1);

            compositor.syncPresentation({
                visible: true, left: 10, top: 10, width: 440, height: 280,
                clipPath: 'inset(0px)', opacity: 1,
                stageWidth: 400, stageHeight: 200,
                transform: 'rotate(10deg)',
                insideLink: false,
            });
            expect(stage.style.left).toBe('20px');
            expect(stage.style.top).toBe('40px');
            expect(stage.style.transform).toBe('rotate(10deg)');
            expect(hitLayer.getAttribute('data-fr-link-passthrough')).toBe('false');
            expect(win.listeners.get('keydown')?.size ?? 0).toBe(0);

            // Re-enable visible=false hides tooltip and host cleanly in managedByRuntime mode.
            compositor.setVisible(false);
            expect(host.style.display).toBe('none');
            compositor.syncPresentation({
                visible: false, left: 10, top: 10, width: 0, height: 0,
                clipPath: 'inset(0px)', opacity: 1,
            });

            // Restore visible + custom stage to test managedByRuntime DPR change + attrObserver.
            compositor.syncPresentation({
                visible: true, left: 10, top: 10, width: 400, height: 200,
                clipPath: 'inset(0px)', opacity: 1,
            });
            dpr = 3;
            win.mediaQueries[0].fire();
            expect(compositor.getStats().canvasWidth).toBe(1200);

            MockMutationObserver.instances[0].trigger();
            expect(compositor.isDestroyed()).toBe(false);

            // currentSrc change triggers source-changed auto-destroy in managedByRuntime mode.
            (linkedImg as unknown as {currentSrc?: string}).currentSrc = 'https://example.com/linked-v2.png';
            win.mediaQueries[1].fire();
            expect(compositor.isDestroyed()).toBe(true);
            expect(onDestroy).toHaveBeenCalledWith('source-changed');
            compositor.syncPresentation({
                visible: true, left: 0, top: 0, width: 100, height: 100, clipPath: 'none', opacity: 1,
            });

            // Standalone readComputedBoxStyle + non-link image.
            const standalone = createHybridCompositor(img as unknown as HTMLImageElement, {enableHitLayer: true});
            await standalone.updatePlan(makePlan());
            expect(standalone.getStats().drawCount).toBe(1);
            standalone.destroy();
        } finally {
            (globalThis as unknown as Record<string, unknown>).getComputedStyle = prevGetComputed;
        }
    });

    it('覆盖空 style 缺省、无属性 picture/source、零尺寸 tooltip 与重复 syncPresentation 分支', async () => {
        const pic = new MockElement('picture', doc);
        const bareSource = new MockElement('source', doc);
        const bareImg = new MockElement('img', doc);
        bareImg.rect = {left: 0, top: 0, width: 0, height: 0};
        pic.append(bareSource, bareImg);
        doc.documentElement.appendChild(pic);
        vi.stubGlobal('getComputedStyle', () => ({}));
        const c = createHybridCompositor(bareImg as unknown as HTMLImageElement, {
            enableHitLayer: true,
            managedByRuntime: true,
        });
        await c.updatePlan(makePlan());
        const host = c.host as unknown as MockElement;
        const region = host.shadowRoot!.children[1].children[0].children[1].children[0];
        region.dispatch('pointerenter');
        const tooltip = host.shadowRoot!.children[2];
        expect(tooltip.hidden).toBe(false);

        // Standalone empty computed style defaults.
        const s = createHybridCompositor(bareImg as unknown as HTMLImageElement);
        await s.updatePlan(makePlan());
        s.destroy();

        // Identical syncPresentation does not redraw; custom stage without optional transform props works.
        c.syncPresentation({
            visible: true, left: 0, top: 0, width: 200, height: 100,
            clipPath: 'none', opacity: 1,
        });
        const draws = c.getStats().drawCount;
        c.syncPresentation({
            visible: true, left: 0, top: 0, width: 200, height: 100,
            clipPath: 'none', opacity: 1,
        });
        expect(c.getStats().drawCount).toBe(draws);
        c.syncPresentation({
            visible: true, left: 0, top: 0, width: 240, height: 140,
            clipPath: 'none', opacity: 1, stageWidth: 200, stageHeight: 100,
        });
        c.destroy();

        // Image without closest() + syncLayout/syncPresentation before updatePlan (currentPlan === null).
        const plainImg = new MockElement('img', doc);
        (plainImg as unknown as {closest?: unknown}).closest = undefined;
        doc.documentElement.appendChild(plainImg);
        const beforePlan = createHybridCompositor(plainImg as unknown as HTMLImageElement);
        beforePlan.syncLayout();
        beforePlan.syncPresentation({visible: true, left: 0, top: 0, width: 100, height: 50, clipPath: 'none', opacity: 1});
        beforePlan.destroy();
    });

    it('滚动仅变更 left/top 时跳过命中层重写与冗余样式写入，尺寸/DPR 重绘复用换行缓存', async () => {
        const img = new MockElement('img', doc);
        doc.documentElement.appendChild(img);
        let dpr = 1;
        const c = createHybridCompositor(img as unknown as HTMLImageElement, {
            enableHitLayer: true,
            managedByRuntime: true,
            getDevicePixelRatio: () => dpr,
        });
        await c.updatePlan(makePlan({
            textBlocks: [{
                id: 1,
                text: '这是一段需要自动换行的译文文本',
                bbox: {x0: 0, y0: 0, x1: 60, y1: 40},
                align: 'left',
                fontSize: 16,
                lineHeight: 20,
                fontWeight: 400,
                fontStyle: 'sans',
                color: '#111111',
            }],
        }));
        c.syncPresentation({
            visible: true, left: 10, top: 20, width: 200, height: 100,
            clipPath: 'inset(0px 0px 0px 0px)', opacity: 1, objectFit: 'contain',
        });
        const host = c.host as unknown as MockElement;
        const region = host.shadowRoot!.children[1].children[0].children[1].children[0];
        let regionWrites = 0;
        let lastLeft = region.style.left;
        Object.defineProperty(region.style, 'left', {
            configurable: true,
            get: () => lastLeft,
            set: (v: string) => { regionWrites += 1; lastLeft = v; },
        });

        // 仅滚动坐标变化：不重写命中层区域样式、不触发重绘
        const drawsBefore = c.getStats().drawCount;
        c.syncPresentation({
            visible: true, left: 10, top: 80, width: 200, height: 100,
            clipPath: 'inset(0px 0px 0px 0px)', opacity: 1, objectFit: 'contain',
        });
        expect(regionWrites).toBe(0);
        expect(c.getStats().drawCount).toBe(drawsBefore);
        expect(host.style.top).toBe('80px');

        // 改变 objectFit 时重新定位命中层并触发重绘
        c.syncPresentation({
            visible: true, left: 10, top: 80, width: 200, height: 100,
            clipPath: 'inset(0px 0px 0px 0px)', opacity: 1, objectFit: 'cover',
        });
        expect(regionWrites).toBe(1);
        expect(c.getStats().drawCount).toBe(drawsBefore + 1);

        // DPR 变化触发重绘时复用已缓存的换行结果（不再调用 measureText）
        const measureSpy = vi.spyOn(c.canvas.getContext('2d')!, 'measureText');
        dpr = 2;
        c.syncPresentation({
            visible: true, left: 10, top: 80, width: 200, height: 100,
            clipPath: 'inset(0px 0px 0px 0px)', opacity: 1, objectFit: 'cover',
        });
        expect(c.getStats().drawCount).toBe(drawsBefore + 2);
        expect(measureSpy).not.toHaveBeenCalled();
        c.destroy();
    });
});
