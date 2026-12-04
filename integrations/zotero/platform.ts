/**
 * @file integrations/zotero/platform.ts
 * 文件职责：将 Zotero 文献、文件和笔记 API 适配为工作台使用的原生端口。
 * 主要内容：凭据与任务分离存储、损坏配置自动备份恢复、原子写入、内容摘要校验、标签幂等回存、受限字体缓存桥接及安全笔记。
 * 模块边界：不发起翻译请求，不访问用户默认资料库路径；所有宿主能力由环境显式注入，不向工作台暴露原始 IOUtils 或文件路径。
 */
import {sha256} from '@noble/hashes/sha256';
import {getDocumentMaxBytes} from '../../src/features/document-translation/core/document';
import {PDF_READING_FONT_SHA256} from '../../src/features/document-translation/services/pdfReadingFont';
import type {AttachmentMeta, AttachmentSource, TranslationSettings, TranslationTask, ZoteroFontStorage, ZoteroHost, ZoteroServiceId} from './contracts';
import {defaultSettings, defaultTargetLanguageForLocale, normalizeServiceEndpoint, normalizeSettings} from './settings';
import {isValidZoteroService} from './serviceCatalog';

export const FLUENTREAD_OUTPUT_TAG = 'fluentread:output';
export const FLUENTREAD_SOURCE_TAG_PREFIX = 'fluentread:source:';

const GENERIC_ATTACHMENT_TITLE_RE = /^(?:full\s*text(?:\s*pdf)?|pdf|submitted\s*version|accepted\s*version|published\s*version|arxiv\s*full\s*text\s*pdf|全文(?:\s*pdf)?)$/iu;

export function isGenericAttachmentTitle(title: string, fileName?: string): boolean {
    const clean = title.trim();
    if (!clean) return true;
    if (GENERIC_ATTACHMENT_TITLE_RE.test(clean)) return true;
    const normFile = String(fileName || '').trim();
    if (normFile) {
        const lowerClean = clean.toLowerCase();
        const lowerFile = normFile.toLowerCase();
        if (lowerClean === lowerFile || `${lowerClean}.pdf` === lowerFile) return true;
    }
    return false;
}

/** 优先解析父文献条目真实标题，避免 Zotero 子附件默认的 "Full Text PDF" 覆盖论文名称。 */
export function resolveAttachmentDisplayTitle(
    attachment: any,
    parent?: any,
    siblingPdfCount?: number,
): string {
    const attTitle = String(attachment?.getField?.('title') || '').trim();
    const fileName = String(attachment?.attachmentFilename || '').trim();
    const parentTitle = String(parent?.getField?.('title') || '').trim();
    if (parentTitle) {
        if (siblingPdfCount === 1 || isGenericAttachmentTitle(attTitle, fileName)) {
            return parentTitle;
        }
        if (attTitle && attTitle.toLowerCase() !== parentTitle.toLowerCase()) {
            return `${parentTitle} — ${attTitle}`;
        }
        return parentTitle;
    }
    return attTitle || fileName || (attachment?.id ? `PDF #${attachment.id}` : 'PDF');
}

export function extractSourceKeyTag(item: any): string | undefined {
    const tags: Array<string | {tag?: string}> = typeof item?.getTags === 'function'
        ? item.getTags()
        : Array.isArray(item?.tags) ? item.tags : [];
    for (const entry of tags) {
        const raw = typeof entry === 'string' ? entry : entry?.tag;
        if (typeof raw === 'string' && raw.startsWith(FLUENTREAD_SOURCE_TAG_PREFIX)) {
            const key = raw.slice(FLUENTREAD_SOURCE_TAG_PREFIX.length).trim();
            if (key) return key;
        }
    }
    return undefined;
}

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
    const cachePath = paths.join(directory, 'cache.json');
    const MAX_CACHE_FILE_BYTES = 2 * 1024 * 1024;
    const locations = new WeakMap<AttachmentSource, {path: string; parentID: number | false}>();
    const commits = new Map<string, Promise<number>>();
    const settingsListeners = new Set<(settings: TranslationSettings) => void>();
    let storageChain: Promise<unknown> = Promise.resolve();
    let currentAPIKey = '';
    const knownSecrets = new Set<string>();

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
    const rememberSecret = (secret?: string) => {
        if (typeof secret === 'string' && secret.trim()) knownSecrets.add(secret.trim());
    };
    const redactSecret = (text?: string): string | undefined => {
        if (!text) return text;
        let out = text;
        const placeholder = msg('[已隐藏凭据]', '[redacted]');
        if (currentAPIKey) out = out.split(currentAPIKey).join(placeholder);
        for (const secret of knownSecrets) {
            if (secret && secret !== currentAPIKey) out = out.split(secret).join(placeholder);
        }
        return out;
    };
    const parseSavedCredentialVault = (raw: unknown): Record<string, {apiKey: string; endpoint: string}> => {
        const vault: Record<string, {apiKey: string; endpoint: string}> = {};
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return vault;
        const record = raw as Record<string, unknown>;
        if (record.keys && typeof record.keys === 'object' && !Array.isArray(record.keys)) {
            for (const [service, value] of Object.entries(record.keys as Record<string, unknown>)) {
                if (!isValidZoteroService(service) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
                const entry = value as Record<string, unknown>;
                const apiKey = typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
                const endpoint = typeof entry.endpoint === 'string' ? entry.endpoint : '';
                if (apiKey) {
                    vault[service] = {apiKey, endpoint};
                    rememberSecret(apiKey);
                }
            }
        }
        const topService = record.service;
        const topKey = typeof record.apiKey === 'string' ? record.apiKey.trim() : '';
        const topEndpoint = typeof record.endpoint === 'string' ? record.endpoint : '';
        if (isValidZoteroService(topService) && topKey) {
            vault[topService] = {apiKey: topKey, endpoint: topEndpoint};
            rememberSecret(topKey);
        }
        return vault;
    };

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
            const vault = parseSavedCredentialVault(saved);
            const topBindingMatches = saved.endpoint === normalized.endpoint && saved.service === normalized.service;
            let key = '';
            if (topBindingMatches && typeof saved.apiKey === 'string') {
                key = saved.apiKey;
            } else {
                const vaulted = vault[normalized.service];
                const topIsSameServiceMismatch = saved.service === normalized.service && saved.endpoint !== normalized.endpoint;
                if (!topIsSameServiceMismatch && vaulted && vaulted.endpoint === normalized.endpoint) {
                    key = vaulted.apiKey;
                } else if (typeof saved.apiKey === 'string' && saved.apiKey && !topBindingMatches) {
                    environment.notify?.(msg('翻译服务配置未完整保存，请重新填写 API 密钥；旧密钥没有发送给其他服务。', 'Translation service settings were not saved completely. Please re-enter your API key; the previous key was not sent to another service.'));
                }
            }
            currentAPIKey = key;
            rememberSecret(key);
            return {...normalized, apiKey: key};
        });},
        loadServiceKey(service: ZoteroServiceId, endpoint = '') {
            return storage(async () => {
                if (!isValidZoteroService(service)) return '';
                const credentials = await readJSON(credentialsPath, {});
                const vault = parseSavedCredentialVault(credentials);
                const entry = vault[service];
                if (!entry) return '';
                let normalizedEndpoint = '';
                if (endpoint.trim()) {
                    try {normalizedEndpoint = normalizeServiceEndpoint(service, endpoint);} catch {return '';}
                }
                return entry.endpoint === normalizedEndpoint ? entry.apiKey : '';
            });
        },
        saveSettings(settings: TranslationSettings) {
            const normalized = normalizeSettings(settings);
            const {apiKey, ...publicSettings} = normalized;
            return storage(async () => {
                const existing = await readJSON(credentialsPath, {});
                const vault = parseSavedCredentialVault(existing);
                if (apiKey) {
                    vault[normalized.service] = {apiKey, endpoint: normalized.endpoint};
                    rememberSecret(apiKey);
                } else {
                    delete vault[normalized.service];
                }
                const hasOtherServices = Object.keys(vault).some(key => key !== normalized.service);
                const payload = hasOtherServices
                    ? {apiKey, endpoint: normalized.endpoint, service: normalized.service, keys: vault}
                    : {apiKey, endpoint: normalized.endpoint, service: normalized.service};
                await writeJSON(credentialsPath, payload);
                await writeJSON(settingsPath, publicSettings);
                currentAPIKey = apiKey;
                for (const listener of settingsListeners) {
                    try {listener({...normalized});} catch { /* ignore settings subscriber error */ }
                }
            });
        },
        subscribeSettings(listener: (settings: TranslationSettings) => void) {
            settingsListeners.add(listener);
            return () => {settingsListeners.delete(listener);};
        },
        async fontCacheStatus() {
            const exists = await io.exists(fontFilePath);
            if (!exists) return {cached: false};
            const info = await io.stat?.(fontFilePath).catch(() => undefined);
            return {cached: true, bytes: info?.size};
        },
        clearFontCache() {
            return fontStorage.remove();
        },
        loadTasks() {return storage(() => readJSON(tasksPath, []));},
        loadTranslationCache() {
            return storage(async () => {
                try {
                    const info = await io.stat?.(cachePath).catch(() => undefined);
                    if (info && info.size > MAX_CACHE_FILE_BYTES * 2) return [];
                } catch { /* ignore stat error */ }
                return await readJSON(cachePath, []);
            });
        },
        saveTranslationCache(entries: unknown) {
            return storage(async () => {
                const safeEntries = Array.isArray(entries) ? entries : [];
                const serialized = JSON.stringify(safeEntries);
                if (serialized.length * 2 > MAX_CACHE_FILE_BYTES * 2) return;
                await writeJSON(cachePath, safeEntries);
            });
        },
        clearTranslationCache() {
            return storage(async () => {
                if (!await io.exists(cachePath)) return false;
                await io.remove(cachePath, {ignoreAbsent: true});
                return true;
            });
        },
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
                    ...(task.settings.pdfQualityPreset !== undefined ? {pdfQualityPreset: task.settings.pdfQualityPreset} : {}),
                    ...(task.settings.translationStyle !== undefined ? {translationStyle: task.settings.translationStyle} : {}),
                    ...(task.settings.customPrompt ? {customPrompt: task.settings.customPrompt} : {}),
                    ...(task.settings.enableDiscourseContext !== undefined ? {enableDiscourseContext: task.settings.enableDiscourseContext} : {}),
                    ...(task.settings.concurrency !== undefined ? {concurrency: task.settings.concurrency} : {}),
                    ...(task.settings.pageRange ? {pageRange: {start: task.settings.pageRange.start, end: task.settings.pageRange.end}} : {}),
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
            const parentCache = new Map<number, {parent: any; pdfCount?: number}>();
            const getParentInfo = async (parentID: number): Promise<{parent: any; pdfCount?: number}> => {
                const cached = parentCache.get(parentID);
                if (cached) return cached;
                const parent = await zotero.Items.getAsync(parentID).catch(() => undefined);
                let pdfCount: number | undefined;
                if (parent && !parent.deleted && typeof parent.getAttachments === 'function') {
                    const ids: number[] = parent.getAttachments() || [];
                    const children = ids.length ? await zotero.Items.getAsync(ids).catch(() => []) : [];
                    if (Array.isArray(children)) {
                        pdfCount = children.filter((c: any) => c && !c.deleted && c.isPDFAttachment?.() && !isGeneratedAttachment(c)).length;
                    }
                }
                const entry = {parent, pdfCount};
                parentCache.set(parentID, entry);
                return entry;
            };

            for (const selectedItem of selected) {
                if (!selectedItem || selectedItem.deleted) continue;
                if (selectedItem.isRegularItem?.()) {
                    const ids: number[] = selectedItem.getAttachments?.() || [];
                    const items = ids.length ? await zotero.Items.getAsync(ids) : [];
                    const validPdfs = Array.isArray(items)
                        ? items.filter((item: any) => item && !item.deleted && item.isPDFAttachment?.() && !isGeneratedAttachment(item))
                        : [];
                    if (selectedItem.id) {
                        parentCache.set(selectedItem.id, {parent: selectedItem, pdfCount: validPdfs.length});
                    }
                    for (const item of validPdfs) {
                        result.set(item.id, {
                            id: item.id,
                            libraryID: item.libraryID,
                            key: item.key,
                            title: resolveAttachmentDisplayTitle(item, selectedItem, validPdfs.length),
                        });
                    }
                } else if (selectedItem.isPDFAttachment?.() && !isGeneratedAttachment(selectedItem)) {
                    const info = selectedItem.parentID
                        ? await getParentInfo(selectedItem.parentID)
                        : {parent: undefined, pdfCount: undefined};
                    result.set(selectedItem.id, {
                        id: selectedItem.id,
                        libraryID: selectedItem.libraryID,
                        key: selectedItem.key,
                        title: resolveAttachmentDisplayTitle(selectedItem, info.parent, info.pdfCount),
                    });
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
            let parent: any;
            let siblingPdfCount: number | undefined;
            if (item.parentID) {
                parent = await zotero.Items.getAsync(item.parentID).catch(() => undefined);
                if (parent && !parent.deleted && typeof parent.getAttachments === 'function') {
                    const ids: number[] = parent.getAttachments() || [];
                    const children = ids.length ? await zotero.Items.getAsync(ids).catch(() => []) : [];
                    if (Array.isArray(children)) {
                        siblingPdfCount = children.filter((c: any) => c && !c.deleted && c.isPDFAttachment?.() && !isGeneratedAttachment(c)).length;
                    }
                }
            }
            checkAbort(signal);
            const resolvedTitle = item.isPDFAttachment?.()
                ? resolveAttachmentDisplayTitle(item, parent, siblingPdfCount)
                : String(item.getField?.('title') || fileName);
            return {
                id: item.id,
                libraryID: item.libraryID,
                key: item.key,
                title: resolvedTitle || fileName,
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
                        if (source.key) imported.addTag(`${FLUENTREAD_SOURCE_TAG_PREFIX}${source.key}`, 1);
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
        async saveItemNote(itemID: number, html: string, tag = 'fluentread:abstract') {
            if (!Number.isSafeInteger(itemID) || itemID <= 0) {
                throw new Error(msg('无效的文献条目', 'Invalid library item'));
            }
            const raw = await zotero.Items.getAsync(itemID);
            if (!raw || raw.deleted) throw new Error(msg('所选文献已删除或不可用', 'The selected item is deleted or unavailable'));
            const target = raw.isRegularItem?.()
                ? raw
                : raw.parentID ? await zotero.Items.getAsync(raw.parentID) : raw;
            if (!target || target.deleted) throw new Error(msg('所选文献已删除或不可用', 'The selected item is deleted or unavailable'));
            await writable(target, false);
            let note: any;
            if (tag && target.isRegularItem?.() && typeof target.getNotes === 'function') {
                const noteIDs: number[] = target.getNotes() || [];
                if (noteIDs.length) {
                    const existingNotes = await zotero.Items.getAsync(noteIDs);
                    note = existingNotes.find((candidate: any) => candidate && !candidate.deleted && candidate.hasTag?.(tag));
                }
            }
            if (!note) {
                note = new zotero.Item('note');
                note.libraryID = target.libraryID;
                if (target.isRegularItem?.()) {
                    note.parentID = target.id;
                } else {
                    note.parentID = target.parentID || false;
                    if (!note.parentID && typeof target.getCollections === 'function') {
                        note.setCollections(target.getCollections());
                    }
                }
                if (tag && typeof note.addTag === 'function') note.addTag(tag, 1);
            }
            const safe = sanitizeNoteHTML(html, environment.DOMParser);
            const body = /<h1>/iu.test(safe)
                ? safe.replace(/<(\/?)h([1-3])>/giu, (_, close: string, level: string) => `<${close}h${Number(level) + 1}>`)
                : safe;
            const title = String(target.getField?.('title') || msg('文献摘要', 'Item Abstract')).trim();
            note.setNote(`<div class="zotero-note znv1"><h1>${escapeHTML(title)} · ${escapeHTML(msg('流畅阅读', 'FluentRead'))}</h1>${body}</div>`);
            await note.saveTx();
            return note.id;
        },
        async findRelatedAttachment(id: number) {
            const item = await zotero.Items.getAsync(id).catch(() => undefined);
            if (!item || item.deleted || !item.isPDFAttachment?.()) {
                return {isGenerated: false};
            }
            const generated = isGeneratedAttachment(item);
            const collectSiblings = async (): Promise<any[]> => {
                if (item.parentID) {
                    const parent = await zotero.Items.getAsync(item.parentID).catch(() => undefined);
                    if (!parent || parent.deleted) return [];
                    const ids: number[] = parent.getAttachments?.() || [];
                    return ids.length ? await zotero.Items.getAsync(ids) : [];
                }
                if (typeof zotero.Search === 'function' && !generated && item.key) {
                    const search = new zotero.Search();
                    search.libraryID = item.libraryID;
                    search.addCondition('tag', 'is', `${FLUENTREAD_SOURCE_TAG_PREFIX}${item.key}`);
                    const matchedIDs: number[] = await search.search();
                    return matchedIDs?.length ? await zotero.Items.getAsync(matchedIDs) : [];
                }
                return [];
            };
            if (generated) {
                const sourceKey = extractSourceKeyTag(item);
                if (sourceKey && typeof zotero.Items?.getByLibraryAndKeyAsync === 'function') {
                    const direct = await zotero.Items.getByLibraryAndKeyAsync(item.libraryID, sourceKey).catch(() => undefined);
                    if (direct && !direct.deleted && direct.isPDFAttachment?.()) {
                        return {isGenerated: true, sourceAttachmentID: direct.id};
                    }
                }
                const siblings = await collectSiblings();
                const byKey = sourceKey
                    ? siblings.find(c => c && !c.deleted && c.id !== item.id && c.key === sourceKey && c.isPDFAttachment?.())
                    : undefined;
                const fallbackSource = byKey ?? siblings.find(c => c && !c.deleted && c.id !== item.id && c.isPDFAttachment?.() && !isGeneratedAttachment(c));
                return {isGenerated: true, sourceAttachmentID: fallbackSource?.id};
            }
            const siblings = await collectSiblings();
            const sourceTag = item.key ? `${FLUENTREAD_SOURCE_TAG_PREFIX}${item.key}` : '';
            const candidates = siblings.filter(c => c && !c.deleted && c.id !== item.id && c.isPDFAttachment?.() && isGeneratedAttachment(c));
            const exact = sourceTag ? candidates.filter(c => c.hasTag?.(sourceTag)) : [];
            const chosen = (exact.length ? exact : candidates).sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
            return {isGenerated: false, outputAttachmentID: chosen?.id};
        },
        async getItemSummary(itemID: number) {
            const raw = await zotero.Items.getAsync(itemID).catch(() => undefined);
            if (!raw || raw.deleted) return undefined;
            const target = raw.isRegularItem?.()
                ? raw
                : raw.parentID ? await zotero.Items.getAsync(raw.parentID).catch(() => undefined) : undefined;
            if (!target || target.deleted) return undefined;
            const title = String(target.getField?.('title') || '').trim();
            const abstractNote = String(target.getField?.('abstractNote') || '').trim();
            const rawAttachments: number[] = target.getAttachments?.() || [];
            const attachmentIDs: number[] = [];
            if (rawAttachments.length) {
                const loaded = await zotero.Items.getAsync(rawAttachments);
                for (const att of loaded) {
                    if (att && !att.deleted && att.isPDFAttachment?.() && !isGeneratedAttachment(att)) {
                        attachmentIDs.push(att.id);
                    }
                }
            }
            return {id: target.id, title, abstractNote, attachmentIDs};
        },
        async openAttachment(id) {
            const item = await attachment(id);
            await zotero.Reader.open(item.id);
        },
        async openSource(id, page) {
            await readableAttachment(id);
            await zotero.Reader.open(id, Number.isSafeInteger(page) && page! > 0 ? {pageIndex: page! - 1} : undefined);
        },
        async openPreferences() {
            if (typeof zotero.Utilities?.Internal?.openPreferences === 'function') {
                zotero.Utilities.Internal.openPreferences('fluentread-prefpane');
                return;
            }
            const win = zotero.getMainWindow?.();
            if (typeof win?.openPreferences === 'function') {
                win.openPreferences('fluentread-prefpane');
            }
        },
        notify(message) {environment.notify?.(message);},
    };
}
