/**
 * @file src/core/i18n/messages/inputWriting.ts
 * 文件职责：提供“输入与写作”（输入框翻译与写作助手）设置界面、页内提示条、写作面板及快捷键冲突提示的八语言模块化静态目录。
 * 主要内容：聚合 input-writing 目录下的简体中文与其余七语 JSON 文案资源，分别导出中文常量与按 UiLanguage 索引的只读映射对象。
 * 模块边界：仅封装静态界面文案常量，不访问浏览器 API、不读取或持久化用户配置，也不包含动态资源加载逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './input-writing/zh-CN.json';
import traditionalChinese from './input-writing/zh-TW.json';
import english from './input-writing/en-US.json';
import japanese from './input-writing/ja-JP.json';
import korean from './input-writing/ko-KR.json';
import french from './input-writing/fr-FR.json';
import russian from './input-writing/ru-RU.json';
import spanish from './input-writing/es-ES.json';

export const inputWritingChineseMessages = chinese;
export const inputWritingMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
