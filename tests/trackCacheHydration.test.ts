import {afterEach, describe, expect, it, vi} from 'vitest';
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: vi.fn()}}}));
import {Config} from '@/src/core/config/model';
import {
    createVideoTrackCacheHydrator,
    hydrateVideoTrackTranslationCache,
    VIDEO_TRACK_HYDRATION_CHUNK_SIZE,
} from '@/src/features/video-subtitle/content/trackCacheHydration';
import {VIDEO_TRANSLATION_CACHE_MAX_ENTRIES} from '@/src/features/video-subtitle/content/translationCache';

function createConfig(overrides: Partial<Config> = {}): Config {
    const cfg = new Config();
    Object.assign(cfg, overrides);
    return cfg;
}

function makeCues(texts: string[]) {
    return texts.map((text, index) => ({startMs: index * 1000, durationMs: 900, text}));
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('trackCacheHydration', () => {
    it('按规范化去重并用与 broker 一致的字段执行单次批量查询', async () => {
        const cfg = createConfig({
            service: 'google',
            videoService: 'openai',
            from: 'en',
            to: 'zh-Hans',
            videoGlossaryIds: ['g-1'],
            useCache: true,
        });
        const lookup = vi.fn(async (req: {origins: readonly string[]}) => (
            req.origins.map((_text, index) => (index === 0 ? '你好世界' : null))
        ));
        const hydrate = vi.fn((entries: ReadonlyArray<readonly [string, string]>) => entries.length);
        const onHydrated = vi.fn();

        const added = await hydrateVideoTrackTranslationCache({
            cues: makeCues(['  Hello   world ', 'Hello\nworld', '   ', 'Second line']),
            config: cfg,
            sourceLanguage: 'en',
            signal: new AbortController().signal,
            isCurrent: () => true,
            hydrate,
            onHydrated,
            lookup,
            title: 'Demo Video',
            isUserscript: false,
        });

        expect(added).toBe(1);
        expect(lookup).toHaveBeenCalledOnce();
        expect(lookup).toHaveBeenCalledWith(expect.objectContaining({
            origins: ['Hello world', 'Second line'],
            serviceOverride: 'openai',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            context: '视频字幕：Demo Video',
            glossaryIds: ['g-1'],
        }), expect.objectContaining({signal: expect.any(AbortSignal)}));
        expect(hydrate).toHaveBeenCalledWith([['Hello world', '你好世界']]);
        expect(onHydrated).toHaveBeenCalledWith(1);
    });

    it('在 userscript、关闭缓存、已中止、过期或无有效字幕时直接跳过', async () => {
        const lookup = vi.fn(async () => ['hit']);
        const hydrate = vi.fn(() => 1);
        const aborted = new AbortController();
        aborted.abort();

        expect(await hydrateVideoTrackTranslationCache({
            cues: makeCues(['Hello']),
            config: createConfig({useCache: true}),
            signal: new AbortController().signal,
            isCurrent: () => true,
            hydrate,
            lookup,
            isUserscript: true,
        })).toBe(0);
        expect(await hydrateVideoTrackTranslationCache({
            cues: makeCues(['Hello']),
            config: createConfig({useCache: false}),
            signal: new AbortController().signal,
            isCurrent: () => true,
            hydrate,
            lookup,
            isUserscript: false,
        })).toBe(0);
        expect(await hydrateVideoTrackTranslationCache({
            cues: makeCues(['Hello']),
            config: createConfig({useCache: true}),
            signal: aborted.signal,
            isCurrent: () => true,
            hydrate,
            lookup,
            isUserscript: false,
        })).toBe(0);
        expect(await hydrateVideoTrackTranslationCache({
            cues: makeCues(['Hello']),
            config: createConfig({useCache: true}),
            signal: new AbortController().signal,
            isCurrent: () => false,
            hydrate,
            lookup,
            isUserscript: false,
        })).toBe(0);
        expect(await hydrateVideoTrackTranslationCache({
            cues: makeCues(['   ', '']),
            config: createConfig({useCache: true}),
            signal: new AbortController().signal,
            isCurrent: () => true,
            hydrate,
            lookup,
            isUserscript: false,
        })).toBe(0);
        expect(lookup).not.toHaveBeenCalled();
    });

    it('超过 2,048 条去重字幕时分片查询，L1 满额、未命中或中途过期时提前停止', async () => {
        const cues = makeCues(Array.from({length: VIDEO_TRACK_HYDRATION_CHUNK_SIZE + 5}, (_, i) => `Cue ${i}`));
        const chunkSizes: number[] = [];
        let size = 0;
        const lookup = vi.fn(async (req: {origins: readonly string[]}) => {
            chunkSizes.push(req.origins.length);
            return req.origins.map(text => `译:${text}`);
        });
        const hydrate = vi.fn((entries: ReadonlyArray<readonly [string, string]>) => {
            size += entries.length;
            return entries.length;
        });

        vi.stubGlobal('document', undefined);
        const total = await hydrateVideoTrackTranslationCache({
            cues,
            config: createConfig({videoService: '', service: 'google', from: 'en', to: 'zh-Hans'}),
            signal: new AbortController().signal,
            isCurrent: () => true,
            hydrate,
            getCacheSize: () => size,
            lookup,
        });
        expect(total).toBe(VIDEO_TRACK_HYDRATION_CHUNK_SIZE);
        expect(chunkSizes).toEqual([VIDEO_TRACK_HYDRATION_CHUNK_SIZE]);
        expect(size).toBe(VIDEO_TRANSLATION_CACHE_MAX_ENTRIES);

        // 未满时继续查第二片；无新增命中时不触发 onHydrated；document.title 正常读取。
        vi.stubGlobal('document', {title: 'Doc Title'});
        const onHydrated = vi.fn();
        let current = true;
        const lookup2 = vi.fn()
            .mockImplementationOnce(async (req: {origins: readonly string[]}) => req.origins.map(() => '   '))
            .mockImplementationOnce(async (req: {origins: readonly string[]}) => {
                current = false;
                return req.origins.map(text => `译:${text}`);
            });
        const total2 = await hydrateVideoTrackTranslationCache({
            cues,
            config: createConfig({useCache: true}),
            signal: new AbortController().signal,
            isCurrent: () => current,
            hydrate: vi.fn(() => 0),
            getCacheSize: () => 0,
            onHydrated,
            lookup: lookup2,
        });
        expect(total2).toBe(0);
        expect(lookup2).toHaveBeenCalledTimes(2);
        expect(lookup2).toHaveBeenNthCalledWith(1, expect.objectContaining({context: '视频字幕：Doc Title'}), expect.anything());
        expect(onHydrated).not.toHaveBeenCalled();

        // 已有条目全部跳过（hydrate 返回 0）也不触发 onHydrated。
        const lookup3 = vi.fn(async (req: {origins: readonly string[]}) => req.origins.map(() => 'hit'));
        const total3 = await hydrateVideoTrackTranslationCache({
            cues: makeCues(['Only one']),
            config: createConfig({useCache: true}),
            signal: new AbortController().signal,
            isCurrent: () => true,
            hydrate: () => 0,
            onHydrated,
            lookup: lookup3,
        });
        expect(total3).toBe(0);
        expect(onHydrated).not.toHaveBeenCalled();
    });

    it('在第一片完成后变成非当前时停止后续分片请求，且非取消异常输出告警', async () => {
        const cues = makeCues(Array.from({length: VIDEO_TRACK_HYDRATION_CHUNK_SIZE + 2}, (_, i) => `C-${i}`));
        let current = true;
        const lookup = vi.fn(async (req: {origins: readonly string[]}) => {
            return req.origins.map(() => 'hit');
        });
        const hydrate = vi.fn(() => {
            current = false;
            return 1;
        });
        expect(await hydrateVideoTrackTranslationCache({
            cues,
            config: createConfig({useCache: true}),
            signal: new AbortController().signal,
            isCurrent: () => current,
            hydrate,
            lookup,
        })).toBe(1);
        expect(lookup).toHaveBeenCalledOnce();

        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const abortErr = Object.assign(new Error('aborted'), {name: 'AbortError'});
        expect(await hydrateVideoTrackTranslationCache({
            cues: makeCues(['a']),
            config: createConfig({useCache: true}),
            signal: new AbortController().signal,
            isCurrent: () => true,
            hydrate,
            lookup: vi.fn(async () => { throw abortErr; }),
        })).toBe(0);
        expect(warnSpy).not.toHaveBeenCalled();

        const boom = new Error('IPC offline');
        expect(await hydrateVideoTrackTranslationCache({
            cues: makeCues(['a']),
            config: createConfig({useCache: true}),
            signal: new AbortController().signal,
            isCurrent: () => true,
            hydrate,
            lookup: vi.fn(async () => { throw boom; }),
        })).toBe(0);
        expect(warnSpy).toHaveBeenCalledWith('[FluentRead] 视频字幕缓存预热失败', boom);
    });

    it('createVideoTrackCacheHydrator 取消旧预热并丢弃切换轨道或卸载后的迟到响应', async () => {
        const resolvers: Array<{resolve: (v: Array<string | null>) => void; signal: AbortSignal}> = [];
        const lookup = vi.fn((_req: {origins: readonly string[]}, opts?: {signal?: AbortSignal}) => new Promise<Array<string | null>>(resolve => {
            resolvers.push({resolve, signal: opts!.signal!});
        }));
        const hydrate = vi.fn((entries: ReadonlyArray<readonly [string, string]>) => entries.length);
        let active = true;
        let trackContext = 'track-a:1';
        const cfg = createConfig({useCache: true});

        const hydrator = createVideoTrackCacheHydrator({
            getConfig: () => cfg,
            getSourceLanguage: () => 'en',
            isActive: () => active,
            getTrackContext: () => trackContext,
            hydrate,
            getCacheSize: () => 0,
            lookup,
        });

        hydrator.hydrate([]);
        expect(lookup).not.toHaveBeenCalled();
        cfg.useCache = false;
        hydrator.hydrate(makeCues(['skip']));
        expect(lookup).not.toHaveBeenCalled();
        cfg.useCache = true;

        hydrator.hydrate(makeCues(['line-a']));
        expect(lookup).toHaveBeenCalledTimes(1);
        trackContext = 'track-b:2';
        hydrator.hydrate(makeCues(['line-b']));
        expect(resolvers[0]!.signal.aborted).toBe(true);
        expect(lookup).toHaveBeenCalledTimes(2);

        // 旧请求迟到返回不能写入或清掉新 activeAbort。
        resolvers[0]!.resolve(['stale-a']);
        await Promise.resolve();
        await Promise.resolve();
        expect(hydrate).not.toHaveBeenCalled();

        // 新请求正常返回。
        resolvers[1]!.resolve(['fresh-b']);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        expect(hydrate).toHaveBeenCalledWith([['line-b', 'fresh-b']]);

        // 卸载/停用时取消并忽略。
        hydrator.hydrate(makeCues(['line-c']));
        active = false;
        hydrator.cancel();
        expect(resolvers[2]!.signal.aborted).toBe(true);
        resolvers[2]!.resolve(['late-c']);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        expect(hydrate).toHaveBeenCalledOnce();
    });
});
