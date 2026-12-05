/**
 * @file tests/vocabularySubcomponents.test.ts
 * 文件职责：为学习中心收藏子组件提供真实 SFC 挂载行为测试，验证工具栏防抖、KPI 筛选、复习卡片交互、撤销条展开与卡片按需计算。
 * 主要内容：直接挂载 VocabularyToolbar、VocabularyReviewView、VocabularyRecentDeletions 与 CollectionEntry，覆盖防抖搜索、KPI 胶囊切换、复习评分与完成态、多条撤销展开收起及信息详情按需展开。
 * 模块边界：仅替换最小 DOM、图标/选择器展示与国际化注入边界，挂载真实生产 Vue SFC 并清理所有计时器。
 */
import './helpers/vueDomFixture';
import {parseHTML} from 'linkedom';
import * as Vue from 'vue';
import {afterEach, describe, expect, it, vi} from 'vitest';
import VocabularyToolbar from '@/src/features/vocabulary/ui/VocabularyToolbar.vue';
import VocabularyReviewView from '@/src/features/vocabulary/ui/VocabularyReviewView.vue';
import VocabularyRecentDeletions from '@/src/features/vocabulary/ui/VocabularyRecentDeletions.vue';
import CollectionEntry from '@/src/features/vocabulary/ui/CollectionEntry.vue';
import {UI_I18N_KEY, type UiI18nContext} from '@/src/ui/i18n';
import type {VocabularyEntry, VocabularyUndoTicket} from '@/src/features/vocabulary/learningModel';
import type {VocabularySummary} from '@/src/features/vocabulary/model/vocabularyViewModel';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            getURL: (path: string) => path,
            sendMessage: vi.fn(),
            onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
        },
        storage: {
            local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
        },
    },
}));
vi.mock('@/src/services/config/store', () => ({
    config: {uiLanguage: 'zh-CN'},
    configReady: Promise.resolve(),
    subscribeConfig: () => () => undefined,
}));
vi.mock('element-plus', () => ({
    ElOption: {props: ['value', 'label'], setup: (props: any) => () => Vue.h('option', {value: props.value}, props.label)},
    ElTooltip: {setup: (_: unknown, {slots}: any) => () => slots.default?.()},
}));
vi.mock('@/src/ui/components/UiSelect.vue', () => ({
    default: {
        props: ['modelValue'],
        emits: ['update:modelValue'],
        setup: (props: any, {attrs, slots, emit}: any) => () => Vue.h(
            'select',
            {...attrs, value: props.modelValue, onChange: (event: Event) => emit('update:modelValue', (event.target as HTMLSelectElement).value)},
            slots.default?.(),
        ),
    },
}));
vi.mock('@/src/features/reading-assistant/ui/answer/public', () => ({
    ReadingAnswer: {props: ['text'], setup: (props: any) => () => Vue.h('div', {'data-reading-answer': ''}, props.text)},
}));

const disposers: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

function createTestI18n(): UiI18nContext {
    const language = Vue.ref('zh-CN' as const);
    return {
        language,
        bundleRevision: Vue.ref(0),
        t: (key: string) => key,
        translateLegacy: (text: string) => text,
        setLanguage: async () => true,
        dispose: () => undefined,
    };
}

function mountComponent(component: Vue.Component, props: Record<string, unknown>) {
    const {window, document} = parseHTML('<html><body><div id="app"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    for (const key of ['Node', 'Element', 'HTMLElement', 'SVGElement', 'Event'] as const) {
        vi.stubGlobal(key, window[key]);
    }
    const events = new WeakMap<Element, Map<string, EventListener>>();
    const renderer = Vue.createRenderer<Node, Element>({
        createElement: (tag) => document.createElement(tag),
        createText: (text) => document.createTextNode(text),
        createComment: (text) => document.createComment(text),
        insert: (node, parent, anchor) => parent.insertBefore(node, anchor ?? null),
        remove: (node) => node.parentNode?.removeChild(node),
        setText: (node, value) => { node.nodeValue = value; },
        setElementText: (element, value) => { element.textContent = value; },
        parentNode: (node) => node.parentNode as Element | null,
        nextSibling: (node) => node.nextSibling,
        setScopeId: (element, id) => element.setAttribute(id, ''),
        patchProp(element, key, _old, value) {
            if (/^on[A-Z]/u.test(key)) {
                const name = key.slice(2).toLowerCase();
                let map = events.get(element);
                if (!map) {
                    map = new Map();
                    events.set(element, map);
                }
                const prev = map.get(name);
                if (prev) element.removeEventListener(name, prev);
                if (value) {
                    const handler: EventListener = (event) => {
                        for (const fn of Array.isArray(value) ? value : [value]) fn(event);
                    };
                    map.set(name, handler);
                    element.addEventListener(name, handler);
                }
            } else if (key === 'value') {
                if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT') {
                    Object.defineProperty(element, 'value', {configurable: true, writable: true, value: value ?? ''});
                }
                element.setAttribute('value', String(value ?? ''));
            } else if (key === 'class') {
                element.setAttribute('class', String(value ?? ''));
            } else if (value === null || value === undefined || value === false) {
                element.removeAttribute(key);
            } else {
                element.setAttribute(key, value === true ? '' : String(value));
            }
        },
        insertStaticContent(content, parent, anchor) {
            const container = document.createElement('div');
            container.innerHTML = content;
            const first = container.firstChild!;
            const last = container.lastChild!;
            for (const child of [...container.childNodes]) parent.insertBefore(child, anchor);
            return [first, last];
        },
    });
    const host = document.querySelector('#app')!;
    const reactiveProps = Vue.reactive(props);
    const app = renderer.createApp({
        setup: () => () => Vue.h(component, reactiveProps),
    });
    app.provide(UI_I18N_KEY, createTestI18n());
    app.config.warnHandler = () => undefined;
    app.mount(host);
    disposers.push(() => { app.unmount(); });
    return {
        host,
        window,
        reactiveProps,
        async flush() {
            for (let i = 0; i < 6; i += 1) {
                await Promise.resolve();
                await Vue.nextTick();
            }
        },
    };
}

const sampleEntry: VocabularyEntry = {
    id: 'entry-1',
    identityKey: 'en:ephemeral',
    sourceLanguage: 'en',
    term: 'ephemeral',
    kind: 'expression',
    normalizedTerm: 'ephemeral',
    translations: {'zh-cn': {text: '短暂的', updatedAt: 100}},
    phonetic: '/ɪˈfem.ər.əl/',
    partOfSpeech: 'adj.',
    contexts: [{text: 'Fame is ephemeral.', sourceUrl: 'https://example.org/post', pageTitle: 'Post', capturedAt: 100}],
    createdAt: 100,
    updatedAt: 100,
    lastSeenAt: 100,
    encounterCount: 2,
    masteryLevel: 1,
    status: 'learning',
    nextReviewAt: 100,
    lastReviewedAt: null,
    reviewCount: 0,
    lapseCount: 0,
    schemaVersion: 1,
};

describe('Vocabulary subcomponents real SFC behavior', () => {
    it('VocabularyToolbar debounces search, toggles KPI status pills and emits kind/review actions', async () => {
        vi.useFakeTimers();
        const queries: string[] = [];
        const statuses: string[] = [];
        const kinds: string[] = [];
        const startReview = vi.fn();
        const resetFilters = vi.fn();
        const summary: VocabularySummary = {total: 10, due: 3, learning: 4, familiar: 1, mastered: 2, newCount: 3, words: 7, sentences: 3};

        const mounted = mountComponent(VocabularyToolbar, {
            summary,
            reviewCount: 3,
            filteredCount: 10,
            hasFilteredEntries: true,
            undoCount: 0,
            loading: false,
            actionBusy: false,
            configBusy: false,
            betaEnabled: true,
            reencounterEnabled: false,
            reencounterSupported: true,
            query: '',
            kindFilter: 'all',
            statusFilter: 'all',
            sortOrder: 'recent',
            filtersActive: false,
            'onUpdate:query': (value: string) => queries.push(value),
            'onUpdate:statusFilter': (value: string) => statuses.push(value),
            'onUpdate:kindFilter': (value: string) => kinds.push(value),
            onStartReview: startReview,
            onResetFilters: resetFilters,
        });
        await mounted.flush();

        // Click KPI Due pill -> emits 'due'
        const kpiButtons = mounted.host.querySelectorAll<HTMLButtonElement>('.kpi-pill');
        expect(kpiButtons).toHaveLength(3);
        kpiButtons[1].click();
        expect(statuses).toEqual(['due']);

        // Start review button emits startReview
        mounted.host.querySelector<HTMLButtonElement>('.start-review')!.click();
        expect(startReview).toHaveBeenCalledOnce();

        // Kind segmented radio emits 'sentence'
        const kindRadios = mounted.host.querySelectorAll<HTMLButtonElement>('.kind-segmented [role="radio"]');
        kindRadios[2].click();
        expect(kinds).toEqual(['sentence']);

        // Search input debounces 130ms, while clearing emits immediately
        const input = mounted.host.querySelector<HTMLInputElement>('input[type="search"]')!;
        input.value = 'eph';
        input.dispatchEvent(new mounted.window.Event('input', {bubbles: true}));
        expect(queries).toEqual([]);
        vi.advanceTimersByTime(140);
        expect(queries).toEqual(['eph']);

        input.value = '';
        input.dispatchEvent(new mounted.window.Event('input', {bubbles: true}));
        expect(queries).toEqual(['eph', '']);
    });

    it('VocabularyRecentDeletions renders compact strip and expands/collapses multi-ticket list', async () => {
        const tickets: VocabularyUndoTicket[] = [
            {id: '00000000-0000-4000-8000-000000000001', term: 'ephemeral', createdAt: 2, expiresAt: 100},
            {id: '00000000-0000-4000-8000-000000000002', term: 'ubiquitous', createdAt: 1, expiresAt: 100},
        ];
        const restored: VocabularyUndoTicket[] = [];
        const discarded: VocabularyUndoTicket[] = [];

        const mounted = mountComponent(VocabularyRecentDeletions, {
            tickets,
            busy: false,
            notice: '保留 24 小时',
            summaryText: '最近删除 2 条',
            restoreLabel: '恢复',
            restoreLatestLabel: '恢复最近一条',
            discardLabel: '放弃撤销',
            expandLabel: '查看全部',
            collapseLabel: '收起',
            onRestore: (t: VocabularyUndoTicket) => restored.push(t),
            onDiscard: (t: VocabularyUndoTicket) => discarded.push(t),
        });
        await mounted.flush();

        // Collapsed by default: expanded rows not mounted
        expect(mounted.host.querySelectorAll('.recent-deletion-row')).toHaveLength(0);
        mounted.host.querySelector<HTMLButtonElement>('.recent-deletion-restore')!.click();
        expect(restored.map((t) => t.id)).toEqual([tickets[0].id]);

        // Expand shows all rows & discard works
        mounted.host.querySelector<HTMLButtonElement>('.recent-deletion-toggle')!.click();
        await mounted.flush();
        expect(mounted.host.querySelectorAll('.recent-deletion-row')).toHaveLength(2);
        mounted.host.querySelectorAll<HTMLButtonElement>('.recent-deletion-discard')[1].click();
        expect(discarded.map((t) => t.id)).toEqual([tickets[1].id]);
    });

    it('VocabularyReviewView drives prompt, answer reveal, rating, speak, study and completion state', async () => {
        const reveal = vi.fn();
        const rate = vi.fn();
        const exit = vi.fn();
        const speak = vi.fn();
        const study = vi.fn();
        const drafts: string[] = [];

        const mounted = mountComponent(VocabularyReviewView, {
            current: sampleEntry,
            position: 1,
            total: 2,
            answerVisible: false,
            recallDraft: '',
            stats: {reviewed: 1, good: 1, again: 0},
            actionBusy: false,
            playing: false,
            speechPhase: 'idle',
            displayTranslation: '短暂的',
            statusLabel: '学习中',
            goodIntervalLabel: '3 天后',
            clozeContext: 'Fame is ____.',
            latestContextText: 'Fame is ephemeral.',
            sourceContext: sampleEntry.contexts[0],
            onReveal: reveal,
            onRate: rate,
            onExit: exit,
            onSpeak: speak,
            onStudy: study,
            'onUpdate:recallDraft': (v: string) => drafts.push(v),
        });
        await mounted.flush();

        expect(mounted.host.querySelector('.cloze-context')?.textContent).toBe('Fame is ____.');
        const textarea = mounted.host.querySelector<HTMLTextAreaElement>('.recall-draft')!;
        textarea.value = 'short-lived';
        textarea.dispatchEvent(new mounted.window.Event('input', {bubbles: true}));
        expect(drafts).toEqual(['short-lived']);

        mounted.host.querySelector<HTMLButtonElement>('.reveal-button')!.click();
        expect(reveal).toHaveBeenCalledOnce();

        // Switch to answer visible
        mounted.reactiveProps.answerVisible = true;
        mounted.reactiveProps.recallDraft = 'short-lived';
        await mounted.flush();

        mounted.host.querySelector<HTMLButtonElement>('.vocabulary-speak')!.click();
        expect(speak).toHaveBeenCalledWith(sampleEntry);
        mounted.host.querySelector<HTMLButtonElement>('.study-entry-button')!.click();
        expect(study).toHaveBeenCalledWith(sampleEntry);
        mounted.host.querySelector<HTMLButtonElement>('.review-actions .good')!.click();
        expect(rate).toHaveBeenCalledWith('good');

        // Completion state
        mounted.reactiveProps.current = null;
        await mounted.flush();
        expect(mounted.host.querySelector('.review-complete')?.textContent).toContain('本轮复习完成');
        mounted.host.querySelector<HTMLButtonElement>('.review-complete button')!.click();
        expect(exit).toHaveBeenCalledOnce();
    });

    it('CollectionEntry defers menu DOM and info context computation until explicitly opened', async () => {
        const mounted = mountComponent(CollectionEntry, {
            entry: sampleEntry,
            translation: '短暂的',
            isSentence: false,
            preview: '短暂的',
            statusTone: 'due',
            sourceHost: 'example.org',
            playing: false,
            speechPhase: 'idle',
            busy: false,
            status: '学习中',
            review: '现在可以复习',
        });
        await mounted.flush();

        // Menu and info body are NOT in DOM on initial paint
        expect(mounted.host.querySelector('.entry-menu')).toBeNull();
        expect(mounted.host.querySelector('.entry-info-body')).toBeNull();
        expect(mounted.host.querySelector('.status-badge.is-due')?.textContent).toBe('学习中');
        expect(mounted.host.querySelector('.entry-source-chip')?.textContent).toContain('example.org');

        // Opening menu mounts menu items but still defers info context
        mounted.host.querySelector<HTMLElement>('.entry-more > summary')!.click();
        await mounted.flush();
        expect(mounted.host.querySelector('.entry-menu')).not.toBeNull();
        expect(mounted.host.querySelector('.entry-info-body')).toBeNull();

        // Opening info disclosure computes and renders study context lazily
        mounted.host.querySelector<HTMLElement>('.entry-info > summary')!.click();
        await mounted.flush();
        expect(mounted.host.querySelector('.entry-info-body')?.textContent).toContain('Fame is ephemeral.');
    });
});
