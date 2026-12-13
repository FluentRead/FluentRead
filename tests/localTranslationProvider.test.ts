import {withProviderSnapshot} from './helpers/providerSnapshot';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const capabilities = vi.hoisted(() => ({extensionDom: true}));
const translate = vi.hoisted(() => vi.fn());

vi.mock('@/src/platform/browser/capabilities', () => ({browserCapabilities: capabilities}));
vi.mock('@/src/platform/offscreen/localTranslation', () => ({
  localTranslationOffscreenAdapter: {translate},
}));
vi.mock('@/src/services/config/store', () => ({
  config: {
    from: 'auto',
    to: 'zh-Hans',
    model: {localTranslation: 'Xenova/m2m100_418M'},
    customModel: {},
  },
}));

import localTranslation from '@/src/providers/translation/local-translation';
import {LOCAL_TRANSLATION_MODEL_IDS} from '@/src/core/config/localTranslation';
import {LOCAL_COMPANION_PAIRING_STORAGE_KEY, LOCAL_COMPANION_PREFS_STORAGE_KEY} from '@/src/core/config/localCompanion';
import {getLocalCompanion} from '@/src/services/local-companion/runtime';
import {translateLocal} from '@/src/services/local-companion/translation';

afterEach(() => vi.unstubAllGlobals());

beforeEach(() => {
  capabilities.extensionDom = true;
  translate.mockReset();
  translate.mockResolvedValue('生活就像一盒巧克力。');
});

describe('local translation provider', () => {
  it('only sends the selected Hy-MT model to the paired endpoint and falls back as a whole', async () => {
    const model = LOCAL_TRANSLATION_MODEL_IDS.hunyuan3;
    const request = {model, text: 'Syntax', sourceLanguage: 'auto', targetLanguage: 'zh-Hans'};
    const baseUrl = 'http://127.0.0.1:18749';
    const token = 'this-token-is-only-for-the-local-bridge';
    const preferences = {enabled: true, baseUrl, routing: {llm: true}};
    const storage = {[LOCAL_COMPANION_PREFS_STORAGE_KEY]: preferences, [LOCAL_COMPANION_PAIRING_STORAGE_KEY]: token};
    vi.stubGlobal('browser', {storage: {local: {get: async () => storage}}});
    const llm = {endpoint: '/v1/fluentread/chat', protocol: 'openai-chat-completions', model: 'different-model'};
    const manifest = {
      protocol: 'fluentread-open-capability', version: '1.1',
      service: {id: 'test', name: 'local', version: '1'},
      auth: {required: true, type: 'bearer', pairEndpoint: '/v1/fluentread/pair'},
      capabilities: {llm},
    };
    const chat = vi.fn<() => Promise<Response>>();
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url === `${baseUrl}/.well-known/fluentread-capabilities.json`) return Response.json(manifest);
      expect(url).toBe(baseUrl + llm.endpoint);
      expect(init.headers).toMatchObject({Authorization: `Bearer ${token}`});
      return chat();
    });
    vi.stubGlobal('fetch', fetch);
    const router = getLocalCompanion().router;
    const browserResult = '生活就像一盒巧克力。';
    await expect(translateLocal(request)).resolves.toBe(browserResult);
    llm.model = model;
    llm.protocol = 'other';
    await router.testConnection();
    await expect(translateLocal(request)).resolves.toBe(browserResult);
    expect(chat).not.toHaveBeenCalled();

    llm.protocol = 'openai-chat-completions';
    await router.testConnection();
    await expect(translateLocal({...request, sourceLanguage: 'zh'})).resolves.toBe('Syntax');
    await expect(translateLocal({...request, targetLanguage: 'xx'})).rejects.toThrow('LANGUAGE_UNSUPPORTED');
    await expect(translateLocal({...request, format: 'inline-markup'})).resolves.toBe(browserResult);
    expect(chat).not.toHaveBeenCalled();

    const success = () => Response.json({choices: [{finish_reason: 'stop', message: {content: ' 语法 '}}]});
    chat.mockResolvedValueOnce(success());
    const context = 'This surrounding paragraph only tells the detector what language to expect.';
    const text = '\n Syntax\n\nSyntax ';
    await expect(localTranslation(withProviderSnapshot({
      origin: text, sourceLanguage: 'auto', sourceLanguageDetectionText: context, targetLanguage: 'zh-Hans', markupMode: 'plain', priority: 'interactive',
    } as any, {from: 'auto', to: 'zh-Hans', model: {localTranslation: model}, customModel: {}})))
      .resolves.toBe('\n 语法\n\n语法 ');
    expect(chat).toHaveBeenCalledOnce();
    const body = JSON.parse(String(fetch.mock.calls.at(-1)![1].body));
    expect(body).toMatchObject({model, stream: false, messages: [{role: 'user', content: expect.stringContaining('Syntax')}]});
    expect(JSON.stringify(body)).not.toContain(context);

    translate.mockClear();
    const controller = new AbortController();
    chat.mockImplementationOnce(async () => {controller.abort(); throw new Error('transport closed');});
    await expect(translateLocal(request, {signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
    expect(translate).not.toHaveBeenCalled();
    expect((await router.getStatusSnapshot()).state).toBe('ready');

    for (const invalid of [null, {}, {choices: [{finish_reason: 'length', message: {content: '部分'}}]},
      {choices: [{finish_reason: 'stop', message: {content: 42}}]},
      {choices: [{finish_reason: 'stop', message: {content: '重复'.repeat(40)}}]}]) {
      await router.testConnection();
      chat.mockResolvedValueOnce(success()).mockResolvedValueOnce(Response.json(invalid));
      const multi = {...request, text: 'Syntax\nExamples'};
      await expect(translateLocal(multi)).resolves.toBe(browserResult);
      expect(translate).toHaveBeenLastCalledWith(multi, expect.objectContaining({signal: expect.any(AbortSignal)}));
      expect((await router.getStatusSnapshot()).state).toBe('fallback-browser');
    }
    const before = chat.mock.calls.length;
    await expect(translateLocal(request)).resolves.toBe(browserResult);
    expect(chat).toHaveBeenCalledTimes(before);
  });

  it('retains a stable reason while showing localized model errors', async () => {
    translate.mockRejectedValueOnce(new Error('LOCAL_TRANSLATION_LANGUAGE_UNSUPPORTED'));
    await expect(localTranslation(withProviderSnapshot({origin:'Quality',sourceLanguage:'auto',targetLanguage:'zh-Hans'} as any, {
    from: 'auto',
    to: 'zh-Hans',
    model: {localTranslation: 'Xenova/m2m100_418M'},
    customModel: {},
  })))
      .rejects.toMatchObject({localTranslationErrorKey:'settings.localTranslation.error.language'});
    translate.mockRejectedValueOnce(Object.assign(new Error('cancelled'),{name:'AbortError'}));
    await expect(localTranslation(withProviderSnapshot({origin:'Hello',sourceLanguage:'en',targetLanguage:'zh-Hans'} as any, {
    from: 'auto',
    to: 'zh-Hans',
    model: {localTranslation: 'Xenova/m2m100_418M'},
    customModel: {},
  })))
      .rejects.toMatchObject({name:'AbortError',message:'cancelled'});
  });

  it('keeps the translation request local and forwards model, language and budget', async () => {
    const controller = new AbortController();
    await expect(localTranslation(withProviderSnapshot({
      origin: 'Life is like a box of chocolate.',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      abortSignal: controller.signal,
      requestTimeoutMs: 12_000,
    } as any, {
    from: 'auto',
    to: 'zh-Hans',
    model: {localTranslation: 'Xenova/m2m100_418M'},
    customModel: {},
  }))).resolves.toBe('生活就像一盒巧克力。');
    expect(translate).toHaveBeenCalledWith({
      model: LOCAL_TRANSLATION_MODEL_IDS.m2m100,
      text: 'Life is like a box of chocolate.',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
    }, {signal: controller.signal, timeoutMs: 12_000});
  });

  it('rejects safely when extension-owned Offscreen is unavailable', async () => {
    capabilities.extensionDom = false;
    await expect(localTranslation(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'} as any, {
    from: 'auto',
    to: 'zh-Hans',
    model: {localTranslation: 'Xenova/m2m100_418M'},
    customModel: {},
  })))
      .rejects.toThrow('不支持本地模型翻译');
    expect(translate).not.toHaveBeenCalled();
  });

  it.each(['auto', 'en'])('forwards detection context only for %s without changing input', async (sourceLanguage) => {
    await localTranslation(withProviderSnapshot({origin: 'Reduce Waste during Filament Change', sourceLanguage,
      sourceLanguageDetectionText: 'When switching between different filaments, the printer flushes the remaining material.',
      targetLanguage: 'zh-Hans'} as any, {
    from: 'auto',
    to: 'zh-Hans',
    model: {localTranslation: 'Xenova/m2m100_418M'},
    customModel: {},
  }));
    const request = translate.mock.calls[0][0];
    expect(request.text).toBe('Reduce Waste during Filament Change');
    if (sourceLanguage === 'auto') expect(request.sourceLanguageDetectionText).toContain('When switching');
    else expect(request).not.toHaveProperty('sourceLanguageDetectionText');
  });
});
