/**
 * @file src/platform/fluentread-cloud/types.ts
 * 文件职责：定义 FluentRead 零知识端到端加密云备份与多设备同步的冻结协议类型、信封结构、配额视图与受控错误码。
 * 主要内容：声明服务端 REST 线格式、客户端同步状态快照、密钥留存策略、冲突摘要、配额常量以及可跨后台与 UI 传递的错误模型。
 * 模块边界：仅包含纯类型声明、协议常量与轻量错误类，不依赖浏览器扩展 API、网络请求、配置存储或加密运行时。
 */

export const FLUENTREAD_CLOUD_MESSAGE_TYPE = 'fluentReadCloudSync' as const;
export const FLUENTREAD_CLOUD_DEV_API_URL = 'http://127.0.0.1:8787' as const;
export const FLUENTREAD_CLOUD_TEST_API_URL = 'http://127.0.0.1:8788' as const;
export const FLUENTREAD_CLOUD_FALLBACK_PROD_API_URL = 'https://cloud.thinkstu.com' as const;
/** 已下线的历史官方端点；读取持久化状态时迁回当前默认端点，避免用户停留在不可用地址。 */
export const FLUENTREAD_CLOUD_RETIRED_API_URLS: readonly string[] = ['https://cloud.fluentread.app'];

/**
 * v0.0.44 临时隐藏「FluentRead 云」同步入口（仅屏蔽展示与后台路由，保留完整实现以便后续恢复）。
 * 恢复方式：将此默认值改回 true，或在构建时传入 VITE_FLUENTREAD_CLOUD_ENABLED=true。
 */
export const FLUENTREAD_CLOUD_DEFAULT_ENABLED = false;

export interface CloudRuntimeEnv {
    DEV?: boolean;
    VITE_FLUENTREAD_CLOUD_API_URL?: string;
    VITE_FLUENTREAD_CLOUD_ENABLED?: string;
}

export function resolveFluentReadCloudEnabled(env?: CloudRuntimeEnv): boolean {
    const flag = typeof env?.VITE_FLUENTREAD_CLOUD_ENABLED === 'string'
        ? env.VITE_FLUENTREAD_CLOUD_ENABLED.trim().toLowerCase()
        : '';
    if (flag === 'true' || flag === '1') return true;
    if (flag === 'false' || flag === '0') return false;
    return FLUENTREAD_CLOUD_DEFAULT_ENABLED;
}

export function resolveCloudProdApiUrl(env?: CloudRuntimeEnv): string {
    const configured = typeof env?.VITE_FLUENTREAD_CLOUD_API_URL === 'string'
        ? env.VITE_FLUENTREAD_CLOUD_API_URL.trim()
        : '';
    return configured || FLUENTREAD_CLOUD_FALLBACK_PROD_API_URL;
}

export function resolveCloudDefaultApiUrl(env?: CloudRuntimeEnv): string {
    return env?.DEV ? FLUENTREAD_CLOUD_DEV_API_URL : resolveCloudProdApiUrl(env);
}

export const FLUENTREAD_CLOUD_SYNC_ENABLED = resolveFluentReadCloudEnabled(import.meta.env);
export const FLUENTREAD_CLOUD_PROD_API_URL = resolveCloudProdApiUrl(import.meta.env);
export const FLUENTREAD_CLOUD_DEFAULT_API_URL = resolveCloudDefaultApiUrl(import.meta.env);

export const FLUENTREAD_CLOUD_DEFAULT_MAX_STORAGE_BYTES = 500 * 1024;
export const FLUENTREAD_CLOUD_DEFAULT_MAX_PAYLOAD_BYTES = 500 * 1024;
export const FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT = 5;
export const FLUENTREAD_CLOUD_DEFAULT_MAX_SLOTS = 4;

export const FLUENTREAD_CLOUD_SLOTS = ['settings', 'vocabulary', 'corrections', 'materials'] as const;
export type FluentReadCloudSlot = (typeof FLUENTREAD_CLOUD_SLOTS)[number];
export const FLUENTREAD_CLOUD_PHASE1_SLOTS = ['settings', 'vocabulary'] as const;

export type CloudSlotEncoding = 'json' | 'gzip+json';
export type CloudKeyRetentionMode = 'device' | 'session' | 'none';
export type CloudAuthState = 'logged-out' | 'needs-setup' | 'locked' | 'unlocked';
export type CloudSyncPhase = 'idle' | 'syncing' | 'synced' | 'conflict' | 'quota-exceeded' | 'vault-reset' | 'error';
export type CloudConflictResolutionStrategy = 'merge' | 'use-cloud' | 'use-local';

export type CloudStepUpPurpose = 'vault_reset' | 'account_delete';
export type CloudPassphraseStrengthLevel = 'too-short' | 'weak' | 'fair' | 'strong';

export interface CloudPassphraseStrengthResult {
    level: CloudPassphraseStrengthLevel;
    score: number;
    minLength: typeof FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH;
    isWeakPattern: boolean;
}

export const FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH = 12;
export const FLUENTREAD_CLOUD_MAX_PASSPHRASE_LENGTH = 1024;
export const FLUENTREAD_CLOUD_PBKDF2_ITERATIONS = 600_000;
export const FLUENTREAD_CLOUD_VAULT_META_FORMAT = 'fluentread-vault-meta' as const;
export const FLUENTREAD_CLOUD_SLOT_ENVELOPE_FORMAT = 'fluentread-e2ee-slot' as const;
export const FLUENTREAD_CLOUD_SLOT_SCHEMA_VERSION = 1;
export const FLUENTREAD_CLOUD_KDF_ALG = 'PBKDF2-HMAC-SHA256' as const;
export const FLUENTREAD_CLOUD_CIPHER = 'AES-256-GCM' as const;
export const FLUENTREAD_CLOUD_AUTO_SYNC_ALARM = 'fluentread-cloud-sync-auto' as const;
export const FLUENTREAD_CLOUD_DEFAULT_AUTO_SYNC_MINUTES = 15;
export const FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN = 'RESET_VAULT' as const;
export const FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN = 'DELETE_ACCOUNT' as const;

export type CloudErrorCode =
    | 'VAULT_NOT_INITIALIZED'
    | 'VAULT_VERSION_MISMATCH'
    | 'PRECONDITION_FAILED'
    | 'IDEMPOTENCY_CONFLICT'
    | 'QUOTA_EXCEEDED'
    | 'INSTANCE_STORAGE_FULL'
    | 'PAYLOAD_TOO_LARGE'
    | 'RATE_LIMITED'
    | 'INVALID_OTP'
    | 'UNAUTHORIZED'
    | 'ACCOUNT_SUSPENDED'
    | 'REGISTRATION_CLOSED'
    | 'EMAIL_NOT_ALLOWED'
    | 'REGISTRATION_LIMIT_REACHED'
    | 'SLOT_NOT_FOUND'
    | 'ENDPOINT_NOT_FOUND'
    | 'INVALID_PASSPHRASE'
    | 'WRONG_PASSPHRASE'
    | 'CORRUPTED_ENVELOPE'
    | 'UNSUPPORTED_ENVELOPE'
    | 'ROLLBACK_DETECTED'
    | 'VAULT_LOCKED'
    | 'CONFLICT_PENDING'
    | 'INVALID_API_URL'
    | 'INSECURE_API_URL'
    | 'PRIVACY_CONSENT_REQUIRED'
    | 'INVALID_INPUT'
    | 'NETWORK_ERROR'
    | 'SERVER_ERROR'
    | 'UNAVAILABLE';

export interface CloudUserProfile {
    id: string;
    email: string;
}

export interface VaultKdfParams {
    alg: typeof FLUENTREAD_CLOUD_KDF_ALG;
    iterations: number;
    salt_b64: string;
}

export interface WrappedVmkPayload {
    cipher: typeof FLUENTREAD_CLOUD_CIPHER;
    iv_b64: string;
    ciphertext_b64: string;
}

export interface VaultSlotMetaSummary {
    slot: FluentReadCloudSlot;
    revision: number;
    etag: string;
    byte_size: number;
    updated_at: string;
}

export interface VaultMetaPayload {
    format: typeof FLUENTREAD_CLOUD_VAULT_META_FORMAT;
    version: 1;
    vault_id: string;
    vault_version: number;
    key_wrap_version: number;
    kdf: VaultKdfParams;
    wrapped_vmk: WrappedVmkPayload;
    slots?: VaultSlotMetaSummary[];
}

export interface EncryptedSlotEnvelope {
    format: typeof FLUENTREAD_CLOUD_SLOT_ENVELOPE_FORMAT;
    version: 1;
    vault_id: string;
    vault_version: number;
    slot: FluentReadCloudSlot;
    schema_version: number;
    revision: number;
    encoding: CloudSlotEncoding;
    kdf_info: string;
    hkdf_salt_b64: string;
    cipher: typeof FLUENTREAD_CLOUD_CIPHER;
    iv_b64: string;
    ciphertext_b64: string;
}

export interface CloudQuotaWirePayload {
    active_bytes: number;
    snapshot_bytes: number;
    total_bytes: number;
    max_storage_bytes: number;
    max_payload_bytes: number;
    slot_count: number;
    max_slots: number;
    snapshot_count: number;
    max_snapshots_per_slot: number;
}

export interface CloudQuotaStatus {
    activeBytes: number;
    snapshotBytes: number;
    totalBytes: number;
    maxStorageBytes: number;
    maxPayloadBytes: number;
    slotCount: number;
    maxSlots: number;
    snapshotCount: number;
    maxSnapshotsPerSlot: number;
}

export interface CloudSyncPreferences {
    autoSyncEnabled: boolean;
    autoSyncIntervalMinutes: number;
    includeCredentials: boolean;
    syncVocabulary: boolean;
    includeVocabularyContext: boolean;
}

export interface CloudSyncPreferencesPatch {
    autoSyncEnabled?: boolean;
    autoSyncIntervalMinutes?: number;
    includeCredentials?: boolean;
    syncVocabulary?: boolean;
    includeVocabularyContext?: boolean;
    apiBaseUrl?: string;
    retentionMode?: CloudKeyRetentionMode;
}

export interface CloudSlotStatus {
    slot: FluentReadCloudSlot;
    revision: number;
    etag: string | null;
    byteSize: number;
    updatedAt: string | null;
    syncedAt: number | null;
}

export interface CloudConflictSummary {
    slot: FluentReadCloudSlot;
    localUpdatedAt: number | null;
    remoteUpdatedAt: string | null;
    remoteRevision: number;
    changedFields: number;
    summary: string;
}

export interface CloudStatusError {
    code: CloudErrorCode;
    message: string;
    details?: Record<string, unknown>;
}

export interface CloudSyncStatusSnapshot {
    authState: CloudAuthState;
    syncState: CloudSyncPhase;
    apiBaseUrl: string;
    user: CloudUserProfile | null;
    vaultId: string | null;
    vaultVersion: number | null;
    keyWrapVersion: number | null;
    hasVault: boolean;
    unlocked: boolean;
    retentionMode: CloudKeyRetentionMode;
    preferences: CloudSyncPreferences;
    lastSyncedAt: number | null;
    lastError: CloudStatusError | null;
    quota: CloudQuotaStatus | null;
    slots: Partial<Record<FluentReadCloudSlot, CloudSlotStatus>>;
    conflicts: CloudConflictSummary[];
}

export interface CloudOtpRequestResult {
    expiresInSec: number;
}

export interface CloudHealthResult {
    ok: boolean;
    env?: string;
}

export type FluentReadCloudBridgeAction =
    | 'getStatus'
    | 'refreshQuota'
    | 'checkHealth'
    | 'requestOtp'
    | 'verifyOtp'
    | 'requestStepUpOtp'
    | 'logout'
    | 'setupVault'
    | 'unlockVault'
    | 'syncNow'
    | 'resolveConflict'
    | 'rotatePassphrase'
    | 'resetVault'
    | 'deleteAccount'
    | 'lockDevice'
    | 'updatePreferences';

export interface FluentReadCloudMessage {
    type: typeof FLUENTREAD_CLOUD_MESSAGE_TYPE;
    action: FluentReadCloudBridgeAction;
    email?: string;
    code?: string;
    purpose?: CloudStepUpPurpose;
    otpCode?: string;
    apiBaseUrl?: string;
    passphrase?: string;
    currentPassphrase?: string;
    newPassphrase?: string;
    retentionMode?: CloudKeyRetentionMode;
    strategy?: CloudConflictResolutionStrategy;
    confirmText?: string;
    preferences?: CloudSyncPreferencesPatch;
}

export interface FluentReadCloudMessageResponse<T = unknown> {
    success: boolean;
    data?: T;
    error?: string;
    code?: CloudErrorCode;
    details?: Record<string, unknown>;
}

export class FluentReadCloudError extends Error {
    readonly code: CloudErrorCode;
    readonly status?: number;
    readonly details?: Record<string, unknown>;

    constructor(
        code: CloudErrorCode,
        message: string,
        options?: {status?: number; details?: Record<string, unknown>},
    ) {
        super(message);
        this.name = 'FluentReadCloudError';
        this.code = code;
        this.status = options?.status;
        this.details = options?.details;
    }
}

export function isFluentReadCloudSlot(value: unknown): value is FluentReadCloudSlot {
    return typeof value === 'string' && (FLUENTREAD_CLOUD_SLOTS as readonly string[]).includes(value);
}

export function isCloudKeyRetentionMode(value: unknown): value is CloudKeyRetentionMode {
    return value === 'device' || value === 'session' || value === 'none';
}

export function isCloudConflictResolutionStrategy(value: unknown): value is CloudConflictResolutionStrategy {
    return value === 'merge' || value === 'use-cloud' || value === 'use-local';
}

export function isCloudStepUpPurpose(value: unknown): value is CloudStepUpPurpose {
    return value === 'vault_reset' || value === 'account_delete';
}

export function mapWireQuotaToStatus(wire: CloudQuotaWirePayload): CloudQuotaStatus {
    return {
        activeBytes: wire.active_bytes,
        snapshotBytes: wire.snapshot_bytes,
        totalBytes: wire.total_bytes,
        maxStorageBytes: wire.max_storage_bytes,
        maxPayloadBytes: wire.max_payload_bytes,
        slotCount: wire.slot_count,
        maxSlots: wire.max_slots,
        snapshotCount: wire.snapshot_count,
        maxSnapshotsPerSlot: wire.max_snapshots_per_slot,
    };
}
