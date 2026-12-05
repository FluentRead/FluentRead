/**
 * @file src/core/i18n/messages/userscript.ts
 * 文件职责：提供「油猴脚本快捷面板与菜单交互」（userscript）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 userscript 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './userscript/zh-CN.json';
import traditionalChinese from './userscript/zh-TW.json';
import english from './userscript/en-US.json';
import japanese from './userscript/ja-JP.json';
import korean from './userscript/ko-KR.json';
import french from './userscript/fr-FR.json';
import russian from './userscript/ru-RU.json';
import spanish from './userscript/es-ES.json';
export type UserscriptMessageKey = keyof typeof chinese;
export const userscriptChineseMessages = chinese;
export const userscriptMessages: Readonly<Record<UiLanguage, Readonly<Record<UserscriptMessageKey, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
