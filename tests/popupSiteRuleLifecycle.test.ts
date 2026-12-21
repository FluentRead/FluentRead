import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {window} = parseHTML('<html><body></body></html>');
    for (const key of ['window', 'document', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event']) {
        Object.defineProperty(globalThis, key, {configurable: true, writable: true, value: (window as any)[key]});
    }
});
vi.mock('@/src/ui/i18n', () => ({useUiI18n: () => ({t: (key: string) => key, translateLegacy: (text: string) => text})}));

import {createApp, defineComponent, h, KeepAlive, nextTick, reactive, ref, type App} from 'vue';
import PopupSiteRule from '@/src/app/popup/PopupSiteRule.vue';

let app: App | undefined;
let host: HTMLDivElement;
const always = vi.fn(), disabled = vi.fn(), openDetails = vi.fn();
const Empty = defineComponent({render: () => null});
const defaults = () => ({active: true, context: {}, domain: 'example.com', standalone: false, supported: true,
    alwaysTranslated: false, neverAutoTranslated: false, alwaysPaused: false, extensionDisabled: false, autoTranslate: false,
    translating: false, saving: false, switchLabel: '始终翻译 example.com', extensionSwitchLabel: '禁用 example.com'});
type Props = ReturnType<typeof defaults>;

async function mount(overrides: Partial<Props> = {}, keepAlive = false) {
    const props = reactive({...defaults(), ...overrides});
    const shown = ref(true);
    const component = () => h(PopupSiteRule, {...props,
        'onSet-always-translated': always,
        'onSet-extension-disabled': disabled,
        'onOpen-details': openDetails});
    app = createApp({render: () => keepAlive
        ? h(KeepAlive, null, {default: () => shown.value ? component() : h(Empty)}) : component()});
    app.mount(host);
    await nextTick();
    return {props, shown};
}
function button(kind: 'always' | 'disabled' | 'more'): HTMLButtonElement {
    if (kind === 'more') return host.querySelector('[data-testid="site-rule-more"]')!;
    const attr = kind === 'always' ? 'always-translate-site' : 'disable-extension-site';
    return host.querySelector(`[data-setting="${attr}"]`)!;
}
function click(kind: 'always' | 'disabled' | 'more') {button(kind).dispatchEvent(new Event('click', {bubbles: true}));}
function captured(kind: 'always' | 'disabled' | 'more'): () => void {
    // 保留真实模板注册的动作，模拟第三方控件在页面状态变化后交付旧事件。
    const invokers = Object.getOwnPropertySymbols(button(kind)).map(key => (button(kind) as any)[key]);
    const actions = invokers.find(value => value?.onClick)?.onClick?.value;
    expect(actions).toBeTypeOf('function');
    return actions;
}
beforeEach(() => {vi.clearAllMocks();host = document.createElement('div');document.body.append(host);});
afterEach(() => {app?.unmount();app = undefined;host.remove();});

describe('PopupSiteRule 真实组件的网站规则与事件归属', () => {
    it('主卡片严格保留两个网站开关（单行布局），并在支持页面提供更多规则抽屉按钮', async () => {
        await mount();
        expect([...host.querySelectorAll('[role="switch"]')]).toEqual([button('always'), button('disabled')]);
        expect(host.querySelector('[data-setting="site-rule-scope"]')).toBeNull();
        expect(host.querySelector('[data-setting="never-auto-translate-site"]')).toBeNull();
        expect(host.querySelector('[data-testid="site-rule-effective-hint"]')).toBeNull();
        expect(host.firstElementChild?.classList.contains('is-standalone')).toBe(false);
        expect(host.firstElementChild?.classList.contains('has-more')).toBe(true);
        expect(button('more').getAttribute('aria-haspopup')).toBe('dialog');
        click('more');
        expect(openDetails).toHaveBeenCalledOnce();

        app!.unmount();
        app = undefined;
        await mount({standalone: true});
        expect(host.firstElementChild?.classList.contains('is-standalone')).toBe(true);
    });

    it('显示域名与可访问状态，支持始终翻译、精确排除恢复和禁用扩展意图', async () => {
        const {props} = await mount();
        expect(button('always').getAttribute('aria-checked')).toBe('false');
        expect(button('always').getAttribute('data-site-domain')).toBe('example.com');
        expect(button('always').getAttribute('aria-description')).toContain('仅应用于当前域名');
        expect(button('disabled').getAttribute('title')).toContain('禁用优先于自动翻译');
        expect(button('always').textContent).toContain('始终翻译此网站');
        expect(button('disabled').textContent).toContain('在此网站禁用扩展');
        click('always');click('disabled');
        expect(always).toHaveBeenLastCalledWith(true);expect(disabled).toHaveBeenLastCalledWith(true);

        props.alwaysTranslated = true;props.extensionDisabled = false;await nextTick();
        expect(button('always').textContent).toContain('始终翻译已开启');
        expect(button('always').getAttribute('aria-checked')).toBe('true');
        click('always');expect(always).toHaveBeenLastCalledWith(false);

        // 全局自动翻译生效时一键点击关闭 -> 发送 false（写入精确排除），处于已排除状态再点击 -> 发送 true
        props.alwaysTranslated = false;props.autoTranslate = true;props.neverAutoTranslated = false;await nextTick();
        expect(button('always').textContent).toContain('全局自动翻译');
        expect(button('always').getAttribute('aria-checked')).toBe('true');
        click('always');expect(always).toHaveBeenLastCalledWith(false);

        props.neverAutoTranslated = true;await nextTick();
        expect(button('always').textContent).toContain('已排除自动翻译');
        expect(button('always').classList.contains('is-excluded')).toBe(true);
        expect(button('always').getAttribute('aria-checked')).toBe('false');
        click('always');expect(always).toHaveBeenLastCalledWith(true);

        props.extensionDisabled = true;await nextTick();
        expect(button('disabled').textContent).toContain('已禁用扩展');
        expect(button('disabled').getAttribute('aria-checked')).toBe('true');
        click('disabled');expect(disabled).toHaveBeenLastCalledWith(false);
    });

    it.each([
        {label: '不支持的页面', state: {supported: false}, allowDisable: false, allowMore: false},
        {label: '正在保存', state: {saving: true}, allowDisable: false, allowMore: false},
        {label: '正在翻译', state: {translating: true}, allowDisable: true, allowMore: true},
        {label: '网站已禁用', state: {extensionDisabled: true}, allowDisable: true, allowMore: true},
        {label: '面板不活跃', state: {active: false}, allowDisable: false, allowMore: false},
    ])('$label 时按功能边界限制动作', async ({state, allowDisable, allowMore}) => {
        await mount(state);
        click('always');click('disabled');
        if (host.querySelector('[data-testid="site-rule-more"]')) click('more');
        expect(always).not.toHaveBeenCalled();
        expect(disabled).toHaveBeenCalledTimes(allowDisable ? 1 : 0);
        expect(openDetails).toHaveBeenCalledTimes(allowMore ? 1 : 0);
        if ('saving' in state) {
            expect(button('always').getAttribute('aria-busy')).toBe('true');
            expect(host.querySelectorAll('.site-rule-saving')).toHaveLength(2);
            expect(button('more').hasAttribute('disabled')).toBe(true);
        }
        if ('supported' in state) {
            expect(host.firstElementChild?.getAttribute('title')).toBe('popup.unsupportedPage');
            expect(host.querySelector('[data-testid="site-rule-more"]')).toBeNull();
        }
    });

    it('暂停提示优先于全局与单站开启提示，站点禁用仍可中断在途翻译', async () => {
        await mount({alwaysPaused: true, autoTranslate: true, alwaysTranslated: true, translating: true});
        expect(button('always').textContent).toContain('自动翻译已暂停');
        click('disabled');expect(disabled).toHaveBeenCalledWith(true);
    });

    it.each(['domain', 'context', 'active', 'supported', 'alwaysTranslated', 'neverAutoTranslated', 'alwaysPaused', 'extensionDisabled', 'autoTranslate', 'translating', 'saving'] as const)(
        '%s 变化会废弃先前捕获的动作', async key => {
            const {props} = await mount();const oldAlways = captured('always'), oldDisabled = captured('disabled'), oldMore = captured('more');
            Object.assign(props, {[key]: key === 'domain' ? 'other.example' : key === 'context' ? {} : !props[key]});
            await nextTick();oldAlways();oldDisabled();oldMore();
            expect(always).not.toHaveBeenCalled();expect(disabled).not.toHaveBeenCalled();expect(openDetails).not.toHaveBeenCalled();
        },
    );

    it('KeepAlive 停用与重新激活不复活旧动作，新动作仍正常工作', async () => {
        const {shown} = await mount({}, true);const oldAlways = captured('always'), oldDisabled = captured('disabled'), oldMore = captured('more');
        shown.value = false;await nextTick();oldAlways();oldDisabled();oldMore();
        shown.value = true;await nextTick();oldAlways();oldDisabled();oldMore();
        expect(always).not.toHaveBeenCalled();expect(disabled).not.toHaveBeenCalled();expect(openDetails).not.toHaveBeenCalled();
        click('always');click('disabled');click('more');
        expect(always).toHaveBeenCalledWith(true);expect(disabled).toHaveBeenCalledWith(true);expect(openDetails).toHaveBeenCalledOnce();
    });

    it('卸载后旧事件不发送任何网站规则变更', async () => {
        await mount();const oldAlways = captured('always'), oldDisabled = captured('disabled'), oldMore = captured('more');
        app!.unmount();app = undefined;oldAlways();oldDisabled();oldMore();
        expect(always).not.toHaveBeenCalled();expect(disabled).not.toHaveBeenCalled();expect(openDetails).not.toHaveBeenCalled();
    });
});
