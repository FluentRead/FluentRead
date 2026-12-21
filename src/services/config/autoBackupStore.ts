/**
 * @file src/services/config/autoBackupStore.ts
 * 文件职责：在配置 store 与后台加密 IndexedDB 之间持久化自动备份，并为设置页提供订阅、捕获和安全恢复入口。
 * 主要内容：按端口原子能力初始化备份基线，保留回读和写入期间的外部更新，串行捕获最多十份快照，统一隔离初次回放与后续通知中的监听者异常和快照修改，并优先通过后台消息恢复后返回最新历史状态。
 * 模块边界：本文件编排存储和跨上下文通信，不定义快照领域规则或定时周期；纯状态转换位于 autoBackup，alarm 调度位于 app/background runtime。
 */
import {configStorage as storage} from '@/src/platform/storage/configStorageRuntime';
import {cloneConfigValue} from '@/src/core/config/model/clone';
import {
    appendConfigAutoBackup,
    CONFIG_AUTO_BACKUP_SCHEMA_VERSION,
    createBaselineConfigAutoBackups,
    findConfigAutoBackup,
    parseConfigAutoBackups,
    restoreRestorableConfig,
    serializeConfigAutoBackups,
    type ConfigAutoBackupState,
} from './autoBackup';
import type {RestorableConfig} from './history';
import {
    config,
    configHistoryReady,
    configReady,
    getConfigHistorySnapshot,
    saveConfig,
    type ConfigHistoryState,
} from './store';

export const CONFIG_AUTO_BACKUP_STORAGE_KEY = 'local:configAutoBackups' as const;
export const CONFIG_AUTO_BACKUP_INDEX_KEY = 'local:configAutoBackups:index' as const;
const CONFIG_AUTO_BACKUP_VERSION_PREFIX = 'local:configAutoBackups:v:' as const;
const CONFIG_AUTO_BACKUP_INDEX_SCHEMA_VERSION = 2 as const;
export const CONFIG_AUTO_BACKUP_RESTORE_MESSAGE = 'configAutoBackupRestore' as const;

export function configAutoBackupVersionKey(version: number): string {
    return `${CONFIG_AUTO_BACKUP_VERSION_PREFIX}${version}`;
}

interface ConfigAutoBackupIndexMeta {
    version: number;
    savedAt: string;
}

interface ConfigAutoBackupIndexRecord {
    schemaVersion: typeof CONFIG_AUTO_BACKUP_INDEX_SCHEMA_VERSION;
    entries: ConfigAutoBackupIndexMeta[];
    nextVersion: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseAutoBackupIndex(value: unknown): ConfigAutoBackupIndexRecord | null {
    if (!isPlainRecord(value) || value.schemaVersion !== CONFIG_AUTO_BACKUP_INDEX_SCHEMA_VERSION || !Array.isArray(value.entries)) {
        return null;
    }
    const entries: ConfigAutoBackupIndexMeta[] = [];
    for (const item of value.entries) {
        if (!isPlainRecord(item)
            || typeof item.version !== 'number'
            || !Number.isSafeInteger(item.version)
            || item.version < 1
            || typeof item.savedAt !== 'string') continue;
        entries.push({version: item.version, savedAt: item.savedAt});
    }
    if (entries.length === 0) return null;
    const maxVersion = entries.reduce((max, entry) => Math.max(max, entry.version), 0);
    const rawNextVersion = typeof value.nextVersion === 'number'
        && Number.isSafeInteger(value.nextVersion)
        && value.nextVersion >= 1
        ? value.nextVersion
        : maxVersion + 1;
    return {
        schemaVersion: CONFIG_AUTO_BACKUP_INDEX_SCHEMA_VERSION,
        entries,
        nextVersion: Math.max(rawNextVersion, maxVersion + 1),
    };
}

function buildAutoBackupIndex(state: ConfigAutoBackupState): ConfigAutoBackupIndexRecord {
    return {
        schemaVersion: CONFIG_AUTO_BACKUP_INDEX_SCHEMA_VERSION,
        entries: state.entries.map(entry => ({version: entry.version, savedAt: entry.savedAt})),
        nextVersion: state.nextVersion,
    };
}

export interface CaptureConfigAutoBackupOptions {
    config?: unknown;
    savedAt?: string;
}

export interface ConfigAutoBackupRestoreResult {
    backups: ConfigAutoBackupState;
    history: ConfigHistoryState;
}

type ConfigAutoBackupListener = (nextBackups: ConfigAutoBackupState) => void;
type ConfigAutoBackupMessageResponse = {
    success?: boolean;
    error?: string;
    result?: ConfigAutoBackupRestoreResult;
} | undefined;
type ConfigAutoBackupMessageSender = (message: {
    type: typeof CONFIG_AUTO_BACKUP_RESTORE_MESSAGE;
    version: number;
}) => Promise<ConfigAutoBackupMessageResponse>;

const supportsNormalized = typeof storage.setItems === 'function' && typeof storage.removeItem === 'function';
const listeners = new Set<ConfigAutoBackupListener>();
let backupState: ConfigAutoBackupState;
let initialized = false;
let initialReadFailed = false;
let lastSerialized = '';
let storedChangeRevision = 0;
let pendingWrite: {serialized: string; indexSerialized: string; revision: number} | undefined;
let writeQueue: Promise<void> = Promise.resolve();
let captureQueue: Promise<void> = Promise.resolve();
let persistedVersions = new Set<number>();
let hasLegacyRecord = false;

function cloneNormalizedAutoBackups(value: ConfigAutoBackupState): ConfigAutoBackupState {
    return {
        schemaVersion: CONFIG_AUTO_BACKUP_SCHEMA_VERSION,
        entries: value.entries.map((entry) => ({
            version: entry.version,
            savedAt: entry.savedAt,
            config: cloneConfigValue(entry.config) as RestorableConfig,
        })),
        nextVersion: value.nextVersion,
    };
}

function notifyListener(listener: ConfigAutoBackupListener, snapshot: ConfigAutoBackupState): void {
    try {listener(snapshot);}
    catch (error) {console.warn('[FluentRead] 自动配置备份订阅通知失败', error);}
}

function notifyListeners(): void {
    if (listeners.size === 0) return;
    const current = backupState;
    listeners.forEach((listener) => notifyListener(listener, cloneNormalizedAutoBackups(current)));
}

function setBackupState(nextState: ConfigAutoBackupState, notify = true, knownSerialized?: string): void {
    const serialized = knownSerialized ?? serializeConfigAutoBackups(nextState);
    const changed = serialized !== lastSerialized;
    backupState = nextState;
    lastSerialized = serialized;
    if (notify && changed) notifyListeners();
}

async function loadNormalizedBackups(index: ConfigAutoBackupIndexRecord): Promise<ConfigAutoBackupState | null> {
    const cachedByVersion = new Map(backupState ? backupState.entries.map(entry => [entry.version, entry.config]) : []);
    const rawEntries = await Promise.all(index.entries.map(async meta => {
        const cached = cachedByVersion.get(meta.version);
        if (cached) return {version: meta.version, savedAt: meta.savedAt, config: cached};
        const stored = await storage.getItem<unknown>(configAutoBackupVersionKey(meta.version));
        if (stored === null || stored === undefined) return null;
        return {version: meta.version, savedAt: meta.savedAt, config: stored};
    }));
    return parseConfigAutoBackups({
        schemaVersion: 1,
        entries: rawEntries.filter(entry => entry !== null),
        nextVersion: index.nextVersion,
    });
}

function handleStoredBackupsChange(value: unknown): void {
    const parsed = parseConfigAutoBackups(value);
    if (!parsed) return;
    initialReadFailed = false;
    const serialized = serializeConfigAutoBackups(parsed);
    // GM setItem 完成后会回声通知旧写入。已有不同的外部 watch 时，
    // 不能让该回声或 await 后的内存安装撤销较新的观察结果。
    if (pendingWrite?.serialized === serialized) {
        if (pendingWrite.revision === storedChangeRevision) {
            setBackupState(parsed, true, serialized);
        }
        return;
    }
    storedChangeRevision += 1;
    hasLegacyRecord = true;
    persistedVersions.clear();
    if (serialized === lastSerialized) return;
    setBackupState(parsed, true, serialized);
}

function handleStoredIndexChange(value: unknown): void {
    const index = parseAutoBackupIndex(value);
    if (!index) return;
    const indexSerialized = JSON.stringify(index);
    if (pendingWrite?.indexSerialized === indexSerialized) return;
    const expectedRevision = storedChangeRevision + 1;
    storedChangeRevision = expectedRevision;
    void loadNormalizedBackups(index).then(parsed => {
        if (!parsed || storedChangeRevision !== expectedRevision) return;
        initialReadFailed = false;
        hasLegacyRecord = false;
        persistedVersions = new Set(parsed.entries.map(entry => entry.version));
        setBackupState(parsed);
    }).catch(() => {
        console.warn('[FluentRead] 自动配置备份索引变更读取失败');
    });
}

storage.watch(CONFIG_AUTO_BACKUP_STORAGE_KEY, handleStoredBackupsChange);
if (supportsNormalized) storage.watch(CONFIG_AUTO_BACKUP_INDEX_KEY, handleStoredIndexChange);

async function persistBackupState(nextState: ConfigAutoBackupState): Promise<void> {
    const next = cloneNormalizedAutoBackups(nextState);
    const serialized = serializeConfigAutoBackups(next);
    const indexRecord = buildAutoBackupIndex(next);
    const indexSerialized = supportsNormalized ? JSON.stringify(indexRecord) : '';
    writeQueue = writeQueue
        .catch(() => undefined)
        .then(async () => {
            const revision = storedChangeRevision;
            pendingWrite = {serialized, indexSerialized, revision};
            try {
                if (supportsNormalized) {
                    const nextVersions = new Set(next.entries.map(entry => entry.version));
                    const entries = new Map<string, unknown>();
                    for (const entry of next.entries) {
                        if (!persistedVersions.has(entry.version)) {
                            entries.set(configAutoBackupVersionKey(entry.version), entry.config);
                        }
                    }
                    entries.set(CONFIG_AUTO_BACKUP_INDEX_KEY, indexRecord);
                    const removeKeys: string[] = [];
                    for (const version of persistedVersions) {
                        if (!nextVersions.has(version)) removeKeys.push(configAutoBackupVersionKey(version));
                    }
                    if (hasLegacyRecord) removeKeys.push(CONFIG_AUTO_BACKUP_STORAGE_KEY);
                    await storage.setItems!(entries, removeKeys);
                    persistedVersions = nextVersions;
                    hasLegacyRecord = false;
                } else {
                    await storage.setItem<ConfigAutoBackupState>(CONFIG_AUTO_BACKUP_STORAGE_KEY, next);
                }
                if (revision === storedChangeRevision) setBackupState(next, true, serialized);
            } finally {
                pendingWrite = undefined;
            }
        });
    await writeQueue;
}

async function readPersistedBackups(): Promise<{parsed: ConfigAutoBackupState | null; rawLegacy: unknown; fromIndex: boolean}> {
    if (supportsNormalized) {
        const rawIndex = await storage.getItem<unknown>(CONFIG_AUTO_BACKUP_INDEX_KEY);
        const parsedIndex = parseAutoBackupIndex(rawIndex);
        if (parsedIndex) {
            const parsed = await loadNormalizedBackups(parsedIndex);
            if (parsed) return {parsed, rawLegacy: null, fromIndex: true};
        }
    }
    const stored = await storage.getItem<unknown>(CONFIG_AUTO_BACKUP_STORAGE_KEY);
    return {parsed: parseConfigAutoBackups(stored), rawLegacy: stored, fromIndex: false};
}

async function initializeConfigAutoBackups(): Promise<void> {
    const initialRevision = storedChangeRevision;
    try {
        await configReady;
        const {parsed, rawLegacy, fromIndex} = await readPersistedBackups();
        // 初始回读期间的 watch 已提供较新的权威快照，不能再采用旧读结果，
        // 更不能把旧投影迁移写回存储，覆盖外部已提交的时间检查点。
        if (backupState && storedChangeRevision !== initialRevision) {
            initialized = true;
            return;
        }
        if (parsed) {
            initialized = true;
            if (fromIndex) {
                hasLegacyRecord = false;
                persistedVersions = new Set(parsed.entries.map(entry => entry.version));
            } else {
                hasLegacyRecord = true;
                persistedVersions.clear();
            }
            setBackupState(parsed);
            // 有原子条件提交才自动清理旧存储；GM 等 get/set-only 端口
            // 保留脱敏内存投影，等显式捕获再持久化，避免迟到迁移覆盖新值。
            if (!fromIndex && storage.setItemIfUnchanged && JSON.stringify(rawLegacy) !== serializeConfigAutoBackups(parsed)) {
                try {
                    const written = await storage.setItemIfUnchanged(CONFIG_AUTO_BACKUP_STORAGE_KEY, rawLegacy, parsed);
                    if (!written) {
                        const revision = storedChangeRevision;
                        const latest = parseConfigAutoBackups(await storage.getItem(CONFIG_AUTO_BACKUP_STORAGE_KEY));
                        if (latest && revision === storedChangeRevision) setBackupState(latest);
                    }
                } catch (error) {
                    console.warn('[FluentRead] 自动配置备份可恢复投影迁移暂未落盘', error);
                }
            }
            return;
        }

        const baseline = createBaselineConfigAutoBackups(config);
        if (storage.setItemIfUnchanged) {
            const written = await storage.setItemIfUnchanged(CONFIG_AUTO_BACKUP_STORAGE_KEY, rawLegacy, baseline);
            if (!written) {
                // 真实后台在密文加密期间也可能收到另一个写入；失败的条件提交
                // 不写任何数据。watch 已安装状态时直接沿用，否则重新读取胜出值。
                if (!backupState) {
                    const rawLatest = await storage.getItem(CONFIG_AUTO_BACKUP_STORAGE_KEY);
                    const latest = parseConfigAutoBackups(rawLatest);
                    if (!backupState) {
                        if (rawLatest !== null && rawLatest !== undefined) {
                            hasLegacyRecord = true;
                            persistedVersions.clear();
                        }
                        setBackupState(latest || baseline);
                    }
                }
                initialized = true;
                return;
            }
            hasLegacyRecord = true;
            persistedVersions.clear();
        }
        // 无 CAS 时自动初始化只建立可用内存基线；普通 get/set 或重读
        // 无法保障跨上下文原子性，不能自动发出可能覆盖较新快照的写入。
        initialized = true;
        if (!backupState || storedChangeRevision === initialRevision) setBackupState(baseline);
    } catch (error) {
        initialized = true;
        if (!backupState) {
            initialReadFailed = true;
            setBackupState(createBaselineConfigAutoBackups(config));
        }
        console.error('[FluentRead] 自动配置备份初始读取失败，保留可用备份状态', error);
    }
}

export const configAutoBackupsReady: Promise<void> = initializeConfigAutoBackups();

export function getConfigAutoBackupsLastSavedAt(): string | undefined {
    return backupState?.entries.at(-1)?.savedAt;
}

export function getConfigAutoBackupsSnapshot(): ConfigAutoBackupState {
    return cloneNormalizedAutoBackups(backupState || createBaselineConfigAutoBackups(config));
}

export function subscribeConfigAutoBackups(listener: ConfigAutoBackupListener): () => void {
    listeners.add(listener);
    if (initialized && backupState) notifyListener(listener, getConfigAutoBackupsSnapshot());
    return () => listeners.delete(listener);
}

/** 串行捕获时间检查点，保证重叠 alarm 不会复用 version 或丢失其中一份。 */
export function captureConfigAutoBackup(
    options: CaptureConfigAutoBackupOptions = {},
): Promise<ConfigAutoBackupState> {
    const capture = captureQueue
        .then(async () => {
            await configAutoBackupsReady;
            if (initialReadFailed) {
                const {parsed, rawLegacy, fromIndex} = await readPersistedBackups();
                if (parsed) {
                    if (fromIndex) {
                        hasLegacyRecord = false;
                        persistedVersions = new Set(parsed.entries.map(entry => entry.version));
                    } else {
                        hasLegacyRecord = true;
                        persistedVersions.clear();
                    }
                    setBackupState(parsed);
                } else if (!fromIndex && rawLegacy !== null && rawLegacy !== undefined) {
                    hasLegacyRecord = true;
                    persistedVersions.clear();
                }
                initialReadFailed = false;
            }
            const next = appendConfigAutoBackup(
                backupState,
                options.config === undefined ? config : options.config,
                options.savedAt,
            );
            await persistBackupState(next);
            return getConfigAutoBackupsSnapshot();
        });
    captureQueue = capture.then(() => undefined, () => undefined);
    return capture;
}

export async function restoreConfigAutoBackup(version: number): Promise<ConfigAutoBackupRestoreResult> {
    await Promise.all([configAutoBackupsReady, configHistoryReady]);
    const entry = findConfigAutoBackup(backupState, version);
    if (!entry) throw new Error(`自动备份 v${version} 不存在`);

    const restored = restoreRestorableConfig(entry.config, config);
    await saveConfig(restored, {recordHistory: true, immediateHistory: true});
    return {
        backups: getConfigAutoBackupsSnapshot(),
        history: getConfigHistorySnapshot(),
    };
}

export async function requestConfigAutoBackupRestore(
    version: number,
    sendMessage?: ConfigAutoBackupMessageSender,
): Promise<ConfigAutoBackupRestoreResult> {
    if (!sendMessage) return restoreConfigAutoBackup(version);

    let response: ConfigAutoBackupMessageResponse;
    try {
        response = await sendMessage({
            type: CONFIG_AUTO_BACKUP_RESTORE_MESSAGE,
            version,
        });
    } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('Receiving end')) throw error;
        return restoreConfigAutoBackup(version);
    }
    if (response?.success === false) throw new Error(response.error || '自动配置备份恢复失败');
    if (!response?.result) throw new Error('自动配置备份恢复没有返回结果');
    return response.result;
}
