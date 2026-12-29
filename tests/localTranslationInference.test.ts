import {resolveLocalTranslationLanguageCode} from '@/src/core/language/localTranslation';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {supportsHunyuanTranslation, supportsOpusTranslation} from '@/src/platform/browser/localTranslationSupport';
import {createHash} from 'node:crypto';
import fs, {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {version as esbuildVersion} from 'esbuild';
import {prepareWllamaExtensionModule, wllamaExtensionWorker} from '../scripts/testing/wllama-extension-build';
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
    expect(result.source).toContain("if (self.name && self.name.startsWith('em-pthread'))");
    expect(result.source).toContain("self.addEventListener('message', function bootstrap");
    expect(result.source).toContain('function wModuleInit()');
    expect(result.source).toContain('var argMainScriptBlob = self.location.href;');
    expect(result.source).not.toContain('RUN_OPTIONS.nbThread > 1');
    expect(result.source).toContain('if (RUN_OPTIONS.compat)');
    expect(result.source).not.toContain('blob:');
    expect(() => prepareWllamaExtensionModule('const incompatible = true;')).toThrow('Unsupported wllama build');
    expect(() => prepareWllamaExtensionModule(code.replace('var argMainScriptBlob = _argMainScriptBlob;', 'var argMainScriptBlob = void 0;'))).toThrow('Unsupported wllama build');
    for (const catalog of Object.values(messages)) {
      expect(Object.keys(catalog).sort()).toEqual(Object.keys(messages.localTranslationEnglishMessages).sort());
      expect(Object.values(catalog).every((value) => value.trim().length > 0)).toBe(true);
    }
  });
  it('caches transformed wllama module and minified worker on disk and recovers from corruption', () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'fr-wllama-cache-'));
    try {
      const code = readFileSync(new URL('../node_modules/@wllama/wllama/esm/index.js', import.meta.url), 'utf8');
      const id = '/repo/node_modules/@wllama/wllama/esm/index.js';
      const emit1 = vi.fn();
      const plugin1 = wllamaExtensionWorker('chrome137', {cacheDir});
      type WllamaTransformFn = (
        this: {emitFile: (file: {type: 'asset'; fileName: string; source: string}) => void},
        source: string,
        moduleId: string,
      ) => {code: string; map: null} | undefined;
      const unwrapTransform = (plugin: ReturnType<typeof wllamaExtensionWorker>): WllamaTransformFn => {
        const hook = plugin.transform;
        const fn = typeof hook === 'function' ? hook : hook?.handler;
        if (typeof fn !== 'function') throw new Error('Expected wllama transform hook function');
        return fn as unknown as WllamaTransformFn;
      };
      const transform1 = unwrapTransform(plugin1);
      expect(transform1.call({emitFile: emit1}, code, '/repo/src/other.js')).toBeUndefined();
      const res1 = transform1.call({emitFile: emit1}, code, id);
      expect(res1?.code).toBeTruthy();
      expect(emit1).toHaveBeenCalledTimes(1);
      const emitted1 = emit1.mock.calls[0]![0] as {fileName: string; source: string};
      expect(emitted1.fileName).toBe('fluent-read-ai/wllama.worker.js');

      const emit2 = vi.fn();
      const plugin2 = wllamaExtensionWorker('chrome137', {cacheDir});
      const transform2 = unwrapTransform(plugin2);
      const res2 = transform2.call({emitFile: emit2}, code, id);
      expect(res2?.code).toBe(res1?.code);
      expect(emit2).toHaveBeenCalledWith(emitted1);

      const workerCacheFile = readdirSync(cacheDir).find((name) => name.endsWith('.worker.js'))!;
      const cacheKey = workerCacheFile.slice(0, -'.worker.js'.length);
      const pluginBytes = readFileSync(new URL('../scripts/testing/wllama-extension-build.ts', import.meta.url));
      const expectedKey = createHash('sha256')
        .update(createHash('sha256').update(code).digest('hex'))
        .update('\0')
        .update(JSON.stringify('chrome137'))
        .update('\0')
        .update(esbuildVersion)
        .update('\0')
        .update(createHash('sha256').update(pluginBytes).digest('hex').slice(0, 16))
        .digest('hex')
        .slice(0, 24);
      expect(cacheKey).toBe(expectedKey);

      writeFileSync(join(cacheDir, workerCacheFile), 'corrupted');
      const emit3 = vi.fn();
      const res3 = transform2.call({emitFile: emit3}, code, id);
      expect(res3?.code).toBe(res1?.code);
      expect(emit3).toHaveBeenCalledWith(emitted1);
      expect(readFileSync(join(cacheDir, workerCacheFile), 'utf8')).toBe(emitted1.source);

      // Missing cache file (ENOENT) rebuilds cleanly and failed rename removes temp file
      const failDir = mkdtempSync(join(tmpdir(), 'fr-wllama-fail-'));
      try {
        const failPlugin = wllamaExtensionWorker('chrome137', {cacheDir: failDir});
        const failTransform = unwrapTransform(failPlugin);
        const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
          throw new Error('simulated rename failure');
        });
        try {
          expect(() => failTransform.call({emitFile: vi.fn()}, code, id)).toThrow(/simulated rename failure/u);
        } finally {
          renameSpy.mockRestore();
        }
        expect(readdirSync(failDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      } finally {
        rmSync(failDir, {recursive: true, force: true});
      }
    } finally {
      rmSync(cacheDir, {recursive: true, force: true});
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
    expect(hunyuanTranslationPrompt('OpenAI and ASRock', 'en', 'zh-Hant')).toMatch(/^将以下文本翻译为繁体中文，注意只需要输出翻译后的结果，不要额外解释：\n\n参考下面的翻译：\nOpenAI 翻译成 OpenAI\nASRock 翻译成 ASRock\n\nOpenAI and ASRock$/u);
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
    expect(decodeHunyuanPhrase('该§0§方法', ['The', 'method'], 'zh')).toEqual(['该', '方法']);
    expect(decodeHunyuanPhrase('§0§方法', ['The', 'method'], 'zh-Hans')).toEqual(['该', '方法']);
    expect(decodeHunyuanPhrase('§0§a§1§b', ['x', 'y'], 'zh')).toBeUndefined();
    expect(decodeHunyuanPhrase('§0§a§0§b', ['x', 'y', 'z'], 'zh')).toBeUndefined();
    expect(decodeHunyuanPhrase('a§1§b§0§c', ['x', 'y', 'z'], 'zh')).toBeUndefined();
    expect(decodeHunyuanPhrase(null, ['x'], 'zh')).toBeUndefined();
    expect(decodeHunyuanPhrase('§0§', ['x', 'y'], 'zh')).toBeUndefined();
  });

  it('rejects the repeated output reported by the user while allowing source-owned repetitions', () => {
    expect(() => assertLocalTranslationOutput('而是用旧线与新线' + '冲'.repeat(100), 'The printer flushes the old filament.')).toThrow('REPETITION');
    expect(() => assertLocalTranslationOutput('abc'.repeat(20), 'abc'.repeat(20))).not.toThrow();
    expect(() => assertLocalTranslationOutput('打印机排出残余材料，避免混色。', 'The printer flushes the remaining material to avoid color mixing.')).not.toThrow();
    expect(() => assertLocalTranslationOutput('', 'source')).toThrow('EMPTY');
  });
});
