/**
 * @file src/core/i18n/messages/interfaceSkinRandom.ts
 * 文件职责：提供界面皮肤随机切换模式（固定皮肤、每日随机、每次随机）在八种界面语言下的模块化静态文案与差异预览旧文案映射。
 * 主要内容：聚合 interface-skin-random 目录下的八语 JSON 资源，导出简体中文常量、按 UiLanguage 索引的语义键映射与非简体中文的 legacy 差异标签映射。
 * 模块边界：仅封装静态界面文案常量，不读取用户配置、不执行皮肤随机算法，也不包含动态资源加载逻辑。
 */

import type {UiLanguage} from '../types';
import chinese from './interface-skin-random/zh-CN.json';
import traditionalChinese from './interface-skin-random/zh-TW.json';
import english from './interface-skin-random/en-US.json';
import japanese from './interface-skin-random/ja-JP.json';
import korean from './interface-skin-random/ko-KR.json';
import french from './interface-skin-random/fr-FR.json';
import russian from './interface-skin-random/ru-RU.json';
import spanish from './interface-skin-random/es-ES.json';

export const interfaceSkinRandomChineseMessages = chinese.messages;

export const interfaceSkinRandomMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese.messages,
    'zh-TW': traditionalChinese.messages,
    'en-US': english.messages,
    'ja-JP': japanese.messages,
    'ko-KR': korean.messages,
    'fr-FR': french.messages,
    'ru-RU': russian.messages,
    'es-ES': spanish.messages,
};

export const interfaceSkinRandomLegacyText: Readonly<Record<Exclude<UiLanguage, 'zh-CN'>, Readonly<Record<string, string>>>> = {
    'zh-TW': traditionalChinese.legacy,
    'en-US': english.legacy,
    'ja-JP': japanese.legacy,
    'ko-KR': korean.legacy,
    'fr-FR': french.legacy,
    'ru-RU': russian.legacy,
    'es-ES': spanish.legacy,
};
