/**
 * @file src/core/i18n/messages/popupUxPolish.ts
 * 文件职责：提供 Popup 与首次引导体验优化（popup-ux-polish）模块的八语言静态界面文案目录。
 * 主要内容：统一维护 popup-ux-polish 目录下的简体中文、繁体中文与六语 JSON 文案资源，涵盖一键开启、语言互换、服务去配置、命令面板入口、引导快捷键提示及缓存清理原位状态文案。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './popup-ux-polish/zh-CN.json';
import traditionalChinese from './popup-ux-polish/zh-TW.json';
import english from './popup-ux-polish/en-US.json';
import japanese from './popup-ux-polish/ja-JP.json';
import korean from './popup-ux-polish/ko-KR.json';
import french from './popup-ux-polish/fr-FR.json';
import russian from './popup-ux-polish/ru-RU.json';
import spanish from './popup-ux-polish/es-ES.json';

export type PopupUxPolishMessageKey = keyof typeof chinese;
export const popupUxPolishChineseMessages = chinese;
export const popupUxPolishMessages: Readonly<Record<UiLanguage, Readonly<Record<PopupUxPolishMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
