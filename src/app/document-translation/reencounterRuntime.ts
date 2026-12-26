/**
 * @file src/app/document-translation/reencounterRuntime.ts
 * 文件职责：在扩展文档与 PDF 阅读器正文层中按需挂载收藏表达的再次遇见高亮、内联复习与新语境保存浮层。
 * 主要内容：等待配置水合且在非无痕环境下启用，将只读扫描结果收窄到文档阅读容器内部；支持点击展开对照卡片、显式提交 Again/Good/Mastered 复习、附带文档指纹/页码/章节溯源保存新原句，以及在停用、切换或页面卸载时完整释放扫描器、订阅与 Shadow UI。
 * 模块边界：本文件是文档页 app 组合适配器，通过 vocabulary 公开契约复用扫描器、模型与浮层组件；不直接访问 Dexie，不被动改写复习记录，也不修改文档原文或译文节点。
 */
import {createApp, shallowReactive, type App, type Component} from 'vue';
import {config, configReady, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {createUiI18nPlugin} from '@/src/ui/i18n';
import {ensureAppUiPortsRegistered} from '@/src/app/ui/registerUiPorts';
import {
    VOCABULARY_BOOK_CHANGED_MESSAGE,
    VOCABULARY_BOOK_MESSAGE,
    type VocabularyBookResponse,
    type VocabularyDocumentSource,
} from '@/src/features/vocabulary/protocol';
import {reencounterSnapshot, type ReencounterEntry} from '@/src/features/vocabulary/public';
import {
    installReencounterScanner,
    loadReencounterPanel,
    type ReencounterInlineReviewRating,
    type ReencounterOccurrence,
    type ReencounterScanner,
    type ReencounterState,
} from '@/src/features/vocabulary/content/public';
import type {VocabularyEntry} from '@/src/features/vocabulary/learningModel';
import {DOCUMENT_SHADOW_FOUNDATION_CSS, mirrorPageStyles} from './shadowStyles';

interface RuntimeBrowserGlobal {
    browser?: {
        extension?: {inIncognitoContext?: boolean};
        runtime?: {
            sendMessage?: (message: unknown) => Promise<unknown>;
            onMessage?: {addListener(listener: (message: unknown) => void): void; removeListener(listener: (message: unknown) => void): void};
        };
    };
}

export interface DocumentReencounterContext {
    fingerprint?: string;
    page?: number;
    section?: string;
    title?: string;
}

export interface DocumentReencounterOptions {
    root: HTMLElement;
    getDocumentContext?: () => DocumentReencounterContext;
}

export interface DocumentReencounterOverlayMount {
    root: HTMLElement;
    state: ReencounterState;
    open(occurrence: ReencounterOccurrence): unknown;
    close(): void;
    pause(): void;
    disable(): unknown;
    retry(): unknown;
    review(rating: ReencounterInlineReviewRating): unknown;
    saveSentence(): unknown;
    isCurrent(): boolean;
}

export interface DocumentReencounterDependencies {
    ready?: PromiseLike<unknown>;
    enabled?: () => boolean;
    isPrivate?: () => boolean;
    subscribeConfig?: (listener: () => void) => () => void;
    sendMessage?: (message: unknown) => Promise<unknown>;
    subscribeVocabularyChanged?: (listener: (entryId?: string) => void) => () => void;
    installScanner?: typeof installReencounterScanner;
    mountOverlay?: (options: DocumentReencounterOverlayMount) => Promise<{dispose(): void} | null>;
    patchConfig?: (patch: {vocabularyReencounterEnabled: boolean}) => Promise<unknown>;
    getTargetLanguage?: () => string;
}

function defaultSubscribeVocabularyChanged(listener: (entryId?: string) => void): () => void {
    const event = (globalThis as RuntimeBrowserGlobal).browser?.runtime?.onMessage;
    if (!event) return () => undefined;
    const receive = (message: unknown) => {
        if (message && typeof message === 'object' && (message as {type?: unknown}).type === VOCABULARY_BOOK_CHANGED_MESSAGE) {
            const entryId = (message as {entryId?: unknown}).entryId;
            listener(typeof entryId === 'string' ? entryId : undefined);
        }
    };
    event.addListener(receive);
    return () => {
        try {event.removeListener(receive);} catch { /* 清理阶段忽略已失效运行时。 */ }
    };
}

async function defaultSendMessage<T = unknown>(message: unknown): Promise<T> {
    const {sendRuntimeMessage} = await import('@/src/platform/browser/runtimeMessages');
    return sendRuntimeMessage(message) as Promise<T>;
}

async function defaultMountOverlay(options: DocumentReencounterOverlayMount): Promise<{dispose(): void} | null> {
    const ReencounterPanel = await loadReencounterPanel();
    if (!options.isCurrent()) return null;
    const doc = options.root.ownerDocument;
    const host = doc.createElement('div');
    host.id = 'fluent-read-vocabulary-reencounter';
    host.setAttribute('data-fluent-read-ui', 'document-vocabulary-reencounter');
    host.style.cssText = 'position:static!important;display:block!important;width:0!important;height:0!important;overflow:visible!important;';
    const shadow = host.attachShadow({mode: 'closed'});
    const foundation = doc.createElement('style');
    foundation.textContent = DOCUMENT_SHADOW_FOUNDATION_CSS;
    const container = doc.createElement('div');
    shadow.append(foundation, container);
    const stopStyles = mirrorPageStyles(doc, shadow);
    const isolateKeyboard = (event: Event) => event.stopPropagation();
    for (const type of ['keydown', 'keyup', 'keypress']) shadow.addEventListener(type, isolateKeyboard);
    const app: App = createApp(ReencounterPanel as Component, {
        state: options.state,
        open: options.open,
        close: options.close,
        pause: options.pause,
        disable: options.disable,
        retry: options.retry,
        review: options.review,
        saveSentence: options.saveSentence,
    });
    const overlay = {
        dispose() {
            try {app.unmount();} finally {
                stopStyles();
                for (const type of ['keydown', 'keyup', 'keypress']) shadow.removeEventListener(type, isolateKeyboard);
                host.remove();
            }
        },
    };
    try {
        ensureAppUiPortsRegistered();
        app.use(createUiI18nPlugin());
        doc.body.append(host);
        app.mount(container);
        if (!options.isCurrent()) {overlay.dispose(); return null;}
        return overlay;
    } catch (error) {
        overlay.dispose();
        throw error;
    }
}

function occurrenceWithinRoot(occurrence: ReencounterOccurrence, root: HTMLElement): boolean {
    return occurrence.ranges.length > 0 && occurrence.ranges.every(range => root.contains(range.startContainer));
}

export function mountDocumentReencounter(
    options: DocumentReencounterOptions,
    dependencies: DocumentReencounterDependencies = {},
): {dispose(): void; refresh(): void} {
    const readyPromise = dependencies.ready ?? configReady;
    const isEnabled = dependencies.enabled ?? (() => config.on !== false && config.vocabularyReencounterEnabled === true);
    const isPrivate = dependencies.isPrivate ?? (() => Boolean((globalThis as RuntimeBrowserGlobal).browser?.extension?.inIncognitoContext));
    const subscribeCfg = dependencies.subscribeConfig ?? subscribeConfig;
    const send = dependencies.sendMessage ?? defaultSendMessage;
    const subscribeChanged = dependencies.subscribeVocabularyChanged ?? defaultSubscribeVocabularyChanged;
    const createScanner = dependencies.installScanner ?? installReencounterScanner;
    const mountOverlay = dependencies.mountOverlay ?? defaultMountOverlay;
    const patchCfg = dependencies.patchConfig ?? (patch => requestConfigPatch(patch, defaultSendMessage));
    const getTargetLanguage = dependencies.getTargetLanguage ?? (() => config.to);

    const state = shallowReactive<ReencounterState>({
        occurrences: [], current: null, saved: null, loading: false, error: '', paused: false,
        mutating: false, actionNotice: '', actionError: '',
    });

    let disposed = false;
    let ready = false;
    let listGeneration = 0;
    let readGeneration = 0;
    let overlayGeneration = 0;
    let selfMutationEntryId: string | null = null;
    let selfMutationUntil = 0;
    let preserveCurrentDuringRescan = false;
    let scanner: ReencounterScanner | null = null;
    let overlay: {dispose(): void} | null = null;
    let overlayPending: Promise<void> | null = null;
    let stopChanged: (() => void) | null = null;

    const active = () => !disposed && ready && !isPrivate() && isEnabled() && !state.paused;

    function close(): void {
        readGeneration += 1;
        preserveCurrentDuringRescan = false;
        state.current = null;
        state.saved = null;
        state.loading = false;
        state.error = '';
        state.mutating = false;
        state.actionNotice = '';
        state.actionError = '';
    }

    function teardownActive(): void {
        listGeneration += 1;
        overlayGeneration += 1;
        close();
        state.occurrences = [];
        scanner?.dispose();
        scanner = null;
        stopChanged?.();
        stopChanged = null;
        overlay?.dispose();
        overlay = null;
        overlayPending = null;
    }

    async function request<T>(payload: Record<string, unknown>): Promise<T> {
        const response = await send({type: VOCABULARY_BOOK_MESSAGE, ...payload}) as VocabularyBookResponse<T>;
        if (!response?.success) throw new Error(response?.error?.message || '收藏暂时无法读取');
        return response.data;
    }

    function ensureOverlay(): void {
        if (overlay || overlayPending || !active()) return;
        const owner = ++overlayGeneration;
        const isCurrent = () => active() && owner === overlayGeneration;
        overlayPending = mountOverlay({
            root: options.root, state, open, close, pause, disable,
            retry: () => state.current && open(state.current),
            review, saveSentence, isCurrent,
        }).then(mounted => {
            if (isCurrent()) overlay = mounted;
            else mounted?.dispose();
        }).catch(() => undefined).finally(() => {
            if (owner === overlayGeneration) overlayPending = null;
        });
    }

    async function load(): Promise<void> {
        const generation = ++listGeneration;
        try {
            const entries = await request<ReencounterEntry[]>({action: 'reencounterList'});
            if (active() && generation === listGeneration && scanner) scanner.setEntries(entries);
        } catch {
            if (active() && generation === listGeneration && scanner) scanner.setEntries([]);
        }
    }

    async function open(occurrence: ReencounterOccurrence): Promise<void> {
        if (!active()) return;
        close();
        const generation = readGeneration;
        state.current = occurrence;
        state.loading = true;
        ensureOverlay();
        try {
            const saved = await request<ReencounterEntry>({action: 'reencounterGet', entryId: occurrence.entry.id});
            if (active() && generation === readGeneration) state.saved = saved;
        } catch (error) {
            if (active() && generation === readGeneration) {
                state.error = error instanceof Error ? error.message : '收藏暂时无法读取';
            }
        } finally {
            if (active() && generation === readGeneration) state.loading = false;
        }
    }

    async function review(rating: ReencounterInlineReviewRating): Promise<void> {
        if (!active() || state.mutating || !state.current || !state.saved) return;
        const generation = readGeneration;
        const entryId = state.saved.id;
        selfMutationEntryId = entryId; selfMutationUntil = Date.now() + 3_000;
        state.mutating = true; state.actionError = ''; state.actionNotice = '';
        try {
            const payload = rating === 'manual-mastered'
                ? {action: 'setMastery', entryId}
                : {action: 'review', entryId, rating};
            const result = await request<{entry?: VocabularyEntry}>(payload);
            if (!active() || generation !== readGeneration) return;
            if (result?.entry) state.saved = reencounterSnapshot(result.entry);
            selfMutationUntil = Date.now() + 3_000;
            state.actionNotice = 'readingMemory.reencounterReviewed';
        } catch (error) {
            if (active() && generation === readGeneration) {
                state.actionError = error instanceof Error ? error.message : 'readingMemory.reencounterReviewFailed';
            }
        } finally {
            if (active() && generation === readGeneration) state.mutating = false;
        }
    }

    async function saveSentence(): Promise<void> {
        if (!active() || state.mutating || !state.current || !state.saved) return;
        const sentence = state.current.sentence.trim();
        if (!sentence) return;
        const generation = readGeneration;
        selfMutationEntryId = state.saved.id; selfMutationUntil = Date.now() + 3_000;
        state.mutating = true; state.actionError = ''; state.actionNotice = '';
        const docContext = options.getDocumentContext?.();
        const documentProvenance: VocabularyDocumentSource | undefined = docContext?.fingerprint
            ? {
                fingerprint: docContext.fingerprint,
                ...(docContext.page !== undefined ? {page: docContext.page} : {}),
                ...(docContext.section ? {section: docContext.section} : {}),
            }
            : undefined;
        try {
            const updated = await request<VocabularyEntry>({
                action: 'upsert',
                input: {
                    sourceLanguage: state.saved.sourceLanguage,
                    targetLanguage: getTargetLanguage(),
                    term: state.saved.term,
                    translation: '',
                    context: {
                        text: sentence,
                        pageTitle: docContext?.title || options.root.ownerDocument.title,
                        ...(documentProvenance ? {document: documentProvenance} : {}),
                        capturedAt: Date.now(),
                    },
                },
            });
            if (!active() || generation !== readGeneration) return;
            if (updated) state.saved = reencounterSnapshot(updated);
            selfMutationUntil = Date.now() + 3_000;
            state.actionNotice = 'readingMemory.reencounterSentenceSaved';
        } catch (error) {
            if (active() && generation === readGeneration) {
                state.actionError = error instanceof Error ? error.message : 'readingMemory.reencounterSaveFailed';
            }
        } finally {
            if (active() && generation === readGeneration) state.mutating = false;
        }
    }

    function pause(): void {
        state.paused = true;
        teardownActive();
    }

    async function disable(): Promise<void> {
        try {
            await patchCfg({vocabularyReencounterEnabled: false});
        } catch (error) {
            if (!disposed) state.error = error instanceof Error ? error.message : '设置保存失败';
        }
    }

    function sync(): void {
        if (disposed) return;
        if (!active()) {
            teardownActive();
            return;
        }
        if (scanner) {
            scanner.refresh();
            return;
        }
        scanner = createScanner(options.root.ownerDocument, {
            changed(occurrences) {
                if (!active()) return;
                const scoped = occurrences.filter(item => occurrenceWithinRoot(item, options.root));
                state.occurrences = scoped;
                const selected = state.current;
                if (selected) {
                    const match = scoped.find(item => item.entry.id === selected.entry.id && item.sentence === selected.sentence
                        && item.ranges[0].startContainer === selected.ranges[0].startContainer && item.ranges[0].startOffset === selected.ranges[0].startOffset);
                    if (match) {
                        preserveCurrentDuringRescan = false;
                        state.current = match;
                    } else if (!preserveCurrentDuringRescan || scoped.length > 0) {
                        close();
                    }
                }
                if (scoped.length) ensureOverlay();
            },
            open(occurrence) {
                if (occurrenceWithinRoot(occurrence, options.root)) void open(occurrence);
            },
        }, {scopeRoot: options.root});
        stopChanged = subscribeChanged(entryId => {
            if (!active()) return;
            const selfMutated = Boolean(
                state.current && state.saved && (
                    state.mutating
                    || (selfMutationEntryId === state.saved.id && Date.now() <= selfMutationUntil
                        && (!entryId || entryId === selfMutationEntryId))
                ),
            );
            if (selfMutated) preserveCurrentDuringRescan = true;
            else close();
            void load();
        });
        void load();
    }

    const stopConfig = subscribeCfg(sync);
    void Promise.resolve(readyPromise).then(() => {
        ready = true;
        sync();
    }).catch(() => undefined);

    return {
        refresh: sync,
        dispose() {
            if (disposed) return;
            disposed = true;
            stopConfig();
            teardownActive();
        },
    };
}
