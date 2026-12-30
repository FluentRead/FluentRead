/**
 * @file src/core/i18n/messages/uiCraftV2.ts
 * 文件职责：提供 MagicUI Craft 界面升级（主题切换、设置命令面板、拖拽导入区与统计图切换）的八语言强类型静态文案目录。
 * 主要内容：聚合 ui-craft-v2 目录下的简体中文、繁体中文、英语、日语、韩语、法语、俄语与西班牙语 JSON 资源，以 keyof typeof chinese 约束键名并导出 uiCraftV2ChineseMessages 与 uiCraftV2Messages 只读字典。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态、网络请求、浏览器 API 调用或用户配置持久化逻辑；通过 evolutionFeatures.ts 统一接入主多语言系统。
 */
import type {UiLanguage} from '../types';
import chinese from './ui-craft-v2/zh-CN.json';
import traditionalChinese from './ui-craft-v2/zh-TW.json';
import english from './ui-craft-v2/en-US.json';
import japanese from './ui-craft-v2/ja-JP.json';
import korean from './ui-craft-v2/ko-KR.json';
import french from './ui-craft-v2/fr-FR.json';
import russian from './ui-craft-v2/ru-RU.json';
import spanish from './ui-craft-v2/es-ES.json';

export type UiCraftV2MessageKey = keyof typeof chinese;
export const uiCraftV2ChineseMessages = chinese;
export const uiCraftV2Messages: Readonly<Record<UiLanguage, Readonly<Record<UiCraftV2MessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
