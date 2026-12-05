/**
 * @file userscript/menu.ts
 * 文件职责：管理脚本管理器扩展菜单命令的注册、状态刷新与卸载，兼容支持动态注销的现代管理器与静态注册的旧管理器。
 * 主要内容：支持 GM_unregisterMenuCommand 时按语言、启用态、整页译态、当前站点与悬浮球状态增量重建菜单；不支持注销时仅一次性注册兼容静态项，避免重复条目。
 * 模块边界：只负责菜单条目投影与 GM 菜单 API 调用，不直接读写存储或执行页面翻译。
 */
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {getUserscriptFunction} from './api';

export interface UserscriptMenuState {
    settingsPage: boolean;
    uiLanguage?: string;
    enabled: boolean;
    fullPageActive: boolean;
    siteDomain: string | null;
    siteDisabled: boolean;
    floatingBallHidden: boolean;
}

export interface UserscriptMenuActions {
    openQuickPanel?: () => void;
    openSettings: () => void;
    togglePageTranslation: () => void;
    toggleSiteDisabled: () => void;
    restoreFloatingBall: () => void;
    toggleEnabled: () => void;
    clearCache: () => void;
}

export interface UserscriptMenuController {
    refresh(): void;
    dispose(): void;
}

interface MenuEntry {
    id: string;
    label: string;
    onClick: () => void;
}

function buildDynamicEntries(state: UserscriptMenuState, actions: UserscriptMenuActions): MenuEntry[] {
    const language = normalizeUiLanguage(state.uiLanguage);
    if (state.settingsPage) {
        return [
            {id: 'settings', label: translate('userscript.menu.openFullSettings', language), onClick: actions.openSettings},
        ];
    }

    const entries: MenuEntry[] = [
        {
            id: 'quick-panel',
            label: translate('userscript.menu.openQuickPanel', language),
            onClick: actions.openQuickPanel ?? actions.openSettings,
        },
        {
            id: 'page-translation',
            label: translate(state.fullPageActive ? 'userscript.menu.restorePage' : 'userscript.menu.translatePage', language),
            onClick: actions.togglePageTranslation,
        },
        {
            id: 'settings',
            label: translate('userscript.menu.openFullSettings', language),
            onClick: actions.openSettings,
        },
    ];
    if (state.siteDomain) {
        entries.push({
            id: 'site-toggle',
            label: translate(
                state.siteDisabled ? 'userscript.menu.enableOnSite' : 'userscript.menu.disableOnSite',
                language,
                {domain: state.siteDomain},
            ),
            onClick: actions.toggleSiteDisabled,
        });
    }
    if (state.enabled && !state.siteDisabled && state.floatingBallHidden) {
        entries.push({
            id: 'show-floating-ball',
            label: translate('userscript.menu.showFloatingBall', language),
            onClick: actions.restoreFloatingBall,
        });
    }
    entries.push({
        id: 'enabled-toggle',
        label: translate(state.enabled ? 'userscript.menu.pause' : 'userscript.menu.resume', language),
        onClick: actions.toggleEnabled,
    });
    entries.push({
        id: 'clear-cache',
        label: translate('userscript.menu.clearCache', language),
        onClick: actions.clearCache,
    });
    return entries;
}

function buildStaticEntries(state: UserscriptMenuState, actions: UserscriptMenuActions): MenuEntry[] {
    const language = normalizeUiLanguage(state.uiLanguage);
    if (state.settingsPage) {
        return [
            {id: 'settings', label: translate('userscript.menu.openFullSettings', language), onClick: actions.openSettings},
        ];
    }

    return [
        {id: 'quick-panel', label: translate('userscript.menu.openQuickPanel', language), onClick: actions.openQuickPanel ?? actions.openSettings},
        {id: 'page-translation', label: translate('userscript.menu.togglePage', language), onClick: actions.togglePageTranslation},
        {id: 'settings', label: translate('userscript.menu.openFullSettings', language), onClick: actions.openSettings},
        {id: 'enabled-toggle', label: translate('userscript.menu.toggleEnabled', language), onClick: actions.toggleEnabled},
        {id: 'clear-cache', label: translate('userscript.menu.clearCache', language), onClick: actions.clearCache},
    ];
}

export function createUserscriptMenuController(
    readState: () => UserscriptMenuState,
    actions: UserscriptMenuActions,
): UserscriptMenuController {
    const register = getUserscriptFunction('GM_registerMenuCommand', 'registerMenuCommand');
    const unregister = getUserscriptFunction('GM_unregisterMenuCommand', 'unregisterMenuCommand');
    const supportsDynamic = typeof unregister === 'function';
    let registeredHandles: unknown[] = [];
    let lastSignature = '';
    let staticRegistered = false;
    let disposed = false;

    const releaseHandles = (handles: unknown[]): void => {
        if (typeof unregister !== 'function') return;
        for (const handle of handles) {
            if (handle === undefined || handle === null) continue;
            if (typeof (handle as PromiseLike<unknown>).then === 'function') {
                void Promise.resolve(handle).then((resolved) => {
                    if (resolved !== undefined && resolved !== null) {
                        void Promise.resolve(unregister(resolved)).catch(() => undefined);
                    }
                }).catch(() => undefined);
                continue;
            }
            try {
                void Promise.resolve(unregister(handle)).catch(() => undefined);
            } catch {
                // 单个旧菜单释放失败不应阻断后续菜单刷新或卸载。
            }
        }
    };

    const refresh = (): void => {
        if (disposed || typeof register !== 'function') return;
        const state = readState();
        if (!supportsDynamic) {
            if (staticRegistered) return;
            staticRegistered = true;
            for (const entry of buildStaticEntries(state, actions)) {
                register(entry.label, entry.onClick);
            }
            return;
        }
        const entries = buildDynamicEntries(state, actions);
        const signature = entries.map((entry) => `${entry.id}:${entry.label}`).join('\0');
        if (signature === lastSignature) return;
        lastSignature = signature;
        const previousHandles = registeredHandles;
        registeredHandles = [];
        releaseHandles(previousHandles);
        for (const entry of entries) {
            const handle = register(entry.label, entry.onClick);
            registeredHandles.push(handle);
        }
    };

    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        lastSignature = '';
        const previousHandles = registeredHandles;
        registeredHandles = [];
        releaseHandles(previousHandles);
    };

    return {refresh, dispose};
}
