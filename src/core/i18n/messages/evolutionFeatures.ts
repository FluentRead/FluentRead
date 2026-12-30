/**
 * @file src/core/i18n/messages/evolutionFeatures.ts
 * 文件职责：以单入口聚合演进特性的模块化多语言资源，避免在 8 个单体语言文件中重复追加导入和展开行。
 * 主要内容：聚合导出简体中文常量 `evolutionFeaturesChineseMessages` 与 8 语只读字典 `evolutionFeaturesMessages`，当前包含站点脱敏诊断快照（`siteDiagnostic`），并作为后续学术工作台、听读归档与本地优先特性的统一模块化文案入口。
 * 模块边界：仅做静态 JSON 资源重导出与合并，不含任何运行时逻辑或浏览器副作用。
 */
import type {UiLanguage} from '../types';
import {siteDiagnosticChineseMessages, siteDiagnosticMessages} from './siteDiagnostic';
import {paperIndexChineseMessages, paperIndexMessages} from './paperIndex';
import {localFirstFeaturesChineseMessages, localFirstFeaturesMessages} from './localFirstFeatures';
import {readAlongChineseMessages, readAlongMessages} from './readAlong';
import {bilingualArchiveChineseMessages, bilingualArchiveMessages} from './bilingualArchive';
import {commandPaletteActionsChineseMessages, commandPaletteActionsMessages} from './commandPaletteActions';
import {popupUxPolishChineseMessages, popupUxPolishMessages} from './popupUxPolish';
import {readingUxPolishChineseMessages, readingUxPolishMessages} from './readingUxPolish';
import {settingsUxPolishChineseMessages, settingsUxPolishMessages} from './settingsUxPolish';
import {uiCraftV2ChineseMessages, uiCraftV2Messages} from './uiCraftV2';

export const evolutionFeaturesChineseMessages = {
    ...siteDiagnosticChineseMessages,
    ...paperIndexChineseMessages,
    ...localFirstFeaturesChineseMessages,
    ...readAlongChineseMessages,
    ...bilingualArchiveChineseMessages,
    ...commandPaletteActionsChineseMessages,
    ...popupUxPolishChineseMessages,
    ...readingUxPolishChineseMessages,
    ...settingsUxPolishChineseMessages,
    ...uiCraftV2ChineseMessages,
} as const;

export type EvolutionFeaturesMessageKey = keyof typeof evolutionFeaturesChineseMessages;

export const evolutionFeaturesMessages: Readonly<Record<UiLanguage, Readonly<Record<EvolutionFeaturesMessageKey, string>>>> = {
    'zh-CN': evolutionFeaturesChineseMessages,
    'zh-TW': {...siteDiagnosticMessages['zh-TW'], ...paperIndexMessages['zh-TW'], ...localFirstFeaturesMessages['zh-TW'], ...readAlongMessages['zh-TW'], ...bilingualArchiveMessages['zh-TW'], ...commandPaletteActionsMessages['zh-TW'], ...popupUxPolishMessages['zh-TW'], ...readingUxPolishMessages['zh-TW'], ...settingsUxPolishMessages['zh-TW'], ...uiCraftV2Messages['zh-TW']},
    'en-US': {...siteDiagnosticMessages['en-US'], ...paperIndexMessages['en-US'], ...localFirstFeaturesMessages['en-US'], ...readAlongMessages['en-US'], ...bilingualArchiveMessages['en-US'], ...commandPaletteActionsMessages['en-US'], ...popupUxPolishMessages['en-US'], ...readingUxPolishMessages['en-US'], ...settingsUxPolishMessages['en-US'], ...uiCraftV2Messages['en-US']},
    'ja-JP': {...siteDiagnosticMessages['ja-JP'], ...paperIndexMessages['ja-JP'], ...localFirstFeaturesMessages['ja-JP'], ...readAlongMessages['ja-JP'], ...bilingualArchiveMessages['ja-JP'], ...commandPaletteActionsMessages['ja-JP'], ...popupUxPolishMessages['ja-JP'], ...readingUxPolishMessages['ja-JP'], ...settingsUxPolishMessages['ja-JP'], ...uiCraftV2Messages['ja-JP']},
    'ko-KR': {...siteDiagnosticMessages['ko-KR'], ...paperIndexMessages['ko-KR'], ...localFirstFeaturesMessages['ko-KR'], ...readAlongMessages['ko-KR'], ...bilingualArchiveMessages['ko-KR'], ...commandPaletteActionsMessages['ko-KR'], ...popupUxPolishMessages['ko-KR'], ...readingUxPolishMessages['ko-KR'], ...settingsUxPolishMessages['ko-KR'], ...uiCraftV2Messages['ko-KR']},
    'fr-FR': {...siteDiagnosticMessages['fr-FR'], ...paperIndexMessages['fr-FR'], ...localFirstFeaturesMessages['fr-FR'], ...readAlongMessages['fr-FR'], ...bilingualArchiveMessages['fr-FR'], ...commandPaletteActionsMessages['fr-FR'], ...popupUxPolishMessages['fr-FR'], ...readingUxPolishMessages['fr-FR'], ...settingsUxPolishMessages['fr-FR'], ...uiCraftV2Messages['fr-FR']},
    'ru-RU': {...siteDiagnosticMessages['ru-RU'], ...paperIndexMessages['ru-RU'], ...localFirstFeaturesMessages['ru-RU'], ...readAlongMessages['ru-RU'], ...bilingualArchiveMessages['ru-RU'], ...commandPaletteActionsMessages['ru-RU'], ...popupUxPolishMessages['ru-RU'], ...readingUxPolishMessages['ru-RU'], ...settingsUxPolishMessages['ru-RU'], ...uiCraftV2Messages['ru-RU']},
    'es-ES': {...siteDiagnosticMessages['es-ES'], ...paperIndexMessages['es-ES'], ...localFirstFeaturesMessages['es-ES'], ...readAlongMessages['es-ES'], ...bilingualArchiveMessages['es-ES'], ...commandPaletteActionsMessages['es-ES'], ...popupUxPolishMessages['es-ES'], ...readingUxPolishMessages['es-ES'], ...settingsUxPolishMessages['es-ES'], ...uiCraftV2Messages['es-ES']},
};
