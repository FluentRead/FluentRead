/**
 * @file src/app/background/thunderbirdMessageRuntime.ts
 * 文件职责：在 Thunderbird 中把现有全文翻译内容脚本接入邮件阅读窗口、邮件工具栏按钮与主工具栏 Popup 兜底注入。
 * 主要内容：注册邮件显示脚本并在启动期先探测接收端再按需补注入已打开邮件；按标签页串行化邮件工具栏点击，缺少接收端时注入脚本并带退避轮询就绪状态；为 Popup 提供同源校验、邮件显示校验、按需注入及角标同步的后台翻译处理器；优先监听 `onMessagesDisplayed`（缺失时回退 `onMessageDisplayed`）重置状态并同步角标，在标签页关闭时清理内存状态。
 * 模块边界：只适配 Thunderbird MailExtension API、共享标签页状态仓库与现有 content 消息协议，不读取邮件原文、不发起翻译请求，也不改变浏览器版 manifest。
 */

import {normalizeTranslationToolbarStatus, type TranslationToolbarStatus} from '@/src/features/full-page-translation/toolbarStatus';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import type {TabTranslationStateStore} from './tabTranslationState';

export const THUNDERBIRD_MESSAGE_CONTENT_SCRIPT = 'content-scripts/content.js';
export const THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE = 'thunderbirdTranslateMessageTab' as const;

interface MessageDisplayScriptRegistration {
    register(options: {
        js: Array<{file: string}>;
        runAt: 'document_start';
    }): Promise<unknown>;
}

interface MessageDisplayAction {
    onClicked: {addListener(listener: (tab: {id?: number}) => void): void};
    setBadgeText?(details: {tabId: number; text: string}): Promise<void> | void;
    setBadgeBackgroundColor?(details: {tabId: number; color: string}): Promise<void> | void;
    setBadgeTextColor?(details: {tabId: number; color: string}): Promise<void> | void;
}

interface MessageDisplayApi {
    getDisplayedMessages?(tabId: number): Promise<unknown>;
    getDisplayedMessage?(tabId: number): Promise<unknown>;
    onMessageDisplayed?: {addListener(listener: (tab: {id?: number}) => void): void};
    onMessagesDisplayed?: {addListener(listener: (tab: {id?: number}) => void): void};
}

interface MailTabs {
    get?(tabId: number): Promise<{id?: number; type?: string} | undefined>;
    query?(queryInfo: Record<string, unknown>): Promise<Array<{id?: number; type?: string}>>;
    executeScript?(tabId: number, details: {file: string}): Promise<unknown>;
    sendMessage(tabId: number, message: {type: string; action?: 'fullPage' | 'restore'}): Promise<unknown>;
    onRemoved?: {addListener(listener: (tabId: number) => void): void};
}

export interface ThunderbirdMessageApi {
    messageDisplayScripts?: MessageDisplayScriptRegistration;
    messageDisplayAction?: MessageDisplayAction;
    messageDisplay?: MessageDisplayApi;
    tabs: MailTabs;
}

export type ThunderbirdWarn = (message: string, error: unknown) => void;

export interface ThunderbirdMessageRuntimeOptions {
    warn?: ThunderbirdWarn;
    tabTranslationStates?: Pick<TabTranslationStateStore, 'get' | 'reset' | 'delete'> & Partial<Pick<TabTranslationStateStore, 'setTranslated'>>;
    onStateChanged?: (tabId: number) => void;
    wait?: (ms: number) => Promise<void>;
}

export interface ThunderbirdMessageRuntime {
    readonly isSupported: boolean;
    update(tabId: number): Promise<void>;
}

export interface ThunderbirdTranslateMessageTabMessage {
    type: typeof THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE;
    tabId?: unknown;
    action?: unknown;
}

export interface ThunderbirdPopupTranslateContext {
    sender?: {
        id?: string;
        url?: string;
    };
}

export interface ThunderbirdPopupTranslateOptions {
    runtimeId: string;
    extensionOrigin?: string;
    tabTranslationStates?: Pick<TabTranslationStateStore, 'setTranslated'>;
    onStateChanged?: (tabId: number) => void;
    wait?: (ms: number) => Promise<void>;
    warn?: ThunderbirdWarn;
}

interface TranslationStateReply {
    status?: string;
    isTranslated?: boolean;
    action?: unknown;
    documentToken?: unknown;
    toolbarStatus?: unknown;
    diagnostic?: unknown;
}

const BADGES = {
    translating: {text: '…', color: '#2563eb'},
    translated: {text: '✓', color: '#15803d'},
    error: {text: '!', color: '#b45309'},
} as const;

const MAIL_TAB_TYPES = new Set(['mail', 'messageDisplay']);
const INJECT_READY_RETRY_DELAYS_MS = [50, 100, 150, 250, 400] as const;

function defaultWait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMissingReceiverError(error: unknown): boolean {
    const message = typeof error === 'string'
        ? error
        : error && typeof error === 'object' && typeof (error as {message?: unknown}).message === 'string'
            ? (error as {message: string}).message
            : '';
    return /receiving end does not exist|could not establish connection/iu.test(message);
}

async function queryStateAfterInject(
    queryState: () => Promise<TranslationStateReply | undefined>,
    isStale: () => boolean,
    wait: (ms: number) => Promise<void>,
): Promise<TranslationStateReply | undefined> {
    for (let attempt = 0; ; attempt += 1) {
        if (isStale()) return undefined;
        try {
            return await queryState();
        } catch (error) {
            if (isStale()) return undefined;
            if (!isMissingReceiverError(error) || attempt >= INJECT_READY_RETRY_DELAYS_MS.length) {
                throw error;
            }
            await wait(INJECT_READY_RETRY_DELAYS_MS[attempt]);
        }
    }
}

function isValidTabId(tabId: unknown): tabId is number {
    return typeof tabId === 'number' && Number.isInteger(tabId) && tabId >= 0;
}

function extractDisplayedMessageKey(value: unknown): string | null {
    if (Array.isArray(value)) {
        if (value.length === 0) return null;
        const first = value[0] as {id?: unknown} | undefined;
        return first && (typeof first.id === 'number' || typeof first.id === 'string') ? `id:${first.id}` : 'displayed';
    }
    if (value && typeof value === 'object') {
        const record = value as {messages?: unknown; id?: unknown};
        if (Array.isArray(record.messages)) return extractDisplayedMessageKey(record.messages);
        return typeof record.id === 'number' || typeof record.id === 'string' ? `id:${record.id}` : 'displayed';
    }
    return value ? 'displayed' : null;
}

async function getDisplayedMessageKey(api: ThunderbirdMessageApi, tabId: number): Promise<string | null> {
    if (typeof api.messageDisplay?.getDisplayedMessages === 'function') {
        return extractDisplayedMessageKey(await api.messageDisplay.getDisplayedMessages(tabId));
    }
    if (typeof api.messageDisplay?.getDisplayedMessage === 'function') {
        return extractDisplayedMessageKey(await api.messageDisplay.getDisplayedMessage(tabId));
    }
    return 'unknown';
}

async function hasDisplayedMessage(api: ThunderbirdMessageApi, tabId: number): Promise<boolean> {
    return (await getDisplayedMessageKey(api, tabId)) !== null;
}

async function ensureMessageContentScriptState(
    api: ThunderbirdMessageApi,
    tabId: number,
    isStale: () => boolean,
    wait: (ms: number) => Promise<void>,
): Promise<TranslationStateReply | undefined> {
    if (isStale()) return undefined;
    const queryState = () => api.tabs.sendMessage(tabId, {
        type: 'getFullPageTranslationState',
    }) as Promise<TranslationStateReply | undefined>;
    try {
        return await queryState();
    } catch (initialError) {
        if (isStale()) return undefined;
        if (typeof api.tabs.executeScript !== 'function') throw initialError;
        await api.tabs.executeScript(tabId, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT});
        return await queryStateAfterInject(queryState, isStale, wait);
    }
}

/** 供 Thunderbird 主工具栏 Popup 在内容脚本尚未注入时复用同一按需注入、重试与角标同步链路。 */
export function createThunderbirdPopupTranslateHandler<TContext extends ThunderbirdPopupTranslateContext>(
    api: ThunderbirdMessageApi,
    options: ThunderbirdPopupTranslateOptions,
): BackgroundMessageHandler<TContext, ThunderbirdTranslateMessageTabMessage> {
    const wait = options.wait ?? defaultWait;
    const warn: ThunderbirdWarn = options.warn ?? ((message, error) => console.warn(message, error));
    return {
        type: THUNDERBIRD_TRANSLATE_MESSAGE_TAB_TYPE,
        async handle(message, context) {
            const sender = context.sender;
            if (!sender || sender.id !== options.runtimeId) {
                return {status: 'unavailable', reason: 'untrusted-sender'};
            }
            if (options.extensionOrigin && (typeof sender.url !== 'string' || !sender.url.startsWith(options.extensionOrigin))) {
                return {status: 'unavailable', reason: 'untrusted-sender'};
            }
            if (!api.messageDisplayScripts || !api.messageDisplayAction) {
                return {status: 'unavailable', reason: 'unsupported'};
            }
            if (!isValidTabId(message.tabId)) {
                return {status: 'unavailable', reason: 'invalid-tab'};
            }
            const action = message.action;
            if (action !== 'fullPage' && action !== 'restore') {
                return {status: 'unavailable', reason: 'invalid-action'};
            }
            const tabId = message.tabId;
            try {
                if (typeof api.tabs.get === 'function') {
                    const tab = await api.tabs.get(tabId);
                    if (!tab || (tab.type && !MAIL_TAB_TYPES.has(tab.type))) {
                        return {status: 'unavailable', reason: 'not-mail-tab'};
                    }
                }
                const initialMessageKey = await getDisplayedMessageKey(api, tabId);
                if (initialMessageKey === null) {
                    return {status: 'unavailable', reason: 'no-displayed-message'};
                }
                const state = await ensureMessageContentScriptState(api, tabId, () => false, wait);
                if (state?.status === 'disabled') return state;
                if (state?.status !== 'success') {
                    return {status: 'unavailable', reason: 'no-receiver'};
                }
                const currentMessageKey = await getDisplayedMessageKey(api, tabId);
                if (currentMessageKey === null || (initialMessageKey !== 'unknown' && currentMessageKey !== initialMessageKey)) {
                    return {status: 'unavailable', reason: 'stale-message'};
                }
                const response = await api.tabs.sendMessage(tabId, {
                    type: 'contextMenuTranslate',
                    action,
                }) as TranslationStateReply | undefined;
                if (response?.status === 'success' && typeof response.isTranslated === 'boolean') {
                    const toolbarStatus = response.toolbarStatus === undefined
                        ? (response.isTranslated ? 'translating' : 'idle')
                        : normalizeTranslationToolbarStatus(response.toolbarStatus);
                    options.tabTranslationStates?.setTranslated(tabId, response.isTranslated, toolbarStatus);
                    options.onStateChanged?.(tabId);
                }
                return response ?? {status: 'unavailable', reason: 'empty-response'};
            } catch (error) {
                if (!isMissingReceiverError(error)) {
                    warn('[FluentRead] Thunderbird Popup 邮件翻译操作失败', error);
                }
                return {status: 'unavailable', reason: 'no-receiver'};
            }
        },
    };
}

/** 按浏览器能力按需装配 Thunderbird 后台消息处理器，避免非 Thunderbird 环境注册冗余路由。 */
export function createThunderbirdBackgroundHandlers<TContext extends ThunderbirdPopupTranslateContext>(
    capabilities: {browser: string},
    api: ThunderbirdMessageApi,
    options: ThunderbirdPopupTranslateOptions,
): Array<BackgroundMessageHandler<TContext>> {
    return capabilities.browser === 'thunderbird'
        ? [createThunderbirdPopupTranslateHandler<TContext>(api, options) as BackgroundMessageHandler<TContext>]
        : [];
}

/** 邮件正文脚本与按钮使用同一份 FluentRead 消息协议，浏览器版无额外副作用。 */
export function installThunderbirdMessageRuntime(
    api: ThunderbirdMessageApi,
    warnOrOptions?: ThunderbirdWarn | ThunderbirdMessageRuntimeOptions,
): ThunderbirdMessageRuntime {
    if (!api.messageDisplayScripts || !api.messageDisplayAction) {
        return {isSupported: false, update: async () => {}};
    }

    const options: ThunderbirdMessageRuntimeOptions = typeof warnOrOptions === 'function'
        ? {warn: warnOrOptions}
        : (warnOrOptions ?? {});
    const warn: ThunderbirdWarn = options.warn ?? ((message, error) => console.warn(message, error));
    const wait = options.wait ?? defaultWait;
    const {tabTranslationStates, onStateChanged} = options;
    const action = api.messageDisplayAction;

    const tabEpochs = new Map<number, number>();
    const clickQueues = new Map<number, Promise<void>>();
    const badgeQueues = new Map<number, Promise<void>>();
    const badgeVersions = new Map<number, object>();
    const requestedBadges = new Map<number, {status: TranslationToolbarStatus; version: object; job: Promise<void>}>();

    const update = (tabId: number): Promise<void> => {
        if (!isValidTabId(tabId) || !tabTranslationStates || typeof action.setBadgeText !== 'function') {
            return Promise.resolve();
        }
        const state = tabTranslationStates.get(tabId);
        const status: TranslationToolbarStatus = state.isTranslated && !state.isSiteDisabled
            ? normalizeTranslationToolbarStatus(state.toolbarStatus)
            : 'idle';
        const existing = requestedBadges.get(tabId);
        if (existing?.status === status && badgeVersions.get(tabId) === existing.version) {
            return existing.job;
        }
        const version = {};
        badgeVersions.set(tabId, version);
        const job = (badgeQueues.get(tabId) ?? Promise.resolve()).then(async () => {
            if (badgeVersions.get(tabId) !== version) return;
            try {
                if (status !== 'idle') {
                    const badge = BADGES[status];
                    if (typeof action.setBadgeBackgroundColor === 'function') {
                        await action.setBadgeBackgroundColor({tabId, color: badge.color});
                        if (badgeVersions.get(tabId) !== version) return;
                    }
                    if (typeof action.setBadgeTextColor === 'function') {
                        await action.setBadgeTextColor({tabId, color: '#ffffff'});
                        if (badgeVersions.get(tabId) !== version) return;
                    }
                    await action.setBadgeText!({tabId, text: badge.text});
                } else {
                    await action.setBadgeText!({tabId, text: ''});
                }
            } catch (error) {
                if (badgeVersions.get(tabId) === version) {
                    warn('[FluentRead] 更新 Thunderbird 邮件工具栏角标失败', error);
                }
            }
        }).finally(() => {
            if (badgeQueues.get(tabId) === job) badgeQueues.delete(tabId);
            if (requestedBadges.get(tabId)?.job === job) requestedBadges.delete(tabId);
        });
        badgeQueues.set(tabId, job);
        requestedBadges.set(tabId, {status, version, job});
        return job;
    };

    void api.messageDisplayScripts.register({
        js: [{file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT}],
        runAt: 'document_start',
    }).catch((error) => warn('[FluentRead] 注册 Thunderbird 邮件阅读脚本失败', error));

    if (typeof api.tabs.query === 'function' && typeof api.tabs.executeScript === 'function') {
        void (async () => {
            const tabs = await api.tabs.query!({});
            for (const tab of tabs) {
                if (!isValidTabId(tab?.id) || !MAIL_TAB_TYPES.has(tab.type ?? '')) continue;
                try {
                    if (!await hasDisplayedMessage(api, tab.id)) continue;
                    try {
                        await api.tabs.sendMessage(tab.id, {type: 'getFullPageTranslationState'});
                        continue;
                    } catch {
                        // 内容脚本尚未挂载时才按需补注入，避免重复注入打断已运行或自动翻译中的正文脚本。
                    }
                    await api.tabs.executeScript!(tab.id, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT});
                } catch {
                    // 未选中邮件或只读视图无法注入属于预期状态，点击工具栏时仍会按需补注入。
                }
            }
        })().catch(() => {
            // 启动期标签页查询不可用时保持静默，不阻断后续邮件显示事件。
        });
    }

    const handleDisplayedMessageChange = (tab: {id?: number}): void => {
        if (!isValidTabId(tab?.id)) return;
        const tabId = tab.id;
        tabEpochs.set(tabId, (tabEpochs.get(tabId) ?? 0) + 1);
        tabTranslationStates?.reset(tabId);
        requestedBadges.delete(tabId);
        if (onStateChanged) onStateChanged(tabId);
        else void update(tabId);
    };

    if (api.messageDisplay?.onMessagesDisplayed) {
        api.messageDisplay.onMessagesDisplayed.addListener(handleDisplayedMessageChange);
    } else {
        api.messageDisplay?.onMessageDisplayed?.addListener(handleDisplayedMessageChange);
    }

    action.onClicked.addListener((tab) => {
        if (!isValidTabId(tab?.id)) return;
        const tabId = tab.id;
        const epoch = tabEpochs.get(tabId) ?? 0;
        const isStale = () => (tabEpochs.get(tabId) ?? 0) !== epoch;
        const execute = async (): Promise<void> => {
            const state = await ensureMessageContentScriptState(api, tabId, isStale, wait);
            if (isStale() || state?.status !== 'success') return;
            const reply = await api.tabs.sendMessage(tabId, {
                type: 'contextMenuTranslate',
                action: state.isTranslated ? 'restore' : 'fullPage',
            }) as TranslationStateReply | undefined;
            if (!isStale() && reply?.status === 'success' && typeof reply.isTranslated === 'boolean') {
                const toolbarStatus = reply.toolbarStatus === undefined
                    ? (reply.isTranslated ? 'translating' : 'idle')
                    : normalizeTranslationToolbarStatus(reply.toolbarStatus);
                tabTranslationStates?.setTranslated?.(tabId, reply.isTranslated, toolbarStatus);
                if (onStateChanged) onStateChanged(tabId);
                else void update(tabId);
            }
        };
        const job = (clickQueues.get(tabId) ?? Promise.resolve())
            .then(execute)
            .catch((error) => {
                if (!isStale()) warn('[FluentRead] Thunderbird 邮件翻译操作失败', error);
            })
            .finally(() => {
                if (clickQueues.get(tabId) === job) clickQueues.delete(tabId);
            });
        clickQueues.set(tabId, job);
    });

    api.tabs.onRemoved?.addListener((tabId) => {
        tabEpochs.delete(tabId);
        clickQueues.delete(tabId);
        badgeVersions.delete(tabId);
        badgeQueues.delete(tabId);
        requestedBadges.delete(tabId);
        tabTranslationStates?.delete(tabId);
    });

    return {isSupported: true, update};
}
