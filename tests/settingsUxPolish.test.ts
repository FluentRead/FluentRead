/**
 * @file tests/settingsUxPolish.test.ts
 * 文件职责：验证设置中心体验升级四大纯领域模块与八语言文案的完整行为及四维 100% 覆盖率。
 * 主要内容：覆盖多词模糊与拼音评分（searchScoring）、46 项高频控件锚点与跨语言恢复（navigation）、脱敏非默认差异概览与单项安全重置（modifiedSettings）、三路径快速上手过滤（serviceQuickStart）、密钥后 AI 讲解与写作自动分配提示（serviceAiAssignNudge）以及八语言文案键与占位符一致性。
 * 模块边界：纯领域单元测试与静态锚点契约校验；Vue 组件交互生命周期由 settingsUxPolishUi.test.ts 负责。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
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
  isSafeResettableDiffKey,
  resolveModifiedSettingDestination,
} from '@/src/features/settings/model/modifiedSettings';
import {
  countServicesForQuickStartPath,
  filterGroupsByQuickStartPath,
  isLocalServiceEndpoint,
  matchesServiceQuickStartPath,
  SERVICE_QUICK_START_PATHS,
} from '@/src/features/settings/model/serviceQuickStart';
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
      'src/features/settings/ui/ServiceQuickStartGuide.vue',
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
      canReset: true,
    });
    expect(resolveModifiedSettingDestination('unknownCustomField', 'advanced')).toEqual({
      sectionId: 'settings-advanced',
    });
  });

  it('builds safe single-field reset patches for scalar, coupled and mapping keys while rejecting unsafe keys', () => {
    const current = new Config();
    current.theme = 'dark';
    current.selectionTranslatorMode = 'disabled';
    current.disableSelectionTranslator = true;
    current.translationAppearance = {...current.translationAppearance, fontScale: 120};
    current.proxy = {...current.proxy, openai: 'https://proxy.example.com/v1'};

    expect(buildSingleFieldResetPatch('theme', current)).toEqual({theme: new Config().theme});
    expect(buildSingleFieldResetPatch('selectionTranslatorMode', current)).toEqual({
      selectionTranslatorMode: new Config().selectionTranslatorMode,
      disableSelectionTranslator: new Config().disableSelectionTranslator,
    });

    const appearancePatch = buildSingleFieldResetPatch('translationAppearance.fontScale', current);
    expect(appearancePatch?.translationAppearance?.fontScale).toBe(new Config().translationAppearance.fontScale);

    const proxyPatch = buildSingleFieldResetPatch('proxy.openai', current);
    expect(proxyPatch?.proxy).toBeDefined();
    expect('openai' in (proxyPatch?.proxy ?? {})).toBe(false);

    // Handle malformed non-record current mapping gracefully.
    const brokenMapping = Object.assign(new Config(), {proxy: null});
    expect(buildSingleFieldResetPatch('proxy.openai', brokenMapping as unknown as Config)).toEqual({proxy: {}});

    // Reject credentials, sensitive keys, collections, empty/unknown keys.
    for (const unsafeKey of [
      '',
      'token',
      'apiKeys',
      'token.openai',
      'proxy.apiKey',
      'proxy.',
      'glossaryLibraries',
      'nonExistentField',
      'theme.subKey',
    ]) {
      expect(isSafeResettableDiffKey(unsafeKey), unsafeKey).toBe(false);
      expect(buildSingleFieldResetPatch(unsafeKey, current), unsafeKey).toBeNull();
    }
  });
});

describe('3-path quick start guide (serviceQuickStart.ts)', () => {
  it('classifies free, AI and local providers accurately including localhost custom endpoints', () => {
    expect(SERVICE_QUICK_START_PATHS.map(p => p.id)).toEqual(['free', 'ai', 'local']);

    expect(isLocalServiceEndpoint(undefined)).toBe(false);
    expect(isLocalServiceEndpoint('not-a-url')).toBe(false);
    expect(isLocalServiceEndpoint('http://localhost:1234/v1/chat/completions')).toBe(true);
    expect(isLocalServiceEndpoint('http://127.0.0.1:11434/v1/chat/completions')).toBe(true);
    expect(isLocalServiceEndpoint('https://api.openai.com/v1/chat/completions')).toBe(false);

    expect(matchesServiceQuickStartPath(services.freeTranslation, 'free')).toBe(true);
    expect(matchesServiceQuickStartPath(services.microsoft, 'free')).toBe(true);
    expect(matchesServiceQuickStartPath(services.deepseek, 'free')).toBe(false);

    expect(matchesServiceQuickStartPath(services.deepseek, 'ai')).toBe(true);
    expect(matchesServiceQuickStartPath(services.openai, 'ai')).toBe(true);
    expect(matchesServiceQuickStartPath(services.ollama, 'ai')).toBe(false);
    expect(matchesServiceQuickStartPath(services.chatgptPlan, 'ai')).toBe(false);
    expect(matchesServiceQuickStartPath('custom:cloud', 'ai', 'https://api.example.com/v1')).toBe(true);
    expect(matchesServiceQuickStartPath('custom:lmstudio', 'ai', 'http://localhost:1234/v1')).toBe(false);

    expect(matchesServiceQuickStartPath(services.ollama, 'local')).toBe(true);
    expect(matchesServiceQuickStartPath(services.localTranslation, 'local')).toBe(true);
    expect(matchesServiceQuickStartPath(services.chromeTranslator, 'local')).toBe(true);
    expect(matchesServiceQuickStartPath('custom:lmstudio', 'local', 'http://localhost:1234/v1')).toBe(true);
    expect(matchesServiceQuickStartPath('custom:cloud', 'local', 'https://api.example.com/v1')).toBe(false);
  });

  it('counts and filters service groups per path without dropping ungrouped order', () => {
    const groups = [
      {
        id: 'machine-services',
        label: '机器翻译',
        items: [
          {value: services.freeTranslation, label: 'Free'},
          {value: services.localTranslation, label: 'Local'},
        ],
      },
      {
        id: 'ai-providers',
        label: 'AI',
        items: [
          {value: services.deepseek, label: 'DeepSeek'},
          {value: services.ollama, label: 'Ollama'},
        ],
      },
      {
        id: 'custom',
        label: 'Custom',
        items: [{value: 'custom:lm', label: 'LM Studio'}],
      },
    ];
    const allItems = groups.flatMap(g => g.items);
    const endpoints = {'custom:lm': 'http://127.0.0.1:1234/v1/chat/completions'};

    expect(countServicesForQuickStartPath(allItems, 'free', endpoints)).toBe(1);
    expect(countServicesForQuickStartPath(allItems, 'ai', endpoints)).toBe(1);
    expect(countServicesForQuickStartPath(allItems, 'local', endpoints)).toBe(3);

    expect(filterGroupsByQuickStartPath(groups, null, endpoints)).toEqual(groups);
    expect(filterGroupsByQuickStartPath(groups, 'free', endpoints).map(g => g.id)).toEqual(['machine-services']);
    expect(filterGroupsByQuickStartPath(groups, 'ai', endpoints).map(g => g.items.map(i => i.value))).toEqual([[services.deepseek]]);
    expect(filterGroupsByQuickStartPath(groups, 'local', endpoints).flatMap(g => g.items.map(i => i.value))).toEqual([
      services.localTranslation,
      services.ollama,
      'custom:lm',
    ]);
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
