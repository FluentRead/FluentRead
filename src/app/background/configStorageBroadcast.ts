/**
 * @file src/app/background/configStorageBroadcast.ts
 *
 * 文件职责：把后台加密配置仓库的键级变化通知给已打开的扩展页面和网页 content，使各上下文重新向后台拉取授权后的明文快照。
 * 主要内容：监听配置、凭据、历史、备份与 OCR 元数据键，向 extension runtime 广播无值通知，通过共享网页接收者端口投递主配置与阅读模型失效事件并兼容旧适配器；凭据比较仅在后台进行，安装或解绑失败保留清理错误。
 * 模块边界：本文件不携带配置值、不判断凭据读取权限、不写 IndexedDB；读取授权由 configStorage handler 承担，运行时装配由 messageRuntime 调用。
 * 降噪：主配置仅计数或幂等日志变化时只通知扩展页，不扇出到网页。
 */

import {
    CONFIG_INDEXED_DB_KEYS,
    CONFIG_STORAGE_CHANGED_MESSAGE,
    type ConfigStoragePort,
} from '@/src/platform/storage/configStorage';
import {config} from '@/src/services/config/store';
import {normalizeConfig} from '@/src/core/config/model';
import {credentialsEqual, extractConfigCredentials, mergeConfigCredentials, parseStoredCredentials} from '@/src/core/config/credentials';
import {getHarnessModelCacheKey} from '@/src/core/config/harness';

const TAB_CONFIG_BROADCAST_COALESCE_MS = 100;

function updateFnv1a(hash: number, text: string): number {
    let h = hash;
    for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

function hashConfigValue(value: unknown, hashPair: [number, number], isRoot = false): void {
    if (value === null) {
        hashPair[0] = updateFnv1a(hashPair[0], 'n:');
        hashPair[1] = updateFnv1a(hashPair[1], 'null;');
        return;
    }
    const kind = typeof value;
    if (kind === 'undefined') {
        hashPair[0] = updateFnv1a(hashPair[0], 'u:');
        hashPair[1] = updateFnv1a(hashPair[1], 'undef;');
        return;
    }
    if (kind === 'boolean' || kind === 'number' || kind === 'string') {
        const encoded = `${kind[0]}:${String(value)};`;
        hashPair[0] = updateFnv1a(hashPair[0], encoded);
        hashPair[1] = updateFnv1a(hashPair[1], `${String(value).length}:${encoded}`);
        return;
    }
    if (Array.isArray(value)) {
        hashPair[0] = updateFnv1a(hashPair[0], `[${value.length}:`);
        hashPair[1] = updateFnv1a(hashPair[1], `a${value.length}:`);
        for (const item of value) hashConfigValue(item, hashPair, false);
        hashPair[0] = updateFnv1a(hashPair[0], ']');
        hashPair[1] = updateFnv1a(hashPair[1], ']');
        return;
    }
    if (kind === 'object') {
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record)
            .filter(key => !(isRoot && (key === 'count' || key === '__fluentCountOperations')) && record[key] !== undefined)
            .sort();
        hashPair[0] = updateFnv1a(hashPair[0], `{${keys.length}:`);
        hashPair[1] = updateFnv1a(hashPair[1], `o${keys.length}:`);
        for (const key of keys) {
            hashPair[0] = updateFnv1a(hashPair[0], `${key}=`);
            hashPair[1] = updateFnv1a(hashPair[1], `${key.length}:${key}=`);
            hashConfigValue(record[key], hashPair, false);
        }
        hashPair[0] = updateFnv1a(hashPair[0], '}');
        hashPair[1] = updateFnv1a(hashPair[1], '}');
    }
}

function computeTabConfigFingerprint(value: unknown): string {
    const hashPair: [number, number] = [0x811c9dc5, 0x9e3779b1];
    hashConfigValue(value, hashPair, true);
    return `${hashPair[0].toString(16)}-${hashPair[1].toString(16)}`;
}

function computeModelInvalidationFingerprint(value: unknown): string {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'none';
    const record = value as Record<string, unknown>;
    const hashPair: [number, number] = [0x811c9dc5, 0x9e3779b1];
    for (const field of ['service', 'model', 'customModel', 'apiKeyRotationEnabled', 'disabledTranslationServices']) {
        hashPair[0] = updateFnv1a(hashPair[0], `${field}=`);
        hashPair[1] = updateFnv1a(hashPair[1], `${field}=`);
        hashConfigValue(record[field], hashPair, false);
    }
    return `${hashPair[0].toString(16)}-${hashPair[1].toString(16)}`;
}

function getConfigRevision(value: unknown): number {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 0;
    const rev = (value as {__fluentConfigRevision?: unknown}).__fluentConfigRevision;
    return typeof rev === 'number' && Number.isSafeInteger(rev) && rev > 0 ? rev : 0;
}

export interface ConfigStorageBroadcastRuntime {
    broadcastTabMessage?(message: unknown, signal?: AbortSignal): Promise<void>;
    sendRuntimeMessage(message: unknown): Promise<unknown>;
    queryTabs(): Promise<Array<{id?: number}>>;
    sendTabMessage(tabId: number, message: unknown): Promise<unknown>;
    warn(message: string, error: unknown): void;
}

export function installConfigStorageBroadcast(
    storage: ConfigStoragePort,
    runtime: ConfigStorageBroadcastRuntime,
): () => void {
    let disposed = false;
    const lifetime = new AbortController();
    const unsubscribers: Array<() => void> = [];
    // 网页只需在用户可见配置变化时重读；翻译计数与其幂等日志的高频写入不再扇出到所有标签页。
    let lastTabConfigFingerprint: string | undefined;
    let lastTabModelFingerprint: string | undefined;
    let pendingConfigTabTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingConfigTabMessage: unknown;
    const flushTabMessage = (tabMessage: unknown) => {
        if (disposed) return;
        if (runtime.broadcastTabMessage) {
            void runtime.broadcastTabMessage(tabMessage, lifetime.signal)
                .catch(error => runtime.warn('[FluentRead] 网页配置变化广播失败', error));
            return;
        }
        void runtime.queryTabs().then(tabs => disposed ? undefined : Promise.all(tabs.map(tab => (
            typeof tab.id === 'number'
                ? runtime.sendTabMessage(tab.id, tabMessage).catch(() => undefined)
                : Promise.resolve()
        )))).catch(error => runtime.warn('[FluentRead] 网页配置变化广播失败', error));
    };
    const scheduleConfigTabBroadcast = (tabMessage: unknown) => {
        pendingConfigTabMessage = tabMessage;
        if (pendingConfigTabTimer !== undefined) clearTimeout(pendingConfigTabTimer);
        pendingConfigTabTimer = setTimeout(() => {
            pendingConfigTabTimer = undefined;
            const next = pendingConfigTabMessage;
            pendingConfigTabMessage = undefined;
            flushTabMessage(next);
        }, TAB_CONFIG_BROADCAST_COALESCE_MS);
    };
    const dispose = () => {
        disposed = true;
        if (pendingConfigTabTimer !== undefined) {
            clearTimeout(pendingConfigTabTimer);
            pendingConfigTabTimer = undefined;
            pendingConfigTabMessage = undefined;
        }
        lifetime.abort();
        const errors: unknown[] = [];
        // 成功解绑的句柄不再执行；失败句柄留给下一次 dispose 重试。
        for (const unsubscribe of unsubscribers.splice(0)) {
            try {unsubscribe();}
            catch (error) {unsubscribers.push(unsubscribe); errors.push(error);}
        }
        if (errors.length) throw new AggregateError(errors, '配置变化广播订阅解绑失败');
    };
    try {
        for (const key of CONFIG_INDEXED_DB_KEYS) {
            unsubscribers.push(storage.watch(key, (value, previousValue) => {
                if (disposed) return;
                const revision = key === 'local:config' ? getConfigRevision(value) : 0;
                const baseMessage = {type: CONFIG_STORAGE_CHANGED_MESSAGE, key};
                const runtimeMessage = revision > 0 ? {...baseMessage, revision} : baseMessage;
                void runtime.sendRuntimeMessage(runtimeMessage).catch(error => {
                    // 没有打开的扩展页面时 Chrome 会报告 Receiving end；这是正常空广播。
                    if (!(error instanceof Error) || !error.message.includes('Receiving end')) {
                        runtime.warn('[FluentRead] 扩展配置变化广播失败', error);
                    }
                });
                let tabMessage: unknown = revision > 0 ? {...baseMessage, revision} : baseMessage;
                if (key === 'local:config') {
                    const fingerprint = computeTabConfigFingerprint(value);
                    if (fingerprint === lastTabConfigFingerprint) return;
                    lastTabConfigFingerprint = fingerprint;
                    const modelFingerprint = computeModelInvalidationFingerprint(value);
                    const modelCriticalChanged = lastTabModelFingerprint !== undefined && modelFingerprint !== lastTabModelFingerprint;
                    lastTabModelFingerprint = modelFingerprint;
                    if (modelCriticalChanged) {
                        if (pendingConfigTabTimer !== undefined) {
                            clearTimeout(pendingConfigTabTimer);
                            pendingConfigTabTimer = undefined;
                            pendingConfigTabMessage = undefined;
                        }
                        flushTabMessage(tabMessage);
                        return;
                    }
                    scheduleConfigTabBroadcast(tabMessage);
                    return;
                } else {
                    if (key !== 'local:credentials' && key !== 'session:credentials') return;
                    const nextCredentials = parseStoredCredentials(value) || extractConfigCredentials({});
                    const previousCredentials = parseStoredCredentials(previousValue) || extractConfigCredentials({});
                    if (credentialsEqual(nextCredentials, previousCredentials)) return;
                    // 专用凭据不会进入 content 快照。复用真实模型输入投影在后台比较，
                    // 只广播无值事件，删除或无效记录与 store 的空凭据语义一致。
                    if (getHarnessModelCacheKey(normalizeConfig(mergeConfigCredentials(
                        config, nextCredentials,
                    ))) === getHarnessModelCacheKey(normalizeConfig(mergeConfigCredentials(
                        config, previousCredentials,
                    )))) return;
                    tabMessage = {type: 'fluentReadReadingModelInputsChanged'};
                }
                flushTabMessage(tabMessage);
            }));
        }
    } catch (error) {
        try {dispose();}
        catch (cleanupError) {
            throw new AggregateError([error, cleanupError], '配置变化广播安装与订阅回收失败');
        }
        throw error;
    }
    return dispose;
}
