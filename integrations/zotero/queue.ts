/**
 * @file integrations/zotero/queue.ts
 * 文件职责：调度 Zotero 文献翻译的持久队列，按附件内容校验续译并保留已完成片段。
 * 主要内容：串行处理文档以限制 PDF 内存并在解析后立即释放源字节；入队持久化失败自动回滚且存储恢复后自动续泵；鉴权失败自动暂停其余排队任务；防止双语笔记并发重复点击；提供批量暂停/恢复/重试、单条删除和以当前设置重试。
 * 模块边界：只依赖显式宿主与引擎端口，不访问 Zotero 全局、DOM 或浏览器扩展配置。
 */
import type {ParsedDocument} from '../../src/features/document-translation/core/document';
import {getErrorMessage, isAbortError, resolveZoteroLocale, zoteroText, type ZoteroUiLocale} from './compat';
import type {AttachmentSource, EngineTranslationSettings, PdfPresentationMode, PdfQualityPreset, TaskSettings, ThinkingEffort, TranslationSettings, TranslationStyle, TranslationTask, ZoteroConcurrencyMode, ZoteroEngine, ZoteroHost} from './contracts';
import {isValidZoteroService, serviceSupportsApiKey} from './serviceCatalog';
import {normalizePdfPageRange} from './settings';

const TASK_ID_RE = /^[a-zA-Z0-9_-]{8,100}$/u;
const CHECKPOINT_DEBOUNCE_MS = 1000;
const VALID_THINKING_EFFORTS = new Set<ThinkingEffort>(['auto', 'off', 'low', 'medium', 'high']);
const VALID_PDF_QUALITY_PRESETS = new Set<PdfQualityPreset>(['compact', 'balanced', 'high-fidelity']);
const VALID_TRANSLATION_STYLES = new Set<TranslationStyle>(['academic', 'faithful', 'fluent']);
const VALID_CONCURRENCIES = new Set<ZoteroConcurrencyMode>(['auto', 2, 3, 5]);

export function taskSettings(settings: EngineTranslationSettings): TaskSettings {
    const pageRange = normalizePdfPageRange(settings.pageRange);
    const customPrompt = typeof settings.customPrompt === 'string' ? settings.customPrompt.trim().slice(0, 1000) : '';
    return {
        sourceLanguage: settings.sourceLanguage,
        targetLanguage: settings.targetLanguage,
        service: isValidZoteroService(settings.service) ? settings.service : 'microsoft',
        endpoint: settings.endpoint,
        model: settings.model,
        glossary: settings.glossary,
        output: settings.output,
        thinkingEffort: settings.thinkingEffort && VALID_THINKING_EFFORTS.has(settings.thinkingEffort) ? settings.thinkingEffort : 'auto',
        pdfPresentation: settings.pdfPresentation === 'readable' ? 'readable' : 'layout',
        pdfQualityPreset: settings.pdfQualityPreset && VALID_PDF_QUALITY_PRESETS.has(settings.pdfQualityPreset) ? settings.pdfQualityPreset : 'balanced',
        translationStyle: settings.translationStyle && VALID_TRANSLATION_STYLES.has(settings.translationStyle) ? settings.translationStyle : 'academic',
        ...(customPrompt ? {customPrompt} : {}),
        enableDiscourseContext: settings.enableDiscourseContext !== false,
        concurrency: settings.concurrency !== undefined && VALID_CONCURRENCIES.has(settings.concurrency) ? settings.concurrency : 'auto',
        ...(pageRange ? {pageRange} : {}),
    };
}

function settingsKey(settings: TaskSettings): string {
    return JSON.stringify([
        settings.sourceLanguage, settings.targetLanguage, settings.service,
        settings.endpoint, settings.model, settings.glossary, settings.output,
        settings.thinkingEffort ?? 'auto', settings.pdfPresentation ?? 'layout',
        settings.pdfQualityPreset ?? 'balanced',
        settings.translationStyle ?? 'academic', settings.customPrompt ?? '',
        settings.enableDiscourseContext !== false,
        settings.pageRange ? `${settings.pageRange.start}-${settings.pageRange.end}` : '',
    ]);
}

function storedTask(value: unknown): value is TranslationTask {
    if (!value || typeof value !== 'object') return false;
    const task = value as TranslationTask;
    return typeof task.id === 'string' && TASK_ID_RE.test(task.id)
        && Number.isSafeInteger(task.attachmentID) && task.attachmentID > 0
        && Number.isSafeInteger(task.libraryID) && typeof task.attachmentKey === 'string'
        && typeof task.title === 'string' && Number.isFinite(task.createdAt)
        && Number.isFinite(task.updatedAt) && Array.isArray(task.translations)
        && task.translations.every(text => typeof text === 'string')
        && ['queued', 'running', 'paused', 'failed', 'completed', 'canceled'].includes(task.state)
        && !!task.settings && isValidZoteroService(task.settings.service)
        && typeof task.settings.sourceLanguage === 'string' && typeof task.settings.targetLanguage === 'string'
        && typeof task.settings.endpoint === 'string' && typeof task.settings.model === 'string'
        && typeof task.settings.glossary === 'string' && ['bilingual', 'translated'].includes(task.settings.output);
}

export function restoreTasks(stored: unknown, locale?: string): TranslationTask[] {
    if (!Array.isArray(stored)) return [];
    const uiLocale = resolveZoteroLocale(locale);
    const seen = new Set<string>();
    return stored.filter(storedTask).filter(task => {
        if (seen.has(task.id)) return false;
        seen.add(task.id); return true;
    }).map(task => {
        const warnings = Array.isArray(task.warnings)
            ? task.warnings.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : undefined;
        return {
            ...task,
            // Explicitly reconstruct the snapshot: an older or damaged record must never retain credentials.
            settings: taskSettings({
                ...task.settings,
                thinkingEffort: task.settings.thinkingEffort && VALID_THINKING_EFFORTS.has(task.settings.thinkingEffort)
                    ? task.settings.thinkingEffort : 'auto',
                pdfPresentation: (task.settings.pdfPresentation === 'readable' ? 'readable' : 'layout') as PdfPresentationMode,
                apiKey: '',
                autoOpen: false,
            }),
            state: task.state === 'running' || task.state === 'queued' ? 'paused' : task.state,
            phase: task.state === 'running' || task.state === 'queued'
                ? zoteroText(uiLocale, '可继续上次翻译', 'Ready to resume')
                : String(task.phase || ''),
            completed: task.translations.filter(text => text.trim()).length,
            total: Number.isSafeInteger(task.total) && task.total >= 0 ? task.total : 0,
            ...(warnings?.length ? {warnings} : {warnings: undefined}),
        };
    });
}

export function escapeNoteHtml(text: string): string {
    return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;').replace(/'/gu, '&#39;');
}

function extractPageNumber(contextLabel?: string): number | undefined {
    if (!contextLabel) return undefined;
    const explicit = contextLabel.match(/(?:第\s*(\d+)\s*页|Page\s+(\d+))/iu);
    if (explicit) {
        const value = Number(explicit[1] ?? explicit[2]);
        if (Number.isSafeInteger(value) && value > 0) return value;
    }
    const trailing = contextLabel.match(/(?:^|\D)(\d+)\s*$/u);
    if (trailing) {
        const value = Number(trailing[1]);
        if (Number.isSafeInteger(value) && value > 0) return value;
    }
    return undefined;
}

export function bilingualNote(document: ParsedDocument, translations: readonly string[], sourceURI?: string, locale?: string): string {
    const uiLocale = resolveZoteroLocale(locale);
    let page = 1;
    const parts = document.segments.map(segment => {
        const parsedPage = extractPageNumber(segment.contextLabel);
        if (parsedPage !== undefined) page = parsedPage;
        const label = uiLocale === 'en' ? `Page ${page}` : `第 ${page} 页`;
        const link = sourceURI ? `<a href="${escapeNoteHtml(`${sourceURI}?page=${page}`)}">${label}</a>` : label;
        return `<p>${link}</p><blockquote><p>${escapeNoteHtml(segment.source).replace(/\n/gu, '<br/>')}</p></blockquote>`
            + `<p>${escapeNoteHtml(translations[segment.id] || segment.source).replace(/\n/gu, '<br/>')}</p>`;
    });
    const headingSuffix = uiLocale === 'en' ? 'Bilingual Note' : '双语笔记';
    return `<div><h3>${escapeNoteHtml(document.fileName)} · ${headingSuffix}</h3>${parts.join('')}</div>`;
}

function isAuthenticationFailure(error: unknown, message: string): boolean {
    if (error && typeof error === 'object') {
        const record = error as {kind?: unknown; statusCode?: unknown};
        if (record.kind === 'authentication' || record.statusCode === 401 || record.statusCode === 403) return true;
    }
    return /\bHTTP\s*(?:401|403)\b|API\s*Key\s*无效|微软公共翻译接口暂时拒绝访问/iu.test(message);
}

function isDeadFunction(fn: unknown): boolean {
    try {
        return typeof fn !== 'function' || typeof (fn as {call?: unknown}).call !== 'function';
    } catch {
        return true;
    }
}

export class ZoteroTaskQueue {
    readonly tasks: TranslationTask[] = [];
    private listeners = new Set<() => void>();
    private active?: {task: TranslationTask; controller: AbortController};
    private writes: Promise<void> = Promise.resolve();
    private checkpointTimer?: ReturnType<typeof setTimeout>;
    private emitTimer?: ReturnType<typeof setTimeout>;
    private stopped = false;
    private pumping = false;
    private storageError = false;
    private counter = 0;
    private noteControllers = new Set<AbortController>();
    private savingNotes = new Set<string>();
    private readonly locale: ZoteroUiLocale;

    constructor(private host: ZoteroHost, private engine: ZoteroEngine,
        private getSettings: () => TranslationSettings) {
        this.locale = resolveZoteroLocale(host.locale);
    }

    private t(zh: string, en: string): string {
        return zoteroText(this.locale, zh, en);
    }

    private nextTaskId(): string {
        const randomId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now().toString(36)}-${(++this.counter).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        return `fr-${randomId}`;
    }

    async initialize(): Promise<void> {
        this.tasks.splice(0, this.tasks.length, ...restoreTasks(await this.host.loadTasks(), this.host.locale));
        this.emit();
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener); return () => this.listeners.delete(listener);
    }

    isSavingNote(id: string): boolean {
        return this.savingNotes.has(id);
    }

    getTaskForAttachment(attachmentID: number): TranslationTask | undefined {
        let fallback: TranslationTask | undefined;
        for (let i = this.tasks.length - 1; i >= 0; i--) {
            const task = this.tasks[i];
            if (task.attachmentID !== attachmentID) continue;
            if (task.state === 'running' || task.state === 'queued' || task.state === 'paused') return task;
            if (!fallback) fallback = task;
        }
        return fallback;
    }

    private notifyListeners(): void {
        for (const listener of [...this.listeners]) {
            if (isDeadFunction(listener)) {
                this.listeners.delete(listener);
                continue;
            }
            try {
                listener();
            } catch {
                if (isDeadFunction(listener)) this.listeners.delete(listener);
            }
        }
    }

    private emit(): void {
        clearTimeout(this.emitTimer);
        this.emitTimer = undefined;
        this.notifyListeners();
    }

    private emitThrottled(): void {
        if (this.emitTimer !== undefined || this.stopped) return;
        this.emitTimer = setTimeout(() => {
            this.emitTimer = undefined;
            if (!this.stopped) this.notifyListeners();
        }, 80);
    }

    private update(task: TranslationTask, phase?: string, throttled = false): void {
        task.updatedAt = Date.now();
        if (phase) task.phase = phase;
        if (throttled) this.emitThrottled();
        else this.emit();
    }

    private async persist(): Promise<void> {
        clearTimeout(this.checkpointTimer); this.checkpointTimer = undefined;
        const snapshot = JSON.parse(JSON.stringify(this.tasks)) as TranslationTask[];
        const save = this.writes.catch(() => undefined).then(() => this.host.saveTasks(snapshot));
        this.writes = save;
        const hadStorageError = this.storageError;
        try {
            await save;
            this.storageError = false;
            if (hadStorageError && !this.stopped && this.tasks.some(task => task.state === 'queued')) {
                void this.pump();
            }
        } catch (error) {
            this.storageError = true;
            this.active?.controller.abort(new Error(this.t(
                '无法保存翻译进度，请检查资料目录是否可写',
                'Unable to save translation progress. Check that the Zotero profile directory is writable.',
            )));
            throw error;
        }
    }

    private checkpoint(): void {
        if (this.checkpointTimer || this.stopped) return;
        this.checkpointTimer = setTimeout(() => {
            this.checkpointTimer = undefined;
            void this.persist().catch(() => this.host.notify(this.t(
                '无法保存翻译进度，队列已停止。请检查资料目录后继续。',
                'Unable to save translation progress; queue stopped. Check your profile directory before resuming.',
            )));
        }, CHECKPOINT_DEBOUNCE_MS);
    }

    async enqueue(attachments?: Array<Pick<AttachmentSource, 'id' | 'libraryID' | 'key' | 'title'>>,
        settings?: Partial<EngineTranslationSettings>): Promise<number> {
        if (this.stopped) return 0;
        const resolved: EngineTranslationSettings = settings ? {...this.getSettings(), ...settings} : this.getSettings();
        const snapshot = taskSettings(resolved);
        const selected = attachments ?? await this.host.selectedAttachments();
        if (this.stopped) return 0;
        const addedIds = new Set<string>();
        for (const source of selected) {
            if (this.tasks.some(task => task.attachmentID === source.id
                && ['queued', 'running', 'paused'].includes(task.state)
                && settingsKey(task.settings) === settingsKey(snapshot))) continue;
            const now = Date.now();
            const id = this.nextTaskId();
            this.tasks.push({
                id,
                attachmentID: source.id, libraryID: source.libraryID, attachmentKey: source.key, title: source.title,
                state: 'queued', phase: this.t('等待翻译', 'Queued'), createdAt: now, updatedAt: now,
                settings: {...snapshot}, translations: [], completed: 0, total: 0,
            });
            addedIds.add(id);
        }
        const added = addedIds.size;
        try {
            await this.persist();
        } catch (error) {
            // 持久化失败时仅回滚本次未落盘的新任务，避免并发 removeTask/clearFinished 导致索引错位。
            if (addedIds.size > 0) {
                for (let index = this.tasks.length - 1; index >= 0; index--) {
                    if (addedIds.has(this.tasks[index].id)) this.tasks.splice(index, 1);
                }
            }
            this.emit();
            throw error;
        }
        this.emit();
        if (added) void this.pump();
        else this.host.notify(selected.length
            ? this.t('所选文献已在队列中，可继续已有任务', 'Selected item(s) are already in the queue')
            : this.t('请先选择有本地 PDF 附件的文献', 'Select an item with a local PDF attachment first'));
        return added;
    }

    async pause(id: string): Promise<void> {
        const task = this.tasks.find(task => task.id === id);
        if (!task || !['queued', 'running'].includes(task.state)) return;
        task.state = 'paused'; this.update(task, this.t('已暂停，保留已完成译文', 'Paused; completed segments saved'));
        if (this.active?.task === task) this.active.controller.abort();
        await this.persist();
    }

    async pauseAll(): Promise<number> {
        let count = 0;
        for (const task of this.tasks) {
            if (task.state === 'queued' || task.state === 'running') {
                task.state = 'paused';
                task.phase = this.t('已暂停，保留已完成译文', 'Paused; completed segments saved');
                task.updatedAt = Date.now();
                if (this.active?.task === task) this.active.controller.abort();
                count++;
            }
        }
        if (count > 0) {
            this.emit();
            await this.persist();
        }
        return count;
    }

    async cancel(id: string): Promise<void> {
        const task = this.tasks.find(task => task.id === id);
        if (!task || task.state === 'completed') return;
        task.state = 'canceled'; this.update(task, this.t('已取消', 'Canceled'));
        if (this.active?.task === task) this.active.controller.abort();
        await this.persist();
    }

    async resume(id: string): Promise<void> {
        if (this.stopped) return;
        const task = this.tasks.find(task => task.id === id);
        if (!task || !['paused', 'failed'].includes(task.state)) return;
        task.state = 'queued'; task.error = undefined; this.update(task, this.t('等待继续', 'Waiting to resume'));
        await this.persist(); void this.pump();
    }

    async resumeAll(): Promise<number> {
        if (this.stopped) return 0;
        let count = 0;
        for (const task of this.tasks) {
            if (task.state === 'paused') {
                task.state = 'queued';
                task.error = undefined;
                task.phase = this.t('等待继续', 'Waiting to resume');
                task.updatedAt = Date.now();
                count++;
            }
        }
        if (count > 0) {
            this.emit();
            await this.persist();
            void this.pump();
        }
        return count;
    }

    async retryFailed(): Promise<number> {
        if (this.stopped) return 0;
        let count = 0;
        for (const task of this.tasks) {
            if (task.state === 'failed') {
                task.state = 'queued';
                task.error = undefined;
                task.phase = this.t('等待继续', 'Waiting to resume');
                task.updatedAt = Date.now();
                count++;
            }
        }
        if (count > 0) {
            this.emit();
            await this.persist();
            void this.pump();
        }
        return count;
    }

    async retryWithCurrentSettings(id: string): Promise<boolean> {
        if (this.stopped) return false;
        const task = this.tasks.find(item => item.id === id);
        if (!task || !['paused', 'failed', 'canceled'].includes(task.state)) return false;
        const next = taskSettings(this.getSettings());
        const resetTranslations = task.settings.sourceLanguage !== next.sourceLanguage
            || task.settings.targetLanguage !== next.targetLanguage
            || task.settings.glossary !== next.glossary;
        task.settings = {...next};
        if (resetTranslations) {
            task.translations = [];
            task.completed = 0;
            task.total = 0;
        }
        task.error = undefined;
        task.warnings = undefined;
        task.state = 'queued';
        this.update(task, this.t('等待使用当前设置重试', 'Queued with current settings'));
        await this.persist();
        void this.pump();
        return true;
    }

    async removeTask(id: string): Promise<boolean> {
        const index = this.tasks.findIndex(task => task.id === id);
        if (index < 0) return false;
        if (!['failed', 'completed', 'canceled'].includes(this.tasks[index].state)) return false;
        this.tasks.splice(index, 1);
        await this.persist();
        this.emit();
        return true;
    }

    async clearFinished(): Promise<void> {
        for (let index = this.tasks.length - 1; index >= 0; index--) {
            if (['completed', 'canceled'].includes(this.tasks[index].state)) this.tasks.splice(index, 1);
        }
        await this.persist(); this.emit();
    }

    private async pump(): Promise<void> {
        if (this.pumping || this.stopped || this.storageError) return;
        this.pumping = true;
        try {
            while (!this.stopped && !this.storageError) {
                const task = this.tasks.find(task => task.state === 'queued');
                if (!task) break;
                await this.run(task);
            }
        } finally {this.pumping = false;}
    }

    private async run(task: TranslationTask): Promise<void> {
        const controller = new AbortController();
        const {signal} = controller;
        this.active = {task, controller};
        const current = () => !this.stopped && !signal.aborted && task.state === 'running';
        let document: ParsedDocument | undefined;
        const settings = {...this.getSettings(), ...task.settings};
        task.state = 'running'; task.error = undefined; task.warnings = undefined;
        this.update(task, this.t('读取本地 PDF', 'Reading local PDF'));
        try {
            await this.persist(); signal.throwIfAborted();
            // Never send a captured document to a newly configured endpoint or another service's key.
            const liveSettings = this.getSettings();
            if (serviceSupportsApiKey(settings.service)
                && (settings.service !== liveSettings.service || settings.endpoint !== liveSettings.endpoint)) {
                throw new Error(this.t(
                    '此任务使用的模型服务地址已变更，请恢复原地址或新建任务',
                    'The model endpoint for this task has changed. Restore the original endpoint or retry with current settings.',
                ));
            }
            const source = await this.host.readAttachment(task.attachmentID, signal);
            signal.throwIfAborted();
            if (source.libraryID !== task.libraryID || source.key !== task.attachmentKey) {
                throw new Error(this.t('原附件身份已变化，请重新选择文献', 'Source attachment identity changed; re-select the item.'));
            }
            if (task.fingerprint && task.fingerprint !== source.fingerprint) {
                throw new Error(this.t(
                    '原 PDF 内容已变化，请新建翻译任务，已有译文不会混入新文件',
                    'Source PDF content changed; create a new task so previous translations are not mixed into the updated file.',
                ));
            }
            task.fingerprint = source.fingerprint;
            const progress = (value: {phase: string; completed?: number; total?: number}) => {
                if (!current()) return;
                if (value.completed !== undefined && value.total !== undefined) {
                    this.update(task, `${value.phase} · ${value.completed}/${value.total}`, true);
                } else this.update(task, value.phase, false);
            };
            document = await this.engine.parse(source, signal, progress);
            // 引擎已持有解析副本，立即释放宿主读入的原始 PDF 缓冲以降低翻译期间峰值内存。
            source.bytes = new Uint8Array();
            signal.throwIfAborted();
            if (!document.segments.length) {
                throw new Error(this.t(
                    '该 PDF 没有可提取的正文，请先为扫描件添加 OCR 文字层',
                    'No extractable text found in this PDF. Run OCR on scanned pages first.',
                ));
            }
            const scannedCount = document.binary?.kind === 'pdf'
                ? document.binary.pages.filter(page => page.scanned).length
                : 0;
            task.warnings = scannedCount > 0
                ? [this.t(`包含 ${scannedCount} 页纯图/扫描页，已保留原页`, `Contains ${scannedCount} scanned/image-only page(s); original pages preserved`)]
                : undefined;
            const pageRange = normalizePdfPageRange(task.settings.pageRange);
            let targetSegmentIds: Set<number> | undefined;
            if (pageRange && document.binary?.kind === 'pdf' && document.binary.pages.length > 0) {
                targetSegmentIds = new Set<number>();
                for (const page of document.binary.pages) {
                    if (page.pageNumber >= pageRange.start && page.pageNumber <= pageRange.end) {
                        for (const segIndex of page.segmentIndexes) targetSegmentIds.add(segIndex);
                    }
                }
            }
            const totalSlots = document.segments.length;
            task.total = targetSegmentIds ? Math.max(1, targetSegmentIds.size) : totalSlots;
            // Parallel batches may finish out of order. Dense strings survive JSON checkpoints without null holes.
            task.translations = Array.from({length: totalSlots}, (_, index) => task.translations[index] || '');
            task.completed = targetSegmentIds
                ? [...targetSegmentIds].filter(idx => Boolean(task.translations[idx]?.trim())).length
                : task.translations.filter(text => text.trim()).length;
            const translations = await this.engine.translate(document, settings, signal, [...task.translations],
                (id, text) => {
                    if (!current()) return;
                    const previous = !!task.translations[id]?.trim();
                    if (!targetSegmentIds || targetSegmentIds.has(id)) {
                        task.completed += Number(!!text.trim()) - Number(previous);
                    }
                    task.translations[id] = text;
                    this.update(task, undefined, true); this.checkpoint();
                }, progress);
            signal.throwIfAborted(); task.translations = translations;
            await this.persist(); signal.throwIfAborted();
            const bytes = await this.engine.export(document, translations, settings, signal, progress);
            // 导出完成后立即释放原始 PDF 二进制缓冲，避免在 Zotero 写入附件期间保持双份峰值内存。
            this.engine.release(document);
            document = undefined;
            signal.throwIfAborted(); this.update(task, this.t('保存为文献的新附件', 'Saving translated PDF attachment'));
            task.outputAttachmentID = await this.host.saveOutput(source, task, bytes, signal);
            signal.throwIfAborted(); task.state = 'completed'; task.completed = task.total;
            this.update(task, this.t('翻译完成', 'Completed')); await this.persist();
            if (this.active?.task === task) this.active = undefined;
            if (!this.stopped && this.getSettings().autoOpen && task.outputAttachmentID !== undefined) {
                const outputAttachmentID = task.outputAttachmentID;
                void Promise.resolve(this.host.openAttachment(outputAttachmentID)).catch(() => {
                    if (!this.stopped) {
                        this.host.notify(this.t(
                            '译文已保存，可从任务列表打开',
                            'Translated PDF saved; open it from the task list',
                        ));
                    }
                });
            }
        } catch (error) {
            if (task.state === 'running') {
                const aborted = signal.aborted || isAbortError(error);
                task.state = aborted ? 'paused' : 'failed';
                const message = getErrorMessage(error, this.t('翻译失败，请重试', 'Translation failed; please retry'));
                const redacted = settings.apiKey ? message.replaceAll(settings.apiKey, '[已隐藏]') : message;
                task.error = redacted.slice(0, 600);
                this.update(task, aborted
                    ? this.t('已暂停，保留已完成译文', 'Paused; completed segments saved')
                    : this.t('翻译失败，可重试', 'Failed; ready to retry'));
                if (!aborted && isAuthenticationFailure(error, message)) {
                    let pausedQueued = 0;
                    for (const pending of this.tasks) {
                        if (pending.state === 'queued') {
                            pending.state = 'paused';
                            pending.phase = this.t('因鉴权失败已暂停，请检查配置后继续', 'Paused after authentication failure; check settings');
                            pending.updatedAt = Date.now();
                            pausedQueued++;
                        }
                    }
                    if (pausedQueued > 0) {
                        this.emit();
                        this.host.notify(this.t(
                            `翻译服务认证失败，已自动暂停其余 ${pausedQueued} 个排队任务`,
                            `Authentication failed; paused ${pausedQueued} remaining queued task(s)`,
                        ));
                    }
                }
            }
            // A closed workspace already committed its paused snapshot. Its late work must not overwrite a new queue.
            if (!this.stopped) await this.persist().catch(() => undefined);
        } finally {
            if (document) this.engine.release(document);
            if (this.active?.task === task) this.active = undefined;
        }
    }

    async saveBilingualNote(id: string): Promise<void> {
        const task = this.tasks.find(task => task.id === id);
        if (!task || task.state !== 'completed' || this.stopped || this.savingNotes.has(id)) return;
        this.savingNotes.add(id);
        this.emit();
        const controller = new AbortController();
        this.noteControllers.add(controller);
        let document: ParsedDocument | undefined;
        try {
            const source = await this.host.readAttachment(task.attachmentID, controller.signal, 'note');
            controller.signal.throwIfAborted();
            if (source.fingerprint !== task.fingerprint) {
                throw new Error(this.t('原文件已变化，无法将旧译文关联到新原文', 'Source file changed; cannot link previous translation to the updated PDF'));
            }
            document = await this.engine.parse(source, controller.signal, () => {});
            source.bytes = new Uint8Array();
            controller.signal.throwIfAborted();
            if (this.stopped) return;
            task.noteID = await this.host.saveNote(source, task,
                bilingualNote(document, task.translations, source.sourceURI, this.host.locale), controller.signal);
            controller.signal.throwIfAborted();
            if (this.stopped) return;
            await this.persist(); this.emit();
            this.host.notify(this.t('双语笔记已保存到原文献', 'Bilingual note saved to the item'));
        } finally {
            this.savingNotes.delete(id);
            this.noteControllers.delete(controller);
            if (document) this.engine.release(document);
            if (!this.stopped) this.emit();
        }
    }

    async dispose(): Promise<void> {
        this.stopped = true;
        clearTimeout(this.checkpointTimer);
        this.checkpointTimer = undefined;
        clearTimeout(this.emitTimer);
        this.emitTimer = undefined;
        for (const task of this.tasks) {
            if (task.state === 'running' || task.state === 'queued') {
                task.state = 'paused';
                task.phase = this.t('可继续上次翻译', 'Ready to resume');
            }
        }
        this.active?.controller.abort();
        for (const controller of this.noteControllers) controller.abort();
        await this.persist(); this.listeners.clear();
    }
}
