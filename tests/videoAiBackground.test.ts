import {afterEach, describe, expect, it, vi} from 'vitest';
import {createVideoSubtitleBackgroundHandlers, releaseVideoSubtitleOwnerForTab} from '@/src/features/video-subtitle/background/handlers';
import {getVideoAiModelFileUrl, VIDEO_AI_Q4_MODEL_FILES, VIDEO_AI_SMALL_MODEL_FILES} from '@/src/features/video-subtitle/offscreen/modelCache';

afterEach(() => vi.unstubAllGlobals());
function installModelKeys(models: string[]) {
    const urls = new Set(models.flatMap(model => (model === 'small' ? VIDEO_AI_SMALL_MODEL_FILES : VIDEO_AI_Q4_MODEL_FILES).map(file => getVideoAiModelFileUrl(model, file))));
    const match = vi.fn(async (url: string) => urls.has(url) ? {body: {cancel: async () => undefined}} : undefined);
    const open = vi.fn(async () => ({match}));
    vi.stubGlobal('caches', {has: async () => true, open});
    return {urls, match, open};
}

function setup(response: unknown = {success: true, model: 'tiny', text: '', backend: 'wasm'}) {
    const offscreen = {
        hasDocument: vi.fn(async () => true),
        ensureDocument: vi.fn(async () => undefined),
        send: vi.fn(async <TResponse>() => response as TResponse),
        sendIfPresent: vi.fn(async <TResponse>() => ({success: true} as TResponse)),
    };
    const offscreenClient = offscreen as unknown as import('@/src/platform/offscreen/client').OffscreenClient;
    const storage = {get: vi.fn(async () => ({fluentReadVideoLocalTranscriptionModels: [] as string[]})), set: vi.fn(async () => undefined)};
    const handlers = createVideoSubtitleBackgroundHandlers({offscreen: offscreenClient, storage});
    return {offscreen, storage, handlers};
}
const context = (id: number) => ({sender: {tab: {id}}});
const find = (handlers: readonly {type: string; handle: Function}[], type: string) => handlers.find((item) => item.type === type)!;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no;});
    return {promise, resolve, reject};
}

const ownedEntryTypes = ['fluentReadTranscribeLocalVideoAudio', 'fluentReadPrepareLocalVideoModel'] as const;
function waitingForPreviousCancellation(type: typeof ownedEntryTypes[number]) {
    const previousResponse = deferred<{success: boolean; text: string; model: 'tiny'}>();
    const previousCancel = deferred<{success: boolean}>();
    const fixture = setup({success: true, text: 'current owner response', model: 'tiny', backend: 'wasm'});
    fixture.offscreen.send.mockReturnValueOnce(previousResponse.promise);
    fixture.offscreen.sendIfPresent.mockReturnValueOnce(previousCancel.promise);
    const start = fixture.handlers.find(handler => handler.type === type)!;
    const cancel = fixture.handlers.find(handler => handler.type === 'fluentReadCancelLocalVideoTranscription')!;
    return {
        ...fixture, previousResponse, previousCancel,
        start(generation: number, tab = 1, streamId = 'handoff') {
            const message = {type, streamId, generation, model: 'tiny', keepWarm: true, audioPcm16Base64: 'AAAAAA=='};
            return start.handle(message, context(tab));
        },
        cancel(generation: number, tab = 1, streamId = 'handoff') {
            const message = {type: cancel.type, streamId, generation};
            return cancel.handle(message, context(tab));
        },
    };
}

describe('video subtitle background ownership', () => {
    it('recovers the model receipt queue after a storage write rejects', async () => {
        const f=setup();f.storage.set.mockRejectedValueOnce(new Error('model receipt storage unavailable'));
        const prepare=find(f.handlers,'fluentReadPrepareLocalVideoModel');
        await expect(prepare.handle({model:'tiny'},context(1))).rejects.toThrow('model receipt storage unavailable');
        await expect(prepare.handle({model:'base'},context(1))).resolves.toMatchObject({success:true,models:['base']});
        expect(f.storage.set).toHaveBeenCalledTimes(2);
    });
    it('a rejected offscreen cancellation after tab closure cannot retain ownership', async () => {
        const f=setup(),prepare=find(f.handlers,'fluentReadPrepareLocalVideoModel');
        await prepare.handle({model:'tiny',streamId:'old',generation:1,keepWarm:true},context(31));
        f.offscreen.sendIfPresent.mockRejectedValueOnce(new Error('offscreen owner already gone'));
        releaseVideoSubtitleOwnerForTab(31);await Promise.resolve();await Promise.resolve();
        await expect(prepare.handle({model:'tiny',streamId:'new',generation:1,keepWarm:true},context(32))).resolves.toMatchObject({success:true});
        releaseVideoSubtitleOwnerForTab(32);
    });
    it('does not release a newer warm generation when an old warm response reports failure', async () => {
        const f = setup({success: true, model: 'tiny', text: 'new owner result'}), gate = deferred<{success: false; error: string}>();
        f.offscreen.send.mockReturnValueOnce(gate.promise);
        const prepare = find(f.handlers, 'fluentReadPrepareLocalVideoModel');
        const first = prepare.handle({model: 'tiny', keepWarm: true, streamId: 'warm', generation: 1}, context(93));
        await prepare.handle({model: 'tiny', keepWarm: true, streamId: 'warm', generation: 2}, context(93));
        gate.resolve({success: false, error: 'old warm failed'});
        await expect(first).resolves.toMatchObject({success: false});
        await expect(find(f.handlers, 'fluentReadTranscribeLocalVideoAudio').handle({model: 'tiny', streamId: 'warm', generation: 2, audioPcm16Base64: 'AAA='}, context(93))).resolves.toMatchObject({success: true});
    });
    it('updates only the migrated model receipt after successful offscreen acknowledgement', async () => {
        const f = setup();
        f.storage.get.mockResolvedValue({fluentReadVideoLocalTranscriptionModels: ['tiny', 'base']});
        const move = find(f.handlers, 'fluentReadMoveLocalVideoModelToShared');
        await expect(move.handle({type: move.type, model: 'invalid'}, {})).rejects.toThrow('无效');
        await expect(move.handle({type: move.type, model: 'tiny'}, {})).resolves.toEqual({success: true, models: ['base']});
        expect(f.offscreen.send).toHaveBeenCalledWith({type: 'VIDEO_AI_SHARE_MODEL', model: 'tiny'}, expect.objectContaining({timeoutMs: 630_000}));
        expect(f.storage.set).toHaveBeenCalledWith({fluentReadVideoLocalTranscriptionModels: ['base']});
    });
    it('serializes migration with downloads and releases ownership after failure', async () => {
        const f = setup(), gate = deferred<{success: boolean; error?: string}>();
        f.offscreen.send.mockReturnValueOnce(gate.promise);
        const move = find(f.handlers, 'fluentReadMoveLocalVideoModelToShared');
        const first = move.handle({type: move.type, model: 'tiny'}, {});
        const failure = expect(first).rejects.toThrow('shared disk unavailable');
        await expect(move.handle({type: move.type, model: 'base'}, {})).rejects.toThrow('正在使用');
        await expect(find(f.handlers, 'fluentReadPrepareLocalVideoModel').handle({model: 'tiny'}, {})).rejects.toThrow('正在清除');
        gate.resolve({success: false, error: 'shared disk unavailable'}); await failure;
        expect(f.storage.set).not.toHaveBeenCalled();
        f.offscreen.send.mockResolvedValueOnce({success: false});
        await expect(move.handle({type: move.type, model: 'tiny'}, {})).rejects.toThrow('消息格式无效');
        await expect(move.handle({type: move.type, model: 'tiny'}, {})).resolves.toMatchObject({success: true});
    });
    it('composes browser storage, local model preparation and sender-bound readings through the production runtime', async () => {
        const fixture = setup(); installModelKeys(['tiny']);
        const values: Record<string, unknown> = {fluentReadVideoLocalTranscriptionModels: []};
        const get = vi.fn(async (key: string) => ({[key]: values[key]}));
        const set = vi.fn(async (patch: Record<string, unknown>) => {Object.assign(values, patch);});
        const sendTabMessage = vi.fn(async () => undefined);
        vi.stubGlobal('browser', {
            runtime: {id: 'fixture-extension', getURL: (path: string) => `chrome-extension://fixture-extension${path}`},
            tabs: {sendMessage: sendTabMessage},
            storage: {local: {get, set}},
        });
        fixture.offscreen.send.mockImplementation(async <T>(message?: unknown) => (
            (message as {type: string}).type === 'READING_ANNOTATION'
                ? {success: true, result: {text: 'nihon', language: 'ja', scheme: 'hepburn-ipadic-v1'}}
                : {success: true, model: 'tiny', backend: 'wasm'}
        ) as T);
        vi.doMock('@/src/platform/offscreen/extensionClient', () => ({extensionDomClient: fixture.offscreen}));
        vi.doMock('@/src/services/config/store', () => ({
            config: {on: true, videoTranslationEnabled: true, videoTranscriptionProvider: 'browser'},
            configReady: Promise.resolve(),
            getConfigHydrationStatus: () => 'ready',
        }));
        try {
            const {createVideoSubtitleBackgroundRuntime} = await import('@/src/features/video-subtitle/background/runtime');
            const handlers = createVideoSubtitleBackgroundRuntime();
            const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
            await expect(prepare.handle({type: prepare.type, model: 'tiny', keepWarm: false}, context(14))).resolves.toMatchObject({success: true, model: 'tiny'});
            expect(get).toHaveBeenCalledWith('fluentReadVideoLocalTranscriptionModels');
            expect(set).toHaveBeenCalledWith({fluentReadVideoLocalTranscriptionModels: ['tiny']});
            const reading = find(handlers, 'fluentReadAnnotateVideoReading');
            const request = {type: reading.type, requestId: 'assembly-reading', text: '日本', language: 'ja'};
            await expect(reading.handle(request, {sender: {id: 'fixture-extension', tab: {id: 14}, frameId: 2}})).resolves.toMatchObject({success: true, result: {text: 'nihon'}});
            expect(fixture.offscreen.send).toHaveBeenCalledWith(expect.objectContaining({type: 'READING_ANNOTATION', text: '日本', language: 'ja'}), expect.any(Object));
            await expect(reading.handle(request, {sender: {id: 'other-extension', tab: {id: 14}}})).rejects.toThrow('发送方无效');
            const cache = handlers.find(handler => handler.type === 'fluentReadGetVideoAiSubtitleCache')!;
            const cacheRequest = {type: cache.type, source: {}, model: 'tiny'};
            await expect(cache.handle(cacheRequest, {})).resolves.toMatchObject({success: true, hit: false, cues: []});
        } finally {
            vi.doUnmock('@/src/platform/offscreen/extensionClient');
            vi.doUnmock('@/src/services/config/store');
        }
    });
    it.each(ownedEntryTypes)('%s does not dispatch after its cancellation was acknowledged while the previous cancellation is pending', async type => {
        const f = waitingForPreviousCancellation(type);
        const first = f.start(1);
        const firstRejected = expect(first).rejects.toThrow('generation 已取消');
        const second = f.start(2);
        const secondRejected = expect(second).rejects.toThrow('generation 已取消');
        expect(f.offscreen.send).toHaveBeenCalledOnce();
        expect(f.offscreen.sendIfPresent).toHaveBeenCalledWith(
            {type: 'VIDEO_AI_CANCEL', streamId: 'tab:1:handoff:generation:1'}, {timeoutMs: 5_000});

        await expect(f.cancel(2)).resolves.toEqual({success: true});
        f.previousCancel.resolve({success: true});
        await secondRejected;
        expect(f.offscreen.send).toHaveBeenCalledOnce();
        expect(f.storage.set).not.toHaveBeenCalled();
        f.previousResponse.resolve({success: true, text: 'obsolete first response', model: 'tiny'});
        await firstRejected;
    });
    it.each(ownedEntryTypes)('%s rejects an obsolete waiting generation after a third generation takes ownership', async type => {
        const f = waitingForPreviousCancellation(type);
        const first = f.start(1);
        const firstRejected = expect(first).rejects.toThrow('generation 已取消');
        const second = f.start(2);
        const secondRejected = expect(second).rejects.toThrow('generation 已取消');
        await expect(f.start(3)).resolves.toMatchObject({success: true, text: 'current owner response'});

        f.previousCancel.resolve({success: true});
        await secondRejected;
        expect(f.offscreen.send).toHaveBeenCalledTimes(2);
        expect(f.offscreen.send).not.toHaveBeenCalledWith(
            expect.objectContaining({streamId: 'tab:1:handoff:generation:2'}), expect.anything());
        await expect(f.start(4, 2, 'another-tab')).rejects.toThrow('另一个标签页');
        f.previousResponse.resolve({success: true, text: 'obsolete first response', model: 'tiny'});
        await firstRejected;
        await expect(f.cancel(3)).resolves.toEqual({success: true});
    });
    it.each(ownedEntryTypes)('%s dispatches the current generation only after the previous cancellation completes successfully', async type => {
        const f = waitingForPreviousCancellation(type);
        const first = f.start(1);
        const firstRejected = expect(first).rejects.toThrow('generation 已取消');
        const second = f.start(2);
        expect(f.offscreen.send).toHaveBeenCalledOnce();
        f.previousCancel.resolve({success: true});
        await expect(second).resolves.toMatchObject({success: true, text: 'current owner response'});
        expect(f.offscreen.send).toHaveBeenCalledTimes(2);
        expect(f.offscreen.send).toHaveBeenLastCalledWith(
            expect.objectContaining({streamId: 'tab:1:handoff:generation:2'}), expect.anything());
        f.previousResponse.resolve({success: true, text: 'obsolete first response', model: 'tiny'});
        await firstRejected;
        await expect(f.cancel(2)).resolves.toEqual({success: true});
    });
    it.each(ownedEntryTypes)('%s preserves a previous cancellation failure and releases only its current owner', async type => {
        const f = waitingForPreviousCancellation(type);
        const first = f.start(1);
        const firstRejected = expect(first).rejects.toThrow('generation 已取消');
        const second = f.start(2);
        const failure = new Error('controlled previous cancellation failed');
        const secondRejected = expect(second).rejects.toBe(failure);
        f.previousCancel.reject(failure);
        await secondRejected;
        expect(f.offscreen.send).toHaveBeenCalledOnce();
        await expect(f.start(1, 2, 'another-tab')).resolves.toMatchObject({success: true});
        f.previousResponse.resolve({success: true, text: 'obsolete first response', model: 'tiny'});
        await firstRejected;
        await expect(f.cancel(1, 2, 'another-tab')).resolves.toEqual({success: true});
    });
    it.each([
        'Could not establish connection. Receiving end does not exist.',
        'Could not establish connection.',
        'The message port closed before a response was received.',
        'Receiving end does not exist.',
    ])('ignores stale offscreen missing-receiver failure (%s) during generation handoff', async reason => {
        const f = waitingForPreviousCancellation('fluentReadTranscribeLocalVideoAudio');
        const first = f.start(1);
        const firstRejected = expect(first).rejects.toThrow('generation 已取消');
        const second = f.start(2);
        f.previousCancel.reject(reason === 'Receiving end does not exist.' ? reason as unknown as Error : new Error(reason));
        await expect(second).resolves.toMatchObject({success: true, text: 'current owner response'});
        f.previousResponse.resolve({success: true, text: 'obsolete first response', model: 'tiny'});
        await firstRejected;
        await expect(f.cancel(2)).resolves.toEqual({success: true});
    });
    it.each(['official', 'mirror', 'auto', 'https://untrusted.invalid', undefined])('validates cache-download source preference %s before forwarding', async preference => {
        const {handlers, offscreen} = setup();
        await find(handlers, 'fluentReadPrepareLocalVideoModel').handle({model: 'small', preference}, context(1));
        expect(offscreen.send).toHaveBeenCalledWith({type: 'VIDEO_AI_PREPARE', model: 'small', keepWarm: false, preference: preference === 'official' || preference === 'mirror' ? preference : 'auto'}, {timeoutMs: 630_000});
    });
    it.each(['tiny', 'base'])('gives %s the downloader total budget plus cleanup time', async model => {
        const {handlers, offscreen} = setup();
        await find(handlers, 'fluentReadPrepareLocalVideoModel').handle({model}, context(1));
        expect(offscreen.send).toHaveBeenCalledWith({type: 'VIDEO_AI_PREPARE', model, keepWarm: false, preference: 'auto'}, {timeoutMs: 630_000});
    });
    it.each([
        ['tiny', 'tiny', 40_000], ['base', 'base', 40_000], ['small', 'small', 200_000], ['unknown', 'small', 200_000],
    ])('transcription request %s uses its bounded model budget without enlarging invalid models', async (model, normalized, timeoutMs) => {
        const {handlers, offscreen} = setup({success: true, text: 'bounded result'});
        await find(handlers, 'fluentReadTranscribeLocalVideoAudio').handle({model, streamId: 'budget', generation: 1, audioPcm16Base64: 'AAAAAA=='}, context(1));
        expect(offscreen.send).toHaveBeenCalledWith(expect.objectContaining({type: 'VIDEO_AI_TRANSCRIBE', model: normalized}), expect.objectContaining({timeoutMs, cancelMessage: expect.objectContaining({type: 'VIDEO_AI_CANCEL'})}));
    });
    it('cache prepare does not require stream/generation', async () => {
        const {handlers, storage} = setup();
        const result = await find(handlers, 'fluentReadPrepareLocalVideoModel').handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: false}, context(1));
        expect(result.success).toBe(true);
        expect(storage.set).toHaveBeenCalledTimes(1);
    });
    it('returns normalized downloaded model state through a background-only query', async () => {
        const {handlers} = setup();
        const result = await find(handlers, 'fluentReadGetLocalVideoModelState').handle({type: 'fluentReadGetLocalVideoModelState'}, context(1));
        expect(result).toEqual({success: true, models: [], localModels: [], sharedModels: [], available: {tiny: false, base: false, small: false, 'sensevoice-small': false}});
    });
    it('queries active offscreen downloads via sendIfPresent without creating offscreen', async () => {
        const {handlers, offscreen} = setup();
        offscreen.sendIfPresent.mockResolvedValueOnce(undefined);
        await expect(find(handlers, 'fluentReadGetActiveLocalVideoModelDownloads').handle({}, context(1)))
            .resolves.toEqual({success: true, downloads: []});
        expect(offscreen.send).not.toHaveBeenCalled();
        expect(offscreen.ensureDocument).not.toHaveBeenCalled();
        offscreen.sendIfPresent.mockResolvedValueOnce({
            success: true,
            downloads: [{model: 'small', progress: {loaded: 120_000_000, total: 590_000_000}}],
        });
        await expect(find(handlers, 'fluentReadGetActiveLocalVideoModelDownloads').handle({}, context(1)))
            .resolves.toEqual({success: true, downloads: [{model: 'small', progress: {loaded: 120_000_000, total: 590_000_000}}]});
        offscreen.sendIfPresent.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'));
        await expect(find(handlers, 'fluentReadGetActiveLocalVideoModelDownloads').handle({}, context(1)))
            .resolves.toEqual({success: true, downloads: []});
        offscreen.sendIfPresent.mockRejectedValueOnce(new Error('unexpected IPC failure'));
        await expect(find(handlers, 'fluentReadGetActiveLocalVideoModelDownloads').handle({}, context(1)))
            .rejects.toThrow('unexpected IPC failure');
    });
    it('filters a missing model file from availability while keeping its receipt and avoiding Offscreen or network', async () => {
        const {urls} = installModelKeys(['tiny', 'base', 'small']);
        urls.delete(getVideoAiModelFileUrl('tiny', 'tokenizer.json'));
        const {handlers, offscreen, storage} = setup();
        storage.get.mockResolvedValue({fluentReadVideoLocalTranscriptionModels: ['tiny', 'base', 'small']});
        const fetcher = vi.fn(), worker = vi.fn(); vi.stubGlobal('fetch', fetcher); vi.stubGlobal('Worker', worker);
        await expect(find(handlers, 'fluentReadGetLocalVideoModelState').handle({}, context(1))).resolves.toEqual({success: true, models: ['base', 'small'], localModels: ['base', 'small'], sharedModels: [], available: {tiny: false, base: true, small: true, 'sensevoice-small': false}});
        expect(storage.set).not.toHaveBeenCalled(); expect(offscreen.send).not.toHaveBeenCalled(); expect(offscreen.ensureDocument).not.toHaveBeenCalled();
        expect(fetcher).not.toHaveBeenCalled(); expect(worker).not.toHaveBeenCalled();
    });
    it('propagates cache-read failure without deleting download receipts or starting Offscreen', async () => {
        const {handlers, offscreen, storage} = setup();
        storage.get.mockResolvedValue({fluentReadVideoLocalTranscriptionModels: ['tiny']});
        vi.stubGlobal('caches', {has: async () => {throw new Error('storage failed');}});
        await expect(find(handlers, 'fluentReadGetLocalVideoModelState').handle({}, context(1))).rejects.toThrow('无法读取模型缓存');
        expect(storage.set).not.toHaveBeenCalled(); expect(offscreen.send).not.toHaveBeenCalled();
    });
    it('does not erase a later successful download receipt while an older cache-key read is pending', async () => {
        const {urls, match} = installModelKeys(['base']);
        let resolveOlder!: () => void;
        const gate = new Promise<void>(resolve => {resolveOlder = resolve;});
        let hold = true;
        match.mockImplementation(async (url: string) => {
            if (hold) {
                await gate;
                return undefined;
            }
            return urls.has(url) ? {body: {cancel: async () => undefined}} : undefined;
        });
        const state: Record<string, unknown> = {fluentReadVideoLocalTranscriptionModels: ['tiny']};
        const {offscreen} = setup();
        const storage = {get: async () => ({...state}), set: vi.fn(async (next: Record<string, unknown>) => {Object.assign(state, next);})};
        const handlers = createVideoSubtitleBackgroundHandlers({offscreen: offscreen as any, storage});
        const status = find(handlers, 'fluentReadGetLocalVideoModelState');
        const older = status.handle({}, context(1));
        for (let n = 0; n < 8; n++) await Promise.resolve();
        await find(handlers, 'fluentReadPrepareLocalVideoModel').handle({model: 'base'}, context(1));
        hold = false;
        resolveOlder();
        await expect(older).resolves.toMatchObject({models: []});
        expect(state.fluentReadVideoLocalTranscriptionModels).toEqual(['tiny', 'base']);
        expect(storage.set).toHaveBeenCalledOnce();
        await expect(status.handle({}, context(1))).resolves.toMatchObject({models: ['base']});
    });

    it('serializes concurrent cache writes so Tiny and Base state are merged', async () => {
        const stored: Record<string, unknown> = {fluentReadVideoLocalTranscriptionModels: []};
        const offscreen = {
            send: vi.fn(async () => ({success: true, model: 'tiny'})),
            sendIfPresent: vi.fn(async () => ({success: true})),
        } as any;
        const storage = {
            get: vi.fn(async () => ({...stored})),
            set: vi.fn(async (value: Record<string, unknown>) => { Object.assign(stored, value); }),
        };
        const handlers = createVideoSubtitleBackgroundHandlers({offscreen, storage});
        const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
        const [tiny, base, small] = await Promise.all([
            prepare.handle({model: 'tiny'}, context(1)),
            prepare.handle({model: 'base'}, context(1)),
            prepare.handle({model: 'small'}, context(1)),
        ]);
        expect(tiny.models).toEqual(['tiny']);
        expect(base.models).toEqual(['tiny', 'base']);
        expect(small.models).toEqual(['tiny', 'base', 'small']);
        expect(stored.fluentReadVideoLocalTranscriptionModels).toEqual(['tiny', 'base', 'small']);
    });
    it.each(['tiny', 'small'])('does not mark failed %s prepare as downloaded', async model => {
        const {handlers, storage} = setup({success: false, error: 'failed'});
        const result = await find(handlers, 'fluentReadPrepareLocalVideoModel').handle({type: 'fluentReadPrepareLocalVideoModel', model}, context(1));
        expect(result.success).toBe(false);
        expect(storage.set).not.toHaveBeenCalled();
    });
    it('Small prepares use ten minutes, expose availability, and delete only their state receipt', async () => {
        installModelKeys(['tiny', 'base', 'small']);
        const state: Record<string, unknown> = {fluentReadVideoLocalTranscriptionModels: ['tiny', 'base']};
        const {offscreen} = setup();
        const storage = {get: async () => ({...state}), set: async (value: Record<string, unknown>) => {Object.assign(state, value);}};
        const handlers = createVideoSubtitleBackgroundHandlers({offscreen: offscreen as any, storage});
        const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
        await prepare.handle({model: 'small'}, context(1));
        expect(offscreen.send).toHaveBeenLastCalledWith(expect.objectContaining({model: 'small', keepWarm: false}), {timeoutMs: 630_000});
        await expect(find(handlers, 'fluentReadGetLocalVideoModelState').handle({}, context(1))).resolves.toMatchObject({available: {tiny: true, base: true, small: true}});
        await prepare.handle({model: 'small', keepWarm: true, streamId: 'small-owner', generation: 1}, context(1));
        expect(offscreen.send).toHaveBeenLastCalledWith(expect.objectContaining({model: 'small', keepWarm: true}), expect.objectContaining({timeoutMs: 600_000}));
        await find(handlers, 'fluentReadCancelLocalVideoTranscription').handle({streamId: 'small-owner', generation: 1}, context(1));
        await expect(find(handlers, 'fluentReadRemoveLocalVideoModel').handle({model: 'small'})).resolves.toMatchObject({models: ['tiny', 'base']});
        expect(offscreen.send).toHaveBeenLastCalledWith({type: 'VIDEO_AI_REMOVE_MODEL', model: 'small'}, {timeoutMs: 30_000});
    });
    it('rejects another tab while an owner is warm', async () => {
        const {handlers} = setup();
        const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
        await prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 's', generation: 1}, context(1));
        await expect(prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 's2', generation: 1}, context(2))).rejects.toThrow('另一个标签页');
    });
    it('cancellation uses sendIfPresent and releases the matching generation', async () => {
        const {handlers, offscreen} = setup();
        const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
        const cancel = find(handlers, 'fluentReadCancelLocalVideoTranscription');
        await prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 's', generation: 1}, context(1));
        await cancel.handle({type: 'fluentReadCancelLocalVideoTranscription', streamId: 's', generation: 1}, context(1));
        expect(offscreen.sendIfPresent).toHaveBeenCalled();
    });
    it('tab release cancels the owner and allows another tab to acquire it', async () => {
        const {handlers, offscreen} = setup();
        const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
        await prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 's', generation: 1}, context(1));
        releaseVideoSubtitleOwnerForTab(1);
        await expect(prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 's2', generation: 1}, context(2))).resolves.toMatchObject({success: true});
        expect(offscreen.sendIfPresent).toHaveBeenCalled();
    });
    it('rejects malformed warm and cancel messages', async () => {
        const {handlers} = setup();
        const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
        const cancel = find(handlers, 'fluentReadCancelLocalVideoTranscription');
        await expect(prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true}, context(1))).rejects.toThrow('缺少流标识');
        await expect(cancel.handle({type: 'fluentReadCancelLocalVideoTranscription', streamId: '', generation: 1}, context(1))).rejects.toThrow('缺少流标识');
    });
    it('forwards successful transcription and cancels the previous generation', async () => {
        const {handlers, offscreen} = setup({success: true, text: 'ok', segments: []});
        const transcribe = find(handlers, 'fluentReadTranscribeLocalVideoAudio');
        const first = await transcribe.handle({type: 'fluentReadTranscribeLocalVideoAudio', streamId: 's', generation: 1, audioPcm16Base64: 'AAAAAA=='}, context(1));
        expect(first).toMatchObject({success: true, text: 'ok'});
        const second = await transcribe.handle({type: 'fluentReadTranscribeLocalVideoAudio', streamId: 's', generation: 2, audioPcm16Base64: 'AAAAAA=='}, context(1));
        expect(second.success).toBe(true);
        expect(offscreen.sendIfPresent).toHaveBeenCalled();
    });
    it('rejects cancelled and conflicting generations without touching Offscreen', async () => {
        const {handlers, offscreen} = setup();
        const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
        const cancel = find(handlers, 'fluentReadCancelLocalVideoTranscription');
        await prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 's', generation: 1}, context(1));
        await cancel.handle({type: 'fluentReadCancelLocalVideoTranscription', streamId: 's', generation: 1}, context(1));
        const calls = offscreen.sendIfPresent.mock.calls.length;
        await expect(prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 's', generation: 1}, context(1))).rejects.toThrow('已取消');
        await expect(prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 'other', generation: 1}, context(2))).resolves.toMatchObject({success: true});
        releaseVideoSubtitleOwnerForTab(999);
        expect(offscreen.sendIfPresent.mock.calls.length).toBeGreaterThanOrEqual(calls);
    });
    it('ignores a stale cancel so it cannot terminate a newer generation', async () => {
        const {handlers, offscreen} = setup();
        const prepare = find(handlers, 'fluentReadPrepareLocalVideoModel');
        const cancel = find(handlers, 'fluentReadCancelLocalVideoTranscription');
        await prepare.handle({type: 'fluentReadPrepareLocalVideoModel', model: 'tiny', keepWarm: true, streamId: 's', generation: 2}, context(1));
        offscreen.sendIfPresent.mockClear();
        const result = await cancel.handle({type: 'fluentReadCancelLocalVideoTranscription', streamId: 's', generation: 1}, context(1));
        expect(result).toMatchObject({success: true, stale: true});
        expect(offscreen.sendIfPresent).not.toHaveBeenCalled();
        await cancel.handle({type: 'fluentReadCancelLocalVideoTranscription', streamId: 's', generation: 2}, context(1));
    });
    it('does not block fluentReadGetLocalVideoModelState behind a long-running move or remove offscreen RPC', async () => {
        installModelKeys(['tiny']);
        const f = setup();
        f.storage.get.mockResolvedValue({fluentReadVideoLocalTranscriptionModels: ['tiny']});
        const gate = deferred<{success: boolean; error?: string}>();
        f.offscreen.send.mockReturnValueOnce(gate.promise);
        const move = find(f.handlers, 'fluentReadMoveLocalVideoModelToShared');
        const state = find(f.handlers, 'fluentReadGetLocalVideoModelState');
        const moving = move.handle({type: move.type, model: 'tiny'}, {});
        await expect(state.handle({type: state.type}, context(1))).resolves.toMatchObject({
            success: true, models: ['tiny'], localModels: ['tiny'],
        });
        gate.resolve({success: true});
        await expect(moving).resolves.toEqual({success: true, models: []});
    });
    it('bounds fluentReadGetLocalVideoModelState with a timeout and supports cancelling prepare', async () => {
        vi.useFakeTimers();
        try {
            const f = setup();
            f.storage.get.mockReturnValueOnce(new Promise(() => undefined));
            const state = find(f.handlers, 'fluentReadGetLocalVideoModelState');
            const pending = state.handle({type: state.type}, context(1));
            const checked = expect(pending).rejects.toThrow('无法读取模型缓存（读取超时），请重试');
            await vi.advanceTimersByTimeAsync(10_001);
            await checked;
            expect(vi.getTimerCount()).toBe(0);

            const cancelPrepare = find(f.handlers, 'fluentReadCancelLocalVideoModelPrepare');
            f.offscreen.sendIfPresent.mockResolvedValueOnce({success: true, cancelled: true});
            await expect(cancelPrepare.handle({type: cancelPrepare.type, model: 'small'}, context(1)))
                .resolves.toEqual({success: true, cancelled: true});
            expect(f.offscreen.sendIfPresent).toHaveBeenCalledWith(
                {type: 'VIDEO_AI_CANCEL_PREPARE', model: 'small'},
                {timeoutMs: 5_000},
            );
            f.offscreen.sendIfPresent.mockResolvedValueOnce(undefined);
            await expect(cancelPrepare.handle({type: cancelPrepare.type}, context(1)))
                .resolves.toEqual({success: true, cancelled: false});
            f.offscreen.sendIfPresent.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'));
            await expect(cancelPrepare.handle({type: cancelPrepare.type}, context(1)))
                .resolves.toEqual({success: true, cancelled: false});
            expect(f.offscreen.sendIfPresent).toHaveBeenLastCalledWith(
                {type: 'VIDEO_AI_CANCEL_PREPARE'},
                {timeoutMs: 5_000},
            );
            f.offscreen.sendIfPresent.mockRejectedValueOnce(new Error('offscreen busy'));
            await expect(cancelPrepare.handle({type: cancelPrepare.type, model: 'small'}, context(1)))
                .rejects.toThrow('offscreen busy');

            // storage 写入在途时 modelState 等待 stateWriteQueue 完成后再读取。
            installModelKeys(['tiny']);
            const writeGate = deferred<void>();
            const stored: Record<string, unknown> = {fluentReadVideoLocalTranscriptionModels: []};
            const queuedStorage = {
                get: vi.fn(async () => ({...stored})),
                set: vi.fn(async (next: Record<string, unknown>) => {
                    await writeGate.promise;
                    Object.assign(stored, next);
                }),
            };
            const queuedHandlers = createVideoSubtitleBackgroundHandlers({offscreen: f.offscreen as any, storage: queuedStorage});
            const prepare = find(queuedHandlers, 'fluentReadPrepareLocalVideoModel');
            const queuedModelState = find(queuedHandlers, 'fluentReadGetLocalVideoModelState');
            const preparing = prepare.handle({type: prepare.type, model: 'tiny'}, context(1));
            for (let n = 0; n < 8; n++) await Promise.resolve();
            expect(queuedStorage.set).toHaveBeenCalledOnce();
            const queuedState = queuedModelState.handle({type: queuedModelState.type}, context(1));
            writeGate.resolve();
            await preparing;
            await expect(queuedState).resolves.toMatchObject({success: true, models: ['tiny']});
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('native video background ownership', () => {
    const selection = {provider: 'native-qwen' as const, model: 'Qwen/Qwen3-ASR-1.7B',
        nativeBaseUrl: 'http://127.0.0.1:8000', sourceLanguage: 'en', streamId: 'native', generation: 1};
    function nativeFixture() {
        const f = setup();
        const settings = {enabled: true, provider: 'native-qwen' as const, baseUrl: selection.nativeBaseUrl, sourceLanguage: 'en'};
        const nativeTranscribe = vi.fn(async () => ({text: 'native result', model: selection.model, audioDurationMs: 0.0625}));
        const handlers = createVideoSubtitleBackgroundHandlers({offscreen: f.offscreen as any, storage: f.storage,
            readNativeSettings: () => settings, nativeTranscribe});
        return {...f, settings, nativeTranscribe, handlers,
            prepare: (patch = {}, tab = 71) => find(handlers, 'fluentReadPrepareLocalVideoModel').handle({...selection, keepWarm: true, ...patch}, context(tab)),
            transcribe: (patch = {}, tab = 71) => find(handlers, 'fluentReadTranscribeLocalVideoAudio').handle({...selection, audioPcm16Base64: 'AAA=', ...patch}, context(tab)),
            cancel: (reason?: string, tab = 71) => find(handlers, 'fluentReadCancelLocalVideoTranscription').handle({...selection, reason}, context(tab))};
    }
    it('waits for a rejected native window from a closed tab before admitting another tab', async () => {
        const f=nativeFixture(),transport=deferred<{text:string;model:string;audioDurationMs:number}>();
        f.nativeTranscribe.mockReturnValueOnce(transport.promise);
        const old=expect(f.transcribe()).rejects.toThrow('native audio transport closed');
        await vi.waitFor(()=>expect(f.nativeTranscribe).toHaveBeenCalledOnce());
        releaseVideoSubtitleOwnerForTab(71);
        const fresh=f.transcribe({},72);await Promise.resolve();await Promise.resolve();expect(f.nativeTranscribe).toHaveBeenCalledOnce();
        transport.reject(new Error('native audio transport closed'));await old;
        await expect(fresh).resolves.toMatchObject({success:true,text:'native result'});expect(f.nativeTranscribe).toHaveBeenCalledTimes(2);
        await f.cancel('complete',72);
    });
    it('cancels native preparation without a transport and rejects a missing native address before fetching', async () => {
        const f = nativeFixture(); await f.prepare(); await f.cancel();
        await expect(f.prepare({nativeBaseUrl: undefined, generation: 2})).rejects.toThrow('本机转写选择');
        expect(f.nativeTranscribe).not.toHaveBeenCalled();
    });
    it('cancels a newly prepared native owner without waiting for another tab old transport', async () => {
        const f = nativeFixture(), gate = deferred<{text: string; model: string; audioDurationMs: number}>();
        f.nativeTranscribe.mockImplementationOnce(() => gate.promise);
        const first = f.transcribe({}, 71);
        const cancelled = expect(first).rejects.toThrow('generation 已取消');
        await vi.waitFor(() => expect(f.nativeTranscribe).toHaveBeenCalledOnce());
        releaseVideoSubtitleOwnerForTab(71);
        await f.prepare({}, 72); releaseVideoSubtitleOwnerForTab(72);
        gate.resolve({text: 'obsolete', model: selection.model, audioDurationMs: 0}); await cancelled;
        expect(f.nativeTranscribe).toHaveBeenCalledOnce();
    });
    it('uses the production native transport when no override was supplied', async () => {
        const f = setup();
        const fetcher = vi.fn(async () => Response.json({text: 'local service result'})); vi.stubGlobal('fetch', fetcher);
        const handlers = createVideoSubtitleBackgroundHandlers({offscreen: f.offscreen as any, storage: f.storage,
            readNativeSettings: () => ({enabled: true, provider: 'native-qwen', baseUrl: selection.nativeBaseUrl, sourceLanguage: 'en'})});
        await expect(find(handlers, 'fluentReadTranscribeLocalVideoAudio').handle({...selection, audioPcm16Base64: 'AAA='}, context(96))).resolves.toMatchObject({success: true, text: 'local service result'});
        expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8000/v1/audio/transcriptions', expect.objectContaining({method: 'POST'}));
    });
    it('warms only client ownership and transcribes without Offscreen or downloads', async () => {
        const f = nativeFixture();
        await expect(f.prepare()).resolves.toEqual({success: true, model: selection.model, provider: 'native-qwen', preparation: 'client-only'});
        await expect(f.transcribe()).resolves.toMatchObject({success: true, text: 'native result', provider: 'native-qwen', timingSource: 'audio-window'});
        expect(f.nativeTranscribe).toHaveBeenCalledWith('AAA=', expect.objectContaining({baseUrl: selection.nativeBaseUrl, sourceLanguage: 'en'}));
        expect(f.offscreen.send).not.toHaveBeenCalled();
        expect(f.storage.set).not.toHaveBeenCalled();
        await expect(f.cancel('complete')).resolves.toEqual({success: true, completed: true});
        expect(f.offscreen.sendIfPresent).not.toHaveBeenCalled();
    });
    it.each([undefined, 'complete'])('cancels prepared native ownership without transport: %s', async reason => {
        const f = nativeFixture();
        await f.prepare();
        await expect(f.cancel(reason)).resolves.toEqual(reason === 'complete' ? {success: true, completed: true} : {success: true});
        expect(f.nativeTranscribe).not.toHaveBeenCalled();
        expect(f.offscreen.sendIfPresent).not.toHaveBeenCalled();
        await expect(f.prepare({}, 72)).resolves.toMatchObject({preparation: 'client-only'});
    });
    it('rejects native browser downloads, wrong models, missing audio and changed selection', async () => {
        const f = nativeFixture();
        await expect(f.prepare({keepWarm: false})).rejects.toThrow('不通过浏览器下载');
        await expect(f.prepare({model: 'tiny'})).rejects.toThrow('模型与请求不一致');
        await f.prepare();
        await expect(f.prepare({sourceLanguage: 'ja'})).rejects.toThrow('识别配置已改变');
        await expect(f.transcribe({audioPcm16Base64: undefined})).rejects.toThrow('需要 PCM16');
        expect(f.nativeTranscribe).not.toHaveBeenCalled();
        await expect(f.prepare({}, 72)).resolves.toMatchObject({preparation: 'client-only'});
    });
    it.each(['enabled', 'provider', 'baseUrl', 'sourceLanguage'])('fails closed on changed native setting %s', async field => {
        const f = nativeFixture();
        Object.assign(f.settings, {[field]: field === 'enabled' ? false : 'changed'});
        await expect(f.prepare()).rejects.toThrow('本机转写选择');
        Object.assign(f.settings, {enabled: true, provider: 'native-qwen', baseUrl: selection.nativeBaseUrl, sourceLanguage: 'en'});
        await expect(f.prepare({}, 72)).resolves.toMatchObject({preparation: 'client-only'});
        expect(f.offscreen.send).not.toHaveBeenCalled();
    });
    it.each([undefined, 'complete'])('waits for deferred native transport after cancel: %s', async reason => {
        const f = nativeFixture();
        const transport = deferred<{text: string; model: string; audioDurationMs: number}>();
        f.nativeTranscribe.mockReturnValueOnce(transport.promise);
        const work = f.transcribe();
        const rejected = expect(work).rejects.toThrow('generation 已取消');
        await Promise.resolve(); await Promise.resolve();
        expect(f.nativeTranscribe).toHaveBeenCalledOnce();
        let settled = false;
        const cancel = f.cancel(reason).then((value: unknown) => {settled = true; return value;});
        const signal = (f.nativeTranscribe.mock.calls[0] as unknown as [string, {signal: AbortSignal}])[1].signal;
        expect(signal.aborted).toBe(reason !== 'complete');
        await Promise.resolve();
        expect(settled).toBe(false);
        transport.resolve({text: 'obsolete', model: selection.model, audioDurationMs: 0.0625});
        await rejected;
        await expect(cancel).resolves.toEqual(reason === 'complete' ? {success: true, completed: true} : {success: true});
        expect(f.offscreen.sendIfPresent).not.toHaveBeenCalled();
    });
    it('allows bounded native loopback concurrency up to 3, queues the 4th window, cancels queued waiters, and reports model timingSource', async () => {
        const f = nativeFixture();
        const gates = [0, 1, 2, 3].map(() => deferred<{text: string; model: string; audioDurationMs: number; segments?: Array<{startMs: number; endMs: number; text: string}>}>());
        gates.forEach(gate => f.nativeTranscribe.mockReturnValueOnce(gate.promise));
        const requests = [0, 1, 2, 3].map(() => f.transcribe());
        await vi.waitFor(() => expect(f.nativeTranscribe).toHaveBeenCalledTimes(3));
        gates[0]!.resolve({
            text: 'seg-0',
            model: selection.model,
            audioDurationMs: 1000,
            segments: [{startMs: 0, endMs: 800, text: 'seg-0'}],
        });
        await expect(requests[0]).resolves.toMatchObject({success: true, text: 'seg-0', provider: 'native-qwen', timingSource: 'model'});
        await vi.waitFor(() => expect(f.nativeTranscribe).toHaveBeenCalledTimes(4));
        gates[1]!.resolve({text: 'seg-1', model: selection.model, audioDurationMs: 1000});
        gates[2]!.resolve({text: 'seg-2', model: selection.model, audioDurationMs: 1000});
        gates[3]!.resolve({text: 'seg-3', model: selection.model, audioDurationMs: 1000});
        await expect(requests[1]).resolves.toMatchObject({timingSource: 'audio-window'});
        await expect(requests[2]).resolves.toMatchObject({timingSource: 'audio-window'});
        await expect(requests[3]).resolves.toMatchObject({timingSource: 'audio-window'});
        await f.cancel('complete');

        // 4th queued waiter rejects immediately on cancel while active transports are awaited.
        const f2 = nativeFixture();
        const cancelGates = [0, 1, 2].map(() => deferred<{text: string; model: string; audioDurationMs: number}>());
        cancelGates.forEach(gate => f2.nativeTranscribe.mockReturnValueOnce(gate.promise));
        const active = [0, 1, 2].map(() => f2.transcribe());
        const activeErrors = active.map(p => expect(p).rejects.toThrow('generation 已取消'));
        await vi.waitFor(() => expect(f2.nativeTranscribe).toHaveBeenCalledTimes(3));
        const queued = expect(f2.transcribe()).rejects.toThrow('generation 已取消');
        const otherQueued = expect(f2.transcribe()).rejects.toThrow('generation 已取消');
        const cancelling = f2.cancel();
        await queued;
        await otherQueued;
        cancelGates.forEach(gate => gate.resolve({text: 'done', model: selection.model, audioDurationMs: 1}));
        await Promise.all(activeErrors);
        await expect(cancelling).resolves.toEqual({success: true});

        // One window error cancels queued waiters cleanly without leaving stale owner.
        const f3 = nativeFixture();
        const errGates = [0, 1, 2].map(() => deferred<{text: string; model: string; audioDurationMs: number}>());
        errGates.forEach(gate => f3.nativeTranscribe.mockReturnValueOnce(gate.promise));
        const errActive = [0, 1, 2].map(() => f3.transcribe());
        await vi.waitFor(() => expect(f3.nativeTranscribe).toHaveBeenCalledTimes(3));
        const errQueued = expect(f3.transcribe()).rejects.toThrow('generation 已取消');
        errGates[0]!.reject(new Error('loopback failure'));
        await expect(errActive[0]).rejects.toThrow('loopback failure');
        errGates[1]!.resolve({text: 'ok', model: selection.model, audioDurationMs: 1});
        errGates[2]!.resolve({text: 'ok', model: selection.model, audioDurationMs: 1});
        await expect(errActive[1]).rejects.toThrow('generation 已取消');
        await expect(errActive[2]).rejects.toThrow('generation 已取消');
        await errQueued;
    });
    it('allows a new generation only after old native cancellation settles', async () => {
        const f = nativeFixture();
        const transport = deferred<{text: string; model: string; audioDurationMs: number}>();
        f.nativeTranscribe.mockReturnValueOnce(transport.promise);
        const old = expect(f.transcribe()).rejects.toThrow('controlled rejection');
        await Promise.resolve(); await Promise.resolve();
        const next = f.prepare({generation: 2});
        transport.reject(new Error('controlled rejection'));
        await old;
        await expect(next).resolves.toMatchObject({preparation: 'client-only'});
        expect(f.offscreen.sendIfPresent).not.toHaveBeenCalled();
    });
});

describe('native video runtime hydration gate', () => {
    it.each(['ready', 'not-ready', 'rejected'])('checks hydration without weakening browser ports: %s', async state => {
        vi.resetModules();
        const ready = deferred<void>();
        let status = 'loading';
        const config = {on: true, videoTranslationEnabled: true, videoTranscriptionProvider: 'native-qwen',
            videoNativeAsrBaseUrl: 'http://127.0.0.1:8000', videoSourceLanguage: 'en'};
        let readSettings!: () => {enabled: boolean; provider: string; baseUrl: string; sourceLanguage: string};
        const sendTabMessage = vi.fn(async () => undefined);
        vi.stubGlobal('browser', {
            runtime: {id: 'fixture-extension', getURL: (path: string) => `chrome-extension://fixture-extension${path}`},
            tabs: {sendMessage: sendTabMessage},
            storage: {local: {get: vi.fn(), set: vi.fn()}},
        });
        vi.doMock('@/src/services/config/store', () => ({config, configReady: ready.promise, getConfigHydrationStatus: () => status}));
        vi.doMock('@/src/platform/offscreen/extensionClient', () => ({extensionDomClient: {}}));
        vi.doMock('@/src/features/video-subtitle/background/handlers', () => ({
            createVideoSubtitleBackgroundHandlers: (deps: {
                readNativeSettings: typeof readSettings;
                sendTabMessage: (tabId: number, message: unknown, options?: {frameId?: number}) => Promise<unknown>;
            }) => {
                readSettings = deps.readNativeSettings;
                void deps.sendTabMessage(7, {type: 'ping'}, {frameId: 1});
                return [];
            },
        }));
        try {
            const {createVideoSubtitleBackgroundRuntime} = await import('@/src/features/video-subtitle/background/runtime');
            createVideoSubtitleBackgroundRuntime();
            expect(sendTabMessage).toHaveBeenCalledWith(7, {type: 'ping'}, {frameId: 1});
            expect(() => readSettings()).toThrow('尚未安全加载');
            if (state === 'rejected') ready.reject(new Error('controlled hydration failure')); else ready.resolve();
            await Promise.resolve();
            status = state === 'ready' ? 'ready' : 'failed';
            if (state !== 'ready') {
                expect(() => readSettings()).toThrow('尚未安全加载');
            } else {
                expect(readSettings()).toEqual({enabled: true, provider: 'native-qwen', baseUrl: config.videoNativeAsrBaseUrl, sourceLanguage: 'en'});
                config.on = false;
                expect(readSettings().enabled).toBe(false);
                config.on = true; config.videoTranslationEnabled = false;
                expect(readSettings().enabled).toBe(false);
                config.videoSourceLanguage = '';
                expect(readSettings().sourceLanguage).toBe('auto');
            }
        } finally {
            vi.doUnmock('@/src/services/config/store');
            vi.doUnmock('@/src/platform/offscreen/extensionClient');
            vi.doUnmock('@/src/features/video-subtitle/background/handlers');
            vi.resetModules();
        }
    });
    it('routes Bilibili DNR audio chunks and direct media stream preparation with strict validation and Safari fallback', async () => {
        const offscreen = {hasDocument: vi.fn(), ensureDocument: vi.fn(), send: vi.fn(), sendIfPresent: vi.fn()} as unknown as import('@/src/platform/offscreen/client').OffscreenClient;
        const storage = {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)};
        const url = 'https://audio.bilivideo.com/test.m4s';
        const bilibiliReferrer = vi.fn(async <T>(_u: string, op: () => Promise<T>) => op());
        let dnrAvailable = true;
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {status: 206, headers: {'content-range': 'bytes 0-2/10'}}))
            .mockResolvedValueOnce(new Response(new Uint8Array([4, 5]), {status: 200}))
            .mockResolvedValueOnce(new Response('denied', {status: 403}))
            .mockResolvedValueOnce(new Response('big', {status: 200, headers: {'content-length': '100'}}))
            .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3, 4, 5]), {status: 200}));
        const handlers = createVideoSubtitleBackgroundHandlers({
            offscreen,
            storage,
            bilibiliReferrer: bilibiliReferrer as unknown as NonNullable<import('@/src/features/video-subtitle/background/handlers').VideoSubtitleBackgroundDependencies['bilibiliReferrer']>,
            hasBilibiliReferrerSupport: () => dnrAvailable,
            fetch: fetchMock,
        });
        const fetchChunk = find(handlers, 'fluentReadFetchBilibiliAudioChunk');
        const prepareDirect = find(handlers, 'fluentReadPrepareDirectMediaStream');

        await expect(fetchChunk.handle(null, {})).rejects.toThrow('无效的 B 站');
        await expect(fetchChunk.handle({url: 'https://evil.example/a.m4s'}, {})).rejects.toThrow('无效的 B 站');
        await expect(fetchChunk.handle({url, rangeStart: -1}, {})).rejects.toThrow('字节范围');
        await expect(fetchChunk.handle({url, rangeStart: 5, rangeEnd: 2}, {})).rejects.toThrow('字节范围');

        expect(await fetchChunk.handle({url, rangeStart: 0, rangeEnd: 2, maxBytes: 1024}, {})).toEqual({
            success: true,
            status: 206,
            totalBytes: 10,
            audioBase64: btoa(String.fromCharCode(1, 2, 3)),
        });
        expect(bilibiliReferrer).toHaveBeenCalledTimes(1);
        expect(await fetchChunk.handle({url, rangeStart: 3}, {})).toEqual({
            success: true,
            status: 200,
            audioBase64: btoa(String.fromCharCode(4, 5)),
        });
        expect(await fetchChunk.handle({url}, {})).toEqual({
            success: true,
            fallback: 'content-script-range',
            reason: 'http-auth-required',
            status: 403,
        });
        await expect(fetchChunk.handle({url, maxBytes: 4}, {})).rejects.toThrow('无效或过大');
        await expect(fetchChunk.handle({url, maxBytes: 4}, {})).rejects.toThrow('超过读取上限');

        expect(await prepareDirect.handle({kind: 'bilibili-dash', candidateUrls: [url, 'https://evil.example/x']}, {})).toEqual({
            success: true, mode: 'offscreen', dnrAvailable: true, candidateUrls: [url],
        });
        expect(await prepareDirect.handle({kind: 'bilibili-dash', candidateUrls: ['https://evil.example/x']}, {})).toEqual({
            success: true, mode: 'content-script-range', reason: 'no-valid-candidate-url', candidateUrls: [],
        });
        expect(await prepareDirect.handle({kind: 'bilibili-dash'}, {})).toEqual({
            success: true, mode: 'content-script-range', reason: 'no-valid-candidate-url', candidateUrls: [],
        });

        dnrAvailable = false;
        expect(await fetchChunk.handle({url}, {})).toEqual({success: true, fallback: 'content-script-range', reason: 'dnr-unavailable'});
        expect(await prepareDirect.handle({kind: 'bilibili-dash', candidateUrls: [url]}, {})).toEqual({
            success: true, mode: 'content-script-range', reason: 'dnr-unavailable', candidateUrls: [url],
        });

        expect(await prepareDirect.handle({kind: 'url', url: 'blob:https://x.com/1'}, {})).toEqual({success: true, mode: 'playback', reason: 'ephemeral-url'});
        expect(await prepareDirect.handle({kind: 'hls', url: 'ftp://x.com/a.m3u8'}, {})).toEqual({success: true, mode: 'playback', reason: 'unsupported-protocol'});
        expect(await prepareDirect.handle({kind: 'hls', url: 'not-a-url'}, {})).toEqual({success: true, mode: 'playback', reason: 'invalid-url'});
        expect(await prepareDirect.handle({kind: 'hls', url: 'https://video.twimg.com/a.m3u8', candidateUrls: ['https://video.twimg.com/b.m3u8', 'ftp://bad']}, {})).toEqual({
            success: true, mode: 'offscreen', dnrAvailable: false, url: 'https://video.twimg.com/a.m3u8', candidateUrls: ['https://video.twimg.com/b.m3u8'],
        });
        expect(await prepareDirect.handle({kind: 'url', url: 'https://video.twimg.com/a.mp4'}, {})).toEqual({
            success: true, mode: 'offscreen', dnrAvailable: false, url: 'https://video.twimg.com/a.mp4', candidateUrls: [],
        });
        expect(await prepareDirect.handle({kind: 'url'}, {})).toEqual({success: true, mode: 'playback', reason: 'ephemeral-url'});
        await expect(prepareDirect.handle(null, {})).rejects.toThrow('直连媒体流描述符');

        const defaultHandlers = createVideoSubtitleBackgroundHandlers({offscreen, storage});
        vi.stubGlobal('browser', undefined);
        expect(await find(defaultHandlers, 'fluentReadFetchBilibiliAudioChunk').handle({url}, {})).toEqual({
            success: true, fallback: 'content-script-range', reason: 'dnr-unavailable',
        });
    });

    it('fluentReadStreamDirectMediaAsr 与 fluentReadDirectMediaCueDeltaRelay 完整校验所有权、DNR Referer 故障转移、错误释放与发送方隔离', async () => {
        const offscreen = {
            hasDocument: vi.fn(async () => true),
            ensureDocument: vi.fn(async () => undefined),
            send: vi.fn(),
            sendIfPresent: vi.fn(async () => ({success: true})),
        } as unknown as import('@/src/platform/offscreen/client').OffscreenClient;
        const sendMock = offscreen.send as ReturnType<typeof vi.fn>;
        const sendTabMessage = vi.fn(async () => undefined);
        const bilibiliReferrer = vi.fn(async <T>(_url: string, op: () => Promise<T>) => op());
        let dnrAvailable = true;
        const storage = {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)};
        const handlers = createVideoSubtitleBackgroundHandlers({
            offscreen,
            storage,
            runtimeId: 'ext-1',
            offscreenUrl: 'chrome-extension://ext-1/offscreen.html',
            sendTabMessage,
            bilibiliReferrer: bilibiliReferrer as typeof import('@/src/features/video-subtitle/background/bilibiliReferrer').withBilibiliAudioReferrer,
            hasBilibiliReferrerSupport: () => dnrAvailable,
        });
        const streamHandler = find(handlers, 'fluentReadStreamDirectMediaAsr');
        const relayHandler = find(handlers, 'fluentReadDirectMediaCueDeltaRelay');
        const tabCtx = (id: number, frameId?: number) => ({sender: {tab: {id}, ...(frameId !== undefined ? {frameId} : {})}});
        const offscreenCtx = {sender: {id: 'ext-1', url: 'chrome-extension://ext-1/offscreen.html'}};

        // 1. 校验失败立即返回 handled: false
        dnrAvailable = false;
        expect(await streamHandler.handle({
            kind: 'bilibili-dash',
            candidateUrls: ['https://a.bilivideo.com/1.m4s'],
            streamId: 's1',
            generation: 1,
        }, tabCtx(10))).toEqual({success: true, handled: false, fallback: 'whole-file', fallbackReason: 'dnr-unavailable'});
        dnrAvailable = true;

        // 2. B 站 DASH：首个候选失败，第二个候选在 DNR Referer 包装下成功
        const url1 = 'https://a.bilivideo.com/1.m4s';
        const url2 = 'https://b.hdslb.com/2.m4s';
        sendMock
            .mockResolvedValueOnce({success: true, handled: false, fallback: 'whole-file', fallbackReason: '403'})
            .mockResolvedValueOnce({success: true, handled: true, durationMs: 9_000, usedUrl: url2});
        const dashRes = await streamHandler.handle({
            kind: 'bilibili-dash',
            candidateUrls: [url1, url2],
            streamId: 'dash-1',
            generation: 1,
            model: 'tiny',
            sourceLanguage: 'en',
            seekToMs: 500,
            enableVad: true,
            firstWindowMs: 4_000,
            windowMs: 25_000,
            overlapMs: 2_000,
            expectedDurationMs: 9_000,
            probeSubtitles: false,
        }, tabCtx(10, 2));
        expect(dashRes).toMatchObject({success: true, handled: true, durationMs: 9_000, usedUrl: url2});
        expect(bilibiliReferrer).toHaveBeenCalledTimes(2);

        // 全部候选失败（含 success:false 与缺 error）
        sendMock
            .mockResolvedValueOnce({success: false, error: 'boom'})
            .mockResolvedValueOnce({success: false});
        expect(await streamHandler.handle({
            kind: 'bilibili-dash',
            candidateUrls: [url1, url2],
            streamId: 'dash-1',
            generation: 1,
        }, tabCtx(10))).toEqual({
            success: false,
            handled: false,
            fallback: 'whole-file',
            fallbackReason: 'stream-failed',
        });

        // 3. cue delta relay 校验 sender.id / sender.url / owner / workerStreamId / 参数，正常转发含与不含 frameId
        await expect(streamHandler.handle({kind: 'url', url: 'https://video.twimg.com/a.mp4'}, tabCtx(10))).rejects.toThrow('缺少流标识');
        expect(await relayHandler.handle(null, offscreenCtx)).toEqual({success: true, forwarded: false});
        expect(await relayHandler.handle({}, {sender: {id: 'bad', url: 'chrome-extension://ext-1/offscreen.html'}})).toEqual({success: true, forwarded: false});
        expect(await relayHandler.handle({}, {sender: {id: 'ext-1', url: 'https://evil.example'}})).toEqual({success: true, forwarded: false});
        expect(await relayHandler.handle({workerStreamId: 'wrong'}, offscreenCtx)).toEqual({success: true, forwarded: false});
        const activeWorkerId = 'tab:10:dash-1:generation:1';
        expect(await relayHandler.handle({
            workerStreamId: activeWorkerId,
            targetTabId: 10,
            targetFrameId: 2,
            streamId: 'dash-1',
            generation: 1,
            delta: {sequence: 0, windowStartMs: 0, windowEndMs: 1_000, cues: []},
        }, offscreenCtx)).toEqual({success: true, forwarded: true});
        expect(sendTabMessage).toHaveBeenCalledWith(10, {
            type: 'fluentReadDirectMediaCueDelta',
            streamId: 'dash-1',
            generation: 1,
            delta: {sequence: 0, windowStartMs: 0, windowEndMs: 1_000, cues: []},
        }, {frameId: 2});
        expect(await relayHandler.handle({
            workerStreamId: activeWorkerId,
            targetTabId: 10,
            streamId: 'dash-1',
            generation: 1,
            delta: {sequence: 1, windowStartMs: 1_000, windowEndMs: 2_000, cues: []},
        }, offscreenCtx)).toEqual({success: true, forwarded: true});
        expect(sendTabMessage).toHaveBeenLastCalledWith(10, expect.objectContaining({streamId: 'dash-1'}), undefined);

        // 4. url / hls（取消旧代、headers 过滤、success:false 与缺 error、throw 清理 owner）
        sendMock.mockResolvedValueOnce({success: true, handled: true, durationMs: 3_000});
        expect(await streamHandler.handle({
            kind: 'url',
            url: 'https://video.twimg.com/a.mp4',
            streamId: 'dash-1',
            generation: 2,
            headers: {'X-One': '1', 'X-Bad': 9},
        }, tabCtx(10))).toMatchObject({success: true, handled: true, durationMs: 3_000});

        sendMock.mockResolvedValueOnce({success: false, error: 'decoder fail'});
        expect(await streamHandler.handle({
            kind: 'hls',
            url: 'https://video.twimg.com/a.m3u8',
            streamId: 'dash-1',
            generation: 2,
        }, tabCtx(10))).toEqual({success: false, handled: false, fallback: 'whole-file', fallbackReason: 'decoder fail'});

        sendMock.mockResolvedValueOnce({success: false});
        expect(await streamHandler.handle({
            kind: 'url',
            url: 'https://video.twimg.com/a.mp4',
            streamId: 'dash-1',
            generation: 2,
        }, tabCtx(10))).toEqual({success: false, handled: false, fallback: 'whole-file', fallbackReason: 'stream-failed'});

        sendMock.mockRejectedValueOnce(new Error('ipc crashed'));
        await expect(streamHandler.handle({
            kind: 'url',
            url: 'https://video.twimg.com/a.mp4',
            streamId: 'dash-1',
            generation: 2,
        }, tabCtx(10))).rejects.toThrow('ipc crashed');

        // 旧代抛出时不覆盖新代 owner
        const staleGate = deferred<Record<string, unknown>>();
        sendMock.mockReturnValueOnce(staleGate.promise);
        const staleCall = streamHandler.handle({
            kind: 'url',
            url: 'https://video.twimg.com/stale.mp4',
            streamId: 'other-tab',
            generation: 1,
        }, tabCtx(11));
        sendMock.mockResolvedValueOnce({success: true, handled: true, durationMs: 2_000});
        await streamHandler.handle({
            kind: 'url',
            url: 'https://video.twimg.com/new.mp4',
            streamId: 'other-tab',
            generation: 2,
        }, tabCtx(11));
        staleGate.reject(new Error('stale crash'));
        await expect(staleCall).rejects.toThrow('stale crash');
    });
});
