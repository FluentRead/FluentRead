/**
 * @file src/core/i18n/messages/siteRulesWorkspace.ts
 * 文件职责：提供网站规则工作区（网站偏好、正文适配目录/编辑器/备份弹窗与生效预览）的八语言模块化静态文案与插值封装。
 * 主要内容：聚合 site-rules-workspace 目录下的八套语言 JSON，导出中文常量、按 UiLanguage 索引的只读映射及支持 {key} 占位符替换的 getSiteRulesWorkspaceMessage。
 * 模块边界：纯静态国际化资源封装，不修改 7 个巨型旧语言文件，不访问 DOM、存储或网络；原有 siteRules.ts 仍保留以兼容 Popup 与既有文案契约。
 */

import {normalizeUiLanguage} from '../language';
import type {UiLanguage} from '../types';
import chinese from './site-rules-workspace/zh-CN.json';
import traditionalChinese from './site-rules-workspace/zh-TW.json';
import english from './site-rules-workspace/en-US.json';
import japanese from './site-rules-workspace/ja-JP.json';
import korean from './site-rules-workspace/ko-KR.json';
import french from './site-rules-workspace/fr-FR.json';
import russian from './site-rules-workspace/ru-RU.json';
import spanish from './site-rules-workspace/es-ES.json';

export type SiteRulesWorkspaceMessageKey = keyof typeof chinese;

export const siteRulesWorkspaceChineseMessages = chinese;

export const siteRulesWorkspaceMessages: Readonly<Record<UiLanguage, Readonly<Record<SiteRulesWorkspaceMessageKey, string>>>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};

/** 按归一化界面语言读取工作区文案并替换 {key} 占位符；未知语言回退简体中文。 */
export function getSiteRulesWorkspaceMessage(
    language: unknown,
    key: SiteRulesWorkspaceMessageKey,
    values?: Readonly<Record<string, string | number>>,
): string {
    const bundle = siteRulesWorkspaceMessages[normalizeUiLanguage(language)];
    const template = bundle[key];
    if (!values) return template;
    return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match,
    );
}
