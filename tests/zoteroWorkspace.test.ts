/**
 * @file tests/zoteroWorkspace.test.ts
 * 文件职责：在 Linkedom 中执行真实 Vue Zotero 工作台，验证设置、队列、国际化、无障碍下拉与选区笔记的用户流程。
 * 主要内容：只替换 PDF/网络引擎与 Zotero 文件端口，覆盖设置下拉滚动条防失焦、语言码检索、防抖自动保存、串行化入队、轻量选区元数据、自动划词、复制译文、密钥显隐、连接测试、中英文切换、跨 Realm 错误与批量任务控制。
 * 模块边界：不启动 Zotero、不联网、不写入实际文献库，不把 DOM 测试当作原生客户端验收。
 */
import vm from 'node:vm';
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {defaultSettings} from '../integrations/zotero/settings';
import {createZoteroHost} from '../integrations/zotero/platform';
import type {AttachmentMeta, AttachmentSource, TranslationSettings, ZoteroEngine, ZoteroHost} from '../integrations/zotero/contracts';

const fixture = vi.hoisted(() => ({engine: undefined as ZoteroEngine | undefined, testConnection: vi.fn()}));
vi.mock('../integrations/zotero/translation', async importOriginal => {
    const actual = await importOriginal<typeof import('../integrations/zotero/translation')>();
    return {...actual, testZoteroTranslationConnection: fixture.testConnection};
});

let win: any;
let doc: Document;
let host: ZoteroHost;
let runtime: typeof import('vue');
const source = (): AttachmentSource => ({id: 12, libraryID: 1, key: 'PDFKEY', title: 'Paper',
    fileName: 'paper.pdf', bytes: new Uint8Array([1, 2]), fingerprint: 'hash-a',
    sourceURI: 'zotero://open-pdf/library/items/PDFKEY'});
const meta = (): AttachmentMeta => ({id: 12, libraryID: 1, key: 'PDFKEY', title: 'Paper',
    fileName: 'paper.pdf', sourceURI: 'zotero://open-pdf/library/items/PDFKEY'});
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no;});
    return {promise, resolve, reject};
}
async function settle() {
    for (let index = 0; index < 8; index++) {await Promise.resolve(); await runtime.nextTick();}
}
const namedButton = (text: string): HTMLButtonElement => {
    const result = Array.from(doc.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent === text);
    expect(result, `button ${text}`).toBeDefined(); return result!;
};
function click(element: Element) {element.dispatchEvent(new win.Event('click', {bubbles: true}));}
function selectControl(label: string): HTMLButtonElement {
    const title = Array.from(doc.querySelectorAll('label[for]')).find(element => element.textContent === label);
    expect(title, label).toBeDefined();
    const control = doc.getElementById(title!.getAttribute('for')!) as HTMLButtonElement;
    expect(control?.getAttribute('role')).toBe('combobox');
    return control;
}
function selectValue(label: string) {
    return selectControl(label).querySelector('.dropdown-label')?.textContent;
}
async function select(label: string, optionLabel: string) {
    const control = selectControl(label);
    click(control);
    await settle();
    const menu = doc.getElementById(control.getAttribute('aria-controls')!)!;
    const option = Array.from(menu.querySelectorAll('[role="option"]')).find(
        element => (element.querySelector('.dropdown-option-label')?.textContent ?? element.textContent) === optionLabel,
    );
    expect(option, optionLabel).toBeDefined();
    click(option!);
    await settle();
}
async function press(control: HTMLButtonElement, key: string) {
    const event = new win.Event('keydown', {bubbles: true, cancelable: true});
    Object.defineProperty(event, 'key', {value: key});
    control.dispatchEvent(event);
    await settle();
    return event;
}
function input(label: string, value: string) {
    const element = Array.from(doc.querySelectorAll('label')).find(element => element.querySelector('span')?.textContent === label)?.querySelector('input');
    expect(element, label).toBeDefined(); element!.value = value;
    element!.dispatchEvent(new win.Event('input', {bubbles: true}));
}
async function attach(options: Record<string, unknown> = {}) {
    win.arguments = [{host, engine: fixture.engine, ...options}];
    runtime = await import('vue');
    await import('../integrations/zotero/workspace'); await settle();
    await vi.waitFor(() => expect(win.FluentReadWorkspace).toBeDefined());
    return win.FluentReadWorkspace as {receive(options: Record<string, unknown>): void; dispose(): Promise<void>};
}

beforeEach(() => {
    vi.resetModules();
    fixture.testConnection.mockReset().mockResolvedValue('你好');
    const parsed = parseHTML('<html><body><div id="fluentread-workspace"></div></body></html>');
    win = parsed.window; doc = win.document;
    for (const [key, value] of Object.entries({window: win, document: doc, Element: win.Element,
        HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node, Event: win.Event})) vi.stubGlobal(key, value);
    fixture.engine = {
        parse: vi.fn(async () => ({fileName: 'paper.pdf', format: 'pdf' as const, label: 'PDF', parts: [],
            segments: [{id: 0, source: 'A paragraph', contextLabel: '第 1 页'}]})),
        translate: vi.fn(async (_document, _settings, _signal, _initial, commit) => {commit(0, '译文'); return ['译文'];}),
        export: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
        selection: vi.fn(async () => '选区译文'), release: vi.fn(),
    };
    host = {
        loadSettings: vi.fn(async () => ({...defaultSettings, autoOpen: false})), saveSettings: vi.fn(async () => {}),
        loadTasks: vi.fn(async () => []), saveTasks: vi.fn(async () => {}),
        selectedAttachments: vi.fn(async () => [source()]), readAttachment: vi.fn(async () => source()),
        saveOutput: vi.fn(async () => 99), saveNote: vi.fn(async () => 101),
        openAttachment: vi.fn(async () => {}), openSource: vi.fn(async () => {}), notify: vi.fn(),
    };
});
afterEach(async () => {
    vi.useRealTimers();
    await win.FluentReadWorkspace?.dispose();
    delete win.FluentReadWorkspace;
    vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('Zotero Vue workspace user flows', () => {
    it('prevents mousedown blur on the dropdown menu container (scrollbar-safe) and dismisses on outside pointer or window blur', async () => {
        await attach();
        const output = selectControl('输出');
        await press(output, 'End');
        const menu = doc.getElementById(output.getAttribute('aria-controls')!)!;
        const mousedown = new win.Event('mousedown', {bubbles: true, cancelable: true});
        menu.dispatchEvent(mousedown);
        expect(mousedown.defaultPrevented).toBe(true);
        menu.dispatchEvent(new win.Event('pointerdown', {bubbles: true}));
        await settle();
        expect(output.getAttribute('aria-expanded')).toBe('true');
        doc.querySelector('h1')!.dispatchEvent(new win.Event('pointerdown', {bubbles: true}));
        await settle();
        expect(output.getAttribute('aria-expanded')).toBe('false');
        expect(selectValue('输出')).toBe('双语 PDF');

        await press(output, 'End');
        win.dispatchEvent(new win.Event('blur'));
        await settle();
        expect(output.getAttribute('aria-expanded')).toBe('false');
        expect(selectValue('输出')).toBe('双语 PDF');
        click(namedButton('翻译设置')); await settle();
        click(namedButton('保存设置')); await settle();
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({output: 'bilingual'}));
    });

    it('navigates and confirms settings by keyboard including language-code typeahead, keeping current choice on dismissal', async () => {
        await attach();
        const output = selectControl('输出');
        const activeOption = (control: HTMLButtonElement) =>
            doc.getElementById(control.getAttribute('aria-activedescendant')!)?.textContent;

        await press(output, 'Enter');
        expect(output.getAttribute('aria-expanded')).toBe('true');
        expect(activeOption(output)).toBe('双语 PDF');
        await press(output, 'End');
        expect(activeOption(output)).toBe('仅译文 PDF');
        expect(selectValue('输出')).toBe('双语 PDF');
        await press(output, 'Escape');
        expect(output.getAttribute('aria-expanded')).toBe('false');
        expect(output.hasAttribute('aria-activedescendant')).toBe(false);
        expect(selectValue('输出')).toBe('双语 PDF');

        await press(output, 'Home');
        await press(output, 'ArrowDown');
        await press(output, 'ArrowUp');
        expect(activeOption(output)).toBe('双语 PDF');
        await press(output, 'ArrowDown');
        await press(output, ' ');
        expect(selectValue('输出')).toBe('仅译文 PDF');
        expect(doc.querySelector('[role="listbox"]')).toBeNull();

        const target = selectControl('译文');
        await press(target, 'j');
        expect(activeOption(target)).toBe('日本語');
        await press(target, 'f');
        expect(activeOption(target)).toBe('Français');
        expect((await press(target, 'Tab')).defaultPrevented).toBe(false);
        expect(target.getAttribute('aria-expanded')).toBe('false');
        target.dispatchEvent(new win.Event('blur'));
        await settle();
        expect(target.getAttribute('aria-expanded')).toBe('false');
        expect(selectValue('译文')).toBe('简体中文');
    });

    it('auto-persists toolbar language and output changes after debounce', async () => {
        vi.useFakeTimers();
        await attach();
        await select('译文', '日本語');
        await select('输出', '仅译文 PDF');
        expect(host.saveSettings).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(450);
        await settle();
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({targetLanguage: 'ja', output: 'translated'}));
    });

    it('serializes concurrent toolbar enqueue and receive({initialSelection: true}) without dropping requests', async () => {
        const firstSelect = deferred<AttachmentSource[]>();
        vi.mocked(host.selectedAttachments)
            .mockReturnValueOnce(firstSelect.promise)
            .mockResolvedValueOnce([{...source(), id: 13, key: 'SECOND', title: 'Second Paper'}]);
        vi.mocked(host.readAttachment).mockImplementation(async id => ({...source(), id, key: id === 12 ? 'PDFKEY' : 'SECOND'}));
        const workspace = await attach();
        click(namedButton('翻译所选文献')); await settle();
        workspace.receive({initialSelection: true});
        firstSelect.resolve([source()]);
        await vi.waitFor(() => expect(host.saveOutput).toHaveBeenCalledTimes(2));
    });

    it('uses lightweight readAttachmentMeta for selection translation and supports autoTranslate and clipboard copy', async () => {
        const writeText = vi.fn(async () => {});
        vi.stubGlobal('navigator', {clipboard: {writeText}});
        host.readAttachmentMeta = vi.fn(async () => meta());
        await attach({selection: {attachmentID: 12, text: 'Quick excerpt', page: 4}, autoTranslate: true});
        await vi.waitFor(() => expect(doc.querySelector('.selection-result')?.textContent).toBe('选区译文'));
        expect(host.readAttachmentMeta).toHaveBeenCalledOnce();
        expect(host.readAttachment).not.toHaveBeenCalled();
        click(namedButton('复制译文')); await settle();
        expect(writeText).toHaveBeenCalledWith('选区译文');
        expect(namedButton('已复制')).toBeDefined();
        click(namedButton('保存为双语笔记')); await settle();
        expect(host.readAttachment).not.toHaveBeenCalled();
        expect(host.saveNote).toHaveBeenCalledOnce();
        expect(vi.mocked(host.saveNote).mock.calls[0][1].fingerprint).toBeUndefined();
    });

    it('supports API key visibility toggle, thinkingEffort, pdfPresentation, and test connection in Settings', async () => {
        await attach();
        click(namedButton('翻译设置')); await settle();
        await select('翻译服务', '自定义模型接口');
        await select('PDF 排版模式', '流畅重排');
        await select('思考深度', '高');
        input('模型服务地址', 'https://model.example/v1');
        input('模型名称', 'academic-model');
        input('API 密钥（仅保存在本机）', 'secret-demo-key');
        const keyInput = Array.from(doc.querySelectorAll('label'))
            .find(el => el.querySelector('span')?.textContent === 'API 密钥（仅保存在本机）')!.querySelector('input')!;
        expect(keyInput.getAttribute('type')).toBe('password');
        click(namedButton('显示')); await settle();
        expect(keyInput.getAttribute('type')).toBe('text');
        click(namedButton('隐藏')); await settle();
        expect(keyInput.getAttribute('type')).toBe('password');

        click(namedButton('测试连接')); await settle();
        expect(fixture.testConnection).toHaveBeenCalledWith(
            expect.objectContaining({service: 'compatible', thinkingEffort: 'high', pdfPresentation: 'readable'}),
            {},
            expect.any(AbortSignal),
        );
        expect(doc.querySelector('[role="status"]')?.textContent).toContain('连接成功：你好');
    });

    it('renders full English workspace UI when host.locale is en-US', async () => {
        host.locale = 'en-US';
        await attach();
        expect(doc.documentElement.lang).toBe('en');
        expect(doc.querySelector('h1')?.textContent).toBe('FluentRead');
        expect(namedButton('Settings')).toBeDefined();
        expect(namedButton('Translate Selected')).toBeDefined();
    });

    it('silences cross-realm vm AbortError and surfaces cross-realm vm Error in safe()', async () => {
        await attach();
        vi.mocked(host.selectedAttachments).mockRejectedValueOnce(vm.runInNewContext('Object.assign(new Error("silent abort"), {name: "AbortError"})'));
        click(namedButton('翻译所选文献')); await settle();
        expect(doc.querySelector('[role="alert"]')).toBeNull();

        vi.mocked(host.selectedAttachments).mockRejectedValueOnce(vm.runInNewContext('new Error("cross-realm host error")'));
        click(namedButton('翻译所选文献')); await settle();
        expect(doc.querySelector('[role="alert"]')?.textContent).toBe('cross-realm host error');
    });

    it('displays non-blocking scanned-page warnings and supports individual task deletion', async () => {
        vi.mocked(fixture.engine!.parse).mockResolvedValueOnce({
            fileName: 'paper.pdf', format: 'pdf', label: 'PDF', parts: [],
            segments: [{id: 0, source: 'A paragraph', contextLabel: '第 1 页'}],
            binary: {
                kind: 'pdf', bytes: new Uint8Array([1]),
                pages: [
                    {pageNumber: 1, width: 10, height: 10, segmentIndexes: [0], blocks: [], scanned: false},
                    {pageNumber: 2, width: 10, height: 10, segmentIndexes: [], blocks: [], scanned: true},
                ],
            },
        });
        await attach();
        click(namedButton('翻译所选文献')); await settle();
        await vi.waitFor(() => expect(doc.querySelector('.task-warning')?.textContent).toContain('1 页纯图/扫描页'));
        click(namedButton('删除')); await settle();
        expect(doc.querySelectorAll('.task')).toHaveLength(0);
    });

    it.each(['settings-save', 'attachment-read'])('keeps accepted selection settings across %s and later draft edits', async stage => {
        const saving = deferred<void>(), reading = deferred<AttachmentSource>();
        if (stage === 'settings-save') vi.mocked(host.saveSettings).mockReturnValueOnce(saving.promise);
        else vi.mocked(host.readAttachment).mockReturnValueOnce(reading.promise);
        await attach({selection: {attachmentID: 12, text: 'Accepted source', page: 2}});
        await select('译文', '日本語');
        click(namedButton('翻译选中文字')); await settle();
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({targetLanguage: 'ja'}));
        if (stage === 'attachment-read') expect(host.readAttachment).toHaveBeenCalledOnce();
        await select('译文', 'Français');
        saving.resolve(); reading.resolve(source()); await settle();
        expect(fixture.engine!.selection).toHaveBeenCalledWith('Accepted source', expect.objectContaining({targetLanguage: 'ja'}), expect.any(AbortSignal));
        expect(selectValue('译文')).toBe('Français');
        click(namedButton('保存为双语笔记')); await settle();
        expect(vi.mocked(host.saveNote).mock.calls[0][1].settings.targetLanguage).toBe('ja');
    });

    it('captures document settings before attachment selection and persistence both yield', async () => {
        const selecting = deferred<AttachmentSource[]>(), saving = deferred<void>();
        vi.mocked(host.selectedAttachments).mockReturnValueOnce(selecting.promise);
        vi.mocked(host.saveSettings).mockReturnValueOnce(saving.promise);
        await attach(); await select('译文', '日本語');
        click(namedButton('翻译所选文献')); await settle();
        await select('译文', 'Français'); selecting.resolve([source()]); await settle();
        await select('译文', 'Deutsch / German / 德语'); saving.resolve(); await settle();
        await vi.waitFor(() => expect(host.saveOutput).toHaveBeenCalledOnce());
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({targetLanguage: 'ja'}));
        expect(vi.mocked(fixture.engine!.translate).mock.calls[0][1].targetLanguage).toBe('ja');
        expect(selectValue('译文')).toBe('Deutsch / German / 德语');
    });

    it('keeps a document action snapshot when a later settings save commits first', async () => {
        const saving = deferred<void>();
        vi.mocked(host.saveSettings).mockReturnValueOnce(saving.promise);
        await attach(); await select('译文', '日本語');
        click(namedButton('翻译所选文献')); await settle();
        await select('译文', 'Français'); click(namedButton('翻译设置')); await settle();
        click(namedButton('保存设置')); await settle();
        saving.resolve(); await settle();
        await vi.waitFor(() => expect(host.saveOutput).toHaveBeenCalledOnce());
        expect(vi.mocked(host.saveSettings).mock.calls.map(([value]) => value.targetLanguage)).toEqual(['ja', 'fr']);
        expect(vi.mocked(fixture.engine!.translate).mock.calls[0][1].targetLanguage).toBe('ja');
        expect(vi.mocked(host.saveOutput).mock.calls[0][1].settings.targetLanguage).toBe('ja');
    });

    it.each(['draft', 'failed-save'])('uses committed service credentials for later queued documents after a newer %s', async action => {
        const committed = {...defaultSettings, autoOpen: false, service: 'compatible' as const,
            endpoint: 'https://one.test/v1/chat/completions', model: 'original-model', apiKey: 'synthetic-committed-key'};
        vi.mocked(host.loadSettings).mockResolvedValue(committed);
        vi.mocked(host.selectedAttachments).mockResolvedValue([source(), {...source(), id: 13, key: 'SECOND'}]);
        vi.mocked(host.readAttachment).mockImplementation(async id => ({...source(), id, key: id === 12 ? 'PDFKEY' : 'SECOND'}));
        const exporting = deferred<Uint8Array>();
        vi.mocked(fixture.engine!.export).mockReturnValueOnce(exporting.promise);
        await attach(); click(namedButton('翻译所选文献')); await settle();
        await vi.waitFor(() => expect(fixture.engine!.export).toHaveBeenCalledOnce());
        click(namedButton('翻译设置')); await settle();
        input('模型服务地址', 'https://two.test/v1'); input('API 密钥（仅保存在本机）', 'synthetic-unsaved-key'); await settle();
        if (action === 'failed-save') {
            vi.mocked(host.saveSettings).mockRejectedValueOnce(new Error('Controlled persistence failure'));
            click(namedButton('保存设置')); await settle();
        }
        exporting.resolve(new Uint8Array([37, 80, 68, 70])); await settle();
        await vi.waitFor(() => {
            const latest = vi.mocked(host.saveTasks).mock.calls.at(-1)?.[0] ?? [];
            expect(latest).toHaveLength(2);
            expect(latest.every(task => task.state === 'completed' || task.state === 'failed')).toBe(true);
        });
        expect(vi.mocked(host.saveTasks).mock.calls.at(-1)![0].map(task => task.state)).toEqual(['completed', 'completed']);
        expect(vi.mocked(fixture.engine!.translate).mock.calls.map(call => call[1])).toEqual([
            expect.objectContaining({endpoint: committed.endpoint, apiKey: committed.apiKey}),
            expect.objectContaining({endpoint: committed.endpoint, apiKey: committed.apiKey}),
        ]);
    });

    it('renders an empty workspace and requires a deliberate translation action', async () => {
        await attach();
        expect(doc.querySelector('h1')?.textContent).toBe('流畅阅读');
        expect(doc.body.textContent).toContain('从一篇论文开始');
        expect(selectValue('译文')).toBe('简体中文');
        expect(host.selectedAttachments).not.toHaveBeenCalled();
        expect(fixture.engine!.selection).not.toHaveBeenCalled();
        expect(fixture.engine!.translate).not.toHaveBeenCalled();
    });

    it('persists normalized language and service settings before translating selected literature', async () => {
        await attach();
        await select('原文', 'English'); await select('译文', '日本語');
        click(namedButton('翻译设置')); await settle();
        await select('翻译服务', '自定义模型接口');
        input('模型服务地址', 'https://model.example/v1'); input('模型名称', 'academic-model');
        input('API 密钥（仅保存在本机）', 'workspace-test-key');
        click(namedButton('← 返回')); await settle();
        const saving = deferred<void>(); vi.mocked(host.saveSettings).mockReturnValueOnce(saving.promise);
        click(namedButton('翻译所选文献')); await settle();
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({sourceLanguage: 'en', targetLanguage: 'ja',
            service: 'compatible', endpoint: 'https://model.example/v1/chat/completions', model: 'academic-model'}));
        expect(host.readAttachment).not.toHaveBeenCalled();
        expect(fixture.engine!.translate).not.toHaveBeenCalled();
        saving.resolve(); await settle();
        await vi.waitFor(() => expect(host.saveOutput).toHaveBeenCalledOnce());
        expect(vi.mocked(fixture.engine!.translate).mock.calls[0][1]).toMatchObject({targetLanguage: 'ja', service: 'compatible', model: 'academic-model'});
        expect(vi.mocked(host.saveSettings).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(host.readAttachment).mock.invocationCallOrder[0]);
    });

    it('renders selected source and model results as text and saves only one note on a double click', async () => {
        const text = '<img src=x onerror=alert(1)> original';
        const result = '<script>unexpected()</script> translated';
        vi.mocked(fixture.engine!.selection).mockResolvedValue(result);
        await attach({selection: {attachmentID: 12, text, page: 3}});
        click(namedButton('翻译选中文字')); await settle();
        expect(doc.querySelector('.selection-source')?.textContent).toBe(text);
        expect(doc.querySelector('.selection-result')?.textContent).toBe(result);
        expect(doc.querySelector('img, script')).toBeNull();
        const saved = deferred<number>(); vi.mocked(host.saveNote).mockReturnValueOnce(saved.promise);
        const button = namedButton('保存为双语笔记'); click(button); click(button); await settle();
        expect(host.saveNote).toHaveBeenCalledOnce();
        const html = vi.mocked(host.saveNote).mock.calls[0][2];
        expect(html).toContain('&lt;img'); expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('?page=3'); expect(html).not.toContain('<script>');
        saved.resolve(101); await settle();
        expect(namedButton('笔记已保存').disabled).toBe(true);
    });

    it('aborts replaced selections and ignores late results after receiving another selection', async () => {
        const pending = deferred<string>(); vi.mocked(fixture.engine!.selection).mockReturnValueOnce(pending.promise);
        const workspace = await attach({selection: {attachmentID: 12, text: 'First source'}});
        click(namedButton('翻译选中文字')); await settle();
        const signal = vi.mocked(fixture.engine!.selection).mock.calls[0][2];
        workspace.receive({selection: {attachmentID: 12, text: 'Second source', page: 2}}); await settle();
        expect(signal.aborted).toBe(true); pending.resolve('Late first translation'); await settle();
        expect(doc.querySelector('.selection-source')?.textContent).toBe('Second source');
        expect(doc.querySelector('.selection-result')).toBeNull();
        click(namedButton('翻译选中文字')); await settle();
        expect(doc.querySelector('.selection-result')?.textContent).toBe('选区译文');
    });

    it('aborts a selection when its panel closes and does not restore a late response', async () => {
        const pending = deferred<string>(); vi.mocked(fixture.engine!.selection).mockReturnValueOnce(pending.promise);
        await attach({selection: {attachmentID: 12, text: 'Source'}});
        click(namedButton('翻译选中文字')); await settle();
        const signal = vi.mocked(fixture.engine!.selection).mock.calls[0][2];
        click(namedButton('关闭')); await settle(); expect(signal.aborted).toBe(true);
        pending.resolve('Late translation'); await settle();
        expect(doc.querySelector('.selection-source, .selection-result')).toBeNull();
        expect(host.saveNote).not.toHaveBeenCalled();
    });

    it.each(['replace', 'cancel'])('ignores a late selection rejection after %s', async action => {
        const pending = deferred<string>(); vi.mocked(fixture.engine!.selection).mockReturnValueOnce(pending.promise);
        const workspace = await attach({selection: {attachmentID: 12, text: 'First source'}});
        click(namedButton('翻译选中文字')); await settle();
        const signal = vi.mocked(fixture.engine!.selection).mock.calls[0][2];
        if (action === 'replace') workspace.receive({selection: {attachmentID: 12, text: 'Current source'}});
        else click(namedButton('取消'));
        await settle(); expect(signal.aborted).toBe(true);
        pending.reject(new Error('Expired request failed')); await settle();
        expect(doc.querySelector('[role="alert"]')).toBeNull();
        if (action === 'replace') expect(doc.querySelector('.selection-source')?.textContent).toBe('Current source');
        expect(doc.querySelector('.selection-result')).toBeNull();
    });

    it('ignores a late note-save rejection after switching to another selected text', async () => {
        const workspace = await attach({selection: {attachmentID: 12, text: 'First source'}});
        click(namedButton('翻译选中文字')); await settle();
        const pending = deferred<number>(); vi.mocked(host.saveNote).mockReturnValueOnce(pending.promise);
        click(namedButton('保存为双语笔记')); await settle();
        workspace.receive({selection: {attachmentID: 12, text: 'Current source'}}); await settle();
        pending.reject(new Error('Expired note save failed')); await settle();
        expect(doc.querySelector('[role="alert"]')).toBeNull();
        expect(doc.querySelector('.selection-source')?.textContent).toBe('Current source');
    });

    it('disposes active selection work and rejects received actions after unloading', async () => {
        const pending = deferred<string>(); vi.mocked(fixture.engine!.selection).mockReturnValueOnce(pending.promise);
        const workspace = await attach({selection: {attachmentID: 12, text: 'Source'}});
        click(namedButton('翻译选中文字')); await settle();
        const signal = vi.mocked(fixture.engine!.selection).mock.calls[0][2];
        await workspace.dispose(); expect(signal.aborted).toBe(true);
        workspace.receive({initialSelection: true, selection: {attachmentID: 12, text: 'After close'}});
        pending.resolve('Late translation'); await settle();
        expect(doc.querySelector('#fluentread-workspace')?.childNodes.length).toBe(0);
        expect(host.selectedAttachments).not.toHaveBeenCalled();
        expect(host.saveNote).not.toHaveBeenCalled();
    });

    it('does not mount or start an initial translation after closing during settings loading', async () => {
        const loading = deferred<TranslationSettings>();
        vi.mocked(host.loadSettings).mockReturnValueOnce(loading.promise);
        win.arguments = [{host, initialSelection: true}];
        runtime = await import('vue'); await import('../integrations/zotero/workspace');
        win.dispatchEvent(new win.Event('unload'));
        loading.resolve({...defaultSettings, autoOpen: false}); await settle();
        expect(doc.querySelector('main') === null).toBe(true);
        expect(host.selectedAttachments).not.toHaveBeenCalled();
        expect(host.readAttachment).not.toHaveBeenCalled();
        expect(fixture.engine!.translate).not.toHaveBeenCalled();
    });

    it.each(['内容已改变', '文件位置或父条目已改变'])('keeps the captured source when a PDF %s before saving a selection note', async reason => {
        const original = source();
        let locationVersion = 1;
        const capturedLocations = new WeakMap<AttachmentSource, number>();
        vi.mocked(host.readAttachment).mockImplementation(async () => {
            const captured = {...original};
            capturedLocations.set(captured, locationVersion); return captured;
        });
        vi.mocked(host.saveNote).mockImplementation(async captured => {
            if (capturedLocations.get(captured) !== locationVersion) throw new Error(`原 PDF ${reason}`);
            return 101;
        });
        await attach({selection: {attachmentID: 12, text: 'Source before replacement'}});
        click(namedButton('翻译选中文字')); await settle();
        expect(doc.querySelector('.selection-result')?.textContent).toBe('选区译文');
        locationVersion++;
        click(namedButton('保存为双语笔记')); await settle();
        expect(doc.querySelector('[role="alert"]')?.textContent).toContain(reason);
        expect(host.readAttachment).toHaveBeenCalledOnce();
        expect(Array.from(doc.querySelectorAll('button')).some(button => button.textContent === '笔记已保存')).toBe(false);
    });

    it('skips auto-translating initial.selection when FluentReadWorkspacePending already carries a newer selection', async () => {
        host.readAttachmentMeta = vi.fn(async () => meta());
        win.FluentReadWorkspacePending = [
            {selection: {attachmentID: 12, text: 'Newer pending selection', page: 5}, autoTranslate: true},
        ];
        await attach({selection: {attachmentID: 12, text: 'Stale initial selection', page: 1}, autoTranslate: true});
        await vi.waitFor(() => expect(doc.querySelector('.selection-result')?.textContent).toBe('选区译文'));
        expect(fixture.engine!.selection).toHaveBeenCalledOnce();
        expect(fixture.engine!.selection).toHaveBeenCalledWith('Newer pending selection', expect.any(Object), expect.any(AbortSignal));
        expect(doc.querySelector('.selection-source')?.textContent).toBe('Newer pending selection');
    });

    it('preserves previously saved valid endpoint when dispose() flushes a pending toolbar change with an invalid draft endpoint', async () => {
        vi.useFakeTimers();
        const committed = {
            ...defaultSettings,
            autoOpen: false,
            service: 'compatible' as const,
            endpoint: 'https://saved.example/v1/chat/completions',
            model: 'saved-model',
            apiKey: 'saved-key',
        };
        vi.mocked(host.loadSettings).mockResolvedValueOnce(committed);
        const workspace = await attach();
        click(namedButton('翻译设置')); await settle();
        input('模型服务地址', 'http://insecure.example/v1');
        click(namedButton('← 返回')); await settle();
        await select('译文', '日本語');
        expect(host.saveSettings).not.toHaveBeenCalled();
        await workspace.dispose();
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
            targetLanguage: 'ja',
            service: 'compatible',
            endpoint: 'https://saved.example/v1/chat/completions',
            model: 'saved-model',
        }));
    });

    it('pairs real createZoteroHost with workspace for PDF and EPUB selection note saving without calling IOUtils.read', async () => {
        const files = new Map<string, unknown>();
        const records = new Map<number, any>();
        let nextID = 100;
        const parent = {
            id: 1, libraryID: 4, isRegularItem: () => true, isPDFAttachment: () => false, isNote: () => false,
            getAttachments: () => [2, 3],
            getNotes: () => [...records.values()].filter(item => item.parentID === 1 && item.isNote?.()).map(item => item.id),
        };
        const pdfAttachment = {
            id: 2, libraryID: 4, key: 'PDFKEY01', parentID: 1, attachmentFilename: 'study.pdf', tags: [] as string[],
            isPDFAttachment: () => true, isEPUBAttachment: () => false, isSnapshotAttachment: () => false,
            isRegularItem: () => false, getField: () => 'PDF Study', getCollections: () => [],
            getFilePathAsync: async () => '/source.pdf',
        };
        const epubAttachment = {
            id: 3, libraryID: 4, key: 'EPUBKEY1', parentID: 1, attachmentFilename: 'book.epub',
            attachmentContentType: 'application/epub+zip', tags: [] as string[],
            isPDFAttachment: () => false, isEPUBAttachment: () => true, isSnapshotAttachment: () => false,
            isRegularItem: () => false, getField: () => 'EPUB Book', getCollections: () => [],
        };
        records.set(1, parent); records.set(2, pdfAttachment); records.set(3, epubAttachment);
        const io = {
            readJSON: vi.fn(async (path: string) => {
                if (!files.has(path)) throw Object.assign(new Error('missing'), {name: 'NotFoundError'});
                return files.get(path);
            }),
            writeJSON: vi.fn(async (path: string, value: unknown) => {files.set(path, JSON.parse(JSON.stringify(value)));}),
            read: vi.fn(async () => {throw new Error('IOUtils.read must not be called for selection note saving');}),
            write: vi.fn(async () => {}),
            exists: vi.fn(async (path: string) => files.has(path)),
            makeDirectory: vi.fn(async () => {}),
            remove: vi.fn(async (path: string) => {files.delete(path);}),
            setPermissions: vi.fn(async () => {}),
        };
        const Parser = class {
            parseFromString(html: string) {return parseHTML(`<html><body>${html}</body></html>`).document;}
        } as unknown as typeof DOMParser;
        const zotero: any = {
            locale: 'zh-CN',
            Items: {
                getAsync: vi.fn(async (ids: number | number[]) => Array.isArray(ids) ? ids.map(id => records.get(id)) : records.get(ids)),
                get: vi.fn((id: number) => records.get(id)),
            },
            Libraries: {get: () => ({editable: true, filesEditable: true, libraryType: 'user'})},
            Groups: {getGroupIDFromLibraryID: () => 0},
            Attachments: {importFromFile: vi.fn()},
            Reader: {open: vi.fn()},
            Item: class {
                id = ++nextID; libraryID = 0; parentID: number | false = false; note = ''; tags: string[] = [];
                isNote() {return true;} isPDFAttachment() {return false;}
                setCollections = vi.fn(); addTag(tag: string) {this.tags.push(tag);}
                hasTag(tag: string) {return this.tags.includes(tag);}
                setNote(note: string) {this.note = note;}
                async saveTx() {records.set(this.id, this);}
                async eraseTx() {records.delete(this.id);}
            },
        };
        host = createZoteroHost({
            Zotero: zotero,
            IOUtils: io,
            PathUtils: {join: (...parts: string[]) => parts.join('/')},
            profileDirectory: '/profile',
            DOMParser: Parser,
            notify: vi.fn(),
        });

        // 1. PDF selection -> translate -> save bilingual note (never reads full PDF bytes; saves ?page=3 backlink).
        const workspace = await attach({selection: {attachmentID: 2, text: 'PDF excerpt', page: 3}, autoTranslate: true});
        await vi.waitFor(() => expect(doc.querySelector('.selection-result')?.textContent).toBe('选区译文'));
        click(namedButton('保存为双语笔记')); await settle();
        await vi.waitFor(() => expect(namedButton('笔记已保存').disabled).toBe(true));
        expect(io.read).not.toHaveBeenCalled();
        const pdfNotes = [...records.values()].filter(item => item.isNote?.());
        expect(pdfNotes).toHaveLength(1);
        expect(pdfNotes[0].note).toContain('zotero://open-pdf/library/items/PDFKEY01?page=3');
        expect(pdfNotes[0].note).toContain('<h3>划词翻译 · PDF Study</h3>');

        // 2. EPUB selection (page: undefined) -> translate -> save bilingual note (succeeds without throwing; zotero://select/... without ?page=1).
        vi.mocked(fixture.engine!.selection).mockResolvedValueOnce('EPUB 选区译文');
        workspace.receive({selection: {attachmentID: 3, text: 'EPUB chapter excerpt'}, autoTranslate: true});
        await vi.waitFor(() => expect(doc.querySelector('.selection-result')?.textContent).toBe('EPUB 选区译文'));
        click(namedButton('保存为双语笔记')); await settle();
        await vi.waitFor(() => expect(namedButton('笔记已保存').disabled).toBe(true));
        expect(doc.querySelector('[role="alert"]')).toBeNull();
        expect(io.read).not.toHaveBeenCalled();
        const allNotes = [...records.values()].filter(item => item.isNote?.());
        expect(allNotes).toHaveLength(2);
        expect(allNotes[1].note).toContain('zotero://select/library/items/EPUBKEY1');
        expect(allNotes[1].note).not.toContain('?page=1');
        expect(allNotes[1].note).toContain('查看原文');
    });

    it('closes an open dropdown cleanly on second mouse click without re-opening and reserves .focused ring for keyboard nav', async () => {
        await attach();
        const output = selectControl('输出');

        // Mouse click #1 opens dropdown without harsh keyboard focus ring on toggle or first option.
        const down1 = new win.Event('mousedown', {bubbles: true, cancelable: true});
        output.dispatchEvent(down1);
        expect(down1.defaultPrevented).toBe(true);
        const click1 = new win.Event('click', {bubbles: true});
        Object.defineProperty(click1, 'detail', {value: 1});
        output.dispatchEvent(click1);
        await settle();
        expect(output.getAttribute('aria-expanded')).toBe('true');
        expect(output.classList.contains('is-pointer-focus')).toBe(true);
        const menu1 = doc.getElementById(output.getAttribute('aria-controls')!)!;
        expect(menu1.querySelector('li.focused')).toBeNull();
        expect(menu1.querySelector('li.active')?.textContent).toBe('双语 PDF');

        // Mouse click #2 closes cleanly even if Gecko fires blur between mousedown and click.
        const down2 = new win.Event('mousedown', {bubbles: true, cancelable: true});
        output.dispatchEvent(down2);
        expect(down2.defaultPrevented).toBe(true);
        output.dispatchEvent(new win.Event('blur'));
        const click2 = new win.Event('click', {bubbles: true});
        Object.defineProperty(click2, 'detail', {value: 1});
        output.dispatchEvent(click2);
        await settle();
        expect(output.getAttribute('aria-expanded')).toBe('false');
        expect(doc.querySelector('[role="listbox"]')).toBeNull();

        // Keyboard navigation restores .focused ring and clears pointer-focus suppression.
        await press(output, 'ArrowDown');
        expect(output.getAttribute('aria-expanded')).toBe('true');
        expect(output.classList.contains('is-pointer-focus')).toBe(false);
        const menu2 = doc.getElementById(output.getAttribute('aria-controls')!)!;
        expect(menu2.querySelector('li.focused')?.textContent).toBe('双语 PDF');
    });

    it('renders clean Back navigation, grouped Engine/Layout/Glossary settings, and auto-dismissing status notices', async () => {
        vi.useFakeTimers();
        await attach();

        // Enter Settings view: clear ← 返回 button + 翻译设置 title, no 翻译所选文献 in Settings header.
        click(namedButton('翻译设置')); await settle();
        expect(doc.querySelector('header h1')?.textContent).toBe('翻译设置');
        expect(namedButton('← 返回')).toBeDefined();
        expect(Array.from(doc.querySelectorAll('button')).some(b => b.textContent === '翻译所选文献')).toBe(false);
        expect(Array.from(doc.querySelectorAll('button')).some(b => b.textContent === '翻译设置')).toBe(false);
        expect(doc.body.textContent).not.toContain('仅发送待译文字');

        // Verify clean 4-section grouping: PDF 排版模式 is under 排版与阅读辅助, not 翻译引擎.
        const groups = Array.from(doc.querySelectorAll('.settings-group'));
        expect(groups).toHaveLength(4);
        expect(groups[0].textContent).toContain('翻译引擎');
        expect(groups[0].textContent).not.toContain('PDF 排版模式');
        expect(groups[1].textContent).toContain('学术翻译优化');
        expect(groups[2].textContent).toContain('排版与阅读辅助');
        expect(groups[2].textContent).toContain('PDF 排版模式');
        expect(groups[3].textContent).toContain('学术术语表');

        // Saving engine settings shows status notice that auto-dismisses after 2.5s.
        click(namedButton('保存设置')); await settle();
        expect(doc.querySelector('[role="status"]')?.textContent).toContain('设置已保存');
        await vi.advanceTimersByTimeAsync(2600);
        await settle();
        expect(doc.querySelector('[role="status"]')).toBeNull();

        // Glossary has its own independent save button with inline saved feedback.
        const textarea = groups[3].querySelector('textarea')!;
        textarea.value = 'attention = 注意力';
        textarea.dispatchEvent(new win.Event('input', {bubbles: true}));
        await settle();
        click(namedButton('保存术语表')); await settle();
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({glossary: 'attention = 注意力'}));
        expect(groups[3].querySelector('.glossary-status')?.textContent).toContain('术语表已保存');

        // Error alerts stay visible and do not auto-dismiss.
        vi.mocked(host.saveSettings).mockRejectedValueOnce(new Error('Disk full'));
        click(namedButton('保存设置')); await settle();
        expect(doc.querySelector('[role="alert"]')?.textContent).toBe('Disk full');
        await vi.advanceTimersByTimeAsync(5000);
        await settle();
        expect(doc.querySelector('[role="alert"]')?.textContent).toBe('Disk full');

        // Clicking ← 返回 goes back to Main View cleanly.
        click(namedButton('← 返回')); await settle();
        expect(doc.querySelector('header h1')?.textContent).toBe('流畅阅读');
        expect(namedButton('翻译所选文献')).toBeDefined();
    });

    it('keeps all 3 Reading Assist quick cards OFF when hoverSentenceHighlight is false and toggles cleanly', async () => {
        vi.mocked(host.loadSettings).mockResolvedValueOnce({
            ...defaultSettings,
            autoOpen: false,
            hoverSentenceHighlight: false,
            informationHighlight: false,
            readingRuler: false,
        });
        await attach();

        const cards = Array.from(doc.querySelectorAll<HTMLButtonElement>('.feature-card'));
        expect(cards).toHaveLength(3);
        expect(cards.every(card => card.getAttribute('aria-pressed') === 'false')).toBe(true);
        expect(cards.every(card => !card.classList.contains('is-on'))).toBe(true);

        // Toggle 双语高亮 ON
        click(cards[0]); await settle();
        expect(cards[0].getAttribute('aria-pressed')).toBe('true');
        expect(cards[0].classList.contains('is-on')).toBe(true);

        // Toggle 双语高亮 OFF again
        click(cards[0]); await settle();
        expect(cards[0].getAttribute('aria-pressed')).toBe('false');
        expect(cards[0].classList.contains('is-on')).toBe(false);
    });

    it('renders cohesive custom rose/emerald progress bar, ghost-pill batch header actions, and balanced task action row', async () => {
        const exporting = deferred<Uint8Array>();
        vi.mocked(fixture.engine!.export).mockReturnValueOnce(exporting.promise);
        await attach();

        click(namedButton('翻译所选文献')); await settle();
        await vi.waitFor(() => expect(doc.querySelector('[role="progressbar"]')).not.toBeNull());

        // Active task uses rose running fill and ghost-pill batch header button (zero native <progress>).
        expect(doc.querySelector('progress')).toBeNull();
        expect(doc.querySelector('.task-progress-fill.is-running')).not.toBeNull();
        expect(doc.querySelector('.header-batch-actions .ghost-pill')?.textContent).toBe('全部暂停');

        // Completing transitions fill to emerald, renders primary pill 打开译文, and right-aligns 删除.
        exporting.resolve(new Uint8Array([37, 80, 68, 70]));
        await vi.waitFor(() => expect(doc.querySelector('.task-progress-fill.is-completed')).not.toBeNull());
        expect(doc.querySelector('.task-actions .task-primary-pill')?.textContent).toBe('打开译文');
        expect(doc.querySelector('.task-actions-end button')?.textContent).toBe('删除');
        expect(doc.querySelector('.header-batch-actions .ghost-pill')?.textContent).toBe('清理已结束记录');
    });

    it('mounts Zotero Preferences inside an HTML5 iframe by resolving Zotero.FluentReadBridge from window.parent', async () => {
        vi.mocked(host.loadSettings).mockResolvedValueOnce({
            ...defaultSettings,
            hoverSentenceHighlight: false,
            informationHighlight: false,
            readingRuler: false,
        });
        win.parent = {Zotero: {FluentReadBridge: {host, locale: 'zh-CN', openQueue: vi.fn()}}};
        const {mountZoteroPreferences} = await import('../integrations/zotero/preferences');
        const mountEl = doc.createElement('div');
        doc.body.appendChild(mountEl);
        const handle = await mountZoteroPreferences(mountEl);
        expect(handle).toBeDefined();
        expect(mountEl.textContent).toContain('翻译引擎');
        expect(mountEl.textContent).toContain('阅读辅助与无障碍');
        const hoverToggle = Array.from(mountEl.querySelectorAll('.fr-pref-toggle'))
            .find(el => el.textContent?.includes('双语对照悬停逐句高亮'))
            ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
        const selectionToggle = Array.from(mountEl.querySelectorAll('.fr-pref-toggle'))
            .find(el => el.textContent?.includes('阅读器划词时自动内联翻译'))
            ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
        expect(hoverToggle).toBeDefined();
        expect(selectionToggle).toBeDefined();
        expect(hoverToggle!.checked ?? hoverToggle!.getAttribute('checked') === 'true').toBe(false);
        expect(selectionToggle!.checked ?? selectionToggle!.getAttribute('checked') === 'true').toBe(true);
        expect(mountEl.querySelectorAll('optgroup')).toHaveLength(3);
        expect(mountEl.textContent).toContain('学术翻译优化');
        handle!.unmount();
    });

    it('renders 3-group 24-service selector with dynamic fields, profile/key retention, and academic optimization controls', async () => {
        vi.useFakeTimers();
        host.loadServiceKey = vi.fn(async service => (service === 'claude' ? 'sk-claude-vault' : ''));
        await attach();

        click(namedButton('翻译设置')); await settle();
        const serviceControl = selectControl('翻译服务');
        click(serviceControl); await settle();
        const menu = doc.getElementById(serviceControl.getAttribute('aria-controls')!)!;
        expect(Array.from(menu.querySelectorAll('.dropdown-group-label')).map(el => el.textContent))
            .toEqual(['免费免密钥', '主流大模型', '专业引擎与本地']);
        expect(menu.querySelectorAll('[role="option"]')).toHaveLength(24);
        // Close menu before using select() helper
        click(serviceControl); await settle();

        // Keyless free pool hides API key, model, and discourse context switch.
        await select('翻译服务', '智能免费加速池');
        expect(doc.body.textContent).not.toContain('API 密钥');
        expect(doc.body.textContent).not.toContain('篇章术语一致性');

        // Selecting DeepSeek reveals model + chips + thinking effort + API key + collapsed custom proxy + discourse context.
        await select('翻译服务', 'DeepSeek');
        expect(doc.querySelectorAll('.model-chip').length).toBeGreaterThan(0);
        expect(doc.body.textContent).toContain('篇章术语一致性');
        expect(doc.querySelector('.proxy-toggle-btn')?.getAttribute('aria-expanded')).toBe('false');
        input('API 密钥（仅保存在本机）', 'sk-deepseek-demo');
        click(doc.querySelector('.model-chip:last-child')!); await settle();
        const chosenChipModel = doc.querySelector('.model-chip.is-active')!.textContent!;

        // Expanding custom proxy reveals optional proxy endpoint input.
        click(doc.querySelector('.proxy-toggle-btn')!); await settle();
        expect(doc.querySelector('.proxy-toggle-btn')?.getAttribute('aria-expanded')).toBe('true');

        // Switching to Claude loads saved key from host.loadServiceKey, and switching back restores DeepSeek model & key.
        await select('翻译服务', 'Claude (Anthropic)');
        await vi.waitFor(() => expect(host.loadServiceKey).toHaveBeenCalledWith('claude', undefined));
        await settle();
        const claudeKeyInput = Array.from(doc.querySelectorAll('label'))
            .find(el => el.querySelector('span')?.textContent === 'API 密钥（仅保存在本机）')!.querySelector('input')!;
        expect(claudeKeyInput.value).toBe('sk-claude-vault');

        await select('翻译服务', 'DeepSeek');
        const restoredModelInput = Array.from(doc.querySelectorAll('label'))
            .find(el => el.querySelector('span')?.textContent === '模型名称')!.querySelector('input')!;
        const restoredKeyInput = Array.from(doc.querySelectorAll('label'))
            .find(el => el.querySelector('span')?.textContent === 'API 密钥（仅保存在本机）')!.querySelector('input')!;
        expect(restoredModelInput.value).toBe(chosenChipModel);
        expect(restoredKeyInput.value).toBe('sk-deepseek-demo');

        // Academic optimization controls auto-persist cleanly.
        await select('翻译风格', '忠实直译');
        await select('并发速度', '5 路 · 极速');
        await vi.advanceTimersByTimeAsync(450);
        await settle();
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
            service: 'deepseek',
            model: chosenChipModel,
            translationStyle: 'faithful',
            concurrency: 5,
        }));

        // Main View Hero provider-strip reflects compact formatted service + model name.
        click(namedButton('← 返回')); await settle();
        expect(doc.querySelector('.provider-strip-copy')?.textContent).toContain(`DeepSeek · ${chosenChipModel}`);
    });

    it('validates per-task pageRange override, displays it on task card, and never persists it globally', async () => {
        await attach();
        const rangeInput = doc.querySelector<HTMLInputElement>('.page-range-input')!;
        expect(rangeInput).not.toBeNull();

        // Invalid range blocks enqueue and surfaces inline error.
        rangeInput.value = '8-2';
        rangeInput.dispatchEvent(new win.Event('input', {bubbles: true}));
        await settle();
        click(namedButton('翻译所选文献')); await settle();
        expect(doc.querySelector('.page-range-error')?.textContent).toContain('页码范围');
        expect(host.selectedAttachments).not.toHaveBeenCalled();

        // Valid range enqueues with per-task pageRange override without persisting globally.
        rangeInput.value = '1-5';
        rangeInput.dispatchEvent(new win.Event('input', {bubbles: true}));
        await settle();
        click(namedButton('翻译所选文献')); await settle();
        await vi.waitFor(() => expect(host.saveOutput).toHaveBeenCalledOnce());
        expect(vi.mocked(fixture.engine!.translate).mock.calls[0][1].pageRange).toEqual({start: 1, end: 5});
        expect(vi.mocked(fixture.engine!.export).mock.calls[0][2].pageRange).toEqual({start: 1, end: 5});
        expect((vi.mocked(host.saveSettings).mock.calls[0][0] as any).pageRange).toBeUndefined();
        expect(doc.querySelector('.task-meta')?.textContent).toContain('第 1–5 页');
    });

    it('supports pdfQualityPreset, AI customPrompt, deduped glossary domain presets, and batch retryFailed', async () => {
        vi.useFakeTimers();
        vi.mocked(fixture.engine!.translate)
            .mockRejectedValueOnce(new Error('Temporary 503'))
            .mockImplementationOnce(async (_doc, _settings, _sig, _init, commit) => {commit(0, '译文'); return ['译文'];});
        await attach();

        // Trigger a failed task, then verify 重试失败项 header button retries it cleanly.
        click(namedButton('翻译所选文献')); await settle();
        await vi.waitFor(() => expect(doc.querySelector('.badge.is-failed')).not.toBeNull());
        const retryAllBtn = namedButton('重试失败项');
        click(retryAllBtn); await settle();
        await vi.waitFor(() => expect(host.saveOutput).toHaveBeenCalledOnce());

        // Enter Settings: test pdfQualityPreset, AI customPrompt, and glossary domain presets.
        click(namedButton('翻译设置')); await settle();
        await select('PDF 导出质量', '高保真');
        await select('翻译服务', 'DeepSeek');
        input('API 密钥（仅保存在本机）', 'sk-prompt-test');
        const promptToggle = Array.from(doc.querySelectorAll<HTMLButtonElement>('.proxy-toggle-btn'))
            .find(btn => btn.textContent?.includes('自定义学术提示词'))!;
        click(promptToggle); await settle();
        const promptArea = doc.querySelector<HTMLTextAreaElement>('textarea[maxlength="1000"]')!;
        promptArea.value = '保留所有数学符号原貌';
        promptArea.dispatchEvent(new win.Event('input', {bubbles: true}));
        await vi.advanceTimersByTimeAsync(450);
        await settle();
        expect(host.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
            pdfQualityPreset: 'high-fidelity',
            customPrompt: '保留所有数学符号原貌',
        }));

        // Click + 计算机与 AI preset chip once -> appends 12 terms; click again -> 0 duplicates.
        const csChip = Array.from(doc.querySelectorAll<HTMLButtonElement>('.glossary-presets button'))
            .find(btn => btn.textContent?.includes('计算机与 AI'))!;
        click(csChip); await settle();
        expect(doc.querySelector('[role="status"]')?.textContent).toContain('已追加 12 条');
        click(csChip); await settle();
        expect(doc.querySelector('[role="status"]')?.textContent).toContain('已全部存在');
    });

    it('mounts cleanly in read-only fallback mode when neither bridge nor engine is provided and clears Preferences translation cache', async () => {
        await attach({engine: undefined, bridge: undefined});
        expect(doc.querySelector('[role="status"]')?.textContent).toContain('后台翻译引擎正在初始化');
        expect(namedButton('翻译所选文献').disabled).toBe(true);
        // Settings remain fully accessible even without an active runner.
        click(namedButton('翻译设置')); await settle();
        expect(doc.querySelector('header h1')?.textContent).toBe('翻译设置');

        // Preferences pane renders translation cache count & clear button + pdfQualityPreset + glossary presets.
        const clearCache = vi.fn(async () => true);
        const mountEl = doc.createElement('div');
        doc.body.appendChild(mountEl);
        const {mountZoteroPreferences} = await import('../integrations/zotero/preferences');
        const handle = await mountZoteroPreferences(mountEl, {
            host,
            locale: 'zh-CN',
            getCacheStats: () => ({entries: 18}),
            clearTranslationCache: clearCache,
        });
        expect(handle).toBeDefined();
        expect(mountEl.textContent).toContain('18 条');
        expect(mountEl.textContent).toContain('PDF 导出质量');
        const clearBtn = Array.from(mountEl.querySelectorAll('button')).find(b => b.textContent === '清理翻译缓存')!;
        click(clearBtn); await settle();
        expect(clearCache).toHaveBeenCalledOnce();
        expect(mountEl.textContent).toContain('已清理本地翻译缓存');
        handle!.unmount();
    });
});
