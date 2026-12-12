/**
 * @file src/core/i18n/messages/selectionCard.ts
 * 文件职责：提供「划词翻译卡片」（selection-card）功能模块的界面文案、操作提示与状态反馈八语言静态目录。
 * 主要内容：统一维护 selection-card 目录下的简体中文、繁体中文与六语 JSON 文案资源，导出强类型键集合 SelectionCardMessageKey、简体中文基础目录 selectionCardChineseMessages 与按 UiLanguage 索引的只读多语映射 selectionCardMessages。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './selection-card/zh-CN.json';
import traditionalChinese from './selection-card/zh-TW.json';
import english from './selection-card/en-US.json';
import japanese from './selection-card/ja-JP.json';
import korean from './selection-card/ko-KR.json';
import french from './selection-card/fr-FR.json';
import russian from './selection-card/ru-RU.json';
import spanish from './selection-card/es-ES.json';

export type SelectionCardMessageKey = keyof typeof chinese;
export const selectionCardChineseMessages: Readonly<Record<SelectionCardMessageKey, string>> = chinese;
export const selectionCardMessages: Readonly<Record<UiLanguage, Readonly<Record<SelectionCardMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
