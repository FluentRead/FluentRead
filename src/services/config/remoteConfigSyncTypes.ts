/**
 * @file src/services/config/remoteConfigSyncTypes.ts
 * 文件职责：定义云端配置同步的公共状态、预览、端口类型与纯事务辅助函数。
 * 主要内容：导出 DriveSyncState、DriveSyncStatus、DriveSyncPreview、CloudBackupDeletePreview、DriveSyncPorts，以及状态校验、口令证明、远端快照比对、只读取消包装和信封解密工具。
 * 模块边界：不持有会话队列或可变事务实例，不直接操作外部存储端口。
 */
import type {DriveSyncConfig, DriveSyncDiff} from '@/src/core/config/driveSync';
import type {LearningSyncBundle, LearningSyncPreviewSummary, LearningSyncScope} from '@/src/core/config/learningSync';
import {GOOGLE_DRIVE_APPLICATION_PASSPHRASE} from '@/src/platform/google-drive/constants';
import {
    decryptDriveConfig,
    DriveEncryptionError,
    inspectDriveEncryptedEnvelope,
    type DerivedDriveEncryptionKey,
    type DriveEncryptionKeyMode,
} from '@/src/platform/google-drive/encryption';
import type {
    CloudSyncAccount as DriveAccount,
    CloudSyncFile as DriveFile,
    CloudSyncRemote as DriveRemote,
    CloudSyncSession as DriveSession,
} from '@/src/core/config/cloudSync';
import type {LearningCloudSyncService} from './learningCloudSync';

export interface DriveSyncState {
    version: 1;
    // 兼容已有状态：只标记待确认事务，完成、失败或取消后立即设为 false。
    connected: boolean;
    accountId: string;
    baseline: string;
    lastSyncedAt: number | null;
    lastSyncedAccount?: DriveAccount;
    cleanupPending?: true;
    /** 远端密文已成功提交，但本机配置或学习资产未能完成应用；已通过 DriveSyncStatus 暴露，UI 提示横幅与下次预览流程消费作为后续任务处理。 */
    remoteCommitPendingLocalSync?: true;
    prepared?: {
        id: string;
        expiresAt: number;
        content: string;
        tabId?: number;
        clientId?: string;
        accountId?: string;
        sessionVersion?: string;
        format?: 2;
        scope?: 'settings' | 'complete';
        keyMode?: DriveEncryptionKeyMode;
        remote?: DriveRemote | null;
        operation?: 'delete';
        deletion?: {account: DriveAccount; remote: DriveRemote | null; sessionVersion?: string};
    };
}

export interface DriveSyncStatus {
    available: boolean;
    reason: string;
    account: DriveAccount | null;
    lastSyncedAt: number | null;
    cleanupPending?: true;
    remoteCommitPendingLocalSync?: true;
}

export interface CloudBackupDeletePreview {
    id: string;
    account: DriveAccount;
    hasRemote: boolean;
    canDelete: boolean;
    requiresExclusiveAccess?: true;
    expiresAt: number;
}

export interface CloudBackupDeleteResult extends DriveSyncStatus {
    deleted: boolean;
}

export interface DriveSyncPreview {
    id: string;
    account: DriveAccount;
    hasRemote: boolean;
    includeSensitive: boolean;
    remoteIncludesSensitive: boolean;
    hasBaseline: boolean;
    keyMode?: DriveEncryptionKeyMode;
    remoteKeyMode?: DriveEncryptionKeyMode;
    encryptionUpgradeNeeded?: true;
    learningSummary?: LearningSyncPreviewSummary;
    canUpload?: false;
    requiresExclusiveAccess?: true;
    changes: DriveSyncDiff['changes'];
    expiresAt: number;
}

export type DriveSyncDirection = 'upload' | 'download' | 'merge';

export interface RemoteSyncPrepareOptions {
    keyMode?: DriveEncryptionKeyMode;
    legacyPassphrase?: string;
    learningScope?: LearningSyncScope;
    interactive?: boolean;
}

export interface RemoteSyncCommitOptions {
    keyMode?: DriveEncryptionKeyMode;
    legacyPassphrase?: string;
}

export interface DriveSyncPorts<Session extends DriveSession = DriveSession> {
    auth: {
        availability(): {available: boolean; reason: string};
        open(interactive?: boolean, signal?: AbortSignal): Promise<Session>;
        disconnect(): Promise<void>;
    };
    api: {
        read(session: Session, signal?: AbortSignal): Promise<DriveRemote | null>;
        readForDelete?(session: Session, signal?: AbortSignal): Promise<DriveRemote | null>;
        write(session: Session, content: string, previous: DriveFile | null): Promise<DriveFile>;
        remove(session: Session, previous: DriveFile): Promise<void>;
    };
    snapshot(): Promise<Record<string, unknown>>;
    apply(config: DriveSyncConfig): Promise<void>;
    runLocalMutation?<T>(operation: () => Promise<T>): Promise<T>;
    matchesAccountId?(storedAccountId: string, currentAccountId: string): boolean;
    sessionVersion?(session: Session): string | undefined;
    resolveCommittedAccount?(session: Session, file: DriveFile): DriveAccount;
    readState(): Promise<unknown>;
    writeState(state: DriveSyncState): Promise<void>;
    now(): number;
    accountChangedError?: string;
    learning?: LearningCloudSyncService;
    /** 若为 true（如 browser.storage.sync），上传敏感凭据前必须启用自定义端到端加密口令。 */
    requireCustomPassphraseForSensitive?: boolean;
    /** 若为 true（如 GitHub Gist），任何同步（含基础配置与敏感凭据）都必须启用自定义端到端加密口令。 */
    requireCustomPassphrase?: boolean;
    /** 仅在认证及读取端口可在取消后阻止后续带凭据请求时启用。 */
}

export interface PendingRemoteSync {
    preview: DriveSyncPreview;
    local: DriveSyncConfig;
    originalLocal: DriveSyncConfig;
    remote: DriveRemote | null;
    remoteConfig: DriveSyncConfig | null;
    diff: DriveSyncDiff | null;
    proof: string;
    keyMode: DriveEncryptionKeyMode;
    remoteKeyMode: DriveEncryptionKeyMode | null;
    remoteEnvelopeVersion: 1 | 2 | 3 | null;
    learningScope: LearningSyncScope;
    localLearning: LearningSyncBundle | null;
    remoteLearning: LearningSyncBundle | null;
    mergedLearning: LearningSyncBundle | null;
    derivedKey?: DerivedDriveEncryptionKey;
}

export interface RemoteSyncRuntime<Session extends DriveSession = DriveSession> {
    readonly ports: DriveSyncPorts<Session>;
    pending: PendingRemoteSync | null;
    preparedTabId: number | null | 'unknown';
    readonly preparations: Set<{tabId?: number; clientId?: string; controller: AbortController}>;
    queue: Promise<unknown>;
}

export function emptyState(): DriveSyncState {
    return {version: 1, connected: false, accountId: '', baseline: '', lastSyncedAt: null};
}

export function readState(value: unknown): DriveSyncState {
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1
        || !('connected' in value) || typeof value.connected !== 'boolean'
        || !('accountId' in value) || typeof value.accountId !== 'string'
        || !('baseline' in value) || typeof value.baseline !== 'string'
        || !('lastSyncedAt' in value) || !(value.lastSyncedAt === null || typeof value.lastSyncedAt === 'number')) {
        return emptyState();
    }
    const prepared = 'prepared' in value ? value.prepared as DriveSyncState['prepared'] : undefined;
    const lastAccount = 'lastSyncedAccount' in value ? value.lastSyncedAccount as Partial<DriveAccount> | null : null;
    return {
        version: 1,
        connected: value.connected,
        accountId: value.accountId,
        baseline: value.baseline,
        lastSyncedAt: value.lastSyncedAt,
        ...(lastAccount && typeof lastAccount.id === 'string' && typeof lastAccount.email === 'string'
            ? {lastSyncedAccount: {id: lastAccount.id, email: lastAccount.email}} : {}),
        ...('cleanupPending' in value && value.cleanupPending === true ? {cleanupPending: true as const} : {}),
        ...('remoteCommitPendingLocalSync' in value && value.remoteCommitPendingLocalSync === true
            ? {remoteCommitPendingLocalSync: true as const}
            : {}),
        ...(prepared && typeof prepared.id === 'string' && typeof prepared.expiresAt === 'number' && typeof prepared.content === 'string'
            ? {prepared} : {}),
    };
}

export async function proof(id: string, passphrase: string, keyMode: DriveEncryptionKeyMode): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${id}:${keyMode}:${passphrase}`));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function sameRemote(left: DriveRemote | null, right: DriveRemote | null): boolean {
    return left === null
        ? right === null
        : right !== null && left.file.id === right.file.id && left.file.version === right.file.version && left.content === right.content;
}

export function owns(state: DriveSyncState, tabId?: number, clientId?: string): boolean {
    return state.prepared?.tabId === tabId && state.prepared?.clientId === clientId;
}

export function waitForReadOnly<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => {
            signal.removeEventListener('abort', abort);
            reject(signal.reason);
        };
        signal.addEventListener('abort', abort, {once: true});
        operation.then(
            (value) => {
                signal.removeEventListener('abort', abort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener('abort', abort);
                reject(error);
            },
        );
        if (signal.aborted) abort();
    });
}

export async function decryptRemotePayload(
    content: string,
    targetKeyMode: DriveEncryptionKeyMode,
    passphrase: string,
    legacyPassphrase?: string,
): Promise<{payload: unknown; remoteKeyMode: DriveEncryptionKeyMode; remoteEnvelopeVersion: 1 | 2 | 3}> {
    const metadata = inspectDriveEncryptedEnvelope(content);
    if (metadata.keyMode === 'custom') {
        if (targetKeyMode !== 'custom') {
            throw new DriveEncryptionError('云端备份使用自定义端到端加密口令保护，请先输入同步口令。', 'passphrase-required');
        }
        return {
            payload: await decryptDriveConfig(content, passphrase, {expectedKeyMode: 'custom'}),
            remoteKeyMode: 'custom',
            remoteEnvelopeVersion: metadata.version,
        };
    }
    const decryptPassphrase = targetKeyMode === 'custom'
        ? (legacyPassphrase ?? GOOGLE_DRIVE_APPLICATION_PASSPHRASE)
        : passphrase;
    return {
        payload: await decryptDriveConfig(content, decryptPassphrase, {expectedKeyMode: 'app'}),
        remoteKeyMode: 'app',
        remoteEnvelopeVersion: metadata.version,
    };
}
