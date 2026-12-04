import vm from 'node:vm';
import {describe, expect, it, vi} from 'vitest';
import {bilingualNote, restoreTasks, taskSettings, ZoteroTaskQueue} from '../integrations/zotero/queue';
import {defaultSettings} from '../integrations/zotero/settings';
import type {AttachmentSource, TranslationSettings, TranslationTask, ZoteroEngine, ZoteroHost} from '../integrations/zotero/contracts';
import type {ParsedDocument} from '../src/features/document-translation/core/document';

const settings = (): TranslationSettings => ({...defaultSettings, autoOpen: false});
const source = (): AttachmentSource => ({id: 12, libraryID: 1, key: 'PDFKEY', title: 'Paper',
    fileName: 'paper.pdf', bytes: new Uint8Array([1, 2]), fingerprint: 'hash-a', sourceURI: 'zotero://open-pdf/library/items/PDFKEY'});
const parsed = (): ParsedDocument => ({fileName: 'paper.pdf', format: 'pdf', label: 'PDF', parts: [],
    segments: [{id: 0, source: 'First paragraph', contextLabel: '第 1 页'}, {id: 1, source: 'Second paragraph', contextLabel: '第 2 页'}]});
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
async function done(queue: ZoteroTaskQueue) {
    await vi.waitFor(() => expect(queue.tasks.some(task => ['queued', 'running'].includes(task.state))).toBe(false));
}
function harness(stored: unknown = []) {
    const saved: TranslationTask[][] = [];
    const host: ZoteroHost = {
        loadSettings: vi.fn(async () => settings()), saveSettings: vi.fn(async () => {}),
        loadTasks: vi.fn(async () => stored), saveTasks: vi.fn(async tasks => {saved.push(JSON.parse(JSON.stringify(tasks)));}),
        selectedAttachments: vi.fn(async () => [source()]), readAttachment: vi.fn(async () => source()),
        saveOutput: vi.fn(async () => 99), saveNote: vi.fn(async () => 101),
        openAttachment: vi.fn(async () => {}), openSource: vi.fn(async () => {}), notify: vi.fn(),
    };
    const engine: ZoteroEngine = {
        parse: vi.fn(async () => parsed()),
        translate: vi.fn(async (_document, _settings, _signal, initial, commit) => {
            const result = ['第一段', '第二段'];
            result.forEach((text, id) => {if (!initial[id]) commit(id, text);}); return result;
        }),
        export: vi.fn(async () => new Uint8Array([37, 80, 68, 70])), selection: vi.fn(async () => '译文'), release: vi.fn(),
    };
    const current = settings();
    const queue = new ZoteroTaskQueue(host, engine, () => current);
    return {host, engine, queue, saved, current};
}

describe('Zotero persistent document queue', () => {
    it('counts replacement, blank and out-of-order progress without losing completed slots', async () => {
        const {queue, engine} = harness();
        const counts: number[] = [];
        vi.mocked(engine.parse).mockResolvedValue({...parsed(), segments: [0, 1, 2].map(id => ({id, source: `Paragraph ${id}`}))});
        vi.mocked(engine.translate).mockImplementationOnce(async (_document, _settings, _signal, _initial, commit) => {
            for (const [id, text] of [[2, 'two'], [0, '  '], [2, 'replacement'], [1, 'one'], [2, ''], [0, 'zero'], [2, 'two']] as const) {
                commit(id, text); counts.push(queue.tasks[0].completed);
            }
            return ['zero', 'one', 'two'];
        });
        await queue.initialize(); await queue.enqueue(); await done(queue);
        expect(counts).toEqual([1, 1, 1, 2, 1, 2, 3]);
        expect(queue.tasks[0]).toMatchObject({state: 'completed', completed: 3, total: 3, translations: ['zero', 'one', 'two']});
        await queue.dispose();
    });
    it('keeps progress slot reads linear for a large document', async () => {
        const {queue, engine} = harness();
        const size = 1000;
        let slotReads = 0;
        vi.mocked(engine.parse).mockResolvedValue({...parsed(), segments: Array.from({length: size}, (_, id) => ({id, source: `Paragraph ${id}`}))});
        vi.mocked(engine.translate).mockImplementationOnce(async (_document, _settings, _signal, _initial, commit) => {
            queue.tasks[0].translations = new Proxy(queue.tasks[0].translations, {get(target, property, receiver) {
                if (typeof property === 'string' && /^\d+$/u.test(property)) slotReads++;
                return Reflect.get(target, property, receiver);
            }});
            for (let id = 0; id < size; id++) commit(id, 'translated');
            return Array.from({length: size}, () => 'translated');
        });
        await queue.initialize(); await queue.enqueue(); await done(queue);
        expect(queue.tasks[0]).toMatchObject({state: 'completed', completed: size, total: size});
        await queue.dispose();
        expect(slotReads).toBeLessThanOrEqual(size * 3);
    });
    it('saves a full result, releases source bytes right after parse, records mixed scanned-page warnings, and never captures credentials', async () => {
        const {queue, host, engine, saved, current} = harness();
        current.apiKey = 'secret-for-current-endpoint';
        const src = source();
        vi.mocked(host.readAttachment).mockResolvedValue(src);
        vi.mocked(engine.parse).mockResolvedValueOnce({
            ...parsed(),
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1]),
                pages: [
                    {pageNumber: 1, width: 10, height: 10, segmentIndexes: [0], blocks: [], scanned: false},
                    {pageNumber: 2, width: 10, height: 10, segmentIndexes: [], blocks: [], scanned: true},
                ],
            },
        });
        vi.mocked(engine.translate).mockImplementationOnce(async (_doc, _set, _sig, _init, commit) => {
            expect(src.bytes.byteLength).toBe(0);
            commit(0, '第一段'); commit(1, '第二段');
            return ['第一段', '第二段'];
        });
        await queue.initialize(); await queue.enqueue(); await done(queue);
        expect(queue.tasks[0]).toMatchObject({
            state: 'completed', outputAttachmentID: 99, total: 2, completed: 2, fingerprint: 'hash-a',
            warnings: ['包含 1 页纯图/扫描页，已保留原页'],
        });
        expect(JSON.stringify(saved)).not.toContain('secret-for-current-endpoint');
        expect(host.saveOutput).toHaveBeenCalledOnce(); expect(engine.release).toHaveBeenCalledOnce();
        expect(host.openAttachment).not.toHaveBeenCalled(); await queue.dispose();
    });
    it('pauses active network work, rejects late text, and resumes only missing paragraphs', async () => {
        const {queue, engine} = harness();
        let lateCommit!: (id: number, text: string) => void;
        let finish!: (value: string[]) => void;
        vi.mocked(engine.translate).mockImplementationOnce(async (_document, _settings, signal, _initial, commit) => {
            commit(0, '第一段'); lateCommit = commit;
            return new Promise<string[]>((resolve, reject) => {
                finish = resolve; signal.addEventListener('abort', () => reject(signal.reason), {once: true});
            });
        });
        await queue.initialize(); await queue.enqueue();
        await vi.waitFor(() => expect(queue.tasks[0].completed).toBe(1));
        const id = queue.tasks[0].id; await queue.pause(id);
        lateCommit(1, '不应提交'); finish(['迟到', '迟到']); await tick();
        expect(queue.tasks[0].translations).toEqual(['第一段', '']);
        await queue.resume(id); await done(queue);
        expect(vi.mocked(engine.translate).mock.calls[1][3]).toEqual(['第一段', '']);
        expect(queue.tasks[0].state).toBe('completed'); await queue.dispose();
    });
    it('does not mix an old checkpoint with a replaced PDF', async () => {
        const first = harness(); await first.queue.initialize(); await first.queue.enqueue(); await done(first.queue);
        const task = {...first.queue.tasks[0], state: 'running' as const}; await first.queue.dispose();
        const {queue, host, engine} = harness([task]);
        vi.mocked(host.readAttachment).mockResolvedValue({...source(), fingerprint: 'hash-b'});
        await queue.initialize(); expect(queue.tasks[0].state).toBe('paused');
        expect(engine.translate).not.toHaveBeenCalled();
        await queue.resume(task.id); await done(queue);
        expect(queue.tasks[0]).toMatchObject({state: 'failed', error: expect.stringContaining('内容已变化')});
        expect(engine.translate).not.toHaveBeenCalled(); expect(host.saveOutput).not.toHaveBeenCalled(); await queue.dispose();
    });
    it('preserves out-of-order batch checkpoints across a restart', async () => {
        const {queue, engine, saved} = harness();
        vi.mocked(engine.translate).mockImplementationOnce(async (_document, _settings, signal, _initial, commit) => {
            commit(1, '第二段先完成');
            return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
        });
        await queue.initialize(); await queue.enqueue();
        await vi.waitFor(() => expect(queue.tasks[0].completed).toBe(1));
        await queue.pause(queue.tasks[0].id);
        const restored = restoreTasks(saved.at(-1));
        expect(restored).toHaveLength(1);
        expect(restored[0].translations).toEqual(['', '第二段先完成']);
        expect(restored[0].completed).toBe(1); await queue.dispose();
    });
    it('deduplicates active selections and continues another document after a non-auth failure', async () => {
        const {queue, host, engine} = harness();
        vi.mocked(host.selectedAttachments).mockResolvedValue([source(), {...source(), id: 13, key: 'SECOND'}]);
        vi.mocked(host.readAttachment).mockImplementation(async id => ({...source(), id, key: id === 12 ? 'PDFKEY' : 'SECOND'}));
        vi.mocked(engine.parse).mockRejectedValueOnce(new Error('PDF damaged'));
        await queue.initialize(); expect(await queue.enqueue()).toBe(2);
        await done(queue);
        expect(queue.tasks.map(task => task.state)).toEqual(['failed', 'completed']);
        await queue.dispose();
    });
    it('automatically pauses remaining queued tasks when a task hits an authentication failure', async () => {
        const {queue, host, engine} = harness();
        vi.mocked(host.selectedAttachments).mockResolvedValue([source(), {...source(), id: 13, key: 'SECOND'}]);
        vi.mocked(host.readAttachment).mockImplementation(async id => ({...source(), id, key: id === 12 ? 'PDFKEY' : 'SECOND'}));
        vi.mocked(engine.translate).mockRejectedValueOnce(Object.assign(new Error('HTTP 401 unauthorized'), {kind: 'authentication', statusCode: 401}));
        await queue.initialize(); await queue.enqueue(); await done(queue);
        expect(queue.tasks.map(task => task.state)).toEqual(['failed', 'paused']);
        expect(engine.translate).toHaveBeenCalledOnce();
        expect(host.notify).toHaveBeenCalledWith(expect.stringContaining('自动暂停'));
        await queue.dispose();
    });
    it('handles cross-realm vm Error and AbortError cleanly inside queue.run()', async () => {
        const {queue, engine} = harness();
        vi.mocked(engine.parse).mockRejectedValueOnce(vm.runInNewContext('new Error("cross-realm parse error")'));
        await queue.initialize(); await queue.enqueue(); await done(queue);
        expect(queue.tasks[0]).toMatchObject({state: 'failed', error: 'cross-realm parse error'});

        vi.mocked(engine.parse).mockRejectedValueOnce(vm.runInNewContext('Object.assign(new Error("cross-realm abort"), {name: "AbortError"})'));
        await queue.resume(queue.tasks[0].id); await done(queue);
        expect(queue.tasks[0].state).toBe('paused');
        await queue.dispose();
    });
    it('captures language and model settings, blocks stale endpoint reuse, and supports retryWithCurrentSettings', async () => {
        const h = harness(); h.current.service = 'compatible'; h.current.endpoint = 'https://one.test/v1/chat/completions'; h.current.model = 'model';
        await h.queue.initialize(); await h.queue.enqueue(); await done(h.queue);
        const task = {...h.queue.tasks[0], state: 'paused' as const}; await h.queue.dispose();
        const next = harness([task]); next.current.service = 'compatible'; next.current.endpoint = 'https://two.test/v1/chat/completions'; next.current.model = 'model-2';
        await next.queue.initialize(); await next.queue.resume(task.id); await done(next.queue);
        expect(next.engine.translate).not.toHaveBeenCalled();
        expect(next.queue.tasks[0].error).toContain('地址已变更');
        expect(await next.queue.retryWithCurrentSettings(task.id)).toBe(true);
        await done(next.queue);
        expect(next.queue.tasks[0]).toMatchObject({state: 'completed', settings: expect.objectContaining({endpoint: 'https://two.test/v1/chat/completions', model: 'model-2'})});
        await next.queue.dispose();
    });
    it('rolls back enqueued tasks when persist fails and recovers pumping after storageError clears', async () => {
        const {queue, host, engine} = harness();
        vi.mocked(host.saveTasks).mockRejectedValueOnce(new Error('Read-only disk'));
        await queue.initialize();
        await expect(queue.enqueue()).rejects.toThrow('Read-only disk');
        expect(queue.tasks).toHaveLength(0);
        expect(engine.parse).not.toHaveBeenCalled();

        // Storage recovers on subsequent enqueue -> pump runs normally.
        expect(await queue.enqueue()).toBe(1);
        await done(queue);
        expect(queue.tasks).toHaveLength(1);
        expect(queue.tasks[0].state).toBe('completed');
        await queue.dispose();
    });
    it('rolls back only newly added task IDs if removeTask runs while enqueue persist fails', async () => {
        const {queue, host} = harness();
        vi.mocked(host.selectedAttachments).mockResolvedValueOnce([source(), {...source(), id: 13, key: 'SECOND', title: 'Second'}]);
        vi.mocked(host.readAttachment).mockImplementation(async id => ({...source(), id, key: id === 12 ? 'PDFKEY' : 'SECOND'}));
        await queue.initialize();
        await queue.enqueue();
        await done(queue);
        expect(queue.tasks).toHaveLength(2);
        const [firstId, secondId] = queue.tasks.map(t => t.id);

        let rejectPersist: ((error: Error) => void) | undefined;
        vi.mocked(host.saveTasks).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {rejectPersist = reject;}));
        const failingEnqueue = queue.enqueue([{...source(), id: 14, key: 'THIRD', title: 'Third'}]);
        await vi.waitFor(() => expect(rejectPersist).toBeDefined());
        // Concurrently remove the first completed task while enqueue's persist is still in flight.
        const removing = queue.removeTask(firstId);
        rejectPersist!(new Error('Disk full'));
        await expect(failingEnqueue).rejects.toThrow('Disk full');
        await removing;
        expect(queue.tasks.map(t => t.id)).toEqual([secondId]);
        await queue.dispose();
    });
    it('supports batch pauseAll, resumeAll, retryFailed, and individual removeTask', async () => {
        const {queue, host, engine} = harness();
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>(resolve => {releaseFirst = resolve;});
        vi.mocked(host.selectedAttachments).mockResolvedValue([source(), {...source(), id: 13, key: 'SECOND'}]);
        vi.mocked(host.readAttachment).mockImplementation(async id => ({...source(), id, key: id === 12 ? 'PDFKEY' : 'SECOND'}));
        vi.mocked(engine.translate).mockImplementationOnce(async (_d, _s, signal) => {
            await firstGate;
            signal.throwIfAborted();
            return ['a', 'b'];
        });
        await queue.initialize(); await queue.enqueue();
        await vi.waitFor(() => expect(queue.tasks[0].state).toBe('running'));
        expect(await queue.pauseAll()).toBe(2);
        releaseFirst();
        expect(queue.tasks.map(t => t.state)).toEqual(['paused', 'paused']);
        // Active/paused tasks cannot be removed directly.
        expect(await queue.removeTask(queue.tasks[0].id)).toBe(false);

        vi.mocked(engine.parse).mockRejectedValueOnce(new Error('temporary'));
        expect(await queue.resumeAll()).toBe(2);
        await done(queue);
        expect(queue.tasks.map(t => t.state)).toEqual(['failed', 'completed']);
        expect(await queue.retryFailed()).toBe(1);
        await done(queue);
        expect(queue.tasks.map(t => t.state)).toEqual(['completed', 'completed']);
        expect(await queue.removeTask(queue.tasks[0].id)).toBe(true);
        expect(queue.tasks).toHaveLength(1);
        await queue.dispose();
    });
    it('cancels a running task without saving a late export', async () => {
        const {queue, engine, host} = harness();
        let finish!: (bytes: Uint8Array) => void;
        vi.mocked(engine.export).mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
        await queue.initialize(); await queue.enqueue();
        await vi.waitFor(() => expect(engine.export).toHaveBeenCalled());
        await queue.cancel(queue.tasks[0].id); finish(new Uint8Array([1])); await done(queue); await tick();
        expect(queue.tasks[0].state).toBe('canceled'); expect(host.saveOutput).not.toHaveBeenCalled(); await queue.dispose();
    });
    it('saves a linked bilingual note without retranslating, deduplicates double-clicks, and releases parsed resources', async () => {
        const {queue, host, engine} = harness(); await queue.initialize(); await queue.enqueue(); await done(queue);
        let releaseSave!: (id: number) => void;
        vi.mocked(host.saveNote).mockImplementationOnce(() => new Promise<number>(resolve => {releaseSave = resolve;}));
        const firstClick = queue.saveBilingualNote(queue.tasks[0].id);
        const secondClick = queue.saveBilingualNote(queue.tasks[0].id);
        expect(queue.isSavingNote(queue.tasks[0].id)).toBe(true);
        await vi.waitFor(() => expect(host.saveNote).toHaveBeenCalledOnce());
        releaseSave(101);
        await Promise.all([firstClick, secondClick]);
        expect(queue.isSavingNote(queue.tasks[0].id)).toBe(false);
        expect(engine.translate).toHaveBeenCalledOnce(); expect(host.saveNote).toHaveBeenCalledOnce();
        expect(vi.mocked(host.saveNote).mock.calls[0][2]).toContain('PDFKEY?page=2');
        expect(queue.tasks[0].noteID).toBe(101); expect(engine.release).toHaveBeenCalledTimes(2); await queue.dispose();
    });
    it('pauses remaining work when the workspace closes', async () => {
        const {queue, engine, host} = harness();
        let rejectWork!: (reason: unknown) => void;
        vi.mocked(engine.translate).mockImplementationOnce(async (_document, _settings, signal) => new Promise((_resolve, reject) => {
            rejectWork = reject; signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        }));
        await queue.initialize(); await queue.enqueue(); await vi.waitFor(() => expect(engine.translate).toHaveBeenCalled());
        await queue.dispose(); rejectWork(new Error('late')); await tick();
        expect(queue.tasks[0].state).toBe('paused'); expect(host.saveOutput).not.toHaveBeenCalled();
    });
    it('cannot overwrite a newly opened queue when an old native commit finishes late', async () => {
        const {queue, host, saved, engine} = harness();
        let finish!: (id: number) => void;
        vi.mocked(host.saveOutput).mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
        await queue.initialize(); await queue.enqueue();
        await vi.waitFor(() => expect(host.saveOutput).toHaveBeenCalled());
        await queue.dispose();
        const newTask = {...queue.tasks[0], id: 'new-window-task', title: 'New window'};
        await host.saveTasks([newTask]);
        finish(99);
        await vi.waitFor(() => expect(engine.release).toHaveBeenCalled());
        expect(saved.at(-1)?.[0].id).toBe('new-window-task');
    });
    it('isolates throwing or dead-wrapper subscribers so final completed state always reaches live listeners', async () => {
        const {queue} = harness();
        const deadProxy = new Proxy(() => {}, {
            get() {throw new TypeError("can't access dead object");},
            apply() {throw new TypeError("can't access dead object");},
        });
        const throwingListener = vi.fn(() => {throw new Error('stale view error');});
        const observedStates: string[] = [];
        queue.subscribe(deadProxy);
        queue.subscribe(throwingListener);
        queue.subscribe(() => {
            const state = queue.tasks[0]?.state;
            if (state) observedStates.push(state);
        });
        await queue.initialize();
        await queue.enqueue();
        await done(queue);
        expect(observedStates.at(-1)).toBe('completed');
        expect(throwingListener).toHaveBeenCalled();
        await queue.dispose();
    });
    it('does not stall completion or subsequent queued tasks when autoOpen hangs', async () => {
        const {queue, host, current} = harness();
        current.autoOpen = true;
        vi.mocked(host.selectedAttachments).mockResolvedValue([source(), {...source(), id: 13, key: 'SECOND'}]);
        vi.mocked(host.readAttachment).mockImplementation(async id => ({...source(), id, key: id === 12 ? 'PDFKEY' : 'SECOND'}));
        vi.mocked(host.openAttachment).mockImplementation(() => new Promise<void>(() => {}));
        await queue.initialize();
        await queue.enqueue();
        await done(queue);
        expect(queue.tasks.map(t => t.state)).toEqual(['completed', 'completed']);
        expect(host.openAttachment).toHaveBeenCalledTimes(2);
        await queue.dispose();
    });
    it('supports per-task pageRange overrides and releases parsed PDF bytes before host.saveOutput completes', async () => {
        const {queue, engine, host, current} = harness();
        current.pdfQualityPreset = 'compact';
        current.customPrompt = 'Keep equations intact';
        const multiParsed: ParsedDocument = {
            fileName: 'paper.pdf',
            format: 'pdf',
            label: 'PDF',
            parts: [],
            segments: [
                {id: 0, source: 'P1'},
                {id: 1, source: 'P2A'},
                {id: 2, source: 'P2B'},
            ],
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1, 2, 3]),
                pages: [
                    {pageNumber: 1, width: 600, height: 800, segmentIndexes: [0], blocks: [], scanned: false},
                    {pageNumber: 2, width: 600, height: 800, segmentIndexes: [1, 2], blocks: [], scanned: false},
                ],
            },
        };
        vi.mocked(engine.parse).mockResolvedValueOnce(multiParsed);
        vi.mocked(engine.translate).mockImplementationOnce(async (_doc, _settings, _signal, _existing, onSegment) => {
            onSegment(1, '译2A');
            onSegment(2, '译2B');
            return ['', '译2A', '译2B'];
        });
        const events: string[] = [];
        vi.mocked(engine.release).mockImplementation(() => {events.push('release');});
        vi.mocked(host.saveOutput).mockImplementationOnce(async () => {
            events.push('saveOutput');
            return 88;
        });

        await queue.initialize();
        await queue.enqueue(undefined, {pageRange: {start: 2, end: 2}});
        await done(queue);

        expect(queue.tasks[0].state).toBe('completed');
        expect(queue.tasks[0].total).toBe(2);
        expect(queue.tasks[0].completed).toBe(2);
        expect(queue.tasks[0].settings.pageRange).toEqual({start: 2, end: 2});
        expect(queue.tasks[0].settings.pdfQualityPreset).toBe('compact');
        expect(queue.tasks[0].settings.customPrompt).toBe('Keep equations intact');
        // Release must happen immediately after export and BEFORE saveOutput to halve peak PDF RAM!
        expect(events).toEqual(['release', 'saveOutput']);
        await queue.dispose();
    });
});

describe('Zotero saved task and note boundaries', () => {
    it('ignores malformed history, rejects short task IDs, deduplicates IDs, and strips saved credentials', () => {
        expect(restoreTasks({bad: true})).toEqual([]);
        const h = harness(); const now = Date.now();
        const task: TranslationTask = {id: 'fr-job-one', attachmentID: 12, attachmentKey: 'KEY', libraryID: 1, title: 'Paper',
            state: 'running', phase: 'running', createdAt: now, updatedAt: now, settings: taskSettings(h.current), translations: ['one'], total: 2, completed: 0};
        const restored = restoreTasks([{}, task, task, {...task, id: 'job-one'}, {...task, id: 'fr-bad-list', translations: [null]}]);
        expect(restored).toHaveLength(1); expect(restored[0]).toMatchObject({id: 'fr-job-one', state: 'paused', completed: 1});

        // Restoring tasks created with newly supported services (free, deepseek, claude, deepl, ollama) must preserve them cleanly.
        const multiService = (['free', 'deepseek', 'claude', 'deepl', 'ollama'] as const).map((service, i) => ({
            ...task,
            id: `fr-job-svc-${i}`,
            state: 'completed' as const,
            settings: taskSettings({...h.current, service, translationStyle: 'fluent', enableDiscourseContext: false, concurrency: 5}),
        }));
        const restoredMulti = restoreTasks(multiService);
        expect(restoredMulti.map(t => t.settings.service)).toEqual(['free', 'deepseek', 'claude', 'deepl', 'ollama']);
        expect(restoredMulti[0].settings).toMatchObject({translationStyle: 'fluent', enableDiscourseContext: false, concurrency: 5});
    });
    it('escapes HTML, extracts explicit page markers accurately, and emits clean h3 heading markup', () => {
        const doc = parsed();
        doc.segments[0].source = '<img src=x onerror=alert(1)>';
        doc.segments[0].contextLabel = '第 3 页 · 图 1';
        doc.segments[1].contextLabel = 'Page 5 - Section 2';
        const html = bilingualNote(doc, ['<script>alert(1)</script>', '第二段'], source().sourceURI);
        expect(html).not.toContain('<script>'); expect(html).not.toContain('<img ');
        expect(html).not.toContain('data-schema-version'); expect(html).not.toContain('<h1>');
        expect(html).toContain('<h3>');
        expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('PDFKEY?page=3');
        expect(html).toContain('PDFKEY?page=5');
    });
});
