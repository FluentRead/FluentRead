/**
 * @file src/core/i18n/messages/legacy-corrections.ts
 * 文件职责：以轻量类型门面加载人工校正后的七语旧界面文案 JSON 资源，修正机器补齐造成的误译、直译和术语不一致，作为各语言旧文案词典的最后一层覆盖。
 * 主要内容：导入 `./legacy-corrections/*.json` 各语言精确校正表，导出供一致性审计使用的 `correctionRows` 七列视图，并通过 `createLegacyCorrectionText` 与站点规则文案合并展开。
 * 模块边界：纯静态界面文案聚合层，不读取配置或访问浏览器；新界面文案应继续采用稳定 message key 的模块化 JSON，此处只维护仍在界面中使用的旧中文校正映射。
 */
import type {RegisteredUiLanguage} from '../types';
import {createSiteRuleText} from './siteRules';
import zhTW from './legacy-corrections/zh-TW.json';
import enUS from './legacy-corrections/en-US.json';
import jaJP from './legacy-corrections/ja-JP.json';
import koKR from './legacy-corrections/ko-KR.json';
import frFR from './legacy-corrections/fr-FR.json';
import ruRU from './legacy-corrections/ru-RU.json';
import esES from './legacy-corrections/es-ES.json';

/** 中文原文，随后依次为 English、日本語、한국어、Français、Русский、Español。 */
type LegacyCorrectionRow = readonly [source: string, enUS: string, jaJP: string, koKR: string, frFR: string, ruRU: string, esES: string];

const enUSMap: Readonly<Record<string, string>> = enUS;
const jaJPMap: Readonly<Record<string, string>> = jaJP;
const koKRMap: Readonly<Record<string, string>> = koKR;
const frFRMap: Readonly<Record<string, string>> = frFR;
const ruRUMap: Readonly<Record<string, string>> = ruRU;
const esESMap: Readonly<Record<string, string>> = esES;

const CORRECTION_BY_LANGUAGE: Readonly<Record<RegisteredUiLanguage, Readonly<Record<string, string>>>> = {
    'zh-TW': zhTW,
    'en-US': enUSMap,
    'ja-JP': jaJPMap,
    'ko-KR': koKRMap,
    'fr-FR': frFRMap,
    'ru-RU': ruRUMap,
    'es-ES': esESMap,
};

/** 设置页、弹窗、文档页和各功能面板中的标签、按钮与说明。 */
export const correctionRows: readonly LegacyCorrectionRow[] = Object.keys(enUSMap).map((source): LegacyCorrectionRow => [
    source,
    enUSMap[source],
    jaJPMap[source],
    koKRMap[source],
    frFRMap[source],
    ruRUMap[source],
    esESMap[source],
]);

/** 按界面语言展开校正词典，由各语言目录作为最后一层合并进 legacyText。 */
export function createLegacyCorrectionText(language: RegisteredUiLanguage): Readonly<Record<string, string>> {
    return {...CORRECTION_BY_LANGUAGE[language], ...createSiteRuleText(language)};
}
