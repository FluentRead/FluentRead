import {parseHTML} from 'linkedom';
import {translationSnapshot, ttsPreparation} from './helpers/localInferenceFixtures';
import {LOCAL_TRANSLATION_MODEL_IDS} from '@/src/core/config/localTranslation';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createFirefoxBackgroundDocument} from '@/src/platform/offscreen/firefoxDocument';
import {createExtensionDomClient} from '@/src/platform/offscreen/extensionClient';
import {createExtensionPageRuntime, installExtensionPageMessageListener, type ExtensionPageMessageTarget} from '@/src/platform/offscreen/extensionPageMessaging';
import {chromeOffscreenClient, type OffscreenRuntimeApi} from '@/src/platform/offscreen/client';
import {createVideoAiKeepAlive} from '@/src/app/offscreen/runtime';
import {createOffscreenMessageListener, type OffscreenMessageDependencies} from '@/src/app/offscreen/messageRouter';
import {createImageTranslationOffscreenAdapter} from '@/src/features/image-translation/background/offscreenAdapter';
import {createAreaTranslationOffscreenAdapter} from '@/src/features/area-translation/background/offscreenAdapter';
import {createSelectionTtsOffscreenAdapter} from '@/src/features/selection-translation/background/offscreenAdapter';

const getURL = (path: string) => `moz-extension://test/${path.replace(/^\//u, '')}`;
const documentOptions = {url: 'offscreen.html', reasons: [], justification: 'test'};

function makeDocument(): Document {
    return parseHTML('<html><body></body></html>').document as unknown as Document;
}

function createSubject(overrides: Partial<OffscreenMessageDependencies> = {}, browser = 'firefox') {
    const document = makeDocument();
    const dependencies: OffscreenMessageDependencies = {
        translate: vi.fn(async () => 'translated'),
        ttsPlayer: {play: vi.fn(async () => undefined), stop: vi.fn(), seek: vi.fn(() => true)},
        fetchImage: vi.fn(async () => 'data:image/png;base64,AA=='),
        translateImage: vi.fn(async () => ({image: 'data:image/png;base64,AA==', lines: []})),
        translateArea: vi.fn(async () => ({image: 'data:image/png;base64,AA==', lines: []})),
        downloadOcrLanguages: vi.fn(async () => undefined),
        videoAi: {
            transcribe: vi.fn(async () => ({text: 'hello', cues: []})),
            prepare: vi.fn(async () => ({model: 'tiny' as const, ready: true})),
            cancel: vi.fn(async () => undefined),
        },
        ...overrides,
    };
    const listener = createOffscreenMessageListener(dependencies);
    let failNextBusinessMessage = false;
    const deliver = (message: unknown, callback: (response: unknown) => void) => {
        const type = (message as {type: string}).type;
        if (failNextBusinessMessage && type === 'FLUENT_READ_IMAGE_FETCH_OFFSCREEN') {
            failNextBusinessMessage = false;
            throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        expect(document.querySelectorAll('iframe')).toHaveLength(1);
        expect(listener(message, {}, callback)).toBe(true);
    };
    if (browser === 'safari' || browser === 'firefox') {
        const createElement = document.createElement.bind(document);
        document.createElement = ((tag: string) => {
            const element = createElement(tag);
            if (tag === 'iframe') {
                const target: ExtensionPageMessageTarget = {};
                installExtensionPageMessageListener(target, (message, _sender, reply) => {deliver(message, reply); return true;});
                Object.defineProperty(element, 'contentWindow', {value: target});
            }
            return element;
        }) as typeof document.createElement;
    }
    const runtime: OffscreenRuntimeApi & {getURL: typeof getURL} = {
        getURL: path => `${browser === 'safari' ? 'safari-web-extension' : 'moz-extension'}://test/${path.replace(/^\//u, '')}`,
        sendMessage: vi.fn((message, callback) => {
            if (browser === 'safari' || browser === 'firefox') throw new Error(`${browser} 同源页面消息不应走原生 runtime.sendMessage`);
            deliver(message, callback);
        }),
    };
    const client = createExtensionDomClient({browser, manifestVersion: 2}, () => runtime, () => document);
    return {document, runtime, client, dependencies, loseReceiver: () => { failNextBusinessMessage = true; }};
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('@/src/platform/browser/capabilities');
    vi.doUnmock('@/src/app/offscreen/imageTranslation');
    vi.doUnmock('@/src/app/offscreen/translation');
    for (const id of ['@/src/features/local-translation/offscreen/translation', '@/src/features/local-tts/offscreen/tts', '@/src/features/video-subtitle/offscreen/transcription']) vi.doUnmock(id);
    vi.resetModules();
});

describe('Firefox and Safari shared DOM runtime', () => {
    it('releases ordinary OCR and cached Chrome models when the shared runtime page exits', async () => {
        const disposeOcr = vi.fn(), disposeChrome = vi.fn();
        const removeOcr = vi.fn(async () => undefined);
        const translateChrome = vi.fn(async (_data: unknown, _env: unknown, _signal?: AbortSignal) => 'ok');
        vi.doMock('@/src/app/offscreen/imageTranslation', async importOriginal => ({
            ...await importOriginal<typeof import('@/src/app/offscreen/imageTranslation')>(),
            removeImageOcrLanguages: removeOcr,
            disposeImageOcrWorker: disposeOcr,
        }));
        vi.doMock('@/src/app/offscreen/translation', async importOriginal => ({
            ...await importOriginal<typeof import('@/src/app/offscreen/translation')>(),
            translateWithChromeApi: translateChrome,
            disposeChromeTranslationModels: disposeChrome,
        }));
        const addEventListener = vi.fn();
        const removeListener = vi.fn();
        let listener!: (message: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean;
        const environment = {};
        vi.stubGlobal('self', environment);
        vi.stubGlobal('window', {addEventListener});
        vi.stubGlobal('chrome', {runtime: {
            id: 'exit-test', onMessage: {addListener: (fn: typeof listener) => { listener = fn; }, removeListener},
            sendMessage: vi.fn(),
        }});
        const {startOffscreenApp} = await import('@/src/app/offscreen/runtime');
        // 未触发任何懒加载路由时，pagehide 不加载也不释放未初始化模块，并移除 runtime 监听。
        startOffscreenApp();
        expect(addEventListener).toHaveBeenCalledWith('pagehide', expect.any(Function), {once: true});
        addEventListener.mock.calls[0][1]();
        expect(removeListener).toHaveBeenCalledWith(listener);
        expect(disposeOcr).not.toHaveBeenCalled();
        expect(disposeChrome).not.toHaveBeenCalled();

        // 触发 OCR 与 Chrome 翻译懒加载后，pagehide 精确释放对应资源并中止在途路由请求。
        startOffscreenApp();
        const send = (message: Record<string, unknown>) => new Promise(resolve => listener({target: 'offscreen', ...message}, {id: 'exit-test'}, resolve));
        await send({type: 'FLUENT_READ_IMAGE_OCR_REMOVE_OFFSCREEN', languages: ['eng']});
        await send({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'exit-chrome', data: {text: 'hi'}});
        let inFlightSignal!: AbortSignal;
        translateChrome.mockImplementationOnce((_data: unknown, _env: unknown, signal?: AbortSignal) => {
            inFlightSignal = signal!;
            return new Promise<string>(() => undefined);
        });
        const pendingChrome = send({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'exit-chrome-inflight', data: {text: 'pending'}});
        await Promise.resolve();
        addEventListener.mock.calls[1][1]();
        expect(inFlightSignal.aborted).toBe(true);
        await expect(pendingChrome).resolves.toMatchObject({success: false, cancelled: true});
        expect(disposeOcr).toHaveBeenCalledOnce();
        expect(disposeChrome).toHaveBeenCalledWith(environment);
    });
    it('owns one hidden extension frame and recreates it after removal without touching unrelated nodes', async () => {
        const document = makeDocument();
        const unrelated = document.createElement('div');
        document.body.append(unrelated);
        const host = createFirefoxBackgroundDocument(() => document, getURL);
        expect(host.getMessageTarget()).toBeUndefined();
        await expect(host.getContexts()).resolves.toEqual([]);
        await host.closeDocument!();
        await host.createDocument(documentOptions);
        const frame = document.querySelector('iframe')!;
        expect(host.getMessageTarget()).toBe(frame.contentWindow);
        expect(frame.hidden).toBe(true);
        expect(frame.src).toBe(getURL('offscreen.html'));
        await host.createDocument(documentOptions);
        expect(document.querySelector('iframe')).toBe(frame);
        await expect(host.getContexts()).resolves.toEqual([{url: frame.src}]);
        frame.remove();
        await expect(host.getContexts()).resolves.toEqual([]);
        await host.createDocument(documentOptions);
        expect(document.querySelector('iframe')).not.toBe(frame);
        await host.closeDocument!();
        expect(document.querySelector('iframe')).toBeNull();
        expect(unrelated.isConnected).toBe(true);
        await expect(host.getContexts()).resolves.toEqual([]);
    });

    it('reports unavailable background DOM before starting any business request', async () => {
        const host = createFirefoxBackgroundDocument(() => undefined, getURL);
        await expect(host.createDocument(documentOptions)).rejects.toThrow('扩展后台页面尚未就绪');
        const empty = createFirefoxBackgroundDocument(() => ({body: null}) as unknown as Document, getURL);
        await expect(empty.createDocument(documentOptions)).rejects.toThrow('扩展后台页面尚未就绪');
    });

    it('reuses the native client outside Firefox/Safari MV2 without reading document or runtime globals', () => {
        const getRuntime = vi.fn();
        const getDocument = vi.fn();
        for (const target of [{browser: 'chrome', manifestVersion: 3 as const}, {browser: 'firefox', manifestVersion: 3 as const}, {browser: 'safari', manifestVersion: 3 as const}]) {
            expect(createExtensionDomClient(target, getRuntime, getDocument)).toBe(chromeOffscreenClient);
        }
        expect(getRuntime).not.toHaveBeenCalled();
        expect(getDocument).not.toHaveBeenCalled();
    });

    it.each(['firefox', 'safari'])('%s uses the existing image, area, TTS and video protocols through one shared receiver and frame', async browser => {
        const {client, document, dependencies} = createSubject({}, browser);
        const image = createImageTranslationOffscreenAdapter(client);
        const area = createAreaTranslationOffscreenAdapter(client);
        const tts = createSelectionTtsOffscreenAdapter(client);
        await expect(client.sendIfPresent({type: 'STOP_SELECTION_TTS'})).resolves.toBeUndefined();
        expect(document.querySelector('iframe')).toBeNull();
        await Promise.all([client.ensureDocument(), client.ensureDocument()]);
        expect(document.querySelector('iframe')!.src).toBe(`${browser === 'safari' ? 'safari-web-extension' : 'moz-extension'}://test/offscreen.html`);
        await expect(image.fetchImage('https://example.test/a.png')).resolves.toBe('data:image/png;base64,AA==');
        await expect(image.translateImage('data:image/png;base64,AA==', 'en', 'image')).resolves.toMatchObject({lines: []});
        const selection = {left: 0, top: 0, width: 20, height: 20, viewportWidth: 100, viewportHeight: 100};
        await expect(area.translateArea('data:image/png;base64,AA==', 'en', 'area', selection)).resolves.toMatchObject({lines: []});
        await tts.play({audioBase64: 'AA==', contentType: 'audio/wav', tabId: 7, clientRequestId: 'tts-a'});
        await tts.stop({tabId: 7, clientRequestId: 'tts-a'});
        await expect(client.send({type: 'VIDEO_AI_PREPARE', model: 'tiny'})).resolves.toMatchObject({ready: true});
        await expect(client.send({type: 'VIDEO_AI_TRANSCRIBE', streamId: 'stream-a', audioPcm16Base64: 'AAAA'})).resolves.toMatchObject({text: 'hello'});
        await client.sendIfPresent({type: 'VIDEO_AI_CANCEL', streamId: 'stream-a'});
        expect(dependencies.fetchImage).toHaveBeenCalledOnce();
        expect(dependencies.translateArea).toHaveBeenCalledWith('data:image/png;base64,AA==', 'en', 'area', selection, expect.any(AbortSignal), expect.any(String));
        expect(dependencies.ttsPlayer.play).toHaveBeenCalledOnce();
        expect(dependencies.ttsPlayer.stop).toHaveBeenCalledOnce();
        expect(dependencies.videoAi!.cancel).toHaveBeenCalledWith('stream-a', 'cancel');
        expect(document.querySelectorAll('iframe')).toHaveLength(1);
        await expect(client.hasDocument()).resolves.toBe(true);
    });

    it.each(['firefox', 'safari'])('%s uses the shared receiver-loss recovery to replace only its own iframe', async browser => {
        const {client, document, loseReceiver} = createSubject({}, browser);
        await client.ensureDocument();
        const firstFrame = document.querySelector('iframe');
        loseReceiver();
        await expect(createImageTranslationOffscreenAdapter(client).fetchImage('https://pbs.twimg.com/media/image.png'))
            .resolves.toBe('data:image/png;base64,AA==');
        expect(firstFrame!.isConnected).toBe(false);
        expect(document.querySelectorAll('iframe')).toHaveLength(1);
        expect(document.querySelector('iframe')).not.toBe(firstFrame);
    });

    it.each(['firefox', 'safari'])('%s delivers caller cancellation to the existing image router and rejects late work', async browser => {
        let resolveImage!: (value: string) => void;
        const fetchImage = vi.fn((_url: string, _signal: AbortSignal) => new Promise<string>(resolve => { resolveImage = resolve; }));
        const {client, document} = createSubject({fetchImage}, browser);
        const controller = new AbortController();
        const pending = createImageTranslationOffscreenAdapter(client).fetchImage('https://pbs.twimg.com/media/image.png', {
            requestId: 'image-cancel', signal: controller.signal, timeoutMs: 5_000,
        });
        await vi.waitFor(() => expect(fetchImage).toHaveBeenCalledOnce());
        const failure = expect(pending).rejects.toMatchObject({name: 'AbortError'});
        controller.abort();
        await failure;
        expect(fetchImage.mock.calls[0][1].aborted).toBe(true);
        resolveImage('data:image/png;base64,AA==');
        await Promise.resolve();
        expect(document.querySelectorAll('iframe')).toHaveLength(1);
    });

    it.each(['firefox', 'safari'])('binds the production %s selector lazily to its background document and native messaging', async browser => {
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser, manifestVersion: 2}}));
        const subject = createSubject({}, browser);
        vi.stubGlobal('document', subject.document);
        vi.stubGlobal('chrome', {runtime: subject.runtime});
        const {extensionDomClient} = await import('@/src/platform/offscreen/extensionClient');
        expect(subject.document.querySelector('iframe')).toBeNull();
        await extensionDomClient.ensureDocument();
        await expect(extensionDomClient.hasDocument()).resolves.toBe(true);
    });

    it('finishes and stops shared audio when native messaging returns void instead of a Promise', async () => {
        const audios: any[] = [];
        class Audio {
            src = '';
            preload = '';
            onended: (() => void) | null = null;
            onerror: (() => void) | null = null;
            pause = vi.fn();
            load = vi.fn();
            play = vi.fn(async () => undefined);
            removeAttribute() { this.src = ''; }
            constructor() { audios.push(this); }
        }
        const notifications: unknown[] = [];
        const readLastError = vi.fn(() => ({message: 'The receiving tab has closed'}));
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('Audio', Audio);
        vi.stubGlobal('window', {addEventListener: vi.fn()});
        const runtimeId = 'controlled-firefox-extension';
        vi.stubGlobal('chrome', {runtime: {
            id: runtimeId,
            onMessage: {addListener: (value: typeof listener) => { listener = value; }},
            sendMessage: (message: unknown, callback?: () => void) => {
                notifications.push(message);
                callback?.();
                // Firefox's chrome API deliberately returns undefined.
            },
            get lastError() { return readLastError(); },
        }});
        const {startOffscreenApp} = await import('@/src/app/offscreen/runtime');
        startOffscreenApp();
        const send = (message: Record<string, unknown>, sender: unknown = {id: runtimeId}) => new Promise(resolve => {
            listener({target: 'offscreen', ...message}, sender, resolve);
        });
        const route = {tabId: 7, clientRequestId: 'firefox-audio', frameId: 0, ownerUrl: 'https://controlled.example/read'};
        const play = {type: 'PLAY_SELECTION_TTS', audioBase64: 'AA==', contentType: 'audio/wav', ...route};
        for (const sender of [{}, {id: 'other-extension'}, {id: runtimeId, tab: {id: 7}}]) {
            await expect(send(play, sender)).resolves.toMatchObject({success: false});
        }
        expect(audios).toHaveLength(0);
        const revision = await send({type: 'READ_SELECTION_TTS_REVISION'}) as {revision: string};
        const permit = await send({type: 'RESERVE_SELECTION_TTS', ...route, expectedRevision: revision.revision}) as {playbackToken: string};
        await expect(send({...play, playbackToken: permit.playbackToken})).resolves.toEqual({success: true});
        for (const type of ['STOP_SELECTION_TTS', 'SEEK_SELECTION_TTS']) {
            await expect(send({type, ...route, offsetSeconds: 5}, {id: runtimeId, tab: {id: 7}}))
                .resolves.toMatchObject({success: false});
        }
        expect(audios[0].pause).not.toHaveBeenCalled();
        expect(() => audios[0].onended()).not.toThrow();
        const nextRevision = await send({type: 'READ_SELECTION_TTS_REVISION'}) as {revision: string};
        const nextPermit = await send({type: 'RESERVE_SELECTION_TTS', ...route, expectedRevision: nextRevision.revision}) as {playbackToken: string};
        await expect(send({...play, playbackToken: nextPermit.playbackToken})).resolves.toEqual({success: true});
        await expect(send({type: 'STOP_SELECTION_TTS', ...route})).resolves.toEqual({success: true});
        expect(audios[1].pause).toHaveBeenCalledOnce();
        expect(notifications).toEqual([
            {type: 'OFFSCREEN_BOOTSTRAPPED'},
            expect.objectContaining({...route, state: 'ended'}),
            expect.objectContaining({...route, state: 'stopped'}),
        ]);
        expect(readLastError).toHaveBeenCalledTimes(3);
    });

    it('uses same-origin extensionPageMessaging for Firefox MV2 when available with safe fallback and destroy fast-fail', async () => {
        const doc = makeDocument();
        let pendingPageReply: ((response: unknown) => void) | undefined;
        let pageListenerInstalled = true;
        let throwCrossOrigin = false;
        let nativeError: {message?: string} | undefined;
        const pageTarget: ExtensionPageMessageTarget = {};
        installExtensionPageMessageListener(pageTarget, (message, sender, reply) => {
            const type = (message as {type?: string}).type;
            expect(sender.url).toBe('');
            if (type === 'OFFSCREEN_READY_PING' || type === 'FLUENT_READ_OFFSCREEN_READY') {
                reply({success: true, ready: true});
                return true;
            }
            if (type === 'HANG') {
                pendingPageReply = reply;
                return true;
            }
            reply({success: true, via: 'page'});
            return true;
        });

        const origCreateElement = doc.createElement.bind(doc);
        doc.createElement = ((tag: string) => {
            const el = origCreateElement(tag);
            if (tag === 'iframe') {
                Object.defineProperty(el, 'contentWindow', {
                    get() {
                        if (throwCrossOrigin) throw new Error('Blocked a frame with origin');
                        return pageListenerInstalled ? pageTarget : {};
                    },
                });
            }
            return el;
        }) as typeof doc.createElement;

        const nativeSend = vi.fn((message: unknown, callback: (response: unknown) => void) => {
            const type = (message as {type?: string}).type;
            if (type === 'NATIVE_ERR') {
                nativeError = {message: 'native ipc error'};
                callback(undefined);
                nativeError = undefined;
                return;
            }
            callback({success: true, via: 'native'});
        });
        const runtime: OffscreenRuntimeApi & {getURL: typeof getURL} = {
            getURL,
            get lastError() { return nativeError; },
            sendMessage: nativeSend,
        };
        const client = createExtensionDomClient({browser: 'firefox', manifestVersion: 2}, () => runtime, () => doc);

        // Zero-IPC path when same-origin listener is present.
        await expect(client.send({type: 'PING'})).resolves.toEqual({success: true, via: 'page'});
        expect(nativeSend).not.toHaveBeenCalled();

        // Cross-origin throw falls back cleanly to native runtime.sendMessage and preserves lastError.
        throwCrossOrigin = true;
        await expect(client.send({type: 'FALLBACK'})).resolves.toEqual({success: true, via: 'native'});
        await expect(client.send({type: 'NATIVE_ERR'})).rejects.toThrow('native ipc error');
        expect(nativeSend).toHaveBeenCalledTimes(2);
        throwCrossOrigin = false;

        // Missing listener property falls back safely to native runtime.sendMessage.
        pageListenerInstalled = false;
        await expect(client.send({type: 'NO_LISTENER'})).resolves.toEqual({success: true, via: 'native'});
        expect(nativeSend).toHaveBeenCalledTimes(3);
        pageListenerInstalled = true;

        // Verify document undefined URL branch safely defaults to ''.
        const doclessClient = createExtensionDomClient({browser: 'firefox', manifestVersion: 2}, () => runtime, () => undefined);
        await expect(doclessClient.hasDocument()).resolves.toBe(false);

        // Pending zero-IPC request fast-fails when closeDocument() runs during forced rebuild (without waiting on nextHangReply).
        const nextDoc = makeDocument();
        let nextHangReply: ((response: unknown) => void) | undefined;
        let sendCalls = 0;
        const nextTarget: ExtensionPageMessageTarget = {};
        installExtensionPageMessageListener(nextTarget, (message, _sender, reply) => {
            const type = (message as {type?: string}).type;
            if (type === 'FLUENT_READ_OFFSCREEN_READY') {
                reply({success: true, ready: true});
                return true;
            }
            sendCalls += 1;
            if (sendCalls === 1) {
                nextHangReply = reply;
                return true;
            }
            if (sendCalls === 2) {
                throw new Error('Could not establish connection. Receiving end does not exist.');
            }
            reply({success: true, rebuilt: true});
            return true;
        });
        const origNextCreate = nextDoc.createElement.bind(nextDoc);
        nextDoc.createElement = ((tag: string) => {
            const el = origNextCreate(tag);
            if (tag === 'iframe') Object.defineProperty(el, 'contentWindow', {value: nextTarget});
            return el;
        }) as typeof nextDoc.createElement;
        const rebuildClient = createExtensionDomClient({browser: 'firefox', manifestVersion: 2}, () => runtime, () => nextDoc);
        const firstHang = rebuildClient.send({type: 'FIRST_HANG'});
        await vi.waitFor(() => expect(nextHangReply).toBeTypeOf('function'));
        const triggerRebuild = rebuildClient.send({type: 'TRIGGER_REBUILD'});
        expect(await firstHang).toEqual({success: true, rebuilt: true});
        expect(await triggerRebuild).toEqual({success: true, rebuilt: true});
        expect(sendCalls).toBe(4);
        // Also ensure pendingPageReply branch isn't left dangling if exercised.
        expect(pendingPageReply).toBeUndefined();
    });
});


describe('shared offscreen composition through actual message routing', () => {
    it.each(['firefox', 'safari'])('%s routes model preparation, inference, progress, cancellation and teardown through the composed public ports', async browser => {
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser, manifestVersion: 2}}));
        const translation = {configureLocalTranslationDownloadNotifications: vi.fn(), disposeLocalTranslationWorker: vi.fn(),
            prepareLocalTranslationModel: vi.fn(async () => translationSnapshot()), pauseLocalTranslationModelDownload: vi.fn(async () => translationSnapshot('paused')),
            getLocalTranslationModelStatus: vi.fn(async () => ({...translationSnapshot('ready'), models: []})), removeLocalTranslationModel: vi.fn(async () => {}),
            translateLocalText: vi.fn<NonNullable<OffscreenMessageDependencies['localTranslation']>['translate']>().mockResolvedValue('本地译文')};
        const speech = {disposeLocalTtsWorker: vi.fn(), getLocalTtsModelStatus: vi.fn(async () => ({models: []})),
            prepareLocalTtsModel: vi.fn(async (_warm: boolean, report: (value: any) => void) => {report({loaded: 5, total: 10}); return ttsPreparation();}),
            removeLocalTtsModel: vi.fn(async () => {}), synthesizeLocalTts: vi.fn(async () => ({audio: new Uint8Array([1, 2]).buffer, contentType: 'audio/wav', voice: 'fixture'})),
            synthesizeLocalTtsStream: vi.fn(async () => ({voice: 'fixture', backend: 'wasm', chunks: 1}))};
        const video = {cancelLocalVideoTranscription: vi.fn(async () => {}), removeLocalVideoTranscriptionModel: vi.fn(async () => {}),
            transcribeLocalVideoAudio: vi.fn(async () => ({text: 'Video speech', model: 'tiny'})),
            prepareLocalVideoTranscriptionModel: vi.fn(async (model: string, options: any) => {options.onProgress?.({loaded: 7, total: 10}); return {model};}),
            installLocalMediaBinaryChannel: vi.fn(() => true),
            disposeLocalMediaBinaryChannel: vi.fn()};
        const downloadOcr = vi.fn(async (_languages: string[], _signal: unknown, progress: (value: any) => void) => progress({loaded: 2, total: 4}));
        const translateChrome = vi.fn(async () => 'Chrome译文'), disposeChrome = vi.fn(), disposeOcr = vi.fn();
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => translation);
        vi.doMock('@/src/features/local-tts/offscreen/tts', () => speech);
        vi.doMock('@/src/features/video-subtitle/offscreen/transcription', () => video);
        vi.doMock('@/src/app/offscreen/imageTranslation', async original => ({...await original<typeof import('@/src/app/offscreen/imageTranslation')>(), downloadImageOcrLanguages: downloadOcr, disposeImageOcrWorker: disposeOcr}));
        vi.doMock('@/src/app/offscreen/translation', async original => ({...await original<typeof import('@/src/app/offscreen/translation')>(), translateWithChromeApi: translateChrome, disposeChromeTranslationModels: disposeChrome}));
        const workers: any[] = [];
        class WorkerPort {onmessage: ((event: any) => void) | null = null; onerror = null; onmessageerror = null; terminate = vi.fn();
            constructor(readonly url: string, readonly options: unknown) {workers.push(this);}
            postMessage(message: any) {queueMicrotask(() => this.onmessage?.({data: {id: message.id, ok: true, result: {text: 'nihongo', language: 'ja', scheme: 'romaji'}}}));}}
        const audios: any[] = [];
        class AudioPort {src = ''; preload = ''; currentTime = 1; duration = 10; onended = null; onerror: (() => void) | null = null; pause = vi.fn(); load = vi.fn(); play = vi.fn(async () => {}); removeAttribute() {this.src = '';} constructor() {audios.push(this);}}
        vi.stubGlobal('Audio', AudioPort);
        vi.stubGlobal('Worker', WorkerPort); const windowPort = new EventTarget(); vi.stubGlobal('window', windowPort); vi.stubGlobal('self', windowPort);
        let listener!: ReturnType<typeof createOffscreenMessageListener>; const sent: any[] = [];
        const readLastError = vi.fn(() => undefined), runtimeId = 'composed-offscreen';
        const parentTarget: ExtensionPageMessageTarget = {};
        const scheme = browser === 'safari' ? 'safari-web-extension' : 'moz-extension';
        const offscreenUrl = `${scheme}://fixture/offscreen.html`;
        Object.assign(windowPort, {parent: parentTarget, location: {href: offscreenUrl}});
        installExtensionPageMessageListener(parentTarget, (message, sender, reply) => {
            expect(sender).toEqual({id: runtimeId, url: offscreenUrl});
            sent.push(message);
            reply((message as {type?: string})?.type === 'fluentReadImageTranslateTexts' ? {success: true, translations: ['你好']} : undefined);
        });
        vi.stubGlobal('chrome', {runtime: {id: runtimeId, getURL: (path: string) => `chrome-extension://fixture/${path}`,
            onMessage: {addListener: (value: typeof listener) => {listener = value;}},
            sendMessage: () => {
                throw new Error(`${browser} 同源页面消息不应走原生 runtime.sendMessage`);
            }, get lastError() {return readLastError();}}});
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        const pageRuntime = createExtensionPageRuntime(() => ({id: runtimeId}), () => windowPort as unknown as ExtensionPageMessageTarget, () => `${scheme}://fixture/background.html`);
        const send = (type: string, data: Record<string, unknown> = {}) => new Promise<any>(resolve => {
            const message = {target: 'offscreen', type, ...data};
            pageRuntime.sendMessage(message, resolve);
        });
        try {
            expect(await send('READING_ANNOTATION', {requestId: 'reading', text: '日本語', language: 'ja'})).toMatchObject({success: true, result: {text: 'nihongo'}});
            expect(workers[0].url).toBe('chrome-extension://fixture/readingAnnotationWorker.js'); expect(workers[0].options).toEqual({type: 'module'});
            expect(await send('CHROME_TRANSLATE_OFFSCREEN', {requestId: 'chrome', data: {text: 'Original'}})).toMatchObject({success: true, result: 'Chrome译文'});
            expect(translateChrome).toHaveBeenCalledWith({text: 'Original'}, windowPort, expect.any(AbortSignal));
            const model = LOCAL_TRANSLATION_MODEL_IDS.m2m100;
            const input = {text: 'Original', sourceLanguage: 'en', targetLanguage: 'zh'};
            for (const loadMs of [1234.5, 0]) {
                translation.translateLocalText.mockImplementationOnce(async (_, __, report) => {report(loadMs); return '本地译文';});
                const requestId = `hy-${loadMs}`;
                expect(await send('LOCAL_TRANSLATION_TRANSLATE', {...input, requestId, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan3}))
                    .toEqual({success: true, requestId, result: '本地译文', loadMs});
            }
            expect(await send('LOCAL_TRANSLATION_TRANSLATE', {...input, requestId: 'translate', model}))
                .toStrictEqual({success: true, requestId: 'translate', result: '本地译文'});
            expect(translation.translateLocalText).toHaveBeenLastCalledWith(expect.objectContaining({model, ...input}), expect.any(AbortSignal), expect.any(Function));
            for (const type of ['LOCAL_TRANSLATION_PREPARE', 'LOCAL_TRANSLATION_STATUS', 'LOCAL_TRANSLATION_PAUSE', 'LOCAL_TRANSLATION_REMOVE_MODEL']) expect(await send(type, {model})).toMatchObject({success: true});
            expect(translation.prepareLocalTranslationModel).toHaveBeenCalledWith(model); expect(translation.pauseLocalTranslationModelDownload).toHaveBeenCalledWith(model); expect(translation.removeLocalTranslationModel).toHaveBeenCalledWith(model);
            await translation.configureLocalTranslationDownloadNotifications.mock.calls[0][0](translationSnapshot());
            expect(sent).toContainEqual({type: 'fluentReadLocalTranslationDownloadProgress', snapshot: translationSnapshot()});
            expect(await send('LOCAL_TTS_SYNTHESIZE', {requestId: 'speech', text: 'Original', language: 'en', voice: 'fixture'})).toMatchObject({success: true, audioBase64: 'AQI='});
            expect(speech.synthesizeLocalTts).toHaveBeenCalledWith('Original', 'en', 'fixture', expect.any(AbortSignal), undefined);
            for (const keepWarm of [true, false]) expect(await send('LOCAL_TTS_PREPARE', {keepWarm})).toMatchObject({success: true});
            for (const type of ['LOCAL_TTS_STATUS', 'LOCAL_TTS_REMOVE_MODEL']) expect(await send(type)).toMatchObject({success: true});
            expect(speech.prepareLocalTtsModel).toHaveBeenNthCalledWith(1, true, expect.any(Function)); expect(speech.prepareLocalTtsModel).toHaveBeenNthCalledWith(2, false, expect.any(Function));
            expect(await send('VIDEO_AI_TRANSCRIBE', {model: 'tiny', audioPcm16Base64: 'AA=='})).toMatchObject({success: true, text: 'Video speech'});
            expect(await send('VIDEO_AI_PREPARE', {model: 'tiny', keepWarm: true, streamId: 'warm'})).toMatchObject({success: true});
            expect(video.prepareLocalVideoTranscriptionModel).toHaveBeenLastCalledWith('tiny', {keepWarm: true, streamId: 'warm'});
            expect(await send('VIDEO_AI_PREPARE', {model: 'small', preference: 'mirror'})).toMatchObject({success: true});
            expect(video.prepareLocalVideoTranscriptionModel).toHaveBeenLastCalledWith('small', {keepWarm: false, preference: 'mirror', onProgress: expect.any(Function)});
            expect(await send('VIDEO_AI_CANCEL', {streamId: 'warm', reason: 'complete'})).toMatchObject({success: true});
            expect(await send('VIDEO_AI_REMOVE_MODEL', {model: 'tiny'})).toMatchObject({success: true}); expect(video.removeLocalVideoTranscriptionModel).toHaveBeenCalledWith('tiny');
            expect(await send('FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN', {languages: ['eng']})).toMatchObject({success: true});
            expect(downloadOcr).toHaveBeenCalledWith(['eng'], undefined, expect.any(Function));
            const {translateImageTextsInExtension} = await import('@/src/features/image-translation/runtime/offscreen/offscreenImageIo');
            expect(await translateImageTextsInExtension(['Hello'], 'Page', `img-${browser}`)).toEqual({translations: ['你好'], targetLanguage: undefined});
            expect(sent).toContainEqual(expect.objectContaining({type: 'fluentReadImageTranslateTexts', requestId: `img-${browser}`}));
            expect(sent.some(message => message.type === 'fluentReadDownloadProgress')).toBe(true);
            expect(readLastError).not.toHaveBeenCalled();
            const route = {tabId: 7, clientRequestId: 'speech-playback', frameId: 2, ownerUrl: 'https://fixture.invalid/reader'};
            const revision = await send('READ_SELECTION_TTS_REVISION');
            const reservation = await send('RESERVE_SELECTION_TTS', {...route, expectedRevision: revision.revision});
            expect(await send('PLAY_SELECTION_TTS', {...route, text: 'This text is spoken aloud.', audioBase64: 'AA==', contentType: 'audio/wav', playbackToken: reservation.playbackToken})).toEqual({success: true});
            expect(sent).toContainEqual(expect.objectContaining({...route, type: 'selectionTtsPlaybackState', state: 'progress', position: {currentTime: 1, duration: 10}}));
            audios[0].onerror(); expect(sent).toContainEqual(expect.objectContaining({...route, state: 'error', error: '扩展音频解码或播放失败'}));
        } finally {windowPort.dispatchEvent(new Event('pagehide'));}
        expect(workers[0].terminate).toHaveBeenCalledOnce(); expect(disposeChrome).toHaveBeenCalledWith(windowPort);
        expect(disposeOcr).toHaveBeenCalledOnce(); expect(translation.disposeLocalTranslationWorker).toHaveBeenCalledOnce(); expect(speech.disposeLocalTtsWorker).toHaveBeenCalledOnce();
        expect((windowPort as unknown as ExtensionPageMessageTarget).__fluentReadExtensionPageMessage).toBeUndefined();
    });
});

describe('offscreen 本地模型进度通知边界', () => {
    it.each(['send-throws', 'last-error-throws'])('通知 %s 不阻止本地状态路径', async failure => {
        const configure = vi.fn();
        const status = vi.fn(async () => ({...translationSnapshot('ready'), models: []}));
        vi.doMock('@/src/features/local-translation/offscreen/translation', async original => ({
            ...await original<typeof import('@/src/features/local-translation/offscreen/translation')>(),
            configureLocalTranslationDownloadNotifications: configure,
            getLocalTranslationModelStatus: status,
        }));
        const page = new EventTarget(); vi.stubGlobal('window', page); vi.stubGlobal('self', page);
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        const runtime = {id: 'fixture', onMessage: {addListener: (fn: typeof listener) => { listener = fn; }},
            sendMessage: (_value: unknown, callback: () => void) => {if (failure === 'send-throws') throw new Error('fixture'); callback();},
            get lastError() {if (failure === 'last-error-throws') throw new Error('fixture'); return undefined;}};
        vi.stubGlobal('chrome', {runtime});
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        // 冷启动时本地翻译模块尚未加载，不提前注册下载进度通知。
        expect(configure).not.toHaveBeenCalled();
        await new Promise(resolve => listener({target: 'offscreen', type: 'LOCAL_TRANSLATION_STATUS'}, {id: 'fixture'}, resolve));
        const notify = configure.mock.calls[0][0] as (snapshot: unknown) => Promise<void>;
        await expect(notify(translationSnapshot())).resolves.toBeUndefined();
        page.dispatchEvent(new Event('pagehide'));
    });

    it('懒加载全部离屏路由并在 pagehide 时仅释放已加载资源', async () => {
        const disposeVideo = vi.fn(), shareModel = vi.fn(async (_m: string, onProgress: (p: any) => void, remove: (m: string) => Promise<void>) => {
            onProgress({loaded: 1, total: 2}); await remove('tiny');
        });
        const imageMocks = {
            configureImageOffscreenBackgroundRuntime: vi.fn(),
            translateImageInOffscreen: vi.fn(async () => ({image: 'data:image/png;base64,AA==', lines: []})),
            renderPreRecognizedImageInOffscreen: vi.fn(async () => ({image: 'data:image/png;base64,BB==', lines: [{text: '你好'}]})),
            translateAreaInOffscreen: vi.fn(async () => ({image: 'data:image/png;base64,AA==', lines: []})),
            cropAreaInOffscreen: vi.fn(async () => ({image: 'data:image/png;base64,AA==', lines: []})),
            fetchImageInOffscreen: vi.fn(async () => 'data:image/png;base64,AA=='),
            downloadImageOcrLanguages: vi.fn(async () => undefined),
            removeImageOcrLanguages: vi.fn(async () => undefined),
            disposeImageOcrWorker: vi.fn(),
            mangaOcrModelStatus: vi.fn(async () => ({ready: true, bytes: 10, inpaintingReady: true})),
            mangaInferenceClient: {getDownloadState: vi.fn(() => undefined), getDiagnostics: vi.fn(() => ({stage: 'idle'}))},
            removeMangaModels: vi.fn(async () => undefined),
            disposeMangaModels: vi.fn(),
        };
        const translation = {
            configureLocalTranslationDownloadNotifications: vi.fn(), disposeLocalTranslationWorker: vi.fn(),
            prepareLocalTranslationModel: vi.fn(async () => translationSnapshot()), pauseLocalTranslationModelDownload: vi.fn(async () => translationSnapshot('paused')),
            getLocalTranslationModelStatus: vi.fn(async () => ({...translationSnapshot('ready'), models: []})), removeLocalTranslationModel: vi.fn(async () => undefined),
            translateLocalText: vi.fn(async () => 'ok'),
        };
        const localTts = {
            disposeLocalTtsWorker: vi.fn(), getLocalTtsModelStatus: vi.fn(async () => ({models: []})),
            prepareLocalTtsModel: vi.fn(async () => ttsPreparation()), removeLocalTtsModel: vi.fn(async () => undefined),
            synthesizeLocalTts: vi.fn(async () => ({audio: new Uint8Array([1]).buffer, contentType: 'audio/wav' as const, voice: 'v'})),
        };
        const video = {
            transcribeLocalVideoAudio: vi.fn(async () => ({text: 'ok', model: 'tiny'})),
            prepareLocalVideoTranscriptionModel: vi.fn(async () => ({model: 'tiny'})),
            cancelLocalVideoTranscription: vi.fn(async () => undefined),
            removeLocalVideoTranscriptionModel: vi.fn(async () => undefined),
            disposeLocalVideoTranscriber: disposeVideo,
            installLocalMediaBinaryChannel: vi.fn(() => true),
            disposeLocalMediaBinaryChannel: vi.fn(),
        };
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser: 'chrome', manifestVersion: 3}}));
        vi.doMock('@/src/app/offscreen/imageTranslation', () => imageMocks);
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => translation);
        vi.doMock('@/src/features/local-tts/offscreen/tts', () => localTts);
        vi.doMock('@/src/features/video-subtitle/offscreen/transcription', () => video);
        vi.doMock('@/src/features/video-subtitle/offscreen/modelCache', () => ({moveVideoAiModelToSharedDirectory: shareModel}));
        const page = new EventTarget(); vi.stubGlobal('window', page); vi.stubGlobal('self', page);
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('chrome', {runtime: {id: 'lazy-all', getURL: (p: string) => `chrome-extension://id/${p}`,
            onMessage: {addListener: (fn: typeof listener) => { listener = fn; }},
            sendMessage: (_m: unknown, cb: () => void) => cb(), lastError: undefined}});
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        expect((page as unknown as ExtensionPageMessageTarget).__fluentReadExtensionPageMessage).toBeUndefined();
        const send = (type: string, data: Record<string, unknown> = {}) => new Promise<any>(resolve => {
            expect(listener({target: 'offscreen', type, ...data}, {id: 'lazy-all'}, resolve)).toBe(true);
        });
        const selection = {left: 0, top: 0, width: 10, height: 10, viewportWidth: 100, viewportHeight: 100};
        expect(await send('FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', {image: 'data:image/png;base64,AA==', sourceLanguage: 'en'})).toMatchObject({success: true});
        expect(await send('FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN', {image: 'data:image/png;base64,AA==', sourceLanguage: 'en', regions: [{bbox: [10, 10, 100, 50], source: 'Hi', translation: '你好'}]})).toMatchObject({success: true, image: 'data:image/png;base64,BB==', lines: [{text: '你好'}]});
        expect(imageMocks.renderPreRecognizedImageInOffscreen).toHaveBeenCalledOnce();
        expect(await send('FLUENT_READ_AREA_TRANSLATE_OFFSCREEN', {image: 'data:image/png;base64,AA==', sourceLanguage: 'en', selection})).toMatchObject({success: true});
        expect(await send('FLUENT_READ_AREA_CROP_OFFSCREEN', {image: 'data:image/png;base64,AA==', selection})).toMatchObject({success: true});
        expect(await send('FLUENT_READ_IMAGE_FETCH_OFFSCREEN', {url: 'https://example.com/a.png'})).toMatchObject({success: true});
        expect(await send('FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN')).toMatchObject({success: true, ready: true});
        expect(await send('FLUENT_READ_MANGA_MODEL_REMOVE_OFFSCREEN')).toMatchObject({success: true});
        expect(await send('VIDEO_AI_SHARE_MODEL', {model: 'tiny'})).toMatchObject({success: true});
        expect(await send('LOCAL_TRANSLATION_PREPARE', {model: LOCAL_TRANSLATION_MODEL_IDS.m2m100, preference: 'mirror', mirrorUrl: 'https://m.test'})).toMatchObject({success: true});
        expect(await send('LOCAL_TRANSLATION_PREPARE', {model: LOCAL_TRANSLATION_MODEL_IDS.m2m100, preference: 'mirror'})).toMatchObject({success: true});
        expect(await send('LOCAL_TRANSLATION_PREPARE', {model: LOCAL_TRANSLATION_MODEL_IDS.m2m100, mirrorUrl: 'https://m.test'})).toMatchObject({success: true});
        expect(await send('LOCAL_TTS_STATUS')).toMatchObject({success: true});
        page.dispatchEvent(new Event('pagehide'));
        expect(imageMocks.disposeImageOcrWorker).toHaveBeenCalledOnce();
        expect(imageMocks.disposeMangaModels).toHaveBeenCalledOnce();
        expect(disposeVideo).toHaveBeenCalledOnce();
        expect(localTts.disposeLocalTtsWorker).toHaveBeenCalledOnce();
    });

    it('emits ref-counted 15s MV3 keep-alive pulses during active image/manga operations and clears timer on settle or pagehide', async () => {
        vi.resetModules();
        vi.useFakeTimers();
        const gates: Array<{resolve: (v: unknown) => void; reject: (e: unknown) => void}> = [];
        const makePending = () => new Promise((resolve, reject) => { gates.push({resolve, reject}); });
        const sent: unknown[] = [];
        let shouldThrow = false;
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser: 'chrome', manifestVersion: 3}}));
        vi.doMock('@/src/app/offscreen/imageTranslation', () => ({
            configureImageOffscreenBackgroundRuntime: vi.fn(),
            translateImageInOffscreen: vi.fn(() => makePending()),
            renderPreRecognizedImageInOffscreen: vi.fn(() => makePending()),
            translateAreaInOffscreen: vi.fn(() => makePending()),
            cropAreaInOffscreen: vi.fn(),
            fetchImageInOffscreen: vi.fn(),
            downloadImageOcrLanguages: vi.fn(),
            removeImageOcrLanguages: vi.fn(),
            mangaOcrModelStatus: vi.fn(),
            mangaInferenceClient: {getDownloadState: vi.fn(), getDiagnostics: vi.fn()},
            removeMangaModels: vi.fn(),
            disposeImageOcrWorker: vi.fn(),
            disposeMangaModels: vi.fn(),
        }));
        const page = new EventTarget(); vi.stubGlobal('window', page); vi.stubGlobal('self', page);
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('chrome', {
            runtime: {
                id: 'keepalive-test',
                getURL: (p: string) => `chrome-extension://id/${p}`,
                onMessage: {addListener: (fn: typeof listener) => { listener = fn; }},
                sendMessage: (m: unknown, cb: () => void) => {
                    if (shouldThrow) throw new Error('sw disconnected');
                    sent.push(m);
                    cb();
                },
                lastError: undefined,
            },
        });
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        const send = (type: string, data: Record<string, unknown> = {}) => new Promise<any>(resolve => {
            expect(listener({target: 'offscreen', type, ...data}, {id: 'keepalive-test'}, resolve)).toBe(true);
        });
        const op1 = send('FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', {image: 'data:image/png;base64,AA==', sourceLanguage: 'en'});
        const op2 = send('FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN', {image: 'data:image/png;base64,AA==', sourceLanguage: 'en', regions: [{bbox: [1, 1, 10, 10], source: 'a', translation: 'b'}]});
        await vi.advanceTimersByTimeAsync(14_999);
        expect(sent).toEqual([{type: 'OFFSCREEN_BOOTSTRAPPED'}]);
        await vi.advanceTimersByTimeAsync(1);
        expect(sent).toEqual([{type: 'OFFSCREEN_BOOTSTRAPPED'}, {type: 'fluentReadOffscreenKeepAlive'}]);
        // Settling one of two concurrent ops keeps the single heartbeat timer alive.
        gates[0].resolve({success: true});
        await op1;
        await vi.advanceTimersByTimeAsync(15_000);
        expect(sent).toHaveLength(3);
        // Throwing sendMessage inside heartbeat does not break active operations.
        shouldThrow = true;
        await vi.advanceTimersByTimeAsync(15_000);
        shouldThrow = false;
        // Rejecting the final op clears the heartbeat timer in finally.
        gates[1].reject(new Error('repair failed'));
        expect(await op2).toMatchObject({success: false});
        await vi.advanceTimersByTimeAsync(30_000);
        expect(sent).toHaveLength(3);
        // pagehide clears an active timer immediately.
        const op3 = send('FLUENT_READ_AREA_TRANSLATE_OFFSCREEN', {image: 'data:image/png;base64,AA==', sourceLanguage: 'en', selection: {left: 0, top: 0, width: 10, height: 10, viewportWidth: 100, viewportHeight: 100}});
        await vi.advanceTimersByTimeAsync(0);
        page.dispatchEvent(new Event('pagehide'));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(sent).toHaveLength(3);
        gates[2].resolve({success: true});
        await op3;
        vi.useRealTimers();
    });

    it('clears failed lazy offscreen loader promise for retry and disposes late-resolving runtimes after pagehide', async () => {
        vi.resetModules();
        const disposeLate = vi.fn();
        let resolveLate!: () => void;
        const lateGate = new Promise<void>(resolve => { resolveLate = resolve; });
        let statusAttempts = 0;
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser: 'chrome', manifestVersion: 3}}));
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => ({
            configureLocalTranslationDownloadNotifications: vi.fn(),
            disposeLocalTranslationWorker: vi.fn(),
            prepareLocalTranslationModel: vi.fn(),
            pauseLocalTranslationModelDownload: vi.fn(),
            getLocalTranslationModelStatus: vi.fn(),
            removeLocalTranslationModel: vi.fn(),
            translateLocalText: vi.fn(),
        }));
        vi.doMock('@/src/app/offscreen/imageTranslation', () => ({
            configureImageOffscreenBackgroundRuntime: (runtime: unknown) => {
                if (runtime !== undefined) {
                    statusAttempts += 1;
                    if (statusAttempts === 1) throw new Error('transient init failure');
                }
            },
            mangaOcrModelStatus: vi.fn(async () => ({ready: true, bytes: 10, inpaintingReady: true})),
            mangaInferenceClient: {getDownloadState: vi.fn(() => undefined), getDiagnostics: vi.fn(() => ({stage: 'idle'}))},
            disposeImageOcrWorker: vi.fn(),
            disposeMangaModels: vi.fn(),
        }));
        vi.doMock('@/src/features/video-subtitle/offscreen/readingAnnotation', async () => {
            await lateGate;
            return {
                createReadingAnnotationRuntime: () => ({
                    annotate: vi.fn(async () => null),
                    dispose: disposeLate,
                }),
            };
        });
        const page = new EventTarget();
        vi.stubGlobal('window', page);
        vi.stubGlobal('self', page);
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('chrome', {runtime: {
            id: 'lazy-recovery',
            getURL: (p: string) => `chrome-extension://id/${p}`,
            onMessage: {addListener: (fn: typeof listener) => { listener = fn; }},
            sendMessage: (_m: unknown, cb: () => void) => cb(),
            lastError: undefined,
        }});
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        const send = (type: string, data: Record<string, unknown> = {}) => new Promise<any>(resolve => {
            expect(listener({target: 'offscreen', type, ...data}, {id: 'lazy-recovery'}, resolve)).toBe(true);
        });
        // First load rejects -> pending is cleared -> second load succeeds
        expect(await send('FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN')).toMatchObject({success: false});
        expect(await send('FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN')).toMatchObject({success: true});
        // In-flight lazy loader resolves after pagehide -> disposed immediately
        const latePending = send('READING_ANNOTATION', {requestId: 'late-read', text: '猫', language: 'ja'});
        await Promise.resolve();
        page.dispatchEvent(new Event('pagehide'));
        resolveLate();
        expect(await latePending).toMatchObject({success: false});
        await vi.waitFor(() => expect(disposeLate).toHaveBeenCalledOnce());
        // Subsequent load after pagehide rejects immediately without re-running loader
        expect(await send('FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN')).toMatchObject({success: false, error: 'Offscreen runtime disposed'});
    });

    it('does not attach a duplicate READ_ALONG_PORT_NAME onConnect listener in offscreen runtime', async () => {
        vi.resetModules();
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser: 'chrome', manifestVersion: 3}}));
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => ({
            configureLocalTranslationDownloadNotifications: vi.fn(),
            disposeLocalTranslationWorker: vi.fn(),
            prepareLocalTranslationModel: vi.fn(),
            pauseLocalTranslationModelDownload: vi.fn(),
            getLocalTranslationModelStatus: vi.fn(),
            removeLocalTranslationModel: vi.fn(),
            translateLocalText: vi.fn(),
        }));
        const page = new EventTarget();
        vi.stubGlobal('window', page);
        vi.stubGlobal('self', page);
        const addConnect = vi.fn();
        const removeConnect = vi.fn();
        const sentEvents: unknown[] = [];
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('chrome', {runtime: {
            id: 'read-along-single-path',
            getURL: (p: string) => `chrome-extension://id/${p}`,
            onConnect: {addListener: addConnect, removeListener: removeConnect},
            onMessage: {addListener: (fn: typeof listener) => { listener = fn; }},
            sendMessage: (msg: unknown, cb?: () => void) => { sentEvents.push(msg); cb?.(); },
            lastError: undefined,
        }});
        vi.doMock('@/src/platform/browser/edgeHardwareProbe', () => ({
            probeEdgeHardwareCapabilities: vi.fn(async () => ({
                webgpu: false, webgpuF16: false, wasmSimd: true, wasmJspi: false, wasmMemory64: false,
                sharedArrayBuffer: false, hardwareConcurrency: 4, deviceMemoryGb: null, recommendedThreads: 1,
                browserTranslationApi: false, probedAt: 1,
            })),
        }));
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        expect(addConnect).not.toHaveBeenCalled();

        // Offscreen route handles READ_ALONG_ENQUEUE via background relay and emits state once through runtime.sendMessage.
        const fakeAudioCtx = {
            currentTime: 0,
            state: 'running' as const,
            destination: {},
            createBuffer: () => ({duration: 0.1, length: 10, sampleRate: 24_000, copyToChannel: vi.fn()}),
            createBufferSource: () => ({buffer: null, playbackRate: {value: 1}, onended: null, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn()}),
            suspend: vi.fn(async () => undefined),
            resume: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
        };
        vi.stubGlobal('AudioContext', vi.fn(function FakeAudioContext() { return fakeAudioCtx; }));
        const cancelLocalTtsModelPrepare = vi.fn(() => true);
        const prepareLocalTtsModel = vi.fn(async () => ttsPreparation());
        const cancelVideoAiModelPrepare = vi.fn(() => true);
        const getActiveVideoAiModelDownloads = vi.fn(() => [{model: 'tiny'}]);
        const prepareLocalVideoTranscriptionModel = vi.fn(async () => ({model: 'tiny'}));
        const removeMangaModelAsset = vi.fn(async () => undefined);
        vi.doMock('@/src/features/local-tts/offscreen/tts', () => ({
            disposeLocalTtsWorker: vi.fn(),
            cancelLocalTtsModelPrepare,
            prepareLocalTtsModel,
            synthesizeLocalTtsStream: vi.fn(async (req: any, onChunk: (pkt: any) => void) => {
                onChunk({
                    requestId: 1,
                    generation: req.generation,
                    utteranceId: req.utteranceId,
                    chunkIndex: 0,
                    isFinalChunk: true,
                    pcm: new Float32Array(10),
                    samplingRate: 24_000,
                    cue: {startChar: 0, endChar: 5, startTime: 0, endTime: 0.1},
                    backend: 'wasm',
                });
                return {voice: 'af_maple', chunks: 1};
            }),
        }));
        vi.doMock('@/src/features/video-subtitle/offscreen/transcription', () => ({
            transcribeLocalVideoAudio: vi.fn(async () => ({text: 'ok', model: 'tiny'})),
            prepareLocalVideoTranscriptionModel,
            cancelLocalVideoTranscription: vi.fn(async () => undefined),
            removeLocalVideoTranscriptionModel: vi.fn(async () => undefined),
            cancelVideoAiModelPrepare,
            getActiveVideoAiModelDownloads,
            disposeLocalVideoTranscriber: vi.fn(),
            installLocalMediaBinaryChannel: vi.fn(() => true),
            disposeLocalMediaBinaryChannel: vi.fn(),
        }));
        vi.doMock('@/src/app/offscreen/imageTranslation', () => ({
            configureImageOffscreenBackgroundRuntime: vi.fn(),
            disposeImageOcrWorker: vi.fn(),
            disposeMangaModels: vi.fn(),
            mangaInferenceClient: {syncMirrorState: vi.fn()},
            removeMangaModelAsset,
        }));

        const send = (type: string, data: Record<string, unknown> = {}) => new Promise<any>(resolve => {
            expect(listener({target: 'offscreen', type, ...data}, {id: 'read-along-single-path'}, resolve)).toBe(true);
        });

        // Unloaded lazy loaders fall back safely for edgeAi cancel/active queries.
        expect(await send('LOCAL_TTS_CANCEL_PREPARE')).toEqual({success: true, cancelled: false});
        expect(await send('VIDEO_AI_CANCEL_PREPARE', {model: 'tiny'})).toEqual({success: true, cancelled: false});
        expect(await send('VIDEO_AI_ACTIVE_DOWNLOADS')).toEqual({success: true, downloads: []});

        // Read-along enqueue triggers AudioContext creation and emits state via runtime.sendMessage only (no duplicate port).
        const response = await send('READ_ALONG_ENQUEUE', {
            sessionId: 'sess-1',
            generation: 1,
            utteranceId: 'u-1',
            text: 'Hello',
            language: 'en-US',
        });
        expect(response.success).toBe(true);
        expect(sentEvents.filter(e => (e as {type?: string}).type === 'READ_ALONG_STATE' && (e as {phase?: string}).phase === 'playing')).toHaveLength(1);

        // Loaded lazy loaders wire edgeAi, localTts prepare options, videoAi customMirrorUrl, and storage estimation branches.
        expect(await send('LOCAL_TTS_PREPARE', {preference: 'mirror', customMirrorUrl: 'https://mirror.example'})).toMatchObject({success: true});
        expect(await send('LOCAL_TTS_PREPARE', {preference: 'mirror'})).toMatchObject({success: true});
        expect(await send('LOCAL_TTS_PREPARE', {customMirrorUrl: 'https://mirror.example'})).toMatchObject({success: true});
        expect(await send('VIDEO_AI_PREPARE', {model: 'tiny', keepWarm: false, customMirrorUrl: 'https://mirror.example'})).toMatchObject({success: true});
        expect(await send('LOCAL_TTS_CANCEL_PREPARE')).toEqual({success: true, cancelled: true});
        expect(await send('VIDEO_AI_CANCEL_PREPARE', {model: 'tiny'})).toEqual({success: true, cancelled: true});
        expect(await send('VIDEO_AI_ACTIVE_DOWNLOADS')).toEqual({success: true, downloads: [{model: 'tiny'}]});
        expect(await send('MANGA_REMOVE_MODEL_ASSET', {kind: 'ocr'})).toEqual({success: true});
        expect(await send('EDGE_AI_PROBE_HARDWARE', {forceRefresh: true})).toMatchObject({success: true});

        const storageEstimate = vi.fn<() => Promise<{quota: number; usage: number}>>()
            .mockResolvedValueOnce({quota: 1000, usage: 200})
            .mockRejectedValueOnce(new Error('denied'));
        vi.stubGlobal('navigator', {storage: {estimate: storageEstimate}});
        expect(await send('EDGE_AI_ESTIMATE_STORAGE')).toEqual({success: true, estimate: {quota: 1000, usage: 200}});
        expect(await send('EDGE_AI_ESTIMATE_STORAGE')).toEqual({success: true, estimate: null});

        expect(await send('EDGE_AI_SYNC_MIRROR_STATE', {
            preference: 'auto',
            customMirrorUrl: '',
            probes: [],
        })).toEqual({success: true});
        expect(await send('EDGE_AI_SYNC_MIRROR_STATE', {
            preference: 'mirror',
            customMirrorUrl: 'https://mirror.example',
            probes: [
                {id: 'hf-mirror', origin: 'https://hf-mirror.com', reachable: true, latencyMs: 50, probedAt: 10},
                {id: 'modelscope', origin: 'https://modelscope.cn', reachable: true, latencyMs: 120, probedAt: 10},
                {id: 'huggingface', origin: 'https://huggingface.co', reachable: false, latencyMs: null, probedAt: 10, error: 'timeout'},
                {id: 'custom', origin: 'https://mirror.example', reachable: false, latencyMs: null, probedAt: 10, error: 'aborted'},
            ],
        })).toEqual({success: true});

        page.dispatchEvent(new Event('pagehide'));
        expect(removeConnect).not.toHaveBeenCalled();

        // Cover Safari standalone offscreen window (window.parent === window).
        vi.resetModules();
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser: 'safari', manifestVersion: 2}}));
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => ({
            configureLocalTranslationDownloadNotifications: vi.fn(),
            disposeLocalTranslationWorker: vi.fn(),
            prepareLocalTranslationModel: vi.fn(),
            pauseLocalTranslationModelDownload: vi.fn(),
            getLocalTranslationModelStatus: vi.fn(),
            removeLocalTranslationModel: vi.fn(),
            translateLocalText: vi.fn(),
        }));
        const safariPage = new EventTarget() as EventTarget & {parent?: unknown; location?: {href: string}; postMessage?: () => void};
        safariPage.parent = safariPage;
        safariPage.location = {href: 'safari-web-extension://standalone/offscreen.html'};
        safariPage.postMessage = vi.fn();
        vi.stubGlobal('window', safariPage);
        vi.stubGlobal('self', safariPage);
        let safariListener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('chrome', {runtime: {
            id: 'safari-standalone',
            getURL: (p: string) => `safari-web-extension://standalone/${p}`,
            onMessage: {addListener: (fn: typeof safariListener) => { safariListener = fn; }},
            sendMessage: (_m: unknown, cb?: () => void) => cb?.(),
            lastError: undefined,
        }});
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        expect(safariListener).toBeTypeOf('function');
        safariPage.dispatchEvent(new Event('pagehide'));
    });

    it('handles unloaded video cancel and pending prepare cancels while lazy modules are loading', async () => {
        vi.resetModules();
        let resolveTts!: () => void;
        const ttsGate = new Promise<void>(resolve => { resolveTts = resolve; });
        let resolveVideo!: () => void;
        const videoGate = new Promise<void>(resolve => { resolveVideo = resolve; });
        const prepareLocalTtsModel = vi.fn(async () => ttsPreparation());
        const cancelLocalTtsModelPrepare = vi.fn(() => true);
        const prepareLocalVideoTranscriptionModel = vi.fn(async () => ({model: 'tiny'}));
        const cancelLocalVideoTranscription = vi.fn(async () => undefined);
        const cancelVideoAiModelPrepare = vi.fn(() => true);
        const videoModuleLoaded = vi.fn();
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser: 'chrome', manifestVersion: 3}}));
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => ({
            configureLocalTranslationDownloadNotifications: vi.fn(),
            disposeLocalTranslationWorker: vi.fn(),
            prepareLocalTranslationModel: vi.fn(),
            pauseLocalTranslationModelDownload: vi.fn(),
            getLocalTranslationModelStatus: vi.fn(),
            removeLocalTranslationModel: vi.fn(),
            translateLocalText: vi.fn(),
        }));
        vi.doMock('@/src/features/local-tts/offscreen/tts', async () => {
            await ttsGate;
            return {
                disposeLocalTtsWorker: vi.fn(),
                getLocalTtsModelStatus: vi.fn(async () => ({models: []})),
                prepareLocalTtsModel,
                cancelLocalTtsModelPrepare,
                removeLocalTtsModel: vi.fn(async () => undefined),
                synthesizeLocalTts: vi.fn(),
            };
        });
        vi.doMock('@/src/features/video-subtitle/offscreen/transcription', async () => {
            videoModuleLoaded();
            await videoGate;
            return {
                transcribeLocalVideoAudio: vi.fn(),
                prepareLocalVideoTranscriptionModel,
                cancelLocalVideoTranscription,
                cancelVideoAiModelPrepare,
                removeLocalVideoTranscriptionModel: vi.fn(async () => undefined),
                disposeLocalVideoTranscriber: vi.fn(),
                installLocalMediaBinaryChannel: vi.fn(() => true),
                disposeLocalMediaBinaryChannel: vi.fn(),
            };
        });
        const page = new EventTarget();
        vi.stubGlobal('window', page);
        vi.stubGlobal('self', page);
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('chrome', {runtime: {
            id: 'lazy-cancel',
            getURL: (p: string) => `chrome-extension://id/${p}`,
            onMessage: {addListener: (fn: typeof listener) => { listener = fn; }},
            sendMessage: (_m: unknown, cb: () => void) => cb(),
            lastError: undefined,
        }});
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        const send = (type: string, data: Record<string, unknown> = {}) => new Promise<any>(resolve => {
            expect(listener({target: 'offscreen', type, ...data}, {id: 'lazy-cancel'}, resolve)).toBe(true);
        });

        // Idle cancel does not trigger lazy load for video transcription or claim active prepare cancel
        expect(await send('VIDEO_AI_CANCEL', {streamId: 'idle-stream', reason: 'cancel'})).toEqual({success: true});
        expect(videoModuleLoaded).not.toHaveBeenCalled();
        expect(await send('LOCAL_TTS_CANCEL_PREPARE')).toEqual({success: true, cancelled: false});
        expect(await send('VIDEO_AI_CANCEL_PREPARE', {model: 'tiny'})).toEqual({success: true, cancelled: false});

        // Start lazy loads, then cancel while module imports are still pending
        const ttsPrepare = send('LOCAL_TTS_PREPARE', {keepWarm: false});
        const videoPrepare = send('VIDEO_AI_PREPARE', {model: 'tiny', keepWarm: false});
        const videoWarm = send('VIDEO_AI_PREPARE', {model: 'small', keepWarm: true, streamId: 'warm-1'});
        const inFlightVideoCancel = send('VIDEO_AI_CANCEL', {streamId: 'warm-1', reason: 'cancel'});
        await Promise.resolve();

        expect(await send('LOCAL_TTS_CANCEL_PREPARE')).toEqual({success: true, cancelled: true});
        expect(await send('VIDEO_AI_CANCEL_PREPARE', {model: 'base'})).toEqual({success: true, cancelled: false});
        expect(await send('VIDEO_AI_CANCEL_PREPARE', {model: 'tiny'})).toEqual({success: true, cancelled: true});
        expect(await send('VIDEO_AI_CANCEL_PREPARE')).toEqual({success: true, cancelled: true});

        resolveTts();
        resolveVideo();
        expect(await ttsPrepare).toMatchObject({success: false});
        expect(await videoPrepare).toMatchObject({success: false});
        expect(await videoWarm).toMatchObject({success: false});
        expect(await inFlightVideoCancel).toEqual({success: true});
        expect(prepareLocalTtsModel).not.toHaveBeenCalled();
        expect(prepareLocalVideoTranscriptionModel).not.toHaveBeenCalled();
        expect(cancelLocalVideoTranscription).toHaveBeenCalledWith('warm-1', 'cancel');

        // Once loaded, cancel delegates directly to the loaded module
        expect(await send('LOCAL_TTS_CANCEL_PREPARE')).toEqual({success: true, cancelled: true});
        expect(await send('VIDEO_AI_CANCEL_PREPARE', {model: 'tiny'})).toEqual({success: true, cancelled: true});
        expect(cancelLocalTtsModelPrepare).toHaveBeenCalledOnce();
        expect(cancelVideoAiModelPrepare).toHaveBeenCalledWith('tiny');
        page.dispatchEvent(new Event('pagehide'));
    });

    it('uses Uint8Array.fromBase64 when available and matches the shared base64ToBytes fallback byte-for-byte', async () => {
        const {createAudioBase64Decoder} = await import('@/src/app/offscreen/runtime');
        const payload = new Uint8Array(64 * 1024);
        for (let index = 0; index < payload.length; index += 1) payload[index] = index & 0xff;
        let binary = '';
        for (let offset = 0; offset < payload.length; offset += 0x8000) {
            binary += String.fromCharCode(...payload.subarray(offset, offset + 0x8000));
        }
        const encoded = btoa(binary);

        const fallbackDecoder = createAudioBase64Decoder(undefined);
        const fallbackDecoded = fallbackDecoder(encoded);
        expect(fallbackDecoded).toEqual(payload);

        const nativeSpy = vi.fn((value: string) => fallbackDecoder(value));
        const nativeDecoder = createAudioBase64Decoder(nativeSpy);
        const nativeDecoded = nativeDecoder(encoded);
        expect(nativeSpy).toHaveBeenCalledWith(encoded);
        expect(nativeDecoded).toEqual(payload);
    });

    it('collects EDGE_AI_COLLECT_OVERVIEW lazily without loading heavy OCR/TTS orchestrators and seeds mirror state safely', async () => {
        vi.resetModules();
        const imageBarrelLoaded = vi.fn();
        const ttsOrchestratorLoaded = vi.fn();
        const hardwareModuleLoaded = vi.fn();
        const probeHardware = vi.fn(async ({forceRefresh}: {forceRefresh?: boolean} = {}) => ({
            webgpu: true,
            webgpuF16: false,
            wasmSimd: true,
            wasmJspi: true,
            wasmMemory64: false,
            sharedArrayBuffer: true,
            hardwareConcurrency: 8,
            deviceMemoryGb: 8,
            recommendedThreads: 4,
            browserTranslationApi: Boolean(forceRefresh),
            probedAt: 1234,
        }));
        const mangaAssetsStatus = vi.fn(async () => ({ready: true, bytes: 10, inpaintingReady: false, segmentationReady: false}));
        const isTtsCached = vi.fn(async () => true);
        const translationStatus = vi.fn(async () => ({...translationSnapshot('ready'), models: []}));
        const imageMocks = {
            configureImageOffscreenBackgroundRuntime: vi.fn(),
            mangaOcrModelStatus: vi.fn(async () => ({ready: true, bytes: 20, inpaintingReady: true})),
            mangaInferenceClient: {
                getDownloadState: vi.fn(() => ({phase: 'downloading', file: 'lama-manga-dynamic.onnx', loaded: 5, total: 10})),
                getDiagnostics: vi.fn(() => ({stage: 'preparing'})),
                syncMirrorState: vi.fn(),
            },
            disposeImageOcrWorker: vi.fn(),
            disposeMangaModels: vi.fn(),
            removeMangaModelAsset: vi.fn(async () => undefined),
        };
        const ttsMocks = {
            disposeLocalTtsWorker: vi.fn(),
            getLocalTtsModelStatus: vi.fn(async () => ({models: [{model: 'kokoro-v1.1-zh', downloaded: false, downloadSizeMb: 343, dtype: 'fp32', revision: 'r1'}]})),
            prepareLocalTtsModel: vi.fn(),
            cancelLocalTtsModelPrepare: vi.fn(() => false),
            removeLocalTtsModel: vi.fn(async () => undefined),
            synthesizeLocalTts: vi.fn(),
        };

        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser: 'chrome', manifestVersion: 3}}));
        vi.doMock('@/src/platform/browser/edgeHardwareProbe', () => {
            hardwareModuleLoaded();
            return {probeEdgeHardwareCapabilities: probeHardware};
        });
        vi.doMock('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets', () => ({
            mangaOcrModelStatus: mangaAssetsStatus,
        }));
        vi.doMock('@/src/features/local-tts/offscreen/modelCache', () => ({
            isLocalTtsModelCached: isTtsCached,
        }));
        vi.doMock('@/src/app/offscreen/imageTranslation', () => {
            imageBarrelLoaded();
            return imageMocks;
        });
        vi.doMock('@/src/features/local-tts/offscreen/tts', () => {
            ttsOrchestratorLoaded();
            return ttsMocks;
        });
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => ({
            configureLocalTranslationDownloadNotifications: vi.fn(),
            disposeLocalTranslationWorker: vi.fn(),
            prepareLocalTranslationModel: vi.fn(),
            pauseLocalTranslationModelDownload: vi.fn(),
            getLocalTranslationModelStatus: translationStatus,
            removeLocalTranslationModel: vi.fn(),
            translateLocalText: vi.fn(),
        }));

        const {resetMirrorProbeResults, getCachedMirrorProbeResults} = await import('@/src/core/edge-ai/mirrorPolicy');
        resetMirrorProbeResults();
        const page = new EventTarget();
        vi.stubGlobal('window', page);
        vi.stubGlobal('self', page);
        vi.stubGlobal('navigator', {storage: {estimate: vi.fn(async () => ({quota: 2048, usage: 512}))}});
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('chrome', {runtime: {
            id: 'overview-lazy',
            getURL: (p: string) => `chrome-extension://id/${p}`,
            onMessage: {addListener: (fn: typeof listener) => { listener = fn; }},
            sendMessage: (_m: unknown, cb: () => void) => cb(),
            lastError: undefined,
        }});
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        expect(hardwareModuleLoaded).not.toHaveBeenCalled();

        const send = (type: string, data: Record<string, unknown> = {}) => new Promise<any>(resolve => {
            expect(listener({target: 'offscreen', type, ...data}, {id: 'overview-lazy'}, resolve)).toBe(true);
        });

        // Cold overview uses lightweight cache checks without importing heavy imageTranslation or localTts modules
        const cold = await send('EDGE_AI_COLLECT_OVERVIEW', {
            forceRefresh: true,
            mirrorState: {
                preference: 'mirror',
                customMirrorUrl: '',
                probes: [
                    {origin: 'https://hf-mirror.com', reachable: true, latencyMs: 30, probedAt: Date.now()},
                    {origin: 'https://modelscope.cn', reachable: true, latencyMs: 55, probedAt: Date.now()},
                    {origin: 'https://huggingface.co', reachable: false, latencyMs: null, probedAt: Date.now(), error: 'timeout'},
                ],
            },
        });
        expect(cold).toMatchObject({
            success: true,
            overview: {
                hardware: {webgpu: true, browserTranslationApi: true},
                estimate: {quota: 2048, usage: 512},
                localOcr: {ready: true, inpaintingReady: false},
                localTts: {models: [expect.objectContaining({downloaded: true})]},
            },
        });
        expect(imageBarrelLoaded).not.toHaveBeenCalled();
        expect(ttsOrchestratorLoaded).not.toHaveBeenCalled();
        expect(mangaAssetsStatus).toHaveBeenCalledOnce();
        expect(isTtsCached).toHaveBeenCalledOnce();
        expect(getCachedMirrorProbeResults()).toHaveLength(3);

        // Subsequent overview with non-empty probe cache does NOT overwrite existing probes via seedMirrorState
        await send('EDGE_AI_COLLECT_OVERVIEW', {
            forceRefresh: false,
            mirrorState: {
                preference: 'official',
                customMirrorUrl: '',
                probes: [{origin: 'https://huggingface.co', reachable: true, latencyMs: 10, probedAt: Date.now()}],
            },
        });
        expect(getCachedMirrorProbeResults()).toHaveLength(3);

        // Individual EDGE_AI_PROBE_HARDWARE, EDGE_AI_ESTIMATE_STORAGE, MANGA_REMOVE_MODEL_ASSET & EDGE_AI_SYNC_MIRROR_STATE
        expect(await send('EDGE_AI_PROBE_HARDWARE', {forceRefresh: false})).toMatchObject({success: true, hardware: {webgpu: true}});
        expect(await send('EDGE_AI_ESTIMATE_STORAGE')).toEqual({success: true, estimate: {quota: 2048, usage: 512}});
        expect(await send('EDGE_AI_SYNC_MIRROR_STATE', {
            preference: 'auto',
            customMirrorUrl: '',
            probes: [{origin: 'https://huggingface.co', reachable: true, latencyMs: 10, probedAt: Date.now()}],
        })).toEqual({success: true});
        expect(getCachedMirrorProbeResults()).toHaveLength(1);

        // Once imageTranslation & localTts are loaded, overview reads live download/diagnostics & module status
        expect(await send('MANGA_REMOVE_MODEL_ASSET', {kind: 'inpainting'})).toEqual({success: true});
        expect(imageMocks.removeMangaModelAsset).toHaveBeenCalledWith('inpainting');
        expect(await send('EDGE_AI_SYNC_MIRROR_STATE', {
            preference: 'mirror',
            customMirrorUrl: 'https://mirror.example.com',
            probes: [{origin: 'https://hf-mirror.com', reachable: true, latencyMs: 12, probedAt: Date.now()}],
        })).toEqual({success: true});
        expect(imageMocks.mangaInferenceClient.syncMirrorState).toHaveBeenCalledWith(expect.objectContaining({
            preference: 'mirror',
            customMirrorUrl: 'https://mirror.example.com',
        }));
        await send('LOCAL_TTS_STATUS');
        const warm = await send('EDGE_AI_COLLECT_OVERVIEW', {
            forceRefresh: false,
            mirrorState: {
                preference: 'official',
                customMirrorUrl: '',
                probes: [{origin: 'https://huggingface.co', reachable: true, latencyMs: 5, probedAt: Date.now()}],
            },
        });
        // Non-empty cache -> seedMirrorState updates preference without forwarding stale probes to wipe Worker demotions
        expect(imageMocks.mangaInferenceClient.syncMirrorState).toHaveBeenLastCalledWith({
            preference: 'official',
            customMirrorUrl: '',
            probes: [],
        });
        // When Offscreen probe cache is empty, seedOnly sync seeds both Offscreen and Worker
        resetMirrorProbeResults();
        const freshProbe = {origin: 'https://hf-mirror.com', reachable: true, latencyMs: 15, probedAt: Date.now()};
        expect(await send('EDGE_AI_SYNC_MIRROR_STATE', {
            seedOnly: true,
            preference: 'mirror',
            customMirrorUrl: '',
            probes: [freshProbe],
        })).toEqual({success: true});
        expect(imageMocks.mangaInferenceClient.syncMirrorState).toHaveBeenLastCalledWith({
            preference: 'mirror',
            customMirrorUrl: '',
            probes: [expect.objectContaining({origin: 'https://hf-mirror.com', reachable: true})],
        });
        expect(warm).toMatchObject({
            success: true,
            overview: {
                localOcr: {ready: true, inpaintingReady: true, inference: {stage: 'preparing'}},
                localTts: {models: [expect.objectContaining({downloaded: false})]},
            },
        });

        // Per-collector failure isolation inside collectOverview (load localTranslation first to exercise warm status path)
        await send('LOCAL_TRANSLATION_STATUS');
        probeHardware.mockRejectedValueOnce(new Error('hw fail'));
        translationStatus.mockRejectedValueOnce(new Error('tr fail'));
        imageMocks.mangaOcrModelStatus.mockRejectedValueOnce(new Error('ocr fail'));
        ttsMocks.getLocalTtsModelStatus.mockRejectedValueOnce(new Error('tts fail'));
        const isolated = await send('EDGE_AI_COLLECT_OVERVIEW', {forceRefresh: false});
        expect(isolated).toMatchObject({
            success: true,
            overview: {
                hardware: null,
                localTranslation: null,
                localOcr: null,
                localTts: null,
            },
        });

        page.dispatchEvent(new Event('pagehide'));
        vi.doUnmock('@/src/platform/browser/edgeHardwareProbe');
        vi.doUnmock('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets');
        vi.doUnmock('@/src/features/local-tts/offscreen/modelCache');
        resetMirrorProbeResults();
    });

    it('keeps localTranslation lazy using CacheStorage snapshots and bootstraps local-media BroadcastChannel on ping', async () => {
        const translationLoaded = vi.fn();
        const installChannel = vi.fn(() => true);
        const disposeChannel = vi.fn();
        vi.doMock('@/src/platform/browser/capabilities', () => ({browserCapabilities: {browser: 'chrome', manifestVersion: 3}}));
        vi.doMock('@/src/platform/browser/edgeHardwareProbe', () => ({probeEdgeHardwareCapabilities: vi.fn(async () => ({webgpu: true, browserTranslationApi: false}))}));
        vi.doMock('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets', () => ({mangaOcrModelStatus: vi.fn(async () => ({ready: false, inpaintingReady: false, segmentationReady: false}))}));
        vi.doMock('@/src/features/local-tts/offscreen/modelCache', () => ({isLocalTtsModelCached: vi.fn(async () => false)}));
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => {
            translationLoaded();
            return {
                configureLocalTranslationDownloadNotifications: vi.fn(),
                disposeLocalTranslationWorker: vi.fn(),
                prepareLocalTranslationModel: vi.fn(),
                pauseLocalTranslationModelDownload: vi.fn(),
                getLocalTranslationModelStatus: vi.fn(),
                removeLocalTranslationModel: vi.fn(),
                translateLocalText: vi.fn(),
            };
        });
        let rejectVideoLoad = false;
        vi.doMock('@/src/features/video-subtitle/offscreen/transcription', async () => {
            if (rejectVideoLoad) throw new Error('video load failed');
            return {
                transcribeLocalVideoAudio: vi.fn(),
                prepareLocalVideoTranscriptionModel: vi.fn(),
                cancelLocalVideoTranscription: vi.fn(),
                removeLocalVideoTranscriptionModel: vi.fn(),
                disposeLocalVideoTranscriber: vi.fn(),
                installLocalMediaBinaryChannel: installChannel,
                disposeLocalMediaBinaryChannel: disposeChannel,
            };
        });
        let rejectDirectLoad = false;
        const installDirectChannel = vi.fn(() => true);
        const disposeDirectChannel = vi.fn();
        const streamDirectPipelinedMock = vi.fn();
        vi.doMock('@/src/features/video-subtitle/offscreen/directMediaSource', () => {
            if (rejectDirectLoad) throw new Error('direct chunk failed');
            return {
                installDirectMediaStreamChannel: installDirectChannel,
                disposeDirectMediaStreamChannel: disposeDirectChannel,
                streamDirectMediaPipelined: streamDirectPipelinedMock,
            };
        });
        const channels: Array<{onmessage: ((e: {data: unknown}) => void) | null; postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>}> = [];
        class FakeBroadcastChannel {
            onmessage: ((e: {data: unknown}) => void) | null = null;
            postMessage = vi.fn();
            close = vi.fn();
            constructor() { channels.push(this); }
        }
        vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
        vi.stubGlobal('caches', {
            has: vi.fn(async () => true),
            open: vi.fn(async () => ({
                match: vi.fn(async () => new Response(JSON.stringify({
                    version: 2,
                    tasks: [
                        {model: 'fluentread/opus-zh-en', phase: 'ready', downloadedBytes: 10, totalBytes: 10, bytesPerSecond: 0, updatedAt: 1},
                        {model: 'fluentread/opus-ja-en', phase: 'error', downloadedBytes: 0, totalBytes: 10, bytesPerSecond: 0, updatedAt: 2, error: 'network'},
                    ],
                }))),
            })),
        });
        const page = new EventTarget();
        vi.stubGlobal('window', page);
        vi.stubGlobal('self', page);
        vi.stubGlobal('navigator', {storage: {estimate: vi.fn(async () => ({quota: 100, usage: 10}))}});
        let listener!: ReturnType<typeof createOffscreenMessageListener>;
        vi.stubGlobal('chrome', {runtime: {
            id: 'lazy-tr-bc',
            getURL: (p: string) => `chrome-extension://id/${p}`,
            onMessage: {addListener: (fn: typeof listener) => { listener = fn; }},
            sendMessage: (_m: unknown, cb: () => void) => cb(),
            lastError: undefined,
        }});
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        const send = (type: string, data: Record<string, unknown> = {}) => new Promise<any>(resolve => {
            expect(listener({target: 'offscreen', type, ...data}, {id: 'lazy-tr-bc'}, resolve)).toBe(true);
        });
        const overview = await send('EDGE_AI_COLLECT_OVERVIEW', {forceRefresh: false});
        expect(translationLoaded).not.toHaveBeenCalled();
        expect(overview.overview.localTranslation.tasks).toHaveLength(2);
        expect(overview.overview.localTranslation.models.find((m: any) => m.model === 'fluentread/opus-zh-en').downloaded).toBe(true);

        // Ignore non-ping messages; ping lazily loads videoTranscription, installs binary channel, replies pong, closes bootstrap
        channels[0]!.onmessage?.({data: {kind: 'other', requestId: 'x'}});
        expect(installChannel).not.toHaveBeenCalled();
        channels[0]!.postMessage.mockImplementationOnce(() => { throw new Error('sender closed'); });
        channels[0]!.onmessage?.({data: {kind: 'ping', requestId: 'p1'}});
        channels[0]!.onmessage?.({data: {kind: 'ping', requestId: 'p2'}});
        await vi.waitFor(() => expect(channels[0]!.close).toHaveBeenCalledOnce());
        expect(installChannel).toHaveBeenCalledOnce();
        expect(channels[0]!.postMessage).toHaveBeenCalledTimes(2);

        // Direct media bootstrap: ignore non-ping, dedupe + bound pending pongs, lazy-load, pong, close
        channels[1]!.onmessage?.({data: {kind: 'other', requestId: 'x'}});
        expect(installDirectChannel).not.toHaveBeenCalled();
        channels[1]!.postMessage.mockImplementationOnce(() => { throw new Error('sender closed'); });
        channels[1]!.onmessage?.({data: {kind: 'stream-blob-ping', requestId: 'dup'}});
        channels[1]!.onmessage?.({data: {kind: 'stream-blob-ping', requestId: 'dup'}});
        for (let i = 0; i < 33; i += 1) {
            channels[1]!.onmessage?.({data: {kind: 'stream-blob-ping', requestId: `d-${i}`}});
        }
        await vi.waitFor(() => expect(channels[1]!.close).toHaveBeenCalledOnce());
        expect(installDirectChannel).toHaveBeenCalledOnce();
        expect(channels[1]!.postMessage).toHaveBeenCalledTimes(32);

        const directDeps = (installDirectChannel.mock.calls[0] as unknown as [unknown, {
            transcribeWindow: (
                w: {startMs: number; endMs: number; pcm: Float32Array; sequence: number},
                req: {streamId: string; model?: string; sourceLanguage?: string},
                signal: AbortSignal,
            ) => Promise<unknown>;
        }])[1];
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(directDeps.transcribeWindow(
            {startMs: 0, endMs: 1_000, pcm: new Float32Array([0.5]), sequence: 0},
            {streamId: 's-pre'},
            preAborted.signal,
        )).rejects.toThrow(/aborted/i);
        const videoModForDirect = await import('@/src/features/video-subtitle/offscreen/transcription');
        let finishDirectTranscribe!: () => void;
        vi.mocked(videoModForDirect.transcribeLocalVideoAudio).mockImplementationOnce(() => new Promise((resolve) => {
            finishDirectTranscribe = () => resolve({text: 'ok', segments: [], model: 'tiny'});
        }));
        const liveAc = new AbortController();
        const directCall = directDeps.transcribeWindow(
            {startMs: 0, endMs: 1_000, pcm: new Float32Array([-0.5, 0.5]), sequence: 0},
            {streamId: 's-live', model: 'tiny', sourceLanguage: 'en'},
            liveAc.signal,
        );
        await vi.waitFor(() => expect(finishDirectTranscribe).toBeTypeOf('function'));
        liveAc.abort();
        finishDirectTranscribe();
        await directCall;
        expect(videoModForDirect.cancelLocalVideoTranscription).toHaveBeenCalledWith('s-live', 'cancel');

        streamDirectPipelinedMock.mockImplementationOnce(async (_req: unknown, opts: {consume: (w: unknown, ctx: {signal: AbortSignal}) => Promise<void>; signal: AbortSignal}) => {
            await opts.consume({startMs: 0, endMs: 1_000, pcm: new Float32Array([0.1]), sequence: 0}, {signal: opts.signal});
            return {media: {status: 'streamed', tier: 'webcodecs', windowCount: 1, durationMs: 1_000}, pipeline: {telemetry: {inferredWindows: 1, vadStrippedMs: 0}}};
        });
        vi.mocked(videoModForDirect.transcribeLocalVideoAudio).mockResolvedValueOnce({text: 'relayed', segments: [], model: 'tiny'});
        const relayMessages: unknown[] = [];
        const prevSendMessage = (globalThis.chrome.runtime as any).sendMessage;
        (globalThis.chrome.runtime as any).sendMessage = (m: unknown, cb: () => void) => { relayMessages.push(m); cb(); };
        const streamRes = await send('VIDEO_AI_STREAM_DIRECT_MEDIA', {
            workerStreamId: 'tab:1:dm:generation:1',
            targetTabId: 1,
            targetFrameId: 3,
            streamId: 'dm',
            generation: 1,
            kind: 'bilibili-dash',
            candidateUrls: ['https://a.bilivideo.com/1.m4s'],
            dnrAvailable: true,
            model: 'tiny',
            sourceLanguage: 'en',
            seekToMs: 0,
            enableVad: true,
            firstWindowMs: 4_000,
            windowMs: 25_000,
            overlapMs: 2_000,
            expectedDurationMs: 10_000,
            probeSubtitles: true,
        });
        expect(streamRes).toMatchObject({success: true, handled: true, durationMs: 1_000});
        expect(relayMessages.some((m: any) => m?.type === 'fluentReadDirectMediaCueDeltaRelay' && m?.targetTabId === 1 && m?.targetFrameId === 3)).toBe(true);
        // Exercise hls + url branches and sendMessage throwing gracefully
        streamDirectPipelinedMock.mockResolvedValue({
            media: {status: 'streamed', tier: 'webcodecs', windowCount: 0, durationMs: 0},
            pipeline: {telemetry: {inferredWindows: 0, vadStrippedMs: 0}},
        });
        await send('VIDEO_AI_STREAM_DIRECT_MEDIA', {
            workerStreamId: 'tab:1:dash2:generation:1',
            targetTabId: 1,
            streamId: 'dash2',
            generation: 1,
            kind: 'bilibili-dash',
        });
        await send('VIDEO_AI_STREAM_DIRECT_MEDIA', {
            workerStreamId: 'tab:1:hls:generation:1',
            targetTabId: 1,
            streamId: 'hls',
            generation: 1,
            kind: 'hls',
            candidateUrls: ['https://video.example/b.m3u8'],
        });
        await send('VIDEO_AI_STREAM_DIRECT_MEDIA', {
            workerStreamId: 'tab:1:hls2:generation:1',
            targetTabId: 1,
            streamId: 'hls2',
            generation: 1,
            kind: 'hls',
        });
        await send('VIDEO_AI_STREAM_DIRECT_MEDIA', {
            workerStreamId: 'tab:1:url:generation:1',
            targetTabId: 1,
            streamId: 'url',
            generation: 1,
            kind: 'url',
            headers: {'X-A': '1'},
        });
        // Also cover sendMessage throwing gracefully inside onCueDelta
        streamDirectPipelinedMock.mockImplementationOnce(async (_req: unknown, opts: {consume: (w: unknown, ctx: {signal: AbortSignal}) => Promise<void>; signal: AbortSignal}) => {
            await opts.consume({startMs: 0, endMs: 1_000, pcm: new Float32Array([0.1]), sequence: 0}, {signal: opts.signal});
            return {media: {status: 'streamed', tier: 'webcodecs', windowCount: 1, durationMs: 1_000}, pipeline: {telemetry: {inferredWindows: 1, vadStrippedMs: 0}}};
        });
        vi.mocked(videoModForDirect.transcribeLocalVideoAudio).mockResolvedValueOnce({text: 'throw-relay', segments: [], model: 'tiny'});
        (globalThis.chrome.runtime as any).sendMessage = () => { throw new Error('runtime dead'); };
        await expect(send('VIDEO_AI_STREAM_DIRECT_MEDIA', {
            workerStreamId: 'tab:1:url-throw:generation:1',
            targetTabId: 1,
            streamId: 'url-throw',
            generation: 1,
            kind: 'url',
            url: 'https://video.example/a.mp4',
        })).resolves.toMatchObject({success: true, handled: true});
        (globalThis.chrome.runtime as any).sendMessage = prevSendMessage;

        vi.useFakeTimers();
        try {
            const keepAliveSent: unknown[] = [];
            (globalThis.chrome.runtime as any).sendMessage = (m: unknown, cb: () => void) => { keepAliveSent.push(m); cb(); };
            let finishWarm!: () => void;
            const videoMod = await import('@/src/features/video-subtitle/offscreen/transcription');
            vi.mocked(videoMod.prepareLocalVideoTranscriptionModel).mockImplementationOnce(() => new Promise(resolve => {
                finishWarm = () => resolve({model: 'tiny', dtype: 'q4'});
            }));
            const warmPromise = send('VIDEO_AI_PREPARE', {model: 'tiny', streamId: 'tab:1:ka:generation:1', keepWarm: true});
            await vi.advanceTimersByTimeAsync(15_000);
            expect(keepAliveSent).toContainEqual({type: 'fluentReadDownloadProgress', id: 'video-ai-keepalive'});
            finishWarm();
            await expect(warmPromise).resolves.toMatchObject({success: true, model: 'tiny'});
        } finally {
            vi.useRealTimers();
        }
        page.dispatchEvent(new Event('pagehide'));
        expect(disposeChannel).toHaveBeenCalledOnce();
        expect(disposeDirectChannel).toHaveBeenCalledOnce();

        // Also cover bootstrap catch branches when video/direct module imports fail
        vi.resetModules();
        rejectVideoLoad = true;
        rejectDirectLoad = true;
        channels.length = 0;
        (await import('@/src/app/offscreen/runtime')).startOffscreenApp();
        channels[0]!.onmessage?.({data: {kind: 'ping', requestId: 'fail'}});
        channels[1]!.onmessage?.({data: {kind: 'stream-blob-ping', requestId: 'direct-fail'}});
        await vi.waitFor(() => expect(channels[0]!.close).not.toHaveBeenCalled());
        await vi.waitFor(() => expect(channels[1]!.close).not.toHaveBeenCalled());
        page.dispatchEvent(new Event('pagehide'));
        expect(channels[0]!.close).toHaveBeenCalledOnce();
        expect(channels[1]!.close).toHaveBeenCalledOnce();

        vi.doUnmock('@/src/platform/browser/edgeHardwareProbe');
        vi.doUnmock('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets');
        vi.doUnmock('@/src/features/local-tts/offscreen/modelCache');
        vi.doUnmock('@/src/features/video-subtitle/offscreen/directMediaSource');
    });

    it('emits 15s MV3 keep-alive heartbeats while video AI prepare/transcribe run and clears timers on finish or dispose', async () => {
        vi.useFakeTimers();
        const send = vi.fn().mockImplementationOnce(() => { throw new Error('sw restarting'); }).mockImplementation(() => undefined);
        const keepAlive = createVideoAiKeepAlive(send);
        let finishFirst!: () => void;
        let finishSecond!: () => void;
        const first = keepAlive.track(() => new Promise<string>(resolve => { finishFirst = () => resolve('one'); }));
        const second = keepAlive.track(() => new Promise<string>(resolve => { finishSecond = () => resolve('two'); }));

        // 并发双任务仅维持一个 15s 心跳计时器；send 抛错不中断推理。
        await vi.advanceTimersByTimeAsync(15_000);
        expect(send).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(send).toHaveBeenCalledTimes(2);

        finishFirst();
        await expect(first).resolves.toBe('one');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(send).toHaveBeenCalledTimes(3);

        finishSecond();
        await expect(second).resolves.toBe('two');
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(send).toHaveBeenCalledTimes(3);

        // dispose 后立即停表且不再重启心跳。
        let finishLate!: () => void;
        const late = keepAlive.track(() => new Promise<void>(resolve => { finishLate = resolve; }));
        expect(vi.getTimerCount()).toBe(1);
        keepAlive.dispose();
        expect(vi.getTimerCount()).toBe(0);
        finishLate();
        await late;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(send).toHaveBeenCalledTimes(3);
    });
});
