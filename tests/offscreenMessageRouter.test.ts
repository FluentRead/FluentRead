import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {translationSnapshot} from './helpers/localInferenceFixtures';
import type {OffscreenRequestMap} from '@/src/core/messaging/offscreen';
import type {LocalTtsAudio} from '@/src/features/local-tts/protocol';
import type {ExtensionPageMessageTarget} from '@/src/platform/offscreen/extensionPageMessaging';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {createOffscreenMessageListener} from '@/src/app/offscreen/messageRouter';
import {LOCAL_TRANSLATION_MODEL_IDS} from '@/src/core/config/localTranslation';
import {
    OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE,
    OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE,
    OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE,
} from '@/src/platform/offscreen/client';
import {createChromePreparationRequiredError} from '@/src/app/offscreen/translation';
import {
    OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE,
    OFFSCREEN_READY_MESSAGE_TYPE,
} from '@/src/platform/offscreen/client';
import {translateImageTextsInExtension} from '@/src/features/image-translation/runtime/offscreen/offscreenRuntime';

const mocks = {
    downloadOcrLanguages: vi.fn(async () => undefined),
    play: vi.fn(async () => undefined),
    fetchImage: vi.fn(async () => 'data:image/png;base64,remote'),
    stop: vi.fn(() => true),
    seek: vi.fn(() => true),
    translate: vi.fn(async () => '译文'),
    translateArea: vi.fn(async () => ({image: 'area', lines: []})),
    cropArea: vi.fn(async () => ({image: 'crop', lines: []})),
    translateImage: vi.fn(async () => ({image: 'translated', lines: []})),
};

const listener = createOffscreenMessageListener({
    translate: mocks.translate,
    ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
    fetchImage: mocks.fetchImage,
    translateImage: mocks.translateImage,
    translateArea: mocks.translateArea,
    cropArea: mocks.cropArea,
    downloadOcrLanguages: mocks.downloadOcrLanguages,
});

async function dispatch(message: unknown, handler = listener): Promise<{handled: boolean; response?: unknown}> {
    let resolveResponse!: (response: unknown) => void;
    const response = new Promise<unknown>((resolve) => { resolveResponse = resolve; });
    const routedMessage = message && typeof message === 'object' && !Array.isArray(message)
        && !Object.hasOwn(message, 'target')
        ? {...message, target: 'offscreen'}
        : message;
    const handled = handler(routedMessage, {}, resolveResponse);
    return handled ? {handled, response: await response} : {handled};
}

async function reservePlay(play: Record<string, unknown>) {
    const snapshot = await dispatch({type: 'READ_SELECTION_TTS_REVISION'});
    const revision = (snapshot.response as {revision: string}).revision;
    const reservation = await dispatch({...play, type: 'RESERVE_SELECTION_TTS', expectedRevision: revision});
    return {...play, playbackToken: (reservation.response as {playbackToken: string}).playbackToken};
}

describe('Offscreen 消息静态路由', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.play.mockResolvedValue(undefined);
        mocks.stop.mockReturnValue(true);
        mocks.translate.mockResolvedValue('译文');
        mocks.fetchImage.mockResolvedValue('data:image/png;base64,remote');
        mocks.translateImage.mockResolvedValue({image: 'translated', lines: []});
        mocks.translateArea.mockResolvedValue({image: 'area', lines: []});
        mocks.cropArea.mockResolvedValue({image: 'crop', lines: []});
        mocks.downloadOcrLanguages.mockResolvedValue(undefined);
    });

    it('将本地 TTS 的 ArrayBuffer 编码为 runtime 可传输的 Base64', async () => {
        const localTts = createOffscreenMessageListener({
            ...mocks,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            localTts: {
                synthesize: vi.fn(async () => ({
                    audio: new Uint8Array([82, 73, 70, 70]).buffer,
                    contentType: 'audio/wav' as const,
                    voice: 'zf_001',
                    backend: 'wasm' as const,
                })),
                prepare: vi.fn(async () => ({warm: false})),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
        });

        await expect(dispatch({
            type: 'LOCAL_TTS_SYNTHESIZE',
            requestId: 'tts-binary-1',
            text: '你好',
            language: 'zh-CN',
            voice: 'zf_001',
        }, localTts)).resolves.toEqual({
            handled: true,
            response: {
                success: true,
                audioBase64: 'UklGRg==',
                contentType: 'audio/wav' as const,
                voice: 'zf_001',
                backend: 'wasm' as const,
                requestId: 'tts-binary-1',
            },
        });
    });

    it('null、数组、无 type 与未知消息保持未处理', async () => {
        await expect(dispatch(null)).resolves.toEqual({handled: false});
        await expect(dispatch([])).resolves.toEqual({handled: false});
        await expect(dispatch({type: 1})).resolves.toEqual({handled: false});
        await expect(dispatch({type: 'UNKNOWN'})).resolves.toEqual({handled: false});
    });

    it('在业务消息前确认 Offscreen 接收端已经完成监听注册', async () => {
        await expect(dispatch({type: OFFSCREEN_READY_MESSAGE_TYPE}))
            .resolves.toEqual({handled: true, response: {success: true, ready: true}});
        expect(Object.values(mocks).every(mock => mock.mock.calls.length === 0)).toBe(true);
    });

    it('区域裁剪依赖缺失时返回明确不可用响应', async () => {
        const withoutCrop = createOffscreenMessageListener({
            ...mocks, cropArea: undefined, ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
        });
        await expect(dispatch({type: 'FLUENT_READ_AREA_CROP_OFFSCREEN', image: 'data:image/png,x', selection: {
            left: 0, top: 0, width: 10, height: 10, viewportWidth: 20, viewportHeight: 20,
        }}, withoutCrop)).resolves.toEqual({handled: true, response: {success: false, error: '区域裁剪不可用'}});
    });

    it('TTS 只接收 offscreen target，并统一返回成功或错误', async () => {
        await expect(dispatch({type: 'PLAY_SELECTION_TTS', target: 'page'})).resolves.toEqual({handled: false});
        await expect(dispatch({type: 'STOP_SELECTION_TTS', target: 'page'})).resolves.toEqual({handled: false});
        let play = {
            type: 'PLAY_SELECTION_TTS',
            target: 'offscreen',
            sourceUrl: 'x',
            tabId: 0,
            clientRequestId: 'client-1',
        };
        const admittedPlay = await reservePlay(play);
        await expect(dispatch(admittedPlay)).resolves.toEqual({handled: true, response: {success: true}});
        expect(mocks.play).toHaveBeenCalledWith(admittedPlay);
        const stop = {type: 'STOP_SELECTION_TTS', target: 'offscreen', tabId: 0, clientRequestId: 'client-1'};
        await expect(dispatch(stop))
            .resolves.toEqual({handled: true, response: {success: true}});
        expect(mocks.stop).toHaveBeenCalledWith(stop);

        const seek={type:'SEEK_SELECTION_TTS',target:'offscreen',tabId:0,clientRequestId:'client-1',offsetSeconds:5};
        await expect(dispatch(seek)).resolves.toEqual({handled:true,response:{success:true,seeked:true}});
        expect(mocks.seek).toHaveBeenCalledWith(seek);
        mocks.seek.mockReturnValueOnce(false);
        await expect(dispatch(seek)).resolves.toEqual({handled:true,response:{success:true,seeked:false}});

        mocks.play.mockRejectedValueOnce(new Error('play failed'));
        await expect(dispatch(await reservePlay(play))).resolves.toEqual({handled: true, response: {success: false, error: 'play failed'}});
        mocks.stop.mockImplementationOnce(() => { throw 'bad id'; });
        await expect(dispatch({type: 'STOP_SELECTION_TTS', target: 'offscreen', tabId: 0, clientRequestId: 'bad'}))
            .resolves.toEqual({handled: true, response: {success: false, error: 'bad id'}});
    });

    it('forwards generated text and timing metadata to playback without conflating synthesis and playback request IDs', async () => {
        const timings = [{startChar: 0, endChar: 5, startTime: 0, endTime: 2}];
        const play = {type: 'PLAY_SELECTION_TTS', target: 'offscreen', audioBase64: 'UklGRg==', contentType: 'audio/wav' as const,
            text: 'Hello', timings, tabId: 0, clientRequestId: 'playback-client'};
        const admittedPlay = await reservePlay(play);
        await expect(dispatch(admittedPlay)).resolves.toEqual({handled: true, response: {success: true}});
        expect(mocks.play).toHaveBeenCalledWith(admittedPlay);
        expect(mocks.stop).not.toHaveBeenCalled();
        const google = {type: 'PLAY_SELECTION_TTS', target: 'offscreen', sourceUrl: 'https://audio',
            text: 'Hello', tabId: 2, clientRequestId: 'google-client'};
        const admittedGoogle = await reservePlay(google);
        await dispatch(admittedGoogle);
        expect(mocks.play).toHaveBeenLastCalledWith(admittedGoogle);
    });

    it('共享模型迁移明确处理未启用、缺失能力、成功和文件失败', async () => {
        const request = {type: 'VIDEO_AI_SHARE_MODEL', model: 'tiny'};
        expect((await dispatch(request)).response).toMatchObject({success: false});
        const videoAi = {transcribe: vi.fn(), prepare: vi.fn(), cancel: vi.fn(), shareModel: vi.fn(async () => undefined)};
        const handler = createOffscreenMessageListener({...mocks, ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek}, videoAi});
        expect((await dispatch(request, handler)).response).toEqual({success: true});
        expect(videoAi.shareModel).toHaveBeenCalledWith({type: 'VIDEO_AI_SHARE_MODEL', target: 'offscreen', model: 'tiny'});
        videoAi.shareModel.mockRejectedValueOnce(new Error('disk disconnected'));
        expect((await dispatch(request, handler)).response).toEqual({success: false, error: 'disk disconnected'});
        const withoutShare = createOffscreenMessageListener({...mocks, ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek}, videoAi: {...videoAi, shareModel: undefined}});
        expect((await dispatch(request, withoutShare)).response).toEqual({success: false, error: '共享模型迁移不可用'});
    });
    it('视频 AI 接收端复用消息通道，并隔离未启用、失败与非法结果', async () => {
        for (const type of ['VIDEO_AI_TRANSCRIBE', 'VIDEO_AI_PREPARE']) {
            expect((await dispatch({type})).response).toMatchObject({success: false});
        }
        expect((await dispatch({type: 'VIDEO_AI_CANCEL'})).response).toEqual({success: true});
        const videoAi = {transcribe: vi.fn().mockResolvedValue({text: 'spoken'}), prepare: vi.fn().mockResolvedValue({model: 'tiny'}), cancel: vi.fn().mockResolvedValue(undefined)};
        const handler = createOffscreenMessageListener({...mocks, ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek}, videoAi});
        expect((await dispatch({type: 'VIDEO_AI_TRANSCRIBE', streamId: 'video-1', audioPcm16Base64: 'AAAA'}, handler)).response).toEqual({success: true, text: 'spoken'});
        expect(videoAi.transcribe).toHaveBeenCalledWith({type: 'VIDEO_AI_TRANSCRIBE', target: 'offscreen', streamId: 'video-1', audioPcm16Base64: 'AAAA'});
        expect((await dispatch({type: 'VIDEO_AI_PREPARE'}, handler)).response).toEqual({success: true, model: 'tiny'});
    expect((await dispatch({type: 'VIDEO_AI_CANCEL', streamId: 'video-1'}, handler)).response).toEqual({success: true});
    expect(videoAi.cancel).toHaveBeenCalledWith('video-1', 'cancel');
    expect((await dispatch({type: 'VIDEO_AI_CANCEL', streamId: 'video-1', reason: 'complete'}, handler)).response).toEqual({success: true});
    expect(videoAi.cancel).toHaveBeenCalledWith('video-1', 'complete');
        expect((await dispatch({type: 'VIDEO_AI_CANCEL'}, handler)).response).toMatchObject({success: false});
        videoAi.transcribe.mockResolvedValueOnce(null);
        expect((await dispatch({type: 'VIDEO_AI_TRANSCRIBE', audioPcm16Base64: 'AAAA'}, handler)).response).toMatchObject({success: false});
        videoAi.prepare.mockRejectedValueOnce(new Error('model offline'));
        expect((await dispatch({type: 'VIDEO_AI_PREPARE'}, handler)).response).toEqual({success: false, error: 'model offline'});
    });

    it('Chrome translate 只接受合法 requestId，并把内部 AbortSignal 传给执行器', async () => {
        const data = {text: 'hello', from: 'en', to: 'ja'};
        await expect(dispatch({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'chrome-1', data}))
            .resolves.toEqual({
                handled: true,
                response: {success: true, result: '译文', requestId: 'chrome-1'},
            });
        expect(mocks.translate).toHaveBeenCalledWith(data, expect.any(AbortSignal));
        mocks.translate.mockRejectedValueOnce('translator failed');
        await expect(dispatch({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'chrome-2', data}))
            .resolves.toEqual({
                handled: true,
                response: {success: false, requestId: 'chrome-2', error: 'translator failed'},
            });

        for (const requestId of [undefined, 1, '', 'bad request', 'x'.repeat(129)]) {
            expect((await dispatch({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId, data})).response)
                .toMatchObject({success: false});
        }
    });

    it('结构化返回待准备语言对和环境不可用错误', async () => {
        const preparation = createChromePreparationRequiredError('en', 'zh');
        mocks.translate.mockRejectedValueOnce(preparation);
        await expect(dispatch({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'prep-1', data: {}}))
            .resolves.toMatchObject({response: {
                success: false,
                errorCode: 'preparation-required',
                errorName: 'ChromePreparationRequiredError',
                sourceLanguage: 'en',
                targetLanguage: 'zh',
            }});
        const unavailable = new Error('device policy');
        unavailable.name = 'ChromeModelUnavailableError';
        mocks.translate.mockRejectedValueOnce(unavailable);
        await expect(dispatch({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'model-1', data: {}}))
            .resolves.toMatchObject({response: {success: false, errorCode: 'model-unavailable', errorName: 'ChromeModelUnavailableError'}});
        mocks.translate.mockRejectedValueOnce(Object.assign(new Error('API unavailable'), {name: 'BrowserTranslationApiUnavailableError'}));
        await expect(dispatch({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'api-1', data: {}}))
            .resolves.toMatchObject({response: {success: false, errorCode: 'api-unavailable', errorName: 'BrowserTranslationApiUnavailableError'}});
    });

    it('取消 active Chrome 翻译会立即响应一次，迟到结果不会再次提交', async () => {
        let resolveTranslation!: (value: string) => void;
        mocks.translate.mockImplementationOnce(() => new Promise<string>((resolve) => {
            resolveTranslation = resolve;
        }));
        const originalResponses = vi.fn();
        expect(listener({
            type: 'CHROME_TRANSLATE_OFFSCREEN',
            target: 'offscreen',
            requestId: 'chrome-pending',
            data: {text: 'hello', from: 'en', to: 'ja'},
        }, {}, originalResponses)).toBe(true);
        await vi.waitFor(() => expect(mocks.translate).toHaveBeenCalledOnce());
        const signal = (mocks.translate.mock.calls as unknown[][])[0]?.[1] as AbortSignal;

        await expect(dispatch({
            type: 'CANCEL_CHROME_TRANSLATE_OFFSCREEN',
            requestId: 'chrome-pending',
        })).resolves.toEqual({
            handled: true,
            response: {success: true, cancelled: true, requestId: 'chrome-pending'},
        });
        expect(signal.aborted).toBe(true);
        expect(originalResponses).toHaveBeenCalledOnce();
        expect(originalResponses).toHaveBeenCalledWith(expect.objectContaining({
            success: false,
            cancelled: true,
            requestId: 'chrome-pending',
        }));

        resolveTranslation('迟到译文');
        await Promise.resolve();
        await Promise.resolve();
        expect(originalResponses).toHaveBeenCalledOnce();

        await expect(dispatch({
            type: 'CANCEL_CHROME_TRANSLATE_OFFSCREEN', requestId: 'chrome-pending',
        })).resolves.toEqual({
            handled: true,
            response: {success: true, cancelled: false, requestId: 'chrome-pending'},
        });
        expect((await dispatch({
            type: 'CANCEL_CHROME_TRANSLATE_OFFSCREEN', requestId: 'bad request',
        })).response).toMatchObject({success: false});
    });

    it('拒绝重复 active requestId 和非字符串 Chrome 翻译结果', async () => {
        let resolveTranslation!: (value: string) => void;
        mocks.translate.mockImplementationOnce(() => new Promise<string>((resolve) => {
            resolveTranslation = resolve;
        }));
        const firstResponse = vi.fn();
        const message = {
            type: 'CHROME_TRANSLATE_OFFSCREEN', target: 'offscreen', requestId: 'duplicate-1', data: {},
        };
        expect(listener(message, {}, firstResponse)).toBe(true);
        await vi.waitFor(() => expect(mocks.translate).toHaveBeenCalledOnce());
        expect((await dispatch(message)).response).toEqual({
            success: false,
            error: 'Offscreen Chrome 翻译 requestId 正在执行',
        });

        resolveTranslation('完成');
        await vi.waitFor(() => expect(firstResponse).toHaveBeenCalledOnce());
        mocks.translate.mockResolvedValueOnce(null as never);
        await expect(dispatch({...message, requestId: 'invalid-result'})).resolves.toEqual({
            handled: true,
            response: {success: false, requestId: 'invalid-result', error: 'Chrome 翻译结果无效'},
        });
    });

    it('图片操作校验 data:image 与源语言后才进入 Offscreen 服务', async () => {
        for (const message of [
            {type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: null, sourceLanguage: 'en'},
            {type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: ' ', sourceLanguage: 'en'},
            {type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: 'data:image/png,x', sourceLanguage: ' '},
            {type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: 'data:image/png,x', sourceLanguage: 'bad!'},
            {type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: 'https://host/image.png', sourceLanguage: 'en'},
        ]) {
            expect((await dispatch(message)).response).toMatchObject({success: false});
        }
        expect(mocks.translateImage).not.toHaveBeenCalled();
    });

    it.each([undefined,{x:8,y:12,width:100,height:90},null,0,false])('viewport只在第八参数透传，异常空值留给实际绘制端校验 %#',async mangaViewport=>{
        await expect(dispatch({type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',image:'data:image/png,x',sourceLanguage:'en',
            requestId:'viewport-router',mangaViewport})).resolves.toMatchObject({response:{success:true}});
        expect(mocks.translateImage).toHaveBeenCalledOnce();
        expect(mocks.translateImage).toHaveBeenCalledWith('data:image/png,x','en','',expect.any(AbortSignal),'viewport-router',false,'paddle',...(mangaViewport===undefined?[]:[mangaViewport]));
        expect(mocks.translateImage.mock.calls[0]).toHaveLength(mangaViewport===undefined?7:8);
    });

    it.each(['auto', 'cpu'] as const)('后端 %s 向运行时第九参数透传，不改变可选 viewport', async inferenceBackend => {
        const message = {type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: 'data:image/png,x', sourceLanguage: 'en', requestId: 'cpu-router', inferenceBackend};
        await dispatch(message);
        expect(mocks.translateImage).toHaveBeenLastCalledWith('data:image/png,x', 'en', '', expect.any(AbortSignal), 'cpu-router', false, 'paddle', undefined, inferenceBackend);
        const viewport = {x: 0, y: 0, width: 100, height: 100};
        await dispatch({...message, manga: true, mangaViewport: viewport});
        expect(mocks.translateImage).toHaveBeenLastCalledWith('data:image/png,x', 'en', '', expect.any(AbortSignal), 'cpu-router', true, 'paddle', viewport, inferenceBackend);
        const calls = mocks.translateImage.mock.calls.length;
        for (const invalid of [null, '', 'gpu', 1, {}]) {
            const result = await dispatch({...message, inferenceBackend: invalid});
            expect(result.response).toMatchObject({success: false, error: '图片处理后端无效'});
        }
        for (const badBackend of ['gpu', null, 1]) {
            const areaBad = await dispatch({
                type: 'FLUENT_READ_AREA_TRANSLATE_OFFSCREEN',
                image: 'data:image/png,x',
                sourceLanguage: 'en',
                selection: {left: 0, top: 0, width: 10, height: 10, viewportWidth: 100, viewportHeight: 100},
                inferenceBackend: badBackend,
            });
            expect(areaBad.response).toMatchObject({success: false, error: '图片处理后端无效'});
        }
        await expect(dispatch({
            type: 'FLUENT_READ_AREA_TRANSLATE_OFFSCREEN',
            image: 'data:image/png,x',
            sourceLanguage: 'en',
            selection: {left: 0, top: 0, width: 10, height: 10, viewportWidth: 100, viewportHeight: 100},
            inferenceBackend: 'cpu',
        })).resolves.toMatchObject({handled: true, response: {success: true}});
        expect(mocks.translateImage).toHaveBeenCalledTimes(calls);
    });

    it('单图识别方式接受 paddle/hybrid/vision 或省略，拒绝过时或任意引擎枚举', async () => {
        const message={type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',image:'data:image/png,x',sourceLanguage:'en',ocrEngine:'paddle'};
        await dispatch(message);
        expect(mocks.translateImage).toHaveBeenLastCalledWith('data:image/png,x','en','',expect.any(AbortSignal),expect.any(String),false,'paddle');
        for (const ocrEngine of ['hybrid', 'vision'] as const) {
            await expect(dispatch({...message, ocrEngine})).resolves.toMatchObject({handled: true, response: {success: true}});
            expect(mocks.translateImage).toHaveBeenLastCalledWith('data:image/png,x','en','',expect.any(AbortSignal),expect.any(String),false,ocrEngine);
        }
        await expect(dispatch({...message, ocrEngine: 'hybrid', preferRenderPlan: true})).resolves.toMatchObject({handled: true, response: {success: true}});
        expect(mocks.translateImage).toHaveBeenLastCalledWith('data:image/png,x','en','',expect.any(AbortSignal),expect.any(String),false,'hybrid',undefined,undefined,true);
        await expect(dispatch({type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',url:'https://cdn.example.test/a.png',sourceLanguage:'en'})).resolves.toMatchObject({handled: true, response: {success: true}});
        expect(mocks.fetchImage).toHaveBeenCalledWith('https://cdn.example.test/a.png', expect.any(AbortSignal));
        for(const ocrEngine of ['tesseract','auto','unknown',null,{},true])expect((await dispatch({...message,ocrEngine})).response).toMatchObject({success:false,error:'图片识别方式无效'});
        await dispatch({type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',image:'data:image/png,x',sourceLanguage:'en'});
        expect(mocks.translateImage).toHaveBeenLastCalledWith('data:image/png,x','en','',expect.any(AbortSignal),expect.any(String),false,'paddle');
    });

    it('FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN 校验区域并调用注入渲染器', async () => {
        const missing = {type: 'FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN', image: 'data:image/png,x', sourceLanguage: 'en', regions: []};
        await expect(dispatch(missing)).resolves.toEqual({handled: true, response: {success: false, error: '视觉图片重绘不可用'}});
        const renderPreRecognizedImage = vi.fn(async () => ({image: 'data:image/png,redrawn', lines: [{text: '你好'}]}));
        const customHandler = createOffscreenMessageListener({
            ...mocks,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            renderPreRecognizedImage,
        });
        const regions = [{bbox: [10, 20, 300, 120] as [number, number, number, number], source: 'Hello', translation: '你好', role: 'body', align: 'center' as const, skipRender: false, writingMode: 'vertical' as const}];
        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN',
            image: 'data:image/png,x',
            sourceLanguage: 'en',
            title: 'Page',
            regions,
            manga: true,
            mangaViewport: {top: 0, bottom: 800, left: 0, right: 600},
            preferRenderPlan: true,
        }, customHandler)).resolves.toEqual({handled: true, response: {success: true, image: 'data:image/png,redrawn', lines: [{text: '你好'}]}});
        expect(renderPreRecognizedImage).toHaveBeenCalledWith({
            image: 'data:image/png,x',
            regions,
            sourceLanguage: 'en',
            title: 'Page',
            signal: expect.any(AbortSignal),
            requestId: expect.any(String),
            manga: true,
            mangaViewport: {top: 0, bottom: 800, left: 0, right: 600},
            preferRenderPlan: true,
        });
        const minimalRegion = [{bbox: [0, 0, 10, 10] as [number, number, number, number], source: 'a', translation: 'b'}];
        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN',
            image: 'data:image/png,x',
            sourceLanguage: 'en',
            regions: minimalRegion,
            manga: false,
        }, customHandler)).resolves.toMatchObject({handled: true, response: {success: true}});
        expect(renderPreRecognizedImage).toHaveBeenLastCalledWith({
            image: 'data:image/png,x',
            regions: minimalRegion,
            sourceLanguage: 'en',
            title: '',
            signal: expect.any(AbortSignal),
            requestId: expect.any(String),
        });
        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN',
            image: 'data:image/png,x',
            sourceLanguage: 'en',
            regions: minimalRegion,
            manga: 'yes',
        }, customHandler)).resolves.toMatchObject({handled: true, response: {success: false, error: expect.stringContaining('manga')}});
        for (const badRegions of [
            'not-array',
            [null],
            [{bbox: [10, 10, 10, 20], source: 'a', translation: 'b'}],
            [{bbox: [0, 0, 10, 10], source: 1, translation: 'b'}],
            [{bbox: [0, 0, 10, 10], source: 'a', translation: 'b', role: 1}],
            [{bbox: [0, 0, 10, 10], source: 'a', translation: 'b', align: 'justify'}],
            [{bbox: [0, 0, 10, 10], source: 'a', translation: 'b', skipRender: 'yes'}],
            [{bbox: [0, 0, 10, 10], source: 'a', translation: 'b', writingMode: 'diagonal'}],
        ]) {
            await expect(dispatch({
                type: 'FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN',
                image: 'data:image/png,x',
                sourceLanguage: 'en',
                regions: badRegions,
            }, customHandler)).resolves.toMatchObject({handled: true, response: {success: false}});
        }
        customHandler.dispose();
    });

    it('图片本地模型错误在 Offscreen 路由保留稳定原因', async () => {
        mocks.translateImage.mockRejectedValueOnce(Object.assign(new Error('local language direction'),{errorCode:'language'}));
        expect((await dispatch({type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',image:'data:image/png,image',sourceLanguage:'en'})).response)
            .toEqual({success:false,error:'local language direction',errorCode:'language'});
    });

    it('普通图片不绘制时透传原图保留标记和完整文字',async()=>{
        const lines=[{text:'你好',sourceText:'Hello',renderSkipped:true}];
        mocks.translateImage.mockResolvedValueOnce({image:'',imageUnchanged:true,lines} as never);
        const result=await dispatch({type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',image:'data:image/png,x',sourceLanguage:'en'});
        expect(result.response).toEqual({success:true,image:'',imageUnchanged:true,lines});
    });
    it('图片翻译规范化缺省 title 并校验结果对象', async () => {
        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', requestId: 'image-translate-1',
            image: 'data:image/png,image', sourceLanguage: 'en',
        })).resolves.toEqual({handled: true, response: {success: true, image: 'translated', lines: []}});
        expect(mocks.translateImage).toHaveBeenCalledWith(
            'data:image/png,image', 'en', '', expect.any(AbortSignal), 'image-translate-1', false, 'paddle',
        );
        await dispatch({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', requestId: 'image-translate-2',
            image: 'data:image/png,image', sourceLanguage: 'en', title: 'Page',
        });
        expect(mocks.translateImage).toHaveBeenLastCalledWith(
            'data:image/png,image', 'en', 'Page', expect.any(AbortSignal), 'image-translate-2', false, 'paddle',
        );

        expect((await dispatch({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: 'data:image/png,image', sourceLanguage: 'en', title: 1,
        })).response).toEqual({success: false, error: 'Offscreen title 必须是字符串'});
        mocks.translateImage.mockResolvedValueOnce([] as never);
        expect((await dispatch({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: 'data:image/png,image', sourceLanguage: 'en',
        })).response).toEqual({success: false, error: '图片翻译结果无效'});
        mocks.translateImage.mockResolvedValueOnce({image: 'safe', lines: [], success: false} as never);
        expect((await dispatch({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: 'data:image/png,image', sourceLanguage: 'en',
        })).response).toEqual({image: 'safe', lines: [], success: true});
    });

    it('跨域图片读取只在 Offscreen 中接收 URL，并返回受校验的 data URL', async () => {
        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_FETCH_OFFSCREEN',
            requestId: 'image-fetch-1',
            url: 'https://pbs.twimg.com/media/demo.png?format=png',
        })).resolves.toEqual({
            handled: true,
            response: {success: true, image: 'data:image/png;base64,remote'},
        });
        expect(mocks.fetchImage).toHaveBeenCalledWith(
            'https://pbs.twimg.com/media/demo.png?format=png',
            expect.any(AbortSignal),
        );

        for (const url of [undefined, '', 1]) {
            expect((await dispatch({
                type: 'FLUENT_READ_IMAGE_FETCH_OFFSCREEN',
                url,
            })).response).toMatchObject({success: false});
        }
        mocks.fetchImage.mockResolvedValueOnce('not-an-image');
        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_FETCH_OFFSCREEN',
            url: 'https://pbs.twimg.com/media/demo.png',
        })).resolves.toEqual({handled: true, response: {success: false, error: '远程图片结果无效'}});
    });
    it('漫画模式必须为布尔值，专用模型状态可读，清理与图片任务互斥',async()=>{
        const status=vi.fn(async()=>({ready:true,bytes:123,inpaintingReady:false})),remove=vi.fn(async()=>{});
        const handler=createOffscreenMessageListener({translate:mocks.translate,ttsPlayer:{play:mocks.play,stop:mocks.stop,seek:mocks.seek},fetchImage:mocks.fetchImage,
            translateImage:mocks.translateImage,translateArea:mocks.translateArea,downloadOcrLanguages:mocks.downloadOcrLanguages,mangaModelStatus:status,removeMangaModels:remove});
        const image={type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',image:'data:image/png,x',sourceLanguage:'en',manga:true};
        await dispatch(image,handler);expect(mocks.translateImage).toHaveBeenLastCalledWith('data:image/png,x','en','',expect.any(AbortSignal),expect.stringMatching(/^legacy-image-/),true,'paddle');
        expect((await dispatch({...image,manga:'true'},handler)).response).toMatchObject({success:false});
        expect((await dispatch({type:'FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN'},handler)).response).toEqual({success:true,ready:true,bytes:123,inpaintingReady:false});
        expect((await dispatch({type:'FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN'},listener)).response).toEqual({success:false,error:'漫画识别模型管理不可用'});
        expect((await dispatch({type:'FLUENT_READ_MANGA_MODEL_REMOVE_OFFSCREEN'},listener)).response).toMatchObject({success:false});
        let finish!:(value:{image:string;lines:[]})=>void;
        mocks.translateImage.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
        const pending=dispatch({...image,requestId:'model-busy'},handler);await vi.waitFor(()=>expect(finish).toBeTypeOf('function'));
        expect((await dispatch({type:'FLUENT_READ_MANGA_MODEL_REMOVE_OFFSCREEN'},handler)).response).toMatchObject({success:false});expect(remove).not.toHaveBeenCalled();
        finish({image:'done',lines:[]});await pending;
        remove.mockRejectedValueOnce(new Error('clear failed'));
        expect((await dispatch({type:'FLUENT_READ_MANGA_MODEL_REMOVE_OFFSCREEN'},handler)).response).toEqual({success:false,error:'clear failed'});
        expect((await dispatch({type:'FLUENT_READ_MANGA_MODEL_REMOVE_OFFSCREEN'},handler)).response).toEqual({success:true});
    });

    it('区域翻译验证六个有限坐标和正尺寸', async () => {
        const selection = {left: 0, top: 1, width: 2, height: 3, viewportWidth: 100, viewportHeight: 80};
        await expect(dispatch({
            type: 'FLUENT_READ_AREA_TRANSLATE_OFFSCREEN',
            image: 'data:image/png,image',
            sourceLanguage: 'auto',
            title: 'Area',
            selection,
            requestId: 'area-translate-1',
        })).resolves.toEqual({handled: true, response: {success: true, image: 'area', lines: []}});
        expect(mocks.translateArea).toHaveBeenCalledWith(
            'data:image/png,image', 'auto', 'Area', selection, expect.any(AbortSignal), 'area-translate-1',
        );

        expect((await dispatch({
            type: 'FLUENT_READ_AREA_TRANSLATE_OFFSCREEN', image: 'data:image/png,image', sourceLanguage: 'en', selection: null,
        })).response).toEqual({success: false, error: 'Offscreen selection 必须是对象'});
        for (const field of Object.keys(selection)) {
            const invalid = {...selection, [field]: Number.NaN};
            expect((await dispatch({
                type: 'FLUENT_READ_AREA_TRANSLATE_OFFSCREEN', image: 'data:image/png,image', sourceLanguage: 'en', selection: invalid,
            })).response).toEqual({success: false, error: `Offscreen selection.${field} 必须是有限数字`});
        }
        for (const invalid of [
            {...selection, left: -1},
            {...selection, top: -1},
            {...selection, width: 0},
            {...selection, height: 0},
            {...selection, viewportWidth: 0},
            {...selection, viewportHeight: 0},
        ]) {
            expect((await dispatch({
                type: 'FLUENT_READ_AREA_TRANSLATE_OFFSCREEN', image: 'data:image/png,image', sourceLanguage: 'en', selection: invalid,
            })).response).toEqual({success: false, error: 'Offscreen selection 尺寸无效'});
        }
        mocks.translateArea.mockResolvedValueOnce(null as never);
        expect((await dispatch({
            type: 'FLUENT_READ_AREA_TRANSLATE_OFFSCREEN', image: 'data:image/png,image', sourceLanguage: 'en', selection,
        })).response).toEqual({success: false, error: '区域翻译结果无效'});
    });

    it('区域 crop-only 路由校验并传递 requestId', async () => {
        const selection = {left: 0, top: 1, width: 2, height: 3, viewportWidth: 100, viewportHeight: 80};
        await expect(dispatch({type: 'FLUENT_READ_AREA_CROP_OFFSCREEN', image: 'data:image/png,image', selection, requestId: 'crop-1'}))
            .resolves.toEqual({handled: true, response: {success: true, image: 'crop', lines: []}});
        expect(mocks.cropArea).toHaveBeenCalledWith('data:image/png,image', selection, expect.any(AbortSignal), 'crop-1');
        await expect(dispatch({type: 'FLUENT_READ_AREA_CROP_OFFSCREEN', image: 'data:image/png,image', selection: null})).resolves
            .toMatchObject({response: {success: false}});
    });

    it('OCR 下载拒绝非数组和未知语言，并去重有效语言', async () => {
        await expect(dispatch({type: 'FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN', languages: ['eng', 'eng', 'jpn']}))
            .resolves.toEqual({handled: true, response: {success: true}});
        expect(mocks.downloadOcrLanguages).toHaveBeenCalledWith(['eng', 'jpn']);
        expect((await dispatch({type: 'FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN', languages: null})).response)
            .toEqual({success: false, error: 'Offscreen OCR languages 必须是非空数组'});
        expect((await dispatch({type: 'FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN', languages: []})).response)
            .toEqual({success: false, error: 'Offscreen OCR languages 必须是非空数组'});
        expect((await dispatch({type: 'FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN', languages: ['unsupported']})).response)
            .toEqual({success: false, error: 'Offscreen OCR languages 包含不支持的语言'});
        expect((await dispatch({type: 'FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN', languages: [1]})).response)
            .toEqual({success: false, error: 'Offscreen OCR languages 包含不支持的语言'});

        // 下载与删除互斥：下载进行中拒绝删除，删除进行中也拒绝下载。
        const removeOcr = vi.fn(async () => undefined);
        const removeManga = vi.fn(async () => undefined);
        const mutexHandler = createOffscreenMessageListener({
            translate: mocks.translate,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            fetchImage: mocks.fetchImage,
            translateImage: mocks.translateImage,
            translateArea: mocks.translateArea,
            downloadOcrLanguages: mocks.downloadOcrLanguages,
            removeOcrLanguages: removeOcr,
            removeMangaModels: removeManga,
        });
        let finishDownload!: () => void;
        mocks.downloadOcrLanguages.mockImplementationOnce(() => new Promise<undefined>(resolve => { finishDownload = () => resolve(undefined); }));
        const pendingDownload = dispatch({type: 'FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN', languages: ['eng']}, mutexHandler);
        await Promise.resolve();
        expect((await dispatch({type: 'FLUENT_READ_IMAGE_OCR_REMOVE_OFFSCREEN', languages: ['eng']}, mutexHandler)).response)
            .toMatchObject({success: false, error: '图片识别正在运行，请完成后再清除语言包'});
        expect((await dispatch({type: 'FLUENT_READ_MANGA_MODEL_REMOVE_OFFSCREEN'}, mutexHandler)).response)
            .toMatchObject({success: false, error: '图片识别正在运行，请完成后再清除语言包'});
        finishDownload();
        expect((await pendingDownload).response).toEqual({success: true});
        let finishRemove!: () => void;
        removeOcr.mockImplementationOnce(() => new Promise<undefined>(resolve => { finishRemove = () => resolve(undefined); }));
        const pendingRemove = dispatch({type: 'FLUENT_READ_IMAGE_OCR_REMOVE_OFFSCREEN', languages: ['eng']}, mutexHandler);
        await Promise.resolve();
        expect((await dispatch({type: 'FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN', languages: ['eng']}, mutexHandler)).response)
            .toMatchObject({success: false, error: '正在清除语言包，请稍后重试'});
        finishRemove();
        expect((await pendingRemove).response).toEqual({success: true});
        mutexHandler.dispose();
    });

    it('取消 active 图片操作会中止 Worker signal，迟到结果不会再次响应', async () => {
        let resolveRecognition!: (value: {image: string; lines: []}) => void;
        mocks.translateImage.mockImplementationOnce(() => new Promise(resolve => {
            resolveRecognition = resolve;
        }));
        const originalResponses = vi.fn();
        expect(listener({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',
            target: 'offscreen',
            requestId: 'image-pending',
            image: 'data:image/png,x',
            sourceLanguage: 'en',
        }, {}, originalResponses)).toBe(true);
        await vi.waitFor(() => expect(mocks.translateImage).toHaveBeenCalledOnce());
        const signal = (mocks.translateImage.mock.calls as unknown[][])[0]?.[3] as AbortSignal;

        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',
            requestId: 'image-pending',
            image: 'data:image/png,x',
            sourceLanguage: 'en',
        })).resolves.toEqual({
            handled: true,
            response: {success: false, error: 'Offscreen 图片 requestId 正在执行'},
        });

        await expect(dispatch({
            type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE,
            requestId: 'image-pending',
        })).resolves.toEqual({
            handled: true,
            response: {success: true, cancelled: true, requestId: 'image-pending'},
        });
        expect(signal.aborted).toBe(true);
        expect(originalResponses).toHaveBeenCalledOnce();
        expect(originalResponses).toHaveBeenCalledWith(expect.objectContaining({
            success: false,
            cancelled: true,
            requestId: 'image-pending',
        }));

        resolveRecognition({image: 'late', lines: []});
        await Promise.resolve();
        expect(originalResponses).toHaveBeenCalledOnce();
    });

    it('Offscreen 取消图片翻译时向 background 终止同 requestId 的 provider 子请求', async () => {
        let resolveTextMessage!: (response: unknown) => void;
        const sendMessage = vi.fn((message: {type: string}, callback: (response: unknown) => void) => {
            if (message.type === 'fluentReadImageTranslateTexts') resolveTextMessage = callback;
            else callback({success: true});
        });
        vi.stubGlobal('chrome', {runtime: {sendMessage, lastError: undefined}});
        const controller = new AbortController();
        const pending = translateImageTextsInExtension(
            ['hello'], 'Page', 'image-provider-pending', controller.signal,
        );
        expect(sendMessage).toHaveBeenCalledWith({
            type: 'fluentReadImageTranslateTexts',
            texts: ['hello'],
            title: 'Page',
            requestId: 'image-provider-pending',
            timeoutMs: 120_000,
        }, expect.any(Function));

        controller.abort();

        await expect(pending).rejects.toMatchObject({name: 'AbortError'});
        expect(sendMessage).toHaveBeenLastCalledWith({
            type: 'fluentReadImageCancel',
            requestId: 'image-provider-pending',
        }, expect.any(Function));
        resolveTextMessage({success: true, translations: ['迟到译文']});
        await Promise.resolve();
    });

    it('Offscreen cancel 先到时拒绝后到的同 requestId 图片操作，不启动 Worker', async () => {
        await expect(dispatch({
            type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE,
            requestId: 'offscreen-cancelled-before-start',
        })).resolves.toEqual({
            handled: true,
            response: {success: true, cancelled: false, requestId: 'offscreen-cancelled-before-start'},
        });

        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',
            requestId: 'offscreen-cancelled-before-start',
            image: 'data:image/png,x',
            sourceLanguage: 'en',
        })).resolves.toEqual({
            handled: true,
            response: {
                success: false,
                cancelled: true,
                requestId: 'offscreen-cancelled-before-start',
                error: '图片 OCR 请求已取消',
            },
        });
        expect(mocks.translateImage).not.toHaveBeenCalled();
    });

    it('Offscreen 图片取消严格校验 ID，并有界保存重复的 cancel-before-start', async () => {
        await expect(dispatch({
            type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE,
            requestId: 'bad request',
        })).resolves.toEqual({
            handled: true,
            response: {success: false, error: 'Offscreen requestId 格式无效'},
        });

        const localListener = createOffscreenMessageListener({
            translate: mocks.translate,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            fetchImage: mocks.fetchImage,
            translateImage: mocks.translateImage,
            translateArea: mocks.translateArea,
            downloadOcrLanguages: mocks.downloadOcrLanguages,
        });
        const cancel = (requestId: string) => {
            const response = vi.fn();
            expect(localListener({
                type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE,
                target: 'offscreen',
                requestId,
            }, {}, response)).toBe(true);
            expect(response).toHaveBeenCalledOnce();
        };

        cancel('repeat-before-start');
        cancel('repeat-before-start');
        for (let index = 0; index <= 512; index += 1) cancel(`bounded-offscreen-${index}`);

    });

    it('已消费的取消 ID 再次使用时保留新取消，容量只计算尚未消费的记录', async () => {
        const translateImage = vi.fn(async () => ({image: 'translated', lines: []}));
        const handler = createOffscreenMessageListener({...mocks, translateImage,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek}});
        const cancel = (requestId: string) => dispatch({type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE, requestId}, handler);
        const start = (requestId: string) => dispatch({type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', requestId,
            image: 'data:image/png,x', sourceLanguage: 'en'}, handler);
        await cancel('reused');
        expect((await start('reused')).response).toMatchObject({cancelled: true});
        await cancel('reused');
        for (let index = 0; index < 511; index++) await cancel(`pending-${index}`);
        expect((await start('reused')).response).toMatchObject({cancelled: true});
        expect(translateImage).not.toHaveBeenCalled();
        // 消费的记录不占容量；溢出时只淘汰最旧的仍未消费记录。
        await cancel('latest-1'); await cancel('latest-2');
        expect((await start('pending-0')).response).toMatchObject({success: true});
        expect((await start('pending-1')).response).toMatchObject({cancelled: true});
        expect((await start('latest-2')).response).toMatchObject({cancelled: true});
        expect((await start('reused')).response).toMatchObject({success: true});
        expect(translateImage).toHaveBeenCalledTimes(2);
    });
});

it('模型清除路由等待删除并阻止同时识别或重复清除', async () => {
 const base={...mocks,ttsPlayer:{play:mocks.play,stop:mocks.stop,seek:mocks.seek}};
 let release!:()=>void; const removeOcrLanguages=vi.fn(()=>new Promise<void>(resolve=>{release=resolve}));
 const handler=createOffscreenMessageListener({...base,removeOcrLanguages,videoAi:{prepare:vi.fn(),transcribe:vi.fn(),cancel:vi.fn(),removeModel:vi.fn(async()=>{})}});
 expect((await dispatch({type:'VIDEO_AI_REMOVE_MODEL'},handler)).response).toEqual({success:true});
 expect((await dispatch({type:'VIDEO_AI_REMOVE_MODEL'})).response).toMatchObject({success:false});
 expect((await dispatch({type:'FLUENT_READ_IMAGE_OCR_REMOVE_OFFSCREEN',languages:['eng']})).response).toMatchObject({success:false});
 const pending=dispatch({type:'FLUENT_READ_IMAGE_OCR_REMOVE_OFFSCREEN',languages:['eng']},handler);
 await vi.waitFor(()=>expect(removeOcrLanguages).toHaveBeenCalled());
 expect((await dispatch({type:'FLUENT_READ_IMAGE_OCR_REMOVE_OFFSCREEN',languages:['eng']},handler)).response).toMatchObject({success:false});
 expect((await dispatch({type:'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',image:'data:image/png;base64,AA==',sourceLanguage:'en'},handler)).response).toMatchObject({success:false,error:expect.stringContaining('清除')});
 release();expect((await pending).response).toEqual({success:true});
});

describe('Offscreen 本地模型可取消请求', () => {
    function deferred<T>() {
        let resolve!: (value: T) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
        return {promise, resolve, reject};
    }
    const base = {...mocks, ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek}};
    const ttsRequest = {type: 'LOCAL_TTS_SYNTHESIZE', requestId: 'tts-1', text: '你好', language: 'zh-CN', voice: 'zf_001'};
    const model = LOCAL_TRANSLATION_MODEL_IDS.m2m100;

    it.each([
        ['missing', {}, undefined], ['empty', {timings: []}, []], ['null', {timings: null}, []],
        ['invalid range', {timings: [{startChar: 0, endChar: 0, startTime: 0, endTime: 1}]}, []],
        ['overlap', {timings: [
            {startChar: 0, endChar: 2, startTime: 0, endTime: 1},
            {startChar: 1, endChar: 4, startTime: 1, endTime: 2},
        ]}, []],
        ['valid', {timings: [{startChar: 0, endChar: 2, startTime: 0, endTime: 1, internal: 'discard'}]},
            [{startChar: 0, endChar: 2, startTime: 0, endTime: 1}]],
    ])('serializes WAV with validated %s timings while preserving voice and routing metadata', async (_kind, metadata, expected) => {
        const originalMetadata = structuredClone(metadata);
        const synthesize = vi.fn(async () => ({
            audio: new Uint8Array([82, 73, 70, 70]).buffer, contentType: 'audio/wav' as const, voice: 'zf_001', backend: 'wasm' as const,
            ...(metadata as object),
        }));
        const handler = createOffscreenMessageListener({...base, localTts: {
            synthesize, prepare: vi.fn(), status: vi.fn(), removeModel: vi.fn(),
        }});
        const result = await dispatch(ttsRequest, handler);
        expect(result).toEqual({handled: true, response: {
            success: true, audioBase64: 'UklGRg==', contentType: 'audio/wav' as const, voice: 'zf_001', backend: 'wasm' as const, requestId: 'tts-1',
            ...(expected === undefined ? {} : {timings: expected}),
        }});
        if (expected === undefined) expect(result.response).not.toHaveProperty('timings');
        expect(result.response).not.toHaveProperty('audio');
        expect(synthesize).toHaveBeenCalledWith({...ttsRequest, target: 'offscreen'}, expect.any(AbortSignal));
        expect(metadata).toEqual(originalMetadata);
    });

    it('本地翻译取消立即中止 Worker 且只回复一次，迟到结果不污染同 ID 的重试', async () => {
        const pending = deferred<string>();
        const localTranslation = {translate: vi.fn((_request: OffscreenRequestMap['LOCAL_TRANSLATION_TRANSLATE'], _signal: AbortSignal) => pending.promise),
            prepare: vi.fn(), status: vi.fn(), removeModel: vi.fn()};
        const handler = createOffscreenMessageListener({...base, localTranslation});
        const request = {type: 'LOCAL_TRANSLATION_TRANSLATE', target: 'offscreen', requestId: 'local-cancel', model,
            text: 'hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'};
        const response = vi.fn();
        handler(request, {}, response);
        await vi.waitFor(() => expect(localTranslation.translate).toHaveBeenCalledOnce());
        const signal = localTranslation.translate.mock.calls[0][1];
        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: request.requestId}, handler);
        expect(signal.aborted).toBe(true);
        expect(response).toHaveBeenCalledOnce();
        expect(response).toHaveBeenCalledWith({success: false, cancelled: true, requestId: 'local-cancel', error: '本地翻译请求已取消'});
        localTranslation.translate.mockResolvedValueOnce('fresh');
        expect((await dispatch(request, handler)).response).toMatchObject({success: true, result: 'fresh'});
        pending.resolve('late'); await Promise.resolve(); await Promise.resolve();
        expect(response).toHaveBeenCalledOnce();
    });

    it('本地 TTS 未启用时所有入口返回明确不可用', async () => {
        for (const type of ['LOCAL_TTS_PREPARE', 'LOCAL_TTS_STATUS', 'LOCAL_TTS_REMOVE_MODEL', 'LOCAL_TTS_SYNTHESIZE']) {
            await expect(dispatch({type, requestId: 'x'}, createOffscreenMessageListener(base)))
                .resolves.toEqual({handled: true, response: {success: false, error: '本地 TTS 未启用'}});
        }
    });

    it.each(['resolve', 'reject'] as const)('本地 TTS 取消后跳过迟到 %s 的音频或错误序列化', async outcome => {
        const pending = deferred<LocalTtsAudio>();
        const synthesize = vi.fn(() => pending.promise);
        const handler = createOffscreenMessageListener({...base, localTts: {
            synthesize, prepare: vi.fn(), status: vi.fn(), removeModel: vi.fn(),
        }});
        const response = vi.fn();
        handler({...ttsRequest, target: 'offscreen'}, {}, response);
        await vi.waitFor(() => expect(synthesize).toHaveBeenCalledOnce());
        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE, requestId: ttsRequest.requestId}, handler);
        expect(response).toHaveBeenCalledOnce();
        expect(response).toHaveBeenCalledWith({success: false, cancelled: true, requestId: 'tts-1', error: '本地 TTS 请求已取消'});
        const readAudio = vi.fn(() => new Uint8Array(1024 * 1024).buffer);
        const readError = vi.fn(() => 'late failure');
        const audio = {get audio() {return readAudio();}, contentType: 'audio/wav' as const, voice: 'auto'};
        const error = Object.defineProperty(new Error(), 'message', {get: readError});
        const encode = vi.spyOn(globalThis, 'btoa');
        try {
            if (outcome === 'resolve') pending.resolve(audio); else pending.reject(error);
            // Drain both the operation reaction and its failure serialization catch.
            for (let index = 0; index < 6; index += 1) await Promise.resolve();
            expect(readAudio).not.toHaveBeenCalled();
            expect(readError).not.toHaveBeenCalled();
            expect(encode).not.toHaveBeenCalled();
            expect(response).toHaveBeenCalledOnce();
        } finally {encode.mockRestore();}
    });

    it('回复端口抛错后不再格式化失败或重复回复', async () => {
        const readError = vi.fn(() => 'closed response port');
        const error = Object.defineProperty(new Error(), 'message', {get: readError});
        const handler = createOffscreenMessageListener({...base, localTts: {
            synthesize: vi.fn(async () => ({audio: new Uint8Array([82, 73, 70, 70]).buffer, contentType: 'audio/wav' as const, voice: 'auto'})),
            prepare: vi.fn(), status: vi.fn(), removeModel: vi.fn(),
        }});
        const response = vi.fn(() => {throw error;});
        handler({...ttsRequest, target: 'offscreen'}, {}, response);
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
        expect(response).toHaveBeenCalledOnce();
        expect(response).toHaveBeenCalledWith(expect.objectContaining({success: true, audioBase64: 'UklGRg=='}));
        expect(readError).not.toHaveBeenCalled();
    });

    it('结果序列化期间同步取消仍只提交取消回复', async () => {
        let cancelled = false;
        const handler = createOffscreenMessageListener({...base, localTts: {
            synthesize: vi.fn(async () => ({get audio() {
                if (!cancelled) {
                    cancelled = true;
                    handler({type: OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE, target: 'offscreen', requestId: ttsRequest.requestId}, {}, vi.fn());
                }
                return new Uint8Array([82, 73, 70, 70]).buffer;
            }, contentType: 'audio/wav' as const, voice: 'auto'})), prepare: vi.fn(), status: vi.fn(), removeModel: vi.fn(),
        }});
        const response = vi.fn();
        handler({...ttsRequest, target: 'offscreen'}, {}, response);
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
        expect(cancelled).toBe(true);
        expect(response).toHaveBeenCalledOnce();
        expect(response).toHaveBeenCalledWith(expect.objectContaining({success: false, cancelled: true}));
    });

    it('本地 TTS 模型管理透传结果并校验结果形状', async () => {
        const localTts = {
            synthesize: vi.fn(), prepare: vi.fn(async () => ({warm: true})),
            status: vi.fn(async () => ({models: []})), removeModel: vi.fn(async () => undefined),
        };
        const handler = createOffscreenMessageListener({...base, localTts});
        await expect(dispatch({type: 'LOCAL_TTS_PREPARE'}, handler)).resolves.toEqual({handled: true, response: {success: true, warm: true}});
        await expect(dispatch({type: 'LOCAL_TTS_STATUS'}, handler)).resolves.toEqual({handled: true, response: {success: true, models: []}});
        await expect(dispatch({type: 'LOCAL_TTS_REMOVE_MODEL'}, handler)).resolves.toEqual({handled: true, response: {success: true}});
        localTts.status.mockResolvedValueOnce('bad' as never);
        await expect(dispatch({type: 'LOCAL_TTS_STATUS'}, handler)).resolves.toEqual({handled: true, response: {success: false, error: '本地 TTS 模型状态结果无效'}});
        localTts.prepare.mockResolvedValueOnce(null as never);
        await expect(dispatch({type: 'LOCAL_TTS_PREPARE'}, handler)).resolves.toEqual({handled: true, response: {success: false, error: '本地 TTS 模型结果无效'}});
    });

    it('本地 TTS 合成校验参数、拒绝重复 requestId、保留错误码并支持取消', async () => {
        const pending = deferred<LocalTtsAudio>();
        const synthesize = vi.fn((_request: OffscreenRequestMap['LOCAL_TTS_SYNTHESIZE'], signal: AbortSignal) => {
            void signal;
            return pending.promise;
        });
        const handler = createOffscreenMessageListener({...base, localTts: {
            synthesize, prepare: vi.fn(), status: vi.fn(), removeModel: vi.fn(),
        }});

        for (const invalid of [{requestId: 'bad id'}, {text: ' '}, {language: ''}, {voice: 3}]) {
            const response = (await dispatch({...ttsRequest, ...invalid}, handler)).response;
            expect(response).toMatchObject({success: false, error: expect.any(String)});
        }
        const first = dispatch(ttsRequest, handler);
        await expect(dispatch(ttsRequest, handler)).resolves.toEqual({handled: true, response: {success: false, error: 'Offscreen 本地 TTS requestId 正在执行'}});
        const cancelType = OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE;
        await expect(dispatch({type: cancelType, requestId: 'tts-1'}, handler))
            .resolves.toEqual({handled: true, response: {success: true, cancelled: true, requestId: 'tts-1'}});
        await expect(first).resolves.toEqual({handled: true, response: {success: false, cancelled: true, requestId: 'tts-1', error: '本地 TTS 请求已取消'}});
        // 取消后迟到的结果不能再次回复。
        pending.resolve({audio: new Uint8Array([1]).buffer, contentType: 'audio/wav', voice: 'auto'});
        await expect(dispatch({type: cancelType, requestId: 'tts-1'}, handler))
            .resolves.toEqual({handled: true, response: {success: true, cancelled: false, requestId: 'tts-1'}});
        await expect(dispatch({type: cancelType, requestId: '??'}, handler))
            .resolves.toMatchObject({handled: true, response: {success: false}});

        synthesize.mockRejectedValueOnce(Object.assign(new Error('model missing'), {code: 'local-tts-model-not-downloaded'}));
        await expect(dispatch({...ttsRequest, requestId: 'tts-2'}, handler)).resolves.toEqual({handled: true, response: {
            success: false, error: 'model missing', errorCode: 'local-tts-model-not-downloaded', requestId: 'tts-2',
        }});
        synthesize.mockResolvedValueOnce({audio: 'not-binary'} as never);
        await expect(dispatch({...ttsRequest, requestId: 'tts-3'}, handler)).resolves.toEqual({handled: true, response: {
            success: false, error: '本地 TTS 合成音频结果无效', errorCode: undefined, requestId: 'tts-3',
        }});
        const large = new Uint8Array(0x8000 * 2 + 3).map((_, index) => index % 251);
        synthesize.mockResolvedValueOnce({audio: new DataView(large.buffer, 1, large.length - 1), voice: 'zm_009'} as never);
        const encoded = (await dispatch({...ttsRequest, requestId: 'tts-4'}, handler)).response as {audioBase64: string; voice: string};
        expect(encoded.voice).toBe('zm_009');
        expect(Buffer.from(encoded.audioBase64, 'base64')).toEqual(Buffer.from(large.subarray(1)));
    });

    it('本地翻译未启用、模型管理与可取消翻译共用同一回复纪律', async () => {
        await expect(dispatch({type: 'LOCAL_TRANSLATION_STATUS'}, createOffscreenMessageListener(base)))
            .resolves.toEqual({handled: true, response: {success: false, error: '本地翻译未启用'}});
        await expect(dispatch({type: 'LOCAL_TRANSLATION_PAUSE', model}, createOffscreenMessageListener(base)))
            .resolves.toEqual({handled: true, response: {success: false, error: 'LOCAL_TRANSLATION_UNAVAILABLE'}});
        for (const type of ['LOCAL_TRANSLATION_PREPARE', 'LOCAL_TRANSLATION_REMOVE_MODEL', 'LOCAL_TRANSLATION_TRANSLATE']) {
            await expect(dispatch({type, model}, createOffscreenMessageListener(base)))
                .resolves.toEqual({handled: true, response: {success: false, error: '本地翻译未启用'}});
        }

        const pending = deferred<string>();
        const localTranslation = {
            translate: vi.fn((_request: OffscreenRequestMap['LOCAL_TRANSLATION_TRANSLATE'], _signal: AbortSignal) => pending.promise),
            prepare: vi.fn(async () => translationSnapshot()),
            status: vi.fn(async () => ({models: []})),
            pause: vi.fn(async () => translationSnapshot('paused')),
            removeModel: vi.fn(async () => undefined),
        };
        const handler = createOffscreenMessageListener({...base, localTranslation});
        await expect(dispatch({type: 'LOCAL_TRANSLATION_PREPARE', model}, handler)).resolves.toEqual({handled: true, response: {success: true, ...translationSnapshot()}});
        await expect(dispatch({type: 'LOCAL_TRANSLATION_PREPARE', model: 'unknown-model'}, handler)).resolves.toEqual({handled: true, response: {success: false, error: '本地翻译模型标识无效'}});
        await expect(dispatch({type: 'LOCAL_TRANSLATION_PAUSE', model}, handler)).resolves.toEqual({handled: true, response: {success: true, ...translationSnapshot('paused')}});
        await expect(dispatch({type: 'LOCAL_TRANSLATION_STATUS'}, handler)).resolves.toEqual({handled: true, response: {success: true, models: []}});
        await expect(dispatch({type: 'LOCAL_TRANSLATION_REMOVE_MODEL', model}, handler)).resolves.toEqual({handled: true, response: {success: true}});
        expect(localTranslation.pause).toHaveBeenCalledWith({model});

        const request = {type: 'LOCAL_TRANSLATION_TRANSLATE', requestId: 'lt-1', model, text: 'hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'};
        for (const invalid of [{text: ''}, {sourceLanguage: 1}, {targetLanguage: ''}, {model: 'x'}, {sourceLanguageDetectionText: 5}]) {
            expect((await dispatch({...request, ...invalid}, handler)).response).toMatchObject({success: false});
        }
        const first = dispatch(request, handler);
        await expect(dispatch(request, handler)).resolves.toEqual({handled: true, response: {success: false, error: 'Offscreen 本地翻译 requestId 正在执行'}});
        pending.resolve('你好');
        await expect(first).resolves.toEqual({handled: true, response: {success: true, result: '你好', requestId: 'lt-1'}});

        localTranslation.translate.mockResolvedValueOnce(42 as never);
        await expect(dispatch({...request, requestId: 'lt-2', sourceLanguageDetectionText: 'hello'}, handler))
            .resolves.toEqual({handled: true, response: {success: false, error: '本地翻译结果无效', requestId: 'lt-2'}});
        localTranslation.translate.mockRejectedValueOnce('worker gone');
        await expect(dispatch({...request, requestId: 'lt-3'}, handler))
            .resolves.toEqual({handled: true, response: {success: false, error: 'worker gone', requestId: 'lt-3'}});
    });

    it('先取消后到达的 Chrome/本地翻译与本地 TTS 请求立即取消且不启动推理', async () => {
        const translate = vi.fn(async () => 'should-not-run');
        const localTranslate = vi.fn(async () => 'should-not-run');
        const localSynthesize = vi.fn(async () => ({audio: new ArrayBuffer(4), contentType: 'audio/wav' as const, voice: 'zf_001'}));
        const handler = createOffscreenMessageListener({
            ...base,
            translate,
            localTranslation: {
                translate: localTranslate,
                prepare: vi.fn(async () => translationSnapshot()),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
            localTts: {
                synthesize: localSynthesize,
                prepare: vi.fn(async () => ({model: 'kokoro', dtype: 'q8', revision: 'rev', warm: false})),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
        });

        await expect(dispatch({type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE, requestId: 'pre-chrome'}, handler))
            .resolves.toEqual({handled: true, response: {success: true, cancelled: false, requestId: 'pre-chrome'}});
        await expect(dispatch({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'pre-chrome', data: {}}, handler))
            .resolves.toEqual({handled: true, response: {success: false, cancelled: true, requestId: 'pre-chrome', error: 'Chrome 翻译请求已取消'}});

        await expect(dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: 'pre-local'}, handler))
            .resolves.toEqual({handled: true, response: {success: true, cancelled: false, requestId: 'pre-local'}});
        await expect(dispatch({type: 'LOCAL_TRANSLATION_TRANSLATE', requestId: 'pre-local', model, text: 'hi', sourceLanguage: 'en', targetLanguage: 'zh-Hans'}, handler))
            .resolves.toEqual({handled: true, response: {success: false, cancelled: true, requestId: 'pre-local', error: '本地翻译请求已取消'}});

        await expect(dispatch({type: OFFSCREEN_CANCEL_LOCAL_TTS_MESSAGE_TYPE, requestId: 'pre-tts'}, handler))
            .resolves.toEqual({handled: true, response: {success: true, cancelled: false, requestId: 'pre-tts'}});
        await expect(dispatch({type: 'LOCAL_TTS_SYNTHESIZE', requestId: 'pre-tts', text: 'hi', language: 'en-US', voice: 'auto'}, handler))
            .resolves.toEqual({handled: true, response: {success: false, cancelled: true, requestId: 'pre-tts', error: '本地 TTS 请求已取消'}});

        expect(translate).not.toHaveBeenCalled();
        expect(localTranslate).not.toHaveBeenCalled();
        expect(localSynthesize).not.toHaveBeenCalled();
    });

    it('shared.ts 与 runtime.ts 不静态导入重型翻译与硬件探测模块，且拦截非字符串 sourceLanguage', async () => {
        const sharedSource = readFileSync(
            resolve(process.cwd(), 'src/app/offscreen/routes/shared.ts'),
            'utf8',
        );
        expect(sharedSource).not.toMatch(/from\s+['"]\.\.\/translation['"]/u);
        const runtimeSource = readFileSync(
            resolve(process.cwd(), 'src/app/offscreen/runtime.ts'),
            'utf8',
        );
        expect(runtimeSource).not.toMatch(/^import\s+(?!type\b)[^;]+from\s+['"]\.\/translation['"]/mu);
        expect(runtimeSource).not.toMatch(/^import\s+(?!type\b)[^;]+from\s+['"]@\/src\/features\/local-translation\/offscreen\/translation['"]/mu);
        expect(runtimeSource).not.toMatch(/^import\s+(?!type\b)[^;]+from\s+['"]@\/src\/platform\/browser\/edgeHardwareProbe['"]/mu);

        await expect(dispatch({
            type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',
            image: 'data:image/png;base64,AA==',
            sourceLanguage: 123,
        })).resolves.toEqual({
            handled: true,
            response: {success: false, error: 'Chrome 翻译 sourceLanguage 必须是语言代码'},
        });
    });

    it('注入 runtimeId 时全局强制校验同扩展且无 tab 的发送方，拦截所有域路由的越权消息', async () => {
        const guardedListener = createOffscreenMessageListener({
            ...mocks,
            runtimeId: 'ext-trusted',
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            localTranslation: {
                translate: vi.fn(async () => 'ok'),
                prepare: vi.fn(async () => translationSnapshot()),
                status: vi.fn(async () => ({version: 2 as const, tasks: [], models: []})),
                removeModel: vi.fn(async () => undefined),
            },
            localTts: {
                synthesize: vi.fn(async () => ({audio: new ArrayBuffer(4), contentType: 'audio/wav' as const, voice: 'v'})),
                prepare: vi.fn(async () => ({warm: false})),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
            videoAi: {
                transcribe: vi.fn(async () => ({text: 'ok'})),
                prepare: vi.fn(async () => ({model: 'tiny' as const, ready: true})),
                cancel: vi.fn(async () => undefined),
            },
            readingAnnotation: {annotate: vi.fn(async () => null)},
        });
        const sendWithSender = (message: Record<string, unknown>, sender: unknown) => new Promise<unknown>((resolve) => {
            expect(guardedListener({target: 'offscreen', ...message}, sender, resolve)).toBe(true);
        });
        const routesToProtect: Record<string, unknown>[] = [
            {type: OFFSCREEN_READY_MESSAGE_TYPE},
            {type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'c1', data: {text: 'hi'}},
            {type: 'LOCAL_TRANSLATION_STATUS'},
            {type: 'FLUENT_READ_IMAGE_FETCH_OFFSCREEN', url: 'https://example.com/a.png'},
            {type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN', image: 'data:image/png,x', sourceLanguage: 'en'},
            {type: 'LOCAL_TTS_STATUS'},
            {type: 'VIDEO_AI_PREPARE'},
            {type: 'READ_SELECTION_TTS_REVISION'},
            {type: 'READING_ANNOTATION', requestId: 'r1', text: '猫', language: 'ja'},
        ];
        for (const msg of routesToProtect) {
            for (const badSender of [undefined, null, {}, {id: 'evil'}, {id: 'ext-trusted', tab: {id: 1}}]) {
                await expect(sendWithSender(msg, badSender)).resolves.toEqual({
                    success: false,
                    error: 'Offscreen 消息发送方无效',
                });
            }
        }
        await expect(sendWithSender({type: OFFSCREEN_READY_MESSAGE_TYPE}, {id: 'ext-trusted'}))
            .resolves.toEqual({success: true, ready: true});
    });

    it('dispose 统一中止图片、翻译、读音标注与本地 TTS 在途请求，并释放音频句柄与流式认领计时器', async () => {
        vi.useFakeTimers();
        try {
            const signals: AbortSignal[] = [];
            const streamAborts: boolean[] = [];
            const neverResolve = (signal: AbortSignal) => {
                signals.push(signal);
                return new Promise<never>(() => undefined);
            };
            const disposableListener = createOffscreenMessageListener({
                ...mocks,
                runtimeId: 'ext-dispose',
                translate: (_data, signal) => neverResolve(signal),
                fetchImage: (_url, signal) => neverResolve(signal),
                ttsPlayer: {
                    play: mocks.play,
                    stop: mocks.stop,
                    seek: mocks.seek,
                    playStream: vi.fn(async () => ({appendChunk: vi.fn(), finish: vi.fn(), fail: vi.fn()})),
                },
                localTranslation: {
                    translate: (_req, signal) => neverResolve(signal),
                    prepare: vi.fn(async () => translationSnapshot()),
                    status: vi.fn(async () => ({version: 2 as const, tasks: [], models: []})),
                    removeModel: vi.fn(async () => undefined),
                },
                readingAnnotation: {
                    annotate: (_input, signal) => neverResolve(signal!),
                },
                localTts: {
                    synthesize: (_req, signal) => neverResolve(signal),
                    synthesizeWavStream: (_req, onChunk, signal) => {
                        signal?.addEventListener('abort', () => streamAborts.push(true), {once: true});
                        onChunk({
                            audio: new ArrayBuffer(44),
                            samplingRate: 24_000,
                            voice: 'zf_001',
                            durationSeconds: 1,
                            chunkIndex: 0,
                        });
                        return new Promise<never>(() => undefined);
                    },
                    prepare: vi.fn(async () => ({warm: false})),
                    status: vi.fn(async () => ({models: []})),
                    removeModel: vi.fn(async () => undefined),
                },
            });
            const send = (message: Record<string, unknown>) => new Promise<unknown>((resolve) => {
                expect(disposableListener({target: 'offscreen', ...message}, {id: 'ext-dispose'}, resolve)).toBe(true);
            });

            const pendingChrome = send({type: 'CHROME_TRANSLATE_OFFSCREEN', requestId: 'd-chrome', data: {text: 'a'}});
            const pendingLocal = send({
                type: 'LOCAL_TRANSLATION_TRANSLATE',
                requestId: 'd-local',
                model: LOCAL_TRANSLATION_MODEL_IDS.m2m100,
                text: 'hello',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
            });
            const pendingImage = send({type: 'FLUENT_READ_IMAGE_FETCH_OFFSCREEN', requestId: 'd-img', url: 'https://example.com/a.png'});
            const pendingReading = send({type: 'READING_ANNOTATION', requestId: 'd-read', text: '猫', language: 'ja'});
            const pendingTts = send({type: 'LOCAL_TTS_SYNTHESIZE', requestId: 'd-tts', text: 'hi', language: 'en', voice: 'af_heart'});
            const streamHandleRes = await send({
                type: 'LOCAL_TTS_SYNTHESIZE',
                requestId: 'd-stream',
                text: 'hi',
                language: 'en',
                voice: 'zf_001',
                preferHandle: true,
            }) as {offscreenAudioId: string};

            await Promise.resolve();
            expect(signals).toHaveLength(5);
            expect(vi.getTimerCount()).toBeGreaterThan(0);

            disposableListener.dispose();

            expect(signals.every(signal => signal.aborted)).toBe(true);
            expect(streamAborts).toEqual([true]);
            expect(vi.getTimerCount()).toBe(0);
            for (const pending of [pendingChrome, pendingLocal, pendingImage, pendingReading, pendingTts]) {
                await expect(pending).resolves.toMatchObject({success: false, cancelled: true});
            }
            await expect(send({
                type: 'LOCAL_TTS_READ_AUDIO_HANDLE',
                offscreenAudioId: streamHandleRes.offscreenAudioId,
            })).resolves.toMatchObject({success: false, errorCode: 'offscreen-audio-missing'});
        } finally {
            vi.useRealTimers();
        }
    });

    it('CHROME_TRANSLATE_BATCH 校验参数、支持子项预取消/单项取消/整批取消、注入批执行器与并发回退', async () => {
        const {CHROME_TRANSLATE_BATCH_MESSAGE_TYPE} = await import('@/src/app/offscreen/routes/translationRoutes');
        vi.stubGlobal('navigator', {hardwareConcurrency: 8});
        try {
            // Validation rejections.
            for (const bad of [
                {requestId: 'bad id', items: [{data: {}}]},
                {requestId: 'b1', maxConcurrency: 0, items: [{data: {}}]},
                {requestId: 'b1', items: []},
                {requestId: 'b1', items: Array.from({length: 33}, () => ({data: {}}))},
                {requestId: 'b1', items: [null]},
                {requestId: 'b1', items: [{id: 'b1', data: {}}]},
                {requestId: 'b1', items: [{id: 'dup', data: {}}, {id: 'dup', data: {}}]},
            ]) {
                expect((await dispatch({type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE, ...bad})).response)
                    .toMatchObject({success: false});
            }

            // Pre-cancelled batch.
            await dispatch({type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE, requestId: 'pre-batch'});
            expect((await dispatch({
                type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE,
                requestId: 'pre-batch',
                items: [{data: {text: 'a'}}],
            })).response).toMatchObject({success: false, cancelled: true, requestId: 'pre-batch'});

            // Fallback single-item executor runs with bounded concurrency > 1 and isolates item cancel + errors.
            const gate = deferred<void>();
            const itemPending = deferred<string>();
            let inFlight = 0;
            let maxInFlight = 0;
            const translate = vi.fn(async (data: any, signal: AbortSignal) => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                if (data.text === 'cancel-me') {
                    return await new Promise<string>((_resolve, reject) => {
                        signal.addEventListener('abort', () => {
                            inFlight -= 1;
                            reject(new DOMException('aborted', 'AbortError'));
                        }, {once: true});
                    });
                }
                if (data.text === 'invalid') { inFlight -= 1; return 42 as never; }
                if (data.text === 'fail') { inFlight -= 1; throw new Error('item fail'); }
                await gate.promise;
                inFlight -= 1;
                return `ok:${data.text}`;
            });
            const fallbackListener = createOffscreenMessageListener({
                ...mocks,
                translate,
                ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            });
            await dispatch({type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE, requestId: 'item-pre'}, fallbackListener);
            const batchPromise = dispatch({
                type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE,
                requestId: 'chrome-batch-1',
                items: [
                    {id: 'item-pre', data: {text: 'pre'}},
                    {id: 'item-cancel', data: {text: 'cancel-me'}},
                    {id: 'item-ok-1', data: {text: 'one'}},
                    {id: 'item-ok-2', data: {text: 'two'}},
                    {id: 'item-inv', data: {text: 'invalid'}},
                    {id: 'item-fail', data: {text: 'fail'}},
                ],
            }, fallbackListener);
            await vi.waitFor(() => expect(maxInFlight).toBeGreaterThanOrEqual(2));
            // Duplicate active batch ID and duplicate active item ID are rejected.
            expect((await dispatch({type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE, requestId: 'chrome-batch-1', items: [{data: {}}]}, fallbackListener)).response)
                .toMatchObject({success: false});
            expect((await dispatch({type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE, requestId: 'chrome-batch-dup', items: [{id: 'item-ok-1', data: {}}]}, fallbackListener)).response)
                .toMatchObject({success: false});
            await dispatch({type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE, requestId: 'item-cancel'}, fallbackListener);
            gate.resolve();
            const fallbackResponse = (await batchPromise).response as {success: boolean; results: Array<Record<string, unknown>>};
            expect(fallbackResponse.success).toBe(true);
            expect(fallbackResponse.results[0]).toMatchObject({index: 0, id: 'item-pre', success: false, cancelled: true});
            expect(fallbackResponse.results[1]).toMatchObject({index: 1, id: 'item-cancel', success: false, cancelled: true});
            expect(fallbackResponse.results[2]).toEqual({index: 2, id: 'item-ok-1', success: true, result: 'ok:one'});
            expect(fallbackResponse.results[3]).toEqual({index: 3, id: 'item-ok-2', success: true, result: 'ok:two'});
            expect(fallbackResponse.results[4]).toMatchObject({index: 4, id: 'item-inv', success: false, error: 'Chrome 翻译结果无效'});
            expect(fallbackResponse.results[5]).toMatchObject({index: 5, id: 'item-fail', success: false, error: 'item fail'});

            // All items pre-cancelled skips executor completely.
            await dispatch({type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE, requestId: 'only-pre'}, fallbackListener);
            translate.mockClear();
            expect((await dispatch({
                type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE,
                requestId: 'chrome-all-pre',
                items: [{id: 'only-pre', data: {text: 'skip'}}],
            }, fallbackListener)).response).toEqual({
                success: true,
                requestId: 'chrome-all-pre',
                results: [{index: 0, id: 'only-pre', success: false, cancelled: true, error: 'Chrome 翻译请求已取消'}],
            });
            expect(translate).not.toHaveBeenCalled();

            // Injected translateBatch formats success/invalid/cancelled/error and rejects mismatched array.
            const translateBatch = vi.fn(async (items: ReadonlyArray<{id?: string}>) => items.map((item, idx) => (
                idx === 0 ? {index: 0, id: item.id, success: true as const, result: 'batch-ok'}
                    : idx === 1 ? {index: 1, id: item.id, success: true as const, result: 99 as never}
                        : idx === 2 ? {index: 2, id: item.id, success: false as const, cancelled: true as const, error: new Error('c')}
                            : {index: 3, id: item.id, success: false as const, error: createChromePreparationRequiredError('en', 'ja')}
            )));
            const injectedListener = createOffscreenMessageListener({
                ...mocks,
                translateBatch,
                ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            });
            const injectedRes = (await dispatch({
                type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE,
                requestId: 'cb-injected',
                maxConcurrency: 2,
                items: [{id: 'cb-i0', data: {text: 'a'}}, {data: {text: 'b'}}, {data: {text: 'c'}}, {data: {text: 'd'}}],
            }, injectedListener)).response as {success: boolean; results: Array<Record<string, unknown>>};
            expect(injectedRes.results[0]).toEqual({index: 0, id: 'cb-i0', success: true, result: 'batch-ok'});
            expect(injectedRes.results[1]).toMatchObject({index: 1, success: false, error: 'Chrome 翻译结果无效'});
            expect(injectedRes.results[2]).toMatchObject({index: 2, success: false, cancelled: true});
            expect(injectedRes.results[3]).toMatchObject({index: 3, success: false, errorCode: 'preparation-required'});
            translateBatch.mockResolvedValueOnce([] as never);
            expect((await dispatch({
                type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE,
                requestId: 'cb-bad-len',
                items: [{data: {text: 'a'}}],
            }, injectedListener)).response).toMatchObject({success: false, error: 'Chrome 翻译批量结果无效'});

            // Whole-batch abort while fallback item is running.
            translate.mockImplementationOnce((_d: any, s: AbortSignal) => new Promise<string>((_r, rej) => {
                s.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), {once: true});
            }));
            const abortBatch = dispatch({
                type: CHROME_TRANSLATE_BATCH_MESSAGE_TYPE,
                requestId: 'cb-abort',
                items: [{data: {text: 'hang'}}, {data: {text: 'queued'}}],
            }, fallbackListener);
            await Promise.resolve();
            await dispatch({type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE, requestId: 'cb-abort'}, fallbackListener);
            expect((await abortBatch).response).toMatchObject({success: false, cancelled: true});
            itemPending.resolve('unused');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('LOCAL_TRANSLATE_BATCH 校验参数、支持子项取消、注入批执行器与单条顺序回退', async () => {
        const {LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE} = await import('@/src/app/offscreen/routes/translationRoutes');
        const model = LOCAL_TRANSLATION_MODEL_IDS.m2m100;
        expect((await dispatch({type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE, requestId: 'no-local', model, items: []})).response)
            .toMatchObject({success: false, error: '本地翻译未启用'});

        const localTranslate = vi.fn(async (req: OffscreenRequestMap['LOCAL_TRANSLATION_TRANSLATE'], signal: AbortSignal, onLoad: (ms: number) => void) => {
            if (req.text === 'cancel-me') {
                return await new Promise<string>((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), {once: true});
                });
            }
            if (req.text === 'bad-res') return 123 as never;
            if (req.text === 'fail') throw new Error('local fail');
            onLoad(42);
            return `loc:${req.text}`;
        });
        const localFallback = createOffscreenMessageListener({
            ...mocks,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            localTranslation: {
                translate: localTranslate,
                prepare: vi.fn(async () => translationSnapshot()),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
        });
        for (const bad of [
            {requestId: 'l-bad', priority: 'urgent', model, items: [{text: 'a', sourceLanguage: 'en', targetLanguage: 'zh-Hans'}]},
            {requestId: 'l-bad', model, items: [null]},
            {requestId: 'l-bad', model, items: [{text: 'a', sourceLanguage: 'en', targetLanguage: 'zh-Hans', sourceLanguageDetectionText: 9}]},
        ]) {
            expect((await dispatch({type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE, ...bad}, localFallback)).response)
                .toMatchObject({success: false});
        }

        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: 'l-pre-batch'}, localFallback);
        expect((await dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'l-pre-batch',
            model,
            items: [{text: 'a', sourceLanguage: 'en', targetLanguage: 'zh-Hans'}],
        }, localFallback)).response).toMatchObject({success: false, cancelled: true});

        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: 'l-pre-item'}, localFallback);
        const seqPromise = dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'l-seq',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            format: 'plain',
            priority: 'batch',
            items: [
                {id: 'l-pre-item', text: 'pre'},
                {id: 'l-ok', text: 'ok', sourceLanguageDetectionText: 'English sample'},
                {id: 'l-cancel', text: 'cancel-me'},
                {id: 'l-bad', text: 'bad-res'},
                {id: 'l-fail', text: 'fail'},
            ],
        }, localFallback);
        await vi.waitFor(() => expect(localTranslate).toHaveBeenCalledTimes(2));
        expect((await dispatch({type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE, requestId: 'l-seq', model, sourceLanguage: 'en', targetLanguage: 'zh-Hans', items: [{text: 'x'}]}, localFallback)).response)
            .toMatchObject({success: false});
        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: 'l-cancel'}, localFallback);
        const seqRes = (await seqPromise).response as {success: boolean; loadMs?: number; results: Array<Record<string, unknown>>};
        expect(seqRes.success).toBe(true);
        expect(seqRes.loadMs).toBe(42);
        expect(seqRes.results[0]).toMatchObject({index: 0, id: 'l-pre-item', success: false, cancelled: true});
        expect(seqRes.results[1]).toEqual({index: 1, id: 'l-ok', success: true, result: 'loc:ok', loadMs: 42});
        expect(seqRes.results[2]).toMatchObject({index: 2, id: 'l-cancel', success: false, cancelled: true});
        expect(seqRes.results[3]).toMatchObject({index: 3, id: 'l-bad', success: false, error: '本地翻译结果无效'});
        expect(seqRes.results[4]).toMatchObject({index: 4, id: 'l-fail', success: false, error: 'local fail'});

        // All pre-cancelled short-circuit.
        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: 'l-only-pre'}, localFallback);
        localTranslate.mockClear();
        expect((await dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'l-all-pre',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            items: [{id: 'l-only-pre', text: 'skip'}],
        }, localFallback)).response).toMatchObject({success: true, results: [{index: 0, id: 'l-only-pre', cancelled: true}]});
        expect(localTranslate).not.toHaveBeenCalled();

        // Injected local translateBatch path (with batchPriority, id, and repeated loadMs).
        const translateBatch = vi.fn(async (items: ReadonlyArray<{id?: string}>, options: {onModelLoad?: (ms: number) => void}) => {
            options.onModelLoad?.(17);
            options.onModelLoad?.(23);
            return items.map((item, idx) => (
                idx === 0 ? {index: 0, id: item.id, success: true as const, result: 'ok', loadMs: 17}
                    : idx === 1 ? {index: 1, id: item.id, success: true as const, result: 7 as never}
                        : idx === 2 ? {index: 2, id: item.id, success: false as const, cancelled: true as const, error: 'cancelled'}
                            : {index: 3, id: item.id, success: false as const, error: 'boom'}
            ));
        });
        const injectedLocal = createOffscreenMessageListener({
            ...mocks,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            localTranslation: {
                translate: localTranslate,
                translateBatch,
                prepare: vi.fn(async () => translationSnapshot()),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
        });
        const injectedLocalRes = (await dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'lb-inj',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            priority: 'batch',
            items: [
                {id: 'lb-i0', text: 'a', sourceLanguageDetectionText: 'sample', format: 'inline-markup', priority: 'interactive'},
                {text: 'b'},
                {text: 'c'},
                {text: 'd'},
            ],
        }, injectedLocal)).response as {success: boolean; loadMs?: number; results: Array<Record<string, unknown>>};
        expect(injectedLocalRes.loadMs).toBe(17);
        expect(injectedLocalRes.results[0]).toEqual({index: 0, id: 'lb-i0', success: true, result: 'ok', loadMs: 17});
        expect(injectedLocalRes.results[1]).toMatchObject({index: 1, success: false, error: '本地翻译结果无效'});
        expect(injectedLocalRes.results[2]).toMatchObject({index: 2, success: false, cancelled: true});
        expect(injectedLocalRes.results[3]).toMatchObject({index: 3, success: false, error: 'boom'});
        // Items with an explicit id receive an item-scoped signal; items without an id omit signal so packed batching works.
        const receivedBatchItems = translateBatch.mock.calls[0]?.[0] as Array<{id?: string; signal?: AbortSignal}>;
        expect(receivedBatchItems[0]?.signal).toBeInstanceOf(AbortSignal);
        expect(receivedBatchItems[1]).not.toHaveProperty('signal');

        translateBatch.mockResolvedValueOnce([] as never);
        expect((await dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'lb-bad-len',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            items: [{text: 'a'}],
        }, injectedLocal)).response).toMatchObject({success: false, error: '本地翻译批量结果无效'});
        localTranslate.mockImplementationOnce((_r, s) => new Promise((_res, rej) => {
            s.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), {once: true});
        }));
        const lAbort = dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'lb-abort',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            items: [{text: 'hang'}],
        }, localFallback);
        await Promise.resolve();
        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: 'lb-abort'}, localFallback);
        expect((await lAbort).response).toMatchObject({success: false, cancelled: true});

        // Queued Chrome fallback item cancelled before worker dequeues it + undefined navigator + batch abort between items.
        vi.stubGlobal('navigator', undefined);
        const qGate = deferred<void>();
        const qTranslate = vi.fn(async (data: any) => {
            if (data.text === 'first') await qGate.promise;
            return `q:${data.text}`;
        });
        const qListener = createOffscreenMessageListener({
            ...mocks,
            translate: qTranslate,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
        });
        const qPromise = dispatch({
            type: 'CHROME_TRANSLATE_BATCH',
            requestId: 'q-chrome',
            maxConcurrency: 2,
            items: [{id: 'q1', data: {text: 'first'}}, {id: 'q2', data: {text: 'second'}}],
        }, qListener);
        await vi.waitFor(() => expect(qTranslate).toHaveBeenCalledOnce());
        await dispatch({type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE, requestId: 'q2'}, qListener);
        qGate.resolve();
        expect((await qPromise).response).toMatchObject({
            success: true,
            results: [{index: 0, id: 'q1', success: true, result: 'q:first'}, {index: 1, id: 'q2', success: false, cancelled: true}],
        });
        vi.stubGlobal('navigator', {hardwareConcurrency: 0});
        const qGate2 = deferred<void>();
        qTranslate.mockImplementationOnce(async () => { await qGate2.promise; return 'done'; });
        const qAbortPromise = dispatch({
            type: 'CHROME_TRANSLATE_BATCH',
            requestId: 'q-chrome-abort',
            items: [{data: {text: 'first'}}, {data: {text: 'second'}}],
        }, qListener);
        await vi.waitFor(() => expect(qTranslate).toHaveBeenCalledTimes(2));
        await dispatch({type: OFFSCREEN_CANCEL_CHROME_TRANSLATION_MESSAGE_TYPE, requestId: 'q-chrome-abort'}, qListener);
        qGate2.resolve();
        expect((await qAbortPromise).response).toMatchObject({success: false, cancelled: true});
        vi.unstubAllGlobals();

        // Queued local fallback item cancelled before sequential loop reaches it + single-item loadMs + batch abort between items + no-loadMs item.
        const lqGate = deferred<void>();
        const lqTranslate = vi.fn(async (req: OffscreenRequestMap['LOCAL_TRANSLATION_TRANSLATE'], _s: AbortSignal, onLoad: (ms: number) => void) => {
            if (req.text !== 'no-load') onLoad(9);
            if (req.text === 'first' || req.text === 'abort-between') await lqGate.promise;
            return `lq:${req.text}`;
        });
        const lqListener = createOffscreenMessageListener({
            ...mocks,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            localTranslation: {
                translate: lqTranslate,
                prepare: vi.fn(async () => translationSnapshot()),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
        });
        expect((await dispatch({
            type: 'LOCAL_TRANSLATION_TRANSLATE',
            requestId: 'single-load',
            model,
            text: 'hi',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        }, lqListener)).response).toEqual({success: true, result: 'lq:hi', requestId: 'single-load', loadMs: 9});
        const lqPromise = dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'lq-batch',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            items: [{id: 'lq1', text: 'first'}, {id: 'lq2', text: 'second'}, {text: 'no-load'}, {text: 'third'}],
        }, lqListener);
        await vi.waitFor(() => expect(lqTranslate).toHaveBeenCalledTimes(2));
        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: 'lq2'}, lqListener);
        lqGate.resolve();
        expect((await lqPromise).response).toMatchObject({
            success: true,
            loadMs: 9,
            results: [
                {index: 0, id: 'lq1', success: true, result: 'lq:first', loadMs: 9},
                {index: 1, id: 'lq2', success: false, cancelled: true},
                {index: 2, success: true, result: 'lq:no-load'},
                {index: 3, success: true, result: 'lq:third', loadMs: 9},
            ],
        });
        const lqGate2 = deferred<void>();
        lqTranslate.mockImplementationOnce(async () => { await lqGate2.promise; return 'done'; });
        const lqAbortBetween = dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'lq-abort-between',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            items: [{text: 'abort-between'}, {text: 'never'}],
        }, lqListener);
        await vi.waitFor(() => expect(lqTranslate).toHaveBeenCalledTimes(5));
        await dispatch({type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, requestId: 'lq-abort-between'}, lqListener);
        lqGate2.resolve();
        expect((await lqAbortBetween).response).toMatchObject({success: false, cancelled: true});

        // Queued local batch item without loadMs & without id on injected translateBatch, plus loadMs when onModelLoad wasn't called.
        const noLoadInjected = createOffscreenMessageListener({
            ...mocks,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            localTranslation: {
                translate: localTranslate,
                translateBatch: vi.fn()
                    .mockResolvedValueOnce([{index: 0, success: true as const, result: 'ok-no-load'}])
                    .mockResolvedValueOnce([{index: 0, success: true as const, result: 'ok-item-load', loadMs: 33}]),
                prepare: vi.fn(async () => translationSnapshot()),
                status: vi.fn(async () => ({models: []})),
                removeModel: vi.fn(async () => undefined),
            },
        });
        expect((await dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'lb-no-load',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            items: [{text: 'x'}],
        }, noLoadInjected)).response).toEqual({success: true, requestId: 'lb-no-load', results: [{index: 0, success: true, result: 'ok-no-load'}]});
        expect((await dispatch({
            type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
            requestId: 'lb-item-load',
            model,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            items: [{text: 'y'}],
        }, noLoadInjected)).response).toEqual({success: true, requestId: 'lb-item-load', loadMs: 33, results: [{index: 0, success: true, result: 'ok-item-load', loadMs: 33}]});
    });

    it.each(['firefox', 'safari', 'chrome'] as const)('%s startOffscreenApp 按浏览器决定是否注册并清理零 IPC 页面监听', async (browser) => {
        vi.resetModules();
        vi.doMock('@/src/platform/browser/capabilities', () => ({
            browserCapabilities: {browser, manifestVersion: browser === 'chrome' ? 3 : 2},
        }));
        const status = vi.fn(async () => ({...translationSnapshot('ready'), models: []}));
        const configureNotifications = vi.fn();
        vi.doMock('@/src/features/local-translation/offscreen/translation', () => ({
            configureLocalTranslationDownloadNotifications: configureNotifications,
            disposeLocalTranslationWorker: vi.fn(),
            prepareLocalTranslationModel: vi.fn(),
            pauseLocalTranslationModelDownload: vi.fn(),
            getLocalTranslationModelStatus: status,
            removeLocalTranslationModel: vi.fn(),
            translateLocalText: vi.fn(),
        }));
        const {createExtensionPageRuntime, installExtensionPageMessageListener} = await import('@/src/platform/offscreen/extensionPageMessaging');
        const runtimeId = `router-zero-ipc-${browser}`;
        const scheme = browser === 'safari' ? 'safari-web-extension' : browser === 'firefox' ? 'moz-extension' : 'chrome-extension';
        const offscreenUrl = `${scheme}://fixture/offscreen.html`;
        const backgroundUrl = `${scheme}://fixture/background.html`;
        const page = new EventTarget() as EventTarget & ExtensionPageMessageTarget & {
            parent?: unknown;
            location?: {href: string};
        };
        const parentTarget: ExtensionPageMessageTarget = {};
        page.parent = parentTarget;
        page.location = {href: offscreenUrl};
        const parentReceived: Array<{message: unknown; sender: {id?: string; url: string}}> = [];
        const nativeReceived: unknown[] = [];
        installExtensionPageMessageListener(parentTarget, (message, sender, reply) => {
            parentReceived.push({message, sender});
            reply(undefined);
        });
        const removeListener = vi.fn();
        let runtimeListener!: (message: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean;
        const nativeSend = vi.fn((message: unknown, callback?: () => void) => {
            if (browser !== 'chrome') throw new Error(`${browser} offscreen 不应调用 chrome.runtime.sendMessage`);
            nativeReceived.push(message);
            callback?.();
        });
        vi.stubGlobal('window', page);
        vi.stubGlobal('self', page);
        vi.stubGlobal('chrome', {
            runtime: {
                id: runtimeId,
                getURL: (path: string) => `${scheme}://fixture/${path.replace(/^\//u, '')}`,
                onMessage: {
                    addListener: (fn: typeof runtimeListener) => { runtimeListener = fn; },
                    removeListener,
                },
                sendMessage: nativeSend,
                lastError: undefined,
            },
        });
        try {
            const {startOffscreenApp} = await import('@/src/app/offscreen/runtime');
            startOffscreenApp();
            if (browser === 'chrome') {
                expect(page.__fluentReadExtensionPageMessage).toBeUndefined();
                await new Promise((resolveResponse) => {
                    expect(runtimeListener({target: 'offscreen', type: 'LOCAL_TRANSLATION_STATUS'}, {id: runtimeId}, resolveResponse)).toBe(true);
                });
                await configureNotifications.mock.calls[0][0](translationSnapshot());
                expect(nativeReceived).toContainEqual({type: 'OFFSCREEN_BOOTSTRAPPED'});
                expect(nativeReceived).toContainEqual({type: 'fluentReadLocalTranslationDownloadProgress', snapshot: translationSnapshot()});
                expect(parentReceived).toHaveLength(0);
            } else {
                expect(page.__fluentReadExtensionPageMessage).toBeTypeOf('function');
                const pageRuntime = createExtensionPageRuntime(() => ({id: runtimeId}), () => page, () => backgroundUrl);
                await expect(new Promise((resolveResponse) => {
                    pageRuntime.sendMessage({target: 'offscreen', type: OFFSCREEN_READY_MESSAGE_TYPE}, resolveResponse);
                })).resolves.toEqual({success: true, ready: true});
                await new Promise((resolveResponse) => {
                    pageRuntime.sendMessage({target: 'offscreen', type: 'LOCAL_TRANSLATION_STATUS'}, resolveResponse);
                });
                await configureNotifications.mock.calls[0][0](translationSnapshot());
                expect(nativeSend).not.toHaveBeenCalled();
                expect(parentReceived).toContainEqual({
                    message: {type: 'fluentReadLocalTranslationDownloadProgress', snapshot: translationSnapshot()},
                    sender: {id: runtimeId, url: offscreenUrl},
                });
            }
            page.dispatchEvent(new Event('pagehide'));
            expect(page.__fluentReadExtensionPageMessage).toBeUndefined();
            expect(removeListener).toHaveBeenCalledWith(runtimeListener);
        } finally {
            vi.unstubAllGlobals();
            vi.doUnmock('@/src/platform/browser/capabilities');
            vi.doUnmock('@/src/features/local-translation/offscreen/translation');
            vi.resetModules();
        }
    });

    it('VIDEO_AI_STREAM_DIRECT_MEDIA 校验参数、拒绝重复流、联动 VIDEO_AI_CANCEL 中止并在 dispose 时清理', async () => {
        const disabled = createOffscreenMessageListener({
            ...mocks,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
        });
        await expect(dispatch({type: 'VIDEO_AI_STREAM_DIRECT_MEDIA'}, disabled)).resolves.toEqual({
            handled: true,
            response: {success: false, error: '直连流式视频转写未启用'},
        });

        let capturedSignal!: AbortSignal;
        let finishStream!: (val: {handled: boolean; durationMs?: number}) => void;
        const streamDirectMedia = vi.fn((_req: unknown, signal: AbortSignal) => {
            capturedSignal = signal;
            return new Promise<{handled: boolean; durationMs?: number}>((resolve) => { finishStream = resolve; });
        });
        const cancel = vi.fn(async () => undefined);
        const router = createOffscreenMessageListener({
            ...mocks,
            ttsPlayer: {play: mocks.play, stop: mocks.stop, seek: mocks.seek},
            videoAi: {
                transcribe: vi.fn(async () => ({text: ''})),
                prepare: vi.fn(async () => ({model: 'tiny' as const})),
                cancel,
                streamDirectMedia,
            },
        });

        // 参数校验分支
        for (const bad of [
            {workerStreamId: '', streamId: 's', targetTabId: 1, generation: 1, kind: 'url'},
            {workerStreamId: 'w', streamId: 's', targetTabId: -1, generation: 1, kind: 'url'},
            {workerStreamId: 'w', streamId: 's', targetTabId: 1, targetFrameId: -1, generation: 1, kind: 'url'},
            {workerStreamId: 'w', streamId: 's', targetTabId: 1, generation: 0, kind: 'url'},
            {workerStreamId: 'w', streamId: 's', targetTabId: 1, generation: 1, kind: 'bad'},
            {workerStreamId: 'w', streamId: 's', targetTabId: 1, generation: 1, kind: 'url', seekToMs: Number.NaN},
        ]) {
            const res = await dispatch({type: 'VIDEO_AI_STREAM_DIRECT_MEDIA', ...bad}, router);
            expect((res.response as {success: boolean}).success).toBe(false);
        }

        // 启动合法请求（覆盖全部可选字段与 headers 过滤）
        const pending = dispatch({
            type: 'VIDEO_AI_STREAM_DIRECT_MEDIA',
            workerStreamId: 'tab:1:s:generation:1',
            targetTabId: 1,
            targetFrameId: 2,
            streamId: 's',
            generation: 1,
            kind: 'url',
            url: 'https://video.example/a.mp4',
            candidateUrls: ['https://video.example/b.mp4', 42],
            headers: {'X-Ok': '1', 'X-Skip': 2},
            dnrAvailable: false,
            model: 'tiny',
            sourceLanguage: 'en',
            seekToMs: 1_000,
            enableVad: true,
            firstWindowMs: 4_000,
            windowMs: 25_000,
            overlapMs: 2_000,
            expectedDurationMs: 10_000,
            probeSubtitles: false,
        }, router);
        await vi.waitFor(() => expect(streamDirectMedia).toHaveBeenCalledTimes(1));
        expect(streamDirectMedia.mock.calls[0]![0]).toEqual({
            workerStreamId: 'tab:1:s:generation:1',
            targetTabId: 1,
            targetFrameId: 2,
            streamId: 's',
            generation: 1,
            kind: 'url',
            url: 'https://video.example/a.mp4',
            candidateUrls: ['https://video.example/b.mp4'],
            headers: {'X-Ok': '1'},
            dnrAvailable: false,
            model: 'tiny',
            sourceLanguage: 'en',
            seekToMs: 1_000,
            enableVad: true,
            firstWindowMs: 4_000,
            windowMs: 25_000,
            overlapMs: 2_000,
            expectedDurationMs: 10_000,
            probeSubtitles: false,
        });

        // 重复 workerStreamId 拒绝
        const dup = await dispatch({
            type: 'VIDEO_AI_STREAM_DIRECT_MEDIA',
            workerStreamId: 'tab:1:s:generation:1',
            targetTabId: 1,
            streamId: 's',
            generation: 1,
            kind: 'hls',
        }, router);
        expect(dup.response).toEqual({success: false, error: '直连流式视频转写流标识重复'});

        // VIDEO_AI_CANCEL reason='complete' 不中止；取消中止并调用 cancel
        await dispatch({type: 'VIDEO_AI_CANCEL', streamId: 'tab:1:s:generation:1', reason: 'complete'}, router);
        expect(capturedSignal.aborted).toBe(false);
        await dispatch({type: 'VIDEO_AI_CANCEL', streamId: 'tab:1:s:generation:1'}, router);
        expect(capturedSignal.aborted).toBe(true);
        expect(cancel).toHaveBeenCalledWith('tab:1:s:generation:1', 'cancel');
        finishStream({handled: false, fallbackReason: 'aborted'} as never);
        expect((await pending).response).toEqual({success: true, handled: false, fallbackReason: 'aborted'});

        // dispose() 中止活跃流
        const pending2 = dispatch({
            type: 'VIDEO_AI_STREAM_DIRECT_MEDIA',
            workerStreamId: 'tab:1:s2:generation:1',
            targetTabId: 1,
            streamId: 's2',
            generation: 1,
            kind: 'bilibili-dash',
            candidateUrls: ['https://a.bilivideo.com/1.m4s'],
        }, router);
        await vi.waitFor(() => expect(streamDirectMedia).toHaveBeenCalledTimes(2));
        const sig2 = capturedSignal;
        router.dispose();
        expect(sig2.aborted).toBe(true);
        finishStream({handled: true, durationMs: 1_000});
        await pending2;
    });
});
