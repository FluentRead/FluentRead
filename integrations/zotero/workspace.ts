/**
 * @file integrations/zotero/workspace.ts
 * 文件职责：以 FluentRead PopupApp / DESIGN.md 统一视觉与交互逻辑构建轻量 Zotero 工作台，挂载后台共享 LiveQueueBridge（不重复打包 PDF.js / pdf-lib 引擎）。
 * 主要内容：内联注入最新编译样式杜绝缓存陈旧；主视图提供 Hero（语言/服务/输出/按任务页码范围）、3 枚翡翠状态点阅读辅助快捷卡与任务队列；设置子视图提供 3 分组 24 项服务、学术翻译优化（风格/并发/篇章术语/自定义提示词）、PDF 排版与导出质量预设及带领域预设的学术术语表。
 * 模块边界：通过 window.arguments 注入宿主端口与共享 LiveQueueBridge（测试可注入轻量 ZoteroEngine）；关闭窗口绝不中止后台翻译。
 */
import {createApp, h, nextTick, ref, type VNode} from 'vue';
import {translationLanguageOptions} from '../../src/core/language/catalog';
import {alignBilingualSentences} from '../../src/core/translation/sentenceAlignment';
import {INFORMATION_HIGHLIGHT_PALETTES} from '../../src/features/information-highlight/domain/public';
import {getErrorMessage, installZoteroRuntimeCompat, isAbortError, resolveZoteroLocale, zoteroText} from './compat';
import type {
    AttachmentRef,
    AttachmentSource,
    LiveQueueBridge,
    ReadingHighlightColor,
    TaskSettings,
    TranslationSettings,
    TranslationTask,
    ZoteroEngine,
    ZoteroHost,
    ZoteroServiceId,
} from './contracts';
import {ICON_SPECS, type ZoteroIconName} from './icons';
import {escapeNoteHtml, taskSettings, ZoteroTaskQueue} from './queue';
import {computeInfoHighlightRuns} from './readingAssist';
import {
    formatServiceDisplayName,
    getZoteroServiceDefinition,
    serviceIsAi,
    serviceSupportsApiKey,
    ZOTERO_SERVICE_GROUPS,
    ZOTERO_SERVICES,
} from './serviceCatalog';
import {
    applyServiceSelection,
    GLOSSARY_DOMAIN_PRESETS,
    mergeGlossaryPreset,
    normalizePdfPageRange,
    normalizeServiceEndpoint,
    normalizeSettings,
    validatePageRangeInput,
} from './settings';
import {parseZoteroGlossary, testZoteroTranslationConnection} from './translation';
import workspaceInlineCss from './workspace.css?inline';

installZoteroRuntimeCompat();

interface SelectionRequest {attachmentID: number; text: string; page?: number}
interface WorkspaceOptions {
    host: ZoteroHost;
    bridge?: LiveQueueBridge;
    engine?: ZoteroEngine;
    locale?: string;
    initialSelection?: unknown;
    attachments?: AttachmentRef[];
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
    } catch { /* fallback below */ }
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

const HIGHLIGHT_COLORS: readonly ReadingHighlightColor[] = ['rose', 'amber', 'mint', 'blue', 'violet', 'slate'];

function renderVueIcon(name: ZoteroIconName, size = 15, className = 'fr-icon'): VNode {
    return h(
        'svg',
        {
            viewBox: '0 0 24 24',
            width: size,
            height: size,
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.85',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'aria-hidden': 'true',
            class: className,
        },
        ICON_SPECS[name].map((part, index) => h(part.tag, {key: index, ...part.attrs})),
    );
}

function injectLiveWorkspaceStyles(doc: Document): void {
    const id = 'fluentread-workspace-live-css';
    if (doc.getElementById(id) || typeof workspaceInlineCss !== 'string' || !workspaceInlineCss) return;
    const style = doc.createElement('style');
    style.id = id;
    style.textContent = workspaceInlineCss;
    (doc.head ?? doc.documentElement)?.appendChild(style);
}

async function startWorkspace(initial: WorkspaceOptions, mount: HTMLElement): Promise<void> {
    injectLiveWorkspaceStyles(mount.ownerDocument);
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

    const ownsQueue = !initial.bridge && Boolean(initial.engine);
    const engineReady = Boolean(initial.bridge || initial.engine);
    let localEngine: ZoteroEngine | undefined;
    let localQueue: ZoteroTaskQueue | undefined;
    let queueBridge: LiveQueueBridge;

    if (initial.bridge) {
        queueBridge = initial.bridge;
    } else if (initial.engine) {
        localEngine = initial.engine;
        localQueue = new ZoteroTaskQueue(host, localEngine, () => ({...persistedSettings}));
        queueBridge = {
            get tasks() {return localQueue!.tasks;},
            subscribe: listener => localQueue!.subscribe(listener),
            enqueue: (attachments, override) => {
                const pageRange = normalizePdfPageRange(override?.pageRange);
                const effective = override
                    ? {
                        ...normalizeSettings({...persistedSettings, ...override}),
                        ...(pageRange ? {pageRange} : {}),
                    }
                    : {...persistedSettings};
                return localQueue!.enqueue(attachments, effective);
            },
            pause: id => localQueue!.pause(id),
            pauseAll: () => localQueue!.pauseAll(),
            resume: id => localQueue!.resume(id),
            resumeAll: () => localQueue!.resumeAll(),
            retryFailed: () => localQueue!.retryFailed(),
            retryWithCurrentSettings: id => localQueue!.retryWithCurrentSettings(id),
            cancel: id => localQueue!.cancel(id),
            removeTask: id => localQueue!.removeTask(id),
            clearFinished: () => localQueue!.clearFinished(),
            saveBilingualNote: id => localQueue!.saveBilingualNote(id),
            isSavingNote: id => localQueue!.isSavingNote(id),
            getTaskForAttachment: id => localQueue!.getTaskForAttachment(id),
            translateSelection: (text, signal) => localEngine!.selection(text, {...persistedSettings}, signal ?? new AbortController().signal),
        };
    } else {
        const unavailable = () => Promise.reject(new Error(t(
            '后台翻译引擎尚未就绪，请稍后重试或重新打开面板',
            'Background translation engine is not ready; please reopen this panel shortly',
        )));
        queueBridge = {
            get tasks() {return [];},
            subscribe: () => () => {},
            enqueue: unavailable,
            pause: async () => {},
            pauseAll: async () => 0,
            resume: async () => {},
            resumeAll: async () => 0,
            retryFailed: async () => 0,
            retryWithCurrentSettings: async () => false,
            cancel: async () => {},
            removeTask: async () => false,
            clearFinished: async () => {},
            saveBilingualNote: async () => {},
            isSavingNote: () => false,
            getTaskForAttachment: () => undefined,
        };
    }

    const revision = ref(0);
    const openSelect = ref<{key: keyof TranslationSettings; index: number; alignEnd?: boolean; keyboard?: boolean}>();
    const pointerFocusKey = ref<keyof TranslationSettings | undefined>(undefined);
    const notice = ref(''); const errorNotice = ref(false); const showSettings = ref(false);
    const showApiKey = ref(false);
    const showCustomEndpoint = ref(Boolean(settings.value.endpoint));
    const showCustomPrompt = ref(Boolean(settings.value.customPrompt));
    const pageRangeInput = ref('');
    const pageRangeError = ref('');
    const testingConnection = ref(false);
    const glossarySaved = ref(false);
    const busy = ref(false);
    const selection = ref<SelectionRequest | null>(initial.selection || null);
    const selectionResult = ref(''); const selectionBusy = ref(false);
    const selectionSaving = ref(false); const selectionSaved = ref(false);
    const selectionCopied = ref(false);
    const hoveredPairIndex = ref<number | null>(null);
    const draftServiceKeys = new Map<ZoteroServiceId, string>();
    let serviceSwitchGeneration = 0;
    let suppressReopenKey: keyof TranslationSettings | undefined;
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    let glossarySavedTimer: ReturnType<typeof setTimeout> | undefined;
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

    const clearNoticeTimer = () => {
        clearTimeout(noticeTimer);
        noticeTimer = undefined;
    };
    const clearGlossarySavedTimer = () => {
        clearTimeout(glossarySavedTimer);
        glossarySavedTimer = undefined;
    };
    const announce = (message: string, error = false, persistent = false) => {
        clearNoticeTimer();
        notice.value = message;
        errorNotice.value = error;
        if (message && !error && !persistent && !disposed) {
            noticeTimer = setTimeout(() => {
                noticeTimer = undefined;
                if (!disposed && notice.value === message && !errorNotice.value) {
                    notice.value = '';
                }
            }, 2500);
        }
    };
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
            const hidden = t('[已隐藏]', '[hidden]');
            if (settings.value.apiKey) message = message.replaceAll(settings.value.apiKey, hidden);
            for (const key of draftServiceKeys.values()) {
                if (key) message = message.replaceAll(key, hidden);
            }
            announce(message.slice(0, 600), true);
        }
    };

    const validateServiceDraft = (draft: TranslationSettings) => {
        const def = getZoteroServiceDefinition(draft.service);
        if (def.requiresEndpoint && !draft.endpoint.trim()) {
            throw new Error(t('请填写有效的翻译接口地址', 'Please enter a valid API endpoint'));
        }
        if (def.supportsCustomEndpoint && draft.endpoint.trim()) {
            normalizeServiceEndpoint(draft.service, draft.endpoint);
        }
        if (def.supportsModel) {
            const effectiveModel = draft.model.trim() || def.defaultModel;
            if (!effectiveModel || /[\u0000-\u001f]/u.test(effectiveModel)) {
                throw new Error(t('请填写有效的模型名称', 'Please enter a valid model name'));
            }
        }
        if (def.requiresApiKey && !draft.apiKey.trim()) {
            throw new Error(t('请先填写该服务的 API 密钥', 'Please enter an API key for this service'));
        }
    };

    const saveSettings = async (draft = {...settings.value}): Promise<TranslationSettings> => {
        clearToolbarSaveTimer();
        validateServiceDraft(draft);
        parseZoteroGlossary(draft.glossary);
        const snapshot = normalizeSettings(draft);
        if ((Object.keys(draft) as Array<keyof TranslationSettings>).every(key => settings.value[key] === draft[key])) {
            settings.value = {...snapshot};
        }
        if (serviceSupportsApiKey(snapshot.service)) {
            draftServiceKeys.set(snapshot.service, snapshot.apiKey);
        }
        const saving = settingsWrites.catch(() => undefined).then(async () => {
            await host.saveSettings(snapshot);
            persistedSettings = {...snapshot};
        });
        settingsWrites = saving; await saving;
        return snapshot;
    };

    const buildSafeAutoPersistDraft = (draft: TranslationSettings): TranslationSettings | undefined => {
        const safeDraft = {...draft};
        try {
            validateServiceDraft(safeDraft);
        } catch {
            safeDraft.service = persistedSettings.service;
            safeDraft.endpoint = persistedSettings.endpoint;
            safeDraft.model = persistedSettings.model;
            safeDraft.apiKey = persistedSettings.apiKey;
            safeDraft.thinkingEffort = persistedSettings.thinkingEffort;
        }
        try {
            parseZoteroGlossary(safeDraft.glossary);
        } catch {
            safeDraft.glossary = persistedSettings.glossary;
        }
        try {
            validateServiceDraft(safeDraft);
        } catch {
            return undefined;
        }
        return safeDraft;
    };

    const scheduleToolbarPersist = () => {
        clearToolbarSaveTimer();
        if (disposed) return;
        toolbarSaveTimer = setTimeout(() => {
            toolbarSaveTimer = undefined;
            if (disposed) return;
            const draft = buildSafeAutoPersistDraft({...settings.value});
            if (!draft) return;
            void saveSettings(draft).catch(() => undefined);
        }, 400);
    };

    const saveGlossary = async () => {
        const rawGlossary = settings.value.glossary;
        parseZoteroGlossary(rawGlossary);
        const merged = normalizeSettings({...persistedSettings, glossary: rawGlossary});
        const saving = settingsWrites.catch(() => undefined).then(async () => {
            await host.saveSettings(merged);
            persistedSettings = {...merged};
        });
        settingsWrites = saving;
        await saving;
        if (!disposed && settings.value.glossary === rawGlossary) {
            settings.value.glossary = merged.glossary;
        }
        glossarySaved.value = true;
        clearGlossarySavedTimer();
        glossarySavedTimer = setTimeout(() => {
            glossarySavedTimer = undefined;
            glossarySaved.value = false;
        }, 2500);
    };

    const enqueue = async (attachments?: AttachmentRef[], draft = {...settings.value}) => {
        if (busy.value || disposed) return;
        const pageCheck = validatePageRangeInput(pageRangeInput.value);
        if (!pageCheck.ok) {
            pageRangeError.value = t(
                pageCheck.error,
                'Use page range format like 1-5 or 3 (start <= end)',
            );
            return;
        }
        pageRangeError.value = '';
        const rangeOverride = pageCheck.range;
        busy.value = true;
        try {
            const [selected, snapshot] = await Promise.all([
                attachments ?? host.selectedAttachments(), saveSettings(draft),
            ]);
            if (disposed) return;
            const count = await queueBridge.enqueue(
                selected,
                rangeOverride ? {...snapshot, pageRange: rangeOverride} : snapshot,
            );
            if (count) {
                showSettings.value = false;
                const rangeNote = rangeOverride
                    ? (rangeOverride.start === rangeOverride.end
                        ? t(`（第 ${rangeOverride.start} 页）`, ` (p. ${rangeOverride.start})`)
                        : t(`（第 ${rangeOverride.start}–${rangeOverride.end} 页）`, ` (pp. ${rangeOverride.start}–${rangeOverride.end})`))
                    : '';
                announce(t(`已加入 ${count} 个 PDF${rangeNote}，将按顺序翻译`, `Queued ${count} PDF(s)${rangeNote} for sequential translation`));
            }
        } finally {busy.value = false;}
    };

    const applyGlossaryPreset = async (presetId: string, presetLabel: string) => {
        const res = mergeGlossaryPreset(settings.value.glossary, presetId);
        if (res.added === 0) {
            announce(t(`「${presetLabel}」预设术语已全部存在`, `All "${presetLabel}" terms are already in glossary`));
            return;
        }
        settings.value.glossary = res.glossary;
        await saveGlossary();
        announce(t(`已追加 ${res.added} 条「${presetLabel}」术语`, `Added ${res.added} "${presetLabel}" terms`));
    };

    const update = (key: keyof TranslationSettings, value: string | number | boolean, autoPersist = false) => {
        const nextValue = key === 'concurrency' && typeof value === 'string' && value !== 'auto'
            ? Number(value)
            : value;
        Object.assign(settings.value, {[key]: nextValue});
        if (key === 'apiKey' && typeof nextValue === 'string' && serviceSupportsApiKey(settings.value.service)) {
            draftServiceKeys.set(settings.value.service, nextValue);
        }
        if (key === 'glossary') {
            clearGlossarySavedTimer();
            glossarySaved.value = false;
        }
        if (autoPersist) scheduleToolbarPersist();
    };

    const selectService = (nextService: ZoteroServiceId) => {
        if (settings.value.service === nextService) return;
        if (serviceSupportsApiKey(settings.value.service)) {
            draftServiceKeys.set(settings.value.service, settings.value.apiKey);
        }
        const generation = ++serviceSwitchGeneration;
        const cachedKey = draftServiceKeys.get(nextService) ?? '';
        const nextState = applyServiceSelection(settings.value, nextService, cachedKey);
        settings.value = nextState;
        showApiKey.value = false;
        showCustomEndpoint.value = Boolean(nextState.endpoint);
        if (serviceSupportsApiKey(nextService) && !draftServiceKeys.has(nextService) && host.loadServiceKey) {
            void host.loadServiceKey(nextService, nextState.endpoint || undefined)
                .then(savedKey => {
                    if (disposed || generation !== serviceSwitchGeneration || settings.value.service !== nextService) return;
                    if (!settings.value.apiKey && savedKey) {
                        settings.value.apiKey = savedKey;
                        draftServiceKeys.set(nextService, savedKey);
                    }
                })
                .catch(() => undefined);
        }
    };

    const requestEnqueue = (attachments?: AttachmentRef[]) => {
        const draft = {...settings.value};
        const next = enqueueRequests.catch(() => undefined).then(() => enqueue(attachments, draft));
        enqueueRequests = next; return next;
    };

    const testConnection = async () => {
        if (testingConnection.value || disposed) return;
        const draft = {...settings.value};
        validateServiceDraft(draft);
        parseZoteroGlossary(draft.glossary);
        connectionController?.abort();
        const controller = connectionController = new AbortController();
        testingConnection.value = true;
        announce(t('正在测试翻译服务连接…', 'Testing translation service connection…'), false, true);
        try {
            let sample: string;
            if (queueBridge.testConnection) {
                const res = await queueBridge.testConnection(draft, controller.signal);
                if (!res.ok) throw new Error(res.error || t('连接测试失败', 'Connection test failed'));
                sample = res.sample || t('正常', 'OK');
            } else {
                sample = await testZoteroTranslationConnection(draft, {}, controller.signal);
            }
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
        selectionSource = undefined; hoveredPairIndex.value = null;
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
                source.bytes = new Uint8Array();
            }
            controller.signal.throwIfAborted();
            if (!disposed && generation === selectionGeneration) {
                selectionSource = source;
                selectionSettings = taskSettings(snapshot);
            }
            const translated = localEngine
                ? await localEngine.selection(text, snapshot, controller.signal)
                : queueBridge.translateSelection
                    ? await queueBridge.translateSelection(text, controller.signal)
                    : '';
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
            const task: TranslationTask = {
                id: selectionSaveID,
                attachmentID: source.id, libraryID: source.libraryID, attachmentKey: source.key, title: source.title,
                fingerprint: source.fingerprint || undefined, state: 'completed', phase: t('划词翻译', 'Selection translation'),
                createdAt: now, updatedAt: now, settings: selectionSettings, translations: [translated], completed: 1, total: 1,
            };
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
            selectionSource = undefined; hoveredPairIndex.value = null;
            showSettings.value = false;
            clearCopiedState();
            if (next.autoTranslate) void safe(translateSelection);
        }
        if (next.initialSelection) void safe(() => requestEnqueue(next.attachments));
    };

    const unsubscribe = queueBridge.subscribe(() => revision.value++);
    const unsubscribeHostSettings = host.subscribeSettings?.(next => {
        if (disposed) return;
        persistedSettings = normalizeSettings(next);
        settings.value = {...persistedSettings};
    });
    if (localQueue) {
        await localQueue.initialize();
        if (windowClosed || ownWindow.closed) {
            unsubscribe();
            unsubscribeHostSettings?.();
            await localQueue.dispose();
            return;
        }
    }

    interface SelectOptionItem {
        value: string;
        label: string;
        group?: string;
        badge?: string;
    }

    function selectField(
        key: keyof TranslationSettings,
        title: string,
        values: SelectOptionItem[],
        autoPersist = false,
        onSelectOverride?: (value: string) => void,
    ) {
        const currentValue = String(settings.value[key] ?? '');
        const selected = values.findIndex(option => option.value === currentValue);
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
            suppressReopenKey = undefined;
            const nextVal = values[index].value;
            if (onSelectOverride) onSelectOverride(nextVal);
            else update(key, nextVal, autoPersist);
            close();
        };
        const move = (index: number, keyboard = true) => {
            let alignEnd = openState?.alignEnd ?? false;
            if (!isOpen) {
                const control = mount.ownerDocument.getElementById(controlId);
                const rect = control?.getBoundingClientRect?.();
                const viewportWidth = ownWindow.innerWidth || 0;
                alignEnd = Boolean(rect && viewportWidth > 0 && rect.left > viewportWidth * 0.52);
            }
            openSelect.value = {key, index, alignEnd, keyboard};
            void nextTick(() => {
                if (openSelect.value?.key === key && openSelect.value.index === index) {
                    mount.ownerDocument.getElementById(optionId(index))?.scrollIntoView?.({block: 'nearest'});
                }
            });
        };
        const onKeydown = (event: KeyboardEvent) => {
            if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
            pointerFocusKey.value = undefined;
            suppressReopenKey = undefined;
            switch (event.key) {
                case 'ArrowDown':
                case 'ArrowUp': {
                    event.preventDefault();
                    const index = isOpen ? active + (event.key === 'ArrowDown' ? 1 : -1) : selected;
                    move(Math.max(0, Math.min(values.length - 1, index)), true);
                    return;
                }
                case 'Home':
                case 'End':
                    event.preventDefault();
                    move(event.key === 'Home' ? 0 : values.length - 1, true);
                    return;
                case 'Enter':
                case ' ':
                    event.preventDefault();
                    if (isOpen) choose(active);
                    else move(Math.max(0, selected), true);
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
            const startsWith = (option: SelectOptionItem) =>
                option.label.toLocaleLowerCase().startsWith(prefix) || option.value.toLocaleLowerCase().startsWith(prefix);
            const afterActive = values.findIndex((option, index) => index > (active ?? selected) && startsWith(option));
            const match = afterActive >= 0 ? afterActive : values.findIndex(startsWith);
            if (match >= 0) {
                event.preventDefault();
                move(match, true);
            }
        };
        const menuChildren: VNode[] = [];
        let lastGroup: string | undefined;
        values.forEach((option, index) => {
            if (option.group && option.group !== lastGroup) {
                lastGroup = option.group;
                menuChildren.push(h('li', {
                    key: `group-${option.group}`,
                    class: 'dropdown-group-label',
                    role: 'presentation',
                }, option.group));
            }
            menuChildren.push(h('li', {
                id: optionId(index),
                key: option.value,
                role: 'option',
                'aria-selected': index === selected,
                class: {
                    active: index === selected,
                    focused: Boolean(openState?.keyboard) && index === active,
                    'has-badge': Boolean(option.badge),
                },
                onClick: () => choose(index),
            }, option.badge
                ? [
                    h('span', {class: 'dropdown-option-label'}, option.label),
                    h('span', {class: 'dropdown-option-badge'}, option.badge),
                ]
                : option.label));
        });
        return h('div', {class: 'dropdown-field'}, [
            h('label', {
                for: controlId,
                onMousedown: (event: MouseEvent) => {
                    if (isOpen) {
                        event.preventDefault();
                        pointerFocusKey.value = key;
                        suppressReopenKey = key;
                    }
                },
            }, title),
            h('div', {class: 'dropdown'}, [
                h('button', {
                    id: controlId,
                    type: 'button',
                    class: ['dropdown-toggle', pointerFocusKey.value === key ? 'is-pointer-focus' : ''],
                    role: 'combobox',
                    'aria-expanded': isOpen,
                    'aria-controls': isOpen ? listId : undefined,
                    'aria-activedescendant': isOpen ? optionId(active) : undefined,
                    onMousedown: (event: MouseEvent) => {
                        event.preventDefault();
                        pointerFocusKey.value = key;
                        suppressReopenKey = isOpen ? key : undefined;
                    },
                    onBlur: () => {
                        if (pointerFocusKey.value === key) pointerFocusKey.value = undefined;
                        close();
                    },
                    onKeydown,
                    onClick: (event: MouseEvent) => {
                        const viaMouse = event.detail !== 0 || pointerFocusKey.value === key;
                        if (viaMouse) pointerFocusKey.value = key;
                        else pointerFocusKey.value = undefined;
                        const shouldClose = isOpen || suppressReopenKey === key;
                        suppressReopenKey = undefined;
                        if (shouldClose) {
                            close();
                            return;
                        }
                        (event.currentTarget as HTMLButtonElement).focus?.({preventScroll: true});
                        move(Math.max(0, selected), !viaMouse);
                    },
                }, [
                    h('span', {class: 'dropdown-label'}, values[selected]?.label ?? currentValue),
                    h('span', {class: 'dropdown-caret', 'aria-hidden': 'true'}, '▾'),
                ]),
                isOpen ? h('ul', {
                    id: listId,
                    class: ['dropdown-menu', openState?.alignEnd ? 'align-end' : '', lastGroup ? 'is-grouped' : ''],
                    role: 'listbox',
                    'aria-label': title,
                    onMousedown: (event: MouseEvent) => event.preventDefault(),
                }, menuChildren) : null,
            ]),
        ]);
    }

    const button = (text: string, operation: () => Promise<unknown>, className = '', disabled = false, icon?: ZoteroIconName) =>
        h('button', {
            type: 'button',
            class: className,
            disabled,
            title: text,
            onClick: () => void safe(operation),
        }, icon ? [renderVueIcon(icon, 14), text] : text);

    const inputField = (key: keyof TranslationSettings, title: string, type = 'text', placeholder = '') => h('label', {class: 'field'}, [
        h('span', title), h('input', {
            type, value: settings.value[key], placeholder, autocomplete: 'off', spellcheck: false,
            onInput: (event: Event) => update(key, (event.target as HTMLInputElement).value),
        }),
    ]);

    const switchRow = (
        title: string,
        desc: string,
        checked: boolean,
        onToggle: (next: boolean) => void,
    ) => h('label', {class: 'switch-row'}, [
        h('span', {class: 'switch-copy'}, [
            h('strong', title),
            desc ? h('small', desc) : null,
        ]),
        h('span', {class: 'fr-switch'}, [
            h('input', {
                type: 'checkbox',
                checked,
                onChange: (event: Event) => onToggle((event.target as HTMLInputElement).checked),
            }),
            h('span', {class: 'fr-switch-track', 'aria-hidden': 'true'}, [
                h('span', {class: 'fr-switch-thumb'}),
            ]),
        ]),
    ]);

    const apiKeyField = (optional = false) => h('label', {class: 'field wide'}, [
        h('span', optional
            ? t('API 密钥（可选，仅保存在本机）', 'API Key (optional, stored locally)')
            : t('API 密钥（仅保存在本机）', 'API Key (stored locally only)')),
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
                class: 'input-toggle',
                'aria-pressed': showApiKey.value,
                title: showApiKey.value ? t('隐藏', 'Hide') : t('显示', 'Show'),
                onClick: (event: MouseEvent) => {
                    event.preventDefault();
                    event.stopPropagation();
                    showApiKey.value = !showApiKey.value;
                },
            }, showApiKey.value ? t('隐藏', 'Hide') : t('显示', 'Show')),
        ]),
    ]);

    function renderInfoText(text: string): Array<string | VNode> {
        if (!settings.value.informationHighlight || !text.trim()) return [text];
        const runs = computeInfoHighlightRuns(text, {
            informationHighlightDensity: settings.value.informationHighlightDensity ?? 'medium',
            informationHighlightColor: settings.value.informationHighlightColor ?? 'rose',
            informationHighlightStyle: settings.value.informationHighlightStyle ?? 'heatmap',
            dark: Boolean(ownWindow.matchMedia?.('(prefers-color-scheme: dark)')?.matches),
        });
        return runs.map((run, idx) => {
            if (!run.highlight) return run.text;
            const style = run.highlight.style === 'underline'
                ? {
                    background: 'transparent', color: 'inherit',
                    textDecoration: 'underline', textDecorationThickness: '2px',
                    textUnderlineOffset: '2px',
                    textDecorationColor: `rgb(${run.highlight.rgb} / ${run.highlight.opacity})`,
                }
                : {
                    background: `rgb(${run.highlight.rgb} / ${run.highlight.opacity})`,
                    color: 'inherit', borderRadius: '3px', padding: '0 1px',
                };
            return h('mark', {key: idx, style}, run.text);
        });
    }

    function renderAlignedText(text: string, spans: Array<{start: number; end: number}>): Array<string | VNode> {
        if (!spans.length) return renderInfoText(text);
        const nodes: Array<string | VNode> = [];
        let cursor = 0;
        spans.forEach((span, index) => {
            if (span.start > cursor) nodes.push(text.slice(cursor, span.start));
            nodes.push(h('span', {
                key: index,
                class: ['bi-sent', hoveredPairIndex.value === index ? 'is-pair-active' : ''],
                onPointerenter: () => {hoveredPairIndex.value = index;},
                onPointerleave: () => {if (hoveredPairIndex.value === index) hoveredPairIndex.value = null;},
            }, renderInfoText(text.slice(span.start, span.end))));
            cursor = span.end;
        });
        if (cursor < text.length) nodes.push(text.slice(cursor));
        return nodes;
    }

    function renderTask(task: TranslationTask) {
        const actions: VNode[] = [];
        const trailingActions: VNode[] = [];
        if (task.outputAttachmentID) {
            actions.push(button(t('打开译文', 'Open Translation'), () => host.openAttachment(task.outputAttachmentID!), 'primary task-primary-pill', false, 'bilingual'));
        }
        if (task.state === 'paused' || task.state === 'failed') {
            actions.push(button(
                task.state === 'failed' ? t('重试', 'Retry') : t('继续', 'Resume'),
                () => queueBridge.resume(task.id),
                'primary task-primary-pill',
                false,
                task.state === 'failed' ? 'retry' : 'play',
            ));
        }
        if (task.state === 'queued' || task.state === 'running') {
            actions.push(button(t('暂停', 'Pause'), () => queueBridge.pause(task.id), 'task-secondary-btn', false, 'pause'));
        }
        if (task.state === 'completed') {
            const savingNote = queueBridge.isSavingNote(task.id);
            actions.push(button(
                savingNote ? t('正在保存…', 'Saving…') : task.noteID ? t('笔记已保存', 'Note Saved') : t('保存双语笔记', 'Save Bilingual Note'),
                () => queueBridge.saveBilingualNote(task.id),
                'task-secondary-btn',
                savingNote || !!task.noteID,
                task.noteID ? 'check' : 'note',
            ));
        }
        if (task.state === 'failed' && (task.settings.endpoint !== persistedSettings.endpoint
            || task.settings.service !== persistedSettings.service || task.settings.model !== persistedSettings.model)) {
            actions.push(button(
                t('用当前设置重试', 'Retry with Current Settings'),
                () => queueBridge.retryWithCurrentSettings(task.id),
                'task-secondary-btn',
                false,
                'retry',
            ));
        }
        actions.push(button(t('原文', 'Source'), () => host.openSource(task.attachmentID), 'task-secondary-btn', false, 'source'));
        if (!['completed', 'canceled'].includes(task.state)) {
            trailingActions.push(button(t('取消', 'Cancel'), () => queueBridge.cancel(task.id), 'quiet danger', false, 'cancel'));
        }
        if (['failed', 'completed', 'canceled'].includes(task.state)) {
            trailingActions.push(button(t('删除', 'Delete'), () => queueBridge.removeTask(task.id), 'quiet', false, 'trash'));
        }
        const serviceLabel = formatServiceDisplayName(task.settings, rawLocale, {includeModel: true, compact: true});
        const outputLabel = task.settings.output === 'bilingual' ? t('双语 PDF', 'Bilingual PDF') : t('译文 PDF', 'Translated PDF');
        const rangeLabel = task.settings.pageRange
            ? (task.settings.pageRange.start === task.settings.pageRange.end
                ? t(` · 第 ${task.settings.pageRange.start} 页`, ` · p. ${task.settings.pageRange.start}`)
                : t(` · 第 ${task.settings.pageRange.start}–${task.settings.pageRange.end} 页`, ` · pp. ${task.settings.pageRange.start}–${task.settings.pageRange.end}`))
            : '';
        const pct = task.total > 0 ? Math.min(task.state === 'running' ? 99 : 100, Math.round((task.completed / task.total) * 100)) : 0;
        const fillPct = task.state === 'completed' ? 100 : Math.max(0, pct);
        const badgeText = task.state === 'running' && task.total > 0 ? `${labels[task.state]} ${pct}%` : labels[task.state];
        const badgeClass = ['badge', task.state === 'running' ? 'is-running' : task.state === 'completed' ? 'is-completed' : task.state === 'failed' ? 'is-failed' : ''];
        return h('article', {key: task.id, class: 'task', 'aria-label': task.title}, [
            h('div', {class: 'task-top'}, [
                h('div', {class: 'task-title'}, task.title),
                h('span', {class: badgeClass}, badgeText),
            ]),
            h('div', {class: 'task-meta'}, [
                h('span', `${languageLabel(task.settings.sourceLanguage)} → ${languageLabel(task.settings.targetLanguage)} · ${serviceLabel} · ${outputLabel}${rangeLabel}`),
                h('span', task.phase),
            ]),
            task.total ? h('div', {
                class: 'task-progress',
                role: 'progressbar',
                'aria-valuemin': 0,
                'aria-valuemax': task.total,
                'aria-valuenow': task.completed,
                'aria-label': t(`${task.completed}/${task.total} 段`, `${task.completed}/${task.total} segments`),
            }, [
                h('span', {
                    class: ['task-progress-fill', `is-${task.state}`],
                    style: {width: `${fillPct}%`},
                }),
            ]) : null,
            ...(task.warnings ?? []).map((warning, index) => h('p', {key: `warn-${index}`, class: 'task-warning'}, warning)),
            task.error ? h('p', {class: 'task-error'}, task.error) : null,
            h('div', {class: 'actions task-actions'}, [
                ...actions,
                ...(trailingActions.length ? [h('div', {class: 'task-actions-end'}, trailingActions)] : []),
            ]),
        ]);
    }

    const app = createApp({render() {
        void revision.value;
        const tasks = [...queueBridge.tasks].reverse();
        const active = tasks.filter(task => ['running', 'queued', 'paused', 'failed'].includes(task.state)).length;
        const hasRunningOrQueued = tasks.some(task => task.state === 'running' || task.state === 'queued');
        const hasPaused = tasks.some(task => task.state === 'paused');
        const hasFailed = tasks.some(task => task.state === 'failed');
        const hasFinished = tasks.some(task => task.state === 'completed' || task.state === 'canceled');

        const pairs = selection.value && selectionResult.value && Boolean(settings.value.hoverSentenceHighlight)
            ? alignBilingualSentences(selection.value.text, selectionResult.value)
            : [];

        const currentServiceSummary = formatServiceDisplayName(settings.value, rawLocale, {includeModel: true, compact: true});
        const activeServiceDef = getZoteroServiceDefinition(settings.value.service);
        const isAiService = serviceIsAi(settings.value.service);
        const suggestedModels = Array.from(new Set(activeServiceDef.suggestedModels.filter(Boolean)));
        const showDirectEndpoint = activeServiceDef.requiresEndpoint || activeServiceDef.id === 'deeplx' || activeServiceDef.id === 'ollama';
        const showCollapsibleProxy = activeServiceDef.supportsCustomEndpoint && !showDirectEndpoint;
        const groupLabelMap = new Map(ZOTERO_SERVICE_GROUPS.map(g => [g.id, uiLocale === 'en' ? g.labelEn : g.labelZh]));
        const serviceOptions: SelectOptionItem[] = ZOTERO_SERVICES.map(def => ({
            value: def.id,
            label: uiLocale === 'en' ? def.labelEn : def.labelZh,
            group: groupLabelMap.get(def.group),
            badge: uiLocale === 'en' ? def.badgeEn : def.badgeZh,
        }));

        const glossaryCount = (() => {
            try {return parseZoteroGlossary(settings.value.glossary).length;} catch {return -1;}
        })();
        const glossaryDirty = settings.value.glossary !== persistedSettings.glossary;

        return h('main', {class: 'app'}, [
            // 顶部栏：主视图展示官方品牌 + 设置入口；设置视图切换为清晰返回导航，杜绝误导按钮
            showSettings.value
                ? h('header', {class: 'header is-settings-header'}, [
                    h('button', {
                        type: 'button',
                        class: 'back-btn',
                        'aria-label': t('返回主视图', 'Back to workspace'),
                        title: t('返回', 'Back'),
                        onClick: () => {
                            showSettings.value = false;
                            showApiKey.value = false;
                            openSelect.value = undefined;
                        },
                    }, t('← 返回', '← Back')),
                    h('h1', {class: 'settings-header-title'}, t('翻译设置', 'Settings')),
                    h('span', {class: 'header-spacer', 'aria-hidden': 'true'}),
                ])
                : h('header', {class: 'header'}, [
                    h('div', {class: 'brand'}, [
                        h('span', {class: 'brand-logo', 'aria-hidden': 'true'}),
                        h('div', {class: 'brand-copy'}, [
                            h('h1', t('流畅阅读', 'FluentRead')),
                            h('span', {class: 'brand-sub'}, active
                                ? t(`Zotero · ${active} 项进行中`, `Zotero · ${active} active`)
                                : 'Zotero'),
                        ]),
                    ]),
                    h('div', {class: 'header-actions'}, [
                        h('button', {
                            type: 'button',
                            class: 'settings-btn',
                            'aria-expanded': false,
                            title: t('翻译设置', 'Settings'),
                            onClick: () => {
                                showSettings.value = true;
                                openSelect.value = undefined;
                            },
                        }, [renderVueIcon('settings', 14), t('翻译设置', 'Settings')]),
                    ]),
                ]),

            notice.value ? h('div', {class: ['notice', errorNotice.value ? 'error' : ''], role: errorNotice.value ? 'alert' : 'status'}, notice.value) : null,

            // 独立设置子视图：翻译引擎 / 学术翻译优化 / 排版与阅读辅助 / 学术术语表
            showSettings.value ? h('div', {class: 'settings-view'}, [
                h('section', {class: 'settings-group'}, [
                    h('div', {class: 'settings-group-title'}, [
                        h('span', t('翻译引擎', 'Translation Engine')),
                        activeServiceDef.badgeZh || activeServiceDef.badgeEn
                            ? h('span', {class: 'service-group-badge'}, uiLocale === 'en' ? activeServiceDef.badgeEn : activeServiceDef.badgeZh)
                            : null,
                    ]),
                    h('div', {class: 'settings-grid'}, [
                        h('div', {class: 'field wide'}, [
                            selectField('service', t('翻译服务', 'Service'), serviceOptions, false, value => selectService(value as ZoteroServiceId)),
                        ]),
                        h('p', {class: 'service-hint wide'}, uiLocale === 'en' ? activeServiceDef.hintEn : activeServiceDef.hintZh),
                        ...(showDirectEndpoint ? [
                            h('div', {class: 'wide'}, [
                                inputField(
                                    'endpoint',
                                    activeServiceDef.requiresEndpoint
                                        ? t('模型服务地址', 'API Endpoint')
                                        : t('接口地址（留空使用默认）', 'Endpoint URL (optional)'),
                                    'url',
                                    activeServiceDef.defaultEndpoint || 'https://example.com/v1',
                                ),
                            ]),
                        ] : []),
                        ...(activeServiceDef.supportsModel ? [
                            inputField(
                                'model',
                                t('模型名称', 'Model Name'),
                                'text',
                                activeServiceDef.defaultModel || t('填写服务支持的模型', 'Enter supported model name'),
                            ),
                            ...(activeServiceDef.supportsThinkingEffort ? [
                                h('div', {class: 'field'}, [selectField('thinkingEffort', t('思考深度', 'Thinking Effort'), [
                                    {value: 'auto', label: t('自动', 'Auto')},
                                    {value: 'off', label: t('关闭', 'Off')},
                                    {value: 'low', label: t('低', 'Low')},
                                    {value: 'medium', label: t('中', 'Medium')},
                                    {value: 'high', label: t('高', 'High')},
                                ])]),
                            ] : []),
                            ...(suggestedModels.length ? [
                                h('div', {class: 'model-chips wide', 'aria-label': t('推荐模型', 'Suggested models')}, suggestedModels.map(modelId => h('button', {
                                    key: modelId,
                                    type: 'button',
                                    class: ['model-chip', (settings.value.model || activeServiceDef.defaultModel) === modelId ? 'is-active' : ''],
                                    onClick: () => update('model', modelId),
                                }, modelId))),
                            ] : []),
                        ] : []),
                        ...(serviceSupportsApiKey(activeServiceDef.id)
                            ? [apiKeyField(activeServiceDef.optionalApiKey && activeServiceDef.id !== 'compatible')]
                            : []),
                        ...(showCollapsibleProxy ? [
                            h('div', {class: 'proxy-collapse wide'}, [
                                h('button', {
                                    type: 'button',
                                    class: 'proxy-toggle-btn',
                                    'aria-expanded': showCustomEndpoint.value || Boolean(settings.value.endpoint),
                                    onClick: () => {showCustomEndpoint.value = !showCustomEndpoint.value;},
                                }, (showCustomEndpoint.value || Boolean(settings.value.endpoint))
                                    ? t('▾ 收起自定义代理地址', '▾ Hide custom proxy URL')
                                    : t('▸ 自定义代理地址（可选）', '▸ Custom proxy URL (optional)')),
                                (showCustomEndpoint.value || Boolean(settings.value.endpoint))
                                    ? h('div', {class: 'proxy-field-wrap'}, [
                                        inputField('endpoint', t('自定义代理地址（留空使用官方地址）', 'Custom Proxy URL (leave blank for official)'), 'url', activeServiceDef.defaultEndpoint),
                                    ])
                                    : null,
                            ]),
                        ] : []),
                    ]),
                    h('div', {class: 'settings-footer'}, [
                        button(
                            testingConnection.value ? t('正在测试…', 'Testing…') : t('测试连接', 'Test Connection'),
                            testConnection,
                            '',
                            testingConnection.value,
                            'plug',
                        ),
                        button(t('保存设置', 'Save Settings'), async () => {
                            await saveSettings();
                            announce(t('设置已保存', 'Settings saved'));
                        }, 'primary', false, 'check'),
                    ]),
                ]),

                h('section', {class: 'settings-group'}, [
                    h('div', {class: 'settings-group-title'}, [
                        h('span', t('学术翻译优化', 'Academic Optimization')),
                        h('span', {class: 'muted'}, t('即时生效', 'Auto-saved')),
                    ]),
                    h('div', {class: 'settings-grid'}, [
                        h('div', {class: 'field'}, [selectField('translationStyle', t('翻译风格', 'Translation Style'), [
                            {value: 'academic', label: t('学术论文', 'Academic')},
                            {value: 'faithful', label: t('忠实直译', 'Faithful')},
                            {value: 'fluent', label: t('自然流畅', 'Fluent')},
                        ], true)]),
                        h('div', {class: 'field'}, [selectField('concurrency', t('并发速度', 'Concurrency'), [
                            {value: 'auto', label: t('自动', 'Auto')},
                            {value: '2', label: t('2 路 · 稳健', '2 · Balanced')},
                            {value: '3', label: t('3 路 · 推荐', '3 · Fast')},
                            {value: '5', label: t('5 路 · 极速', '5 · Turbo')},
                        ], true)]),
                    ]),
                    ...(isAiService ? [
                        h('div', {class: 'switch-list'}, [
                            switchRow(
                                t('篇章术语一致性', 'Discourse term consistency'),
                                t('自动参考上下文术语，提升整篇论文译文用词统一性', 'Uses surrounding context to keep terminology consistent'),
                                settings.value.enableDiscourseContext !== false,
                                checked => update('enableDiscourseContext', checked, true),
                            ),
                        ]),
                        h('div', {class: 'proxy-collapse'}, [
                            h('button', {
                                type: 'button',
                                class: 'proxy-toggle-btn',
                                'aria-expanded': showCustomPrompt.value || Boolean(settings.value.customPrompt),
                                onClick: () => {showCustomPrompt.value = !showCustomPrompt.value;},
                            }, (showCustomPrompt.value || Boolean(settings.value.customPrompt))
                                ? t('▾ 收起自定义学术提示词', '▾ Hide custom academic prompt')
                                : t('▸ 自定义学术提示词（可选）', '▸ Custom academic prompt (optional)')),
                            (showCustomPrompt.value || Boolean(settings.value.customPrompt))
                                ? h('label', {class: 'field'}, [
                                    h('span', t(
                                        `附加提示词（${(settings.value.customPrompt ?? '').length}/1000）`,
                                        `Additional Prompt (${(settings.value.customPrompt ?? '').length}/1000)`,
                                    )),
                                    h('textarea', {
                                        rows: 2,
                                        maxlength: 1000,
                                        value: settings.value.customPrompt ?? '',
                                        placeholder: t('例：保留所有数学变量与缩写原貌，使用计算机顶会惯用中文术语', 'e.g. Preserve math symbols & acronyms; follow CS conference phrasing'),
                                        onInput: (event: Event) => update('customPrompt', (event.target as HTMLTextAreaElement).value.slice(0, 1000), true),
                                    }),
                                ])
                                : null,
                        ]),
                    ] : []),
                ]),

                h('section', {class: 'settings-group'}, [
                    h('div', {class: 'settings-group-title'}, [
                        h('span', t('排版与阅读辅助', 'Layout & Reading Assist')),
                        h('span', {class: 'muted'}, t('即时生效', 'Auto-saved')),
                    ]),
                    h('div', {class: 'settings-grid'}, [
                        h('div', {class: 'field'}, [selectField('pdfPresentation', t('PDF 排版模式', 'PDF Layout Mode'), [
                            {value: 'layout', label: t('原版排版', 'Preserve Layout')},
                            {value: 'readable', label: t('流畅重排', 'Readable Reflow')},
                        ], true)]),
                        h('div', {class: 'field'}, [selectField('pdfQualityPreset', t('PDF 导出质量', 'PDF Export Quality'), [
                            {value: 'compact', label: t('轻量省空间', 'Compact')},
                            {value: 'balanced', label: t('均衡（推荐）', 'Balanced')},
                            {value: 'high-fidelity', label: t('高保真', 'High Fidelity')},
                        ], true)]),
                    ]),
                    h('div', {class: 'switch-list'}, [
                        switchRow(
                            t('完成后打开译文', 'Open translated PDF when finished'),
                            t('翻译结束后自动在 Zotero 标签页中打开', 'Open result in a Zotero tab automatically'),
                            settings.value.autoOpen,
                            checked => update('autoOpen', checked, true),
                        ),
                        switchRow(
                            t('划词自动翻译', 'Auto-translate selection'),
                            t('阅读器选中句子即内联展示译文，无需二次点击', 'Translate inline inside the selection popup'),
                            settings.value.autoTranslateSelection !== false,
                            checked => update('autoTranslateSelection', checked, true),
                        ),
                        switchRow(
                            t('双语悬停逐句高亮', 'Bilingual hover sentence sync'),
                            t('鼠标划过原文或译文任意一句，对应句同步点亮', 'Highlight paired sentences on hover'),
                            Boolean(settings.value.hoverSentenceHighlight),
                            checked => update('hoverSentenceHighlight', checked, true),
                        ),
                        switchRow(
                            t('智能信息高亮', 'Smart information highlight'),
                            t('本地标出专业词汇与重点，不破坏文本复制与批注', 'Highlight key terms locally without mutating text'),
                            Boolean(settings.value.informationHighlight),
                            checked => update('informationHighlight', checked, true),
                        ),
                        ...(settings.value.informationHighlight ? [
                            h('div', {class: 'assist-inline-controls'}, [
                                h('div', {class: 'field'}, [selectField('informationHighlightDensity', t('高亮密度', 'Highlight Density'), [
                                    {value: 'low', label: t('少', 'Low')},
                                    {value: 'medium', label: t('适中', 'Medium')},
                                    {value: 'high', label: t('多', 'High')},
                                ], true)]),
                                h('div', {class: 'field'}, [
                                    h('span', t('高亮色板', 'Highlight Color')),
                                    h('div', {class: 'swatch-row'}, HIGHLIGHT_COLORS.map(color => h('button', {
                                        key: color,
                                        type: 'button',
                                        class: ['swatch-btn', (settings.value.informationHighlightColor ?? 'rose') === color ? 'is-active' : ''],
                                        style: {background: INFORMATION_HIGHLIGHT_PALETTES[color].swatch},
                                        title: color,
                                        'aria-label': color,
                                        onClick: () => update('informationHighlightColor', color, true),
                                    }))),
                                ]),
                            ]),
                        ] : []),
                        switchRow(
                            t('阅读焦点尺', 'Reading focus ruler'),
                            t('随光标柔光聚焦当前阅读行，减轻长文视觉干扰', 'Soft focus band following cursor for easier tracking'),
                            Boolean(settings.value.readingRuler),
                            checked => update('readingRuler', checked, true),
                        ),
                    ]),
                ]),

                h('section', {class: 'settings-group'}, [
                    h('div', {class: 'settings-group-title'}, [
                        h('span', t('学术术语表', 'Academic Glossary')),
                        h('span', {class: ['muted', glossaryCount < 0 ? 'is-error-text' : '']}, glossaryCount >= 0
                            ? t(`${glossaryCount} 条规则`, `${glossaryCount} rules`)
                            : t('格式有误', 'Invalid syntax')),
                    ]),
                    h('div', {class: 'glossary-presets', 'aria-label': t('领域术语预设', 'Domain glossary presets')}, [
                        h('span', {class: 'glossary-presets-label'}, t('快速追加：', 'Quick add:')),
                        ...GLOSSARY_DOMAIN_PRESETS.map(preset => {
                            const presetLabel = uiLocale === 'en' ? preset.labelEn : preset.labelZh;
                            return h('button', {
                                key: preset.id,
                                type: 'button',
                                class: 'model-chip',
                                title: uiLocale === 'en' ? preset.descriptionEn : preset.descriptionZh,
                                onClick: () => void safe(() => applyGlossaryPreset(preset.id, presetLabel)),
                            }, `+ ${presetLabel}`);
                        }),
                    ]),
                    h('label', {class: 'field'}, [
                        h('span', t('每行一条：原文 = 译文（留空译文保留原词，如 BERT =）', 'One per line: Source = Target (empty target keeps original)')),
                        h('textarea', {
                            rows: 3,
                            value: settings.value.glossary,
                            placeholder: t('large language model = 大语言模型', 'large language model = LLM'),
                            onInput: (event: Event) => update('glossary', (event.target as HTMLTextAreaElement).value),
                            onBlur: () => {
                                if (settings.value.glossary !== persistedSettings.glossary && glossaryCount >= 0) {
                                    void safe(saveGlossary);
                                }
                            },
                        }),
                    ]),
                    h('div', {class: 'settings-footer glossary-footer'}, [
                        h('span', {
                            class: [
                                'glossary-status',
                                glossaryCount < 0 ? 'is-error' : glossarySaved.value ? 'is-saved' : '',
                            ],
                        }, glossaryCount < 0
                            ? t('每行请使用「原文 = 译文」格式', 'Use "Source = Target" on each line')
                            : glossarySaved.value
                                ? t('✓ 术语表已保存', '✓ Glossary saved')
                                : glossaryDirty
                                    ? t('有未保存修改', 'Unsaved changes')
                                    : t('失焦或点击保存生效', 'Saves on blur or click')),
                        button(
                            t('保存术语表', 'Save Glossary'),
                            saveGlossary,
                            '',
                            glossaryCount < 0,
                            'check',
                        ),
                    ]),
                ]),
            ]) : [
                // 主视图：Hero 卡（完全复刻 FluentRead Popup 视觉层次）
                !engineReady ? h('div', {class: 'notice', role: 'status'}, t(
                    '后台翻译引擎正在初始化，可先浏览或修改翻译设置',
                    'Background runner is initializing; you can review or edit settings in the meantime',
                )) : null,
                h('section', {class: 'hero-card'}, [
                    h('div', {class: 'language-pair'}, [
                        selectField('sourceLanguage', t('原文', 'Source'), [{value: 'auto', label: t('自动检测', 'Auto Detect')}, ...translationLanguageOptions], true),
                        h('span', {class: 'lang-arrow', 'aria-hidden': 'true'}, '→'),
                        selectField('targetLanguage', t('译文', 'Target'), translationLanguageOptions, true),
                    ]),
                    h('div', {class: 'meta-pair'}, [
                        h('div', {class: 'field'}, [
                            h('span', {class: 'field-label'}, t('翻译服务', 'Provider')),
                            h('button', {
                                type: 'button',
                                class: 'provider-strip',
                                title: t('点击配置翻译服务与模型', 'Configure translation provider'),
                                onClick: () => {showSettings.value = true;},
                            }, [
                                h('span', {class: 'provider-strip-copy'}, [
                                    h('span', {class: 'provider-dot', 'aria-hidden': 'true'}),
                                    currentServiceSummary,
                                ]),
                                h('span', {class: 'provider-chevron', 'aria-hidden': 'true'}, '›'),
                            ]),
                        ]),
                        selectField('output', t('输出', 'Output'), [
                            {value: 'bilingual', label: t('双语 PDF', 'Bilingual PDF')},
                            {value: 'translated', label: t('仅译文 PDF', 'Translation Only')},
                        ], true),
                    ]),
                    h('div', {class: 'page-range-field'}, [
                        h('label', {class: 'page-range-row'}, [
                            h('span', {class: 'page-range-label'}, t('页码范围', 'Pages')),
                            h('input', {
                                type: 'text',
                                class: ['page-range-input', pageRangeError.value ? 'is-invalid' : ''],
                                value: pageRangeInput.value,
                                placeholder: t('全部页（可选，如 1-5 或 3）', 'All pages (optional, e.g. 1-5 or 3)'),
                                'aria-label': t('页码范围', 'Page range'),
                                autocomplete: 'off',
                                spellcheck: false,
                                onInput: (event: Event) => {
                                    pageRangeInput.value = (event.target as HTMLInputElement).value;
                                    if (pageRangeError.value) {
                                        const check = validatePageRangeInput(pageRangeInput.value);
                                        pageRangeError.value = check.ok ? '' : t(check.error, 'Use format like 1-5 or 3');
                                    }
                                },
                            }),
                            pageRangeInput.value ? h('button', {
                                type: 'button',
                                class: 'page-range-clear',
                                title: t('清除页码范围', 'Clear page range'),
                                'aria-label': t('清除页码范围', 'Clear page range'),
                                onClick: () => {
                                    pageRangeInput.value = '';
                                    pageRangeError.value = '';
                                },
                            }, '×') : null,
                        ]),
                        pageRangeError.value ? h('p', {class: 'page-range-error', role: 'alert'}, pageRangeError.value) : null,
                    ]),
                    button(
                        busy.value ? t('正在加入…', 'Adding…') : t('翻译所选文献', 'Translate Selected'),
                        () => requestEnqueue(),
                        'primary cta-primary',
                        busy.value || !engineReady,
                    ),
                ]),

                // 3 列阅读辅助快捷卡（FluentRead 经典翡翠状态点卡片）
                h('div', {class: 'feature-grid', 'aria-label': t('阅读辅助快捷开关', 'Reading assist quick toggles')}, [
                    h('button', {
                        type: 'button',
                        class: ['feature-card', Boolean(settings.value.hoverSentenceHighlight) ? 'is-on' : ''],
                        'aria-pressed': Boolean(settings.value.hoverSentenceHighlight),
                        onClick: () => update('hoverSentenceHighlight', !settings.value.hoverSentenceHighlight, true),
                    }, [
                        h('span', {class: 'feature-card-top'}, [
                            renderVueIcon('hoverSync', 15, 'fr-icon feature-card-icon'),
                            h('i', {class: 'feature-dot', 'aria-hidden': 'true'}),
                        ]),
                        h('span', {class: 'feature-card-label'}, t('双语高亮', 'Hover Sync')),
                    ]),
                    h('button', {
                        type: 'button',
                        class: ['feature-card', settings.value.informationHighlight ? 'is-on' : ''],
                        'aria-pressed': Boolean(settings.value.informationHighlight),
                        onClick: () => update('informationHighlight', !settings.value.informationHighlight, true),
                    }, [
                        h('span', {class: 'feature-card-top'}, [
                            renderVueIcon('sparkle', 15, 'fr-icon feature-card-icon'),
                            h('i', {class: 'feature-dot', 'aria-hidden': 'true'}),
                        ]),
                        h('span', {class: 'feature-card-label'}, t('智能高亮', 'Focus Terms')),
                    ]),
                    h('button', {
                        type: 'button',
                        class: ['feature-card', settings.value.readingRuler ? 'is-on' : ''],
                        'aria-pressed': Boolean(settings.value.readingRuler),
                        onClick: () => update('readingRuler', !settings.value.readingRuler, true),
                    }, [
                        h('span', {class: 'feature-card-top'}, [
                            renderVueIcon('ruler', 15, 'fr-icon feature-card-icon'),
                            h('i', {class: 'feature-dot', 'aria-hidden': 'true'}),
                        ]),
                        h('span', {class: 'feature-card-label'}, t('阅读焦点尺', 'Focus Ruler')),
                    ]),
                ]),

                // 划词双语对照卡（仅在有选区时出现）
                selection.value ? h('section', {class: 'panel'}, [
                    h('div', {class: 'section-title'}, [
                        h('h2', t('划词翻译', 'Selection Translation')),
                        h('button', {
                            type: 'button',
                            class: 'quiet',
                            onClick: () => {
                                selectionController?.abort(); selectionGeneration++;
                                selection.value = null; selectionSource = undefined; selectionBusy.value = false;
                                hoveredPairIndex.value = null;
                                clearCopiedState();
                            },
                        }, t('关闭', 'Close')),
                    ]),
                    h('blockquote', {class: 'selection-source'}, renderAlignedText(selection.value.text, pairs.map(p => p.source))),
                    selectionResult.value ? h('div', {class: 'selection-result', role: 'status'}, renderAlignedText(selectionResult.value, pairs.map(p => p.translation))) : null,
                    h('div', {class: 'actions'}, [
                        button(
                            selectionBusy.value ? t('正在翻译…', 'Translating…') : t('翻译选中文字', 'Translate Selection'),
                            translateSelection,
                            'primary',
                            selectionBusy.value || selectionSaving.value,
                        ),
                        ...(selectionBusy.value ? [button(t('取消', 'Cancel'), async () => {selectionController?.abort();}, 'quiet')] : []),
                        ...(selectionResult.value ? [
                            button(selectionCopied.value ? t('已复制', 'Copied') : t('复制译文', 'Copy'), copySelectionResult, '', false, selectionCopied.value ? 'check' : 'copy'),
                            button(
                                selectionSaved.value ? t('笔记已保存', 'Note Saved') : selectionSaving.value ? t('正在保存…', 'Saving…') : t('保存为双语笔记', 'Save Bilingual Note'),
                                saveSelection,
                                '',
                                selectionSaving.value || selectionSaved.value,
                                selectionSaved.value ? 'check' : 'note',
                            ),
                        ] : []),
                        button(t('查看原文', 'View Source'), () => host.openSource(selection.value!.attachmentID, selection.value!.page), '', false, 'source'),
                    ]),
                ]) : null,

                // 翻译任务队列（主视图立即可见）
                h('section', {class: 'tasks-section', 'aria-label': t('翻译任务', 'Translation Tasks')}, [
                    h('div', {class: 'section-title tasks-header'}, [
                        h('h2', [
                            t('翻译任务', 'Translation Tasks'),
                            active ? h('span', {class: 'count-pill'}, String(active)) : null,
                        ]),
                        h('div', {class: 'header-batch-actions'}, [
                            hasRunningOrQueued ? button(t('全部暂停', 'Pause All'), () => queueBridge.pauseAll(), 'ghost-pill') : null,
                            hasPaused ? button(t('全部继续', 'Resume All'), () => queueBridge.resumeAll(), 'ghost-pill') : null,
                            hasFailed ? button(t('重试失败项', 'Retry Failed'), () => queueBridge.retryFailed(), 'ghost-pill') : null,
                            hasFinished ? button(t('清理已结束记录', 'Clear Finished'), () => queueBridge.clearFinished(), 'ghost-pill') : null,
                        ]),
                    ]),
                    tasks.length ? h('div', {class: 'task-list'}, tasks.map(renderTask)) : h('div', {class: 'empty'}, [
                        h('h2', t('从一篇论文开始', 'Start with a Paper')),
                        h('p', t('在 Zotero 文献库选中论文，点击顶部工具栏图标或右键即可后台翻译。', 'Select items in Zotero and click the toolbar icon or right-click to translate in background.')),
                    ]),
                ]),
            ],

            h('p', {class: 'footer'}, ownsQueue
                ? t('本地解析 PDF · 原文与批注完整保留', 'Local PDF parsing · originals & annotations preserved')
                : t('后台持续翻译中 · 关闭此窗口不中断任务', 'Background runner active · closing this window keeps tasks running')),
        ]);
    }});
    app.mount(mount);

    const closeSelect = () => {
        openSelect.value = undefined;
        suppressReopenKey = undefined;
    };
    const onOutsidePointerDown = (event: PointerEvent) => {
        const key = openSelect.value?.key;
        if (!key) return;
        const field = mount.ownerDocument.getElementById(`zotero-setting-${key}`)?.parentElement?.parentElement;
        if (!field?.contains(event.target as Node)) closeSelect();
    };
    mount.ownerDocument.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('blur', closeSelect);

    const dispose = async () => {
        if (disposed) return;
        const hadPendingToolbarSave = toolbarSaveTimer !== undefined;
        clearToolbarSaveTimer();
        clearNoticeTimer();
        clearGlossarySavedTimer();
        clearCopiedState();
        disposed = true;
        selectionController?.abort();
        connectionController?.abort();
        selectionGeneration++;
        mount.ownerDocument.removeEventListener('pointerdown', onOutsidePointerDown, true);
        window.removeEventListener('blur', closeSelect);
        unsubscribe();
        unsubscribeHostSettings?.();
        app.unmount();
        if (hadPendingToolbarSave) {
            const safeDraft = buildSafeAutoPersistDraft({...settings.value});
            if (safeDraft) {
                await host.saveSettings(normalizeSettings(safeDraft)).catch(() => undefined);
            }
        }
        if (localQueue) await localQueue.dispose();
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
