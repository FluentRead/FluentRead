/**
 * @file src/core/i18n/messages/readingMemory.ts
 * 文件职责：提供跨界面阅读记忆、术语库提升、再次遇见内联复习、视频收藏提示与 Anki/Obsidian/Zotero 导出的八语言文案。
 * 主要内容：导出独立的中文常量供内容脚本和默认目录按需裁剪，同时汇总八语静态映射供其余界面语言与构建期资源共享，所有文案键在八种语言中保持严格一一对应。
 * 模块边界：静态界面资源模块，不依赖浏览器存储、翻译客户端或业务运行时，仅维护只读文案映射。
 */
import type {UiLanguage} from '../types';
import chinese from './reading-memory/zh-CN.json';
import traditionalChinese from './reading-memory/zh-TW.json';
import english from './reading-memory/en-US.json';
import japanese from './reading-memory/ja-JP.json';
import korean from './reading-memory/ko-KR.json';
import french from './reading-memory/fr-FR.json';
import russian from './reading-memory/ru-RU.json';
import spanish from './reading-memory/es-ES.json';

export const readingMemoryChineseMessages = chinese;
export const readingMemoryMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
