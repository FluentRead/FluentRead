import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {createApiKeyCheckRevision} from '@/src/core/config/apiKeyCheckIdentity';
import {createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import {fetchProviderModelCatalog} from '@/src/providers/translation/modelCatalog';
import {createModelCatalogHandler, FETCH_PROVIDER_MODELS_MESSAGE_TYPE} from '@/src/app/background/handlers/modelCatalog';

const {runtimeFetchMock} = vi.hoisted(() => ({
    runtimeFetchMock: vi.fn(),
}));

vi.mock('@/src/platform/http/runtime', async () => {
    const actual = await vi.importActual<typeof import('@/src/platform/http/runtime')>('@/src/platform/http/runtime');
    return {
        ...actual,
        runtimeFetch: runtimeFetchMock,
    };
});

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {'Content-Type': 'application/json'},
    });
}

describe('fetchProviderModelCatalog', () => {
    beforeEach(() => {
        runtimeFetchMock.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('fetches paginated Google Gemini models, filters by generateContent, and ranks text models first', async () => {
        const config = new Config();
        config.apiKeys.gemini = ['gemini-secret-key'];
        config.token.gemini = 'gemini-secret-key';
        const snapshot = createTranslationProviderConfigSnapshot(config);

        runtimeFetchMock
            .mockResolvedValueOnce(jsonResponse({
                models: [
                    {name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent']},
                    {name: 'models/learnlm-2.0-flash', supportedGenerationMethods: ['generateContent']},
                    {name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent', 'countTokens']},
                    {name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent']},
                ],
                nextPageToken: 'page-2',
            }))
            .mockResolvedValueOnce(jsonResponse({
                models: [
                    {name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent']},
                    {name: 'models/gemini-4-carbon', supportedGenerationMethods: ['generateContent']},
                    {name: 'models/imagen-3.0-generate-002', supportedGenerationMethods: ['predict']},
                ],
            }));

        const result = await fetchProviderModelCatalog(services.gemini, {
            config: snapshot,
            keyIndex: 0,
            keyRevision: createApiKeyCheckRevision(snapshot, services.gemini),
        });

        expect(result.supported).toBe(true);
        expect(result.models).toEqual([
            'gemini-4-hydrogen',
            'gemini-4-neon',
            'gemini-4-carbon',
            'learnlm-2.0-flash',
        ]);
        expect(runtimeFetchMock).toHaveBeenCalledTimes(2);
        const [firstUrl, firstInit] = runtimeFetchMock.mock.calls[0];
        expect(firstUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
        expect((firstInit.headers as Headers).get('x-goog-api-key')).toBe('gemini-secret-key');
        expect(runtimeFetchMock.mock.calls[1][0]).toContain('pageToken=page-2');
    });

    it('derives Gemini catalog URLs from standard proxy URLs and skips unrecognized proxy formats', async () => {
        const config = new Config();
        config.token.gemini = 'proxy-key';
        config.proxy.gemini = 'https://gemini-proxy.example/v1beta/models/{model}:generateContent?key={key}';
        const snapshot = createTranslationProviderConfigSnapshot(config);

        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({
            models: [{name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent']}],
        }));

        const proxied = await fetchProviderModelCatalog(services.gemini, {config: snapshot});
        expect(proxied.supported).toBe(true);
        expect(proxied.models).toEqual(['gemini-4-neon']);
        const [url, init] = runtimeFetchMock.mock.calls[0];
        expect(url).toContain('https://gemini-proxy.example/v1beta/models?');
        expect(url).toContain('key=proxy-key');
        expect((init.headers as Headers).get('x-goog-api-key')).toBeNull();

        config.proxy.gemini = 'https://gemini-proxy.example/v1beta';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({models: [{name: 'models/gemini-4-hydrogen'}]}));
        const baseProxied = await fetchProviderModelCatalog(services.gemini, {config: createTranslationProviderConfigSnapshot(config)});
        expect(baseProxied.models).toEqual(['gemini-4-hydrogen']);
        // 与 gemini.ts 及 credentialBinding 对齐：不含 {key} 的代理绝不自动发送 x-goog-api-key
        expect((runtimeFetchMock.mock.calls[1][1].headers as Headers).get('x-goog-api-key')).toBeNull();

        config.proxy.gemini = 'https://gemini-proxy.example/custom-translate-endpoint';
        const unsupportedProxy = await fetchProviderModelCatalog(services.gemini, {config: createTranslationProviderConfigSnapshot(config)});
        expect(unsupportedProxy.supported).toBe(false);

        config.proxy.gemini = 'ftp://gemini-proxy.example/v1beta/models';
        expect((await fetchProviderModelCatalog(services.gemini, {config: createTranslationProviderConfigSnapshot(config)})).supported).toBe(false);

        config.proxy.gemini = 'not a url';
        expect((await fetchProviderModelCatalog(services.gemini, {config: createTranslationProviderConfigSnapshot(config)})).supported).toBe(false);
    });

    it('fetches paginated Anthropic Claude models and handles proxy paths', async () => {
        const config = new Config();
        config.token.claude = 'claude-key';
        const snapshot = createTranslationProviderConfigSnapshot(config);

        runtimeFetchMock
            .mockResolvedValueOnce(jsonResponse({
                data: [{id: 'claude-sonnet-5-5'}],
                has_more: true,
                last_id: 'claude-sonnet-5-5',
            }))
            .mockResolvedValueOnce(jsonResponse({
                data: [{id: 'claude-haiku-5-5'}],
                has_more: false,
            }));

        const result = await fetchProviderModelCatalog(services.claude, {config: snapshot});
        expect(result.supported).toBe(true);
        expect(result.models).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5']);
        const [url, init] = runtimeFetchMock.mock.calls[0];
        expect(url).toBe('https://api.anthropic.com/v1/models?limit=100');
        expect((init.headers as Headers).get('x-api-key')).toBe('claude-key');
        expect((init.headers as Headers).get('anthropic-version')).toBe('2023-06-01');
        expect(runtimeFetchMock.mock.calls[1][0]).toContain('after_id=claude-sonnet-5-5');

        config.proxy.claude = 'https://claude-proxy.example/v1';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{id: 'claude-opus-5-5'}]}));
        expect((await fetchProviderModelCatalog(services.claude, {config: createTranslationProviderConfigSnapshot(config)})).models).toEqual(['claude-opus-5-5']);

        config.proxy.claude = 'https://claude-proxy.example/custom-path';
        expect((await fetchProviderModelCatalog(services.claude, {config: createTranslationProviderConfigSnapshot(config)})).supported).toBe(false);
        config.proxy.claude = 'ftp://claude-proxy.example/v1/messages';
        expect((await fetchProviderModelCatalog(services.claude, {config: createTranslationProviderConfigSnapshot(config)})).supported).toBe(false);
        config.proxy.claude = 'not a url';
        expect((await fetchProviderModelCatalog(services.claude, {config: createTranslationProviderConfigSnapshot(config)})).supported).toBe(false);
    });

    it('fetches OpenAI, Azure, OpenRouter, Together array, DeepSeek, and custom OpenAI provider catalogs', async () => {
        const config = new Config();
        config.token.openai = 'sk-openai';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({
            data: [
                {id: 'text-embedding-3-large'},
                {id: 'gpt-6.1-sol'},
                {id: 'gpt-4o-realtime-preview'},
                {id: 'gpt-5.4-mini'},
            ],
        }));
        const openaiResult = await fetchProviderModelCatalog(services.openai, {config: createTranslationProviderConfigSnapshot(config)});
        expect(openaiResult.models).toEqual(['gpt-6.1-sol', 'gpt-5.4-mini']);
        expect(runtimeFetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/models');
        expect((runtimeFetchMock.mock.calls[0][1].headers as Headers).get('authorization')).toBe('Bearer sk-openai');

        config.token.openrouter = 'sk-or';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({
            data: [
                {id: 'google/gemini-4-neon', architecture: {output_modalities: ['text']}},
                {id: 'black-forest-labs/flux-pro', architecture: {modality: 'text->image'}},
                {id: 'openai/gpt-6-sol', architecture: {modality: 'text+image->text'}},
            ],
        }));
        const orResult = await fetchProviderModelCatalog(services.openrouter, {config: createTranslationProviderConfigSnapshot(config)});
        expect(orResult.models).toEqual(['google/gemini-4-neon', 'openai/gpt-6-sol']);
        expect((runtimeFetchMock.mock.calls[1][1].headers as Headers).get('x-title')).toBe('FluentRead');

        config.token.togetherai = 'sk-together';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse([
            {id: 'Qwen/Qwen3.8-27B', type: 'chat'},
            {id: 'BAAI/bge-large', type: 'embedding'},
        ]));
        expect((await fetchProviderModelCatalog(services.togetherai, {config: createTranslationProviderConfigSnapshot(config)})).models).toEqual(['Qwen/Qwen3.8-27B']);

        config.token.deepseek = 'sk-ds';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{id: 'deepseek-v4-flash'}]}));
        expect((await fetchProviderModelCatalog(services.deepseek, {config: createTranslationProviderConfigSnapshot(config)})).models).toEqual(['deepseek-v4-flash']);
        expect(runtimeFetchMock.mock.calls[3][0]).toBe('https://api.deepseek.com/models');

        config.azureOpenaiEndpoint = 'https://my-res.services.ai.azure.com/openai/v1/?api-version=2025-01-01';
        config.token.azureOpenai = 'az-key';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{id: 'gpt-6-luna'}]}));
        expect((await fetchProviderModelCatalog(services.azureOpenai, {config: createTranslationProviderConfigSnapshot(config)})).models).toEqual(['gpt-6-luna']);
        expect(runtimeFetchMock.mock.calls[4][0]).toContain('/openai/v1/models?api-version=2025-01-01');
        expect((runtimeFetchMock.mock.calls[4][1].headers as Headers).get('api-key')).toBe('az-key');
        expect((runtimeFetchMock.mock.calls[4][1].headers as Headers).has('authorization')).toBe(false);

        config.customOpenAIProviders = [{
            id: 'custom:gw',
            name: 'Gateway',
            endpoint: 'https://gw.example/v1/chat/completions',
            models: ['existing'],
        }];
        config.token['custom:gw'] = 'gw-key';
        config.customHeaders['custom:gw'] = '{"X-Custom-Tenant":"team-a"}';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{name: 'models/custom-text-model'}]}));
        const customRes = await fetchProviderModelCatalog('custom:gw', {config: createTranslationProviderConfigSnapshot(config)});
        expect(customRes.models).toEqual(['custom-text-model']);
        expect((runtimeFetchMock.mock.calls[5][1].headers as Headers).get('x-custom-tenant')).toBe('team-a');

        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{id: 'mlx-community/Qwen3.5-4B-MLX-4bit'}]}));
        const rapidMlxRes = await fetchProviderModelCatalog(services.rapidmlx, {config: createTranslationProviderConfigSnapshot(config)});
        expect(rapidMlxRes.supported).toBe(true);
        expect(rapidMlxRes.models).toEqual(['mlx-community/Qwen3.5-4B-MLX-4bit']);
        expect(runtimeFetchMock.mock.calls[6][0]).toBe('http://127.0.0.1:8000/v1/models');
        expect((runtimeFetchMock.mock.calls[6][1].headers as Headers).get('authorization')).toBeNull();

        config.proxy[services.rapidmlx] = 'http://127.0.0.1:8012/v1/chat/completions';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{id: 'mlx-community/Qwen3.5-9B-MLX-4bit'}]}));
        expect((await fetchProviderModelCatalog(services.rapidmlx, {config: createTranslationProviderConfigSnapshot(config)})).models)
            .toEqual(['mlx-community/Qwen3.5-9B-MLX-4bit']);
        expect(runtimeFetchMock.mock.calls[7][0]).toBe('http://127.0.0.1:8012/v1/models');

        // Non-standard exact endpoint returns supported: false cleanly.
        config.customOpenAIProviders = [{
            id: 'custom:nonstandard',
            name: 'Weird',
            endpoint: 'https://gw.example/translate-only',
            models: ['m1'],
        }];
        expect((await fetchProviderModelCatalog('custom:nonstandard', {config: createTranslationProviderConfigSnapshot(config)})).supported).toBe(false);
    });

    it('gracefully returns unsupported on 404/405/501 and unsupported services, and surfaces auth/timeout/abort/validation errors', async () => {
        const config = new Config();
        config.token.openai = 'sk-test';
        const snapshot = createTranslationProviderConfigSnapshot(config);

        expect((await fetchProviderModelCatalog(services.perplexity, {config: snapshot})).supported).toBe(false);
        expect((await fetchProviderModelCatalog(services.microsoft, {config: snapshot})).supported).toBe(false);

        for (const status of [404, 405, 501]) {
            runtimeFetchMock.mockResolvedValueOnce(new Response('Not Found', {status}));
            const res = await fetchProviderModelCatalog(services.openai, {config: snapshot});
            expect(res.supported).toBe(false);
            expect(res.models).toEqual([]);
        }

        runtimeFetchMock.mockResolvedValueOnce(new Response('Unauthorized', {status: 401}));
        await expect(fetchProviderModelCatalog(services.openai, {config: snapshot})).rejects.toThrow();

        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({unexpected: true}));
        await expect(fetchProviderModelCatalog(services.openai, {config: snapshot})).rejects.toThrow('模型目录返回格式异常');

        runtimeFetchMock.mockResolvedValueOnce(jsonResponse(['not-an-object']));
        await expect(fetchProviderModelCatalog(services.gemini, {config: snapshot})).rejects.toThrow('Gemini 模型目录返回格式异常');

        runtimeFetchMock.mockResolvedValueOnce(jsonResponse(['not-an-object']));
        await expect(fetchProviderModelCatalog(services.claude, {config: snapshot})).rejects.toThrow('Claude 模型目录返回格式异常');

        // Ignores non-object / empty entries, supports OpenAI supportedGenerationMethods, and handles invalid endpoints & missing key rows.
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({models: [null, {}, {name: 'models/gemini-4-hydrogen'}]}));
        expect((await fetchProviderModelCatalog(services.gemini, {config: snapshot})).models).toEqual(['gemini-4-hydrogen']);

        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [null, {}, {id: 'claude-haiku-5-5'}]}));
        expect((await fetchProviderModelCatalog(services.claude, {config: snapshot})).models).toEqual(['claude-haiku-5-5']);

        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({
            data: [
                null,
                {},
                {id: 'models/gemini-compat', supportedGenerationMethods: ['generateContent'], architecture: {output_modalities: []}},
                {id: 'models/embed-compat', supportedGenerationMethods: ['embedContent'], architecture: {modality: 'text->'}},
            ],
        }));
        expect((await fetchProviderModelCatalog(services.openai, {config: snapshot, keyIndex: 99})).models).toEqual(['gemini-compat']);

        const badEndpointConfig = new Config();
        badEndpointConfig.proxy.deepseek = 'not-a-valid-url';
        expect((await fetchProviderModelCatalog(services.deepseek, {config: createTranslationProviderConfigSnapshot(badEndpointConfig)})).supported).toBe(false);

        const emptyModelsConfig = new Config();
        emptyModelsConfig.proxy.gemini = 'https://gemini-proxy.example/v1beta/models?pageSize=50';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({}));
        expect((await fetchProviderModelCatalog(services.gemini, {config: createTranslationProviderConfigSnapshot(emptyModelsConfig)})).models).toEqual([]);

        const claudeEmpty = new Config();
        claudeEmpty.proxy.claude = 'https://claude-proxy.example/v1/messages?limit=50';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({}));
        expect((await fetchProviderModelCatalog(services.claude, {config: createTranslationProviderConfigSnapshot(claudeEmpty)})).models).toEqual([]);

        // Mid-request abort after response body parsing rejects cleanly.
        const midAbort = new AbortController();
        runtimeFetchMock.mockImplementationOnce(async () => {
            const resp = jsonResponse({data: [{id: 'gpt-6-sol'}]});
            const origJson = resp.json.bind(resp);
            resp.json = async () => {
                midAbort.abort();
                return origJson();
            };
            return resp;
        });
        await expect(fetchProviderModelCatalog(services.openai, {config: snapshot, signal: midAbort.signal})).rejects.toMatchObject({name: 'AbortError'});

        await expect(fetchProviderModelCatalog(services.openai, {})).rejects.toThrow('模型目录缺少配置快照');
        await expect(fetchProviderModelCatalog(services.openai, {config: snapshot, keyIndex: -1})).rejects.toThrow('模型目录 Key 序号无效');
        await expect(fetchProviderModelCatalog(services.openai, {config: snapshot, keyRevision: '0'.repeat(64)})).rejects.toThrow('服务配置已更改');

        const aborted = new AbortController();
        aborted.abort();
        await expect(fetchProviderModelCatalog(services.openai, {config: snapshot, signal: aborted.signal})).rejects.toMatchObject({name: 'AbortError'});

        vi.useFakeTimers();
        runtimeFetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }));
        const pending = fetchProviderModelCatalog(services.openai, {config: snapshot, timeoutMs: 50});
        const assertion = expect(pending).rejects.toMatchObject({name: 'TimeoutError', kind: 'timeout'});
        await vi.advanceTimersByTimeAsync(60);
        await assertion;
    });

    it.each([
        [services.opencodeZen, 'https://opencode.ai/inference/v1/models', 'gemini-3.5-flash-lite'],
        [services.opencodeGo, 'https://opencode.ai/inference/go/v1/models', 'deepseek-v4.1-flash'],
        [services.commandcode, 'https://api.commandcode.ai/provider/v1/models', 'deepseek/deepseek-v4.1-flash'],
        [services.opendesign, 'https://amr-link.open-design.ai/v1/models', 'deepseek-v4.1-flash'],
        [services.llmhub, 'https://api.llmhub.com.cn/v1/models', 'qwen4-max'],
    ])('fetches %s model catalog from %s', async (service, expectedUrl, modelId) => {
        const config = new Config();
        config.token[service] = `key-${service}`;
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{id: modelId}]}));
        const result = await fetchProviderModelCatalog(service, {config: createTranslationProviderConfigSnapshot(config)});
        expect(result.supported).toBe(true);
        expect(result.models).toEqual([modelId]);
        expect(runtimeFetchMock.mock.calls[0][0]).toBe(expectedUrl);
        expect((runtimeFetchMock.mock.calls[0][1].headers as Headers).get('authorization')).toBe(`Bearer key-${service}`);
    });

    it('filters LLM Hub models by chat support for the selected key without affecting other catalogs', async () => {
        const config = new Config();
        config.apiKeys.llmhub = ['first-fixture', 'second-fixture'];
        config.token.openai = 'other-provider';
        const snapshot = createTranslationProviderConfigSnapshot(config);
        const data = [
            {id: 'qwen4-max', supported_endpoint_types: ['openai']},
            {id: 'dual', supported_endpoint_types: ['openai-response', 'openai']},
            {id: 'responses-only', supported_endpoint_types: ['openai-response']},
            {id: 'image-only', supported_endpoint_types: ['image-generation']},
            {id: 'gemini-nano-banana-3', supported_endpoint_types: ['openai']},
            {id: 'gemini-3-pro-image', supported_endpoint_types: ['openai']},
            {id: 'legacy'}, {id: 'empty', supported_endpoint_types: []},
        ];
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data}))
            .mockResolvedValueOnce(jsonResponse({data: [{id: 'other-chat'}]}))
            .mockResolvedValueOnce(jsonResponse({data: [data[2]]}))
            .mockResolvedValueOnce(jsonResponse({error: 'private details'}, 403));
        const fetchKey = (keyIndex: number) => fetchProviderModelCatalog(services.llmhub, {config: snapshot, keyIndex});
        expect((await fetchKey(1)).models).toEqual(['qwen4-max', 'dual', 'legacy', 'empty']);
        expect((await fetchKey(0)).models).toEqual(['other-chat']);
        expect(runtimeFetchMock.mock.calls.map(([, init]) => init.headers.get('authorization')))
            .toEqual(['Bearer second-fixture', 'Bearer first-fixture']);
        expect((await fetchProviderModelCatalog(services.openai, {config: snapshot})).models).toEqual(['responses-only']);
        await expect(fetchKey(0)).rejects.toMatchObject({statusCode: 403, message: '获取模型列表失败: 403'});
        expect(runtimeFetchMock).toHaveBeenCalledTimes(4);
    });

    it('keeps explicit proxy model catalog URLs untouched and normalizes custom OpenCode inference URLs', async () => {
        const proxied = new Config();
        proxied.token[services.opencodeGo] = 'key-proxy';
        proxied.proxy[services.opencodeGo] = 'https://gateway.example/v1/chat/completions';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{id: 'deepseek-v4.1-flash'}]}));
        await fetchProviderModelCatalog(services.opencodeGo, {config: createTranslationProviderConfigSnapshot(proxied)});
        expect(runtimeFetchMock.mock.calls[0][0]).toBe('https://gateway.example/v1/models');

        const custom = new Config();
        custom.customOpenAIProviders = [{
            id: 'custom:opencode-go',
            name: 'OpenCode Go Custom',
            endpoint: 'https://opencode.ai/inference/go/openai/v1',
            models: ['deepseek-v4.1-flash'],
        }];
        custom.token['custom:opencode-go'] = 'key-custom';
        runtimeFetchMock.mockResolvedValueOnce(jsonResponse({data: [{id: 'deepseek-v4.1-flash'}]}));
        await fetchProviderModelCatalog('custom:opencode-go', {config: createTranslationProviderConfigSnapshot(custom)});
        expect(runtimeFetchMock.mock.calls[1][0]).toBe('https://opencode.ai/inference/go/v1/models');
    });
});

describe('createModelCatalogHandler', () => {
    it('validates payloads, forwards valid requests, and converts failures to safe diagnostics', async () => {
        const fetchModels = vi.fn().mockResolvedValue({supported: true, models: ['gemini-4-neon'], durationMs: 42});
        const formatError = vi.fn().mockReturnValue('401 Unauthorized');
        const handler = createModelCatalogHandler({
            ready: Promise.resolve(),
            fetchModels,
            formatError,
        });
        expect(handler.type).toBe(FETCH_PROVIDER_MODELS_MESSAGE_TYPE);

        const ok = await handler.handle({
            type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE,
            service: 'gemini',
            keyIndex: 0,
            keyRevision: 'a'.repeat(64),
        }, {});
        expect(ok).toEqual({success: true, supported: true, models: ['gemini-4-neon'], durationMs: 42});
        expect(fetchModels).toHaveBeenCalledWith('gemini', 0, 'a'.repeat(64));

        const badService = await handler.handle({type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE, service: '   '}, {});
        expect(badService.success).toBe(false);

        const badIndex = await handler.handle({type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE, service: 'gemini', keyIndex: -1}, {});
        expect(badIndex.success).toBe(false);

        const badRev = await handler.handle({type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE, service: 'gemini', keyRevision: 'invalid'}, {});
        expect(badRev.success).toBe(false);

        const notReady = createModelCatalogHandler({
            ready: Promise.reject(new Error('storage failed')),
            fetchModels,
            formatError,
        });
        const configErr = await notReady.handle({type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE, service: 'gemini'}, {});
        expect(configErr.success).toBe(false);

        fetchModels.mockRejectedValueOnce(new Error('opaque upstream error'));
        const providerErr = await handler.handle({type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE, service: 'gemini'}, {});
        expect(providerErr.success).toBe(false);
        expect(formatError).toHaveBeenCalled();

        formatError.mockImplementationOnce(() => { throw new Error('formatter crashed'); });
        fetchModels.mockRejectedValueOnce(new Error('opaque upstream error 2'));
        const safeFallback = await handler.handle({type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE, service: 'gemini'}, {});
        expect(safeFallback.success).toBe(false);

        const guardedFetch = vi.fn();
        const readyThen = vi.fn();
        const guarded = createModelCatalogHandler({
            ready: {then: readyThen} as unknown as Promise<void>,
            fetchModels: guardedFetch,
            formatError,
            isSettingsSender: sender => sender?.id === 'ext',
        });
        const unauthorized = await guarded.handle({type: FETCH_PROVIDER_MODELS_MESSAGE_TYPE, service: 'gemini'}, {sender: {id: 'foreign'}});
        expect(unauthorized).toMatchObject({success: false, diagnostic: {code: 'configuration'}});
        expect(readyThen).not.toHaveBeenCalled();
        expect(guardedFetch).not.toHaveBeenCalled();
    });
});
