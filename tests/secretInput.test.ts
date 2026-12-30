/**
 * @file tests/secretInput.test.ts
 * 文件职责：验证 SecretInput 真实 SFC 的非 password 掩码渲染、显隐切换、禁用与上下文重置行为，以及设置页凭据输入的防密码管理器回归守卫。
 * 主要内容：在 linkedom DOM 中真实挂载 SecretInput，模拟 Element Plus ElInput 的 class/attr 分流与 prefix/suffix 插槽，验证 type="text"、autocomplete="off"、spellcheck="false"、第三方密码管理器忽略属性、点击切换明文/遮掩、禁用态拦截、resetKey 重置与自定义按钮文案；同时校验设置页非账户凭据输入不使用 type="password"，而账户密码仍保留原生密码语义。
 * 模块边界：测试覆盖组件行为与源码守卫，不替代真实浏览器 E2E 渲染检验。
 */
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const dom = await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {window, document} = parseHTML('<!doctype html><html><body></body></html>');
    for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'MouseEvent']) {
        Object.defineProperty(globalThis, key, {
            configurable: true,
            writable: true,
            value: (window as unknown as Record<string, unknown>)[key],
        });
    }
    return {window, document};
});

vi.mock('webextension-polyfill', () => ({default: {storage: {local: {get: vi.fn(), set: vi.fn()}}}}));
vi.mock('element-plus', async () => {
    const vue = await import('vue');
    return {
        ElInput: vue.defineComponent({
            name: 'ElInput',
            inheritAttrs: false,
            props: {
                modelValue: {type: String, default: ''},
                type: {type: String, default: 'text'},
                disabled: {type: Boolean, default: false},
                showPassword: {type: Boolean, default: false},
            },
            setup(props, {attrs, slots, emit}) {
                return () => {
                    const {class: className, style, ...restAttrs} = attrs as Record<string, unknown>;
                    return vue.h('div', {class: ['el-input', className], style}, [
                        slots.prefix ? vue.h('span', {class: 'el-input__prefix'}, slots.prefix()) : null,
                        vue.h('input', {
                            ...restAttrs,
                            class: 'el-input__inner',
                            type: props.type,
                            value: props.modelValue,
                            disabled: props.disabled,
                            'data-show-password': String(props.showPassword),
                            onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
                        }),
                        slots.suffix ? vue.h('span', {class: 'el-input__suffix'}, slots.suffix()) : null,
                    ]);
                };
            },
        }),
    };
});
vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({t: (key: string) => key}),
}));

import {createApp, h, KeepAlive, nextTick, reactive, ref, type App} from 'vue';
import SecretInput from '@/src/features/settings/ui/components/SecretInput.vue';

const PROJECT_ROOT = process.cwd();

function readProjectFile(relativePath: string): string {
    return readFileSync(resolve(PROJECT_ROOT, relativePath), 'utf8');
}

function listVueFiles(relativeDir: string): string[] {
    const root = resolve(PROJECT_ROOT, relativeDir);
    const files: string[] = [];
    const stack = [root];
    while (stack.length > 0) {
        const current = stack.pop()!;
        for (const entry of readdirSync(current, {withFileTypes: true})) {
            const fullPath = join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(fullPath);
            } else if (entry.name.endsWith('.vue')) {
                files.push(relative(PROJECT_ROOT, fullPath).replaceAll('\\', '/'));
            }
        }
    }
    return files.sort();
}

describe('SecretInput', () => {
    let app: App | null = null;
    let host: HTMLElement;

    beforeEach(() => {
        dom.document.body.replaceChildren();
        host = dom.document.createElement('div') as unknown as HTMLElement;
        dom.document.body.appendChild(host as unknown as Node);
    });

    afterEach(async () => {
        app?.unmount();
        app = null;
        await nextTick();
    });

    function mountSecretInput(initialProps: Record<string, unknown> = {}, options?: {withPrefix?: boolean}) {
        const state = reactive<Record<string, unknown>>({
            modelValue: 'sk-synthetic-demo',
            disabled: false,
            resetKey: 'deepseek',
            ...initialProps,
        });
        const updates: string[] = [];

        app = createApp({
            render: () => h(
                SecretInput as any,
                {
                    ...state,
                    'onUpdate:modelValue': (value: string) => {
                        state.modelValue = value;
                        updates.push(value);
                    },
                },
                options?.withPrefix ? {prefix: () => h('span', {class: 'prefix-badge'}, '1')} : undefined,
            ),
        });
        app.mount(host);
        return {state, updates};
    }

    it('始终渲染为 type="text" 并带防表单历史/密码管理器属性，点击眼睛按钮可切换显隐', async () => {
        const {state, updates} = mountSecretInput({
            type: 'password',
            autocomplete: 'new-password',
            placeholder: 'Paste API Key',
            'aria-label': 'API Key 1',
        }, {withPrefix: true});
        await nextTick();

        const wrapper = host.querySelector('.el-input') as HTMLElement;
        const input = host.querySelector('input.el-input__inner') as HTMLInputElement;
        const toggle = host.querySelector('[data-secret-input-toggle]') as HTMLButtonElement;

        expect(wrapper.classList.contains('fr-secret-input')).toBe(true);
        expect(wrapper.classList.contains('is-masked')).toBe(true);
        expect(host.querySelector('.prefix-badge')?.textContent).toBe('1');
        expect(input.getAttribute('type')).toBe('text');
        expect(input.getAttribute('data-show-password')).toBe('false');
        expect(input.getAttribute('autocomplete')).toBe('off');
        expect(input.getAttribute('spellcheck')).toBe('false');
        expect(input.getAttribute('autocapitalize')).toBe('off');
        expect(input.getAttribute('autocorrect')).toBe('off');
        expect(input.hasAttribute('data-secret-input')).toBe(true);
        expect(input.getAttribute('data-secret-masked')).toBe('true');
        expect(input.getAttribute('data-1p-ignore')).toBe('true');
        expect(input.getAttribute('data-lpignore')).toBe('true');
        expect(input.getAttribute('data-bwignore')).toBe('true');
        expect(input.getAttribute('placeholder')).toBe('Paste API Key');
        expect(input.getAttribute('aria-label')).toBe('API Key 1');

        expect(toggle.getAttribute('type')).toBe('button');
        expect(toggle.getAttribute('aria-label')).toBe('settings.services.keys.showValue');
        expect(toggle.hasAttribute('aria-pressed')).toBe(false);
        expect(toggle.querySelector('svg circle')).not.toBeNull();
        expect(toggle.querySelector('svg')?.getAttribute('data-active')).toBe('false');

        const mouseDownEvent = new Event('mousedown', {bubbles: true, cancelable: true});
        toggle.dispatchEvent(mouseDownEvent);
        expect(mouseDownEvent.defaultPrevented).toBe(true);

        toggle.click();
        await nextTick();
        expect(wrapper.classList.contains('is-masked')).toBe(false);
        expect(input.getAttribute('data-secret-masked')).toBe('false');
        expect(toggle.getAttribute('aria-label')).toBe('settings.services.keys.hideValue');
        expect(toggle.querySelector('svg')?.getAttribute('data-active')).toBe('true');

        input.value = 'sk-synthetic-updated';
        input.dispatchEvent(new Event('input', {bubbles: true}));
        await nextTick();
        expect(updates).toEqual(['sk-synthetic-updated']);
        expect(state.modelValue).toBe('sk-synthetic-updated');
        // 自身输入触发的 modelValue 同步应保持当前明文态
        expect(input.getAttribute('data-secret-masked')).toBe('false');

        // 外部替换 modelValue（如配置导入、云同步或列表删行复用）自动恢复遮掩态
        state.modelValue = 'sk-synthetic-from-sync';
        await nextTick();
        expect(wrapper.classList.contains('is-masked')).toBe(true);
        expect(input.getAttribute('data-secret-masked')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('settings.services.keys.showValue');

        toggle.click();
        await nextTick();
        expect(input.getAttribute('data-secret-masked')).toBe('false');

        toggle.click();
        await nextTick();
        expect(wrapper.classList.contains('is-masked')).toBe(true);
        expect(input.getAttribute('data-secret-masked')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('settings.services.keys.showValue');
    });

    it('KeepAlive 失活时自动恢复遮掩态，避免切换设置分区后残留明文', async () => {
        const active = ref(true);
        const value = ref('sk-keepalive-demo');
        app = createApp({
            render: () => h(KeepAlive, null, {
                default: () => active.value
                    ? h(SecretInput as any, {
                        key: 'secret',
                        modelValue: value.value,
                        'onUpdate:modelValue': (next: string) => { value.value = next; },
                    })
                    : h('div', {key: 'other'}, 'other-tab'),
            }),
        });
        app.mount(host);
        await nextTick();

        const toggle = host.querySelector('[data-secret-input-toggle]') as HTMLButtonElement;
        toggle.click();
        await nextTick();
        expect(host.querySelector('input.el-input__inner')?.getAttribute('data-secret-masked')).toBe('false');

        // 切离当前面板触发 onDeactivated
        active.value = false;
        await nextTick();
        expect(host.textContent).toContain('other-tab');

        // 切回后应已自动回到遮掩态
        active.value = true;
        await nextTick();
        expect(host.querySelector('input.el-input__inner')?.getAttribute('data-secret-masked')).toBe('true');
    });

    it('resetKey 变化自动恢复遮掩态，disabled 拦截切换并支持自定义按钮标签', async () => {
        const {state} = mountSecretInput({
            resetKey: 'deepseek',
            showLabel: '显示配对码',
            hideLabel: '隐藏配对码',
        });
        await nextTick();

        const toggle = host.querySelector('[data-secret-input-toggle]') as HTMLButtonElement;
        const input = host.querySelector('input.el-input__inner') as HTMLInputElement;
        expect(toggle.getAttribute('aria-label')).toBe('显示配对码');

        toggle.click();
        await nextTick();
        expect(input.getAttribute('data-secret-masked')).toBe('false');
        expect(toggle.getAttribute('aria-label')).toBe('隐藏配对码');

        // 切换服务上下文时自动重新遮掩
        state.resetKey = 'openai';
        await nextTick();
        expect(input.getAttribute('data-secret-masked')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('显示配对码');

        // 展开明文后进入禁用态应自动恢复遮掩，避免忙碌期间残留明文且无法手动隐藏
        toggle.click();
        await nextTick();
        expect(input.getAttribute('data-secret-masked')).toBe('false');

        state.disabled = true;
        await nextTick();
        expect(toggle.disabled).toBe(true);
        expect(input.getAttribute('data-secret-masked')).toBe('true');
        toggle.dispatchEvent(new Event('click', {bubbles: true}));
        await nextTick();
        expect(input.getAttribute('data-secret-masked')).toBe('true');

        // 恢复可用后保持遮掩态
        state.disabled = false;
        await nextTick();
        expect(toggle.disabled).toBe(false);
        expect(input.getAttribute('data-secret-masked')).toBe('true');
    });

    it('未提供 onUpdate:modelValue 时也能安全渲染与切换显隐', async () => {
        app = createApp({
            render: () => h(SecretInput as any, {modelValue: 'sk-readonly-demo'}),
        });
        app.mount(host);
        await nextTick();
        const input = host.querySelector('input.el-input__inner') as HTMLInputElement;
        expect(input.value).toBe('sk-readonly-demo');
        expect(input.getAttribute('data-secret-masked')).toBe('true');
    });

    it('源码守卫：设置中心除显式登记的账户密码/E2EE 口令外均禁止使用 type="password"，且原生掩码输入保留完整防自动填充与 CSS 掩码', () => {
        const secretInputSource = readProjectFile('src/features/settings/ui/components/SecretInput.vue');
        expect(secretInputSource).toContain(':show-password="false"');
        expect(secretInputSource).toContain('-webkit-text-security: disc;');
        expect(secretInputSource).toContain('-webkit-text-security: none;');
        expect(secretInputSource).toContain('prefers-reduced-motion: reduce');
        expect(secretInputSource).toContain('forced-colors: active');
        expect(secretInputSource).toContain('any-pointer: coarse');

        // 仅放行真正需要浏览器密码管理器语义的账户密码与 E2EE 加密口令组件
        const allowedNativePasswordFiles = new Set([
            'src/features/settings/ui/FluentReadCloudSync.vue',
            'src/features/settings/ui/cloud-sync/CloudSyncScopeSecurityBar.vue',
            'src/features/settings/ui/WebDavBackup.vue',
        ]);

        const allSettingsVueFiles = listVueFiles('src/features/settings/ui');
        expect(allSettingsVueFiles.length).toBeGreaterThan(10);
        for (const file of allSettingsVueFiles) {
            if (file === 'src/features/settings/ui/components/SecretInput.vue') continue;
            const source = readProjectFile(file);
            if (allowedNativePasswordFiles.has(file)) {
                expect(source, `${file} 应保留真正的密码/加密口令输入`).toContain('type="password"');
            } else {
                expect(source, `${file} 不应使用 type="password"`).not.toMatch(/type=["']password["']|:\s*['"]password['"]/u);
                expect(source, `${file} 不应启用 Element Plus show-password`).not.toContain('show-password');
            }
        }

        // 原生掩码输入同样必须保留 CSS 掩码与防自动填充/第三方密码管理器属性
        for (const file of [
            'src/features/settings/ui/services/CustomOpenAIProviderDialog.vue',
            'src/features/settings/ui/LocalCompanionSettings.vue',
        ]) {
            const source = readProjectFile(file);
            expect(source, `${file} 缺少 -webkit-text-security: disc`).toContain('-webkit-text-security: disc;');
            expect(source, `${file} 缺少 data-secret-input`).toContain('data-secret-input');
            expect(source, `${file} 缺少 data-secret-masked`).toContain('data-secret-masked');
            expect(source, `${file} 缺少 autocomplete="off"`).toContain('autocomplete="off"');
            expect(source, `${file} 缺少 spellcheck="false"`).toContain('spellcheck="false"');
            expect(source, `${file} 缺少 data-1p-ignore`).toContain('data-1p-ignore="true"');
            expect(source, `${file} 缺少 data-lpignore`).toContain('data-lpignore="true"');
            expect(source, `${file} 缺少 data-bwignore`).toContain('data-bwignore="true"');
        }
    });
});
