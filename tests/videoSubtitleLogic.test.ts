import {describe, expect, it} from 'vitest';
import {Config, normalizeVideoPretranslationWindowSeconds} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {createGlossaryLibrary} from '@/src/core/glossary';
import {
  cleanVideoCaptionForTranslation,
  getVideoTranslationConfigFingerprint,
  hasVideoCaptionSpeakerChevron,
  isPureNonSpeechCaption,
  mergeBilingualVideoSubtitleCues,
  normalizeVideoCaptionText,
  revealVideoSubtitleTranslation,
  stripVideoCaptionSpeakerChevrons,
  translateVideoSubtitleCues,
  selectYoutubeCaptionCue,
  selectVideoSubtitleCueAtOffset,
  VideoSubtitlePretranslationWindow,
  findProgressiveVideoCaptionCue,
  findActiveVideoCaptionCue,
  selectProgressiveVideoCaptionCue,
} from '@/src/features/video-subtitle/content/subtitleLogic';

describe('video subtitle logic', () => {
  it('组合成员连接或策略更新使字幕缓存失效，无关服务不会改变成员摘要', () => {
    const config = new Config();
    config.videoService = 'composite:video';
    config.compositeTranslationProviders = [{id: config.videoService, name: '字幕组合', strategy: 'sequential', services: ['google', 'deepseek'], timeoutMs: 12_000}];
    config.token.deepseek = 'synthetic-member-private';
    const initial = getVideoTranslationConfigFingerprint(config);
    expect(initial).not.toContain('synthetic-member-private');
    config.token.openai = 'unrelated';
    expect(getVideoTranslationConfigFingerprint(config)).toBe(initial);
    config.token.deepseek = 'synthetic-member-changed';
    const changed = getVideoTranslationConfigFingerprint(config);
    expect(changed).not.toBe(initial);
    config.compositeTranslationProviders[0].strategy = 'smart';
    expect(getVideoTranslationConfigFingerprint(config)).not.toBe(changed);
  });

  it('X 渐进字幕保持短句区间与旧 DOM 匹配，未知文本不猜时间轴', () => {
    const first = {startMs: 0, durationMs: 100, text: 'First sentence'};
    const overlapping = {startMs: 50, durationMs: 100, text: 'Overlapping sentence'};
    const next = {startMs: 1000, durationMs: 1000, text: 'Next sentence'};
    const cues = [overlapping, first, next];
    expect(findActiveVideoCaptionCue(cues, 100)).toBe(overlapping);
    expect(findActiveVideoCaptionCue(cues, 550)).toBeNull();
    expect(findActiveVideoCaptionCue([], 0)).toBeNull();
    expect(findActiveVideoCaptionCue(cues, NaN)).toBeNull();
    expect(selectProgressiveVideoCaptionCue(cues, first.text, 1200)).toBe(next);
    expect(selectProgressiveVideoCaptionCue(cues, next.text, 100)).toBe(next);
    expect(selectProgressiveVideoCaptionCue(cues, first.text, 600)).toBe(first);
    expect(selectProgressiveVideoCaptionCue(cues, 'Unknown caption', 1200)).toBeNull();
    expect(selectProgressiveVideoCaptionCue(cues, first.text, 20)).toBe(first);
  });

  it('预翻译把当前句放在首位，去重后按倍速放宽上限（1x 16 条，最高 2.5x 40 条），不被旧字幕或重复条目占满', () => {
    const window = new VideoSubtitlePretranslationWindow();
    const current = {startMs: 900, durationMs: 1000, text: ' Current  sentence '};
    const older = {...current, startMs: 700, text: 'Older overlapping sentence'};
    const future = Array.from({length: 50}, (_, i) => ({startMs: 2000 + i * 100, durationMs: 80, text: `Next sentence ${i}`}));
    const repeated = future.flatMap(cue => [cue, {...cue, text: ` ${cue.text} `}]);
    const expired = Array.from({length: 8}, (_, i) => ({startMs: 500 + i * 40, durationMs: 20, text: `Expired ${i}`}));
    const cues = [...repeated.reverse(), older, ...expired, current, {...current, startMs: 1100}, {startMs: 1500, durationMs: 100, text: '  '}, {startMs: 1500, durationMs: 0, text: 'Empty cue'}];
    const before = JSON.stringify(cues);
    expect(window.select(cues, 1000, 10_000).map(cue => cue.text.trim())).toEqual(['Current  sentence', ...future.slice(0, 16).map(cue => cue.text)]);
    expect(window.select(cues, 1000, 10_000, 2).map(cue => cue.text.trim())).toEqual(['Current  sentence', ...future.slice(0, 32).map(cue => cue.text)]);
    expect(window.select(cues, 1000, 10_000, 4).map(cue => cue.text.trim())).toEqual(['Current  sentence', ...future.slice(0, 40).map(cue => cue.text)]);
    expect(JSON.stringify(cues)).toBe(before);
    expect(window.select([{...current, text: ' '}], 1000, 10_000)).toEqual([]);
  });

  it('稳态播放按块水位续取并扩展长轨块预取，避免 1x 实时播放逐句或碎批触发', () => {
    const window = new VideoSubtitlePretranslationWindow();
    const cues = Array.from({length: 50}, (_, i) => ({startMs: i * 2000, durationMs: 1800, text: `Cue ${i}`}));
    // Cold start at t=0 emits active Cue 0 plus a full 16-cue block (Cue 1..16)
    const initial = window.select(cues, 0, 30_000, 1);
    expect(initial.map(c => c.text)).toEqual(cues.slice(0, 17).map(c => c.text));
    // At t=2s, Cue 17 enters window but is still 32s away -> held back from single-cue trickle
    const held = window.select(cues, 2_000, 30_000, 1);
    expect(held.map(c => c.text)).toEqual(cues.slice(1, 17).map(c => c.text));
    // At t=26.5s, Cue 17 (34s) is within refillLead (<= 7.5s) -> batch-emits 16 NEW cues (Cue 17..32)
    const refilled = window.select(cues, 26_500, 30_000, 1);
    expect(refilled.map(c => c.text)).toEqual(cues.slice(13, 33).map(c => c.text));
    // MT 10s window on a long sorted track also extends up to 16 upcoming cues (within 6x spanMs ceiling)
    const mtCues = Array.from({length: 40}, (_, i) => ({startMs: i * 2930, durationMs: 2500, text: `MT ${i}`}));
    window.clear();
    expect(window.select(mtCues, 0, 10_000, 1)).toHaveLength(17);
    // Refill on MT 10s emits 16 new cues too; starting inside an empty initial 10s gap hits extended first-cue tracking
    const mtRefill = window.select(mtCues, 46_000, 10_000, 1);
    expect(mtRefill.length).toBeGreaterThanOrEqual(16);
    expect(mtRefill.map(c => c.text)).toContain('MT 32');
    const gapCues = Array.from({length: 20}, (_, i) => ({startMs: 12_000 + i * 2000, durationMs: 1500, text: `GAP ${i}`}));
    window.clear();
    expect(window.select(gapCues, 0, 10_000, 1)).toHaveLength(16);
    // Unsorted cues fallback also stays coherent when block target (12 new cues) is reached
    const dense = Array.from({length: 30}, (_, i) => ({startMs: i * 1000, durationMs: 900, text: `D ${i}`}));
    window.clear();
    expect(window.select(dense, 0, 15_000, 1)).toHaveLength(17);
    expect(window.select(dense, 13_000, 15_000, 1).map(c => c.text)).toContain('D 27');
    // Fresh clear when previous is empty, plus dense steady-advance hitting limit inside both existing and refilled loops
    const freshWin = new VideoSubtitlePretranslationWindow();
    freshWin.clear();
    const veryDense = [
      {startMs: 0, durationMs: 400, text: 'VD head'},
      ...Array.from({length: 30}, (_, i) => ({startMs: 500 + i * 500, durationMs: 400, text: `VD ${i}`})),
    ];
    expect(freshWin.select(veryDense, 0, 20_000, 1)).toHaveLength(17);
    expect(freshWin.select(veryDense, 400, 20_000, 1)).toHaveLength(16);
    // Refill hitting maxUpcoming limit inside newFutureCues loop
    const sparseThenDense = [
      ...Array.from({length: 6}, (_, i) => ({startMs: i * 1000, durationMs: 900, text: `S ${i}`})),
      ...Array.from({length: 30}, (_, i) => ({startMs: 11_000 + i * 200, durationMs: 150, text: `SD ${i}`})),
    ];
    freshWin.clear();
    expect(freshWin.select(sparseThenDense, 0, 10_000, 1)).toHaveLength(17);
    // At t=9.5s, SD 11 (13.2s) is within refillLeadMs (4s) -> keeps 11 emitted cues (SD 0..10) + appends 16 new cues (SD 11..26) = 27
    expect(freshWin.select(sparseThenDense, 9_500, 10_000, 1)).toHaveLength(27);
    // Unsorted timeline with >= 12 new cues triggers block-count refill without extendBlock
    const unsortedRefill = [
      {startMs: 3_500, durationMs: 900, text: 'U1'},
      {startMs: 0, durationMs: 900, text: 'U0'},
      ...Array.from({length: 14}, (_, i) => ({startMs: 11_000 + i * 200, durationMs: 150, text: `UN ${i}`})),
    ];
    freshWin.clear();
    expect(freshWin.select(unsortedRefill, 0, 10_000, 1)).toHaveLength(2);
    expect(freshWin.select(unsortedRefill, 3_500, 10_000, 1)).toHaveLength(14);
  });

  it('预翻译窗口按墙钟与播放速度换算，支持空档、边界和无效输入', () => {
    const window = new VideoSubtitlePretranslationWindow();
    const near = {startMs: 11_000, durationMs: 1000, text: 'Near cue'};
    const fast = {...near, startMs: 21_000, text: 'Fast cue'};
    const far = {...near, startMs: 21_001, text: 'Outside window'};
    const cues = [far, fast, near];
    expect(window.select(cues, 1000, 10_000, 2)).toEqual([near, fast]);
    for (const rate of [.5, 1, 0, -1, NaN, Infinity]) expect(window.select(cues, 1000, 10_000, rate)).toEqual([near]);
    for (const [time, span] of [[NaN, 10_000], [Infinity, 10_000], [0, NaN], [0, Infinity], [0, 0], [0, -1]]) {
      expect(window.select([near], time, span)).toEqual([]);
    }
    expect(window.select([], 0, 10_000)).toEqual([]);
  });

  it('预取窗口跨入新句、重叠句结束、回跳和换轨时更新', () => {
    const window = new VideoSubtitlePretranslationWindow();
    const long = {startMs: 0, durationMs: 4000, text: 'Long'};
    const first = {startMs: 1000, durationMs: 300, text: 'First'};
    const sameStart = {startMs: 1000, durationMs: 600, text: 'Same start'};
    const future = {startMs: 2500, durationMs: 500, text: 'Future'};
    const cues = [future, first, long, sameStart];

    expect(window.select(cues, 900, 1000)).toEqual([long, first, sameStart]);
    expect(window.select(cues, 1000, 1000)).toEqual([first]);
    expect(window.select(cues, 1300, 1000)).toEqual([sameStart]);
    expect(window.select(cues, 1500, 1000)).toEqual([sameStart, future]);
    expect(window.select(cues, 1600, 1000)).toEqual([long, future]);
    expect(window.select(cues, 2500, 1000)).toEqual([future]);
    expect(window.select(cues, 3000, 1000)).toEqual([long]);
    expect(window.select(cues, 4000, 1000)).toEqual([]);
    expect(window.select(cues, 1000, 1000)).toEqual([first]);
    expect(window.select([long, sameStart], 1000, 1000)).toEqual([sameStart]);
  });

  it('继承默认的视频指纹随网页服务变更，独立服务不受影响', () => {
    const config = new Config();
    config.service = 'google';
    const inherited = getVideoTranslationConfigFingerprint(config);
    config.service = 'microsoft';
    expect(getVideoTranslationConfigFingerprint(config)).not.toBe(inherited);
    config.videoService = 'deepseek';
    const independent = getVideoTranslationConfigFingerprint(config);
    config.service = 'google';
    expect(getVideoTranslationConfigFingerprint(config)).toBe(independent);
  });

  it('长时间轴播放时只读取当前时段的文本，保持 seek 与原位编辑可见', () => {
    let reads = 0;
    const cues = Array.from({length: 6000}, (_, index) => ({
      startMs: index * 1000, durationMs: 1000,
      get text() { reads += 1; return `Caption ${index}`; },
    }));
    for (const index of [3000, 5999, 0, 1200]) {
      reads = 0;
      expect(selectYoutubeCaptionCue(cues, `Caption ${index}`, index * 1000 + 50))
        .toEqual({cue: cues[index], stale: false});
      expect(reads).toBe(1);
    }
    const edited = {startMs: 0, durationMs: 1000, text: 'Before'};
    expect(selectYoutubeCaptionCue([edited], 'Before', 10).cue).toBe(edited);
    edited.text = 'After';
    expect(selectYoutubeCaptionCue([edited], 'After', 10).cue).toBe(edited);
    expect(selectYoutubeCaptionCue([edited], 'Before', 10)).toEqual({cue: null, stale: false});
  });

  it('双语导出保留时间轴，把原文和译文分成两行，相同内容只保留一行', () => {
    const cues = [
      {startMs: 0, durationMs: 1000, text: ' Hello world '},
      {startMs: 1200, durationMs: 900, text: '這個東西'},
      {startMs: 2400, durationMs: 900, text: 'Missing translation'},
    ];
    const translated = [
      {...cues[0], text: '你好，世界'},
      {...cues[1], text: ' 這個東西 '},
      {...cues[2], text: '  '},
    ];

    expect(mergeBilingualVideoSubtitleCues(cues, translated)).toEqual([
      {startMs: 0, durationMs: 1000, text: 'Hello world\n你好，世界'},
      {startMs: 1200, durationMs: 900, text: '這個東西'},
      {startMs: 2400, durationMs: 900, text: 'Missing translation'},
    ]);
    expect(mergeBilingualVideoSubtitleCues(cues, [])).toEqual(cues.map(cue => ({...cue, text: cue.text.trim()})));
  });

  it('双语导出按毫秒整理重叠、同起点重复和多行字幕', () => {
    const first = {startMs: 0, durationMs: 1400, text: 'First sentence.'};
    const second = {startMs: 1000.3, durationMs: 1000, text: 'Second\r\n\r\nsentence.'};
    const simultaneous = {startMs: 1000.4, durationMs: 800, text: 'Another speaker.'};
    const short = {startMs: 2400.1, durationMs: 0.1, text: 'Later.'};
    const cues = [second, first, simultaneous, second, short];
    const translated = ['第二句。\n补充。', '第一句。', '另一位说话者。', '第二句。\n补充。', '稍后。']
      .map((text, index) => ({...cues[index], text}));

    expect(mergeBilingualVideoSubtitleCues(cues, translated)).toEqual([
      {startMs: 0, durationMs: 1000, text: 'First sentence.\n第一句。'},
      {startMs: 1000, durationMs: 1000, text: 'Second sentence. / Another speaker.\n第二句。 补充。 / 另一位说话者。'},
      {startMs: 2400, durationMs: 1, text: 'Later.\n稍后。'},
    ]);
    expect(cues[1]).toEqual({startMs: 0, durationMs: 1400, text: 'First sentence.'});
  });

  it('双语导出跳过空白字幕和无效区间', () => {
    const cues = [
      {startMs: 0, durationMs: 1000, text: ' \n '},
      {startMs: -1, durationMs: 1000, text: 'Negative start.'},
      {startMs: 600, durationMs: 0, text: 'Empty interval.'},
      {startMs: 900, durationMs: Infinity, text: 'Infinite end.'},
      {startMs: Number.MAX_SAFE_INTEGER, durationMs: 1000, text: 'Imprecise end.'},
    ];
    expect(mergeBilingualVideoSubtitleCues(cues, [])).toEqual([]);
  });

  it('渐进字幕优先匹配当前时段，再按完整匹配、长度和开始时间消除歧义', () => {
    const previous = {startMs: 0, durationMs: 1000, text: 'Hello world'};
    const current = {startMs: 3000, durationMs: 1000, text: 'Hello world'};
    const future = {startMs: 6000, durationMs: 1000, text: 'Hello world'};
    expect(findProgressiveVideoCaptionCue([future, previous, current], ' HELLO ', 3200)).toBe(current);
    expect(findProgressiveVideoCaptionCue([future, previous], 'Hello', 4000)).toBe(future);
    const exact = {...current, text: 'Hello'};
    expect(findProgressiveVideoCaptionCue([current, exact], 'hello', 3200)).toBe(exact);
    expect(findProgressiveVideoCaptionCue([exact, current], 'hello', 3200)).toBe(exact);
    const shorter = {...current, text: 'Hello all'};
    expect(findProgressiveVideoCaptionCue([current, shorter], 'hello', 3200)).toBe(shorter);
    const earlier = {...current, startMs: 2900};
    expect(findProgressiveVideoCaptionCue([current, earlier], 'hello', 3200)).toBe(earlier);
    expect(findProgressiveVideoCaptionCue([current, {...current}], 'hello', 3200)).toBe(current);
    expect(findProgressiveVideoCaptionCue([current, exact], 'hello', NaN)).toBe(exact);
    expect(findProgressiveVideoCaptionCue([current], 'hello', 5000)).toBe(current);
  });

  it('渐进字幕单词反查受时间距离与最少字符约束，保留原始 cue', () => {
    const cue = {startMs: 3000, durationMs: 0, text: 'The moon rises'};
    const distant = {...cue, startMs: 9000};
    const unrelated = {...cue, text: 'The sun sets'};
    expect(findProgressiveVideoCaptionCue([distant, unrelated, cue], 'moon', 3200)).toBe(cue);
    expect(findProgressiveVideoCaptionCue([cue], 'Watching the moon rises now', 3200)).toBe(cue);
    expect(findProgressiveVideoCaptionCue([cue], 'moon', 4700)).toBe(cue);
    expect(findProgressiveVideoCaptionCue([cue], 'moon', 4701)).toBeNull();
    expect(findProgressiveVideoCaptionCue([cue], 'mo', 3200)).toBeNull();
    expect(findProgressiveVideoCaptionCue([cue], 'moon', NaN)).toBeNull();
    expect(findProgressiveVideoCaptionCue([cue], 'unrelated', 3200)).toBeNull();
    expect(findProgressiveVideoCaptionCue([cue], '  ', 3200)).toBeNull();
    expect(findProgressiveVideoCaptionCue([], 'moon', 3200)).toBeNull();
    expect(cue).toEqual({startMs: 3000, durationMs: 0, text: 'The moon rises'});
  });

  it('字幕手动提前和延后按半秒移动显示时间，保留短句、重叠、空档和原始数据', () => {
    const first = {startMs: 1000, durationMs: 100, text: 'First.'};
    const second = {startMs: 2000, durationMs: 1000, text: 'Second.'};
    const overlapping = {startMs: 2500, durationMs: 500, text: 'Latest.'};
    const cues = [first, overlapping, second, {startMs: 2500, durationMs: 0, text: 'Empty.'}];
    const before = JSON.stringify(cues);
    expect(selectVideoSubtitleCueAtOffset(cues, 500, -500)).toBe(first);
    expect(selectVideoSubtitleCueAtOffset(cues, 1500, 500)).toBe(first);
    expect(selectVideoSubtitleCueAtOffset(cues, 1600, 500)).toBeNull();
    expect(selectVideoSubtitleCueAtOffset(cues, 1500, -500)).toBe(second);
    expect(selectVideoSubtitleCueAtOffset(cues, 2500, 0)).toBe(overlapping);
    expect(selectVideoSubtitleCueAtOffset(cues, 0, 500)).toBeNull();
    expect(selectVideoSubtitleCueAtOffset(cues, 3500, 500)).toBeNull();
    expect(selectVideoSubtitleCueAtOffset(cues, NaN, 0)).toBeNull();
    expect(selectVideoSubtitleCueAtOffset([], 500, 0)).toBeNull();
    expect(JSON.stringify(cues)).toBe(before);
  });

  it('YouTube 滚动字幕末尾出现新句时立即匹配当前 cue，不等待上一行滚出', () => {
    const previous = {startMs: 1000, durationMs: 4000, text: 'They serve drinks.'};
    const current = {startMs: 3000, durationMs: 2000, text: "I thought I'd try out this beer."};
    const cues = [previous, current];
    expect(selectYoutubeCaptionCue(cues, "They serve drinks. I thought", 3000)).toEqual({cue: current, stale: false});
    expect(selectYoutubeCaptionCue(cues, "drinks. I thought I'd try", 3200).cue).toBe(current);
    expect(selectYoutubeCaptionCue(cues, "Old clipped line. They serve drinks. I thought", 3400).cue).toBe(current);
    expect(selectYoutubeCaptionCue(cues, "drinks. I thought", 2999).cue).toBeNull();
    expect(selectYoutubeCaptionCue(cues, "drinks. I thought", 5000).cue).toBeNull();
  });

  it('YouTube 滚动前缀不使用词中间、极短词或无关轨道猜测新句', () => {
    const current = {startMs: 3000, durationMs: 2000, text: 'Inside the lounge.'};
    const cues = [current];
    expect(selectYoutubeCaptionCue(cues, 'A native sentence. In', 3200)).toEqual({cue: null, stale: false});
    expect(selectYoutubeCaptionCue(cues, 'A native sentence. Ins', 3200).cue).toBeNull();
    expect(selectYoutubeCaptionCue(cues, 'A native sentence. Inside', 3200).cue).toBe(current);
    expect(selectYoutubeCaptionCue(cues, 'The building is outside', 3200).cue).toBeNull();
    expect(selectYoutubeCaptionCue(cues, '另一条字幕轨道。', 3200).cue).toBeNull();
    expect(selectYoutubeCaptionCue(cues, 'Old line. Inside the lounge.', 3200).cue).toBe(current);
  });

  it('YouTube 只匹配当前时间内的原文，不借用前后句或其他时段的同文字幕', () => {
    const first = {startMs: 1000, durationMs: 1000, text: 'Sea otters have strong teeth.'};
    const next = {startMs: 2000, durationMs: 1000, text: 'They open the shell.'};
    const repeated = {...first, startMs: 9000};
    const cues = [first, next, repeated];
    expect(selectYoutubeCaptionCue(cues, 'Sea otters', 1500)).toEqual({cue: first, stale: false});
    expect(selectYoutubeCaptionCue(cues, first.text, 2000)).toEqual({cue: null, stale: true});
    expect(selectYoutubeCaptionCue(cues, next.text, 1999)).toEqual({cue: null, stale: true});
    expect(selectYoutubeCaptionCue(cues, first.text, 9500)).toEqual({cue: repeated, stale: false});
    expect(selectYoutubeCaptionCue(cues, first.text, 8500)).toEqual({cue: null, stale: true});
    expect(selectYoutubeCaptionCue(cues, 'A different language track.', 2500)).toEqual({cue: null, stale: false});
    expect(selectYoutubeCaptionCue(cues, 'shell.', 2500)).toEqual({cue: next, stale: false});
    expect(selectYoutubeCaptionCue(cues, 'shell.', 3500)).toEqual({cue: null, stale: false});
  });

  it('YouTube 匹配处理空值、无时间轴、短 cue 和重叠 cue，严格遵守结束时间', () => {
    const cue = {startMs: 1000, durationMs: 100, text: 'Hello'};
    expect(selectYoutubeCaptionCue([cue], '', 1000)).toEqual({cue: null, stale: false});
    expect(selectYoutubeCaptionCue([cue], 'Hello', NaN)).toEqual({cue: null, stale: false});
    expect(selectYoutubeCaptionCue([cue], 'hello', 1099).cue).toBe(cue);
    expect(selectYoutubeCaptionCue([cue], 'hello', 1100)).toEqual({cue: null, stale: true});
    expect(selectYoutubeCaptionCue([{...cue, durationMs: 0}], 'hello', 1000).cue).toBeNull();
    const early = {...cue, durationMs: 1000};
    const late = {...early, startMs: 1100};
    const prefix = {...late, text: 'Hello there'};
    expect(selectYoutubeCaptionCue([{...early, text: ''}, late, early, prefix], '  HELLO  ', 1200).cue).toBe(late);
    expect(selectYoutubeCaptionCue([early, late], 'hello', 1200).cue).toBe(late);
    expect(selectYoutubeCaptionCue([{...early, text: 'say hello'}], 'he', 1200).cue).toBeNull();
    expect(selectYoutubeCaptionCue([cue], 'well hello', 1000).cue).toBe(cue);
  });

  it('原语言、字幕词库选择与术语修改均使旧字幕翻译失效', () => {
    const config = new Config();
    config.glossaryEnabled = true;
    config.glossaryLibraries = [{...createGlossaryLibrary([]), id: 'technical', entries: [
      {id: 'agent', source: 'agent', target: '智能体', caseSensitive: false},
    ]}];
    const initial = getVideoTranslationConfigFingerprint(config);
    config.videoSourceLanguage = 'ko';
    const languageChanged = getVideoTranslationConfigFingerprint(config);
    expect(languageChanged).not.toBe(initial);
    config.videoGlossaryIds = ['technical'];
    const selectionChanged = getVideoTranslationConfigFingerprint(config);
    expect(selectionChanged).not.toBe(languageChanged);
    config.glossaryLibraries[0].entries[0].target = '代理';
    const terminologyChanged = getVideoTranslationConfigFingerprint(config);
    expect(terminologyChanged).not.toBe(selectionChanged);
    config.glossaryEnabled = false;
    expect(getVideoTranslationConfigFingerprint(config)).not.toBe(terminologyChanged);
  });
  it('批译去重、保序、进度和并发配置', async () => {
    const progress: number[] = []; const cues = [{startMs: 0, durationMs: 1, text: ' a '}, {startMs: 1, durationMs: 1, text: 'a'}, {startMs: 2, durationMs: 1, text: 'b'}];
    await expect(translateVideoSubtitleCues(cues, async text => `译-${text.trim()}`, {concurrency: 2, onProgress: n => progress.push(n)})).resolves.toEqual([{...cues[0], text: '译-a'}, {...cues[1], text: '译-a'}, {...cues[2], text: '译-b'}]);
    expect(progress).toEqual([0, 1, 2]);
  });
  it('实际免费服务的线路顺序和模式变化均改变指纹，其他服务不受影响', () => {
    const config = new Config();
    config.videoService = services.freeTranslation;
    config.freeTranslationOrder = ['microsoft', 'google'];
    config.freeTranslationMode = 'balanced';
    const initial = getVideoTranslationConfigFingerprint(config);
    config.freeTranslationOrder = ['google', 'microsoft'];
    const reordered = getVideoTranslationConfigFingerprint(config);
    expect(reordered).not.toBe(initial);
    config.freeTranslationMode = 'sequential';
    expect(getVideoTranslationConfigFingerprint(config)).not.toBe(reordered);

    config.videoService = services.microsoft;
    const machine = getVideoTranslationConfigFingerprint(config);
    config.freeTranslationOrder = ['microsoft'];
    config.freeTranslationMode = 'balanced';
    expect(getVideoTranslationConfigFingerprint(config)).toBe(machine);
  });
  it('实际 DeepL 服务切换 API 套餐改变指纹，其他服务不受影响', () => {
    const config = new Config();
    config.videoService = services.deepL;
    config.deeplApiPlan = 'free';
    const free = getVideoTranslationConfigFingerprint(config);
    config.deeplApiPlan = 'pro';
    expect(getVideoTranslationConfigFingerprint(config)).not.toBe(free);

    config.videoService = services.microsoft;
    const machine = getVideoTranslationConfigFingerprint(config);
    config.deeplApiPlan = 'free';
    expect(getVideoTranslationConfigFingerprint(config)).toBe(machine);
  });
  it.each([services.minimax, services.mimo])('实际 %s 服务的地域与计费方案变化改变指纹', service => {
    const config = new Config();
    config.videoService = service;
    const initial = getVideoTranslationConfigFingerprint(config);
    if (service === services.minimax) config.minimaxRegion = 'global';
    else config.mimoRegion = 'sgp';
    const changedRegion = getVideoTranslationConfigFingerprint(config);
    expect(changedRegion).not.toBe(initial);
    if (service === services.minimax) config.minimaxBillingPlan = 'token-plan';
    else config.mimoBillingPlan = 'token-plan';
    expect(getVideoTranslationConfigFingerprint(config)).not.toBe(changedRegion);
  });

  it('空时间轴直接返回，空白 cue 保留原文', async () => {
    await expect(translateVideoSubtitleCues([], async text => text)).resolves.toEqual([]);
    const cues = [{startMs: 0, durationMs: 1, text: 'a'}, {startMs: 1, durationMs: 1, text: '   '}];
    await expect(translateVideoSubtitleCues(cues, async text => `译-${text}`)).resolves.toEqual([
      {...cues[0], text: '译-a'},
      cues[1],
    ]);
  });
  it('拒绝空译文、支持 abort、配置指纹包含动态 providers/thinking', async () => {
    await expect(translateVideoSubtitleCues([{startMs: 0, durationMs: 1, text: 'x'}], async () => '', {})).rejects.toThrow('为空');
    const controller = new AbortController(); controller.abort();
    await expect(translateVideoSubtitleCues([], async x => x, {signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
    expect(normalizeVideoCaptionText('  a\n b ')).toBe('a b');
    expect(revealVideoSubtitleTranslation('你好世界', '你', '你好世界')).toBe('你');
    const one = new Config(); const two = new Config(); two.customOpenAIProviders = [{id: 'custom:x', name: 'x', endpoint: 'https://x', models: ['m']}];
    expect(getVideoTranslationConfigFingerprint(one)).not.toBe(getVideoTranslationConfigFingerprint(two));
  });

  it('非字符串译文与未提供 failure 时使用公开错误回退', async () => {
    await expect(translateVideoSubtitleCues([{startMs: 0, durationMs: 1, text: 'x'}], async () => 1 as unknown as string))
      .rejects.toThrow('为空');
    await expect(translateVideoSubtitleCues([{startMs: 0, durationMs: 1, text: 'x'}], async () => { throw undefined; }))
      .rejects.toThrow('字幕翻译失败');
  });
  it('批译中途 abort 时拒绝且不写回部分结果', async () => {
    const controller = new AbortController();
    const pending = translateVideoSubtitleCues([{startMs: 0, durationMs: 1, text: 'x'}, {startMs: 1, durationMs: 1, text: 'y'}], async () => new Promise<string>(resolve => setTimeout(() => resolve('ok'), 20)), {signal: controller.signal});
    controller.abort();
    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
  });
  it('worker 在取下一项前观察到 abort', async () => {
    const controller = new AbortController();
    await expect(translateVideoSubtitleCues([{startMs: 0, durationMs: 1, text: 'x'}, {startMs: 1, durationMs: 1, text: 'y'}, {startMs: 2, durationMs: 1, text: 'z'}], async () => { controller.abort(); return 'ok'; }, {concurrency: 2, signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
  });
  it('覆盖渐进显示的空值、相等、非前缀和 Unicode 边界', () => {
    expect(revealVideoSubtitleTranslation('', 'a', 'abc')).toBe('');
    expect(revealVideoSubtitleTranslation('译文', '', 'abc')).toBe('译文');
    expect(revealVideoSubtitleTranslation('译文', 'abc', 'abc')).toBe('译文');
    expect(revealVideoSubtitleTranslation('译文', 'x', 'abc')).toBe('译文');
    expect(revealVideoSubtitleTranslation('你好世界', '你', '你好世界')).toBe('你');
  });

  it('配置指纹覆盖各服务端点与可选角色', () => {
    const cases = [
      {service: 'microsoft', mutate: (config: Config) => { config.proxy.microsoft = 'https://proxy.example'; }},
      {service: 'custom', mutate: (config: Config) => { config.custom = 'https://custom.example'; }},
      {service: 'newapi', mutate: (config: Config) => { config.newApiUrl = 'https://newapi.example'; }},
      {service: 'deeplx', mutate: (config: Config) => { config.deeplx = 'https://deeplx.example'; }},
      {service: 'azureOpenai', mutate: (config: Config) => {
        config.azureOpenaiEndpoint = 'https://azure.example';
        config.system_role.azureOpenai = '';
        config.user_role.azureOpenai = '';
      }},
    ];
    for (const entry of cases) {
      const config = new Config();
      config.videoService = entry.service;
      entry.mutate(config);
      expect(getVideoTranslationConfigFingerprint(config)).toContain(entry.service);
    }
  });

  it('有序长字幕时间轴通过二分索引保持 O(log n) 语义、同起点保序、无序回退与长度变更感知', () => {
    const cues = Array.from({length: 200}, (_, i) => ({
      startMs: i * 1000,
      durationMs: 800,
      text: `Line ${i}`,
    }));
    // 重叠同起点与长跨度短句验证二分回扫语义。
    const overlapping = [
      {startMs: 0, durationMs: 5000, text: 'Long span'},
      {startMs: 1000, durationMs: 200, text: 'Short overlap'},
      {startMs: 2000, durationMs: 1000, text: 'Tie first'},
      {startMs: 2000, durationMs: 1000, text: 'Tie second'},
      {startMs: 3000, durationMs: 0, text: 'Zero duration'},
    ];
    expect(findActiveVideoCaptionCue(overlapping, 1100)).toBe(overlapping[1]);
    expect(findActiveVideoCaptionCue(overlapping, 1600)).toBe(overlapping[0]);
    expect(findActiveVideoCaptionCue(overlapping, 2200)).toBe(overlapping[2]);
    expect(findActiveVideoCaptionCue(overlapping, 6000)).toBeNull();

    expect(selectVideoSubtitleCueAtOffset(overlapping, 1100, 0)).toBe(overlapping[1]);
    expect(selectVideoSubtitleCueAtOffset(overlapping, 1500, 0)).toBe(overlapping[0]);
    expect(selectVideoSubtitleCueAtOffset(overlapping, 2200, 0)).toBe(overlapping[2]);
    expect(selectVideoSubtitleCueAtOffset(overlapping, 3000, 0)).toBe(overlapping[0]);
    expect(selectVideoSubtitleCueAtOffset(cues, 150_200, 0)).toBe(cues[150]);

    // 渐进匹配有序活跃区快速命中且每个候选只读取文本一次；单词反查走有序邻近窗口。
    let textReads = 0;
    const tracked = Array.from({length: 100}, (_, i) => ({
      startMs: i * 2000,
      durationMs: 1500,
      get text() { textReads += 1; return `Sentence number ${i} here`; },
    }));
    textReads = 0;
    expect(findProgressiveVideoCaptionCue(tracked, 'Sentence number 50', 100_500)).toBe(tracked[50]);
    expect(textReads).toBe(1);
    textReads = 0;
    expect(findProgressiveVideoCaptionCue(tracked, 'number 50', 100_500)).toBe(tracked[50]);
    // 前缀回退扫描 100 条后，单词反查仅走有序邻近窗口而非二次全量扫描。
    expect(textReads).toBeLessThan(110);

    // YouTube 长轨过期句检测：向外扩散优先命中邻近句，无匹配时仍保持 >32 条数组上的原位文本修改立即生效。
    let staleReads = 0;
    const ytLongTexts = Array.from({length: 100}, (_, i) => `Caption ${i}`);
    const ytLong = Array.from({length: 100}, (_, i) => ({
      startMs: i * 1000,
      durationMs: 900,
      get text() { staleReads += 1; return ytLongTexts[i]!; },
    }));
    // 命中左侧邻近过期句（index 49 在 t=50950 之后）。
    staleReads = 0;
    expect(selectYoutubeCaptionCue(ytLong, 'Caption 49', 50_950)).toEqual({cue: null, stale: true});
    expect(staleReads).toBeLessThanOrEqual(4);
    // 命中右侧邻近句（index 51 在 t=50950 之前）。
    staleReads = 0;
    expect(selectYoutubeCaptionCue(ytLong, 'Caption 51', 50_950)).toEqual({cue: null, stale: true});
    expect(staleReads).toBeLessThanOrEqual(4);
    // 不同语言轨无匹配，随后原位改写某条 cue 文本，下一次查询必须立即可见而非返回陈旧缓存。
    expect(selectYoutubeCaptionCue(ytLong, 'Unrelated track text', 50_950)).toEqual({cue: null, stale: false});
    ytLongTexts[48] = 'Unrelated track text';
    expect(selectYoutubeCaptionCue(ytLong, 'Unrelated track text', 50_960)).toEqual({cue: null, stale: true});

    // 预翻译窗口在有序时间轴上跳过零时长与重叠旧句并正确在 clear 后重算。
    const preWin = new VideoSubtitlePretranslationWindow();
    expect(preWin.select(overlapping, 2200, 5000)).toEqual([overlapping[2]]);
    expect(preWin.select(overlapping, 1600, 5000)).toEqual([overlapping[0], overlapping[2], overlapping[3]]);
    expect(preWin.select(overlapping, 3000, 5000)).toEqual([overlapping[0]]);
    expect(preWin.select(overlapping, 1100, 5000)).toEqual([overlapping[1], overlapping[2], overlapping[3]]);
    // 数组长度变化自动失效旧索引。
    const growing = [{startMs: 0, durationMs: 1000, text: 'A'}];
    expect(findActiveVideoCaptionCue(growing, 1500)).toBeNull();
    growing.push({startMs: 1000, durationMs: 1000, text: 'B'});
    expect(findActiveVideoCaptionCue(growing, 1500)).toBe(growing[1]);
    // 包含非有限时长时回退线性扫描。
    const nonFinite = [{startMs: 0, durationMs: Infinity, text: 'Inf'}];
    expect(findActiveVideoCaptionCue(nonFinite, 100)).toBe(nonFinite[0]);
    // 无序时间轴上 selectYoutubeCaptionCue 走线性路径并覆盖空文本与 stale。
    const unsortedYt = [
      {startMs: 2000, durationMs: 1000, text: 'Second'},
      {startMs: 1000, durationMs: 1000, text: ''},
      {startMs: 1000, durationMs: 1000, text: 'First'},
    ];
    expect(selectYoutubeCaptionCue(unsortedYt, 'First', 1500)).toEqual({cue: unsortedYt[2], stale: false});
    expect(selectYoutubeCaptionCue(unsortedYt, 'First', 2500)).toEqual({cue: null, stale: true});
    expect(selectYoutubeCaptionCue(unsortedYt, 'Other', 2500)).toEqual({cue: null, stale: false});
    // 有序同起点重叠排名消歧。
    const sortedTie = [
      {startMs: 1000, durationMs: 1000, text: 'Hello'},
      {startMs: 1000, durationMs: 1000, text: 'Hello'},
      {startMs: 1000, durationMs: 0, text: 'Hello'},
    ];
    expect(selectYoutubeCaptionCue(sortedTie, 'Hello', 1200)).toEqual({cue: sortedTie[0], stale: false});
    // ±30s 窗口边界：30s 内的过期句仍判定为 stale，超过 30s 的远端同文 cue 不再全量扫描。
    const distantCues = [
      {startMs: 0, durationMs: 1000, text: 'Far past caption'},
      {startMs: 60_000, durationMs: 1000, text: 'Current caption'},
      {startMs: 120_000, durationMs: 1000, text: 'Far future caption'},
    ];
    expect(selectYoutubeCaptionCue(distantCues, 'Far past caption', 60_500)).toEqual({cue: null, stale: false});
    expect(selectYoutubeCaptionCue(distantCues, 'Far future caption', 60_500)).toEqual({cue: null, stale: false});
    expect(selectYoutubeCaptionCue(distantCues, 'Current caption', 90_000)).toEqual({cue: null, stale: true});
    expect(selectYoutubeCaptionCue(distantCues, 'Current caption', 90_001)).toEqual({cue: null, stale: false});
    expect(findProgressiveVideoCaptionCue(distantCues, 'Far past caption', 60_500)).toBeNull();
    expect(findProgressiveVideoCaptionCue(distantCues, 'Current caption', 90_000)).toBe(distantCues[1]);
    expect(findProgressiveVideoCaptionCue(distantCues, 'Current caption', 90_001)).toBeNull();
    // normalizeVideoCaptionText 快慢路径等价。
    expect(normalizeVideoCaptionText('Single spaced text')).toBe('Single spaced text');
    expect(normalizeVideoCaptionText('  Double  spaced\ttext\u3000here  ')).toBe('Double spaced text here');
    preWin.clear();
  });

  it('translateVideoSubtitleCues 支持确定性分块批译、单条尾块、空项/长度不匹配/异常单句回退与取消中止', async () => {
    const cues = ['c1', 'c2', 'c3', 'c4', 'c5'].map((text, index) => ({startMs: index * 1000, durationMs: 800, text}));
    const batches: string[][] = [];
    const scalars: string[] = [];
    const progress: number[] = [];
    const translated = await translateVideoSubtitleCues(
      [...cues, {...cues[0]}],
      async source => { scalars.push(source); return `S:${source}`; },
      {
        batchSize: 2,
        concurrency: 2,
        onProgress: done => progress.push(done),
        translateBatch: async sources => {
          batches.push(sources);
          if (sources[0] === 'c1') return ['B:c1', 123 as unknown as string];
          return ['B:c3', 'B:c4'];
        },
      },
    );
    expect(batches).toEqual([['c1', 'c2'], ['c3', 'c4']]);
    expect(scalars).toEqual(['c2', 'c5']);
    expect(translated.map(c => c.text)).toEqual(['B:c1', 'S:c2', 'B:c3', 'B:c4', 'S:c5', 'B:c1']);
    expect(progress.at(-1)).toBe(5);

    // Mismatch length and non-abort error fall back cleanly to scalar translate
    const fbScalars: string[] = [];
    const fb = await translateVideoSubtitleCues(
      cues.slice(0, 4),
      async source => { fbScalars.push(source); return `FB:${source}`; },
      {
        batchSize: 2,
        translateBatch: async sources => {
          if (sources[0] === 'c1') return ['only-one'];
          throw new Error('batch down');
        },
      },
    );
    expect(fb.map(c => c.text)).toEqual(['FB:c1', 'FB:c2', 'FB:c3', 'FB:c4']);
    expect(fbScalars.sort()).toEqual(['c1', 'c2', 'c3', 'c4']);

    // AbortError propagates immediately without falling back to scalar
    const ac = new AbortController();
    const abortScalar = () => { throw new Error('should not fall back'); };
    await expect(translateVideoSubtitleCues(
      cues.slice(0, 2),
      abortScalar,
      {
        signal: ac.signal,
        translateBatch: async () => {
          ac.abort();
          return ['a', 'b'];
        },
      },
    )).rejects.toMatchObject({name: 'AbortError'});

    const ac2 = new AbortController();
    await expect(translateVideoSubtitleCues(
      cues.slice(0, 2),
      abortScalar,
      {
        signal: ac2.signal,
        translateBatch: async () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        },
      },
    )).rejects.toMatchObject({name: 'AbortError'});

    // Concurrent chunk failure causes sibling batchWorker and fallback loop to bail out cleanly via failed guard.
    let resolveSlowBatch!: (values: string[]) => void;
    const siblingFail = translateVideoSubtitleCues(
      cues.slice(0, 4),
      async () => { throw new Error('first fallback boom'); },
      {
        batchSize: 2,
        concurrency: 2,
        translateBatch: async sources => {
          if (sources[0] === 'c1') return ['   ', '   '];
          return new Promise<string[]>(resolve => { resolveSlowBatch = resolve; });
        },
      },
    );
    await expect(siblingFail).rejects.toThrow('first fallback boom');
    resolveSlowBatch(['late3', 'late4']);
    await Promise.resolve();

    // Sibling abort during first fallback scalar causes fallback loop to exit via failed guard before item 2.
    let resolveC1!: (value: string) => void;
    let rejectSlow4!: (error: unknown) => void;
    const chunkAbort = translateVideoSubtitleCues(
      cues.slice(0, 4),
      async source => {
        if (source === 'c1') return new Promise<string>(resolve => { resolveC1 = resolve; });
        throw new Error('c2 should not run');
      },
      {
        batchSize: 2,
        concurrency: 2,
        translateBatch: async sources => {
          if (sources[0] === 'c1') return ['   ', '   '];
          return new Promise<string[]>((_resolve, reject) => { rejectSlow4 = reject; });
        },
      },
    );
    await Promise.resolve();
    const errAbort = new Error('sibling aborted');
    errAbort.name = 'AbortError';
    rejectSlow4(errAbort);
    await expect(chunkAbort).rejects.toMatchObject({name: 'AbortError'});
    resolveC1('late-c1');
    await Promise.resolve();
  });

  it('清理行首 >> 说话人标记，识别纯非语音标签，保留行内 >> 运算符', () => {
    expect(hasVideoCaptionSpeakerChevron('>> Hello')).toBe(true);
    expect(hasVideoCaptionSpeakerChevron('a >> b')).toBe(false);
    expect(stripVideoCaptionSpeakerChevrons('>>> First speaker\n>> Second')).toBe('First speaker Second');
    expect(stripVideoCaptionSpeakerChevrons('value = a >> 2')).toBe('value = a >> 2');
    expect(stripVideoCaptionSpeakerChevrons('plain text')).toBe('plain text');

    expect(isPureNonSpeechCaption('[Music]')).toBe(true);
    expect(isPureNonSpeechCaption('>> [Applause]')).toBe(true);
    expect(isPureNonSpeechCaption('(Laughter)')).toBe(true);
    expect(isPureNonSpeechCaption('♪ ♪')).toBe(true);
    expect(isPureNonSpeechCaption('♪ - ♪')).toBe(true);
    expect(isPureNonSpeechCaption('[音乐]')).toBe(true);
    expect(isPureNonSpeechCaption('[Music] Hello everyone')).toBe(false);
    expect(isPureNonSpeechCaption('   ')).toBe(false);
    expect(isPureNonSpeechCaption('Normal line')).toBe(false);

    expect(cleanVideoCaptionForTranslation('>> [Music]', true)).toBe('');
    expect(cleanVideoCaptionForTranslation('>> [Music]', false)).toBe('[Music]');
    expect(cleanVideoCaptionForTranslation('>> Hello world', true)).toBe('Hello world');
    expect(cleanVideoCaptionForTranslation('   ', true)).toBe('');
  });

  it('60s/90s AI 预翻译窗口按时长放大 upcoming 上限（上限 48），且指纹覆盖 videoThinkingEffort 与 videoSkipNonSpeechTags', () => {
    const cues = Array.from({length: 60}, (_, i) => ({startMs: i * 2000, durationMs: 2000, text: `Line ${i}`}));
    const win = new VideoSubtitlePretranslationWindow();
    // 60s window -> active (1) + 30 upcoming = 31
    expect(win.select(cues, 0, 60_000, 1)).toHaveLength(31);
    win.clear();
    // 90s window -> active (1) + 45 upcoming = 46
    expect(win.select(cues, 0, 90_000, 1)).toHaveLength(46);

    const cfg = new Config();
    const base = getVideoTranslationConfigFingerprint(cfg);
    cfg.videoThinkingEffort = 'low';
    expect(getVideoTranslationConfigFingerprint(cfg)).not.toBe(base);
    cfg.videoThinkingEffort = 'inherit';
    cfg.videoSkipNonSpeechTags = false;
    expect(getVideoTranslationConfigFingerprint(cfg)).not.toBe(base);

    expect(normalizeVideoPretranslationWindowSeconds(undefined)).toBe(60);
    expect(normalizeVideoPretranslationWindowSeconds('   ')).toBe(60);
    expect(normalizeVideoPretranslationWindowSeconds('45')).toBe(50);
    expect(normalizeVideoPretranslationWindowSeconds(15)).toBe(30);
    expect(normalizeVideoPretranslationWindowSeconds(120)).toBe(90);
    expect(normalizeVideoPretranslationWindowSeconds('invalid')).toBe(60);
  });
});
