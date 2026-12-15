import {resolveLocalTranslationLanguageCode} from '@/src/core/language/localTranslation';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {supportsHunyuanTranslation, supportsOpusTranslation} from '@/src/platform/browser/localTranslationSupport';
import {readFileSync} from 'node:fs';
import {prepareWllamaExtensionModule} from '../scripts/testing/wllama-extension-build';
import * as messages from '@/src/core/i18n/messages/localTranslation';
import {assertLocalTranslationOutput, decodeHunyuanPhrase, hunyuanTranslationPrompt, splitLocalTranslationText} from '@/src/core/translation/localInference';
import {LOCAL_TRANSLATION_MODEL_IDS as ids, localTranslationErrorKey, resolveOpusTranslationRepository} from '@/src/core/config/localTranslation';

describe('local model language routes and bounded generation', () => {
  it('packages the pinned Hunyuan worker without a blob Worker or runtime evaluation', () => {
    const code = readFileSync(new URL('../node_modules/@wllama/wllama/esm/index.js', import.meta.url), 'utf8');
    const result = prepareWllamaExtensionModule(code);
    expect(result.code).not.toContain('createWorker(completeCode)');
    expect(result.code).toContain("new URL('fluent-read-ai/wllama.worker.js', self.location.href)");
    expect(result.code).not.toContain('var Module=typeof Module');
    expect(code.length - result.code.length).toBeGreaterThan(140_000);
    expect(result.source).toContain("self.addEventListener('message', function bootstrap");
    expect(result.source).toContain('function wModuleInit()');
    expect(() => prepareWllamaExtensionModule('const incompatible = true;')).toThrow('Unsupported wllama build');
    for (const catalog of Object.values(messages)) {
      expect(Object.keys(catalog).sort()).toEqual(Object.keys(messages.localTranslationEnglishMessages).sort());
      expect(Object.values(catalog).every((value) => value.trim().length > 0)).toBe(true);
    }
  });
  afterEach(() => vi.unstubAllGlobals());
  it('detects memory64 support without allocating model-sized memory', () => {
    const validate = vi.fn(() => true);
    vi.stubGlobal('WebAssembly', {validate});
    expect(supportsHunyuanTranslation()).toBe(true);
    expect(validate).toHaveBeenCalledWith(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0]));
    validate.mockReturnValue(false);
    expect(supportsHunyuanTranslation()).toBe(false);
    vi.stubGlobal('WebAssembly', undefined);
    expect(supportsHunyuanTranslation()).toBe(false);
    expect(supportsOpusTranslation()).toBe(false);
    vi.stubGlobal('WebAssembly', {Suspending: function () {}, promising: function () {}});
    expect(supportsOpusTranslation()).toBe(true);
    expect(localTranslationErrorKey(new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED'))).toBe('settings.localTranslation.error.notDownloaded');
    expect(localTranslationErrorKey(new Error('LOCAL_TRANSLATION_LANGUAGE_UNSUPPORTED'))).toBe('settings.localTranslation.error.language');
    expect(localTranslationErrorKey(new Error('ONNX_WASM_JSPI_UNSUPPORTED'))).toBe('settings.localTranslation.error.browser');
    expect(localTranslationErrorKey(new Error('LOCAL_TRANSLATION_BROWSER_UNSUPPORTED'))).toBe('settings.localTranslation.error.browser');
    expect(localTranslationErrorKey(new Error('LOCAL_TRANSLATION_REPETITION'))).toBe('settings.localTranslation.error.repetition');
    expect(localTranslationErrorKey(new Error('LOCAL_TRANSLATION_TIMEOUT'))).toBe('settings.localTranslation.error.timeout');
    expect(localTranslationErrorKey(new Error('LOCAL_TRANSLATION_MODEL_REMOVED'))).toBe('settings.localTranslation.error.removed');
    expect(localTranslationErrorKey(null)).toBe('settings.localTranslation.trialError');
  });
  it('resolves both directions to distinct small models and rejects unsupported language pairs', () => {
    expect(resolveOpusTranslationRepository(ids.opusZhEn, 'en', 'zh')).toBe('Xenova/opus-mt-en-zh');
    expect(resolveOpusTranslationRepository(ids.opusZhEn, 'zh', 'en')).toBe('Xenova/opus-mt-zh-en');
    expect(resolveOpusTranslationRepository(ids.opusJaEn, 'ja', 'en')).toBe('Xenova/opus-mt-ja-en');
    expect(resolveOpusTranslationRepository(ids.opusJaEn, 'en', 'ja')).toBe('Xenova/opus-mt-en-jap');
    expect(() => resolveOpusTranslationRepository(ids.opusZhEn, 'ja', 'zh')).toThrow('LANGUAGE_UNSUPPORTED');
    expect(resolveLocalTranslationLanguageCode(ids.hunyuan, 'zh-Hant')).toBe('zh-Hant');
    expect(resolveLocalTranslationLanguageCode(ids.hunyuan, 'ja-JP')).toBe('ja');
    expect(() => resolveLocalTranslationLanguageCode(ids.opusJaEn, 'zh')).toThrow('LANGUAGE_UNSUPPORTED');
  });

  it('splits long paragraphs without losing whitespace or cutting surrogate pairs', () => {
    const text = 'A short sentence.\n\n' + '材料😀'.repeat(500) + ' End.';
    const parts = splitLocalTranslationText(text);
    expect(parts.join('')).toBe(text);
    expect(parts.every((part) => part.length <= 480)).toBe(true);
    expect(parts.every((part) => !/[\uD800-\uDBFF]$/u.test(part))).toBe(true);
    expect(splitLocalTranslationText('x'.repeat(11) + ' ' + 'y'.repeat(11), 20).join('')).toBe('x'.repeat(11) + ' ' + 'y'.repeat(11));
    expect(splitLocalTranslationText('x'.repeat(19) + '😀end', 20)).toEqual(['x'.repeat(19), '😀end']);
    expect(splitLocalTranslationText('')).toEqual([]);
    expect(() => splitLocalTranslationText('😀', 1)).toThrow('LOCAL_TRANSLATION_INVALID_CHUNK_LENGTH');
    expect(() => splitLocalTranslationText('text', NaN)).toThrow(RangeError);
  });

  it('greedily packs consecutive sentences up to maxLength without crossing line or paragraph breaks', () => {
    expect(splitLocalTranslationText('Hello world. How are you? Fine.')).toEqual(['Hello world. How are you? Fine.']);
    expect(splitLocalTranslationText('  Hello.\n\nWorld!  ')).toEqual(['  Hello.\n\n', 'World!  ']);
    expect(splitLocalTranslationText('First. Second.\n\nThird. Fourth.')).toEqual(['First. Second.\n\n', 'Third. Fourth.']);
    expect(splitLocalTranslationText('First. Second.\r\n\r\nThird. Fourth.')).toEqual(['First. Second.\r\n\r\n', 'Third. Fourth.']);
    expect(splitLocalTranslationText('Alpha.\nBeta.')).toEqual(['Alpha.\n', 'Beta.']);
    expect(splitLocalTranslationText('\nWorld.')).toEqual(['\n', 'World.']);
    expect(splitLocalTranslationText('One. Two. Three.', 10)).toEqual(['One. Two. ', 'Three.']);
    expect(splitLocalTranslationText('Hi! ' + 'X'.repeat(25) + '. End.', 20)).toEqual(['Hi! ', 'X'.repeat(20), 'XXXXX. End.']);
  });

  it('uses the translation-specific Hunyuan prompt and preserves the original source literally', () => {
    expect(hunyuanTranslationPrompt('材料 <x>', 'zh', 'en')).toContain('材料 <x>');
    expect(hunyuanTranslationPrompt('测试', 'zh', 'en')).toContain('翻译为英语');
    expect(hunyuanTranslationPrompt('Division', 'auto', 'zh')).toMatch(/^将以下文本翻译为简体中文/u);
    expect(hunyuanTranslationPrompt('OpenAI and ASRock', 'en', 'zh-Hant')).toContain('ASRock 翻译成 ASRock\n将以下文本翻译为繁体中文');
    expect(hunyuanTranslationPrompt('the §0§ operator', 'en', 'zh')).toContain('分隔符');
    expect(hunyuanTranslationPrompt('测试', 'zh', 'ja')).toContain('into Japanese');
    expect(hunyuanTranslationPrompt('print', 'en', 'ja')).toContain('Japanese');
    expect(() => hunyuanTranslationPrompt('print', 'en', 'invalid')).toThrow('LANGUAGE_UNSUPPORTED');
  });

  it('keeps method and receiver roles in DOM order without treating unrelated text as an API description', () => {
    const source = 'The §0§ method of §1§ instances returns the value corresponding to the key.';
    expect(hunyuanTranslationPrompt(source, 'en', 'zh')).toContain('The §0§ method, used with §1§ instances, returns');
    const prose = 'The §0§ method of §1§ proof is described below.';
    expect(hunyuanTranslationPrompt(prose, 'en', 'zh')).toContain(prose);
    expect(decodeHunyuanPhrase('§0§ Methode', ['The', 'method'], 'de')).toBeUndefined();
  });

  it('rejects the repeated output reported by the user while allowing source-owned repetitions', () => {
    expect(() => assertLocalTranslationOutput('而是用旧线与新线' + '冲'.repeat(100), 'The printer flushes the old filament.')).toThrow('REPETITION');
    expect(() => assertLocalTranslationOutput('abc'.repeat(20), 'abc'.repeat(20))).not.toThrow();
    expect(() => assertLocalTranslationOutput('打印机排出残余材料，避免混色。', 'The printer flushes the remaining material to avoid color mixing.')).not.toThrow();
    expect(() => assertLocalTranslationOutput('', 'source')).toThrow('EMPTY');
  });
});
