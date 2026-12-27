import {afterEach, describe, expect, it, vi} from 'vitest';
import {withImageSourceAuthorization, IMAGE_SOURCE_VALIDATION_MESSAGE_TYPE} from '@/src/features/image-translation/content/sourceAuthorization';
import {
    canUseImageReferrer,
    isImageReferrerEligible,
    isMangaLibImageReferrerEligible,
    isPixivImageReferrerEligible,
    isRemoteImageForbiddenError,
    resolveFallbackImageReferrer,
    resolveImageReferrer,
    withFallbackImageReferrer,
    withImageReferrer,
    withPixivImageReferrer,
} from '@/src/features/image-translation/background/pixivImageReferrer';
import {createImageSourceVerifier, imageTranslationSourceTransport} from '@/src/features/image-translation/background/offscreenAdapter';
import {createImageTranslationBackgroundHandlers, IMAGE_FETCH_MESSAGE_TYPE, IMAGE_CANCEL_MESSAGE_TYPE, IMAGE_TRANSLATE_MESSAGE_TYPE} from '@/src/features/image-translation/background/handlers';

const url = 'https://z-cdn-media.chatglm.cn/article/chart.png';
const documentUrl = 'https://z.ai/blog/article';
const deferred = <T>() => {let resolve!: (value: T) => void; const promise = new Promise<T>(yes => {resolve = yes;}); return {promise, resolve};};

function pageFixture() {
    const listeners = new Set<(...args: any[]) => boolean>();
    const addListener = vi.fn(listener => listeners.add(listener));
    const removeListener = vi.fn(listener => listeners.delete(listener));
    const document = {URL: documentUrl};
    const attributes = {src: url, srcset: null, sizes: null};
    const image = {src: url, currentSrc: '', isConnected: true, ownerDocument: document, getAttribute: (name: keyof typeof attributes) => attributes[name]} as unknown as HTMLImageElement;
    vi.stubGlobal('document', document);
    vi.stubGlobal('browser', {runtime: {id: 'fluentread-id', onMessage: {addListener, removeListener}}});
    const challenge = (requestId: string, extra = {}, sender: {id: string; tab?: unknown} = {id: 'fluentread-id'}) => {
        const respond = vi.fn();
        for (const listener of listeners) listener({type: IMAGE_SOURCE_VALIDATION_MESSAGE_TYPE, requestId, url, documentUrl, ...extra}, sender, respond);
        return respond;
    };
    return {listeners, addListener, removeListener, document, attributes, image, challenge};
}

afterEach(() => vi.unstubAllGlobals());

describe('跨域图片读取任务的页面授权', () => {
    it('同文档翻页允许浏览器 sender 的初始路径，仍拒绝跨源、换文档和请求期间再次导航',async()=>{
        const env=pageFixture();env.document.URL='https://globalcomix.com/read/chapter/3';
        await withImageSourceAuthorization(env.image,url,undefined,async id=>{
            expect(env.challenge(id,{documentUrl:'https://globalcomix.com/read/chapter/1'})).toHaveBeenCalledWith({valid:true});
            for(const documentUrl of [null,'invalid','https://other.example/read/chapter/1','http://globalcomix.com/read/chapter/1','https://globalcomix.com:444/read/chapter/1'])expect(env.challenge(id,{documentUrl})).toHaveBeenCalledWith({valid:false});
            Object.assign(env.image,{ownerDocument:{URL:env.document.URL}});expect(env.challenge(id,{documentUrl:env.document.URL})).toHaveBeenCalledWith({valid:false});
            Object.assign(env.image,{ownerDocument:env.document});vi.stubGlobal('document',{URL:env.document.URL});expect(env.challenge(id,{documentUrl:env.document.URL})).toHaveBeenCalledWith({valid:false});
            vi.stubGlobal('document',env.document);env.document.URL='https://globalcomix.com/read/chapter/4';expect(env.challenge(id,{documentUrl:'https://globalcomix.com/read/chapter/1'})).toHaveBeenCalledWith({valid:false});
        });
        expect(env.listeners.size).toBe(0);
    });
    it('本地文件只允许相同完整地址，损坏的文档地址不能匹配其他来源',async()=>{
        const env=pageFixture();env.document.URL='file:///tmp/manga.html';
        await withImageSourceAuthorization(env.image,url,undefined,async id=>{
            expect(env.challenge(id,{documentUrl:env.document.URL})).toHaveBeenCalledWith({valid:true});
            expect(env.challenge(id,{documentUrl:'file:///tmp/another.html'})).toHaveBeenCalledWith({valid:false});
        });
        env.document.URL='invalid';await withImageSourceAuthorization(env.image,url,undefined,async id=>{
            expect(env.challenge(id,{documentUrl:'https://other.example/'})).toHaveBeenCalledWith({valid:false});
        });
    });
    it('Pixiv 临时规则精确绑定图片及扩展发起者，不触碰宿主请求；成功和失败都移除', async () => {
        const api={updateSessionRules:vi.fn().mockResolvedValue(undefined)},operation=vi.fn().mockResolvedValue('image');
        const source='https://i.pximg.net/img-original/123_p0.jpg?a=1&b=2';
        await expect(withPixivImageReferrer(source,'https://www.pixiv.net/artworks/123#1',operation,api,'own-extension')).resolves.toBe('image');
        const rule=api.updateSessionRules.mock.calls[0][0].addRules[0];
        expect(rule.condition.initiatorDomains).toEqual(['own-extension']);expect(new RegExp(rule.condition.regexFilter).test(source)).toBe(true);
        expect(new RegExp(rule.condition.regexFilter).test(source+'extra')).toBe(false);
        expect(rule.action.requestHeaders).toEqual([{header:'Referer',operation:'set',value:'https://www.pixiv.net/'}]);
        expect(api.updateSessionRules).toHaveBeenLastCalledWith({removeRuleIds:[rule.id]});
        operation.mockRejectedValueOnce(new Error('network failed'));
        await expect(withPixivImageReferrer(source,'https://pixiv.net/en/artworks/123/',operation,api,'own-extension')).rejects.toThrow('network failed');
        expect(api.updateSessionRules).toHaveBeenCalledTimes(4);
    });
    it('没有伪造来源、没有 API 或其他站点时不安装规则；并发请求串行取得临时规则', async () => {
        const api={updateSessionRules:vi.fn().mockResolvedValue(undefined)},operation=vi.fn().mockResolvedValue('image');
        const source='https://i.pximg.net/img-original/123_p0.jpg';
        for(const page of [undefined,'invalid','http://pixiv.net/artworks/123','https://pixiv.net.attacker.test/artworks/123','https://pixiv.net/']) await withPixivImageReferrer(source,page,operation,api,'own');
        for(const image of ['http://i.pximg.net/a.jpg','https://other.net/a.jpg','https://i.pximg.net:123/a.jpg','https://u@i.pximg.net/a.jpg','https://:p@i.pximg.net/a.jpg']) await withPixivImageReferrer(image,'https://pixiv.net/artworks/123',operation,api,'own');
        expect(api.updateSessionRules).not.toHaveBeenCalled();
        vi.stubGlobal('browser',{runtime:{id:'own'},declarativeNetRequest:undefined});await withPixivImageReferrer(source,'https://pixiv.net/artworks/123',operation);
        vi.stubGlobal('browser',{runtime:{getURL:()=> 'moz-extension://own-uuid/'},declarativeNetRequest:api});const pending=deferred<string>();
        const first=withPixivImageReferrer(source,'https://pixiv.net/artworks/123',()=>pending.promise);
        const second=withPixivImageReferrer(source+'?page=2','https://pixiv.net/artworks/123',operation);
        for(let i=0;i<8;i++)await Promise.resolve();expect(api.updateSessionRules).toHaveBeenCalledTimes(1);
        pending.resolve('first');await first;await second;expect(api.updateSessionRules).toHaveBeenCalledTimes(4);
        api.updateSessionRules.mockRejectedValueOnce(new Error('permission'));await expect(withPixivImageReferrer(source,'https://pixiv.net/artworks/123',operation,api,'own')).rejects.toThrow('permission');
    });
    it('MangaLib 官方图片 CDN 预置站内 Referer，保留双斜杠路径且拒绝冒充或异常地址', async () => {
        const mangalibPage = 'https://mangalib.me/ru/281000--jeonjik-moksaga-isegye-eseo-saraganeun-beop/read/v1/c1';
        const doubleSlashUrl = 'https://img3.cdnlibs.org//manga/jeonjik-moksaga-isegye-eseo-saraganeun-beop/chapters/4920832/414bde36-3f93-49ee-96c9-a4202b3e6253.png';
        for (const cdnUrl of [
            doubleSlashUrl,
            'https://img2.imglib.info/manga/demo/1.jpg',
            'https://img3.cdnrulib.link/manga/demo/1.jpg',
            'https://crops.mangalib.me/manga/demo/1.jpg',
            'https://img1.imgslib.link/manga/demo/1.jpg',
            'https://img2.mixlib.me/manga/demo/1.jpg',
        ]) {
            expect(isMangaLibImageReferrerEligible(cdnUrl, mangalibPage)).toBe(true);
            expect(resolveImageReferrer(cdnUrl, mangalibPage)).toBe('https://mangalib.me/');
            expect(isImageReferrerEligible(cdnUrl, mangalibPage)).toBe(true);
        }
        for (const page of [
            undefined,
            'invalid',
            'http://mangalib.me/ru/1--a/read/v1/c1',
            'https://mangalib.me:8443/ru/1--a/read/v1/c1',
            'https://u@mangalib.me/ru/1--a/read/v1/c1',
            'https://:p@mangalib.me/ru/1--a/read/v1/c1',
            'https://mangalib.me.attacker.test/ru/1--a/read/v1/c1',
        ]) {
            expect(isMangaLibImageReferrerEligible(doubleSlashUrl, page)).toBe(false);
        }
        for (const image of [
            'http://img3.cdnlibs.org/a.png',
            'https://img3.cdnlibs.org:444/a.png',
            'https://u@img3.cdnlibs.org/a.png',
            'https://:p@img3.cdnlibs.org/a.png',
            'https://other.example/a.png',
        ]) {
            expect(isMangaLibImageReferrerEligible(image, mangalibPage)).toBe(false);
        }
        const api = {updateSessionRules: vi.fn().mockResolvedValue(undefined)};
        const operation = vi.fn().mockResolvedValue('mangalib-image');
        await expect(withImageReferrer(`${doubleSlashUrl}#frag`, mangalibPage, operation, api, 'own-extension')).resolves.toBe('mangalib-image');
        const rule = api.updateSessionRules.mock.calls[0][0].addRules[0];
        expect(rule.action.requestHeaders).toEqual([{header: 'Referer', operation: 'set', value: 'https://mangalib.me/'}]);
        expect(new RegExp(rule.condition.regexFilter).test(doubleSlashUrl)).toBe(true);
        expect(new RegExp(rule.condition.regexFilter).test(`${doubleSlashUrl}#frag`)).toBe(false);
        expect(api.updateSessionRules).toHaveBeenLastCalledWith({removeRuleIds: [rule.id]});
        expect(resolveImageReferrer(doubleSlashUrl, 'https://other.example/')).toBeNull();
        expect(isImageReferrerEligible(doubleSlashUrl, 'https://other.example/')).toBe(false);
        await expect(withImageReferrer(doubleSlashUrl, 'https://other.example/', operation, api, 'own-extension')).resolves.toBe('mangalib-image');
        expect(api.updateSessionRules).toHaveBeenCalledTimes(2);
    });
    it('403 回退仅使用公网 HTTPS 页面源站作为 Referer，校验 403 错误与 DNR 可用性', async () => {
        expect(resolveFallbackImageReferrer('https://cdn.example.net/img/1.png', 'https://reader.example.org/chapter/1?token=secret#p2'))
            .toBe('https://reader.example.org/');
        for (const [image, page] of [
            ['https://cdn.example.net/img/1.png', undefined],
            ['https://cdn.example.net/img/1.png', 'invalid'],
            ['https://cdn.example.net/img/1.png', 'http://reader.example.org/chapter/1'],
            ['https://cdn.example.net/img/1.png', 'file:///tmp/manga.html'],
            ['https://cdn.example.net/img/1.png', 'chrome-extension://id/page.html'],
            ['https://cdn.example.net/img/1.png', 'https://localhost/read'],
            ['https://cdn.example.net/img/1.png', 'https://127.0.0.1/read'],
            ['https://cdn.example.net/img/1.png', 'https://reader.example.org:8443/read'],
            ['https://cdn.example.net/img/1.png', 'https://u@reader.example.org/read'],
            ['http://cdn.example.net/img/1.png', 'https://reader.example.org/chapter/1'],
        ] as const) {
            expect(resolveFallbackImageReferrer(image, page)).toBeNull();
        }
        expect(isRemoteImageForbiddenError(new Error('图片服务器返回 403'))).toBe(true);
        expect(isRemoteImageForbiddenError(new Error('图片服务器返回 404'))).toBe(false);
        expect(isRemoteImageForbiddenError('图片服务器返回 403')).toBe(false);
        expect(canUseImageReferrer({updateSessionRules: vi.fn()})).toBe(true);
        vi.stubGlobal('browser', {declarativeNetRequest: undefined});
        expect(canUseImageReferrer()).toBe(false);
        const api = {updateSessionRules: vi.fn().mockResolvedValue(undefined)};
        vi.stubGlobal('browser', {declarativeNetRequest: api});
        expect(canUseImageReferrer()).toBe(true);
        const operation = vi.fn().mockResolvedValue('fallback-image');
        await expect(withFallbackImageReferrer('https://cdn.example.net/img/1.png', 'https://reader.example.org/chapter/1?a=1', operation, api, 'own-extension'))
            .resolves.toBe('fallback-image');
        expect(api.updateSessionRules.mock.calls[0][0].addRules[0].action.requestHeaders)
            .toEqual([{header: 'Referer', operation: 'set', value: 'https://reader.example.org/'}]);
        expect(api.updateSessionRules).toHaveBeenLastCalledWith({removeRuleIds: [2_001_460]});
    });
    it('独立 requestId 只匹配本扩展后台，读取结束即清理监听器', async () => {
        const env = pageFixture(); const wait = deferred<string>(); let id = '';
        const pending = withImageSourceAuthorization(env.image, url, undefined, requestId => {id = requestId; return wait.promise;});
        expect(id).toMatch(/^image-source-/);
        expect(env.challenge(id)).toHaveBeenCalledWith({valid: true});
        for (const [extra, sender] of [[{type: 'other'}, {id: 'fluentread-id'}], [{requestId: 'wrong'}, {id: 'fluentread-id'}], [{}, {id: 'other'}], [{}, {id: 'fluentread-id', tab: {id: 1}}]] as const) {
            expect(env.challenge(id, extra, sender)).not.toHaveBeenCalled();
        }
        const respond = vi.fn();
        const listener = [...env.listeners][0];
        for (const invalid of [null, 'not a message']) expect(listener(invalid, {}, respond)).toBe(false);
        expect(respond).not.toHaveBeenCalled();
        wait.resolve('data:image/png,image');
        await expect(pending).resolves.toBe('data:image/png,image');
        expect(env.listeners.size).toBe(0); expect(env.removeListener).toHaveBeenCalledOnce();
        expect(env.challenge(id)).not.toHaveBeenCalled();
    });

    it('HTTP 页面没有 randomUUID 时使用随机字节，仍建立独立图片任务授权', async () => {
        const env = pageFixture(); const getRandomValues = vi.fn((buffer: Uint32Array) => {buffer.set([1, 2, 3, 4]); return buffer;});
        vi.stubGlobal('crypto', {getRandomValues});
        await withImageSourceAuthorization(env.image, url, undefined, async id => {
            expect(id).toBe('image-source-1-2-3-4'); expect(env.challenge(id)).toHaveBeenCalledWith({valid: true});
        });
        expect(getRandomValues).toHaveBeenCalledOnce(); expect(env.listeners.size).toBe(0);
    });

    it('换图、响应式资源变化、移除、导航和错误来源不能继续取得授权', async () => {
        const env = pageFixture();
        await withImageSourceAuthorization(env.image, url, undefined, async id => {
            expect(env.challenge(id, {url: 'https://other.example.com/a.png'})).toHaveBeenCalledWith({valid: false});
            expect(env.challenge(id, {documentUrl: 'https://other.example.com/'})).toHaveBeenCalledWith({valid: false});
            Object.assign(env.image, {currentSrc: url});
            expect(env.challenge(id)).toHaveBeenCalledWith({valid: true});
            Object.assign(env.image, {currentSrc: 'https://other.example.com/a.png'});
            expect(env.challenge(id)).toHaveBeenCalledWith({valid: false});
            Object.assign(env.image, {currentSrc: url});
            env.attributes.srcset = 'changed' as never;
            expect(env.challenge(id)).toHaveBeenCalledWith({valid: false});
            env.attributes.srcset = null;
            Object.assign(env.image, {isConnected: false});
            expect(env.challenge(id)).toHaveBeenCalledWith({valid: false});
            Object.assign(env.image, {isConnected: true}); env.document.URL = 'https://z.ai/next';
            expect(env.challenge(id)).toHaveBeenCalledWith({valid: false});
        });
        expect(env.listeners.size).toBe(0);
    });

    it('预取消不发请求，处理中取消立即撤销授权，失败也清理资源', async () => {
        const env = pageFixture(); const controller = new AbortController(); controller.abort(); const operation = vi.fn();
        await expect(withImageSourceAuthorization(env.image, url, controller.signal, operation)).rejects.toMatchObject({name: 'AbortError'});
        expect(operation).not.toHaveBeenCalled(); expect(env.addListener).not.toHaveBeenCalled();
        const active = new AbortController(); const wait = deferred<void>(); let listener: (...args: any[]) => boolean; let id = '';
        const pending = withImageSourceAuthorization(env.image, url, active.signal, requestId => {id = requestId; listener = [...env.listeners][0]; return wait.promise;});
        active.abort(); expect(env.listeners.size).toBe(0);
        const respond = vi.fn(); listener!({type: IMAGE_SOURCE_VALIDATION_MESSAGE_TYPE, requestId: id, url, documentUrl}, {id: 'fluentread-id'}, respond);
        expect(respond).toHaveBeenCalledWith({valid: false});
        wait.resolve(); await pending;
        await expect(withImageSourceAuthorization(env.image, url, undefined, async () => {throw new Error('read failed');})).rejects.toThrow('read failed');
        expect(env.listeners.size).toBe(0);
    });
});

describe('后台跨域图片来源复核', () => {
    const owner = {sender: {tab: {id: 7}, frameId: 3, url: documentUrl}};
    const options = () => ({requestId: 'source-request', signal: new AbortController().signal, timeoutMs: 1000});
    it('核验真实 sender 的同一 frame、document 与 requestId，生产适配器沿用同一约束', async () => {
        const send = vi.fn(async (_tabId: number, _message: object, _options: {frameId: number}) => ({valid: true})); const verify = createImageSourceVerifier(send); const request = options();
        await verify(url, request, owner);
        expect(send).toHaveBeenCalledWith(7, {type: IMAGE_SOURCE_VALIDATION_MESSAGE_TYPE, requestId: request.requestId, url, documentUrl}, {frameId: 3});
        await verify(url, request, {sender: {tab: {id: 0}, url: 'file:///tmp/page.html'}});
        expect(send.mock.calls[1][2]).toEqual({frameId: 0});
        vi.stubGlobal('browser', {tabs: {sendMessage: send}});
        await imageTranslationSourceTransport.assertImageSource(url, request, owner);
        expect(send).toHaveBeenCalledTimes(3);
    });
    it('扩展 UI、无来源、非法 tab/frame、拒绝或过期响应均不能授权', async () => {
        const send = vi.fn(async (_tabId: number, _message: object, _options: {frameId: number}) => ({valid: true})); const verify = createImageSourceVerifier(send);
        for (const context of [{}, {sender: {}}, {sender: {tab: {id: NaN}, url: documentUrl}}, {sender: {tab: {id: -1}, url: documentUrl}}, {sender: {tab: {id: 7}, frameId: -1, url: documentUrl}}, {sender: {tab: {id: 7}, url: 'chrome-extension://id/popup.html'}}, {sender: {tab: {id: 7}}}]) {
            await expect(verify(url, options(), context)).rejects.toThrow('未授权');
        }
        expect(send).not.toHaveBeenCalled();
        for (const response of [null, false, {}, {valid: false}, {valid: 'true'}]) {
            send.mockResolvedValueOnce(response as never);
            await expect(verify(url, options(), owner)).rejects.toThrow('已失效');
        }
        send.mockRejectedValueOnce(new Error('no receiving end'));
        await expect(verify(url, options(), owner)).rejects.toThrow('已失效');
    });
    it('复核前或等待回复期间取消，不能继续读取图片', async () => {
        const controller = new AbortController(); controller.abort(); const send = vi.fn(async (_tabId: number, _message: object, _options: {frameId: number}) => ({valid: true}));
        const verify = createImageSourceVerifier(send);
        await expect(verify(url, {...options(), signal: controller.signal}, owner)).rejects.toThrow('取消');
        expect(send).not.toHaveBeenCalled();
        const active = new AbortController(); send.mockImplementationOnce(async () => {active.abort(); return {valid: true};});
        await expect(verify(url, {...options(), signal: active.signal}, owner)).rejects.toThrow('取消');
    });

    it('图片 handler 先完成来源核验，缺少授权或已取消时不调用 Offscreen', async () => {
        const verify = vi.fn(async (_url: string, _options: unknown, _context: unknown) => {}); const fetchImage = vi.fn(async () => 'data:image/png,image');
        const dependencies = {assertLanguagesDownloaded: async () => {}, translateImage: async () => ({}), fetchImage, assertImageSource: verify,
            getTranslationService: () => 'google', supportsBatchTranslation: () => false, translateTexts: async () => '', downloadLanguages: async () => {}, markLanguagesDownloaded: async () => []};
        const handlers = createImageTranslationBackgroundHandlers(dependencies);
        const request = {type: IMAGE_FETCH_MESSAGE_TYPE, url, requestId: 'task'} as const;
        const handler = handlers.find(item => item.type === IMAGE_FETCH_MESSAGE_TYPE)!;
        const forged = {...request, documentUrl: 'https://www.pixiv.net/artworks/123'};
        await expect(handler.handle(forged, owner)).resolves.toEqual({success: true, image: 'data:image/png,image'});
        expect(verify).toHaveBeenCalledWith(url, expect.objectContaining({requestId: 'task'}), owner);
        expect(fetchImage).toHaveBeenCalledWith(url, expect.objectContaining({documentUrl}));
        fetchImage.mockClear(); verify.mockRejectedValueOnce(new Error('未授权'));
        await expect(handler.handle({...request, requestId: 'denied'}, owner)).rejects.toThrow('未授权');
        expect(fetchImage).not.toHaveBeenCalled();
        const {assertImageSource: _verify, ...missing} = dependencies;
        const unverified = createImageTranslationBackgroundHandlers(missing).find(item => item.type === IMAGE_FETCH_MESSAGE_TYPE)!;
        await expect(unverified.handle(request)).rejects.toThrow('未授权');
        verify.mockImplementationOnce(async () => {await handlers.find(item => item.type === IMAGE_CANCEL_MESSAGE_TYPE)!.handle({type: IMAGE_CANCEL_MESSAGE_TYPE, requestId: 'cancelled'});});
        await expect(handler.handle({...request, requestId: 'cancelled'}, owner)).rejects.toThrow('取消');
        expect(fetchImage).not.toHaveBeenCalled();
    });

    it('Pixiv 本地 PaddleOCR 直传 srcUrl 时先带真实来源预取 data URL，避免 403', async () => {
        const pixivUrl = 'https://i.pximg.net/img-original/123_p0.jpg';
        const pixivPage = 'https://www.pixiv.net/artworks/123';
        expect(isPixivImageReferrerEligible(pixivUrl, pixivPage)).toBe(true);
        expect(isPixivImageReferrerEligible(url, documentUrl)).toBe(false);
        const fetchImage = vi.fn(async () => 'data:image/png;base64,pixiv');
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,done', lines: []}));
        const assertImageSource = vi.fn(async () => {});
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage,
            fetchImage,
            assertImageSource,
            getImageOcrEngine: () => 'paddle',
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            translateTexts: async () => '',
            downloadLanguages: async () => {},
            markLanguagesDownloaded: async () => [],
        });
        const translateHandler = handlers.find(item => item.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!;
        await expect(translateHandler.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: pixivUrl,
            sourceLanguage: 'ja',
            requestId: 'pixiv-local-1',
        }, {sender: {tab: {id: 7}, frameId: 0, url: pixivPage}})).resolves.toMatchObject({success: true, image: 'data:image/png;base64,done'});
        expect(fetchImage).toHaveBeenCalledWith(pixivUrl, expect.objectContaining({documentUrl: pixivPage}));
        expect(translateImage).toHaveBeenCalledWith('data:image/png;base64,pixiv', 'ja', '', expect.not.objectContaining({url: pixivUrl}));

        // Hybrid 模式下本地 Pixiv 预取后，post-local hybrid-b 回退调用 Vision 时复用 fetchedImage，不重复 fetch
        fetchImage.mockClear();
        translateImage.mockReset();
        translateImage.mockResolvedValueOnce({
            image: 'data:image/png;base64,local-low-conf',
            ocrConfidence: 0.4,
            lines: [{text: 'hello', bbox: {x0: 10, y0: 10, x1: 100, y1: 40}}],
        } as never);
        const hybridHandlers = createImageTranslationBackgroundHandlers({
            translateImage,
            fetchImage,
            assertImageSource,
            getImageOcrEngine: () => 'hybrid',
            isVisionOcrConfigured: () => true,
            isPrivacyImageAllowed: () => true,
            translateWithVision: vi.fn(async () => ({
                mode: 'translate' as const, service: 'openai', model: 'gpt-4.1-mini', cacheKey: 'k', cached: false, regions: [], droppedCount: 0,
            })),
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            translateTexts: async () => '',
            downloadLanguages: async () => {},
            markLanguagesDownloaded: async () => [],
        });
        await hybridHandlers.find(item => item.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: pixivUrl,
            sourceLanguage: 'en',
            requestId: 'pixiv-hybrid-reuse',
        }, {sender: {tab: {id: 7}, frameId: 0, url: pixivPage}});
        expect(fetchImage).toHaveBeenCalledTimes(1);
    });

    it('MangaLib 预置预取及未知 CDN 403 后带源站 Referer 重试，非 403/取消/非公网来源不重试', async () => {
        const mangalibPage = 'https://mangalib.me/ru/281000--demo/read/v1/c1';
        const mangalibUrl = 'https://img3.cdnlibs.org//manga/demo/chapters/1/page.png';
        const fetchImage = vi.fn(async () => 'data:image/jpeg;base64,mangalib');
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,done', lines: []}));
        const assertImageSource = vi.fn(async () => {});
        const baseDeps = {
            translateImage,
            fetchImage,
            assertImageSource,
            getImageOcrEngine: () => 'paddle' as const,
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            translateTexts: async () => '',
            downloadLanguages: async () => {},
            markLanguagesDownloaded: async () => [],
        };
        const handler = createImageTranslationBackgroundHandlers(baseDeps)
            .find(item => item.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!;
        await expect(handler.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: mangalibUrl,
            sourceLanguage: 'en',
            requestId: 'mangalib-local-1',
        }, {sender: {tab: {id: 7}, frameId: 0, url: mangalibPage}})).resolves.toMatchObject({success: true, image: 'data:image/png;base64,done'});
        expect(fetchImage).toHaveBeenCalledWith(mangalibUrl, expect.objectContaining({documentUrl: mangalibPage}));
        expect(translateImage).toHaveBeenCalledWith('data:image/jpeg;base64,mangalib', 'en', '', expect.not.objectContaining({url: mangalibUrl}));

        // 未知 CDN 返回 403 时，改为 forceReferrer 预取并去掉 url/sourceAuth 重试 translateImage
        fetchImage.mockClear();
        translateImage.mockReset();
        const unknownUrl = 'https://cdn.unknown-manga.example.net/page-1.jpg';
        const unknownPage = 'https://unknown-manga.example.org/read/1';
        translateImage
            .mockRejectedValueOnce(new Error('图片服务器返回 403'))
            .mockResolvedValueOnce({image: 'data:image/png;base64,retried', lines: []});
        fetchImage.mockResolvedValueOnce('data:image/jpeg;base64,with-referrer');
        await expect(handler.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: unknownUrl,
            sourceAuth: 'image-source-1',
            sourceLanguage: 'en',
            requestId: 'unknown-403-retry',
        }, {sender: {tab: {id: 7}, frameId: 0, url: unknownPage}})).resolves.toMatchObject({success: true, image: 'data:image/png;base64,retried'});
        expect(fetchImage).toHaveBeenCalledWith(unknownUrl, expect.objectContaining({documentUrl: unknownPage, forceReferrer: true}));
        expect(translateImage).toHaveBeenNthCalledWith(2, 'data:image/jpeg;base64,with-referrer', 'en', '', expect.not.objectContaining({url: unknownUrl, sourceAuth: 'image-source-1'}));

        // 非 403 错误不重试
        fetchImage.mockClear();
        translateImage.mockReset().mockRejectedValueOnce(new Error('图片服务器返回 404'));
        await expect(handler.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: unknownUrl,
            sourceLanguage: 'en',
            requestId: 'unknown-404-no-retry',
        }, {sender: {tab: {id: 7}, frameId: 0, url: unknownPage}})).rejects.toThrow('图片服务器返回 404');
        expect(fetchImage).not.toHaveBeenCalled();

        // 非公网来源（file://）不重试
        translateImage.mockReset().mockRejectedValueOnce(new Error('图片服务器返回 403'));
        await expect(handler.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: unknownUrl,
            sourceLanguage: 'en',
            requestId: 'file-403-no-retry',
        }, {sender: {tab: {id: 7}, frameId: 0, url: 'file:///tmp/page.html'}})).rejects.toThrow('图片服务器返回 403');
        expect(fetchImage).not.toHaveBeenCalled();

        // 执行期间取消时不重试
        const abortHandlers = createImageTranslationBackgroundHandlers({
            ...baseDeps,
            translateImage: vi.fn(async () => {
                await abortHandlers.find(item => item.type === IMAGE_CANCEL_MESSAGE_TYPE)!
                    .handle({type: IMAGE_CANCEL_MESSAGE_TYPE, requestId: 'aborted-403-no-retry'});
                throw new Error('图片服务器返回 403');
            }),
        });
        await expect(abortHandlers.find(item => item.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: unknownUrl,
            sourceLanguage: 'en',
            requestId: 'aborted-403-no-retry',
        }, {sender: {tab: {id: 7}, frameId: 0, url: unknownPage}})).rejects.toThrow('取消');
        expect(fetchImage).not.toHaveBeenCalled();
    });

    it('清理失效扩展上下文时不覆盖原始错误，断连重试旋转 requestId 仍按 sourceAuth 复核来源', async () => {
        const env = pageFixture();
        env.removeListener.mockImplementationOnce(() => {throw new Error('Extension context invalidated.');});
        const ac = new AbortController();
        await expect(withImageSourceAuthorization(env.image, url, ac.signal, async () => {
            throw new Error('original transport error');
        })).rejects.toThrow('original transport error');
        expect(() => ac.abort()).not.toThrow();

        const verify = vi.fn(async () => {});
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage: async () => ({image: 'data:image/png;base64,ok', lines: []}),
            fetchImage: async () => 'data:image/png;base64,src',
            assertImageSource: verify,
            getImageOcrEngine: () => 'paddle',
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            translateTexts: async () => '',
            downloadLanguages: async () => {},
            markLanguagesDownloaded: async () => [],
        });
        await handlers.find(item => item.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: url,
            sourceAuth: 'image-source-original',
            sourceLanguage: 'en',
            requestId: 'image-retry-rotated',
        }, owner);
        expect(verify).toHaveBeenCalledWith(url, expect.objectContaining({requestId: 'image-source-original'}), owner);
    });
});
