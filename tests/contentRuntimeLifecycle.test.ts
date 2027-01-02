/**
 * @file tests/contentRuntimeLifecycle.test.ts
 * 文件职责：验证内容应用启动、配置等待、页面暂停恢复与离开时的生命周期边界。
 * 主要内容：验证文章导航、锚点跳转、禁用与恢复后的触发归属，以及材料生命周期、原始 XML、失效上下文和伪造事件；另经全局字体配置、只读诊断、输入翻译、悬浮与信息高亮入口验证配置代次、站点许可、后端端口和清理联动。
 * 模块边界：常规生命周期隔离无关 feature；集成场景运行真实消息、字体、输入、悬浮与高亮生产控制器，仅提供确定性 DOM 布局、CSS Highlight、Shadow UI 和后端消息端口，不声称覆盖真实浏览器或在线翻译服务。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {setMaxListeners} from 'node:events';
import {Config} from '@/src/core/config/model';
import {installContentPageLifecycle, waitForContentDocument} from '@/src/app/content/pageLifecycle';
import {isRawXmlContentDocument} from '@/src/shared/dom/documentType';

const mocks = vi.hoisted(() => ({
    realComposition: false,
    triggerArbitrator: undefined as ReturnType<typeof import('@/src/app/content/triggerArbitration').createTriggerArbitrator> | undefined, createUi: vi.fn(),
    config: {
        on: true, autoTranslate: false, alwaysTranslateDomains: [] as string[], disabledExtensionDomains: [] as string[], excludedLanguages: [] as string[], bilingualSentenceHighlightEnabled: true,
        browserDefaultTranslationFont: false,
        disableFloatingBall: true, disableSelectionTranslator: true, disableImageTranslator: true,
        selectionAreaEnabled: false, translationProgressPanelEnabled: false, videoBilibiliEnabled: false,
        writing: {enabled: false}, inputBoxTranslationTrigger: 'disabled', paragraphCopyEnabled: false, vocabularyReencounterEnabled: false,
    },
    configReady: Promise.resolve(), subscribeConfig: vi.fn(),
    ensureLanguageBundle: vi.fn(), languageBundleWait: undefined as Promise<boolean> | undefined,
    installPageStyles: vi.fn(), removeStyles: vi.fn(), syncHighlight: vi.fn(), mountParagraphCopyContentFeature: vi.fn(),
    mountInput: vi.fn(), invalidateInput: vi.fn(), restoreOriginal: vi.fn(),
    resetRouteState: vi.fn(), autoTranslate: vi.fn(), fullPageActive: false,
    addRuntimeListener: vi.fn(), removeRuntimeListener: vi.fn(), createMessageHandler: vi.fn(),
    setBridges: vi.fn(), siteAdaptationRouteChanged: vi.fn(),
    pageFontEnabled: false, pageFontReset: vi.fn(), pageFontDispose: vi.fn(),
    mountWriting: vi.fn(), unmountWriting: vi.fn(), writingMounted: false,
    floatingBallAllowed: true, shareCardMounted: false, mountShareCard: vi.fn(), mountReencounter: vi.fn(), unmountReencounter: vi.fn(),
    mountMaterial: vi.fn(), unmountMaterial: vi.fn(), commandPaletteMounted: false, wholePageTranslateBarMounted: false,
    mountVideoSubtitle: vi.fn(), unmountVideoSubtitle: vi.fn(),
}));
vi.mock('webextension-polyfill', () => ({default: {
    get extension() {return (globalThis as any).browser?.extension;},
    get runtime() {return (globalThis as any).browser?.runtime;},
}}));
vi.mock('@/src/features/vocabulary/material/content/public', () => ({mountMaterialContent: mocks.mountMaterial}));
vi.mock('@/src/features/video-subtitle/public', () => ({mountVideoSubtitleTranslation: mocks.mountVideoSubtitle}));
vi.mock('@/src/features/vocabulary/content/public', () => ({mountVocabularyReencounter: mocks.mountReencounter, unmountVocabularyReencounter: mocks.unmountReencounter}));
vi.mock('@/src/features/share-card/public', () => ({
    mountShareCard: () => { mocks.shareCardMounted = true; mocks.mountShareCard(); },
    unmountShareCard: () => { mocks.shareCardMounted = false; },
    isShareCardMounted: () => mocks.shareCardMounted,
}));
vi.mock('@/src/features/writing-assistant/public', () => ({
    mountWritingAssistant: () => {mocks.writingMounted = true; mocks.mountWriting();},
    unmountWritingAssistant: () => {mocks.writingMounted = false; mocks.unmountWriting();},
    isWritingAssistantMounted: () => mocks.writingMounted,
    isWritingAssistantActiveOnGenericPage: () => mocks.writingMounted,
    openWritingAssistantForActiveEditor: vi.fn(async () => false),
    mountWritingShortcut: vi.fn(() => () => undefined),
}));
// 本测试只验证组合层生命周期，个人校订的 Vue UI 与页面端口由其专项覆盖。
vi.mock('@/src/app/content/personalCorrections', () => ({
    mountPersonalCorrectionContent: vi.fn(),
    unmountPersonalCorrectionContent: vi.fn(),
}));

vi.mock('@/src/services/config/store', () => ({
    config: mocks.config, get configReady() { return mocks.configReady; }, subscribeConfig: mocks.subscribeConfig,
}));
vi.mock('@/src/platform/i18n/uiLanguageBundles', async importOriginal => {
    const actual = await importOriginal<typeof import('@/src/platform/i18n/uiLanguageBundles')>();
    const run = (language: unknown) => {
        mocks.ensureLanguageBundle(language);
        return mocks.languageBundleWait ?? actual.ensureUiLanguageBundle(language);
    };
    return {...actual, ensureUiLanguageBundle: run, prepareUiLanguageBundleForBoot: run};
});
vi.mock('wxt/utils/content-script-ui/shadow-root', () => ({createShadowRootUi: mocks.createUi}));
vi.mock('@/src/app/content/features', async () => {
    const input = await import('@/src/features/input-translation/public');
    const hover = await import('@/src/features/hover-translation/public');
    const selection = await import('@/src/features/selection-translation/core');
    return ({
    ...Object.fromEntries([
        'autoTranslateEnglishPage', 'cancelPendingHoverTranslation', 'handleTranslation', 'noteBilingualHostGesture',
        'inputBoxTranslationConfigKey', 'isAreaTranslatorMounted', 'isFullPageTranslationActive',
        'mountAreaTranslator', 'startAreaTranslationFromContextMenu', 'mountFloatingBall', 'mountImageTranslator', 'mountSelectionTranslator',
        'isImageTranslatorNeeded', 'isImageTranslatorMounted', 'isMangaReaderPage', 'mountMangaEntry', 'setMangaPeekOriginal', 'unmountMangaEntry',
        'mountTranslationProgressPanel', 'isTranslationProgressPanelMounted', 'mountVideoSubtitleTranslation', 'isSupportedVideoPage', 'subscribeFullPageTranslationProgress',
        'installWholePageTranslateHotkey', 'isWholePageTranslateBarMounted', 'mountWholePageTranslateBar',
        'getWholePageTranslateBarState', 'resetWholePageBarState', 'triggerWholePageReplaceTranslation', 'unmountWholePageTranslateBar',
        'mountParagraphCopyContentFeature', 'mountSectionTranslationContentFeature',
        'mountCommandPalette', 'unmountCommandPalette', 'isCommandPaletteMounted',
        'readVisibleTranslationRoot',
        'unmountAreaTranslator', 'unmountFloatingBall',
        'unmountImageTranslator', 'unmountSelectionTranslator', 'unmountTranslationProgressPanel', 'syncMountedSelection', 'translateSelectionFromRange',
    ].map(name => [name, vi.fn()])),
    createMouseSelectionGestureTracker: selection.createMouseSelectionGestureTracker,
    createPendingModifierShortcutTracker: selection.createPendingModifierShortcutTracker,
    isKeyboardSelectionKeydown: selection.isKeyboardSelectionKeydown,
    isPureModifierSelectionShortcut: selection.isPureModifierSelectionShortcut,
    mountParagraphCopyContentFeature: mocks.mountParagraphCopyContentFeature,
    mountCommandPalette: vi.fn((..._args: unknown[]) => { mocks.commandPaletteMounted = true; }),
    unmountCommandPalette: () => { mocks.commandPaletteMounted = false; },
    isCommandPaletteMounted: () => mocks.commandPaletteMounted,
    mountWholePageTranslateBar: () => { mocks.wholePageTranslateBarMounted = true; },
    unmountWholePageTranslateBar: () => { mocks.wholePageTranslateBarMounted = false; },
    isWholePageTranslateBarMounted: () => mocks.wholePageTranslateBarMounted,
    isFloatingBallAllowedOnPage: () => mocks.floatingBallAllowed,
    createPageTranslationDisplayModeSync: (_initial: unknown, apply: (next: any) => void) => apply,
    restoreOriginalContent: mocks.restoreOriginal,
    resetFullPageTranslationRouteState: mocks.resetRouteState,
    autoTranslateEnglishPage: mocks.autoTranslate,
    isFullPageTranslationActive: () => mocks.fullPageActive,
    subscribeFullPageTranslationProgress: vi.fn(() => () => undefined),
    getFullPageTranslationDocumentToken: () => 'composition-document',
    inputBoxTranslationConfigKey: (...args: Parameters<typeof input.inputBoxTranslationConfigKey>) => mocks.realComposition ? input.inputBoxTranslationConfigKey(...args) : undefined,
    createInputTranslationContentFeature: (...args: Parameters<typeof input.createInputTranslationContentFeature>) => mocks.realComposition ? input.createInputTranslationContentFeature(...args) : ({mount: mocks.mountInput, invalidate: mocks.invalidateInput}),
    mountHoverTranslationContentFeature: (...args: Parameters<typeof hover.mountHoverTranslationContentFeature>) => mocks.realComposition ? hover.mountHoverTranslationContentFeature(...args) : vi.fn(),
});});
vi.mock('@/src/services/translation/client', () => ({cancelAllTranslations: vi.fn()}));
vi.mock('@/src/services/translation/context', () => ({resetPageTranslationContextCache: vi.fn()}));
vi.mock('@/src/services/translation/legacyPageCache', () => ({clearLegacyPageTranslationCache: vi.fn()}));
vi.mock('@/src/app/content/hotkeyRuntime', () => ({
    createContentHotkeyRuntime: () => ({triggerArbitrator: mocks.triggerArbitrator, installFloatingBallHotkey: () => vi.fn(), selectionShortcutPorts: {getConfiguredSelectionHotkey: () => 'none', getCustomSelectionHotkey: () => '', hasActiveSelectionTranslationCandidate: () => false, matchesSelectionTranslatorShortcut: () => false, shouldReserveSelectionShortcut: () => false}}),
}));
vi.mock('@/src/app/content/quickTranslationRuntime', () => ({mountConfiguredQuickTranslation: vi.fn()}));
vi.mock('@/src/app/content/pageStyles', () => ({installPageStyles: mocks.installPageStyles}));
vi.mock('@/src/app/content/pageTranslationFont', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/app/content/pageTranslationFont')>();
    return {createPageTranslationFontRuntime: (...args: Parameters<typeof actual.createPageTranslationFontRuntime>) => mocks.realComposition ? actual.createPageTranslationFontRuntime(...args) : ({
    read: () => mocks.pageFontEnabled,
    set: (enabled: boolean) => {mocks.pageFontEnabled = enabled; return true;},
    reset: () => {mocks.pageFontEnabled = false; mocks.pageFontReset();},
    dispose: () => {mocks.pageFontEnabled = false; mocks.pageFontDispose();},
})};});
vi.mock('@/src/app/content/qqMailFrameRuntime', () => ({
    installQqMailTopFrameBridge: vi.fn(),
    installNeteaseMailTopFrameBridge: vi.fn(),
}));
vi.mock('@/src/app/content/embeddedFrameRuntime', () => ({installEmbeddedTopFrameBridge: vi.fn()}));
vi.mock('@/src/app/content/mainWorldBridgeLifecycle', () => ({setMainWorldBridgesEnabled: mocks.setBridges}));
vi.mock('@/src/app/content/messageRuntime', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/app/content/messageRuntime')>();
    return {createContentRuntimeMessageHandler: (...args: Parameters<typeof actual.createContentRuntimeMessageHandler>) => mocks.realComposition ? actual.createContentRuntimeMessageHandler(...args) : mocks.createMessageHandler(...args)};
});
vi.mock('@/src/app/content/bilingualSentenceHighlight', () => ({syncBilingualSentenceHighlight: mocks.syncHighlight}));
vi.mock('@/src/app/content/informationHighlight', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/app/content/informationHighlight')>();
    return {...actual, createPageInformationHighlightRuntime: (...args: Parameters<typeof actual.createPageInformationHighlightRuntime>) => mocks.realComposition ? actual.createPageInformationHighlightRuntime(...args) : ({
    mount: vi.fn(), unmount: vi.fn(), updatePreferences: vi.fn(), routeChanged: vi.fn(), getState: vi.fn(), setEnabled: vi.fn(), retry: vi.fn(),
    feature: {id: 'information-highlight', isEnabled: () => mocks.config.on, mount: vi.fn(), unmount: vi.fn()},
})};});
vi.mock('@/src/app/content/siteAdaptationRuntime', () => ({
    createContentSiteAdaptationRuntime: () => ({routeChanged: mocks.siteAdaptationRouteChanged, update: vi.fn()}),
    applyCoreTranslationPreferences: vi.fn(() => false),
}));

function transition(target: EventTarget, type: string, persisted = false, trusted = true): void {
    // Node EventTarget 没有浏览器导航入口；只在夹具中标记浏览器派发的可信生命周期。
    const event = Object.assign(new Event(type), {persisted});
    Object.defineProperty(event, 'isTrusted', {value: trusted});
    target.dispatchEvent(event);
}

class FakeMutationObserver {
    static instance: FakeMutationObserver | null = null;
    readonly observe = vi.fn();
    readonly disconnect = vi.fn();

    constructor(private readonly callback: () => void) {
        FakeMutationObserver.instance = this;
    }

    trigger(): void {
        this.callback();
    }
}

function createLoadingDocument(): {document: Document; setBody: () => void} {
    const target = new EventTarget() as Document;
    const documentElement = {isConnected: true} as unknown as HTMLElement;
    let body: Node | null = null;
    Object.defineProperties(target, {
        documentElement: {configurable: true, get: () => documentElement},
        body: {configurable: true, get: () => body},
    });
    return {
        document: target,
        setBody: () => { body = {isConnected: true} as unknown as Node; },
    };
}

describe('content document 基础 DOM 就绪边界', () => {
    it('uses document readiness events when MutationObserver is unavailable', async () => {
        const {document,setBody}=createLoadingDocument();vi.stubGlobal('MutationObserver',undefined);
        const ready=waitForContentDocument(document,new AbortController().signal);setBody();document.dispatchEvent(new Event('DOMContentLoaded'));
        await expect(ready).resolves.toBe(true);
    });
    afterEach(() => {
        FakeMutationObserver.instance = null;
        vi.unstubAllGlobals();
    });

    it('body 出现后立即放行，不等待 DOMContentLoaded', async () => {
        const {document, setBody} = createLoadingDocument();
        vi.stubGlobal('MutationObserver', FakeMutationObserver);
        const ready = waitForContentDocument(document, new AbortController().signal);

        expect(FakeMutationObserver.instance).not.toBeNull();
        setBody();
        FakeMutationObserver.instance!.trigger();

        await expect(ready).resolves.toBe(true);
        expect(FakeMutationObserver.instance!.disconnect).toHaveBeenCalledOnce();
        FakeMutationObserver.instance!.trigger();
    });

    it('已有基础 DOM 时同步放行', async () => {
        const {document, setBody} = createLoadingDocument();
        setBody();

        await expect(waitForContentDocument(document, new AbortController().signal)).resolves.toBe(true);
    });

    it('信号已取消时不建立观察器', async () => {
        const {document} = createLoadingDocument();
        const controller = new AbortController();
        controller.abort();

        await expect(waitForContentDocument(document, controller.signal)).resolves.toBe(false);
    });

    it('页面离开时结束等待，不迟到激活内容功能', async () => {
        const {document} = createLoadingDocument();
        const controller = new AbortController();
        vi.stubGlobal('MutationObserver', FakeMutationObserver);
        const ready = waitForContentDocument(document, controller.signal);

        controller.abort();

        await expect(ready).resolves.toBe(false);
        expect(FakeMutationObserver.instance!.disconnect).toHaveBeenCalledOnce();
    });
});

describe('内容脚本文档类型边界', () => {
    it.each([
        ['text/html', false],
        ['application/xhtml+xml', false],
        ['text/plain', false],
        ['application/json', false],
        ['text/xml', true],
        ['application/xml', true],
        ['application/rss+xml', true],
        ['image/svg+xml', true],
        ['text/xsl', true],
    ] as const)('%s 是否属于原始 XML 文档：%s', (contentType, expected) => {
        expect(isRawXmlContentDocument({contentType})).toBe(expected);
    });
});

describe('content runtime 页面生命周期', () => {
    it('零常驻轮询定时器，可信可见性切换/聚焦/往返缓存恢复时事件驱动核查，伪造事件与挂起态不触发核查', () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        try {
            const target = new EventTarget();
            const pageDocument = Object.assign(new EventTarget(), {visibilityState: 'visible'});
            const readInvalid = vi.fn(() => false);
            const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
            installContentPageLifecycle(target, controller.signal, actions,
                {get isInvalid() { return readInvalid(); }}, pageDocument as unknown as Document);
            // 零常驻定时器：无论空闲多久都不会定时唤醒主线程
            expect(vi.getTimerCount()).toBe(0);
            vi.advanceTimersByTime(60_000);
            expect(readInvalid).not.toHaveBeenCalled();

            // 伪造事件不触发核查
            transition(pageDocument, 'visibilitychange', false, false);
            transition(target, 'focus', false, false);
            expect(readInvalid).not.toHaveBeenCalled();

            // 可信聚焦与可见性切换立即核查失效
            transition(target, 'focus');
            expect(readInvalid).toHaveBeenCalledTimes(1);

            // hidden 切换不触发核查
            pageDocument.visibilityState = 'hidden';
            transition(pageDocument, 'visibilitychange');
            expect(readInvalid).toHaveBeenCalledTimes(1);

            // 往返缓存挂起期间可见性与聚焦均不核查
            transition(target, 'pagehide', true);
            pageDocument.visibilityState = 'visible';
            transition(pageDocument, 'visibilitychange');
            transition(target, 'focus');
            expect(readInvalid).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);

            // 往返缓存恢复与随后可见性切换正常核查
            transition(target, 'pageshow', true);
            transition(pageDocument, 'visibilitychange');
            expect(readInvalid).toHaveBeenCalledTimes(3);
            expect(actions.resume).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally { controller.abort(); vi.useRealTimers(); }
    });

    it('WXT getter 同步触发失效回调时清理一次，不再重复销毁', () => {
        vi.useFakeTimers();
        try {
            let invalidated!: () => void;
            const unsubscribe = vi.fn();
            const target = new EventTarget();
            const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
            installContentPageLifecycle(target, new AbortController().signal, actions, {
                get isInvalid() { invalidated(); return true; },
                onInvalidated(callback) { invalidated = callback; return unsubscribe; },
            });
            expect(vi.getTimerCount()).toBe(0);
            transition(target, 'focus');
            invalidated();
            expect(actions.dispose).toHaveBeenCalledOnce();
            expect(unsubscribe).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally { vi.useRealTimers(); }
    });

    it('userscript 不绑定 focus 核查，仍响应失效并释放上下文订阅', () => {
        vi.useFakeTimers();
        try {
            let invalidated!: () => void;
            const unsubscribe = vi.fn();
            const target = new EventTarget();
            const readInvalid = vi.fn(() => false);
            const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
            installContentPageLifecycle(target, new AbortController().signal, actions, {
                get isInvalid() { return readInvalid(); },
                onInvalidated(callback) { invalidated = callback; return unsubscribe; },
            }, undefined, false);
            expect(vi.getTimerCount()).toBe(0);
            transition(target, 'focus');
            expect(readInvalid).not.toHaveBeenCalled();
            invalidated();
            expect(actions.dispose).toHaveBeenCalledOnce();
            expect(unsubscribe).toHaveBeenCalledOnce();
        } finally { vi.useRealTimers(); }
    });

    it('后台空闲页零定时唤醒，回到前台立即核查失效', () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        try {
            const target = new EventTarget();
            const pageDocument = Object.assign(new EventTarget(), {visibilityState: 'hidden'});
            const readInvalid = vi.fn(() => false);
            const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
            installContentPageLifecycle(target, controller.signal, actions,
                {get isInvalid() { return readInvalid(); }}, pageDocument as unknown as Document);
            vi.advanceTimersByTime(60_000);
            expect(readInvalid).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);
            expect(actions.dispose).not.toHaveBeenCalled();

            readInvalid.mockReturnValue(true);
            pageDocument.visibilityState = 'visible';
            transition(pageDocument, 'visibilitychange');
            expect(actions.dispose).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally { controller.abort(); vi.useRealTimers(); }
    });

    it('往返缓存暂停所有检查，恢复前失效不重新挂载旧功能', () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        try {
            const target = new EventTarget();
            const context = {isInvalid: false};
            const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
            installContentPageLifecycle(target, controller.signal, actions, context);
            transition(target, 'pagehide', true);
            expect(vi.getTimerCount()).toBe(0);
            context.isInvalid = true;
            transition(target, 'pageshow', true);
            expect(actions.resume).not.toHaveBeenCalled();
            expect(actions.dispose).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally { controller.abort(); vi.useRealTimers(); }
    });

    it('真正离开后自行释放监听，不依赖销毁回调再次中止信号', () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        try {
            const target = new EventTarget();
            const remove = vi.spyOn(target, 'removeEventListener');
            const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
            installContentPageLifecycle(target, controller.signal, actions, {isInvalid: false});
            transition(target, 'pagehide');
            expect(actions.dispose).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
            expect(remove.mock.calls.map(([name]) => name)).toEqual(expect.arrayContaining(['pagehide', 'pageshow', 'focus']));
            vi.advanceTimersByTime(60_000);
            expect(actions.dispose).toHaveBeenCalledOnce();
        } finally { controller.abort(); vi.useRealTimers(); }
    });

    it('上下文检查只在失效时销毁一次，并立即解绑事件监听', () => {
        vi.useFakeTimers();
        try {
            const target = new EventTarget(), context = {isInvalid: false};
            const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
            installContentPageLifecycle(target, new AbortController().signal, actions, context);
            transition(target, 'focus');
            expect(actions.dispose).not.toHaveBeenCalled();
            context.isInvalid = true;
            transition(target, 'focus');
            transition(target, 'pagehide');
            expect(actions.dispose).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally { vi.useRealTimers(); }
    });

    it('已经中止的页面不会安装任何监听或定时器', () => {
        vi.useFakeTimers();
        try {
            const controller = new AbortController(); controller.abort();
            installContentPageLifecycle(new EventTarget(), controller.signal,
                {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()}, {isInvalid: true});
            expect(vi.getTimerCount()).toBe(0);
        } finally { vi.useRealTimers(); }
    });
    it('取消离开不卸载，往返缓存暂停后可恢复，真正离开只销毁一次', () => {
        const target = new EventTarget();
        const controller = new AbortController();
        const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
        const state = installContentPageLifecycle(target, controller.signal, actions);
        expect(state.isSuspended()).toBe(false);
        transition(target, 'beforeunload');
        transition(target, 'pageshow');
        expect(actions.dispose).not.toHaveBeenCalled();
        expect(actions.suspend).not.toHaveBeenCalled();
        transition(target, 'pagehide', true);
        expect(state.isSuspended()).toBe(true);
        transition(target, 'pagehide', true);
        expect(actions.suspend).toHaveBeenCalledOnce();
        transition(target, 'pageshow');
        expect(actions.resume).not.toHaveBeenCalled();
        transition(target, 'pageshow', true);
        expect(state.isSuspended()).toBe(false);
        transition(target, 'pageshow', true);
        expect(actions.resume).toHaveBeenCalledOnce();
        transition(target, 'pagehide');
        transition(target, 'pagehide');
        transition(target, 'pageshow', true);
        expect(actions.dispose).toHaveBeenCalledOnce();
        expect(actions.resume).toHaveBeenCalledOnce();
    });

    it('宿主伪造页面离开不能卸载扩展，伪造恢复也不能绕过真正的暂停', () => {
        const target = new EventTarget();
        const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
        const state = installContentPageLifecycle(target, new AbortController().signal, actions);
        transition(target, 'pagehide', false, false);
        transition(target, 'pagehide', true, false);
        expect(actions.dispose).not.toHaveBeenCalled();
        expect(actions.suspend).not.toHaveBeenCalled();
        expect(state.isSuspended()).toBe(false);
        transition(target, 'pagehide', true);
        transition(target, 'pageshow', true, false);
        expect(actions.resume).not.toHaveBeenCalled();
        expect(state.isSuspended()).toBe(true);
        transition(target, 'pageshow', true);
        expect(actions.resume).toHaveBeenCalledOnce();
        expect(state.isSuspended()).toBe(false);
    });

    it('运行时失效后移除页面监听，不允许迟到的 pageshow 复活扩展', () => {
        const target = new EventTarget();
        const controller = new AbortController();
        const actions = {suspend: vi.fn(), resume: vi.fn(), dispose: vi.fn()};
        installContentPageLifecycle(target, controller.signal, actions);
        transition(target, 'pagehide', true);
        controller.abort();
        transition(target, 'pageshow', true);
        transition(target, 'pagehide');
        expect(actions.resume).not.toHaveBeenCalled();
        expect(actions.dispose).not.toHaveBeenCalled();
    });
});

describe('content composition root 冷启动与暂停恢复', () => {
    let page: EventTarget;
    let invalidated: () => void;
    let context: {isInvalid: boolean; onInvalidated: (callback: () => void) => void};
    let ready: () => void;

    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        mocks.languageBundleWait = undefined;
        mocks.realComposition = false;
        mocks.config.on = true;
        mocks.config.browserDefaultTranslationFont = false;
        mocks.pageFontEnabled = false;
        mocks.config.autoTranslate = false;
        Object.assign(mocks.config, {disableFloatingBall: true, disableSelectionTranslator: true, disableImageTranslator: true, selectionAreaEnabled: false, translationProgressPanelEnabled: false, imageTranslationMangaEnabled: false, selectionTranslatorMode: 'bilingual', videoBilibiliEnabled: false});
        mocks.mountVideoSubtitle.mockReturnValue(mocks.unmountVideoSubtitle);
        mocks.config.alwaysTranslateDomains = [];
        mocks.fullPageActive = false;
        mocks.siteAdaptationRouteChanged.mockReset();
        mocks.restoreOriginal.mockImplementation(() => { mocks.fullPageActive = false; });
        mocks.autoTranslate.mockImplementation(() => { mocks.fullPageActive = true; });
        mocks.config.writing.enabled = false;
        mocks.writingMounted = false;
        mocks.mountMaterial.mockReturnValue(mocks.unmountMaterial);
        mocks.shareCardMounted = false;
        mocks.config.disabledExtensionDomains = [];
        mocks.config.excludedLanguages = [];
        mocks.config.bilingualSentenceHighlightEnabled = true;
        mocks.config.vocabularyReencounterEnabled = false;
        mocks.configReady = new Promise<void>(resolve => { ready = resolve; });
        mocks.installPageStyles.mockReturnValue(mocks.removeStyles);
        mocks.subscribeConfig.mockReturnValue(vi.fn());
        mocks.createMessageHandler.mockReturnValue(vi.fn());
        invalidated = vi.fn();
        context = {isInvalid: false, onInvalidated: callback => { invalidated = callback; }};
        page = Object.assign(new EventTarget(), {location: {href: 'https://example.com/article'}, getSelection: () => null});
        vi.stubGlobal('window', page);
        vi.stubGlobal('document', Object.assign(new EventTarget(), {contentType: 'text/html', getElementById: () => null}));
        vi.stubGlobal('navigator', {});
        vi.stubGlobal('browser', {extension: {inIncognitoContext: false}, runtime: {
            sendMessage: vi.fn().mockResolvedValue(undefined),
            onMessage: {addListener: mocks.addRuntimeListener, removeListener: mocks.removeRuntimeListener},
        }});
    });

    afterEach(() => { invalidated?.(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

    it('userscript 无快照协调复用当前生命周期，不重复启动或恢复用户已手动恢复的全文', async () => {
        vi.stubEnv('BROWSER', 'userscript'); mocks.config.autoTranslate = true;
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        const state = mocks.createMessageHandler.mock.calls[0]![1] as {reconcileUserscriptPage(): Promise<boolean>};
        expect(mocks.autoTranslate).toHaveBeenCalledOnce();
        mocks.fullPageActive = false; // 用户手动恢复后，重新应用设置不能覆盖其意图。
        expect(await state.reconcileUserscriptPage()).toBe(true);
        expect(mocks.installPageStyles).toHaveBeenCalledOnce(); expect(mocks.autoTranslate).toHaveBeenCalledOnce();
        mocks.config.on = false; mocks.subscribeConfig.mock.calls[0]![0](mocks.config);
        expect(await state.reconcileUserscriptPage()).toBe(true);
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
        mocks.config.on = true; mocks.subscribeConfig.mock.calls[0]![0](mocks.config);
        expect(await state.reconcileUserscriptPage()).toBe(true);
        expect(mocks.installPageStyles).toHaveBeenCalledTimes(2);
        transition(page, 'pagehide', true);
        expect(await state.reconcileUserscriptPage()).toBe(false);
        expect(mocks.installPageStyles).toHaveBeenCalledTimes(2);
        invalidated(); expect(await state.reconcileUserscriptPage()).toBe(false);
    });

    it('userscript 协调等待旧挂载期间停用，迟到结果不能复活旧页面', async () => {
        vi.stubEnv('BROWSER', 'userscript');
        const features = await import('@/src/app/content/features');
        let finish!: () => void; const gate = new Promise<void>(resolve => {finish = resolve;});
        vi.mocked(features.mountFloatingBall).mockReturnValueOnce(gate as never);
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        const state = mocks.createMessageHandler.mock.calls[0]![1] as {reconcileUserscriptPage(): Promise<boolean>};
        mocks.config.disableSelectionTranslator = false;
        mocks.config.disableFloatingBall = false;
        mocks.subscribeConfig.mock.calls[0]![0](mocks.config);
        await vi.waitFor(() => expect(features.mountFloatingBall).toHaveBeenCalledOnce());
        expect(features.mountSelectionTranslator).not.toHaveBeenCalled();
        const pending = state.reconcileUserscriptPage();
        mocks.config.on = false; mocks.subscribeConfig.mock.calls[0]![0](mocks.config);
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
        finish(); expect(await pending).toBe(true); // 最新配置已停用并完成同步清理。
        expect(features.mountFloatingBall).toHaveBeenCalledOnce();
        expect(features.mountSelectionTranslator).not.toHaveBeenCalled();
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
        const range = {cloneRange: () => ({cloned: true})};
        Object.assign(page, {getSelection: () => ({toString: () => 'hello', rangeCount: 1, getRangeAt: () => range})});
        document.dispatchEvent(new Event('mouseup'));
        await Promise.resolve();
        expect(features.mountSelectionTranslator).not.toHaveBeenCalled();
    });

    it('userscript 划词翻译被动启动时只装配延迟触发，首次选中文本后再挂载并按当前触发模式同步选区', async () => {
        vi.stubEnv('BROWSER', 'userscript');
        mocks.config.disableSelectionTranslator = false;
        const features = await import('@/src/app/content/features');
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(features.mountSelectionTranslator).not.toHaveBeenCalled();
        let selectedText = '';
        const range = {cloneRange: () => ({cloned: true})};
        Object.assign(page, {getSelection: () => ({toString: () => selectedText, rangeCount: selectedText ? 1 : 0, getRangeAt: () => range})});
        const makePointer = (type: string, clientX: number) => {
            const event = new Event(type);
            Object.defineProperty(event, 'isTrusted', {value: true});
            return Object.assign(event, {button: 0, pointerType: 'mouse', clientX, clientY: 20});
        };
        document.dispatchEvent(makePointer('pointerdown', 10));
        selectedText = 'hello';
        document.dispatchEvent(makePointer('pointerup', 90));
        await vi.waitFor(() => expect(features.mountSelectionTranslator).toHaveBeenCalledOnce());
        expect(features.syncMountedSelection).toHaveBeenCalledWith({shortcutTriggered: false, pointerAnchor: {x: 90, y: 20}});
    });

    it('全局字体在水合后启用并跨锚点和文章路由保留，停用与 BFCache 暂停撤样式后按原偏好恢复', async () => {
        mocks.config.browserDefaultTranslationFont = true;
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        const state = mocks.createMessageHandler.mock.calls[0]![1] as {pageTranslationFont: {read(): boolean}};
        expect(state.pageTranslationFont.read()).toBe(true);
        Object.assign(page, {location: {href: 'https://example.com/article#contents'}});
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(state.pageTranslationFont.read()).toBe(true);
        expect(mocks.pageFontReset).not.toHaveBeenCalled();
        Object.assign(page, {location: {href: 'https://example.com/next'}});
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(state.pageTranslationFont.read()).toBe(true);
        expect(mocks.pageFontReset).not.toHaveBeenCalled();
        mocks.config.on = false;
        mocks.subscribeConfig.mock.calls[0]![0](mocks.config);
        expect(state.pageTranslationFont.read()).toBe(false);
        expect(mocks.config.browserDefaultTranslationFont).toBe(true);
        mocks.config.on = true;
        mocks.subscribeConfig.mock.calls[0]![0](mocks.config);
        await vi.waitFor(() => expect(mocks.installPageStyles).toHaveBeenCalledTimes(2));
        expect(state.pageTranslationFont.read()).toBe(true);
        transition(page, 'pagehide', true);
        expect(state.pageTranslationFont.read()).toBe(false);
        mocks.subscribeConfig.mock.calls[0]![0](mocks.config);
        expect(state.pageTranslationFont.read()).toBe(false);
        expect(mocks.config.browserDefaultTranslationFont).toBe(true);
        transition(page, 'pageshow', true);
        await vi.waitFor(() => expect(mocks.installPageStyles).toHaveBeenCalledTimes(3));
        expect(state.pageTranslationFont.read()).toBe(true);
        invalidated();
        expect(state.pageTranslationFont.read()).toBe(false);
        expect(mocks.config.browserDefaultTranslationFont).toBe(true);
        expect(mocks.pageFontDispose).toHaveBeenCalledOnce();
    });

    it('全局字体配置 true/false 即时同步，刷新重建运行时仍读取保存的偏好', async () => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        const readFont = () => mocks.createMessageHandler.mock.calls.at(-1)![1].pageTranslationFont.read();
        expect(readFont()).toBe(false);
        for (const enabled of [true, false, true]) {
            mocks.config.browserDefaultTranslationFont = enabled;
            mocks.subscribeConfig.mock.calls[0]![0](mocks.config);
            expect(readFont()).toBe(enabled);
        }
        invalidated();
        expect(readFont()).toBe(false);
        expect(mocks.config.browserDefaultTranslationFont).toBe(true);
        await startContentApp(context as never);
        expect(mocks.createMessageHandler).toHaveBeenCalledTimes(2);
        expect(readFont()).toBe(true);
        expect(mocks.config.browserDefaultTranslationFont).toBe(true);
    });

    it('恢复原文后进入下一篇文章重启始终翻译，锚点和重复路由不重复触发', async () => {
        mocks.config.alwaysTranslateDomains = ['example.com'];
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.autoTranslate).toHaveBeenCalledOnce();
        mocks.fullPageActive = false;
        Object.assign(page, {location: {href: 'https://example.com/article#contents'}});
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(mocks.autoTranslate).toHaveBeenCalledOnce();
        expect(mocks.resetRouteState).not.toHaveBeenCalled();
        Object.assign(page, {location: {href: 'https://example.com/next?chapter=2'}});
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(mocks.autoTranslate).toHaveBeenCalledTimes(2);
        expect(mocks.resetRouteState).toHaveBeenCalledOnce();
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(mocks.autoTranslate).toHaveBeenCalledTimes(2);
        expect(mocks.resetRouteState).toHaveBeenCalledOnce();
    });

    it('首页进入产品页时站点正文适配使旧会话失效后自动重启，不要求手动恢复', async () => {
        Object.assign(page, {location: {href: 'https://www.producthunt.com/'}});
        mocks.config.alwaysTranslateDomains = ['producthunt.com'];
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.autoTranslate).toHaveBeenCalledOnce();
        // 真实 siteAdaptationRuntime 在命中规则列表变化时恢复原文；这里只替换该端口，
        // 检查 composition root 随后读取最新全文状态并按新页面意图继续自动翻译。
        mocks.siteAdaptationRouteChanged.mockImplementation(() => mocks.restoreOriginal());
        Object.assign(page, {location: {href: 'https://www.producthunt.com/products/reso'}});
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(mocks.restoreOriginal).toHaveBeenCalledOnce();
        expect(mocks.autoTranslate).toHaveBeenCalledTimes(2);
        expect(mocks.fullPageActive).toBe(true);
    });

    it('进入禁用页面立即清理，离开后复验名单并恢复自动翻译', async () => {
        mocks.config.alwaysTranslateDomains = ['example.com'];
        mocks.config.disabledExtensionDomains = ['blocked.test'];
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.autoTranslate).toHaveBeenCalledOnce();
        Object.assign(page, {location: {href: 'https://blocked.test/next'}});
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(mocks.restoreOriginal).toHaveBeenCalledOnce();
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
        expect(mocks.setBridges).toHaveBeenLastCalledWith(document, false);
        expect(mocks.autoTranslate).toHaveBeenCalledOnce();
        mocks.fullPageActive = false;
        Object.assign(page, {location: {href: 'https://example.com/next'}});
        document.dispatchEvent(new Event('fluentread-route-change'));
        await vi.waitFor(() => expect(mocks.autoTranslate).toHaveBeenCalledTimes(2));
        expect(mocks.setBridges).toHaveBeenLastCalledWith(document, true);
        expect(mocks.installPageStyles).toHaveBeenCalledTimes(2);
    });

    it('自动翻译命中排除页面主语言时跳过整页启动，SPA 切换至外语路由后自动恢复触发（#1553）', async () => {
        const dom = parseHTML(`
            <html lang="en"><body><main>
                <h1>如何在生产环境中排查浏览器扩展性能瓶颈</h1>
                <p>本文系统介绍内存泄漏、布局抖动以及异步队列调度的定位方法。</p>
                <p>合理的节流与缓存策略能够显著降低主线程占用。</p>
            </main></body></html>
        `);
        Object.defineProperty(dom.document, 'contentType', {configurable: true, value: 'text/html'});
        vi.stubGlobal('document', dom.document);
        mocks.config.autoTranslate = true;
        mocks.config.excludedLanguages = ['zh-Hans'];
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.autoTranslate).not.toHaveBeenCalled();

        // SPA 跳转到英文页面后重新评估页面主语言并启动自动翻译
        dom.document.body.innerHTML = `<main>
            <h1>Performance profiling for browser extensions</h1>
            <p>This technical article walks through measuring layout thrashing and batch scheduling in real web applications.</p>
            <p>Consistent viewport anchoring keeps the reading position stable while translations stream in.</p>
        </main>`;
        Object.assign(page, {location: {href: 'https://example.com/en-article', protocol: 'https:'}});
        dom.document.dispatchEvent(new dom.window.Event('fluentread-route-change'));
        expect(mocks.autoTranslate).toHaveBeenCalledOnce();
        expect(mocks.autoTranslate).toHaveBeenCalledWith({automatic: true});
    });

    it('本地 file:// 页面默认始终支持，无需额外设置开关即可直接激活并响应全局开关（#1532）', async () => {
        let onConfigUpdate: ((next: typeof mocks.config) => void) | undefined;
        mocks.subscribeConfig.mockImplementation((listener: (next: typeof mocks.config) => void) => {
            onConfigUpdate = listener;
            return vi.fn();
        });
        Object.assign(page, {location: {href: 'file:///Users/dev/doc/index.html', protocol: 'file:'}});
        mocks.config.autoTranslate = true;

        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        await vi.waitFor(() => expect(mocks.installPageStyles).toHaveBeenCalledOnce());
        expect(mocks.autoTranslate).toHaveBeenCalledOnce();

        // 关闭总开关后正常恢复原文并卸载页面功能
        mocks.restoreOriginal.mockClear();
        mocks.config.on = false;
        onConfigUpdate?.(mocks.config);
        await vi.waitFor(() => expect(mocks.restoreOriginal).toHaveBeenCalledOnce());
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
    });

    it('Safari 环境下安装隔离世界 SPA 路由观察器，无主世界桥也能感知路由切换', async () => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never, {
            browser: 'safari',
            manifestVersion: 2,
            supportsSidePanel: false,
            supportsOffscreen: false,
            supportsDnr: true,
            supportsDynamicContentScripts: false,
            supportsWebSpeech: true,
            supportsGoogleDriveSync: false,
            supportsChromeBuiltInTranslator: false,
        } as never);
        ready();
        await starting;
        Object.assign(page, {location: {href: 'https://example.com/safari-spa'}});
        page.dispatchEvent(new Event('popstate'));
        expect(mocks.resetRouteState).toHaveBeenCalledOnce();
    });

    it('空闲页面在扩展失效后经事件核查主动清理，零常驻定时器且不再次挂载', async () => {
        vi.useFakeTimers();
        try {
            const unsubscribe = vi.fn();
            mocks.subscribeConfig.mockReturnValue(unsubscribe);
            const {startContentApp} = await import('@/src/app/content/runtime');
            const starting = startContentApp(context as never); ready(); await starting;
            expect(vi.getTimerCount()).toBe(0);
            context.isInvalid = true;
            vi.stubGlobal('browser', {});
            transition(page, 'focus');
            expect(mocks.removeStyles).toHaveBeenCalledOnce();
            expect(mocks.restoreOriginal).toHaveBeenCalledOnce();
            expect(unsubscribe).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
            transition(page, 'pageshow', true);
            expect(mocks.installPageStyles).toHaveBeenCalledOnce();
        } finally { vi.useRealTimers(); }
    });

    it.each(['text/xml', 'application/xml', 'application/rss+xml', 'image/svg+xml'])('%s 文档不等待配置，也不挂载页面功能或桥', async contentType => {
        Object.assign(document, {contentType});
        const registerInvalidation = vi.fn();
        context.onInvalidated = registerInvalidation;
        const {startContentApp} = await import('@/src/app/content/runtime');
        await startContentApp(context as never);
        expect(mocks.installPageStyles).not.toHaveBeenCalled();
        expect(mocks.setBridges).not.toHaveBeenCalled();
        expect(mocks.addRuntimeListener).not.toHaveBeenCalled();
        expect(mocks.subscribeConfig).not.toHaveBeenCalled();
        expect(registerInvalidation).not.toHaveBeenCalled();
    });

    it('XHTML 文档仍可启动网页功能', async () => {
        Object.assign(document, {contentType: 'application/xhtml+xml'});
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
    });

    it('纯文本页面保留现有的网页功能入口', async () => {
        Object.assign(document, {contentType: 'text/plain'});
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
    });

    it('启动前已经失效的扩展上下文不注册页面生命周期', async () => {
        context.isInvalid = true;
        const registerInvalidation = vi.fn();
        context.onInvalidated = registerInvalidation;
        const {startContentApp} = await import('@/src/app/content/runtime');
        ready();

        await startContentApp(context as never);

        expect(registerInvalidation).not.toHaveBeenCalled();
        expect(mocks.addRuntimeListener).not.toHaveBeenCalled();
        expect(mocks.installPageStyles).not.toHaveBeenCalled();
    });

    it('扩展重载移除 runtime 后仍完成监听、页面样式与配置订阅清理', async () => {
        const unsubscribe = vi.fn();
        mocks.subscribeConfig.mockReturnValue(unsubscribe);
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        const listener = mocks.addRuntimeListener.mock.calls[0][0];
        vi.stubGlobal('browser', {});

        expect(() => invalidated()).not.toThrow();

        expect(mocks.removeRuntimeListener).toHaveBeenCalledWith(listener);
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
        expect(mocks.restoreOriginal).toHaveBeenCalledOnce();
        expect(unsubscribe).toHaveBeenCalledOnce();
        invalidated();
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
    });

    it('失效消息端口拒绝注销时仍清理页面功能和配置订阅', async () => {
        const unsubscribe = vi.fn();
        mocks.subscribeConfig.mockReturnValue(unsubscribe);
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        mocks.removeRuntimeListener.mockImplementationOnce(() => { throw new Error('Extension context invalidated.'); });

        expect(() => invalidated()).not.toThrow();

        expect(mocks.removeStyles).toHaveBeenCalledOnce();
        expect(mocks.restoreOriginal).toHaveBeenCalledOnce();
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('材料、写作和分享卡片遵循同一启停和 BFCache 恢复生命周期', async () => {
        Object.assign(page, {location: {href: 'https://github.com/FluentRead/FluentRead/issues/1'}});
        mocks.config.writing.enabled = true;
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.mountWriting).toHaveBeenCalledOnce();
        expect(mocks.mountShareCard).toHaveBeenCalledOnce();
        expect(mocks.mountMaterial).toHaveBeenCalledWith(document, expect.any(AbortSignal), expect.any(Function));
        const firstSignal = mocks.mountMaterial.mock.calls[0][1] as AbortSignal;
        transition(page, 'pagehide', true);
        expect(firstSignal.aborted).toBe(true); expect(mocks.unmountMaterial).toHaveBeenCalledOnce();
        expect(mocks.writingMounted).toBe(false);
        expect(mocks.shareCardMounted).toBe(false);
        transition(page, 'pageshow', true);
        await vi.waitFor(() => expect(mocks.mountWriting).toHaveBeenCalledTimes(2));
        expect(mocks.mountShareCard).toHaveBeenCalledTimes(2);
        expect(mocks.mountMaterial).toHaveBeenCalledTimes(2);
        invalidated();
        expect(mocks.unmountMaterial).toHaveBeenCalledTimes(2);
        expect(mocks.writingMounted).toBe(false);
        expect(mocks.shareCardMounted).toBe(false);
    });

    it.each(['pagehide', 'invalidate', 'invalid-flag'] as const)('配置读取期间 %s 后不允许迟到初始化挂载', async reason => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never);
        if (reason === 'pagehide') transition(page, 'pagehide');
        else { context.isInvalid = true; if (reason === 'invalidate') invalidated(); }
        ready();
        await starting;
        transition(page, 'pageshow', true);
        expect(mocks.ensureLanguageBundle).not.toHaveBeenCalled();
        expect(mocks.installPageStyles).not.toHaveBeenCalled();
        expect(mocks.mountInput).not.toHaveBeenCalled();
        expect(mocks.addRuntimeListener).not.toHaveBeenCalled();
        expect(mocks.subscribeConfig).not.toHaveBeenCalled();
    });

    it('空闲页面零界面语言包加载；仅在悬浮球或即时 UI 启用时按需等待语言包再挂载', async () => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const idleStart = startContentApp(context as never);
        ready();
        await idleStart;
        expect(mocks.ensureLanguageBundle).not.toHaveBeenCalled();
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
        expect(mocks.subscribeConfig).toHaveBeenCalledOnce();
        invalidated();

        vi.resetModules();
        mocks.ensureLanguageBundle.mockClear();
        mocks.installPageStyles.mockClear();
        mocks.subscribeConfig.mockClear();
        mocks.config.disableFloatingBall = false;
        let bundleReady!: (loaded: boolean) => void;
        mocks.languageBundleWait = new Promise(resolve => { bundleReady = resolve; });
        let ready2!: () => void;
        mocks.configReady = new Promise<void>(resolve => { ready2 = resolve; });
        const ctx2 = {isInvalid: false, onInvalidated: (cb: () => void) => { invalidated = cb; }};
        const {startContentApp: start2} = await import('@/src/app/content/runtime');
        const starting = start2(ctx2 as never);
        expect(mocks.ensureLanguageBundle).not.toHaveBeenCalled();
        ready2();
        await vi.waitFor(() => expect(mocks.ensureLanguageBundle).toHaveBeenCalledOnce());
        expect(mocks.installPageStyles).toHaveBeenCalledWith(ctx2, {lazy: true});
        bundleReady(true);
        await starting;
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
        expect(mocks.subscribeConfig).toHaveBeenCalledOnce();
        mocks.config.disableFloatingBall = true;
    });

    it.each(['pagehide', 'invalidate'] as const)('语言包已开始等待时 %s，迟到资源仍不能重新挂载页面', async reason => {
        mocks.config.disableFloatingBall = false;
        let bundleReady!: (loaded: boolean) => void;
        mocks.languageBundleWait = new Promise(resolve => { bundleReady = resolve; });
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never);
        ready();
        await vi.waitFor(() => expect(mocks.ensureLanguageBundle).toHaveBeenCalledOnce());
        expect(mocks.installPageStyles).toHaveBeenCalledWith(context, {lazy: true});
        if (reason === 'pagehide') transition(page, 'pagehide');
        else { context.isInvalid = true; invalidated(); }
        bundleReady(true);
        await starting;
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
        mocks.config.disableFloatingBall = true;
    });

    it('配置读取期间进往返缓存，配置就绪后继续保持暂停直到真实恢复', async () => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never);
        transition(page, 'pagehide', true);
        ready();
        await starting;
        expect(mocks.ensureLanguageBundle).not.toHaveBeenCalled();
        expect(mocks.installPageStyles).not.toHaveBeenCalled();
        const state = mocks.createMessageHandler.mock.calls[0][1];
        expect(state.isPageSuspended()).toBe(true);
        transition(page, 'pageshow', true, false);
        expect(mocks.installPageStyles).not.toHaveBeenCalled();
        transition(page, 'pageshow', true);
        await vi.waitFor(() => expect(mocks.installPageStyles).toHaveBeenCalledOnce());
        expect(state.isPageSuspended()).toBe(false);
        expect(mocks.mountInput).not.toHaveBeenCalled();
        invalidated();
        transition(page, 'pageshow', true);
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
    });

    it('仅在受支持的邮箱或嵌入顶层页按需加载子帧桥接，并在加载前后转发全文切换调用', async () => {
        const qqMod = await import('@/src/app/content/qqMailFrameRuntime');
        const embeddedMod = await import('@/src/app/content/embeddedFrameRuntime');
        const quickMod = await import('@/src/app/content/quickTranslationRuntime');
        const qqToggle = vi.fn();
        const neteaseToggle = vi.fn();
        vi.mocked(qqMod.installQqMailTopFrameBridge).mockReturnValue(qqToggle);
        vi.mocked(qqMod.installNeteaseMailTopFrameBridge).mockReturnValue(neteaseToggle);
        vi.mocked(embeddedMod.installEmbeddedTopFrameBridge).mockClear();

        // 1) QQ Mail top page lazily loads qqMailFrameRuntime and forwards toggle both pre- and post-load
        window.location.href = 'https://mail.qq.com/cgi-bin/frame_html?sid=test';
        const {startContentApp} = await import('@/src/app/content/runtime');
        const startingQq = startContentApp(context as never);
        ready();
        await startingQq;
        const quickCall = vi.mocked(quickMod.mountConfiguredQuickTranslation).mock.calls.at(-1);
        const forwardedToggle = quickCall?.[5] as ((inv?: unknown) => void) | undefined;
        expect(typeof forwardedToggle).toBe('function');
        forwardedToggle!({scope: 'content'});
        await vi.waitFor(() => expect(qqMod.installQqMailTopFrameBridge).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(qqToggle).toHaveBeenCalledWith({scope: 'content'}));
        // Read font callback works cleanly
        const readFont = vi.mocked(qqMod.installQqMailTopFrameBridge).mock.calls[0]?.[2];
        expect(readFont?.()).toBe(false);
        forwardedToggle!({scope: 'all'});
        expect(qqToggle).toHaveBeenCalledWith({scope: 'all'});
        invalidated();

        // 2) NetEase Mail top page lazily loads installNeteaseMailTopFrameBridge
        vi.mocked(qqMod.installNeteaseMailTopFrameBridge).mockClear();
        let ready2!: () => void;
        mocks.configReady = new Promise<void>(resolve => { ready2 = resolve; });
        window.location.href = 'https://mail.163.com/js6/main.jsp?sid=test';
        let inv2: (() => void) | undefined;
        const startingNe = startContentApp({isInvalid: false, onInvalidated: (cb: () => void) => { inv2 = cb; }} as never);
        ready2();
        await startingNe;
        await vi.waitFor(() => expect(qqMod.installNeteaseMailTopFrameBridge).toHaveBeenCalledOnce());
        inv2?.();

        // 3) Hugging Face top page lazily loads embeddedFrameRuntime
        let ready3!: () => void;
        mocks.configReady = new Promise<void>(resolve => { ready3 = resolve; });
        window.location.href = 'https://huggingface.co/spaces/org/demo';
        Object.defineProperty(page, 'top', {configurable: true, value: page});
        let inv3: (() => void) | undefined;
        const startingHf = startContentApp({isInvalid: false, onInvalidated: (cb: () => void) => { inv3 = cb; }} as never);
        ready3();
        await startingHf;
        await vi.waitFor(() => expect(embeddedMod.installEmbeddedTopFrameBridge).toHaveBeenCalledOnce());
        const readEmbeddedFont = vi.mocked(embeddedMod.installEmbeddedTopFrameBridge).mock.calls[0]?.[2];
        expect(readEmbeddedFont?.()).toBe(false);
        inv3?.();
    });

    it('取消离开以及伪造离开都保留功能；暂停时配置回声不能写入高亮属性', async () => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never);
        transition(page, 'beforeunload');
        transition(page, 'pagehide', false, false);
        ready();
        await starting;
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
        transition(page, 'pagehide', true);
        const onConfig = mocks.subscribeConfig.mock.calls[0][0];
        onConfig(mocks.config);
        expect(mocks.syncHighlight).toHaveBeenLastCalledWith(document, false, undefined, undefined);
        expect(mocks.removeStyles).toHaveBeenCalledOnce();
        expect(mocks.installPageStyles).toHaveBeenCalledOnce();
    });

    it('站点禁用时其他设置变更不能重新给宿主页面添加高亮属性', async () => {
        mocks.config.disabledExtensionDomains = ['example.com'];
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never);
        ready();
        await starting;
        mocks.subscribeConfig.mock.calls[0][0](mocks.config);
        expect(mocks.syncHighlight).toHaveBeenLastCalledWith(document, false, undefined, undefined);
        expect(mocks.installPageStyles).not.toHaveBeenCalled();
    });

    it('未禁用站点冷启动不发送空闲 siteExtensionDisabledState IPC，仅在禁用或恢复转换时广播', async () => {
        const sendMessage = (globalThis as any).browser.runtime.sendMessage as ReturnType<typeof vi.fn>;
        sendMessage.mockClear();
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never);
        ready();
        await starting;
        expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({type: 'siteExtensionDisabledState'}));

        const onConfig = mocks.subscribeConfig.mock.calls[0][0];
        // false -> true: sends disabled=true
        mocks.config.disabledExtensionDomains = ['example.com'];
        onConfig(mocks.config);
        expect(sendMessage).toHaveBeenCalledWith({type: 'siteExtensionDisabledState', isDisabled: true});

        // true -> false: sends disabled=false
        sendMessage.mockClear();
        mocks.config.disabledExtensionDomains = [];
        onConfig(mocks.config);
        expect(sendMessage).toHaveBeenCalledWith({type: 'siteExtensionDisabledState', isDisabled: false});

        // redundant false -> false: no IPC
        sendMessage.mockClear();
        onConfig(mocks.config);
        expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({type: 'siteExtensionDisabledState'}));

        // sync throw on sendMessage is swallowed safely
        sendMessage.mockImplementationOnce(() => {throw new Error('extension context invalidated');});
        mocks.config.disabledExtensionDomains = ['example.com'];
        expect(() => onConfig(mocks.config)).not.toThrow();
        invalidated();
    });

    it('默认关闭的输入框和段落复制功能按配置变化增删监听器', async () => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never);
        ready();
        await starting;

        expect(mocks.mountInput).not.toHaveBeenCalled();
        expect(mocks.mountParagraphCopyContentFeature).not.toHaveBeenCalled();

        const onConfig = mocks.subscribeConfig.mock.calls[0][0];
        mocks.config.inputBoxTranslationTrigger = 'ctrl_enter';
        mocks.config.paragraphCopyEnabled = true;
        onConfig(mocks.config);
        expect(mocks.mountInput).toHaveBeenCalledOnce();
        expect(mocks.mountParagraphCopyContentFeature).toHaveBeenCalledOnce();

        mocks.config.inputBoxTranslationTrigger = 'disabled';
        mocks.config.paragraphCopyEnabled = false;
        onConfig(mocks.config);
        expect(mocks.invalidateInput).toHaveBeenCalled();

        invalidated();
    });

    it('B 站视频页默认不懒加载视频字幕，在设置中开启后即时挂载并支持关闭卸载', async () => {
        Object.assign(page, {location: {href: 'https://www.bilibili.com/video/BV1xx411c7mD/', hostname: 'www.bilibili.com', pathname: '/video/BV1xx411c7mD/'}});
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.mountVideoSubtitle).not.toHaveBeenCalled();

        const onConfig = mocks.subscribeConfig.mock.calls[0][0];
        mocks.config.videoBilibiliEnabled = true;
        onConfig(mocks.config);
        await vi.waitFor(() => expect(mocks.mountVideoSubtitle).toHaveBeenCalledOnce());
        expect(mocks.unmountVideoSubtitle).not.toHaveBeenCalled();

        mocks.config.videoBilibiliEnabled = false;
        onConfig(mocks.config);
        expect(mocks.unmountVideoSubtitle).toHaveBeenCalledOnce();
        invalidated();
    });

    it('再次遇见独立开关遵循配置、页面暂停恢复和失效取消', async () => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never); ready(); await starting;
        expect(mocks.mountReencounter).not.toHaveBeenCalled();
        const onConfig = mocks.subscribeConfig.mock.calls[0][0];
        mocks.config.vocabularyReencounterEnabled = true;
        onConfig(mocks.config);
        await vi.waitFor(() => expect(mocks.mountReencounter).toHaveBeenCalledOnce());
        const signal = mocks.mountReencounter.mock.calls[0][1] as AbortSignal;
        transition(page, 'pagehide', true);
        expect(signal.aborted).toBe(true);
        transition(page, 'pageshow', true);
        await vi.waitFor(() => expect(mocks.mountReencounter).toHaveBeenCalledTimes(2));
        const unmounts = mocks.unmountReencounter.mock.calls.length;
        mocks.config.vocabularyReencounterEnabled = false;
        onConfig(mocks.config);
        expect(mocks.unmountReencounter).toHaveBeenCalledTimes(unmounts + 1);
        invalidated();
        expect((mocks.mountReencounter.mock.calls[1][1] as AbortSignal).aborted).toBe(true);
        expect(mocks.mountReencounter).toHaveBeenCalledTimes(2);
    });

    it('mounts enabled public feature entries once, reconciles disabled tools, and preserves independent features after a failed mount', async () => {
        const features = await import('@/src/app/content/features');
        const {resolveBrowserCapabilities} = await import('@/src/platform/browser/capabilities');
        const hosts = new Set<string>();Object.assign(document, {getElementById: (id: string) => hosts.has(id) ? {} : null});
        const rows = [
            [features.mountFloatingBall, features.unmountFloatingBall, 'fluent-read-floating-ball-container'],
            [features.mountSelectionTranslator, features.unmountSelectionTranslator, 'fluent-read-selection-translator-container'],
        ] as const;
        for (const [mount, unmount, id] of rows) {vi.mocked(mount).mockImplementation((() => {hosts.add(id);}) as never);vi.mocked(unmount).mockImplementation(() => {hosts.delete(id);});}
        let progressMounted = false;vi.mocked(features.mountTranslationProgressPanel).mockImplementation((() => {progressMounted = true;}) as never);
        vi.mocked(features.unmountTranslationProgressPanel).mockImplementation(() => {progressMounted = false;});vi.mocked(features.isTranslationProgressPanelMounted).mockImplementation(() => progressMounted);
        let areaMounted = false;vi.mocked(features.mountAreaTranslator).mockImplementation((() => {areaMounted = true;}) as never);
        vi.mocked(features.unmountAreaTranslator).mockImplementation(() => {areaMounted = false;});vi.mocked(features.isAreaTranslatorMounted).mockImplementation(() => areaMounted);
        let imageMounted = false;vi.mocked(features.mountImageTranslator).mockImplementation((() => {imageMounted = true;}) as never);
        vi.mocked(features.unmountImageTranslator).mockImplementation(() => {imageMounted = false;});vi.mocked(features.isImageTranslatorMounted).mockImplementation(() => imageMounted);
        vi.mocked(features.isImageTranslatorNeeded).mockReturnValue(true);vi.mocked(features.isMangaReaderPage).mockReturnValue(true);
        Object.assign(mocks.config, {disableFloatingBall: false, disableSelectionTranslator: false, selectionClickSelectEnabled: true, disableImageTranslator: false, selectionAreaEnabled: true, translationProgressPanelEnabled: true, imageTranslationMangaEnabled: true});
        mocks.fullPageActive = true;
        const failure = new Error('Selection surface temporarily unavailable');vi.mocked(features.mountSelectionTranslator).mockImplementationOnce(() => {throw failure;});
        const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
        const {startContentApp} = await import('@/src/app/content/runtime');const starting = startContentApp(context as never, resolveBrowserCapabilities({browser: 'chrome', manifestVersion: 3}));ready();await starting;
        expect(diagnostic).toHaveBeenCalledWith('[FluentRead] 内容功能 selection-translator mount 失败:', failure);
        expect(features.mountFloatingBall).toHaveBeenCalledOnce();expect(features.mountAreaTranslator).toHaveBeenCalledOnce();expect(features.mountImageTranslator).toHaveBeenCalledOnce();expect(features.mountMangaEntry).toHaveBeenCalledWith(context, {startAreaTranslation: features.startAreaTranslationFromContextMenu, onPeekOriginal: features.setMangaPeekOriginal});expect(features.mountTranslationProgressPanel).toHaveBeenCalledOnce();
        mocks.subscribeConfig.mock.calls[0][0](mocks.config);await vi.waitFor(() => expect(hosts.has('fluent-read-selection-translator-container')).toBe(true));
        expect(features.mountFloatingBall).toHaveBeenCalledOnce();expect(features.mountImageTranslator).toHaveBeenCalledOnce();
        Object.assign(mocks.config, {disableFloatingBall: true, disableSelectionTranslator: true, selectionClickSelectEnabled: false, selectionAreaEnabled: false, translationProgressPanelEnabled: false, imageTranslationMangaEnabled: false});
        mocks.fullPageActive = false;
        vi.mocked(features.isImageTranslatorNeeded).mockReturnValue(false);mocks.subscribeConfig.mock.calls[0][0](mocks.config);
        for (const [, unmount] of rows) expect(unmount).toHaveBeenCalled();expect(features.unmountAreaTranslator).toHaveBeenCalledOnce();expect(features.unmountImageTranslator).toHaveBeenCalledOnce();expect(features.unmountMangaEntry).toHaveBeenCalledOnce();expect(features.unmountTranslationProgressPanel).not.toHaveBeenCalled();expect(progressMounted).toBe(true);expect(hosts.size).toBe(0);
        invalidated();expect(features.unmountTranslationProgressPanel).toHaveBeenCalledOnce();expect(progressMounted).toBe(false);diagnostic.mockRestore();
    });
    it('keeps image, manga and area feature entry points disabled for a browser without their capabilities', async () => {
        const features = await import('@/src/app/content/features');const {resolveBrowserCapabilities} = await import('@/src/platform/browser/capabilities');
        Object.assign(mocks.config, {selectionAreaEnabled: true, imageTranslationMangaEnabled: true});vi.mocked(features.isImageTranslatorNeeded).mockReturnValue(true);vi.mocked(features.isMangaReaderPage).mockReturnValue(true);
        const {startContentApp} = await import('@/src/app/content/runtime');const starting = startContentApp(context as never, resolveBrowserCapabilities({browser: 'thunderbird', manifestVersion: 2}));ready();await starting;
        expect(features.mountAreaTranslator).not.toHaveBeenCalled();expect(features.mountImageTranslator).not.toHaveBeenCalled();expect(features.mountMangaEntry).not.toHaveBeenCalled();expect(mocks.mountShareCard).toHaveBeenCalledOnce();
        invalidated();
    });

    it('宿主伪造相同 URL 的路由通知不能反复失效正在执行的翻译', async () => {
        const {startContentApp} = await import('@/src/app/content/runtime');
        const starting = startContentApp(context as never);
        ready();
        await starting;
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(mocks.resetRouteState).not.toHaveBeenCalled();
        window.location.href = 'https://example.com/next-article';
        document.dispatchEvent(new Event('fluentread-route-change'));
        document.dispatchEvent(new Event('fluentread-route-change'));
        expect(mocks.resetRouteState).toHaveBeenCalledOnce();
    });

    it('SPA 路由切换按路由周期重协调论文阅读入口，并在切换离开或停用时中止旧路由子信号', async () => {
        const paperMod = await import('@/src/app/content/paperReading');
        const mountSpy = vi.spyOn(paperMod, 'mountPaperReading').mockImplementation(() => undefined);
        try {
            window.location.href = 'https://huggingface.co/papers';
            const {startContentApp} = await import('@/src/app/content/runtime');
            const starting = startContentApp(context as never);
            ready();
            await starting;
            expect(mountSpy).toHaveBeenCalledTimes(1);
            expect(mountSpy.mock.calls[0]![1]).toBe('https://huggingface.co/papers');
            const firstRouteSignal = mountSpy.mock.calls[0]![2] as AbortSignal;
            expect(firstRouteSignal.aborted).toBe(false);

            // SPA 导航到第一篇论文：旧路由子信号中止，新路由获得独立 AbortSignal。
            window.location.href = 'https://huggingface.co/papers/1706.03762';
            document.dispatchEvent(new Event('fluentread-route-change'));
            expect(firstRouteSignal.aborted).toBe(true);
            expect(mountSpy).toHaveBeenCalledTimes(2);
            expect(mountSpy.mock.calls[1]![1]).toBe('https://huggingface.co/papers/1706.03762');
            const secondRouteSignal = mountSpy.mock.calls[1]![2] as AbortSignal;
            expect(secondRouteSignal.aborted).toBe(false);
            expect(secondRouteSignal).not.toBe(firstRouteSignal);

            // 切换到另一篇论文再离开到非论文页，路由信号逐轮清理；停用站点时不重挂。
            window.location.href = 'https://huggingface.co/papers/2401.00001';
            document.dispatchEvent(new Event('fluentread-route-change'));
            expect(secondRouteSignal.aborted).toBe(true);
            expect(mountSpy).toHaveBeenCalledTimes(3);
            const thirdRouteSignal = mountSpy.mock.calls[2]![2] as AbortSignal;
            expect(thirdRouteSignal.aborted).toBe(false);

            mocks.config.disabledExtensionDomains = ['huggingface.co'];
            mocks.subscribeConfig.mock.calls[0][0](mocks.config);
            expect(thirdRouteSignal.aborted).toBe(true);

            // 停用状态下发生路由切换不会重挂 paperReading。
            window.location.href = 'https://huggingface.co/papers/9999.00001';
            document.dispatchEvent(new Event('fluentread-route-change'));
            expect(mountSpy).toHaveBeenCalledTimes(3);
        } finally {
            mountSpy.mockRestore();
        }
    });
});

/** 浏览器缺失端口只提供 DOM/CSS Highlight/Shadow UI 语义；入口、消息、输入、悬浮和高亮控制器均运行生产实现。 */
describe('content composition root 的真实页面入口联动', () => {
    let dispose = () => {};
    let page: Window;
    let doc: Document;
    let frames: Map<number, FrameRequestCallback>;
    let paints: Map<string, Set<Range>>;
    let send: ReturnType<typeof vi.fn>;
    let listener: (message: unknown, sender: unknown, reply: (response: any) => void) => boolean;
    const settle = async () => {
        for (let i = 0; i < 80; i++) {
            const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(0));
            await Promise.resolve();
        }
    };
    const message = async (payload: Record<string, unknown>) => {
        let response: any;
        expect(listener(payload, {id: 'composition-extension'}, value => {response = value;})).toBe(true);
        await settle();
        return response;
    };
    const key = (target: EventTarget, type: string, fields: Record<string, unknown>) => {
        const event = new (page as unknown as {Event: typeof Event}).Event(type, {bubbles: true, cancelable: true});
        Object.assign(event, {key: '', code: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, repeat: false, ...fields});
        Object.defineProperty(event, 'isTrusted', {value: true});
        target.dispatchEvent(event);
        return event;
    };
    beforeEach(async () => {
        vi.resetModules(); vi.clearAllMocks(); vi.useFakeTimers(); mocks.realComposition = true;
        mocks.languageBundleWait = undefined;
        Object.assign(mocks.config, new Config());
        Object.assign(mocks.config, {on: true, autoTranslate: false, alwaysTranslateDomains: [], disabledExtensionDomains: [],
            disableFloatingBall: true, disableSelectionTranslator: true, disableImageTranslator: true, selectionAreaEnabled: false,
            imageTranslationMangaEnabled: false, translationProgressPanelEnabled: false, paragraphCopyEnabled: false,
            vocabularyReencounterEnabled: false, inputBoxTranslationTrigger: 'ctrl_enter', inputBoxTranslationTarget: 'zh',
            hotkey: 'Alt', mouseHoverTranslationDelay: 0, animations: false,
            informationHighlight: {enabled: false, mode: 'keywords', hotkeyEnabled: true, hotkey: 'Alt+H', style: 'background', density: 'high', color: 'rose', intensity: 'standard'}});
        mocks.config.writing.enabled = false; mocks.configReady = Promise.resolve(); mocks.shareCardMounted = false;
        mocks.installPageStyles.mockReturnValue(mocks.removeStyles); mocks.subscribeConfig.mockReturnValue(vi.fn());
        mocks.mountMaterial.mockReturnValue(mocks.unmountMaterial);
        const parsed = parseHTML('<html><head></head><body><article><p>The extraordinary algorithm preserves original paragraphs and inline links.</p></article><textarea>Hello world</textarea></body></html>');
        doc = parsed.document as unknown as Document;
        frames = new Map(); paints = new Map(); let frameId = 0;
        const href = {href: 'https://example.com/article'};
        const Observer = class {observe() {} disconnect() {}};
        page = new Proxy(parsed.window, {get(target, prop) {
            if (prop === 'location') return href;
            if (prop === 'CSS') return {highlights: paints};
            if (prop === 'Highlight') return Set;
            if (prop === 'MutationObserver') return Observer;
            if (prop === 'innerWidth') return 1000;
            if (prop === 'innerHeight') return 600;
            if (prop === 'getComputedStyle') return (element: HTMLElement) => ({display: element.style.display || 'block', visibility: 'visible', color: 'rgb(0,0,0)'});
            if (prop === 'requestAnimationFrame') return (callback: FrameRequestCallback) => {frames.set(++frameId, callback); return frameId;};
            if (prop === 'cancelAnimationFrame') return (id: number) => frames.delete(id);
            return Reflect.get(target, prop);
        }}) as unknown as Window;
        Object.defineProperty(doc, 'defaultView', {value: page});
        Object.defineProperty(doc, 'readyState', {value: 'complete'});
        Object.defineProperty(doc, 'contentType', {value: 'text/html'});
        Object.defineProperty(doc, 'activeElement', {configurable: true, value: doc.querySelector('textarea')});
        // linkedom 没有布局、原生 CSS Highlight Range 或 signal 自动移除；在浏览器边界补齐这些确定性语义。
        for (const target of [doc, page]) {
            const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
            target.addEventListener = ((type: string, handler: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) => {
                const signal = typeof options === 'object' ? options.signal : undefined;
                if (signal?.aborted) return;
                if (signal) setMaxListeners(0, signal);
                add(type, handler, options);
                signal?.addEventListener('abort', () => remove(type, handler, options), {once: true});
            }) as typeof target.addEventListener;
        }
        for (const element of doc.querySelectorAll('*')) {
            element.getBoundingClientRect = () => ({left: 10, right: 400, top: 20, bottom: 50, width: 390, height: 30, x: 10, y: 20, toJSON() {return {};}});
        }
        doc.createRange = () => {
            let text: Text, start = 0, end = 0;
            return {setStart(node: Text, offset: number) {text = node; start = offset;}, setEnd(_node: Text, offset: number) {end = offset;},
                get startContainer() {return text;}, get endContainer() {return text;},
                get startOffset() {return start;}, get endOffset() {return end;},
                toString: () => text.data.slice(start, end), getBoundingClientRect: () => ({top: 20, bottom: 50}),
                getClientRects: () => [{left: start * 10, right: end * 10, top: 20, bottom: 40, width: (end - start) * 10, height: 20}]} as unknown as Range;
        };
        vi.stubGlobal('window', page); vi.stubGlobal('document', doc); vi.stubGlobal('navigator', {platform: 'Linux'});
        vi.stubGlobal('Event', parsed.window.Event); vi.stubGlobal('HTMLElement', parsed.window.HTMLElement); vi.stubGlobal('Element', parsed.window.Element);
        send = vi.fn(async (payload: any) => payload.type === 'inputBoxTranslation' ? {success: true, translatedText: '你好世界'} : {success: true});
        vi.stubGlobal('browser', {extension: {inIncognitoContext: false}, runtime: {id: 'composition-extension', sendMessage: send,
            onMessage: {addListener: mocks.addRuntimeListener, removeListener: mocks.removeRuntimeListener}}});
        mocks.createUi.mockImplementation(async (_ctx, options) => {
            const host = doc.createElement('div'), container = doc.createElement('div'); host.append(container);
            const ui = {shadowHost: host, mounted: undefined as HTMLElement | undefined,
                mount() {doc.body.append(host); ui.mounted = options.onMount(container);}, remove() {host.remove();}};
            return ui;
        });
        const {startContentApp} = await import('@/src/app/content/runtime');
        await startContentApp({isInvalid: false, onInvalidated(callback: () => void) {dispose = callback;}} as never);
        listener = mocks.addRuntimeListener.mock.calls[0][0];
    });
    afterEach(() => {dispose(); mocks.realComposition = false; mocks.triggerArbitrator = undefined; vi.useRealTimers(); vi.unstubAllGlobals();});

    it('全局字体配置更新真实样式并发通知，站点停用清除样式后重新启用恢复偏好，旧单页写入无效', async () => {
        const changed = vi.fn(); doc.addEventListener('fluentread-page-translation-font-changed', changed);
        const state = await message({type: 'getPageTranslationFontState'});
        expect(state).toMatchObject({status: 'success', browserDefault: false, pageUrl: 'https://example.com/article'});
        mocks.config.browserDefaultTranslationFont = true;
        mocks.subscribeConfig.mock.calls[0][0](mocks.config);
        expect(doc.getElementById('fluent-read-page-translation-font')?.textContent).toContain('font-family: initial');
        expect(changed).toHaveBeenCalledOnce();
        expect(await message({type: 'getPageTranslationFontState'})).toMatchObject({status: 'success', browserDefault: true});
        const obsoleteReply = vi.fn();
        expect(listener({type: 'setPageTranslationFont', browserDefault: false, documentToken: state.documentToken, pageUrl: state.pageUrl}, {id: 'composition-extension'}, obsoleteReply)).toBe(false);
        expect(obsoleteReply).not.toHaveBeenCalled();
        expect(mocks.config.browserDefaultTranslationFont).toBe(true);
        mocks.config.browserDefaultTranslationFont = false;
        mocks.subscribeConfig.mock.calls[0][0](mocks.config);
        expect(doc.getElementById('fluent-read-page-translation-font')).toBeNull();
        expect(await message({type: 'getPageTranslationFontState'})).toMatchObject({status: 'success', browserDefault: false});
        mocks.config.browserDefaultTranslationFont = true;
        mocks.subscribeConfig.mock.calls[0][0](mocks.config);
        expect(await message({type: 'updateSiteExtensionDisabled', isDisabled: true})).toEqual({status: 'success'});
        expect(doc.getElementById('fluent-read-page-translation-font')).toBeNull(); expect(changed).toHaveBeenCalledTimes(4);
        expect(mocks.config.browserDefaultTranslationFont).toBe(true);
        expect(await message({type: 'toggleFloatingBall', isEnabled: true})).toEqual({status: 'disabled'});
        expect(await message({type: 'getPageTranslationFontState'})).toEqual({status: 'disabled'});
        expect(await message({type: 'updateSiteExtensionDisabled', isDisabled: false})).toEqual({status: 'success'});
        expect(doc.getElementById('fluent-read-page-translation-font')?.textContent).toContain('font-family: initial');
        expect(mocks.config.browserDefaultTranslationFont).toBe(true);
        expect(changed).toHaveBeenCalledTimes(5);
    });

    it('真实输入按键发起翻译，配置切换取消旧响应且新目标能写回，停用后不能再发送', async () => {
        const textarea = doc.querySelector('textarea')!;
        let complete!: (response: unknown) => void;
        send.mockImplementation(async (payload: any) => payload.type === 'inputBoxTranslation'
            ? new Promise(resolve => {complete = resolve;}) : {success: true});
        const consumed = key(textarea, 'keydown', {key: 'Enter', code: 'Enter', ctrlKey: true}); await settle();
        const requests = () => send.mock.calls.map(([payload]) => payload).filter(payload => payload.type === 'inputBoxTranslation');
        expect(consumed.defaultPrevented).toBe(true); expect(requests()).toHaveLength(1); expect(requests()[0]).toMatchObject({text: 'Hello world', targetLang: 'zh'});
        Object.assign(mocks.config, {inputBoxTranslationTarget: 'ja'});
        mocks.subscribeConfig.mock.calls[0][0](mocks.config);
        expect(send).toHaveBeenCalledWith(expect.objectContaining({type: 'fluentReadTranslationCancel', clientRequestId: requests()[0].clientRequestId}));
        complete({success: true, translatedText: '迟到译文'}); await settle(); expect(textarea.value).toBe('Hello world');
        key(textarea, 'keydown', {key: 'Enter', code: 'Enter', ctrlKey: true}); await settle();
        expect(requests()).toHaveLength(2); expect(requests()[1]).toMatchObject({targetLang: 'ja'});
        complete({success: true, translatedText: 'こんにちは'}); await settle(); expect(textarea.value).toBe('こんにちは');
        await message({type: 'updateSiteExtensionDisabled', isDisabled: true});
        key(textarea, 'keydown', {key: 'Enter', code: 'Enter', ctrlKey: true}); await settle(); expect(requests()).toHaveLength(2);
    });

    it('真实悬浮与高亮快捷键使用当前页面许可，纯本地即时高亮无需后台评分消息，停用后完整清理', async () => {
        Object.defineProperty(doc, 'activeElement', {configurable: true, value: doc.body});
        const features = await import('@/src/app/content/features');
        key(doc.body, 'mouseover', {clientX: 30, clientY: 40});
        key(page, 'keydown', {key: 'Alt', code: 'AltLeft', altKey: true});
        key(page, 'keyup', {key: 'Alt', code: 'AltLeft'});
        expect(features.handleTranslation).toHaveBeenCalledWith(30, 40, {inputSource: 'mouse-shortcut'});
        const event = key(doc.body, 'keydown', {key: 'h', code: 'KeyH', altKey: true}); expect(event.defaultPrevented).toBe(true);
        await vi.advanceTimersByTimeAsync(0); await settle(); await vi.advanceTimersByTimeAsync(180); await settle();
        await vi.waitFor(async () => {
            expect(await message({type: 'GET_INFORMATION_HIGHLIGHT_STATE'})).toMatchObject({success: true, state: {enabled: true, processedParagraphs: 1}});
        });
        expect(send.mock.calls.some(([payload]) => payload.type === 'SCORE_INFORMATION_HIGHLIGHT')).toBe(false);
        const stateReply = await message({type: 'GET_INFORMATION_HIGHLIGHT_STATE'});
        expect(stateReply).toMatchObject({success: true, state: {enabled: true, processedParagraphs: 1}});
        expect(stateReply.state.highlightedSpans).toBeGreaterThan(0);
        await message({type: 'updateSiteExtensionDisabled', isDisabled: true}); expect([...paints.values()].flatMap(paint => [...paint])).toHaveLength(0);
        expect(key(doc.body, 'keydown', {key: 'h', code: 'KeyH', altKey: true}).defaultPrevented).toBe(false);
        key(page, 'keydown', {key: 'Alt', code: 'AltLeft', altKey: true}); key(page, 'keyup', {key: 'Alt', code: 'AltLeft'});
        vi.advanceTimersByTime(180); await settle();
        expect(features.handleTranslation).toHaveBeenCalledOnce();
        expect(await message({type: 'SET_INFORMATION_HIGHLIGHT_ENABLED', enabled: true})).toMatchObject({success: false, error: 'INFORMATION_HIGHLIGHT_PAGE_DISABLED'});
    });

    it('聚焦输入框时悬停无关段落仍可触发翻译，直接悬停输入框或开放 ShadowRoot 内输入框则拦截', async () => {
        const {createTriggerArbitrator} = await import('@/src/app/content/triggerArbitration');
        const {startContentApp} = await import('@/src/app/content/runtime');
        const features = await import('@/src/app/content/features');
        dispose();
        mocks.triggerArbitrator = createTriggerArbitrator({cooldownMs: 0});
        await startContentApp({isInvalid: false, onInvalidated(callback: () => void) {dispose = callback;}} as never);
        listener = mocks.addRuntimeListener.mock.calls.at(-1)![0];
        vi.mocked(features.handleTranslation).mockClear();
        const input = doc.createElement('input');
        input.type = 'text';
        const paragraph = doc.createElement('p');
        paragraph.textContent = 'Hello hover';
        const shadowHost = doc.createElement('div');
        const shadow = shadowHost.attachShadow({mode: 'open'});
        const shadowInput = doc.createElement('input');
        shadow.append(shadowInput);
        doc.body.append(input, paragraph, shadowHost);
        Object.defineProperty(doc, 'activeElement', {configurable: true, value: input});

        const origElementFromPoint = (doc as {elementFromPoint?: unknown}).elementFromPoint;
        const origShadowEfp = (shadow as {elementFromPoint?: unknown}).elementFromPoint;
        let hovered: Element | null = paragraph;
        const efpSpy = vi.fn(() => hovered);
        Object.defineProperty(doc, 'elementFromPoint', {configurable: true, value: efpSpy});
        Object.defineProperty(shadow, 'elementFromPoint', {configurable: true, value: vi.fn(() => shadowInput)});
        try {
            // 1) 聚焦 <input> 但悬停 <p> -> 允许触发
            key(paragraph, 'mouseover', {clientX: 10, clientY: 20});
            key(page, 'keydown', {key: 'Alt', code: 'AltLeft', altKey: true});
            key(page, 'keyup', {key: 'Alt', code: 'AltLeft'});
            expect(features.handleTranslation).toHaveBeenCalledTimes(1);

            // 2) 直接悬停 <input> -> 拦截
            hovered = input;
            key(input, 'mouseover', {clientX: 15, clientY: 25});
            key(page, 'keydown', {key: 'Alt', code: 'AltLeft', altKey: true});
            key(page, 'keyup', {key: 'Alt', code: 'AltLeft'});
            expect(vi.mocked(features.handleTranslation).mock.calls).toEqual([[10, 20, {inputSource: 'mouse-shortcut'}]]);
            expect(efpSpy).toHaveBeenCalledTimes(2);

            // 3) 开放 ShadowRoot 穿透后命中内部 <input> -> 拦截
            hovered = shadowHost;
            key(shadowHost, 'mouseover', {clientX: 25, clientY: 35});
            key(page, 'keydown', {key: 'Alt', code: 'AltLeft', altKey: true});
            key(page, 'keyup', {key: 'Alt', code: 'AltLeft'});
            expect(features.handleTranslation).toHaveBeenCalledTimes(1);

            // 4) elementFromPoint 返回自身或 null 时安全停止
            Object.defineProperty(shadow, 'elementFromPoint', {configurable: true, value: vi.fn(() => shadowHost)});
            hovered = shadowHost;
            key(shadowHost, 'mouseover', {clientX: 30, clientY: 40});
            key(page, 'keydown', {key: 'Alt', code: 'AltLeft', altKey: true});
            key(page, 'keyup', {key: 'Alt', code: 'AltLeft'});
            expect(features.handleTranslation).toHaveBeenCalledTimes(2);

            hovered = null;
            key(doc.body, 'mouseover', {clientX: 35, clientY: 45});
            key(page, 'keydown', {key: 'Alt', code: 'AltLeft', altKey: true});
            key(page, 'keyup', {key: 'Alt', code: 'AltLeft'});
            expect(features.handleTranslation).toHaveBeenCalledTimes(3);
        } finally {
            if (origElementFromPoint === undefined) Reflect.deleteProperty(doc, 'elementFromPoint');
            else Object.defineProperty(doc, 'elementFromPoint', {configurable: true, value: origElementFromPoint});
            if (origShadowEfp === undefined) Reflect.deleteProperty(shadow, 'elementFromPoint');
            else Object.defineProperty(shadow, 'elementFromPoint', {configurable: true, value: origShadowEfp});
        }
    });

    it('点击高亮词在划词翻译尚未挂载时按需挂载并翻译，划词禁用时保持静默', async () => {
        const features = await import('@/src/app/content/features');
        const translateSpy = vi.mocked(features.translateSelectionFromRange);
        const mountSpy = vi.mocked(features.mountSelectionTranslator);
        translateSpy.mockReset(); mountSpy.mockReset();
        const liveConfig = mocks.config as unknown as Config;
        liveConfig.informationHighlight = {...liveConfig.informationHighlight, enabled: true, clickToTranslate: true};
        mocks.subscribeConfig.mock.calls[0][0](mocks.config);
        await vi.waitFor(async () => {
            await vi.advanceTimersByTimeAsync(180); await settle();
            expect(await message({type: 'GET_INFORMATION_HIGHLIGHT_STATE'})).toMatchObject({success: true, state: {enabled: true, processedParagraphs: 1}});
        });

        const paragraph = doc.querySelector('p')!;
        const dispatchClick = () => {
            const event = new (page as unknown as {Event: typeof Event}).Event('click', {bubbles: true, cancelable: true});
            Object.assign(event, {button: 0, detail: 1, clientX: 50, clientY: 25, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false});
            Object.defineProperty(event, 'isTrusted', {value: true});
            Object.defineProperty(event, 'composedPath', {value: () => [paragraph]});
            doc.dispatchEvent(event);
        };

        // 1) 划词禁用时不按需挂载
        translateSpy.mockReturnValue(false);
        mocks.config.disableSelectionTranslator = true;
        dispatchClick();
        await settle();
        expect(mountSpy).not.toHaveBeenCalled();

        // 2) 划词启用但尚未挂载时：按需 mountSelectionTranslator 后再次触发 translateSelectionFromRange
        liveConfig.disableSelectionTranslator = false;
        liveConfig.selectionTranslatorMode = 'bilingual';
        translateSpy.mockReturnValueOnce(false).mockReturnValueOnce(true);
        mountSpy.mockResolvedValueOnce(undefined);
        dispatchClick();
        await settle();
        expect(mountSpy).toHaveBeenCalledOnce();
        expect(translateSpy).toHaveBeenCalledTimes(3);

        // 3) 划词已挂载时直接同步命中，不重复挂载
        translateSpy.mockReturnValueOnce(true);
        dispatchClick();
        expect(mountSpy).toHaveBeenCalledOnce();

        // 4) 划词按需挂载失败时吞掉异步拒绝而不触发未处理拒绝
        translateSpy.mockReturnValueOnce(false);
        mountSpy.mockRejectedValueOnce(new Error('mount failed'));
        dispatchClick();
        await settle();
        expect(mountSpy).toHaveBeenCalledTimes(2);
    });

    it('命令面板切换智能高亮时同步发出开启与关闭页面提示', async () => {
        const {createCommandPaletteContentFeature} = await import('@/src/app/content/commandPaletteFeature');
        const state = {enabled: false};
        const infoHighlight = {getState: () => ({...state}), setEnabled: (v: boolean) => {state.enabled = v; return {...state};}};
        let capturedPorts: any;
        const features = await import('@/src/app/content/features');
        const mountPalette = vi.mocked(features.mountCommandPalette);
        mountPalette.mockImplementationOnce((_ctx, ports) => {capturedPorts = ports;});
        const feature = createCommandPaletteContentFeature({isInvalid: false} as never, mocks.config as unknown as Config, {browser: 'chrome', areaTranslation: true} as never, infoHighlight as never);
        feature.mount({} as never);
        expect(capturedPorts.toggleSmartHighlight()).toBe(true);
        expect(state.enabled).toBe(true);
        expect(capturedPorts.toggleSmartHighlight()).toBe(true);
        expect(state.enabled).toBe(false);
    });
});
