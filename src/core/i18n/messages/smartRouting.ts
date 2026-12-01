/**
 * @file src/core/i18n/messages/smartRouting.ts
 * 文件职责：为智能分级路由设置界面提供八语言模块化界面文案出口，区分默认简体中文独立常量与全语言查找表。
 * 主要内容：聚合 smart-routing 目录下八种语言的 JSON 资源，导出 smartRoutingChineseMessages 供默认中文主包独立裁剪引用，以及 smartRoutingMessages 供非简体中文语言包按需加载。
 * 模块边界：本文件为纯静态多语言文案封装，不读取用户配置、不计算复杂度评分、不访问存储也不操作 DOM。
 */

import type {UiLanguage} from '../types';
import chinese from './smart-routing/zh-CN.json';
import traditionalChinese from './smart-routing/zh-TW.json';
import english from './smart-routing/en-US.json';
import japanese from './smart-routing/ja-JP.json';
import korean from './smart-routing/ko-KR.json';
import french from './smart-routing/fr-FR.json';
import russian from './smart-routing/ru-RU.json';
import spanish from './smart-routing/es-ES.json';

export const smartRoutingChineseMessages = chinese;
export const smartRoutingMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
