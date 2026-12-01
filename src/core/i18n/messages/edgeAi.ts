/**
 * @file src/core/i18n/messages/edgeAi.ts
 * 文件职责：为统一端侧 AI 资源中心提供八语言模块化界面文案出口，区分默认简体中文独立常量与全语言查找表。
 * 主要内容：聚合 edge-ai 目录下八种语言的 JSON 资源，导出 edgeAiChineseMessages 供默认中文主包按需静态引用，以及 edgeAiMessages 供多语言目录与 Userscript 全集使用。
 * 模块边界：本文件为纯静态多语言文案封装，不读取用户配置、不访问存储、不发起网络请求也不挂载界面。
 */

import type {UiLanguage} from '../types';
import chinese from './edge-ai/zh-CN.json';
import traditionalChinese from './edge-ai/zh-TW.json';
import english from './edge-ai/en-US.json';
import japanese from './edge-ai/ja-JP.json';
import korean from './edge-ai/ko-KR.json';
import french from './edge-ai/fr-FR.json';
import russian from './edge-ai/ru-RU.json';
import spanish from './edge-ai/es-ES.json';

export const edgeAiChineseMessages = chinese;
export const edgeAiMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
