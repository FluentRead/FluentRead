/**
 * @file src/app/content/loaderGate.ts
 * 文件职责：作为通用网页内容脚本的轻量前置门控与按需启动器，在动态导入重型内容运行时前过滤非支持文档并响应停用态唤醒。
 * 主要内容：跳过 XML、JSON、SVG 与媒体等非支持文档，保留 HTML、XHTML、PDF 与纯文本入口；通过本地公开投影或后台轻量只读查询检查全局开关与站点禁用名单，处于关闭或禁用态时驻留轻量监听而不加载 runtime；收到存储恢复、配置广播或页面操作消息时即时动态加载 startContentApp 并无损转交在途消息，上下文失效或真实离页时释放全部监听。
 * 模块边界：本文件仅做零重依赖的门控判断、消息排队与动态导入编排，不静态导入 Vue、翻译核心、配置 store 或任何 feature 运行时；实际页面能力装配仍由 src/app/content/runtime 承担。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {BrowserCapabilities} from '@/src/platform/browser/capabilities';
import type {ContentRuntimeMessageHandler} from './messageRuntime';

const SUPPORTED_CONTENT_TYPES: ReadonlySet<string> = new Set([
    'text/html',
    'application/xhtml+xml',
    'application/pdf',
    'text/plain',
]);
const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const HTTP_SCHEME_PATTERN = /^https?:/iu;
const SIMPLE_HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/u;
const ALL_NUMERIC_LABELS_PATTERN = /^\d+(?:\.\d+)*$/u;
const NORMALIZED_HOST_CACHE_LIMIT = 512;
const normalizedDomainCache = new Map<string, string | null>();

const PUBLIC_CONFIG_PROJECTION_KEY = 'publicConfigProjection';
const CONFIG_SNAPSHOT_KEYS = [PUBLIC_CONFIG_PROJECTION_KEY, 'local:config', 'config'] as const;
const CONFIG_STORAGE_KEYS = [...CONFIG_SNAPSHOT_KEYS, 'on', 'disabledExtensionDomains'] as const;
const CONFIG_STORAGE_READ_MESSAGE = 'configStorageRead';
const CONFIG_STORAGE_CHANGED_MESSAGE = 'configStorageChanged';
const CONFIG_PRIMARY_KEY = 'local:config';
const GATE_CONFIG_HANDOFF_KEY = '__FLUENTREAD_GATE_CONFIG_SNAPSHOT__';
const CONTENT_RUNTIME_RETRY_IMPORTER_KEY = '__FLUENTREAD_IMPORT_CONTENT_RUNTIME__';
const TRANSIENT_MODULE_IMPORT_ERROR_PATTERN = /importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module/iu;
const RUNTIME_IMPORT_RETRY_DELAYS_MS: readonly number[] = [50, 250];

const WAKE_UP_ACTION_TYPES: ReadonlySet<string> = new Set([
    'contextMenuTranslate',
    'contextMenuTranslateImage',
    'contextMenuNotice',
    'openCommandPalette',
    'SET_INFORMATION_HIGHLIGHT_ENABLED',
    'RETRY_INFORMATION_HIGHLIGHT',
    'toggleFloatingBall',
    'updateSelectionTranslatorMode',
    'updateSelectionTranslatorSettings',
    'toggleSelectionAreaTranslator',
    'toggleImageTranslator',
    'toggleTranslationProgressPanel',
    'defaultServiceShortcutNotice',
]);

const QUERY_MESSAGE_TYPES: ReadonlySet<string> = new Set([
    'getFullPageTranslationState',
    'GET_INFORMATION_HIGHLIGHT_STATE',
    'getPageTranslationFontState',
    'translationCacheCleared',
    'updateSiteExtensionDisabled',
]);

export interface GateConfigSnapshot {
    on?: unknown;
    disabledExtensionDomains?: unknown;
}

interface GateConfigReadResult {
    snapshot: GateConfigSnapshot;
    fullPrimarySnapshot: boolean;
}

export interface ContentRuntimeModule {
    startContentApp(
        ctx: ContentScriptContext,
        capabilities?: BrowserCapabilities,
        onMessageHandler?: (handler: ContentRuntimeMessageHandler) => void,
    ): Promise<void>;
}

export interface GateStorageChange {
    newValue?: unknown;
    oldValue?: unknown;
}

export interface GateBrowserLike {
    storage?: {
        local?: {
            get?(keys: readonly string[] | string): Promise<Record<string, unknown> | undefined>;
        };
        onChanged?: {
            addListener(listener: (changes: Record<string, GateStorageChange>, areaName: string) => void): void;
            removeListener(listener: (changes: Record<string, GateStorageChange>, areaName: string) => void): void;
        };
    };
    runtime?: {
        sendMessage?(message: unknown): Promise<unknown>;
        onMessage?: {
            addListener(listener: ContentRuntimeMessageHandler): void;
            removeListener(listener: ContentRuntimeMessageHandler): void;
        };
    };
}

/** 门控只读取文档类型与根元素命名空间，便于以最小结构注入。 */
export interface GateDocumentLike {
    readonly contentType: string;
    readonly documentElement: {readonly namespaceURI: string | null} | null;
}

export interface ContentLoaderGateDeps {
    document?: GateDocumentLike | null;
    window?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & {location?: {href?: string}};
    browser?: GateBrowserLike;
    loadRuntime?: (attempt?: number) => Promise<ContentRuntimeModule>;
    retryDelaysMs?: readonly number[];
}

interface PendingRuntimeMessage {
    message: unknown;
    sender: unknown;
    sendResponse: (response?: unknown) => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isIpHost(hostname: string): boolean {
    if (hostname.startsWith('[')) return true;
    return IPV4_PATTERN.test(hostname) && hostname.split('.').every((part) => Number(part) <= 255);
}

function normalizeHost(input: string, requireHttpScheme: boolean): string | null {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (requireHttpScheme && !HTTP_SCHEME_PATTERN.test(trimmed)) return null;
    if (!requireHttpScheme) {
        const lower = trimmed.toLowerCase();
        if (SIMPLE_HOSTNAME_PATTERN.test(lower) && !ALL_NUMERIC_LABELS_PATTERN.test(lower)) {
            return lower;
        }
    }
    const candidate = HTTP_SCHEME_PATTERN.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
        const host = new URL(candidate).hostname.toLowerCase().replace(/\.+$/u, '');
        return host && !host.includes('*') ? host : null;
    } catch {
        return null;
    }
}

function normalizeDomainCached(input: string): string | null {
    const cached = normalizedDomainCache.get(input);
    if (cached !== undefined) return cached;
    const normalized = normalizeHost(input, false);
    if (normalizedDomainCache.size >= NORMALIZED_HOST_CACHE_LIMIT) normalizedDomainCache.clear();
    normalizedDomainCache.set(input, normalized);
    return normalized;
}

/** 跳过非 HTML/XHTML/PDF/纯文本文档（例如原始 XML、JSON、SVG、图片与媒体）。 */
export function shouldSkipContentDocument(
    pageDocument: GateDocumentLike | null | undefined,
): boolean {
    if (!pageDocument) return false;
    const rawType = typeof pageDocument.contentType === 'string' ? pageDocument.contentType : '';
    const mime = rawType.split(';', 1)[0].trim().toLowerCase();
    if (mime) return !SUPPORTED_CONTENT_TYPES.has(mime);
    const namespaceUri = pageDocument.documentElement?.namespaceURI;
    return Boolean(namespaceUri && namespaceUri !== XHTML_NAMESPACE);
}

/** 与后台规范化域名名单保持一致的点对齐站点禁用匹配，不引入 tldts 数据表。 */
export function isSiteDisabledInGate(href: string, domains: unknown): boolean {
    if (!Array.isArray(domains) || domains.length === 0) return false;
    const hostname = normalizeHost(href, true);
    if (!hostname) return false;
    const hostIsIp = isIpHost(hostname);
    for (const item of domains) {
        if (typeof item !== 'string') continue;
        const domain = normalizeDomainCached(item);
        if (!domain) continue;
        if (hostname === domain) return true;
        if (!hostIsIp && !isIpHost(domain) && domain.includes('.') && hostname.endsWith(`.${domain}`)) return true;
    }
    return false;
}

/** 从 storage.local 返回值提取轻量门控所需的开关与禁用站点快照。 */
export function extractGateConfigSnapshot(record: unknown): GateConfigSnapshot | null {
    if (!isPlainRecord(record)) return null;
    for (const key of CONFIG_SNAPSHOT_KEYS) {
        const candidate = record[key];
        if (isPlainRecord(candidate)) return candidate;
    }
    if ('on' in record || 'disabledExtensionDomains' in record) {
        return {on: record.on, disabledExtensionDomains: record.disabledExtensionDomains};
    }
    return null;
}

async function readGateConfigSnapshot(gateBrowser: GateBrowserLike | undefined): Promise<GateConfigReadResult | null> {
    const localGet = gateBrowser?.storage?.local?.get;
    if (typeof localGet === 'function') {
        try {
            const record = await localGet.call(gateBrowser!.storage!.local, CONFIG_STORAGE_KEYS);
            const snapshot = extractGateConfigSnapshot(record);
            if (snapshot) return {snapshot, fullPrimarySnapshot: false};
        } catch {
            // Chrome/Edge MV3 下的 TRUSTED_CONTEXTS 会拒绝内容脚本读取 storage.local，回退至轻量后台只读查询。
        }
    }
    const sendMessage = gateBrowser?.runtime?.sendMessage;
    if (typeof sendMessage === 'function') {
        try {
            const response = await sendMessage.call(gateBrowser!.runtime, {
                type: CONFIG_STORAGE_READ_MESSAGE,
                key: CONFIG_PRIMARY_KEY,
            });
            if (isPlainRecord(response) && response.success === true && isPlainRecord(response.value)) {
                return {snapshot: response.value, fullPrimarySnapshot: true};
            }
        } catch {
            // 后台暂不可用时按放行回退，交由完整 runtime 自行水合与重试。
        }
    }
    return null;
}

function storeGateConfigHandoff(snapshot: GateConfigSnapshot): void {
    (globalThis as Record<string, unknown>)[GATE_CONFIG_HANDOFF_KEY] = {
        key: CONFIG_PRIMARY_KEY,
        value: snapshot,
    };
}

function clearGateConfigHandoff(): void {
    delete (globalThis as Record<string, unknown>)[GATE_CONFIG_HANDOFF_KEY];
}

function isTransientModuleImportError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as {name?: unknown; message?: unknown};
    return candidate.name === 'TypeError'
        && typeof candidate.message === 'string'
        && TRANSIENT_MODULE_IMPORT_ERROR_PATTERN.test(candidate.message);
}

/** 默认内容运行时加载器；重试时优先通过构建期注入的缓存穿透加载器绕过 WebKit 失败模块映射表。 */
export function loadDefaultContentRuntime(attempt = 0): Promise<ContentRuntimeModule> {
    if (attempt > 0) {
        const retryImporter = (globalThis as Record<string, unknown>)[CONTENT_RUNTIME_RETRY_IMPORTER_KEY];
        if (typeof retryImporter === 'function') {
            return (retryImporter as (query: string) => Promise<ContentRuntimeModule>)(`?fr_retry=${attempt}`);
        }
    }
    return import('./runtime');
}

function createGateDocumentToken(): string {
    return `gate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function readDefaultBrowser(): GateBrowserLike | undefined {
    const scope = globalThis as {browser?: unknown; chrome?: unknown};
    return (scope.browser ?? scope.chrome) as GateBrowserLike | undefined;
}

/** 内容脚本门控入口：过滤非支持文档、关闭/禁用态延后加载 runtime，并在恢复或用户操作时无缝唤醒。 */
export async function startContentLoaderGate(
    ctx: ContentScriptContext,
    capabilities?: BrowserCapabilities,
    deps?: ContentLoaderGateDeps,
): Promise<void> {
    const pageDocument = deps && 'document' in deps ? deps.document : document;
    if (ctx.isInvalid || shouldSkipContentDocument(pageDocument)) return;

    const loadRuntime = deps?.loadRuntime ?? loadDefaultContentRuntime;
    if (import.meta.env.BROWSER === 'userscript') {
        const runtimeModule = await loadRuntime();
        if (!ctx.isInvalid) await runtimeModule.startContentApp(ctx, capabilities);
        return;
    }

    const pageWindow = deps?.window ?? window;
    const gateBrowser = deps && 'browser' in deps ? deps.browser : readDefaultBrowser();
    const getHref = (): string => pageWindow.location?.href ?? '';

    let disposed = false;
    let bootPromise: Promise<void> | null = null;
    let pendingRetryCancel: (() => void) | null = null;
    const pendingMessages: PendingRuntimeMessage[] = [];
    const gateDocumentToken = createGateDocumentToken();
    const retryDelays = deps?.retryDelaysMs ?? RUNTIME_IMPORT_RETRY_DELAYS_MS;

    let storageChangedListener: ((changes: Record<string, GateStorageChange>, areaName: string) => void) | null = null;
    let runtimeMessageListener: ContentRuntimeMessageHandler | null = null;
    let pagehideListener: ((event: Event) => void) | null = null;
    let detachInvalidated: (() => void) | null = null;

    const storageOnChanged = gateBrowser?.storage?.onChanged;
    const runtimeOnMessage = gateBrowser?.runtime?.onMessage;

    const removeStorageListener = (): void => {
        if (!storageChangedListener) return;
        const listener = storageChangedListener;
        storageChangedListener = null;
        try { storageOnChanged!.removeListener(listener); } catch { /* 上下文失效时忽略注销异常。 */ }
    };

    const removeRuntimeMessageListener = (): void => {
        if (!runtimeMessageListener) return;
        const listener = runtimeMessageListener;
        runtimeMessageListener = null;
        try { runtimeOnMessage!.removeListener(listener); } catch { /* 上下文失效时忽略注销异常。 */ }
    };

    const detachLifecycleListeners = (): void => {
        if (pagehideListener) {
            pageWindow.removeEventListener('pagehide', pagehideListener);
            pagehideListener = null;
        }
        if (detachInvalidated) {
            detachInvalidated();
            detachInvalidated = null;
        }
    };

    const replySafely = (sendResponse: (response?: unknown) => void, payload: unknown): void => {
        try {
            sendResponse(payload);
        } catch {
            // 已关闭的消息通道可能同步抛错，继续投递其余排队消息。
        }
    };

    const flushPendingMessages = (
        handler: ContentRuntimeMessageHandler | null,
        fallbackStatus: 'unavailable' | 'failed',
    ): void => {
        const queued = pendingMessages.splice(0);
        for (const item of queued) {
            if (!handler) {
                replySafely(item.sendResponse, {status: fallbackStatus});
                continue;
            }
            const safeSendResponse = (response?: unknown): void => {
                replySafely(item.sendResponse, response);
            };
            const handled = handler(item.message, item.sender, safeSendResponse);
            if (!handled) replySafely(item.sendResponse, undefined);
        }
    };

    const disposeGate = (): void => {
        if (disposed) return;
        disposed = true;
        pendingRetryCancel?.();
        clearGateConfigHandoff();
        removeStorageListener();
        removeRuntimeMessageListener();
        detachLifecycleListeners();
        flushPendingMessages(null, 'unavailable');
    };

    pagehideListener = (event: Event): void => {
        if (!event.isTrusted) return;
        if (!(event as PageTransitionEvent).persisted || bootPromise) disposeGate();
    };
    pageWindow.addEventListener('pagehide', pagehideListener);
    const detach = ctx.onInvalidated(disposeGate);
    if (typeof detach === 'function') detachInvalidated = detach;

    const finishBoot = (
        handler: ContentRuntimeMessageHandler | null,
        fallbackStatus: 'unavailable' | 'failed',
    ): void => {
        removeRuntimeMessageListener();
        detachLifecycleListeners();
        flushPendingMessages(handler, fallbackStatus);
    };

    const waitForRetry = (delayMs: number): Promise<boolean> => new Promise((resolve) => {
        const timer = setTimeout(() => {
            pendingRetryCancel = null;
            resolve(!disposed && !ctx.isInvalid);
        }, delayMs);
        pendingRetryCancel = () => {
            clearTimeout(timer);
            pendingRetryCancel = null;
            resolve(false);
        };
    });

    const loadRuntimeWithRetry = async (): Promise<ContentRuntimeModule | null> => {
        for (let attempt = 0; ; attempt += 1) {
            try {
                return await loadRuntime(attempt);
            } catch (error) {
                if (disposed || ctx.isInvalid) return null;
                const delay = retryDelays[attempt];
                if (delay === undefined || !isTransientModuleImportError(error)) throw error;
                const canRetry = await waitForRetry(delay);
                if (!canRetry) return null;
            }
        }
    };

    let attachStorageListener: () => void = () => undefined;

    const wakeAndBoot = (rethrow: boolean, handoffSnapshot?: GateConfigSnapshot): Promise<void> => {
        removeStorageListener();
        if (handoffSnapshot) storeGateConfigHandoff(handoffSnapshot);
        else clearGateConfigHandoff();
        bootPromise = (async () => {
            let runtimeHandler: ContentRuntimeMessageHandler | null = null;
            try {
                const runtimeModule = await loadRuntimeWithRetry();
                if (!runtimeModule || disposed || ctx.isInvalid) {
                    clearGateConfigHandoff();
                    finishBoot(null, 'unavailable');
                    return;
                }
                await runtimeModule.startContentApp(ctx, capabilities, (handler) => {
                    runtimeHandler = handler;
                    removeRuntimeMessageListener();
                });
                clearGateConfigHandoff();
                finishBoot(runtimeHandler, 'unavailable');
            } catch (error) {
                clearGateConfigHandoff();
                if (!rethrow && !disposed && !ctx.isInvalid && !runtimeHandler) {
                    bootPromise = null;
                    attachStorageListener();
                    flushPendingMessages(null, 'failed');
                    return;
                }
                finishBoot(null, 'failed');
                if (rethrow && !disposed && !ctx.isInvalid) throw error;
            }
        })();
        return bootPromise;
    };

    const initialRead = await readGateConfigSnapshot(gateBrowser);
    if (disposed || ctx.isInvalid) {
        disposeGate();
        return;
    }
    const initialSnapshot = initialRead?.snapshot ?? null;

    const parkedState = {
        globalOff: initialSnapshot?.on === false,
        siteDisabled: initialSnapshot ? isSiteDisabledInGate(getHref(), initialSnapshot.disabledExtensionDomains) : false,
    };

    if (!parkedState.globalOff && !parkedState.siteDisabled) {
        await wakeAndBoot(true, initialRead?.fullPrimarySnapshot ? initialRead.snapshot : undefined);
        return;
    }

    let hasReportedSiteDisabled = false;
    const reportSiteDisabled = (isDisabled: boolean): void => {
        if (!isDisabled && !hasReportedSiteDisabled) return;
        hasReportedSiteDisabled = isDisabled;
        const sendMessage = gateBrowser?.runtime?.sendMessage;
        if (typeof sendMessage !== 'function') return;
        try {
            void Promise.resolve(sendMessage.call(gateBrowser!.runtime, {
                type: 'siteExtensionDisabledState',
                isDisabled,
            })).catch(() => undefined);
        } catch {
            // 站点停用状态上报失败不能阻断门控驻留。
        }
    };

    const updateParkedState = (nextGlobalOff: boolean, nextSiteDisabled: boolean, handoffSnapshot?: GateConfigSnapshot): void => {
        parkedState.globalOff = nextGlobalOff;
        if (nextSiteDisabled !== parkedState.siteDisabled) {
            parkedState.siteDisabled = nextSiteDisabled;
            reportSiteDisabled(nextSiteDisabled);
        }
        if (!parkedState.globalOff && !parkedState.siteDisabled) {
            void wakeAndBoot(false, handoffSnapshot);
        }
    };

    const applySnapshotAndMaybeWake = (snapshot: GateConfigSnapshot, fullPrimarySnapshot = false): void => {
        updateParkedState(
            snapshot.on === false,
            isSiteDisabledInGate(getHref(), snapshot.disabledExtensionDomains),
            fullPrimarySnapshot ? snapshot : undefined,
        );
    };

    const recheckFromStore = async (): Promise<void> => {
        if (bootPromise) return;
        const nextRead = await readGateConfigSnapshot(gateBrowser);
        if (disposed || ctx.isInvalid || bootPromise) return;
        if (!nextRead) {
            void wakeAndBoot(false);
            return;
        }
        applySnapshotAndMaybeWake(nextRead.snapshot, nextRead.fullPrimarySnapshot);
    };

    reportSiteDisabled(parkedState.siteDisabled);
    const dispatchTarget = pageDocument as (GateDocumentLike & {
        dispatchEvent?: (event: Event) => boolean;
        defaultView?: {CustomEvent?: typeof CustomEvent};
    }) | null | undefined;
    const EventCtor = dispatchTarget?.defaultView?.CustomEvent ?? CustomEvent;
    if (typeof dispatchTarget?.dispatchEvent === 'function') {
        dispatchTarget.dispatchEvent(new EventCtor('fluentread-shadow-bridge-dispose'));
    }

    attachStorageListener = (): void => {
        if (!storageOnChanged || storageChangedListener) return;
        storageChangedListener = (changes, areaName) => {
            if (ctx.isInvalid || areaName !== 'local') return;
            for (const key of CONFIG_SNAPSHOT_KEYS) {
                if (Object.prototype.hasOwnProperty.call(changes, key)) {
                    const nextValue = changes[key].newValue;
                    if (isPlainRecord(nextValue)) {
                        applySnapshotAndMaybeWake(nextValue);
                    } else {
                        void recheckFromStore();
                    }
                    return;
                }
            }
            const hasOn = Object.prototype.hasOwnProperty.call(changes, 'on');
            const hasDomains = Object.prototype.hasOwnProperty.call(changes, 'disabledExtensionDomains');
            if (!hasOn && !hasDomains) return;
            updateParkedState(
                hasOn ? changes.on.newValue === false : parkedState.globalOff,
                hasDomains ? isSiteDisabledInGate(getHref(), changes.disabledExtensionDomains.newValue) : parkedState.siteDisabled,
            );
        };
        storageOnChanged.addListener(storageChangedListener);
    };
    attachStorageListener();

    if (runtimeOnMessage) {
        runtimeMessageListener = (message, sender, sendResponse) => {
            if (ctx.isInvalid || !isPlainRecord(message)) return false;
            const type = message.type;
            if (typeof type !== 'string') return false;
            if (type === CONFIG_STORAGE_CHANGED_MESSAGE && message.key === CONFIG_PRIMARY_KEY) {
                clearGateConfigHandoff();
                void recheckFromStore();
                return false;
            }
            if (bootPromise) {
                if (WAKE_UP_ACTION_TYPES.has(type) || QUERY_MESSAGE_TYPES.has(type)) {
                    pendingMessages.push({message, sender, sendResponse});
                    return true;
                }
                return false;
            }
            if (type === 'getFullPageTranslationState') {
                if (message.unchangedQueries !== undefined) {
                    sendResponse({status: 'unavailable', reason: 'query-unavailable'});
                    return true;
                }
                sendResponse({
                    status: 'success',
                    documentToken: gateDocumentToken,
                    isTranslated: false,
                    isSiteDisabled: parkedState.siteDisabled,
                    toolbarStatus: 'idle',
                });
                return true;
            }
            if (type === 'GET_INFORMATION_HIGHLIGHT_STATE') {
                sendResponse({
                    success: true,
                    state: {
                        enabled: false,
                        phase: 'idle',
                        sessionId: '0',
                        processedParagraphs: 0,
                        queuedParagraphs: 0,
                        highlightedSpans: 0,
                        mode: 'smart',
                    },
                });
                return true;
            }
            if (type === 'getPageTranslationFontState') {
                sendResponse({status: parkedState.globalOff ? 'unavailable' : 'disabled'});
                return true;
            }
            if (type === 'translationCacheCleared') {
                sendResponse({status: 'success'});
                return true;
            }
            if (type === 'updateSiteExtensionDisabled') {
                if (typeof message.isDisabled !== 'boolean') return false;
                parkedState.siteDisabled = message.isDisabled;
                reportSiteDisabled(message.isDisabled);
                if (message.isDisabled || parkedState.globalOff) {
                    sendResponse({status: 'success'});
                    return true;
                }
                pendingMessages.push({message, sender, sendResponse});
                void wakeAndBoot(false);
                return true;
            }
            if (WAKE_UP_ACTION_TYPES.has(type)) {
                pendingMessages.push({message, sender, sendResponse});
                void wakeAndBoot(false);
                return true;
            }
            return false;
        };
        runtimeOnMessage.addListener(runtimeMessageListener);
    }
}
