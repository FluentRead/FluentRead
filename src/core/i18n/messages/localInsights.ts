/**
 * @file src/core/i18n/messages/localInsights.ts
 * 文件职责：聚合本机洞察模块（翻译概览与模型用量）的八语言静态文案，供各主语言目录单点挂载而无需膨胀单体索引文件。
 * 主要内容：合并 translationStats 与 modelUsage 的八语言强类型消息映射，导出中文默认目录与按 UiLanguage 索引的只读汇总表。
 * 模块边界：仅做静态界面文案聚合，不包含业务逻辑、存储读写或浏览器 API 调用。
 */
import type {UiLanguage} from '../types';
import {translationStatsChineseMessages, translationStatsMessages, type TranslationStatsMessageKey} from './translationStats';
import {modelUsageChineseMessages, modelUsageMessages, type ModelUsageMessageKey} from './modelUsage';

export type LocalInsightsMessageKey = TranslationStatsMessageKey | ModelUsageMessageKey;
export const localInsightsChineseMessages: Readonly<Record<LocalInsightsMessageKey, string>> = {
    ...translationStatsChineseMessages,
    ...modelUsageChineseMessages,
};
export const localInsightsMessages: Readonly<Record<UiLanguage, Readonly<Record<LocalInsightsMessageKey, string>>>> = {
    'zh-CN': localInsightsChineseMessages,
    'zh-TW': {...translationStatsMessages['zh-TW'], ...modelUsageMessages['zh-TW']},
    'en-US': {...translationStatsMessages['en-US'], ...modelUsageMessages['en-US']},
    'ja-JP': {...translationStatsMessages['ja-JP'], ...modelUsageMessages['ja-JP']},
    'ko-KR': {...translationStatsMessages['ko-KR'], ...modelUsageMessages['ko-KR']},
    'fr-FR': {...translationStatsMessages['fr-FR'], ...modelUsageMessages['fr-FR']},
    'ru-RU': {...translationStatsMessages['ru-RU'], ...modelUsageMessages['ru-RU']},
    'es-ES': {...translationStatsMessages['es-ES'], ...modelUsageMessages['es-ES']},
};
