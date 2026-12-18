/**
 * @file src/app/background/handlers/modelCatalog.ts
 * 文件职责：为设置页的“刷新模型列表”与连接检查后的目录发现提供后台消息适配器，形成明确、可序列化的安全契约。
 * 主要内容：定义 fetchProviderModels 消息与成功/不支持/失败响应，校验服务标识、可选 Key 序号与配置修订号，调用注入的目录拉取能力，并在失败时统一转换为安全脱敏诊断而不透传原始上游详情。
 * 模块边界：本文件不发起网络请求、不读取凭据、不修改配置或识别供应商协议；实际目录查询由 providers 层注入，message runtime 负责注册。
 */
import {FETCH_PROVIDER_MODELS_MESSAGE} from '@/src/core/config/constants';
import {diagnoseFailure, getDiagnosticText, type Diagnostic} from '@/src/services/diagnostics';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

export const FETCH_PROVIDER_MODELS_MESSAGE_TYPE = FETCH_PROVIDER_MODELS_MESSAGE;

export interface FetchProviderModelsMessage {
    type: typeof FETCH_PROVIDER_MODELS_MESSAGE_TYPE;
    service?: unknown;
    keyIndex?: unknown;
    keyRevision?: unknown;
}

export type FetchProviderModelsResponse =
    | {success: true; supported: boolean; models: string[]; durationMs: number}
    | {success: false; supported: true; error: string; diagnostic: Diagnostic};

export interface ModelCatalogContext {
    sender?: {
        id?: string;
        url?: string;
    };
}

export interface ModelCatalogDependencies {
    readonly ready: Promise<void>;
    readonly isSettingsSender?: (sender: ModelCatalogContext['sender']) => boolean;
    readonly fetchModels: (
        service: string,
        keyIndex?: number,
        keyRevision?: string,
    ) => Promise<{supported: boolean; models: string[]; durationMs: number}>;
    readonly formatError: (service: string, error: unknown) => string;
}

function parseService(value: unknown): string {
    if (typeof value === 'string' && value.trim()) return value.trim();
    throw new TypeError('模型目录 service 必须是非空字符串');
}

/** 创建供应商模型目录刷新 handler；失败时返回统一安全诊断，绝不暴露上游原始错误细节。 */
export function createModelCatalogHandler(
    dependencies: ModelCatalogDependencies,
): BackgroundMessageHandler<ModelCatalogContext | undefined, FetchProviderModelsMessage, FetchProviderModelsResponse> {
    return {
        type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE,
        async handle(message, context) {
            let service = '';
            let stage: 'input' | 'configuration' | 'provider' = 'input';
            try {
                if (dependencies.isSettingsSender && !dependencies.isSettingsSender(context?.sender)) {
                    throw new Error('模型目录查询仅可从设置页执行');
                }
                service = parseService(message.service);
                if (message.keyIndex !== undefined && (
                    typeof message.keyIndex !== 'number' || !Number.isSafeInteger(message.keyIndex) || message.keyIndex < 0
                )) throw new TypeError('模型目录 Key 序号无效');
                if (message.keyRevision !== undefined && (
                    typeof message.keyRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(message.keyRevision)
                )) throw new TypeError('模型目录配置版本无效');
                stage = 'configuration';
                await dependencies.ready;
                stage = 'provider';

                const result = await dependencies.fetchModels(
                    service,
                    message.keyIndex as number | undefined,
                    message.keyRevision as string | undefined,
                );
                return {success: true, ...result};
            } catch (error) {
                let diagnostic = diagnoseFailure(error, stage === 'input'
                    ? {reason: 'configuration'}
                    : stage === 'configuration' ? {reason: 'configuration-save'} : {});
                if (stage === 'provider' && diagnostic.code === 'unknown') {
                    try { diagnostic = diagnoseFailure(dependencies.formatError(service, error)); } catch { /* 分类失败仍返回固定的 unknown 文案。 */ }
                }
                return {success: false, supported: true, error: getDiagnosticText(diagnostic).title, diagnostic};
            }
        },
    };
}
