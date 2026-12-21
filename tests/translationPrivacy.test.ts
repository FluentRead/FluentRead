import {describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';
import type {PrivacyActivityInput} from '@/src/core/privacy/activity';
import {MAX_PRIVACY_TEXT_LENGTH, normalizePrivacyPolicy} from '@/src/core/privacy/policy';
import {preparePrivacyRequest} from '@/src/services/translation/privacyProtection';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {allowPrivacyImageInput, attachTranslationGlossaryContext, attachTranslationImageInput, attachTranslationSnapshotBase, createTranslationProviderConfigSnapshot, getTranslationImageInput, isPrivacyImageInputAllowed, requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {prepareGlossaryRequest} from '@/src/services/translation/glossaryProtection';
import {commonMsgTemplate} from '@/src/services/translation/templates';
import {serializeTranslationSlots, parseTranslationSlots} from '@/src/core/translation/slotProtocol';
import type {TranslationProviderRequest} from '@/src/services/translation/types';

function current() {
  const config = new Config(); config.service = 'google'; config.from = 'en'; config.to = 'zh-Hans';
  config.privacyProtection = normalizePrivacyPolicy({enabled: true});
  return config;
}
const translated = (text: string) => text.replaceAll('Contact', '请联系').replaceAll('Hello', '你好').replaceAll('Name', '姓名');
function setup(
  config = current(),
  implementation?: (request: TranslationProviderRequest) => unknown,
  activity?: {
    capturePrivacyActivityGeneration?: () => number;
    recordPrivacyActivity?: (event: PrivacyActivityInput, generation: number) => void;
    logger?: Pick<Console, 'warn'>;
  },
) {
  const provider = vi.fn(async (request: TranslationProviderRequest) => implementation ? implementation(request)
    : Array.isArray(request.origin) ? request.origin.map(translated) : translated(request.origin));
  const cache = {get: vi.fn(async () => null), set: vi.fn(async () => true), clear: vi.fn(async () => {}), cleanup: vi.fn(async () => {})};
  const broker = createTranslationBroker({ready: Promise.resolve(), getConfig: () => config,
    providers: {google: provider, openai: provider}, cache,
    serviceTypes: {machine: new Set(['google']), isAI: service => service === 'openai', isAiSdk: () => false, isUseAIContext: service => service === 'openai'},
    endpointResolver: {resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://translation.invalid/v1'}), aiSdkTransportProfile: 'test'},
    promptBuilder: {buildPageSummaryPrompt: text => `Summarize ${text}`, buildPageSummarySystemPrompt: () => 'Summarize'},
    getMissingCredentialMessage: () => null,
    getTranslationLanguages: override => ({sourceLanguage: override?.sourceLanguage ?? config.from, targetLanguage: override?.targetLanguage ?? config.to}),
    resolveConfiguredModel: (selected, custom) => custom || selected || '', buildTranslationCacheKey: identity => JSON.stringify(identity),
    ...activity,
  });
  return {broker, provider, cache, config};
}

describe('privacy provider adapter', () => {
  it('keeps privacy and glossary placeholders together in the actual AI payload and restores only locally', () => {
    const config = current(); config.service = 'openai'; config.glossaryEnabled = true;
    config.glossaryLibraries = [{id: 'fixture', name: 'Fixture', enabled: true, sourceLanguage: '', targetLanguage: 'zh-hans', domains: [],
      entries: [{id: 'agent', source: 'agent', target: 'term-target@example.test', caseSensitive: false}]}];
    const snapshot = {...createTranslationProviderConfigSnapshot(config),
      glossaryTerms: [{source: 'agent', target: 'term-target@example.test'}],
      glossaryMatchContext: {context: 'page' as const, sourceLanguage: 'en', targetLanguage: 'zh-hans', glossaryIds: ['fixture']}};
    const privacy = preparePrivacyRequest({origin: 'Contact demo@example.test about agent'}, snapshot);
    try {
      const glossary = prepareGlossaryRequest(privacy.message, privacy.config);
      const selected = requireTranslationProviderConfig(glossary.message);
      const payload = commonMsgTemplate({origin: glossary.message.origin as string, current: selected, serviceOverride: 'openai'});
      expect(payload).toContain('Preserve every __FRP_ privacy placeholder');
      expect(payload).not.toContain('demo@example.test'); expect(payload).not.toContain('term-target@example.test');
      expect(selected.glossaryProtectedTokens?.some(token => token.startsWith('__FRP_'))).toBe(true);
      expect(selected.glossaryProtectedTokens?.some(token => token.startsWith('__FRTERM_'))).toBe(true);
      expect(privacy.restore(glossary.restore(glossary.message.origin))).toBe('Contact demo@example.test about term-target@example.test');
    } finally {privacy.dispose();}
  });
  it('has an identity path when disabled and refuses original images when enabled', () => {
    const config = new Config(), message = {origin: 'Contact demo@example.test'};
    const off = preparePrivacyRequest(message, createTranslationProviderConfigSnapshot(config));
    expect(off.message).toBe(message); expect(off.restore('output')).toBe('output'); off.dispose();
    config.privacyProtection.enabled = true;
    expect(() => preparePrivacyRequest(attachTranslationImageInput({...message}, 'data:image/png;base64,AAAA'), createTranslationProviderConfigSnapshot(config)))
      .toThrowError(expect.objectContaining({code: 'PRIVACY_IMAGE_BLOCKED'}));

    // 显式授予图片隐私豁免的请求不被 PRIVACY_IMAGE_BLOCKED 阻止，同时保留图片输入并继续脱敏文本字段
    expect(isPrivacyImageInputAllowed(null)).toBe(false);
    expect(isPrivacyImageInputAllowed(message)).toBe(false);
    const exempted = allowPrivacyImageInput(attachTranslationImageInput({...message}, 'data:image/png;base64,AAAA'));
    expect(isPrivacyImageInputAllowed(exempted)).toBe(true);
    expect(JSON.stringify(exempted)).not.toContain('allow-privacy-image');
    const exemptedPacket = preparePrivacyRequest(exempted, createTranslationProviderConfigSnapshot(config));
    try {
      expect(getTranslationImageInput(exemptedPacket.message)).toBe('data:image/png;base64,AAAA');
      expect(isPrivacyImageInputAllowed(exemptedPacket.message)).toBe(true);
      expect(exemptedPacket.message.origin).not.toContain('demo@example.test');
    } finally {exemptedPacket.dispose();}
  });
  it('protects all text fields, custom prompts and bodies while preserving transport credentials', () => {
    const config = current();
    config.privacyProtectionSecretTerms = ['Private Example'];
    config.system_role.google = 'Contact system@example.test'; config.user_role.google = 'Contact user@example.test {{text}}';
    config.customBody.google = '{"note":"Private Example"}'; config.token.google = 'transport-credential';
    const message = {origin: 'Contact demo@example.test', context: 'Private Example', pageContext: 'page@example.test',
      discourseContext: 'discourse@example.test', subtitleContext: 'subtitle@example.test', sourceLanguageDetectionText: 'sample@example.test'};
    const packet = preparePrivacyRequest(message, createTranslationProviderConfigSnapshot(config));
    const wire = JSON.stringify({...packet.message, system: packet.config.system_role, user: packet.config.user_role, body: packet.config.customBody});
    expect(wire).not.toContain('@'); expect(wire).not.toContain('Private Example');
    expect(packet.config.privacyProtectionSecretTerms).toEqual([]); expect(packet.config.token.google).toBe('transport-credential');
    expect(packet.restore(translated(packet.message.origin as string))).toBe('请联系 demo@example.test');
    expect(message.origin).toBe('Contact demo@example.test'); expect(config.system_role.google).toContain('@');
    packet.dispose(); expect(() => packet.restore('late result')).toThrow();
  });
  it('checks array and structured text slots independently, rejecting cross-slot substitution', () => {
    const config = createTranslationProviderConfigSnapshot(current());
    const texts = ['Contact one@example.test', 'Contact two@example.test'];
    const array = preparePrivacyRequest({origin: texts}, config);
    const masked = array.message.origin as string[];
    expect(array.restore(masked.map(translated))).toEqual(texts.map(translated));
    expect(() => array.restore([...masked].reverse())).toThrow();
    expect(() => array.restore([masked[0]])).toThrow(); array.dispose();
    const slots = serializeTranslationSlots(texts, 'privacy-test');
    const structured = preparePrivacyRequest({origin: slots.payload}, config);
    const outputs = parseTranslationSlots(slots, structured.message.origin as string)!;
    expect(structured.restore(serializeTranslationSlots(outputs.map(translated), 'privacy-test').payload)).toBe(serializeTranslationSlots(texts.map(translated), 'privacy-test').payload);
    expect(() => structured.restore(serializeTranslationSlots([...outputs].reverse(), 'privacy-test').payload)).toThrow();
    expect(() => structured.restore('broken slots')).toThrow(); expect(() => structured.restore(null)).toThrow(); structured.dispose();
  });
  it('decodes custom JSON bodies before scanning and masks entire labelled secrets', () => {
    const config = current();
    config.customBody.google = '{"note":"demo\\u0040example.test","password":"fake \\"quoted\\" value","otp":246810,"temperature":0}';
    const packet = preparePrivacyRequest({origin: 'Hello'}, createTranslationProviderConfigSnapshot(config));
    const body = JSON.parse(packet.config.customBody.google);
    expect(body.note).not.toContain('@'); expect(body.password).not.toContain('fake'); expect(body.password).not.toContain('value');
    expect(body.otp).toMatch(/^__FRP_/u); expect(body.temperature).toBe(0); packet.dispose();
  });
  it('handles empty templates and malformed custom JSON without bypassing detection', () => {
    const config = current(); config.system_role.google = ''; config.user_role.google = '';
    config.customBody.google = 'not-json demo@example.test'; config.customBody.empty = '';
    const snapshot = {...createTranslationProviderConfigSnapshot(config), glossaryProtectedTokens: ['__FRTERM_SAMPLE__']};
    const packet = preparePrivacyRequest({origin: 'Hello'}, snapshot);
    expect(packet.config.customBody.google).not.toContain('@'); expect(packet.config.customBody).not.toHaveProperty('empty');
    expect(packet.config.system_role.google).toBe(''); expect(packet.config.glossaryProtectedTokens).toContain('__FRTERM_SAMPLE__');
    packet.dispose();
  });
  it('allows summaries to omit sensitive values but never to borrow context values', () => {
    const packet = preparePrivacyRequest({origin: 'Contact demo@example.test', summaryPrompt: 'Summarize demo@example.test', summarySystemPrompt: 'summary@example.test'} as TranslationProviderRequest<string>,
      createTranslationProviderConfigSnapshot(current()));
    expect(packet.restore('普通摘要')).toBe('普通摘要');
    expect(JSON.stringify(packet.message)).not.toContain('@');
    packet.dispose();
  });
  it('freezes policy and sensitive phrases before asynchronous work', () => {
    const config = current(); config.privacyProtectionSecretTerms = ['Private Example'];
    const snapshot = createTranslationProviderConfigSnapshot(config);
    config.privacyProtection.enabled = false; config.privacyProtection.categories.length = 0; config.privacyProtectionSecretTerms.length = 0;
    expect(snapshot.privacyProtection?.enabled).toBe(true); expect(snapshot.privacyProtection?.categories).toContain('email');
    expect(snapshot.privacyProtectionSecretTerms).toEqual(['Private Example']);
  });
});

describe('translation broker privacy enforcement', () => {
  it('never transmits raw detected text, restores locally and skips persistent cache', async () => {
    const {broker, provider, cache} = setup();
    const request = {origin: 'Contact demo@example.test'};
    expect(await broker.translateWithCache(request)).toBe('请联系 demo@example.test');
    expect(await broker.translateWithCache(request)).toBe('请联系 demo@example.test');
    expect(provider).toHaveBeenCalledTimes(2);
    for (const [call] of provider.mock.calls) expect(JSON.stringify(call)).not.toContain('demo@example.test');
    expect(cache.get).not.toHaveBeenCalled(); expect(cache.set).not.toHaveBeenCalled();
  });
  it('blocks sensitive requests and image requests before provider invocation', async () => {
    const {broker, provider, config} = setup(); config.privacyProtection.mode = 'block';
    await expect(broker.translateWithCache({origin: 'Contact demo@example.test'})).rejects.toMatchObject({code: 'PRIVACY_CONTENT_BLOCKED', retryable: false});
    await expect(broker.translateWithCache(attachTranslationImageInput({origin: 'Hello'}, 'data:image/png;base64,AAAA'))).rejects.toMatchObject({code: 'PRIVACY_IMAGE_BLOCKED'});
    expect(provider).not.toHaveBeenCalled();
  });
  it('allows explicitly exempted image requests under mask/block privacy modes while keeping unexempted images blocked', async () => {
    for (const mode of ['mask', 'block'] as const) {
      const events: PrivacyActivityInput[] = [];
      const config = current();
      config.service = 'openai';
      config.model.openai = 'gpt-4o';
      config.privacyProtection = normalizePrivacyPolicy({enabled: true, mode});
      const {broker, provider} = setup(config, request => {
        expect(getTranslationImageInput(request)).toBe('data:image/png;base64,AAAA');
        expect(isPrivacyImageInputAllowed(request)).toBe(true);
        return 'Transcribed text';
      }, {recordPrivacyActivity: event => events.push(event)});

      const exempted = allowPrivacyImageInput(attachTranslationImageInput({
        origin: 'Transcribe the cropped image.',
        serviceOverride: 'openai',
        modelOverride: 'gpt-4o',
      }, 'data:image/png;base64,AAAA'));
      await expect(broker.translateWithCache(exempted)).resolves.toBe('Transcribed text');
      expect(provider).toHaveBeenCalledTimes(1);
      expect(events).toEqual([]);

      await expect(broker.translateWithCache(attachTranslationImageInput({
        origin: 'Transcribe the cropped image.',
        serviceOverride: 'openai',
        modelOverride: 'gpt-4o',
      }, 'data:image/png;base64,AAAA'))).rejects.toMatchObject({code: 'PRIVACY_IMAGE_BLOCKED'});
      expect(events.at(-1)?.action).toBe('image-blocked');
    }

    // 隐私关闭时普通未豁免图片请求正常透传且不附带豁免标记
    const offConfig = new Config();
    offConfig.service = 'openai';
    offConfig.model.openai = 'gpt-4o';
    const {broker: offBroker, provider: offProvider} = setup(offConfig, request => {
      expect(getTranslationImageInput(request)).toBe('data:image/png;base64,AAAA');
      expect(isPrivacyImageInputAllowed(request)).toBe(false);
      return 'Plain vision result';
    });
    await expect(offBroker.translateWithCache(attachTranslationImageInput({
      origin: 'Read image',
      serviceOverride: 'openai',
      modelOverride: 'gpt-4o',
    }, 'data:image/png;base64,AAAA'))).resolves.toBe('Plain vision result');
    expect(offProvider).toHaveBeenCalledTimes(1);
  });
  it('preflights block mode before any summary and ignores unused service templates', async () => {
    const config = current(); config.service = 'openai'; config.enableAIContext = true; config.privacyProtection.mode = 'block';
    config.system_role.google = 'Unused demo@example.test';
    const {broker, provider} = setup(config);
    await expect(broker.translateWithCache({origin: 'Contact demo@example.test', pageContext: 'Ordinary background. '.repeat(50)})).rejects.toMatchObject({code: 'PRIVACY_CONTENT_BLOCKED'});
    expect(provider).not.toHaveBeenCalled();
    expect(await broker.translateWithCache({origin: 'Hello'})).toBe('你好');
  });
  it('does not retry a damaged privacy marker or cache the result', async () => {
    const {broker, provider, cache} = setup(current(), () => '请联系');
    await expect(broker.translateWithCache({origin: 'Contact demo@example.test'})).rejects.toMatchObject({code: 'PRIVACY_RESTORE_FAILED', retryable: false});
    expect(provider).toHaveBeenCalledTimes(1); expect(cache.set).not.toHaveBeenCalled();
  });
  it('covers native batches, preserves duplicate positions and rejects mixed-up rows', async () => {
    const {broker, provider} = setup();
    const input = ['Contact one@example.test', 'Contact two@example.test', 'Contact one@example.test'];
    expect(await broker.translateWithCache({origin: input})).toEqual(input.map(translated));
    expect(provider).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(provider.mock.calls[0][0])).not.toContain('@');
    const swapped = setup(current(), message => (message.origin as string[]).map(translated).reverse());
    await expect(swapped.broker.translateWithCache({origin: input.slice(0, 2)})).rejects.toMatchObject({code: 'PRIVACY_RESTORE_FAILED'});
  });
  it('also sanitizes the separate page-summary request and a fallback retry', async () => {
    const config = current(); config.service = 'openai'; config.enableAIContext = true;
    const calls: TranslationProviderRequest[] = [];
    const {broker, cache} = setup(config, request => {
      calls.push(request);
      return request.summaryPrompt ? '普通背景摘要' : translated(request.origin as string);
    });
    expect(await broker.translateWithCache({origin: 'Contact demo@example.test', pageContext: 'page@example.test. ' + 'Background material. '.repeat(30)})).toBe('请联系 demo@example.test');
    expect(calls.some(call => call.summaryPrompt)).toBe(true);
    for (const call of calls) expect(JSON.stringify(call)).not.toContain('@');
    expect(cache.get).not.toHaveBeenCalled(); expect(cache.set).not.toHaveBeenCalled();
  });
  it.each(['borrowed', 'damaged'] as const)('stops after a %s summary marker without sending the body, and allows a later clean retry', async mode => {
    const config = current(); config.service = 'openai'; config.enableAIContext = true;
    const request = {origin: 'Contact demo@example.test', pageContext: 'page@example.test. ' + 'Background material. '.repeat(30)};
    const original = JSON.stringify(request);
    const {broker, provider, cache} = setup(config, outbound => {
      expect(outbound.summaryPrompt).toBeTruthy();
      const marker = outbound.summaryPrompt!.match(/__FRP_[A-P]{24}_[A-Z0-9]+__/u)![0];
      return mode === 'borrowed' ? marker : marker.toLowerCase();
    });
    await expect(broker.translateWithCache(request)).rejects.toMatchObject({code: 'PRIVACY_RESTORE_FAILED', retryable: false});
    expect(provider).toHaveBeenCalledTimes(1);
    provider.mockImplementation(async outbound => outbound.summaryPrompt ? '普通背景摘要' : translated(outbound.origin as string));
    expect(await broker.translateWithCache(request)).toBe('请联系 demo@example.test');
    expect(provider).toHaveBeenCalledTimes(3);
    expect(provider.mock.calls.filter(([outbound]) => !outbound.summaryPrompt)).toHaveLength(1);
    for (const [outbound] of provider.mock.calls) expect(JSON.stringify(outbound)).not.toContain('@');
    expect(cache.get).not.toHaveBeenCalled(); expect(cache.set).not.toHaveBeenCalled();
    expect(JSON.stringify(request)).toBe(original);
  });
  it('isolates pending requests when the protection policy changes', async () => {
    const config = current(); config.useCache = false;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => {release = resolve;});
    const {broker, provider} = setup(config, async request => {await barrier; return translated(request.origin as string);});
    const first = broker.translateWithCache({origin: 'Contact demo@example.test'});
    await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1));
    config.privacyProtection = {...config.privacyProtection, enabled: false};
    const second = broker.translateWithCache({origin: 'Contact demo@example.test'});
    await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(2));
    release(); expect(await first).toBe('请联系 demo@example.test'); expect(await second).toBe('请联系 demo@example.test');
    expect(provider.mock.calls[0][0].origin).not.toContain('@'); expect(provider.mock.calls[1][0].origin).toContain('@');
  });
  it('emits irreversible masked activity records for masked, blocked, image-blocked, restore-failed, capacity-exceeded, and skips private tabs', async () => {
    const events: Array<{event: PrivacyActivityInput; generation: number}> = [];
    const recordPrivacyActivity = vi.fn((event: PrivacyActivityInput, generation: number) => {events.push({event, generation});});
    const config = current();
    const {broker} = setup(config, undefined, {capturePrivacyActivityGeneration: () => 7, recordPrivacyActivity});

    // 普通文本不产生脱敏记录
    await broker.translateWithCache({origin: 'Hello'});
    expect(events).toHaveLength(0);

    // 命中脱敏并成功还原
    await broker.translateWithCache({origin: 'Contact demo@example.test 13800138000'});
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      generation: 7,
      event: {
        action: 'masked',
        serviceId: 'google',
        hitCount: 2,
        categoryCounts: {email: 1, phone: 1},
        samples: [
          {category: 'email', masked: 'd***@e***.test'},
          {category: 'phone', masked: '138****00'},
        ],
      },
    });
    expect(JSON.stringify(events[0])).not.toContain('demo@example.test');
    expect(JSON.stringify(events[0])).not.toContain('13800138000');

    // 无痕标签页不记录活动
    await broker.translateWithCache(attachTranslationGlossaryContext({origin: 'Contact demo@example.test'}, {privateContext: true}));
    expect(events).toHaveLength(1);

    // 检测后拦截
    config.privacyProtection = normalizePrivacyPolicy({enabled: true, mode: 'block'});
    await expect(broker.translateWithCache({origin: 'Contact demo@example.test'})).rejects.toMatchObject({code: 'PRIVACY_CONTENT_BLOCKED'});
    expect(events.at(-1)?.event).toMatchObject({
      action: 'blocked',
      serviceId: 'google',
      hitCount: 1,
      samples: [{category: 'email', masked: 'd***@e***.test'}],
    });

    // 原图阻止
    await expect(broker.translateWithCache(attachTranslationImageInput({origin: 'Hello'}, 'data:image/png;base64,AAAA')))
      .rejects.toMatchObject({code: 'PRIVACY_IMAGE_BLOCKED'});
    expect(events.at(-1)?.event).toMatchObject({action: 'image-blocked', serviceId: 'google', hitCount: 1});

    // 标记破坏导致恢复失败
    config.privacyProtection = normalizePrivacyPolicy({enabled: true, mode: 'mask'});
    const broken = setup(config, () => '损坏的译文', {capturePrivacyActivityGeneration: () => 9, recordPrivacyActivity});
    await expect(broken.broker.translateWithCache({origin: 'Contact demo@example.test'})).rejects.toMatchObject({code: 'PRIVACY_RESTORE_FAILED'});
    expect(events.at(-1)).toMatchObject({
      generation: 9,
      event: {action: 'restore-failed', serviceId: 'google', hitCount: 1},
    });

    // 直接调用 preparePrivacyRequest 覆盖超限、网络失败后 dispose 上报及 observer 异常隔离
    const directEvents: PrivacyActivityInput[] = [];
    const snapshot = createTranslationProviderConfigSnapshot(config);
    expect(() => preparePrivacyRequest({origin: 'a'.repeat(MAX_PRIVACY_TEXT_LENGTH + 1)}, snapshot, event => directEvents.push(event)))
      .toThrowError(expect.objectContaining({code: 'PRIVACY_CAPACITY_EXCEEDED'}));
    expect(directEvents.at(-1)?.action).toBe('capacity-exceeded');

    expect(() => preparePrivacyRequest(attachTranslationImageInput({origin: 'Hello'}, 'data:image/png;base64,AAAA'), snapshot, event => directEvents.push(event)))
      .toThrowError(expect.objectContaining({code: 'PRIVACY_IMAGE_BLOCKED'}));
    expect(directEvents.at(-1)?.action).toBe('image-blocked');

    const packet = preparePrivacyRequest({origin: 'Contact demo@example.test'}, snapshot, event => directEvents.push(event));
    packet.dispose();
    packet.dispose();
    expect(directEvents.filter(item => item.action === 'masked')).toHaveLength(1);

    // 冻结配置复用零命中模板与策略缓存；未冻结配置正常实时归一化
    const reuseA = preparePrivacyRequest({origin: 'Hello'}, snapshot);
    const reuseB = preparePrivacyRequest({origin: 'World'}, snapshot);
    const derived = Object.freeze(attachTranslationSnapshotBase({...snapshot}, snapshot));
    const reuseDerived = preparePrivacyRequest({origin: 'Derived'}, derived);
    const reuseOtherService = preparePrivacyRequest({origin: 'World', serviceOverride: 'openai'}, snapshot);
    expect(reuseA.config.system_role).toBe(reuseB.config.system_role);
    expect(reuseDerived.config.system_role).toBe(reuseA.config.system_role);
    reuseA.dispose();
    reuseB.dispose();
    reuseDerived.dispose();
    reuseOtherService.dispose();
    const unfrozenSnapshot = {...snapshot, privacyProtection: {...snapshot.privacyProtection!}};
    const unfrozenReq = preparePrivacyRequest({origin: 'Hello'}, unfrozenSnapshot);
    expect(unfrozenReq.message.origin).toBe('Hello');
    unfrozenReq.dispose();

    // 浅冻结 policy（categories 数组仍可变）不得复用到缓存策略，原地追加类别立即生效
    const mutableCategories: Array<'email' | 'phone'> = [];
    const shallowPolicy = Object.freeze({enabled: true, mode: 'mask' as const, categories: mutableCategories});
    const shallowSnapshot = Object.freeze({...snapshot, privacyProtection: shallowPolicy});
    const beforeMut = preparePrivacyRequest({origin: 'Contact demo@example.test'}, shallowSnapshot);
    expect(beforeMut.message.origin).toBe('Contact demo@example.test');
    beforeMut.dispose();
    mutableCategories.push('email');
    const afterMut = preparePrivacyRequest({origin: 'Contact demo@example.test'}, shallowSnapshot);
    expect(afterMut.message.origin).not.toContain('demo@example.test');
    afterMut.dispose();

    const throwingObserver = preparePrivacyRequest({origin: 'Contact demo@example.test'}, snapshot, () => {throw new Error('observer boom');});
    expect(throwingObserver.restore(translated(throwingObserver.message.origin as string))).toBe('请联系 demo@example.test');
    throwingObserver.dispose();

    vi.stubGlobal('crypto', {getRandomValues() {throw new Error('unavailable');}});
    try {
      expect(() => preparePrivacyRequest({origin: 'Contact demo@example.test'}, snapshot, event => directEvents.push(event)))
        .toThrowError(expect.objectContaining({code: 'PRIVACY_SESSION_UNAVAILABLE'}));
    } finally {
      vi.unstubAllGlobals();
    }

    const warn = vi.fn();
    const throwingBroker = setup(config, undefined, {
      recordPrivacyActivity: () => {throw new Error('broker observer boom');},
      logger: {warn},
    });
    await expect(throwingBroker.broker.translateWithCache(attachTranslationImageInput({origin: 'Hello'}, 'data:image/png;base64,AAAA')))
      .rejects.toMatchObject({code: 'PRIVACY_IMAGE_BLOCKED'});
    expect(warn).toHaveBeenCalled();
  });

  it('restoreSlot validates single and batch slots without allocating full arrays or leaking cross-slot tokens', () => {
    const offConfig = new Config();
    const offPacket = preparePrivacyRequest({origin: ['A', 'B']}, createTranslationProviderConfigSnapshot(offConfig));
    expect(offPacket.restoreSlot(1, 'TB')).toBe('TB');
    offPacket.dispose();

    const snapshot = createTranslationProviderConfigSnapshot(current());
    const single = preparePrivacyRequest({origin: 'Mail demo@example.test'}, snapshot);
    const singleToken = (single.message.origin as string).match(/__FRP_[A-Z0-9_]+__/u)![0]!;
    expect(single.restoreSlot(0, `邮件 ${singleToken}`)).toBe('邮件 demo@example.test');
    expect(() => single.restoreSlot(1, `邮件 ${singleToken}`)).toThrowError(expect.objectContaining({code: 'PRIVACY_RESTORE_FAILED'}));
    single.dispose();

    const batch = preparePrivacyRequest({origin: ['Alpha a@example.test', 'Beta b@example.test']}, snapshot);
    const [masked0, masked1] = batch.message.origin as string[];
    const tok0 = masked0!.match(/__FRP_[A-Z0-9_]+__/u)![0]!;
    const tok1 = masked1!.match(/__FRP_[A-Z0-9_]+__/u)![0]!;
    expect(batch.restoreSlot(0, `甲 ${tok0}`)).toBe('甲 a@example.test');
    expect(batch.restoreSlot(1, `乙 ${tok1}`)).toBe('乙 b@example.test');
    expect(() => batch.restoreSlot(0, `甲 ${tok1}`)).toThrowError(expect.objectContaining({code: 'PRIVACY_RESTORE_FAILED'}));
    expect(() => batch.restoreSlot(-1, `甲 ${tok0}`)).toThrowError(expect.objectContaining({code: 'PRIVACY_RESTORE_FAILED'}));
    expect(() => batch.restoreSlot(2, `甲 ${tok0}`)).toThrowError(expect.objectContaining({code: 'PRIVACY_RESTORE_FAILED'}));
    expect(() => batch.restoreSlot(0.5, `甲 ${tok0}`)).toThrowError(expect.objectContaining({code: 'PRIVACY_RESTORE_FAILED'}));
    batch.dispose();
  });
});
