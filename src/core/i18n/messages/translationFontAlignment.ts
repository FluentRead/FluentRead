/**
 * @file src/core/i18n/messages/translationFontAlignment.ts
 * 文件职责：提供「译文字体对齐原文」设置与实时预览的八语言静态文案目录。
 * 主要内容：统一维护 translation-font-alignment 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './translation-font-alignment/zh-CN.json';
import traditionalChinese from './translation-font-alignment/zh-TW.json';
import english from './translation-font-alignment/en-US.json';
import japanese from './translation-font-alignment/ja-JP.json';
import korean from './translation-font-alignment/ko-KR.json';
import french from './translation-font-alignment/fr-FR.json';
import russian from './translation-font-alignment/ru-RU.json';
import spanish from './translation-font-alignment/es-ES.json';
export const translationFontAlignmentChineseMessages = chinese;
export const translationFontAlignmentMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
