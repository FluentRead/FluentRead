/**
 * @file src/app/content/readerFeatures.ts
 * 文件职责：为内容脚本组装阅读翻译界面的静态功能定义。
 * 主要内容：按既有顺序接入悬浮球、划词、区域、图片、漫画与翻译进度的能力门控、配置判定和公开挂载端口。
 * 模块边界：仅声明注册表输入；启停和挂载所有权由注册表负责，界面与翻译行为仍由各自功能实现。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {Config} from '@/src/core/config/model';
import {matchesConfiguredHotkey} from '@/src/core/hotkey';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {deepActiveElement, isEditablePointerTarget, isEditingInPage} from '@/src/shared/dom/editingTarget';
import {showPageNotice} from '@/src/features/page-notice/public';
import type {FloatingBallHighlightPort} from '@/src/features/floating-ball/public';
import type {ContentFeatureDefinition} from './featureRegistry';
import type {InformationHighlightContentRuntime} from './informationHighlight';
import {isFluentReadUiNode} from './triggerArbitration';
import {
    createMouseSelectionGestureTracker,
    createPendingModifierShortcutTracker,
    isAreaTranslatorMounted,
    isFloatingBallAllowedOnPage,
    isFullPageTranslationActive,
    isImageTranslatorMounted,
    isImageTranslatorNeeded,
    isKeyboardSelectionKeydown,
    isMangaReaderPage,
    isPureModifierSelectionShortcut,
    isTranslationProgressPanelMounted,
    isWholePageTranslateBarMounted,
    mountAreaTranslator,
    mountFloatingBall,
    mountImageTranslator,
    mountMangaEntry,
    mountSelectionTranslator,
    mountTranslationProgressPanel,
    mountWholePageTranslateBar,
    setMangaPeekOriginal,
    startAreaTranslationFromContextMenu,
    subscribeFullPageTranslationProgress,
    syncMountedSelection,
    unmountAreaTranslator,
    unmountFloatingBall,
    unmountImageTranslator,
    unmountMangaEntry,
    unmountSelectionTranslator,
    unmountTranslationProgressPanel,
    unmountWholePageTranslateBar,
} from './features';

type ShadowRootWithSelection = ShadowRoot & {getSelection?: () => Selection | null};
type SelectionWithComposedRanges = Selection & {
    getComposedRanges?: (options?: {shadowRoots?: ShadowRoot[]} | ShadowRoot, ...rest: ShadowRoot[]) => StaticRange[];
};

function isUsableLazyShadowRoot(node: unknown): node is ShadowRoot {
    if (!node || typeof node !== 'object' || (node as Node).nodeType !== 11 || !('host' in node)) return false;
    const host = (node as ShadowRoot).host;
    if (!host || host.nodeType !== 1 || !host.isConnected) return false;
    return !isFluentReadUiNode(host);
}

function collectLazyShadowRoots(event?: Event, remembered?: readonly ShadowRoot[]): ShadowRoot[] {
    const roots: ShadowRoot[] = [];
    const seen = new Set<ShadowRoot>();
    const add = (candidate: unknown): void => {
        if (!isUsableLazyShadowRoot(candidate) || seen.has(candidate)) return;
        seen.add(candidate);
        roots.push(candidate);
    };
    for (const node of event?.composedPath?.() ?? []) add(node);
    for (const root of remembered ?? []) add(root);
    const visited = new Set<Element>();
    for (let active: Element | null = document.activeElement; active && !visited.has(active); active = active.shadowRoot?.activeElement ?? null) {
        visited.add(active);
        add(active.shadowRoot);
    }
    return roots;
}

function readLazyComposedRanges(selection: SelectionWithComposedRanges, shadowRoots: readonly ShadowRoot[]): StaticRange[] {
    let ranges: unknown;
    try {
        ranges = selection.getComposedRanges!({shadowRoots: [...shadowRoots]});
    } catch {
        try {
            ranges = selection.getComposedRanges!(...shadowRoots);
        } catch {
            return [];
        }
    }
    return Array.isArray(ranges) ? ranges : [];
}

function readLazyShadowSelection(
    rootSelection: Selection | null,
    shadowRoots: readonly ShadowRoot[],
): {text: string; range?: Range} | null {
    for (const root of shadowRoots) {
        const shadowSelection = (root as ShadowRootWithSelection).getSelection?.();
        if (shadowSelection && shadowSelection.rangeCount > 0) {
            const text = shadowSelection.toString().trim();
            if (text) return {text, range: shadowSelection.getRangeAt(0)};
        }
    }
    if (!rootSelection || shadowRoots.length === 0 || typeof (rootSelection as SelectionWithComposedRanges).getComposedRanges !== 'function') {
        return null;
    }
    if (typeof document.createRange !== 'function') return null;
    for (const staticRange of readLazyComposedRanges(rootSelection as SelectionWithComposedRanges, shadowRoots)) {
        if (staticRange.collapsed || staticRange.startContainer.getRootNode() !== staticRange.endContainer.getRootNode()) continue;
        const range = document.createRange();
        try {
            range.setStart(staticRange.startContainer, staticRange.startOffset);
            range.setEnd(staticRange.endContainer, staticRange.endOffset);
        } catch {
            continue;
        }
        const text = range.toString().trim();
        if (text) return {text, range};
    }
    return null;
}

function readLazySelection(event?: Event, rememberedShadowRoots?: readonly ShadowRoot[]): {signature: string; range?: Range} {
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0) {
        const text = selection.toString().trim();
        if (text) return {signature: `dom:${text}`, range: selection.getRangeAt(0)};
    }
    const shadowSelection = readLazyShadowSelection(selection, collectLazyShadowRoots(event, rememberedShadowRoots));
    if (shadowSelection) return {signature: `dom:${shadowSelection.text}`, range: shadowSelection.range};
    const active = deepActiveElement(document) as (HTMLInputElement | HTMLTextAreaElement | null);
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
        const start = active.selectionStart, end = active.selectionEnd;
        if (typeof start === 'number' && typeof end === 'number' && start < end && active.value.slice(start, end).trim()) {
            return {signature: `ctrl:${start}:${end}:${active.value.slice(start, end)}`};
        }
    }
    return {signature: ''};
}

function readLazySelectionSignature(event?: Event, rememberedShadowRoots?: readonly ShadowRoot[]): string {
    return readLazySelection(event, rememberedShadowRoots).signature;
}

function matchesLazyReleaseModifier(event: PointerEvent, shortcut: string): boolean {
    return shortcut === 'Shift' && event.shiftKey
        || shortcut === 'Control' && event.ctrlKey
        || shortcut === 'Alt' && event.altKey;
}

export function createReaderContentFeatures(
    ctx: ContentScriptContext,
    config: Config,
    informationHighlight?: Pick<InformationHighlightContentRuntime, 'getState' | 'setEnabled' | 'subscribe' | 'isSupported'>,
): ContentFeatureDefinition[] {
    let selectionTriggerCleanup: (() => void) | null = null;
    let progressTriggerCleanup: (() => void) | null = null;
    let latestProgress: {active: boolean; failed?: number} | null = null;
    const floatingBallHighlightPort: FloatingBallHighlightPort | undefined = import.meta.env.BROWSER !== 'userscript' && informationHighlight
        ? {
            isSupported: () => informationHighlight.isSupported(),
            isActive: () => informationHighlight.getState().enabled === true,
            subscribe: listener => informationHighlight.subscribe(state => listener(state.enabled === true)),
            toggle: () => {
                const enable = !informationHighlight.getState().enabled;
                const state = informationHighlight.setEnabled(enable);
                if (state.phase === 'unsupported') {
                    showPageNotice(translate('informationHighlight.notice.unsupported', normalizeUiLanguage(config.uiLanguage)), 'error', {key: 'information-highlight'});
                    return;
                }
                showPageNotice(
                    translate(state.enabled ? 'informationHighlight.notice.on' : 'informationHighlight.notice.off', normalizeUiLanguage(config.uiLanguage)),
                    'success',
                    {key: 'information-highlight'},
                );
            },
        }
        : undefined;

    const disarmSelectionTrigger = (): void => {
        selectionTriggerCleanup?.();
        selectionTriggerCleanup = null;
    };

    const disarmProgressTrigger = (): void => {
        progressTriggerCleanup?.();
        progressTriggerCleanup = null;
    };

    const armLazySelectionTranslator = (): unknown => {
        if (config.selectionClickSelectEnabled === true || readLazySelectionSignature()) return mountSelectionTranslator(ctx);
        if (selectionTriggerCleanup) return;
        const controller = new AbortController();
        const tracker = createMouseSelectionGestureTracker();
        const modifierTracker = createPendingModifierShortcutTracker();
        let trackingMouse = false;
        let selectionBeforeGesture = '';
        let selectionChangedDuringGesture = false;
        let lastShadowRoots: ShadowRoot[] = [];
        let modifierWheelArmed = false;
        const selectionShortcut = (): string => {
            const trigger = config.selectionTranslatorTrigger;
            if (trigger === 'custom') return (config.customSelectionTranslatorHotkey || '').trim();
            return isPureModifierSelectionShortcut(trigger) ? trigger : '';
        };
        const isContextMenuOnly = (): boolean => config.selectionTranslatorTrigger === 'contextMenu';
        const cancelModifierOnWheel = (event: WheelEvent): void => {
            if (event.isTrusted) cancelModifier();
        };
        const disarmModifierWheel = (): void => {
            if (!modifierWheelArmed) return;
            modifierWheelArmed = false;
            window.removeEventListener?.('wheel', cancelModifierOnWheel, true);
        };
        const armModifierWheel = (): void => {
            if (modifierWheelArmed) return;
            modifierWheelArmed = true;
            window.addEventListener?.('wheel', cancelModifierOnWheel, {capture: true, passive: true});
        };
        const cancelModifier = (): void => {
            modifierTracker.cancel();
            disarmModifierWheel();
        };
        const cancelMouse = (): void => {
            trackingMouse = false;
            selectionBeforeGesture = '';
            selectionChangedDuringGesture = false;
            tracker.cancelActive();
        };
        const activate = (
            shortcutTriggered: boolean,
            pointerAnchor?: {x: number; y: number} | null,
            shadowRoots?: readonly ShadowRoot[],
        ): void => {
            if (document.getElementById('fluent-read-selection-translator-container')) {
                disarmSelectionTrigger();
                return;
            }
            if (!readLazySelectionSignature(undefined, shadowRoots)) return;
            disarmSelectionTrigger();
            void Promise.resolve(mountSelectionTranslator(ctx)).then(() => {
                if (readLazySelectionSignature(undefined, shadowRoots)) syncMountedSelection({shortcutTriggered, pointerAnchor});
            }).catch(() => undefined);
        };
        document.addEventListener('pointerdown', (event) => {
            if (!event.isTrusted) return;
            cancelModifier();
            if (event.button !== 0 || event.pointerType === 'touch' || event.isPrimary === false) return;
            lastShadowRoots = collectLazyShadowRoots(event);
            selectionBeforeGesture = readLazySelectionSignature(event, lastShadowRoots);
            selectionChangedDuringGesture = false;
            trackingMouse = true;
            tracker.begin(event, Date.now());
        }, {capture: true, signal: controller.signal});
        document.addEventListener('mousedown', (event) => {
            if (!event.isTrusted || event.button !== 0) return;
            tracker.noteMouseDown(event, Date.now());
        }, {capture: true, signal: controller.signal});
        document.addEventListener('selectionchange', (event) => {
            if (event.isTrusted && trackingMouse) selectionChangedDuringGesture = true;
        }, {signal: controller.signal});
        document.addEventListener('pointermove', (event) => {
            if (!event.isTrusted || event.pointerType === 'touch' || !trackingMouse) return;
            tracker.track(event);
        }, {capture: true, passive: true, signal: controller.signal});
        document.addEventListener('pointerup', (event) => {
            if (!event.isTrusted || event.button !== 0) return;
            if (event.pointerType === 'touch') {
                if (!isContextMenuOnly() && !selectionShortcut()) activate(false, undefined, collectLazyShadowRoots(event, lastShadowRoots));
                return;
            }
            if (!trackingMouse) return;
            const prior = selectionBeforeGesture;
            const changed = selectionChangedDuringGesture;
            const shadowRoots = collectLazyShadowRoots(event, lastShadowRoots);
            lastShadowRoots = shadowRoots;
            trackingMouse = false;
            selectionBeforeGesture = '';
            selectionChangedDuringGesture = false;
            const liveSelection = readLazySelection(event, shadowRoots);
            const shortcut = selectionShortcut();
            if (!tracker.finish(event, {
                selectionShortcut: shortcut,
                allowMultiClick: config.selectionTranslatorMultiClick !== false,
                isEditableTarget: isEditablePointerTarget(event, liveSelection.range ?? window.getSelection()),
            }, Date.now()) || isContextMenuOnly()) return;
            const current = liveSelection.signature;
            if (!current || (!changed && prior === current)) return;
            const pointerAnchor = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
                ? {x: event.clientX, y: event.clientY}
                : null;
            if (shortcut) {
                if (matchesLazyReleaseModifier(event, shortcut)) activate(true, pointerAnchor, shadowRoots);
                return;
            }
            activate(false, pointerAnchor, shadowRoots);
        }, {capture: true, signal: controller.signal});
        document.addEventListener('pointercancel', () => { cancelModifier(); cancelMouse(); }, {capture: true, signal: controller.signal});
        document.addEventListener('dragstart', () => { cancelModifier(); cancelMouse(); }, {capture: true, signal: controller.signal});
        document.addEventListener('contextmenu', () => { cancelModifier(); }, {capture: true, signal: controller.signal});
        document.addEventListener('keydown', (event) => {
            if (!event.isTrusted) return;
            const shortcut = selectionShortcut();
            if (isPureModifierSelectionShortcut(shortcut)) {
                const state = modifierTracker.noteKeyDown(event, shortcut);
                if (state === 'armed') armModifierWheel();
                else if (state === 'cancelled') disarmModifierWheel();
                return;
            }
            const shadowRoots = collectLazyShadowRoots(event, lastShadowRoots);
            if (shortcut && !event.repeat && !event.isComposing
                && matchesConfiguredHotkey(event, config.selectionTranslatorTrigger, config.customSelectionTranslatorHotkey)
                && readLazySelectionSignature(event, shadowRoots)) {
                event.preventDefault();
                event.stopPropagation();
                activate(true, undefined, shadowRoots);
            }
        }, {capture: true, signal: controller.signal});
        document.addEventListener('keyup', (event) => {
            if (!event.isTrusted) return;
            disarmModifierWheel();
            const shortcut = selectionShortcut();
            const shadowRoots = collectLazyShadowRoots(event, lastShadowRoots);
            if (modifierTracker.noteKeyUp(event, shortcut)) {
                activate(true, undefined, shadowRoots);
                return;
            }
            if (!isContextMenuOnly() && !shortcut && isKeyboardSelectionKeydown(event) && !isEditingInPage(event, document)) {
                activate(false, undefined, shadowRoots);
            }
        }, {capture: true, signal: controller.signal});
        window.addEventListener?.('blur', () => { cancelModifier(); cancelMouse(); lastShadowRoots = []; tracker.reset(); }, {signal: controller.signal});
        selectionTriggerCleanup = () => { tracker.reset(); lastShadowRoots = []; cancelModifier(); controller.abort(); };
    };

    const shouldRealizeProgressPanel = (
        progress?: {active: boolean; failed?: number} | null,
    ): boolean => {
        if (config.translationProgressPanelEnabled === true) {
            return Boolean(progress?.active) || isFullPageTranslationActive();
        }
        return Boolean(progress?.active && (progress.failed ?? 0) > 0);
    };

    const armLazyProgressPanel = (): unknown => {
        if (shouldRealizeProgressPanel(latestProgress)) {
            disarmProgressTrigger();
            return mountTranslationProgressPanel(ctx);
        }
        if (progressTriggerCleanup) return;
        let realized = false;
        const unsubscribe = subscribeFullPageTranslationProgress((progress) => {
            latestProgress = progress;
            if (!shouldRealizeProgressPanel(progress)) return;
            realized = true;
            disarmProgressTrigger();
            void mountTranslationProgressPanel(ctx);
        });
        if (realized) {
            unsubscribe();
        } else {
            progressTriggerCleanup = unsubscribe;
        }
    };

    return [
        {
            id: 'floating-ball',
            isEnabled: () => config.on && config.disableFloatingBall !== true && isFloatingBallAllowedOnPage(),
            mount: () => floatingBallHighlightPort ? mountFloatingBall(ctx, floatingBallHighlightPort) : mountFloatingBall(ctx),
            unmount: unmountFloatingBall,
            isMounted: () => Boolean(document.getElementById('fluent-read-floating-ball-container')),
        },
        {
            id: 'selection-translator',
            isEnabled: () => config.on && config.disableSelectionTranslator !== true && config.selectionTranslatorMode !== 'disabled',
            mount: () => armLazySelectionTranslator(),
            unmount: () => {
                disarmSelectionTrigger();
                unmountSelectionTranslator();
            },
            isMounted: () => Boolean(selectionTriggerCleanup || document.getElementById('fluent-read-selection-translator-container')),
        },
        {
            id: 'selection-area-translator',
            requiredCapability: 'areaTranslation',
            isEnabled: () => config.on && config.selectionAreaEnabled === true,
            mount: () => mountAreaTranslator(ctx),
            unmount: unmountAreaTranslator,
            isMounted: isAreaTranslatorMounted,
        },
        {id: 'image-translator', requiredCapability: 'imageTranslation', isEnabled: isImageTranslatorNeeded,
            mount: () => mountImageTranslator(), unmount: unmountImageTranslator, isMounted: isImageTranslatorMounted},
        {id: 'manga-entry', requiredCapability: 'imageTranslation',
            isEnabled: () => config.on && config.imageTranslationMangaEnabled && isMangaReaderPage(),
            mount: () => mountMangaEntry(ctx, {startAreaTranslation: startAreaTranslationFromContextMenu, onPeekOriginal: setMangaPeekOriginal}), unmount: unmountMangaEntry},
        {
            id: 'translation-progress-panel',
            isEnabled: () => config.on === true,
            mount: () => armLazyProgressPanel(),
            unmount: () => {
                latestProgress = null;
                disarmProgressTrigger();
                unmountTranslationProgressPanel();
            },
            isMounted: () => {
                if (isTranslationProgressPanelMounted()) return true;
                return Boolean(progressTriggerCleanup) && !shouldRealizeProgressPanel(latestProgress);
            },
        },
        ...(import.meta.env.BROWSER === 'userscript' ? [] : [{
            id: 'whole-page-translate-bar',
            isEnabled: () => config.on && config.wholePageTranslateBarVisibility !== 'off',
            mount: () => mountWholePageTranslateBar(ctx),
            unmount: unmountWholePageTranslateBar,
            isMounted: isWholePageTranslateBarMounted,
        }]),
    ];
}
