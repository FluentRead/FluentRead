/**
 * @file src/app/background/contextMenuPreferences.ts
 * 文件职责：把共享配置和浏览器能力读成右键菜单需要的一份快照，决定哪些入口可用、菜单标题是否附带快捷键以及站点停用签名。
 * 主要内容：从共享配置读取总开关、各入口偏好、工具栏面板、功能可用性、界面语言、紧凑快捷键显示名与停用域名列表，并分离结构重建签名与站点刷新签名。
 * 模块边界：本文件只读配置，不创建菜单、不发送消息、不渲染标题；结构推导属于 core/context-menu，菜单生命周期属于 contextMenuRuntime。
 */
import {
    resolveContextMenuEntryToggles,
    type ContextMenuDisplayOptions,
    type ContextMenuEntryToggles,
} from '@/src/core/context-menu/domain';
import {parseHotkey, resolveConfiguredHotkey} from '@/src/core/hotkey';
import {normalizeDisabledExtensionDomains} from '@/src/core/site-rules/domain';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {config} from '@/src/services/config/store';
import {imageMenuEnabled} from './imageContextMenu';
import {type ContextMenuTitleContext} from '@/src/core/context-menu/presentation';
import {normalizeUiLanguage} from '@/src/core/i18n';

export interface ContextMenuSettingsSnapshot {
    /** 扩展总开关或网页右键菜单开关关闭时，不创建网页菜单入口。 */
    readonly enabled: boolean;
    /** 工具栏的一键翻译启用时，独立保留打开面板入口，不受网页右键菜单开关影响。 */
    readonly toolbarQuickPanel: boolean;
    readonly toggles: ContextMenuEntryToggles;
    readonly display: ContextMenuDisplayOptions;
    readonly titleContext: ContextMenuTitleContext;
    /** 结构与文案的组合签名；只有它变化时才需要重建菜单。 */
    readonly signature: string;
    /** 站点停用名单签名；仅它变化时只刷新活动页菜单展示，不重建结构。 */
    readonly disabledDomainsSignature: string;
}

type ContextMenuConfigSource = typeof config;

function formatCompactShortcut(displayName: string): string {
    const platform = typeof navigator !== 'undefined' ? navigator.platform : '';
    let formatted = displayName;
    if (/Mac|iPod|iPhone|iPad/u.test(platform)) {
        formatted = formatted
            .replace(/Control(?=\+)/gu, '⌃')
            .replace(/Option(?=\+)/gu, '⌥')
            .replace(/Shift(?=\+)/gu, '⇧')
            .replace(/Cmd(?=\+)/gu, '⌘')
            .replace(/([⌃⌥⇧⌘])\+/gu, '$1');
    }
    return formatted.replace(/Pageup$/u, 'PgUp').replace(/Pagedown$/u, 'PgDn');
}

function resolveShortcutDisplayName(source: ContextMenuConfigSource): string {
    const configured = resolveConfiguredHotkey(source.floatingBallHotkey, source.customFloatingBallHotkey);
    if (!configured || configured === 'none') return '';
    const parsed = parseHotkey(configured);
    return parsed.isValid && parsed.displayName ? formatCompactShortcut(parsed.displayName) : '';
}

/** 读取当前配置下右键菜单应有的样子；调用方只比较 signature，不需要逐字段比对。 */
export function readContextMenuSettings(source: ContextMenuConfigSource = config): ContextMenuSettingsSnapshot {
    const pluginOn = source.on !== false;
    const language = normalizeUiLanguage(source.uiLanguage);
    const toggles = resolveContextMenuEntryToggles(source.contextMenuEntries, {
        selectionTranslation: pluginOn && source.selectionTranslatorMode !== 'disabled' && source.disableSelectionTranslator !== true,
        imageTranslation: imageMenuEnabled(source),
        areaTranslation: pluginOn && browserCapabilities.areaTranslation && source.selectionAreaEnabled === true,
    });
    const showShortcut = source.contextMenuShowShortcut !== false;
    const display: ContextMenuDisplayOptions = {
        showTargetLanguage: false,
        showShortcut,
    };
    const shortcut = showShortcut ? resolveShortcutDisplayName(source) : '';
    const titleContext: ContextMenuTitleContext = {
        language,
        targetLanguage: '',
        shortcut,
    };
    const enabled = pluginOn && source.contextMenuEnabled !== false;
    const toolbarQuickPanel = source.toolbarClickAction === 'translate';
    const disabledDomainsSignature = JSON.stringify(normalizeDisabledExtensionDomains(source.disabledExtensionDomains));
    return {
        enabled,
        toolbarQuickPanel,
        toggles,
        display,
        titleContext,
        signature: JSON.stringify([enabled, toggles, language, toolbarQuickPanel, showShortcut, shortcut]),
        disabledDomainsSignature,
    };
}
