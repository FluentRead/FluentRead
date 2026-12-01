import {readFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {parseHTML} from 'linkedom';
import {describe, expect, it, vi} from 'vitest';
import {createZoteroHost, contentFingerprint, FLUENTREAD_OUTPUT_TAG, isGeneratedAttachment, sanitizeNoteHTML} from '../integrations/zotero/platform';
import {createNativeIntegration} from '../integrations/zotero/native';
import {defaultSettings} from '../integrations/zotero/settings';
import type {AttachmentSource, TranslationTask} from '../integrations/zotero/contracts';

const testDir = dirname(fileURLToPath(import.meta.url));
const bootstrapPath = resolve(testDir, '../integrations/zotero/bootstrap.js');
const {document, window} = parseHTML('<html><body></body></html>');
const Parser = class {parseFromString(html: string) {return parseHTML(`<html><body>${html}</body></html>`).document;}} as unknown as typeof DOMParser;
const bytes = (text = '%PDF-source') => new TextEncoder().encode(text);
const signal = () => new AbortController().signal;
function fixture(standalone = false) {
    const files = new Map<string, unknown>([['/source.pdf', bytes()]]);
    const records = new Map<number, any>();
    let nextID = 50;
    const parent = {id: 1, libraryID: 4, isRegularItem: () => true, isPDFAttachment: () => false, isNote: () => false,
        getAttachments: () => [...records.values()].filter(item => item.parentID === 1 && item.isPDFAttachment?.()).map(item => item.id),
        getNotes: () => [...records.values()].filter(item => item.parentID === 1 && item.isNote?.()).map(item => item.id)};
    const original = {id: 2, libraryID: 4, key: 'PDFABCDE', parentID: standalone ? false : 1,
        attachmentFilename: 'paper.pdf', tags: [] as string[],
        isPDFAttachment: () => true, isRegularItem: () => false,
        hasTag(tag: string) {return this.tags.includes(tag);},
        addTag(tag: string) {if (!this.tags.includes(tag)) this.tags.push(tag);},
        getFilePathAsync: async () => '/source.pdf', getField: () => 'A <paper>', getCollections: () => [9]};
    records.set(1, parent); records.set(2, original);
    const library = {editable: true, filesEditable: true, libraryType: 'user'};
    const io = {readJSON: vi.fn(async (path: string) => {
        if (!files.has(path)) throw Object.assign(new Error('missing'), {name: 'NotFoundError'});
        const value = files.get(path);
        if (value instanceof Error) throw value;
        return value;
    }), writeJSON: vi.fn(async (path: string, value: unknown) => {files.set(path, JSON.parse(JSON.stringify(value)));}),
    read: vi.fn(async (path: string) => files.get(path) as Uint8Array),
    write: vi.fn(async (path: string, data: Uint8Array) => {files.set(path, data);}),
    exists: vi.fn(async (path: string) => files.has(path)), makeDirectory: vi.fn(async () => {}),
    remove: vi.fn(async (path: string) => {files.delete(path);}),
    move: vi.fn(async (from: string, to: string) => {if (files.has(from)) {files.set(to, files.get(from)); files.delete(from);}}),
    setPermissions: vi.fn(async () => {})};
    const zotero: any = {Items: {getAsync: vi.fn(async (ids: number | number[]) => Array.isArray(ids) ? ids.map(id => records.get(id)) : records.get(ids)),
        get: vi.fn((id: number) => records.get(id)), getAll: vi.fn(async () => [...records.values()].filter(item => !item.parentID))},
    Libraries: {get: () => library}, Groups: {getGroupIDFromLibraryID: () => 1234},
    getActiveZoteroPane: () => ({getSelectedItems: () => [parent, original]}),
    Attachments: {importFromFile: vi.fn(async (options: any) => {
        const item = {id: ++nextID, libraryID: options.libraryID, parentID: options.parentItemID || false,
            attachmentFilename: options.fileBaseName + '.pdf', tags: [] as string[],
            isPDFAttachment: () => true, getField: () => options.title,
            addTag(tag: string) {if (!this.tags.includes(tag)) this.tags.push(tag);},
            hasTag(tag: string) {return this.tags.includes(tag);},
            saveTx: vi.fn(async () => {records.set(item.id, item);}),
            eraseTx: async () => {records.delete(item.id);}};
        records.set(item.id, item); return item;
    })}, Reader: {open: vi.fn()},
    Item: class {
        id = ++nextID; libraryID = 0; parentID: number | false = false; note = ''; tags: string[] = [];
        isNote() {return true;} isPDFAttachment() {return false;}
        setCollections = vi.fn(); addTag(tag: string) {this.tags.push(tag);} hasTag(tag: string) {return this.tags.includes(tag);}
        setNote(note: string) {this.note = note;} async saveTx() {records.set(this.id, this);} async eraseTx() {records.delete(this.id);}
    }};
    const notify = vi.fn();
    const environment = {Zotero: zotero, IOUtils: io, PathUtils: {join: (...parts: string[]) => parts.join('/')}, profileDirectory: '/profile', DOMParser: Parser, notify};
    return {files, records, original, parent, library, io, zotero, notify, environment, host: createZoteroHost(environment)};
}
function task(source: AttachmentSource): TranslationTask {
    const {apiKey: _key, autoOpen: _open, ...settings} = defaultSettings;
    return {id: 'fr-task-12345678', attachmentID: source.id, libraryID: source.libraryID, attachmentKey: source.key,
        title: source.title, fingerprint: source.fingerprint, createdAt: 1, updatedAt: 2, settings,
        state: 'running', phase: 'export', translations: ['翻译'], total: 1, completed: 1};
}

describe('Zotero native storage and attachment ownership', () => {
    it('uses content SHA-256, deduplicates selection, and creates group-aware source links', async () => {
        const f = fixture();
        expect(await f.host.selectedAttachments()).toHaveLength(1);
        f.library.libraryType = 'group';
        const source = await f.host.readAttachment(2, signal());
        expect(source.fingerprint).toBe(contentFingerprint(bytes()));
        expect(source.sourceURI).toBe('zotero://open-pdf/groups/1234/items/PDFABCDE');
        expect(f.host.locale).toBe('zh-CN');
    });
    it('keeps credentials outside settings and task snapshots, uses unique tmp paths, and redacts errors and warnings', async () => {
        const f = fixture();
        expect(await f.host.loadSettings()).toEqual(defaultSettings);
        await f.host.saveSettings({...defaultSettings, apiKey: 'secret-key'});
        expect(JSON.stringify(f.files.get('/profile/fluentread/settings.json'))).not.toContain('secret-key');
        expect(f.files.get('/profile/fluentread/credentials.json')).toEqual({apiKey: 'secret-key', endpoint: '', service: 'microsoft'});
        const source = await f.host.readAttachment(2, signal());
        const value = Object.assign(task(source), {
            apiKey: 'accidental-key',
            error: 'provider secret-key failed',
            warnings: ['warn with secret-key'],
            settings: {...task(source).settings, thinkingEffort: 'low' as const, pdfPresentation: 'readable' as const},
        });
        await f.host.saveTasks([value]);
        const loaded = await f.host.loadTasks() as any[];
        expect(JSON.stringify(loaded)).not.toMatch(/secret-key|accidental-key/);
        expect(loaded[0].warnings).toEqual(['warn with [已隐藏凭据]']);
        expect(loaded[0].settings.thinkingEffort).toBe('low');
        expect(loaded[0].settings.pdfPresentation).toBe('readable');
        expect((await f.host.loadSettings()).apiKey).toBe('secret-key');
        expect(f.io.writeJSON).toHaveBeenLastCalledWith(
            '/profile/fluentread/tasks.json',
            expect.any(Array),
            {tmpPath: expect.stringMatching(/^\/profile\/fluentread\/tasks\.json\.[^/]+\.tmp$/u), flush: true},
        );
        expect(f.io.setPermissions).toHaveBeenCalledWith('/profile/fluentread/credentials.json', 0o600);
    });
    it('never combines a newly saved key with an older endpoint after a partial settings write', async () => {
        const f = fixture();
        await f.host.saveSettings({...defaultSettings, service: 'compatible', endpoint: 'https://a.example/v1', apiKey: 'key-A'});
        const originalWrite = f.io.writeJSON.getMockImplementation()!;
        f.io.writeJSON.mockImplementationOnce(originalWrite).mockImplementationOnce(async () => {throw new Error('disk failure');});
        await expect(f.host.saveSettings({...defaultSettings, service: 'compatible', endpoint: 'https://b.example/v1', apiKey: 'key-B'})).rejects.toThrow('disk failure');
        const restored = await createZoteroHost(f.environment).loadSettings();
        expect(restored.endpoint).toBe('https://a.example/v1/chat/completions');
        expect(restored.apiKey).toBe('');
    });
    it('backs up and recovers from corrupted JSON config files without bricking startup', async () => {
        const f = fixture();
        f.files.set('/profile/fluentread/settings.json', new SyntaxError('Unexpected token } in JSON'));
        const loaded = await f.host.loadSettings();
        expect(loaded).toEqual(defaultSettings);
        expect(f.notify).toHaveBeenCalled();
        const backupKeys = [...f.files.keys()].filter(k => k.startsWith('/profile/fluentread/settings.json.corrupt.') && k.endsWith('.bak'));
        expect(backupKeys).toHaveLength(1);
    });
    it('uses Items.getAsync when synchronous Items.get returns false for unloaded parents', async () => {
        const f = fixture();
        f.zotero.Items.get.mockReturnValue(false);
        const source = await f.host.readAttachment(2, signal());
        const savedId = await f.host.saveOutput(source, task(source), bytes('%PDF-translated'), signal());
        expect(savedId).toBeGreaterThan(2);
        // Recovery should also succeed via getAsync without touching synchronous Items.get(parentID).
        expect(await f.host.saveOutput(source, task(source), bytes('%PDF-translated'), signal())).toBe(savedId);
        expect(f.zotero.Attachments.importFromFile).toHaveBeenCalledTimes(1);
    });
    it('tags saved PDFs, uses Zotero.Search for standalone idempotency without Items.getAll, and ignores renamed outputs', async () => {
        const f = fixture(true);
        f.zotero.Search = class {
            libraryID = 0;
            tag = '';
            addCondition(field: string, _op: string, value: string) {if (field === 'tag') this.tag = value;}
            async search() {
                return [...f.records.values()]
                    .filter(item => item.libraryID === this.libraryID && item.hasTag?.(this.tag))
                    .map(item => item.id);
            }
        };
        const source = await f.host.readAttachment(2, signal());
        const t = task(source);
        const outputId = await f.host.saveOutput(source, t, bytes('%PDF-translated'), signal());
        const created = f.records.get(outputId);
        expect(created.hasTag(`fluentread:task:${t.id}`)).toBe(true);
        expect(created.hasTag(FLUENTREAD_OUTPUT_TAG)).toBe(true);
        // Simulate ZotMoov/Attanger auto-renaming the output PDF.
        created.attachmentFilename = 'Author - Translated Paper.pdf';
        expect(isGeneratedAttachment(created)).toBe(true);
        // Standalone selection must not recursively include the renamed generated PDF.
        f.zotero.getActiveZoteroPane = () => ({getSelectedItems: () => [f.original, created]});
        expect((await f.host.selectedAttachments()).map(item => item.id)).toEqual([2]);
        // Recreated host finds existing output via Zotero.Search without calling Items.getAll!
        const restarted = createZoteroHost(f.environment);
        const restoredSource = await restarted.readAttachment(2, signal());
        expect(await restarted.saveOutput(restoredSource, t, bytes('%PDF-translated'), signal())).toBe(outputId);
        expect(f.zotero.Items.getAll).not.toHaveBeenCalled();
        expect(f.zotero.Attachments.importFromFile).toHaveBeenCalledTimes(1);
    });
    it('verifies source PDF only once during saveOutput without redundant double full-file reads', async () => {
        const f = fixture();
        const source = await f.host.readAttachment(2, signal());
        f.io.read.mockClear();
        await f.host.saveOutput(source, task(source), bytes('%PDF-translated'), signal());
        expect(f.io.read).toHaveBeenCalledTimes(1);
    });
    it('provides lightweight readAttachmentMeta without reading PDF bytes or computing SHA-256', async () => {
        const f = fixture();
        f.original.attachmentFilename = '2401.12345';
        const meta = await f.host.readAttachmentMeta!(2, signal());
        expect(meta).toEqual({
            id: 2,
            libraryID: 4,
            key: 'PDFABCDE',
            title: 'A <paper>',
            fileName: '2401.12345.pdf',
            sourceURI: 'zotero://open-pdf/library/items/PDFABCDE',
        });
        expect(f.io.read).not.toHaveBeenCalled();
    });
    it('normalizes PDF filenames lacking .pdf extension before max-byte validation', async () => {
        const f = fixture();
        f.original.attachmentFilename = 'arxiv-2401-12345';
        const twelveMB = 12 * 1024 * 1024;
        const host = createZoteroHost({...f.environment, IOUtils: {...f.io, stat: async () => ({size: twelveMB})}});
        // 12 MB would fail 10 MB generic cap if .pdf wasn't normalized, but succeeds under 50 MB PDF cap.
        const source = await host.readAttachment(2, signal());
        expect(source.fileName).toBe('arxiv-2401-12345.pdf');
    });
    it('tolerates setPermissions failure on Windows while enforcing it on POSIX platforms', async () => {
        const winFixture = fixture();
        winFixture.zotero.isWin = true;
        winFixture.io.setPermissions.mockRejectedValue(new Error('NS_ERROR_NOT_IMPLEMENTED'));
        await expect(winFixture.host.saveSettings({...defaultSettings, apiKey: 'win-key'})).resolves.toBeUndefined();

        const posixFixture = fixture();
        posixFixture.zotero.isWin = false;
        posixFixture.io.setPermissions.mockRejectedValue(new Error('EPERM'));
        await expect(posixFixture.host.saveSettings({...defaultSettings, apiKey: 'posix-key'})).rejects.toThrow('EPERM');
    });
    it('exposes narrow fontCache.storage bridge without leaking raw IOUtils or paths', async () => {
        const f = fixture();
        expect(f.host.fontCache).toBeDefined();
        expect('storage' in f.host.fontCache!).toBe(true);
        expect('io' in f.host.fontCache!).toBe(false);
        expect('directory' in f.host.fontCache!).toBe(false);
        const fontStorage = (f.host.fontCache as {storage: {read(n: number): Promise<Uint8Array | undefined>; write(b: Uint8Array): Promise<void>; remove(): Promise<boolean>}}).storage;
        expect(await fontStorage.read(1024)).toBeUndefined();
        const sample = new Uint8Array([1, 2, 3, 4]);
        await fontStorage.write(sample);
        expect(f.io.write).toHaveBeenCalledWith(
            expect.stringMatching(/^\/profile\/fluentread\/fonts\/[0-9a-f]{64}\.woff2$/u),
            sample,
            {tmpPath: expect.stringMatching(/\.tmp$/u), flush: true},
        );
        expect(f.io.setPermissions).toHaveBeenCalledWith(
            expect.stringMatching(/^\/profile\/fluentread\/fonts\/[0-9a-f]{64}\.woff2$/u),
            0o600,
        );
        expect(await fontStorage.read(1024)).toEqual(sample);
        expect(await fontStorage.remove()).toBe(true);
        expect(await fontStorage.remove()).toBe(false);
    });
    it('verifies attachment existence in openAttachment before calling Zotero.Reader.open', async () => {
        const f = fixture();
        await f.host.openAttachment(2);
        expect(f.zotero.Reader.open).toHaveBeenCalledWith(2);
        f.zotero.Reader.open.mockClear();
        await expect(f.host.openAttachment(999)).rejects.toThrow();
        expect(f.zotero.Reader.open).not.toHaveBeenCalled();
    });
    it('rolls back only a newly created PDF when cancellation arrives during the database commit', async () => {
        const f = fixture(); const source = await f.host.readAttachment(2, signal()); const controller = new AbortController();
        const performImport = f.zotero.Attachments.importFromFile.getMockImplementation()!;
        f.zotero.Attachments.importFromFile.mockImplementation(async (options: any) => {const result = await performImport(options); controller.abort(); return result;});
        await expect(f.host.saveOutput(source, task(source), bytes('%PDF-translated'), controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(f.records.size).toBe(2);
        expect(f.files.get('/source.pdf')).toEqual(bytes());
    });
    it('filters generated PDFs when a parent is selected and rejects read-only before returning source bytes', async () => {
        const f = fixture(); const source = await f.host.readAttachment(2, signal());
        await f.host.saveOutput(source, task(source), bytes('%PDF-translated'), signal());
        expect(await f.host.selectedAttachments()).toHaveLength(1);
        f.library.editable = false;
        await expect(f.host.readAttachment(2, signal())).rejects.toThrow('只读');
    });
    it('recovers a committed PDF after recreating the host without duplicating or overwriting the original', async () => {
        const f = fixture(); const source = await f.host.readAttachment(2, signal()); const t = task(source);
        const result = await f.host.saveOutput(source, t, bytes('%PDF-translated'), signal());
        const restarted = createZoteroHost(f.environment);
        const restoredSource = await restarted.readAttachment(2, signal());
        expect(await restarted.saveOutput(restoredSource, t, bytes('%PDF-translated'), signal())).toBe(result);
        expect(f.zotero.Attachments.importFromFile).toHaveBeenCalledTimes(1);
        expect(f.zotero.Attachments.importFromFile).toHaveBeenCalledWith(expect.objectContaining({parentItemID: 1, libraryID: 4, contentType: 'application/pdf'}));
        expect(f.files.get('/source.pdf')).toEqual(bytes());
    });
    it('preserves standalone attachment collections without making a PDF its parent', async () => {
        const f = fixture(true); const source = await f.host.readAttachment(2, signal());
        await f.host.saveOutput(source, task(source), bytes('%PDF-translated'), signal());
        expect(f.zotero.Attachments.importFromFile).toHaveBeenCalledWith(expect.objectContaining({parentItemID: undefined, collections: [9]}));
    });
    it('rejects changed bytes, changed parent, changed identity and read-only libraries before import', async () => {
        for (const change of ['bytes', 'parent', 'identity', 'readonly', 'filesreadonly']) {
            const f = fixture(); const source = await f.host.readAttachment(2, signal());
            if (change === 'bytes') f.files.set('/source.pdf', bytes('%PDF-modified'));
            if (change === 'parent') f.original.parentID = false as any;
            if (change === 'identity') f.original.libraryID = 7;
            if (change === 'readonly') f.library.editable = false;
            if (change === 'filesreadonly') f.library.filesEditable = false;
            await expect(f.host.saveOutput(source, task(source), bytes('%PDF-translated'), signal())).rejects.toThrow();
            expect(f.zotero.Attachments.importFromFile).not.toHaveBeenCalled();
        }
    });
    it('rejects an oversized PDF from its native stat before allocating the file bytes', async () => {
        const f = fixture();
        const host = createZoteroHost({...f.environment, IOUtils: {...f.io, stat: async () => ({size: Number.MAX_SAFE_INTEGER})}});
        await expect(host.readAttachment(2, signal())).rejects.toThrow('超过');
        expect(f.io.read).not.toHaveBeenCalled();
    });
    it('rejects missing files, non-PDF output, path injection and cancellation', async () => {
        const f = fixture(); const source = await f.host.readAttachment(2, signal());
        await expect(f.host.saveOutput(source, task(source), bytes('not PDF'), signal())).rejects.toThrow('有效的 PDF');
        await expect(f.host.saveOutput(source, {...task(source), id: '../../outside'}, bytes(), signal())).rejects.toThrow('任务标识');
        const controller = new AbortController(); controller.abort();
        await expect(f.host.readAttachment(2, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        f.files.delete('/source.pdf');
        await expect(f.host.readAttachment(2, signal())).rejects.toThrow('找不到 PDF');
    });
    it('saves safe, idempotent notes without inverted heading hierarchy and supports English localization', async () => {
        const f = fixture(); const source = await f.host.readAttachment(2, signal());
        const html = '<h1>Section</h1><p onclick="attack()">译文<img src=x onerror="attack()"><script>attack()</script></p><a href="javascript:attack()">bad</a>'
            + `<a href="${source.sourceURI}?page=3">page 3</a><a href="zotero://open-pdf/library/items/OTHERKEY?page=4">other</a>`;
        const id = await f.host.saveNote(source, task(source), html, signal());
        const saved = f.records.get(id);
        expect(saved.note).not.toMatch(/onclick|onerror|<script|<img|javascript:|OTHERKEY|attack\(\)/);
        expect(saved.note).toContain('<h1>A &lt;paper&gt; · 流畅阅读</h1><h2>Section</h2>');
        expect(saved.note).toContain(`${source.sourceURI}?page=3`);
        expect(await createZoteroHost(f.environment).saveNote(source, task(source), html, signal())).toBe(id);
        expect(saved.parentID).toBe(1);

        // English locale check
        const enFixture = fixture();
        enFixture.zotero.locale = 'en-US';
        const enHost = createZoteroHost(enFixture.environment);
        expect(enHost.locale).toBe('en-US');
        const enSource = await enHost.readAttachment(2, signal());
        await enHost.saveOutput(enSource, task(enSource), bytes('%PDF-translated'), signal());
        expect(enFixture.zotero.Attachments.importFromFile).toHaveBeenCalledWith(expect.objectContaining({title: expect.stringContaining('Bilingual')}));
        const enNoteId = await enHost.saveNote(enSource, task(enSource), '<div><h3>Selection · Paper</h3><p>Hello</p></div>', signal());
        expect(enFixture.records.get(enNoteId).note).toContain('FluentRead</h1><div><h3>Selection · Paper</h3><p>Hello</p></div>');
        expect(enFixture.records.get(enNoteId).note).not.toContain('<h4>');
        expect(enFixture.records.get(enNoteId).note).toContain('Back to source PDF');
    });
    it('defaults targetLanguage from Zotero locale on first run while preserving saved targetLanguage', async () => {
        const f = fixture();
        f.zotero.locale = 'en-US';
        const enHost = createZoteroHost(f.environment);
        expect((await enHost.loadSettings()).targetLanguage).toBe('en');

        await enHost.saveSettings({...defaultSettings, targetLanguage: 'ja'});
        expect((await createZoteroHost(f.environment).loadSettings()).targetLanguage).toBe('ja');
    });
    it('permits read-only selection viewing and writable notes without weakening the full-PDF preflight', async () => {
        const f = fixture(); f.library.editable = false;
        expect((await f.host.readAttachment(2, signal(), 'selection')).bytes).toEqual(bytes());
        await expect(f.host.readAttachment(2, signal())).rejects.toThrow('只读');
        await expect(f.host.readAttachment(2, signal(), 'note')).rejects.toThrow('只读');
        f.library.editable = true; f.library.filesEditable = false;
        const source = await f.host.readAttachment(2, signal(), 'note');
        expect(await f.host.saveNote(source, task(source), '<p>Note</p>', signal())).toBeGreaterThan(2);
        await expect(f.host.readAttachment(2, signal())).rejects.toThrow('只读');
    });
    it('waits for an earlier checkpoint write before a newly opened workspace reads tasks', async () => {
        const f = fixture(); const source = await f.host.readAttachment(2, signal());
        let release!: () => void; const gate = new Promise<void>(resolve => {release = resolve;});
        const performWrite = f.io.writeJSON.getMockImplementation()!;
        f.io.writeJSON.mockImplementationOnce(async (path: string, value: unknown) => {await gate; await performWrite(path, value);});
        const writing = f.host.saveTasks([task(source)]);
        const reading = f.host.loadTasks(); let finished = false; void reading.then(() => {finished = true;});
        await new Promise(resolve => setImmediate(resolve)); expect(finished).toBe(false);
        release(); await writing; expect(await reading).toHaveLength(1);
    });
    it('rolls back a newly created note when cancellation arrives during saveTx', async () => {
        const f = fixture(); const source = await f.host.readAttachment(2, signal()); const controller = new AbortController();
        const Note = f.zotero.Item;
        f.zotero.Item = class extends Note {async saveTx() {await super.saveTx(); controller.abort();}};
        await expect(f.host.saveNote(source, task(source), '<p>Note</p>', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(f.records.size).toBe(2);
    });
    it('removes all external attributes and active XML/HTML content from notes', () => {
        expect(sanitizeNoteHTML('<svg><script>bad</script></svg><iframe>bad</iframe><p style="x"><b>okay</b></p>', Parser)).toBe('<p><b>okay</b></p>');
    });
});

describe('Zotero native lifecycle', () => {
    it('scopes ProgressWindow notifications per window without double-escaping plain text', async () => {
        vi.useFakeTimers();
        try {
            const f = fixture(); const popups: any[] = [];
            const winA = {id: 'A'}; const winB = {id: 'B'};
            let activeWin: any = winA;
            const zotero = Object.assign(f.zotero, {locale: 'zh-CN', getMainWindow: () => activeWin, getMainWindows: () => [], alert: vi.fn(),
                ProgressWindow: class {
                    window: any;
                    changeHeadline = vi.fn(); addDescription = vi.fn(); show = vi.fn(); startCloseTimer = vi.fn(); close = vi.fn();
                    constructor(opts: any) {this.window = opts?.window; popups.push(this);}
                }});
            Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
            const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
            await native.startup({id: 'test@fluentread', version: '0.0.40', rootURI: 'file:///plugin/'});
            native.getHost()!.notify('A & B <saved>');
            activeWin = winB;
            native.getHost()!.notify('Window B notice');
            expect(popups[0].addDescription).toHaveBeenCalledWith('A & B <saved>');
            expect(popups[0].startCloseTimer).toHaveBeenCalledWith(4000);
            expect(zotero.alert).not.toHaveBeenCalled();
            // Closing winA must ONLY close winA's notification, leaving winB untouched.
            native.onMainWindowUnload({window: winA});
            expect(popups[0].close).toHaveBeenCalledOnce();
            expect(popups[1].close).not.toHaveBeenCalled();
            await native.shutdown();
            expect(popups[1].close).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally {vi.useRealTimers();}
    });

    it('uses ItemProgress when available on ProgressWindow', async () => {
        const f = fixture();
        const itemProgressCalls: any[] = [];
        const zotero = Object.assign(f.zotero, {locale: 'en-US', getMainWindow: () => ({}), getMainWindows: () => [],
            ProgressWindow: class {
                changeHeadline = vi.fn(); show = vi.fn(); startCloseTimer = vi.fn(); close = vi.fn();
                ItemProgress = class {
                    setProgress = vi.fn();
                    constructor(icon: any, text: string) {itemProgressCalls.push({icon, text, self: this});}
                };
            }});
        Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
        await native.startup({id: 'test@fluentread', version: '0.0.40', rootURI: 'file:///plugin/'});
        native.getHost()!.notify('Saved & ready');
        expect(itemProgressCalls).toHaveLength(1);
        expect(itemProgressCalls[0].text).toBe('Saved & ready');
        expect(itemProgressCalls[0].self.setProgress).toHaveBeenCalledWith(100);
        await native.shutdown();
    });

    it('mounts Zotero 7 XUL fallback once, passes window ZoteroPane, checks translatable PDFs, handles Reader toolbar/EPUB selection, and cleans up', async () => {
        const f = fixture();
        document.body.innerHTML = '<div id="zotero-itemmenu"></div><div id="menu_ToolsPopup"></div>';
        (document as any).createXULElement = (name: string) => document.createElement(name);
        const unloadListeners: Array<(event?: any) => void> = [];
        const workspaceDoc = {};
        const workspace: any = {
            closed: false,
            location: {href: 'about:blank'},
            document: workspaceDoc,
            addEventListener: vi.fn((type: string, fn: any) => {if (type === 'unload') unloadListeners.push(fn);}),
            removeEventListener: vi.fn(),
            focus: vi.fn(),
            close: vi.fn(),
            FluentReadWorkspace: {receive: vi.fn(), dispose: vi.fn(async () => {})},
        };
        const snapshotOnly = {id: 10, libraryID: 4, isRegularItem: () => false, isPDFAttachment: () => false, isSnapshotAttachment: () => true, attachmentContentType: 'text/html', getField: () => 'Web Snapshot'};
        const epubItem = {id: 11, libraryID: 4, isRegularItem: () => false, isPDFAttachment: () => false, isEPUBAttachment: () => true, attachmentContentType: 'application/epub+zip', getField: () => 'Book EPUB'};
        const generatedPdf = {id: 12, libraryID: 4, isRegularItem: () => false, isPDFAttachment: () => true, hasTag: (t: string) => t === FLUENTREAD_OUTPUT_TAG, attachmentFilename: 'Renamed Output.pdf', getField: () => 'Renamed Output'};
        f.records.set(10, snapshotOnly); f.records.set(11, epubItem); f.records.set(12, generatedPdf);
        let selectedInWin: any[] = [f.original];
        const win = {document, openDialog: vi.fn(() => workspace), ZoteroPane: {getSelectedItems: vi.fn(() => selectedInWin)}};
        Object.assign(f.zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const zotero = Object.assign(f.zotero, {locale: 'zh-CN', getMainWindow: () => win, getMainWindows: () => [win], alert: vi.fn()});
        const nativeEnvironment = {...f.environment, Zotero: zotero,
            Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}};
        Object.defineProperty(nativeEnvironment, 'DOMParser', {value: Parser, enumerable: false});
        const native = createNativeIntegration(nativeEnvironment);
        await native.startup({id: 'test@fluentread', version: '0.0.40', rootURI: 'file:///plugin/'});
        const nativeHost = native.getHost()!;
        const nativeSource = await nativeHost.readAttachment(2, signal());
        expect(await nativeHost.saveNote(nativeSource, task(nativeSource), '<p>Sandbox note</p>', signal())).toBeGreaterThan(2);
        native.onMainWindowLoad({window: win});
        expect(document.querySelectorAll('#fluentread-zotero-translate')).toHaveLength(1);

        // Verify popupshowing disables menu for snapshots and generated PDFs, enables for original PDF.
        const itemMenu = document.getElementById('zotero-itemmenu')!;
        const menuItem = document.getElementById('fluentread-zotero-translate') as any;
        selectedInWin = [snapshotOnly];
        itemMenu.dispatchEvent(new window.Event('popupshowing'));
        expect(menuItem.disabled).toBe(true);
        selectedInWin = [generatedPdf];
        itemMenu.dispatchEvent(new window.Event('popupshowing'));
        expect(menuItem.disabled).toBe(true);
        selectedInWin = [f.original];
        itemMenu.dispatchEvent(new window.Event('popupshowing'));
        expect(menuItem.disabled).toBe(false);

        menuItem.dispatchEvent(new window.Event('command'));
        await new Promise(resolve => setImmediate(resolve));
        expect(win.openDialog).toHaveBeenCalledOnce();
        expect(win.openDialog).toHaveBeenCalledWith(
            'chrome://fluentread/content/workspace.html',
            'fluentread-zotero',
            expect.any(String),
            expect.objectContaining({locale: 'zh-CN', initialSelection: true}),
        );

        // Simulate Gecko's initial about:blank unload race — workspace handle MUST survive!
        for (const fn of unloadListeners) fn({target: workspaceDoc});
        workspace.location.href = 'chrome://fluentread/content/workspace.html';
        native.openWorkspace({selection: {attachmentID: 2, text: 'selected'}});
        expect(win.openDialog).toHaveBeenCalledOnce();
        expect(workspace.FluentReadWorkspace.receive).toHaveBeenCalledWith({selection: {attachmentID: 2, text: 'selected'}});

        // Reader selection listener works for PDF and EPUB and passes autoTranslate: true.
        const selectionListener = (f.zotero.Reader as any).registerEventListener.mock.calls.find((c: any[]) => c[0] === 'renderTextSelectionPopup')[1];
        const popup = document.createElement('div'); document.body.append(popup);
        selectionListener({reader: {itemID: 11}, doc: document, params: {annotation: {text: 'epub text', position: {pageIndex: 2}}}, append: (node: Element) => popup.append(node)});
        (popup.querySelector('button') as HTMLButtonElement).click();
        expect(workspace.FluentReadWorkspace.receive).toHaveBeenLastCalledWith({selection: {attachmentID: 11, text: 'epub text', page: 3}, autoTranslate: true});

        // Reader toolbar listener renders button for original PDF, skips generated PDF.
        const toolbarListener = (f.zotero.Reader as any).registerEventListener.mock.calls.find((c: any[]) => c[0] === 'renderToolbar')[1];
        const toolbar = document.createElement('div'); document.body.append(toolbar);
        toolbarListener({reader: {itemID: 12}, doc: document, append: (node: Element) => toolbar.append(node)});
        expect(toolbar.querySelector('.fluentread-zotero-toolbar')).toBeNull();
        toolbarListener({reader: {itemID: 2}, doc: document, append: (node: Element) => toolbar.append(node)});
        (toolbar.querySelector('.fluentread-zotero-toolbar') as HTMLButtonElement).click();
        expect(workspace.FluentReadWorkspace.receive).toHaveBeenLastCalledWith(expect.objectContaining({
            initialSelection: true,
            attachments: [expect.objectContaining({id: 2, key: 'PDFABCDE'})],
        }));

        await native.shutdown(); await native.shutdown();
        expect(document.getElementById('fluentread-zotero-translate')).toBeNull();
        expect(document.querySelector('.fluentread-zotero-selection')).toBeNull();
        expect(document.querySelector('.fluentread-zotero-toolbar')).toBeNull();
        expect(workspace.close).toHaveBeenCalledOnce();
        expect((f.zotero.Reader as any).unregisterEventListener).toHaveBeenCalledTimes(2);
    });

    it('uses Zotero 8 MenuManager when available and unregisters menus cleanly on shutdown', async () => {
        const f = fixture();
        const registered: any[] = [];
        const unregisterMenu = vi.fn();
        const win2 = {ZoteroPane: {getSelectedItems: () => [f.original]}, openDialog: vi.fn(() => ({closed: false, addEventListener: vi.fn(), focus: vi.fn(), close: vi.fn()}))};
        const zotero = Object.assign(f.zotero, {
            locale: 'en-US',
            getMainWindow: () => win2,
            getMainWindows: () => [win2],
            MenuManager: {
                registerMenu: vi.fn((cfg: any) => {registered.push(cfg); return cfg.menuID;}),
                unregisterMenu,
            },
        });
        Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
        await native.startup({id: 'fluentread@fluentread.app', version: '0.0.40', rootURI: 'file:///plugin/'});
        expect(registered).toHaveLength(2);
        expect(registered[0]).toMatchObject({target: 'main/library/item', pluginID: 'fluentread@fluentread.app'});
        expect(registered[1]).toMatchObject({target: 'main/menubar/tools', pluginID: 'fluentread@fluentread.app'});
        const setEnabled = vi.fn(); const setVisible = vi.fn();
        registered[0].menus[0].onShowing({}, {window: win2, setEnabled, setVisible});
        expect(setEnabled).toHaveBeenCalledWith(true);
        registered[0].menus[0].onCommand({}, {window: win2});
        await new Promise(resolve => setImmediate(resolve));
        expect(win2.openDialog).toHaveBeenCalledOnce();
        await native.shutdown();
        expect(unregisterMenu).toHaveBeenCalledWith('fluentread-zotero-item-translate');
        expect(unregisterMenu).toHaveBeenCalledWith('fluentread-zotero-tools-workspace');
    });

    it.each(['partial-false', 'throws'] as const)('falls back cleanly to XUL menus when MenuManager.registerMenu fails (%s)', async mode => {
        const f = fixture();
        document.body.innerHTML = '<div id="zotero-itemmenu"></div><div id="menu_ToolsPopup"></div>';
        (document as any).createXULElement = (name: string) => document.createElement(name);
        const unregisterMenu = vi.fn();
        const registerMenu = vi.fn((cfg: any) => {
            if (mode === 'throws') throw new Error('MenuManager unavailable');
            return cfg.menuID === 'fluentread-zotero-item-translate' ? cfg.menuID : false;
        });
        const win = {document, ZoteroPane: {getSelectedItems: () => [f.original]}, openDialog: vi.fn()};
        const zotero = Object.assign(f.zotero, {
            locale: 'zh-CN',
            getMainWindow: () => win,
            getMainWindows: () => [win],
            MenuManager: {registerMenu, unregisterMenu},
        });
        Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
        await native.startup({id: 'fluentread@fluentread.app', version: '0.0.40', rootURI: 'file:///plugin/'});

        if (mode === 'partial-false') {
            expect(unregisterMenu).toHaveBeenCalledWith('fluentread-zotero-item-translate');
        }
        expect(document.getElementById('fluentread-zotero-translate')).not.toBeNull();
        expect(document.getElementById('fluentread-zotero-workspace')).not.toBeNull();

        await native.shutdown();
        expect(document.getElementById('fluentread-zotero-translate')).toBeNull();
        expect(document.getElementById('fluentread-zotero-workspace')).toBeNull();
    });

    it('aborts cold-start cleanly if shutdown arrives while awaiting initializationPromise or uiReadyPromise', async () => {
        const f = fixture();
        let resolveInit!: () => void;
        const initPromise = new Promise<void>(resolve => {resolveInit = resolve;});
        const zotero = Object.assign(f.zotero, {
            initializationPromise: initPromise,
            uiReadyPromise: Promise.resolve(),
            getMainWindow: () => undefined,
            getMainWindows: () => [],
        });
        Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
        const starting = native.startup({id: 'test@fluentread', version: '0.0.40', rootURI: 'file:///plugin/'});
        await native.shutdown();
        resolveInit();
        await starting;
        expect(zotero.Reader.registerEventListener).not.toHaveBeenCalled();
        expect(native.getHost()).toBeUndefined();
    });

    it('bounds workspace.dispose() with a timeout during shutdown so Zotero exit never hangs', async () => {
        vi.useFakeTimers();
        try {
            const f = fixture();
            const workspace = {
                closed: false,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                focus: vi.fn(),
                close: vi.fn(),
                FluentReadWorkspace: {receive: vi.fn(), dispose: vi.fn(() => new Promise<void>(() => {}))},
            };
            const win = {openDialog: vi.fn(() => workspace)};
            const zotero = Object.assign(f.zotero, {locale: 'zh-CN', getMainWindow: () => win, getMainWindows: () => []});
            Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
            const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
            await native.startup({id: 'test@fluentread', version: '0.0.40', rootURI: 'file:///plugin/'});
            native.openWorkspace();
            const shuttingDown = native.shutdown({id: 'test@fluentread', version: '0.0.40', rootURI: 'file:///plugin/'}, 2);
            await vi.advanceTimersByTimeAsync(1100);
            await shuttingDown;
            expect(workspace.close).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally {vi.useRealTimers();}
    });
});

describe('Zotero bootstrap.js lifecycle', () => {
    async function loadBootstrap(overrides: Record<string, unknown> = {}) {
        const source = await readFile(bootstrapPath, 'utf8');
        const destruct = vi.fn();
        const registerChrome = vi.fn(() => ({destruct}));
        const notifyObservers = vi.fn();
        const ioRemove = vi.fn(async () => {});
        const loadSubScript = vi.fn();
        const sandbox: any = {
            Components: {
                classes: {'@mozilla.org/addons/addon-manager-startup;1': {getService: () => ({registerChrome})}},
                interfaces: {amIAddonManagerStartup: {}, nsIFile: {}},
            },
            Services: {
                io: {newURI: (spec: string) => ({spec})},
                scriptloader: {loadSubScript},
                obs: {notifyObservers},
                dirsvc: {get: () => ({path: '/profile'})},
            },
            IOUtils: {remove: ioRemove},
            PathUtils: {join: (...parts: string[]) => parts.join('/')},
            ...overrides,
        };
        sandbox.globalThis = sandbox;
        vm.runInNewContext(source, sandbox, {filename: 'bootstrap.js'});
        return {sandbox, destruct, registerChrome, notifyObservers, ioRemove, loadSubScript};
    }

    it('cleans up chrome registration and global handle when startup fails, and removes credentials only on uninstall', async () => {
        const {sandbox, destruct, registerChrome, notifyObservers, ioRemove, loadSubScript} = await loadBootstrap();
        await expect(sandbox.startup({}, 1)).rejects.toThrow('rootURI');

        // Failure in native.startup rolls back chrome registration and deletes globalThis.FluentReadZotero.
        loadSubScript.mockImplementationOnce(() => {
            sandbox.FluentReadZotero = {startup: vi.fn(async () => {throw new Error('boom');}), shutdown: vi.fn(async () => {})};
        });
        await expect(sandbox.startup({resourceURI: {spec: 'file:///plugin/'}}, 1)).rejects.toThrow('boom');
        expect(registerChrome).toHaveBeenCalledOnce();
        expect(destruct).toHaveBeenCalledOnce();
        expect(sandbox.FluentReadZotero).toBeUndefined();

        // Successful startup + shutdown cleans up module, global handle, and chrome registration.
        const nativeShutdown = vi.fn(async () => {});
        loadSubScript.mockImplementationOnce(() => {
            sandbox.FluentReadZotero = {startup: vi.fn(async () => {}), shutdown: nativeShutdown};
        });
        await sandbox.startup({rootURI: 'file:///plugin'}, 1);
        await sandbox.shutdown({rootURI: 'file:///plugin/'}, 2);
        expect(nativeShutdown).toHaveBeenCalledOnce();
        expect(destruct).toHaveBeenCalledTimes(2);
        expect(sandbox.FluentReadZotero).toBeUndefined();

        // Upgrade invalidates startup cache; uninstall (6) removes credentials.json while upgrade (7) preserves it.
        sandbox.install({}, 7);
        expect(notifyObservers).toHaveBeenCalledWith(null, 'startupcache-invalidate');
        await sandbox.uninstall({}, 7);
        expect(ioRemove).not.toHaveBeenCalled();
        await sandbox.uninstall({}, 6);
        expect(ioRemove).toHaveBeenCalledWith('/profile/fluentread/credentials.json', {ignoreAbsent: true});
    });
});
