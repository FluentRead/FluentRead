/**
 * @file src/core/config/driveSync.ts
 * 文件职责：定义默认排除敏感信息的云同步范围、兼容完整快照和不泄露凭据的差异预览。
 * 主要内容：投影普通设置、读取 v1 完整（兼容缺少新增凭据字段的旧版快照）与 v2 普通快照，自动剥离已退役配置键并迁移标量枚举（如 imageTranslationOcrEngine: tesseract -> paddle），保留凭据明确删除语义、执行三方字段合并，并将请求体、
 * 地址、请求头、密钥和未知字段统一隐藏，普通设置包含经严格结构白名单校验的网站规则、不带统计或凭据的公开组合配置和按服务保存的原生翻译合批偏好；旧备份缺失的网站规则保留本机值，数组整体合并。
 * 模块边界：只处理纯数据；不拥有口令、加密、存储、浏览器消息或 Google API。
 */
import {servicesType} from './catalog/serviceTypes';
import {CONFIG_CREDENTIAL_FIELDS, isSensitiveConfigKey} from './credentials';
import {Config} from './model';
import {isConfiguredCustomOpenAIProvider, isCustomOpenAIProviderId, normalizeCustomOpenAIProviders} from './customOpenAI';
import {isCompositeTranslationProviderId, isConfiguredCompositeTranslationProvider, normalizeCompositeTranslationProviders} from './compositeTranslation';
import {isConfigImportValid, prepareConfigForExport} from './transfer';
import {hasLearningBundleContent, validateLearningSyncBundle, type LearningSyncBundle} from './learningSync';
import {translationLanguageOptions} from '../language/catalog';
import {TRANSLATION_STYLE_PRESETS} from './translationAppearance';
import {parseSiteRulePack} from '@/src/core/site-adaptation/schema';
export class DriveConfigError extends Error {}

export type DriveSyncConfig = Record<string, unknown>;
export type DriveChoice = 'local' | 'remote';
export interface DriveSyncChange {
    id: string;
    label: string;
    sensitive: boolean;
    local: string;
    remote: string;
    conflict: boolean;
    recommended: DriveChoice | null;
    details?: string[];
}
export interface DriveSyncField {
    path: string[];
    local: unknown;
    remote: unknown;
    recommended: DriveChoice | null;
}
export interface DriveSyncDiff {
    draft: DriveSyncConfig;
    fields: DriveSyncField[];
    changes: DriveSyncChange[];
}

function record(value: unknown): value is DriveSyncConfig {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function driveValuesEqual(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) return true;
    if (Array.isArray(left) && Array.isArray(right)) {
        return left.length === right.length && left.every((value, index) => driveValuesEqual(value, right[index]));
    }
    if (!record(left) || !record(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
        && keys.every(key => Object.hasOwn(right, key) && driveValuesEqual(left[key], right[key]));
}

/** 防止解密得到的扩展参数带入原型键，或以过深结构阻断设置页与合并流程。 */
function validateTree(value: unknown, depth = 0, budget = {nodes: 0}): void {
    if (depth > 40 || ++budget.nodes > 50_000) throw new DriveConfigError('同步配置结构过于复杂');
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new DriveConfigError('同步配置包含无效字段');
        validateTree(child, depth + 1, budget);
    }
}

export function toDriveSyncConfig(value: unknown): DriveSyncConfig {
    validateTree(value);
    const snapshot = prepareConfigForExport(record(value)
        ? {
            aiPlatformDefaultRemovalMigrated: true,
            freeTranslationBilibiliDefaultApplied: true,
            ...value,
        }
        : value);
    delete snapshot.uiLanguageSetupCompleted;
    delete snapshot.videoServiceDefaultMigrated;
    const result = JSON.parse(JSON.stringify(snapshot)) as DriveSyncConfig;
    validateTree(result);
    return result;
}

export interface DriveSyncSnapshot {config: DriveSyncConfig; includesSensitive: boolean; learning?: LearningSyncBundle}

const RETIRED_DRIVE_SYNC_KEYS = new Set<string>([
    'translationStatus',
    'xGrokAutoTranslateEnabled',
    'freeTranslationWeights',
    'persistCredentials',
    'robot_id',
    'aiPlatformDefaultRemovalMigrated',
    'freeTranslationBilibiliDefaultApplied',
]);

const LEGACY_V1_REQUIRED_CREDENTIAL_FIELDS = [
    'token',
    'extra',
    'ak',
    'sk',
    'appid',
    'key',
    'youdaoAppKey',
    'youdaoAppSecret',
    'tencentSecretId',
    'tencentSecretKey',
] as const;

function isValidDriveSiteAdaptation(value: unknown): boolean {
    if (!record(value)) return false;
    for (const key of Object.keys(value)) {
        if (key !== 'enabled' && key !== 'disabledRuleIds' && key !== 'custom') return false;
    }
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return false;
    if (value.disabledRuleIds !== undefined) {
        if (!Array.isArray(value.disabledRuleIds) || !value.disabledRuleIds.every(item => typeof item === 'string')) return false;
    }
    if (value.custom !== undefined && !parseSiteRulePack(value.custom).ok) return false;
    return true;
}

const SENSITIVE_URL_QUERY_PARAMS = new Set([
    'key',
    'apikey',
    'api_key',
    'token',
    'secret',
    'auth',
    'access_token',
]);

function stripSensitiveUrlQueryParams(rawUrl: string): string {
    const queryIndex = rawUrl.indexOf('?');
    if (queryIndex < 0) return rawUrl;
    const hashIndex = rawUrl.indexOf('#', queryIndex);
    const base = rawUrl.slice(0, queryIndex);
    const query = hashIndex < 0 ? rawUrl.slice(queryIndex + 1) : rawUrl.slice(queryIndex + 1, hashIndex);
    const hash = hashIndex < 0 ? '' : rawUrl.slice(hashIndex);
    const kept = query.split('&').filter(part => {
        if (!part) return false;
        const eqIndex = part.indexOf('=');
        const rawName = eqIndex < 0 ? part : part.slice(0, eqIndex);
        let decodedName = rawName;
        try {
            decodedName = decodeURIComponent(rawName.replace(/\+/g, ' '));
        } catch {
            decodedName = rawName;
        }
        return !SENSITIVE_URL_QUERY_PARAMS.has(decodedName.trim().toLowerCase());
    });
    return kept.length > 0 ? `${base}?${kept.join('&')}${hash}` : `${base}${hash}`;
}

function sanitizeDictionaryWorkspaceForSync(value: unknown): unknown {
    const cloned = structuredClone(value);
    if (!record(cloned) || !Array.isArray(cloned.recipes)) return cloned;
    cloned.recipes = cloned.recipes.map(recipe => ({
        ...(recipe as Record<string, unknown>),
        headers: {},
        url: stripSensitiveUrlQueryParams(String((recipe as Record<string, unknown>).url ?? '')),
    }));
    return cloned;
}

function projectDriveSettingValue(key: string, value: unknown, normalized: DriveSyncConfig): unknown {
    if (key === 'siteAdaptation') return structuredClone(normalized.siteAdaptation);
    if (key === 'selectionDictionaryWorkspace') return sanitizeDictionaryWorkspaceForSync(value);
    if (key === 'imageTranslationOcrEngine' && value === 'tesseract') return normalized.imageTranslationOcrEngine;
    return structuredClone(value);
}

function expectedProjectedV2Config(rawConfig: DriveSyncConfig, projected: DriveSyncConfig): DriveSyncConfig {
    const expected: DriveSyncConfig = {};
    for (const [key, entry] of Object.entries(rawConfig)) {
        if (RETIRED_DRIVE_SYNC_KEYS.has(key) && !containsExcludedSettings(entry)) continue;
        if (key === 'siteAdaptation' && Object.hasOwn(projected, 'siteAdaptation')) {
            expected[key] = projected.siteAdaptation;
            continue;
        }
        if (key === 'imageTranslationOcrEngine' && entry === 'tesseract') {
            expected[key] = projected.imageTranslationOcrEngine;
            continue;
        }
        expected[key] = entry;
    }
    return expected;
}

/** v2 普通快照不经过完整配置补默认值，避免把未备份连接解释为明确删除。 */
export function parseDriveSyncSnapshot(value: unknown): DriveSyncSnapshot {
    const learning = record(value) && value.learning !== undefined ? validateLearningSyncBundle(value.learning) : undefined;
    if (record(value) && value.format === 'fluentread-complete-config' && value.version === 2 && value.scope === 'settings'
        && record(value.config) && typeof value.config.on === 'boolean'
        && (value.config.display === 0 || value.config.display === 1)
        && typeof value.config.from === 'string' && value.config.from.trim()
        && typeof value.config.to === 'string' && value.config.to.trim()) {
        validateTree(value.config);
        const config = projectDriveSyncConfig(value.config);
        const expected = expectedProjectedV2Config(value.config, config);
        if (!driveValuesEqual(config, expected)) throw new DriveConfigError('普通云备份包含不属于此范围的字段，请重新生成备份。');
        return {config, includesSensitive: false, ...(learning ? {learning} : {})};
    }
    return {config: parseCompleteDriveSyncPayload(value), includesSensitive: true, ...(learning ? {learning} : {})};
}

/** 保留纯编解码器的完整 v1 读取契约；恢复范围由事务中的本次确认决定。 */
export function parseDriveSyncPayload(value: unknown): DriveSyncConfig {
    return parseDriveSyncSnapshot(value).config;
}

function parseCompleteDriveSyncPayload(value: unknown): DriveSyncConfig {
    if (!record(value) || value.format !== 'fluentread-complete-config' || value.version !== 1
        || !isConfigImportValid(value.config)
        || !LEGACY_V1_REQUIRED_CREDENTIAL_FIELDS.every(field => Object.hasOwn(value.config as object, field))) {
        throw new DriveConfigError('云端文件不包含完整的配置和凭据快照');
    }
    const config = value.config;
    validateTree(config);
    const providers = normalizeCustomOpenAIProviders(config.customOpenAIProviders);
    const composites = normalizeCompositeTranslationProviders(config.compositeTranslationProviders, providers);
    const references = [
        ...SERVICE_FIELDS.map(field => config[field]),
        ...(Array.isArray(config.translationCenterServices) ? config.translationCenterServices : []),
        ...(Array.isArray(config.favoriteServices) ? config.favoriteServices : []),
        ...(Array.isArray(config.quickTranslationProfiles) ? config.quickTranslationProfiles.map(profile => record(profile) ? profile.service : '') : []),
        record(config.writing) ? config.writing.service : '',
        record(config.harness) ? config.harness.service : '',
        record(config.smartRouting) ? config.smartRouting.fastService : '',
        record(config.smartRouting) ? config.smartRouting.deepService : '',
    ];
    if (references.some(service => isCustomOpenAIProviderId(service) && !isConfiguredCustomOpenAIProvider(providers, service))) {
        throw new DriveConfigError('同步配置引用了不存在的自定义服务，请重新预览并选择完整连接配置。');
    }
    if (references.some(service => isCompositeTranslationProviderId(service) && !isConfiguredCompositeTranslationProvider(composites, service))) {
        throw new DriveConfigError('同步配置引用了不存在的组合翻译服务，请重新预览配置。');
    }
    // 视频默认服务迁移标记由本机接管；AI 平台可用状态及其迁移标记随快照同步。
    return toDriveSyncConfig({...value.config, videoServiceDefaultMigrated: true});
}

export function driveSyncPayload(config: DriveSyncConfig, includeSensitive = false, learning?: LearningSyncBundle | null): unknown {
    validateDriveSyncConsent(includeSensitive);
    const validLearning = hasLearningBundleContent(learning) ? validateLearningSyncBundle(learning) : undefined;
    return includeSensitive
        ? {format: 'fluentread-complete-config', version: 1, config, ...(validLearning ? {learning: validLearning} : {})}
        : {format: 'fluentread-complete-config', version: 2, scope: 'settings', config: projectDriveSyncConfig(config), ...(validLearning ? {learning: validLearning} : {})};
}

const SERVICE_FIELDS = ['service', 'hoverTranslationService', 'selectionTranslationService', 'imageTranslationService', 'documentService', 'videoService', 'areaTranslationService', 'inputBoxTranslationService'];
const VISIBLE_FIELDS: Record<string, string> = {
    on: '插件开关', service: '默认翻译服务', from: '源语言', to: '目标语言',
    display: '翻译模式', language: '界面语言', uiLanguage: '界面语言', theme: '主题',
    fontStyle: '译文字体', fontColor: '译文颜色',
    mouseHoverTranslationDelay: '悬停翻译延迟（毫秒）', selectionTranslatorDelay: '划词翻译延迟（毫秒）',
    disableFloatingBall: '禁用悬浮球', disableSelectionTranslator: '禁用划词翻译', disableImageTranslator: '禁用图片翻译',
    autoTranslate: '自动翻译', useCache: '使用翻译缓存', animations: '界面动画',

    style: '译文样式',
    videoTranslationEnabled: '视频字幕翻译',
    videoMeetingAutoEnabled: '会议平台自动开启双语字幕',
    videoPreferHumanSubtitles: '优先使用人工字幕',
    videoSubtitleVisible: '显示视频字幕',
    videoSubtitleModeHotkeyEnabled: '视频字幕显示模式快捷键',
    videoSubtitleModeHotkey: '视频字幕模式切换组合键',
    customVideoSubtitleModeHotkey: '自定义视频字幕模式快捷键',
    videoSubtitleModeHotkeyAction: '视频字幕快捷键切换方式',
    commandPaletteEnabled: '全局命令面板',
    commandPaletteHotkey: '全局命令面板快捷键',
    customCommandPaletteHotkey: '全局命令面板自定义快捷键',
    wholePageTranslateEnabled: '极简整页翻译',
    wholePageTranslateHotkey: '快捷键',
    customWholePageTranslateHotkey: '自定义极简整页翻译快捷键',
    wholePageTranslateBarVisibility: '顶部翻译条',
    wholePageTranslateEngine: '翻译引擎',
    wholePageTranslateFallback: '不可用时',
    videoSubtitleFontSize: '视频字幕字号',
    videoSubtitleOffsetMs: '字幕时间偏移',
    translationCacheMaxBytes: '翻译缓存容量上限',
    translationCacheMaxEntries: '翻译缓存条数上限',
    enableAIContext: 'AI 智能上下文',
    glossaryEnabled: '术语库',
    enableAIMultiSegment: 'AI 多段翻译',
    aiMultiSegmentMaxSegments: 'AI 多段每批最多片段数',
    aiMultiSegmentMaxCharacters: 'AI 多段每批最多字符数',
    nativeBatchTranslationEnabled: '原生翻译合批',
    informationHighlight: '信息高亮',
    bilingualSentenceHighlightEnabled: '双语逐句高亮',
    bilingualSentenceHighlightStyle: '逐句高亮样式',
    bilingualSentenceHighlightAppearance: '逐句高亮自定义外观',
    bilingualSentenceHighlightProfiles: '已保存的逐句高亮样式',
    activeSentenceHighlightProfileId: '当前逐句高亮配置',
    contextMenuEnabled: '右键全文翻译',
    pageTitleTranslationEnabled: '翻译页面标题',
    sidebarTranslationEnabled: '侧边栏翻译',
    minTranslationTextLength: '翻译段落最少字符数',
    eagerTranslationCharacters: '免滚动预翻译字符数',
    longParagraphLineBreakEnabled: '长段落自动换行',
    translationBeforeOriginal: '译文在原文之前',
    floatingBallHoverDelay: '悬浮球展开延迟',
    floatingBallCompact: '缩小悬浮球',
    floatingBallSettingsEntryVisible: '悬浮球设置入口',
    floatingBallCollapsedOpacity: '悬浮球收起不透明度',
    floatingBallDefaultMargin: '悬浮球默认边距',
    floatingBallPopoutMargin: '悬浮球弹出边距',
    paragraphCopyEnabled: '段落复制',
    sectionTranslationHotkeyEnabled: '局部翻译快捷键',
    sectionTranslationRules: '记住的翻译区域',
    selectionAreaEnabled: '圈选翻译',
    imageTranslationMangaEnabled: '漫画连续翻译入口',
    imageTranslationInferenceBackend: '本地处理后端',
    imageTranslationMangaPromptEnabled: '独立漫画按钮',
    imageTranslationMangaDownloadConfirmed: '已了解漫画资源下载',
    imageTranslationMangaSites: '自定义漫画网站',
    imageTranslationMangaPrefetchPages: '提前翻译后续页面',
    imageTranslationMangaCachePages: '快速缓存图片数量',
    imageTranslationHoverEnabled: '图片悬浮按钮',
    imageTranslationContextMenuEnabled: '图片右键菜单',
    freeTranslationTimeoutMs: '每路免费翻译超时',
    freeTranslationCooldownMs: '免费翻译失败后休息',
    selectionTranslatorAutoDismiss: '继续阅读时自动收起',
    selectionTranslatorBidirectional: '中英双向划词',
    selectionDictionarySource: '词典来源',
    selectionDictionaryRecipe: '自定义词典',
    selectionDictionaryWorkspace: '词典与学习卡',
    vocabularyBookEnabled: '单词本',
    vocabularyReencounterEnabled: '再次遇见收藏表达',
    maxConcurrentTranslations: '翻译并发数',
    translationRequestsPerSecond: '每秒最多请求数',
    translationRequestsPerMinute: '每分钟最多请求数',
    apiKeyRecoveryMs: '失败 Key 冷却时间',
    translationMaxRetries: '失败后最多重试',
    translationBackoffBaseMs: '退避初始间隔',
    translationBackoffMaxMs: '退避最大间隔',
    translationProgressPanelEnabled: '翻译进度面板',
    inputBoxTranslationInterval: '输入框翻译触发间隔',
    interfaceSkin: '界面皮肤', interfaceSkinMode: '皮肤切换方式', interfaceFont: '界面字体', interfaceVisibility: '界面栏目',
    popupModuleOrder: '菜单栏布局顺序', popupQuickFeatureVisibility: '快捷功能卡片', popupQuickFeatureOrder: '快捷功能顺序',
    translationSidepanelScope: '侧边栏显示范围',
    translationAppearance: '译文外观', matchSourceFont: '译文字体对齐原文', browserDefaultTranslationFont: '浏览器默认译文字体', translationStyleProfiles: '译文样式', activeTranslationStyleProfileId: '译文样式',
    siteAdaptation: '网站规则', alwaysTranslateDomains: '网站规则', disabledExtensionDomains: '网站规则', translationOnlyDomains: '网站规则',
    informationHighlightEnabledDomains: '网站规则', informationHighlightDisabledDomains: '网站规则',
    excludedLanguages: '跳过翻译的语言', excludedTags: '不翻译的标签', videoSubtitleAppearance: '视频字幕外观',
    videoSentenceLearningAppearance: '完整句学习外观',
    system_role: 'System 提示词', user_role: 'User 提示词', glossaryLibraries: '术语库内容',
    contextMenuEntries: '右键菜单入口', shareCard: '双语卡片',
    contextMenuShowTargetLanguage: '右键菜单显示目标语言', contextMenuShowShortcut: '右键菜单显示快捷键',
    hoverShortcutBeforeDisable: '已保存的悬浮快捷键', selectionTranslatorModeBeforeDisable: '已保存的划词模式',
    videoLocalModel: '本地语音识别模型', videoTranscriptionProvider: '语音识别方式', videoNativeAsrBaseUrl: '本机语音识别地址', requestHeaderRules: '移除来源请求头',
    toolbarClickAction: '工具栏图标点击行为', floatingBallToolsDisplay: '悬浮球按钮显示方式', floatingBallClickAction: '悬浮球点击行为',
    favoriteServices: '常用翻译服务', disabledTranslationServices: '已关闭翻译服务', customOpenAIProviders: '自定义 OpenAI 服务',
    compositeTranslationProviders: '组合翻译服务', apiKeyRotationEnabled: '自动轮换', model: '服务模型', customModel: '自定义模型',
    customModels: '自定义模型列表', modelThinking: '模型 Thinking', requireApiKey: 'API Key 校验',
    minimaxBillingPlan: 'MiniMax 计费方案', minimaxRegion: 'MiniMax API 区域', mimoBillingPlan: 'MiMo 计费方案', mimoRegion: 'MiMo API 区域',
    customBody: '自定义请求体', proxy: '代理地址', custom: '自定义服务地址', deeplApiPlan: 'DeepL API 套餐', deeplx: 'DeepLX 服务地址',
    newApiUrl: 'New API 地址', azureOpenaiEndpoint: 'Azure 端点', deepseekApiType: 'DeepSeek API 格式', deepseekThinkingMode: 'DeepSeek 思考模式',
    hoverTranslationService: '悬浮翻译服务', selectionTranslationService: '划词翻译服务', imageTranslationService: '图片翻译服务',
    hotkey: '鼠标悬浮快捷键', customHotkey: '自定义悬浮快捷键', paragraphCopyHotkey: '段落复制快捷键', customParagraphCopyHotkey: '自定义段落复制快捷键',
    paragraphCopyContent: '段落复制内容', sectionTranslationHotkey: '局部翻译快捷键组合', customSectionTranslationHotkey: '自定义局部翻译快捷键',
    selectionTranslatorPresentation: '划词呈现方式', selectionTranslatorMode: '划词显示模式', selectionTranslatorTrigger: '划词触发方式',
    selectionTranslatorHotkey: '划词快捷键', customSelectionTranslatorHotkey: '自定义划词快捷键', selectionClickSelectEnabled: '点击选区翻译', selectionClickSelectHotkey: '点击选区快捷键', selectionTtsVoices: '划词朗读音色',
    selectionTtsMode: '朗读合成策略', selectionTtsLocalVoice: '本地朗读音色', selectionTtsRate: '朗读语速',
    selectionTtsOnlineSources: '在线朗读来源顺序', selectionTtsOpenAiModel: 'OpenAI 朗读模型', selectionTtsOpenAiVoice: 'OpenAI 朗读音色',
    inputBoxTranslationTrigger: '输入框翻译触发方式', customInputBoxTranslationHotkey: '自定义输入框翻译快捷键',
    inputBoxTranslationTarget: '输入框翻译目标语言', inputBoxTranslationOutputMode: '输入框翻译输出方式',
    inputBoxTranslationService: '输入框翻译服务', inputBoxTranslationModel: '输入框翻译模型',
    inputBoxTranslationPrompt: '输入框翻译提示词', inputBoxTranslationSystemPrompt: '输入框翻译系统提示词',
    inputBoxTranslationDelimiterEnabled: '输入框部分翻译分隔符', inputBoxTranslationDelimiter: '输入框部分翻译分隔字符',
    fullPageTranslationMode: '全文翻译范围', floatingBallPosition: '悬浮球位置', floatingBallVerticalPosition: '悬浮球高度',
    floatingBallHotkey: '全文翻译快捷键', customFloatingBallHotkey: '自定义全文快捷键', quickTranslationProfiles: '快捷翻译方案',
    floatingBallDisabledDomains: '禁用悬浮球网站', imageTranslationOcrEngine: '图片识别方式',
    selectionAreaHotkey: '圈选快捷键', customSelectionAreaHotkey: '自定义圈选快捷键',
    areaTranslationMode: '圈选翻译方式', areaTranslationService: '圈选翻译服务', areaRecognitionMode: '圈选识别方式',
    areaVisionPrompt: '模型识图提示词', modelVision: '模型识图能力覆盖',
    videoCourseAutoStart: '课程网站自动翻译', videoService: '视频翻译服务', videoSourceLanguage: '视频原语言',
    videoGlossaryIds: '字幕术语库', videoSubtitleDisplayMode: '视频字幕显示模式',
    privacyProtection: '翻译隐私防护', aiRequestTimeoutMs: 'AI 翻译请求超时',
    serviceRequestLimits: '服务请求限制', modelRequestLimits: '模型请求限制',
    freeTranslationOrder: '免费翻译顺序', freeTranslationMode: '免费翻译分配方式', myMemoryEmail: 'MyMemory 邮箱',
    translationScope: '识别全部节点', translationLoadingStyle: '段落加载样式',
    documentService: '文档翻译服务', documentGlossaryIds: '文档术语库', documentTranslateImages: '翻译文档内嵌图片', documentModel: '文档翻译模型', documentCustomModel: '文档自定义模型',
    translationCenterServices: '翻译中心服务', translationCenterSourceLanguage: '翻译中心源语言',
    translationCenterTargetLanguage: '翻译中心目标语言', translationCenterLayout: '翻译中心结果布局',
    personalCorrectionsEnabled: '个人校订',
};
// 端点、路由模型与凭据一起选择，防止自动合并把某端的密钥绑定到另一端的新地址。
const CONNECTION_FIELDS = new Set<string>([
    'videoTranscriptionProvider', 'videoNativeAsrBaseUrl',
    ...CONFIG_CREDENTIAL_FIELDS, ...SERVICE_FIELDS, 'translationCenterServices', 'favoriteServices',
    'quickTranslationProfiles', 'smartRouting', 'writing', 'harness', 'serviceRegion', 'customModels', 'modelThinking',
    'requireApiKey', 'apiKeyRotationEnabled', 'inputBoxTranslationModel', 'deepseekApiType', 'deepseekThinkingMode', 'proxy', 'custom', 'deeplx', 'customBody', 'customOpenAIProviders',
    'newApiUrl', 'azureOpenaiEndpoint', 'deeplApiPlan', 'minimaxBillingPlan', 'minimaxRegion',
    'mimoBillingPlan', 'mimoRegion', 'model', 'customModel', 'documentModel', 'documentCustomModel',
    'featureModels', 'discoveredModels',
]);
const PRIVATE_FIELDS = new Set(['system_role', 'user_role', 'activeTranslationStyleProfileId', 'myMemoryEmail', 'areaVisionPrompt', 'inputBoxTranslationPrompt', 'inputBoxTranslationSystemPrompt', 'selectionDictionaryWorkspace']);
const CONFIG_CREDENTIAL_FIELD_SET = new Set<string>(CONFIG_CREDENTIAL_FIELDS);
const SETTINGS_SCHEMA = new Config() as unknown as DriveSyncConfig;
const KNOWN_SETTINGS = new Set(Object.keys(SETTINGS_SCHEMA));

export function validateDriveSyncConsent(includeSensitive: unknown): asserts includeSensitive is boolean {
    if (typeof includeSensitive !== 'boolean') throw new DriveConfigError('敏感信息同步选项必须为布尔值。');
}

/** 已知连接整个排除，未知根字段保守排除；嵌套对象仅检查凭据字段与敏感键名，避免顶层服务键（如 model/custom/deeplx）误伤普通偏好映射。 */
function containsExcludedSettings(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, child]) => CONFIG_CREDENTIAL_FIELD_SET.has(key)
        || isSensitiveConfigKey(key) || containsExcludedSettings(child));
}
/** 归一化器是已知嵌套设置的结构边界；额外字段或伪装成标量的对象整组排除。 */
function hasUnknownStructure(value: unknown, normalized: unknown): boolean {
    if (Array.isArray(value)) {
        if (!Array.isArray(normalized)) return true;
        // 普通标量列表可能因枚举退役、去重而缩短；长度变化不代表带入了未知结构。
        // 对象列表仍逐项核对，不能借归一化器丢弃对象来隐藏额外字段或凭据。
        const scalar = (child: unknown) => child === null || typeof child !== 'object';
        if (value.every(scalar) && normalized.every(scalar)) return false;
        return value.length !== normalized.length || value.some((child, index) => hasUnknownStructure(child, normalized[index]));
    }
    if (!record(value)) return false;
    return !record(normalized) || Object.keys(value).some(key => !Object.hasOwn(normalized, key) || hasUnknownStructure(value[key], normalized[key]));
}
export function projectDriveSyncConfig(config: DriveSyncConfig, includeSensitive = false): DriveSyncConfig {
    validateDriveSyncConsent(includeSensitive);
    validateTree(config);
    if (includeSensitive) return structuredClone(config);
    const normalized = toDriveSyncConfig(config);
    return Object.fromEntries(Object.entries(config).filter(([key, value]) => KNOWN_SETTINGS.has(key)
        && !RETIRED_DRIVE_SYNC_KEYS.has(key)
        && !CONNECTION_FIELDS.has(key) && !PRIVATE_FIELDS.has(key)
        // 网站规则的 custom 是规则包，content.key 是诊断标签；按结构白名单校验后返回归一化结果，
        // 既兼容旧备份缺省字段，又不能把这两个字段名的例外放宽到其他配置中的凭据。
        && (key === 'siteAdaptation'
            ? isValidDriveSiteAdaptation(value)
            : key === 'selectionDictionaryWorkspace'
                ? !hasUnknownStructure(value, normalized[key])
                : !containsExcludedSettings(value) && !hasUnknownStructure(value, normalized[key]))
        && (!(value && typeof value === 'object') || SETTINGS_SCHEMA[key] !== null && typeof SETTINGS_SCHEMA[key] === 'object'))
        .map(([key, value]) => [key, projectDriveSettingValue(key, value, normalized)]));
}

/** 普通范围替换可备份设置；旧备份缺失的可备份设置及本机完整连接、未知字段和私密偏好保留。 */
export function restoreDriveSyncSettings(local: DriveSyncConfig, settings: DriveSyncConfig): DriveSyncConfig {
    const projected = projectDriveSyncConfig(local);
    const preserved = Object.fromEntries(Object.entries(local).filter(([key]) => !Object.hasOwn(projected, key)
        || !Object.hasOwn(settings, key)));
    return {...structuredClone(settings), ...structuredClone(preserved)};
}

const DRIVE_THEME_LABELS: Readonly<Record<string, string>> = {
    auto: '跟随操作系统',
    light: '亮色主题',
    dark: '暗色主题',
};
const DRIVE_STYLE_LABELS = new Map<number, string>(TRANSLATION_STYLE_PRESETS.map(item => [item.value, item.label]));
const fieldLabel = (field: string): string | undefined => Object.hasOwn(VISIBLE_FIELDS, field) ? VISIBLE_FIELDS[field] : undefined;
const CONNECTION_SUMMARIES: [string, readonly string[]][] = [
    ['settings.cloud.changed.credentials', CONFIG_CREDENTIAL_FIELDS],
    ['settings.cloud.changed.requests', ['proxy', 'custom', 'deeplx', 'customBody', 'newApiUrl', 'azureOpenaiEndpoint', 'videoNativeAsrBaseUrl']],
    ['settings.cloud.changed.models', ['model', 'customModel', 'customModels', 'modelThinking', 'documentModel', 'documentCustomModel', 'inputBoxTranslationModel', 'featureModels', 'discoveredModels']],
    ['settings.cloud.changed.services', [...SERVICE_FIELDS, 'translationCenterServices', 'favoriteServices', 'quickTranslationProfiles', 'smartRouting']],
    ['settings.cloud.changed.customServices', ['customOpenAIProviders']],
    ['settings.cloud.changed.assistants', ['writing', 'harness']],
    ['settings.cloud.changed.options', ['serviceRegion', 'requireApiKey', 'apiKeyRotationEnabled', 'deepseekApiType', 'deepseekThinkingMode', 'deeplApiPlan', 'minimaxBillingPlan', 'minimaxRegion', 'mimoBillingPlan', 'mimoRegion', 'videoTranscriptionProvider']],
];
function connectionDetails(local: DriveSyncConfig, remote: DriveSyncConfig): string[] {
    return CONNECTION_SUMMARIES.filter(([, keys]) => keys.some(key => !driveValuesEqual(local[key], remote[key]))).map(([label]) => label);
}
function partition(config: DriveSyncConfig) {
    const connection: DriveSyncConfig = {};
    const settings: DriveSyncConfig = {};
    for (const [key, value] of Object.entries(config)) (CONNECTION_FIELDS.has(key) ? connection : settings)[key] = value;
    return {connection, settings};
}

function previewConnection(value: unknown): string {
    if (!record(value) || Object.keys(value).length === 0) return '空值';
    // 只允许内置服务 ID 和服务数量进入摘要，不能返回用户起的名字、模型、地址或任何凭据。
    const service = typeof value.service === 'string' && (servicesType.machine.has(value.service) || servicesType.AI.has(value.service)) ? value.service : 'custom';
    const count = Array.isArray(value.customOpenAIProviders) ? value.customOpenAIProviders.length : 0;
    return `翻译连接：${service}；自定义服务：${count}；凭据和地址已隐藏`;
}
function previewValue(value: unknown, sensitive: boolean, field: string): string {
    if (value === undefined) return '已删除';
    if (value === '' || value === null || (Array.isArray(value) && value.length === 0)
        || (record(value) && Object.keys(value).length === 0)) return '空值';
    if (sensitive) return '已设置（内容隐藏）';
    if (typeof value === 'boolean') return value ? '开启' : '关闭';
    if (typeof value === 'number') {
        if (field === 'style') {
            const styleLabel = DRIVE_STYLE_LABELS.get(value);
            if (styleLabel) return styleLabel;
        }
        if (field === 'translationCacheMaxBytes' && Number.isFinite(value)) return `${Number((value / 1024 / 1024).toFixed(2))} MiB`;
        if (field.endsWith('Ms') || field.endsWith('Delay') || field === 'selectionTranslatorDelay' || field === 'inputBoxTranslationInterval') return `${value} ms`;
        if (field === 'floatingBallCollapsedOpacity' || field === 'videoSubtitleFontSize') return `${value}%`;
        if (field === 'floatingBallDefaultMargin' || field === 'floatingBallPopoutMargin') return `${value} px`;
    }
    if (field === 'theme' && typeof value === 'string' && Object.hasOwn(DRIVE_THEME_LABELS, value)) return DRIVE_THEME_LABELS[value]!;
    if (field === 'from' && value === 'auto') return '自动检测';
    if (field === 'from' || field === 'to') {
        const option = translationLanguageOptions.find(item => item.value === value);
        if (option) return option.label;
    }
    return (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 160);
}

export function buildDriveSyncDiff(base: DriveSyncConfig | null, local: DriveSyncConfig, remote: DriveSyncConfig): DriveSyncDiff {
    const fields: DriveSyncField[] = [];
    const changes: DriveSyncChange[] = [];
    const walk = (path: string[], before: unknown, left: unknown, right: unknown, atomic = false): unknown => {
        if (driveValuesEqual(left, right)) return left;
        // 已知的复合偏好整体比较，避免把一组外观/站点规则拆成许多无法辨认的子字段。
        if (!atomic && record(left) && record(right) && !(path.length === 1 && fieldLabel(path[0]))) {
            const result: DriveSyncConfig = {};
            const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
            for (const key of keys) {
                const value = walk([...path, key], record(before) ? before[key] : undefined, left[key], right[key]);
                if (value !== undefined) result[key] = value;
            }
            return result;
        }
        const recommended = base === null ? null : driveValuesEqual(left, before) ? 'remote'
            : driveValuesEqual(right, before) ? 'local' : null;
        const root = path[0];
        const sensitive = atomic || PRIVATE_FIELDS.has(root) || path.length !== 1 || !fieldLabel(root) || (typeof left === 'object' && left !== null) || (typeof right === 'object' && right !== null);
        const id = String(fields.length);
        fields.push({path, local: left, remote: right, recommended});
        changes.push({
            id, label: atomic ? '翻译连接与凭据（整组）' : fieldLabel(root) ?? '私密或自定义设置',
            sensitive, local: atomic ? previewConnection(left) : previewValue(left, sensitive, root), remote: atomic ? previewConnection(right) : previewValue(right, sensitive, root),
            conflict: recommended === null, recommended,
            ...(atomic ? {details: connectionDetails(left as DriveSyncConfig, right as DriveSyncConfig)} : {}),
        });
        return recommended === 'remote' ? right : left;
    };
    const left = partition(local);
    const right = partition(remote);
    const before = base === null ? null : partition(base);
    const settings = walk([], before?.settings, left.settings, right.settings) as DriveSyncConfig;
    const connection = walk([], before?.connection, left.connection, right.connection, true) as DriveSyncConfig;
    return {draft: structuredClone({...settings, ...connection}), fields, changes};
}

export function resolveDriveSyncDiff(diff: DriveSyncDiff, choices: unknown): DriveSyncConfig {
    if (!record(choices)) throw new DriveConfigError('同步差异选择无效');
    const result = structuredClone(diff.draft);
    diff.fields.forEach((field, index) => {
        const choice = choices[String(index)] ?? field.recommended;
        if (choice !== 'local' && choice !== 'remote') throw new DriveConfigError('请为每个冲突选择本机或云端配置');
        if (field.path.length === 0) {
            for (const key of CONNECTION_FIELDS) delete result[key];
            Object.assign(result, structuredClone(field[choice]));
            return;
        }
        let target = result;
        for (const key of field.path.slice(0, -1)) target = target[key] as DriveSyncConfig;
        const key = field.path.at(-1)!;
        const value = field[choice];
        if (value === undefined) delete target[key];
        else target[key] = structuredClone(value);
    });
    return result;
}
