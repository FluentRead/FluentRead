import {parseHTML} from 'linkedom';
import {buildVideoAiSubtitleVideoKey} from '@/src/features/video-subtitle/transcriptionCache';
import {describe, expect, it, vi} from 'vitest';
import {extractXMediaIdFromText, getVideoTranscriptionCacheRequest, getVideoTranscriptionMediaTransition, getVideoTranscriptionPostKey, isSameVideoTranscriptionMedia, mergeVideoTranscriptionMediaIdentity, VideoMediaSwitchGuard, VideoTranscriptionCacheClient} from '@/src/features/video-subtitle/content/transcriptionCacheClient';

describe('内容页完整识别缓存', () => {
  const cues = [{startMs: 200, durationMs: 1000, text: '안녕하세요.'}];
  const request = {source: {poster: 'https://pbs.twimg.com/ext_tw_video_thumb/123/a.jpg'}, model: 'tiny', videoSourceLanguage: 'auto'};
  it('信息流从所属帖子读取身份，不用 profile 路径作为视频身份', () => {
    const video = {closest: () => ({querySelectorAll: () => [
      {pathname: '/someone', href: 'https://x.com/someone'},
      {pathname: '/someone/status/12/video/1', href: 'https://x.com/someone/status/12/video/1'},
    ]}), poster: request.source.poster, currentSrc: 'blob:https://x.com/random', src: ''} as unknown as HTMLVideoElement;
    expect(getVideoTranscriptionCacheRequest(video, 'base', 'ko', 'https://x.com/someone')).toEqual({
      source: {statusUrl: 'https://x.com/someone/status/12/video/1', videoIndex: '1', poster: request.source.poster, directSource: 'blob:https://x.com/random'},
      model: 'base', videoSourceLanguage: 'ko',
    });
    expect(getVideoTranscriptionCacheRequest(null, 'tiny', 'auto', '')).toBeNull();
    expect(getVideoTranscriptionCacheRequest({closest: () => null, src: 'https://video.twimg.com/a.mp4'} as unknown as HTMLVideoElement, 'tiny', 'auto', 'https://x.com/u/status/1'))
      .toMatchObject({source: {statusUrl: 'https://x.com/u/status/1', directSource: 'https://video.twimg.com/a.mp4'}});
  });
  it('缩略图尚未挂载时使用明确的视频序号，区分同帖的多段视频', () => {
    const first = {poster: '', currentSrc: 'blob:first'} as unknown as HTMLVideoElement;
    const second = {poster: '', currentSrc: 'blob:second'} as unknown as HTMLVideoElement;
    for (const video of [first, second]) video.closest = (() => ({querySelectorAll: (selector: string) => selector === 'video' ? [first, second] : []})) as any;
    expect(buildVideoAiSubtitleVideoKey(getVideoTranscriptionCacheRequest(first, 'tiny', 'auto', 'https://x.com/u/status/12')!.source)).toBe('tweet:12:video:1');
    expect(buildVideoAiSubtitleVideoKey(getVideoTranscriptionCacheRequest(second, 'tiny', 'auto', 'https://x.com/u/status/12')!.source)).toBe('tweet:12:video:2');
  });
  it('媒体信息补全、poster 暂时缺失仍属于同一视频，实际换媒体必须隔离', () => {
    const post = {statusUrl: 'https://x.com/u/status/12', videoIndex: '1', directSource: 'blob:one'};
    const media = {...post, poster: 'https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/a.jpg'};
    expect(isSameVideoTranscriptionMedia(post, media)).toBe(true);
    expect(isSameVideoTranscriptionMedia(media, post)).toBe(true);
    expect(isSameVideoTranscriptionMedia(media, {...media, directSource: 'blob:two'})).toBe(true);
    expect(isSameVideoTranscriptionMedia(media, {...media, poster: 'https://pbs.twimg.com/ext_tw_video_thumb/456/pu/img/b.jpg'})).toBe(false);
    expect(isSameVideoTranscriptionMedia(post, {...post, videoIndex: '2'})).toBe(false);
    expect(isSameVideoTranscriptionMedia({}, {})).toBe(false);
    expect(isSameVideoTranscriptionMedia({poster: 'https://site.test/old.jpg'}, {poster: 'https://site.test/new.jpg'})).toBe(false);
    expect(isSameVideoTranscriptionMedia({directSource: 'https://site.test/old.mp4'}, {directSource: 'https://site.test/new.mp4'})).toBe(false);
    expect(isSameVideoTranscriptionMedia({poster: 'https://site.test/same.jpg'}, {poster: 'https://site.test/same.jpg', directSource: 'https://site.test/new.mp4'})).toBe(true);
  });
  it('从当前唯一视频的相邻缩略图恢复媒体 ID，不跨入其他视频的容器', () => {
    const {document} = parseHTML('<article><div><img src="https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/a.jpg"><video></video></div><div><img src="https://pbs.twimg.com/ext_tw_video_thumb/456/pu/img/b.jpg"><video></video></div></article>');
    const first = document.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(first, 'poster', {value: ''});
    expect(getVideoTranscriptionCacheRequest(first, 'tiny', 'auto', 'https://x.com/home')!.source.poster).toContain('/123/');
    first.parentElement!.querySelector('img')!.remove();
    expect(getVideoTranscriptionCacheRequest(first, 'tiny', 'auto', 'https://x.com/home')!.source.poster).toBe('');
    const solo = parseHTML('<article><div><video></video></div><img src="https://pbs.twimg.com/ext_tw_video_thumb/789/pu/img/c.jpg"></article>').document.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(solo, 'poster', {value: ''});
    expect(getVideoTranscriptionCacheRequest(solo, 'tiny', 'auto', 'https://x.com/home')!.source.poster).toContain('/789/');
  });
  it('属性暂时消失时保留已确认身份，换视频及首次挂载不继承旧属性', () => {
    const old = {poster: 'old.jpg', directSource: 'blob:old'};
    expect(mergeVideoTranscriptionMediaIdentity(old, {poster: '', directSource: ''}, true)).toEqual(old);
    expect(mergeVideoTranscriptionMediaIdentity(old, {poster: 'new.jpg', directSource: 'blob:new'}, true)).toEqual({poster: 'new.jpg', directSource: 'blob:new'});
    expect(mergeVideoTranscriptionMediaIdentity(old, {}, false)).toEqual({});
    expect(mergeVideoTranscriptionMediaIdentity(null, {}, true)).toEqual({});
    expect(mergeVideoTranscriptionMediaIdentity(old, null, true)).toBeNull();
  });
  it('媒体切换判定支持首次挂载、同节点补全、跨节点恢复和缺失窗口', () => {
    const post = {statusUrl: 'https://x.com/u/status/12', videoIndex: '1', directSource: 'blob:one'};
    const media = {...post, poster: 'https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/a.jpg'};
    expect(getVideoTranscriptionMediaTransition(null, post, false, '', 'blob:one')).toMatchObject({sameMedia: false, key: 'tweet:12:video:1'});
    expect(getVideoTranscriptionMediaTransition({}, post, true, '', '').sameMedia).toBe(true);
    expect(getVideoTranscriptionMediaTransition({directSource: 'blob:one'}, media, true, 'blob:one', 'blob:one').sameMedia).toBe(true);
    expect(getVideoTranscriptionMediaTransition(post, media, true, 'blob:one', 'blob:one')).toMatchObject({sameMedia: true, key: 'media:123'});
    expect(getVideoTranscriptionMediaTransition(media, post, false, 'blob:one', 'blob:two')).toMatchObject({sameMedia: true, key: 'media:123'});
    expect(getVideoTranscriptionMediaTransition(media, null, false, 'blob:one', '')).toEqual({sameMedia: false, identity: null, key: ''});
    expect(getVideoTranscriptionMediaTransition(null, {}, false, '', '').key).toBe('');
    expect(getVideoTranscriptionMediaTransition({directSource: 'blob:one'}, {directSource: 'blob:two'}, false, 'blob:one', 'blob:two').sameMedia).toBe(false);
    expect(getVideoTranscriptionMediaTransition({directSource: 'blob:one'}, {directSource: 'blob:two'}, false, 'blob:one', 'blob:two').key).toBe('blob:two');
    expect(getVideoTranscriptionCacheRequest({} as HTMLVideoElement, 'base', 'zh', '', media)).toEqual({source: media, model: 'base', videoSourceLanguage: 'zh'});
  });
  it('多视频共存与同 video 换 src 时绝不误判为同一媒体，且剥离冲突推文回退键并支持背景缩略图与引用推文局部链接', () => {
    const post = {statusUrl: 'https://x.com/u/status/12/video/1', videoIndex: '1', directSource: 'blob:one'};
    const media = {...post, poster: 'https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/a.jpg'};
    // 1. 两个同时挂载在 DOM 中的不同 <video> 元素（previousConnected=true）即使共享推文回退键也必须隔离
    expect(getVideoTranscriptionMediaTransition(post, {...post, directSource: 'blob:two'}, false, 'blob:one', 'blob:two', true))
      .toEqual({sameMedia: false, identity: {poster: undefined, directSource: 'blob:two'}, key: 'blob:two'});
    expect(getVideoTranscriptionMediaTransition(media, {...post, directSource: 'blob:two'}, false, 'blob:one', 'blob:two', true))
      .toEqual({sameMedia: false, identity: {poster: undefined, directSource: 'blob:two'}, key: 'blob:two'});
    // 2. 复用同一 <video> 更换不同 src：缺少同一显式媒体键时判定换媒体并剥离冲突推文回退键；显式同 mediaId 仍保留
    expect(getVideoTranscriptionMediaTransition(media, {...post, directSource: 'blob:two'}, true, 'blob:one', 'blob:two', true))
      .toEqual({sameMedia: false, identity: {poster: undefined, directSource: 'blob:two'}, key: 'blob:two'});
    expect(getVideoTranscriptionMediaTransition(post, {...post, directSource: 'blob:two'}, true, 'blob:one', 'blob:two', true))
      .toEqual({sameMedia: false, identity: {poster: undefined, directSource: 'blob:two'}, key: 'blob:two'});
    expect(getVideoTranscriptionMediaTransition(media, {...media, directSource: 'blob:two'}, true, 'blob:one', 'blob:two', true))
      .toMatchObject({sameMedia: true, key: 'media:123'});
    // 新视频已切换到独立推文键时保留该推文键；已被拒收的冲突推文回退键在后续 loadstart/loadedmetadata 事件中继续被隔离
    const otherPost = {statusUrl: 'https://x.com/u/status/99/video/1', videoIndex: '1', directSource: 'blob:two'};
    expect(getVideoTranscriptionMediaTransition(post, otherPost, true, 'blob:one', 'blob:two', true))
      .toMatchObject({sameMedia: false, identity: otherPost, key: 'tweet:99:video:1'});
    expect(getVideoTranscriptionMediaTransition({poster: '', directSource: 'blob:two'}, {...post, directSource: 'blob:two'}, true, 'blob:two', 'blob:two', true, 'tweet:12:video:1'))
      .toEqual({sameMedia: true, identity: {poster: '', directSource: 'blob:two'}, key: 'blob:two'});

    // 3. 引用推文与多视频 article：各自读取局部 status 链接、独立 videoIndex 与 CSS background-image 缩略图
    const {document} = parseHTML(
      '<article>'
      + '<a href="https://x.com/outer/status/111/video/1">outer</a>'
      + '<div class="main"><div style="background-image: none"></div><div style="background-image: url(\'https://pbs.twimg.com/amplify_video_thumb/501/img/a.jpg\')"></div><video id="v1"></video></div>'
      + '<div class="quoted-outer"><div class="quoted"><a href="https://x.com/quoted/status/222/video/1">quoted</a><video id="v2"></video></div></div>'
      + '<div class="third"><video id="v3"></video></div>'
      + '</article>',
    );
    const v1 = document.getElementById('v1') as HTMLVideoElement;
    const v2 = document.getElementById('v2') as HTMLVideoElement;
    const v3 = document.getElementById('v3') as HTMLVideoElement;
    for (const v of [v1, v2, v3]) Object.defineProperties(v, {poster: {value: ''}, currentSrc: {value: `blob:${v.id}`}});
    expect(getVideoTranscriptionCacheRequest(v1, 'tiny', 'auto', 'https://x.com/home')!.source).toMatchObject({
      poster: 'https://pbs.twimg.com/amplify_video_thumb/501/img/a.jpg',
      videoIndex: '1',
    });
    expect(getVideoTranscriptionCacheRequest(v2, 'tiny', 'auto', 'https://x.com/home')!.source).toMatchObject({
      statusUrl: expect.stringContaining('/quoted/status/222/video/1'),
      videoIndex: '1',
    });
    // 第三个无局部链接的视频不得继承第一个视频的 explicitIndex='1'
    expect(getVideoTranscriptionCacheRequest(v3, 'tiny', 'auto', 'https://x.com/home')!.source).toMatchObject({
      videoIndex: '3',
    });
  });
  it('已有缓存中的异常重复不会自动恢复到字幕画面', async () => {
    const send = vi.fn().mockResolvedValue({success: true, hit: true, cues: [{startMs: 0, durationMs: 1000, text: '吻'.repeat(50)}]});
    expect(await new VideoTranscriptionCacheClient(send).get(request)).toBeNull();
  });
  it('命中只返回有效时间轴，缺失、损坏和存储故障均安全回退', async () => {
    const send = vi.fn().mockResolvedValue({success: true, hit: true, cues});
    const cache = new VideoTranscriptionCacheClient(send);
    expect(await cache.get(request)).toEqual([{...cues[0], spokenEndMs: 1200}]);
    expect(send).toHaveBeenCalledWith({type: 'fluentReadGetVideoAiSubtitleCache', ...request});
    for (const response of [undefined, {success: false}, {success: true, hit: false}, {success: true, hit: true, cues: 'bad'}, {success: true, hit: true, cues: []}]) {
      send.mockResolvedValue(response);
      expect(await cache.get(request)).toBeNull();
    }
    send.mockRejectedValue(new Error('unavailable'));
    expect(await cache.get(request)).toBeNull();
  });
  it('后台字幕缓存读取超时后安全返回 null，不阻塞 X AI 字幕入口', async () => {
    vi.useFakeTimers();
    try {
      const cache = new VideoTranscriptionCacheClient(() => new Promise(() => undefined));
      const pending = cache.get(request);
      await vi.advanceTimersByTimeAsync(5_001);
      await expect(pending).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('VideoMediaSwitchGuard 隔离跨视频代际、冲突推文回退键、旧媒体 sidecar 回放与 AI 会话归属', () => {
    const guard = new VideoMediaSwitchGuard();
    const videoA = {} as HTMLMediaElement;
    const videoB = {} as HTMLMediaElement;
    expect(guard.epoch).toBe(0);
    expect(guard.disownedFallbackKey).toBe('');
    expect(guard.isReplaying).toBe(false);
    expect(guard.isCurrentAiMedia(videoA)).toBe(false);
    expect(extractXMediaIdFromText('https://video.twimg.com/ext_tw_video/1001/v.mp4')).toBe('1001');
    expect(extractXMediaIdFromText('blob:https://x.com/abc')).toBe('');
    expect(getVideoTranscriptionPostKey(null)).toBeNull();
    expect(getVideoTranscriptionPostKey({statusUrl: 'https://x.com/u/status/12/video/1', videoIndex: '1'})).toBe('tweet:12:video:1');

    // 首次挂载（无前视频）：epoch 递增，不置 switched
    guard.noteMediaChange(null, {statusUrl: 'https://x.com/u/status/12/video/1', videoIndex: '1'}, '', false);
    expect(guard.epoch).toBe(1);
    expect(guard.disownedFallbackKey).toBe('');

    // 绑定 AI 会话到 videoA
    guard.bindAiSession(videoA);
    expect(guard.isCurrentAiMedia(videoA)).toBe(true);
    expect(guard.isCurrentAiMedia(videoB)).toBe(false);
    expect(guard.isCurrentAiMedia(null)).toBe(false);

    // 切换到新视频且推文回退键冲突：旧 AI 会话立刻失效，冲突推文键被拒收，旧媒体 ID 被登记
    const postA = {statusUrl: 'https://x.com/u/status/12/video/1', videoIndex: '1', poster: 'https://pbs.twimg.com/ext_tw_video_thumb/1001/a.jpg', directSource: 'https://video.twimg.com/ext_tw_video/1002/a.mp4', mediaId: 'media:1003'};
    guard.noteMediaChange(postA, {statusUrl: 'https://x.com/u/status/12/video/1', videoIndex: '1'}, 'https://video.twimg.com/ext_tw_video/1004/a.mp4', true);
    expect(guard.epoch).toBe(2);
    expect(guard.isCurrentAiMedia(videoA)).toBe(false);
    expect(guard.disownedFallbackKey).toBe('tweet:12:video:1');

    // 桥接回放期间阻断无身份新视频消费旧 sidecar；显式匹配新媒体 ID 或新视频全新 sidecar 放行；无视频时阻断
    expect(guard.shouldBlockSidecarCaption('https://pbs.twimg.com/ext_tw_video_thumb/2001/b.jpg', 'https://video.twimg.com/ext_tw_video/2001/en.vtt', true)).toBe(false);
    expect(guard.shouldBlockSidecarCaption('', 'https://video.twimg.com/ext_tw_video/2001/en.vtt', false)).toBe(true);
    expect(guard.shouldBlockSidecarCaption('', 'https://video.twimg.com/ext_tw_video/1001/en.vtt', true)).toBe(true);
    expect(guard.shouldBlockSidecarCaption('', 'https://video.twimg.com/ext_tw_video/2001/en.vtt', true)).toBe(false);
    let insideReplay = false;
    guard.runBridgeReplay(() => {
      insideReplay = guard.isReplaying;
      expect(guard.shouldBlockSidecarCaption('', 'https://video.twimg.com/ext_tw_video/2001/en.vtt', true)).toBe(true);
    });
    expect(insideReplay).toBe(true);
    expect(guard.isReplaying).toBe(false);

    // 新视频身份补全后清空冲突推文回退键；旧媒体 ID 集合有界淘汰
    guard.noteSameMediaIdentityChange();
    expect(guard.disownedFallbackKey).toBe('');
    for (let i = 0; i < 260; i += 1) {
      guard.noteMediaChange({mediaId: String(5000 + i)}, null, '', true);
    }
    guard.clearAiSession();
    guard.reset();
    expect(guard.disownedFallbackKey).toBe('');
    expect(guard.shouldBlockSidecarCaption('', 'https://video.twimg.com/ext_tw_video/1001/en.vtt', true)).toBe(false);
  });

  it('只向后台发送文本结果，写入失败不影响当前字幕', async () => {
    const send = vi.fn().mockResolvedValue({success: true});
    const cache = new VideoTranscriptionCacheClient(send);
    await cache.set(request, cues);
    expect(send).toHaveBeenCalledWith({type: 'fluentReadSetVideoAiSubtitleCache', ...request, cues});
    send.mockRejectedValue(new Error('quota'));
    await expect(cache.set(request, cues)).resolves.toBeUndefined();
  });
});

it('keys ordinary media by normalized URL without signed query params or caching ephemeral sources', async () => {
  const source = {currentSrc: 'https://podcast.example/play?id=first&signature=fixture-private&Expires=100&X-Amz-Signature=sig1', poster: 'https://podcast.example/cover.jpg'} as unknown as HTMLMediaElement;
  const first = getVideoTranscriptionCacheRequest(source, 'tiny', 'auto', 'https://podcast.example/episode')!;
  expect(first.source).toEqual({mediaId: expect.stringMatching(/^html:[a-f0-9]{64}$/)});
  expect(JSON.stringify(first)).not.toContain('fixture-private');
  Object.defineProperty(source, 'currentSrc', {value: 'https://podcast.example/play?id=first&signature=rotated&Expires=200&X-Amz-Signature=sig2'});
  expect(getVideoTranscriptionCacheRequest(source, 'tiny', 'auto', 'https://podcast.example/episode')!.source.mediaId).toBe(first.source.mediaId);
  Object.defineProperty(source, 'currentSrc', {value: 'https://podcast.example/play?id=second&signature=fixture-private'});
  const second = getVideoTranscriptionCacheRequest(source, 'tiny', 'auto', 'https://podcast.example/episode')!;
  expect(second.source.mediaId).not.toBe(first.source.mediaId);

  Object.defineProperty(source, 'currentSrc', {value: 'ftp://podcast.example/invalid.mp4'});
  expect(getVideoTranscriptionCacheRequest(source, 'tiny', 'auto', 'https://podcast.example/episode')).toBeNull();

  const send = vi.fn();
  const cache = new VideoTranscriptionCacheClient(send);
  const blobReq = getVideoTranscriptionCacheRequest({currentSrc: 'blob:https://podcast.example/abc'} as unknown as HTMLMediaElement, 'tiny', 'auto', 'https://podcast.example/episode')!;
  expect(blobReq.source).toEqual({directSource: 'blob:https://podcast.example/abc'});
  expect(await cache.get(blobReq)).toBeNull();
  await cache.set(blobReq, [{startMs: 0, durationMs: 1000, text: 'hello'}]);

  const dataReq = getVideoTranscriptionCacheRequest({currentSrc: 'data:audio/wav;base64,AAAA'} as unknown as HTMLMediaElement, 'tiny', 'auto', 'https://podcast.example/episode')!;
  expect(await cache.get(dataReq)).toBeNull();
  await cache.set(dataReq, [{startMs: 0, durationMs: 1000, text: 'hello'}]);

  const media = {srcObject: {}} as unknown as HTMLMediaElement;
  const stream = getVideoTranscriptionCacheRequest(media, 'tiny', 'auto', 'https://podcast.example/stream')!;
  expect(getVideoTranscriptionCacheRequest(media, 'tiny', 'auto', 'https://podcast.example/stream')!.source).toEqual(stream.source);
  expect(await cache.get(stream)).toBeNull();
  await cache.set(stream, [{startMs: 0, durationMs: 1000, text: 'hello'}]);
  Object.defineProperty(media, 'srcObject', {value: {}});
  expect(getVideoTranscriptionCacheRequest(media, 'tiny', 'auto', 'https://podcast.example/stream')!.source).not.toEqual(stream.source);
  expect(send).not.toHaveBeenCalled();
});

it('waits for a real source and supports source-child audio before metadata loads', () => {
  const media = {currentSrc: '', src: '', querySelector: () => null} as unknown as HTMLMediaElement;
  expect(getVideoTranscriptionCacheRequest(media, 'tiny', 'auto', 'https://podcast.example/')).toBeNull();
  media.querySelector = (() => ({src: 'https://podcast.example/episode.wav'})) as any;
  expect(getVideoTranscriptionCacheRequest(media, 'tiny', 'auto', 'https://podcast.example/')!.source.mediaId).toMatch(/^html:/);
  Object.defineProperty(media, 'src', {value: 'https://podcast.example/direct.wav'});
  expect(getVideoTranscriptionCacheRequest(media, 'tiny', 'auto', 'https://podcast.example/')!.source.mediaId).toMatch(/^html:/);
});
