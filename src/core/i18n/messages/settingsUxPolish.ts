/**
 * @file src/core/i18n/messages/settingsUxPolish.ts
 * 文件职责：提供设置中心交互体验升级（已修改项概览与安全重置、配置密钥后 AI 功能快捷分配、高频搜索锚点）的八语言静态文案目录。
 * 主要内容：聚合 settings-ux-polish 目录下 zh-CN、zh-TW、en-US、ja-JP、ko-KR、fr-FR、ru-RU、es-ES 八份 JSON 资源，并导出类型受约束的只读语言映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态、网络请求、浏览器 API 或配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './settings-ux-polish/zh-CN.json';
import traditionalChinese from './settings-ux-polish/zh-TW.json';
import english from './settings-ux-polish/en-US.json';
import japanese from './settings-ux-polish/ja-JP.json';
import korean from './settings-ux-polish/ko-KR.json';
import french from './settings-ux-polish/fr-FR.json';
import russian from './settings-ux-polish/ru-RU.json';
import spanish from './settings-ux-polish/es-ES.json';

export type SettingsUxPolishMessageKey = keyof typeof chinese;
export const settingsUxPolishChineseMessages = chinese;
export const settingsUxPolishMessages: Readonly<Record<UiLanguage, Readonly<Record<SettingsUxPolishMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
