/**
 * @file src/services/config/remoteConfigSyncOperations.ts
 * 文件职责：实现云端配置同步的会话清理、状态查询、删除事务、预览准备与提交落盘操作。
 * 主要内容：封装 prepare/commit、MV3 休眠恢复、基线解密、三方合并、学习资产核验与本机回滚逻辑。
 * 模块边界：操作 RemoteSyncRuntime 与注入的认证/存储/学习端口；外部排他队列与取消协调位于 remoteConfigSync.ts。
 */
import {
    buildDriveSyncDiff,
    driveSyncPayload,
    driveValuesEqual,
    parseDriveSyncPayload,
    parseDriveSyncSnapshot,
    projectDriveSyncConfig,
    resolveDriveSyncDiff,
    restoreDriveSyncSettings,
    toDriveSyncConfig,
    validateDriveSyncConsent,
    type DriveSyncConfig,
} from '@/src/core/config/driveSync';
import {
    hasAnyLearningSyncScope,
    normalizeLearningSyncScope,
    type LearningSyncBundle,
    type LearningSyncScope,
} from '@/src/core/config/learningSync';
import {GOOGLE_DRIVE_APPLICATION_PASSPHRASE} from '@/src/platform/google-drive/constants';
import {
    clearDriveKeyCache,
    deriveDriveEncryptionKey,
    DriveEncryptionError,
    encryptDriveConfig,
    encryptDriveConfigWithKey,
    encryptDrivePreviewWithKey,
    inspectDriveEncryptedEnvelope,
    openDriveConfig,
    openDrivePreview,
    validateDrivePassphrase,
    type DerivedDriveEncryptionKey,
    type DriveEncryptionKeyMode,
} from '@/src/platform/google-drive/encryption';
import {
    canMutateCloudFile,
    CloudSyncError,
    type CloudSyncFile as DriveFile,
    type CloudSyncRemote as DriveRemote,
    type CloudSyncSession as DriveSession,
} from '@/src/core/config/cloudSync';
import {
    clearEnvelopeCryptoCache,
    parseSyncEnvelopeRecord,
    rotateEnvelopePassphrase,
    type SyncEnvelopeRecord,
} from './envelopeCrypto';
import type {LearningSyncLocalSnapshot} from './learningCloudSync';
import {
    decryptRemotePayload,
    emptyState,
    owns,
    proof,
    readState,
    sameRemote,
    waitForReadOnly,
    type CloudBackupDeletePreview,
    type CloudBackupDeleteResult,
    type DriveSyncDirection,
    type DriveSyncPorts,
    type DriveSyncPreview,
    type DriveSyncState,
    type DriveSyncStatus,
    type PendingRemoteSync,
    type RemoteSyncCommitOptions,
    type RemoteSyncPrepareOptions,
    type RemoteSyncRuntime,
} from './remoteConfigSyncTypes';

export async function finishRemoteSyncSession<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
): Promise<void> {
    const {ports} = runtime;
    runtime.pending = null;
    runtime.preparedTabId = null;
    clearDriveKeyCache();
    clearEnvelopeCryptoCache();
    let state: DriveSyncState | undefined;
    try {
        state = readState(await ports.readState());
        const changed = state.connected || Boolean(state.prepared);
        delete state.prepared;
        state.connected = false;
        if (changed) await ports.writeState(state);
    } finally {
        try {
            await ports.auth.disconnect();
        } catch (error) {
            if (state) await ports.writeState({...state, cleanupPending: true});
            throw error;
        }
    }
    if (state.cleanupPending) {
        delete state.cleanupPending;
        await ports.writeState(state);
    }
}

export async function getRemoteSyncStatus<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
): Promise<DriveSyncStatus> {
    const {ports} = runtime;
    const availability = ports.auth.availability();
    const state = readState(await ports.readState());
    runtime.preparedTabId = state.prepared?.tabId ?? null;
    // 打开设置不获取令牌；顺便清理旧实现留下的连接或已经过期的事务。
    let cleanupPending = state.cleanupPending;
    if (cleanupPending || state.connected && (!state.prepared || state.prepared.expiresAt <= ports.now())) {
        try {
            await finishRemoteSyncSession(runtime);
            cleanupPending = undefined;
        } catch {
            cleanupPending = true;
        }
    }
    return {
        ...availability,
        account: state.lastSyncedAccount ?? null,
        lastSyncedAt: state.lastSyncedAt,
        ...(cleanupPending ? {cleanupPending} : {}),
        ...(state.remoteCommitPendingLocalSync ? {remoteCommitPendingLocalSync: true as const} : {}),
    };
}

export async function assertRemoteSyncAvailable<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    tabId: number | undefined,
    clientId: string | undefined,
    signal: AbortSignal,
): Promise<void> {
    const state = readState(await waitForReadOnly(runtime.ports.readState(), signal));
    if (state.prepared && state.prepared.expiresAt > runtime.ports.now() && !owns(state, tabId, clientId)) {
        throw new CloudSyncError('另一个设置页面正在确认同步，请先完成或取消该页面的预览。');
    }
}

export async function prepareRemoteDelete<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    tabId: number | undefined,
    clientId: string | undefined,
    signal: AbortSignal,
): Promise<CloudBackupDeletePreview> {
    const {ports} = runtime;
    runtime.pending = null;
    const session = await waitForReadOnly(ports.auth.open(true, signal), signal);
    const state = readState(await waitForReadOnly(ports.readState(), signal));
    // 只读取不透明密文和版本，不解密或导入；旧版、未知格式和损坏密文均可清理。
    signal.throwIfAborted();
    const readDeleteRemote = ports.api.readForDelete ?? ports.api.read;
    const remote = await waitForReadOnly(readDeleteRemote(session, signal), signal);
    signal.throwIfAborted();
    const preview: CloudBackupDeletePreview = {
        id: crypto.randomUUID(),
        account: session.account,
        hasRemote: Boolean(remote),
        canDelete: !remote || canMutateCloudFile(remote.file),
        ...(remote?.file.contentGuard ? {requiresExclusiveAccess: true as const} : {}),
        expiresAt: ports.now() + 10 * 60_000,
    };
    // 不设置 scope：旧客户端不能把删除事务误认为同步同意。MV3 重启后仍能核对同一账号及版本。
    signal.throwIfAborted();
    const sessionVersion = ports.sessionVersion?.(session);
    await ports.writeState({
        ...state,
        connected: true,
        prepared: {
            id: preview.id,
            expiresAt: preview.expiresAt,
            content: '',
            operation: 'delete',
            tabId,
            clientId,
            deletion: {account: session.account, remote, ...(sessionVersion ? {sessionVersion} : {})},
        },
    });
    runtime.preparedTabId = tabId ?? null;
    return preview;
}

export async function commitRemoteDelete<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    id: string,
): Promise<CloudBackupDeleteResult> {
    const {ports} = runtime;
    const state = readState(await ports.readState());
    const prepared = state.prepared;
    if (!prepared || prepared.id !== id || prepared.expiresAt <= ports.now()
        || prepared.operation !== 'delete' || !prepared.deletion || !state.connected) {
        throw new CloudSyncError('删除预览已失效，请重新检查云端备份。');
    }
    const {account, remote, sessionVersion} = prepared.deletion;
    // 在网络删除前消费确认；失败或重试都必须重新展示目标。
    delete state.prepared;
    state.connected = false;
    runtime.pending = null;
    runtime.preparedTabId = null;
    await ports.writeState(state);
    const session = await ports.auth.open(false);
    if (session.account.id !== account.id || (sessionVersion !== undefined && ports.sessionVersion?.(session) !== sessionVersion)) {
        throw new CloudSyncError('删除目标账号或连接已变化，请重新检查云端备份。');
    }
    const readDeleteRemote = ports.api.readForDelete ?? ports.api.read;
    const current = await readDeleteRemote(session);
    if (current && (!sameRemote(current, remote) || current.file.etag !== remote?.file.etag)) {
        throw new CloudSyncError('云端备份已变化，请重新检查后再删除。');
    }
    if (current) {
        if (!canMutateCloudFile(current.file)) {
            throw new CloudSyncError('云端备份缺少安全删除所需的版本信息，请到服务商管理页面手动删除。');
        }
        await ports.api.remove(session, current.file);
        if (await readDeleteRemote(session)) {
            throw new CloudSyncError('删除后仍检测到云端备份，可能已被其他设备重新创建，请重新检查。');
        }
    }
    // 服务器确认不存在后才清除本机合并基线及同步记录；不读写用户配置或连接设置。
    await ports.writeState(emptyState());
    return {...ports.auth.availability(), account: null, lastSyncedAt: null, deleted: Boolean(current)};
}

function accountMatches<Session extends DriveSession>(
    ports: DriveSyncPorts<Session>,
    storedAccountId: string,
    currentAccountId: string,
): boolean {
    return storedAccountId === currentAccountId
        || Boolean(storedAccountId && ports.matchesAccountId?.(storedAccountId, currentAccountId));
}

async function resolvePrepareBaseline<Session extends DriveSession>(
    ports: DriveSyncPorts<Session>,
    remote: DriveRemote | null,
    decryptedRemote: {payload: unknown} | null,
    state: DriveSyncState,
    accountId: string,
    sensitiveDiff: boolean,
    targetKeyMode: DriveEncryptionKeyMode,
    passphrase: string,
    legacyPassphrase?: string,
): Promise<DriveSyncConfig | null> {
    if (!remote || !accountMatches(ports, state.accountId, accountId) || !state.baseline) return null;
    // 普通基线不能给新增的敏感差异提供删除建议；完整基线可安全投影成普通设置。
    try {
        let decryptedBaseline = decryptedRemote!;
        if (state.baseline !== remote.content) {
            decryptedBaseline = await decryptRemotePayload(state.baseline, targetKeyMode, passphrase, legacyPassphrase);
        }
        const snapshot = parseDriveSyncSnapshot(decryptedBaseline.payload);
        if (!sensitiveDiff || snapshot.includesSensitive) {
            return projectDriveSyncConfig(snapshot.config, sensitiveDiff);
        }
    } catch {
        return null;
    }
    return null;
}

async function decryptRemoteWithKey(
    content: string,
    targetKeyMode: DriveEncryptionKeyMode,
    passphrase: string,
    legacyPassphrase?: string,
): Promise<{payload: unknown; remoteKeyMode: DriveEncryptionKeyMode; remoteEnvelopeVersion: 1 | 2 | 3; derivedKey: DerivedDriveEncryptionKey | null}> {
    const metadata = inspectDriveEncryptedEnvelope(content);
    if (metadata.keyMode === 'custom') {
        if (targetKeyMode !== 'custom') {
            throw new DriveEncryptionError('云端备份使用自定义端到端加密口令保护，请先输入同步口令。', 'passphrase-required');
        }
        const opened = await openDriveConfig(content, passphrase, {expectedKeyMode: 'custom'});
        return {payload: opened.value, remoteKeyMode: 'custom', remoteEnvelopeVersion: metadata.version, derivedKey: opened.derivedKey};
    }
    const decryptPassphrase = targetKeyMode === 'custom'
        ? (legacyPassphrase ?? GOOGLE_DRIVE_APPLICATION_PASSPHRASE)
        : passphrase;
    const opened = await openDriveConfig(content, decryptPassphrase, {expectedKeyMode: 'app'});
    return {payload: opened.value, remoteKeyMode: 'app', remoteEnvelopeVersion: metadata.version, derivedKey: opened.derivedKey};
}

async function persistPreparedPreview<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    state: DriveSyncState,
    accountId: string,
    preview: DriveSyncPreview,
    pendingSync: Omit<PendingRemoteSync, 'proof' | 'derivedKey'>,
    passphrase: string,
    targetKeyMode: DriveEncryptionKeyMode,
    includeSensitive: boolean,
    tabId: number | undefined,
    clientId: string | undefined,
    sessionVersion: string | undefined,
    signal: AbortSignal,
    reusedDerivedKey?: DerivedDriveEncryptionKey | null,
): Promise<DriveSyncPreview> {
    const derivedKey = reusedDerivedKey ?? await deriveDriveEncryptionKey(passphrase, {keyMode: targetKeyMode});
    signal.throwIfAborted();
    const previewProof = await proof(preview.id, passphrase, targetKeyMode);
    runtime.pending = {...pendingSync, proof: previewProof, derivedKey};
    // MV3 休眠后的授权范围同时保存在密文与事务元数据中；完整原始本机快照供检测与回滚。
    const content = await encryptDrivePreviewWithKey({
        preview: {...preview, changes: []},
        local: pendingSync.originalLocal,
        proof: previewProof,
        ...(hasAnyLearningSyncScope(pendingSync.learningScope)
            ? {learningScope: pendingSync.learningScope, localLearning: pendingSync.localLearning}
            : {}),
    }, derivedKey);
    signal.throwIfAborted();
    await runtime.ports.writeState({
        ...state,
        connected: true,
        prepared: {
            id: preview.id, expiresAt: preview.expiresAt, content, tabId, clientId, accountId,
            ...(sessionVersion ? {sessionVersion} : {}),
            format: 2, scope: includeSensitive ? 'complete' : 'settings',
            ...(targetKeyMode === 'custom' ? {keyMode: 'custom' as const} : {}),
            remote: pendingSync.remote,
        },
    });
    runtime.preparedTabId = tabId ?? null;
    return preview;
}

export async function prepareRemoteSync<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    passphrase: string,
    tabId: number | undefined,
    clientId: string | undefined,
    includeSensitive: boolean,
    signal: AbortSignal,
    options?: RemoteSyncPrepareOptions,
): Promise<DriveSyncPreview> {
    const {ports} = runtime;
    validateDriveSyncConsent(includeSensitive);
    validateDrivePassphrase(passphrase);
    const targetKeyMode: DriveEncryptionKeyMode = options?.keyMode ?? 'app';
    if (ports.requireCustomPassphrase && targetKeyMode !== 'custom') {
        throw new DriveEncryptionError('当前同步后端必须先启用自定义端到端加密口令。', 'passphrase-required');
    }
    if (ports.requireCustomPassphraseForSensitive && includeSensitive && targetKeyMode !== 'custom') {
        throw new DriveEncryptionError('当前同步后端上传敏感凭据前，必须先启用自定义端到端加密口令。', 'passphrase-required');
    }
    const learningScope = normalizeLearningSyncScope(options?.learningScope);
    const interactive = options?.interactive ?? true;
    runtime.pending = null;
    const session = await waitForReadOnly(ports.auth.open(interactive, signal), signal);
    const state = readState(await waitForReadOnly(ports.readState(), signal));
    delete state.prepared;
    const originalLocal = structuredClone(await waitForReadOnly(ports.snapshot(), signal));
    const local = toDriveSyncConfig(originalLocal);
    signal.throwIfAborted();
    const remote = await waitForReadOnly(ports.api.read(session, signal), signal);
    signal.throwIfAborted();
    const decryptedRemote = remote ? await decryptRemoteWithKey(remote.content, targetKeyMode, passphrase, options?.legacyPassphrase) : null;
    const remoteSnapshot = decryptedRemote ? parseDriveSyncSnapshot(decryptedRemote.payload) : null;
    const remoteKeyMode = decryptedRemote?.remoteKeyMode ?? null;
    const remoteEnvelopeVersion = decryptedRemote?.remoteEnvelopeVersion ?? null;
    const remoteIncludesSensitive = remoteSnapshot?.includesSensitive ?? false;
    const sensitiveDiff = includeSensitive && remoteIncludesSensitive;
    const remoteConfig = remoteSnapshot ? projectDriveSyncConfig(remoteSnapshot.config, sensitiveDiff) : null;
    const baseline = await resolvePrepareBaseline(
        ports, remote, decryptedRemote, state, session.account.id, sensitiveDiff, targetKeyMode, passphrase, options?.legacyPassphrase,
    );
    const diff = remoteConfig ? buildDriveSyncDiff(baseline, projectDriveSyncConfig(local, sensitiveDiff), remoteConfig) : null;
    const remoteLearning = remoteSnapshot?.learning ?? null;
    const localLearning = ports.learning && hasAnyLearningSyncScope(learningScope)
        ? await waitForReadOnly(ports.learning.captureLocal(learningScope), signal)
        : null;
    const learningPreview = ports.learning && hasAnyLearningSyncScope(learningScope)
        ? ports.learning.preview(learningScope, localLearning, remoteLearning)
        : null;
    const encryptionUpgradeNeeded = Boolean(
        remote && (
            remoteKeyMode !== targetKeyMode
            || (targetKeyMode === 'custom' && remoteEnvelopeVersion === 2)
        ),
    );
    const preview: DriveSyncPreview = {
        id: crypto.randomUUID(),
        account: session.account,
        hasRemote: Boolean(remote),
        includeSensitive,
        remoteIncludesSensitive,
        hasBaseline: Boolean(baseline),
        ...(targetKeyMode === 'custom' ? {keyMode: 'custom' as const} : {}),
        ...(remoteKeyMode && (remoteKeyMode === 'custom' || targetKeyMode === 'custom') ? {remoteKeyMode} : {}),
        ...(encryptionUpgradeNeeded ? {encryptionUpgradeNeeded: true as const} : {}),
        ...(learningPreview ? {learningSummary: learningPreview.summary} : {}),
        ...(remote?.file.readOnly ? {canUpload: false as const} : {}),
        ...(remote?.file.contentGuard ? {requiresExclusiveAccess: true as const} : {}),
        changes: diff?.changes ?? [],
        expiresAt: ports.now() + 10 * 60_000,
    };
    const reusableDerivedKey = !encryptionUpgradeNeeded ? decryptedRemote?.derivedKey : undefined;
    return persistPreparedPreview(
        runtime, state, session.account.id, preview,
        {
            preview, local, originalLocal, remote, remoteConfig, diff,
            keyMode: targetKeyMode, remoteKeyMode, remoteEnvelopeVersion,
            learningScope, localLearning, remoteLearning,
            mergedLearning: learningPreview?.merged ?? null,
        },
        passphrase, targetKeyMode, includeSensitive, tabId, clientId, ports.sessionVersion?.(session), signal,
        reusableDerivedKey,
    );
}

async function restorePendingFromPrepared<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    state: DriveSyncState,
    passphrase: string,
    targetKeyMode: DriveEncryptionKeyMode,
    options?: RemoteSyncCommitOptions,
): Promise<PendingRemoteSync> {
    const prepared = state.prepared!;
    const opened = await openDrivePreview(prepared.content, passphrase, {expectedKeyMode: targetKeyMode});
    const restored = opened.value as {
        preview: DriveSyncPreview;
        local: DriveSyncConfig;
        proof: string;
        learningScope?: LearningSyncScope;
        localLearning?: LearningSyncBundle | null;
    };
    if (!restored.preview || typeof restored.preview.includeSensitive !== 'boolean'
        || typeof restored.preview.remoteIncludesSensitive !== 'boolean'
        || !restored.local || typeof restored.local !== 'object' || Array.isArray(restored.local)) {
        throw new CloudSyncError('同步预览缺少敏感信息范围，请重新生成。');
    }
    const local = parseDriveSyncPayload(driveSyncPayload(restored.local, true));
    const remote = prepared.remote ?? null;
    const decryptedRemote = remote ? await decryptRemotePayload(remote.content, targetKeyMode, passphrase, options?.legacyPassphrase) : null;
    const snapshot = decryptedRemote ? parseDriveSyncSnapshot(decryptedRemote.payload) : null;
    if ((snapshot?.includesSensitive ?? false) !== restored.preview.remoteIncludesSensitive) {
        throw new CloudSyncError('同步预览范围已变化，请重新生成。');
    }
    const sensitiveDiff = restored.preview.includeSensitive && restored.preview.remoteIncludesSensitive;
    const remoteConfig = snapshot ? projectDriveSyncConfig(snapshot.config, sensitiveDiff) : null;
    const baselinePayload = restored.preview.hasBaseline
        ? (remote && state.baseline === remote.content
            ? decryptedRemote!.payload
            : (await decryptRemotePayload(state.baseline, targetKeyMode, passphrase, options?.legacyPassphrase)).payload)
        : null;
    const baseline = baselinePayload
        ? projectDriveSyncConfig(parseDriveSyncPayload(baselinePayload), sensitiveDiff)
        : null;
    const learningScope = normalizeLearningSyncScope(restored.learningScope);
    const localLearning = restored.localLearning ?? null;
    const remoteLearning = snapshot?.learning ?? null;
    const mergedLearning = runtime.ports.learning && hasAnyLearningSyncScope(learningScope)
        ? runtime.ports.learning.preview(learningScope, localLearning, remoteLearning).merged
        : null;
    return {
        ...restored,
        originalLocal: restored.local,
        local,
        remote,
        remoteConfig,
        diff: remoteConfig ? buildDriveSyncDiff(baseline, projectDriveSyncConfig(local, sensitiveDiff), remoteConfig) : null,
        keyMode: targetKeyMode,
        remoteKeyMode: decryptedRemote?.remoteKeyMode ?? null,
        remoteEnvelopeVersion: decryptedRemote?.remoteEnvelopeVersion ?? null,
        learningScope,
        localLearning,
        remoteLearning,
        mergedLearning,
        ...(opened.derivedKey ? {derivedKey: opened.derivedKey} : {}),
    };
}

function resolveCommitTargetConfig(
    current: PendingRemoteSync,
    direction: DriveSyncDirection,
    choices: Record<string, unknown>,
): DriveSyncConfig {
    const sensitiveDiff = current.preview.includeSensitive && current.preview.remoteIncludesSensitive;
    let next: DriveSyncConfig;
    if (direction === 'upload') next = current.local;
    else if (direction === 'download' && current.remoteConfig) {
        next = sensitiveDiff ? current.remoteConfig : restoreDriveSyncSettings(current.local, current.remoteConfig);
    } else if (direction === 'merge' && current.diff) {
        const merged = resolveDriveSyncDiff(current.diff, choices);
        next = sensitiveDiff ? merged : restoreDriveSyncSettings(current.local, merged);
    } else {
        throw new CloudSyncError('无效的同步方向，请重新选择。');
    }
    // 必须在任何云端写入之前验证完整配置、服务引用与学习数据容量边界；不能依赖 apply 才发现无效合并。
    return parseDriveSyncPayload(driveSyncPayload(next, true));
}

async function persistAndApplyCommit<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    session: Session,
    state: DriveSyncState,
    current: PendingRemoteSync,
    next: DriveSyncConfig,
    direction: DriveSyncDirection,
    passphrase: string,
    targetKeyMode: DriveEncryptionKeyMode,
    learningSnapshot?: LearningSyncLocalSnapshot,
): Promise<DriveSyncStatus> {
    const {ports} = runtime;
    const cloudConfig = projectDriveSyncConfig(next, current.preview.includeSensitive);
    const nextCloudLearning = ports.learning && hasAnyLearningSyncScope(current.learningScope)
        ? ports.learning.selectCloudBundle(direction, current.learningScope, current.localLearning, current.remoteLearning, current.mergedLearning)
        : current.remoteLearning;
    const learningChanged = !driveValuesEqual(nextCloudLearning ?? null, current.remoteLearning ?? null);
    const encryptionChanged = Boolean(
        current.remote && (
            current.remoteKeyMode !== targetKeyMode
            || (targetKeyMode === 'custom' && current.remoteEnvelopeVersion === 2)
        ),
    );
    const remoteChanged = !current.remoteConfig
        || current.preview.includeSensitive !== current.preview.remoteIncludesSensitive
        || !driveValuesEqual(cloudConfig, current.remoteConfig)
        || learningChanged
        || encryptionChanged;
    let content: string;
    if (direction === 'download' || !remoteChanged) {
        content = current.remote!.content;
    } else if (current.derivedKey) {
        content = await encryptDriveConfigWithKey(driveSyncPayload(next, current.preview.includeSensitive, nextCloudLearning), current.derivedKey);
    } else {
        content = await encryptDriveConfig(driveSyncPayload(next, current.preview.includeSensitive, nextCloudLearning), passphrase, {keyMode: targetKeyMode});
    }
    if (!sameRemote(await ports.api.read(session), current.remote)) {
        throw new CloudSyncError('云端配置已变化，请重新生成同步预览。');
    }
    let committedFile: DriveFile;
    const didWriteRemote = direction !== 'download' && remoteChanged;
    if (didWriteRemote) {
        if (current.remote?.file.readOnly) {
            throw new CloudSyncError('云端备份缺少安全覆盖所需的版本信息；仍可恢复，请重新读取后重试。');
        }
        // 在写入远端前再次核验本机快照，缩小上传/合并与本地写入之间的竞态窗口。
        if (!driveValuesEqual(await ports.snapshot(), current.originalLocal)) {
            throw new CloudSyncError('本机配置已变化，请重新生成同步预览。');
        }
        committedFile = await ports.api.write(session, content, current.remote?.file ?? null);
    } else {
        committedFile = current.remote!.file;
    }
    const markRemoteCommitPendingLocalSync = async () => {
        if (!didWriteRemote) return;
        try {
            await ports.writeState({
                version: 1,
                connected: false,
                accountId: state.accountId,
                baseline: state.baseline,
                lastSyncedAt: state.lastSyncedAt,
                ...(state.lastSyncedAccount ? {lastSyncedAccount: state.lastSyncedAccount} : {}),
                ...(state.cleanupPending ? {cleanupPending: true as const} : {}),
                remoteCommitPendingLocalSync: true,
            });
        } catch (stateError) {
            console.warn('[FluentRead] 标记云端已提交待本机同步状态失败', stateError);
        }
    };
    const runLocal = <T>(operation: () => Promise<T>): Promise<T> => (
        ports.runLocalMutation ? ports.runLocalMutation(operation) : operation()
    );
    const localChanged = !driveValuesEqual(next, current.local);
    if (localChanged) {
        await runLocal(async () => {
            if (!driveValuesEqual(await ports.snapshot(), current.originalLocal)) {
                await markRemoteCommitPendingLocalSync();
                throw new CloudSyncError(
                    didWriteRemote
                        ? '云端已更新，但本机配置已变化，请重新预览并完成本机同步。'
                        : '本机配置已变化，请重新生成同步预览。',
                );
            }
            try {
                await ports.apply(next);
            } catch {
                try {
                    await ports.apply(current.originalLocal);
                } catch {
                    await markRemoteCommitPendingLocalSync();
                    throw new CloudSyncError('本机保存和恢复失败，请重新打开设置检查配置；云端保留本次加密快照。');
                }
                await markRemoteCommitPendingLocalSync();
                throw new CloudSyncError(
                    didWriteRemote
                        ? '云端已更新，但本机保存失败，已恢复原配置；请重新预览后重试完成本机同步。'
                        : '本机保存失败，已恢复原配置；请重新预览后重试。',
                );
            }
        });
    }
    if (ports.learning && hasAnyLearningSyncScope(current.learningScope) && direction !== 'upload') {
        try {
            await ports.learning.applyLocal(direction, current.learningScope, current.remoteLearning, current.mergedLearning, learningSnapshot);
        } catch (learningError) {
            if (localChanged) {
                try {
                    await runLocal(() => ports.apply(current.originalLocal));
                } catch {
                    await markRemoteCommitPendingLocalSync();
                    throw new CloudSyncError('本机学习数据写入和配置恢复失败，请重新打开设置检查配置；云端保留本次加密快照。');
                }
            }
            await markRemoteCommitPendingLocalSync();
            throw learningError;
        }
    }
    const committedAccount = ports.resolveCommittedAccount
        ? ports.resolveCommittedAccount(session, committedFile)
        : session.account;
    const syncedAt = ports.now();
    await ports.writeState({
        version: 1,
        connected: false,
        accountId: committedAccount.id,
        baseline: content,
        lastSyncedAt: syncedAt,
        lastSyncedAccount: committedAccount,
    });
    return {...ports.auth.availability(), account: committedAccount, lastSyncedAt: syncedAt};
}

export async function commitRemoteSync<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    id: string,
    passphrase: string,
    direction: DriveSyncDirection,
    choices: Record<string, unknown>,
    options?: RemoteSyncCommitOptions,
): Promise<DriveSyncStatus> {
    const {ports} = runtime;
    validateDrivePassphrase(passphrase);
    const targetKeyMode: DriveEncryptionKeyMode = options?.keyMode ?? 'app';
    const state = readState(await ports.readState());
    if (!state.prepared || state.prepared.id !== id || state.prepared.expiresAt <= ports.now()) {
        throw new CloudSyncError('同步预览已失效，请重新生成。');
    }
    // 旧 worker 的待确认事务没有明确的本次范围，绝不能默认解释为允许上传秘密。
    if (state.prepared.scope !== 'settings' && state.prepared.scope !== 'complete') {
        throw new CloudSyncError('同步预览缺少敏感信息范围，请重新生成。');
    }
    const preparedKeyMode: DriveEncryptionKeyMode = state.prepared.keyMode ?? 'app';
    if (preparedKeyMode !== targetKeyMode) throw new CloudSyncError('同步加密口令模式已变化，请重新生成预览。');
    if (!runtime.pending) {
        runtime.pending = await restorePendingFromPrepared(runtime, state, passphrase, targetKeyMode, options);
    }
    if (runtime.pending.preview.includeSensitive !== (state.prepared.scope === 'complete')) {
        throw new CloudSyncError('同步预览范围已变化，请重新生成。');
    }
    const preparedSessionVersion = state.prepared.sessionVersion;
    const current = runtime.pending;
    runtime.pending = null; // 一次性确认；任何失败都要求重新预览。
    runtime.preparedTabId = null;
    delete state.prepared;
    await ports.writeState(state);
    if (!current || current.preview.id !== id || current.preview.expiresAt <= ports.now()) {
        throw new CloudSyncError('同步预览已失效，请重新生成。');
    }
    if (ports.requireCustomPassphrase && targetKeyMode !== 'custom') {
        throw new DriveEncryptionError('当前同步后端必须先启用自定义端到端加密口令。', 'passphrase-required');
    }
    if (ports.requireCustomPassphraseForSensitive && current.preview.includeSensitive && targetKeyMode !== 'custom') {
        throw new DriveEncryptionError('当前同步后端上传敏感凭据前，必须先启用自定义端到端加密口令。', 'passphrase-required');
    }
    if (await proof(id, passphrase, targetKeyMode) !== current.proof) {
        throw new CloudSyncError('同步口令已修改，请重新生成预览。');
    }
    if (!state.connected) throw new CloudSyncError('本次同步授权已结束，请重新生成预览。');
    const session = await ports.auth.open(false);
    if (session.account.id !== current.preview.account.id
        || (preparedSessionVersion !== undefined && ports.sessionVersion?.(session) !== preparedSessionVersion)) {
        throw new CloudSyncError(ports.accountChangedError ?? '同步连接已变化，请重新生成预览。');
    }
    if (!driveValuesEqual(await ports.snapshot(), current.originalLocal)) {
        throw new CloudSyncError('本机配置已变化，请重新生成同步预览。');
    }
    let learningSnapshot: LearningSyncLocalSnapshot | undefined;
    if (ports.learning && hasAnyLearningSyncScope(current.learningScope)) {
        const captured = ports.learning.captureSnapshot
            ? await ports.learning.captureSnapshot(current.learningScope)
            : {bundle: await ports.learning.captureLocal(current.learningScope), snapshot: undefined};
        learningSnapshot = captured.snapshot;
        if (!driveValuesEqual(captured.bundle, current.localLearning)) {
            throw new CloudSyncError('本机学习数据已变化，请重新生成同步预览。');
        }
    }
    const next = resolveCommitTargetConfig(current, direction, choices);
    if (ports.learning && hasAnyLearningSyncScope(current.learningScope) && direction !== 'upload') {
        await ports.learning.validateApply(direction, current.learningScope, current.remoteLearning, current.mergedLearning, learningSnapshot);
    }
    return persistAndApplyCommit(runtime, session, state, current, next, direction, passphrase, targetKeyMode, learningSnapshot);
}

export interface RotateRemoteEnvelopeOptions {
    oldPassphrase: string;
    newPassphrase: string;
    expectedUpdatedAt: number;
}

export async function rotateRemoteEnvelopePassphrase<Session extends DriveSession>(
    runtime: RemoteSyncRuntime<Session>,
    options: RotateRemoteEnvelopeOptions,
): Promise<SyncEnvelopeRecord> {
    const {ports} = runtime;
    const session = await ports.auth.open(false);
    let latestRemote: DriveRemote | null = null;
    try {
        return await rotateEnvelopePassphrase({
            oldPassphrase: options.oldPassphrase,
            newPassphrase: options.newPassphrase,
            expectedUpdatedAt: options.expectedUpdatedAt,
            now: () => ports.now(),
            readCurrent: async () => {
                latestRemote = await ports.api.read(session);
                if (latestRemote?.file.readOnly) {
                    throw new CloudSyncError('云端备份缺少安全覆盖所需的版本信息；仍可恢复，请重新读取后重试。');
                }
                return latestRemote ? parseSyncEnvelopeRecord(latestRemote.content) : null;
            },
            writeRotated: async (next) => {
                await ports.api.write(session, JSON.stringify(next), latestRemote!.file);
                return next;
            },
        });
    } finally {
        await finishRemoteSyncSession(runtime);
    }
}
