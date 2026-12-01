/**
 * @file src/core/i18n/messages/scenarioPresets.ts
 * 文件职责：集中提供五大使用场景预设、首启分步向导与设置中心一键/组合应用面板的八语言文案资源。
 * 主要内容：从 scenario-presets 目录下按语言拆分的八个 JSON 资源文件导入稳定键值映射，导出简体中文基准对象 scenarioPresetsChineseMessages 与全语言只读字典 scenarioPresetsMessages，供八个主语言总目录展开复用。
 * 模块边界：本文件仅封装静态多语言文案资源，不读取用户配置、不修改任何状态、不依赖 Vue 或浏览器扩展 API。
 */
import type {UiLanguage} from '../types';
import zhCN from './scenario-presets/zh-CN.json';
import zhTW from './scenario-presets/zh-TW.json';
import enUS from './scenario-presets/en-US.json';
import jaJP from './scenario-presets/ja-JP.json';
import koKR from './scenario-presets/ko-KR.json';
import frFR from './scenario-presets/fr-FR.json';
import ruRU from './scenario-presets/ru-RU.json';
import esES from './scenario-presets/es-ES.json';

export const scenarioPresetsChineseMessages = zhCN;
export type ScenarioPresetsMessageKey = keyof typeof zhCN;

export const scenarioPresetsMessages: Readonly<Record<UiLanguage, Readonly<Record<ScenarioPresetsMessageKey, string>>>> = {
    'zh-CN': zhCN,
    'zh-TW': zhTW,
    'en-US': enUS,
    'ja-JP': jaJP,
    'ko-KR': koKR,
    'fr-FR': frFR,
    'ru-RU': ruRU,
    'es-ES': esES,
};
