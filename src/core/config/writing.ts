/**
 * @file src/core/config/writing.ts
 * 文件职责：定义写作助手的持久化偏好、动作目录、呼出快捷键与配置规范化。
 * 主要内容：收敛为正交的篇幅、语气与可选默认写作要求（移除冗余风格/角色矩阵并兼容旧配置迁移），默认关闭自动对照译文以按需启用，维护呼出快捷键规则、禁用网站域名规范化以及一等协作平台与通用网页地址校验。
 * 模块边界：仅处理纯数据与快捷键匹配；不读取编辑框、不调用模型、不保存配置。
 */
import {isHarnessService} from './harness';
import type {CustomOpenAIProvider} from './customOpenAI';
import {translationLanguageOptions} from '@/src/core/language/catalog';
import {canonicalizeHotkey, matchesHotkey, parseHotkey} from '../hotkey';
import {normalizeChineseLanguageCode} from '../language/chinese';
import type {UiLanguage} from '../i18n/types';
import {migrateLegacySiteDomains, normalizeSiteDomains} from '../site-rules/domain';

export const FIRST_CLASS_WRITING_SITES = [
    'gmail', 'github', 'outlook', 'x', 'reddit', 'linkedin', 'slack', 'discord', 'notion',
    'youtube', 'linear', 'gitlab',
    'chatgpt', 'claude', 'whatsapp', 'telegram', 'atlassian', 'feishu',
] as const;
export type FirstClassWritingSite = typeof FIRST_CLASS_WRITING_SITES[number];
export const WRITING_SITES = [...FIRST_CLASS_WRITING_SITES, 'generic'] as const;
export type WritingSiteId = typeof WRITING_SITES[number];

export const DEFAULT_WRITING_HOTKEY = 'Alt+Shift+W';

export const WRITING_ACTIONS = [
    {id: 'draft', label: '起草'},
    {id: 'reply', label: '帮我回复'},
    {id: 'polish', label: '润色'},
    {id: 'continue', label: '续写'},
    {id: 'shorten', label: '精简'},
    {id: 'expand', label: '扩写'},
    {id: 'translate', label: '翻译'},
] as const;
export type WritingIntent = typeof WRITING_ACTIONS[number]['id'];

export const WRITING_LANGUAGES = [
    {value: 'target', label: '跟随目标语言'},
    ...translationLanguageOptions,
] as const;

export const WRITING_LENGTHS = [
    {value: 'auto', label: '自动'},
    {value: 'short', label: '简短'},
    {value: 'standard', label: '标准'},
    {value: 'detailed', label: '详细'},
] as const;
export type WritingLength = typeof WRITING_LENGTHS[number]['value'];

export const WRITING_TONES = [
    {value: 'auto', label: '自动'},
    {value: 'professional', label: '专业'},
    {value: 'friendly', label: '友好'},
    {value: 'direct', label: '直接'},
] as const;
export type WritingTone = typeof WRITING_TONES[number]['value'];

export const WRITING_CUSTOM_PROMPT_MAX_LENGTH = 300;

export interface WritingPreferences {
    enabled: boolean;
    disabledDomains: string[];
    service: string;
    model: string;
    language: string;
    referenceLanguage: string;
    length: WritingLength;
    tone: WritingTone;
    customPrompt: string;
    writingHotkey: string;
}

const LEGACY_ROLE_LABELS: Record<string, string> = {
    maintainer: '项目维护者',
    developer: '开发者',
    user: '用户',
    colleague: '同事',
    support: '客服支持',
    leader: '团队负责人',
    subordinate: '下属汇报',
};

function sanitizePromptText(value: unknown, limit: number): string {
    if (typeof value !== 'string') return '';
    return value.trim().replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').slice(0, limit).trim();
}

/** 呼出快捷键必须带修饰键且不含 Meta，显式空值或 none 表示关闭快捷键呼出。 */
export function normalizeWritingHotkey(value: unknown): string {
    if (value === '' || value === 'none') return '';
    if (typeof value !== 'string') return DEFAULT_WRITING_HOTKEY;
    const parsed = parseHotkey(value);
    return parsed.isValid && parsed.modifiers.length > 0 && !parsed.modifiers.includes('meta')
        ? canonicalizeHotkey(value) : DEFAULT_WRITING_HOTKEY;
}

export function resolveWritingHotkey(writing: Partial<Pick<WritingPreferences, 'enabled' | 'writingHotkey'>> | undefined): string {
    if (!writing || writing.enabled === false) return '';
    return normalizeWritingHotkey(writing.writingHotkey);
}

export function writingHotkeyDisplayName(value: unknown): string {
    const hotkey = normalizeWritingHotkey(value);
    return hotkey ? parseHotkey(hotkey).displayName : '';
}

export function matchesWritingHotkey(event: KeyboardEvent, writing: Pick<WritingPreferences, 'enabled' | 'writingHotkey'> | undefined): boolean {
    const hotkey = resolveWritingHotkey(writing);
    return Boolean(hotkey) && matchesHotkey(event, parseHotkey(hotkey));
}

/** 旧自动语言随新默认迁移，中文地区别名统一为书写体系。 */
export function normalizeWritingLanguage(value: unknown): string {
    const language = typeof value === 'string' ? normalizeChineseLanguageCode(value) : '';
    return WRITING_LANGUAGES.some(item => item.value === language) ? language : 'target';
}

/** 对照语言独立于回复目标；默认关闭以节省额度，页内可随时按需开启，显式选择跟随界面或具体语言保持持久化。 */
export function normalizeWritingReferenceLanguage(value: unknown): string {
    if (value === 'off' || value === 'ui') return value;
    if (typeof value !== 'string' || !value.trim()) return 'off';
    const language = normalizeWritingLanguage(value);
    return language === 'target' ? 'off' : language;
}

/** 将界面语言转换为生成语言代码；关闭时不发送对照请求。 */
export function resolveWritingReferenceLanguage(value: unknown, uiLanguage: UiLanguage): string {
    const language = normalizeWritingReferenceLanguage(value);
    if (language === 'off') return '';
    if (language !== 'ui') return language;
    const uiTargets: Record<UiLanguage, string> = {'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant', 'en-US': 'en', 'ja-JP': 'ja', 'ko-KR': 'ko', 'fr-FR': 'fr', 'ru-RU': 'ru', 'es-ES': 'es'};
    return uiTargets[uiLanguage];
}

/** 只接受目录语言与旧自动值，协议不能靠规范化把任意语言静默变成合法值。 */
export function isWritingLanguage(value: string): boolean {
    return value === 'auto' || WRITING_LANGUAGES.some(item => item.value === normalizeChineseLanguageCode(value));
}

export function resolveWritingLanguage(value: string, target: string): string {
    const language = normalizeWritingLanguage(value);
    if (language !== 'target') return language;
    const resolvedTarget = normalizeWritingLanguage(target);
    return resolvedTarget === 'target' ? 'zh-Hans' : resolvedTarget;
}

export function normalizeWritingLength(value: unknown): WritingLength {
    return WRITING_LENGTHS.some(item => item.value === value) ? value as WritingLength : 'auto';
}

/** 规范化默认语气，并把旧版风格与细碎语气平滑映射到正交的四档预设。 */
export function normalizeWritingTone(value: unknown, legacyStyle?: unknown): WritingTone {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed === 'professional') return 'professional';
        if (trimmed === 'friendly' || trimmed === 'warm' || trimmed === 'sincere' || trimmed === 'empathetic') return 'friendly';
        if (trimmed === 'direct' || trimmed === 'firm') return 'direct';
        if (trimmed === 'auto' || trimmed === 'natural' || !trimmed) {
            if (legacyStyle === 'formal') return 'professional';
            if (legacyStyle === 'casual') return 'friendly';
            return 'auto';
        }
    }
    if (legacyStyle === 'formal') return 'professional';
    if (legacyStyle === 'casual') return 'friendly';
    return 'auto';
}

export function normalizeWritingCustomPrompt(value: unknown): string {
    return sanitizePromptText(value, WRITING_CUSTOM_PROMPT_MAX_LENGTH);
}

const KNOWN_LEGACY_TONES = new Set(['auto', 'natural', 'professional', 'friendly', 'warm', 'sincere', 'empathetic', 'firm', 'direct']);

export function normalizeWritingPreferences(
    value: unknown,
    providers: readonly CustomOpenAIProvider[] = [],
    options: {migrateLegacyDomains?: boolean} = {},
): WritingPreferences {
    const source = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Partial<WritingPreferences> & {style?: unknown; role?: unknown}
        : {};
    let customPrompt = normalizeWritingCustomPrompt(source.customPrompt);
    if (!customPrompt) {
        const migratedParts: string[] = [];
        if (typeof source.tone === 'string') {
            const rawTone = sanitizePromptText(source.tone, 100);
            if (rawTone && !KNOWN_LEGACY_TONES.has(rawTone)) migratedParts.push(rawTone);
        }
        if (typeof source.role === 'string') {
            const rawRole = sanitizePromptText(source.role, 200);
            if (rawRole && rawRole !== 'auto') {
                migratedParts.push(LEGACY_ROLE_LABELS[rawRole] ?? rawRole);
            }
        }
        if (migratedParts.length > 0) {
            customPrompt = sanitizePromptText(migratedParts.join('；'), WRITING_CUSTOM_PROMPT_MAX_LENGTH);
        }
    }
    return {
        enabled: source.enabled !== false,
        disabledDomains: options.migrateLegacyDomains
            ? migrateLegacySiteDomains(source.disabledDomains)
            : normalizeSiteDomains(source.disabledDomains),
        service: isHarnessService(source.service, providers) ? source.service : '',
        model: typeof source.model === 'string' && source.model.trim() !== '自定义模型' ? source.model.trim().slice(0, 128) : '',
        language: normalizeWritingLanguage(source.language),
        referenceLanguage: normalizeWritingReferenceLanguage(source.referenceLanguage),
        length: normalizeWritingLength(source.length),
        tone: normalizeWritingTone(source.tone, source.style),
        customPrompt,
        writingHotkey: normalizeWritingHotkey(source.writingHotkey),
    };
}

const FIRST_CLASS_HOSTS = new Set([
    'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.cloud.microsoft',
    'reddit.com', 'www.reddit.com', 'old.reddit.com', 'sh.reddit.com',
    'linkedin.com', 'www.linkedin.com',
    'app.slack.com',
    'discord.com', 'ptb.discord.com', 'canary.discord.com',
    'notion.so', 'www.notion.so',
    'www.youtube.com', 'm.youtube.com',
    'linear.app',
    'gitlab.com',
    'chatgpt.com', 'chat.openai.com',
    'claude.ai',
    'web.whatsapp.com',
    'web.telegram.org',
]);

const FIRST_CLASS_HOST_SUFFIXES = ['.atlassian.net', '.feishu.cn', '.larksuite.com'] as const;

/** 一等支持站点自动呈现原生操作行入口；X/Twitter 默认不自动注入入口（仅支持快捷键按需呼出），Gmail 与 GitHub 保留精确路径白名单，并支持 Atlassian/飞书子域后缀匹配。 */
export function isWritingPage(url: string): boolean {
    try {
        const location = new URL(url);
        if (location.protocol !== 'https:') return false;
        if (location.hostname === 'mail.google.com') return /^\/mail(?:\/|$)/u.test(location.pathname);
        if (location.hostname === 'github.com') {
            return /^\/[^/]+\/[^/]+\/(?:(?:issues|discussions)\/new(?:\/|$)|compare(?:\/|$)|(?:issues|pull|discussions)\/\d+(?:\/|$)|commit\/[0-9a-f]+(?:\/|$))/u.test(location.pathname);
        }
        if (FIRST_CLASS_HOSTS.has(location.hostname)) return true;
        return FIRST_CLASS_HOST_SUFFIXES.some(suffix => location.hostname.endsWith(suffix) && location.hostname.length > suffix.length);
    } catch { return false; }
}

/** 通用快捷键写作允许任何常规 HTTP/HTTPS 网页，拒绝扩展页、本地文件与无效地址。 */
export function isWritingEligibleUrl(url: string): boolean {
    try {
        const location = new URL(url);
        return (location.protocol === 'https:' || location.protocol === 'http:') && Boolean(location.hostname);
    } catch { return false; }
}
