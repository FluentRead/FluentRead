/**
 * @file src/core/config/diffLabels.ts
 *
 * 文件职责：集中维护配置差异预览使用的枚举值中文标签映射表、排除字段集合与服务显示名解析函数。
 * 主要内容：聚合语言、翻译服务、译文样式、主题、界面皮肤与字体、快捷键、视频字幕、悬浮球及译文外观属性等只读 Map，提供 labelsFor 与 serviceName 工具供差异格式化层复用。
 * 模块边界：仅包含无副作用的静态标签表和纯查找辅助，不执行敏感内容脱敏、字段对比或差异分组计算。
 */

import {options} from './catalog';
import {isCustomOpenAIProviderId} from './customOpenAI';
import {FREE_TRANSLATION_PROVIDERS} from './freeTranslation';
import {
    interfaceSkinOptions,
    popupModuleOptions,
    popupQuickFeatureOptions,
} from './interfaceAppearance';
import {LOCAL_TTS_MODE_OPTIONS, LOCAL_TTS_VOICE_OPTIONS} from './localTts';
import {VIDEO_SOURCE_LANGUAGE_OPTIONS} from './model/interactionDefaults';
import {
    SELECTION_TTS_ONLINE_SOURCE_OPTIONS,
    SELECTION_TTS_OPENAI_VOICE_OPTIONS,
} from './selectionTts';
import {
    translationLoadingRandomStyleOptions,
    translationLoadingStyleOptions,
} from './translationLoadingStyle';

export type DiffLabelOption = {value: unknown; label: string};

export const EXCLUDED_DIFF_FIELDS = new Set([
    'count',
    'persistCredentials',
    'videoServiceDefaultMigrated',
    'freeTranslationBilibiliDefaultApplied',
    'aiPlatformDefaultRemovalMigrated',
    'selectionTranslatorMultiClickDefaultMigrated',
    'uiLanguageSetupCompleted',
    // 关闭前偏好随快照保存，但不作为独立用户操作重复展示。
    'hoverShortcutBeforeDisable',
    'selectionTranslatorModeBeforeDisable',
    'configuredCredentialServices',
    '__fluentConfigRevision',
]);

export function labelsFor(...optionLists: ReadonlyArray<ReadonlyArray<DiffLabelOption>>): Map<unknown, string> {
    return new Map(optionLists.flatMap((items) => items.map((item) => [item.value, item.label] as const)));
}

export const LANGUAGE_LABELS = labelsFor(options.to, options.inputBoxTranslationTarget, options.from);
export const SERVICE_LABELS = labelsFor(options.services, FREE_TRANSLATION_PROVIDERS.map(provider => ({value: provider.id, label: provider.label})));
export const STYLE_LABELS = labelsFor(options.styles);
export const THEME_LABELS = labelsFor(options.theme);
export const UI_LANGUAGE_LABELS = new Map<unknown, string>([
    ['zh-CN', '中文'],
    ['zh-TW', '繁體中文'],
    ['en-US', 'English'],
    ['ja-JP', '日本語'],
    ['ko-KR', '한국어'],
    ['fr-FR', 'Français'],
    ['ru-RU', 'Русский'],
    ['es-ES', 'Español'],
]);
export const INTERFACE_SKIN_LABELS = labelsFor(interfaceSkinOptions);
export const INTERFACE_SKIN_MODE_LABELS = new Map<unknown, string>([
    ['fixed', '固定皮肤'],
    ['random-daily', '每日随机'],
    ['random-each', '每次随机'],
]);
export const SIDEPANEL_SCOPE_LABELS = new Map<unknown, string>([['tab', '仅当前标签页'], ['window', '整个窗口']]);
export const INTERFACE_FONT_LABELS = new Map<unknown, string>([
    ['inter', 'Inter · 推荐'],
    ['system', '系统字体'],
    ['noto-sans-sc', 'Noto Sans SC · 中文'],
    ['roboto', 'Roboto · 简洁'],
    ['source-sans-3', 'Source Sans 3 · 易读'],
    ['ibm-plex-sans', 'IBM Plex Sans · 理性'],
    ['manrope', 'Manrope · 几何'],
    ['nunito-sans', 'Nunito Sans · 柔和'],
    ['lxgw-wenkai', '霞鹜文楷 · 手写'],
    ['noto-serif-sc', 'Noto Serif SC · 书卷'],
]);
export const TRANSLATION_LOADING_STYLE_LABELS = labelsFor([
    ...translationLoadingRandomStyleOptions,
    ...translationLoadingStyleOptions,
]);
export const TRANSLATION_SCOPE_LABELS = new Map<unknown, string>([['content', '关闭'], ['all', '开启']]);
export const POPUP_MODULE_LABELS = new Map<string, string>(popupModuleOptions.map((item) => [item.id, item.label]));
export const POPUP_QUICK_FEATURE_LABELS = new Map<string, string>(
    popupQuickFeatureOptions.map((item) => [item.id, item.label]),
);
export const HOVER_TRIGGER_LABELS = labelsFor(options.keys);
export const SELECTION_TRIGGER_LABELS = labelsFor(options.selectionTranslatorTriggers);
export const FLOATING_HOTKEY_LABELS = labelsFor(options.floatingBallHotkeys);
export const INPUT_TRIGGER_LABELS = labelsFor(options.inputBoxTranslationTrigger);
export const INPUT_OUTPUT_LABELS = new Map<unknown, string>([
    ['replace', '替换原文'], ['append', '原文在前，译文在后'], ['prepend', '译文在前，原文在后'],
]);
export const BILLING_PLAN_LABELS = labelsFor(options.minimaxBillingPlan, options.mimoBillingPlan);
export const DEEPL_API_PLAN_LABELS = new Map<unknown, string>([
    ['free', 'API Free（免费）'],
    ['pro', 'API Pro（付费）'],
]);
export const REGION_LABELS = labelsFor(options.minimaxRegion, options.mimoRegion);
export const DEEPSEEK_API_LABELS = labelsFor(options.deepseekApiType);
export const DEEPSEEK_THINKING_LABELS = labelsFor(options.deepseekThinkingMode);
export const SMART_ROUTING_MODE_LABELS = new Map<unknown, string>([
    ['thinking-only', '仅自动调节思考档位'],
    ['tiered-service', '按复杂度分级切换服务'],
    ['hybrid', '混合（分级服务 + 思考档位）'],
]);
export const SMART_ROUTING_FIELD_LABELS = new Map<string, string>([
    ['enabled', '智能分级路由开关'],
    ['mode', '智能路由模式'],
    ['fastService', '快速档服务'],
    ['deepService', '深度档服务'],
    ['thinkingByTier', '分级思考档位'],
    ['fallbackToPrimary', '失败回退主服务'],
    ['simpleMaxChars', '简单文本字符上限'],
    ['complexMinChars', '复杂文本字符下限'],
]);
export const PARAGRAPH_COPY_CONTENT_LABELS = new Map<unknown, string>([
    ['auto', '跟随页面显示'],
    ['original', '原文'],
    ['translation', '译文'],
    ['bilingual', '原文和译文'],
]);
export const DISPLAY_LABELS = new Map<unknown, string>([
    [0, '仅译文模式'],
    [1, '双语对照模式'],
]);
export const FULL_PAGE_MODE_LABELS = new Map<unknown, string>([
    ['viewport', '按阅读进度'],
    ['all', '立即翻译到网页底部'],
]);
export const SELECTION_MODE_LABELS = new Map<unknown, string>([
    ['disabled', '关闭'],
    ['bilingual', '双语显示'],
    ['translation-only', '只显示译文'],
]);
export const LOCAL_TTS_MODE_LABELS = labelsFor(LOCAL_TTS_MODE_OPTIONS);
export const LOCAL_TTS_VOICE_LABELS = labelsFor(LOCAL_TTS_VOICE_OPTIONS);
export const SELECTION_TTS_ONLINE_SOURCE_LABELS = labelsFor(SELECTION_TTS_ONLINE_SOURCE_OPTIONS);
export const SELECTION_TTS_OPENAI_VOICE_LABELS = labelsFor(SELECTION_TTS_OPENAI_VOICE_OPTIONS);
export const VIDEO_LOCAL_MODEL_LABELS = new Map<unknown, string>([
    ['tiny', 'Whisper Tiny（轻量模型）'],
    ['base', 'Whisper Base（标准模型）'],
    ['small', 'Whisper Small（质量模型）'],
    ['sensevoice-small', 'SenseVoice Small（极速模型）'],
]);
export const VIDEO_SOURCE_LANGUAGE_LABELS = labelsFor(VIDEO_SOURCE_LANGUAGE_OPTIONS);
export const VIDEO_COURSE_PLATFORM_LABELS = new Map<string, string>([
    ['bilibili', 'B站'],
    ['udemy', 'Udemy'],
    ['edx', 'edX'],
]);
export const VIDEO_SUBTITLE_SKIN_LABELS = new Map<unknown, string>([
    ['classic', '经典'],
    ['clean', '清爽'],
    ['glass', '玻璃'],
    ['contrast', '高对比'],
    ['paper', '纸张'],
    ['terminal', '终端'],
    ['neon', '霓虹'],
    ['minimal', '极简'],
]);
export const VIDEO_SUBTITLE_POSITION_LABELS = new Map<unknown, string>([
    ['bottom', '底部'],
    ['center', '居中'],
    ['top', '顶部'],
]);
export const VIDEO_SUBTITLE_OUTLINE_LABELS = new Map<unknown, string>([
    ['skin', '跟随皮肤'],
    ['stroke', '描边'],
    ['shadow', '阴影'],
    ['none', '无轮廓'],
]);
export const VIDEO_LEARNING_POSITION_LABELS = new Map<unknown, string>([
    ['top-right', '右上'],
    ['top-left', '左上'],
    ['bottom-right', '右下'],
    ['bottom-left', '左下'],
]);
export const PRIVACY_CATEGORY_LABELS = new Map<unknown, string>([
    ['email', '邮箱'],
    ['phone', '电话'],
    ['identity', '证件号'],
    ['payment', '银行卡'],
    ['secret', '密钥凭据'],
    ['network', '网络地址'],
]);
export const FEATURE_MODEL_LABELS = new Map<string, string>([
    ['hover', '悬浮翻译'],
    ['selection', '划词翻译'],
    ['video', '视频字幕'],
    ['document', '文档翻译'],
    ['image', '图片翻译'],
    ['area', '圈选翻译'],
]);
export const SMART_ROUTING_TIER_LABELS = new Map<string, string>([
    ['simple', '简单'],
    ['standard', '标准'],
    ['complex', '复杂'],
]);
export const MODEL_THINKING_LABELS = new Map<unknown, string>([
    [false, '关闭'],
    [true, '开启'],
    ['auto', '自动'],
    ['off', '关闭'],
    ['on', '开启'],
    ['minimal', '极简'],
    ['low', '低'],
    ['medium', '中'],
    ['high', '高'],
    ['xhigh', '极高'],
    ['max', '最大'],
]);
export const CONTEXT_MENU_ENTRY_LABELS = new Map<string, string>([
    ['translateSelection', '划词翻译'],
    ['translatePage', '全文翻译'],
    ['translateArea', '圈选翻译'],
    ['translateImage', '图片翻译'],
    ['toggleSite', '网站开关'],
]);
export const SHARE_CARD_THEME_LABELS = new Map<unknown, string>([
    ['coral', '珊瑚'],
    ['sky', '晴空'],
    ['prism', '棱镜'],
    ['pearl', '珍珠'],
    ['moss', '苔绿'],
    ['linen', '亚麻'],
    ['sunset', '日落'],
    ['blueprint', '蓝图'],
]);
export const SHARE_CARD_FONT_SIZE_LABELS = new Map<unknown, string>([
    ['small', '小号'],
    ['medium', '中号'],
    ['large', '大号'],
]);
export const INFORMATION_HIGHLIGHT_STYLE_LABELS = new Map<unknown, string>([
    ['heatmap', '热力聚焦'],
    ['background', '柔和底色'],
    ['underline', '轻下划线'],
]);
export const INFORMATION_HIGHLIGHT_COLOR_LABELS = new Map<unknown, string>([
    ['rose', '玫红'],
    ['amber', '琥珀'],
    ['mint', '薄荷'],
    ['blue', '海蓝'],
    ['violet', '紫罗兰'],
    ['slate', '岩灰'],
]);
export const INFORMATION_HIGHLIGHT_DENSITY_LABELS = new Map<unknown, string>([
    ['low', '克制'],
    ['medium', '适中'],
    ['high', '丰富'],
]);
export const INFORMATION_HIGHLIGHT_INTENSITY_LABELS = new Map<unknown, string>([
    ['soft', '柔和'],
    ['standard', '标准'],
    ['strong', '醒目'],
]);
export const WRITING_LENGTH_LABELS = new Map<unknown, string>([
    ['auto', '自动'],
    ['short', '简短'],
    ['standard', '标准'],
    ['detailed', '详细'],
]);
export const WRITING_TONE_LABELS = new Map<unknown, string>([
    ['auto', '自动'],
    ['professional', '专业'],
    ['friendly', '友好'],
    ['direct', '直接'],
]);
export const HARNESS_TRIGGER_LABELS = new Map<unknown, string>([
    ['click', '点击触发'],
    ['hover', '悬停触发'],
    ['shortcut', '快捷键触发'],
]);
export const HARNESS_LEVEL_LABELS = new Map<unknown, string>([
    ['beginner', '初级'],
    ['intermediate', '中级'],
    ['advanced', '高级'],
]);
export const VIDEO_DISPLAY_MODE_LABELS = new Map<unknown, string>([
    ['bilingual', '双语显示'],
    ['translation-only', '只显示译文'],
    ['original-only', '只显示原文'],
]);
export const VIDEO_SUBTITLE_MODE_HOTKEY_ACTION_LABELS = new Map<unknown, string>([
    ['bilingual-original', '双语 ↔ 原文'],
    ['listening-cycle', '听力练习（关 → 原文 → 双语）'],
    ['toggle-visibility', '显示 ↔ 关闭'],
    ['cycle-display', '双语 → 译文 → 原文'],
    ['cycle-all', '双语 → 译文 → 原文 → 关闭'],
]);
export const SIDE_LABELS = new Map<unknown, string>([
    ['left', '左侧'],
    ['right', '右侧'],
]);
export const FLOATING_BALL_TOOLS_DISPLAY_LABELS = new Map<unknown, string>([
    ['hover', '悬停时显示'],
    ['always', '始终显示'],
    ['hidden', '不显示'],
]);
export const FLOATING_BALL_CLICK_ACTION_LABELS = new Map<unknown, string>([
    ['translate', '翻译/显示原文'],
    ['settings', '打开设置页'],
    ['none', '仅拖动'],
]);
export const TRANSLATION_APPEARANCE_FIELD_LABELS = new Map<string, string>([
    ['textColor', '译文颜色'],
    ['backgroundColor', '译文背景色'],
    ['lineColor', '线条颜色'],
    ['fillColor', '标记底色'],
    ['fontScale', '译文字号'],
    ['fontWeight', '译文字重'],
    ['fontFamily', '译文字体'],
    ['opacity', '译文不透明度'],
    ['customCss', 'CSS'],
]);
// 颜色留空与 default 都表示沿用样式自带外观；字号和不透明度都是百分比。
export const TRANSLATION_APPEARANCE_VALUE_LABELS = new Map<unknown, string>([
    ['', '默认'],
    ['default', '默认'],
    ['normal', '常规'],
    ['semibold', '中粗'],
    ['bold', '加粗'],
    ['sans', '无衬线'],
    ['serif', '衬线'],
    ['mono', '等宽'],
]);

export function serviceName(key: string): string {
    if (SERVICE_LABELS.has(key)) return SERVICE_LABELS.get(key)!;
    if (isCustomOpenAIProviderId(key)) {
        return `自定义服务 ${key.slice('custom:'.length)}`;
    }
    return key;
}
