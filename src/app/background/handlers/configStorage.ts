/**
 * @file src/app/background/handlers/configStorage.ts
 *
 * 文件职责：在后台唯一配置数据库边界为 popup、options、document 与 content 提供受 sender 授权的只读配置记录快照。
 * 主要内容：校验 configStorageRead 消息键、等待配置仓库初始化、限制记录读取权限，在网页快照读取前登记实际通知接收者；网页快照去除凭据与仅供后台使用的计数幂等日志；为 Popup 提供只包含引导状态的启动提示。
 * 模块边界：本文件不直接打开 IndexedDB、不解密记录、不修改配置或广播变化；具体读取端口和扩展 URL 判断由 background composition root 注入。
 */

import {
    CONFIG_INDEXED_DB_KEYS,
    CONFIG_STORAGE_READ_MESSAGE,
    type ConfigIndexedDbKey,
} from '@/src/platform/storage/configStorage';
import {POPUP_BOOTSTRAP_MESSAGE_TYPE, type PopupViewModelV1} from '@/src/core/config/popupViewModel';
import {sanitizeConfigCredentials} from '@/src/core/config/credentials';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import type {ConfigPersistenceContext} from './configPersistence';

const CREDENTIAL_KEYS = new Set<ConfigIndexedDbKey>([
    'local:credentials',
    'session:credentials',
]);

export interface ConfigStorageReadMessage {
    type: typeof CONFIG_STORAGE_READ_MESSAGE;
    key?: unknown;
}

export interface ConfigStorageReadResponse {
    success: true;
    value: unknown;
}

export interface ConfigStorageReadDependencies {
    ready: Promise<unknown>;
    read(key: ConfigIndexedDbKey): Promise<unknown>;
    isExtensionUrl(url: string): boolean;
    registerContentReceiver?(sender: ConfigPersistenceContext['sender']): Promise<void>;
    watch?(key: ConfigIndexedDbKey, listener: () => void): () => void;
}

function parseKey(value: unknown): ConfigIndexedDbKey {
    if (typeof value !== 'string' || !CONFIG_INDEXED_DB_KEYS.includes(value as ConfigIndexedDbKey)) {
        throw new TypeError('配置存储读取键无效');
    }
    return value as ConfigIndexedDbKey;
}

export function createConfigStorageReadHandler(
    dependencies: ConfigStorageReadDependencies,
): BackgroundMessageHandler<ConfigPersistenceContext, ConfigStorageReadMessage, ConfigStorageReadResponse> {
    // 合并并发广播引发的同键在途回读，并在同批网页读取间复用一次脱敏投影，避免 30+ 标签页同时重复读库与深克隆；
    // 任意写入触发 watch 时立即驱逐同键在途条目，防止后续读请求搭便车拿到写入前旧快照。
    const inFlightReads = new Map<ConfigIndexedDbKey, {
        promise: Promise<unknown>;
        publicValue?: unknown;
        hasPublicValue: boolean;
    }>();
    if (dependencies.watch) {
        for (const key of CONFIG_INDEXED_DB_KEYS) {
            dependencies.watch(key, () => { inFlightReads.delete(key); });
        }
    }
    return {
        type: CONFIG_STORAGE_READ_MESSAGE,
        async handle(message, context) {
            const key = parseKey(message.key);
            const senderUrl = typeof context.sender?.url === 'string' ? context.sender.url : '';
            const trustedExtensionPage = dependencies.isExtensionUrl(senderUrl);
            if (!trustedExtensionPage && key !== 'local:config') {
                throw new Error(CREDENTIAL_KEYS.has(key)
                    ? '当前上下文无权读取配置凭据'
                    : '当前上下文无权读取该配置记录');
            }
            await dependencies.ready;
            if (!trustedExtensionPage && key === 'local:config') {
                try {await dependencies.registerContentReceiver?.(context.sender);}
                catch {console.warn('[FluentRead] 网页配置通知登记失败');}
            }
            let active = inFlightReads.get(key);
            if (!active) {
                const entry = {
                    promise: Promise.resolve().then(() => dependencies.read(key)),
                    hasPublicValue: false,
                };
                active = entry;
                inFlightReads.set(key, entry);
                const cleanup = () => {
                    if (inFlightReads.get(key) === entry) inFlightReads.delete(key);
                };
                void entry.promise.then(cleanup, cleanup);
            }
            const value = await active.promise;
            if (trustedExtensionPage) return {success: true, value};
            if (!active.hasPublicValue) {
                active.publicValue = omitCountOperationLog(sanitizeConfigCredentials(value));
                active.hasPublicValue = true;
            }
            return {success: true, value: active.publicValue};
        },
    };
}

/**
 * 计数幂等日志只供后台去重重试，最多上千条；网页 frame 每次配置广播都会重读配置，
 * 携带它只会放大跨进程复制与解析开销（归一化时也会被丢弃）。
 */
function omitCountOperationLog(value: unknown): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !('__fluentCountOperations' in value)) return value;
    const {__fluentCountOperations: _omitted, ...rest} = value as Record<string, unknown>;
    return rest;
}

/** 启动提示只供模块预取；Popup 仍通过配置 store 新读快照后决定实际页面。 */
export function createPopupStartupHandler(dependencies: {
    ready: Promise<unknown>;
    getSetupCompleted(): boolean;
    isExtensionUrl(url: string): boolean;
}): BackgroundMessageHandler<ConfigPersistenceContext> {
    return {
        type: 'popupStartup',
        async handle(_message, context) {
            const senderUrl = typeof context.sender?.url === 'string' ? context.sender.url : '';
            if (!dependencies.isExtensionUrl(senderUrl)) throw new Error('当前上下文无权读取菜单启动提示');
            await dependencies.ready;
            return {success: true, uiLanguageSetupCompleted: dependencies.getSetupCompleted()};
        },
    };
}

/**
 * 冷启动 session 缺失或 Safari 无 storage.session 时的单次 Popup 视图模型回退入口：
 * 仅允许扩展同源页面调用，返回严格非敏感的 PopupViewModelV1 并尽力预热 session 缓存。
 */
export function createPopupBootstrapHandler(dependencies: {
    ready: Promise<unknown>;
    getPopupViewModel(): Promise<PopupViewModelV1> | PopupViewModelV1;
    isExtensionUrl(url: string): boolean;
}): BackgroundMessageHandler<ConfigPersistenceContext> {
    return {
        type: POPUP_BOOTSTRAP_MESSAGE_TYPE,
        async handle(_message, context) {
            const senderUrl = typeof context.sender?.url === 'string' ? context.sender.url : '';
            if (!dependencies.isExtensionUrl(senderUrl)) throw new Error('当前上下文无权读取菜单视图模型');
            await dependencies.ready;
            const vm = await dependencies.getPopupViewModel();
            return {success: true, vm};
        },
    };
}
