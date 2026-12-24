import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import './helpers/vueDomFixture';

const vueAppMock = vi.hoisted(() => ({
    createApp: vi.fn(() => ({use: vi.fn(), mount: vi.fn(), unmount: vi.fn()})),
}));
vi.mock('vue', async original => ({
    ...await original<typeof import('vue')>(),
    createApp: vueAppMock.createApp,
}));

vi.mock('webextension-polyfill', () => ({
    default: {
        extension: {inIncognitoContext: false},
        runtime: {
            sendMessage: vi.fn(),
            onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
        },
    },
}));
import {
    createExpressionIndex,
    isReencounterDue,
    matchExpressions,
    reencounterSnapshot,
    reencounterTerm,
    type ReencounterEntry,
} from '@/src/features/vocabulary/domain/reencounter';
import {
    sanitizeVocabularyDocumentSource,
    sanitizeVocabularyVideoSource,
    sanitizeVocabularyVideoUrl,
    vocabularySourceLink,
} from '@/src/features/vocabulary/source';
import {cloneContext, mergeVocabularyContexts, sanitizeVocabularyContext} from '@/src/features/vocabulary/repositorySanitize';
import {createVocabularyBookHandler} from '@/src/features/vocabulary/background/handler';
import {VOCABULARY_BOOK_CHANGED_MESSAGE, VOCABULARY_BOOK_MESSAGE} from '@/src/features/vocabulary/protocol';
import type {VocabularyEntry} from '@/src/features/vocabulary/learningModel';
import {
    mountDocumentReencounter,
    type DocumentReencounterOverlayMount,
} from '@/src/app/document-translation/reencounterRuntime';
import {
    loadReencounterPanel,
    type ReencounterOccurrence,
    type ReencounterScanner,
} from '@/src/features/vocabulary/content/public';

function makeEntry(overrides: Partial<VocabularyEntry> = {}): VocabularyEntry {
    return {
        id: 'v-1',
        identityKey: 'en\u0000ubiquitous',
        sourceLanguage: 'en',
        term: 'ubiquitous',
        normalizedTerm: 'ubiquitous',
        translations: {'zh-Hans': {text: '无处不在的', updatedAt: 1_000}},
        phonetic: '',
        partOfSpeech: 'adj.',
        contexts: [{text: 'Smartphones are ubiquitous today.', pageTitle: 'Tech Article', capturedAt: 1_000}],
        createdAt: 1_000,
        updatedAt: 1_000,
        lastSeenAt: 1_000,
        encounterCount: 1,
        masteryLevel: 2,
        status: 'learning',
        nextReviewAt: 5_000,
        lastReviewedAt: 1_000,
        reviewCount: 1,
        lapseCount: 0,
        schemaVersion: 1,
        ...overrides,
    };
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('enriched re-encounter SRS metadata and unified capture provenance', () => {
    it('computes due/mastery metadata on ReencounterEntry snapshots and list items', () => {
        expect(isReencounterDue(5_000, 6_000)).toBe(true);
        expect(isReencounterDue(5_000, 4_000)).toBe(false);
        expect(isReencounterDue(null, 6_000)).toBe(false);
        expect(isReencounterDue(undefined, 6_000)).toBe(false);

        const dueEntry = makeEntry({nextReviewAt: 5_000, masteryLevel: 2, status: 'learning'});
        expect(reencounterSnapshot(dueEntry, 6_000)).toMatchObject({
            id: 'v-1',
            term: 'ubiquitous',
            status: 'learning',
            masteryLevel: 2,
            nextReviewAt: 5_000,
            due: true,
        });
        expect(reencounterTerm(dueEntry, 4_000)).toMatchObject({
            id: 'v-1',
            term: 'ubiquitous',
            status: 'learning',
            masteryLevel: 2,
            nextReviewAt: 5_000,
            due: false,
        });
        const minimalEntry = makeEntry({
            status: undefined as unknown as VocabularyEntry['status'],
            masteryLevel: undefined as unknown as VocabularyEntry['masteryLevel'],
            nextReviewAt: undefined as unknown as number | null,
        });
        expect(reencounterSnapshot(minimalEntry, 6_000)).toMatchObject({
            status: 'new',
            masteryLevel: 0,
            nextReviewAt: null,
            due: false,
        });
        expect(reencounterTerm(minimalEntry, 6_000)).toMatchObject({
            status: 'new',
            masteryLevel: 0,
            nextReviewAt: null,
            due: false,
        });
    });

    it('supports bilibili and web video provenance plus document provenance on vocabulary contexts', () => {
        expect(sanitizeVocabularyVideoSource({platform: 'bilibili', startMs: 1_000, endMs: 5_000})).toEqual({
            platform: 'bilibili', startMs: 1_000, endMs: 5_000,
        });
        expect(sanitizeVocabularyVideoSource({platform: 'web', startMs: 2_000, endMs: 8_000})).toEqual({
            platform: 'web', startMs: 2_000, endMs: 8_000,
        });
        expect(sanitizeVocabularyVideoUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=5', 'bilibili'))
            .toBe('https://www.bilibili.com/video/BV1xx411c7mD?p=2');
        expect(sanitizeVocabularyVideoUrl('https://www.bilibili.com/video/BV1xx411c7mD/', 'bilibili'))
            .toBe('https://www.bilibili.com/video/BV1xx411c7mD');
        expect(sanitizeVocabularyVideoUrl('https://www.bilibili.com/bangumi/play/ep999', 'bilibili'))
            .toBe('https://www.bilibili.com/bangumi/play/ep999');
        expect(sanitizeVocabularyVideoUrl('https://www.bilibili.com/space/123', 'bilibili')).toBeUndefined();
        expect(sanitizeVocabularyVideoUrl('https://other.com/video/BV1xx411c7mD', 'bilibili')).toBeUndefined();
        expect(sanitizeVocabularyVideoUrl(`https://www.bilibili.com/video/BV1xx411c7mD?p=${'1'.repeat(2040)}`, 'bilibili')).toBeUndefined();
        expect(sanitizeVocabularyVideoUrl('https://course.example.com/lesson/1#old', 'web'))
            .toBe('https://course.example.com/lesson/1');
        expect(sanitizeVocabularyVideoUrl(`https://course.example.com/${'a'.repeat(2040)}`, 'web')).toBeUndefined();
        expect(sanitizeVocabularyVideoUrl(`https://course.example.com/${'中'.repeat(700)}`, 'web')).toBeUndefined();

        expect(vocabularySourceLink({
            sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
            video: {platform: 'bilibili', startMs: 65_000, endMs: 70_000},
        })).toEqual({
            href: 'https://www.bilibili.com/video/BV1xx411c7mD?t=65',
            timeLabel: '01:05–01:10',
            unavailable: false,
        });
        expect(vocabularySourceLink({
            sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
            video: {platform: 'bilibili', startMs: 12_000, endMs: 15_000},
        })).toEqual({
            href: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=12',
            timeLabel: '00:12–00:15',
            unavailable: false,
        });
        expect(vocabularySourceLink({
            sourceUrl: 'https://course.example.com/lesson/1',
            video: {platform: 'web', startMs: 5_000, endMs: 9_000},
        })).toEqual({
            href: 'https://course.example.com/lesson/1#fluentread-video=5000,9000',
            timeLabel: '00:05–00:09',
            unavailable: false,
        });

        expect(sanitizeVocabularyDocumentSource(null)).toBeUndefined();
        expect(sanitizeVocabularyDocumentSource([])).toBeUndefined();
        expect(sanitizeVocabularyDocumentSource({fingerprint: 123})).toBeUndefined();
        expect(sanitizeVocabularyDocumentSource({fingerprint: '   '})).toBeUndefined();
        expect(sanitizeVocabularyDocumentSource({fingerprint: 'x'.repeat(257)})).toBeUndefined();
        expect(sanitizeVocabularyDocumentSource({fingerprint: 'doc-fp-1', page: 4, section: 'Intro'})).toEqual({
            fingerprint: 'doc-fp-1', page: 4, section: 'Intro',
        });
        expect(sanitizeVocabularyDocumentSource({fingerprint: 'doc-fp-1', page: 0, section: ''})).toEqual({
            fingerprint: 'doc-fp-1',
        });

        const ctx1 = sanitizeVocabularyContext({
            text: 'Same sentence.',
            document: {fingerprint: 'doc-fp-1', page: 2, section: 'S1'},
            capturedAt: 100,
        });
        const ctx2 = sanitizeVocabularyContext({
            text: 'Same sentence.',
            document: {fingerprint: 'doc-fp-1', page: 5},
            capturedAt: 200,
        });
        const ctx3 = sanitizeVocabularyContext({
            text: 'Same sentence.',
            document: {fingerprint: 'doc-fp-1'},
            capturedAt: 300,
        });
        expect(ctx1?.document).toEqual({fingerprint: 'doc-fp-1', page: 2, section: 'S1'});
        const merged = mergeVocabularyContexts([ctx1!], [ctx2!, ctx3!]);
        expect(merged).toHaveLength(3);
        const cloned = cloneContext(ctx1!);
        expect(cloned.document).toEqual(ctx1!.document);
        expect(cloned.document).not.toBe(ctx1!.document);
    });

    it('blocks incognito inline SRS review and setMastery in vocabulary background handler', async () => {
        const entry = makeEntry();
        const review = vi.fn(async () => ({entry, log: {id: 'l1'}}));
        const setMastery = vi.fn(async () => ({entry: {...entry, status: 'mastered', masteryLevel: 5}, log: {id: 'l2'}}));
        const handler = createVocabularyBookHandler({
            configReady: Promise.resolve(),
            isVocabularyBookEnabled: () => true,
            isReencounterEnabled: () => true,
            vocabularyBook: {
                list: async () => [entry],
                get: async () => entry,
                getByTerm: async () => entry,
                upsert: async () => entry,
                updateNote: async () => entry,
                review,
                setMastery,
                relearn: async () => ({entry, log: {}}),
                getReviewLogs: async () => [],
                remove: async () => true,
                clear: async () => undefined,
                exportData: async () => ({}),
                importData: async () => ({}),
            },
            broadcastChanged: vi.fn(),
            logOperationFailure: vi.fn(),
        });

        const incognitoReview = await handler.handle(
            {type: VOCABULARY_BOOK_MESSAGE, action: 'review', entryId: 'v-1', rating: 'good'},
            {sender: {tab: {id: 1, incognito: true}}},
        );
        expect(incognitoReview.success).toBe(false);
        const incognitoMastery = await handler.handle(
            {type: VOCABULARY_BOOK_MESSAGE, action: 'setMastery', entryId: 'v-1'},
            {sender: {tab: {id: 1, incognito: true}}},
        );
        expect(incognitoMastery.success).toBe(false);
        expect(review).not.toHaveBeenCalled();
        expect(setMastery).not.toHaveBeenCalled();

        // LOW #15b: isPrivateContext dependency also blocks writes even without sender.tab.incognito
        const privateCtxHandler = createVocabularyBookHandler({
            configReady: Promise.resolve(),
            isVocabularyBookEnabled: () => true,
            isReencounterEnabled: () => true,
            isPrivateContext: () => true,
            vocabularyBook: {
                list: async () => [entry],
                get: async () => entry,
                getByTerm: async () => entry,
                upsert: async () => entry,
                updateNote: async () => entry,
                review,
                setMastery,
                relearn: async () => ({entry, log: {}}),
                getReviewLogs: async () => [],
                remove: async () => true,
                clear: async () => undefined,
                exportData: async () => ({}),
                importData: async () => ({}),
            },
            broadcastChanged: vi.fn(),
            logOperationFailure: vi.fn(),
        });
        expect((await privateCtxHandler.handle({type: VOCABULARY_BOOK_MESSAGE, action: 'review', entryId: 'v-1', rating: 'good'}, {})).success).toBe(false);
        expect((await privateCtxHandler.handle({type: VOCABULARY_BOOK_MESSAGE, action: 'setMastery', entryId: 'v-1'}, {})).success).toBe(false);
        expect((await privateCtxHandler.handle({type: VOCABULARY_BOOK_MESSAGE, action: 'reencounterList'}, {})).success).toBe(false);

        const listResp = await handler.handle(
            {type: VOCABULARY_BOOK_MESSAGE, action: 'reencounterList'},
            {sender: {tab: {id: 1, incognito: false}}},
        ) as {success: true; data: ReencounterEntry[]};
        expect(listResp.success).toBe(true);
        expect(listResp.data[0]).toMatchObject({id: 'v-1', status: 'learning', masteryLevel: 2, due: true});

        const getResp = await handler.handle(
            {type: VOCABULARY_BOOK_MESSAGE, action: 'reencounterGet', entryId: 'v-1'},
            {sender: {tab: {id: 1, incognito: false}}},
        ) as {success: true; data: ReencounterEntry};
        expect(getResp.success).toBe(true);
        expect(getResp.data).toMatchObject({id: 'v-1', status: 'learning', masteryLevel: 2, due: true});
    });

    it('matches saved vocabulary expressions cleanly for VideoSentenceLearning badges', async () => {
        const entries: ReencounterEntry[] = [
            {id: '1', term: 'take for granted', sourceLanguage: 'en', reference: '', savedSentence: '', savedTitle: '', due: true, masteryLevel: 1},
            {id: '2', term: 'ubiquitous', sourceLanguage: 'en', reference: '', savedSentence: '', savedTitle: '', due: false, masteryLevel: 4},
        ];
        const index = createExpressionIndex(entries);
        const matches = matchExpressions('Never take for granted how ubiquitous these tools became, ubiquitous indeed.', index, 16);
        expect(matches.map(m => m.entryId)).toEqual(['1', '2', '2']);
        expect(await loadReencounterPanel()).toBeDefined();
    });
});

describe('document-translation reencounterRuntime lifecycle, scoping, and explicit inline SRS', () => {
    it('scopes highlights to document container, handles explicit inline SRS and sentence save with document provenance, and cleans up', async () => {
        const {document} = parseHTML('<html><head><title>Paper Reader</title></head><body><div id="toolbar">ubiquitous</div><div id="reader"><p id="p1">Smartphones are ubiquitous everywhere.</p></div></body></html>');
        const reader = document.getElementById('reader') as unknown as HTMLElement;
        const toolbar = document.getElementById('toolbar') as unknown as HTMLElement;
        const p1Text = document.getElementById('p1')!.firstChild as unknown as Text;
        const toolbarText = toolbar.firstChild as unknown as Text;

        let enabled = true;
        let configListener: (() => void) | undefined;
        let vocabChangedListener: ((entryId?: string) => void) | undefined;
        let scannerCallbacks: {changed: (occurrences: ReencounterOccurrence[]) => void; open: (occurrence: ReencounterOccurrence) => void} | undefined;
        const setEntries = vi.fn();
        const scannerRefresh = vi.fn();
        const scannerDispose = vi.fn();
        let mountedOverlay: DocumentReencounterOverlayMount | undefined;
        const overlayDispose = vi.fn();

        const entry = makeEntry();
        const reviewedEntry = makeEntry({masteryLevel: 3, status: 'familiar', nextReviewAt: Date.now() + 86_400_000});
        const masteredEntry = makeEntry({masteryLevel: 5, status: 'mastered', nextReviewAt: Date.now() + 86_400_000});

        const sendMessage = vi.fn(async (raw: unknown) => {
            const msg = raw as {action?: string; rating?: string};
            if (msg.action === 'reencounterList') return {success: true, data: [reencounterTerm(entry)]};
            if (msg.action === 'reencounterGet') return {success: true, data: reencounterSnapshot(entry)};
            if (msg.action === 'review') return {success: true, data: {entry: reviewedEntry}};
            if (msg.action === 'setMastery') return {success: true, data: {entry: masteredEntry}};
            if (msg.action === 'upsert') return {success: true, data: entry};
            return {success: false, error: {code: 'invalid-input', message: 'bad'}};
        });
        const patchConfig = vi.fn(async () => undefined);

        const runtime = mountDocumentReencounter({
            root: reader,
            getDocumentContext: () => ({fingerprint: 'pdf-fp-42', page: 7, section: 'epub:2', title: 'Paper.pdf'}),
        }, {
            ready: Promise.resolve(),
            enabled: () => enabled,
            isPrivate: () => false,
            subscribeConfig: listener => {configListener = listener; return () => {configListener = undefined;};},
            sendMessage,
            subscribeVocabularyChanged: listener => {vocabChangedListener = listener; return () => {vocabChangedListener = undefined;};},
            installScanner: (_doc, callbacks): ReencounterScanner => {
                scannerCallbacks = callbacks;
                return {setEntries, refresh: scannerRefresh, dispose: scannerDispose};
            },
            mountOverlay: async opts => {
                mountedOverlay = opts;
                return {dispose: overlayDispose};
            },
            patchConfig,
            getTargetLanguage: () => 'zh-Hans',
        });

        const flush = async () => {for (let i = 0; i < 8; i += 1) await Promise.resolve();};
        await flush();
        expect(setEntries).toHaveBeenCalledTimes(1);

        const insideOcc: ReencounterOccurrence = {
            entry: reencounterTerm(entry),
            sentence: 'Smartphones are ubiquitous everywhere.',
            ranges: [{startContainer: p1Text, startOffset: 16} as unknown as Range],
            root: document as unknown as Document,
        };
        const outsideOcc: ReencounterOccurrence = {
            entry: reencounterTerm(entry),
            sentence: 'ubiquitous',
            ranges: [{startContainer: toolbarText, startOffset: 0} as unknown as Range],
            root: document as unknown as Document,
        };

        // Outside occurrence is ignored; inside occurrence mounts overlay.
        scannerCallbacks!.changed([outsideOcc, insideOcc]);
        await flush();
        expect(mountedOverlay).toBeDefined();
        expect(mountedOverlay!.state.occurrences).toHaveLength(1);

        // Passive scan/open MUST NOT call review, setMastery, or upsert!
        scannerCallbacks!.open(outsideOcc); // ignored
        scannerCallbacks!.open(insideOcc);
        await flush();
        expect(mountedOverlay!.state.saved?.id).toBe('v-1');
        expect(sendMessage.mock.calls.some(([msg]) => ['review', 'setMastery', 'upsert'].includes((msg as {action?: string}).action ?? ''))).toBe(false);

        // Explicit inline SRS Good
        await mountedOverlay!.review('good');
        expect(mountedOverlay!.state.saved?.masteryLevel).toBe(3);
        expect(mountedOverlay!.state.actionNotice).toBe('readingMemory.reencounterReviewed');

        // Explicit inline SRS Mastered
        await mountedOverlay!.review('manual-mastered');
        expect(mountedOverlay!.state.saved?.status).toBe('mastered');

        // Explicit save new sentence with document provenance (MEDIUM #5: translation is '' to preserve existing per-language translations)
        await mountedOverlay!.saveSentence();
        const upsertCall = sendMessage.mock.calls.find(([msg]) => (msg as {action?: string}).action === 'upsert')![0] as {input: {translation: string; context: {document: unknown; text: string; pageTitle: string}}};
        expect(upsertCall.input.translation).toBe('');
        expect(upsertCall.input.context).toMatchObject({
            text: 'Smartphones are ubiquitous everywhere.',
            pageTitle: 'Paper.pdf',
            document: {fingerprint: 'pdf-fp-42', page: 7, section: 'epub:2'},
        });
        expect(mountedOverlay!.state.actionNotice).toBe('readingMemory.reencounterSentenceSaved');

        // Self-initiated vocabulary broadcast does NOT close the open card; external broadcast for another entry closes it
        vocabChangedListener?.('v-1');
        await Promise.resolve();
        expect(mountedOverlay!.state.current).not.toBeNull();
        vocabChangedListener?.('other-entry');
        await Promise.resolve();
        expect(mountedOverlay!.state.current).toBeNull();

        // Refresh while active delegates to scanner.refresh
        runtime.refresh();
        expect(scannerRefresh).toHaveBeenCalledTimes(1);

        // Disable patches config
        await mountedOverlay!.disable();
        expect(patchConfig).toHaveBeenCalledWith({vocabularyReencounterEnabled: false});

        // Config turning off tears down scanner and overlay cleanly
        enabled = false;
        configListener?.();
        expect(scannerDispose).toHaveBeenCalledTimes(1);
        expect(overlayDispose).toHaveBeenCalledTimes(1);

        runtime.dispose();
        expect(configListener).toBeUndefined();
    });

    it('respects incognito isolation and handles load/action errors, pause, and late mounts cleanly', async () => {
        const {document} = parseHTML('<html><body><div id="reader"><p>Text</p></div></body></html>');
        const reader = document.getElementById('reader') as unknown as HTMLElement;
        const pText = reader.querySelector('p')!.firstChild as unknown as Text;

        // Private/incognito context never installs scanner.
        const privateScanner = vi.fn();
        const privateRuntime = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            enabled: () => true,
            isPrivate: () => true,
            subscribeConfig: () => () => undefined,
            installScanner: privateScanner,
        });
        await Promise.resolve();
        expect(privateScanner).not.toHaveBeenCalled();
        privateRuntime.dispose();

        // Error paths on list, open, review, saveSentence, disable, and pause
        let callbacks: {changed: (occurrences: ReencounterOccurrence[]) => void; open: (occurrence: ReencounterOccurrence) => void} | undefined;
        let overlayMount: DocumentReencounterOverlayMount | undefined;
        const entry = makeEntry();
        let mode: 'fail-list' | 'fail-get' | 'ok-get-fail-mutate' = 'fail-list';
        const setEntries = vi.fn();
        const runtime = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            enabled: () => true,
            isPrivate: () => false,
            subscribeConfig: () => () => undefined,
            subscribeVocabularyChanged: () => () => undefined,
            installScanner: (_doc, cb) => {
                callbacks = cb;
                return {setEntries, refresh: vi.fn(), dispose: vi.fn()};
            },
            sendMessage: async raw => {
                const action = (raw as {action?: string}).action;
                if (mode === 'fail-list' && action === 'reencounterList') return {success: false, error: {code: 'storage-error', message: 'list fail'}};
                if (mode === 'fail-get' && action === 'reencounterGet') return {success: false, error: {code: 'storage-error', message: 'get fail'}};
                if (action === 'reencounterGet') return {success: true, data: reencounterSnapshot(entry)};
                throw new Error('mutate fail');
            },
            mountOverlay: async opts => {overlayMount = opts; return {dispose: vi.fn()};},
            patchConfig: async () => {throw new Error('patch fail');},
        });
        const flush = async () => {for (let i = 0; i < 8; i += 1) await Promise.resolve();};
        await flush();
        expect(setEntries).toHaveBeenCalledWith([]);

        const occ: ReencounterOccurrence = {
            entry: reencounterTerm(entry),
            sentence: 'Text',
            ranges: [{startContainer: pText, startOffset: 0} as unknown as Range],
            root: document as unknown as Document,
        };
        mode = 'fail-get';
        callbacks!.changed([occ]);
        callbacks!.open(occ);
        await flush();
        expect(overlayMount!.state.error).toBe('get fail');

        mode = 'ok-get-fail-mutate';
        await overlayMount!.retry();
        expect(overlayMount!.state.saved?.id).toBe('v-1');

        await overlayMount!.review('again');
        expect(overlayMount!.state.actionError).toBe('mutate fail');
        await overlayMount!.saveSentence();
        expect(overlayMount!.state.actionError).toBe('mutate fail');
        await overlayMount!.disable();
        expect(overlayMount!.state.error).toBe('patch fail');

        // Empty sentence save is a safe no-op
        overlayMount!.state.current = {...occ, sentence: '   '};
        await overlayMount!.saveSentence();

        // Pause tears down active scanner/overlay
        overlayMount!.pause();
        expect(overlayMount!.state.paused).toBe(true);
        runtime.dispose();
    });

    it('covers default vocabulary-changed listener and safe teardown when browser runtime is present or absent', async () => {
        const {document} = parseHTML('<html><body><div id="reader"><p>ubiquitous</p></div></body></html>');
        const reader = document.getElementById('reader') as unknown as HTMLElement;
        const listeners: Array<(msg: unknown) => void> = [];
        const removeListener = vi.fn(() => {throw new Error('revoked');});
        vi.stubGlobal('browser', {
            extension: {inIncognitoContext: false},
            runtime: {
                onMessage: {
                    addListener: (fn: (msg: unknown) => void) => {listeners.push(fn);},
                    removeListener,
                },
            },
        });
        const setEntries = vi.fn();
        const sendMessage = vi.fn(async () => ({success: true, data: []}));
        const rt = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            enabled: () => true,
            subscribeConfig: () => () => undefined,
            sendMessage,
            installScanner: () => ({setEntries, refresh: vi.fn(), dispose: vi.fn()}),
            mountOverlay: async () => ({dispose: vi.fn()}),
        });
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
        expect(listeners).toHaveLength(1);
        listeners[0]({type: 'other'});
        listeners[0]({type: 'fluentReadVocabularyBookChanged'});
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
        expect(sendMessage).toHaveBeenCalledTimes(2);
        rt.dispose();
        expect(removeListener).toHaveBeenCalledTimes(1);

        // Absent globalThis.browser gracefully falls back to a no-op unsubscribe
        vi.stubGlobal('browser', undefined);
        const rt2 = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            enabled: () => true,
            subscribeConfig: () => () => undefined,
            sendMessage,
            installScanner: () => ({setEntries, refresh: vi.fn(), dispose: vi.fn()}),
            mountOverlay: async () => ({dispose: vi.fn()}),
        });
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
        rt2.dispose();
        vi.unstubAllGlobals();
    });

    it('covers default overlay mount, default message/config wiring, and stale async lifecycle branches', async () => {
        const {document, window} = parseHTML('<html><head><title>Doc Title</title></head><body><div id="reader"><p id="p1">ubiquitous</p></div></body></html>');
        window.matchMedia = (() => ({matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()})) as unknown as typeof window.matchMedia;
        vi.stubGlobal('document', document);
        vi.stubGlobal('window', window);
        vi.stubGlobal('HTMLElement', window.HTMLElement);
        vi.stubGlobal('Element', window.Element);
        vi.stubGlobal('Node', window.Node);
        vi.stubGlobal('Event', window.Event);
        vi.stubGlobal('MutationObserver', window.MutationObserver);
        vi.stubGlobal('NodeFilter', {SHOW_TEXT: 4});
        vi.stubGlobal('SVGElement', (window as unknown as {SVGElement?: unknown}).SVGElement ?? window.Element);
        const reader = document.getElementById('reader') as unknown as HTMLElement;
        const pText = document.getElementById('p1')!.firstChild as unknown as Text;

        const browserMock = (await import('webextension-polyfill')).default;
        vi.stubGlobal('browser', browserMock);
        const entry = makeEntry();
        const flush = async () => {
            for (let i = 0; i < 8; i += 1) await Promise.resolve();
            await new Promise(resolve => setTimeout(resolve, 0));
            for (let i = 0; i < 8; i += 1) await Promise.resolve();
        };

        // 1. Exercise defaultMountOverlay (normal mount + dispose + double dispose) & defaultSendMessage & default enabled/subscribeConfig/patchConfig
        const {config} = await import('@/src/services/config/store');
        config.on = true;
        config.vocabularyReencounterEnabled = true;
        vi.mocked(browserMock.runtime.sendMessage).mockImplementation(async (raw: unknown) => {
            const msg = raw as {action?: string};
            if (msg.action === 'reencounterList') return {success: true, data: [reencounterTerm(entry)]};
            if (msg.action === 'reencounterGet') return {success: true, data: reencounterSnapshot(entry)};
            return {success: true, data: undefined};
        });
        let cb!: {changed: (occurrences: ReencounterOccurrence[]) => void; open: (occurrence: ReencounterOccurrence) => void};
        const rtDefault = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            isPrivate: () => false,
            installScanner: (_doc, callbacks) => {
                cb = callbacks;
                return {setEntries: vi.fn(), refresh: vi.fn(), dispose: vi.fn()};
            },
        });
        await flush();
        const occ: ReencounterOccurrence = {
            entry: reencounterTerm(entry),
            sentence: 'ubiquitous',
            ranges: [{startContainer: pText, startOffset: 0} as unknown as Range],
            root: document as unknown as Document,
        };
        cb.changed([occ]);
        await vi.waitFor(() => {
            expect(document.getElementById('fluent-read-vocabulary-reencounter')).not.toBeNull();
        });
        // Exercise defaultSubscribeChanged with string entryId and without entryId
        const registeredMsgListener = vi.mocked(browserMock.runtime.onMessage.addListener).mock.calls.at(-1)?.[0] as
            | ((message: unknown) => void)
            | undefined;
        registeredMsgListener?.({type: VOCABULARY_BOOK_CHANGED_MESSAGE, entryId: entry.id});
        registeredMsgListener?.({type: VOCABULARY_BOOK_CHANGED_MESSAGE});
        registeredMsgListener?.({type: 'OTHER_MESSAGE'});
        // Keep current open when same occurrence stays in scoped, then close when it disappears, then empty scoped
        cb.open(occ);
        await flush();
        cb.changed([occ]);
        cb.changed([{...occ, sentence: 'different'}]);
        cb.changed([]);
        // Dispose twice and refresh after dispose
        rtDefault.dispose();
        rtDefault.dispose();
        rtDefault.refresh();
        // Late callback after dispose is ignored
        cb.changed([occ]);

        // 2. Exercise defaultMountOverlay when isCurrent becomes false before/after mount & when mount throws
        let flipBeforeMount = true;
        let lateCb!: {changed: (occurrences: ReencounterOccurrence[]) => void; open: (occurrence: ReencounterOccurrence) => void};
        const rtStaleOverlay = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            enabled: () => true,
            isPrivate: () => false,
            subscribeConfig: () => () => undefined,
            subscribeVocabularyChanged: () => () => undefined,
            sendMessage: async () => ({success: true, data: []}),
            installScanner: (_doc, callbacks) => {
                lateCb = callbacks;
                return {setEntries: vi.fn(), refresh: vi.fn(), dispose: vi.fn()};
            },
        });
        await flush();
        lateCb.changed([occ]);
        if (flipBeforeMount) rtStaleOverlay.dispose(); // isCurrent becomes false before ReencounterPanel resolves (line 99)
        await flush();

        // Mount throws inside defaultMountOverlay try block (catch + overlay.dispose + rethrow caught by ensureOverlay .catch)
        vueAppMock.createApp.mockReturnValueOnce({
            use: vi.fn(() => {throw new Error('mount fail');}),
            mount: vi.fn(),
            unmount: vi.fn(),
        });
        let errCb!: {changed: (occurrences: ReencounterOccurrence[]) => void; open: (occurrence: ReencounterOccurrence) => void};
        const rtThrowOverlay = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            enabled: () => true,
            isPrivate: () => false,
            subscribeConfig: () => () => undefined,
            subscribeVocabularyChanged: () => () => undefined,
            sendMessage: async () => ({success: true, data: []}),
            installScanner: (_doc, callbacks) => {
                errCb = callbacks;
                return {setEntries: vi.fn(), refresh: vi.fn(), dispose: vi.fn()};
            },
        });
        await flush();
        errCb.changed([occ]);
        await flush();
        rtThrowOverlay.dispose();

        // Default dependencies (ready defaults to configReady)
        const rtNoDeps = mountDocumentReencounter({root: reader});
        rtNoDeps.dispose();

        // Rejected readyPromise is caught cleanly without unhandled rejection
        const rtRejectedReady = mountDocumentReencounter({root: reader}, {
            ready: Promise.reject(new Error('ready failed')),
            enabled: () => true,
            isPrivate: () => false,
            subscribeConfig: () => () => undefined,
        });
        await flush();
        rtRejectedReady.dispose();

        // 3. Stale async completions & non-Error rejections across load, open, review, saveSentence, disable, overlay, and vocabChanged
        let vocabListener: (() => void) | undefined;
        let overlayCtrl: DocumentReencounterOverlayMount | undefined;
        let resolveOverlay!: (v: {dispose(): void} | null) => void;
        let resolveSend!: (v: unknown) => void;
        let rejectSend!: (e: unknown) => void;
        let rejectPatch!: (e: unknown) => void;
        const staleDispose = vi.fn();
        const nextSend = () => new Promise((res, rej) => {resolveSend = res; rejectSend = rej;});
        let sendMode: 'deferred' | 'nonError' | 'emptySuccess' | 'ok' = 'deferred';
        let cbs3!: {changed: (occurrences: ReencounterOccurrence[]) => void; open: (occurrence: ReencounterOccurrence) => void};
        const rt3 = mountDocumentReencounter({
            root: reader,
            getDocumentContext: () => ({fingerprint: 'fp-no-page'}),
        }, {
            ready: Promise.resolve(),
            enabled: () => true,
            isPrivate: () => false,
            subscribeConfig: () => () => undefined,
            subscribeVocabularyChanged: fn => {vocabListener = fn; return () => undefined;},
            installScanner: (_doc, callbacks) => {
                cbs3 = callbacks;
                return {setEntries: vi.fn(), refresh: vi.fn(), dispose: vi.fn()};
            },
            sendMessage: async raw => {
                const action = (raw as {action?: string}).action;
                if (sendMode === 'deferred') return nextSend();
                if (sendMode === 'nonError') throw 'raw-string-error';
                if (sendMode === 'emptySuccess') {
                    if (action === 'reencounterGet') return {success: false};
                    return {success: true, data: undefined};
                }
                if (action === 'reencounterGet') return {success: true, data: reencounterSnapshot(entry)};
                return {success: true, data: {}};
            },
            mountOverlay: async opts => {
                overlayCtrl = opts;
                return new Promise(res => {resolveOverlay = res;});
            },
            patchConfig: async () => new Promise((_, rej) => {rejectPatch = rej;}),
        });
        await flush();
        // Trigger stale load resolve + stale load reject via double vocabChanged
        const firstLoadResolve = resolveSend;
        vocabListener?.();
        const secondLoadReject = rejectSend;
        sendMode = 'ok';
        vocabListener?.();
        firstLoadResolve({success: true, data: []});
        secondLoadReject(new Error('old list'));
        await flush();

        // Mount overlay pending -> pause before resolve so mounted.dispose() runs on stale mount!
        cbs3.changed([occ]);
        const pendingOverlayResolve = resolveOverlay;
        // Before opening card, review & saveSentence are safe no-ops
        await overlayCtrl!.review('good');
        await overlayCtrl!.saveSentence();

        // Open with non-Error rejection & empty error message
        sendMode = 'nonError';
        await overlayCtrl!.open(occ);
        expect(overlayCtrl!.state.error).toBe('收藏暂时无法读取');
        sendMode = 'emptySuccess';
        await overlayCtrl!.open(occ);
        expect(overlayCtrl!.state.error).toBe('收藏暂时无法读取');

        // Open deferred then close before resolve / reject
        sendMode = 'deferred';
        const openP1 = overlayCtrl!.open(occ);
        const r1 = resolveSend;
        overlayCtrl!.close();
        r1({success: true, data: reencounterSnapshot(entry)});
        await openP1;
        const openP2 = overlayCtrl!.open(occ);
        const j2 = rejectSend;
        overlayCtrl!.close();
        j2(new Error('stale get'));
        await openP2;

        // Open OK, then exercise review & saveSentence empty data, non-Error throw, vocabChanged while mutating, and stale close during in-flight
        sendMode = 'ok';
        await overlayCtrl!.open(occ);
        await overlayCtrl!.review('good'); // {success: true, data: {}} -> no entry
        sendMode = 'emptySuccess';
        await overlayCtrl!.saveSentence(); // data: undefined, docContext without page/section
        sendMode = 'nonError';
        await overlayCtrl!.review('again');
        expect(overlayCtrl!.state.actionError).toBe('readingMemory.reencounterReviewFailed');
        await overlayCtrl!.saveSentence();
        expect(overlayCtrl!.state.actionError).toBe('readingMemory.reencounterSaveFailed');

        sendMode = 'deferred';
        const revP1 = overlayCtrl!.review('good');
        const rr1 = resolveSend;
        vocabListener?.(); // while state.mutating === true -> does NOT close
        overlayCtrl!.close();
        rr1({success: true, data: {entry}});
        await revP1;

        sendMode = 'ok';
        await overlayCtrl!.open(occ);
        sendMode = 'deferred';
        const revP2 = overlayCtrl!.review('again');
        const rj2 = rejectSend;
        overlayCtrl!.close();
        rj2(new Error('stale rev err'));
        await revP2;

        sendMode = 'ok';
        await overlayCtrl!.open(occ);
        sendMode = 'deferred';
        const saveP1 = overlayCtrl!.saveSentence();
        const sr1 = resolveSend;
        overlayCtrl!.close();
        sr1({success: true, data: entry});
        await saveP1;

        sendMode = 'ok';
        await overlayCtrl!.open(occ);
        sendMode = 'deferred';
        const saveP2 = overlayCtrl!.saveSentence();
        const sj2 = rejectSend;
        overlayCtrl!.close();
        sj2(new Error('stale save err'));
        await saveP2;

        // disable non-Error rejection + after dispose
        const disP1 = overlayCtrl!.disable();
        rejectPatch('raw-patch-err');
        await disP1;
        expect(overlayCtrl!.state.error).toBe('设置保存失败');

        // Pause -> open while inactive is no-op; stale overlay resolve calls dispose; vocabListener while inactive is no-op
        const disP2 = overlayCtrl!.disable();
        const lateRejectPatch = rejectPatch;
        rt3.dispose();
        pendingOverlayResolve({dispose: staleDispose});
        await flush();
        expect(staleDispose).toHaveBeenCalledTimes(1);
        await overlayCtrl!.open(occ);
        vocabListener?.();
        lateRejectPatch(new Error('late patch err'));
        await disP2;

        // Default patchConfig call path via requestConfigPatch
        const rtPatchDefault = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            enabled: () => true,
            isPrivate: () => false,
            subscribeConfig: () => () => undefined,
            subscribeVocabularyChanged: () => () => undefined,
            sendMessage: async () => ({success: true, data: []}),
            installScanner: (_doc, callbacks) => {
                cb = callbacks;
                return {setEntries: vi.fn(), refresh: vi.fn(), dispose: vi.fn()};
            },
            mountOverlay: async opts => {overlayCtrl = opts; return {dispose: vi.fn()};},
        });
        await flush();
        cb.changed([occ]);
        await flush();
        await overlayCtrl!.disable();
        rtPatchDefault.dispose();

        // defaultMountOverlay becomes stale right after app.mount() (line 130)
        const rtLateIsCurrent = mountDocumentReencounter({root: reader}, {
            ready: Promise.resolve(),
            enabled: () => true,
            isPrivate: () => false,
            subscribeConfig: () => () => undefined,
            subscribeVocabularyChanged: () => () => undefined,
            sendMessage: async () => ({success: true, data: []}),
            installScanner: (_doc, callbacks) => {
                cb = callbacks;
                return {setEntries: vi.fn(), refresh: vi.fn(), dispose: vi.fn()};
            },
        });
        await flush();
        const origAppend = document.body.append.bind(document.body);
        const appendSpy = vi.spyOn(document.body, 'append').mockImplementation((...nodes) => {
            origAppend(...nodes);
            rtLateIsCurrent.dispose();
        });
        cb.changed([occ]);
        await vi.waitFor(() => {
            expect(appendSpy).toHaveBeenCalled();
        });
        await flush();
        appendSpy.mockRestore();

        vi.unstubAllGlobals();
    });

    it('mirrors head stylesheets into closed ShadowRoot, scopes CSS.highlights to reader root, and keeps panel open across real scanner rescan on inline SRS', async () => {
        // Preload async ReencounterPanel before installing fake timers so cold-module Vite transform never races timer advancement.
        await loadReencounterPanel();
        vi.useFakeTimers();
        const {document, window} = parseHTML(
            '<html><head><title>Paper</title><link rel="stylesheet" href="doc.css"><style>.doc{color:red}</style></head>'
            + '<body><div id="toolbar">ubiquitous</div><div id="reader"><p id="p1">Smartphones are ubiquitous today.</p></div></body></html>',
        );
        const highlights = new Map<string, Set<Range>>();
        class FakeHighlight extends Set<Range> {}
        Object.assign(window, {
            innerHeight: 800,
            CSS: {highlights},
            Highlight: FakeHighlight,
            getComputedStyle: (el: Element) => ({display: /^(SPAN|EM|STRONG)$/u.test(el.tagName) ? 'inline' : 'block', visibility: 'visible'}),
            matchMedia: () => ({matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()}),
        });
        const origGetBoundingClientRect = window.HTMLElement.prototype.getBoundingClientRect;
        window.HTMLElement.prototype.getBoundingClientRect = () => ({top: 100, bottom: 140, left: 0, right: 200, width: 200, height: 40} as DOMRect);
        document.createRange = (() => {
            const range = {
                startContainer: null as unknown as Text,
                endContainer: null as unknown as Text,
                startOffset: 0,
                endOffset: 0,
                setStart(node: Text, offset: number) {range.startContainer = node; range.startOffset = offset;},
                setEnd(node: Text, offset: number) {range.endContainer = node; range.endOffset = offset;},
                getClientRects: () => [{left: 0, right: 100, top: 100, bottom: 120, width: 100, height: 20}],
                toString: () => range.startContainer.data.slice(range.startOffset, range.endOffset),
            };
            return range;
        }) as unknown as typeof document.createRange;

        let capturedShadow: ShadowRoot | null = null;
        const origAttachShadow = window.HTMLElement.prototype.attachShadow;
        window.HTMLElement.prototype.attachShadow = function (init: ShadowRootInit) {
            const sr = origAttachShadow.call(this, init);
            capturedShadow = sr;
            return sr;
        };

        try {
            vi.stubGlobal('document', document);
            vi.stubGlobal('window', window);
            vi.stubGlobal('HTMLElement', window.HTMLElement);
            vi.stubGlobal('Element', window.Element);
            vi.stubGlobal('Node', window.Node);
            vi.stubGlobal('Event', window.Event);
            vi.stubGlobal('MutationObserver', window.MutationObserver);
            vi.stubGlobal('NodeFilter', {SHOW_TEXT: 4});
            vi.stubGlobal('SVGElement', (window as unknown as {SVGElement?: unknown}).SVGElement ?? window.Element);

            const reader = document.getElementById('reader') as unknown as HTMLElement;
            const p1 = document.getElementById('p1')!;
            let vocabListener: ((entryId?: string) => void) | undefined;
            let overlayMount: DocumentReencounterOverlayMount | undefined;
            let currentEntry = makeEntry({masteryLevel: 2, status: 'learning'});
            const reviewedEntry = makeEntry({masteryLevel: 3, status: 'familiar', nextReviewAt: Date.now() + 86_400_000});

            const sendMessage = vi.fn(async (raw: unknown) => {
                const msg = raw as {action?: string};
                if (msg.action === 'reencounterList') return {success: true, data: [reencounterTerm(currentEntry)]};
                if (msg.action === 'reencounterGet') return {success: true, data: reencounterSnapshot(currentEntry)};
                if (msg.action === 'review') {
                    currentEntry = reviewedEntry;
                    return {success: true, data: {entry: reviewedEntry}};
                }
                return {success: true, data: currentEntry};
            });

            // 1. Verify HIGH #1 stylesheet mirroring & cleanup on defaultMountOverlay
            const rtShadow = mountDocumentReencounter({root: reader}, {
                ready: Promise.resolve(),
                enabled: () => true,
                isPrivate: () => false,
                subscribeConfig: () => () => undefined,
                subscribeVocabularyChanged: () => () => undefined,
                sendMessage,
            });
            await Promise.resolve();
            await vi.advanceTimersByTimeAsync(220);
            for (let i = 0; i < 6; i += 1) await Promise.resolve();
            expect(capturedShadow).not.toBeNull();
            expect(capturedShadow!.querySelector('link[href="doc.css"]')).not.toBeNull();
            expect(capturedShadow!.querySelectorAll('style').length).toBeGreaterThanOrEqual(2);
            for (const type of ['keydown', 'keyup', 'keypress']) {
                const event = new window.Event(type, {bubbles: true, cancelable: true});
                const stopSpy = vi.spyOn(event, 'stopPropagation');
                capturedShadow!.dispatchEvent(event);
                expect(stopSpy).toHaveBeenCalledOnce();
            }
            // Removing a stylesheet from head syncs removal in shadow via MutationObserver
            document.head.querySelector('link[href="doc.css"]')!.remove();
            await Promise.resolve();
            rtShadow.dispose();
            expect(capturedShadow!.querySelector('link[href="doc.css"]')).toBeNull();
            for (const type of ['keydown', 'keyup', 'keypress']) {
                const event = new window.Event(type, {bubbles: true, cancelable: true});
                const stopSpy = vi.spyOn(event, 'stopPropagation');
                capturedShadow!.dispatchEvent(event);
                expect(stopSpy).not.toHaveBeenCalled();
            }

            // 2. Verify MEDIUM #11 (CSS.highlights scoped strictly to #reader) & HIGH #2 (real scanner rescan keeps panel open!)
            currentEntry = makeEntry({masteryLevel: 2, status: 'learning'});
            const rtReal = mountDocumentReencounter({root: reader}, {
                ready: Promise.resolve(),
                enabled: () => true,
                isPrivate: () => false,
                subscribeConfig: () => () => undefined,
                subscribeVocabularyChanged: fn => {vocabListener = fn; return () => {vocabListener = undefined;};},
                sendMessage,
                mountOverlay: async opts => {overlayMount = opts; return {dispose: vi.fn()};},
            });
            await Promise.resolve();
            await vi.advanceTimersByTimeAsync(220);
            for (let i = 0; i < 6; i += 1) await Promise.resolve();

            // Only the occurrence inside #reader is painted into CSS.highlights (toolbar is excluded!)
            const painted = [...(highlights.get('fluentread-vocabulary-reencounter') ?? [])];
            expect(painted).toHaveLength(1);
            expect(reader.contains(painted[0].startContainer)).toBe(true);
            expect(overlayMount!.state.occurrences).toHaveLength(1);

            // Open card and click inline Good review
            await overlayMount!.open(overlayMount!.state.occurrences[0]);
            expect(overlayMount!.state.saved?.masteryLevel).toBe(2);
            await overlayMount!.review('good');
            expect(overlayMount!.state.saved?.masteryLevel).toBe(3);
            expect(overlayMount!.state.actionNotice).toBe('readingMemory.reencounterReviewed');

            // Async VOCABULARY_BOOK_CHANGED_MESSAGE arrives after mutation completes -> triggers real scanner.setEntries() -> clear() -> changed([]) -> 180ms rescan!
            vocabListener?.('v-1');
            for (let i = 0; i < 6; i += 1) await Promise.resolve();
            // Even during transient clear(), the open card MUST NOT slam shut!
            expect(overlayMount!.state.current).not.toBeNull();
            expect(overlayMount!.state.saved?.masteryLevel).toBe(3);
            expect(overlayMount!.state.actionNotice).toBe('readingMemory.reencounterReviewed');

            // Complete the 180ms scanner rescan -> card remains seamlessly open with fresh occurrence & mastery
            await vi.advanceTimersByTimeAsync(220);
            for (let i = 0; i < 6; i += 1) await Promise.resolve();
            expect(overlayMount!.state.current).not.toBeNull();
            expect(overlayMount!.state.occurrences).toHaveLength(1);
            expect(overlayMount!.state.saved?.masteryLevel).toBe(3);
            expect(overlayMount!.state.actionNotice).toBe('readingMemory.reencounterReviewed');

            // External removal of the term closes the card cleanly
            p1.textContent = 'No matching terms remain.';
            vocabListener?.('external-other');
            for (let i = 0; i < 6; i += 1) await Promise.resolve();
            expect(overlayMount!.state.current).toBeNull();

            rtReal.dispose();
        } finally {
            window.HTMLElement.prototype.attachShadow = origAttachShadow;
            window.HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
            vi.useRealTimers();
            vi.unstubAllGlobals();
        }
    });
});
