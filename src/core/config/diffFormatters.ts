/**
 * @file src/core/config/diffFormatters.ts
 *
 * 文件职责：实现配置差异预览的值格式化函数与递归敏感内容脱敏清洗器，确保差异展示安全可读且不泄露凭据或超深嵌套内容。
 * 主要内容：提供敏感文本/JSON 递归脱敏 sanitizeSensitiveValue、基础标量与容器格式化，以及自定义服务、组合服务、快捷翻译方案、弹窗布局与术语库摘要格式化器。
 * 模块边界：仅服务于 src/core/config/diff.ts，依赖 diffLabels 与 credentials 的敏感键判定，不直接构建分组差异或接触浏览器存储。
 */

import {isRecord} from '@/src/shared/function/guards';
import {isSensitiveConfigKey} from './credentials';
import {
    CONTEXT_MENU_ENTRY_LABELS,
    FEATURE_MODEL_LABELS,
    HARNESS_LEVEL_LABELS,
    HARNESS_TRIGGER_LABELS,
    INFORMATION_HIGHLIGHT_COLOR_LABELS,
    INFORMATION_HIGHLIGHT_DENSITY_LABELS,
    INFORMATION_HIGHLIGHT_INTENSITY_LABELS,
    INFORMATION_HIGHLIGHT_STYLE_LABELS,
    LANGUAGE_LABELS,
    MODEL_THINKING_LABELS,
    POPUP_MODULE_LABELS,
    POPUP_QUICK_FEATURE_LABELS,
    PRIVACY_CATEGORY_LABELS,
    SERVICE_LABELS,
    SHARE_CARD_FONT_SIZE_LABELS,
    SHARE_CARD_THEME_LABELS,
    SMART_ROUTING_TIER_LABELS,
    TRANSLATION_APPEARANCE_VALUE_LABELS,
    VIDEO_COURSE_PLATFORM_LABELS,
    VIDEO_LEARNING_POSITION_LABELS,
    VIDEO_SUBTITLE_OUTLINE_LABELS,
    VIDEO_SUBTITLE_POSITION_LABELS,
    VIDEO_SUBTITLE_SKIN_LABELS,
    WRITING_LENGTH_LABELS,
    WRITING_TONE_LABELS,
    serviceName,
} from './diffLabels';
import {interfaceVisibilityOptions, popupInlineToolOptions, popupQuickFeatureOptions} from './interfaceAppearance';

export type ConfigRecord = Record<string, unknown>;
export type ValueFormatter = (value: unknown) => string;

export const SENSITIVE_SUMMARY_PREFIX = '敏感内容已隐藏';
const MAX_INLINE_ITEMS = 4;
const MAX_INLINE_TEXT_LENGTH = 120;
const MAX_PREVIEW_DEPTH = 32;
export const DEPTH_LIMITED_PREVIEW = Symbol('depth-limited-preview');
export const DEPTH_LIMITED_SUMMARY = '已配置（内容已摘要）';

export {isRecord};

export function configRecord(value: unknown): ConfigRecord {
    return isRecord(value) ? value : {};
}

function containsSensitiveContent(value: string): boolean {
    return /(?:authorization|bearer\s+[a-z0-9._~+/=-]+|(?:api[-_ ]?key|token|password|passwd|secret)\s*["']?\s*[:=])/iu.test(value)
        || /:\/\/[^/\s:@]+:[^/\s@]+@/u.test(value);
}

function sensitiveSummary(value: string): string {
    return `${SENSITIVE_SUMMARY_PREFIX}（${value.length} 字符）`;
}

function sanitizeSensitiveContent(value: unknown, seen: WeakSet<object>, depth: number, preview: {depthLimited: boolean}): unknown {
    if (depth >= MAX_PREVIEW_DEPTH) {
        preview.depthLimited = true;
        return DEPTH_LIMITED_PREVIEW;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed) as unknown;
                if (isRecord(parsed) || Array.isArray(parsed)) {
                    return sanitizeSensitiveContent(parsed, seen, depth + 1, preview);
                }
            } catch {
                // 非 JSON 的 prompt 或模板会在下方按普通文本处理。
            }
        }
        return containsSensitiveContent(value) ? sensitiveSummary(value) : value;
    }
    if (Array.isArray(value)) {
        if (seen.has(value)) return '[循环引用]';
        seen.add(value);
        const result = value.map((item) => sanitizeSensitiveContent(item, seen, depth + 1, preview));
        seen.delete(value);
        return result;
    }
    if (!isRecord(value)) return value;
    if (seen.has(value)) return '[循环引用]';
    seen.add(value);

    const result: ConfigRecord = {};
    for (const [key, item] of Object.entries(value)) {
        if (isSensitiveConfigKey(key)) continue;
        Object.defineProperty(result, key, {
            value: sanitizeSensitiveContent(item, seen, depth + 1, preview),
            enumerable: true, configurable: true, writable: true,
        });
    }
    seen.delete(value);
    return result;
}

export function sanitizeSensitiveValue(value: unknown): unknown {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
            return containsSensitiveContent(value) ? sensitiveSummary(value) : value;
        }
    } else if (value === null || typeof value !== 'object') {
        return value;
    }
    const preview = {depthLimited: false};
    const sanitized = sanitizeSensitiveContent(value, new WeakSet<object>(), 0, preview);
    // 整个字段使用已翻译的摘要，避免嵌套键和值拼接后无法命中旧文案翻译。
    return preview.depthLimited ? DEPTH_LIMITED_PREVIEW : sanitized;
}

export function formatEnum(value: unknown, labels: Map<unknown, string>): string {
    return labels.get(value) ?? formatValue(value);
}

export function formatBoolean(value: unknown, inverted = false): string {
    if (typeof value !== 'boolean') return formatValue(value);
    return (inverted ? !value : value) ? '开启' : '关闭';
}

export function formatNumber(value: unknown, suffix = ''): string {
    return typeof value === 'number' && Number.isFinite(value)
        ? `${value}${suffix}`
        : formatValue(value);
}

export function formatTranslationAppearanceValue(value: unknown): string {
    if (typeof value === 'number') return formatNumber(value, '%');
    return TRANSLATION_APPEARANCE_VALUE_LABELS.get(value) ?? formatValue(value);
}

export function formatRequestRate(value: unknown): string {
    return value === 0 ? '不限速' : formatNumber(value, ' 次');
}

export function formatString(value: string): string {
    if (!value.trim()) return '未设置';
    if (value.startsWith(SENSITIVE_SUMMARY_PREFIX)) return value;
    if (value.length > MAX_INLINE_TEXT_LENGTH) return `长文本（${value.length} 字符）`;
    return value.replace(/\s+/gu, ' ').trim();
}

export function formatArray(value: unknown[], itemFormatter: ValueFormatter = formatValue): string {
    if (value.length === 0) return '无';
    const visible = value.slice(0, MAX_INLINE_ITEMS).map(itemFormatter).join('、');
    return value.length > MAX_INLINE_ITEMS
        ? `${value.length} 项：${visible} 等`
        : visible;
}

export function formatRecord(value: ConfigRecord): string {
    let count = 0;
    let visible = '';
    for (const key of Object.keys(value)) {
        if (isSensitiveConfigKey(key)) continue;
        if (count < MAX_INLINE_ITEMS) {
            const displayKey = SERVICE_LABELS.get(key) ?? key;
            const part = `${displayKey}：${formatValue(value[key])}`;
            visible = count === 0 ? part : `${visible}；${part}`;
        }
        count += 1;
    }
    if (count === 0) return '无';
    return count > MAX_INLINE_ITEMS ? `${count} 项：${visible} 等` : visible;
}

export function formatValue(value: unknown): string {
    if (value === undefined || value === null || value === '') return '未设置';
    if (typeof value === 'boolean') return formatBoolean(value);
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '未设置';
    if (typeof value === 'string') return formatString(value);
    if (Array.isArray(value)) return formatArray(value);
    if (isRecord(value)) return formatRecord(value);
    return String(value);
}

export function formatPrompt(value: unknown): string {
    if (value === undefined || value === null || value === '') return '未设置';
    if (typeof value === 'string') {
        if (value.startsWith(SENSITIVE_SUMMARY_PREFIX)) return value;
        return `已配置（${value.length} 字符）`;
    }
    return formatValue(value);
}

export function formatCustomBody(value: unknown): string {
    if (value === undefined || value === null || value === '') return '未设置';
    if (typeof value === 'string' && value.startsWith(SENSITIVE_SUMMARY_PREFIX)) return value;
    if (Array.isArray(value)) return `${value.length} 项 JSON（内容已摘要）`;
    if (isRecord(value)) return `${Object.keys(value).length} 个公开字段（内容已摘要）`;
    if (typeof value === 'string') return `文本请求体（${value.length} 字符，内容已摘要）`;
    return '已配置（内容已摘要）';
}

export function formatService(value: unknown): string {
    return typeof value === 'string' ? serviceName(value) : formatValue(value);
}

export function formatInterfaceVisibility(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    return interfaceVisibilityOptions
        .map(({key, label}) => `${label}${value[key] === false ? '关闭' : '开启'}`)
        .join('、');
}

export function formatPopupModuleOrder(value: unknown): string {
    if (!Array.isArray(value)) return formatValue(value);
    if (value.length === 0) return '无';
    return value.map((item) => typeof item === 'string'
        ? POPUP_MODULE_LABELS.get(item) ?? item
        : formatValue(item)).join(' → ');
}

export function formatPopupQuickFeatureVisibility(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    return popupQuickFeatureOptions
        .map(({id, label}) => `${label}：${value[id] === false ? '隐藏' : '显示'}`)
        .join('、');
}

export function formatPopupInlineToolVisibility(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    return popupInlineToolOptions
        .map(({id, label}) => `${label}：${value[id] === false ? '隐藏' : '显示'}`)
        .join('、');
}

export function formatPopupQuickFeatureOrder(value: unknown): string {
    if (!Array.isArray(value)) return formatValue(value);
    if (value.length === 0) return '无';
    return value.map((item) => typeof item === 'string'
        ? POPUP_QUICK_FEATURE_LABELS.get(item) ?? item
        : formatValue(item)).join(' → ');
}

export function formatCustomOpenAIProviders(value: unknown): string {
    if (!Array.isArray(value) || value.length === 0) return '无';
    return formatArray(value, (item) => {
        if (!isRecord(item)) return formatValue(item);
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '未命名服务';
        const endpoint = formatValue(item.endpoint);
        const models = Array.isArray(item.models) ? formatArray(item.models) : '无';
        const omitSystemRole = item.omitSystemRole === true ? '；省略 system 角色' : '';
        return `${name}（接口：${endpoint}；模型：${models}${omitSystemRole}）`;
    });
}

/** 只列出名称、端点与脚本长度；脚本源码可能含用户私有逻辑，不进入差异摘要。 */
export function formatCustomScriptProviders(value: unknown): string {
    if (!Array.isArray(value) || value.length === 0) return '无';
    return formatArray(value, (item) => {
        if (!isRecord(item)) return formatValue(item);
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '未命名服务';
        const endpoint = formatValue(item.endpoint);
        const scriptLength = (typeof item.buildRequestScript === 'string' ? item.buildRequestScript.length : 0)
            + (typeof item.parseResponseScript === 'string' ? item.parseResponseScript.length : 0);
        return `${name}（端点：${endpoint}；脚本 ${scriptLength} 字符）`;
    });
}

export function formatCompositeTranslationProviders(value: unknown): string {
    if (!Array.isArray(value) || value.length === 0) return '无';
    return formatArray(value, (item) => {
        if (!isRecord(item)) return formatValue(item);
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '未命名组合';
        const strategy = item.strategy === 'random' ? '随机' : item.strategy === 'smart' ? '智能' : '轮流';
        const members = Array.isArray(item.services) ? formatArray(item.services, formatService) : '无';
        return `${name}（${strategy}；成员：${members}；单次超时：${formatValue(item.timeoutMs)} ms）`;
    });
}

/** 历史预览只显示规模，避免把用户保存的专业词句展开到配置差异中。 */
export function formatGlossaryLibraries(value: unknown): string {
    if (!Array.isArray(value)) return formatValue(value);
    const libraries = value.filter(isRecord);
    const entries = libraries.reduce((count, library) => count + (Array.isArray(library.entries) ? library.entries.length : 0), 0);
    return `${libraries.length} 套词库，${entries} 条术语`;
}

export function formatGlossarySelection(value: unknown): string {
    if (value == null) return '跟随全局词库';
    if (!Array.isArray(value)) return formatValue(value);
    return value.length ? `指定 ${value.length} 套词库` : '不使用术语库';
}

export function formatQuickTranslationProfiles(value: unknown): string {
    if (!Array.isArray(value) || value.length === 0) return '无';
    return value.map((item) => {
        if (!isRecord(item)) return formatValue(item);
        const action = item.action === 'full-page' ? '全文' : item.action === 'section' ? '局部' : '悬停';
        const hotkey = typeof item.hotkey === 'string' && item.hotkey ? item.hotkey : '未设置';
        const service = typeof item.service === 'string' && item.service
            ? serviceName(item.service)
            : '默认服务';
        const model = typeof item.model === 'string' && item.model ? ` · ${item.model}` : '';
        const language = typeof item.targetLanguage === 'string' && item.targetLanguage
            ? formatEnum(item.targetLanguage, LANGUAGE_LABELS)
            : '默认语言';
        const display = item.displayMode === 'bilingual'
            ? '双语'
            : item.displayMode === 'translation-only' ? '仅译文' : '默认显示';
        const range = item.action === 'full-page'
            ? `，${item.fullPageMode === 'viewport'
                ? '按阅读进度'
                : item.fullPageMode === 'all' ? '立即翻译到网页底部' : '默认范围'}`
            : '';
        const disabled = item.enabled === false ? '（已停用）' : '';
        const glossary = item.glossaryIds === undefined ? '' : `，术语库：${formatGlossarySelection(item.glossaryIds)}`;
        return `${action} ${hotkey}${disabled}：${service}${model}，${language}，${display}${range}${glossary}`;
    }).join('；');
}

function formatInlineList(items: string[], separator = '；'): string {
    const visible = items.slice(0, MAX_INLINE_ITEMS).join(separator);
    return items.length > MAX_INLINE_ITEMS ? `${items.length} 项：${visible} 等` : visible;
}

/** 网站正文适配仅展示开关与规则规模，避免展开内部规则对象或 CSS 选择器。 */
export function formatSiteAdaptation(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const enabled = value.enabled !== false;
    const disabledCount = Array.isArray(value.disabledRuleIds) ? value.disabledRuleIds.length : 0;
    const customCount = isRecord(value.custom) && Array.isArray(value.custom.rules) ? value.custom.rules.length : 0;
    const parts: string[] = [enabled ? '开启' : '关闭'];
    if (disabledCount > 0) parts.push(`已停用 ${disabledCount} 条内置规则`);
    if (customCount > 0) parts.push(`${customCount} 条自定义规则`);
    if (enabled && disabledCount === 0 && customCount === 0) parts.push('默认规则');
    return parts.join(' · ');
}

export function formatPrivacyProtection(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const status = value.enabled === true ? '开启' : '关闭';
    const mode = value.mode === 'block' ? '阻止发送' : '脱敏后翻译';
    const categories = Array.isArray(value.categories)
        ? value.categories.map((item) => PRIVACY_CATEGORY_LABELS.get(item) ?? formatValue(item)).join('、') || '无类别'
        : '默认类别';
    return `${status} · ${mode} · ${categories}`;
}

function formatRequestLimitPreference(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    if (value.enabled !== true) return '未启用';
    const limits = isRecord(value.limits) ? value.limits : {};
    const rps = limits.translationRequestsPerSecond === 0 ? '不限' : formatValue(limits.translationRequestsPerSecond);
    const rpm = limits.translationRequestsPerMinute === 0 ? '不限' : formatValue(limits.translationRequestsPerMinute);
    return `并发 ${formatValue(limits.maxConcurrentTranslations)} / 每秒 ${rps} / 每分 ${rpm}`;
}

export function formatServiceRequestLimits(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const entries = Object.entries(value);
    if (entries.length === 0) return '无';
    return formatInlineList(entries.map(([service, pref]) => `${serviceName(service)}（${formatRequestLimitPreference(pref)}）`));
}

export function formatModelRequestLimits(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const items: string[] = [];
    for (const [service, models] of Object.entries(value)) {
        if (!isRecord(models)) continue;
        for (const [model, pref] of Object.entries(models)) {
            items.push(`${serviceName(service)} · ${model}（${formatRequestLimitPreference(pref)}）`);
        }
    }
    return items.length === 0 ? '无' : formatInlineList(items);
}

export function formatFeatureModels(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const items: string[] = [];
    for (const [featureId, mapping] of Object.entries(value)) {
        if (!isRecord(mapping)) continue;
        const featureLabel = FEATURE_MODEL_LABELS.get(featureId) ?? featureId;
        for (const [service, model] of Object.entries(mapping)) {
            items.push(`${featureLabel} · ${serviceName(service)}（${formatValue(model)}）`);
        }
    }
    return items.length === 0 ? '无' : formatInlineList(items);
}

export function formatDiscoveredModels(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const items: string[] = [];
    for (const [service, models] of Object.entries(value)) {
        items.push(Array.isArray(models)
            ? `${serviceName(service)} ${models.length} 个模型`
            : `${serviceName(service)}：${formatValue(models)}`);
    }
    return items.length === 0 ? '无' : formatInlineList(items, '、');
}

export function formatSmartRoutingThinkingByTier(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const items = Object.entries(value)
        .map(([tier, pref]) => `${SMART_ROUTING_TIER_LABELS.get(tier) ?? tier}：${formatEnum(pref, MODEL_THINKING_LABELS)}`);
    return items.length === 0 ? '无' : formatInlineList(items);
}

export function formatVideoCourseAutoStart(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const items = Object.entries(value)
        .map(([platform, enabled]) => `${VIDEO_COURSE_PLATFORM_LABELS.get(platform) ?? platform}：${formatBoolean(enabled)}`);
    return items.length === 0 ? '无' : items.join('、');
}

export function formatVideoSubtitleAppearance(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const parts = [
        formatEnum(value.skin, VIDEO_SUBTITLE_SKIN_LABELS),
        formatEnum(value.position, VIDEO_SUBTITLE_POSITION_LABELS),
        `字号 ${formatNumber(value.fontScale, '%')}`,
        value.backgroundVisible === false ? '无背景' : `背景透明度 ${formatNumber(value.backgroundOpacity, '%')}`,
    ];
    if (value.bilingualOrder === 'translation-first') parts.push('译文在上');
    if (typeof value.outlineStyle === 'string' && value.outlineStyle !== 'skin') {
        parts.push(`轮廓：${formatEnum(value.outlineStyle, VIDEO_SUBTITLE_OUTLINE_LABELS)}`);
    }
    if (value.karaoke === true) parts.push('逐字高亮');
    if (value.readingAnnotation === true) parts.push('读音标注');
    return parts.join(' · ');
}

export function formatVideoSentenceLearningAppearance(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    return [
        value.layout === 'comfortable' ? '舒适' : '紧凑',
        formatEnum(value.position, VIDEO_LEARNING_POSITION_LABELS),
        `宽 ${formatNumber(value.width, 'px')}`,
        `字号 ${formatNumber(value.fontScale, '%')}`,
        `透明度 ${formatNumber(value.backgroundOpacity, '%')}`,
    ].join(' · ');
}

export function formatMangaSiteRules(value: unknown): string {
    if (!Array.isArray(value)) return formatValue(value);
    return formatArray(value, (item) => {
        if (!isRecord(item) || typeof item.hostname !== 'string') return formatValue(item);
        const path = typeof item.pathPrefix === 'string' && item.pathPrefix !== '/' ? item.pathPrefix : '';
        return `${item.hostname}${path}`;
    });
}

export function formatRequestHeaderRules(value: unknown): string {
    if (!Array.isArray(value)) return formatValue(value);
    return formatArray(value, (item) => {
        if (!isRecord(item) || typeof item.domain !== 'string') return formatValue(item);
        const headers: string[] = [];
        if (item.removeOrigin === true) headers.push('Origin');
        if (item.removeReferer === true) headers.push('Referer');
        return headers.length > 0 ? `${item.domain}（移除 ${headers.join(' / ')}）` : item.domain;
    });
}

export function formatShareCard(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const parts = [
        formatEnum(value.theme, SHARE_CARD_THEME_LABELS),
        value.format === 'square' ? '方形' : '自适应',
        formatEnum(value.fontSize, SHARE_CARD_FONT_SIZE_LABELS),
    ];
    if (value.translationFirst === true) parts.push('译文优先');
    if (value.showSource === false) parts.push('隐藏来源');
    return parts.join(' · ');
}

export function formatInformationHighlight(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const parts = [
        value.enabled === true ? '默认开启' : '按需开启',
        formatEnum(value.style, INFORMATION_HIGHLIGHT_STYLE_LABELS),
        formatEnum(value.color, INFORMATION_HIGHLIGHT_COLOR_LABELS),
        formatEnum(value.density, INFORMATION_HIGHLIGHT_DENSITY_LABELS),
        formatEnum(value.intensity, INFORMATION_HIGHLIGHT_INTENSITY_LABELS),
    ];
    if (value.hotkeyEnabled === true && typeof value.hotkey === 'string' && value.hotkey) {
        parts.push(`快捷键 ${value.hotkey}`);
    }
    if (value.clickToTranslate === true) parts.push('点击查词');
    return parts.join(' · ');
}

export function formatContextMenuEntries(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const items = Object.entries(value)
        .map(([id, enabled]) => `${CONTEXT_MENU_ENTRY_LABELS.get(id) ?? id}：${formatBoolean(enabled)}`);
    return items.length === 0 ? '默认' : items.join('、');
}

export function formatWriting(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const parts: string[] = [value.enabled === false ? '关闭' : '开启'];
    if (typeof value.service === 'string' && value.service) {
        const model = typeof value.model === 'string' && value.model ? ` / ${value.model}` : '';
        parts.push(`${serviceName(value.service)}${model}`);
    }
    if (typeof value.language === 'string' && value.language && value.language !== 'target') {
        parts.push(formatEnum(value.language, LANGUAGE_LABELS));
    }
    if (value.length && value.length !== 'auto') parts.push(formatEnum(value.length, WRITING_LENGTH_LABELS));
    if (value.tone && value.tone !== 'auto') parts.push(formatEnum(value.tone, WRITING_TONE_LABELS));
    if (value.referenceLanguage === 'ui') parts.push('对照界面语言');
    else if (typeof value.referenceLanguage === 'string' && value.referenceLanguage && value.referenceLanguage !== 'off') {
        parts.push(`对照 ${formatEnum(value.referenceLanguage, LANGUAGE_LABELS)}`);
    }
    if (value.writingHotkey === '') parts.push('无快捷键');
    else if (typeof value.writingHotkey === 'string') parts.push(`快捷键 ${value.writingHotkey}`);
    if (Array.isArray(value.disabledDomains) && value.disabledDomains.length > 0) {
        parts.push(`禁用 ${value.disabledDomains.length} 个网站`);
    }
    if (typeof value.customPrompt === 'string' && value.customPrompt.trim()) parts.push('含自定义要求');
    return parts.join(' · ');
}

export function formatHarness(value: unknown): string {
    if (!isRecord(value)) return formatValue(value);
    const parts: string[] = [value.enabled === true ? '开启' : '关闭'];
    const trigger = formatEnum(value.trigger, HARNESS_TRIGGER_LABELS);
    parts.push(value.trigger === 'shortcut' && typeof value.customHotkey === 'string' && value.customHotkey
        ? `${trigger}（${value.customHotkey}）`
        : trigger);
    if (typeof value.service === 'string' && value.service) {
        const model = typeof value.model === 'string' && value.model ? ` / ${value.model}` : '';
        parts.push(`${serviceName(value.service)}${model}`);
    }
    parts.push(value.explanationDepth === 'detailed' ? '详细讲解' : '简洁讲解');
    parts.push(formatEnum(value.learningLevel, HARNESS_LEVEL_LABELS));
    if (value.contextMode === 'selection') parts.push('仅选区');
    if (value.memoryEnabled === true) parts.push('学习记忆开启');
    return parts.join(' · ');
}

/**
 * 在配置差异展示语境中本地化值文案，避免布尔状态“关闭”被旧词典误译为弹窗按钮“Close”。
 */
export function localizeConfigDiffValue(
    value: string,
    translateKey: (key: string) => string,
    translateLegacy: (text: string) => string,
): string {
    if (value === '关闭') return translateKey('settingsUx.modified.stateOff');
    if (value === '开启') return translateKey('settingsUx.modified.stateOn');
    if (value.startsWith('关闭 · ')) {
        return `${translateKey('settingsUx.modified.stateOff')} · ${translateLegacy(value.slice('关闭 · '.length))}`;
    }
    if (value.startsWith('开启 · ')) {
        return `${translateKey('settingsUx.modified.stateOn')} · ${translateLegacy(value.slice('开启 · '.length))}`;
    }
    return translateLegacy(value);
}
