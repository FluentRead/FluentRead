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
import {currentModelIds, services} from '@/src/core/config/catalog';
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
  buildModifiedSettingsOverview,
  buildSingleFieldResetPatch,
  buildSingleFieldRestorePatch,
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
