import {describe, expect, it, vi} from 'vitest';
import {buildSemanticLearningTimeline, createSemanticLearningTimeIndex} from '@/src/features/video-subtitle/content/semanticLearningTimeline';
import {buildVideoSentenceTimeline} from '@/src/features/video-subtitle/content/sentenceTimeline';
import {canUseWholeCueSemanticUnit, createSemanticDocument, segmentSemanticDocument} from '@/src/features/video-subtitle/semanticSegmentation';
const cue = (text: string, startMs = 0) => ({text, startMs, durationMs: 1000});
describe('semantic learning uses separate source and playback identities', () => {
  it('preserves ambiguous selection, chooses first shared envelope, and does not pick in gaps', () => {
    const timeline = buildSemanticLearningTimeline([cue('First sentence. Second sentence!'), cue('Third.', 2000)]);
    const index = createSemanticLearningTimeIndex(timeline);
    expect(index.findIndexAtTime(100, -1)).toBe(0); expect(index.findIndexAtTime(100, 1)).toBe(1);
    expect(index.findIndexAtTime(2100, 0)).toBe(2); expect(index.findIndexAtTime(1500, 0)).toBe(-1);
    expect(index.findIndexAtTime(NaN, 0)).toBe(-1); expect(createSemanticLearningTimeIndex([]).findIndexAtTime(0, 0)).toBe(-1);
  });
});
it('keeps legacy presentation in over-budget fallback', () => {
  for (const text of ['  '+ '中'.repeat(2049) + '\t  ', 'x'.repeat(16001) + '\r\n ']) {
    const source = [cue(text)];
    const [legacy] = buildVideoSentenceTimeline(source);
    const result = buildSemanticLearningTimeline(source);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({id: legacy.id, text: legacy.text});
  }
});

it('keeps an unsplit sentence identity across whitespace normalization', () => {
  const a = buildSemanticLearningTimeline([cue('one two.')])[0];
  const b = buildSemanticLearningTimeline([cue('one\ttwo.')])[0];
  expect(b.id).toBe(a.id);
  expect(b.text).toBe(a.text);
  expect(a.id).not.toBe(buildSemanticLearningTimeline([cue('one two.', 1)])[0].id);
});

it.each(['R&D.', 'AT&T.'])('terminates connected-letter abbreviations cleanly at cue boundary without emitting an empty fragment after %s', source => {
  const timeline = buildSemanticLearningTimeline([cue(source + '  '), cue('   Next full sentence.', 800)]);
  expect(timeline.map(unit => unit.text)).toEqual([source, 'Next full sentence.']);
  expect(timeline[0]).toMatchObject({cueIndices: [0], startMs: 0, endMs: 1000, complete: true});
  expect(timeline[1]).toMatchObject({cueIndices: [1], startMs: 800, endMs: 1800, complete: true});
});

it('does not emit an empty fragment when a split unit spans only boundary whitespace in the next cue', () => {
  const first = 'a'.repeat(230);
  const second = 'b'.repeat(180);
  const timeline = buildSemanticLearningTimeline([
    cue(first + '  ', 0),
    cue('   ' + second, 800),
  ]);
  expect(timeline.map(unit => unit.text)).toEqual([first, second]);
  expect(timeline[0]).toMatchObject({cueIndices: [0, 1], startMs: 0, endMs: 1800});
  expect(timeline[1]).toMatchObject({cueIndices: [1], startMs: 800, endMs: 1800});
});

it('formats split sentences across cue boundaries without changing raw semantic offsets', () => {
  const source = [cue('先结束。我们'), cue('喜欢\n日语。', 800)];
  const document = createSemanticDocument(source);
  const sentences = buildSemanticLearningTimeline(source);
  expect(sentences.map(item => item.text)).toEqual(['先结束。', '我们喜欢 日语。']);
  expect(segmentSemanticDocument(document).map(unit => document.text.slice(unit.start, unit.end)))
    .toEqual(['先结束。', '我们\n喜欢\n日语。']);
});

it.each([
  'Sea otters have strong teeth.', ' \tA  sentence!\r\n ', '“Wait!”\t', 'e\u0301 and 👩🏽‍💻 belong here.',
  '中'.repeat(127) + '。',
])('matches the full solver for a short cue with one final mark: %s', text => {
  const source = [{text: 'because we', startMs: 0, durationMs: 25_000}, cue(text, 25_000)];
  const legacy = buildVideoSentenceTimeline(source)[1];
  const solved = segmentSemanticDocument(createSemanticDocument([source[1]]));
  expect(canUseWholeCueSemanticUnit(text)).toBe(true);
  expect(solved).toHaveLength(1);
  expect(solved[0]).toMatchObject({text, start: 0, end: text.length, complete: true});
  const timeline = buildSemanticLearningTimeline(source);
  expect(timeline).toHaveLength(2);
  expect(timeline[1]).toMatchObject({text: legacy.text, id: legacy.id,
    startMs: solved[0].playback!.startMs, endMs: solved[0].playback!.endMs, complete: false});
});

it.each(['First sentence. Second sentence!', 'Dr.', 'No complete sentence', '中'.repeat(128) + '。', 'Wait?!'])
  ('keeps nontrivial cue %s on the full solver', text => {
    expect(canUseWholeCueSemanticUnit(text)).toBe(false);
  });

it('loads the timeline without Intl.Segmenter and preserves the original learning group', async () => {
  vi.resetModules();
  vi.stubGlobal('Intl', Object.assign(Object.create(Intl), {Segmenter: undefined}));
  try {
    const {buildSemanticLearningTimeline: buildWithoutSegmenter} = await import('@/src/features/video-subtitle/content/semanticLearningTimeline');
    const source = [cue('Sea otters'), cue('have strong teeth. They hunt crabs.', 800), cue('Next sentence.', 2000)];
    const legacy = buildVideoSentenceTimeline(source);
    expect(buildWithoutSegmenter(source)).toEqual(legacy.map(group => expect.objectContaining({id: group.id, text: group.text})));
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

it('keeps start uncertainty after a limit split but resets start confirmation after a silence gap', () => {
  const afterLimit = buildSemanticLearningTimeline([cue('word '.repeat(90)), cue('needed more time.', 1000), cue('Next full sentence.', 2500)]);
  expect(afterLimit.find(unit => unit.text === 'needed more time.')!.complete).toBe(false);
  expect(afterLimit.find(unit => unit.text === 'Next full sentence.')!.complete).toBe(true);

  const afterGap = buildSemanticLearningTimeline([cue('title card'), cue('Post silence sentence.', 5000)]);
  expect(afterGap.find(unit => unit.text === 'Post silence sentence.')!.complete).toBe(true);
});
it('uses actual source punctuation rather than a preceding length-limit flag for the next start', () => {
  const timeline = buildSemanticLearningTimeline([cue('word '.repeat(90) + 'finished.'), cue('Next full sentence.', 2000)]);
  expect(timeline.find(unit => unit.text === 'Next full sentence.')!.complete).toBe(true);
});
it('keeps start uncertainty on over-budget whitespace fallback and resolves later punctuation', () => {
  const long = cue(' '.repeat(17000) + 'Ends here.', 1000);
  expect(buildSemanticLearningTimeline([long])[0].complete).toBe(true);
  const timeline = buildSemanticLearningTimeline([cue('word '.repeat(90)), long, cue('Next full sentence.', 2500)]);
  expect(timeline.find(unit => unit.text === 'Ends here.')!.complete).toBe(false);
  expect(timeline.find(unit => unit.text === 'Next full sentence.')!.complete).toBe(true);
});
it('memoizes per-group segmentation safely across progressive appends, validates cue timings, clones cueIndices and evicts beyond cache capacity', () => {
  const first = buildSemanticLearningTimeline([cue('First sentence. Second sentence!', 0)]);
  const appended = buildSemanticLearningTimeline([cue('First sentence. Second sentence!', 0), cue('Third sentence.', 2000)]);
  expect(first[1].nextText).toBe('');
  expect(appended[1].nextText).toBe('Third sentence.');
  expect(appended[0].id).toBe(first[0].id);
  // 修改返回对象的 cueIndices 不应污染缓存中的分组记录。
  appended[0].cueIndices.push(999);
  const reread = buildSemanticLearningTimeline([cue('First sentence. Second sentence!', 0), cue('Third sentence.', 2000)]);
  expect(reread[0].cueIndices).toEqual([0]);
  // 同 group.id 但组内 cue 的原始文本/起始/时长变化时必须失效重算。
  const basePair = buildSemanticLearningTimeline([
    {text: 'First. Second', startMs: 0, durationMs: 1000},
    {text: 'third.', startMs: 1000, durationMs: 1000},
  ]);
  const changedDuration = buildSemanticLearningTimeline([
    {text: 'First. Second', startMs: 0, durationMs: 1200},
    {text: 'third.', startMs: 1000, durationMs: 1000},
  ]);
  const changedStart = buildSemanticLearningTimeline([
    {text: 'First. Second', startMs: 0, durationMs: 1000},
    {text: 'third.', startMs: 800, durationMs: 1200},
  ]);
  const changedRawText = buildSemanticLearningTimeline([
    {text: 'First.  Second', startMs: 0, durationMs: 1000},
    {text: 'third.', startMs: 1000, durationMs: 1000},
  ]);
  expect(changedDuration[0].endMs).toBe(1200);
  expect(changedDuration[0].id).not.toBe(basePair[0].id);
  expect(changedStart[1].startMs).toBe(0);
  expect(changedStart[0].id).not.toBe(basePair[0].id);
  expect(changedRawText[0].id).not.toBe(basePair[0].id);
  const many = Array.from({length: 520}, (_, index) => cue(`Part A ${index}. Part B ${index}!`, index * 2000));
  const result = buildSemanticLearningTimeline(many);
  expect(result).toHaveLength(1040);
});

it('memoizes buildSemanticLearningTimeline and createSemanticLearningTimeIndex via WeakMap without cache poisoning', () => {
  const immutable = [cue('First sentence. Second sentence!', 0), cue('Third.', 2000)];
  const first = buildSemanticLearningTimeline(immutable);
  first[0].cueIndices.push(42);
  const second = buildSemanticLearningTimeline(immutable);
  expect(second).not.toBe(first);
  expect(second[0].cueIndices).toEqual([0]);

  const idxA = createSemanticLearningTimeIndex(second);
  const idxB = createSemanticLearningTimeIndex(second);
  expect(idxB).toBe(idxA);

  const overrides = new Map();
  const withEmptyOverrides = buildSemanticLearningTimeline(immutable, overrides);
  expect(buildSemanticLearningTimeline(immutable, overrides)).toEqual(withEmptyOverrides);
  overrides.set('different-size', {source: '[]', units: []});
  expect(buildSemanticLearningTimeline(immutable, overrides)).toEqual(withEmptyOverrides);

  // 数组原地 push 导致 length 变化时自动失效。
  const mutable = [cue('Alpha sentence.', 0)];
  expect(buildSemanticLearningTimeline(mutable)).toHaveLength(1);
  mutable.push(cue('Beta sentence.', 3000));
  expect(buildSemanticLearningTimeline(mutable)).toHaveLength(2);
});
