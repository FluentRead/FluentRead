/**
 * @file src/core/i18n/messages/localFirstFeatures.ts
 * 文件职责：聚合本地优先方向三套模块化八语言界面文案目录（轻量离线翻译、本地写作预检、本地算力伴侣），供八语总目录单入口挂载。
 * 主要内容：合并 bergamotTranslation、writingPrecheck 与 localCompanion 三套只读文案映射，导出简体中文汇总表与八语统一汇总表。
 * 模块边界：纯静态界面文案聚合封装，不新增内联文案键、不包含运行时逻辑、浏览器 API 或配置持久化。
 */
import type {UiLanguage} from '../types';
import {bergamotTranslationChineseMessages, bergamotTranslationMessages} from './bergamotTranslation';
import {writingPrecheckChineseMessages, writingPrecheckMessages} from './writingPrecheck';
import {localCompanionChineseMessages, localCompanionMessages} from './localCompanion';

export const localFirstFeaturesChineseMessages = {
    ...bergamotTranslationChineseMessages,
    ...writingPrecheckChineseMessages,
    ...localCompanionChineseMessages,
} as const;

export type LocalFirstFeaturesMessageKey = keyof typeof localFirstFeaturesChineseMessages;

export const localFirstFeaturesMessages: Readonly<Record<UiLanguage, Readonly<Record<LocalFirstFeaturesMessageKey, string>>>> = {
    'zh-CN': localFirstFeaturesChineseMessages,
    'zh-TW': {
        ...bergamotTranslationMessages['zh-TW'],
        ...writingPrecheckMessages['zh-TW'],
        ...localCompanionMessages['zh-TW'],
    },
    'en-US': {
        ...bergamotTranslationMessages['en-US'],
        ...writingPrecheckMessages['en-US'],
        ...localCompanionMessages['en-US'],
    },
    'ja-JP': {
        ...bergamotTranslationMessages['ja-JP'],
        ...writingPrecheckMessages['ja-JP'],
        ...localCompanionMessages['ja-JP'],
    },
    'ko-KR': {
        ...bergamotTranslationMessages['ko-KR'],
        ...writingPrecheckMessages['ko-KR'],
        ...localCompanionMessages['ko-KR'],
    },
    'fr-FR': {
        ...bergamotTranslationMessages['fr-FR'],
        ...writingPrecheckMessages['fr-FR'],
        ...localCompanionMessages['fr-FR'],
    },
    'ru-RU': {
        ...bergamotTranslationMessages['ru-RU'],
        ...writingPrecheckMessages['ru-RU'],
        ...localCompanionMessages['ru-RU'],
    },
    'es-ES': {
        ...bergamotTranslationMessages['es-ES'],
        ...writingPrecheckMessages['es-ES'],
        ...localCompanionMessages['es-ES'],
    },
};
