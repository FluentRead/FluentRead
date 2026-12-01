import {describe, expect, it, vi} from 'vitest';
import {createSemanticDocument} from '@/src/features/video-subtitle/semanticSegmentation';
import {parseSemanticBoundaryResponse, refineSemanticDocument} from '@/src/features/video-subtitle/semanticBoundaries';
import {buildSemanticLearningTimeline, semanticSourceKey} from '@/src/features/video-subtitle/content/semanticLearningTimeline';
import {normalizeConfig} from '@/src/core/config/model';

const cue = (text: string) => ({text, startMs: 100, durationMs: 800});
const source = [cue('one two three four.')];
const document = createSemanticDocument(source);
describe('AI boundaries are suggestions over the existing local candidates', () => {
  it.each([null, [], 'rewritten', {text: 'other'}, {boundaries: null}, {boundaries: []}, {boundaries: ['b8'], text: 'other'},
    {boundaries: ['b8']}, {boundaries: [8]}, {boundaries: ['b999']}, {boundaries: ['b19', 'b8']}, {boundaries: ['b8', 'b8', 'b19']},
    {boundaries: Array(100).fill('b19')}])('rejects malformed, reordered or partial output: %j', response => {
    expect(() => parseSemanticBoundaryResponse(document, response)).toThrow();
  });
  it('uses exact source text and original cue times without contaminating the rule cache or reusing a normalized but changed source', () => {
    const units = refineSemanticDocument(document, {boundaries: ['b8', 'b19']});
    expect(units.map(unit => unit.text)).toEqual(['one two ', 'three four.']);
    expect(units.every(unit => unit.complete && unit.playback.startMs === 100 && unit.playback.endMs === 900)).toBe(true);
    const [local] = buildSemanticLearningTimeline(source);
    const overrides = new Map([[local.playbackGroupId, {source: semanticSourceKey(source), units}]]);
    const refined = buildSemanticLearningTimeline(source, overrides);
    expect(refined.map(item => item.text)).toEqual(['one two', 'three four.']);
    expect(buildSemanticLearningTimeline([cue('one\ttwo three four.')], overrides)).toEqual([local]);
    expect(buildSemanticLearningTimeline(source)).toEqual([local]);
  });
  it('does not treat a required final ID as proof that a trailing fragment is a complete sentence', () => {
    expect(refineSemanticDocument(createSemanticDocument([cue('one two')]), {boundaries: ['b4', 'b7']}).map(unit => unit.complete)).toEqual([true, false]);
    expect(refineSemanticDocument(createSemanticDocument([cue(''), cue('')]), {boundaries: ['b1']})).toEqual([]);
  });
  it('leaves extension-only preferences opaque in a userscript backup and never adds them to script defaults', () => {
    vi.stubEnv('BROWSER', 'userscript');
    try {
      const prefs = {videoSemanticSegmentationEnabled: true, videoSemanticSegmentationService: ' openai ', videoSemanticSegmentationModel: ' model '};
      const defaults = normalizeConfig({});
      for (const key of Object.keys(prefs)) expect(defaults).not.toHaveProperty(key);
      expect(normalizeConfig(prefs)).toMatchObject(prefs);
    } finally {vi.unstubAllEnvs();}
  });
  it('normalizes explicit settings and never opts an upgraded or malformed profile in', () => {
    expect(normalizeConfig({videoSemanticSegmentationEnabled: 'true', videoSemanticSegmentationService: 3})).toMatchObject({videoSemanticSegmentationEnabled: false, videoSemanticSegmentationService: '', videoSemanticSegmentationModel: ''});
    expect(normalizeConfig({videoSemanticSegmentationEnabled: true, videoSemanticSegmentationService: ' openai ', videoSemanticSegmentationModel: ' model '})).toMatchObject({videoSemanticSegmentationEnabled: true, videoSemanticSegmentationService: 'openai', videoSemanticSegmentationModel: 'model'});
  });
});
