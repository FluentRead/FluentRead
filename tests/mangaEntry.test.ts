import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';

const mocks = vi.hoisted(() => ({
    config: {on: true, disableImageTranslator: true, disableFloatingBall: true, floatingBallDisabledDomains: [] as string[], imageTranslationMangaEnabled: true,
        imageTranslationMangaPromptEnabled: true, imageTranslationMangaDownloadConfirmed: false,
        imageTranslationMangaSites: [] as unknown[], imageTranslationMangaPrefetchPages:3, animations:false, from: 'auto', to: 'zh-Hans', imageTranslationService: '',theme:'auto'},
    create: vi.fn(), status: vi.fn(), toggle: vi.fn(), retryFailed: vi.fn(), subscribe: vi.fn(), persist: vi.fn(), send: vi.fn(),
    stopStatus: vi.fn(), stopConfig: vi.fn(), listReading:vi.fn(), readReading:vi.fn(), observeReading:vi.fn(), registerHost:vi.fn(), releaseHost:vi.fn(), registerOpener:vi.fn(), stopOpener:vi.fn(),
}));
vi.mock('@/src/platform/shadow-ui', () => ({createVueShadowUi: mocks.create}));
vi.mock('@/src/services/config/store', () => ({config: mocks.config, subscribeConfig: mocks.subscribe, requestConfigPatch: mocks.persist}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: mocks.send}}}));
vi.mock('@/src/features/image-translation/content/runtime', () => ({subscribeMangaTranslation: mocks.status, toggleMangaTranslation: mocks.toggle, retryFailedMangaTranslation: mocks.retryFailed,
    getMangaReadingCandidates:mocks.listReading,readMangaReadingCandidate:mocks.readReading,observeMangaReadingCandidate:mocks.observeReading,registerMangaReadingOverlayHost:mocks.registerHost,registerMangaReadingOpener:mocks.registerOpener}));
vi.mock('@/src/features/image-translation/ui/MangaEntry.vue', () => ({default: {name: 'MangaEntry'}}));
import {isImageTranslatorNeeded, isMangaReaderPage, mountMangaEntry, openMangaEntry, openMangaReading, subscribeMangaReading, unmountMangaEntry} from '@/src/features/image-translation/content/mangaEntry';

const href = 'https://mangaplus.shueisha.co.jp/viewer/1024050';
const deferred = () => {let resolve!: (value: any) => void, reject!: (reason:unknown)=>void;const promise = new Promise<any>((yes,no) => {resolve = yes;reject=no;});return {promise, resolve,reject};};
const props = () => mocks.create.mock.calls.at(-1)![1].props;
beforeEach(() => {
    vi.clearAllMocks();
    const dom = parseHTML('<html><body></body></html>');vi.stubGlobal('document', dom.document);vi.stubGlobal('Event', dom.window.Event);
    vi.stubGlobal('location', {href});
    Object.assign(mocks.config, {on: true, disableImageTranslator: true, disableFloatingBall: true, floatingBallDisabledDomains: [], imageTranslationMangaEnabled: true,
        imageTranslationMangaPromptEnabled: true, imageTranslationMangaDownloadConfirmed: false, imageTranslationMangaSites: [], from: 'auto', to: 'zh-Hans', imageTranslationService: '',theme:'auto'});
    mocks.subscribe.mockReturnValue(mocks.stopConfig);mocks.status.mockReturnValue(mocks.stopStatus);
    mocks.registerHost.mockReturnValue(mocks.releaseHost);
    mocks.registerOpener.mockReturnValue(mocks.stopOpener);
    mocks.create.mockResolvedValue({remove: vi.fn(), mounted: {instance: {open: vi.fn()}}});
    mocks.send.mockResolvedValue({success: true, ready: true, inpaintingReady: true});
});
afterEach(() => {unmountMangaEntry();vi.unstubAllGlobals();});

describe('独立漫画入口所有权和配置端口', () => {
    it('releases a successor activation after cleanup synchronously remounts a pending entry',async()=>{
        const first=deferred(),second=deferred();mocks.create.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        const old=mountMangaEntry({} as never);let successor:Promise<void>|undefined;
        await vi.waitFor(()=>expect(mocks.create).toHaveBeenCalledOnce());
        mocks.stopOpener.mockImplementationOnce(()=>{unmountMangaEntry();successor=mountMangaEntry({} as never);});
        unmountMangaEntry();first.resolve({remove:vi.fn()});second.resolve({remove:vi.fn(),mounted:{instance:{open:vi.fn()}}});await old;await successor;
        unmountMangaEntry();expect(mocks.stopOpener).toHaveBeenCalledTimes(2);expect(mocks.stopConfig).toHaveBeenCalledTimes(2);expect(mocks.stopStatus).toHaveBeenCalledTimes(2);
    });
    it('registered reading opener preserves an already open panel and is removed with its owner', async () => {
        const target=document.createElement('button');document.body.append(target);
        const openReading=vi.fn().mockResolvedValue(true),closeReading=vi.fn();
        mocks.create.mockResolvedValueOnce({remove:vi.fn(),mounted:{instance:{openReading,closeReading}}});
        await mountMangaEntry({} as never);
        mocks.status.mock.calls[0][0]({available:true,active:true,pending:false,errors:0});
        const event={isTrusted:true,currentTarget:target} as unknown as MouseEvent;
        const open=mocks.registerOpener.mock.calls[0][0];
        expect(open(event)).toBe(true);props().readingChanged(true);
        expect(open(event)).toBe(true);expect(openReading).toHaveBeenCalledOnce();expect(closeReading).not.toHaveBeenCalled();
        unmountMangaEntry();expect(mocks.stopOpener).toHaveBeenCalledOnce();expect(open(event)).toBe(false);
    });
    it('a listener removed during a reading-state notification is not called from the stale iteration', async () => {
        let stopSecond=()=>{};
        const stopFirst=subscribeMangaReading(open=>{if(open)stopSecond();}),second=vi.fn();
        stopSecond=subscribeMangaReading(second);
        await mountMangaEntry({} as never);props().readingChanged(true);
        expect(second).toHaveBeenCalledTimes(1);expect(second).toHaveBeenCalledWith(false);
        stopFirst();stopSecond();
    });
    it('读取面板沿用界面主题并只在复制操作时访问剪贴板', async () => {
        const writeText=vi.fn().mockResolvedValue(undefined);vi.stubGlobal('navigator',{clipboard:{writeText}});
        await mountMangaEntry({} as never);expect(props().reading.theme).toBe('auto');expect(writeText).not.toHaveBeenCalled();
        expect(mocks.create.mock.calls[0][1]).toHaveProperty('css');
        const source=readFileSync(resolve('src/features/image-translation/content/mangaEntry.ts'),'utf8');
        const panel=readFileSync(resolve('src/features/image-translation/ui/MangaReadingPanel.vue'),'utf8');
        const styles=readFileSync(resolve('src/features/image-translation/ui/manga-entry.css'),'utf8');
        expect(source).toContain("manga-entry.css?inline");expect(source).toContain('css:mangaEntryStyles');
        expect(styles).toContain('.fr-manga-reading-copy-actions');expect(styles).toContain('@media (max-width: 480px)');
        expect(panel).toContain('class="fr-manga-reading-mark"');expect(panel).toContain('aria-hidden="true"');
        expect(styles).toContain('--fr-color-muted: #5d6678');expect(styles).toContain('--fr-color-line: #e7eaf1');
        expect(styles).toContain('-webkit-font-smoothing: antialiased');
        expect(styles).toContain('--fr-manga-control-radius: var(--fr-control-radius, 8px)');
        expect(styles).toContain('var(--fr-color-brand-strong, #d4235a)');expect(styles).toContain('--fr-manga-warning-soft: var(--fr-warning-soft, #fff6e2)');
        expect(styles).toMatch(/\.fr-manga-reading\s*\{[^}]*width:\s*min\(420px, calc\(100vw - 32px\)\)/s);
        expect(styles).toMatch(/\.fr-manga-reading button,[\s\S]*?appearance:\s*none;[\s\S]*?font:\s*inherit;/);
        expect(styles).toContain('.fr-manga-dock');expect(styles).toContain('.fr-manga-backdrop');
        expect(styles).toContain('.fr-manga-entry[data-theme="dark"]');expect(styles).toContain('.fr-manga-entry[data-theme="auto"]');
        expect(styles).not.toMatch(/\.fr-manga-entry[^{]*\{[^}]*color:\s*#ff8eae/);
        mocks.config.theme='dark';mocks.subscribe.mock.calls[0][0]();expect(props().reading.theme).toBe('dark');
        mocks.config.theme='light';mocks.subscribe.mock.calls[0][0]();expect(props().reading.theme).toBe('light');
        await props().reading.copy('译文');expect(writeText).toHaveBeenCalledOnce();expect(writeText).toHaveBeenCalledWith('译文');
        writeText.mockRejectedValueOnce(new Error('clipboard denied'));await expect(props().reading.copy('另一段')).rejects.toThrow('clipboard denied');
    });
    it('单个打开状态监听器抛错或退订不影响其他监听和面板状态', async () => {
        const broken=vi.fn(()=>{throw new Error('listener failed');}), listener=vi.fn(), stopBroken=subscribeMangaReading(broken),stop=subscribeMangaReading(listener);
        expect(broken).toHaveBeenCalledWith(false);expect(listener).toHaveBeenCalledWith(false);await mountMangaEntry({} as never);
        props().readingChanged(true);expect(broken).toHaveBeenLastCalledWith(true);expect(listener).toHaveBeenLastCalledWith(true);
        stopBroken();props().readingChanged(false);expect(listener).toHaveBeenLastCalledWith(false);expect(broken).toHaveBeenCalledTimes(2);stop();
    });
    it('实际宿主插入失败时移除实例和订阅，并可重新挂载', async () => {
        const host=document.createElement('div'), remove=vi.fn();mocks.create.mockResolvedValueOnce({shadowHost:host,remove});
        const oldRoot=document.documentElement;oldRoot.remove();
        await expect(mountMangaEntry({} as never)).rejects.toThrow();expect(remove).toHaveBeenCalledOnce();
        expect(mocks.stopStatus).toHaveBeenCalledOnce();expect(mocks.stopConfig).toHaveBeenCalledOnce();expect(mocks.registerHost).not.toHaveBeenCalled();
        document.appendChild(oldRoot);
        await mountMangaEntry({} as never);expect(mocks.create).toHaveBeenCalledTimes(2);
    });
    it('实例缺少阅读方法或关闭能力时不伪造成功', async () => {
        const target=document.createElement('button');document.body.append(target);const event={isTrusted:true,currentTarget:target} as unknown as MouseEvent;
        mocks.create.mockResolvedValueOnce({remove:vi.fn(),mounted:{instance:{}}});await mountMangaEntry({} as never);
        mocks.status.mock.calls[0][0]({available:true,active:true,pending:false,errors:0});expect(openMangaReading(event)).toBe(false);unmountMangaEntry();
        const openReading=vi.fn().mockResolvedValue(true);mocks.create.mockResolvedValueOnce({remove:vi.fn(),mounted:{instance:{openReading}}});await mountMangaEntry({} as never);
        mocks.status.mock.calls.at(-1)![0]({available:true,active:true,pending:false,errors:0});props().readingChanged(true);
        expect(openMangaReading(event)).toBe(false);expect(openReading).not.toHaveBeenCalled();props().readingChanged(false);
    });
    it('读取打开失败关闭当前实例；旧实例的迟到失败不影响新实例', async () => {
        const target=document.createElement('button');document.body.append(target);const event={isTrusted:true,currentTarget:target} as unknown as MouseEvent;
        const pending=deferred(),closeReading=vi.fn();mocks.create.mockResolvedValueOnce({remove:vi.fn(),mounted:{instance:{openReading:()=>pending.promise,closeReading}}});
        await mountMangaEntry({} as never);mocks.status.mock.calls[0][0]({available:true,active:true,pending:false,errors:0});
        const listener=vi.fn(),stop=subscribeMangaReading(listener);expect(openMangaReading(event)).toBe(true);props().readingChanged(true);
        pending.reject(new Error('panel failed'));await Promise.resolve();await Promise.resolve();expect(closeReading).toHaveBeenCalledOnce();expect(listener).toHaveBeenLastCalledWith(false);stop();
        unmountMangaEntry();const old=deferred(),oldClose=vi.fn();mocks.create.mockResolvedValueOnce({remove:vi.fn(),mounted:{instance:{openReading:()=>old.promise,closeReading:oldClose}}});
        await mountMangaEntry({} as never);mocks.status.mock.calls.at(-1)![0]({available:true,active:true,pending:false,errors:0});expect(openMangaReading(event)).toBe(true);unmountMangaEntry();
        const newClose=vi.fn();mocks.create.mockResolvedValueOnce({remove:vi.fn(),mounted:{instance:{openReading:vi.fn().mockResolvedValue(true),closeReading:newClose}}});
        await mountMangaEntry({} as never);props().readingChanged(true);old.reject(new Error('late failure'));await Promise.resolve();await Promise.resolve();
        expect(oldClose).not.toHaveBeenCalled();expect(newClose).not.toHaveBeenCalled();expect(props().readingState.open).toBe(true);
    });
    it('两个入口复用唯一实例和打开状态，仅可信事件可携带原始触发目标', async () => {
        const host=document.createElement('div'), target=document.createElement('button');document.body.append(host,target);
        const openReading=vi.fn().mockResolvedValue(true), closeReading=vi.fn(()=>props().readingChanged(false)), instance={open:vi.fn(),openReading,closeReading}, remove=vi.fn();
        mocks.create.mockResolvedValueOnce({shadowHost:host,remove,mounted:{instance}});
        const listener=vi.fn(), stop=subscribeMangaReading(listener);expect(listener).toHaveBeenCalledWith(false);
        await mountMangaEntry({} as never);expect(mocks.registerHost).toHaveBeenCalledWith(host);
        mocks.status.mock.calls[0][0]({available:true,active:true,pending:false,errors:0});
        const event={isTrusted:true,currentTarget:target} as unknown as MouseEvent;
        expect(openMangaReading({isTrusted:false,currentTarget:target} as unknown as MouseEvent)).toBe(false);
        expect(openMangaReading(event)).toBe(true);expect(openReading).toHaveBeenCalledWith(event,target);
        props().readingChanged(true);expect(listener).toHaveBeenLastCalledWith(true);expect(props().readingState.open).toBe(true);
        expect(openMangaReading(event,false)).toBe(true);expect(closeReading).not.toHaveBeenCalled();
        props().readManga(event);expect(closeReading).toHaveBeenCalledOnce();expect(openReading).toHaveBeenCalledOnce();expect(listener).toHaveBeenLastCalledWith(false);
        props().readManga(event);expect(openReading).toHaveBeenCalledTimes(2);expect(mocks.create).toHaveBeenCalledOnce();
        props().readingChanged(true);unmountMangaEntry();expect(listener).toHaveBeenLastCalledWith(false);expect(mocks.releaseHost).toHaveBeenCalledOnce();expect(remove).toHaveBeenCalledOnce();
        props().readingChanged(true);expect(listener).toHaveBeenLastCalledWith(false);expect(openMangaReading(event)).toBe(false);stop();
    });
    it('挂载迟到或会话暂停时不打开、不注册过期宿主', async () => {
        const pending=deferred(), host=document.createElement('div');mocks.create.mockReturnValueOnce(pending.promise);
        const request=mountMangaEntry({} as never);unmountMangaEntry();const stale={shadowHost:host,remove:vi.fn()};pending.resolve(stale);await request;
        expect(stale.remove).toHaveBeenCalledOnce();expect(mocks.registerHost).not.toHaveBeenCalled();
        const openReading=vi.fn().mockResolvedValue(true);mocks.create.mockResolvedValueOnce({remove:vi.fn(),mounted:{instance:{openReading}}});await mountMangaEntry({} as never);
        const target=document.createElement('button');document.body.append(target);const event={isTrusted:true,currentTarget:target} as unknown as MouseEvent;
        mocks.status.mock.calls.at(-1)![0]({available:true,active:false,pending:false,errors:0});expect(openMangaReading(event)).toBe(false);expect(openReading).not.toHaveBeenCalled();
    });
    it.each([
        ['https://mangalib.me/ru/1--title/read/v22/c129?p=2', 'ru'],
        ['https://mangahub.ru/read/123?page=2', 'ru'],
        ['https://comic.naver.com/webtoon/detail?titleId=855297&no=1', 'ko'],
    ])('自动源语言的正文 %s 统一检查本地 PaddleOCR 模型状态，路由和手动语言正常同步', async (href, source) => {
        location.href=href;await mountMangaEntry({} as never);
        expect(props().settings.sourceLanguage).toBe(source);expect(mocks.config.from).toBe('auto');
        mocks.send.mockResolvedValueOnce({success:true,ready:true,inpaintingReady:true});
        expect(await props().inspectResources()).toBe(true);
        expect(mocks.send).toHaveBeenLastCalledWith({type:'fluentReadMangaModelStatus'});
        mocks.config.from='en';mocks.subscribe.mock.calls[0][0]();expect(props().settings.sourceLanguage).toBe('en');
        mocks.send.mockResolvedValueOnce({success:true,ready:false,inpaintingReady:true});expect(await props().inspectResources()).toBe(false);
        expect(mocks.send).toHaveBeenLastCalledWith({type:'fluentReadMangaModelStatus'});
        mocks.config.from='auto';location.href='https://mangaplus.shueisha.co.jp/viewer/1024050';document.dispatchEvent(new Event('fluentread-route-change'));
        expect(props().settings.sourceLanguage).toBe('auto');expect(mocks.persist).not.toHaveBeenCalled();
    });
    it.each(['ru', 'ko-KR', 'ar', 'he'])('漫画源语言 %s 仅检查统一 PaddleOCR 识别与清字模型，不查询 Tesseract 语言包', async source => {
        mocks.config.from = source;await mountMangaEntry({} as never);
        mocks.send.mockResolvedValueOnce({success: true, ready: true, inpaintingReady: true});
        expect(await props().inspectResources()).toBe(true);
        mocks.send.mockResolvedValueOnce({success: true, ready: false, inpaintingReady: true});
        expect(await props().inspectResources()).toBe(false);
        mocks.send.mockResolvedValueOnce({success: true, ready: true, inpaintingReady: false});
        expect(await props().inspectResources()).toBe(false);
        mocks.send.mockResolvedValueOnce({success: false, error: 'model status failed'});
        await expect(props().inspectResources()).rejects.toThrow('model status failed');
        expect(mocks.send.mock.calls.every(([message]) => message.type === 'fluentReadMangaModelStatus')).toBe(true);
    });
    it('圈选端口只在启用漫画且确实检测到画布/分片时调用，不触发连续翻译', async () => {
        const startAreaTranslation=vi.fn().mockResolvedValue(true);
        await mountMangaEntry({} as never,{startAreaTranslation});
        expect(await props().startAreaTranslation()).toBe(false);
        mocks.status.mock.calls[0][0]({available:true,active:false,pending:false,errors:0,areaFallback:true});
        expect(await props().startAreaTranslation()).toBe(true);expect(startAreaTranslation).toHaveBeenCalledOnce();
        mocks.status.mock.calls[0][0]({available:false,active:false,pending:false,errors:0,areaFallback:true});
        expect(await props().startAreaTranslation()).toBe(false);expect(startAreaTranslation).toHaveBeenCalledOnce();
        mocks.config.on=false;expect(await props().startAreaTranslation()).toBe(false);
        expect(mocks.toggle).not.toHaveBeenCalled();
        unmountMangaEntry();mocks.config.on = true;
        await mountMangaEntry({} as never);
        mocks.status.mock.calls.at(-1)![0]({available: true, active: false, pending: false, errors: 0, areaFallback: true});
        expect(await props().startAreaTranslation()).toBe(false);
    });
    it('按住对照原图端口只在会话有效时开启，并在暂停、停用或卸载时安全复位', async () => {
        await mountMangaEntry({} as never);
        expect(props().onPeekOriginal).toBeUndefined();
        unmountMangaEntry();

        const onPeekOriginal = vi.fn();
        await mountMangaEntry({} as never, {onPeekOriginal});
        const peek = props().onPeekOriginal as (peeking: boolean) => void;
        expect(peek).toBeTypeOf('function');
        // 未开启连续翻译时不允许进入对照原图态
        peek(true); expect(onPeekOriginal).not.toHaveBeenCalled();

        mocks.status.mock.calls.at(-1)![0]({available: true, active: true, pending: false, errors: 0, completed: 2});
        peek(true); peek(true); expect(onPeekOriginal).toHaveBeenCalledTimes(1); expect(onPeekOriginal).toHaveBeenLastCalledWith(true);
        peek(false); peek(false); expect(onPeekOriginal).toHaveBeenCalledTimes(2); expect(onPeekOriginal).toHaveBeenLastCalledWith(false);

        // 会话暂停自动复位对照态
        peek(true); expect(onPeekOriginal).toHaveBeenLastCalledWith(true);
        mocks.status.mock.calls.at(-1)![0]({available: true, active: false, pending: false, errors: 0, completed: 2});
        expect(onPeekOriginal).toHaveBeenLastCalledWith(false);

        // 配置关闭自动复位对照态
        mocks.status.mock.calls.at(-1)![0]({available: true, active: true, pending: false, errors: 0, completed: 2});
        peek(true); expect(onPeekOriginal).toHaveBeenLastCalledWith(true);
        mocks.config.on = false; mocks.subscribe.mock.calls.at(-1)![0]();
        expect(onPeekOriginal).toHaveBeenLastCalledWith(false);

        // 卸载自动复位对照态且旧回调失效
        mocks.config.on = true; mocks.subscribe.mock.calls.at(-1)![0]();
        peek(true); expect(onPeekOriginal).toHaveBeenLastCalledWith(true);
        const callsBeforeUnmount = onPeekOriginal.mock.calls.length;
        unmountMangaEntry();
        expect(onPeekOriginal).toHaveBeenCalledTimes(callsBeforeUnmount + 1);
        expect(onPeekOriginal).toHaveBeenLastCalledWith(false);
        peek(true); expect(onPeekOriginal).toHaveBeenCalledTimes(callsBeforeUnmount + 1);
    });
    it('备用按钮依据普通悬浮球和站点名单显隐，不重复显示入口', async () => {
        await mountMangaEntry({} as never);
        expect(props().settings.floatingBallVisible).toBe(false);
        mocks.config.disableFloatingBall = false;mocks.subscribe.mock.calls[0][0]();
        expect(props().settings.floatingBallVisible).toBe(true);
        mocks.config.floatingBallDisabledDomains = ['mangaplus.shueisha.co.jp'];mocks.subscribe.mock.calls[0][0]();
        expect(props().settings.floatingBallVisible).toBe(false);
    });
    it.each([{domains:[] as string[]},{domains:['mangaplus.shueisha.co.jp']}])('初次挂载读取悬浮球站点策略 $domains', async ({domains}) => {
        mocks.config.disableFloatingBall = false;mocks.config.floatingBallDisabledDomains = domains;
        await mountMangaEntry({} as never);expect(props().settings.floatingBallVisible).toBe(domains.length === 0);
    });
    it('提示与译图在 html 同级，宿主 body 堆叠上下文不遮挡漫画操作', async () => {
        const shadowHost=document.createElement('div');document.body.append(shadowHost);
        mocks.create.mockResolvedValueOnce({shadowHost,remove:vi.fn()});await mountMangaEntry({} as never);
        expect(shadowHost.parentElement).toBe(document.documentElement);
    });
    it('漫画阅读页不依赖普通图片开关，插件和漫画开关仍然生效', () => {
        expect(isMangaReaderPage()).toBe(true);expect(isImageTranslatorNeeded()).toBe(true);
        mocks.config.imageTranslationMangaEnabled = false;expect(isImageTranslatorNeeded()).toBe(false);
        mocks.config.disableImageTranslator = false;expect(isImageTranslatorNeeded()).toBe(true);
        mocks.config.on = false;expect(isImageTranslatorNeeded()).toBe(false);
        expect(isMangaReaderPage('https://example.com')).toBe(false);
        vi.stubGlobal('location', undefined);expect(isMangaReaderPage()).toBe(false);
    });
    it('重复挂载共享请求，订阅状态和路由，并且卸载清理全部订阅', async () => {
        const pending = deferred();mocks.create.mockReturnValue(pending.promise);
        const request = mountMangaEntry({} as never);expect(mountMangaEntry({} as never)).toBe(request);
        const value = {remove: vi.fn(), mounted: {instance: {open: vi.fn()}}};pending.resolve(value);await request;
        await mountMangaEntry({} as never);expect(mocks.create).toHaveBeenCalledOnce();
        mocks.status.mock.calls[0][0]({available: true, active: true, pending: true, errors: 0});
        expect(props().status.pending).toBe(true);expect(props().page.site).toBe('MANGA Plus');
        mocks.config.to = 'en';mocks.config.imageTranslationMangaPromptEnabled = false;
        mocks.config.imageTranslationMangaDownloadConfirmed = true;mocks.config.imageTranslationService = 'google';
        mocks.config.imageTranslationMangaPrefetchPages = 0;
        mocks.config.from = 'ru';
        mocks.subscribe.mock.calls[0][0]();expect(props().settings).toEqual({sourceLanguage: 'ru', promptEnabled: false, floatingBallVisible: false, to: 'en', downloadConfirmed: true, service: 'google', animations:false, toolsDisplay:'always', prefetchPages:0});
        location.href = 'https://example.com/';document.dispatchEvent(new Event('fluentread-route-change'));
        expect(props().page).toEqual({site: '', route: location.href});
        expect(openMangaEntry()).toBe(true);expect(value.mounted.instance.open).toHaveBeenCalledOnce();
        unmountMangaEntry();expect(value.remove).toHaveBeenCalledOnce();expect(mocks.stopStatus).toHaveBeenCalledOnce();expect(mocks.stopConfig).toHaveBeenCalledOnce();
        expect(openMangaEntry()).toBe(false);
    });
    it('卸载后的迟到实例被删除，不覆盖重新挂载的实例', async () => {
        const pending = deferred();mocks.create.mockReturnValueOnce(pending.promise);
        const request = mountMangaEntry({} as never);unmountMangaEntry();
        const current = {remove: vi.fn(), mounted: {instance: {open: vi.fn()}}};mocks.create.mockResolvedValue(current);
        await mountMangaEntry({} as never);const stale = {remove: vi.fn()};pending.resolve(stale);await request;
        expect(stale.remove).toHaveBeenCalledOnce();expect(openMangaEntry()).toBe(true);expect(current.mounted.instance.open).toHaveBeenCalledOnce();
        unmountMangaEntry();expect(current.remove).toHaveBeenCalledOnce();
    });
    it('等待 UI 创建时卸载立即退订，迟到实例不能重复退订或覆盖新入口', async () => {
        const pending = deferred(); mocks.create.mockReturnValueOnce(pending.promise);
        const request = mountMangaEntry({} as never), oldPage = props().page;
        unmountMangaEntry(); const immediateStops = [mocks.stopStatus.mock.calls.length, mocks.stopConfig.mock.calls.length];
        location.href = 'https://mangaplus.shueisha.co.jp/viewer/1024051'; document.dispatchEvent(new Event('fluentread-route-change'));
        const oldRouteAfterUnmount = oldPage.route;
        const current = {remove: vi.fn(), mounted: {instance: {open: vi.fn()}}}; mocks.create.mockResolvedValueOnce(current);
        await mountMangaEntry({} as never); const stale = {remove: vi.fn()}; pending.resolve(stale); await request;
        expect(immediateStops).toEqual([1, 1]); expect(oldRouteAfterUnmount).toBe(href);
        expect(mocks.stopStatus).toHaveBeenCalledOnce(); expect(mocks.stopConfig).toHaveBeenCalledOnce();
        expect(stale.remove).toHaveBeenCalledOnce(); expect(openMangaEntry()).toBe(true);
        expect(current.mounted.instance.open).toHaveBeenCalledOnce();
        unmountMangaEntry(); expect(mocks.stopStatus).toHaveBeenCalledTimes(2); expect(mocks.stopConfig).toHaveBeenCalledTimes(2);
    });
    it('不匹配地址不挂载迟到面板且网站名称安全回退', async () => {
        location.href = 'https://example.com';await mountMangaEntry({} as never);expect(props().page.site).toBe('');expect(openMangaEntry()).toBe(false);
    });
    it.each(['master', 'manga', 'route'])('等待挂载期间 %s 失效会删除实例和订阅', async change => {
        const pending = deferred();mocks.create.mockReturnValue(pending.promise);const request = mountMangaEntry({} as never);
        if (change === 'master') mocks.config.on = false;
        if (change === 'manga') mocks.config.imageTranslationMangaEnabled = false;
        if (change === 'route') location.href = 'https://example.com';
        const value = {remove: vi.fn()};pending.resolve(value);await request;
        expect(value.remove).toHaveBeenCalledOnce();expect(openMangaEntry()).toBe(false);expect(mocks.stopConfig).toHaveBeenCalledOnce();
    });
    it('挂载失败也解除订阅，可安全重试；没有 exposed instance 时不执行动作', async () => {
        mocks.create.mockRejectedValueOnce(new Error('mount failed'));
        await expect(mountMangaEntry({} as never)).rejects.toThrow('mount failed');expect(mocks.stopStatus).toHaveBeenCalledOnce();
        mocks.create.mockResolvedValue({remove: vi.fn()});await mountMangaEntry({} as never);expect(openMangaEntry()).toBe(false);
        props().toggle();expect(mocks.toggle).toHaveBeenCalledOnce();mocks.config.imageTranslationMangaEnabled = false;props().toggle();
        mocks.config.on = false;props().toggle();expect(mocks.toggle).toHaveBeenCalledOnce();
        mocks.retryFailed.mockReturnValue(2);
        expect(props().retryFailed()).toBe(0);
        mocks.config.on = true;expect(props().retryFailed()).toBe(0);
        mocks.config.imageTranslationMangaEnabled = true;expect(props().retryFailed()).toBe(2);
        expect(mocks.retryFailed).toHaveBeenCalledOnce();
    });
    it('模型状态和持久化走既有消息端口，状态失败不会误当资源已经可用', async () => {
        await mountMangaEntry({} as never);expect(await props().inspectResources()).toBe(true);
        mocks.send.mockResolvedValueOnce({success: true, ready: false, inpaintingReady: true});expect(await props().inspectResources()).toBe(false);
        mocks.send.mockResolvedValueOnce({success: true, ready: true, inpaintingReady: false});expect(await props().inspectResources()).toBe(false);
        mocks.send.mockResolvedValueOnce({success: false, error: 'try again'});await expect(props().inspectResources()).rejects.toThrow('try again');
        mocks.send.mockResolvedValueOnce(undefined);await expect(props().inspectResources()).rejects.toThrow('阅读资源状态读取失败');
        props().persist({imageTranslationMangaPromptEnabled: false});const [patch, send] = mocks.persist.mock.calls[0];
        expect(patch).toEqual({imageTranslationMangaPromptEnabled: false});await send({type: 'persistConfig'});expect(mocks.send).toHaveBeenLastCalledWith({type: 'persistConfig'});
        props().openSettings();expect(mocks.send).toHaveBeenLastCalledWith({type: 'openOptionsPage', section: 'settings-image-translation'});
        mocks.send.mockRejectedValueOnce(new Error('closed'));props().openSettings();await Promise.resolve();
    });
    it('同步独立操作坞的左右侧停靠和垂直位置偏好', async () => {
        Object.assign(mocks.config, {floatingBallPosition: 'left', floatingBallVerticalPosition: 0.35});
        await mountMangaEntry({} as never);
        expect(props().dockPosition).toEqual({side: 'left', verticalPosition: 0.35});
        Object.assign(mocks.config, {floatingBallPosition: 'right', floatingBallVerticalPosition: undefined});
        mocks.subscribe.mock.calls[0][0]();
        expect(props().dockPosition).toEqual({side: 'right', verticalPosition: null});
        Object.assign(mocks.config, {floatingBallPosition: 'left', floatingBallVerticalPosition: 0.72});
        mocks.subscribe.mock.calls[0][0]();
        expect(props().dockPosition).toEqual({side: 'left', verticalPosition: 0.72});
    });
    it('油猴构建不加载漫画入口组件，且首次动态导入途中卸载不创建迟到宿主', async () => {
        vi.resetModules();
        const fresh = await import('@/src/features/image-translation/content/mangaEntry');
        vi.stubEnv('BROWSER', 'userscript');
        await fresh.mountMangaEntry({} as never);
        expect(mocks.create).not.toHaveBeenCalled();
        vi.unstubAllEnvs();
        const pending = fresh.mountMangaEntry({} as never);
        fresh.unmountMangaEntry();
        await pending;
        expect(mocks.create).not.toHaveBeenCalled();
    });
});
