import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {configureExtensionUiChunks, sharedContentScriptBuildPlugin} from '@/scripts/testing/wxt-vite-helpers';

describe('image-translation lightweight bridge & lazy loader', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.doUnmock('@/src/features/image-translation/public');
        vi.doUnmock('@/src/services/config/store');
    });

    it('covers bridge status/reading pubsub, error isolation, opener delegation, and URL predicates', async () => {
        const mockConfig = {
            on: true,
            disableImageTranslator: true,
            imageTranslationMangaEnabled: true,
            imageTranslationMangaSites: [] as unknown[],
        };
        vi.doMock('@/src/services/config/store', () => ({config: mockConfig}));
        vi.stubGlobal('location', {href: 'https://mangaplus.shueisha.co.jp/viewer/1024050'});

        const bridge = await import('@/src/features/image-translation/bridge/public');
        expect(bridge.isMangaReaderPage()).toBe(true);
        expect(bridge.isImageTranslatorNeeded()).toBe(true);
        expect(bridge.isMangaReaderPage('https://example.com/article')).toBe(false);
        mockConfig.imageTranslationMangaEnabled = false;
        expect(bridge.isImageTranslatorNeeded()).toBe(false);
        mockConfig.disableImageTranslator = false;
        expect(bridge.isImageTranslatorNeeded()).toBe(true);
        vi.stubGlobal('location', undefined);
        expect(bridge.isMangaReaderPage()).toBe(false);

        const statuses: unknown[] = [];
        const stopBroken = bridge.subscribeMangaTranslation(() => { throw new Error('bad status listener'); });
        let stopSelf: (() => void) | undefined;
        stopSelf = bridge.subscribeMangaTranslation((status) => {
            statuses.push(status);
            if (status.active) stopSelf?.();
        });
        const stopHealthy = bridge.subscribeMangaTranslation((status) => statuses.push(status));
        expect(statuses).toHaveLength(2);

        let emitStatus!: (status: {available: boolean; active: boolean; pending: boolean; errors: number}) => void;
        const unsubscribeSourceA = vi.fn();
        const disconnectA = bridge.connectMangaTranslationSource((cb) => {
            emitStatus = cb;
            return unsubscribeSourceA;
        });
        emitStatus({available: true, active: true, pending: false, errors: 0});
        expect(statuses.length).toBeGreaterThanOrEqual(4);

        // Listener removed mid-broadcast must not be invoked again.
        let removeSecond!: () => void;
        const stopRemover = bridge.subscribeMangaTranslation((s) => { if (s.errors === 2) removeSecond(); });
        const secondSpy = vi.fn();
        removeSecond = bridge.subscribeMangaTranslation(secondSpy);
        secondSpy.mockClear();
        emitStatus({available: true, active: true, pending: false, errors: 2});
        expect(secondSpy).not.toHaveBeenCalled();

        const unsubscribeSourceB = vi.fn();
        const disconnectB = bridge.connectMangaTranslationSource(() => unsubscribeSourceB);
        expect(unsubscribeSourceA).toHaveBeenCalledOnce();
        // Stale disconnectA is a no-op after source B replaced it.
        disconnectA();
        expect(unsubscribeSourceB).not.toHaveBeenCalled();
        disconnectB();
        expect(unsubscribeSourceB).toHaveBeenCalledOnce();
        stopBroken();
        stopHealthy();
        stopRemover();

        // Reading state pubsub + throwing listener + removal during iteration.
        const readingEvents: boolean[] = [];
        const stopBrokenRead = bridge.subscribeMangaReading(() => { throw new Error('bad reading listener'); });
        let stopRemovedRead!: () => void;
        const stopRemoverRead = bridge.subscribeMangaReading((open) => { if (open) stopRemovedRead(); });
        const removedReadSpy = vi.fn();
        stopRemovedRead = bridge.subscribeMangaReading(removedReadSpy);
        removedReadSpy.mockClear();
        const stopRead = bridge.subscribeMangaReading((open) => readingEvents.push(open));
        bridge.publishMangaReadingState(false); // same value no-op
        bridge.publishMangaReadingState(true);
        expect(readingEvents).toEqual([false, true]);
        expect(removedReadSpy).not.toHaveBeenCalled();
        bridge.publishMangaReadingState(false);
        stopBrokenRead();
        stopRemoverRead();
        stopRead();

        // Opener registration & fallback before registration.
        bridge.registerMangaEntryOpeners(null);
        expect(bridge.openMangaEntry()).toBe(false);
        expect(bridge.openMangaReading({} as MouseEvent)).toBe(false);
        const openEntry = vi.fn(() => true);
        const openReading = vi.fn(() => true);
        bridge.registerMangaEntryOpeners({openEntry, openReading});
        expect(bridge.openMangaEntry()).toBe(true);
        expect(bridge.openMangaReading({} as MouseEvent, false)).toBe(true);
        expect(openReading).toHaveBeenCalledWith({}, false);
    });

    it('lazy-loads image-translation/public on demand and guards stale mounts after unmount', async () => {
        const fakeMod = {
            subscribeMangaTranslation: vi.fn((cb: (s: unknown) => void) => {
                cb({available: true, active: false, pending: false, errors: 0});
                return vi.fn();
            }),
            isImageTranslatorMounted: vi.fn(() => true),
            mountImageTranslator: vi.fn(),
            unmountImageTranslator: vi.fn(),
            mountMangaEntry: vi.fn(async () => undefined),
            unmountMangaEntry: vi.fn(),
            setMangaPeekOriginal: vi.fn(),
            toggleContextMenuImage: vi.fn(() => true),
        };
        vi.doMock('@/src/features/image-translation/public', () => fakeMod);

        const lazy = await import('@/src/app/content/lazyImageTranslation');
        expect(lazy.isImageTranslatorMounted()).toBe(false);
        lazy.setMangaPeekOriginal(true);
        lazy.unmountImageTranslator();
        lazy.unmountMangaEntry();

        // Cancel mountImageTranslator while dynamic import is in flight.
        const cancelledMount = lazy.mountImageTranslator();
        lazy.unmountImageTranslator();
        await cancelledMount;
        expect(fakeMod.mountImageTranslator).not.toHaveBeenCalled();
        expect(fakeMod.subscribeMangaTranslation).toHaveBeenCalledOnce();

        // Normal mount after module is already cached.
        await lazy.mountImageTranslator();
        expect(fakeMod.mountImageTranslator).toHaveBeenCalledOnce();
        expect(lazy.isImageTranslatorMounted()).toBe(true);
        lazy.setMangaPeekOriginal(false);
        expect(fakeMod.setMangaPeekOriginal).toHaveBeenCalledWith(false);
        lazy.unmountImageTranslator();
        expect(fakeMod.unmountImageTranslator).toHaveBeenCalledOnce();

        // mountMangaEntry: invalid ctx & cancelled mount & valid mount.
        await lazy.mountMangaEntry({isInvalid: true} as never);
        expect(fakeMod.mountMangaEntry).not.toHaveBeenCalled();
        const cancelledManga = lazy.mountMangaEntry({isInvalid: false} as never);
        lazy.unmountMangaEntry();
        await cancelledManga;
        expect(fakeMod.mountMangaEntry).not.toHaveBeenCalled();

        await lazy.mountMangaEntry({isInvalid: false} as never, {});
        expect(fakeMod.mountMangaEntry).toHaveBeenCalledOnce();
        lazy.unmountMangaEntry();
        expect(fakeMod.unmountMangaEntry).toHaveBeenCalled();

        // toggleContextMenuImage sync path (already loaded).
        expect(lazy.toggleContextMenuImage('https://example.com/a.png')).toBe(true);
        expect(fakeMod.toggleContextMenuImage).toHaveBeenCalledWith('https://example.com/a.png');
    });

    it('lazy-loads toggleContextMenuImage asynchronously before initial mount and deduplicates concurrent loads', async () => {
        const fakeMod = {
            subscribeMangaTranslation: vi.fn(() => vi.fn()),
            isImageTranslatorMounted: vi.fn(() => false),
            mountImageTranslator: vi.fn(),
            unmountImageTranslator: vi.fn(),
            mountMangaEntry: vi.fn(async () => undefined),
            unmountMangaEntry: vi.fn(),
            setMangaPeekOriginal: vi.fn(),
            toggleContextMenuImage: vi.fn(() => true),
        };
        vi.doMock('@/src/features/image-translation/public', () => fakeMod);
        const lazy = await import('@/src/app/content/lazyImageTranslation');
        const [toggleRes] = await Promise.all([
            lazy.toggleContextMenuImage('https://example.com/b.png'),
            lazy.mountImageTranslator(),
        ]);
        expect(toggleRes).toBe(true);
        expect(fakeMod.subscribeMangaTranslation).toHaveBeenCalledOnce();
        expect(fakeMod.mountImageTranslator).toHaveBeenCalledOnce();

        // Userscript build short-circuits extension-only dynamic imports cleanly.
        vi.stubEnv('BROWSER', 'userscript');
        await lazy.mountImageTranslator();
        await lazy.mountMangaEntry({isInvalid: false} as never);
        expect(lazy.toggleContextMenuImage('https://example.com/c.png')).toBe(false);
    });

    it('handles async toggleContextMenuImage resolution and rejection in contextMenuCommands', async () => {
        const toggleMock = vi.fn();
        vi.doMock('@/src/app/content/features', () => ({
            autoTranslateEnglishPage: vi.fn(),
            isFullPageTranslationActive: vi.fn(() => false),
            restoreOriginalContent: vi.fn(),
            getTranslationToolbarStatus: vi.fn(),
            getFullPageTranslationDiagnostic: vi.fn(),
            getFullPageTranslationDocumentToken: vi.fn(),
            startAreaTranslationFromContextMenu: vi.fn(),
            startSectionTranslationPicker: vi.fn(),
            translateSelectionFromContextMenu: vi.fn(),
            toggleContextMenuImage: toggleMock,
        }));
        const {handleContextMenuTranslation} = await import('@/src/app/content/contextMenuCommands');
        const caps = {imageTranslation: true, areaTranslation: true} as never;
        const state = {isSiteDisabled: () => false};

        toggleMock.mockResolvedValueOnce(true);
        const okRespond = vi.fn();
        expect(handleContextMenuTranslation({type: 'contextMenuTranslateImage', srcUrl: 'https://a.test/1.png'}, state, caps, okRespond)).toBe(true);
        await vi.waitFor(() => expect(okRespond).toHaveBeenCalledWith({status: 'success'}));

        toggleMock.mockResolvedValueOnce(false);
        const failRespond = vi.fn();
        handleContextMenuTranslation({type: 'contextMenuTranslateImage', srcUrl: 'https://a.test/2.png'}, state, caps, failRespond);
        await vi.waitFor(() => expect(failRespond).toHaveBeenCalledWith({status: 'failed'}));

        toggleMock.mockRejectedValueOnce(new Error('load failed'));
        const errRespond = vi.fn();
        handleContextMenuTranslation({type: 'contextMenuTranslateImage', srcUrl: 'https://a.test/3.png'}, state, caps, errRespond);
        await vi.waitFor(() => expect(errRespond).toHaveBeenCalledWith({status: 'failed'}));
    });
});

describe('renderer batched read/write separation & build-helper cold-start optimizations', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('runs withBilingualRenderCommitBatch re-entrantly, updates containment snapshots, and skips detached wrappers', async () => {
        const {document, window} = parseHTML('<html><body><main><p id="p1">First paragraph.</p><p id="p2">Second paragraph.</p></main></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);
        vi.stubGlobal('Node', window.Node);
        vi.stubGlobal('Element', window.Element);
        vi.stubGlobal('HTMLElement', window.HTMLElement);
        Object.defineProperty(window, 'innerHeight', {configurable: true, value: 500});
        Object.defineProperty(window, 'CSS', {configurable: true, value: {supports: () => true}});
        Object.defineProperty(document.documentElement, 'scrollHeight', {configurable: true, value: 4000});
        Object.defineProperty(window, 'getComputedStyle', {
            configurable: true,
            value: () => ({
                display: 'block',
                writingMode: 'horizontal-tb',
                position: 'static',
                cssFloat: 'none',
                fontFamily: 'Inter, sans-serif',
                blockSize: '24px',
                boxSizing: 'content-box',
                overflow: 'visible',
                overflowY: 'visible',
                height: 'auto',
                getPropertyValue: () => '',
            }),
        });
        Object.defineProperty(window.Element.prototype, 'getBoundingClientRect', {
            configurable: true,
            value: () => ({x: 0, y: 80, left: 0, top: 80, right: 400, bottom: 104, width: 400, height: 24}),
        });

        const renderer = await import('@/src/features/full-page-translation/content/renderer');
        const state = await import('@/src/features/full-page-translation/content/state');

        const p1 = document.getElementById('p1') as HTMLElement;
        const p2 = document.getElementById('p2') as HTMLElement;
        let wrapper1!: HTMLElement;
        let wrapper2!: HTMLElement;

        renderer.withBilingualRenderCommitBatch(() => {
            // Nested re-entrant call must share the outer batch without premature flush.
            renderer.withBilingualRenderCommitBatch(() => {
                wrapper1 = renderer.appendBilingualTranslation(p1, '第一段译文。', {sourceText: 'First paragraph.'});
                Object.defineProperty(wrapper1, 'clientWidth', {configurable: true, value: 400});
                Object.defineProperty(wrapper1, 'clientHeight', {configurable: true, value: 24});
                Object.defineProperty(wrapper1, 'scrollWidth', {configurable: true, value: 400});
                Object.defineProperty(wrapper1, 'scrollHeight', {configurable: true, value: 24});
                state.beginTranslation(p1, 'bilingual', 'content');
                state.setBilingualContent(p1, wrapper1);
                // Not yet contained before outer batch finishes.
                expect(wrapper1.getAttribute('data-fr-rendering-contained')).toBeNull();

                wrapper2 = renderer.appendBilingualTranslation(p2, '第二段译文。', {sourceText: 'Second paragraph.'});
                wrapper2.remove(); // Simulate switching to single-slot mode before batch ends.
            });
        });

        expect(wrapper1.getAttribute('data-fr-rendering-contained')).toBe('true');
        expect(state.getTranslationState(p1)?.bilingualOuterHTML).toContain('data-fr-rendering-contained="true"');
        expect(wrapper2.getAttribute('data-fr-rendering-contained')).toBeNull();

        // refreshBilingualContainmentSnapshot ignores mismatched or untracked nodes cleanly and clones when template is absent.
        state.refreshBilingualContainmentSnapshot(p2, wrapper2);
        state.refreshBilingualContainmentSnapshot(p1, wrapper2);
        const p1State = state.getTranslationState(p1)!;
        p1State.bilingualContentTemplate = undefined;
        state.refreshBilingualContainmentSnapshot(p1, wrapper1);
        expect((p1State.bilingualContentTemplate as HTMLElement | undefined)?.getAttribute('data-fr-rendering-contained')).toBe('true');
        state.restoreTranslation(p1);

        // When every deferred wrapper is detached before batch exit, flush skips layout/containment safely.
        let detachedWrapper!: HTMLElement;
        renderer.withBilingualRenderCommitBatch(() => {
            detachedWrapper = renderer.appendBilingualTranslation(p2, '即将移除。', {sourceText: 'Will detach.'});
            detachedWrapper.remove();
        });
        expect(detachedWrapper.getAttribute('data-fr-rendering-contained')).toBeNull();
    });

    it('invokes wrapBatch in runInFullPageCommitBatch when supplied', async () => {
        const {document, window} = parseHTML('<html><body><p id="target">Hello</p></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);
        const {runInFullPageCommitBatch} = await import('@/src/features/full-page-translation/content/viewportStability');
        const target = document.getElementById('target')!;
        const events: string[] = [];
        const wrapBatch = <T,>(execute: () => T): T => {
            events.push('wrap-start');
            const out = execute();
            events.push('wrap-end');
            return out;
        };
        const value = await runInFullPageCommitBatch(target, () => {
            events.push('commit');
            return 42;
        }, wrapBatch);
        expect(value).toBe(42);
        expect(events).toEqual(['wrap-start', 'commit', 'wrap-end']);
    });

    it('excludes pdf.worker.min.mjs?url from pdf-reader chunk and pools constructable CSSStyleSheet in real shadow-root.mjs', () => {
        const uiConfig: Record<string, any> = {};
        configureExtensionUiChunks([{type: 'unlisted-page', name: 'document'}], uiConfig);
        const groups = uiConfig.build.rolldownOptions.output.codeSplitting.groups as Array<{name: string; test: RegExp}>;
        const pdfReaderGroup = groups.find((group) => group.name === 'pdf-reader')!;
        expect(pdfReaderGroup.test.test('/repo/node_modules/pdfjs-dist/build/pdf.mjs')).toBe(true);
        expect(pdfReaderGroup.test.test('/repo/node_modules/pdfjs-dist/build/pdf.worker.min.mjs?url')).toBe(false);
        expect(pdfReaderGroup.test.test('/repo/node_modules/pdfjs-dist/build/pdf.worker.min.mjs')).toBe(false);

        const plugin = sharedContentScriptBuildPlugin([{type: 'content-script', name: 'content', inputPath: '/repo/entrypoints/content.ts'}], true);
        const realShadowRootSource = readFileSync(
            join(process.cwd(), 'node_modules/wxt/dist/utils/content-script-ui/shadow-root.mjs'),
            'utf8',
        );
        const transformed = plugin.transform.handler(
            realShadowRootSource,
            '/repo/node_modules/wxt/dist/utils/content-script-ui/shadow-root.mjs',
        );
        expect(transformed?.code).toContain('__FLUENTREAD_SHARED_ENTRY_CSS__');
        expect(transformed?.code).toContain('shadow.adoptedStyleSheets');
    });
});
