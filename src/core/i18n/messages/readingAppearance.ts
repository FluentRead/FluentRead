/**
 * @file src/core/i18n/messages/readingAppearance.ts
 * 文件职责：提供扩展弹窗的阅读外观文案，包括当前页预览、网站偏好及保存反馈。
 * 主要内容：以简体中文文案键约束八种界面语言的独立 JSON 资源，便于发现译文缺项。
 * 模块边界：纯静态界面目录，不读取网页或用户配置、不应用字体样式。
 */
import type {UiLanguage} from '../types';
import chinese from './reading-appearance/zh-CN.json';
import traditionalChinese from './reading-appearance/zh-TW.json';
import english from './reading-appearance/en-US.json';
import japanese from './reading-appearance/ja-JP.json';
import korean from './reading-appearance/ko-KR.json';
import french from './reading-appearance/fr-FR.json';
import russian from './reading-appearance/ru-RU.json';
import spanish from './reading-appearance/es-ES.json';

export const readingAppearanceChineseMessages = chinese;
export const readingAppearanceMessages = {
    'zh-CN': chinese, 'zh-TW': traditionalChinese, 'en-US': english, 'ja-JP': japanese,
    'ko-KR': korean, 'fr-FR': french, 'ru-RU': russian, 'es-ES': spanish,
} satisfies Record<UiLanguage, Record<keyof typeof chinese, string>>;
