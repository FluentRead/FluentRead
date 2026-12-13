import {describe, expect, it, vi, afterEach} from 'vitest';
import {SEMANTIC_ALGORITHM_VERSION} from '@/src/features/video-subtitle/semanticBoundaries';
import {Config} from '@/src/core/config/model';
const port = vi.hoisted(() => ({config: undefined as unknown as Config, generate: vi.fn(), factory: vi.fn()}));
vi.mock('@/src/services/config/store', () => ({get config() {return port.config;}, subscribeConfig: () => () => undefined}));
vi.mock('@/src/services/harness/generation', () => ({createHarnessGenerator: port.factory}));
import {createVideoSemanticRuntime} from '@/src/features/video-subtitle/background/semanticRuntime';
const ctx = {sender: {id: 'ext', tab: {id: 1, incognito: false, url: 'https://video.invalid'}, frameId: 0, url: 'https://video.invalid'}};
const input = {type: 'fluentReadSegmentVideoSemantics', algorithmVersion: SEMANTIC_ALGORITHM_VERSION, requestId: 'one', cues: [{text: 'Hi.', startMs: 0, durationMs: 100}]};
afterEach(() => {vi.unstubAllGlobals(); vi.clearAllMocks();});
function setup() {
  port.config = Object.assign(new Config(), {on: true, videoSemanticSegmentationEnabled: true, videoSemanticSegmentationService: 'openai', videoSemanticSegmentationModel: 'fixture'});
  const updated = vi.fn(), removed = vi.fn();
  vi.stubGlobal('browser', {runtime: {id: 'ext'}, extension: {inIncognitoContext: false}, tabs: {onRemoved: {addListener: removed}, onUpdated: {addListener: updated}}});
  port.factory.mockReturnValue(port.generate);
  return {runtime: createVideoSemanticRuntime(), updated, removed};
}
describe('semantic request lifecycle', () => {
  it('proposes sentence ends and the final fragment, not every allowed word break', async () => {
    const {runtime} = setup();
    const request = {...input, cues: [{text: 'We left. It rains', startMs: 0, durationMs: 2000}]};
    port.generate.mockResolvedValue({text: '{"boundaries":["b9","b17"]}'});
    expect(await runtime[0].handle(request, ctx)).toMatchObject({success: true});
    const {messages} = port.generate.mock.calls[0][0];
    expect(JSON.parse(messages[0].content).boundaries).toEqual(['b9', 'b17']);
  });
  it.each(['stop', 'end_turn', 'STOP'])('accepts native completion %s but rejects truncated, tool or oversized output', async finishReason => {
    const {runtime} = setup();
    port.generate.mockResolvedValue({text: '{"boundaries":["b3"]}'});
    expect(await runtime[0].handle(input, ctx)).toMatchObject({success: true});
    const validate = port.factory.mock.calls[0][5].validateStep;
    expect(() => validate({text: 'ok', finishReason, toolCalls: []})).not.toThrow();
    for (const bad of [{text: 'ok', finishReason: 'length', toolCalls: []}, {text: 'x'.repeat(65537), finishReason, toolCalls: []}, {text: '', finishReason, toolCalls: [{}]}]) expect(() => validate(bad)).toThrow();
    expect(port.factory.mock.calls[0][0].token.openai).toBe('');
  });
  it.each(['removed', 'navigation'])('aborts an active request on tab %s, not unrelated updates', async change => {
    const {runtime, updated, removed} = setup(); port.generate.mockImplementation(() => new Promise(() => {}));
    const pending = runtime[0].handle(input, ctx); const signal = port.generate.mock.calls[0][0].signal;
    updated.mock.calls[0][0](1, {status: 'complete'}); expect(signal.aborted).toBe(false);
    if (change === 'removed') removed.mock.calls[0][0](1); else updated.mock.calls[0][0](1, {status: 'loading'});
    expect(signal.aborted).toBe(true); expect(await pending).toMatchObject({success: false});
  });
});
