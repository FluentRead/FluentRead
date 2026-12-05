import {readFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {parseHTML} from 'linkedom';
import {describe, expect, it, vi} from 'vitest';
import {createZoteroHost, contentFingerprint, FLUENTREAD_OUTPUT_TAG, FLUENTREAD_SOURCE_TAG_PREFIX, isGeneratedAttachment, sanitizeNoteHTML} from '../integrations/zotero/platform';
import {createNativeIntegration} from '../integrations/zotero/native';
import {buildInlineSelectionWidget, buildReaderToolbarControls} from '../integrations/zotero/nativeReaderUI';
import {renderNativeItemPane} from '../integrations/zotero/nativeItemPane';
import {defaultSettings} from '../integrations/zotero/settings';
import type {AttachmentSource, LiveQueueBridge, TranslationSettings, TranslationTask} from '../integrations/zotero/contracts';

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
    it('retains per-service keys in multi-service credential vault, enforces endpoint binding, and redacts all saved keys', async () => {
        const f = fixture();
        await f.host.saveSettings({...defaultSettings, service: 'deepseek', model: 'deepseek-chat', apiKey: 'sk-deepseek-secret'});
        await f.host.saveSettings({...defaultSettings, service: 'claude', model: 'claude-sonnet-5-5', apiKey: 'sk-claude-secret'});
        await f.host.saveSettings({...defaultSettings, service: 'free', apiKey: ''});

        // Both provider keys stay retained and bound to their respective endpoints without leaking across endpoints.
        expect(await f.host.loadServiceKey!('deepseek', '')).toBe('sk-deepseek-secret');
        expect(await f.host.loadServiceKey!('claude', '')).toBe('sk-claude-secret');
        expect(await f.host.loadServiceKey!('deepseek', 'https://other-proxy.example/v1')).toBe('');

        // Restarting host and switching back to deepseek restores its vaulted key cleanly while keeping credentials out of settings.json.
        expect(JSON.stringify(f.files.get('/profile/fluentread/settings.json'))).not.toMatch(/sk-deepseek-secret|sk-claude-secret/);
        const restarted = createZoteroHost(f.environment);
        expect((await restarted.loadSettings()).service).toBe('free');
        expect(await restarted.loadServiceKey!('deepseek')).toBe('sk-deepseek-secret');

        // Task persistence redacts ALL vaulted keys (even when currently on keyless 'free' service).
        const source = await restarted.readAttachment(2, signal());
        await restarted.saveTasks([Object.assign(task(source), {
            error: 'leaked sk-deepseek-secret and sk-claude-secret',
            warnings: ['warn sk-claude-secret'],
        })]);
        const savedTasks = await restarted.loadTasks() as any[];
        expect(JSON.stringify(savedTasks)).not.toMatch(/sk-deepseek-secret|sk-claude-secret/);
        expect(savedTasks[0].error).toBe('leaked [已隐藏凭据] and [已隐藏凭据]');
        expect(savedTasks[0].warnings).toEqual(['warn [已隐藏凭据]']);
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
    it('persists bounded translation cache in cache.json with 0o600 permissions and clears cleanly', async () => {
        const f = fixture();
        expect(await f.host.loadTranslationCache!()).toEqual([]);
        await f.host.saveTranslationCache!([['k1', '译文一'], ['k2', '译文二']]);
        expect(f.io.writeJSON).toHaveBeenCalledWith(
            '/profile/fluentread/cache.json',
            [['k1', '译文一'], ['k2', '译文二']],
            expect.objectContaining({tmpPath: expect.stringMatching(/^\/profile\/fluentread\/cache\.json\..+\.tmp$/u), flush: true}),
        );
        expect(f.io.setPermissions).toHaveBeenCalledWith('/profile/fluentread/cache.json', 0o600);
        expect(await f.host.loadTranslationCache!()).toEqual([
            ['k1', '译文一'],
            ['k2', '译文二'],
        ]);
        await f.host.clearTranslationCache!();
        expect(await f.host.loadTranslationCache!()).toEqual([]);
    });
    it('saves and updates sanitized item-level notes on regular items even without PDF attachments', async () => {
        const f = fixture();
        // Regular item #1 has parent item semantics; works directly AND via child attachment #2.
        const noteId1 = await f.host.saveItemNote!(1, '<h3>摘要翻译</h3><p onclick="x()">译文<script>bad()</script></p>', 'fluentread:abstract');
        const note1 = f.records.get(noteId1);
        expect(note1.parentID).toBe(1);
        expect(note1.note).toContain('<h3>摘要翻译</h3><p>译文</p>');
        expect(note1.note).not.toMatch(/onclick|<script|bad\(\)/);
        expect(note1.tags).toContain('fluentread:abstract');

        // Re-saving with same tag updates the existing note idempotently (no duplicate note created).
        const noteId2 = await f.host.saveItemNote!(2, '<p>更新后的摘要译文</p>', 'fluentread:abstract');
        expect(noteId2).toBe(noteId1);
        expect(f.records.get(noteId1).note).toContain('更新后的摘要译文');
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

        // Reader selection listener renders inline translation widget (no forced popup) for PDF and EPUB.
        const selectionListener = (f.zotero.Reader as any).registerEventListener.mock.calls.find((c: any[]) => c[0] === 'renderTextSelectionPopup')[1];
        const popup = document.createElement('div'); document.body.append(popup);
        selectionListener({reader: {itemID: 11}, doc: document, params: {annotation: {text: 'epub text', position: {pageIndex: 2}}}, append: (node: Element) => popup.append(node)});
        expect(popup.querySelector('.fluentread-zotero-selection')).not.toBeNull();
        expect(popup.querySelector('.fr-z-sel-card')).not.toBeNull();

        // Reader toolbar listener renders icon buttons for both original and generated PDFs (to allow 1-click source switch).
        const toolbarListener = (f.zotero.Reader as any).registerEventListener.mock.calls.find((c: any[]) => c[0] === 'renderToolbar')[1];
        const toolbar = document.createElement('div'); document.body.append(toolbar);
        toolbarListener({reader: {itemID: 12}, doc: document, append: (node: Element) => toolbar.append(node)});
        expect(toolbar.querySelector('.fluentread-zotero-toolbar')).not.toBeNull();
        expect(toolbar.querySelector('.fluentread-zotero-assist-btn')).not.toBeNull();
        const origToolbar = document.createElement('div'); document.body.append(origToolbar);
        toolbarListener({reader: {itemID: 2}, doc: document, append: (node: Element) => origToolbar.append(node)});
        (origToolbar.querySelector('.fluentread-zotero-toolbar') as HTMLButtonElement).click();
        await new Promise(resolve => setImmediate(resolve));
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
        const submenu = registered[0].menus[0];
        expect(submenu.menuType).toBe('submenu');
        submenu.menus[0].onShowing({}, {window: win2, setEnabled, setVisible});
        expect(setEnabled).toHaveBeenCalledWith(true);
        submenu.menus[0].onCommand({}, {window: win2});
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

    it('uses .tooltiptext on fluentread-pane-sidenav in both FTL files and omits stray sidenav label', async () => {
        const zhFtl = await readFile(resolve(testDir, '../integrations/zotero/locale/zh-CN/fluentread.ftl'), 'utf8');
        const enFtl = await readFile(resolve(testDir, '../integrations/zotero/locale/en-US/fluentread.ftl'), 'utf8');
        expect(zhFtl).toMatch(/^fluentread-pane-sidenav[ \t]*=[ \t]*\n[ \t]+\.tooltiptext[ \t]*=[ \t]*流畅阅读/mu);
        expect(enFtl).toMatch(/^fluentread-pane-sidenav[ \t]*=[ \t]*\n[ \t]+\.tooltiptext[ \t]*=[ \t]*FluentRead/mu);
        expect(zhFtl).not.toMatch(/^fluentread-pane-sidenav[ \t]*=[ \t]*\S/mu);
        expect(enFtl).not.toMatch(/^fluentread-pane-sidenav[ \t]*=[ \t]*\S/mu);
        expect(zhFtl).toMatch(/^fluentread-menu-abstract[ \t]*=\s*\n[ \t]+\.label[ \t]*=[ \t]*翻译标题与摘要/mu);
        expect(enFtl).toMatch(/^fluentread-menu-abstract[ \t]*=\s*\n[ \t]+\.label[ \t]*=[ \t]*Translate Title & Abstract/mu);

        const f = fixture();
        const registerSection = vi.fn((_cfg: any) => 'sec-sidenav');
        const registerMenu = vi.fn((cfg: any) => cfg.menuID);
        let bridgeReadyDuringPrefRegister = false;
        const registerPrefPane = vi.fn((_cfg: any) => {
            bridgeReadyDuringPrefRegister = Boolean(zotero.FluentReadBridge?.host);
            return 'pref-fr';
        });
        const zotero = Object.assign(f.zotero, {
            locale: 'zh-CN',
            getMainWindow: () => undefined,
            getMainWindows: () => [],
            ItemPaneManager: {registerSection, unregisterSection: vi.fn()},
            PreferencePanes: {register: registerPrefPane, unregister: vi.fn()},
            MenuManager: {registerMenu, unregisterMenu: vi.fn()},
        });
        Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
        await native.startup({id: 'fluentread@fluentread.app', version: '0.0.40', rootURI: 'file:///plugin/'});

        expect(registerSection).toHaveBeenCalledOnce();
        const sectionConfig = registerSection.mock.calls[0][0];
        expect(sectionConfig.sidenav).toEqual({
            l10nID: 'fluentread-pane-sidenav',
            icon: 'chrome://fluentread/content/icons/fluentread-20.svg',
        });
        expect('label' in sectionConfig.sidenav).toBe(false);
        const rootSubmenu = registerMenu.mock.calls[0][0].menus[0];
        expect(rootSubmenu.icon).toBe('chrome://fluentread/content/icons/16.png');
        expect(rootSubmenu.menus.some((m: any) => m.l10nID === 'fluentread-menu-abstract')).toBe(true);

        // FluentReadBridge exposes cache stats, clearTranslationCache, and testConnection for Preferences pane.
        expect(typeof zotero.FluentReadBridge.getCacheStats).toBe('function');
        expect(typeof zotero.FluentReadBridge.clearTranslationCache).toBe('function');
        expect(typeof zotero.FluentReadBridge.testConnection).toBe('function');
        expect(zotero.FluentReadBridge.getCacheStats()).toEqual({entries: 0});
        expect(await zotero.FluentReadBridge.clearTranslationCache()).toBe(false);

        // PreferencePanes.register uses rootURI + content/preferences.xhtml with NO XUL scripts/stylesheets and bridge already published.
        expect(bridgeReadyDuringPrefRegister).toBe(true);
        expect(registerPrefPane).toHaveBeenCalledOnce();
        const prefConfig = registerPrefPane.mock.calls[0][0];
        expect(prefConfig).toEqual({
            pluginID: 'fluentread@fluentread.app',
            src: 'file:///plugin/content/preferences.xhtml',
            label: '流畅阅读',
            image: 'chrome://fluentread/content/icons/48.png',
        });
        expect('scripts' in prefConfig).toBe(false);
        expect('stylesheets' in prefConfig).toBe(false);
        await native.shutdown();
    });

    it('defaults all 3 Reading Assist toggles to OFF when undefined/false in reader UI and item pane', async () => {
        const parsed = parseHTML('<!doctype html><html><head></head><body></body></html>');
        const readerDoc = parsed.window.document;
        let current: TranslationSettings = {...defaultSettings, hoverSentenceHighlight: undefined, informationHighlight: false, readingRuler: false};
        const controls = buildReaderToolbarControls(readerDoc, 2, false, {
            label: zh => zh,
            getSettings: () => current,
            updateSettings: async patch => {current = {...current, ...patch};},
            getTaskForAttachment: () => undefined,
            findRelation: async () => ({isGenerated: false}),
            onTranslateClick: vi.fn(),
            openQueue: vi.fn(),
            openPreferences: vi.fn(),
        });
        for (const btn of controls.buttons) readerDoc.body.appendChild(btn);
        const assistBtn = controls.buttons[1];
        expect(assistBtn.classList.contains('is-active')).toBe(false);
        expect(assistBtn.querySelector('.fr-z-tb-dot')).toBeNull();

        assistBtn.click();
        const switches = Array.from(readerDoc.querySelectorAll('.fr-z-popover [role="switch"]'));
        expect(switches.map(sw => sw.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false']);

        // Toggling hoverSentenceHighlight ON activates the reader assist button indicator.
        (switches[0] as HTMLElement).click();
        await Promise.resolve();
        expect(current.hoverSentenceHighlight).toBe(true);
        expect(assistBtn.classList.contains('is-active')).toBe(true);
        controls.cleanup();

        const paneBody = readerDoc.createElement('div');
        readerDoc.body.appendChild(paneBody);
        await renderNativeItemPane(
            {body: paneBody, item: {id: 2, deleted: false, isPDFAttachment: () => true}, tabType: 'library'},
            {
                label: zh => zh,
                getSettings: () => ({...defaultSettings, hoverSentenceHighlight: undefined, informationHighlight: false, readingRuler: false}),
                updateReadingAssist: async () => {},
                getTaskForAttachment: () => undefined,
                getActiveCount: () => 0,
                findRelation: async () => ({isGenerated: false}),
                getItemSummary: async () => undefined,
                translatePDF: async () => {},
                openAttachment: async () => {},
                pauseTask: async () => {},
                resumeTask: async () => {},
                cancelTask: async () => {},
                saveBilingualNote: async () => {},
                translateText: async () => '',
                getLastSelection: () => undefined,
                copyText: async () => true,
                openQueue: vi.fn(),
                openPreferences: vi.fn(),
            },
            () => false,
        );
        expect(paneBody.querySelectorAll('.fr-pane-btn.is-active')).toHaveLength(0);

        // Right Item Pane engine chip formats all curated Zotero services cleanly via serviceCatalog.
        for (const [service, expectedZh] of [
            ['free', '免费加速池'],
            ['bilibili', 'B站翻译'],
            ['deepseek', 'DeepSeek'],
            ['claude', 'Claude'],
            ['deepl', 'DeepL'],
            ['ollama', 'Ollama'],
        ] as const) {
            const chipPane = readerDoc.createElement('div');
            readerDoc.body.appendChild(chipPane);
            await renderNativeItemPane(
                {body: chipPane, item: {id: 2, deleted: false, isPDFAttachment: () => true}, tabType: 'library'},
                {
                    label: zh => zh,
                    getSettings: () => ({...defaultSettings, service}),
                    updateReadingAssist: async () => {},
                    getTaskForAttachment: () => undefined,
                    getActiveCount: () => 0,
                    findRelation: async () => ({isGenerated: false}),
                    getItemSummary: async () => undefined,
                    translatePDF: async () => {},
                    openAttachment: async () => {},
                    pauseTask: async () => {},
                    resumeTask: async () => {},
                    cancelTask: async () => {},
                    saveBilingualNote: async () => {},
                    translateText: async () => '',
                    getLastSelection: () => undefined,
                    copyText: async () => true,
                    openQueue: vi.fn(),
                    openPreferences: vi.fn(),
                },
                () => false,
            );
            expect(chipPane.querySelector('.fr-pane-chip')?.textContent).toBe(expectedZh);
            chipPane.remove();
        }
    });

    it('renders pure inline brand SVG in reader toolbar/selection, caps active pct at 99%, and clamps assist popover inside viewport', async () => {
        const parsed = parseHTML('<!doctype html><html><head></head><body></body></html>');
        const readerDoc = parsed.window.document;
        Object.defineProperty(parsed.window, 'innerWidth', {value: 520, configurable: true});
        Object.defineProperty(parsed.window, 'innerHeight', {value: 460, configurable: true});

        let activeTask: TranslationTask | undefined = {
            ...task(await fixture().host.readAttachment(2, signal())),
            state: 'running',
            total: 20,
            completed: 20,
        };
        const findRelation = vi.fn(async () => ({isGenerated: false, outputAttachmentID: activeTask?.state === 'completed' ? 99 : undefined}));
        const controls = buildReaderToolbarControls(readerDoc, 2, false, {
            label: zh => zh,
            getSettings: () => ({...defaultSettings}),
            updateSettings: async () => {},
            getTaskForAttachment: () => activeTask,
            findRelation,
            onTranslateClick: vi.fn(),
            openQueue: vi.fn(),
            openPreferences: vi.fn(),
        });
        for (const btn of controls.buttons) readerDoc.body.appendChild(btn);
        await Promise.resolve();

        const [translateBtn, assistBtn] = controls.buttons;
        // Zero chrome:// <img> inside reader iframe; inline brand SVG badge instead.
        expect(translateBtn.querySelector('img')).toBeNull();
        expect(translateBtn.querySelector('svg.fr-z-brand-svg rect[fill="#ef4776"]')).not.toBeNull();
        // Never displays misleading stuck 100% while still running/exporting.
        expect(translateBtn.querySelector('.fr-z-tb-pct')?.textContent).toBe('99%');

        // Repeated progress ticks do not spam findRelation until terminal state transition.
        expect(findRelation).toHaveBeenCalledTimes(1);
        controls.refresh();
        expect(findRelation).toHaveBeenCalledTimes(1);

        // Transitioning to completed immediately clears active styling & percentage and refreshes relation.
        activeTask = {...activeTask, state: 'completed', outputAttachmentID: 99};
        controls.refresh();
        await Promise.resolve();
        expect(translateBtn.classList.contains('is-active')).toBe(false);
        expect(translateBtn.querySelector('.fr-z-tb-pct')).toBeNull();
        expect(translateBtn.querySelector('.fr-z-tb-dot')).not.toBeNull();
        expect(findRelation).toHaveBeenCalledTimes(2);

        // Popover clamping: even with tiny/zero anchor bottom or near-bottom anchor, top stays safely >= 40 and inside viewport.
        assistBtn.getBoundingClientRect = () => ({left: 20, right: 48, top: 2, bottom: 10, width: 28, height: 8, x: 20, y: 2, toJSON: () => ({})});
        assistBtn.click();
        const popover = readerDoc.querySelector('.fr-z-popover') as HTMLElement;
        expect(popover).not.toBeNull();
        expect(Number.parseInt(popover.style.top, 10)).toBeGreaterThanOrEqual(40);
        expect(Number.parseInt(popover.style.left, 10)).toBeGreaterThanOrEqual(8);
        expect(Number.parseInt(popover.style.left, 10)).toBeLessThanOrEqual(520 - 256 - 8);
        controls.cleanup();

        // Inline selection widget also uses pure inline brand SVG with zero <img>.
        const sel = buildInlineSelectionWidget(readerDoc, 2, '[1]', 1, {
            label: zh => zh,
            getSettings: () => ({...defaultSettings}),
            translateSelection: async () => '1',
            saveSelectionNote: async () => {},
            copyText: async () => true,
            onSelectionStateChange: vi.fn(),
            openWorkspaceSelection: vi.fn(),
        });
        expect(sel.element.querySelector('img')).toBeNull();
        expect(sel.element.querySelector('svg.fr-z-brand-svg rect[fill="#ef4776"]')).not.toBeNull();
        sel.cleanup();

        // Item pane never displays misleading 100% while a task is still running/exporting.
        const paneBody = readerDoc.createElement('div');
        readerDoc.body.appendChild(paneBody);
        const exportingTask: TranslationTask = {
            ...task(await fixture().host.readAttachment(2, signal())),
            state: 'running',
            total: 10,
            completed: 10,
        };
        await renderNativeItemPane(
            {body: paneBody, item: {id: 2, deleted: false, isPDFAttachment: () => true}, tabType: 'library'},
            {
                label: zh => zh,
                getSettings: () => ({...defaultSettings}),
                updateReadingAssist: async () => {},
                getTaskForAttachment: () => exportingTask,
                getActiveCount: () => 1,
                findRelation: async () => ({isGenerated: false}),
                getItemSummary: async () => undefined,
                translatePDF: async () => {},
                openAttachment: async () => {},
                pauseTask: async () => {},
                resumeTask: async () => {},
                cancelTask: async () => {},
                saveBilingualNote: async () => {},
                translateText: async () => '',
                getLastSelection: () => undefined,
                copyText: async () => true,
                openQueue: vi.fn(),
                openPreferences: vi.fn(),
            },
            () => false,
        );
        expect(paneBody.textContent).toContain('导出保存中…');
        expect(paneBody.textContent).not.toContain('100%');
    });

    it('resolves parent paper title instead of generic Full Text PDF in selectedAttachments and readAttachmentMeta', async () => {
        const f = fixture();
        (f.parent as any).getField = (field: string) => field === 'title' ? 'Attention Is All You Need' : '';
        f.original.getField = () => 'Full Text PDF';
        f.original.attachmentFilename = 'vaswani2017.pdf';

        // Selecting parent regular item resolves parent paper title.
        f.zotero.getActiveZoteroPane = () => ({getSelectedItems: () => [f.parent]});
        expect((await f.host.selectedAttachments()).map(a => a.title)).toEqual(['Attention Is All You Need']);

        // Selecting child PDF directly also resolves parent paper title via Items.getAsync(parentID).
        f.zotero.getActiveZoteroPane = () => ({getSelectedItems: () => [f.original]});
        expect((await f.host.selectedAttachments()).map(a => a.title)).toEqual(['Attention Is All You Need']);

        // readAttachmentMeta also resolves parent paper title.
        expect((await f.host.readAttachmentMeta!(2, signal())).title).toBe('Attention Is All You Need');

        // Multiple PDF attachments under one parent: generic child uses parentTitle, distinct child uses "parentTitle — childTitle".
        const supplement = {
            id: 3, libraryID: 4, key: 'SUPP0001', parentID: 1,
            attachmentFilename: 'appendix.pdf', tags: [] as string[],
            isPDFAttachment: () => true, isRegularItem: () => false,
            hasTag: () => false,
            getField: () => 'Supplementary Material',
        };
        f.records.set(3, supplement);
        f.zotero.getActiveZoteroPane = () => ({getSelectedItems: () => [f.parent]});
        expect((await f.host.selectedAttachments()).map(a => a.title)).toEqual([
            'Attention Is All You Need',
            'Attention Is All You Need — Supplementary Material',
        ]);
    });

    it('requires confirmation via anchored XUL menupopup on main toolbar clicks, handles all states, and cleans up popup on unload', async () => {
        const f = fixture();
        (f.parent as any).getField = (field: string) => field === 'title' ? 'Attention Is All You Need' : '';
        f.original.getField = () => 'Full Text PDF';
        const parsed = parseHTML('<!doctype html><html><head></head><body><div id="mainPopupSet"></div><div id="zotero-items-toolbar"><button id="zotero-tb-note-add"></button></div></body></html>');
        const mainDoc = parsed.window.document;
        const openPopupMock = vi.fn();
        const hidePopupMock = vi.fn();
        (mainDoc as any).createXULElement = (name: string) => {
            const el: any = mainDoc.createElement(name);
            if (name === 'menupopup') {
                el.openPopup = openPopupMock;
                el.hidePopup = hidePopupMock;
            }
            return el;
        };

        const bridgeListeners = new Set<() => void>();
        const bridgeTasks: TranslationTask[] = [];
        const enqueueMock = vi.fn(async (atts?: any[], override?: any) => {
            const target = atts?.[0];
            if (!target) return 0;
            const baseSettings = task(await f.host.readAttachment(2, signal())).settings;
            bridgeTasks.push({
                id: `fr-live-task-${bridgeTasks.length + 1}`,
                attachmentID: target.id,
                libraryID: target.libraryID,
                attachmentKey: target.key,
                title: target.title,
                state: 'running',
                phase: 'translating',
                createdAt: 1,
                updatedAt: 1,
                settings: {...baseSettings, ...(override?.output ? {output: override.output} : {})},
                translations: [],
                completed: 1,
                total: 2,
            });
            for (const fn of bridgeListeners) fn();
            return 1;
        });
        const mockBridge: LiveQueueBridge = {
            get tasks() {return bridgeTasks;},
            subscribe: fn => {bridgeListeners.add(fn); return () => bridgeListeners.delete(fn);},
            enqueue: enqueueMock,
            pause: vi.fn(async () => {}),
            pauseAll: vi.fn(async () => 0),
            resume: vi.fn(async () => {}),
            resumeAll: vi.fn(async () => 0),
            retryFailed: vi.fn(async () => 0),
            retryWithCurrentSettings: vi.fn(async () => true),
            cancel: vi.fn(async () => {}),
            removeTask: vi.fn(async () => true),
            clearFinished: vi.fn(async () => {}),
            saveBilingualNote: vi.fn(async () => {}),
            isSavingNote: () => false,
            getTaskForAttachment: id => [...bridgeTasks].reverse().find(t => t.attachmentID === id),
        };

        // Intercept runner browser mount and trigger load with FluentReadRunner mock.
        const origAppend = mainDoc.documentElement.appendChild.bind(mainDoc.documentElement);
        mainDoc.documentElement.appendChild = ((node: any) => {
            const res = origAppend(node);
            if (node?.id === 'fluentread-zotero-bg-runner') {
                node.contentWindow = {
                    FluentReadRunner: {
                        start: vi.fn(async () => ({bridge: mockBridge, dispose: vi.fn(async () => {})})),
                    },
                };
                queueMicrotask(() => node.dispatchEvent(new parsed.window.Event('load')));
            }
            return res;
        }) as any;

        let selectedItems: any[] = [f.original];
        const openDialog = vi.fn(() => ({
            closed: false,
            location: {href: 'chrome://fluentread/content/workspace.html'},
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            focus: vi.fn(),
            close: vi.fn(),
            FluentReadWorkspace: {receive: vi.fn(), dispose: vi.fn(async () => {})},
        }));
        const openPreferences = vi.fn();
        const win: any = {
            document: mainDoc,
            location: {href: 'chrome://zotero/content/zoteroPane.xhtml'},
            ZoteroPane: {getSelectedItems: () => selectedItems},
            openDialog,
        };
        const zotero = Object.assign(f.zotero, {
            locale: 'zh-CN',
            getMainWindow: () => win,
            getMainWindows: () => [win],
            PreferencePanes: {register: vi.fn(() => 'pref-fr'), unregister: vi.fn()},
            Utilities: {Internal: {openPreferences}},
            ProgressWindow: class {
                changeHeadline = vi.fn(); addDescription = vi.fn(); show = vi.fn(); startCloseTimer = vi.fn(); close = vi.fn();
                ItemProgress = class {setProgress = vi.fn(); setText = vi.fn();};
            },
        });
        Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
        await native.startup({id: 'fluentread@fluentread.app', version: '0.0.40', rootURI: 'file:///plugin/'});
        await vi.waitFor(() => expect(bridgeListeners.size).toBe(1));

        const tbBtn = mainDoc.getElementById('fluentread-zotero-main-toolbar-btn')!;
        const popup = mainDoc.getElementById('fluentread-zotero-main-toolbar-popup')!;
        expect(tbBtn).not.toBeNull();
        expect(popup).not.toBeNull();
        expect(popup.parentElement?.id).toBe('mainPopupSet');
        expect(tbBtn.getAttribute('tooltiptext')).toContain('点击确认翻译');

        const menuLabels = () => Array.from(popup.querySelectorAll('menuitem')).map(el => el.getAttribute('label') || '');
        const findMenuItem = (substr: string) => Array.from(popup.querySelectorAll('menuitem')).find(el => (el.getAttribute('label') || '').includes(substr))!;
        const assertFlushAligned = () => {
            for (const item of Array.from(popup.querySelectorAll('menuitem'))) {
                expect(item.hasAttribute('image')).toBe(false);
                expect(item.getAttribute('class')).not.toBe('menuitem-iconic');
            }
        };

        // 1. Untranslated PDF: clicking toolbar button MUST NOT enqueue immediately; opens clear 2-line header + separator + actions using real paper title.
        tbBtn.dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(openPopupMock).toHaveBeenCalledTimes(1));
        expect(openPopupMock).toHaveBeenLastCalledWith(tbBtn, 'after_start', 0, 4, false, false);
        expect(enqueueMock).not.toHaveBeenCalled();
        assertFlushAligned();
        expect(popup.querySelectorAll('menuseparator')).toHaveLength(2);
        expect(menuLabels()).toEqual([
            '已选文献：Attention Is All You Need',
            '微软翻译 · 保持原版式 · 译至简体中文',
            '翻译该文献（双语对照 PDF · 默认）',
            '翻译该文献（仅译文 PDF）',
            '打开流畅阅读工作台',
            '修改翻译设置…',
        ]);
        expect(findMenuItem('已选文献：').getAttribute('disabled')).toBe('true');
        expect(findMenuItem('微软翻译').getAttribute('disabled')).toBe('true');

        // Confirming in the menu starts background translation with real paper title and shows badge "1".
        findMenuItem('翻译该文献（双语对照 PDF · 默认）').dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
        expect(enqueueMock).toHaveBeenLastCalledWith(
            [expect.objectContaining({id: 2, title: 'Attention Is All You Need'})],
            {output: 'bilingual'},
        );
        expect(tbBtn.getAttribute('data-fr-active')).toBe('1');
        expect(openDialog).not.toHaveBeenCalled();

        // 2. Active task in queue: popup offers "查看该文献翻译进度" and workspace count without re-enqueuing.
        tbBtn.dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(openPopupMock).toHaveBeenCalledTimes(2));
        assertFlushAligned();
        expect(popup.querySelectorAll('menuseparator')).toHaveLength(2);
        expect(menuLabels()).toEqual([
            '已选文献：Attention Is All You Need（翻译中）',
            '查看该文献翻译进度',
            '打开流畅阅读工作台（1 项进行中）',
            '修改翻译设置…',
        ]);
        findMenuItem('查看该文献翻译进度').dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(openDialog).toHaveBeenCalledTimes(1));
        expect(enqueueMock).toHaveBeenCalledTimes(1);

        // 3. Task completes -> badge "1" clears immediately!
        bridgeTasks[0].state = 'completed';
        bridgeTasks[0].outputAttachmentID = 88;
        for (const fn of bridgeListeners) fn();
        expect(tbBtn.hasAttribute('data-fr-active')).toBe(false);

        // 4. Single selected PDF with generated translated output: popup offers open + retranslate options.
        const generated = {
            id: 88, libraryID: 4, key: 'OUT88KEY', parentID: 1,
            attachmentFilename: 'fluentread-task-bilingual.pdf',
            tags: [FLUENTREAD_OUTPUT_TAG, `${FLUENTREAD_SOURCE_TAG_PREFIX}PDFABCDE`],
            isPDFAttachment: () => true, isRegularItem: () => false,
            hasTag(t: string) {return this.tags.includes(t);},
            getField: () => 'Paper · 双语',
        };
        f.records.set(88, generated);
        tbBtn.dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(openPopupMock).toHaveBeenCalledTimes(3));
        assertFlushAligned();
        expect(popup.querySelectorAll('menuseparator')).toHaveLength(2);
        expect(menuLabels()).toEqual([
            '已选文献：Attention Is All You Need（已有译文）',
            '微软翻译 · 保持原版式 · 译至简体中文',
            '打开该文献译文 PDF',
            '重新翻译该文献（双语对照 PDF）',
            '重新翻译该文献（仅译文 PDF）',
            '打开流畅阅读工作台',
            '修改翻译设置…',
        ]);
        expect(f.zotero.Reader.open).not.toHaveBeenCalled();
        findMenuItem('打开该文献译文 PDF').dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(f.zotero.Reader.open).toHaveBeenCalledWith(88));
        expect(enqueueMock).toHaveBeenCalledTimes(1);

        // Clicking retranslate confirmation enqueues with requested mode.
        findMenuItem('重新翻译该文献（仅译文 PDF）').dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2));
        expect(enqueueMock).toHaveBeenLastCalledWith([expect.objectContaining({id: 2})], {output: 'translated'});
        bridgeTasks[1].state = 'completed';
        for (const fn of bridgeListeners) fn();

        // 5. Multiple untranslated PDFs selected: batch confirmation labels.
        const secondPdf = {
            id: 20, libraryID: 4, key: 'PDFSECOND', parentID: false as const,
            attachmentFilename: 'bert.pdf', tags: [] as string[],
            isPDFAttachment: () => true, isRegularItem: () => false,
            hasTag: () => false,
            getField: () => 'BERT Pre-training',
        };
        f.records.set(20, secondPdf);
        selectedItems = [f.original, secondPdf];
        tbBtn.dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(openPopupMock).toHaveBeenCalledTimes(4));
        assertFlushAligned();
        expect(menuLabels()).toEqual([
            '已选 2 篇文献：Attention Is All You … 等',
            '微软翻译 · 保持原版式 · 译至简体中文',
            '批量翻译这 2 篇文献（双语对照 PDF · 默认）',
            '批量翻译这 2 篇文献（仅译文 PDF）',
            '打开流畅阅读工作台',
            '修改翻译设置…',
        ]);

        // 6. Switching to another curated service updates the confirmation header dynamically via serviceCatalog.
        selectedItems = [f.original];
        await native.getHost()!.saveSettings({...defaultSettings, service: 'deepseek', model: 'deepseek-chat', apiKey: 'sk-ds'});
        tbBtn.dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(openPopupMock).toHaveBeenCalledTimes(5));
        expect(menuLabels()[1]).toBe('DeepSeek · 保持原版式 · 译至简体中文');

        await native.getHost()!.saveSettings({...defaultSettings, service: 'free'});
        tbBtn.dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(openPopupMock).toHaveBeenCalledTimes(6));
        expect(menuLabels()[1]).toBe('免费加速池 · 保持原版式 · 译至简体中文');

        // 7. Nothing selected: disabled status + workspace + preferences.
        selectedItems = [];
        tbBtn.dispatchEvent(new parsed.window.Event('command'));
        await vi.waitFor(() => expect(openPopupMock).toHaveBeenCalledTimes(7));
        assertFlushAligned();
        expect(menuLabels()).toEqual([
            '请先选中一篇 PDF 文献',
            '打开流畅阅读工作台',
            '修改翻译设置…',
        ]);
        expect(findMenuItem('请先选中一篇 PDF 文献').getAttribute('disabled')).toBe('true');
        findMenuItem('修改翻译设置…').dispatchEvent(new parsed.window.Event('command'));
        expect(openPreferences).toHaveBeenCalledWith('pref-fr');

        // 8. Right-click shortcut opens/focuses workspace directly.
        tbBtn.dispatchEvent(new parsed.window.Event('contextmenu'));
        await vi.waitFor(() => expect(openDialog.mock.results[0].value.focus).toHaveBeenCalled());

        // 9. Unload cleans up the created menupopup.
        native.onMainWindowUnload({window: win});
        expect(mainDoc.getElementById('fluentread-zotero-main-toolbar-popup')).toBeNull();
        expect(mainDoc.getElementById('fluentread-zotero-main-toolbar-btn')).toBeNull();
        await native.shutdown();
    });

    it('translates title & abstract via fluentread-menu-abstract menu item using runnerBridge cache and notifies user', async () => {
        const f = fixture();
        (f.parent as any).getField = (field: string) => {
            if (field === 'title') return 'Attention Is All You Need';
            if (field === 'abstractNote') return 'We propose a new simple network architecture.';
            return '';
        };
        const parsed = parseHTML('<!doctype html><html><head></head><body><div id="zotero-items-toolbar"></div></body></html>');
        const mainDoc = parsed.window.document;
        (mainDoc as any).createXULElement = (name: string) => mainDoc.createElement(name);

        const translateSelection = vi.fn(async (raw: string) =>
            raw.includes('Attention') ? '注意力机制就是你所需的一切' : '我们提出了一种全新的简洁网络架构。');
        const mockBridge: LiveQueueBridge = {
            tasks: [],
            subscribe: () => () => {},
            enqueue: vi.fn(async () => 0),
            pause: vi.fn(async () => {}),
            pauseAll: vi.fn(async () => 0),
            resume: vi.fn(async () => {}),
            resumeAll: vi.fn(async () => 0),
            retryFailed: vi.fn(async () => 0),
            retryWithCurrentSettings: vi.fn(async () => true),
            cancel: vi.fn(async () => {}),
            removeTask: vi.fn(async () => true),
            clearFinished: vi.fn(async () => {}),
            saveBilingualNote: vi.fn(async () => {}),
            isSavingNote: () => false,
            getTaskForAttachment: () => undefined,
            translateSelection,
            getCacheStats: () => ({entries: 2}),
            clearTranslationCache: vi.fn(async () => true),
        };
        const origAppend = mainDoc.documentElement.appendChild.bind(mainDoc.documentElement);
        mainDoc.documentElement.appendChild = ((node: any) => {
            const res = origAppend(node);
            if (node?.id === 'fluentread-zotero-bg-runner') {
                node.contentWindow = {
                    FluentReadRunner: {
                        start: vi.fn(async () => ({bridge: mockBridge, dispose: vi.fn(async () => {})})),
                    },
                };
                queueMicrotask(() => node.dispatchEvent(new parsed.window.Event('load')));
            }
            return res;
        }) as any;

        const registeredMenus: any[] = [];
        const descriptions: string[] = [];
        const win: any = {
            document: mainDoc,
            location: {href: 'chrome://zotero/content/zoteroPane.xhtml'},
            ZoteroPane: {getSelectedItems: () => [f.parent]},
            openDialog: vi.fn(),
        };
        const zotero = Object.assign(f.zotero, {
            locale: 'zh-CN',
            getMainWindow: () => win,
            getMainWindows: () => [win],
            MenuManager: {
                registerMenu: vi.fn((cfg: any) => {registeredMenus.push(cfg); return cfg.menuID;}),
                unregisterMenu: vi.fn(),
            },
            ProgressWindow: class {
                changeHeadline = vi.fn();
                addDescription = (text: string) => {descriptions.push(text);};
                show = vi.fn();
                startCloseTimer = vi.fn();
                close = vi.fn();
            },
        });
        Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
        await native.startup({id: 'fluentread@fluentread.app', version: '0.0.40', rootURI: 'file:///plugin/'});
        await vi.waitFor(() => expect(zotero.FluentReadBridge.getCacheStats()).toEqual({entries: 2}));

        const abstractMenu = registeredMenus[0].menus[0].menus.find((m: any) => m.l10nID === 'fluentread-menu-abstract');
        expect(abstractMenu).toBeDefined();
        const setEnabled = vi.fn();
        abstractMenu.onShowing({}, {window: win, setEnabled, setVisible: vi.fn()});
        expect(setEnabled).toHaveBeenCalledWith(true);

        abstractMenu.onCommand({}, {window: win});
        await vi.waitFor(() => expect(translateSelection).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(descriptions.some(d => d.includes('注意力机制就是你所需的一切'))).toBe(true));

        expect(await zotero.FluentReadBridge.clearTranslationCache()).toBe(true);
        expect(mockBridge.clearTranslationCache).toHaveBeenCalledOnce();
        await native.shutdown();
    });

    it('falls back to opening workspace (never auto-translating) when non-XUL host lacks menupopup.openPopup', async () => {
        const f = fixture();
        const parsed = parseHTML('<!doctype html><html><head></head><body><div id="zotero-items-toolbar"><button id="zotero-tb-note-add"></button></div></body></html>');
        const mainDoc = parsed.window.document;
        const openDialog = vi.fn(() => ({
            closed: false,
            location: {href: 'chrome://fluentread/content/workspace.html'},
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            focus: vi.fn(),
            close: vi.fn(),
            FluentReadWorkspace: {receive: vi.fn(), dispose: vi.fn(async () => {})},
        }));
        const win: any = {
            document: mainDoc,
            ZoteroPane: {getSelectedItems: () => [f.original]},
            openDialog,
        };
        const zotero = Object.assign(f.zotero, {
            locale: 'zh-CN',
            getMainWindow: () => win,
            getMainWindows: () => [win],
        });
        Object.assign(zotero.Reader, {registerEventListener: vi.fn(), unregisterEventListener: vi.fn()});
        const native = createNativeIntegration({...f.environment, Zotero: zotero, Services: {dirsvc: {get: () => ({path: '/profile'})}}, Components: {interfaces: {nsIFile: {}}}});
        await native.startup({id: 'fluentread@fluentread.app', version: '0.0.40', rootURI: 'file:///plugin/'});

        const tbBtn = mainDoc.getElementById('fluentread-zotero-main-toolbar-btn')!;
        expect(tbBtn).not.toBeNull();
        tbBtn.click();
        await vi.waitFor(() => expect(openDialog).toHaveBeenCalledOnce());
        // Workspace opened cleanly without initialSelection/auto-enqueue payload.
        expect(openDialog).toHaveBeenCalledWith(
            'chrome://fluentread/content/workspace.html',
            'fluentread-zotero',
            expect.any(String),
            expect.not.objectContaining({initialSelection: true}),
        );
        await native.shutdown();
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
