/**
 * @file src/services/config/fluentReadCloudBridge.ts
 * 文件职责：为设置页面提供类型安全的 FluentRead 云同步后台消息桥接客户端，隔离 UI 与网络请求、令牌和本地密钥库。
 * 主要内容：封装登录验证码、保险库初始化/解锁/轮换/重置、立即同步、冲突解决、偏好更新与服务健康探测消息，并保留受控错误码。
 * 模块边界：仅通过 browser.runtime.sendMessage 与后台 handler 通信，不直接调用 fetch、读写令牌或访问 IndexedDB。
 */
import browser from 'webextension-polyfill';
import {evaluateCloudPassphraseStrength} from '@/src/platform/fluentread-cloud/vaultCrypto';
import {
    FLUENTREAD_CLOUD_DEFAULT_API_URL,
    FLUENTREAD_CLOUD_DEFAULT_MAX_PAYLOAD_BYTES,
    FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT,
    FLUENTREAD_CLOUD_DEFAULT_MAX_STORAGE_BYTES,
    FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN,
    FLUENTREAD_CLOUD_DEV_API_URL,
    FLUENTREAD_CLOUD_MESSAGE_TYPE,
    FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
    FLUENTREAD_CLOUD_PROD_API_URL,
    FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN,
    FLUENTREAD_CLOUD_SYNC_ENABLED,
    FLUENTREAD_CLOUD_TEST_API_URL,
    FluentReadCloudError,
    type CloudConflictResolutionStrategy,
    type CloudConflictSummary,
    type CloudErrorCode,
    type CloudHealthResult,
    type CloudKeyRetentionMode,
    type CloudOtpRequestResult,
    type CloudPassphraseStrengthLevel,
    type CloudPassphraseStrengthResult,
    type CloudQuotaStatus,
    type CloudSlotStatus,
    type CloudStatusError,
    type CloudStepUpPurpose,
    type CloudSyncPhase,
    type CloudSyncPreferences,
    type CloudSyncPreferencesPatch,
    type CloudSyncStatusSnapshot,
    type CloudUserProfile,
    type FluentReadCloudBridgeAction,
    type FluentReadCloudMessage,
    type FluentReadCloudMessageResponse,
    type FluentReadCloudSlot,
} from '@/src/platform/fluentread-cloud/types';

export {
    evaluateCloudPassphraseStrength,
    FLUENTREAD_CLOUD_DEFAULT_API_URL,
    FLUENTREAD_CLOUD_DEFAULT_MAX_PAYLOAD_BYTES,
    FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT,
    FLUENTREAD_CLOUD_DEFAULT_MAX_STORAGE_BYTES,
    FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN,
    FLUENTREAD_CLOUD_DEV_API_URL,
    FLUENTREAD_CLOUD_MESSAGE_TYPE,
    FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
    FLUENTREAD_CLOUD_PROD_API_URL,
    FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN,
    FLUENTREAD_CLOUD_SYNC_ENABLED,
    FLUENTREAD_CLOUD_TEST_API_URL,
    FluentReadCloudError,
};

export type {
    CloudConflictResolutionStrategy,
    CloudConflictSummary,
    CloudErrorCode,
    CloudHealthResult,
    CloudKeyRetentionMode,
    CloudOtpRequestResult,
    CloudPassphraseStrengthLevel,
    CloudPassphraseStrengthResult,
    CloudQuotaStatus,
    CloudSlotStatus,
    CloudStatusError,
    CloudStepUpPurpose,
    CloudSyncPhase,
    CloudSyncPreferences,
    CloudSyncPreferencesPatch,
    CloudSyncStatusSnapshot,
    CloudUserProfile,
    FluentReadCloudSlot,
};

export interface FluentReadCloudBridgeTransport {
    sendMessage(message: FluentReadCloudMessage): Promise<unknown>;
}

export interface FluentReadCloudBridge {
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
    updatePreferences(preferences: CloudSyncPreferencesPatch): Promise<CloudSyncStatusSnapshot>;
}

function defaultTransport(): FluentReadCloudBridgeTransport {
    return browser.runtime as unknown as FluentReadCloudBridgeTransport;
}

export function createFluentReadCloudBridge(
    transport: FluentReadCloudBridgeTransport = defaultTransport(),
): FluentReadCloudBridge {
    async function invoke<T>(
        action: FluentReadCloudBridgeAction,
        payload: Omit<FluentReadCloudMessage, 'type' | 'action'> = {},
    ): Promise<T> {
        let raw: unknown;
        try {
            raw = await transport.sendMessage({
                type: FLUENTREAD_CLOUD_MESSAGE_TYPE,
                action,
                ...payload,
            });
        } catch {
            throw new FluentReadCloudError('UNAVAILABLE', '扩展后台暂时不可用，请重新打开设置后重试。');
        }
        const response = raw as FluentReadCloudMessageResponse<T> | undefined;
        if (!response || response.success !== true) {
            throw new FluentReadCloudError(
                response?.code ?? 'SERVER_ERROR',
                response?.error || '云同步请求未完成，请稍后重试。',
                {details: response?.details},
            );
        }
        return response.data as T;
    }

    return {
        getStatus: () => invoke<CloudSyncStatusSnapshot>('getStatus'),
        refreshQuota: () => invoke<CloudSyncStatusSnapshot>('refreshQuota'),
        checkHealth: (apiBaseUrl?: string) => invoke<CloudHealthResult>(
            'checkHealth',
            apiBaseUrl !== undefined ? {apiBaseUrl} : {},
        ),
        requestOtp: (email: string, apiBaseUrl?: string) => invoke<CloudOtpRequestResult>('requestOtp', {
            email,
            ...(apiBaseUrl !== undefined ? {apiBaseUrl} : {}),
        }),
        verifyOtp: (email: string, code: string, apiBaseUrl?: string) => invoke<CloudSyncStatusSnapshot>('verifyOtp', {
            email,
            code,
            ...(apiBaseUrl !== undefined ? {apiBaseUrl} : {}),
        }),
        requestStepUpOtp: (purpose: CloudStepUpPurpose) => invoke<CloudOtpRequestResult>('requestStepUpOtp', {
            purpose,
        }),
        logout: () => invoke<CloudSyncStatusSnapshot>('logout'),
        setupVault: (passphrase: string, retentionMode: CloudKeyRetentionMode) => invoke<CloudSyncStatusSnapshot>('setupVault', {
            passphrase,
            retentionMode,
        }),
        unlockVault: (passphrase: string, retentionMode?: CloudKeyRetentionMode) => invoke<CloudSyncStatusSnapshot>('unlockVault', {
            passphrase,
            ...(retentionMode !== undefined ? {retentionMode} : {}),
        }),
        syncNow: (passphrase?: string) => invoke<CloudSyncStatusSnapshot>(
            'syncNow',
            passphrase !== undefined ? {passphrase} : {},
        ),
        resolveConflict: (strategy: CloudConflictResolutionStrategy, passphrase?: string) => invoke<CloudSyncStatusSnapshot>('resolveConflict', {
            strategy,
            ...(passphrase !== undefined ? {passphrase} : {}),
        }),
        rotatePassphrase: (currentPassphrase: string, newPassphrase: string, retentionMode?: CloudKeyRetentionMode) => invoke<CloudSyncStatusSnapshot>('rotatePassphrase', {
            currentPassphrase,
            newPassphrase,
            ...(retentionMode !== undefined ? {retentionMode} : {}),
        }),
        resetVault: (confirmText: string, otpCode: string) => invoke<CloudSyncStatusSnapshot>('resetVault', {
            confirmText,
            otpCode,
        }),
        deleteAccount: (confirmText: string, otpCode: string) => invoke<CloudSyncStatusSnapshot>('deleteAccount', {
            confirmText,
            otpCode,
        }),
        lockDevice: () => invoke<CloudSyncStatusSnapshot>('lockDevice'),
        updatePreferences: (preferences: CloudSyncPreferencesPatch) => invoke<CloudSyncStatusSnapshot>('updatePreferences', {
            preferences,
        }),
    };
}

export const fluentReadCloudBridge = createFluentReadCloudBridge();
