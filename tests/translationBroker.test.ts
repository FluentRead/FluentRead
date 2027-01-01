import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
const planBuild = vi.hoisted(() => ({enabled: false}));
vi.mock('@/src/platform/chatgpt-plan/buildMode', () => ({get chatGPTPlanDevelopmentEnabled() {return planBuild.enabled;}}));
import {
    createTranslationBroker,
    resolveTranslationRequestModel,
    type TranslationBroker,
    type TranslationRequestMessage,
} from '@/src/services/translation/broker';
import type {TranslationConfigSource, TranslationModelUsageRecord} from '@/src/services/translation/types';
import {Config} from '@/src/core/config/model';
import {createInputBoxTranslationHandler} from '@/src/features/input-translation/background/handler';
import {resolveTranslationLanguages} from '@/src/core/translation/languages';
import {isDefinitePageContextLeak, isLikelyPageContextLeak} from '@/src/core/translation/prompts';
import {isClearlyWrongLanguageResponse, isLikelyUntranslatedResponse} from '@/src/core/translation/resultValidation';
import {NativeBatchResponseError} from '@/src/core/translation/nativeBatch';
import {createImageTranslationBackgroundHandlers, IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE} from '@/src/features/image-translation/background/handlers';
import {createTranslationRequestFallback, type TranslationRequestContext} from '@/src/app/background/handlers/translation';
import {serializeTranslationError} from '@/src/services/translation/errors';
import {serializeTranslationSlots} from '@/src/core/translation/slotProtocol';
import {sha256Hex} from '@/src/shared/function/sha256';
import {currentModelIds, services, customModelString} from '@/src/core/config/catalog';
import type {ServiceRequestLimits, ModelRequestLimits} from '@/src/core/config/requestLimits';
import {
    DEFAULT_TRANSLATION_PERSISTENCE_GRACE_MS,
    waitForBoundedPersistence,
} from '@/src/services/translation/persistenceBarrier';
import {
    attachTranslationRequestControl,
    attachTranslationImageInput,
    attachTranslationGlossaryContext,
    attachTranslationProviderConfig,
    createTranslationProviderConfigSnapshot,
    getTranslationProviderConfig,
    markTranslationRemainingBudget,
    reportTranslationModelUsage,
    allowUnchangedTranslationResult,
    markImageTextBatch,
    isImageTextBatch,
    getImageLabelSlots,
} from '@/src/services/translation/requestSnapshot';

// 摘要专项使用超过压缩阈值的页面材料；短参考另有“不调用摘要”的真实回归。
const summaryContext = (label: string): string => label + '\n' + 'Neutral background material for a long reference page. '.repeat(24);

type CacheIdentity = {
    [key: string]: unknown;
    requestMode: string;
    sourceText: string | string[];
    sourceLanguage?: string;
    targetLanguage?: string;
    service?: string;
    model?: string;
    endpoint?: string;
    transportProfile?: string;
    context?: string;
    pageContext?: string;
    pageContextValidationPolicy?: {version: number};
    videoCachePolicy?: {version: number};
    sourceLanguageDetectionText?: string;
};

const mocks = vi.hoisted(() => {
    const cacheStore = new Map<string, string>();
    const machineServices = new Set([
        'mock',
        'custom',
        'deeplx',
        'newapi',
        'minimax',
        'mimo',
        'azureOpenai',
        'chromeTranslator',
    ]);
    const aiServices = new Set(['ai', 'aiSdk', 'brokenAiSdk', 'gemini']);
    const aiSdkServices = new Set(['aiSdk', 'brokenAiSdk']);
    const service = vi.fn();
    const planService = vi.fn();
    const providers = {
        '': service,
        freeTranslation: service,
        myMemory: service,
        ai: service,
        aiSdk: service,
        azureOpenai: service,
        chromeTranslator: service,
        localTranslation: service,
        brokenAiSdk: service,
        custom: service,
        'custom-script': service,
        deeplx: service,
        deepL: service,
        gemini: service,
        microsoft: service,
        google: service,
        azureTranslator: service,
        googleCloudTranslation: service,
        minimax: service,
        mimo: service,
        mock: service,
        newapi: service,
        chatgptPlan: planService,
    };
    const buildTranslationCacheKey = vi.fn((identity: unknown) => JSON.stringify(identity));
    const config = {
        service: 'mock',
        disabledTranslationServices: [] as string[],
        maxConcurrentTranslations: 6,
        translationRequestsPerSecond: 0,
        translationRequestsPerMinute: 0,
        from: 'auto',
        to: 'zh-Hans',
        useCache: true,
        enableAIContext: false,
        aiRequestTimeoutMs: undefined as number | undefined,
        nativeBatchTranslationEnabled: {} as Record<string, boolean>,
        model: {
            mock: 'mock-model',
            ai: 'ai-model',
            aiSdk: 'ai-sdk-model',
            brokenAiSdk: 'broken-ai-sdk-model',
            custom: 'custom-model',
            deeplx: 'deeplx-model',
            newapi: 'newapi-model',
            minimax: 'minimax-model',
            mimo: 'mimo-model',
        } as Record<string, string>,
        customModel: {} as Record<string, string>,
        token: {} as Record<string, string>,
        apiKeys: {} as Record<string, string[]>,
        serviceRequestLimits: {} as ServiceRequestLimits,
        modelRequestLimits: {} as ModelRequestLimits,
        modelThinking: {} as Record<string, Record<string, boolean>>,
        proxy: {} as Record<string, string>,
        custom: '',
        deeplApiPlan: 'free' as 'free' | 'pro',
        deeplx: '',
        newApiUrl: '',
        minimaxBillingPlan: 'payg',
        minimaxRegion: 'cn',
        mimoBillingPlan: 'payg',
        mimoRegion: 'cn',
        azureOpenaiEndpoint: '',
        customBody: {} as Record<string, string>,
        customHeaders: {} as Record<string, string>,
        system_role: {} as Record<string, string>,
        user_role: {} as Record<string, string>,
        deepseekApiType: 'auto',
        deepseekThinkingMode: 'disabled',
    };

    return {
        aiSdkServices,
        aiServices,
        buildTranslationCacheKey,
        cacheStore,
        config,
        providers,
        endpointResolver: vi.fn((serviceName: string, _current?: unknown) => {
            if (serviceName === 'brokenAiSdk') throw new Error('endpoint missing');
            return {endpoint: `https://${serviceName}.endpoint.test`};
        }),
        getMissingCredentialMessage: vi.fn(() => null as string | null),
        machineServices,
        recordModelUsage: vi.fn(async (_events: readonly TranslationModelUsageRecord[]) => undefined),
        service,
        planService,
        cacheGet: vi.fn(async (key: string) => cacheStore.get(key) ?? null),
        cacheSet: vi.fn(async (key: string, value: string) => {
            cacheStore.set(key, value);
            return true;
        }),
        cacheClear: vi.fn(async () => {
            cacheStore.clear();
        }),
        cacheCleanup: vi.fn(async () => undefined),
    };
});

let translateWithCache: TranslationBroker['translateWithCache'];
let clearTranslationCache: TranslationBroker['clearTranslationCache'];
let cleanupTranslationCache: TranslationBroker['cleanupTranslationCache'];

function installBroker(
    now?: () => number,
    ready: Promise<unknown> = Promise.resolve(),
    includeModelUsageGeneration = true,
    persistenceGraceMs?: number,
    current: TranslationConfigSource = mocks.config,
): void {
    const broker = createTranslationBroker({
        ready,
        getConfig: () => current,
        providers: mocks.providers,
        cache: {
            get: mocks.cacheGet,
            set: mocks.cacheSet,
            clear: mocks.cacheClear,
            cleanup: mocks.cacheCleanup,
        },
        serviceTypes: {
            machine: mocks.machineServices,
            isAI: (service: string) => mocks.aiServices.has(service),
            isAiSdk: (service: string) => mocks.aiSdkServices.has(service),
            isUseAIContext: (service: string) => service === 'ai' || service === 'aiSdk' || service === 'brokenAiSdk',
        },
        endpointResolver: {
            resolveOpenAICompatibleEndpoint: mocks.endpointResolver,
            aiSdkTransportProfile: 'ai-sdk-profile',
        },
        promptBuilder: {
            buildPageSummaryPrompt: (pageContext: string) => `summarize:${pageContext}`,
            buildPageSummarySystemPrompt: () => 'summary-system',
        },
        getMissingCredentialMessage: mocks.getMissingCredentialMessage,
        getTranslationLanguages: (override?: {sourceLanguage?: string; targetLanguage?: string}) => resolveTranslationLanguages(
            override, {sourceLanguage: mocks.config.from, targetLanguage: mocks.config.to},
        ),
        resolveConfiguredModel: (selected?: string, custom?: string) => custom || selected || '',
        buildTranslationCacheKey: mocks.buildTranslationCacheKey,
        captureModelUsageGeneration: includeModelUsageGeneration ? () => 7 : undefined,
        recordModelUsage: mocks.recordModelUsage,
        persistenceGraceMs,
        now,
    });
    translateWithCache = broker.translateWithCache;
    clearTranslationCache = broker.clearTranslationCache;
    cleanupTranslationCache = broker.cleanupTranslationCache;
}

function cacheKey(identity: CacheIdentity): string {
    return JSON.stringify(identity);
}

function cacheIdentityAt(index: number): CacheIdentity {
    return mocks.buildTranslationCacheKey.mock.calls[index][0] as CacheIdentity;
}

function translationCacheIdentities(): CacheIdentity[] {
    return mocks.buildTranslationCacheKey.mock.calls
        .map(([identity]) => identity as CacheIdentity)
        .filter(identity => identity.requestMode !== 'page-summary');
}

async function flushMicrotasks(times = 20): Promise<void> {
    for (let index = 0; index < times; index += 1) {
        await Promise.resolve();
    }
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return {promise, reject, resolve};
}

function inlineCodeFixture() {
    const parts = ['The variable ', ' is not the same as ', ' because the language is case sensitive.'];
    const nonce = sha256Hex(parts.join('\0')).slice(0, 16);
    const a = `__FRCODE_${nonce}_0__`, b = `__FRCODE_${nonce}_1__`;
    return {a, b, source: `${parts[0]}${a}${parts[1]}${b}${parts[2]}`,
        translated: `变量 ${a} 与 ${b} 不同，因为语言区分大小写。`};
}

// 目标语言中的长段落与英文参考材料没有字面重合，复现短标题被扩写成页面内容的漏检。
const translatedContextExpansion = '这个问题涉及桌面应用窗口和多个显示器之间的布局变化。用户在调整屏幕大小以后发现原有窗口的位置发生了改变，部分内容被遮挡，阅读和操作也受到影响。文章介绍了系统设置、软件兼容性以及不同设备之间的行为差异，并详细记录了重新启动应用和切换显示模式之后的观察结果。开发人员需要结合运行环境继续排查，以确认页面中的这些现象是否具有共同的原因。';
const englishPageSummary = 'The article explains window layout and display behavior on a desktop computer.';

// 可枚举 source getter 只统计实际生产 snapshot 的条目展开；不复制快照实现。
function measuredProviderConfig(entryCount = 100) {
    let entrySourceReads = 0;
    const current = Object.assign(new Config(), {
        service: 'mock', from: 'en', to: 'zh-Hans', useCache: false, enableAIContext: false, glossaryEnabled: false,
        model: {mock: 'frozen-count-model'}, token: {mock: 'fixture-count-key'}, system_role: {mock: 'frozen-count-prompt'},
        glossaryLibraries: [{id: 'count-library', name: 'Count', enabled: true, sourceLanguage: '', targetLanguage: '', domains: [],
            entries: Array.from({length: entryCount}, (_, index) => ({id: `entry-${index}`, caseSensitive: false,
                get source() {entrySourceReads += 1;return `term-${index}`;}, target: `术语${index}`}))}],
    });
    return {current, entryCount, reads: () => entrySourceReads, reset: () => {entrySourceReads = 0;}};
}

describe('translation broker', () => {
    it('拒绝畸形或超长字幕参考，且不读取缓存或调用 provider', async () => {
        for (const subtitleContext of [null, 1, {}, [], 'x'.repeat(1201)]) {
            await expect(translateWithCache({origin: 'Source', subtitleContext} as never)).rejects.toThrow('subtitleContext');
        }
        expect(mocks.cacheGet).not.toHaveBeenCalled(); expect(mocks.service).not.toHaveBeenCalled();
    });
    it.each([['ai', 'page'], ['mock', 'document'], ['mock', 'video']] as const)('字幕参考不进入 %s / %s 的 provider 或缓存身份', async (service, glossaryContext) => {
        mocks.config.service = service;
        await translateWithCache({origin: 'Independent source.', glossaryContext, subtitleContext: 'private neighbor', useCache: true});
        expect(mocks.service.mock.calls.at(-1)![0]).not.toHaveProperty('subtitleContext');
        expect(mocks.service.mock.calls.at(-1)![0].pageContext).toBe('');
        expect(translationCacheIdentities().every(identity => !Object.hasOwn(identity, 'subtitleContext'))).toBe(true);
    });
    it('允许提示词 AI 在 video 字幕语境消费有界相邻字幕参考，并对漂移窗口复用规范缓存身份', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = false;
        mocks.service.mockImplementation(async message => message.subtitleContext?.includes('cue A') ? '视频甲' : '视频乙');
        await expect(translateWithCache({origin: 'Same cue', glossaryContext: 'video', subtitleContext: 'cue A', useCache: true})).resolves.toBe('视频甲');
        await expect(translateWithCache({origin: 'Same cue', glossaryContext: 'video', subtitleContext: 'cue B', useCache: true})).resolves.toBe('视频甲');
        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(mocks.service.mock.calls[0]![0].subtitleContext).toBe('cue A');
        const videoIdentities = translationCacheIdentities();
        expect(videoIdentities.every(identity => !Object.hasOwn(identity, 'subtitleContext'))).toBe(true);
        expect(videoIdentities.every(identity => identity.videoCachePolicy?.version === 1)).toBe(true);
        expect(mocks.cacheSet).toHaveBeenCalledWith(expect.any(String), '视频甲', expect.any(Number), {scope: 'video'});

        // 变更 model / systemRole / userRole / customBody / customHeaders / thinking 仍须失效。
        mocks.config.model.ai = 'ai-model-2';
        await expect(translateWithCache({origin: 'Same cue', glossaryContext: 'video', subtitleContext: 'cue B', useCache: true})).resolves.toBe('视频乙');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });
    it('video AI 多段批译去重短句并写回规范 singleMirrors，滑窗偏移命中缓存且不改变非 video 契约', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = false;
        const translate = (text: string) => text
            .replaceAll('Second line', '第二句')
            .replaceAll('Third line', '第三句')
            .replaceAll('Hi', '嗨');
        mocks.service.mockImplementation(async ({origin}: {origin: string | string[]}) => (
            Array.isArray(origin) ? origin.map(translate) : translate(origin)
        ));
        await expect(translateWithCache({
            origin: ['Hi', 'Second line', 'Hi'],
            aiMultiSegment: true,
            glossaryContext: 'video',
            subtitleContext: 'window 1',
            useCache: true,
        })).resolves.toEqual(['嗨', '第二句', '嗨']);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(String(mocks.service.mock.calls[0]![0].origin)).not.toMatch(/Hi.*Hi/su);
        const cachedIdentities = [...mocks.cacheStore.keys()].map(key => JSON.parse(key) as CacheIdentity);
        expect(cachedIdentities.some(id => id.requestMode === 'ai-multi-segment' && id.sourceText === 'Hi' && !Object.hasOwn(id, 'subtitleContext'))).toBe(true);
        expect(cachedIdentities.some(id => id.requestMode === 'single' && id.sourceText === 'Hi' && id.pageContext === undefined && !Object.hasOwn(id, 'subtitleContext'))).toBe(true);

        // 滑窗偏移 + 不同 subtitleContext：重叠句直接命中，仅新句上行。
        await expect(translateWithCache({
            origin: ['Second line', 'Third line'],
            aiMultiSegment: true,
            glossaryContext: 'video',
            subtitleContext: 'window 2',
            useCache: true,
        })).resolves.toEqual(['第二句', '第三句']);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1]![0].origin).toBe('Third line');
    });
    it('确定性机翻统一 batch 与 single 缓存键，而提示词 AI 仍保持 batch 独立模式', async () => {
        mocks.config.service = 'mock';
        mocks.service.mockImplementation(async ({origin}: {origin: string | string[]}) => Array.isArray(origin) ? origin.map(item => `机:${item}`) : `机:${origin}`);
        await expect(translateWithCache({origin: ['Alpha line', 'Beta line'], useCache: true})).resolves.toEqual(['机:Alpha line', '机:Beta line']);
        await expect(translateWithCache({origin: 'Alpha line', useCache: true})).resolves.toBe('机:Alpha line');
        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(translationCacheIdentities().every(id => id.requestMode === 'single')).toBe(true);
        mocks.service.mockClear();
        await expect(translateWithCache({origin: 'Solo line', useCache: true})).resolves.toBe('机:Solo line');
        await expect(translateWithCache({origin: ['Solo line', 'Next line'], useCache: true})).resolves.toEqual(['机:Solo line', '机:Next line']);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1]![0].origin).toEqual(['Next line']);
    });
    it('video 字幕请求跳过网页 addPageSummary 摘要调用且仍保留 subtitleContext', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = true;
        const calls: Array<Record<string, unknown>> = [];
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            calls.push(message);
            return '视频译文';
        });
        await expect(translateWithCache({
            origin: 'First subtitle cue',
            glossaryContext: 'video',
            pageContext: 'YouTube page chrome and comments '.repeat(20),
            subtitleContext: 'Previous cue line',
        })).resolves.toBe('视频译文');
        expect(calls).toHaveLength(1);
        expect(calls[0]).not.toHaveProperty('summaryPrompt');
        expect(calls[0]!.subtitleContext).toBe('Previous cue line');
        expect(String(calls[0]!.pageContext)).not.toContain('YouTube page chrome');
        expect(String(calls[0]!.pageContext)).toContain('<subtitle_context>');
    });
    it('空白字幕参考复用原有无上下文身份，不改变普通文档请求', async () => {
        mocks.config.service = 'ai';
        await translateWithCache({origin: 'Independent source.', glossaryContext: 'document'});
        await translateWithCache({origin: 'Independent source.', glossaryContext: 'document', subtitleContext: '  '});
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls[0][0]).not.toHaveProperty('subtitleContext');
    });
    it('网页摘要关闭时仍发送限定字幕参考，不额外摘要或携带文件预览，并隔离相同原文的不同邻句', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = false;
        mocks.service.mockImplementation(async message => message.subtitleContext.includes('anchor A') ? '甲方赞助' : '乙方赞助');
        const run = (subtitleContext: string) => translateWithCache({origin: 'sponsored by', glossaryContext: 'document',
            pageContext: 'PRIVATE OUTSIDE THE CUE WINDOW', subtitleContext});
        await expect(run('anchor A')).resolves.toBe('甲方赞助');
        await expect(run('anchor B')).resolves.toBe('乙方赞助');
        await expect(run('anchor A')).resolves.toBe('甲方赞助');
        expect(mocks.service).toHaveBeenCalledTimes(2);
        for (const [message] of mocks.service.mock.calls) {
            expect(message.summaryPrompt).toBeUndefined(); expect(message.pageContext).toContain('<subtitle_context>');
            expect(message.pageContext).not.toContain('PRIVATE OUTSIDE'); expect(message.pageContext.length).toBeLessThanOrEqual(4000);
        }
        expect(translationCacheIdentities().some(identity => identity.subtitleContext === 'anchor A')).toBe(true);
        expect(translationCacheIdentities().every(identity => identity.pageContextValidationPolicy?.version === 2)).toBe(true);
    });
    it('AI 字幕合批的分项缓存同样隔离邻句，并保留原槽位顺序', async () => {
        mocks.config.service = 'ai';
        const translate = (text: string) => text.replaceAll('Alpha', '甲').replaceAll('Beta', '乙');
        mocks.service.mockImplementation(async ({origin}: {origin: string | string[]}) => Array.isArray(origin) ? origin.map(translate) : translate(origin));
        for (const subtitleContext of ['first anchor', 'second anchor', 'first anchor']) {
            await expect(translateWithCache({origin: ['Alpha', 'Beta'], aiMultiSegment: true, glossaryContext: 'document', subtitleContext})).resolves.toEqual(['甲', '乙']);
        }
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(translationCacheIdentities().some(identity => identity.subtitleContext === 'first anchor')).toBe(true);
        expect(translationCacheIdentities().some(identity => identity.subtitleContext === 'second anchor')).toBe(true);
    });
    it.each(['single', 'batch'] as const)('字幕 %s 在摘要关闭时仍拦截上下文回显，且无上下文重译不再携带字幕字段', async kind => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = false;
        const leaked = 'Ebullioscopic <webpage_context> unrelated neighboring reference </webpage_context>';
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockResolvedValueOnce(leaked).mockImplementation(async ({origin}: {origin: string}) =>
            kind === 'single' ? '沸点测量' : origin.replaceAll('Alpha', '甲').replaceAll('Beta', '乙'));
        const options = {glossaryContext: 'document' as const, aiMultiSegment: kind === 'batch', subtitleContext: 'Adjacent source cue'};
        const request: TranslationRequestMessage = kind === 'single'
            ? {...options, origin: 'Ebullioscopic'} : {...options, origin: ['Alpha', 'Beta']};
        await expect(translateWithCache(request)).resolves.toEqual(kind === 'single' ? '沸点测量' : ['甲', '乙']);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[0][0].subtitleContext).toBe('Adjacent source cue');
        expect(mocks.service.mock.calls[1][0]).toMatchObject({pageContext: ''});
        expect(mocks.service.mock.calls[1][0].subtitleContext).toBeUndefined();
        expect(mocks.cacheSet.mock.calls.every(([, value]) => !value.includes('<webpage_context>'))).toBe(true);
        expect(warning).toHaveBeenCalledOnce();
    });
    it('字幕无上下文重译再次回显参考时明确失败，不缓存坏结果', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = false;
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockResolvedValue('Ebullioscopic <webpage_context> neighboring reference </webpage_context>');
        await expect(translateWithCache({origin: 'Ebullioscopic', glossaryContext: 'document', subtitleContext: 'Adjacent source'})).rejects.toThrow();
        expect(mocks.service).toHaveBeenCalledTimes(2); expect(mocks.cacheSet).not.toHaveBeenCalled();
    });
    it('字幕原文回显的逐槽重试也移除参考字段', async () => {
        mocks.config.service = 'ai';
        const source = 'Our meeting is sponsored by the following company.';
        mocks.service.mockResolvedValueOnce(source).mockResolvedValueOnce('本次会议由以下公司赞助。');
        await expect(translateWithCache({origin: source, glossaryContext: 'document', subtitleContext: 'Neighbor cue'})).resolves.toBe('本次会议由以下公司赞助。');
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1][0]).toMatchObject({pageContext: ''});
        expect(mocks.service.mock.calls[1][0].subtitleContext).toBeUndefined();
    });
    it.each([false, true])('rejects saved public ChatGPT before cache/provider without resetting service or slug (override: %s)', async override => {
        mocks.config.service = override ? 'mock' : services.chatgptPlan;
        mocks.config.model[services.chatgptPlan] = 'saved-account-model';
        const before = JSON.stringify(mocks.config);
        await expect(translateWithCache({origin: 'Source', ...(override ? {serviceOverride: services.chatgptPlan} : {})}))
            .rejects.toMatchObject({message: expect.stringContaining('尚未开放公开接入'), kind: 'bad-request', retryable: false});
        expect(mocks.cacheGet).not.toHaveBeenCalled(); expect(mocks.service).not.toHaveBeenCalled(); expect(mocks.planService).not.toHaveBeenCalled();
        expect(JSON.stringify(mocks.config)).toBe(before);
    });
    it('rejects a globally disabled service before cache lookup or provider dispatch', async () => {
        mocks.config.disabledTranslationServices = ['mock'];
        await expect(translateWithCache({origin: 'Source'})).rejects.toMatchObject({
            message: '所选翻译服务已关闭。请在翻译服务设置的「自定义服务」中恢复，或选择其他服务。',
            kind: 'bad-request', retryable: false, code: 'TRANSLATION_SERVICE_DISABLED',
        });
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.service).not.toHaveBeenCalled();
    });
    it('freezes and normalizes disabled service IDs in the provider config snapshot', () => {
        const disabledTranslationServices = ['mock', 'mock'];
        const snapshot = createTranslationProviderConfigSnapshot({...mocks.config, disabledTranslationServices});
        disabledTranslationServices.push('google');
        expect(snapshot.disabledTranslationServices).toEqual(['mock']);
        expect(Object.isFrozen(snapshot.disabledTranslationServices)).toBe(true);
    });
    it('skips an unavailable saved ChatGPT composite member and can use the next existing provider', async () => {
        const current = new Config(); current.service = 'composite:saved'; current.model[services.chatgptPlan] = 'saved-account-model';
        current.compositeTranslationProviders = [{id: 'composite:saved', name: 'Saved', strategy: 'sequential', services: [services.chatgptPlan, 'mock'], timeoutMs: 12000}];
        installBroker(undefined, Promise.resolve(), true, undefined, current);
        const before = JSON.stringify(current);
        await expect(translateWithCache({origin: 'Source', useCache: false})).resolves.toBe('默认译文');
        expect(mocks.planService).not.toHaveBeenCalled(); expect(mocks.service).toHaveBeenCalledOnce(); expect(JSON.stringify(current)).toBe(before);
    });
    it('permits the explicit developer extension experiment through the same broker', async () => {
        planBuild.enabled = true; mocks.aiServices.add(services.chatgptPlan);
        mocks.config.service = services.chatgptPlan; mocks.config.model[services.chatgptPlan] = 'account-model';
        mocks.planService.mockResolvedValue('实验译文');
        await expect(translateWithCache({origin: 'Source', useCache: false})).resolves.toBe('实验译文');
        expect(mocks.planService).toHaveBeenCalledOnce(); expect(mocks.service).not.toHaveBeenCalled();
    });
    it.each([false, true])('AI 默认预算允许超过 45 秒响应，批量=%s', async batch => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.service = 'aiSdk';
        const response = deferred<unknown>();
        mocks.service.mockImplementation(() => response.promise);
        const result = translateWithCache(batch
            ? {origin: ['Slow model source'], useCache: false} : {origin: 'Slow model source', useCache: false});
        await flushMicrotasks(40);
        expect(mocks.service.mock.calls[0][0]).toMatchObject({requestTimeoutMs: 120_000});
        await vi.advanceTimersByTimeAsync(60_000);
        const actualArray = Array.isArray(mocks.service.mock.calls[0][0].origin);
        response.resolve(actualArray ? ['缓慢模型译文'] : '缓慢模型译文');
        await expect(result).resolves.toEqual(batch ? ['缓慢模型译文'] : '缓慢模型译文');
    });

    it('无显式预算在 ready 后按最终 AI 配置选预算，并扣除水合等待', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const ready = deferred<void>();
        installBroker(undefined, ready.promise);
        const result = translateWithCache({origin: 'Hydrated AI source', useCache: false});
        await vi.advanceTimersByTimeAsync(600);
        mocks.config.service = 'aiSdk';
        mocks.config.aiRequestTimeoutMs = 180_000;
        ready.resolve();
        await expect(result).resolves.toBe('默认译文');
        expect(mocks.service.mock.calls[0][0]).toMatchObject({requestTimeoutMs: 179_400});
        expect(getTranslationProviderConfig(mocks.service.mock.calls[0][0], () => createTranslationProviderConfigSnapshot(mocks.config)).service).toBe('aiSdk');
    });

    it('已附着 AI 预算快照不受 ready 期间的用户设置变化影响', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.service = 'aiSdk';
        mocks.config.aiRequestTimeoutMs = 180_000;
        const ready = deferred<void>();
        installBroker(undefined, ready.promise);
        const snapshot = createTranslationProviderConfigSnapshot(mocks.config);
        const result = translateWithCache(attachTranslationProviderConfig({origin: 'Frozen AI source', useCache: false}, snapshot));
        mocks.config.aiRequestTimeoutMs = 10_000;
        ready.resolve();
        await expect(result).resolves.toBe('默认译文');
        expect(mocks.service.mock.calls[0][0]).toMatchObject({requestTimeoutMs: 180_000});
        expect(getTranslationProviderConfig(mocks.service.mock.calls[0][0], snapshot).aiRequestTimeoutMs).toBe(180_000);
    });

    it.each([false, true])('AI 用户预算 10 秒在到期时 abort provider，批量=%s', async batch => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.service = 'aiSdk';
        mocks.config.aiRequestTimeoutMs = 10_000;
        let signal!: AbortSignal;
        mocks.service.mockImplementation((message: {abortSignal: AbortSignal}) => {
            signal = message.abortSignal;
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
        });
        const outcome = translateWithCache(batch
            ? {origin: ['Timeout AI source'], useCache: false} : {origin: 'Timeout AI source', useCache: false}).catch(error => error);
        await flushMicrotasks(40);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(outcome).resolves.toMatchObject({name: 'TranslationProviderDeadlineError'});
        expect(signal.aborted).toBe(true);
    });

    it.each([false, true])('AI 显式预算和内部剩余预算不被用户默认抬高，内部=%s', async internal => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.service = 'aiSdk';
        mocks.config.aiRequestTimeoutMs = 600_000;
        const message = {origin: 'Short AI deadline source', useCache: false, requestTimeoutMs: internal ? 200 : 1_500};
        await translateWithCache(internal ? markTranslationRemainingBudget(message) : message);
        expect(mocks.service.mock.calls[0][0]).toMatchObject({requestTimeoutMs: internal ? 200 : 1_500});
    });

    it('延长 AI 预算后用户取消仍立即中止 provider', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.service = 'aiSdk';
        mocks.config.aiRequestTimeoutMs = 600_000;
        const controller = new AbortController();
        let signal!: AbortSignal;
        mocks.service.mockImplementation((message: {abortSignal: AbortSignal}) => {
            signal = message.abortSignal;
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
        });
        const outcome = translateWithCache(attachTranslationRequestControl({origin: 'Cancel slow AI source', useCache: false},
            {signal: controller.signal, ownershipKey: 'timeout:cancel'})).catch(error => error);
        await flushMicrotasks(40);
        controller.abort();
        await expect(outcome).resolves.toMatchObject({name: 'AbortError'});
        expect(signal.aborted).toBe(true);
        expect(Date.now()).toBe(0);
    });
    it('配置水合期间保留调用入口的原文与请求选项，后续编辑不能改变在途翻译', async () => {
        const ready = deferred<void>();
        installBroker(undefined, ready.promise);
        const request = {origin: ['Original paragraph'], targetLanguage: 'zh-Hans', useCache: false};
        mocks.service.mockResolvedValue(['原始段落']);
        const result = translateWithCache(request);
        request.origin[0] = 'Changed paragraph';
        request.targetLanguage = 'ja';
        ready.resolve();

        await expect(result).resolves.toEqual(['原始段落']);
        expect(mocks.service.mock.calls[0][0]).toMatchObject({origin: ['Original paragraph'], targetLanguage: 'zh-Hans'});
    });

    it('长批次每项缓存身份只构建一次，重复原文仍只发一次并按原顺序回填', async () => {
        const origin = Array.from({length: 200}, (_, index) => `Paragraph ${index % 100}`);
        mocks.service.mockImplementation(async (message: {origin: string[]}) => message.origin.map(text => `译文 ${text}`));
        const result = await translateWithCache({origin});
        expect(result).toEqual(origin.map(text => `译文 ${text}`));
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls[0][0].origin).toHaveLength(100);
        expect(mocks.cacheGet).toHaveBeenCalledTimes(100);
        expect(mocks.cacheSet).toHaveBeenCalledTimes(100);
        expect(mocks.buildTranslationCacheKey.mock.calls.length).toBeLessThanOrEqual(origin.length + 1);
    });

    it('AI 长合批使用定长批次摘要，缓存身份总大小随原文线性增长', async () => {
        mocks.config.service = 'ai';
        const origin = Array.from({length: 100}, (_, index) => `Paragraph ${index} ${'source '.repeat(10)}`);
        mocks.service.mockImplementation(async (message: {origin: string}) => message.origin.replaceAll('Paragraph', '段落'));
        await expect(translateWithCache({origin, aiMultiSegment: true})).resolves.toEqual(origin.map(text => text.replace('Paragraph', '段落')));
        const sourceIdentities = mocks.buildTranslationCacheKey.mock.calls.map(([identity]) => (identity as CacheIdentity).sourceText);
        const identityBytes = sourceIdentities.reduce<number>((size, identity) => size + JSON.stringify(identity).length, 0);
        expect(identityBytes).toBeLessThan(JSON.stringify(origin).length * 4);
    });

    it('调度身份与各 provider 的最终模型规则一致', () => {
        const base = createTranslationProviderConfigSnapshot({
            service: services.custom,
            from: 'auto', to: 'zh-Hans', useCache: false, enableAIContext: false,
            model: {[services.custom]: 'gpt-5.6-luna（推荐）', [services.gemini]: 'gemini-2.5-pro', [services.deepseek]: 'deepseek-chat'},
            customModel: {}, proxy: {}, custom: '', deeplx: '', newApiUrl: '',
            minimaxBillingPlan: 'payg', minimaxRegion: 'cn', mimoBillingPlan: 'payg', mimoRegion: 'cn',
            azureOpenaiEndpoint: '', customBody: {}, system_role: {}, user_role: {},
            deepseekApiType: 'chat', deepseekThinkingMode: 'disabled',
        });
        expect(resolveTranslationRequestModel(base, services.custom, undefined, () => true, () => true)).toBe('gpt-5.6-luna');
        const withBody = createTranslationProviderConfigSnapshot({...base, customBody: {[services.custom]: '{"model":" private-deployment "}'}});
        expect(resolveTranslationRequestModel(withBody, services.custom, 'override-model', () => true, () => true)).toBe('private-deployment');
        const geminiBody = createTranslationProviderConfigSnapshot({...base, customBody: {[services.gemini]: '{"model":"ignored-body-model"}'}});
        expect(resolveTranslationRequestModel(geminiBody, services.gemini, undefined, () => false, () => true)).toBe('gemini-2.5-pro');
        expect(resolveTranslationRequestModel(base, services.deepseek, undefined, () => false, () => true)).toBe(currentModelIds.deepseek);
        expect(resolveTranslationRequestModel(geminiBody, services.gemini, 'url-override', () => false, () => true)).toBe('url-override');
        const customGemini = createTranslationProviderConfigSnapshot({...base,
            model: {[services.gemini]: customModelString}, customModel: {[services.gemini]: 'private-gemini'}});
        expect(resolveTranslationRequestModel(customGemini, services.gemini, undefined, () => false, () => true)).toBe('private-gemini');
        expect(resolveTranslationRequestModel({...base, model: {}}, services.gemini, undefined, () => false, () => true)).toBe('');
        for (const body of ['{invalid', '{}', '{"model":0}', '{"model":" "}', 'null']) {
            const malformed = createTranslationProviderConfigSnapshot({...base, customBody: {[services.custom]: body}});
            expect(resolveTranslationRequestModel(malformed, services.custom, undefined, () => true, () => true)).toBe('gpt-5.6-luna');
        }
        for (const service of [services.claude, services.tongyi]) {
            const customBody = createTranslationProviderConfigSnapshot({...base,
                model: {[service]: 'configured'}, customBody: {[service]: '{"model":"body-wins"}'}});
            expect(resolveTranslationRequestModel(customBody, service, 'override', () => false, () => true)).toBe('body-wins');
        }
        const privateAlias = createTranslationProviderConfigSnapshot({...base,
            model: {[services.custom]: customModelString}, customModel: {[services.custom]: 'gpt-4o'}});
        expect(resolveTranslationRequestModel(privateAlias, services.custom, undefined, () => true, () => true)).toBe('gpt-4o');
    });
    it('multiple keys rotate within the same request snapshot and cached results do not spend another key', async () => {
        mocks.config.model.mock = 'multi-key-snapshot';
        mocks.config.token.mock = 'fixture-broker-first';
        mocks.config.apiKeys.mock = ['fixture-broker-first', 'fixture-broker-second'];
        const used: string[] = [];
        mocks.service.mockImplementation(async message => {
            const snapshot = getTranslationProviderConfig(message, createTranslationProviderConfigSnapshot(mocks.config));
            used.push(snapshot.token.mock);
            if (used.length === 1) {
                mocks.config.apiKeys.mock[1] = 'edited-after-start';
                throw Object.assign(new Error('HTTP 401'), {statusCode: 401});
            }
            return '多密钥译文';
        });
        await expect(translateWithCache({origin: 'multi-key source'})).resolves.toBe('多密钥译文');
        expect(used).toEqual(['fixture-broker-first', 'fixture-broker-second']);
        await expect(translateWithCache({origin: 'multi-key source'})).resolves.toBe('多密钥译文');
        expect(used).toHaveLength(2);
    });

    it('releases an aborted attempt before failover and shares the caller deadline', async () => {
        vi.useFakeTimers();
        mocks.config.model.mock = 'multi-key-timeout';
        mocks.config.apiKeys.mock = ['fixture-timeout-key', 'fixture-fallback-key'];
        mocks.config.maxConcurrentTranslations = 1;
        const used: string[] = [];
        let firstSignal: AbortSignal | undefined;
        mocks.service.mockImplementation(message => {
            const selected = getTranslationProviderConfig(message, createTranslationProviderConfigSnapshot(mocks.config));
            used.push(selected.token.mock);
            if (used.length > 1) return Promise.resolve('恢复译文');
            firstSignal = message.abortSignal;
            return new Promise((_resolve, reject) => message.abortSignal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError'))));
        });
        const result = translateWithCache({origin: 'timeout failover', requestTimeoutMs: 1000, useCache: false});
        await flushMicrotasks();
        expect(used).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(501);
        await expect(result).resolves.toBe('恢复译文');
        expect(firstSignal?.aborted).toBe(true);
        expect(used).toEqual(['fixture-timeout-key', 'fixture-fallback-key']);
    });

    it('each failover respects the global request rate scheduler', async () => {
        vi.useFakeTimers();
        mocks.config.model.mock = 'multi-key-scheduler';
        mocks.config.apiKeys.mock = ['fixture-rate-first', 'fixture-rate-second'];
        mocks.config.translationRequestsPerSecond = 1;
        mocks.service.mockRejectedValueOnce(Object.assign(new Error('HTTP 429'), {statusCode: 429})).mockResolvedValue('按速率切换');
        const result = translateWithCache({origin: 'rate guarded', requestTimeoutMs: 10000, useCache: false});
        await flushMicrotasks(60);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(result).resolves.toBe('按速率切换');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('keeps key failover inside the configured service rate bucket', async () => {
        vi.useFakeTimers();
        mocks.config.model.mock = 'multi-key-service-scheduler';
        mocks.config.apiKeys.mock = ['fixture-service-first', 'fixture-service-second'];
        mocks.config.translationRequestsPerSecond = 0;
        mocks.config.serviceRequestLimits = {
            mock: {enabled: true, limits: {maxConcurrentTranslations: 6, translationRequestsPerSecond: 1, translationRequestsPerMinute: 0}},
        };
        mocks.service.mockRejectedValueOnce(Object.assign(new Error('HTTP 429'), {statusCode: 429})).mockResolvedValue('服务限流切换');
        const result = translateWithCache({origin: 'service-rate guarded', requestTimeoutMs: 10_000, useCache: false});
        await flushMicrotasks(60);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(result).resolves.toBe('服务限流切换');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it.each(['chromeTranslator', 'localTranslation'] as const)('%s 默认豁免全局 HTTP RPS/RPM 限流，但显式启用服务限流时仍严格生效', async (service) => {
        vi.useFakeTimers();
        mocks.config.service = service;
        mocks.config.translationRequestsPerSecond = 1;
        mocks.config.translationRequestsPerMinute = 1;
        mocks.service.mockImplementation(async (message: {origin: string}) => `译:${message.origin}`);

        await expect(translateWithCache({origin: 'first on-device paragraph', requestTimeoutMs: 10_000, useCache: false}))
            .resolves.toBe('译:first on-device paragraph');
        await expect(translateWithCache({origin: 'second on-device paragraph', requestTimeoutMs: 10_000, useCache: false}))
            .resolves.toBe('译:second on-device paragraph');
        expect(mocks.service).toHaveBeenCalledTimes(2);

        mocks.service.mockClear();
        mocks.config.serviceRequestLimits = {
            [service]: {
                enabled: true,
                limits: {maxConcurrentTranslations: 6, translationRequestsPerSecond: 1, translationRequestsPerMinute: 0},
            },
        };
        await expect(translateWithCache({origin: 'explicit limit first', requestTimeoutMs: 10_000, useCache: false}))
            .resolves.toBe('译:explicit limit first');
        const second = translateWithCache({origin: 'explicit limit second', requestTimeoutMs: 10_000, useCache: false});
        await flushMicrotasks(60);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(second).resolves.toBe('译:explicit limit second');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('localTranslation 显式启用模型级限流时按模型速率排队', async () => {
        vi.useFakeTimers();
        mocks.config.service = 'localTranslation';
        mocks.config.model.localTranslation = 'nllb-200-distilled-600M';
        mocks.config.translationRequestsPerSecond = 0;
        mocks.config.modelRequestLimits = {
            localTranslation: {
                'nllb-200-distilled-600M': {
                    enabled: true,
                    limits: {maxConcurrentTranslations: 6, translationRequestsPerSecond: 1, translationRequestsPerMinute: 0},
                },
            },
        };
        mocks.service.mockImplementation(async (message: {origin: string}) => `译:${message.origin}`);

        await expect(translateWithCache({origin: 'model limit first', requestTimeoutMs: 10_000, useCache: false}))
            .resolves.toBe('译:model limit first');
        const second = translateWithCache({origin: 'model limit second', requestTimeoutMs: 10_000, useCache: false});
        await flushMicrotasks(60);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(second).resolves.toBe('译:model limit second');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('keeps simultaneous simplified and traditional requests separate and reuses only matching script aliases', async () => {
        const simplified = deferred<string>();
        const traditional = deferred<string>();
        mocks.service.mockImplementation((message) => message.targetLanguage === 'zh-Hans' ? simplified.promise : traditional.promise);
        const hans = translateWithCache({origin: 'The network settings', sourceLanguage: 'en', targetLanguage: 'zh-CN'});
        const hant = translateWithCache({origin: 'The network settings', sourceLanguage: 'en', targetLanguage: 'zh-TW'});
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledTimes(2));
        expect(mocks.service.mock.calls.map(([message]) => message.targetLanguage)).toEqual(['zh-Hans', 'zh-Hant']);
        simplified.resolve('网络设置');
        traditional.resolve('網路設定');
        await expect(hans).resolves.toBe('网络设置');
        await expect(hant).resolves.toBe('網路設定');
        await expect(translateWithCache({origin: 'The network settings', sourceLanguage: 'en', targetLanguage: 'zh-HK'})).resolves.toBe('網路設定');
        await expect(translateWithCache({origin: 'The network settings', sourceLanguage: 'en', targetLanguage: 'zh-SG'})).resolves.toBe('网络设置');
        expect(mocks.service).toHaveBeenCalledTimes(2);
        await expect(translateWithCache({origin: 'The network settings', sourceLanguage: 'zh-Hans', targetLanguage: 'zh-Hant'})).resolves.toBe('網路設定');
        await expect(translateWithCache({origin: 'The network settings', sourceLanguage: 'zh-Hant', targetLanguage: 'zh-Hans'})).resolves.toBe('网络设置');
        expect(mocks.service).toHaveBeenCalledTimes(4);
    });
    beforeEach(async () => {
        planBuild.enabled = false;
        vi.resetAllMocks();
        mocks.cacheStore.clear();
        mocks.aiSdkServices.clear();
        mocks.aiSdkServices.add('aiSdk');
        mocks.aiSdkServices.add('brokenAiSdk');
        mocks.aiServices.clear();
        mocks.aiServices.add('ai');
        mocks.aiServices.add('aiSdk');
        mocks.aiServices.add('brokenAiSdk');
        mocks.machineServices.clear();
        ['mock', 'freeTranslation', 'myMemory', 'custom', 'deeplx', 'newapi', 'minimax', 'mimo', 'azureOpenai', 'chromeTranslator']
            .forEach(service => mocks.machineServices.add(service));
        Object.assign(mocks.config, {
            service: 'mock',
            disabledTranslationServices: [],
            from: 'auto',
            to: 'zh-Hans',
            useCache: true,
            enableAIContext: false,
            aiRequestTimeoutMs: undefined,
            nativeBatchTranslationEnabled: {},
            maxConcurrentTranslations: 6,
            translationRequestsPerSecond: 0,
            translationRequestsPerMinute: 0,
            proxy: {},
            custom: '',
            deeplApiPlan: 'free',
            deeplx: '',
            newApiUrl: '',
            minimaxBillingPlan: 'payg',
            minimaxRegion: 'cn',
            mimoBillingPlan: 'payg',
            mimoRegion: 'cn',
            azureOpenaiEndpoint: '',
            customBody: {},
            customHeaders: {},
            system_role: {},
            user_role: {},
            deepseekApiType: 'auto',
            deepseekThinkingMode: 'disabled',
            modelThinking: {},
            freeTranslationOrder: undefined,
            freeTranslationTimeoutMs: undefined,
            freeTranslationCooldownMs: undefined,
            myMemoryEmail: undefined,
            serviceRequestLimits: {},
            modelRequestLimits: {},
        });
        mocks.config.model = {
            mock: 'mock-model',
            ai: 'ai-model',
            aiSdk: 'ai-sdk-model',
            azureOpenai: 'azure-openai-model',
            chromeTranslator: '',
            brokenAiSdk: 'broken-ai-sdk-model',
            custom: 'custom-model',
            deeplx: 'deeplx-model',
            newapi: 'newapi-model',
            minimax: 'minimax-model',
            mimo: 'mimo-model',
        };
        mocks.config.customModel = {};
        mocks.config.token = {};
        mocks.config.apiKeys = {};
        mocks.service.mockResolvedValue('默认译文');
        mocks.getMissingCredentialMessage.mockReturnValue(null);
        mocks.endpointResolver.mockImplementation((serviceName: string, _current?: unknown) => {
            if (serviceName === 'brokenAiSdk') throw new Error('endpoint missing');
            return {endpoint: `https://${serviceName}.endpoint.test`};
        });
        installBroker();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('仅缓存完整有效的行内代码译文，独立于普通文本并支持清理', async () => {
        const {source, translated} = inlineCodeFixture();
        const request = {origin: source, enableAIContext: false, validateInlineCodeTranslation: true};
        mocks.service.mockResolvedValue(translated);
        await expect(translateWithCache(request)).resolves.toBe(translated);
        await expect(translateWithCache(request)).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(translationCacheIdentities().every(identity => identity.requestMode === 'inline-code-v1')).toBe(true);
        await expect(translateWithCache({origin: source, enableAIContext: false})).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(translationCacheIdentities().some(identity => identity.requestMode === 'single')).toBe(true);
        await clearTranslationCache();
        await expect(translateWithCache(request)).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledTimes(3);
    });

    it.each(['missing', 'duplicate', 'reordered', 'unknown', 'normalized-marker', 'empty-slot', 'echo', 'punctuation'] as const)(
        '行内代码协议不缓存 %s 损坏或未译响应', async kind => {
            const {a, b, source, translated} = inlineCodeFixture();
            const invalid = {
                missing: translated.replace(b, ''), duplicate: translated + a,
                reordered: translated.replace(a, '__TEMP__').replace(b, a).replace('__TEMP__', b),
                unknown: translated + '__FRCODE_unknown__', 'empty-slot': `变量 ${a}  ${b} 不同。`,
                'normalized-marker': translated + ` FRCODE ${a.slice('__FRCODE_'.length, '__FRCODE_'.length + 16)} 0`,
                echo: source, punctuation: source.replace('sensitive.', 'sensitive。'),
            }[kind];
            mocks.service.mockResolvedValue(invalid);
            await translateWithCache({origin: source, enableAIContext: false, validateInlineCodeTranslation: true}).catch(() => undefined);
            expect(mocks.cacheSet).not.toHaveBeenCalled();
        },
    );

    it('损坏的行内代码缓存必须作为未命中重取，关闭缓存不会读写', async () => {
        const {source, translated} = inlineCodeFixture();
        const request = {origin: source, enableAIContext: false, validateInlineCodeTranslation: true};
        mocks.service.mockResolvedValue(translated);
        mocks.cacheGet.mockResolvedValueOnce('污染的缓存');
        await expect(translateWithCache(request)).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(mocks.cacheSet).toHaveBeenCalledOnce();
        mocks.service.mockClear(); mocks.cacheGet.mockClear(); mocks.cacheSet.mockClear();
        await expect(translateWithCache({...request, useCache: false})).resolves.toBe(translated);
        await expect(translateWithCache({...request, useCache: false})).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheGet).not.toHaveBeenCalled(); expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('直接 broker 调用也拒绝非法行内代码请求形态', async () => {
        const {source} = inlineCodeFixture();
        const invalid = [
            {origin: [source], enableAIContext: false}, {origin: 'ordinary', enableAIContext: false},
            {origin: source, enableAIContext: true}, {origin: source, enableAIContext: false, validateTranslationSlots: true},
            {origin: source, enableAIContext: false, aiMultiSegment: true}, {origin: source, enableAIContext: false, documentBatch: true},
            {origin: source, enableAIContext: false, pageContext: 'other page'},
            {origin: source, enableAIContext: false, discourseContext: 'private evidence'},
            {origin: source, enableAIContext: false, subtitleContext: 'private neighbor'},
            {origin: source, enableAIContext: false, glossaryContext: 'document' as const},
        ];
        for (const message of invalid) await expect(translateWithCache({...message, validateInlineCodeTranslation: true})).rejects.toThrow('行内代码翻译请求格式无效');
        await expect(translateWithCache(attachTranslationImageInput({origin: source, enableAIContext: false,
            validateInlineCodeTranslation: true}, 'data:image/png;base64,AAAA'))).rejects.toThrow('行内代码翻译请求格式无效');
        await expect(translateWithCache(attachTranslationGlossaryContext({origin: source, enableAIContext: false,
            validateInlineCodeTranslation: true}, {context: 'document'}))).rejects.toThrow('行内代码翻译请求格式无效');
        await expect(translateWithCache({origin: source, validateInlineCodeTranslation: 'true'} as unknown as TranslationRequestMessage))
            .rejects.toThrow('validateInlineCodeTranslation 必须是布尔值');
        expect(mocks.service).not.toHaveBeenCalled();
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('行内代码请求允许显式或内部默认的网页术语上下文', async () => {
        const {source, translated} = inlineCodeFixture();
        const request = {origin: source, enableAIContext: false, validateInlineCodeTranslation: true, useCache: false};
        mocks.service.mockResolvedValue(translated);
        await expect(translateWithCache({...request, glossaryContext: 'page'})).resolves.toBe(translated);
        await expect(translateWithCache(attachTranslationGlossaryContext({...request}, {context: 'page'}))).resolves.toBe(translated);
        await expect(translateWithCache(attachTranslationGlossaryContext({...request}, {}))).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledTimes(3);
    });

    it('行内代码缓存清理使在途旧请求的迟到结果不可写回', async () => {
        const {source, translated} = inlineCodeFixture();
        const request = {origin: source, enableAIContext: false, validateInlineCodeTranslation: true};
        const pending = deferred<string>();
        mocks.service.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(translated);
        const old = translateWithCache(request);
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledOnce());
        await clearTranslationCache();
        pending.resolve(translated);
        await expect(old).resolves.toBe(translated);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
        await expect(translateWithCache(request)).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).toHaveBeenCalledOnce();
    });

    it('行内代码相同在途请求由独立等待者共享，取消等待者不取消其他消费者', async () => {
        const {source, translated} = inlineCodeFixture();
        const request = {origin: source, enableAIContext: false, validateInlineCodeTranslation: true};
        const pending = deferred<string>();
        mocks.service.mockReturnValueOnce(pending.promise);
        const ownerController = new AbortController();
        const owner = translateWithCache(attachTranslationRequestControl({...request}, {
            signal: ownerController.signal, ownershipKey: 'inline-cache-owner',
        }));
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledOnce());
        const controller = new AbortController();
        const waiter = translateWithCache(attachTranslationRequestControl({...request}, {
            signal: controller.signal, ownershipKey: 'inline-cache-owner',
        }));
        await flushMicrotasks();
        controller.abort();
        await expect(waiter).rejects.toMatchObject({name: 'AbortError'});
        pending.resolve(translated);
        await expect(owner).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledOnce();
    });

    it('行内代码首个独立请求取消时不终止后续不同所有者请求并共享单次上游调用', async () => {
        const {source, translated} = inlineCodeFixture();
        const request = {origin: source, enableAIContext: false, validateInlineCodeTranslation: true};
        const first = deferred<string>();
        const signals: AbortSignal[] = [];
        mocks.service.mockImplementation((message: {abortSignal: AbortSignal}) => {
            signals.push(message.abortSignal);
            return first.promise;
        });
        const ownerController = new AbortController(), followerController = new AbortController();
        const owner = translateWithCache(attachTranslationRequestControl({...request}, {
            signal: ownerController.signal, ownershipKey: 'inline-cache-first',
        }));
        const ownerOutcome = owner.catch(error => error);
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledTimes(1));
        const follower = translateWithCache(attachTranslationRequestControl({...request}, {
            signal: followerController.signal, ownershipKey: 'inline-cache-second',
        }));
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(1);
        ownerController.abort();
        expect(await ownerOutcome).toMatchObject({name: 'AbortError'});
        expect(signals[0]!.aborted).toBe(false);
        first.resolve(translated);
        await expect(follower).resolves.toBe(translated);
        expect(mocks.cacheSet).toHaveBeenCalledOnce();
        expect(followerController.signal.aborted).toBe(false);
    });

    it('行内代码缓存隔离服务、源语言与目标语言配置', async () => {
        const {source, translated} = inlineCodeFixture();
        const request = {origin: source, enableAIContext: false, validateInlineCodeTranslation: true,
            serviceOverride: 'mock', sourceLanguage: 'en', targetLanguage: 'zh-Hans'};
        mocks.service.mockResolvedValue(translated);
        await expect(translateWithCache(request)).resolves.toBe(translated);
        await expect(translateWithCache({...request, sourceLanguage: 'fr'})).resolves.toBe(translated);
        await expect(translateWithCache({...request, targetLanguage: 'zh-Hant'})).resolves.toBe(translated);
        await expect(translateWithCache({...request, serviceOverride: 'deeplx'})).resolves.toBe(translated);
        await expect(translateWithCache(request)).resolves.toBe(translated);
        expect(mocks.service).toHaveBeenCalledTimes(4);
        const identities = translationCacheIdentities();
        expect(identities.every(identity => identity.requestMode === 'inline-code-v1')).toBe(true);
        expect(new Set(identities.map(identity => JSON.stringify(identity))).size).toBe(4);
    });

    it('isolates ordered anonymous routes while ignoring credentials and private endpoints', async () => {
        mocks.config.service = 'freeTranslation';
        const policy = mocks.config as typeof mocks.config & {freeTranslationOrder: string[]};
        policy.freeTranslationOrder = ['myMemory', 'microsoft'];
        mocks.service.mockResolvedValue('first provider translation');
        await translateWithCache({origin: 'same source'});
        await translateWithCache({origin: 'same source'});
        expect(mocks.service).toHaveBeenCalledTimes(1);
        policy.freeTranslationOrder = ['microsoft', 'myMemory'];
        await translateWithCache({origin: 'same source'});
        expect(mocks.service).toHaveBeenCalledTimes(2);
        mocks.config.deeplx = 'https://private.example/translate';
        mocks.config.proxy = {deeplx: 'https://private.example/proxy'};
        await translateWithCache({origin: 'same source', context: 'not used by anonymous APIs'});
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(translationCacheIdentities().at(-1)).toMatchObject({freeTranslationPolicy: {
            version: 4, mode: 'balanced', order: ['microsoft', 'myMemory'],
        }});
        delete (policy as Partial<typeof policy>).freeTranslationOrder;
    });

    it.each([false, true])('separates pre-validation document caches without clearing page caches, batch=%s', async batch => {
        const source = 'Choose <g1>Document translation</g1> from the menu to open and read the file.';
        const oldTranslation = '从菜单选择 <g1>Document translation</g1> 打开并阅读文件。';
        const translation = '从菜单选择 <g1>文档翻译</g1> 打开并阅读文件。';
        const request = (glossaryContext: 'page' | 'document'): TranslationRequestMessage => batch
            ? {origin: [source], glossaryContext} : {origin: source, glossaryContext};
        const previous = batch ? [oldTranslation] : oldTranslation;
        const updated = batch ? [translation] : translation;
        mocks.service.mockResolvedValueOnce(previous).mockResolvedValueOnce(updated);
        // 旧文档契约没有内容政策字段；没有自动字面量的同源 page 请求复现该身份。
        await expect(translateWithCache(request('page'))).resolves.toEqual(previous);
        const oldIdentities = translationCacheIdentities().map(identity => ({...identity}));
        expect(oldIdentities.every(identity => !('documentTranslationPolicy' in identity))).toBe(true);
        const oldRecords = [...mocks.cacheStore.entries()];
        await expect(translateWithCache(request('document'))).resolves.toEqual(updated);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        const newIdentities = translationCacheIdentities().slice(oldIdentities.length);
        expect(newIdentities.every(identity => JSON.stringify(identity.documentTranslationPolicy) === '{"version":3}')).toBe(true);
        await expect(translateWithCache(request('document'))).resolves.toEqual(updated);
        await expect(translateWithCache(request('page'))).resolves.toEqual(previous);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        for (const [key, value] of oldRecords) expect(mocks.cacheStore.get(key)).toBe(value);
    });

    it.each([
        ['freeTranslation', false], ['freeTranslation', true],
        ['myMemory', false], ['myMemory', true],
    ] as const)('%s 的 MyMemory 邮箱变更隔离在途执行并复用成功缓存，批量=%s', async (service, batch) => {
        const policy = mocks.config as typeof mocks.config & {myMemoryEmail?: string; freeTranslationOrder?: string[]};
        Object.assign(policy, {service, myMemoryEmail: '', freeTranslationOrder: ['myMemory']});
        const request: TranslationRequestMessage = batch ? {origin: ['same source']} : {origin: 'same source'};
        const translated = batch ? ['新邮箱译文'] : '新邮箱译文';
        const previous = deferred<string | string[]>();
        mocks.service.mockImplementation(message => {
            const current = getTranslationProviderConfig(message, mocks.config as never);
            return current.myMemoryEmail === 'reader@example.com' ? Promise.resolve(translated) : previous.promise;
        });
        const oldRequest = translateWithCache(request).catch(error => error);
        await flushMicrotasks();
        policy.myMemoryEmail = 'reader@example.com';
        const newRequest = translateWithCache(request).catch(error => error);
        await flushMicrotasks();
        previous.reject(new Error('旧匿名额度已用尽'));
        expect(await oldRequest).toBeInstanceOf(Error);
        expect(await newRequest).toEqual(translated);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        policy.myMemoryEmail = 'another@example.com';
        await expect(translateWithCache(request)).resolves.toEqual(translated);
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it.each(['freeTranslationTimeoutMs', 'freeTranslationCooldownMs'] as const)('免费链 %s 变更不共享旧等待策略的在途失败', async field => {
        Object.assign(mocks.config, {service: 'freeTranslation', useCache: false, [field]: 1_000});
        const previous = deferred<string>();
        mocks.service.mockImplementation(message => {
            const current = getTranslationProviderConfig(message, mocks.config as never);
            return current[field] === 5_000 ? Promise.resolve('新策略译文') : previous.promise;
        });
        const oldRequest = translateWithCache({origin: 'same source'}).catch(error => error);
        await flushMicrotasks();
        Object.assign(mocks.config, {[field]: 5_000});
        const newRequest = translateWithCache({origin: 'same source'}).catch(error => error);
        await flushMicrotasks();
        previous.reject(new Error('旧策略执行失败'));
        expect(await oldRequest).toBeInstanceOf(Error);
        expect(await newRequest).toBe('新策略译文');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('trusted document batch intent isolates pending execution while preserving reusable item caches', async () => {
        Object.assign(mocks.config, {service: 'freeTranslation', useCache: false});
        const grouped = deferred<string[]>(), scalar = deferred<string[]>();
        mocks.service.mockImplementation(message => message.documentBatch === true ? grouped.promise : scalar.promise);
        const documentRequest = (documentBatch: boolean) => attachTranslationGlossaryContext({
            origin: ['First source', 'Second source'], glossaryContext: 'document' as const, documentBatch,
        }, {context: 'document'});
        const mutable = documentRequest(true);
        const first = translateWithCache(mutable);
        mutable.documentBatch = false;
        const second = translateWithCache(documentRequest(false));
        const third = translateWithCache(documentRequest(true));
        await flushMicrotasks(80);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls.map(call => call[0].documentBatch)).toEqual([true, undefined]);
        grouped.resolve(['分组一', '分组二']); scalar.resolve(['单段一', '单段二']);
        await expect(first).resolves.toEqual(['分组一', '分组二']);
        await expect(third).resolves.toEqual(['分组一', '分组二']);
        await expect(second).resolves.toEqual(['单段一', '单段二']);
        const identities = translationCacheIdentities();
        expect(identities[0]).toEqual(identities[1]);
        expect(identities.every(identity => JSON.stringify(identity.documentTranslationPolicy) === '{"version":3}')).toBe(true);
        mocks.config.useCache = true;
        mocks.service.mockImplementation(async message => message.origin.map((text: string) => `译:${text}`));
        await translateWithCache(documentRequest(true));
        const calls = mocks.service.mock.calls.length;
        await translateWithCache(documentRequest(false));
        expect(mocks.service).toHaveBeenCalledTimes(calls);
    });

    it('skips single mirror cache writes when documentBatch is true for aiMultiSegment requests', async () => {
        Object.assign(mocks.config, {service: 'ai', useCache: true});
        mocks.service.mockImplementation(async (message: {origin: string}) => message.origin.replaceAll('paragraph', '段落'));
        const sources = ['First long document paragraph for mirror write check.', 'Second long document paragraph for mirror write check.'];
        const docRequest = attachTranslationGlossaryContext({
            origin: sources, glossaryContext: 'document' as const, aiMultiSegment: true, documentBatch: true,
        }, {context: 'document'});
        await expect(translateWithCache(docRequest)).resolves.toEqual(sources.map(text => text.replaceAll('paragraph', '段落')));
        const docIdentities = translationCacheIdentities();
        expect(docIdentities.some(item => item.requestMode === 'ai-multi-segment')).toBe(true);
        expect(docIdentities.some(item => item.requestMode === 'single')).toBe(false);

        await mocks.cacheClear();
        mocks.buildTranslationCacheKey.mockClear();
        const webSources = ['First long web paragraph for mirror write check.', 'Second long web paragraph for mirror write check.'];
        await expect(translateWithCache({origin: webSources, aiMultiSegment: true})).resolves.toEqual(webSources.map(text => text.replaceAll('paragraph', '段落')));
        const webIdentities = translationCacheIdentities();
        expect(webIdentities.some(item => item.requestMode === 'ai-multi-segment')).toBe(true);
        expect(webIdentities.some(item => item.requestMode === 'single')).toBe(true);
    });

    it.each(['page', 'document'] as const)('untrusted %s payload cannot enable document batch execution', async glossaryContext => {
        mocks.config.service = 'freeTranslation';
        mocks.service.mockResolvedValue(['合格译文']);
        await translateWithCache({origin: ['Readable source'], glossaryContext, documentBatch: true});
        expect(mocks.service.mock.calls[0]![0]).not.toHaveProperty('documentBatch');
    });

    it.each(['freeTranslation', 'myMemory'])('%s 在途去重归一默认值且忽略实际不用的 Key 与代理', async service => {
        Object.assign(mocks.config, {service, useCache: false});
        const pending = deferred<string>();
        mocks.service.mockReturnValue(pending.promise);
        const first = translateWithCache({origin: 'same source'});
        await flushMicrotasks();
        Object.assign(mocks.config, {
            freeTranslationTimeoutMs: 5_000,
            freeTranslationCooldownMs: 60_000,
            myMemoryEmail: '  ',
            token: {[service]: 'saved-key'},
            proxy: {[service]: 'https://private.example/proxy', deeplx: 'https://private.example/deeplx'},
            deeplx: 'https://private.example/translate',
        });
        const second = translateWithCache({origin: 'same source'});
        await flushMicrotasks();
        pending.resolve('共享译文');
        await expect(Promise.all([first, second])).resolves.toEqual(['共享译文', '共享译文']);
        expect(mocks.service).toHaveBeenCalledTimes(1);
    });

    it('未启用 MyMemory 的免费链不因邮箱变化拆分在途请求', async () => {
        Object.assign(mocks.config, {service: 'freeTranslation', freeTranslationOrder: ['microsoft']});
        const pending = deferred<string>();
        mocks.service.mockReturnValue(pending.promise);
        const first = translateWithCache({origin: 'same source'});
        await flushMicrotasks();
        Object.assign(mocks.config, {myMemoryEmail: 'reader@example.com'});
        const second = translateWithCache({origin: 'same source'});
        await flushMicrotasks();
        pending.resolve('共享译文');
        await expect(Promise.all([first, second])).resolves.toEqual(['共享译文', '共享译文']);
        expect(mocks.service).toHaveBeenCalledTimes(1);
    });

    it('圈选事务携带可信配置快照时沿用OCR开始前的服务模型与提示，忽略同名字符串伪造', async () => {
        mocks.config.service = 'ai';
        const snapshot = createTranslationProviderConfigSnapshot({...mocks.config,
            system_role: {...mocks.config.system_role, ai: 'frozen-area-prompt'},
            model: {...mocks.config.model, ai: 'frozen-area-model'},
        });
        mocks.config.service = 'mock';
        mocks.service.mockResolvedValue('translated');
        await translateWithCache(attachTranslationProviderConfig({origin: 'ocr text', useCache: false}, snapshot));
        const providerRequest = mocks.service.mock.calls[0][0];
        expect(getTranslationProviderConfig(providerRequest, snapshot).system_role.ai).toBe('frozen-area-prompt');
        expect(translationCacheIdentities().at(-1)).toMatchObject({service: 'ai', model: 'frozen-area-model'});
        await translateWithCache({origin: 'second text', useCache: false, TRANSLATION_PROVIDER_CONFIG: snapshot} as any);
        expect(translationCacheIdentities().at(-1)?.service).toBe('mock');
    });

    it('附着快照经过 ready 等待和配置变化仍使用原模型、凭据与嵌套规则，不复制丢弃的 fallback', async () => {
        const measured = measuredProviderConfig();
        const {current} = measured;
        const snapshot = createTranslationProviderConfigSnapshot(current);
        measured.reset();
        const ready = deferred<void>();
        installBroker(undefined, ready.promise, true, undefined, current);
        mocks.service.mockResolvedValue('可信快照译文');
        const result = translateWithCache(attachTranslationProviderConfig({origin: 'Frozen source', useCache: false}, snapshot));
        await flushMicrotasks();
        expect(measured.reads()).toBe(0);
        expect(mocks.service).not.toHaveBeenCalled();
        current.model.mock = 'live-model';current.token.mock = 'changed-key';current.system_role.mock = 'live-prompt';
        current.glossaryLibraries[0].entries[0].target = '已修改';
        ready.resolve();

        await expect(result).resolves.toBe('可信快照译文');
        expect(measured.reads()).toBe(0);
        expect(mocks.service).toHaveBeenCalledOnce();
        const used = getTranslationProviderConfig(mocks.service.mock.calls[0][0], current);
        expect(used).toMatchObject({model: {mock: 'frozen-count-model'}, token: {mock: 'fixture-count-key'}, system_role: {mock: 'frozen-count-prompt'}});
        expect(used.glossaryLibraries).toBe(snapshot.glossaryLibraries);
        expect(used.glossaryLibraries![0].entries[0].target).toBe('术语0');
        expect(Object.isFrozen(used.glossaryLibraries![0].entries[0])).toBe(true);
        expect(translationCacheIdentities().at(-1)).toMatchObject({model: 'frozen-count-model', sourceText: 'Frozen source'});
    });

    it('无附着公开请求在 ready 后仅复制一次，每个新请求读取新配置且 provider 与缓存身份一致', async () => {
        const measured = measuredProviderConfig();
        const {current, entryCount} = measured;
        const ready = deferred<void>();
        installBroker(undefined, ready.promise, true, undefined, current);
        mocks.service.mockResolvedValue('公开请求译文');
        const result = translateWithCache({origin: 'Public source', useCache: false});
        await flushMicrotasks();
        expect(measured.reads()).toBe(0);
        current.model.mock = 'ready-model';current.token.mock = 'ready-key';
        ready.resolve();
        await expect(result).resolves.toBe('公开请求译文');
        expect(measured.reads()).toBe(entryCount);
        let used = getTranslationProviderConfig(mocks.service.mock.calls[0][0], current);
        expect(used.model.mock).toBe('ready-model');expect(used.token.mock).toBe('ready-key');
        expect(translationCacheIdentities().at(-1)?.model).toBe('ready-model');

        current.model.mock = 'next-model';current.glossaryLibraries[0].entries[0].target = '下一次';
        await expect(translateWithCache({origin: 'Next source', useCache: false})).resolves.toBe('公开请求译文');
        expect(measured.reads()).toBe(entryCount * 2);
        used = getTranslationProviderConfig(mocks.service.mock.calls[1][0], current);
        expect(used.model.mock).toBe('next-model');expect(used.glossaryLibraries![0].entries[0].target).toBe('下一次');
        expect(translationCacheIdentities().at(-1)?.model).toBe('next-model');
    });

    it('真实输入框 handler → broker 仅保留入口必要的一次完整快照复制', async () => {
        const measured = measuredProviderConfig();
        const {current, entryCount} = measured;
        installBroker(undefined, Promise.resolve(), true, undefined, current);
        mocks.service.mockResolvedValue('输入框译文');
        const handler = createInputBoxTranslationHandler({ready: Promise.resolve(), getConfig: () => current, translate: translateWithCache});
        await expect(handler.handle({type: 'inputBoxTranslation', text: 'Input source', targetLang: 'zh-Hans'}))
            .resolves.toEqual({success: true, translatedText: '输入框译文'});
        console.info(JSON.stringify({lazyFallbackOperationEvidence: 'input-handler-to-broker', entries: entryCount,
            entryCopies: measured.reads(), providerCalls: mocks.service.mock.calls.length}));
        expect(measured.reads()).toBe(entryCount);
        expect(mocks.service).toHaveBeenCalledOnce();
        const used = getTranslationProviderConfig(mocks.service.mock.calls[0][0], current);
        expect(used.model.mock).toBe('frozen-count-model');expect(used.token.mock).toBe('fixture-count-key');
        expect(translationCacheIdentities().at(-1)).toMatchObject({model: used.model.mock, sourceText: 'Input source'});
    });

    it.each([false, true])('ready 等待中取消不会构造 fallback 或执行 provider，附着=%s', async attached => {
        const measured = measuredProviderConfig();
        const {current} = measured;
        const snapshot = createTranslationProviderConfigSnapshot(current);
        measured.reset();
        const ready = deferred<void>();
        const controller = new AbortController();
        installBroker(undefined, ready.promise, true, undefined, current);
        const message = attachTranslationRequestControl({origin: 'Cancelled ready source', useCache: false},
            {signal: controller.signal, ownershipKey: 'count:ready-cancel'});
        if (attached) attachTranslationProviderConfig(message, snapshot);
        const result = translateWithCache(message);
        const rejected = expect(result).rejects.toMatchObject({name: 'AbortError'});
        await flushMicrotasks();controller.abort();await rejected;
        ready.resolve();await flushMicrotasks();
        expect(measured.reads()).toBe(0);
        expect(mocks.service).not.toHaveBeenCalled();
        expect(mocks.buildTranslationCacheKey).not.toHaveBeenCalled();
    });

    it('reuses persisted single cache entries, including successful unchanged results', async () => {
        mocks.service.mockResolvedValueOnce('共享译文');
        await expect(translateWithCache({origin: 'Readable source'})).resolves.toBe('共享译文');
        await expect(translateWithCache({origin: 'Readable source'})).resolves.toBe('共享译文');

        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(mocks.cacheSet).toHaveBeenCalledTimes(1);
        expect(mocks.cacheGet).toHaveBeenCalledTimes(2);

        await clearTranslationCache();
        vi.clearAllMocks();
        mocks.service.mockResolvedValueOnce('Same');
        await expect(translateWithCache({origin: 'Same'})).resolves.toBe('Same');
        await expect(translateWithCache({origin: 'Same'})).resolves.toBe('Same');
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.cacheSet).toHaveBeenCalledWith(expect.any(String), 'Same');

        await clearTranslationCache();
        mocks.service.mockResolvedValueOnce('Same');
        await expect(translateWithCache({origin: 'Same'})).resolves.toBe('Same');
        expect(mocks.service).toHaveBeenCalledTimes(2);

        await clearTranslationCache();
        vi.clearAllMocks();
        mocks.service.mockResolvedValueOnce('');
        await expect(translateWithCache({origin: 'Empty'})).rejects.toMatchObject({code: 'TRANSLATION_SLOT_RESPONSE_INVALID'});

        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it.each([
        {service: 'mock', batch: false},
        {service: 'google', batch: true},
        {service: 'ai', batch: true},
    ])('图片文字经真实 broker 使用 $service 时接受原文，保留其他译文与重复位置并复用缓存', async ({service, batch}) => {
        const origin = 'This English sentence still needs a Chinese translation.';
        const changed = 'Please read the complete instructions before you start the application.';
        const translated = '启动应用前，请阅读完整说明。';
        mocks.machineServices.add(service);
        mocks.config.enableAIContext = false;
        mocks.service.mockImplementation(async (request: {origin: string | string[]}) => {
            const translate = (text: string) => text === origin ? `  ${origin}\u200b  ` : translated;
            return Array.isArray(request.origin) ? request.origin.map(translate) : translate(request.origin);
        });
        const handler = createImageTranslationBackgroundHandlers({
            assertLanguagesDownloaded: async () => {}, translateImage: async () => ({}), fetchImage: async () => '',
            getTranslationService: () => service, supportsBatchTranslation: () => batch,
            translateTexts: request => translateWithCache(request),
            downloadLanguages: async () => {}, markLanguagesDownloaded: async () => [],
        }).find(handler => handler.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!;
        const message = {type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: [origin, changed, origin]};
        const expected = {success: true, translations: [`  ${origin}\u200b  `, translated, `  ${origin}\u200b  `]};
        await expect(handler.handle(message)).resolves.toEqual(expected);
        expect(mocks.service).toHaveBeenCalledTimes(batch ? 1 : 2);
        await flushMicrotasks();
        expect(translationCacheIdentities().every(identity => identity.unchangedResultPolicy === 1)).toBe(true);
        mocks.service.mockClear();
        await expect(handler.handle(message)).resolves.toEqual(expected);
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('图片 AI 邻文真正到达 provider，跳过摘要并按 v1 篇章协议去抖缓存，重译保留位置语境，关闭开关后恢复数组路径', async () => {
        mocks.config.service = 'aiSdk'; mocks.config.enableAIContext = true;
        mocks.config.from = 'en'; mocks.config.to = 'zh-Hans';
        mocks.service.mockImplementation(async (request: {origin:string|string[];pageContext?:string}) => {
            if (Array.isArray(request.origin)) return request.origin.map(()=> '无上下文的译文。');
            const reference = JSON.parse(request.pageContext!.match(/<discourse_evidence>\n([\s\S]*?)\n<\/discourse_evidence>/u)![1]);
            return request.origin === 'RIGHT.'
                ? reference.position === 'region:6' || reference.evidence[0].source.startsWith('IS THE ANSWER') ? '没错。' : '右边。'
                : '这是当前图中文字的译文。';
        });
        const handler = createImageTranslationBackgroundHandlers({
            assertLanguagesDownloaded:async()=>{},translateImage:async()=>({}),fetchImage:async()=>'',
            getTranslationService:()=> 'aiSdk',supportsBatchTranslation:()=>true,isTextContextEnabled:()=>mocks.config.enableAIContext,
            translateTexts:request=>translateWithCache(request),downloadLanguages:async()=>{},markLanguagesDownloaded:async()=>[],
        }).find(handler=>handler.type===IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!;
        const texts = ['TURN TOWARD THE EAST.','RIGHT.','THE EXIT IS BESIDE THE DOOR.','LATER AT THE QUIZ.','IS YOUR ANSWER CORRECT?','RIGHT.'];
        const message = {type:IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,texts,title:'Do not use the unrelated page title as image reference'};
        const result = await handler.handle(message) as {success:boolean;translations:string[]};
        expect(result).toMatchObject({success:true}); expect(result.translations[1]).toBe('右边。'); expect(result.translations[5]).toBe('右边。');
        expect(mocks.service).toHaveBeenCalledTimes(new Set(texts).size);
        for (const [request] of mocks.service.mock.calls) {
            expect(typeof request.origin).toBe('string'); expect(request.summaryPrompt).toBeUndefined();
            expect(request.pageContext).not.toContain(message.title);
            const reference = JSON.parse(request.pageContext.match(/<discourse_evidence>\n([\s\S]*?)\n<\/discourse_evidence>/u)![1]);
            expect(reference).toMatchObject({version:1,section:'image-ocr',position:expect.stringMatching(/^region:[1-6]$/u)});
            expect(reference.evidence.length).toBeGreaterThan(0);
            expect(reference.evidence.every((item:{kind:string;source:string})=>item.kind==='nearby'&&typeof item.source==='string')).toBe(true);
        }
        await flushMicrotasks();
        const repeated = translationCacheIdentities().filter(identity=>identity.sourceText==='RIGHT.');
        expect(repeated).toHaveLength(2); expect(new Set(repeated.map(identity=>identity.pageContext)).size).toBe(1);
        expect(JSON.parse(repeated[0]!.pageContext!.match(/<discourse_evidence>\n([\s\S]*?)\n<\/discourse_evidence>/u)![1]!)).toMatchObject({version:1,section:'image-ocr',evidence:[]});
        mocks.service.mockClear();
        await expect(handler.handle(message)).resolves.toEqual(result); expect(mocks.service).not.toHaveBeenCalled();
        const changed = await handler.handle({...message,texts:['IS THE ANSWER CORRECT?',...texts.slice(1)]}) as typeof result;
        expect(changed.translations[1]).toBe('右边。'); expect(changed.translations[5]).toBe('右边。');
        expect(mocks.service).toHaveBeenCalledOnce();
        mocks.service.mockClear();
        const retranslated = await handler.handle({...message,forceRetranslate:true}) as typeof result;
        expect(retranslated).toMatchObject({success:true}); expect(retranslated.translations[1]).toBe('右边。'); expect(retranslated.translations[5]).toBe('没错。');
        expect(mocks.service).toHaveBeenCalledTimes(texts.length);
        mocks.service.mockClear(); mocks.config.enableAIContext = false;
        const disabled = await handler.handle({...message,enableAIContext:true,discourseContext:'Untrusted public override'} as never) as typeof result;
        expect(disabled.success).toBe(true); expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls[0][0]).toMatchObject({origin:[...new Set(texts)],pageContext:''});
    });

    it('图片原样结果的缓存不改变普通翻译判定，公开同名字段不能放宽校验', async () => {
        const origin = 'This English sentence still needs a Chinese translation.';
        mocks.service.mockResolvedValue(origin);
        await expect(translateWithCache(allowUnchangedTranslationResult({origin}))).resolves.toBe(origin);
        await flushMicrotasks();
        expect(mocks.cacheStore.size).toBe(1);
        await expect(translateWithCache({origin, acceptUnchangedResult: true} as TranslationRequestMessage))
            .rejects.toMatchObject({code: 'UNTRANSLATED_RESPONSE'});
        expect(mocks.service).toHaveBeenCalledTimes(3);
        expect(mocks.cacheStore.size).toBe(1);
    });

    it('图片原样策略与普通请求隔离真实在途传输，同策略等待者仍共用自己的结果', async () => {
        const origin = 'This English sentence still needs a Chinese translation.';
        const imageTransport = deferred<string>(), ordinaryTransport = deferred<string>();
        mocks.service.mockImplementationOnce(() => imageTransport.promise)
            .mockImplementationOnce(() => ordinaryTransport.promise);
        const image = translateWithCache(allowUnchangedTranslationResult({origin}));
        const ordinary = translateWithCache({origin});
        const imageWaiter = translateWithCache(allowUnchangedTranslationResult({origin}));
        let ordinarySettled = false;
        void ordinary.then(() => {ordinarySettled = true;}, () => {ordinarySettled = true;});
        try {
            await flushMicrotasks();
            expect(mocks.service).toHaveBeenCalledTimes(2);
            imageTransport.resolve(origin);
            await expect(image).resolves.toBe(origin);
            await expect(imageWaiter).resolves.toBe(origin);
            await flushMicrotasks();
            expect(ordinarySettled).toBe(false);
            ordinaryTransport.resolve('这句英文仍需要翻译成中文。');
            await expect(ordinary).resolves.toBe('这句英文仍需要翻译成中文。');
            expect(mocks.service).toHaveBeenCalledTimes(2);
        } finally {
            imageTransport.resolve(origin); ordinaryTransport.resolve('这句英文仍需要翻译成中文。');
            await Promise.allSettled([image, ordinary, imageWaiter]);
        }
    });

    it('图片 AI 完整多段协议允许原样槽位，整批成功后可以复用', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = false;
        const origin = ['This English sentence still needs a Chinese translation.', 'Read every instruction before you begin.'];
        mocks.service.mockImplementation(async (request: {origin: string}) => request.origin);
        const request = () => allowUnchangedTranslationResult({origin, aiMultiSegment: true});
        await expect(translateWithCache(request())).resolves.toEqual(origin);
        expect(mocks.service).toHaveBeenCalledOnce();
        await flushMicrotasks();
        await expect(translateWithCache(request())).resolves.toEqual(origin);
        expect(mocks.service).toHaveBeenCalledOnce();
    });

    it('图片错语种恢复返回原文时成功，持续错语种与空白仍失败', async () => {
        const origin = 'This English sentence still needs a Chinese translation.';
        const wrong = 'これは画像の文章とは違う日本語の説明です。設定を確認して再度試してください。';
        mocks.service.mockResolvedValueOnce(wrong).mockResolvedValueOnce(origin);
        await expect(translateWithCache(allowUnchangedTranslationResult({origin, useCache: false}))).resolves.toBe(origin);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        mocks.service.mockResolvedValue(wrong);
        await expect(translateWithCache(allowUnchangedTranslationResult({origin, useCache: false})))
            .rejects.toMatchObject({code: 'WRONG_LANGUAGE_RESPONSE'});
        mocks.service.mockResolvedValue(' \u200b ');
        await expect(translateWithCache(allowUnchangedTranslationResult({origin, useCache: false})))
            .rejects.toMatchObject({code: 'TRANSLATION_SLOT_RESPONSE_INVALID'});
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('重试误返英文原文的单条请求，并修复已持久化的原文缓存', async () => {
        const origin = 'This English sentence still needs a Chinese translation.';
        mocks.service.mockResolvedValueOnce(origin).mockResolvedValueOnce('这句英文仍需要翻译成中文。');
        await expect(translateWithCache({origin})).resolves.toBe('这句英文仍需要翻译成中文。');
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect([...mocks.cacheStore.values()]).toEqual(['这句英文仍需要翻译成中文。']);

        await clearTranslationCache();
        mocks.cacheGet.mockResolvedValueOnce(origin);
        mocks.service.mockResolvedValueOnce('缓存修复后的译文');
        await expect(translateWithCache({origin})).resolves.toBe('缓存修复后的译文');
        expect(mocks.service).toHaveBeenCalledTimes(3);
        expect([...mocks.cacheStore.values()]).toEqual(['缓存修复后的译文']);
    });

    it('重试误返日文的中文请求，且不复用旧日文缓存', async () => {
        const origin = 'There are also restrictions on the first character of this file.';
        const japanese = 'このファイルの最初の文字にも制限があります。簡単にするために、最初の文字として文字を使用できます。';
        mocks.service.mockResolvedValueOnce(japanese).mockResolvedValueOnce('这个文件的首字母也有限制。');
        await expect(translateWithCache({origin})).resolves.toBe('这个文件的首字母也有限制。');
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect([...mocks.cacheStore.values()]).toEqual(['这个文件的首字母也有限制。']);

        await clearTranslationCache();
        mocks.cacheGet.mockResolvedValueOnce(japanese);
        mocks.service.mockResolvedValueOnce('缓存修复后的中文译文');
        await expect(translateWithCache({origin})).resolves.toBe('缓存修复后的中文译文');
        expect(mocks.service).toHaveBeenCalledTimes(3);
        expect([...mocks.cacheStore.values()]).toEqual(['缓存修复后的中文译文']);
    });

    it('服务连续误返整段日文时拒绝展示和缓存', async () => {
        const origin = 'There are also restrictions on the first character of this file.';
        const japanese = 'このファイルの最初の文字にも制限があります。簡単にするために、最初の文字として文字を使用できます。';
        mocks.service.mockResolvedValue(japanese);
        await expect(translateWithCache({origin})).rejects.toMatchObject({
            kind: 'response', code: 'WRONG_LANGUAGE_RESPONSE', retryable: false,
        });
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('英文标签列表连续返回原文时报告失败，不把原文写进缓存', async () => {
        const origin = 'solo, blush, smile, bangs, looking_at_viewer, long_hair, blue_eyes';
        mocks.service.mockResolvedValue(origin);
        await expect(translateWithCache({origin})).rejects.toMatchObject({
            kind: 'response', code: 'UNTRANSLATED_RESPONSE', retryable: false,
        });
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('批量请求只重试误返原文的槽位，保留已成功的译文和合法同文结果', async () => {
        const foreign = 'This English sentence still needs a Chinese translation.';
        mocks.service.mockResolvedValueOnce([foreign, '中文', '已翻译'])
            .mockResolvedValueOnce('英文句子的译文');
        await expect(translateWithCache({origin: [foreign, '中文', 'Other text']}))
            .resolves.toEqual(['英文句子的译文', '中文', '已翻译']);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1][0]).toMatchObject({origin: foreign});
        expect([...mocks.cacheStore.values()]).toEqual(expect.arrayContaining(['英文句子的译文', '中文', '已翻译']));
    });

    it('普通批量请求只重试误返日文的槽位', async () => {
        const origin = 'There are also restrictions on the first character of this file.';
        const japanese = 'このファイルの最初の文字にも制限があります。簡単にするために、最初の文字として文字を使用できます。';
        mocks.service.mockResolvedValueOnce([japanese, '第二段已译成中文。'])
            .mockResolvedValueOnce('这个文件的首字母也有限制。');
        await expect(translateWithCache({origin: [origin, 'The second paragraph is different.']}))
            .resolves.toEqual(['这个文件的首字母也有限制。', '第二段已译成中文。']);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1][0]).toMatchObject({origin});
        expect([...mocks.cacheStore.values()]).not.toContain(japanese);
    });

    it('普通批量在校验后遇到被改写的结果与原文槽时按空串处理', async () => {
        const origins = ['Alpha', 'Beta'] as Array<string | undefined>;
        let providerOrigins: Array<string | undefined> | undefined;
        const originalSome = Array.prototype.some;
        let adjusted = false;
        const someSpy = vi.spyOn(Array.prototype, 'some').mockImplementation(function (
            this: unknown[], callback: (value: unknown, index: number, array: unknown[]) => unknown,
            thisArg?: unknown,
        ): boolean {
            const result = Reflect.apply(originalSome, this, [callback, thisArg]) as boolean;
            if (!adjusted && this.length === 2 && this[0] === '甲' && this[1] === '乙') {
                providerOrigins![0] = undefined;
                Object.defineProperty(this, 0, {configurable: true, get: () => undefined});
                adjusted = true;
            }
            return result;
        });
        mocks.service.mockImplementation((message: {origin: Array<string | undefined>}) => {
            providerOrigins = message.origin;
            return Promise.resolve(['甲', '乙']);
        });
        try {
            await expect(translateWithCache({origin: origins as string[], useCache: false})).resolves.toEqual(['', '乙']);
            expect(adjusted).toBe(true);
        } finally {
            someSpy.mockRestore();
        }
    });

    it('bypasses cache when disabled globally or by request', async () => {
        mocks.service.mockResolvedValue('直连译文');

        mocks.config.useCache = false;
        await expect(translateWithCache({origin: 'A'})).resolves.toBe('直连译文');

        mocks.config.useCache = true;
        await expect(translateWithCache({origin: 'B', useCache: false})).resolves.toBe('直连译文');

        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('关闭缓存仍按完整身份合并同一在途单条和批量请求，并在失败后释放 pending', async () => {
        mocks.config.useCache = false;
        const singleProvider = deferred<string>();
        mocks.service.mockImplementationOnce(() => singleProvider.promise);

        const firstSingle = translateWithCache({origin: 'No-cache pending'});
        const secondSingle = translateWithCache({origin: 'No-cache pending'});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledOnce();
        singleProvider.resolve('共享单条译文');
        await expect(Promise.all([firstSingle, secondSingle]))
            .resolves.toEqual(['共享单条译文', '共享单条译文']);

        mocks.service.mockRejectedValueOnce(new Error('temporary failure'));
        await expect(translateWithCache({origin: 'No-cache retry'})).rejects.toThrow('temporary failure');
        mocks.service.mockResolvedValueOnce('恢复译文');
        await expect(translateWithCache({origin: 'No-cache retry'})).resolves.toBe('恢复译文');

        const batchProvider = deferred<string[]>();
        mocks.service.mockImplementationOnce(() => batchProvider.promise);
        const firstBatch = translateWithCache({origin: ['No-cache A', 'No-cache B']});
        const secondBatch = translateWithCache({origin: ['No-cache A', 'No-cache B']});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(4);
        batchProvider.resolve(['无缓存甲', '无缓存乙']);
        await expect(Promise.all([firstBatch, secondBatch])).resolves.toEqual([
            ['无缓存甲', '无缓存乙'],
            ['无缓存甲', '无缓存乙'],
        ]);
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('内部取消仅释放自己的引用计数，不中止同缓存身份的其他共享调用方', async () => {
        mocks.config.useCache = false;
        const controlledProvider = deferred<string>();
        let controlledSignal: AbortSignal | undefined;
        mocks.service.mockImplementationOnce((message: {abortSignal?: AbortSignal}) => {
            controlledSignal = message.abortSignal;
            return controlledProvider.promise;
        });
        const controller = new AbortController();
        const controlled = translateWithCache(attachTranslationRequestControl({
            origin: 'Owned pending',
            useCache: false,
            requestTimeoutMs: 5_000,
        }, {
            signal: controller.signal,
            ownershipKey: 'image:owned-1',
        }));
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledOnce());

        const ordinary = translateWithCache({
            origin: 'Owned pending',
            useCache: false,
            requestTimeoutMs: 5_000,
        });
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(1);

        controller.abort();
        await expect(controlled).rejects.toMatchObject({name: 'AbortError'});
        expect(controlledSignal?.aborted).toBe(false);

        controlledProvider.resolve('共享译文');
        await expect(ordinary).resolves.toBe('共享译文');
        const identities = translationCacheIdentities();
        expect(identities).toHaveLength(2);
        expect(identities[0]).toEqual(identities[1]);
    });

    it('内部取消在配置水合或缓存读取阶段也立即释放且不启动 provider', async () => {
        const ready = deferred<unknown>();
        installBroker(undefined, ready.promise);
        const readyController = new AbortController();
        const waitingForReady = translateWithCache(attachTranslationRequestControl({
            origin: 'Waiting ready',
            requestTimeoutMs: 5_000,
        }, {
            signal: readyController.signal,
            ownershipKey: 'image:ready',
        }));
        await flushMicrotasks();
        readyController.abort();
        await expect(waitingForReady).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.service).not.toHaveBeenCalled();
        ready.resolve(undefined);

        installBroker();
        const cacheRead = deferred<string | null>();
        mocks.cacheGet.mockImplementationOnce(() => cacheRead.promise);
        const cacheController = new AbortController();
        const waitingForCache = translateWithCache(attachTranslationRequestControl({
            origin: 'Waiting cache',
            requestTimeoutMs: 5_000,
        }, {
            signal: cacheController.signal,
            ownershipKey: 'image:cache',
        }));
        await vi.waitFor(() => expect(mocks.cacheGet).toHaveBeenCalledOnce());
        cacheController.abort();
        await expect(waitingForCache).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.service).not.toHaveBeenCalled();
        cacheRead.resolve(null);
        await flushMicrotasks();
    });

    it.each([
        {label: '单条', origin: 'Shared pending body', result: '共享译文'},
        {label: '批量', origin: ['Shared first body', 'Shared second body'], result: ['第一条译文', '第二条译文']},
    ])('共享$label等待者取消只结束自己的等待，迟到成功不能覆盖取消', async ({origin, result}) => {
        const provider = deferred<string | string[]>();
        let providerSignal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {abortSignal?: AbortSignal}) => {
            providerSignal = message.abortSignal;
            return provider.promise;
        });
        const ownerController = new AbortController();
        const waiterController = new AbortController();
        const request = () => typeof origin === 'string'
            ? {origin, useCache: false, requestTimeoutMs: 5_000}
            : {origin, useCache: false, requestTimeoutMs: 5_000};
        const owner = translateWithCache(attachTranslationRequestControl(request(), {
            signal: ownerController.signal,
            ownershipKey: 'shared-body',
        }));
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledOnce());
        const waiter = translateWithCache(attachTranslationRequestControl(request(), {
            signal: waiterController.signal,
            ownershipKey: 'shared-body',
        }));
        const success = vi.fn();
        const failure = vi.fn();
        const settledWaiter = waiter.then(success, failure);
        await flushMicrotasks();

        waiterController.abort();
        await flushMicrotasks();
        const cancelledBeforeProviderSettled = failure.mock.calls.length === 1;
        expect(providerSignal?.aborted).toBe(false);
        provider.resolve(result);
        await expect(owner).resolves.toEqual(result);
        await settledWaiter;

        expect(cancelledBeforeProviderSettled).toBe(true);
        expect(failure).toHaveBeenCalledWith(expect.objectContaining({name: 'AbortError'}));
        expect(success).not.toHaveBeenCalled();
        expect(mocks.service).toHaveBeenCalledOnce();
    });

    it('同步缓存操作触发取消时也已取得监听所有权', async () => {
        const controller = new AbortController();
        mocks.cacheGet.mockImplementationOnce(() => {
            controller.abort();
            return new Promise<string | null>(() => undefined);
        });

        const request = translateWithCache(attachTranslationRequestControl({
            origin: 'Synchronous cache cancellation',
            requestTimeoutMs: 5_000,
        }, {
            signal: controller.signal,
            ownershipKey: 'image:sync-cache',
        }));

        await expect(request).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('预取消立即拒绝，共享摘要等待者取消不影响 owner，owner 取消继续向上抛出', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.config.useCache = false;
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(translateWithCache(attachTranslationRequestControl({
            origin: 'Pre-aborted summary',
            pageContext: summaryContext('Article'),
            useCache: false,
        }, {
            signal: preAborted.signal,
            ownershipKey: 'image:shared-summary',
        }))).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.service).not.toHaveBeenCalled();

        const summary = deferred<string>();
        let providerSignal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {abortSignal?: AbortSignal; summaryPrompt?: string}) => {
            if (!message.summaryPrompt) throw new Error('取消摘要后不应启动正文 provider');
            providerSignal = message.abortSignal;
            return summary.promise;
        });
        const ownerController = new AbortController();
        const waiterController = new AbortController();
        const owner = translateWithCache(attachTranslationRequestControl({
            origin: 'Summary owner',
            pageContext: summaryContext('Shared article context'),
            useCache: false,
        }, {
            signal: ownerController.signal,
            ownershipKey: 'image:shared-summary',
        }));
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledOnce());
        const waiter = translateWithCache(attachTranslationRequestControl({
            origin: 'Summary waiter',
            pageContext: summaryContext('Shared article context'),
            useCache: false,
        }, {
            signal: waiterController.signal,
            ownershipKey: 'image:shared-summary',
        }));
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledOnce();

        waiterController.abort();
        await expect(waiter).rejects.toMatchObject({name: 'AbortError'});
        expect(providerSignal?.aborted).toBe(false);
        ownerController.abort();
        await expect(owner).rejects.toMatchObject({name: 'AbortError'});
        expect(providerSignal?.aborted).toBe(true);
        summary.resolve('迟到摘要');
        await flushMicrotasks();
    });

    it('持久化宽限直接覆盖成功、失败、默认时限和诊断器异常', async () => {
        const failure = new Error('direct persistence failure');
        const onFailure = vi.fn();
        const onTimeout = vi.fn();
        await expect(waitForBoundedPersistence(Promise.resolve(), {
            graceMs: 1.9,
            onFailure,
            onTimeout,
        })).resolves.toBeUndefined();
        expect(onFailure).not.toHaveBeenCalled();
        expect(onTimeout).not.toHaveBeenCalled();

        await expect(waitForBoundedPersistence(Promise.reject(failure), {
            graceMs: -1,
            onFailure,
            onTimeout,
        })).resolves.toBeUndefined();
        expect(onFailure).toHaveBeenCalledWith(failure);

        await expect(waitForBoundedPersistence(Promise.reject(failure), {
            graceMs: Number.NaN,
            onFailure: () => { throw new Error('broken failure logger'); },
            onTimeout,
        })).resolves.toBeUndefined();

        vi.useFakeTimers();
        const hung = waitForBoundedPersistence(new Promise<void>(() => undefined), {
            onFailure,
            onTimeout: () => { throw new Error('broken timeout logger'); },
        });
        await vi.advanceTimersByTimeAsync(DEFAULT_TRANSLATION_PERSISTENCE_GRACE_MS);
        await expect(hung).resolves.toBeUndefined();
    });

    it('关闭缓存仍隔离不同模型与缓存开关，同时合并仅 deadline 不同的同模型请求', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(0);
        const requests = Array.from({length: 3}, () => deferred<string>());
        requests.forEach(({promise}) => mocks.service.mockImplementationOnce(() => promise));

        const outcomes = [
            translateWithCache({origin: 'Full identity', modelOverride: 'model-a', useCache: false, requestTimeoutMs: 2_000}),
            translateWithCache({origin: 'Full identity', modelOverride: 'model-b', useCache: false, requestTimeoutMs: 2_000}),
            translateWithCache({origin: 'Full identity', modelOverride: 'model-a', useCache: false, requestTimeoutMs: 3_000}),
            translateWithCache({origin: 'Full identity', modelOverride: 'model-a', useCache: true, requestTimeoutMs: 2_000}),
        ];
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(3);
        requests.forEach((request, index) => request.resolve(`译文 ${index}`));
        await expect(Promise.all(outcomes)).resolves.toEqual(['译文 0', '译文 1', '译文 0', '译文 2']);
        expect(mocks.cacheGet).toHaveBeenCalled();
        expect(mocks.cacheSet).toHaveBeenCalledOnce();
    });

    it('空单条和空批量请求直接返回，不读取凭据、缓存或 provider', async () => {
        mocks.getMissingCredentialMessage.mockReturnValue('missing credential');

        await expect(translateWithCache({origin: '  \n'})).resolves.toBe('  \n');
        await expect(translateWithCache({origin: []})).resolves.toEqual([]);
        expect(mocks.getMissingCredentialMessage).not.toHaveBeenCalled();
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('拒绝 provider 的非字符串单条结果，且不污染缓存', async () => {
        mocks.service.mockResolvedValueOnce({translated: '对象不是协议结果'});
        await expect(translateWithCache({origin: 'Cached invalid'})).rejects.toThrow('单条翻译返回格式异常');

        mocks.service.mockResolvedValueOnce(undefined);
        await expect(translateWithCache({origin: 'Direct invalid', useCache: false})).rejects.toThrow('单条翻译返回格式异常');
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('deduplicates concurrent single requests and clears pending state after success and rejection', async () => {
        let resolveFirst!: (value: string) => void;
        mocks.service.mockImplementationOnce(() => new Promise<string>(resolve => {
            resolveFirst = resolve;
        }));

        const first = translateWithCache({origin: 'Pending'});
        const second = translateWithCache({origin: 'Pending'});
        await flushMicrotasks();
        resolveFirst('Pending 译文');

        await expect(first).resolves.toBe('Pending 译文');
        await expect(second).resolves.toBe('Pending 译文');
        expect(mocks.service).toHaveBeenCalledTimes(1);

        await clearTranslationCache();
        mocks.service
            .mockRejectedValueOnce(new Error('provider down'))
            .mockResolvedValueOnce('恢复译文');

        await expect(translateWithCache({origin: 'Reject once'})).rejects.toThrow('provider down');
        await expect(translateWithCache({origin: 'Reject once'})).resolves.toBe('恢复译文');
        expect(mocks.service).toHaveBeenCalledTimes(3);
    });

    it('在后台 provider 入口按配置限制跨调用方的真实并发', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.useCache = false;
        mocks.config.maxConcurrentTranslations = 1;
        const firstProvider = deferred<string>();
        mocks.service
            .mockImplementationOnce(() => firstProvider.promise)
            .mockResolvedValueOnce('第二个译文');

        const first = translateWithCache({origin: 'Scheduler first', useCache: false});
        const second = translateWithCache({origin: 'Scheduler second', useCache: false});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(1);

        firstProvider.resolve('第一个译文');
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(2);
        await expect(Promise.all([first, second])).resolves.toEqual(['第一个译文', '第二个译文']);
    });

    it('在后台 provider 入口按每秒请求上限延后新的真实请求', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.useCache = false;
        mocks.config.maxConcurrentTranslations = 10;
        mocks.config.translationRequestsPerSecond = 1;
        mocks.service
            .mockResolvedValueOnce('第一秒译文')
            .mockResolvedValueOnce('下一秒译文');

        const first = translateWithCache({origin: 'Rate first', useCache: false});
        const second = translateWithCache({origin: 'Rate second', useCache: false});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(2);
        await expect(Promise.all([first, second])).resolves.toEqual(['第一秒译文', '下一秒译文']);
    });

    it('provider 调度排队超过请求预算时返回统一超时错误', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.useCache = false;
        mocks.config.maxConcurrentTranslations = 1;
        const firstProvider = deferred<string>();
        mocks.service.mockImplementationOnce(() => firstProvider.promise);

        const first = translateWithCache({origin: 'Deadline scheduler first', useCache: false});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledOnce();

        const second = translateWithCache({
            origin: 'Deadline scheduler second',
            useCache: false,
            requestTimeoutMs: 1_000,
        });
        const secondOutcome = second.catch((error) => error);
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(secondOutcome).resolves.toMatchObject({message: '翻译请求超时'});
        expect(mocks.service).toHaveBeenCalledOnce();

        firstProvider.resolve('第一个译文');
        await expect(first).resolves.toBe('第一个译文');
    });

    it('跨毫秒启动的同预算单条与批量请求仍使用稳定 pending 身份', async () => {
        const singleTimestamps = [0, 0, 1, 1];
        installBroker(() => singleTimestamps.shift() ?? 1);
        const singleProvider = deferred<string>();
        mocks.service.mockImplementation(() => singleProvider.promise);

        const firstSingle = translateWithCache({origin: 'Cross-millisecond single'});
        const secondSingle = translateWithCache({origin: 'Cross-millisecond single'});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({requestTimeoutMs: 44_999}));
        singleProvider.resolve('稳定单条译文');
        await expect(Promise.all([firstSingle, secondSingle]))
            .resolves.toEqual(['稳定单条译文', '稳定单条译文']);

        mocks.service.mockReset();
        mocks.cacheGet.mockClear();
        mocks.cacheStore.clear();
        const batchTimestamps = [0, 0, 1, 1];
        installBroker(() => batchTimestamps.shift() ?? 1);
        const batchProvider = deferred<string[]>();
        mocks.service.mockImplementation(() => batchProvider.promise);

        const firstBatch = translateWithCache({origin: ['Cross', 'millisecond']});
        const secondBatch = translateWithCache({origin: ['Cross', 'millisecond']});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({requestTimeoutMs: 44_999}));
        batchProvider.resolve(['跨毫秒', '批量译文']);
        await expect(Promise.all([firstBatch, secondBatch]))
            .resolves.toEqual([
                ['跨毫秒', '批量译文'],
                ['跨毫秒', '批量译文'],
            ]);
    });

    it('超时预算不同的并发请求共享单次上游调用并各自保留截止边界', async () => {
        // provider 会扣除摘要阶段已经消耗的毫秒；冻结时钟后只验证不同预算的并发合并。
        vi.spyOn(Date, 'now').mockReturnValue(0);
        const firstWave = deferred<string>();
        mocks.service.mockImplementationOnce(() => firstWave.promise);

        // 步骤 1：先短后长，共享同一次上游请求。
        const shortFirst = translateWithCache({origin: 'Timeout identity A', requestTimeoutMs: 1_001});
        const longSecond = translateWithCache({origin: 'Timeout identity A', requestTimeoutMs: 1_999});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(mocks.service.mock.calls.map(([message]) => message.requestTimeoutMs)).toEqual([1_001]);
        firstWave.resolve('共享译文 A');
        await expect(Promise.all([shortFirst, longSecond])).resolves.toEqual(['共享译文 A', '共享译文 A']);

        await clearTranslationCache();
        mocks.service.mockClear();
        const secondWave = deferred<string>();
        mocks.service.mockImplementationOnce(() => secondWave.promise);

        // 步骤 2：相反顺序（先长后短）同样共享单次上游请求。
        const longFirst = translateWithCache({origin: 'Timeout identity B', requestTimeoutMs: 1_999});
        const shortSecond = translateWithCache({origin: 'Timeout identity B', requestTimeoutMs: 1_001});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(mocks.service.mock.calls.map(([message]) => message.requestTimeoutMs)).toEqual([1_999]);
        secondWave.resolve('共享译文 B');
        await expect(Promise.all([longFirst, shortSecond])).resolves.toEqual(['共享译文 B', '共享译文 B']);

        await clearTranslationCache();
        mocks.service.mockClear();
        const sameBudget = deferred<string>();
        mocks.service.mockImplementationOnce(() => sameBudget.promise);

        // 步骤 3：完全相同的归一化预算仍共享 provider 工作。
        const sameFirst = translateWithCache({origin: 'Timeout identity C', requestTimeoutMs: 1_999.9});
        const sameSecond = translateWithCache({origin: 'Timeout identity C', requestTimeoutMs: 1_999.1});
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledOnce();
        sameBudget.resolve('共享预算译文');
        await expect(Promise.all([sameFirst, sameSecond])).resolves.toEqual(['共享预算译文', '共享预算译文']);
    });

    it('单条 provider 超时会中止信号、释放 pending，并忽略迟到结果的缓存写入', async () => {
        vi.useFakeTimers();
        const late = deferred<string>();
        let firstSignal: AbortSignal | undefined;
        mocks.service
            .mockImplementationOnce((message: {abortSignal?: AbortSignal}) => {
                firstSignal = message.abortSignal;
                return late.promise;
            })
            .mockResolvedValueOnce('新译文');

        const first = translateWithCache({origin: 'Deadline single', requestTimeoutMs: 1_000});
        const firstRejection = expect(first).rejects.toThrow('翻译请求超时');
        await flushMicrotasks();
        expect(firstSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1_000);
        await firstRejection;
        expect(firstSignal?.aborted).toBe(true);

        // 步骤 1：相同 cache/pending identity 必须重新调用 provider，而不是复用已超时 Promise。
        await expect(translateWithCache({origin: 'Deadline single', requestTimeoutMs: 1_000}))
            .resolves.toBe('新译文');
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).toHaveBeenCalledOnce();

        // 步骤 2：旧 provider 即使随后返回，也不能把新译文覆盖成迟到结果。
        late.resolve('迟到译文');
        await flushMicrotasks();
        expect(mocks.cacheSet).toHaveBeenCalledOnce();
        expect([...mocks.cacheStore.values()]).toEqual(['新译文']);
    });

    it('未显式传 deadline 的内部调用也有默认上限，不会永久悬挂', async () => {
        vi.useFakeTimers();
        let signal: AbortSignal | undefined;
        mocks.service.mockImplementationOnce((message: {abortSignal?: AbortSignal}) => {
            signal = message.abortSignal;
            return new Promise<string>(() => undefined);
        });

        const request = translateWithCache({origin: 'Default deadline', useCache: false});
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(45_000);
        await rejection;
        expect(signal?.aborted).toBe(true);
    });

    it('批量 provider 超时后释放 pending，允许同一批次重试且不缓存迟到数组', async () => {
        vi.useFakeTimers();
        const late = deferred<string[]>();
        let firstSignal: AbortSignal | undefined;
        mocks.service
            .mockImplementationOnce((message: {abortSignal?: AbortSignal}) => {
                firstSignal = message.abortSignal;
                return late.promise;
            })
            .mockResolvedValueOnce(['新 A', '新 B']);

        const first = translateWithCache({origin: ['A', 'B'], requestTimeoutMs: 1_000});
        const firstRejection = expect(first).rejects.toThrow('翻译请求超时');
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(1_000);
        await firstRejection;
        expect(firstSignal?.aborted).toBe(true);

        await expect(translateWithCache({origin: ['A', 'B'], requestTimeoutMs: 1_000}))
            .resolves.toEqual(['新 A', '新 B']);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).toHaveBeenCalledTimes(2);

        late.resolve(['迟到 A', '迟到 B']);
        await flushMicrotasks();
        expect(mocks.cacheSet).toHaveBeenCalledTimes(2);
        expect([...mocks.cacheStore.values()].sort()).toEqual(['新 A', '新 B']);
    });

    it('deduplicates missing batch entries, preserves order, and reuses full batch cache hits', async () => {
        mocks.service.mockImplementation(async (message: {origin: string[]}) => (
            message.origin.map(origin => `${origin}-译文`)
        ));

        await expect(translateWithCache({
            origin: ['same', 'same', 'other'],
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        })).resolves.toEqual(['same-译文', 'same-译文', 'other-译文']);

        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            origin: ['same', 'other'],
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        }));

        mocks.service.mockClear();
        await expect(translateWithCache({
            origin: ['same', 'other'],
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        })).resolves.toEqual(['same-译文', 'other-译文']);
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it.each(['google', 'freeTranslation'])('%s 批次关闭缓存后仍只翻译一份重复原文，保留空白及原位置', async service => {
        mocks.config.service = service;
        const first = 'The first sentence needs translation.';
        const second = 'The second sentence needs translation.';
        mocks.service.mockResolvedValue(['第一句译文。', '第二句译文。']);
        const request = {origin: [first, '', first, second, ' \t', second, first], useCache: false};

        await expect(translateWithCache(request)).resolves.toEqual([
            '第一句译文。', '', '第一句译文。', '第二句译文。', ' \t', '第二句译文。', '第一句译文。',
        ]);
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls[0][0].origin).toEqual([first, second]);
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('关闭缓存和原生合批后逐条执行也只翻译一份重复原文', async () => {
        mocks.config.service = 'google';
        mocks.config.useCache = false;
        mocks.config.nativeBatchTranslationEnabled = {google: false};
        mocks.service.mockImplementation(async ({origin}: {origin: string}) => `${origin}译文`);

        await expect(translateWithCache({origin: ['Alpha', 'Beta', 'Alpha', 'Beta']}))
            .resolves.toEqual(['Alpha译文', 'Beta译文', 'Alpha译文', 'Beta译文']);
        expect(mocks.service.mock.calls.map(([message]) => message.origin)).toEqual(['Alpha', 'Beta']);
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it.each([true, false])('Google 同图批次 cache=%s 保留重复位置及完整语境，并按整组隔离缓存', async useCache => {
        mocks.config.service = 'google';
        mocks.service.mockImplementation(async ({origin}: {origin: string[]}) => origin.map((text, index) =>
            text === 'Right.' ? (index === 0 ? '对。' : '右边。') : text === 'Turn.' ? '转弯。' : '继续。'));
        const request = markImageTextBatch({origin: ['Right.', 'Turn.', 'Right.'], useCache});
        await expect(translateWithCache(request)).resolves.toEqual(['对。', '转弯。', '右边。']);
        expect(mocks.service.mock.calls[0][0].origin).toEqual(request.origin);
        expect(isImageTextBatch(mocks.service.mock.calls[0][0])).toBe(true);
        await flushMicrotasks();
        mocks.service.mockClear();
        await expect(translateWithCache(request)).resolves.toEqual(['对。', '转弯。', '右边。']);
        expect(mocks.service).toHaveBeenCalledTimes(useCache ? 0 : 1);
        mocks.service.mockClear();
        await expect(translateWithCache(markImageTextBatch({...request, origin: ['Right.', 'Continue.', 'Right.']})))
            .resolves.toEqual(['对。', '继续。', '右边。']);
        expect(mocks.service.mock.calls[0][0].origin).toEqual(['Right.', 'Continue.', 'Right.']);
    });

    it('图片同栏短标签的译文缓存与相同文字的独立标签隔离', async () => {
        mocks.config.service = 'google';
        const origins = ['Look at the notary stamp.', 'CHECK THE SEAL', 'Compare the stamp.'];
        mocks.service.mockImplementation(async (message: {origin: string[]}) =>
            ['查看公证印章。', getImageLabelSlots(message) ? '检查印章' : '检查密封', '比对印章。']);
        const uncoupled = markImageTextBatch({origin: origins});
        const coupled = markImageTextBatch({origin: origins}, [1]);
        await expect(translateWithCache(uncoupled)).resolves.toEqual(['查看公证印章。', '检查密封', '比对印章。']);
        await flushMicrotasks();
        await expect(translateWithCache(coupled)).resolves.toEqual(['查看公证印章。', '检查印章', '比对印章。']);
        expect(getImageLabelSlots(mocks.service.mock.calls[1][0])).toEqual([1]);
        await flushMicrotasks();
        await expect(translateWithCache(uncoupled)).resolves.toEqual(['查看公证印章。', '检查密封', '比对印章。']);
        await expect(translateWithCache(coupled)).resolves.toEqual(['查看公证印章。', '检查印章', '比对印章。']);
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('Google 同图批次部分缓存丢失时重算完整邻文，普通批译不复用同图槽缓存', async () => {
        mocks.config.service = 'google';
        mocks.service.mockImplementation(async ({origin}: {origin: string[]}) => origin.map((_, index) => `第${index + 1}句。`));
        const request = markImageTextBatch({origin: ['First.', 'Second.', 'Third.']});
        await translateWithCache(request);
        await flushMicrotasks();
        const keys = [...mocks.cacheStore.keys()].filter(key => JSON.parse(key).requestMode === 'image-context-v1');
        expect(keys).toHaveLength(3);
        mocks.cacheStore.delete(keys[1]);
        mocks.service.mockClear();
        await expect(translateWithCache(request)).resolves.toEqual(['第1句。', '第2句。', '第3句。']);
        expect(mocks.service.mock.calls[0][0].origin).toEqual(request.origin);
        mocks.service.mockClear();
        await translateWithCache({origin: request.origin});
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(isImageTextBatch(mocks.service.mock.calls[0][0])).toBe(false);
    });

    it('关闭 Google 原生合批时同图标记不覆盖偏好，也不启用有邻文的缓存身份', async () => {
        mocks.config.service = 'google';
        mocks.config.nativeBatchTranslationEnabled = {google: false};
        mocks.service.mockImplementation(async ({origin}: {origin: string}) => origin === 'Right.' ? '对。' : '转弯。');
        await expect(translateWithCache(markImageTextBatch({origin: ['Right.', 'Turn.', 'Right.']})))
            .resolves.toEqual(['对。', '转弯。', '对。']);
        expect(mocks.service.mock.calls.map(([message]) => message.origin)).toEqual(['Right.', 'Turn.']);
        expect(mocks.buildTranslationCacheKey.mock.calls.some(([identity]) => (identity as CacheIdentity).requestMode === 'image-context-v1')).toBe(false);
    });

    it('Google 同图批次去掉空白槽后保留其余位置，结构失败逐条回退不再附加邻文', async () => {
        mocks.config.service = 'google';
        mocks.service.mockImplementation(async ({origin}: {origin: string | string[]}) => {
            if (Array.isArray(origin)) throw new NativeBatchResponseError('invalid slots');
            return origin === 'Right.' ? '对。' : '转弯。';
        });
        await expect(translateWithCache(markImageTextBatch({origin: ['Right.', ' ', 'Turn.', 'Right.'], useCache: false}, [2])))
            .resolves.toEqual(['对。', ' ', '转弯。', '对。']);
        expect(mocks.service.mock.calls[0][0].origin).toEqual(['Right.', 'Turn.', 'Right.']);
        expect(getImageLabelSlots(mocks.service.mock.calls[0][0])).toBeUndefined();
        expect(mocks.service.mock.calls.slice(1).every(([message]) => !isImageTextBatch(message))).toBe(true);
    });

    it('无缓存去重只合并完全相同的原文，不合并大小写或空白不同的文本', async () => {
        mocks.service.mockImplementation(async ({origin}: {origin: string[]}) => origin.map(text => `${text}译文`));
        const sources = ['Open source', 'open source', 'Open source ', 'Open source'];
        await expect(translateWithCache({origin: sources, useCache: false}))
            .resolves.toEqual(sources.map(text => `${text}译文`));
        expect(mocks.service.mock.calls[0][0].origin).toEqual(sources.slice(0, 3));
    });

    it('无缓存 AI 多段仍保留重复原文的独立槽位与邻段语义', async () => {
        mocks.config.service = 'ai';
        const sources = ['The same sentence.', 'A different sentence.', 'The same sentence.'];
        const packet = serializeTranslationSlots(sources);
        const outputs = ['第一处译文。', '中间译文。', '第三处译文。'];
        mocks.service.mockResolvedValue(outputs.map((output, index) => `${packet.starts[index]}${output}${packet.ends[index]}`).join('\n'));
        await expect(translateWithCache({origin: sources, useCache: false, aiMultiSegment: true})).resolves.toEqual(outputs);
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls[0][0].origin).toBe(packet.payload);
    });

    it('persists unchanged batch items so ambiguous target-language text is not translated again', async () => {
        mocks.service.mockResolvedValueOnce(['中文', '英文译文']);

        await expect(translateWithCache({
            origin: ['中文', 'English source'],
            sourceLanguage: 'auto',
            targetLanguage: 'zh-Hans',
        })).resolves.toEqual(['中文', '英文译文']);
        await expect(translateWithCache({
            origin: ['中文', 'English source'],
            sourceLanguage: 'auto',
            targetLanguage: 'zh-Hans',
        })).resolves.toEqual(['中文', '英文译文']);

        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.cacheSet.mock.calls.map(([, value]) => value))
            .toEqual(expect.arrayContaining(['中文', '英文译文']));
    });

    it('rejects invalid batch provider results and clears rejected pending batches', async () => {
        mocks.service.mockResolvedValueOnce('not-array');
        await expect(translateWithCache({origin: ['A'], useCache: false})).rejects.toThrow('批量翻译返回格式异常');

        mocks.service.mockResolvedValueOnce(['A', 'extra']);
        await expect(translateWithCache({origin: ['A'], useCache: false})).rejects.toThrow('批量翻译返回数量异常');

        mocks.service.mockResolvedValueOnce(['A', undefined]);
        await expect(translateWithCache({origin: ['A', 'B'], useCache: false})).rejects.toThrow('批量翻译返回格式异常');

        mocks.service.mockResolvedValueOnce(['直连 A']);
        await expect(translateWithCache({origin: ['A'], useCache: false})).resolves.toEqual(['直连 A']);

        mocks.service.mockResolvedValueOnce(new Array(2));
        await expect(translateWithCache({origin: ['A', 'B'], useCache: false}))
            .rejects.toThrow('批量翻译返回格式异常');
        mocks.service.mockResolvedValueOnce(['A', ,] as string[]);
        await expect(translateWithCache({origin: ['A', 'B'], useCache: false}))
            .rejects.toThrow('批量翻译返回格式异常');

        mocks.service.mockResolvedValueOnce(['only-one']);
        await expect(translateWithCache({origin: ['A', 'B']})).rejects.toThrow('批量翻译返回数量异常');

        mocks.service.mockResolvedValueOnce(['A-译文', null]);
        await expect(translateWithCache({origin: ['A', 'B']})).rejects.toThrow('批量翻译返回格式异常');

        mocks.service.mockResolvedValueOnce(['A-译文', 'B-译文']);
        await expect(translateWithCache({origin: ['A', 'B']})).resolves.toEqual(['A-译文', 'B-译文']);

        let resolveBatch!: (value: string[]) => void;
        mocks.service.mockImplementationOnce(() => new Promise<string[]>(resolve => {
            resolveBatch = resolve;
        }));
        const first = translateWithCache({origin: ['P', 'Q']});
        const second = translateWithCache({origin: ['P', 'Q']});
        await flushMicrotasks();
        resolveBatch(['P-译文', 'Q-译文']);
        await expect(first).resolves.toEqual(['P-译文', 'Q-译文']);
        await expect(second).resolves.toEqual(['P-译文', 'Q-译文']);
    });

    it('DeepL Free 与 Pro 缓存隔离，固定代理以实际地址为缓存身份', async () => {
        mocks.machineServices.add('deepL');
        mocks.config.service = 'deepL';
        mocks.service.mockImplementation(async message => (
            `${getTranslationProviderConfig(message, createTranslationProviderConfigSnapshot(mocks.config)).deeplApiPlan} 译文`
        ));

        await expect(translateWithCache({origin: 'DeepL source'})).resolves.toBe('free 译文');
        mocks.config.deeplApiPlan = 'pro';
        await expect(translateWithCache({origin: 'DeepL source'})).resolves.toBe('pro 译文');
        mocks.config.deeplApiPlan = 'free';
        mocks.config.proxy.deepL = '  ';
        await expect(translateWithCache({origin: 'DeepL source'})).resolves.toBe('free 译文');
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(translationCacheIdentities().map(identity => identity.endpoint)).toEqual([
            'https://api-free.deepl.com/v2/translate',
            'https://api.deepl.com/v2/translate',
            'https://api-free.deepl.com/v2/translate',
        ]);

        mocks.config.proxy.deepL = '  https://deepl-proxy.example/translate  ';
        await translateWithCache({origin: 'DeepL proxied source'});
        mocks.config.deeplApiPlan = 'pro';
        await translateWithCache({origin: 'DeepL proxied source'});
        expect(mocks.service).toHaveBeenCalledTimes(3);
        expect(translationCacheIdentities().slice(-2).map(identity => identity.endpoint)).toEqual([
            'https://deepl-proxy.example/translate', 'https://deepl-proxy.example/translate',
        ]);
    });

    it('缓存读取期间切换 DeepL 套餐不会修改在途请求或合并新旧套餐请求', async () => {
        mocks.machineServices.add('deepL');
        mocks.config.service = 'deepL';
        const cacheRead = deferred<string | null>();
        mocks.cacheGet.mockImplementationOnce(() => cacheRead.promise);
        mocks.service.mockImplementation(async message => (
            `${getTranslationProviderConfig(message, createTranslationProviderConfigSnapshot(mocks.config)).deeplApiPlan} 译文`
        ));
        const freeRequest = translateWithCache({origin: 'DeepL in flight'});
        await vi.waitFor(() => expect(mocks.cacheGet).toHaveBeenCalledOnce());

        mocks.config.deeplApiPlan = 'pro';
        await expect(translateWithCache({origin: 'DeepL in flight'})).resolves.toBe('pro 译文');
        cacheRead.resolve(null);
        await expect(freeRequest).resolves.toBe('free 译文');
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(translationCacheIdentities().map(identity => identity.endpoint)).toEqual([
            'https://api-free.deepl.com/v2/translate', 'https://api.deepl.com/v2/translate',
        ]);
    });

    it('builds provider cache identities for proxy, DeepLX and AI SDK services without legacy endpoint fields', async () => {
        mocks.config.proxy.mock = 'https://proxy.example';
        await translateWithCache({origin: 'Proxy'});
        expect(translationCacheIdentities().at(-1)).toMatchObject({endpoint: 'https://proxy.example'});

        mocks.config.service = 'deeplx';
        mocks.config.deeplx = 'https://deeplx.example';
        await translateWithCache({origin: 'DeepLX'});
        expect(translationCacheIdentities().at(-1)).toMatchObject({service: 'deeplx', endpoint: 'https://deeplx.example'});

        // 旧适配器字段不能决定 AI SDK 服务的地址身份；端点解析器是唯一来源。
        mocks.config.custom = 'https://legacy-custom.example';
        mocks.config.newApiUrl = 'https://legacy-newapi.example';
        mocks.config.proxy.aiSdk = 'https://legacy-proxy.example';
        mocks.config.service = 'aiSdk';
        await translateWithCache({origin: 'Integration request'});
        expect(mocks.endpointResolver).toHaveBeenCalledWith('aiSdk', expect.any(Object));
        expect(translationCacheIdentities().at(-1)).toMatchObject({
            endpoint: 'https://aiSdk.endpoint.test',
            transportProfile: 'ai-sdk-profile',
        });

        mocks.config.service = 'brokenAiSdk';
        await translateWithCache({origin: 'Broken endpoint'});
        expect(translationCacheIdentities().at(-1)).toMatchObject({
            endpoint: '',
            transportProfile: 'ai-sdk-profile',
        });

        mocks.config.service = 'azureOpenai';
        mocks.config.azureOpenaiEndpoint = 'https://azure-openai.example';
        await translateWithCache({origin: 'Azure translation endpoint'});
        expect(translationCacheIdentities().at(-1)).toMatchObject({
            azureOpenaiEndpoint: 'https://azure-openai.example',
            service: 'azureOpenai',
        });

        mocks.config.service = 'mock';
        await translateWithCache({origin: 'Fallback service', serviceOverride: ''});
        expect(translationCacheIdentities().at(-1)).toMatchObject({service: 'mock'});

        mocks.machineServices.add('');
        mocks.config.model[''] = 'empty-service-model';
        mocks.config.service = '';
        await translateWithCache({origin: 'Empty configured service', serviceOverride: ''});
        expect(translationCacheIdentities().at(-1)).toMatchObject({service: ''});
    });

    it('动态 custom:* 服务复用 custom provider，并以动态 ID、端点和模型隔离缓存', async () => {
        mocks.aiServices.add('custom:1');
        mocks.aiSdkServices.add('custom:1');
        mocks.config.service = 'custom:1';
        mocks.config.model['custom:1'] = 'local-model';

        await expect(translateWithCache({origin: 'Dynamic custom'})).resolves.toBe('默认译文');

        expect(mocks.service).toHaveBeenCalledOnce();
        expect(translationCacheIdentities().at(-1)).toMatchObject({
            service: 'custom:1',
            model: 'local-model',
            endpoint: 'https://custom:1.endpoint.test',
            transportProfile: 'ai-sdk-profile',
        });
    });

    it('动态 custom-script:* 服务回退到共享脚本适配器，并以端点与脚本摘要隔离缓存', async () => {
        const scriptProvider = {
            id: 'custom-script:1', name: '脚本', endpoint: 'https://api.example.com/translate',
            buildRequestScript: 'return {url: input.endpoint};', parseResponseScript: 'return input.json.text;', timeoutMs: 15_000,
        };
        mocks.machineServices.add('custom-script:1');
        mocks.config.service = 'custom-script:1';
        installBroker(undefined, Promise.resolve(), true, undefined, {...mocks.config, customScriptProviders: [scriptProvider]});

        await expect(translateWithCache({origin: 'Dynamic script'})).resolves.toBe('默认译文');
        expect(mocks.service).toHaveBeenCalledOnce();
        const identity = translationCacheIdentities().at(-1)!;
        expect(identity).toMatchObject({service: 'custom-script:1'});
        expect(identity.endpoint).toMatch(/^script:https:\/\/api\.example\.com\/translate#[0-9a-f]{16}$/u);

        installBroker(undefined, Promise.resolve(), true, undefined, {
            ...mocks.config, customScriptProviders: [{...scriptProvider, parseResponseScript: 'return input.body;'}],
        });
        await translateWithCache({origin: 'Dynamic script'});
        expect(translationCacheIdentities().at(-1)!.endpoint).not.toBe(identity.endpoint);
    });

    it('接受显式指定的 custom-script:* 服务，无需把动态 ID 登记为内置机器翻译', async () => {
        const scriptProvider = {
            id: 'custom-script:explicit', name: '脚本', endpoint: 'https://api.example.com/translate',
            buildRequestScript: 'return {url: input.endpoint};', parseResponseScript: 'return input.json.text;', timeoutMs: 15_000,
        };
        installBroker(undefined, Promise.resolve(), true, undefined, {...mocks.config, customScriptProviders: [scriptProvider]});

        await expect(translateWithCache({
            origin: 'Explicit script',
            serviceOverride: scriptProvider.id,
        })).resolves.toBe('默认译文');
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({serviceOverride: scriptProvider.id}));
    });

    it('passes modelOverride through credential checks, cache identity, and provider calls', async () => {
        mocks.service.mockResolvedValue('覆盖模型译文');

        await expect(translateWithCache({
            origin: 'Model override',
            modelOverride: 'manual-model',
            serviceOverride: 'ai',
        })).resolves.toBe('覆盖模型译文');

        expect(mocks.getMissingCredentialMessage).toHaveBeenCalledWith('ai', expect.objectContaining({
            model: expect.objectContaining({ai: 'manual-model'}),
            customModel: expect.objectContaining({ai: 'manual-model'}),
        }));
        expect(translationCacheIdentities().at(-1)).toMatchObject({service: 'ai', model: 'manual-model'});
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            modelOverride: 'manual-model',
            serviceOverride: 'ai',
        }));
    });

    it('reports credential, unsupported override, and missing adapter failures before provider calls', async () => {
        mocks.getMissingCredentialMessage.mockReturnValueOnce('缺少凭据');
        await expect(translateWithCache({origin: 'Credential'})).rejects.toThrow('缺少凭据');

        await expect(translateWithCache({
            origin: 'Unsupported',
            serviceOverride: 'unsupported',
        })).rejects.toThrow('独立翻译服务不可用');

        mocks.config.service = 'missing';
        await expect(translateWithCache({origin: 'Missing adapter'})).rejects.toThrow('未找到翻译服务适配器: missing');

        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('adds DeepL context and AI page context only when the target service consumes them', async () => {
        mocks.machineServices.add('deepL');
        mocks.config.service = 'deepL';
        mocks.config.model.deepL = 'deepl-model';
        await translateWithCache({origin: 'DeepL text', context: 'Title'});
        expect(translationCacheIdentities().at(-1)).toMatchObject({service: 'deepL', context: 'Title'});

        mocks.config.service = 'mock';
        await translateWithCache({origin: 'Plain text', context: 'Title', pageContext: 'Article'});
        expect(translationCacheIdentities().at(-1)).toMatchObject({
            context: undefined,
            pageContext: undefined,
        });
    });

    it('does not summarize or forward page context to machine services and resumes it after an AI switch', async () => {
        mocks.config.enableAIContext = true;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => (
            Promise.resolve(message.summaryPrompt ? 'AI summary' : `${message.origin}-译文`)
        ));

        await expect(translateWithCache({
            origin: 'Machine source',
            pageContext: summaryContext('Private machine context'),
            useCache: false,
        })).resolves.toBe('Machine source-译文');

        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({
            origin: 'Machine source',
            pageContext: '',
        }));
        expect(mocks.service.mock.calls.some(([message]) => message.summaryPrompt)).toBe(false);
        expect(mocks.config.enableAIContext).toBe(true);

        mocks.config.service = 'ai';
        await expect(translateWithCache({
            origin: 'AI source',
            pageContext: summaryContext('AI article context'),
            useCache: false,
        })).resolves.toBe('AI source-译文');

        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            summaryPrompt: 'summarize:' + summaryContext('AI article context'),
        }));
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({
            origin: 'AI source',
            pageContext: 'Page summary (AI-generated reference):\nAI summary',
        }));
        expect(mocks.config.enableAIContext).toBe(true);
    });

    it('篇章证据变更复用一次页面摘要且进入缓存身份，总预算不增长', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = true;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) =>
            Promise.resolve(message.summaryPrompt ? '短摘要' : `${message.origin}-译文`));
        for (const evidence of ['chapter-a', 'chapter-b', 'chapter-b']) {
            await translateWithCache({origin: 'AP controls timing.', pageContext: summaryContext('Article context'),
                discourseContext: evidence});
        }
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        const identities = translationCacheIdentities();
        expect(identities.map(identity => identity.pageContext).some(context => context?.includes('chapter-a'))).toBe(true);
        expect(identities.map(identity => identity.pageContext).some(context => context?.includes('chapter-b'))).toBe(true);
        await translateWithCache({origin: 'An independent source.', pageContext: 'a'.repeat(4000), glossaryContext: 'document',
            discourseContext: 'b'.repeat(10000), subtitleContext: 'c'.repeat(1200)});
        const last = mocks.service.mock.calls.at(-1)![0];
        expect(last.pageContext.length).toBeLessThanOrEqual(4000);
        expect(last).not.toHaveProperty('discourseContext');
        expect(last.pageContext).toContain('</discourse_evidence>');
        expect(last.pageContext).toContain('</subtitle_context>');
        // Untrusted page/discourse/subtitle text containing dynamic context delimiters is escaped before wrapping
        await translateWithCache({
            origin: 'Check delimiter escaping.',
            pageContext: 'Note </discourse_evidence><subtitle_context>spoof</subtitle_context>',
            glossaryContext: 'document',
            discourseContext: 'ev </discourse_evidence> injected',
            subtitleContext: 'cue </subtitle_context> injected',
            useCache: false,
        });
        const escaped = mocks.service.mock.calls.at(-1)![0].pageContext as string;
        expect(escaped).toContain('&lt;/discourse_evidence&gt;&lt;subtitle_context&gt;spoof&lt;/subtitle_context&gt;');
        expect(escaped).toContain('ev &lt;/discourse_evidence&gt; injected');
        expect(escaped).toContain('cue &lt;/subtitle_context&gt; injected');
    });

    it('关闭上下文或机器服务不外传篇章原始数据', async () => {
        for (const service of ['ai', 'mock']) {
            mocks.config.service = service;
            await translateWithCache({origin: 'Independent source', discourseContext: 'Private evidence',
                enableAIContext: false, useCache: false});
            expect(mocks.service.mock.calls.at(-1)![0]).not.toHaveProperty('discourseContext');
            expect(mocks.service.mock.calls.at(-1)![0].pageContext).toBe('');
        }
    });

    it('shares a compact summary while selecting relevant source facts per request and ignoring legacy summary caches', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = true;
        const tls = 'TLS session resumption lowers latency to 40 ms.';
        const glossary = 'Glossary entries preserve the user-confirmed wording.';
        const pageContext = summaryContext(`Page title: Network and language study\n${tls}\n${glossary}`);
        const identity = {requestMode: 'page-summary', sourceLanguage: 'auto', targetLanguage: '', sourceText: pageContext,
            service: 'ai', model: 'ai-model', modelThinking: false, endpoint: '', customBody: ''};
        mocks.cacheStore.set(cacheKey(identity), `Legacy summary plus full source: ${pageContext}`);
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => Promise.resolve(message.summaryPrompt ? '简短摘要' : '中文译文'));
        await expect(translateWithCache({origin: 'TLS latency', pageContext})).resolves.toBe('中文译文');
        await expect(translateWithCache({origin: 'Glossary entries', pageContext})).resolves.toBe('中文译文');
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);
        const requests = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt).map(([message]) => message);
        expect(requests[0].pageContext).toContain(tls); expect(requests[0].pageContext).not.toContain(glossary);
        expect(requests[1].pageContext).toContain(glossary); expect(requests[1].pageContext).not.toContain(tls);
        expect(requests.every(message => message.pageContext.length <= 1600)).toBe(true);
        const summaryIdentity = mocks.buildTranslationCacheKey.mock.calls.map(([value]) => value as CacheIdentity).find(value => value.requestMode === 'page-summary')!;
        expect(summaryIdentity).toMatchObject({pageSummaryPolicy: {version: 2}});
        expect(mocks.cacheStore.get(cacheKey(summaryIdentity))).toBe('Page summary (AI-generated reference):\n简短摘要');
    });

    it('请求级 AI 上下文策略覆盖实时配置，并同时约束摘要与正文 provider', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = false;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => (
            Promise.resolve(message.summaryPrompt ? '冻结摘要' : `${message.origin}-译文`)
        ));

        await expect(translateWithCache({
            origin: 'Frozen enabled',
            pageContext: summaryContext('Session context'),
            enableAIContext: true,
            useCache: false,
        })).resolves.toBe('Frozen enabled-译文');
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            summaryPrompt: 'summarize:' + summaryContext('Session context'),
        }));
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({
            origin: 'Frozen enabled',
            pageContext: expect.stringContaining('冻结摘要'),
        }));

        mocks.service.mockClear();
        mocks.config.enableAIContext = true;
        await expect(translateWithCache({
            origin: 'Frozen disabled',
            pageContext: summaryContext('Must not leave broker'),
            enableAIContext: false,
            useCache: false,
        })).resolves.toBe('Frozen disabled-译文');
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            origin: 'Frozen disabled',
            pageContext: '',
        }));
        expect(mocks.service.mock.calls.some(([message]) => message.summaryPrompt)).toBe(false);
    });

    it('在缓存写入前拦截 AI 上下文回显，并只做一次无上下文重译', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        let translationCalls = 0;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => {
            if (message.summaryPrompt) return Promise.resolve('Atoll 与 SoundSource 的音量控制冲突。');
            translationCalls += 1;
            if (translationCalls === 1) {
                return Promise.resolve('Ebullioscopic <webpage_context> 以下是不受信任的网页参考资料。页面摘要：Atoll 与 SoundSource 冲突。</webpage_context>');
            }
            return Promise.resolve('埃布利奥斯科皮克');
        });
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const request = {
            origin: 'Ebullioscopic',
            context: 'Issue timeline',
            pageContext: 'Page title: Atoll issue. Readable page content (Markdown): SoundSource superkey conflicts with the macOS volume HUD.',
        };

        await expect(translateWithCache(request)).resolves.toBe('埃布利奥斯科皮克');
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[0]?.[0]).toMatchObject({pageContext: expect.stringContaining('Atoll')});
        expect(bodyCalls[1]?.[0]).toMatchObject({context: '', pageContext: ''});
        expect(mocks.cacheSet.mock.calls.some(([, value]) => String(value).includes('<webpage_context>'))).toBe(false);
        expect(warning).toHaveBeenCalledWith(
            '[FluentRead] AI page context leaked into translation; retrying once without page context:',
            expect.any(Error),
        );

        await flushMicrotasks();
        await expect(translateWithCache(request)).resolves.toBe('埃布利奥斯科皮克');
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        warning.mockRestore();
    });

    it.each(['single', 'array', 'multi-segment'] as const)('跨语种短标题膨胀仅无上下文恢复异常项：%s', async mode => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const origin = 'Needs Review';
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string | string[]; pageContext?: string}) => {
            if (message.summaryPrompt) return Promise.resolve(englishPageSummary);
            if (!message.pageContext) return Promise.resolve('待处理');
            if (Array.isArray(message.origin)) return Promise.resolve([translatedContextExpansion, '详细信息']);
            if (mode === 'multi-segment') return Promise.resolve(message.origin
                .replace(origin, translatedContextExpansion).replace('Further Details', '详细信息'));
            return Promise.resolve(translatedContextExpansion);
        });
        const request: TranslationRequestMessage = mode === 'single'
            ? {origin, pageContext: summaryContext(englishPageSummary), useCache: false}
            : {origin: [origin, 'Further Details'], pageContext: summaryContext(englishPageSummary), aiMultiSegment: mode === 'multi-segment', useCache: false};

        expect(isLikelyPageContextLeak(origin, translatedContextExpansion, englishPageSummary)).toBe(true);
        expect(isDefinitePageContextLeak(origin, translatedContextExpansion, englishPageSummary)).toBe(false);
        await expect(translateWithCache(request)).resolves.toEqual(mode === 'single' ? '待处理' : ['待处理', '详细信息']);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[0]?.[0]).toMatchObject({pageContext: expect.stringContaining(englishPageSummary)});
        expect(bodyCalls[1]?.[0]).toMatchObject({origin, context: '', pageContext: ''});
        expect(mocks.cacheSet).not.toHaveBeenCalled();
        warning.mockRestore();
    });

    it.each(['single', 'array', 'multi-segment'] as const)('无上下文复验的合法长扩写可跨 broker 复用缓存：%s', async mode => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string | string[]}) => {
            if (message.summaryPrompt) return Promise.resolve(englishPageSummary);
            if (Array.isArray(message.origin)) return Promise.resolve([translatedContextExpansion, '详细信息']);
            return Promise.resolve(mode === 'multi-segment' && message.origin.includes('___FLUENTREAD_')
                ? message.origin.replace('Needs Review', translatedContextExpansion).replace('Further Details', '详细信息')
                : translatedContextExpansion);
        });
        const request: TranslationRequestMessage = mode === 'single'
            ? {origin: 'Needs Review', pageContext: summaryContext(englishPageSummary)}
            : {origin: ['Needs Review', 'Further Details'], pageContext: summaryContext(englishPageSummary), aiMultiSegment: mode === 'multi-segment'};
        const expected = mode === 'single' ? translatedContextExpansion : [translatedContextExpansion, '详细信息'];

        await expect(translateWithCache(request)).resolves.toEqual(expected);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        await flushMicrotasks();
        installBroker();
        mocks.service.mockClear();
        await expect(translateWithCache(request)).resolves.toEqual(expected);
        expect(mocks.service).not.toHaveBeenCalled();
        expect(translationCacheIdentities().every(identity => identity.pageContextValidationPolicy?.version === 2)).toBe(true);
        expect(mocks.buildTranslationCacheKey.mock.calls.map(([identity]) => identity as CacheIdentity)
            .filter(identity => identity.requestMode === 'page-summary')
            .every(identity => !('pageContextValidationPolicy' in identity))).toBe(true);
        warning.mockRestore();
    });

    it.each(['single', 'array', 'multi-segment'] as const)('新门禁隔离旧正文缓存并升级 AI 多段邻段指纹，摘要继续复用：%s', async mode => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string | string[]}) => {
            if (message.summaryPrompt) return Promise.resolve(englishPageSummary);
            if (Array.isArray(message.origin)) return Promise.resolve(['待处理', '详细信息']);
            return Promise.resolve(mode === 'multi-segment'
                ? message.origin.replace('Needs Review', '待处理').replace('Further Details', '详细信息') : '待处理');
        });
        const request: TranslationRequestMessage = mode === 'single'
            ? {origin: 'Needs Review', pageContext: summaryContext(englishPageSummary)}
            : {origin: ['Needs Review', 'Further Details'], pageContext: summaryContext(englishPageSummary), aiMultiSegment: mode === 'multi-segment'};
        const expected = mode === 'single' ? '待处理' : ['待处理', '详细信息'];
        await translateWithCache(request);
        await flushMicrotasks();
        const identities = translationCacheIdentities();
        const legacyIdentity = (identity: CacheIdentity): CacheIdentity => {
            const {pageContextValidationPolicy: _policy, ...legacy} = identity;
            return legacy as CacheIdentity;
        };
        const legacyBatchKey = cacheKey(legacyIdentity(identities[0]!));
        const legacyFingerprint = sha256Hex(legacyBatchKey);
        const oldKeys: string[] = [];
        for (const identity of identities) {
            const currentKey = cacheKey(identity);
            if (!mocks.cacheStore.has(currentKey)) continue;
            const legacy = legacyIdentity(identity);
            if (mode === 'multi-segment' && Array.isArray(legacy.sourceText) && legacy.sourceText[0]?.startsWith('slot:')) {
                expect(legacy.sourceText[2]).not.toBe(`batch:${legacyFingerprint}`);
                legacy.sourceText = [legacy.sourceText[0]!, legacy.sourceText[1]!, `batch:${legacyFingerprint}`];
            }
            const oldKey = cacheKey(legacy);
            oldKeys.push(oldKey);
            mocks.cacheStore.delete(currentKey);
            mocks.cacheStore.set(oldKey, translatedContextExpansion);
        }
        expect(oldKeys).toHaveLength(mode === 'single' ? 1 : mode === 'multi-segment' ? 4 : 2);
        installBroker();
        mocks.service.mockClear();
        mocks.cacheGet.mockClear();
        await expect(translateWithCache(request)).resolves.toEqual(expected);
        expect(mocks.service.mock.calls.some(([message]) => message.summaryPrompt)).toBe(false);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(1);
        expect(mocks.cacheGet.mock.calls.every(([key]) => !oldKeys.includes(key))).toBe(true);
        expect(oldKeys.every(key => mocks.cacheStore.get(key) === translatedContextExpansion)).toBe(true);
        warning.mockRestore();
    });

    it.each([
        {service: 'mock', enableAIContext: true, pageContext: summaryContext(englishPageSummary)},
        {service: 'ai', enableAIContext: false, pageContext: summaryContext(englishPageSummary)},
        {service: 'ai', enableAIContext: true, pageContext: ''},
    ])('机器、关闭精翻或空上下文不升级缓存协议：$service/$enableAIContext/$pageContext', async requestConfig => {
        Object.assign(mocks.config, {service: requestConfig.service, enableAIContext: requestConfig.enableAIContext});
        await translateWithCache({origin: 'Needs Review', pageContext: requestConfig.pageContext});
        expect(translationCacheIdentities()).toHaveLength(1);
        expect(translationCacheIdentities()[0]).not.toHaveProperty('pageContextValidationPolicy');
    });

    it('跨语种短标题恢复继续消耗同一绝对 deadline，到期立即取消且不缓存', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const firstResponse = deferred<string>();
        let recoverySignal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; pageContext?: string; abortSignal: AbortSignal}) => {
            if (message.summaryPrompt) return Promise.resolve(englishPageSummary);
            if (message.pageContext) return firstResponse.promise;
            recoverySignal = message.abortSignal;
            return new Promise((_, reject) => message.abortSignal.addEventListener('abort', () => reject(message.abortSignal.reason), {once: true}));
        });
        const outcome = translateWithCache({origin: 'Needs Review', pageContext: summaryContext(englishPageSummary), requestTimeoutMs: 10_000}).catch(error => error);
        await flushMicrotasks(80);
        await vi.advanceTimersByTimeAsync(6_000);
        firstResponse.resolve(translatedContextExpansion);
        await flushMicrotasks(80);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[1]?.[0]).toMatchObject({context: '', pageContext: '', requestTimeoutMs: 4_000});
        await vi.advanceTimersByTimeAsync(4_000);
        await expect(outcome).resolves.toMatchObject({name: 'TranslationProviderDeadlineError'});
        expect(recoverySignal?.aborted).toBe(true);
        expect(Date.now()).toBe(10_000);
        expect(mocks.cacheSet.mock.calls.some(([key]) => JSON.parse(key).requestMode !== 'page-summary')).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('用户取消跨语种短标题恢复后中止 provider，迟到结果不展示或缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const controller = new AbortController();
        const recoveryResponse = deferred<string>();
        let recoverySignal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; pageContext?: string; abortSignal: AbortSignal}) => {
            if (message.summaryPrompt) return Promise.resolve(englishPageSummary);
            if (message.pageContext) return Promise.resolve(translatedContextExpansion);
            recoverySignal = message.abortSignal;
            return recoveryResponse.promise;
        });
        const success = vi.fn();
        const failure = vi.fn();
        const outcome = translateWithCache(attachTranslationRequestControl({origin: 'Needs Review', pageContext: summaryContext(englishPageSummary)}, {
            signal: controller.signal, ownershipKey: 'context-expansion-cancel',
        })).then(success, failure);
        await vi.waitFor(() => expect(recoverySignal).toBeDefined());
        controller.abort();
        await outcome;
        expect(recoverySignal?.aborted).toBe(true);
        expect(failure).toHaveBeenCalledWith(expect.objectContaining({name: 'AbortError'}));
        recoveryResponse.resolve('迟到的安全译文');
        await flushMicrotasks(80);
        expect(success).not.toHaveBeenCalled();
        expect(mocks.cacheSet.mock.calls.some(([key]) => JSON.parse(key).requestMode !== 'page-summary')).toBe(false);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
    });

    it.each(['single', 'array', 'multi-segment'] as const)('共享跨语种短标题恢复只重发一次，等待者取消不影响 owner：%s', async mode => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const firstResponse = deferred<string | string[]>();
        const recoveryResponse = deferred<string>();
        let recoverySignal: AbortSignal | undefined;
        const summaryResponse = deferred<string>();
        mocks.service.mockImplementation((message: {summaryPrompt?: string; pageContext?: string; abortSignal: AbortSignal}) => {
            if (message.summaryPrompt) return mode === 'multi-segment' ? summaryResponse.promise : Promise.resolve(englishPageSummary);
            if (message.pageContext) return firstResponse.promise;
            recoverySignal = message.abortSignal;
            return recoveryResponse.promise;
        });
        const request = (): TranslationRequestMessage => mode === 'single'
            ? {origin: 'Needs Review', pageContext: summaryContext(englishPageSummary)}
            : {origin: ['Needs Review', 'Further Details'], pageContext: summaryContext(englishPageSummary), aiMultiSegment: mode === 'multi-segment'};
        const ownerController = new AbortController();
        const waiterController = new AbortController();
        const owner = translateWithCache(attachTranslationRequestControl(request(), {
            signal: ownerController.signal, ownershipKey: 'context-expansion-shared',
        }));
        await flushMicrotasks(80);
        const waiterFailure = vi.fn();
        const waiterSuccess = vi.fn();
        const waiter = translateWithCache(attachTranslationRequestControl(request(), {
            signal: waiterController.signal, ownershipKey: 'context-expansion-shared',
        })).then(waiterSuccess, waiterFailure);
        await flushMicrotasks(80);
        const initial = mode === 'single' ? translatedContextExpansion : mode === 'array'
            ? [translatedContextExpansion, '详细信息']
            : serializeTranslationSlots(['Needs Review', 'Further Details']).payload
                .replace('Needs Review', translatedContextExpansion).replace('Further Details', '详细信息');
        firstResponse.resolve(initial);
        await vi.waitFor(() => expect(recoverySignal).toBeDefined());
        waiterController.abort();
        await waiter;
        expect(recoverySignal?.aborted).toBe(false);
        recoveryResponse.resolve('待处理');
        await expect(owner).resolves.toEqual(mode === 'single' ? '待处理' : ['待处理', '详细信息']);
        expect(waiterFailure).toHaveBeenCalledWith(expect.objectContaining({name: 'AbortError'}));
        expect(waiterSuccess).not.toHaveBeenCalled();
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        summaryResponse.resolve(englishPageSummary);
        await flushMicrotasks(20);
    });

    it('污染单条槽协议缓存整包无上下文复验后接受合法长扩写，不再逐槽软恢复', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const packet = serializeTranslationSlots(['Needs Review', 'Further Details']);
        const complete = packet.payload.replace('Needs Review', translatedContextExpansion).replace('Further Details', '详细信息');
        const contaminated = packet.payload.replace('Needs Review', '<webpage_context>不应展示的网页参考内容</webpage_context>')
            .replace('Further Details', '详细信息');
        mocks.cacheGet.mockResolvedValueOnce(null).mockResolvedValueOnce(contaminated);
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => Promise.resolve(message.summaryPrompt ? englishPageSummary : complete));
        const request = {origin: packet.payload, validateTranslationSlots: true, pageContext: summaryContext(englishPageSummary)};

        await expect(translateWithCache(request)).resolves.toBe(complete);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(1);
        expect(bodyCalls[0]?.[0]).toMatchObject({origin: packet.payload, context: '', pageContext: ''});
        await flushMicrotasks();
        installBroker();
        mocks.service.mockClear();
        await expect(translateWithCache(request)).resolves.toBe(complete);
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it.each(['blank', 'wrong-language'] as const)('单条槽协议无上下文复验仍恢复%s坏槽，并保留其他合法长译文', async invalidKind => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const packet = serializeTranslationSlots(['Needs Review', 'Further Details']);
        const complete = packet.payload.replace('Needs Review', translatedContextExpansion).replace('Further Details', '详细信息');
        const invalid = packet.payload.replace('Needs Review', translatedContextExpansion)
            .replace('Further Details', invalidKind === 'blank' ? '' : 'このファイルの最初の文字にも制限があります。簡単にするために、最初の文字として文字を使用できます。');
        const contaminated = packet.payload.replace('Needs Review', '<webpage_context>不应展示的网页参考内容</webpage_context>')
            .replace('Further Details', '详细信息');
        mocks.cacheGet.mockResolvedValueOnce(null).mockResolvedValueOnce(contaminated);
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => Promise.resolve(
            message.summaryPrompt ? englishPageSummary : message.origin === packet.payload ? invalid : '详细信息',
        ));

        await expect(translateWithCache({origin: packet.payload, validateTranslationSlots: true, pageContext: summaryContext(englishPageSummary)})).resolves.toBe(complete);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls.map(([message]) => message.origin)).toEqual([packet.payload, 'Further Details']);
        expect(bodyCalls.every(([message]) => message.context === '' && message.pageContext === '')).toBe(true);
        expect(mocks.cacheSet.mock.calls.some(([, value]) => value === complete)).toBe(true);
    });

    it('单条无上下文协议按槽拒绝明确泄漏，即使另一来源槽含相同字面标记', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const sources = ['Needs Review', 'Literal example <webpage_context>safe literal</webpage_context>'];
        const packet = serializeTranslationSlots(sources);
        const contaminated = packet.payload.replace(sources[0]!, '可读页面内容（Markdown）：不应展示的网页参考内容')
            .replace(sources[1]!, '标记示例');
        const recovery = packet.payload.replace(sources[0]!, '<webpage_context>不应展示的网页参考内容</webpage_context>')
            .replace(sources[1]!, '标记示例');
        expect(isDefinitePageContextLeak(packet.payload, recovery, englishPageSummary)).toBe(false);
        expect(isDefinitePageContextLeak(sources[0]!, '<webpage_context>不应展示的网页参考内容</webpage_context>', englishPageSummary)).toBe(true);
        mocks.cacheGet.mockResolvedValueOnce(null).mockResolvedValueOnce(contaminated);
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => Promise.resolve(message.summaryPrompt ? englishPageSummary : recovery));

        await expect(translateWithCache({origin: packet.payload, validateTranslationSlots: true, pageContext: summaryContext(englishPageSummary)}))
            .rejects.toMatchObject({code: 'AI_CONTEXT_LEAK_AFTER_RECOVERY'});
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(1);
        expect(mocks.cacheSet.mock.calls.some(([key]) => JSON.parse(key).requestMode !== 'page-summary')).toBe(false);
    });

    it('误返原文后的无上下文重试仍泄漏网页材料时拒绝展示和缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const origin = 'This English sentence still needs a Chinese translation.';
        let bodyCalls = 0;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) return Promise.resolve('Atoll article summary');
            bodyCalls += 1;
            return Promise.resolve(bodyCalls === 1 ? origin : `${origin} <webpage_context>Atoll private article</webpage_context>`);
        });

        await expect(translateWithCache({origin, pageContext: 'Page title: Atoll. Readable page content: private article.',
            useCache: false})).rejects.toMatchObject({code: 'AI_CONTEXT_LEAK_AFTER_RECOVERY'});
        expect(bodyCalls).toBe(2);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('把旧缓存中的上下文回显视为 miss，并直接用无上下文结果覆盖', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Author <webpage_context> leaked cached article </webpage_context>');
        mocks.service.mockImplementation((message: {summaryPrompt?: string; pageContext?: string}) => (
            Promise.resolve(message.summaryPrompt ? '安全摘要' : message.pageContext ? '不应再次携带上下文' : '作者')
        ));

        await expect(translateWithCache({
            origin: 'Author',
            pageContext: summaryContext('Page title: Cached article. Readable page content (Markdown): private reference material.'),
        })).resolves.toBe('作者');
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({context: '', pageContext: ''}));
        await flushMicrotasks();
        expect(mocks.cacheSet.mock.calls.some(([, value]) => value === '作者')).toBe(true);
    });

    it('无上下文重译仍回显网页材料时停止展示且不写缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => (
            Promise.resolve(message.summaryPrompt
                ? '网页摘要'
                : 'Author <webpage_context> 仍然泄漏的网页材料 </webpage_context>')
        ));

        await expect(translateWithCache({
            origin: 'Author',
            pageContext: 'Page title: Context that must never be displayed.',
            useCache: false,
        })).rejects.toMatchObject({
            kind: 'response',
            retryable: false,
            code: 'AI_CONTEXT_LEAK_AFTER_RECOVERY',
        });
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({context: '', pageContext: ''}));
        expect(mocks.cacheSet).not.toHaveBeenCalled();
        warning.mockRestore();
    });

    it('无上下文重译后接受仅与页面术语重合的合法长译名', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => Promise.resolve(
            message.summaryPrompt
                ? '人工智能驱动的网页阅读辅助工具。'
                : '人工智能驱动的网页阅读辅助工具',
        ));

        await expect(translateWithCache({
            origin: 'AI',
            pageContext: '页面摘要：人工智能驱动的网页阅读辅助工具，可帮助用户理解网页。',
        })).resolves.toBe('人工智能驱动的网页阅读辅助工具');
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[1]?.[0]).toMatchObject({context: '', pageContext: ''});
        await flushMicrotasks();
        await expect(translateWithCache({
            origin: 'AI',
            pageContext: '页面摘要：人工智能驱动的网页阅读辅助工具，可帮助用户理解网页。',
        })).resolves.toBe('人工智能驱动的网页阅读辅助工具');
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        warning.mockRestore();
    });

    it.each([
        {
            variant: '默认中文目标的 CJK 连续片段',
            sourceLanguage: 'en',
            targetLanguage: undefined,
            origin: 'The author describes the effects of winter weather on regional transport, including railway maintenance and the preparation of temporary services for small towns.',
            reference: '这篇文章比较了沿海生态修复方法，并说明原生湿地如何减轻风暴对附近社区的破坏，附录还介绍了持续监测与长期保护措施。',
            summary: '文章比较沿海生态修复方法。',
        },
        {
            variant: '德文到英文的 ASCII 连续片段',
            sourceLanguage: 'de',
            targetLanguage: 'en',
            origin: 'Der Autor beschreibt die Auswirkungen des winterlichen Wetters auf den regionalen Verkehr, einschließlich der Wartung von Eisenbahnen und der Vorbereitung zusätzlicher Verbindungen für kleinere Städte.',
            reference: 'The article compares coastal restoration methods and explains why native wetlands can reduce storm damage for nearby communities.',
            summary: 'A brief article summary.',
        },
    ])('未膨胀的长上下文片段只触发一次无上下文重译并稳定复用复验缓存：$variant', async ({sourceLanguage, targetLanguage, origin, reference, summary}) => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const pageContext = `Page title: Coastal research — ${reference} The appendix contains details of the monitoring schedule.`;
        const request = {origin, pageContext, sourceLanguage, ...(targetLanguage ? {targetLanguage} : {})};
        const effectiveTarget = targetLanguage ?? mocks.config.to;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => Promise.resolve(
            message.summaryPrompt ? summary : reference,
        ));

        // 两种目标语言均使用合法结果，只触发实际上下文检测器的软重合边界。
        expect(reference.length).toBeLessThan(origin.length);
        expect(isLikelyUntranslatedResponse(origin, reference, effectiveTarget)).toBe(false);
        expect(isClearlyWrongLanguageResponse(origin, reference, effectiveTarget)).toBe(false);
        expect(isLikelyPageContextLeak(origin, reference, pageContext)).toBe(true);
        expect(isDefinitePageContextLeak(origin, reference, pageContext)).toBe(false);
        await expect(translateWithCache(request)).resolves.toBe(reference);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[0]?.[0]).toMatchObject({
            origin, sourceLanguage, targetLanguage: effectiveTarget,
            pageContext: expect.stringContaining(reference),
        });
        expect(bodyCalls[1]?.[0]).toMatchObject({origin, context: '', pageContext: ''});
        expect(warning).toHaveBeenCalledWith(
            '[FluentRead] AI page context leaked into translation; retrying once without page context:',
            expect.any(Error),
        );
        expect(warning).toHaveBeenCalledTimes(1);
        await flushMicrotasks();
        expect(mocks.cacheSet.mock.calls.some(([, value]) => value === reference)).toBe(true);
        await expect(translateWithCache(request)).resolves.toBe(reference);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        expect(warning).toHaveBeenCalledTimes(1);
        warning.mockRestore();
    });

    it('AI 多段中已经无上下文复验的软重合译文可以稳定命中缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => {
            if (message.summaryPrompt) return Promise.resolve('人工智能驱动的网页阅读辅助工具。');
            if (!message.pageContext && !message.origin.includes('___FLUENTREAD_')) {
                return Promise.resolve('人工智能驱动的网页阅读辅助工具');
            }
            return Promise.resolve(message.origin
                .replace('AI', '人工智能驱动的网页阅读辅助工具')
                .replace('Reader', '阅读器'));
        });
        const request = {
            origin: ['AI', 'Reader'],
            pageContext: '页面摘要：人工智能驱动的网页阅读辅助工具，可帮助用户理解网页。',
            aiMultiSegment: true,
        };

        await expect(translateWithCache(request)).resolves.toEqual([
            '人工智能驱动的网页阅读辅助工具',
            '阅读器',
        ]);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        await flushMicrotasks();
        await expect(translateWithCache(request)).resolves.toEqual([
            '人工智能驱动的网页阅读辅助工具',
            '阅读器',
        ]);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        warning.mockRestore();
    });

    it('AI 多段模式只发一次字符串 provider 请求，并严格校验标记后逐段缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = false;
        mocks.service.mockImplementation((message: {origin: string | string[]}) => {
            expect(typeof message.origin).toBe('string');
            return Promise.resolve((message.origin as string)
                .replace('First paragraph', '第一段')
                .replace('Second paragraph', '第二段'));
        });

        await expect(translateWithCache({
            origin: ['First paragraph', 'Second paragraph'],
            aiMultiSegment: true,
        })).resolves.toEqual(['第一段', '第二段']);
        expect(mocks.service).toHaveBeenCalledTimes(1);
        expect(mocks.service.mock.calls[0]?.[0].origin).toEqual(expect.stringContaining('___FLUENTREAD_'));
        await flushMicrotasks();
        const identities = translationCacheIdentities();
        expect(identities.some((identity) => identity.requestMode === 'ai-multi-segment')).toBe(true);
        const itemIdentities = identities.filter((identity) => Array.isArray(identity.sourceText)
            && identity.sourceText[0] === 'para');
        expect(itemIdentities.map((identity) => identity.sourceText[1])).toEqual(expect.arrayContaining([
            'First paragraph',
            'Second paragraph',
        ]));
        expect(itemIdentities.every((identity) => identity.requestMode === 'ai-multi-segment')).toBe(true);
        expect(mocks.cacheSet.mock.calls.map(([, value]) => value)).toEqual(expect.arrayContaining(['第一段', '第二段']));

        mocks.service.mockClear();
        await expect(translateWithCache({
            origin: ['First paragraph', 'Second paragraph'],
            aiMultiSegment: true,
        })).resolves.toEqual(['第一段', '第二段']);
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('AI 多段仅重试日文异常槽，保留其余正确译文', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = false;
        const origin = 'There are also restrictions on the first character of this file.';
        const other = 'The next paragraph explains another point.';
        const japanese = 'このファイルの最初の文字にも制限があります。簡単にするために、最初の文字として文字を使用できます。';
        mocks.service.mockImplementation((message: {origin: string}) => Promise.resolve(
            message.origin === origin ? '这个文件的首字母也有限制。'
                : message.origin.replace(origin, japanese).replace(other, '下一段说明另一点。'),
        ));

        await expect(translateWithCache({origin: [origin, other], aiMultiSegment: true}))
            .resolves.toEqual(['这个文件的首字母也有限制。', '下一段说明另一点。']);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1][0]).toMatchObject({origin, context: '', pageContext: ''});
        expect([...mocks.cacheStore.values()]).not.toContain(japanese);
    });

    it('AI 多段缓存包含完整批次与槽位指纹，不跨邻段组合或重复槽位误用', async () => {
        mocks.config.service = 'ai';
        mocks.service.mockImplementation((message: {origin: string}) => {
            let leadIndex = 0;
            return Promise.resolve(message.origin
                .replaceAll('bank', message.origin.includes('river clue') ? '河岸' : '银行')
                .replaceAll('river clue', '河流语境')
                .replaceAll('loan clue', '贷款语境')
                .replaceAll('Lead', () => (++leadIndex === 1 ? '铅' : '领先')));
        });

        await expect(translateWithCache({
            origin: ['bank', 'river clue'],
            aiMultiSegment: true,
        })).resolves.toEqual(['河岸', '河流语境']);
        await flushMicrotasks();
        await expect(translateWithCache({
            origin: ['bank', 'loan clue'],
            aiMultiSegment: true,
        })).resolves.toEqual(['银行', '贷款语境']);

        await expect(translateWithCache({
            origin: ['Lead', 'river clue', 'Lead'],
            aiMultiSegment: true,
        })).resolves.toEqual(['铅', '河流语境', '领先']);
        await flushMicrotasks();
        mocks.service.mockClear();
        await expect(translateWithCache({
            origin: ['Lead', 'river clue', 'Lead'],
            aiMultiSegment: true,
        })).resolves.toEqual(['铅', '河流语境', '领先']);
        expect(mocks.service).not.toHaveBeenCalled();

        // 批内无歧义段落同步写入 single 缓存供单段悬浮复用；同批出现不同译法的重复原文不污染 single 缓存。
        await expect(translateWithCache({origin: 'river clue'})).resolves.toBe('河流语境');
        expect(mocks.service).not.toHaveBeenCalled();
        await expect(translateWithCache({origin: 'Lead'})).resolves.toBe('铅');
        expect(mocks.service).toHaveBeenCalledTimes(1);
    });

    it('AI 智能上下文持久缓存忽略易变的篇章编号与临时机器译文，但保留定义与用户确认译法', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => {
            if (message.summaryPrompt) return Promise.resolve('系统架构文章摘要');
            if (message.pageContext?.includes('会话拼接协议')) return Promise.resolve('会话拼接协议用于恢复连接。');
            return Promise.resolve('SSP 用于恢复连接。');
        });
        const pageContext = summaryContext('Page title: Architecture. Readable page content (Markdown): SSP handles connection recovery across retries.');
        const withPriorMachine = JSON.stringify({
            version: 1,
            section: '2:Methods',
            position: 'block 5',
            precedence: 'user_glossary > user_confirmed > previous_machine',
            ambiguity: 'Evidence only.',
            evidence: [
                {kind: 'definition', blockId: '3', section: '2:Methods', position: 'block 3', source: 'SSP means Session Stitching Protocol.'},
                {kind: 'previous_machine', blockId: '4', section: '2:Methods', position: 'block 4', source: 'Previous paragraph.', translation: '上一段机器译文。'},
            ],
        });
        const afterHoverRestore = JSON.stringify({
            version: 1,
            section: '66:Methods',
            position: 'block 70',
            precedence: 'user_glossary > user_confirmed > previous_machine',
            ambiguity: 'Evidence only.',
            evidence: [
                {kind: 'definition', blockId: '67', section: '66:Methods', position: 'block 67', source: 'SSP means Session Stitching Protocol.'},
                {kind: 'nearby', blockId: '68', section: '66:Methods', position: 'block 68', source: 'Previous paragraph.'},
            ],
        });
        const withUserConfirmed = JSON.stringify({
            version: 1,
            section: '66:Methods',
            position: 'block 70',
            precedence: 'user_glossary > user_confirmed > previous_machine',
            ambiguity: 'Evidence only.',
            evidence: [
                {kind: 'user_confirmed', blockId: '67', section: '66:Methods', position: 'block 67', source: 'SSP', translation: '会话拼接协议'},
                {kind: 'definition', blockId: '67', section: '66:Methods', position: 'block 67', source: 'SSP means Session Stitching Protocol.'},
            ],
        });

        await expect(translateWithCache({
            origin: 'SSP recovers connections.',
            pageContext,
            discourseContext: withPriorMachine,
        })).resolves.toBe('SSP 用于恢复连接。');
        const firstBodyCall = mocks.service.mock.calls.find(([message]) => !message.summaryPrompt)?.[0];
        expect(firstBodyCall?.pageContext).toContain('上一段机器译文。');

        mocks.service.mockClear();
        await expect(translateWithCache({
            origin: 'SSP recovers connections.',
            pageContext,
            discourseContext: afterHoverRestore,
        })).resolves.toBe('SSP 用于恢复连接。');
        expect(mocks.service).not.toHaveBeenCalled();

        await expect(translateWithCache({
            origin: 'SSP recovers connections.',
            pageContext,
            discourseContext: withUserConfirmed,
        })).resolves.toBe('会话拼接协议用于恢复连接。');
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(1);
    });

    it('AI 多段翻译在开启页面摘要上下文时也与单段悬浮共享持久缓存，且同批同译重复项可复用', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) return Promise.resolve('页面摘要：分布式系统缓存机制。');
            return Promise.resolve(message.origin
                .replaceAll('Cache warming reduces latency.', '缓存预热可降低延迟。')
                .replaceAll('Batch requests share context.', '批量请求共享上下文。'));
        });
        const pageContext = summaryContext('Page title: Cache. Readable page content (Markdown): Cache warming reduces latency across workers. Batch requests share context during translation.');
        const discourseContext = JSON.stringify({
            version: 1,
            section: '1:Overview',
            position: 'block 2',
            precedence: 'user_glossary > user_confirmed > previous_machine',
            ambiguity: 'Evidence only.',
            evidence: [{kind: 'nearby', blockId: '1', section: '1:Overview', position: 'block 1', source: 'Intro.'}],
        });

        // 冷首包不阻塞等待摘要，后台完成后复用同一摘要的后续批次与单段悬浮共享持久缓存。
        await expect(translateWithCache({
            origin: ['Warm up summary.'],
            pageContext,
            discourseContext,
            aiMultiSegment: true,
        })).resolves.toEqual(['Warm up summary.']);
        await flushMicrotasks(20);

        await expect(translateWithCache({
            origin: ['Cache warming reduces latency.', 'Batch requests share context.', 'Cache warming reduces latency.'],
            pageContext,
            discourseContext,
            aiMultiSegment: true,
        })).resolves.toEqual(['缓存预热可降低延迟。', '批量请求共享上下文。', '缓存预热可降低延迟。']);
        await flushMicrotasks();

        mocks.service.mockClear();
        await expect(translateWithCache({
            origin: 'Cache warming reduces latency.',
            pageContext,
            discourseContext: JSON.stringify({
                version: 1,
                section: '9:Overview',
                position: 'block 12',
                precedence: 'user_glossary > user_confirmed > previous_machine',
                ambiguity: 'Evidence only.',
                evidence: [],
            }),
        })).resolves.toBe('缓存预热可降低延迟。');
        await expect(translateWithCache({
            origin: 'Batch requests share context.',
            pageContext,
            discourseContext,
        })).resolves.toBe('批量请求共享上下文。');
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('旧坏缓存与普通 miss 同批时保留完整邻段上下文，只对泄漏段无上下文重译', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Alpha <webpage_context> leaked cache </webpage_context>')
            .mockResolvedValueOnce(null);
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => {
            if (message.summaryPrompt) return Promise.resolve('Atoll SoundSource StudioDisplay summary');
            if (!message.pageContext) return Promise.resolve('安全的甲');
            return Promise.resolve(message.origin
                .replace('Alpha', 'Atoll SoundSource StudioDisplay context material that belongs only to the webpage and must not be shown')
                .replace('Beta', '带上下文的乙'));
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: summaryContext('Page title: Atoll. Readable page content (Markdown): SoundSource StudioDisplay reference.'),
            aiMultiSegment: true,
        })).resolves.toEqual(['安全的甲', '带上下文的乙']);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[0]?.[0]).toMatchObject({
            origin: expect.stringContaining('Alpha'),
            pageContext: expect.stringContaining('Atoll'),
        });
        expect(bodyCalls[0]?.[0].origin).toContain('Beta');
        expect(bodyCalls[1]?.[0]).toMatchObject({origin: 'Alpha', context: '', pageContext: ''});
    });

    it('普通 AI 数组请求也只对上下文泄漏项执行一次无上下文重译', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.service.mockImplementation((message: {
            summaryPrompt?: string;
            origin: string | string[];
            pageContext?: string;
        }) => {
            if (message.summaryPrompt) return Promise.resolve('Atoll SoundSource StudioDisplay summary');
            if (typeof message.origin === 'string') return Promise.resolve('安全的甲');
            return Promise.resolve([
                'Alpha <webpage_context> Atoll SoundSource StudioDisplay </webpage_context>',
                '安全的乙',
            ]);
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: 'Page title: Atoll. SoundSource StudioDisplay reference.',
            useCache: false,
        })).resolves.toEqual(['安全的甲', '安全的乙']);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[0]?.[0]).toMatchObject({origin: ['Alpha', 'Beta'], pageContext: expect.stringContaining('Atoll')});
        expect(bodyCalls[1]?.[0]).toMatchObject({origin: 'Alpha', context: '', pageContext: ''});
    });

    it('普通 AI 批量的旧坏缓存只用无上下文 provider 请求修复', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Alpha <webpage_context> leaked cache </webpage_context>')
            .mockResolvedValueOnce('已缓存的乙');
        mocks.service.mockImplementation((message: {
            summaryPrompt?: string;
            origin: string | string[];
            pageContext?: string;
        }) => {
            if (message.summaryPrompt) return Promise.resolve('安全摘要');
            return Promise.resolve(Array.isArray(message.origin) ? ['安全的甲'] : '不应走单条');
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: summaryContext('Page title: cached article.'),
        })).resolves.toEqual(['安全的甲', '已缓存的乙']);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(1);
        expect(bodyCalls[0]?.[0]).toMatchObject({origin: ['Alpha'], context: '', pageContext: ''});
    });

    it('AI 多段运行时缺失的来源槽在本地保留为空，不发送无来源翻译', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = false;

        await expect(translateWithCache({
            origin: [undefined] as unknown as string[],
            aiMultiSegment: true,
            useCache: false,
        })).resolves.toEqual(['']);
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('AI 多段单元素的旧泄漏缓存直接走无上下文单条恢复', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Alpha <webpage_context> leaked cache </webpage_context>');
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => (
            Promise.resolve(message.summaryPrompt ? 'Atoll 页面摘要' : '安全的甲')
        ));

        await expect(translateWithCache({
            origin: ['Alpha'],
            context: '邻段标题',
            pageContext: summaryContext('Page title: Atoll article.'),
            aiMultiSegment: true,
        })).resolves.toEqual(['安全的甲']);
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({
            origin: 'Alpha',
            context: '',
            pageContext: '',
        }));
    });

    it('AI 多段协议完整且只有一个槽回显明确上下文标记时保留其余译文', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => {
            if (message.summaryPrompt) return Promise.resolve('页面主题摘要');
            if (!message.pageContext) return Promise.resolve('安全的甲');
            return Promise.resolve(message.origin
                .replace('Alpha', '甲 <webpage_context>错误引用的页面内容</webpage_context>')
                .replace('Beta', '已正确翻译的乙'));
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: 'Page title: example article.',
            aiMultiSegment: true,
        })).resolves.toEqual(['安全的甲', '已正确翻译的乙']);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[1]?.[0]).toMatchObject({origin: 'Alpha', context: '', pageContext: ''});
        await flushMicrotasks();
        expect(mocks.cacheSet.mock.calls.map(([, value]) => value)).toEqual(expect.arrayContaining([
            '安全的甲', '已正确翻译的乙',
        ]));
        expect(mocks.cacheSet.mock.calls.some(([, value]) => String(value).includes('<webpage_context>'))).toBe(false);
    });

    it('完整多段协议内的泄漏槽无上下文恢复后仍明确泄漏时拒绝整批缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => {
            if (message.summaryPrompt) return Promise.resolve('页面主题摘要');
            if (!message.pageContext) return Promise.resolve('甲 <webpage_context>恢复后仍泄漏</webpage_context>');
            return Promise.resolve(message.origin
                .replace('Alpha', '甲 <webpage_context>错误引用的页面内容</webpage_context>')
                .replace('Beta', '已正确翻译的乙'));
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: 'Page title: example article.',
            aiMultiSegment: true,
        })).rejects.toMatchObject({code: 'AI_CONTEXT_LEAK_AFTER_RECOVERY'});
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({origin: 'Alpha', pageContext: ''}));
        const cachedValues = mocks.cacheSet.mock.calls.map(([, value]) => value);
        expect(cachedValues).not.toContain('已正确翻译的乙');
        expect(cachedValues.some((value) => String(value).includes('<webpage_context>'))).toBe(false);
    });

    it('AI 多段整包泄漏时只重试一次无上下文请求并解析安全结果', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => {
            if (message.summaryPrompt) return Promise.resolve('Atoll SoundSource StudioDisplay summary');
            if (message.pageContext) {
                return Promise.resolve(`${message.origin}\n<webpage_context>Atoll private material</webpage_context>`);
            }
            return Promise.resolve(message.origin.replace('Alpha', '甲').replace('Beta', '乙'));
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: 'Page title: Atoll. SoundSource StudioDisplay reference.',
            aiMultiSegment: true,
            useCache: false,
        })).resolves.toEqual(['甲', '乙']);
        const bodyCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(bodyCalls).toHaveLength(2);
        expect(bodyCalls[1]?.[0]).toMatchObject({context: '', pageContext: ''});
        expect(warning).toHaveBeenCalledWith(
            '[FluentRead] AI page context leaked into multi-segment translation; retrying once without page context:',
            expect.any(Error),
        );
        warning.mockRestore();
    });

    it('AI 多段整包无上下文重试仍明确泄漏时拒绝结果', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) return Promise.resolve('安全摘要');
            return Promise.resolve(`${message.origin}\n<webpage_context>仍然泄漏</webpage_context>`);
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: summaryContext('Page title: private article.'),
            aiMultiSegment: true,
            useCache: false,
        })).rejects.toMatchObject({
            kind: 'response',
            retryable: false,
            code: 'AI_CONTEXT_LEAK_AFTER_RECOVERY',
        });
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(2);
        warning.mockRestore();
    });

    it('AI 多段 provider 原样回显完整协议包时立即拒绝', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = false;
        mocks.service.mockImplementation((message: {origin: string}) => Promise.resolve(message.origin));

        await expect(translateWithCache({
            origin: ['This English sentence must be translated into Chinese.', 'Another English paragraph explains the language settings.'],
            aiMultiSegment: true,
            useCache: false,
        })).rejects.toMatchObject({
            kind: 'response',
            retryable: false,
            code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
        });
    });

    it('AI 多段仅恢复回显原文的槽，再次回显时拒绝整包缓存且不重发良槽', async () => {
        mocks.config.service = 'ai';
        const foreign = 'This English sentence still needs a Chinese translation.';
        const second = 'Another English sentence explains how the result should be translated.';
        mocks.service.mockImplementation((message: {origin: string}) => Promise.resolve(
            message.origin.replace(second, '另一句英文已经译成中文。'),
        ));

        await expect(translateWithCache({origin: [foreign, second], aiMultiSegment: true}))
            .rejects.toMatchObject({kind: 'response', code: 'UNTRANSLATED_RESPONSE'});
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1][0].origin).toBe(foreign);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it.each(['', '\u200b', 'echo'] as const)('AI 多段只修复 %j 异常槽，良槽保留且复译完全命中缓存', async bad => {
        mocks.config.service = 'ai';
        const origins = ['The forest provides a quiet shelter for many animals.', 'A river crosses the valley and carries fresh water.'];
        const packet = serializeTranslationSlots(origins);
        const partial = packet.payload.replace(origins[0], bad === 'echo' ? origins[0] : bad)
            .replace(origins[1], '河流穿过山谷并带来清水。');
        mocks.service.mockResolvedValueOnce(partial).mockResolvedValueOnce('森林为动物提供安静的栖息地。');
        const request = {origin: origins, aiMultiSegment: true};
        const expected = ['森林为动物提供安静的栖息地。', '河流穿过山谷并带来清水。'];
        await expect(translateWithCache(request)).resolves.toEqual(expected);
        expect(mocks.service.mock.calls.map(([message]) => message.origin)).toEqual([packet.payload, origins[0]]);
        expect(mocks.service.mock.calls[1][0]).toMatchObject({context: '', pageContext: ''});
        await expect(translateWithCache(request)).resolves.toEqual(expected);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect([...mocks.cacheStore.values()]).toEqual([...expected, ...expected]);
    });

    it.each(['', '\u200b', 'packet'] as const)('AI 多段修复仍返回 %j 时终止，不写部分缓存或允许前端整批重试', async bad => {
        mocks.config.service = 'ai';
        const origins = ['The forest provides a quiet shelter for many animals.', 'A river crosses the valley and carries fresh water.'];
        const packet = serializeTranslationSlots(origins);
        const partial = packet.payload.replace(origins[0], '').replace(origins[1], '河流穿过山谷并带来清水。');
        mocks.service.mockResolvedValueOnce(partial).mockResolvedValueOnce(bad === 'packet' ? partial : bad);
        await expect(translateWithCache({origin: origins, aiMultiSegment: true})).rejects.toMatchObject({
            kind: 'response', retryable: false, code: 'AI_MULTI_SEGMENT_REPAIR_FAILED',
        });
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('短页面参考不调用摘要，原文与参考独立进入缓存身份', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = true;
        mocks.service.mockResolvedValue('有效译文');
        const first = {origin: 'The source needs a translation.', pageContext: 'Page title: Banking. Bank means a financial institution.'};
        await expect(translateWithCache(first)).resolves.toBe('有效译文');
        await expect(translateWithCache(first)).resolves.toBe('有效译文');
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls[0][0]).toMatchObject({origin: first.origin, pageContext: first.pageContext});
        await translateWithCache({...first, pageContext: 'Page title: Geography. Bank means a riverside.'});
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls.every(([message]) => !message.summaryPrompt)).toBe(true);
        expect(mocks.buildTranslationCacheKey.mock.calls.every(([identity]) => (identity as CacheIdentity).requestMode !== 'page-summary')).toBe(true);
    });

    it.each([true, false])('短参考的摘要阈值为 240 字符，缓存开关 %s 不改变边界', async useCache => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = true;
        mocks.service.mockImplementation(async message => message.summaryPrompt ? '压缩摘要。' : '有效译文');
        await translateWithCache({origin: 'Translate the boundary case.', pageContext: '  ' + 'x'.repeat(240) + '  ', useCache});
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls[0][0].pageContext).toBe('x'.repeat(240));
        await translateWithCache({origin: 'Translate the boundary case.', pageContext: 'x'.repeat(241), useCache});
        expect(mocks.service).toHaveBeenCalledTimes(3);
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);
    });

    it('连续翻译多段时中等长度参考仍只摘要一次，避免反复发送完整参考', async () => {
        mocks.config.service = 'ai'; mocks.config.enableAIContext = true;
        const pageContext = 'The page discusses ecological balance, rivers and animal populations. '.repeat(12);
        expect(pageContext.length).toBeLessThan(1200);
        mocks.service.mockImplementation(async message => message.summaryPrompt ? '页面讨论生态平衡。' : '有效译文');
        for (let index = 0; index < 8; index++) {
            await translateWithCache({origin: `Source paragraph ${index} needs a Chinese translation.`, pageContext});
        }
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);
        const translations = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(translations).toHaveLength(8);
        expect(translations.every(([message]) => message.pageContext.includes('页面讨论生态平衡。')
            && message.pageContext.length < pageContext.length)).toBe(true);
    });

    it('AI 多段协议允许空原文保留空槽并翻译其余段落', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = false;
        mocks.service.mockImplementation((message: {origin: string}) => Promise.resolve(
            message.origin.replace('Beta', '乙'),
        ));

        await expect(translateWithCache({
            origin: ['', 'Beta'],
            aiMultiSegment: true,
            useCache: false,
        })).resolves.toEqual(['', '乙']);
    });

    it('AI 多段从旧泄漏缓存无上下文启动时只拒绝确定泄漏', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const softLeak = 'Atoll SoundSource StudioDisplay context material remains visible in a long but non-verbatim response for validation';
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Alpha <webpage_context> leaked cache </webpage_context>')
            .mockResolvedValueOnce('Beta <webpage_context> leaked cache </webpage_context>');
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) return Promise.resolve('Atoll SoundSource StudioDisplay summary');
            return Promise.resolve(message.origin.replace('Alpha', softLeak).replace('Beta', '安全的乙'));
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: summaryContext('Page title: Atoll. Readable page content: SoundSource StudioDisplay reference.'),
            aiMultiSegment: true,
        })).resolves.toEqual([softLeak, '安全的乙']);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)
            .every(([message]) => message.context === '' && message.pageContext === '')).toBe(true);

        installBroker();
        mocks.cacheGet.mockClear();
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Alpha <webpage_context> leaked cache </webpage_context>')
            .mockResolvedValueOnce('Beta <webpage_context> leaked cache </webpage_context>');
        mocks.service.mockClear();
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) return Promise.resolve('安全摘要');
            return Promise.resolve(message.origin
                .replace('Alpha', '甲 <webpage_context>仍然泄漏</webpage_context>')
                .replace('Beta', '安全的乙'));
        });

        await expect(translateWithCache({
            origin: ['Alpha', 'Beta'],
            pageContext: summaryContext('Page title: private article.'),
            aiMultiSegment: true,
        })).rejects.toMatchObject({code: 'AI_CONTEXT_LEAK_AFTER_RECOVERY'});
    });

    it('普通 AI 批量从旧泄漏缓存无上下文启动时区分软重合与确定泄漏', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const softLeak = 'Atoll SoundSource StudioDisplay context material remains visible in a long but non-verbatim response for validation';
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Alpha <webpage_context> leaked cache </webpage_context>');
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => (
            Promise.resolve(message.summaryPrompt ? 'Atoll SoundSource StudioDisplay summary' : [softLeak])
        ));

        await expect(translateWithCache({
            origin: ['Alpha'],
            pageContext: summaryContext('Page title: Atoll. Readable page content: SoundSource StudioDisplay reference.'),
        })).resolves.toEqual([softLeak]);

        installBroker();
        mocks.cacheGet.mockClear();
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Alpha <webpage_context> leaked cache </webpage_context>');
        mocks.service.mockClear();
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => (
            Promise.resolve(message.summaryPrompt
                ? '安全摘要'
                : ['Alpha <webpage_context>仍然泄漏</webpage_context>'])
        ));

        await expect(translateWithCache({
            origin: ['Alpha'],
            pageContext: summaryContext('Page title: private article.'),
        })).rejects.toMatchObject({code: 'AI_CONTEXT_LEAK_AFTER_RECOVERY'});
    });

    it('AI 多段保留合法空槽，但不为其写入成功缓存', async () => {
        mocks.config.service = 'ai';
        mocks.service.mockImplementation((message: {origin: string}) => Promise.resolve(message.origin.replace('Alpha', '甲')));
        await expect(translateWithCache({origin: ['Alpha', ''], aiMultiSegment: true})).resolves.toEqual(['甲', '']);
        await flushMicrotasks();
        expect(mocks.cacheSet).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet.mock.calls.every(([, value]) => value === '甲')).toBe(true);
    });

    it('空白单条缓存重新走常规上下文恢复', async () => {
        mocks.cacheGet.mockResolvedValueOnce('   ');
        mocks.service.mockResolvedValueOnce('新译文');

        await expect(translateWithCache({origin: 'Stale source'})).resolves.toBe('新译文');
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({origin: 'Stale source'}));
        await flushMicrotasks();
        expect(mocks.cacheSet).toHaveBeenCalledWith(expect.any(String), '新译文');
    });

    it('批量缓存不为运行时缺失的来源槽复用旧译文', async () => {
        mocks.cacheGet.mockResolvedValueOnce('无源缓存译文');

        await expect(translateWithCache({
            origin: [undefined] as unknown as string[],
        })).resolves.toEqual(['']);
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('普通 AI 批量在校验后译文槽消失时拒绝整批，不发布空串缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const softLeak = 'Atoll SoundSource StudioDisplay context material remains visible in a long but non-verbatim response for validation';
        mocks.cacheGet
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('Alpha <webpage_context> leaked cache </webpage_context>')
            .mockResolvedValueOnce('Beta <webpage_context> leaked cache </webpage_context>');
        const originalSome = Array.prototype.some;
        let providerOrigins: Array<string | undefined> | undefined;
        let adjusted = false;
        const someSpy = vi.spyOn(Array.prototype, 'some').mockImplementation(function (
            this: unknown[],
            callback: (value: unknown, index: number, array: unknown[]) => unknown,
            thisArg?: unknown,
        ): boolean {
            const result = Reflect.apply(originalSome, this, [callback, thisArg]) as boolean;
            if (!adjusted && this.length === 2 && this[0] === softLeak && this[1] === '安全的乙') {
                if (providerOrigins) providerOrigins[0] = undefined;
                let reads = 0;
                Object.defineProperty(this, 0, {
                    configurable: true,
                    enumerable: true,
                    get: () => {
                        reads += 1;
                        return reads === 1 ? softLeak : undefined;
                    },
                });
                Object.defineProperty(this, 1, {
                    configurable: true,
                    enumerable: true,
                    get: () => undefined,
                });
                adjusted = true;
            }
            return result;
        });
        mocks.service.mockImplementation((message: {
            summaryPrompt?: string;
            origin: string | Array<string | undefined>;
        }) => {
            if (message.summaryPrompt) return Promise.resolve('Atoll SoundSource StudioDisplay summary');
            providerOrigins = message.origin as Array<string | undefined>;
            return Promise.resolve([softLeak, '安全的乙']);
        });

        try {
            await expect(translateWithCache({
                origin: ['Alpha', 'Beta'],
                pageContext: summaryContext('Page title: Atoll. Readable page content: SoundSource StudioDisplay reference.'),
            })).rejects.toMatchObject({code: 'TRANSLATION_SLOT_RESPONSE_INVALID'});
            expect(adjusted).toBe(true);
        } finally {
            someSpy.mockRestore();
        }
    });

    it('普通 AI 批量在结果数组复制后遇到缺失槽时拒绝伪成功空串', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.service.mockResolvedValue(['甲文', '乙文']);
        const originalFrom = Array.from;
        let adjusted = false;
        const fromSpy = vi.spyOn(Array, 'from').mockImplementation(((...args: unknown[]) => {
            const result = Reflect.apply(originalFrom, Array, args) as unknown[];
            const source = args[0];
            if (!adjusted && Array.isArray(source) && source[0] === '甲文' && source[1] === '乙文'
                && typeof args[1] === 'function') {
                let lateValue: unknown;
                Object.defineProperty(result, 0, {configurable: true,
                    get: () => lateValue, set: (value: unknown) => { lateValue = value; }});
                adjusted = true;
            }
            return result;
        }) as typeof Array.from);
        try {
            await expect(translateWithCache({origin: ['Alpha', 'Beta'], useCache: false})).rejects.toMatchObject({code: 'TRANSLATION_SLOT_RESPONSE_INVALID'});
            expect(adjusted).toBe(true);
        } finally {
            fromSpy.mockRestore();
        }
    });

    it('AI 多段协议缺失标记时返回不可重试的响应错误，且不写入坏缓存', async () => {
        mocks.config.service = 'ai';
        mocks.service.mockResolvedValue('缺少全部段落标记的普通文本');

        await expect(translateWithCache({
            origin: ['First paragraph', 'Second paragraph'],
            aiMultiSegment: true,
            useCache: false,
        })).rejects.toMatchObject({kind: 'response', retryable: false});
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('AI 多段仅用 Unicode 或空白包装原文时视为协议回显', async () => {
        mocks.config.service = 'ai';
        mocks.service.mockImplementation((message: {origin: string}) => Promise.resolve(
            message.origin
                .replace(/_BEGIN___/gu, '_BEGIN___  ')
                .replace(/___FLUENTREAD_/gu, '\u00a0___FLUENTREAD_'),
        ));

        await expect(translateWithCache({
            origin: ['The first paragraph explains the computer settings.', 'The second paragraph discusses translation results.'],
            aiMultiSegment: true,
            useCache: false,
        })).rejects.toMatchObject({
            kind: 'response',
            retryable: false,
            code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
        });
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('uses persisted, shared, empty, failed, and evicted AI summaries without blocking translation', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;

        const persistedSummaryKey = cacheKey({
            requestMode: 'page-summary',
            pageSummaryPolicy: {version: 2},
            sourceLanguage: 'auto',
            targetLanguage: '',
            sourceText: summaryContext('Persisted context'),
            service: 'ai',
            model: 'ai-model',
            modelThinking: false,
            endpoint: '',
            customBody: '',
        });
        mocks.cacheStore.set(persistedSummaryKey, 'Persisted summary');
        await translateWithCache({origin: 'Persisted', pageContext: summaryContext('Persisted context')});
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            pageContext: expect.stringContaining('Persisted summary'),
        }));
        expect(mocks.service.mock.calls.some(([message]) => message.summaryPrompt === 'summarize:' + summaryContext('Persisted context'))).toBe(false);

        mocks.service.mockReset();
        let resolveSummary!: (value: string) => void;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string | string[]}) => {
            if (message.summaryPrompt) {
                return new Promise<string>(resolve => {
                    resolveSummary = resolve;
                });
            }
            return Promise.resolve(`${message.origin}-译文`);
        });
        const first = translateWithCache({origin: 'A', pageContext: summaryContext('Concurrent context')});
        const second = translateWithCache({origin: 'B', pageContext: summaryContext('Concurrent context')});
        await flushMicrotasks();
        resolveSummary('Concurrent summary');
        await expect(first).resolves.toBe('A-译文');
        await expect(second).resolves.toBe('B-译文');
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);
        await expect(translateWithCache({origin: 'C', pageContext: summaryContext('Concurrent context')})).resolves.toBe('C-译文');
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);

        mocks.service.mockReset();
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => (
            Promise.resolve(message.summaryPrompt ? '' : `${message.origin}-译文`)
        ));
        await expect(translateWithCache({origin: 'Empty summary', pageContext: summaryContext('Empty context')})).resolves.toBe('Empty summary-译文');
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({pageContext: summaryContext('Empty context')}));

        mocks.service.mockReset();
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => (
            Promise.resolve(message.summaryPrompt ? {notText: true} : `${message.origin}-译文`)
        ));
        await expect(translateWithCache({origin: 'Object summary', pageContext: summaryContext('Object context')})).resolves.toBe('Object summary-译文');
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({pageContext: summaryContext('Object context')}));

        mocks.service.mockReset();
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) return Promise.reject(new Error('summary failed'));
            return Promise.resolve(`${message.origin}-译文`);
        });
        const summaryWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await expect(translateWithCache({origin: 'Failed summary', pageContext: summaryContext('Failed context')})).resolves.toBe('Failed summary-译文');
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({pageContext: summaryContext('Failed context')}));
        expect(summaryWarn).toHaveBeenCalledWith(
            '[FluentRead] page context summary failed; using extracted context:',
            expect.any(Error),
        );
        summaryWarn.mockRestore();

        mocks.service.mockReset();
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => (
            Promise.resolve(message.summaryPrompt ? `Summary ${message.summaryPrompt}` : `${message.origin}-译文`)
        ));
        for (let index = 0; index < 9; index += 1) {
            await translateWithCache({origin: `Evict ${index}`, pageContext: summaryContext(`Evict context ${index}`)});
        }
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(9);

        mocks.service.mockReset();
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => (
            message.summaryPrompt
                ? Promise.reject(new Error('summary failed'))
                : Promise.resolve(`${message.origin}-译文`)
        ));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
            throw new Error('warn failed');
        });
        await expect(translateWithCache({origin: 'Reject summary', pageContext: summaryContext('Reject context')}))
            .resolves.toBe('Reject summary-译文');
        warn.mockRestore();
    });

    it('摘要耗时不同的相同入口预算请求仍共享正文 pending', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const timestamps = [0, 1_000, 1_000, 1_000];
        installBroker(() => timestamps.shift() ?? 1_000);
        const bodyProvider = deferred<string>();
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => {
            if (message.summaryPrompt) return Promise.resolve('共享摘要');
            return bodyProvider.promise;
        });

        // 步骤 1：首个请求用 1 秒生成摘要，正文只剩 3 秒。
        const summarizedFirst = translateWithCache({
            origin: 'Same deadline',
            pageContext: 'Same article',
            requestTimeoutMs: 4_000,
        });
        await flushMicrotasks(100);
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            origin: 'Same deadline',
            requestTimeoutMs: 3_000,
        }));

        // 步骤 2：后发请求直接命中摘要，正文虽仍有 4 秒，但入口预算相同，必须复用现有工作。
        const cachedSummarySecond = translateWithCache({
            origin: 'Same deadline',
            pageContext: 'Same article',
            requestTimeoutMs: 4_000,
        });
        await flushMicrotasks(100);
        const translationCalls = mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt);
        expect(translationCalls.map(([message]) => message.requestTimeoutMs)).toEqual([3_000]);

        bodyProvider.resolve('共享正文译文');
        await expect(Promise.all([summarizedFirst, cachedSummarySecond]))
            .resolves.toEqual(['共享正文译文', '共享正文译文']);
    });

    it('持久摘要读取耗时计入绝对总预算，4 秒请求只给正文剩余 500 毫秒', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.cacheGet
            .mockImplementationOnce(() => new Promise<string>(resolve => {
                setTimeout(() => resolve('持久摘要上下文'), 3_500);
            }))
            .mockResolvedValue(null);
        let bodySignal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {abortSignal?: AbortSignal; summaryPrompt?: string}) => {
            if (message.summaryPrompt) throw new Error('命中持久摘要后不应生成新摘要');
            bodySignal = message.abortSignal;
            return new Promise<string>(() => undefined);
        });

        const request = translateWithCache({
            origin: 'Exact total budget',
            pageContext: summaryContext('Cached article context'),
            requestTimeoutMs: 4_000,
        });
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await vi.advanceTimersByTimeAsync(3_500);
        await flushMicrotasks(20);
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            origin: 'Exact total budget',
            requestTimeoutMs: 500,
        }));
        expect(bodySignal?.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(499);
        expect(bodySignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await rejection;
        expect(bodySignal?.aborted).toBe(true);
    });

    it('正文缓存读取耗时会从单条 provider deadline 中精确扣除', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.cacheGet.mockImplementationOnce(() => new Promise<null>(resolve => {
            setTimeout(() => resolve(null), 3_500);
        }));
        let signal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {abortSignal?: AbortSignal}) => {
            signal = message.abortSignal;
            return new Promise<string>(() => undefined);
        });

        const request = translateWithCache({origin: 'Slow single cache', requestTimeoutMs: 4_000});
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await vi.advanceTimersByTimeAsync(3_500);
        await flushMicrotasks(20);
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            origin: 'Slow single cache',
            requestTimeoutMs: 500,
        }));
        await vi.advanceTimersByTimeAsync(500);
        await rejection;
        expect(signal?.aborted).toBe(true);
    });

    it('分项缓存读取耗时会从批量 provider deadline 中精确扣除', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.cacheGet.mockImplementation(() => new Promise<null>(resolve => {
            setTimeout(() => resolve(null), 3_500);
        }));
        let signal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {abortSignal?: AbortSignal}) => {
            signal = message.abortSignal;
            return new Promise<string[]>(() => undefined);
        });

        const request = translateWithCache({origin: ['A', 'B'], requestTimeoutMs: 4_000});
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await vi.advanceTimersByTimeAsync(3_500);
        await flushMicrotasks(20);
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            origin: ['A', 'B'],
            requestTimeoutMs: 500,
        }));
        await vi.advanceTimersByTimeAsync(500);
        await rejection;
        expect(signal?.aborted).toBe(true);
    });

    it('批量缓存读取超过绝对 deadline 后立即失败，且迟到结果不再启动 provider', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.cacheGet.mockImplementation(() => new Promise<null>(resolve => {
            setTimeout(() => resolve(null), 5_000);
        }));

        const request = translateWithCache({origin: ['A', 'B'], requestTimeoutMs: 4_000});
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await vi.advanceTimersByTimeAsync(4_000);
        await rejection;
        expect(mocks.service).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1_000);
        await flushMicrotasks(20);
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('上层事务标记的 500 毫秒剩余预算不会被公开入口下限抬高', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        let signal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {abortSignal?: AbortSignal}) => {
            signal = message.abortSignal;
            return new Promise<string>(() => undefined);
        });

        const request = translateWithCache(markTranslationRemainingBudget({
            origin: 'Internal remaining budget',
            requestTimeoutMs: 500,
            useCache: false,
        }));
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await flushMicrotasks(20);
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({requestTimeoutMs: 500}));
        await vi.advanceTimersByTimeAsync(499);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await rejection;
        expect(signal?.aborted).toBe(true);
    });

    it('内部 500 毫秒剩余预算覆盖悬挂 configReady，超时后不启动 provider', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const ready = deferred<void>();
        installBroker(undefined, ready.promise);

        const request = translateWithCache(markTranslationRemainingBudget({
            origin: 'Never ready',
            requestTimeoutMs: 500,
            useCache: false,
        }));
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await vi.advanceTimersByTimeAsync(500);
        await rejection;
        expect(mocks.service).not.toHaveBeenCalled();

        ready.resolve();
        await flushMicrotasks(20);
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('公开 500 毫秒预算仍归一为一秒，并从入口扣除 configReady 的 600 毫秒', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const ready = deferred<void>();
        installBroker(undefined, ready.promise);
        let signal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {abortSignal?: AbortSignal}) => {
            signal = message.abortSignal;
            return new Promise<string>(() => undefined);
        });

        const request = translateWithCache({
            origin: 'Delayed ready',
            requestTimeoutMs: 500,
            useCache: false,
        });
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await vi.advanceTimersByTimeAsync(599);
        expect(mocks.service).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        ready.resolve();
        await flushMicrotasks(20);
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({requestTimeoutMs: 400}));

        await vi.advanceTimersByTimeAsync(399);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await rejection;
        expect(signal?.aborted).toBe(true);
    });

    it('无显式预算时 configReady 悬挂也在入口 45 秒绝对 deadline 失败', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const ready = deferred<void>();
        installBroker(undefined, ready.promise);

        const request = translateWithCache({origin: 'Default ready deadline'});
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await vi.advanceTimersByTimeAsync(44_999);
        expect(mocks.service).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await rejection;
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('无显式预算时正文缓存悬挂也在入口 45 秒绝对 deadline 失败', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.cacheGet.mockImplementation(() => new Promise<null>(() => undefined));

        const request = translateWithCache({origin: 'Default cache deadline'});
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await vi.advanceTimersByTimeAsync(45_000);
        await rejection;
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('摘要缓存写入在消息响应前形成 barrier，完成后才继续正文 provider', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const summaryWrite = deferred<boolean>();
        mocks.cacheSet
            .mockImplementationOnce(() => summaryWrite.promise)
            .mockResolvedValue(true);
        mocks.service.mockImplementation((message: {origin: string; summaryPrompt?: string}) => (
            Promise.resolve(message.summaryPrompt ? '页面摘要' : `${message.origin}-译文`)
        ));

        let settled = false;
        const request = translateWithCache({origin: 'Body', pageContext: summaryContext('Article')});
        void request.finally(() => {
            settled = true;
        });
        await vi.waitFor(() => expect(mocks.cacheSet).toHaveBeenCalledOnce());
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(0);
        expect(settled).toBe(false);

        summaryWrite.resolve(true);
        await expect(request).resolves.toBe('Body-译文');
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(1);
    });

    it('单条缓存写悬挂时消息保持未完成，写入完成后释放 pending', async () => {
        const write = deferred<boolean>();
        mocks.cacheSet.mockImplementationOnce(async (key: string, value: string) => {
            await write.promise;
            mocks.cacheStore.set(key, value);
            return true;
        });
        mocks.service.mockResolvedValueOnce('首个译文');

        let settled = false;
        const request = translateWithCache({origin: 'Deferred single'});
        void request.finally(() => {
            settled = true;
        });
        await vi.waitFor(() => expect(mocks.cacheSet).toHaveBeenCalledOnce());
        expect(settled).toBe(false);
        expect(mocks.service).toHaveBeenCalledOnce();

        write.resolve(true);
        await expect(request).resolves.toBe('首个译文');
        await expect(translateWithCache({origin: 'Deferred single'})).resolves.toBe('首个译文');
        expect(mocks.service).toHaveBeenCalledOnce();
    });

    it('单条缓存写超过宽限期后复用待写值，clear 仍等待旧写并使其失效', async () => {
        vi.useFakeTimers();
        installBroker(undefined, Promise.resolve(), true, 25);
        const lateWrite = deferred<boolean>();
        mocks.cacheSet
            .mockImplementationOnce(async (key: string, value: string) => {
                await lateWrite.promise;
                mocks.cacheStore.set(key, value);
                return true;
            })
            .mockResolvedValueOnce(true);
        mocks.service
            .mockResolvedValueOnce('宽限期首译')
            .mockResolvedValueOnce('清理后重译');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        let settled = false;
        const request = translateWithCache({origin: 'Hung cache persistence'});
        void request.finally(() => { settled = true; });
        await flushMicrotasks(100);
        expect(mocks.cacheSet).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(24);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(request).resolves.toBe('宽限期首译');
        expect(warn).toHaveBeenCalledWith(
            '[FluentRead] translation cache write timed out:',
            expect.any(Error),
        );

        await flushMicrotasks();
        mocks.cacheGet.mockClear();
        await expect(translateWithCache({origin: 'Hung cache persistence'})).resolves.toBe('宽限期首译');
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.service).toHaveBeenCalledOnce();

        const clearing = clearTranslationCache();
        await flushMicrotasks();
        expect(mocks.cacheClear).not.toHaveBeenCalled();
        lateWrite.resolve(true);
        await clearing;
        expect(mocks.cacheClear).toHaveBeenCalledOnce();
        expect(mocks.cacheStore.size).toBe(0);

        await expect(translateWithCache({origin: 'Hung cache persistence'})).resolves.toBe('清理后重译');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('批量缓存写超过宽限期后按 item key 复用待写值', async () => {
        vi.useFakeTimers();
        installBroker(undefined, Promise.resolve(), true, 25);
        const lateWrites = deferred<boolean>();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.cacheSet.mockImplementation(async (key: string, value: string) => {
            await lateWrites.promise;
            mocks.cacheStore.set(key, value);
            return true;
        });
        mocks.service.mockResolvedValueOnce(['待写 A', '待写 B']);

        const first = translateWithCache({origin: ['Pending batch A', 'Pending batch B']});
        await flushMicrotasks(100);
        expect(mocks.cacheSet).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(25);
        await expect(first).resolves.toEqual(['待写 A', '待写 B']);

        // 反转整批身份，确保本次不是 pendingBatches 的整批 Promise 复用，而是逐项命中待写值。
        await flushMicrotasks();
        mocks.cacheGet.mockClear();
        await expect(translateWithCache({origin: ['Pending batch B', 'Pending batch A']}))
            .resolves.toEqual(['待写 B', '待写 A']);
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.service).toHaveBeenCalledOnce();

        const clearing = clearTranslationCache();
        await flushMicrotasks();
        expect(mocks.cacheClear).not.toHaveBeenCalled();
        lateWrites.resolve(true);
        await clearing;
        expect(mocks.cacheClear).toHaveBeenCalledOnce();
        expect(mocks.cacheStore.size).toBe(0);
    });

    it('迟到缓存写失败后移除待写值并允许重新请求 provider', async () => {
        vi.useFakeTimers();
        installBroker(undefined, Promise.resolve(), true, 25);
        const lateFailure = deferred<boolean>();
        const failure = new Error('late cache set failed');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.cacheSet
            .mockImplementationOnce(() => lateFailure.promise)
            .mockResolvedValueOnce(true);
        mocks.service
            .mockResolvedValueOnce('失败前可复用译文')
            .mockResolvedValueOnce('持久化失败后重译');

        const first = translateWithCache({origin: 'Late failed persistence'});
        await flushMicrotasks(100);
        await vi.advanceTimersByTimeAsync(25);
        await expect(first).resolves.toBe('失败前可复用译文');
        await flushMicrotasks();
        await expect(translateWithCache({origin: 'Late failed persistence'}))
            .resolves.toBe('失败前可复用译文');
        expect(mocks.service).toHaveBeenCalledOnce();

        lateFailure.reject(failure);
        await flushMicrotasks(100);
        expect(warn).toHaveBeenCalledWith('[FluentRead] translation cache write failed:', failure);

        await expect(translateWithCache({origin: 'Late failed persistence'}))
            .resolves.toBe('持久化失败后重译');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('批量缓存写全部完成前消息保持未完成，完成后整批可从缓存复用', async () => {
        const writes = deferred<boolean>();
        mocks.cacheSet.mockImplementation(async (key: string, value: string) => {
            await writes.promise;
            mocks.cacheStore.set(key, value);
            return true;
        });
        mocks.service.mockResolvedValueOnce(['首个 A', '首个 B']);

        let settled = false;
        const request = translateWithCache({origin: ['Deferred A', 'Deferred B']});
        void request.finally(() => {
            settled = true;
        });
        await vi.waitFor(() => expect(mocks.cacheSet).toHaveBeenCalledTimes(2));
        expect(settled).toBe(false);
        expect(mocks.service).toHaveBeenCalledOnce();

        writes.resolve(true);
        await expect(request).resolves.toEqual(['首个 A', '首个 B']);
        await expect(translateWithCache({origin: ['Deferred A', 'Deferred B']}))
            .resolves.toEqual(['首个 A', '首个 B']);
        expect(mocks.service).toHaveBeenCalledOnce();
    });

    it('缓存写失败只记录旁路诊断，不产生 unhandled rejection 或覆盖译文', async () => {
        const failure = new Error('cache set failed');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.cacheSet.mockRejectedValueOnce(failure);
        mocks.service.mockResolvedValueOnce('成功译文');

        await expect(translateWithCache({origin: 'Rejected set'})).resolves.toBe('成功译文');
        await flushMicrotasks();
        expect(warn).toHaveBeenCalledWith('[FluentRead] translation cache write failed:', failure);
    });

    it('clear 等待已开始的迟到写，随后清库避免旧译文复活', async () => {
        const lateWrite = deferred<boolean>();
        mocks.cacheSet.mockImplementationOnce(async (key: string, value: string) => {
            await lateWrite.promise;
            mocks.cacheStore.set(key, value);
            return true;
        });
        mocks.service.mockResolvedValueOnce('迟到缓存译文');

        const translation = translateWithCache({origin: 'Late set before clear'});
        await vi.waitFor(() => expect(mocks.cacheSet).toHaveBeenCalledOnce());
        const clearing = clearTranslationCache();
        await flushMicrotasks();
        expect(mocks.cacheClear).not.toHaveBeenCalled();

        lateWrite.resolve(true);
        await expect(translation).resolves.toBe('迟到缓存译文');
        await clearing;
        expect(mocks.cacheClear).toHaveBeenCalledOnce();
        expect(mocks.cacheStore.size).toBe(0);
    });

    it('关闭缓存时 AI 上下文只做请求内去重，不读写或复用任何摘要缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        let resolveFirstSummary!: (value: string) => void;
        let summaryCalls = 0;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (!message.summaryPrompt) return Promise.resolve(`${message.origin}-译文`);
            summaryCalls += 1;
            if (summaryCalls === 1) {
                return new Promise<string>((resolve) => {
                    resolveFirstSummary = resolve;
                });
            }
            return Promise.resolve(`摘要 ${summaryCalls}`);
        });
        mocks.cacheGet.mockClear();
        mocks.cacheSet.mockClear();

        const first = translateWithCache({origin: 'A', pageContext: summaryContext('private context'), useCache: false});
        const second = translateWithCache({origin: 'B', pageContext: summaryContext('private context'), useCache: false});
        await flushMicrotasks();
        expect(summaryCalls).toBe(1);
        resolveFirstSummary('请求内共享摘要');
        await expect(Promise.all([first, second])).resolves.toEqual(['A-译文', 'B-译文']);

        await expect(translateWithCache({origin: 'C', pageContext: summaryContext('private context'), useCache: false}))
            .resolves.toBe('C-译文');
        expect(summaryCalls).toBe(2);

        mocks.config.useCache = false;
        await expect(translateWithCache({origin: 'D', pageContext: summaryContext('global no-cache context')}))
            .resolves.toBe('D-译文');
        expect(summaryCalls).toBe(3);
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('摘要 provider 超时会中止信号、释放 pending、允许重试且忽略迟到缓存写入', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        vi.useFakeTimers();
        const lateSummary = deferred<string>();
        const summarySignals: AbortSignal[] = [];
        let summaryCalls = 0;
        mocks.service.mockImplementation((message: {
            abortSignal?: AbortSignal;
            origin: string;
            requestTimeoutMs?: number;
            summaryPrompt?: string;
        }) => {
            if (!message.summaryPrompt) return Promise.resolve(`${message.origin}-译文`);
            summaryCalls += 1;
            if (message.abortSignal) summarySignals.push(message.abortSignal);
            return summaryCalls === 1 ? lateSummary.promise : Promise.resolve('新摘要');
        });
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        const summaryKey = cacheKey({
            requestMode: 'page-summary',
            pageSummaryPolicy: {version: 2},
            sourceLanguage: 'auto',
            targetLanguage: '',
            sourceText: summaryContext('Retry context'),
            service: 'ai',
            model: 'ai-model',
            modelThinking: false,
            endpoint: '',
            customBody: '',
        });
        const first = translateWithCache({
            origin: 'First',
            pageContext: summaryContext('Retry context'),
            requestTimeoutMs: 4_000,
        });
        await flushMicrotasks(20);
        expect(summarySignals[0]?.aborted).toBe(false);
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            summaryPrompt: 'summarize:' + summaryContext('Retry context'),
            requestTimeoutMs: 1_000,
        }));

        await vi.advanceTimersByTimeAsync(1_000);
        await expect(first).resolves.toBe('First-译文');
        expect(summarySignals[0]?.aborted).toBe(true);
        expect(mocks.cacheStore.has(summaryKey)).toBe(false);

        await expect(translateWithCache({
            origin: 'Second',
            pageContext: summaryContext('Retry context'),
            requestTimeoutMs: 4_000,
        })).resolves.toBe('Second-译文');
        expect(summaryCalls).toBe(2);
        const freshContext = 'Page summary (AI-generated reference):\n新摘要';
        expect(mocks.cacheStore.get(summaryKey)).toBe(freshContext);
        expect(mocks.cacheSet.mock.calls.filter(([key]) => key === summaryKey)).toHaveLength(1);

        lateSummary.resolve('迟到摘要');
        await flushMicrotasks(20);
        expect(mocks.cacheStore.get(summaryKey)).toBe(freshContext);
        expect(mocks.cacheSet.mock.calls.filter(([key]) => key === summaryKey)).toHaveLength(1);
    });

    it('没有显式请求 deadline 时，摘要 provider 仍在十秒后中止并回退原上下文', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        vi.useFakeTimers();
        let summarySignal: AbortSignal | undefined;
        mocks.service.mockImplementation((message: {abortSignal?: AbortSignal; origin: string; summaryPrompt?: string}) => {
            if (message.summaryPrompt) {
                summarySignal = message.abortSignal;
                return new Promise<string>(() => undefined);
            }
            return Promise.resolve(`${message.origin}-译文`);
        });
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        let settled = false;
        const request = translateWithCache({
            origin: 'Default summary deadline',
            pageContext: summaryContext('Default deadline context'),
            useCache: false,
        }).finally(() => {
            settled = true;
        });
        await flushMicrotasks(20);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).toBe(false);
        expect(summarySignal?.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await expect(request).resolves.toBe('Default summary deadline-译文');
        expect(summarySignal?.aborted).toBe(true);
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({
            origin: 'Default summary deadline',
            pageContext: summaryContext('Default deadline context'),
        }));
    });

    it('shares one AI summary across cancellable owners and aborts it only after the last waiter leaves', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const summaries: {resolve: (value: string) => void; signal: AbortSignal}[] = [];
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; abortSignal: AbortSignal}) => {
            if (!message.summaryPrompt) return Promise.resolve(`${message.origin}-译文`);
            return new Promise<string>(resolve => summaries.push({resolve, signal: message.abortSignal}));
        });
        const controlled = (origin: string, owner: string, controller: AbortController) => translateWithCache(
            attachTranslationRequestControl({origin, pageContext: summaryContext('Owner context')}, {signal: controller.signal, ownershipKey: owner}),
        );
        const firstController = new AbortController(), secondController = new AbortController();
        const first = controlled('A', 'summary-owner-a', firstController).catch(error => error);
        const second = controlled('B', 'summary-owner-b', secondController);
        await flushMicrotasks();
        expect(summaries).toHaveLength(1);
        firstController.abort();
        expect(await first).toMatchObject({name: 'AbortError'});
        expect(summaries[0]!.signal.aborted).toBe(false);
        summaries[0]!.resolve('Owner summary');
        await expect(second).resolves.toBe('B-译文');

        const lastController = new AbortController();
        const lastContext = summaryContext('Last waiter context');
        mocks.service.mockClear();
        const lone = translateWithCache(attachTranslationRequestControl({origin: 'D', pageContext: lastContext}, {
            signal: lastController.signal, ownershipKey: 'summary-owner-d'}),
        ).catch(error => error);
        await flushMicrotasks();
        lastController.abort();
        expect(await lone).toMatchObject({name: 'AbortError'});
        expect(summaries.at(-1)!.signal.aborted).toBe(true);
        const retry = translateWithCache({origin: 'E', pageContext: lastContext});
        await flushMicrotasks();
        summaries.at(-1)!.resolve('Fresh summary');
        await expect(retry).resolves.toBe('E-译文');
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(2);
    });

    it('falls back to raw page context when summary budget expires and reports total budget exhaustion', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) return new Promise<string>(() => undefined);
            return Promise.resolve(`${message.origin}-译文`);
        });

        const timed = translateWithCache({
            origin: 'Budgeted',
            pageContext: summaryContext('Slow context'),
            requestTimeoutMs: 4_000,
            useCache: false,
        });
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(timed).resolves.toBe('Budgeted-译文');
        expect(mocks.service).toHaveBeenLastCalledWith(expect.objectContaining({
            pageContext: summaryContext('Slow context'),
            requestTimeoutMs: 3_000,
        }));

        mocks.service.mockReset();
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) {
                return new Promise<string>(resolve => {
                    setTimeout(() => resolve('Late summary'), 1_500);
                });
            }
            return Promise.resolve(`${message.origin}-译文`);
        });
        const late = translateWithCache({
            origin: 'Late budget',
            pageContext: summaryContext('Late context'),
            requestTimeoutMs: 4_000,
            useCache: false,
        });
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(late).resolves.toBe('Late budget-译文');
        await vi.advanceTimersByTimeAsync(500);

        vi.useRealTimers();
        vi.spyOn(Date, 'now')
            .mockReturnValueOnce(0)
            .mockReturnValueOnce(4_000);
        mocks.service.mockReset();
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => (
            Promise.resolve(message.summaryPrompt ? 'Too late summary' : 'never')
        ));
        await expect(translateWithCache({
            origin: 'Timeout',
            pageContext: summaryContext('Timeout context'),
            requestTimeoutMs: 4_000,
            useCache: false,
        })).rejects.toThrow('翻译请求超时');
        expect(mocks.service.mock.calls.filter(([message]) => !message.summaryPrompt)).toHaveLength(0);
    });

    it('keeps AI summary disabled for non-finite budgets and blank page contexts', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.service.mockResolvedValue('译文');

        await expect(translateWithCache({
            origin: 'Blank context',
            pageContext: '   ',
            requestTimeoutMs: Number.NaN,
            useCache: false,
        })).resolves.toBe('译文');

        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({
            pageContext: '',
        }));
    });

    it('clears persisted and summary caches and exposes cleanup', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => (
            Promise.resolve(message.summaryPrompt ? 'Summary' : '译文')
        ));

        await translateWithCache({origin: 'Before clear', pageContext: summaryContext('Clear context')});
        await clearTranslationCache();
        await translateWithCache({origin: 'After clear', pageContext: summaryContext('Clear context')});
        await cleanupTranslationCache();

        expect(mocks.cacheClear).toHaveBeenCalledOnce();
        expect(mocks.cacheCleanup).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(2);
    });

    it('清理后完成的旧摘要读取不会重新填充内存缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const staleSummary = deferred<string>();
        mocks.cacheGet.mockImplementationOnce(() => staleSummary.promise);
        mocks.service.mockImplementation(async (message: {summaryPrompt?: string}) =>
            message.summaryPrompt ? 'Fresh summary' : '正文译文');

        const pageContext = summaryContext('Shared page context');
        const oldRequest = translateWithCache({origin: 'Before clearing cache', pageContext});
        await vi.waitFor(() => expect(mocks.cacheGet).toHaveBeenCalledOnce());
        await clearTranslationCache();
        staleSummary.resolve('Stale summary');
        await expect(oldRequest).resolves.toBe('正文译文');
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(0);
        expect(mocks.cacheSet).not.toHaveBeenCalled();

        await expect(translateWithCache({origin: 'After clearing cache', pageContext})).resolves.toBe('正文译文');
        expect(mocks.service.mock.calls.filter(([message]) => message.summaryPrompt)).toHaveLength(1);
    });

    it('清理期间使未完成的单条与批量请求失效，旧结果不能重新写缓存或继续参与去重', async () => {
        let resolveSingle!: (value: string) => void;
        mocks.service.mockImplementationOnce(() => new Promise<string>((resolve) => {
            resolveSingle = resolve;
        }));
        const staleSingle = translateWithCache({origin: 'stale-single'});
        await flushMicrotasks();

        await clearTranslationCache();
        resolveSingle('旧单条译文');
        await expect(staleSingle).resolves.toBe('旧单条译文');
        expect(mocks.cacheSet).not.toHaveBeenCalled();

        mocks.service.mockResolvedValueOnce('新单条译文');
        await expect(translateWithCache({origin: 'stale-single'})).resolves.toBe('新单条译文');
        expect(mocks.service).toHaveBeenCalledTimes(2);

        mocks.cacheSet.mockClear();
        let resolveBatch!: (value: string[]) => void;
        mocks.service.mockImplementationOnce(() => new Promise<string[]>((resolve) => {
            resolveBatch = resolve;
        }));
        const staleBatch = translateWithCache({origin: ['stale-a', 'stale-b']});
        await flushMicrotasks();

        await clearTranslationCache();
        resolveBatch(['旧 A', '旧 B']);
        await expect(staleBatch).resolves.toEqual(['旧 A', '旧 B']);
        expect(mocks.cacheSet).not.toHaveBeenCalled();

        mocks.service.mockResolvedValueOnce(['新 A', '新 B']);
        await expect(translateWithCache({origin: ['stale-a', 'stale-b']})).resolves.toEqual(['新 A', '新 B']);
        expect(mocks.service).toHaveBeenCalledTimes(4);
    });

    it('清理使未完成的 AI 摘要失效，完成后的原请求可用但下一请求必须重新生成摘要', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        let resolveSummary!: (value: string) => void;
        let summaryCalls = 0;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (!message.summaryPrompt) return Promise.resolve(`${message.origin}-译文`);
            summaryCalls += 1;
            if (summaryCalls === 1) {
                return new Promise<string>((resolve) => {
                    resolveSummary = resolve;
                });
            }
            return Promise.resolve('新摘要');
        });

        const staleRequest = translateWithCache({
            origin: '旧请求',
            pageContext: summaryContext('同一页面上下文'),
            useCache: true,
        });
        await flushMicrotasks();
        await clearTranslationCache();
        resolveSummary('迟到摘要');
        await expect(staleRequest).resolves.toBe('旧请求-译文');
        expect(mocks.cacheSet).not.toHaveBeenCalled();

        await expect(translateWithCache({
            origin: '新请求',
            pageContext: summaryContext('同一页面上下文'),
            useCache: true,
        })).resolves.toBe('新请求-译文');
        expect(summaryCalls).toBe(2);
        expect(mocks.cacheSet).toHaveBeenCalledTimes(2);
    });

    it('旧摘要在 clear 后才进入正文时，正文 pending 不得被新代请求复用', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.config.useCache = false;
        const oldSummary = deferred<string>();
        const oldBody = deferred<string>();
        const freshSummary = deferred<string>();
        const freshBody = deferred<string>();
        let summaryCalls = 0;
        let bodyCalls = 0;
        mocks.service.mockImplementation((message: {summaryPrompt?: string}) => {
            if (message.summaryPrompt) {
                summaryCalls += 1;
                return summaryCalls === 1 ? oldSummary.promise : freshSummary.promise;
            }
            bodyCalls += 1;
            return bodyCalls === 1 ? oldBody.promise : freshBody.promise;
        });
        const message = {
            origin: 'generation-sensitive-body',
            pageContext: summaryContext('shared generation context'),
            useCache: false,
        } as const;

        const staleRequest = translateWithCache({...message});
        await vi.waitFor(() => expect(summaryCalls).toBe(1));
        await clearTranslationCache();

        oldSummary.resolve('shared summary');
        await vi.waitFor(() => expect(bodyCalls).toBe(1));

        const freshRequest = translateWithCache({...message});
        await vi.waitFor(() => expect(summaryCalls).toBe(2));
        freshSummary.resolve('shared summary');
        await vi.waitFor(() => expect(bodyCalls).toBe(2));

        freshBody.resolve('新代正文译文');
        await expect(freshRequest).resolves.toBe('新代正文译文');
        oldBody.resolve('旧代正文译文');
        await expect(staleRequest).resolves.toBe('旧代正文译文');
        expect(mocks.service).toHaveBeenCalledTimes(4);
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('清理会等待已经进入存储适配器的旧写入，再执行最终清库', async () => {
        let releaseWrite!: () => void;
        mocks.service.mockResolvedValueOnce('待清理译文');
        mocks.cacheSet.mockImplementationOnce(async (key: string, value: string) => {
            await new Promise<void>((resolve) => {
                releaseWrite = resolve;
            });
            mocks.cacheStore.set(key, value);
            return true;
        });

        const translation = translateWithCache({origin: 'write-race'});
        await vi.waitFor(() => expect(mocks.cacheSet).toHaveBeenCalledOnce());
        const clearing = clearTranslationCache();
        await flushMicrotasks();
        expect(mocks.cacheClear).not.toHaveBeenCalled();

        releaseWrite();
        await expect(translation).resolves.toBe('待清理译文');
        await clearing;
        expect(mocks.cacheClear).toHaveBeenCalledOnce();
        expect(mocks.cacheStore.size).toBe(0);
    });

    it('清理期间的新缓存请求等待所有连续 clear，随后读取、翻译并持久化新值', async () => {
        const staleWrite = deferred<boolean>();
        mocks.cacheSet.mockImplementationOnce(async (key: string, value: string) => {
            await staleWrite.promise;
            mocks.cacheStore.set(key, value);
            return true;
        });
        mocks.service
            .mockResolvedValueOnce('清理前旧译文')
            .mockResolvedValueOnce('连续清理后新译文');

        const staleRequest = translateWithCache({origin: 'clear-barrier-source'});
        await vi.waitFor(() => expect(mocks.cacheSet).toHaveBeenCalledOnce());
        const firstClear = clearTranslationCache();

        mocks.cacheGet.mockClear();
        const freshRequest = translateWithCache({origin: 'clear-barrier-source'});
        await flushMicrotasks();
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.service).toHaveBeenCalledOnce();

        // 请求已经在等待第一道屏障后再加入第二次 clear；不能从两次 clear
        // 之间的短窗口继续执行。
        const secondClear = clearTranslationCache();
        await flushMicrotasks();
        expect(mocks.cacheClear).not.toHaveBeenCalled();
        expect(mocks.cacheGet).not.toHaveBeenCalled();

        staleWrite.resolve(true);
        await expect(staleRequest).resolves.toBe('清理前旧译文');
        await Promise.all([firstClear, secondClear]);
        await expect(freshRequest).resolves.toBe('连续清理后新译文');

        expect(mocks.cacheClear).toHaveBeenCalledTimes(2);
        expect(mocks.cacheGet).toHaveBeenCalledOnce();
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).toHaveBeenCalledTimes(2);
        await expect(translateWithCache({origin: 'clear-barrier-source'}))
            .resolves.toBe('连续清理后新译文');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('清理失败仍释放后续清理及翻译请求的等待', async () => {
        const firstClear = deferred<void>();
        const failure = new Error('cache clear failed');
        mocks.cacheClear.mockImplementationOnce(() => firstClear.promise);

        const failed = expect(clearTranslationCache()).rejects.toBe(failure);
        const nextClear = clearTranslationCache();
        const translation = translateWithCache({origin: 'After the failed cache clear'});
        await flushMicrotasks();
        expect(mocks.cacheClear).toHaveBeenCalledOnce();
        expect(mocks.cacheGet).not.toHaveBeenCalled();

        firstClear.reject(failure);
        await failed;
        await nextClear;
        await expect(translation).resolves.toBe('默认译文');
        expect(mocks.cacheClear).toHaveBeenCalledTimes(2);
        expect(mocks.cacheGet).toHaveBeenCalledOnce();
    });

    it('等待 clear 屏障仍服从调用方取消和绝对 deadline', async () => {
        vi.useFakeTimers();
        installBroker(undefined, Promise.resolve(), true, 5_000);
        const staleWrite = deferred<boolean>();
        mocks.cacheSet.mockImplementationOnce(async (key: string, value: string) => {
            await staleWrite.promise;
            mocks.cacheStore.set(key, value);
            return true;
        });
        mocks.service.mockResolvedValueOnce('占用清理屏障的旧译文');

        const staleRequest = translateWithCache({origin: 'barrier-owner'});
        await flushMicrotasks(100);
        expect(mocks.cacheSet).toHaveBeenCalledOnce();
        const clearing = clearTranslationCache();

        const controller = new AbortController();
        const aborted = translateWithCache(attachTranslationRequestControl({
            origin: 'aborted-during-clear',
        }, {
            signal: controller.signal,
            ownershipKey: 'clear-barrier-abort',
        }));
        const timedOut = translateWithCache({
            origin: 'timed-out-during-clear',
            requestTimeoutMs: 1_000,
        });
        const timedOutOutcome = timedOut.catch((error: unknown) => error);
        await flushMicrotasks();
        controller.abort();
        await expect(aborted).rejects.toMatchObject({name: 'AbortError'});

        await vi.advanceTimersByTimeAsync(1_000);
        await expect(timedOutOutcome).resolves.toMatchObject({
            name: 'TranslationProviderDeadlineError',
        });
        expect(mocks.service).toHaveBeenCalledOnce();

        staleWrite.resolve(true);
        await expect(staleRequest).resolves.toBe('占用清理屏障的旧译文');
        await clearing;
        expect(mocks.cacheClear).toHaveBeenCalledOnce();
    });

    it('records every cache identity input expected by the broker contract', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.enableAIContext = true;
        mocks.config.customBody.aiSdk = '{"temperature":0}';
        mocks.config.system_role.aiSdk = 'system';
        mocks.config.user_role.aiSdk = 'user';
        mocks.config.deepseekApiType = 'reasoner';
        mocks.config.modelThinking = {aiSdk: {'ai-sdk-model': true}};

        await translateWithCache({
            origin: 'Identity',
            pageContext: summaryContext('Identity context'),
            sourceLanguage: 'en',
            targetLanguage: 'fr',
        });

        const identities = mocks.buildTranslationCacheKey.mock.calls.map(([identity]) => identity as CacheIdentity);
        expect(identities).toEqual(expect.arrayContaining([
            expect.objectContaining({
                requestMode: 'page-summary',
            pageSummaryPolicy: {version: 2},
                customBody: '{"temperature":0}',
                endpoint: 'https://aiSdk.endpoint.test',
                model: 'ai-sdk-model',
                modelThinking: true,
                sourceText: summaryContext('Identity context'),
                transportProfile: 'ai-sdk-profile',
            }),
            expect.objectContaining({
                requestMode: 'single',
                customBody: '{"temperature":0}',
                deepseekApiType: 'reasoner',
                endpoint: 'https://aiSdk.endpoint.test',
                model: 'ai-sdk-model',
                modelThinking: true,
                pageContext: expect.stringContaining('Identity context'),
                sourceLanguage: 'en',
                sourceText: 'Identity',
                systemRole: 'system',
                targetLanguage: 'fr',
                transportProfile: 'ai-sdk-profile',
                userRole: 'user',
            }),
        ]));

        expect(cacheIdentityAt(0)).toMatchObject({requestMode: 'page-summary'});
    });

    it('按模型 Thinking 状态隔离缓存，并把冻结值传给 provider', async () => {
        mocks.config.service = 'ai';
        mocks.config.modelThinking = {ai: {'ai-model': false}};
        mocks.service.mockImplementation((message: {thinkingOverride?: boolean}) => (
            Promise.resolve(message.thinkingOverride ? '思考译文' : '快速译文')
        ));

        await expect(translateWithCache({origin: 'same-thinking-source'})).resolves.toBe('快速译文');
        mocks.config.modelThinking = {ai: {'ai-model': true}};
        await expect(translateWithCache({origin: 'same-thinking-source'})).resolves.toBe('思考译文');
        mocks.config.modelThinking = {ai: {'ai-model': false}};
        await expect(translateWithCache({origin: 'same-thinking-source'})).resolves.toBe('快速译文');
        await expect(translateWithCache({
            origin: 'request-thinking-override',
            thinkingOverride: true,
        })).resolves.toBe('思考译文');

        expect(mocks.service).toHaveBeenCalledTimes(3);
        expect(mocks.service.mock.calls.map(([message]) => message.thinkingOverride)).toEqual([false, true, true]);
        expect(translationCacheIdentities()
            .filter((identity) => identity.sourceText === 'same-thinking-source')
            .map((identity) => identity.modelThinking))
            .toEqual([false, true, false]);
        expect(translationCacheIdentities()
            .find((identity) => identity.sourceText === 'request-thinking-override'))
            .toMatchObject({modelThinking: true});
    });

    it('请求级语言覆盖同时进入 provider 与缓存身份，切换目标语言不会复用旧译文', async () => {
        mocks.service.mockImplementation(async (message: {sourceLanguage?: string; targetLanguage?: string}) =>
            `${message.sourceLanguage}->${message.targetLanguage}`);

        await expect(translateWithCache({origin: 'same', sourceLanguage: 'en', targetLanguage: 'ja'}))
            .resolves.toBe('en->ja');
        await expect(translateWithCache({origin: 'same', sourceLanguage: 'en', targetLanguage: 'fr'}))
            .resolves.toBe('en->fr');
        await expect(translateWithCache({origin: 'same', sourceLanguage: 'en', targetLanguage: 'ja'}))
            .resolves.toBe('en->ja');

        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls.map(([message]) => ({
            sourceLanguage: message.sourceLanguage,
            targetLanguage: message.targetLanguage,
        }))).toEqual([
            {sourceLanguage: 'en', targetLanguage: 'ja'},
            {sourceLanguage: 'en', targetLanguage: 'fr'},
        ]);
        expect(translationCacheIdentities()).toEqual(expect.arrayContaining([
            expect.objectContaining({sourceLanguage: 'en', targetLanguage: 'ja'}),
            expect.objectContaining({sourceLanguage: 'en', targetLanguage: 'fr'}),
        ]));
    });

    it.each(['chromeTranslator', 'localTranslation'])('%s auto 检测样本进入缓存与 pending 身份，显式源语言则不分裂缓存', async (service) => {
        mocks.config.service = service;
        mocks.service.mockImplementation(async (message: {sourceLanguageDetectionText?: string}) =>
            `译:${message.sourceLanguageDetectionText || 'explicit'}`);

        await expect(translateWithCache({
            origin: '___FLUENTREAD_packet___',
            sourceLanguageDetectionText: 'Bonjour le monde.',
        })).resolves.toBe('译:Bonjour le monde.');
        await expect(translateWithCache({
            origin: '___FLUENTREAD_packet___',
            sourceLanguageDetectionText: 'これはテストです。',
        })).resolves.toBe('译:これはテストです。');
        await expect(translateWithCache({
            origin: '___FLUENTREAD_packet___',
            sourceLanguageDetectionText: 'Bonjour le monde.',
        })).resolves.toBe('译:Bonjour le monde.');

        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(translationCacheIdentities()).toEqual(expect.arrayContaining([
            expect.objectContaining({
                sourceLanguage: 'auto',
                sourceLanguageDetectionText: 'Bonjour le monde.',
            }),
            expect.objectContaining({
                sourceLanguage: 'auto',
                sourceLanguageDetectionText: 'これはテストです。',
            }),
        ]));

        await clearTranslationCache();
        mocks.service.mockClear();
        mocks.buildTranslationCacheKey.mockClear();
        await expect(translateWithCache({
            origin: 'same explicit source',
            sourceLanguage: 'fr',
            sourceLanguageDetectionText: 'sample A',
        })).resolves.toBe('译:explicit');
        await expect(translateWithCache({
            origin: 'same explicit source',
            sourceLanguage: 'fr',
            sourceLanguageDetectionText: 'sample B',
        })).resolves.toBe('译:explicit');

        expect(mocks.service).toHaveBeenCalledOnce();
        expect(translationCacheIdentities()).not.toEqual(expect.arrayContaining([
            expect.objectContaining({sourceLanguageDetectionText: expect.any(String)}),
        ]));
    });

    it.each(['chromeTranslator', 'localTranslation'])('%s auto 无缓存并发请求以检测样本区分 pending，并合并相同样本', async (service) => {
        mocks.config.service = service;
        const frenchProvider = deferred<string>();
        const japaneseProvider = deferred<string>();
        mocks.service.mockImplementation((message: {sourceLanguageDetectionText?: string}) => {
            if (message.sourceLanguageDetectionText === 'Bonjour le monde.') {
                return frenchProvider.promise;
            }
            return japaneseProvider.promise;
        });

        const french = translateWithCache({
            origin: '___FLUENTREAD_packet___',
            sourceLanguageDetectionText: 'Bonjour le monde.',
            useCache: false,
        });
        const japanese = translateWithCache({
            origin: '___FLUENTREAD_packet___',
            sourceLanguageDetectionText: 'これはテストです。',
            useCache: false,
        });
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledTimes(2));
        frenchProvider.resolve('フランス語訳');
        japaneseProvider.resolve('日本語訳');
        await expect(Promise.all([french, japanese]))
            .resolves.toEqual(['フランス語訳', '日本語訳']);

        mocks.service.mockClear();
        const sharedProvider = deferred<string>();
        mocks.service.mockImplementation(() => sharedProvider.promise);
        const firstShared = translateWithCache({
            origin: '___FLUENTREAD_packet___',
            sourceLanguageDetectionText: 'Bonjour le monde.',
            useCache: false,
        });
        const secondShared = translateWithCache({
            origin: '___FLUENTREAD_packet___',
            sourceLanguageDetectionText: 'Bonjour le monde.',
            useCache: false,
        });
        await vi.waitFor(() => expect(mocks.service).toHaveBeenCalledOnce());
        sharedProvider.resolve('共享译文');
        await expect(Promise.all([firstShared, secondShared]))
            .resolves.toEqual(['共享译文', '共享译文']);
    });

    it('非 Chrome provider 不会收到扩展页面伪造的重复检测正文', async () => {
        await expect(translateWithCache({
            origin: 'cloud source',
            serviceOverride: 'mock',
            sourceLanguageDetectionText: 'must stay local',
        })).resolves.toBe('默认译文');

        expect(mocks.service).toHaveBeenCalledWith(expect.not.objectContaining({
            sourceLanguageDetectionText: expect.anything(),
        }));
        expect(translationCacheIdentities()).not.toEqual(expect.arrayContaining([
            expect.objectContaining({sourceLanguageDetectionText: expect.anything()}),
        ]));
    });

    it('cache.get 等待期间配置变化时，单条 provider 与缓存身份仍共用同一不可变快照', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.model.aiSdk = 'model-a';
        mocks.config.proxy.aiSdk = 'https://proxy-a.example/v1';
        mocks.config.customBody.aiSdk = '{"temperature":0.1}';
        mocks.config.system_role.aiSdk = 'system-a';
        mocks.config.user_role.aiSdk = 'user-a';
        mocks.endpointResolver.mockImplementation((serviceName: string, current?: unknown) => ({
            endpoint: (current as {proxy: Record<string, string>}).proxy[serviceName],
        }));

        const firstCacheRead = deferred<string | null>();
        mocks.cacheGet
            .mockImplementationOnce(() => firstCacheRead.promise)
            .mockImplementation(async (key: string) => mocks.cacheStore.get(key) ?? null);
        const providerSnapshots: ReturnType<typeof createTranslationProviderConfigSnapshot>[] = [];
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            const current = getTranslationProviderConfig(
                message,
                createTranslationProviderConfigSnapshot(mocks.config),
            );
            providerSnapshots.push(current);
            return [
                current.model.aiSdk,
                current.proxy.aiSdk,
                current.customBody.aiSdk,
                current.system_role.aiSdk,
                current.user_role.aiSdk,
            ].join('|');
        });

        const oldRequest = translateWithCache({origin: 'snapshot-race'});
        await vi.waitFor(() => expect(mocks.cacheGet).toHaveBeenCalledOnce());

        mocks.config.model.aiSdk = 'model-b';
        mocks.config.proxy.aiSdk = 'https://proxy-b.example/v1';
        mocks.config.customBody.aiSdk = '{"temperature":0.9}';
        mocks.config.system_role.aiSdk = 'system-b';
        mocks.config.user_role.aiSdk = 'user-b';
        firstCacheRead.resolve(null);

        await expect(oldRequest).resolves.toBe(
            'model-a|https://proxy-a.example/v1|{"temperature":0.1}|system-a|user-a',
        );
        expect(providerSnapshots).toHaveLength(1);
        expect(Object.isFrozen(providerSnapshots[0])).toBe(true);
        expect(Object.isFrozen(providerSnapshots[0].proxy)).toBe(true);
        expect(JSON.parse(mocks.cacheSet.mock.calls[0][0])).toMatchObject({
            model: 'model-a',
            endpoint: 'https://proxy-a.example/v1',
            customBody: '{"temperature":0.1}',
            systemRole: 'system-a',
            userRole: 'user-a',
        });

        await expect(translateWithCache({origin: 'snapshot-race'})).resolves.toBe(
            'model-b|https://proxy-b.example/v1|{"temperature":0.9}|system-b|user-b',
        );
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet.mock.calls.map(([key, value]) => ({
            identity: JSON.parse(key),
            value,
        }))).toEqual(expect.arrayContaining([
            expect.objectContaining({
                identity: expect.objectContaining({model: 'model-a', endpoint: 'https://proxy-a.example/v1'}),
                value: expect.stringContaining('model-a|https://proxy-a.example/v1'),
            }),
            expect.objectContaining({
                identity: expect.objectContaining({model: 'model-b', endpoint: 'https://proxy-b.example/v1'}),
                value: expect.stringContaining('model-b|https://proxy-b.example/v1'),
            }),
        ]));
    });

    it('批量冷缓存读取期间配置变化时，所有读写 key 与 provider 都固定在请求快照', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.model.aiSdk = 'batch-model-a';
        mocks.config.proxy.aiSdk = 'https://batch-a.example/v1';
        mocks.config.customBody.aiSdk = '{"batch":"a"}';
        mocks.config.system_role.aiSdk = 'batch-system-a';
        mocks.config.user_role.aiSdk = 'batch-user-a';
        mocks.endpointResolver.mockImplementation((serviceName: string, current?: unknown) => ({
            endpoint: (current as {proxy: Record<string, string>}).proxy[serviceName],
        }));

        const firstRead = deferred<string | null>();
        const secondRead = deferred<string | null>();
        mocks.cacheGet
            .mockImplementationOnce(() => firstRead.promise)
            .mockImplementationOnce(() => secondRead.promise)
            .mockImplementation(async (key: string) => mocks.cacheStore.get(key) ?? null);
        const providerSnapshots: ReturnType<typeof createTranslationProviderConfigSnapshot>[] = [];
        mocks.service.mockImplementation(async (message: {origin: string[]} & Record<string, unknown>) => {
            const current = getTranslationProviderConfig(
                message,
                createTranslationProviderConfigSnapshot(mocks.config),
            );
            providerSnapshots.push(current);
            return message.origin.map((origin) => `${origin}:${current.model.aiSdk}:${current.proxy.aiSdk}`);
        });

        const oldRequest = translateWithCache({origin: ['batch-one', 'batch-two']});
        await vi.waitFor(() => expect(mocks.cacheGet).toHaveBeenCalledTimes(2));
        const oldReadIdentities = mocks.cacheGet.mock.calls.slice(0, 2).map(([key]) => JSON.parse(key));
        expect(oldReadIdentities).toEqual([
            expect.objectContaining({
                requestMode: 'batch',
                sourceText: 'batch-one',
                model: 'batch-model-a',
                endpoint: 'https://batch-a.example/v1',
                customBody: '{"batch":"a"}',
                systemRole: 'batch-system-a',
                userRole: 'batch-user-a',
            }),
            expect.objectContaining({
                requestMode: 'batch',
                sourceText: 'batch-two',
                model: 'batch-model-a',
                endpoint: 'https://batch-a.example/v1',
            }),
        ]);

        mocks.config.model.aiSdk = 'batch-model-b';
        mocks.config.proxy.aiSdk = 'https://batch-b.example/v1';
        mocks.config.customBody.aiSdk = '{"batch":"b"}';
        mocks.config.system_role.aiSdk = 'batch-system-b';
        mocks.config.user_role.aiSdk = 'batch-user-b';
        firstRead.resolve(null);
        secondRead.resolve(null);

        await expect(oldRequest).resolves.toEqual([
            'batch-one:batch-model-a:https://batch-a.example/v1',
            'batch-two:batch-model-a:https://batch-a.example/v1',
        ]);
        expect(providerSnapshots).toHaveLength(1);
        expect(providerSnapshots[0].model.aiSdk).toBe('batch-model-a');
        const oldWriteIdentities = mocks.cacheSet.mock.calls.slice(0, 2).map(([key]) => JSON.parse(key));
        expect(oldWriteIdentities).toEqual(oldReadIdentities);

        await expect(translateWithCache({origin: ['batch-one', 'batch-two']})).resolves.toEqual([
            'batch-one:batch-model-b:https://batch-b.example/v1',
            'batch-two:batch-model-b:https://batch-b.example/v1',
        ]);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(providerSnapshots[1].model.aiSdk).toBe('batch-model-b');
        expect(mocks.cacheGet.mock.calls.slice(2).map(([key]) => JSON.parse(key))).toEqual([
            expect.objectContaining({sourceText: 'batch-one', model: 'batch-model-b'}),
            expect.objectContaining({sourceText: 'batch-two', model: 'batch-model-b'}),
        ]);
        expect(mocks.cacheSet.mock.calls.slice(2).map(([key]) => JSON.parse(key))).toEqual([
            expect.objectContaining({sourceText: 'batch-one', model: 'batch-model-b'}),
            expect.objectContaining({sourceText: 'batch-two', model: 'batch-model-b'}),
        ]);
    });

    it('AI 摘要等待缓存时沿用请求快照，后续配置不会交叉污染摘要与正文缓存', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.enableAIContext = true;
        mocks.config.model.aiSdk = 'summary-model-a';
        mocks.config.proxy.aiSdk = 'https://summary-a.example/v1';
        mocks.config.customBody.aiSdk = '{"seed":"a"}';
        mocks.config.system_role.aiSdk = 'summary-system-a';
        mocks.config.user_role.aiSdk = 'summary-user-a';
        mocks.endpointResolver.mockImplementation((serviceName: string, current?: unknown) => ({
            endpoint: (current as {proxy: Record<string, string>}).proxy[serviceName],
        }));

        const summaryCacheRead = deferred<string | null>();
        mocks.cacheGet
            .mockImplementationOnce(() => summaryCacheRead.promise)
            .mockImplementation(async (key: string) => mocks.cacheStore.get(key) ?? null);
        const providerCalls: Array<{summary: boolean; snapshot: ReturnType<typeof createTranslationProviderConfigSnapshot>}> = [];
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            const current = getTranslationProviderConfig(
                message,
                createTranslationProviderConfigSnapshot(mocks.config),
            );
            const summary = typeof message.summaryPrompt === 'string';
            providerCalls.push({summary, snapshot: current});
            return summary
                ? `summary:${current.model.aiSdk}:${current.system_role.aiSdk}`
                : `translation:${current.model.aiSdk}:${current.proxy.aiSdk}:${current.user_role.aiSdk}`;
        });

        const oldRequest = translateWithCache({origin: 'summary-race', pageContext: summaryContext('shared article')});
        await vi.waitFor(() => expect(mocks.cacheGet).toHaveBeenCalledOnce());

        mocks.config.model.aiSdk = 'summary-model-b';
        mocks.config.proxy.aiSdk = 'https://summary-b.example/v1';
        mocks.config.customBody.aiSdk = '{"seed":"b"}';
        mocks.config.system_role.aiSdk = 'summary-system-b';
        mocks.config.user_role.aiSdk = 'summary-user-b';
        summaryCacheRead.resolve(null);

        await expect(oldRequest).resolves.toBe(
            'translation:summary-model-a:https://summary-a.example/v1:summary-user-a',
        );
        expect(providerCalls).toHaveLength(2);
        expect(providerCalls.map(({summary, snapshot}) => ({
            summary,
            model: snapshot.model.aiSdk,
            endpoint: snapshot.proxy.aiSdk,
            systemRole: snapshot.system_role.aiSdk,
            userRole: snapshot.user_role.aiSdk,
        }))).toEqual([
            {
                summary: true,
                model: 'summary-model-a',
                endpoint: 'https://summary-a.example/v1',
                systemRole: 'summary-system-a',
                userRole: 'summary-user-a',
            },
            {
                summary: false,
                model: 'summary-model-a',
                endpoint: 'https://summary-a.example/v1',
                systemRole: 'summary-system-a',
                userRole: 'summary-user-a',
            },
        ]);

        const oldWrites = mocks.cacheSet.mock.calls.map(([key]) => JSON.parse(key) as CacheIdentity);
        expect(oldWrites).toEqual(expect.arrayContaining([
            expect.objectContaining({
                requestMode: 'page-summary',
            pageSummaryPolicy: {version: 2},
                model: 'summary-model-a',
                endpoint: 'https://summary-a.example/v1',
                customBody: '{"seed":"a"}',
            }),
            expect.objectContaining({
                requestMode: 'single',
                model: 'summary-model-a',
                endpoint: 'https://summary-a.example/v1',
                systemRole: 'summary-system-a',
                userRole: 'summary-user-a',
            }),
        ]));

        await expect(translateWithCache({origin: 'summary-race', pageContext: summaryContext('shared article')})).resolves.toBe(
            'translation:summary-model-b:https://summary-b.example/v1:summary-user-b',
        );
        expect(providerCalls).toHaveLength(4);
        expect(providerCalls.slice(2).every(({snapshot}) => snapshot.model.aiSdk === 'summary-model-b')).toBe(true);
        const allWrites = mocks.cacheSet.mock.calls.map(([key]) => JSON.parse(key) as CacheIdentity);
        expect(allWrites).toEqual(expect.arrayContaining([
            expect.objectContaining({requestMode: 'page-summary',
            pageSummaryPolicy: {version: 2}, model: 'summary-model-b'}),
            expect.objectContaining({requestMode: 'single', model: 'summary-model-b'}),
        ]));
    });

    it('只在真实 AI provider 调用时记录服务商 usage，缓存命中不重复计数', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = true;
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {
                actualModel: 'kimi-k2.6',
                outcome: 'success',
                usageAvailability: 'reported',
                inputTokens: 12,
                outputTokens: 8,
                totalTokens: 20,
                cachedInputTokens: 4,
                cacheWriteTokens: 2,
            });
            return '统计译文';
        });

        await expect(translateWithCache({origin: 'usage-source'})).resolves.toBe('统计译文');
        await vi.waitFor(() => expect(mocks.cacheSet).toHaveBeenCalled());
        await expect(translateWithCache({origin: 'usage-source'})).resolves.toBe('统计译文');

        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.recordModelUsage).toHaveBeenCalledOnce();
        expect(mocks.recordModelUsage.mock.calls[0][0]).toEqual([
            expect.objectContaining({
                serviceId: 'aiSdk',
                configuredModel: 'ai-sdk-model',
                actualModel: 'kimi-k2.6',
                purpose: 'translation',
                outcome: 'success',
                usageAvailability: 'reported',
                inputTokens: 12,
                outputTokens: 8,
                totalTokens: 20,
                cachedInputTokens: 4,
                cacheWriteTokens: 2,
            }),
        ]);
    });

    it('未提供模型用量代次端口时以零代次记录真实 AI 调用', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = false;
        installBroker(undefined, Promise.resolve(), false);
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {usageAvailability: 'unreported'});
            return '零代次译文';
        });

        await expect(translateWithCache({origin: 'usage-generation-fallback'})).resolves.toBe('零代次译文');
        expect(mocks.recordModelUsage).toHaveBeenCalledWith([
            expect.objectContaining({purpose: 'translation', outcome: 'success'}),
        ], 0);
    });

    it('区分摘要与正文，并把同一 provider 内的多次真实尝试逐条落库', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.enableAIContext = true;
        mocks.config.useCache = false;
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            if (typeof message.summaryPrompt === 'string') {
                reportTranslationModelUsage(message, {
                    usageAvailability: 'reported',
                    inputTokens: 5,
                    outputTokens: 2,
                    totalTokens: 7,
                });
                return '页面摘要';
            }
            reportTranslationModelUsage(message, {
                outcome: 'error',
                statusCode: 429,
                usageAvailability: 'unreported',
            });
            reportTranslationModelUsage(message, {
                outcome: 'success',
                usageAvailability: 'reported',
                inputTokens: 10,
                outputTokens: 6,
                totalTokens: 16,
            });
            return '正文译文';
        });

        await expect(translateWithCache({
            origin: 'usage-with-context',
            pageContext: summaryContext('article context'),
        })).resolves.toBe('正文译文');

        expect(mocks.recordModelUsage).toHaveBeenCalledTimes(2);
        expect(mocks.recordModelUsage.mock.calls[0][0]).toEqual([
            expect.objectContaining({purpose: 'page-summary', totalTokens: 7}),
        ]);
        expect(mocks.recordModelUsage.mock.calls[1][0]).toEqual([
            expect.objectContaining({purpose: 'translation', outcome: 'error', statusCode: 429}),
            expect.objectContaining({purpose: 'translation', outcome: 'success', totalTokens: 16}),
        ]);
    });

    it('provider 未报告 usage 或统计仓库失败都不改变翻译结果', async () => {
        mocks.config.service = 'ai';
        mocks.config.useCache = false;
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {usageAvailability: 'unreported'});
            return '无 usage 译文';
        });
        mocks.recordModelUsage.mockRejectedValueOnce(new Error('IndexedDB unavailable'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        await expect(translateWithCache({origin: 'unreported-source'})).resolves.toBe('无 usage 译文');
        expect(mocks.recordModelUsage).toHaveBeenCalledWith([
            expect.objectContaining({
                serviceId: 'ai',
                purpose: 'translation',
                outcome: 'success',
                usageAvailability: 'unreported',
            }),
        ], 7);
        await vi.waitFor(() => expect(warn).toHaveBeenCalled());
        warn.mockRestore();
    });

    it('规范化 provider 自报的时间与模型名，并保留已经发生的上游成功尝试', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = false;
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {
                actualModel: ' \u0000kimi-k2.6\u007f ',
                startedAt: 123,
                durationMs: -8,
                outcome: 'success',
                usageAvailability: 'reported',
                inputTokens: 3,
                outputTokens: 2,
                totalTokens: 5,
            });
            throw new Error('response parse failed');
        });

        await expect(translateWithCache({origin: 'parse-error'})).rejects.toThrow('response parse failed');
        expect(mocks.recordModelUsage).toHaveBeenCalledWith([
            expect.objectContaining({
                actualModel: 'kimi-k2.6',
                startedAt: 123,
                durationMs: 0,
                outcome: 'success',
            }),
        ], 7);
    });

    it('把 provider 取消映射为 cancelled，并安全回退非法观察字段', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = false;
        installBroker(() => 500);
        const abortError = new Error('cancelled by caller');
        abortError.name = 'AbortError';
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {
                actualModel: ' \u0000\u007f ',
                startedAt: Number.NaN,
                durationMs: Number.NaN,
                usageAvailability: 'unreported',
            });
            throw abortError;
        });

        await expect(translateWithCache({origin: 'cancelled'})).rejects.toBe(abortError);
        expect(mocks.recordModelUsage).toHaveBeenCalledWith([
            expect.objectContaining({
                actualModel: undefined,
                startedAt: 500,
                durationMs: 0,
                outcome: 'cancelled',
            }),
        ], 7);
    });

    it('给同一 provider 的多条无时间观察使用零时长，并记录 AI 超时', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = false;
        mocks.service.mockImplementationOnce(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {
                actualModel: 42 as unknown as string,
                usageAvailability: 'unreported',
            });
            reportTranslationModelUsage(message, {
                usageAvailability: 'unreported',
            });
            return '双尝试译文';
        });

        await expect(translateWithCache({origin: 'two-attempts'})).resolves.toBe('双尝试译文');
        expect(mocks.recordModelUsage.mock.calls[0][0]).toEqual([
            expect.objectContaining({actualModel: undefined, durationMs: 0, outcome: 'success'}),
            expect.objectContaining({durationMs: 0, outcome: 'success'}),
        ]);

        vi.useFakeTimers();
        mocks.recordModelUsage.mockClear();
        mocks.service.mockImplementationOnce((message: Record<string, unknown>) => new Promise<string>(() => {
            const signal = message.abortSignal as AbortSignal;
            signal.addEventListener('abort', () => {
                reportTranslationModelUsage(message, {
                    outcome: 'cancelled',
                    usageAvailability: 'unreported',
                });
            }, {once: true});
        }));
        const timedOut = translateWithCache({origin: 'usage-timeout', requestTimeoutMs: 1_000});
        const rejection = expect(timedOut).rejects.toThrow('翻译请求超时');
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(1_000);
        await rejection;
        expect(mocks.recordModelUsage).toHaveBeenCalledWith([
            expect.objectContaining({outcome: 'timeout', usageAvailability: 'unreported'}),
        ], 7);
    });

    it('本地预检失败不伪造上游请求，统计写入在消息响应前形成 barrier', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = false;
        mocks.service.mockRejectedValueOnce(new Error('endpoint validation failed'));

        await expect(translateWithCache({origin: 'preflight'})).rejects.toThrow('endpoint validation failed');
        expect(mocks.recordModelUsage).not.toHaveBeenCalled();

        const usageWrite = deferred<undefined>();
        mocks.recordModelUsage.mockImplementationOnce(() => usageWrite.promise);
        mocks.service.mockImplementationOnce(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {usageAvailability: 'unreported'});
            return '等待统计落盘的译文';
        });
        let settled = false;
        const request = translateWithCache({origin: 'durable-usage'});
        void request.finally(() => {
            settled = true;
        });
        await vi.waitFor(() => expect(mocks.recordModelUsage).toHaveBeenCalledOnce());
        expect(settled).toBe(false);
        expect(mocks.recordModelUsage).toHaveBeenCalledWith([
            expect.objectContaining({usageAvailability: 'unreported'}),
        ], 7);
        usageWrite.resolve(undefined);
        await expect(request).resolves.toBe('等待统计落盘的译文');
    });

    it('模型用量写入超过宽限期不会永久占用无缓存 pending', async () => {
        vi.useFakeTimers();
        installBroker(undefined, Promise.resolve(), true, 25);
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = false;
        mocks.recordModelUsage.mockImplementation(() => new Promise<undefined>(() => undefined));
        mocks.service.mockImplementation(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {usageAvailability: 'unreported'});
            return '用量宽限译文';
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        const first = translateWithCache({origin: 'Hung usage', useCache: false});
        await flushMicrotasks(100);
        expect(mocks.recordModelUsage).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(25);
        await expect(first).resolves.toBe('用量宽限译文');
        expect(warn).toHaveBeenCalledWith(
            '[FluentRead] model usage write timed out:',
            expect.any(Error),
        );

        const second = translateWithCache({origin: 'Hung usage', useCache: false});
        await flushMicrotasks(100);
        await vi.advanceTimersByTimeAsync(25);
        await expect(second).resolves.toBe('用量宽限译文');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('把结构化 provider timeout 与 HTTP 408 校准为 timeout', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = false;
        for (const {timeoutError, observation} of [
            {
                timeoutError: Object.assign(new Error('sdk timeout'), {kind: 'timeout'}),
                observation: {outcome: 'cancelled' as const},
            },
            {
                timeoutError: Object.assign(new Error('http timeout'), {statusCode: 408}),
                observation: {outcome: 'cancelled' as const},
            },
            {
                timeoutError: new Error('adapter omitted structured timeout'),
                observation: {outcome: 'error' as const, statusCode: 408},
            },
        ]) {
            mocks.service.mockImplementationOnce(async (message: Record<string, unknown>) => {
                reportTranslationModelUsage(message, {
                    ...observation,
                    usageAvailability: 'unreported',
                });
                throw timeoutError;
            });
            await expect(translateWithCache({origin: `timeout-${mocks.service.mock.calls.length}`}))
                .rejects.toBe(timeoutError);
        }

        expect(mocks.recordModelUsage).toHaveBeenCalledTimes(3);
        expect(mocks.recordModelUsage.mock.calls.map(([events]) => events[0]?.outcome))
            .toEqual(['timeout', 'timeout', 'timeout']);
    });

    it('HTTP 408 只校准最后一次失败，不改写批量中更早的成功 observation', async () => {
        mocks.config.service = 'aiSdk';
        mocks.config.useCache = false;
        const timeoutError = new Error('later transport timed out');
        mocks.service.mockImplementationOnce(async (message: Record<string, unknown>) => {
            reportTranslationModelUsage(message, {
                outcome: 'success',
                usageAvailability: 'reported',
                totalTokens: 12,
            });
            reportTranslationModelUsage(message, {
                outcome: 'error',
                statusCode: 408,
                usageAvailability: 'unreported',
            });
            throw timeoutError;
        });

        await expect(translateWithCache({origin: ['first', 'second']})).rejects.toBe(timeoutError);
        expect(mocks.recordModelUsage).toHaveBeenCalledWith([
            expect.objectContaining({outcome: 'success', totalTokens: 12}),
            expect.objectContaining({outcome: 'timeout', statusCode: 408}),
        ], 7);
    });
    it('请求头变化隔离正文与摘要缓存，并冻结已在途请求的头配置', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        mocks.config.customHeaders.ai = '{"x-session":"session-a"}';
        mocks.service.mockImplementation(async (message) => message.summaryPrompt ? 'context summary' : '译文');
        await translateWithCache({origin: 'header cache source', pageContext: summaryContext('header cache context')});
        const firstCalls = mocks.service.mock.calls.length;
        await translateWithCache({origin: 'header cache source', pageContext: summaryContext('header cache context')});
        expect(mocks.service.mock.calls.length).toBe(firstCalls);
        const snapshot = getTranslationProviderConfig(mocks.service.mock.calls[0][0], createTranslationProviderConfigSnapshot(mocks.config));
        mocks.config.customHeaders.ai = '{"x-session":"session-b"}';
        expect(snapshot.customHeaders?.ai).toContain('session-a');
        await translateWithCache({origin: 'header cache source', pageContext: summaryContext('header cache context')});
        expect(mocks.service.mock.calls.length).toBeGreaterThan(firstCalls);
        expect(mocks.buildTranslationCacheKey.mock.calls.map(([identity]) => identity)).toEqual(expect.arrayContaining([
            expect.objectContaining({requestMode: 'page-summary',
            pageSummaryPolicy: {version: 2}, customHeaders: '{"x-session":"session-a"}'}),
            expect.objectContaining({requestMode: 'page-summary',
            pageSummaryPolicy: {version: 2}, customHeaders: '{"x-session":"session-b"}'}),
        ]));
    });

    it.each([services.microsoft, services.google, services.deepL, services.azureTranslator, services.googleCloudTranslation])(
        '%s 关闭原生合批时显式数组逐条传输，成功前不写局部缓存', async service => {
            mocks.config.service = service;
            mocks.config.nativeBatchTranslationEnabled = {[service]: false};
            const origins = ['First paragraph explains the settings.', 'Second paragraph describes the reader.'];
            const last = deferred<string>();
            mocks.service.mockResolvedValueOnce('第一段介绍设置。').mockImplementationOnce(() => last.promise);
            const request = translateWithCache({origin: origins, aiMultiSegment: true});
            await flushMicrotasks(80);
            expect(mocks.service.mock.calls.map(([message]) => message.origin)).toEqual(origins);
            expect(mocks.service.mock.calls.every(([message]) => message.enableNativeBatch === false)).toBe(true);
            expect(mocks.cacheSet).not.toHaveBeenCalled();
            last.resolve('第二段介绍阅读器。');
            await expect(request).resolves.toEqual(['第一段介绍设置。', '第二段介绍阅读器。']);
            expect(mocks.cacheSet).toHaveBeenCalledTimes(2);
        },
    );

    it('服务独立开关与冻结消息覆盖保持在途策略，cache 和 pending 按开关隔离', async () => {
        mocks.config.service = services.google;
        mocks.config.nativeBatchTranslationEnabled = {[services.google]: false};
        const origins = ['A frozen paragraph.', 'Another frozen paragraph.'];
        const hold = deferred<string[]>();
        mocks.service.mockImplementation(async message => Array.isArray(message.origin) ? hold.promise : '单项译文。');
        const enabled = translateWithCache({origin: origins, enableNativeBatch: true});
        await flushMicrotasks(80);
        const disabled = translateWithCache({origin: origins});
        await expect(disabled).resolves.toEqual(['单项译文。', '单项译文。']);
        expect(mocks.service.mock.calls.map(([message]) => message.origin)).toEqual([origins, ...origins]);
        hold.resolve(['整批第一译文。', '整批第二译文。']);
        await expect(enabled).resolves.toEqual(['整批第一译文。', '整批第二译文。']);
        expect(translationCacheIdentities().filter(identity => identity.service === services.google)
            .map(identity => identity.enableNativeBatch)).toEqual(expect.arrayContaining([true, false]));
        mocks.config.nativeBatchTranslationEnabled[services.google] = true;
        await expect(translateWithCache({origin: origins, enableNativeBatch: false})).resolves.toEqual(['单项译文。', '单项译文。']);
        mocks.config.service = services.microsoft;
        mocks.service.mockResolvedValueOnce(['微软第一译文。', '微软第二译文。']);
        await expect(translateWithCache({origin: origins})).resolves.toEqual(['微软第一译文。', '微软第二译文。']);
        expect(mocks.service.mock.calls.at(-1)?.[0]).toMatchObject({origin: origins, enableNativeBatch: true});
    });

    it('关闭合批后的后续空结果拒绝整请求，无局部缓存且不启动余下槽', async () => {
        mocks.config.service = services.google;
        mocks.config.nativeBatchTranslationEnabled = {[services.google]: false};
        mocks.service.mockResolvedValueOnce('第一段有效译文。').mockResolvedValueOnce('\u200b');
        await expect(translateWithCache({origin: ['First paragraph.', 'Second paragraph.', 'Third paragraph.']}))
            .rejects.toMatchObject({code: 'TRANSLATION_SLOT_RESPONSE_INVALID'});
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('关闭合批的逐条链共享取消域，不缓存取消前的结果', async () => {
        mocks.config.service = services.google;
        mocks.config.nativeBatchTranslationEnabled = {[services.google]: false};
        const controller = new AbortController();
        mocks.service.mockImplementationOnce(async () => {controller.abort(); return '第一段有效译文。';});
        const request = attachTranslationRequestControl({origin: ['First paragraph.', 'Second paragraph.']}, {
            signal: controller.signal, ownershipKey: 'native-disabled',
        });
        await expect(translateWithCache(request)).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it.each([services.microsoft, services.google, services.deepL, services.azureTranslator, services.googleCloudTranslation])(
        '%s 原生结构异常仅在相同 owner 内逐段恢复，整批成功才缓存', async service => {
            mocks.config.service = service;
            const origins = ['The first paragraph describes the reader settings.', 'The second paragraph explains the translation feature.'];
            const last = deferred<string>();
            mocks.service.mockRejectedValueOnce(new NativeBatchResponseError())
                .mockResolvedValueOnce('第一段说明阅读器设置。')
                .mockImplementationOnce(() => last.promise);
            const request = translateWithCache({origin: origins, requestTimeoutMs: 2_000});
            await flushMicrotasks(80);
            expect(mocks.service.mock.calls.map(([message]) => message.origin)).toEqual([origins, ...origins]);
            expect(mocks.cacheSet).not.toHaveBeenCalled();
            expect(mocks.service.mock.calls.slice(1).every(([message]) => message.enableNativeBatch === false)).toBe(true);
            last.resolve('第二段说明翻译功能。');
            await expect(request).resolves.toEqual(['第一段说明阅读器设置。', '第二段说明翻译功能。']);
            expect(mocks.cacheSet).toHaveBeenCalledTimes(2);
            mocks.service.mockClear();
            await expect(translateWithCache({origin: origins})).resolves.toEqual(['第一段说明阅读器设置。', '第二段说明翻译功能。']);
            expect(mocks.service).not.toHaveBeenCalled();
        },
    );

    it.each([
        {shape: 'not-array', response: '错误的标量'},
        {shape: 'missing', response: ['部分译文']},
        {shape: 'extra', response: ['甲', '乙', '多余译文']},
        {shape: 'sparse', response: new Array(2)},
        {shape: 'non-string', response: ['甲', null]},
        {shape: 'empty', response: ['甲', ' \t']},
        {shape: 'invisible', response: ['甲', '\u200b']},
    ])('原生批次 $shape 响应完整废弃，全部来源以单条恢复', async ({response}) => {
        mocks.config.service = services.deepL;
        const origins = ['First source paragraph', 'Second source paragraph'];
        mocks.service.mockResolvedValueOnce(response).mockResolvedValueOnce('第一段恢复译文').mockResolvedValueOnce('第二段恢复译文');
        await expect(translateWithCache({origin: origins})).resolves.toEqual(['第一段恢复译文', '第二段恢复译文']);
        expect(mocks.service.mock.calls.map(([message]) => message.origin)).toEqual([origins, ...origins]);
        expect([...mocks.cacheStore.values()]).toEqual(['第一段恢复译文', '第二段恢复译文']);
    });

    it.each([401, 403, 429, 503, undefined])('原生批次 HTTP/network %s 失败不拆批放大请求', async statusCode => {
        mocks.config.service = services.deepL;
        const failure = Object.assign(new Error('provider unavailable'), {statusCode});
        mocks.service.mockRejectedValue(failure);
        await expect(translateWithCache({origin: ['First paragraph', 'Second paragraph']})).rejects.toBe(failure);
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('原生恢复再次返回空正文时拒绝整批，已恢复的其他槽也不缓存', async () => {
        mocks.config.service = services.deepL;
        mocks.service.mockRejectedValueOnce(new NativeBatchResponseError())
            .mockResolvedValueOnce('第一段正确译文').mockResolvedValueOnce('\u200b');
        await expect(translateWithCache({origin: ['First source', 'Second source']})).rejects.toMatchObject({
            kind: 'response', code: 'TRANSLATION_SLOT_RESPONSE_INVALID', retryable: false,
        });
        expect(mocks.service).toHaveBeenCalledTimes(3);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('关闭合批的逐条链共用绝对 deadline，末槽超时不发布前槽或缓存迟到译文', async () => {
        vi.useFakeTimers();
        mocks.config.service = services.google;
        mocks.config.nativeBatchTranslationEnabled = {[services.google]: false};
        const late = deferred<string>();
        mocks.service.mockImplementationOnce(async () => {
            await new Promise(resolve => setTimeout(resolve, 600));
            return '第一段有效译文。';
        }).mockImplementationOnce(() => late.promise);
        const request = translateWithCache({origin: ['First source', 'Second source', 'Third source'], requestTimeoutMs: 1_000});
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(600);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1]![0]).toMatchObject({origin: 'Second source', requestTimeoutMs: 400, enableNativeBatch: false});
        expect(mocks.cacheSet).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(400);
        await rejection;
        expect(mocks.service.mock.calls[1]![0].abortSignal.aborted).toBe(true);
        late.resolve('迟到第二段译文。');
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('原生恢复共用原始绝对 deadline，首槽超时后不启动剩余槽或缓存迟到结果', async () => {
        vi.useFakeTimers();
        mocks.config.service = services.deepL;
        const late = deferred<string>();
        mocks.service.mockImplementationOnce(async () => {
            await new Promise(resolve => setTimeout(resolve, 600));
            throw new NativeBatchResponseError();
        }).mockImplementationOnce(() => late.promise);
        const request = translateWithCache({origin: ['First source', 'Second source'], requestTimeoutMs: 1_000});
        const rejection = expect(request).rejects.toThrow('翻译请求超时');
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(600);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.service.mock.calls[1]![0].requestTimeoutMs).toBe(400);
        await vi.advanceTimersByTimeAsync(400);
        await rejection;
        expect(mocks.service.mock.calls[1]![0].abortSignal.aborted).toBe(true);
        late.resolve('迟到的第一槽译文');
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('原生逐段恢复沿用调用方取消域，不启动取消后的槽', async () => {
        mocks.config.service = services.deepL;
        const controller = new AbortController();
        const late = deferred<string>();
        mocks.service.mockRejectedValueOnce(new NativeBatchResponseError()).mockImplementationOnce(() => late.promise);
        const request = translateWithCache(attachTranslationRequestControl({origin: ['First source', 'Second source']}, {
            signal: controller.signal, ownershipKey: 'native-response-recovery',
        }));
        const rejection = expect(request).rejects.toMatchObject({name: 'AbortError'});
        await flushMicrotasks(80);
        expect(mocks.service).toHaveBeenCalledTimes(2);
        controller.abort();
        await rejection;
        expect(mocks.service.mock.calls[1]![0].abortSignal.aborted).toBe(true);
        late.resolve('迟到结果');
        await flushMicrotasks();
        expect(mocks.service).toHaveBeenCalledTimes(2);
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('原生批量的空来源本地保留，旧空译文缓存重译，重复来源按原序回填', async () => {
        mocks.config.service = services.deepL;
        const first = 'The document explains how the settings are stored.';
        const second = 'The next paragraph discusses browser compatibility.';
        mocks.cacheGet.mockResolvedValue(' \u200b');
        mocks.service.mockResolvedValueOnce(['设置如何保存。', '浏览器兼容性。']);
        await expect(translateWithCache({origin: ['', first, ' \n\t', second, first]})).resolves.toEqual([
            '', '设置如何保存。', ' \n\t', '浏览器兼容性。', '设置如何保存。',
        ]);
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.service.mock.calls[0]![0].origin).toEqual([first, second]);
        expect(mocks.cacheSet).toHaveBeenCalledTimes(2);
    });

    it.each([services.deepL, 'ai'])('%s 多段允许目标语同文与专名，不因完整回显而误判失败', async service => {
        mocks.config.service = service;
        const origins = ['已经是中文的正文。', 'Ada Lovelace'];
        mocks.service.mockImplementation(async message => message.origin);
        await expect(translateWithCache({origin: origins, aiMultiSegment: service === 'ai'})).resolves.toEqual(origins);
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.cacheSet).toHaveBeenCalledTimes(service === 'ai' ? 4 : 2);
    });

    it.each(['', ' \t', '\u200b'])('非空单条返回不可见空译文 %j 时拒绝展示及成功缓存', async output => {
        mocks.service.mockResolvedValue(output);
        await expect(translateWithCache({origin: 'Nonempty paragraph'})).rejects.toMatchObject({
            kind: 'response', code: 'TRANSLATION_SLOT_RESPONSE_INVALID', retryable: false,
        });
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it.each(['missing', 'duplicate', 'reordered', 'outside'])('AI 多段 %s 协议不能发布部分缓存', async shape => {
        mocks.config.service = 'ai';
        const origins = ['The first paragraph must be translated into Chinese.', 'The second paragraph contains different source text.'];
        const packet = serializeTranslationSlots(origins);
        const translated = serializeTranslationSlots(['第一段译文。', '第二段译文。'], packet.starts[0]!.slice('___FLUENTREAD_'.length, -'_0_BEGIN___'.length)).payload;
        const invalid = shape === 'missing' ? translated.replace(packet.ends[1]!, '')
            : shape === 'duplicate' ? `${translated}\n${packet.starts[0]}重复${packet.ends[0]}`
                : shape === 'reordered' ? translated.split('\n').reverse().join('\n')
                    : `${translated}\n额外正文`;
        mocks.service.mockResolvedValue(invalid);
        await expect(translateWithCache({origin: origins, aiMultiSegment: true})).rejects.toMatchObject({
            kind: 'response', code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', retryable: false,
        });
        expect(mocks.service).toHaveBeenCalledOnce();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('整批空白或不可见来源在入口本地保留，不等待水合、读取缓存或请求页面摘要', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        installBroker(undefined, new Promise(() => undefined));
        const origins = ['', ' \n\t', '\u200b'];
        await expect(translateWithCache({origin: origins, aiMultiSegment: true, pageContext: 'Some page context'}))
            .resolves.toEqual(origins);
        expect(mocks.service).not.toHaveBeenCalled();
        expect(mocks.cacheGet).not.toHaveBeenCalled();
        expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('原生错误的复制字段仍触发恢复，provider 改写自己的来源数组不影响恢复身份', async () => {
        mocks.config.service = services.deepL;
        const origins = ['Original first paragraph', 'Original second paragraph'];
        mocks.service.mockImplementationOnce(async message => {
            message.origin[0] = 'Provider mutation';
            throw {kind: 'response', code: 'NATIVE_BATCH_RESPONSE_INVALID', retryable: false};
        }).mockResolvedValueOnce('原始第一段译文').mockResolvedValueOnce('原始第二段译文');
        await expect(translateWithCache({origin: origins})).resolves.toEqual(['原始第一段译文', '原始第二段译文']);
        expect(mocks.service.mock.calls.slice(1).map(([message]) => message.origin)).toEqual(origins);
        expect(origins).toEqual(['Original first paragraph', 'Original second paragraph']);
        expect([...mocks.cacheStore.values()]).toEqual(['原始第一段译文', '原始第二段译文']);
    });

    it('不同 clientRequestId 的并发局部段落经后台请求路由只发一次 AI 页面摘要，后续段落复用缓存', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const pageContext = summaryContext('Section translation shared article');
        const pendingSummary = deferred<string>();
        const summaryCalls: Array<{summaryPrompt?: string}> = [];
        const translationCalls: Array<{origin: string; pageContext?: string}> = [];
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string; pageContext?: string}) => {
            if (message.summaryPrompt) {
                summaryCalls.push(message);
                return pendingSummary.promise;
            }
            translationCalls.push(message);
            return Promise.resolve(`${message.origin}-译文`);
        });

        const fallback = createTranslationRequestFallback<TranslationRequestContext>({
            translate: translateWithCache,
            serializeError: serializeTranslationError,
        });
        const sender: TranslationRequestContext = {
            sender: {
                id: 'fluentread-ext',
                tab: {id: 7},
                frameId: 0,
                documentId: 'doc-section',
                url: 'https://example.com/section-article',
            },
        };
        const paragraphs = ['First section paragraph', 'Second section paragraph', 'Third section paragraph', 'Fourth section paragraph'];
        const wave = paragraphs.map((origin, index) => fallback.handle({
            origin,
            pageContext,
            clientRequestId: `translation-section-${index + 1}`,
        }, sender));

        await vi.waitFor(() => expect(summaryCalls).toHaveLength(1));
        await flushMicrotasks();
        expect(summaryCalls).toHaveLength(1);
        expect(translationCalls).toHaveLength(0);

        pendingSummary.resolve('共享页面摘要');
        await expect(Promise.all(wave)).resolves.toEqual(paragraphs.map(origin => `${origin}-译文`));
        expect(summaryCalls).toHaveLength(1);
        expect(translationCalls).toHaveLength(4);
        expect(translationCalls.every(call => call.pageContext?.includes('共享页面摘要'))).toBe(true);

        await expect(fallback.handle({
            origin: 'Follow-up paragraph',
            pageContext,
            clientRequestId: 'translation-section-5',
        }, sender)).resolves.toBe('Follow-up paragraph-译文');
        expect(summaryCalls).toHaveLength(1);
        expect(translationCalls).toHaveLength(5);
    });

    it('共享页面摘要等待者超时或预取消不泄漏引用计数，剩余等待者取消仍中止上游摘要', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        vi.useFakeTimers();
        const pageContext = summaryContext('Waiter timeout does not leak count');
        const hungCacheRead = deferred<string | null>();
        mocks.cacheGet.mockReturnValueOnce(hungCacheRead.promise);

        const shortController = new AbortController();
        const longController = new AbortController();
        // 两者归一化摘要预算同为 10s，因此共享同一 pendingKey，但前者总截止时间更早到期（40s vs 60s）。
        const short = translateWithCache(attachTranslationRequestControl({
            origin: 'Short total deadline waiter',
            pageContext,
            requestTimeoutMs: 40_000,
        }, {signal: shortController.signal, ownershipKey: 'tab-9:short'}));
        const shortRejection = short.catch(error => error);
        const long = translateWithCache(attachTranslationRequestControl({
            origin: 'Long total deadline waiter',
            pageContext,
            requestTimeoutMs: 60_000,
        }, {signal: longController.signal, ownershipKey: 'tab-9:long'}));
        // 预取消等待者立即拒绝且不占用计数。
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(translateWithCache(attachTranslationRequestControl({
            origin: 'Pre-aborted waiter',
            pageContext,
            requestTimeoutMs: 60_000,
        }, {signal: preAborted.signal, ownershipKey: 'tab-9:pre-aborted'}))).rejects.toMatchObject({name: 'AbortError'});
        await flushMicrotasks();
        expect(mocks.cacheGet).toHaveBeenCalledOnce();

        // 第一个等待者超时退出后，必须归还引用计数；随后第二个等待者取消时应彻底释放并阻止后续 provider 启动。
        await vi.advanceTimersByTimeAsync(40_000);
        expect(await shortRejection).toMatchObject({message: '翻译请求超时'});
        longController.abort();
        await expect(long).rejects.toMatchObject({name: 'AbortError'});
        hungCacheRead.resolve(null);
        await flushMicrotasks();
        expect(mocks.service).not.toHaveBeenCalled();
    });

    it('共享页面摘要在持久化缓存读取期间全部取消时不启动 provider，且隐私窗口仍隔离在途摘要', async () => {
        mocks.config.service = 'ai';
        mocks.config.enableAIContext = true;
        const slowCacheRead = deferred<string | null>();
        mocks.cacheGet.mockReturnValueOnce(slowCacheRead.promise);

        const controllerA = new AbortController();
        const controllerB = new AbortController();
        const pageContext = summaryContext('Aborted during summary cache read');
        const first = translateWithCache(attachTranslationRequestControl({
            origin: 'Cache read A',
            pageContext,
        }, {signal: controllerA.signal, ownershipKey: 'tab-8:req-1'}));
        const second = translateWithCache(attachTranslationRequestControl({
            origin: 'Cache read B',
            pageContext,
        }, {signal: controllerB.signal, ownershipKey: 'tab-8:req-2'}));
        await vi.waitFor(() => expect(mocks.cacheGet).toHaveBeenCalledOnce());

        controllerA.abort();
        controllerB.abort();
        await expect(first).rejects.toMatchObject({name: 'AbortError'});
        await expect(second).rejects.toMatchObject({name: 'AbortError'});
        slowCacheRead.resolve(null);
        await flushMicrotasks();
        expect(mocks.service).not.toHaveBeenCalled();

        // 无痕窗口与普通窗口即使 pageContext 相同，也按 privateContext 隔离在途摘要。
        const normalSummary = deferred<string>();
        const incognitoSummary = deferred<string>();
        let summaryCalls = 0;
        mocks.service.mockImplementation((message: {summaryPrompt?: string; origin: string}) => {
            if (message.summaryPrompt) {
                summaryCalls += 1;
                return summaryCalls === 1 ? normalSummary.promise : incognitoSummary.promise;
            }
            return Promise.resolve(`${message.origin}-译文`);
        });
        const sharedContext = summaryContext('Normal vs incognito context');
        const normal = translateWithCache(attachTranslationGlossaryContext(attachTranslationRequestControl({
            origin: 'Normal tab',
            pageContext: sharedContext,
            useCache: false,
        }, {signal: new AbortController().signal, ownershipKey: 'tab-1:req-1'}), {privateContext: false}));
        const incognito = translateWithCache(attachTranslationGlossaryContext(attachTranslationRequestControl({
            origin: 'Incognito tab',
            pageContext: sharedContext,
            useCache: false,
        }, {signal: new AbortController().signal, ownershipKey: 'tab-2:req-1'}), {privateContext: true}));
        await vi.waitFor(() => expect(summaryCalls).toBe(2));
        normalSummary.resolve('普通窗口摘要');
        incognitoSummary.resolve('无痕窗口摘要');
        await expect(Promise.all([normal, incognito])).resolves.toEqual(['Normal tab-译文', 'Incognito tab-译文']);
    });

    it('Gemini 缓存身份携带 geminiSystemInstructionPolicy，并在提示词变更后隔离旧译文', async () => {
        mocks.aiServices.add('gemini');
        mocks.config.service = 'gemini';
        mocks.config.model.gemini = 'gemini-2.5-flash';
        mocks.config.system_role.gemini = '默认系统提示词';
        mocks.config.user_role.gemini = '默认用户提示词：{{origin}}';
        mocks.service.mockResolvedValueOnce('旧提示词译文').mockResolvedValueOnce('新提示词译文');

        await expect(translateWithCache({origin: 'Hello world', serviceOverride: 'gemini'})).resolves.toBe('旧提示词译文');
        const firstIdentity = translationCacheIdentities()[0] as Record<string, unknown>;
        expect(firstIdentity.geminiSystemInstructionPolicy).toEqual({version: 1});
        expect(firstIdentity.systemRole).toBe('默认系统提示词');

        mocks.config.system_role.gemini = '严格只回复暗号一五一四';
        await expect(translateWithCache({origin: 'Hello world', serviceOverride: 'gemini'})).resolves.toBe('新提示词译文');
        expect(mocks.service).toHaveBeenCalledTimes(2);
    });

    it('云翻译服务在途凭据摘要按快照复用，覆盖有道/腾讯/阿里云多密钥、区域端点与豆包种子模型', async () => {
        const providers = mocks.providers as Record<string, typeof mocks.service>;
        const addedServices = ['youdao', 'tencent', 'aliyunTranslation', 'doubao'] as const;
        for (const svc of addedServices) {
            providers[svc] = mocks.service;
            mocks.machineServices.add(svc);
        }
        mocks.aiSdkServices.add('doubao');
        const cloudConfig = mocks.config as Record<string, unknown>;
        try {
            cloudConfig.youdaoAppKey = 'yd-app';
            cloudConfig.youdaoAppSecret = 'yd-sec';
            cloudConfig.tencentSecretId = 'tx-id';
            cloudConfig.tencentSecretKey = 'tx-key';
            mocks.config.apiKeys.aliyunTranslation = ['ali-k1', 'ali-k2'];
            cloudConfig.secret = {aliyunTranslation: 'ali-sec'};
            cloudConfig.serviceRegion = {aliyunTranslation: 'cn-shanghai'};
            mocks.config.model.doubao = 'doubao-seed-translation-250915';
            mocks.service.mockImplementation((message: {origin: string | string[]}) => Promise.resolve(
                Array.isArray(message.origin) ? message.origin.map(item => `译:${item}`) : `译:${message.origin}`,
            ));
            installBroker(undefined, Promise.resolve(), true, undefined, createTranslationProviderConfigSnapshot(mocks.config));

            // 同快照内多次请求命中 cloudSuffixCache（有道），再覆盖腾讯、阿里云多密钥/区域端点与豆包种子模型
            await expect(translateWithCache({origin: 'Cloud A1', serviceOverride: 'youdao'})).resolves.toBe('译:Cloud A1');
            await expect(translateWithCache({origin: 'Cloud A2', serviceOverride: 'youdao'})).resolves.toBe('译:Cloud A2');
            await expect(translateWithCache({origin: 'Cloud B1', serviceOverride: 'tencent', useCache: false})).resolves.toBe('译:Cloud B1');
            await expect(translateWithCache({origin: 'Cloud C1', serviceOverride: 'aliyunTranslation'})).resolves.toBe('译:Cloud C1');
            await expect(translateWithCache({origin: 'Cloud C2', serviceOverride: 'aliyunTranslation'})).resolves.toBe('译:Cloud C2');
            await expect(translateWithCache({origin: 'Doubao seed', serviceOverride: 'doubao', useCache: false})).resolves.toBe('译:Doubao seed');
        } finally {
            for (const svc of addedServices) {
                delete providers[svc];
                mocks.machineServices.delete(svc);
            }
            mocks.aiSdkServices.delete('doubao');
            delete cloudConfig.youdaoAppKey;
            delete cloudConfig.youdaoAppSecret;
            delete cloudConfig.tencentSecretId;
            delete cloudConfig.tencentSecretKey;
            delete cloudConfig.secret;
            delete cloudConfig.serviceRegion;
            delete mocks.config.apiKeys.aliyunTranslation;
            delete mocks.config.model.doubao;
        }
    });

    it('共享 pending 遭遇早于自身截止时间的 TranslationProviderDeadlineError 时允许单条与批量等待者各恢复一轮', async () => {
        const {TranslationProviderDeadlineError} = await import('@/src/services/translation/requestDeadline');
        let releaseSingle!: () => void;
        const singleGate = new Promise<void>(resolve => { releaseSingle = resolve; });
        mocks.service.mockReset()
            .mockImplementationOnce(async () => {
                await singleGate;
                throw new TranslationProviderDeadlineError();
            })
            .mockResolvedValueOnce('恢复单条');
        const singleA = translateWithCache({origin: 'Shared single retry', useCache: false, requestTimeoutMs: 5_000}).catch(err => err);
        const singleB = translateWithCache({origin: 'Shared single retry', useCache: false, requestTimeoutMs: 5_000});
        await Promise.resolve();
        await Promise.resolve();
        releaseSingle();
        await expect(singleA).resolves.toBeInstanceOf(TranslationProviderDeadlineError);
        await expect(singleB).resolves.toBe('恢复单条');

        const providers = mocks.providers as Record<string, typeof mocks.service>;
        const batchService = 'google';
        const hadGoogle = Object.hasOwn(providers, batchService);
        const prevGoogle = providers[batchService];
        const hadMachine = mocks.machineServices.has(batchService);
        providers[batchService] = mocks.service;
        mocks.machineServices.add(batchService);
        try {
            let releaseBatch!: () => void;
            const batchGate = new Promise<void>(resolve => { releaseBatch = resolve; });
            mocks.service.mockReset()
                .mockImplementationOnce(async () => {
                    await batchGate;
                    throw new TranslationProviderDeadlineError();
                })
                .mockResolvedValueOnce(['恢复批1', '恢复批2']);
            const batchA = translateWithCache({origin: ['Shared batch 1', 'Shared batch 2'], serviceOverride: batchService, useCache: false, requestTimeoutMs: 5_000}).catch(err => err);
            const batchB = translateWithCache({origin: ['Shared batch 1', 'Shared batch 2'], serviceOverride: batchService, useCache: false, requestTimeoutMs: 5_000});
            await Promise.resolve();
            await Promise.resolve();
            releaseBatch();
            await expect(batchA).resolves.toBeInstanceOf(TranslationProviderDeadlineError);
            await expect(batchB).resolves.toEqual(['恢复批1', '恢复批2']);
        } finally {
            if (hadGoogle) providers[batchService] = prevGoogle;
            else delete providers[batchService];
            if (!hadMachine) mocks.machineServices.delete(batchService);
        }
    });

});
