/**
 * @file src/core/i18n/messages/pdfWorkspace.ts
 * 文件职责：提供 PDF 工作区增强能力（扫描画像、页码范围翻译、导出预设、结构化解析错误及原生 PDF 划词状态）的八语言模块化静态文案与格式化封装。
 * 主要内容：聚合 pdf-workspace 目录下的八套语言 JSON，导出中文常量、按 UiLanguage 索引的只读映射及支持占位符插值的 getPdfWorkspaceMessage。
 * 模块边界：纯静态国际化资源封装，不修改 7 个旧单体语言文件，不访问 DOM、存储或网络。
 */
import {normalizeUiLanguage} from '../language';
import type {UiLanguage} from '../types';
import chinese from './pdf-workspace/zh-CN.json';
import traditionalChinese from './pdf-workspace/zh-TW.json';
import english from './pdf-workspace/en-US.json';
import japanese from './pdf-workspace/ja-JP.json';
import korean from './pdf-workspace/ko-KR.json';
import french from './pdf-workspace/fr-FR.json';
import russian from './pdf-workspace/ru-RU.json';
import spanish from './pdf-workspace/es-ES.json';

export type PdfWorkspaceMessageKey = keyof typeof chinese;

export const pdfWorkspaceChineseMessages = chinese;

export const pdfWorkspaceMessages: Readonly<Record<UiLanguage, Readonly<Record<PdfWorkspaceMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};

/** 按归一化界面语言取得文案并替换 {key} 占位符；未知语言回退简体中文。 */
export function getPdfWorkspaceMessage(
    language: unknown,
    key: PdfWorkspaceMessageKey,
    values?: Readonly<Record<string, string | number>>,
): string {
    const bundle = pdfWorkspaceMessages[normalizeUiLanguage(language)];
    const template = bundle[key];
    if (!values) return template;
    return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match,
    );
}
