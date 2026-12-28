/**
 * @file src/features/settings/model/modifiedSettings.ts
 * 文件职责：复用现有配置差异引擎（diff.ts）与默认配置模型（new Config()），生成面向用户的非默认设置概览、筛选搜索结果、跳转定位信息与安全单项复位/撤销补丁。
 * 主要内容：基于脱敏公开配置构建与默认值的分组差异，补充结构化上下文标签、自定义模型名注解、模型 Thinking 与截断数组精确段级差异、服务聚合与工具优先级排序，支持多词筛选、默认值截断与安全单项复位/撤销。
 * 模块边界：零 DOM 与浏览器存储依赖的纯算法模块；不读取 browser.storage，也不直接修改传入配置对象。
 */
import {currentModelIds, customModelString, services} from '@/src/core/config/catalog';
import {
  buildConfigDiff,
  type ConfigDiffGroupId,
  type ConfigDiffItem,
  type ConfigDiffResult,
} from '@/src/core/config/diff';
import {
  HARNESS_LEVEL_LABELS,
  HARNESS_TRIGGER_LABELS,
  INFORMATION_HIGHLIGHT_COLOR_LABELS,
  INFORMATION_HIGHLIGHT_DENSITY_LABELS,
  INFORMATION_HIGHLIGHT_INTENSITY_LABELS,
  INFORMATION_HIGHLIGHT_STYLE_LABELS,
  MODEL_THINKING_LABELS,
  SHARE_CARD_FONT_SIZE_LABELS,
  SHARE_CARD_THEME_LABELS,
  VIDEO_LEARNING_POSITION_LABELS,
  VIDEO_SUBTITLE_POSITION_LABELS,
  VIDEO_SUBTITLE_SKIN_LABELS,
  WRITING_LENGTH_LABELS,
  WRITING_TONE_LABELS,
  serviceName,
} from '@/src/core/config/diffLabels';
import {
  CONFIG_CREDENTIAL_FIELDS,
  isSensitiveConfigKey,
  jsonValuesEqual,
  sanitizeConfigCredentials,
} from '@/src/core/config/credentials';
import {EXCLUDED_DIFF_FIELDS} from '@/src/core/config/diffLabels';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {cloneConfigValue} from '@/src/core/config/model/clone';
import {parseApiKeyRequirementKey} from '@/src/core/config/validation';

export interface ModifiedSettingDestination {
  readonly sectionId: string;
  readonly targetId?: string;
  readonly panelId?: string;
}

export type ModifiedDiffTone = 'on' | 'off' | 'neutral';

export type ModifiedDiffSegment =
  | {readonly kind: 'changed'; readonly label?: string; readonly before: string; readonly after: string}
  | {readonly kind: 'added'; readonly label?: string; readonly value: string}
  | {readonly kind: 'removed'; readonly value: string};

export type ModifiedDiffPresentation =
  | {
      readonly mode: 'scalar';
      readonly before: string;
      readonly after: string;
      readonly beforeEmpty: boolean;
      readonly stateTone: ModifiedDiffTone;
    }
  | {
      readonly mode: 'segments';
      readonly segments: readonly ModifiedDiffSegment[];
      readonly unchanged: readonly string[];
    };

export interface ModifiedSettingEntry {
  readonly key: string;
  readonly label: string;
  readonly contextLabel?: string;
  readonly shortLabel?: string;
  readonly serviceId?: string;
  readonly before: string;
  readonly after: string;
  readonly diffSegments?: readonly ModifiedDiffSegment[];
  readonly destination: ModifiedSettingDestination;
  readonly canReset: boolean;
}

export interface ModifiedSettingGroup {
  readonly id: ConfigDiffGroupId;
  readonly label: string;
  readonly items: readonly ModifiedSettingEntry[];
}

export interface ModifiedSettingsOverview {
  readonly count: number;
  readonly groups: readonly ModifiedSettingGroup[];
}

export interface ModifiedSettingsFilterOptions {
  readonly query?: string;
  readonly groupId?: ConfigDiffGroupId | 'all';
  readonly translate?: (text: string) => string;
}

export interface FilteredModifiedSettings {
  readonly groups: readonly ModifiedSettingGroup[];
  readonly matchedCount: number;
}

const CREDENTIAL_FIELD_SET: ReadonlySet<string> = new Set(CONFIG_CREDENTIAL_FIELDS);

/**
 * 含用户长期维护的列表、规则、配置档集合或目的地绑定端点/路由的字段不支持一键单项复位，
 * 避免误操作丢失术语库、自定义服务、站点适配、自定义词典、样式方案或触发凭据解绑永久清除已保存 API Key。
 */
const NON_RESETTABLE_FIELDS: ReadonlySet<string> = new Set([
  'glossaryLibraries',
  'customOpenAIProviders',
  'customScriptProviders',
  'compositeTranslationProviders',
  'translationStyleProfiles',
  'bilingualSentenceHighlightProfiles',
  'quickTranslationProfiles',
  'sectionTranslationRules',
  'siteAdaptation',
  'alwaysTranslateDomains',
  'disabledExtensionDomains',
  'translationOnlyDomains',
  'floatingBallDisabledDomains',
  'informationHighlightEnabledDomains',
  'informationHighlightDisabledDomains',
  'sameOriginIframeDisabledDomains',
  'imageTranslationMangaSites',
  'requestHeaderRules',
  'selectionDictionaryWorkspace',
  'discoveredModels',
  'proxy',
  'custom',
  'newApiUrl',
  'azureOpenaiEndpoint',
  'deeplx',
  'deeplApiPlan',
  'serviceRegion',
  'minimaxBillingPlan',
  'minimaxRegion',
  'mimoBillingPlan',
  'mimoRegion',
]);

const TONGYI_DESTINATION_MODEL_FIELDS: ReadonlySet<string> = new Set([
  'model',
  'customModel',
  'documentModel',
  'documentCustomModel',
]);

const CUSTOM_HOTKEY_PARENT_FIELDS: Readonly<Record<string, readonly (keyof Config)[]>> = {
  customHotkey: ['hotkey'],
  customFloatingBallHotkey: ['floatingBallHotkey'],
  customSelectionTranslatorHotkey: ['selectionTranslatorTrigger', 'selectionTranslatorHotkey'],
  customInputBoxTranslationHotkey: ['inputBoxTranslationTrigger'],
  customSelectionAreaHotkey: ['selectionAreaHotkey'],
  customParagraphCopyHotkey: ['paragraphCopyHotkey'],
  customSectionTranslationHotkey: ['sectionTranslationHotkey'],
  customVideoSubtitleModeHotkey: ['videoSubtitleModeHotkey'],
  customCommandPaletteHotkey: ['commandPaletteHotkey'],
  customWholePageTranslateHotkey: ['wholePageTranslateHotkey'],
};

/** 13 个按服务映射的配置字段：拆分服务名与独立短标签，修复中西文混排并复用八语言独立译文。 */
const SERVICE_MAPPING_SHORT_LABELS: Readonly<Record<string, string>> = {
  model: '模型',
  customModel: '自定义模型',
  customModels: '自定义模型列表',
  modelThinking: '模型 Thinking',
  serviceRegion: '服务区域',
  nativeBatchTranslationEnabled: '原生翻译合批',
  requireApiKey: 'API Key 校验',
  customBody: '自定义请求体',
  proxy: '代理地址',
  system_role: 'System 提示词',
  user_role: 'User 提示词',
  documentModel: '文档模型',
  documentCustomModel: '文档自定义模型',
};

/** 无上下文或易歧义字段的前置语境标签（全部使用已登记八语言词条）。 */
const CONTEXT_PREFIX_BY_ROOT: Readonly<Record<string, string>> = {
  wholePageTranslateHotkey: '极简整页翻译',
  wholePageTranslateEngine: '极简整页翻译',
  wholePageTranslateFallback: '极简整页翻译',
  wholePageTranslateBarVisibility: '极简整页翻译',
  translationAppearance: '译文外观',
  bilingualSentenceHighlightAppearance: '双语逐句高亮',
  smartRouting: '智能分级路由',
};

/** 归属于特定翻译服务的标量字段，用于在「翻译服务」分组内与该服务映射项聚合展示。 */
const SCALAR_SERVICE_AFFINITY: Readonly<Record<string, string>> = {
  deepseekApiType: 'deepseek',
  deepseekThinkingMode: 'deepseek',
  deeplApiPlan: 'deepl',
  deeplx: 'deeplx',
  minimaxBillingPlan: 'minimax',
  minimaxRegion: 'minimax',
  mimoBillingPlan: 'mimo',
  mimoRegion: 'mimo',
  azureOpenaiEndpoint: 'azureOpenai',
  newApiUrl: 'newapi',
  myMemoryEmail: 'myMemory',
};

/** 工具分组高优先级核心设置；其余非服务映射文档项随后，每服务文档模型项排在末尾。 */
const TOOLS_PRIORITY_ORDER: ReadonlyMap<string, number> = new Map([
  ['writing', 0],
  ['harness', 1],
  ['translationCenterServices', 2],
  ['translationCenterSourceLanguage', 3],
  ['translationCenterTargetLanguage', 4],
  ['translationCenterLayout', 5],
  ['shareCard', 6],
  ['vocabularyBookEnabled', 7],
  ['vocabularyReencounterEnabled', 8],
  ['personalCorrectionsEnabled', 9],
  ['imageTranslationService', 10],
  ['documentService', 11],
]);

/** 超过 4 项会被 diff.ts 截断的数组字段集合，用于从真实配置精确提取增删项。 */
const TRUNCATED_SERVICE_ARRAY_FIELDS: ReadonlySet<string> = new Set([
  'favoriteServices',
  'disabledTranslationServices',
  'freeTranslationOrder',
  'translationCenterServices',
]);
const TRUNCATED_PLAIN_ARRAY_FIELDS: ReadonlySet<string> = new Set([
  'alwaysTranslateDomains',
  'disabledExtensionDomains',
  'translationOnlyDomains',
  'floatingBallDisabledDomains',
  'informationHighlightEnabledDomains',
  'informationHighlightDisabledDomains',
  'sameOriginIframeDisabledDomains',
  'excludedTags',
]);

const GROUP_FALLBACK_DESTINATIONS: Readonly<Record<ConfigDiffGroupId, ModifiedSettingDestination>> = {
  general: {sectionId: 'settings-general'},
  translationServices: {sectionId: 'settings-services'},
  translation: {sectionId: 'settings-translation'},
  siteRules: {sectionId: 'settings-sites', panelId: 'rules'},
  imageTranslation: {sectionId: 'settings-image-translation'},
  areaTranslation: {sectionId: 'settings-image-translation', targetId: 'settings-area-translation'},
  videoSubtitles: {sectionId: 'settings-video', targetId: 'video-subtitles-general'},
  advanced: {sectionId: 'settings-advanced'},
  tools: {sectionId: 'settings-general'},
  other: {sectionId: 'settings-general'},
};

const EXACT_FIELD_DESTINATIONS: Readonly<Record<string, ModifiedSettingDestination>> = {
  on: {sectionId: 'settings-general', targetId: 'plugin-master-setting'},
  service: {sectionId: 'settings-general', targetId: 'default-service-setting'},
  from: {sectionId: 'settings-general', targetId: 'default-target-language-setting'},
  to: {sectionId: 'settings-general', targetId: 'default-target-language-setting'},
  display: {sectionId: 'settings-general', targetId: 'display-mode-setting'},
  uiLanguage: {sectionId: 'settings-general', targetId: 'ui-language-setting'},
  theme: {sectionId: 'settings-general', targetId: 'theme-mode-setting'},
  toolbarClickAction: {sectionId: 'settings-general', targetId: 'theme-mode-setting'},
  commandPaletteEnabled: {sectionId: 'settings-general', targetId: 'command-palette-settings'},
  commandPaletteHotkey: {sectionId: 'settings-general', targetId: 'command-palette-settings'},
  customCommandPaletteHotkey: {sectionId: 'settings-general', targetId: 'command-palette-settings'},
  hoverTranslationService: {sectionId: 'settings-general', targetId: 'feature-services'},
  selectionTranslationService: {sectionId: 'settings-general', targetId: 'feature-services'},
  inputBoxTranslationService: {sectionId: 'settings-general', targetId: 'feature-services'},
  videoService: {sectionId: 'settings-general', targetId: 'feature-services'},
  documentService: {sectionId: 'settings-general', targetId: 'feature-services'},
  documentGlossaryIds: {sectionId: 'settings-general', targetId: 'feature-services'},
  documentTranslateImages: {sectionId: 'settings-general', targetId: 'feature-services'},
  documentModel: {sectionId: 'settings-services'},
  documentCustomModel: {sectionId: 'settings-services'},
  imageTranslationService: {sectionId: 'settings-general', targetId: 'feature-services'},
  areaTranslationService: {sectionId: 'settings-general', targetId: 'feature-services'},
  featureModels: {sectionId: 'settings-general', targetId: 'feature-services'},
  style: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  matchSourceFont: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  browserDefaultTranslationFont: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  translationBeforeOriginal: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  translationStyleProfiles: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  activeTranslationStyleProfileId: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  translationAppearance: {sectionId: 'settings-interface', targetId: 'translation-appearance-panel'},
  interfaceSkin: {sectionId: 'settings-interface', panelId: 'skin'},
  interfaceSkinMode: {sectionId: 'settings-interface', panelId: 'skin'},
  translationLoadingStyle: {sectionId: 'settings-interface', panelId: 'motion'},
  animations: {sectionId: 'settings-interface', panelId: 'motion'},
  interfaceVisibility: {sectionId: 'settings-interface', panelId: 'layout'},
  popupModuleOrder: {sectionId: 'settings-interface', panelId: 'layout'},
  popupQuickFeatureVisibility: {sectionId: 'settings-interface', panelId: 'layout'},
  popupInlineToolVisibility: {sectionId: 'settings-interface', panelId: 'layout'},
  popupQuickFeatureOrder: {sectionId: 'settings-interface', panelId: 'layout'},
  translationSidepanelScope: {sectionId: 'settings-interface', panelId: 'layout'},
  interfaceFont: {sectionId: 'settings-interface', panelId: 'font'},
  floatingBallHotkey: {sectionId: 'settings-translation', targetId: 'full-page-settings'},
  customFloatingBallHotkey: {sectionId: 'settings-translation', targetId: 'full-page-settings'},
  fullPageTranslationMode: {sectionId: 'settings-translation', targetId: 'full-page-settings'},
  pageSourceLanguageOnly: {sectionId: 'settings-translation', targetId: 'page-source-language-only-setting'},
  enableAIContext: {sectionId: 'settings-translation', targetId: 'ai-context-setting'},
  translationProgressPanelEnabled: {sectionId: 'settings-translation', targetId: 'progress-panel-setting'},
  enableAIMultiSegment: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  aiMultiSegmentMaxSegments: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  aiMultiSegmentMaxCharacters: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  translationScope: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  pageTitleTranslationEnabled: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  sidebarTranslationEnabled: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  minTranslationTextLength: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  eagerTranslationCharacters: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  longParagraphLineBreakEnabled: {sectionId: 'settings-translation', targetId: 'page-recognition-settings'},
  hotkey: {sectionId: 'settings-translation', targetId: 'hover-translation-settings'},
  customHotkey: {sectionId: 'settings-translation', targetId: 'hover-translation-settings'},
  mouseHoverTranslationDelay: {sectionId: 'settings-translation', targetId: 'hover-translation-settings'},
  sectionTranslationHotkeyEnabled: {sectionId: 'settings-translation', targetId: 'section-translation-settings'},
  sectionTranslationHotkey: {sectionId: 'settings-translation', targetId: 'section-translation-settings'},
  customSectionTranslationHotkey: {sectionId: 'settings-translation', targetId: 'section-translation-settings'},
  sectionTranslationRules: {sectionId: 'settings-translation', targetId: 'section-translation-settings'},
  informationHighlight: {sectionId: 'settings-translation', targetId: 'information-highlight-settings'},
  bilingualSentenceHighlightEnabled: {sectionId: 'settings-translation', targetId: 'translation-sentence-highlight-style'},
  bilingualSentenceHighlightStyle: {sectionId: 'settings-translation', targetId: 'translation-sentence-highlight-style'},
  bilingualSentenceHighlightProfiles: {sectionId: 'settings-translation', targetId: 'translation-sentence-highlight-style'},
  activeSentenceHighlightProfileId: {sectionId: 'settings-translation', targetId: 'translation-sentence-highlight-style'},
  bilingualSentenceHighlightAppearance: {sectionId: 'settings-translation', targetId: 'translation-sentence-highlight-style'},
  personalCorrectionsEnabled: {sectionId: 'settings-translation', targetId: 'personal-corrections-settings'},
  paragraphCopyEnabled: {sectionId: 'settings-translation', targetId: 'paragraph-copy-settings'},
  paragraphCopyHotkey: {sectionId: 'settings-translation', targetId: 'paragraph-copy-settings'},
  customParagraphCopyHotkey: {sectionId: 'settings-translation', targetId: 'paragraph-copy-settings'},
  paragraphCopyContent: {sectionId: 'settings-translation', targetId: 'paragraph-copy-settings'},
  excludedLanguages: {sectionId: 'settings-translation', targetId: 'excluded-language-settings'},
  excludedTags: {sectionId: 'settings-translation', targetId: 'excluded-tag-settings'},
  disableFloatingBall: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallPosition: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallVerticalPosition: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallToolsDisplay: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallHoverDelay: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallClickAction: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallCompact: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallSettingsEntryVisible: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallCollapsedOpacity: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallDefaultMargin: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  floatingBallPopoutMargin: {sectionId: 'settings-interactions', targetId: 'floating-ball-settings'},
  contextMenuEnabled: {sectionId: 'settings-interactions', targetId: 'context-menu-settings'},
  contextMenuEntries: {sectionId: 'settings-interactions', targetId: 'context-menu-settings'},
  contextMenuShowTargetLanguage: {sectionId: 'settings-interactions', targetId: 'context-menu-settings'},
  contextMenuShowShortcut: {sectionId: 'settings-interactions', targetId: 'context-menu-settings'},
  disableSelectionTranslator: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorPresentation: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorAutoDismiss: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorMultiClick: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorMode: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorTrigger: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorHotkey: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  customSelectionTranslatorHotkey: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionClickSelectEnabled: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionClickSelectHotkey: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorDelay: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorBidirectional: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionDictionarySource: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionDictionaryRecipe: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionDictionaryWorkspace: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTtsVoices: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTtsMode: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTtsLocalVoice: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTtsRate: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTtsOnlineSources: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTtsOpenAiModel: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTtsOpenAiVoice: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  harness: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  inputBoxTranslationTrigger: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  customInputBoxTranslationHotkey: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationTarget: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationOutputMode: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationInterval: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationModel: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationPrompt: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationSystemPrompt: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationDelimiterEnabled: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationDelimiter: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  writing: {sectionId: 'settings-writing', targetId: 'writing-assistant-settings'},
  glossaryEnabled: {sectionId: 'settings-glossary'},
  glossaryLibraries: {sectionId: 'settings-glossary'},
  siteAdaptation: {sectionId: 'settings-sites', panelId: 'adaptation', targetId: 'site-adaptation-heading'},
  translationCenterServices: {sectionId: 'settings-translation-center'},
  translationCenterSourceLanguage: {sectionId: 'settings-translation-center'},
  translationCenterTargetLanguage: {sectionId: 'settings-translation-center'},
  translationCenterLayout: {sectionId: 'settings-translation-center'},
  vocabularyBookEnabled: {sectionId: 'settings-vocabulary'},
  vocabularyReencounterEnabled: {sectionId: 'settings-vocabulary'},
  privacyProtection: {sectionId: 'settings-advanced', targetId: 'privacy-protection-settings'},
  smartRouting: {sectionId: 'settings-advanced', targetId: 'smart-routing-settings'},
  useCache: {sectionId: 'settings-advanced', targetId: 'translation-cache-settings'},
  translationCacheMaxBytes: {sectionId: 'settings-advanced', targetId: 'translation-cache-settings'},
  translationCacheMaxEntries: {sectionId: 'settings-advanced', targetId: 'translation-cache-settings'},
  maxConcurrentTranslations: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  aiRequestTimeoutMs: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  translationRequestsPerSecond: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  translationRequestsPerMinute: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  serviceRequestLimits: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  modelRequestLimits: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  apiKeyRecoveryMs: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  translationMaxRetries: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  translationBackoffBaseMs: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  translationBackoffMaxMs: {sectionId: 'settings-advanced', targetId: 'request-limits-settings'},
  videoSubtitleAppearance: {sectionId: 'settings-video', targetId: 'video-subtitles-appearance'},
  videoSentenceLearningAppearance: {sectionId: 'settings-video', targetId: 'video-sentence-learning-appearance'},
  videoTranscriptionProvider: {sectionId: 'settings-video', targetId: 'video-subtitles-local'},
  videoNativeAsrBaseUrl: {sectionId: 'settings-video', targetId: 'video-subtitles-local'},
  videoLocalModel: {sectionId: 'settings-video', targetId: 'video-subtitles-local'},
  videoSourceLanguage: {sectionId: 'settings-video', targetId: 'video-subtitles-local'},
};

const DEFAULT_PUBLIC_SNAPSHOT = sanitizeConfigCredentials(normalizeConfig(new Config()));

const MAPPING_DIFF_FIELDS: ReadonlySet<string> = new Set([
  'translationAppearance',
  'bilingualSentenceHighlightAppearance',
  'model',
  'customModel',
  'customModels',
  'modelThinking',
  'smartRouting',
  'serviceRegion',
  'nativeBatchTranslationEnabled',
  'requireApiKey',
  'customBody',
  'proxy',
  'system_role',
  'user_role',
  'documentModel',
  'documentCustomModel',
]);

function countMappingChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): number {
  let count = 0;
  for (const key of Object.keys(before)) {
    if (!jsonValuesEqual(before[key], after[key])) count += 1;
  }
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key)) count += 1;
  }
  return count;
}

function parseDiffKey(diffKey: string): {rootField: string; subKey?: string} {
  const dotIndex = diffKey.indexOf('.');
  if (dotIndex < 0) return {rootField: diffKey};
  return {
    rootField: diffKey.slice(0, dotIndex),
    subKey: diffKey.slice(dotIndex + 1),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 将 diff 项键映射到具体的设置分区和控件锚点。 */
export function resolveModifiedSettingDestination(
  diffKey: string,
  groupId: ConfigDiffGroupId,
): ModifiedSettingDestination {
  const {rootField} = parseDiffKey(diffKey);
  if (Object.hasOwn(EXACT_FIELD_DESTINATIONS, rootField)) {
    return EXACT_FIELD_DESTINATIONS[rootField]!;
  }
  return GROUP_FALLBACK_DESTINATIONS[groupId];
}

function isDestinationBindingModelOverride(
  rootField: string,
  subKey: string | undefined,
  currentConfig?: Config,
): boolean {
  if (!currentConfig) return false;
  if (rootField === 'featureModels') {
    return Object.values(currentConfig.featureModels).some(
      mapping => mapping[services.tongyi] === currentModelIds.tongyiTokenPlan,
    );
  }
  if (!TONGYI_DESTINATION_MODEL_FIELDS.has(rootField) || subKey !== services.tongyi) {
    return false;
  }
  return currentConfig[rootField as 'model' | 'customModel' | 'documentModel' | 'documentCustomModel'][services.tongyi]
    === currentModelIds.tongyiTokenPlan;
}

function resolveCoupledScalarFields(
  rootField: string,
  referenceRecord: Record<string, unknown>,
): readonly (keyof Config)[] {
  if (rootField === 'selectionTranslatorMode') return ['disableSelectionTranslator'];
  if (rootField === 'disableSelectionTranslator') return ['selectionTranslatorMode'];
  if (rootField === 'selectionTranslatorHotkey') return ['selectionTranslatorTrigger'];
  if (rootField === 'selectionTranslatorTrigger') return ['selectionTranslatorHotkey'];
  if (Object.hasOwn(CUSTOM_HOTKEY_PARENT_FIELDS, rootField)) {
    const parents = CUSTOM_HOTKEY_PARENT_FIELDS[rootField]!;
    if (referenceRecord[parents[0]!] === 'custom') return parents;
  }
  return [];
}

/** 判断某一项差异是否允许通过“单项恢复默认”按钮安全复位。 */
export function isSafeResettableDiffKey(
  diffKey: string,
  defaults: Config = new Config(),
  currentConfig?: Config,
): boolean {
  const {rootField, subKey} = parseDiffKey(diffKey);
  if (!rootField || CREDENTIAL_FIELD_SET.has(rootField) || isSensitiveConfigKey(rootField)) return false;
  if (NON_RESETTABLE_FIELDS.has(rootField)) return false;
  if (isDestinationBindingModelOverride(rootField, subKey, currentConfig)) return false;
  const defaultRecord = defaults as unknown as Record<string, unknown>;
  if (!Object.hasOwn(defaultRecord, rootField)) return false;
  if (subKey !== undefined) {
    if (!subKey || isSensitiveConfigKey(subKey)) return false;
    return isPlainRecord(defaultRecord[rootField]);
  }
  return true;
}

/**
 * 为单项恢复默认构建最小字段补丁；拒绝凭据、敏感键、目的地绑定端点与用户自建数据集合。
 * 调用方直接把返回补丁交给 `requestConfigPatch` 即可经权威配置管线持久化。
 */
export function buildSingleFieldResetPatch(
  diffKey: string,
  currentConfig: Config,
  defaults: Config = new Config(),
): Partial<Config> | null {
  if (!isSafeResettableDiffKey(diffKey, defaults, currentConfig)) return null;
  const {rootField, subKey} = parseDiffKey(diffKey);
  const defaultRecord = defaults as unknown as Record<string, unknown>;
  const currentRecord = currentConfig as unknown as Record<string, unknown>;

  if (subKey !== undefined) {
    const defaultMapping = defaultRecord[rootField] as Record<string, unknown>;
    const currentMapping = isPlainRecord(currentRecord[rootField]) ? currentRecord[rootField] : {};
    const nextMapping = cloneConfigValue(currentMapping) as Record<string, unknown>;
    if (Object.hasOwn(defaultMapping, subKey)) {
      nextMapping[subKey] = cloneConfigValue(defaultMapping[subKey]);
    } else {
      delete nextMapping[subKey];
    }
    return {[rootField]: nextMapping} as Partial<Config>;
  }

  const patch: Record<string, unknown> = {
    [rootField]: cloneConfigValue(defaultRecord[rootField]),
  };
  for (const coupledField of resolveCoupledScalarFields(rootField, currentRecord)) {
    patch[coupledField] = cloneConfigValue(defaultRecord[coupledField]);
  }
  return patch as Partial<Config>;
}

/**
 * 为单项恢复默认后的“撤销”操作构建精确恢复补丁，将目标字段还原为重置前的旧值。
 * 与 `buildSingleFieldResetPatch` 共用同一安全守卫；映射子键在提供最新配置时仅合并该子键，避免覆盖其他子键并发改动。
 */
export function buildSingleFieldRestorePatch(
  diffKey: string,
  previousConfig: Config,
  defaults: Config = new Config(),
  currentConfig?: Config,
): Partial<Config> | null {
  if (!isSafeResettableDiffKey(diffKey, defaults, previousConfig)) return null;
  const {rootField, subKey} = parseDiffKey(diffKey);
  const previousRecord = previousConfig as unknown as Record<string, unknown>;

  if (subKey !== undefined) {
    const previousMapping = isPlainRecord(previousRecord[rootField]) ? previousRecord[rootField] : {};
    if (!currentConfig) {
      return {[rootField]: cloneConfigValue(previousMapping)} as Partial<Config>;
    }
    const currentRecord = currentConfig as unknown as Record<string, unknown>;
    const currentMapping = isPlainRecord(currentRecord[rootField]) ? currentRecord[rootField] : {};
    const nextMapping = cloneConfigValue(currentMapping) as Record<string, unknown>;
    if (Object.hasOwn(previousMapping, subKey)) {
      nextMapping[subKey] = cloneConfigValue(previousMapping[subKey]);
    } else {
      delete nextMapping[subKey];
    }
    return {[rootField]: nextMapping} as Partial<Config>;
  }

  const patch: Record<string, unknown> = {
    [rootField]: cloneConfigValue(previousRecord[rootField]),
  };
  for (const coupledField of resolveCoupledScalarFields(rootField, previousRecord)) {
    patch[coupledField] = cloneConfigValue(previousRecord[coupledField]);
  }
  return patch as Partial<Config>;
}

function normalizeFilterText(text: string): string {
  return text.trim().normalize('NFKC').toLocaleLowerCase();
}

function expandSearchField(text: string | undefined, translate?: (value: string) => string): string {
  if (!text) return '';
  return translate ? `${text} ${translate(text)}` : text;
}

/** 按分类与多词关键词筛选已修改设置分组（大小写不敏感、多词 AND 匹配）。 */
export function filterModifiedSettingsGroups(
  groups: readonly ModifiedSettingGroup[],
  options: ModifiedSettingsFilterOptions = {},
): FilteredModifiedSettings {
  const {query = '', groupId = 'all', translate} = options;
  const tokens = normalizeFilterText(query).split(/\s+/u).filter(Boolean);
  const scopedGroups = groupId === 'all'
    ? groups
    : groups.filter(group => group.id === groupId);

  if (tokens.length === 0) {
    return {
      groups: scopedGroups,
      matchedCount: scopedGroups.reduce((total, group) => total + group.items.length, 0),
    };
  }

  const matchedGroups: ModifiedSettingGroup[] = [];
  let matchedCount = 0;

  for (const group of scopedGroups) {
    const groupText = expandSearchField(group.label, translate);
    const matchedItems = group.items.filter(item => {
      const haystack = normalizeFilterText(
        [
          expandSearchField(item.label, translate),
          expandSearchField(item.contextLabel, translate),
          expandSearchField(item.shortLabel, translate),
          groupText,
          expandSearchField(item.before, translate),
          expandSearchField(item.after, translate),
          item.key,
        ].join(' '),
      );
      return tokens.every(token => haystack.includes(token));
    });
    if (matchedItems.length > 0) {
      matchedGroups.push({...group, items: matchedItems});
      matchedCount += matchedItems.length;
    }
  }

  return {groups: matchedGroups, matchedCount};
}

const EMPTY_DIFF_VALUES: ReadonlySet<string> = new Set(['', '未设置', '无']);
const ON_DIFF_VALUES: ReadonlySet<string> = new Set(['开启', '默认开启']);
const OFF_DIFF_VALUES: ReadonlySet<string> = new Set(['关闭']);
const TOGGLE_OPPOSITES: ReadonlyMap<string, string> = new Map([
  ['开启', '关闭'],
  ['关闭', '开启'],
  ['默认开启', '按需开启'],
  ['按需开启', '默认开启'],
  ['未启用', '已启用'],
  ['已启用', '未启用'],
]);
const COMPOSITE_DELIMITERS = [' · ', '；', '、'] as const;
const SUFFIX_STATUS_RE = /^(.+?)(开启|关闭|显示|隐藏)$/u;
const TRUNCATED_SUMMARY_RE = /(?:^\d+\s*项：|等$)/u;

/** 复用 diffLabels 的互斥枚举集合，让复合设置中相邻多槽同时变更时仍能准确配对为 before → after。 */
const ENUM_DOMAIN_LOOKUP: ReadonlyMap<string, readonly string[]> = (() => {
  const index = new Map<string, string[]>();
  const register = (domain: string, labels: Iterable<string>) => {
    for (const label of labels) {
      const existing = index.get(label);
      if (existing) existing.push(domain);
      else index.set(label, [domain]);
    }
  };
  register('video-skin', VIDEO_SUBTITLE_SKIN_LABELS.values());
  register('video-pos', VIDEO_SUBTITLE_POSITION_LABELS.values());
  register('share-theme', SHARE_CARD_THEME_LABELS.values());
  register('share-format', ['自适应', '方形']);
  register('share-font', SHARE_CARD_FONT_SIZE_LABELS.values());
  register('ih-style', INFORMATION_HIGHLIGHT_STYLE_LABELS.values());
  register('ih-color', INFORMATION_HIGHLIGHT_COLOR_LABELS.values());
  register('ih-density', INFORMATION_HIGHLIGHT_DENSITY_LABELS.values());
  register('ih-intensity', INFORMATION_HIGHLIGHT_INTENSITY_LABELS.values());
  register('harness-trigger', HARNESS_TRIGGER_LABELS.values());
  register('harness-depth', ['简洁讲解', '详细讲解']);
  register('harness-level', HARNESS_LEVEL_LABELS.values());
  register('writing-length', WRITING_LENGTH_LABELS.values());
  register('writing-tone', WRITING_TONE_LABELS.values());
  register('video-learn-layout', ['紧凑', '舒适']);
  register('video-learn-pos', VIDEO_LEARNING_POSITION_LABELS.values());
  register('privacy-mode', ['脱敏后翻译', '阻止发送']);
  return index;
})();

const HARNESS_SHORTCUT_DOMAINS: readonly string[] = ['harness-trigger'];

function getEnumDomains(value: string): readonly string[] | undefined {
  return ENUM_DOMAIN_LOOKUP.get(value)
    ?? (value.startsWith('快捷键触发（') ? HARNESS_SHORTCUT_DOMAINS : undefined);
}

function sharesEnumDomain(left: string, right: string): boolean {
  const leftDomains = getEnumDomains(left);
  const rightDomains = getEnumDomains(right);
  return Boolean(leftDomains && rightDomains && leftDomains.some(domain => rightDomains.includes(domain)));
}

function translateCustomModelValue(raw: string, tr: (text: string) => string): string {
  if (raw.startsWith(`${customModelString} · `)) {
    return `${tr(customModelString)}${raw.slice(customModelString.length)}`;
  }
  return tr(raw);
}

function translatePresetSegments(
  segments: readonly ModifiedDiffSegment[],
  tr: (text: string) => string,
): ModifiedDiffSegment[] {
  return segments.map(seg => {
    if (seg.kind === 'changed') {
      return seg.label !== undefined
        ? {kind: 'changed', label: tr(seg.label), before: tr(seg.before), after: tr(seg.after)}
        : {kind: 'changed', before: tr(seg.before), after: tr(seg.after)};
    }
    if (seg.kind === 'added') {
      return seg.label !== undefined
        ? {kind: 'added', label: tr(seg.label), value: tr(seg.value)}
        : {kind: 'added', value: tr(seg.value)};
    }
    return {kind: 'removed', value: tr(seg.value)};
  });
}

function detectCompositeDelimiter(before: string, after: string): string | null {
  if (before.includes(' → ') || after.includes(' → ')) return null;
  if (TRUNCATED_SUMMARY_RE.test(before) || TRUNCATED_SUMMARY_RE.test(after)) return null;
  for (const delimiter of COMPOSITE_DELIMITERS) {
    if (before.includes(delimiter) || after.includes(delimiter)) return delimiter;
  }
  return null;
}

function splitCompositeKeyValue(segment: string): {key: string; value: string} | null {
  const colonIdx = segment.indexOf('：');
  if (colonIdx > 0 && colonIdx < segment.length - 1) {
    return {key: segment.slice(0, colonIdx), value: segment.slice(colonIdx + 1)};
  }
  const spaceIdx = segment.indexOf(' ');
  if (spaceIdx > 0 && spaceIdx < segment.length - 1 && !segment.slice(spaceIdx + 1).startsWith('/')) {
    return {key: segment.slice(0, spaceIdx), value: segment.slice(spaceIdx + 1)};
  }
  const suffixMatch = SUFFIX_STATUS_RE.exec(segment);
  if (suffixMatch) {
    return {key: suffixMatch[1]!, value: suffixMatch[2]!};
  }
  return null;
}

function diffMultisetLists(
  beforeItems: readonly string[],
  afterItems: readonly string[],
): {removed: string[]; added: string[]; sharedCount: number} {
  const afterCounts = new Map<string, number>();
  for (const item of afterItems) {
    afterCounts.set(item, (afterCounts.get(item) ?? 0) + 1);
  }
  const removed: string[] = [];
  const sharedCounts = new Map<string, number>();
  let sharedCount = 0;
  for (const item of beforeItems) {
    const remaining = afterCounts.get(item) ?? 0;
    if (remaining > 0) {
      afterCounts.set(item, remaining - 1);
      sharedCounts.set(item, (sharedCounts.get(item) ?? 0) + 1);
      sharedCount += 1;
    } else {
      removed.push(item);
    }
  }
  const added: string[] = [];
  for (const item of afterItems) {
    const skip = sharedCounts.get(item) ?? 0;
    if (skip > 0) {
      sharedCounts.set(item, skip - 1);
    } else {
      added.push(item);
    }
  }
  return {removed, added, sharedCount};
}

/**
 * 将「默认值 / 当前值」摘要解析为高可读的展示结构：
 * - 普通单值项返回 `scalar`，标出默认是否为空及启停语义；
 * - 复合项（以 ` · ` / `；` / `、` 拼接）自动提取新增、移除、成对变更字段与未变上下文，避免用户在两段长文本里“找不同”；
 * - 如已从真实配置预算出精确段级差异（如模型 Thinking 或截断数组），直接本地化后返回 `segments`。
 */
export function buildModifiedDiffPresentation(
  rawBefore: string,
  rawAfter: string,
  translate?: (text: string) => string,
  presetSegments?: readonly ModifiedDiffSegment[],
): ModifiedDiffPresentation {
  const tr = (text: string): string => (translate ? translate(text) : text);
  if (presetSegments && presetSegments.length > 0) {
    return {
      mode: 'segments',
      segments: translatePresetSegments(presetSegments, tr),
      unchanged: [],
    };
  }

  const scalarFallback = (): ModifiedDiffPresentation => ({
    mode: 'scalar',
    before: tr(rawBefore),
    after: translateCustomModelValue(rawAfter, tr),
    beforeEmpty: EMPTY_DIFF_VALUES.has(rawBefore.trim()),
    stateTone: ON_DIFF_VALUES.has(rawAfter) ? 'on' : OFF_DIFF_VALUES.has(rawAfter) ? 'off' : 'neutral',
  });

  // 如 `contextMenuEntries` 默认值显示为「默认」，而当前值为「全文翻译：关闭、图片翻译：关闭」等键值列表。
  if (rawBefore === '默认' && rawAfter.includes('：')) {
    const rawItems = rawAfter.split('、').map(part => part.trim()).filter(Boolean);
    const segments: ModifiedDiffSegment[] = rawItems.map(part => {
      const kv = splitCompositeKeyValue(part)!;
      const opposite = TOGGLE_OPPOSITES.get(kv.value);
      return opposite
        ? {kind: 'changed', label: tr(kv.key), before: tr(opposite), after: tr(kv.value)}
        : {kind: 'added', label: tr(kv.key), value: tr(kv.value)};
    });
    return {mode: 'segments', segments, unchanged: []};
  }

  const delimiter = detectCompositeDelimiter(rawBefore, rawAfter);
  if (!delimiter) return scalarFallback();

  const beforeParts = rawBefore.split(delimiter).map(part => part.trim()).filter(Boolean);
  const afterParts = rawAfter.split(delimiter).map(part => part.trim()).filter(Boolean);

  const afterCounts = new Map<string, number>();
  for (const part of afterParts) {
    afterCounts.set(part, (afterCounts.get(part) ?? 0) + 1);
  }

  const unchanged: string[] = [];
  const unchangedCounts = new Map<string, number>();
  const removedEntries: Array<{index: number; value: string}> = [];
  for (let i = 0; i < beforeParts.length; i += 1) {
    const part = beforeParts[i]!;
    const remaining = afterCounts.get(part) ?? 0;
    if (remaining > 0) {
      afterCounts.set(part, remaining - 1);
      unchanged.push(part);
      unchangedCounts.set(part, (unchangedCounts.get(part) ?? 0) + 1);
    } else {
      removedEntries.push({index: i, value: part});
    }
  }

  const addedEntries: Array<{index: number; value: string}> = [];
  for (let i = 0; i < afterParts.length; i += 1) {
    const part = afterParts[i]!;
    const skip = unchangedCounts.get(part) ?? 0;
    if (skip > 0) {
      unchangedCounts.set(part, skip - 1);
    } else {
      addedEntries.push({index: i, value: part});
    }
  }

  if (removedEntries.length === 0 && addedEntries.length === 0) return scalarFallback();

  const addedKv = addedEntries.map(entry => splitCompositeKeyValue(entry.value));
  const usedAdded = new Set<number>();
  const segments: ModifiedDiffSegment[] = [];
  const unmatchedRemoved: Array<{index: number; value: string}> = [];

  const findPairIndex = (rem: {index: number; value: string}): {idx: number; label?: string; before: string; after: string} | null => {
    const remKv = splitCompositeKeyValue(rem.value);
    if (remKv) {
      for (let j = 0; j < addedEntries.length; j += 1) {
        if (usedAdded.has(j)) continue;
        const addKv = addedKv[j];
        if (addKv && addKv.key === remKv.key) {
          return {idx: j, label: tr(remKv.key), before: tr(remKv.value), after: tr(addKv.value)};
        }
      }
    }
    const opposite = TOGGLE_OPPOSITES.get(rem.value);
    if (opposite) {
      for (let j = 0; j < addedEntries.length; j += 1) {
        if (!usedAdded.has(j) && addedEntries[j]!.value === opposite) {
          return {idx: j, before: tr(rem.value), after: tr(addedEntries[j]!.value)};
        }
      }
    }
    for (let j = 0; j < addedEntries.length; j += 1) {
      if (!usedAdded.has(j) && sharesEnumDomain(rem.value, addedEntries[j]!.value)) {
        return {idx: j, before: tr(rem.value), after: tr(addedEntries[j]!.value)};
      }
    }
    if (unchanged.length > 0 && beforeParts[rem.index + 1] !== undefined) {
      for (let j = 0; j < addedEntries.length; j += 1) {
        if (
          !usedAdded.has(j)
          && addedEntries[j]!.index === rem.index
          && afterParts[addedEntries[j]!.index + 1] === beforeParts[rem.index + 1]
        ) {
          return {idx: j, before: tr(rem.value), after: tr(addedEntries[j]!.value)};
        }
      }
    }
    return null;
  };

  for (const rem of removedEntries) {
    const matched = findPairIndex(rem);
    if (matched) {
      usedAdded.add(matched.idx);
      segments.push(
        matched.label !== undefined
          ? {kind: 'changed', label: matched.label, before: matched.before, after: matched.after}
          : {kind: 'changed', before: matched.before, after: matched.after},
      );
    } else {
      unmatchedRemoved.push(rem);
    }
  }

  // ` · ` 复合项中嵌套的 `、` 列表（如隐私防护检测类别）按元素展开增删，避免输出两整段长文本。
  const consumedRemoved = new Set<number>();
  if (delimiter === ' · ') {
    for (let i = 0; i < unmatchedRemoved.length; i += 1) {
      const rem = unmatchedRemoved[i]!;
      const remHasList = rem.value.includes('、');
      for (let j = 0; j < addedEntries.length; j += 1) {
        if (usedAdded.has(j)) continue;
        const addVal = addedEntries[j]!.value;
        if (!remHasList && !addVal.includes('、')) continue;
        const nested = diffMultisetLists(
          rem.value.split('、').map(item => item.trim()).filter(Boolean),
          addVal.split('、').map(item => item.trim()).filter(Boolean),
        );
        if (nested.sharedCount > 0) {
          consumedRemoved.add(i);
          usedAdded.add(j);
          for (const item of nested.removed) segments.push({kind: 'removed', value: tr(item)});
          for (const item of nested.added) segments.push({kind: 'added', value: tr(item)});
          break;
        }
      }
    }
  }

  for (let i = 0; i < unmatchedRemoved.length; i += 1) {
    if (consumedRemoved.has(i)) continue;
    const remValue = unmatchedRemoved[i]!.value;
    // 如 `siteAdaptation` 从「开启 · 默认规则」切换为「关闭」时，省略冗余占位词「默认规则」。
    if (remValue === '默认规则' && rawAfter === '关闭') continue;
    segments.push({kind: 'removed', value: tr(remValue)});
  }
  for (let j = 0; j < addedEntries.length; j += 1) {
    if (!usedAdded.has(j)) {
      segments.push({kind: 'added', value: tr(addedEntries[j]!.value)});
    }
  }

  if (unchanged.length === 0 && !segments.some(seg => seg.kind === 'changed')) {
    return scalarFallback();
  }

  return {
    mode: 'segments',
    segments,
    unchanged: unchanged.map(tr),
  };
}

/** 将超长默认值摘要截断到可读长度，避免确认条被超长文本撑破。 */
export function truncateDiffPreview(value: string, maxLength = 42): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength - 1)}…`;
}

function formatCacheMegabytes(bytes: number): string {
  return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
}

function resolveLabelMetadata(
  diffKey: string,
  originalLabel: string,
): {contextLabel?: string; shortLabel?: string; serviceId?: string} {
  const {rootField, subKey} = parseDiffKey(diffKey);
  if (subKey !== undefined && Object.hasOwn(SERVICE_MAPPING_SHORT_LABELS, rootField)) {
    const shortLabel = SERVICE_MAPPING_SHORT_LABELS[rootField]!;
    if (rootField === 'requireApiKey') {
      const parsed = parseApiKeyRequirementKey(subKey);
      if (parsed) {
        const [service, model] = parsed;
        return {
          contextLabel: model ? `${serviceName(service)} · ${model}` : serviceName(service),
          shortLabel,
          serviceId: service,
        };
      }
    }
    return {
      contextLabel: serviceName(subKey),
      shortLabel,
      serviceId: subKey,
    };
  }
  if (Object.hasOwn(CONTEXT_PREFIX_BY_ROOT, rootField)) {
    return {
      contextLabel: CONTEXT_PREFIX_BY_ROOT[rootField]!,
      shortLabel: originalLabel,
    };
  }
  if (Object.hasOwn(SCALAR_SERVICE_AFFINITY, rootField)) {
    return {serviceId: SCALAR_SERVICE_AFFINITY[rootField]!};
  }
  return {};
}

function buildModelThinkingEntryValues(
  beforeMap: Record<string, unknown>,
  afterMap: Record<string, unknown>,
): {before: string; after: string; diffSegments: ModifiedDiffSegment[]} {
  const formatMap = (record: Record<string, unknown>): string => {
    const entries = Object.entries(record);
    return entries.length === 0
      ? '未设置'
      : entries.map(([model, pref]) => `${model}：${MODEL_THINKING_LABELS.get(pref)!}`).join('；');
  };
  const keys = [...new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])];
  const diffSegments: ModifiedDiffSegment[] = [];
  for (const modelKey of keys) {
    const hasBefore = Object.hasOwn(beforeMap, modelKey);
    const hasAfter = Object.hasOwn(afterMap, modelKey);
    if (hasBefore && hasAfter) {
      if (beforeMap[modelKey] !== afterMap[modelKey]) {
        diffSegments.push({
          kind: 'changed',
          label: modelKey,
          before: MODEL_THINKING_LABELS.get(beforeMap[modelKey])!,
          after: MODEL_THINKING_LABELS.get(afterMap[modelKey])!,
        });
      }
    } else if (hasAfter) {
      diffSegments.push({
        kind: 'added',
        label: modelKey,
        value: MODEL_THINKING_LABELS.get(afterMap[modelKey])!,
      });
    } else {
      diffSegments.push({
        kind: 'removed',
        value: `${modelKey}：${MODEL_THINKING_LABELS.get(beforeMap[modelKey])!}`,
      });
    }
  }
  return {
    before: formatMap(beforeMap),
    after: formatMap(afterMap),
    diffSegments,
  };
}

function buildTruncatedArraySegments(
  field: string,
  baselineRecord: Record<string, unknown>,
  currentRecord: Record<string, unknown>,
): ModifiedDiffSegment[] | undefined {
  const isServiceArray = TRUNCATED_SERVICE_ARRAY_FIELDS.has(field);
  const formatItem = (value: unknown): string => (isServiceArray ? serviceName(String(value)) : String(value));
  const beforeItems = (baselineRecord[field] as unknown[]).map(formatItem);
  const afterItems = (currentRecord[field] as unknown[]).map(formatItem);
  const {removed, added} = diffMultisetLists(beforeItems, afterItems);
  if (removed.length === 0 && added.length === 0) return undefined;
  return [
    ...removed.map(value => ({kind: 'removed' as const, value})),
    ...added.map(value => ({kind: 'added' as const, value})),
  ];
}

function clusterByServiceAffinity(items: readonly ModifiedSettingEntry[]): ModifiedSettingEntry[] {
  const globalItems: ModifiedSettingEntry[] = [];
  const serviceBuckets = new Map<string, ModifiedSettingEntry[]>();
  for (const item of items) {
    if (!item.serviceId) {
      globalItems.push(item);
      continue;
    }
    const bucket = serviceBuckets.get(item.serviceId);
    if (bucket) bucket.push(item);
    else serviceBuckets.set(item.serviceId, [item]);
  }
  return [...globalItems, ...[...serviceBuckets.values()].flat()];
}

function orderToolsEntries(items: readonly ModifiedSettingEntry[]): ModifiedSettingEntry[] {
  const core: ModifiedSettingEntry[] = [];
  const documentModels: ModifiedSettingEntry[] = [];
  for (const item of items) {
    if (item.serviceId) documentModels.push(item);
    else core.push(item);
  }
  core.sort((left, right) => {
    const leftRank = TOOLS_PRIORITY_ORDER.get(left.key) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = TOOLS_PRIORITY_ORDER.get(right.key) ?? Number.MAX_SAFE_INTEGER;
    return leftRank - rightRank;
  });
  return [...core, ...clusterByServiceAffinity(documentModels)];
}

function toOverviewEntry(
  change: ConfigDiffItem,
  groupId: ConfigDiffGroupId,
  baseline: Record<string, unknown>,
  current: Record<string, unknown>,
  defaults: Config,
  currentModel: Config,
): ModifiedSettingEntry {
  const {rootField, subKey} = parseDiffKey(change.key);
  const metadata = resolveLabelMetadata(change.key, change.label);

  let before = change.before;
  let after = change.after;
  let diffSegments: readonly ModifiedDiffSegment[] | undefined;

  if (rootField === 'translationCacheMaxBytes') {
    before = formatCacheMegabytes(baseline.translationCacheMaxBytes as number);
    after = formatCacheMegabytes(current.translationCacheMaxBytes as number);
  } else if ((rootField === 'model' || rootField === 'documentModel') && subKey !== undefined && after === customModelString) {
    const customMap = (rootField === 'model' ? current.customModel : current.documentCustomModel) as Record<string, string | undefined>;
    const customName = customMap[subKey]?.trim();
    if (customName) after = `${customModelString} · ${customName}`;
  } else if (rootField === 'modelThinking' && subKey !== undefined) {
    const baselineThinking = baseline.modelThinking as Record<string, Record<string, unknown> | undefined>;
    const currentThinking = current.modelThinking as Record<string, Record<string, unknown> | undefined>;
    const detail = buildModelThinkingEntryValues(
      baselineThinking[subKey] ?? {},
      currentThinking[subKey] ?? {},
    );
    before = detail.before;
    after = detail.after;
    diffSegments = detail.diffSegments;
  } else if (
    (TRUNCATED_SUMMARY_RE.test(before) || TRUNCATED_SUMMARY_RE.test(after))
    && (TRUNCATED_SERVICE_ARRAY_FIELDS.has(change.key) || TRUNCATED_PLAIN_ARRAY_FIELDS.has(change.key))
  ) {
    diffSegments = buildTruncatedArraySegments(change.key, baseline, current);
  }

  return {
    key: change.key,
    label: change.label,
    ...(metadata.contextLabel !== undefined ? {contextLabel: metadata.contextLabel} : {}),
    ...(metadata.shortLabel !== undefined ? {shortLabel: metadata.shortLabel} : {}),
    ...(metadata.serviceId !== undefined ? {serviceId: metadata.serviceId} : {}),
    before,
    after,
    ...(diffSegments !== undefined ? {diffSegments} : {}),
    destination: resolveModifiedSettingDestination(change.key, groupId),
    canReset: isSafeResettableDiffKey(change.key, defaults, currentModel),
  };
}

function toOverviewEntries(
  diff: ConfigDiffResult,
  baseline: Record<string, unknown>,
  current: Record<string, unknown>,
  defaults: Config,
  currentModel: Config,
): ModifiedSettingsOverview {
  const groups: ModifiedSettingGroup[] = diff.groups.map(group => {
    const rawItems = group.changes.map(change => toOverviewEntry(change, group.id, baseline, current, defaults, currentModel));
    const items = group.id === 'translationServices'
      ? clusterByServiceAffinity(rawItems)
      : group.id === 'tools'
        ? orderToolsEntries(rawItems)
        : rawItems;
    return {
      id: group.id,
      label: group.label,
      items,
    };
  });
  return {
    count: diff.changeCount,
    groups,
  };
}

/**
 * 基于 `buildConfigDiff(new Config(), currentConfig)` 生成脱敏后的非默认配置概览。
 * 凭据与敏感键在比较前已彻底剥离，永不向界面暴露原始 Token 或 API Key。
 */
export function buildModifiedSettingsOverview(
  currentConfig: unknown,
  defaultConfig?: Config,
): ModifiedSettingsOverview {
  const defaults = defaultConfig ?? new Config();
  const baseline = defaultConfig
    ? sanitizeConfigCredentials(normalizeConfig(defaultConfig))
    : DEFAULT_PUBLIC_SNAPSHOT;
  const normalizedModel = normalizeConfig(currentConfig);
  const normalizedCurrent = sanitizeConfigCredentials(normalizedModel);
  const diff = buildConfigDiff(baseline, normalizedCurrent);
  return toOverviewEntries(diff, baseline, normalizedCurrent, defaults, normalizedModel);
}

let cachedModifiedDefault: Config | undefined;
let cachedModifiedRawRefs: Map<string, unknown> | undefined;
let cachedModifiedNormalized: Record<string, unknown> | undefined;
let cachedModifiedFieldCounts: Map<string, number> | undefined;
let cachedModifiedTotal = 0;

/**
 * 轻量统计与默认配置的差异条目数，跳过人类可读格式化、分组排序与跳转锚点构造，
 * 按顶层字段引用增量缓存，专供 Options 侧栏徽标在每次配置变更时快速更新，并与 `buildModifiedSettingsOverview().count` 严格等价。
 */
export function countModifiedSettings(
  currentConfig: unknown,
  defaultConfig?: Config,
): number {
  const isPlain = currentConfig !== null && typeof currentConfig === 'object' && !Array.isArray(currentConfig);
  if (isPlain && defaultConfig === cachedModifiedDefault && cachedModifiedRawRefs && cachedModifiedNormalized && cachedModifiedFieldCounts) {
    const raw = currentConfig as Record<string, unknown>;
    const rawKeys = Object.keys(raw);
    if (rawKeys.length === cachedModifiedRawRefs.size) {
      let unchanged = true;
      for (const key of rawKeys) {
        if (!cachedModifiedRawRefs.has(key) || !Object.is(raw[key], cachedModifiedRawRefs.get(key))) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return cachedModifiedTotal;
    }
  }

  const baseline = (defaultConfig
    ? sanitizeConfigCredentials(normalizeConfig(defaultConfig))
    : DEFAULT_PUBLIC_SNAPSHOT) as unknown as Record<string, unknown>;
  const current = sanitizeConfigCredentials(normalizeConfig(currentConfig)) as unknown as Record<string, unknown>;

  let changeCount = 0;
  const fieldCounts = new Map<string, number>();
  const visited = new Set<string>();
  const visit = (field: string): void => {
    if (visited.has(field) || EXCLUDED_DIFF_FIELDS.has(field)) return;
    visited.add(field);
    const before = baseline[field];
    const after = current[field];
    const delta = jsonValuesEqual(before, after)
      ? 0
      : MAPPING_DIFF_FIELDS.has(field)
        ? countMappingChanges(before as Record<string, unknown>, after as Record<string, unknown>)
        : 1;
    fieldCounts.set(field, delta);
    changeCount += delta;
  };
  for (const field of Object.keys(baseline)) visit(field);
  for (const field of Object.keys(current)) visit(field);

  if (isPlain) {
    const raw = currentConfig as Record<string, unknown>;
    const nextRefs = new Map<string, unknown>();
    for (const key of Object.keys(raw)) nextRefs.set(key, raw[key]);
    cachedModifiedDefault = defaultConfig;
    cachedModifiedRawRefs = nextRefs;
    cachedModifiedNormalized = current;
    cachedModifiedFieldCounts = fieldCounts;
    cachedModifiedTotal = changeCount;
  }
  return changeCount;
}
