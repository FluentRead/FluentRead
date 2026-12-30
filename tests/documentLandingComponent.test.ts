import {createRenderer, defineComponent, h, nextTick, ref, type App} from 'vue';
import {afterEach, describe, expect, it, vi} from 'vitest';

const uiState = vi.hoisted(() => ({language: null as any}));

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {sendMessage: vi.fn(), getURL: (path: string) => `chrome-extension://landing/${path}`},
        tabs: {create: vi.fn()},
        extension: {inIncognitoContext: false},
    },
}));

vi.mock('@/src/services/config/store', async () => {
    const {Config: ConfigModel} = await import('@/src/core/config/model');
    return {
        config: new ConfigModel(),
        configReady: Promise.resolve(),
        getConfigRevision: () => 0,
        subscribeConfig: () => () => {},
        requestConfigPatch: async () => {},
    };
});

vi.mock('@/src/ui/i18n', () => ({
    configureUiI18nRuntimePorts: vi.fn(),
    createUiI18nPlugin: (options: unknown) => options,
    useUiI18n: () => ({
        language: (uiState.language ??= ref('zh-CN')),
        t: (key: string, values?: Record<string, unknown>) => values ? `${key}:${JSON.stringify(values)}` : key,
        translateLegacy: (text: string) => text,
    }),
}));

vi.mock('@/src/app/document-translation/components/DocumentConfigPopover.vue', () => {
    const comp = defineComponent({
        name: 'DocumentConfigPopover',
        props: ['open', 'labels'],
        emits: [
            'close',
            'update:from',
            'update:to',
            'update:service',
            'update:model-selection',
            'update:translate-images',
            'open-global-settings',
        ],
        setup(props, {emit, slots}) {
            return () => h('div', {'data-testid': 'stub-config-popover', 'data-open': String(props.open)}, [
                h('button', {'data-emit': 'close', onClick: () => emit('close')}, 'close'),
                h('button', {'data-emit': 'from', onClick: () => emit('update:from', 'en')}, 'from'),
                h('button', {'data-emit': 'to', onClick: () => emit('update:to', 'ja')}, 'to'),
                h('button', {'data-emit': 'service', onClick: () => emit('update:service', 'openai')}, 'service'),
                h('button', {'data-emit': 'model', onClick: () => emit('update:model-selection', 'gpt-5')}, 'model'),
                h('button', {'data-emit': 'images', onClick: () => emit('update:translate-images', true)}, 'images'),
                h('button', {'data-emit': 'global', onClick: () => emit('open-global-settings')}, 'global'),
                slots.glossary?.(),
            ]);
        },
    });
    return {__esModule: true, __v_isVNode: false, default: comp};
});

vi.mock('@/src/ui/components/GlossaryLibrarySelect.vue', () => ({
    default: defineComponent({
        name: 'GlossaryLibrarySelect',
        props: ['modelValue', 'libraries', 'enabled', 'unsupported', 'disabled'],
        emits: ['update:modelValue'],
        setup(_props, {emit}) {
            return () => h('button', {
                'data-testid': 'stub-glossary',
                onClick: () => emit('update:modelValue', ['lib-1']),
            }, 'glossary');
        },
    }),
}));

import {
    Config,
    DOCUMENT_QUICK_SAMPLES,
    loadBilingualArchive,
    loadWorkspaceApi,
    type DocumentHistorySummary,
} from '@/src/app/document-translation';
import DocumentLanding, {type DocumentLandingHistoryItem} from '@/src/app/document-translation/DocumentLanding.vue';

interface HostNode {
    type: string;
    props: Record<string, any>;
    children: HostNode[];
    parent?: HostNode;
    text: string;
    closest?: (selector: string) => HostNode | null;
}

function createNode(type: string): HostNode {
    const node: HostNode = {type, props: {}, children: [], text: ''};
    node.closest = () => null;
    return node;
}

const renderer = createRenderer<HostNode, HostNode>({
    createElement: createNode,
    createText: text => ({...createNode('#text'), text}),
    createComment: text => ({...createNode('#comment'), text}),
    setText: (node, text) => { node.text = text; },
    setElementText: (node, text) => { node.text = text; node.children = []; },
    parentNode: node => node.parent ?? null,
    nextSibling: node => {
        const list = node.parent?.children ?? [];
        const index = list.indexOf(node);
        return index >= 0 ? list[index + 1] ?? null : null;
    },
    insert: (child, parent, anchor) => {
        child.parent = parent;
        const idx = anchor ? parent.children.indexOf(anchor) : -1;
        if (idx >= 0) parent.children.splice(idx, 0, child);
        else parent.children.push(child);
    },
    remove: child => {
        if (!child.parent) return;
        const idx = child.parent.children.indexOf(child);
        if (idx >= 0) child.parent.children.splice(idx, 1);
        child.parent = undefined;
    },
    patchProp: (node, key, _prev, next) => { node.props[key] = next; },
});

const walk = (root: HostNode): HostNode[] => [root, ...root.children.flatMap(walk)];
const find = (root: HostNode, pred: (n: HostNode) => boolean) => walk(root).find(pred);
const textOf = (node: HostNode): string => node.type === '#comment' ? '' : (node.text || '') + node.children.map(textOf).join('');
const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
        await nextTick();
        await Promise.resolve();
    }
};

function makeSummary(id: string, name: string, updatedAt: number, format = 'pdf'): DocumentHistorySummary {
    return {id, name, format, size: 128, total: 10, completed: 4, updatedAt};
}

function makeItem(
    id: string,
    name: string,
    updatedAt: number,
    percent = 40,
    tone = 'progress',
    overrides: Partial<{format: string; progressBadge: string; detailLine: string}> = {},
): DocumentLandingHistoryItem {
    const format = overrides.format ?? 'pdf';
    return {
        entry: makeSummary(id, name, updatedAt, format),
        formatLabel: format.toUpperCase(),
        formatTone: format === 'pdf' ? 'coral' : 'teal',
        progress: {percent, tone},
        progressBadge: overrides.progressBadge ?? (tone === 'ocr' ? 'OCR' : tone === 'complete' ? '100%' : tone === 'progress' ? `${percent}%` : ''),
        detailLine: overrides.detailLine ?? 'detail',
    };
}

function baseProps(overrides: Record<string, unknown> = {}) {
    const config = new Config();
    config.on = true;
    config.glossaryEnabled = false;
    config.glossaryLibraries = [];
    return {
        config,
        hydrated: true,
        queueBusy: false,
        openingFile: false,
        downloadingPdf: false,
        importProgress: '',
        importRatio: 0,
        importError: '',
        errorMessage: '',
        pasteNotice: '',
        onlinePdfUrl: '',
        sizeLimitText: '50 MB max',
        presetStatus: 'ready' as const,
        serviceDisplay: 'Google',
        languageDisplay: 'Auto → 中文',
        presetTooltip: 'Google',
        followDefaultLabel: 'Follow default',
        unavailableServiceLabel: '',
        serviceUnavailable: false,
        documentUsesModel: false,
        modelSelection: '',
        defaultModelLabel: 'default',
        sourceOptions: [{value: 'auto', label: 'Auto'}],
        targetOptions: [{value: 'zh-Hans', label: '中文'}],
        serviceOptions: [{value: 'google', label: 'Google'}],
        modelOptions: [],
        isCustomOpenAIProvider: false,
        documentSupportsGlossary: true,
        credentialWarning: '',
        configSaveError: '',
        historyEntries: [] as DocumentHistorySummary[],
        visibleHistoryItems: [] as DocumentLandingHistoryItem[],
        historyQuery: '',
        historyLoading: false,
        historyError: '',
        historyMutationPending: false,
        ...overrides,
    };
}

const apps: App<HostNode>[] = [];

function mountLanding(props: Record<string, unknown>) {
    const emitted: Array<{event: string; args: unknown[]}> = [];
    const record = (event: string) => (...args: unknown[]) => { emitted.push({event, args}); };
    const root = createNode('root');
    const app = renderer.createApp({
        render: () => h(DocumentLanding, {
            ...props,
            onOpenFilePicker: record('open-file-picker'),
            onDropFiles: record('drop-files'),
            onCancelImport: record('cancel-import'),
            onLoadSample: record('load-sample'),
            'onUpdate:onlinePdfUrl': record('update:onlinePdfUrl'),
            onOpenOnlineUrl: record('open-online-url'),
            'onUpdate:historyQuery': record('update:historyQuery'),
            onOpenHistory: record('open-history'),
            onRemoveHistory: record('remove-history'),
            onClearHistory: record('clear-history'),
            onRefreshHistory: record('refresh-history'),
            onOpenGlobalSettings: record('open-global-settings'),
            onOpenGeneralSettings: record('open-general-settings'),
            'onUpdate:from': record('update:from'),
            'onUpdate:to': record('update:to'),
            'onUpdate:service': record('update:service'),
            'onUpdate:model': record('update:model'),
            'onUpdate:translateImages': record('update:translateImages'),
            'onUpdate:glossaryIds': record('update:glossaryIds'),
        } as any),
    });
    app.mount(root);
    apps.push(app);
    return {root, emitted};
}

afterEach(() => {
    while (apps.length) apps.pop()!.unmount();
    vi.restoreAllMocks();
});

describe('document-translation index lazy loaders and DocumentLanding component', () => {
    it('loads lazy workspaceApi and bilingual-archive modules through index.ts', async () => {
        const [archiveApi, workspaceApi] = await Promise.all([loadBilingualArchive(), loadWorkspaceApi()]);
        expect(typeof archiveApi.exportDocumentBilingualArchive).toBe('function');
        expect(typeof archiveApi.restoreDocumentFromBilingualArchive).toBe('function');
        expect(typeof workspaceApi.parseDocumentFile).toBe('function');
        expect(typeof workspaceApi.fetchOnlinePdf).toBe('function');
    });

    it('covers header states, config popover lazy mount and every emitted event including glossary slot', async () => {
        const unhydrated = mountLanding(baseProps({hydrated: false}));
        await flush();
        expect(find(unhydrated.root, n => n.props['data-testid'] === 'landing-preset-button')).toBeUndefined();
        expect(find(unhydrated.root, n => n.props['data-testid'] === 'document-translation-paused')).toBeUndefined();

        const pausedConfig = new Config();
        pausedConfig.on = false;
        const paused = mountLanding(baseProps({config: pausedConfig, presetStatus: 'paused'}));
        await flush();
        expect(find(paused.root, n => n.props['data-testid'] === 'document-translation-paused')).toBeTruthy();
        find(paused.root, n => n.props.class === 'doc-landing-alert-link')!.props.onClick();
        expect(paused.emitted).toContainEqual({event: 'open-general-settings', args: []});

        const warningConfig = new Config();
        warningConfig.on = true;
        warningConfig.glossaryEnabled = true;
        warningConfig.glossaryLibraries = [{id: 'lib-1', name: 'Terms', entries: []} as any];
        const warned = mountLanding(baseProps({
            config: warningConfig,
            presetStatus: 'warning',
            credentialWarning: 'Missing key',
        }));
        await flush();
        expect(find(warned.root, n => n.props['data-testid'] === 'landing-credential-warning')).toBeTruthy();
        find(warned.root, n => n.props.class === 'doc-landing-alert-link')!.props.onClick();
        expect(warned.emitted).toContainEqual({event: 'open-global-settings', args: []});

        // Open popover via alert button (first mount), then toggle closed & re-open via preset pill
        find(warned.root, n => n.props.class === 'doc-landing-alert-btn')!.props.onClick();
        await vi.dynamicImportSettled();
        await flush();
        expect(find(warned.root, n => n.props['data-testid'] === 'stub-config-popover')?.props['data-open']).toBe('true');

        find(warned.root, n => n.props['data-testid'] === 'landing-preset-button')!.props.onClick();
        await flush();
        expect(find(warned.root, n => n.props['data-testid'] === 'stub-config-popover')?.props['data-open']).toBe('false');

        // Re-open via alert button when already mounted (covers false branch of configPopoverMounted guard)
        find(warned.root, n => n.props.class === 'doc-landing-alert-btn')!.props.onClick();
        await flush();
        expect(find(warned.root, n => n.props['data-testid'] === 'stub-config-popover')?.props['data-open']).toBe('true');

        const popover = find(warned.root, n => n.props['data-testid'] === 'stub-config-popover')!;
        for (const emitName of ['from', 'to', 'service', 'model', 'images', 'global', 'close']) {
            find(popover, n => n.props['data-emit'] === emitName)!.props.onClick();
        }
        find(popover, n => n.props['data-testid'] === 'stub-glossary')!.props.onClick();
        await flush();
        expect(warned.emitted.map(e => e.event)).toEqual([
            'open-global-settings',
            'update:from',
            'update:to',
            'update:service',
            'update:model',
            'update:translateImages',
            'open-global-settings',
            'update:glossaryIds',
        ]);

        // Also cover popover lazy mount directly via preset pill (first branch in toggleConfigPopover)
        const freshConfig = new Config();
        freshConfig.on = true;
        freshConfig.glossaryEnabled = false;
        freshConfig.glossaryLibraries = [{id: 'lib-2', name: 'Lib2', entries: []} as any];
        const fresh = mountLanding(baseProps({config: freshConfig, documentSupportsGlossary: false}));
        await flush();
        find(fresh.root, n => n.props['data-testid'] === 'landing-preset-button')!.props.onClick();
        await vi.dynamicImportSettled();
        await flush();
        expect(find(fresh.root, n => n.props['data-testid'] === 'stub-glossary')).toBeTruthy();
    });

    it('covers dropzone clicks, keys, drag/drop, busy importing bars, cancel, samples, url bar, and notices', async () => {
        const {root, emitted} = mountLanding(baseProps({
            onlinePdfUrl: 'https://example.test/a.pdf',
            pasteNotice: 'Pasted text',
            importError: 'Import failed',
            errorMessage: 'Fallback error',
        }));
        await flush();

        const drop = find(root, n => String(n.props.class).includes('doc-landing-drop'))!;
        drop.props.onClick({target: {closest: () => null}});
        drop.props.onClick({target: {closest: () => ({})}});
        drop.props.onClick({target: null});
        const invoke = (fn: unknown, ev: unknown) => {
            for (const handler of Array.isArray(fn) ? fn : [fn]) {
                if (typeof handler === 'function') handler(ev);
            }
        };
        const nestedTarget = {};
        const dropTarget = {};
        let nestedPrevented = false;
        invoke(drop.props.onKeydown, {key: 'Enter', target: nestedTarget, currentTarget: dropTarget, preventDefault() { nestedPrevented = true; }});
        expect(nestedPrevented).toBe(false);
        invoke(drop.props.onKeydown, {key: ' ', target: dropTarget, currentTarget: dropTarget, preventDefault() {}});
        invoke(drop.props.onKeydown, {key: 'Enter', preventDefault() {}});
        invoke(drop.props.onKeydown, {key: ' '});
        expect(walk(root).filter(n => n.props.class === 'doc-landing-chip').map(textOf)).toEqual([
            'PDF',
            'EPUB',
            'Office',
            'Markdown',
            'document.landing.chipSubtitles',
            'document.landing.chipSnapshot',
        ]);
        const studio = find(root, n => String(n.props.class).includes('doc-landing-studio'))!;
        drop.props.onDragover({preventDefault() {}});
        await flush();
        expect(String(drop.props.class)).toContain('is-dragging');
        expect(String(studio.props.class)).toContain('is-dragging');
        drop.props.onDragleave({preventDefault() {}, currentTarget: {contains: () => true}, relatedTarget: {}});
        await flush();
        expect(String(drop.props.class)).toContain('is-dragging');
        drop.props.onDragleave({preventDefault() {}, currentTarget: {contains: () => false}, relatedTarget: {}});
        await flush();
        expect(String(drop.props.class)).not.toContain('is-dragging');
        drop.props.onDragover({preventDefault() {}});
        await flush();
        drop.props.onDragleave({preventDefault() {}});
        await flush();
        expect(String(drop.props.class)).not.toContain('is-dragging');
        expect(String(studio.props.class)).not.toContain('is-dragging');

        const originalNav = globalThis.navigator;
        Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'}});
        const macLanding = mountLanding(baseProps());
        await flush();
        expect(textOf(find(macLanding.root, n => n.props.class === 'doc-landing-kbd')!)).toBe('⌘V');
        Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {userAgent: ''}});
        const emptyUaLanding = mountLanding(baseProps());
        await flush();
        expect(textOf(find(emptyUaLanding.root, n => n.props.class === 'doc-landing-kbd')!)).toBe('Ctrl+V');
        Object.defineProperty(globalThis, 'navigator', {configurable: true, value: originalNav});

        const droppedFile = {name: 'note.txt'} as File;
        drop.props.onDrop({preventDefault() {}, dataTransfer: {files: [droppedFile]}});
        drop.props.onDrop({preventDefault() {}});

        find(root, n => String(n.props.class ?? '').split(/\s+/).includes('doc-landing-cta'))!.props.onClick({stopPropagation() {}});

        // Samples wrapper stopPropagation + open -> pick -> close
        find(root, n => n.props.class === 'doc-landing-samples')!.props.onClick({stopPropagation() {}});
        const sampleToggle = find(root, n => n.props['data-testid'] === 'landing-sample-toggle')!;
        sampleToggle.props.onClick();
        await flush();
        expect(textOf(sampleToggle)).toContain('document.landing.closeSample');
        const sampleBtn = find(root, n => n.props.class === 'doc-landing-sample-btn')!;
        sampleBtn.props.onClick();
        expect(emitted).toContainEqual({event: 'load-sample', args: [DOCUMENT_QUICK_SAMPLES[0]]});
        sampleToggle.props.onClick();
        await flush();
        expect(textOf(sampleToggle)).toContain('document.landing.trySample');

        // URL input & submit
        const urlInput = find(root, n => n.props.id === 'online-pdf-url')!;
        urlInput.props.onInput({target: {value: 'https://example.test/b.pdf'}});
        find(root, n => n.props.class === 'doc-landing-url-bar')!.props.onSubmit({preventDefault() {}});

        expect(textOf(find(root, n => n.props.class === 'doc-landing-paste-status')!)).toBe('Pasted text');
        expect(textOf(find(root, n => n.props.class === 'doc-landing-error')!)).toBe('Import failed');
        expect(emitted.filter(e => e.event === 'open-file-picker')).toHaveLength(6);
        expect(emitted.filter(e => e.event === 'drop-files')).toEqual([
            {event: 'drop-files', args: [[droppedFile]]},
            {event: 'drop-files', args: [[]]},
        ]);
        expect(emitted).toContainEqual({event: 'update:onlinePdfUrl', args: ['https://example.test/b.pdf']});
        expect(emitted).toContainEqual({event: 'open-online-url', args: []});

        // Busy importing indeterminate & determinate + queueBusy click/keydown guard + errorMessage fallback + empty glossary branch
        const busyIndet = mountLanding(baseProps({
            queueBusy: true,
            openingFile: true,
            importRatio: 0,
            importProgress: '',
            errorMessage: 'Secondary error',
        }));
        await flush();
        find(busyIndet.root, n => n.props['data-testid'] === 'landing-preset-button')!.props.onClick();
        await vi.dynamicImportSettled();
        await flush();
        expect(find(busyIndet.root, n => n.props['data-testid'] === 'stub-glossary')).toBeUndefined();
        const busyDrop = find(busyIndet.root, n => String(n.props.class).includes('doc-landing-drop'))!;
        busyDrop.props.onClick({target: {closest: () => null}});
        invoke(busyDrop.props.onKeydown, {key: 'Enter', preventDefault() {}});
        expect(busyIndet.emitted).toEqual([]);
        expect(find(busyIndet.root, n => n.props.role === 'progressbar')!.props['aria-valuenow']).toBe(0);
        expect(find(busyIndet.root, n => n.props.class === 'doc-landing-progress-bar')!.props.style).toBeUndefined();
        expect(textOf(find(busyIndet.root, n => n.props.class === 'doc-landing-error')!)).toBe('Secondary error');
        find(busyIndet.root, n => n.props.class === 'doc-landing-cancel')!.props.onClick({stopPropagation() {}});
        expect(busyIndet.emitted).toContainEqual({event: 'cancel-import', args: []});

        const busyDet = mountLanding(baseProps({
            downloadingPdf: true,
            importRatio: 0.5,
            importProgress: 'Downloading 50%',
        }));
        await flush();
        expect(textOf(find(busyDet.root, n => n.props.class === 'doc-landing-drop-caption')!)).toBe('Downloading 50%');
        expect(find(busyDet.root, n => n.props.role === 'progressbar')!.props['aria-valuenow']).toBe(50);
        expect(find(busyDet.root, n => n.props.class === 'doc-landing-progress-bar')!.props.style).toEqual({transform: 'scaleX(0.5)'});
    });

    it('covers history loading, error retry, empty, search/no-match/clear, list actions, progress bar, and all relative time buckets', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 26, 12, 0, 0));
        const now = Date.now();

        const empty = mountLanding(baseProps());
        await flush();
        expect(find(empty.root, n => n.props.class === 'doc-landing-library-empty')).toBeTruthy();

        const loadingAndError = mountLanding(baseProps({historyLoading: true, historyError: 'document.historyLoadFailed'}));
        await flush();
        expect(find(loadingAndError.root, n => n.props.class === 'doc-landing-library-state')).toBeTruthy();
        find(find(loadingAndError.root, n => n.props['data-testid'] === 'document-history-list-error')!, n => n.type === 'button')!.props.onClick();
        expect(loadingAndError.emitted).toContainEqual({event: 'refresh-history', args: []});

        const mutatingError = mountLanding(baseProps({historyLoading: false, historyMutationPending: true, historyError: 'document.historyLoadFailed'}));
        await flush();
        expect(find(find(mutatingError.root, n => n.props['data-testid'] === 'document-history-list-error')!, n => n.type === 'button')!.props.disabled).toBe(true);

        const entries = [
            makeSummary('1', 'now.pdf', now - 10_000),
            makeSummary('2', 'mins.pdf', now - 5 * 60_000),
            makeSummary('3', 'hrs.pdf', now - 3 * 3_600_000),
            makeSummary('4', 'days.pdf', now - 4 * 86_400_000),
            makeSummary('5', 'old.pdf', now - 45 * 86_400_000),
        ];

        const noMatch = mountLanding(baseProps({historyEntries: entries, visibleHistoryItems: [], historyQuery: 'zzz'}));
        await flush();
        find(noMatch.root, n => n.props['data-testid'] === 'landing-history-search')!.props.onInput({target: {value: 'abc'}});
        find(noMatch.root, n => n.props.class === 'doc-landing-library-search-clear')!.props.onClick();
        find(find(noMatch.root, n => n.props.class === 'doc-landing-library-empty')!, n => n.type === 'button')!.props.onClick();
        find(noMatch.root, n => n.props.class === 'doc-landing-library-clear')!.props.onClick();
        expect(noMatch.emitted).toEqual([
            {event: 'update:historyQuery', args: ['abc']},
            {event: 'update:historyQuery', args: ['']},
            {event: 'update:historyQuery', args: ['']},
            {event: 'clear-history', args: []},
        ]);

        const items = [
            makeItem('1', 'now.pdf', now - 10_000, 45, 'progress', {format: 'pdf', detailLine: '4 / 10 · 128 KB'}),
            makeItem('2', 'done.epub', now - 5 * 60_000, 100, 'complete', {format: 'epub', detailLine: 'Done · 256 KB'}),
            makeItem('3', 'scan.pdf', now - 3 * 3_600_000, 0, 'ocr', {format: 'pdf', detailLine: 'OCR pending'}),
            makeItem('4', 'subs.srt', now - 4 * 86_400_000, 0, 'idle', {format: 'srt', progressBadge: '', detailLine: ''}),
            makeItem('5', 'old.pdf', now - 45 * 86_400_000, 100, 'progress', {format: 'pdf', progressBadge: '', detailLine: 'Archived'}),
        ];
        const populated = mountLanding(baseProps({historyEntries: entries, visibleHistoryItems: items}));
        await flush();
        const times = walk(populated.root).filter(n => n.props.class === 'doc-landing-history-time').map(textOf);
        expect(times[0]).toBe('document.landing.justNow');
        expect(times[1]).toContain('document.landing.minutesAgo');
        expect(times[2]).toContain('document.landing.hoursAgo');
        expect(times[3]).toContain('document.landing.daysAgo');
        expect(times[4].length).toBeGreaterThan(0);

        const bars = walk(populated.root).filter(n => n.props.class === 'doc-landing-history-progress');
        expect(bars).toHaveLength(2);
        expect(bars[0].children[0].props.class).toBe('is-progress');
        expect(bars[1].children[0].props.class).toBe('is-complete');
        expect(walk(populated.root).filter(n => String(n.props.class).includes('doc-landing-history-status')).map(textOf)).toEqual([
            '45%',
            '100%',
            'OCR',
        ]);
        expect(walk(populated.root).filter(n => n.props.class === 'doc-landing-history-detail').map(textOf)).toEqual([
            '4 / 10 · 128 KB',
            'Done · 256 KB',
            'OCR pending',
            'Archived',
        ]);

        // Filter pills: pdf / ebook / other / all + empty match reset
        expect(find(populated.root, n => n.props['data-testid'] === 'landing-history-filters')).toBeTruthy();
        find(populated.root, n => n.props['data-testid'] === 'landing-history-filter-pdf')!.props.onClick();
        await flush();
        expect(walk(populated.root).filter(n => n.props.class === 'doc-landing-history-title').map(textOf)).toEqual(['now.pdf', 'scan.pdf', 'old.pdf']);
        find(populated.root, n => n.props['data-testid'] === 'landing-history-filter-ebook')!.props.onClick();
        await flush();
        expect(walk(populated.root).filter(n => n.props.class === 'doc-landing-history-title').map(textOf)).toEqual(['done.epub']);
        find(populated.root, n => n.props['data-testid'] === 'landing-history-filter-other')!.props.onClick();
        await flush();
        expect(walk(populated.root).filter(n => n.props.class === 'doc-landing-history-title').map(textOf)).toEqual(['subs.srt']);
        find(populated.root, n => n.props['data-testid'] === 'landing-history-filter-all')!.props.onClick();
        await flush();
        expect(walk(populated.root).filter(n => n.props.class === 'doc-landing-history-title')).toHaveLength(5);

        // Single entry hides filter pills
        const single = mountLanding(baseProps({historyEntries: [entries[0]], visibleHistoryItems: [items[0]]}));
        await flush();
        expect(find(single.root, n => n.props['data-testid'] === 'landing-history-filters')).toBeUndefined();

        find(populated.root, n => n.props.class === 'doc-landing-history-open')!.props.onClick();
        find(populated.root, n => n.props.class === 'doc-landing-history-remove')!.props.onClick();
        expect(populated.emitted).toEqual([
            {event: 'open-history', args: [items[0].entry]},
            {event: 'remove-history', args: [items[0].entry]},
        ]);
    });
});
