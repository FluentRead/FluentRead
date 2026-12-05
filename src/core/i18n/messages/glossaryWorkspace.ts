/**
 * @file src/core/i18n/messages/glossaryWorkspace.ts
 * 文件职责：提供术语库重构工作区（页签切换、优先级管理、范围徽标、提示说明与内置目录筛选）的八语言模块化静态文案与格式化封装。
 * 主要内容：聚合 glossary-workspace 目录下的八套语言 JSON，导出中文常量、按 UiLanguage 索引的只读映射及支持占位符插值的 getGlossaryWorkspaceMessage。
 * 模块边界：纯静态国际化资源封装，不修改 7 个旧单体语言文件，不访问 DOM、配置存储或网络。
 */
import {normalizeUiLanguage} from '../language';
import type {UiLanguage} from '../types';
import chinese from './glossary-workspace/zh-CN.json';
import traditionalChinese from './glossary-workspace/zh-TW.json';
import english from './glossary-workspace/en-US.json';
import japanese from './glossary-workspace/ja-JP.json';
import korean from './glossary-workspace/ko-KR.json';
import french from './glossary-workspace/fr-FR.json';
import russian from './glossary-workspace/ru-RU.json';
import spanish from './glossary-workspace/es-ES.json';

export type GlossaryWorkspaceMessageKey = keyof typeof chinese;

export const glossaryWorkspaceChineseMessages = chinese;

export const glossaryWorkspaceMessages: Readonly<Record<UiLanguage, Readonly<Record<GlossaryWorkspaceMessageKey, string>>>> = {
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
export function getGlossaryWorkspaceMessage(
    language: unknown,
    key: GlossaryWorkspaceMessageKey,
    values?: Readonly<Record<string, string | number>>,
): string {
    const bundle = glossaryWorkspaceMessages[normalizeUiLanguage(language)];
    const template = bundle[key];
    if (!values) return template;
    return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match,
    );
}
