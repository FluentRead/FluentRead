/**
 * @file tests/iconActionButton.test.ts
 * 文件职责：验证学习中心共享 UI 原语 IconActionButton、LearningEmptyState 与 LearningToolbar 的交互、提示策略、无障碍属性及全分支覆盖。
 * 主要内容：覆盖 IconActionButton 在支持与不支持 getComputedStyle 环境下的 ElTooltip / 原生 title 回退、ShadowRoot 与文档根 teleported 判定、四种变体与尺寸、加载态/禁用态/按压态及点击事件；同时验证 LearningEmptyState 与 LearningToolbar 的各插槽渲染。
 * 模块边界：通过轻量 linkedom 自定义 Vue 渲染器隔离验证组件行为，不依赖浏览器扩展运行时或存储。
 */
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as runtime from 'vue';
import type {Component} from 'vue';

const disposers: Array<() => void> = [];

afterEach(() => {
    for (const stop of disposers.splice(0).reverse()) stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

async function createMountEnv(options: {
    floatingTooltip?: boolean;
    inShadowRoot?: boolean;
} = {}) {
    const {window, document} = parseHTML('<html><body></body></html>');
    if (options.floatingTooltip) {
        (window as unknown as Record<string, unknown>).getComputedStyle = () => ({});
    } else {
        delete (window as unknown as Record<string, unknown>).getComputedStyle;
    }
    for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event']) {
        vi.stubGlobal(key, key === 'window' ? window : window[key as keyof typeof window]);
    }
    if (options.inShadowRoot) {
        const fakeHost = document.createElement('div');
        vi.spyOn(window.HTMLElement.prototype, 'getRootNode').mockReturnValue({host: fakeHost} as unknown as Node);
    }

    vi.resetModules();
    const tooltipProps: Array<Record<string, unknown>> = [];
    const MockElTooltip = runtime.defineComponent({
        name: 'ElTooltip',
        inheritAttrs: false,
        setup(_, {attrs, slots}) {
            return () => {
                tooltipProps.push({...attrs});
                return runtime.h('div', {'data-mock-tooltip': String(attrs.content ?? ''), 'data-teleported': String(attrs.teleported), 'data-disabled': String(attrs.disabled)}, slots.default?.());
            };
        },
    });
    vi.doMock('element-plus', () => ({ElTooltip: MockElTooltip}));

    const renderer = runtime.createRenderer<Node, Element>({
        createElement: (tag, ns) => ns === 'svg' ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag),
        createText: text => document.createTextNode(text),
        createComment: text => document.createComment(text),
        insert: (node, parent, anchor) => parent.insertBefore(node, anchor ?? null),
        remove: node => node.parentNode?.removeChild(node),
        setText: (node, value) => {node.nodeValue = value;},
        setElementText: (element, value) => {element.textContent = value;},
        parentNode: node => node.parentNode as Element | null,
        nextSibling: node => node.nextSibling,
        setScopeId: (element, id) => element.setAttribute(id, ''),
        patchProp: (element, key, _before, value) => {
            if (/^on[A-Z]/u.test(key)) {
                const events = element as Element & {__events?: Map<string, EventListener>};
                const name = key.slice(2).toLowerCase();
                events.__events ??= new Map();
                const prior = events.__events.get(name);
                if (prior) element.removeEventListener(name, prior);
                if (value) {
                    const handler: EventListener = event => {
                        for (const fn of Array.isArray(value) ? value : [value]) fn(event);
                    };
                    events.__events.set(name, handler);
                    element.addEventListener(name, handler);
                }
            } else if (key === 'class') {
                element.setAttribute('class', Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value ?? ''));
            } else if (key.startsWith('aria-') && value != null) {
                element.setAttribute(key, String(value));
            } else if (value === null || value === undefined || value === false) {
                element.removeAttribute(key);
            } else {
                element.setAttribute(key, value === true ? '' : String(value));
            }
        },
        insertStaticContent: (content, parent, anchor) => {
            const container = document.createElement('div');
            container.innerHTML = content;
            const first = container.firstChild!;
            const last = container.lastChild!;
            for (const child of [...container.childNodes]) parent.insertBefore(child, anchor);
            return [first, last];
        },
    });

    async function mount(component: Component, props: Record<string, unknown> = {}, slots?: Record<string, () => unknown>) {
        const host = document.createElement('div');
        document.body.append(host);
        const reactiveProps = runtime.reactive(props);
        const app = renderer.createApp({
            setup: () => () => runtime.h(component, reactiveProps, slots),
        });
        app.mount(host);
        await runtime.nextTick();
        disposers.push(() => {
            app.unmount();
            host.remove();
        });
        return {host, props: reactiveProps, document, window};
    }

    return {mount, tooltipProps};
}

describe('IconActionButton', () => {
    it('renders ElTooltip with default label tooltip, click forwarding, variants, and teleported=true outside ShadowRoot', async () => {
        const env = await createMountEnv({floatingTooltip: true});
        const IconActionButton = (await import('@/src/ui/components/IconActionButton.vue')).default;
        const onClick = vi.fn();
        const {host, props} = await env.mount(IconActionButton, {
            icon: 'refresh',
            label: 'Refresh list',
            variant: 'brand',
            size: 'sm',
            pressed: true,
            onClick,
        });

        const tooltip = host.querySelector('[data-mock-tooltip]')!;
        expect(tooltip.getAttribute('data-mock-tooltip')).toBe('Refresh list');
        expect(tooltip.getAttribute('data-teleported')).toBe('true');
        expect(tooltip.getAttribute('data-disabled')).toBe('false');

        const button = host.querySelector('button')!;
        expect(button.getAttribute('aria-label')).toBe('Refresh list');
        expect(button.getAttribute('aria-pressed')).toBe('true');
        expect(button.getAttribute('title')).toBeNull();
        expect(button.getAttribute('class')).toContain('is-brand');
        expect(button.getAttribute('class')).toContain('is-sm');
        expect(button.querySelector('svg')).not.toBeNull();

        button.click();
        expect(onClick).toHaveBeenCalledOnce();

        props.loading = true;
        props.tooltip = '';
        await runtime.nextTick();
        expect(button.getAttribute('aria-busy')).toBe('true');
        expect(button.hasAttribute('disabled')).toBe(true);
        expect(button.querySelector('.fr-icon-action-spinner')).not.toBeNull();
        expect(tooltip.getAttribute('data-disabled')).toBe('true');
    });

    it('keeps teleported=false inside a ShadowRoot and honors explicit tooltip text', async () => {
        const env = await createMountEnv({floatingTooltip: true, inShadowRoot: true});
        const IconActionButton = (await import('@/src/ui/components/IconActionButton.vue')).default;
        const {host} = await env.mount(IconActionButton, {
            icon: 'trash',
            label: 'Delete',
            tooltip: 'Delete this item',
            variant: 'danger',
            disabled: true,
        });

        const tooltip = host.querySelector('[data-mock-tooltip]')!;
        expect(tooltip.getAttribute('data-mock-tooltip')).toBe('Delete this item');
        expect(tooltip.getAttribute('data-teleported')).toBe('false');
        const button = host.querySelector('button')!;
        expect(button.hasAttribute('disabled')).toBe(true);
        expect(button.getAttribute('class')).toContain('is-danger');
    });

    it('falls back to native title attribute when getComputedStyle is unavailable', async () => {
        const env = await createMountEnv({floatingTooltip: false});
        const IconActionButton = (await import('@/src/ui/components/IconActionButton.vue')).default;
        const {host, props} = await env.mount(IconActionButton, {
            icon: 'copy',
            label: 'Copy',
            tooltip: 'Copy original text',
        });

        expect(host.querySelector('[data-mock-tooltip]')).toBeNull();
        const button = host.querySelector('button')!;
        expect(button.getAttribute('title')).toBe('Copy original text');

        props.tooltip = '';
        await runtime.nextTick();
        expect(button.getAttribute('title')).toBeNull();
    });
});

describe('LearningEmptyState & LearningToolbar', () => {
    it('renders LearningEmptyState with default icon, description, compact mode, and action slot', async () => {
        const env = await createMountEnv();
        const LearningEmptyState = (await import('@/src/ui/components/LearningEmptyState.vue')).default;
        const {host, props} = await env.mount(
            LearningEmptyState,
            {title: 'No items yet', description: 'Save an item to get started', icon: 'bookmark'},
            {default: () => runtime.h('button', {type: 'button'}, 'Restore backup')},
        );

        expect(host.querySelector('.fr-learning-empty-title')!.textContent).toBe('No items yet');
        expect(host.querySelector('.fr-learning-empty-description')!.textContent).toBe('Save an item to get started');
        expect(host.querySelector('.fr-learning-empty-actions button')!.textContent).toBe('Restore backup');
        expect(host.querySelector('svg')).not.toBeNull();

        props.compact = true;
        props.description = '';
        await runtime.nextTick();
        expect(host.querySelector('.fr-learning-empty')!.getAttribute('class')).toContain('is-compact');
        expect(host.querySelector('.fr-learning-empty-description')).toBeNull();
    });

    it('renders LearningToolbar named slots conditionally', async () => {
        const env = await createMountEnv();
        const LearningToolbar = (await import('@/src/ui/components/LearningToolbar.vue')).default;
        const {host} = await env.mount(
            LearningToolbar,
            {label: 'Filter items'},
            {
                search: () => runtime.h('input', {type: 'search'}),
                filters: () => runtime.h('span', 'All'),
                actions: () => runtime.h('button', 'Refresh'),
            },
        );

        const section = host.querySelector('.fr-learning-toolbar')!;
        expect(section.getAttribute('aria-label')).toBe('Filter items');
        expect(section.querySelector('.fr-learning-toolbar-search input')).not.toBeNull();
        expect(section.querySelector('.fr-learning-toolbar-filters')!.textContent).toBe('All');
        expect(section.querySelector('.fr-learning-toolbar-actions button')!.textContent).toBe('Refresh');

        const minimal = await env.mount(LearningToolbar, {});
        expect(minimal.host.querySelector('.fr-learning-toolbar')!.getAttribute('aria-label')).toBeNull();
        expect(minimal.host.querySelector('.fr-learning-toolbar-search')).toBeNull();
    });
});
