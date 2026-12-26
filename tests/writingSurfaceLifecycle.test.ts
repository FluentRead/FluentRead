/**
 * @file tests/writingSurfaceLifecycle.test.ts
 * 文件职责：执行真实写作入口 SFC（WritingSurface.vue）的动态文档、深浅色自适应、紧凑站点、焦点恢复、观察器性能与异步保存生命周期。
 * 主要内容：验证单枚胶囊触发按钮与紧凑站点图标模式、再次点击入口及重复快捷键收起、右键打开面板菜单、系统深浅色响应式监听与宿主背景亮度采样、整页 body 替换恢复与非一等站点收起时暂停观察、卸载后拒绝迟到保存重建入口，以及向面板传递站点/选区/截断元信息与写回模式。
 * 模块边界：只替换配置、浏览器消息和子面板端口；编辑器发现、入口创建及真实 Vue setup/watch/lifecycle 均执行生产代码，不请求在线服务。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const dom = await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {document, window} = parseHTML('<html><head></head><body></body></html>');
    for (const key of ['window', 'document', 'Element', 'HTMLElement', 'Node', 'SVGElement', 'MutationObserver']) {
        Object.defineProperty(globalThis, key, {configurable: true, value: key === 'window' ? window : (window as any)[key]});
    }
    const rect = {x: 0, y: 0, width: 400, height: 100, left: 0, top: 0, right: 400, bottom: 100, toJSON: () => ({})};
    window.HTMLElement.prototype.getBoundingClientRect = () => rect;
    window.HTMLElement.prototype.getClientRects = () => [rect] as any;
    const style = () => ({display: 'block', visibility: 'visible', backgroundColor: 'rgba(0, 0, 0, 0)'});
    Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: style});
    Object.defineProperty(globalThis, 'getComputedStyle', {configurable: true, value: style});
    Object.defineProperty(globalThis, 'location', {configurable: true, value: {href: 'https://github.com/fluent/read/issues/1'}});
    return {document, window};
});

const mediaState = vi.hoisted(() => {
    const listeners = new Set<(event: any) => void>();
    const mql = {
        matches: false,
        addEventListener: vi.fn((type: string, cb: (event: any) => void) => {
            if (type === 'change') listeners.add(cb);
        }),
        removeEventListener: vi.fn((type: string, cb: (event: any) => void) => {
            if (type === 'change') listeners.delete(cb);
        }),
    };
    return {listeners, mql};
});

Object.defineProperty(dom.window, 'matchMedia', {configurable: true, value: () => mediaState.mql});
Object.defineProperty(globalThis, 'matchMedia', {configurable: true, value: () => mediaState.mql});

const ports = vi.hoisted(() => ({
    config: {} as any,
    subscribers: new Set<(next: any) => void>(),
    patch: vi.fn(),
    send: vi.fn(),
    releaseGeneric: vi.fn(),
    panelProps: null as Record<string, any> | null,
    openHeaderMenu: vi.fn(),
    stopPanel: vi.fn(),
    emitPanel: null as null | ((event: string, ...args: any[]) => void),
}));

vi.mock('webextension-polyfill', () => ({default: {runtime: {getURL: (path: string) => `chrome-extension://test${path}`, sendMessage: ports.send}}}));
vi.mock('@/src/services/config/store', () => ({
    config: ports.config,
    requestConfigPatch: ports.patch,
    subscribeConfig: (listener: (next: any) => void) => {
        ports.subscribers.add(listener);
        return () => ports.subscribers.delete(listener);
    },
}));
vi.mock('@/src/ui/i18n', async () => {
    const {ref} = await import('vue');
    return {
        useUiI18n: () => ({
            t: (key: string) => key,
            translateLegacy: (text: string) => text,
            language: ref('zh-CN'),
            bundleRevision: ref(0),
        }),
    };
});
vi.mock('@/src/features/writing-assistant/ui/WritingPanel.vue', async () => {
    const {h, defineComponent} = await import('vue');
    return {
        default: defineComponent({
            name: 'WritingPanelStub',
            props: [
                'active', 'anchor', 'initialDraft', 'initialContext', 'initialIntent',
                'sessionKey', 'plainTextOutput', 'site', 'hasSelection', 'richMediaProtected', 'truncated',
                'dark', 'canHideOnSite', 'externalError', 'applyDraft',
            ],
            emits: ['close', 'hideOnSite', 'busyChange'],
            setup(props, {expose, emit}) {
                ports.emitPanel = emit as any;
                expose({openHeaderMenu: ports.openHeaderMenu, stop: ports.stopPanel});
                return () => {
                    ports.panelProps = {...props};
                    return h('section', {'data-writing-panel-fixture': ''}, [h('button', 'Panel action')]);
                };
            },
        }),
    };
});

import {createApp, nextTick, type App} from 'vue';
import WritingSurface from '@/src/features/writing-assistant/ui/WritingSurface.vue';
import {dismissWritingForVisit, restoreWritingForVisit, writingEntrySaveFailure} from '@/src/features/writing-assistant/entrySession';
import {hasWritingPanelController, isWritingPanelBusy, isWritingPanelOpen, registerGenericWritingReleaser, requestOpenWritingForEditor} from '@/src/features/writing-assistant/shortcutRuntime';

let app: App | undefined;
const markup = '<main><form><textarea name="comment[body]">Draft</textarea><button type="submit">Comment</button></form></main>';
function entries() { return dom.document.querySelectorAll('[data-fluent-read-ui="writing-entry"]'); }
async function settle() { await vi.dynamicImportSettled(); for (let index = 0; index < 6; index++) await Promise.resolve(); await nextTick(); }

function mount() {
    const host = dom.document.createElement('div');
    host.setAttribute('data-fluent-read-ui', 'writing-test');
    dom.document.documentElement.append(host);
    app = createApp(WritingSurface);
    app.config.warnHandler = () => {};
    const vm = app.mount(host);
    return (vm as any).$.setupState as Record<string, any>;
}

beforeEach(() => {
    vi.useFakeTimers();
    ports.patch.mockReset().mockResolvedValue(undefined);
    ports.send.mockReset().mockResolvedValue(undefined);
    ports.releaseGeneric.mockReset();
    registerGenericWritingReleaser(ports.releaseGeneric);
    ports.openHeaderMenu.mockReset();
    ports.stopPanel.mockReset();
    ports.emitPanel = null;
    ports.panelProps = null;
    restoreWritingForVisit();
    mediaState.mql.matches = false;
    mediaState.mql.addEventListener.mockClear();
    mediaState.mql.removeEventListener.mockClear();
    mediaState.listeners.clear();
    Object.assign(location, {href: 'https://github.com/fluent/read/issues/1'});
    Object.assign(ports.config, {
        on: true,
        theme: 'light',
        disabledExtensionDomains: [],
        writing: {enabled: true, disabledDomains: [], writingHotkey: 'Alt+Shift+W'},
    });
    const defaultStyle = () => ({display: 'block', visibility: 'visible', backgroundColor: 'rgba(0, 0, 0, 0)'});
    Object.defineProperty(dom.window, 'getComputedStyle', {configurable: true, value: defaultStyle});
    Object.defineProperty(globalThis, 'getComputedStyle', {configurable: true, value: defaultStyle});
    dom.document.body.innerHTML = markup;
    writingEntrySaveFailure.value = false;
});

afterEach(async () => {
    app?.unmount();
    app = undefined;
    await settle();
    vi.useRealTimers();
    dom.document.querySelectorAll('[data-fluent-read-ui="writing-test"]').forEach(node => node.remove());
    Reflect.deleteProperty(dom.window, 'visualViewport');
});

describe('写作入口真实组件生命周期', () => {
    it('renders a single sleek pill trigger on standard sites and icon-only compact trigger on compact chat sites', async () => {
        mount();
        expect(entries()).toHaveLength(1);
        const host = entries()[0] as HTMLElement;
        const buttons = host.shadowRoot!.querySelectorAll('button');
        expect(buttons).toHaveLength(1);
        expect(host.getAttribute('data-compact')).toBeNull();
        expect(host.getAttribute('data-site')).toBe('github');
        const css = host.shadowRoot!.querySelector('style')!.textContent!;
        expect(css).toContain(':host([data-theme=dark]){color-scheme:dark}');
        expect(css).toContain(':host([data-site="github"]) button{height:32px;padding:0 12px;border-radius:6px');
        expect(css).toContain(':host([data-theme=dark]) button:hover');
        expect(css).toContain('button[aria-expanded="true"]');
        expect(css).toContain(':host([data-theme=dark]) button:focus-visible');
        expect(css).toContain('prefers-reduced-motion:reduce');
        expect(css).toContain('opacity:.68;filter:grayscale(.88)');
        expect(css).toContain('button:hover img,button:focus-visible img,button[aria-expanded="true"] img{opacity:.94;filter:grayscale(.28)}');
        expect(css).toContain('@media (prefers-reduced-motion:reduce){button,img{transition:none}}');
        expect(css).toContain('@media (forced-colors:active){img{opacity:1;filter:none}}');

        // Compact chat site (Discord) sets data-compact="true"
        app!.unmount();
        app = undefined;
        location.href = 'https://discord.com/channels/1/2';
        dom.document.body.innerHTML = '<main><form><div role="textbox" data-slate-editor="true" contenteditable="true"></div><button type="submit">Send</button></form></main>';
        mount();
        expect(entries()).toHaveLength(1);
        expect((entries()[0] as HTMLElement).getAttribute('data-compact')).toBe('true');
    });

    it('toggles closed on second entry click or repeat shortcut, and opens header menu on right-click', async () => {
        const state = mount();
        const editor = dom.document.querySelector<HTMLTextAreaElement>('textarea')!;
        const focus = vi.spyOn(editor, 'focus');
        const trigger = entries()[0].shadowRoot!.querySelector<HTMLButtonElement>('button')!;
        // mousedown calls preventDefault() so clicking the trigger never blurs contenteditable or clears selection
        const mousedown = new dom.window.Event('mousedown', {bubbles: true, cancelable: true});
        trigger.dispatchEvent(mousedown);
        expect(mousedown.defaultPrevented).toBe(true);

        trigger.click();
        await settle();
        expect(state.opened).toBe(true);
        expect(hasWritingPanelController()).toBe(true);
        expect(isWritingPanelOpen()).toBe(true);
        expect(trigger.getAttribute('aria-expanded')).toBe('true');

        // Second click toggles closed and restores editor focus without releasing first-class site
        trigger.click();
        await settle();
        expect(state.opened).toBe(false);
        expect(isWritingPanelOpen()).toBe(false);
        expect(ports.releaseGeneric).not.toHaveBeenCalled();
        expect(focus).toHaveBeenCalledWith({preventScroll: true});

        // Shortcut opens then second shortcut toggles closed
        requestOpenWritingForEditor(editor);
        await settle();
        expect(state.opened).toBe(true);
        requestOpenWritingForEditor(editor);
        await settle();
        expect(state.opened).toBe(false);

        // Right-click opens panel with header menu
        const ctxEvent = new dom.window.Event('contextmenu', {bubbles: true, cancelable: true});
        trigger.dispatchEvent(ctxEvent);
        await settle();
        expect(ctxEvent.defaultPrevented).toBe(true);
        expect(state.opened).toBe(true);
        expect(ports.openHeaderMenu).toHaveBeenCalledOnce();
    });

    it('flushes pendingOpenMenu when right-click triggers initial async WritingPanel mount', async () => {
        const vmState = mount();
        expect(vmState.isHostElementDark(null)).toBeNull();
        const trigger = entries()[0].shadowRoot!.querySelector('button')!;
        const ctxEvent = new dom.window.Event('contextmenu', {bubbles: true, cancelable: true});
        trigger.dispatchEvent(ctxEvent);
        await settle();
        expect(ctxEvent.defaultPrevented).toBe(true);
        expect(ports.openHeaderMenu).toHaveBeenCalledOnce();
        // Second right-click closed synchronously before nextTick cancels pendingOpenMenu (line 525 false branch)
        trigger.dispatchEvent(new dom.window.Event('contextmenu', {bubbles: true, cancelable: true}));
        trigger.click();
        await settle();
        expect(ports.openHeaderMenu).toHaveBeenCalledOnce();
    });

    it('reactively tracks matchMedia dark theme, samples host editor luminance in auto mode, and cleans up on unmount', async () => {
        Object.assign(ports.config, {theme: 'auto'});
        const state = mount();
        expect(mediaState.mql.addEventListener).toHaveBeenCalledWith('change', expect.any(Function));
        expect(entries()[0].getAttribute('data-theme')).toBe('light');

        // System switches to dark mode reactively
        mediaState.mql.matches = true;
        for (const cb of mediaState.listeners) cb({matches: true});
        await settle();
        expect(entries()[0].getAttribute('data-theme')).toBe('dark');

        // OS switches back to light, but host editor has dark background (e.g. GitHub Dark)
        mediaState.mql.matches = false;
        for (const cb of mediaState.listeners) cb({matches: false});
        const darkHostStyle = () => ({display: 'block', visibility: 'visible', backgroundColor: 'rgb(13, 17, 23)'});
        Object.defineProperty(dom.window, 'getComputedStyle', {configurable: true, value: darkHostStyle});
        Object.defineProperty(globalThis, 'getComputedStyle', {configurable: true, value: darkHostStyle});
        for (const listener of ports.subscribers) listener({...ports.config, theme: 'auto'});
        await settle();
        expect(entries()[0].getAttribute('data-theme')).toBe('dark');
        expect(state.panelDark).toBe(true);
        state.open(dom.document.querySelector('textarea')!);
        await settle();
        expect(ports.panelProps?.dark).toBe(true);
        state.close(false);

        // Light host background overrides dark OS in auto mode
        mediaState.mql.matches = true;
        const lightHostStyle = () => ({display: 'block', visibility: 'visible', backgroundColor: 'rgb(255, 255, 255)'});
        Object.defineProperty(dom.window, 'getComputedStyle', {configurable: true, value: lightHostStyle});
        Object.defineProperty(globalThis, 'getComputedStyle', {configurable: true, value: lightHostStyle});
        for (const cb of mediaState.listeners) cb({matches: true});
        await settle();
        expect(entries()[0].getAttribute('data-theme')).toBe('light');

        app!.unmount();
        app = undefined;
        expect(mediaState.mql.removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
    });

    it('saves site exclusion via hideOnSite, prevents duplicate concurrent saves, and surfaces save failures cleanly', async () => {
        ports.patch.mockImplementationOnce(async (_patch, send) => {
            await send({type: 'persistConfig', fixture: 'site-exclusion'});
        });
        const state = mount();
        await state.hideOnSite();
        expect(ports.patch).toHaveBeenCalledWith(
            {writing: {enabled: true, disabledDomains: ['github.com'], writingHotkey: 'Alt+Shift+W'}},
            expect.any(Function),
        );
        expect(ports.send).toHaveBeenCalledWith({type: 'persistConfig', fixture: 'site-exclusion'});
        expect(state.surfaceError).toBe('');

        // Concurrent save deduplication
        let resolve!: () => void;
        ports.patch.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
        const pending = state.hideOnSite();
        await state.hideOnSite();
        expect(ports.patch).toHaveBeenCalledTimes(2);
        resolve();
        await pending;

        // Rejected save surfaces error to panel while active
        ports.patch.mockRejectedValueOnce(new Error('save failed'));
        await state.hideOnSite();
        expect(writingEntrySaveFailure.value).toBe(true);
        expect(state.surfaceError).toBe('inputWriting.input.errorGeneric');

        // Opening editor consumes persisted failure flag into surfaceError
        const editor = dom.document.querySelector<HTMLTextAreaElement>('textarea')!;
        state.open(editor);
        await settle();
        expect(ports.panelProps?.externalError).toBe('inputWriting.input.errorGeneric');
        expect(writingEntrySaveFailure.value).toBe(false);
        state.close(false);

        // Invalid route rejects without persisting empty domain
        location.href = 'invalid route';
        await state.hideOnSite();
        expect(ports.patch).toHaveBeenCalledTimes(3);
        expect(writingEntrySaveFailure.value).toBe(true);
        expect(state.surfaceError).toBe('inputWriting.input.errorGeneric');
    });

    it.each(['success', 'failure'] as const)('卸载后保存 %s 不重建入口，失败标记保留', async outcome => {
        let resolve!: () => void;
        let reject!: (error: Error) => void;
        ports.patch.mockImplementationOnce(() => new Promise<void>((done, fail) => { resolve = done; reject = fail; }));
        const state = mount();
        expect(entries()).toHaveLength(1);
        const pending = state.hideOnSite();
        app!.unmount();
        app = undefined;
        expect(entries()).toHaveLength(0);
        if (outcome === 'success') resolve();
        else reject(new Error('fixture failure'));
        await pending;
        await settle();
        await vi.advanceTimersByTimeAsync(200);
        await settle();
        expect(entries()).toHaveLength(0);
        expect(writingEntrySaveFailure.value).toBe(outcome === 'failure');
    });

    it('整 body 替换后自动恢复原生操作行入口，节流 180ms 且不监听 transitionend/characterData/style', async () => {
        const docAdd = vi.spyOn(dom.document, 'addEventListener');
        const observeSpy = vi.spyOn(dom.window.MutationObserver.prototype, 'observe');
        mount();
        expect(entries()).toHaveLength(1);
        expect(docAdd.mock.calls.some(([type]) => type === 'transitionend')).toBe(false);
        const bodyObserveCall = observeSpy.mock.calls.find(([target]) => target === dom.document.body);
        expect(bodyObserveCall).toBeTruthy();
        expect(bodyObserveCall![1]).toEqual({
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['hidden', 'inert', 'aria-hidden', 'disabled', 'aria-disabled'],
        });

        const previous = entries()[0];
        const body = dom.document.createElement('body');
        body.innerHTML = markup;
        dom.document.body.replaceWith(body);
        await settle();
        await vi.advanceTimersByTimeAsync(200);
        await settle();
        expect(entries()).toHaveLength(1);
        expect(entries()[0]).not.toBe(previous);
        expect(entries()[0].nextElementSibling?.textContent).toBe('Comment');

        body.querySelector('textarea')!.remove();
        await settle();
        await vi.advanceTimersByTimeAsync(200);
        await settle();
        expect(entries()).toHaveLength(0);

        // Hydration settle timer automatically recovers GitHub entry after refresh when CSS finishes painting without DOM mutations
        body.innerHTML = '<main><form><textarea name="comment[body]">Refreshed</textarea><div class="actions"><button type="button" name="comment_and_close">Close pull request</button><button type="submit">Comment</button></div></form></main>';
        const delayedTextarea = body.querySelector<HTMLTextAreaElement>('textarea')!;
        let layoutReady = false;
        delayedTextarea.getBoundingClientRect = () => (layoutReady
            ? {x: 0, y: 0, width: 400, height: 100, left: 0, top: 0, right: 400, bottom: 100, toJSON: () => ({})}
            : {x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0, toJSON: () => ({})});
        await vi.advanceTimersByTimeAsync(200);
        await settle();
        expect(entries()).toHaveLength(0);
        // Layout becomes ready with zero DOM mutations -> bounded 250ms hydration settle timer mounts entry at leftmost
        layoutReady = true;
        await vi.advanceTimersByTimeAsync(260);
        await settle();
        expect(entries()).toHaveLength(1);
        expect([...body.querySelector('.actions')!.children].map(node => node.textContent)).toEqual(['', 'Close pull request', 'Comment']);

        // Turbo / load readiness events immediately mount newly hydrated editors
        body.innerHTML = '';
        dom.window.dispatchEvent(new dom.window.Event('load'));
        expect(entries()).toHaveLength(0);
        body.innerHTML = markup;
        dom.document.dispatchEvent(new dom.window.Event('turbo:load'));
        expect(entries()).toHaveLength(1);

        body.innerHTML = markup;
        await settle();
        await vi.advanceTimersByTimeAsync(200);
        await settle();
        expect(entries()).toHaveLength(1);

        app!.unmount();
        app = undefined;
        body.innerHTML = markup;
        await settle();
        await vi.advanceTimersByTimeAsync(200);
        await settle();
        expect(entries()).toHaveLength(0);
        expect(ports.subscribers.size).toBe(0);
        docAdd.mockRestore();
        observeSpy.mockRestore();
    });

    it('passes site, truncated, selection metadata and applies drafts safely without overwriting newer edits', async () => {
        const state = mount();
        const editor = dom.document.querySelector<HTMLTextAreaElement>('textarea')!;
        editor.value = 'a'.repeat(12050);
        const trigger = entries()[0].shadowRoot!.querySelector<HTMLButtonElement>('button')!;
        trigger.click();
        await settle();

        expect(state.opened).toBe(true);
        expect(state.draft.length).toBe(12000);
        expect(state.truncated).toBe(true);
        expect(ports.panelProps?.site).toBe('github');
        expect(ports.panelProps?.truncated).toBe(true);
        expect(state.richMediaProtected).toBe(false);
        expect(state.context).toContain('当前项目：fluent/read');

        const session = state.sessionKey;
        state.close();
        await settle();
        trigger.click();
        await settle();
        expect(state.sessionKey).toBe(session);

        editor.value = 'More recent user text';
        expect(await state.fillDraft('Outdated generated text')).toContain('已被修改');
        expect(editor.value).toBe('More recent user text');

        state.close(false);
        trigger.click();
        await settle();
        expect(state.sessionKey).toBe(session + 1);
        expect(state.truncated).toBe(false);

        const changed = vi.fn();
        editor.addEventListener('input', changed);
        expect(await state.fillDraft('Accepted draft', 'replace')).toBeUndefined();
        expect(editor.value).toBe('Accepted draft');
        expect(changed).toHaveBeenCalledOnce();
        expect(state.opened).toBe(false);

        // Selection scoping: highlighting a substring scopes draft to selection and includes full draft in context
        editor.value = 'Paragraph one.\n\nFix this sentence please.\n\nParagraph three.';
        editor.selectionStart = 16;
        editor.selectionEnd = 41;
        trigger.click();
        await settle();
        expect(state.hasSelection).toBe(true);
        expect(state.draft).toBe('Fix this sentence please.');
        expect(state.context).toContain('Paragraph one.');
        expect(state.context).toContain('当前项目：fluent/read');
        expect(await state.fillDraft('Polished sentence.', 'replace-selection')).toBeUndefined();
        expect(editor.value).toBe('Paragraph one.\n\nPolished sentence.\n\nParagraph three.');

        // Selection equal to entire text does not duplicate draft in context
        editor.value = 'Entire text';
        editor.selectionStart = 0;
        editor.selectionEnd = editor.value.length;
        trigger.click();
        await settle();
        expect(state.draft).toBe('Entire text');
        expect(state.context).not.toContain('Entire text');
        state.close(false);

        Object.assign(ports.config, {on: false});
        state.scan();
        expect(await state.fillDraft('Disabled')).toBe('inputWriting.writing.globalPaused');
        expect(entries()).toHaveLength(0);
    });

    it('dismisses on outside pointerdown without stealing focus and reopens unchanged session', async () => {
        const listen = vi.spyOn(dom.document, 'addEventListener');
        const state = mount();
        const editor = dom.document.querySelector<HTMLTextAreaElement>('textarea')!;
        const focus = vi.spyOn(editor, 'focus');
        const entry = entries()[0] as HTMLElement;
        const trigger = entry.shadowRoot!.querySelector<HTMLButtonElement>('button')!;
        trigger.click();
        await settle();
        const session = state.sessionKey;
        const panel = dom.document.querySelector('[data-writing-panel-fixture]')!;
        const action = panel.querySelector('button')!;

        const pointer = (path: EventTarget[]) => {
            const event = new dom.window.Event('pointerdown', {bubbles: true, cancelable: true});
            Object.defineProperty(event, 'composedPath', {value: () => path});
            dom.document.dispatchEvent(event);
            return event;
        };

        pointer([action, panel, dom.document.documentElement, dom.document]);
        pointer([trigger, entry.shadowRoot!, entry, dom.document]);
        expect(state.opened).toBe(true);
        expect(state.sessionKey).toBe(session);

        const outside = dom.document.createElement('button');
        dom.document.body.append(outside);
        const clicked = vi.fn();
        outside.addEventListener('click', clicked);
        const event = pointer([outside, dom.document.body, dom.document]);
        outside.click();
        await settle();
        expect(state.opened).toBe(false);
        expect(focus).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(false);
        expect(clicked).toHaveBeenCalledOnce();
        expect(trigger.getAttribute('aria-expanded')).toBe('false');

        trigger.click();
        await settle();
        expect(state.opened).toBe(true);
        expect(state.sessionKey).toBe(session);

        const listener = listen.mock.calls.find(([type]) => type === 'pointerdown')!;
        expect(listener[2]).toEqual(expect.objectContaining({capture: true, signal: expect.any(AbortSignal)}));
        app!.unmount();
        app = undefined;
        expect((listener[2] as AddEventListenerOptions).signal!.aborted).toBe(true);
        listen.mockRestore();
    });

    it('route changes close old sessions and recompute reply versus new issue draft intent', async () => {
        const state = mount();
        const editor = dom.document.querySelector<HTMLTextAreaElement>('textarea')!;
        editor.value = '';
        state.open(editor);
        expect(state.intent).toBe('reply');
        const previousSession = state.sessionKey;

        location.href = 'https://github.com/fluent/read/issues/new';
        editor.name = 'issue[body]';
        editor.setAttribute('name', 'issue[body]');
        dom.document.dispatchEvent(new dom.window.Event('fluentread-route-change'));
        expect(state.opened).toBe(false);
        expect(state.snapshot).toBeUndefined();

        state.open(editor);
        expect(state.intent).toBe('draft');
        expect(state.sessionKey).toBeGreaterThan(previousSession);
        state.close(false);

        location.href = 'https://example.com/';
        dom.window.dispatchEvent(new dom.window.Event('hashchange'));
        expect(entries()).toHaveLength(0);
        expect(state.opened).toBe(false);
    });

    it('pauses MutationObserver on generic sites when closed and connects only while panel is open', async () => {
        location.href = 'https://example.com/article';
        dom.document.title = 'Example article';
        dom.document.body.innerHTML = '<article><h1>Article heading</h1><p>Helpful surrounding paragraph.</p><textarea aria-label="Reply box">Draft text</textarea></article>';
        const observeSpy = vi.spyOn(dom.window.MutationObserver.prototype, 'observe');
        const disconnectSpy = vi.spyOn(dom.window.MutationObserver.prototype, 'disconnect');

        const state = mount();
        expect(entries()).toHaveLength(0);
        // Generic site starts with panel closed -> observer must NOT observe document.body
        expect(observeSpy.mock.calls.some(([target]) => target === dom.document.body)).toBe(false);

        const editor = dom.document.querySelector<HTMLTextAreaElement>('textarea')!;
        requestOpenWritingForEditor(editor);
        await settle();
        expect(state.opened).toBe(true);
        expect(state.anchor).toBe(editor);
        expect(ports.panelProps?.site).toBe('generic');
        expect(observeSpy.mock.calls.some(([target]) => target === dom.document.body)).toBe(true);

        // Closing panel disconnects observer and releases generic writing assistant host
        disconnectSpy.mockClear();
        state.close(false);
        await settle();
        expect(disconnectSpy).toHaveBeenCalled();
        expect(ports.releaseGeneric).toHaveBeenCalledWith('https://example.com/article');

        // Managed rich editor (Slate) attempts synthetic paste (canInsert=true) and reports fallback error when ignored
        const slate = dom.document.createElement('div');
        slate.setAttribute('contenteditable', 'true');
        slate.setAttribute('data-slate-editor', 'true');
        slate.textContent = 'Slate draft';
        dom.document.body.append(slate);
        requestOpenWritingForEditor(slate);
        await settle();
        expect(state.opened).toBe(true);
        expect(state.richMediaProtected).toBe(false);
        const slateResult = state.fillDraft('Should copy');
        // Closing panel before 80ms async paste settles triggers race guard without mutating state
        state.close(false);
        await vi.runAllTimersAsync();
        expect(await slateResult).toContain('页面框架托管');
        slate.remove();
        state.scan();
        await settle();
        expect(state.opened).toBe(false);

        observeSpy.mockRestore();
        disconnectSpy.mockRestore();
    });

    it('uses Gmail conversation context for reply intent, marks rich drafts as richMediaProtected, blocks replace, and permits safe append', async () => {
        location.href = 'https://mail.google.com/mail/u/0/#inbox/fixture';
        dom.document.body.innerHTML = '<main role="main"><div class="a3s">Selected conversation</div><form><div contenteditable="true" role="textbox"></div><button type="submit">Send</button></form></main>';
        const state = mount();
        const editor = dom.document.querySelector<HTMLElement>('[contenteditable]')!;
        state.open(editor);
        expect(state.intent).toBe('reply');
        expect(state.context).toBe('当前邮件：Selected conversation');

        state.close(false);
        editor.innerHTML = '<a href="https://example.com">Existing link</a>';
        state.open(editor);
        await settle();
        expect(state.richMediaProtected).toBe(true);
        expect(ports.panelProps?.richMediaProtected).toBe(true);
        expect(await state.fillDraft('New text', 'replace')).toContain('复杂格式');
        expect(editor.querySelector('a')).not.toBeNull();
        expect(await state.fillDraft('Appended follow-up', 'append')).toBeUndefined();
        expect(editor.querySelector('a')).not.toBeNull();
        expect(editor.textContent).toContain('Appended follow-up');
    });

    it('deduplicates multiple editors sharing one submit action and prefers the focused editor', async () => {
        dom.document.body.innerHTML = '<main><form><textarea id="f1" name="comment[body]">First</textarea><textarea id="f2" name="comment[body]">Second</textarea><button type="submit">Submit</button></form></main>';
        const f2 = dom.document.getElementById('f2') as HTMLTextAreaElement;
        const state = mount();
        expect(entries()).toHaveLength(1);
        entries()[0].shadowRoot!.querySelector<HTMLButtonElement>('button')!.click();
        await settle();
        expect(state.draft).toBe('First');
        state.close(false);

        // Focus second textarea sharing the same submit button -> scan migrates single entry to focused editor
        Object.defineProperty(dom.document, 'activeElement', {configurable: true, value: f2});
        state.scan();
        expect(entries()).toHaveLength(1);
        entries()[0].shadowRoot!.querySelector<HTMLButtonElement>('button')!.click();
        await settle();
        expect(state.draft).toBe('Second');
        Object.defineProperty(dom.document, 'activeElement', {configurable: true, value: dom.document.body});
    });

    it('dismisses writing for this visit without a config write, including after remount, and unregisters controller on unmount', async () => {
        const state = mount();
        expect(hasWritingPanelController()).toBe(true);
        dismissWritingForVisit();
        state.scan();
        expect(entries()).toHaveLength(0);
        expect(ports.patch).not.toHaveBeenCalled();
        app!.unmount();
        app = undefined;
        expect(hasWritingPanelController()).toBe(false);
        mount();
        expect(entries()).toHaveLength(0);
    });

    it('covers edge visibility, entry recovery, color parsing, visualViewport and pagehide branches', async () => {
        const viewport = new dom.window.EventTarget();
        Object.defineProperty(dom.window, 'visualViewport', {configurable: true, value: viewport});
        // Add a zero-rect editor, tiny editor, and unanchored editor that all match GitHub's selector
        dom.document.body.innerHTML = `${markup}<form><textarea id="zero-rect" name="comment[body]"></textarea></form><form><textarea id="tiny" name="comment[body]"></textarea></form><form><textarea id="no-action" name="comment[body]"></textarea></form>`;
        const zeroRect = dom.document.getElementById('zero-rect')!;
        zeroRect.getClientRects = () => [] as any;
        const tiny = dom.document.getElementById('tiny')!;
        tiny.getBoundingClientRect = () => ({x: 0, y: 0, width: 40, height: 10, left: 0, top: 0, right: 40, bottom: 10, toJSON: () => ({})});
        const state = mount();
        expect(entries()).toHaveLength(1);

        // Removing injected entry host triggers MutationObserver recovery
        const firstEntry = entries()[0];
        firstEntry.remove();
        await settle();
        await vi.advanceTimersByTimeAsync(200);
        await settle();
        expect(entries()).toHaveLength(1);

        // Unowned editor & hidden shortcut editor are ignored; pagehide closes open panel
        state.open(tiny);
        expect(state.opened).toBe(false);
        requestOpenWritingForEditor(zeroRect);
        await settle();
        expect(state.opened).toBe(false);

        const mainEditor = dom.document.querySelector<HTMLTextAreaElement>('textarea[name="comment[body]"]')!;
        state.open(mainEditor);
        expect(state.opened).toBe(true);
        // Scanning while open refreshes aria-expanded and checks active editor validity
        state.scan();
        expect(state.opened).toBe(true);
        dom.window.dispatchEvent(new dom.window.Event('pagehide'));
        expect(state.opened).toBe(false);

        // Explicit dark theme & non-RGB / transparent / invalid colors in auto theme
        for (const listener of ports.subscribers) listener({...ports.config, theme: 'dark'});
        await settle();
        expect(entries()[0].getAttribute('data-theme')).toBe('dark');
        for (const listener of ports.subscribers) listener({...ports.config, theme: 'auto'});
        await settle();
        for (const bg of ['transparent', 'invalid-color']) {
            const customStyle = () => ({display: 'block', visibility: 'visible', backgroundColor: bg});
            Object.defineProperty(dom.window, 'getComputedStyle', {configurable: true, value: customStyle});
            Object.defineProperty(globalThis, 'getComputedStyle', {configurable: true, value: customStyle});
            state.scan();
            expect(entries()[0].getAttribute('data-theme')).toBe('light');
        }

        // Disabled page while saving keeps entries until save completes
        let resolveSave!: () => void;
        ports.patch.mockImplementationOnce(() => new Promise<void>(done => { resolveSave = done; }));
        const pendingSave = state.hideOnSite();
        for (const listener of ports.subscribers) listener({...ports.config, on: false});
        await settle();
        expect(entries()).toHaveLength(1);
        resolveSave();
        await pendingSave;
        expect(entries()).toHaveLength(0);

        // Re-enable and cover editor becoming hidden/disabled while open on first-class and generic pages
        for (const listener of ports.subscribers) listener({...ports.config, on: true});
        await settle();
        state.open(mainEditor);
        expect(state.opened).toBe(true);
        mainEditor.disabled = true;
        state.scan();
        expect(state.opened).toBe(false);
        mainEditor.disabled = false;
        state.scan();
        state.open(mainEditor);
        mainEditor.getClientRects = () => [] as any;
        state.scan();
        expect(state.opened).toBe(false);
        mainEditor.getClientRects = () => [{x: 0, y: 0, width: 400, height: 100, left: 0, top: 0, right: 400, bottom: 100, toJSON: () => ({})}] as any;

        // Standalone editor on first-class page opened via shortcut stays open on scan; removing action button on anchored editor closes panel
        const standalone = dom.document.createElement('textarea');
        dom.document.body.append(standalone);
        requestOpenWritingForEditor(standalone);
        await settle();
        state.scan();
        expect(state.opened).toBe(true);
        state.close(false);
        standalone.remove();

        state.open(mainEditor);
        expect(state.opened).toBe(true);
        dom.document.querySelector('button[type="submit"]')!.remove();
        state.scan();
        expect(state.opened).toBe(false);

        // Generic page: selection without page context uses full draft as context; disabled / zero-rect closes panel
        location.href = 'https://example.com/page';
        dom.document.title = '';
        dom.document.body.innerHTML = '<textarea id="gen">Intro line.\nTarget line.</textarea>';
        const gen = dom.document.getElementById('gen') as HTMLTextAreaElement;
        gen.selectionStart = 12;
        gen.selectionEnd = 24;
        state.scan();
        requestOpenWritingForEditor(gen);
        await settle();
        expect(state.opened).toBe(true);
        expect(state.draft).toBe('Target line.');
        expect(state.context).toBe('Intro line.\nTarget line.');
        gen.disabled = true;
        state.scan();
        expect(state.opened).toBe(false);
        gen.disabled = false;
        requestOpenWritingForEditor(gen);
        await settle();
        gen.getClientRects = () => [] as any;
        state.scan();
        expect(state.opened).toBe(false);
    });

    it('does not auto-inject writing entry on x.com by default but still supports shortcut open with x context', async () => {
        location.href = 'https://x.com/alice/status/1';
        dom.document.body.innerHTML = `<main><div data-testid="primaryColumn">
            <article><div data-testid="User-Name">Alice</div><div data-testid="tweetText">Shipping v2 today!</div></article>
            <div data-testid="inline_reply_offscreen">
                <div data-testid="tweetTextarea_0" role="textbox" contenteditable="true"></div>
                <button data-testid="tweetButtonInline">Reply</button>
            </div>
        </div></main>`;
        const state = mount();
        await settle();
        expect(entries()).toHaveLength(0);

        const editor = dom.document.querySelector<HTMLElement>('[data-testid="tweetTextarea_0"]')!;
        requestOpenWritingForEditor(editor);
        await settle();
        expect(state.opened).toBe(true);
        expect(ports.panelProps?.site).toBe('x');
        expect(state.context).toContain('Shipping v2 today!');
        expect(entries()).toHaveLength(0);
    });

    it('keeps background generation alive when temporarily collapsing via outside click on both first-class and generic pages, and stops on explicit close or pagehide', async () => {
        // First-class site: outside pointerdown collapses without calling panel.stop()
        const state = mount();
        const trigger = entries()[0].shadowRoot!.querySelector<HTMLButtonElement>('button')!;
        trigger.click();
        await settle();
        ports.emitPanel!('busyChange', true);
        await settle();
        expect(isWritingPanelBusy()).toBe(true);

        const outside = dom.document.createElement('button');
        dom.document.body.append(outside);
        const pointerEvent = new dom.window.Event('pointerdown', {bubbles: true, cancelable: true});
        Object.defineProperty(pointerEvent, 'composedPath', {value: () => [outside, dom.document.body, dom.document]});
        dom.document.dispatchEvent(pointerEvent);
        await settle();
        expect(state.opened).toBe(false);
        expect(ports.stopPanel).not.toHaveBeenCalled();
        expect(isWritingPanelBusy()).toBe(true);

        // Explicit @close from panel header stops generation
        trigger.click();
        await settle();
        ports.emitPanel!('close');
        await settle();
        expect(state.opened).toBe(false);
        expect(ports.stopPanel).toHaveBeenCalledOnce();
        expect(isWritingPanelBusy()).toBe(false);

        // Generic site: collapsing while busy defers generic host release and preserves completed draft until reopened or terminal close
        location.href = 'https://example.com/blog';
        dom.document.body.innerHTML = '<article><textarea id="generic-ed">Hello world</textarea></article>';
        state.scan();
        ports.releaseGeneric.mockClear();
        ports.stopPanel.mockClear();
        const genericEd = dom.document.getElementById('generic-ed') as HTMLTextAreaElement;
        requestOpenWritingForEditor(genericEd);
        await settle();
        ports.emitPanel!('busyChange', true);
        await settle();
        state.close(false);
        await settle();
        expect(state.opened).toBe(false);
        expect(ports.stopPanel).not.toHaveBeenCalled();
        expect(ports.releaseGeneric).not.toHaveBeenCalled();
        expect(isWritingPanelBusy()).toBe(true);

        // Generation completes while collapsed -> host still kept alive so shortcut reopen shows the completed draft
        ports.emitPanel!('busyChange', false);
        await settle();
        expect(isWritingPanelBusy()).toBe(true);
        expect(ports.releaseGeneric).not.toHaveBeenCalled();

        // Terminal pagehide while collapsed with background session stops and releases generic host
        dom.window.dispatchEvent(new dom.window.Event('pagehide'));
        await settle();
        expect(ports.stopPanel).toHaveBeenCalledOnce();
        expect(ports.releaseGeneric).toHaveBeenCalledWith('https://example.com/blog');
        expect(isWritingPanelBusy()).toBe(false);
    });

    it('reuses a single cached CSSStyleSheet across writing entry roots and falls back to style when adoptedStyleSheets throws', async () => {
        class MockCSSStyleSheet {
            css = '';
            replaceSync(text: string) { this.css = text; }
        }
        vi.stubGlobal('CSSStyleSheet', MockCSSStyleSheet);
        const origAttach = dom.window.Element.prototype.attachShadow;
        let failAdopt = false;
        const assigned: unknown[][] = [];
        vi.spyOn(dom.window.Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
            const root = origAttach.call(this, init) as ShadowRoot & {adoptedStyleSheets: unknown[]};
            const current: unknown[] = [];
            Object.defineProperty(root, 'adoptedStyleSheets', {
                configurable: true,
                get: () => current,
                set: (value: unknown[]) => {
                    if (failAdopt) throw new Error('read-only');
                    assigned.push(value);
                },
            });
            return root;
        });
        const state = mount();
        await settle();
        expect(assigned.length).toBeGreaterThanOrEqual(1);
        expect(entries()[0]!.shadowRoot!.querySelector('style')).toBeNull();
        const firstSheet = assigned[0]![0];
        dom.document.body.innerHTML = `${dom.document.body.innerHTML}<form><textarea id="second"></textarea><button type="submit">Comment</button></form>`;
        failAdopt = true;
        state.scan();
        await settle();
        expect(firstSheet).toBeDefined();
        expect(Array.from(entries()).some(el => Boolean(el.shadowRoot?.querySelector('style')))).toBe(true);
    });
});
