/**
 * @file src/core/i18n/messages/readingUxPolish.ts
 * 文件职责：提供阅读体验增强（悬浮球双语/仅译文切换、命令面板快捷入口、全文进度面板失败原因与备用服务重试）的八语言静态文案目录。
 * 主要内容：统一维护 reading-ux-polish 目录下的简体中文、繁体中文与六语 JSON 文案资源，并导出带类型约束的按语言只读映射对象。
 * 模块边界：纯静态界面文案资源封装，不包含运行时状态管理、网络请求、浏览器 API 调用或用户配置持久化逻辑。
 */
import type {UiLanguage} from '../types';
import chinese from './reading-ux-polish/zh-CN.json';
import traditionalChinese from './reading-ux-polish/zh-TW.json';
import english from './reading-ux-polish/en-US.json';
import japanese from './reading-ux-polish/ja-JP.json';
import korean from './reading-ux-polish/ko-KR.json';
import french from './reading-ux-polish/fr-FR.json';
import russian from './reading-ux-polish/ru-RU.json';
import spanish from './reading-ux-polish/es-ES.json';

export type ReadingUxPolishMessageKey = keyof typeof chinese;
export const readingUxPolishChineseMessages = chinese;
export const readingUxPolishMessages: Readonly<Record<UiLanguage, Readonly<Record<ReadingUxPolishMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
