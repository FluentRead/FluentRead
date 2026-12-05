/**
 * @file src/core/i18n/messages/safariPermissions.ts
 * 文件职责：为 Safari 网站与翻译接口域名授权引导界面提供八语言模块化静态文案出口。
 * 主要内容：聚合 safari-permissions 目录下八种界面语言的 JSON 资源，导出默认简体中文常量及强类型键集合约束的全语言查找表，供 Popup 站点访问引导与服务配置页接口授权提示消费。
 * 模块边界：纯静态多语言文案封装，不读取浏览器权限或用户配置，不发起网络请求也不挂载界面。
 */
import type {UiLanguage} from '../types';
import chinese from './safari-permissions/zh-CN.json';
import traditionalChinese from './safari-permissions/zh-TW.json';
import english from './safari-permissions/en-US.json';
import japanese from './safari-permissions/ja-JP.json';
import korean from './safari-permissions/ko-KR.json';
import french from './safari-permissions/fr-FR.json';
import russian from './safari-permissions/ru-RU.json';
import spanish from './safari-permissions/es-ES.json';

export type SafariPermissionsMessageKey = keyof typeof chinese;

export const safariPermissionsChineseMessages: Readonly<Record<SafariPermissionsMessageKey, string>> = chinese;
export const safariPermissionsMessages: Readonly<Record<UiLanguage, Readonly<Record<SafariPermissionsMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
