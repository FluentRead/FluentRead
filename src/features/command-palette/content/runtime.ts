/**
 * @file src/features/command-palette/content/runtime.ts
 * 文件职责：管理网页内容脚本中的全局命令面板生命周期、快捷键监听、封闭 Shadow DOM 惰性挂载与命令及子选择动作分派。
 * 主要内容：监听已配置的命令面板快捷键（默认 Alt+K）并在输入框无修饰键时避让宿主输入，首次触发时动态导入面板组件并创建 Shadow UI，复用纯领域目录构建、子选择器（切换服务与目标语言）与最近命令排序并透传当前主题设置，卸载或停用时完整释放监听器、代次与挂载节点。
 * 模块边界：本运行时不直接导入其他业务 feature 的内部实现，所有翻译、切换与导航动作均由调用方通过 CommandPaletteActionPorts 注入；配置读取走共享 config store。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {ShadowRootContentScriptUi} from 'wxt/utils/content-script-ui/shadow-root';
import {createVueShadowUi, type VueShadowMount} from '@/src/platform/shadow-ui';
import {
    commandPaletteHotkeyDisplayName,
    matchesCommandPaletteHotkey,
} from '@/src/core/config/commandPalette';
import {normalizeUiLanguage, translate, type UiLanguage} from '@/src/core/i18n';
import {translationLanguageOptions} from '@/src/core/language/catalog';
import {showPageNotice} from '@/src/features/page-notice/public';
import {config, subscribeConfig} from '@/src/services/config/store';
import {
    buildDefaultCommandCatalog,
    buildTargetLanguageChoices,
    recordRecentCommand,
    type CommandPaletteActionId,
    type CommandPaletteChoiceItem,
    type CommandPaletteSubmenuSpec,
} from '../core';
import type {Component} from 'vue';
import type {CommandPaletteOpenPayload} from '../ui/CommandPalette.vue';

export type CommandPaletteActionResult = boolean | void | Promise<boolean | void>;

export interface CommandPaletteActionPorts {
    readonly isFullPageActive: () => boolean;
    readonly toggleFullPage: () => CommandPaletteActionResult;
    readonly isWholePageReplaceActive?: () => boolean;
    readonly toggleWholePageReplace?: () => CommandPaletteActionResult;
    readonly canWholePageReplace?: () => boolean;
    readonly openGoogleWebTranslate?: () => CommandPaletteActionResult;
    readonly canOpenGoogleWebTranslate?: () => boolean;
    readonly switchDisplayMode: () => CommandPaletteActionResult;
    readonly getCurrentServiceLabel?: () => string | undefined;
    readonly getServiceChoices?: () => readonly CommandPaletteChoiceItem[];
    readonly selectService?: (serviceId: string) => CommandPaletteActionResult;
    readonly getCurrentTargetLanguageLabel?: () => string | undefined;
    readonly getTargetLanguageChoices?: () => readonly CommandPaletteChoiceItem[];
    readonly selectTargetLanguage?: (language: string) => CommandPaletteActionResult;
    readonly switchVideoSubtitleMode?: () => CommandPaletteActionResult;
    readonly startSectionTranslation: () => CommandPaletteActionResult;
    readonly startAreaTranslation: () => CommandPaletteActionResult;
    readonly openSidepanel: () => CommandPaletteActionResult;
    readonly openTranslationCenter?: () => CommandPaletteActionResult;
    readonly openGlossary?: () => CommandPaletteActionResult;
    readonly openDocumentTranslation: () => CommandPaletteActionResult;
    readonly openLearningCenter: () => CommandPaletteActionResult;
    readonly openSettings: () => CommandPaletteActionResult;
    readonly clearTranslationCache?: () => CommandPaletteActionResult;
    readonly isSiteAlwaysTranslateEnabled?: () => boolean;
    readonly toggleSiteAlwaysTranslate?: () => CommandPaletteActionResult;
    readonly isSiteDisabled?: () => boolean;
    readonly toggleSiteDisable?: () => CommandPaletteActionResult;
    readonly canToggleSiteRules?: () => boolean;
    readonly toggleFloatingBall: () => CommandPaletteActionResult;
    readonly toggleSmartHighlight: () => CommandPaletteActionResult;
    readonly isSmartHighlightActive: () => boolean;
    readonly openWritingAssistant?: () => CommandPaletteActionResult;
    readonly canOpenWritingAssistant?: () => boolean;
    readonly toggleWritingAssistant: () => CommandPaletteActionResult;
    readonly canSectionTranslate?: () => boolean;
    readonly canAreaTranslate: () => boolean;
    readonly canOpenSidepanel: () => boolean;
    readonly canOpenTranslationCenter?: () => boolean;
    readonly canOpenGlossary?: () => boolean;
    readonly canOpenDocument: () => boolean;
    readonly canClearTranslationCache?: () => boolean;
    /** 提取当前页正文并在文档工作台中打开；未提供时面板不显示该命令。 */
    readonly openReaderMode?: () => CommandPaletteActionResult;
    readonly canOpenReaderMode?: () => boolean;
    readonly canSmartHighlight: () => boolean;
    readonly canSwitchVideoSubtitleMode?: () => boolean;
    readonly getVideoSubtitleModeLabel?: () => string | undefined;
    readonly shortcuts?: () => Partial<{
        readonly fullPage: string;
        readonly wholePageReplace: string;
        readonly section: string;
        readonly area: string;
        readonly smartHighlight: string;
        readonly videoSubtitleMode: string;
        readonly writingHotkey: string;
    }>;
}

interface PaletteInstance {
    open(payload: CommandPaletteOpenPayload): void;
    close(): void;
    isOpen(): boolean;
}

const HOST_ID = 'fluent-read-command-palette-container';
let context: ContentScriptContext | null = null;
let controller: AbortController | null = null;
let ui: ShadowRootContentScriptUi<VueShadowMount> | null = null;
let activePorts: CommandPaletteActionPorts | null = null;
let recentCommands: CommandPaletteActionId[] = [];
let generation = 0;
let openPending = false;
let desiredOpen = false;
let loadedCommandPalette: Component | null = null;

function paletteInstance(): PaletteInstance | null {
    return (ui?.mounted?.instance as PaletteInstance | null) ?? null;
}

export function isCommandPaletteMounted(): boolean {
    return Boolean(controller && !controller.signal.aborted);
}

function isEditableInputTarget(event: KeyboardEvent): boolean {
    if (event.ctrlKey || event.metaKey) return false;
    return event.composedPath().some((node) => (
        node instanceof HTMLElement
        && (node.isContentEditable || node.matches('input,textarea,select'))
    ));
}

function notifyCommandFailed(): void {
    const uiLanguage = normalizeUiLanguage(config.uiLanguage);
    showPageNotice(translate('commandPalette.notice.actionFailed', uiLanguage), 'error', {
        key: 'command-palette',
    });
}

async function ensurePalette(): Promise<PaletteInstance | null> {
    if (ui && !ui.shadowHost.isConnected) {
        const detached = ui;
        ui = null;
        detached.remove();
    }
    if (!controller || !context || context.isInvalid || config.on === false) return null;
    if (ui) return paletteInstance();
    const current = generation;
    const component = loadedCommandPalette ?? (loadedCommandPalette = (await import('../ui/CommandPalette.vue')).default);
    if (current !== generation || !controller || !context || context.isInvalid || (config.on as boolean) === false) return null;
    const created = await createVueShadowUi(context, {
        name: 'fluent-read-command-palette-ui',
        hostId: HOST_ID,
        component,
        mode: 'closed',
    });
    if (current !== generation || !controller || context?.isInvalid || (config.on as boolean) === false) {
        created.remove();
        return null;
    }
    ui = created;
    return paletteInstance();
}

function resolveSubmenuForAction(
    id: CommandPaletteActionId,
    ports: CommandPaletteActionPorts,
    uiLanguage: UiLanguage,
): CommandPaletteSubmenuSpec | null {
    if (id === 'switch-service') {
        return {
            actionId: 'switch-service',
            title: translate('commandPalette.action.switchService', uiLanguage),
            placeholder: translate('commandPalette.submenu.servicePlaceholder', uiLanguage),
            choices: ports.getServiceChoices?.() ?? [],
        };
    }
    if (id === 'switch-target-language') {
        const choices = ports.getTargetLanguageChoices
            ? ports.getTargetLanguageChoices()
            : buildTargetLanguageChoices({
                currentTarget: config.to,
                uiLanguage,
                currentBadge: translate('commandPalette.submenu.currentBadge', uiLanguage),
                quickToggleBadge: translate('commandPalette.submenu.quickToggleBadge', uiLanguage),
                languages: translationLanguageOptions,
            });
        return {
            actionId: 'switch-target-language',
            title: translate('commandPalette.action.switchTargetLanguage', uiLanguage),
            placeholder: translate('commandPalette.submenu.targetLanguagePlaceholder', uiLanguage),
            choices,
        };
    }
    return null;
}

function executePortAction(id: CommandPaletteActionId, ports: CommandPaletteActionPorts): CommandPaletteActionResult {
    switch (id) {
        case 'toggle-full-page':
            return ports.toggleFullPage();
        case 'toggle-whole-page-replace':
            return ports.toggleWholePageReplace?.();
        case 'open-google-web-translate':
            return ports.openGoogleWebTranslate?.();
        case 'switch-display-mode':
            return ports.switchDisplayMode();
        case 'switch-service':
        case 'switch-target-language':
            return false;
        case 'switch-video-subtitle-mode':
            return ports.switchVideoSubtitleMode?.();
        case 'start-section-translation':
            return ports.startSectionTranslation();
        case 'start-area-translation':
            return ports.startAreaTranslation();
        case 'open-sidepanel':
            return ports.openSidepanel();
        case 'open-translation-center':
            return ports.openTranslationCenter?.();
        case 'open-glossary':
            return ports.openGlossary?.();
        case 'open-document-translation':
            return ports.openDocumentTranslation();
        case 'open-reader-mode':
            return ports.openReaderMode?.();
        case 'open-learning-center':
            return ports.openLearningCenter();
        case 'open-settings':
            return ports.openSettings();
        case 'clear-translation-cache':
            return ports.clearTranslationCache?.();
        case 'open-writing-assistant':
            return ports.openWritingAssistant?.();
        case 'toggle-site-always-translate':
            return ports.toggleSiteAlwaysTranslate?.();
        case 'toggle-site-disable':
            return ports.toggleSiteDisable?.();
        case 'toggle-floating-ball':
            return ports.toggleFloatingBall();
        case 'toggle-smart-highlight':
            return ports.toggleSmartHighlight();
        case 'toggle-writing-assistant':
            return ports.toggleWritingAssistant();
    }
}

function executeChoiceAction(
    actionId: CommandPaletteActionId,
    choiceId: string,
    ports: CommandPaletteActionPorts,
): CommandPaletteActionResult {
    if (actionId === 'switch-service') return ports.selectService ? ports.selectService(choiceId) : false;
    if (actionId === 'switch-target-language') return ports.selectTargetLanguage ? ports.selectTargetLanguage(choiceId) : false;
    return false;
}

async function runCommandAction(id: CommandPaletteActionId, ports: CommandPaletteActionPorts): Promise<void> {
    recentCommands = recordRecentCommand(recentCommands, id);
    try {
        const result = await executePortAction(id, ports);
        if (result === false) notifyCommandFailed();
    } catch {
        notifyCommandFailed();
    }
}

async function runChoiceAction(
    actionId: CommandPaletteActionId,
    choiceId: string,
    ports: CommandPaletteActionPorts,
): Promise<void> {
    recentCommands = recordRecentCommand(recentCommands, actionId);
    try {
        const result = await executeChoiceAction(actionId, choiceId, ports);
        if (result === false) notifyCommandFailed();
    } catch {
        notifyCommandFailed();
    }
}

export async function openCommandPalette(): Promise<void> {
    if (!controller || !activePorts || config.on === false) return;
    const current = generation;
    const ports = activePorts;
    const existing = paletteInstance();
    if (existing?.isOpen()) {
        desiredOpen = false;
        existing.close();
        return;
    }
    if (openPending) {
        desiredOpen = !desiredOpen;
        return;
    }
    openPending = true;
    desiredOpen = true;
    let palette: PaletteInstance | null;
    try {
        palette = await ensurePalette();
    } finally {
        openPending = false;
    }
    if (!desiredOpen || !palette || current !== generation || !controller || (config.on as boolean) === false || context?.isInvalid) return;
    const uiLanguage = normalizeUiLanguage(config.uiLanguage);
    const commands = buildDefaultCommandCatalog({
        translate: (key) => translate(key, uiLanguage),
        fullPageActive: ports.isFullPageActive(),
        wholePageReplaceActive: ports.isWholePageReplaceActive?.() === true,
        canWholePageReplace: ports.toggleWholePageReplace ? (ports.canWholePageReplace?.() ?? true) : false,
        canOpenGoogleWebTranslate: ports.openGoogleWebTranslate ? (ports.canOpenGoogleWebTranslate?.() ?? true) : false,
        displayMode: config.display,
        floatingBallEnabled: config.disableFloatingBall !== true,
        smartHighlightEnabled: ports.isSmartHighlightActive(),
        writingAssistantEnabled: config.writing?.enabled === true,
        currentServiceLabel: ports.getCurrentServiceLabel?.(),
        currentTargetLanguageLabel: ports.getCurrentTargetLanguageLabel?.(),
        canSwitchService: Boolean(ports.getServiceChoices && ports.selectService),
        canSwitchTargetLanguage: Boolean(ports.selectTargetLanguage),
        siteAlwaysTranslateEnabled: ports.isSiteAlwaysTranslateEnabled?.() === true,
        siteDisabledEnabled: ports.isSiteDisabled?.() === true,
        canToggleSiteRules: ports.canToggleSiteRules?.() ?? false,
        canClearTranslationCache: ports.canClearTranslationCache?.() ?? Boolean(ports.clearTranslationCache),
        canOpenTranslationCenter: ports.canOpenTranslationCenter?.() ?? Boolean(ports.openTranslationCenter),
        canOpenGlossary: ports.canOpenGlossary?.() ?? Boolean(ports.openGlossary),
        canSectionTranslate: ports.canSectionTranslate?.(),
        canAreaTranslate: ports.canAreaTranslate(),
        canOpenSidepanel: ports.canOpenSidepanel(),
        canOpenDocument: ports.canOpenDocument(),
        canOpenReaderMode: ports.canOpenReaderMode?.() === true,
        canSmartHighlight: ports.canSmartHighlight(),
        canSwitchVideoSubtitleMode: ports.canSwitchVideoSubtitleMode?.() === true,
        videoSubtitleModeLabel: ports.getVideoSubtitleModeLabel?.(),
        canOpenWritingAssistant: ports.openWritingAssistant ? (ports.canOpenWritingAssistant?.() ?? true) : undefined,
        shortcuts: ports.shortcuts?.(),
    });
    palette.open({
        commands,
        recentIds: recentCommands,
        shortcutHint: commandPaletteHotkeyDisplayName(config.commandPaletteHotkey, config.customCommandPaletteHotkey),
        theme: config.theme,
        onExecute: (id) => runCommandAction(id, ports),
        resolveSubmenu: (id) => resolveSubmenuForAction(id, ports, uiLanguage),
        onSelectChoice: (actionId, choiceId) => runChoiceAction(actionId, choiceId, ports),
    });
}

export function closeCommandPalette(): void {
    desiredOpen = false;
    paletteInstance()?.close();
}

export function mountCommandPalette(
    ctx: ContentScriptContext,
    ports: CommandPaletteActionPorts,
): void {
    if (controller || ctx.isInvalid) return;
    context = ctx;
    activePorts = ports;
    const abortController = new AbortController();
    controller = abortController;
    let keyController: AbortController | null = null;
    const syncKeyListener = (): void => {
        if (abortController.signal.aborted || config.on === false || config.commandPaletteEnabled === false) {
            keyController?.abort();
            keyController = null;
            return;
        }
        if (keyController) return;
        const next = new AbortController();
        keyController = next;
        document.addEventListener('keydown', (event) => {
            if (!event.isTrusted || event.repeat || event.isComposing || event.keyCode === 229) return;
            if (config.on === false || config.commandPaletteEnabled === false) return;
            if (!matchesCommandPaletteHotkey(event, config.commandPaletteHotkey, config.customCommandPaletteHotkey)) return;
            if (isEditableInputTarget(event)) return;
            event.preventDefault();
            event.stopPropagation();
            void openCommandPalette();
        }, {capture: true, signal: next.signal});
    };
    syncKeyListener();
    const unsubscribe = subscribeConfig(syncKeyListener);
    abortController.signal.addEventListener('abort', () => {
        keyController?.abort();
        keyController = null;
        unsubscribe();
    }, {once: true});
}

export function unmountCommandPalette(): void {
    generation += 1;
    openPending = false;
    desiredOpen = false;
    controller?.abort();
    controller = null;
    context = null;
    activePorts = null;
    const previous = ui;
    ui = null;
    previous?.remove();
}
