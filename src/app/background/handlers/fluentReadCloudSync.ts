/**
 * @file src/app/background/handlers/fluentReadCloudSync.ts
 * 文件职责：在扩展后台为 FluentRead 零知识云同步建立可信设置页消息边界，校验请求载荷并映射受控错误码。
 * 主要内容：限定仅 options 设置页面可调用云同步协议，校验动作类型与参数结构，委托 FluentReadCloudSyncService 执行认证、保险库与同步操作，屏蔽未受控异常细节。
 * 模块边界：不直接访问配置存储、密钥库或网络，仅负责消息解析、发送者鉴权与错误序列化。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {
    FLUENTREAD_CLOUD_MESSAGE_TYPE,
    FluentReadCloudError,
    isCloudConflictResolutionStrategy,
    isCloudKeyRetentionMode,
    isCloudStepUpPurpose,
    type CloudSyncPreferencesPatch,
    type FluentReadCloudMessage,
    type FluentReadCloudMessageResponse,
} from '@/src/platform/fluentread-cloud/types';
import type {FluentReadCloudSyncService} from '@/src/services/config/fluentReadCloudSync';
import type {ConfigPersistenceContext} from './configPersistence';

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new FluentReadCloudError('INVALID_INPUT', '请求参数类型无效。');
    return value;
}

function asRequiredString(value: unknown, fieldMessage: string): string {
    if (typeof value !== 'string') throw new FluentReadCloudError('INVALID_INPUT', fieldMessage);
    return value;
}

export function createFluentReadCloudSyncHandler(
    service: FluentReadCloudSyncService,
    trusted: (sender: ConfigPersistenceContext['sender']) => boolean,
): BackgroundMessageHandler<ConfigPersistenceContext, FluentReadCloudMessage> {
    return {
        type: FLUENTREAD_CLOUD_MESSAGE_TYPE,
        async handle(message, context): Promise<FluentReadCloudMessageResponse> {
            if (!trusted(context.sender)) {
                return {
                    success: false,
                    code: 'UNAUTHORIZED',
                    error: 'FluentRead 云同步仅允许从扩展设置页面操作。',
                };
            }
            try {
                let data: unknown;
                switch (message.action) {
                    case 'getStatus':
                        data = await service.getStatus();
                        break;
                    case 'refreshQuota':
                        data = await service.refreshQuota();
                        break;
                    case 'checkHealth':
                        data = await service.checkHealth(asOptionalString(message.apiBaseUrl));
                        break;
                    case 'requestOtp':
                        data = await service.requestOtp(
                            asRequiredString(message.email, '请提供有效的邮箱地址。'),
                            asOptionalString(message.apiBaseUrl),
                        );
                        break;
                    case 'verifyOtp':
                        data = await service.verifyOtp(
                            asRequiredString(message.email, '请提供有效的邮箱地址。'),
                            asRequiredString(message.code, '请提供 6 位验证码。'),
                            asOptionalString(message.apiBaseUrl),
                        );
                        break;
                    case 'requestStepUpOtp': {
                        if (!isCloudStepUpPurpose(message.purpose)) {
                            throw new FluentReadCloudError('INVALID_INPUT', '无效的二次验证用途。');
                        }
                        data = await service.requestStepUpOtp(message.purpose);
                        break;
                    }
                    case 'logout':
                        data = await service.logout();
                        break;
                    case 'setupVault': {
                        if (!isCloudKeyRetentionMode(message.retentionMode)) {
                            throw new FluentReadCloudError('INVALID_INPUT', '密钥留存策略无效。');
                        }
                        data = await service.setupVault(
                            asRequiredString(message.passphrase, '请提供加密密钥。'),
                            message.retentionMode,
                        );
                        break;
                    }
                    case 'unlockVault': {
                        if (message.retentionMode !== undefined && !isCloudKeyRetentionMode(message.retentionMode)) {
                            throw new FluentReadCloudError('INVALID_INPUT', '密钥留存策略无效。');
                        }
                        data = await service.unlockVault(
                            asRequiredString(message.passphrase, '请提供加密密钥。'),
                            message.retentionMode,
                        );
                        break;
                    }
                    case 'syncNow':
                        data = await service.syncNow(asOptionalString(message.passphrase));
                        break;
                    case 'resolveConflict': {
                        if (!isCloudConflictResolutionStrategy(message.strategy)) {
                            throw new FluentReadCloudError('INVALID_INPUT', '无效的冲突处理策略。');
                        }
                        data = await service.resolveConflict(
                            message.strategy,
                            asOptionalString(message.passphrase),
                        );
                        break;
                    }
                    case 'rotatePassphrase': {
                        if (message.retentionMode !== undefined && !isCloudKeyRetentionMode(message.retentionMode)) {
                            throw new FluentReadCloudError('INVALID_INPUT', '密钥留存策略无效。');
                        }
                        data = await service.rotatePassphrase(
                            asRequiredString(message.currentPassphrase, '请提供当前加密密钥。'),
                            asRequiredString(message.newPassphrase, '请提供新的加密密钥。'),
                            message.retentionMode,
                        );
                        break;
                    }
                    case 'resetVault':
                        data = await service.resetVault(
                            asRequiredString(message.confirmText, '请输入确认口令。'),
                            asRequiredString(message.otpCode, '请提供 6 位验证码。'),
                        );
                        break;
                    case 'deleteAccount':
                        data = await service.deleteAccount(
                            asRequiredString(message.confirmText, '请输入确认口令。'),
                            asRequiredString(message.otpCode, '请提供 6 位验证码。'),
                        );
                        break;
                    case 'lockDevice':
                        data = await service.lockDevice();
                        break;
                    case 'updatePreferences': {
                        if (!isRecord(message.preferences)) {
                            throw new FluentReadCloudError('INVALID_INPUT', '同步偏好参数无效。');
                        }
                        data = await service.updatePreferences(message.preferences as CloudSyncPreferencesPatch);
                        break;
                    }
                    default:
                        return {
                            success: false,
                            code: 'INVALID_INPUT',
                            error: '无效的 FluentRead 云同步操作。',
                        };
                }
                return {success: true, data};
            } catch (error) {
                if (error instanceof FluentReadCloudError) {
                    return {
                        success: false,
                        code: error.code,
                        error: error.message,
                        ...(error.details ? {details: error.details} : {}),
                    };
                }
                return {
                    success: false,
                    code: 'SERVER_ERROR',
                    error: 'FluentRead 云同步操作未完成，请检查网络或稍后重试。',
                };
            }
        },
    };
}
