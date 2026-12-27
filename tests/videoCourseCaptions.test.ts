/**
 * @file tests/videoCourseCaptions.test.ts
 * 文件职责：验证课程字幕来源、账号域边界、原文优先和切换后的异步所有权。
 * 主要内容：以实际响应流验证三个平台的时间轴，覆盖非法元数据、语言切换、分 P、取消、失败重试与只读桥消息。
 * 模块边界：只替换网络与页面端口，不连接账号或在线翻译服务。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {normalizeVideoCourseAutoStart} from '@/src/core/config/videoCourse';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {captionRecord, chooseBilibiliCaption, chooseUdemyCaption, getBilibiliPart, getCourseCaptionRequest, hasBilibiliCaptionHint, isBilibiliBangumiPart, parseCourseCaptionJson, resolveCourseCaptionUrl, type CourseCaptionRequest} from '@/src/features/video-subtitle/content/courseCaptionData';
import {CourseCaptionSource} from '@/src/features/video-subtitle/content/courseCaptionSource';
import {getBilibiliCapturedSubtitles, installBilibiliCaptionBridge, requestBilibiliCaptionManifest, requestBilibiliCapturedSubtitles} from '@/src/features/video-subtitle/content/bilibiliCaptionBridge';
import {startBilibiliCaptionBridgeApp} from '@/src/app/content/bilibiliCaptionBridge';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const bili = new URL('https://www.bilibili.com/video/BV1xx411c7mD/?p=2');
const udemy = new URL('https://company.udemy.com/course/programming/learn/lecture/123/');
const edx = new URL('https://courses.edx.org/courses/courseware/unit');
const coursera = new URL('https://www.coursera.org/learn/python/lecture/Ab12/why-program');
const video = () => parseHTML('<video></video>').document.querySelector('video') as unknown as HTMLVideoElement;
const cue = {startMs: 0, durationMs: 1000, text: 'Original sentence.'};
const biliBody = {body: [{from: 0, to: 1, content: cue.text}]};
const transcript = {start: [0], end: [1000], text: [cue.text]};
const vtt = 'WEBVTT\n\n00:00.000 --> 00:01.000\nOriginal sentence.\n';
const json = (value: unknown) => new Response(JSON.stringify(value));
const caption = (language = 'en_US', source = 'manual') => ({locale_id: language, source, status: 1, url: 'https://captions.udemycdn.com/original.vtt'});
const biliTrack = (lan = 'en') => ({lan, subtitle_url: '//aisubtitle.hdslb.com/source.json'});

describe('课程字幕配置与身份', () => {
    it('识别标题中的字幕声明，普通视频标题继续允许自动识别', () => {
        for (const title of ['【CoRL 2026】中文字幕｜Reed Lu - Sharpa 的三条路径，一套技术栈',
            '【中英字幕】talk', '【中英双语字幕】talk', '【中字】talk', '[中字] talk', '双语字幕',
            '內嵌字幕', 'English Subtitles', 'subtitled talk']) expect(hasBilibiliCaptionHint(title)).toBe(true);
        for (const title of ['', 'SuperMimic CoRL 发布会', '中文演讲', 'subtitle generation tutorial']) expect(hasBilibiliCaptionHint(title)).toBe(false);
    });
    it('新站点默认关闭，Udemy 保留已有行为；旧配置和非法字段不串站点', () => {
        for (const value of [undefined, null, false, {}, []]) expect(normalizeVideoCourseAutoStart(value)).toEqual({bilibili: false, udemy: true, edx: false});
        expect(normalizeVideoCourseAutoStart({bilibili: true, udemy: false, edx: true, unknown: true})).toEqual({bilibili: true, udemy: false, edx: true});
        expect(normalizeVideoCourseAutoStart({bilibili: 'true', udemy: 0, edx: 1})).toEqual(new Config().videoCourseAutoStart);
        expect(normalizeConfig({videoCourseAutoStart: {edx: true}}).videoCourseAutoStart).toEqual({bilibili: false, udemy: true, edx: true});
        expect(new Config().videoBilibiliEnabled).toBe(false);
        expect(normalizeConfig({}).videoBilibiliEnabled).toBe(false);
        expect(normalizeConfig({videoBilibiliEnabled: true}).videoBilibiliEnabled).toBe(true);
        expect(normalizeConfig({videoBilibiliEnabled: false, videoCourseAutoStart: {bilibili: true}}).videoBilibiliEnabled).toBe(false);
        expect(normalizeConfig({videoBilibiliEnabled: 'true' as unknown as boolean, videoCourseAutoStart: {bilibili: true}}).videoBilibiliEnabled).toBe(false);
        expect(normalizeConfig({videoCourseAutoStart: {bilibili: true}}).videoBilibiliEnabled).toBe(true);
        expect(captionRecord(null)).toEqual({}); expect(captionRecord([])).toEqual({}); expect(captionRecord(1)).toEqual({});
    });
    it('Coursera 从当前课时播放器的 WebVTT 字幕选择原语言，拒绝章节、非法域和非法语言', () => {
        const {document} = parseHTML(`<video>
          <track kind="chapters" srclang="en" src="/chapters.vtt">
          <track kind="captions" srclang="en" src="https://evil.test/token.vtt">
          <track kind="captions" src="/unlabelled.vtt">
          <track kind="captions" srclang="@@@" src="/invalid-language.vtt">
          <track kind="subtitles" srclang="zh-Hans" src="/local-zh.vtt" default>
          <track srclang="en-US" src="https://d3c33hcgiwev3.cloudfront.net/audio.en.vtt">
          <track kind="captions" srclang="fr" src="https://captions.coursera.org/audio.fr.vtt">
        </video>`);
        const element = document.querySelector('video') as unknown as HTMLVideoElement;
        expect(getCourseCaptionRequest('coursera', coursera, element, 'auto', 'zh-Hans')).toMatchObject({
            id: 'Ab12', language: 'en-US', url: 'https://d3c33hcgiwev3.cloudfront.net/audio.en.vtt',
        });
        const french = getCourseCaptionRequest('coursera', coursera, element, 'fr', 'zh-Hans');
        expect(french).toMatchObject({language: 'fr', url: 'https://captions.coursera.org/audio.fr.vtt'});
        expect(getCourseCaptionRequest('coursera', new URL('/learn/python/', coursera), element)).toBeNull();
        expect(getCourseCaptionRequest('coursera', coursera, video())).toBeNull();
        expect(resolveCourseCaptionUrl('https://captions.coursera.org.evil.test/test.vtt', coursera, 'coursera')).toBe('');

        // Shadow DOM <track[src]> discovery alongside light DOM and safe closed-shadow/error fallback
        const shadowDoc = parseHTML('<video></video>').document;
        const shadowVideo = shadowDoc.querySelector('video') as unknown as HTMLVideoElement;
        const shadowRoot = shadowDoc.createElement('div');
        shadowRoot.innerHTML = '<track kind="subtitles" srclang="en" src="https://captions.coursera.org/shadow.en.vtt">';
        Object.defineProperty(shadowVideo, 'shadowRoot', {configurable: true, value: shadowRoot});
        expect(getCourseCaptionRequest('coursera', coursera, shadowVideo, 'auto', 'zh-Hans')).toMatchObject({
            id: 'Ab12', language: 'en', url: 'https://captions.coursera.org/shadow.en.vtt',
        });
        Object.defineProperty(shadowVideo, 'shadowRoot', {configurable: true, value: null});
        expect(getCourseCaptionRequest('coursera', coursera, shadowVideo, 'auto', 'zh-Hans')).toBeNull();
        const throwingVideo = parseHTML('<video><track kind="captions" srclang="es" src="/light.es.vtt"></video>').document.querySelector('video') as unknown as HTMLVideoElement;
        Object.defineProperty(throwingVideo, 'shadowRoot', {configurable: true, get() { throw new Error('blocked'); }});
        expect(getCourseCaptionRequest('coursera', coursera, throwingVideo, 'auto', 'zh-Hans')).toMatchObject({
            language: 'es', url: 'https://www.coursera.org/light.es.vtt',
        });
    });
    it.each([
        ['/video/BV1xx411c7mD/?p=2', 'BV1xx411c7mD:2'], ['/zh-Hans/video/av123?p=3', 'av123:3'],
        ['/list/123?bvid=BV1xx411c7mD&p=0', 'BV1xx411c7mD:1'], ['/video/av123?p=1.1', 'av123:1'],
        ['/video/av123?p=9007199254740992', 'av123:1'], ['/list/123', ''], ['/video/invalid', ''],
        ['/bangumi/play/ep123', 'ep123'], ['/bangumi/play/ss456/', 'ss456'],
        ['/zh-Hans/bangumi/play/ep789', 'ep789'], ['/bangumi/play/ep0', ''], ['/bangumi/play/invalid', ''],
    ])('分 P 与番剧地址 %s', (path, expected) => expect(getBilibiliPart(new URL(path, bili))).toBe(expected));
    it('只为课程与可访问番剧视频生成请求，小节和语言变化产生不同身份', () => {
        expect(isBilibiliBangumiPart('ep123')).toBe(true);
        expect(isBilibiliBangumiPart('ss456')).toBe(true);
        expect(isBilibiliBangumiPart('BV1xx411c7mD:1')).toBe(false);
        expect(getCourseCaptionRequest('bilibili', bili, video())?.id).toBe('BV1xx411c7mD:2');
        const original = getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans')!;
        expect(original.language).toBe('auto'); expect(original.target).toBe('zh-Hans');
        expect(getCourseCaptionRequest('bilibili', bili, video(), 'en', 'zh-Hans')?.key).toBe('BV1xx411c7mD:2:en');
        expect(getCourseCaptionRequest('bilibili', bili, video(), 'en', 'zh-Hans')?.key).not.toBe(original.key);
        expect(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'en')?.key).toBe(original.key);
        expect(getCourseCaptionRequest('bilibili', new URL('/bangumi/play/ep1', bili), video())?.id).toBe('ep1');
        expect(getCourseCaptionRequest('bilibili', new URL('/bangumi/play/ss2', bili), video())?.id).toBe('ss2');
        expect(getCourseCaptionRequest('bilibili', new URL('/bangumi/media/md1', bili), video())).toBeNull();
        expect(getCourseCaptionRequest('udemy', udemy, video())?.key).toBe('programming/123');
        expect(getCourseCaptionRequest('udemy', new URL('/course/demo/learn/', udemy), video())).toBeNull();
        expect(getCourseCaptionRequest('edx', edx, video())).toBeNull();
        const {document} = parseHTML('<div class="video" data-block-id="block-1"><video></video><div class="langs-list"><button class="is-active" data-lang-code="es"></button></div></div>');
        const block = document.querySelector<HTMLElement>('.video')!, element = document.querySelector('video') as unknown as HTMLVideoElement;
        const parseSpy = vi.spyOn(JSON, 'parse');
        block.dataset.metadata = JSON.stringify({transcriptLanguage: 'en', transcriptTranslationUrl: '/transcript/__lang__'});
        const selected = getCourseCaptionRequest('edx', edx, element)!;
        expect(selected.language).toBe('es'); expect(selected.url).toBe('https://courses.edx.org/transcript/es');
        expect(getCourseCaptionRequest('edx', edx, element)?.url).toBe(selected.url);
        expect(parseSpy).toHaveBeenCalledTimes(1);
        document.querySelector('button')!.remove();
        expect(getCourseCaptionRequest('edx', edx, element)!.key).not.toBe(selected.key);
        expect(parseSpy).toHaveBeenCalledTimes(1);
        block.removeAttribute('data-block-id'); block.id = 'fallback'; expect(getCourseCaptionRequest('edx', edx, element)?.id).toBe('fallback');
        block.id = ''; expect(getCourseCaptionRequest('edx', edx, element)).toBeNull();
        block.id = 'block';
        block.dataset.metadata = 'broken';
        expect(getCourseCaptionRequest('edx', edx, element)).toBeNull();
        expect(getCourseCaptionRequest('edx', edx, element)).toBeNull();
        expect(parseSpy).toHaveBeenCalledTimes(2);
        for (const metadata of ['{}', JSON.stringify({transcriptLanguage: 'bad?x', transcriptTranslationUrl: '/transcript/__lang__'}),
            JSON.stringify({transcriptLanguage: 'en', transcriptTranslationUrl: 'https://evil.test/subtitles'})]) {
            block.dataset.metadata = metadata; expect(getCourseCaptionRequest('edx', edx, element)).toBeNull();
        }
        block.dataset.metadata = '';
        expect(getCourseCaptionRequest('edx', edx, element)).toBeNull();
        block.removeAttribute('data-metadata'); expect(getCourseCaptionRequest('edx', edx, element)).toBeNull();
        parseSpy.mockRestore();
    });
});

describe('原文轨道和有界时间轴', () => {
    it('B 站中文轨在前时仍选择英文原文候选，并保留单一语言回退', () => {
        const chinese = biliTrack('zh-Hans'), english = biliTrack('en-US');
        expect(chooseBilibiliCaption([chinese, english], bili, 'auto', 'zh-CN')?.language).toBe('en-US');
        expect(chooseBilibiliCaption([biliTrack('zh-Hant'), english], bili, 'auto', 'zh-Hans')?.language).toBe('en-US');
        expect(chooseBilibiliCaption([chinese, biliTrack('ai-en')], bili, 'auto', 'zh-Hans')?.language).toBe('en');
        expect(chooseBilibiliCaption([chinese, english], bili, 'zh', 'en')?.language).toBe('zh-Hans');
        expect(chooseBilibiliCaption([chinese, english], bili, 'en', 'en')?.language).toBe('en-US');
        expect(chooseBilibiliCaption([chinese, english], bili, 'ja', 'zh-Hans')?.language).toBe('en-US');
        expect(chooseBilibiliCaption([chinese], bili, 'auto', 'zh-Hans')?.language).toBe('zh-Hans');
        expect(chooseBilibiliCaption([biliTrack('ai-en'), english], bili, 'en', 'zh-Hans')?.manual).toBe(true);
    });
    it.each([null, 1, '', 'x'.repeat(8193), 'https://', 'http://aisubtitle.hdslb.com/x', 'https://u:p@aisubtitle.hdslb.com/x', 'https://evil.test/x', 'https://hdslb.com.evil.test/x'])('拒绝 B 站不可信资源 %s', value => {
        expect(resolveCourseCaptionUrl(value, bili, 'bilibili')).toBe('');
    });
    it('选择人工 B 站轨，AI 仅回退；原文轨不受目标语言影响', () => {
        expect(chooseBilibiliCaption(null, bili)).toBeNull(); expect(chooseBilibiliCaption([], bili)).toBeNull();
        const ai = biliTrack('ai-en'), human = biliTrack('en');
        expect(chooseBilibiliCaption([null, {}, {...human, lan: 1}, {...human, lan: ''}, ai, human], bili)).toEqual({url: 'https://aisubtitle.hdslb.com/source.json', language: 'en', manual: true});
        expect(chooseBilibiliCaption([ai], bili)?.manual).toBe(false);
        expect(resolveCourseCaptionUrl('/subtitles', udemy, 'udemy')).toBe('https://company.udemy.com/subtitles');
        expect(resolveCourseCaptionUrl('https://udemycdn.com.evil.test/x', udemy, 'udemy')).toBe('');
    });
    it('Udemy 原始语言优先，再选择人工；不把另一种语言的机译轨当原文', () => {
        expect(chooseUdemyCaption({}, 'en', udemy)).toBeNull();
        expect(chooseUdemyCaption([caption('zh_CN'), caption('en_US', 'auto'), caption()], 'en_GB', udemy)?.manual).toBe(true);
        expect(chooseUdemyCaption([caption('zh_CN')], 'en', udemy)).toBeNull();
        expect(chooseUdemyCaption([caption('en_US', 'auto')], 'en', udemy)?.manual).toBe(false);
        const variants = [{...caption(), locale_id: undefined, locale: 'en_US'}, {...caption(), locale_id: undefined, locale: {locale: 'en_US'}}];
        for (const value of variants) expect(chooseUdemyCaption([value], 'en', udemy)?.language).toBe('en-US');
        expect(chooseUdemyCaption([caption()], '', udemy)?.language).toBe('en-US');
        expect(chooseUdemyCaption([null, {...caption(), status: 0}, {...caption(), url: 'https://evil.test/x'}, {...caption(), locale_id: 1}, {...caption(), locale_id: '', locale: ''}], 'en', udemy)).toBeNull();
    });
    it('时间戳精确，空档和坏数据不会补成字幕；edX 缺失截止时才用下句和末句三秒', () => {
        expect(parseCourseCaptionJson('bilibili', biliBody)).toEqual([cue]);
        expect(parseCourseCaptionJson('bilibili', {body: [null, {}, {from: '0', to: 1, content: 'bad'},
            {from: 1, to: 2, content: 1}, {from: 1, content: 'bad'}, {from: -1, to: 1, content: 'bad'}, {from: 0, to: Infinity, content: 'bad'},
            {from: 2, to: 1, content: 'bad'}, {from: NaN, to: 1, content: 'bad'}]})).toEqual([]);
        expect(parseCourseCaptionJson('bilibili', {})).toEqual([]);
        expect(parseCourseCaptionJson('bilibili', {body: new Array(200001)})).toEqual([]);
        expect(parseCourseCaptionJson('edx', transcript)).toEqual([cue]);
        expect(parseCourseCaptionJson('edx', {start: [0, 1000], text: ['First.', 'Last.']})).toEqual([
            {startMs: 0, durationMs: 1000, text: 'First.'}, {startMs: 1000, durationMs: 3000, text: 'Last.'},
        ]);
        for (const value of [{}, {start: [], text: 1}, {start: [0], text: []}, {start: [], text: [], end: 1},
            {start: [0], text: ['x'], end: []}, {start: ['x'], text: ['x']}, {start: [0], end: ['x'], text: ['x']},
            {start: [0], end: [1000], text: [1]}, {start: new Array(200001), text: new Array(200001)}]) {
            expect(parseCourseCaptionJson('edx', value)).toEqual([]);
        }
    });
});

function sourceFixture(base = edx, bodies: unknown[] = [transcript]) {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
        const next = bodies.shift();
        if (next instanceof Error) throw next;
        return typeof next === 'string' ? new Response(next) : json(next);
    });
    const manifest = vi.fn(async () => 456), changed = vi.fn(), resources = vi.fn(() => [] as string[]);
    const source = new CourseCaptionSource({base, fetch, manifest, changed, resources});
    const request: CourseCaptionRequest = base === bili ? {platform: 'bilibili', key: 'BV1xx411c7mD:2', id: 'BV1xx411c7mD:2', language: '', url: ''}
        : base === udemy ? {platform: 'udemy', key: 'programming/123', id: 'programming/123', language: '', url: ''}
        : {platform: 'edx', key: 'block:en', id: 'block', language: 'en', url: new URL('/transcript/en', base).href};
    return {source, fetch, manifest, changed, resources, request};
}
async function settled(source: CourseCaptionSource) { await vi.waitFor(() => expect(source.status).not.toBe('loading')); }

describe('课程字幕请求生命周期', () => {
    it('读取 Coursera 完整 VTT，跨域不带凭据，错误响应不给学习和导出提供时间轴', async () => {
        const f = sourceFixture(coursera, [vtt, 'Not a VTT response']);
        const request: CourseCaptionRequest = {platform: 'coursera', id: 'Ab12', key: 'Ab12:en', language: 'en-US',
            url: 'https://d3c33hcgiwev3.cloudfront.net/audio.en.vtt'};
        f.source.sync(request, 'first lecture');
        await settled(f.source);
        expect(f.source.status).toBe('ready');
        expect(f.source.cues).toEqual([cue]);
        expect(f.source.language).toBe('en-US');
        expect(f.fetch).toHaveBeenCalledExactlyOnceWith(request.url, expect.objectContaining({credentials: 'omit'}));
        f.source.sync({...request, key: 'Ab13:en', url: new URL('/vtt/en.vtt', coursera).href}, 'next lecture');
        await settled(f.source);
        expect(f.source.status).toBe('error');
        expect(f.source.cues).toEqual([]);
        expect(f.fetch).toHaveBeenLastCalledWith('https://www.coursera.org/vtt/en.vtt', expect.objectContaining({credentials: 'include'}));
    });
    it('B 站目标语言变化会取消旧轨道加载，迟到的英文字幕不会覆盖新选中的中文', async () => {
        const f = sourceFixture(bili);
        let finishEnglish!: (response: Response) => void;
        f.fetch.mockImplementation(async input => {
            const url = String(input);
            if (url.includes('api.bilibili.com')) return json({code: 0, data: {cid: 456, subtitle: {subtitles: [
                {...biliTrack('zh-Hans'), subtitle_url: '//aisubtitle.hdslb.com/zh.json'},
                {...biliTrack('en-US'), subtitle_url: '//aisubtitle.hdslb.com/en.json'},
            ]}}});
            if (url.endsWith('/en.json')) return new Promise(resolve => {finishEnglish = resolve;});
            return json({body: [{from: 0, to: 1, content: '当前选择的中文字幕。'}]});
        });
        f.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'same-media');
        await vi.waitFor(() => expect(finishEnglish).toBeTypeOf('function'));
        const oldSignal = f.fetch.mock.calls[1][1]!.signal!;
        f.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'en'), 'same-media');
        expect(oldSignal.aborted).toBe(true); await settled(f.source);
        finishEnglish(json(biliBody)); await new Promise(resolve => setTimeout(resolve, 0));
        expect(f.source.status).toBe('ready'); expect(f.source.language).toBe('zh-Hans');
        expect(f.source.cues).toEqual([{startMs: 0, durationMs: 1000, text: '当前选择的中文字幕。'}]);
        expect(f.manifest).toHaveBeenCalledTimes(1);
        expect(f.fetch.mock.calls.filter(([url]) => String(url).includes('api.bilibili.com'))).toHaveLength(1);
        expect(f.changed).toHaveBeenCalledOnce();
        // 切换回未缓存的英文字幕仅拉取 CDN JSON；再切回中文零请求直接命中轨道缓存。
        f.fetch.mockImplementation(async input => {
            const url = String(input);
            return json({body: [{from: 0, to: 1, content: url.endsWith('/en.json') ? cue.text : '当前选择的中文字幕。'}]});
        });
        const beforeFetch = f.fetch.mock.calls.length;
        f.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'same-media');
        await settled(f.source);
        expect(f.fetch).toHaveBeenCalledTimes(beforeFetch + 1);
        expect(String(f.fetch.mock.calls.at(-1)![0])).toContain('/en.json');
        expect(f.source.language).toBe('en-US');
        const cachedCount = f.fetch.mock.calls.length;
        f.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'en'), 'same-media');
        expect(f.source.status).toBe('ready'); expect(f.source.language).toBe('zh-Hans');
        expect(f.fetch).toHaveBeenCalledTimes(cachedCount);
        // 相同目标语言或相同最高分轨道不触发请求。
        f.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'en'), 'same-media');
        f.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'fr'), 'same-media');
        expect(f.fetch).toHaveBeenCalledTimes(cachedCount);
        // 未完成加载时（无轨道缓存）切换 target，仅更新目标偏好而不重启 manifest/WBI 请求。
        let resolveTracks!: (res: Response) => void;
        const late = sourceFixture(bili);
        late.fetch.mockImplementation(async input => {
            if (String(input).includes('api.bilibili.com')) return new Promise(resolve => { resolveTracks = resolve; });
            return json({body: [{from: 0, to: 1, content: 'Late target zh.'}]});
        });
        late.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'late-target');
        late.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'en'), 'late-target');
        late.source.sync({...getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'en')!, target: undefined}, 'late-target');
        late.source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'en'), 'late-target');
        expect(late.manifest).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(resolveTracks).toBeTypeOf('function'));
        resolveTracks(json({code: 0, data: {cid: 456, subtitle: {subtitles: [
            {...biliTrack('zh-Hans'), subtitle_url: '//aisubtitle.hdslb.com/zh.json'},
            {...biliTrack('en-US'), subtitle_url: '//aisubtitle.hdslb.com/en.json'},
        ]}}}));
        await settled(late.source);
        expect(late.source.language).toBe('zh-Hans');
        expect(late.source.cues[0].text).toBe('Late target zh.');

        // 加载同一条轨道期间 target 变化但仍选中该轨时保持 in-flight 请求；动态 base 不再信任相对轨道时安全退出。
        let resolveSlow!: (res: Response) => void;
        let currentBase = bili;
        const slowSame = new CourseCaptionSource({
            base: () => currentBase,
            fetch: async input => {
                if (String(input).includes('api.bilibili.com')) return json({code: 0, data: {cid: 456, subtitle: {subtitles: [{lan: 'en', subtitle_url: '/rel.json'}]}}});
                return new Promise<Response>(resolve => { resolveSlow = resolve; });
            },
            manifest: vi.fn(async () => 456), resources: () => [], changed: vi.fn(),
        });
        slowSame.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'same-loading');
        await vi.waitFor(() => expect(resolveSlow).toBeTypeOf('function'));
        slowSame.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'fr'), 'same-loading');
        resolveSlow(json(biliBody));
        await settled(slowSame);
        expect(slowSame.status).toBe('ready');
        currentBase = new URL('https://evil.test/');
        slowSame.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'de'), 'same-loading');
        expect(slowSame.status).toBe('ready');
    });

    it('B 站优先复用桥接捕获的 WBI 字幕元数据，跳过 /x/player/v2 与 1500ms 延迟复查', async () => {
        vi.useFakeTimers();
        const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
            expect(String(input)).toBe('https://aisubtitle.hdslb.com/wbi.json');
            return json(biliBody);
        });
        const captured = vi.fn(() => [{lan: 'en', subtitle_url: 'https://aisubtitle.hdslb.com/wbi.json'}]);
        const source = new CourseCaptionSource({
            base: bili, fetch: fetchFn, manifest: vi.fn(async () => 456), resources: () => [],
            capturedSubtitles: captured, changed: vi.fn(),
        });
        source.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'wbi-hit');
        await vi.advanceTimersByTimeAsync(0);
        expect(source.status).toBe('ready');
        expect(source.cues).toEqual([cue]);
        expect(captured).toHaveBeenCalledWith(456, expect.any(AbortSignal), false);
        expect(fetchFn).toHaveBeenCalledTimes(1);

        // 捕获到空列表 [] 时立即收敛 empty，跳过 /x/player/v2 与 1500ms 休眠。
        const emptyFetch = vi.fn();
        const emptySource = new CourseCaptionSource({
            base: bili, fetch: emptyFetch, manifest: vi.fn(async () => 456), resources: () => [],
            capturedSubtitles: () => [], changed: vi.fn(),
        });
        emptySource.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'wbi-empty');
        await vi.advanceTimersByTimeAsync(0);
        expect(emptySource.status).toBe('empty');
        expect(emptyFetch).not.toHaveBeenCalled();

        // 初始未捕获、1500ms 复查时命中迟到捕获（有轨 / 空轨 / 复查等待期间 clear）。
        let latePayload: readonly unknown[] | null = null;
        const recheckFetch = vi.fn(async (input: RequestInfo | URL) => {
            if (String(input).includes('hdslb.com')) return json(biliBody);
            return json({code: 0, data: {cid: 456, subtitle: {subtitles: []}}});
        });
        const recheckSource = new CourseCaptionSource({
            base: bili, fetch: recheckFetch, manifest: vi.fn(async () => 456), resources: () => [],
            capturedSubtitles: () => latePayload, changed: vi.fn(),
        });
        recheckSource.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'wbi-recheck');
        await vi.advanceTimersByTimeAsync(0);
        expect(recheckSource.status).toBe('loading');
        latePayload = [{lan: 'en', subtitle_url: 'https://aisubtitle.hdslb.com/recheck.json'}];
        await vi.advanceTimersByTimeAsync(1500);
        expect(recheckSource.status).toBe('ready');
        expect(recheckFetch.mock.calls.filter(([u]) => String(u).includes('wbi/v2'))).toHaveLength(0);

        latePayload = null;
        recheckSource.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'wbi-recheck-empty');
        await vi.advanceTimersByTimeAsync(0);
        latePayload = [];
        await vi.advanceTimersByTimeAsync(1500);
        expect(recheckSource.status).toBe('empty');

        let resolveLateQuery!: (value: readonly unknown[] | null) => void;
        const abortRecheck = new CourseCaptionSource({
            base: bili, fetch: async () => json({code: 0, data: {cid: 456, subtitle: {subtitles: []}}}),
            manifest: vi.fn(async () => 456), resources: () => [],
            capturedSubtitles: (_cid, _sig, refresh) => refresh ? new Promise(resolve => { resolveLateQuery = resolve; }) : null,
            changed: vi.fn(),
        });
        abortRecheck.sync(getCourseCaptionRequest('bilibili', bili, video(), 'auto', 'zh-Hans'), 'wbi-abort');
        await vi.advanceTimersByTimeAsync(1500);
        abortRecheck.clear();
        resolveLateQuery([{lan: 'en', subtitle_url: 'https://aisubtitle.hdslb.com/stale.json'}]);
        await vi.advanceTimersByTimeAsync(0);
        expect(abortRecheck.status).toBe('idle');
    });

    it('Udemy 按 origin+slug 有界缓存 64 条课程元数据并支持 LRU 淘汰', async () => {
        let currentBase = udemy;
        const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/courses/')) return json({id: 77, locale: {locale: 'en_US'}});
            if (url.includes('/subscribed-courses/')) return json({asset: {captions: [caption()]}});
            return new Response(vtt);
        });
        const source = new CourseCaptionSource({
            base: () => currentBase, fetch: fetchFn, manifest: vi.fn(async () => 456), resources: () => [], changed: vi.fn(),
        });
        const courseCalls = () => fetchFn.mock.calls.filter(([u]) => String(u).includes('/courses/')).length;
        source.sync({platform: 'udemy', key: 'programming/1', id: 'programming/1', language: '', url: ''}, 'u1');
        await settled(source);
        source.sync({platform: 'udemy', key: 'programming/2', id: 'programming/2', language: '', url: ''}, 'u2');
        await settled(source);
        expect(courseCalls()).toBe(1);
        // 不同企业子域隔离缓存键。
        currentBase = new URL('https://other.udemy.com/course/programming/learn/lecture/1/');
        source.sync({platform: 'udemy', key: 'programming/1', id: 'programming/1', language: '', url: ''}, 'u3');
        await settled(source);
        expect(courseCalls()).toBe(2);
        // 填满 64 项后淘汰最旧课程（udemy|programming），再插入一项淘汰 other.udemy.com|programming。
        currentBase = udemy;
        for (let i = 0; i < 64; i += 1) {
            source.sync({platform: 'udemy', key: `course-${i}/1`, id: `course-${i}/1`, language: '', url: ''}, `fill-${i}`);
            await settled(source);
        }
        expect(courseCalls()).toBe(66);
        // other.udemy.com|programming 已在 LRU 中被淘汰，重新拉取。
        currentBase = new URL('https://other.udemy.com/course/programming/learn/lecture/2/');
        source.sync({platform: 'udemy', key: 'programming/2', id: 'programming/2', language: '', url: ''}, 'evicted');
        await settled(source);
        expect(courseCalls()).toBe(67);
    });

    it('同一身份只读取一次，关闭后清空；失败需明确重试', async () => {
        const f = sourceFixture(edx, [new Error('offline'), transcript]);
        f.source.sync(null, 'media'); expect(f.fetch).not.toHaveBeenCalled();
        f.source.sync(f.request, 'media'); f.source.sync(f.request, 'media'); await settled(f.source);
        expect(f.source.status).toBe('error'); expect(f.fetch).toHaveBeenCalledOnce(); expect(f.changed).toHaveBeenCalledOnce();
        f.source.sync(f.request, 'media'); expect(f.fetch).toHaveBeenCalledOnce();
        f.source.retry(); f.source.sync(f.request, 'media'); await settled(f.source);
        expect(f.source.cues).toEqual([cue]); expect(f.source.language).toBe('en');
        expect(f.fetch.mock.calls[1][0]).toBe('https://courses.edx.org/transcript/en');
        f.source.sync(null, ''); expect(f.source.status).toBe('idle'); expect(f.source.cues).toEqual([]);
    });
    it('换视频或语言时取消并拒绝旧响应；旧失败不改变新状态', async () => {
        let complete!: (value: Response) => void;
        const f = sourceFixture();
        f.fetch.mockImplementationOnce(() => new Promise(resolve => {complete = resolve;}));
        f.source.sync(f.request, 'old');
        const signal = (f.fetch.mock.calls[0] as unknown as [string, RequestInit])[1].signal!;
        f.source.sync({...f.request, key: 'block:es', language: 'es'}, 'new');
        expect(signal.aborted).toBe(true);
        await settled(f.source); complete(json({start: [0], text: ['Stale']}));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(f.source.cues).toEqual([cue]); expect(f.source.language).toBe('es'); expect(f.changed).toHaveBeenCalledOnce();
        f.source.clear();
    });
    it('正文读取结束和时间轴发布之间关闭，不提交迟到字幕或通知', async () => {
        const f = sourceFixture();
        f.fetch.mockImplementationOnce(async (_input, init) => {
            init!.signal!.addEventListener('abort', () => f.source.clear(), {once: true});
            return json(transcript);
        });
        f.source.sync(f.request, 'media');
        await vi.waitFor(() => expect(f.source.status).toBe('idle'));
        expect(f.source.cues).toEqual([]); expect(f.changed).not.toHaveBeenCalled();
    });
    it('B 站优先当前 CID 签名资源，限制域名，元数据错配拒绝提交', async () => {
        const f = sourceFixture(bili, [{code: 0, data: {cid: 456, subtitle: {subtitles: [biliTrack('ai-en'), biliTrack()]}}}, biliBody]);
        f.resources.mockReturnValue(['https://api.bilibili.com/x/player/v2?cid=456&w_rid=signed', 'bad',
            'https://evil.test/x/player/v2?cid=456', 'https://api.bilibili.com/x/player/wbi/v2?cid=999']);
        f.source.sync(f.request, 'media'); await settled(f.source);
        expect(f.fetch.mock.calls[0][0]).toContain('w_rid=signed'); expect(f.source.cues).toEqual([cue]);
        expect(f.manifest).toHaveBeenCalledWith('BV1xx411c7mD:2', expect.any(AbortSignal));
        f.source.clear();
        const mismatch = sourceFixture(bili, [{code: 0, data: {cid: 999}}]); mismatch.source.sync(mismatch.request, 'media'); await settled(mismatch.source);
        expect(mismatch.source.status).toBe('error');
    });
    it('B 站无签名资源回退固定接口，支持番剧 ep_id/season_id，没有字幕时保持空状态', async () => {
        vi.useFakeTimers();
        const ep = sourceFixture(bili, [{code: 0, data: {cid: 456, subtitle: {subtitles: []}}}]);
        ep.source.sync({platform: 'bilibili', key: 'ep123', id: 'ep123', language: '', url: ''}, 'bangumi-ep');
        await vi.advanceTimersByTimeAsync(0);
        expect(ep.source.status).toBe('loading');
        await vi.advanceTimersByTimeAsync(1500);
        expect(String(ep.fetch.mock.calls[0][0])).toContain('ep_id=123');
        expect(ep.source.status).toBe('empty');
        const ss = sourceFixture(bili, [{code: 0, data: {cid: 456, subtitle: {subtitles: []}}}]);
        ss.source.sync({platform: 'bilibili', key: 'ss456', id: 'ss456', language: '', url: ''}, 'bangumi-ss');
        await vi.advanceTimersByTimeAsync(1500);
        expect(String(ss.fetch.mock.calls[0][0])).toContain('season_id=456');
        expect(ss.source.status).toBe('empty');
        const f = sourceFixture(bili, [{code: 0, data: {cid: 456, subtitle: {subtitles: []}}}]);
        f.source.sync(f.request, 'media');
        await vi.advanceTimersByTimeAsync(1500);
        expect(f.fetch.mock.calls[0][0]).toBe('https://api.bilibili.com/x/player/v2?cid=456&bvid=BV1xx411c7mD');
        expect(f.source.status).toBe('empty');
        f.source.retry(); f.source.sync({...f.request, id: 'av123:1', key: 'av123:1'}, 'media');
        await vi.advanceTimersByTimeAsync(1500);
        expect(f.fetch.mock.calls[1][0]).toBe('https://api.bilibili.com/x/player/v2?cid=456&aid=123');
    });
    it.each([
        {code: -400, data: {cid: 456, subtitle: {subtitles: []}}},
        {data: {cid: 456, subtitle: {subtitles: []}}},
        {code: 0, data: {cid: 456}},
        {code: 0, data: {cid: 456, subtitle: {subtitles: null}}},
        {code: 0, data: {cid: 456, subtitle: {subtitles: [{lan: 'en', subtitle_url: 'https://unavailable.test/subtitle'}]}}},
    ])('B 站未能确认空轨道列表时保留错误而非空状态 %#', async response => {
        const f = sourceFixture(bili, [response]); f.source.sync(f.request, 'media'); await settled(f.source);
        expect(f.source.status).toBe('error'); expect(f.source.cues).toEqual([]);
    });
    it.each([{}, {body: []}, {body: [{from: 1, to: 0, content: 'bad'}]}])('已存在字幕轨但内容不可用时不声明无字幕 %#', async body => {
        const f = sourceFixture(bili, [{code: 0, data: {cid: 456, subtitle: {subtitles: [biliTrack()]}}}, body]);
        f.source.sync(f.request, 'media'); await settled(f.source);
        expect(f.source.status).toBe('error'); expect(f.fetch).toHaveBeenCalledTimes(2);
    });
    it('Udemy Business 从当前公司域读取原文，CDN 请求不携带凭据', async () => {
        const f = sourceFixture(udemy, [{id: 77, locale: {locale: 'en_US'}}, {asset: {captions: [caption('zh_CN'), caption()]}}, vtt]);
        f.source.sync(f.request, 'media'); await settled(f.source);
        expect(f.source.cues).toEqual([cue]); expect(f.source.language).toBe('en-US');
        expect(f.fetch.mock.calls[0][0]).toContain('https://company.udemy.com/api-2.0/courses/programming/');
        expect(f.fetch.mock.calls[1][0]).toContain('/subscribed-courses/77/lectures/123/');
        const calls = f.fetch.mock.calls as unknown as [string, RequestInit][];
        expect(calls.map(call => call[1].credentials)).toEqual(['include', 'include', 'omit']);
    });
    it.each([
        [{id: 'wrong'}], [{id: 0}], [{id: 77}], [{id: 77, locale: {locale: ''}}],
        [{id: 77, locale: {locale: 'en'}}, {}],
        [{id: 77, locale: {locale: 'en'}}, {asset: {captions: [caption()]}}, 'wrong format'],
    ])('Udemy 元数据或格式异常可重试且不冒充无字幕 %j', async (...bodies) => {
        const f = sourceFixture(udemy, bodies); f.source.sync(f.request, 'media'); await settled(f.source); expect(f.source.status).toBe('error');
    });
    it('Udemy 没有原语言字幕时不翻译机译轨，空 edX 时间轴保持空状态', async () => {
        const f = sourceFixture(udemy, [{id: 77, locale: {locale: 'en'}}, {asset: {captions: [caption('zh_CN')]}}]);
        f.source.sync(f.request, 'media'); await settled(f.source); expect(f.source.status).toBe('empty'); expect(f.fetch).toHaveBeenCalledTimes(2);
        const empty = sourceFixture(edx, [{start: [], text: []}]); empty.source.sync(empty.request, 'm'); await settled(empty.source); expect(empty.source.status).toBe('empty');
    });

    it('支持动态 base 回调以适配 SPA 路由迁移', async () => {
        let currentBase = new URL('https://company-a.udemy.com/course/programming/learn/lecture/123/');
        const fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/courses/')) return json({id: 77, locale: {locale: 'en_US'}});
            if (url.includes('/subscribed-courses/')) return json({asset: {captions: [caption()]}});
            return new Response(vtt);
        });
        const source = new CourseCaptionSource({
            base: () => currentBase,
            fetch,
            manifest: vi.fn(async () => 456),
            resources: () => [],
            changed: vi.fn(),
        });
        currentBase = new URL('https://company-b.udemy.com/course/programming/learn/lecture/124/');
        source.sync({platform: 'udemy', key: 'programming/124', id: 'programming/124', language: '', url: ''}, 'spa');
        await settled(source);
        expect(source.status).toBe('ready');
        expect(fetch.mock.calls[0][0]).toContain('https://company-b.udemy.com/api-2.0/courses/programming/');
    });

    it('对瞬态网络/5xx/超时执行有界重试并在取消或耗尽后收敛', async () => {
        vi.useFakeTimers();
        // 1) TypeError + 503 -> 第三次成功
        const responses: Array<Response | Error> = [
            new TypeError('Failed to fetch'),
            new Response('', {status: 503}),
            json(transcript),
        ];
        const fetch = vi.fn(async () => {
            const next = responses.shift()!;
            if (next instanceof Error) throw next;
            return next;
        });
        const changed = vi.fn();
        const source = new CourseCaptionSource({base: edx, fetch, manifest: vi.fn(async () => 456), resources: () => [], changed});
        const request: CourseCaptionRequest = {platform: 'edx', key: 'block:en', id: 'block', language: 'en', url: new URL('/transcript/en', edx).href};
        source.sync(request, 'retry-ok');
        await vi.advanceTimersByTimeAsync(0);
        expect(source.status).toBe('loading'); expect(fetch).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(800);
        expect(source.status).toBe('loading'); expect(fetch).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(2000);
        expect(source.status).toBe('ready'); expect(fetch).toHaveBeenCalledTimes(3); expect(source.cues).toEqual([cue]);

        // 2) TimeoutError 耗尽 2 次自动重试后进入 error
        const timeoutFetch = vi.fn(async () => { throw new DOMException('timeout', 'TimeoutError'); });
        const exhausted = new CourseCaptionSource({base: edx, fetch: timeoutFetch, manifest: vi.fn(async () => 456), resources: () => [], changed: vi.fn()});
        exhausted.sync(request, 'exhausted');
        await vi.advanceTimersByTimeAsync(800);
        await vi.advanceTimersByTimeAsync(2000);
        expect(exhausted.status).toBe('error'); expect(timeoutFetch).toHaveBeenCalledTimes(3);

        // 3) 退避期间 clear() 取消重试并释放定时器
        const abortFetch = vi.fn(async () => { throw new Error('字幕播放器身份读取超时'); });
        const aborted = new CourseCaptionSource({base: edx, fetch: abortFetch, manifest: vi.fn(async () => 456), resources: () => [], changed: vi.fn()});
        aborted.sync(request, 'abort-backoff');
        await vi.advanceTimersByTimeAsync(100);
        expect(abortFetch).toHaveBeenCalledTimes(1);
        aborted.clear();
        await vi.advanceTimersByTimeAsync(5000);
        expect(abortFetch).toHaveBeenCalledTimes(1); expect(aborted.status).toBe('idle');

        // 4) 非 Error 异常不重试，但跨 realm 的 TimeoutError 与数值 statusCode 429/5xx 会重试，非 429/5xx 不重试
        const nonErrorFetch = vi.fn(async () => { throw 'raw-failure'; });
        const nonError = new CourseCaptionSource({base: edx, fetch: nonErrorFetch, manifest: vi.fn(async () => 456), resources: () => [], changed: vi.fn()});
        nonError.sync(request, 'non-error');
        await vi.advanceTimersByTimeAsync(0);
        expect(nonError.status).toBe('error'); expect(nonErrorFetch).toHaveBeenCalledTimes(1);

        const crossRealmErrors: Array<unknown> = [
            {name: 'TimeoutError'},
            {statusCode: 429},
            json(transcript),
        ];
        const crossRealmFetch = vi.fn(async () => {
            const next = crossRealmErrors.shift()!;
            if (next instanceof Response) return next;
            throw next;
        });
        const crossRealm = new CourseCaptionSource({base: edx, fetch: crossRealmFetch, manifest: vi.fn(async () => 456), resources: () => [], changed: vi.fn()});
        crossRealm.sync(request, 'cross-realm');
        await vi.advanceTimersByTimeAsync(800);
        await vi.advanceTimersByTimeAsync(2000);
        expect(crossRealm.status).toBe('ready'); expect(crossRealmFetch).toHaveBeenCalledTimes(3);

        const status5xxErrors: Array<unknown> = [{statusCode: 502}, json(transcript)];
        const status5xxFetch = vi.fn(async () => {
            const next = status5xxErrors.shift()!;
            if (next instanceof Response) return next;
            throw next;
        });
        const status5xx = new CourseCaptionSource({base: edx, fetch: status5xxFetch, manifest: vi.fn(async () => 456), resources: () => [], changed: vi.fn()});
        status5xx.sync(request, 'status-5xx');
        await vi.advanceTimersByTimeAsync(800);
        expect(status5xx.status).toBe('ready'); expect(status5xxFetch).toHaveBeenCalledTimes(2);

        const status404Fetch = vi.fn(async () => { throw {statusCode: 404}; });
        const status404 = new CourseCaptionSource({base: edx, fetch: status404Fetch, manifest: vi.fn(async () => 456), resources: () => [], changed: vi.fn()});
        status404.sync(request, 'status-404');
        await vi.advanceTimersByTimeAsync(0);
        expect(status404.status).toBe('error'); expect(status404Fetch).toHaveBeenCalledTimes(1);

        // 5) 在瞬态错误抛出前信号已中止时，waitWithAbort 立即拒绝而不调度重试定时器
        let preAbortedSource!: CourseCaptionSource;
        const preAbortManifest = vi.fn(async () => {
            preAbortedSource.clear();
            throw new TypeError('aborted manifest');
        });
        preAbortedSource = new CourseCaptionSource({base: bili, fetch: vi.fn(), manifest: preAbortManifest, resources: () => [], changed: vi.fn()});
        preAbortedSource.sync({platform: 'bilibili', key: 'BV1xx411c7mD:2', id: 'BV1xx411c7mD:2', language: '', url: ''}, 'pre-aborted');
        await vi.advanceTimersByTimeAsync(5000);
        expect(preAbortManifest).toHaveBeenCalledTimes(1);
        expect(preAbortedSource.status).toBe('idle');
    });

    it('B 站无签名空列表在 1500ms 复查期间保持 loading，复查迟到 wbi/v2 或确认空/失败后才收敛', async () => {
        vi.useFakeTimers();
        let resourceList: string[] = [];
        const fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('wbi/v2')) return json({code: 0, data: {cid: 456, subtitle: {subtitles: [biliTrack()]}}});
            if (url.includes('hdslb.com')) return json(biliBody);
            return json({code: 0, data: {cid: 456, subtitle: {subtitles: []}}});
        });
        const changed = vi.fn();
        const source = new CourseCaptionSource({base: bili, fetch, manifest: vi.fn(async () => 456), resources: () => resourceList, changed});
        const request: CourseCaptionRequest = {platform: 'bilibili', key: 'BV1xx411c7mD:2', id: 'BV1xx411c7mD:2', language: '', url: ''};
        source.sync(request, 'late-wbi');
        await vi.advanceTimersByTimeAsync(0);
        expect(source.status).toBe('loading'); expect(changed).not.toHaveBeenCalled();
        resourceList = ['https://api.bilibili.com/x/player/wbi/v2?cid=456&w_rid=late'];
        await vi.advanceTimersByTimeAsync(1500);
        expect(source.status).toBe('ready'); expect(source.cues).toEqual([cue]); expect(changed).toHaveBeenCalledTimes(1);

        // 1500ms 后仅有我们自己发起的无签名 /x/player/v2 时，不能误当签名接口触发冗余重抓，到期收敛为 empty
        resourceList = ['https://api.bilibili.com/x/player/v2?cid=456&bvid=BV1xx411c7mD'];
        source.clear();
        source.sync(request, 'unsigned-only');
        await vi.advanceTimersByTimeAsync(0);
        expect(source.status).toBe('loading');
        const beforeCount = fetch.mock.calls.length;
        await vi.advanceTimersByTimeAsync(1500);
        expect(fetch).toHaveBeenCalledTimes(beforeCount); expect(source.status).toBe('empty');

        // 复查发现签名接口仍为空列表时到期收敛为 empty 并通知一次
        const emptyWbiFetch = vi.fn(async () => json({code: 0, data: {cid: 456, subtitle: {subtitles: []}}}));
        let emptyWbiResources: string[] = [];
        const emptyWbiChanged = vi.fn();
        const emptyWbiSource = new CourseCaptionSource({base: bili, fetch: emptyWbiFetch, manifest: vi.fn(async () => 456), resources: () => emptyWbiResources, changed: emptyWbiChanged});
        emptyWbiSource.sync(request, 'empty-wbi');
        await vi.advanceTimersByTimeAsync(0);
        expect(emptyWbiSource.status).toBe('loading');
        emptyWbiResources = ['https://api.bilibili.com/x/player/wbi/v2?cid=456&w_rid=empty'];
        await vi.advanceTimersByTimeAsync(1500);
        expect(emptyWbiSource.status).toBe('empty');
        expect(emptyWbiChanged).toHaveBeenCalledTimes(1);

        // 复查发现签名接口但读取失败时到期收敛为 empty 并通知一次
        const failFetch = vi.fn(async (input: RequestInfo | URL) => {
            if (String(input).includes('wbi/v2')) throw new Error('wbi failed');
            return json({code: 0, data: {cid: 456, subtitle: {subtitles: []}}});
        });
        let failResources: string[] = [];
        const failChanged = vi.fn();
        const failSource = new CourseCaptionSource({base: bili, fetch: failFetch, manifest: vi.fn(async () => 456), resources: () => failResources, changed: failChanged});
        failSource.sync(request, 'fail-wbi');
        await vi.advanceTimersByTimeAsync(0);
        expect(failSource.status).toBe('loading');
        failResources = ['https://api.bilibili.com/x/player/wbi/v2?cid=456&w_rid=fail'];
        await vi.advanceTimersByTimeAsync(1500);
        expect(failSource.status).toBe('empty');
        expect(failChanged).toHaveBeenCalledTimes(1);

        // 复查中清理由 abort 保护，迟到成功或失败均不覆盖已清理状态
        const slowFetch = vi.fn(async () => json({code: 0, data: {cid: 456, subtitle: {subtitles: []}}}));
        let slowResources: string[] = [];
        const slowChanged = vi.fn();
        const slowSource = new CourseCaptionSource({base: bili, fetch: slowFetch, manifest: vi.fn(async () => 456), resources: () => slowResources, changed: slowChanged});
        const slowInternal = slowSource as unknown as {loadBilibiliFromUrl: (...args: unknown[]) => Promise<{language: string; cues: unknown[]}>};
        const origLoadBilibili = slowInternal.loadBilibiliFromUrl.bind(slowSource);
        let loadCount = 0;
        vi.spyOn(slowInternal, 'loadBilibiliFromUrl').mockImplementation(async (...args: unknown[]) => {
            loadCount += 1;
            if (loadCount === 2) {
                slowSource.clear();
                return {language: '', cues: []};
            }
            return origLoadBilibili(...args);
        });
        slowSource.sync(request, 'slow-wbi');
        await vi.advanceTimersByTimeAsync(0);
        slowResources = ['https://api.bilibili.com/x/player/wbi/v2?cid=456&w_rid=slow'];
        await vi.advanceTimersByTimeAsync(1500);
        await vi.advanceTimersByTimeAsync(0);
        expect(loadCount).toBe(2);
        expect(slowSource.status).toBe('idle');
        expect(slowChanged).not.toHaveBeenCalled();

        let rejectLate!: (error: Error) => void;
        const slowFailFetch = vi.fn(async (input: RequestInfo | URL) => {
            if (String(input).includes('wbi/v2')) return new Promise<Response>((_resolve, reject) => { rejectLate = reject; });
            return json({code: 0, data: {cid: 456, subtitle: {subtitles: []}}});
        });
        let slowFailResources: string[] = [];
        const slowFailChanged = vi.fn();
        const slowFailSource = new CourseCaptionSource({base: bili, fetch: slowFailFetch, manifest: vi.fn(async () => 456), resources: () => slowFailResources, changed: slowFailChanged});
        slowFailSource.sync(request, 'slow-fail-wbi');
        await vi.advanceTimersByTimeAsync(0);
        slowFailResources = ['https://api.bilibili.com/x/player/wbi/v2?cid=456&w_rid=slow-fail'];
        await vi.advanceTimersByTimeAsync(1500);
        slowFailSource.clear();
        rejectLate(new Error('late wbi failure'));
        await vi.advanceTimersByTimeAsync(0);
        expect(slowFailSource.status).toBe('idle');
        expect(slowFailChanged).not.toHaveBeenCalled();

        // 复查定时器等待期内 clear() 会立即取消定时器，不会在 1500ms 后误转 empty
        const cancelTimerFetch = vi.fn(async () => json({code: 0, data: {cid: 456, subtitle: {subtitles: []}}}));
        const cancelTimerChanged = vi.fn();
        const cancelTimerSource = new CourseCaptionSource({base: bili, fetch: cancelTimerFetch, manifest: vi.fn(async () => 456), resources: () => [], changed: cancelTimerChanged});
        cancelTimerSource.sync(request, 'cancel-recheck-timer');
        await vi.advanceTimersByTimeAsync(500);
        expect(cancelTimerSource.status).toBe('loading');
        cancelTimerSource.clear();
        await vi.advanceTimersByTimeAsync(2000);
        expect(cancelTimerSource.status).toBe('idle');
        expect(cancelTimerChanged).not.toHaveBeenCalled();
    });
});

function bridgePage(withDocument = false) {
    const dom = withDocument ? new EventTarget() : undefined;
    const page = new EventTarget() as unknown as Window & {player?: {getManifest(): unknown}; document?: EventTarget};
    Object.assign(page, {location: bili, postMessage: vi.fn(), ...(dom ? {document: dom} : {})});
    const message = (data: unknown, origin = bili.origin, source: unknown = page) => page.dispatchEvent(Object.assign(new Event('message'), {data, origin, source}));
    const transition = (type: 'pagehide' | 'pageshow', persisted: boolean, trusted = true) => {
        const event = Object.assign(new Event(type), {persisted});
        Object.defineProperty(event, 'isTrusted', {value: trusted});
        page.dispatchEvent(event);
    };
    return {page, dom, message, transition, post: page.postMessage as ReturnType<typeof vi.fn>};
}
describe('只读 B 站播放器桥', () => {
    it('只接受同窗口同源请求，播放器与分 P 一致后才回答；忽略伪造生命周期事件，BFCache 可恢复且禁用清理宿主句柄', () => {
        const f = bridgePage(true); vi.stubGlobal('window', f.page);
        const dispose = startBilibiliCaptionBridgeApp(); expect(installBilibiliCaptionBridge(f.page)).toBe(dispose);
        const request = {type: 'fluent-read:bilibili-caption-manifest:request', requestId: 'id', part: 'BV1xx411c7mD:2'};
        f.message(request); expect(f.post).not.toHaveBeenCalled();
        f.page.player = {getManifest: () => { throw new Error('not ready'); }}; f.message(request);
        f.page.player = {getManifest: () => ({bvid: 'BV1xx411c7mD', aid: 123, p: 2, cid: 456})};
        for (const data of [null, {}, {...request, requestId: 1}, {...request, requestId: 'x'.repeat(101)}, {...request, part: 1}, {...request, part: 'BV1xx411c7mD:1'}]) f.message(data);
        f.message(request, 'https://evil.test'); f.message(request, bili.origin, null); expect(f.post).not.toHaveBeenCalled();
        f.message(request); expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 'id', part: request.part, cid: 456}, bili.origin);
        f.message({...request, part: 'av123:2'}); expect(f.post).toHaveBeenCalledTimes(2);
        f.page.player = {getManifest: () => ({epId: 88, seasonId: 99, cid: 456})};
        f.message({...request, part: 'ep88'}); expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 'id', part: 'ep88', cid: 456}, bili.origin);
        f.message({...request, part: 'ss99'}); expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 'id', part: 'ss99', cid: 456}, bili.origin);
        f.page.player = {getManifest: () => ({epid: 77, ssid: 66, cid: 456})};
        f.message({...request, part: 'ep77'}); expect(f.post).toHaveBeenCalledTimes(5);
        f.message({...request, part: 'ss66'}); expect(f.post).toHaveBeenCalledTimes(6);
        f.page.player = {getManifest: () => ({bvid: 'BV1xx411c7mD', p: 2, cid: 0})}; f.message(request);
        f.page.player = {getManifest: () => ({bvid: 'BV1xx411c7mD', p: 2, cid: '456'})}; f.message(request); expect(f.post).toHaveBeenCalledTimes(6);
        // 伪造 pagehide/pageshow 与非 persisted pageshow 不能干扰桥状态。
        f.page.player = {getManifest: () => ({bvid: 'BV1xx411c7mD', p: 2, cid: 456})};
        f.transition('pagehide', false, false); f.transition('pagehide', true, false);
        f.transition('pageshow', false, true); f.transition('pageshow', true, true);
        f.message(request); expect(f.post).toHaveBeenCalledTimes(7);
        // 可信 BFCache 挂起后暂停监听，伪造或非 persisted pageshow 不恢复，可信 persisted pageshow 才恢复。
        f.transition('pagehide', true, true); f.message(request); expect(f.post).toHaveBeenCalledTimes(7);
        f.transition('pageshow', true, false); f.transition('pageshow', false, true);
        f.message(request); expect(f.post).toHaveBeenCalledTimes(7);
        f.transition('pageshow', true, true); f.message(request); expect(f.post).toHaveBeenCalledTimes(8);
        // 可信非 persisted pagehide 彻底释放并清理宿主全局句柄。
        f.transition('pagehide', false, true); f.message(request); expect(f.post).toHaveBeenCalledTimes(8);
        expect('__fluentReadCaptionManifestBridge' in (f.page as unknown as Record<string, unknown>)).toBe(false);
        dispose();

        // 禁用后再次直接 install 会先清理旧生命周期再重装，避免重复监听。
        const dispose2 = installBilibiliCaptionBridge(f.page);
        f.dom!.dispatchEvent(new CustomEvent('fluentread-bilibili-bridge-dispose'));
        const dispose3 = installBilibiliCaptionBridge(f.page);
        expect(dispose3).not.toBe(dispose2);
        f.message(request); expect(f.post).toHaveBeenCalledTimes(9);
        dispose3();
    });
    it('manifest.p 缺失或非法时默认按第 1P 匹配单 P 与播单播放器', () => {
        const f = bridgePage();
        const dispose = installBilibiliCaptionBridge(f.page);
        for (const p of [undefined, null, 0, -2, 'bad']) {
            f.page.player = {getManifest: () => ({bvid: 'BV1xx411c7mD', aid: 123, p, cid: 789})};
            f.post.mockClear();
            f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 'p1', part: 'BV1xx411c7mD:1'});
            expect(f.post).toHaveBeenCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 'p1', part: 'BV1xx411c7mD:1', cid: 789}, bili.origin);
        }
        dispose();
    });
    it('客户端拒绝错误编号、分 P、来源和 CID，成功后不再轮询', async () => {
        vi.useFakeTimers(); const f = bridgePage(), controller = new AbortController();
        const pending = requestBilibiliCaptionManifest(f.page, 'av123:2', controller.signal);
        const request = f.post.mock.calls[0][0];
        const reply = {...request, type: 'fluent-read:bilibili-caption-manifest:response', cid: 456};
        for (const data of [{}, {...reply, requestId: 'other'}, {...reply, part: 'av123:1'}, {...reply, cid: '456'}, {...reply, cid: 0}]) f.message(data);
        f.message(reply, 'https://evil.test'); f.message(reply, bili.origin, null);
        await vi.advanceTimersByTimeAsync(250); expect(f.post).toHaveBeenCalledTimes(2);
        f.message(reply); await expect(pending).resolves.toBe(456);
        await vi.advanceTimersByTimeAsync(6000); expect(f.post).toHaveBeenCalledTimes(2); controller.abort();
    });
    it('客户端超时、读取中取消与预先取消均释放监听器', async () => {
        vi.useFakeTimers(); const f = bridgePage(), controller = new AbortController();
        const timed = requestBilibiliCaptionManifest(f.page, 'av123:2', controller.signal); const rejected = expect(timed).rejects.toThrow('超时');
        await vi.advanceTimersByTimeAsync(5000); await rejected;
        const aborted = requestBilibiliCaptionManifest(f.page, 'av123:2', controller.signal); const canceled = expect(aborted).rejects.toMatchObject({name: 'AbortError'});
        controller.abort(); await canceled;
        expect(() => requestBilibiliCaptionManifest(f.page, 'av123:2', controller.signal)).toThrow();
        const count = f.post.mock.calls.length; await vi.advanceTimersByTimeAsync(6000); expect(f.post).toHaveBeenCalledTimes(count);
    });
    it('__INITIAL_STATE__ 回退支持 bvid/多 P/aid/番剧，且不误用过期 P1 cid', () => {
        const f = bridgePage();
        const host = f.page as unknown as Record<string, unknown>;
        const dispose = installBilibiliCaptionBridge(f.page);
        host.__INITIAL_STATE__ = {bvid: 'BV1xx411c7mD', aid: 123, p: 1, videoData: {cid: 111}};
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 's1', part: 'BV1xx411c7mD:1'});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 's1', part: 'BV1xx411c7mD:1', cid: 111}, bili.origin);
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 's2', part: 'av123:1'});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 's2', part: 'av123:1', cid: 111}, bili.origin);
        host.__INITIAL_STATE__ = {p: 2, videoData: {bvid: 'BV1xx411c7mD', aid: 123, cid: 111, pages: [{page: 1, cid: 111}, {page: 2, cid: 222}]}};
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 's3', part: 'BV1xx411c7mD:2'});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 's3', part: 'BV1xx411c7mD:2', cid: 222}, bili.origin);
        const beforeMiss = f.post.mock.calls.length;
        host.__INITIAL_STATE__ = {p: 3, videoData: {bvid: 'BV1xx411c7mD', cid: 111, pages: [{page: 1, cid: 111}]}};
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 's4', part: 'BV1xx411c7mD:3'});
        expect(f.post).toHaveBeenCalledTimes(beforeMiss);
        host.__INITIAL_STATE__ = {p: 'bad', epInfo: {id: 55, season_id: 66, cid: 333}};
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 's5', part: 'ep55'});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 's5', part: 'ep55', cid: 333}, bili.origin);
        host.__INITIAL_STATE__ = {epInfo: {id: 55, cid: 333}, mediaInfo: {season_id: 77}};
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 's6', part: 'ss77'});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 's6', part: 'ss77', cid: 333}, bili.origin);
        const beforeBadEp = f.post.mock.calls.length;
        host.__INITIAL_STATE__ = {epInfo: {id: 55, cid: 0}};
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 's6b', part: 'ep55'});
        expect(f.post).toHaveBeenCalledTimes(beforeBadEp);
        // player.getManifest 优先于 __INITIAL_STATE__。
        f.page.player = {getManifest: () => ({epId: 55, cid: 999})};
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 's7', part: 'ep55'});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-manifest:response', requestId: 's7', part: 'ep55', cid: 999}, bili.origin);
        dispose();
    });
    it('fetch/XHR 旁路有界捕获 /x/player/wbi/v2 元数据、剥离敏感字段、支持 LRU 与 BFCache 恢复', async () => {
        const f = bridgePage(true);
        const host = f.page as unknown as Record<string, unknown>;
        const makeStreamResponse = (bodyText: string, status = 200, headers: Record<string, string> = {}) => {
            const bytes = new TextEncoder().encode(bodyText);
            return {
                ok: status >= 200 && status < 300,
                status,
                headers: new Headers(headers),
                clone: () => ({
                    headers: new Headers(headers),
                    body: new ReadableStream<Uint8Array>({
                        start(controller) { controller.enqueue(bytes); controller.close(); },
                    }),
                }),
            } as unknown as Response;
        };
        const makeTextOnlyResponse = (bodyText: string) => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            clone: () => ({headers: new Headers(), body: undefined, text: async () => bodyText}),
        } as unknown as Response);
        const oversizedCancelSpy = vi.fn(() => Promise.reject(new Error('cancel failed')));
        const baseFetch = vi.fn(async (input: RequestInfo | URL) => {
            const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as {url?: unknown} | null)?.url ?? '');
            if (raw.includes('cid=456')) {
                return makeStreamResponse(JSON.stringify({
                    code: 0,
                    data: {
                        cid: 456, aid: 123, bvid: 'BV1xx411c7mD', vip: {status: 1}, login_mid: 999,
                        subtitle: {subtitles: [
                            {lan: 'en', subtitle_url: '//aisubtitle.hdslb.com/cap.json', secret: 'drop'},
                            {lan: 'bad', subtitle_url: 'https://evil.test/steal.json'},
                            {lan: 'broken', subtitle_url: 'https://['},
                            {lan: '', subtitle_url: '//aisubtitle.hdslb.com/empty-lan.json'},
                            {lan: 123, subtitle_url: '//aisubtitle.hdslb.com/non-string-lan.json'},
                        ]},
                    },
                }));
            }
            if (raw.includes('cid=500')) return makeTextOnlyResponse(JSON.stringify({code: 0, data: {cid: 500, subtitle: {subtitles: []}}}));
            if (raw.includes('cid=501')) return makeTextOnlyResponse('x'.repeat(2_000_001));
            if (raw.includes('cid=502')) {
                return {
                    ok: true, status: 200, headers: new Headers({'content-length': '2000001'}),
                    clone: () => ({
                        headers: new Headers({'content-length': '2000001'}),
                        body: {cancel: oversizedCancelSpy},
                    }),
                } as unknown as Response;
            }
            if (raw.includes('cid=514')) {
                return {
                    ok: true, status: 200, headers: new Headers({'content-length': '2000001'}),
                    clone: () => ({
                        headers: new Headers({'content-length': '2000001'}),
                        body: null,
                    }),
                } as unknown as Response;
            }
            if (raw.includes('cid=503')) {
                const big = new TextEncoder().encode('x'.repeat(2_000_001));
                return {
                    ok: true, status: 200, headers: new Headers(),
                    clone: () => ({
                        headers: new Headers(),
                        body: new ReadableStream<Uint8Array>({
                            start(controller) { controller.enqueue(big); },
                            cancel() { return Promise.reject(new Error('cancel failed')); },
                        }),
                    }),
                } as unknown as Response;
            }
            if (raw.includes('cid=504')) return makeStreamResponse('not-json');
            if (raw.includes('cid=505')) return makeStreamResponse(JSON.stringify({code: -400, data: {cid: 505, subtitle: {subtitles: []}}}));
            if (raw.includes('cid=506')) return makeStreamResponse(JSON.stringify({code: 0, data: {cid: 0, subtitle: {subtitles: []}}}));
            if (raw.includes('cid=507')) return makeStreamResponse(JSON.stringify({code: 0, data: {cid: 507, subtitle: {subtitles: null}}}));
            if (raw.includes('cid=508')) return makeStreamResponse(JSON.stringify({code: 0, data: {cid: 508, subtitle: {subtitles: [{lan: 'en', subtitle_url: 'https://evil.test/only-bad.json'}]}}}));
            if (raw.includes('cid=509')) return makeStreamResponse('{}', 500);
            if (raw.includes('cid=510')) return makeStreamResponse('{}', 200);
            if (raw.includes('cid=511')) return {ok: true, status: 200, clone: () => ({headers: new Headers(), body: undefined, text: async () => { throw new Error('clone failed'); }})} as unknown as Response;
            if (raw.includes('cid=512')) return new Promise<Response>(resolve => setTimeout(() => resolve(makeStreamResponse(JSON.stringify({code: 0, data: {cid: 512, subtitle: {subtitles: []}}}))), 10));
            const match = raw.match(/cid=(\d+)/);
            return makeStreamResponse(JSON.stringify({code: 0, data: {cid: Number(match?.[1] || 1), subtitle: {subtitles: []}}}));
        });
        host.fetch = baseFetch;

        class FakeXhr extends EventTarget {
            responseType = '';
            status = 200;
            responseText = '';
            open(_method: string, _url: unknown) { /* noop */ }
            send(_body?: unknown) { this.dispatchEvent(new Event('load')); }
        }
        host.XMLHttpRequest = FakeXhr;
        const originalOpen = FakeXhr.prototype.open;
        const originalSend = FakeXhr.prototype.send;
        f.page.player = {getManifest: () => ({bvid: 'BV1xx411c7mD', p: 2, cid: 456})};

        const dispose = installBilibiliCaptionBridge(f.page);
        const pageFetch = host.fetch as typeof baseFetch;
        expect(pageFetch).not.toBe(baseFetch);
        // 匹配 fetch：String / URL / Request；忽略非 WBI 与非法输入。
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=456&w_rid=secret');
        await pageFetch(new URL('https://api.bilibili.com/x/player/v2?cid=500&w_rid=ok'));
        await pageFetch({url: 'https://api.bilibili.com/x/player/wbi/v2?cid=501'} as Request);
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=502');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=514');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=503');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=504');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=505');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=506');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=507');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=508');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=509');
        await pageFetch('https://api.bilibili.com/x/player/v2?cid=510');
        await pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=511');
        await pageFetch('https://evil.test/x/player/wbi/v2?cid=510');
        await pageFetch('https://[');
        await pageFetch('' as string);
        await pageFetch({} as Request);
        await pageFetch(null as unknown as string);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(oversizedCancelSpy).toHaveBeenCalledOnce();

        // 触发 manifest 响应应附带剥离敏感字段后的 subtitlePayload。
        f.message({type: 'fluent-read:bilibili-caption-manifest:request', requestId: 'cap1', part: 'BV1xx411c7mD:2'});
        expect(f.post).toHaveBeenLastCalledWith({
            type: 'fluent-read:bilibili-caption-manifest:response',
            requestId: 'cap1',
            part: 'BV1xx411c7mD:2',
            cid: 456,
            subtitlePayload: {cid: 456, aid: 123, bvid: 'BV1xx411c7mD', subtitles: [{lan: 'en', subtitle_url: 'https://aisubtitle.hdslb.com/cap.json'}]},
        }, bili.origin);

        // XHR 捕获成功、非 2xx 与非 text 响应均正确过滤。
        const xhrOk = new FakeXhr();
        xhrOk.responseText = JSON.stringify({code: 0, data: {cid: 777, subtitle: {subtitles: [{lan: 'ja', subtitle_url: 'https://aisubtitle.hdslb.com/ja.json'}]}}});
        xhrOk.open('GET', 'https://api.bilibili.com/x/player/wbi/v2?cid=777');
        xhrOk.send();
        const xhrErr = new FakeXhr();
        xhrErr.status = 500;
        xhrErr.responseText = JSON.stringify({code: 0, data: {cid: 778, subtitle: {subtitles: []}}});
        xhrErr.open('GET', 'https://api.bilibili.com/x/player/wbi/v2?cid=778');
        xhrErr.send();
        const xhrBin = new FakeXhr();
        xhrBin.responseType = 'json';
        xhrBin.open('GET', 'https://api.bilibili.com/x/player/wbi/v2?cid=779');
        xhrBin.send();
        const xhrOther = new FakeXhr();
        xhrOther.open('GET', 'https://api.bilibili.com/x/player/v2?cid=780');
        xhrOther.send();

        // SUBTITLES_REQUEST：无效 cid 忽略，已捕获返回元数据，未捕获返回 null。
        const beforeReq = f.post.mock.calls.length;
        f.message({type: 'fluent-read:bilibili-caption-subtitles:request', requestId: 'bad', cid: 0});
        expect(f.post).toHaveBeenCalledTimes(beforeReq);
        f.message({type: 'fluent-read:bilibili-caption-subtitles:request', requestId: 'hit', cid: 777});
        expect(f.post).toHaveBeenLastCalledWith({
            type: 'fluent-read:bilibili-caption-subtitles:response',
            requestId: 'hit',
            cid: 777,
            subtitlePayload: {cid: 777, subtitles: [{lan: 'ja', subtitle_url: 'https://aisubtitle.hdslb.com/ja.json'}]},
        }, bili.origin);
        f.message({type: 'fluent-read:bilibili-caption-subtitles:request', requestId: 'miss', cid: 999});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-subtitles:response', requestId: 'miss', cid: 999, subtitlePayload: null}, bili.origin);

        // LRU 淘汰超过 32 条。
        for (let cid = 1000; cid < 1035; cid += 1) {
            await pageFetch(`https://api.bilibili.com/x/player/wbi/v2?cid=${cid}`);
        }
        await new Promise(resolve => setTimeout(resolve, 0));
        f.message({type: 'fluent-read:bilibili-caption-subtitles:request', requestId: 'evicted', cid: 456});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-subtitles:response', requestId: 'evicted', cid: 456, subtitlePayload: null}, bili.origin);

        // BFCache 挂起恢复原始 fetch/XHR，并忽略挂起期间完成的迟到响应；恢复后重装；dispose 彻底恢复并清空缓存。
        const xhrLate = new FakeXhr();
        xhrLate.responseText = JSON.stringify({code: 0, data: {cid: 513, subtitle: {subtitles: []}}});
        xhrLate.open('GET', 'https://api.bilibili.com/x/player/wbi/v2?cid=513');
        const origDispatch = xhrLate.dispatchEvent.bind(xhrLate);
        let holdLoad = true;
        xhrLate.dispatchEvent = (event: Event) => holdLoad && event.type === 'load' ? true : origDispatch(event);
        xhrLate.send();
        holdLoad = false;
        const lateFetch = pageFetch('https://api.bilibili.com/x/player/wbi/v2?cid=512');
        f.transition('pagehide', true, true);
        xhrLate.dispatchEvent(new Event('load'));
        await lateFetch;
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(host.fetch).toBe(baseFetch);
        expect(FakeXhr.prototype.open).toBe(originalOpen);
        expect(FakeXhr.prototype.send).toBe(originalSend);
        f.transition('pageshow', true, true);
        expect(host.fetch).not.toBe(baseFetch);
        f.dom!.dispatchEvent(new CustomEvent('fluentread-bilibili-bridge-enable'));
        f.message({type: 'fluent-read:bilibili-caption-subtitles:request', requestId: 'late-512', cid: 512});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-subtitles:response', requestId: 'late-512', cid: 512, subtitlePayload: null}, bili.origin);
        f.message({type: 'fluent-read:bilibili-caption-subtitles:request', requestId: 'late-513', cid: 513});
        expect(f.post).toHaveBeenLastCalledWith({type: 'fluent-read:bilibili-caption-subtitles:response', requestId: 'late-513', cid: 513, subtitlePayload: null}, bili.origin);
        // 宿主覆写 fetch/XHR 后 dispose 不误覆盖宿主实现。
        const foreignOpen = function (this: FakeXhr, _m: string, _u: unknown) { /* foreign */ };
        const foreignSend = function (this: FakeXhr) { /* foreign */ };
        FakeXhr.prototype.open = foreignOpen;
        FakeXhr.prototype.send = foreignSend;
        dispose();
        expect(host.fetch).toBe(baseFetch);
        expect(FakeXhr.prototype.open).toBe(foreignOpen);
        expect(FakeXhr.prototype.send).toBe(foreignSend);
    });
    it('隔离世界辅助函数缓存 manifest 返回的 subtitlePayload 并支持单次查询/超时/取消', async () => {
        vi.useFakeTimers();
        const f = bridgePage();
        const controller = new AbortController();
        const manifestPromise = requestBilibiliCaptionManifest(f.page, 'BV1xx411c7mD:2', controller.signal);
        const manifestReq = f.post.mock.calls[0][0];
        f.message({
            type: 'fluent-read:bilibili-caption-manifest:response',
            requestId: manifestReq.requestId,
            part: 'BV1xx411c7mD:2',
            cid: 456,
            subtitlePayload: {cid: 456, subtitles: [{lan: 'en', subtitle_url: 'https://aisubtitle.hdslb.com/a.json'}]},
        });
        await expect(manifestPromise).resolves.toBe(456);
        expect(getBilibiliCapturedSubtitles(f.page, 456)).toEqual([{lan: 'en', subtitle_url: 'https://aisubtitle.hdslb.com/a.json'}]);
        // 缓存命中零 postMessage。
        const beforeHit = f.post.mock.calls.length;
        await expect(requestBilibiliCapturedSubtitles(f.page, 456, controller.signal)).resolves.toEqual([{lan: 'en', subtitle_url: 'https://aisubtitle.hdslb.com/a.json'}]);
        expect(f.post).toHaveBeenCalledTimes(beforeHit);

        // 未命中发一次查询，忽略错源/错号后消费有效载荷。
        const q1 = requestBilibiliCapturedSubtitles(f.page, 600, controller.signal);
        const req1 = f.post.mock.calls.at(-1)![0];
        f.message({type: 'fluent-read:bilibili-caption-subtitles:response', requestId: 'other', cid: 600, subtitlePayload: null});
        f.message({type: 'fluent-read:bilibili-caption-subtitles:response', requestId: req1.requestId, cid: 600, subtitlePayload: {cid: 600, subtitles: []}});
        await expect(q1).resolves.toEqual([]);
        expect(getBilibiliCapturedSubtitles(f.page, 600)).toEqual([]);

        // 无效 payload（cid 不匹配或 subtitles 非数组）收敛为 null。
        const q2 = requestBilibiliCapturedSubtitles(f.page, 601, controller.signal);
        const req2 = f.post.mock.calls.at(-1)![0];
        f.message({type: 'fluent-read:bilibili-caption-subtitles:response', requestId: req2.requestId, cid: 601, subtitlePayload: {cid: 999, subtitles: []}});
        await expect(q2).resolves.toBeNull();
        const q2b = requestBilibiliCapturedSubtitles(f.page, 604, controller.signal);
        const req2b = f.post.mock.calls.at(-1)![0];
        f.message({type: 'fluent-read:bilibili-caption-subtitles:response', requestId: req2b.requestId, cid: 604, subtitlePayload: {cid: 604, subtitles: 'bad'}});
        await expect(q2b).resolves.toBeNull();

        // 超时返回 null；取消拒绝。
        const qTimeout = requestBilibiliCapturedSubtitles(f.page, 602, controller.signal);
        await vi.advanceTimersByTimeAsync(150);
        await expect(qTimeout).resolves.toBeNull();
        const qAbort = requestBilibiliCapturedSubtitles(f.page, 603, controller.signal);
        controller.abort();
        await expect(qAbort).rejects.toMatchObject({name: 'AbortError'});
    });
});
