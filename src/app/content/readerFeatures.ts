/**
 * @file src/app/content/readerFeatures.ts
 * 文件职责：为内容脚本组装阅读翻译界面的静态功能定义。
 * 主要内容：按既有顺序接入悬浮球、划词、区域、图片、漫画与翻译进度的能力门控、配置判定和公开挂载端口。
 * 模块边界：仅声明注册表输入；启停和挂载所有权由注册表负责，界面与翻译行为仍由各自功能实现。
 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {Config} from '@/src/core/config/model';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {showPageNotice} from '@/src/features/page-notice/public';
import type {FloatingBallHighlightPort} from '@/src/features/floating-ball/public';
import type {ContentFeatureDefinition} from './featureRegistry';
import type {InformationHighlightContentRuntime} from './informationHighlight';
import {
    createMouseSelectionGestureTracker,
    isAreaTranslatorMounted,
    isFloatingBallAllowedOnPage,
    isFullPageTranslationActive,
    isImageTranslatorMounted,
    isImageTranslatorNeeded,
    isKeyboardSelectionKeydown,
    isMangaReaderPage,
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
    translateSelectionFromRange,
    unmountAreaTranslator,
    unmountFloatingBall,
    unmountImageTranslator,
    unmountMangaEntry,
    unmountSelectionTranslator,
    unmountTranslationProgressPanel,
    unmountWholePageTranslateBar,
} from './features';

function captureSelectionRange(): Range | null {
    const selection = window.getSelection();
    if (!selection?.toString().trim()) return null;
    return selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
}

export function createReaderContentFeatures(
    ctx: ContentScriptContext,
    config: Config,
    informationHighlight?: Pick<InformationHighlightContentRuntime, 'getState' | 'setEnabled' | 'subscribe' | 'isSupported'>,
): ContentFeatureDefinition[] {
    let selectionTriggerCleanup: (() => void) | null = null;
    let progressTriggerCleanup: (() => void) | null = null;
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
        if (config.selectionClickSelectEnabled === true || captureSelectionRange()) return mountSelectionTranslator(ctx);
        if (selectionTriggerCleanup) return;
        const controller = new AbortController();
        const tracker = createMouseSelectionGestureTracker();
        const selectionShortcut = (): string => {
            const trigger = config.selectionTranslatorTrigger;
            if (trigger === 'custom') return config.customSelectionTranslatorHotkey || '';
            return ['Control', 'Alt', 'Shift'].includes(trigger) ? trigger : '';
        };
        const activate = () => {
            const range = captureSelectionRange();
            if (!range) return;
            disarmSelectionTrigger();
            void Promise.resolve(mountSelectionTranslator(ctx)).then(() => {
                if (captureSelectionRange()) translateSelectionFromRange(range);
            });
        };
        document.addEventListener('pointerdown', (event) => {
            if (!event.isTrusted || event.button !== 0 || event.pointerType === 'touch') return;
            tracker.begin(event, Date.now());
        }, {capture: true, signal: controller.signal});
        document.addEventListener('mousedown', (event) => {
            if (!event.isTrusted || event.button !== 0) return;
            tracker.noteMouseDown(event, Date.now());
        }, {capture: true, signal: controller.signal});
        document.addEventListener('pointermove', (event) => {
            if (!event.isTrusted || event.pointerType === 'touch') return;
            tracker.track(event);
        }, {capture: true, passive: true, signal: controller.signal});
        document.addEventListener('pointerup', (event) => {
            if (!event.isTrusted || event.button !== 0) return;
            if (event.pointerType === 'touch') { activate(); return; }
            if (tracker.finish(event, {selectionShortcut: selectionShortcut()}, Date.now())) activate();
        }, {capture: true, signal: controller.signal});
        document.addEventListener('pointercancel', () => tracker.cancelActive(), {capture: true, signal: controller.signal});
        document.addEventListener('keyup', (event) => {
            if (!event.isTrusted || !isKeyboardSelectionKeydown(event)) return;
            activate();
        }, {capture: true, signal: controller.signal});
        selectionTriggerCleanup = () => { tracker.reset(); controller.abort(); };
    };

    const armLazyProgressPanel = (): unknown => {
        if (isFullPageTranslationActive()) return mountTranslationProgressPanel(ctx);
        if (progressTriggerCleanup) return;
        progressTriggerCleanup = subscribeFullPageTranslationProgress((progress) => {
            if (!progress.active) return;
            disarmProgressTrigger();
            void mountTranslationProgressPanel(ctx);
        });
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
            isEnabled: () => config.on && config.translationProgressPanelEnabled === true,
            mount: () => armLazyProgressPanel(),
            unmount: () => {
                disarmProgressTrigger();
                unmountTranslationProgressPanel();
            },
            isMounted: () => Boolean(progressTriggerCleanup || isTranslationProgressPanelMounted()),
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
