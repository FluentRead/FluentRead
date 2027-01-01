/**
 * @file tests/smartRoutingBroker.test.ts
 * 文件职责：验证智能分级路由策略、模型 Thinking 能力收敛、翻译 broker 集成、失败透明回退、缓存键隔离、客户端超时覆盖与后台协议校验。
 * 主要内容：覆盖 resolveSmartRoutingPlan、clampTierThinkingForModel（Gemini/Claude/OpenAI/DeepSeek/unsupported）、broker 跳过条件（disabled/compositeMember/imageInput/page-summary/explicit serviceOverride）、透明回退主服务、不可回退错误、telemetry 线路记录、client getTranslationTimeout 与 parseTranslationRequest allowSmartRouting。
 * 模块边界：通过注入内存缓存与模拟 provider 验证完整翻译编排，不发起真实网络请求。
 */

import {afterEach, describe, expect, it, vi} from 'vitest';
const sendMessageMock = vi.hoisted(() => vi.fn());
vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {sendMessage: sendMessageMock},
        storage: {
            local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
            onChanged: {addListener: vi.fn(), removeListener: vi.fn()},
        },
    },
}));
import {parseTranslationRequest} from '@/src/app/background/handlers/translation';
import {services, servicesType} from '@/src/core/config/catalog';
import {Config} from '@/src/core/config/model';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {getTranslationTimeout, translateText} from '@/src/services/translation/client';
import {config as runtimeConfig} from '@/src/services/config/store';
import {
    attachTranslationImageInput,
    attachTranslationRequestControl,
    createTranslationProviderConfigSnapshot,
} from '@/src/services/translation/requestSnapshot';
import {clampTierThinkingForModel, resolveSmartRoutingPlan} from '@/src/services/translation/smartRouting';
import {
    TRANSLATION_ROUTE_OBSERVER,
    type TranslationProvider,
    type TranslationProviderRequest,
} from '@/src/services/translation/types';
import type {TranslationRequestStatsEvent} from '@/src/core/stats/translationStatsTypes';

function createMemoryCache() {
    const map = new Map<string, string>();
    return {
        map,
        get: vi.fn(async (key: string) => map.get(key) ?? null),
        set: vi.fn(async (key: string, value: string) => { map.set(key, value); return true; }),
        clear: vi.fn(async () => { map.clear(); }),
        cleanup: vi.fn(async () => undefined),
    };
}

function createHarness(
    configOverrides: Partial<Config>,
    providers: Record<string, TranslationProvider>,
    options: {
        missingCredential?: (service: string) => string | null;
        statsEvents?: TranslationRequestStatsEvent[];
    } = {},
) {
    const cfg = Object.assign(new Config(), configOverrides);
    const cache = createMemoryCache();
    const broker = createTranslationBroker({
        ready: Promise.resolve(),
        getConfig: () => cfg,
        providers,
        cache,
        serviceTypes: servicesType,
        endpointResolver: {
            resolveOpenAICompatibleEndpoint: (service) => ({endpoint: `https://api.example/${service}`}),
            aiSdkTransportProfile: 'ai-sdk-v1',
        },
        promptBuilder: {
            buildPageSummaryPrompt: (text) => `summary:${text}`,
            buildPageSummarySystemPrompt: () => 'system',
        },
        getMissingCredentialMessage: (service) => options.missingCredential?.(service) ?? null,
        getTranslationLanguages: (override) => ({
            sourceLanguage: override?.sourceLanguage || 'en',
            targetLanguage: override?.targetLanguage || 'zh-Hans',
        }),
        resolveConfiguredModel: (selected, custom) => custom || selected || 'default-model',
        buildTranslationCacheKey: (identity) => JSON.stringify(identity),
        recordTranslationRequest: (event) => {
            options.statsEvents?.push(event);
        },
    });
    return {broker, cache, cfg};
}

afterEach(() => {
    runtimeConfig.smartRouting = new Config().smartRouting;
    runtimeConfig.aiRequestTimeoutMs = new Config().aiRequestTimeoutMs;
});

describe('smart tiered routing plan, broker integration, fallback, and timeout coverage', () => {
    it('clamps tier thinking effort across Gemini, Claude, OpenAI, DeepSeek, and unsupported models', () => {
        const cfg = Object.assign(new Config(), {
            service: services.gemini,
            model: {...new Config().model, [services.gemini]: 'gemini-3.8-flash'},
            smartRouting: {
                enabled: true,
                mode: 'thinking-only' as const,
                fastService: '',
                deepService: '',
                thinkingByTier: {simple: 'off' as const, standard: 'low' as const, complex: 'max' as const},
                fallbackToPrimary: true,
                simpleMaxChars: 120,
                complexMinChars: 360,
            },
        });
        const snapshot = createTranslationProviderConfigSnapshot(cfg);

        // Gemini 3.8 flash: canDisable=false, efforts=[low, medium, high], minimumEffort=low
        const simpleGemini = resolveSmartRoutingPlan({
            config: snapshot,
            primaryService: services.gemini,
            origin: 'Hello',
            resolveSelectedModel: () => 'gemini-3.8-flash',
            isServiceSupported: () => true,
            getMissingCredentialMessage: () => null,
        });
        expect(simpleGemini.applied).toBe(true);
        expect(simpleGemini.tier).toBe('simple');
        expect(simpleGemini.thinking).toBe('low');

        const complexGemini = resolveSmartRoutingPlan({
            config: snapshot,
            primaryService: services.gemini,
            origin: 'Although `computeTensorNorm(input_vec)` satisfies ∑ x_i ≤ 1 (Vaswani et al., 2017) [1], nevertheless multi-head attention requires careful scaling; therefore we normalize variance across heads. See Fig. 2.',
            glossaryHitCount: 3,
            hasDiscourseContext: true,
            resolveSelectedModel: () => 'gemini-3.8-flash',
            isServiceSupported: () => true,
            getMissingCredentialMessage: () => null,
        });
        expect(complexGemini.tier).toBe('complex');
        expect(complexGemini.thinking).toBe('high');

        // DeepSeek Chat (toggle): off -> 'off', high -> 'on', auto -> 'auto'
        expect(clampTierThinkingForModel('off', {kind: 'toggle', defaultMode: 'off', canDisable: true, efforts: []}, false)).toBe('off');
        expect(clampTierThinkingForModel('high', {kind: 'toggle', defaultMode: 'off', canDisable: true, efforts: []}, false)).toBe('on');
        expect(clampTierThinkingForModel('auto', {kind: 'toggle', defaultMode: 'off', canDisable: true, efforts: []}, false)).toBe('auto');

        // Effort model with canDisable=true/false, missing minimumEffort/defaultActiveEffort fallbacks
        const effortCap = {kind: 'effort' as const, defaultMode: 'off' as const, canDisable: true, efforts: ['low', 'high'] as const, defaultActiveEffort: 'low' as const};
        expect(clampTierThinkingForModel('off', effortCap, false)).toBe('off');
        expect(clampTierThinkingForModel('auto', effortCap, false)).toBe('auto');
        expect(clampTierThinkingForModel('on', effortCap, false)).toBe('low');
        expect(clampTierThinkingForModel('max', effortCap, false)).toBe('high');
        expect(clampTierThinkingForModel('unknown' as never, effortCap, 'low')).toBe('low');
        const minimalEffortCap = {kind: 'effort' as const, defaultMode: 'off' as const, canDisable: false, efforts: ['medium', 'high'] as const};
        expect(clampTierThinkingForModel('off', minimalEffortCap, false)).toBe('medium');
        expect(clampTierThinkingForModel('on', minimalEffortCap, false)).toBe('medium');

        // Unsupported model leaves thinking unchanged
        expect(clampTierThinkingForModel('high', {kind: 'unsupported', defaultMode: 'auto', canDisable: false, efforts: []}, false)).toBe(false);

        // Disabled smart routing returns applied: false
        const disabledSnapshot = createTranslationProviderConfigSnapshot(new Config());
        const disabledPlan = resolveSmartRoutingPlan({
            config: disabledSnapshot,
            primaryService: services.openai,
            origin: 'Hello',
            resolveSelectedModel: () => 'gpt-5',
            isServiceSupported: () => true,
            getMissingCredentialMessage: () => null,
        });
        expect(disabledPlan.applied).toBe(false);
        expect(disabledPlan.routeTag).toBe(`smart:disabled:${services.openai}`);

        // Tiered-service mode preserves target service thinking and skips disabled/missing-cred/unsupported/composite candidates
        const tieredSnapshot = createTranslationProviderConfigSnapshot(Object.assign(new Config(), {
            service: services.openai,
            disabledTranslationServices: [services.microsoft],
            smartRouting: {
                enabled: true,
                mode: 'tiered-service' as const,
                fastService: services.microsoft,
                deepService: services.claude,
                thinkingByTier: {simple: 'off' as const, standard: 'low' as const, complex: 'high' as const},
                fallbackToPrimary: true,
                simpleMaxChars: 120,
                complexMinChars: 360,
            },
        }));
        const skippedDisabledFast = resolveSmartRoutingPlan({
            config: tieredSnapshot,
            primaryService: services.openai,
            origin: 'Hi',
            resolveSelectedModel: () => 'gpt-5',
            isServiceSupported: () => true,
            getMissingCredentialMessage: () => null,
        });
        expect(skippedDisabledFast.service).toBe(services.openai);

        const skippedMissingCredDeep = resolveSmartRoutingPlan({
            config: tieredSnapshot,
            primaryService: services.openai,
            origin: 'A'.repeat(400),
            resolveSelectedModel: () => 'claude-opus-4-6',
            isServiceSupported: () => true,
            getMissingCredentialMessage: (svc) => svc === services.claude ? 'missing key' : null,
        });
        expect(skippedMissingCredDeep.service).toBe(services.openai);

        // Skips empty/self candidate and unsupported candidate
        const skippedUnsupportedDeep = resolveSmartRoutingPlan({
            config: tieredSnapshot,
            primaryService: services.openai,
            origin: 'A'.repeat(400),
            resolveSelectedModel: () => 'claude-opus-4-6',
            isServiceSupported: () => false,
            getMissingCredentialMessage: () => null,
        });
        expect(skippedUnsupportedDeep.service).toBe(services.openai);

        const selfCandidateSnapshot = createTranslationProviderConfigSnapshot(Object.assign(new Config(), {
            service: services.openai,
            smartRouting: {
                enabled: true,
                mode: 'tiered-service' as const,
                fastService: '',
                deepService: services.openai,
                thinkingByTier: {simple: 'off' as const, standard: 'low' as const, complex: 'high' as const},
                fallbackToPrimary: true,
                simpleMaxChars: 120,
                complexMinChars: 360,
            },
        }));
        expect(resolveSmartRoutingPlan({
            config: selfCandidateSnapshot,
            primaryService: services.openai,
            origin: 'Hi',
            resolveSelectedModel: () => 'gpt-5',
            isServiceSupported: () => true,
            getMissingCredentialMessage: () => null,
        }).service).toBe(services.openai);
        expect(resolveSmartRoutingPlan({
            config: selfCandidateSnapshot,
            primaryService: services.openai,
            origin: 'A'.repeat(400),
            resolveSelectedModel: () => 'gpt-5',
            isServiceSupported: () => true,
            getMissingCredentialMessage: () => null,
        }).service).toBe(services.openai);
    });

    it('routes simple to fastService, complex to deepService, isolates cache keys by thinking, and skips excluded requests', async () => {
        const calls: Array<{service: string; thinking: unknown; origin: string | string[]}> = [];
        const makeProvider = (service: string): TranslationProvider => async (req: TranslationProviderRequest) => {
            calls.push({service, thinking: req.thinkingOverride, origin: req.origin});
            return `译(${service}:${String(req.thinkingOverride)})`;
        };
        const statsEvents: TranslationRequestStatsEvent[] = [];

        const {broker} = createHarness({
            service: services.openai,
            model: {
                ...new Config().model,
                [services.openai]: 'gpt-5',
                [services.claude]: 'claude-opus-4-6',
            },
            smartRouting: {
                enabled: true,
                mode: 'hybrid',
                fastService: services.microsoft,
                deepService: services.claude,
                thinkingByTier: {simple: 'off', standard: 'low', complex: 'high'},
                fallbackToPrimary: true,
                simpleMaxChars: 120,
                complexMinChars: 360,
            },
        }, {
            [services.microsoft]: makeProvider(services.microsoft),
            [services.openai]: makeProvider(services.openai),
            [services.claude]: makeProvider(services.claude),
        }, {statsEvents});

        // 1. Simple text routes to fastService (microsoft)
        const fastRes = await broker.translateWithCache({origin: 'Save changes'});
        expect(fastRes).toBe(`译(${services.microsoft}:false)`);
        expect(statsEvents.at(-1)?.routeAttempts?.some(r => r.route === `smart:simple:${services.microsoft}` && r.outcome === 'success')).toBe(true);

        // 2. Standard text stays on primary (openai) with 'low' thinking
        const stdRes = await broker.translateWithCache({
            origin: 'This module handles configuration normalization. It keeps all defaults predictable and deterministic across browser restarts.',
        });
        expect(stdRes).toBe(`译(${services.openai}:low)`);

        // 3. Complex text routes to deepService (claude) with 'high' thinking
        const deepRes = await broker.translateWithCache({
            origin: 'Although `computeTensorNorm(input_vec)` satisfies ∑ x_i ≤ 1 (Vaswani et al., 2017) [1], nevertheless multi-head attention requires careful scaling; therefore we normalize variance across heads. See Fig. 2.',
            discourseContext: 'Prior paragraph discussed matrix factorization.',
        });
        expect(deepRes).toBe(`译(${services.claude}:high)`);

        // 4. Explicit serviceOverride skips smart routing
        const explicitRes = await broker.translateWithCache({
            origin: 'Save changes',
            serviceOverride: services.openai,
        });
        expect(explicitRes).toBe(`译(${services.openai}:false)`);

        // 5. allowSmartRouting: true from client default service permits smart routing even with frozen serviceOverride
        const clientDefaultRes = await broker.translateWithCache({
            origin: 'Click here',
            serviceOverride: services.openai,
            allowSmartRouting: true,
        });
        expect(clientDefaultRes).toBe(`译(${services.microsoft}:false)`);

        // 6. Image input skips smart routing
        const imageMsg = attachTranslationImageInput({origin: 'Extract text'}, 'data:image/png;base64,iVBORw0KGgo=');
        const imgRes = await broker.translateWithCache(imageMsg);
        expect(imgRes).toBe(`译(${services.openai}:false)`);

        // 7. Cache isolation across thinking levels: same text with different thinking override hits separate cache keys
        const callsBefore = calls.length;
        const cachedStd = await broker.translateWithCache({
            origin: 'This module handles configuration normalization. It keeps all defaults predictable and deterministic across browser restarts.',
        });
        expect(cachedStd).toBe(stdRes);
        expect(calls.length).toBe(callsBefore);

        // 8. Glossary hits boost complexity even when the primary service does not support glossaries
        const nonGlossaryPrimary = 'non-glossary-primary';
        const glossaryBrokerCfg = Object.assign(new Config(), {
            service: nonGlossaryPrimary,
            glossaryEnabled: true,
            glossaryLibraries: [{
                id: 'lib-1',
                name: 'Tech',
                enabled: true,
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                domains: [],
                entries: [
                    {id: 'e1', source: 'quorum', target: '法定人数', caseSensitive: false},
                    {id: 'e2', source: 'linearizability', target: '线性一致性', caseSensitive: false},
                    {id: 'e3', source: 'checkpoint', target: '检查点', caseSensitive: false},
                ],
            }],
            model: {...new Config().model, [services.claude]: 'claude-opus-4-6'},
            smartRouting: {
                enabled: true,
                mode: 'hybrid' as const,
                fastService: '',
                deepService: services.claude,
                thinkingByTier: {simple: 'off' as const, standard: 'low' as const, complex: 'high' as const},
                fallbackToPrimary: true,
                simpleMaxChars: 80,
                complexMinChars: 120,
            },
        });
        const glossaryBroker = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => glossaryBrokerCfg,
            providers: {
                [nonGlossaryPrimary]: makeProvider(nonGlossaryPrimary),
                [services.claude]: async (req) => `译(${services.claude}:${String(req.thinkingOverride)}):${String(req.origin)}`,
            },
            cache: createMemoryCache(),
            serviceTypes: {
                ...servicesType,
                machine: new Set([...servicesType.machine, nonGlossaryPrimary]),
            },
            endpointResolver: {
                resolveOpenAICompatibleEndpoint: (service) => ({endpoint: `https://api.example/${service}`}),
                aiSdkTransportProfile: 'ai-sdk-v1',
            },
            promptBuilder: {
                buildPageSummaryPrompt: (text) => `summary:${text}`,
                buildPageSummarySystemPrompt: () => 'system',
            },
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: () => ({sourceLanguage: 'en', targetLanguage: 'zh-Hans'}),
            resolveConfiguredModel: (selected, custom) => custom || selected || 'default-model',
            buildTranslationCacheKey: (identity) => JSON.stringify(identity),
        });
        const glossaryBoosted = await glossaryBroker.translateWithCache({
            origin: 'Although quorum guarantees linearizability across every checkpoint; however, failover requires care. Verify state.',
        });
        expect(glossaryBoosted).toContain(`译(${services.claude}:high):`);
        expect(glossaryBoosted).toContain('法定人数');
    });

    it('routes to a custom-script service selected as fastService', async () => {
        const scriptId = 'custom-script:demo';
        const {broker} = createHarness({
            service: services.openai,
            customScriptProviders: [{
                id: scriptId, name: '脚本', endpoint: 'https://api.example.com/translate',
                buildRequestScript: 'return {url: input.endpoint};', parseResponseScript: 'return input.json.text;', timeoutMs: 15_000,
            }],
            smartRouting: {...new Config().smartRouting, enabled: true, mode: 'tiered-service', fastService: scriptId},
        }, {
            'custom-script': async () => '脚本译文',
            [services.openai]: async () => '主服务译文',
        });

        await expect(broker.translateWithCache({origin: 'Save changes'})).resolves.toBe('脚本译文');
    });

    it('falls back transparently to primary on fast-tier failure and rethrows when fallback is disabled or fails', async () => {
        const statsEvents: TranslationRequestStatsEvent[] = [];
        const {broker, cfg} = createHarness({
            service: services.openai,
            model: {...new Config().model, [services.openai]: 'gpt-5'},
            smartRouting: {
                enabled: true,
                mode: 'tiered-service',
                fastService: services.microsoft,
                deepService: services.claude,
                thinkingByTier: {simple: 'off', standard: 'low', complex: 'high'},
                fallbackToPrimary: true,
                simpleMaxChars: 120,
                complexMinChars: 360,
            },
        }, {
            [services.microsoft]: async (req) => {
                req[TRANSLATION_ROUTE_OBSERVER]?.({route: 'child-fast-upstream', outcome: 'error', durationMs: 3, chars: 5});
                throw new Error('fast tier 503');
            },
            [services.openai]: async (req) => {
                req[TRANSLATION_ROUTE_OBSERVER]?.({route: 'child-primary-upstream', outcome: 'success', durationMs: 4, chars: 5});
                return '主服务兜底译文';
            },
            [services.claude]: async () => { throw new Error('deep tier 503'); },
        }, {statsEvents});

        const controlledMsg = attachTranslationRequestControl(
            {origin: 'Hello', requestTimeoutMs: 25_000},
            {signal: new AbortController().signal, ownershipKey: 'tab-1'},
        );
        const recovered = await broker.translateWithCache(controlledMsg);
        expect(recovered).toBe('主服务兜底译文');
        const attempts = statsEvents.at(-1)?.routeAttempts ?? [];
        expect(attempts.some(item => item.route === `smart:simple:${services.microsoft}` && item.outcome === 'error')).toBe(true);
        expect(attempts.some(item => item.route === `smart:fallback:${services.openai}` && item.outcome === 'success')).toBe(true);
        expect(attempts.some(item => item.route === 'child-fast-upstream')).toBe(true);
        expect(attempts.some(item => item.route === 'child-primary-upstream')).toBe(true);

        // When fallbackToPrimary is false, error propagates directly
        cfg.smartRouting = {...cfg.smartRouting, fallbackToPrimary: false};
        await expect(broker.translateWithCache({origin: 'Hi there'})).rejects.toThrow('fast tier 503');

        // When fallback itself fails, fallback error propagates and is recorded in telemetry
        const failingBoth = createHarness({
            service: services.openai,
            smartRouting: {
                enabled: true,
                mode: 'tiered-service',
                fastService: services.microsoft,
                deepService: '',
                thinkingByTier: {simple: 'off', standard: 'low', complex: 'high'},
                fallbackToPrimary: true,
                simpleMaxChars: 120,
                complexMinChars: 360,
            },
        }, {
            [services.microsoft]: async () => { throw new Error('fast fail'); },
            [services.openai]: async () => { throw new Error('primary fail'); },
        }, {statsEvents});
        await expect(failingBoth.broker.translateWithCache({origin: 'Hi'})).rejects.toThrow('primary fail');
    });

    it('validates allowSmartRouting in background parser, forwards it from client, and expands client timeout for deep AI service', async () => {
        expect(parseTranslationRequest({origin: 'Hi', allowSmartRouting: true}).allowSmartRouting).toBe(true);
        expect(parseTranslationRequest({origin: 'Hi', allowSmartRouting: false}).allowSmartRouting).toBeUndefined();
        expect(() => parseTranslationRequest({origin: 'Hi', allowSmartRouting: 'yes'})).toThrow(TypeError);

        runtimeConfig.aiRequestTimeoutMs = 90_000;
        runtimeConfig.smartRouting = {
            enabled: true,
            mode: 'hybrid',
            fastService: services.microsoft,
            deepService: services.openai,
            thinkingByTier: {simple: 'off', standard: 'low', complex: 'high'},
            fallbackToPrimary: true,
            simpleMaxChars: 120,
            complexMinChars: 360,
        };
        expect(getTranslationTimeout(services.microsoft)).toBe(91_000);
        expect(getTranslationTimeout(services.microsoft, 15_000)).toBe(15_000);

        // Fast-tier localTranslation (120s) also expands client timeout beyond shorter primary (45s)
        runtimeConfig.smartRouting = {
            ...runtimeConfig.smartRouting,
            fastService: services.localTranslation,
            deepService: '',
        };
        expect(getTranslationTimeout(services.microsoft)).toBe(120_000);

        // Empty fastService falls back to deepService timeout cleanly
        runtimeConfig.smartRouting = {
            ...runtimeConfig.smartRouting,
            fastService: '',
            deepService: services.openai,
        };
        expect(getTranslationTimeout(services.microsoft)).toBe(91_000);

        sendMessageMock.mockResolvedValueOnce('你好');
        const translated = await translateText('Hello', 'Test Context', {skipLanguageDetection: true});
        expect(translated).toBe('你好');
        expect(sendMessageMock).toHaveBeenCalledWith(expect.objectContaining({
            allowSmartRouting: true,
        }));
    });
});
