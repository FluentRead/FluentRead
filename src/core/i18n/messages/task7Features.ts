/**
 * @file src/core/i18n/messages/task7Features.ts
 * 文件职责：聚合全局命令面板与繁體中文界面选项在八种界面语言下的模块化 JSON 文案与旧文案兼容映射。
 * 主要内容：从 task7-features/*.json 导入八套语言目录，导出 task7ChineseMessages、Task7MessageKey、task7Messages 与 task7LegacyText；zh-CN 总目录直接引用 task7-features/zh-CN.json，避免七种非简体中文文案泄漏进扩展页面共享的 zh-cn-catalog，场景预设文案已拆分至独立模块化目录 scenarioPresets。
 * 模块边界：本文件仅聚合静态界面文案 JSON，不读取配置、不加载资源包、不依赖 Vue 或浏览器 API。
 */
import type {RegisteredUiLanguage, UiLanguage} from '../types';
import chinese from './task7-features/zh-CN.json';
import traditionalChinese from './task7-features/zh-TW.json';
import english from './task7-features/en-US.json';
import japanese from './task7-features/ja-JP.json';
import korean from './task7-features/ko-KR.json';
import french from './task7-features/fr-FR.json';
import russian from './task7-features/ru-RU.json';
import spanish from './task7-features/es-ES.json';

export const task7ChineseMessages = chinese;
export type Task7MessageKey = keyof typeof task7ChineseMessages;

export const task7Messages: Readonly<Record<UiLanguage, Readonly<Record<Task7MessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};

export type Task7LegacyTextKey = '全局命令面板' | '全局命令面板快捷键' | '全局命令面板自定义快捷键';

export const task7LegacyText: Readonly<Record<RegisteredUiLanguage, Readonly<Record<Task7LegacyTextKey, string>>>> = {
    'zh-TW': {
        '全局命令面板': traditionalChinese['commandPalette.title'],
        '全局命令面板快捷键': traditionalChinese['commandPalette.settings.hotkey'],
        '全局命令面板自定义快捷键': traditionalChinese['commandPalette.settings.customHotkey'],
    },
    'en-US': {
        '全局命令面板': english['commandPalette.title'],
        '全局命令面板快捷键': english['commandPalette.settings.hotkey'],
        '全局命令面板自定义快捷键': english['commandPalette.settings.customHotkey'],
    },
    'ja-JP': {
        '全局命令面板': japanese['commandPalette.title'],
        '全局命令面板快捷键': japanese['commandPalette.settings.hotkey'],
        '全局命令面板自定义快捷键': japanese['commandPalette.settings.customHotkey'],
    },
    'ko-KR': {
        '全局命令面板': korean['commandPalette.title'],
        '全局命令面板快捷键': korean['commandPalette.settings.hotkey'],
        '全局命令面板自定义快捷键': korean['commandPalette.settings.customHotkey'],
    },
    'fr-FR': {
        '全局命令面板': french['commandPalette.title'],
        '全局命令面板快捷键': french['commandPalette.settings.hotkey'],
        '全局命令面板自定义快捷键': french['commandPalette.settings.customHotkey'],
    },
    'ru-RU': {
        '全局命令面板': russian['commandPalette.title'],
        '全局命令面板快捷键': russian['commandPalette.settings.hotkey'],
        '全局命令面板自定义快捷键': russian['commandPalette.settings.customHotkey'],
    },
    'es-ES': {
        '全局命令面板': spanish['commandPalette.title'],
        '全局命令面板快捷键': spanish['commandPalette.settings.hotkey'],
        '全局命令面板自定义快捷键': spanish['commandPalette.settings.customHotkey'],
    },
};
