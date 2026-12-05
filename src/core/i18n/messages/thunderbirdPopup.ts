/**
 * @file src/core/i18n/messages/thunderbirdPopup.ts
 * 文件职责：为 Thunderbird 快捷弹窗的自动翻译邮件胶囊开关与提示语提供强类型八语言静态文案目录。
 * 主要内容：聚合 thunderbird-popup 目录下的简体中文、繁体中文与六语 JSON 资源，以 keyof typeof 锁定全部消息键集合，导出默认中文常量、按 UiLanguage 索引的只读映射及带语言归一化的 getThunderbirdPopupMessages。
 * 模块边界：仅封装纯静态多语言文案与键名类型，不访问浏览器或 Thunderbird API、配置存储或网络，不向单体语言文件直接追加字面量键。
 */
import {normalizeUiLanguage} from '../language';
import type {UiLanguage} from '../types';
import chinese from './thunderbird-popup/zh-CN.json';
import traditionalChinese from './thunderbird-popup/zh-TW.json';
import english from './thunderbird-popup/en-US.json';
import japanese from './thunderbird-popup/ja-JP.json';
import korean from './thunderbird-popup/ko-KR.json';
import french from './thunderbird-popup/fr-FR.json';
import russian from './thunderbird-popup/ru-RU.json';
import spanish from './thunderbird-popup/es-ES.json';

export type ThunderbirdPopupMessageKey = keyof typeof chinese;
export type ThunderbirdPopupLocaleCatalog = Readonly<Record<ThunderbirdPopupMessageKey, string>>;

export const thunderbirdPopupChineseMessages: ThunderbirdPopupLocaleCatalog = chinese;
export const thunderbirdPopupMessages: Readonly<Record<UiLanguage, ThunderbirdPopupLocaleCatalog>> = {
    'zh-CN': chinese,
    'zh-TW': traditionalChinese,
    'en-US': english,
    'ja-JP': japanese,
    'ko-KR': korean,
    'fr-FR': french,
    'ru-RU': russian,
    'es-ES': spanish,
};

/** 按归一化后的界面语言返回 Thunderbird 快捷弹窗只读文案目录；未知语言回退简体中文。 */
export function getThunderbirdPopupMessages(locale: unknown): ThunderbirdPopupLocaleCatalog {
    return thunderbirdPopupMessages[normalizeUiLanguage(locale)];
}
