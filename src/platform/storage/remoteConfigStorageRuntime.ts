/**
 * @file src/platform/storage/remoteConfigStorageRuntime.ts
 * 文件职责：为内容脚本及扩展 UI 构建提供只含 runtime 代理的配置存储端口，替代同时装配后台加密数据库的通用运行时。
 * 主要内容：导出与 configStorageRuntime 同名的 configStorage，通过 createRemoteConfigStorage 读取和订阅后台权威配置，并接入脱敏公开配置投影实现受信任 UI 零唤醒直读与受限上下文回退。
 * 模块边界：内容脚本、popup、options 与 unlisted page 不是后台上下文，因此不引入 Dexie、加密仓库或旧 storage 迁移；构建期由 WXT 插件仅在这些入口的构建组替换模块，后台和独立 Worker 仍使用 configStorageRuntime。
 */
import {
    CONFIG_PRIMARY_INDEXED_DB_KEY,
    createBrowserPublicConfigProjectionPort,
    createRemoteConfigStorage,
    type ConfigStoragePort,
    type ConfigStorageRuntimePort,
} from './configStorage';

const GATE_CONFIG_HANDOFF_KEY = '__FLUENTREAD_GATE_CONFIG_SNAPSHOT__';

function consumeGateConfigHandoff(key: string): Record<string, unknown> | null {
    if (key !== CONFIG_PRIMARY_INDEXED_DB_KEY) return null;
    const holder = globalThis as Record<string, unknown>;
    const entry = holder[GATE_CONFIG_HANDOFF_KEY] as {key?: unknown; value?: unknown} | undefined;
    if (!entry) return null;
    delete holder[GATE_CONFIG_HANDOFF_KEY];
    if (entry.key !== key || !entry.value || typeof entry.value !== 'object' || Array.isArray(entry.value)) {
        return null;
    }
    return entry.value as Record<string, unknown>;
}

const baseStorage = createRemoteConfigStorage(
    browser.runtime as unknown as ConfigStorageRuntimePort,
    {publicProjection: createBrowserPublicConfigProjectionPort()},
);

export const configStorage: ConfigStoragePort = {
    ...baseStorage,
    getItem<T>(key: string): Promise<T | null> {
        const handedOff = consumeGateConfigHandoff(key);
        if (handedOff) return Promise.resolve(handedOff as T);
        return baseStorage.getItem<T>(key);
    },
};
