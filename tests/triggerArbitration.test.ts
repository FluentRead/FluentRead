/**
 * @file tests/triggerArbitration.test.ts
 * 文件职责：覆盖内容脚本统一触发仲裁器（triggerArbitration.ts）的全部分支与 hotkeyRuntime 集成防误触契约。
 * 主要内容：验证可编辑区域（含开放 ShadowRoot 焦点）、FluentRead 自身 UI 宿主/弹窗、主按键拖拽选区、跨通道互斥锁与冷却期、以及失焦/隐藏/路由变化/中止后的状态重置，并集成测试 hotkeyRuntime 在锁与冷却期下的键鼠防误触行为。
 * 模块边界：仅使用受控事件目标与虚拟时钟，不依赖真实浏览器进程或网络翻译请求。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
    createTriggerArbitrator,
    DEFAULT_TRIGGER_COOLDOWN_MS,
    isEditableContext,
    isFluentReadUiEvent,
    isFluentReadUiNode,
    resolveHoverTargetEvent,
    SELECTION_DRAG_THRESHOLD_PX,
} from '@/src/app/content/triggerArbitration';

const runtimeMocks = vi.hoisted(() => ({
    config: {
        on: true,
        floatingBallHotkey: 'Alt+T',
        customFloatingBallHotkey: '',
        hotkey: 'none',
        customHotkey: '',
        selectionTranslatorTrigger: 'direct',
        selectionTranslatorMode: 'bilingual',
        disableSelectionTranslator: false,
        customSelectionTranslatorHotkey: '',
        selectionTranslatorBidirectional: false,
        selectionClickSelectEnabled: false,
        selectionClickSelectHotkey: 'Alt+Shift+S',
        from: 'auto',
        to: 'zh',
    },
    autoTranslateEnglishPage: vi.fn(),
    isFullPageTranslationActive: vi.fn(() => false),
    restoreOriginalContent: vi.fn(),
}));

vi.mock('@/src/services/config/store', () => ({config: runtimeMocks.config}));
vi.mock('@/src/features/full-page-translation/public', () => ({
    autoTranslateEnglishPage: runtimeMocks.autoTranslateEnglishPage,
    isFullPageTranslationActive: runtimeMocks.isFullPageTranslationActive,
    restoreOriginalContent: runtimeMocks.restoreOriginalContent,
}));

type Listener = (event: Record<string, unknown>) => void;

class StubEventTarget {
    private readonly map = new Map<string, Array<{listener: Listener; signal?: AbortSignal}>>();

    addEventListener(type: string, listener: Listener, options?: AddEventListenerOptions): void {
        const current = this.map.get(type) ?? [];
        current.push({listener, signal: options?.signal});
        this.map.set(type, current);
    }

    emit(type: string, event: Record<string, unknown> = {}): void {
        for (const {listener, signal} of this.map.get(type) ?? []) {
            if (!signal?.aborted) listener(event);
        }
    }
}

describe('triggerArbitration 节点与上下文护栏', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('识别 FluentRead UI 节点、属性、祖先容器与 ShadowRoot 宿主', () => {
        expect(isFluentReadUiNode(null)).toBe(false);
        expect(isFluentReadUiNode('text')).toBe(false);
        expect(isFluentReadUiNode({})).toBe(false);
        expect(isFluentReadUiNode({id: 'fluent-read-floating-ball'})).toBe(true);
        expect(isFluentReadUiNode({id: 'fluentread-command-palette'})).toBe(true);
        expect(isFluentReadUiNode({id: 'host-article'})).toBe(false);
        expect(isFluentReadUiNode({hasAttribute: (name: string) => name === 'data-fluent-read-ui'})).toBe(true);
        expect(isFluentReadUiNode({hasAttribute: (name: string) => name === 'data-fr-ui'})).toBe(true);
        expect(isFluentReadUiNode({hasAttribute: (name: string) => name === 'data-fluentread-ui'})).toBe(true);
        expect(isFluentReadUiNode({hasAttribute: () => false, closest: () => ({id: 'fluent-read-card'})})).toBe(true);
        expect(isFluentReadUiNode({hasAttribute: () => false, closest: () => null})).toBe(false);

        // ShadowRoot 穿透检查 host；无 host 的文档片段不误判
        expect(isFluentReadUiNode({nodeType: 11, host: {id: 'fluent-read-selection-translator-container'}})).toBe(true);
        expect(isFluentReadUiNode({nodeType: 11, host: {id: 'normal-web-component'}})).toBe(false);
        expect(isFluentReadUiNode({nodeType: 11})).toBe(false);
    });

    it('区分指针事件路径与键盘焦点链中的 FluentRead UI 交互', () => {
        const uiNode = {id: 'fluent-read-modal'};
        const normalNode = {id: 'article-body', hasAttribute: () => false, closest: () => null};
        const shadowUiHost = {
            id: 'outer-host',
            hasAttribute: () => false,
            closest: () => null,
            shadowRoot: {activeElement: {id: 'fluent-read-dialog-input'}},
        };
        const shadowNormalHost = {
            id: 'outer-host',
            hasAttribute: () => false,
            closest: () => null,
            shadowRoot: {activeElement: null},
        };
        const docWithUiFocus = {activeElement: uiNode} as unknown as Document;
        const docWithShadowUiFocus = {activeElement: shadowUiHost} as unknown as Document;
        const docWithNormalFocus = {activeElement: shadowNormalHost} as unknown as Document;

        expect(isFluentReadUiEvent(null, null)).toBe(false);
        expect(isFluentReadUiEvent(undefined, docWithUiFocus)).toBe(true);
        expect(isFluentReadUiEvent(undefined, docWithShadowUiFocus)).toBe(true);
        expect(isFluentReadUiEvent(undefined, docWithNormalFocus)).toBe(false);

        // composedPath 命中
        expect(isFluentReadUiEvent({composedPath: () => [normalNode, uiNode]} as unknown as Event, docWithNormalFocus)).toBe(true);
        // 无 composedPath 回退 target（含 target 为空分支）
        expect(isFluentReadUiEvent({target: uiNode} as unknown as Event, docWithNormalFocus)).toBe(true);
        expect(isFluentReadUiEvent({target: null} as unknown as Event, docWithNormalFocus)).toBe(false);
        expect(isFluentReadUiEvent({target: normalNode, type: 'keydown'} as unknown as Event, docWithUiFocus)).toBe(true);

        // 指针事件仅审查点击路径，不因先前聚焦在扩展 UI 上而误拦页面空白区点击
        expect(isFluentReadUiEvent({target: normalNode, clientX: 20, clientY: 30} as unknown as Event, docWithUiFocus)).toBe(false);
        expect(isFluentReadUiEvent({target: normalNode, pointerType: 'mouse'} as unknown as Event, docWithUiFocus)).toBe(false);
        expect(isFluentReadUiEvent({target: normalNode, type: 'dblclick'} as unknown as Event, docWithUiFocus)).toBe(false);
        expect(isFluentReadUiEvent({target: uiNode, type: 'mousedown'} as unknown as Event, docWithNormalFocus)).toBe(true);
        // 无 type 字符串的非指针事件继续回退检查焦点
        expect(isFluentReadUiEvent({target: normalNode} as unknown as Event, docWithUiFocus)).toBe(true);
    });

    it('统一检测普通输入控件、contenteditable 与开放 ShadowRoot 内的可编辑焦点', () => {
        const input = {tagName: 'INPUT', getAttribute: () => 'text', closest: () => null};
        const shadowEditableHost = {
            tagName: 'MY-EDITOR',
            getAttribute: () => null,
            closest: () => null,
            shadowRoot: {
                activeElement: {tagName: 'TEXTAREA', getAttribute: () => null, closest: () => null},
            },
        };
        const bodyNode = {tagName: 'BODY', getAttribute: () => null, closest: () => null};

        const editableDoc = {activeElement: shadowEditableHost} as unknown as Document;
        const emptyDoc = {activeElement: null} as unknown as Document;
        const bodyDoc = {activeElement: bodyNode} as unknown as Document;

        expect(isEditableContext(null, editableDoc)).toBe(true);
        expect(isEditableContext(null, emptyDoc)).toBe(false);
        expect(isEditableContext(null, bodyDoc)).toBe(false);
        expect(isEditableContext({composedPath: () => [input]} as unknown as Event, bodyDoc)).toBe(true);

        // 省略 document 时回退全局 document；全局 document 缺失时安全返回 false
        vi.stubGlobal('document', editableDoc);
        expect(isEditableContext()).toBe(true);
        vi.stubGlobal('document', undefined);
        expect(isEditableContext()).toBe(false);

        // 指针事件仅审查事件路径，不因无关聚焦输入控件误拦 <p>
        const paragraph = {tagName: 'P', getAttribute: () => null, closest: () => null};
        expect(isEditableContext({type: 'pointermove', target: paragraph, composedPath: () => [paragraph]} as unknown as Event, editableDoc)).toBe(false);
        expect(isEditableContext({type: 'pointermove', target: input, composedPath: () => [input]} as unknown as Event, bodyDoc)).toBe(true);
    });
});

describe('createTriggerArbitrator 跨通道锁、冷却与拖拽选区护栏', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('支持默认时钟与跨通道冷却：阻止其他通道连发，但允许同通道重复切换', () => {
        let now = 1_000;
        const arbitrator = createTriggerArbitrator({now: () => now});
        expect(DEFAULT_TRIGGER_COOLDOWN_MS).toBeGreaterThan(0);
        expect(SELECTION_DRAG_THRESHOLD_PX).toBeGreaterThan(0);

        // 默认选项构造也使用 Date.now 正常工作
        const defaultArb = createTriggerArbitrator();
        expect(defaultArb.getActiveLockChannel()).toBeNull();
        expect(defaultArb.isSuppressedByOtherChannel('full-page')).toBe(false);

        const bodyDoc = {activeElement: {tagName: 'BODY', getAttribute: () => null, closest: () => null}} as unknown as Document;
        expect(arbitrator.tryClaim('hover', {document: bodyDoc})).toBe(true);
        // 冷却期内阻止其他通道，但允许同通道继续触发
        expect(arbitrator.isSuppressedByOtherChannel('full-page', now + 50)).toBe(true);
        expect(arbitrator.tryClaim('full-page', {document: bodyDoc, now: now + 50})).toBe(false);
        expect(arbitrator.tryClaim('full-page-pointer', {document: bodyDoc, now: now + 50})).toBe(false);
        expect(arbitrator.tryClaim('hover', {document: bodyDoc, now: now + 50})).toBe(true);

        // 冷却到期后其他通道恢复可用，且允许同通道快速双切（full-page -> full-page），同时阻断跨通道误触（full-page -> hover）
        now += DEFAULT_TRIGGER_COOLDOWN_MS + 60;
        expect(arbitrator.tryClaim('full-page', {document: bodyDoc})).toBe(true);
        expect(arbitrator.tryClaim('full-page', {document: bodyDoc, now: now + 30})).toBe(true);
        expect(arbitrator.tryClaim('hover', {document: bodyDoc, now: now + 60})).toBe(false);
    });

    it('互斥锁阻止其他通道且仅归属当前锁句柄释放，不误释后续新锁', () => {
        const arbitrator = createTriggerArbitrator({cooldownMs: 0});
        const releaseSelection = arbitrator.acquireLock('selection');
        expect(arbitrator.getActiveLockChannel()).toBe('selection');
        expect(arbitrator.isSuppressedByOtherChannel('full-page')).toBe(true);
        expect(arbitrator.isSuppressedByOtherChannel('selection')).toBe(false);

        // 新锁接管后，旧 release 为空操作
        const releaseQuick = arbitrator.acquireLock('quick');
        expect(arbitrator.getActiveLockChannel()).toBe('quick');
        releaseSelection();
        expect(arbitrator.getActiveLockChannel()).toBe('quick');

        releaseQuick();
        expect(arbitrator.getActiveLockChannel()).toBeNull();
        releaseQuick();
        expect(arbitrator.getActiveLockChannel()).toBeNull();
    });

    it('编辑区、拖拽选区与 FluentRead UI 按通道差异化护栏拦截', () => {
        const input = {tagName: 'INPUT', getAttribute: () => 'text', closest: () => null};
        const ui = {id: 'fluent-read-floating-ball', hasAttribute: () => false, closest: () => null};
        const body = {tagName: 'BODY', getAttribute: () => null, closest: () => null};
        const inputDoc = {activeElement: input} as unknown as Document;
        const bodyDoc = {activeElement: body} as unknown as Document;
        const uiDoc = {activeElement: ui} as unknown as Document;

        const arbitrator = createTriggerArbitrator({cooldownMs: 0, dragThresholdPx: 8});

        // 1) 编辑区：hover/quick/section 拦截，input 放行；full-page 仅拦截打字键（Shift+1），放行 Alt+T
        expect(arbitrator.isBlockedFor('hover', {document: inputDoc})).toBe(true);
        expect(arbitrator.isBlockedFor('quick', {document: inputDoc})).toBe(true);
        expect(arbitrator.isBlockedFor('section', {document: inputDoc})).toBe(true);
        expect(arbitrator.isBlockedFor('input', {document: inputDoc})).toBe(false);
        expect(arbitrator.isBlockedFor('full-page', {
            document: inputDoc,
            event: {key: '!', code: 'Digit1', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false} as unknown as Event,
        })).toBe(true);
        expect(arbitrator.isBlockedFor('full-page', {
            document: inputDoc,
            event: {code: 'KeyT', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false} as unknown as Event,
        })).toBe(false);
        // 省略 context 时安全处理 document 缺失
        vi.stubGlobal('document', undefined);
        expect(arbitrator.isBlockedFor('full-page')).toBe(false);
        vi.stubGlobal('document', bodyDoc);
        expect(arbitrator.isBlockedFor('hover')).toBe(false);

        // 2) FluentRead UI 宿主页级通道拦截，command-palette 自身不误拦
        expect(arbitrator.isBlockedFor('full-page', {document: uiDoc})).toBe(true);
        expect(arbitrator.isBlockedFor('hover', {document: uiDoc})).toBe(true);
        expect(arbitrator.isBlockedFor('command-palette', {document: uiDoc})).toBe(false);

        // 3) 拖拽选区：低于阈值不拦截，超阈值或拖拽中产生选区后拦截页面触发器，但放行 selection 通道本身
        arbitrator.updatePointerTrack(50, 50); // 无 origin 时空操作
        arbitrator.noteSelectionChangeWhileDragging(); // 无 origin 时空操作
        expect(arbitrator.isSelectionDragActive()).toBe(false);

        arbitrator.beginPointerTrack(10, 10);
        arbitrator.updatePointerTrack(14, 13); // 5px < 8px
        expect(arbitrator.isSelectionDragActive()).toBe(false);
        arbitrator.updatePointerTrack(20, 10); // 10px >= 8px
        expect(arbitrator.isSelectionDragActive()).toBe(true);
        arbitrator.updatePointerTrack(30, 10); // 已拖拽态幂等
        expect(arbitrator.isBlockedFor('full-page', {document: bodyDoc})).toBe(true);
        expect(arbitrator.isBlockedFor('full-page-pointer', {document: bodyDoc})).toBe(true);
        expect(arbitrator.isBlockedFor('hover', {document: bodyDoc})).toBe(true);
        expect(arbitrator.isBlockedFor('selection', {document: bodyDoc})).toBe(false);

        arbitrator.endPointerTrack();
        expect(arbitrator.isSelectionDragActive()).toBe(false);
        arbitrator.beginPointerTrack(10, 10);
        arbitrator.noteSelectionChangeWhileDragging();
        expect(arbitrator.isSelectionDragActive()).toBe(true);
        arbitrator.reset();
        expect(arbitrator.isSelectionDragActive()).toBe(false);
    });

    it('attachLifecycle 跟踪指针拖拽并在 blur/visibilitychange/pagehide/route-change/abort 时彻底重置', () => {
        const docTarget = Object.assign(new StubEventTarget(), {hidden: false});
        const winTarget = new StubEventTarget();
        const arbitrator = createTriggerArbitrator({cooldownMs: 200, dragThresholdPx: 8});

        // 已中止 signal 直接重置并返回
        const aborted = new AbortController();
        aborted.abort();
        arbitrator.noteFired('hover');
        arbitrator.attachLifecycle(docTarget as unknown as Document, winTarget as unknown as Window, aborted.signal);
        expect(arbitrator.isSuppressedByOtherChannel('full-page')).toBe(false);

        const controller = new AbortController();
        arbitrator.attachLifecycle(docTarget as unknown as Document, winTarget as unknown as Window, controller.signal);

        // 忽略不可信、右键和触屏 pointerdown
        docTarget.emit('pointerdown', {isTrusted: false, button: 0, pointerType: 'mouse', clientX: 0, clientY: 0});
        docTarget.emit('pointerdown', {isTrusted: true, button: 2, pointerType: 'mouse', clientX: 0, clientY: 0});
        docTarget.emit('pointerdown', {isTrusted: true, button: 0, pointerType: 'touch', clientX: 0, clientY: 0});
        docTarget.emit('pointermove', {isTrusted: true, clientX: 100, clientY: 100});
        expect(arbitrator.isSelectionDragActive()).toBe(false);

        // 有效左键拖拽进入拖拽态，pointerup/pointercancel/dragstart 退出拖拽态
        docTarget.emit('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse'});
        docTarget.emit('pointermove', {isTrusted: false, clientX: 100, clientY: 100});
        expect(arbitrator.isSelectionDragActive()).toBe(false);
        docTarget.emit('pointermove', {isTrusted: true}); // 缺省坐标 (0,0) -> 0px
        expect(arbitrator.isSelectionDragActive()).toBe(false);
        docTarget.emit('pointermove', {isTrusted: true, clientX: 20, clientY: 0});
        expect(arbitrator.isSelectionDragActive()).toBe(true);
        docTarget.emit('pointerup', {});
        expect(arbitrator.isSelectionDragActive()).toBe(false);

        // selectionchange 仅接受可信事件
        docTarget.emit('pointerdown', {isTrusted: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10});
        docTarget.emit('selectionchange', {isTrusted: false});
        expect(arbitrator.isSelectionDragActive()).toBe(false);
        docTarget.emit('selectionchange', {isTrusted: true});
        expect(arbitrator.isSelectionDragActive()).toBe(true);
        docTarget.emit('pointercancel', {});
        expect(arbitrator.isSelectionDragActive()).toBe(false);

        // visibilitychange(hidden=false 不重置，hidden=true 重置)、route-change、blur、pagehide、abort 全部清空锁与冷却
        arbitrator.acquireLock('hover');
        docTarget.hidden = false;
        docTarget.emit('visibilitychange', {});
        expect(arbitrator.getActiveLockChannel()).toBe('hover');
        docTarget.hidden = true;
        docTarget.emit('visibilitychange', {});
        expect(arbitrator.getActiveLockChannel()).toBeNull();

        for (const triggerReset of [
            () => docTarget.emit('fluentread-route-change', {}),
            () => winTarget.emit('blur', {}),
            () => winTarget.emit('pagehide', {}),
        ]) {
            arbitrator.acquireLock('selection');
            triggerReset();
            expect(arbitrator.getActiveLockChannel()).toBeNull();
        }

        arbitrator.acquireLock('quick');
        controller.abort();
        expect(arbitrator.getActiveLockChannel()).toBeNull();
    });
});

describe('hotkeyRuntime 与 triggerArbitrator 联合防误触', () => {
    let docTarget: StubEventTarget & {getElementById: ReturnType<typeof vi.fn>; hidden: boolean; activeElement: unknown};
    let winTarget: StubEventTarget & {getSelection: ReturnType<typeof vi.fn>};

    beforeEach(() => {
        vi.clearAllMocks();
        Object.assign(runtimeMocks.config, {
            on: true,
            floatingBallHotkey: 'Alt+T',
            customFloatingBallHotkey: '',
            hotkey: 'none',
            customHotkey: '',
            selectionTranslatorTrigger: 'direct',
            selectionTranslatorMode: 'bilingual',
            disableSelectionTranslator: false,
            customSelectionTranslatorHotkey: '',
            selectionClickSelectEnabled: false,
        });
        docTarget = Object.assign(new StubEventTarget(), {
            getElementById: vi.fn(() => null),
            hidden: false,
            activeElement: {tagName: 'BODY', getAttribute: () => null, closest: () => null},
        });
        winTarget = Object.assign(new StubEventTarget(), {
            getSelection: vi.fn(() => null),
        });
        vi.stubGlobal('document', docTarget);
        vi.stubGlobal('window', winTarget);
        vi.stubGlobal('navigator', {platform: 'MacIntel'});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('悬停触发后的冷却窗口与拖拽选区均抑制全文快捷键与指针手势误触，keyup 期间被其他通道抢锁时取消回退', async () => {
        let now = 5_000;
        const arbitrator = createTriggerArbitrator({cooldownMs: 200, now: () => now});
        const toggleFullPage = vi.fn();
        const {createContentHotkeyRuntime} = await import('@/src/app/content/hotkeyRuntime');
        const runtime = createContentHotkeyRuntime(() => false, {toggleFullPage, triggerArbitrator: arbitrator});
        const controller = new AbortController();
        runtime.installFloatingBallHotkey(controller.signal);

        // 1) 刚完成 hover 触发后的冷却期内，全文 Alt+T 被抑制
        arbitrator.noteFired('hover', now);
        docTarget.emit('keydown', {isTrusted: true, repeat: false, key: 'Alt', code: 'AltLeft', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        docTarget.emit('keydown', {isTrusted: true, repeat: false, key: 't', code: 'KeyT', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()});
        expect(toggleFullPage).not.toHaveBeenCalled();

        // 2) 指针手势（DoubleClick）在跨通道冷却期被抑制，过期后恢复
        runtimeMocks.config.floatingBallHotkey = 'DoubleClick';
        const blank = {tagName: 'DIV', id: '', matches: () => false};
        docTarget.emit('dblclick', {isTrusted: true, button: 0, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, target: blank, composedPath: () => [blank], preventDefault: vi.fn()});
        expect(toggleFullPage).not.toHaveBeenCalled();

        now += 250;
        docTarget.emit('dblclick', {isTrusted: true, button: 0, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, target: blank, composedPath: () => [blank], preventDefault: vi.fn()});
        expect(toggleFullPage).toHaveBeenCalledTimes(1);

        // 3) 共用 F9 在 keydown 排队后，若 keyup 前另一通道已持锁，则取消全文回退触发
        Object.assign(runtimeMocks.config, {
            floatingBallHotkey: 'F9',
            selectionTranslatorTrigger: 'custom',
            customSelectionTranslatorHotkey: 'F9',
        });
        now += 300;
        const f9 = {isTrusted: true, repeat: false, key: 'F9', code: 'F9', altKey: false, ctrlKey: false, shiftKey: false, metaKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn()};
        docTarget.emit('keydown', f9);
        const release = arbitrator.acquireLock('selection');
        docTarget.emit('keyup', f9);
        expect(toggleFullPage).toHaveBeenCalledTimes(1);
        release();
        controller.abort();
    });

    it('resolveHoverTargetEvent 沿开放 ShadowRoot 构建事件路径并防护空命中与自环', () => {
        expect(resolveHoverTargetEvent({} as Document, 10, 20)).toBeUndefined();
        expect(resolveHoverTargetEvent({elementFromPoint: () => null} as unknown as Document, 10, 20)?.target).toBeNull();
        expect(resolveHoverTargetEvent({elementFromPoint: () => null} as unknown as Document, 10, 20)?.composedPath()).toEqual([]);

        const leaf = {shadowRoot: null} as unknown as Element;
        const innerRoot = {elementFromPoint: () => leaf};
        const host = {shadowRoot: innerRoot} as unknown as Element;
        const resolved = resolveHoverTargetEvent({elementFromPoint: () => host} as unknown as Document, 10, 20);
        expect(resolved?.type).toBe('pointermove');
        expect(resolved?.target).toBe(leaf);
        expect(resolved?.composedPath()).toEqual([leaf, innerRoot, host]);

        const selfHost: any = {};
        selfHost.shadowRoot = {elementFromPoint: () => selfHost};
        expect(resolveHoverTargetEvent({elementFromPoint: () => selfHost} as unknown as Document, 10, 20)?.composedPath()).toEqual([selfHost]);
    });
});
