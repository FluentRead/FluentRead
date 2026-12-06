/**
 * @file src/core/i18n/messages/localCompanion.ts
 * 文件职责：提供「本地算力伴侣」（local-companion）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 local-companion 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './local-companion/zh-CN.json';
import traditionalChinese from './local-companion/zh-TW.json';
import english from './local-companion/en-US.json';
import japanese from './local-companion/ja-JP.json';
import korean from './local-companion/ko-KR.json';
import french from './local-companion/fr-FR.json';
import russian from './local-companion/ru-RU.json';
import spanish from './local-companion/es-ES.json';
export const localCompanionChineseMessages = chinese;
export type LocalCompanionMessageKey = keyof typeof chinese;
export const localCompanionMessages: Readonly<Record<UiLanguage, Readonly<Record<LocalCompanionMessageKey, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
