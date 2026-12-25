/**
 * @file userscript/settings.ts
 * 文件职责：管理油猴独立版完整设置中心（Full Options）的挂载生命周期，默认以零刷新页内全视口 closed Shadow 浮层打开，同时保留独立标签页路由与可选“在新标签页打开”能力。
 * 主要内容：按需以 cssScope: 'options' 解压完整设置与 Element Plus 样式；通过 installOptionsApp 注入 Shadow 容器 uiRoot 以隔离弹窗与消息提示；支持 initialSection / initialService 直达、捕获阶段分层 Escape 与关闭后焦点恢复，并导出 isUserscriptSettingsOpen 供平台层校验凭据保存上下文。
 * 模块边界：不实现具体设置项表单或配置存储；OptionsApp 负责导航和界面，userscript/shadow-root 负责按需样式注入，userscript/overlayGuard 负责打开期间暂隐悬浮球。
 */
import {installOptionsApp} from '@/src/app/options';
import OptionsApp from '@/src/app/options/OptionsApp.vue';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {createVueShadowUi, type VueShadowMount} from '@/src/platform/shadow-ui';
import {ensureAppShadowUiDefaults} from '@/src/app/content/shadowUiDefaults';
import type {ShadowRootContentScriptUi} from 'wxt/utils/content-script-ui/shadow-root';
import {getUserscriptFunction} from './api';
import {installUserscriptInterfaceFontPreviews, type UserscriptInterfaceFontPreviewMount} from './interfaceFontPreviews';
import {createFloatingBallOverlayGuard} from './overlayGuard';
import {getUserscriptPageStateBridge} from './pageState';
import {
    buildUserscriptSettingsHash,
    buildUserscriptSettingsUrl,
    isUserscriptSettingsUrl,
    USERSCRIPT_SETTINGS_HASH,
} from './settingsPage';
import {renderWithUiLanguageBundle} from './uiLanguageBundles';

export {buildUserscriptSettingsUrl, isUserscriptSettingsUrl};

export interface OpenUserscriptSettingsOptions {
    section?: string;
    service?: string;
    newTab?: boolean;
}

let settingsUi: ShadowRootContentScriptUi<VueShadowMount> | null = null;
let settingsMountPromise: Promise<void> | null = null;
let settingsGeneration = 0;
let tabOpenSequence = 0;
let settingsPreviewFonts: UserscriptInterfaceFontPreviewMount | null = null;
let overlayEscapeListener: ((event: KeyboardEvent) => void) | null = null;
let overlayShadowEscapeCleanup: (() => void) | null = null;
let separateTitleUnsubscribe: (() => void) | null = null;
let separateTitleGeneration = 0;
let previousFocusedElement: HTMLElement | null = null;
const floatingBallOverlay = createFloatingBallOverlayGuard();

export function isUserscriptSettingsOpen(): boolean {
    return Boolean(settingsUi || settingsMountPromise);
}

function normalizeOpenOptions(input?: string | OpenUserscriptSettingsOptions): OpenUserscriptSettingsOptions {
    if (typeof input === 'string') return {section: input};
    return input && typeof input === 'object' ? input : {};
}

function isVisibleOverlayElement(element: Element): boolean {
    const htmlElement = element as HTMLElement;
    if (htmlElement.style?.display === 'none' || htmlElement.style?.visibility === 'hidden') return false;
    if (typeof htmlElement.getBoundingClientRect === 'function') {
        const rect = htmlElement.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }
    return true;
}

function hasActiveInnerOverlay(shadow: ShadowRoot | null | undefined): boolean {
    if (!shadow || typeof shadow.querySelectorAll !== 'function') return false;
    const active = shadow.activeElement as HTMLInputElement | null;
    if (active && active.tagName === 'INPUT' && active.type === 'search' && active.value.trim() !== '') {
        return true;
    }
    const selectors = '.el-popper, .el-select-dropdown, .el-dialog, [role="dialog"], [aria-modal="true"], .search-results';
    return Array.from(shadow.querySelectorAll(selectors)).some(isVisibleOverlayElement);
}

function dismissTopmostShadowDialog(shadow: ShadowRoot | null | undefined): boolean {
    if (!shadow || typeof shadow.querySelectorAll !== 'function') return false;
    const modals = Array.from(shadow.querySelectorAll('.el-message-box__wrapper, .el-dialog'))
        .filter(isVisibleOverlayElement);
    const topModal = modals[modals.length - 1];
    if (!topModal) return false;
    const closeBtn = topModal.querySelector<HTMLElement>(
        '.el-dialog__headerbtn, .el-message-box__headerbtn, .el-message-box__btns .el-button:not(.el-button--primary)',
    );
    if (closeBtn && !closeBtn.hasAttribute('disabled')) {
        closeBtn.click();
    }
    return true;
}

function handleOverlayEscape(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (dismissTopmostShadowDialog(settingsUi?.shadow)) {
        event.preventDefault();
        event.stopPropagation();
        return;
    }
    if (hasActiveInnerOverlay(settingsUi?.shadow)) return;
    event.preventDefault();
    event.stopPropagation();
    closeUserscriptSettings();
}

function detachOverlayEscapeListener(): void {
    overlayShadowEscapeCleanup?.();
    overlayShadowEscapeCleanup = null;
    if (!overlayEscapeListener || typeof window === 'undefined' || typeof window.removeEventListener !== 'function') {
        overlayEscapeListener = null;
        return;
    }
    window.removeEventListener('keydown', overlayEscapeListener);
    overlayEscapeListener = null;
}

function attachOverlayEscapeListener(): void {
    if (overlayEscapeListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    overlayEscapeListener = handleOverlayEscape;
    window.addEventListener('keydown', overlayEscapeListener);
}

function attachShadowEscapeListener(ui: ShadowRootContentScriptUi<VueShadowMount>): void {
    overlayShadowEscapeCleanup?.();
    overlayShadowEscapeCleanup = null;
    const target = ui.shadow && typeof ui.shadow.addEventListener === 'function' ? ui.shadow : ui.uiContainer;
    if (!target || typeof target.addEventListener !== 'function') return;
    const listener = (event: Event) => handleOverlayEscape(event as KeyboardEvent);
    target.addEventListener('keydown', listener, true);
    overlayShadowEscapeCleanup = () => target.removeEventListener('keydown', listener, true);
}

function detachSeparateTitleSubscription(): void {
    separateTitleGeneration += 1;
    separateTitleUnsubscribe?.();
    separateTitleUnsubscribe = null;
}

function updateSeparateSettingsTitle(): void {
    if (typeof document === 'undefined') return;
    const generation = separateTitleGeneration;
    const language = normalizeUiLanguage(getUserscriptPageStateBridge()?.readPageState().uiLanguage);
    renderWithUiLanguageBundle(language, () => {
        if (generation !== separateTitleGeneration || typeof document === 'undefined') return;
        const currentLanguage = normalizeUiLanguage(getUserscriptPageStateBridge()?.readPageState().uiLanguage);
        document.title = `${translate('common.brand', currentLanguage)} · ${translate('options.navLabel', currentLanguage)}`;
    });
}

function isAndroidBrowser(): boolean {
    return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
}

function canOpenSettingsInNewTab(section?: string): boolean {
    if (isAndroidBrowser()) return false;
    const settingsUrl = buildUserscriptSettingsUrl(window.location.href, section);
    if (settingsUrl === window.location.href) return false;
    return Boolean(getUserscriptFunction('GM_openInTab') || getUserscriptFunction(undefined, 'openInTab'));
}

function showInPageFallback(ctx: unknown, options: OpenUserscriptSettingsOptions): void {
    void mountSettingsUi(ctx, options).catch((error) => {
        console.error('[FluentRead userscript] 设置标签页和页内回退都未能打开', error);
    });
}

function openSettingsTab(ctx: unknown, options: OpenUserscriptSettingsOptions, fallbackToInPage = true): boolean {
    const sequence = ++tabOpenSequence;
    const generation = settingsGeneration;
    const fallback = () => {
        if (fallbackToInPage && sequence === tabOpenSequence && generation === settingsGeneration) {
            showInPageFallback(ctx, options);
        }
    };
    const settingsUrl = buildUserscriptSettingsUrl(window.location.href, options.section);
    if (settingsUrl === window.location.href) return false;
    if (isAndroidBrowser()) return false;

    const legacyOpenInTab = getUserscriptFunction('GM_openInTab');
    if (legacyOpenInTab) {
        try {
            const result = legacyOpenInTab(settingsUrl, {active: true, insert: true, setParent: true});
            void Promise.resolve(result).catch(fallback);
            return true;
        } catch {
            // 部分管理器只声明 API 但运行时不可用，继续尝试现代接口。
        }
    }

    const modernOpenInTab = getUserscriptFunction(undefined, 'openInTab');
    if (modernOpenInTab) {
        try {
            void Promise.resolve(modernOpenInTab(settingsUrl, false)).catch(fallback);
            return true;
        } catch {
            // 直接回退到页内浮层。
        }
    }
    return false;
}

export async function openUserscriptSettings(
    ctx: unknown,
    input?: string | OpenUserscriptSettingsOptions,
): Promise<void> {
    const options = normalizeOpenOptions(input);
    if (options.newTab === true && !isUserscriptSettingsUrl(window.location.href) && openSettingsTab(ctx, options, true)) {
        return;
    }
    await mountSettingsUi(ctx, options);
}

async function mountSettingsUi(ctx: unknown, options: OpenUserscriptSettingsOptions): Promise<void> {
    const separateSettingsPage = isUserscriptSettingsUrl(window.location.href);
    if (separateSettingsPage && options.section) {
        const nextHash = buildUserscriptSettingsHash(options.section);
        if (window.location.hash !== nextHash) window.location.hash = nextHash;
    }
    if (settingsUi) return;
    if (settingsMountPromise) return settingsMountPromise;

    const generation = settingsGeneration;
    if (!separateSettingsPage && typeof document !== 'undefined' && typeof HTMLElement !== 'undefined') {
        const active = document.activeElement;
        previousFocusedElement = active instanceof HTMLElement ? active : null;
    }

    const previewFonts = installUserscriptInterfaceFontPreviews();
    settingsPreviewFonts = previewFonts;
    if (separateSettingsPage) {
        updateSeparateSettingsTitle();
        separateTitleUnsubscribe?.();
        separateTitleUnsubscribe = getUserscriptPageStateBridge()?.subscribeUiLanguage?.(() => {
            updateSeparateSettingsTitle();
        }) ?? null;
    } else {
        floatingBallOverlay.hide();
        attachOverlayEscapeListener();
    }

    const openInNewTabHandler = !separateSettingsPage && canOpenSettingsInNewTab(options.section)
        ? () => {
            if (openSettingsTab(ctx, options, false)) {
                closeUserscriptSettings();
            }
        }
        : undefined;

    const mountPromise = (async () => {
        ensureAppShadowUiDefaults();
        const ui = await createVueShadowUi(ctx as never, {
            name: 'fluent-read-userscript-settings-ui',
            hostId: 'fluent-read-userscript-settings-container',
            component: OptionsApp,
            props: (container) => {
                const root = container.getRootNode();
                const shadowRoot = root instanceof ShadowRoot ? root : null;
                return {
                    appearanceRoot: shadowRoot?.host instanceof HTMLElement ? shadowRoot.host : null,
                    queryRoot: root,
                    settingsHashPrefix: separateSettingsPage ? USERSCRIPT_SETTINGS_HASH : undefined,
                    initialSection: separateSettingsPage ? undefined : options.section,
                    initialService: options.service,
                    locationRouting: separateSettingsPage ? undefined : 'internal',
                    onClose: separateSettingsPage ? undefined : closeUserscriptSettings,
                    onOpenInNewTab: openInNewTabHandler,
                };
            },
            configureApp: (app, container) => {
                app.provide?.('fluentread:options-ui-root', container);
                installOptionsApp(app, {documentRoot: null, uiRoot: container});
                app.onUnmount(previewFonts.dispose);
            },
            viewport: true,
            scopeRoot: true,
            cssScope: 'options',
            zIndex: 2_147_483_647,
            mode: 'closed',
        });
        if (generation !== settingsGeneration) {
            previewFonts.dispose();
            ui.remove();
        } else {
            settingsUi = ui;
            if (!separateSettingsPage) attachShadowEscapeListener(ui);
        }
    })();
    settingsMountPromise = mountPromise;
    try {
        await mountPromise;
    } catch (error) {
        previewFonts.dispose();
        if (settingsPreviewFonts === previewFonts) settingsPreviewFonts = null;
        if (generation === settingsGeneration) {
            previousFocusedElement = null;
            detachSeparateTitleSubscription();
            detachOverlayEscapeListener();
            floatingBallOverlay.restore();
        }
        throw error;
    } finally {
        if (settingsMountPromise === mountPromise) settingsMountPromise = null;
    }
}

export function closeUserscriptSettings(): void {
    settingsGeneration += 1;
    settingsMountPromise = null;
    const ui = settingsUi;
    settingsUi = null;
    const previewFonts = settingsPreviewFonts;
    settingsPreviewFonts = null;
    const restoreFocusTarget = previousFocusedElement;
    previousFocusedElement = null;
    try {
        previewFonts?.dispose();
        ui?.remove();
    } finally {
        detachSeparateTitleSubscription();
        detachOverlayEscapeListener();
        floatingBallOverlay.restore();
        if (restoreFocusTarget && restoreFocusTarget.isConnected && typeof restoreFocusTarget.focus === 'function') {
            restoreFocusTarget.focus({preventScroll: true});
        }
    }
}
