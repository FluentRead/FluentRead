/**
 * @file src/core/i18n/messages/runtime-feedback.ts
 * 文件职责：以轻量类型门面集中暴露后台、Offscreen、翻译服务与各业务模块运行期反馈的七语静态 JSON 译文，确保非简体中文界面不再回显原始中文错误提示。
 * 主要内容：导入 `./runtime-feedback/*.json` 各语言精确映射，提供按语言展开词典的 `createRuntimeFeedbackLegacyText` 以及供审计校验使用的 `runtimeFeedbackRows` 七列元组视图。
 * 模块边界：只提供纯静态数据组装，不读取用户配置、不访问浏览器环境或网络接口；协议字段校验、开发日志、模型提示词及参数化模板（由 runtime-feedback-patterns.ts 维护）均不在本模块职责内。
 */
import type {RegisteredUiLanguage} from '../types';
import zhTW from './runtime-feedback/zh-TW.json';
import enUS from './runtime-feedback/en-US.json';
import jaJP from './runtime-feedback/ja-JP.json';
import koKR from './runtime-feedback/ko-KR.json';
import frFR from './runtime-feedback/fr-FR.json';
import ruRU from './runtime-feedback/ru-RU.json';
import esES from './runtime-feedback/es-ES.json';

/** 中文原文，随后依次为 English、日本語、한국어、Français、Русский、Español。 */
type RuntimeFeedbackRow = readonly [source: string, enUS: string, jaJP: string, koKR: string, frFR: string, ruRU: string, esES: string];

const enUSMap: Readonly<Record<string, string>> = enUS;
const jaJPMap: Readonly<Record<string, string>> = jaJP;
const koKRMap: Readonly<Record<string, string>> = koKR;
const frFRMap: Readonly<Record<string, string>> = frFR;
const ruRUMap: Readonly<Record<string, string>> = ruRU;
const esESMap: Readonly<Record<string, string>> = esES;

const RUNTIME_FEEDBACK_BY_LANGUAGE: Readonly<Record<RegisteredUiLanguage, Readonly<Record<string, string>>>> = {
    'zh-TW': zhTW,
    'en-US': enUSMap,
    'ja-JP': jaJPMap,
    'ko-KR': koKRMap,
    'fr-FR': frFRMap,
    'ru-RU': ruRUMap,
    'es-ES': esESMap,
};

export const runtimeFeedbackRows: readonly RuntimeFeedbackRow[] = Object.keys(enUSMap).map((source): RuntimeFeedbackRow => [
    source,
    enUSMap[source],
    jaJPMap[source],
    koKRMap[source],
    frFRMap[source],
    ruRUMap[source],
    esESMap[source],
]);

/** 按界面语言展开运行期反馈词典，由各语言目录合并进 legacyText。 */
export function createRuntimeFeedbackLegacyText(language: RegisteredUiLanguage): Readonly<Record<string, string>> {
    return RUNTIME_FEEDBACK_BY_LANGUAGE[language];
}
