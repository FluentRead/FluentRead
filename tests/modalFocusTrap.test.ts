/**
 * @file tests/modalFocusTrap.test.ts
 * 文件职责：验证 src/ui/useModalFocusTrap.ts 的焦点陷阱、背景 inert 隔离、关闭/卸载归还焦点、ShadowRoot 兼容与 roving 方向键索引计算。
 * 主要内容：覆盖普通文档与闭合 ShadowRoot 的打开/Tab 循环/Shift+Tab 反向循环/无焦点控件兜底/Escape 拦截、嵌套祖先与既有 inert 保留、关闭前快速卸载取消、以及 resolveRovingIndex 全部方向键分支。
 * 模块边界：仅通过 linkedom 与真实 Vue 组合式挂载测试焦点原语，不涉及扩展后台或具体业务弹窗数据。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {createRenderer, defineComponent, h, nextTick, ref} from 'vue';
import {resolveRovingIndex, useModalFocusTrap} from '@/src/ui/useModalFocusTrap';

function mountComposableApp(Comp: ReturnType<typeof defineComponent>) {
    const renderer = createRenderer<any, any>({
        patchProp() {},
        insert() {},
        remove() {},
        createElement: () => ({}),
        createText: () => ({}),
        createComment: () => ({}),
        setText() {},
        setElementText() {},
        parentNode: () => null,
        nextSibling: () => null,
    });
    const app = renderer.createApp(Comp);
    app.mount({});
    return app;
}

let cleanupApp: (() => void) | undefined;

afterEach(() => {
    cleanupApp?.();
    cleanupApp = undefined;
    vi.unstubAllGlobals();
});

function setupDom(html: string) {
    const dom = parseHTML(html);
    const {document, window} = dom;
    let currentActive: Element | null = document.body;
    Object.defineProperty(document, 'activeElement', {
        configurable: true,
        get: () => currentActive,
    });
    const patchFocus = (el: Element) => {
        (el as HTMLElement).focus = vi.fn(() => {
            currentActive = el;
        });
    };
    patchFocus(document.body);
    for (const el of Array.from(document.querySelectorAll('*'))) patchFocus(el);
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('SVGElement', window.SVGElement ?? class {});
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('Node', window.Node);
    return {
        document,
        window,
        patchFocus,
        setActive(el: Element | null) { currentActive = el; },
        getActive: () => currentActive,
    };
}

describe('resolveRovingIndex', () => {
    it('计算方向键、Home/End 与非法输入索引', () => {
        expect(resolveRovingIndex('ArrowRight', 0, 0)).toBeNull();
        expect(resolveRovingIndex('ArrowRight', 0, 3)).toBe(1);
        expect(resolveRovingIndex('ArrowDown', 2, 3)).toBe(0);
        expect(resolveRovingIndex('ArrowLeft', 0, 3)).toBe(2);
        expect(resolveRovingIndex('ArrowUp', 1, 3)).toBe(0);
        expect(resolveRovingIndex('Home', 2, 3)).toBe(0);
        expect(resolveRovingIndex('End', 0, 3)).toBe(2);
        expect(resolveRovingIndex('Enter', 1, 3)).toBeNull();
    });
});

describe('useModalFocusTrap', () => {
    it('打开时锁定祖先同级背景 inert、保留既有 inert、循环 Tab/Shift+Tab 并在关闭后归还焦点', async () => {
        const env = setupDom(`
            <html><body>
                <script>/* skip */</script>
                <div id="pre-inert" inert>already inert</div>
                <main id="app-shell">
                    <button id="trigger" type="button">Open</button>
                    <section id="sibling-bg">Background</section>
                    <div id="host">
                        <div id="backdrop">
                            <div id="dialog" role="dialog" aria-modal="true" tabindex="-1">
                                <button id="first" type="button">First</button>
                                <button id="hidden-btn" type="button" hidden>Hidden</button>
                                <button id="last" type="button">Last</button>
                            </div>
                        </div>
                    </div>
                </main>
            </body></html>
        `);
        const trigger = env.document.getElementById('trigger') as HTMLElement;
        const siblingBg = env.document.getElementById('sibling-bg') as HTMLElement;
        const preInert = env.document.getElementById('pre-inert') as HTMLElement;
        const backdrop = env.document.getElementById('backdrop') as HTMLElement;
        const dialog = env.document.getElementById('dialog') as HTMLElement;
        const first = env.document.getElementById('first') as HTMLElement;
        const last = env.document.getElementById('last') as HTMLElement;
        env.setActive(trigger);

        const open = ref(false);
        const onEscape = vi.fn();
        let onKeydown!: (event: KeyboardEvent) => void;

        const Comp = defineComponent({
            setup() {
                const dialogRef = ref<HTMLElement | null>(dialog);
                const boundaryRef = ref<HTMLElement | null>(backdrop);
                const trap = useModalFocusTrap({
                    isOpen: open,
                    dialogRef,
                    boundaryRef,
                    onEscape,
                });
                onKeydown = trap.onKeydown;
                return () => h('div');
            },
        });

        const app = mountComposableApp(Comp);
        cleanupApp = () => app.unmount();

        open.value = true;
        await nextTick();
        await nextTick();

        // 初始聚焦首个可聚焦按钮，背景同级被锁 inert，原有 inert 与 script 不受影响
        expect(env.getActive()).toBe(first);
        expect(siblingBg.hasAttribute('inert')).toBe(true);
        expect(trigger.hasAttribute('inert')).toBe(true);
        expect(preInert.hasAttribute('inert')).toBe(true);
        expect(dialog.hasAttribute('inert')).toBe(false);

        // Shift+Tab 在首个元素处回环到末位元素
        const shiftTab = {key: 'Tab', shiftKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(shiftTab);
        expect(shiftTab.preventDefault).toHaveBeenCalledOnce();
        expect(env.getActive()).toBe(last);

        // Tab 在末位元素处回环到首位元素
        const forwardTab = {key: 'Tab', shiftKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(forwardTab);
        expect(forwardTab.preventDefault).toHaveBeenCalledOnce();
        expect(env.getActive()).toBe(first);

        // Tab 在中间状态不拦截（首个元素非末位且在 dialog 内）
        const midTab = {key: 'Tab', shiftKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(midTab);
        expect(midTab.preventDefault).not.toHaveBeenCalled();

        // Shift+Tab 在末位元素不拦截（非首位且在 dialog 内）
        env.setActive(last);
        const midShiftTab = {key: 'Tab', shiftKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(midShiftTab);
        expect(midShiftTab.preventDefault).not.toHaveBeenCalled();

        // 焦点跑出弹窗外时，Tab 与 Shift+Tab 均拉回弹窗
        env.setActive(siblingBg);
        const outsideTab = {key: 'Tab', shiftKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(outsideTab);
        expect(env.getActive()).toBe(first);

        env.setActive(dialog);
        const dialogShiftTab = {key: 'Tab', shiftKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(dialogShiftTab);
        expect(env.getActive()).toBe(last);

        // Escape 触发回调，无关按键忽略
        const otherKey = {key: 'Enter', shiftKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(otherKey);
        expect(onEscape).not.toHaveBeenCalled();

        const escKey = {key: 'Escape', shiftKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(escKey);
        expect(escKey.preventDefault).toHaveBeenCalledOnce();
        expect(escKey.stopPropagation).toHaveBeenCalledOnce();
        expect(onEscape).toHaveBeenCalledOnce();

        // 关闭弹窗释放自身施加的 inert，保留原本已有的 inert，并把焦点还给触发按钮
        open.value = false;
        await nextTick();
        expect(siblingBg.hasAttribute('inert')).toBe(false);
        expect(trigger.hasAttribute('inert')).toBe(false);
        expect(preInert.hasAttribute('inert')).toBe(true);
        expect(env.getActive()).toBe(trigger);
    });

    it('支持 ShadowRoot、excludeInert、preventScroll、无聚焦子元素兜底与卸载前清理', async () => {
        const env = setupDom('<html><body><div id="host"></div></body></html>');
        const dock = env.document.createElement('div');
        const backdrop = env.document.createElement('div');
        const dialog = env.document.createElement('aside');
        const shadowTrigger = env.document.createElement('button');
        const fakeTextChild = {tagName: 'DIV'} as unknown as Element;
        env.patchFocus(dock);
        env.patchFocus(backdrop);
        env.patchFocus(dialog);
        env.patchFocus(shadowTrigger);

        let shadowActive: Element | null = shadowTrigger;
        const fakeShadowRoot = {
            nodeType: 11,
            children: [dock, backdrop, dialog, fakeTextChild],
            get activeElement() { return shadowActive; },
        };
        Object.defineProperty(dialog, 'parentNode', {configurable: true, value: fakeShadowRoot});
        dialog.getRootNode = () => fakeShadowRoot as unknown as Node;
        dialog.querySelectorAll = () => [] as unknown as NodeListOf<Element>;
        dialog.focus = vi.fn(() => { shadowActive = dialog; });
        shadowTrigger.focus = vi.fn(() => { shadowActive = shadowTrigger; });
        Object.defineProperty(shadowTrigger, 'isConnected', {configurable: true, value: true});

        const open = ref(true);
        const dialogRef = ref<HTMLElement | null>(dialog);
        let onKeydown!: (event: KeyboardEvent) => void;

        const Comp = defineComponent({
            setup() {
                const trap = useModalFocusTrap({
                    isOpen: open,
                    dialogRef,
                    excludeInert: () => [backdrop],
                    initialFocus: () => dialog,
                    preventScroll: true,
                });
                onKeydown = trap.onKeydown;
                return () => h('div');
            },
        });

        const app = mountComposableApp(Comp);
        cleanupApp = () => app.unmount();
        await nextTick();
        await nextTick();

        // ShadowRoot 同级 dock 被锁 inert，excluded backdrop 保持可点，dialog 以 preventScroll 聚焦
        expect(dock.hasAttribute('inert')).toBe(true);
        expect(backdrop.hasAttribute('inert')).toBe(false);
        expect(dialog.focus).toHaveBeenCalledWith({preventScroll: true});

        // 无可聚焦子元素时 Tab 停留在 dialog 本身
        const emptyTab = {key: 'Tab', shiftKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent;
        onKeydown(emptyTab);
        expect(emptyTab.preventDefault).toHaveBeenCalledOnce();
        expect(dialog.focus).toHaveBeenCalledTimes(2);

        // dialogRef 为空时 Tab 安全无操作
        dialogRef.value = null;
        onKeydown({key: 'Tab', shiftKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()} as unknown as KeyboardEvent);

        // 卸载释放 inert 并归还焦点到 shadowTrigger
        app.unmount();
        cleanupApp = undefined;
        expect(dock.hasAttribute('inert')).toBe(false);
        expect(shadowTrigger.focus).toHaveBeenCalledOnce();
    });

    it('处理 dialogRef 为空、非标准节点环境、重复打开前取消与断开节点的焦点恢复边界', async () => {
        const env = setupDom('<html><body><button id="detached">Detached</button></body></html>');
        const detached = env.document.getElementById('detached') as HTMLElement;
        env.setActive(detached);

        // 场景 A：打开时 dialogRef 尚未挂载（null），以及打开后同步取消/卸载
        const open = ref(true);
        const dialogRef = ref<HTMLElement | null>(null);
        const Comp = defineComponent({
            setup() {
                useModalFocusTrap({isOpen: open, dialogRef});
                return () => h('div');
            },
        });
        const app = mountComposableApp(Comp);
        cleanupApp = () => app.unmount();
        await nextTick();
        await nextTick();

        // 触发元素已从 DOM 断开时关闭不应强行聚焦
        detached.remove();
        Object.defineProperty(detached, 'isConnected', {configurable: true, value: false});
        open.value = false;
        await nextTick();
        expect(detached.focus).not.toHaveBeenCalled();

        // 场景 B：打开后在内部 nextTick 到达前卸载（命中 disposed / revision 失效早退分支）
        const abortOpen = ref(false);
        const abortDialogRef = ref<HTMLElement | null>({focus: vi.fn()} as unknown as HTMLElement);
        const abortApp = mountComposableApp(defineComponent({
            setup() {
                useModalFocusTrap({isOpen: abortOpen, dialogRef: abortDialogRef});
                return () => h('div');
            },
        }));
        abortOpen.value = true;
        await nextTick();
        abortApp.unmount();
        await nextTick();
        expect(abortDialogRef.value!.focus).not.toHaveBeenCalled();

        // 场景 C：节点无 getRootNode / querySelectorAll / parentNode，覆盖 document.activeElement 存在、为 null 及无 document 环境
        const bareDialog = {focus: vi.fn()} as unknown as HTMLElement;
        dialogRef.value = bareDialog;
        env.setActive(null);
        open.value = true;
        await nextTick();
        await nextTick();
        open.value = false;
        await nextTick();
        env.setActive(env.document.body);
        open.value = true;
        await nextTick();
        await nextTick();
        open.value = false;
        await nextTick();
        vi.stubGlobal('document', undefined);
        open.value = true;
        await nextTick();
        await nextTick();
        expect(bareDialog.focus).toHaveBeenCalledTimes(3);

        // 场景 D：无 parentNode / 非元素父节点停止向上遍历，以及重复 lockBackground 幂等跳过
        const orphanHost = {
            tagName: 'DIV',
            parentNode: {nodeType: 9, children: []},
            getRootNode: () => ({activeElement: undefined}),
            querySelectorAll: () => [],
            focus: vi.fn(),
        } as unknown as HTMLElement;
        open.value = false;
        await nextTick();
        dialogRef.value = orphanHost;
        open.value = true;
        await nextTick();
        await nextTick();
        expect(orphanHost.focus).toHaveBeenCalledOnce();
        app.unmount();
        cleanupApp = undefined;
    });
});
