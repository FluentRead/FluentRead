/**
 * @file src/app/background/thunderbirdMessageRuntime.ts
 * 文件职责：在 Thunderbird 中把现有全文翻译内容脚本接入邮件阅读窗口与邮件工具栏按钮。
 * 主要内容：注册邮件显示脚本并在启动期先探测接收端再按需补注入已打开邮件；按标签页串行化邮件工具栏点击，缺少接收端时注入脚本并带退避轮询就绪状态；优先监听 `onMessagesDisplayed`（缺失时回退 `onMessageDisplayed`）重置状态并同步角标，在标签页关闭时清理内存状态。
 * 模块边界：只适配 Thunderbird MailExtension API、共享标签页状态仓库与现有 content 消息协议，不读取邮件原文、不发起翻译请求，也不改变浏览器版 manifest。
 */

import {normalizeTranslationToolbarStatus, type TranslationToolbarStatus} from '@/src/features/full-page-translation/toolbarStatus';
import type {TabTranslationStateStore} from './tabTranslationState';

export const THUNDERBIRD_MESSAGE_CONTENT_SCRIPT = 'content-scripts/content.js';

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
    tabTranslationStates?: Pick<TabTranslationStateStore, 'get' | 'reset' | 'delete'>;
    onStateChanged?: (tabId: number) => void;
    wait?: (ms: number) => Promise<void>;
}

export interface ThunderbirdMessageRuntime {
    readonly isSupported: boolean;
    update(tabId: number): Promise<void>;
}

interface TranslationStateReply {
    status?: string;
    isTranslated?: boolean;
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

async function hasDisplayedMessage(api: ThunderbirdMessageApi, tabId: number): Promise<boolean> {
    if (typeof api.messageDisplay?.getDisplayedMessages === 'function') {
        const result = await api.messageDisplay.getDisplayedMessages(tabId);
        if (Array.isArray(result)) return result.length > 0;
        if (result && typeof result === 'object' && Array.isArray((result as {messages?: unknown[]}).messages)) {
            return (result as {messages: unknown[]}).messages.length > 0;
        }
        return Boolean(result);
    }
    if (typeof api.messageDisplay?.getDisplayedMessage === 'function') {
        return Boolean(await api.messageDisplay.getDisplayedMessage(tabId));
    }
    return true;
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
            if (isStale()) return;
            const queryState = () => api.tabs.sendMessage(tabId, {
                type: 'getFullPageTranslationState',
            }) as Promise<TranslationStateReply | undefined>;
            let state: TranslationStateReply | undefined;
            try {
                state = await queryState();
            } catch (initialError) {
                if (isStale()) return;
                if (typeof api.tabs.executeScript !== 'function') throw initialError;
                await api.tabs.executeScript(tabId, {file: THUNDERBIRD_MESSAGE_CONTENT_SCRIPT});
                state = await queryStateAfterInject(queryState, isStale, wait);
            }
            if (isStale() || state?.status !== 'success') return;
            await api.tabs.sendMessage(tabId, {
                type: 'contextMenuTranslate',
                action: state.isTranslated ? 'restore' : 'fullPage',
            });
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
