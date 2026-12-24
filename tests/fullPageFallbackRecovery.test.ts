/**
 * @file tests/fullPageFallbackRecovery.test.ts
 * 文件职责：验证全文翻译失败原因归类、备用翻译服务挑选、临时重试快照构造、诊断进度发布以及不改动默认配置的局部备用服务重试闭环。
 * 主要内容：覆盖 failureRecovery.ts 全部分支、runtimeDiagnostics.ts 失败原因与备用服务发布/清空、fullPageQueue.ts 临时快照携带与 outcomeSession.ts 的 retry-fallback 动作。
 * 模块边界：仅使用可控配置对象、linkedom DOM 与 Vitest mock，不发起真实网络请求。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {sendMessage: vi.fn(), getURL: vi.fn((path: string) => path)},
        storage: {local: {get: vi.fn(async () => ({})), set: vi.fn()}, onChanged: {addListener: vi.fn(), removeListener: vi.fn()}},
    },
}));
vi.mock('@/src/platform/storage/configStorageRuntime', () => ({
    configStorage: {
        writeOwner: false,
        getItem: async () => null,
        setItem: async () => undefined,
        removeItem: async () => undefined,
        watch: () => () => undefined,
    },
}));
import {Config, normalizeConfig} from '@/src/core/config/model';
import {stripOwnedNormalizedConfigCredentials} from '@/src/core/config/credentials';
import {computeConfiguredCredentialServices} from '@/src/core/config/validation';
import {services} from '@/src/core/config/catalog';
import {
    BROWSER_TRANSLATION_PREPARATION_REQUIRED,
    BROWSER_TRANSLATION_UNAVAILABLE,
} from '@/src/services/translation/errors';
import * as capabilities from '@/src/services/translation/capabilities';
import {config as storeConfig} from '@/src/services/config/store';
import {
    classifyFullPageFailureReason,
    createFallbackTranslationConfigSnapshot,
    resolveFullPageFallbackService,
    runFullPageFallbackRetry,
} from '@/src/features/full-page-translation/content/failureRecovery';
import {
    finishFullPageTranslationProgress,
    getFullPageTranslationProgress,
    runFullPageFailureAction,
    startFullPageTranslationProgress,
    updateFullPageTranslationProgress,
} from '@/src/features/full-page-translation/progress';
import {
    createFullPageDiagnosticTracker,
    scheduleFullPageProgressPublish,
} from '@/src/features/full-page-translation/content/runtimeDiagnostics';
import {createFullPageOutcomeRegistry} from '@/src/features/full-page-translation/core/outcomes';
import {createFullPageQueueState, queueFullPageFailedCandidate} from '@/src/features/full-page-translation/content/fullPageQueue';
import {createFullPageSessionState, type FullPageSession} from '@/src/features/full-page-translation/content/fullPageSession';
import type {FullPageTranslationConfigSnapshot} from '@/src/features/full-page-translation/content/translationConfigSnapshot';

function makeConfig(overrides: Partial<Config> = {}): Config {
    const base = new Config();
    return Object.assign(base, overrides);
}

function makeSnapshot(overrides: Partial<FullPageTranslationConfigSnapshot> = {}): FullPageTranslationConfigSnapshot {
    return {
        service: services.openai,
        model: 'gpt-4o-mini',
        thinking: 'auto',
        sourceLanguage: 'en',
        targetLanguage: 'zh-Hans',
        excludedLanguages: ['ja'],
        useCache: true,
        enableAIContext: true,
        enableAIMultiSegment: true,
        enableNativeBatch: true,
        displayMode: 'bilingual',
        style: 1,
        longParagraphLineBreak: true,
        translationBeforeOriginal: false,
        ...overrides,
    };
}

afterEach(() => {
    const current = getFullPageTranslationProgress();
    if (current.active) finishFullPageTranslationProgress(current.sessionId);
    vi.restoreAllMocks();
});

describe('全文失败原因归一化与备用服务选择', () => {
    it('按诊断码归一化全部失败类别并忽略取消与无正文', () => {
        expect(classifyFullPageFailureReason(undefined)).toBeUndefined();
        expect(classifyFullPageFailureReason({code: 'cancelled'})).toBeUndefined();
        expect(classifyFullPageFailureReason({code: 'no-content'})).toBeUndefined();
        expect(classifyFullPageFailureReason({code: 'same-target-language'})).toBeUndefined();
        expect(classifyFullPageFailureReason({code: 'rate-limit'})).toBe('rate-limit');
        expect(classifyFullPageFailureReason({code: 'timeout'})).toBe('timeout');
        expect(classifyFullPageFailureReason({code: 'authentication'})).toBe('auth');
        expect(classifyFullPageFailureReason({code: 'model-configuration'})).toBe('auth');
        expect(classifyFullPageFailureReason({code: 'configuration'})).toBe('auth');
        expect(classifyFullPageFailureReason({code: 'network'})).toBe('network');
        expect(classifyFullPageFailureReason({code: 'offline'})).toBe('network');
        expect(classifyFullPageFailureReason({code: 'provider'})).toBe('service-unavailable');
        expect(classifyFullPageFailureReason({code: BROWSER_TRANSLATION_PREPARATION_REQUIRED})).toBe('service-unavailable');
        expect(classifyFullPageFailureReason({code: BROWSER_TRANSLATION_UNAVAILABLE})).toBe('service-unavailable');
        expect(classifyFullPageFailureReason({code: 'unknown'})).toBe('unknown');
    });

    it('优先选择免费翻译池，排除已失败或禁用项，并在其次选用已配置凭据服务与免密钥服务', () => {
        vi.spyOn(capabilities, 'isTranslationServiceAvailable').mockReturnValue(true);

        const cfg = makeConfig({service: services.openai});
        expect(resolveFullPageFallbackService(cfg, new Set([services.openai]))).toEqual({
            id: services.freeTranslation,
            label: '免费翻译服务组合',
        });

        // 免费翻译池已失败时，优先选择用户已配置凭据的其他服务（含 token / 有道 / 腾讯 / 自定义 OpenAI）。
        const withDeepSeek = makeConfig({
            service: services.freeTranslation,
            token: {deepseek: 'sk-test'},
        });
        expect(resolveFullPageFallbackService(withDeepSeek, new Set([services.freeTranslation]))).toEqual({
            id: services.deepseek,
            label: 'DeepSeek',
        });

        const withYoudao = makeConfig({
            service: services.freeTranslation,
            youdaoAppKey: 'app-id',
            youdaoAppSecret: 'app-secret',
        });
        expect(resolveFullPageFallbackService(withYoudao, new Set([services.freeTranslation]))).toEqual({
            id: services.youdao,
            label: '有道翻译',
        });

        const withTencent = makeConfig({
            service: services.freeTranslation,
            tencentSecretId: 'sec-id',
            tencentSecretKey: 'sec-key',
        });
        expect(resolveFullPageFallbackService(withTencent, new Set([services.freeTranslation]))).toEqual({
            id: services.tencent,
            label: '腾讯云翻译',
        });

        const customId = 'custom:backup-1';
        const withCustom = makeConfig({
            service: services.freeTranslation,
            token: {[customId]: 'sk-custom'},
            customOpenAIProviders: [{
                id: customId,
                name: '自建中转',
                endpoint: 'https://example.com/v1/chat/completions',
                models: ['gpt-4o-mini'],
            }],
        });
        expect(resolveFullPageFallbackService(withCustom, new Set([services.freeTranslation]))).toEqual({
            id: customId,
            label: '自建中转',
        });

        // 缺失自定义 provider 配置或空 provider 列表时跳过，回退到内置免密钥直连服务。
        const orphanCustom = makeConfig({
            service: services.freeTranslation,
            disabledTranslationServices: [services.freeTranslation],
            customOpenAIProviders: undefined as unknown as Config['customOpenAIProviders'],
        });
        expect(resolveFullPageFallbackService(orphanCustom, new Set([services.microsoft]))).toEqual({
            id: services.google,
            label: '谷歌翻译',
        });

        // 自定义 provider 凭据不完整或全部候选均不可用时返回 undefined。
        vi.spyOn(capabilities, 'isTranslationServiceAvailable').mockReturnValue(false);
        expect(resolveFullPageFallbackService(withCustom, new Set([services.freeTranslation]))).toBeUndefined();
    });

    it('内容脚本收到脱敏 PublicConfig 后依据非敏感 configuredCredentialServices 标记识别已配凭据的第二梯队备用服务', () => {
        vi.spyOn(capabilities, 'isTranslationServiceAvailable').mockReturnValue(true);

        const customId = 'custom:content-backup';
        const fullConfig = normalizeConfig({
            service: services.freeTranslation,
            token: {
                [services.deepseek]: 'sk-deepseek-secret',
                [services.aliyunTranslation]: 'ak-only-missing-secret',
                [services.baiduTranslation]: 'baidu-app-id',
                [services.deeplx]: 'deeplx-optional-token',
                [customId]: 'sk-custom-secret',
            },
            secret: {
                [services.baiduTranslation]: 'baidu-secret',
            },
            youdaoAppKey: 'yd-key',
            youdaoAppSecret: 'yd-secret',
            tencentSecretId: 'tc-id',
            tencentSecretKey: 'tc-key',
            customOpenAIProviders: [{
                id: customId,
                name: '内容脚本中转',
                endpoint: 'https://backup.example/v1/chat/completions',
                models: ['gpt-4o-mini'],
            }],
        });
        expect(fullConfig.configuredCredentialServices).toEqual({
            [services.deepseek]: true,
            [services.baiduTranslation]: true,
            [customId]: true,
            [services.youdao]: true,
            [services.tencent]: true,
            [services.huanYuanTranslation]: true,
        });

        // 模拟后台下发到内容脚本的 PublicConfig（所有敏感凭据字段已剥离），再经内容脚本 normalizeConfig 水合。
        const publicPayload = stripOwnedNormalizedConfigCredentials(fullConfig);
        expect(publicPayload).not.toHaveProperty('token');
        expect(publicPayload).not.toHaveProperty('secret');
        expect(publicPayload).not.toHaveProperty('youdaoAppSecret');
        expect(publicPayload).not.toHaveProperty('tencentSecretKey');
        const contentConfig = normalizeConfig({
            ...publicPayload,
            configuredCredentialServices: {
                ...(publicPayload.configuredCredentialServices as Record<string, boolean>),
                'custom:ghost-provider': true,
                [services.openai]: false,
            },
        });
        expect(contentConfig.token).toEqual({});
        expect(contentConfig.configuredCredentialServices).toEqual({
            [services.deepseek]: true,
            [services.baiduTranslation]: true,
            [customId]: true,
            [services.youdao]: true,
            [services.tencent]: true,
            [services.huanYuanTranslation]: true,
        });

        // 跳过已失败的免费翻译池后，内容脚本应优先命中已配置凭据的第二梯队服务而非直接跌落免密钥服务。
        expect(resolveFullPageFallbackService(contentConfig, new Set([services.freeTranslation]))).toEqual({
            id: services.youdao,
            label: '有道翻译',
        });
        expect(resolveFullPageFallbackService(
            contentConfig,
            new Set([services.freeTranslation, services.youdao, services.tencent, services.baiduTranslation, services.huanYuanTranslation]),
        )).toEqual({
            id: services.deepseek,
            label: 'DeepSeek',
        });
        expect(resolveFullPageFallbackService(
            contentConfig,
            new Set([services.freeTranslation, services.youdao, services.tencent, services.baiduTranslation, services.huanYuanTranslation, services.deepseek]),
        )).toEqual({
            id: customId,
            label: '内容脚本中转',
        });

        // 删除凭据重新保存后，configuredCredentialServices 必须即时清空，不残留过期标记。
        const cleared = normalizeConfig({
            ...fullConfig,
            token: {},
            apiKeys: {},
            secret: {},
            youdaoAppKey: '',
            youdaoAppSecret: '',
            tencentSecretId: '',
            tencentSecretKey: '',
        });
        expect(cleared.configuredCredentialServices).toEqual({});
        expect(computeConfiguredCredentialServices({token: {deepseek: '   '}})).toEqual({});
        expect(computeConfiguredCredentialServices({})).toEqual({});

        // 非法 configuredCredentialServices 结构在无凭据 PublicConfig 归一化时安全归零。
        const malformedPublic = normalizeConfig({service: services.microsoft, configuredCredentialServices: ['invalid'] as never});
        expect(malformedPublic.configuredCredentialServices).toEqual({});
    });

    it('离线场景仅考虑本地或浏览器内置翻译服务，不推荐远端备用引擎', () => {
        const availableSpy = vi.spyOn(capabilities, 'isTranslationServiceAvailable')
            .mockImplementation((service) => service === services.localTranslation);
        const cfg = makeConfig({service: services.openai});

        expect(resolveFullPageFallbackService(cfg, new Set([services.openai]), 'offline')).toEqual({
            id: services.localTranslation,
            label: '本地模型翻译',
        });
        expect(resolveFullPageFallbackService(cfg, new Set([services.openai, services.localTranslation]), 'offline')).toBeUndefined();

        availableSpy.mockReturnValue(false);
        expect(resolveFullPageFallbackService(cfg, new Set([services.openai]), 'offline')).toBeUndefined();
    });

    it('过滤缺凭据、无效 ID、未知或已被排除的自定义服务', () => {
        vi.spyOn(capabilities, 'isTranslationServiceAvailable').mockReturnValue(true);
        const halfCloud = makeConfig({
            service: services.freeTranslation,
            disabledTranslationServices: [
                services.freeTranslation,
                services.microsoft,
                services.google,
                services.bilibili,
                services.myMemory,
            ],
            token: {
                [services.freeTranslation]: 'duplicate-candidate',
                [services.custom]: 'sk-legacy-without-provider',
                [services.aliyunTranslation]: 'only-key-no-secret',
                'custom:ghost': 'sk-ghost',
            },
            customOpenAIProviders: [{
                id: 'custom:empty-key',
                name: '无密钥',
                endpoint: 'https://example.com/v1/chat/completions',
                models: ['m'],
            }],
        });
        expect(resolveFullPageFallbackService(halfCloud, new Set([services.freeTranslation]))).toBeUndefined();
    });

    it('构造备用服务临时快照时保留原会话语种、样式与展示模式且不改动全局默认服务', () => {
        const previousService = storeConfig.service;
        const previousSourceOnly = storeConfig.pageSourceLanguageOnly;
        storeConfig.service = services.openai;
        storeConfig.pageSourceLanguageOnly = false;
        try {
            const sessionConfig = makeSnapshot({
                glossaryIds: ['g1'],
                profileId: 'prof-1',
                sourceLanguageOnly: true,
                displayModeOverridden: true,
                excludedLanguages: ['ko'],
            });
            const fallback = createFallbackTranslationConfigSnapshot(sessionConfig, services.freeTranslation);
            expect(fallback.service).toBe(services.freeTranslation);
            expect(fallback.targetLanguage).toBe('zh-Hans');
            expect(fallback.sourceLanguage).toBe('en');
            expect(fallback.sourceLanguageOnly).toBe(true);
            expect(fallback.excludedLanguages).toEqual(['ko']);
            expect(fallback.displayMode).toBe('bilingual');
            expect(fallback.displayModeOverridden).toBe(true);
            expect(fallback.glossaryIds).toEqual(['g1']);
            expect(fallback.profileId).toBe('prof-1');
            expect(fallback.style).toBe(1);
            expect(storeConfig.service).toBe(services.openai);
            expect(sessionConfig.service).toBe(services.openai);

            storeConfig.pageSourceLanguageOnly = true;
            const plain = createFallbackTranslationConfigSnapshot(makeSnapshot({
                excludedLanguages: undefined,
                displayModeOverridden: undefined,
            }), services.microsoft);
            expect(plain.service).toBe(services.microsoft);
            expect(plain.sourceLanguageOnly).toBeUndefined();
            expect(plain.displayModeOverridden).toBeUndefined();
        } finally {
            storeConfig.service = previousService;
            storeConfig.pageSourceLanguageOnly = previousSourceOnly;
        }
    });
});

describe('progress.ts 失败原因与备用服务状态规范化', () => {
    it('规范化失败原因和备用服务并在失败清零或会话结束时清除', () => {
        const sessionId = startFullPageTranslationProgress();
        updateFullPageTranslationProgress(sessionId, {
            running: 0,
            queued: 0,
            offscreen: 0,
            completed: 4,
            failed: 2,
            retryable: 2,
            failureReason: 'rate-limit',
            fallbackService: {id: ' freeTranslation ', label: ' 免费翻译池 '},
        });
        const snap1 = getFullPageTranslationProgress();
        expect(snap1.failureReason).toBe('rate-limit');
        expect(snap1.fallbackService).toEqual({id: 'freeTranslation', label: '免费翻译池'});
        // 克隆隔离：修改快照里的 fallbackService 不污染内部状态
        snap1.fallbackService!.label = 'mutated';
        expect(getFullPageTranslationProgress().fallbackService?.label).toBe('免费翻译池');

        // 局部非失败更新保留 failureReason 与 fallbackService
        updateFullPageTranslationProgress(sessionId, {running: 1, queued: 0, offscreen: 0});
        expect(getFullPageTranslationProgress()).toMatchObject({
            failureReason: 'rate-limit',
            fallbackService: {id: 'freeTranslation', label: '免费翻译池'},
        });

        // 非法 failureReason / 空 id 归一化为缺失；空 label 回退到 id
        updateFullPageTranslationProgress(sessionId, {
            running: 0,
            queued: 0,
            offscreen: 0,
            failed: 1,
            failureReason: 'invalid-code' as never,
            fallbackService: {id: 'microsoft', label: '   '},
        });
        expect(getFullPageTranslationProgress().failureReason).toBeUndefined();
        expect(getFullPageTranslationProgress().fallbackService).toEqual({id: 'microsoft', label: 'microsoft'});

        updateFullPageTranslationProgress(sessionId, {
            running: 0,
            queued: 0,
            offscreen: 0,
            failed: 1,
            fallbackService: {id: '   ', label: 'bad'},
        });
        expect(getFullPageTranslationProgress().fallbackService).toBeUndefined();

        updateFullPageTranslationProgress(sessionId, {
            running: 0,
            queued: 0,
            offscreen: 0,
            failed: 1,
            fallbackService: {id: 123 as never, label: 'non-string-id'},
        });
        expect(getFullPageTranslationProgress().fallbackService).toBeUndefined();

        // 相同快照去重
        updateFullPageTranslationProgress(sessionId, {
            running: 0,
            queued: 0,
            offscreen: 0,
            failed: 1,
            fallbackService: null,
        });
        expect(getFullPageTranslationProgress().fallbackService).toBeUndefined();

        // 失败归零时自动清理 failureReason 与 fallbackService
        updateFullPageTranslationProgress(sessionId, {
            running: 0,
            queued: 0,
            offscreen: 0,
            completed: 6,
            failed: 0,
            retryable: 0,
        });
        const cleared = getFullPageTranslationProgress();
        expect('failureReason' in cleared).toBe(false);
        expect('fallbackService' in cleared).toBe(false);
    });
});

describe('runtimeDiagnostics 失败原因与备用服务发布及队列快照携带', () => {
    it('队列失败重试时按需挂载临时备用快照，会话释放时清空失败服务集合', () => {
        const queueState = {
            ...createFullPageQueueState(),
            active: true,
            inFlightCandidates: new Map(),
            scheduled: new Map(),
            candidateOwnerKeys: new Map(),
        };
        const element = {isConnected: true} as unknown as HTMLElement;
        const candidate = {element, kind: 'content' as const, reason: 'fallback-test', scope: 'content' as const};
        const fallbackSnapshot = makeSnapshot({service: services.freeTranslation});
        const queued = vi.fn();

        expect(queueFullPageFailedCandidate(queueState, candidate, 'Hello', queued, () => true, fallbackSnapshot)).toBe(true);
        expect(queueState.pendingMetadata.get(element)?.translationConfigOverride).toBe(fallbackSnapshot);
        expect(queued).toHaveBeenCalledOnce();

        // 已排队（!inFlight && pending.has(key)）失败节点再次通过备用服务入队时，应就地覆盖 translationConfigOverride 并重新调度 drain。
        const upgradedSnapshot = makeSnapshot({service: services.deepseek});
        const retryCurrent2 = () => true;
        expect(queueFullPageFailedCandidate(queueState, candidate, 'Hello', queued, retryCurrent2, upgradedSnapshot)).toBe(true);
        expect(queueState.pendingMetadata.get(element)?.translationConfigOverride).toBe(upgradedSnapshot);
        expect(queueState.pendingMetadata.get(element)?.retryIsCurrent).toBe(retryCurrent2);
        expect(queued).toHaveBeenCalledTimes(2);

        const session = createFullPageSessionState({
            root: element,
            translationMode: 'viewport',
            scope: 'content',
            translationConfig: makeSnapshot(),
            progressSessionId: startFullPageTranslationProgress(),
            observer: {observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn()} as unknown as IntersectionObserver,
            mutationObserver: {observe: vi.fn(), disconnect: vi.fn(), takeRecords: vi.fn(() => [])} as unknown as MutationObserver,
            scrollController: {isScrolling: false, note: vi.fn(), dispose: vi.fn()} as never,
            createAbortError: () => new Error('abort'),
            clearTimeout: vi.fn(),
            clearModalPresentation: vi.fn(),
            releaseSourceStability: vi.fn(),
            finishProgress: finishFullPageTranslationProgress,
        });
        session.failedServices.add(services.openai);
        session.pendingFallbackConfig = fallbackSnapshot;
        session.dispose();
        expect(session.failedServices.size).toBe(0);
        expect(session.pendingFallbackConfig).toBeUndefined();
    });

    it('scheduleFullPageProgressPublish 发布失败原因与备用服务，恢复后清空失败服务集合', async () => {
        vi.spyOn(capabilities, 'isTranslationServiceAvailable').mockReturnValue(true);
        const sessionId = startFullPageTranslationProgress();
        const outcomes = createFullPageOutcomeRegistry<HTMLElement>();
        const target = {isConnected: true} as unknown as HTMLElement;
        outcomes.update(target, 'error');
        outcomes.setRetry(target, () => true);

        const session = {
            active: true,
            modal: null,
            progressSessionId: sessionId,
            progressPublishScheduled: false,
            inFlightCandidates: new Map(),
            scheduled: new Map(),
            pending: new Map(),
            observedCandidates: new Map(),
            dirtyRoots: new Set(),
            activeDiscovery: null,
            flushTimer: null,
            mutationFlushTimer: null,
            outcomes,
            failedServices: new Set<string>(),
            translationConfig: makeSnapshot({service: services.openai}),
            statefulTargetsByAncestor: new Map(),
        } as unknown as FullPageSession;

        const tracker = createFullPageDiagnosticTracker();
        expect(tracker.getLatestFailure(session)).toBeUndefined();

        scheduleFullPageProgressPublish(session, (current) => current === session, tracker);
        await Promise.resolve();
        // 尚无记录诊断时回退到 unknown，且排除会话默认服务 openai，选出 freeTranslation。
        expect(getFullPageTranslationProgress()).toMatchObject({
            failed: 1,
            failureReason: 'unknown',
            fallbackService: {id: services.freeTranslation},
        });

        // 模拟全部候选不可用时 fallbackService 归空
        vi.spyOn(capabilities, 'isTranslationServiceAvailable').mockReturnValue(false);
        session.failedServices.add(services.openai);
        scheduleFullPageProgressPublish(session, (current) => current === session, tracker);
        await Promise.resolve();
        expect(getFullPageTranslationProgress().fallbackService).toBeUndefined();

        // 失败归零后清空 failedServices、failureReason 与 fallbackService
        outcomes.update(target, 'translated');
        scheduleFullPageProgressPublish(session, (current) => current === session, tracker);
        await Promise.resolve();
        expect(session.failedServices.size).toBe(0);
        expect(getFullPageTranslationProgress().failureReason).toBeUndefined();
        expect(getFullPageTranslationProgress().fallbackService).toBeUndefined();
    });

    it('runFullPageFallbackRetry 临时注入备用快照并在结束后清理，无可用备用时返回 0', () => {
        const availableSpy = vi.spyOn(capabilities, 'isTranslationServiceAvailable').mockReturnValue(true);
        const session = {
            failedServices: new Set<string>(),
            translationConfig: makeSnapshot({service: services.openai}),
            pendingFallbackConfig: undefined as FullPageTranslationConfigSnapshot | undefined,
        };
        const cfg = makeConfig({service: services.openai});
        let seenOverride: FullPageTranslationConfigSnapshot | undefined;
        const retried = runFullPageFallbackRetry(
            session,
            cfg,
            'rate-limit',
            () => {
                seenOverride = session.pendingFallbackConfig;
                return 3;
            },
        );
        expect(retried).toBe(3);
        expect(seenOverride?.service).toBe(services.freeTranslation);
        expect(session.pendingFallbackConfig).toBeUndefined();

        // 传入已有 failedServices 且全部不可用时返回 0 且不挂载 pendingFallbackConfig
        availableSpy.mockReturnValue(false);
        session.failedServices.add(services.openai);
        const retryAll = vi.fn(() => 2);
        expect(runFullPageFallbackRetry(session, cfg, undefined, retryAll)).toBe(0);
        expect(retryAll).not.toHaveBeenCalled();
        expect(session.pendingFallbackConfig).toBeUndefined();
    });

    it('在途备用重试阶段不提前清空 failedServices，主服务与首个备用连续失败后递进至第三个健康备用而不回弹', async () => {
        vi.spyOn(capabilities, 'isTranslationServiceAvailable').mockReturnValue(true);
        const sessionId = startFullPageTranslationProgress();
        const outcomes = createFullPageOutcomeRegistry<HTMLElement>();
        const target = {isConnected: true} as unknown as HTMLElement;
        const candidate = {element: target, kind: 'content' as const, reason: 'fallback-chain', scope: 'content' as const};

        const session = {
            active: true,
            modal: null,
            progressSessionId: sessionId,
            progressPublishScheduled: false,
            inFlightCandidates: new Map(),
            scheduled: new Map(),
            pending: new Map(),
            observedCandidates: new Map(),
            dirtyRoots: new Set(),
            activeDiscovery: null,
            flushTimer: null,
            mutationFlushTimer: null,
            outcomes,
            failedServices: new Set<string>([services.openai]),
            translationConfig: makeSnapshot({service: services.openai}),
            pendingFallbackConfig: undefined as FullPageTranslationConfigSnapshot | undefined,
            statefulTargetsByAncestor: new Map(),
        } as unknown as FullPageSession;

        const cfg = makeConfig({
            service: services.openai,
            token: {openai: 'sk-openai', deepseek: 'sk-deepseek'},
        });
        const tracker = createFullPageDiagnosticTracker();

        // 第 1 次点击备用重试：选中 freeTranslation，且段落进入 loading 在途态（outcomes.failed === 0 但 running === 1）
        let firstFallback: string | undefined;
        runFullPageFallbackRetry(session, cfg, 'rate-limit', () => {
            firstFallback = session.pendingFallbackConfig?.service;
            return 1;
        });
        expect(firstFallback).toBe(services.freeTranslation);

        outcomes.update(target, 'loading');
        session.inFlightCandidates.set(target, candidate);
        scheduleFullPageProgressPublish(session, (current) => current === session, tracker);
        await Promise.resolve();
        // 在途期间不得清空 failedServices，openai 仍被记住
        expect(session.failedServices.has(services.openai)).toBe(true);

        // 首个备用 freeTranslation 也失败：failedServices 同时包含 openai 与 freeTranslation
        session.inFlightCandidates.clear();
        session.failedServices.add(services.freeTranslation);
        outcomes.update(target, 'error');
        scheduleFullPageProgressPublish(session, (current) => current === session, tracker);
        await Promise.resolve();
        // 下一步必须递进到第 3 个可用备用（microsoft / deepseek），绝不回弹到主服务 openai
        const secondSuggested = getFullPageTranslationProgress().fallbackService?.id;
        expect(secondSuggested).toBeDefined();
        expect(secondSuggested).not.toBe(services.openai);
        expect(secondSuggested).not.toBe(services.freeTranslation);

        let secondFallback: string | undefined;
        runFullPageFallbackRetry(session, cfg, 'timeout', () => {
            secondFallback = session.pendingFallbackConfig?.service;
            return 1;
        });
        expect(secondFallback).toBe(services.deepseek);

        // 即使仅记录了备用服务失败，排除集合也始终包含主会话服务 translationConfig.service
        session.failedServices.clear();
        session.failedServices.add(services.freeTranslation);
        let thirdFallback: string | undefined;
        runFullPageFallbackRetry(session, cfg, 'timeout', () => {
            thirdFallback = session.pendingFallbackConfig?.service;
            return 1;
        });
        expect(thirdFallback).not.toBe(services.openai);
        expect(thirdFallback).not.toBe(services.freeTranslation);

        // 全部重试结算且无在途/排队任务后才清空 failedServices
        outcomes.update(target, 'translated');
        scheduleFullPageProgressPublish(session, (current) => current === session, tracker);
        await Promise.resolve();
        expect(session.failedServices.size).toBe(0);
    });

    it('无注册回调时 retry-fallback 返回 0', () => {
        const sessionId = startFullPageTranslationProgress();
        expect(runFullPageFailureAction(sessionId, 'retry-fallback')).toBe(0);
    });
});
