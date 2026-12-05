/**
 * @file src/app/background/handlers/modelUsage.ts
 * 文件职责：为设置页提供类型化的模型用量聚合、请求日志、v1 兼容导入导出与独立重置后台消息处理器。
 * 主要内容：委托 src/services/stats/protocol 校验 query/list/export/import/reset 动作与筛选分页参数，仅允许扩展设置页访问，并把仓库结果或存储错误转换为可传输响应。
 * 模块边界：本文件不直接访问 IndexedDB、不记录 provider 请求，也不处理图表渲染；仓库由后台组合根注入。
 */

import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {
    MODEL_USAGE_MESSAGE_TYPE,
    parseModelUsageFilter,
    parseModelUsageRequestFilter,
    parseModelUsageRequestQuery,
    type ModelUsageExportMessage,
    type ModelUsageImportMessage,
    type ModelUsageListMessage,
    type ModelUsageMessage,
    type ModelUsageQueryMessage,
    type ModelUsageRepositoryContract,
    type ModelUsageResetMessage,
    type ModelUsageResponse,
} from '@/src/services/stats/protocol';
import type {ConfigPersistenceContext} from './configPersistence';

export {
    MODEL_USAGE_MESSAGE_TYPE,
    parseModelUsageFilter,
    parseModelUsageRequestFilter,
    parseModelUsageRequestQuery,
    type ModelUsageExportMessage,
    type ModelUsageImportMessage,
    type ModelUsageListMessage,
    type ModelUsageMessage,
    type ModelUsageQueryMessage,
    type ModelUsageRepositoryContract,
    type ModelUsageResetMessage,
    type ModelUsageResponse,
};

function errorMessage(error: unknown): string {
    return error instanceof Error && error.message.trim()
        ? error.message
        : '模型用量统计暂时不可用';
}

export function createModelUsageHandler(
    repository: ModelUsageRepositoryContract,
    isOptionsUrl: (url: string) => boolean,
): BackgroundMessageHandler<ConfigPersistenceContext, ModelUsageMessage, ModelUsageResponse> {
    return {
        type: MODEL_USAGE_MESSAGE_TYPE,
        async handle(message, context) {
            try {
                const senderUrl = typeof context.sender?.url === 'string' ? context.sender.url : '';
                if (!isOptionsUrl(senderUrl)) {
                    throw new Error('当前上下文无权访问模型用量数据');
                }
                if (message.action === 'query') {
                    return {success: true, data: await repository.getDashboard(parseModelUsageFilter(message.filter))};
                }
                if (message.action === 'list') {
                    return {success: true, data: await repository.getRequestLog(parseModelUsageRequestQuery(message.query))};
                }
                if (message.action === 'export') {
                    return {success: true, data: await repository.exportData()};
                }
                if (message.action === 'import') {
                    return {success: true, data: await repository.importData(message.document)};
                }
                if (message.action === 'reset') {
                    await repository.clear();
                    return {success: true, data: {cleared: true}};
                }
                return {success: false, error: '不支持的模型用量操作'};
            } catch (error) {
                return {success: false, error: errorMessage(error)};
            }
        },
    };
}
