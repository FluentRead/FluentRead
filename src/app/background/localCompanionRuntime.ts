/**
 * @file src/app/background/localCompanionRuntime.ts
 * 文件职责：在扩展 Background Service Worker 上下文中装配 Local Companion 消息处理器，确保所有 127.0.0.1 回环请求统一由后台发出并豁免 Chrome 145+ LNA。
 * 主要内容：使用 isTrustedSettingsSender 严格校验仅扩展设置页可调用 status/test/pair/unpair/updatePrefs 动作；将配对令牌与伴侣偏好隔离持久化到 browser.storage.local 独立键，永不进入通用 Config 或同步至云端。
 * 模块边界：后台组合根处理器，依赖 core/config/localCompanion、platform/local-companion/client 与 services/local-companion/router，不访问网页 DOM 或暴露明文云端 API Key。
 */

import browser from 'webextension-polyfill';
import {
    DEFAULT_LOCAL_COMPANION_PREFERENCES,
    LOCAL_COMPANION_MESSAGE_TYPE,
    LOCAL_COMPANION_PAIRING_STORAGE_KEY,
    LOCAL_COMPANION_PREFS_STORAGE_KEY,
    normalizeLocalCompanionPreferences,
    type LocalCompanionPreferences,
} from '@/src/core/config/localCompanion';
import {
    createLocalCompanionClient,
    LocalCompanionError,
    type LocalCompanionTokenStore,
} from '@/src/platform/local-companion/client';
import {
    createLocalCompanionRouter,
    type LocalCompanionPreferencesStore,
    type LocalCompanionRouter,
    type LocalCompanionStatusSnapshot,
} from '@/src/services/local-companion/router';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {isTrustedSettingsSender} from './handlers/trustedSettingsSender';
import type {ConfigPersistenceContext} from './handlers/configPersistence';

export type LocalCompanionAction = 'status' | 'test' | 'pair' | 'unpair' | 'updatePrefs';

export interface LocalCompanionRuntimeMessage {
    readonly type: typeof LOCAL_COMPANION_MESSAGE_TYPE;
    readonly action?: unknown;
    readonly code?: unknown;
    readonly patch?: unknown;
}

export type LocalCompanionRuntimeResponse =
    | {readonly success: true; readonly snapshot: LocalCompanionStatusSnapshot}
    | {readonly success: false; readonly code: string; readonly error: string};

function createBrowserTokenStore(): LocalCompanionTokenStore {
    return {
        async read() {
            const stored = await browser.storage.local.get(LOCAL_COMPANION_PAIRING_STORAGE_KEY);
            const raw = stored[LOCAL_COMPANION_PAIRING_STORAGE_KEY];
            return typeof raw === 'string' && raw.length <= 256 ? raw : undefined;
        },
        async write(token: string) {
            await browser.storage.local.set({[LOCAL_COMPANION_PAIRING_STORAGE_KEY]: token});
        },
        async clear() {
            await browser.storage.local.remove(LOCAL_COMPANION_PAIRING_STORAGE_KEY);
        },
    };
}

function createBrowserPrefsStore(): LocalCompanionPreferencesStore {
    return {
        async read() {
            const stored = await browser.storage.local.get(LOCAL_COMPANION_PREFS_STORAGE_KEY);
            const raw = stored[LOCAL_COMPANION_PREFS_STORAGE_KEY];
            return raw ? normalizeLocalCompanionPreferences(raw) : DEFAULT_LOCAL_COMPANION_PREFERENCES;
        },
        async write(next: LocalCompanionPreferences) {
            await browser.storage.local.set({[LOCAL_COMPANION_PREFS_STORAGE_KEY]: next});
        },
    };
}

export interface LocalCompanionHandlerDeps {
    readonly router?: LocalCompanionRouter;
    readonly isTrustedSender?: (sender: ConfigPersistenceContext['sender']) => boolean;
}

/** 创建仅面向受信任设置页开放的 Local Companion 后台消息处理器。 */
export function createLocalCompanionHandler<TContext extends ConfigPersistenceContext = ConfigPersistenceContext>(
    deps: LocalCompanionHandlerDeps = {},
): BackgroundMessageHandler<TContext, LocalCompanionRuntimeMessage> {
    let defaultRouter: LocalCompanionRouter | undefined;
    const getRouter = (): LocalCompanionRouter => {
        if (deps.router) return deps.router;
        if (!defaultRouter) {
            const client = createLocalCompanionClient({
                tokenStore: createBrowserTokenStore(),
                browserTarget: import.meta.env?.BROWSER,
            });
            defaultRouter = createLocalCompanionRouter({
                client,
                prefsStore: createBrowserPrefsStore(),
            });
        }
        return defaultRouter;
    };

    const isTrusted = deps.isTrustedSender ?? ((sender) =>
        isTrustedSettingsSender(sender, browser.runtime.id, browser.runtime.getURL('/options.html')));

    return {
        type: LOCAL_COMPANION_MESSAGE_TYPE,
        async handle(message, context): Promise<LocalCompanionRuntimeResponse> {
            if (!isTrusted(context.sender)) {
                return {success: false, code: 'untrusted-sender', error: '仅允许扩展设置页面管理本地算力伴侣'};
            }

            const router = getRouter();
            try {
                if (message.action === 'status') {
                    return {success: true, snapshot: await router.getStatusSnapshot(false)};
                }
                if (message.action === 'test') {
                    return {success: true, snapshot: await router.testConnection()};
                }
                if (message.action === 'pair' && typeof message.code === 'string') {
                    return {success: true, snapshot: await router.pair(message.code)};
                }
                if (message.action === 'unpair') {
                    return {success: true, snapshot: await router.unpair()};
                }
                if (message.action === 'updatePrefs' && message.patch && typeof message.patch === 'object' && !Array.isArray(message.patch)) {
                    return {
                        success: true,
                        snapshot: await router.updatePreferences(message.patch as Partial<LocalCompanionPreferences>),
                    };
                }
                return {success: false, code: 'invalid-action', error: '无效的本地算力伴侣操作'};
            } catch (error) {
                if (error instanceof LocalCompanionError) {
                    return {success: false, code: error.code, error: error.message};
                }
                return {success: false, code: 'unreachable', error: '无法连接本地算力伴侣'};
            }
        },
    };
}
