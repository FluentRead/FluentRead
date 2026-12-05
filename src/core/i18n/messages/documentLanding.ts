/**
 * @file src/core/i18n/messages/documentLanding.ts
 * 文件职责：提供文档翻译首页重构界面的八语静态文案目录，供各语言主目录统一展开复用。
 * 主要内容：聚合 document-landing 目录下的八套语言 JSON，覆盖首页导入标题、分级文件上限说明、大文件与历史缓存跳过提示、旧版 Office 导出说明、在线 PDF 分隔文案、翻译就绪状态栏、最近文档筛选与空状态，以及流程标签与示例徽章，导出中文常量与按 UiLanguage 索引的只读映射。
 * 模块边界：纯静态国际化文案资源封装，不包含文档解析、历史记录读写或页面布局状态；文档首页交互逻辑归 src/app/document-translation/DocumentApp.vue。
 */
import type {UiLanguage} from '../types';
import chinese from './document-landing/zh-CN.json';
import traditionalChinese from './document-landing/zh-TW.json';
import english from './document-landing/en-US.json';
import japanese from './document-landing/ja-JP.json';
import korean from './document-landing/ko-KR.json';
import french from './document-landing/fr-FR.json';
import russian from './document-landing/ru-RU.json';
import spanish from './document-landing/es-ES.json';

export const documentLandingChineseMessages = chinese;
export const documentLandingMessages: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
