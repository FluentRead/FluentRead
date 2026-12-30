import {parseHTML} from 'linkedom';
import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {
    buildAreaPath,
    buildDonutArcs,
    buildMonotoneSplinePath,
    buildNiceTicks,
    computeClampedTooltipLeftPercent,
    parseMetricNumber,
} from '@/src/ui/components/stats/chartGeometry';
import type {StatsDonutSlice} from '@/src/ui/components/stats/StatsDonutChart.vue';
import type {StatsTrendBarItem, StatsTrendViewMode} from '@/src/ui/components/stats/StatsTrendChart.vue';

vi.mock('@/src/ui/components/UiIcon.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/ui/components/stats/StatsInfoHint.vue', () => ({default: {render: () => null}}));
vi.mock('@/src/ui/i18n', async () => {
    const {ref} = await import('vue');
    return {
        useUiI18n: () => ({
            language: ref('en-US'),
            t: (key: string) => key,
            translateLegacy: (text: string) => text,
        }),
    };
});

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let vueMod: typeof import('vue');
let StatsDonutChart: typeof import('@/src/ui/components/stats/StatsDonutChart.vue').default;
let StatsTrendChart: typeof import('@/src/ui/components/stats/StatsTrendChart.vue').default;
let StatsKpiCard: typeof import('@/src/ui/components/stats/StatsKpiCard.vue').default;

beforeAll(async () => {
    const {window: domWindow} = parseHTML('<!doctype html><html><body></body></html>');
    for (const [k, v] of Object.entries({
        window: domWindow,
        document: domWindow.document,
        Element: domWindow.Element,
        HTMLElement: domWindow.HTMLElement,
        SVGElement: domWindow.SVGElement,
        Node: domWindow.Node,
        Event: domWindow.Event,
        Document: domWindow.Document,
        ShadowRoot: domWindow.ShadowRoot,
    })) {
        savedGlobals.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
        Object.defineProperty(globalThis, k, {configurable: true, writable: true, value: v});
    }
    vueMod = await import('vue');
    StatsDonutChart = (await import('@/src/ui/components/stats/StatsDonutChart.vue')).default;
    StatsTrendChart = (await import('@/src/ui/components/stats/StatsTrendChart.vue')).default;
    StatsKpiCard = (await import('@/src/ui/components/stats/StatsKpiCard.vue')).default;
});

afterAll(() => {
    for (const [key, desc] of savedGlobals) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else Reflect.deleteProperty(globalThis, key);
    }
    savedGlobals.clear();
});

afterEach(() => {
    vi.restoreAllMocks();
});

function mountComponent<T extends Record<string, unknown>>(component: object, initialProps: T) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const props = vueMod.reactive({...initialProps}) as T;
    const app = vueMod.createApp({
        render: () => vueMod.h(component, props),
    });
    app.mount(host);
    return {
        host,
        props,
        unmount: () => {
            app.unmount();
            host.remove();
        },
    };
}

function dispatchKey(target: Element, key: string): KeyboardEvent {
    const event = new window.Event('keydown', {bubbles: true, cancelable: true}) as unknown as KeyboardEvent;
    Object.defineProperty(event, 'key', {value: key});
    target.dispatchEvent(event);
    return event;
}

describe('src/ui/components/stats/chartGeometry.ts', () => {
    it('builds monotone spline and closed area paths across empty, single, pair, flat, steep, and reversing series', () => {
        expect(buildMonotoneSplinePath([])).toBe('');
        expect(buildAreaPath([], 100)).toBe('');

        expect(buildMonotoneSplinePath([{x: 10, y: 20}])).toBe('M 10 20');
        expect(buildAreaPath([{x: 10, y: 20}], 100)).toBe('M 10 20 L 10 100 Z');

        expect(buildMonotoneSplinePath([{x: 0, y: 50}, {x: 100, y: 10}])).toBe('M 0 50 L 100 10');
        expect(buildAreaPath([{x: 0, y: 50}, {x: 100, y: 10}], 120)).toBe('M 0 50 L 100 10 L 100 120 L 0 120 Z');

        // Reversing slopes (local peak + flat segment + duplicate x)
        const complex = [
            {x: 0, y: 80},
            {x: 20, y: 20},
            {x: 40, y: 20},
            {x: 60, y: 90},
            {x: 60, y: 40},
            {x: 80, y: 10},
        ];
        const path = buildMonotoneSplinePath(complex);
        expect(path.startsWith('M 0 80 C ')).toBe(true);
        expect(path).toContain('80 10');

        // Extreme monotonic jump triggers Fritsch-Carlson tangent clamping (alpha^2 + beta^2 > 9)
        const steep = [
            {x: 0, y: 100},
            {x: 10, y: 99},
            {x: 20, y: 0},
            {x: 30, y: 0},
            {x: 40, y: -1},
        ];
        const steepPath = buildMonotoneSplinePath(steep);
        expect(steepPath.startsWith('M 0 100 C ')).toBe(true);

        // Zero-producing negative rounding normalizes -0 to 0
        expect(buildMonotoneSplinePath([{x: -0.0001, y: 0}])).toBe('M 0 0');
    });

    it('generates clean ascending nice ticks across all normalized step buckets and invalid inputs', () => {
        expect(buildNiceTicks(0)).toEqual([0]);
        expect(buildNiceTicks(-5)).toEqual([0]);
        expect(buildNiceTicks(Number.NaN)).toEqual([0]);

        expect(buildNiceTicks(4, 4)).toEqual([0, 1, 2, 3, 4]); // normalized = 1
        expect(buildNiceTicks(7, 4)).toEqual([0, 2, 4, 6, 8]); // normalized = 1.75 -> 2
        expect(buildNiceTicks(9.5, 4)).toEqual([0, 2.5, 5, 7.5, 10]); // normalized = 2.375 -> 2.5
        expect(buildNiceTicks(18, 4)).toEqual([0, 5, 10, 15, 20]); // normalized = 4.5 -> 5
        expect(buildNiceTicks(35, 4)).toEqual([0, 10, 20, 30, 40]); // normalized = 8.75 -> 10
        expect(buildNiceTicks(12, 0)).toEqual([0, 20]); // safeCount clamped to 1
    });

    it('computes donut arc descriptors safely for invalid, single, multi, and tiny slices', () => {
        expect(buildDonutArcs([], {radius: 50})).toEqual([]);
        expect(buildDonutArcs([{key: 'a', value: 10}], {radius: 0})).toEqual([]);
        expect(buildDonutArcs([{key: 'a', value: 0}, {key: 'b', value: Number.NaN}], {radius: 50})).toEqual([]);

        const single = buildDonutArcs([{key: 'only', value: 42, color: 'var(--brand)'}], {radius: 50, gapPx: 6});
        expect(single).toHaveLength(1);
        expect(single[0]).toMatchObject({
            key: 'only',
            value: 42,
            share: 1,
            dashOffset: 0,
            tone: 'brand',
            color: 'var(--brand)',
        });
        expect(single[0].length).toBeCloseTo(2 * Math.PI * 50, 1);

        const multi = buildDonutArcs([
            {key: 's1', value: 99, tone: 'indigo'},
            {key: 's2', value: 1, tone: 'teal'},
            {key: 'ignored', value: -5},
        ], {radius: 50, gapPx: 4, minArcPx: 3});
        expect(multi).toHaveLength(2);
        expect(multi[0].dashOffset).toBe(0);
        expect(multi[0].tone).toBe('indigo');
        expect(multi[1].tone).toBe('teal');
        expect(multi[1].dashOffset).toBeLessThan(0);
        expect(multi[1].length).toBeGreaterThanOrEqual(3);
    });

    it('clamps tooltip horizontal percentages safely inside card edges', () => {
        expect(computeClampedTooltipLeftPercent(0, 0)).toBe(50);
        expect(computeClampedTooltipLeftPercent(0, 1)).toBe(50);
        expect(computeClampedTooltipLeftPercent(0, 10, 14)).toBe(14);
        expect(computeClampedTooltipLeftPercent(9, 10, 14)).toBe(86);
        expect(computeClampedTooltipLeftPercent(4, 10, 14)).toBe(45);
        expect(computeClampedTooltipLeftPercent(5, 10)).toBe(55);
    });

    it('parses formatted metric numbers and returns null for placeholders', () => {
        expect(parseMetricNumber('')).toBeNull();
        expect(parseMetricNumber('—')).toBeNull();
        expect(parseMetricNumber('N/A')).toBeNull();
        expect(parseMetricNumber('1,234.5 ms')).toBe(1234.5);
        expect(parseMetricNumber('-42%')).toBe(-42);
        expect(parseMetricNumber('9'.repeat(400))).toBeNull();
    });
});

describe('src/ui/components/stats/StatsDonutChart.vue', () => {
    const slices: StatsDonutSlice[] = [
        {key: 'alpha', label: 'Alpha', value: 60, tone: 'brand'},
        {key: 'beta', label: 'Beta', value: 25, tone: 'indigo'},
        {key: 'gamma', label: 'Gamma', value: 10, tone: 'teal'},
        {key: 'delta', label: 'Delta', value: 3, tone: 'amber'},
        {key: 'epsilon', label: 'Epsilon', value: 2, tone: 'neutral'},
        {key: 'zeta', label: 'Zeta', value: 1, color: 'var(--muted)', formattedValue: '1 item', ariaLabel: 'Zeta custom aria'},
    ];

    it('renders arcs, synced legend, center ticker, hover emphasis, and keyboard navigation', async () => {
        const selected: string[] = [];
        const updated: string[] = [];
        const mounted = mountComponent(StatsDonutChart, {
            slices,
            onSelect: (key: string) => selected.push(key),
            'onUpdate:activeKey': (key: string) => updated.push(key),
        });
        try {
            const arcs = mounted.host.querySelectorAll('.fr-stats-donut-arc');
            const legendBtns = mounted.host.querySelectorAll('.fr-stats-donut-legend-btn');
            expect(arcs).toHaveLength(6);
            expect(legendBtns).toHaveLength(6);
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('uiCraft.stats.donutTotal');
            expect(mounted.host.querySelector('.fr-stats-donut-center-value')?.textContent).toContain('101');

            // Hover arc updates center label and dims sibling arcs
            arcs[1].dispatchEvent(new window.Event('mouseenter'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('Beta');
            expect(arcs[1].classList.contains('is-active')).toBe(true);
            expect(arcs[0].classList.contains('is-dimmed')).toBe(true);

            // Mouseleave resets center readout
            mounted.host.querySelector('.fr-stats-donut-stage')!.dispatchEvent(new window.Event('mouseleave'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('uiCraft.stats.donutTotal');

            // Click arc & legend button emit select + update:activeKey
            arcs[0].dispatchEvent(new window.Event('click'));
            legendBtns[2].dispatchEvent(new window.Event('click'));
            expect(selected).toEqual(['alpha', 'gamma']);
            expect(updated).toEqual(['alpha', 'gamma']);

            // Focus / blur on arc and legend
            arcs[3].dispatchEvent(new window.Event('focus'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('Delta');
            arcs[3].dispatchEvent(new window.Event('blur'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('uiCraft.stats.donutTotal');

            legendBtns[0].dispatchEvent(new window.Event('mouseenter'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('Alpha');
            legendBtns[0].dispatchEvent(new window.Event('mouseleave'));
            legendBtns[1].dispatchEvent(new window.Event('focus'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('Beta');
            legendBtns[1].dispatchEvent(new window.Event('blur'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('uiCraft.stats.donutTotal');

            // Keyboard navigation on arcs: ArrowRight, ArrowLeft, Home, End, Enter, Space, unrelated key
            const focusSpies = [...arcs].map((el) => vi.spyOn(el as HTMLElement, 'focus'));
            dispatchKey(arcs[0], 'ArrowRight');
            expect(focusSpies[1]).toHaveBeenCalledTimes(1);
            dispatchKey(arcs[0], 'ArrowLeft');
            expect(focusSpies[5]).toHaveBeenCalledTimes(1);
            dispatchKey(arcs[2], 'Home');
            expect(focusSpies[0]).toHaveBeenCalledTimes(1);
            dispatchKey(arcs[2], 'End');
            expect(focusSpies[5]).toHaveBeenCalledTimes(2);
            dispatchKey(arcs[4], 'Enter');
            dispatchKey(arcs[1], ' ');
            dispatchKey(arcs[0], 'Escape');
            expect(selected).toEqual(['alpha', 'gamma', 'epsilon', 'beta']);

            // Keyboard navigation on legend buttons
            const legendFocusSpies = [...legendBtns].map((el) => vi.spyOn(el as HTMLElement, 'focus'));
            dispatchKey(legendBtns[0], 'ArrowRight');
            expect(legendFocusSpies[1]).toHaveBeenCalledTimes(1);
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-center-label')?.textContent).toBe('Beta');

            // Explicit props: custom totalLabel, ariaLabel, showLegend=false, formattedValue, activeKey
            Object.assign(mounted.props, {
                totalLabel: 'All requests',
                ariaLabel: 'Custom donut aria',
                showLegend: false,
                activeKey: 'epsilon',
            });
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-legend')).toBeNull();
            expect(mounted.host.querySelector('.fr-stats-donut')?.classList.contains('fr-stats-donut--inline')).toBe(true);
            expect(mounted.host.querySelector('.fr-stats-donut-svg')?.getAttribute('aria-label')).toBe('Custom donut aria');

            // Empty state renders emptyLabel
            Object.assign(mounted.props, {slices: [], emptyLabel: 'No slices'});
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-donut-stage')).toBeNull();
            expect(mounted.host.textContent).toContain('No slices');
        } finally {
            mounted.unmount();
        }
    });
});

describe('src/ui/components/stats/StatsTrendChart.vue & StatsKpiCard.vue', () => {
    const bars: StatsTrendBarItem[] = [
        {key: 'd1', label: '12/28', height: 40, ariaLabel: '12/28 · 4 requests · 120 ms', segments: []},
        {key: 'd2', label: '12/29', height: 100, ariaLabel: '12/29 · 10 requests · 200 ms', segments: []},
        {key: 'd3', label: '12/30', height: 65, ariaLabel: '12/30 · 6 requests · 150 ms', segments: []},
    ];

    it('defaults to bar mode, switches to smooth area-spline mode, shows clamped crosshair tooltip, and handles keyboard nav', async () => {
        const modes: StatsTrendViewMode[] = [];
        const selected: string[] = [];
        const mounted = mountComponent(StatsTrendChart, {
            title: 'Traffic',
            bars: [
                ...bars,
                {key: 'd4', label: '12/31', height: Number.NaN, ariaLabel: ' · ', segments: []},
            ],
            metrics: [{value: 'requests', label: 'Requests'}, {value: 'chars', label: 'Chars'}],
            metric: 'requests',
            barTone: 'teal' as const,
            activeKey: 'd2',
            'onUpdate:mode': (mode: StatsTrendViewMode) => modes.push(mode),
            onSelect: (key: string) => selected.push(key),
        });
        try {
            expect(mounted.host.querySelector('.fr-stats-chart-plot')).toBeTruthy();
            expect(mounted.host.querySelector('.fr-stats-area-svg')).toBeNull();

            // Hover bar shows crosshair & floating glassmorphic tooltip and dims others
            const barButtons = mounted.host.querySelectorAll('.fr-stats-chart-bar');
            barButtons[0].dispatchEvent(new window.Event('mouseenter'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-chart-crosshair')).toBeTruthy();
            const tooltip = mounted.host.querySelector('.fr-stats-chart-tooltip')!;
            expect(tooltip.classList.contains('fr-glass-surface')).toBe(true);
            expect(tooltip.textContent).toContain('12/28');
            expect(tooltip.textContent).toContain('4 requests');
            expect(barButtons[1].classList.contains('is-dimmed')).toBe(true);

            // Switch to Area-Spline mode
            const areaBtn = mounted.host.querySelector('[data-chart-mode="area"]')!;
            areaBtn.dispatchEvent(new window.Event('click'));
            await vueMod.nextTick();
            expect(modes).toEqual(['area']);
            expect(mounted.host.querySelector('.fr-stats-area-svg')).toBeTruthy();
            expect(mounted.host.querySelector('.fr-stats-area-line')?.getAttribute('d')).toContain('C ');
            expect(mounted.host.querySelector('.fr-stats-area-fill')?.getAttribute('d')).toContain('Z');
            expect(mounted.host.querySelector('.fr-stats-area-dot')).toBeTruthy();

            // Mouseleave clears tooltip & crosshair
            mounted.host.querySelector('.fr-stats-chart-stage')!.dispatchEvent(new window.Event('mouseleave'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-chart-tooltip')).toBeNull();
            expect(mounted.host.querySelector('.fr-stats-chart-crosshair')).toBeNull();

            // Area hit button click, hover, focus, blur & keyboard nav work identically
            const hitButtons = mounted.host.querySelectorAll('.fr-stats-area-hit');
            hitButtons[3].dispatchEvent(new window.Event('mouseenter'));
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-chart-tooltip')?.textContent).toContain('12/31');
            hitButtons[1].dispatchEvent(new window.Event('click'));
            hitButtons[2].dispatchEvent(new window.Event('focus'));
            hitButtons[2].dispatchEvent(new window.Event('blur'));
            const hitFocusSpies = [...hitButtons].map((el) => vi.spyOn(el as HTMLElement, 'focus'));
            dispatchKey(hitButtons[0], 'ArrowRight');
            expect(hitFocusSpies[1]).toHaveBeenCalledTimes(1);

            // Switch back to bar mode and verify metric toggle button emits
            const barModeBtn = mounted.host.querySelector('[data-chart-mode="bar"]')!;
            barModeBtn.dispatchEvent(new window.Event('click'));
            await vueMod.nextTick();
            expect(modes).toEqual(['area', 'bar']);
            expect(mounted.host.querySelector('.fr-stats-chart-plot')).toBeTruthy();

            const metricBtns = mounted.host.querySelectorAll('.fr-stats-chart-controls .fr-stats-toggle:not(.fr-stats-mode-toggle) button');
            metricBtns[1].dispatchEvent(new window.Event('click'));

            // Bar tone indigo & explicit area mode
            Object.assign(mounted.props, {barTone: 'indigo', mode: 'area'});
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-stats-area-line')?.getAttribute('stroke')).toBe('var(--fr-stats-indigo)');
            expect(selected).toContain('d1');
            expect(selected).toContain('d2');
        } finally {
            mounted.unmount();
        }
    });

    it('renders StatsKpiCard with FrNumberTicker when numericValue + formatValue are supplied and falls back cleanly otherwise', async () => {
        const mounted = mountComponent(StatsKpiCard, {
            label: 'Requests',
            value: '1,234',
            numericValue: 1234,
            formatValue: (v: number) => Math.round(v).toLocaleString('en-US'),
            icon: 'activity',
        });
        try {
            expect(mounted.host.querySelector('.fr-stats-kpi')?.classList.contains('fr-magic-card')).toBe(true);
            expect(mounted.host.querySelector('.fr-number-ticker')?.textContent).toBe('1,234');

            Object.assign(mounted.props, {numericValue: null, value: '—'});
            await vueMod.nextTick();
            expect(mounted.host.querySelector('.fr-number-ticker')).toBeNull();
            expect(mounted.host.querySelector('.fr-stats-kpi-value')?.textContent).toBe('—');
        } finally {
            mounted.unmount();
        }
    });
});
