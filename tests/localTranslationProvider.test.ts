import {withProviderSnapshot} from './helpers/providerSnapshot';
import {beforeEach, describe, expect, it, vi} from 'vitest';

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

import localTranslation, {
  LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE,
  translateLocalTextBatch,
  translateLocalTranslationBatch,
} from '@/src/providers/translation/local-translation';
import {OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE, type OffscreenClient} from '@/src/platform/offscreen/client';
import {extensionDomClient} from '@/src/platform/offscreen/extensionClient';
import {LOCAL_TRANSLATION_MODEL_IDS} from '@/src/core/config/localTranslation';

const asOffscreenClient = (send: unknown): Pick<OffscreenClient, 'send'> => ({send} as Pick<OffscreenClient, 'send'>);

beforeEach(() => {
  capabilities.extensionDom = true;
  translate.mockReset();
  translate.mockResolvedValue('生活就像一盒巧克力。');
});

describe('local translation provider', () => {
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

  it('batches items over LOCAL_TRANSLATE_BATCH, preserves order, partial errors, cancellations, and legacy fallback', async () => {
    const snapshot = {
      from: 'auto',
      to: 'zh-Hans',
      model: {localTranslation: 'Xenova/m2m100_418M'},
      customModel: {},
    };
    const makeMsg = (origin: string, extra: Record<string, unknown> = {}) =>
      withProviderSnapshot({origin, sourceLanguage: 'en', targetLanguage: 'zh-Hans', ...extra} as any, snapshot);

    expect(await translateLocalTranslationBatch([])).toEqual([]);
    capabilities.extensionDom = false;
    await expect(translateLocalTranslationBatch([makeMsg('Hello')])).rejects.toThrow('不支持本地模型翻译');
    capabilities.extensionDom = true;

    let seq = 0;
    const createRequestId = () => `loc-${++seq}`;
    const send = vi.fn(async (msg: any) => ({
      success: true,
      requestId: msg.requestId,
      results: msg.items.map((item: any, idx: number) => (
        item.text === 'bad'
          ? {success: false, error: 'LOCAL_TRANSLATION_LANGUAGE_UNSUPPORTED'}
          : item.text === 'cancel-item'
            ? {success: false, cancelled: true}
            : item.text === 'empty-res'
              ? {success: false}
              : {success: true, result: `${item.text}-${idx}`}
      )),
    }));
    const preAborted = new AbortController();
    preAborted.abort();
    const midAborted = new AbortController();
    send.mockImplementationOnce(async (msg: any) => {
      midAborted.abort();
      return {
        success: true,
        requestId: msg.requestId,
        results: msg.items.map((item: any) => ({success: true, result: `ok:${item.text}`})),
      };
    });

    const batchOutcomes = await translateLocalTranslationBatch([
      makeMsg('a', {abortSignal: preAborted.signal}),
      makeMsg('b', {abortSignal: midAborted.signal}),
      makeMsg('c', {requestTimeoutMs: 5_000, markupMode: 'inline-markup', priority: 'batch'}),
      makeMsg('bad'),
      makeMsg('cancel-item'),
      makeMsg('empty-res'),
    ], {offscreenClient: asOffscreenClient(send), createRequestId, maxItems: 2});

    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[0]?.[0]).toMatchObject({type: LOCAL_TRANSLATE_BATCH_MESSAGE_TYPE});
    expect(batchOutcomes[0]).toMatchObject({success: false, cancelled: true, error: {name: 'AbortError'}});
    expect(batchOutcomes[1]).toMatchObject({success: false, cancelled: true, error: {name: 'AbortError'}});
    expect(batchOutcomes[2]).toEqual({success: true, result: 'ok:c'});
    expect(batchOutcomes[3]).toMatchObject({success: false, error: {localTranslationErrorKey: 'settings.localTranslation.error.language'}});
    expect(batchOutcomes[4]).toMatchObject({success: false, cancelled: true, error: {name: 'AbortError'}});
    expect(batchOutcomes[5]).toMatchObject({success: false});

    // Legacy undefined fallback (including success, abort, non-Error throw).
    const fallbackAbort = new AbortController();
    translate
      .mockResolvedValueOnce('single-ok')
      .mockRejectedValueOnce(Object.assign(new Error('stopped'), {name: 'AbortError'}))
      .mockRejectedValueOnce('raw-fail');
    const fallbackClient = asOffscreenClient(vi.fn(async () => undefined));
    const fallbackRes = await translateLocalTranslationBatch([
      makeMsg('x'),
      makeMsg('y', {abortSignal: fallbackAbort.signal}),
      makeMsg('z'),
    ], {offscreenClient: fallbackClient, createRequestId});
    expect(fallbackRes[0]).toEqual({success: true, result: 'single-ok'});
    expect(fallbackRes[1]).toMatchObject({success: false, cancelled: true});
    expect(fallbackRes[2]).toMatchObject({success: false});

    // Mismatched requestId, malformed batch response, missing error, and thrown send error.
    await expect(translateLocalTranslationBatch([makeMsg('m')], {
      offscreenClient: asOffscreenClient(vi.fn(async () => ({success: true, requestId: 'wrong', results: []}))),
      createRequestId,
    })).resolves.toEqual([expect.objectContaining({success: false})]);

    const invalidBatch = await translateLocalTranslationBatch([makeMsg('m')], {
      offscreenClient: asOffscreenClient(vi.fn(async (msg: any) => ({success: false, requestId: msg.requestId}))),
      createRequestId,
    });
    expect(invalidBatch[0]).toMatchObject({success: false});

    const throwClient = asOffscreenClient(vi.fn(async () => { throw Object.assign(new Error('aborted'), {name: 'AbortError'}); }));
    const distinctA = new AbortController();
    const distinctB = new AbortController();
    const distinctSignalRes = await translateLocalTranslationBatch([
      makeMsg('p', {abortSignal: distinctA.signal}),
      makeMsg('q', {abortSignal: distinctB.signal}),
    ], {
      offscreenClient: asOffscreenClient(vi.fn(async (msg: any, opts: any) => {
        distinctA.abort();
        expect(opts.signal.aborted).toBe(false);
        distinctB.abort();
        expect(opts.signal.aborted).toBe(true);
        return {success: true, requestId: msg.requestId, results: msg.items.map(() => ({success: true, result: 'ok'}))};
      })),
      createRequestId,
    });
    expect(distinctSignalRes).toHaveLength(2);
    expect((await translateLocalTranslationBatch([makeMsg('r')], {offscreenClient: throwClient, createRequestId}))[0])
      .toMatchObject({success: false, cancelled: true});

    // translateLocalTranslationBatch with one defined and one undefined abortSignal + non-abort send error.
    const partialSignalRes = await translateLocalTranslationBatch([
      makeMsg('s1', {abortSignal: new AbortController().signal}),
      makeMsg('s2'),
    ], {
      offscreenClient: asOffscreenClient(vi.fn(async (_msg: any, opts: any) => {
        expect(opts.signal).toBeUndefined();
        throw new Error('boom');
      })),
      createRequestId,
    });
    expect(partialSignalRes.every((item) => !item.success && !item.cancelled)).toBe(true);

    // Native-batch-compatible wrapper (success with blank preservation + error propagation).
    const nativeSend = vi.fn(async (msg: any) => ({
      success: true,
      requestId: msg.requestId,
      results: msg.items.map((item: any) => ({success: true, result: `tr:${item.text}`})),
    }));
    await expect(translateLocalTextBatch(
      withProviderSnapshot({origin: ['one', '  ', 'two'], sourceLanguage: 'en', targetLanguage: 'zh-Hans'} as any, snapshot),
      {offscreenClient: asOffscreenClient(nativeSend), createRequestId},
    )).resolves.toEqual(['tr:one', '  ', 'tr:two']);
    await expect(translateLocalTextBatch(
      withProviderSnapshot({origin: ['one'], sourceLanguage: 'en', targetLanguage: 'zh-Hans'} as any, snapshot),
      {offscreenClient: asOffscreenClient(vi.fn(async (msg: any) => ({success: true, requestId: msg.requestId, results: [{success: false, error: 'LOCAL_TRANSLATION_TIMEOUT'}]}))), createRequestId},
    )).rejects.toMatchObject({localTranslationErrorKey: 'settings.localTranslation.error.timeout'});

    // Deterministic local errors are marked retryable: false; unsupported browser error too.
    translate.mockRejectedValueOnce(new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED'));
    await expect(localTranslation(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'} as any, {
      from: 'auto', to: 'zh-Hans', model: {localTranslation: 'Xenova/m2m100_418M'}, customModel: {},
    }))).rejects.toMatchObject({localTranslationErrorKey: 'settings.localTranslation.error.notDownloaded', retryable: false});
    translate.mockRejectedValueOnce('LOCAL_TRANSLATION_INVALID_MODEL');
    await expect(localTranslation(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'} as any, {
      from: 'auto', to: 'zh-Hans', model: {localTranslation: 'Xenova/m2m100_418M'}, customModel: {},
    }))).rejects.toMatchObject({retryable: false});
    translate.mockRejectedValueOnce(null);
    await expect(localTranslation(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'} as any, {
      from: 'auto', to: 'zh-Hans', model: {localTranslation: 'Xenova/m2m100_418M'}, customModel: {},
    }))).rejects.not.toHaveProperty('retryable');
    capabilities.extensionDom = false;
    await expect(localTranslation(withProviderSnapshot({origin: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans'} as any, {
      from: 'auto', to: 'zh-Hans', model: {localTranslation: 'Xenova/m2m100_418M'}, customModel: {},
    }))).rejects.toMatchObject({retryable: false});
    capabilities.extensionDom = true;

    // Per-item abort forwards item-level cancel IPC via sendIfPresent and cleans up listeners (swallowing reject).
    const itemAbort = new AbortController();
    const sendIfPresent = vi.fn(async () => { throw new Error('gone'); });
    const cancelClient = {
      send: vi.fn(async (msg: any) => {
        itemAbort.abort();
        return {success: true, requestId: msg.requestId, results: msg.items.map(() => ({success: true, result: 'ok'}))};
      }) as any,
      sendIfPresent,
    };
    await translateLocalTranslationBatch([makeMsg('c1', {abortSignal: itemAbort.signal}), makeMsg('c2')], {
      offscreenClient: cancelClient,
      createRequestId,
    });
    expect(sendIfPresent).toHaveBeenCalledWith({
      type: OFFSCREEN_CANCEL_LOCAL_TRANSLATION_MESSAGE_TYPE,
      requestId: expect.any(String),
    });

    // Default client / requestId path coverage (uses extensionDomClient for Firefox/Safari MV2 compatibility).
    vi.stubGlobal('crypto', {randomUUID: vi.fn(() => 'uuid-default')});
    const spySend = vi.spyOn(extensionDomClient, 'send').mockResolvedValueOnce({
      success: true, requestId: 'uuid-default', results: [{success: true, result: 'ok-default'}],
    });
    try {
      await expect(translateLocalTranslationBatch([makeMsg('default-item')])).resolves.toEqual([{success: true, result: 'ok-default'}]);
      expect(spySend).toHaveBeenCalledOnce();
    } finally {
      spySend.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
