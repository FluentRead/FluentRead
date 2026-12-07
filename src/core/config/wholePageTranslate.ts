/**
 * @file src/core/config/wholePageTranslate.ts
 * 文件职责：定义「极简整页翻译（Google Translate 风格）」的默认开关、独立快捷键预设、翻译引擎与回退策略、顶部翻译条显示策略、Google 网页代理地址构造以及纯归一化与匹配规则，让配置模型、冲突检测、设置界面、命令面板和内容脚本共享同一份领域真值。
 * 主要内容：导出 WHOLE_PAGE_TRANSLATE_PROFILE_ID、DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED、DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY、WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS、WholePageTranslateBarVisibility、WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY_VALUES、WholePageTranslateEngine、WHOLE_PAGE_TRANSLATE_ENGINE_VALUES、DEFAULT_WHOLE_PAGE_TRANSLATE_ENGINE、WholePageTranslateFallback、WHOLE_PAGE_TRANSLATE_FALLBACK_VALUES 与 DEFAULT_WHOLE_PAGE_TRANSLATE_FALLBACK；提供启停开关、预设与自定义快捷键、翻译引擎、回退策略、顶部条可见性归一化，快捷键解析与展示名格式化，键盘事件匹配，顶部条展示判定，以及带协议/防套娃校验与语言码映射的 buildGoogleWebTranslateUrl 纯函数。
 * 模块边界：本文件属于 core 纯配置领域层，只依赖 core/hotkey 与 core/language/chinese 的纯解析能力，不读写浏览器存储、不注册全局监听器、不访问 DOM 也不触发翻译请求。
 */
import {canonicalizeHotkey, matchesHotkey, parseHotkey} from '@/src/core/hotkey';
import {normalizeChineseLanguageCode} from '@/src/core/language/chinese';

/** 极简整页翻译会话使用的稳定方案标识，用于区分普通双语全文翻译与单语整页替换会话。 */
export const WHOLE_PAGE_TRANSLATE_PROFILE_ID = '__fluentread_whole_page_replace__';

/** 默认开启极简整页翻译快捷键，默认组合键为 Alt+Shift+T，与常规全文翻译 Alt+T 成对且无冲突。 */
export const DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED = true;
export const DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY = 'Alt+Shift+T';

/** 顶部轻量翻译条的显示时机：默认仅极简整页模式显示，也可切换为所有全文翻译都显示或隐藏。 */
export const WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY_VALUES = ['mode-only', 'always', 'off'] as const;
export type WholePageTranslateBarVisibility = typeof WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY_VALUES[number];
export const DEFAULT_WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY: WholePageTranslateBarVisibility = 'mode-only';

/** 极简整页翻译优先使用的翻译引擎：默认优先浏览器内置翻译，也可始终沿用扩展默认翻译服务。 */
export const WHOLE_PAGE_TRANSLATE_ENGINE_VALUES = ['browser-builtin', 'default-service'] as const;
export type WholePageTranslateEngine = typeof WHOLE_PAGE_TRANSLATE_ENGINE_VALUES[number];
export const DEFAULT_WHOLE_PAGE_TRANSLATE_ENGINE: WholePageTranslateEngine = 'browser-builtin';

/** 浏览器内置翻译不可用或语言对不受支持时的回退策略：默认仅提示并由用户手动选择，也可自动回退到默认翻译服务。 */
export const WHOLE_PAGE_TRANSLATE_FALLBACK_VALUES = ['prompt-only', 'default-service'] as const;
export type WholePageTranslateFallback = typeof WHOLE_PAGE_TRANSLATE_FALLBACK_VALUES[number];
export const DEFAULT_WHOLE_PAGE_TRANSLATE_FALLBACK: WholePageTranslateFallback = 'prompt-only';

/** 设置页提供的快捷键预设列表；界面另外追加 custom 选项供自定义录制。 */
export const WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS: readonly {value: string; label: string}[] = [
    {value: 'Alt+Shift+T', label: 'Alt+Shift+T / Option+Shift+T'},
    {value: 'Alt+G', label: 'Alt+G / Option+G'},
    {value: 'Ctrl+Shift+Y', label: 'Ctrl+Shift+Y / Control+Shift+Y'},
    {value: 'Shift+T', label: 'Shift+T'},
    {value: 'Ctrl+Alt+G', label: 'Ctrl+Alt+G / Control+Option+G'},
];

const PRESET_HOTKEYS: readonly string[] = WHOLE_PAGE_TRANSLATE_HOTKEY_OPTIONS.map((option) => option.value);

/** 归一化极简整页翻译开关；缺省或非法值回退默认开启。 */
export function normalizeWholePageTranslateEnabled(value: unknown): boolean {
    return typeof value === 'boolean' ? value : DEFAULT_WHOLE_PAGE_TRANSLATE_ENABLED;
}

/** 归一化预设组合键；仅接受预设清单或 custom，其他值回到默认值。 */
export function normalizeWholePageTranslateHotkey(value: unknown): string {
    if (value === 'custom') return 'custom';
    if (typeof value !== 'string') return DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY;
    const canonical = canonicalizeHotkey(value);
    const preset = PRESET_HOTKEYS.find((hotkey) => hotkey.toLocaleLowerCase() === canonical.toLocaleLowerCase());
    return preset ?? DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY;
}

/** 归一化自定义组合键为平台无关写法；非法输入返回空串。 */
export function normalizeCustomWholePageTranslateHotkey(value: unknown): string {
    return typeof value === 'string' ? canonicalizeHotkey(value) : '';
}

/** 返回运行时生效的规范快捷键；选择了 custom 但尚未录得合法组合键时回退默认值。 */
export function resolveWholePageTranslateHotkey(hotkey: unknown, customHotkey: unknown): string {
    const choice = normalizeWholePageTranslateHotkey(hotkey);
    if (choice !== 'custom') return choice;
    return normalizeCustomWholePageTranslateHotkey(customHotkey) || DEFAULT_WHOLE_PAGE_TRANSLATE_HOTKEY;
}

/** 格式化供设置页、命令面板与提示文案展示的快捷键名称。 */
export function wholePageTranslateHotkeyDisplayName(hotkey: unknown, customHotkey: unknown): string {
    return parseHotkey(resolveWholePageTranslateHotkey(hotkey, customHotkey)).displayName;
}

/** 判断键盘事件是否精确命中已配置的极简整页翻译快捷键。 */
export function matchesWholePageTranslateHotkey(
    event: KeyboardEvent,
    hotkey: unknown,
    customHotkey: unknown,
): boolean {
    return matchesHotkey(event, parseHotkey(resolveWholePageTranslateHotkey(hotkey, customHotkey)));
}

/** 归一化顶部翻译条的显示时机偏好。 */
export function normalizeWholePageTranslateBarVisibility(value: unknown): WholePageTranslateBarVisibility {
    return typeof value === 'string'
        && (WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY_VALUES as readonly string[]).includes(value)
        ? value as WholePageTranslateBarVisibility
        : DEFAULT_WHOLE_PAGE_TRANSLATE_BAR_VISIBILITY;
}

/** 归一化极简整页翻译的翻译引擎偏好；缺省或非法值回退优先浏览器内置翻译。 */
export function normalizeWholePageTranslateEngine(value: unknown): WholePageTranslateEngine {
    return typeof value === 'string'
        && (WHOLE_PAGE_TRANSLATE_ENGINE_VALUES as readonly string[]).includes(value)
        ? value as WholePageTranslateEngine
        : DEFAULT_WHOLE_PAGE_TRANSLATE_ENGINE;
}

/** 归一化浏览器内置翻译不可用时的回退策略；缺省或非法值回退仅提示由用户选择。 */
export function normalizeWholePageTranslateFallback(value: unknown): WholePageTranslateFallback {
    return typeof value === 'string'
        && (WHOLE_PAGE_TRANSLATE_FALLBACK_VALUES as readonly string[]).includes(value)
        ? value as WholePageTranslateFallback
        : DEFAULT_WHOLE_PAGE_TRANSLATE_FALLBACK;
}

const GOOGLE_WEB_TRANSLATE_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
    'zh-Hans': 'zh-CN',
    'zh-Hant': 'zh-TW',
    nb: 'no',
    fil: 'tl',
};

function mapGoogleWebTranslateLanguage(targetLanguage: string): string | null {
    const trimmed = targetLanguage.trim();
    if (!trimmed) return null;
    const normalized = normalizeChineseLanguageCode(trimmed);
    if (normalized.toLowerCase() === 'auto') return null;
    if (Object.hasOwn(GOOGLE_WEB_TRANSLATE_LANGUAGE_ALIASES, normalized)) {
        return GOOGLE_WEB_TRANSLATE_LANGUAGE_ALIASES[normalized]!;
    }
    const lower = normalized.toLowerCase();
    if (Object.hasOwn(GOOGLE_WEB_TRANSLATE_LANGUAGE_ALIASES, lower)) {
        return GOOGLE_WEB_TRANSLATE_LANGUAGE_ALIASES[lower]!;
    }
    return normalized;
}

function isGoogleTranslateProxyHost(hostname: string): boolean {
    const lower = hostname.toLowerCase();
    return lower === 'translate.google.com'
        || lower.endsWith('.translate.google.com')
        || lower === 'translate.goog'
        || lower.endsWith('.translate.goog');
}

/**
 * 构造 Google Translate 网页代理地址作为跨浏览器兜底入口。
 * 仅允许 http/https 页面，拒绝 translate.google.com 与 *.translate.goog 防止双层代理，
 * 并按 Google 网页约定映射 FluentRead 目标语言码。
 */
export function buildGoogleWebTranslateUrl(pageUrl: string, targetLanguage: string): string | null {
    if (typeof pageUrl !== 'string' || typeof targetLanguage !== 'string') return null;
    const trimmedUrl = pageUrl.trim();
    if (!trimmedUrl) return null;
    let parsed: URL;
    try {
        parsed = new URL(trimmedUrl);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (isGoogleTranslateProxyHost(parsed.hostname)) return null;
    const tl = mapGoogleWebTranslateLanguage(targetLanguage);
    if (!tl) return null;

    const proxyUrl = new URL('https://translate.google.com/translate');
    proxyUrl.searchParams.set('sl', 'auto');
    proxyUrl.searchParams.set('tl', tl);
    proxyUrl.searchParams.set('u', parsed.href);
    return proxyUrl.toString();
}

/** 根据用户偏好与当前页面会话来源判定是否应展示顶部翻译条。 */
export function shouldShowWholePageTranslateBar(
    visibility: WholePageTranslateBarVisibility,
    modeActive: boolean,
    fullPageActive: boolean,
): boolean {
    if (visibility === 'off') return false;
    if (visibility === 'always') return fullPageActive || modeActive;
    return modeActive;
}
