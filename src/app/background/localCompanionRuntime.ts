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

let backgroundRouter: LocalCompanionRouter | undefined;
let backgroundClientInvalidate: (() => void) | undefined;
let cachedCompanionEnabled = false;
let storageListenerInstalled = false;

function installStorageInvalidationListener(): void {
    if (storageListenerInstalled) return;
    const onChanged = (browser as {storage?: {onChanged?: {addListener?: (cb: (changes: Record<string, {newValue?: unknown}>, area: string) => void) => void}}}).storage?.onChanged;
    if (typeof onChanged?.addListener !== 'function') return;
    storageListenerInstalled = true;
    onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        const prefsChange = changes[LOCAL_COMPANION_PREFS_STORAGE_KEY];
        if (prefsChange) {
            cachedCompanionEnabled = prefsChange.newValue
                ? normalizeLocalCompanionPreferences(prefsChange.newValue).enabled
                : false;
            backgroundRouter?.invalidateCache?.();
        }
        if (LOCAL_COMPANION_PAIRING_STORAGE_KEY in changes) {
            backgroundClientInvalidate?.();
            backgroundRouter?.invalidateCache?.();
        }
    });
}

function createTrackedBrowserPrefsStore(): LocalCompanionPreferencesStore {
    const base = createBrowserPrefsStore();
    return {
        async read() {
            const prefs = await base.read();
            cachedCompanionEnabled = prefs.enabled;
            return prefs;
        },
        async write(next: LocalCompanionPreferences) {
            await base.write(next);
            cachedCompanionEnabled = next.enabled;
        },
    };
}

/** 同步快速读取最近已知的 Local Companion 启用状态，未启用时零异步开销直接走浏览器端侧。 */
export function isCompanionEnabledFast(): boolean {
    return cachedCompanionEnabled;
}

/** 获取进程级单例 Local Companion 后台路由器，并在存储变更时自动失效缓存。 */
export function getBackgroundLocalCompanionRouter(): LocalCompanionRouter {
    installStorageInvalidationListener();
    if (!backgroundRouter) {
        const client = createLocalCompanionClient({
            tokenStore: createBrowserTokenStore(),
            browserTarget: import.meta.env?.BROWSER,
        });
        backgroundClientInvalidate = () => client.invalidateTokenCache?.();
        backgroundRouter = createLocalCompanionRouter({
            client,
            prefsStore: createTrackedBrowserPrefsStore(),
        });
    }
    return backgroundRouter;
}

/** 仅用于测试重置单例缓存状态。 */
export function resetBackgroundLocalCompanionRuntime(): void {
    backgroundRouter?.invalidateCache?.();
    backgroundRouter = undefined;
    backgroundClientInvalidate = undefined;
    cachedCompanionEnabled = false;
    storageListenerInstalled = false;
}

export interface LocalCompanionHandlerDeps {
    readonly router?: LocalCompanionRouter;
    readonly isTrustedSender?: (sender: ConfigPersistenceContext['sender']) => boolean;
}

/** 创建仅面向受信任设置页开放的 Local Companion 后台消息处理器。 */
export function createLocalCompanionHandler<TContext extends ConfigPersistenceContext = ConfigPersistenceContext>(
    deps: LocalCompanionHandlerDeps = {},
): BackgroundMessageHandler<TContext, LocalCompanionRuntimeMessage> {
    const getRouter = (): LocalCompanionRouter => deps.router ?? getBackgroundLocalCompanionRouter();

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
