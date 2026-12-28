/**
 * @file src/core/config/diff.ts
 * 文件职责：把两份配置转换为可供预览的结构化差异，同时确保凭据和嵌套敏感内容只显示脱敏摘要。
 * 主要内容：维护设置字段到页面分组及中文标签的注册表 FIELD_DEFINITIONS，结合 diffLabels 与 diffFormatters 执行字段级和映射级比较，生成稳定排序的分组差异结果。
 * 模块边界：本文件是无浏览器副作用的纯配置算法，不读取存储、不打开确认框也不执行恢复；设置页面只消费其脱敏后的 ConfigDiffResult。
 */
import {CONFIG_CREDENTIAL_FIELDS, isSensitiveConfigKey, jsonValuesEqual as valuesEqual} from './credentials';
import {
    configRecord,
    DEPTH_LIMITED_PREVIEW,
    DEPTH_LIMITED_SUMMARY,
    formatArray,
    formatBoolean,
    formatCompositeTranslationProviders,
    formatContextMenuEntries,
    formatCustomBody,
    formatCustomOpenAIProviders,
    formatCustomScriptProviders,
    formatDiscoveredModels,
    formatEnum,
    formatFeatureModels,
    formatGlossaryLibraries,
    formatGlossarySelection,
    formatHarness,
    formatInformationHighlight,
    formatInterfaceVisibility,
    formatMangaSiteRules,
    formatModelRequestLimits,
    formatNumber,
    formatPopupInlineToolVisibility,
    formatPopupModuleOrder,
    formatPopupQuickFeatureOrder,
    formatPopupQuickFeatureVisibility,
    formatPrivacyProtection,
    formatPrompt,
    formatQuickTranslationProfiles,
    formatRecord,
    formatRequestHeaderRules,
    formatRequestRate,
    formatService,
    formatServiceRequestLimits,
    formatShareCard,
    formatSiteAdaptation,
    formatSmartRoutingThinkingByTier,
    formatString,
    formatTranslationAppearanceValue,
    formatValue,
    formatVideoCourseAutoStart,
    formatVideoSentenceLearningAppearance,
    formatVideoSubtitleAppearance,
    formatWriting,
    isRecord,
    sanitizeSensitiveValue,
    type ValueFormatter,
} from './diffFormatters';
import {
    BILLING_PLAN_LABELS,
    DEEPL_API_PLAN_LABELS,
    DEEPSEEK_API_LABELS,
    DEEPSEEK_THINKING_LABELS,
    DISPLAY_LABELS,
    EXCLUDED_DIFF_FIELDS,
    FLOATING_BALL_CLICK_ACTION_LABELS,
    FLOATING_BALL_TOOLS_DISPLAY_LABELS,
    FLOATING_HOTKEY_LABELS,
    FULL_PAGE_MODE_LABELS,
    HOVER_TRIGGER_LABELS,
    INPUT_OUTPUT_LABELS,
    INPUT_TRIGGER_LABELS,
    INTERFACE_FONT_LABELS,
    INTERFACE_SKIN_LABELS,
    INTERFACE_SKIN_MODE_LABELS,
    LANGUAGE_LABELS,
    labelsFor,
    LOCAL_TTS_MODE_LABELS,
    LOCAL_TTS_VOICE_LABELS,
    PARAGRAPH_COPY_CONTENT_LABELS,
    REGION_LABELS,
    SELECTION_MODE_LABELS,
    SELECTION_TRIGGER_LABELS,
    SELECTION_TTS_ONLINE_SOURCE_LABELS,
    SELECTION_TTS_OPENAI_VOICE_LABELS,
    serviceName,
    SIDE_LABELS,
    SIDEPANEL_SCOPE_LABELS,
    SMART_ROUTING_FIELD_LABELS,
    SMART_ROUTING_MODE_LABELS,
    STYLE_LABELS,
    THEME_LABELS,
    TRANSLATION_APPEARANCE_FIELD_LABELS,
    TRANSLATION_LOADING_STYLE_LABELS,
    TRANSLATION_SCOPE_LABELS,
    UI_LANGUAGE_LABELS,
    VIDEO_DISPLAY_MODE_LABELS,
    VIDEO_LOCAL_MODEL_LABELS,
    VIDEO_SOURCE_LANGUAGE_LABELS,
    VIDEO_SUBTITLE_MODE_HOTKEY_ACTION_LABELS,
} from './diffLabels';
import {WORD_DICTIONARY_SOURCE_OPTIONS} from './selectionDictionary';
import {SENTENCE_HIGHLIGHT_STYLES} from './sentenceHighlight';
import {parseApiKeyRequirementKey} from './validation';

export const CONFIG_DIFF_GROUPS = [
    {id: 'general', label: '通用设置'},
    {id: 'translationServices', label: '翻译服务'},
    {id: 'translation', label: '翻译设置'},
    {id: 'siteRules', label: '网站规则'},
    {id: 'imageTranslation', label: '图片翻译'},
    {id: 'areaTranslation', label: '圈选翻译'},
    {id: 'videoSubtitles', label: '视频字幕翻译'},
    {id: 'advanced', label: '高级'},
    {id: 'tools', label: '工具'},
    {id: 'other', label: '其他'},
] as const;

export type ConfigDiffGroupId = typeof CONFIG_DIFF_GROUPS[number]['id'];

export interface ConfigDiffItem {
    key: string;
    label: string;
    before: string;
    after: string;
}

export interface ConfigDiffGroup {
    id: ConfigDiffGroupId;
    label: string;
    changes: ConfigDiffItem[];
}

export interface ConfigDiffResult {
    changeCount: number;
    groups: ConfigDiffGroup[];
}

interface MappingDefinition {
    itemLabel: (key: string) => string;
    format: ValueFormatter;
    formatItem?: (value: unknown, key: string) => string;
}

interface FieldDefinition {
    group: ConfigDiffGroupId;
    label: string;
    format?: ValueFormatter;
    mapping?: MappingDefinition;
}

const CREDENTIAL_FIELDS = new Set<string>(CONFIG_CREDENTIAL_FIELDS);
const CONTENT_UPDATED_DIFF_FIELDS = new Set<string>([
    'glossaryLibraries',
    'bilingualSentenceHighlightProfiles',
    'activeSentenceHighlightProfileId',
    'translationStyleProfiles',
    'activeTranslationStyleProfileId',
    'siteAdaptation',
    'discoveredModels',
    'videoSubtitleAppearance',
    'imageTranslationMangaSites',
    'selectionDictionaryWorkspace',
    'writing',
    'harness',
]);
const TOOLBAR_CLICK_ACTION_LABELS = new Map<unknown, string>([
    ['popup', '打开快捷面板'],
    ['translate', '翻译/显示原文'],
]);
const SENTENCE_HIGHLIGHT_STYLE_LABELS = labelsFor(SENTENCE_HIGHLIGHT_STYLES);
const SENTENCE_HIGHLIGHT_APPEARANCE_FIELD_LABELS = new Map<string, string>([
    ['backgroundColor', '高亮底色'],
    ['backgroundOpacity', '底色不透明度'],
    ['lineColor', '下划线颜色'],
    ['lineOpacity', '下划线不透明度'],
    ['lineStyle', '下划线形态'],
    ['lineThickness', '线条粗细'],
    ['customCss', 'CSS'],
]);
const SENTENCE_HIGHLIGHT_LINE_STYLE_LABELS = new Map<unknown, string>([
    ['none', '无下划线'],
    ['solid', '实线'],
    ['dotted', '点线'],
    ['dashed', '虚线'],
    ['double', '双线'],
    ['wavy', '波浪线'],
]);
const WORD_DICTIONARY_SOURCE_LABELS = labelsFor(WORD_DICTIONARY_SOURCE_OPTIONS);
const IMAGE_OCR_ENGINE_LABELS = new Map<unknown, string>([
    ['tesseract', 'Tesseract（轻量模型）'],
    ['paddle', 'PaddleOCR（标准模型）'],
    ['hybrid', '智能混合（推荐）'],
    ['vision', '云端视觉'],
]);
const IMAGE_INFERENCE_BACKEND_LABELS = new Map<unknown, string>([
    ['auto', '自动'],
    ['cpu', 'CPU（WASM）'],
]);

function toSnakeCase(value: string): string {
    return value
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^a-zA-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase();
}

function serviceMapping(label: string, format: ValueFormatter = formatValue): MappingDefinition {
    return {
        itemLabel: (key) => `${serviceName(key)}${label}`,
        format,
    };
}

function apiKeyRequirementMapping(): MappingDefinition {
    return {
        itemLabel: (key) => {
            const parsed = parseApiKeyRequirementKey(key);
            if (!parsed) return `${serviceName(key)} API Key 校验`;
            const [service, model] = parsed;
            return `${serviceName(service)} · ${model || '默认模型'} API Key 校验`;
        },
        format: formatBoolean,
    };
}

const FIELD_DEFINITIONS: Record<string, FieldDefinition> = {
    on: {group: 'general', label: '插件状态', format: formatBoolean},
    uiLanguage: {group: 'general', label: '界面语言', format: (value) => formatEnum(value, UI_LANGUAGE_LABELS)},
    from: {group: 'general', label: '默认源语言', format: (value) => formatEnum(value, LANGUAGE_LABELS)},
    to: {group: 'general', label: '默认目标语言', format: (value) => formatEnum(value, LANGUAGE_LABELS)},
    theme: {group: 'general', label: '主题', format: (value) => formatEnum(value, THEME_LABELS)},
    interfaceSkin: {group: 'general', label: '界面皮肤', format: (value) => formatEnum(value, INTERFACE_SKIN_LABELS)},
    interfaceSkinMode: {group: 'general', label: '皮肤切换方式', format: (value) => formatEnum(value, INTERFACE_SKIN_MODE_LABELS)},
    interfaceFont: {group: 'general', label: '界面字体', format: (value) => formatEnum(value, INTERFACE_FONT_LABELS)},
    interfaceVisibility: {group: 'general', label: '界面栏目', format: formatInterfaceVisibility},
    popupModuleOrder: {group: 'general', label: '菜单栏布局顺序', format: formatPopupModuleOrder},
    toolbarClickAction: {group: 'general', label: '工具栏图标点击行为', format: value => formatEnum(value, TOOLBAR_CLICK_ACTION_LABELS)},
    translationSidepanelScope: {group: 'general', label: '侧边栏显示范围', format: (value) => formatEnum(value, SIDEPANEL_SCOPE_LABELS)},
    popupQuickFeatureVisibility: {group: 'general', label: '快捷功能卡片', format: formatPopupQuickFeatureVisibility},
    popupInlineToolVisibility: {group: 'general', label: '行内工具按钮', format: formatPopupInlineToolVisibility},
    popupQuickFeatureOrder: {group: 'general', label: '快捷功能顺序', format: formatPopupQuickFeatureOrder},

    display: {group: 'general', label: '翻译模式', format: (value) => formatEnum(value, DISPLAY_LABELS)},
    style: {group: 'general', label: '译文样式', format: (value) => formatEnum(value, STYLE_LABELS)},
    matchSourceFont: {group: 'general', label: '译文字体对齐原文', format: formatBoolean},
    browserDefaultTranslationFont: {group: 'general', label: '浏览器默认译文字体', format: formatBoolean},
    translationStyleProfiles: {group: 'general', label: '我的样式', format: value => Array.isArray(value) ? formatArray(value.map(profile => isRecord(profile) ? profile.name : profile)) : formatValue(value)},
    activeTranslationStyleProfileId: {group: 'general', label: '选择样式', format: value => value ? '已选择保存的配置' : '未选择'},
    translationAppearance: {group: 'general', label: '译文外观', mapping: {
        itemLabel: (key) => TRANSLATION_APPEARANCE_FIELD_LABELS.get(key) ?? key,
        format: formatTranslationAppearanceValue,
    }},
    disableFloatingBall: {group: 'general', label: '全文翻译悬浮球', format: (value) => formatBoolean(value, true)},
    floatingBallToolsDisplay: {group: 'general', label: '悬浮球按钮显示方式', format: (value) => formatEnum(value, FLOATING_BALL_TOOLS_DISPLAY_LABELS)},
    floatingBallHoverDelay: {group: 'general', label: '悬浮球展开延迟', format: (value) => formatNumber(value, ' ms')},
    floatingBallClickAction: {group: 'general', label: '悬浮球点击行为', format: (value) => formatEnum(value, FLOATING_BALL_CLICK_ACTION_LABELS)},
    floatingBallCompact: {group: 'general', label: '缩小悬浮球', format: formatBoolean},
    floatingBallSettingsEntryVisible: {group: 'general', label: '悬浮球设置入口', format: formatBoolean},
    floatingBallCollapsedOpacity: {group: 'general', label: '悬浮球收起不透明度', format: (value) => formatNumber(value, '%')},
    floatingBallDefaultMargin: {group: 'general', label: '悬浮球默认边距', format: (value) => formatNumber(value, ' px')},
    floatingBallPopoutMargin: {group: 'general', label: '悬浮球弹出边距', format: (value) => formatNumber(value, ' px')},
    translationProgressPanelEnabled: {group: 'general', label: '翻译进度面板', format: formatBoolean},
    bilingualSentenceHighlightEnabled: {group: 'translation', label: '双语逐句高亮', format: formatBoolean},
    informationHighlight: {group: 'translation', label: '信息高亮', format: formatInformationHighlight},
    bilingualSentenceHighlightStyle: {group: 'translation', label: '逐句高亮样式', format: value => formatEnum(value, SENTENCE_HIGHLIGHT_STYLE_LABELS)},
    bilingualSentenceHighlightProfiles: {group: 'translation', label: '已保存的逐句高亮样式', format: value => Array.isArray(value) ? formatArray(value.map(profile => isRecord(profile) ? profile.name : profile)) : formatValue(value)},
    activeSentenceHighlightProfileId: {group: 'translation', label: '当前逐句高亮配置', format: value => value ? '已选择保存的配置' : '未选择'},
    bilingualSentenceHighlightAppearance: {group: 'translation', label: '逐句高亮自定义外观', mapping: {
        itemLabel: key => SENTENCE_HIGHLIGHT_APPEARANCE_FIELD_LABELS.get(key) ?? key,
        format: formatValue,
        formatItem: (value, key) => {
            if (value === null || value === undefined || value === '' || value === 'default') return '跟随预设';
            if (key === 'lineStyle') return formatEnum(value, SENTENCE_HIGHLIGHT_LINE_STYLE_LABELS);
            if (key === 'customCss') return formatString(String(value));
            if (key === 'lineThickness') return formatNumber(value, 'px');
            if (key.endsWith('Opacity')) return formatNumber(value, '%');
            return formatValue(value);
        },
    }},

    service: {group: 'general', label: '默认翻译服务', format: formatService},
    favoriteServices: {group: 'translationServices', label: '常用翻译服务', format: (value) => Array.isArray(value) ? formatArray(value, formatService) : formatValue(value)},
    disabledTranslationServices: {group: 'translationServices', label: '已关闭翻译服务', format: (value) => Array.isArray(value) ? formatArray(value, formatService) : formatValue(value)},
    customOpenAIProviders: {group: 'translationServices', label: '自定义 OpenAI 服务', format: formatCustomOpenAIProviders},
    customScriptProviders: {group: 'translationServices', label: '脚本翻译服务', format: formatCustomScriptProviders},
    compositeTranslationProviders: {group: 'translationServices', label: '组合翻译服务', format: formatCompositeTranslationProviders},
    apiKeyRotationEnabled: {group: 'translationServices', label: '自动轮换', format: value => formatRecord(configRecord(value))},
    model: {group: 'translationServices', label: '服务模型', mapping: serviceMapping('模型')},
    customModel: {group: 'translationServices', label: '自定义模型', mapping: serviceMapping('自定义模型')},
    customModels: {group: 'translationServices', label: '自定义模型列表', mapping: serviceMapping('自定义模型列表')},
    modelThinking: {group: 'translationServices', label: '模型 Thinking', mapping: serviceMapping('模型 Thinking')},
    smartRouting: {group: 'translationServices', label: '智能分级路由', mapping: {
        itemLabel: (key) => SMART_ROUTING_FIELD_LABELS.get(key) ?? key,
        format: formatValue,
        formatItem: (value, key) => {
            if (key === 'enabled' || key === 'fallbackToPrimary') return formatBoolean(value);
            if (key === 'mode') return formatEnum(value, SMART_ROUTING_MODE_LABELS);
            if (key === 'fastService' || key === 'deepService') return value ? formatService(value) : '跟随当前服务';
            if (key === 'thinkingByTier') return formatSmartRoutingThinkingByTier(value);
            if (key === 'simpleMaxChars' || key === 'complexMinChars') return formatNumber(value, ' 字符');
            return formatValue(value);
        },
    }},
    serviceRegion: {group: 'translationServices', label: '服务区域', mapping: serviceMapping('服务区域')},
    nativeBatchTranslationEnabled: {group: 'translationServices', label: '原生翻译合批', mapping: serviceMapping('开启合并', formatBoolean)},
    requireApiKey: {group: 'translationServices', label: 'API Key 校验', mapping: apiKeyRequirementMapping()},
    minimaxBillingPlan: {group: 'translationServices', label: 'MiniMax 计费方案', format: (value) => formatEnum(value, BILLING_PLAN_LABELS)},
    minimaxRegion: {group: 'translationServices', label: 'MiniMax API 区域', format: (value) => formatEnum(value, REGION_LABELS)},
    mimoBillingPlan: {group: 'translationServices', label: 'MiMo 计费方案', format: (value) => formatEnum(value, BILLING_PLAN_LABELS)},
    mimoRegion: {group: 'translationServices', label: 'MiMo API 区域', format: (value) => formatEnum(value, REGION_LABELS)},
    customBody: {group: 'translationServices', label: '自定义请求体', mapping: serviceMapping('自定义请求体', formatCustomBody)},
    proxy: {group: 'translationServices', label: '代理地址', mapping: serviceMapping('代理地址', formatValue)},
    custom: {group: 'translationServices', label: '自定义服务地址', format: formatValue},
    deeplApiPlan: {group: 'translationServices', label: 'DeepL API 套餐', format: (value) => formatEnum(value, DEEPL_API_PLAN_LABELS)},
    deeplx: {group: 'translationServices', label: 'DeepLX 服务地址', format: formatValue},
    newApiUrl: {group: 'translationServices', label: 'New API 地址', format: formatValue},
    azureOpenaiEndpoint: {group: 'translationServices', label: 'Azure 端点', format: formatValue},
    system_role: {group: 'translationServices', label: 'System 提示词', mapping: serviceMapping(' System 提示词', formatPrompt)},
    user_role: {group: 'translationServices', label: 'User 提示词', mapping: serviceMapping(' User 提示词', formatPrompt)},
    deepseekApiType: {group: 'translationServices', label: 'DeepSeek API 格式', format: (value) => formatEnum(value, DEEPSEEK_API_LABELS)},
    deepseekThinkingMode: {group: 'translationServices', label: 'DeepSeek 思考模式', format: (value) => formatEnum(value, DEEPSEEK_THINKING_LABELS)},

    hoverTranslationService: {group: 'translation', label: '悬浮翻译服务', format: formatService},
    selectionTranslationService: {group: 'translation', label: '划词翻译服务', format: formatService},
    imageTranslationService: {group: 'tools', label: '图片翻译服务', format: formatService},
    hotkey: {group: 'translation', label: '鼠标悬浮快捷键', format: (value) => formatEnum(value, HOVER_TRIGGER_LABELS)},
    customHotkey: {group: 'translation', label: '自定义悬浮快捷键'},
    mouseHoverTranslationDelay: {group: 'translation', label: '悬浮翻译延迟', format: (value) => formatNumber(value, ' ms')},
    paragraphCopyEnabled: {group: 'translation', label: '段落复制', format: formatBoolean},
    paragraphCopyHotkey: {group: 'translation', label: '段落复制快捷键', format: value => value === 'custom' ? '自定义快捷键' : formatValue(value)},
    customParagraphCopyHotkey: {group: 'translation', label: '自定义段落复制快捷键'},
    paragraphCopyContent: {group: 'translation', label: '段落复制内容', format: (value) => formatEnum(value, PARAGRAPH_COPY_CONTENT_LABELS)},
    sectionTranslationHotkeyEnabled: {group: 'translation', label: '局部翻译快捷键', format: formatBoolean},
    sectionTranslationHotkey: {group: 'translation', label: '局部翻译快捷键组合', format: value => value === 'custom' ? '自定义快捷键' : formatValue(value)},
    customSectionTranslationHotkey: {group: 'translation', label: '自定义局部翻译快捷键'},
    sectionTranslationRules: {group: 'translation', label: '记住的翻译区域', format: value => Array.isArray(value) ? formatArray(value.map(rule => isRecord(rule) ? `${rule.site} · ${rule.mode === 'auto' ? '自动' : '提醒'}${rule.enabled === false ? ' · 已停用' : ''}` : rule)) : formatValue(value)},
    disableSelectionTranslator: {group: 'translation', label: '划词翻译', format: (value) => formatBoolean(value, true)},
    selectionTranslatorPresentation: {group: 'translation', label: '划词呈现方式', format: (value) => value === 'card' ? '卡片模式' : '普通翻译'},
    selectionTranslatorAutoDismiss: {group: 'translation', label: '继续阅读时自动收起', format: formatBoolean},
    selectionTranslatorMultiClick: {group: 'translation', label: '双击/三击选词触发', format: formatBoolean},
    selectionTranslatorMode: {group: 'translation', label: '划词显示模式', format: (value) => formatEnum(value, SELECTION_MODE_LABELS)},
    selectionTranslatorTrigger: {group: 'translation', label: '划词触发方式', format: (value) => formatEnum(value, SELECTION_TRIGGER_LABELS)},
    selectionTranslatorHotkey: {group: 'translation', label: '划词快捷键', format: (value) => formatEnum(value, SELECTION_TRIGGER_LABELS)},
    customSelectionTranslatorHotkey: {group: 'translation', label: '自定义划词快捷键'},
    selectionClickSelectEnabled: {group: 'translation', label: '两点选取', format: formatBoolean},
    selectionClickSelectHotkey: {group: 'translation', label: '点击选区快捷键'},
    selectionTranslatorDelay: {group: 'translation', label: '划词显示延迟', format: (value) => formatNumber(value, ' ms')},
    selectionTranslatorBidirectional: {group: 'translation', label: '中英双向划词', format: (value) => formatBoolean(value)},
    selectionDictionarySource: {group: 'translation', label: '词典来源', format: (value) => formatEnum(value, WORD_DICTIONARY_SOURCE_LABELS)},
    selectionDictionaryRecipe: {group: 'translation', label: '自定义词典'},
    selectionDictionaryWorkspace: {group: 'translation', label: '词典与学习卡', format: () => '已更新'},
    selectionTtsVoices: {group: 'translation', label: '划词朗读音色'},
    selectionTtsMode: {group: 'translation', label: '朗读合成策略', format: (value) => formatEnum(value, LOCAL_TTS_MODE_LABELS)},
    selectionTtsLocalVoice: {group: 'translation', label: '本地朗读音色', format: (value) => formatEnum(value, LOCAL_TTS_VOICE_LABELS)},
    selectionTtsRate: {group: 'translation', label: '朗读语速', format: (value) => formatNumber(value, 'x')},
    selectionTtsOnlineSources: {group: 'translation', label: '在线朗读来源顺序', format: (value) => Array.isArray(value) ? formatArray(value, item => formatEnum(item, SELECTION_TTS_ONLINE_SOURCE_LABELS)) : formatValue(value)},
    selectionTtsOpenAiModel: {group: 'translation', label: 'OpenAI 朗读模型'},
    selectionTtsOpenAiVoice: {group: 'translation', label: 'OpenAI 朗读音色', format: (value) => formatEnum(value, SELECTION_TTS_OPENAI_VOICE_LABELS)},
    inputBoxTranslationTrigger: {group: 'translation', label: '输入框翻译触发方式', format: (value) => formatEnum(value, INPUT_TRIGGER_LABELS)},
    customInputBoxTranslationHotkey: {group: 'translation', label: '自定义输入框翻译快捷键'},
    inputBoxTranslationTarget: {group: 'translation', label: '输入框翻译目标语言', format: (value) => formatEnum(value, LANGUAGE_LABELS)},
    inputBoxTranslationOutputMode: {group: 'translation', label: '输入框翻译输出方式', format: (value) => formatEnum(value, INPUT_OUTPUT_LABELS)},
    inputBoxTranslationInterval: {group: 'translation', label: '输入框翻译触发间隔', format: (value) => formatNumber(value, ' ms')},
    inputBoxTranslationService: {group: 'translation', label: '输入框翻译服务', format: formatService},
    inputBoxTranslationModel: {group: 'translation', label: '输入框翻译模型', format: (value) => typeof value === 'string' ? formatString(value) : formatValue(value)},
    inputBoxTranslationPrompt: {group: 'translation', label: '输入框翻译提示词', format: formatPrompt},
    inputBoxTranslationSystemPrompt: {group: 'translation', label: '输入框翻译系统提示词', format: formatPrompt},
    inputBoxTranslationDelimiterEnabled: {group: 'translation', label: '输入框部分翻译分隔符', format: formatBoolean},
    inputBoxTranslationDelimiter: {group: 'translation', label: '输入框部分翻译分隔字符'},
    contextMenuEnabled: {group: 'translation', label: '右键全文翻译', format: formatBoolean},
    contextMenuEntries: {group: 'translation', label: '右键菜单入口', format: formatContextMenuEntries},
    contextMenuShowTargetLanguage: {group: 'translation', label: '右键菜单显示目标语言', format: formatBoolean},
    contextMenuShowShortcut: {group: 'translation', label: '右键菜单显示快捷键', format: formatBoolean},
    fullPageTranslationMode: {group: 'translation', label: '全文翻译范围', format: (value) => formatEnum(value, FULL_PAGE_MODE_LABELS)},
    floatingBallPosition: {group: 'translation', label: '悬浮球位置', format: (value) => formatEnum(value, SIDE_LABELS)},
    floatingBallVerticalPosition: {group: 'translation', label: '悬浮球高度', format: (value) => typeof value === 'number'
        ? `${Math.round(value * 100)}%` : '居中'},
    floatingBallHotkey: {group: 'translation', label: '全文翻译快捷键', format: (value) => formatEnum(value, FLOATING_HOTKEY_LABELS)},
    customFloatingBallHotkey: {group: 'translation', label: '自定义全文快捷键'},
    quickTranslationProfiles: {group: 'translation', label: '快捷翻译方案', format: formatQuickTranslationProfiles},
    pageSourceLanguageOnly: {group: 'translation', label: '只翻译指定源语言', format: formatBoolean},
    excludedLanguages: {group: 'translation', label: '不翻译的语言', format: value => Array.isArray(value)
        ? value.map(language => formatEnum(language, LANGUAGE_LABELS)).join('、') || '无' : '无'},
    excludedTags: {group: 'translation', label: '不翻译的标签', format: value => Array.isArray(value)
        ? formatArray(value) : formatValue(value)},
    glossaryEnabled: {group: 'translation', label: '术语库', format: formatBoolean},
    glossaryLibraries: {group: 'translation', label: '术语库内容', format: formatGlossaryLibraries},

    autoTranslate: {group: 'siteRules', label: '所有网站自动翻译', format: formatBoolean},
    alwaysTranslateDomains: {group: 'siteRules', label: '始终翻译网站'},
    disabledExtensionDomains: {group: 'siteRules', label: '禁用扩展网站'},
    translationOnlyDomains: {group: 'siteRules', label: '仅显示译文网站'},
    floatingBallDisabledDomains: {group: 'siteRules', label: '禁用悬浮球网站'},
    informationHighlightEnabledDomains: {group: 'siteRules', label: '自动开启智能高亮网站'},
    informationHighlightDisabledDomains: {group: 'siteRules', label: '自动关闭智能高亮网站'},
    sameOriginIframeDisabledDomains: {group: 'siteRules', label: '禁用同源 iframe 翻译网站'},
    siteAdaptation: {group: 'siteRules', label: '网站适配', format: formatSiteAdaptation},

    imageTranslationMangaEnabled: {group: 'imageTranslation', label: '漫画连续翻译入口', format: formatBoolean},
    imageTranslationMangaPromptEnabled: {group: 'imageTranslation', label: '独立漫画按钮', format: formatBoolean},
    imageTranslationMangaDownloadConfirmed: {group: 'imageTranslation', label: '已了解漫画资源下载', format: formatBoolean},
    imageTranslationMangaSites: {group: 'imageTranslation', label: '自定义漫画网站', format: formatMangaSiteRules},
    imageTranslationMangaPrefetchPages: {group: 'imageTranslation', label: '提前翻译后续页面'},
    imageTranslationMangaCachePages: {group: 'imageTranslation', label: '快速缓存图片数量'},
    imageTranslationOcrEngine: {group: 'imageTranslation', label: '图片识别方式', format: value => formatEnum(value, IMAGE_OCR_ENGINE_LABELS)},
    imageTranslationInferenceBackend: {group: 'imageTranslation', label: '本地处理后端', format: value => formatEnum(value, IMAGE_INFERENCE_BACKEND_LABELS)},
    imageTranslationHoverEnabled: {group: 'imageTranslation', label: '图片悬浮按钮', format: formatBoolean},
    imageTranslationContextMenuEnabled: {group: 'imageTranslation', label: '图片右键菜单', format: formatBoolean},
    disableImageTranslator: {group: 'imageTranslation', label: '图片翻译', format: (value) => formatBoolean(value, true)},
    selectionAreaEnabled: {group: 'areaTranslation', label: '圈选翻译', format: formatBoolean},
    selectionAreaHotkey: {group: 'areaTranslation', label: '圈选快捷键', format: value => value === 'custom' ? '自定义快捷键' : formatValue(value)},
    customSelectionAreaHotkey: {group: 'areaTranslation', label: '自定义圈选快捷键'},
    areaTranslationMode: {group: 'areaTranslation', label: '圈选翻译方式', format: value => value === 'ai' ? 'AI 上下文增强' : '标准翻译'},
    areaTranslationService: {group: 'areaTranslation', label: '圈选翻译服务', format: value => value ? formatService(value) : '跟随当前服务'},
    areaRecognitionMode: {group: 'areaTranslation', label: '圈选识别方式', format: value => value === 'prefer-vision' ? '优先模型识图' : '本地 OCR'},
    areaVisionPrompt: {group: 'areaTranslation', label: '模型识图提示词', format: formatPrompt},
    modelVision: {group: 'translationServices', label: '模型识图能力覆盖', format: value => formatRecord(configRecord(value))},

    videoTranslationEnabled: {group: 'videoSubtitles', label: '视频字幕翻译', format: formatBoolean},
    videoBilibiliEnabled: {group: 'videoSubtitles', label: '在 B 站启用视频字幕', format: formatBoolean},
    videoMeetingAutoEnabled: {group: 'videoSubtitles', label: '会议平台自动开启双语字幕', format: formatBoolean},
    videoCourseAutoStart: {group: 'videoSubtitles', label: '课程网站自动翻译', format: formatVideoCourseAutoStart},
    videoPreferHumanSubtitles: {group: 'videoSubtitles', label: '优先使用人工字幕', format: formatBoolean},
    videoPretranslationWindowSeconds: {group: 'videoSubtitles', label: 'AI 字幕预翻译窗口', format: (value) => formatNumber(value, ' 秒')},
    videoSkipNonSpeechTags: {group: 'videoSubtitles', label: '跳过非语音音效标签', format: formatBoolean},
    videoThinkingEffort: {group: 'videoSubtitles', label: '视频字幕思考强度', format: formatValue},
    videoService: {group: 'videoSubtitles', label: '视频翻译服务', format: formatService},
    videoLocalModel: {group: 'videoSubtitles', label: '本地语音识别模型', format: (value) => formatEnum(value, VIDEO_LOCAL_MODEL_LABELS)},
    videoSourceLanguage: {group: 'videoSubtitles', label: '视频原语言', format: (value) => formatEnum(value, VIDEO_SOURCE_LANGUAGE_LABELS)},
    videoTranscriptionProvider: {group: 'videoSubtitles', label: '语音识别方式',
        format: value => value === 'native-qwen' ? '本机 Qwen3 ASR' : value === 'browser' ? '浏览器内 Whisper' : '未设置'},
    videoNativeAsrBaseUrl: {group: 'videoSubtitles', label: '本机语音识别地址',
        format: value => value === undefined || value === null || value === '' ? '未设置' : '已设置（内容隐藏）'},
    videoGlossaryIds: {group: 'videoSubtitles', label: '字幕术语库', format: formatGlossarySelection},
    videoSubtitleVisible: {group: 'videoSubtitles', label: '显示视频字幕', format: formatBoolean},
    videoSubtitleDisplayMode: {group: 'videoSubtitles', label: '视频字幕显示模式', format: (value) => formatEnum(value, VIDEO_DISPLAY_MODE_LABELS)},
    videoSubtitleModeHotkeyEnabled: {group: 'videoSubtitles', label: '视频字幕显示模式快捷键', format: formatBoolean},
    videoSubtitleModeHotkey: {group: 'videoSubtitles', label: '视频字幕模式切换组合键', format: value => value === 'custom' ? '自定义快捷键' : formatValue(value)},
    customVideoSubtitleModeHotkey: {group: 'videoSubtitles', label: '自定义视频字幕模式快捷键', format: formatValue},
    videoSubtitleModeHotkeyAction: {group: 'videoSubtitles', label: '视频字幕快捷键切换方式', format: value => formatEnum(value, VIDEO_SUBTITLE_MODE_HOTKEY_ACTION_LABELS)},
    commandPaletteEnabled: {group: 'general', label: '全局命令面板', format: formatBoolean},
    commandPaletteHotkey: {group: 'general', label: '全局命令面板快捷键', format: value => value === 'custom' ? '自定义快捷键' : formatValue(value)},
    customCommandPaletteHotkey: {group: 'general', label: '全局命令面板自定义快捷键', format: formatValue},
    wholePageTranslateEnabled: {group: 'translation', label: '极简整页翻译', format: formatBoolean},
    wholePageTranslateHotkey: {group: 'translation', label: '快捷键', format: value => value === 'custom' ? '自定义快捷键' : formatValue(value)},
    customWholePageTranslateHotkey: {group: 'translation', label: '自定义极简整页翻译快捷键', format: formatValue},
    wholePageTranslateBarVisibility: {
        group: 'translation',
        label: '顶部翻译条',
        format: value => value === 'always' ? '全部全文' : value === 'off' ? '隐藏' : '整页模式',
    },
    wholePageTranslateEngine: {
        group: 'translation',
        label: '翻译引擎',
        format: value => value === 'default-service' ? '默认服务' : '浏览器内置',
    },
    wholePageTranslateFallback: {
        group: 'translation',
        label: '不可用时',
        format: value => value === 'default-service' ? '回退默认' : '仅提示',
    },
    videoSubtitleFontSize: {group: 'videoSubtitles', label: '视频字幕字号', format: (value) => formatNumber(value, '%')},
    videoSubtitleOffsetMs: {group: 'videoSubtitles', label: '字幕时间偏移', format: (value) => formatNumber(value, 'ms')},
    videoSubtitleAppearance: {group: 'videoSubtitles', label: '视频字幕外观', format: formatVideoSubtitleAppearance},
    videoSentenceLearningAppearance: {group: 'videoSubtitles', label: '完整句学习外观', format: formatVideoSentenceLearningAppearance},

    useCache: {group: 'advanced', label: '缓存翻译结果', format: formatBoolean},
    privacyProtection: {group: 'advanced', label: '翻译隐私防护', format: formatPrivacyProtection},
    requestHeaderRules: {group: 'advanced', label: '移除来源请求头', format: formatRequestHeaderRules},
    translationCacheMaxBytes: {group: 'advanced', label: '翻译缓存容量上限', format: (value) => formatNumber(value, ' B')},
    translationCacheMaxEntries: {group: 'advanced', label: '翻译缓存条数上限', format: (value) => formatNumber(value, ' 条')},
    enableAIContext: {group: 'general', label: 'AI 智能上下文', format: formatBoolean},
    enableAIMultiSegment: {group: 'translation', label: 'AI 多段翻译', format: formatBoolean},
    aiMultiSegmentMaxSegments: {group: 'translation', label: 'AI 多段每批最多片段数'},
    aiMultiSegmentMaxCharacters: {group: 'translation', label: 'AI 多段每批最多字符数'},
    maxConcurrentTranslations: {group: 'advanced', label: '翻译并发数'},
    aiRequestTimeoutMs: {group: 'advanced', label: 'AI 翻译请求超时', format: value => typeof value === 'number' ? `${value / 1000} 秒` : formatValue(value)},
    translationRequestsPerSecond: {group: 'advanced', label: '每秒最多请求数', format: formatRequestRate},
    translationRequestsPerMinute: {group: 'advanced', label: '每分钟最多请求数', format: formatRequestRate},
    serviceRequestLimits: {group: 'advanced', label: '服务请求限制', format: formatServiceRequestLimits},
    modelRequestLimits: {group: 'advanced', label: '模型请求限制', format: formatModelRequestLimits},
    apiKeyRecoveryMs: {group: 'advanced', label: '失败 Key 冷却时间', format: (value) => formatNumber(typeof value === 'number' ? Math.round(value / 60_000) : value, ' 分钟')},
    freeTranslationOrder: {group: 'translationServices', label: '免费翻译顺序', format: (value) => Array.isArray(value) ? formatArray(value, formatService) : formatValue(value)},
    freeTranslationMode: {group: 'translationServices', label: '免费翻译分配方式', format: (value) => value === 'sequential' ? '优先顺序' : '自动均衡'},
    freeTranslationTimeoutMs: {group: 'translationServices', label: '每路免费翻译超时', format: (value) => formatNumber(value, ' ms')},
    freeTranslationCooldownMs: {group: 'translationServices', label: '免费翻译失败后休息', format: (value) => formatNumber(value, ' ms')},
    myMemoryEmail: {group: 'translationServices', label: 'MyMemory 邮箱', format: formatValue},
    translationMaxRetries: {group: 'advanced', label: '失败后最多重试', format: (value) => formatNumber(value, ' 次')},
    translationBackoffBaseMs: {group: 'advanced', label: '退避初始间隔', format: (value) => formatNumber(value, ' ms')},
    translationBackoffMaxMs: {group: 'advanced', label: '退避最大间隔', format: (value) => formatNumber(value, ' ms')},
    animations: {group: 'advanced', label: '动画效果', format: formatBoolean},
    translationScope: {group: 'advanced', label: '识别全部节点', format: (value) => formatEnum(value, TRANSLATION_SCOPE_LABELS)},
    pageTitleTranslationEnabled: {group: 'advanced', label: '翻译页面标题', format: formatBoolean},
    sidebarTranslationEnabled: {group: 'advanced', label: '侧边栏翻译', format: formatBoolean},
    minTranslationTextLength: {group: 'advanced', label: '翻译段落最少字符数', format: (value) => formatNumber(value, ' 字符')},
    eagerTranslationCharacters: {group: 'advanced', label: '免滚动预翻译字符数', format: (value) => formatNumber(value, ' 字符')},
    longParagraphLineBreakEnabled: {group: 'advanced', label: '长段落自动换行', format: formatBoolean},
    translationBeforeOriginal: {group: 'advanced', label: '译文在原文之前', format: formatBoolean},
    translationLoadingStyle: {group: 'advanced', label: '段落加载样式', format: (value) => formatEnum(value, TRANSLATION_LOADING_STYLE_LABELS)},

    documentService: {group: 'tools', label: '文档翻译服务', format: formatService},
    documentGlossaryIds: {group: 'tools', label: '文档术语库', format: formatGlossarySelection},
    documentTranslateImages: {group: 'tools', label: '文档内嵌图片翻译', format: formatBoolean},
    documentModel: {group: 'tools', label: '文档翻译模型', mapping: serviceMapping('文档模型')},
    documentCustomModel: {group: 'tools', label: '文档自定义模型', mapping: serviceMapping('文档自定义模型')},
    featureModels: {group: 'translation', label: '按功能模型覆盖', format: formatFeatureModels},
    discoveredModels: {group: 'translationServices', label: '已发现模型目录', format: formatDiscoveredModels},
    translationCenterServices: {group: 'tools', label: '翻译中心服务', format: (value) => Array.isArray(value) ? formatArray(value, formatService) : formatValue(value)},
    translationCenterSourceLanguage: {group: 'tools', label: '翻译中心源语言', format: (value) => formatEnum(value, LANGUAGE_LABELS)},
    translationCenterTargetLanguage: {group: 'tools', label: '翻译中心目标语言', format: (value) => formatEnum(value, LANGUAGE_LABELS)},
    translationCenterLayout: {group: 'tools', label: '翻译中心结果布局', format: (value) => value === 'grid' ? '并排对比' : '列表阅读'},
    shareCard: {group: 'tools', label: '双语卡片', format: formatShareCard},
    writing: {group: 'tools', label: '写作助手', format: formatWriting},
    harness: {group: 'tools', label: 'AI 深入讲解', format: formatHarness},
    vocabularyBookEnabled: {group: 'tools', label: '单词本', format: formatBoolean},
    vocabularyReencounterEnabled: {group: 'tools', label: '再次遇见收藏表达', format: formatBoolean},
    ...(import.meta.env?.BROWSER === 'userscript' ? {} : {
        videoSemanticSegmentationEnabled: {group: 'videoSubtitles', label: 'AI 语义断句', format: formatBoolean} satisfies FieldDefinition,
        videoSemanticSegmentationService: {group: 'videoSubtitles', label: '断句 AI 服务', format: formatService} satisfies FieldDefinition,
        videoSemanticSegmentationModel: {group: 'videoSubtitles', label: '断句模型编号', format: formatValue} satisfies FieldDefinition,
        personalCorrectionsEnabled: {group: 'tools', label: '个人校订', format: formatBoolean} satisfies FieldDefinition,
    }),
};

/** 云备份复用已知设置的名称；未知字段绝不将原始键当作可见标签。 */
export function configDiffFieldLabel(field: string): string | undefined {
    return Object.hasOwn(FIELD_DEFINITIONS, field) ? FIELD_DEFINITIONS[field].label : undefined;
}

const FIELD_ORDER = new Map(Object.keys(FIELD_DEFINITIONS).map((field, index) => [field, index]));

function compareDiffFields(left: string, right: string): number {
    const leftOrder = FIELD_ORDER.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = FIELD_ORDER.get(right) ?? Number.MAX_SAFE_INTEGER;
    return leftOrder - rightOrder || left.localeCompare(right);
}

function humanizeUnknownKey(key: string): string {
    const words = toSnakeCase(key).split('_').filter(Boolean);
    return words.length > 0 ? words.join(' ') : key;
}

function diffMapping(
    field: string,
    mapping: MappingDefinition,
    before: unknown,
    after: unknown,
): ConfigDiffItem[] | null {
    const beforeIsRecord = isRecord(before);
    const afterIsRecord = isRecord(after);
    if (!beforeIsRecord && !afterIsRecord) return null;
    const beforeRecord = beforeIsRecord ? before : {};
    const afterRecord = afterIsRecord ? after : {};
    const changedKeys: string[] = [];

    if (beforeIsRecord) {
        const beforeKeys = Object.keys(beforeRecord);
        for (let i = 0; i < beforeKeys.length; i += 1) {
            const key = beforeKeys[i];
            if (isSensitiveConfigKey(key)) continue;
            const afterValue = afterIsRecord && Object.hasOwn(afterRecord, key) ? afterRecord[key] : undefined;
            if (!valuesEqual(beforeRecord[key], afterValue)) changedKeys.push(key);
        }
    }
    if (afterIsRecord) {
        const afterKeys = Object.keys(afterRecord);
        for (let i = 0; i < afterKeys.length; i += 1) {
            const key = afterKeys[i];
            if (beforeIsRecord && Object.hasOwn(beforeRecord, key)) continue;
            if (isSensitiveConfigKey(key)) continue;
            if (!valuesEqual(undefined, afterRecord[key])) changedKeys.push(key);
        }
    }
    if (changedKeys.length === 0) return [];
    if (changedKeys.length > 1) changedKeys.sort((left, right) => left.localeCompare(right));

    const format = (value: unknown, key: string) => value === DEPTH_LIMITED_PREVIEW ? DEPTH_LIMITED_SUMMARY
        : mapping.formatItem ? mapping.formatItem(value, key) : mapping.format(value);

    const items: ConfigDiffItem[] = new Array(changedKeys.length);
    for (let i = 0; i < changedKeys.length; i += 1) {
        const key = changedKeys[i];
        const beforeValue = beforeIsRecord && Object.hasOwn(beforeRecord, key) ? beforeRecord[key] : undefined;
        const afterValue = afterIsRecord && Object.hasOwn(afterRecord, key) ? afterRecord[key] : undefined;
        items[i] = {
            key: `${field}.${key}`,
            label: mapping.itemLabel(key),
            before: format(sanitizeSensitiveValue(beforeValue), key),
            after: format(sanitizeSensitiveValue(afterValue), key),
        };
    }
    return items;
}

function diffChangedField(
    field: string,
    definition: FieldDefinition | undefined,
    before: unknown,
    after: unknown,
): {group: ConfigDiffGroupId; changes: ConfigDiffItem[]} {
    if (definition?.mapping) {
        const mappingChanges = diffMapping(field, definition.mapping, before, after);
        if (mappingChanges) return {group: definition.group, changes: mappingChanges};
    }

    const safeBefore = sanitizeSensitiveValue(before);
    const safeAfter = sanitizeSensitiveValue(after);
    const format = definition?.format ?? formatValue;
    const formattedBefore = safeBefore === DEPTH_LIMITED_PREVIEW ? DEPTH_LIMITED_SUMMARY : format(safeBefore);
    const formattedAfter = safeAfter === DEPTH_LIMITED_PREVIEW ? DEPTH_LIMITED_SUMMARY : format(safeAfter);
    return {
        group: definition?.group ?? 'other',
        changes: [{
            key: field,
            label: definition?.label ?? humanizeUnknownKey(field),
            before: formattedBefore,
            after: safeBefore !== DEPTH_LIMITED_PREVIEW && safeAfter !== DEPTH_LIMITED_PREVIEW
                && CONTENT_UPDATED_DIFF_FIELDS.has(field) && formattedBefore === formattedAfter
                ? `${formattedAfter}（内容已更新）` : formattedAfter,
        }],
    };
}

/**
 * 比较两份公开配置快照，并按设置页的稳定顺序返回面向用户的变更。
 * 格式化值之前会排除凭据字段，因此结果可以安全用于备份预览。
 */
export function buildConfigDiff(current: unknown, target: unknown): ConfigDiffResult {
    const currentConfig = configRecord(current);
    const targetConfig = configRecord(target);
    const changedFields: string[] = [];

    const currentKeys = Object.keys(currentConfig);
    for (let i = 0; i < currentKeys.length; i += 1) {
        const field = currentKeys[i];
        if (EXCLUDED_DIFF_FIELDS.has(field) || CREDENTIAL_FIELDS.has(field)) continue;
        if (!Object.hasOwn(FIELD_DEFINITIONS, field) && isSensitiveConfigKey(field)) continue;
        const after = Object.hasOwn(targetConfig, field) ? targetConfig[field] : undefined;
        if (!valuesEqual(currentConfig[field], after)) changedFields.push(field);
    }
    const targetKeys = Object.keys(targetConfig);
    for (let i = 0; i < targetKeys.length; i += 1) {
        const field = targetKeys[i];
        if (Object.hasOwn(currentConfig, field)) continue;
        if (EXCLUDED_DIFF_FIELDS.has(field) || CREDENTIAL_FIELDS.has(field)) continue;
        if (!Object.hasOwn(FIELD_DEFINITIONS, field) && isSensitiveConfigKey(field)) continue;
        if (!valuesEqual(undefined, targetConfig[field])) changedFields.push(field);
    }

    if (changedFields.length === 0) return {changeCount: 0, groups: []};
    if (changedFields.length > 1) changedFields.sort(compareDiffFields);

    const changesByGroup = new Map<ConfigDiffGroupId, ConfigDiffItem[]>();
    for (let i = 0; i < changedFields.length; i += 1) {
        const field = changedFields[i];
        const definition = Object.hasOwn(FIELD_DEFINITIONS, field) ? FIELD_DEFINITIONS[field] : undefined;
        const before = Object.hasOwn(currentConfig, field) ? currentConfig[field] : undefined;
        const after = Object.hasOwn(targetConfig, field) ? targetConfig[field] : undefined;
        const result = diffChangedField(field, definition, before, after);
        if (result.changes.length === 0) continue;
        let bucket = changesByGroup.get(result.group);
        if (!bucket) {
            bucket = [];
            changesByGroup.set(result.group, bucket);
        }
        for (let j = 0; j < result.changes.length; j += 1) bucket.push(result.changes[j]);
    }

    const groups: ConfigDiffGroup[] = [];
    let changeCount = 0;
    for (let i = 0; i < CONFIG_DIFF_GROUPS.length; i += 1) {
        const {id, label} = CONFIG_DIFF_GROUPS[i];
        const changes = changesByGroup.get(id);
        if (changes) {
            groups.push({id, label, changes});
            changeCount += changes.length;
        }
    }
    return {changeCount, groups};
}
