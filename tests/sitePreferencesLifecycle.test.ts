import './helpers/vueDomFixture';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {window} = parseHTML('<html><body></body></html>');
    for (const key of ['window', 'document', 'Element', 'HTMLElement', 'SVGElement', 'ShadowRoot', 'Node', 'Event']) {
        Object.defineProperty(globalThis, key, {configurable: true, writable: true, value: (window as any)[key]});
    }
});
const calls = vi.hoisted(() => ({list: vi.fn()}));
vi.mock('@/src/features/settings/model/sitePreferences', async original => {
    const actual = await original<typeof import('@/src/features/settings/model/sitePreferences')>();
    calls.list.mockImplementation(actual.listSitePreferences);
    return {...actual, listSitePreferences: calls.list};
});
vi.mock('@/src/ui/i18n', () => ({useUiI18n: () => ({t: (key: string) => key, translateLegacy: (text: string) => text})}));
vi.mock('element-plus/es/components/select/style/css', () => ({}));
vi.mock('element-plus', async () => {
    const {defineComponent, h} = await import('vue');
    return {ClickOutside: {}, ElSelect: defineComponent({props: ['modelValue', 'disabled'], emits: ['update:modelValue'],
        setup: (props, {attrs, emit, slots, expose}) => {
            expose({blur() {}});
            return () => h('div', attrs, [h('input', {'data-select-port': '', value: props.modelValue, disabled: props.disabled,
                onChange: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value)}), slots.default?.()]);
        }}),
        ElTooltip: defineComponent({props: ['content'], setup: (props, {slots, expose}) => {
            expose({onOpen() {}, onClose() {}, hide() {}});
            return () => h('span', {'data-tooltip-content': props.content}, [slots.default?.(), slots.content?.()]);
        }}),
    };
});

import {createApp, defineComponent, h, nextTick, reactive, type App} from 'vue';
import SitePreferencesSettings from '@/src/features/settings/ui/SitePreferencesSettings.vue';
import SiteRulePreview from '@/src/features/settings/ui/SiteRulePreview.vue';
import type {SiteAdaptationSettings} from '@/src/core/site-adaptation/types';
import type {SitePreferences, SitePreferenceLists} from '@/src/features/settings/model/sitePreferences';

type Patch = Partial<SitePreferenceLists> & {autoTranslate?: boolean};
let app: App | undefined, host: HTMLDivElement;
const defaults = (): SitePreferences => ({on: true, autoTranslate: false, disableFloatingBall: false,
    alwaysTranslateDomains: [], disabledExtensionDomains: [], floatingBallDisabledDomains: []});
const settle = async () => {for (let tick = 0; tick < 5; tick += 1) await nextTick();};
async function mount(settings: Partial<SitePreferences> = {}, save?: (patch: Patch) => Promise<void>) {
    const props = reactive({settings: {...defaults(), ...settings}, savePreferences: vi.fn(async (patch: Patch) => {
        await save?.(patch);
        Object.assign(props.settings, patch);
    })});
    app = createApp({render: () => h(SitePreferencesSettings, props)});
    app.component('ElOption', defineComponent({props: ['value', 'label'], setup: p => () => h('span', {'data-option': p.value}, p.label)}));
    app.component('ElSwitch', defineComponent({props: ['modelValue', 'disabled'], emits: ['update:modelValue'],
        setup: (p, {attrs, emit}) => () => h('input', {...attrs, type: 'checkbox', checked: p.modelValue, disabled: p.disabled,
            onChange: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).checked)})}));
    app.mount(host);await settle();return props;
}
function get<T extends Element = HTMLElement>(selector: string): T {const node = host.querySelector<T>(selector);expect(node, selector).not.toBeNull();return node!;}
function fire(node: Element, type: string) {node.dispatchEvent(new Event(type, {bubbles: true, cancelable: true}));}
async function input(selector: string, value: string, type = 'input') {const node = get<HTMLInputElement>(selector);node.value = value;fire(node, type);await settle();}
async function submit(value: string) {await input('input[inputmode="url"]', value);fire(get('form'), 'submit');await settle();}
async function click(selector: string) {fire(get(selector), 'click');await settle();}
beforeEach(() => {vi.clearAllMocks();host = document.createElement('div');document.body.append(host);});
afterEach(() => {app?.unmount();app = undefined;host.remove();});

describe('网站偏好真实 SFC 编辑与保存', () => {
    it('真实预览表单解释站点显示优先级、子域排除与命中规则、过期输入和非法网址，并允许检查命中的正文规则', async () => {
        const inspect = vi.fn();
        const adaptation: SiteAdaptationSettings = {enabled: true, disabledRuleIds: [], custom: {version: 1, rules: [
            {id: 'fixture-display', name: 'Fixture display scope', match: {hosts: ['example.com']}, mode: 'focus', content: [{css: ['article']}], allScopes: true},
        ]}};
        const props = reactive({settings: {...defaults(), display: 1, translationOnlyDomains: ['example.com'], alwaysTranslateDomains: ['*.linux.do'], neverAutoTranslateDomains: ['cdk.linux.do']}, adaptation, scope: 'content' as 'content' | 'all', onInspectRule: inspect});
        app = createApp({render: () => h(SiteRulePreview, props)}); app.mount(host); await settle();
        expect(host.querySelector('.preview-states')).toBeNull();
        await input('input[inputmode="url"]', 'https://example.com/article'); fire(get('form'), 'submit'); await settle();
        expect(get('[data-testid="preview-hostname"]').textContent).toBe('example.com');
        expect(get('.preview-states').textContent).toContain('仅显示译文'); expect(host.textContent).toContain('限定范围：只翻译指定的正文区域');
        await click('[data-preview-rule="fixture-display"] button'); expect(inspect).toHaveBeenCalledWith('fixture-display');
        props.settings.translationOnlyDomains = []; await settle(); expect(get('.preview-states').textContent).toContain('双语对照');
        props.settings.display = 0; await settle(); expect(get('.preview-states').textContent).toContain('仅显示译文');
        props.settings.disabledExtensionDomains = ['example.com']; await settle(); expect(host.textContent).toContain('扩展功能未运行');
        expect(get('[data-preview-matched-rule="disabled"]').textContent).toContain('example.com');
        props.scope = 'all'; await settle(); expect(host.textContent).toContain('仅显式声明 allScopes');

        // 检查 *.linux.do 自动翻译与 cdk.linux.do 精确排除
        await input('input[inputmode="url"]', 'https://linux.do/t/topic'); fire(get('form'), 'submit'); await settle();
        expect(get('[data-testid="preview-hostname"]').textContent).toBe('linux.do');
        expect(get('[data-preview-matched-rule="always"]').textContent).toContain('*.linux.do');
        await input('input[inputmode="url"]', 'https://cdk.linux.do/claim'); fire(get('form'), 'submit'); await settle();
        expect(get('[data-testid="preview-hostname"]').textContent).toBe('cdk.linux.do');
        expect(get('[data-testid="preview-excluded-status"]').textContent).toContain('仍可手动翻译');
        expect(get('[data-preview-matched-rule="never"]').textContent).toContain('cdk.linux.do');

        await input('input[inputmode="url"]', 'https://another.test/'); expect(host.textContent).toContain('网址已修改，请重新检查');
        await input('input[inputmode="url"]', 'not a URL'); fire(get('form'), 'submit'); await settle(); expect(get('[role="alert"]').textContent).toContain('请输入以 http:// 或 https://');
    });
    it('只归一化一次网站集合，搜索复用已排序行并响应外部名单变化', async () => {
        const props = await mount({alwaysTranslateDomains: ['docs.example.com', 'second.net'], disabledExtensionDomains: ['example.com']});
        expect(host.querySelectorAll('[data-site-preference]')).toHaveLength(3);
        expect(calls.list).toHaveBeenCalledOnce();
        await input('input[type="search"]', ' DOCS.EXAMPLE ');
        expect(host.querySelectorAll('[data-site-preference]')).toHaveLength(1);
        expect(get('[data-site-preference]').getAttribute('data-site-preference')).toBe('docs.example.com');
        expect(calls.list).toHaveBeenCalledOnce();
        props.settings.alwaysTranslateDomains.push('third.org');await settle();
        expect(calls.list).toHaveBeenCalledTimes(2);
        await input('input[type="search"]', 'missing');expect(host.textContent).toContain('没有匹配的网站');
        await input('input[type="search"]', '');expect(host.querySelectorAll('[data-site-preference]')).toHaveLength(4);
    });

    it.each(['always', 'never', 'disabled', 'hidden', 'single'])('添加 %s 偏好保留精确主机并支持勾选包含所有子域名 (*. )', async preference => {
        const props = await mount();
        expect(host.textContent).toContain('尚未添加网站偏好');
        await input('[data-select-port]', preference, 'change');
        await submit('https://docs.example.com/article?a=1');
        const field = preference === 'always'
            ? 'alwaysTranslateDomains'
            : preference === 'never'
                ? 'neverAutoTranslateDomains'
                : preference === 'disabled'
                    ? 'disabledExtensionDomains'
                    : preference === 'single'
                        ? 'translationOnlyDomains'
                        : 'floatingBallDisabledDomains';
        expect(props.savePreferences).toHaveBeenCalledOnce();
        expect(props.settings[field]).toEqual(['docs.example.com']);
        expect(props.savePreferences.mock.calls[0][0]).not.toHaveProperty('on');
        expect(get<HTMLInputElement>('input[inputmode="url"]').value).toBe('');
        expect(host.textContent).toContain('网站偏好已保存');
        expect(get('[data-site-preference="docs.example.com"] [data-site-scope]').getAttribute('data-site-scope')).toBe('exact');

        // 勾选「包含所有子域名 (*.)」同步实时预览并保存为 *.linux.do
        await input('input[inputmode="url"]', 'https://linux.do/t/1');
        const wildcardToggle = get<HTMLInputElement>('[data-testid="site-preference-include-subdomains"]');
        wildcardToggle.checked = true;
        fire(wildcardToggle, 'change');
        await settle();
        expect(get('[data-domain-preview] code').textContent).toBe('*.linux.do');
        fire(get('form'), 'submit');
        await settle();
        expect(props.settings[field]).toEqual(['docs.example.com', '*.linux.do']);
        expect(get('[data-site-preference="*.linux.do"] [data-site-scope]').getAttribute('data-site-scope')).toBe('wildcard');
    });

    it('直接输入 *.通配模式自动勾选子域开关，取消勾选剥离 *. 前缀，单标签主机回退精确域名', async () => {
        await mount();
        const urlInput = get<HTMLInputElement>('input[inputmode="url"]');
        const wildcardToggle = get<HTMLInputElement>('[data-testid="site-preference-include-subdomains"]');

        // 直接输入 *.example.com -> 自动勾选 includeSubdomains 并预览 *.example.com
        await input('input[inputmode="url"]', '*.example.com');
        expect(wildcardToggle.hasAttribute('checked')).toBe(true);
        expect(get('[data-domain-preview] code').textContent).toBe('*.example.com');

        // 取消勾选 -> 剥离输入框 *. 前缀并回退精确域名预览
        wildcardToggle.checked = false;
        fire(wildcardToggle, 'change');
        await settle();
        expect(urlInput.value).toBe('example.com');
        expect(get('[data-domain-preview] code').textContent).toBe('example.com');

        // 勾选后再取消（无 *. 前缀输入）保持原输入不变
        wildcardToggle.checked = true;
        fire(wildcardToggle, 'change');
        await settle();
        expect(get('[data-domain-preview] code').textContent).toBe('*.example.com');
        // 在勾选状态下输入不支持通配的单标签主机 localhost -> 预览安全回退 localhost
        await input('input[inputmode="url"]', 'localhost');
        expect(get('[data-domain-preview] code').textContent).toBe('localhost');
        expect(wildcardToggle.hasAttribute('disabled') || Boolean(wildcardToggle.disabled)).toBe(true);
        wildcardToggle.checked = false;
        fire(wildcardToggle, 'change');
        await settle();
        expect(urlInput.value).toBe('localhost');
    });

    it('仅译文保存失败保留行，重试与删除撤销保留其他页面新增的同站偏好', async () => {
        const save = vi.fn().mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValue(undefined);
        const props = await mount({translationOnlyDomains: ['example.com']}, save);
        const box = get<HTMLInputElement>('input[aria-label="仅显示译文 example.com"]');
        box.checked = false; fire(box, 'change'); await settle();
        expect(props.settings.translationOnlyDomains).toEqual(['example.com']); expect(host.textContent).toContain('保存失败');
        box.checked = false; fire(box, 'change'); await settle();
        expect(props.settings.translationOnlyDomains).toEqual([]);
        await input('[data-select-port]', 'single', 'change'); await submit('example.com');
        await submit('example.com'); expect(host.textContent).toContain('该网站已有此偏好');
        await click('[data-site-preference="example.com"] button.preference-remove');
        props.settings.translationOnlyDomains = ['example.com']; props.settings.alwaysTranslateDomains = ['example.com']; await settle();
        await click('.rule-actions button');
        expect(props.settings.translationOnlyDomains).toEqual(['example.com']); expect(props.settings.alwaysTranslateDomains).toEqual(['example.com']);
    });

    it('拒绝无效网站与重复偏好，同时允许为已有网站补充另一偏好', async () => {
        const props = await mount({alwaysTranslateDomains: ['example.com']});
        await submit('not a domain');expect(host.textContent).toContain('请输入有效');expect(props.savePreferences).not.toHaveBeenCalled();
        await submit('example.com');expect(host.textContent).toContain('该网站已有此偏好');expect(get<HTMLInputElement>('input[type="search"]').value).toBe('example.com');
        await input('[data-select-port]', 'hidden', 'change');await submit('example.com');
        expect(props.settings.alwaysTranslateDomains).toEqual(['example.com']);
        expect(props.settings.floatingBallDisabledDomains).toEqual(['example.com']);
    });

    it('保存失败保留输入与原名单，重试成功后才显示完成状态', async () => {
        const save = vi.fn().mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValue(undefined);
        const props = await mount({}, save);
        await submit('example.com');expect(host.textContent).toContain('保存失败');
        expect(props.settings.alwaysTranslateDomains).toEqual([]);expect(get<HTMLInputElement>('input[inputmode="url"]').value).toBe('example.com');
        fire(get('form'), 'submit');await settle();expect(props.settings.alwaysTranslateDomains).toEqual(['example.com']);
        expect(host.textContent).toContain('网站偏好已保存');
    });

    it('保存期间禁用控件并合并重复提交，等待后台确认后再解锁', async () => {
        let finish!: () => void;
        const pending = new Promise<void>(resolve => {finish = resolve;});
        const props = await mount({}, () => pending);
        await submit('example.com');fire(get('form'), 'submit');await settle();
        expect(props.savePreferences).toHaveBeenCalledOnce();expect(get<HTMLInputElement>('input[inputmode="url"]').disabled).toBe(true);
        expect(host.textContent).toContain('正在保存');expect(props.settings.alwaysTranslateDomains).toEqual([]);
        finish();await settle();expect(props.settings.alwaysTranslateDomains).toEqual(['example.com']);expect(get<HTMLInputElement>('input[inputmode="url"]').disabled).toBe(false);
    });

    it('删除后撤销合并后来新增的同站偏好，不覆盖其他网站', async () => {
        const props = await mount({alwaysTranslateDomains: ['example.com', 'second.net']});
        await click('[data-site-preference="example.com"] button.preference-remove');
        expect(props.settings.alwaysTranslateDomains).toEqual(['second.net']);
        props.settings.floatingBallDisabledDomains = ['example.com'];await settle();
        await click('.rule-actions button');
        expect(props.settings.alwaysTranslateDomains).toEqual(['second.net', 'example.com']);
        expect(props.settings.floatingBallDisabledDomains).toEqual(['example.com']);
        expect(host.querySelector('.rule-actions')).toBeNull();
    });

    it('删除失败保留行，撤销失败保留恢复入口，重试合并其他页面刚保存的偏好', async () => {
        const save = vi.fn().mockRejectedValueOnce(new Error('remove failed')).mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('undo failed')).mockResolvedValue(undefined);
        const props = await mount({floatingBallDisabledDomains: ['example.com']}, save);
        await click('[data-site-preference="example.com"] button.preference-remove');
        expect(host.querySelector('[data-site-preference="example.com"]')).not.toBeNull();
        expect(host.querySelector('.rule-actions')).toBeNull();
        await click('[data-site-preference="example.com"] button.preference-remove');
        props.settings.alwaysTranslateDomains = ['example.com'];await settle();
        const undo = get('.rule-actions button');
        fire(undo, 'click');await settle();
        expect(host.textContent).toContain('保存失败');
        expect(host.querySelector('.rule-actions button')).toBe(undo);
        expect(props.settings.floatingBallDisabledDomains).toEqual([]);
        fire(undo, 'click');await settle();
        expect(props.settings.alwaysTranslateDomains).toEqual(['example.com']);
        expect(props.settings.floatingBallDisabledDomains).toEqual(['example.com']);
        expect(host.querySelector('.rule-actions')).toBeNull();
        fire(undo, 'click');await settle();
        expect(props.savePreferences).toHaveBeenCalledTimes(4);
    });

    it('更改单站自动翻译三态、禁用/悬浮球偏好和全局自动翻译，并解释禁用、暂停、排除及继承状态', async () => {
        const props = await mount({alwaysTranslateDomains: ['example.com', 'visible.org'], floatingBallDisabledDomains: ['hidden.net', 'example.com'],
            autoTranslate: true, disableFloatingBall: true});
        expect(host.textContent).toContain('自动翻译 · 全局开启');expect(host.textContent).toContain('已隐藏 · 全局设置');
        // 切换自动翻译三态：先点击当前已激活态（幂等不提交），再 always -> never -> default
        const callsBeforeNoop = props.savePreferences.mock.calls.length;
        await click('[data-site-autotranslate="example.com"] [data-site-autotranslate-option="always"]');
        expect(props.savePreferences).toHaveBeenCalledTimes(callsBeforeNoop);
        await click('[data-site-autotranslate="example.com"] [data-site-autotranslate-option="never"]');
        expect(props.settings.alwaysTranslateDomains).toEqual(['visible.org']);
        expect(props.settings.neverAutoTranslateDomains).toEqual(['example.com']);
        expect(host.textContent).toContain('已排除自动翻译（仍可手动翻译）');
        await click('[data-site-autotranslate="example.com"] [data-site-autotranslate-option="default"]');
        expect(props.settings.neverAutoTranslateDomains).toEqual([]);
        // 禁用扩展与取消隐藏悬浮球
        const disableBox = get<HTMLInputElement>('input[aria-label="禁用扩展 example.com"]');
        disableBox.checked = true;fire(disableBox, 'change');await settle();
        expect(host.textContent).toContain('已禁用扩展，其他偏好暂不生效');
        const hideBox = get<HTMLInputElement>('input[aria-label="隐藏悬浮球 example.com"]');
        hideBox.checked = false;fire(hideBox, 'change');await settle();
        expect(props.settings.alwaysTranslateDomains).toEqual(['visible.org']);expect(props.settings.disabledExtensionDomains).toEqual(['example.com']);
        expect(props.settings.floatingBallDisabledDomains).toEqual(['hidden.net']);
        const global = get<HTMLInputElement>('.rule-toggle-row input');global.checked = false;fire(global, 'change');await settle();expect(props.settings.autoTranslate).toBe(false);
        props.settings.on = false;await settle();expect(host.textContent).toContain('插件已关闭');
    });

    it('支持按偏好维度筛选网站列表（含不自动翻译）并在重新添加时重置筛选', async () => {
        await mount({
            alwaysTranslateDomains: ['alpha.com'],
            neverAutoTranslateDomains: ['cdk.linux.do'],
            disabledExtensionDomains: ['beta.com'],
            floatingBallDisabledDomains: ['gamma.com'],
            translationOnlyDomains: ['delta.com'],
            informationHighlightEnabledDomains: ['epsilon.com'],
            informationHighlightDisabledDomains: ['zeta.com'],
        });
        const chips = [...host.querySelectorAll<HTMLButtonElement>('.preference-filters button')];
        expect(chips).toHaveLength(8);
        chips[1]!.click(); await settle();
        expect(host.querySelectorAll('[data-site-preference]')).toHaveLength(1);
        expect(get('[data-site-preference]').getAttribute('data-site-preference')).toBe('alpha.com');
        chips[2]!.click(); await settle();
        expect(get('[data-site-preference]').getAttribute('data-site-preference')).toBe('cdk.linux.do');
        chips[3]!.click(); await settle();
        expect(get('[data-site-preference]').getAttribute('data-site-preference')).toBe('beta.com');
        chips[6]!.click(); await settle();
        expect(get('[data-site-preference]').getAttribute('data-site-preference')).toBe('epsilon.com');
        chips[7]!.click(); await settle();
        expect(get('[data-site-preference]').getAttribute('data-site-preference')).toBe('zeta.com');
        chips[0]!.click(); await settle();
        expect(host.querySelectorAll('[data-site-preference]')).toHaveLength(7);
    });

    it('删除并撤销时保留不自动翻译规则，不覆盖其他页面新增的自动翻译设置', async () => {
        const props = await mount({alwaysTranslateDomains: ['*.linux.do'], neverAutoTranslateDomains: ['cdk.linux.do']});
        await click('[data-site-preference="cdk.linux.do"] button.preference-remove');
        expect(props.settings.neverAutoTranslateDomains).toEqual([]);
        expect(props.settings.alwaysTranslateDomains).toEqual(['*.linux.do']);
        await click('.rule-actions button');
        expect(props.settings.neverAutoTranslateDomains).toEqual(['cdk.linux.do']);
        expect(props.settings.alwaysTranslateDomains).toEqual(['*.linux.do']);
    });

    it('支持为网站添加并切换智能高亮三态偏好（跟随全局 / 自动开启 / 自动关闭）与撤销恢复', async () => {
        const props = await mount({informationHighlight: {enabled: true}});
        await input('[data-select-port]', 'highlight-on', 'change');
        await submit('https://martinfowler.com/articles/test');
        expect(props.settings.informationHighlightEnabledDomains).toEqual(['martinfowler.com']);
        expect(props.settings.informationHighlightDisabledDomains).toEqual([]);
        expect(get('[data-site-highlight="martinfowler.com"]').getAttribute('data-site-highlight-state')).toBe('enabled');

        // 重复添加同一高亮偏好给出提示
        await submit('martinfowler.com');
        expect(host.textContent).toContain('该网站已有此偏好');

        // 切换为自动关闭（互斥移出 enabledDomains）
        await click('[data-site-highlight="martinfowler.com"] [data-site-highlight-option="disabled"]');
        expect(props.settings.informationHighlightEnabledDomains).toEqual([]);
        expect(props.settings.informationHighlightDisabledDomains).toEqual(['martinfowler.com']);

        // 点击已激活态不重复提交
        const callsBefore = props.savePreferences.mock.calls.length;
        await click('[data-site-highlight="martinfowler.com"] [data-site-highlight-option="disabled"]');
        expect(props.savePreferences).toHaveBeenCalledTimes(callsBefore);

        // 移除并撤销保留智能高亮偏好
        await click('[data-site-preference="martinfowler.com"] button.preference-remove');
        expect(props.settings.informationHighlightDisabledDomains).toEqual([]);
        await click('.rule-actions button');
        expect(props.settings.informationHighlightDisabledDomains).toEqual(['martinfowler.com']);

        // 使用“智能高亮自动关闭”初始偏好新增站点，并验证撤销移除时不覆盖后添加的新高亮偏好
        await input('[data-select-port]', 'highlight-off', 'change');
        await submit('https://news.ycombinator.com/item?id=1');
        expect(props.settings.informationHighlightDisabledDomains).toContain('news.ycombinator.com');
        await click('[data-site-preference="news.ycombinator.com"] button.preference-remove');
        props.settings.informationHighlightEnabledDomains = ['news.ycombinator.com'];
        await settle();
        await click('.rule-actions button');
        expect(props.settings.informationHighlightEnabledDomains).toEqual(['news.ycombinator.com']);
        expect(props.settings.informationHighlightDisabledDomains).not.toContain('news.ycombinator.com');

        // 切回跟随全局后清空两个高亮名单并显示全局开启继承标记（添加常驻偏好保留行）
        await input('[data-select-port]', 'always', 'change');
        await submit('martinfowler.com');
        await click('[data-site-highlight="martinfowler.com"] [data-site-highlight-option="default"]');
        expect(props.settings.informationHighlightEnabledDomains).toEqual(['news.ycombinator.com']);
        expect(props.settings.informationHighlightDisabledDomains).toEqual([]);
        expect(host.textContent).toContain('智能高亮 · 全局开启');
    });
});
