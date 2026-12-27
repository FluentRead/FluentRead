/**
 * @file tests/perfWave2ContentBoot.test.ts
 * Wave 2B–3 两阶段零空闲内容壳、零空闲 i18n、zh-TW 惰性 legacyCodec 解码与按需动态加载综合回归与覆盖率测试。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    createCompactLegacyTextResolver,
    expandCompactUiLanguageBundle,
    expandCompactUiLanguageBundleLazy,
    type CompactUiLanguageBundle,
} from '@/src/core/i18n/remoteLanguagePacks';
import {createExtensionUiLanguageBundleFiles} from '@/scripts/i18n/extensionLanguageBundles';
import {isPaperReadingPage} from '@/src/app/content/paperReading';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('Wave 2B–3: Two-Stage Zero-Idle Content Shell static import boundaries', () => {
    it('keeps content entry barrel free of static Vue, FloatingBall.vue, WholePageTranslateBar.vue, full-page runtime, and image runtime imports', () => {
        const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');
        const features = read('src/app/content/features.ts');
        const runtime = read('src/app/content/runtime.ts');
        const fullPagePublic = read('src/features/full-page-translation/public.ts');
        const wholePageBarPublic = read('src/features/full-page-translation/ui/wholePageBarPublic.ts');
        const lazyFloatingBall = read('src/app/content/lazyFloatingBall.ts');
        const lazyImage = read('src/app/content/lazyImageTranslation.ts');

        expect(features).toContain("./lazyFloatingBall");
        expect(features).toContain("./lazyImageTranslation");
        expect(features).not.toContain("@/src/features/floating-ball/public");
        expect(features).not.toContain("@/src/features/image-translation/public");

        expect(runtime).not.toMatch(/^import\s+.*from\s+['"]\.\/qqMailFrameRuntime['"]/mu);
        expect(runtime).not.toMatch(/^import\s+.*from\s+['"]\.\/embeddedFrameRuntime['"]/mu);

        expect(fullPagePublic).not.toMatch(/^import\s+(?!type\b).*from\s+['"]\.\/content\/(?:runtime|displayMode|state|sectionTranslation|personalCorrections|browserBuiltinTranslate)['"]/mu);
        expect(wholePageBarPublic).not.toMatch(/^import\s+(?!type\b).*from\s+['"]\.\.\/content\/wholePageTranslateBar['"]/mu);
        expect(lazyFloatingBall).not.toMatch(/^import\s+(?!type\b).*from\s+['"](?:vue|@\/src\/features\/floating-ball\/public)['"]/mu);
        expect(lazyImage).not.toMatch(/^import\s+(?!type\b).*from\s+['"]@\/src\/features\/image-translation\/public['"]/mu);
    });

    it('detects paper reading pages purely from URL without DOM or i18n side effects', () => {
        expect(isPaperReadingPage('https://arxiv.org/abs/2401.12345')).toBe(true);
        expect(isPaperReadingPage('https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/')).toBe(true);
        expect(isPaperReadingPage('https://huggingface.co/papers/2401.12345')).toBe(true);
        expect(isPaperReadingPage('https://example.com/blog/post')).toBe(false);
    });
});

describe('Wave 2B–3: Lazy zh-TW compact-v1 legacyCodec expansion', () => {
    it('achieves 100% key-for-key parity with eager expansion across the full zh-TW bundle while avoiding upfront decoding', () => {
        const zhTwFile = createExtensionUiLanguageBundleFiles(process.cwd())
            .find(file => file.relativeDest === 'i18n/zh-TW.json');
        expect(zhTwFile).toBeDefined();
        const compact = JSON.parse(zhTwFile!.contents) as CompactUiLanguageBundle;
        expect(compact.legacyCodec).toBeDefined();

        const eager = expandCompactUiLanguageBundle(compact);
        const lazy = expandCompactUiLanguageBundleLazy(compact);

        expect(lazy.messages).toEqual(eager.messages);
        expect(lazy.legacyPatterns).toEqual(eager.legacyPatterns);
        expect(Object.keys(lazy.legacyText)).toEqual([]);
        expect(typeof lazy.resolveLegacyText).toBe('function');

        // Verify 100% lossless parity across every single auto + patch entry
        const allKeys = Object.keys(eager.legacyText);
        expect(allKeys.length).toBeGreaterThan(1000);
        for (const key of allKeys) {
            expect(lazy.resolveLegacyText!(key), key).toBe(eager.legacyText[key]);
        }
        expect(lazy.resolveLegacyText!('__never_present_key__')).toBeUndefined();
    });

    it('handles direct string patches, hunk patches, auto entries, and non-codec compact bundles cleanly', async () => {
        const directResolver = createCompactLegacyTextResolver({
            charMap: ['简体', '簡體'],
            phrases: [['软件', '軟體']],
            auto: ['简体软件'],
            patch: {
                直接覆盖: '直接覆蓋',
                局部软件: [0, 2, '區域'],
            },
        });
        expect(directResolver('直接覆盖')).toBe('直接覆蓋');
        expect(directResolver('局部软件')).toBe('區域軟體');
        expect(directResolver('简体软件')).toBe('簡體軟體');
        expect(directResolver('未命中')).toBeUndefined();
        const noPhraseResolver = createCompactLegacyTextResolver({
            charMap: ['简', '簡'],
            phrases: [],
            auto: ['简'],
            patch: {},
        });
        expect(noPhraseResolver('简')).toBe('簡');

        const noCodec = expandCompactUiLanguageBundleLazy({
            format: 'compact-v1',
            messages: {common: {brand: 'FluentRead'}},
            legacyText: {'确认': 'Confirm'},
            legacyPatterns: {early: [], late: []},
        });
        expect(noCodec.resolveLegacyText).toBeUndefined();
        expect(noCodec.legacyText).toEqual({'确认': 'Confirm'});

        // End-to-end integration with core i18n translateLegacyText
        vi.resetModules();
        const i18n = await import('@/src/core/i18n');
        i18n.registerUiLanguageBundle('zh-TW', {
            messages: {'common.brand': '流暢閱讀'},
            legacyText: {},
            legacyPatterns: {early: [], late: []},
            resolveLegacyText: directResolver,
        });
        expect(i18n.translateLegacyText('简体软件', 'zh-TW')).toBe('簡體軟體');
        expect(i18n.translateLegacyText('直接覆盖', 'zh-TW')).toBe('直接覆蓋');
        expect(i18n.translateLegacyText('局部软件', 'zh-TW')).toBe('區域軟體');
    });
});

describe('Wave 2B–3: Lazy FloatingBall facade zero-Vue idle behavior & lifecycle parity', () => {
    it('stays zero-Vue when disabled/disallowed, buffers pre-load listeners & popup state, and guards stale mounts', async () => {
        vi.resetModules();
        const store = {
            disableFloatingBall: true,
            floatingBallDisabledDomains: ['blocked.example'],
        };
        const modMocks = {
            isFloatingBallAllowedOnPage: vi.fn(() => true),
            isFloatingBallHiddenForPage: vi.fn(() => true),
            subscribeFloatingBallHiddenForPage: vi.fn((cb: (hidden: boolean) => void) => {
                cb(true);
                return () => undefined;
            }),
            restoreFloatingBallForPage: vi.fn(),
            setFloatingBallPopupOpen: vi.fn(),
            getFloatingBallAnchorElement: vi.fn(() => ({tagName: 'BUTTON'}) as unknown as HTMLElement),
            mountFloatingBall: vi.fn(async () => ({mounted: true})),
            unmountFloatingBall: vi.fn(),
        };
        let loadCount = 0;
        vi.doMock('@/src/services/config/store', () => ({config: store}));
        vi.doMock('@/src/features/floating-ball/public', () => {
            loadCount += 1;
            return modMocks;
        });

        const lazy = await import('@/src/app/content/lazyFloatingBall');
        vi.stubGlobal('location', undefined);
        expect(lazy.isFloatingBallAllowedOnPage()).toBe(true);
        vi.stubGlobal('location', {href: 'https://blocked.example/page'});
        expect(lazy.isFloatingBallAllowedOnPage()).toBe(false);
        expect(lazy.isFloatingBallAllowedOnPage('https://allowed.example/page')).toBe(true);
        expect(lazy.isFloatingBallHiddenForPage()).toBe(false);
        expect(lazy.getFloatingBallAnchorElement()).toBeNull();
        lazy.restoreFloatingBallForPage();
        lazy.unmountFloatingBall();

        // Disabled -> returns null without importing floating-ball/public
        expect(lazy.mountFloatingBall({isInvalid: false} as never)).toBeNull();
        expect(loadCount).toBe(0);

        // Missing or invalid ctx -> returns undefined without importing
        store.disableFloatingBall = false;
        vi.stubGlobal('location', {href: 'https://allowed.example/page'});
        expect(lazy.mountFloatingBall(undefined)).toBeUndefined();
        expect(lazy.mountFloatingBall({isInvalid: true} as never)).toBeUndefined();
        expect(loadCount).toBe(0);

        // Pre-load listeners & popup open state are buffered and replayed upon load
        const observed: boolean[] = [];
        const unsubEarly = lazy.subscribeFloatingBallHiddenForPage(h => observed.push(h));
        const unsubCancel = lazy.subscribeFloatingBallHiddenForPage(h => observed.push(h));
        unsubCancel();
        lazy.setFloatingBallPopupOpen(true);

        // Concurrent mount calls share single dynamic import; unmount before resolve aborts stale mount
        const stalePromise = lazy.mountFloatingBall({isInvalid: false} as never);
        const dedupPromise = lazy.mountFloatingBall({isInvalid: false} as never);
        lazy.unmountFloatingBall();
        await expect(stalePromise).resolves.toBeNull();
        await dedupPromise;
        expect(loadCount).toBe(1);
        expect(modMocks.mountFloatingBall).not.toHaveBeenCalled();
        expect(modMocks.setFloatingBallPopupOpen).toHaveBeenCalledWith(true);
        expect(observed).toEqual([true]);
        unsubEarly();

        // Subsequent calls delegate synchronously to loaded module
        await lazy.mountFloatingBall({isInvalid: false} as never);
        expect(modMocks.mountFloatingBall).toHaveBeenCalledOnce();
        expect(lazy.isFloatingBallAllowedOnPage()).toBe(true);
        expect(lazy.isFloatingBallHiddenForPage()).toBe(true);
        expect(lazy.getFloatingBallAnchorElement()).not.toBeNull();
        lazy.setFloatingBallPopupOpen(false);
        expect(modMocks.setFloatingBallPopupOpen).toHaveBeenLastCalledWith(false);
        lazy.restoreFloatingBallForPage();
        expect(modMocks.restoreFloatingBallForPage).toHaveBeenCalledOnce();
        const unsubLoaded = lazy.subscribeFloatingBallHiddenForPage(() => undefined);
        unsubLoaded();
        // Cold non-stale mount without pendingPopupOpen succeeds directly
        vi.resetModules();
        const store2 = {disableFloatingBall: false, floatingBallDisabledDomains: [] as string[]};
        const modMocks2 = {...modMocks, mountFloatingBall: vi.fn(async () => ({mounted: 'fresh'})), setFloatingBallPopupOpen: vi.fn()};
        vi.doMock('@/src/services/config/store', () => ({config: store2}));
        vi.doMock('@/src/features/floating-ball/public', () => modMocks2);
        const lazy2 = await import('@/src/app/content/lazyFloatingBall');
        await expect(lazy2.mountFloatingBall({isInvalid: false} as never)).resolves.toEqual({mounted: 'fresh'});
        expect(modMocks2.setFloatingBallPopupOpen).not.toHaveBeenCalled();
    });
});

describe('Wave 2B–3: Lazy full-page-translation & wholePageBarPublic facades', () => {
    it('serves idle full-page queries/no-ops with 0 runtime imports and loads lazily on trigger', async () => {
        vi.resetModules();
        const runtimeMock = {
            autoTranslateEnglishPage: vi.fn(() => 42),
            cancelPendingHoverTranslation: vi.fn(),
            handleTranslation: vi.fn(async () => undefined),
            invalidateFullPageTranslationSessionCache: vi.fn(),
            isFullPageTranslationActive: vi.fn(() => true),
            getFullPageTranslationFrameState: vi.fn(() => ({revision: 3, sessionId: 42, fullPageMode: 'viewport' as const, scope: 'content' as const})),
            getFullPageTranslationSessionId: vi.fn(() => 42),
            readFullPageUnchangedCompletion: vi.fn(() => ({status: 'accepted' as const})),
            resetFullPageTranslationRouteState: vi.fn(),
            restoreOriginalContent: vi.fn(),
            switchActiveFullPageDisplayMode: vi.fn(() => true),
        };
        const displayModeMock = {syncPageTranslationDisplayMode: vi.fn()};
        const stateMock = {
            beginBilingualArtifactHostWriteGesture: vi.fn(),
            releaseDocumentBilingualRenderingContainment: vi.fn(),
        };
        const sectionMock = {
            inspectTranslationSection: vi.fn(() => ({total: 2, active: 0, pending: 2, truncated: false, action: 'translate' as const})),
            toggleTranslationSection: vi.fn(async () => ({action: 'translated' as const, translated: 2, failed: 0, unchanged: 0, restored: 0})),
            ensureTranslationSection: vi.fn(async () => ({action: 'translated' as const, translated: 2, failed: 0, unchanged: 0, restored: 0})),
        };
        const correctionMock = {
            readPersonalCorrectionPair: vi.fn(() => ({translation: 'ok'} as never)),
            listVisiblePersonalCorrectionPairs: vi.fn(() => []),
            refreshVisiblePersonalCorrections: vi.fn(async () => undefined),
            watchPersonalCorrectionContext: vi.fn(),
            disableVisiblePersonalCorrections: vi.fn(),
        };
        const builtinMock = {
            prepareBrowserBuiltinTranslation: vi.fn(async () => ({status: 'ready' as const})),
        };

        let runtimeLoads = 0;
        vi.doMock('@/src/features/full-page-translation/content/runtime', () => { runtimeLoads += 1; return runtimeMock; });
        vi.doMock('@/src/features/full-page-translation/content/displayMode', () => displayModeMock);
        vi.doMock('@/src/features/full-page-translation/content/state', () => stateMock);
        vi.doMock('@/src/features/full-page-translation/content/sectionTranslation', () => sectionMock);
        vi.doMock('@/src/features/full-page-translation/content/personalCorrections', () => correctionMock);
        vi.doMock('@/src/features/full-page-translation/content/browserBuiltinTranslate', () => builtinMock);

        const pub = await import('@/src/features/full-page-translation/public');
        const {document} = parseHTML('<html><body><p id="p">Hi</p></body></html>');
        vi.stubGlobal('document', document);
        const p = document.getElementById('p')! as HTMLElement;

        // Idle queries & no-ops do NOT load runtime
        expect(pub.isFullPageTranslationActive()).toBe(false);
        expect(pub.getFullPageTranslationSessionId()).toBeUndefined();
        expect(pub.getFullPageTranslationFrameState()).toEqual({revision: 0, sessionId: null});
        expect(pub.readFullPageUnchangedCompletion(p, 1, 'Hi')).toEqual({status: 'unavailable', reason: 'owner-unavailable'});
        expect(pub.switchActiveFullPageDisplayMode('single')).toBe(false);
        pub.cancelPendingHoverTranslation();
        pub.invalidateFullPageTranslationSessionCache();
        pub.noteBilingualHostGesture();
        pub.resetFullPageTranslationRouteState();
        pub.restoreOriginalContent();
        expect(pub.readPersonalCorrectionPair(p)).toBeNull();
        expect(pub.listVisiblePersonalCorrectionPairs({} as never)).toEqual([]);
        pub.disableVisiblePersonalCorrections();
        expect(runtimeLoads).toBe(0);

        // Display mode sync on idle tab updates preferences without loading runtime (both undefined and defined location)
        vi.stubGlobal('location', undefined);
        const applyPrefs = vi.fn();
        type DisplaySyncCfg = {display: number; translationBeforeOriginal: boolean; matchSourceFont: boolean};
        const sync = pub.createPageTranslationDisplayModeSync<DisplaySyncCfg>({display: 1, translationBeforeOriginal: false, matchSourceFont: true}, applyPrefs);
        vi.stubGlobal('location', {href: 'https://example.com/article'});
        sync({display: 1, translationBeforeOriginal: false, matchSourceFont: true});
        sync({display: 0, translationBeforeOriginal: true, matchSourceFont: false});
        expect(applyPrefs).toHaveBeenCalledTimes(2);
        expect(runtimeLoads).toBe(0);

        // Cold non-cancelled autoTranslate & handleTranslation resolve through loaded runtime
        await expect(pub.autoTranslateEnglishPage()).resolves.toBe(42);
        expect(runtimeLoads).toBe(1);
        expect(runtimeMock.autoTranslateEnglishPage).toHaveBeenCalledOnce();

        // Separate fresh module to cover cold handleTranslation (latest wins) + cancelPendingHoverTranslation race
        vi.resetModules();
        runtimeMock.handleTranslation.mockClear();
        vi.doMock('@/src/features/full-page-translation/content/runtime', () => runtimeMock);
        vi.doMock('@/src/features/full-page-translation/content/displayMode', () => displayModeMock);
        vi.doMock('@/src/features/full-page-translation/content/state', () => stateMock);
        const pubColdHover = await import('@/src/features/full-page-translation/public');
        pubColdHover.handleTranslation(1, 2);
        pubColdHover.handleTranslation(5, 6);
        await vi.waitFor(() => expect(runtimeMock.handleTranslation).toHaveBeenCalledExactlyOnceWith(5, 6));

        vi.resetModules();
        runtimeMock.handleTranslation.mockClear();
        vi.doMock('@/src/features/full-page-translation/content/runtime', () => runtimeMock);
        vi.doMock('@/src/features/full-page-translation/content/displayMode', () => displayModeMock);
        vi.doMock('@/src/features/full-page-translation/content/state', () => stateMock);
        const pubCancelledColdHover = await import('@/src/features/full-page-translation/public');
        pubCancelledColdHover.handleTranslation(15, 25);
        pubCancelledColdHover.cancelPendingHoverTranslation();
        await Promise.resolve();
        await Promise.resolve();
        expect(runtimeMock.handleTranslation).not.toHaveBeenCalled();

        vi.resetModules();
        runtimeMock.autoTranslateEnglishPage.mockClear();
        vi.doMock('@/src/features/full-page-translation/content/runtime', () => runtimeMock);
        vi.doMock('@/src/features/full-page-translation/content/displayMode', () => displayModeMock);
        vi.doMock('@/src/features/full-page-translation/content/state', () => stateMock);
        const pubStale = await import('@/src/features/full-page-translation/public');
        const cancelledStart = pubStale.autoTranslateEnglishPage();
        pubStale.handleTranslation(10, 20);
        pubStale.restoreOriginalContent();
        await expect(cancelledStart).resolves.toBeUndefined();
        expect(runtimeMock.autoTranslateEnglishPage).not.toHaveBeenCalled();

        // Once loaded, all runtime & displayMode operations execute synchronously
        expect(pub.autoTranslateEnglishPage()).toBe(42);
        pub.handleTranslation(10, 20);
        expect(pub.isFullPageTranslationActive()).toBe(true);
        expect(pub.getFullPageTranslationSessionId()).toBe(42);
        expect(pub.getFullPageTranslationFrameState().sessionId).toBe(42);
        expect(pub.readFullPageUnchangedCompletion(p, 42, 'Hi')).toEqual({status: 'accepted'});
        expect(pub.switchActiveFullPageDisplayMode('single')).toBe(true);
        pub.cancelPendingHoverTranslation();
        pub.invalidateFullPageTranslationSessionCache();
        pub.noteBilingualHostGesture();
        pub.resetFullPageTranslationRouteState();
        sync({display: 1, translationBeforeOriginal: false, matchSourceFont: true});
        expect(stateMock.releaseDocumentBilingualRenderingContainment).toHaveBeenCalledOnce();
        expect(displayModeMock.syncPageTranslationDisplayMode).toHaveBeenCalledWith(1, false, true);
        sync({display: 0, translationBeforeOriginal: false, matchSourceFont: true});
        expect(stateMock.releaseDocumentBilingualRenderingContainment).toHaveBeenCalledOnce();

        // Section translation lazy facade
        expect(pub.inspectTranslationSection(p)).toEqual({total: 0, active: 0, pending: 0, truncated: false, action: 'empty'});
        await pub.toggleTranslationSection(p);
        await pub.ensureTranslationSection([p]);
        expect(pub.inspectTranslationSection(p)).toEqual({total: 2, active: 0, pending: 2, truncated: false, action: 'translate'});

        // Personal corrections & browser builtin lazy facades
        const aborted = new AbortController();
        aborted.abort();
        pub.watchPersonalCorrectionContext(aborted.signal);
        const live = new AbortController();
        pub.watchPersonalCorrectionContext(live.signal);
        await pub.refreshVisiblePersonalCorrections();
        await pub.refreshVisiblePersonalCorrections();
        pub.watchPersonalCorrectionContext(live.signal);
        expect(pub.readPersonalCorrectionPair(p)).not.toBeNull();
        expect(pub.listVisiblePersonalCorrectionPairs({} as never)).toEqual([]);
        pub.disableVisiblePersonalCorrections();
        expect(correctionMock.watchPersonalCorrectionContext).toHaveBeenCalledTimes(2);
        const [b1, b2] = await Promise.all([
            pub.prepareBrowserBuiltinTranslation('zh'),
            pub.prepareBrowserBuiltinTranslation('zh'),
        ]);
        expect(b1).toEqual({status: 'ready'});
        expect(b2).toEqual({status: 'ready'});
        await expect(pub.prepareBrowserBuiltinTranslation('zh')).resolves.toEqual({status: 'ready'});
    });

    it('keeps wholePageBarPublic lazy until mounted or hotkey triggered and guards stale mounts', async () => {
        vi.resetModules();
        const barMock = {
            isWholePageTranslateBarMounted: vi.fn(() => true),
            mountWholePageTranslateBar: vi.fn(),
            unmountWholePageTranslateBar: vi.fn(),
            triggerWholePageReplaceTranslation: vi.fn(() => true),
        };
        let barLoads = 0;
        const store = {
            on: true,
            to: 'zh-Hans',
            wholePageTranslateEnabled: true,
            wholePageTranslateHotkey: 'Alt+Shift+T',
            customWholePageTranslateHotkey: '',
            wholePageTranslateBarVisibility: 'mode-only' as 'mode-only' | 'always' | 'off',
            wholePageTranslateEngine: 'browser-builtin',
            wholePageTranslateFallback: 'prompt',
        };
        const configListeners = new Set<() => void>();
        const subscribeConfigMock = (listener: () => void) => {
            configListeners.add(listener);
            return () => { configListeners.delete(listener); };
        };
        vi.doMock('@/src/services/config/store', () => ({config: store, subscribeConfig: subscribeConfigMock}));
        vi.doMock('@/src/features/full-page-translation/content/wholePageTranslateBar', () => {
            barLoads += 1;
            return barMock;
        });

        const {document, window} = parseHTML('<html><body><input id="inp"/></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);

        const barPub = await import('@/src/features/full-page-translation/ui/wholePageBarPublic');
        expect(barPub.isWholePageTranslateBarMounted()).toBe(false);
        barPub.unmountWholePageTranslateBar();
        expect(barLoads).toBe(0);

        // mode-only idle mount keeps wholePageTranslateBar unimported while marking controller mounted
        await barPub.mountWholePageTranslateBar({isInvalid: false} as never);
        expect(barPub.isWholePageTranslateBarMounted()).toBe(true);
        for (const listener of [...configListeners]) listener();
        expect(barLoads).toBe(0);
        // External state visibility transition loads lazily without re-entering sync
        const barState = await import('@/src/features/full-page-translation/content/wholePageTranslateState');
        barState.syncWholePageBarState(
            {active: true, sessionId: 9},
            {sessionId: 9},
            {on: true, to: 'zh-Hans', wholePageTranslateBarVisibility: 'always'},
        );
        await Promise.resolve();
        barPub.unmountWholePageTranslateBar();
        expect(barPub.isWholePageTranslateBarMounted()).toBe(false);
        barLoads = 0;

        // Hotkey ignores untrusted, repeat, disabled, typing, reserved, and non-matching keys with 0 bar imports
        const controller = new AbortController();
        const onTriggered = vi.fn();
        let siteDisabled = false;
        let reserved = false;
        barPub.installWholePageTranslateHotkey(controller.signal, {
            isSiteDisabled: () => siteDisabled,
            shouldReserveSelectionShortcut: () => reserved,
            onTriggered,
        });
        const fireKey = (props: Record<string, unknown>) => {
            const ev = Object.assign(new window.Event('keydown'), {
                isTrusted: true, repeat: false, altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, key: 'T', code: 'KeyT',
                preventDefault: vi.fn(), stopPropagation: vi.fn(), ...props,
            });
            document.dispatchEvent(ev);
        };
        fireKey({isTrusted: false});
        fireKey({repeat: true});
        siteDisabled = true; fireKey({}); siteDisabled = false;
        reserved = true; fireKey({}); reserved = false;
        fireKey({key: 'X', code: 'KeyX'});
        expect(barLoads).toBe(0);

        // Fresh cold triggerWholePageReplaceTranslation & cold non-stale mountWholePageTranslateBar when visible
        await expect(barPub.triggerWholePageReplaceTranslation()).resolves.toBe(true);
        expect(barLoads).toBe(1);
        expect(barMock.triggerWholePageReplaceTranslation).toHaveBeenCalledOnce();

        vi.resetModules();
        barMock.mountWholePageTranslateBar.mockClear();
        const alwaysStore = {...store, wholePageTranslateBarVisibility: 'always' as const};
        const activeProgressMock = {
            getFullPageTranslationProgress: () => ({active: true, sessionId: 1}),
            subscribeFullPageTranslationProgress: () => () => undefined,
        };
        vi.doMock('@/src/services/config/store', () => ({config: alwaysStore, subscribeConfig: subscribeConfigMock}));
        vi.doMock('@/src/features/full-page-translation/progress', () => activeProgressMock);
        vi.doMock('@/src/features/full-page-translation/content/wholePageTranslateBar', () => barMock);
        const barPub2 = await import('@/src/features/full-page-translation/ui/wholePageBarPublic');
        await barPub2.mountWholePageTranslateBar({isInvalid: false} as never);
        expect(barMock.mountWholePageTranslateBar).toHaveBeenCalledOnce();
        await barPub2.mountWholePageTranslateBar({isInvalid: false} as never);
        expect(barMock.mountWholePageTranslateBar).toHaveBeenCalledTimes(2);

        // Stale mount cancelled by unmount before resolution (also exercises concurrent loadingBar reuse)
        vi.resetModules();
        barMock.mountWholePageTranslateBar.mockClear();
        vi.doMock('@/src/services/config/store', () => ({config: alwaysStore, subscribeConfig: subscribeConfigMock}));
        vi.doMock('@/src/features/full-page-translation/progress', () => activeProgressMock);
        vi.doMock('@/src/features/full-page-translation/content/wholePageTranslateBar', () => barMock);
        const barPub3 = await import('@/src/features/full-page-translation/ui/wholePageBarPublic');
        const staleMount = barPub3.mountWholePageTranslateBar({isInvalid: false} as never);
        const dupMount = barPub3.mountWholePageTranslateBar({isInvalid: false} as never);
        const dupTrigger = barPub3.triggerWholePageReplaceTranslation();
        barPub3.unmountWholePageTranslateBar();
        await Promise.all([staleMount, dupMount, dupTrigger]);
        expect(barMock.mountWholePageTranslateBar).not.toHaveBeenCalled();

        // mount -> unmount -> mount while import is still pending must mount the new generation
        vi.resetModules();
        barMock.mountWholePageTranslateBar.mockClear();
        vi.doMock('@/src/services/config/store', () => ({config: alwaysStore, subscribeConfig: subscribeConfigMock}));
        vi.doMock('@/src/features/full-page-translation/progress', () => activeProgressMock);
        vi.doMock('@/src/features/full-page-translation/content/wholePageTranslateBar', () => barMock);
        const barPub4 = await import('@/src/features/full-page-translation/ui/wholePageBarPublic');
        const firstCtx = {isInvalid: false, id: 'first'} as never;
        const secondCtx = {isInvalid: false, id: 'second'} as never;
        const firstMount = barPub4.mountWholePageTranslateBar(firstCtx);
        barPub4.unmountWholePageTranslateBar();
        const secondMount = barPub4.mountWholePageTranslateBar(secondCtx);
        await Promise.all([firstMount, secondMount]);
        expect(barMock.mountWholePageTranslateBar).toHaveBeenCalledOnce();
        expect(barMock.mountWholePageTranslateBar).toHaveBeenCalledWith(secondCtx);

        // Matching hotkey triggers once loaded synchronously
        fireKey({});
        expect(onTriggered).toHaveBeenCalledOnce();
        expect(barMock.triggerWholePageReplaceTranslation).toHaveBeenCalledTimes(3);
        await barPub.mountWholePageTranslateBar({isInvalid: false} as never);
        expect(barMock.mountWholePageTranslateBar).toHaveBeenCalledTimes(2);
        expect(barPub.isWholePageTranslateBarMounted()).toBe(true);
        expect(barPub.triggerWholePageReplaceTranslation()).toBe(true);
        barPub.unmountWholePageTranslateBar();
        expect(barMock.unmountWholePageTranslateBar).toHaveBeenCalled();
        controller.abort();

        // Failed lazy chunk load resolves cleanly to false instead of causing an unhandled rejection
        vi.resetModules();
        vi.doMock('@/src/services/config/store', () => ({config: store, subscribeConfig: subscribeConfigMock}));
        vi.doMock('@/src/features/full-page-translation/content/wholePageTranslateBar', () => {
            throw new Error('chunk load failed');
        });
        const barPubFail = await import('@/src/features/full-page-translation/ui/wholePageBarPublic');
        await expect(barPubFail.triggerWholePageReplaceTranslation()).resolves.toBe(false);

        // Hotkey swallows async rejection returned by a loaded bar module
        vi.resetModules();
        const rejectBarMock = {
            ...barMock,
            triggerWholePageReplaceTranslation: vi.fn(() => Promise.reject(new Error('hotkey failed'))),
        };
        vi.doMock('@/src/services/config/store', () => ({config: store, subscribeConfig: subscribeConfigMock}));
        vi.doMock('@/src/features/full-page-translation/content/wholePageTranslateBar', () => rejectBarMock);
        const barPubReject = await import('@/src/features/full-page-translation/ui/wholePageBarPublic');
        await expect(barPubReject.triggerWholePageReplaceTranslation()).resolves.toBe(false);
        const rejectController = new AbortController();
        barPubReject.installWholePageTranslateHotkey(rejectController.signal, {
            isSiteDisabled: () => false,
            shouldReserveSelectionShortcut: () => false,
        });
        fireKey({});
        await Promise.resolve();
        await Promise.resolve();
        expect(rejectBarMock.triggerWholePageReplaceTranslation).toHaveBeenCalledTimes(2);
        rejectController.abort();
    });

    it('handles async Promise return from autoTranslateEnglishPage in quickTranslationRuntime and contextMenuCommands', async () => {
        vi.resetModules();
        let activeSession: number | undefined;
        let activeFlag = false;
        const autoTranslate = vi.fn(() => Promise.resolve().then(() => {
            activeSession = 7;
            activeFlag = true;
            return 7;
        }));
        vi.doMock('@/src/app/content/features', () => ({
            autoTranslateEnglishPage: autoTranslate,
            isFullPageTranslationActive: () => activeFlag,
            restoreOriginalContent: vi.fn(() => { activeFlag = false; activeSession = undefined; }),
            getTranslationToolbarStatus: () => (activeFlag ? 'translating' : 'idle'),
            getFullPageTranslationDiagnostic: () => undefined,
            getFullPageTranslationDocumentToken: () => 'tok-1',
            startAreaTranslationFromContextMenu: vi.fn(),
            startSectionTranslationPicker: vi.fn(),
            translateSelectionFromContextMenu: vi.fn(),
            toggleContextMenuImage: vi.fn(),
        }));
        vi.doMock('@/src/features/page-notice/public', () => ({
            dismissPageNotice: vi.fn(),
            showFavoriteServiceNotice: vi.fn(),
            showPageNotice: vi.fn(),
        }));
        const {handleContextMenuTranslation} = await import('@/src/app/content/contextMenuCommands');
        const respond = vi.fn();
        expect(handleContextMenuTranslation(
            {type: 'contextMenuTranslate', action: 'fullPage'},
            {isSiteDisabled: () => false},
            {imageTranslation: true, areaTranslation: true} as never,
            respond,
        )).toBe(true);
        await vi.waitFor(() => expect(respond).toHaveBeenCalledWith(expect.objectContaining({
            status: 'success',
            action: 'translated',
            isTranslated: true,
        })));
        expect(activeSession).toBe(7);

        // Also verify quickTranslationRuntime handles async Promise return from autoTranslateEnglishPage
        const {document: qDoc, window: qWin} = parseHTML('<html><body></body></html>');
        vi.stubGlobal('document', qDoc);
        vi.stubGlobal('window', qWin);
        let capturedRunFullPage: ((profile: never) => void) | undefined;
        vi.doMock('@/src/features/quick-translation/public', () => ({
            mountQuickTranslationContentFeature: (ports: {runFullPage: (profile: never) => void}) => {
                capturedRunFullPage = ports.runFullPage;
            },
        }));
        vi.doMock('@/src/features/full-page-translation/public', () => ({
            autoTranslateEnglishPage: autoTranslate,
            cancelPendingHoverTranslation: vi.fn(),
            handleTranslation: vi.fn(),
            isFullPageTranslationActive: () => activeFlag,
            getFullPageTranslationSessionId: () => activeSession,
            restoreOriginalContent: vi.fn(() => { activeFlag = false; activeSession = undefined; }),
        }));
        const {mountConfiguredQuickTranslation} = await import('@/src/app/content/quickTranslationRuntime');
        const ctrl = new AbortController();
        mountConfiguredQuickTranslation(
            {service: 'google', model: {}, customModel: {}, to: 'zh-Hans', display: 1, style: 0, quickTranslationProfiles: []} as never,
            {selectionShortcutPorts: {} as never, triggerArbitrator: {} as never, installFloatingBallHotkey: () => () => undefined},
            () => false,
            ctrl.signal,
        );
        capturedRunFullPage!({id: 'p1', service: 'google', hotkey: 'Alt+1', mode: 'full-page'} as never);
        await vi.waitFor(() => expect(activeSession).toBe(7));
        ctrl.abort();
    });

    it('lazily loads non-zh-CN i18n bundle on page notice render and repaints live notice without touching dismissed ones', async () => {
        vi.resetModules();
        const {document, window} = parseHTML('<html><head></head><body></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);
        let bundleLoaded = false;
        let resolveLoad!: (ok: boolean) => void;
        const ensureBundle = vi.fn(() => new Promise<boolean>((resolve) => { resolveLoad = resolve; }));
        vi.doMock('@/src/services/config/store', () => ({config: {uiLanguage: 'en-US', theme: 'light'}}));
        vi.doMock('@/src/core/i18n', () => ({
            hasUiLanguageBundle: () => bundleLoaded,
            normalizeUiLanguage: (v: unknown) => (v === 'en-US' ? 'en-US' : 'zh-CN'),
            translate: (key: string) => (bundleLoaded ? `EN:${key}` : `ZH:${key}`),
            translateLegacyText: (text: string) => text,
        }));
        vi.doMock('@/src/platform/i18n/uiLanguageBundles', () => ({ensureUiLanguageBundle: ensureBundle}));

        const {showPageNotice, dismissPageNotice} = await import('@/src/features/page-notice/content/notice');
        const scheduledTimers: number[] = [];
        const nativeSetTimeout = window.setTimeout.bind(window);
        vi.spyOn(window, 'setTimeout').mockImplementation(((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
            const handle = nativeSetTimeout(handler, timeout, ...args);
            scheduledTimers.push(handle);
            return handle;
        }) as typeof window.setTimeout);
        try {
            const notice = showPageNotice('Test notice', 'success', {key: 'lazy-i18n'});
            expect(ensureBundle).toHaveBeenCalledWith('en-US');
            bundleLoaded = true;
            resolveLoad(true);
            await vi.waitFor(() => expect(notice.textContent).toContain('EN:common.brand'));
            dismissPageNotice('lazy-i18n');

            // Also cover loaded=false branch and dismissed-before-resolve branch
            bundleLoaded = false;
            const notice2 = showPageNotice('Second', 'success', {key: 'lazy-i18n-2'});
            dismissPageNotice('lazy-i18n-2');
            resolveLoad(false);
            await Promise.resolve();
            expect(notice2).toBeDefined();
        } finally {
            for (const handle of scheduledTimers) window.clearTimeout(handle);
        }
    });

    it('lazyImageTranslation captures cold-start contextmenu target and mounts before toggleContextMenuImage', async () => {
        vi.resetModules();
        const {document, window} = parseHTML('<html><body><img id="pic" src="https://cdn.example.com/a.png" /><div id="cover"></div></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);
        vi.stubGlobal('HTMLImageElement', window.HTMLImageElement);
        const img = document.getElementById('pic')! as HTMLImageElement;
        Object.defineProperty(img, 'currentSrc', {value: 'https://cdn.example.com/a.png', configurable: true});
        Object.defineProperty(img, 'naturalWidth', {value: 320, configurable: true});
        Object.defineProperty(img, 'naturalHeight', {value: 200, configurable: true});
        const cover = document.getElementById('cover')! as HTMLElement;

        let mounted = false;
        let needed = true;
        const connectSource = vi.fn();
        const modMock = {
            subscribeMangaTranslation: vi.fn(),
            isImageTranslatorMounted: vi.fn(() => mounted),
            mountImageTranslator: vi.fn(() => { mounted = true; }),
            unmountImageTranslator: vi.fn(() => { mounted = false; }),
            mountMangaEntry: vi.fn(async () => undefined),
            unmountMangaEntry: vi.fn(),
            setMangaPeekOriginal: vi.fn(),
            toggleContextMenuImage: vi.fn((_srcUrl?: unknown, fallback?: HTMLImageElement | null) => mounted && Boolean(fallback || !fallback)),
        };
        let resolveImport!: (mod: typeof modMock) => void;
        const importPromise = new Promise<typeof modMock>((resolve) => { resolveImport = resolve; });
        vi.doMock('@/src/features/image-translation/bridge/public', () => ({
            connectMangaTranslationSource: connectSource,
            isImageTranslatorNeeded: () => needed,
            isMangaReaderPage: () => false,
        }));
        vi.doMock('@/src/features/image-translation/public', () => importPromise);

        const lazy = await import('@/src/app/content/lazyImageTranslation');
        expect(lazy.isImageTranslatorMounted()).toBe(false);

        // Cold start: start mounting twice concurrently (dedups listener & import)
        const mountTask = lazy.mountImageTranslator();
        const mountTaskDup = lazy.mountImageTranslator();

        // Untrusted contextmenu is ignored; non-image target clears pending; elementsFromPoint finds covered img
        const fireContextMenu = (props: Record<string, unknown>) => {
            const target = (props.target as EventTarget | undefined) ?? img;
            const ev = Object.assign(new window.Event('contextmenu', {bubbles: true}), {
                isTrusted: true, clientX: 20, clientY: 20, ...props,
            });
            target.dispatchEvent(ev);
        };
        fireContextMenu({isTrusted: false});
        document.elementsFromPoint = vi.fn(() => [cover]);
        fireContextMenu({target: cover, clientX: 20, clientY: 20});
        document.elementsFromPoint = vi.fn(() => [cover, img]);
        fireContextMenu({target: cover, clientX: 20, clientY: 20});

        // Cold toggleContextMenuImage arrives BEFORE chunk resolves
        const toggleTask = lazy.toggleContextMenuImage('https://cdn.example.com/a.png');
        resolveImport(modMock);
        await expect(toggleTask).resolves.toBe(true);
        await Promise.all([mountTask, mountTaskDup]);
        expect(modMock.mountImageTranslator).toHaveBeenCalled();
        expect(modMock.toggleContextMenuImage).toHaveBeenCalledWith('https://cdn.example.com/a.png', img);
        expect(connectSource).toHaveBeenCalledWith(modMock.subscribeMangaTranslation);

        // Once loaded & mounted, calls delegate synchronously with 1 arg when no pending candidate
        modMock.toggleContextMenuImage.mockClear();
        expect(lazy.toggleContextMenuImage('https://cdn.example.com/a.png')).toBe(true);
        expect(modMock.toggleContextMenuImage).toHaveBeenCalledWith('https://cdn.example.com/a.png');

        // Manga entry & peek & unmount & userscript branches
        await lazy.mountMangaEntry({isInvalid: false} as never);
        expect(modMock.mountMangaEntry).toHaveBeenCalledOnce();
        await lazy.mountMangaEntry({isInvalid: true} as never);
        lazy.setMangaPeekOriginal(true);
        expect(modMock.setMangaPeekOriginal).toHaveBeenCalledWith(true);
        lazy.unmountMangaEntry();
        expect(modMock.unmountMangaEntry).toHaveBeenCalledOnce();
        lazy.unmountImageTranslator();
        expect(modMock.unmountImageTranslator).toHaveBeenCalledOnce();

        // Cold toggleContextMenuImage called BEFORE mountImageTranslator resolves (auto-mounts when needed)
        vi.resetModules();
        mounted = false;
        needed = true;
        modMock.mountImageTranslator.mockClear();
        modMock.toggleContextMenuImage.mockClear();
        let resolveImportAutoMount!: (mod: typeof modMock) => void;
        const importPromiseAutoMount = new Promise<typeof modMock>(r => { resolveImportAutoMount = r; });
        vi.doMock('@/src/features/image-translation/bridge/public', () => ({
            connectMangaTranslationSource: connectSource,
            isImageTranslatorNeeded: () => needed,
            isMangaReaderPage: () => false,
        }));
        vi.doMock('@/src/features/image-translation/public', () => importPromiseAutoMount);
        const lazyAuto = await import('@/src/app/content/lazyImageTranslation');
        const autoToggle = lazyAuto.toggleContextMenuImage('https://cdn.example.com/a.png');
        resolveImportAutoMount(modMock);
        await expect(autoToggle).resolves.toBe(true);
        expect(modMock.mountImageTranslator).toHaveBeenCalledOnce();
        expect(modMock.toggleContextMenuImage).toHaveBeenCalledWith('https://cdn.example.com/a.png');

        // Cold race where right-click happens before mount finishes, and menu click arrives right after mount finishes
        vi.resetModules();
        mounted = false;
        needed = true;
        modMock.mountImageTranslator.mockClear();
        modMock.toggleContextMenuImage.mockClear();
        let resolveImport2!: (mod: typeof modMock) => void;
        const importPromise2 = new Promise<typeof modMock>(r => { resolveImport2 = r; });
        vi.doMock('@/src/features/image-translation/bridge/public', () => ({
            connectMangaTranslationSource: connectSource,
            isImageTranslatorNeeded: () => needed,
            isMangaReaderPage: () => false,
        }));
        vi.doMock('@/src/features/image-translation/public', () => importPromise2);
        const lazy2 = await import('@/src/app/content/lazyImageTranslation');
        const mount2 = lazy2.mountImageTranslator();
        // Direct img target right-click before chunk resolves (also covers empty currentSrc fallback)
        Object.defineProperty(img, 'currentSrc', {value: '', configurable: true});
        fireContextMenu({target: img});
        resolveImport2(modMock);
        await mount2;
        // Now loaded & mounted, but runtime didn't capture the pre-mount click -> fallback target handed off!
        expect(lazy2.toggleContextMenuImage('https://cdn.example.com/a.png')).toBe(true);
        expect(modMock.toggleContextMenuImage).toHaveBeenCalledWith('https://cdn.example.com/a.png', img);
        Object.defineProperty(img, 'currentSrc', {value: 'https://cdn.example.com/a.png', configurable: true});

        // Stale toggleContextMenuImage cancelled by unmount before resolution returns false;
        // plus mutated src candidate is rejected and elementsFromPoint-less fallback returns null
        vi.resetModules();
        mounted = false;
        needed = false;
        modMock.toggleContextMenuImage.mockClear();
        let resolveImport3!: (mod: typeof modMock) => void;
        const importPromise3 = new Promise<typeof modMock>(r => { resolveImport3 = r; });
        vi.doMock('@/src/features/image-translation/bridge/public', () => ({
            connectMangaTranslationSource: connectSource,
            isImageTranslatorNeeded: () => needed,
            isMangaReaderPage: () => false,
        }));
        vi.doMock('@/src/features/image-translation/public', () => importPromise3);
        const lazy3 = await import('@/src/app/content/lazyImageTranslation');
        const staleMount = lazy3.mountImageTranslator();
        (document as unknown as {elementsFromPoint?: unknown}).elementsFromPoint = undefined;
        fireContextMenu({target: cover});
        fireContextMenu({target: img});
        // Mutate naturalWidth before takePendingContextImage -> invalidates captured target
        Object.defineProperty(img, 'naturalWidth', {value: 999, configurable: true});
        const staleToggle = lazy3.toggleContextMenuImage('https://cdn.example.com/a.png');
        lazy3.unmountImageTranslator();
        resolveImport3(modMock);
        await staleMount;
        await expect(staleToggle).resolves.toBe(false);
        // When needed is false and not mounted, toggleContextMenuImage still calls mod.toggleContextMenuImage(srcUrl) without fallback
        await lazy3.toggleContextMenuImage('https://cdn.example.com/a.png');
        expect(modMock.toggleContextMenuImage).toHaveBeenCalledWith('https://cdn.example.com/a.png');

        // Userscript short-circuits mount/toggle
        vi.stubEnv('BROWSER', 'userscript');
        await lazy3.mountImageTranslator();
        await lazy3.mountMangaEntry({isInvalid: false} as never);
        expect(lazy3.toggleContextMenuImage('https://cdn.example.com/a.png')).toBe(false);
        vi.unstubAllEnvs();

        // Import failure cleans up capture-phase contextmenu listener & dialog/UI overlays never punch through to underlying images
        vi.resetModules();
        const removeSpy = vi.spyOn(document, 'removeEventListener');
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        const dialogChild = document.createElement('span');
        dialog.appendChild(dialogChild);
        document.body.appendChild(dialog);
        vi.doMock('@/src/features/image-translation/bridge/public', () => ({
            connectMangaTranslationSource: connectSource,
            isImageTranslatorNeeded: () => true,
            isMangaReaderPage: () => false,
        }));
        let rejectChunk!: (error: Error) => void;
        const failingImport = new Promise<typeof modMock>((_r, reject) => { rejectChunk = reject; });
        vi.doMock('@/src/features/image-translation/public', () => failingImport);
        const lazyFail = await import('@/src/app/content/lazyImageTranslation');
        const failTask = lazyFail.mountImageTranslator();
        rejectChunk(new Error('chunk load failed'));
        await expect(failTask).rejects.toThrow();
        expect(removeSpy).toHaveBeenCalledWith('contextmenu', expect.any(Function), true);

        // Import failure after unmount skips redundant clear (generation !== imageLoadGeneration)
        vi.resetModules();
        let rejectStale!: (error: Error) => void;
        const staleFailingImport = new Promise<typeof modMock>((_r, reject) => { rejectStale = reject; });
        vi.doMock('@/src/features/image-translation/bridge/public', () => ({
            connectMangaTranslationSource: connectSource,
            isImageTranslatorNeeded: () => true,
            isMangaReaderPage: () => false,
        }));
        vi.doMock('@/src/features/image-translation/public', () => staleFailingImport);
        const lazyFailStale = await import('@/src/app/content/lazyImageTranslation');
        const staleFailTask = lazyFailStale.mountImageTranslator();
        lazyFailStale.unmountImageTranslator();
        rejectStale(new Error('stale chunk failed'));
        await expect(staleFailTask).rejects.toThrow();

        // Dialog/UI guard in findPendingContextImage (both direct target and elementsFromPoint)
        vi.resetModules();
        mounted = false;
        needed = true;
        modMock.toggleContextMenuImage.mockClear();
        let resolveDialog!: (mod: typeof modMock) => void;
        const dialogImport = new Promise<typeof modMock>(r => { resolveDialog = r; });
        vi.doMock('@/src/features/image-translation/bridge/public', () => ({
            connectMangaTranslationSource: connectSource,
            isImageTranslatorNeeded: () => true,
            isMangaReaderPage: () => false,
        }));
        vi.doMock('@/src/features/image-translation/public', () => dialogImport);
        const lazyDialog = await import('@/src/app/content/lazyImageTranslation');
        const mountDialog = lazyDialog.mountImageTranslator();
        fireContextMenu({target: dialogChild});
        document.elementsFromPoint = vi.fn(() => [cover, dialog, img]);
        fireContextMenu({target: cover, clientX: 20, clientY: 20});
        const dialogToggle = lazyDialog.toggleContextMenuImage('https://cdn.example.com/a.png');
        resolveDialog(modMock);
        await dialogToggle;
        await mountDialog;
        expect(modMock.toggleContextMenuImage).toHaveBeenCalledWith('https://cdn.example.com/a.png');
    });
});
