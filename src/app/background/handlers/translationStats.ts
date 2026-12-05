/**
 * @file src/app/background/handlers/translationStats.ts
 * 文件职责：为设置页提供类型化的翻译统计快照、请求记录分页与清除统计后台消息处理器。
 * 主要内容：委托 src/services/stats/protocol 校验 query/list/reset 动作与筛选分页参数，仅允许扩展设置页访问，并把仓库结果或存储错误转换为可传输响应。
 * 模块边界：本文件不直接访问 IndexedDB、不采集翻译请求，也不格式化界面文案；仓库由后台组合根注入。
 */

import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {
    parseTranslationStatsFilter,
    parseTranslationStatsRequestQuery,
    TRANSLATION_STATS_MESSAGE_TYPE,
    type TranslationStatsMessage,
    type TranslationStatsRepositoryContract,
    type TranslationStatsResponse,
} from '@/src/services/stats/protocol';
import type {ConfigPersistenceContext} from './configPersistence';

export {
    parseTranslationStatsFilter,
    parseTranslationStatsRequestQuery,
    TRANSLATION_STATS_MESSAGE_TYPE,
    type TranslationStatsMessage,
    type TranslationStatsRepositoryContract,
    type TranslationStatsResponse,
};

function errorMessage(error: unknown): string {
    return error instanceof Error && error.message.trim()
        ? error.message
        : '翻译统计暂时不可用';
}

export function createTranslationStatsHandler(
    repository: TranslationStatsRepositoryContract,
    isOptionsUrl: (url: string) => boolean,
): BackgroundMessageHandler<ConfigPersistenceContext, TranslationStatsMessage, TranslationStatsResponse> {
    return {
        type: TRANSLATION_STATS_MESSAGE_TYPE,
        async handle(message, context) {
            try {
                const senderUrl = typeof context.sender?.url === 'string' ? context.sender.url : '';
                if (!isOptionsUrl(senderUrl)) throw new Error('当前上下文无权访问翻译统计');
                if (message.action === 'query') {
                    return {success: true, data: await repository.getDashboard(parseTranslationStatsFilter(message.filter))};
                }
                if (message.action === 'list') {
                    return {success: true, data: await repository.getRequestLog(parseTranslationStatsRequestQuery(message.query))};
                }
                if (message.action === 'reset') {
                    await repository.clear();
                    return {success: true, data: {cleared: true}};
                }
                return {success: false, error: '不支持的翻译统计操作'};
            } catch (error) {
                return {success: false, error: errorMessage(error)};
            }
        },
    };
}
