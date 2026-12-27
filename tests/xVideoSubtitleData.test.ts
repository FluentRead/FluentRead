import { describe, expect, it, vi } from 'vitest';
import {
  cleanSubtitleText,
  createHtmlHlsSubtitleDiscoverer,
  mergeSubtitleCuesIncremental,
  decodeHtmlEntities,
  createXSubtitleResourcePayload,
  isSubtitleManifestOrSidecarUrl,
  isXSubtitleResourceUrl,
  parseHlsSubtitleManifest,
  parseWebVttSubtitleResponse,
  parseXSubtitleResource,
  parseTimestamp,
  readAttribute,
  resolveResourceUrl,
  languageCodeFromUrl,
  selectXSubtitleLanguageResources,
  isXVideoMetadataUrl,
  isXVideoMediaVariantUrl,
  parseXVideoMediaVariants,
  createXVideoBridgeResourcePayload,
  isXVideoBridgeResourceUrl,
  isSameXVideoPage,
  X_VIDEO_MEDIA_RESOURCES_MESSAGE,
  parseXVideoBridgeMessage,
} from '@/src/features/video-subtitle/content/xVideoSubtitleData';

describe('X 视频字幕资源', () => {
  it('validates incoming media messages and forwards only sanitized URL/bitrate fields', () => {
    const url = 'https://video.twimg.com/ext_tw_video/111/pu/vid/video.mp4';
    const context = {matchesPage: (href: string) => href === 'https://x.com/home', mediaSource: '', videoCount: () => 2};
    const message = {source: 'fluent-read', type: X_VIDEO_MEDIA_RESOURCES_MESSAGE, pageHref: 'https://x.com/home', responseText: JSON.stringify([
      {url, bitrate: 256000, secret: 'discard'}, {url, bitrate: 'invalid'}, {url, bitrate: -1},
      {url: 'https://example.com/unsafe.mp4'}, null, 1, 'invalid',
    ])};
    expect(parseXVideoBridgeMessage(message, context)).toEqual({kind: 'media', variants: [
      {url, bitrate: 256000}, {url}, {url},
    ]});
    expect(parseXVideoBridgeMessage({...message, pageHref: undefined, responseText: '[]'}, context)).toEqual({kind: 'media', variants: []});
    for (const input of [null, 'invalid', {source: 'other'}, {...message, pageHref: 'https://x.com/other'},
      {...message, pageHref: 'x'.repeat(8193)}, {...message, responseText: undefined}, {...message, responseText: 'x'.repeat(100001)},
      {...message, responseText: '{invalid'}, {...message, responseText: '{}'}, {...message, responseText: JSON.stringify(Array(97).fill({url}))},
    ]) expect(parseXVideoBridgeMessage(input, context)).toBeNull();
  });

  it('preserves HLS discovery while loading captions only for the matching media or the single unidentified player', () => {
    const url = 'https://video.twimg.com/ext_tw_video/111/pu/captions/en.vtt';
    const message = {source: 'fluent-read', type: 'fluent-read-x-video-subtitle-resource', url, responseText: 'WEBVTT'};
    const context = {matchesPage: () => true, mediaSource: 'blob:source https://pbs.twimg.com/ext_tw_video_thumb/111/pu/a.jpg', videoCount: () => 2};
    expect(parseXVideoBridgeMessage(message, context)).toEqual({kind: 'subtitle', url, responseText: 'WEBVTT', loadCaptions: true});
    expect(parseXVideoBridgeMessage({...message, url: url.replace('/111/', '/222/')}, context)?.kind).toBe('subtitle');
    expect(parseXVideoBridgeMessage({...message, url: url.replace('/111/', '/222/')}, context)).toMatchObject({loadCaptions: false});
    expect(parseXVideoBridgeMessage({...message, responseText: '#EXTM3U'}, context)).toMatchObject({loadCaptions: false});
    expect(parseXVideoBridgeMessage(message, {...context, mediaSource: ''})).toMatchObject({loadCaptions: false});
    expect(parseXVideoBridgeMessage(message, {...context, mediaSource: '', videoCount: () => 1})).toMatchObject({loadCaptions: true});
    for (const input of [{...message, type: 'unknown'}, {...message, url: null}, {...message, responseText: null},
      {...message, responseText: 'x'.repeat(1000001)}, {...message, url: 'https://example.com/unsafe.vtt'},
    ]) expect(parseXVideoBridgeMessage(input, context)).toBeNull();
  });

  it('extracts only bounded media URLs from nested public video_info and strips the GraphQL query', () => {
    const url = 'https://x.com/i/api/graphql/hash/TweetDetail?variables=private-cursor';
    const hls = 'https://video.twimg.com/amplify_video/111/pl/master.m3u8?tag=1';
    const mp4 = 'https://video.twimg.com/ext_tw_video/111/pu/vid/320x180/video.mp4';
    const source = JSON.stringify({data: {text: 'private post text', token: 'not forwarded', media: [{video_info: {variants: [
      {url: hls, content_type: 'application/x-mpegURL'},
      {url: mp4, content_type: 'video/mp4', bitrate: 256000},
      {url: mp4, content_type: 'video/mp4', bitrate: 256000},
      {url: 'https://example.com/video.mp4', content_type: 'video/mp4'},
      {url: mp4, content_type: 'invalid'}, null, 'invalid',
    ]}}]}});
    expect(parseXVideoMediaVariants(source)).toEqual([{url: hls}, {url: mp4, bitrate: 256000}]);
    expect(createXVideoBridgeResourcePayload(url, source, 'https://x.com/u/status/123')).toEqual({
      source: 'fluent-read', type: X_VIDEO_MEDIA_RESOURCES_MESSAGE, url: url.split('?')[0],
      responseText: JSON.stringify([{url: hls}, {url: mp4, bitrate: 256000}]), pageHref: 'https://x.com/u/status/123',
    });
    expect(isXVideoBridgeResourceUrl(url, 'https://x.com/home')).toBe(true);
    expect(isXVideoBridgeResourceUrl(hls, 'https://x.com/home')).toBe(true);
    expect(createXVideoBridgeResourcePayload(hls, '#EXTM3U', 'https://x.com/home')?.type).toBe('fluent-read-x-video-subtitle-resource');
  });

  it('rejects metadata from other sites, malformed/unbounded data and media without a stable X identity', () => {
    const metadata = '/i/api/graphql/hash/HomeTimeline';
    expect(isXVideoMetadataUrl(metadata, 'https://www.twitter.com/home')).toBe(true);
    for (const [url, page] of [
      ['https://example.com/i/api/graphql/hash/TweetDetail', 'https://x.com/home'],
      [metadata, 'https://example.com/home'], [metadata, 'http://x.com/home'],
      ['/i/api/graphql/hash/AccountSettings', 'https://x.com/home'], ['https://[bad', 'https://x.com/home'],
    ]) expect(isXVideoMetadataUrl(url, page)).toBe(false);
    for (const url of [undefined, 1, 'https://[bad', 'https://video.twimg.com/video.mp4', 'http://video.twimg.com/ext_tw_video/1/a.mp4',
      'https://video.twimg.com/ext_tw_video/1/a.m4s', 'x'.repeat(8193)]) expect(isXVideoMediaVariantUrl(url)).toBe(false);
    for (const source of [undefined, '{}', 'null', '{invalid', 'x'.repeat(2_000_001), '[null, 1, "text"]', '"video_info"', '{"video_info":bad']) expect(parseXVideoMediaVariants(source)).toEqual([]);
    const parseSpy = vi.spyOn(JSON, 'parse');
    expect(parseXVideoMediaVariants('{"data":{"user":{"name":"no video"}}}'.repeat(10))).toEqual([]);
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
    expect(createXVideoBridgeResourcePayload(metadata, '{}', 'https://x.com/home')).toBeNull();
    expect(createXVideoBridgeResourcePayload(metadata, '{}', `https://x.com/${'x'.repeat(8193)}`)).toBeNull();
    const variants = [{url: 'https://video.twimg.com/tweet_video/1/a.mp4', content_type: 'video/mp4', bitrate: -1}];
    expect(parseXVideoMediaVariants(JSON.stringify({video_info: {variants}}))).toEqual([{url: variants[0].url}]);
    const many = Array.from({length: 9}, (_, group) => ({video_info: {variants: Array.from({length: 11}, (_, index) => ({
      url: `https://video.twimg.com/ext_tw_video/${group + 1}/pu/vid/${index}.mp4`, content_type: 'video/mp4',
    }))}}));
    expect(parseXVideoMediaVariants(JSON.stringify(many))).toHaveLength(96);
  });

  it('清理逐词元数据及其实体形式，保留正文和 cue 原始时间', () => {
    const tagged = '<X-word-ms ms=419,60,340 index=1 character_ranges=0-7,8-10,11-13>Teleport to SF</X-word-ms>';
    const encoded = tagged.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    for (const text of [tagged, encoded]) {
      expect(cleanSubtitleText(text)).toBe('Teleport to SF');
      expect(parseWebVttSubtitleResponse(`WEBVTT\n\n00:00:00.419 --> 00:00:01.159\n${text}`))
        .toEqual([{startMs: 419, durationMs: 740, text: 'Teleport to SF'}]);
    }
    expect(cleanSubtitleText('&lt;x-word-ms ms=10&gt;A &amp; B&lt;/x-word-ms&gt;')).toBe('A & B');
    expect(cleanSubtitleText('&lt;vector&gt; &amp; 1 &lt; 2')).toBe('<vector> & 1 < 2');
    expect(cleanSubtitleText('<v Speaker><b>Hello</b><br><00:00:01.000>world</v>')).toBe('Hello\nworld');
  });

  it('解析 WebVTT sidecar，并解码 HTML 文本', () => {
    const cues = parseWebVttSubtitleResponse(`WEBVTT\n\n1\n00:00:01.200 --> 00:00:03.400\nHello &amp; welcome<br>to X\n`);
    expect(cues).toEqual([{
      startMs: 1200,
      durationMs: 2200,
      text: 'Hello & welcome\nto X',
    }]);
  });

  it('按 RFC 8216 时间戳映射转换 cue，且不重复叠加分片时长', () => {
    const mapped = parseWebVttSubtitleResponse('WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:90000\n\n00:00:01.000 --> 00:00:02.000\nhello', 1_000);
    expect(mapped[0]).toMatchObject({startMs: 2_000, durationMs: 1_000});
    const media = parseXSubtitleResource('#EXTM3U\n#EXTINF:2.5,\npart-0.vtt\n#EXTINF:3.5,\npart-1.vtt', 'https://video.twimg.com/ext/pl/captions/en.m3u8', 10_000);
    expect(media.resources.map(resource => resource.offsetMs)).toEqual([0, 2_500]);
  });

  it('解析 HLS 字幕语言 playlist 和分片偏移', () => {
    const master = parseXSubtitleResource(`#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",URI="captions/en.m3u8"`, 'https://video.twimg.com/ext/pl/master.m3u8');
    expect(master.resources).toEqual([{
      url: 'https://video.twimg.com/ext/pl/captions/en.m3u8',
      offsetMs: 0,
      languageCode: 'en',
    }]);

    const media = parseXSubtitleResource(`#EXTM3U\n#EXTINF:2.5,\npart-0.vtt\n#EXTINF:3.5,\npart-1.vtt`, 'https://video.twimg.com/ext/pl/captions/en.m3u8');
    expect(media.resources).toEqual([
      { url: 'https://video.twimg.com/ext/pl/captions/part-0.vtt', offsetMs: 0, languageCode: undefined },
      { url: 'https://video.twimg.com/ext/pl/captions/part-1.vtt', offsetMs: 2500, languageCode: undefined },
    ]);
  });

  it('只把 video.twimg.com 的字幕或 HLS 地址交给资源桥', () => {
    expect(isXSubtitleResourceUrl('https://video.twimg.com/ext/pl/captions/en.m3u8')).toBe(true);
    expect(isXSubtitleResourceUrl('https://video.twimg.com/ext/vid/playlist.m3u8')).toBe(true);
    expect(isXSubtitleResourceUrl('https://video.twimg.com/ext/vid/720x720/video.mp4')).toBe(false);
    expect(isXSubtitleResourceUrl('https://example.com/captions/en.vtt')).toBe(false);
    expect(isXSubtitleResourceUrl('https://[bad')).toBe(false);
    expect(isXSubtitleResourceUrl(1 as unknown as string)).toBe(false);
  });

  it('按首选语言只选择一条轨道，auto 和缺失语言都不混合轨道', () => {
    const resources = [
      {url: 'https://video.twimg.com/en.m3u8', offsetMs: 0, languageCode: 'en'},
      {url: 'https://video.twimg.com/en-GB.m3u8', offsetMs: 0, languageCode: 'en-GB'},
      {url: 'https://video.twimg.com/fr.m3u8', offsetMs: 0, languageCode: 'fr'},
    ];
    expect(selectXSubtitleLanguageResources(resources, 'fr')).toEqual([resources[2]]);
    expect(selectXSubtitleLanguageResources(resources, 'en-US')).toEqual([resources[0]]);
    expect(selectXSubtitleLanguageResources(resources, 'auto')).toEqual([resources[0]]);
    expect(selectXSubtitleLanguageResources(resources, 'de')).toEqual([resources[0]]);
    expect(selectXSubtitleLanguageResources([])).toEqual([]);
    expect(selectXSubtitleLanguageResources(resources)).toEqual([resources[0]]);
  });

  it('不把 NOTE、STYLE、REGION 块或坏时间戳当作 cue，并限制输入边界', () => {
    const source = `WEBVTT\n\nNOTE\n00:00:00.000 --> 00:00:01.000\nnot a cue\n\nSTYLE\n::cue { color: red }\n\nREGION\nid:foo\n\n1\n00:00:01.000 --> 00:00:02.000\nreal cue\n\n2\n00:00:03.000 --> 00:00:02.000\nbad\n`;
    expect(parseWebVttSubtitleResponse(source)).toEqual([{startMs: 1000, durationMs: 1000, text: 'real cue'}]);
    expect(parseWebVttSubtitleResponse('x'.repeat(1_000_001))).toEqual([]);
    expect(parseWebVttSubtitleResponse('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n2\n00:00:02.000 --> 00:00:03.000\nb')).toHaveLength(1);
    expect(parseWebVttSubtitleResponse('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n00:00:02.000 --> 00:00:03.000\nb')).toHaveLength(1);
    expect(readAttribute('TYPE=SUBTITLES,URI="x"', 'LANGUAGE')).toBeUndefined();
    expect(readAttribute('TYPE=SUBTITLES,LANGUAGE=en,URI="x"', 'LANGUAGE')).toBe('en');
    expect(readAttribute('TYPE=SUBTITLES', 'URI')).toBeUndefined();
    expect(parseXSubtitleResource('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI="captions/file.vtt"', 'https://video.twimg.com/a.m3u8')).toMatchObject({resources: [{languageCode: undefined}]});
    expect(parseXSubtitleResource('#EXTM3U\n#EXTINF:.,\npart.vtt\nnotes.txt', 'https://video.twimg.com/a.m3u8')).toMatchObject({resources: [{offsetMs: 0}]});
    expect(parseXSubtitleResource('#EXTM3U\npart.vtt', 'not a url')).toEqual({cues: [], resources: []});
  });

  it('限制 X resource payload 的 URL、页面地址和正文大小', () => {
    expect(createXSubtitleResourcePayload('https://video.twimg.com/master.m3u8', '#EXTM3U', 'https://x.com/status/1')).toMatchObject({type: 'fluent-read-x-video-subtitle-resource'});
    expect(createXSubtitleResourcePayload('https://video.twimg.com/captions/en.vtt', 'WEBVTT\n', 'https://x.com/status/1')).toMatchObject({type: 'fluent-read-x-video-subtitle-resource'});
    expect(createXSubtitleResourcePayload('https://video.twimg.com/captions/en.vtt', 'plain text', 'https://x.com/status/1')).toBeNull();
    expect(createXSubtitleResourcePayload('https://video.twimg.com/captions/en.vtt', 'WEBVTT', 'x'.repeat(8_193))).toBeNull();
    expect(createXSubtitleResourcePayload('https://video.twimg.com/captions/en.vtt', 'x'.repeat(1_000_001), 'https://x.com/status/1')).toBeNull();
    expect(createXSubtitleResourcePayload('https://[bad', 'WEBVTT', 'https://x.com/status/1')).toBeNull();
  });

  it('覆盖无效时间、无效属性、非法资源和无正文输入', () => {
    expect(parseWebVttSubtitleResponse('WEBVTT\n\n1\n00:xx --> 00:01.000\nx\n\n2\n00:00:01,000 --> 00:00:02,000\n')).toEqual([]);
    expect(parseXSubtitleResource('', 'https://video.twimg.com/a.m3u8')).toEqual({cues: [], resources: []});
    expect(parseXSubtitleResource('unrecognized body', 'https://video.twimg.com/captions/a.m3u8')).toEqual({cues: [], resources: []});
    expect(parseXSubtitleResource('#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="en",URI="segment.vtt"', 'https://video.twimg.com/captions/a.m3u8'))
      .toMatchObject({resources: [{url: 'https://video.twimg.com/captions/segment.vtt', languageCode: 'en'}]});
    expect(parseXSubtitleResource('#EXTM3U\n\n#EXTINF:1,\nsegment.vtt', 'https://video.twimg.com/captions/a.m3u8'))
      .toMatchObject({resources: [{url: 'https://video.twimg.com/captions/segment.vtt'}]});
    expect(parseXSubtitleResource('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI="not a url"\n#EXTINF:x,\nnot-a-url', 'https://video.twimg.com/a.m3u8')).toEqual({cues: [], resources: []});
    expect(parseXSubtitleResource('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI="captions/en.vtt"\n#EXTINF:1,\n#EXT-X-DISCONTINUITY\npart.vtt', 'http://video.twimg.com/a.m3u8')).toEqual({cues: [], resources: []});
    expect(parseXSubtitleResource('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\ncue', 'https://video.twimg.com/a.vtt', 500)).toMatchObject({cues: [{startMs: 1000}]});
    expect(parseXSubtitleResource(1 as unknown as string, 'https://video.twimg.com/a.vtt')).toEqual({cues: [], resources: []});
    expect(parseTimestamp('bad')).toBeNull();
    expect(parseTimestamp('00:01')).toBe(1000);
    expect(resolveResourceUrl('[', 'https://video.twimg.com/a.m3u8')).toBe('https://video.twimg.com/[');
    expect(resolveResourceUrl('x', 'not a url')).toBeNull();
    expect(languageCodeFromUrl('not a url')).toBeUndefined();
    expect(languageCodeFromUrl('https://video.twimg.com/file.vtt')).toBeUndefined();
    expect(languageCodeFromUrl('https://video.twimg.com/en.vtt')).toBe('en');
    expect(cleanSubtitleText('  a   b<br> c ')).toBe('a b\nc');
    const originalDocument = (globalThis as {document?: unknown}).document;
    (globalThis as {document?: unknown}).document = {
      createElement: () => {throw new Error('subtitle decoding must not create DOM');},
    };
    expect(decodeHtmlEntities('&amp;')).toBe('&');
    expect(decodeHtmlEntities('&NotEqualTilde; &amp;lt;')).toBe('≂̸ &lt;');
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document');
    else (globalThis as {document?: unknown}).document = originalDocument;
    expect(decodeHtmlEntities('&amp; &lt; &gt; &quot; &#39;', false)).toBe('& < > " \'');
  });

  it('recognizes same-origin X SPA routes, expanded GraphQL metadata operations, and tweetId extraction/forwarding', () => {
    expect(isSameXVideoPage('https://x.com/home', 'https://x.com/cerebras/status/123456')).toBe(true);
    expect(isSameXVideoPage('https://mobile.twitter.com/home', 'https://mobile.twitter.com/u/status/123456')).toBe(true);
    expect(isSameXVideoPage('https://x.com/home', 'https://twitter.com/home')).toBe(false);
    expect(isSameXVideoPage('http://x.com/home', 'http://x.com/home')).toBe(false);
    expect(isSameXVideoPage('https://example.com/a', 'https://example.com/b')).toBe(false);
    expect(isSameXVideoPage('not a url', 'https://x.com/home')).toBe(false);

    for (const op of ['ExplorePage', 'CommunityTweetsTimeline', 'Likes', 'TweetResultsByRestIds', 'VideoTimeline']) {
      expect(isXVideoMetadataUrl(`/i/api/graphql/hash/${op}`, 'https://mobile.x.com/home')).toBe(true);
    }

    const mp4A = 'https://video.twimg.com/ext_tw_video/1001/pu/vid/a.mp4';
    const mp4B = 'https://video.twimg.com/ext_tw_video/1002/pu/vid/b.mp4';
    const mp4C = 'https://video.twimg.com/ext_tw_video/1003/pu/vid/c.mp4';
    const mp4D = 'https://video.twimg.com/ext_tw_video/1004/pu/vid/d.mp4';
    const graphql = JSON.stringify({
      entries: [
        {expanded_url: 'https://x.com/cerebras', __typename: 'User', rest_id: '186070000000', id_str: '186070000001'},
        {expanded_url: 'https://x.com/cerebras/status/186071111111/video/1', video_info: {variants: [{url: mp4A, content_type: 'video/mp4', bitrate: 256000}]}},
        {source_status_id_str: '186072222222', video_info: {variants: [{url: mp4B, content_type: 'video/mp4'}]}},
        {rest_id: '186073333333', legacy: {}, media: [{video_info: {variants: [{url: mp4C, content_type: 'video/mp4'}]}}]},
        {rest_id: '186073333334', core: {}, media: [{video_info: {variants: []}}]},
        {__typename: 'Tweet', rest_id: '186073333335', media: [{video_info: {variants: []}}]},
        {id_str: '186074444444', extended_entities: {media: [{video_info: {variants: [{url: mp4D, content_type: 'video/mp4'}]}}]}},
        {id_str: '186074444445', entities: {}, video_info: {variants: []}},
        {id_str: '186074444446', full_text: 'hello', video_info: {variants: []}},
      ],
    });
    const parsed = parseXVideoMediaVariants(graphql);
    expect(parsed).toEqual(expect.arrayContaining([
      {url: mp4A, bitrate: 256000, tweetId: '186071111111'},
      {url: mp4B, tweetId: '186072222222'},
      {url: mp4C, tweetId: '186073333333'},
      {url: mp4D, tweetId: '186074444444'},
    ]));

    const bridged = parseXVideoBridgeMessage({
      source: 'fluent-read',
      type: X_VIDEO_MEDIA_RESOURCES_MESSAGE,
      pageHref: 'https://x.com/home',
      responseText: JSON.stringify([
        {url: mp4A, bitrate: 256000, tweetId: '186071111111'},
        {url: mp4B, tweetId: 'bad-id'},
      ]),
    }, {matchesPage: () => true, mediaSource: '', videoCount: () => 2});
    expect(bridged).toEqual({
      kind: 'media',
      variants: [
        {url: mp4A, bitrate: 256000, tweetId: '186071111111'},
        {url: mp4B},
      ],
    });
  });

  it('generalizes HLS #EXT-X-MEDIA:TYPE=SUBTITLES and WebVTT discovery beyond twimg.com while blocking credentials and cross-origin HTTP', () => {
    expect(isSubtitleManifestOrSidecarUrl('https://cdn.example.org/course/subtitles/en.m3u8')).toBe(true);
    expect(isSubtitleManifestOrSidecarUrl('https://cdn.example.org/course/en.vtt')).toBe(true);
    expect(isSubtitleManifestOrSidecarUrl('http://localhost:8080/media/en.vtt', 'http://localhost:8080')).toBe(true);
    expect(isSubtitleManifestOrSidecarUrl('http://evil.example.org/media/en.vtt', 'http://localhost:8080')).toBe(false);
    expect(isSubtitleManifestOrSidecarUrl('https://user:pass@cdn.example.org/en.vtt')).toBe(false);
    expect(isSubtitleManifestOrSidecarUrl('https://cdn.example.org/video.mp4')).toBe(false);
    expect(isSubtitleManifestOrSidecarUrl('not a url')).toBe(false);
    expect(isSubtitleManifestOrSidecarUrl('')).toBe(false);

    const master = parseHlsSubtitleManifest(
      '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",URI="subs/en.m3u8"\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="ja",URI="http://evil.example.org/ja.m3u8"\n',
      'https://cdn.example.org/video/master.m3u8',
    );
    expect(master.resources).toEqual([{
      url: 'https://cdn.example.org/video/subs/en.m3u8',
      offsetMs: 0,
      languageCode: 'en',
    }]);

    const sameOriginHttp = parseHlsSubtitleManifest(
      '#EXTM3U\n#EXTINF:4.0,\npart-0.vtt\n',
      'http://localhost:8080/hls/en.m3u8',
      {pageOrigin: 'http://localhost:8080'},
    );
    expect(sameOriginHttp.resources).toEqual([{
      url: 'http://localhost:8080/hls/part-0.vtt',
      offsetMs: 0,
      languageCode: undefined,
    }]);

    const vtt = parseHlsSubtitleManifest(
      'WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nGeneralized sidecar.\n',
      'https://cdn.example.org/hls/en.vtt',
    );
    expect(vtt.cues).toEqual([{startMs: 500, durationMs: 1500, text: 'Generalized sidecar.'}]);
    expect(parseHlsSubtitleManifest('#EXTM3U\npart-0.vtt', 'http://other.example.org/master.m3u8')).toEqual({cues: [], resources: []});
  });

  it('discovers HTML HLS subtitles via master VTT, direct rendition, and segment playlists with abort/dedup guards', async () => {
    const cues: Array<{url: string; text: string}> = [];
    let active = true;
    const responses = new Map<string, string>();
    const credsSeen: Array<{url: string; credentials: RequestCredentials}> = [];
    const fetchText = async (url: string, opts: {signal: AbortSignal; credentials: RequestCredentials; maxBytes: number}) => {
      credsSeen.push({url, credentials: opts.credentials});
      const body = responses.get(url);
      if (body === undefined) throw new Error('missing ' + url);
      return body;
    };
    const discoverer = createHtmlHlsSubtitleDiscoverer({
      pageOrigin: () => 'https://page.example',
      fetchText,
      isActive: () => active,
      onCues: (url, list) => cues.push(...list.map(c => ({url, text: c.text}))),
    });
    const makeVideo = (src: string, childSrc = '') => ({
      currentSrc: src,
      src: '',
      querySelector: () => (childSrc ? {src: childSrc} : null),
    }) as unknown as HTMLMediaElement;

    // Guarded no-ops: null video, inactive, non-m3u8, empty source
    discoverer.sync(null, 'auto');
    discoverer.sync(makeVideo('https://page.example/video.mp4'), 'auto');
    discoverer.sync(makeVideo(''), 'auto');
    active = false;
    discoverer.sync(makeVideo('https://page.example/master.m3u8'), 'auto');
    active = true;

    // 1) Master URL directly returns WEBVTT via <source src="...">
    const directVttUrl = 'https://cdn.example/direct.m3u8';
    responses.set(directVttUrl, 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nDirect master.\n');
    discoverer.sync(makeVideo('', directVttUrl), 'auto');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cues).toEqual([{url: directVttUrl, text: 'Direct master.'}]);
    expect(credsSeen[0]).toEqual({url: directVttUrl, credentials: 'omit'});
    // Duplicate sync with same URL|language is skipped
    discoverer.sync(makeVideo('', directVttUrl), 'auto');
    expect(credsSeen).toHaveLength(1);

    // 2) Master with language rendition pointing directly to WEBVTT
    responses.set('https://page.example/r.m3u8', '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="en",URI="en.vtt"\n');
    responses.set('https://page.example/en.vtt', 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nDirect rendition.\n');
    discoverer.sync(makeVideo('https://page.example/r.m3u8'), 'en');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cues.at(-1)).toEqual({url: 'https://page.example/en.vtt', text: 'Direct rendition.'});
    expect(credsSeen.some(c => c.url === 'https://page.example/r.m3u8' && c.credentials === 'include')).toBe(true);

    // 3) Master without languageCode pointing to media playlist -> segments (including empty segment)
    responses.set('https://page.example/nolang.m3u8', '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI="subs.m3u8"\n');
    responses.set('https://page.example/subs.m3u8', '#EXTM3U\n#EXTINF:2.0,\nempty.vtt\n#EXTINF:2.0,\nseg0.vtt\n');
    responses.set('https://page.example/empty.vtt', 'WEBVTT\n');
    responses.set('https://page.example/seg0.vtt', 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nSegment cue.\n');
    discoverer.sync(makeVideo('https://page.example/nolang.m3u8'), 'auto');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cues.at(-1)).toEqual({url: 'https://page.example/seg0.vtt', text: 'Segment cue.'});

    // 4) Fetch error is swallowed cleanly and reset aborts stale in-flight fetches
    discoverer.sync(makeVideo('https://page.example/missing.m3u8'), 'auto');
    await new Promise(resolve => setTimeout(resolve, 0));
    const resolvers: Array<(value: string) => void> = [];
    const slowDiscoverer = createHtmlHlsSubtitleDiscoverer({
      pageOrigin: () => 'https://page.example',
      fetchText: () => new Promise<string>(resolve => { resolvers.push(resolve); }),
      isActive: () => active,
      onCues: (url, list) => cues.push(...list.map(c => ({url, text: c.text}))),
    });
    const before = cues.length;
    slowDiscoverer.sync(makeVideo('https://page.example/s1.m3u8'), 'en');
    slowDiscoverer.reset();
    resolvers.shift()!('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nStale master.\n');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cues).toHaveLength(before);

    slowDiscoverer.sync(makeVideo('https://page.example/s2.m3u8'), 'en');
    resolvers.shift()!('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="en",URI="s2-sub.m3u8"\n');
    await new Promise(resolve => setTimeout(resolve, 0));
    slowDiscoverer.reset();
    resolvers.shift()!('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nStale rendition.\n');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cues).toHaveLength(before);

    slowDiscoverer.sync(makeVideo('https://page.example/s3.m3u8'), 'en');
    resolvers.shift()!('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="en",URI="s3-sub.m3u8"\n');
    await new Promise(resolve => setTimeout(resolve, 0));
    resolvers.shift()!('#EXTM3U\n#EXTINF:2.0,\ns3-seg.vtt\n');
    await new Promise(resolve => setTimeout(resolve, 0));
    slowDiscoverer.reset();
    resolvers.shift()!('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nStale segment.\n');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cues).toHaveLength(before);

    // Replacing an in-flight sync aborts the old controller before completing
    slowDiscoverer.sync(makeVideo('https://page.example/s4.m3u8'), 'en');
    slowDiscoverer.sync(makeVideo('https://page.example/s5.m3u8'), 'en');
    expect(resolvers).toHaveLength(2);
    slowDiscoverer.reset();
  });

  it('merges subtitle cues incrementally without re-sorting existing arrays and deduplicates exact matches', () => {
    const base = [
      {startMs: 1_000, durationMs: 1_000, text: 'One'},
      {startMs: 3_000, durationMs: 1_000, text: 'Three'},
      {startMs: 5_000, durationMs: 1_000, text: 'Five'},
    ];
    expect(mergeSubtitleCuesIncremental(base, [], 0)).toEqual([]);
    expect(mergeSubtitleCuesIncremental(base, [{startMs: -1, durationMs: 100, text: 'bad'}, {startMs: 0, durationMs: 0, text: 'zero'}, {startMs: 0, durationMs: 100, text: '  '}], 2)).toEqual(base.slice(0, 2));
    expect(mergeSubtitleCuesIncremental(base, [])).toEqual(base);

    // Empty existing with unsorted incoming and exact duplicate
    const fromEmpty = mergeSubtitleCuesIncremental([], [
      {startMs: 2_000, durationMs: 1_000, text: 'Two'},
      {startMs: 1_000, durationMs: 1_000, text: 'One'},
      {startMs: 1_000, durationMs: 1_000, text: 'One'},
    ], 10);
    expect(fromEmpty).toEqual([
      {startMs: 1_000, durationMs: 1_000, text: 'One'},
      {startMs: 2_000, durationMs: 1_000, text: 'Two'},
    ]);

    // Binary-search split + exact dedup + same-start distinct cue + maxCount cap
    const merged = mergeSubtitleCuesIncremental(base, [
      {startMs: 4_000, durationMs: 1_000, text: 'Four'},
      {startMs: 3_000, durationMs: 1_000, text: 'Three'},
      {startMs: 3_000, durationMs: 1_200, text: 'Three alt'},
      {startMs: 2_000, durationMs: 1_000, text: 'Two'},
    ], 6);
    expect(merged).toEqual([
      {startMs: 1_000, durationMs: 1_000, text: 'One'},
      {startMs: 2_000, durationMs: 1_000, text: 'Two'},
      {startMs: 3_000, durationMs: 1_000, text: 'Three'},
      {startMs: 3_000, durationMs: 1_200, text: 'Three alt'},
      {startMs: 4_000, durationMs: 1_000, text: 'Four'},
      {startMs: 5_000, durationMs: 1_000, text: 'Five'},
    ]);

    // Sorted incoming fast path hitting maxCount cap mid-merge and append-after-end
    expect(mergeSubtitleCuesIncremental(base, [
      {startMs: 2_000, durationMs: 1_000, text: 'Two'},
      {startMs: 4_000, durationMs: 1_000, text: 'Four'},
    ], 3)).toEqual([
      {startMs: 1_000, durationMs: 1_000, text: 'One'},
      {startMs: 2_000, durationMs: 1_000, text: 'Two'},
      {startMs: 3_000, durationMs: 1_000, text: 'Three'},
    ]);
    expect(mergeSubtitleCuesIncremental(base, [
      {startMs: 6_000, durationMs: 1_000, text: 'Six'},
    ], 10)).toEqual([...base, {startMs: 6_000, durationMs: 1_000, text: 'Six'}]);
  });

  it('fetches HTML HLS VTT segments concurrently near playback time, supports >64 seek selection, and aborts siblings on error', async () => {
    const started: string[] = [];
    const deferred = new Map<string, {resolve(v: string): void; reject(e: unknown): void; signal: AbortSignal}>();
    let playbackMs = 700_000;
    const makeVideo = (src: string, currentTime = 0) => ({
      currentSrc: src,
      src: '',
      currentTime,
      querySelector: () => null,
    }) as unknown as HTMLMediaElement;

    const playlistLines = ['#EXTM3U'];
    for (let i = 0; i < 80; i += 1) {
      playlistLines.push('#EXTINF:10.0,', `segment_${i}.vtt`);
    }
    const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="en",URI="list.m3u8"\n';

    const discoverer = createHtmlHlsSubtitleDiscoverer({
      pageOrigin: () => 'https://page.example',
      getCurrentTimeMs: () => playbackMs,
      fetchText: (url, opts) => {
        if (url.endsWith('master.m3u8')) return Promise.resolve(master);
        if (url.endsWith('list.m3u8')) return Promise.resolve(playlistLines.join('\n'));
        started.push(url);
        return new Promise<string>((resolve, reject) => {
          deferred.set(url, {resolve, reject, signal: opts.signal});
        });
      },
      isActive: () => true,
      onCues: () => undefined,
    });

    discoverer.sync(makeVideo('https://page.example/master.m3u8'), 'en');
    await vi.waitFor(() => expect(started).toHaveLength(4));
    // Playback at 700s prioritizes segment_70 first despite >64 segments.
    expect(started[0]).toBe('https://page.example/segment_70.vtt');

    // Sibling abort on error cancels remaining in-flight fetches.
    const first = deferred.get(started[0]!)!;
    const second = deferred.get(started[1]!)!;
    first.reject(new Error('network failure'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    discoverer.reset();

    // Fallback to video.currentTime when getCurrentTimeMs is omitted.
    const fallbackStarted: string[] = [];
    const fallbackDiscoverer = createHtmlHlsSubtitleDiscoverer({
      pageOrigin: () => 'https://page.example',
      concurrency: 2,
      fetchText: async (url) => {
        if (url.endsWith('master2.m3u8')) return master;
        if (url.endsWith('list.m3u8')) return '#EXTM3U\n#EXTINF:10.0,\na.vtt\n#EXTINF:10.0,\nb.vtt\n#EXTINF:10.0,\nc.vtt\n';
        fallbackStarted.push(url);
        return 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nLine.\n';
      },
      isActive: () => true,
      onCues: () => undefined,
    });
    fallbackDiscoverer.sync(makeVideo('https://page.example/master2.m3u8', 20), 'en');
    await vi.waitFor(() => expect(fallbackStarted).toHaveLength(3));
    expect(fallbackStarted[0]).toBe('https://page.example/c.vtt');
    fallbackDiscoverer.reset();
  });
});
