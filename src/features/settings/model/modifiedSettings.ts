/**
 * @file src/features/settings/model/modifiedSettings.ts
 * 文件职责：复用现有配置差异引擎（diff.ts）与默认配置模型（new Config()），生成面向用户的非默认设置概览、筛选搜索结果、跳转定位信息与安全单项复位/撤销补丁。
 * 主要内容：基于脱敏公开配置构建与默认值的分组差异，支持分类与多词关键词筛选、默认值摘要截断，把差异键映射到具体 Options 分区/锚点，并严格拒绝凭据、敏感键与用户自建数据集合（词库/自定义服务/规则集）的单项重置与撤销。
 * 模块边界：零 DOM 与浏览器存储依赖的纯算法模块；不读取 browser.storage，也不直接修改传入配置对象。
 */
import {currentModelIds, services} from '@/src/core/config/catalog';
import {
  buildConfigDiff,
  type ConfigDiffGroupId,
  type ConfigDiffItem,
  type ConfigDiffResult,
} from '@/src/core/config/diff';
import {
  CONFIG_CREDENTIAL_FIELDS,
  isSensitiveConfigKey,
  sanitizeConfigCredentials,
} from '@/src/core/config/credentials';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {cloneConfigValue} from '@/src/core/config/model/clone';

export interface ModifiedSettingDestination {
  readonly sectionId: string;
  readonly targetId?: string;
  readonly panelId?: string;
}

export interface ModifiedSettingEntry {
  readonly key: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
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
 * 避免误操作丢失术语库、自定义服务、站点适配、样式方案或触发凭据解绑永久清除已保存 API Key。
 */
const NON_RESETTABLE_FIELDS: ReadonlySet<string> = new Set([
  'glossaryLibraries',
  'customOpenAIProviders',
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
  'imageTranslationMangaSites',
  'requestHeaderRules',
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
  imageTranslationService: {sectionId: 'settings-general', targetId: 'feature-services'},
  areaTranslationService: {sectionId: 'settings-general', targetId: 'feature-services'},
  featureModels: {sectionId: 'settings-general', targetId: 'feature-services'},
  style: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  matchSourceFont: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  browserDefaultTranslationFont: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  translationBeforeOriginal: {sectionId: 'settings-interface', targetId: 'translation-style-settings'},
  translationAppearance: {sectionId: 'settings-interface', targetId: 'translation-appearance-panel'},
  interfaceSkin: {sectionId: 'settings-interface', panelId: 'skin'},
  interfaceSkinMode: {sectionId: 'settings-interface', panelId: 'skin'},
  translationLoadingStyle: {sectionId: 'settings-interface', panelId: 'motion'},
  animations: {sectionId: 'settings-interface', panelId: 'motion'},
  interfaceVisibility: {sectionId: 'settings-interface', panelId: 'layout'},
  popupModuleOrder: {sectionId: 'settings-interface', panelId: 'layout'},
  popupQuickFeatureVisibility: {sectionId: 'settings-interface', panelId: 'layout'},
  popupQuickFeatureOrder: {sectionId: 'settings-interface', panelId: 'layout'},
  translationSidepanelScope: {sectionId: 'settings-interface', panelId: 'layout'},
  interfaceFont: {sectionId: 'settings-interface', panelId: 'font'},
  floatingBallHotkey: {sectionId: 'settings-translation', targetId: 'full-page-settings'},
  customFloatingBallHotkey: {sectionId: 'settings-translation', targetId: 'full-page-settings'},
  fullPageTranslationMode: {sectionId: 'settings-translation', targetId: 'full-page-settings'},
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
  disableSelectionTranslator: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorPresentation: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorAutoDismiss: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorMode: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorTrigger: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  selectionTranslatorHotkey: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
  customSelectionTranslatorHotkey: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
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
  inputBoxTranslationTrigger: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  customInputBoxTranslationHotkey: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationTarget: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationOutputMode: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationInterval: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationModel: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationPrompt: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  inputBoxTranslationSystemPrompt: {sectionId: 'settings-writing', targetId: 'input-translation-settings'},
  writing: {sectionId: 'settings-writing', targetId: 'writing-assistant-settings'},
  glossaryEnabled: {sectionId: 'settings-glossary'},
  glossaryLibraries: {sectionId: 'settings-glossary'},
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
  videoSourceLanguage: {sectionId: 'settings-video', targetId: 'video-subtitles-local'},
};

const DEFAULT_PUBLIC_SNAPSHOT = sanitizeConfigCredentials(normalizeConfig(new Config()));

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
    const groupText = translate ? `${group.label} ${translate(group.label)}` : group.label;
    const matchedItems = group.items.filter(item => {
      const haystack = normalizeFilterText(
        translate
          ? `${item.label} ${translate(item.label)} ${groupText} ${item.before} ${translate(item.before)} ${item.after} ${translate(item.after)} ${item.key}`
          : `${item.label} ${groupText} ${item.before} ${item.after} ${item.key}`,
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

/** 将超长默认值摘要截断到可读长度，避免确认条被超长文本撑破。 */
export function truncateDiffPreview(value: string, maxLength = 42): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength - 1)}…`;
}

function toOverviewEntries(
  diff: ConfigDiffResult,
  defaults: Config,
  currentConfig: Config,
): ModifiedSettingsOverview {
  const groups: ModifiedSettingGroup[] = diff.groups.map(group => ({
    id: group.id,
    label: group.label,
    items: group.changes.map((change: ConfigDiffItem) => ({
      key: change.key,
      label: change.label,
      before: change.before,
      after: change.after,
      destination: resolveModifiedSettingDestination(change.key, group.id),
      canReset: isSafeResettableDiffKey(change.key, defaults, currentConfig),
    })),
  }));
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
  return toOverviewEntries(diff, defaults, normalizedModel);
}
