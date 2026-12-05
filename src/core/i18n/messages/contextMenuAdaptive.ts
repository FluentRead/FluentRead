/**
 * @file src/core/i18n/messages/contextMenuAdaptive.ts
 * 文件职责：提供右键菜单动态状态文案（翻译中停止、在阅读器中翻译 PDF）在八种界面语言下的模块化静态目录。
 * 主要内容：聚合 context-menu-adaptive 目录下的简体中文与其余七语 JSON 文案资源，分别导出中文常量与按 UiLanguage 索引的只读映射对象。
 * 模块边界：仅封装静态界面文案常量，不访问浏览器 contextMenus API、不读取或持久化用户配置，也不包含动态资源加载逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './context-menu-adaptive/zh-CN.json';
import traditionalChinese from './context-menu-adaptive/zh-TW.json';
import english from './context-menu-adaptive/en-US.json';
import japanese from './context-menu-adaptive/ja-JP.json';
import korean from './context-menu-adaptive/ko-KR.json';
import french from './context-menu-adaptive/fr-FR.json';
import russian from './context-menu-adaptive/ru-RU.json';
import spanish from './context-menu-adaptive/es-ES.json';

export type ContextMenuAdaptiveMessageKey = keyof typeof chinese;
export const contextMenuAdaptiveChineseMessages: Readonly<Record<ContextMenuAdaptiveMessageKey, string>> = chinese;
export const contextMenuAdaptiveMessages: Readonly<Record<UiLanguage, Readonly<Record<ContextMenuAdaptiveMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
