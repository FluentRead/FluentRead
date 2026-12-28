/**
 * @file tests/videoBundleSplitModules.test.ts
 * 文件职责：验证 PR-6 拆包新增的 8 个视频字幕模块（懒加载器、B 站 AI 启动器、AI 采集工具包、运行时 AI 控制器、字幕翻译管线、平台媒体发现/浮层/控制菜单）的全部行为与边界分支。
 * 主要内容：覆盖取消前懒加载卸载、B 站 AI 启动资格与默认端口、AI 采集工厂透传、runtimeAiController 懒加载失败/取消/配置变更/无 randomUUID/错误文案映射、runtimeTranslationPipeline 渐进式与防抖与错误处理、platformMediaDiscovery/Overlay/ControlMenu 的全部防御分支。
 * 模块边界：通过 linkedom 与注入端口测试模块本身，不修改全局真实网络或浏览器扩展状态。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {Config} from '@/src/core/config/model';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';

registerAllUiLanguageBundles();

function createDom() {
    const dom = parseHTML('<!doctype html><html><head></head><body></body></html>');
    const win = dom.window as unknown as Window & {location: URL};
    const doc = dom.document as unknown as Document;
    Object.defineProperty(win, 'location', {configurable: true, value: new URL('https://x.com/user/status/1')});
    const sample = doc.createElement('div');
    const styleProto = Object.getPrototypeOf(sample.style);
    const priorities = new WeakMap<object, Map<string, string>>();
    const origSetProp = styleProto.setProperty;
    const origRemoveProp = styleProto.removeProperty;
    styleProto.getPropertyPriority = function(this: object, key: string) { return priorities.get(this)?.get(key) || ''; };
    styleProto.setProperty = function(this: object, key: string, value: string, priority = '') {
        if (!priorities.has(this)) priorities.set(this, new Map());
        priorities.get(this)!.set(key, priority);
        return origSetProp.call(this, key, value);
    };
    styleProto.removeProperty = function(this: object, key: string) {
        priorities.get(this)?.delete(key);
        return origRemoveProp.call(this, key);
    };
    // linkedom 不实现 attachShadow / getComputedStyle / select.value setter 的全部细节，补齐最小兼容桩供 DOM 控制器测试。
    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = ((tag: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tag, options) as HTMLElement & {shadowRoot?: ShadowRoot; attachShadow?: (init: ShadowRootInit) => ShadowRoot};
        if (tag.toLowerCase() === 'select') {
            let currentValue = '';
            Object.defineProperty(el, 'value', {configurable: true, get: () => currentValue, set: (v: string) => { currentValue = String(v); }});
        }
        if (!el.attachShadow) {
            el.attachShadow = () => {
                const root = doc.createElement('div') as unknown as ShadowRoot;
                Object.defineProperty(el, 'shadowRoot', {configurable: true, value: root});
                return root;
            };
        }
        return el;
    }) as typeof doc.createElement;
    if (!win.getComputedStyle) {
        (win as unknown as {getComputedStyle: () => {display: string; visibility: string; paddingTop: string; borderTopWidth: string; paddingBottom: string; borderBottomWidth: string}}).getComputedStyle = () => ({
            display: 'block', visibility: 'visible', paddingTop: '0', borderTopWidth: '0', paddingBottom: '0', borderBottomWidth: '0',
        });
    }
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('Element', dom.Element);
    vi.stubGlobal('HTMLElement', dom.HTMLElement);
    vi.stubGlobal('HTMLButtonElement', dom.HTMLButtonElement);
    vi.stubGlobal('HTMLSelectElement', dom.HTMLSelectElement);
    vi.stubGlobal('Node', dom.Node);
    vi.stubGlobal('Event', dom.Event);
    return {window: win, document: doc};
}

const mocks = vi.hoisted(() => ({
    mountPlatformCaptions: vi.fn(),
    createMemoizedBilibiliAiSource: vi.fn(),
    readBilibiliAudio: vi.fn(),
    requestBilibiliCaptionManifest: vi.fn(),
    getBilibiliPart: vi.fn(() => 'p1'),
    sendRuntimeMessage: vi.fn(),
    createWebDirectAsrStreamer: vi.fn((_opts?: Record<string, (...args: unknown[]) => unknown>) => vi.fn()),
    resolveWebDirectMediaDescriptor: vi.fn(async (..._args: unknown[]) => null),
    encodeVideoAiPcm16Base64: vi.fn(() => 'AQID'),
    finalizeVideoAiCuesForPlayback: vi.fn((cues: unknown[]) => cues),
    controllerInstance: {
        isActive: vi.fn(() => false),
        isRequested: vi.fn(() => true),
        getSessionId: vi.fn(() => 1),
        start: vi.fn(() => true),
        cancel: vi.fn(),
        restore: vi.fn(() => true),
        finishPlaybackCapture: vi.fn(() => false),
        destroy: vi.fn(),
    },
    controllerOptions: null as null | Record<string, unknown>,
    browserCapabilities: {extensionDom: true},
}));

vi.mock('@/src/features/video-subtitle/content/platformRuntime', () => ({
    mountPlatformCaptions: mocks.mountPlatformCaptions,
}));
vi.mock('@/src/features/video-subtitle/content/bilibiliAiSource', () => ({
    createMemoizedBilibiliAiSource: mocks.createMemoizedBilibiliAiSource,
}));
vi.mock('@/src/features/video-subtitle/content/bilibiliAudio', () => ({
    readBilibiliAudio: mocks.readBilibiliAudio,
}));
vi.mock('@/src/features/video-subtitle/content/bilibiliCaptionBridge', () => ({
    requestBilibiliCaptionManifest: mocks.requestBilibiliCaptionManifest,
}));
vi.mock('@/src/features/video-subtitle/content/courseCaptionData', () => ({
    getBilibiliPart: mocks.getBilibiliPart,
}));
vi.mock('@/src/platform/browser/runtimeMessages', () => ({
    sendRuntimeMessage: mocks.sendRuntimeMessage,
}));
vi.mock('@/src/platform/storage/downloadProgress', () => ({
    watchContentDownloadProgress: vi.fn(() => () => undefined),
}));
vi.mock('@/src/platform/browser/capabilities', () => ({
    browserCapabilities: mocks.browserCapabilities,
}));
vi.mock('@/src/features/video-subtitle/content/video-ai/fullCapture', () => ({
    VideoAiFullCaptureController: class {
        constructor(options: Record<string, unknown>) {
            mocks.controllerOptions = options;
            return mocks.controllerInstance as never;
        }
    },
}));
vi.mock('@/src/features/video-subtitle/content/video-ai/webStreamAudio', () => ({
    createWebDirectAsrStreamer: mocks.createWebDirectAsrStreamer,
    resolveWebDirectMediaDescriptor: mocks.resolveWebDirectMediaDescriptor,
}));
vi.mock('@/src/features/video-subtitle/content/video-ai/audioWindow', () => ({
    VIDEO_AI_SAMPLE_RATE: 16000,
    encodeVideoAiPcm16Base64: mocks.encodeVideoAiPcm16Base64,
}));
vi.mock('@/src/features/video-subtitle/content/video-ai/cueTimeline', async () => {
    const actual = await vi.importActual<typeof import('@/src/features/video-subtitle/content/video-ai/cueTimeline')>(
        '@/src/features/video-subtitle/content/video-ai/cueTimeline',
    );
    return {
        ...actual,
        finalizeVideoAiCuesForPlayback: mocks.finalizeVideoAiCuesForPlayback,
    };
});

import {canEnableBilibiliAi, startLazyPlatformCaptions} from '@/src/features/video-subtitle/content/platformRuntimeLoader';
import {createConfiguredBilibiliAiSource} from '@/src/features/video-subtitle/content/bilibiliAiLauncher';
import {createVideoAiCaptureToolkit} from '@/src/features/video-subtitle/content/videoAiCaptureFactory';
import {createVideoRuntimeAiController} from '@/src/features/video-subtitle/content/runtimeAiController';
import {createRuntimeTranslationPipeline} from '@/src/features/video-subtitle/content/runtimeTranslationPipeline';
import {createMeetingAutoCaptionOwner, findPlatformNativeCaptionNodes, resolvePlatformTracks, selectPlatformVideo} from '@/src/features/video-subtitle/content/platformMediaDiscovery';
import {createPlatformCaptionOverlay} from '@/src/features/video-subtitle/content/platformCaptionOverlay';
import {createPlatformControlMenu} from '@/src/features/video-subtitle/content/platformControlMenu';
import type {BilibiliAiSource} from '@/src/features/video-subtitle/content/bilibiliAiSource';
import {VideoMediaSwitchGuard} from '@/src/features/video-subtitle/content/transcriptionCacheClient';
import {VIDEO_AI_CAPTION_CONTAINER_ID, VIDEO_TRANSLATION_MENU_ID} from '@/src/features/video-subtitle/content/ui';

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

beforeEach(() => {
    vi.clearAllMocks();
    createDom();
    mocks.browserCapabilities.extensionDom = true;
    mocks.controllerOptions = null;
    mocks.controllerInstance.isActive.mockReturnValue(false);
    mocks.controllerInstance.isRequested.mockReturnValue(true);
    mocks.controllerInstance.getSessionId.mockReturnValue(1);
    mocks.controllerInstance.start.mockReturnValue(true);
    mocks.controllerInstance.restore.mockReturnValue(true);
    mocks.controllerInstance.finishPlaybackCapture.mockReturnValue(false);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('platformRuntimeLoader & bilibiliAiLauncher', () => {
    it('guards Bilibili AI eligibility and supports lazy mount, cancel-before-resolve, and load error', async () => {
        expect(canEnableBilibiliAi('bilibili', 'https:', true, true)).toBe(true);
        expect(canEnableBilibiliAi('udemy', 'https:', true, true)).toBe(false);
        expect(canEnableBilibiliAi('bilibili', 'http:', true, true)).toBe(false);
        expect(canEnableBilibiliAi('bilibili', 'https:', false, true)).toBe(false);
        expect(canEnableBilibiliAi('bilibili', 'https:', true, false)).toBe(false);
        // Default arguments branch
        expect(typeof canEnableBilibiliAi('bilibili', 'https:')).toBe('boolean');

        const disposeFn = vi.fn();
        mocks.mountPlatformCaptions.mockReturnValue(disposeFn);
        mocks.createMemoizedBilibiliAiSource.mockReturnValue({status: 'idle', cues: []});
        const config = new Config();
        const basePorts = {
            platform: 'bilibili',
            document,
            window: {location: new URL('https://www.bilibili.com/video/BV1')} as unknown as Window,
            config,
            subscribe: () => () => undefined,
            translate: async (t: string) => t,
            patch: vi.fn(),
            label: (t: string) => t,
            download: vi.fn(),
            iconUrl: 'icon.png',
            openSettings: vi.fn(),
        };

        // Bilibili path loads both modules and wires createBilibiliAi
        const stopBili = startLazyPlatformCaptions(basePorts, {
            hasExtensionDom: () => true,
            hasOfflineAudioContext: () => true,
        });
        await flush();
        expect(mocks.mountPlatformCaptions).toHaveBeenCalledTimes(1);
        const passed = mocks.mountPlatformCaptions.mock.calls[0][0];
        expect(passed.createBilibiliAi).toBeTypeOf('function');
        passed.createBilibiliAi(() => null, () => undefined);
        expect(mocks.createMemoizedBilibiliAiSource).toHaveBeenCalledTimes(1);
        stopBili();
        expect(disposeFn).toHaveBeenCalledTimes(1);

        // Non-Bilibili path omits createBilibiliAi
        const stopUdemy = startLazyPlatformCaptions({...basePorts, platform: 'udemy'}, {
            hasExtensionDom: () => true,
            hasOfflineAudioContext: () => true,
        });
        await flush();
        expect(mocks.mountPlatformCaptions.mock.calls[1][0].createBilibiliAi).toBeUndefined();
        stopUdemy();

        // Cancel before resolve must skip mount
        let resolveLoad!: (m: {mountPlatformCaptions: typeof mocks.mountPlatformCaptions}) => void;
        const stopEarly = startLazyPlatformCaptions(basePorts, {
            loadPlatformRuntime: () => new Promise(r => { resolveLoad = r; }),
            hasExtensionDom: () => false,
            hasOfflineAudioContext: () => false,
        });
        stopEarly();
        resolveLoad({mountPlatformCaptions: mocks.mountPlatformCaptions});
        await flush();
        expect(mocks.mountPlatformCaptions).toHaveBeenCalledTimes(2);

        // Load error notifies onError only when not cancelled
        const onError = vi.fn();
        startLazyPlatformCaptions({...basePorts, onError}, {
            loadPlatformRuntime: () => Promise.reject(new Error('chunk fail')),
            hasExtensionDom: () => false,
            hasOfflineAudioContext: () => false,
        });
        await flush();
        expect(onError).toHaveBeenCalledTimes(1);

        // Cancelled error is ignored
        let rejectLoad!: (e: unknown) => void;
        const onErrorCancelled = vi.fn();
        const stopErr = startLazyPlatformCaptions({...basePorts, onError: onErrorCancelled}, {
            loadPlatformRuntime: () => new Promise((_res, rej) => { rejectLoad = rej; }),
            hasExtensionDom: () => false,
            hasOfflineAudioContext: () => false,
        });
        stopErr();
        rejectLoad(new Error('late'));
        await flush();
        expect(onErrorCancelled).not.toHaveBeenCalled();

        // Without onError callback still settles cleanly
        startLazyPlatformCaptions(basePorts, {
            loadPlatformRuntime: () => Promise.reject(new Error('silent')),
            hasExtensionDom: () => false,
            hasOfflineAudioContext: () => false,
        });
        await flush();
    });

    it('wires bilibiliAiLauncher defaults and injected ports cleanly', async () => {
        const fetchMock = vi.fn(async () => new Response('ok'));
        const decodeMock = vi.fn(async () => ({duration: 1} as AudioBuffer));
        vi.stubGlobal('fetch', fetchMock);
        vi.stubGlobal('OfflineAudioContext', class {
            decodeAudioData = decodeMock;
        });
        const config = new Config();
        const video = document.createElement('video');
        let captured!: Record<string, (...args: unknown[]) => unknown>;
        mocks.createMemoizedBilibiliAiSource.mockImplementation(opts => {
            captured = opts;
            return {status: 'idle'};
        });

        createConfiguredBilibiliAiSource({
            window: {location: new URL('https://www.bilibili.com/video/BV1?p=2')} as unknown as Window,
            config,
            getVideo: () => video,
            changed: () => undefined,
        });
        expect(captured.getVideo()).toBe(video);
        expect(captured.changed()).toBeUndefined();
        expect(captured.getModel()).toBe(config.videoLocalModel);
        expect(captured.getLanguage()).toBe(config.videoSourceLanguage);
        expect(captured.getProvider()).toBe(config.videoTranscriptionProvider);
        expect(captured.getNativeBaseUrl()).toBe(config.videoNativeAsrBaseUrl);
        captured.resolveCid('p2', new AbortController().signal);
        expect(mocks.requestBilibiliCaptionManifest).toHaveBeenCalledTimes(1);
        captured.readAudio(video, new AbortController().signal, {audio: []});
        const readOpts = mocks.readBilibiliAudio.mock.calls[0][3];
        await readOpts.fetch('https://example.com');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await readOpts.decode(new ArrayBuffer(8));
        expect(decodeMock).toHaveBeenCalledTimes(1);

        // Injected ports
        const customFetch = vi.fn(async () => new Response('ok'));
        const customDecode = vi.fn(async () => ({duration: 2} as AudioBuffer));
        createConfiguredBilibiliAiSource({
            window: {location: new URL('https://www.bilibili.com/video/BV1')} as unknown as Window,
            config,
            getVideo: () => video,
            changed: () => undefined,
            fetch: customFetch,
            send: mocks.sendRuntimeMessage,
            decodeAudio: customDecode,
        });
        expect(captured.send).toBe(mocks.sendRuntimeMessage);
    });
});

describe('videoAiCaptureFactory', () => {
    it('creates toolkit both with and without resolveXDescriptor', async () => {
        const base = {
            pcmWorkletUrl: '/worklet.js',
            send: mocks.sendRuntimeMessage,
            getRequestIdentity: () => null,
            messageTarget: null,
            getAudio: async () => null,
            getVideo: () => null,
            capturePlayback: () => false,
            fallbackToPlayback: () => false,
            getModel: () => 'tiny',
            isSupported: () => true,
            transcribe: async () => ({skipped: true}),
            onCuesProgress: () => undefined,
            onTranscriptionComplete: async () => undefined,
            onError: () => undefined,
            onStateChange: () => undefined,
            onProgress: () => undefined,
            onSessionStart: () => undefined,
            onInvalidate: () => undefined,
        };
        const kitNoX = createVideoAiCaptureToolkit(base);
        expect(kitNoX.controller).toBe(mocks.controllerInstance);
        expect(kitNoX.encodePcm16Base64(new Float32Array([0.1]))).toBe('AQID');
        expect(kitNoX.finalizeCuesForPlayback([{startMs: 0, endMs: 1000, text: 'hi'} as never])).toHaveLength(1);
        const streamerOpts = mocks.createWebDirectAsrStreamer.mock.calls[0]?.[0]!;
        await streamerOpts.resolveDescriptor(document.createElement('video'), new AbortController().signal);
        expect(mocks.resolveWebDirectMediaDescriptor).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), {});

        const resolveXDescriptor = vi.fn(async () => null);
        createVideoAiCaptureToolkit({...base, resolveXDescriptor});
        await mocks.createWebDirectAsrStreamer.mock.calls[1]?.[0]!.resolveDescriptor(document.createElement('video'), new AbortController().signal);
        expect(mocks.resolveWebDirectMediaDescriptor).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), {resolveXDescriptor});
    });
});

describe('runtimeAiController', () => {
    function makeController(overrides: Partial<Parameters<typeof createVideoRuntimeAiController>[0]> = {}) {
        const config = new Config();
        config.on = true;
        config.videoTranslationEnabled = true;
        const video = document.createElement('video');
        video.src = 'https://x.com/video.mp4';
        const mediaGuard = new VideoMediaSwitchGuard();
        const send = vi.fn(async (msg: {type: string}) => {
            if (msg.type === 'fluentReadGetVideoAiSubtitleCache') return {success: true, hit: false};
            return {success: true};
        });
        const onResetTrack = vi.fn();
        const onPublishCues = vi.fn();
        const onStateChange = vi.fn();
        const onUpdateUi = vi.fn();
        const persistVideoConfig = vi.fn();
        const replayXVideoBridge = vi.fn();
        const resolveXDescriptor = vi.fn(async () => null);
        const readXAudio = vi.fn(async () => null);
        const ctrl = createVideoRuntimeAiController({
            cfg: config,
            dead: () => false,
            isMedia: () => true,
            isX: () => true,
            isHtml: () => false,
            canRead: () => true,
            video: () => video,
            id: () => null,
            href: () => 'https://x.com/user/status/1',
            pageKey: () => 'x:1',
            guard: mediaGuard,
            hasTracks: () => false,
            hasCue: () => false,
            hasSidecar: () => false,
            replay: replayXVideoBridge,
            resolveX: resolveXDescriptor,
            readX: readXAudio,
            worklet: () => '/worklet.js',
            msgTarget: () => null,
            persist: persistVideoConfig,
            resetTrack: onResetTrack,
            publish: onPublishCues,
            onChange: onStateChange,
            onUi: onUpdateUi,
            send: send as never,
            watch: () => () => undefined,
            ...overrides,
        });
        return {ctrl, config, video, mediaGuard, send, onResetTrack, onPublishCues, onStateChange, onUpdateUi, persistVideoConfig, replayXVideoBridge};
    }

    it('covers lazy load failure, cancel before resolve, start returning false, native-qwen, and config/error branches', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        // Fallback uuid when crypto.randomUUID is absent
        const origCrypto = globalThis.crypto;
        vi.stubGlobal('crypto', {});
        const cNoUuid = makeController({isMedia: () => false});
        expect(cNoUuid.ctrl.start()).toBe(false);
        cNoUuid.ctrl.destroy();
        vi.stubGlobal('crypto', origCrypto);

        // Lazy load rejects with non-Error value on HTML media page
        const cErr = makeController({
            isX: () => false,
            isHtml: () => true,
            load: () => Promise.reject('raw-load-error'),
        });
        expect(cErr.ctrl.start()).toBe(true);
        await flush();
        expect(cErr.ctrl.ph()).toBe('error');
        expect(cErr.ctrl.menu().error).toBe('raw-load-error');
        cErr.ctrl.destroy();

        // Cancel before lazy load resolves ignores late toolkit and late reject
        let resolveKit!: (v: {createVideoAiCaptureToolkit: typeof createVideoAiCaptureToolkit}) => void;
        const cCancel = makeController({
            load: () => new Promise(r => { resolveKit = r; }),
        });
        expect(cCancel.ctrl.start()).toBe(true);
        cCancel.ctrl.stop();
        resolveKit({createVideoAiCaptureToolkit});
        await flush();
        expect(cCancel.ctrl.act()).toBe(false);

        // Media changes before lazy load resolves -> clears pendingStart and resets state to idle
        let activeVideo = document.createElement('video');
        activeVideo.src = 'https://x.com/video-1.mp4';
        let resolveStaleMedia!: (v: {createVideoAiCaptureToolkit: typeof createVideoAiCaptureToolkit}) => void;
        const cStaleMedia = makeController({
            video: () => activeVideo,
            load: () => new Promise(r => { resolveStaleMedia = r; }),
        });
        expect(cStaleMedia.ctrl.start()).toBe(true);
        activeVideo = document.createElement('video');
        activeVideo.src = 'https://x.com/video-2.mp4';
        resolveStaleMedia({createVideoAiCaptureToolkit});
        await flush();
        expect(cStaleMedia.ctrl.ph()).toBe('idle');
        expect(cStaleMedia.ctrl.act()).toBe(false);
        cStaleMedia.ctrl.destroy();

        let rejectKit!: (e: unknown) => void;
        const cCancelRej = makeController({
            load: () => new Promise((_r, j) => { rejectKit = j; }),
        });
        expect(cCancelRej.ctrl.start()).toBe(true);
        cCancelRej.ctrl.stop();
        rejectKit(new Error('ignored'));
        await flush();
        expect(cCancelRej.ctrl.ph()).toBe('idle');

        // Start returns false both on async load and when toolkit already cached
        mocks.controllerInstance.start.mockReturnValue(false);
        const cStartFalse = makeController();
        expect(cStartFalse.ctrl.start()).toBe(true);
        await flush();
        expect(cStartFalse.ctrl.ph()).toBe('idle');
        expect(cStartFalse.ctrl.start()).toBe(false);
        cStartFalse.ctrl.destroy();

        // Destroyed before lazy load resolves throws guarded error
        let destroyed = false;
        let resolveDestroyed!: (v: {createVideoAiCaptureToolkit: typeof createVideoAiCaptureToolkit}) => void;
        const cDestroyed = makeController({
            dead: () => destroyed,
            load: () => new Promise(r => { resolveDestroyed = r; }),
        });
        cDestroyed.ctrl.start();
        destroyed = true;
        resolveDestroyed({createVideoAiCaptureToolkit});
        await flush();

        // Full lifecycle with native-qwen, callbacks, error message mapping, transcribe errors, restore false
        mocks.controllerInstance.start.mockReturnValue(true);
        mocks.controllerInstance.restore.mockReturnValue(false);
        let sendMode: 'ok' | 'fail-msg' | 'fail-empty' = 'ok';
        const cFull = makeController({
            send: (async (msg: {type: string}) => {
                if (msg.type === 'fluentReadGetVideoAiSubtitleCache') return {success: true, hit: true, cues: [{startMs: 0, durationMs: 1000, text: 'cached'}]};
                if (msg.type === 'fluentReadTranscribeLocalVideoAudio') {
                    if (sendMode === 'fail-empty') return {success: false, error: ''};
                    if (sendMode === 'fail-msg') return {success: false, error: 'boom'};
                    return {success: true, text: 'hi', segments: []};
                }
                return {success: true};
            }) as never,
        });
        cFull.config.videoTranscriptionProvider = 'native-qwen';
        expect(await cFull.ctrl.restore()).toBe(false);
        cFull.ctrl.start();
        await flush();
        const opts = mocks.controllerOptions!;
        expect((opts.getModel as () => string)()).toBeTruthy();
        (opts.onSessionStart as (id: number) => void)(1);
        expect(await (opts.transcribe as (c: {sessionId: number; pcm: Float32Array}) => Promise<unknown>)({sessionId: 1, pcm: new Float32Array(0)})).toEqual({skipped: true});
        sendMode = 'fail-empty';
        await expect((opts.transcribe as (c: {sessionId: number; pcm: Float32Array}) => Promise<unknown>)({sessionId: 1, pcm: new Float32Array(4)})).rejects.toThrow('AI 字幕接口没有返回文字');
        sendMode = 'fail-msg';
        await expect((opts.transcribe as (c: {sessionId: number; pcm: Float32Array}) => Promise<unknown>)({sessionId: 1, pcm: new Float32Array(4)})).rejects.toThrow('boom');
        sendMode = 'ok';
        mocks.controllerInstance.isRequested.mockReturnValue(true);
        mocks.controllerInstance.getSessionId.mockReturnValue(1);
        await expect((opts.transcribe as (c: {sessionId: number; pcm: Float32Array}) => Promise<unknown>)({sessionId: 1, pcm: new Float32Array(4)})).resolves.toMatchObject({text: 'hi'});

        // Resolve X descriptor & getAudio on wrong video vs right video
        expect(await (opts.getAudio as (v: HTMLVideoElement, s: AbortSignal) => Promise<unknown>)(document.createElement('video'), new AbortController().signal)).toBeNull();
        expect(await (opts.getAudio as (v: HTMLVideoElement, s: AbortSignal) => Promise<unknown>)(cFull.video, new AbortController().signal)).toBeNull();
        await mocks.createWebDirectAsrStreamer.mock.calls.at(-1)![0]!.resolveDescriptor(cFull.video, new AbortController().signal);
        expect((opts.capturePlayback as (m: HTMLVideoElement) => boolean)(cFull.video)).toBe(false);
        expect((opts.fallbackToPlayback as (m: HTMLVideoElement) => boolean)(cFull.video)).toBe(false);

        // Progress, cues progress, completion, error variants
        (opts.onCuesProgress as (cues: Array<{startMs: number; durationMs: number; text: string}>, id: number) => void)([{startMs: 0, durationMs: 500, text: 'p'}], 999);
        (opts.onCuesProgress as (cues: Array<{startMs: number; durationMs: number; text: string}>, id: number) => void)([{startMs: 0, durationMs: 500, text: 'p'}], 1);
        await expect((opts.onTranscriptionComplete as (cues: unknown[], id: number) => Promise<void>)([], 999)).rejects.toThrow();
        await (opts.onTranscriptionComplete as (cues: unknown[], id: number) => Promise<void>)([{startMs: 0, durationMs: 500, text: 'done'}], 1);
        (opts.onProgress as (p: {phase: string; progress: number}) => void)({phase: 'ready', progress: 1});
        (opts.onError as (e: Error) => void)(new Error('扫描副本无法读取 X 视频音频'));
        expect(cFull.ctrl.menu().error).toContain('暂时无法生成 AI 字幕');
        cFull.mediaGuard.bindAiSession(cFull.video);
        (opts.onError as (e: Error) => void)(new Error('decode failure'));
        expect(cFull.ctrl.menu().error).toContain('音频格式暂不支持');
        cFull.mediaGuard.bindAiSession(cFull.video);
        (opts.onError as (e: Error) => void)(new Error('generic err'));
        expect(cFull.ctrl.menu().error).toBe('generic err');

        // Config change, language change, disable, persist, media switch
        cFull.ctrl.updId();
        cFull.ctrl.persist();
        cFull.ctrl.clear();
        cFull.config.videoSourceLanguage = 'ja';
        cFull.ctrl.onCfg(cFull.config, true, true);
        expect(cFull.replayXVideoBridge).toHaveBeenCalled();
        cFull.ctrl.onOff();
        cFull.ctrl.inv();
        expect(cFull.ctrl.cues()).toEqual([]);
        expect(cFull.ctrl.lang()).toBe('ja');
        cFull.ctrl.destroy();

        // Non-default loadToolkit & watchDownload check
        const cDefault = makeController({watch: undefined, load: undefined});
        expect(cDefault.ctrl.menu().fullActive).toBe(false);
        cDefault.ctrl.destroy();
        warn.mockRestore();
    });
});

describe('runtimeTranslationPipeline & platform split helpers', () => {
    it('covers progressive/stable edge branches and media/overlay/control-menu helpers', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const config = new Config();
        config.on = true;
        config.videoTranslationEnabled = true;
        const player = document.createElement('div');
        player.className = 'html5-video-player';
        const container = document.createElement('div');
        container.id = VIDEO_AI_CAPTION_CONTAINER_ID;
        container.textContent = 'Hello world';
        player.appendChild(container);
        document.body.appendChild(player);

        const pipeline = createRuntimeTranslationPipeline({
            doc: document,
            cfg: config,
            dead: () => false,
            isYt: () => false,
            isMedia: () => true,
            canTx: () => true,
            hide: () => false,
            video: () => null,
            player: () => player,
            epoch: () => 0,
            trackVer: () => 0,
            cues: () => [],
            offset: () => 0,
            now: () => 0,
            adj: () => false,
            adjCue: () => null,
            mapCue: cue => cue,
            readText: el => el?.textContent || '',
            syncX: () => container,
            human: () => '',
            tx: async () => { throw new Error('tx fail'); },
            tr: {peek: () => undefined, hasFailure: () => false, cancelPending: vi.fn()},
            reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption: vi.fn()},
            coarse: () => false,
            clock: vi.fn(),
            unobs: vi.fn(),
            ui: vi.fn(),
        });
        pipeline.update();
        await flush();
        pipeline.clearSrc();
        expect(pipeline.lastTx()).toBe('');
        expect(pipeline.cue()).toBeNull();
        pipeline.destroy();

        // platformMediaDiscovery
        const video = document.createElement('video');
        Object.defineProperty(video, 'getBoundingClientRect', {value: () => ({width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360})});
        document.body.appendChild(video);
        expect(selectPlatformVideo(document, null, null)?.video).toBe(video);
        expect(findPlatformNativeCaptionNodes(document, 'netflix', false, null, video, null)).toEqual([]);
        expect(resolvePlatformTracks(video, null, null, 'zh-CN', false, 'bilingual')).toEqual({sourceTrack: null, targetTrack: null});
        const auto = createMeetingAutoCaptionOwner(document, window, 'teams');
        auto.tryEnable();
        auto.releaseUserTarget(video);
        auto.restore();
        auto.resetRoute();

        // platformCaptionOverlay
        const readings = {
            peek: vi.fn(() => undefined),
            request: vi.fn(async () => ({text: 'konnichiwa', language: 'ja', scheme: 'romaji'})),
            cancelPending: vi.fn(),
            retainPrefetches: vi.fn(),
        };
        config.videoSubtitleAppearance.readingAnnotation = true;
        const overlay = createPlatformCaptionOverlay({
            doc: document, cfg: config, course: 'udemy',
            label: t => t, patch: vi.fn(),
            hideTools: () => false,
            viewport: () => ({left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720}),
            readings, dead: () => false, onRetry: vi.fn(),
        });
        overlay.render({source: 'こんにちは', language: 'ja', cues: [{startMs: 1000, durationMs: 1000, text: '次の文'}], currentMs: 0});
        await flush();
        overlay.setTr('你好');
        expect(overlay.getTr()).toBe('你好');
        overlay.setRetry(false);
        expect(overlay.retryOn()).toBe(true);
        overlay.inv();
        overlay.fit();
        overlay.clear();
        overlay.destroy();

        // platformControlMenu outside click & remove safely
        const controlMenu = createPlatformControlMenu({
            doc: document, win: window, cfg: config, platform: 'udemy', course: 'udemy', autoCourse: 'udemy',
            hasBar: true, ai: null, tools: undefined,
            label: t => t, patch: vi.fn(), download: vi.fn(), settings: vi.fn(),
            viewport: () => ({left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720}),
            player: () => null, video: () => video,
            enabled: () => true, active: () => true,
            status: () => 'idle', lang: () => 'en',
            cues: () => [], hasCues: () => false,
            complete: () => false, txFailed: () => false,
            epoch: () => 0, setManual: vi.fn(),
            sync: vi.fn(), retrySrc: vi.fn(), retryTx: vi.fn(),
        });
        controlMenu.sync();
        expect(controlMenu.hasHost()).toBe(false);
        controlMenu.handleOutsidePointerDown(new Event('pointerdown'));
        controlMenu.remove();
        expect(document.getElementById(VIDEO_TRANSLATION_MENU_ID)).toBeNull();
        warn.mockRestore();
    });

    it('covers remaining branches in platformMediaDiscovery, platformCaptionOverlay, and platformControlMenu', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const config = new Config();
        config.on = true;
        config.videoTranslationEnabled = true;

        // platformMediaDiscovery: null video parent (line 67), track fallback (line 104), teams restore with aria-expanded='true' (line 148)
        expect(findPlatformNativeCaptionNodes(document, 'netflix', false, null, null, null)).toEqual([]);
        const orphanVideo = document.createElement('video');
        Object.defineProperty(orphanVideo, 'parentElement', {value: null});
        Object.defineProperty(orphanVideo, 'getRootNode', {value: () => null});
        expect(findPlatformNativeCaptionNodes(document, 'netflix', false, null, orphanVideo, null)).toEqual([]);
        const t1 = {kind: 'subtitles', mode: 'showing', language: 'en', label: 'EN'} as TextTrack;
        const t2 = {kind: 'captions', mode: 'hidden', language: 'zh-CN', label: 'ZH'} as TextTrack;
        const trackVideo = document.createElement('video');
        Object.defineProperty(trackVideo, 'textTracks', {configurable: true, value: [t1, t2]});
        expect(resolvePlatformTracks(trackVideo, t1, t2, 'zh-CN', true, 'bilingual').targetTrack).toBe(t2);
        Object.defineProperty(trackVideo, 'textTracks', {configurable: true, value: [{kind: 'subtitles', mode: 'hidden', language: 'zh-CN', label: 'ZH'}]});
        expect(resolvePlatformTracks(trackVideo, null, null, 'zh-CN', false, 'bilingual').sourceTrack?.language).toBe('zh-CN');

        const toggleBtn = document.createElement('button');
        toggleBtn.setAttribute('aria-label', 'Turn on live captions');
        toggleBtn.setAttribute('aria-expanded', 'true');
        toggleBtn.click = vi.fn(() => {
            toggleBtn.setAttribute('aria-label', 'Turn off live captions');
        });
        document.body.appendChild(toggleBtn);
        const teamsAuto = createMeetingAutoCaptionOwner(document, window, 'teams');
        teamsAuto.tryEnable();
        teamsAuto.restore();
        expect(toggleBtn.click).toHaveBeenCalledTimes(2);
        // Also cover menuButtons restore when aria-expanded='true'
        toggleBtn.remove();
        const menuStep = document.createElement('button');
        menuStep.setAttribute('aria-label', 'More actions');
        menuStep.setAttribute('aria-expanded', 'true');
        menuStep.click = vi.fn();
        document.body.appendChild(menuStep);
        const teamsStep = createMeetingAutoCaptionOwner(document, window, 'teams');
        teamsStep.tryEnable();
        teamsStep.restore();
        teamsStep.releaseUserTarget(menuStep);
        menuStep.remove();

        // platformCaptionOverlay: missing body (line 89), fit before ensure (131), empty/null reading, hideInlineTools, bounds=0, top/center/bottom, destroy before ensure
        const readings = {
            peek: vi.fn((t: string) => t === 'cached' ? {text: 'r', language: 'ja', scheme: 'romaji'} : undefined),
            request: vi.fn(async () => null),
            cancelPending: vi.fn(),
            retainPrefetches: vi.fn(),
        };
        const overlay = createPlatformCaptionOverlay({
            doc: document, cfg: config, course: null, label: t => t, patch: vi.fn(),
            hideTools: () => true,
            viewport: () => ({left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600}),
            readings, dead: () => false, onRetry: vi.fn(),
        });
        overlay.fit();
        overlay.destroy();
        const savedBody = document.body;
        Object.defineProperty(document, 'body', {configurable: true, value: null});
        overlay.render({source: 'x', language: 'ja', cues: [], currentMs: 0});
        Object.defineProperty(document, 'body', {configurable: true, value: savedBody});
        config.videoSubtitleAppearance.readingAnnotation = true;
        config.videoSubtitleAppearance.position = 'top';
        overlay.render({source: 'cached', language: 'ja', cues: [], currentMs: 0, bounds: {left: 10, top: 20, width: 0, height: 0} as DOMRect});
        config.videoSubtitleAppearance.position = 'center';
        config.videoSubtitleAppearance.bilingualOrder = 'translation-first';
        overlay.render({source: 'miss', language: 'ja', cues: [], currentMs: 0, bounds: {left: 10, top: 20, width: 800, height: 400} as DOMRect});
        await flush();
        config.videoSubtitleAppearance.position = 'bottom';
        config.videoSubtitleDisplayMode = 'translation-only';
        overlay.render({source: 'miss', language: 'ja', cues: [], currentMs: 0});
        overlay.destroy();

        // platformControlMenu: Bilibili synthetic click guard, close-menu, tools, auto toggle, ai start/stop, settings, learning reject, download catch, Escape in tools, root fallback & anchor delta
        const player = document.createElement('div');
        player.className = 'bpx-player-container';
        const ctrlBar = document.createElement('div');
        ctrlBar.className = 'bpx-player-control-bottom-right';
        const anchor = document.createElement('div');
        anchor.className = 'bpx-player-ctrl-btn bpx-player-ctrl-subtitle';
        Object.defineProperty(anchor, 'offsetHeight', {configurable: true, value: 30});
        anchor.getBoundingClientRect = () => ({top: 100, bottom: 130, left: 400, right: 440, width: 40, height: 30} as DOMRect);
        ctrlBar.appendChild(anchor);
        player.appendChild(ctrlBar);
        document.body.appendChild(player);

        const aiStub = {
            status: 'idle' as 'idle' | 'checking' | 'running' | 'ready' | 'error',
            progress: 0.4,
            error: '',
            cues: [],
            sync: vi.fn(),
            start: vi.fn(async () => undefined),
            stop: vi.fn(),
            stopAutomatic: vi.fn(),
            destroy: vi.fn(),
        };
        const patch = vi.fn();
        const openSettings = vi.fn();
        const download = vi.fn(() => { throw new Error('disk full'); });
        const menu = createPlatformControlMenu({
            doc: document, win: window, cfg: config, platform: 'bilibili', course: 'bilibili', autoCourse: 'bilibili',
            hasBar: true, ai: aiStub as unknown as BilibiliAiSource, tools: undefined,
            label: t => t, patch, download, settings: openSettings,
            viewport: () => ({left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720}),
            player: () => player, video: () => document.createElement('video'),
            enabled: () => true, active: () => true,
            status: () => 'error', lang: () => 'en',
            cues: () => [{startMs: 0, durationMs: 1000, text: 'hi'}],
            hasCues: () => true, complete: () => true, txFailed: () => true,
            epoch: () => 0, setManual: vi.fn(),
            sync: vi.fn(), retrySrc: vi.fn(), retryTx: vi.fn(),
        });
        menu.sync();
        const host = document.getElementById('fluent-read-course-controls')!;
        expect(host).not.toBeNull();
        host.getBoundingClientRect = () => ({top: 120, bottom: 150, left: 360, right: 390, width: 30, height: 30} as DOMRect);
        menu.sync();
        const shadow = host.shadowRoot!;
        const menuEl = shadow.querySelector(`#${VIDEO_TRANSLATION_MENU_ID}`) as HTMLElement;
        const clickBtn = (selector: string, trusted = true) => {
            const btn = shadow.querySelector(selector) as HTMLElement | null;
            if (!btn) return;
            const ev = new Event('click', {bubbles: true});
            Object.defineProperty(ev, 'isTrusted', {value: trusted});
            btn.dispatchEvent(ev);
        };
        const btnToggle = shadow.querySelector('#fluent-read-video-subtitle-button') as HTMLElement;
        btnToggle.dispatchEvent(new Event('click', {bubbles: true}));
        clickBtn('[data-mode="bilingual"]', false);
        clickBtn('[data-action="toggle-course-auto"]', true);
        clickBtn('[data-action="generate-bilibili-ai"]', true);
        aiStub.status = 'running';
        menu.sync();
        clickBtn('[data-action="generate-bilibili-ai"]', true);
        expect(aiStub.stop).toHaveBeenCalled();
        clickBtn('[data-action="open-subtitle-tools"]', true);
        const escTools = new Event('keydown', {bubbles: true, cancelable: true});
        Object.assign(escTools, {key: 'Escape'});
        menuEl.dispatchEvent(escTools);
        clickBtn('[data-action="open-subtitle-tools"]', true);
        clickBtn('[data-action="download-subtitles"]', true);
        clickBtn('[data-action="open-settings"]', true);
        expect(openSettings).toHaveBeenCalled();
        clickBtn('[data-action="close-menu"]', true);
        // Escape in main view
        btnToggle.dispatchEvent(new Event('click', {bubbles: true}));
        const escMain = new Event('keydown', {bubbles: true, cancelable: true});
        Object.assign(escMain, {key: 'Escape'});
        menuEl.dispatchEvent(escMain);
        menu.remove();

        // Fallback root control mount (controls === root) with courseTools rejecting openLearning
        const bareRoot = document.createElement('div');
        bareRoot.className = 'video-player';
        const bareMenu = createPlatformControlMenu({
            doc: document, win: window, cfg: config, platform: 'udemy', course: 'udemy', autoCourse: 'udemy',
            hasBar: true, ai: null,
            tools: {
                canOpen: () => true,
                sync: vi.fn(),
                destroy: vi.fn(),
                cancelExports: vi.fn(),
                openLearning: vi.fn(async () => { throw new Error('learn fail'); }),
                startDownload: vi.fn(async () => undefined),
            },
            label: t => t, patch, download, settings: openSettings,
            viewport: () => ({left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720}),
            player: () => bareRoot, video: () => document.createElement('video'),
            enabled: () => true, active: () => true,
            status: () => 'ready', lang: () => 'en',
            cues: () => [], hasCues: () => true, complete: () => true,
            txFailed: () => false, epoch: () => 0, setManual: vi.fn(),
            sync: vi.fn(), retrySrc: vi.fn(), retryTx: vi.fn(),
        });
        bareMenu.sync();
        const bareHost = bareRoot.querySelector('#fluent-read-course-controls');
        if (bareHost) {
            const bareShadow = bareHost.shadowRoot!;
            bareShadow.querySelector('[data-action="open-sentence-learning"]')?.dispatchEvent(new Event('click', {bubbles: true}));
            await flush();
        }
        bareMenu.remove();
        warn.mockRestore();
    });

    it('covers remaining branches in runtimeTranslationPipeline', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.useFakeTimers();
        try {
            const config = new Config();
            config.on = true;
            config.videoTranslationEnabled = true;
            const player = document.createElement('div');
            player.className = 'html5-video-player';
            const container = document.createElement('div');
            container.className = 'ytp-caption-window-container';
            container.textContent = 'First line';
            player.appendChild(container);
            document.body.appendChild(player);
            Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=abc')});
            const video = document.createElement('video');
            Object.defineProperty(video, 'seeking', {configurable: true, writable: true, value: false});
            let cues: Array<{startMs: number; durationMs: number; text: string}> = [];
            let humanAt = '';
            let txResult: string | 'throw' = '第一行';
            let peekVal: string | undefined;
            const renderCaption = vi.fn();
            const pipeline = createRuntimeTranslationPipeline({
                doc: document, cfg: config,
                dead: () => false,
                isYt: () => true,
                isMedia: () => false,
                canTx: () => config.videoSubtitleDisplayMode !== 'original-only' && config.videoSubtitleVisible !== false,
                hide: () => false,
                video: () => video,
                player: () => player,
                epoch: () => 0,
                trackVer: () => 0,
                cues: () => cues,
                offset: () => 0,
                now: () => 500,
                adj: () => false,
                adjCue: () => null,
                mapCue: c => c,
                readText: el => el?.textContent || '',
                syncX: () => null,
                human: () => humanAt,
                tx: async () => { if (txResult === 'throw') throw new Error('boom'); return txResult; },
                tr: {peek: () => peekVal, hasFailure: () => false, cancelPending: vi.fn()},
                reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption},
                coarse: () => true,
                clock: vi.fn(),
                unobs: vi.fn(),
                ui: vi.fn(),
            });
            // original-only empty + matched cue + same cue reuse
            config.videoSubtitleDisplayMode = 'original-only';
            container.textContent = '';
            pipeline.update();
            container.textContent = 'First line';
            cues = [{startMs: 0, durationMs: 2000, text: 'First line'}];
            pipeline.update();
            pipeline.update();
            // human track branch
            config.videoSubtitleDisplayMode = 'bilingual';
            config.videoPreferHumanSubtitles = true;
            humanAt = '人工字幕';
            pipeline.update();
            pipeline.update();
            humanAt = '';
            // progressive cue cached + uncached + error
            peekVal = undefined;
            txResult = 'throw';
            pipeline.update();
            await vi.advanceTimersByTimeAsync(10);
            txResult = '逐词译文';
            pipeline.update();
            await vi.advanceTimersByTimeAsync(10);
            // non-progressive debounce + cached commit + error
            cues = [];
            container.textContent = 'Second line.';
            pipeline.update();
            await vi.advanceTimersByTimeAsync(1000);
            container.textContent = 'Third line.';
            peekVal = '第三行';
            pipeline.update();
            pipeline.update();
            peekVal = undefined;
            txResult = 'throw';
            container.textContent = 'Fourth line.';
            pipeline.update();
            await vi.advanceTimersByTimeAsync(1000);
            // YouTube seeking & missing container & visibility off
            Object.defineProperty(video, 'seeking', {configurable: true, value: true});
            pipeline.update();
            Object.defineProperty(video, 'seeking', {configurable: true, value: false});
            config.videoSubtitleVisible = false;
            pipeline.update();
            container.remove();
            pipeline.update();
            pipeline.destroy();

            // Non-YouTube, non-media progressive cue (distinct vs identical translation), null player, re-entry loop & X error
            const ntContainer = document.createElement('div');
            ntContainer.className = 'ytp-caption-window-container';
            ntContainer.textContent = 'Hello';
            player.appendChild(ntContainer);
            let ntCues: Array<{startMs: number; durationMs: number; text: string}> = [{startMs: 0, durationMs: 2000, text: 'Hello'}];
            let ntTx: string | 'throw' = 'Hello';
            let ntPlayer: HTMLElement | null = player;
            const ntPipeline = createRuntimeTranslationPipeline({
                doc: document, cfg: {...config, on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: 'bilingual', videoPreferHumanSubtitles: false, to: 'zh-CN'},
                dead: () => false,
                isYt: () => false,
                isMedia: () => false,
                canTx: () => true,
                hide: () => false,
                video: () => video,
                player: () => ntPlayer,
                epoch: () => 0,
                trackVer: () => 0,
                cues: () => ntCues,
                offset: () => 0,
                now: () => 500,
                adj: () => false,
                adjCue: () => null,
                mapCue: c => c,
                readText: el => el?.textContent || '',
                syncX: () => null,
                human: () => '',
                tx: async () => { if (ntTx === 'throw') throw new Error('x err'); return ntTx; },
                tr: {peek: () => undefined, hasFailure: () => false, cancelPending: vi.fn()},
                reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption},
                coarse: () => false,
                clock: vi.fn(),
                unobs: vi.fn(),
                ui: vi.fn(),
            });
            ntPipeline.update();
            await vi.advanceTimersByTimeAsync(10);
            ntTx = '你好';
            ntCues = [{startMs: 0, durationMs: 2000, text: 'Hello'}];
            ntPipeline.update();
            await vi.advanceTimersByTimeAsync(10);
            ntPlayer = null;
            ntPipeline.update();
            ntPipeline.destroy();
            ntContainer.remove();

            // Media page progressive error + translation loop re-entry + X synchronized error render
            const xContainer = document.createElement('div');
            xContainer.className = 'ytp-caption-window-container';
            xContainer.textContent = 'Line A';
            player.appendChild(xContainer);
            let xReject!: (e: Error) => void;
            let xPlayer: HTMLElement | null = player;
            let xCues: Array<{startMs: number; durationMs: number; text: string}> = [];
            const xPipeline = createRuntimeTranslationPipeline({
                doc: document, cfg: {...config, on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: 'bilingual', videoPreferHumanSubtitles: false, to: 'zh-CN'},
                dead: () => false,
                isYt: () => false,
                isMedia: () => true,
                canTx: () => true,
                hide: () => false,
                video: () => video,
                player: () => xPlayer,
                epoch: () => 0,
                trackVer: () => 0,
                cues: () => xCues,
                offset: () => 0,
                now: () => 500,
                adj: () => false,
                adjCue: () => null,
                mapCue: c => c,
                readText: el => el?.textContent || '',
                syncX: () => xContainer,
                human: () => '',
                tx: () => new Promise<string>((_r, rej) => { xReject = rej; }),
                tr: {peek: () => undefined, hasFailure: () => true, cancelPending: vi.fn()},
                reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption},
                coarse: () => false,
                clock: vi.fn(),
                unobs: vi.fn(),
                ui: vi.fn(),
            });
            xPipeline.update();
            xContainer.textContent = 'Line B';
            xPipeline.update();
            xReject(new Error('x loop fail'));
            await vi.advanceTimersByTimeAsync(10);
            xCues = [{startMs: 0, durationMs: 2000, text: 'Line B'}];
            xPipeline.update();
            xReject(new Error('x prog fail'));
            await vi.advanceTimersByTimeAsync(10);
            xPlayer = null;
            xPipeline.update();
            xPipeline.destroy();
            xContainer.remove();

            // Non-media zero-delay flush + overlay text sync
            const yContainer = document.createElement('div');
            yContainer.className = 'ytp-caption-window-container';
            yContainer.textContent = 'End.';
            player.appendChild(yContainer);
            let yPeek: string | undefined = '结束。';
            const yPipeline = createRuntimeTranslationPipeline({
                doc: document, cfg: {...config, on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: 'bilingual', videoPreferHumanSubtitles: false, to: 'zh-CN'},
                dead: () => false,
                isYt: () => true,
                isMedia: () => false,
                canTx: () => true,
                hide: () => false,
                video: () => video,
                player: () => player,
                epoch: () => 0,
                trackVer: () => 0,
                cues: () => [],
                offset: () => 0,
                now: () => 500,
                adj: () => false,
                adjCue: () => null,
                mapCue: c => c,
                readText: el => el?.textContent || '',
                syncX: () => null,
                human: () => '',
                tx: async () => '结束。',
                tr: {peek: () => yPeek, hasFailure: () => false, cancelPending: vi.fn()},
                reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption},
                coarse: () => false,
                clock: vi.fn(),
                unobs: vi.fn(),
                ui: vi.fn(),
            });
            yPipeline.update();
            // Force overlay text mismatch so source === lastSource re-writes overlay
            const overlayEl = document.getElementById('fluent-read-video-subtitle');
            if (overlayEl) overlayEl.textContent = 'stale';
            yPipeline.update();
            yPeek = undefined;
            yContainer.textContent = 'Switch!';
            yPipeline.update();
            await vi.advanceTimersByTimeAsync(10);
            yPipeline.destroy();
            yContainer.remove();
        } finally {
            vi.useRealTimers();
            warn.mockRestore();
        }
    });

    it('closes final uncovered branches across overlay, discovery, control menu, and AI controller', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const config = new Config();
        config.on = true;
        config.videoTranslationEnabled = true;

        // platformCaptionOverlay: flip shouldHideInlineTools from false -> true & redundant setRetryHidden(true)
        let hideTools = false;
        const overlay = createPlatformCaptionOverlay({
            doc: document, cfg: config, course: null, label: t => t, patch: vi.fn(),
            hideTools: () => hideTools,
            viewport: () => ({left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600}),
            readings: {peek: vi.fn(() => undefined), request: vi.fn(async () => null), cancelPending: vi.fn(), retainPrefetches: vi.fn()},
            dead: () => false, onRetry: vi.fn(),
        });
        overlay.render({source: 'a', language: 'en', cues: [], currentMs: 0});
        hideTools = true;
        overlay.render({source: 'a', language: 'en', cues: [], currentMs: 0});
        expect(overlay.retryOn()).toBe(false);
        overlay.setRetry(true);
        overlay.destroy();
        expect(overlay.retryOn()).toBe(false);
        overlay.setRetry(false);
        expect(overlay.getTr()).toBe('');

        // platformMediaDiscovery: teams button fallback to textContent when aria-label absent, empty restore, and shadow host fallback
        const teamsBtn = document.createElement('button');
        teamsBtn.setAttribute('data-tid', 'closed-caption-button');
        teamsBtn.textContent = 'Turn on live captions';
        teamsBtn.click = vi.fn(() => { teamsBtn.textContent = 'Turn off live captions'; });
        document.body.appendChild(teamsBtn);
        const teams = createMeetingAutoCaptionOwner(document, window, 'teams');
        teams.tryEnable();
        teams.restore();
        expect(teamsBtn.click).toHaveBeenCalledTimes(2);
        teamsBtn.textContent = '';
        teamsBtn.remove();
        const shadowHost = document.createElement('div');
        const shadowInner = document.createElement('div');
        const shadowVideo = document.createElement('video');
        shadowInner.appendChild(shadowVideo);
        const fakeShadowRoot = {host: shadowHost};
        Object.defineProperty(shadowInner, 'getRootNode', {value: () => fakeShadowRoot});
        Object.defineProperty(shadowInner, 'parentElement', {value: null});
        expect(findPlatformNativeCaptionNodes(document, 'netflix', false, null, shadowVideo, null)).toEqual([]);
        const stepBtn = document.createElement('button');
        stepBtn.setAttribute('data-tid', 'callingButtons-showMoreBtn');
        stepBtn.setAttribute('aria-expanded', 'false');
        stepBtn.click = vi.fn();
        document.body.appendChild(stepBtn);
        const stepOwner = createMeetingAutoCaptionOwner(document, window, 'teams');
        stepOwner.tryEnable();
        stepOwner.releaseUserTarget(stepBtn);
        stepOwner.restore();
        stepBtn.remove();

        // platformControlMenu: showPopover catch, disabled click, subtitle-order, visibility=false ai start, disclosure Escape, controls===root fallback, courseTools downloads
        const root = document.createElement('div');
        root.className = 'video-player';
        const nativeVideo = document.createElement('video');
        nativeVideo.controls = true;
        root.appendChild(nativeVideo);
        document.body.appendChild(root);
        const startDownload = vi.fn(async () => undefined);
        const openLearning = vi.fn(async () => { throw new Error('learn err'); });
        const aiStub = {
            status: 'checking' as 'idle' | 'checking' | 'running' | 'ready' | 'error',
            progress: 0.2, error: '', cues: [],
            sync: vi.fn(), start: vi.fn(async () => undefined), stop: vi.fn(), stopAutomatic: vi.fn(), destroy: vi.fn(),
        };
        config.videoSubtitleVisible = false;
        const menu = createPlatformControlMenu({
            doc: document, win: window, cfg: config, platform: 'bilibili', course: 'bilibili', autoCourse: 'bilibili',
            hasBar: true, ai: aiStub as unknown as BilibiliAiSource,
            tools: {canOpen: () => true, sync: vi.fn(), destroy: vi.fn(), cancelExports: vi.fn(), openLearning, startDownload},
            label: t => t, patch: vi.fn(), download: vi.fn(), settings: vi.fn(),
            viewport: () => ({left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720}),
            player: () => root, video: () => nativeVideo,
            enabled: () => true, active: () => true,
            status: () => 'empty', lang: () => 'en',
            cues: () => [], hasCues: () => false, complete: () => true,
            txFailed: () => false, epoch: () => 0, setManual: vi.fn(),
            sync: vi.fn(), retrySrc: vi.fn(), retryTx: vi.fn(),
        });
        menu.sync();
        const host = document.getElementById('fluent-read-course-controls')!;
        const shadow = host.shadowRoot!;
        const menuEl = shadow.querySelector(`#${VIDEO_TRANSLATION_MENU_ID}`) as HTMLElement;
        menuEl.showPopover = () => { throw new Error('popover denied'); };
        const toggle = shadow.querySelector('#fluent-read-video-subtitle-button') as HTMLElement;
        toggle.dispatchEvent(new Event('click', {bubbles: true}));
        const clickTrusted = (selector: string) => {
            const btn = shadow.querySelector(selector) as HTMLElement | null;
            if (!btn) return;
            const ev = new Event('click', {bubbles: true});
            Object.defineProperty(ev, 'isTrusted', {value: true});
            btn.dispatchEvent(ev);
        };
        menuEl.dispatchEvent(new Event('click', {bubbles: true}));
        clickTrusted('[data-subtitle-order="translation-first"]');
        clickTrusted('[data-action="generate-bilibili-ai"]');
        aiStub.status = 'idle';
        clickTrusted('[data-action="generate-bilibili-ai"]');
        clickTrusted('[data-action="open-sentence-learning"]');
        clickTrusted('[data-action="download-subtitles"]');
        clickTrusted('[data-action="download-translated-subtitles"]');
        clickTrusted('[data-action="download-bilingual-subtitles"]');
        clickTrusted('[data-action="toggle-subtitle-downloads"]');
        const esc = new Event('keydown', {bubbles: true, cancelable: true});
        Object.assign(esc, {key: 'Escape'});
        menuEl.dispatchEvent(esc);
        await flush();
        expect(openLearning).toHaveBeenCalled();
        expect(startDownload).toHaveBeenCalledTimes(3);
        menu.remove();
        root.remove();

        // runtimeAiController: default watchDownload, onInvalidate, handleDisabled while active, modelMenu & persistCompletedIfReady
        const mediaGuard = new VideoMediaSwitchGuard();
        const cVideo = document.createElement('video');
        cVideo.src = 'https://x.com/v.mp4';
        const ctrl = createVideoRuntimeAiController({
            cfg: {...config, on: true, videoTranslationEnabled: true},
            dead: () => false, isMedia: () => true, isX: () => true, isHtml: () => false,
            canRead: () => true, video: () => cVideo, id: () => null,
            href: () => 'https://x.com/u/status/2', pageKey: () => 'x:2', guard: mediaGuard,
            hasTracks: () => false, hasCue: () => false, hasSidecar: () => false,
            replay: vi.fn(), resolveX: vi.fn(async () => null), readX: vi.fn(async () => null),
            worklet: () => '/w.js', msgTarget: () => null, persist: vi.fn(),
            resetTrack: vi.fn(), publish: vi.fn(), onChange: vi.fn(), onUi: vi.fn(),
            send: vi.fn(async () => ({success: true, models: []})) as never,
            load: async () => ({createVideoAiCaptureToolkit}),
        });
        const dummyMenu = document.createElement('div');
        await ctrl.modelMenu.select(dummyMenu);
        mocks.controllerInstance.start.mockReturnValue(true);
        mocks.controllerInstance.isActive.mockReturnValue(true);
        ctrl.start();
        await flush();
        const opts = mocks.controllerOptions!;
        (opts.onSessionStart as (id: number) => void)(1);
        (opts.onProgress as (p: {phase: string; progress: number; captureMode?: string}) => void)({phase: 'ready', progress: 1, captureMode: 'direct'});
        ctrl.persist();
        (opts.onInvalidate as (r: string, id: number) => void)('cancel', 1);
        ctrl.onCfg({...config, videoLocalModel: 'small'}, false, true);
        ctrl.start();
        ctrl.onOff();
        ctrl.destroy();
        // Unsupported local AI hits modelMenu.setError & supportsLocal fallback
        const noLocalCtrl = createVideoRuntimeAiController({
            cfg: {...config, on: true, videoTranslationEnabled: true},
            dead: () => false, isMedia: () => true, isX: () => true, isHtml: () => false,
            canRead: () => true, video: () => cVideo, id: () => null,
            href: () => 'https://x.com/u/status/3', pageKey: () => 'x:3', guard: mediaGuard,
            hasTracks: () => false, hasCue: () => false, hasSidecar: () => false,
            replay: vi.fn(), resolveX: vi.fn(async () => null), readX: vi.fn(async () => null),
            worklet: () => '/w.js', msgTarget: () => null, persist: vi.fn(),
            resetTrack: vi.fn(), publish: vi.fn(), onChange: vi.fn(), onUi: vi.fn(),
            send: vi.fn(async () => ({success: true, models: []})) as never,
            localAi: () => false,
        });
        await noLocalCtrl.modelMenu.request(dummyMenu);
        expect(noLocalCtrl.menu().error).toBeTruthy();
        noLocalCtrl.destroy();
        warn.mockRestore();
    });

    it('hits every remaining defensive branch across discovery, menu, AI controller, and translation pipeline', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const config = new Config();
        config.on = true;
        config.videoTranslationEnabled = true;

        // platformMediaDiscovery: rootNode !== document without 'host' (73:1), empty aria-label/textContent (152:2), menuButtons non-match (148)
        const detachedDiv = document.createElement('div');
        const detachedVideo = document.createElement('video');
        detachedDiv.appendChild(detachedVideo);
        Object.defineProperty(detachedDiv, 'getRootNode', {value: () => ({})});
        Object.defineProperty(detachedDiv, 'parentElement', {value: null});
        expect(findPlatformNativeCaptionNodes(document, 'netflix', false, null, detachedVideo, null)).toEqual([]);
        const hasCapParent = document.createElement('div');
        const hasCapChild = document.createElement('div');
        hasCapChild.className = 'player-timedtext';
        const hasCapVideo = document.createElement('video');
        hasCapParent.append(hasCapChild, hasCapVideo);
        expect(findPlatformNativeCaptionNodes(document, 'netflix', false, null, hasCapVideo, null)).toEqual([hasCapChild]);
        const emptyAuto = document.createElement('button');
        emptyAuto.setAttribute('data-tid', 'closed-caption-button');
        emptyAuto.textContent = 'Turn on live captions';
        emptyAuto.click = vi.fn(() => { emptyAuto.textContent = ''; emptyAuto.removeAttribute('aria-label'); });
        document.body.appendChild(emptyAuto);
        const emptyOwner = createMeetingAutoCaptionOwner(document, window, 'teams');
        emptyOwner.tryEnable();
        emptyOwner.restore();
        emptyAuto.remove();
        const stepBtn = document.createElement('button');
        stepBtn.setAttribute('data-tid', 'callingButtons-showMoreBtn');
        stepBtn.setAttribute('aria-expanded', 'false');
        stepBtn.click = vi.fn();
        document.body.appendChild(stepBtn);
        const stepOwner = createMeetingAutoCaptionOwner(document, window, 'teams');
        stepOwner.tryEnable();
        stepOwner.releaseUserTarget(document.createElement('span'));
        stepOwner.restore();
        stepBtn.remove();

        // platformControlMenu: timing/reading/order/popover-error/disclosure-escape/below-viewport/clamped-viewport/controls===root
        const root = document.createElement('div');
        const nv = document.createElement('video');
        nv.controls = true;
        root.appendChild(nv);
        document.body.appendChild(root);
        let tlStatus: 'idle' | 'loading' | 'ready' | 'empty' | 'error' = 'ready';
        let activeRoot: HTMLElement | null = root;
        const aiStub = {
            status: 'ready' as 'idle' | 'checking' | 'running' | 'ready' | 'error',
            progress: 1, error: 'err', cues: [],
            sync: vi.fn(), start: vi.fn(async () => undefined), stop: vi.fn(), stopAutomatic: vi.fn(), destroy: vi.fn(),
        };
        const menu = createPlatformControlMenu({
            doc: document, win: window, cfg: config, platform: 'bilibili', course: 'bilibili', autoCourse: 'bilibili',
            hasBar: true, ai: aiStub as unknown as BilibiliAiSource, tools: undefined,
            label: t => t, patch: vi.fn(), download: undefined, settings: undefined,
            viewport: () => ({left: 0, top: 0, width: 320, height: 140, right: 320, bottom: 140}),
            player: () => activeRoot, video: () => nv,
            enabled: () => true, active: () => true,
            status: () => tlStatus, lang: () => 'en',
            cues: () => [], hasCues: () => false, complete: () => true,
            txFailed: () => false, epoch: () => 0, setManual: vi.fn(),
            sync: vi.fn(), retrySrc: vi.fn(), retryTx: vi.fn(),
        });
        menu.sync();
        const host = document.getElementById('fluent-read-course-controls')!;
        const shadow = host.shadowRoot!;
        const btn = shadow.querySelector('#fluent-read-video-subtitle-button') as HTMLElement;
        const menuEl = shadow.querySelector(`#${VIDEO_TRANSLATION_MENU_ID}`) as HTMLElement;
        btn.getBoundingClientRect = () => ({top: 20, bottom: 40, left: 260, right: 300, width: 40, height: 20} as DOMRect);
        menuEl.getBoundingClientRect = () => ({top: 0, bottom: 200, left: 0, right: 200, width: 200, height: 200} as DOMRect);
        config.videoSubtitleOffsetMs = 500;
        menuEl.showPopover = () => { throw new Error('no popover'); };
        menuEl.hidePopover = () => { throw new Error('no hide'); };
        Object.defineProperty(menuEl, 'matches', {configurable: true, value: () => false});
        shadow.querySelector('[data-action="toggle-reading-annotation"]')?.removeAttribute('aria-label');
        btn.dispatchEvent(new Event('click', {bubbles: true}));
        const clickT = (sel: string) => {
            const el = shadow.querySelector(sel) as HTMLElement | null;
            if (!el) return;
            const ev = new Event('click', {bubbles: true});
            Object.defineProperty(ev, 'isTrusted', {value: true});
            el.dispatchEvent(ev);
        };
        clickT('[data-action="subtitle-earlier"]');
        clickT('[data-action="subtitle-later"]');
        clickT('[data-action="reset-subtitle-timing"]');
        clickT('[data-action="toggle-reading-annotation"]');
        clickT('[data-action="generate-bilibili-ai"]');
        clickT('[data-action="download-subtitles"]');
        clickT('[data-action="open-settings"]');
        clickT('[data-action="toggle-subtitle-downloads"]');
        const noopBtn = document.createElement('button');
        noopBtn.dataset.action = 'noop';
        menuEl.appendChild(noopBtn);
        clickT('[data-action="noop"]');
        const esc1 = new Event('keydown', {bubbles: true, cancelable: true});
        Object.assign(esc1, {key: 'Escape'});
        menuEl.dispatchEvent(esc1);
        const navKey = new Event('keydown', {bubbles: true, cancelable: true});
        Object.assign(navKey, {key: 'ArrowDown'});
        menuEl.dispatchEvent(navKey);
        tlStatus = 'loading';
        menu.sync();
        // Close via toggle (hits hidePopover false branch)
        btn.dispatchEvent(new Event('click', {bubbles: true}));
        // Re-mount into a child control bar with a visible SVG marker to clear absolute fallback styles and hit marker/delta<0.5
        const barDiv = document.createElement('div');
        barDiv.className = 'bpx-player-control-bottom-right';
        const anchorBtn = document.createElement('div');
        anchorBtn.className = 'bpx-player-ctrl-btn bpx-player-ctrl-subtitle';
        const svgMarker = document.createElement('span');
        svgMarker.className = 'bpx-player-ctrl-subtitle-result';
        svgMarker.getBoundingClientRect = () => ({top: 10, bottom: 30, left: 0, right: 20, width: 20, height: 20} as DOMRect);
        anchorBtn.appendChild(svgMarker);
        barDiv.appendChild(anchorBtn);
        root.appendChild(barDiv);
        host.getBoundingClientRect = () => ({top: 10, bottom: 30, left: 0, right: 20, width: 20, height: 20} as DOMRect);
        menu.sync();
        // Player root disappears
        activeRoot = null;
        menu.sync();
        root.remove();
        // Non-matching netflix bare root hits !mountTarget
        const nfRoot = document.createElement('div');
        const nfMenu = createPlatformControlMenu({
            doc: document, win: window, cfg: config, platform: 'netflix', course: null, autoCourse: null,
            hasBar: true, ai: null, tools: undefined,
            label: t => t, patch: vi.fn(), download: vi.fn(), settings: vi.fn(),
            viewport: () => ({left: 0, top: 0, width: 320, height: 400, right: 320, bottom: 400}),
            player: () => nfRoot, video: () => null,
            enabled: () => true, active: () => true,
            status: () => 'empty', lang: () => 'en',
            cues: () => [], hasCues: () => false, complete: () => false,
            txFailed: () => false, epoch: () => 0, setManual: vi.fn(),
            sync: vi.fn(), retrySrc: vi.fn(), retryTx: vi.fn(),
        });
        nfMenu.sync();
        expect(nfMenu.hasHost()).toBe(false);

        // Also hit button.getBoundingClientRect missing & controls === root with non-native fallback
        const bare = document.createElement('div');
        document.body.appendChild(bare);
        const menuBare = createPlatformControlMenu({
            doc: document, win: window, cfg: config, platform: 'udemy', course: 'udemy', autoCourse: null,
            hasBar: true, ai: null, tools: undefined,
            label: t => t, patch: vi.fn(), download: vi.fn(), settings: vi.fn(),
            viewport: () => ({left: 0, top: 0, width: 320, height: 400, right: 320, bottom: 400}),
            player: () => bare, video: () => null,
            enabled: () => true, active: () => true,
            status: () => 'empty', lang: () => 'en',
            cues: () => [], hasCues: () => false, complete: () => false,
            txFailed: () => false, epoch: () => 0, setManual: vi.fn(),
            sync: vi.fn(), retrySrc: vi.fn(), retryTx: vi.fn(),
        });
        menuBare.sync();
        const bHost = document.getElementById('fluent-read-course-controls')!;
        const bBtn = bHost.shadowRoot!.querySelector('#fluent-read-video-subtitle-button') as HTMLElement;
        (bBtn as unknown as {getBoundingClientRect?: unknown}).getBoundingClientRect = undefined;
        bBtn.dispatchEvent(new Event('click', {bubbles: true}));
        menuBare.remove();
        bare.remove();

        // runtimeAiController: default watchDownload, onError guard, isDestroyed guard in ensureToolkit, empty identity, htmlMedia capturePlayback branches, modelMenu.supportsLocal/setError/canSelect
        const mg = new VideoMediaSwitchGuard();
        const mv = document.createElement('video');
        mv.src = 'https://example.com/a.m3u8';
        let dead = false;
        let onErrSaved: ((e: Error) => void) | undefined;
        let kitLoaded = false;
        const rc = createVideoRuntimeAiController({
            cfg: {...config, on: true, videoTranslationEnabled: true},
            dead: () => dead, isMedia: () => true, isX: () => false, isHtml: () => true,
            canRead: () => true, video: () => mv, id: () => null,
            href: () => 'https://example.com/v', pageKey: () => 'e:1', guard: mg,
            hasTracks: () => false, hasCue: () => false, hasSidecar: () => false,
            replay: vi.fn(), resolveX: vi.fn(async () => null), readX: vi.fn(async () => null),
            worklet: () => '/w.js', msgTarget: () => null, persist: vi.fn(),
            resetTrack: vi.fn(), publish: vi.fn(), onChange: vi.fn(), onUi: vi.fn(),
            send: vi.fn(async () => ({success: true, models: []})) as never,
            load: async () => { kitLoaded = true; return {createVideoAiCaptureToolkit}; },
        });
        mocks.controllerInstance.start.mockReturnValue(true);
        expect(rc.menu().finishPlaybackCapture()).toBe(false);
        rc.start();
        // Concurrent second call hits existing toolkitPromise branch
        let resolveSlow!: (v: {createVideoAiCaptureToolkit: typeof createVideoAiCaptureToolkit}) => void;
        const slowCtrl = createVideoRuntimeAiController({
            cfg: {...config, on: true, videoTranslationEnabled: true},
            dead: () => false, isMedia: () => true, isX: () => false, isHtml: () => true,
            canRead: () => true, video: () => null, id: () => null,
            href: () => 'https://example.com/v2', pageKey: () => 'e:2', guard: new VideoMediaSwitchGuard(),
            hasTracks: () => false, hasCue: () => false, hasSidecar: () => false,
            replay: vi.fn(), resolveX: vi.fn(async () => null), readX: vi.fn(async () => null),
            worklet: () => '/w.js', msgTarget: () => null, persist: vi.fn(),
            resetTrack: vi.fn(), publish: vi.fn(), onChange: vi.fn(), onUi: vi.fn(),
            send: vi.fn(async (msg: {type: string}) => {
                if (msg.type === 'fluentReadGetVideoAiSubtitleCache') return {success: true, hit: true, cues: [{startMs: 0, durationMs: 1000, text: 'c'}]};
                return {success: true, models: []};
            }) as never,
            load: () => new Promise(r => { resolveSlow = r; }),
        });
        slowCtrl.start();
        slowCtrl.start();
        resolveSlow({createVideoAiCaptureToolkit});
        await flush();
        await slowCtrl.restore();
        slowCtrl.destroy();
        await flush();
        expect(kitLoaded).toBe(true);
        const o = mocks.controllerOptions!;
        onErrSaved = o.onError as (e: Error) => void;
        expect((o.capturePlayback as (m: HTMLMediaElement) => boolean)(mv)).toBe(true);
        const shortVideo = document.createElement('video');
        shortVideo.src = 'https://example.com/short.mp4';
        Object.defineProperty(shortVideo, 'duration', {configurable: true, value: 30});
        expect((o.capturePlayback as (m: HTMLMediaElement) => boolean)(shortVideo)).toBe(false);
        const longVideo = document.createElement('video');
        longVideo.src = 'https://example.com/long.mp4';
        Object.defineProperty(longVideo, 'duration', {configurable: true, value: 2000});
        expect((o.capturePlayback as (m: HTMLMediaElement) => boolean)(longVideo)).toBe(true);
        expect((o.fallbackToPlayback as (m: HTMLMediaElement) => boolean)(mv)).toBe(false);
        // Error reject when loadToolkit throws an Error instance
        const errCtrl = createVideoRuntimeAiController({
            cfg: {...config, on: true, videoTranslationEnabled: true},
            dead: () => false, isMedia: () => true, isX: () => true, isHtml: () => false,
            canRead: () => true, video: () => mv, id: () => null,
            href: () => 'https://x.com/e', pageKey: () => 'x:e', guard: new VideoMediaSwitchGuard(),
            hasTracks: () => false, hasCue: () => false, hasSidecar: () => false,
            replay: vi.fn(), resolveX: vi.fn(async () => null), readX: vi.fn(async () => null),
            worklet: () => '/w.js', msgTarget: () => null, persist: vi.fn(),
            resetTrack: vi.fn(), publish: vi.fn(), onChange: vi.fn(), onUi: vi.fn(),
            send: vi.fn(async () => ({success: true, models: []})) as never,
            load: async () => { throw new Error('err-instance'); },
        });
        errCtrl.start();
        await flush();
        errCtrl.destroy();
        // Exercise default watchDownload, captureMode==='playback' completion, toolkit already cached in ensureToolkit, restore returning false, and destroyed onSessionStart
        const rfGuard = new VideoMediaSwitchGuard();
        const rfVideo = document.createElement('video');
        rfVideo.src = 'https://video.twimg.com/ext_tw_video/1234567890123456789/pu/vid/avc1/1280x720/clip.mp4';
        rfVideo.poster = 'https://pbs.twimg.com/ext_tw_video_thumb/1234567890123456789/pu/img/thumb.jpg';
        Object.defineProperty(rfVideo, 'duration', {configurable: true, value: 30});
        mocks.controllerInstance.restore.mockReturnValue(false);
        const rfCtrl = createVideoRuntimeAiController({
            cfg: {...config, on: true, videoTranslationEnabled: true, videoLocalModel: 'tiny', videoTranscriptionProvider: 'browser'},
            dead: () => false, isMedia: () => true, isX: () => true, isHtml: () => false,
            canRead: () => true, video: () => rfVideo,
            id: () => ({tweetId: '1234567890123456789', statusUrl: 'https://x.com/u/status/1234567890123456789', mediaId: '1234567890123456789'}),
            href: () => 'https://x.com/u/status/1234567890123456789', pageKey: () => 'x:1234567890123456789', guard: rfGuard,
            hasTracks: () => false, hasCue: () => false, hasSidecar: () => false,
            replay: vi.fn(), resolveX: vi.fn(async () => null), readX: vi.fn(async () => null),
            worklet: () => '/w.js', msgTarget: () => null, persist: vi.fn(),
            resetTrack: vi.fn(), publish: vi.fn(), onChange: vi.fn(), onUi: vi.fn(),
            send: vi.fn(async (msg: {type: string}) => {
                if (msg.type === 'fluentReadGetVideoAiSubtitleCache') return {success: true, hit: true, cues: [{startMs: 0, durationMs: 2000, text: 'Hello cached subtitle.'}]};
                if (msg.type === 'fluentReadPrepareLocalVideoModel') return {success: false, error: 'offline'};
                if (msg.type === 'fluentReadCancelLocalVideoTranscription') return Promise.reject(new Error('cancel failed'));
                return {success: true, models: []};
            }) as never,
            load: async () => ({createVideoAiCaptureToolkit}),
        });
        // Trigger default watchDownload via modelSetup.confirm() after checking missing model
        await rfCtrl.modelSetup.request(() => true);
        await rfCtrl.modelSetup.confirm();
        await flush();
        // First and second restoreCached hit ensureToolkit() lazy load (line 245) and restore()===false (line 307)
        mocks.controllerInstance.isActive.mockReturnValue(false);
        expect(await rfCtrl.restore()).toBe(false);
        expect(mocks.controllerInstance.restore).toHaveBeenCalledTimes(1);
        rfCtrl.start();
        await flush();
        expect(await rfCtrl.restore()).toBe(false);
        expect(mocks.controllerInstance.restore).toHaveBeenCalledTimes(2);
        mocks.controllerInstance.restore.mockReturnValue(true);
        rfGuard.bindAiSession(rfVideo);
        mocks.controllerInstance.isRequested.mockReturnValue(true);
        mocks.controllerInstance.getSessionId.mockReturnValue(1);
        const rfOpts = mocks.controllerOptions!;
        (rfOpts.onSessionStart as (id: number) => void)(1);
        (rfOpts.onProgress as (p: {phase: string; progress: number; captureMode?: string}) => void)({phase: 'transcribing', progress: 0.5, captureMode: 'playback'});
        await (rfOpts.onTranscriptionComplete as (cues: unknown[], id: number) => Promise<void>)([{startMs: 0, durationMs: 500, text: 'pb'}], 1);
        (rfOpts.onInvalidate as (r: string, id: number) => void)('cancel', 1);
        mocks.controllerInstance.destroy.mockImplementationOnce(() => {
            // 模拟销毁重入：aiRequests 已 dispose，但 toolkit 仍未置空，命中 prepareAiTranscription 的 identity 空值守卫。
            (rfOpts.onSessionStart as (id: number) => void)(1);
        });
        rfCtrl.destroy();
        rfGuard.bindAiSession(rfVideo);
        (rfOpts.onSessionStart as (id: number) => void)(1);
        mg.clearAiSession();
        onErrSaved(new Error('ignored because cleared'));
        (o.onProgress as (p: {phase: string; progress: number}) => void)({phase: 'capturing', progress: 0.5});
        (o.onInvalidate as (r: string, id: number) => void)('nope', 999);
        (o.onSessionStart as (id: number) => void)(999);
        expect(await (o.transcribe as (c: {sessionId: number; pcm: Float32Array}) => Promise<unknown>)({sessionId: 999, pcm: new Float32Array(4)})).toEqual({skipped: true});
        dead = true;
        rc.start();
        rc.destroy();

        // runtimeTranslationPipeline: remaining edge branches (empty source on adjusted timeline, media seek/abort, stale youtubeSelection, human key reset, compact YouTube, destroy mid-loop)
        vi.useFakeTimers();
        try {
            const p = document.createElement('div');
            p.className = 'html5-video-player';
            const c = document.createElement('div');
            c.className = 'ytp-caption-window-container';
            c.textContent = 'Word';
            p.appendChild(c);
            document.body.appendChild(p);
            const vid = document.createElement('video');
            Object.defineProperty(vid, 'seeking', {configurable: true, writable: true, value: false});
            let adjusted = true;
            let cues: Array<{startMs: number; durationMs: number; text: string}> = [{startMs: 0, durationMs: 2000, text: 'Word'}];
            let adjCue: {startMs: number; durationMs: number; text: string} | null = cues[0];
            let deadPipe = false;
            const pipe = createRuntimeTranslationPipeline({
                doc: document, cfg: {...config, on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: 'original-only', videoPreferHumanSubtitles: false, to: 'zh-CN'},
                dead: () => deadPipe, isYt: () => true, isMedia: () => false,
                canTx: () => false, hide: () => false, video: () => vid,
                player: () => p, epoch: () => 0, trackVer: () => 0,
                cues: () => cues, offset: () => 500, now: () => 500,
                adj: () => adjusted, adjCue: () => adjCue, mapCue: x => x,
                readText: el => el?.textContent || '', syncX: () => null,
                human: () => '', tx: async () => '词',
                tr: {peek: () => undefined, hasFailure: () => false, cancelPending: vi.fn()},
                reading: {enabled: () => true, state: {status: 'idle'}, clear: vi.fn(), renderCaption: vi.fn()},
                coarse: () => true, clock: vi.fn(), unobs: vi.fn(), ui: vi.fn(),
            });
            c.textContent = '';
            pipe.update();
            c.textContent = 'Word';
            pipe.update();
            adjusted = false;
            cues = [];
            adjCue = null;
            pipe.update();
            deadPipe = true;
            pipe.update();
            pipe.destroy();
            p.remove();

            // Cover remaining runtimeTranslationPipeline async-race & fallback branches
            const rp = document.createElement('div');
            rp.className = 'html5-video-player';
            const rc = document.createElement('div');
            rc.className = 'ytp-caption-window-container';
            rc.textContent = 'Hello world';
            rp.appendChild(rc);
            document.body.appendChild(rp);
            const rvid = document.createElement('video');
            Object.defineProperty(rvid, 'seeking', {configurable: true, writable: true, value: false});
            let rPlayer: HTMLElement | null = rp;
            let rHide = true;
            let rResolve!: (v: string) => void;
            let rReject!: (e: Error) => void;
            let rCues: Array<{startMs: number; durationMs: number; text: string}> = [];
            let rMedia = true;
            let rPeek: string | undefined;
            let rMode: 'bilingual' | 'translation-only' = 'bilingual';
            const rPipe = createRuntimeTranslationPipeline({
                doc: document,
                get cfg() { return {...config, on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: rMode, videoPreferHumanSubtitles: false, to: 'zh-CN'}; },
                dead: () => false, isYt: () => false, isMedia: () => rMedia,
                canTx: () => true, hide: () => rHide, video: () => rvid,
                player: () => rPlayer, epoch: () => 0, trackVer: () => 0,
                cues: () => rCues, offset: () => 0, now: () => 500,
                adj: () => false, adjCue: () => null, mapCue: x => x,
                readText: el => el?.textContent || '', syncX: () => rc,
                human: () => '',
                tx: () => new Promise<string>((res, rej) => { rResolve = res; rReject = rej; }),
                tr: {peek: () => rPeek, hasFailure: () => false, cancelPending: vi.fn()},
                reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption: vi.fn()},
                coarse: () => false, clock: vi.fn(), unobs: vi.fn(), ui: vi.fn(),
            });
            rPipe.update(); // shouldHideSubtitles()===true
            rHide = false;
            rPipe.update(); // starts translation loop (pending)
            rPipe.clearSrc();
            rResolve('stale-ignored'); // hits line 268 nextSource !== lastSource
            await vi.advanceTimersByTimeAsync(10);
            rc.textContent = 'Hello world again';
            rPipe.update();
            rPlayer = null;
            rResolve('你好世界'); // renderSynchronizedXCaption with null player
            await vi.advanceTimersByTimeAsync(10);
            rPlayer = rp;
            rc.textContent = 'Next line';
            rPipe.update();
            rc.remove();
            rResolve('下一行'); // currentContainer missing
            await vi.advanceTimersByTimeAsync(10);
            rp.appendChild(rc);
            rMedia = false;
            rc.textContent = 'Non-media';
            rPipe.update();
            await vi.advanceTimersByTimeAsync(500);
            rResolve('Non-media'); // shown === '' in loop
            await vi.advanceTimersByTimeAsync(10);
            rPeek = '已缓存';
            rMedia = true;
            rc.textContent = 'Cached X';
            rPipe.update(); // commitStableCaption cached branch for X
            rPeek = undefined;
            rCues = [{startMs: 0, durationMs: 2000, text: 'Prog A'}];
            rc.textContent = 'Prog A';
            rMedia = false;
            rPipe.update(); // non-media progressive cue
            rMode = 'bilingual';
            rResolve('   '); // empty trimmed translation
            await vi.advanceTimersByTimeAsync(10);
            rc.textContent = 'Prog B';
            rCues = [{startMs: 0, durationMs: 2000, text: 'Prog B'}];
            rPipe.update();
            Object.defineProperty(rvid, 'seeking', {configurable: true, value: true});
            rResolve('进度B'); // seeking guard
            await vi.advanceTimersByTimeAsync(10);
            Object.defineProperty(rvid, 'seeking', {configurable: true, value: false});
            rc.textContent = 'Prog C';
            rCues = [{startMs: 0, durationMs: 2000, text: 'Prog C'}];
            rPipe.update();
            rReject(new Error('prog rejected'));
            await vi.advanceTimersByTimeAsync(10);
            rPipe.destroy();
            rp.remove();
        } finally {
            vi.useRealTimers();
        }
        warn.mockRestore();
    });

    it('closes final uncovered branches in runtimeTranslationPipeline', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.useFakeTimers();
        try {
            const baseConfig = new Config();
            baseConfig.on = true;
            baseConfig.videoTranslationEnabled = true;
            baseConfig.videoSubtitleVisible = true;
            baseConfig.videoSubtitleDisplayMode = 'bilingual';
            baseConfig.videoPreferHumanSubtitles = false;
            baseConfig.to = 'zh-CN';

            const player = document.createElement('div');
            player.className = 'html5-video-player ytp-live';
            const container = document.createElement('div');
            container.className = 'ytp-caption-window-container';
            container.textContent = 'Hello';
            player.appendChild(container);
            document.body.appendChild(player);
            const video = document.createElement('video');
            Object.defineProperty(video, 'seeking', {configurable: true, writable: true, value: false});
            Object.defineProperty(video, 'duration', {configurable: true, writable: true, value: Infinity});

            let mediaPage = false;
            let ytPage = false;
            let activePlayer: HTMLElement | null = player;
            let mediaEpoch = 0;
            let adjusted = false;
            let cues: Array<{startMs: number; durationMs: number; text: string}> = [];
            let peekVal: string | undefined;
            let canTranslate = true;
            let readCalls = 0;
            let flipReadOnSecond = false;
            let detachOverlayOnDone = false;
            let resolveTx: ((v: string) => void) | undefined;
            let rejectTx: ((e: Error) => void) | undefined;

            const pipe = createRuntimeTranslationPipeline({
                doc: document,
                cfg: baseConfig,
                dead: () => false,
                isYt: () => ytPage,
                isMedia: () => mediaPage,
                canTx: () => canTranslate,
                hide: () => false,
                video: () => video,
                player: () => activePlayer,
                epoch: () => mediaEpoch,
                trackVer: () => 0,
                cues: () => cues,
                offset: () => 0,
                now: () => 500,
                adj: () => adjusted,
                adjCue: () => null,
                mapCue: x => x,
                readText: el => {
                    readCalls += 1;
                    if (detachOverlayOnDone && el?.textContent === 'Done!') {
                        player.querySelector('#fluent-read-video-subtitle')?.remove();
                    }
                    if (flipReadOnSecond && readCalls === 2) return 'mutated';
                    return el?.textContent || '';
                },
                syncX: () => container,
                human: () => '',
                tx: () => new Promise<string>((res, rej) => { resolveTx = res; rejectTx = rej; }),
                tr: {peek: () => peekVal, hasFailure: () => false, cancelPending: vi.fn()},
                reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption: vi.fn()},
                coarse: () => false,
                clock: vi.fn(),
                unobs: vi.fn(),
                ui: vi.fn(),
            });

            // resolvePlayer returns null on non-YouTube
            activePlayer = null;
            pipe.update();
            activePlayer = player;

            // translation-only visibleTranslation returning source when translation equals source
            baseConfig.videoSubtitleDisplayMode = 'translation-only';
            peekVal = 'Hello';
            pipe.update();
            baseConfig.videoSubtitleDisplayMode = 'bilingual';
            peekVal = undefined;

            // media page: target-language source fallback in renderSynchronizedXCaption + reject error render (present & removed) + stale epoch reject
            mediaPage = true;
            container.id = VIDEO_AI_CAPTION_CONTAINER_ID;
            container.textContent = '你好世界';
            pipe.update();
            rejectTx?.(new Error('media tx err'));
            await vi.advanceTimersByTimeAsync(10);
            container.textContent = 'Removed before reject';
            pipe.update();
            container.remove();
            rejectTx?.(new Error('media tx err removed'));
            await vi.advanceTimersByTimeAsync(10);
            player.appendChild(container);
            container.textContent = 'Hello again';
            pipe.update();
            mediaEpoch += 1;
            rejectTx?.(new Error('stale epoch tx err'));
            await vi.advanceTimersByTimeAsync(10);

            // media page: non-string resolved translation + null player in renderSynchronizedXCaption
            container.textContent = 'Loop line';
            pipe.update();
            activePlayer = null;
            resolveTx?.(undefined as never);
            await vi.advanceTimersByTimeAsync(10);
            activePlayer = player;

            // switch to YouTube origin so findCaptionContainer resolves .ytp-caption-window-container
            Object.defineProperty(window, 'location', {configurable: true, value: new URL('https://www.youtube.com/watch?v=1')});
            container.id = '';

            // resolvePlayer falls back to findVideoPlayer() on YouTube when getPlayer() returns null
            ytPage = true;
            mediaPage = false;
            activePlayer = null;
            container.textContent = 'Fallback player line';
            pipe.update();
            await vi.advanceTimersByTimeAsync(1000);
            resolveTx?.('回退播放器');
            await vi.advanceTimersByTimeAsync(10);
            activePlayer = player;

            // commitStableCaption early return when caption changes mid-call
            mediaPage = false;
            ytPage = false;
            readCalls = 0;
            flipReadOnSecond = true;
            container.textContent = 'Flip line';
            peekVal = '翻转';
            pipe.update();
            flipReadOnSecond = false;
            peekVal = undefined;

            // non-media loop with empty visible translation hits `if (!shown) continue;`
            container.textContent = 'Same loop';
            pipe.update();
            await vi.advanceTimersByTimeAsync(1000);
            resolveTx?.('Same loop');
            await vi.advanceTimersByTimeAsync(10);

            // progressive cue: exact text match hits revealVideoSubtitleTranslation branch (normalizedCaptionActive=false)
            pipe.reset();
            cues = [{startMs: 0, durationMs: 2000, text: 'Exact cue'}];
            container.textContent = 'Exact cue';
            pipe.update();
            resolveTx?.('精确字幕');
            await vi.advanceTimersByTimeAsync(10);

            // progressive cue: non-string response, seeking guard, and non-media normalized render
            cues = [{startMs: 0, durationMs: 2000, text: 'Full cue text'}];
            container.textContent = 'Full cue';
            pipe.update();
            resolveTx?.(undefined as never);
            await vi.advanceTimersByTimeAsync(10);
            cues = [{startMs: 0, durationMs: 2000, text: 'Second cue text'}];
            container.textContent = 'Second cue';
            pipe.update();
            Object.defineProperty(video, 'seeking', {configurable: true, value: true});
            resolveTx?.('第二句');
            await vi.advanceTimersByTimeAsync(10);
            Object.defineProperty(video, 'seeking', {configurable: true, value: false});
            canTranslate = true;
            cues = [{startMs: 0, durationMs: 2000, text: 'Third cue text'}];
            container.textContent = 'Third cue';
            pipe.update();
            resolveTx?.('第三句');
            await vi.advanceTimersByTimeAsync(10);

            // YouTube live: stableCaptionSource truthy reuse, delayMs === 0 on sentence punctuation, timer epoch change, container removed, detached overlay fallback
            cues = [];
            ytPage = true;
            container.textContent = 'hello world';
            pipe.update();
            container.textContent = 'hello world friend';
            pipe.update();
            mediaEpoch += 1;
            await vi.advanceTimersByTimeAsync(1000);
            container.textContent = 'one two';
            pipe.update();
            container.remove();
            await vi.advanceTimersByTimeAsync(1000);
            player.appendChild(container);
            container.textContent = 'two three';
            pipe.update();
            const oldOverlay = player.querySelector('#fluent-read-video-subtitle');
            oldOverlay?.remove();
            await vi.advanceTimersByTimeAsync(1000);
            // source === lastSource before translation resolves hits false arm of lastTranslatedSource === source
            pipe.update();
            resolveTx?.('二三');
            await vi.advanceTimersByTimeAsync(10);
            // live immediate flush (delayMs === 0) with detached overlay & then changed container text
            container.textContent = 'Done!';
            detachOverlayOnDone = true;
            pipe.update();
            detachOverlayOnDone = false;
            resolveTx?.('完成！');
            await vi.advanceTimersByTimeAsync(10);
            // source === lastSource with translated text already matching
            pipe.update();
            readCalls = 0;
            flipReadOnSecond = true;
            container.textContent = 'Skip flush!';
            pipe.update();
            flipReadOnSecond = false;

            // original-only empty source with adjusted timeline, adjusted non-empty cue, & YouTube cue missing
            baseConfig.videoSubtitleDisplayMode = 'original-only';
            adjusted = true;
            container.textContent = '';
            pipe.update();
            container.textContent = 'Adjusted line';
            pipe.update();
            adjusted = false;
            cues = [];
            container.textContent = 'Unmatched cue';
            pipe.update();

            pipe.destroy();
            player.remove();
        } finally {
            vi.useRealTimers();
        }
        warn.mockRestore();
    });

    it('surfaces real prepare failure or friendly retry hint instead of raw generation 已取消 (issue #1731)', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const video = document.createElement('video');
        const guard = new VideoMediaSwitchGuard();
        guard.bindAiSession(video);
        let prepareHandler: () => Promise<unknown> = async () => ({success: false, error: 'Model cache unavailable'});
        const send = vi.fn(async (msg: {type: string}) => {
            if (msg.type === 'fluentReadPrepareLocalVideoModel') return prepareHandler();
            return {success: true};
        });
        const cfg = new Config();
        Object.assign(cfg, {on: true, videoTranslationEnabled: true, videoLocalModel: 'tiny', videoTranscriptionProvider: 'browser'});
        const ctrl = createVideoRuntimeAiController({
            cfg,
            dead: () => false, isMedia: () => true, isX: () => true, isHtml: () => false,
            canRead: () => true, video: () => video,
            id: () => ({tweetId: '2135813918438363433', statusUrl: 'https://x.com/SAeNcSA/status/2135813918438363433', mediaId: '999'}),
            href: () => 'https://x.com/SAeNcSA/status/2135813918438363433', pageKey: () => 'x:2135813918438363433', guard,
            hasTracks: () => false, hasCue: () => false, hasSidecar: () => false,
            replay: vi.fn(), resolveX: vi.fn(async () => null), readX: vi.fn(async () => null),
            worklet: () => '/w.js', msgTarget: () => null, persist: vi.fn(),
            resetTrack: vi.fn(), publish: vi.fn(), onChange: vi.fn(), onUi: vi.fn(),
            send: send as never,
            load: async () => ({createVideoAiCaptureToolkit}),
        });
        mocks.controllerInstance.isRequested.mockReturnValue(true);
        mocks.controllerInstance.getSessionId.mockReturnValue(7);
        ctrl.start();
        await flush();
        const opts = mocks.controllerOptions!;
        (opts.onSessionStart as (id: number) => void)(7);
        await flush();
        (opts.onError as (error: Error) => void)(new Error('本地视频 AI 字幕 generation 已取消'));
        expect(ctrl.menu().error).toBe('Model cache unavailable');

        // Empty prepare error falls back to default message
        guard.bindAiSession(video);
        prepareHandler = async () => ({success: false, error: '   '});
        (opts.onSessionStart as (id: number) => void)(7);
        await flush();
        (opts.onError as (error: Error) => void)(new Error('本地视频 AI 字幕 generation 已取消'));
        expect(ctrl.menu().error).toBe('本地 AI 模型准备失败，请重试');

        // Bare generation 已取消 without prepare error falls back to friendly message
        guard.bindAiSession(video);
        (opts.onError as (error: Error) => void)(new Error('本地视频 AI 字幕 generation 已取消'));
        expect(ctrl.menu().error).toBe('字幕生成已中断，请重试');

        // Rejected prepare promise also captures real message and fallback for non-Error
        guard.bindAiSession(video);
        prepareHandler = async () => { throw new Error('Offscreen crashed'); };
        (opts.onSessionStart as (id: number) => void)(7);
        await flush();
        (opts.onError as (error: Error) => void)(new Error('本地视频 AI 字幕 generation 已取消'));
        expect(ctrl.menu().error).toBe('Offscreen crashed');

        guard.bindAiSession(video);
        prepareHandler = async () => { throw 'raw-reject'; };
        (opts.onSessionStart as (id: number) => void)(7);
        await flush();
        (opts.onError as (error: Error) => void)(new Error('本地视频 AI 字幕 generation 已取消'));
        expect(ctrl.menu().error).toBe('本地 AI 模型准备失败，请重试');
        ctrl.destroy();
        warn.mockRestore();
    });

    it('skips non-speech tags cleanly in commitStableCaption without requesting translation', async () => {
        const player = document.createElement('div');
        player.className = 'html5-video-player';
        const container = document.createElement('div');
        container.className = 'ytp-caption-window-container';
        container.textContent = '[Music]';
        player.appendChild(container);
        document.body.appendChild(player);
        const cfg = new Config();
        Object.assign(cfg, {on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: 'bilingual', videoSkipNonSpeechTags: true});
        const tx = vi.fn(async () => 'should not be called');
        const pipe = createRuntimeTranslationPipeline({
            doc: document, cfg, dead: () => false, isYt: () => false, isMedia: () => true,
            canTx: () => true, hide: () => false, video: () => null, player: () => player,
            epoch: () => 0, trackVer: () => 0, cues: () => [], offset: () => 0, now: () => 0,
            adj: () => false, adjCue: () => null, mapCue: c => c,
            readText: el => el?.textContent || '', syncX: () => container, human: () => '',
            tx, tr: {peek: () => undefined, hasFailure: () => false, cancelPending: vi.fn()},
            reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption: vi.fn()},
            coarse: () => false, clock: vi.fn(), unobs: vi.fn(), ui: vi.fn(),
        });
        pipe.update(container);
        expect(tx).not.toHaveBeenCalled();
        pipe.destroy();
        player.remove();
    });

    it('skips non-speech progressive cue when videoSkipNonSpeechTags is enabled and translates when disabled', async () => {
        const player = document.createElement('div');
        player.className = 'html5-video-player';
        const container = document.createElement('div');
        container.className = 'ytp-caption-window-container';
        container.textContent = '[Music]';
        player.appendChild(container);
        document.body.appendChild(player);
        const cfg = new Config();
        Object.assign(cfg, {on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, videoSubtitleDisplayMode: 'bilingual', videoSkipNonSpeechTags: true});
        const tx = vi.fn(async () => '音乐');
        const musicCue = {startMs: 0, durationMs: 2000, text: '[Music]'};
        const pipe = createRuntimeTranslationPipeline({
            doc: document, cfg, dead: () => false, isYt: () => true, isMedia: () => false,
            canTx: () => true, hide: () => false, video: () => null, player: () => player,
            epoch: () => 0, trackVer: () => 0, cues: () => [musicCue], offset: () => 0, now: () => 500,
            adj: () => false, adjCue: () => null, mapCue: c => c,
            readText: el => el?.textContent || '', syncX: () => null, human: () => '',
            tx, tr: {peek: () => undefined, hasFailure: () => false, cancelPending: vi.fn()},
            reading: {enabled: () => false, state: {status: 'idle'}, clear: vi.fn(), renderCaption: vi.fn()},
            coarse: () => false, clock: vi.fn(), unobs: vi.fn(), ui: vi.fn(),
        });
        pipe.update(container);
        expect(tx).not.toHaveBeenCalled();

        cfg.videoSkipNonSpeechTags = false;
        pipe.reset();
        pipe.update(container);
        expect(tx).toHaveBeenCalledWith('[Music]', false, musicCue);
        await flush();
        pipe.destroy();
        player.remove();
    });
});
