/**
 * @file tests/localModelBrokerPerf.test.ts
 * 覆盖本地模型思考开关自动注入、Ollama keep_alive、loopback 重试退避与读超时、提示词 KV 前缀排序、
 * 本地 LLM 并发闸门（豁免云端 10 RPS / 250 RPM）、冷摘要非阻塞、流式渐进式开关、端侧批次逐项恢复、
 * 视频字幕本地/Chrome 超时与槽执行跨段缓存键净化。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {sendMessage: vi.fn(async () => undefined)},
        storage: {
            local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
            sync: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)},
            session: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined), remove: vi.fn(async () => undefined)},
            onChanged: {addListener: vi.fn(), removeListener: vi.fn()},
        },
    },
}));

import {Config} from '@/src/core/config/model';
import {defaultOption, services} from '@/src/core/config/catalog';
import {
    applyModelThinkingPreference,
    isLocalHybridReasoningModel,
    isLocalOpenAIService,
    isLoopbackOrLanEndpoint,
} from '@/src/services/translation/modelThinking';
import {buildOpenAIChatPayload} from '@/src/services/translation/templates';
import {buildOrderedPromptBlocks} from '@/src/services/translation/promptBlocks';
import {standaloneOpenAIExecution} from '@/src/providers/translation/ai-sdk/openai-http';
import {translateOpenAICompatible} from '@/src/providers/translation/ai-sdk/openai-transport';
import {createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {createLocalConcurrencyGate} from '@/src/services/translation/broker/providerTransport';
import {createTranslationRequestScheduler, TranslationRequestSchedulerDeadlineError} from '@/src/services/translation/requestScheduler';
import {TranslationProviderDeadlineError} from '@/src/services/translation/requestDeadline';
import {TRANSLATION_ERROR_MARKER, TranslationRequestError} from '@/src/services/translation/errors';
import {attachTranslationBatchFailedSlotObserver, attachTranslationRequestControl} from '@/src/services/translation/requestSnapshot';
import {supportsOnDeviceTranslationBatch} from '@/src/services/translation/capabilities';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {withProviderSnapshot} from './helpers/providerSnapshot';
import {createDocumentSegmentTranslator} from '@/src/features/document-translation/services/translation';
import {resolveDocumentBatchProfile} from '@/src/app/document-translation/runtime';
import {enqueueTranslationBatchTask} from '@/src/features/full-page-translation/content/batchQueue';
import {translateVideoText} from '@/src/services/translation/client';
import {config as runtimeConfig} from '@/src/services/config/store';
import {translateSlotsIndividually, translateTextSlotsDirectly} from '@/src/features/full-page-translation/content/slotExecution';
import type {FullPageTranslationConfigSnapshot} from '@/src/features/full-page-translation/content/translationConfigSnapshot';

function makeSnapshot(overrides: Partial<Config> = {}) {
    const base = new Config();
    return createTranslationProviderConfigSnapshot(Object.assign(base, {
        from: 'auto',
        to: 'zh-Hans',
        system_role: {
            ...base.system_role,
            [services.ollama]: defaultOption.system_role,
            [services.rapidmlx]: defaultOption.system_role,
            [services.custom]: defaultOption.system_role,
        },
        user_role: {
            ...base.user_role,
            [services.ollama]: 'Translate to {{to}}:\n{{origin}}',
            [services.rapidmlx]: 'Translate to {{to}}:\n{{origin}}',
            [services.custom]: 'Translate to {{to}}:\n{{origin}}',
        },
        ...overrides,
    }));
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

beforeEach(() => {
    vi.useRealTimers();
});

afterEach(() => {
    setRuntimeFetch();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('本地模型 Thinking 与端点识别', () => {
    it('精确识别 loopback/RFC1918 端点、本地推理服务与混合/推理模型家族', () => {
        expect(isLoopbackOrLanEndpoint('http://127.0.0.1:11434/v1')).toBe(true);
        expect(isLoopbackOrLanEndpoint('http://localhost:8012/v1')).toBe(true);
        expect(isLoopbackOrLanEndpoint('http://[::1]:8080/v1')).toBe(true);
        expect(isLoopbackOrLanEndpoint('http://10.0.0.5:8000/v1')).toBe(true);
        expect(isLoopbackOrLanEndpoint('http://172.16.0.1:8000/v1')).toBe(true);
        expect(isLoopbackOrLanEndpoint('http://172.31.255.254:8000/v1')).toBe(true);
        expect(isLoopbackOrLanEndpoint('http://192.168.1.42:1234/v1')).toBe(true);

        expect(isLoopbackOrLanEndpoint(undefined)).toBe(false);
        expect(isLoopbackOrLanEndpoint('   ')).toBe(false);
        expect(isLoopbackOrLanEndpoint('not-a-url')).toBe(false);
        expect(isLoopbackOrLanEndpoint('ftp://127.0.0.1/v1')).toBe(false);
        expect(isLoopbackOrLanEndpoint('https://localhost.example.org/v1')).toBe(false);
        expect(isLoopbackOrLanEndpoint('http://172.15.0.1:8000/v1')).toBe(false);
        expect(isLoopbackOrLanEndpoint('http://172.32.0.1:8000/v1')).toBe(false);
        expect(isLoopbackOrLanEndpoint('http://999.0.0.1:8000/v1')).toBe(false);
        expect(isLoopbackOrLanEndpoint('https://api.openai.com/v1')).toBe(false);

        expect(isLocalHybridReasoningModel('')).toBe(false);
        expect(isLocalHybridReasoningModel('qwen3:8b')).toBe(true);
        expect(isLocalHybridReasoningModel('qwen3.8:27b')).toBe(true);
        expect(isLocalHybridReasoningModel('mlx-community/Qwen3.5-4B-MLX-4bit')).toBe(true);
        expect(isLocalHybridReasoningModel('qwen/qwen4-35b-a3b')).toBe(true);
        expect(isLocalHybridReasoningModel('deepseek-r1:14b')).toBe(true);
        expect(isLocalHybridReasoningModel('deepseek-ai/DeepSeek-R1-Distill-Qwen-32B')).toBe(true);
        expect(isLocalHybridReasoningModel('qwq:32b')).toBe(true);
        expect(isLocalHybridReasoningModel('gpt-oss:20b')).toBe(true);
        expect(isLocalHybridReasoningModel('glm-4.5-air')).toBe(true);
        expect(isLocalHybridReasoningModel('custom-thinking-model')).toBe(true);
        expect(isLocalHybridReasoningModel('my-reasoner')).toBe(true);
        expect(isLocalHybridReasoningModel('qwen2.5:7b')).toBe(false);
        expect(isLocalHybridReasoningModel('llama3.2:8b')).toBe(false);
        expect(isLocalHybridReasoningModel('gemini-2.5-flash')).toBe(false);

        const cfg = makeSnapshot({
            custom: 'http://192.168.1.9:1234/v1',
            customOpenAIProviders: [{id: 'custom:lan', name: 'LAN', endpoint: 'http://10.1.2.3:8080/v1', models: ['qwen3:8b']}],
        });
        expect(isLocalOpenAIService(cfg, services.ollama)).toBe(true);
        expect(isLocalOpenAIService(cfg, services.rapidmlx)).toBe(true);
        expect(isLocalOpenAIService(cfg, services.custom)).toBe(true);
        expect(isLocalOpenAIService(cfg, 'custom:lan')).toBe(true);
        expect(isLocalOpenAIService(cfg, services.openai)).toBe(false);
        expect(isLocalOpenAIService(makeSnapshot({custom: 'https://remote.example.com/v1'}), services.custom)).toBe(false);
        expect(isLocalOpenAIService(makeSnapshot({custom: '', proxy: {}}), services.custom)).toBe(false);
        expect(isLocalOpenAIService(makeSnapshot({customOpenAIProviders: []}), 'custom:missing')).toBe(false);
    });

    it('Ollama 注入 think:false 与 keep_alive:15m，RapidMLX 与本地 OpenAI 注入 reasoning_effort:none 和 chat_template_kwargs，且尊重 customBody 与 true/on', () => {
        // Ollama off -> think: false; true/on untouched
        expect(applyModelThinkingPreference({model: 'qwen3:8b'}, {
            protocol: 'openai-chat', service: services.ollama, model: 'qwen3:8b', preference: false,
        })).toEqual({effect: 'toggle', payload: {model: 'qwen3:8b', think: false}});
        expect(applyModelThinkingPreference({model: 'qwen3:8b'}, {
            protocol: 'openai-chat', service: services.ollama, model: 'qwen3:8b', preference: 'off',
        })).toEqual({effect: 'toggle', payload: {model: 'qwen3:8b', think: false}});
        expect(applyModelThinkingPreference({model: 'qwen3:8b'}, {
            protocol: 'openai-chat', service: services.ollama, model: 'qwen3:8b', preference: true,
        })).toEqual({effect: 'unsupported', payload: {model: 'qwen3:8b'}});
        expect(applyModelThinkingPreference({model: 'qwen3:8b'}, {
            protocol: 'openai-chat', service: services.ollama, model: 'qwen3:8b', preference: 'on',
        })).toEqual({effect: 'unsupported', payload: {model: 'qwen3:8b'}});

        // RapidMLX & local custom OpenAI off -> reasoning_effort: 'none' + chat_template_kwargs
        expect(applyModelThinkingPreference({model: 'qwen3.5-4b'}, {
            protocol: 'openai-chat', service: services.rapidmlx, model: 'qwen3.5-4b', preference: false,
        })).toEqual({
            effect: 'toggle',
            payload: {model: 'qwen3.5-4b', reasoning_effort: 'none', chat_template_kwargs: {enable_thinking: false}},
        });
        expect(applyModelThinkingPreference({model: 'deepseek-r1-14b'}, {
            protocol: 'openai-chat', service: 'custom:local', model: 'deepseek-r1-14b', preference: 'off', localEndpoint: true,
        })).toEqual({
            effect: 'toggle',
            payload: {model: 'deepseek-r1-14b', reasoning_effort: 'none', chat_template_kwargs: {enable_thinking: false}},
        });
        // Remote custom OpenAI with localEndpoint=false stays untouched for boolean false
        expect(applyModelThinkingPreference({model: 'deepseek-r1-14b'}, {
            protocol: 'openai-chat', service: 'custom:remote', model: 'deepseek-r1-14b', preference: false, localEndpoint: false,
        })).toEqual({effect: 'unsupported', payload: {model: 'deepseek-r1-14b'}});

        // templates.ts: Ollama keep_alive default + customBody precedence
        const ollamaPayload = buildOpenAIChatPayload({
            current: makeSnapshot({service: services.ollama, model: {...new Config().model, [services.ollama]: 'qwen3:8b'}}),
            serviceOverride: services.ollama,
            origin: 'Hello',
        });
        expect(ollamaPayload).toMatchObject({model: 'qwen3:8b', keep_alive: '15m', think: false});

        const ollamaCustomKeepAlive = buildOpenAIChatPayload({
            current: makeSnapshot({
                service: services.ollama,
                model: {...new Config().model, [services.ollama]: 'qwen3:8b'},
                customBody: {[services.ollama]: JSON.stringify({keep_alive: '0', think: true})},
            }),
            serviceOverride: services.ollama,
            origin: 'Hello',
        });
        expect(ollamaCustomKeepAlive).toMatchObject({keep_alive: '0', think: true});

        const customBodyTempOnly = buildOpenAIChatPayload({
            current: makeSnapshot({
                service: services.ollama,
                model: {...new Config().model, [services.ollama]: 'qwen3:8b'},
                customBody: {[services.ollama]: JSON.stringify({temperature: 0.2})},
            }),
            serviceOverride: services.ollama,
            origin: 'Hello',
        });
        expect(customBodyTempOnly).toMatchObject({keep_alive: '15m', think: false, temperature: 0.2});

        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const invalidCustomBody = buildOpenAIChatPayload({
            current: makeSnapshot({
                service: services.ollama,
                model: {...new Config().model, [services.ollama]: 'qwen3:8b'},
                customBody: {[services.ollama]: '{not-json'},
            }),
            serviceOverride: services.ollama,
            origin: 'Hello',
        });
        expect(invalidCustomBody).toMatchObject({keep_alive: '15m', think: false});
        warnSpy.mockRestore();
    });
});

describe('提示词静态批次指令置于动态上下文之前（KV 前缀缓存友好）', () => {
    it('dynamicRules 排在 dynamicContext 与 glossaryBlock 之前', () => {
        const blocks = buildOrderedPromptBlocks({
            staticRules: ['Static rule'],
            pageContext: '<webpage_context>\nPage summary\n</webpage_context>',
            dynamicRules: ['Preserve markers'],
            dynamicContext: '<webpage_context>\n<discourse_evidence>\nBatch A\n</discourse_evidence>\n</webpage_context>',
            glossaryBlock: '<fluentread_glossary>[]</fluentread_glossary>',
            userTask: 'Translate this',
        });
        expect(blocks.map(block => block.text)).toEqual([
            'Static rule',
            '<webpage_context>\nPage summary\n</webpage_context>',
            'Preserve markers',
            '<webpage_context>\n<discourse_evidence>\nBatch A\n</discourse_evidence>\n</webpage_context>',
            '<fluentread_glossary>[]</fluentread_glossary>',
            'Translate this',
        ]);
    });
});

describe('providerTransport 本地 LLM 并发闸门与端侧批次逐项恢复', () => {
    it('本地 LLM 默认豁免全局云端 RPS/RPM 并限制每服务并发 4（支持等待取消、期限超限与显式限流覆盖）', async () => {
        let active = 0;
        let peak = 0;
        const gates: Array<ReturnType<typeof deferred<string>>> = [];
        const cfg = Object.assign(new Config(), {
            service: services.ollama,
            model: {...new Config().model, [services.ollama]: 'qwen3:8b'},
            token: {},
            maxConcurrentTranslations: 10,
            translationRequestsPerSecond: 1,
            translationRequestsPerMinute: 1,
            enableAIContext: false,
            useCache: false,
        });
        const scheduler = createTranslationRequestScheduler(() => cfg);
        setRuntimeFetch(async () => {
            active += 1;
            peak = Math.max(peak, active);
            const gate = deferred<string>();
            gates.push(gate);
            const text = await gate.promise;
            active -= 1;
            return new Response(JSON.stringify({choices: [{message: {content: text}}]}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            });
        });

        const broker = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => cfg,
            requestScheduler: scheduler,
            serviceTypes: {
                machine: new Set<string>(),
                isAI: (s: string) => s === services.ollama,
                isAiSdk: (s: string) => s === services.ollama,
                isUseAIContext: () => true,
            },
            providers: {
                [services.ollama]: (message: Parameters<typeof translateOpenAICompatible>[0]) =>
                    translateOpenAICompatible(message, standaloneOpenAIExecution),
            },
            resolveConfiguredModel: (m: string | undefined, c: string | undefined) => m || c || '',
            getTranslationLanguages: ({sourceLanguage, targetLanguage}: {sourceLanguage?: string; targetLanguage?: string}) => ({
                sourceLanguage: sourceLanguage || 'auto',
                targetLanguage: targetLanguage || 'zh-Hans',
            }),
            getMissingCredentialMessage: () => null,
            endpointResolver: {
                aiSdkTransportProfile: 'vercel-ai-sdk-openai-compatible-v1',
                resolveOpenAICompatibleEndpoint: () => ({endpoint: 'http://127.0.0.1:11434/v1/chat/completions', baseURL: 'http://127.0.0.1:11434/v1'}),
            },
            buildTranslationCacheKey: (id: unknown) => JSON.stringify(id),
            cacheStore: {get: async () => null, set: async () => undefined, delete: async () => undefined, clear: async () => undefined},
            promptBuilder: {buildPageSummaryPrompt: (s: string) => s, buildPageSummarySystemPrompt: () => 'sum'},
        } as never);

        const jobs = Array.from({length: 6}, (_, index) =>
            broker.translateWithCache({origin: `p${index}`, serviceOverride: services.ollama, requestTimeoutMs: 10_000}));
        await vi.waitFor(() => expect(gates).toHaveLength(4));
        expect(peak).toBe(4);
        gates.forEach((gate, i) => gate.resolve(`t${i}`));
        await vi.waitFor(() => expect(gates).toHaveLength(6));
        gates.slice(4).forEach((gate, i) => gate.resolve(`t${i + 4}`));
        const results = await Promise.all(jobs);
        expect(results).toEqual(['t0', 't1', 't2', 't3', 't4', 't5']);

        // 覆盖本地并发闸门的等待取消与等待期限超时分支。
        const blockGates: Array<ReturnType<typeof deferred<string>>> = [];
        setRuntimeFetch(async () => {
            const gate = deferred<string>();
            blockGates.push(gate);
            const text = await gate.promise;
            return new Response(JSON.stringify({choices: [{message: {content: text}}]}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            });
        });
        const blockers = Array.from({length: 4}, (_, index) =>
            broker.translateWithCache({origin: `blk-${index}`, serviceOverride: services.ollama, requestTimeoutMs: 10_000}));
        await vi.waitFor(() => expect(blockGates).toHaveLength(4));

        // 排队中取消
        const cancelCtrl = new AbortController();
        const queuedCancel = broker.translateWithCache(attachTranslationRequestControl(
            {origin: 'queued-cancel', serviceOverride: services.ollama, requestTimeoutMs: 10_000},
            {signal: cancelCtrl.signal, ownershipKey: 'k-cancel'},
        ));
        await Promise.resolve();
        cancelCtrl.abort();
        await expect(queuedCancel).rejects.toMatchObject({name: 'AbortError'});

        // 排队中 deadline 超时（broker 或 transport 任一超时守卫先触发均应返回超时错误）
        const queuedTimeout = broker.translateWithCache(
            {origin: 'queued-timeout', serviceOverride: services.ollama, requestTimeoutMs: 15},
        );
        const timeoutErr = await queuedTimeout.then(
            () => undefined,
            (error: unknown) => error as {name?: string; kind?: string},
        );
        expect(timeoutErr?.name === 'TranslationProviderDeadlineError' || timeoutErr?.kind === 'timeout').toBe(true);

        blockGates.forEach((gate, i) => gate.resolve(`done-${i}`));
        await Promise.all(blockers);

        // 显式配置 serviceRequestLimits 时直接走真实调度器而非本地默认闸门。
        cfg.serviceRequestLimits = {
            [services.ollama]: {
                enabled: true,
                limits: {maxConcurrentTranslations: 2, translationRequestsPerSecond: 0, translationRequestsPerMinute: 0},
            },
        };
        setRuntimeFetch(async () => new Response(JSON.stringify({choices: [{message: {content: 'limited'}}]}), {
            status: 200,
            headers: {'content-type': 'application/json'},
        }));
        await expect(broker.translateWithCache({origin: 'explicit-limit', serviceOverride: services.ollama, requestTimeoutMs: 5_000}))
            .resolves.toBe('limited');

        // 直接覆盖 createLocalConcurrencyGate 的 pre-aborted、已过期 deadline 与排队 timer 过期分支。
        const gate = createLocalConcurrencyGate(() => 100, 1);
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(gate.run(async () => 'x', {signal: preAborted.signal})).rejects.toMatchObject({name: 'AbortError'});
        await expect(gate.run(async () => 'x', {deadlineAt: 50})).rejects.toBeInstanceOf(TranslationRequestSchedulerDeadlineError);
        const hold = deferred<void>();
        const holder = gate.run(async (lease) => {
            lease.holdUntil(Promise.reject(new Error('ignored hold error')));
            await hold.promise;
            return 'held';
        }, {});
        await expect(gate.run(async () => 'late', {deadlineAt: 105})).rejects.toBeInstanceOf(TranslationRequestSchedulerDeadlineError);
        const noDeadlineWaiter = gate.run(async () => 'no-deadline', {});
        const abortWaiterCtrl = new AbortController();
        const abortedWaiter = gate.run(async () => 'aborted', {signal: abortWaiterCtrl.signal});
        abortWaiterCtrl.abort();
        await expect(abortedWaiter).rejects.toMatchObject({name: 'AbortError'});
        hold.resolve();
        await expect(holder).resolves.toBe('held');
        await expect(noDeadlineWaiter).resolves.toBe('no-deadline');
    });

    it('端侧批次单条失败时逐项恢复保留其余有效译文，全败与致命错误直接抛出', async () => {
        expect(supportsOnDeviceTranslationBatch(services.localTranslation)).toBe(true);
        expect(supportsOnDeviceTranslationBatch(services.chromeTranslator)).toBe(true);
        expect(supportsOnDeviceTranslationBatch(services.openai)).toBe(false);

        const cfg = Object.assign(new Config(), {
            service: services.localTranslation,
            model: {...new Config().model, [services.localTranslation]: 'opus-mt-en-zh'},
            enableAIContext: false,
            useCache: false,
        });
        const provider = vi.fn(async (message: {origin: string | string[]}) => {
            if (Array.isArray(message.origin)) throw new Error('batch item failed');
            if (message.origin === 'bad') throw new Error('repetition error');
            return `译:${message.origin}`;
        });
        const broker = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => cfg,
            serviceTypes: {
                machine: new Set<string>([services.localTranslation]),
                isAI: () => false,
                isAiSdk: () => false,
                isUseAIContext: () => false,
            },
            providers: {[services.localTranslation]: provider},
            resolveConfiguredModel: (m: string | undefined, c: string | undefined) => m || c || '',
            getTranslationLanguages: ({sourceLanguage, targetLanguage}: {sourceLanguage?: string; targetLanguage?: string}) => ({
                sourceLanguage: sourceLanguage || 'auto',
                targetLanguage: targetLanguage || 'zh-Hans',
            }),
            getMissingCredentialMessage: () => null,
            endpointResolver: {aiSdkTransportProfile: '', resolveOpenAICompatibleEndpoint: () => ({endpoint: '', baseURL: ''})},
            buildTranslationCacheKey: (id: unknown) => JSON.stringify(id),
            cacheStore: {get: async () => null, set: async () => undefined, delete: async () => undefined, clear: async () => undefined},
            promptBuilder: {buildPageSummaryPrompt: (s: string) => s, buildPageSummarySystemPrompt: () => 'sum'},
        } as never);

        await expect(broker.translateWithCache({
            origin: ['good1', 'bad', 'good2'],
            serviceOverride: services.localTranslation,
        })).resolves.toEqual(['译:good1', 'bad', '译:good2']);

        // 致命错误直接抛出，不逐项重试。
        provider.mockClear();
        provider.mockRejectedValueOnce(Object.assign(new Error('not downloaded'), {
            localTranslationErrorKey: 'settings.localTranslation.error.notDownloaded',
        }));
        await expect(broker.translateWithCache({
            origin: ['a', 'b'],
            serviceOverride: services.localTranslation,
        })).rejects.toThrow('not downloaded');
        expect(provider).toHaveBeenCalledTimes(1);

        // 逐项恢复时遇到致命错误立即抛出。
        provider.mockClear();
        provider.mockImplementation(async (message: {origin: string | string[]}) => {
            if (Array.isArray(message.origin)) throw new Error('batch failed');
            throw Object.assign(new Error('model removed'), {
                localTranslationErrorKey: 'settings.localTranslation.error.removed',
            });
        });
        await expect(broker.translateWithCache({
            origin: ['a', 'b'],
            serviceOverride: services.localTranslation,
        })).rejects.toThrow('model removed');

        // 全部单项都失败（非致命）时抛出第一个单项错误。
        provider.mockClear();
        provider.mockImplementation(async (message: {origin: string | string[]}) => {
            if (Array.isArray(message.origin)) throw new Error('batch failed');
            throw new Error('item error');
        });
        await expect(broker.translateWithCache({
            origin: ['a', 'b'],
            serviceOverride: services.localTranslation,
        })).rejects.toThrow('item error');

        // 覆盖非对象错误、DeadlineError、failedSlotObserver（Error 与非 Error 字符串）与致命 code 分支。
        provider.mockClear();
        provider.mockRejectedValueOnce(Object.assign(new Error('unavailable'), {
            code: 'browser-translation-unavailable',
        }));
        await expect(broker.translateWithCache({
            origin: ['u1', 'u2'],
            serviceOverride: services.localTranslation,
        })).rejects.toThrow('unavailable');
        expect(provider).toHaveBeenCalledTimes(1);

        provider.mockClear();
        provider.mockRejectedValueOnce(new TranslationProviderDeadlineError());
        await expect(broker.translateWithCache({
            origin: ['d1', 'd2'],
            serviceOverride: services.localTranslation,
        })).rejects.toBeInstanceOf(TranslationProviderDeadlineError);

        const observed: Array<{index: number; error: string}> = [];
        provider.mockClear();
        provider.mockImplementation(async (message: {origin: string | string[]}) => {
            if (Array.isArray(message.origin)) throw 'plain string batch error';
            if (message.origin === 'bad-str') throw 'plain string item error';
            if (message.origin === 'bad-err') throw new Error('typed item error');
            return `译:${message.origin}`;
        });
        await expect(broker.translateWithCache(attachTranslationBatchFailedSlotObserver({
            origin: ['ok-str', 'bad-str', 'bad-err'],
            serviceOverride: services.localTranslation,
        }, slot => observed.push(slot)))).resolves.toEqual(['译:ok-str', 'bad-str', 'bad-err']);
        expect(observed).toEqual([
            {index: 1, error: 'plain string item error'},
            {index: 2, error: 'typed item error'},
        ]);

        // AbortError 视为致命错误，不继续逐项重发。
        provider.mockClear();
        provider.mockRejectedValueOnce(Object.assign(new Error('aborted'), {name: 'AbortError'}));
        await expect(broker.translateWithCache({
            origin: ['x1', 'x2'],
            serviceOverride: services.localTranslation,
        })).rejects.toMatchObject({name: 'AbortError'});
        expect(provider).toHaveBeenCalledTimes(1);

        // 单项恢复途中 abortSignal 触发立即终止，不再继续后续槽。
        const midAbort = new AbortController();
        provider.mockClear();
        provider.mockImplementation(async (message: {origin: string | string[]}) => {
            if (Array.isArray(message.origin)) throw new Error('batch failed');
            midAbort.abort();
            throw new Error('item interrupted');
        });
        await expect(broker.translateWithCache(attachTranslationRequestControl({
            origin: ['m1', 'm2'],
            serviceOverride: services.localTranslation,
        }, {signal: midAbort.signal, ownershipKey: 'mid-abort'}))).rejects.toMatchObject({name: 'AbortError'});
        expect(provider).toHaveBeenCalledTimes(2);
    });

    it('document-translation runtime 为 localTranslation/chromeTranslator 启用批处理 profile', async () => {
        expect(resolveDocumentBatchProfile(services.localTranslation, undefined, 8)).toEqual({items: 32, characters: 10_000, concurrency: 1});
        expect(resolveDocumentBatchProfile(services.chromeTranslator, undefined, 8)).toEqual({items: 32, characters: 16_000, concurrency: 2});
        expect(resolveDocumentBatchProfile(services.chromeTranslator, undefined, 1)).toEqual({items: 32, characters: 16_000, concurrency: 1});
        const translateTextBatch = vi.fn(async (sources: string[]) => sources.map(s => `译:${s}`));
        const translator = createDocumentSegmentTranslator({
            waitUntilReady: () => undefined,
            getDefaultService: () => services.localTranslation,
            supportsBatch: (service) => supportsOnDeviceTranslationBatch(service),
            getBatchProfile: (service) => resolveDocumentBatchProfile(service, undefined, 4),
            translateText: vi.fn(),
            translateTextBatch,
        });
        const out = await translator([
            {id: 0, source: 'First', role: 'paragraph'},
            {id: 1, source: 'Second', role: 'paragraph'},
        ], {fileName: 'a.txt'});
        expect(out).toEqual(['译:First', '译:Second']);
        expect(translateTextBatch).toHaveBeenCalledTimes(1);
    });

    it('full-page batchQueue 为 chromeTranslator/localTranslation 启用合批并自动检测 runtime.connect 流式端口', async () => {
        vi.stubGlobal('document', {title: 'Test', URL: 'https://example.com', location: {href: 'https://example.com'}});
        const makePageSnapshot = (service: string): FullPageTranslationConfigSnapshot => ({
            service,
            model: 'default',
            thinking: false,
            sourceLanguage: 'auto',
            targetLanguage: 'zh-Hans',
            useCache: true,
            enableAIContext: false,
            enableAIMultiSegment: true,
            enableNativeBatch: false,
            displayMode: 'bilingual',
            style: 1,
        });
        const chromeRuntime = (await import('webextension-polyfill')).default.runtime as unknown as {
            sendMessage: ReturnType<typeof vi.fn>;
            connect?: (info: {name: string}) => unknown;
        };
        const sentMessages: Array<Record<string, unknown>> = [];
        chromeRuntime.sendMessage.mockImplementation(async (message: Record<string, unknown>) => {
            sentMessages.push(message);
            if (Array.isArray(message.origin)) return message.origin.map(item => `译:${item}`);
            return `译:${String(message.origin)}`;
        });
        const session = {
            active: true,
            translationSlotCache: new Map(),
            allowNativeBatch: true,
            allowAIMultiSegment: true,
        };
        const chromeBatch = await Promise.all([
            enqueueTranslationBatchTask(['Hello world one.'], makePageSnapshot(services.chromeTranslator), undefined, undefined, session),
            enqueueTranslationBatchTask(['Hello world two.'], makePageSnapshot(services.chromeTranslator), undefined, undefined, session),
        ]);
        expect(chromeBatch).toEqual([['译:Hello world one.'], ['译:Hello world two.']]);
        expect(sentMessages.at(-1)).toMatchObject({
            origin: ['Hello world one.', 'Hello world two.'],
            serviceOverride: services.chromeTranslator,
        });

        // chrome.runtime.connect 存在时自动启用 aiProgressiveStreaming（无显式覆盖），并走 translateTextBatch 兜底。
        vi.stubGlobal('chrome', {runtime: {connect: undefined}});
        const aiSnap = makePageSnapshot(services.openai);
        const aiSession = {
            active: true,
            translationSlotCache: new Map(),
            allowNativeBatch: true,
            allowAIMultiSegment: true,
        };
        const aiRes1 = await enqueueTranslationBatchTask(['One sentence.'], aiSnap, undefined, undefined, aiSession);
        expect(aiRes1).toEqual(['译:One sentence.']);
        let portListener: ((event: unknown) => void) | undefined;
        chromeRuntime.connect = () => ({
            postMessage: (raw: {type: string; requestId: string; message?: {origin: string[]}}) => {
                if (raw.type === 'translate' && raw.message) {
                    queueMicrotask(() => portListener?.({
                        type: 'done',
                        requestId: raw.requestId,
                        result: raw.message!.origin.map(item => `译:${item}`),
                    }));
                }
            },
            onMessage: {addListener: (fn: (event: unknown) => void) => { portListener = fn; }},
            onDisconnect: {addListener: () => undefined},
        });
        vi.stubGlobal('chrome', {runtime: {connect: chromeRuntime.connect}});
        await expect(Promise.all([
            enqueueTranslationBatchTask(['Two sentence.'], aiSnap, undefined, undefined, session),
            enqueueTranslationBatchTask(['Three sentence.'], aiSnap, undefined, undefined, session),
        ])).resolves.toEqual([['译:Two sentence.'], ['译:Three sentence.']]);
        delete chromeRuntime.connect;
        vi.stubGlobal('chrome', undefined);

        // slotExecution: 保留整段 sourceLanguageDetectionText 兼容短标题，并透传 skipLanguageDetection。
        sentMessages.length = 0;
        const translatedSlots = await translateSlotsIndividually(
            ['This comprehensive article explains modern browser architecture in detail.', 'Read more'],
            makePageSnapshot(services.localTranslation),
            undefined,
            undefined,
            'Title',
            undefined,
            true,
        );
        expect(translatedSlots).toEqual(['译:This comprehensive article explains modern browser architecture in detail.', '译:Read more']);
        const readMoreMsg = sentMessages.find(msg => msg.origin === 'Read more')!;
        expect(readMoreMsg.sourceLanguage).toBe('auto');
        expect(readMoreMsg.sourceLanguageDetectionText).toBe(
            'This comprehensive article explains modern browser architecture in detail.\nRead more',
        );

        // localTranslation 跨候选 batchQueue 亦启用合批并应用 10,000 字符上限。
        const localBatch = await Promise.all([
            enqueueTranslationBatchTask(['Local paragraph one.'], makePageSnapshot(services.localTranslation), undefined, undefined, session),
            enqueueTranslationBatchTask(['Local paragraph two.'], makePageSnapshot(services.localTranslation), undefined, undefined, session),
        ]);
        expect(localBatch).toEqual([['译:Local paragraph one.'], ['译:Local paragraph two.']]);

        // batchQueue: 单任务输出超长不熔断直接逐槽回退；多任务结构异常触发 AI 熔断；已熔断键直接走逐槽。
        const circuitSession = {
            active: true,
            translationSlotCache: new Map(),
            allowNativeBatch: true,
            allowAIMultiSegment: true,
        };
        const aiSnapCircuit = makePageSnapshot(services.openai);
        // 命中 391:0（单任务输出超长不熔断）、489:1（多任务普通不可重试错误）与 365:0（同队列已入队任务在熔断后跳过批次）。
        chromeRuntime.sendMessage.mockImplementationOnce(async () => {
            throw Object.assign(new TranslationRequestError({
                marker: TRANSLATION_ERROR_MARKER,
                message: 'length limit',
                kind: 'response',
                code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
                retryable: false,
            }), {outputLengthExceeded: true});
        }).mockImplementation(async (message: Record<string, unknown>) => {
            if (Array.isArray(message.origin)) return message.origin.map(item => `译:${item}`);
            return `译:${String(message.origin)}`;
        });
        await expect(enqueueTranslationBatchTask(['Single A', 'Single B'], aiSnapCircuit, undefined, undefined, circuitSession))
            .resolves.toEqual(['译:Single A', '译:Single B']);

        // 391:0 单任务 AI_MULTI_SEGMENT_RESPONSE_INVALID（无 outputLengthExceeded）触发熔断并逐槽回退。
        const singleCircuitSession = {
            active: true,
            translationSlotCache: new Map(),
            allowNativeBatch: true,
            allowAIMultiSegment: true,
        };
        chromeRuntime.sendMessage.mockImplementationOnce(async () => {
            throw new TranslationRequestError({
                marker: TRANSLATION_ERROR_MARKER,
                message: 'invalid slot',
                kind: 'response',
                code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
                retryable: false,
            });
        }).mockImplementation(async (message: Record<string, unknown>) => {
            if (Array.isArray(message.origin)) return message.origin.map(item => `译:${item}`);
            return `译:${String(message.origin)}`;
        });
        await expect(enqueueTranslationBatchTask(['Bad S1', 'Bad S2'], aiSnapCircuit, undefined, undefined, singleCircuitSession))
            .resolves.toEqual(['译:Bad S1', '译:Bad S2']);

        // 365:0 同队列两批：第一批失败后立即熔断，已排队的第二批在 executeTranslationBatch 入口命中 disabledAIKeys。
        const nativeTestSnap = makePageSnapshot(services.google);
        await expect(enqueueTranslationBatchTask(['Native check'], nativeTestSnap, undefined, undefined, singleCircuitSession))
            .resolves.toEqual(['译:Native check']);

        // 365:0 task1 发出后，task2 在 t=35ms 入队（尚未冲刷），task1 在 t=40ms 触发熔断，t=67ms 冲刷 task2 时命中 executeTranslationBatch:365。
        const bpSession = {
            active: true,
            translationSlotCache: new Map(),
            allowNativeBatch: true,
            allowAIMultiSegment: true,
        };
        const bpSnap = {...aiSnapCircuit, aiMultiSegmentMaxSegments: 2, aiMultiSegmentMaxCharacters: 500};
        const inflightBad = deferred<unknown>();
        let startedBad = false;
        const badStarted = deferred<void>();
        chromeRuntime.sendMessage.mockImplementation(async (message: Record<string, unknown>) => {
            if (!startedBad && Array.isArray(message.origin)) {
                startedBad = true;
                badStarted.resolve();
                return inflightBad.promise;
            }
            if (Array.isArray(message.origin)) return message.origin.map(item => `译:${item}`);
            return `译:${String(message.origin)}`;
        });
        const bpFirst = enqueueTranslationBatchTask(['BP first'], bpSnap, undefined, undefined, bpSession);
        const bpSecond = enqueueTranslationBatchTask(['BP second'], bpSnap, undefined, undefined, bpSession);
        await badStarted.promise;
        const bpLater = enqueueTranslationBatchTask(['BP later'], bpSnap, undefined, undefined, bpSession);
        inflightBad.reject(new TranslationRequestError({
            marker: TRANSLATION_ERROR_MARKER,
            message: 'bad batch',
            kind: 'response',
            code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
            retryable: false,
        }));
        await expect(Promise.all([bpFirst, bpSecond, bpLater])).resolves.toEqual([['译:BP first'], ['译:BP second'], ['译:BP later']]);

        // 489:1 普通不可重试错误直接 reject。
        chromeRuntime.sendMessage.mockImplementationOnce(async () => {
            throw new TranslationRequestError({
                marker: TRANSLATION_ERROR_MARKER,
                message: 'fatal server error',
                kind: 'provider',
                retryable: false,
            });
        });
        await expect(Promise.all([
            enqueueTranslationBatchTask(['Err A'], aiSnapCircuit, undefined, undefined, circuitSession),
            enqueueTranslationBatchTask(['Err B'], aiSnapCircuit, undefined, undefined, circuitSession),
        ])).rejects.toThrow('fatal server error');

        // 365:0 同批队列中前一批触发熔断后，已排队的后一批直接降级逐槽。
        const snapMax1 = {...aiSnapCircuit, aiMultiSegmentMaxSegments: 2, aiMultiSegmentMaxCharacters: 12};
        const queueCircuitSession = {
            active: true,
            translationSlotCache: new Map(),
            allowNativeBatch: true,
            allowAIMultiSegment: true,
        };
        let batchCalls = 0;
        chromeRuntime.sendMessage.mockImplementation(async (message: Record<string, unknown>) => {
            if (Array.isArray(message.origin)) {
                batchCalls += 1;
                if (batchCalls === 1) {
                    throw new TranslationRequestError({
                        marker: TRANSLATION_ERROR_MARKER,
                        message: 'bad batch',
                        kind: 'response',
                        code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
                        retryable: false,
                    });
                }
                return message.origin.map(item => `译:${item}`);
            }
            return `译:${String(message.origin)}`;
        });
        await expect(Promise.all([
            enqueueTranslationBatchTask(['Multi A1'], snapMax1, undefined, undefined, queueCircuitSession),
            enqueueTranslationBatchTask(['Multi B1'], snapMax1, undefined, undefined, queueCircuitSession),
            enqueueTranslationBatchTask(['Multi C1'], snapMax1, undefined, undefined, queueCircuitSession),
            enqueueTranslationBatchTask(['Multi D1'], snapMax1, undefined, undefined, queueCircuitSession),
        ])).resolves.toEqual([['译:Multi A1'], ['译:Multi B1'], ['译:Multi C1'], ['译:Multi D1']]);

        // 仍触发单次 multi-task bad batch 并验证熔断键生效。
        chromeRuntime.sendMessage.mockImplementationOnce(async () => {
            throw new TranslationRequestError({
                marker: TRANSLATION_ERROR_MARKER,
                message: 'bad batch',
                kind: 'response',
                code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
                retryable: false,
            });
        }).mockImplementation(async (message: Record<string, unknown>) => {
            if (Array.isArray(message.origin)) return message.origin.map(item => `译:${item}`);
            return `译:${String(message.origin)}`;
        });
        await expect(Promise.all([
            enqueueTranslationBatchTask(['Multi A'], aiSnapCircuit, undefined, undefined, circuitSession),
            enqueueTranslationBatchTask(['Multi B'], aiSnapCircuit, undefined, undefined, circuitSession),
        ])).resolves.toEqual([['译:Multi A'], ['译:Multi B']]);
        await expect(enqueueTranslationBatchTask(['After circuit'], aiSnapCircuit, undefined, undefined, circuitSession))
            .resolves.toEqual(['译:After circuit']);

        // userscript 环境下自动禁用 aiProgressiveStreaming。
        vi.stubEnv('BROWSER', 'userscript');
        vi.stubGlobal('chrome', {runtime: {connect: () => ({postMessage() {}, onMessage: {addListener() {}}, onDisconnect: {addListener() {}}})}});
        const usSession = {
            active: true,
            translationSlotCache: new Map(),
            allowNativeBatch: true,
            allowAIMultiSegment: true,
        };
        await expect(Promise.all([
            enqueueTranslationBatchTask(['US A'], aiSnapCircuit, undefined, undefined, usSession),
            enqueueTranslationBatchTask(['US B'], aiSnapCircuit, undefined, undefined, usSession),
        ])).resolves.toEqual([['译:US A'], ['译:US B']]);
        vi.unstubAllEnvs();
        vi.stubGlobal('chrome', undefined);

        // slotExecution: 覆盖混排冲突语种、非批处理单槽/多槽与 skipLanguageDetection false/true 分支。
        const mixedSlots = await translateSlotsIndividually(
            ['This is a clear English sentence.', 'これは明確な日本語の文です。', 'OK'],
            makePageSnapshot(services.localTranslation),
            undefined,
            undefined,
            'Title',
            undefined,
            false,
        );
        expect(mixedSlots).toEqual(['译:This is a clear English sentence.', '译:これは明確な日本語の文です。', '译:OK']);
        await expect(translateTextSlotsDirectly(['Single openai'], makePageSnapshot(services.openai), undefined, undefined, undefined, undefined, 'Title', undefined, true))
            .resolves.toEqual(['译:Single openai']);
        await expect(translateTextSlotsDirectly(['Single openai default'], makePageSnapshot(services.openai)))
            .resolves.toEqual(['译:Single openai default']);
        await expect(translateTextSlotsDirectly(['Local batch default'], makePageSnapshot(services.localTranslation)))
            .resolves.toEqual(['译:Local batch default']);
        await expect(translateTextSlotsDirectly(['Youdao A', 'Youdao B'], makePageSnapshot(services.youdao), undefined, undefined, undefined, undefined, 'Title', undefined, true))
            .resolves.toEqual(['译:Youdao A', '译:Youdao B']);
        await expect(translateTextSlotsDirectly(['Google A', 'Google B'], makePageSnapshot(services.google), undefined, undefined, undefined, undefined, 'Title', undefined, true))
            .resolves.toEqual(['译:Google A', '译:Google B']);
        await expect(translateTextSlotsDirectly(['Free A', 'Free B'], makePageSnapshot(services.freeTranslation), undefined, undefined, undefined, undefined, 'Title', undefined, false))
            .resolves.toEqual(['译:Free A', '译:Free B']);

        // 视频字幕端侧服务使用 getTranslationTimeout（而非硬编码 20_000）。
        const prevVideoService = runtimeConfig.videoService;
        try {
            runtimeConfig.videoService = services.localTranslation;
            await expect(translateVideoText('Hello subtitle')).resolves.toBe('译:Hello subtitle');
            runtimeConfig.videoService = services.chromeTranslator;
            await expect(translateVideoText('Hello chrome subtitle')).resolves.toBe('译:Hello chrome subtitle');
        } finally {
            runtimeConfig.videoService = prevVideoService;
        }
    });
});

describe('openai-http loopback 重试退避与 openai-transport 动态正文读超时', () => {
    it('loopback 端点（127.0.0.1 / localhost / [::1]）使用 250ms -> 500ms 退避', async () => {
        vi.useFakeTimers();
        try {
            for (const host of ['127.0.0.1:11434', 'localhost:8012', '[::1]:8080']) {
                const timer = vi.spyOn(globalThis, 'setTimeout');
                let calls = 0;
                const promise = standaloneOpenAIExecution.run({
                    endpoint: {endpoint: `http://${host}/v1/chat/completions`, baseURL: `http://${host}/v1`},
                    requestBody: {model: 'qwen3:8b', messages: [{role: 'user', content: 'hi'}], stream: false},
                    signal: new AbortController().signal,
                    maxRetries: 2,
                    fetch: async () => {
                        calls += 1;
                        return new Response(JSON.stringify({error: {message: 'busy'}}), {status: 500});
                    },
                });
                const rejection = promise.catch(error => error);
                await vi.runAllTimersAsync();
                await rejection;
                expect(calls).toBe(3);
                expect(timer.mock.calls.map(args => Number(args[1] ?? 0))).toEqual([250, 500]);
                timer.mockRestore();
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it('openai-transport 非 SSE 正文读取等待遵循剩余 requestTimeoutMs 而非硬编码 30s', async () => {
        vi.useFakeTimers();
        try {
            const encoder = new TextEncoder();
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    setTimeout(() => {
                        controller.enqueue(encoder.encode(JSON.stringify({choices: [{message: {content: '大模型译文'}}]})));
                        controller.close();
                    }, 45_000);
                },
            });
            setRuntimeFetch(async () => new Response(body, {status: 200, headers: {'content-type': 'application/json'}}));
            const promise = translateOpenAICompatible(
                withProviderSnapshot(
                    {origin: 'Long prompt', requestTimeoutMs: 120_000},
                    Object.assign(new Config(), {
                        service: services.ollama,
                        model: {...new Config().model, [services.ollama]: 'qwen3.8:27b'},
                        token: {},
                        translationMaxRetries: 0,
                    }),
                ),
                standaloneOpenAIExecution,
            );
            await vi.advanceTimersByTimeAsync(45_000);
            await expect(promise).resolves.toBe('大模型译文');
            await vi.runAllTimersAsync();

            // 超大响应体（>4 MiB）触发非超时 response 错误分支。
            const oversizeBody = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
                    controller.close();
                },
            });
            setRuntimeFetch(async () => new Response(oversizeBody, {status: 200, headers: {'content-type': 'application/json'}}));
            await expect(translateOpenAICompatible(
                withProviderSnapshot(
                    {origin: 'Oversize', requestTimeoutMs: 60_000},
                    Object.assign(new Config(), {
                        service: services.ollama,
                        model: {...new Config().model, [services.ollama]: 'qwen3.8:27b'},
                        token: {},
                        translationMaxRetries: 0,
                    }),
                ),
                standaloneOpenAIExecution,
            )).rejects.toMatchObject({kind: 'response', retryable: false});
        } finally {
            vi.useRealTimers();
        }
    });
});
