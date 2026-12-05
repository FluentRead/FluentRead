import './helpers/vueDomFixture';
import * as runtime from 'vue';
import {parseHTML} from 'linkedom';
import {buildModelUsageSnapshot} from '@/src/core/stats/modelUsageAggregation';
import {
    createEmptyUsageTuple,
    foldModelUsageEventIntoTuple,
    type PackedModelUsageDailyRollup,
    type PackedModelUsageHourlyRollup,
} from '@/src/core/stats/modelUsageCodec';
import type {StoredModelUsageEvent} from '@/src/core/stats/modelUsageTypes';
import {buildTranslationStatsSnapshot} from '@/src/core/stats/translationStatsAggregation';
import {
    createEmptyRouteTuple,
    createEmptyStatsTuple,
    finalizeSparseErrorMap,
    foldRouteAttemptIntoTuple,
    foldTranslationEventIntoTuple,
    type PackedTranslationRouteDailyRollup,
    type PackedTranslationRouteHourlyRollup,
    type PackedTranslationStatsDailyRollup,
    type PackedTranslationStatsHourlyRollup,
    type SparseErrorKindMap,
} from '@/src/core/stats/translationStatsCodec';
import type {StoredTranslationRequestEvent} from '@/src/core/stats/translationStatsTypes';
import {localDayKey, localHourMinuteKey} from '@/src/core/stats/timeBuckets';
import ModelUsageDashboard from '@/src/features/model-usage/ui/ModelUsageDashboard.vue';
import ModelTokenComposition from '@/src/features/model-usage/ui/ModelTokenComposition.vue';
import ModelBreakdownList from '@/src/features/model-usage/ui/ModelBreakdownList.vue';
import ModelRequestLog from '@/src/features/model-usage/ui/ModelRequestLog.vue';
import TranslationStatsDashboard from '@/src/features/translation-stats/ui/TranslationStatsDashboard.vue';
import TranslationServiceTable from '@/src/features/translation-stats/ui/TranslationServiceTable.vue';
import TranslationRequestLog from '@/src/features/translation-stats/ui/TranslationRequestLog.vue';
import StatsInfoHint from '@/src/ui/components/stats/StatsInfoHint.vue';
import StatsKpiCard from '@/src/ui/components/stats/StatsKpiCard.vue';
import StatsToolbar from '@/src/ui/components/stats/StatsToolbar.vue';
import StatsTrendChart from '@/src/ui/components/stats/StatsTrendChart.vue';
import StatsDisclosureCard from '@/src/ui/components/stats/StatsDisclosureCard.vue';
import StatsResetDialog from '@/src/ui/components/stats/StatsResetDialog.vue';
import {buildUsageComposition} from '@/src/features/model-usage/model/insights';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// 挂载两个重构后的真实统计 SFC，验证数字规则复用、懒加载请求明细、模板交互、迟到消息、可见性冷却与缓存页面切换。
const key = '__fluentReadUsageDashboardLifecycle';
const NativeNumberFormat = Intl.NumberFormat;
let app: import('vue').App | undefined;
let state: Record<string, any>;
let activeProps: {active: boolean};
let messages: Array<{message: Record<string, any>; resolve: (value: unknown) => void}>;
let attributes: Map<string, string>;
let listeners: Set<unknown>;
let subscriptions: Set<unknown>;

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            sendMessage: (...args: unknown[]) => (globalThis as any).__fluentReadUsageDashboardLifecycle.sendMessage(...args),
        },
    },
}));
vi.mock('element-plus', () => {
    const slots = {setup: (_: unknown, {slots}: any) => () => runtime.h('span', slots.default?.())};
    return {
        ElOption: {props: ['value', 'label'], setup: (props: any) => () => runtime.h('option', {value: props.value}, props.label)},
        ElPopover: {setup: (_: unknown, {slots}: any) => () => runtime.h('span', [slots.reference?.(), slots.default?.()])},
        ElTooltip: slots,
    };
});
vi.mock('@/src/ui/components/UiIcon.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/ui/components/UiSelect.vue', () => ({
    default: {
        inheritAttrs: false,
        props: ['modelValue', 'disabled'],
        emits: ['update:modelValue', 'change'],
        setup: (props: any, {attrs, emit, slots}: any) => () => runtime.h(runtime.Fragment, null, [
            runtime.h('input', {
                ...attrs,
                value: props.modelValue,
                disabled: props.disabled,
                onInput: (event: any) => {
                    const value = typeof props.modelValue === 'number' ? Number(event.target.value) : event.target.value;
                    emit('update:modelValue', value);
                    emit('change', value);
                },
            }),
            runtime.h('span', {hidden: true}, slots.default?.()),
        ]),
    },
}));
vi.mock('@/src/ui/components/ServiceIcon.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/services/config/store', () => ({
    config: {customOpenAIProviders: [], compositeTranslationProviders: []},
    subscribeConfig: (...args: unknown[]) => (globalThis as any).__fluentReadUsageDashboardLifecycle.subscribeConfig(...args),
}));
vi.mock('@/src/ui/i18n', async () => {
    const {ref} = await import('vue');
    return {
        useUiI18n: () => ({
            language: ref('zh-CN'),
            t: (messageKey: string) => messageKey,
            translateLegacy: (text: string) => text,
        }),
    };
});

async function settle(): Promise<void> {
    for (let index = 0; index < 8; index += 1) {
        await Promise.resolve();
        await runtime.nextTick();
    }
}

async function mount(kind: 'model' | 'stats', active = true, renderTemplate = false): Promise<void> {
    const base = kind === 'model' ? ModelUsageDashboard : TranslationStatsDashboard;
    const component = (renderTemplate ? base : {...base, render: () => null}) as unknown as runtime.Component;
    const renderer = renderTemplate ? createDashboardDomRenderer() : runtime.createRenderer<any, any>({
        patchProp: () => undefined,
        insert: () => undefined,
        remove: () => undefined,
        createElement: () => ({}),
        createText: () => ({}),
        createComment: () => ({}),
        setText: () => undefined,
        setElementText: () => undefined,
        parentNode: () => null,
        nextSibling: () => null,
        querySelector: () => null,
        setScopeId: () => undefined,
        cloneNode: () => ({}),
        insertStaticContent: () => [{}, {}],
    });
    activeProps = runtime.reactive({active});
    app = renderer.createApp({
        setup: () => () => runtime.h(component, {
            ...activeProps,
            ref: (vm: any) => { if (vm) state = vm.$.setupState; },
        }),
    });
    app.provide(runtime.ssrContextKey, {modules: new Set<string>()});
    app.config.warnHandler = () => undefined;
    app.mount(renderTemplate ? document.querySelector('#dashboard')! : {});
    await settle();
}

function createDashboardDomRenderer() {
    const page = parseHTML('<html><body><div class="settings-app"><main id="dashboard"></main></div></body></html>');
    vi.stubGlobal('document', page.document);
    vi.stubGlobal('window', page.window);
    for (const name of ['HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'SVGElement', 'Node', 'Element', 'Event']) {
        vi.stubGlobal(name, (page.window as any)[name]);
    }
    Object.defineProperty(page.document, 'visibilityState', {value: 'visible', configurable: true});
    let focused: Element = page.document.body;
    Object.defineProperty(page.document, 'activeElement', {get: () => focused, configurable: true});
    vi.spyOn(page.window.HTMLElement.prototype, 'focus').mockImplementation(function(this: HTMLElement) {
        focused = this;
        this.dispatchEvent(new page.window.Event('focus'));
    });
    return runtime.createRenderer<any, any>({
        patchProp(node, name, previous, value) {
            if (/^on[A-Z]/u.test(name)) {
                const event = name.slice(2).toLowerCase();
                for (const fn of (Array.isArray(previous) ? previous : previous ? [previous] : [])) node.removeEventListener(event, fn);
                for (const fn of (Array.isArray(value) ? value : value ? [value] : [])) node.addEventListener(event, fn);
            } else if (name === 'style') {
                if (typeof value === 'string') node.style.cssText = value;
                else { node.style.cssText = ''; Object.assign(node.style, value || {}); }
            } else if (name === 'value') {
                node.value = value ?? '';
            } else if (value == null || value === false) {
                node.removeAttribute(name);
            } else if (name.startsWith('aria-')) {
                node.setAttribute(name, String(value));
            } else {
                node.setAttribute(name, value === true ? '' : String(value));
            }
        },
        insert: (node, parent, anchor = null) => parent.insertBefore(node, anchor),
        remove: (node) => node.remove(),
        createElement: (name) => runtime.markRaw(page.document.createElement(name)),
        createText: (value) => page.document.createTextNode(value),
        createComment: (value) => page.document.createComment(value),
        setText: (node, value) => { node.nodeValue = value; },
        setElementText: (node, value) => { node.textContent = value; },
        parentNode: (node) => node.parentNode,
        nextSibling: (node) => node.nextSibling,
        querySelector: (selector) => page.document.querySelector(selector),
        setScopeId: (node, id) => node.setAttribute(id, ''),
        cloneNode: (node) => node.cloneNode(true),
        insertStaticContent: (html, parent, anchor) => {
            const template = page.document.createElement('template');
            template.innerHTML = html;
            const first = template.content.firstChild;
            const last = template.content.lastChild;
            parent.insertBefore(template.content, anchor);
            return [first, last];
        },
    });
}

const dashboardNow = Date.UTC(2026, 9, 23, 4);

const modelEvents: StoredModelUsageEvent[] = Array.from({length: 65}, (_, index) => ({
    id: `model-${index}`,
    schemaVersion: 2,
    startedAt: dashboardNow - index * 60_000,
    durationMs: 1_500 + index * 300,
    serviceId: index % 2 ? 'deepseek' : 'gemini',
    configuredModel: `model-${index % 13}`,
    actualModel: `model-${index % 13}`,
    model: `model-${index % 13}`,
    purpose: (['reading', 'translation', 'writing', 'page-summary', 'connection-test'] as const)[index % 5],
    outcome: (['success', 'error', 'timeout', 'cancelled'] as const)[index % 4],
    usageAvailability: (['reported', 'unreported', 'malformed'] as const)[index % 3],
    inputTokens: index === 6 ? 0 : 120,
    outputTokens: 40,
    totalTokens: index === 6 ? 40 : 160,
    cachedInputTokens: index % 3 ? undefined : (index % 2 || index === 6 ? 0 : 30),
    reasoningTokens: index % 2 ? 10 : undefined,
}));

const statsEvents: StoredTranslationRequestEvent[] = Array.from({length: 65}, (_, index) => ({
    id: `stats-${index}`,
    startedAt: dashboardNow - index * 60_000,
    durationMs: 900 + index * 70,
    serviceId: index % 3 === 2 ? 'freeTranslation' : index % 2 ? 'microsoft' : 'deepseek',
    model: index % 2 ? '' : `model-${index % 13}`,
    mode: (['single', 'batch', 'image'] as const)[index % 3],
    segmentCount: index % 3 ? 1 : 3,
    sourceChars: 100 + index,
    source: index % 3 ? 'network' : 'cache',
    cachedSegments: index % 3 ? 0 : 3,
    routes: index % 3 === 2 ? ['google', 'bing'] : [],
    outcome: index % 5 ? 'success' : 'error',
    errorKind: index % 5 ? undefined : 'network',
}));

function buildModelFixtureSnapshot(events: readonly StoredModelUsageEvent[], filter: {range: 'today' | '7d' | '30d'; serviceId?: string; model?: string}) {
    const hourly = new Map<string, PackedModelUsageHourlyRollup>();
    const daily = new Map<string, PackedModelUsageDailyRollup>();
    for (const event of events) {
        const h = localHourMinuteKey(event.startedAt);
        const hId = `${h}:${event.serviceId}:${event.model}`;
        let hRow = hourly.get(hId);
        if (!hRow) {
            hRow = {h, s: event.serviceId, m: event.model, v: createEmptyUsageTuple()};
            hourly.set(hId, hRow);
        }
        foldModelUsageEventIntoTuple(hRow.v, event);

        const d = localDayKey(event.startedAt);
        const dId = `${d}:${event.serviceId}:${event.model}`;
        let dRow = daily.get(dId);
        if (!dRow) {
            dRow = {d, s: event.serviceId, m: event.model, v: createEmptyUsageTuple()};
            daily.set(dId, dRow);
        }
        foldModelUsageEventIntoTuple(dRow.v, event);
    }
    return buildModelUsageSnapshot({
        rollups: filter.range === 'today' ? [...hourly.values()] : [...daily.values()],
        filter,
        now: dashboardNow,
        earliestTimestamp: events.length ? events[events.length - 1].startedAt : null,
        logTotalCount: events.length,
    });
}

function buildStatsFixtureSnapshot(
    events: readonly StoredTranslationRequestEvent[],
    filter: {range: 'today' | '7d' | '30d'; serviceId?: string; model?: string},
    includeRoutes = true,
) {
    const hourly = new Map<string, {row: PackedTranslationStatsHourlyRollup; errors: SparseErrorKindMap}>();
    const daily = new Map<string, {row: PackedTranslationStatsDailyRollup; errors: SparseErrorKindMap}>();
    for (const event of events) {
        const h = localHourMinuteKey(event.startedAt);
        const hId = `${h}:${event.serviceId}:${event.model}`;
        let hEntry = hourly.get(hId);
        if (!hEntry) {
            hEntry = {row: {h, s: event.serviceId, m: event.model, v: createEmptyStatsTuple()}, errors: {}};
            hourly.set(hId, hEntry);
        }
        foldTranslationEventIntoTuple(hEntry.row.v, hEntry.errors, event);
        hEntry.row.e = finalizeSparseErrorMap(hEntry.errors);

        const d = localDayKey(event.startedAt);
        const dId = `${d}:${event.serviceId}:${event.model}`;
        let dEntry = daily.get(dId);
        if (!dEntry) {
            dEntry = {row: {d, s: event.serviceId, m: event.model, v: createEmptyStatsTuple()}, errors: {}};
            daily.set(dId, dEntry);
        }
        foldTranslationEventIntoTuple(dEntry.row.v, dEntry.errors, event);
        dEntry.row.e = finalizeSparseErrorMap(dEntry.errors);
    }

    const routeNames = includeRoutes && events.length ? ['google', 'bing', 'fixture-unknown'] : [];
    const routeRollups: Array<PackedTranslationRouteHourlyRollup | PackedTranslationRouteDailyRollup> = routeNames.map((route, index) => {
        const v = createEmptyRouteTuple();
        foldRouteAttemptIntoTuple(v, {route, outcome: 'success', durationMs: 200 + index * 100, chars: 100});
        return filter.range === 'today'
            ? {h: localHourMinuteKey(dashboardNow), s: 'freeTranslation', r: route, v}
            : {d: localDayKey(dashboardNow), s: 'freeTranslation', r: route, v};
    });

    return buildTranslationStatsSnapshot({
        rollups: filter.range === 'today' ? [...hourly.values()].map((item) => item.row) : [...daily.values()].map((item) => item.row),
        routeRollups,
        filter,
        now: dashboardNow,
        earliestTimestamp: events.length ? events[events.length - 1].startedAt : null,
        logTotalCount: events.length,
    });
}

function emptySnapshot(kind: 'model' | 'stats') {
    return kind === 'model'
        ? buildModelFixtureSnapshot([], {range: '7d'})
        : buildStatsFixtureSnapshot([], {range: '7d'}, false);
}

async function answerDashboard(kind: 'model' | 'stats', answered: Set<object>, empty = false) {
    for (let round = 0; round < 4; round += 1) {
        for (const request of messages.filter((item) => !answered.has(item) && ['query', 'list'].includes(item.message.action))) {
            answered.add(request);
            if (request.message.action === 'query') {
                const filter = request.message.filter ?? {range: '7d'};
                const data = kind === 'model'
                    ? buildModelFixtureSnapshot(empty ? [] : modelEvents, filter)
                    : buildStatsFixtureSnapshot(empty ? [] : statsEvents, filter, !empty);
                request.resolve({success: true, data});
            } else {
                const source = kind === 'model' ? modelEvents : statsEvents;
                const {offset = 0, limit = 20} = request.message.query;
                request.resolve({
                    success: true,
                    data: {
                        updatedAt: dashboardNow,
                        filter: request.message.query.filter,
                        items: empty ? [] : source.slice(offset, offset + limit),
                        offset,
                        totalCount: empty ? 0 : source.length,
                        nextCursor: null,
                    },
                });
            }
        }
        await settle();
    }
}

async function inputDashboard(label: string, value: string) {
    const input = document.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
    expect(input, label).toBeTruthy();
    input.value = value;
    input.dispatchEvent(new window.Event('input', {bubbles: true}));
    await settle();
}

async function clickDashboard(selector: string) {
    const node = document.querySelector(selector);
    expect(node, selector).toBeTruthy();
    expect(node!.hasAttribute('disabled')).toBe(false);
    node!.dispatchEvent(new window.Event('click', {bubbles: true, cancelable: true}));
    await settle();
}

async function keyDashboard(selector: string, eventKey: string, shiftKey = false) {
    const node = document.querySelector(selector);
    expect(node, selector).toBeTruthy();
    const event = new window.Event('keydown', {bubbles: true, cancelable: true});
    Object.defineProperties(event, {key: {value: eventKey}, shiftKey: {value: shiftKey}});
    node!.dispatchEvent(event);
    await settle();
    return event;
}

beforeEach(async () => {
    app = undefined;
    messages = [];
    attributes = new Map();
    listeners = new Set();
    subscriptions = new Set();
    const settings = {
        hasAttribute: (name: string) => attributes.has(name),
        setAttribute: (name: string, value: string) => attributes.set(name, value),
        removeAttribute: (name: string) => attributes.delete(name),
    };
    vi.stubGlobal('document', {
        visibilityState: 'visible',
        querySelector: () => settings,
        addEventListener: (_name: string, listener: unknown) => listeners.add(listener),
        removeEventListener: (_name: string, listener: unknown) => listeners.delete(listener),
    });
    Object.assign(globalThis, {
        [key]: {
            sendMessage: (message: Record<string, any>) => new Promise((resolve) => messages.push({message, resolve})),
            subscribeConfig: (listener: unknown) => {
                subscriptions.add(listener);
                return () => subscriptions.delete(listener);
            },
        },
    });
});

afterEach(async () => {
    app?.unmount();
    delete (globalThis as any)[key];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('Model 用量真实 setup 的固定数字规则', () => {
    it('100 次速度与秒/分钟展示只构造三套规则，格式值仍逐次更新', async () => {
        await mount('model', false);
        const constructors = vi.spyOn(Intl, 'NumberFormat');
        const speed = new NativeNumberFormat('zh-CN', {maximumFractionDigits: 2});
        const second = new NativeNumberFormat('zh-CN', {style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 2});
        const minute = new NativeNumberFormat('zh-CN', {style: 'unit', unit: 'minute', unitDisplay: 'short', maximumFractionDigits: 2});
        for (let index = 0; index < 100; index += 1) {
            expect(state.formatSpeed(index + 0.125)).toBe(speed.format(index + 0.125));
            expect(state.formatDuration(1_000 + index)).toBe(second.format(1 + index / 1_000));
            expect(state.formatDuration(60_000)).toBe(`${minute.format(1)} ${second.format(0)}`);
        }
        expect(constructors).toHaveBeenCalledTimes(3);
        expect(messages).toEqual([]);
    });

    it('八种界面语言切换与返回保留异常值、负零和单位阈值，规则按语言复用', async () => {
        await mount('model', false);
        const constructors = vi.spyOn(Intl, 'NumberFormat');
        const locales = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'];
        for (const locale of locales) {
            state.language = locale;
            const speed = new NativeNumberFormat(locale, {maximumFractionDigits: 2});
            const second = new NativeNumberFormat(locale, {style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 2});
            const minute = new NativeNumberFormat(locale, {style: 'unit', unit: 'minute', unitDisplay: 'short', maximumFractionDigits: 2});
            for (const value of [null, undefined, NaN, Infinity, -Infinity]) expect(state.formatSpeed(value)).toBe('—');
            for (const value of [-123.45, -0, 0, 1.005, 1e12]) expect(state.formatSpeed(value)).toBe(speed.format(value));
            for (const value of [null, undefined, NaN, Infinity, -Infinity, -1]) expect(state.formatDuration(value)).toBe('—');
            expect(state.formatDuration(-0)).toBe('0 ms');
            expect(state.formatDuration(0)).toBe('0 ms');
            expect(state.formatDuration(999)).toBe('999 ms');
            expect(state.formatDuration(1_000)).toBe(second.format(1));
            expect(state.formatDuration(59_999.5)).toBe(second.format(59.9995));
            expect(state.formatDuration(60_000)).toBe(`${minute.format(1)} ${second.format(0)}`);
            expect(state.formatDuration(123_456_789)).toBe(`${minute.format(2057)} ${second.format(37)}`);
        }
        expect(constructors).toHaveBeenCalledTimes(24);
        constructors.mockClear();
        state.language = 'zh-CN';
        state.formatSpeed(12.34);
        state.formatDuration(1_000);
        state.formatDuration(60_000);
        expect(constructors).not.toHaveBeenCalled();
    });
});

describe.each(['model', 'stats'] as const)('%s 统计面板真实组件生命周期', (kind) => {
    it('卸载后迟到的清除成功不得查询、写状态或解除新弹窗的背景禁用', async () => {
        await mount(kind);
        state.openResetDialog();
        const pending = kind === 'model' ? state.resetUsage() : state.resetStats();
        const reset = messages.find((item) => item.message.action === 'reset')!;
        expect(reset).toBeDefined();
        app!.unmount();
        app = undefined;
        attributes.set('inert', 'new-dialog');
        reset.resolve({success: true, data: {cleared: true}});
        await settle();
        for (const item of messages) if (item !== reset) item.resolve({success: true, data: emptySnapshot(kind)});
        await pending;
        expect(messages.filter((item) => item.message.action === 'query')).toHaveLength(1);
        expect(attributes.get('inert')).toBe('new-dialog');
        expect(state.resetMessage).toBe('');
        expect(listeners.size).toBe(0);
        expect(subscriptions.size).toBe(0);
    });

    it('卸载后迟到的清除失败不得修改组件错误状态', async () => {
        await mount(kind);
        state.openResetDialog();
        const pending = kind === 'model' ? state.resetUsage() : state.resetStats();
        app!.unmount();
        app = undefined;
        messages.find((item) => item.message.action === 'reset')!.resolve({success: false, error: 'late-reset-error'});
        await pending;
        expect(state.resetError).toBe('');
    });

    it('未打开弹窗的隐藏面板卸载时不得解除已有背景禁用', async () => {
        attributes.set('inert', 'other-dialog');
        await mount(kind, false);
        app!.unmount();
        app = undefined;
        expect(messages).toEqual([]);
        expect(attributes.get('inert')).toBe('other-dialog');
    });

    it('关闭弹窗保留原有 inert，自己设置的 inert 在重复锁定与卸载时保持幂等并释放', async () => {
        await mount(kind);
        attributes.set('inert', 'preexisting');
        state.openResetDialog();
        state.closeResetDialog();
        expect(attributes.get('inert')).toBe('preexisting');
        attributes.delete('inert');
        state.openResetDialog();
        state.backgroundInert.lock();
        expect(attributes.has('inert')).toBe(true);
        app!.unmount();
        app = undefined;
        expect(attributes.has('inert')).toBe(false);
    });

    it('卸载后不再发送快照或请求列表查询', async () => {
        await mount(kind);
        messages[0].resolve({success: true, data: emptySnapshot(kind)});
        await settle();
        app!.unmount();
        app = undefined;
        const snapshotPromise = state.loadSnapshot();
        await settle();
        for (const item of messages.slice(1)) item.resolve({success: true, data: emptySnapshot(kind)});
        await snapshotPromise;
        const pagePromise = state.loadRequestPage(0);
        await settle();
        for (const item of messages.slice(1)) item.resolve({success: true, data: {items: [], totalCount: 0, offset: 0}});
        await pagePromise;
        expect(messages).toHaveLength(1);
    });
});

describe.each(['model', 'stats'] as const)('%s cached dashboard deactivation', (kind) => {
    it('closes its confirmation and releases background interaction when navigation hides the cached panel', async () => {
        await mount(kind);
        state.openResetDialog();
        expect(state.resetDialogOpen).toBe(true);
        expect(attributes.has('inert')).toBe(true);
        activeProps.active = false;
        await settle();
        expect(state.resetDialogOpen).toBe(false);
        expect(attributes.has('inert')).toBe(false);
        state.openResetDialog();
        expect(state.resetDialogOpen).toBe(false);
        await (kind === 'model' ? state.resetUsage() : state.resetStats());
        expect(messages.filter((item) => item.message.action === 'reset')).toHaveLength(0);
    });

    it.each(['success', 'failure'] as const)('does not apply an old clear %s to a reopened panel or its new confirmation', async (outcome) => {
        await mount(kind);
        state.openResetDialog();
        const oldReset = kind === 'model' ? state.resetUsage() : state.resetStats();
        const pending = messages.find((item) => item.message.action === 'reset')!;
        activeProps.active = false;
        await settle();
        activeProps.active = true;
        await settle();
        state.openResetDialog();
        const queryCount = messages.filter((item) => item.message.action === 'query').length;
        pending.resolve(outcome === 'success' ? {success: true, data: {cleared: true}} : {success: false, error: 'obsolete reset failure'});
        await settle();
        for (const item of messages.filter((item) => item.message.action === 'query')) {
            item.resolve({success: true, data: emptySnapshot(kind)});
        }
        await oldReset;
        await settle();
        expect(messages.filter((item) => item.message.action === 'query')).toHaveLength(queryCount);
        expect(state.resetDialogOpen).toBe(true);
        expect(attributes.has('inert')).toBe(true);
        expect(state.resetError).toBe('');
        expect(state.resetMessage).toBe('');
        expect(state.resetting).toBe(false);
    });
});

describe.each(['model', 'stats'] as const)('%s dashboard real DOM controls and lazy log', (kind) => {
    it('loads summary with 1 query (no eager list IPC), expands log lazily, filters, and handles reset dialog', async () => {
        await mount(kind, true, true);
        const answered = new Set<object>();
        await answerDashboard(kind, answered);
        // 首次进入只发 1 次 query，请求明细默认折叠不提前拉取
        expect(messages.filter((item) => item.message.action === 'query')).toHaveLength(1);
        expect(messages.filter((item) => item.message.action === 'list')).toHaveLength(0);
        expect(document.querySelectorAll('tbody tr').length).toBeGreaterThan(0);
        expect(document.body.textContent).toContain('65');
        // 信息性提示收纳在图标 tooltip 中，不渲染占行告警横幅或通栏异常原因卡
        expect(document.querySelector('.fr-stats-banner--warning')).toBeNull();
        expect(document.querySelector('.stats-failures-card')).toBeNull();
        if (kind === 'model') {
            const coverageHint = document.querySelector('[data-testid="usage-coverage-hint"]');
            expect(coverageHint?.classList.contains('fr-stats-hint-trigger--warning')).toBe(true);
            expect(coverageHint?.getAttribute('aria-label')).toContain('modelUsage.coverage.title');
            expect(document.querySelector('[data-testid="usage-breakdown-hint"]')).toBeTruthy();
        } else {
            const failureHint = document.querySelector('[data-testid="stats-failure-reasons-hint"]');
            expect(failureHint?.classList.contains('fr-stats-hint-trigger--danger')).toBe(true);
            expect(failureHint?.getAttribute('aria-label')).toContain('translationStats.failures.title');
            expect(document.querySelector('[data-testid="stats-services-hint"]')).toBeTruthy();
        }

        // 展开请求明细后才按需请求 list
        await clickDashboard('.fr-stats-disclosure-trigger');
        await answerDashboard(kind, answered);
        expect(messages.filter((item) => item.message.action === 'list')).toHaveLength(1);

        // 切换时间范围与服务筛选
        await clickDashboard('[data-range-index="0"]');
        await answerDashboard(kind, answered);
        expect(messages.filter((item) => item.message.action === 'query').at(-1)?.message.filter.range).toBe('today');

        const serviceInputLabel = kind === 'stats' ? 'translationStats.filter.service' : 'modelUsage.filter.service';
        await inputDashboard(serviceInputLabel, 'deepseek');
        await answerDashboard(kind, answered);
        expect(messages.filter((item) => item.message.action === 'query').at(-1)?.message.filter.serviceId).toBe('deepseek');

        // 打开并取消清除弹窗
        await clickDashboard('.fr-stats-btn--quiet');
        expect(state.resetDialogOpen).toBe(true);
        expect(document.querySelector('[role="alertdialog"]')).toBeTruthy();
        expect(document.querySelector('.settings-app')!.hasAttribute('inert')).toBe(true);
        await clickDashboard('.fr-stats-dialog-actions button:first-child');
        expect(document.querySelector('[role="alertdialog"]')).toBeNull();
        expect(document.querySelector('.settings-app')!.hasAttribute('inert')).toBe(false);
    });

    it('supports keyboard range selection, lazy log paging, chart navigation and breakdown click filter', async () => {
        await mount(kind, true, true);
        const answered = new Set<object>();
        await answerDashboard(kind, answered);

        const irrelevant = await keyDashboard('[data-range-index="0"]', 'a');
        expect(irrelevant.defaultPrevented).toBe(false);
        for (const navKey of ['End', 'Home', 'ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown']) {
            const event = await keyDashboard('[data-range-index="0"]', navKey);
            expect(event.defaultPrevented).toBe(true);
            await answerDashboard(kind, answered);
            expect(document.activeElement?.getAttribute('role')).toBe('radio');
        }

        // 展开明细后翻页与跳页
        await clickDashboard('.fr-stats-disclosure-trigger');
        await answerDashboard(kind, answered);
        await clickDashboard('.fr-stats-pagination > button:last-of-type');
        await answerDashboard(kind, answered);
        expect(messages.filter((item) => item.message.action === 'list').at(-1)?.message.query.offset).toBe(20);

        const jump = document.querySelector('input[aria-label="common.pagination.jump"]') as HTMLInputElement;
        jump.value = '3';
        jump.dispatchEvent(new window.Event('input', {bubbles: true}));
        await settle();
        jump.closest('form')!.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}));
        await settle();
        await answerDashboard(kind, answered);
        expect(messages.filter((item) => item.message.action === 'list').at(-1)?.message.query.offset).toBe(40);

        // 点击服务/模型行联动筛选再取消
        await clickDashboard('.fr-stats-table--clickable tbody tr');
        await answerDashboard(kind, answered);
        expect(messages.filter((item) => item.message.action === 'query').at(-1)?.message.filter.serviceId).toBeTruthy();
        await clickDashboard('.fr-stats-table--clickable tbody tr');
        await answerDashboard(kind, answered);
        expect(messages.filter((item) => item.message.action === 'query').at(-1)?.message.filter.serviceId).toBeUndefined();

        // 趋势柱图键盘导航
        await clickDashboard('.fr-stats-chart-bar');
        (document.querySelector('.fr-stats-chart-bar') as HTMLElement).focus();
        await settle();
        for (const navKey of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
            expect((await keyDashboard('.fr-stats-chart-bar', navKey)).defaultPrevented).toBe(true);
            expect(document.activeElement?.classList.contains('fr-stats-chart-bar')).toBe(true);
        }
    });

    it('keeps focus inside confirmation, traps Tab during busy reset, and blocks stale dialog events', async () => {
        await mount(kind, true, true);
        const answered = new Set<object>();
        await answerDashboard(kind, answered);

        await clickDashboard('.fr-stats-btn--quiet');
        const oldDialog = document.querySelector('[role="alertdialog"]')!;
        const [oldCancel, oldConfirm] = [...oldDialog.querySelectorAll('button')];
        expect(document.activeElement).toBe(oldCancel);

        await keyDashboard('[role="alertdialog"]', 'Tab', true);
        expect(document.activeElement).toBe(oldConfirm);
        await keyDashboard('[role="alertdialog"]', 'Tab');
        expect(document.activeElement).toBe(oldCancel);

        // 切走再切回后重开确认框，旧节点事件不得影响新会话
        activeProps.active = false;
        await settle();
        expect(oldDialog.isConnected).toBe(false);
        activeProps.active = true;
        await settle();
        await answerDashboard(kind, answered);

        await clickDashboard('.fr-stats-btn--quiet');
        const currentDialog = document.querySelector('[role="alertdialog"]')!;
        expect(currentDialog).not.toBe(oldDialog);
        oldConfirm.dispatchEvent(new window.Event('click', {bubbles: true, cancelable: true}));
        await settle();
        expect(messages.filter((item) => item.message.action === 'reset')).toHaveLength(0);

        // 确认清除并在清除中验证 Tab 保持焦点不外泄
        await clickDashboard('.fr-stats-btn--danger');
        expect([...currentDialog.querySelectorAll('button')].every((button) => button.hasAttribute('disabled'))).toBe(true);
        expect((await keyDashboard('[role="alertdialog"]', 'Tab')).defaultPrevented).toBe(true);

        messages.find((item) => item.message.action === 'reset')!.resolve({success: true, data: {cleared: true}});
        await settle();
        await answerDashboard(kind, answered, true);
        expect(document.querySelector('[role="alertdialog"]')).toBeNull();
        expect(document.querySelector('.settings-app')!.hasAttribute('inert')).toBe(false);
    });

    it('applies visibility refresh cooldown and allows immediate manual refresh', async () => {
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(10_000);
        await mount(kind, true, true);
        const answered = new Set<object>();
        await answerDashboard(kind, answered);
        const initialQueries = messages.filter((item) => item.message.action === 'query').length;

        // 冷却期内 visibilitychange 不触发重复查询
        nowSpy.mockReturnValue(12_000);
        document.dispatchEvent(new window.Event('visibilitychange'));
        await settle();
        expect(messages.filter((item) => item.message.action === 'query')).toHaveLength(initialQueries);

        // 超过 4 秒冷却后自动刷新
        nowSpy.mockReturnValue(15_000);
        document.dispatchEvent(new window.Event('visibilitychange'));
        await settle();
        expect(messages.filter((item) => item.message.action === 'query')).toHaveLength(initialQueries + 1);
        await answerDashboard(kind, answered);
    });

    it('renders query failure with working retry and updates custom/composite labels safely', async () => {
        await mount(kind, true, true);
        const answered = new Set<object>([messages[0]]);
        messages[0].resolve({success: false, error: 'controlled query failure'});
        await settle();
        expect(document.querySelector('[role="alert"]')?.textContent).toContain('controlled query failure');

        const provider = {id: 'custom:dashboard', name: 'Research provider', endpoint: 'https://provider.example.test/v1', models: ['fixture-model']};
        const composite = {id: 'composite:dashboard', name: 'Research pool', strategy: 'sequential', services: ['deepseek']};
        for (const listener of subscriptions) {
            (listener as Function)({customOpenAIProviders: [provider], compositeTranslationProviders: [composite]});
        }
        provider.name = 'Mutated after notification';
        composite.name = 'Mutated pool';

        await clickDashboard('[role="alert"] button');
        const retryReq = messages.at(-1)!;
        answered.add(retryReq);
        const customData = kind === 'model'
            ? buildModelFixtureSnapshot(modelEvents.map((event) => ({...event, serviceId: provider.id})), {range: '7d'})
            : buildStatsFixtureSnapshot(statsEvents.map((event, index) => ({...event, serviceId: index % 2 ? provider.id : composite.id})), {range: '7d'});
        retryReq.resolve({success: true, data: customData});
        await settle();

        expect(document.querySelector('option[value="custom:dashboard"]')?.textContent).toBe('Research provider');
        expect(document.body.textContent).not.toContain('Mutated after notification');
        if (kind === 'stats') {
            expect(document.querySelector('option[value="composite:dashboard"]')?.textContent).toBe('Research pool');
        }
    });
});

describe('stats shared primitives and subcomponents direct behavior verification', () => {
    it('mounts all shared stats primitives and feature subcomponents directly and verifies interactive outputs', async () => {
        const renderer = createDashboardDomRenderer();
        const statsSnap = buildStatsFixtureSnapshot(statsEvents, {range: '7d'}, true);
        const modelSnap = buildModelFixtureSnapshot(modelEvents, {range: '7d'});
        const events = {range: '', metric: '', selectedBar: '', disclosed: false, closed: false, confirmed: false, selectedService: '', selectedModel: '', page: -1};

        app = renderer.createApp({
            setup: () => () => runtime.h('div', [
                runtime.h(StatsInfoHint, {content: 'Metric formula', label: 'Formula'}),
                runtime.h(StatsKpiCard, {label: 'Requests', value: '65', icon: 'activity', meter: 0.95, hint: 'Total'}),
                runtime.h(StatsToolbar, {
                    range: '7d',
                    rangeOptions: [{value: 'today', label: 'Today'}, {value: '7d', label: '7d'}],
                    rangeLabel: 'Range',
                    filtersAriaLabel: 'Filters',
                    infoLabel: 'Info',
                    refreshLabel: 'Refresh',
                    refreshingLabel: 'Updating',
                    resetLabel: 'Clear',
                    loading: false,
                    'onUpdate:range': (v: string) => { events.range = v; },
                }),
                runtime.h(StatsTrendChart, {
                    title: 'Trend',
                    metrics: [{value: 'requests', label: 'Requests'}, {value: 'chars', label: 'Chars'}],
                    metric: 'requests',
                    bars: [{key: 'b1', label: '10/23', height: 80, ariaLabel: 'Bar 1', segments: [{key: 'ok', tone: 'brand', share: 1}]}],
                    activeKey: 'b1',
                    'onUpdate:metric': (v: string) => { events.metric = v; },
                    onSelect: (k: string) => { events.selectedBar = k; },
                }),
                runtime.h(StatsDisclosureCard, {
                    open: false,
                    title: 'Logs',
                    headingId: 'direct-log-h',
                    panelId: 'direct-log-p',
                    expandLabel: 'Expand',
                    collapseLabel: 'Collapse',
                    'onUpdate:open': (v: boolean) => { events.disclosed = v; },
                }),
                runtime.h(StatsResetDialog, {
                    open: true,
                    active: true,
                    title: 'Reset?',
                    description: 'Confirm',
                    cancelLabel: 'Cancel',
                    confirmLabel: 'Confirm',
                    busyLabel: 'Clearing',
                    titleId: 'direct-r-t',
                    descriptionId: 'direct-r-d',
                    sessionRevision: 1,
                    onClose: () => { events.closed = true; },
                    onConfirm: () => { events.confirmed = true; },
                }),
                runtime.h(TranslationServiceTable, {
                    services: statsSnap.services,
                    routes: statsSnap.routes,
                    showRoutes: true,
                    activeFilter: statsSnap.filter,
                    serviceLabel: (id: string) => id,
                    routeLabel: (id: string) => id,
                    onSelect: (row: any) => { events.selectedService = row.serviceId; },
                }),
                runtime.h(TranslationRequestLog, {
                    items: statsEvents.slice(0, 5),
                    total: 65,
                    offset: 0,
                    pageSize: 20,
                    range: {start: 1, end: 5, pageIndex: 0, pageCount: 4},
                    source: '',
                    outcome: '',
                    sort: 'recent',
                    loading: false,
                    disabled: false,
                    error: '',
                    serviceLabel: (id: string) => id,
                    routeSummary: (routes: readonly string[]) => routes.join(','),
                    onPage: (offset: number) => { events.page = offset; },
                }),
                runtime.h(ModelTokenComposition, {
                    summary: modelSnap.summary,
                    composition: buildUsageComposition(modelSnap.summary),
                    formatToken: (v: number) => String(v),
                    tokenExactTitle: (v: number) => String(v),
                    formatRate: (v: number | null) => v === null ? '—' : `${Math.round(v * 100)}%`,
                    formatNumber: (v: number) => String(v),
                }),
                runtime.h(ModelBreakdownList, {
                    items: modelSnap.breakdown,
                    activeFilter: modelSnap.filter,
                    serviceLabel: (id: string) => id,
                    modelLabel: (m: string) => m,
                    formatToken: (v: number) => String(v),
                    tokenExactTitle: (v: number) => String(v),
                    formatRate: (v: number | null) => v === null ? '—' : `${Math.round(v * 100)}%`,
                    formatNumber: (v: number) => String(v),
                    formatSpeed: (v: number | null) => v === null ? '—' : String(v),
                    formatDuration: (v: number | null) => v === null ? '—' : `${v} ms`,
                    onSelect: (row: any) => { events.selectedModel = row.model; },
                }),
                runtime.h(ModelRequestLog, {
                    items: modelEvents.slice(0, 5),
                    total: 65,
                    pageSize: 20,
                    range: {start: 1, end: 5, pageIndex: 0, pageCount: 4},
                    purpose: '',
                    outcome: '',
                    cacheStatus: '',
                    loading: false,
                    disabled: false,
                    error: '',
                    serviceLabel: (id: string) => id,
                    modelLabel: (m: string) => m,
                    formatToken: (v: number) => String(v),
                    tokenExactTitle: (v: number) => String(v),
                    formatNumber: (v: number) => String(v),
                    formatDuration: (v: number | null) => v === null ? '—' : `${v} ms`,
                    formatSpeed: (v: number | null) => v === null ? '—' : String(v),
                }),
            ]),
        });
        app.provide(runtime.ssrContextKey, {modules: new Set<string>()});
        app.config.warnHandler = () => undefined;
        app.mount(document.querySelector('#dashboard')!);
        await settle();

        expect(document.querySelector('.fr-stats-kpi-value')?.textContent).toContain('65');
        expect(document.querySelector('.usage-composition-card')).toBeTruthy();
        await clickDashboard('[data-range-index="0"]');
        expect(events.range).toBe('today');
        await clickDashboard('.fr-stats-chart-bar');
        expect(events.selectedBar).toBe('b1');
        await clickDashboard('.fr-stats-disclosure-trigger');
        expect(events.disclosed).toBe(true);
        await clickDashboard('.fr-stats-dialog-actions button:first-child');
        expect(events.closed).toBe(true);
        await clickDashboard('.fr-stats-btn--danger');
        expect(events.confirmed).toBe(true);
        const clickableRows = document.querySelectorAll('.fr-stats-table--clickable tbody tr');
        expect(clickableRows.length).toBeGreaterThan(1);
        clickableRows[0].dispatchEvent(new window.Event('click', {bubbles: true}));
        await settle();
        expect(events.selectedService).toBeTruthy();
    });
});
