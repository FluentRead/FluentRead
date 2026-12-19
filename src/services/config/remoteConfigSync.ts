/**
 * @file src/services/config/remoteConfigSync.ts
 * 文件职责：编排 Google Drive 与 WebDAV 共用的范围化云备份、自定义端到端加密口令升级与学习资产合并事务。
 * 主要内容：单次授权、账号绑定、上次成功同步的账号记录、兼容 v1 与自定义口令 v2 密文信封及平滑升级、密文基线、三方合并、可选学习资产差异预览与提交、
 * 掩码预览、可安全中断读取的预览取消、只读恢复与内容核验兼容能力、绑定账号与文件版本的删除确认、过期检查与授权缓存清理；清理失败独立提示。
 * 模块边界：通过端口读写配置、学习仓库与云端存储；不持久化口令，不向设置页面传递完整配置或明文凭据。
 */
import {CloudSyncError, type CloudSyncSession as DriveSession} from '@/src/core/config/cloudSync';
import {
    owns,
    readState,
    type CloudBackupDeleteResult,
    type DriveSyncDirection,
    type DriveSyncPorts,
    type DriveSyncStatus,
    type RemoteSyncCommitOptions,
    type RemoteSyncPrepareOptions,
    type RemoteSyncRuntime,
} from './remoteConfigSyncTypes';
import {
    assertRemoteSyncAvailable,
    commitRemoteDelete,
    commitRemoteSync,
    finishRemoteSyncSession,
    getRemoteSyncStatus,
    prepareRemoteDelete,
    prepareRemoteSync,
    rotateRemoteEnvelopePassphrase,
    type RotateRemoteEnvelopeOptions,
} from './remoteConfigSyncOperations';

export type {RotateRemoteEnvelopeOptions} from './remoteConfigSyncOperations';
export type {SyncEnvelopeRecord} from './envelopeCrypto';

export type {
    CloudBackupDeletePreview,
    CloudBackupDeleteResult,
    DriveSyncDirection,
    DriveSyncPorts,
    DriveSyncPreview,
    DriveSyncState,
    DriveSyncStatus,
    RemoteSyncCommitOptions,
    RemoteSyncPrepareOptions,
} from './remoteConfigSyncTypes';

function runExclusive<T, Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    operation: () => Promise<T>,
): Promise<T> {
    const result = runtime.queue.then(operation);
    runtime.queue = result.catch(() => undefined);
    return result;
}

function cancelPreparing<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    tabId?: number,
    clientId?: string,
): boolean {
    let aborted = false;
    for (const owner of runtime.preparations) {
        if ((tabId === undefined || owner.tabId === tabId) && (clientId === undefined || owner.clientId === clientId)) {
            owner.controller.abort();
            aborted = true;
        }
    }
    return aborted;
}

function runExclusivePreparation<T, Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    tabId: number | undefined,
    clientId: string | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const owner = {tabId, clientId, controller: new AbortController()};
    runtime.preparations.add(owner);
    return runExclusive(runtime, async () => {
        owner.controller.signal.throwIfAborted();
        await assertRemoteSyncAvailable(runtime, tabId, clientId, owner.controller.signal);
        owner.controller.signal.throwIfAborted();
        try {
            return await operation(owner.controller.signal);
        } catch (error) {
            await finishRemoteSyncSession(runtime).catch(() => undefined);
            throw error;
        }
    }).finally(() => {
        runtime.preparations.delete(owner);
    });
}

function runExclusiveCommit<T extends DriveSyncStatus, Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    id: string,
    tabId: number | undefined,
    clientId: string | undefined,
    ownershipError: string,
    operation: () => Promise<T>,
): Promise<T> {
    return runExclusive(runtime, async () => {
        const state = readState(await runtime.ports.readState());
        // 不属于调用方的错误确认不能清理其他页面的事务或令牌。
        if (state.prepared && (!owns(state, tabId, clientId) || state.prepared.id !== id)) {
            throw new CloudSyncError(ownershipError);
        }
        let result: T;
        try {
            result = await operation();
        } catch (error) {
            await finishRemoteSyncSession(runtime).catch(() => undefined);
            throw error;
        }
        try {
            await finishRemoteSyncSession(runtime);
        } catch {
            return {...result, cleanupPending: true as const};
        }
        return result;
    });
}

export function createRemoteConfigSync<Session extends DriveSession>(ports: DriveSyncPorts<Session>) {
    const runtime: RemoteSyncRuntime<Session> = {
        ports,
        pending: null,
        preparedTabId: 'unknown',
        preparations: new Set(),
        queue: Promise.resolve(),
    };
    return {
        status: () => runExclusive(runtime, () => getRemoteSyncStatus(runtime)),
        prepareDelete: (tabId?: number, clientId?: string) => runExclusivePreparation(
            runtime, tabId, clientId, (signal) => prepareRemoteDelete(runtime, tabId, clientId, signal),
        ),
        commitDelete: (id: string, tabId?: number, clientId?: string) => runExclusiveCommit<CloudBackupDeleteResult, Session>(
            runtime, id, tabId, clientId, '删除预览属于其他页面或已失效，请在原设置页面继续。',
            () => commitRemoteDelete(runtime, id),
        ),
        prepare: (
            passphrase: string,
            tabId?: number,
            clientId?: string,
            includeSensitive = false,
            options?: RemoteSyncPrepareOptions,
        ) => runExclusivePreparation(
            runtime, tabId, clientId, (signal) => prepareRemoteSync(runtime, passphrase, tabId, clientId, includeSensitive, signal, options),
        ),
        commit: (
            id: string,
            passphrase: string,
            direction: DriveSyncDirection,
            choices: Record<string, unknown>,
            tabId?: number,
            clientId?: string,
            options?: RemoteSyncCommitOptions,
        ) => runExclusiveCommit<DriveSyncStatus, Session>(
            runtime, id, tabId, clientId, '同步预览属于其他页面或已失效，请在原设置页面继续。',
            () => commitRemoteSync(runtime, id, passphrase, direction, choices, options),
        ),
        rotateEnvelopePassphrase: (options: RotateRemoteEnvelopeOptions) => runExclusive(
            runtime, () => rotateRemoteEnvelopePassphrase(runtime, options),
        ),
        cancel: (id?: string, tabId?: number, clientId?: string) => {
            if (id === undefined) cancelPreparing(runtime, tabId, clientId);
            return runExclusive(runtime, async () => {
                if (id === undefined && tabId === undefined && clientId === undefined) return finishRemoteSyncSession(runtime);
                const state = readState(await ports.readState());
                if (state.prepared && (!owns(state, tabId, clientId) || (id !== undefined && state.prepared.id !== id))) return;
                // 没有预览时，UI 的取消不触碰另一页仍在授权的缓存；内部调用仍可清理旧状态。
                if (!state.prepared && clientId !== undefined) return;
                await finishRemoteSyncSession(runtime);
            });
        },
        abortTab: (tabId: number) => cancelPreparing(runtime, tabId),
        cancelTab: (tabId: number) => {
            const aborted = cancelPreparing(runtime, tabId);
            if (!aborted && runtime.preparedTabId !== 'unknown' && runtime.preparedTabId !== tabId) {
                return Promise.resolve();
            }
            return runExclusive(runtime, async () => {
                const state = readState(await ports.readState());
                runtime.preparedTabId = state.prepared?.tabId ?? null;
                if (state.prepared?.tabId === tabId) await finishRemoteSyncSession(runtime);
            });
        },
    };
}
