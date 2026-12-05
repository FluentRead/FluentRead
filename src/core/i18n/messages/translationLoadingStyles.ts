/**
 * @file src/core/i18n/messages/translationLoadingStyles.ts
 * 文件职责：提供扩展趣味彩色翻译加载样式及每日随机/每次随机动态模式的八语静态文案目录，供各语言主目录统一展开复用。
 * 主要内容：聚合 translation-loading-styles 目录下的八套语言 JSON，覆盖每日随机、每次随机以及闪耀星星、彩虹桥、彩虹光环、彩色风车、樱花旋转、心动节拍、糖果彩豆与极光流转，导出中文常量与按 UiLanguage 索引的只读映射。
 * 模块边界：纯静态国际化文案资源封装，不包含加载指示器 DOM 创建、动画样式定义或用户配置归一化逻辑；样式配置注册表归 core/config/translationLoadingStyle。
 */
import type {UiLanguage} from '../types';
import chinese from './translation-loading-styles/zh-CN.json';
import traditionalChinese from './translation-loading-styles/zh-TW.json';
import english from './translation-loading-styles/en-US.json';
import japanese from './translation-loading-styles/ja-JP.json';
import korean from './translation-loading-styles/ko-KR.json';
import french from './translation-loading-styles/fr-FR.json';
import russian from './translation-loading-styles/ru-RU.json';
import spanish from './translation-loading-styles/es-ES.json';

export const translationLoadingStylesChineseMessages = chinese;
export const translationLoadingStylesMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
