import {afterEach, beforeEach, describe, expect, it, vi, type Mock} from 'vitest';
import {parseHTML} from 'linkedom';
import {showSectionReminder} from '@/src/features/section-translation/content/reminder';

let document: Document;
let root: ShadowRoot;
let controller: AbortController;
let translate: Mock<() => Promise<void>>;
let dismiss: Mock<() => void>;
beforeEach(() => {
    const dom = parseHTML('<html><body><p>Keep reading.</p></body></html>');
    document = dom.document as unknown as Document;
    vi.stubGlobal('document', document);
    const attach = dom.window.Element.prototype.attachShadow;
    vi.spyOn(dom.window.Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
        root = attach.call(this, init) as unknown as ShadowRoot;
        return root;
    });
    controller = new AbortController();
    translate = vi.fn(async () => {});
    dismiss = vi.fn();
});
afterEach(() => {controller.abort(); vi.restoreAllMocks(); vi.unstubAllGlobals();});
const render = (count = 2, text: (key: string, params?: Readonly<Record<string, string | number>>) => string = key => key): void => showSectionReminder({count, text, translate, dismiss, signal: controller.signal});
function click(selector: string, trusted = true): void {
    const event = new document.defaultView!.Event('click', {bubbles: true});
    Object.defineProperty(event, 'isTrusted', {value: trusted});
    root.querySelector(selector)!.dispatchEvent(event);
}
const flush = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

describe('记忆区域提醒', () => {
    it('只显示翻译和关闭按钮，多个区域的数量保留在可访问名称中', () => {
        const text = vi.fn((key: string) => key);
        render(2, text);
        const host = document.querySelector('[data-fluent-read-ui="section-reminder"]')!;
        expect(host.getAttribute('translate')).toBe('no');
        expect(root.querySelector('[role="region"]')!.getAttribute('aria-label')).toBe('sectionTranslation.picker.title');
        const status = root.querySelector('[role="status"]') as HTMLElement;
        expect(status.hidden).toBe(true);
        expect(status.textContent).toBe('');
        expect(root.querySelector('.fr-section-reminder')!.textContent).toBe('sectionTranslation.rules.translate×');
        expect(root.querySelector('.fr-section-reminder-action')!.getAttribute('aria-label')).toBe('sectionTranslation.rules.translateCount');
        expect(text).toHaveBeenCalledWith('sectionTranslation.rules.translateCount', {count: 2});
        expect(text).not.toHaveBeenCalledWith('sectionTranslation.rules.available', expect.anything());
        click('.fr-section-reminder-close', false);
        expect(host.isConnected).toBe(true);
        click('.fr-section-reminder-close');
        expect(dismiss).toHaveBeenCalledOnce();
        expect(translate).not.toHaveBeenCalled();
        expect(host.isConnected).toBe(false);
    });

    it('单个区域直接以按钮文字作为可访问名称，不重复数量说明', () => {
        render(1);
        const action = root.querySelector('.fr-section-reminder-action')!;
        expect(action.textContent).toBe('sectionTranslation.rules.translate');
        expect(action.hasAttribute('aria-label')).toBe(false);
    });

    it('重复点击只发起一次；成功后关闭', async () => {
        let done!: () => void;
        translate.mockImplementation(() => new Promise<void>(resolve => {done = resolve;}));
        render();
        click('.fr-section-reminder-action', false);
        expect(translate).not.toHaveBeenCalled();
        click('.fr-section-reminder-action');
        click('.fr-section-reminder-action');
        expect(translate).toHaveBeenCalledOnce();
        expect(root.querySelector('[aria-busy="true"]')).not.toBeNull();
        done(); await flush();
        expect(dismiss).toHaveBeenCalledOnce();
        expect(document.querySelector('[data-fluent-read-ui]')).toBeNull();
    });

    it('失败原地保留重试，规则失效后不展示迟到错误', async () => {
        translate.mockRejectedValueOnce(new Error('provider'));
        render();
        click('.fr-section-reminder-action'); await flush();
        const status = root.querySelector('[role="status"]') as HTMLElement;
        expect(status.textContent).toBe('sectionTranslation.rules.translateFailed');
        expect(status.hidden).toBe(false);
        expect((root.querySelector('button') as HTMLButtonElement).disabled).toBe(false);
        click('.fr-section-reminder-action');
        expect(status.hidden).toBe(true);
        expect(status.textContent).toBe('');
        await flush();
        expect(translate).toHaveBeenCalledTimes(2);
        expect(dismiss).toHaveBeenCalledOnce();

        let fail!: (reason: Error) => void;
        translate.mockImplementation(() => new Promise((_resolve, reject) => {fail = reject;}));
        controller = new AbortController();
        render(); click('.fr-section-reminder-action'); controller.abort();
        fail(new Error('late')); await flush();
        expect(document.querySelector('[data-fluent-read-ui]')).toBeNull();
    });

    it('取消与点击关闭期间的迟到成功不再调用忽略回调，初始失效不挂载', async () => {
        controller.abort(); render();
        expect(document.querySelector('[data-fluent-read-ui]')).toBeNull();
        controller = new AbortController();
        let done!: () => void;
        translate.mockImplementation(() => new Promise<void>(resolve => {done = resolve;}));
        render(); click('.fr-section-reminder-action'); controller.abort(); done(); await flush();
        expect(dismiss).not.toHaveBeenCalled();
        controller = new AbortController();
        render(); click('.fr-section-reminder-action'); click('.fr-section-reminder-close'); done(); await flush();
        expect(dismiss).toHaveBeenCalledOnce();
    });

    it('宿主样式显式重置 all:initial 并保留定位与 color-scheme', async () => {
        const {readFileSync} = await import('node:fs');
        const css = readFileSync(new URL('../src/features/section-translation/content/reminder.css', import.meta.url), 'utf8');
        expect(css).toMatch(/:host\s*\{[^}]*all:\s*initial\s*!important/s);
        expect(css).toMatch(/:host\s*\{[^}]*position:\s*fixed\s*!important/s);
        expect(css).toMatch(/:host\s*\{[^}]*pointer-events:\s*auto\s*!important/s);
        expect(css).toMatch(/:host\s*\{[^}]*color-scheme:\s*light dark\s*!important/s);
    });

    it('支持构造样式表时复用单一 CSSStyleSheet，adoptedStyleSheets 只读时回退 style 节点', async () => {
        vi.restoreAllMocks();
        const sheets: Array<{css: string}> = [];
        class MockCSSStyleSheet {
            css = '';
            replaceSync(text: string) { this.css = text; }
        }
        vi.stubGlobal('CSSStyleSheet', MockCSSStyleSheet);
        const dom = parseHTML('<html><body></body></html>');
        const createdRoots: Array<{adoptedStyleSheets: unknown[]; querySelector: ShadowRoot['querySelector']}> = [];
        const attach = dom.window.Element.prototype.attachShadow;
        let throwOnAssign = false;
        vi.spyOn(dom.window.Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
            const r = attach.call(this, init) as unknown as ShadowRoot & {adoptedStyleSheets: unknown[]};
            const adopted: unknown[] = [];
            Object.defineProperty(r, 'adoptedStyleSheets', {
                configurable: true,
                get: () => adopted,
                set: (value: unknown[]) => {
                    if (throwOnAssign) throw new Error('read-only');
                    sheets.length = 0;
                    sheets.push(...(value as Array<{css: string}>));
                },
            });
            createdRoots.push(r);
            return r;
        });
        vi.stubGlobal('document', dom.document);
        vi.resetModules();
        const {showSectionReminder: showFresh} = await import('@/src/features/section-translation/content/reminder');
        const c1 = new AbortController();
        showFresh({count: 1, text: key => key, translate: async () => {}, dismiss: () => {}, signal: c1.signal});
        const firstSheet = sheets[0];
        expect(firstSheet).toBeDefined();
        expect(createdRoots[0]!.querySelector('style')).toBeNull();
        const c2 = new AbortController();
        showFresh({count: 1, text: key => key, translate: async () => {}, dismiss: () => {}, signal: c2.signal});
        expect(sheets[0]).toBe(firstSheet);
        throwOnAssign = true;
        const c3 = new AbortController();
        showFresh({count: 1, text: key => key, translate: async () => {}, dismiss: () => {}, signal: c3.signal});
        expect(createdRoots[2]!.querySelector('style')).not.toBeNull();
        c1.abort(); c2.abort(); c3.abort();
    });
});
