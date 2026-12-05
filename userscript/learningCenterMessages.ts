/**
 * @file userscript/learningCenterMessages.ts
 * 文件职责：为 userscript 单文件构建提供精简版学习中心静态文案，仅内嵌简体中文与英文，避免六种非默认语言 JSON 膨胀脚本体积。
 * 主要内容：导出与 src/core/i18n/messages/learningCenter.ts 相同的类型与读取函数（getLearningCenterMessages / getLearningCenterMessage），中文系语言返回简体中文，其余语言回退英文。
 * 模块边界：仅由 userscript/vite.config.ts 在构建期通过别名替换，不影响浏览器扩展的八语言完整支持，不访问存储或网络。
 */
import {normalizeUiLanguage} from '@/src/core/i18n/language';
import type {UiLanguage} from '@/src/core/i18n/types';
import chinese from '@/src/core/i18n/messages/learning-center/zh-CN.json';
import english from '@/src/core/i18n/messages/learning-center/en-US.json';

export type LearningCenterMessageKey = keyof typeof chinese;
export type LearningCenterCatalog = Readonly<Record<LearningCenterMessageKey, string>>;

export const learningCenterChineseMessages: LearningCenterCatalog = chinese;

export const learningCenterMessages: Readonly<Record<UiLanguage, LearningCenterCatalog>> = {
    'zh-CN': chinese,
    'zh-TW': chinese,
    'en-US': english,
    'ja-JP': english,
    'ko-KR': english,
    'fr-FR': english,
    'ru-RU': english,
    'es-ES': english,
};

export function getLearningCenterMessages(locale: unknown): LearningCenterCatalog {
    return learningCenterMessages[normalizeUiLanguage(locale)];
}

export function getLearningCenterMessage(
    locale: unknown,
    key: LearningCenterMessageKey,
    values?: Readonly<Record<string, string | number>>,
): string {
    const template = getLearningCenterMessages(locale)[key];
    if (!values) return template;
    return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match,
    );
}
