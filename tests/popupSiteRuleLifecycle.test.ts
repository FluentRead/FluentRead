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
const always = vi.fn(), never = vi.fn(), disabled = vi.fn(), setScope = vi.fn();
const Empty = defineComponent({render: () => null});
const defaults = () => ({active: true, context: {}, domain: 'example.com', exactDomain: 'example.com',
    wildcardDomain: null as string | null, scope: 'exact' as 'exact' | 'wildcard', supported: true,
    alwaysTranslated: false, neverAutoTranslated: false, alwaysPaused: false, extensionDisabled: false, autoTranslate: false,
    translating: false, saving: false, switchLabel: '始终翻译 example.com', neverSwitchLabel: '在 example.com 不自动翻译',
    extensionSwitchLabel: '禁用 example.com', effectiveHint: ''});
type Props = ReturnType<typeof defaults>;

async function mount(overrides: Partial<Props> = {}, keepAlive = false) {
    const props = reactive({...defaults(), ...overrides});
    const shown = ref(true);
    const component = () => h(PopupSiteRule, {...props,
        'onSet-always-translated': always,
        'onSet-never-auto-translated': never,
        'onSet-extension-disabled': disabled,
        'onSet-scope': setScope});
    app = createApp({render: () => keepAlive
        ? h(KeepAlive, null, {default: () => shown.value ? component() : h(Empty)}) : component()});
    app.mount(host);
    await nextTick();
    return {props, shown};
}
function button(kind: 'always' | 'never' | 'disabled'): HTMLButtonElement {
    const attr = kind === 'always' ? 'always-translate-site' : kind === 'never' ? 'never-auto-translate-site' : 'disable-extension-site';
    return host.querySelector(`[data-setting="${attr}"]`)!;
}
function click(kind: 'always' | 'never' | 'disabled') {button(kind).dispatchEvent(new Event('click', {bubbles: true}));}
function captured(kind: 'always' | 'never' | 'disabled'): () => void {
    // 保留真实模板注册的动作，模拟第三方控件在页面状态变化后交付旧事件。
    const invokers = Object.getOwnPropertySymbols(button(kind)).map(key => (button(kind) as any)[key]);
    const actions = invokers.find(value => value?.onClick)?.onClick?.value;
    expect(actions).toBeTypeOf('function');
    return actions;
}
beforeEach(() => {vi.clearAllMocks();host = document.createElement('div');document.body.append(host);});
afterEach(() => {app?.unmount();app = undefined;host.remove();});

describe('PopupSiteRule 真实组件的网站规则与事件归属', () => {
    it('无通配作用域时显示三个网站开关；有通配作用域时增加紧凑作用域切换与生效提示', async () => {
        await mount();
        expect([...host.querySelectorAll('button')]).toEqual([button('always'), button('never'), button('disabled')]);
        expect(host.querySelector('[data-setting="site-rule-scope"]')).toBeNull();
        expect(host.querySelector('[data-testid="site-rule-effective-hint"]')).toBeNull();

        app!.unmount();
        app = undefined;
        const {props} = await mount({
            domain: 'cdk.linux.do',
            exactDomain: 'cdk.linux.do',
            wildcardDomain: '*.linux.do',
            scope: 'exact',
            alwaysTranslated: true,
            effectiveHint: '自动翻译 · 网站偏好 · *.linux.do',
        });
        expect(host.querySelector('[data-setting="site-rule-scope"]')).not.toBeNull();
        expect(host.querySelector('[data-scope-option="exact"]')?.getAttribute('aria-pressed')).toBe('true');
        expect(host.querySelector('[data-scope-option="wildcard"]')?.getAttribute('aria-pressed')).toBe('false');
        expect(host.querySelector('[data-testid="site-rule-effective-hint"]')?.textContent).toContain('*.linux.do');

        // 点击已选中的 exact 不重复派发
        host.querySelector('[data-scope-option="exact"]')!.dispatchEvent(new Event('click', {bubbles: true}));
        expect(setScope).not.toHaveBeenCalled();

        host.querySelector('[data-scope-option="wildcard"]')!.dispatchEvent(new Event('click', {bubbles: true}));
        expect(setScope).toHaveBeenCalledWith('wildcard');

        props.scope = 'wildcard';
        props.domain = '*.linux.do';
        await nextTick();
        expect(button('always').getAttribute('aria-description')).toContain('及其子域名');
        // 点击已选中的 wildcard 不重复派发
        setScope.mockClear();
        host.querySelector('[data-scope-option="wildcard"]')!.dispatchEvent(new Event('click', {bubbles: true}));
        expect(setScope).not.toHaveBeenCalled();

        host.querySelector('[data-scope-option="exact"]')!.dispatchEvent(new Event('click', {bubbles: true}));
        expect(setScope).toHaveBeenCalledWith('exact');
    });

    it('未传入 exactDomain 和 neverSwitchLabel 时回退到默认域名与无障碍文案', async () => {
        const {props} = await mount({
            domain: 'cdk.linux.do',
            exactDomain: '',
            wildcardDomain: '*.linux.do',
            neverSwitchLabel: '',
            neverAutoTranslated: false,
            supported: true,
        });
        expect(host.querySelector('[data-scope-option="exact"] code')?.textContent).toBe('cdk.linux.do');
        expect(button('never').getAttribute('aria-label')).toBe('在 cdk.linux.do 不自动翻译');
        props.neverAutoTranslated = true;
        await nextTick();
        expect(button('never').getAttribute('aria-label')).toBe('取消 cdk.linux.do 的不自动翻译');
        props.supported = false;
        await nextTick();
        expect(button('never').getAttribute('aria-label')).toBe('不自动翻译当前网站（当前页面不可用）');
    });

    it('显示域名、作用域与可访问状态，发送始终翻译、不自动翻译和禁用意图', async () => {
        const {props} = await mount();
        expect(button('always').getAttribute('aria-checked')).toBe('false');
        expect(button('never').getAttribute('aria-checked')).toBe('false');
        expect(button('always').getAttribute('data-site-domain')).toBe('example.com');
        expect(button('always').getAttribute('aria-description')).toContain('仅应用于当前域名');
        expect(button('never').getAttribute('aria-description')).toContain('仍可手动翻译');
        expect(button('disabled').getAttribute('title')).toContain('禁用优先于自动翻译');
        expect(button('always').textContent).toContain('始终翻译此网站');
        expect(button('never').textContent).toContain('不自动翻译');
        click('always');click('never');click('disabled');
        expect(always).toHaveBeenLastCalledWith(true);expect(never).toHaveBeenLastCalledWith(true);expect(disabled).toHaveBeenLastCalledWith(true);
        props.alwaysTranslated = true;props.neverAutoTranslated = true;props.extensionDisabled = true;await nextTick();
        expect(button('always').textContent).toContain('始终翻译已开启');
        expect(button('never').textContent).toContain('已排除自动翻译');
        expect(button('disabled').textContent).toContain('已禁用扩展');
        expect(button('disabled').getAttribute('aria-checked')).toBe('true');
        click('disabled');expect(disabled).toHaveBeenLastCalledWith(false);
        props.extensionDisabled = false;await nextTick();click('always');click('never');
        expect(always).toHaveBeenLastCalledWith(false);expect(never).toHaveBeenLastCalledWith(false);
    });

    it.each([
        {label: '不支持的页面', state: {supported: false}, allowNever: false, allowDisable: false},
        {label: '正在保存', state: {saving: true}, allowNever: false, allowDisable: false},
        {label: '正在翻译', state: {translating: true}, allowNever: false, allowDisable: true},
        {label: '全局自动翻译', state: {autoTranslate: true}, allowNever: true, allowDisable: true},
        {label: '网站已禁用', state: {extensionDisabled: true}, allowNever: false, allowDisable: true},
        {label: '面板不活跃', state: {active: false}, allowNever: false, allowDisable: false},
    ])('$label 时按功能边界限制动作', async ({state, allowNever, allowDisable}) => {
        await mount(state);
        click('always');click('never');click('disabled');
        expect(always).not.toHaveBeenCalled();
        expect(never).toHaveBeenCalledTimes(allowNever ? 1 : 0);
        expect(disabled).toHaveBeenCalledTimes(allowDisable ? 1 : 0);
        if ('saving' in state) {
            expect(button('always').getAttribute('aria-busy')).toBe('true');
            expect(host.querySelectorAll('.site-rule-saving')).toHaveLength(3);
        }
        if ('supported' in state) expect(host.firstElementChild?.getAttribute('title')).toBe('popup.unsupportedPage');
        if ('autoTranslate' in state) expect(button('always').textContent).toContain('全局自动翻译');
    });

    it('暂停提示优先于全局与单站开启提示，站点禁用仍可中断在途翻译', async () => {
        await mount({alwaysPaused: true, autoTranslate: true, alwaysTranslated: true, translating: true});
        expect(button('always').textContent).toContain('自动翻译已暂停');
        click('disabled');expect(disabled).toHaveBeenCalledWith(true);
    });

    it.each(['domain', 'context', 'active', 'supported', 'alwaysTranslated', 'neverAutoTranslated', 'alwaysPaused', 'extensionDisabled', 'autoTranslate', 'translating', 'saving'] as const)(
        '%s 变化会废弃先前捕获的动作', async key => {
            const {props} = await mount();const oldAlways = captured('always'), oldNever = captured('never'), oldDisabled = captured('disabled');
            Object.assign(props, {[key]: key === 'domain' ? 'other.example' : key === 'context' ? {} : !props[key]});
            await nextTick();oldAlways();oldNever();oldDisabled();
            expect(always).not.toHaveBeenCalled();expect(never).not.toHaveBeenCalled();expect(disabled).not.toHaveBeenCalled();
        },
    );

    it('KeepAlive 停用与重新激活不复活旧动作，新动作仍正常工作', async () => {
        const {shown} = await mount({}, true);const oldAlways = captured('always'), oldNever = captured('never'), oldDisabled = captured('disabled');
        shown.value = false;await nextTick();oldAlways();oldNever();oldDisabled();
        shown.value = true;await nextTick();oldAlways();oldNever();oldDisabled();
        expect(always).not.toHaveBeenCalled();expect(never).not.toHaveBeenCalled();expect(disabled).not.toHaveBeenCalled();
        click('always');click('never');click('disabled');
        expect(always).toHaveBeenCalledWith(true);expect(never).toHaveBeenCalledWith(true);expect(disabled).toHaveBeenCalledWith(true);
    });

    it('卸载后旧事件不发送任何网站规则变更', async () => {
        await mount();const oldAlways = captured('always'), oldNever = captured('never'), oldDisabled = captured('disabled');
        app!.unmount();app = undefined;oldAlways();oldNever();oldDisabled();
        expect(always).not.toHaveBeenCalled();expect(never).not.toHaveBeenCalled();expect(disabled).not.toHaveBeenCalled();
    });
});
