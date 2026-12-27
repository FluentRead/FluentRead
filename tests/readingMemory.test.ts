import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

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
    PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT,
    PersonalCorrectionError,
    canonicalVideoIdentityFromUrl,
    createDocumentMaterialId,
    createMaterialId,
    createVideoMaterialId,
    emptyCorrectionState,
    lookupPersonalCorrectionBatch,
    type CorrectionQuery,
    type PersonalCorrectionState,
} from '@/src/core/personal-corrections/public';
import {GLOSSARY_LIMITS} from '@/src/core/glossary';
import {LEARNING_SYNC_FORMAT, LEARNING_SYNC_VERSION, validateLearningSyncBundle} from '@/src/core/config/learningSync';
import {PersonalCorrectionService} from '@/src/services/personal-corrections/service';
import type {PersonalCorrectionSnapshot, PersonalCorrectionStore} from '@/src/core/personal-corrections/store';
import {createPersonalCorrectionsClient} from '@/src/services/personal-corrections/client';
import {PERSONAL_CORRECTIONS_MESSAGE} from '@/src/services/personal-corrections/protocol';
import {createPersonalCorrectionHandler} from '@/src/app/background/personalCorrectionRuntime';
import {
    canPromoteToGlossary,
    isReadingMemoryEnabled,
    planGlossaryPromotion,
    promoteTermToGlossary,
    resolvePersonalCorrection,
    resolvePersonalCorrectionBatch,
    type GlossaryPromotionConfigSnapshot,
} from '@/src/services/reading-memory/public';
import {createDiscourseContext} from '@/src/services/translation/context/discourse';
import {
    commitConfirmedPageDiscourse,
    preparePageDiscourseContext,
    resetPageDiscourseContext,
} from '@/src/services/translation/context/pageDiscourse';
import {createDocumentSegmentTranslator, type DocumentTranslationGateway} from '@/src/features/document-translation/services/translation';
import {createPersonalCorrectionController} from '@/src/features/personal-corrections/controller';
import {getVideoLearningSource, getVideoMaterialId} from '@/src/features/video-subtitle/content/learningSource';
import {
    buildAdjacentVideoSubtitleContext,
    subscribeVideoReadingMemoryChanges,
    translateVideoSubtitleWithMemory,
} from '@/src/features/video-subtitle/content/readingMemory';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {Config} from '@/src/core/config/model';
import {services, servicesType} from '@/src/core/config/catalog';
import {attachTranslationGlossaryContext} from '@/src/services/translation/requestSnapshot';
import type {TranslationSingleRequestMessage} from '@/src/services/translation/types';

function createMemoryStore(initial: PersonalCorrectionState = emptyCorrectionState()): PersonalCorrectionStore {
    let snapshot: PersonalCorrectionSnapshot = {state: structuredClone(initial), undo: []};
    return {
        async read() {
            return {value: structuredClone(snapshot), expected: snapshot.state.revision};
        },
        async write(expected, next) {
            if (expected !== snapshot.state.revision) return false;
            snapshot = structuredClone(next);
            return true;
        },
    };
}

function emptyGlossaryConfig(overrides: Partial<GlossaryPromotionConfigSnapshot> = {}): GlossaryPromotionConfigSnapshot {
    return {
        glossaryEnabled: false,
        glossaryLibraries: [],
        documentGlossaryIds: null,
        videoGlossaryIds: null,
        ...overrides,
    };
}

afterEach(() => {
    resetPageDiscourseContext();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('canonical cross-surface reading memory material IDs and batch matching', () => {
    it('builds E2EE-sync-compatible material IDs for documents and videos and isolates namespaces', () => {
        const docId = createDocumentMaterialId('sha256-pdf-fingerprint-001');
        const videoId = createVideoMaterialId('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        const webId = createMaterialId('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        expect(docId).toMatch(/^material-[a-f0-9]{64}$/);
        expect(videoId).toMatch(/^material-[a-f0-9]{64}$/);
        expect(docId).not.toBe(videoId);
        expect(videoId).not.toBe(webId);
        expect(() => createDocumentMaterialId('')).toThrow(PersonalCorrectionError);
        expect(() => createDocumentMaterialId('   ')).toThrow(PersonalCorrectionError);
        expect(() => createDocumentMaterialId('x'.repeat(513))).toThrow(PersonalCorrectionError);
        expect(() => createDocumentMaterialId(123 as unknown as string)).toThrow(PersonalCorrectionError);
        expect(() => createVideoMaterialId('')).toThrow(PersonalCorrectionError);
        expect(() => createVideoMaterialId('x'.repeat(2049))).toThrow(PersonalCorrectionError);
        expect(() => createVideoMaterialId(null as unknown as string)).toThrow(PersonalCorrectionError);

        // Must pass cloud learningSync validation untouched.
        const bundle = validateLearningSyncBundle({
            format: LEARNING_SYNC_FORMAT,
            version: LEARNING_SYNC_VERSION,
            personalCorrections: {
                version: 1,
                revision: 2,
                projects: [],
                memberships: [],
                entries: [
                    {
                        id: '11111111-1111-4111-8111-111111111111',
                        scope: {kind: 'material', id: docId, label: 'paper.pdf'},
                        source: 'Transformer',
                        translation: '变换器',
                        sourceLanguage: 'en',
                        targetLanguage: 'zh-Hans',
                        context: 'Section 1',
                        revision: 1,
                    },
                    {
                        id: '22222222-2222-4222-8222-222222222222',
                        scope: {kind: 'material', id: videoId, label: 'Lecture'},
                        source: 'Attention',
                        translation: '注意力',
                        sourceLanguage: 'en',
                        targetLanguage: 'zh-Hans',
                        context: '',
                        revision: 2,
                    },
                ],
            },
        });
        expect(bundle.personalCorrections?.entries).toHaveLength(2);
    });

    it('canonicalizes YouTube, Bilibili, X, and generic web video URLs consistently', () => {
        expect(canonicalVideoIdentityFromUrl('https://youtu.be/dQw4w9WgXcQ?t=42')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        expect(canonicalVideoIdentityFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        expect(canonicalVideoIdentityFromUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        expect(canonicalVideoIdentityFromUrl('https://www.youtube.com/watch?v=bad')).toBeNull();
        expect(canonicalVideoIdentityFromUrl('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333')).toBe('https://www.bilibili.com/video/BV1xx411c7mD');
        expect(canonicalVideoIdentityFromUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=3&t=12')).toBe('https://www.bilibili.com/video/BV1xx411c7mD?p=3');
        expect(canonicalVideoIdentityFromUrl('https://www.bilibili.com/bangumi/play/ep12345?from=search')).toBe('https://www.bilibili.com/bangumi/play/ep12345');
        expect(canonicalVideoIdentityFromUrl('https://www.bilibili.com/')).toBeNull();
        expect(canonicalVideoIdentityFromUrl('https://twitter.com/alice/status/99999/video/2?s=20')).toBe('https://x.com/alice/status/99999/video/2');
        expect(canonicalVideoIdentityFromUrl('https://x.com/home')).toBeNull();
        expect(canonicalVideoIdentityFromUrl('https://user:pass@course.example.com/lesson/1#fluentread-video=100,200')).toBe('https://course.example.com/lesson/1');
        expect(canonicalVideoIdentityFromUrl('chrome-extension://abc/page.html')).toBeNull();
        expect(canonicalVideoIdentityFromUrl('not a url')).toBeNull();

        const {document} = parseHTML('<html><head><title>B站课程</title></head><body><video></video></body></html>');
        const video = document.querySelector('video') as unknown as HTMLMediaElement;
        expect(getVideoLearningSource(video, new URL('https://www.bilibili.com/video/BV1xx411c7mD?p=2'), document as unknown as Document)).toEqual({
            platform: 'bilibili',
            sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
            title: 'B站课程',
        });
        expect(getVideoLearningSource(video, new URL('https://www.bilibili.com/'), document as unknown as Document).sourceUrl).toBeUndefined();
        expect(getVideoMaterialId('https://youtu.be/dQw4w9WgXcQ?t=10')).toBe(createVideoMaterialId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
        expect(getVideoMaterialId('invalid-url')).toBeNull();
    });

    it('supports bounded lookupPersonalCorrectionBatch up to 64 queries', () => {
        const materialId = createDocumentMaterialId('doc-batch-1');
        const state: PersonalCorrectionState = {
            version: 1,
            revision: 1,
            projects: [],
            memberships: [],
            entries: [{
                id: '11111111-1111-4111-8111-111111111111',
                scope: {kind: 'material', id: materialId, label: 'Doc'},
                source: 'Token',
                translation: '词元',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: 'Ch1',
                revision: 1,
            }],
        };
        const queries: CorrectionQuery[] = [
            {source: 'Token', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: 'Ch1', materialId},
            {source: 'Other', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: 'Ch1', materialId},
        ];
        const results = lookupPersonalCorrectionBatch(state, queries);
        expect(results[0].exact?.translation).toBe('词元');
        expect(results[1].exact).toBeUndefined();
        expect(lookupPersonalCorrectionBatch(state, [])).toEqual([]);
        const tooMany = Array.from({length: PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT + 1}, () => queries[0]);
        expect(() => lookupPersonalCorrectionBatch(state, tooMany)).toThrow(PersonalCorrectionError);
        expect(() => lookupPersonalCorrectionBatch(state, null as unknown as CorrectionQuery[])).toThrow(PersonalCorrectionError);
    });
});

describe('background personalCorrectionRuntime server-side video guard and lookupBatch IPC', () => {
    it('accepts server-derived video materialId and blocks spoofed materialId or incognito', async () => {
        const store = createMemoryStore();
        const service = new PersonalCorrectionService(store);
        let enabled = true;
        const changed = vi.fn(async () => undefined);
        const handler = createPersonalCorrectionHandler({
            service,
            extensionId: 'ext-1',
            isExtensionUrl: url => url.startsWith('chrome-extension://ext-1/'),
            privateContext: () => false,
            enabled: () => enabled,
            changed,
        });
        const ytSender = {
            sender: {
                id: 'ext-1',
                url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=99',
                tab: {id: 7, incognito: false},
            },
        };
        const ytVideoId = createVideoMaterialId('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        const otherVideoId = createVideoMaterialId('https://www.youtube.com/watch?v=aaaaaaaaaaa');

        const saveOk = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                scope: {kind: 'material', id: ytVideoId, label: 'YouTube Video'},
                source: 'Neural network',
                translation: '神经网络',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, ytSender);
        expect(saveOk).toMatchObject({success: true});

        const batchOk = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'lookupBatch',
            queries: [
                {source: 'Neural network', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytVideoId},
                {source: 'Missing', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytVideoId},
            ],
        }, ytSender) as {success: true; data: Array<{exact?: {translation: string}}>};
        expect(batchOk.success).toBe(true);
        expect(batchOk.data[0].exact?.translation).toBe('神经网络');
        expect(batchOk.data[1].exact).toBeUndefined();

        // Spoofed video ID must be rejected server-side.
        const spoofed = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'lookupBatch',
            queries: [{source: 'Neural network', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: otherVideoId}],
        }, ytSender);
        expect(spoofed).toEqual({success: false, error: '校订材料与当前页面不一致'});

        // Incognito must be blocked.
        const incognitoResp = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'lookupBatch',
            queries: [{source: 'Neural network', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytVideoId}],
        }, {sender: {...ytSender.sender, tab: {id: 7, incognito: true}}});
        expect(incognitoResp).toEqual({success: false, error: '当前上下文无法访问个人校订'});

        // Batch exceeding limit must fail cleanly.
        const oversized = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'lookupBatch',
            queries: Array.from({length: PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT + 1}, () => ({source: 'A', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytVideoId})),
        }, ytSender);
        expect(oversized).toMatchObject({success: false});

        // Empty batch returns empty array; disabled returns empty results without leaking data.
        const emptyBatch = await handler.handle({type: PERSONAL_CORRECTIONS_MESSAGE, action: 'lookupBatch', queries: []}, ytSender);
        expect(emptyBatch).toEqual({success: true, data: []});
        enabled = false;
        const disabledBatch = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'lookupBatch',
            queries: [{source: 'Neural network', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytVideoId}],
        }, ytSender);
        expect(disabledBatch).toEqual({success: true, data: [{suggestions: [], conflicts: []}]});

        // Client lookupBatch sends correct message and times out with lookup message.
        vi.useFakeTimers();
        const client = createPersonalCorrectionsClient(() => ({
            sendMessage: () => new Promise(() => undefined),
            onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
        }));
        const pending = client.lookupBatch([]);
        const caught = pending.catch(error => error);
        await vi.advanceTimersByTimeAsync(1600);
        expect(await caught).toMatchObject({message: '个人校订查询超时'});

        const workingClient = createPersonalCorrectionsClient(() => ({
            sendMessage: async () => ({success: true, data: [{suggestions: [], conflicts: []}]}),
            onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
        }));
        expect(await workingClient.lookupBatch([
            {source: 'A', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytVideoId},
        ])).toEqual([{suggestions: [], conflicts: []}]);
    });

    it('handles project membership checks for video materialIds and non-video sender URLs', async () => {
        const store = createMemoryStore();
        const service = new PersonalCorrectionService(store);
        const handler = createPersonalCorrectionHandler({
            service,
            extensionId: 'ext-1',
            isExtensionUrl: url => url.startsWith('chrome-extension://ext-1/'),
            privateContext: () => false,
            enabled: () => true,
            changed: async () => undefined,
        });
        const ytSender = {
            sender: {id: 'ext-1', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', tab: {id: 1, incognito: false}},
        };
        const ytVideoId = createVideoMaterialId('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        const created = await handler.handle({type: PERSONAL_CORRECTIONS_MESSAGE, action: 'createProject', label: 'ML Course'}, ytSender) as {success: true; data: {id: string; label: string}};
        // Before joining project, save to project scope fails.
        const rejected = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                scope: {kind: 'project', id: created.data.id, label: created.data.label},
                source: 'Gradient',
                translation: '梯度',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, ytSender);
        expect(rejected).toEqual({success: false, error: '请先明确选择当前材料的校订项目'});
        // Select project for video materialId then save succeeds.
        await handler.handle({type: PERSONAL_CORRECTIONS_MESSAGE, action: 'selectProject', materialId: ytVideoId, projectId: created.data.id}, ytSender);
        const saved = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                scope: {kind: 'project', id: created.data.id, label: created.data.label},
                source: 'Gradient',
                translation: '梯度',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, ytSender);
        expect(saved).toMatchObject({success: true});
        // file:// URL has null videoIdentity -> only web materialId allowed.
        const fileSender = {sender: {id: 'ext-1', url: 'file:///tmp/notes.html', tab: {id: 2, incognito: false}}};
        const fileId = createMaterialId('file:///tmp/notes.html');
        const fileLookup = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'lookupBatch',
            queries: [{source: 'A', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: fileId}],
        }, fileSender);
        expect(fileLookup).toEqual({success: true, data: [{suggestions: [], conflicts: []}]});
    });
});

describe('shared reading-memory service: lookup, glossary promotion, and discourse seeding', () => {
    it('enforces enabled, incognito, userscript, abort, and chunking rules for resolvePersonalCorrection(Batch)', async () => {
        const materialId = createDocumentMaterialId('doc-rm-1');
        const query: CorrectionQuery = {source: 'Cache', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId};
        expect(isReadingMemoryEnabled({on: true, personalCorrectionsEnabled: true})).toBe(true);
        expect(isReadingMemoryEnabled({on: true, personalCorrectionsEnabled: false})).toBe(false);
        expect(isReadingMemoryEnabled({on: false, personalCorrectionsEnabled: true})).toBe(false);

        const lookup = vi.fn(async () => ({
            exact: {
                id: '11111111-1111-4111-8111-111111111111',
                scope: {kind: 'material' as const, id: materialId, label: 'Doc'},
                source: 'Cache',
                translation: '缓存',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
                revision: 1,
            },
            suggestions: [],
            conflicts: [],
        }));
        const lookupBatch = vi.fn(async (queries: readonly CorrectionQuery[]) => queries.map(item => ({
            exact: item.source === 'Hit' ? {
                id: '11111111-1111-4111-8111-111111111111',
                scope: {kind: 'material' as const, id: materialId, label: 'Doc'},
                source: 'Hit',
                translation: '命中',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
                revision: 1,
            } : undefined,
            suggestions: [],
            conflicts: [],
        })));
        const client = {lookup, lookupBatch};

        // Userscript & incognito & disabled return undefined without calling client.
        expect(await resolvePersonalCorrection(query, {client, isUserscript: true, enabled: () => true, privateContext: () => false})).toBeUndefined();
        expect(await resolvePersonalCorrection(query, {client, isUserscript: false, enabled: () => true, privateContext: () => true})).toBeUndefined();
        expect(await resolvePersonalCorrection(query, {client, isUserscript: false, enabled: () => false, privateContext: () => false})).toBeUndefined();
        expect(lookup).not.toHaveBeenCalled();

        // Happy path
        const hit = await resolvePersonalCorrection(query, {client, isUserscript: false, enabled: () => true, privateContext: () => false});
        expect(hit?.exact?.translation).toBe('缓存');

        // Abort before call, during call, and after call
        const aborted = new AbortController();
        aborted.abort();
        await expect(resolvePersonalCorrection(query, {client, signal: aborted.signal})).rejects.toMatchObject({name: 'AbortError'});
        await expect(resolvePersonalCorrectionBatch([query], {client, signal: aborted.signal})).rejects.toMatchObject({name: 'AbortError'});

        const midAbort = new AbortController();
        const abortingClient = {
            lookup: vi.fn(async () => {midAbort.abort(); throw new Error('network');}),
            lookupBatch: vi.fn(async () => {midAbort.abort(); throw new Error('network');}),
        };
        await expect(resolvePersonalCorrection(query, {client: abortingClient, enabled: () => true, privateContext: () => false, signal: midAbort.signal})).rejects.toMatchObject({name: 'AbortError'});

        const postAbort = new AbortController();
        const postAbortClient = {
            lookup: vi.fn(async () => {postAbort.abort(); return {suggestions: [], conflicts: []};}),
            lookupBatch: vi.fn(async () => {postAbort.abort(); return [{suggestions: [], conflicts: []}];}),
        };
        await expect(resolvePersonalCorrection(query, {client: postAbortClient, enabled: () => true, privateContext: () => false, signal: postAbort.signal})).rejects.toMatchObject({name: 'AbortError'});
        await expect(resolvePersonalCorrectionBatch([query], {client: postAbortClient, enabled: () => true, privateContext: () => false, signal: postAbort.signal})).rejects.toMatchObject({name: 'AbortError'});

        // Non-abort error degrades gracefully to undefined.
        const failingClient = {
            lookup: vi.fn(async () => {throw new Error('offline');}),
            lookupBatch: vi.fn(async () => {throw new Error('offline');}),
        };
        expect(await resolvePersonalCorrection(query, {client: failingClient, enabled: () => true, privateContext: () => false})).toBeUndefined();
        expect(await resolvePersonalCorrectionBatch([query], {client: failingClient, enabled: () => true, privateContext: () => false})).toEqual([undefined]);

        // Mid-flight disable drops late result.
        let toggle = true;
        const lateDisableClient = {
            lookup: vi.fn(async () => {toggle = false; return {suggestions: [], conflicts: []};}),
            lookupBatch: vi.fn(async () => {toggle = false; return [{suggestions: [], conflicts: []}];}),
        };
        expect(await resolvePersonalCorrection(query, {client: lateDisableClient, enabled: () => toggle, privateContext: () => false})).toBeUndefined();
        toggle = true;
        expect(await resolvePersonalCorrectionBatch([query, query], {client: lateDisableClient, enabled: () => toggle, privateContext: () => false})).toEqual([undefined, undefined]);

        // Empty batch, disabled batch, and multi-chunk (>512) batch
        expect(await resolvePersonalCorrectionBatch([], {client, enabled: () => true, privateContext: () => false})).toEqual([]);
        expect(await resolvePersonalCorrectionBatch([query], {client, enabled: () => false, privateContext: () => false})).toEqual([undefined]);
        const manySize = PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT + 6;
        const hitIndex = PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT + 4;
        const manyQueries = Array.from({length: manySize}, (_, index) => ({...query, source: index === hitIndex ? 'Hit' : `Miss ${index}`}));
        const chunked = await resolvePersonalCorrectionBatch(manyQueries, {client, enabled: () => true, privateContext: () => false});
        expect(lookupBatch).toHaveBeenCalledTimes(2);
        expect(chunked).toHaveLength(manySize);
        expect(chunked[hitIndex]?.exact?.translation).toBe('命中');

        // Abort between chunks & mid-chunk disable across >4 chunks
        let chunkToggle = true;
        const twoChunkAbort = new AbortController();
        const chunkAbortClient = {
            lookup,
            lookupBatch: vi.fn(async (slice: readonly CorrectionQuery[]) => {
                twoChunkAbort.abort();
                return slice.map(() => ({suggestions: [], conflicts: []}));
            }),
        };
        await expect(resolvePersonalCorrectionBatch(manyQueries, {client: chunkAbortClient, enabled: () => true, privateContext: () => false, signal: twoChunkAbort.signal})).rejects.toMatchObject({name: 'AbortError'});
        const chunkDisableClient = {
            lookup,
            lookupBatch: vi.fn(async (slice: readonly CorrectionQuery[]) => {
                chunkToggle = false;
                return slice.map(() => ({suggestions: [], conflicts: []}));
            }),
        };
        const disabledChunked = await resolvePersonalCorrectionBatch(manyQueries, {client: chunkDisableClient, enabled: () => chunkToggle, privateContext: () => false});
        expect(disabledChunked).toHaveLength(manySize);
        expect(disabledChunked.every(item => item === undefined)).toBe(true);

        const secondChunkFailAbort = new AbortController();
        let batchCalls = 0;
        const secondFailClient = {
            lookup,
            lookupBatch: vi.fn(async (slice: readonly CorrectionQuery[]) => {
                batchCalls += 1;
                if (batchCalls === 2) {secondChunkFailAbort.abort(); throw new Error('boom');}
                return slice.map(() => ({suggestions: [], conflicts: []}));
            }),
        };
        await expect(resolvePersonalCorrectionBatch(manyQueries, {client: secondFailClient, enabled: () => true, privateContext: () => false, signal: secondChunkFailAbort.signal})).rejects.toMatchObject({name: 'AbortError'});

        // exactOnly forwarding & bounded 4-way concurrent IPC chunking across 5 chunks
        expect(PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT).toBe(512);
        const fiveChunks = Array.from({length: PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT * 4 + 1}, (_, index) => ({
            ...query, source: `Q-${index}`,
        }));
        let active = 0;
        let maxActive = 0;
        const resolvers: Array<() => void> = [];
        const concurrentClient = {
            lookup,
            lookupBatch: vi.fn((slice: readonly CorrectionQuery[], opts?: {exactOnly?: boolean}) => {
                expect(opts).toEqual({exactOnly: true});
                active += 1;
                maxActive = Math.max(maxActive, active);
                return new Promise<Array<{exact?: {id: string; scope: {kind: 'material'; id: string; label: string}; source: string; translation: string; sourceLanguage: string; targetLanguage: string; context: string; revision: number}; suggestions: []; conflicts: []}>>(resolve => {
                    resolvers.push(() => {
                        active -= 1;
                        resolve(slice.map(item => ({suggestions: [], conflicts: [], ...(item.source === 'Q-2048' ? {exact: {id: 'id-1', scope: {kind: 'material' as const, id: item.materialId, label: 'Doc'}, source: item.source, translation: '末尾命中', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', revision: 1}} : {})})));
                    });
                });
            }),
        };
        const concurrentPromise = resolvePersonalCorrectionBatch(fiveChunks, {
            client: concurrentClient,
            enabled: () => true,
            privateContext: () => false,
            exactOnly: true,
        });
        await Promise.resolve();
        expect(maxActive).toBe(4);
        while (resolvers.length > 0) {
            const batch = resolvers.splice(0, resolvers.length);
            batch.forEach(done => done());
            await Promise.resolve();
            await Promise.resolve();
        }
        const concurrentResult = await concurrentPromise;
        expect(concurrentClient.lookupBatch).toHaveBeenCalledTimes(5);
        expect(concurrentResult).toHaveLength(fiveChunks.length);
        expect(concurrentResult[2048]?.exact?.translation).toBe('末尾命中');
        expect(maxActive).toBe(4);
    });

    it('plans and commits cross-surface glossary promotions cleanly', async () => {
        expect(canPromoteToGlossary('Token', '词元')).toBe(true);
        expect(canPromoteToGlossary('', '词元')).toBe(false);
        expect(canPromoteToGlossary('a'.repeat(GLOSSARY_LIMITS.termLength + 1), '短')).toBe(false);

        expect(planGlossaryPromotion({source: ' ', target: 'x'}, emptyGlossaryConfig())).toEqual({ok: false, reason: 'empty'});
        expect(planGlossaryPromotion({source: 'a'.repeat(201), target: 'x'}, emptyGlossaryConfig())).toEqual({ok: false, reason: 'too-long'});

        // Creates a new general library and includes it in explicit documentGlossaryIds / videoGlossaryIds.
        const docPlan = planGlossaryPromotion(
            {source: 'Attention', target: '注意力', sourceLanguage: 'en', targetLanguage: 'zh-Hans', surface: 'document'},
            emptyGlossaryConfig({documentGlossaryIds: ['existing-lib']}),
        );
        expect(docPlan.ok).toBe(true);
        if (docPlan.ok) {
            expect(docPlan.action).toBe('added');
            expect(docPlan.patch.glossaryEnabled).toBe(true);
            expect(docPlan.patch.documentGlossaryIds).toEqual(['existing-lib', docPlan.libraryId]);
        }

        // Reuses matching library and updates overlapping term (case-insensitive overlap).
        const baseConfig = emptyGlossaryConfig({
            glossaryEnabled: true,
            glossaryLibraries: docPlan.ok ? docPlan.patch.glossaryLibraries : [],
            videoGlossaryIds: [],
        });
        const unchanged = planGlossaryPromotion(
            {source: 'Attention', target: '注意力', sourceLanguage: 'en', targetLanguage: 'zh-Hans', surface: 'video'},
            baseConfig,
        );
        expect(unchanged.ok && unchanged.action).toBe('unchanged');
        expect(unchanged.ok && unchanged.patch.videoGlossaryIds).toEqual([docPlan.ok ? docPlan.libraryId : '']);

        const updated = planGlossaryPromotion(
            {source: 'attention', target: '注意力机制', sourceLanguage: 'en', targetLanguage: 'zh-Hans', libraryId: docPlan.ok ? docPlan.libraryId : undefined},
            baseConfig,
        );
        expect(updated.ok && updated.action).toBe('updated');
        expect(updated.ok && updated.entry.target).toBe('注意力机制');

        // Reuses any eligible domain-less library if default-named one does not exist.
        const fallbackLibPlan = planGlossaryPromotion(
            {source: 'Embedding', target: '嵌入', sourceLanguage: 'en', targetLanguage: 'zh-Hans'},
            emptyGlossaryConfig({
                glossaryEnabled: true,
                glossaryLibraries: [{id: 'custom-1', name: 'My Terms', enabled: true, sourceLanguage: '', targetLanguage: '', domains: [], entries: []}],
            }),
        );
        expect(fallbackLibPlan.ok && fallbackLibPlan.libraryId).toBe('custom-1');

        // Rejects when library count or entry count limits are reached.
        const fullLibraries = Array.from({length: GLOSSARY_LIMITS.libraries}, (_, index) => ({
            id: `lib-${index}`,
            name: `Lib ${index}`,
            enabled: true,
            sourceLanguage: 'fr',
            targetLanguage: 'de',
            domains: ['example.com'],
            entries: [],
        }));
        expect(planGlossaryPromotion({source: 'Token', target: '词元', sourceLanguage: 'en', targetLanguage: 'zh-Hans'}, emptyGlossaryConfig({glossaryLibraries: fullLibraries}))).toEqual({ok: false, reason: 'limit-exceeded'});

        const fullEntries = Array.from({length: GLOSSARY_LIMITS.entriesPerLibrary}, (_, index) => ({
            id: `term-${index}`,
            source: `word-${index}`,
            target: `词-${index}`,
            caseSensitive: false,
        }));
        expect(planGlossaryPromotion(
            {source: 'Overflow', target: '溢出', libraryId: 'full-lib'},
            emptyGlossaryConfig({glossaryLibraries: [{id: 'full-lib', name: 'Full', enabled: true, sourceLanguage: '', targetLanguage: '', domains: [], entries: fullEntries}]}),
        )).toEqual({ok: false, reason: 'limit-exceeded'});

        // promoteTermToGlossary commits patch, skips redundant writes when unchanged, blocks userscript/incognito.
        const patchConfig = vi.fn(async () => undefined);
        await expect(promoteTermToGlossary({source: 'A', target: '甲'}, {isUserscript: true, patchConfig})).rejects.toThrow();
        await expect(promoteTermToGlossary({source: 'A', target: '甲'}, {isUserscript: false, privateContext: () => true, patchConfig})).rejects.toThrow();

        const emptyResult = await promoteTermToGlossary({source: '', target: '甲'}, {isUserscript: false, privateContext: () => false, getConfig: () => emptyGlossaryConfig(), patchConfig});
        expect(emptyResult.ok).toBe(false);
        expect(patchConfig).not.toHaveBeenCalled();

        const addedResult = await promoteTermToGlossary({source: 'Token', target: '词元'}, {isUserscript: false, privateContext: () => false, getConfig: () => emptyGlossaryConfig(), patchConfig});
        expect(addedResult.ok).toBe(true);
        expect(patchConfig).toHaveBeenCalledTimes(1);

        patchConfig.mockClear();
        const noopConfig = emptyGlossaryConfig({
            glossaryEnabled: true,
            glossaryLibraries: addedResult.ok ? addedResult.patch.glossaryLibraries : [],
        });
        await promoteTermToGlossary({source: 'Token', target: '词元'}, {isUserscript: false, privateContext: () => false, getConfig: () => noopConfig, patchConfig});
        expect(patchConfig).not.toHaveBeenCalled();
    });

    it('wires pageDiscourse user_confirmed precedence for confirmed corrections', () => {
        const discourse = createDiscourseContext();
        discourse.replace('mat-1', 'en->zh', [
            {id: '0', section: 'sec-1', source: 'The kernel schedules threads.', position: 'p1'},
            {id: '1', section: 'sec-1', source: 'The kernel manages memory.', position: 'p2'},
        ], '0');
        discourse.prepare('0', ['The kernel schedules threads.']).commit(['内核调度线程。'], true);
        const nextTicket = discourse.prepare('1', ['The kernel manages memory.']);
        expect(nextTicket.context).toContain('"kind":"user_confirmed"');
        expect(nextTicket.context).toContain('内核调度线程。');

        // pageDiscourse.ts commit(..., true) & commitConfirmedPageDiscourse
        const {document} = parseHTML('<html><body><article><h1>Intro</h1><p id="p1">The kernel schedules threads.</p><p id="p2">The kernel manages memory.</p></article></body></html>');
        const p1 = document.getElementById('p1') as unknown as Element;
        const p2 = document.getElementById('p2') as unknown as Element;
        commitConfirmedPageDiscourse(p1, '   ', 'ignored', 'lang-1');
        commitConfirmedPageDiscourse(p1, 'The kernel schedules threads.', '内核调度线程。'); // no active key -> safe no-op
        const first = preparePageDiscourseContext(p1, ['The kernel schedules threads.'], 'lang-1');
        first.commit(['机器译文'], false);
        // Confirmed correction overrides machine translation in active scope!
        commitConfirmedPageDiscourse(p1, 'The kernel schedules threads.', '内核调度线程。');
        const second = preparePageDiscourseContext(p2, ['The kernel manages memory.'], 'lang-1');
        expect(second.context).toContain('"kind":"user_confirmed"');
        expect(second.context).toContain('内核调度线程。');

        const detached = document.createElement('p') as unknown as Element;
        commitConfirmedPageDiscourse(detached, 'Text', '译文', 'lang-1');
        preparePageDiscourseContext(detached, ['Text'], 'lang-1').commit(['译文'], true);
    });
});

describe('cross-surface integrations: document gateway, controller promotion, and video subtitleContext broker', () => {
    it('applies document personal corrections before provider dispatch without calling provider cache and seeds user_confirmed discourse', async () => {
        const translateText = vi.fn(async (source: string) => `MT:${source}`);
        const translateTextBatch = vi.fn(async (sources: string[]) => sources.map(source => `MT:${source}`));
        const lookupPersonalCorrections = vi.fn(async (queries: readonly CorrectionQuery[]) => queries.map(query => (
            query.source === 'The kernel boots first.' ? {translation: '内核最先启动。'} : undefined
        )));
        const gateway: DocumentTranslationGateway = {
            waitUntilReady: () => undefined,
            getDefaultService: () => 'openai',
            getDefaultModel: () => 'gpt-4o-mini',
            supportsBatch: () => false,
            lookupPersonalCorrections,
            translateText,
            translateTextBatch,
        };
        const translate = createDocumentSegmentTranslator(gateway);
        const prepared: Array<{discourseContext?: string}> = [];
        const result = await translate([
            {id: 0, source: 'The kernel boots first.', contextLabel: 'Chapter 1'},
            {id: 1, source: 'The kernel manages memory.', contextLabel: 'Chapter 1'},
        ], {
            fileName: 'os.pdf',
            materialId: 'raw-doc-fingerprint',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            enableAIContext: true,
            onRequestPrepared: info => prepared.push(info),
        });

        expect(result).toEqual(['内核最先启动。', 'MT:The kernel manages memory.']);
        // Provider must ONLY be called for segment 1 (never for personal-correction hit segment 0!).
        expect(translateText).toHaveBeenCalledTimes(1);
        expect(translateText.mock.calls[0]?.[0]).toBe('The kernel manages memory.');
        expect(lookupPersonalCorrections).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({
                    source: 'The kernel boots first.',
                    context: 'Chapter 1',
                    materialId: createDocumentMaterialId('raw-doc-fingerprint'),
                }),
            ]),
            undefined,
        );
        // Segment 1 received segment 0's personal correction as user_confirmed discourse evidence!
        expect(prepared[0]?.discourseContext).toContain('"kind":"user_confirmed"');
        expect(prepared[0]?.discourseContext).toContain('内核最先启动。');

        // Graceful fallback if lookupPersonalCorrections rejects.
        const failingGateway: DocumentTranslationGateway = {
            ...gateway,
            lookupPersonalCorrections: vi.fn(async () => {throw new Error('ipc down');}),
            translateText: vi.fn(async (source: string) => `Fallback:${source}`),
        };
        const fallbackResult = await createDocumentSegmentTranslator(failingGateway)(
            [{id: 0, source: 'Hello'}],
            {fileName: 'a.txt', materialId: createDocumentMaterialId('fp2'), sourceLanguage: 'en', targetLanguage: 'zh-Hans'},
        );
        expect(fallbackResult).toEqual(['Fallback:Hello']);
    });

    it('wires Glossary promotion in PersonalCorrectionController', async () => {
        const promoteGlossary = vi.fn(async () => ({
            ok: true as const,
            action: 'added' as 'added' | 'updated' | 'unchanged',
            libraryId: 'glossary-1',
            entry: {id: 'term-1', source: 'Token', target: '词元', caseSensitive: false},
            patch: {glossaryEnabled: true, glossaryLibraries: []},
        }));
        const controller = createPersonalCorrectionController({
            readPair: () => null,
            listVisiblePairs: () => [],
            refreshVisible: () => undefined,
            promoteGlossary,
        }, () => true);

        controller.state.source = 'Token';
        controller.state.draft = '词元';
        controller.state.sourceLanguage = 'en';
        controller.state.targetLanguage = 'zh-Hans';
        expect(controller.canPromote()).toBe(true);
        await controller.promoteToGlossary();
        expect(promoteGlossary).toHaveBeenCalledWith({
            source: 'Token',
            target: '词元',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            surface: 'web',
        });
        expect(controller.state.notice).toBe('readingMemory.promotedToGlossary');

        promoteGlossary.mockResolvedValueOnce({
            ok: true as const,
            action: 'unchanged' as const,
            libraryId: 'glossary-1',
            entry: {id: 'term-1', source: 'Token', target: '词元', caseSensitive: false},
            patch: {glossaryEnabled: true, glossaryLibraries: []},
        });
        await controller.promoteToGlossary();
        expect(controller.state.notice).toBe('readingMemory.alreadyInGlossary');

        // Handles limit-exceeded, rejection, and non-promotable inputs cleanly while clearing stale notices.
        controller.state.notice = '已保存';
        promoteGlossary.mockResolvedValueOnce({ok: false, reason: 'limit-exceeded'} as never);
        await controller.promoteToGlossary();
        expect(controller.state.error).toBe('readingMemory.promoteLimitExceeded');
        expect(controller.state.notice).toBe('');

        controller.state.notice = '已保存';
        promoteGlossary.mockRejectedValueOnce(new Error('storage failed'));
        await controller.promoteToGlossary();
        expect(controller.state.error).toBe('storage failed');
        expect(controller.state.notice).toBe('');

        promoteGlossary.mockResolvedValueOnce({ok: false, reason: 'empty'} as never);
        await controller.promoteToGlossary();
        expect(controller.state.error).toBe('readingMemory.promoteFailed');
        expect(controller.state.notice).toBe('');

        promoteGlossary.mockClear();
        await controller.promoteToGlossary('a'.repeat(201), '太长');
        expect(promoteGlossary).not.toHaveBeenCalled();

        // Ignores late promotion completion after controller disposal
        let activeFlag = true;
        let resolveLate!: (value: unknown) => void;
        const lateController = createPersonalCorrectionController({
            readPair: () => null,
            listVisiblePairs: () => [],
            refreshVisible: () => undefined,
            promoteGlossary: () => new Promise(resolve => {resolveLate = resolve;}) as never,
        }, () => activeFlag);
        lateController.state.source = 'Token';
        lateController.state.draft = '词元';
        const pendingPromote = lateController.promoteToGlossary();
        activeFlag = false;
        resolveLate({ok: true, action: 'added', libraryId: 'g1', entry: {id: 't1', source: 'Token', target: '词元', caseSensitive: false}, patch: {}});
        await pendingPromote;
        expect(lateController.state.notice).toBe('');
    });

    it('allows prompt-based AI broker requests to carry subtitleContext when glossaryContext is video', async () => {
        const cfg = new Config();
        cfg.service = services.openai;
        cfg.token[services.openai] = 'sk-test';
        cfg.model[services.openai] = 'gpt-4o-mini';
        cfg.enableAIContext = false;
        cfg.useCache = false;
        const captured: Array<{pageContext?: string; subtitleContext?: string}> = [];
        const broker = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => cfg,
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: ({sourceLanguage, targetLanguage} = {}) => ({
                sourceLanguage: sourceLanguage || 'en',
                targetLanguage: targetLanguage || 'zh-Hans',
            }),
            resolveConfiguredModel: (selected, custom) => selected || custom || 'gpt-4o-mini',
            buildTranslationCacheKey: identity => JSON.stringify(identity),
            endpointResolver: {
                resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://api.openai.test/v1/chat/completions'}),
                aiSdkTransportProfile: 'default',
            },
            promptBuilder: {
                buildPageSummaryPrompt: pageContext => pageContext,
                buildPageSummarySystemPrompt: () => 'summary',
            },
            serviceTypes: servicesType,
            cache: {
                get: async () => null,
                set: async () => true,
                clear: async () => undefined,
                cleanup: async () => undefined,
            },
            providers: {
                [services.openai]: async (message) => {
                    captured.push({pageContext: message.pageContext, subtitleContext: message.subtitleContext});
                    return '你好世界';
                },
            },
        });
        const request: TranslationSingleRequestMessage = attachTranslationGlossaryContext({
            origin: 'Hello world',
            context: 'Video',
            glossaryContext: 'video',
            subtitleContext: '[cue 1 | 00:00:00 --> 00:00:02]\nWelcome everyone.',
        }, {context: 'video', pageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'});

        const translated = await broker.translateWithCache(request);
        expect(translated).toBe('你好世界');
        expect(captured[0]?.pageContext).toContain('<subtitle_context>');
        expect(captured[0]?.pageContext).toContain('Welcome everyone.');
    });

    it('resolves video reading memory before provider, attaches adjacent subtitle context, and subscribes to invalidation', async () => {
        const cues = [
            {text: 'First line.', startMs: 0, durationMs: 2_000},
            {text: 'Target line.', startMs: 2_000, durationMs: 2_500},
            {text: 'Next line.', startMs: 4_500, durationMs: 2_000},
        ];
        expect(buildAdjacentVideoSubtitleContext([], 'Target line.')).toBeUndefined();
        expect(buildAdjacentVideoSubtitleContext(cues, 'Not present.')).toBeUndefined();
        const adj = buildAdjacentVideoSubtitleContext(cues, 'Target line.');
        expect(adj).toContain('First line.');
        expect(adj).toContain('Next line.');

        const translate = vi.fn(async () => '机器译文');
        const resolveCorrection = vi.fn<typeof resolvePersonalCorrection>(async () => ({
            exact: {
                id: '11111111-1111-4111-8111-111111111111',
                scope: {kind: 'material' as const, id: createVideoMaterialId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), label: 'Video'},
                source: 'Target line.',
                translation: '个人视频译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
                revision: 1,
            },
            suggestions: [],
            conflicts: [],
        }));

        // Target-language text skips memory & provider.
        expect(await translateVideoSubtitleWithMemory('已经是中文句子', undefined, undefined, {
            getHref: () => 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            getSourceLanguageFallback: () => 'auto',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => cues,
            translate,
            resolveCorrection,
        })).toBe('已经是中文句子');
        expect(translate).not.toHaveBeenCalled();

        // Personal correction hit returns immediately without calling provider!
        expect(await translateVideoSubtitleWithMemory('Target line.', undefined, undefined, {
            getHref: () => 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => cues,
            translate,
            resolveCorrection,
        })).toBe('个人视频译文');
        expect(translate).not.toHaveBeenCalled();

        // Miss forwards adjacent subtitleContext; non-video URL skips memory lookup & calls 3-arg translate when no cues.
        resolveCorrection.mockResolvedValueOnce({exact: undefined, suggestions: [], conflicts: []});
        expect(await translateVideoSubtitleWithMemory('Target line.', undefined, 'en', {
            getHref: () => 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            getSourceLanguageFallback: () => '',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => cues,
            translate,
            resolveCorrection,
        })).toBe('机器译文');
        expect(translate).toHaveBeenLastCalledWith('Target line.', undefined, 'en', {subtitleContext: expect.stringContaining('First line.')});

        translate.mockClear();
        expect(await translateVideoSubtitleWithMemory('Solo line.', undefined, undefined, {
            getHref: () => 'file:///local.mp4',
            getSourceLanguageFallback: () => '',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            translate,
            resolveCorrection,
        })).toBe('机器译文');
        expect(translate).toHaveBeenLastCalledWith('Solo line.', undefined, undefined);

        // Subscription guard for userscript vs extension
        const mockSub = vi.fn(() => () => undefined);
        const noopUnsub = subscribeVideoReadingMemoryChanges(() => undefined, mockSub, true);
        noopUnsub();
        expect(mockSub).not.toHaveBeenCalled();
        const unsub = subscribeVideoReadingMemoryChanges(() => undefined, mockSub, false);
        unsub();
        expect(mockSub).toHaveBeenCalledTimes(1);

        // SourceLanguage fallback chain reaches 'auto' when both explicit & fallback are empty
        resolveCorrection.mockClear().mockResolvedValueOnce({exact: undefined, suggestions: [], conflicts: []});
        await translateVideoSubtitleWithMemory('Fallback auto.', undefined, undefined, {
            getHref: () => 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            getSourceLanguageFallback: () => '',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            translate,
            resolveCorrection,
        });
        expect(resolveCorrection).toHaveBeenCalledWith(expect.objectContaining({sourceLanguage: 'auto'}), expect.anything());
    });

    it('covers edge branches across matching, background async disable, controller dispose, document batch dedup, and readingMemory defaults', async () => {
        // 1. matching.ts:48 YouTube non-watch / non-shorts path -> null
        expect(canonicalVideoIdentityFromUrl('https://www.youtube.com/feed/subscriptions')).toBeNull();

        // 2. personalCorrectionRuntime.ts:83 enabled() flips false while lookupBatch is awaiting service
        let asyncEnabled = true;
        const slowStore: PersonalCorrectionStore = {
            async read() {
                await Promise.resolve();
                asyncEnabled = false;
                return {value: {state: emptyCorrectionState(), undo: []}, expected: 0};
            },
            async write() {return true;},
        };
        const asyncHandler = createPersonalCorrectionHandler({
            service: new PersonalCorrectionService(slowStore),
            extensionId: 'ext-1',
            isExtensionUrl: url => url.startsWith('chrome-extension://ext-1/'),
            privateContext: () => false,
            enabled: () => asyncEnabled,
            changed: async () => undefined,
        });
        const ytId = createVideoMaterialId('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        const raceRes = await asyncHandler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'lookupBatch',
            queries: [{source: 'A', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId}],
        }, {sender: {id: 'ext-1', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', tab: {id: 1, incognito: false}}});
        expect(raceRes).toEqual({success: true, data: [{suggestions: [], conflicts: []}]});

        // 3. controller.ts:162 isActive flips false while promoteToGlossary is in-flight
        let finishPromote!: () => void;
        let controllerActive = true;
        const controller = createPersonalCorrectionController({
            readPair: () => null,
            listVisiblePairs: () => [],
            refreshVisible: () => undefined,
            promoteGlossary: async () => new Promise(resolve => {
                finishPromote = () => resolve({ok: true, action: 'added', libraryId: 'lib', entry: {id: 'e', source: 'Term', target: '术语', caseSensitive: false}, patch: {glossaryEnabled: true, glossaryLibraries: []}});
            }),
        }, () => controllerActive);
        controller.state.source = 'Term';
        controller.state.draft = '术语';
        const promoting = controller.promoteToGlossary();
        controllerActive = false;
        finishPromote();
        await promoting;
        expect(controller.state.notice).toBe('');

        // 4. document-translation/services/translation.ts:528, 532, 535 (duplicate segments, pre-filled segment, empty sourceLanguage)
        const docLookup = vi.fn(async (queries: readonly CorrectionQuery[]) => queries.map(() => undefined));
        const gateway: DocumentTranslationGateway = {
            waitUntilReady: () => undefined,
            getDefaultService: () => 'openai',
            getDefaultModel: () => 'gpt-4o-mini',
            supportsBatch: () => true,
            translateText: async s => `T:${s}`,
            translateTextBatch: async ss => ss.map(s => `T:${s}`),
            lookupPersonalCorrections: docLookup,
        };
        const translator = createDocumentSegmentTranslator(gateway);
        const segments = [
            {id: 0, source: 'Same line', contextLabel: 'Sec'},
            {id: 1, source: 'Same line', contextLabel: 'Sec'},
            {id: 2, source: 'Already done', contextLabel: 'Sec'},
        ];
        const out1 = await translator(segments, {
            fileName: 'dup.txt',
            materialId: 'fp-dup',
            sourceLanguage: '',
            targetLanguage: 'zh-Hans',
            initialTranslations: ['', '', '已有译文'],
        });
        expect(out1[0]).toBe('T:Same line');
        expect(docLookup).toHaveBeenCalledTimes(1);
        expect(docLookup.mock.calls[0][0]).toHaveLength(1);
        expect(docLookup.mock.calls[0][0][0].sourceLanguage).toBe('auto');

        // All segments already translated -> lookupCandidates.length === 0
        docLookup.mockClear();
        const out2 = await translator(segments, {
            fileName: 'dup.txt',
            materialId: 'fp-dup',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            initialTranslations: ['译1', '译2', '译3'],
        });
        expect(out2).toEqual(['译1', '译2', '译3']);
        expect(docLookup).not.toHaveBeenCalled();

        // 5. readingMemory.ts defaults & mid-loop abort/disable branches
        const browserMock = (await import('webextension-polyfill')).default;
        vi.stubGlobal('browser', browserMock);
        vi.mocked(browserMock.runtime.sendMessage).mockResolvedValue({success: true, data: {suggestions: [], conflicts: []}});
        // Default options (uses default privateContext & enabled -> returns undefined when default config has personalCorrectionsEnabled=false)
        expect(await resolvePersonalCorrection({
            source: 'DefaultOpt', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId,
        })).toBeUndefined();
        // translateVideoSubtitleWithMemory without custom resolveCorrection uses default resolvePersonalCorrection
        expect(await translateVideoSubtitleWithMemory('Default lookup.', undefined, 'en', {
            getHref: () => 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            translate: async () => '默认翻译',
        })).toBe('默认翻译');
        expect(await resolvePersonalCorrection(
            {source: 'A', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId},
            {enabled: () => true, privateContext: () => false, isUserscript: false},
        )).toEqual({suggestions: [], conflicts: []});
        vi.mocked(browserMock.runtime.sendMessage).mockResolvedValue({success: true, data: [{suggestions: [], conflicts: []}]});
        expect(await resolvePersonalCorrectionBatch(
            [{source: 'A', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId}],
            {enabled: () => true, privateContext: () => false, isUserscript: false},
        )).toEqual([{suggestions: [], conflicts: []}]);

        // Chunked batch (>512): abort before chunk 2, and disable before chunk 2
        const bigQueries = Array.from({length: PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT + 1}, (_, i) => ({
            source: `S${i}`, sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId,
        }));
        const abortCtrl = new AbortController();
        let chunkCall = 0;
        const abortClient = {
            lookup: vi.fn(),
            lookupBatch: vi.fn(async (slice: readonly CorrectionQuery[]) => {
                chunkCall += 1;
                if (chunkCall === 1) abortCtrl.abort();
                return slice.map(() => ({suggestions: [], conflicts: []}));
            }),
        };
        await expect(resolvePersonalCorrectionBatch(bigQueries, {
            enabled: () => true, privateContext: () => false, isUserscript: false, signal: abortCtrl.signal, client: abortClient,
        })).rejects.toThrow();

        // Abort/disable in worker header when 5th chunk is pulled (4 workers run chunks 0..3 first)
        const fiveBigQueries = Array.from({length: PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT * 4 + 1}, (_, i) => ({
            source: `F${i}`, sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId,
        }));
        let checks = 0;
        let fakeAborted = false;
        const fakeSignal = {get aborted() {return fakeAborted;}} as AbortSignal;
        const abortOnNextLoopClient = {
            lookup: vi.fn(),
            lookupBatch: vi.fn(async (slice: readonly CorrectionQuery[]) => slice.map(() => ({suggestions: [], conflicts: []}))),
        };
        await expect(resolvePersonalCorrectionBatch(fiveBigQueries, {
            enabled: () => {
                checks += 1;
                if (checks === 6) fakeAborted = true;
                return true;
            },
            privateContext: () => false,
            isUserscript: false,
            signal: fakeSignal,
            client: abortOnNextLoopClient,
        })).rejects.toThrow();

        let enabledChecks = 0;
        const disableOnLoop2 = await resolvePersonalCorrectionBatch(fiveBigQueries, {
            enabled: () => {
                enabledChecks += 1;
                return enabledChecks <= 6;
            },
            privateContext: () => false,
            isUserscript: false,
            client: abortOnNextLoopClient,
        });
        expect(disableOnLoop2).toHaveLength(fiveBigQueries.length);
        expect(disableOnLoop2.every(item => item === undefined)).toBe(true);

        // End-to-end exactOnly through client -> personalCorrectionRuntime -> service strips discarded suggestions/conflicts
        const exactStore = createMemoryStore();
        const exactService = new PersonalCorrectionService(exactStore);
        await exactService.save({
            scope: {kind: 'material', id: ytId, label: 'Video'},
            source: 'The quick brown fox jumps over the lazy dog',
            translation: '敏捷的棕色狐狸跳过懒狗',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            context: '',
        });
        await exactService.save({
            scope: {kind: 'material', id: ytId, label: 'Video'},
            source: 'Conflict sentence',
            translation: '译法一',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            context: '',
        });
        await exactService.save({
            scope: {kind: 'material', id: ytId, label: 'Video'},
            source: 'Conflict sentence',
            translation: '译法二',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            context: '',
        });
        const ipcHandler = createPersonalCorrectionHandler({
            service: exactService,
            extensionId: 'ext-exact',
            isExtensionUrl: url => url.startsWith('chrome-extension://ext-exact/'),
            privateContext: () => false,
            enabled: () => true,
            changed: async () => undefined,
        });
        const exactClient = createPersonalCorrectionsClient(() => ({
            sendMessage: (message) => Promise.resolve(ipcHandler.handle(message as never, {
                sender: {id: 'ext-exact', url: 'chrome-extension://ext-exact/document-translation.html'},
            })),
            onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
        }));
        const exactBatch = await exactClient.lookupBatch([
            {source: 'The quick brown fox jumps over the lazy dog', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId},
            {source: 'The quick brown fox jumps over the lazy dog!', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId},
            {source: 'Conflict sentence', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId},
        ], {exactOnly: true});
        expect(exactBatch[0]?.exact?.translation).toBe('敏捷的棕色狐狸跳过懒狗');
        expect(exactBatch[0]?.suggestions).toEqual([]);
        expect(exactBatch[1]).toEqual({suggestions: [], conflicts: []});
        expect(exactBatch[2]).toEqual({suggestions: [], conflicts: []});
        const fullBatch = await exactClient.lookupBatch([
            {source: 'The quick brown fox jumps over the lazy dog!', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId},
            {source: 'Conflict sentence', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: ytId},
        ]);
        expect(fullBatch[0]?.suggestions.length).toBeGreaterThan(0);
        expect(fullBatch[1]?.conflicts).toHaveLength(2);

        // promoteTermToGlossary default isUserscript, getConfig, and patchConfig (runtimeMessages)
        vi.mocked(browserMock.runtime.sendMessage).mockResolvedValue({success: true});
        await expect(promoteTermToGlossary({
            source: 'Attention', target: '注意力', sourceLanguage: 'en', targetLanguage: 'zh-Hans', surface: 'web',
        }, {privateContext: () => false})).rejects.toThrow();
        vi.unstubAllGlobals();
    });

    it('covers review fixes: auto-language glossary isolation, disabled library re-enable commit, unsaved doc personalCorrectionMaterialId guard, save ID ownership check, and Bilibili/course platform reading memory', async () => {
        // MEDIUM #8a: from='auto' MUST NOT match a Japanese-only library
        const jaOnlyCfg: GlossaryPromotionConfigSnapshot = {
            glossaryEnabled: true,
            documentGlossaryIds: [],
            videoGlossaryIds: [],
            glossaryLibraries: [{
                id: 'ja-lib',
                name: 'Japanese Terms',
                enabled: true,
                sourceLanguage: 'ja',
                targetLanguage: 'zh-Hans',
                domains: [],
                entries: [],
            }],
        };
        const autoPlan = planGlossaryPromotion({
            source: 'Attention',
            target: '注意力',
            sourceLanguage: 'auto',
            targetLanguage: 'zh-Hans',
            surface: 'web',
        }, jaOnlyCfg);
        expect(autoPlan.ok).toBe(true);
        if (autoPlan.ok) {
            expect(autoPlan.libraryId).not.toBe('ja-lib');
            expect(autoPlan.patch.glossaryLibraries).toHaveLength(2);
        }

        // MEDIUM #8b: re-enabling a disabled library commits patch even when term entry is unchanged
        const disabledLibCfg: GlossaryPromotionConfigSnapshot = {
            glossaryEnabled: true,
            documentGlossaryIds: [],
            videoGlossaryIds: [],
            glossaryLibraries: [{
                id: 'disabled-lib',
                name: 'Paused Lib',
                enabled: false,
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                domains: [],
                entries: [{id: 'e1', source: 'Attention', target: '注意力', caseSensitive: false}],
            }],
        };
        const patchConfig = vi.fn(async () => undefined);
        const reEnabled = await promoteTermToGlossary({
            source: 'Attention',
            target: '注意力',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            libraryId: 'disabled-lib',
            surface: 'web',
        }, {
            isUserscript: false,
            privateContext: () => false,
            getConfig: () => disabledLibCfg,
            patchConfig,
        });
        expect(reEnabled.ok).toBe(true);
        if (reEnabled.ok) expect(reEnabled.action).toBe('unchanged');
        expect(patchConfig).toHaveBeenCalledTimes(1);

        // MEDIUM #6: unsaved document passes personalCorrectionMaterialId: undefined and NEVER collides on document:1
        const lookupMock = vi.fn(async (queries: readonly CorrectionQuery[]) => queries.map(() => ({translation: 'SHOULD NOT HIT'})));
        const docTranslator = createDocumentSegmentTranslator({
            waitUntilReady: () => undefined,
            getDefaultService: () => 'openai',
            getDefaultModel: () => 'gpt-4o-mini',
            supportsBatch: () => false,
            translateText: async s => `MT:${s}`,
            translateTextBatch: async ss => ss.map(s => `MT:${s}`),
            lookupPersonalCorrections: lookupMock,
        });
        const unsavedOut = await docTranslator([{id: 0, source: 'Unsaved line.'}], {
            fileName: 'unsaved.txt',
            materialId: 'document:1',
            personalCorrectionMaterialId: undefined,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        });
        expect(unsavedOut).toEqual(['MT:Unsaved line.']);
        expect(lookupMock).not.toHaveBeenCalled();

        const savedDocId = createDocumentMaterialId('history-doc-42');
        const savedOut = await docTranslator([{id: 0, source: 'Saved line.'}], {
            fileName: 'saved.txt',
            materialId: 'document:1',
            personalCorrectionMaterialId: savedDocId,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        });
        expect(savedOut).toEqual(['SHOULD NOT HIT']);
        expect(lookupMock).toHaveBeenCalledWith([expect.objectContaining({materialId: savedDocId})], undefined);

        // LOW #15a: non-extension content script cannot overwrite an existing record owned by another material or unjoined project
        const store = createMemoryStore();
        const service = new PersonalCorrectionService(store);
        const handler = createPersonalCorrectionHandler({
            service,
            extensionId: 'ext-1',
            isExtensionUrl: url => url.startsWith('chrome-extension://ext-1/'),
            privateContext: () => false,
            enabled: () => true,
            changed: async () => undefined,
        });
        const extSender = {sender: {id: 'ext-1', url: 'chrome-extension://ext-1/options.html', tab: {id: 1, incognito: false}}};
        const pageSender = {sender: {id: 'ext-1', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', tab: {id: 2, incognito: false}}};
        const pageVideoId = createVideoMaterialId('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
        const victimMatId = createDocumentMaterialId('victim-doc');

        const victimSaved = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                scope: {kind: 'material', id: victimMatId, label: 'Victim Doc'},
                source: 'Secret term',
                translation: '原译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, extSender) as {success: true; data: {record: {id: string; revision: number}}};

        const spoofMaterialOverwrite = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                id: victimSaved.data.record.id,
                expectedRevision: victimSaved.data.record.revision,
                scope: {kind: 'material', id: pageVideoId, label: 'Video'},
                source: 'Secret term',
                translation: '篡改译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, pageSender);
        expect(spoofMaterialOverwrite).toEqual({success: false, error: '校订材料与当前页面不一致'});

        // Unjoined project existing record overwrite is also rejected
        const proj = await handler.handle({type: PERSONAL_CORRECTIONS_MESSAGE, action: 'createProject', label: 'Private Proj'}, extSender) as {success: true; data: {id: string; label: string}};
        const projSaved = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                scope: {kind: 'project', id: proj.data.id, label: proj.data.label},
                source: 'Project term',
                translation: '项目译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, extSender) as {success: true; data: {record: {id: string; revision: number}}};

        const spoofProjOverwrite = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                id: projSaved.data.record.id,
                expectedRevision: projSaved.data.record.revision,
                scope: {kind: 'material', id: pageVideoId, label: 'Video'},
                source: 'Project term',
                translation: '篡改项目译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, pageSender);
        expect(spoofProjOverwrite).toEqual({success: false, error: '请先明确选择当前材料的校订项目'});

        // Legitimate update of own material record succeeds
        const ownSaved = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                scope: {kind: 'material', id: pageVideoId, label: 'Video'},
                source: 'Own term',
                translation: '初始译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, pageSender) as {success: true; data: {record: {id: string; revision: number}}};
        const ownUpdate = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                id: ownSaved.data.record.id,
                expectedRevision: ownSaved.data.record.revision,
                scope: {kind: 'material', id: pageVideoId, label: 'Video'},
                source: 'Own term',
                translation: '更新译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, pageSender);
        expect(ownUpdate).toMatchObject({success: true});

        // Legitimate update of an accessible project-scoped record & non-existent input.id from content script
        await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'selectProject',
            materialId: pageVideoId,
            projectId: proj.data.id,
        }, pageSender);
        const projUpdate = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                id: projSaved.data.record.id,
                expectedRevision: projSaved.data.record.revision,
                scope: {kind: 'project', id: proj.data.id, label: proj.data.label},
                source: 'Project term',
                translation: '授权更新项目译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, pageSender);
        expect(projUpdate).toMatchObject({success: true});

        const missingIdSave = await handler.handle({
            type: PERSONAL_CORRECTIONS_MESSAGE,
            action: 'save',
            input: {
                id: '99999999-9999-4999-8999-999999999999',
                expectedRevision: 1,
                scope: {kind: 'material', id: pageVideoId, label: 'Video'},
                source: 'Missing term',
                translation: '不存在的记录',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
            },
        }, pageSender);
        expect(missingIdSave).toMatchObject({success: false});

        // HIGH #3: translateVideoSubtitleWithMemory skips lookup synchronously when config has personalCorrectionsEnabled=false
        const syncTranslate = vi.fn(async () => '同步译文');
        const disabledCfg = new Config();
        disabledCfg.on = true;
        disabledCfg.personalCorrectionsEnabled = false;
        const pSync = translateVideoSubtitleWithMemory('Hello', undefined, 'en', {
            getHref: () => 'https://www.bilibili.com/video/BV1xx411c7mD',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            config: disabledCfg,
            translate: syncTranslate,
        });
        expect(syncTranslate).toHaveBeenCalledTimes(1);
        expect(await pSync).toBe('同步译文');

        // HIGH #3: mountPlatformCaptions on Bilibili uses Reading Memory before provider & invalidates cache on PERSONAL_CORRECTIONS_CHANGED
        const {mountPlatformCaptions} = await import('@/src/features/video-subtitle/content/platformRuntime');
        const {PERSONAL_CORRECTIONS_CHANGED} = await import('@/src/services/personal-corrections/protocol');
        const {document: biliDoc, window: biliWin} = parseHTML(
            '<html><head><title>Bili Video</title></head><body><main class="bpx-player-container"><video src="https://example.com/bili.mp4"></video><div class="bpx-player-subtitle-wrap">Attention is key.</div><div class="bpx-player-control-bottom-right"></div></main></body></html>',
        );
        const biliVideo = biliDoc.querySelector('video')!;
        Object.defineProperties(biliVideo, {
            readyState: {value: 4, configurable: true},
            currentTime: {value: 1, configurable: true},
            paused: {value: false, configurable: true},
            seeking: {value: false, configurable: true},
            ended: {value: false, configurable: true},
            playbackRate: {value: 1, configurable: true},
            textTracks: {value: [], configurable: true},
        });
        Object.defineProperty(biliWin, 'location', {value: new URL('https://www.bilibili.com/video/BV1xx411c7mD/?p=1'), configurable: true});
        Object.assign(biliWin, {
            innerWidth: 1280,
            innerHeight: 720,
            performance: {getEntriesByType: () => []},
            getComputedStyle: () => ({display: 'block', visibility: 'visible'}),
        });
        biliWin.HTMLElement.prototype.getBoundingClientRect = () => ({top: 0, left: 0, right: 800, bottom: 450, width: 800, height: 450, x: 0, y: 0, toJSON: () => ({})}) as DOMRect;
        const selectedValues = new WeakMap<object, string>();
        Object.defineProperty(biliWin.HTMLSelectElement.prototype, 'value', {
            configurable: true,
            get() { return selectedValues.get(this) || ''; },
            set(value: string) { selectedValues.set(this, value); },
        });
        const styleProto = Object.getPrototypeOf(biliDoc.body.style);
        if (!styleProto.getPropertyPriority) Object.defineProperty(styleProto, 'getPropertyPriority', {value: () => '', configurable: true});
        const onMsgListeners: Array<(msg: unknown) => void> = [];
        const browserMock = (await import('webextension-polyfill')).default;
        vi.mocked(browserMock.runtime.sendMessage).mockClear();
        let memoryResult: unknown = {
            exact: {
                id: '11111111-1111-4111-8111-111111111111',
                scope: {kind: 'material', id: createVideoMaterialId('https://www.bilibili.com/video/BV1xx411c7mD/?p=1'), label: 'Bili'},
                source: 'Attention is key.',
                translation: '注意力是关键（个人校订）。',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
                revision: 1,
            },
            suggestions: [],
            conflicts: [],
        };
        vi.mocked(browserMock.runtime.sendMessage).mockImplementation(async () => ({success: true, data: memoryResult}));
        vi.mocked(browserMock.runtime.onMessage.addListener).mockImplementation((fn => {
            onMsgListeners.push(fn as unknown as (msg: unknown) => void);
        }) as typeof browserMock.runtime.onMessage.addListener);
        vi.mocked(browserMock.runtime.onMessage.removeListener).mockImplementation((fn => {
            const idx = onMsgListeners.indexOf(fn as unknown as (msg: unknown) => void);
            if (idx >= 0) onMsgListeners.splice(idx, 1);
        }) as typeof browserMock.runtime.onMessage.removeListener);
        vi.stubGlobal('browser', browserMock);
        vi.stubGlobal('document', biliDoc);
        vi.stubGlobal('window', biliWin);
        vi.stubGlobal('Node', biliWin.Node);
        vi.stubGlobal('Element', biliWin.Element);
        vi.stubGlobal('HTMLElement', biliWin.HTMLElement);
        vi.stubGlobal('MutationObserver', biliWin.MutationObserver);
        const biliCfg = new Config();
        biliCfg.on = true;
        biliCfg.videoTranslationEnabled = true;
        biliCfg.videoBilibiliEnabled = true;
        biliCfg.videoSubtitleVisible = true;
        biliCfg.personalCorrectionsEnabled = true;
        biliCfg.videoSourceLanguage = 'ja';
        biliCfg.videoCourseAutoStart = {...biliCfg.videoCourseAutoStart, bilibili: true};
        biliCfg.service = 'openai';
        const biliTranslate = vi.fn(async () => 'B站机器译文');
        const disposeBili = mountPlatformCaptions({
            document: biliDoc as unknown as Document,
            window: biliWin as unknown as Window,
            config: biliCfg,
            subscribe: () => () => undefined,
            translate: biliTranslate,
            patch: () => undefined,
            label: t => t,
            captionSource: {
                fetch: async (input: RequestInfo | URL) => new Response(JSON.stringify(
                    String(input).includes('hdslb.com')
                        ? {
                            body: [
                                {from: 0, to: 5, content: 'Attention is key.'},
                                {from: 5, to: 10, content: 'Memory bridges every surface.'},
                            ],
                        }
                        : {
                            code: 0,
                            data: {
                                cid: 456,
                                subtitle: {
                                    subtitles: [{lan: 'en', subtitle_url: '//aisubtitle.hdslb.com/sub.json'}],
                                },
                            },
                        },
                )),
                manifest: async () => 456,
                resources: () => [],
            },
        });
        await vi.waitFor(() => {
            expect(vi.mocked(browserMock.runtime.sendMessage).mock.calls.some(
                ([msg]) => {
                    const m = msg as {action?: string; query?: {sourceLanguage?: string}};
                    return m.action === 'lookup' && m.query?.sourceLanguage === 'en';
                },
            )).toBe(true);
            const host = biliDoc.getElementById('fluent-read-platform-captions');
            expect(host?.shadowRoot?.querySelector('.translation')?.textContent).toBe('注意力是关键（个人校订）。');
        });
        expect(biliTranslate).not.toHaveBeenCalled();

        // Broadcast PERSONAL_CORRECTIONS_CHANGED clears cache and re-translates via provider with adjacent-cue subtitleContext
        memoryResult = {suggestions: [], conflicts: []};
        expect(onMsgListeners).toHaveLength(1);
        onMsgListeners[0]({type: PERSONAL_CORRECTIONS_CHANGED});
        await vi.waitFor(() => {
            expect(biliTranslate).toHaveBeenCalledWith(
                'Attention is key.',
                expect.any(AbortSignal),
                undefined,
                expect.objectContaining({
                    subtitleContext: expect.stringContaining('Memory bridges every surface.'),
                }),
            );
        });
        disposeBili();
        expect(onMsgListeners).toHaveLength(0);

        // HIGH #2: unsubscribed callers never poison/read stale misses, and unmount->remount clears miss cache
        const missLookup = vi.fn<typeof resolvePersonalCorrection>(async () => ({exact: undefined, suggestions: [], conflicts: []}));
        const missTranslate = vi.fn(async (text: string) => `MT:${text}`);
        const missPorts = {
            getHref: () => 'https://www.youtube.com/watch?v=abcdefghijk',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            translate: missTranslate,
            resolveCorrection: missLookup,
        };
        // Without an active subscriber, repeated misses always query lookup
        expect(await translateVideoSubtitleWithMemory('Unsubscribed cue', undefined, 'en', missPorts)).toBe('MT:Unsubscribed cue');
        expect(await translateVideoSubtitleWithMemory('Unsubscribed cue', undefined, 'en', missPorts)).toBe('MT:Unsubscribed cue');
        expect(missLookup).toHaveBeenCalledTimes(2);

        // With an active subscriber, miss is cached; unsubscribe clears cache and is idempotent
        let fireChange: (() => void) | null = null;
        const innerUnsub = vi.fn();
        const unsub1 = subscribeVideoReadingMemoryChanges(() => undefined, listener => {
            fireChange = listener;
            return innerUnsub;
        }, false);
        missLookup.mockClear();
        expect(await translateVideoSubtitleWithMemory('Subscribed cue', undefined, 'en', missPorts)).toBe('MT:Subscribed cue');
        expect(await translateVideoSubtitleWithMemory('Subscribed cue', undefined, 'en', missPorts)).toBe('MT:Subscribed cue');
        expect(missLookup).toHaveBeenCalledTimes(1);
        expect(fireChange).toBeTypeOf('function');

        // Unmount -> remount clears stale misses so new corrections are immediately visible
        unsub1();
        unsub1(); // idempotent double-unsubscribe must not underflow activeMissSubscribers
        expect(innerUnsub).toHaveBeenCalledTimes(1);
        const unsub2 = subscribeVideoReadingMemoryChanges(() => undefined, () => () => undefined, false);
        missLookup.mockResolvedValueOnce({
            exact: {
                id: '33333333-3333-4333-8333-333333333333',
                scope: {kind: 'material', id: createVideoMaterialId('https://www.youtube.com/watch?v=abcdefghijk'), label: 'YT'},
                source: 'Subscribed cue',
                translation: '重新挂载后的新校订',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
                revision: 2,
            },
            suggestions: [],
            conflicts: [],
        });
        expect(await translateVideoSubtitleWithMemory('Subscribed cue', undefined, 'en', missPorts)).toBe('重新挂载后的新校订');
        unsub2();

        vi.unstubAllGlobals();
    });

    it('gates subtitleContext on MT, resolves duplicate cues locally, batches exactOnly IPC, uses LRU eviction, fast-paths empty materials, and forwards onSegment', async () => {
        const {
            buildBatchVideoSubtitleContext,
            createVideoSubtitleTranslator,
            translateVideoSubtitlesBatchWithMemory,
        } = await import('@/src/features/video-subtitle/content/readingMemory');

        // 1. Duplicate cue index corruption fix (cue #500 "Yeah." gets #494..#506, not #5; batch [500..507] stays local)
        const dupTimeline = Array.from({length: 600}, (_, index) => ({
            startMs: index * 3_000,
            durationMs: 2_500,
            text: index === 5 || index === 500 || index === 580
                ? 'Yeah.'
                : index === 12 || index === 502
                    ? 'Okay.'
                    : `Line number ${index}.`,
        }));
        const explicitSingle = buildAdjacentVideoSubtitleContext(dupTimeline, 'Yeah.', 500)!;
        expect(explicitSingle).toContain('Line number 499.');
        expect(explicitSingle).toContain('Line number 501.');
        expect(explicitSingle).not.toContain('Line number 4.');
        // Out-of-range explicit index falls back to lookup
        expect(buildAdjacentVideoSubtitleContext(dupTimeline, 'Line number 10.', 9999)).toContain('Line number 9.');
        // Ambiguous batch with unique anchors pulls nearest contiguous cluster [500..507]
        const clusterBatch = buildBatchVideoSubtitleContext(dupTimeline, [
            'Yeah.', 'Line number 501.', 'Okay.', 'Line number 503.', 'Line number 504.', 'Line number 505.', 'Line number 506.', 'Line number 507.',
        ])!;
        expect(clusterBatch).toContain('Line number 499.');
        expect(clusterBatch).toContain('Line number 508.');
        expect(clusterBatch).not.toContain('Line number 4.');
        expect(clusterBatch).not.toContain('Line number 11.');
        // Single ambiguous cue without explicit index uses first occurrence; all-ambiguous multi-cue picks tightest cluster
        expect(buildAdjacentVideoSubtitleContext(dupTimeline, 'Yeah.')).toContain('Line number 4.');
        const allAmbiguous = buildBatchVideoSubtitleContext(dupTimeline, ['Yeah.', 'Okay.'])!;
        expect(allAmbiguous).toContain('Line number 501.');
        expect(allAmbiguous).not.toContain('Line number 4.');
        // Explicit batch cueIndices override duplicate text lookup & handle duplicates cleanly
        const explicitBatch = buildBatchVideoSubtitleContext(dupTimeline, ['Yeah.', 'Yeah.'], [500, 500])!;
        expect(explicitBatch).toContain('Line number 499.');
        // Single cue where second occurrence wins closer tie-break & upper bound target
        const tieCues = [
            {startMs: 0, durationMs: 2000, text: 'Echo'},
            {startMs: 2000, durationMs: 2000, text: 'Mid'},
            {startMs: 4000, durationMs: 2000, text: 'Echo'},
            {startMs: 6000, durationMs: 2000, text: 'After'},
        ];
        expect(buildBatchVideoSubtitleContext(tieCues, ['After', 'Echo'])).toContain('Mid');
        expect(buildBatchVideoSubtitleContext(tieCues, ['Mid', 'Echo'])).toContain('Mid');

        // 2. Zero dead subtitleContext on Machine MT (both single and batch, and even when caller passes subtitleContext)
        const mtTranslate = vi.fn(async (text: string) => `MT:${text}`);
        const mtTranslateBatch = vi.fn(async (texts: string[]) => texts.map(t => `MB:${t}`));
        const mtCfg = new Config();
        mtCfg.on = true;
        mtCfg.service = 'google';
        mtCfg.personalCorrectionsEnabled = false;
        const mtPorts = {
            getHref: () => 'https://www.youtube.com/watch?v=mtVideo0001',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => dupTimeline,
            config: mtCfg,
            translate: mtTranslate,
            translateBatch: mtTranslateBatch,
        };
        await translateVideoSubtitleWithMemory('Line number 501.', undefined, 'en', mtPorts, {subtitleContext: 'SHOULD BE DROPPED'}, 501);
        expect(mtTranslate).toHaveBeenCalledWith('Line number 501.', undefined, 'en');
        await translateVideoSubtitlesBatchWithMemory(['Line number 501.', 'Line number 503.'], undefined, 'en', mtPorts, {subtitleContext: 'SHOULD BE DROPPED'}, [501, 503]);
        expect(mtTranslateBatch).toHaveBeenCalledWith(['Line number 501.', 'Line number 503.'], undefined, 'en', {prefetch: true});
        // serviceId overrides config (and works when config is omitted)
        mtTranslate.mockClear();
        await translateVideoSubtitleWithMemory('Line number 501.', undefined, 'en', {...mtPorts, serviceId: 'openai'}, undefined, 501);
        expect(mtTranslate).toHaveBeenCalledWith('Line number 501.', undefined, 'en', {subtitleContext: expect.stringContaining('Yeah.')});
        mtTranslate.mockClear();
        await translateVideoSubtitleWithMemory('Line number 501.', undefined, 'en', {...mtPorts, config: undefined, serviceId: 'microsoft'}, undefined, 501);
        expect(mtTranslate).toHaveBeenCalledWith('Line number 501.', undefined, 'en');
        // Explicit subtitleContext with AI service still forwards
        mtTranslateBatch.mockClear();
        await translateVideoSubtitlesBatchWithMemory(['Line number 501.', 'Line number 503.'], undefined, 'en', {...mtPorts, serviceId: 'openai'}, {subtitleContext: 'Custom ctx'});
        expect(mtTranslateBatch).toHaveBeenCalledWith(['Line number 501.', 'Line number 503.'], undefined, 'en', {prefetch: true, subtitleContext: 'Custom ctx'});

        // 3. Batch exactOnly IPC, deduplication, onSegment streaming, and material-empty fast-path + invalidation
        let fireChange!: () => void;
        const unsub = subscribeVideoReadingMemoryChanges(() => undefined, cb => {
            fireChange = cb;
            return () => undefined;
        }, false);
        const browserMock = (await import('webextension-polyfill')).default;
        vi.stubGlobal('browser', browserMock);
        const sendMessage = vi.mocked(browserMock.runtime.sendMessage);
        sendMessage.mockClear();
        const aiCfg = new Config();
        aiCfg.on = true;
        aiCfg.service = 'openai';
        aiCfg.personalCorrectionsEnabled = true;

        // Material with 0 corrections: 1 list() IPC, 0 lookupBatch IPCs across multiple batches
        let listCalls = 0;
        const listCorrections = vi.fn<() => Promise<Pick<PersonalCorrectionState, 'entries'>>>(async () => {
            listCalls += 1;
            return {entries: []};
        });
        const resolveCorrectionBatch = vi.fn<typeof resolvePersonalCorrectionBatch>(async queries => queries.map(q => (
            q.source === 'Hit me'
                ? {
                    exact: {
                        id: '44444444-4444-4444-8444-444444444444',
                        scope: {kind: 'material' as const, id: createVideoMaterialId('https://www.youtube.com/watch?v=emptyMat001'), label: 'V'},
                        source: 'Hit me',
                        translation: '批量命中',
                        sourceLanguage: 'en',
                        targetLanguage: 'zh-Hans',
                        context: '',
                        revision: 1,
                    },
                    suggestions: [],
                    conflicts: [],
                }
                : {suggestions: [], conflicts: []}
        )));
        const streamEvents: Array<[number, string]> = [];
        const streamTranslateBatch = vi.fn(async (texts: string[], _s?: AbortSignal, _l?: string, _c?: unknown, onSegment?: (i: number, t: string) => void) => {
            texts.forEach((t, i) => onSegment?.(i, `S:${t}`));
            onSegment?.(999, 'ignored-out-of-bounds');
            return texts.map(t => `S:${t}`);
        });
        const batchPorts = {
            getHref: () => 'https://www.youtube.com/watch?v=emptyMat001',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => dupTimeline,
            config: aiCfg,
            translate: async (t: string) => `T:${t}`,
            translateBatch: streamTranslateBatch,
            listCorrections,
            resolveCorrectionBatch,
        };
        const streamed = await translateVideoSubtitlesBatchWithMemory(
            ['中文跳过', 'Miss A', 'Miss B', 'Miss A'],
            undefined,
            'en',
            batchPorts,
            undefined,
            [10, 501, 503, 501],
            (index, text) => streamEvents.push([index, text]),
        );
        expect(streamed).toEqual(['中文跳过', 'S:Miss A', 'S:Miss B', 'S:Miss A']);
        expect(listCorrections).toHaveBeenCalledTimes(1);
        expect(resolveCorrectionBatch).not.toHaveBeenCalled();
        expect(streamEvents).toEqual([[0, '中文跳过'], [1, 'S:Miss A'], [2, 'S:Miss B'], [3, 'S:Miss A']]);
        // Second batch hits cached empty presence with 0 list() IPCs!
        await translateVideoSubtitlesBatchWithMemory(['Miss A', 'Miss B'], undefined, 'en', batchPorts);
        expect(listCorrections).toHaveBeenCalledTimes(1);
        expect(resolveCorrectionBatch).not.toHaveBeenCalled();

        // Invalidate on PERSONAL_CORRECTIONS_CHANGED -> re-probes list(), now sees non-empty material, calls resolveCorrectionBatch once with exactOnly: true and deduped queries
        fireChange();
        listCorrections.mockImplementation(async () => {
            listCalls += 1;
            return {entries: [{id: '44444444-4444-4444-8444-444444444444', scope: {kind: 'material', id: 'm', label: 'V'}, source: 'Hit me', translation: '批量命中', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', revision: 1}]};
        });
        streamEvents.length = 0;
        const hitBatch = await translateVideoSubtitlesBatchWithMemory(
            ['Hit me', 'Hit me', 'Miss C', 'Miss D'],
            undefined,
            'en',
            batchPorts,
            undefined,
            [500, 500, 501, 503],
            (index, text) => streamEvents.push([index, text]),
        );
        expect(hitBatch).toEqual(['批量命中', '批量命中', 'S:Miss C', 'S:Miss D']);
        expect(resolveCorrectionBatch).toHaveBeenCalledTimes(1);
        expect(resolveCorrectionBatch.mock.calls[0]?.[0]).toHaveLength(3);
        expect(resolveCorrectionBatch.mock.calls[0]?.[1]).toMatchObject({exactOnly: true});
        expect(streamEvents).toEqual([[0, '批量命中'], [1, '批量命中'], [2, 'S:Miss C'], [3, 'S:Miss D']]);
        // Repeat batch hits cached 'non-empty' presence (no extra list) and cached misses (0 resolveCorrectionBatch calls)!
        const listBefore = listCalls;
        resolveCorrectionBatch.mockClear();
        await translateVideoSubtitlesBatchWithMemory(['Miss C', 'Miss D'], undefined, 'en', batchPorts);
        expect(listCalls).toBe(listBefore);
        expect(resolveCorrectionBatch).not.toHaveBeenCalled();
        // Single pending cue after memory/target skip forwards onSegment cleanly
        streamEvents.length = 0;
        expect(await translateVideoSubtitlesBatchWithMemory(['Hit me', 'Solo miss'], undefined, 'en', batchPorts, undefined, [500, 501], (i, t) => streamEvents.push([i, t])))
            .toEqual(['批量命中', 'T:Solo miss']);
        expect(streamEvents).toEqual([[0, '批量命中'], [1, 'T:Solo miss']]);

        // In-flight presence deduplication + rejection fail-open + abort after await + non-array response + incognito skip
        fireChange();
        let resolveSlowList!: (v: {entries: []}) => void;
        const slowList = vi.fn(() => new Promise<{entries: []}>(resolve => {resolveSlowList = resolve;}));
        const p1 = translateVideoSubtitleWithMemory('Slow 1', undefined, 'en', {...batchPorts, listCorrections: slowList, resolveCorrectionBatch: undefined, resolveCorrection: async () => ({suggestions: [], conflicts: []})});
        const abortCtrl = new AbortController();
        const p2 = translateVideoSubtitleWithMemory('Slow 2', abortCtrl.signal, 'en', {...batchPorts, listCorrections: slowList, resolveCorrectionBatch: undefined, resolveCorrection: async () => ({suggestions: [], conflicts: []})});
        abortCtrl.abort();
        await Promise.resolve();
        resolveSlowList({entries: []});
        await expect(p1).resolves.toBe('T:Slow 1');
        await expect(p2).rejects.toMatchObject({name: 'AbortError'});
        expect(slowList).toHaveBeenCalledTimes(1);

        // Fresh abort during unshared list probe
        fireChange();
        const abortCtrl2 = new AbortController();
        const p3 = translateVideoSubtitleWithMemory('Slow 3', abortCtrl2.signal, 'en', {
            ...batchPorts,
            listCorrections: async () => {abortCtrl2.abort(); return {entries: []};},
            resolveCorrectionBatch: undefined,
            resolveCorrection: async () => ({suggestions: [], conflicts: []}),
        });
        await expect(p3).rejects.toMatchObject({name: 'AbortError'});

        // Failing list probe fails open without poisoning presence cache
        fireChange();
        const failList = vi.fn(async () => {throw new Error('ipc fail');});
        const fallbackBatch = vi.fn<typeof resolvePersonalCorrectionBatch>(async q => q.map(() => ({suggestions: [], conflicts: []})));
        await translateVideoSubtitlesBatchWithMemory(['Open A', 'Open B'], undefined, 'en', {...batchPorts, listCorrections: failList, resolveCorrectionBatch: fallbackBatch});
        expect(fallbackBatch).toHaveBeenCalledTimes(1);

        // Mid-flight invalidation inside list probe does not overwrite new generation
        fireChange();
        await translateVideoSubtitlesBatchWithMemory(['Gen A', 'Gen B'], undefined, 'en', {
            ...batchPorts,
            listCorrections: async () => {fireChange(); return {entries: []};},
            resolveCorrectionBatch: fallbackBatch,
        });

        // LRU eviction keeps hot miss #0 while evicting cold miss #1 when inserting #512
        fireChange();
        const lruLookup = vi.fn<typeof resolvePersonalCorrectionBatch>(async q => q.map(() => ({suggestions: [], conflicts: []})));
        const lruPorts = {
            ...batchPorts,
            listCorrections: undefined,
            resolveCorrectionBatch: lruLookup,
            getHref: () => 'https://www.youtube.com/watch?v=lruVideo001',
        };
        const first512 = Array.from({length: 512}, (_, i) => `LRU-${i}`);
        await translateVideoSubtitlesBatchWithMemory(first512, undefined, 'en', lruPorts);
        // Touch LRU-0 so LRU-1 becomes oldest
        lruLookup.mockClear();
        await translateVideoSubtitlesBatchWithMemory(['LRU-0'], undefined, 'en', lruPorts);
        expect(lruLookup).not.toHaveBeenCalled();
        // Insert LRU-512 -> evicts ONLY LRU-1 (not LRU-0 or all 512!)
        await translateVideoSubtitlesBatchWithMemory(['LRU-512'], undefined, 'en', lruPorts);
        lruLookup.mockClear();
        await translateVideoSubtitlesBatchWithMemory(['LRU-0', 'LRU-1'], undefined, 'en', lruPorts);
        expect(lruLookup).toHaveBeenCalledTimes(1);
        expect(lruLookup.mock.calls[0]?.[0].map(q => q.source)).toEqual(['LRU-1']);
        // Presence cache LRU eviction (>16 materials)
        for (let m = 0; m < 18; m += 1) {
            const vid = `mat${String(m).padStart(8, '0')}`;
            await translateVideoSubtitlesBatchWithMemory(['Check'], undefined, 'en', {
                ...batchPorts,
                getHref: () => `https://www.youtube.com/watch?v=${vid}`,
                listCorrections: async () => ({entries: []}),
            });
        }

        // Non-private -> incognito skips IPC in list probe
        fireChange();
        vi.stubGlobal('browser', {...browserMock, extension: {inIncognitoContext: true}});
        const incogList = vi.fn(async () => ({entries: []}));
        await translateVideoSubtitlesBatchWithMemory(['Incog A', 'Incog B'], undefined, 'en', {...batchPorts, listCorrections: incogList});
        expect(incogList).not.toHaveBeenCalled();
        // Chrome MV3 fallback when browser.extension.inIncognitoContext is absent
        vi.stubGlobal('browser', undefined);
        vi.stubGlobal('chrome', {extension: {inIncognitoContext: true}});
        const chromeIncogList = vi.fn(async () => ({entries: []}));
        await translateVideoSubtitlesBatchWithMemory(['Incog C', 'Incog D'], undefined, 'en', {...batchPorts, listCorrections: chromeIncogList});
        expect(chromeIncogList).not.toHaveBeenCalled();
        vi.stubGlobal('chrome', undefined);
        vi.stubGlobal('browser', browserMock);

        // Production default path (no injected lookup/list) invokes lookupBatch with exactOnly: true and list()
        fireChange();
        sendMessage.mockImplementation(async (msg: unknown) => {
            const action = (msg as {action?: string}).action;
            if (action === 'list') return {success: true, data: {entries: [{id: 'x'}]}};
            if (action === 'lookupBatch') {
                const queries = (msg as {queries: unknown[]}).queries;
                return {success: true, data: queries.map(() => ({suggestions: [], conflicts: []}))};
            }
            return {success: true, data: {suggestions: [], conflicts: []}};
        });
        await translateVideoSubtitlesBatchWithMemory(['Prod A', 'Prod B'], undefined, 'en', {
            getHref: () => 'https://www.youtube.com/watch?v=prodMat0001',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => dupTimeline,
            config: aiCfg,
            translate: async t => `T:${t}`,
            translateBatch: async ts => ts.map(t => `B:${t}`),
        });
        expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({action: 'list'}));
        expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({action: 'lookupBatch', exactOnly: true}));

        // createVideoSubtitleTranslator forwards serviceId, listCorrections, resolveCorrectionBatch, onSegment, and cueIndex
        const fwdTranslateBatch = vi.fn(async (ts: string[], _s: AbortSignal, _l?: string, _c?: unknown, cb?: (i: number, t: string) => void) => {
            ts.forEach((t, i) => cb?.(i, `F:${t}`));
            return ts.map(t => `F:${t}`);
        });
        const fwd = createVideoSubtitleTranslator({
            getHref: () => 'https://www.youtube.com/watch?v=fwdMat00001',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getSourceLanguage: () => 'en',
            getCues: () => dupTimeline,
            serviceId: 'microsoft',
            config: aiCfg,
            listCorrections: async () => ({entries: []}),
            resolveCorrectionBatch,
            translate: async (t) => `FT:${t}`,
            translateBatch: fwdTranslateBatch,
        });
        const fwdSig = new AbortController().signal;
        expect(await fwd.translate('Line number 501.', fwdSig, 'en', false, 501)).toBe('FT:Line number 501.');
        await Promise.all([fwd.cache.request('Line A', true), fwd.cache.request('Line B', true)]);
        expect(fwdTranslateBatch).toHaveBeenCalledTimes(1);
        expect(fwdTranslateBatch).toHaveBeenCalledWith(['Line A', 'Line B'], expect.any(AbortSignal), 'en', {prefetch: true}, expect.any(Function));

        // Concurrent miss recordVideoMiss on an already-recorded digest exercises duplicate promotion branch
        fireChange();
        const releaseBatches: Array<() => void> = [];
        const slowMiss = vi.fn<typeof resolvePersonalCorrectionBatch>(() => new Promise(resolve => {
            releaseBatches.push(() => resolve([{suggestions: [], conflicts: []}]));
        }));
        const dupA = translateVideoSubtitlesBatchWithMemory(['Race'], undefined, 'en', {...batchPorts, listCorrections: undefined, resolveCorrectionBatch: slowMiss});
        const dupB = translateVideoSubtitlesBatchWithMemory(['Race'], undefined, 'en', {...batchPorts, listCorrections: undefined, resolveCorrectionBatch: slowMiss});
        await Promise.resolve();
        releaseBatches.forEach(done => done());
        await Promise.all([dupA, dupB]);

        // Unconfigured default resolvePersonalCorrectionBatch with no subscriber and batch error on translateBatch
        unsub();
        const noCfgRes = await translateVideoSubtitlesBatchWithMemory(['NoCfg A', 'NoCfg B'], undefined, 'en', {
            getHref: () => 'https://www.youtube.com/watch?v=noCfgMat001',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            translate: async t => `N:${t}`,
            translateBatch: async ts => ts.map(t => `NB:${t}`),
        });
        expect(noCfgRes).toEqual(['NB:NoCfg A', 'NB:NoCfg B']);

        vi.unstubAllGlobals();
    });
});
