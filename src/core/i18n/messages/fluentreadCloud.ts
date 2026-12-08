/**
 * @file src/core/i18n/messages/fluentreadCloud.ts
 * 文件职责：提供 FluentRead 零知识端到端加密云备份与多设备同步界面的八语言静态文案目录及强类型格式化入口。
 * 主要内容：聚合 fluentread-cloud 目录下八种语言的 JSON 资源，导出强类型键集合、按语言只读映射与支持占位符插值的独立文案解析函数。
 * 模块边界：仅封装静态界面文案与纯字符串插值逻辑，不触碰单体语言主表，不访问浏览器存储、网络请求或 Vue 运行时状态。
 */
import type {TranslationParams, UiLanguage} from '../types';
import chinese from './fluentread-cloud/zh-CN.json';
import traditionalChinese from './fluentread-cloud/zh-TW.json';
import english from './fluentread-cloud/en-US.json';
import japanese from './fluentread-cloud/ja-JP.json';
import korean from './fluentread-cloud/ko-KR.json';
import french from './fluentread-cloud/fr-FR.json';
import russian from './fluentread-cloud/ru-RU.json';
import spanish from './fluentread-cloud/es-ES.json';

export type FluentReadCloudMessageKey = keyof typeof chinese;
export type FluentReadCloudCatalog = Readonly<Record<FluentReadCloudMessageKey, string>>;

export const fluentReadCloudChineseMessages: FluentReadCloudCatalog = chinese;

export const fluentReadCloudMessages: Readonly<Record<UiLanguage, FluentReadCloudCatalog>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};

/** 按指定界面语言解析 FluentRead 云同步文案并替换具名占位符，缺失时安全回退简体中文。 */
export function formatFluentReadCloudMessage(
    key: FluentReadCloudMessageKey,
    language: UiLanguage,
    params?: TranslationParams,
): string {
    const catalog = fluentReadCloudMessages[language] ?? fluentReadCloudChineseMessages;
    const template = catalog[key];
    if (!params || !template.includes('{')) return template;
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (placeholder, name: string) => {
        const value = Object.hasOwn(params, name) ? params[name] : undefined;
        return value === undefined || value === null ? placeholder : String(value);
    });
}
