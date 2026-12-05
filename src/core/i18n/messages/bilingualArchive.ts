/**
 * @file src/core/i18n/messages/bilingualArchive.ts
 * 文件职责：提供「双语离线归档」（bilingual-archive）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 bilingual-archive 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './bilingual-archive/zh-CN.json';
import traditionalChinese from './bilingual-archive/zh-TW.json';
import english from './bilingual-archive/en-US.json';
import japanese from './bilingual-archive/ja-JP.json';
import korean from './bilingual-archive/ko-KR.json';
import french from './bilingual-archive/fr-FR.json';
import russian from './bilingual-archive/ru-RU.json';
import spanish from './bilingual-archive/es-ES.json';
export const bilingualArchiveChineseMessages = chinese;
export type BilingualArchiveMessageKey = keyof typeof chinese;
export const bilingualArchiveMessages: Readonly<Record<UiLanguage, Readonly<Record<BilingualArchiveMessageKey, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
