/**
 * @file src/core/i18n/messages/wholePageTranslate.ts
 * 文件职责：提供「极简整页翻译（Google Translate 风格）」设置项、顶部轻量翻译条、全局命令面板及快捷键冲突提示在八种界面语言下的模块化静态文案目录。
 * 主要内容：聚合 whole-page-translate 目录下的简体中文、繁体中文、英文、日文、韩文、法文、俄文与西班牙文 JSON 资源，导出强类型键集合 WholePageTranslateMessageKey、简体中文基础目录 wholePageTranslateChineseMessages 与按 UiLanguage 索引的只读多语映射 wholePageTranslateMessages。
 * 模块边界：仅封装静态界面文案常量与类型，不读取配置存储、不注册内容脚本监听器，也不包含动态语言包网络加载逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './whole-page-translate/zh-CN.json';
import traditionalChinese from './whole-page-translate/zh-TW.json';
import english from './whole-page-translate/en-US.json';
import japanese from './whole-page-translate/ja-JP.json';
import korean from './whole-page-translate/ko-KR.json';
import french from './whole-page-translate/fr-FR.json';
import russian from './whole-page-translate/ru-RU.json';
import spanish from './whole-page-translate/es-ES.json';

export type WholePageTranslateMessageKey = keyof typeof chinese;
export const wholePageTranslateChineseMessages: Readonly<Record<WholePageTranslateMessageKey, string>> = chinese;
export const wholePageTranslateMessages: Readonly<Record<UiLanguage, Readonly<Record<WholePageTranslateMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
