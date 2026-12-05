/**
 * @file src/services/config/remoteConfigSync.ts
 * 文件职责：编排 Google Drive 与 WebDAV 共用的范围化云备份、自定义端到端加密口令升级与学习资产合并事务。
 * 主要内容：单次授权、账号绑定、上次成功同步的账号记录、兼容 v1 与自定义口令 v2 密文信封及平滑升级、密文基线、三方合并、可选学习资产差异预览与提交、
 * 掩码预览、可安全中断读取的预览取消、只读恢复与内容核验兼容能力、绑定账号与文件版本的删除确认、过期检查与授权缓存清理；清理失败独立提示。
 * 模块边界：通过端口读写配置、学习仓库与云端存储；不持久化口令，不向设置页面传递完整配置或明文凭据。
 */
import {buildDriveSyncDiff, driveSyncPayload, driveValuesEqual, parseDriveSyncPayload, resolveDriveSyncDiff, toDriveSyncConfig, parseDriveSyncSnapshot, projectDriveSyncConfig, restoreDriveSyncSettings, validateDriveSyncConsent, type DriveSyncConfig, type DriveSyncDiff} from '@/src/core/config/driveSync';
import {DEFAULT_LEARNING_SYNC_SCOPE, hasAnyLearningSyncScope, normalizeLearningSyncScope, type LearningSyncBundle, type LearningSyncPreviewSummary, type LearningSyncScope} from '@/src/core/config/learningSync';
import {GOOGLE_DRIVE_APPLICATION_PASSPHRASE} from '@/src/platform/google-drive/constants';
import {decryptDriveConfig, deriveDriveEncryptionKey, DriveEncryptionError, encryptDriveConfig, encryptDriveConfigWithKey, decryptDrivePreview, encryptDrivePreviewWithKey, inspectDriveEncryptedEnvelope, validateDrivePassphrase, type DerivedDriveEncryptionKey, type DriveEncryptionKeyMode} from '@/src/platform/google-drive/encryption';
import {canMutateCloudFile, CloudSyncError, type CloudSyncAccount as DriveAccount, type CloudSyncSession as DriveSession, type CloudSyncFile as DriveFile, type CloudSyncRemote as DriveRemote} from '@/src/core/config/cloudSync';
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
    prepared?: {id: string; expiresAt: number; content: string; tabId?: number; clientId?: string; format?: 2; scope?: 'settings' | 'complete'; keyMode?: DriveEncryptionKeyMode; remote?: DriveRemote | null; operation?: 'delete'; deletion?: {account: DriveAccount; remote: DriveRemote | null}};
}
export interface DriveSyncStatus {available: boolean; reason: string; account: DriveAccount | null; lastSyncedAt: number | null; cleanupPending?: true}
export interface CloudBackupDeletePreview {id: string; account: DriveAccount; hasRemote: boolean; canDelete: boolean; requiresExclusiveAccess?: true; expiresAt: number}
export interface CloudBackupDeleteResult extends DriveSyncStatus {deleted: boolean}
export interface DriveSyncPreview {
    id: string;
    account: DriveAccount;
    hasRemote: boolean;
    includeSensitive: boolean;
    remoteIncludesSensitive: boolean;
    hasBaseline: boolean;
    keyMode?: DriveEncryptionKeyMode;
    remoteKeyMode?: DriveEncryptionKeyMode;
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
    auth: {availability(): {available: boolean; reason: string}; open(interactive?: boolean, signal?: AbortSignal): Promise<Session>; disconnect(): Promise<void>};
    api: {read(session: Session, signal?: AbortSignal): Promise<DriveRemote | null>; write(session: Session, content: string, previous: DriveFile | null): Promise<DriveFile>; remove(session: Session, previous: DriveFile): Promise<void>};
    snapshot(): Promise<Record<string, unknown>>;
    apply(config: DriveSyncConfig): Promise<void>;
    readState(): Promise<unknown>;
    writeState(state: DriveSyncState): Promise<void>;
    now(): number;
    accountChangedError?: string;
    learning?: LearningCloudSyncService;
    /** 若为 true（如 browser.storage.sync），上传敏感凭据前必须启用自定义端到端加密口令。 */
    requireCustomPassphraseForSensitive?: boolean;
    /** 仅在认证及读取端口可在取消后阻止后续带凭据请求时启用。 */
}
interface Pending {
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
function emptyState(): DriveSyncState {return {version: 1, connected: false, accountId: '', baseline: '', lastSyncedAt: null};}
function readState(value: unknown): DriveSyncState {
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 || !('connected' in value) || typeof value.connected !== 'boolean' || !('accountId' in value) || typeof value.accountId !== 'string' || !('baseline' in value) || typeof value.baseline !== 'string' || !('lastSyncedAt' in value) || !(value.lastSyncedAt === null || typeof value.lastSyncedAt === 'number')) return emptyState();
    const prepared = 'prepared' in value ? value.prepared as DriveSyncState['prepared'] : undefined;
    const lastAccount = 'lastSyncedAccount' in value ? value.lastSyncedAccount as Partial<DriveAccount> | null : null;
    return {version: 1, connected: value.connected, accountId: value.accountId, baseline: value.baseline, lastSyncedAt: value.lastSyncedAt,
        ...(lastAccount && typeof lastAccount.id === 'string' && typeof lastAccount.email === 'string' ? {lastSyncedAccount: {id: lastAccount.id, email: lastAccount.email}} : {}),
        ...('cleanupPending' in value && value.cleanupPending === true ? {cleanupPending: true as const} : {}),
        ...(prepared && typeof prepared.id === 'string' && typeof prepared.expiresAt === 'number' && typeof prepared.content === 'string' ? {prepared} : {}),
    };
}
async function proof(id: string, passphrase: string, keyMode: DriveEncryptionKeyMode): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${id}:${keyMode}:${passphrase}`));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
function sameRemote(left: DriveRemote | null, right: DriveRemote | null): boolean {
    return left === null ? right === null : right !== null && left.file.id === right.file.id && left.file.version === right.file.version && left.content === right.content;
}
function owns(state: DriveSyncState, tabId?: number, clientId?: string): boolean {
    return state.prepared?.tabId === tabId && state.prepared?.clientId === clientId;
}
async function decryptRemotePayload(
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
export function createRemoteConfigSync<Session extends DriveSession>(ports: DriveSyncPorts<Session>) {
    let pending: Pending | null = null;
    const preparations = new Set<{tabId?: number; clientId?: string; controller: AbortController}>();
    const waitForReadOnly = <T>(operation: Promise<T>, signal: AbortSignal): Promise<T> => {
        return new Promise((resolve, reject) => {
            const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
            signal.addEventListener('abort', abort, {once: true});
            operation.then(value => {signal.removeEventListener('abort', abort); resolve(value);}, error => {signal.removeEventListener('abort', abort); reject(error);});
            if (signal.aborted) abort();
        });
    };
    const cancelPreparing = (tabId?: number, clientId?: string) => {
        for (const owner of preparations) {
            if ((tabId === undefined || owner.tabId === tabId) && (clientId === undefined || owner.clientId === clientId)) owner.controller.abort();
        }
    };
    let queue: Promise<unknown> = Promise.resolve();
    function exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const result = queue.then(operation);
        queue = result.catch(() => undefined);
        return result;
    }
    async function finishSession(): Promise<void> {
        pending = null;
        let state: DriveSyncState | undefined;
        try {
            state = readState(await ports.readState());
            const changed = state.connected || Boolean(state.prepared);
            delete state.prepared;
            state.connected = false;
            if (changed) await ports.writeState(state);
        } finally {
            try {await ports.auth.disconnect();}
            catch (error) {
                if (state) await ports.writeState({...state, cleanupPending: true});
                throw error;
            }
        }
        if (state.cleanupPending) {
            delete state.cleanupPending;
            await ports.writeState(state);
        }
    }
    async function status(): Promise<DriveSyncStatus> {
        const availability = ports.auth.availability();
        const state = readState(await ports.readState());
        // 打开设置不获取令牌；顺便清理旧实现留下的连接或已经过期的事务。
        let cleanupPending = state.cleanupPending;
        if (cleanupPending || state.connected && (!state.prepared || state.prepared.expiresAt <= ports.now())) {
            try {await finishSession(); cleanupPending = undefined;} catch {cleanupPending = true;}
        }
        return {...availability, account: state.lastSyncedAccount ?? null, lastSyncedAt: state.lastSyncedAt, ...(cleanupPending ? {cleanupPending} : {})};
    }
    async function assertAvailable(tabId: number | undefined, clientId: string | undefined, signal: AbortSignal) {
        const state = readState(await waitForReadOnly(ports.readState(), signal));
        if (state.prepared && state.prepared.expiresAt > ports.now() && !owns(state, tabId, clientId)) throw new CloudSyncError('另一个设置页面正在确认同步，请先完成或取消该页面的预览。');
    }
    async function prepareDelete(tabId: number | undefined, clientId: string | undefined, signal: AbortSignal): Promise<CloudBackupDeletePreview> {
        pending = null;
        const session = await waitForReadOnly(ports.auth.open(true, signal), signal);
        const state = readState(await waitForReadOnly(ports.readState(), signal));
        // 只读取不透明密文和版本，不解密或导入；旧版、未知格式和损坏密文均可清理。
        signal.throwIfAborted();
        const remote = await waitForReadOnly(ports.api.read(session, signal), signal);
        signal.throwIfAborted();
        const preview = {id: crypto.randomUUID(), account: session.account, hasRemote: Boolean(remote), canDelete: !remote || canMutateCloudFile(remote.file), ...(remote?.file.contentGuard ? {requiresExclusiveAccess: true as const} : {}), expiresAt: ports.now() + 10 * 60_000};
        // 不设置 scope：旧客户端不能把删除事务误认为同步同意。MV3 重启后仍能核对同一账号及版本。
        signal.throwIfAborted();
        await ports.writeState({...state, connected: true, prepared: {id: preview.id, expiresAt: preview.expiresAt, content: '', operation: 'delete', tabId, clientId, deletion: {account: session.account, remote}}});
        return preview;
    }
    async function commitDelete(id: string): Promise<CloudBackupDeleteResult> {
        const state = readState(await ports.readState());
        const prepared = state.prepared;
        if (!prepared || prepared.id !== id || prepared.expiresAt <= ports.now() || prepared.operation !== 'delete' || !prepared.deletion || !state.connected) throw new CloudSyncError('删除预览已失效，请重新检查云端备份。');
        const {account, remote} = prepared.deletion;
        // 在网络删除前消费确认；失败或重试都必须重新展示目标。
        delete state.prepared;
        state.connected = false;
        pending = null;
        await ports.writeState(state);
        const session = await ports.auth.open(false);
        if (session.account.id !== account.id) throw new CloudSyncError('删除目标账号或连接已变化，请重新检查云端备份。');
        const current = await ports.api.read(session);
        if (current && (!sameRemote(current, remote) || current.file.etag !== remote?.file.etag)) throw new CloudSyncError('云端备份已变化，请重新检查后再删除。');
        if (current) {
            if (!canMutateCloudFile(current.file)) throw new CloudSyncError('云端备份缺少安全删除所需的版本信息，请到服务商管理页面手动删除。');
            await ports.api.remove(session, current.file);
            if (await ports.api.read(session)) throw new CloudSyncError('删除后仍检测到云端备份，可能已被其他设备重新创建，请重新检查。');
        }
        // 服务器确认不存在后才清除本机合并基线及同步记录；不读写用户配置或连接设置。
        await ports.writeState(emptyState());
        return {...ports.auth.availability(), account: null, lastSyncedAt: null, deleted: Boolean(current)};
    }
    async function prepare(passphrase: string, tabId: number | undefined, clientId: string | undefined, includeSensitive: boolean, signal: AbortSignal, options?: RemoteSyncPrepareOptions): Promise<DriveSyncPreview> {
        validateDriveSyncConsent(includeSensitive);
        validateDrivePassphrase(passphrase);
        const targetKeyMode: DriveEncryptionKeyMode = options?.keyMode ?? 'app';
        if (ports.requireCustomPassphraseForSensitive && includeSensitive && targetKeyMode !== 'custom') {
            throw new DriveEncryptionError('当前同步后端上传敏感凭据前，必须先启用自定义端到端加密口令。', 'passphrase-required');
        }
        const learningScope = normalizeLearningSyncScope(options?.learningScope);
        const interactive = options?.interactive ?? true;
        pending = null;
        const session = await waitForReadOnly(ports.auth.open(interactive, signal), signal);
        const previous = readState(await waitForReadOnly(ports.readState(), signal));
        // 换账号只重置合并基线；取消或授权失败时仍能看到上次成功同步的账号及时间。
        const state = previous.accountId === session.account.id ? previous : {...emptyState(), lastSyncedAt: previous.lastSyncedAt, ...(previous.lastSyncedAccount ? {lastSyncedAccount: previous.lastSyncedAccount} : {})};
        delete state.prepared;
        const originalLocal = structuredClone(await waitForReadOnly(ports.snapshot(), signal));
        const local = toDriveSyncConfig(originalLocal);
        signal.throwIfAborted();
        const remote = await waitForReadOnly(ports.api.read(session, signal), signal);
        signal.throwIfAborted();
        const decryptedRemote = remote ? await decryptRemotePayload(remote.content, targetKeyMode, passphrase, options?.legacyPassphrase) : null;
        const remoteSnapshot = decryptedRemote ? parseDriveSyncSnapshot(decryptedRemote.payload) : null;
        const remoteKeyMode = decryptedRemote?.remoteKeyMode ?? null;
        const remoteEnvelopeVersion = decryptedRemote?.remoteEnvelopeVersion ?? null;
        const remoteIncludesSensitive = remoteSnapshot?.includesSensitive ?? false;
        const sensitiveDiff = includeSensitive && remoteIncludesSensitive;
        const remoteConfig = remoteSnapshot ? projectDriveSyncConfig(remoteSnapshot.config, sensitiveDiff) : null;
        let baseline: DriveSyncConfig | null = null;
        if (remote && state.accountId === session.account.id && state.baseline) {
            // 普通基线不能给新增的敏感差异提供删除建议；完整基线可安全投影成普通设置。
            try {
                let decryptedBaseline = decryptedRemote!;
                if (state.baseline !== remote.content) {
                    decryptedBaseline = await decryptRemotePayload(state.baseline, targetKeyMode, passphrase, options?.legacyPassphrase);
                }
                const snapshot = parseDriveSyncSnapshot(decryptedBaseline.payload);
                if (!sensitiveDiff || snapshot.includesSensitive) {
                    baseline = projectDriveSyncConfig(snapshot.config, sensitiveDiff);
                }
            } catch {baseline = null;}
        }
        const diff = remoteConfig ? buildDriveSyncDiff(baseline, projectDriveSyncConfig(local, sensitiveDiff), remoteConfig) : null;
        const remoteLearning = remoteSnapshot?.learning ?? null;
        const localLearning = ports.learning && hasAnyLearningSyncScope(learningScope)
            ? await waitForReadOnly(ports.learning.captureLocal(learningScope), signal)
            : null;
        const learningPreview = ports.learning && hasAnyLearningSyncScope(learningScope)
            ? ports.learning.preview(learningScope, localLearning, remoteLearning)
            : null;
        const preview: DriveSyncPreview = {
            id: crypto.randomUUID(),
            account: session.account,
            hasRemote: Boolean(remote),
            includeSensitive,
            remoteIncludesSensitive,
            hasBaseline: Boolean(baseline),
            ...(targetKeyMode === 'custom' ? {keyMode: 'custom' as const} : {}),
            ...(remoteKeyMode && (remoteKeyMode === 'custom' || targetKeyMode === 'custom') ? {remoteKeyMode} : {}),
            ...(learningPreview ? {learningSummary: learningPreview.summary} : {}),
            ...(remote?.file.readOnly ? {canUpload: false as const} : {}),
            ...(remote?.file.contentGuard ? {requiresExclusiveAccess: true as const} : {}),
            changes: diff?.changes ?? [],
            expiresAt: ports.now() + 10 * 60_000,
        };
        const derivedKey = await deriveDriveEncryptionKey(passphrase, {keyMode: targetKeyMode});
        signal.throwIfAborted();
        pending = {
            preview,
            local,
            originalLocal,
            remote,
            remoteConfig,
            diff,
            proof: await proof(preview.id, passphrase, targetKeyMode),
            keyMode: targetKeyMode,
            remoteKeyMode,
            remoteEnvelopeVersion,
            learningScope,
            localLearning,
            remoteLearning,
            mergedLearning: learningPreview?.merged ?? null,
            derivedKey,
        };
        // MV3 休眠后的授权范围同时保存在密文与事务元数据中；完整原始本机快照供检测与回滚。
        const content = await encryptDrivePreviewWithKey({
            preview: {...preview, changes: []},
            local: originalLocal,
            proof: pending.proof,
            ...(hasAnyLearningSyncScope(learningScope) ? {learningScope, localLearning} : {}),
        }, derivedKey);
        signal.throwIfAborted();
        await ports.writeState({
            ...state,
            connected: true,
            accountId: session.account.id,
            prepared: {
                id: preview.id,
                expiresAt: preview.expiresAt,
                content,
                tabId,
                clientId,
                format: 2,
                scope: includeSensitive ? 'complete' : 'settings',
                ...(targetKeyMode === 'custom' ? {keyMode: 'custom' as const} : {}),
                remote,
            },
        });
        return preview;
    }
    async function commit(id: string, passphrase: string, direction: DriveSyncDirection, choices: Record<string, unknown>, options?: RemoteSyncCommitOptions): Promise<DriveSyncStatus> {
        validateDrivePassphrase(passphrase);
        const targetKeyMode: DriveEncryptionKeyMode = options?.keyMode ?? 'app';
        const state = readState(await ports.readState());
        if (!state.prepared || state.prepared.id !== id || state.prepared.expiresAt <= ports.now()) throw new CloudSyncError('同步预览已失效，请重新生成。');
        // 旧 worker 的待确认事务没有明确的本次范围，绝不能默认解释为允许上传秘密。
        if (state.prepared.scope !== 'settings' && state.prepared.scope !== 'complete') throw new CloudSyncError('同步预览缺少敏感信息范围，请重新生成。');
        const preparedKeyMode: DriveEncryptionKeyMode = state.prepared.keyMode ?? 'app';
        if (preparedKeyMode !== targetKeyMode) throw new CloudSyncError('同步加密口令模式已变化，请重新生成预览。');
        if (!pending) {
            const restored = await decryptDrivePreview(state.prepared.content, passphrase, {expectedKeyMode: targetKeyMode}) as {
                preview: DriveSyncPreview;
                local: DriveSyncConfig;
                proof: string;
                learningScope?: LearningSyncScope;
                localLearning?: LearningSyncBundle | null;
            };
            if (!restored.preview || typeof restored.preview.includeSensitive !== 'boolean'
                || typeof restored.preview.remoteIncludesSensitive !== 'boolean'
                || !restored.local || typeof restored.local !== 'object' || Array.isArray(restored.local)) throw new CloudSyncError('同步预览缺少敏感信息范围，请重新生成。');
            const local = parseDriveSyncPayload(driveSyncPayload(restored.local, true));
            const remote = state.prepared.remote ?? null;
            const decryptedRemote = remote ? await decryptRemotePayload(remote.content, targetKeyMode, passphrase, options?.legacyPassphrase) : null;
            const snapshot = decryptedRemote ? parseDriveSyncSnapshot(decryptedRemote.payload) : null;
            if ((snapshot?.includesSensitive ?? false) !== restored.preview.remoteIncludesSensitive) throw new CloudSyncError('同步预览范围已变化，请重新生成。');
            const sensitiveDiff = restored.preview.includeSensitive && restored.preview.remoteIncludesSensitive;
            const remoteConfig = snapshot ? projectDriveSyncConfig(snapshot.config, sensitiveDiff) : null;
            const baseline = restored.preview.hasBaseline
                ? projectDriveSyncConfig(parseDriveSyncPayload((await decryptRemotePayload(state.baseline, targetKeyMode, passphrase, options?.legacyPassphrase)).payload), sensitiveDiff)
                : null;
            const learningScope = normalizeLearningSyncScope(restored.learningScope);
            const localLearning = restored.localLearning ?? null;
            const remoteLearning = snapshot?.learning ?? null;
            const mergedLearning = ports.learning && hasAnyLearningSyncScope(learningScope)
                ? ports.learning.preview(learningScope, localLearning, remoteLearning).merged
                : null;
            pending = {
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
            };
        }
        if (pending.preview.includeSensitive !== (state.prepared.scope === 'complete')) throw new CloudSyncError('同步预览范围已变化，请重新生成。');
        const current = pending;
        pending = null; // 一次性确认；任何失败都要求重新预览。
        delete state.prepared;
        await ports.writeState(state);
        if (!current || current.preview.id !== id || current.preview.expiresAt <= ports.now()) throw new CloudSyncError('同步预览已失效，请重新生成。');
        if (ports.requireCustomPassphraseForSensitive && current.preview.includeSensitive && targetKeyMode !== 'custom') {
            throw new DriveEncryptionError('当前同步后端上传敏感凭据前，必须先启用自定义端到端加密口令。', 'passphrase-required');
        }
        if (await proof(id, passphrase, targetKeyMode) !== current.proof) throw new CloudSyncError('同步口令已修改，请重新生成预览。');
        if (!state.connected) throw new CloudSyncError('本次同步授权已结束，请重新生成预览。');
        const session = await ports.auth.open(false);
        if (session.account.id !== current.preview.account.id) throw new CloudSyncError(ports.accountChangedError ?? '同步连接已变化，请重新生成预览。');
        if (!driveValuesEqual(await ports.snapshot(), current.originalLocal)) throw new CloudSyncError('本机配置已变化，请重新生成同步预览。');
        if (ports.learning && hasAnyLearningSyncScope(current.learningScope)) {
            const freshLocalLearning = await ports.learning.captureLocal(current.learningScope);
            if (!driveValuesEqual(freshLocalLearning, current.localLearning)) {
                throw new CloudSyncError('本机学习数据已变化，请重新生成同步预览。');
            }
        }
        const sensitiveDiff = current.preview.includeSensitive && current.preview.remoteIncludesSensitive;
        let next: DriveSyncConfig;
        if (direction === 'upload') next = current.local;
        else if (direction === 'download' && current.remoteConfig) next = sensitiveDiff ? current.remoteConfig : restoreDriveSyncSettings(current.local, current.remoteConfig);
        else if (direction === 'merge' && current.diff) {
            const merged = resolveDriveSyncDiff(current.diff, choices);
            next = sensitiveDiff ? merged : restoreDriveSyncSettings(current.local, merged);
        }
        else throw new CloudSyncError('无效的同步方向，请重新选择。');
        // 必须在任何云端写入之前验证完整配置、服务引用与学习数据容量边界；不能依赖 apply 才发现无效合并。
        next = parseDriveSyncPayload(driveSyncPayload(next, true));
        if (ports.learning && hasAnyLearningSyncScope(current.learningScope) && direction !== 'upload') {
            await ports.learning.validateApply(direction, current.learningScope, current.remoteLearning, current.mergedLearning);
        }
        const cloudConfig = projectDriveSyncConfig(next, current.preview.includeSensitive);
        const nextCloudLearning = ports.learning && (hasAnyLearningSyncScope(current.learningScope) || current.remoteLearning)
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
        const content = direction === 'download' || !remoteChanged
            ? current.remote!.content
            : current.derivedKey
                ? await encryptDriveConfigWithKey(driveSyncPayload(next, current.preview.includeSensitive, nextCloudLearning), current.derivedKey)
                : await encryptDriveConfig(driveSyncPayload(next, current.preview.includeSensitive, nextCloudLearning), passphrase, {keyMode: targetKeyMode});
        if (!sameRemote(await ports.api.read(session), current.remote)) throw new CloudSyncError('云端配置已变化，请重新生成同步预览。');
        if (direction !== 'download' && remoteChanged) {
            if (current.remote?.file.readOnly) throw new CloudSyncError('云端备份缺少安全覆盖所需的版本信息；仍可恢复，请重新读取后重试。');
            await ports.api.write(session, content, current.remote?.file ?? null);
        }
        const localChanged = !driveValuesEqual(next, current.local);
        if (localChanged) {
            try {await ports.apply(next);} catch {
                try {await ports.apply(current.originalLocal);} catch {throw new CloudSyncError('本机保存和恢复失败，请重新打开设置检查配置；云端保留本次加密快照。');}
                throw new CloudSyncError('本机保存失败，已恢复原配置；请重新预览后重试。');
            }
        }
        if (ports.learning && hasAnyLearningSyncScope(current.learningScope) && direction !== 'upload') {
            try {
                await ports.learning.applyLocal(direction, current.learningScope, current.remoteLearning, current.mergedLearning);
            } catch (learningError) {
                if (localChanged) {
                    try {await ports.apply(current.originalLocal);} catch {throw new CloudSyncError('本机学习数据写入和配置恢复失败，请重新打开设置检查；云端保留本次加密快照。');}
                }
                throw learningError;
            }
        }
        await ports.writeState({version: 1, connected: false, accountId: session.account.id, baseline: content, lastSyncedAt: ports.now(), lastSyncedAccount: session.account});
        return {...ports.auth.availability(), account: session.account, lastSyncedAt: ports.now()};
    }
    return {
        status: () => exclusive(status),
        prepareDelete: (tabId?: number, clientId?: string) => {
            const owner = {tabId, clientId, controller: new AbortController()}; preparations.add(owner);
            return exclusive(async () => {
                owner.controller.signal.throwIfAborted();
                await assertAvailable(tabId, clientId, owner.controller.signal);
                owner.controller.signal.throwIfAborted();
                try {return await prepareDelete(tabId, clientId, owner.controller.signal);} catch (error) {await finishSession().catch(() => undefined); throw error;}
            }).finally(() => {preparations.delete(owner);});
        },
        commitDelete: (id: string, tabId?: number, clientId?: string) => exclusive(async () => {
            const state = readState(await ports.readState());
            if (state.prepared && (!owns(state, tabId, clientId) || state.prepared.id !== id)) throw new CloudSyncError('删除预览属于其他页面或已失效，请在原设置页面继续。');
            let result: CloudBackupDeleteResult;
            try {result = await commitDelete(id);} catch (error) {await finishSession().catch(() => undefined); throw error;}
            try {await finishSession();} catch {return {...result, cleanupPending: true};}
            return result;
        }),
        prepare: (passphrase: string, tabId?: number, clientId?: string, includeSensitive = false, options?: RemoteSyncPrepareOptions) => {
            const owner = {tabId, clientId, controller: new AbortController()}; preparations.add(owner);
            return exclusive(async () => {
                owner.controller.signal.throwIfAborted();
                await assertAvailable(tabId, clientId, owner.controller.signal);
                owner.controller.signal.throwIfAborted();
                try {return await prepare(passphrase, tabId, clientId, includeSensitive, owner.controller.signal, options);} catch (error) {await finishSession().catch(() => undefined); throw error;}
            }).finally(() => {preparations.delete(owner);});
        },
        commit: (id: string, passphrase: string, direction: DriveSyncDirection, choices: Record<string, unknown>, tabId?: number, clientId?: string, options?: RemoteSyncCommitOptions) => exclusive(async () => {
            const state = readState(await ports.readState());
            // 不属于调用方的错误确认不能清理其他页面的事务或令牌。
            if (state.prepared && (!owns(state, tabId, clientId) || state.prepared.id !== id)) {
                throw new CloudSyncError('同步预览属于其他页面或已失效，请在原设置页面继续。');
            }
            let result: DriveSyncStatus;
            try {result = await commit(id, passphrase, direction, choices, options);}
            catch (error) {await finishSession().catch(() => undefined); throw error;}
            try {await finishSession();} catch {return {...result, cleanupPending: true as const};}
            return result;
        }),
        cancel: (id?: string, tabId?: number, clientId?: string) => {if (id === undefined) cancelPreparing(tabId, clientId); return exclusive(async () => {
            if (id === undefined && tabId === undefined && clientId === undefined) return finishSession();
            const state = readState(await ports.readState());
            if (state.prepared && (!owns(state, tabId, clientId) || (id !== undefined && state.prepared.id !== id))) return;
            // 没有预览时，UI 的取消不触碰另一页仍在授权的缓存；内部调用仍可清理旧状态。
            if (!state.prepared && clientId !== undefined) return;
            await finishSession();
        });},
        cancelTab: (tabId: number) => {cancelPreparing(tabId); return exclusive(async () => {
            const state = readState(await ports.readState());
            if (state.prepared?.tabId === tabId) await finishSession();
        });},
    };
}
export {DEFAULT_LEARNING_SYNC_SCOPE};
