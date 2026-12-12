/**
 * @file src/app/background/handlers/cloudSyncHandler.ts
 * 文件职责：为各云备份与同步后端提供统一的可信设置页后台消息处理器工厂。
 * 主要内容：强制校验扩展设置页发送者、客户端标识、同步与删除预览事务参数、自定义端到端口令与可选自动同步动作，并支持按供应商扩展自定义动作与受控错误映射。
 * 模块边界：只负责消息路由、参数校验与脱敏错误边界，不直接读写浏览器存储、凭据或发起云端网络请求。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import type {ConfigPersistenceContext} from './configPersistence';
import type {CloudAutoSyncConfigPatch, createCloudAutoSync} from '@/src/services/config/cloudAutoSync';
import type {CloudPassphraseConfigInput, createCloudPassphraseStore} from '@/src/services/config/cloudPassphraseStore';
import type {DriveSyncDirection, RemoteSyncCommitOptions, RemoteSyncPrepareOptions} from '@/src/services/config/remoteConfigSync';
import {GOOGLE_DRIVE_APPLICATION_PASSPHRASE} from '@/src/platform/google-drive/constants';
import {
    DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH,
    DRIVE_PASSPHRASE_MAX_LENGTH,
    DriveEncryptionError,
    type DriveEncryptionKeyMode,
} from '@/src/platform/google-drive/encryption';
import {CloudSyncError} from '@/src/core/config/cloudSync';
import {DriveConfigError} from '@/src/core/config/driveSync';
import {hasAnyLearningSyncScope, LearningSyncError, normalizeLearningSyncScope} from '@/src/core/config/learningSync';
import {PersonalCorrectionError} from '@/src/core/personal-corrections/public';
import {MaterialError} from '@/src/features/vocabulary/materialModel';
import {VocabularyBookError} from '@/src/features/vocabulary/repository';

export class CloudSyncInvalidActionError extends Error {
    constructor(message = '无效的云同步操作。') {
        super(message);
        this.name = 'CloudSyncInvalidActionError';
    }
}

export interface CloudSyncServicePort {
    status(): Promise<unknown>;
    prepareDelete(tabId?: number, clientId?: string): Promise<unknown>;
    commitDelete(id: string, tabId?: number, clientId?: string): Promise<unknown>;
    prepare(passphrase: string, tabId?: number, clientId?: string, includeSensitive?: boolean, options?: RemoteSyncPrepareOptions): Promise<unknown>;
    commit(id: string, passphrase: string, direction: DriveSyncDirection, choices: Record<string, unknown>, tabId?: number, clientId?: string, options?: RemoteSyncCommitOptions): Promise<unknown>;
    cancel(id?: string, tabId?: number, clientId?: string): Promise<unknown>;
}

export interface CloudSyncHandlerErrorResponse {
    success: false;
    error?: string;
    errorKey?: string;
    errorParams?: Record<string, string | number>;
}

export interface CloudSyncHandlerMessage {
    type: string;
    action?: unknown;
    clientId?: unknown;
    id?: unknown;
    direction?: unknown;
    includeSensitive?: unknown;
    choices?: unknown;
    keyMode?: unknown;
    passphrase?: unknown;
    learningScope?: unknown;
    passphraseConfig?: unknown;
    autoSync?: unknown;
}

export interface CloudSyncExtraActionContext {
    tabId: number | undefined;
    clientId: string;
    passphrases?: ReturnType<typeof createCloudPassphraseStore>;
    autoSync?: ReturnType<typeof createCloudAutoSync>;
}

export type CloudSyncExtraActionHandler<M extends CloudSyncHandlerMessage = CloudSyncHandlerMessage> = (
    message: M,
    ctx: CloudSyncExtraActionContext,
) => Promise<unknown>;

export interface CloudSyncHandlerErrorConfig {
    untrusted?: CloudSyncHandlerErrorResponse;
    invalidAction?: CloudSyncHandlerErrorResponse;
    invalidChoices?: CloudSyncHandlerErrorResponse;
    tooLarge?: CloudSyncHandlerErrorResponse;
    decryptFailed?: CloudSyncHandlerErrorResponse;
    genericFailure?: CloudSyncHandlerErrorResponse;
    includeEncryptionErrorMessage?: boolean;
}

export interface CreateCloudSyncHandlerOptions<M extends CloudSyncHandlerMessage = CloudSyncHandlerMessage> {
    type: M['type'];
    service: CloudSyncServicePort;
    trusted: (sender: ConfigPersistenceContext['sender']) => boolean;
    passphrases?: ReturnType<typeof createCloudPassphraseStore>;
    autoSync?: ReturnType<typeof createCloudAutoSync>;
    extraActions?: Record<string, CloudSyncExtraActionHandler<M>>;
    requireClientIdForStatus?: boolean;
    errors?: CloudSyncHandlerErrorConfig;
    mapError?: (error: unknown) => CloudSyncHandlerErrorResponse | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseKeyMode(value: unknown): DriveEncryptionKeyMode | undefined {
    if (value === undefined) return undefined;
    if (value !== 'app' && value !== 'custom') throw new DriveEncryptionError('加密口令模式无效', 'unsupported');
    return value;
}

function parseOptionalPassphrase(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new DriveEncryptionError(`同步口令至少需要 ${DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH} 个字符，最多 ${DRIVE_PASSPHRASE_MAX_LENGTH} 个字符`, 'invalid-passphrase');
    return value;
}

export function createCloudSyncHandler<M extends CloudSyncHandlerMessage = CloudSyncHandlerMessage>(
    options: CreateCloudSyncHandlerOptions<M>,
): BackgroundMessageHandler<ConfigPersistenceContext, M> {
    const untrustedError: CloudSyncHandlerErrorResponse = options.errors?.untrusted ?? {success: false, error: '云同步仅允许从扩展设置页面操作。'};
    const invalidActionError: CloudSyncHandlerErrorResponse = options.errors?.invalidAction ?? {success: false, error: '无效的云同步操作。'};
    const invalidChoicesError: CloudSyncHandlerErrorResponse = options.errors?.invalidChoices ?? {success: false, error: '无效的同步差异选择。'};
    const decryptFailedError: CloudSyncHandlerErrorResponse = options.errors?.decryptFailed ?? {success: false, error: '同步文件无法解密或已损坏；请检查云端备份，本机配置未被修改。'};
    const genericFailureError: CloudSyncHandlerErrorResponse = options.errors?.genericFailure ?? {success: false, error: '同步未完成，请检查网络和配置存储后重新预览。'};
    const includeEncryptionErrorMessage = options.errors?.includeEncryptionErrorMessage ?? true;

    async function resolvePassphrase(keyMode: DriveEncryptionKeyMode | undefined, passphrase: string | undefined) {
        if (options.passphrases) {
            return options.passphrases.resolveForSync({
                ...(keyMode !== undefined ? {keyMode} : {}),
                ...(passphrase !== undefined ? {passphrase} : {}),
            });
        }
        if (keyMode === 'custom') {
            if (!passphrase) throw new DriveEncryptionError('云端备份使用自定义端到端加密口令保护，请先输入同步口令。', 'passphrase-required');
            return {keyMode: 'custom' as const, passphrase, legacyPassphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE};
        }
        return {keyMode: 'app' as const, passphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE, legacyPassphrase: GOOGLE_DRIVE_APPLICATION_PASSPHRASE};
    }

    return {
        type: options.type,
        async handle(message, context) {
            if (!options.trusted(context.sender)) return untrustedError;
            try {
                const tabId = context.sender?.tab?.id;
                const needsClientId = options.requireClientIdForStatus === true || message.action !== 'status';
                if (needsClientId && (typeof message.clientId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/u.test(message.clientId))) {
                    return invalidActionError;
                }
                const clientId = typeof message.clientId === 'string' ? message.clientId : '';
                let data: unknown;
                if (message.action === 'status') {
                    data = await options.service.status();
                } else if (message.action === 'passphraseStatus') {
                    data = options.passphrases
                        ? await options.passphrases.status()
                        : {mode: 'app', hasStoredPassphrase: false, storageScope: 'none'};
                } else if (message.action === 'configurePassphrase' && options.passphrases) {
                    if (!isPlainObject(message.passphraseConfig)) return invalidActionError;
                    data = await options.passphrases.configure(message.passphraseConfig as unknown as CloudPassphraseConfigInput);
                    if (options.autoSync) await options.autoSync.notifyPassphraseChanged();
                } else if (message.action === 'clearPassphrase' && options.passphrases) {
                    data = await options.passphrases.clear();
                } else if (message.action === 'autoSyncStatus' && options.autoSync) {
                    data = await options.autoSync.status();
                } else if (message.action === 'configureAutoSync' && options.autoSync) {
                    if (!isPlainObject(message.autoSync)) return invalidActionError;
                    data = await options.autoSync.configure(message.autoSync as unknown as CloudAutoSyncConfigPatch);
                } else if (message.action === 'runAutoSyncNow' && options.autoSync) {
                    data = await options.autoSync.runNow();
                } else if (message.action === 'prepareDelete') {
                    data = await options.service.prepareDelete(tabId, clientId);
                } else if (message.action === 'commitDelete' && typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 64) {
                    data = await options.service.commitDelete(message.id, tabId, clientId);
                    if (options.autoSync) await options.autoSync.resetAfterDelete();
                } else if (message.action === 'cancel' && (message.id === undefined || (typeof message.id === 'string' && message.id.length <= 64))) {
                    data = await options.service.cancel(message.id as string | undefined, tabId, clientId);
                } else if (message.action === 'prepare' && (message.includeSensitive === undefined || typeof message.includeSensitive === 'boolean')) {
                    const keyMode = parseKeyMode(message.keyMode);
                    const rawPassphrase = parseOptionalPassphrase(message.passphrase);
                    const learningScope = message.learningScope !== undefined ? normalizeLearningSyncScope(message.learningScope) : undefined;
                    const resolved = await resolvePassphrase(keyMode, rawPassphrase);
                    const hasExtendedOptions = resolved.keyMode === 'custom' || (learningScope !== undefined && hasAnyLearningSyncScope(learningScope));
                    data = hasExtendedOptions
                        ? await options.service.prepare(resolved.passphrase, tabId, clientId, message.includeSensitive ?? false, {
                            keyMode: resolved.keyMode,
                            legacyPassphrase: resolved.legacyPassphrase,
                            ...(learningScope ? {learningScope} : {}),
                        })
                        : await options.service.prepare(resolved.passphrase, tabId, clientId, message.includeSensitive ?? false);
                } else if (message.action === 'commit' && typeof message.id === 'string' && message.id.length <= 64 && ['upload', 'download', 'merge'].includes(message.direction as string)) {
                    const choices = message.choices;
                    if (!isPlainObject(choices) || Object.keys(choices).length > 50_000 || !Object.entries(choices).every(([key, value]) => /^\d+$/u.test(key) && (value === 'local' || value === 'remote'))) {
                        return invalidChoicesError;
                    }
                    const keyMode = parseKeyMode(message.keyMode);
                    const rawPassphrase = parseOptionalPassphrase(message.passphrase);
                    const resolved = await resolvePassphrase(keyMode, rawPassphrase);
                    if (resolved.keyMode === 'custom') {
                        data = await options.service.commit(message.id, resolved.passphrase, message.direction as DriveSyncDirection, choices, tabId, clientId, {
                            keyMode: resolved.keyMode,
                            legacyPassphrase: resolved.legacyPassphrase,
                        });
                    } else {
                        data = await options.service.commit(message.id, resolved.passphrase, message.direction as DriveSyncDirection, choices, tabId, clientId);
                    }
                    if (options.autoSync) {
                        await options.autoSync.resetAfterManualSync();
                    }
                } else if (
                    typeof message.action === 'string'
                    && options.extraActions
                    && Object.prototype.hasOwnProperty.call(options.extraActions, message.action)
                ) {
                    data = await options.extraActions[message.action]!(message, {
                        tabId,
                        clientId,
                        passphrases: options.passphrases,
                        autoSync: options.autoSync,
                    });
                } else {
                    return invalidActionError;
                }
                return {success: true, data};
            } catch (error) {
                if (error instanceof CloudSyncInvalidActionError) return invalidActionError;
                const mapped = options.mapError?.(error);
                if (mapped) return mapped;
                if (error instanceof DriveEncryptionError) {
                    const msgField = includeEncryptionErrorMessage ? {error: error.message} : {};
                    if (error.code === 'passphrase-required') return {success: false, ...msgField, errorKey: 'settings.cloud.e2ee.passphraseRequired'};
                    if (error.code === 'wrong-passphrase') return {success: false, ...msgField, errorKey: 'settings.cloud.e2ee.wrongPassphrase'};
                    if (error.code === 'invalid-passphrase') return {success: false, ...msgField, errorKey: 'settings.cloud.e2ee.invalidPassphrase'};
                    if (error.code === 'too-large' || error.message === '同步配置过大，请减少自定义设置后重试') {
                        return options.errors?.tooLarge ?? {success: false, error: error.message};
                    }
                    return decryptFailedError;
                }
                const isKnownError = error instanceof CloudSyncError
                    || error instanceof DriveConfigError
                    || error instanceof LearningSyncError
                    || error instanceof PersonalCorrectionError
                    || error instanceof VocabularyBookError
                    || error instanceof MaterialError;
                return isKnownError ? {success: false, error: error.message} : genericFailureError;
            }
        },
    };
}
