/**
 * @file src/services/config/fluentReadCloudSync.ts
 * 文件职责：编排 FluentRead 零知识多槽位端到端加密云同步服务，协调账号会话、保险库初始化/解锁/轮换/重置、设置与单词本槽位同步、冲突解决与定时自动同步。
 * 主要内容：复用 driveSync 三方合并与 learningCloudSync 单词本投影合并，在后台加密存储中保存会话与每槽位基线摘要，通过明文 SHA-256 跳过无变更上传，并安全处理 409 保险库重置、412 并发冲突与 507 配额告警。
 * 模块边界：通过依赖注入消费 HTTP 客户端、密钥仓库、配置存储、单词本与闹钟端口；绝不写入 browser.storage.sync，绝不记录令牌或加密密钥，也不修改本地用户数据以外的旧同步服务。
 */
import {
    buildDriveSyncDiff,
    driveValuesEqual,
    projectDriveSyncConfig,
    resolveDriveSyncDiff,
    restoreDriveSyncSettings,
    toDriveSyncConfig,
    type DriveSyncConfig,
    type DriveSyncDiff,
} from '@/src/core/config/driveSync';
import {
    validateLearningSyncBundle,
    type LearningSyncBundle,
    type LearningSyncScope,
} from '@/src/core/config/learningSync';
import {invalidateDecryptedConfigCache} from '@/src/platform/storage/configEncryption';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import {
    createFluentReadCloudClient,
    createVaultMetaPayload,
    decryptSlotPayload,
    encryptSlotPayload,
    FLUENTREAD_CLOUD_AUTO_SYNC_ALARM,
    FLUENTREAD_CLOUD_DEFAULT_API_URL,
    FLUENTREAD_CLOUD_DEFAULT_AUTO_SYNC_MINUTES,
    FLUENTREAD_CLOUD_RETIRED_API_URLS,
    FluentReadCloudError,
    isCloudConflictResolutionStrategy,
    isCloudKeyRetentionMode,
    isCloudStepUpPurpose,
    normalizeCloudApiBaseUrl,
    rewrapVaultMasterKey,
    sha256Hex,
    unwrapVaultMasterKey,
    type CloudAuthTokens,
    type CloudConflictResolutionStrategy,
    type CloudConflictSummary,
    type CloudHealthResult,
    type CloudKeyRetentionMode,
    type CloudOtpRequestResult,
    type CloudQuotaStatus,
    type CloudSlotStatus,
    type CloudStatusError,
    type CloudStepUpPurpose,
    type CloudSyncPhase,
    type CloudSyncPreferences,
    type CloudSyncPreferencesPatch,
    type CloudSyncStatusSnapshot,
    type CloudUserProfile,
    type FluentReadCloudClient,
    type FluentReadCloudSlot,
    type VaultCryptoRuntime,
    type VaultKeyStore,
    type VaultMetaPayload,
} from '@/src/platform/fluentread-cloud';
import type {LearningCloudSyncService} from './learningCloudSync';

export const FLUENTREAD_CLOUD_STATE_KEY = 'local:fluentReadCloudSyncState' as const;

function vocabularyScopeFor(preferences: CloudSyncPreferences): LearningSyncScope {
    return {includeVocabulary: true, includeVocabularyContext: preferences.includeVocabularyContext, includePersonalCorrections: false, includeReadingMaterials: false};
}

interface PersistedSlotState {
    revision: number;
    etag: string | null;
    byteSize: number;
    updatedAt: string | null;
    syncedAt: number | null;
    lastPlaintextSha256: string | null;
    baseline?: DriveSyncConfig | null;
}

interface PersistedCloudState {
    version: 1;
    apiBaseUrl: string;
    user: CloudUserProfile | null;
    tokens: CloudAuthTokens | null;
    hasVault: boolean;
    vaultId: string | null;
    vaultVersion: number | null;
    keyWrapVersion: number | null;
    metaEtag: string | null;
    retentionMode: CloudKeyRetentionMode;
    preferences: CloudSyncPreferences;
    lastSyncedAt: number | null;
    lastError: CloudStatusError | null;
    quota: CloudQuotaStatus | null;
    slots: Partial<Record<FluentReadCloudSlot, PersistedSlotState>>;
    maxSeenVaultVersions: Record<string, number>;
}

interface PendingSettingsConflict {
    slot: 'settings';
    localProjected: DriveSyncConfig;
    remoteSettings: DriveSyncConfig;
    remoteRevision: number;
    remoteEtag: string;
    remoteUpdatedAt: string | null;
    diff: DriveSyncDiff;
    summary: CloudConflictSummary;
}

export interface FluentReadCloudAlarmApi {
    onAlarm: {
        addListener(listener: (alarm: {name: string}) => void): void;
    };
    get(name: string): Promise<{name: string; periodInMinutes?: number} | undefined>;
    create(name: string, info: {delayInMinutes: number; periodInMinutes: number}): void | Promise<void>;
    clear(name: string): Promise<boolean> | void;
}

export interface FirefoxDataCollectionPermissionsApi {
    contains?(permissions: {data_collection: string[]}): Promise<boolean>;
}

/** 仅在支持 Firefox 140+ data_collection 权限 API 时校验 personallyIdentifyingInfo；其他浏览器或不支持时返回 true。 */
export async function checkFirefoxPiiDataCollectionConsent(
    permissions?: FirefoxDataCollectionPermissionsApi,
    isFirefox = false,
): Promise<boolean> {
    if (!isFirefox || typeof permissions?.contains !== 'function') return true;
    try {
        return await permissions.contains({data_collection: ['personallyIdentifyingInfo']});
    } catch {
        // 较旧 Firefox 或受限环境未实现 data_collection 键时不误拦。
        return true;
    }
}

export interface FluentReadCloudSyncPorts {
    storage: Pick<ConfigStoragePort, 'getItem' | 'setItem'>;
    keyStore: VaultKeyStore;
    fetch: typeof globalThis.fetch;
    snapshotConfig(): Promise<Record<string, unknown>>;
    applyConfig(value: Record<string, unknown>): Promise<void>;
    learning?: Pick<LearningCloudSyncService, 'captureLocal' | 'preview' | 'applyLocal'>;
    alarms?: FluentReadCloudAlarmApi;
    cryptoRuntime?: VaultCryptoRuntime;
    hasPrivacyConsent?: () => Promise<boolean>;
    deviceName?: () => string;
    platform?: () => string;
    isOnline?: () => boolean;
    now?: () => number;
    randomId?: () => string;
}

function defaultPreferences(): CloudSyncPreferences {
    return {autoSyncEnabled: false, autoSyncIntervalMinutes: FLUENTREAD_CLOUD_DEFAULT_AUTO_SYNC_MINUTES, includeCredentials: false, syncVocabulary: false, includeVocabularyContext: false};
}

function defaultState(): PersistedCloudState {
    return {
        version: 1, apiBaseUrl: FLUENTREAD_CLOUD_DEFAULT_API_URL, user: null, tokens: null,
        hasVault: false, vaultId: null, vaultVersion: null, keyWrapVersion: null, metaEtag: null,
        retentionMode: 'device', preferences: defaultPreferences(), lastSyncedAt: null, lastError: null,
        quota: null, slots: {}, maxSeenVaultVersions: {},
    };
}

function normalizeMaxSeenVaultVersions(raw: unknown): Record<string, number> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const normalized: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) {
            normalized[key] = value;
        }
    }
    return normalized;
}

function normalizePersistedState(raw: unknown): PersistedCloudState {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultState();
    const record = raw as Partial<PersistedCloudState>;
    const base = defaultState();
    let apiBaseUrl = base.apiBaseUrl;
    if (typeof record.apiBaseUrl === 'string') {
        try {
            apiBaseUrl = normalizeCloudApiBaseUrl(record.apiBaseUrl);
        } catch {
            apiBaseUrl = base.apiBaseUrl;
        }
    }
    const prefs = record.preferences;
    const interval = typeof prefs?.autoSyncIntervalMinutes === 'number'
        && Number.isFinite(prefs.autoSyncIntervalMinutes)
        && prefs.autoSyncIntervalMinutes >= 5
        && prefs.autoSyncIntervalMinutes <= 1440
        ? Math.round(prefs.autoSyncIntervalMinutes)
        : base.preferences.autoSyncIntervalMinutes;
    const normalized: PersistedCloudState = {
        version: 1,
        apiBaseUrl,
        user: record.user && typeof record.user.id === 'string' && typeof record.user.email === 'string'
            ? {id: record.user.id, email: record.user.email}
            : null,
        tokens: record.tokens && typeof record.tokens.accessToken === 'string' && typeof record.tokens.refreshToken === 'string'
            ? {...record.tokens}
            : null,
        hasVault: record.hasVault === true,
        vaultId: typeof record.vaultId === 'string' ? record.vaultId : null,
        vaultVersion: typeof record.vaultVersion === 'number' && Number.isSafeInteger(record.vaultVersion) ? record.vaultVersion : null,
        keyWrapVersion: typeof record.keyWrapVersion === 'number' && Number.isSafeInteger(record.keyWrapVersion) ? record.keyWrapVersion : null,
        metaEtag: typeof record.metaEtag === 'string' ? record.metaEtag : null,
        retentionMode: isCloudKeyRetentionMode(record.retentionMode) ? record.retentionMode : 'device',
        preferences: {
            autoSyncEnabled: typeof prefs?.autoSyncEnabled === 'boolean' ? prefs.autoSyncEnabled : base.preferences.autoSyncEnabled,
            autoSyncIntervalMinutes: interval,
            includeCredentials: prefs?.includeCredentials === true,
            syncVocabulary: typeof prefs?.syncVocabulary === 'boolean' ? prefs.syncVocabulary : base.preferences.syncVocabulary,
            includeVocabularyContext: prefs?.includeVocabularyContext === true,
        },
        lastSyncedAt: typeof record.lastSyncedAt === 'number' ? record.lastSyncedAt : null,
        lastError: record.lastError && typeof record.lastError.code === 'string' && typeof record.lastError.message === 'string'
            ? {code: record.lastError.code, message: record.lastError.message, details: record.lastError.details}
            : null,
        quota: record.quota && typeof record.quota.maxStorageBytes === 'number' ? {...record.quota} : null,
        slots: record.slots && typeof record.slots === 'object' && !Array.isArray(record.slots)
            ? structuredClone(record.slots)
            : {},
        maxSeenVaultVersions: normalizeMaxSeenVaultVersions(record.maxSeenVaultVersions),
    };
    if (FLUENTREAD_CLOUD_RETIRED_API_URLS.includes(apiBaseUrl)) {
        // 已下线端点迁回当前默认端点，并按端点切换语义丢弃与旧端点绑定的会话、保险库与槽位状态。
        return {
            ...base,
            retentionMode: normalized.retentionMode,
            preferences: normalized.preferences,
            maxSeenVaultVersions: normalized.maxSeenVaultVersions,
        };
    }
    return normalized;
}

function validateEmail(raw: unknown): string {
    if (typeof raw !== 'string') {
        throw new FluentReadCloudError('INVALID_INPUT', '请输入有效的邮箱地址。');
    }
    const email = raw.trim().toLowerCase();
    if (email.length < 5 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
        throw new FluentReadCloudError('INVALID_INPUT', '邮箱地址格式不正确。');
    }
    return email;
}

function validateOtpCode(raw: unknown): string {
    if (typeof raw !== 'string') {
        throw new FluentReadCloudError('INVALID_OTP', '请输入 6 位数字验证码。');
    }
    const code = raw.trim();
    if (!/^\d{6}$/u.test(code)) {
        throw new FluentReadCloudError('INVALID_OTP', '验证码必须为 6 位数字。');
    }
    return code;
}

function isValidResetConfirmation(raw: unknown): boolean {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    const upper = trimmed.toUpperCase();
    return trimmed === '清空' || upper === 'RESET' || upper === 'RESET_VAULT';
}

function isValidDeleteAccountConfirmation(raw: unknown): boolean {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    const upper = trimmed.toUpperCase();
    return trimmed === '删除' || trimmed === '刪除' || upper === 'DELETE' || upper === 'DELETE_ACCOUNT';
}

function vaultVersionKey(apiBaseUrl: string, userId: string): string {
    return `${apiBaseUrl}\0${userId}`;
}

function withSeenVaultVersion(
    existing: Record<string, number>,
    apiBaseUrl: string,
    userId: string,
    version: number,
): Record<string, number> {
    const key = vaultVersionKey(apiBaseUrl, userId);
    const prev = existing[key] ?? 0;
    return version > prev ? {...existing, [key]: version} : existing;
}

function assertNoKeyWrapRollback(current: PersistedCloudState, meta: VaultMetaPayload): void {
    const floor = current.maxSeenVaultVersions[vaultVersionKey(current.apiBaseUrl, current.user!.id)] ?? 0;
    const minVersion = Math.max(floor, current.vaultVersion ?? 0);
    if (minVersion > 0 && meta.vault_version < minVersion) {
        throw new FluentReadCloudError('ROLLBACK_DETECTED', '检测到云端保险库版本回滚，已中止操作以保护本机数据。');
    }
    if (
        current.vaultId !== null
        && current.vaultVersion !== null
        && current.keyWrapVersion !== null
        && meta.vault_id === current.vaultId
        && meta.vault_version === current.vaultVersion
        && meta.key_wrap_version < current.keyWrapVersion
    ) {
        throw new FluentReadCloudError('ROLLBACK_DETECTED', '检测到云端保险库密钥版本回滚，已中止操作以保护本机数据。');
    }
}

function assertNoSlotRevisionRollback(prevSlot: PersistedSlotState | undefined, remoteRevision: number): void {
    if (prevSlot && remoteRevision < prevSlot.revision) {
        throw new FluentReadCloudError('ROLLBACK_DETECTED', '检测到云端槽位版本号回滚，已中止同步以防止旧数据覆盖本机配置。');
    }
}

function toStatusError(error: unknown): CloudStatusError {
    if (error instanceof FluentReadCloudError) {
        return {code: error.code, message: error.message, ...(error.details ? {details: error.details} : {})};
    }
    return {
        code: 'SERVER_ERROR',
        message: error instanceof Error && error.message ? error.message : '云同步过程中发生未知错误。',
    };
}

export interface FluentReadCloudSyncService {
    getStatus(): Promise<CloudSyncStatusSnapshot>;
    refreshQuota(): Promise<CloudSyncStatusSnapshot>;
    checkHealth(apiBaseUrl?: string): Promise<CloudHealthResult>;
    requestOtp(email: string, apiBaseUrl?: string): Promise<CloudOtpRequestResult>;
    verifyOtp(email: string, code: string, apiBaseUrl?: string): Promise<CloudSyncStatusSnapshot>;
    requestStepUpOtp(purpose: CloudStepUpPurpose): Promise<CloudOtpRequestResult>;
    logout(): Promise<CloudSyncStatusSnapshot>;
    setupVault(passphrase: string, retentionMode: CloudKeyRetentionMode): Promise<CloudSyncStatusSnapshot>;
    unlockVault(passphrase: string, retentionMode?: CloudKeyRetentionMode): Promise<CloudSyncStatusSnapshot>;
    syncNow(passphrase?: string): Promise<CloudSyncStatusSnapshot>;
    resolveConflict(strategy: CloudConflictResolutionStrategy, passphrase?: string): Promise<CloudSyncStatusSnapshot>;
    rotatePassphrase(
        currentPassphrase: string,
        newPassphrase: string,
        retentionMode?: CloudKeyRetentionMode,
    ): Promise<CloudSyncStatusSnapshot>;
    resetVault(confirmText: string, otpCode: string): Promise<CloudSyncStatusSnapshot>;
    deleteAccount(confirmText: string, otpCode: string): Promise<CloudSyncStatusSnapshot>;
    lockDevice(): Promise<CloudSyncStatusSnapshot>;
    updatePreferences(patch: CloudSyncPreferencesPatch): Promise<CloudSyncStatusSnapshot>;
    installAutoSync(): Promise<void>;
    runAutoSync(): Promise<boolean>;
}

export function createFluentReadCloudSync(ports: FluentReadCloudSyncPorts): FluentReadCloudSyncService {
    const now = ports.now ?? Date.now;
    const isOnline = ports.isOnline ?? (() => typeof navigator === 'undefined' || navigator.onLine !== false);
    const getDeviceName = ports.deviceName ?? (() => 'FluentRead Browser');
    const getPlatform = ports.platform ?? (() => 'extension');
    const randomId = ports.randomId ?? (() => globalThis.crypto.randomUUID());

    let state: PersistedCloudState | null = null;
    let syncPhase: CloudSyncPhase = 'idle';
    let pendingConflict: PendingSettingsConflict | null = null;
    let syncMutex: Promise<unknown> = Promise.resolve();
    let stateWriteMutex: Promise<unknown> = Promise.resolve();
    let authSessionGeneration = 0;

    async function ensureState(): Promise<PersistedCloudState> {
        if (!state) {
            const raw = await ports.storage.getItem<unknown>(FLUENTREAD_CLOUD_STATE_KEY);
            state = normalizePersistedState(raw);
        }
        return state;
    }

    function runStateUpdate<T>(fn: () => Promise<T>): Promise<T> {
        const next = stateWriteMutex.catch(() => undefined).then(fn);
        stateWriteMutex = next;
        return next;
    }

    async function saveState(next: PersistedCloudState): Promise<void> {
        return runStateUpdate(async () => {
            state = next;
            await ports.storage.setItem(FLUENTREAD_CLOUD_STATE_KEY, next);
        });
    }

    function updateState(updater: (latest: PersistedCloudState) => PersistedCloudState | null): Promise<void> {
        return runStateUpdate(async () => {
            const latest = await ensureState();
            const next = updater(latest);
            if (!next) return;
            state = next;
            await ports.storage.setItem(FLUENTREAD_CLOUD_STATE_KEY, next);
        });
    }

    async function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
        const next = syncMutex.catch(() => undefined).then(fn);
        syncMutex = next;
        return next;
    }

    const client: FluentReadCloudClient = createFluentReadCloudClient({
        fetch: ports.fetch,
        getBaseUrl: () => state!.apiBaseUrl,
        getTokens: () => state?.tokens ?? null,
        async onTokensRefreshed(tokens, expectedSessionId) {
            await updateState(latest => {
                if (!latest.user || !latest.tokens || latest.tokens.sessionId !== expectedSessionId) {
                    return null;
                }
                return {...latest, tokens};
            });
        },
        async onAuthInvalidated() {
            authSessionGeneration += 1;
            pendingConflict = null;
            await ports.keyStore.clear();
            let invalidatedState: PersistedCloudState | undefined;
            await updateState(latest => {
                invalidatedState = {
                    ...latest,
                    user: null,
                    tokens: null,
                    hasVault: false,
                    vaultId: null,
                    vaultVersion: null,
                    keyWrapVersion: null,
                    metaEtag: null,
                    slots: {},
                    quota: null,
                    lastSyncedAt: null,
                    lastError: {code: 'UNAUTHORIZED', message: '登录会话已过期，请重新登录。'},
                };
                return invalidatedState;
            });
            await syncAlarmSchedule(invalidatedState!);
            syncPhase = 'error';
        },
        now,
    });

    async function syncAlarmSchedule(current: PersistedCloudState): Promise<void> {
        if (!ports.alarms) return;
        const shouldRun = Boolean(current.user && current.tokens && current.hasVault && current.preferences.autoSyncEnabled);
        if (!shouldRun) {
            await ports.alarms.clear(FLUENTREAD_CLOUD_AUTO_SYNC_ALARM);
            return;
        }
        const existing = await ports.alarms.get(FLUENTREAD_CLOUD_AUTO_SYNC_ALARM);
        if (existing?.periodInMinutes === current.preferences.autoSyncIntervalMinutes) return;
        await ports.alarms.create(FLUENTREAD_CLOUD_AUTO_SYNC_ALARM, {
            delayInMinutes: current.preferences.autoSyncIntervalMinutes,
            periodInMinutes: current.preferences.autoSyncIntervalMinutes,
        });
    }

    async function buildStatusSnapshot(current: PersistedCloudState): Promise<CloudSyncStatusSnapshot> {
        const keyStatus = current.user && current.hasVault && current.vaultId && current.vaultVersion !== null
            ? await ports.keyStore.getStatus({
                userId: current.user.id,
                vaultId: current.vaultId,
                vaultVersion: current.vaultVersion,
            })
            : {unlocked: false, mode: 'none' as CloudKeyRetentionMode, binding: null};

        let authState: CloudSyncStatusSnapshot['authState'];
        if (!current.user || !current.tokens) {
            authState = 'logged-out';
        } else if (!current.hasVault) {
            authState = 'needs-setup';
        } else if (keyStatus.unlocked) {
            authState = 'unlocked';
        } else {
            authState = 'locked';
        }

        const slots: Partial<Record<FluentReadCloudSlot, CloudSlotStatus>> = {};
        for (const [slotName, slotState] of Object.entries(current.slots) as Array<[FluentReadCloudSlot, PersistedSlotState]>) {
            slots[slotName] = {
                slot: slotName,
                revision: slotState.revision,
                etag: slotState.etag,
                byteSize: slotState.byteSize,
                updatedAt: slotState.updatedAt,
                syncedAt: slotState.syncedAt,
            };
        }

        return {
            authState,
            syncState: pendingConflict ? 'conflict' : syncPhase,
            apiBaseUrl: current.apiBaseUrl,
            user: current.user ? {...current.user} : null,
            vaultId: current.vaultId,
            vaultVersion: current.vaultVersion,
            keyWrapVersion: current.keyWrapVersion,
            hasVault: current.hasVault,
            unlocked: keyStatus.unlocked,
            retentionMode: current.retentionMode,
            preferences: {...current.preferences},
            lastSyncedAt: current.lastSyncedAt,
            lastError: current.lastError ? {...current.lastError} : null,
            quota: current.quota ? {...current.quota} : null,
            slots,
            conflicts: pendingConflict ? [{...pendingConflict.summary}] : [],
        };
    }

    async function ensurePrivacyConsent(): Promise<void> {
        if (!ports.hasPrivacyConsent) return;
        if (!await ports.hasPrivacyConsent()) {
            throw new FluentReadCloudError('PRIVACY_CONSENT_REQUIRED', '请先授权可选的邮箱数据权限后再登录 FluentRead 云同步。');
        }
    }

    async function handleVaultVersionMismatch(current: PersistedCloudState): Promise<CloudSyncStatusSnapshot> {
        pendingConflict = null;
        await ports.keyStore.lock();
        let nextHasVault = false;
        let nextVaultId: string | null = null;
        let nextVaultVersion: number | null = null;
        let nextKeyWrapVersion: number | null = null;
        let nextMetaEtag: string | null = null;
        let nextMaxSeen = current.maxSeenVaultVersions;
        try {
            const freshMeta = await client.getVaultMeta();
            nextHasVault = true;
            nextVaultId = freshMeta.meta.vault_id;
            nextVaultVersion = freshMeta.meta.vault_version;
            nextKeyWrapVersion = freshMeta.meta.key_wrap_version;
            nextMetaEtag = freshMeta.etag;
            nextMaxSeen = withSeenVaultVersion(nextMaxSeen, current.apiBaseUrl, current.user!.id, freshMeta.meta.vault_version);
        } catch {
            // 保持重置态即可，不掩盖原始 409 事件。
        }
        syncPhase = 'vault-reset';
        const next: PersistedCloudState = {
            ...current,
            hasVault: nextHasVault,
            vaultId: nextVaultId,
            vaultVersion: nextVaultVersion,
            keyWrapVersion: nextKeyWrapVersion,
            metaEtag: nextMetaEtag,
            slots: {},
            maxSeenVaultVersions: nextMaxSeen,
            lastError: {
                code: 'VAULT_VERSION_MISMATCH',
                message: '云端保险库已被其他设备重置，本机数据保持完好；请重新解锁或初始化保险库。',
            },
        };
        await saveState(next);
        await syncAlarmSchedule(next);
        return buildStatusSnapshot(next);
    }

    async function resolveActiveVmk(
        current: PersistedCloudState,
        meta: VaultMetaPayload,
        overrideVmkKey?: CryptoKey,
        passphrase?: string,
    ): Promise<CryptoKey> {
        if (overrideVmkKey) return overrideVmkKey;
        const cached = await ports.keyStore.load({
            userId: current.user!.id,
            vaultId: meta.vault_id,
            vaultVersion: meta.vault_version,
        });
        if (cached) return cached.vmkKey;
        if (passphrase !== undefined) {
            const unwrapped = await unwrapVaultMasterKey({
                userId: current.user!.id,
                meta,
                passphrase,
                runtime: ports.cryptoRuntime,
            });
            try {
                await ports.keyStore.store({
                    mode: current.retentionMode,
                    binding: {
                        userId: current.user!.id,
                        vaultId: meta.vault_id,
                        vaultVersion: meta.vault_version,
                        keyWrapVersion: meta.key_wrap_version,
                    },
                    vmkKey: unwrapped.vmkKey,
                    rawVmk: unwrapped.rawVmk,
                });
                return unwrapped.vmkKey;
            } finally {
                unwrapped.rawVmk.fill(0);
            }
        }
        throw new FluentReadCloudError('VAULT_LOCKED', '云端保险库尚未解锁，请先输入加密密钥。');
    }

    async function applySettingsToLocal(
        current: PersistedCloudState,
        localFull: DriveSyncConfig,
        nextProjected: DriveSyncConfig,
    ): Promise<void> {
        const mergedFull = current.preferences.includeCredentials
            ? nextProjected
            : restoreDriveSyncSettings(localFull, nextProjected);
        await ports.applyConfig(mergedFull);
    }

    async function uploadSettingsSlot(params: {
        current: PersistedCloudState;
        meta: VaultMetaPayload;
        vmkKey: CryptoKey;
        payload: DriveSyncConfig;
        revision: number;
        ifMatch?: string;
        ifNoneMatch?: '*';
        preSerialized?: {jsonText: string; plaintextSha256: string};
    }): Promise<{slotState: PersistedSlotState; quota: CloudQuotaStatus}> {
        const encrypted = await encryptSlotPayload({
            userId: params.current.user!.id,
            vaultId: params.meta.vault_id,
            vaultVersion: params.meta.vault_version,
            slot: 'settings',
            revision: params.revision,
            payload: params.payload,
            vmkKey: params.vmkKey,
            maxPayloadBytes: params.current.quota?.maxPayloadBytes,
            runtime: ports.cryptoRuntime,
            preSerialized: params.preSerialized,
        });
        const uploaded = await client.putSlot('settings', {
            envelope: encrypted.envelope,
            vaultVersion: params.meta.vault_version,
            ifMatch: params.ifMatch,
            ifNoneMatch: params.ifNoneMatch,
            idempotencyKey: randomId(),
        });
        return {
            slotState: {
                revision: uploaded.revision,
                etag: uploaded.etag,
                byteSize: uploaded.byteSize,
                updatedAt: uploaded.updatedAt,
                syncedAt: now(),
                lastPlaintextSha256: encrypted.plaintextSha256,
                baseline: structuredClone(params.payload),
            },
            quota: uploaded.quota,
        };
    }

    async function syncSettingsSlot(
        current: PersistedCloudState,
        meta: VaultMetaPayload,
        vmkKey: CryptoKey,
    ): Promise<{slotState?: PersistedSlotState; quota?: CloudQuotaStatus; conflict?: PendingSettingsConflict; unchanged?: boolean}> {
        const localFull = toDriveSyncConfig(await ports.snapshotConfig());
        const localProjected = projectDriveSyncConfig(localFull, current.preferences.includeCredentials);
        const localJson = JSON.stringify(localProjected);
        const localSha = await sha256Hex(localJson, ports.cryptoRuntime);
        const localPreSerialized = {jsonText: localJson, plaintextSha256: localSha};
        const prevSlot = current.slots.settings;
        const remoteMetaSlot = meta.slots?.find(entry => entry.slot === 'settings');

        // 1. 远端尚无 settings 槽位 -> 直接初始化上传 revision 1。
        if (!remoteMetaSlot) {
            const uploaded = await uploadSettingsSlot({
                current,
                meta,
                vmkKey,
                payload: localProjected,
                revision: 1,
                ifNoneMatch: '*',
                preSerialized: localPreSerialized,
            });
            return uploaded;
        }

        assertNoSlotRevisionRollback(prevSlot, remoteMetaSlot.revision);

        const localUnchanged = prevSlot?.lastPlaintextSha256 === localSha;
        const remoteUnchanged = prevSlot?.etag !== null && prevSlot?.etag === remoteMetaSlot.etag;

        // 2. 双端均无变化 -> 纯客户端 SHA-256 跳过，零流量开销。
        if (localUnchanged && remoteUnchanged) {
            return {
                slotState: {
                    ...prevSlot,
                    syncedAt: now(),
                },
                unchanged: true,
            };
        }

        // 3. 仅本机有修改且远端 ETag 未变 -> 条件上传；若遇到并发 412 则转入三方合并。
        if (!localUnchanged && remoteUnchanged && prevSlot?.etag) {
            try {
                return await uploadSettingsSlot({
                    current,
                    meta,
                    vmkKey,
                    payload: localProjected,
                    revision: prevSlot.revision + 1,
                    ifMatch: prevSlot.etag,
                    preSerialized: localPreSerialized,
                });
            } catch (error) {
                if (!(error instanceof FluentReadCloudError) || error.code !== 'PRECONDITION_FAILED') {
                    throw error;
                }
            }
        }

        // 4. 拉取最新远端密文并解密。
        const remoteRes = await client.getSlot('settings');
        if (remoteRes.status !== 'ok') {
            return uploadSettingsSlot({
                current,
                meta,
                vmkKey,
                payload: localProjected,
                revision: 1,
                ifNoneMatch: '*',
                preSerialized: localPreSerialized,
            });
        }

        assertNoSlotRevisionRollback(prevSlot, remoteRes.revision);

        const decrypted = await decryptSlotPayload<DriveSyncConfig>({
            userId: current.user!.id,
            vaultId: meta.vault_id,
            vaultVersion: meta.vault_version,
            slot: 'settings',
            expectedRevision: remoteRes.revision,
            envelope: remoteRes.envelope,
            vmkKey,
            runtime: ports.cryptoRuntime,
        });
        const remoteProjected = projectDriveSyncConfig(
            toDriveSyncConfig(decrypted.payload),
            current.preferences.includeCredentials,
        );

        // 4a. 内容完全一致 -> 仅对齐远端版本与基线。
        if (driveValuesEqual(localProjected, remoteProjected)) {
            return {
                slotState: {
                    revision: remoteRes.revision,
                    etag: remoteRes.etag,
                    byteSize: remoteMetaSlot.byte_size,
                    updatedAt: remoteMetaSlot.updated_at,
                    syncedAt: now(),
                    lastPlaintextSha256: localSha,
                    baseline: structuredClone(localProjected),
                },
            };
        }

        // 4b. 本机未改、远端更新 -> 直接应用远端配置。
        if (localUnchanged) {
            await applySettingsToLocal(current, localFull, remoteProjected);
            const appliedSha = await sha256Hex(JSON.stringify(remoteProjected), ports.cryptoRuntime);
            return {
                slotState: {
                    revision: remoteRes.revision,
                    etag: remoteRes.etag,
                    byteSize: remoteMetaSlot.byte_size,
                    updatedAt: remoteMetaSlot.updated_at,
                    syncedAt: now(),
                    lastPlaintextSha256: appliedSha,
                    baseline: structuredClone(remoteProjected),
                },
            };
        }

        // 4c. 双端皆有差异 -> 执行三方字段对比；无重叠冲突时自动合并并上传，存在冲突则挂起给用户裁决。
        const diff = buildDriveSyncDiff(prevSlot?.baseline ?? null, localProjected, remoteProjected);
        const conflicts = diff.changes.filter(item => item.conflict);
        if (conflicts.length === 0) {
            const merged = resolveDriveSyncDiff(diff, {});
            await applySettingsToLocal(current, localFull, merged);
            return uploadSettingsSlot({
                current,
                meta,
                vmkKey,
                payload: merged,
                revision: remoteRes.revision + 1,
                ifMatch: remoteRes.etag,
            });
        }

        const summary: CloudConflictSummary = {
            slot: 'settings',
            localUpdatedAt: prevSlot?.syncedAt ?? null,
            remoteUpdatedAt: remoteMetaSlot.updated_at,
            remoteRevision: remoteRes.revision,
            changedFields: conflicts.length,
            summary: conflicts.slice(0, 3).map(item => item.label).join('、'),
        };
        return {
            conflict: {
                slot: 'settings',
                localProjected,
                remoteSettings: remoteProjected,
                remoteRevision: remoteRes.revision,
                remoteEtag: remoteRes.etag,
                remoteUpdatedAt: remoteMetaSlot.updated_at,
                diff,
                summary,
            },
        };
    }

    async function uploadVocabularySlot(params: {
        current: PersistedCloudState;
        meta: VaultMetaPayload;
        vmkKey: CryptoKey;
        bundle: LearningSyncBundle;
        revision: number;
        ifMatch?: string;
        ifNoneMatch?: '*';
        preSerialized?: {jsonText: string; plaintextSha256: string};
    }): Promise<{slotState: PersistedSlotState; quota: CloudQuotaStatus}> {
        const encrypted = await encryptSlotPayload({
            userId: params.current.user!.id,
            vaultId: params.meta.vault_id,
            vaultVersion: params.meta.vault_version,
            slot: 'vocabulary',
            revision: params.revision,
            payload: params.bundle,
            vmkKey: params.vmkKey,
            maxPayloadBytes: params.current.quota?.maxPayloadBytes,
            runtime: ports.cryptoRuntime,
            preSerialized: params.preSerialized,
        });
        const uploaded = await client.putSlot('vocabulary', {
            envelope: encrypted.envelope,
            vaultVersion: params.meta.vault_version,
            ifMatch: params.ifMatch,
            ifNoneMatch: params.ifNoneMatch,
            idempotencyKey: randomId(),
        });
        return {
            slotState: {
                revision: uploaded.revision,
                etag: uploaded.etag,
                byteSize: uploaded.byteSize,
                updatedAt: uploaded.updatedAt,
                syncedAt: now(),
                lastPlaintextSha256: encrypted.plaintextSha256,
            },
            quota: uploaded.quota,
        };
    }

    async function syncVocabularySlot(
        current: PersistedCloudState,
        meta: VaultMetaPayload,
        vmkKey: CryptoKey,
    ): Promise<{slotState?: PersistedSlotState; quota?: CloudQuotaStatus}> {
        if (!current.preferences.syncVocabulary || !ports.learning) return {};
        const vocabScope = vocabularyScopeFor(current.preferences);
        const localBundle = await ports.learning.captureLocal(vocabScope);
        const localJson = localBundle ? JSON.stringify(localBundle) : null;
        const localSha = localJson !== null ? await sha256Hex(localJson, ports.cryptoRuntime) : null;
        const localPreSerialized = localJson !== null && localSha !== null
            ? {jsonText: localJson, plaintextSha256: localSha}
            : undefined;
        const prevSlot = current.slots.vocabulary;
        const remoteMetaSlot = meta.slots?.find(entry => entry.slot === 'vocabulary');

        if (!remoteMetaSlot) {
            if (!localBundle) return {};
            return uploadVocabularySlot({
                current,
                meta,
                vmkKey,
                bundle: localBundle,
                revision: 1,
                ifNoneMatch: '*',
                preSerialized: localPreSerialized,
            });
        }

        assertNoSlotRevisionRollback(prevSlot, remoteMetaSlot.revision);

        const localUnchanged = prevSlot?.lastPlaintextSha256 !== null && prevSlot?.lastPlaintextSha256 === localSha;
        const remoteUnchanged = prevSlot?.etag !== null && prevSlot?.etag === remoteMetaSlot.etag;
        if (localUnchanged && remoteUnchanged) {
            return {slotState: {...prevSlot, syncedAt: now()}};
        }

        if (!localUnchanged && remoteUnchanged && prevSlot?.etag && localBundle) {
            try {
                return await uploadVocabularySlot({
                    current,
                    meta,
                    vmkKey,
                    bundle: localBundle,
                    revision: prevSlot.revision + 1,
                    ifMatch: prevSlot.etag,
                    preSerialized: localPreSerialized,
                });
            } catch (error) {
                if (!(error instanceof FluentReadCloudError) || error.code !== 'PRECONDITION_FAILED') {
                    throw error;
                }
            }
        }

        // 单词本使用确定性无损并集合并，遇 412 亦自动拉取合并后重试一次。
        const remoteRes = await client.getSlot('vocabulary');
        if (remoteRes.status !== 'ok') {
            if (!localBundle) return {};
            return uploadVocabularySlot({
                current,
                meta,
                vmkKey,
                bundle: localBundle,
                revision: 1,
                ifNoneMatch: '*',
                preSerialized: localPreSerialized,
            });
        }

        assertNoSlotRevisionRollback(prevSlot, remoteRes.revision);

        const decrypted = await decryptSlotPayload<unknown>({
            userId: current.user!.id,
            vaultId: meta.vault_id,
            vaultVersion: meta.vault_version,
            slot: 'vocabulary',
            expectedRevision: remoteRes.revision,
            envelope: remoteRes.envelope,
            vmkKey,
            runtime: ports.cryptoRuntime,
        });
        const remoteBundle = validateLearningSyncBundle(decrypted.payload);
        const remoteSha = await sha256Hex(JSON.stringify(remoteBundle), ports.cryptoRuntime);
        const {merged} = ports.learning.preview(vocabScope, localBundle, remoteBundle);
        const mergedJson = JSON.stringify(merged);
        const mergedSha = await sha256Hex(mergedJson, ports.cryptoRuntime);

        if (mergedSha !== localSha) {
            await ports.learning.applyLocal('merge', vocabScope, remoteBundle, merged);
        }
        if (mergedSha === remoteSha) {
            return {
                slotState: {
                    revision: remoteRes.revision,
                    etag: remoteRes.etag,
                    byteSize: remoteMetaSlot.byte_size,
                    updatedAt: remoteMetaSlot.updated_at,
                    syncedAt: now(),
                    lastPlaintextSha256: mergedSha,
                },
            };
        }
        return uploadVocabularySlot({
            current,
            meta,
            vmkKey,
            bundle: merged,
            revision: remoteRes.revision + 1,
            ifMatch: remoteRes.etag,
            preSerialized: {jsonText: mergedJson, plaintextSha256: mergedSha},
        });
    }

    async function performSyncInternal(options?: {
        overrideVmkKey?: CryptoKey;
        passphrase?: string;
    }): Promise<CloudSyncStatusSnapshot> {
        const current = await ensureState();
        if (!current.user || !current.tokens) {
            throw new FluentReadCloudError('UNAUTHORIZED', '请先登录 FluentRead 云同步账号。');
        }
        const sessionGen = authSessionGeneration;
        syncPhase = 'syncing';
        try {
            let metaResponse;
            try {
                metaResponse = await client.getVaultMeta();
            } catch (error) {
                if (error instanceof FluentReadCloudError && error.code === 'VAULT_NOT_INITIALIZED') {
                    const updated: PersistedCloudState = {
                        ...current,
                        hasVault: false,
                        vaultId: null,
                        vaultVersion: null,
                        keyWrapVersion: null,
                        metaEtag: null,
                        slots: {},
                        lastError: null,
                    };
                    syncPhase = 'idle';
                    await saveState(updated);
                    return buildStatusSnapshot(updated);
                }
                throw error;
            }

            assertNoKeyWrapRollback(current, metaResponse.meta);

            if (
                current.vaultVersion !== null
                && (metaResponse.meta.vault_version !== current.vaultVersion
                    || (current.vaultId !== null && metaResponse.meta.vault_id !== current.vaultId))
            ) {
                return await handleVaultVersionMismatch(current);
            }

            const aligned: PersistedCloudState = {
                ...current,
                hasVault: true,
                vaultId: metaResponse.meta.vault_id,
                vaultVersion: metaResponse.meta.vault_version,
                keyWrapVersion: metaResponse.meta.key_wrap_version,
                metaEtag: metaResponse.etag,
                maxSeenVaultVersions: withSeenVaultVersion(
                    current.maxSeenVaultVersions,
                    current.apiBaseUrl,
                    current.user.id,
                    metaResponse.meta.vault_version,
                ),
            };

            const vmkKey = await resolveActiveVmk(
                aligned,
                metaResponse.meta,
                options?.overrideVmkKey,
                options?.passphrase,
            );

            const nextSlots = {...aligned.slots};
            let latestQuota = aligned.quota;
            let persistedMidSync = aligned;

            const settingsResult = await syncSettingsSlot(aligned, metaResponse.meta, vmkKey);
            if (settingsResult.slotState) nextSlots.settings = settingsResult.slotState;
            if (settingsResult.quota) latestQuota = settingsResult.quota;
            if (settingsResult.conflict) {
                pendingConflict = settingsResult.conflict;
            } else {
                pendingConflict = null;
            }
            if ((settingsResult.slotState && !settingsResult.unchanged) || settingsResult.quota) {
                await updateState(latest => {
                    if (authSessionGeneration !== sessionGen || !latest.user || !latest.tokens) return null;
                    persistedMidSync = {...aligned, tokens: latest.tokens, slots: nextSlots, quota: latestQuota};
                    return persistedMidSync;
                });
            }

            const vocabResult = await syncVocabularySlot({...persistedMidSync, slots: nextSlots, quota: latestQuota}, metaResponse.meta, vmkKey);
            if (vocabResult.slotState) nextSlots.vocabulary = vocabResult.slotState;
            if (vocabResult.quota) latestQuota = vocabResult.quota;

            if (!settingsResult.quota && !vocabResult.quota) {
                try {
                    latestQuota = await client.getQuota();
                } catch {
                    // 配额查询失败不阻断已完成的同步结果。
                }
            }

            let finished: PersistedCloudState = {
                ...aligned,
                tokens: persistedMidSync.tokens,
                slots: nextSlots,
                quota: latestQuota,
                lastSyncedAt: pendingConflict ? aligned.lastSyncedAt : now(),
                lastError: null,
            };
            let committed = false;
            let latestSnapshot: PersistedCloudState = finished;
            await updateState(latest => {
                latestSnapshot = latest;
                if (authSessionGeneration !== sessionGen || !latest.user || !latest.tokens) return null;
                committed = true;
                finished = {...finished, tokens: latest.tokens};
                latestSnapshot = finished;
                return finished;
            });
            if (!committed) {
                return buildStatusSnapshot(latestSnapshot);
            }
            syncPhase = pendingConflict ? 'conflict' : 'synced';
            await syncAlarmSchedule(finished);
            return buildStatusSnapshot(finished);
        } catch (error) {
            if (error instanceof FluentReadCloudError && error.code === 'VAULT_VERSION_MISMATCH') {
                return handleVaultVersionMismatch(await ensureState());
            }
            const statusErr = toStatusError(error);
            let isCurrentSession = false;
            await updateState(latest => {
                if (authSessionGeneration !== sessionGen || !latest.user || !latest.tokens) return null;
                isCurrentSession = true;
                return {...latest, lastError: statusErr};
            });
            if (isCurrentSession) syncPhase = statusErr.code === 'QUOTA_EXCEEDED' ? 'quota-exceeded' : 'error';
            throw error;
        }
    }

    return {
        async getStatus(): Promise<CloudSyncStatusSnapshot> {
            const current = await ensureState();
            return buildStatusSnapshot(current);
        },

        async refreshQuota(): Promise<CloudSyncStatusSnapshot> {
            const current = await ensureState();
            if (current.user && current.tokens && isOnline()) {
                try {
                    const quota = await client.getQuota();
                    const latest = await ensureState();
                    if (latest.user && latest.tokens && JSON.stringify(quota) !== JSON.stringify(latest.quota)) {
                        const updated = {...latest, quota};
                        await saveState(updated);
                        return buildStatusSnapshot(updated);
                    }
                    return buildStatusSnapshot(latest);
                } catch {
                    // 状态读取容错，不阻断离线或服务暂不可用时的设置页渲染。
                    return buildStatusSnapshot(await ensureState());
                }
            }
            return buildStatusSnapshot(current);
        },

        async checkHealth(apiBaseUrl?: string): Promise<CloudHealthResult> {
            const current = await ensureState();
            const target = apiBaseUrl !== undefined ? normalizeCloudApiBaseUrl(apiBaseUrl) : current.apiBaseUrl;
            try {
                return await client.checkHealth(target);
            } catch {
                return {ok: false};
            }
        },

        async requestOtp(email: string, apiBaseUrl?: string): Promise<CloudOtpRequestResult> {
            await ensurePrivacyConsent();
            const current = await ensureState();
            const normalizedEmail = validateEmail(email);
            const nextBaseUrl = apiBaseUrl !== undefined ? normalizeCloudApiBaseUrl(apiBaseUrl) : current.apiBaseUrl;
            if (nextBaseUrl !== current.apiBaseUrl) {
                await client.logout();
                authSessionGeneration += 1;
                pendingConflict = null;
                syncPhase = 'idle';
                await ports.keyStore.clear();
                const switched: PersistedCloudState = {
                    ...current,
                    apiBaseUrl: nextBaseUrl,
                    user: null,
                    tokens: null,
                    hasVault: false,
                    vaultId: null,
                    vaultVersion: null,
                    keyWrapVersion: null,
                    metaEtag: null,
                    slots: {},
                    quota: null,
                    lastSyncedAt: null,
                    lastError: null,
                };
                await saveState(switched);
                await syncAlarmSchedule(switched);
            }
            return client.requestOtp(normalizedEmail, nextBaseUrl);
        },

        async verifyOtp(email: string, code: string, apiBaseUrl?: string): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                await ensurePrivacyConsent();
                const current = await ensureState();
                const normalizedEmail = validateEmail(email);
                const normalizedCode = validateOtpCode(code);
                const nextBaseUrl = apiBaseUrl !== undefined ? normalizeCloudApiBaseUrl(apiBaseUrl) : current.apiBaseUrl;
                const verified = await client.verifyOtp({
                    email: normalizedEmail,
                    code: normalizedCode,
                    deviceName: getDeviceName(),
                    platform: getPlatform(),
                    overrideBaseUrl: nextBaseUrl,
                });

                const endpointChanged = nextBaseUrl !== current.apiBaseUrl;
                const accountChanged = endpointChanged || (current.user !== null && current.user.id !== verified.user.id);
                if (accountChanged) {
                    await ports.keyStore.clear();
                }
                authSessionGeneration += 1;
                pendingConflict = null;
                let nextState: PersistedCloudState = {
                    ...current,
                    apiBaseUrl: nextBaseUrl,
                    user: verified.user,
                    tokens: verified.tokens,
                    hasVault: verified.hasVault,
                    vaultId: accountChanged ? null : current.vaultId,
                    vaultVersion: accountChanged ? null : current.vaultVersion,
                    keyWrapVersion: accountChanged ? null : current.keyWrapVersion,
                    metaEtag: accountChanged ? null : current.metaEtag,
                    slots: accountChanged ? {} : current.slots,
                    quota: accountChanged ? null : current.quota,
                    lastError: null,
                };
                await saveState(nextState);

                if (verified.hasVault) {
                    try {
                        const metaRes = await client.getVaultMeta();
                        assertNoKeyWrapRollback(nextState, metaRes.meta);
                        nextState = {
                            ...nextState,
                            hasVault: true,
                            vaultId: metaRes.meta.vault_id,
                            vaultVersion: metaRes.meta.vault_version,
                            keyWrapVersion: metaRes.meta.key_wrap_version,
                            metaEtag: metaRes.etag,
                            maxSeenVaultVersions: withSeenVaultVersion(
                                nextState.maxSeenVaultVersions,
                                nextState.apiBaseUrl,
                                verified.user.id,
                                metaRes.meta.vault_version,
                            ),
                        };
                    } catch {
                        // 元数据拉取失败时留给解锁阶段处理。
                    }
                }
                try {
                    const quota = await client.getQuota();
                    nextState = {...nextState, quota};
                } catch {
                    // 配额拉取失败不阻塞登录完成。
                }
                syncPhase = 'idle';
                await saveState(nextState);
                await syncAlarmSchedule(nextState);
                return buildStatusSnapshot(nextState);
            });
        },

        async requestStepUpOtp(purpose: CloudStepUpPurpose): Promise<CloudOtpRequestResult> {
            if (!isCloudStepUpPurpose(purpose)) {
                throw new FluentReadCloudError('INVALID_INPUT', '无效的二次验证用途。');
            }
            const current = await ensureState();
            if (!current.user || !current.tokens) {
                throw new FluentReadCloudError('UNAUTHORIZED', '请先登录 FluentRead 云同步账号。');
            }
            return client.requestStepUpOtp(purpose);
        },

        async logout(): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                const current = await ensureState();
                await client.logout();
                authSessionGeneration += 1;
                await ports.keyStore.clear();
                pendingConflict = null;
                syncPhase = 'idle';
                const cleared: PersistedCloudState = {
                    ...defaultState(),
                    apiBaseUrl: current.apiBaseUrl,
                    preferences: {...current.preferences},
                    retentionMode: current.retentionMode,
                    maxSeenVaultVersions: {...current.maxSeenVaultVersions},
                };
                await saveState(cleared);
                await syncAlarmSchedule(cleared);
                return buildStatusSnapshot(cleared);
            });
        },

        async setupVault(passphrase: string, retentionMode: CloudKeyRetentionMode): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                if (!isCloudKeyRetentionMode(retentionMode)) {
                    throw new FluentReadCloudError('INVALID_INPUT', '密钥留存策略无效。');
                }
                const current = await ensureState();
                if (!current.user || !current.tokens) {
                    throw new FluentReadCloudError('UNAUTHORIZED', '请先登录 FluentRead 云同步账号。');
                }
                let nextVaultVersion = 1;
                try {
                    await client.getVaultMeta();
                    throw new FluentReadCloudError('PRECONDITION_FAILED', '云端保险库已存在，请直接输入密钥解锁。');
                } catch (error) {
                    if (error instanceof FluentReadCloudError && error.code === 'VAULT_NOT_INITIALIZED') {
                        const candidate = Number(error.details?.next_vault_version);
                        if (Number.isSafeInteger(candidate) && candidate >= 1) nextVaultVersion = candidate;
                    } else {
                        throw error;
                    }
                }

                const created = await createVaultMetaPayload({
                    userId: current.user.id,
                    passphrase,
                    vaultVersion: nextVaultVersion,
                    keyWrapVersion: 1,
                    runtime: ports.cryptoRuntime,
                });
                try {
                    const savedMeta = await client.putVaultMeta(created.meta, {ifNoneMatch: '*'});
                    await ports.keyStore.store({
                        mode: retentionMode,
                        binding: {
                            userId: current.user.id,
                            vaultId: savedMeta.meta.vault_id,
                            vaultVersion: savedMeta.meta.vault_version,
                            keyWrapVersion: savedMeta.meta.key_wrap_version,
                        },
                        vmkKey: created.vmkKey,
                        rawVmk: created.rawVmk,
                    });
                    await saveState({
                        ...current,
                        hasVault: true,
                        vaultId: savedMeta.meta.vault_id,
                        vaultVersion: savedMeta.meta.vault_version,
                        keyWrapVersion: savedMeta.meta.key_wrap_version,
                        metaEtag: savedMeta.etag,
                        retentionMode,
                        slots: {},
                        maxSeenVaultVersions: withSeenVaultVersion(
                            current.maxSeenVaultVersions,
                            current.apiBaseUrl,
                            current.user.id,
                            savedMeta.meta.vault_version,
                        ),
                        lastError: null,
                    });
                } finally {
                    created.rawVmk.fill(0);
                }
                return performSyncInternal({overrideVmkKey: created.vmkKey});
            });
        },

        async unlockVault(passphrase: string, retentionMode?: CloudKeyRetentionMode): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                const current = await ensureState();
                if (!current.user || !current.tokens) {
                    throw new FluentReadCloudError('UNAUTHORIZED', '请先登录 FluentRead 云同步账号。');
                }
                const targetMode = retentionMode ?? current.retentionMode;
                if (!isCloudKeyRetentionMode(targetMode)) {
                    throw new FluentReadCloudError('INVALID_INPUT', '密钥留存策略无效。');
                }
                const metaRes = await client.getVaultMeta();
                assertNoKeyWrapRollback(current, metaRes.meta);
                const unwrapped = await unwrapVaultMasterKey({
                    userId: current.user.id,
                    meta: metaRes.meta,
                    passphrase,
                    runtime: ports.cryptoRuntime,
                });
                try {
                    await ports.keyStore.store({
                        mode: targetMode,
                        binding: {
                            userId: current.user.id,
                            vaultId: metaRes.meta.vault_id,
                            vaultVersion: metaRes.meta.vault_version,
                            keyWrapVersion: metaRes.meta.key_wrap_version,
                        },
                        vmkKey: unwrapped.vmkKey,
                        rawVmk: unwrapped.rawVmk,
                    });
                    const resetBaselines = current.vaultVersion !== null && current.vaultVersion !== metaRes.meta.vault_version;
                    await saveState({
                        ...current,
                        hasVault: true,
                        vaultId: metaRes.meta.vault_id,
                        vaultVersion: metaRes.meta.vault_version,
                        keyWrapVersion: metaRes.meta.key_wrap_version,
                        metaEtag: metaRes.etag,
                        retentionMode: targetMode,
                        slots: resetBaselines ? {} : current.slots,
                        maxSeenVaultVersions: withSeenVaultVersion(
                            current.maxSeenVaultVersions,
                            current.apiBaseUrl,
                            current.user.id,
                            metaRes.meta.vault_version,
                        ),
                        lastError: null,
                    });
                } finally {
                    unwrapped.rawVmk.fill(0);
                }
                return performSyncInternal({overrideVmkKey: unwrapped.vmkKey});
            });
        },

        async syncNow(passphrase?: string): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(() => performSyncInternal({passphrase}));
        },

        async resolveConflict(
            strategy: CloudConflictResolutionStrategy,
            passphrase?: string,
        ): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                if (!isCloudConflictResolutionStrategy(strategy)) {
                    throw new FluentReadCloudError('INVALID_INPUT', '无效的冲突处理策略。');
                }
                const current = await ensureState();
                if (!current.user || !current.tokens) {
                    throw new FluentReadCloudError('UNAUTHORIZED', '请先登录 FluentRead 云同步账号。');
                }
                const metaRes = await client.getVaultMeta();
                assertNoKeyWrapRollback(current, metaRes.meta);
                if (current.vaultVersion !== null && metaRes.meta.vault_version !== current.vaultVersion) {
                    return handleVaultVersionMismatch(current);
                }
                const vmkKey = await resolveActiveVmk(current, metaRes.meta, undefined, passphrase);
                let conflict = pendingConflict;
                if (!conflict) {
                    const probed = await syncSettingsSlot(current, metaRes.meta, vmkKey);
                    if (!probed.conflict) {
                        const converged: PersistedCloudState = {
                            ...current,
                            slots: {...current.slots, settings: probed.slotState!},
                            quota: probed.quota ?? current.quota,
                            lastSyncedAt: now(),
                            lastError: null,
                        };
                        syncPhase = 'synced';
                        await saveState(converged);
                        return buildStatusSnapshot(converged);
                    }
                    conflict = probed.conflict;
                }
                const localFull = toDriveSyncConfig(await ports.snapshotConfig());

                let nextSlotState: PersistedSlotState;
                let latestQuota = current.quota;

                if (strategy === 'use-cloud') {
                    await applySettingsToLocal(current, localFull, conflict.remoteSettings);
                    const sha = await sha256Hex(JSON.stringify(conflict.remoteSettings), ports.cryptoRuntime);
                    nextSlotState = {
                        revision: conflict.remoteRevision,
                        etag: conflict.remoteEtag,
                        byteSize: current.slots.settings?.byteSize ?? 0,
                        updatedAt: conflict.remoteUpdatedAt,
                        syncedAt: now(),
                        lastPlaintextSha256: sha,
                        baseline: structuredClone(conflict.remoteSettings),
                    };
                } else if (strategy === 'use-local') {
                    const uploaded = await uploadSettingsSlot({
                        current,
                        meta: metaRes.meta,
                        vmkKey,
                        payload: conflict.localProjected,
                        revision: conflict.remoteRevision + 1,
                        ifMatch: conflict.remoteEtag,
                    });
                    nextSlotState = uploaded.slotState;
                    latestQuota = uploaded.quota;
                } else {
                    const choices: Record<string, 'local' | 'remote'> = {};
                    conflict.diff.changes.forEach((change, index) => {
                        choices[String(index)] = change.recommended ?? 'local';
                    });
                    const merged = resolveDriveSyncDiff(conflict.diff, choices);
                    await applySettingsToLocal(current, localFull, merged);
                    const uploaded = await uploadSettingsSlot({
                        current,
                        meta: metaRes.meta,
                        vmkKey,
                        payload: merged,
                        revision: conflict.remoteRevision + 1,
                        ifMatch: conflict.remoteEtag,
                    });
                    nextSlotState = uploaded.slotState;
                    latestQuota = uploaded.quota;
                }

                pendingConflict = null;
                syncPhase = 'synced';
                const finished: PersistedCloudState = {
                    ...current,
                    slots: {...current.slots, settings: nextSlotState},
                    quota: latestQuota,
                    lastSyncedAt: now(),
                    lastError: null,
                };
                await saveState(finished);
                return buildStatusSnapshot(finished);
            });
        },

        async rotatePassphrase(
            currentPassphrase: string,
            newPassphrase: string,
            retentionMode?: CloudKeyRetentionMode,
        ): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                const current = await ensureState();
                if (!current.user || !current.tokens) {
                    throw new FluentReadCloudError('UNAUTHORIZED', '请先登录 FluentRead 云同步账号。');
                }
                const targetMode = retentionMode ?? current.retentionMode;
                if (!isCloudKeyRetentionMode(targetMode)) {
                    throw new FluentReadCloudError('INVALID_INPUT', '密钥留存策略无效。');
                }
                const metaRes = await client.getVaultMeta();
                assertNoKeyWrapRollback(current, metaRes.meta);
                const rotated = await rewrapVaultMasterKey({
                    userId: current.user.id,
                    currentMeta: metaRes.meta,
                    currentPassphrase,
                    newPassphrase,
                    runtime: ports.cryptoRuntime,
                });
                try {
                    const savedMeta = await client.putVaultMeta(rotated.meta, {ifMatch: metaRes.etag});
                    await ports.keyStore.store({
                        mode: targetMode,
                        binding: {
                            userId: current.user.id,
                            vaultId: savedMeta.meta.vault_id,
                            vaultVersion: savedMeta.meta.vault_version,
                            keyWrapVersion: savedMeta.meta.key_wrap_version,
                        },
                        vmkKey: rotated.vmkKey,
                        rawVmk: rotated.rawVmk,
                    });
                    const updated: PersistedCloudState = {
                        ...current,
                        vaultId: savedMeta.meta.vault_id,
                        vaultVersion: savedMeta.meta.vault_version,
                        keyWrapVersion: savedMeta.meta.key_wrap_version,
                        metaEtag: savedMeta.etag,
                        retentionMode: targetMode,
                        lastError: null,
                    };
                    await saveState(updated);
                    return buildStatusSnapshot(updated);
                } finally {
                    rotated.rawVmk.fill(0);
                }
            });
        },

        async resetVault(confirmText: string, otpCode: string): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                if (!isValidResetConfirmation(confirmText)) {
                    throw new FluentReadCloudError('INVALID_INPUT', '请输入“清空”或“RESET”以确认重置云端保险库。');
                }
                const normalizedOtp = validateOtpCode(otpCode);
                const current = await ensureState();
                if (!current.user || !current.tokens) {
                    throw new FluentReadCloudError('UNAUTHORIZED', '请先登录 FluentRead 云同步账号。');
                }
                let expectedVaultVersion = current.vaultVersion;
                if (expectedVaultVersion === null) {
                    const metaRes = await client.getVaultMeta();
                    expectedVaultVersion = metaRes.meta.vault_version;
                }
                await client.resetVault(expectedVaultVersion, normalizedOtp);
                await ports.keyStore.clear();
                pendingConflict = null;
                syncPhase = 'idle';
                let refreshedQuota: CloudQuotaStatus | null = null;
                try {
                    refreshedQuota = await client.getQuota();
                } catch {
                    refreshedQuota = null;
                }
                const updated: PersistedCloudState = {
                    ...current,
                    hasVault: false,
                    vaultId: null,
                    vaultVersion: null,
                    keyWrapVersion: null,
                    metaEtag: null,
                    slots: {},
                    quota: refreshedQuota,
                    maxSeenVaultVersions: withSeenVaultVersion(
                        current.maxSeenVaultVersions,
                        current.apiBaseUrl,
                        current.user.id,
                        expectedVaultVersion + 1,
                    ),
                    lastSyncedAt: null,
                    lastError: null,
                };
                await saveState(updated);
                await syncAlarmSchedule(updated);
                return buildStatusSnapshot(updated);
            });
        },

        async deleteAccount(confirmText: string, otpCode: string): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                if (!isValidDeleteAccountConfirmation(confirmText)) {
                    throw new FluentReadCloudError('INVALID_INPUT', '请输入“删除”或“DELETE”以确认注销云端账号。');
                }
                const normalizedOtp = validateOtpCode(otpCode);
                const current = await ensureState();
                if (!current.user || !current.tokens) {
                    throw new FluentReadCloudError('UNAUTHORIZED', '请先登录 FluentRead 云同步账号。');
                }
                await client.deleteAccount(normalizedOtp);
                authSessionGeneration += 1;
                await ports.keyStore.clear();
                pendingConflict = null;
                syncPhase = 'idle';
                const wiped: PersistedCloudState = {
                    ...defaultState(),
                    apiBaseUrl: current.apiBaseUrl,
                };
                await saveState(wiped);
                await syncAlarmSchedule(wiped);
                return buildStatusSnapshot(wiped);
            });
        },

        async lockDevice(): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                const current = await ensureState();
                await ports.keyStore.lock();
                invalidateDecryptedConfigCache(`FluentReadConfiguration\0${FLUENTREAD_CLOUD_STATE_KEY}`);
                pendingConflict = null;
                syncPhase = 'idle';
                return buildStatusSnapshot(current);
            });
        },

        async updatePreferences(patch: CloudSyncPreferencesPatch): Promise<CloudSyncStatusSnapshot> {
            return runSerialized(async () => {
                const current = await ensureState();
                const nextPrefs: CloudSyncPreferences = {...current.preferences};
                let nextBaseUrl = current.apiBaseUrl;
                let nextRetention = current.retentionMode;
                let nextSlots = current.slots;

                if (patch.apiBaseUrl !== undefined) {
                    nextBaseUrl = normalizeCloudApiBaseUrl(patch.apiBaseUrl);
                }
                if (patch.autoSyncEnabled !== undefined) {
                    nextPrefs.autoSyncEnabled = Boolean(patch.autoSyncEnabled);
                }
                if (patch.autoSyncIntervalMinutes !== undefined) {
                    if (
                        typeof patch.autoSyncIntervalMinutes !== 'number'
                        || !Number.isFinite(patch.autoSyncIntervalMinutes)
                        || patch.autoSyncIntervalMinutes < 5
                        || patch.autoSyncIntervalMinutes > 1440
                    ) {
                        throw new FluentReadCloudError('INVALID_INPUT', '自动同步间隔必须在 5 至 1440 分钟之间。');
                    }
                    nextPrefs.autoSyncIntervalMinutes = Math.round(patch.autoSyncIntervalMinutes);
                }
                if (patch.includeCredentials !== undefined) {
                    nextPrefs.includeCredentials = Boolean(patch.includeCredentials);
                }
                if (patch.syncVocabulary !== undefined) {
                    nextPrefs.syncVocabulary = Boolean(patch.syncVocabulary);
                }
                if (patch.includeVocabularyContext !== undefined) {
                    nextPrefs.includeVocabularyContext = Boolean(patch.includeVocabularyContext);
                }
                if (patch.retentionMode !== undefined) {
                    if (!isCloudKeyRetentionMode(patch.retentionMode)) {
                        throw new FluentReadCloudError('INVALID_INPUT', '密钥留存策略无效。');
                    }
                    nextRetention = patch.retentionMode;
                }

                const endpointChanged = nextBaseUrl !== current.apiBaseUrl;
                const tighteningRetention = (current.retentionMode === 'device' && nextRetention !== 'device')
                    || nextRetention === 'none';

                if (endpointChanged) {
                    await client.logout();
                    authSessionGeneration += 1;
                    pendingConflict = null;
                    syncPhase = 'idle';
                    await ports.keyStore.clear();
                    const switched: PersistedCloudState = {
                        ...current,
                        apiBaseUrl: nextBaseUrl,
                        user: null,
                        tokens: null,
                        hasVault: false,
                        vaultId: null,
                        vaultVersion: null,
                        keyWrapVersion: null,
                        metaEtag: null,
                        slots: {},
                        quota: null,
                        lastSyncedAt: null,
                        lastError: null,
                        retentionMode: nextRetention,
                        preferences: nextPrefs,
                    };
                    await saveState(switched);
                    await syncAlarmSchedule(switched);
                    return buildStatusSnapshot(switched);
                }

                if (tighteningRetention) {
                    await ports.keyStore.lock();
                }

                if (!nextPrefs.includeCredentials && current.slots.settings?.baseline) {
                    nextSlots = {
                        ...current.slots,
                        settings: {
                            ...current.slots.settings,
                            baseline: projectDriveSyncConfig(current.slots.settings.baseline, false),
                        },
                    };
                }

                const updated: PersistedCloudState = {
                    ...current,
                    apiBaseUrl: nextBaseUrl,
                    retentionMode: nextRetention,
                    preferences: nextPrefs,
                    slots: nextSlots,
                };
                await saveState(updated);
                await syncAlarmSchedule(updated);
                return buildStatusSnapshot(updated);
            });
        },

        async installAutoSync(): Promise<void> {
            const current = await ensureState();
            if (ports.alarms) {
                ports.alarms.onAlarm.addListener((alarm) => {
                    if (alarm.name !== FLUENTREAD_CLOUD_AUTO_SYNC_ALARM) return;
                    void this.runAutoSync().catch(() => undefined);
                });
            }
            await syncAlarmSchedule(current);
        },

        async runAutoSync(): Promise<boolean> {
            const current = await ensureState();
            if (!current.user || !current.tokens || !current.hasVault || !current.preferences.autoSyncEnabled || !isOnline()) {
                return false;
            }
            if (!current.vaultId || current.vaultVersion === null) return false;
            const cached = await ports.keyStore.load({
                userId: current.user.id,
                vaultId: current.vaultId,
                vaultVersion: current.vaultVersion,
            });
            if (!cached) return false;
            await runSerialized(() => performSyncInternal({overrideVmkKey: cached.vmkKey}));
            return true;
        },
    };
}
