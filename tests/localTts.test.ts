import {afterEach, describe, expect, it, vi} from 'vitest';

import {
    LOCAL_TTS_MODE_OPTIONS,
    localTtsLanguageFamily,
    localTtsVoiceForLanguage,
    normalizeLocalTtsMode,
    normalizeLocalTtsVoice,
    supportsLocalTtsLanguage,
} from '@/src/core/config/localTts';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {prepareConfigForExport, prepareConfigForImport} from '@/src/core/config/transfer';
import {
    bindOffscreenLocalTtsHandle,
    getOffscreenLocalTtsHandle,
    LocalTtsLanguageUnsupportedError,
    LocalTtsModelNotDownloadedError,
    localTtsErrorCode,
    readOffscreenLocalTtsHandleBase64,
    releaseOffscreenLocalTtsHandle,
} from '@/src/features/local-tts/protocol';
import {
    getLocalTtsModelFileUrl,
    getLocalTtsModelLoaderUrl,
} from '@/src/features/local-tts/offscreen/modelCache';
import {createSelectionTtsSynthesizer} from '@/src/features/selection-translation/background/selectionTtsSynthesis';
import type {SelectionTtsAudio} from '@/src/features/selection-translation/background/ttsHandler';
import type {LocalTtsAudio} from '@/src/features/local-tts/protocol';
import {createLocalInferenceBudget} from '@/src/shared/onnx/resources';
import {createTtsRoutes} from '@/src/app/offscreen/routes/ttsRoutes';

function onlineAudio(): SelectionTtsAudio {
    return {audio: new Uint8Array([1]).buffer, contentType: 'audio/mpeg', voice: 'edge-voice'};
}

function localAudio(): LocalTtsAudio {
    return {audio: new Uint8Array([2]).buffer, contentType: 'audio/wav', voice: 'zf_001', backend: 'wasm'};
}

function subject(mode: string, overrides: Partial<Parameters<typeof createSelectionTtsSynthesizer>[0]> = {}) {
    const synthesizeOnline = vi.fn(async () => onlineAudio());
    const synthesizeLocal = vi.fn(async () => localAudio());
    const synthesize = createSelectionTtsSynthesizer({
        getMode: () => mode,
        getLocalVoice: () => 'auto',
        getOnlineVoices: () => ['edge-voice'],
        synthesizeOnline,
        synthesizeLocal,
        ...overrides,
    });
    return {synthesize, synthesizeLocal, synthesizeOnline};
}

describe('local TTS configuration', () => {
    it('normalizes strategy and voice values without overwriting valid settings', () => {
        expect(LOCAL_TTS_MODE_OPTIONS.map((item) => item.value)).toEqual([
            'online-first', 'local-first', 'online-only', 'local-only',
        ]);
        expect(normalizeLocalTtsMode('local-first')).toBe('local-first');
        expect(normalizeLocalTtsMode('bad')).toBe('online-first');
        expect(normalizeLocalTtsVoice('zf_001')).toBe('zf_001');
        expect(normalizeLocalTtsVoice('bad')).toBe('auto');
        expect(localTtsLanguageFamily('cmn')).toBe('zh');
        expect(localTtsLanguageFamily('en-GB')).toBe('en');
        expect(localTtsLanguageFamily('fr-FR')).toBeNull();
        expect(localTtsVoiceForLanguage('zh-CN', 'af_maple')).toBe('zf_001');
        expect(localTtsVoiceForLanguage('en-US', 'bf_vale')).toBe('bf_vale');
        expect(localTtsVoiceForLanguage('zh_TW', 'zm_010')).toBe('zm_010');
        expect(localTtsVoiceForLanguage('en', 'unknown-voice')).toBe('af_maple');
        expect(localTtsVoiceForLanguage('fr-FR', 'zf_002')).toBe('af_maple');
        for (const [language, family] of [['cmn', 'zh'], ['zho', 'zh'], ['ZH', 'zh'], ['eng', 'en'], ['en-GB', 'en'], ['fr', null], [42, null]] as const) {
            expect(localTtsLanguageFamily(language), String(language)).toBe(family);
            expect(supportsLocalTtsLanguage(language)).toBe(family !== null);
        }
        expect(new Config().selectionTtsMode).toBe('online-first');
        expect(new Config().selectionTtsLocalVoice).toBe('auto');
        expect(normalizeConfig({selectionTtsMode: 'local-only', selectionTtsLocalVoice: 'zf_001'})).toMatchObject({
            selectionTtsMode: 'local-only',
            selectionTtsLocalVoice: 'zf_001',
        });
    });

    it('keeps the pinned download URL and the Transformers.js main cache alias distinct', () => {
        const pinned = getLocalTtsModelFileUrl('onnx/model.onnx');
        const loader = getLocalTtsModelLoaderUrl('onnx/model.onnx');
        expect(pinned).toContain('/resolve/6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3/');
        expect(loader).toContain('/resolve/main/');
        expect(loader).not.toBe(pinned);
    });

    it('round-trips the user TTS choice while legacy backups keep the online-first default', () => {
        const source = normalizeConfig({
            ...new Config(),
            selectionTtsMode: 'local-only',
            selectionTtsLocalVoice: 'zf_001',
        });
        const exported = prepareConfigForExport(source);
        expect(exported).toMatchObject({selectionTtsMode: 'local-only', selectionTtsLocalVoice: 'zf_001'});
        expect(prepareConfigForImport(exported, new Config())).toMatchObject({
            selectionTtsMode: 'local-only',
            selectionTtsLocalVoice: 'zf_001',
        });

        const {selectionTtsMode: _mode, selectionTtsLocalVoice: _voice, ...legacyBackup} = exported;
        expect(prepareConfigForImport(legacyBackup, new Config())).toMatchObject({
            selectionTtsMode: 'online-first',
            selectionTtsLocalVoice: 'auto',
        });
        expect(JSON.stringify(exported)).not.toContain('onnx');
    });
});

describe('selection TTS source policy', () => {
    it('online-first does not initialize local speech when online succeeds', async () => {
        const state = subject('online-first');
        await expect(state.synthesize('hello', 'en-US', [], undefined)).resolves.toEqual(onlineAudio());
        expect(state.synthesizeOnline).toHaveBeenCalledOnce();
        expect(state.synthesizeLocal).not.toHaveBeenCalled();
    });

    it('online-first falls back to local speech after an online failure', async () => {
        const state = subject('online-first', {
            synthesizeOnline: vi.fn(async () => { throw new Error('network down'); }),
        });
        await expect(state.synthesize('你好', 'zh-CN', [], undefined)).resolves.toMatchObject({contentType: 'audio/wav', voice: 'zf_001'});
        expect(state.synthesizeLocal).toHaveBeenCalledOnce();
    });

    it('online-first reports an actionable missing-model error and never downloads automatically', async () => {
        const state = subject('online-first', {
            synthesizeOnline: vi.fn(async () => { throw new Error('network down'); }),
            synthesizeLocal: vi.fn(async () => { throw new LocalTtsModelNotDownloadedError(); }),
        });
        await expect(state.synthesize('你好', 'zh-CN', [], undefined)).rejects.toMatchObject({
            code: 'local-tts-model-not-downloaded',
        });
    });

    it('local-first uses local speech and falls online only when local is unavailable', async () => {
        const first = subject('local-first');
        await expect(first.synthesize('你好', 'zh-CN', [], undefined)).resolves.toMatchObject({contentType: 'audio/wav'});
        expect(first.synthesizeOnline).not.toHaveBeenCalled();

        const fallback = subject('local-first', {
            synthesizeLocal: vi.fn(async () => { throw new LocalTtsModelNotDownloadedError(); }),
        });
        await expect(fallback.synthesize('hello', 'en-US', [], undefined)).resolves.toEqual(onlineAudio());
        expect(fallback.synthesizeOnline).toHaveBeenCalledOnce();
    });

    it('本地音色为空时按自动音色交给本地合成', async () => {
        const state = subject('local-only', {getLocalVoice: () => ''});
        await state.synthesize('你好', 'zh-CN', [], undefined);
        expect(state.synthesizeLocal).toHaveBeenCalledWith('你好', 'zh-CN', 'auto', undefined);
    });

    it('only-online and only-local modes remain strict', async () => {
        const online = subject('online-only');
        await expect(online.synthesize('hello', 'en-US', [], undefined)).resolves.toEqual(onlineAudio());
        expect(online.synthesizeLocal).not.toHaveBeenCalled();

        const local = subject('local-only');
        await expect(local.synthesize('你好', 'zh-CN', [], undefined)).resolves.toMatchObject({contentType: 'audio/wav'});
        expect(local.synthesizeOnline).not.toHaveBeenCalled();
    });

    it('local-first treats unsupported local languages as an online fallback', async () => {
        const state = subject('local-first', {
            synthesizeLocal: vi.fn(async () => { throw new LocalTtsLanguageUnsupportedError('fr-FR'); }),
        });
        await expect(state.synthesize('bonjour', 'fr-FR', [], undefined)).resolves.toEqual(onlineAudio());
        expect(state.synthesizeOnline).toHaveBeenCalledOnce();
    });

    // 回归：本地错误经 Offscreen 消息返回后只剩普通 Error + code，instanceof 判断会失效。
    it.each([
        ['local-tts-model-not-downloaded'],
        ['local-tts-language-unsupported'],
    ])('local-first 把跨消息边界的 %s 视为本地不可用，直接交给在线结果或在线错误', async (code) => {
        const remoteError = () => Object.assign(new Error('offscreen said no'), {code});
        const fallback = subject('local-first', {synthesizeLocal: vi.fn(async () => { throw remoteError(); })});
        await expect(fallback.synthesize('hello', 'en-US', [], undefined)).resolves.toEqual(onlineAudio());

        const onlineFailure = new Error('network down');
        const bothUnavailable = subject('local-first', {
            synthesizeLocal: vi.fn(async () => { throw remoteError(); }),
            synthesizeOnline: vi.fn(async () => { throw onlineFailure; }),
        });
        await expect(bothUnavailable.synthesize('hello', 'en-US', [], undefined)).rejects.toBe(onlineFailure);
    });

    it('local-first 在真实本地合成失败后尝试在线，并在两者都失败时同时给出原因', async () => {
        const state = subject('local-first', {
            synthesizeLocal: vi.fn(async () => { throw new Error('worker crashed'); }),
            synthesizeOnline: vi.fn(async () => { throw 'offline'; }),
        });
        await expect(state.synthesize('你好', 'zh-CN', [], undefined)).rejects.toThrow('本地 TTS 和在线 TTS 均失败：worker crashed；offline');
    });

    it('online-first 在线失败时，本地不支持该语言则保留在线错误，本地真实失败则同时给出两侧原因', async () => {
        const onlineFailure = new Error('network down');
        const unsupported = subject('online-first', {
            synthesizeOnline: vi.fn(async () => { throw onlineFailure; }),
            synthesizeLocal: vi.fn(async () => { throw Object.assign(new Error('remote'), {code: 'local-tts-language-unsupported'}); }),
        });
        await expect(unsupported.synthesize('bonjour', 'fr-FR', [], undefined)).rejects.toBe(onlineFailure);

        const bothFailed = subject('online-first', {
            synthesizeOnline: vi.fn(async () => { throw 'edge offline'; }),
            synthesizeLocal: vi.fn(async () => { throw new Error('worker crashed'); }),
        });
        await expect(bothFailed.synthesize('你好', 'zh-CN', [], undefined)).rejects.toThrow('在线 TTS 和本地 TTS 均失败：edge offline；worker crashed');

        const missingModel = subject('online-first', {
            synthesizeOnline: vi.fn(async () => { throw onlineFailure; }),
            synthesizeLocal: vi.fn(async () => { throw Object.assign(new Error('remote'), {code: 'local-tts-model-not-downloaded'}); }),
        });
        await expect(missingModel.synthesize('你好', 'zh-CN', [], undefined)).rejects.toThrow('在线 TTS 失败；本地 TTS 模型尚未下载');
    });

    it('错误码读取只接受字符串 code', () => {
        expect(localTtsErrorCode(new LocalTtsModelNotDownloadedError())).toBe('local-tts-model-not-downloaded');
        expect(localTtsErrorCode(Object.assign(new Error('x'), {code: 7}))).toBeUndefined();
        expect(localTtsErrorCode(null)).toBeUndefined();
        expect(localTtsErrorCode('local-tts-model-not-downloaded')).toBeUndefined();
    });
});

class LocalTtsOwnerFakeWorker {
    static instances: LocalTtsOwnerFakeWorker[] = [];
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    terminated = false;
    lastMessage: any;

    constructor() { LocalTtsOwnerFakeWorker.instances.push(this); }
    postMessage(message: any): void { this.lastMessage = message; }
    terminate(): void { this.terminated = true; }
    reply(response: Record<string, unknown>): void { this.onmessage?.({data: response} as MessageEvent); }
    fail(message = 'worker failed'): void { this.onerror?.({message} as ErrorEvent); }
}

const ownedLocalTtsModules = new Set<typeof import('@/src/features/local-tts/offscreen/tts')>();

async function ownerWorkerAt(index: number): Promise<LocalTtsOwnerFakeWorker> {
    // 等实际公共调用发出 Worker 消息，保留真实资源预算；不假设固定两次 microtask 就已获准。
    await vi.waitFor(() => {
        expect(LocalTtsOwnerFakeWorker.instances.length).toBeGreaterThan(index);
        expect(LocalTtsOwnerFakeWorker.instances[index].lastMessage).toBeDefined();
    });
    return LocalTtsOwnerFakeWorker.instances[index];
}

async function loadLocalTtsOwner(overrides: Partial<Pick<typeof import('@/src/features/local-tts/offscreen/modelCache'),
    'cacheLocalTtsModelFiles' | 'isLocalTtsModelCached' | 'removeLocalTtsModelFiles'>> = {},
    budget?: typeof import('@/src/shared/onnx/resources')['withLocalInferenceBudget'],
): Promise<typeof import('@/src/features/local-tts/offscreen/tts')> {
    vi.resetModules();
    vi.doMock('@/src/features/local-tts/offscreen/modelCache', () => ({
        cacheLocalTtsModelFiles: vi.fn(async () => undefined),
        isLocalTtsModelCached: vi.fn(async () => true),
        removeLocalTtsModelFiles: vi.fn(async () => undefined),
        ...overrides,
    }));
    if (budget) vi.doMock('@/src/shared/onnx/resources', async original => ({
        ...await original<typeof import('@/src/shared/onnx/resources')>(),
        withLocalInferenceBudget: budget,
    }));
    vi.stubGlobal('Worker', LocalTtsOwnerFakeWorker);
    vi.stubGlobal('window', {location: {href: 'chrome-extension://test/offscreen.html'}, setTimeout, clearTimeout});
    const owner = await import('@/src/features/local-tts/offscreen/tts');
    ownedLocalTtsModules.add(owner);
    return owner;
}

describe('local TTS offscreen worker owner', () => {
    it.each(['live','cancelled'] as const)('consumes a rejected cache lookup for a %s request without constructing a worker', async state => {
        let reject!:(error:Error)=>void;const cache=vi.fn(()=>new Promise<boolean>((_,no)=>{reject=no;}));
        const owner=await loadLocalTtsOwner({isLocalTtsModelCached:cache}),controller=new AbortController();
        const result=owner.synthesizeLocalTts('hello','en','auto',controller.signal);
        const failed=expect(result).rejects.toMatchObject(state==='cancelled'?{name:'AbortError'}:{message:'cache service unavailable'});
        await vi.waitFor(()=>expect(cache).toHaveBeenCalledOnce());
        if(state==='cancelled')controller.abort();reject(new Error('cache service unavailable'));await failed;
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
    });
    afterEach(() => {
        for (const owner of ownedLocalTtsModules) owner.disposeLocalTtsWorker();
        ownedLocalTtsModules.clear();
        vi.unstubAllGlobals();
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.doUnmock('@/src/features/local-tts/offscreen/modelCache');
        vi.doUnmock('@/src/shared/onnx/resources');
        LocalTtsOwnerFakeWorker.instances = [];
    });

    it('exposes cached model status and rejects unsupported, absent or pre-canceled synthesis', async () => {
        const cache = vi.fn(async () => false);
        const owner = await loadLocalTtsOwner({isLocalTtsModelCached: cache});
        expect((await owner.getLocalTtsModelStatus()).models[0]).toMatchObject({downloaded:false});
        const aborted = new AbortController();aborted.abort();
        await expect(owner.synthesizeLocalTts('x','en','auto',aborted.signal)).rejects.toMatchObject({name:'AbortError'});
        await expect(owner.synthesizeLocalTts('x','fr','auto')).rejects.toMatchObject({code:'local-tts-language-unsupported'});
        await expect(owner.synthesizeLocalTts('x','en','auto')).rejects.toMatchObject({code:'local-tts-model-not-downloaded'});
        await expect(owner.prepareLocalTtsModel()).rejects.toThrow('本地 TTS 模型缓存不完整');
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
    });

    it('reports postMessage failures and recovers with a new worker on a later request', async () => {
        const owner = await loadLocalTtsOwner();
        const post = vi.spyOn(LocalTtsOwnerFakeWorker.prototype,'postMessage').mockImplementationOnce(() => {throw 'clone failed';});
        await expect(owner.synthesizeLocalTts('first','en','auto')).rejects.toThrow('clone failed');
        expect(LocalTtsOwnerFakeWorker.instances[0].terminated).toBe(true);post.mockRestore();
        const next = owner.synthesizeLocalTts('next','en','auto');const worker = await ownerWorkerAt(1);
        worker.reply({requestId:worker.lastMessage.requestId,success:true,audio:new ArrayBuffer(4)});
        await expect(next).resolves.toMatchObject({contentType:'audio/wav'});
    });

    it.each([
        [new Error('structured clone failed'), 'structured clone failed'],
        [null, '无法启动本地 TTS Worker'],
    ])('cleans up an active cancellation listener when Worker postMessage fails', async (failure, expected) => {
        const owner = await loadLocalTtsOwner();const controller = new AbortController();
        const post = vi.spyOn(LocalTtsOwnerFakeWorker.prototype,'postMessage').mockImplementationOnce(() => {throw failure;});
        await expect(owner.synthesizeLocalTts('first','en','auto',controller.signal)).rejects.toThrow(expected);
        expect(LocalTtsOwnerFakeWorker.instances[0].terminated).toBe(true);post.mockRestore();
    });

    it('keeps a live synthesis from being removed and rejects missing audio', async () => {
        const owner = await loadLocalTtsOwner();const pending=owner.synthesizeLocalTts('x','en','auto');
        const worker=await ownerWorkerAt(0);await expect(owner.removeLocalTtsModel()).rejects.toThrow('正在运行');
        worker.reply({requestId:worker.lastMessage.requestId,success:true});
        await expect(pending).rejects.toThrow('未返回音频');
    });

    it('reports default errors from empty Worker failures and recovers via CPU when requested', async () => {
        const owner = await loadLocalTtsOwner();const pending=owner.synthesizeLocalTts('x','en','auto');
        const first=await ownerWorkerAt(0);first.reply({requestId:first.lastMessage.requestId,success:false,retryWithCpu:true});
        const replacement=await ownerWorkerAt(1);replacement.reply({requestId:replacement.lastMessage.requestId,success:false});
        await expect(pending).rejects.toThrow('本地 TTS Worker 失败');
    });

    it('handles abort synchronously during cache lookup and consumes its later rejection', async () => {
        const controller=new AbortController();let fail!: (reason:Error)=>void;
        const status=new Promise<boolean>((_resolve,reject)=>{fail=reject;});
        const owner=await loadLocalTtsOwner({isLocalTtsModelCached:()=>{controller.abort();return status;}});
        await expect(owner.synthesizeLocalTts('x','en','auto',controller.signal)).rejects.toMatchObject({name:'AbortError'});
        fail(new Error('late cache failure'));await Promise.resolve();
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
    });

    it('resolves the extension Worker URL and handles cancellation reentered during URL lookup', async () => {
        const controller=new AbortController();
        vi.stubGlobal('chrome',{runtime:{getURL:()=>{controller.abort();return 'chrome-extension://test/localTtsWorker.js';}}});
        const owner=await loadLocalTtsOwner();
        await expect(owner.synthesizeLocalTts('x','en','auto',controller.signal)).rejects.toMatchObject({name:'AbortError'});
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
        expect(LocalTtsOwnerFakeWorker.instances[0].terminated).toBe(true);
        expect(LocalTtsOwnerFakeWorker.instances[0].lastMessage).toBeUndefined();
    });

    it('uses the default worker failure message when the event contains no details', async () => {
        const owner=await loadLocalTtsOwner();const pending=owner.synthesizeLocalTts('x','en','auto');
        const first=await ownerWorkerAt(0);first.fail('');const cpu=await ownerWorkerAt(1);cpu.fail('');
        await expect(pending).rejects.toThrow('本地 TTS Worker 已停止');
    });

    it.each([0,1,2,3,4,5,6,7,8,9,10])('keeps cancellation safe at response handoff microtask %i', async turns => {
        const owner=await loadLocalTtsOwner();const controller=new AbortController();
        const request=owner.synthesizeLocalTts('x','en','auto',controller.signal);
        const settled=request.then(value=>({value}),error=>({error}));
        const worker=await ownerWorkerAt(0);worker.reply({requestId:worker.lastMessage.requestId,success:true,audio:new ArrayBuffer(4)});
        for(let i=0;i<turns;i++)await Promise.resolve();
        controller.abort();const outcome=await settled;
        if('error' in outcome)expect(outcome.error).toMatchObject({name:'AbortError'});
        else expect(outcome.value).toMatchObject({contentType:'audio/wav'});
    });

    it.each([0,1,2,3,4,5,6])('keeps cancellation safe at cache handoff microtask %i', async turns => {
        let complete!:(value:boolean)=>void;const status=new Promise<boolean>(resolve=>{complete=resolve;});
        const owner=await loadLocalTtsOwner({isLocalTtsModelCached:()=>status});const controller=new AbortController();
        const request=owner.synthesizeLocalTts('x','en','auto',controller.signal);
        const rejected=expect(request).rejects.toMatchObject({name:'AbortError'});complete(true);
        for(let i=0;i<turns;i++)await Promise.resolve();
        controller.abort();await rejected;
    });

    it('rejects preparation, playback and repeated removal while model clearing owns the cache', async () => {
        let release!: () => void;const clearing=new Promise<void>(resolve => {release=resolve;});
        const owner = await loadLocalTtsOwner({removeLocalTtsModelFiles: () => clearing});
        const pending=owner.removeLocalTtsModel();
        await expect(owner.removeLocalTtsModel()).rejects.toThrow('正在清除');
        await expect(owner.prepareLocalTtsModel()).rejects.toThrow('正在清除');
        await expect(owner.synthesizeLocalTts('x','en','auto')).rejects.toThrow('正在清除');
        release();await pending;expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
    });

    it('rejects malformed correlated audio, ignores unrelated identities and preserves valid audio with invalid optional timings', async () => {
        vi.useFakeTimers();
        const owner = await loadLocalTtsOwner();
        const pending = owner.synthesizeLocalTts('first', 'en', 'auto');
        const rejected = expect(pending).rejects.toThrow('消息格式无效');
        const worker = await ownerWorkerAt(0), firstId = worker.lastMessage.requestId;
        worker.reply({requestId: firstId, success: true, audio: new Uint8Array(4), retryWithCpu: true});
        await rejected;
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1); expect(worker.terminated).toBe(false);
        const next = owner.synthesizeLocalTts('next', 'en', 'auto');
        let settled = false; void next.then(() => {settled = true;});
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(firstId));
        for (const requestId of ['invalid', 0, firstId, worker.lastMessage.requestId + 1])
            worker.reply({requestId, success: true, audio: new ArrayBuffer(4)});
        await Promise.resolve(); expect(settled).toBe(false);
        const audio = new ArrayBuffer(44);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio, timings: 'bad diagnostics'});
        await expect(next).resolves.toMatchObject({audio, timings: [], contentType: 'audio/wav'});
        owner.disposeLocalTtsWorker(); expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
        [4, 60_000], [8, 180_000], [undefined, 120_000],
    ])('设备内存%s时跨越30秒仍复用Worker，并在%s毫秒连续空闲后释放', async (memory, idleMs) => {
        vi.useFakeTimers();
        vi.stubGlobal('navigator', {deviceMemory: memory});
        const owner = await loadLocalTtsOwner();
        const first = owner.synthesizeLocalTts('first', 'en-US', 'auto');
        const worker = await ownerWorkerAt(0);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(4)});
        await first;
        await vi.advanceTimersByTimeAsync(40_000);
        expect(worker.terminated).toBe(false);
        const firstId = worker.lastMessage.requestId;
        const next = owner.synthesizeLocalTts('next', 'en-US', 'auto');
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(firstId));
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(4)});
        await next;
        await vi.advanceTimersByTimeAsync(idleMs - 1);
        expect(worker.terminated).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(worker.terminated).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['cache','worker'] as const)('ignores an already delivered idle callback while a new synthesis owns %s', async phase => {
        vi.useFakeTimers();vi.stubGlobal('navigator',{});
        let finishCheck!:(value:boolean)=>void;
        const check=vi.fn(async()=>true);
        const owner=await loadLocalTtsOwner({isLocalTtsModelCached:check});
        const timers=vi.spyOn(window,'setTimeout');
        const first=owner.synthesizeLocalTts('first','en-US','auto'),worker=await ownerWorkerAt(0);
        worker.reply({requestId:worker.lastMessage.requestId,success:true,audio:new ArrayBuffer(4)});await first;
        const idle=timers.mock.calls.at(-1)!;expect(idle[1]).toBe(120_000);
        const firstId=worker.lastMessage.requestId;
        if(phase==='cache'){
            // 冷启动未预热时校验缓存期间到达的旧空闲回调必须被忽略。
            owner.disposeLocalTtsWorker();
            check.mockImplementationOnce(()=>new Promise<boolean>(resolve=>{finishCheck=resolve;}));
            const next=owner.synthesizeLocalTts('next','en-US','auto');
            (idle[0] as ()=>void)();
            finishCheck(true);
            const nextWorker=await ownerWorkerAt(1);
            nextWorker.reply({requestId:nextWorker.lastMessage.requestId,success:true,audio:new ArrayBuffer(4)});
            await expect(next).resolves.toMatchObject({contentType:'audio/wav'});
            owner.disposeLocalTtsWorker();timers.mockRestore();
            return;
        }
        const next=owner.synthesizeLocalTts('next','en-US','auto');
        await vi.waitFor(()=>expect(worker.lastMessage.requestId).toBeGreaterThan(firstId));
        (idle[0] as ()=>void)();expect(worker.terminated).toBe(false);
        expect(check).toHaveBeenCalledTimes(1);
        worker.reply({requestId:worker.lastMessage.requestId,success:true,audio:new ArrayBuffer(4)});
        await expect(next).resolves.toMatchObject({contentType:'audio/wav'});
        owner.disposeLocalTtsWorker();timers.mockRestore();
    });

    it('新请求开始校验缓存时撤销旧回收计时，暖Worker跳过重复缓存校验', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('navigator', {});
        const cacheCheck = vi.fn(async () => true);
        const owner = await loadLocalTtsOwner({isLocalTtsModelCached: cacheCheck});
        const first = owner.synthesizeLocalTts('first', 'en-US', 'auto');
        const worker = await ownerWorkerAt(0);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(4)});
        await first;
        expect(cacheCheck).toHaveBeenCalledTimes(1);
        const firstId = worker.lastMessage.requestId;
        await vi.advanceTimersByTimeAsync(119_999);
        const next = owner.synthesizeLocalTts('next', 'en-US', 'auto');
        // 暖 Worker 跳过重复 CacheStorage 检查并直接发往现有 Worker，同时撤销旧空闲回收计时。
        expect(cacheCheck).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(firstId));
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(4)});
        await next;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(worker.terminated).toBe(true);
    });

    it('共享计算预算排队超过保温时间时保留暖Worker，获准后续用并重新计时', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('navigator', {});
        const budget = createLocalInferenceBudget(1);
        const owner = await loadLocalTtsOwner({}, budget);
        const first = owner.synthesizeLocalTts('first', 'en-US', 'auto');
        const worker = await ownerWorkerAt(0);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(4)});
        await first;
        const firstId = worker.lastMessage.requestId;
        let release!: () => void;
        const occupying = budget(() => new Promise<void>(resolve => {release = resolve;}));
        const next = owner.synthesizeLocalTts('next', 'en-US', 'auto');
        await vi.advanceTimersByTimeAsync(180_000);
        expect(vi.getTimerCount()).toBe(0);
        expect(worker.terminated).toBe(false);
        expect(worker.lastMessage.requestId).toBe(firstId);
        release();await occupying;
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(firstId));
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(4)});
        await next;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(worker.terminated).toBe(true);
    });

    it('disposal removes a waiting request from the shared inference budget before it becomes available', async () => {
        const budget=createLocalInferenceBudget(1);let release!:()=>void;
        const busy=budget(()=>new Promise<void>(resolve=>{release=resolve;}));
        let entered=false,settled=false;
        const tracking:typeof budget=(operation,signal)=>{entered=true;return budget(operation,signal).finally(()=>{settled=true;});};
        const owner=await loadLocalTtsOwner({},tracking);const old=owner.synthesizeLocalTts('old','en','auto');
        const result=expect(old).rejects.toMatchObject({name:'AbortError'});
        await vi.waitFor(()=>expect(entered).toBe(true));owner.disposeLocalTtsWorker();await result;
        await vi.waitFor(()=>expect(settled).toBe(true));expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
        release();await busy;
        const fresh=owner.synthesizeLocalTts('fresh','en','auto');const worker=await ownerWorkerAt(0);
        worker.reply({requestId:worker.lastMessage.requestId,success:true,audio:new ArrayBuffer(4)});
        await expect(fresh).resolves.toMatchObject({contentType:'audio/wav'});
    });

    it('rejects an old generation even if a faulty inference budget grants it after disposal', async () => {
        let release!:()=>void,entered=false;const gate=new Promise<void>(resolve=>{release=resolve;});
        const budget:typeof import('@/src/shared/onnx/resources')['withLocalInferenceBudget']=async operation=>{entered=true;await gate;return operation();};
        const owner=await loadLocalTtsOwner({},budget);const old=owner.synthesizeLocalTts('old','en','auto');
        const canceled=expect(old).rejects.toMatchObject({name:'AbortError'});
        await vi.waitFor(()=>expect(entered).toBe(true));owner.disposeLocalTtsWorker();release();await canceled;
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
    });

    it('rebuilds one fresh WASM worker after GPU failure and ignores an old worker error', async () => {
        const owner = await loadLocalTtsOwner();
        const pending = owner.synthesizeLocalTts('hello', 'en-US', 'auto');
        const first = await ownerWorkerAt(0);
        expect(first.lastMessage.device).toBeUndefined();
        first.fail('GPU worker failed');
        const replacement = await ownerWorkerAt(1);
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(2);
        expect(replacement.lastMessage.device).toBe('wasm');
        first.fail('late stale error');
        replacement.reply({requestId: replacement.lastMessage.requestId, success: true, audio: new ArrayBuffer(4), backend: 'wasm'});
        await expect(pending).resolves.toMatchObject({contentType: 'audio/wav', backend: 'wasm'});
        expect(replacement.terminated).toBe(false);
        owner.disposeLocalTtsWorker();
    });

    it('does not retry after AbortSignal cancellation', async () => {
        const owner = await loadLocalTtsOwner();
        const controller = new AbortController();
        const pending = owner.synthesizeLocalTts('hello', 'en-US', 'auto', controller.signal);
        await ownerWorkerAt(0);
        controller.abort();
        await expect(pending).rejects.toMatchObject({name: 'AbortError'});
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
        owner.disposeLocalTtsWorker();
    });

    it('returns cancellation while cache status is still pending and permits model removal', async () => {
        let finish!: (value: boolean) => void;
        const status = new Promise<boolean>(resolve => { finish = resolve; });
        const remove = vi.fn(async () => undefined);
        const owner = await loadLocalTtsOwner({isLocalTtsModelCached: () => status, removeLocalTtsModelFiles: remove});
        const controller = new AbortController();
        const request = owner.synthesizeLocalTts('hello', 'en-US', 'auto', controller.signal);
        let outcome = 'pending'; void request.then(() => {outcome = 'resolved';}, error => {outcome = error.name;});
        controller.abort();
        try {
            for(let i=0;i<20;i++)await Promise.resolve();
            expect(outcome).toBe('AbortError');
            await expect(owner.removeLocalTtsModel()).resolves.toBeUndefined();
            expect(remove).toHaveBeenCalledOnce();expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
        } finally {finish(true);await request.catch(() => undefined);}
    });

    it('cancels a queued synthesis without interrupting the active worker or waiting for it to finish', async () => {
        const owner = await loadLocalTtsOwner();
        const first = owner.synthesizeLocalTts('first', 'en-US', 'auto');
        const worker = await ownerWorkerAt(0);const firstId = worker.lastMessage.requestId;
        const controller = new AbortController();
        const queued = owner.synthesizeLocalTts('second', 'en-US', 'auto', controller.signal);
        let outcome = 'pending';void queued.then(() => {outcome = 'resolved';}, error => {outcome = error.name;});
        for(let i=0;i<20;i++)await Promise.resolve();controller.abort();
        try {
            for(let i=0;i<20;i++)await Promise.resolve();
            expect(outcome).toBe('AbortError');
            expect(worker.terminated).toBe(false);expect(worker.lastMessage.requestId).toBe(firstId);
        } finally {
            worker.reply({requestId:firstId,success:true,audio:new ArrayBuffer(4)});
            await first;await queued.catch(() => undefined);
        }
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
    });

    it('releases a burst of canceled queued calls while the active worker remains usable', async () => {
        const owner=await loadLocalTtsOwner();const first=owner.synthesizeLocalTts('first','en','auto');
        const worker=await ownerWorkerAt(0);const firstId=worker.lastMessage.requestId;
        let gc: (()=>unknown) | undefined=(globalThis as unknown as {gc?:()=>unknown}).gc;
        if(!gc && process.env.TTS_STRESS_METRICS) {
            const v8=await import('node:v8'),vm=await import('node:vm');v8.setFlagsFromString('--expose_gc');gc=vm.runInNewContext('gc') as ()=>unknown;
        }
        gc?.();const before=process.memoryUsage().heapUsed;const started=performance.now();
        const count=process.env.TTS_STRESS_METRICS ? 3000 : 8;
        let controllers:AbortController[]=Array.from({length:count},()=>new AbortController());
        let pending=controllers.map(controller=>owner.synthesizeLocalTts('queued','en','auto',controller.signal).catch(error=>error.name));
        for(let i=0;i<12;i++)await Promise.resolve();
        controllers.forEach(controller=>controller.abort());
        expect((await Promise.all(pending)).every(value=>value==='AbortError')).toBe(true);
        pending=[];controllers=[];await new Promise(resolve=>setTimeout(resolve,0));gc?.();
        if(process.env.TTS_STRESS_METRICS)console.log(JSON.stringify({count,elapsedMs:performance.now()-started,heapDelta:process.memoryUsage().heapUsed-before,gcAvailable:Boolean(gc)}));
        expect(worker.terminated).toBe(false);expect(worker.lastMessage.requestId).toBe(firstId);
        worker.reply({requestId:firstId,success:true,audio:new ArrayBuffer(4)});await first;
        const fresh=owner.synthesizeLocalTts('fresh','en','auto');await vi.waitFor(()=>expect(worker.lastMessage.requestId).toBeGreaterThan(firstId));
        worker.reply({requestId:worker.lastMessage.requestId,success:true,audio:new ArrayBuffer(4)});await expect(fresh).resolves.toMatchObject({contentType:'audio/wav'});
    }, 30_000);

    it('invalidates a hanging cache read on disposal, ignores its late failure and permits a fresh request', async () => {
        let fail!: (error: Error) => void;
        const status = new Promise<boolean>((_resolve, reject) => {fail = reject;});
        const cache = vi.fn(() => status).mockImplementationOnce(() => status).mockResolvedValue(true);
        const owner = await loadLocalTtsOwner({isLocalTtsModelCached: cache});
        const old = owner.synthesizeLocalTts('old', 'en-US', 'auto');
        const canceled = expect(old).rejects.toMatchObject({name:'AbortError'});
        owner.disposeLocalTtsWorker();await canceled;
        fail(new Error('late cache failure'));await Promise.resolve();
        const fresh = owner.synthesizeLocalTts('fresh', 'en-US', 'auto');
        const next = await ownerWorkerAt(0);next.reply({requestId:next.lastMessage.requestId,success:true,audio:new ArrayBuffer(4)});
        await expect(fresh).resolves.toMatchObject({contentType:'audio/wav'});
    });

    it('共享预算交接时取消请求不会创建Worker或留下超时计时器', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const owner = await loadLocalTtsOwner({}, async operation => {
            // 外部资源调度在交接处触发取消，owner 必须在实际创建 Worker 前再核对。
            controller.abort();
            return operation();
        });
        await expect(owner.synthesizeLocalTts('hello', 'en-US', 'auto', controller.signal))
            .rejects.toMatchObject({name: 'AbortError'});
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retries once on a structured GPU failure hint and sends the retry to a fresh CPU worker', async () => {
        const owner = await loadLocalTtsOwner();
        const pending = owner.synthesizeLocalTts('hello', 'en-US', 'auto');
        const first = await ownerWorkerAt(0);
        first.reply({requestId: first.lastMessage.requestId, success: false, retryWithCpu: true, error: 'GPU init failed'});
        const replacement = await ownerWorkerAt(1);
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(2);
        expect(replacement.lastMessage.device).toBe('wasm');
        replacement.reply({requestId: replacement.lastMessage.requestId, success: true, audio: new ArrayBuffer(4), backend: 'wasm'});
        await expect(pending).resolves.toMatchObject({backend: 'wasm'});
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(2);
        owner.disposeLocalTtsWorker();
    });

    it('does not rebuild a worker for an unhinted business failure', async () => {
        const owner = await loadLocalTtsOwner();
        const pending = owner.synthesizeLocalTts('hello', 'en-US', 'auto');
        const worker = await ownerWorkerAt(0);
        worker.reply({requestId: worker.lastMessage.requestId, success: false, error: 'invalid voice'});
        await expect(pending).rejects.toThrow('invalid voice');
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
        owner.disposeLocalTtsWorker();
    });

    it('uses separate 60 second phases for the first attempt and the single CPU retry', async () => {
        vi.useFakeTimers();
        const owner = await loadLocalTtsOwner();
        const pending = owner.synthesizeLocalTts('hello', 'en-US', 'auto');
        const rejected = expect(pending).rejects.toBeInstanceOf(Error);
        await ownerWorkerAt(0);
        vi.advanceTimersByTime(60_001);
        const replacement = await ownerWorkerAt(1);
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(2);
        expect(replacement.lastMessage.device).toBe('wasm');
        vi.advanceTimersByTime(60_000);
        await rejected;
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(2);
    });

    it('disposes queued ownership and excludes stale replies while allowing a fresh timed synthesis', async () => {
        const owner = await loadLocalTtsOwner();
        const firstRequest = owner.synthesizeLocalTts('old one', 'en-US', 'auto');
        const queuedRequest = owner.synthesizeLocalTts('old two', 'en-US', 'auto');
        const canceled = Promise.allSettled([firstRequest, queuedRequest]);
        const oldWorker = await ownerWorkerAt(0);
        owner.disposeLocalTtsWorker();
        const results = await canceled;
        expect(results).toHaveLength(2);
        for (const result of results) {
            expect(result.status).toBe('rejected');
            if (result.status === 'rejected') expect(result.reason).toMatchObject({name: 'AbortError'});
        }
        expect(oldWorker.terminated).toBe(true);
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
        const fresh = owner.synthesizeLocalTts('fresh', 'en-US', 'auto');
        const nextWorker = await ownerWorkerAt(1);
        oldWorker.reply({requestId: oldWorker.lastMessage.requestId, success: true, audio: new ArrayBuffer(1)});
        const timings = [{startChar: 0, endChar: 5, startTime: 0, endTime: 0.5}];
        nextWorker.reply({requestId: nextWorker.lastMessage.requestId, success: true, audio: new ArrayBuffer(4), timings, backend: 'wasm'});
        await expect(fresh).resolves.toMatchObject({voice: 'af_maple', backend: 'wasm', timings});
        expect(nextWorker.terminated).toBe(false);
    });

    it('forwards supplied byte progress and refuses removal while public preparation owns the cache', async () => {
        let complete!: () => void;
        const downloading = new Promise<void>(resolve => { complete = resolve; });
        const cache = vi.fn(async (onProgress?: (value: {loaded: number; total: number}) => void) => {
            onProgress?.({loaded: 3, total: 10});
            await downloading;
        });
        const owner = await loadLocalTtsOwner({cacheLocalTtsModelFiles: cache});
        const progress = vi.fn();
        const prepared = owner.prepareLocalTtsModel(false, progress);
        expect(progress).toHaveBeenCalledWith({loaded: 3, total: 10});
        await expect(owner.removeLocalTtsModel()).rejects.toThrow('正在下载');
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
        complete();
        await expect(prepared).resolves.toMatchObject({warm: false});
        await owner.removeLocalTtsModel();
        await expect(owner.prepareLocalTtsModel(false, undefined, undefined, {preference: 'mirror', customMirrorUrl: 'https://mirror.example/'})).resolves.toMatchObject({warm: false});
        const {sharedLocalModelResidency} = await import('@/src/shared/onnx/modelResidency');
        const first = owner.synthesizeLocalTts('residency-test', 'en-US', 'auto');
        const worker = await ownerWorkerAt(0);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(4), backend: 'wasm'});
        await first;
        sharedLocalModelResidency.evictIdle(0);
        expect(worker.terminated).toBe(true);
        expect(cache).toHaveBeenCalledWith(progress);
    });

    it('propagates caller AbortSignal into keepWarm preparation before and during worker warm-up', async () => {
        const controllerBefore = new AbortController();
        const owner = await loadLocalTtsOwner({
            isLocalTtsModelCached: vi.fn(async () => {
                controllerBefore.abort();
                return true;
            }),
        });
        await expect(owner.prepareLocalTtsModel(true, undefined, controllerBefore.signal))
            .rejects.toMatchObject({name: 'AbortError'});
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);

        const controllerDuring = new AbortController();
        const ownerWarm = await loadLocalTtsOwner();
        const warming = ownerWarm.prepareLocalTtsModel(true, undefined, controllerDuring.signal);
        const worker = await ownerWorkerAt(0);
        expect(worker.lastMessage).toMatchObject({type: 'prepare'});
        controllerDuring.abort();
        await expect(warming).rejects.toMatchObject({name: 'AbortError'});
        expect(worker.terminated).toBe(true);

        const completed = ownerWarm.prepareLocalTtsModel(true);
        const warmWorker = await ownerWorkerAt(1);
        warmWorker.reply({requestId: warmWorker.lastMessage.requestId, success: true, backend: 'wasm'});
        await expect(completed).resolves.toMatchObject({warm: true, backend: 'wasm'});
    });

    it('rejects keepWarm preparation without spawning a zombie worker when disposed during cache download', async () => {
        let releaseCache!: () => void;
        const owner = await loadLocalTtsOwner({
            cacheLocalTtsModelFiles: vi.fn(() => new Promise<void>(resolve => { releaseCache = resolve; })),
        });
        const preparing = owner.prepareLocalTtsModel(true);
        owner.disposeLocalTtsWorker();
        releaseCache();
        await expect(preparing).rejects.toMatchObject({name: 'AbortError'});
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(0);
    });

    it('cooperatively cancels warm synthesis without terminating the worker and reuses it after drain', async () => {
        vi.useFakeTimers();
        const owner = await loadLocalTtsOwner();
        const warm = owner.synthesizeLocalTts('warm', 'en-US', 'auto');
        const worker = await ownerWorkerAt(0);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await warm;

        const controller = new AbortController();
        const cancelled = owner.synthesizeLocalTts('long paragraph', 'en-US', 'auto', controller.signal);
        await vi.waitFor(() => expect(worker.lastMessage).toMatchObject({type: 'synthesize', text: 'long paragraph'}));
        const cancelledId = worker.lastMessage.requestId as number;

        controller.abort();
        await expect(cancelled).rejects.toMatchObject({name: 'AbortError'});
        expect(worker.terminated).toBe(false);
        expect(worker.lastMessage).toEqual({requestId: cancelledId, type: 'cancel'});

        const next = owner.synthesizeLocalTts('after cancel', 'en-US', 'auto');
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        expect(worker.lastMessage).toEqual({requestId: cancelledId, type: 'cancel'});

        worker.reply({requestId: cancelledId, success: false, cancelled: true, error: '本地 TTS 请求已取消'});
        await vi.waitFor(() => expect(worker.lastMessage).toMatchObject({type: 'synthesize', text: 'after cancel'}));
        expect(LocalTtsOwnerFakeWorker.instances).toHaveLength(1);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await expect(next).resolves.toMatchObject({contentType: 'audio/wav', backend: 'wasm'});
        owner.disposeLocalTtsWorker();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('schedules idle dispose after cooperative cancel finishes with no active synthesis', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('navigator', {});
        const owner = await loadLocalTtsOwner();
        const warm = owner.synthesizeLocalTts('warm-idle', 'en-US', 'auto');
        const worker = await ownerWorkerAt(0);
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await warm;

        const controller = new AbortController();
        const cancelled = owner.synthesizeLocalTts('cancel-then-idle', 'en-US', 'auto', controller.signal);
        await vi.waitFor(() => expect(worker.lastMessage).toMatchObject({type: 'synthesize', text: 'cancel-then-idle'}));
        const cancelledId = worker.lastMessage.requestId as number;
        controller.abort();
        await expect(cancelled).rejects.toMatchObject({name: 'AbortError'});
        expect(worker.terminated).toBe(false);
        for (let i = 0; i < 4; i += 1) await Promise.resolve();

        worker.reply({requestId: cancelledId, success: false, cancelled: true});
        await vi.advanceTimersByTimeAsync(119_999);
        expect(worker.terminated).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(worker.terminated).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('terminates the worker if cooperative cancel exceeds drain grace or cancel postMessage fails', async () => {
        vi.useFakeTimers();
        const owner = await loadLocalTtsOwner();
        const warm = owner.synthesizeLocalTts('warm-timeout', 'en-US', 'auto');
        const firstWorker = await ownerWorkerAt(0);
        firstWorker.reply({requestId: firstWorker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await warm;

        const controller1 = new AbortController();
        const hung = owner.synthesizeLocalTts('hung-cancel', 'en-US', 'auto', controller1.signal);
        await vi.waitFor(() => expect(firstWorker.lastMessage).toMatchObject({type: 'synthesize', text: 'hung-cancel'}));
        controller1.abort();
        await expect(hung).rejects.toMatchObject({name: 'AbortError'});
        expect(firstWorker.terminated).toBe(false);

        await vi.advanceTimersByTimeAsync(1_500);
        expect(firstWorker.terminated).toBe(true);
        expect(vi.getTimerCount()).toBe(0);

        const warm2 = owner.synthesizeLocalTts('warm-throw', 'en-US', 'auto');
        const secondWorker = await ownerWorkerAt(1);
        secondWorker.reply({requestId: secondWorker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await warm2;

        const controller2 = new AbortController();
        const failingCancel = owner.synthesizeLocalTts('throw-cancel', 'en-US', 'auto', controller2.signal);
        await vi.waitFor(() => expect(secondWorker.lastMessage).toMatchObject({type: 'synthesize', text: 'throw-cancel'}));
        const spy = vi.spyOn(secondWorker, 'postMessage').mockImplementationOnce(() => { throw new Error('port closed'); });
        controller2.abort();
        await expect(failingCancel).rejects.toMatchObject({name: 'AbortError'});
        expect(secondWorker.terminated).toBe(true);
        spy.mockRestore();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('uses a shorter 20 second WebGPU timeout after session warmup before falling back to CPU', async () => {
        vi.useFakeTimers();
        const owner = await loadLocalTtsOwner();
        const warm = owner.synthesizeLocalTts('gpu-warm', 'en-US', 'auto');
        const gpuWorker = await ownerWorkerAt(0);
        gpuWorker.reply({requestId: gpuWorker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'webgpu'});
        await warm;

        const next = owner.synthesizeLocalTts('gpu-hang', 'en-US', 'auto');
        await vi.waitFor(() => expect(gpuWorker.lastMessage).toMatchObject({type: 'synthesize', text: 'gpu-hang'}));
        await vi.advanceTimersByTimeAsync(20_000);
        const cpuWorker = await ownerWorkerAt(1);
        expect(gpuWorker.terminated).toBe(true);
        expect(cpuWorker.lastMessage).toMatchObject({type: 'synthesize', text: 'gpu-hang', device: 'wasm'});
        cpuWorker.reply({requestId: cpuWorker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await expect(next).resolves.toMatchObject({backend: 'wasm'});
        // Subsequent utterance after sessionGpuUnavailable skips GPU probe directly with device: 'wasm'.
        const nextCpu = owner.synthesizeLocalTts('after-gpu-fail', 'en-US', 'auto');
        await vi.waitFor(() => expect(cpuWorker.lastMessage).toMatchObject({type: 'synthesize', text: 'after-gpu-fail', device: 'wasm'}));
        cpuWorker.reply({requestId: cpuWorker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await expect(nextCpu).resolves.toMatchObject({backend: 'wasm'});
        owner.disposeLocalTtsWorker();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('caches repeated utterances in bounded LRU memory, coalesces concurrent duplicates, and clears on remove/dispose', async () => {
        const owner = await loadLocalTtsOwner();
        const c1 = new AbortController();
        const c2 = new AbortController();
        const p1 = owner.synthesizeLocalTts('  hello world  ', 'en-US', 'auto', c1.signal, 1.004);
        const p2 = owner.synthesizeLocalTts('hello world', 'en-US', 'auto', c2.signal, 1);
        const worker = await ownerWorkerAt(0);
        const firstId = worker.lastMessage.requestId as number;
        c1.abort();
        await expect(p1).rejects.toMatchObject({name: 'AbortError'});
        expect(worker.terminated).toBe(false);
        const audio = new ArrayBuffer(16);
        worker.reply({requestId: firstId, success: true, audio, backend: 'wasm'});
        await expect(p2).resolves.toMatchObject({audio, voice: 'af_maple', backend: 'wasm'});

        const hit = await owner.synthesizeLocalTts('hello world', 'en-US', 'auto', undefined, 1);
        expect(hit.audio).toBe(audio);
        expect(worker.lastMessage.requestId).toBe(firstId);

        const blank = owner.synthesizeLocalTts('   ', 'en-US', 'auto');
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(firstId));
        worker.reply({requestId: worker.lastMessage.requestId, success: false, error: '本地 TTS 文本为空'});
        await expect(blank).rejects.toThrow('本地 TTS 文本为空');

        let lastId = worker.lastMessage.requestId as number;
        const nextWorkerReply = async (audioBuf: ArrayBuffer) => {
            await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(lastId), {interval: 1});
            lastId = worker.lastMessage.requestId as number;
            worker.reply({requestId: lastId, success: true, audio: audioBuf, backend: 'wasm'});
        };
        const oversize = owner.synthesizeLocalTts('oversize', 'en-US', 'auto');
        await nextWorkerReply(new ArrayBuffer(17 * 1024 * 1024));
        await oversize;
        const oversizeAgain = owner.synthesizeLocalTts('oversize', 'en-US', 'auto');
        await nextWorkerReply(new ArrayBuffer(8));
        await oversizeAgain;

        await owner.synthesizeLocalTts('hello world', 'en-US', 'auto');
        for (let i = 0; i < 24; i += 1) {
            const p = owner.synthesizeLocalTts(`entry-${i}`, 'en-US', 'auto');
            await nextWorkerReply(new ArrayBuffer(1024));
            await p;
        }
        const evictedCount = owner.synthesizeLocalTts('oversize', 'en-US', 'auto');
        await nextWorkerReply(new ArrayBuffer(10 * 1024 * 1024));
        await evictedCount;

        const big2 = owner.synthesizeLocalTts('big-2', 'en-US', 'auto');
        await nextWorkerReply(new ArrayBuffer(10 * 1024 * 1024));
        await big2;

        await owner.removeLocalTtsModel();
        const afterRemove = owner.synthesizeLocalTts('big-2', 'en-US', 'auto');
        const workerAfterRemove = await ownerWorkerAt(1);
        workerAfterRemove.reply({requestId: workerAfterRemove.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await afterRemove;
        owner.disposeLocalTtsWorker();

        for (let turns = 0; turns <= 4; turns += 1) {
            const race = owner.synthesizeLocalTts(`race-${turns}`, 'en-US', 'auto');
            const settled = race.then(() => undefined, () => undefined);
            const raceWorker = await ownerWorkerAt(LocalTtsOwnerFakeWorker.instances.length - 1);
            raceWorker.reply({requestId: raceWorker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
            for (let i = 0; i < turns; i += 1) await Promise.resolve();
            owner.disposeLocalTtsWorker();
            await settled;
        }

        const cancelCtrl = new AbortController();
        const abortedSameKey = owner.synthesizeLocalTts('same-tick-replay', 'en-US', 'auto', cancelCtrl.signal);
        const firstWorker = await ownerWorkerAt(LocalTtsOwnerFakeWorker.instances.length - 1);
        cancelCtrl.abort();
        const replayedSameKey = owner.synthesizeLocalTts('same-tick-replay', 'en-US', 'auto');
        await expect(abortedSameKey).rejects.toMatchObject({name: 'AbortError'});
        const replayWorker = await ownerWorkerAt(LocalTtsOwnerFakeWorker.instances.length - 1);
        expect(replayWorker).not.toBe(firstWorker);
        const replayAudio = new ArrayBuffer(12);
        replayWorker.reply({requestId: replayWorker.lastMessage.requestId, success: true, audio: replayAudio, backend: 'wasm'});
        await expect(replayedSameKey).resolves.toMatchObject({audio: replayAudio, backend: 'wasm'});

        const staleCtrl = new AbortController();
        const staleCall = owner.synthesizeLocalTts('dispose-then-abort', 'en-US', 'auto', staleCtrl.signal);
        await vi.waitFor(() => expect(replayWorker.lastMessage).toMatchObject({text: 'dispose-then-abort'}));
        owner.disposeLocalTtsWorker();
        staleCtrl.abort();
        await expect(staleCall).rejects.toMatchObject({name: 'AbortError'});
    });

    it('uses native Uint8Array.prototype.toBase64 in ttsRoutes when available', async () => {
        const bytes = new Uint8Array([82, 73, 70, 70]);
        const toBase64 = vi.fn(() => 'UklGRg==');
        const proto = Uint8Array.prototype as Uint8Array & {toBase64?: () => string};
        const original = proto.toBase64;
        proto.toBase64 = toBase64;
        try {
            const routes = createTtsRoutes({
                ttsPlayer: {} as never,
                localTts: {
                    synthesize: vi.fn(async () => ({audio: bytes.buffer, contentType: 'audio/wav' as const, voice: 'zf_001'})),
                    prepare: vi.fn(),
                    status: vi.fn(),
                    removeModel: vi.fn(),
                },
            } as never);
            const response = await new Promise<Record<string, unknown>>((resolve) => {
                routes.LOCAL_TTS_SYNTHESIZE!(
                    {type: 'LOCAL_TTS_SYNTHESIZE', requestId: 'native-b64', text: 'hi', language: 'en-US', voice: 'zf_001'},
                    {},
                    (res) => resolve(res as Record<string, unknown>),
                );
            });
            expect(toBase64).toHaveBeenCalledOnce();
            expect(response).toMatchObject({success: true, audioBase64: 'UklGRg=='});
        } finally {
            if (original === undefined) Reflect.deleteProperty(proto, 'toBase64');
            else proto.toBase64 = original;
        }
    });

    it('streams local TTS WAV chunks, stitches into LRU cache for 0ms replay, and enforces stream guards', async () => {
        const makeWav = (pcmBytes: number, rate = 24_000): ArrayBuffer => {
            const buf = new ArrayBuffer(44 + pcmBytes);
            const view = new DataView(buf);
            view.setUint32(4, 36 + pcmBytes, true);
            view.setUint32(24, rate, true);
            view.setUint32(40, pcmBytes, true);
            new Uint8Array(buf, 44).fill(7);
            return buf;
        };
        const owner = await loadLocalTtsOwner();

        const aborted = new AbortController();
        aborted.abort();
        await expect(owner.synthesizeLocalTtsWavStream('hi', 'en-US', 'auto', vi.fn(), aborted.signal)).rejects.toMatchObject({name: 'AbortError'});
        await expect(owner.synthesizeLocalTtsWavStream('hi', 'fr-FR', 'auto', vi.fn())).rejects.toMatchObject({code: 'local-tts-language-unsupported'});

        const received: Array<{chunkIndex: number; byteLength: number; durationSeconds: number}> = [];
        const streaming = owner.synthesizeLocalTtsWavStream(
            'Stream test sentence',
            'en-US',
            'auto',
            (chunk) => received.push({chunkIndex: chunk.chunkIndex, byteLength: chunk.audio.byteLength, durationSeconds: chunk.durationSeconds}),
        );
        const worker = await ownerWorkerAt(0);
        expect(worker.lastMessage).toMatchObject({type: 'synthesize', stream: true});
        const reqId = worker.lastMessage.requestId as number;

        worker.reply({requestId: reqId, success: true, chunk: true, chunkIndex: 0, audio: makeWav(4800), samplingRate: 24_000, timings: [{startChar: 0, endChar: 6, startTime: 0, endTime: 0.1}], backend: 'wasm'});
        worker.reply({requestId: reqId, success: true, chunk: true});
        worker.reply({requestId: reqId, success: true, chunk: true, chunkIndex: 1, audio: makeWav(4800), backend: 'wasm'});
        worker.reply({requestId: reqId, success: true, done: true, samplingRate: 24_000, timings: [{startChar: 0, endChar: 11, startTime: 0, endTime: 0.2}], backend: 'wasm'});
        const result = await streaming;
        expect(result).toMatchObject({voice: 'af_maple', backend: 'wasm', samplingRate: 24_000});
        expect(received).toHaveLength(2);
        expect(received[0]).toMatchObject({chunkIndex: 0, byteLength: 44 + 4800});

        const cachedChunks: number[] = [];
        const replay = await owner.synthesizeLocalTtsWavStream('Stream test sentence', 'en-US', 'auto', (c) => cachedChunks.push(c.audio.byteLength));
        expect(replay).toMatchObject({voice: 'af_maple', backend: 'wasm', samplingRate: 24_000});
        expect(cachedChunks).toEqual([44 + 9600]);
        expect(worker.lastMessage.requestId).toBe(reqId);

        const single = owner.synthesizeLocalTtsWavStream('Single chunk', 'en-US', 'auto', vi.fn());
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(reqId));
        const singleId = worker.lastMessage.requestId as number;
        worker.reply({requestId: singleId, success: true, chunk: true, audio: makeWav(40, 0), backend: 'wasm'});
        worker.reply({requestId: singleId, success: true, done: true, backend: 'wasm'});
        await single;

        const shortBuf = owner.synthesizeLocalTts('Short cached', 'en-US', 'auto');
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(singleId));
        worker.reply({requestId: worker.lastMessage.requestId, success: true, audio: new ArrayBuffer(8), backend: 'wasm'});
        await shortBuf;
        const shortReplay = await owner.synthesizeLocalTtsWavStream('Short cached', 'en-US', 'auto', vi.fn());
        expect(shortReplay.samplingRate).toBe(24_000);

        const beforeBigId = worker.lastMessage.requestId as number;
        const bigStream = owner.synthesizeLocalTtsWavStream('Oversize stream', 'en-US', 'auto', vi.fn());
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(beforeBigId));
        const bigId = worker.lastMessage.requestId as number;
        worker.reply({requestId: bigId, success: true, chunk: true, chunkIndex: 0, audio: makeWav(17 * 1024 * 1024), samplingRate: 24_000, backend: 'wasm'});
        worker.reply({requestId: bigId, success: true, done: true, samplingRate: 24_000, backend: 'wasm'});
        await bigStream;

        const badStitch = owner.synthesizeLocalTtsWavStream('Bad stitch', 'en-US', 'auto', vi.fn());
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(bigId));
        const badStitchId = worker.lastMessage.requestId as number;
        worker.reply({requestId: badStitchId, success: true, chunk: true, chunkIndex: 0, audio: new ArrayBuffer(10), backend: 'wasm'});
        worker.reply({requestId: badStitchId, success: true, chunk: true, chunkIndex: 1, audio: new ArrayBuffer(10), backend: 'wasm'});
        worker.reply({requestId: badStitchId, success: true, done: true, backend: 'wasm'});
        await badStitch;

        const emptyStream = owner.synthesizeLocalTtsWavStream('Empty stream', 'en-US', 'auto', vi.fn());
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(badStitchId));
        worker.reply({requestId: worker.lastMessage.requestId, success: true, done: true, backend: 'wasm'});
        await expect(emptyStream).rejects.toThrow('本地 TTS 未返回音频');

        const beforeBlankId = worker.lastMessage.requestId as number;
        const blankStream = owner.synthesizeLocalTtsWavStream('   ', 'en-US', 'auto', vi.fn());
        await vi.waitFor(() => expect(worker.lastMessage.requestId).toBeGreaterThan(beforeBlankId));
        worker.reply({requestId: worker.lastMessage.requestId, success: false, error: '本地 TTS 文本为空'});
        await expect(blankStream).rejects.toThrow('本地 TTS 文本为空');

        const uncachedOwner = await loadLocalTtsOwner({isLocalTtsModelCached: vi.fn(async () => false)});
        await expect(uncachedOwner.synthesizeLocalTtsWavStream('x', 'en-US', 'auto', vi.fn())).rejects.toMatchObject({code: 'local-tts-model-not-downloaded'});

        let finishClear!: () => void;
        const clearingOwner = await loadLocalTtsOwner({removeLocalTtsModelFiles: () => new Promise<void>(r => { finishClear = r; })});
        const clearing = clearingOwner.removeLocalTtsModel();
        await expect(clearingOwner.synthesizeLocalTtsWavStream('x', 'en-US', 'auto', vi.fn())).rejects.toThrow('正在清除');
        finishClear();
        await clearing;

        const abortCtrl = new AbortController();
        const abortCacheOwner = await loadLocalTtsOwner({
            isLocalTtsModelCached: vi.fn(async () => { abortCtrl.abort(); return true; }),
        });
        await expect(abortCacheOwner.synthesizeLocalTtsWavStream('x', 'en-US', 'auto', vi.fn(), abortCtrl.signal)).rejects.toMatchObject({name: 'AbortError'});

        for (let turns = 0; turns <= 4; turns += 1) {
            let resolveCache!: (v: boolean) => void;
            const microOwner = await loadLocalTtsOwner({
                isLocalTtsModelCached: () => new Promise<boolean>(r => { resolveCache = r; }),
            });
            const ctrl = new AbortController();
            const p = microOwner.synthesizeLocalTtsWavStream(`cache-micro-${turns}`, 'en-US', 'auto', vi.fn(), ctrl.signal);
            const settled = p.then(() => undefined, () => undefined);
            resolveCache(true);
            for (let i = 0; i < turns; i += 1) await Promise.resolve();
            ctrl.abort();
            await settled;
        }
        for (let turns = 0; turns <= 6; turns += 1) {
            const microOwner = await loadLocalTtsOwner();
            const workerIndex = LocalTtsOwnerFakeWorker.instances.length;
            const ctrl = new AbortController();
            const p = microOwner.synthesizeLocalTtsWavStream(`done-micro-${turns}`, 'en-US', 'auto', vi.fn(), ctrl.signal);
            const settled = p.then(() => undefined, () => undefined);
            const w = await ownerWorkerAt(workerIndex);
            w.reply({requestId: w.lastMessage.requestId, success: true, chunk: true, chunkIndex: 0, audio: makeWav(100), samplingRate: 24_000, backend: 'wasm'});
            w.reply({requestId: w.lastMessage.requestId, success: true, done: true, samplingRate: 24_000, backend: 'wasm'});
            for (let i = 0; i < turns; i += 1) await Promise.resolve();
            ctrl.abort();
            await settled;
        }

        const disposeOwner = await loadLocalTtsOwner();
        const raceStream = disposeOwner.synthesizeLocalTtsWavStream('dispose-mid', 'en-US', 'auto', vi.fn());
        const raceWorker = await ownerWorkerAt(LocalTtsOwnerFakeWorker.instances.length - 1);
        const raceId = raceWorker.lastMessage.requestId as number;
        raceWorker.reply({requestId: raceId, success: true, chunk: true, chunkIndex: 0, audio: makeWav(100), samplingRate: 24_000, backend: 'wasm'});
        disposeOwner.disposeLocalTtsWorker();
        await expect(raceStream).rejects.toMatchObject({name: 'AbortError'});

        const orphan = new ArrayBuffer(0);
        expect(getOffscreenLocalTtsHandle(orphan)).toBeUndefined();
        await expect(readOffscreenLocalTtsHandleBase64(orphan)).rejects.toThrow('句柄已失效');
        await expect(releaseOffscreenLocalTtsHandle(orphan)).resolves.toBeUndefined();
        const releaseSpy = vi.fn(async () => undefined);
        bindOffscreenLocalTtsHandle(orphan, {
            offscreenAudioId: 'h-1',
            readBase64: async () => ({audioBase64: 'UklGRg==', contentType: 'audio/wav'}),
            release: releaseSpy,
        });
        expect(getOffscreenLocalTtsHandle(orphan)).toBe('h-1');
        await expect(readOffscreenLocalTtsHandleBase64(orphan)).resolves.toEqual({audioBase64: 'UklGRg==', contentType: 'audio/wav'});
        await releaseOffscreenLocalTtsHandle(orphan);
        expect(releaseSpy).toHaveBeenCalledOnce();
    });

    it('handles progressive stream handles, stitched buffer handles, eviction, claim timeout, startup fallback, and cleanup in ttsRoutes', async () => {
        vi.useFakeTimers();
        const makeWav = (fill: number, pcmLen = 8): ArrayBuffer => {
            const buf = new ArrayBuffer(44 + pcmLen);
            const v = new DataView(buf);
            v.setUint32(4, 36 + pcmLen, true);
            v.setUint32(24, 24_000, true);
            v.setUint32(40, pcmLen, true);
            new Uint8Array(buf, 44).fill(fill);
            return buf;
        };
        const callRoute = (routes: ReturnType<typeof createTtsRoutes>, msg: Record<string, unknown>) =>
            new Promise<Record<string, unknown>>((resolve) => {
                routes[msg.type as string]!(msg, {}, (res) => resolve(res as Record<string, unknown>));
            });
        const reserveToken = async (routes: ReturnType<typeof createTtsRoutes>, clientRequestId: string) => {
            const rev = await callRoute(routes, {type: 'READ_SELECTION_TTS_REVISION'});
            const res = await callRoute(routes, {type: 'RESERVE_SELECTION_TTS', tabId: 1, clientRequestId, expectedRevision: rev.revision});
            return res.playbackToken as string;
        };

        const playedPayloads: Record<string, unknown>[] = [];
        const streamControllers: Array<{appendChunk: ReturnType<typeof vi.fn>; finish: ReturnType<typeof vi.fn>; fail: ReturnType<typeof vi.fn>}> = [];
        const playStream = vi.fn(async (_req: unknown, _first: unknown, _opts?: {onCancel?: () => void}) => {
            const ctrl = {appendChunk: vi.fn(), finish: vi.fn(), fail: vi.fn()};
            streamControllers.push(ctrl);
            return ctrl;
        });
        let emitChunk!: (chunk: import('@/src/features/local-tts/protocol').LocalTtsStreamChunk) => void;
        let finishStream!: () => void;
        let failStream!: (err: unknown) => void;
        let lastStreamSignal!: AbortSignal;
        const synthesizeWavStream = vi.fn((_req: unknown, onChunk: typeof emitChunk, signal: AbortSignal) => {
            emitChunk = onChunk;
            lastStreamSignal = signal;
            return new Promise<import('@/src/features/local-tts/protocol').LocalTtsStreamResult>((resolve, reject) => {
                finishStream = () => resolve({voice: 'zf_001', samplingRate: 24_000, backend: 'wasm'});
                failStream = reject;
            });
        });
        const streamRoutes = createTtsRoutes({
            ttsPlayer: {
                play: vi.fn(async (payload: Record<string, unknown>) => { playedPayloads.push(payload); }),
                playStream,
                stop: vi.fn(() => true),
                seek: vi.fn(() => false),
            },
            localTts: {synthesize: vi.fn(), synthesizeWavStream, prepare: vi.fn(), status: vi.fn(), removeModel: vi.fn(async () => undefined)},
        } as never);

        // Missing handle errors & no-op release.
        const tokMissing = await reserveToken(streamRoutes, 'play-miss');
        expect(await callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-miss', playbackToken: tokMissing, offscreenAudioId: 'nonexistent',
        })).toMatchObject({success: false, errorCode: 'offscreen-audio-missing'});
        expect(await callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: 'nonexistent'}))
            .toMatchObject({success: false, errorCode: 'offscreen-audio-missing'});
        expect(await callRoute(streamRoutes, {type: 'LOCAL_TTS_RELEASE_AUDIO_HANDLE', offscreenAudioId: 'nonexistent'})).toEqual({success: true});

        // Progressive stream handle path: Chunk 0 resolves synthesize immediately, PLAY claims & replays queued Chunks 1..2, Chunks 3..4 append live, finish ends.
        const synthStreamP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-1', text: '第一句。第二句。', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(1), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001', timings: [{startChar: 0, endChar: 4, startTime: 0, endTime: 0.5}], backend: 'wasm'});
        const synthStreamRes = await synthStreamP;
        expect(synthStreamRes).toMatchObject({success: true, offscreenAudioId: expect.any(String), voice: 'zf_001'});
        const streamHandleId = synthStreamRes.offscreenAudioId as string;

        emitChunk({audio: makeWav(2), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 1, voice: 'zf_001', timings: [{startChar: 4, endChar: 8, startTime: 0.5, endTime: 1}]});
        emitChunk({audio: makeWav(2), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 2, voice: 'zf_001'});
        const tokStream = await reserveToken(streamRoutes, 'play-stream-1');
        expect(await callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-stream-1', playbackToken: tokStream, offscreenAudioId: streamHandleId, contentType: 'audio/wav',
        })).toEqual({success: true});
        // Double-claim of already-claimed stream handle is rejected while handle remains readable for background caching.
        const tokStreamDup = await reserveToken(streamRoutes, 'play-stream-dup');
        expect(await callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-stream-dup', playbackToken: tokStreamDup, offscreenAudioId: streamHandleId, contentType: 'audio/wav',
        })).toMatchObject({success: false, errorCode: 'offscreen-audio-missing'});
        expect(streamControllers[0].appendChunk).toHaveBeenCalledTimes(2);
        emitChunk({audio: makeWav(3), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 3, voice: 'zf_001', timings: [{startChar: 4, endChar: 8, startTime: 1, endTime: 1.5}]});
        emitChunk({audio: makeWav(3), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 4, voice: 'zf_001'});
        expect(streamControllers[0].appendChunk).toHaveBeenCalledTimes(4);
        finishStream();
        await Promise.resolve();
        expect(streamControllers[0].finish).toHaveBeenCalledOnce();

        // Stream handle read as Base64 converts to cached buffer handle; re-reading and PLAY_SELECTION_TTS exercise kind === 'buffer' branches.
        const synthReadP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-read', text: 'read', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(4), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const readHandleId = (await synthReadP).offscreenAudioId as string;
        emitChunk({audio: makeWav(5), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 1, voice: 'zf_001'});
        const readStreamP = callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: readHandleId});
        finishStream();
        expect(await readStreamP).toMatchObject({success: true, audioBase64: expect.any(String), contentType: 'audio/wav'});
        // Second read hits cached kind === 'buffer'.
        expect(await callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: readHandleId}))
            .toMatchObject({success: true, audioBase64: expect.any(String), contentType: 'audio/wav'});
        // PLAY_SELECTION_TTS on cached kind === 'buffer' (with and without explicit contentType).
        const tokBuf1 = await reserveToken(streamRoutes, 'play-buf-1');
        expect(await callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-buf-1', playbackToken: tokBuf1, offscreenAudioId: readHandleId,
        })).toEqual({success: true});
        expect(playedPayloads.at(-1)!.audioBytes).toBeInstanceOf(Uint8Array);
        expect(playedPayloads.at(-1)!.contentType).toBe('audio/wav');
        const tokBuf2 = await reserveToken(streamRoutes, 'play-buf-2');
        expect(await callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-buf-2', playbackToken: tokBuf2, offscreenAudioId: readHandleId, contentType: 'audio/ogg',
        })).toEqual({success: true});
        expect(playedPayloads.at(-1)!.contentType).toBe('audio/ogg');
        expect(await callRoute(streamRoutes, {type: 'LOCAL_TTS_RELEASE_AUDIO_HANDLE', offscreenAudioId: readHandleId})).toEqual({success: true});

        // Single-chunk stream handle read.
        const synthReadSingleP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-read-1', text: 'read1', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(4), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const readSingleId = (await synthReadSingleP).offscreenAudioId as string;
        finishStream();
        expect(await callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: readSingleId}))
            .toMatchObject({success: true, audioBase64: expect.any(String), contentType: 'audio/wav'});

        // Fill 9 handles to trigger MAX_OFFSCREEN_AUDIO_HANDLES (>8) eviction, convert last to buffer handle, then TTL expiry (>60s), then removeModel clearAllHandles.
        let lastEvictId = '';
        for (let i = 0; i < 9; i += 1) {
            const p = callRoute(streamRoutes, {
                type: 'LOCAL_TTS_SYNTHESIZE', requestId: `evict-${i}`, text: 'hi', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
            });
            await Promise.resolve();
            emitChunk({audio: makeWav(i), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
            lastEvictId = (await p).offscreenAudioId as string;
            finishStream();
            await Promise.resolve();
        }
        expect(await callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: lastEvictId}))
            .toMatchObject({success: true});
        await vi.advanceTimersByTimeAsync(60_001);
        expect(await callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: lastEvictId}))
            .toMatchObject({success: false, errorCode: 'offscreen-audio-missing'});
        const beforeRemoveP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 'before-remove', text: 'hi', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(1), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        await beforeRemoveP;
        await callRoute(streamRoutes, {type: 'LOCAL_TTS_REMOVE_MODEL'});
        expect(lastStreamSignal.aborted).toBe(true);

        // Stream handle failing AFTER chunk 0 propagates to READ and to PLAY.
        const synthErrReadP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-err-read', text: 'err', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(6), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const errReadId = (await synthErrReadP).offscreenAudioId as string;
        const readErrP = callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: errReadId});
        failStream(new Error('stream broke mid-way'));
        expect(await readErrP).toMatchObject({success: false, error: 'stream broke mid-way'});

        // Stream finished / failed BEFORE PLAY claims it.
        const synthFinBeforePlay = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-fin-pre', text: 'fin', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(7), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const finPreId = (await synthFinBeforePlay).offscreenAudioId as string;
        finishStream();
        await Promise.resolve();
        const tokFin = await reserveToken(streamRoutes, 'play-fin-pre');
        await callRoute(streamRoutes, {type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-fin-pre', playbackToken: tokFin, offscreenAudioId: finPreId});
        expect(streamControllers.at(-1)!.finish).toHaveBeenCalledOnce();

        const synthFailBeforePlay = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-fail-pre', text: 'fail', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(8), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const failPreId = (await synthFailBeforePlay).offscreenAudioId as string;
        failStream(new Error('late error'));
        await Promise.resolve();
        const tokFail = await reserveToken(streamRoutes, 'play-fail-pre');
        await callRoute(streamRoutes, {type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-fail-pre', playbackToken: tokFail, offscreenAudioId: failPreId});
        expect(streamControllers.at(-1)!.fail).toHaveBeenCalledOnce();

        // Releasing a finished unclaimed stream handle does not call abort.
        const synthFinRel = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-fin-rel', text: 'finrel', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(9), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const finRelId = (await synthFinRel).offscreenAudioId as string;
        finishStream();
        await Promise.resolve();
        await callRoute(streamRoutes, {type: 'LOCAL_TTS_RELEASE_AUDIO_HANDLE', offscreenAudioId: finRelId});
        expect(lastStreamSignal.aborted).toBe(false);

        // Unclaimed stream handle auto-aborts after 15s claim timeout; empty/failed stream before Chunk 0 rejects.
        const synthTimeoutP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-timeout', text: 'unclaimed', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(9), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        await synthTimeoutP;
        expect(lastStreamSignal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(lastStreamSignal.aborted).toBe(true);

        const synthEmptyP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-empty', text: 'empty', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        finishStream();
        expect(await synthEmptyP).toMatchObject({success: false, error: '本地 TTS 未返回音频'});

        const synthFailFirstP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-fail0', text: 'fail0', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        failStream(new Error('first chunk failed'));
        expect(await synthFailFirstP).toMatchObject({success: false, error: 'first chunk failed'});

        const synthCancelP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-cancel0', text: 'cancel0', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        await callRoute(streamRoutes, {type: 'CANCEL_LOCAL_TTS_OFFSCREEN', requestId: 's-cancel0'});
        expect(lastStreamSignal.aborted).toBe(true);
        failStream(new DOMException('aborted', 'AbortError'));
        expect(await synthCancelP).toMatchObject({success: false, cancelled: true});

        // Stream PLAY startup rejection preserves handle & stream for LOCAL_TTS_READ_AUDIO_HANDLE page fallback,
        // re-arms 15s claim timeout when unread, and handles already-finished or mid-flight-released handles cleanly.
        const synthFallbackP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-fallback', text: '第一句。第二句。', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(1), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const fallbackHandleId = (await synthFallbackP).offscreenAudioId as string;
        playStream.mockRejectedValueOnce(new Error('autoplay blocked'));
        const tokFallback = await reserveToken(streamRoutes, 'play-fallback');
        expect(await callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-fallback', playbackToken: tokFallback, offscreenAudioId: fallbackHandleId,
        })).toMatchObject({success: false, error: 'autoplay blocked'});
        expect(lastStreamSignal.aborted).toBe(false);
        const fallbackReadP = callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: fallbackHandleId});
        emitChunk({audio: makeWav(2), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 1, voice: 'zf_001'});
        finishStream();
        const fallbackRead = await fallbackReadP;
        expect(fallbackRead).toMatchObject({success: true, contentType: 'audio/wav'});
        expect(Buffer.from(fallbackRead.audioBase64 as string, 'base64').byteLength).toBe(44 + 16);

        const synthUnreadFailP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-unread-fail', text: 'unread', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(3), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const unreadFailId = (await synthUnreadFailP).offscreenAudioId as string;
        playStream.mockRejectedValueOnce(new Error('device unavailable'));
        const tokUnreadFail = await reserveToken(streamRoutes, 'play-unread-fail');
        expect(await callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-unread-fail', playbackToken: tokUnreadFail, offscreenAudioId: unreadFailId,
        })).toMatchObject({success: false, error: 'device unavailable'});
        expect(lastStreamSignal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(14_999);
        expect(lastStreamSignal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(lastStreamSignal.aborted).toBe(true);

        const synthFinFailP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-fin-fail', text: 'finished', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(4), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const finFailId = (await synthFinFailP).offscreenAudioId as string;
        finishStream();
        await Promise.resolve();
        playStream.mockRejectedValueOnce(new Error('audio locked'));
        const tokFinFail = await reserveToken(streamRoutes, 'play-fin-fail');
        expect(await callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-fin-fail', playbackToken: tokFinFail, offscreenAudioId: finFailId,
        })).toMatchObject({success: false, error: 'audio locked'});
        expect(vi.getTimerCount()).toBe(0);
        expect(await callRoute(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: finFailId}))
            .toMatchObject({success: true, audioBase64: expect.any(String), contentType: 'audio/wav'});

        const synthRelDuringStartP = callRoute(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-rel-start', text: 'race', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: makeWav(5), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const relStartId = (await synthRelDuringStartP).offscreenAudioId as string;
        let rejectPendingStart!: (err: unknown) => void;
        playStream.mockImplementationOnce(() => new Promise((_res, rej) => { rejectPendingStart = rej; }));
        const tokRelStart = await reserveToken(streamRoutes, 'play-rel-start');
        const pendingStartPlay = callRoute(streamRoutes, {
            type: 'PLAY_SELECTION_TTS', tabId: 1, clientRequestId: 'play-rel-start', playbackToken: tokRelStart, offscreenAudioId: relStartId,
        });
        await Promise.resolve();
        await callRoute(streamRoutes, {type: 'LOCAL_TTS_RELEASE_AUDIO_HANDLE', offscreenAudioId: relStartId});
        rejectPendingStart(new Error('start aborted'));
        expect(await pendingStartPlay).toMatchObject({success: false, error: 'start aborted'});
        expect(vi.getTimerCount()).toBe(0);
    });

    it('LOCAL_TTS_READ_AUDIO_HANDLE 等待 completion 期间被释放后不复活旧句柄', async () => {
        const callRouteLocal = (routes: ReturnType<typeof createTtsRoutes>, msg: Record<string, unknown>) =>
            new Promise<Record<string, unknown>>((resolve) => {
                routes[msg.type as string]!(msg, {}, (res) => resolve(res as Record<string, unknown>));
            });
        let emitChunk!: (chunk: {audio: ArrayBuffer; samplingRate: number; durationSeconds: number; chunkIndex: number; voice: string}) => void;
        let finishStream!: () => void;
        const streamRoutes = createTtsRoutes({
            translate: vi.fn(),
            fetchImage: vi.fn(),
            translateImage: vi.fn(),
            translateArea: vi.fn(),
            downloadOcrLanguages: vi.fn(),
            ttsPlayer: {
                play: vi.fn(),
                playStream: vi.fn(async () => ({appendChunk: vi.fn(), finish: vi.fn(), fail: vi.fn()})),
                stop: vi.fn(() => false),
                seek: vi.fn(() => false),
            },
            localTts: {
                prepare: vi.fn(),
                status: vi.fn(),
                removeModel: vi.fn(),
                synthesize: vi.fn(),
                synthesizeWavStream: vi.fn(async (_req, onChunk) => {
                    emitChunk = onChunk;
                    await new Promise<void>(resolve => { finishStream = resolve; });
                }),
            },
        } as never);
        const synthP = callRouteLocal(streamRoutes, {
            type: 'LOCAL_TTS_SYNTHESIZE', requestId: 's-no-resurrect', text: 'hello', language: 'zh-CN', voice: 'zf_001', preferHandle: true,
        });
        await Promise.resolve();
        emitChunk({audio: new ArrayBuffer(48), samplingRate: 24_000, durationSeconds: 0.5, chunkIndex: 0, voice: 'zf_001'});
        const handleId = (await synthP).offscreenAudioId as string;
        const readP = callRouteLocal(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: handleId});
        await Promise.resolve();
        await callRouteLocal(streamRoutes, {type: 'LOCAL_TTS_RELEASE_AUDIO_HANDLE', offscreenAudioId: handleId});
        finishStream();
        expect(await readP).toMatchObject({success: false, errorCode: 'offscreen-audio-missing'});
        expect(await callRouteLocal(streamRoutes, {type: 'LOCAL_TTS_READ_AUDIO_HANDLE', offscreenAudioId: handleId}))
            .toMatchObject({success: false, errorCode: 'offscreen-audio-missing'});
    });
});
