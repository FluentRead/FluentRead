/**
 * @file tests/popupLayoutEditorLifecycle.test.ts
 * 文件职责：挂载真实 PopupLayoutEditor.vue SFC，验证顶层模块与快捷功能两级布局编辑器的交互、键盘导航、拖放排序、焦点接续与边界行为。
 * 主要内容：覆盖双作用域属性与文案、非法/重复/遗漏顺序归一化、必选项保护、隐藏/恢复及键盘焦点接续、鼠标/方向键/Escape/拖放重排（含网格列与几何回退轴判定）和恢复默认顺序。
 * 模块边界：不替代 PopupLayoutEditor.vue 或 usePopupLayoutReorder.ts；仅在 Node 测试环境下提供 linkedom DOM 容器与窗口样式桩。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import PopupLayoutEditor, {type PopupLayoutEditorItem} from '@/src/features/settings/ui/PopupLayoutEditor.vue';

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, string | number>) => params
            ? `${key}:${JSON.stringify(params)}`
            : key,
    }),
}));

type Scope = 'popupModule' | 'quickFeature';

interface MountedEditor {
    app: vue.App;
    document: Document;
    root: HTMLElement;
    props: {
        items: PopupLayoutEditorItem[];
        order: string[];
        defaultOrder: string[];
        scope: Scope;
        copyPrefix: string;
    };
    emittedOrders: string[][];
    emittedVisibility: Array<[string, boolean]>;
    setupState: Record<string, any>;
    focusCalls: Array<{element: HTMLElement; options: unknown}>;
    setDocumentFocus: (focused: boolean) => void;
    invoke: (el: Element, event: string, ...args: any[]) => void;
}

let activeApp: vue.App | undefined;

async function settle(): Promise<void> {
    await vue.nextTick();
    await Promise.resolve();
    await vue.nextTick();
}

function makeItems(): PopupLayoutEditorItem[] {
    return [
        {id: 'header', label: 'Header', description: 'Top controls', visible: true, required: true},
        {id: 'translate', label: 'Translate', description: 'Full page toggle', visible: true},
        {id: 'style', label: 'Style', description: 'Display style', visible: true},
        {id: 'glossary', label: 'Glossary', description: 'Term list', visible: false},
    ];
}

async function mountEditor(options: {
    items?: PopupLayoutEditorItem[];
    order?: string[];
    defaultOrder?: string[];
    scope?: Scope;
    copyPrefix?: string;
    autoApplyEmits?: boolean;
} = {}): Promise<MountedEditor> {
    activeApp?.unmount();
    const {document: rawDoc} = parseHTML('<html><body><div id="app"></div></body></html>');
    const document = rawDoc as unknown as Document;
    let docFocused = true;
    Object.defineProperty(document, 'hasFocus', {
        configurable: true,
        value: () => docFocused,
    });

    const events = new Map<Element, Record<string, any>>();
    const focusCalls: Array<{element: HTMLElement; options: unknown}> = [];
    const autoApply = options.autoApplyEmits ?? true;
    const emittedOrders: string[][] = [];
    const emittedVisibility: Array<[string, boolean]> = [];

    const props = vue.reactive({
        items: options.items ?? makeItems(),
        order: options.order ?? ['header', 'translate', 'style', 'glossary'],
        defaultOrder: options.defaultOrder ?? ['header', 'translate', 'style', 'glossary'],
        scope: options.scope ?? 'popupModule',
        copyPrefix: options.copyPrefix ?? 'settings.popupLayout',
    });

    const renderer = vue.createRenderer({
        patchProp(el: any, key: string, _prev: unknown, value: any) {
            const handlers = events.get(el) ?? {};
            events.set(el, handlers);
            if (/^on[A-Z]/u.test(key)) {
                handlers[key] = value;
                return;
            }
            if (key === 'class') {
                const classNames = Array.isArray(value)
                    ? value.flatMap((entry) => typeof entry === 'string'
                        ? entry.split(/\s+/u)
                        : entry && typeof entry === 'object'
                            ? Object.entries(entry).filter(([, active]) => Boolean(active)).map(([name]) => name)
                            : [])
                    : typeof value === 'string'
                        ? value.split(/\s+/u)
                        : value && typeof value === 'object'
                            ? Object.entries(value).filter(([, active]) => Boolean(active)).map(([name]) => name)
                            : [];
                const normalized = classNames.filter(Boolean).join(' ');
                if (normalized) el.setAttribute('class', normalized);
                else el.removeAttribute('class');
                return;
            }
            if (value === false || value === undefined || value === null) {
                el.removeAttribute(key);
            } else {
                el.setAttribute(key, value === true ? '' : String(value));
            }
        },
        insert: (child: any, parent: any, anchor: any = null) => parent.insertBefore(child, anchor),
        remove: (node: any) => node.parentNode?.removeChild(node),
        createElement: (tag) => {
            const el = document.createElement(tag) as HTMLElement;
            el.focus = ((focusOptions?: FocusOptions) => {
                focusCalls.push({element: el, options: focusOptions});
            }) as HTMLElement['focus'];
            return el;
        },
        createText: (value) => document.createTextNode(value),
        createComment: (value) => document.createComment(value),
        setText: (node: any, value) => {node.nodeValue = value;},
        setElementText: (el: any, value) => {el.textContent = value;},
        parentNode: (node: any) => node.parentNode,
        nextSibling: (node: any) => node.nextSibling,
        querySelector: (selector) => document.querySelector(selector),
        setScopeId: () => {},
        cloneNode: (node: any) => node.cloneNode(true),
        insertStaticContent: (html: string, parent: any, anchor: any) => {
            const template = document.createElement('template');
            template.innerHTML = html;
            const first = template.content.firstChild!;
            const last = template.content.lastChild!;
            parent.insertBefore(template.content, anchor);
            return [first, last];
        },
    });

    let setupState: Record<string, any> = {};
    const app = renderer.createApp({
        setup: () => () => vue.h(PopupLayoutEditor, {
            items: props.items,
            order: props.order,
            defaultOrder: props.defaultOrder,
            scope: props.scope,
            copyPrefix: props.copyPrefix,
            'onUpdate:order': (nextOrder: string[]) => {
                emittedOrders.push(nextOrder);
                if (autoApply) props.order = nextOrder;
            },
            'onUpdate:visibility': (id: string, visible: boolean) => {
                emittedVisibility.push([id, visible]);
                if (autoApply) {
                    const target = props.items.find((item: PopupLayoutEditorItem) => item.id === id);
                    if (target) target.visible = visible;
                }
            },
            ref: (vm: any) => {
                if (vm?.$?.setupState) setupState = vm.$.setupState;
            },
        }),
    });
    activeApp = app;
    const root = document.getElementById('app')!;
    app.mount(root);
    await settle();

    return {
        app,
        document,
        root,
        props,
        emittedOrders,
        emittedVisibility,
        setupState,
        focusCalls,
        setDocumentFocus: (focused: boolean) => {docFocused = focused;},
        invoke(el: Element, event: string, ...args: any[]) {
            const handler = events.get(el)?.[event];
            expect(handler, `${event} handler on ${el.tagName}.${el.getAttribute('class') ?? ''}`).toBeDefined();
            if (Array.isArray(handler)) {
                for (const fn of handler) fn(...args);
            } else {
                handler(...args);
            }
        },
    };
}

function createDragEvent(init: {
    target?: Element | null;
    currentTarget?: Element | null;
    relatedTarget?: Node | null;
    clientX?: number;
    clientY?: number;
    withDataTransfer?: boolean;
} = {}) {
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const setData = vi.fn();
    const dataTransfer = init.withDataTransfer === false
        ? null
        : {setData, effectAllowed: 'none', dropEffect: 'none'};
    return {
        target: init.target ?? null,
        currentTarget: init.currentTarget ?? null,
        relatedTarget: init.relatedTarget ?? null,
        clientX: init.clientX ?? 0,
        clientY: init.clientY ?? 0,
        dataTransfer,
        preventDefault,
        stopPropagation,
    };
}

function createKeyEvent(key: string) {
    return {
        key,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
    };
}

function setRect(el: Element, rect: Partial<DOMRect>): void {
    (el as any).getBoundingClientRect = () => ({
        x: rect.left ?? 0,
        y: rect.top ?? 0,
        top: rect.top ?? 0,
        left: rect.left ?? 0,
        width: rect.width ?? 100,
        height: rect.height ?? 40,
        right: (rect.left ?? 0) + (rect.width ?? 100),
        bottom: (rect.top ?? 0) + (rect.height ?? 40),
        toJSON: () => ({}),
    });
}

beforeEach(() => {
    vi.stubGlobal('window', {
        getComputedStyle: () => ({gridTemplateColumns: ''}),
    });
});

afterEach(async () => {
    activeApp?.unmount();
    activeApp = undefined;
    vi.unstubAllGlobals();
    await settle();
});

describe('PopupLayoutEditor 真实组件行为与无障碍生命周期', () => {
    it('归一化非法/重复/缺失顺序、区分必选与空态，并支持恢复默认顺序', async () => {
        const editor = await mountEditor({
            items: [
                {id: 'header', label: 'Header', description: 'Req', visible: false, required: true},
                {id: 'translate', label: 'Translate', description: 'Main', visible: true},
                {id: 'style', label: 'Style', description: 'Theme', visible: true},
            ],
            order: ['unknown', 'style', 'style', 'header'],
            defaultOrder: ['header', 'translate', 'style'],
            scope: 'popupModule',
        });

        const wrapper = editor.root.querySelector('.popup-layout-editor')!;
        expect(wrapper.hasAttribute('data-popup-layout-editor')).toBe(true);
        expect(wrapper.hasAttribute('data-popup-quick-feature-editor')).toBe(false);
        expect(editor.root.querySelector('.popup-layout-toolbar span')?.textContent).toBe('settings.popupLayout.orderHint');

        // 归一化后顺序应为 style -> header -> translate（缺失的 translate 追加到末尾，required=true 仍可见）
        const cards = Array.from(editor.root.querySelectorAll<HTMLElement>('.popup-layout-item'));
        expect(cards.map((node) => node.getAttribute('data-popup-layout-module'))).toEqual(['style', 'header', 'translate']);
        // required 项不显示隐藏按钮
        expect(cards[1].querySelector('.popup-layout-hide')).toBeNull();
        expect(cards[0].querySelector('.popup-layout-hide')).not.toBeNull();
        // 无隐藏项时显示 hiddenEmpty
        expect(editor.root.querySelector('.popup-layout-hidden-section .popup-layout-empty')?.textContent?.trim())
            .toBe('settings.popupLayout.hiddenEmpty');

        // 顺序非默认，点击恢复默认按钮
        const restoreBtn = editor.root.querySelector<HTMLButtonElement>('.popup-layout-toolbar button')!;
        expect(restoreBtn.hasAttribute('disabled')).toBe(false);
        editor.invoke(restoreBtn, 'onClick');
        await settle();

        expect(editor.emittedOrders).toEqual([['header', 'translate', 'style']]);
        expect(editor.root.querySelector('.popup-layout-announcement')?.textContent).toBe('settings.popupLayout.restored');
        expect(restoreBtn.hasAttribute('disabled')).toBe(true);

        // 前缀相同但默认顺序长度不同时，isDefaultOrder 应为 false
        editor.props.defaultOrder = ['header', 'translate', 'style', 'extra'];
        await settle();
        expect(restoreBtn.hasAttribute('disabled')).toBe(false);

        // 所有项均不可见且非必选时显示 visibleEmpty
        editor.props.items = [
            {id: 'a', label: 'A', description: 'DA', visible: false},
            {id: 'b', label: 'B', description: 'DB', visible: false},
        ];
        editor.props.order = ['a', 'b'];
        editor.props.defaultOrder = ['a', 'b'];
        await settle();
        expect(editor.root.querySelector('.popup-layout-section .popup-layout-empty')?.textContent?.trim())
            .toBe('settings.popupLayout.visibleEmpty');
    });

    it('隐藏与重新添加项目时正确播报状态、保护必选项，并按键盘焦点条件接续焦点', async () => {
        const editor = await mountEditor({scope: 'popupModule'});

        // 1) 鼠标点击隐藏中间项：不转移焦点
        const translateCard = editor.root.querySelector('[data-popup-layout-module="translate"]')!;
        const hideTranslate = translateCard.querySelector('.popup-layout-hide')!;
        const stopDragEvent = createDragEvent({target: hideTranslate});
        editor.invoke(hideTranslate, 'onDragstart', stopDragEvent);
        expect(stopDragEvent.stopPropagation).toHaveBeenCalledTimes(1);
        expect(stopDragEvent.preventDefault).toHaveBeenCalledTimes(1);

        editor.invoke(hideTranslate, 'onClick', {detail: 1});
        await settle();
        expect(editor.emittedVisibility).toEqual([['translate', false]]);
        expect(editor.focusCalls).toHaveLength(0);
        expect(editor.root.querySelector('.popup-layout-announcement')?.textContent)
            .toBe('settings.popupLayout.hidden:{"label":"Translate"}');

        // 2) 键盘添加隐藏项且文档有焦点：聚焦新恢复项手柄
        const addTranslate = editor.root.querySelector('[aria-label=\'settings.popupLayout.addAria:{"label":"Translate"}\']')!;
        editor.invoke(addTranslate, 'onClick', {detail: 0});
        await settle();
        expect(editor.emittedVisibility.at(-1)).toEqual(['translate', true]);
        expect(editor.focusCalls).toHaveLength(1);
        expect(editor.focusCalls[0].element.getAttribute('aria-label')).toContain('Translate');
        expect(editor.focusCalls[0].options).toEqual({preventScroll: true});

        // 3) 键盘隐藏中间项（有下一项）：聚焦下一项 style
        editor.focusCalls.length = 0;
        const hideTranslateAgain = editor.root.querySelector('[data-popup-layout-module="translate"] .popup-layout-hide')!;
        editor.invoke(hideTranslateAgain, 'onClick', {detail: 0});
        await settle();
        expect(editor.focusCalls).toHaveLength(1);
        expect(editor.focusCalls[0].element.getAttribute('aria-label')).toContain('Style');

        // 4) 键盘隐藏最后一项（无下一项）：回退聚焦上一项 header
        editor.focusCalls.length = 0;
        const hideStyle = editor.root.querySelector('[data-popup-layout-module="style"] .popup-layout-hide')!;
        editor.invoke(hideStyle, 'onClick', {detail: 0});
        await settle();
        expect(editor.focusCalls).toHaveLength(1);
        expect(editor.focusCalls[0].element.getAttribute('aria-label')).toContain('Header');

        // 5) 文档失焦时键盘操作不触发 focus
        editor.focusCalls.length = 0;
        editor.setDocumentFocus(false);
        const addStyle = editor.root.querySelector('[aria-label=\'settings.popupLayout.addAria:{"label":"Style"}\']')!;
        editor.invoke(addStyle, 'onClick', {detail: 0});
        await settle();
        expect(editor.focusCalls).toHaveLength(0);

        // 6) 必选项防误隐藏保护：直接触发 setItemVisibility(required, false) 不得发出事件
        const countBefore = editor.emittedVisibility.length;
        editor.setupState.setItemVisibility(editor.props.items[0], false, {detail: 0});
        expect(editor.emittedVisibility).toHaveLength(countBefore);

        // 7) 仅剩唯一可见项被键盘隐藏：focusAfterHide 为 undefined，提前返回且不抛错
        editor.setDocumentFocus(true);
        editor.props.items = [{id: 'solo', label: 'Solo', description: 'Only one', visible: true}];
        editor.props.order = ['solo'];
        editor.props.defaultOrder = ['solo'];
        await settle();
        editor.focusCalls.length = 0;
        const hideSolo = editor.root.querySelector('[data-popup-layout-module="solo"] .popup-layout-hide')!;
        editor.invoke(hideSolo, 'onClick', {detail: 0});
        await settle();
        expect(editor.focusCalls).toHaveLength(0);
    });

    it('支持 quickFeature 作用域键盘焦点接续、未同步可见项安全空查找与卸载后忽略延迟焦点', async () => {
        const editor = await mountEditor({
            scope: 'quickFeature',
            items: [
                {id: 'q1', label: 'Q1', description: 'First', visible: true},
                {id: 'q2', label: 'Q2', description: 'Second', visible: false},
            ],
            order: ['q1', 'q2'],
            defaultOrder: ['q1', 'q2'],
            autoApplyEmits: false,
        });

        expect(editor.root.querySelector('.popup-layout-editor')?.hasAttribute('data-popup-quick-feature-editor')).toBe(true);
        expect(editor.root.querySelector('.popup-layout-toolbar span')?.textContent).toBe('settings.popupLayout.gridOrderHint');

        // autoApplyEmits=false 时点击添加 q2：nextTick 中 DOM 尚无 q2，不报错也不聚焦
        const addQ2 = editor.root.querySelector('.popup-layout-add')!;
        editor.invoke(addQ2, 'onClick', {detail: 0});
        await settle();
        expect(editor.focusCalls).toHaveLength(0);

        // 同步使 q2 可见，隐藏 q1 触发 quickFeature data 属性查找并聚焦 q2
        editor.props.items[1].visible = true;
        await settle();
        const hideQ1 = editor.root.querySelector('[data-popup-quick-feature-layout="q1"] .popup-layout-hide')!;
        editor.invoke(hideQ1, 'onClick', {detail: 0});
        await settle();
        expect(editor.focusCalls).toHaveLength(1);
        expect(editor.focusCalls[0].element.getAttribute('aria-label')).toContain('Q2');

        // 卸载后在 nextTick 回调前失去 editorRoot，安全提前返回
        editor.focusCalls.length = 0;
        editor.invoke(hideQ1, 'onClick', {detail: 0});
        editor.app.unmount();
        await settle();
        expect(editor.focusCalls).toHaveLength(0);

        // 卸载后 editorRoot 为 null 时调用 setItemVisibility，安全走可选链短路且不报错
        const countBefore = editor.emittedVisibility.length;
        editor.setupState.setItemVisibility(editor.props.items[0], false, {detail: 0});
        expect(editor.emittedVisibility).toHaveLength(countBefore);
        expect(editor.setupState.announcement).toBe('settings.popupLayout.hidden:{"label":"Q1"}');
    });

    it('支持上下移动按钮、手柄方向键排序（popupModule 忽略左右键，quickFeature 响应左右键）及未知项播报回退', async () => {
        const moduleEditor = await mountEditor({scope: 'popupModule'});
        const secondCard = moduleEditor.root.querySelector('[data-popup-layout-module="translate"]')!;
        const [moveUpBtn, moveDownBtn] = Array.from(secondCard.querySelectorAll('.popup-layout-move-buttons button'));

        // 移动按钮禁止冒泡拖放
        const dragUp = createDragEvent({target: moveUpBtn});
        const dragDown = createDragEvent({target: moveDownBtn});
        moduleEditor.invoke(moveUpBtn, 'onDragstart', dragUp);
        moduleEditor.invoke(moveDownBtn, 'onDragstart', dragDown);
        expect(dragUp.preventDefault).toHaveBeenCalledTimes(1);
        expect(dragDown.preventDefault).toHaveBeenCalledTimes(1);

        // 点击上移按钮、下移按钮
        moduleEditor.invoke(moveUpBtn, 'onClick');
        await settle();
        expect(moduleEditor.props.order).toEqual(['translate', 'header', 'style', 'glossary']);
        expect(moduleEditor.root.querySelector('.popup-layout-announcement')?.textContent)
            .toBe('settings.popupLayout.moved:{"label":"Translate","position":1}');

        const movedFirstCard = moduleEditor.root.querySelector('[data-popup-layout-module="translate"]')!;
        const movedDownBtn = movedFirstCard.querySelectorAll('.popup-layout-move-buttons button')[1];
        moduleEditor.invoke(movedDownBtn, 'onClick');
        await settle();
        expect(moduleEditor.props.order).toEqual(['header', 'translate', 'style', 'glossary']);

        // 手柄键盘：ArrowUp/ArrowDown 移动，ArrowLeft/ArrowRight 在 popupModule 下忽略
        const handle = moduleEditor.root.querySelector('[data-popup-layout-module="translate"] .popup-layout-handle')!;
        const leftEvt = createKeyEvent('ArrowLeft');
        const rightEvt = createKeyEvent('ArrowRight');
        moduleEditor.invoke(handle, 'onKeydown', leftEvt);
        moduleEditor.invoke(handle, 'onKeydown', rightEvt);
        expect(leftEvt.preventDefault).not.toHaveBeenCalled();
        expect(rightEvt.preventDefault).not.toHaveBeenCalled();

        const upEvt = createKeyEvent('ArrowUp');
        moduleEditor.invoke(handle, 'onKeydown', upEvt);
        await settle();
        expect(upEvt.preventDefault).toHaveBeenCalledTimes(1);
        expect(moduleEditor.props.order).toEqual(['translate', 'header', 'style', 'glossary']);

        const downEvt = createKeyEvent('ArrowDown');
        moduleEditor.invoke(handle, 'onKeydown', downEvt);
        await settle();
        expect(downEvt.preventDefault).toHaveBeenCalledTimes(1);
        expect(moduleEditor.props.order).toEqual(['header', 'translate', 'style', 'glossary']);

        // emitOrder 针对非可见/未知 ID 的防卫回退分支
        moduleEditor.setupState.emitOrder(['header', 'ghost'], 'ghost');
        await settle();
        expect(moduleEditor.root.querySelector('.popup-layout-announcement')?.textContent)
            .toBe('settings.popupLayout.moved:{"label":"ghost","position":2}');

        // quickFeature 作用域：ArrowLeft / ArrowRight 生效并调用 preventDefault
        const quickEditor = await mountEditor({scope: 'quickFeature'});
        const quickHandle = quickEditor.root.querySelector('[data-popup-quick-feature-layout="translate"] .popup-layout-handle')!;
        const qLeft = createKeyEvent('ArrowLeft');
        quickEditor.invoke(quickHandle, 'onKeydown', qLeft);
        await settle();
        expect(qLeft.preventDefault).toHaveBeenCalledTimes(1);
        expect(quickEditor.props.order).toEqual(['translate', 'header', 'style', 'glossary']);

        const qRight = createKeyEvent('ArrowRight');
        quickEditor.invoke(quickHandle, 'onKeydown', qRight);
        await settle();
        expect(qRight.preventDefault).toHaveBeenCalledTimes(1);
        expect(quickEditor.props.order).toEqual(['header', 'translate', 'style', 'glossary']);
    });

    it('完整覆盖拖放排序、非手柄控件拦截、dragleave 子节点保护、Escape/dragend 取消与 quickFeature 拖放轴判定', async () => {
        const editor = await mountEditor({scope: 'popupModule'});
        const cards = Array.from(editor.root.querySelectorAll<HTMLElement>('.popup-layout-item'));
        const [headerCard, translateCard, styleCard] = cards;
        setRect(headerCard, {top: 0, left: 0, width: 200, height: 40});
        setRect(translateCard, {top: 50, left: 0, width: 200, height: 40});
        setRect(styleCard, {top: 100, left: 0, width: 200, height: 40});

        // 1) 从非手柄按钮（hide button）发起 dragstart 被阻止并重置拖拽态
        const hideBtn = translateCard.querySelector('.popup-layout-hide')!;
        const blockedStart = createDragEvent({target: hideBtn, currentTarget: translateCard});
        editor.invoke(translateCard, 'onDragstart', blockedStart);
        expect(blockedStart.preventDefault).toHaveBeenCalledTimes(1);
        expect(translateCard.getAttribute('class') ?? '').not.toContain('dragging');

        // 2) 从手柄发起 dragstart -> dragover (before / after) -> dragleave (内部子节点不清除 / 外部清除 / 不匹配项忽略) -> Escape 取消
        const handle = headerCard.querySelector('.popup-layout-handle')!;
        const startEvt = createDragEvent({target: handle, currentTarget: headerCard});
        editor.invoke(headerCard, 'onDragstart', startEvt);
        await settle();
        expect(headerCard.getAttribute('class')).toContain('dragging');

        // dragover 上半区 -> drop-before
        const overBefore = createDragEvent({currentTarget: styleCard, clientY: 105});
        editor.invoke(styleCard, 'onDragover', overBefore);
        await settle();
        expect(styleCard.getAttribute('class')).toContain('drop-before');

        // dragleave 移入卡片内部子节点 -> 保持 drop-before
        const innerLabel = styleCard.querySelector('strong')!;
        editor.invoke(styleCard, 'onDragleave', createDragEvent({currentTarget: styleCard, relatedTarget: innerLabel}));
        await settle();
        expect(styleCard.getAttribute('class')).toContain('drop-before');

        // dragleave 触发在非当前 dropTarget 卡片上 -> 不清除 styleCard 的 dropTarget
        editor.invoke(translateCard, 'onDragleave', createDragEvent({currentTarget: translateCard, relatedTarget: null}));
        await settle();
        expect(styleCard.getAttribute('class')).toContain('drop-before');

        // dragleave 移出当前 dropTarget 卡片 -> 清除 drop-before
        editor.invoke(styleCard, 'onDragleave', createDragEvent({currentTarget: styleCard, relatedTarget: headerCard}));
        await settle();
        expect(styleCard.getAttribute('class') ?? '').not.toContain('drop-before');

        // dragover 下半区 -> drop-after，然后按 Escape 取消拖拽
        editor.invoke(styleCard, 'onDragover', createDragEvent({currentTarget: styleCard, clientY: 135}));
        await settle();
        expect(styleCard.getAttribute('class')).toContain('drop-after');

        const escEvt = createKeyEvent('Escape');
        editor.invoke(editor.root.querySelector('.popup-layout-editor')!, 'onKeydown', escEvt);
        await settle();
        expect(escEvt.preventDefault).toHaveBeenCalledTimes(1);
        expect(headerCard.getAttribute('class') ?? '').not.toContain('dragging');
        expect(styleCard.getAttribute('class') ?? '').not.toContain('drop-after');

        // 3) 完整 dragstart -> drop 重排，以及 dragend 清理
        editor.invoke(headerCard, 'onDragstart', createDragEvent({target: null, currentTarget: headerCard}));
        editor.invoke(styleCard, 'onDrop', createDragEvent({currentTarget: styleCard, clientY: 135}));
        await settle();
        expect(editor.props.order).toEqual(['translate', 'style', 'header', 'glossary']);

        editor.invoke(translateCard, 'onDragstart', createDragEvent({target: translateCard, currentTarget: translateCard}));
        await settle();
        editor.invoke(translateCard, 'onDragend', createDragEvent({currentTarget: translateCard}));
        await settle();
        expect(translateCard.getAttribute('class') ?? '').not.toContain('dragging');

        // 4) quickFeature 作用域下 dragAxis 全部路径：
        //    a) !list -> 'x'
        //    b) gridTemplateColumns 多列 -> 'x'；单列 -> 'y'
        //    c) 无 window / 空 gridTemplateColumns 时回退 getBoundingClientRect：同行 -> 'x'，异行 -> 'y'（含无 getBoundingClientRect 子元素），零尺寸 -> 'x'
        const quickEditor = await mountEditor({scope: 'quickFeature'});
        const qCards = Array.from(quickEditor.root.querySelectorAll<HTMLElement>('.popup-layout-item'));
        const [q0, q1, q2] = qCards;

        // 4a) 多列网格 -> 水平轴 'x'（clientX > midpoint 落到 after）
        let columnsValue = '180px 180px';
        vi.stubGlobal('window', {
            getComputedStyle: () => ({gridTemplateColumns: columnsValue}),
        });
        setRect(q2, {top: 0, left: 200, width: 180, height: 60});
        quickEditor.invoke(q0, 'onDragstart', createDragEvent({target: q0, currentTarget: q0}));
        quickEditor.invoke(q2, 'onDragover', createDragEvent({currentTarget: q2, clientX: 350, clientY: 5}));
        await settle();
        expect(q2.getAttribute('class')).toContain('drop-after');

        // 4b) 单列网格 -> 垂直轴 'y'（clientY < midpoint 落到 before）
        columnsValue = '240px';
        quickEditor.invoke(q2, 'onDragover', createDragEvent({currentTarget: q2, clientX: 350, clientY: 5}));
        await settle();
        expect(q2.getAttribute('class')).toContain('drop-before');

        // 4c) !list（currentTarget 为 null）-> 回退 'x'
        quickEditor.invoke(q2, 'onDragover', createDragEvent({currentTarget: null, clientX: 10}));

        // 4d) 空 gridTemplateColumns -> 回退 getBoundingClientRect 同行判定 ('x')
        columnsValue = '';
        setRect(q0, {top: 10, left: 0, width: 100, height: 40});
        setRect(q1, {top: 10.2, left: 120, width: 100, height: 40});
        setRect(q2, {top: 10, left: 240, width: 100, height: 40});
        quickEditor.invoke(q2, 'onDragover', createDragEvent({currentTarget: q2, clientX: 330, clientY: 12}));
        await settle();
        expect(q2.getAttribute('class')).toContain('drop-after');

        // 4e) typeof window === 'undefined' -> 回退 getBoundingClientRect 异行判定 ('y')（含无 getBoundingClientRect 的子节点）
        vi.stubGlobal('window', undefined);
        setRect(q0, {top: 0, left: 0, width: 100, height: 40});
        delete (q1 as any).getBoundingClientRect;
        setRect(q2, {top: 80, left: 0, width: 100, height: 40});
        quickEditor.invoke(q2, 'onDragover', createDragEvent({currentTarget: q2, clientX: 95, clientY: 85}));
        await settle();
        expect(q2.getAttribute('class')).toContain('drop-before');

        // 4f) cardBounds 宽或高为 0 -> 回退 'x'
        setRect(q2, {top: 80, left: 0, width: 0, height: 0});
        quickEditor.invoke(q2, 'onDrop', createDragEvent({currentTarget: q2, clientX: 50, clientY: 85}));
        await settle();
        expect(quickEditor.props.order).toEqual(['translate', 'style', 'header', 'glossary']);
    });
});
