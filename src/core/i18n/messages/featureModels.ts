/**
 * @file src/core/i18n/messages/featureModels.ts
 * 文件职责：提供「feature-models 功能界面」（feature-models）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 feature-models 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './feature-models/zh-CN.json';
import traditionalChinese from './feature-models/zh-TW.json';
import english from './feature-models/en-US.json';
import japanese from './feature-models/ja-JP.json';
import korean from './feature-models/ko-KR.json';
import french from './feature-models/fr-FR.json';
import russian from './feature-models/ru-RU.json';
import spanish from './feature-models/es-ES.json';
export const featureModelsChineseMessages = chinese;
export const featureModelsMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
