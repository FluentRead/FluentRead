/**
 * @file src/core/i18n/messages/pdfFigureTranslation.ts
 * 文件职责：提供 PDF 内嵌插图翻译设置、工具栏切换、悬浮操作栏、放大对比查看器与导出提示的八语言静态界面文案。
 * 主要内容：按模块化 JSON 组织 zh-CN、zh-TW、en-US、ja-JP、ko-KR、fr-FR、ru-RU 与 es-ES 文案资源，分别导出默认简体中文对象与全语言映射表供各语言索引挂载。
 * 模块边界：仅提供静态界面字符串资源，不读取用户配置、不访问 PDF 解析或 OCR 运行时，也不执行网络请求。
 */
import type {UiLanguage} from '../types';
import chinese from './pdf-figure-translation/zh-CN.json';
import traditionalChinese from './pdf-figure-translation/zh-TW.json';
import english from './pdf-figure-translation/en-US.json';
import japanese from './pdf-figure-translation/ja-JP.json';
import korean from './pdf-figure-translation/ko-KR.json';
import french from './pdf-figure-translation/fr-FR.json';
import russian from './pdf-figure-translation/ru-RU.json';
import spanish from './pdf-figure-translation/es-ES.json';

export type PdfFigureTranslationKey = keyof typeof chinese;

export const pdfFigureTranslationChineseMessages = chinese;
export const pdfFigureTranslationMessages: Readonly<Record<UiLanguage, Readonly<Record<PdfFigureTranslationKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};
