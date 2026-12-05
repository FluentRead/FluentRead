/**
 * @file src/core/i18n/messages/translationStats.ts
 * 文件职责：封装翻译统计面板的八语言模块化 JSON 界面文案，提供强类型导出供各语言目录按需引用。
 * 主要内容：从 translation-stats 目录静态导入简繁中文、英、日、韩、法、俄、西八份 JSON 资源，保留既有按语言命名导出并额外提供 UiLanguage 只读映射表。
 * 模块边界：仅封装静态翻译统计界面文案与错误分类标签，不读取用户配置、不访问浏览器 API，也不包含统计计算或格式化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './translation-stats/zh-CN.json';
import traditionalChinese from './translation-stats/zh-TW.json';
import english from './translation-stats/en-US.json';
import japanese from './translation-stats/ja-JP.json';
import korean from './translation-stats/ko-KR.json';
import french from './translation-stats/fr-FR.json';
import russian from './translation-stats/ru-RU.json';
import spanish from './translation-stats/es-ES.json';

export type TranslationStatsMessageKey = keyof typeof chinese;
export const translationStatsChineseMessages: Readonly<Record<TranslationStatsMessageKey, string>> = chinese;
export const translationStatsTraditionalChineseMessages: Readonly<Record<TranslationStatsMessageKey, string>> = traditionalChinese;
export const translationStatsEnglishMessages: Readonly<Record<TranslationStatsMessageKey, string>> = english;
export const translationStatsJapaneseMessages: Readonly<Record<TranslationStatsMessageKey, string>> = japanese;
export const translationStatsKoreanMessages: Readonly<Record<TranslationStatsMessageKey, string>> = korean;
export const translationStatsFrenchMessages: Readonly<Record<TranslationStatsMessageKey, string>> = french;
export const translationStatsRussianMessages: Readonly<Record<TranslationStatsMessageKey, string>> = russian;
export const translationStatsSpanishMessages: Readonly<Record<TranslationStatsMessageKey, string>> = spanish;

export const translationStatsMessages: Readonly<Record<UiLanguage, Readonly<Record<TranslationStatsMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
