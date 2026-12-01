/**
 * @file tests/smartRoutingSettingsLifecycle.test.ts
 * 文件职责：在真实 Vue SFC 渲染与交互下验证智能分级路由设置面板的全部控件、能力徽章预览与示例文本实时分级。
 * 主要内容：使用 linkedom 与 vue.createRenderer 挂载 SmartRoutingSettings.vue，覆盖启停开关、三态策略切换、组合服务过滤、快速/深度服务选择、三档 Thinking Effort 矩阵与模型能力预览（含不支持模型提示）、回退开关、阈值调优和实时示例文本预览。
 * 模块边界：仅使用轻量 Element Plus 替身，保持 Vue 模板、config 更新、复杂度分类与模型能力推导真实运行。
 */

import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import {services} from '@/src/core/config/catalog';
import {Config} from '@/src/core/config/model';
import SmartRoutingSettings, {type SmartRoutingServiceOption} from '@/src/features/settings/ui/services/SmartRoutingSettings.vue';

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}));

const SERVICE_OPTIONS: readonly SmartRoutingServiceOption[] = [
    {value: 'machine', label: 'Machine', disabled: true},
    {value: services.microsoft, label: 'Microsoft'},
    {value: services.openai, label: 'OpenAI'},
    {value: services.gemini, label: 'Gemini'},
    {value: services.claude, label: 'Claude'},
    {value: 'composite:combo-1', label: 'Composite Combo'},
];

let app: vue.App | undefined;
let document: Document;
let root: HTMLElement;
let config: Config;
let events: Map<Element, Record<string, (...args: unknown[]) => void>>;

async function settle(): Promise<void> {
    await vue.nextTick();
    await Promise.resolve();
    await vue.nextTick();
}

beforeEach(() => {
    document = parseHTML('<html><body><div id="app"></div></body></html>').document as unknown as Document;
    events = new Map();
});

afterEach(async () => {
    app?.unmount();
    app = undefined;
    await settle();
});

async function mountSettings(overrides: Partial<Config> = {}): Promise<void> {
    config = vue.reactive(Object.assign(new Config(), {
        service: services.openai,
        token: {
            ...new Config().token,
            [services.openai]: 'sk-openai-test',
            [services.gemini]: 'sk-gemini-test',
        },
        model: {
            ...new Config().model,
            [services.openai]: 'gpt-5',
            [services.gemini]: 'gemini-3.8-flash',
            [services.claude]: 'claude-opus-4-6',
        },
        ...overrides,
    })) as Config;

    const renderer = vue.createRenderer({
        patchProp(el: any, key: string, _before: unknown, value: any) {
            const handlers = events.get(el) ?? {};
            events.set(el, handlers);
            if (/^on[A-Z]/u.test(key)) {
                handlers[key] = value;
                return;
            }
            if (value === false || value === undefined || value === null) el.removeAttribute(key);
            else el.setAttribute(key, String(value));
        },
        insert: (child: any, parent: any, anchor: any = null) => parent.insertBefore(child, anchor),
        remove: (node: any) => node.parentNode?.removeChild(node),
        createElement: tag => document.createElement(tag),
        createText: value => document.createTextNode(value),
        createComment: value => document.createComment(value),
        setText: (node: any, value) => { node.nodeValue = value; },
        setElementText: (el: any, value) => { el.textContent = value; },
        parentNode: (node: any) => node.parentNode,
        nextSibling: (node: any) => node.nextSibling,
        querySelector: selector => document.querySelector(selector),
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
    app = renderer.createApp({
        setup: () => () => vue.h(SmartRoutingSettings, {config, serviceOptions: SERVICE_OPTIONS}),
    });
    app.component('el-switch', {
        props: ['modelValue'],
        setup(switchProps: any, {attrs}: any) {
            return () => vue.h('input', {...attrs, type: 'checkbox', checked: switchProps.modelValue});
        },
    });
    app.component('el-select', {
        props: ['modelValue'],
        setup(selectProps: any, {attrs, slots}: any) {
            return () => vue.h('select', {...attrs, value: selectProps.modelValue}, slots.default?.());
        },
    });
    app.component('el-option', {
        props: ['value', 'label', 'disabled'],
        setup(optProps: any) {
            return () => vue.h('option', {value: optProps.value, disabled: optProps.disabled}, optProps.label);
        },
    });
    app.component('el-input-number', {
        props: ['modelValue', 'min', 'max', 'step'],
        setup(numProps: any, {attrs}: any) {
            return () => vue.h('input', {...attrs, type: 'number', value: numProps.modelValue});
        },
    });
    root = document.getElementById('app')!;
    app.mount(root);
    await settle();
}

describe('SmartRoutingSettings Vue lifecycle and live preview', () => {
    it('stays compact when disabled, expands controls on opt-in, filters composite services, and updates config + live preview', async () => {
        await mountSettings();
        expect(root.querySelector('[data-testid="smart-routing-thinking-matrix"]')).toBeNull();

        // Enable smart routing
        const toggle = root.querySelector('[data-testid="smart-routing-enabled"]')!;
        events.get(toggle)?.onChange?.(true);
        await settle();
        expect(config.smartRouting.enabled).toBe(true);
        expect(root.querySelector('[data-testid="smart-routing-thinking-matrix"]')).not.toBeNull();

        // Composite providers and group headers are excluded from fast/deep service pickers
        const fastSelect = root.querySelector('[data-testid="smart-routing-fast-service"]')!;
        const fastValues = [...fastSelect.querySelectorAll('option')].map(opt => opt.getAttribute('value'));
        expect(fastValues).toContain(services.microsoft);
        expect(fastValues).not.toContain('composite:combo-1');
        expect(fastValues).not.toContain('machine');

        // Pick fast and deep services
        events.get(fastSelect)?.['onUpdate:modelValue']?.(services.microsoft);
        const deepSelect = root.querySelector('[data-testid="smart-routing-deep-service"]')!;
        events.get(deepSelect)?.['onUpdate:modelValue']?.(services.gemini);
        await settle();
        expect(config.smartRouting.fastService).toBe(services.microsoft);
        expect(config.smartRouting.deepService).toBe(services.gemini);

        // Capability badges show unsupported on Microsoft and effective clamped effort on Gemini
        expect(root.querySelector('[data-tier-effective="simple"]')?.textContent)
            .toContain('smartRouting.capabilityUnsupported');
        expect(root.querySelector('[data-tier-effective="complex"]')?.textContent)
            .toContain('smartRouting.capabilityBadge');
        expect(root.querySelector('[data-testid="smart-routing-fast-warning"]')).toBeNull();
        expect(root.querySelector('[data-testid="smart-routing-deep-warning"]')).toBeNull();

        // Disabled fastService and unconfigured deepService show explicit inline warnings and fall back to primary in preview
        config.disabledTranslationServices = [services.microsoft];
        events.get(deepSelect)?.['onUpdate:modelValue']?.(services.claude);
        await settle();
        expect(root.querySelector('[data-testid="smart-routing-fast-warning"]')?.textContent)
            .toContain('smartRouting.serviceDisabledWarning');
        expect(root.querySelector('[data-testid="smart-routing-deep-warning"]')?.textContent)
            .toContain('smartRouting.serviceUnconfiguredWarning');
        // Restore configured services for remaining checks
        config.disabledTranslationServices = [];
        events.get(deepSelect)?.['onUpdate:modelValue']?.(services.gemini);
        await settle();

        // Update tier thinking effort & fallback toggle (including 'on' label and clearing fast/deep services)
        const complexThinking = root.querySelector('[data-tier-thinking="complex"]')!;
        events.get(complexThinking)?.['onUpdate:modelValue']?.('max');
        const standardThinking = root.querySelector('[data-tier-thinking="standard"]')!;
        events.get(standardThinking)?.['onUpdate:modelValue']?.('on');
        const fallbackToggle = root.querySelector('[data-testid="smart-routing-fallback"]')!;
        events.get(fallbackToggle)?.onChange?.(false);
        await settle();
        expect(config.smartRouting.thinkingByTier.complex).toBe('max');
        expect(config.smartRouting.thinkingByTier.standard).toBe('on');
        expect(config.smartRouting.fallbackToPrimary).toBe(false);

        // Update threshold values (including undefined no-op guard)
        const simpleInput = root.querySelector('[aria-label="smartRouting.simpleMaxChars"]')!;
        events.get(simpleInput)?.onChange?.(undefined);
        events.get(simpleInput)?.['onUpdate:modelValue']?.(150);
        events.get(simpleInput)?.onChange?.(150);
        const complexInput = root.querySelector('[aria-label="smartRouting.complexMinChars"]')!;
        events.get(complexInput)?.onChange?.(undefined);
        events.get(complexInput)?.['onUpdate:modelValue']?.(420);
        events.get(complexInput)?.onChange?.(420);
        await settle();
        expect(config.smartRouting.simpleMaxChars).toBe(150);
        expect(config.smartRouting.complexMinChars).toBe(420);

        // Clearing fast/deep services and handling toggle-only / unlisted service labels
        events.get(fastSelect)?.['onUpdate:modelValue']?.('');
        events.get(deepSelect)?.['onUpdate:modelValue']?.('');
        config.service = services.deepseek;
        config.model[services.deepseek] = 'deepseek-chat';
        await settle();
        expect(root.querySelector('[data-tier-effective="standard"]')?.textContent).toContain('modelThinking.option.on');
        config.service = 'unlisted-custom-service';
        await settle();
        expect(root.textContent).toContain('unlisted-custom-service');
        config.service = services.openai;
        events.get(fastSelect)?.['onUpdate:modelValue']?.(services.microsoft);
        events.get(deepSelect)?.['onUpdate:modelValue']?.(services.gemini);
        await settle();

        // Live sample text preview updates immediately
        const textarea = root.querySelector('[data-testid="smart-routing-sample-input"]')!;
        events.get(textarea)?.onInput?.({target: {value: 'Save'}});
        await settle();
        expect(root.querySelector('[data-testid="smart-routing-preview-result"]')?.textContent)
            .toContain('smartRouting.tier.simple');

        events.get(textarea)?.onInput?.({
            target: {
                value: 'Although `computeTensorNorm(input_vec)` satisfies ∑ x_i ≤ 1 (Vaswani et al., 2017) [1], nevertheless multi-head attention requires careful scaling; therefore we normalize variance across heads. See Fig. 2.',
            },
        });
        await settle();
        expect(root.querySelector('[data-testid="smart-routing-preview-result"]')?.textContent)
            .toContain('smartRouting.tier.complex');

        // Mode switching hides service pickers in thinking-only and hides matrix in tiered-service
        const modeButtons = [...root.querySelectorAll('[data-testid="smart-routing-mode"] button')];
        expect(modeButtons).toHaveLength(3);
        events.get(modeButtons[0]!)?.onClick?.();
        await settle();
        expect(config.smartRouting.mode).toBe('thinking-only');
        expect(root.querySelector('[data-testid="smart-routing-fast-service"]')).toBeNull();
        expect(root.querySelector('[data-testid="smart-routing-thinking-matrix"]')).not.toBeNull();

        events.get(modeButtons[1]!)?.onClick?.();
        await settle();
        expect(config.smartRouting.mode).toBe('tiered-service');
        expect(root.querySelector('[data-testid="smart-routing-fast-service"]')).not.toBeNull();
        expect(root.querySelector('[data-testid="smart-routing-thinking-matrix"]')).toBeNull();
    });
});
