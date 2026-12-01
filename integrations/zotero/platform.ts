/**
 * @file integrations/zotero/platform.ts
 * 文件职责：将 Zotero 文献、文件和笔记 API 适配为工作台使用的原生端口。
 * 主要内容：凭据与任务分离存储、损坏配置自动备份恢复、原子写入、内容摘要校验、标签幂等回存、受限字体缓存桥接及安全笔记。
 * 模块边界：不发起翻译请求，不访问用户默认资料库路径；所有宿主能力由环境显式注入，不向工作台暴露原始 IOUtils 或文件路径。
 */
import {sha256} from '@noble/hashes/sha256';
import {getDocumentMaxBytes} from '../../src/features/document-translation/core/document';
import {PDF_READING_FONT_SHA256} from '../../src/features/document-translation/services/pdfReadingFont';
import type {AttachmentMeta, AttachmentSource, TranslationSettings, TranslationTask, ZoteroFontStorage, ZoteroHost} from './contracts';
import {defaultSettings, defaultTargetLanguageForLocale, normalizeSettings} from './settings';

export const FLUENTREAD_OUTPUT_TAG = 'fluentread:output';

export interface NativeIO {
    readJSON(path: string): Promise<unknown>;
    writeJSON(path: string, value: unknown, options?: Record<string, unknown>): Promise<unknown>;
    read(path: string, options?: Record<string, unknown>): Promise<Uint8Array>;
    write(path: string, bytes: Uint8Array, options?: Record<string, unknown>): Promise<unknown>;
    exists(path: string): Promise<boolean>;
    stat?(path: string): Promise<{size: number}>;
    makeDirectory(path: string, options?: Record<string, unknown>): Promise<unknown>;
    remove(path: string, options?: Record<string, unknown>): Promise<unknown>;
    move?(sourcePath: string, destPath: string, options?: Record<string, unknown>): Promise<unknown>;
    setPermissions?(path: string, permissions: number): Promise<unknown>;
}
export interface NativeEnvironment {
    // Zotero 的动态宿主 API 由适配边界接收，测试注入相同的最小接口。
    Zotero: any;
    IOUtils: NativeIO;
    PathUtils: {join(...parts: string[]): string};
    profileDirectory: string;
    DOMParser: typeof DOMParser;
    notify?: (message: string) => void;
}

export function contentFingerprint(bytes: Uint8Array): string {
    return Array.from(sha256(bytes), value => value.toString(16).padStart(2, '0')).join('');
}
export function escapeHTML(value: string): string {
    return value.replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]!));
}
export function isGeneratedAttachment(item: any): boolean {
    if (!item) return false;
    if (item.hasTag?.(FLUENTREAD_OUTPUT_TAG)) return true;
    return /^fluentread-/iu.test(String(item.attachmentFilename || ''));
}
function missingFile(error: unknown): boolean {
    return !!error && typeof error === 'object' && 'name' in error && ['NotFoundError', 'NS_ERROR_FILE_NOT_FOUND'].includes(String(error.name));
}
function corruptJSONError(error: unknown): boolean {
    if (error instanceof SyntaxError) return true;
    if (!error || typeof error !== 'object') return false;
    const name = 'name' in error ? String(error.name) : '';
    const message = 'message' in error ? String(error.message) : '';
    return name === 'SyntaxError' || /\b(?:json|syntax|unexpected token|parse|corrupt)\b/iu.test(message);
}
function uniqueTmpPath(path: string): string {
    const token = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return `${path}.${token}.tmp`;
}

/** 只保留阅读排版标签；译文提供的链接、属性和活动内容不能进入 Zotero 笔记。 */
export function sanitizeNoteHTML(html: string, Parser: typeof DOMParser, allowedSourceURI?: string): string {
    const doc = new Parser().parseFromString(html, 'text/html');
    const allowed = new Set(['P', 'DIV', 'BR', 'H1', 'H2', 'H3', 'H4', 'STRONG', 'EM', 'B', 'I', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'CODE', 'PRE', 'SPAN']);
    const discard = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'TEMPLATE', 'NOSCRIPT']);
    const clean = (node: Node): string => {
        if (node.nodeType === 3) return escapeHTML(node.textContent || '');
        if (node.nodeType !== 1) return '';
        const element = node as Element;
        const tagName = element.tagName.toUpperCase();
        if (discard.has(tagName)) return '';
        const children = Array.from(element.childNodes, clean).join('');
        if (tagName === 'A' && allowedSourceURI) {
            const href = element.getAttribute('href') || '';
            const suffix = href.startsWith(allowedSourceURI) ? href.slice(allowedSourceURI.length) : 'invalid';
            if (suffix === '' || /^\?page=[1-9]\d{0,6}(?:&annotation=[A-Z0-9]{8})?$/u.test(suffix)) return `<a href="${escapeHTML(href)}">${children}</a>`;
        }
        if (!allowed.has(tagName)) return children;
        const name = tagName.toLowerCase();
        return name === 'br' ? '<br>' : `<${name}>${children}</${name}>`;
    };
    return Array.from(doc.body.childNodes, clean).join('');
}

export function createZoteroHost(environment: NativeEnvironment): ZoteroHost {
    const {Zotero: zotero, IOUtils: io, PathUtils: paths} = environment;
    const locale = typeof zotero.locale === 'string' && zotero.locale.trim() ? zotero.locale.trim() : 'zh-CN';
    const isZh = locale.toLowerCase().startsWith('zh');
    const msg = (zh: string, en: string) => isZh ? zh : en;
    const directory = paths.join(environment.profileDirectory, 'fluentread');
    const fontsDirectory = paths.join(directory, 'fonts');
    const fontFilePath = paths.join(fontsDirectory, `${PDF_READING_FONT_SHA256}.woff2`);
    const settingsPath = paths.join(directory, 'settings.json');
    const credentialsPath = paths.join(directory, 'credentials.json');
    const tasksPath = paths.join(directory, 'tasks.json');
    const locations = new WeakMap<AttachmentSource, {path: string; parentID: number | false}>();
    const commits = new Map<string, Promise<number>>();
    let storageChain: Promise<unknown> = Promise.resolve();
    let currentAPIKey = '';

    const checkAbort = (signal: AbortSignal): void => {
        if (signal.aborted) {
            const error = new Error(msg('操作已取消', 'Operation canceled'));
            error.name = 'AbortError';
            throw error;
        }
    };
    const taskMarker = (task: TranslationTask): string => {
        if (!/^[a-zA-Z0-9_-]{8,100}$/u.test(task.id)) throw new Error(msg('无效的翻译任务标识', 'Invalid translation task ID'));
        return `fluentread:task:${task.id}`;
    };
    const tightenPermissions = async (path: string, mode: number): Promise<void> => {
        if (!io.setPermissions) return;
        try {
            await io.setPermissions(path, mode);
        } catch (error) {
            if (zotero.isWin === true) return;
            throw error;
        }
    };
    const storage = <T>(operation: () => Promise<T>): Promise<T> => {
        const result = storageChain.then(operation, operation);
        storageChain = result.catch(() => undefined);
        return result;
    };
    const backupCorruptFile = async (path: string): Promise<void> => {
        const backupPath = `${path}.corrupt.${Date.now()}.bak`;
        try {
            if (typeof io.move === 'function') {
                await io.move(path, backupPath);
                return;
            }
            const raw = await io.read(path);
            if (raw instanceof Uint8Array) {
                await io.write(backupPath, raw, {tmpPath: uniqueTmpPath(backupPath), flush: true});
            }
            await io.remove(path, {ignoreAbsent: true});
        } catch {
            await io.remove(path, {ignoreAbsent: true}).catch(() => undefined);
        }
    };
    const readJSON = async (path: string, fallback: unknown): Promise<unknown> => {
        try {return await io.readJSON(path);} catch (error) {
            if (missingFile(error)) return fallback;
            if (corruptJSONError(error)) {
                await backupCorruptFile(path);
                environment.notify?.(msg('检测到损坏的本地配置文件，已自动备份并重置为默认值。', 'Detected a corrupted local config file; backed it up and reset to defaults.'));
                return fallback;
            }
            throw error;
        }
    };
    const writeJSON = async (path: string, value: unknown): Promise<void> => {
        await io.makeDirectory(directory, {ignoreExisting: true, permissions: 0o700});
        await tightenPermissions(directory, 0o700);
        const tmpPath = uniqueTmpPath(path);
        try {
            await io.writeJSON(path, value, {tmpPath, flush: true});
            await tightenPermissions(path, 0o600);
        } finally {
            await io.remove(tmpPath, {ignoreAbsent: true}).catch(() => undefined);
        }
    };
    const normalizePdfFileName = (item: any): string => {
        const raw = String(item.attachmentFilename || item.getField?.('title') || `attachment-${item.id}`).trim();
        const base = raw || `attachment-${item.id}.pdf`;
        return /\.pdf$/iu.test(base) ? base : `${base}.pdf`;
    };
    const readPDF = async (path: string, fileName: string): Promise<Uint8Array> => {
        const maximum = getDocumentMaxBytes(fileName);
        const info = await io.stat?.(path);
        if (info && info.size > maximum) throw new Error(msg('PDF 超过文档翻译允许的大小，请先拆分文件', 'PDF exceeds the maximum size supported for document translation. Please split the file first.'));
        const bytes = await io.read(path);
        if (bytes.byteLength > maximum) throw new Error(msg('PDF 超过文档翻译允许的大小，请先拆分文件', 'PDF exceeds the maximum size supported for document translation. Please split the file first.'));
        return bytes;
    };
    const attachment = async (id: number): Promise<any> => {
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error(msg('无效的 PDF 附件', 'Invalid PDF attachment'));
        const item = await zotero.Items.getAsync(id);
        if (!item || item.deleted || !item.isPDFAttachment?.()) throw new Error(msg('原 PDF 附件已删除或不可用', 'The source PDF attachment was deleted or is unavailable'));
        return item;
    };
    const readableAttachment = async (id: number): Promise<any> => {
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error(msg('无效的附件', 'Invalid attachment'));
        const item = await zotero.Items.getAsync(id);
        const isReadable = Boolean(item && !item.deleted && (
            item.isPDFAttachment?.()
            || item.isEPUBAttachment?.()
            || item.isSnapshotAttachment?.()
            || item.attachmentContentType === 'application/epub+zip'
            || item.attachmentContentType === 'text/html'
        ));
        if (!isReadable) throw new Error(msg('原 PDF 附件已删除或不可用', 'The source attachment was deleted or is unavailable'));
        return item;
    };
    const sourceURI = (item: any): string => {
        const library = zotero.Libraries.get(item.libraryID);
        const scheme = item.isPDFAttachment?.() ? 'open-pdf' : 'select';
        if (library?.libraryType === 'group') {
            const groupID = zotero.Groups.getGroupIDFromLibraryID(item.libraryID);
            return `zotero://${scheme}/groups/${groupID}/items/${encodeURIComponent(item.key)}`;
        }
        return `zotero://${scheme}/library/items/${encodeURIComponent(item.key)}`;
    };
    const writable = async (item: any, files: boolean): Promise<void> => {
        const library = zotero.Libraries.get(item.libraryID);
        if (!library?.editable || (files && library.filesEditable === false)) {
            throw new Error(msg('此文献库为只读，无法保存译文；请复制到可编辑的文献库', 'This library is read-only and cannot save translations. Please copy the item to an editable library.'));
        }
        if (item.parentID) {
            const parent = await zotero.Items.getAsync(item.parentID);
            if (!parent || parent.deleted || parent.libraryID !== item.libraryID || !parent.isRegularItem?.()) {
                throw new Error(msg('原文献父条目已改变或不可写', 'The parent literature item has changed or is not writable'));
            }
        }
    };
    const verifySource = async (source: AttachmentSource, task: TranslationTask, signal: AbortSignal, files: boolean): Promise<any> => {
        checkAbort(signal);
        const item = files ? await attachment(source.id) : await readableAttachment(source.id);
        if (item.libraryID !== source.libraryID || item.key !== source.key || task.attachmentID !== source.id || task.libraryID !== source.libraryID || task.attachmentKey !== source.key) {
            throw new Error(msg('原 PDF 身份已改变，请重新建立翻译任务', 'The source attachment identity has changed. Please create a new translation task.'));
        }
        if (files || (item.isPDFAttachment?.() && source.fingerprint)) {
            const path = await item.getFilePathAsync();
            const location = locations.get(source);
            if (!path || (location && (path !== location.path || (item.parentID || false) !== location.parentID))) {
                throw new Error(msg('原 PDF 文件位置或父条目已改变，请重新建立翻译任务', 'The source PDF path or parent item has changed. Please create a new translation task.'));
            }
            const bytes = await readPDF(path, normalizePdfFileName(item));
            checkAbort(signal);
            if (contentFingerprint(bytes) !== source.fingerprint || (task.fingerprint && task.fingerprint !== source.fingerprint)) {
                throw new Error(msg('原 PDF 内容已改变，请重新建立翻译任务', 'The source PDF content has changed. Please create a new translation task.'));
            }
        }
        await writable(item, files);
        return item;
    };
    const existingResult = async (item: any, task: TranslationTask, kind: 'pdf' | 'note'): Promise<number | undefined> => {
        const marker = taskMarker(task);
        const filename = `fluentread-${task.id}-${task.settings.output}.pdf`;
        const matches = (candidate: any): boolean => {
            if (!candidate || candidate.deleted || candidate.id === item.id || candidate.libraryID !== item.libraryID) return false;
            if ((candidate.parentID || false) !== (item.parentID || false)) return false;
            if (kind === 'pdf') {
                return Boolean(candidate.isPDFAttachment?.()) && (Boolean(candidate.hasTag?.(marker)) || candidate.attachmentFilename === filename);
            }
            return Boolean(candidate.isNote?.()) && Boolean(candidate.hasTag?.(marker));
        };
        const knownID = kind === 'pdf' ? task.outputAttachmentID : task.noteID;
        if (Number.isSafeInteger(knownID) && knownID! > 0) {
            const known = await zotero.Items.getAsync(knownID);
            if (matches(known)) return known.id;
        }
        if (item.parentID) {
            const parent = await zotero.Items.getAsync(item.parentID);
            if (!parent || parent.deleted) return undefined;
            const ids: number[] = kind === 'note' ? (parent.getNotes?.() || []) : (parent.getAttachments?.() || []);
            const candidates = ids.length ? await zotero.Items.getAsync(ids) : [];
            return candidates.find(matches)?.id;
        }
        if (typeof zotero.Search === 'function') {
            const search = new zotero.Search();
            search.libraryID = item.libraryID;
            search.addCondition('tag', 'is', marker);
            const matchedIDs: number[] = await search.search();
            const candidates = matchedIDs?.length ? await zotero.Items.getAsync(matchedIDs) : [];
            return candidates.find(matches)?.id;
        }
        const candidates = await zotero.Items.getAll(item.libraryID, true, false);
        return candidates.find(matches)?.id;
    };
    const exclusive = (key: string, operation: () => Promise<number>): Promise<number> => {
        const pending = commits.get(key);
        if (pending) return pending;
        const result = operation().finally(() => commits.delete(key));
        commits.set(key, result);
        return result;
    };
    const fontStorage: ZoteroFontStorage = {
        async read(maxBytes: number) {
            if (!await io.exists(fontFilePath)) return undefined;
            return io.read(fontFilePath, {maxBytes});
        },
        async write(bytes: Uint8Array) {
            await io.makeDirectory(fontsDirectory, {ignoreExisting: true, permissions: 0o700});
            await tightenPermissions(fontsDirectory, 0o700);
            const tmpPath = uniqueTmpPath(fontFilePath);
            try {
                await io.write(fontFilePath, bytes, {tmpPath, flush: true});
                await tightenPermissions(fontFilePath, 0o600);
            } catch (error) {
                await io.remove(fontFilePath, {ignoreAbsent: true}).catch(() => undefined);
                throw error;
            } finally {
                await io.remove(tmpPath, {ignoreAbsent: true}).catch(() => undefined);
            }
        },
        async remove() {
            if (!await io.exists(fontFilePath)) return false;
            await io.remove(fontFilePath, {ignoreAbsent: true});
            return true;
        },
    };
    const redactSecret = (text?: string): string | undefined =>
        currentAPIKey && text ? text.split(currentAPIKey).join(msg('[已隐藏凭据]', '[redacted]')) : text;

    return {
        locale,
        fontCache: {storage: fontStorage},
        loadSettings() {return storage(async () => {
            const rawSettings = await readJSON(settingsPath, null);
            const credentials = await readJSON(credentialsPath, {});
            const record = rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)
                ? rawSettings as Record<string, unknown>
                : undefined;
            const hasSavedTarget = Boolean(
                record
                && Object.prototype.hasOwnProperty.call(record, 'targetLanguage')
                && typeof record.targetLanguage === 'string'
                && record.targetLanguage.trim(),
            );
            const normalized = normalizeSettings(
                hasSavedTarget
                    ? record
                    : {...(record ?? defaultSettings), targetLanguage: defaultTargetLanguageForLocale(zotero.locale)},
            );
            const saved = credentials && typeof credentials === 'object' ? credentials as Record<string, unknown> : {};
            const bindingMatches = saved.endpoint === normalized.endpoint && saved.service === normalized.service;
            const key = bindingMatches && typeof saved.apiKey === 'string' ? saved.apiKey : '';
            if (!bindingMatches && typeof saved.apiKey === 'string' && saved.apiKey) {
                environment.notify?.(msg('翻译服务配置未完整保存，请重新填写 API 密钥；旧密钥没有发送给其他服务。', 'Translation service settings were not saved completely. Please re-enter your API key; the previous key was not sent to another service.'));
            }
            currentAPIKey = key;
            return {...normalized, apiKey: key};
        });},
        saveSettings(settings: TranslationSettings) {
            const normalized = normalizeSettings(settings);
            const {apiKey, ...publicSettings} = normalized;
            return storage(async () => {
                await writeJSON(credentialsPath, {apiKey, endpoint: normalized.endpoint, service: normalized.service});
                await writeJSON(settingsPath, publicSettings);
                currentAPIKey = apiKey;
            });
        },
        loadTasks() {return storage(() => readJSON(tasksPath, []));},
        saveTasks(tasks) {
            // 白名单复制，避免未来对象扩展意外把凭据或宿主对象序列化进任务。
            const snapshot = tasks.map(task => ({
                id: task.id, attachmentID: task.attachmentID, libraryID: task.libraryID, attachmentKey: task.attachmentKey,
                title: task.title, state: task.state, phase: task.phase, createdAt: task.createdAt, updatedAt: task.updatedAt,
                settings: {
                    sourceLanguage: task.settings.sourceLanguage, targetLanguage: task.settings.targetLanguage,
                    service: task.settings.service, endpoint: task.settings.endpoint, model: task.settings.model,
                    glossary: task.settings.glossary, output: task.settings.output,
                    ...(task.settings.thinkingEffort !== undefined ? {thinkingEffort: task.settings.thinkingEffort} : {}),
                    ...(task.settings.pdfPresentation !== undefined ? {pdfPresentation: task.settings.pdfPresentation} : {}),
                },
                fingerprint: task.fingerprint, translations: [...task.translations], total: task.total, completed: task.completed,
                outputAttachmentID: task.outputAttachmentID, noteID: task.noteID,
                error: redactSecret(task.error),
                ...(Array.isArray(task.warnings) ? {warnings: task.warnings.map(warning => redactSecret(String(warning)) || '')} : {}),
            }));
            return storage(() => writeJSON(tasksPath, snapshot));
        },
        async selectedAttachments(pane?: unknown) {
            const activePane = (pane as any) || zotero.getActiveZoteroPane?.() || zotero.getMainWindow?.()?.ZoteroPane;
            const selected = activePane?.getSelectedItems?.() || [];
            const result = new Map<number, Pick<AttachmentSource, 'id' | 'libraryID' | 'key' | 'title'>>();
            for (const selectedItem of selected) {
                const items = selectedItem.isRegularItem?.() ? await zotero.Items.getAsync(selectedItem.getAttachments()) : [selectedItem];
                for (const item of items) {
                    if (item && !item.deleted && item.isPDFAttachment?.() && !isGeneratedAttachment(item)) {
                        result.set(item.id, {id: item.id, libraryID: item.libraryID, key: item.key, title: item.getField('title') || item.attachmentFilename});
                    }
                }
            }
            return [...result.values()];
        },
        async readAttachmentMeta(id, signal): Promise<AttachmentMeta> {
            checkAbort(signal);
            const item = await readableAttachment(id);
            checkAbort(signal);
            const fileName = item.isPDFAttachment?.()
                ? normalizePdfFileName(item)
                : String(item.attachmentFilename || item.getField?.('title') || `attachment-${item.id}`);
            return {
                id: item.id,
                libraryID: item.libraryID,
                key: item.key,
                title: item.getField?.('title') || fileName,
                fileName,
                sourceURI: sourceURI(item),
            };
        },
        async readAttachment(id, signal, purpose = 'pdf') {
            checkAbort(signal);
            const item = await attachment(id);
            // 全文翻译在首次请求前检查回存能力，避免只读库消耗翻译额度后才失败。
            if (purpose !== 'selection') await writable(item, purpose === 'pdf');
            const path = await item.getFilePathAsync();
            if (!path || !await io.exists(path)) {
                throw new Error(msg('找不到 PDF 文件，请先在 Zotero 中下载或重新定位附件', 'PDF file not found. Please download or locate the attachment in Zotero first.'));
            }
            const fileName = normalizePdfFileName(item);
            const bytes = await readPDF(path, fileName);
            checkAbort(signal);
            const source: AttachmentSource = {
                id: item.id, libraryID: item.libraryID, key: item.key,
                title: item.getField('title') || fileName, fileName,
                bytes, fingerprint: contentFingerprint(bytes), sourceURI: sourceURI(item),
            };
            locations.set(source, {path, parentID: item.parentID || false});
            return source;
        },
        saveOutput(source, task, bytes, signal) {
            return exclusive(`${task.id}:pdf`, async () => {
                const item = await verifySource(source, task, signal, true);
                const existing = await existingResult(item, task, 'pdf');
                if (existing) return existing;
                if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') {
                    throw new Error(msg('译文输出不是有效的 PDF 文件', 'Translated output is not a valid PDF file'));
                }
                const marker = taskMarker(task);
                const filename = `fluentread-${task.id}-${task.settings.output}.pdf`;
                const path = paths.join(directory, filename);
                const tmpPath = uniqueTmpPath(path);
                await io.makeDirectory(directory, {ignoreExisting: true, permissions: 0o700});
                await tightenPermissions(directory, 0o700);
                try {
                    await io.write(path, bytes, {tmpPath, flush: true});
                    checkAbort(signal);
                    const imported = await zotero.Attachments.importFromFile({
                        file: path, libraryID: item.libraryID,
                        parentItemID: item.parentID || undefined,
                        collections: item.parentID ? undefined : item.getCollections(),
                        title: `${source.title} · ${task.settings.targetLanguage} · ${task.settings.output === 'bilingual' ? msg('双语', 'Bilingual') : msg('译文', 'Translated')}`,
                        contentType: 'application/pdf', fileBaseName: filename.slice(0, -4),
                    });
                    // 取消不能让迟到的提交留下未登记附件；仅回滚本次新建项。
                    if (signal.aborted) {await imported.eraseTx(); checkAbort(signal);}
                    if (typeof imported.addTag === 'function') {
                        imported.addTag(marker, 1);
                        imported.addTag(FLUENTREAD_OUTPUT_TAG, 1);
                        if (typeof imported.saveTx === 'function') await imported.saveTx();
                    }
                    if (signal.aborted) {await imported.eraseTx(); checkAbort(signal);}
                    return imported.id;
                } finally {
                    await io.remove(tmpPath, {ignoreAbsent: true}).catch(() => undefined);
                    await io.remove(path, {ignoreAbsent: true}).catch(() => undefined);
                }
            });
        },
        saveNote(source, task, html, signal) {
            return exclusive(`${task.id}:note`, async () => {
                const item = await verifySource(source, task, signal, false);
                const existing = await existingResult(item, task, 'note');
                if (existing) return existing;
                const note = new zotero.Item('note');
                note.libraryID = item.libraryID;
                note.parentID = item.parentID || false;
                if (!item.parentID) note.setCollections(item.getCollections());
                note.addTag(taskMarker(task), 1);
                const safe = sanitizeNoteHTML(html, environment.DOMParser, sourceURI(item));
                const body = /<h1>/iu.test(safe)
                    ? safe.replace(/<(\/?)h([1-3])>/giu, (_, close: string, level: string) => `<${close}h${Number(level) + 1}>`)
                    : safe;
                const backLabel = item.isPDFAttachment?.() ? msg('返回原 PDF', 'Back to source PDF') : msg('返回原文', 'Back to source');
                note.setNote(`<div class="zotero-note znv1"><h1>${escapeHTML(source.title)} · ${escapeHTML(msg('流畅阅读', 'FluentRead'))}</h1>${body}<p><a href="${escapeHTML(sourceURI(item))}">${escapeHTML(backLabel)}</a></p></div>`);
                checkAbort(signal);
                await note.saveTx();
                if (signal.aborted) {await note.eraseTx(); checkAbort(signal);}
                return note.id;
            });
        },
        async openAttachment(id) {
            const item = await attachment(id);
            await zotero.Reader.open(item.id);
        },
        async openSource(id, page) {
            await readableAttachment(id);
            await zotero.Reader.open(id, Number.isSafeInteger(page) && page! > 0 ? {pageIndex: page! - 1} : undefined);
        },
        notify(message) {environment.notify?.(message);},
    };
}
