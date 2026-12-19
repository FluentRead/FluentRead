/**
 * @file src/app/popup/popupPresentation.ts
 * 文件职责：抽离 Popup 主界面的纯展示格式化、语言互换决策、快捷键预览拆分、站点开关文案与选项页链接拼装逻辑，减轻 PopupApp.vue 单体复杂度并保证全分支可测。
 * 主要内容：导出浏览器界面语言探测、全文快捷键平台符号化与紧凑按钮标题拼装、圈选按键切分、已分配服务图标溢出切片、源目标语言互换与主备目标切换算法、当前站点规则无障碍文案、悬停默认快捷键恢复、设置页跳转 URL 构建以及快捷功能活跃数统计函数。
 * 模块边界：仅包含无副作用的纯函数与静态映射，不持有 Vue 响应式状态、不访问浏览器扩展存储或发消息；响应式绑定与副作用保留在 PopupApp.vue 中。
 */
import type {UiLanguage} from '@/src/core/i18n';
import {isPointerGestureShortcut, parseHotkey, resolveConfiguredHotkey} from '@/src/core/hotkey';

export const UI_TO_PRIMARY_TARGET_LANGUAGE: Readonly<Record<UiLanguage, string>> = {
    'zh-CN': 'zh-Hans',
    'zh-TW': 'zh-Hant',
    'en-US': 'en',
    'ja-JP': 'ja',
    'ko-KR': 'ko',
    'fr-FR': 'fr',
    'ru-RU': 'ru',
    'es-ES': 'es',
};

export function readBrowserUiLocale(
    browserI18n?: {getUILanguage?: () => unknown},
    nav?: {languages?: readonly unknown[]; language?: unknown},
): unknown {
    try {
        const extensionLocale = browserI18n?.getUILanguage?.();
        if (typeof extensionLocale === 'string' && extensionLocale.trim()) return extensionLocale;
    } catch {
        // navigator.language remains a reliable fallback in extension pages.
    }
    if (!nav) return '';
    return nav.languages?.find((locale) => typeof locale === 'string' && locale.trim())
        || nav.language
        || '';
}

export function formatPageTranslationHotkey(
    shortcut: string | undefined,
    platform: string,
    translateLegacy: (text: string) => string,
): string {
    if (!shortcut || shortcut === 'none') return '';
    if (isPointerGestureShortcut(shortcut)) {
        return translateLegacy(
            shortcut === 'DoubleClick' ? '鼠标双击' : shortcut === 'LongPress' ? '鼠标长按' : '鼠标滚轮单击',
        );
    }
    let displayName = parseHotkey(shortcut).displayName;
    if (/Mac|iPod|iPhone|iPad/u.test(platform)) {
        displayName = displayName
            .replace(/(?:Control|Ctrl)(?=\+)/gu, '⌃')
            .replace(/(?:Option|Alt)(?=\+)/gu, '⌥')
            .replace(/Shift(?=\+)/gu, '⇧')
            .replace(/Cmd(?=\+)/gu, '⌘');
    }
    return displayName.replace(/Pageup$/u, 'PgUp').replace(/Pagedown$/u, 'PgDn');
}

export function formatPageTranslationButtonLabel(
    action: string,
    shortcut: string,
    uiLanguage: UiLanguage,
    maxInlineLength = 10,
): string {
    if (!shortcut || shortcut.length > maxInlineLength) return action;
    return uiLanguage === 'zh-CN' ? `${action}（${shortcut}）` : `${action} (${shortcut})`;
}

export function splitHotkeyPreviewKeys(label: string): string[] {
    return label.endsWith('+')
        ? [...label.slice(0, -1).split('+').filter(Boolean), '+']
        : label.split('+').filter(Boolean);
}

export function sliceVisibleAssignedProviders(
    providers: readonly string[],
    maxSlots = 4,
): {visible: string[]; overflow: number} {
    const visible = providers.length > maxSlots
        ? providers.slice(0, Math.max(1, maxSlots - 1))
        : [...providers];
    return {visible, overflow: providers.length - visible.length};
}

export type LanguageSwapDecision =
    | {mode: 'swap'; nextFrom: string; nextTo: string}
    | {mode: 'toggle-target'; nextTarget: string; nextAlternateTarget: string};

export function resolveLanguageSwapDecision(params: {
    from: string;
    to: string;
    uiLanguage: UiLanguage;
    lastAlternateTarget: string;
}): LanguageSwapDecision {
    const {from, to, uiLanguage, lastAlternateTarget} = params;
    if (from !== 'auto') {
        return {mode: 'swap', nextFrom: to, nextTo: from};
    }
    const primary = UI_TO_PRIMARY_TARGET_LANGUAGE[uiLanguage] || 'zh-Hans';
    const alternate = primary === 'en' ? (lastAlternateTarget || 'zh-Hans') : 'en';
    const nextTarget = to === primary ? alternate : primary;
    const nextAlternateTarget = primary === 'en' && to !== 'en' ? to : lastAlternateTarget;
    return {mode: 'toggle-target', nextTarget, nextAlternateTarget};
}

export function buildPopupSiteSwitchLabels(params: {
    supported: boolean;
    domain: string;
    extensionDisabled: boolean;
    autoTranslate: boolean;
    siteRuleEnabled: boolean;
}): {alwaysLabel: string; disableLabel: string} {
    const {supported, domain, extensionDisabled, autoTranslate, siteRuleEnabled} = params;
    if (!supported) {
        return {
            alwaysLabel: '始终翻译当前网站（当前页面不可用）',
            disableLabel: '在此网站禁用扩展（当前页面不可用）',
        };
    }
    const alwaysLabel = extensionDisabled
        ? `${domain} 已禁用扩展，无法开启始终翻译 · ${autoTranslate || siteRuleEnabled ? '恢复扩展后继续自动翻译' : '请先恢复扩展'}`
        : autoTranslate
            ? `所有网站自动翻译已开启，${domain} 会自动翻译`
            : `始终翻译 ${domain}`;
    const disableLabel = extensionDisabled
        ? `恢复 ${domain} 的扩展`
        : `在 ${domain} 禁用扩展`;
    return {alwaysLabel, disableLabel};
}

export function resolveRestoredHoverShortcut(
    previous: string | undefined,
    customHotkey: string | undefined,
): string {
    const resolved = resolveConfiguredHotkey(previous, customHotkey);
    return resolved && resolved !== 'none' ? previous! : 'Control';
}

export function buildOptionsPageUrl(
    baseOptionsUrl: string,
    params: {
        section: string;
        target?: string;
        service?: string;
        returnTabId?: number | null;
        repairSource?: boolean;
    },
): string {
    const query = new URLSearchParams();
    if (params.service) query.set('service', params.service);
    if (params.target) query.set('target', params.target);
    if ((params.service || params.repairSource || params.section === 'settings-selection')
        && params.returnTabId !== null && params.returnTabId !== undefined) {
        query.set('returnTabId', String(params.returnTabId));
    }
    const search = query.toString();
    return `${baseOptionsUrl}${search ? `?${search}` : ''}#${params.section}`;
}

export function countActiveQuickFeatures(
    features: ReadonlyArray<{showStatus: boolean; active?: boolean}>,
): number {
    let activeCount = 0;
    for (const feature of features) {
        if (feature.showStatus && feature.active) activeCount += 1;
    }
    return activeCount;
}

export const POPUP_QUICK_FEATURES_EXPANDED_STORAGE_KEY = 'fluentread.popup.quickFeaturesExpanded';

export function readPopupQuickFeaturesExpanded(
    storage?: Pick<Storage, 'getItem'> | null,
): boolean {
    if (!storage) return true;
    try {
        return storage.getItem(POPUP_QUICK_FEATURES_EXPANDED_STORAGE_KEY) !== 'false';
    } catch {
        return true;
    }
}

export function writePopupQuickFeaturesExpanded(
    expanded: boolean,
    storage?: Pick<Storage, 'setItem'> | null,
): void {
    if (!storage) return;
    try {
        storage.setItem(POPUP_QUICK_FEATURES_EXPANDED_STORAGE_KEY, expanded ? 'true' : 'false');
    } catch {
        // 受限上下文或隐私模式写入失败时静默回退，不阻塞弹窗交互。
    }
}
