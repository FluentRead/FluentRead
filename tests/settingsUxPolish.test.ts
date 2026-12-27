/**
 * @file tests/settingsUxPolish.test.ts
 * 文件职责：验证设置中心体验升级纯领域模块与八语言文案的完整行为及四维 100% 覆盖率。
 * 主要内容：覆盖多词模糊与拼音评分（searchScoring）、46 项高频控件锚点与跨语言恢复（navigation）、脱敏非默认差异概览/筛选/单项安全重置与撤销（modifiedSettings）、密钥后 AI 讲解与写作自动分配提示（serviceAiAssignNudge）以及八语言文案键与占位符一致性。
 * 模块边界：纯领域单元测试与静态锚点契约校验；Vue 组件交互生命周期由 settingsUxPolishUi.test.ts 负责。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {currentModelIds, customModelString, services} from '@/src/core/config/catalog';
import {serviceName} from '@/src/core/config/diffLabels';
import {createApiKeyRequirementKey} from '@/src/core/config/validation';
import {
  fuzzyTermSubsequenceScore,
  normalizeSearchQuery,
  rankSearchEntries,
  scoreSearchFields,
  scoreTokenAgainstField,
  tokenizeSearchQuery,
} from '@/src/features/settings/model/searchScoring';
import {
  filterNavigationItems,
  filterSettingsSearchTargets,
  isUiLanguageSearch,
  prepareOptionsSearchQuery,
  settingsSearchTargets,
} from '@/src/features/settings/model/navigation';
import {
  buildModifiedDiffPresentation,
  buildModifiedSettingsOverview,
  buildSingleFieldResetPatch,
  buildSingleFieldRestorePatch,
  countModifiedSettings,
  filterModifiedSettingsGroups,
  isSafeResettableDiffKey,
  resolveModifiedSettingDestination,
  truncateDiffPreview,
} from '@/src/features/settings/model/modifiedSettings';
import {
  applyAiAssignNudge,
  evaluateAiAssignNudge,
} from '@/src/features/settings/model/serviceAiAssignNudge';
import {
  settingsUxPolishChineseMessages,
  settingsUxPolishMessages,
} from '@/src/core/i18n/messages/settingsUxPolish';
import type {UiLanguage} from '@/src/core/i18n/types';

function readProjectFile(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8');
}

describe('settings search scoring (searchScoring.ts)', () => {
  it('normalizes NFKC width/case and tokenizes multi-word queries cleanly', () => {
    expect(normalizeSearchQuery('  ＤｅｅｐＳｅｅｋ  Key  ')).toBe('deepseek  key');
    expect(tokenizeSearchQuery('')).toEqual([]);
    expect(tokenizeSearchQuery('alt+k   +++')).toEqual([
      {raw: 'alt+k', compact: 'altk'},
      {raw: '+++', compact: '+++'},
    ]);
  });

  it('scores single-term fuzzy subsequences while preventing noisy false positives', () => {
    expect(fuzzyTermSubsequenceScore('a', 'abc')).toBe(0);
    expect(fuzzyTermSubsequenceScore('longer', 'short')).toBe(0);
    expect(fuzzyTermSubsequenceScore('xyz', 'deepseek')).toBe(0);
    expect(fuzzyTermSubsequenceScore('lang', 'floating')).toBe(0);
    expect(fuzzyTermSubsequenceScore('lang', 'loading')).toBe(0);
    expect(fuzzyTermSubsequenceScore('dpsek', 'deepseek')).toBeGreaterThan(0);
    expect(fuzzyTermSubsequenceScore('wbdv', 'webdav')).toBeGreaterThan(0);
    expect(fuzzyTermSubsequenceScore('abcde', 'axbxcxdxexf')).toBe(0);
    expect(fuzzyTermSubsequenceScore('双语高亮', '双语逐句高亮')).toBeGreaterThan(0);
    expect(fuzzyTermSubsequenceScore('高亮', '双语高亮')).toBeGreaterThan(0);
    expect(fuzzyTermSubsequenceScore('双语', '双语逐句高亮样式扩展长词')).toBe(0);
  });

  it('scores exact, term-exact, prefix, substring, fuzzy and cache-eviction paths', () => {
    const token = tokenizeSearchQuery('webdav')[0]!;
    expect(scoreTokenAgainstField(token, '', 40)).toBe(0);
    expect(scoreTokenAgainstField(token, '   ', 40)).toBe(0);
    expect(scoreTokenAgainstField(token, 'WebDAV', 40)).toBe(100);
    expect(scoreTokenAgainstField(token, '云同步、WebDAV、Google Drive', 40)).toBe(94);
    expect(scoreTokenAgainstField(token, 'WebDAV 备份', 40)).toBe(94);
    expect(scoreTokenAgainstField(tokenizeSearchQuery('webd')[0]!, 'WebDAV 备份', 40)).toBe(78);
    expect(scoreTokenAgainstField(tokenizeSearchQuery('webd')[0]!, '同步 WebDAV 备份', 40)).toBe(74);
    expect(scoreTokenAgainstField(tokenizeSearchQuery('dav')[0]!, '同步 WebDAV 备份', 40)).toBe(58);
    expect(scoreTokenAgainstField(tokenizeSearchQuery('wbdv')[0]!, '云同步、WebDAV', 40)).toBeGreaterThan(0);
    expect(scoreTokenAgainstField(tokenizeSearchQuery('dpsek')[0]!, 'deepseek deepseekx', 40)).toBeGreaterThan(0);
    expect(scoreTokenAgainstField(tokenizeSearchQuery('wbdv')[0]!, '完全无关词组', 40)).toBe(0);
    expect(scoreTokenAgainstField(tokenizeSearchQuery('ab')[0]!, 'ab-cd abcd', 40)).toBe(78);
    // Repeated hits exercise cache lookup, and >1024 unique fields exercise cache eviction.
    expect(scoreTokenAgainstField(token, 'WebDAV', 40)).toBe(100);
    for (let i = 0; i < 1030; i += 1) {
      scoreTokenAgainstField(token, `unique-field-${i} · `, 10);
    }
    expect(scoreTokenAgainstField(token, 'WebDAV', 40)).toBe(100);
  });

  it('applies multi-token AND semantics and preserves tie/pin ordering', () => {
    expect(scoreSearchFields([], [{text: 'OpenAI', weight: 40}])).toBe(0);
    const items = [
      {id: 'a', label: '缓存设置', terms: 'cache clear'},
      {id: 'b', label: '云同步', terms: 'webdav google drive'},
      {id: 'c', label: '通用设置', terms: 'general theme'},
    ];
    expect(rankSearchEntries(items, [], item => [{text: item.label, weight: 40}])).toEqual([]);
    const ranked = rankSearchEntries(
      items,
      tokenizeSearchQuery('webdav drive'),
      item => [{text: item.label, weight: 40}, {text: item.terms, weight: 30}],
      item => item.id === 'c',
    );
    expect(ranked.map(item => item.id)).toEqual(['c', 'b']);

    const tied = rankSearchEntries(
      [{id: 'first', label: '测试'}, {id: 'second', label: '测试'}],
      tokenizeSearchQuery('测试'),
      item => [{text: item.label, weight: 40}],
    );
    expect(tied.map(item => item.id)).toEqual(['first', 'second']);

    const customNavItems = filterNavigationItems('自定义面板', [{
      id: 'settings-custom-unregistered',
      icon: 'Setting',
      label: '自定义面板',
      description: '自定义描述',
      group: '基础配置',
      heading: '自定义标题',
      summary: '自定义摘要',
      kicker: '自定义',
      title: '自定义',
      detail: '自定义详情',
      searchDescription: '自定义搜索',
    }]);
    expect(customNavItems.map(item => item.id)).toEqual(['settings-custom-unregistered']);
  });
});

describe('expanded Options search targets & multi-token fuzzy/pinyin search', () => {
  it('provides 40+ unique high-frequency targets backed by real DOM anchors', () => {
    expect(settingsSearchTargets.length).toBeGreaterThanOrEqual(45);
    expect(new Set(settingsSearchTargets.map(item => item.id)).size).toBe(settingsSearchTargets.length);

    const uiSources = [
      'src/features/settings/ui/SettingsSections.vue',
      'src/features/settings/ui/services/ServiceCatalog.vue',
      'src/features/settings/ui/TranslationStyleSettings.vue',
      'src/features/settings/ui/InterfaceSettings.vue',
      'src/features/settings/ui/SentenceHighlightStyleSettings.vue',
      'src/features/settings/ui/InformationHighlightSettings.vue',
      'src/features/settings/ui/WritingSettings.vue',
      'src/features/settings/ui/ScenarioPresetsSettings.vue',
      'src/features/settings/ui/VideoSentenceLearningAppearanceSettings.vue',
      'src/features/settings/ui/SitePreferencesSettings.vue',
      'src/features/settings/ui/SiteAdaptationSettings.vue',
      'src/features/settings/ui/services/SmartRoutingSettings.vue',
      'src/features/settings/ui/EdgeAiResourceHub.vue',
      'src/features/settings/ui/CloudConfigBackup.vue',
      'src/features/settings/ui/ConfigManagement.vue',
    ].map(readProjectFile).join('\n');

    for (const target of settingsSearchTargets) {
      const hasExactId = uiSources.includes(`id="${target.targetId}"`)
        || (target.targetId === 'interface-font-inter' && uiSources.includes(':id="`interface-font-${font.value}`"'));
      expect(hasExactId, `missing DOM anchor #${target.targetId} for ${target.id}`).toBe(true);
    }
  });

  it('finds controls via multi-token, fuzzy typo and pinyin queries while keeping language recovery first', () => {
    expect(filterSettingsSearchTargets('shense zhuti')[0]?.id).toBe('theme-mode');
    expect(filterSettingsSearchTargets('dpsek key').map(item => item.id)).toContain('service-api-key');
    expect(filterSettingsSearchTargets('kjj').map(item => item.id)).toContain('full-page-hotkey');
    expect(filterSettingsSearchTargets('webdav sync')[0]?.id).toBe('cloud-sync');
    expect(filterSettingsSearchTargets('huancun')[0]?.id).toBe('translation-cache');
    expect(filterSettingsSearchTargets('ollama')[0]?.id).toBe('service-local-offline');
    expect(filterSettingsSearchTargets('whisper asr')[0]?.id).toBe('video-local-asr');
    expect(filterSettingsSearchTargets('shuyuku')[0]?.id).toBe('glossary-library');
    expect(filterNavigationItems('kjj').map(item => item.id)).toContain('settings-translation');
    expect(filterNavigationItems('yuntongbu').map(item => item.id)).toContain('settings-data');

    const prepared = prepareOptionsSearchQuery('  Language  ');
    expect(prepared.normalized).toBe('language');
    expect(prepared.languageSearch).toBe(true);
    expect(isUiLanguageSearch('言語')).toBe(true);
  });
});

describe('modified settings overview & safe single-field reset (modifiedSettings.ts)', () => {
  it('returns zero changes for default config and never leaks raw credentials/tokens', () => {
    const defaults = new Config();
    expect(buildModifiedSettingsOverview(defaults)).toEqual({count: 0, groups: []});
    expect(countModifiedSettings(defaults)).toBe(0);

    const withSecrets = new Config();
    withSecrets.token.deepseek = 'sk-secret-raw-token-12345';
    withSecrets.apiKeys.openai = ['sk-openai-secret-99999'];
    withSecrets.secret.aliyunTranslation = 'super-secret-value';
    withSecrets.customHeaders.openai = '{"Authorization":"Bearer sk-hidden"}';
    withSecrets.theme = 'dark';
    withSecrets.display = 0;

    const overview = buildModifiedSettingsOverview(withSecrets);
    expect(overview.count).toBe(2);
    const serialized = JSON.stringify(overview);
    expect(serialized).not.toContain('sk-secret-raw-token');
    expect(serialized).not.toContain('sk-openai-secret');
    expect(serialized).not.toContain('super-secret-value');
    expect(serialized).not.toContain('sk-hidden');
  });

  it('maps modified keys to concrete destinations and marks collection fields non-resettable', () => {
    const modified = new Config();
    modified.theme = 'dark';
    modified.selectionTranslatorMultiClick = false;
    modified.translationAppearance = {...modified.translationAppearance, fontScale: 115};
    modified.smartRouting = {...modified.smartRouting, enabled: true};
    modified.alwaysTranslateDomains = ['example.com'];
    modified.proxy = {...modified.proxy, deepseek: 'https://proxy.example.com/v1'};

    const overview = buildModifiedSettingsOverview(modified, new Config());
    const entries = overview.groups.flatMap(group => group.items);
    const byKey = new Map(entries.map(item => [item.key, item]));

    expect(byKey.get('theme')).toMatchObject({
      destination: {sectionId: 'settings-general', targetId: 'theme-mode-setting'},
      canReset: true,
    });
    expect(byKey.get('selectionTranslatorMultiClick')).toMatchObject({
      destination: {sectionId: 'settings-selection', targetId: 'selection-trigger-settings'},
      before: '开启',
      after: '关闭',
      canReset: true,
    });
    expect(byKey.get('translationAppearance.fontScale')).toMatchObject({
      destination: {sectionId: 'settings-interface', targetId: 'translation-appearance-panel'},
      canReset: true,
    });
    expect(byKey.get('smartRouting.enabled')).toMatchObject({
      destination: {sectionId: 'settings-advanced', targetId: 'smart-routing-settings'},
      canReset: true,
    });
    expect(byKey.get('alwaysTranslateDomains')).toMatchObject({
      destination: {sectionId: 'settings-sites', panelId: 'rules'},
      canReset: false,
    });
    expect(byKey.get('proxy.deepseek')).toMatchObject({
      destination: {sectionId: 'settings-services'},
      canReset: false,
    });
    expect(resolveModifiedSettingDestination('unknownCustomField', 'advanced')).toEqual({
      sectionId: 'settings-advanced',
    });
  });

  it('protects destination-binding endpoints, Tongyi token-plan overrides and user site/header lists from single-field reset', () => {
    const current = new Config();
    current.proxy = {...current.proxy, openai: 'https://proxy.example.com/v1'};
    current.newApiUrl = 'https://newapi.example.com/v1';
    current.deeplApiPlan = 'pro';
    current.minimaxRegion = 'global';
    current.mimoRegion = 'sgp';
    current.informationHighlightEnabledDomains = ['example.com'];
    current.informationHighlightDisabledDomains = ['muted.example.com'];
    current.requestHeaderRules = [{domain: 'example.com', removeOrigin: true, removeReferer: false}];
    current.model = {...current.model, [services.tongyi]: currentModelIds.tongyiTokenPlan, [services.openai]: 'gpt-4.1'};
    current.featureModels = {...current.featureModels, hover: {[services.tongyi]: currentModelIds.tongyiTokenPlan}};

    for (const protectedKey of [
      'proxy.openai',
      'custom',
      'newApiUrl',
      'azureOpenaiEndpoint',
      'deeplx',
      'deeplApiPlan',
      'serviceRegion.aliyunTranslation',
      'minimaxBillingPlan',
      'minimaxRegion',
      'mimoBillingPlan',
      'mimoRegion',
      'informationHighlightEnabledDomains',
      'informationHighlightDisabledDomains',
      'requestHeaderRules',
    ]) {
      expect(isSafeResettableDiffKey(protectedKey, new Config(), current), protectedKey).toBe(false);
      expect(buildSingleFieldResetPatch(protectedKey, current), protectedKey).toBeNull();
    }

    // Tongyi Token Plan 模型覆盖会触发目的地解绑，禁止单项复位；普通模型覆盖保持可复位。
    expect(isSafeResettableDiffKey(`model.${services.tongyi}`, new Config(), current)).toBe(false);
    expect(buildSingleFieldResetPatch(`model.${services.tongyi}`, current)).toBeNull();
    expect(isSafeResettableDiffKey('featureModels', new Config(), current)).toBe(false);
    expect(isSafeResettableDiffKey(`model.${services.openai}`, new Config(), current)).toBe(true);

    const safeTongyi = new Config();
    safeTongyi.model = {...safeTongyi.model, [services.tongyi]: 'qwen-plus'};
    expect(isSafeResettableDiffKey(`model.${services.tongyi}`, new Config(), safeTongyi)).toBe(true);
    expect(isSafeResettableDiffKey('featureModels', new Config(), safeTongyi)).toBe(true);

    const overview = buildModifiedSettingsOverview(current);
    const byKey = new Map(overview.groups.flatMap(group => group.items).map(item => [item.key, item]));
    expect(byKey.get(`model.${services.tongyi}`)?.canReset).toBe(false);
    expect(byKey.get('featureModels')?.canReset).toBe(false);
    expect(byKey.get(`model.${services.openai}`)?.canReset).toBe(true);
  });

  it('builds safe single-field reset & restore patches for scalar, coupled, custom hotkey and mapping keys', () => {
    const defaults = new Config();
    const current = new Config();
    current.theme = 'dark';
    current.selectionTranslatorMode = 'bilingual';
    current.disableSelectionTranslator = false;
    current.selectionTranslatorTrigger = 'Alt';
    current.selectionTranslatorHotkey = 'Alt';
    current.hotkey = 'custom';
    current.customHotkey = 'Alt+Q';
    current.translationAppearance = {...current.translationAppearance, fontScale: 120};
    current.model = {...current.model, customSub: 'custom-v1', openai: 'gpt-4.1'};

    expect(buildSingleFieldResetPatch('theme', current)).toEqual({theme: defaults.theme});
    expect(buildSingleFieldResetPatch('selectionTranslatorMode', current)).toEqual({
      selectionTranslatorMode: defaults.selectionTranslatorMode,
      disableSelectionTranslator: defaults.disableSelectionTranslator,
    });
    // 双向联动：单独重置 disableSelectionTranslator 必须同步重置 selectionTranslatorMode，否则会被 normalizeConfig 覆写回原值。
    const resetDisableSel = buildSingleFieldResetPatch('disableSelectionTranslator', current);
    expect(resetDisableSel).toEqual({
      disableSelectionTranslator: defaults.disableSelectionTranslator,
      selectionTranslatorMode: defaults.selectionTranslatorMode,
    });
    expect(normalizeConfig({...current, ...resetDisableSel}).disableSelectionTranslator).toBe(defaults.disableSelectionTranslator);
    expect(buildSingleFieldRestorePatch('disableSelectionTranslator', current)).toEqual({
      disableSelectionTranslator: false,
      selectionTranslatorMode: 'bilingual',
    });

    // 双向联动：selectionTranslatorHotkey <-> selectionTranslatorTrigger。
    const resetSelHotkey = buildSingleFieldResetPatch('selectionTranslatorHotkey', current);
    expect(resetSelHotkey).toEqual({
      selectionTranslatorHotkey: defaults.selectionTranslatorHotkey,
      selectionTranslatorTrigger: defaults.selectionTranslatorTrigger,
    });
    expect(normalizeConfig({...current, ...resetSelHotkey}).selectionTranslatorHotkey).toBe(defaults.selectionTranslatorHotkey);
    expect(buildSingleFieldRestorePatch('selectionTranslatorHotkey', current)).toEqual({
      selectionTranslatorHotkey: 'Alt',
      selectionTranslatorTrigger: 'Alt',
    });
    expect(buildSingleFieldResetPatch('selectionTranslatorTrigger', current)).toEqual({
      selectionTranslatorTrigger: defaults.selectionTranslatorTrigger,
      selectionTranslatorHotkey: defaults.selectionTranslatorHotkey,
    });
    expect(buildSingleFieldRestorePatch('selectionTranslatorTrigger', current)).toEqual({
      selectionTranslatorTrigger: 'Alt',
      selectionTranslatorHotkey: 'Alt',
    });

    // custom*Hotkey：父字段为 'custom' 时同步复位与撤销，非 'custom' 时仅处理该自定义键。
    expect(buildSingleFieldResetPatch('customHotkey', current)).toEqual({
      customHotkey: defaults.customHotkey,
      hotkey: defaults.hotkey,
    });
    expect(buildSingleFieldRestorePatch('customHotkey', current)).toEqual({
      customHotkey: 'Alt+Q',
      hotkey: 'custom',
    });
    const customSel = new Config();
    customSel.selectionTranslatorTrigger = 'custom';
    customSel.selectionTranslatorHotkey = 'custom';
    customSel.customSelectionTranslatorHotkey = 'Alt+S';
    expect(buildSingleFieldResetPatch('customSelectionTranslatorHotkey', customSel)).toEqual({
      customSelectionTranslatorHotkey: defaults.customSelectionTranslatorHotkey,
      selectionTranslatorTrigger: defaults.selectionTranslatorTrigger,
      selectionTranslatorHotkey: defaults.selectionTranslatorHotkey,
    });
    expect(buildSingleFieldRestorePatch('customSelectionTranslatorHotkey', customSel)).toEqual({
      customSelectionTranslatorHotkey: 'Alt+S',
      selectionTranslatorTrigger: 'custom',
      selectionTranslatorHotkey: 'custom',
    });
    const inactiveCustomHotkey = new Config();
    inactiveCustomHotkey.hotkey = 'Control';
    inactiveCustomHotkey.customHotkey = 'Alt+Q';
    expect(buildSingleFieldResetPatch('customHotkey', inactiveCustomHotkey)).toEqual({
      customHotkey: defaults.customHotkey,
    });
    expect(buildSingleFieldRestorePatch('customHotkey', inactiveCustomHotkey)).toEqual({
      customHotkey: 'Alt+Q',
    });

    const appearancePatch = buildSingleFieldResetPatch('translationAppearance.fontScale', current);
    expect(appearancePatch?.translationAppearance?.fontScale).toBe(defaults.translationAppearance.fontScale);

    const modelPatch = buildSingleFieldResetPatch('model.customSub', current);
    expect(modelPatch?.model).toBeDefined();
    expect('customSub' in (modelPatch?.model ?? {})).toBe(false);

    // Handle malformed non-record current mapping gracefully.
    const brokenMapping = Object.assign(new Config(), {model: null});
    expect(buildSingleFieldResetPatch('model.customSub', brokenMapping as unknown as Config)).toEqual({model: {}});

    // Reject credentials, sensitive keys, collections, empty/unknown keys.
    for (const unsafeKey of [
      '',
      'token',
      'apiKeys',
      'token.openai',
      'model.apiKey',
      'model.',
      'glossaryLibraries',
      'nonExistentField',
      'theme.subKey',
    ]) {
      expect(isSafeResettableDiffKey(unsafeKey), unsafeKey).toBe(false);
      expect(buildSingleFieldResetPatch(unsafeKey, current), unsafeKey).toBeNull();
      expect(buildSingleFieldRestorePatch(unsafeKey, current), unsafeKey).toBeNull();
    }

    // Restore patches capture exact previous values for undo across scalar, coupled and mapping fields.
    expect(buildSingleFieldRestorePatch('theme', current)).toEqual({theme: 'dark'});
    expect(buildSingleFieldRestorePatch('selectionTranslatorMode', current)).toEqual({
      selectionTranslatorMode: 'bilingual',
      disableSelectionTranslator: false,
    });
    expect(buildSingleFieldRestorePatch('translationAppearance.fontScale', current)?.translationAppearance?.fontScale).toBe(120);
    expect(buildSingleFieldRestorePatch('model.customSub', current)?.model?.customSub).toBe('custom-v1');
    expect(buildSingleFieldRestorePatch('model.customSub', brokenMapping as unknown as Config)).toEqual({model: {}});

    // 当传入最新 currentConfig 时，映射子键撤销仅合并目标子键，保留其他子键的并发修改。
    const latestWithConcurrentEdit = new Config();
    latestWithConcurrentEdit.model = {...latestWithConcurrentEdit.model, openai: 'gpt-4o-mini', extraSub: 'extra-v1'};
    const mergedRestore = buildSingleFieldRestorePatch('model.customSub', current, defaults, latestWithConcurrentEdit);
    expect(mergedRestore?.model?.customSub).toBe('custom-v1');
    expect(mergedRestore?.model?.openai).toBe('gpt-4o-mini');
    expect(mergedRestore?.model?.extraSub).toBe('extra-v1');
    // 若撤销前该子键在 previousConfig 中不存在，则从最新映射中移除而不覆盖其他键；异常非对象最新映射也能安全降级。
    const absentSubRestore = buildSingleFieldRestorePatch('model.extraSub', current, defaults, latestWithConcurrentEdit);
    expect('extraSub' in (absentSubRestore?.model ?? {})).toBe(false);
    expect(absentSubRestore?.model?.openai).toBe('gpt-4o-mini');
    expect(buildSingleFieldRestorePatch('model.customSub', current, defaults, brokenMapping as unknown as Config)).toEqual({
      model: {customSub: 'custom-v1'},
    });
  });

  it('filters modified groups by category and multi-token search and truncates long previews', () => {
    const modified = new Config();
    modified.theme = 'dark';
    modified.display = 0;
    modified.alwaysTranslateDomains = ['example.com'];
    modified.proxy = {...modified.proxy, deepseek: 'https://proxy.example.com/v1'};

    const overview = buildModifiedSettingsOverview(modified);
    expect(filterModifiedSettingsGroups(overview.groups).matchedCount).toBe(overview.count);

    const generalOnly = filterModifiedSettingsGroups(overview.groups, {groupId: 'general'});
    expect(generalOnly.groups.map(g => g.id)).toEqual(['general']);
    expect(generalOnly.matchedCount).toBe(2);

    const byKeyAndValue = filterModifiedSettingsGroups(overview.groups, {query: '  ＰＲＯＸＹ   deepseek  '});
    expect(byKeyAndValue.matchedCount).toBe(1);
    expect(byKeyAndValue.groups[0]?.items[0]?.key).toBe('proxy.deepseek');

    const themeEntry = overview.groups.flatMap(g => g.items).find(item => item.key === 'theme')!;
    const byTranslatedText = filterModifiedSettingsGroups(overview.groups, {
      query: 'dark-translated',
      translate: text => (text === themeEntry.after ? 'dark-translated' : text),
    });
    expect(byTranslatedText.matchedCount).toBe(1);
    expect(byTranslatedText.groups[0]?.items[0]?.key).toBe('theme');

    const emptyMatch = filterModifiedSettingsGroups(overview.groups, {query: 'definitely-no-match-xyz'});
    expect(emptyMatch).toEqual({groups: [], matchedCount: 0});

    expect(truncateDiffPreview('  short value  ')).toBe('short value');
    expect(truncateDiffPreview('1234567890', 10)).toBe('1234567890');
    expect(truncateDiffPreview('12345678901', 10)).toBe('123456789…');
  });

  it('drops retired disableAnimations key from modified overview and parses scalar/composite diffs cleanly', () => {
    const legacy = Object.assign(new Config(), {disableAnimations: false});
    expect(buildModifiedSettingsOverview(legacy)).toEqual({count: 0, groups: []});

    // Scalar paths: empty before, non-empty before, on/off/neutral tones, custom translator.
    expect(buildModifiedDiffPresentation('未设置', '简体中文')).toEqual({
      mode: 'scalar',
      before: '未设置',
      after: '简体中文',
      beforeEmpty: true,
      stateTone: 'neutral',
    });
    expect(buildModifiedDiffPresentation('关闭', '开启', text => `[${text}]`)).toEqual({
      mode: 'scalar',
      before: '[关闭]',
      after: '[开启]',
      beforeEmpty: false,
      stateTone: 'on',
    });
    expect(buildModifiedDiffPresentation('开启', '关闭')).toEqual({
      mode: 'scalar',
      before: '开启',
      after: '关闭',
      beforeEmpty: false,
      stateTone: 'off',
    });

    // Fallbacks: order-sensitive arrows, truncated summaries, pure reorder, completely disjoint lists.
    expect(buildModifiedDiffPresentation('语言 → 服务', '服务 → 语言').mode).toBe('scalar');
    expect(buildModifiedDiffPresentation('无', '5 项：a、b、c、d 等').mode).toBe('scalar');
    expect(buildModifiedDiffPresentation('5 项：a、b、c、d 等', '无').mode).toBe('scalar');
    expect(buildModifiedDiffPresentation('a · b', 'b · a').mode).toBe('scalar');
    expect(buildModifiedDiffPresentation('无', 'example.com、github.com').mode).toBe('scalar');

    // Composite writing assistant: added parts + unchanged context.
    expect(buildModifiedDiffPresentation(
      '开启 · 快捷键 Alt+Shift+W',
      '开启 · DeepSeek · 简短 · 对照界面语言 · 快捷键 Alt+Shift+W · 含自定义要求',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'added', value: 'DeepSeek'},
        {kind: 'added', value: '简短'},
        {kind: 'added', value: '对照界面语言'},
        {kind: 'added', value: '含自定义要求'},
      ],
      unchanged: ['开启', '快捷键 Alt+Shift+W'],
    });

    // Composite AI harness: opposite toggle + added + unchanged.
    expect(buildModifiedDiffPresentation(
      '关闭 · 点击触发 · 简洁讲解 · 中级',
      '开启 · 点击触发 · DeepSeek · 简洁讲解 · 中级 · 学习记忆开启',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', before: '关闭', after: '开启'},
        {kind: 'added', value: 'DeepSeek'},
        {kind: 'added', value: '学习记忆开启'},
      ],
      unchanged: ['点击触发', '简洁讲解', '中级'],
    });

    // Composite video appearance: positional pair + multiple space key-value pairs + removed + added.
    expect(buildModifiedDiffPresentation(
      '经典 · 底部 · 字号 100% · 背景透明度 75% · 读音标注',
      '玻璃 · 底部 · 字号 120% · 背景透明度 90% · 逐字高亮',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', before: '经典', after: '玻璃'},
        {kind: 'changed', label: '字号', before: '100%', after: '120%'},
        {kind: 'changed', label: '背景透明度', before: '75%', after: '90%'},
        {kind: 'removed', value: '读音标注'},
        {kind: 'added', value: '逐字高亮'},
      ],
      unchanged: ['底部'],
    });

    // Composite colon key-value & status-suffix key-value pairs (including zero-unchanged paired diff).
    expect(buildModifiedDiffPresentation(
      '划词翻译：开启、全文翻译：开启',
      '划词翻译：开启、全文翻译：关闭',
    )).toEqual({
      mode: 'segments',
      segments: [{kind: 'changed', label: '全文翻译', before: '开启', after: '关闭'}],
      unchanged: ['划词翻译：开启'],
    });
    expect(buildModifiedDiffPresentation(
      '悬浮球开启、划词显示',
      '悬浮球关闭、划词隐藏',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', label: '悬浮球', before: '开启', after: '关闭'},
        {kind: 'changed', label: '划词', before: '显示', after: '隐藏'},
      ],
      unchanged: [],
    });

    // Opposite toggle present in removed without matching opposite in added, plus unmatched kv key.
    expect(buildModifiedDiffPresentation(
      '开启 · 字号 100% · 底部',
      '字号 120% · 底部',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', label: '字号', before: '100%', after: '120%'},
        {kind: 'removed', value: '开启'},
      ],
      unchanged: ['底部'],
    });
    expect(buildModifiedDiffPresentation(
      'a · a · b',
      'a · b · c',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'removed', value: 'a'},
        {kind: 'added', value: 'c'},
      ],
      unchanged: ['a', 'b'],
    });
  });

  it('derives structured context/short labels, custom model annotations, Thinking & truncated array diffs, byte formatting, and service/tools ordering', () => {
    const modified = new Config();
    modified.model = {
      ...modified.model,
      claude: customModelString,
      openai: customModelString,
      deepseek: 'deepseek-reasoner',
    };
    modified.customModel = {
      ...modified.customModel,
      claude: 'claude-opus-4-6',
      openai: '   ',
    };
    modified.proxy = {
      ...modified.proxy,
      deepseek: 'https://proxy.deepseek.test/v1',
      claude: 'https://proxy.claude.test/v1',
    };
    modified.deepseekThinkingMode = 'enabled';
    modified.nativeBatchTranslationEnabled = {
      ...modified.nativeBatchTranslationEnabled,
      [services.google]: false,
    };
    modified.requireApiKey = {
      ...modified.requireApiKey,
      [createApiKeyRequirementKey(services.deepseek, 'deepseek-chat')]: false,
      [createApiKeyRequirementKey(services.openai, '')]: false,
      [services.claude]: false,
    };
    modified.favoriteServices = [services.deepseek];
    modified.modelThinking = {
      ...modified.modelThinking,
      deepseek: {'deepseek-chat': true, 'deepseek-flash': 'medium'},
    };
    modified.wholePageTranslateHotkey = 'Alt+G';
    modified.translationAppearance = {...modified.translationAppearance, customCss: '.fr { color: red; }'};
    modified.bilingualSentenceHighlightAppearance = {...modified.bilingualSentenceHighlightAppearance, lineThickness: 3};
    modified.smartRouting = {...modified.smartRouting, fastService: services.deepseek};
    modified.translationCacheMaxBytes = 5 * 1024 * 1024;
    const removedDisabledService = modified.disabledTranslationServices[0]!;
    modified.disabledTranslationServices = modified.disabledTranslationServices.slice(1);
    modified.alwaysTranslateDomains = ['a.test', 'b.test', 'c.test', 'd.test', 'e.test'];
    modified.freeTranslationOrder = [...modified.freeTranslationOrder].reverse();

    // Tools priority & document model trailing clustering
    modified.documentTranslateImages = false;
    modified.documentGlossaryIds = [];
    modified.documentModel = {
      ...modified.documentModel,
      claude: customModelString,
      deepseek: 'deepseek-chat',
    };
    modified.documentCustomModel = {
      ...modified.documentCustomModel,
      claude: 'claude-doc-4-6',
    };
    modified.writing = {...modified.writing, service: services.deepseek};
    modified.harness = {...modified.harness, enabled: true};

    const overview = buildModifiedSettingsOverview(modified);
    const byKey = new Map(overview.groups.flatMap(g => g.items).map(item => [item.key, item]));

    // Structured context/short labels & custom model sentinel annotation
    expect(byKey.get('model.claude')).toMatchObject({
      contextLabel: 'Claude',
      shortLabel: '模型',
      serviceId: 'claude',
      after: `${customModelString} · claude-opus-4-6`,
    });
    expect(byKey.get('model.openai')?.after).toBe(customModelString);
    expect(byKey.get('nativeBatchTranslationEnabled.google')).toMatchObject({
      contextLabel: '谷歌翻译',
      shortLabel: '原生翻译合批',
      serviceId: 'google',
    });
    expect(byKey.get(`requireApiKey.${createApiKeyRequirementKey(services.deepseek, 'deepseek-chat')}`)).toMatchObject({
      contextLabel: 'DeepSeek · deepseek-chat',
      shortLabel: 'API Key 校验',
      serviceId: services.deepseek,
    });
    expect(byKey.get(`requireApiKey.${createApiKeyRequirementKey(services.openai, '')}`)).toMatchObject({
      contextLabel: 'OpenAI',
      shortLabel: 'API Key 校验',
      serviceId: services.openai,
    });
    expect(byKey.get(`requireApiKey.${services.claude}`)).toMatchObject({
      contextLabel: 'Claude',
      shortLabel: 'API Key 校验',
      serviceId: services.claude,
    });
    expect(byKey.get('wholePageTranslateHotkey')).toMatchObject({
      contextLabel: '极简整页翻译',
      shortLabel: '快捷键',
    });
    expect(byKey.get('translationAppearance.customCss')?.contextLabel).toBe('译文外观');
    expect(byKey.get('bilingualSentenceHighlightAppearance.lineThickness')?.contextLabel).toBe('双语逐句高亮');
    expect(byKey.get('smartRouting.fastService')?.contextLabel).toBe('智能分级路由');
    expect(byKey.get('documentModel.claude')).toMatchObject({
      contextLabel: 'Claude',
      shortLabel: '文档模型',
      after: `${customModelString} · claude-doc-4-6`,
    });

    // Humanized cache byte size
    expect(byKey.get('translationCacheMaxBytes')).toMatchObject({before: '10 MB', after: '5 MB'});
    const fractionalCache = new Config();
    fractionalCache.translationCacheMaxBytes = Math.round(1.5 * 1024 * 1024);
    const fractionalEntry = buildModifiedSettingsOverview(fractionalCache)
      .groups.flatMap(g => g.items)
      .find(item => item.key === 'translationCacheMaxBytes');
    expect(fractionalEntry?.after).toBe('1.5 MB');

    // modelThinking structured segments (added + baseline change/remove)
    expect(byKey.get('modelThinking.deepseek')).toMatchObject({
      before: '未设置',
      after: 'deepseek-chat：开启；deepseek-flash：中',
      diffSegments: [
        {kind: 'added', label: 'deepseek-chat', value: '开启'},
        {kind: 'added', label: 'deepseek-flash', value: '中'},
      ],
    });
    const customBaseline = new Config();
    customBaseline.modelThinking = {openai: {'gpt-5.4-mini': 'low', 'gpt-5.4-nano': 'high', 'gpt-6-luna': 'auto'}};
    const thinkingUpdated = new Config();
    thinkingUpdated.modelThinking = {openai: {'gpt-5.4-mini': 'medium', 'gpt-6-luna': 'auto'}};
    const thinkingDiff = buildModifiedSettingsOverview(thinkingUpdated, customBaseline)
      .groups.flatMap(g => g.items)
      .find(item => item.key === 'modelThinking.openai');
    expect(thinkingDiff).toMatchObject({
      before: 'gpt-5.4-mini：低；gpt-5.4-nano：高；gpt-6-luna：自动',
      after: 'gpt-5.4-mini：中；gpt-6-luna：自动',
      diffSegments: [
        {kind: 'changed', label: 'gpt-5.4-mini', before: '低', after: '中'},
        {kind: 'removed', value: 'gpt-5.4-nano：高'},
      ],
    });
    const thinkingCleared = buildModifiedSettingsOverview(new Config(), customBaseline)
      .groups.flatMap(g => g.items)
      .find(item => item.key === 'modelThinking.openai');
    expect(thinkingCleared?.after).toBe('未设置');

    // Truncated array diffs: service array, plain domain array, and pure reorder fallback
    expect(byKey.get('disabledTranslationServices')?.diffSegments).toEqual([
      {kind: 'removed', value: serviceName(removedDisabledService)},
    ]);
    expect(byKey.get('alwaysTranslateDomains')?.diffSegments).toEqual([
      {kind: 'added', value: 'a.test'},
      {kind: 'added', value: 'b.test'},
      {kind: 'added', value: 'c.test'},
      {kind: 'added', value: 'd.test'},
      {kind: 'added', value: 'e.test'},
    ]);
    expect(byKey.get('freeTranslationOrder')?.diffSegments).toBeUndefined();

    // Service-affinity clustering in translationServices (global items first, then grouped by service)
    const serviceKeys = overview.groups.find(g => g.id === 'translationServices')!.items.map(i => i.key);
    expect(serviceKeys.indexOf('favoriteServices')).toBeLessThan(serviceKeys.indexOf('model.claude'));
    const claudeIndices = serviceKeys.flatMap((key, idx) => (key.endsWith('.claude') ? [idx] : []));
    expect(Math.max(...claudeIndices) - Math.min(...claudeIndices)).toBe(claudeIndices.length - 1);
    const deepseekIndices = serviceKeys.flatMap((key, idx) => (
      key.endsWith('.deepseek') || key === 'deepseekThinkingMode' || key.includes('"deepseek"') ? [idx] : []
    ));
    expect(Math.max(...deepseekIndices) - Math.min(...deepseekIndices)).toBe(deepseekIndices.length - 1);

    // Tools priority ordering (core tools before documentTranslateImages before documentModel.*)
    const toolsKeys = overview.groups.find(g => g.id === 'tools')!.items.map(i => i.key);
    expect(toolsKeys.indexOf('writing')).toBeLessThan(toolsKeys.indexOf('harness'));
    expect(toolsKeys.indexOf('harness')).toBeLessThan(toolsKeys.indexOf('documentTranslateImages'));
    expect(toolsKeys.indexOf('documentTranslateImages')).toBeLessThan(toolsKeys.indexOf('documentModel.claude'));

    // Search matches translated contextLabel & shortLabel
    const modelSearch = filterModifiedSettingsGroups(overview.groups, {
      query: 'claude model',
      translate: text => (text === '模型' ? 'Model' : text),
    });
    expect(modelSearch.groups.flatMap(g => g.items).map(i => i.key)).toContain('model.claude');
  });

  it('fixes composite diff parser edge cases, coupled resets, collection safety and exact destinations', () => {
    // 1. Custom model sentinel translation & preset segment translation (with & without labels)
    expect(buildModifiedDiffPresentation(
      'claude-haiku',
      `${customModelString} · claude-opus-4-6`,
      text => (text === customModelString ? 'Custom model' : text),
    )).toMatchObject({
      mode: 'scalar',
      after: 'Custom model · claude-opus-4-6',
    });
    expect(buildModifiedDiffPresentation('未设置', '已更新', text => `[${text}]`, [
      {kind: 'changed', label: 'gpt-5', before: '低', after: '中'},
      {kind: 'changed', before: '关闭', after: '开启'},
      {kind: 'added', label: 'deepseek', value: '开启'},
      {kind: 'added', value: 'OpenAI'},
      {kind: 'removed', value: '旧项'},
    ])).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', label: '[gpt-5]', before: '[低]', after: '[中]'},
        {kind: 'changed', before: '[关闭]', after: '[开启]'},
        {kind: 'added', label: '[deepseek]', value: '[开启]'},
        {kind: 'added', value: '[OpenAI]'},
        {kind: 'removed', value: '[旧项]'},
      ],
      unchanged: [],
    });

    // 2. Shared enum domain pairing when multiple adjacent slots change
    expect(buildModifiedDiffPresentation('珊瑚 · 自适应 · 中号', '晴空 · 方形 · 大号')).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', before: '珊瑚', after: '晴空'},
        {kind: 'changed', before: '自适应', after: '方形'},
        {kind: 'changed', before: '中号', after: '大号'},
      ],
      unchanged: [],
    });
    expect(buildModifiedDiffPresentation(
      '关闭 · 点击触发 · 简洁讲解 · 中级',
      '开启 · 快捷键触发（Alt+E） · 详细讲解 · 高级',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', before: '关闭', after: '开启'},
        {kind: 'changed', before: '点击触发', after: '快捷键触发（Alt+E）'},
        {kind: 'changed', before: '简洁讲解', after: '详细讲解'},
        {kind: 'changed', before: '中级', after: '高级'},
      ],
      unchanged: [],
    });
    expect(buildModifiedDiffPresentation(
      '按需开启 · 热力聚焦 · 玫红 · 适中 · 标准',
      '默认开启 · 柔和底色 · 海蓝 · 丰富 · 醒目',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', before: '按需开启', after: '默认开启'},
        {kind: 'changed', before: '热力聚焦', after: '柔和底色'},
        {kind: 'changed', before: '玫红', after: '海蓝'},
        {kind: 'changed', before: '适中', after: '丰富'},
        {kind: 'changed', before: '标准', after: '醒目'},
      ],
      unchanged: [],
    });

    // 3. Nested `、` list diffing inside ` · ` (privacyProtection categories: shrink, 1-item, grow, disjoint)
    expect(buildModifiedDiffPresentation(
      '关闭 · 脱敏后翻译 · 邮箱、电话、证件号',
      '开启 · 脱敏后翻译 · 邮箱、电话',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', before: '关闭', after: '开启'},
        {kind: 'removed', value: '证件号'},
      ],
      unchanged: ['脱敏后翻译'],
    });
    expect(buildModifiedDiffPresentation(
      '开启 · 脱敏后翻译 · 邮箱',
      '开启 · 脱敏后翻译 · 邮箱、电话',
    )).toEqual({
      mode: 'segments',
      segments: [{kind: 'added', value: '电话'}],
      unchanged: ['开启', '脱敏后翻译'],
    });
    expect(buildModifiedDiffPresentation(
      '开启 · 甲、乙',
      '开启 · 丙、丁',
    )).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'removed', value: '甲、乙'},
        {kind: 'added', value: '丙、丁'},
      ],
      unchanged: ['开启'],
    });

    // 4. Ignore ` / ` in spaceIdx key-value split (`DeepSeek / gpt-4o`)
    expect(buildModifiedDiffPresentation(
      '开启 · DeepSeek / gpt-4o · 快捷键 Alt+Shift+W',
      '开启 · DeepSeek / gpt-5 · 快捷键 Alt+Shift+W',
    )).toEqual({
      mode: 'segments',
      segments: [{kind: 'changed', before: 'DeepSeek / gpt-4o', after: 'DeepSeek / gpt-5'}],
      unchanged: ['开启', '快捷键 Alt+Shift+W'],
    });

    // 5. `rawBefore === '默认'` with `：` items (contextMenuEntries) & siteAdaptation `默认规则` suppression
    expect(buildModifiedDiffPresentation('默认', '全文翻译：关闭、图片翻译：关闭')).toEqual({
      mode: 'segments',
      segments: [
        {kind: 'changed', label: '全文翻译', before: '开启', after: '关闭'},
        {kind: 'changed', label: '图片翻译', before: '开启', after: '关闭'},
      ],
      unchanged: [],
    });
    expect(buildModifiedDiffPresentation('默认', '自定义项：特例')).toEqual({
      mode: 'segments',
      segments: [{kind: 'added', label: '自定义项', value: '特例'}],
      unchanged: [],
    });
    expect(buildModifiedDiffPresentation('开启 · 默认规则', '关闭')).toEqual({
      mode: 'segments',
      segments: [{kind: 'changed', before: '开启', after: '关闭'}],
      unchanged: [],
    });

    // 6. All 4 newly protected user collection fields are non-resettable
    for (const collectionKey of [
      'informationHighlightEnabledDomains',
      'informationHighlightDisabledDomains',
      'requestHeaderRules',
      'selectionDictionaryWorkspace',
    ]) {
      expect(isSafeResettableDiffKey(collectionKey), collectionKey).toBe(false);
    }

    // 7. Fixed jump destinations
    expect(resolveModifiedSettingDestination('harness', 'tools')).toEqual({
      sectionId: 'settings-selection',
      targetId: 'selection-trigger-settings',
    });
    expect(resolveModifiedSettingDestination('contextMenuEntries', 'translation')).toEqual({
      sectionId: 'settings-interactions',
      targetId: 'context-menu-settings',
    });
    expect(resolveModifiedSettingDestination('siteAdaptation', 'siteRules')).toEqual({
      sectionId: 'settings-sites',
      panelId: 'adaptation',
      targetId: 'site-adaptation-heading',
    });
    expect(resolveModifiedSettingDestination('informationHighlight', 'translation')).toEqual({
      sectionId: 'settings-translation',
      targetId: 'information-highlight-settings',
    });
    expect(resolveModifiedSettingDestination('translationStyleProfiles', 'general')).toEqual({
      sectionId: 'settings-interface',
      targetId: 'translation-style-settings',
    });
    expect(resolveModifiedSettingDestination('videoLocalModel', 'videoSubtitles')).toEqual({
      sectionId: 'settings-video',
      targetId: 'video-subtitles-local',
    });
    expect(resolveModifiedSettingDestination('documentModel.claude', 'tools')).toEqual({
      sectionId: 'settings-services',
    });
  });
});

describe('post-API-key AI reading/writing assign nudge (serviceAiAssignNudge.ts)', () => {
  it('evaluates eligibility across both, reading-only, writing-only and none states', () => {
    const config = new Config();
    config.service = services.microsoft;

    // Not verified / dismissed / non-AI / chatgptPlan / disabled -> ineligible.
    expect(evaluateAiAssignNudge({service: services.deepseek, config, hasVerifiedOrSavedKey: false, dismissed: false, supportsWriting: true})).toEqual({
      eligible: false, targets: [], mode: 'none',
    });
    expect(evaluateAiAssignNudge({service: services.deepseek, config, hasVerifiedOrSavedKey: true, dismissed: true, supportsWriting: true}).eligible).toBe(false);
    expect(evaluateAiAssignNudge({service: services.microsoft, config, hasVerifiedOrSavedKey: true, dismissed: false, supportsWriting: true}).eligible).toBe(false);
    expect(evaluateAiAssignNudge({service: services.chatgptPlan, config, hasVerifiedOrSavedKey: true, dismissed: false, supportsWriting: true}).eligible).toBe(false);
    expect(evaluateAiAssignNudge({service: '', config, hasVerifiedOrSavedKey: true, dismissed: false, supportsWriting: true}).eligible).toBe(false);

    // Eligible for both when neither reading nor writing uses deepseek.
    expect(evaluateAiAssignNudge({service: services.deepseek, config, hasVerifiedOrSavedKey: true, dismissed: false, supportsWriting: true})).toEqual({
      eligible: true, targets: ['reading', 'writing'], mode: 'both',
    });

    // Userscript (no writing) -> reading-only.
    expect(evaluateAiAssignNudge({service: services.deepseek, config, hasVerifiedOrSavedKey: true, dismissed: false, supportsWriting: false})).toEqual({
      eligible: true, targets: ['reading'], mode: 'reading-only',
    });

    // Already assigned to reading -> writing-only.
    config.harness.service = services.deepseek;
    expect(evaluateAiAssignNudge({service: services.deepseek, config, hasVerifiedOrSavedKey: true, dismissed: false, supportsWriting: true})).toEqual({
      eligible: true, targets: ['writing'], mode: 'writing-only',
    });

    // Both already assigned -> none.
    config.writing.service = services.deepseek;
    expect(evaluateAiAssignNudge({service: services.deepseek, config, hasVerifiedOrSavedKey: true, dismissed: false, supportsWriting: true})).toEqual({
      eligible: false, targets: [], mode: 'none',
    });
  });

  it('applies reading and writing assignments via shared featureServices helpers and clears stale models', () => {
    const config = new Config();
    config.service = services.microsoft;
    config.harness.model = 'stale-reading-model';
    config.writing.model = 'stale-writing-model';

    const applied = applyAiAssignNudge(config, services.openai, ['reading', 'writing']);
    expect(applied).toEqual(['reading', 'writing']);
    expect(config.harness.service).toBe(services.openai);
    expect(config.harness.model).toBe('');
    expect(config.writing.service).toBe(services.openai);
    expect(config.writing.model).toBe('');
  });
});

describe('settingsUxPolish 8-locale i18n parity', () => {
  const locales: UiLanguage[] = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'];

  it('keeps identical key sets, non-empty strings and matching placeholders across all 8 locales', () => {
    const baseKeys = Object.keys(settingsUxPolishChineseMessages).sort();
    expect(baseKeys.length).toBeGreaterThanOrEqual(30);
    const placeholderSet = (text: string) => [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/gu)].map(m => m[1]).sort();

    for (const locale of locales) {
      const dict = settingsUxPolishMessages[locale];
      expect(Object.keys(dict).sort(), locale).toEqual(baseKeys);
      for (const key of baseKeys) {
        const value = dict[key as keyof typeof dict];
        expect(value.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(
          placeholderSet(value),
          `${locale}:${key}`,
        ).toEqual(placeholderSet(settingsUxPolishChineseMessages[key as keyof typeof settingsUxPolishChineseMessages]));
      }
    }
  });
});
