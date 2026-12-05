/**
 * @file src/core/i18n/messages/paperIndex.ts
 * 文件职责：提供「学术实体索引与悬浮卡」（paper-index）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 paper-index 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './paper-index/zh-CN.json';
import traditionalChinese from './paper-index/zh-TW.json';
import english from './paper-index/en-US.json';
import japanese from './paper-index/ja-JP.json';
import korean from './paper-index/ko-KR.json';
import french from './paper-index/fr-FR.json';
import russian from './paper-index/ru-RU.json';
import spanish from './paper-index/es-ES.json';
export const paperIndexChineseMessages = chinese;
export type PaperIndexMessageKey = keyof typeof chinese;
export const paperIndexMessages: Readonly<Record<UiLanguage, Readonly<Record<PaperIndexMessageKey, string>>>> = {'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish};
