import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {computed, createRenderer, h, nextTick, ref, type App} from 'vue';
import JSZip from 'jszip';
import {Config} from '@/src/core/config/model';
import {customModelString, models} from '@/src/core/config/catalog';
import {parseDocument, type ParsedDocument} from '@/src/features/document-translation/core/document';
import type {CreateDocumentDownloadOptions, DocumentDownload} from '@/src/features/document-translation/services/binary';
import {TranslationRequestError, serializeTranslationError} from '@/src/services/translation/errors';
import DocumentApp from '@/src/app/document-translation/DocumentApp.vue';
import {documentRetryBackoff} from '@/src/app/document-translation/runtime';
import DocumentSegmentEditor from '@/src/app/document-translation/DocumentSegmentEditor.vue';
import PdfSourceEditor from '@/src/app/document-translation/PdfSourceEditor.vue';
const defaultDocumentRetryWaitMs = documentRetryBackoff.maxWaitMs;
const defaultDocumentRetryDurationMs = documentRetryBackoff.maxDurationMs;

// Only external ports are controlled. Both original client SFC templates, the app adapter,
// parsing, segment translator, text export and (unless explicitly delayed) ZIP writer run.
const ports = vi.hoisted(() => ({
    config: undefined as unknown as Config,
    ready: Promise.resolve() as Promise<unknown>,
    observer: undefined as undefined | ((config: Config) => void),
    unsubscribe: vi.fn(), send: vi.fn(), tabs: vi.fn(), single: vi.fn(), batch: vi.fn(),
    download: vi.fn(), archive: vi.fn(),
}));
vi.mock('@/src/features/document-translation/ui/PdfReader.vue', () => ({default: {setup: () => () => h('div')}}));
vi.mock('webextension-polyfill', () => ({default: {
    runtime: {sendMessage: ports.send, getURL: (path: string) => `chrome-extension://document-actions/${path}`},
    tabs: {create: ports.tabs},
}}));
vi.mock('@/src/services/config/store', async () => {
    const {Config} = await import('@/src/core/config/model');
    ports.config = new Config();
    return {
        config: ports.config,
        configReady: {then: (yes: (value: unknown) => unknown, no: (error: unknown) => unknown) => ports.ready.then(yes, no)},
        subscribeConfig: (observer: (config: Config) => void) => {ports.observer = observer; return ports.unsubscribe;},
        requestConfigPatch: (patch: unknown, send: (message: unknown) => Promise<unknown>) => send({patch}),
    };
});
vi.mock('@/src/services/translation/client', async original => ({
    ...await original<typeof import('@/src/services/translation/client')>(),
    translateText: ports.single,
    translateTextBatch: ports.batch,
    translateTextBatchStreaming: async (origins: string[], context: string, options: object, onSegment?: (index: number, text: string) => void) => {
        const result = await ports.batch(origins, context, options);
        if (Array.isArray(result) && onSegment) result.forEach((text, index) => onSegment(index, text));
        return result;
    },
}));
vi.mock('@/src/features/document-translation/services/binary', async () => {
    const actual = await vi.importActual<typeof import('@/src/features/document-translation/services/binary')>('@/src/features/document-translation/services/binary');
    ports.download.mockImplementation(actual.createDocumentDownload);
    return {...actual, createDocumentDownload: ports.download};
});
vi.mock('@/src/features/document-translation/services/archive', async () => {
    const actual = await vi.importActual<typeof import('@/src/features/document-translation/services/archive')>('@/src/features/document-translation/services/archive');
    ports.archive.mockImplementation(actual.generateDocumentArchive);
    return {...actual, generateDocumentArchive: ports.archive};
});
vi.mock('@/src/ui/i18n', () => ({useUiI18n: () => ({
    language: computed(() => ports.config.uiLanguage || 'zh-CN'), translateLegacy: (text: string) => text,
    t: (key: string, values?: Record<string, unknown>) => values ? `${key} ${JSON.stringify(values)}` : key,
})}));
vi.mock('@/src/ui/components/UiSelectLite.vue', () => ({default: {
    props: ['modelValue', 'options', 'multiple', 'disabled', 'placeholder', 'wrapLabel'], emits: ['update:modelValue', 'visibleChange'],
    setup: (props: {modelValue: unknown; options?: Array<{value: unknown; label: string; disabled?: boolean}>; disabled: boolean}, {attrs, emit}: any) => () => h('select', {
        ...attrs, value: props.modelValue, disabled: props.disabled,
        onChange: (event: any) => emit('update:modelValue', event.target.value),
    }, (props.options || []).map(item => h('option', {value: item.value, disabled: item.disabled}, item.label))),
}}));
vi.mock('@/src/ui/components/GlossaryLibrarySelect.vue', () => ({default: {
    props: ['modelValue'], emits: ['update:modelValue'],
    setup: (_props: unknown, {emit}: any) => () => h('button', {
        'aria-label': 'document glossary port', onClick: () => emit('update:modelValue', []),
    }, '停用文档术语'),
}}));

// A host implementing Vue's element/directive/event contract; no setup-state access,
// SFC extraction, replacement business functions, or native browser/App operations.
type Host = EventTarget & {
    tag: string; tagName: string; type: string; props: Record<string, any>; children: Host[];
    parent?: Host; text: string; style: Record<string, unknown>; value: any; checked: boolean;
    files?: File[]; open: boolean; click: ReturnType<typeof vi.fn>; showModal: () => void; close: () => void;
    getAttribute: (name: string) => unknown;
};
function host(tag: string): Host {
    const entry = Object.assign(new EventTarget(), {
        tag, tagName: tag.toUpperCase(), type: '', props: {} as Record<string, any>, children: [] as Host[],
        text: '', style: {}, value: '', checked: false, open: false, click: vi.fn(),
        getAttribute: (name: string) => entry.props[name],
        getRootNode: () => ({activeElement: null}),
        contains: (other: Host) => walk(entry).includes(other),
        showModal: () => {entry.open = true;},
        close: () => {if (entry.open) {entry.open = false; void fire(entry, 'close');}},
    });
    return entry;
}
const renderer = createRenderer<Host, Host>({
    createElement: host, createText: text => Object.assign(host('#text'), {text}),
    createComment: text => Object.assign(host('#comment'), {text}),
    setText: (node, text) => {node.text = text;},
    setElementText: (node, text) => {node.text = text; node.children = [];},
    parentNode: node => node.parent ?? null,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    insert: (node, parent, anchor) => {
        if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
        node.parent = parent;
        const index = anchor ? parent.children.indexOf(anchor) : -1;
        parent.children.splice(index < 0 ? parent.children.length : index, 0, node);
    },
    remove: node => {if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); node.parent = undefined;},
    patchProp: (node, key, _old, value) => {
        node.props[key] = value;
        if (key === 'value' || key === 'checked' || key === 'type' || key === 'open') (node as any)[key] = value;
    },
});
const walk = (node: Host): Host[] => [node, ...node.children.flatMap(walk)];
const textOf = (node: Host): string => node.tag === '#comment' ? '' : node.text + node.children.map(textOf).join('');
let root: Host;
let apps: App[];
let win: EventTarget;
let media: EventTarget & {matches: boolean};
let anchors: Array<{href: string; download: string; click: ReturnType<typeof vi.fn>}>;
let blobs: Blob[];
let revoked: string[];
let cleanups: Array<() => void>;
let actions: Promise<unknown>[];
let browserTimers: Set<ReturnType<typeof setTimeout>>;
const flush = async () => {await vi.dynamicImportSettled(); for (let i = 0; i < 10; i += 1) {await Promise.resolve(); await nextTick();}};
async function fire(node: Host, eventName: string, changes: Record<string, unknown> = {}): Promise<void> {
    Object.assign(node, changes);
    const event = new Event(eventName, {cancelable: true});
    node.dispatchEvent(event);
    const handler = node.props[`on${eventName[0].toUpperCase()}${eventName.slice(1)}`];
    for (const fn of handler ? Array.isArray(handler) ? handler : [handler] : []) {
        const result = fn(event);
        if (result?.then) actions.push(result);
    }
    await flush();
}
function find(predicate: (node: Host) => boolean, within = root): Host {
    const found = walk(within).find(predicate);
    expect(found, `rendered element absent; text: ${textOf(within).slice(0, 1200)}`).toBeTruthy();
    return found!;
}
const labelled = (label: string, within = root) => find(node => node.props['aria-label'] === label, within);
const dialog = (heading: string) => find(node => node.tag === 'dialog' && node.props['aria-labelledby'] === heading);
const button = (label: string, within = root) => find(node => node.tag === 'button' && (textOf(node) === label || node.props['aria-label'] === label), within);
const taskbar = () => find(node => node.props['data-testid'] === 'workspace-topbar' || node.props['aria-label'] === '当前文档与翻译任务');
const translateButton = () => find(node => node.tag === 'button' && node.props['data-testid'] === 'translate-split-primary', taskbar());
const pauseButton = () => find(node => node.tag === 'button' && node.props['data-testid'] === 'translate-split-primary' && textOf(node).startsWith('暂停'), taskbar());
const editor = () => labelled('全量译文校订');
const textarea = (id: number) => find(node => node.tag === 'textarea', find(node => node.props['data-segment-id'] === id, editor()));
const search = () => find(node => node.tag === 'input' && node.type === 'search', editor());
const pendingFilter = () => find(node => node.tag === 'input' && node.type === 'checkbox', editor());
async function openMoreMenu() {
    if (!walk(root).some(node => node.props['data-testid'] === 'workspace-more-menu')) {
        await fire(find(node => node.props['data-testid'] === 'workspace-more-button'), 'click');
    }
}
async function openProofreadEditor() {
    if (!walk(root).some(node => node.props['aria-label'] === '全量译文校订')) {
        await openMoreMenu();
        await fire(find(node => node.props['data-testid'] === 'more-toggle-editor'), 'click');
    }
}
async function openConfigPopover() {
    if (!walk(root).some(node => node.props['data-testid'] === 'document-config-popover')) {
        const pill = walk(root).find(node => node.props['data-testid'] === 'workspace-config-pill' || node.props['data-testid'] === 'landing-preset-button');
        expect(pill, 'config pill absent').toBeTruthy();
        await fire(pill!, 'click');
    }
}
async function openActivityPopover() {
    const pill = walk(root).find(node => node.props['data-testid'] === 'document-activity-pill');
    if (pill && !walk(root).some(node => node.props['data-testid'] === 'document-activity-popover')) {
        await fire(pill, 'click');
    }
}
async function activityText(): Promise<string> {
    await openActivityPopover();
    const pop = walk(root).find(node => node.props['data-testid'] === 'document-activity-popover');
    return textOf(taskbar()) + (pop ? ` ${textOf(pop)}` : '');
}
// Node's Event has a read-only legacy returnValue; the browser BeforeUnloadEvent
// port has a writable one. Preserve the actual consumer assignment and prevention.
const beforeUnload = () => Object.defineProperty(new Event('beforeunload', {cancelable: true}), 'returnValue', {value: undefined, writable: true});
const file = (name: string, content = 'Original text.') => ({name, size: content.length,
    text: async () => content, arrayBuffer: async () => new TextEncoder().encode(content).buffer}) as File;
function deferred<T>(fallback: T) {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no;});
    cleanups.push(() => resolve(fallback));
    return {promise, resolve, reject};
}
function mount(component: any = DocumentApp, props?: Record<string, unknown>) {
    root = host('root');
    const app = renderer.createApp(component, props);
    app.mount(root); apps.push(app);
    return app;
}
async function importFiles(...inputs: File[]) {
    const input = find(node => node.tag === 'input' && node.type === 'file');
    await fire(input, 'change', {files: inputs, value: 'fake-path'});
    expect(input.value).toBe('');
    await vi.waitFor(() => expect(walk(root).some(node => node.tag === 'h1' && textOf(node) === inputs[0].name)).toBe(true));
}
async function edit(id: number, value: string) {
    await openProofreadEditor();
    await fire(textarea(id), 'input', {value});
}
async function selectFile(name: string) {
    await fire(find(node => node.tag === 'button' && String(node.props.class).includes('batch-file') && textOf(node.children[0]) === name), 'click');
}
function broadcast(patch: Partial<Config>) {
    const next = Object.assign(new Config(), JSON.parse(JSON.stringify(ports.config)), patch);
    Object.assign(ports.config, next);
    ports.observer!(next);
}
async function selectDownloadVersion(mode: 'bilingual' | 'translated', within: Host): Promise<void> {
    await fire(find(node => node.tag === 'input' && node.props.name === 'document-download-version' && node.props.value === mode, within), 'change');
}
async function requestDownloadVersion(mode: 'bilingual' | 'translated', within: Host): Promise<void> {
    await selectDownloadVersion(mode, within);
    await fire(find(node => node.props.class === 'download-submit', within), 'click');
}
async function downloadReady() {
    const caret = walk(root).find(node => node.props['data-testid'] === 'download-split-caret');
    if (caret) {
        await fire(caret, 'click');
        await fire(find(node => node.props['data-testid'] === 'download-menu-more', taskbar()), 'click');
    } else {
        await openMoreMenu();
        await fire(find(node => node.tag === 'button' && (node.props['data-testid'] === 'more-open-download' || textOf(node).includes('更多下载') || textOf(node).includes('更多导出'))), 'click');
    }
    return dialog('download-document-heading');
}
beforeEach(async () => {
    cleanups = []; actions = []; apps = []; anchors = []; blobs = []; revoked = []; browserTimers = new Set();
    // 既有用例验证“失败即停止并可手动重试”；自动退避由专门的用例打开。
    Object.assign(documentRetryBackoff, {maxWaitMs: 0, sleep: undefined});
    Object.assign(ports.config, new Config(), {service: 'microsoft'});
    ports.ready = Promise.resolve(); ports.observer = undefined;
    ports.send.mockReset().mockResolvedValue(undefined); ports.unsubscribe.mockReset(); ports.tabs.mockReset().mockResolvedValue(undefined);
    ports.single.mockReset().mockImplementation(async (source: string) => `T:${source}`);
    ports.batch.mockReset().mockImplementation(async (sources: string[]) => sources.map(source => `T:${source}`));
    const binary = await vi.importActual<typeof import('@/src/features/document-translation/services/binary')>('@/src/features/document-translation/services/binary');
    const archive = await vi.importActual<typeof import('@/src/features/document-translation/services/archive')>('@/src/features/document-translation/services/archive');
    ports.download.mockReset().mockImplementation(binary.createDocumentDownload);
    ports.archive.mockReset().mockImplementation(archive.generateDocumentArchive);
    media = Object.assign(new EventTarget(), {matches: false});
    win = Object.assign(new EventTarget(), {matchMedia: () => media, location: {origin: 'chrome-extension://document-actions'},
        setTimeout: (callback: () => void, delay: number) => {
            const timer = setTimeout(() => {browserTimers.delete(timer); callback();}, delay);
            browserTimers.add(timer); return timer;
        },
        clearTimeout: (timer: ReturnType<typeof setTimeout>) => {browserTimers.delete(timer); clearTimeout(timer);},
        document: {createElement: () => {
            const anchor = {href: '', download: '', click: vi.fn()}; anchors.push(anchor); return anchor;
        }},
    });
    vi.stubGlobal('window', win);
    vi.stubGlobal('Document', class {});
    vi.stubGlobal('ShadowRoot', class {});
    vi.stubGlobal('document', {activeElement: null});
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {blobs.push(blob as Blob); return `blob:actions-${blobs.length}`;});
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => {revoked.push(url);});
    mount(); await flush();
});
afterEach(async () => {
    apps.reverse().forEach(app => app.unmount());
    cleanups.forEach(cleanup => cleanup());
    await flush(); await Promise.allSettled(actions); await vi.dynamicImportSettled();
    browserTimers.forEach(timer => clearTimeout(timer)); browserTimers.clear();
    vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('document user actions: configuration consumers', () => {
    it('shows configuration readiness failure without enabling translation or losing the imported document', async () => {
        apps.pop()!.unmount(); const ready = deferred<unknown>(undefined); ports.ready = ready.promise; mount();
        await importFiles(file('readiness-failure.txt')); ready.reject(new Error('configuration unavailable')); await flush();
        const pill = find(node => node.props['data-testid'] === 'document-activity-pill');
        expect(pill.props.title).toContain('document.config.loadFailed');
        await fire(pill, 'click');
        expect(textOf(root)).toContain('document.config.loadFailed');
        expect(translateButton().props.disabled).toBe(true);
        expect(ports.single).not.toHaveBeenCalled(); expect(ports.batch).not.toHaveBeenCalled();
    });
    it('defaults to batching for each document and retains a local opt-out without saving global settings', async () => {
        const globalBatching = ports.config.enableAIMultiSegment;
        await importFiles(file('batch-first.txt', 'First passage.\n\nSecond passage.'), file('batch-second.txt', 'Third passage.\n\nFourth passage.'));
        await openConfigPopover();
        const localToggle = () => find(node => node.tag === 'input' && node.type === 'checkbox', find(node => String(node.props.class).includes('fr-doc-toggle-row') && !node.props['data-testid']));
        expect(localToggle().checked).toBe(true);
        await fire(localToggle(), 'change', {checked: false});
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(ports.single).toHaveBeenCalledTimes(2));
        expect(ports.batch).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(find(node => node.props['data-testid'] === 'download-split-primary', taskbar()).props.disabled).toBe(false));
        await selectFile('batch-second.txt');
        await openConfigPopover();
        expect(localToggle().checked).toBe(true);
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(ports.batch).toHaveBeenCalledOnce());
        expect(ports.batch.mock.calls[0][0]).toEqual(['Third passage.', 'Fourth passage.']);
        await flush();
        await selectFile('batch-first.txt');
        await openConfigPopover();
        expect(localToggle().checked).toBe(false);
        expect(ports.config.enableAIMultiSegment).toBe(globalBatching);
        expect(ports.send).not.toHaveBeenCalled();
    });

    it('retains the latest successful language after an older failed save and its authoritative current-state rollback broadcast', async () => {
        await importFiles(file('late-save.txt'));
        await openConfigPopover();
        const old = deferred<unknown>(undefined); ports.send.mockReturnValueOnce(old.promise);
        await fire(labelled('目标语言'), 'change', {value: 'ja'});
        await fire(labelled('目标语言'), 'change', {value: 'fr'});
        broadcast({to: 'fr'}); await flush();
        old.reject(new Error('old request failed')); await flush();
        broadcast({to: 'fr'}); await flush();
        expect(labelled('目标语言').value).toBe('fr');
        expect(textOf(root)).not.toContain('设置未能保存');
        expect(ports.send).toHaveBeenCalledTimes(2);
        await fire(translateButton(), 'click');
        expect(ports.batch.mock.calls[0][2].targetLanguage).toBe('fr');
    });

    it('saves document service, language and explicit empty glossary selection through the rendered form and uses them in translation', async () => {
        broadcast({glossaryEnabled: true}); await flush();
        await importFiles(file('form.txt'));
        await openConfigPopover();
        expect(walk(root).some(node => node.props['data-testid'] === 'document-config-popover')).toBe(true);
        await fire(labelled('翻译服务'), 'change', {value: 'freeTranslation'});
        await fire(labelled('源语言'), 'change', {value: 'en'});
        await fire(labelled('document glossary port'), 'click');
        expect(ports.send.mock.calls.map(([message]) => message.patch)).toEqual([
            {documentService: 'freeTranslation'}, {from: 'en'}, {documentGlossaryIds: []},
        ]);
        await fire(find(node => node.tag === 'button' && String(node.props.class).includes('fr-doc-popover-close'), find(node => node.props['data-testid'] === 'document-config-popover')), 'click');
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(ports.batch).toHaveBeenCalledWith(['Original text.'], 'form.txt', expect.objectContaining({
            serviceOverride: 'freeTranslation', sourceLanguage: 'en', glossaryIds: [], glossaryContext: 'document',
        })));
    });

    it('keeps translation disabled during hydration, then consumes external pause and settings navigation without echo-saving', async () => {
        apps.pop()!.unmount();
        const ready = deferred<unknown>(undefined); ports.ready = ready.promise;
        mount();
        await importFiles(file('hydration.txt'));
        expect(translateButton().props.disabled).toBe(true);
        ready.resolve(undefined); await flush();
        expect(translateButton().props.disabled).toBe(false);
        broadcast({on: false}); await flush();
        expect(translateButton().props.disabled).toBe(true);
        await openMoreMenu();
        await fire(find(node => node.tag === 'button' && textOf(node).includes('前往全局设置')), 'click');
        expect(ports.tabs).toHaveBeenCalledWith({url: 'chrome-extension://document-actions/options.html#settings-services'});
        await openConfigPopover();
        await fire(find(node => node.tag === 'button' && String(node.props.class).includes('fr-doc-popover-close'), find(node => node.props['data-testid'] === 'document-config-popover')), 'click');
        expect(walk(root).some(node => node.props['data-testid'] === 'document-config-popover')).toBe(false);
        expect(ports.send).not.toHaveBeenCalled();
    });

    it('retains a failed language draft across authority updates and retries it with the next user edit', async () => {
        await importFiles(file('save.txt'));
        await openConfigPopover();
        ports.send.mockRejectedValueOnce(new Error('storage unavailable'));
        await fire(labelled('目标语言'), 'change', {value: 'fr'});
        expect(ports.send).toHaveBeenCalledWith({patch: {to: 'fr'}});
        expect(textOf(root)).toContain('设置未能保存');
        broadcast({to: 'zh-CN'}); await flush();
        expect(labelled('目标语言').value).toBe('fr');
        expect(ports.config.to).toBe('zh-CN');
        expect(textOf(root)).toContain('设置未能保存');
        expect(ports.send).toHaveBeenCalledOnce();
        const retry = deferred<unknown>(undefined); ports.send.mockReturnValueOnce(retry.promise);
        await fire(labelled('源语言'), 'change', {value: 'en'});
        expect(ports.send).toHaveBeenLastCalledWith({patch: {from: 'en', to: 'fr'}});
        expect(textOf(root)).toContain('设置未能保存');
        expect(ports.config.to).toBe('zh-CN');
        broadcast({from: 'en', to: 'fr'}); await flush();
        expect(textOf(root)).toContain('设置未能保存');
        expect(ports.send).toHaveBeenCalledTimes(2);
        retry.resolve(undefined); await flush();
        expect(textOf(root)).not.toContain('设置未能保存');
        expect(labelled('目标语言').value).toBe('fr');
        expect(ports.config.to).toBe('fr');
    });

    it('keeps a newer failure visible when an older save succeeds late', async () => {
        await importFiles(file('save-order.txt'));
        await openConfigPopover();
        const older = deferred<unknown>(undefined);
        ports.send.mockReturnValueOnce(older.promise).mockRejectedValueOnce(new Error('new failure'));
        await fire(labelled('源语言'), 'change', {value: 'en'});
        await fire(labelled('目标语言'), 'change', {value: 'fr'});
        expect(textOf(root)).toContain('设置未能保存');
        older.resolve(undefined); await flush();
        expect(textOf(root)).toContain('设置未能保存');
        broadcast({from: 'en', to: 'de'}); await flush();
        expect(labelled('目标语言').value).toBe('fr');
        expect(ports.config.to).toBe('de');
        expect(textOf(root)).toContain('设置未能保存');
        expect(ports.send).toHaveBeenCalledTimes(2);
        const latest = deferred<unknown>(undefined); ports.send.mockReturnValueOnce(latest.promise);
        await fire(labelled('源语言'), 'change', {value: 'ja'});
        expect(ports.send).toHaveBeenLastCalledWith({patch: {from: 'ja', to: 'fr'}});
        expect(textOf(root)).toContain('设置未能保存');
        broadcast({from: 'ja', to: 'fr'}); await flush();
        latest.resolve(undefined); await flush();
        expect(textOf(root)).not.toContain('设置未能保存');
        expect(labelled('目标语言').value).toBe('fr');
        expect(ports.config.to).toBe('fr');
        expect(ports.send).toHaveBeenCalledTimes(3);
    });

    it('saves custom model sentinel and value together while preserving another service mapping', async () => {
        broadcast({documentService: 'openai', token: {openai: 'fixture-key'}, customModels: {openai: ['local-model']}, documentModel: {openai: 'gpt-5-mini'},
            documentCustomModel: {openai: '', deepseek: 'retained'}}); await flush();
        await importFiles(file('model.txt'));
        await openConfigPopover();
        expect(walk(labelled('模型')).some(node => node.tag === 'option' && node.props.value === 'local-model')).toBe(true);
        await fire(labelled('模型'), 'change', {value: 'local-model'});
        expect(ports.send).toHaveBeenLastCalledWith({patch: {
            documentModel: {openai: customModelString}, documentCustomModel: {openai: 'local-model', deepseek: 'retained'},
            featureModels: {document: {openai: 'local-model'}},
        }});
        expect(ports.config.documentModel.openai).toBe('gpt-5-mini');
        await fire(labelled('模型'), 'change', {value: models.get('openai')![0]});
        expect(ports.send.mock.calls.at(-1)![0].patch.documentModel.openai).toBe(models.get('openai')![0]);
        expect(ports.send.mock.calls.at(-1)![0].patch.featureModels.document.openai).toBe(models.get('openai')![0]);
        await fire(translateButton(), 'click');
        expect(ports.batch).toHaveBeenCalledWith(['Original text.'], 'model.txt', expect.objectContaining({modelOverride: models.get('openai')![0], aiMultiSegment: true}));
        // Choosing "Use provider default" clears the document model override so it follows the provider default.
        await openConfigPopover();
        await fire(labelled('模型'), 'change', {value: ''});
        expect(ports.send.mock.calls.at(-1)![0].patch.featureModels).toEqual({});
    });
});

describe('document user actions: download consumers', () => {
    it('cancels a queued file export before ZIP encoding and ignores both late named-file progress callbacks', async () => {
        await importFiles(file('zip-progress-first.txt'), file('zip-progress-second.txt'));
        await fire(button('document.batch.start'), 'click');
        await vi.waitFor(() => expect(textOf(root)).toContain('document.batch.completed {"count":2}'));
        await fire(button('document.batch.queue · 2+'), 'click');
        const late = deferred<DocumentDownload>({data: 'late', fileName: 'late.txt', mimeType: 'text/plain'});
        ports.download.mockReturnValueOnce(late.promise);
        await fire(button('document.batch.zip'), 'click');
        await vi.waitFor(() => expect(ports.download).toHaveBeenCalledOnce());
        const controls = ports.download.mock.calls[0][3] as CreateDocumentDownloadOptions;
        controls.onPdfProgress!({phase: 'rendering', completedPages: 1, totalPages: 4}); await flush();
        expect(textOf(root)).toContain('zip-progress-first.txt · document.export.pages {"completed":1,"total":4}');
        controls.onPdfProgress!({phase: 'saving', completedPages: 4, totalPages: 4}); await flush();
        expect(textOf(root)).toContain('zip-progress-first.txt · document.export.saving');
        controls.onArchiveProgress!(20.8); await flush();
        expect(textOf(root)).toContain('zip-progress-first.txt · document.export.packaging {"percent":20}');
        await fire(button('document.export.cancel'), 'click');
        controls.onPdfProgress!({phase: 'rendering', completedPages: 4, totalPages: 4});
        controls.onArchiveProgress!(99); await flush();
        expect(textOf(root)).not.toContain('"completed":4');
        expect(textOf(root)).not.toContain('"percent":99');
        late.resolve({data: 'late', fileName: 'late.txt', mimeType: 'text/plain'}); await flush();
        expect(textOf(root)).toContain('document.export.canceled');
        expect(ports.archive).not.toHaveBeenCalled();
        expect(ports.download).toHaveBeenCalledOnce();
        expect(blobs).toHaveLength(0);
        await selectFile('zip-progress-first.txt');
        await openProofreadEditor();
        expect(textarea(0).value).toBe('T:Original text.');
    });

    it('requires partial-export acknowledgement and includes reviewed subtitle bytes and unchanged timestamps', async () => {
        await importFiles(file('episode.srt', '1\n00:00:01,000 --> 00:00:02,000\nFirst\n\n2\n00:00:03,000 --> 00:00:04,000\nSecond\n'));
        await edit(0, '第一段校订');
        const download = await downloadReady();
        await requestDownloadVersion('translated', download);
        expect(ports.download).not.toHaveBeenCalled();
        expect(blobs).toHaveLength(0);
        await fire(button('返回', download), 'click');
        expect(find(node => node.props.class === 'download-submit', download).props.disabled).toBe(false);
        await requestDownloadVersion('translated', download);
        await fire(button('下载当前结果', download), 'click');
        await vi.waitFor(() => expect(blobs).toHaveLength(1));
        const content = await blobs[0].text();
        expect(content).toContain('00:00:01,000 --> 00:00:02,000\n第一段校订');
        expect(content).toContain('00:00:03,000 --> 00:00:04,000\nSecond');
        expect(content).not.toContain('\nFirst');
        expect(anchors[0].download).toBe('episode.translated.srt');
        expect(anchors[0].click).toHaveBeenCalledOnce();
        expect(download.open).toBe(false);
        await downloadReady();
        await requestDownloadVersion('bilingual', download);
        expect(ports.download).toHaveBeenCalledOnce();
        expect(button('下载当前结果', download).props.disabled).toBe(false);
    });

    it('selects a version before downloading without changing the reading mode', async () => {
        await importFiles(file('reading.txt')); await edit(0, '校订');
        await fire(button('阅读'), 'click');
        await fire(button('译文', labelled('阅读方式')), 'click');
        const download = await downloadReady();
        expect(textOf(download)).not.toContain('reading.txt');
        await selectDownloadVersion('translated', download);
        expect(ports.download).not.toHaveBeenCalled();
        expect(blobs).toHaveLength(0);
        await requestDownloadVersion('bilingual', download);
        await vi.waitFor(() => expect(blobs).toHaveLength(1));
        expect(await blobs[0].text()).toContain('Original text.');
        expect(await blobs[0].text()).toContain('校订');
        expect(anchors[0].download).toBe('reading.bilingual.txt');
        expect(button('译文', labelled('阅读方式')).props['aria-pressed']).toBe(true);
        await downloadReady();
        await requestDownloadVersion('translated', download);
        await vi.waitFor(() => expect(blobs).toHaveLength(2));
        expect(await blobs[1].text()).toBe('校订');
        expect(anchors[1].download).toBe('reading.translated.txt');
        expect(button('译文', labelled('阅读方式')).props['aria-pressed']).toBe(true);
    });

    it('blocks Escape during export, discards late progress and bytes after cancel, then hands off exactly one retry URL', async () => {
        await importFiles(file('cancel-export.txt')); await edit(0, 'reviewed');
        const download = await downloadReady();
        const late = deferred<DocumentDownload>({data: 'late', fileName: 'late.txt', mimeType: 'text/plain'});
        ports.download.mockReturnValueOnce(late.promise);
        await requestDownloadVersion('bilingual', download);
        const controls = ports.download.mock.calls[0][3] as CreateDocumentDownloadOptions;
        controls.onPdfProgress!({phase: 'rendering', completedPages: 1, totalPages: 3}); await flush();
        expect(textOf(download)).toContain('document.export.pages {"completed":1,"total":3}');
        const cancelEvent = new Event('cancel', {cancelable: true});
        download.props.onCancel(cancelEvent);
        expect(cancelEvent.defaultPrevented).toBe(true);
        await fire(button('document.export.cancel', download), 'click');
        expect(controls.signal!.aborted).toBe(true);
        controls.onPdfProgress!({phase: 'saving', completedPages: 3, totalPages: 3});
        controls.onArchiveProgress!(99); await flush();
        expect(textOf(download)).not.toContain('document.export.saving');
        expect(textOf(download)).not.toContain('document.export.packaging');
        late.resolve({data: 'late', fileName: 'late.txt', mimeType: 'text/plain'}); await flush();
        expect(textOf(download)).toContain('document.export.canceled');
        expect(blobs).toHaveLength(0);
        expect(textarea(0).value).toBe('reviewed');
        const guard = beforeUnload(); win.dispatchEvent(guard);
        expect(guard.defaultPrevented).toBe(true);
        await requestDownloadVersion('bilingual', download);
        await vi.waitFor(() => expect(anchors).toHaveLength(1));
        expect(anchors[0].click).toHaveBeenCalledOnce();
        const after = beforeUnload(); win.dispatchEvent(after);
        expect(after.defaultPrevented).toBe(false);
        apps.pop()!.unmount(); await flush();
        expect(revoked).toEqual(['blob:actions-1']);
    });

    it.each([new Error('encode failed'), 'encode failed'])('renders export rejection %s and clears it on retry', async error => {
        await importFiles(file('export-error.txt')); await edit(0, 'reviewed');
        const download = await downloadReady();
        ports.download.mockRejectedValueOnce(error);
        await requestDownloadVersion('bilingual', download);
        expect(textOf(download)).toContain('encode failed');
        expect(download.open).toBe(true);
        expect(blobs).toHaveLength(0);
        await requestDownloadVersion('bilingual', download);
        await vi.waitFor(() => expect(blobs).toHaveLength(1));
        expect(textOf(download)).not.toContain('encode failed');
    });

    it('revokes a failed anchor handoff once and permits a later successful handoff', async () => {
        await importFiles(file('anchor.txt')); await edit(0, 'reviewed');
        const download = await downloadReady();
        const createAnchor = (window as any).document.createElement;
        (window as any).document.createElement = () => ({click: () => {throw new Error('download blocked');}});
        await requestDownloadVersion('bilingual', download);
        await vi.waitFor(() => expect(textOf(download)).toContain('download blocked'));
        expect(revoked).toEqual(['blob:actions-1']);
        const before = beforeUnload(); win.dispatchEvent(before);
        expect(before.defaultPrevented).toBe(true);
        (window as any).document.createElement = createAnchor;
        await requestDownloadVersion('bilingual', download);
        await vi.waitFor(() => expect(anchors).toHaveLength(1));
        apps.pop()!.unmount(); await flush();
        expect(revoked).toEqual(['blob:actions-1', 'blob:actions-2']);
    });

    it('releases the handed-off URL at its timeout and does not revoke it again on unmount', async () => {
        await importFiles(file('url.txt')); await edit(0, 'reviewed');
        const download = await downloadReady();
        vi.useFakeTimers();
        ports.download.mockResolvedValueOnce({data: 'reviewed', fileName: 'url.txt', mimeType: 'text/plain'});
        await requestDownloadVersion('bilingual', download);
        expect(anchors[0].click).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(999);
        expect(revoked).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(revoked).toEqual(['blob:actions-1']);
        apps.pop()!.unmount(); await flush();
        expect(revoked).toEqual(['blob:actions-1']);
    });

    it('cancels ZIP encoding, ignores its late progress and retries using the real ZIP writer with separate duplicate-name entries', async () => {
        await importFiles(file('same.txt', 'First'), file('same.txt', 'Second'));
        await fire(button('document.batch.start'), 'click');
        await vi.waitFor(() => expect(textOf(root)).toContain('document.batch.completed {"count":2}'));
        await fire(button('document.batch.queue · 2+'), 'click');
        const late = deferred<Uint8Array>(new Uint8Array([1])); ports.archive.mockReturnValueOnce(late.promise);
        await fire(button('document.batch.zip'), 'click');
        await vi.waitFor(() => expect(ports.archive).toHaveBeenCalledOnce());
        const controls = ports.archive.mock.calls[0][2];
        controls.onProgress(25.8); await flush();
        expect(textOf(root)).toContain('document.export.packaging {"percent":25}');
        await fire(button('document.export.cancel'), 'click');
        controls.onProgress(99.9); await flush();
        expect(textOf(root)).not.toContain('"percent":99');
        late.resolve(new Uint8Array([1])); await flush();
        expect(textOf(root)).toContain('document.export.canceled');
        expect(blobs).toHaveLength(0);
        const guard = beforeUnload(); win.dispatchEvent(guard);
        expect(guard.defaultPrevented).toBe(true);
        await fire(button('document.batch.zip'), 'click');
        await vi.waitFor(() => expect(blobs).toHaveLength(1));
        expect(anchors[0].download).toBe('FluentRead-documents.zip');
        const zip = await JSZip.loadAsync(await blobs[0].arrayBuffer());
        expect(await zip.file('1/same.bilingual.txt')!.async('string')).toContain('T:First');
        expect(await zip.file('2/same.bilingual.txt')!.async('string')).toContain('T:Second');
        const after = beforeUnload(); win.dispatchEvent(after);
        expect(after.defaultPrevented).toBe(false);
        expect(anchors[0].click).toHaveBeenCalledOnce();
    });

    it('renders per-file ZIP export failure and permits a retry without changing either document', async () => {
        await importFiles(file('zip-first.txt'), file('zip-second.txt'));
        await fire(button('document.batch.start'), 'click');
        await vi.waitFor(() => expect(textOf(root)).toContain('document.batch.completed {"count":2}'));
        await fire(button('document.batch.queue · 2+'), 'click');
        ports.download.mockRejectedValueOnce(new Error('file encode failed'));
        await fire(button('document.batch.zip'), 'click');
        expect(textOf(root)).toContain('document.batch.downloadFailed {"error":"file encode failed"}');
        expect(blobs).toHaveLength(0);
        await fire(labelled('document.batch.output'), 'change', {value: 'translated'});
        await fire(button('document.batch.zip'), 'click');
        await vi.waitFor(() => expect(blobs).toHaveLength(1));
        const zip = await JSZip.loadAsync(await blobs[0].arrayBuffer());
        expect(await zip.file('1/zip-first.translated.txt')!.async('string')).toBe('T:Original text.');
        await selectFile('zip-first.txt');
        await openProofreadEditor();
        expect(textarea(0).value).toBe('T:Original text.');
    });
});

describe('document user actions: real editor events and parent consumers', () => {
    it('filters spreadsheet proofreading by the selected columns and keeps cell identities for edits', async () => {
        apps.pop()!.unmount();
        const document = parseDocument('table.csv', 'Name,Description\nPrivate label,Visible description');
        const scope = ref(new Set([1, 3]));
        const translations = ['名称', '说明', '原有校订', '可见译文'];
        const update = vi.fn();
        mount({setup: () => () => h(DocumentSegmentEditor, {document, translations, scopeIds: scope.value, disabled: false, onUpdate: update})});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(2);
        expect(textOf(editor())).not.toContain('Private label');
        expect(textarea(3).value).toBe('可见译文');
        await fire(textarea(3), 'input', {value: '校订说明'});
        expect(update).toHaveBeenLastCalledWith(3, '校订说明');
        scope.value = new Set([0, 2]); await flush();
        expect(textarea(2).value).toBe('原有校订');
        expect(textOf(editor())).not.toContain('Visible description');
    });

    it('keeps retained revisions collapsed and read-only, renders forty at a time and resets disclosure on document changes', async () => {
        apps.pop()!.unmount();
        const current = ref<ParsedDocument>(parseDocument('retained-first.txt', 'Current source wording.'));
        const translations = ['当前正文校订'];
        const retained = ref(Array.from({length: 85}, (_, index) => ({source: `Former source ${index}`, translation: `旧校订 ${index}`, contextLabel: `第 ${index + 1} 页`})));
        const updates = vi.fn();
        mount({setup: () => () => h(DocumentSegmentEditor, {document: current.value, translations, retainedRevisions: retained.value, disabled: false, onUpdate: updates})});
        await flush();
        const details = () => find(node => node.tag === 'details' && node.props.class === 'editor-retained', editor());
        const rows = () => walk(details()).filter(node => node.tag === 'article');
        expect(details().open).toBe(false);
        expect(textOf(details())).toContain('document.retainedRevisions.title · 85');
        expect(rows()).toHaveLength(0);
        expect(textOf(details())).not.toContain('Former source 0');
        await fire(details(), 'toggle', {open: true});
        expect(rows()).toHaveLength(40);
        expect(textOf(rows()[0])).toContain('Former source 0');
        expect(textOf(rows()[39])).toContain('旧校订 39');
        expect(walk(details()).some(node => node.tag === 'textarea' || node.tag === 'input' || node.props.contenteditable)).toBe(false);
        await fire(button('显示更多', details()), 'click');
        expect(rows()).toHaveLength(80);
        await fire(button('显示更多', details()), 'click');
        expect(rows()).toHaveLength(85);
        expect(walk(details()).some(node => node.tag === 'button')).toBe(false);
        expect(updates).not.toHaveBeenCalled();
        expect(translations).toEqual(['当前正文校订']);
        await fire(details(), 'toggle', {open: false});
        expect(rows()).toHaveLength(0);
        await fire(details(), 'toggle', {open: true});
        expect(rows()).toHaveLength(85);

        current.value = parseDocument('retained-second.txt', 'Replacement current wording.');
        retained.value = retained.value.map((revision, index) => ({...revision, source: `Replacement former source ${index}`}));
        await flush();
        expect(details().open).toBe(false);
        expect(rows()).toHaveLength(0);
        await fire(details(), 'toggle', {open: true});
        expect(rows()).toHaveLength(40);
        expect(textOf(rows()[0])).toContain('Replacement former source 0');
        expect(updates).not.toHaveBeenCalled();
    });

    it('clamps a pending-only last page after its focused final row is translated and blurred', async () => {
        await importFiles(file('clamp.json', JSON.stringify(Array.from({length: 41}, (_, i) => `Source ${i}`))));
        await openProofreadEditor();
        await fire(pendingFilter(), 'change', {checked: true});
        await fire(button('下一页', labelled('校订分页')), 'click');
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        const final = textarea(40);
        await fire(final, 'focus'); await fire(final, 'input', {value: 'Reviewed final row'});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        await fire(final, 'blur');
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(40);
        expect(walk(editor()).some(node => node.props['aria-label'] === '校订分页')).toBe(false);
        expect(walk(editor()).find(node => node.props['data-segment-id'] === 0)).toBeTruthy();
        expect(textOf(editor())).toContain('40 个片段');
        await fire(pendingFilter(), 'change', {checked: false});
        await fire(button('下一页', labelled('校订分页')), 'click');
        expect(textarea(40).value).toBe('Reviewed final row');
    });

    it('pages all 81 JSON strings, resets page on search, searches paths and translation, and clamps after pending edits', async () => {
        await importFiles(file('large.json', JSON.stringify(Object.fromEntries(Array.from({length: 81}, (_, i) => [`key${i}`, `Source ${i}`])))));
        await openProofreadEditor();
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(40);
        expect(button('上一页', labelled('校订分页')).props.disabled).toBe(true);
        await fire(button('下一页', labelled('校订分页')), 'click');
        expect(textarea(40).value).toBe('');
        await fire(labelled('校订页码'), 'change', {value: 3});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        expect(button('下一页', labelled('校订分页')).props.disabled).toBe(true);
        await fire(search(), 'input', {value: 'key7'});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(11);
        expect(walk(editor()).some(node => node.props['aria-label'] === '校订分页')).toBe(false);
        await fire(search(), 'input', {value: 'Source 80'});
        await fire(textarea(80), 'focus');
        await fire(textarea(80), 'input', {value: 'Unique reviewed text'});
        await fire(textarea(80), 'blur');
        await fire(search(), 'input', {value: 'unique REVIEWED'});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        expect(textarea(80).value).toBe('Unique reviewed text');
        await fire(pendingFilter(), 'change', {checked: true});
        expect(textOf(editor())).toContain('没有找到匹配内容');
        await fire(search(), 'input', {value: ''});
        expect(textOf(editor())).toContain('80 个片段');
        await fire(labelled('校订页码'), 'change', {value: 2});
        expect(textOf(labelled('校订分页'))).toContain('第 2 / 2 页');
        await fire(button('上一页', labelled('校订分页')), 'click');
        expect(textOf(labelled('校订分页'))).toContain('第 1 / 2 页');
    });

    it('keeps the focused row during pending-only edits until blur, then shows the all-translated message', async () => {
        await importFiles(file('focus.txt', 'First\n\nSecond'));
        await edit(0, 'First reviewed');
        await fire(pendingFilter(), 'change', {checked: true});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        const active = textarea(1);
        await fire(active, 'focus'); await fire(active, 'input', {value: 'Second reviewed'});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        await fire(active, 'blur');
        expect(textOf(editor())).toContain('所有片段都已有译文。');
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(0);
        expect(textOf(taskbar())).toContain('已完成');
        await fire(button('阅读'), 'click');
        const download = await downloadReady();
        await requestDownloadVersion('translated', download);
        await vi.waitFor(() => expect(blobs).toHaveLength(1));
        expect(await blobs[0].text()).toContain('Second reviewed');
    });

    it('clears search, pending filter, page and editing focus on parent document switch, then restores only the first file translations', async () => {
        await importFiles(file('editor-first.json', JSON.stringify({one: 'First', two: 'Second'})), file('editor-second.json', JSON.stringify({one: 'First', two: 'Other'})));
        await edit(0, 'Saved first');
        await fire(search(), 'input', {value: 'Second'});
        await fire(pendingFilter(), 'change', {checked: true});
        await fire(textarea(1), 'focus');
        await selectFile('editor-second.json');
        expect(walk(root).some(node => node.props['aria-label'] === '全量译文校订')).toBe(false);
        await openProofreadEditor();
        expect(search().value).toBe('');
        expect(pendingFilter().checked).toBe(false);
        await fire(search(), 'input', {value: 'First'});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        await selectFile('editor-first.json');
        expect(walk(root).some(node => node.props['aria-label'] === '全量译文校订')).toBe(false);
        await openProofreadEditor();
        expect(search().value).toBe('');
        expect(textarea(0).value).toBe('Saved first');
        expect(textarea(1).value).toBe('');
    });

    it('clears focused identity when a standalone real editor receives a new document with reused segment IDs', async () => {
        apps.pop()!.unmount();
        const current = ref<ParsedDocument>(parseDocument('first.txt', 'Match\n\nOther'));
        mount({setup: () => () => h(DocumentSegmentEditor, {document: current.value, translations: [], disabled: false})});
        await fire(textarea(1), 'focus');
        await fire(search(), 'input', {value: 'Match'});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(2);
        current.value = parseDocument('second.txt', 'Match\n\nDifferent'); await flush();
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        expect(walk(editor()).find(node => node.props['data-segment-id'] === 1)).toBeUndefined();
    });

    it('keeps proofreading text directions independent while searching and saving exact edits', async () => {
        apps.pop()!.unmount();
        const current = parseDocument('directions.txt', 'מחקר 2026 GPU\n\nEnglish source.');
        const translations = ref(['中文译文。', 'ترجمة عربية.']);
        const retained = [{source: 'مصدر قديم.', translation: 'Retained English correction.'}];
        const update = vi.fn((index: number, value: string) => {translations.value[index] = value;});
        mount({setup: () => () => h(DocumentSegmentEditor, {document: current, translations: translations.value,
            retainedRevisions: retained, disabled: false, onUpdate: update})});
        const source = find(node => node.props.class === 'document-source', find(node => node.props['data-segment-id'] === 0));
        expect(source.props.dir).toBe('auto'); expect(textOf(source)).toBe(current.segments[0].source);
        expect(textarea(0).props.dir).toBe('auto'); expect(textarea(0).value).toBe('中文译文。');
        expect(textarea(1).props.dir).toBe('auto'); expect(textarea(1).value).toBe('ترجمة عربية.');
        expect(search().props.dir).toBe('auto');
        await fire(search(), 'input', {value: 'מחקר'});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        const exact = '  مراجعة GPU 2026.  ';
        await fire(textarea(0), 'input', {value: exact});
        expect(update).toHaveBeenLastCalledWith(0, exact); expect(textarea(0).value).toBe(exact);
        const details = find(node => node.tag === 'details'); await fire(details, 'toggle', {open: true});
        const oldText = walk(details).filter(node => ['document-source', 'document-translation'].includes(node.props.class));
        expect(oldText.map(node => [node.props.dir, textOf(node)])).toEqual([
            ['auto', retained[0].source], ['auto', retained[0].translation],
        ]);
        expect(editor().props.dir).toBeUndefined();
        expect(walk(editor()).filter(node => node.props.class === 'segment-edit-columns').every(node => node.props.dir === undefined)).toBe(true);
    });

    it('shows the original wording for whole-sentence segments and explains the markers only where a translation carries them', async () => {
        apps.pop()!.unmount();
        const current = parseDocument('note.md', 'Read the [setup guide](https://example.com/setup) first.\n\nPlain sentence.', {markdownSentences: true});
        expect(current.segments[0].source).toBe('Read the <g1>setup guide</g1> first.');
        mount({setup: () => () => h(DocumentSegmentEditor, {document: current, translations: ['先读<g1>安装指南</g1>。', '普通句子。'], disabled: false})});
        const nodes = () => walk(editor());
        const sourceTexts = nodes().filter(node => node.props.class === 'document-source').map(node => walk(node).map(child => child.text ?? '').join(''));
        expect(sourceTexts).toEqual(['Read the setup guide first.', 'Plain sentence.']);
        expect(textarea(0).value).toBe('先读<g1>安装指南</g1>。');
        expect(nodes().filter(node => node.props.class === 'segment-placeholder-hint')).toHaveLength(1);
    });

    it('says so when the finished translation is the same as the original, but not for short files or real translations', async () => {
        const lines = ['第一行已经是中文。', '第二行也是中文。', '第三行还是中文。', '第四行同样是中文。', '第五行仍然是中文。', '第六行是中文。'];
        // 服务把每一段都原样返回：文档多半已经是目标语言。
        ports.batch.mockImplementation(async (sources: string[]) => sources);
        await importFiles(file('same.txt', lines.join('\n\n')));
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(textOf(taskbar())).toContain('译文与原文相同，可换目标语言'));
        // 片段很少时不下这个判断。
        await importFiles(file('short.txt', lines.slice(0, 2).join('\n\n')));
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(textOf(taskbar())).toContain('已完成'));
        expect(textOf(taskbar())).not.toContain('译文与原文相同');
        // 大部分片段有了不同的译文时照常显示完成。
        ports.batch.mockImplementation(async (sources: string[]) => sources.map(source => `T:${source}`));
        await importFiles(file('real.txt', lines.join('\n\n')));
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(textOf(taskbar())).toContain('已完成'));
        expect(textOf(taskbar())).not.toContain('译文与原文相同');
    });

    it('disables editing while translating and enables it after an external global pause with no late result commit', async () => {
        await importFiles(file('editor-busy.txt'));
        const late = deferred<string[]>(['late']); ports.batch.mockReturnValueOnce(late.promise);
        await fire(translateButton(), 'click');
        await openProofreadEditor();
        expect(textarea(0).props.disabled).toBe(true);
        expect(textOf(editor())).toContain('暂停后即可校订');
        broadcast({on: false}); await flush();
        expect(ports.batch.mock.calls[0][2].signal.aborted).toBe(true);
        expect(textarea(0).props.disabled).toBe(false);
        await fire(textarea(0), 'input', {value: 'manual after pause'});
        late.resolve(['late']); await flush();
        expect(textarea(0).value).toBe('manual after pause');
    });

    it('paginates subtitle reading independently from editor search and returns to page one on document switch', async () => {
        const subtitles = Array.from({length: 81}, (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:02,000\nCaption ${i}`).join('\n\n');
        await importFiles(file('long.srt', subtitles), file('short.srt', '1\n00:00:01,000 --> 00:00:02,000\nShort'));
        const pagination = labelled('文档阅读分页');
        await fire(button('下一页', pagination), 'click');
        expect(textOf(labelled('字幕时间轴翻译表格'))).toContain('Caption 80');
        expect(textOf(labelled('字幕时间轴翻译表格'))).not.toContain('Caption 0');
        await fire(button('上一页', pagination), 'click');
        expect(textOf(labelled('字幕时间轴翻译表格'))).toContain('Caption 0');
        await fire(button('下一页', pagination), 'click');
        await selectFile('short.srt'); await selectFile('long.srt');
        expect(textOf(labelled('文档阅读分页'))).toContain('第 1 / 2 页');
    });

    it('formats LRC single timestamps without undefined, styles collapsed reveal, clears search, emits locate-segment and tracks progress', async () => {
        apps.pop()!.unmount();
        const lrc = parseDocument('song.lrc', '[00:12.34]First line\n[00:18.50]Second line');
        const srt = parseDocument('clip.srt', '1\n00:00:01,000 --> 00:00:02,000\nSubtitle line');
        const current = ref<ParsedDocument>(lrc);
        const translations = ref<string[]>(['First line', '']);
        const locate = vi.fn();
        mount({setup: () => () => h(DocumentSegmentEditor, {
            document: current.value,
            translations: translations.value,
            disabled: false,
            'onLocate-segment': locate,
        })});
        await flush();
        expect(textOf(editor())).toContain('00:12.34');
        expect(textOf(editor())).not.toContain('undefined');
        expect(textOf(editor())).toContain('document.pdfReading.editorSummary {"completed":1,"total":2}');
        const reveal = find(node => node.tag === 'button' && textOf(node) === '校订译文', editor());
        expect(String(reveal.props.class)).toContain('ghost-button');
        expect(String(reveal.props.class)).toContain('compact-action');
        expect(walk(editor()).some(node => node.props['aria-label'] === 'document.pdfReading.clearSearch')).toBe(false);
        await fire(search(), 'input', {value: 'Second'});
        expect(walk(editor()).filter(node => node.tag === 'textarea')).toHaveLength(1);
        await fire(button('document.pdfReading.clearSearch', editor()), 'click');
        expect(search().value).toBe('');
        expect(walk(editor()).filter(node => node.props['data-segment-id'] !== undefined)).toHaveLength(2);
        await fire(button('document.pdfReading.locateInReader', editor()), 'click');
        expect(locate).toHaveBeenCalledWith(0);
        current.value = srt;
        translations.value = ['字幕译文'];
        await flush();
        expect(textOf(editor())).toContain('00:00:01,000 → 00:00:02,000');
        current.value = {
            ...parseDocument('section.txt', 'Body line'),
            segments: [{id: 0, source: 'Body line', contextLabel: 'Section 1'}],
        };
        translations.value = ['正文译文'];
        await flush();
        expect(textOf(editor())).toContain('Section 1');
    });

    it('short-circuits work while active is false, preserves page across visibility toggles, bounds large page selectors and focuses requested segments', async () => {
        apps.pop()!.unmount();
        const huge = parseDocument('huge.json', JSON.stringify(Array.from({length: 4040}, (_, i) => `Item ${i}`)));
        const active = ref(true);
        const focusSegmentId = ref<number | null>(null);
        const focusHandled = vi.fn();
        const editorInstance = ref<{focusSegment?: (id: number) => Promise<void>} | null>(null);
        const translations = ref<string[]>(Array.from({length: 4040}, (_, i) => i === 45 ? `Item ${i}` : ''));
        mount({setup: () => () => h(DocumentSegmentEditor, {
            ref: editorInstance,
            document: huge,
            translations: translations.value,
            disabled: false,
            active: active.value,
            focusSegmentId: focusSegmentId.value,
            'onFocus-handled': focusHandled,
        })});
        await flush();
        const pageSelect = labelled('校订页码');
        const options = walk(pageSelect).filter(node => node.tag === 'option');
        expect(options.length).toBeLessThan(101);
        expect(options[0].props.value).toBe(1);
        expect(options.at(-1)!.props.value).toBe(101);

        await fire(button('下一页', labelled('校订分页')), 'click');
        expect(textOf(labelled('校订分页'))).toContain('第 2 / 101 页');

        active.value = false;
        await flush();
        expect(walk(editor()).filter(node => node.props['data-segment-id'] !== undefined)).toHaveLength(0);
        expect(textOf(editor())).toContain('document.pdfReading.editorSummary {"completed":0,"total":4040}');

        active.value = true;
        await flush();
        expect(textOf(labelled('校订分页'))).toContain('第 2 / 101 页');
        expect(walk(editor()).some(node => node.props['data-segment-id'] === 40)).toBe(true);

        // Focus an identical-translation segment while a filter hides it (covers filter reset + reveal + focus without DOM focus fn).
        await fire(search(), 'input', {value: 'Item 0'});
        await vi.waitFor(() => {
            expect(walk(editor()).filter(node => node.props['data-segment-id'] !== undefined)).toHaveLength(1);
        });
        focusSegmentId.value = 45;
        await flush();
        expect(search().value).toBe('');
        expect(textOf(labelled('校订分页'))).toContain('第 2 / 101 页');
        expect(textarea(45).value).toBe('Item 45');
        expect(focusHandled).toHaveBeenCalledTimes(1);

        // Switching away and back while focusSegmentId is still 45 must NOT re-trigger stale focus or clear user's search.
        await fire(search(), 'input', {value: 'Item 45'});
        active.value = false; await flush();
        active.value = true; await flush();
        expect(search().value).toBe('Item 45');
        expect(focusHandled).toHaveBeenCalledTimes(1);

        // Resetting focusSegmentId to null and setting the same ID again repeats focus cleanly.
        focusSegmentId.value = null; await flush();
        focusSegmentId.value = 42;
        await flush();
        expect(search().value).toBe('');
        expect(textOf(labelled('校订分页'))).toContain('第 2 / 101 页');
        expect(focusHandled).toHaveBeenCalledTimes(2);
        const focusSpy = vi.fn();
        (textarea(42) as any).focus = focusSpy;
        focusSegmentId.value = null; await flush();
        focusSegmentId.value = 42;
        await flush();
        expect(focusSpy).toHaveBeenCalledTimes(1);
        expect(focusHandled).toHaveBeenCalledTimes(3);

        // Exposed focusSegment() also works directly without mutating props.
        await editorInstance.value!.focusSegment!(42);
        expect(focusSpy).toHaveBeenCalledTimes(2);

        // Abort mid-flight after first nextTick (filter clear) when superseded by a newer focusSegment call.
        await fire(search(), 'input', {value: 'Item 0'});
        const superseded = editorInstance.value!.focusSegment!(45);
        const latest = editorInstance.value!.focusSegment!(42);
        await Promise.all([superseded, latest]);
        await flush();
        expect(textOf(labelled('校订分页'))).toContain('第 2 / 101 页');

        // Abort mid-flight after second nextTick when active flips to false before focus completes.
        const interrupted = editorInstance.value!.focusSegment!(42);
        await nextTick();
        active.value = false;
        await interrupted;
        active.value = true;
        await flush();

        // Suppress stale focus-handled emit if active flips to false before watcher finishes.
        focusSegmentId.value = null; await flush();
        focusSegmentId.value = 42;
        await nextTick();
        active.value = false;
        await flush();
        expect(focusHandled).toHaveBeenCalledTimes(3);

        // Missing segment ID is ignored cleanly while still acknowledging focus-handled.
        active.value = true;
        focusSegmentId.value = 99999;
        await flush();
        expect(textOf(labelled('校订分页'))).toContain('第 2 / 101 页');
        expect(focusHandled).toHaveBeenCalledTimes(4);
    });

    it('supports Ctrl/Cmd+Enter save and Escape close shortcuts with shortcut hint in PdfSourceEditor', async () => {
        apps.pop()!.unmount();
        const base = parseDocument('scan.txt', 'Recognized line');
        const pdfDoc: ParsedDocument = {
            ...base,
            format: 'pdf',
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1, 2, 3]),
                pages: [{
                    pageNumber: 1,
                    width: 612,
                    height: 792,
                    scanned: false,
                    ocrRecognized: true,
                    blocks: [{
                        segmentIndex: 0,
                        x: 10, y: 10, width: 200, height: 20,
                        source: 'Recognized line',
                        lines: [{text: 'Recognized line', x: 10, y: 10, width: 200, height: 20}],
                    }],
                }],
            } as any,
        };
        const apply = vi.fn();
        const close = vi.fn();
        const disabled = ref(false);
        mount({setup: () => () => h(PdfSourceEditor, {
            document: pdfDoc,
            pageNumber: 1,
            blockIndex: 0,
            disabled: disabled.value,
            onApply: apply,
            onClose: close,
        })});
        await flush();
        expect(textOf(root)).toContain('document.pdfReading.saveShortcutHint');
        const field = find(node => node.tag === 'textarea');
        const keydown = (props: {key: string; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean}) => {
            const event = Object.assign(new Event('keydown', {cancelable: true}), {ctrlKey: false, metaKey: false, isComposing: false, ...props});
            field.props.onKeydown(event);
            return event;
        };
        const plain = keydown({key: 'a'});
        expect(plain.defaultPrevented).toBe(false);
        expect(apply).not.toHaveBeenCalled();

        const imeEsc = keydown({key: 'Escape', isComposing: true});
        expect(imeEsc.defaultPrevented).toBe(false);
        expect(close).not.toHaveBeenCalled();

        const ctrlSave = keydown({key: 'Enter', ctrlKey: true});
        expect(ctrlSave.defaultPrevented).toBe(true);
        expect(apply).toHaveBeenCalledWith(0, ['Recognized line']);

        const cmdSave = keydown({key: 'Enter', metaKey: true});
        expect(cmdSave.defaultPrevented).toBe(true);
        expect(apply).toHaveBeenCalledTimes(2);

        disabled.value = true;
        await flush();
        keydown({key: 'Enter', ctrlKey: true});
        expect(apply).toHaveBeenCalledTimes(2);

        const esc = keydown({key: 'Escape'});
        expect(esc.defaultPrevented).toBe(true);
        expect(close).toHaveBeenCalledOnce();
    });
});

describe('document user actions: confirmation and task consumers', () => {
    it('opens the actual file-input port from landing and add-file actions while preserving the selected document', async () => {
        const input = find(node => node.tag === 'input' && node.type === 'file');
        await fire(labelled('document.landing.dropAria'), 'click');
        expect(input.click).toHaveBeenCalledOnce();
        await importFiles(file('picked-first.txt'));
        await fire(button('添加文件'), 'click');
        expect(input.click).toHaveBeenCalledTimes(2);
        await fire(input, 'change', {files: [file('picked-second.txt')], value: 'fake-path'});
        expect(input.value).toBe('');
        await vi.waitFor(() => expect(textOf(root)).toContain('picked-second.txt'));
        // 新添加的文件立即成为当前文档；先前的文件留在侧栏文件列表里，可以随时切回。
        expect(textOf(taskbar())).toContain('picked-second.txt');
        expect(textOf(taskbar())).not.toContain('picked-first.txt');
        await selectFile('picked-first.txt');
        expect(textOf(taskbar())).toContain('picked-first.txt');
    });

    it('continues the queue after a file fails and retries only that file through the batch action', async () => {
        await importFiles(file('failed.txt'), file('succeeded.txt'));
        ports.batch.mockRejectedValueOnce(new Error('offline'));
        await fire(button('document.batch.start'), 'click');
        await vi.waitFor(() => expect(textOf(root)).toContain('document.batch.completed {"count":1}'));
        expect(ports.batch.mock.calls.map(call => call[1])).toEqual(['failed.txt', 'succeeded.txt']);
        await selectFile('failed.txt');
        expect(textOf(taskbar())).toContain('翻译中断');
        expect(await activityText()).toContain('offline');
        await fire(button('document.batch.start'), 'click');
        await vi.waitFor(() => expect(textOf(root)).toContain('document.batch.completed {"count":2}'));
        expect(ports.batch.mock.calls.map(call => call[1])).toEqual(['failed.txt', 'succeeded.txt', 'failed.txt']);
        expect(await activityText()).not.toContain('offline');
        await selectFile('succeeded.txt');
        await openProofreadEditor();
        expect(textarea(0).value).toBe('T:Original text.');
    });

    it('protects a partial reviewed file from batch retranslation after a language change', async () => {
        await importFiles(file('partial.txt', 'First\n\nSecond'), file('pending.txt'));
        await edit(0, 'reviewed first');
        await openConfigPopover();
        await fire(labelled('目标语言'), 'change', {value: 'fr'});
        await fire(button('document.batch.start'), 'click');
        expect(textOf(root)).toContain('document.batch.settingsChanged');
        expect(ports.batch).not.toHaveBeenCalled();
        expect(textarea(0).value).toBe('reviewed first');
        await selectFile('pending.txt');
        await openProofreadEditor();
        expect(textarea(0).value).toBe('');
    });

    it('imports via real drag events, reports an unsupported queue entry and removes it without harming the valid file', async () => {
        const zone = labelled('document.landing.dropAria');
        await fire(zone, 'dragover');
        expect(String(zone.props.class)).toContain('dragging');
        await fire(zone, 'dragleave');
        expect(String(zone.props.class)).not.toContain('dragging');
        const drop = new Event('drop', {cancelable: true});
        Object.defineProperty(drop, 'dataTransfer', {value: {files: [file('invalid.exe'), file('valid.txt')]}});
        zone.props.onDrop(drop); await flush();
        await vi.waitFor(() => expect(textOf(root)).toContain('valid.txt'));
        expect(drop.defaultPrevented).toBe(true);
        expect(await activityText()).toContain('暂不支持该文件格式');
        await fire(labelled('document.batch.remove invalid.exe'), 'click');
        expect(textOf(root)).not.toContain('invalid.exe');
        expect(textOf(taskbar())).toContain('valid.txt');
        expect(translateButton().props.disabled).toBe(false);
    });

    it('cancels removal, then confirms the new target without removing the old edited file', async () => {
        await importFiles(file('first.txt'), file('second.txt'));
        await edit(0, 'first reviewed');
        await fire(labelled('document.batch.remove first.txt'), 'click');
        const confirmation = dialog('confirm-document-heading');
        expect(confirmation.open).toBe(true);
        await fire(button('返回文档', confirmation), 'click');
        expect(confirmation.open).toBe(false);
        await selectFile('second.txt'); await edit(0, 'second reviewed');
        await fire(labelled('document.batch.remove second.txt'), 'click');
        await fire(button('document.batch.remove', confirmation), 'click');
        expect(textOf(root)).not.toContain('second.txt');
        await openProofreadEditor();
        expect(textarea(0).value).toBe('first reviewed');
    });

    it('closes a reset confirmation without discarding work, then accepts reset through the real back button', async () => {
        await importFiles(file('reset.txt')); await edit(0, 'keep until confirmed');
        await fire(find(node => node.props['data-testid'] === 'workspace-back-button'), 'click');
        const confirmation = dialog('confirm-document-heading');
        await fire(button('返回文档', confirmation), 'click');
        expect(textarea(0).value).toBe('keep until confirmed');
        await fire(find(node => node.props['data-testid'] === 'workspace-back-button'), 'click');
        await fire(button('打开新文件', confirmation), 'click');
        expect(textOf(root)).toContain('document.landing.title');
        expect(walk(root).some(node => node.tag === 'textarea')).toBe(false);
        await importFiles(file('new.txt'));
        await openProofreadEditor();
        expect(textarea(0).value).toBe('');
    });

    it('restarts only after accepting the settings confirmation and replaces the reviewed result with the new language', async () => {
        await importFiles(file('restart.txt')); await edit(0, 'reviewed');
        await openConfigPopover();
        await fire(labelled('目标语言'), 'change', {value: 'fr'});
        await fire(translateButton(), 'click');
        const confirmation = dialog('confirm-document-heading');
        expect(ports.batch).not.toHaveBeenCalled();
        await fire(button('返回文档', confirmation), 'click');
        expect(textarea(0).value).toBe('reviewed');
        await fire(translateButton(), 'click');
        await fire(button('重新翻译', confirmation), 'click');
        expect(ports.batch).toHaveBeenCalledWith(['Original text.'], 'restart.txt', expect.objectContaining({targetLanguage: 'fr'}));
        expect(textarea(0).value).toBe('T:Original text.');
        expect(textOf(taskbar())).toContain('已完成');
    });

    it('pauses a single document after one real batch, rejects late completion and resumes only unfinished segments', async () => {
        const content = Array.from({length: 18}, (_, i) => `Paragraph ${i}`).join('\n\n');
        await importFiles(file('resume.txt', content));
        const late = deferred<string[]>(['late 16', 'late 17']);
        // 一批 16 段完成并保留，余下两段在暂停之后才返回。
        ports.batch.mockResolvedValueOnce(Array.from({length: 16}, (_, i) => `kept ${i}`)).mockReturnValueOnce(late.promise);
        await fire(translateButton(), 'click');
        expect(ports.batch).toHaveBeenCalledTimes(2);
        expect(ports.batch.mock.calls.map(call => call[0].length)).toEqual([16, 2]);
        expect(labelled('document.translationProgress.label').props['aria-valuenow']).toBe(88);
        await fire(pauseButton(), 'click');
        const signal = ports.batch.mock.calls[1][2].signal;
        expect(signal.aborted).toBe(true);
        late.resolve(['late 16', 'late 17']); await flush();
        expect(textOf(taskbar())).toContain('已暂停');
        await openProofreadEditor();
        expect(textarea(16).value).toBe('');
        await edit(0, 'manual kept');
        await fire(translateButton(), 'click');
        expect(ports.batch.mock.calls.at(-1)![0]).toEqual(['Paragraph 16', 'Paragraph 17']);
        expect(textarea(0).value).toBe('manual kept');
        expect(labelled('document.translationProgress.label').props['aria-valuenow']).toBe(100);
    });

    it('renders a retryable service failure and retries the actual missing document segment', async () => {
        await importFiles(file('retry.txt'));
        ports.batch.mockRejectedValueOnce(new Error('provider offline'));
        await fire(translateButton(), 'click');
        expect(await activityText()).toContain('第 1 段文档翻译失败：provider offline');
        expect(textOf(translateButton())).toBe('document.translationRecovery.retry');
        await fire(translateButton(), 'click');
        expect(textOf(taskbar())).toContain('已完成');
        expect(await activityText()).not.toContain('provider offline');
        expect(ports.batch).toHaveBeenCalledTimes(2);
    });

    it('waits and retries by itself when the service is briefly unavailable, showing why, and only stops with the reason once the budget is spent', async () => {
        let release: (() => void) | undefined; const waits: number[] = [];
        Object.assign(documentRetryBackoff, {maxWaitMs: 120_000, sleep: (milliseconds: number) => new Promise<void>(resolve => {waits.push(milliseconds); release = resolve;})});
        await importFiles(file('busy.txt'));
        ports.batch.mockRejectedValueOnce(new Error('429 rate limited'));
        await fire(translateButton(), 'click');
        // 没有点击任何按钮：页面仍在翻译，并说明正在等待重试及原因。
        await vi.waitFor(async () => expect(await activityText()).toContain('429 rate limited'));
        const waitingText = await activityText();
        expect(waitingText).toContain('翻译服务暂时没有响应，将自动重试'); expect(waitingText).toContain('2s'); expect(waitingText).toContain('document.translationProgress.waitingRetry');
        expect(waits).toEqual([2000]); expect(ports.batch).toHaveBeenCalledTimes(1);
        release!(); await vi.waitFor(() => expect(textOf(taskbar())).toContain('已完成'));
        expect(ports.batch).toHaveBeenCalledTimes(2); expect(await activityText()).not.toContain('429 rate limited');
        // 预算用尽后停下，并给出最后一次失败的原因。
        Object.assign(documentRetryBackoff, {maxWaitMs: 6000, sleep: async (milliseconds: number) => {waits.push(milliseconds);}});
        await importFiles(file('down.txt'));
        ports.batch.mockReset().mockRejectedValue(new Error('service unavailable'));
        await fire(translateButton(), 'click');
        await vi.waitFor(async () => expect(await activityText()).toContain('第 1 段文档翻译失败：service unavailable'));
        expect(waits.slice(1)).toEqual([2000, 4000]); expect(textOf(taskbar())).toContain('翻译中断'); expect(await activityText()).not.toContain('将自动重试');
    });

    it('honors a 90-second rate-limit hint and completes the actual batch automatically without another click', async () => {
        const pendingWait = deferred<void>(undefined), waits: number[] = [];
        Object.assign(documentRetryBackoff, {maxWaitMs: defaultDocumentRetryWaitMs, sleep: (milliseconds: number) => {
            waits.push(milliseconds); return pendingWait.promise;
        }});
        await importFiles(file('long-rate-limit.txt', 'First batched passage.\n\nSecond batched passage.'));
        ports.batch.mockRejectedValueOnce(new TranslationRequestError(serializeTranslationError({
            message: '429 rate limited, retry later', kind: 'rate-limit', retryable: true, statusCode: 429, retryAfterMs: 90_000,
        })));
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(waits).toEqual([90_000]));
        const waitingText = await activityText();
        expect(waitingText).toContain('document.translationProgress.waitingRetry');
        expect(waitingText).toContain('将自动重试');
        expect(waitingText).toContain('90s');
        expect(pauseButton().props.disabled).not.toBe(true);
        expect(ports.batch).toHaveBeenCalledOnce();
        pendingWait.resolve();
        await vi.waitFor(() => expect(textOf(taskbar())).toContain('已完成'));
        expect(ports.batch).toHaveBeenCalledTimes(2);
        expect(ports.batch.mock.calls[1][0]).toEqual(['First batched passage.', 'Second batched passage.']);
        await openProofreadEditor();
        expect(textarea(0).value).toBe('T:First batched passage.');
        expect(textarea(1).value).toBe('T:Second batched passage.');
        expect(await activityText()).not.toContain('将自动重试');
    });

    it('pauses a long rate-limit wait immediately and never sends a late retry even when the test sleep ignores abort', async () => {
        const pendingWait = deferred<void>(undefined); let waitingSignal: AbortSignal | undefined;
        Object.assign(documentRetryBackoff, {maxWaitMs: defaultDocumentRetryWaitMs, sleep: (_milliseconds: number, signal?: AbortSignal) => {
            waitingSignal = signal; return pendingWait.promise;
        }});
        await importFiles(file('pause-long-wait.txt'));
        ports.batch.mockRejectedValueOnce(new TranslationRequestError(serializeTranslationError({
            message: '429 wait for quota', kind: 'rate-limit', retryable: true, statusCode: 429, retryAfterMs: 90_000,
        })));
        await fire(translateButton(), 'click');
        await vi.waitFor(async () => expect(await activityText()).toContain('90s'));
        await fire(pauseButton(), 'click');
        expect(waitingSignal?.aborted).toBe(true);
        expect(textOf(taskbar())).toContain('已暂停');
        expect(await activityText()).not.toContain('将自动重试');
        expect(textOf(translateButton())).toBe('继续翻译');
        pendingWait.resolve(); await flush();
        expect(ports.batch).toHaveBeenCalledOnce();
        await openProofreadEditor();
        expect(textarea(0).value).toBe('');
        expect(textOf(taskbar())).toContain('已暂停');
    });

    it('uses the ten-minute document waiting budget without spending ten real minutes', async () => {
        expect(defaultDocumentRetryWaitMs).toBe(600_000);
        expect(defaultDocumentRetryDurationMs).toBe(600_000);
        const waits: number[] = [];
        Object.assign(documentRetryBackoff, {maxWaitMs: defaultDocumentRetryWaitMs, sleep: async (milliseconds: number) => {waits.push(milliseconds);}});
        await importFiles(file('ten-minute-budget.txt'));
        ports.batch.mockRejectedValue(new Error('503 service temporarily unavailable'));
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(textOf(taskbar())).toContain('翻译中断'));
        expect(waits.reduce((total, milliseconds) => total + milliseconds, 0)).toBe(600_000);
        expect(Math.max(...waits)).toBeLessThanOrEqual(60_000);
        expect(waits.some(milliseconds => milliseconds === 60_000)).toBe(true);
        expect(ports.batch).toHaveBeenCalledTimes(waits.length + 1);
        expect(textOf(taskbar())).not.toContain('将自动重试');
    });

    it('turns a typed disabled-service result into pause before the configuration broadcast arrives', async () => {
        await importFiles(file('disabled.txt'));
        ports.batch.mockRejectedValueOnce(new TranslationRequestError(serializeTranslationError({
            code: 'TRANSLATION_DISABLED', message: 'paused remotely', retryable: false,
        })));
        await fire(translateButton(), 'click');
        expect(textOf(taskbar())).toContain('已暂停');
        expect(textOf(taskbar())).not.toContain('翻译失败');
        broadcast({on: false}); await flush();
        expect(translateButton().props.disabled).toBe(true);
    });

    it('preserves each file status through queue pause, switching and a real resume', async () => {
        await importFiles(file('queue-first.txt'), file('queue-second.txt'));
        await fire(button('document.batch.queue · 2+'), 'click');
        const pending = deferred<string[]>(['late']); ports.batch.mockReturnValueOnce(pending.promise);
        await fire(button('document.batch.start'), 'click');
        expect(labelled('document.batch.remove queue-first.txt').props.disabled).toBe(true);
        await fire(button('document.batch.pause'), 'click');
        await selectFile('queue-second.txt');
        pending.resolve(['late']); await flush();
        await openProofreadEditor();
        expect(textarea(0).value).toBe('');
        await selectFile('queue-first.txt');
        expect(textOf(taskbar())).toContain('已暂停');
        await fire(button('document.batch.start'), 'click');
        await vi.waitFor(() => expect(textOf(root)).toContain('document.batch.completed {"count":2}'));
        await selectFile('queue-first.txt');
        expect(textOf(taskbar())).toContain('已完成');
        await openProofreadEditor();
        expect(textarea(0).value).toBe('T:Original text.');
        expect(ports.batch).toHaveBeenCalledTimes(3);
    });

    it('finishes the in-flight file with its settings snapshot and stops the queue on an external language change', async () => {
        await importFiles(file('snapshot-first.txt'), file('snapshot-second.txt'));
        const pending = deferred<string[]>(['first snapshot']); ports.batch.mockReturnValueOnce(pending.promise);
        await fire(button('document.batch.start'), 'click');
        const language = ports.batch.mock.calls[0][2].targetLanguage;
        broadcast({to: 'fr'}); await flush(); pending.resolve(['first snapshot']); await flush();
        expect(textOf(root)).toContain('document.batch.externalSettings');
        expect(ports.batch).toHaveBeenCalledOnce();
        expect(language).not.toBe('fr');
        await openProofreadEditor();
        expect(textarea(0).value).toBe('first snapshot');
        await selectFile('snapshot-second.txt');
        expect(textOf(taskbar())).not.toContain('已完成');
        expect(textOf(translateButton())).toBe('开始翻译');
        await fire(translateButton(), 'click');
        expect(ports.batch.mock.calls.at(-1)![2].targetLanguage).toBe('fr');
    });

    it('emits save-memory and promote-glossary actions from DocumentSegmentEditor and renders per-segment busy/feedback', async () => {
        const parsed = await parseDocument('terms.txt', 'Transformer');
        const onSaveMemory = vi.fn();
        const onPromoteGlossary = vi.fn();
        const busyIds = ref<ReadonlySet<number>>(new Set());
        const feedback = ref<Record<number, {kind: 'success' | 'error'; text: string}>>({});
        const mountRoot = host('div');
        const app = renderer.createApp({
            render: () => h(DocumentSegmentEditor, {
                document: parsed,
                translations: ['变换器'],
                disabled: false,
                canSaveMemory: true,
                canPromoteGlossary: true,
                busyMemorySegmentIds: busyIds.value,
                segmentMemoryFeedback: feedback.value,
                onSaveMemory,
                onPromoteGlossary,
            }),
        });
        apps.push(app);
        app.mount(mountRoot);
        await flush();

        const saveBtn = find(node => node.props['data-testid'] === 'segment-save-memory', mountRoot);
        const promoteBtn = find(node => node.props['data-testid'] === 'segment-promote-glossary', mountRoot);
        await fire(saveBtn, 'click');
        await fire(promoteBtn, 'click');
        expect(onSaveMemory).toHaveBeenCalledWith(0);
        expect(onPromoteGlossary).toHaveBeenCalledWith(0);

        busyIds.value = new Set([0]);
        feedback.value = {0: {kind: 'success', text: 'Saved'}};
        await flush();
        expect(find(node => node.props['data-testid'] === 'segment-save-memory', mountRoot).props.disabled).toBe(true);
        expect(find(node => node.props['data-testid'] === 'segment-promote-glossary', mountRoot).props.disabled).toBe(true);
        const okFeedback = find(node => node.props['data-testid'] === 'segment-memory-feedback', mountRoot);
        expect(okFeedback.props.role).toBe('status');
        expect(textOf(okFeedback)).toBe('Saved');

        busyIds.value = new Set();
        feedback.value = {0: {kind: 'error', text: 'Failed'}};
        await flush();
        const errFeedback = find(node => node.props['data-testid'] === 'segment-memory-feedback', mountRoot);
        expect(errFeedback.props.role).toBe('alert');
        expect(textOf(errFeedback)).toBe('Failed');
    });

    it('supports unified split-button direct download, mutual menu exclusion, Escape/outside dismissal, and full retranslation', async () => {
        await importFiles(file('split-demo.txt', 'First paragraph.\n\nSecond paragraph.'));
        await fire(translateButton(), 'click');
        await vi.waitFor(() => expect(ports.batch).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(find(node => node.props['data-testid'] === 'download-split-primary', taskbar()).props.disabled).toBe(false));

        // 1. Direct click on Download split primary exports bilingual immediately without opening modal.
        await fire(find(node => node.props['data-testid'] === 'download-split-primary', taskbar()), 'click');
        await vi.waitFor(() => expect(blobs).toHaveLength(1));
        expect(anchors[0].download).toBe('split-demo.bilingual.txt');
        expect(dialog('download-document-heading').open).toBe(false);
        const bilingualContent = await blobs[0].text();
        expect(bilingualContent).toContain('First paragraph.');
        expect(bilingualContent).toContain('T:First paragraph.');

        // 2. Download caret opens menu; clicking More menu enforces mutual exclusion.
        await fire(find(node => node.props['data-testid'] === 'download-split-caret', taskbar()), 'click');
        expect(walk(root).some(node => node.props['data-testid'] === 'download-split-menu')).toBe(true);
        await fire(find(node => node.props['data-testid'] === 'workspace-more-button', taskbar()), 'click');
        expect(walk(root).some(node => node.props['data-testid'] === 'download-split-menu')).toBe(false);
        expect(walk(root).some(node => node.props['data-testid'] === 'workspace-more-menu')).toBe(true);

        // 3. Escape dismisses open menu without exiting focus mode.
        const moreMenu = find(node => node.props['data-testid'] === 'workspace-more-menu');
        const escEvent = Object.assign(new Event('keydown', {cancelable: true}), {key: 'Escape'});
        moreMenu.props.onKeydown(escEvent);
        await flush();
        expect(walk(root).some(node => node.props['data-testid'] === 'workspace-more-menu')).toBe(false);

        // 4. Outside pointerdown dismisses open split menu.
        await fire(find(node => node.props['data-testid'] === 'download-split-caret', taskbar()), 'click');
        expect(walk(root).some(node => node.props['data-testid'] === 'download-split-menu')).toBe(true);
        win.dispatchEvent(new Event('pointerdown'));
        await flush();
        expect(walk(root).some(node => node.props['data-testid'] === 'download-split-menu')).toBe(false);

        // 5. Download caret menu can export translated-only directly.
        await fire(find(node => node.props['data-testid'] === 'download-split-caret', taskbar()), 'click');
        await fire(find(node => node.props['data-testid'] === 'download-menu-translated', taskbar()), 'click');
        await vi.waitFor(() => expect(blobs).toHaveLength(2));
        expect(anchors[1].download).toBe('split-demo.translated.txt');
        const translatedContent = await blobs[1].text();
        expect(translatedContent).toContain('T:First paragraph.');
        expect(translatedContent).not.toContain('\nFirst paragraph.');

        // 6. Dedicated translate split button stays visible on completed docs; its caret menu runs full retranslation.
        ports.batch.mockImplementationOnce(async (sources: string[]) => sources.map(source => `R:${source}`));
        expect(textOf(find(node => node.props['data-testid'] === 'translate-split-primary', taskbar()))).toBe('重新翻译');
        await fire(find(node => node.props['data-testid'] === 'translate-split-caret', taskbar()), 'click');
        await fire(find(node => node.props['data-testid'] === 'translate-menu-retranslate-all', taskbar()), 'click');
        await vi.waitFor(() => expect(ports.batch).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(textOf(taskbar())).toContain('已完成'));
        await openProofreadEditor();
        expect(textarea(0).value).toBe('R:First paragraph.');
        expect(textarea(1).value).toBe('R:Second paragraph.');
    });

    it('renders compact language tags and service name in the preset pill while keeping full labels in tooltip', async () => {
        const setLang = async (ui: 'zh-CN' | 'zh-TW' | 'en-US', from: string, to: string) => {
            apps.pop()!.unmount();
            ports.config.uiLanguage = ui;
            ports.config.from = from;
            ports.config.to = to;
            mount();
            await flush();
            await importFiles(file('compact-pill.txt', 'Hello world.'));
        };
        const pill = () => find(node => node.props['data-testid'] === 'workspace-config-pill', taskbar());

        await setLang('zh-CN', 'en', 'zh-Hans');
        expect(textOf(pill())).toContain('英 → 简中');
        expect(pill().props.title).toContain('简体中文');

        await setLang('zh-CN', 'auto', 'zh-Hans');
        expect(textOf(pill())).toContain('→ 简中');

        await setLang('zh-CN', 'pt', 'auto');
        expect(textOf(pill())).toContain('PT → 自动');

        await setLang('zh-TW', 'ko', 'zh-Hans');
        expect(textOf(pill())).toContain('韓 → 簡中');

        await setLang('en-US', 'en', 'zh-Hans');
        expect(textOf(pill())).toContain('EN → ZH');

        await setLang('en-US', 'ja', 'zh-Hant');
        expect(textOf(pill())).toContain('JA → ZH-TW');

        await setLang('en-US', 'auto', 'pt');
        expect(textOf(pill())).toContain('→ PT');

        await setLang('en-US', 'en', 'auto');
        expect(textOf(pill())).toContain('EN → AUTO');
    });
});
