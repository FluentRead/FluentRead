/**
 * @file src/core/i18n/messages/writingPrecheck.ts
 * 文件职责：提供「本地写作预检」（writing-precheck）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 writing-precheck 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './writing-precheck/zh-CN.json';
import traditionalChinese from './writing-precheck/zh-TW.json';
import english from './writing-precheck/en-US.json';
import japanese from './writing-precheck/ja-JP.json';
import korean from './writing-precheck/ko-KR.json';
import french from './writing-precheck/fr-FR.json';
import russian from './writing-precheck/ru-RU.json';
import spanish from './writing-precheck/es-ES.json';
export const writingPrecheckChineseMessages = chinese;
export type WritingPrecheckMessageKey = keyof typeof chinese;
export const writingPrecheckMessages: Readonly<Record<UiLanguage, Readonly<Record<WritingPrecheckMessageKey, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
