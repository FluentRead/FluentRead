/**
 * @file integrations/zotero/workspace.ts
 * 文件职责：在 Zotero 独立内容窗口中组装 Vue 工作台，提供任务队列、服务设置与划词双语笔记。
 * 主要内容：启动时安装 Zotero 7 运行时兼容补丁，按 Zotero.locale 适配中英文界面，键盘与滚动条安全的自绘下拉，串行化入队与防抖自动保存工具栏选择，支持轻量选区元数据、自动划词翻译、复制译文、密钥显隐、连接测试、思考深度与重排模式、批量任务控制和扫描页告警展示。
 * 模块边界：通过 window.arguments 注入宿主端口，PDF 与网络交给引擎，文件与数据库交给 ZoteroHost。
 */
import {createApp, h, nextTick, ref} from 'vue';
import {translationLanguageOptions} from '../../src/core/language/catalog';
import {getErrorMessage, installZoteroRuntimeCompat, isAbortError, resolveZoteroLocale, zoteroText} from './compat';
import type {AttachmentSource, TaskSettings, TranslationSettings, TranslationTask, ZoteroHost} from './contracts';
import {createZoteroEngine} from './engine';
import {createZoteroFontLoader} from './fontCache';
import {escapeNoteHtml, taskSettings, ZoteroTaskQueue} from './queue';
import {normalizeCompatibleEndpoint, normalizeSettings} from './settings';
import {parseZoteroGlossary, testZoteroTranslationConnection} from './translation';

installZoteroRuntimeCompat();

interface SelectionRequest {attachmentID: number; text: string; page?: number}
type SelectedAttachments = Array<Pick<AttachmentSource, 'id' | 'libraryID' | 'key' | 'title'>>;
interface WorkspaceOptions {
    host: ZoteroHost;
    locale?: string;
    initialSelection?: unknown;
    attachments?: SelectedAttachments;
    selection?: SelectionRequest;
    autoTranslate?: boolean;
}
interface WorkspaceWindow extends Window {
    arguments?: WorkspaceOptions[];
    FluentReadWorkspace?: {receive(options: Partial<WorkspaceOptions>): void; dispose(): Promise<void>};
    FluentReadWorkspacePending?: Array<Partial<WorkspaceOptions>>;
}

const ownWindow = window as WorkspaceWindow;
let windowClosed = false;
window.addEventListener('unload', () => {windowClosed = true;}, {once: true});
const options = ownWindow.arguments?.[0];
const container = document.getElementById('fluentread-workspace');

if (!options?.host || !container) {
    if (container) {
        const uiLocale = resolveZoteroLocale(options?.locale ?? options?.host?.locale);
        container.textContent = zoteroText(
            uiLocale,
            '请从 Zotero 的流畅阅读菜单打开此工作台。',
            'Please open this workspace from the FluentRead menu in Zotero.',
        );
    }
} else {
    void startWorkspace(options, container).catch(error => {
        if (windowClosed || ownWindow.closed) return;
        const uiLocale = resolveZoteroLocale(options.locale ?? options.host.locale);
        const fallback = zoteroText(uiLocale, '请重新打开工作台', 'Please reopen the workspace');
        const prefix = zoteroText(uiLocale, '流畅阅读未能启动：', 'FluentRead failed to start: ');
        container.textContent = `${prefix}${getErrorMessage(error, fallback)}`;
    });
}

async function copyTextToClipboard(text: string, doc: Document): Promise<boolean> {
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* 剪贴板 API 不可用时退回临时 textarea 复制。 */ }
    try {
        const area = doc.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        doc.body.appendChild(area);
        area.select?.();
        const ok = typeof (doc as Document & {execCommand?: (cmd: string) => boolean}).execCommand === 'function'
            ? (doc as Document & {execCommand: (cmd: string) => boolean}).execCommand('copy')
            : false;
        area.remove();
        return ok;
    } catch {
        return false;
    }
}

async function startWorkspace(initial: WorkspaceOptions, mount: HTMLElement): Promise<void> {
    const host = initial.host;
    const rawLocale = initial.locale ?? host.locale;
    const uiLocale = resolveZoteroLocale(rawLocale);
    const t = (zh: string, en: string) => zoteroText(uiLocale, zh, en);
    mount.ownerDocument.documentElement.lang = uiLocale === 'en' ? 'en' : 'zh-CN';
    mount.ownerDocument.title = t('流畅阅读 · Zotero', 'FluentRead · Zotero');

    const labels: Record<TranslationTask['state'], string> = {
        queued: t('排队中', 'Queued'),
        running: t('翻译中', 'Translating'),
        paused: t('已暂停', 'Paused'),
        failed: t('需重试', 'Failed'),
        completed: t('已完成', 'Completed'),
        canceled: t('已取消', 'Canceled'),
    };
    const languageLabel = (value: string) => value === 'auto'
        ? t('自动检测', 'Auto Detect')
        : translationLanguageOptions.find(option => option.value === value)?.label || value;

    const settings = ref<TranslationSettings>(normalizeSettings(await host.loadSettings()));
    let persistedSettings = {...settings.value};
    if (windowClosed || ownWindow.closed) return;
    const engine = createZoteroEngine({
        pdfFontLoader: host.fontCache ? createZoteroFontLoader(host.fontCache) : undefined,
        locale: rawLocale,
    });
    const queue = new ZoteroTaskQueue(host, engine, () => ({...persistedSettings}));
    const revision = ref(0);
    const openSelect = ref<{key: keyof TranslationSettings; index: number; alignEnd?: boolean}>();
    const notice = ref(''); const errorNotice = ref(false); const showSettings = ref(false);
    const showApiKey = ref(false);
    const testingConnection = ref(false);
    const busy = ref(false);
    const selection = ref<SelectionRequest | null>(initial.selection || null);
    const selectionResult = ref(''); const selectionBusy = ref(false);
    const selectionSaving = ref(false); const selectionSaved = ref(false);
    const selectionCopied = ref(false);
    let selectionCopiedTimer: ReturnType<typeof setTimeout> | undefined;
    let toolbarSaveTimer: ReturnType<typeof setTimeout> | undefined;
    let selectionController: AbortController | undefined;
    let connectionController: AbortController | undefined;
    let selectionSettings: TaskSettings | undefined;
    let selectionSource: AttachmentSource | undefined;
    let selectionSaveID = '';
    let selectionGeneration = 0;
    let disposed = false;
    let settingsWrites: Promise<void> = Promise.resolve();
    let enqueueRequests: Promise<unknown> = Promise.resolve();

    const announce = (message: string, error = false) => {notice.value = message; errorNotice.value = error;};
    const clearCopiedState = () => {
        clearTimeout(selectionCopiedTimer);
        selectionCopiedTimer = undefined;
        selectionCopied.value = false;
    };
    const clearToolbarSaveTimer = () => {
        clearTimeout(toolbarSaveTimer);
        toolbarSaveTimer = undefined;
    };

    const safe = async (operation: () => Promise<unknown>) => {
        try {await operation();} catch (error) {
            if (disposed || isAbortError(error)) return;
            let message = getErrorMessage(error, t('操作未完成，请重试', 'Operation failed; please retry'));
            if (settings.value.apiKey) message = message.replaceAll(settings.value.apiKey, t('[已隐藏]', '[hidden]'));
            announce(message.slice(0, 600), true);
        }
    };

    const saveSettings = async (draft = {...settings.value}): Promise<TranslationSettings> => {
        clearToolbarSaveTimer();
        if (draft.service === 'compatible') {
            normalizeCompatibleEndpoint(draft.endpoint);
            if (!draft.model.trim() || /[\u0000-\u001f]/u.test(draft.model)) {
                throw new Error(t('请填写有效的模型名称', 'Please enter a valid model name'));
            }
        }
        parseZoteroGlossary(draft.glossary);
        const snapshot = normalizeSettings(draft);
        // A queued action must not replace edits made after it was accepted or share its snapshot with the form.
        if ((Object.keys(draft) as Array<keyof TranslationSettings>).every(key => settings.value[key] === draft[key])) {
            settings.value = {...snapshot};
        }
        const saving = settingsWrites.catch(() => undefined).then(async () => {
            await host.saveSettings(snapshot);
            persistedSettings = {...snapshot};
        });
        settingsWrites = saving; await saving;
        return snapshot;
    };

    const scheduleToolbarPersist = () => {
        clearToolbarSaveTimer();
        if (disposed) return;
        toolbarSaveTimer = setTimeout(() => {
            toolbarSaveTimer = undefined;
            if (disposed) return;
            const draft = {...settings.value};
            if (draft.service === 'compatible' && (!draft.endpoint.trim() || !draft.model.trim())) return;
            void saveSettings(draft).catch(() => undefined);
        }, 400);
    };

    const enqueue = async (attachments?: SelectedAttachments, draft = {...settings.value}) => {
        if (busy.value || disposed) return;
        busy.value = true;
        try {
            const [selected, snapshot] = await Promise.all([
                attachments ?? host.selectedAttachments(), saveSettings(draft),
            ]);
            if (disposed) return;
            const count = await queue.enqueue(selected, snapshot);
            if (count) announce(t(`已加入 ${count} 个 PDF，将按顺序翻译`, `Queued ${count} PDF(s) for sequential translation`));
        } finally {busy.value = false;}
    };

    const update = (key: keyof TranslationSettings, value: string | boolean, autoPersist = false) => {
        Object.assign(settings.value, {[key]: value});
        if (autoPersist) scheduleToolbarPersist();
    };

    const requestEnqueue = (attachments?: SelectedAttachments) => {
        const draft = {...settings.value};
        const next = enqueueRequests.catch(() => undefined).then(() => enqueue(attachments, draft));
        enqueueRequests = next; return next;
    };

    const testConnection = async () => {
        if (testingConnection.value || disposed) return;
        const draft = {...settings.value};
        if (draft.service === 'compatible') {
            normalizeCompatibleEndpoint(draft.endpoint);
            if (!draft.model.trim() || /[\u0000-\u001f]/u.test(draft.model)) {
                throw new Error(t('请填写有效的模型名称', 'Please enter a valid model name'));
            }
        }
        parseZoteroGlossary(draft.glossary);
        connectionController?.abort();
        const controller = connectionController = new AbortController();
        testingConnection.value = true;
        announce(t('正在测试翻译服务连接…', 'Testing translation service connection…'));
        try {
            const sample = await testZoteroTranslationConnection(draft, {}, controller.signal);
            if (!disposed && !controller.signal.aborted) {
                announce(t(`连接成功：${sample}`, `Connection OK: ${sample}`));
            }
        } finally {
            if (connectionController === controller) connectionController = undefined;
            testingConnection.value = false;
        }
    };

    const translateSelection = async () => {
        if (!selection.value || selectionBusy.value || selectionSaving.value) return;
        selectionController?.abort();
        const controller = selectionController = new AbortController();
        const generation = ++selectionGeneration;
        const captured = {...selection.value};
        const text = captured.text;
        selectionBusy.value = true; selectionResult.value = ''; selectionSaved.value = false; selectionSaveID = '';
        selectionSource = undefined;
        clearCopiedState();
        announce('');
        try {
            const snapshot = await saveSettings(); controller.signal.throwIfAborted();
            let source: AttachmentSource;
            if (host.readAttachmentMeta) {
                const meta = await host.readAttachmentMeta(captured.attachmentID, controller.signal);
                source = {...meta, bytes: new Uint8Array(), fingerprint: ''};
            } else {
                source = await host.readAttachment(captured.attachmentID, controller.signal, 'selection');
                // Retain source identity, not a second PDF buffer, for the later explicit note commit.
                source.bytes = new Uint8Array();
            }
            controller.signal.throwIfAborted();
            if (!disposed && generation === selectionGeneration) {
                selectionSource = source;
                selectionSettings = taskSettings(snapshot);
            }
            const translated = await engine.selection(text, snapshot, controller.signal);
            if (!disposed && generation === selectionGeneration) selectionResult.value = translated;
        } catch (error) {
            if (!disposed && generation === selectionGeneration && !controller.signal.aborted) throw error;
        } finally {if (generation === selectionGeneration) selectionBusy.value = false;}
    };

    const copySelectionResult = async () => {
        if (!selectionResult.value) return;
        const copied = await copyTextToClipboard(selectionResult.value, mount.ownerDocument);
        if (copied) {
            selectionCopied.value = true;
            clearTimeout(selectionCopiedTimer);
            selectionCopiedTimer = setTimeout(() => {
                selectionCopiedTimer = undefined;
                selectionCopied.value = false;
            }, 2000);
        } else {
            announce(t('无法访问剪贴板，请手动复制译文', 'Clipboard unavailable; copy the translation manually'), true);
        }
    };

    const saveSelection = async () => {
        if (!selection.value || !selectionResult.value || !selectionSettings || !selectionSource || selectionSaving.value || selectionSaved.value) return;
        const captured = {...selection.value}; const translated = selectionResult.value;
        const source = selectionSource;
        const generation = selectionGeneration;
        selectionSaving.value = true;
        const controller = selectionController = new AbortController();
        try {
            controller.signal.throwIfAborted();
            if (disposed) return;
            const hasPage = Number.isSafeInteger(captured.page) && captured.page! > 0;
            const link = hasPage
                ? (source.sourceURI
                    ? `<a href="${escapeNoteHtml(`${source.sourceURI}?page=${captured.page}`)}">${t(`查看原文 · 第 ${captured.page} 页`, `View source · Page ${captured.page}`)}</a>`
                    : t(`第 ${captured.page} 页`, `Page ${captured.page}`))
                : (source.sourceURI
                    ? `<a href="${escapeNoteHtml(source.sourceURI)}">${t('查看原文', 'View source')}</a>`
                    : '');
            const linkBlock = link ? `<p>${link}</p>` : '';
            const headingPrefix = t('划词翻译', 'Selection Translation');
            const html = `<div><h3>${headingPrefix} · ${escapeNoteHtml(source.title)}</h3>${linkBlock}`
                + `<blockquote><p>${escapeNoteHtml(captured.text).replace(/\n/gu, '<br/>')}</p></blockquote>`
                + `<p>${escapeNoteHtml(translated).replace(/\n/gu, '<br/>')}</p></div>`;
            const now = Date.now();
            selectionSaveID ||= `fr-selection-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            const task: TranslationTask = {id: selectionSaveID,
                attachmentID: source.id, libraryID: source.libraryID, attachmentKey: source.key, title: source.title,
                fingerprint: source.fingerprint || undefined, state: 'completed', phase: t('划词翻译', 'Selection translation'),
                createdAt: now, updatedAt: now, settings: selectionSettings, translations: [translated], completed: 1, total: 1};
            await host.saveNote(source, task, html, controller.signal);
            if (!disposed && generation === selectionGeneration) {
                selectionSaved.value = true;
                announce(t('原文、译文和页码链接已保存到文献笔记', 'Source text, translation, and page link saved to item note'));
            }
        } catch (error) {
            if (!disposed && generation === selectionGeneration && !controller.signal.aborted) throw error;
        } finally {if (generation === selectionGeneration) selectionSaving.value = false;}
    };

    const receive = (next: Partial<WorkspaceOptions>) => {
        if (disposed) return;
        if (next.selection) {
            selectionController?.abort(); selectionGeneration++;
            selection.value = next.selection; selectionResult.value = ''; selectionBusy.value = false;
            selectionSaving.value = false; selectionSaved.value = false; selectionSaveID = '';
            selectionSource = undefined;
            clearCopiedState();
            if (next.autoTranslate) void safe(translateSelection);
        }
        if (next.initialSelection) void safe(() => requestEnqueue(next.attachments));
    };

    const unsubscribe = queue.subscribe(() => revision.value++);
    await queue.initialize();
    if (windowClosed || ownWindow.closed) {unsubscribe(); await queue.dispose(); return;}

    function selectField(
        key: keyof TranslationSettings,
        title: string,
        values: Array<{value: string; label: string}>,
        autoPersist = false,
    ) {
        const selected = values.findIndex(option => option.value === settings.value[key]);
        const openState = openSelect.value?.key === key ? openSelect.value : undefined;
        const active = openState?.index;
        const isOpen = active !== undefined;
        const controlId = `zotero-setting-${key}`;
        const listId = `${controlId}-options`;
        const optionId = (index: number) => `${listId}-${index}`;
        const close = () => {
            if (openSelect.value?.key === key) openSelect.value = undefined;
        };
        const choose = (index: number) => {
            update(key, values[index].value, autoPersist);
            close();
        };
        const move = (index: number) => {
            let alignEnd = openState?.alignEnd ?? false;
            if (!isOpen) {
                const control = mount.ownerDocument.getElementById(controlId);
                const rect = control?.getBoundingClientRect?.();
                const viewportWidth = ownWindow.innerWidth || 0;
                alignEnd = Boolean(rect && viewportWidth > 0 && rect.left > viewportWidth * 0.55);
            }
            openSelect.value = {key, index, alignEnd};
            void nextTick(() => {
                if (openSelect.value?.key === key && openSelect.value.index === index) {
                    mount.ownerDocument.getElementById(optionId(index))?.scrollIntoView?.({block: 'nearest'});
                }
            });
        };
        const onKeydown = (event: KeyboardEvent) => {
            if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
            switch (event.key) {
                case 'ArrowDown':
                case 'ArrowUp': {
                    event.preventDefault();
                    const index = isOpen ? active + (event.key === 'ArrowDown' ? 1 : -1) : selected;
                    move(Math.max(0, Math.min(values.length - 1, index)));
                    return;
                }
                case 'Home':
                case 'End':
                    event.preventDefault();
                    move(event.key === 'Home' ? 0 : values.length - 1);
                    return;
                case 'Enter':
                case ' ':
                    event.preventDefault();
                    if (isOpen) choose(active);
                    else move(Math.max(0, selected));
                    return;
                case 'Escape':
                    if (isOpen) {
                        event.preventDefault();
                        event.stopPropagation();
                        close();
                    }
                    return;
                case 'Tab':
                    close();
                    return;
            }
            if (event.key.length !== 1) return;
            const prefix = event.key.toLocaleLowerCase();
            const startsWith = (option: {value: string; label: string}) =>
                option.label.toLocaleLowerCase().startsWith(prefix) || option.value.toLocaleLowerCase().startsWith(prefix);
            const afterActive = values.findIndex((option, index) => index > (active ?? selected) && startsWith(option));
            const match = afterActive >= 0 ? afterActive : values.findIndex(startsWith);
            if (match >= 0) {
                event.preventDefault();
                move(match);
            }
        };
        return h('div', {class: 'dropdown-field'}, [h('label', {for: controlId}, title), h('div', {class: 'dropdown'}, [
            h('button', {id: controlId, type: 'button', class: 'dropdown-toggle', role: 'combobox',
                'aria-expanded': isOpen, 'aria-controls': isOpen ? listId : undefined,
                'aria-activedescendant': isOpen ? optionId(active) : undefined,
                onBlur: close, onKeydown,
                onClick: (event: MouseEvent) => {
                    (event.currentTarget as HTMLButtonElement).focus();
                    if (isOpen) close();
                    else move(Math.max(0, selected));
                }},
                [h('span', {class: 'dropdown-label'}, values[selected]?.label ?? String(settings.value[key])),
                    h('span', {class: 'dropdown-caret', 'aria-hidden': 'true'}, '▾')]),
            isOpen ? h('ul', {
                id: listId,
                class: ['dropdown-menu', openState?.alignEnd ? 'align-end' : ''],
                role: 'listbox',
                'aria-label': title,
                // 在 ul 层阻止 mousedown 默认失焦，拖拽滚动条与点选选项都不会提前关闭菜单。
                onMousedown: (event: MouseEvent) => event.preventDefault(),
            },
                values.map((option, index) => h('li', {id: optionId(index), key: option.value, role: 'option',
                    'aria-selected': index === selected,
                    class: {active: index === selected, focused: index === active},
                    onClick: () => choose(index)}, option.label))) : null,
        ])]);
    }

    const button = (text: string, operation: () => Promise<unknown>, className = '', disabled = false) =>
        h('button', {type: 'button', class: className, disabled, onClick: () => void safe(operation)}, text);

    const inputField = (key: keyof TranslationSettings, title: string, type = 'text', placeholder = '') => h('label', {class: 'field'}, [
        h('span', title), h('input', {type, value: settings.value[key], placeholder, autocomplete: 'off', spellcheck: false,
            onInput: (event: Event) => update(key, (event.target as HTMLInputElement).value)}),
    ]);

    const apiKeyField = () => h('label', {class: 'field'}, [
        h('span', t('API 密钥（仅保存在本机）', 'API Key (stored locally only)')),
        h('div', {class: 'input-with-action'}, [
            h('input', {
                type: showApiKey.value ? 'text' : 'password',
                value: settings.value.apiKey,
                autocomplete: 'off',
                spellcheck: false,
                onInput: (event: Event) => update('apiKey', (event.target as HTMLInputElement).value),
            }),
            h('button', {
                type: 'button',
                class: 'quiet input-toggle',
                'aria-pressed': showApiKey.value,
                onClick: (event: MouseEvent) => {
                    event.preventDefault();
                    event.stopPropagation();
                    showApiKey.value = !showApiKey.value;
                },
            }, showApiKey.value ? t('隐藏', 'Hide') : t('显示', 'Show')),
        ]),
    ]);

    function renderTask(task: TranslationTask) {
        const actions = [button(t('原文', 'Source'), () => host.openSource(task.attachmentID))];
        if (task.state === 'queued' || task.state === 'running') actions.push(button(t('暂停', 'Pause'), () => queue.pause(task.id)));
        if (task.state === 'paused' || task.state === 'failed') {
            actions.push(button(
                task.state === 'failed' ? t('重试', 'Retry') : t('继续', 'Resume'),
                () => queue.resume(task.id),
                'primary',
            ));
        }
        if (task.state === 'failed' && (task.settings.endpoint !== persistedSettings.endpoint
            || task.settings.service !== persistedSettings.service || task.settings.model !== persistedSettings.model)) {
            actions.push(button(
                t('用当前设置重试', 'Retry with Current Settings'),
                () => queue.retryWithCurrentSettings(task.id),
            ));
        }
        if (!['completed', 'canceled'].includes(task.state)) actions.push(button(t('取消', 'Cancel'), () => queue.cancel(task.id), 'quiet danger'));
        if (task.outputAttachmentID) actions.push(button(t('打开译文', 'Open Translation'), () => host.openAttachment(task.outputAttachmentID!), 'primary'));
        if (task.state === 'completed') {
            const savingNote = queue.isSavingNote(task.id);
            actions.push(button(
                savingNote ? t('正在保存…', 'Saving…') : task.noteID ? t('笔记已保存', 'Note Saved') : t('保存双语笔记', 'Save Bilingual Note'),
                () => queue.saveBilingualNote(task.id),
                '',
                savingNote || !!task.noteID,
            ));
        }
        if (['failed', 'completed', 'canceled'].includes(task.state)) {
            actions.push(button(t('删除', 'Delete'), () => queue.removeTask(task.id), 'quiet'));
        }
        const serviceLabel = task.settings.service === 'microsoft' ? t('微软翻译', 'Microsoft Translate') : task.settings.model;
        const outputLabel = task.settings.output === 'bilingual' ? t('双语 PDF', 'Bilingual PDF') : t('译文 PDF', 'Translated PDF');
        return h('article', {key: task.id, class: 'task', 'aria-label': task.title}, [
            h('div', {class: 'task-top'}, [h('div', {class: 'task-title'}, task.title), h('span', {class: 'badge'}, labels[task.state])]),
            h('div', {class: 'task-meta'}, `${languageLabel(task.settings.sourceLanguage)} → ${languageLabel(task.settings.targetLanguage)} · ${serviceLabel} · ${outputLabel}`),
            h('p', {class: 'muted'}, task.phase),
            task.total ? h('progress', {max: task.total, value: task.completed, 'aria-label': t(`${task.completed}/${task.total} 段`, `${task.completed}/${task.total} segments`)}) : null,
            ...(task.warnings ?? []).map((warning, index) => h('p', {key: `warn-${index}`, class: 'task-warning'}, warning)),
            task.error ? h('p', {class: 'task-error'}, task.error) : null,
            h('div', {class: 'actions'}, actions),
        ]);
    }

    const app = createApp({render() {
        void revision.value;
        const tasks = [...queue.tasks].reverse();
        const active = tasks.filter(task => ['running', 'queued', 'paused', 'failed'].includes(task.state)).length;
        const hasRunningOrQueued = tasks.some(task => task.state === 'running' || task.state === 'queued');
        const hasPaused = tasks.some(task => task.state === 'paused');
        const hasFailed = tasks.some(task => task.state === 'failed');
        const hasFinished = tasks.some(task => task.state === 'completed' || task.state === 'canceled');
        return h('main', {class: 'app'}, [
            h('header', {class: 'header'}, [
                h('div', [
                    h('h1', t('流畅阅读', 'FluentRead')),
                    h('p', {class: 'subtitle'}, t('Zotero · 论文翻译与双语笔记', 'Zotero · Paper Translation & Bilingual Notes')),
                ]),
                h('div', {class: 'row'}, [
                    h('button', {
                        type: 'button',
                        'aria-expanded': showSettings.value,
                        onClick: () => {
                            showSettings.value = !showSettings.value;
                            if (!showSettings.value) showApiKey.value = false;
                        },
                    }, t('翻译设置', 'Settings')),
                    button(busy.value ? t('正在加入…', 'Adding…') : t('翻译所选文献', 'Translate Selected'), () => requestEnqueue(), 'primary', busy.value),
                ]),
            ]),
            h('div', {class: 'toolbar'}, [
                selectField('sourceLanguage', t('原文', 'Source'), [{value: 'auto', label: t('自动检测', 'Auto Detect')}, ...translationLanguageOptions], true),
                selectField('targetLanguage', t('译文', 'Target'), translationLanguageOptions, true),
                selectField('output', t('输出', 'Output'), [
                    {value: 'bilingual', label: t('双语 PDF', 'Bilingual PDF')},
                    {value: 'translated', label: t('仅译文 PDF', 'Translation Only')},
                ], true),
            ]),
            h('p', {class: 'privacy'}, t(
                '在本地解析 PDF；点击翻译后，将待译文字和必要的翻译提示发送给所选服务。译文保存为新附件，原文和已有批注保留。',
                'PDFs are parsed locally. Only text to translate and prompt instructions are sent to your chosen service. Translations save as new attachments while preserving originals and annotations.',
            )),
            notice.value ? h('div', {class: ['notice', errorNotice.value ? 'error' : ''], role: errorNotice.value ? 'alert' : 'status'}, notice.value) : null,
            showSettings.value ? h('section', {class: 'panel'}, [h('h2', t('翻译设置', 'Translation Settings')), h('div', {class: 'settings'}, [
                h('div', {class: 'field'}, [selectField('service', t('翻译服务', 'Service'), [
                    {value: 'microsoft', label: t('微软翻译 · 无需密钥', 'Microsoft Translate · No Key')},
                    {value: 'compatible', label: t('自定义兼容模型', 'OpenAI-Compatible Model')},
                ])]),
                h('div', {class: 'field'}, [selectField('pdfPresentation', t('PDF 排版模式', 'PDF Layout Mode'), [
                    {value: 'layout', label: t('原版排版', 'Preserve Layout')},
                    {value: 'readable', label: t('流畅重排', 'Readable Reflow')},
                ])]),
                ...(settings.value.service === 'compatible' ? [
                    inputField('endpoint', t('模型服务地址', 'API Endpoint'), 'url', 'https://example.com/v1'),
                    inputField('model', t('模型名称', 'Model Name'), 'text', t('填写服务支持的模型', 'Enter supported model name')),
                    apiKeyField(),
                    h('div', {class: 'field'}, [selectField('thinkingEffort', t('思考深度', 'Thinking Effort'), [
                        {value: 'auto', label: t('自动', 'Auto')},
                        {value: 'off', label: t('关闭', 'Off')},
                        {value: 'low', label: t('低', 'Low')},
                        {value: 'medium', label: t('中', 'Medium')},
                        {value: 'high', label: t('高', 'High')},
                    ])]),
                ] : []),
                h('label', {class: 'check wide'}, [h('input', {type: 'checkbox', checked: settings.value.autoOpen,
                    onChange: (event: Event) => update('autoOpen', (event.target as HTMLInputElement).checked)}), t('完成后打开译文', 'Open translated PDF when finished')]),
                h('label', {class: 'field wide'}, [
                    h('span', t('学术术语 · 每行一条，格式：原文 = 译文（留空译文可保留原词）', 'Glossary · One per line: Source = Target (leave target empty to keep original)')),
                    h('textarea', {
                        rows: 3,
                        value: settings.value.glossary,
                        placeholder: t('large language model = 大语言模型', 'large language model = LLM'),
                        onInput: (event: Event) => update('glossary', (event.target as HTMLTextAreaElement).value),
                    }),
                ]),
                h('div', {class: 'wide row'}, [
                    button(t('保存设置', 'Save Settings'), async () => {
                        await saveSettings();
                        announce(t('设置已保存，新任务将使用这些设置', 'Settings saved; new tasks will use them'));
                    }, 'primary'),
                    button(
                        testingConnection.value ? t('正在测试…', 'Testing…') : t('测试连接', 'Test Connection'),
                        testConnection,
                        '',
                        testingConnection.value,
                    ),
                    h('span', {class: 'muted'}, t('已有任务保留开始时的语言、模型和术语设置。', 'Existing tasks keep the settings they started with.')),
                ]),
            ])]) : null,
            selection.value ? h('section', {class: 'panel'}, [
                h('div', {class: 'section-title'}, [
                    h('h2', t('划词翻译', 'Selection Translation')),
                    h('button', {
                        type: 'button',
                        class: 'quiet',
                        onClick: () => {
                            selectionController?.abort(); selectionGeneration++;
                            selection.value = null; selectionSource = undefined; selectionBusy.value = false;
                            clearCopiedState();
                        },
                    }, t('关闭', 'Close')),
                ]),
                h('blockquote', {class: 'selection-source'}, selection.value.text),
                selectionResult.value ? h('div', {class: 'selection-result', role: 'status'}, selectionResult.value) : null,
                h('div', {class: 'actions'}, [
                    button(selectionBusy.value ? t('正在翻译…', 'Translating…') : t('翻译选中文字', 'Translate Selection'), translateSelection, 'primary', selectionBusy.value || selectionSaving.value),
                    ...(selectionBusy.value ? [button(t('取消', 'Cancel'), async () => {selectionController?.abort();}, 'quiet')] : []),
                    ...(selectionResult.value ? [
                        button(selectionCopied.value ? t('已复制', 'Copied') : t('复制译文', 'Copy'), copySelectionResult),
                        button(
                            selectionSaved.value ? t('笔记已保存', 'Note Saved') : selectionSaving.value ? t('正在保存…', 'Saving…') : t('保存为双语笔记', 'Save Bilingual Note'),
                            saveSelection,
                            '',
                            selectionSaving.value || selectionSaved.value,
                        ),
                    ] : []),
                    button(t('查看原文', 'View Source'), () => host.openSource(selection.value!.attachmentID, selection.value!.page)),
                ]),
            ]) : null,
            h('section', {'aria-label': t('翻译任务', 'Translation Tasks')}, [
                h('div', {class: 'section-title'}, [
                    h('h2', active ? t(`翻译任务 · ${active} 项待处理`, `Translation Tasks · ${active} active`) : t('翻译任务', 'Translation Tasks')),
                    h('div', {class: 'row'}, [
                        hasRunningOrQueued ? button(t('全部暂停', 'Pause All'), () => queue.pauseAll(), 'quiet') : null,
                        hasPaused ? button(t('全部继续', 'Resume All'), () => queue.resumeAll(), 'quiet') : null,
                        hasFailed ? button(t('重试失败项', 'Retry Failed'), () => queue.retryFailed(), 'quiet') : null,
                        hasFinished ? button(t('清理已结束记录', 'Clear Finished'), () => queue.clearFinished(), 'quiet') : null,
                    ]),
                ]),
                tasks.length ? tasks.map(renderTask) : h('div', {class: 'empty'}, [
                    h('h2', t('从一篇论文开始', 'Start with a Paper')),
                    h('p', t('在 Zotero 中选中文献或 PDF，可一次选择多篇。', 'Select items or PDF attachments in Zotero; multiple items are supported.')),
                    button(t('翻译所选文献', 'Translate Selected'), () => requestEnqueue(), 'primary', busy.value),
                ]),
            ]),
            h('p', {class: 'footer'}, t(
                '已完成的段落会保存在本机，暂停或重启后可继续。纯扫描件需先添加 OCR 文字层；混合扫描页会保留原页；PDF 导出字体首次使用时按需下载。',
                'Completed segments are saved locally so you can pause or restart anytime. Full scans require OCR; mixed scanned pages are preserved as-is. PDF export fonts download on demand once.',
            )),
        ]);
    }});
    app.mount(mount);
    const closeSelect = () => {openSelect.value = undefined;};
    const onOutsidePointerDown = (event: PointerEvent) => {
        const key = openSelect.value?.key;
        if (!key) return;
        const dropdown = mount.ownerDocument.getElementById(`zotero-setting-${key}`)?.parentElement;
        if (!dropdown?.contains(event.target as Node)) closeSelect();
    };
    mount.ownerDocument.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('blur', closeSelect);
    const dispose = async () => {
        if (disposed) return;
        const hadPendingToolbarSave = toolbarSaveTimer !== undefined;
        clearToolbarSaveTimer();
        clearCopiedState();
        disposed = true;
        selectionController?.abort();
        connectionController?.abort();
        selectionGeneration++;
        mount.ownerDocument.removeEventListener('pointerdown', onOutsidePointerDown, true);
        window.removeEventListener('blur', closeSelect);
        unsubscribe();
        app.unmount();
        if (hadPendingToolbarSave) {
            const draft = {...settings.value};
            if (draft.endpoint.trim()) {
                try {
                    normalizeCompatibleEndpoint(draft.endpoint);
                } catch {
                    draft.endpoint = persistedSettings.endpoint;
                }
            }
            if (draft.service !== 'compatible' || (draft.endpoint.trim() && draft.model.trim() && !/[\u0000-\u001f]/u.test(draft.model))) {
                await host.saveSettings(normalizeSettings(draft)).catch(() => undefined);
            }
        }
        await queue.dispose();
    };
    ownWindow.FluentReadWorkspace = {receive, dispose};
    window.addEventListener('unload', () => {void dispose().catch(() => undefined);}, {once: true});
    const pendingItems = ownWindow.FluentReadWorkspacePending?.splice(0) || [];
    const lastPendingSelectionIndex = pendingItems.reduce((last, item, index) => (item.selection ? index : last), -1);
    if (initial.selection && initial.autoTranslate && lastPendingSelectionIndex < 0) void safe(translateSelection);
    const initialEnqueue = initial.initialSelection ? safe(() => requestEnqueue(initial.attachments)) : undefined;
    for (let index = 0; index < pendingItems.length; index++) {
        const pending = pendingItems[index];
        if (index === lastPendingSelectionIndex) receive(pending);
        else if (pending.initialSelection) receive({initialSelection: pending.initialSelection, attachments: pending.attachments});
    }
    if (initialEnqueue) await initialEnqueue;
}
