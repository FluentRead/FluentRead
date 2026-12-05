/**
 * @file src/core/i18n/messages/bergamotTranslation.ts
 * 文件职责：提供「轻量离线翻译引擎」（bergamot-translation）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 bergamot-translation 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './bergamot-translation/zh-CN.json';
import traditionalChinese from './bergamot-translation/zh-TW.json';
import english from './bergamot-translation/en-US.json';
import japanese from './bergamot-translation/ja-JP.json';
import korean from './bergamot-translation/ko-KR.json';
import french from './bergamot-translation/fr-FR.json';
import russian from './bergamot-translation/ru-RU.json';
import spanish from './bergamot-translation/es-ES.json';
export const bergamotTranslationChineseMessages = chinese;
export type BergamotTranslationMessageKey = keyof typeof chinese;
export const bergamotTranslationMessages: Readonly<Record<UiLanguage, Readonly<Record<BergamotTranslationMessageKey, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
