/**
 * @file tests/perfWave3AiStreaming.test.ts
 * 文件职责：验证 Wave 2B/3 公开配置零唤醒投影、会话级 pageContextId、AI 多段 SSE 流式解析与持久 Port 推送、视口优先渐进合批及全部分支不变量。
 */
import 'fake-indexeddb/auto';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    PUBLIC_CONFIG_PROJECTION_STORAGE_KEY,
    createBackgroundConfigStorage,
    createRemoteConfigStorage,
    type ConfigStorageRuntimePort,
    type PublicConfigProjectionPort,
} from '@/src/platform/storage/configStorage';
import {createBrowserPublicConfigProjectionPort} from '@/src/platform/storage/configStorageRuntime';
import {createConfigAuthority} from '@/src/services/config/authority';
import {buildPublicConfigProjectionFromPublic} from '@/src/services/config/authorityState';
import {normalizeConfig} from '@/src/core/config/model';
import {toPublicConfig} from '@/src/services/config/history';
import {extractConfigCredentials, sanitizeConfigCredentials} from '@/src/core/config/credentials';
import {
    COMPACT_BATCH_STREAM_PROMPT,
    createIncrementalJsonlSegmentParser,
    parseCompactBatch,
} from '@/src/services/translation/compactBatch';
import {translateOpenAICompatible} from '@/src/providers/translation/ai-sdk/openai-transport';
import {standaloneOpenAIExecution} from '@/src/providers/translation/ai-sdk/openai-http';
import {
    attachTranslationProviderConfig,
    createTranslationProviderConfigSnapshot,
} from '@/src/services/translation/requestSnapshot';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {buildTranslationCacheKey} from '@/src/services/translation/cache';
import {servicesType} from '@/src/core/config/catalog';
import {serializeTranslationError} from '@/src/services/translation/errors';
import {
    TRANSLATION_COMPACT_BATCH,
    TRANSLATION_COMPACT_BATCH_STREAM,
    TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
    TRANSLATION_REGISTER_PAGE_CONTEXT_MESSAGE,
    TRANSLATION_SEGMENT_OBSERVER,
    TRANSLATION_STREAM_OBSERVER,
    type TranslationStreamPortEvent,
} from '@/src/services/translation/types';
import {
    createTranslationPageContextRegisterHandler,
    createTranslationPageContextRegistry,
    createTranslationRequestFallback,
    createTranslationStreamPortHandler,
    parseTranslationRequest,
    type TranslationStreamPortLike,
} from '@/src/app/background/handlers/translation';
import {sha256Hex} from '@/src/shared/function/sha256';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';

function createSseResponse(chunks: readonly string[], headers: Record<string, string> = {}): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
        },
    });
    return new Response(stream, {
        status: 200,
        headers: {'content-type': 'text/event-stream; charset=utf-8', ...headers},
    });
}

describe('Wave 2B/3 Zero-SW-Wake Public Config Projection & AI SSE Streaming', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('1b. public config projection strips all credentials, skips count++ writes, and serves remote reads/watch with 0 SW wakeups', async () => {
        // 1. buildPublicConfigProjectionFromPublic + toPublicConfig strictly strips all credential & sensitive fields
        const sensitiveConfig = normalizeConfig({
            service: 'openai',
            to: 'zh-Hans',
            token: {openai: 'sk-super-secret-key'},
            secret: {tencent: 'tencent-secret'},
            youdaoAppSecret: 'yd-secret',
            tencentSecretKey: 'tc-key',
            apiKeys: {openai: ['sk-1', 'sk-2']},
            count: 5,
        });
        const publicSnapshot = toPublicConfig(sensitiveConfig) as unknown as Record<string, unknown>;
        const projection = buildPublicConfigProjectionFromPublic(publicSnapshot, 7);
        const serialized = JSON.stringify(projection);
        expect(serialized).not.toContain('sk-super-secret-key');
        expect(serialized).not.toContain('tencent-secret');
        expect(serialized).not.toContain('yd-secret');
        expect(serialized).not.toContain('tc-key');
        expect(serialized).not.toContain('sk-1');
        expect(projection.token).toBeUndefined();
        expect(projection.secret).toBeUndefined();
        expect(projection.apiKeys).toBeUndefined();
        expect(projection.to).toBe('zh-Hans');
        expect(projection.__fluentConfigRevision).toBe(7);
        // revision === 0 omits __fluentConfigRevision (covers authorityState.ts false branch)
        expect(buildPublicConfigProjectionFromPublic(publicSnapshot, 0).__fluentConfigRevision).toBeUndefined();

        // 2. createBrowserPublicConfigProjectionPort wraps browser.storage.local + onChanged cleanly
        const localStore = new Map<string, unknown>();
        const changeListeners = new Set<(changes: Record<string, {newValue?: unknown}>, area: string) => void>();
        const browserPort = createBrowserPublicConfigProjectionPort(
            {
                get: async (k) => (localStore.has(k) ? {[k]: localStore.get(k)} : {}),
                set: async (items) => { for (const [k, v] of Object.entries(items)) localStore.set(k, v); },
            },
            {
                addListener: (fn) => changeListeners.add(fn),
                removeListener: (fn) => changeListeners.delete(fn),
            },
        )!;
        expect(await browserPort.get()).toBeNull();
        await browserPort.set({to: 'ja', __fluentConfigRevision: 1});
        expect(await browserPort.get()).toEqual({to: 'ja', __fluentConfigRevision: 1});
        // Non-object values normalize to null
        localStore.set(PUBLIC_CONFIG_PROJECTION_STORAGE_KEY, ['bad']);
        expect(await browserPort.get()).toBeNull();
        const watched: Array<Record<string, unknown> | null> = [];
        const stopWatch = browserPort.watch!((val) => watched.push(val));
        for (const fn of changeListeners) {
            fn({[PUBLIC_CONFIG_PROJECTION_STORAGE_KEY]: {newValue: {to: 'en'}}}, 'sync'); // wrong area ignored
            fn({otherKey: {newValue: {to: 'de'}}}, 'local'); // unrelated key ignored
            fn({[PUBLIC_CONFIG_PROJECTION_STORAGE_KEY]: {newValue: {to: 'fr'}}}, 'local');
            fn({[PUBLIC_CONFIG_PROJECTION_STORAGE_KEY]: {newValue: 'invalid'}}, 'local');
        }
        expect(watched).toEqual([{to: 'fr'}, null]);
        stopWatch();
        expect(changeListeners.size).toBe(0);
        // Unavailable storage area returns undefined; area without onChanged omits watch
        expect(createBrowserPublicConfigProjectionPort(undefined)).toBeUndefined();
        const noWatchPort = createBrowserPublicConfigProjectionPort({
            get: async () => ({}),
            set: async () => undefined,
        });
        expect(noWatchPort?.watch).toBeUndefined();

        // 3. Authority writes projection on hydration & saveConfig, NEVER on count++
        const writePublicProjection = vi.fn(async (val: Record<string, unknown>) => {
            await browserPort.set(val);
        });
        const backing = new Map<string, unknown>([
            ['local:config', {...sanitizeConfigCredentials(normalizeConfig({to: 'en', count: 1, token: {openai: 'sk-live'}})), __fluentConfigRevision: 2}],
            ['local:credentials', extractConfigCredentials(normalizeConfig({token: {openai: 'sk-live'}}))],
        ]);
        const storage: ConfigStoragePort = {
            writeOwner: true,
            getItem: vi.fn(async (key: string) => (backing.has(key) ? structuredClone(backing.get(key)) : null)) as ConfigStoragePort['getItem'],
            setItem: vi.fn(async (key: string, value: unknown) => { backing.set(key, structuredClone(value)); }),
            setItems: vi.fn(async (entries: ReadonlyMap<string, unknown>, removals: readonly string[] = []) => {
                for (const [k, v] of entries) backing.set(k, structuredClone(v));
                for (const k of removals) backing.delete(k);
            }),
            removeItem: vi.fn(async (key: string) => { backing.delete(key); }),
            writePublicProjection,
            watch: vi.fn(() => () => undefined),
        };
        const authority = createConfigAuthority({
            storage,
            trustedContext: true,
            client: () => ({
                queue: Promise.resolve(),
                deferStoredChange: () => false,
                acceptStoredChange: () => true,
                overlayPendingCredentialEdits: (v: unknown) => v,
            }) as never,
            history: () => ({
                ready: Promise.resolve(),
                schedule: () => undefined,
                flush: async () => undefined,
                flushSnapshot: async () => undefined,
            }) as never,
        });
        await authority.start();
        expect(writePublicProjection).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(writePublicProjection.mock.calls[0]![0])).not.toContain('sk-live');

        // count++ MUST NOT rewrite public projection
        writePublicProjection.mockClear();
        expect(await authority.incrementConfigCount(5, 'proj-count-1')).toBe(6);
        expect(writePublicProjection).not.toHaveBeenCalled();

        // saveConfig updates public projection with new revision (and still zero credentials!)
        await authority.saveConfig({...authority.config, to: 'de', token: {openai: 'sk-updated'}});
        expect(writePublicProjection).toHaveBeenCalledTimes(1);
        expect(writePublicProjection.mock.calls[0]![0]).toMatchObject({to: 'de', __fluentConfigRevision: 3});
        expect(JSON.stringify(writePublicProjection.mock.calls[0]![0])).not.toContain('sk-updated');

        // Also cover non-atomic setItem fallback path & projection write error warning
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const bgNoProj = createBackgroundConfigStorage({
            repository: {
                has: async () => true,
                get: async () => null,
                set: async () => undefined,
                setIfUnchanged: async () => true,
                commitChanges: async () => undefined,
                remove: async () => undefined,
                importMigrationSnapshotIfAuthorityMissing: async () => true,
            } as never,
            legacy: {getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined},
        });
        await bgNoProj.writePublicProjection!({to: 'en'});
        const bgFailProj = createBackgroundConfigStorage({
            repository: {
                has: async () => true,
                get: async () => null,
                set: async () => undefined,
                setIfUnchanged: async () => true,
                commitChanges: async () => undefined,
                remove: async () => undefined,
                importMigrationSnapshotIfAuthorityMissing: async () => true,
            } as never,
            legacy: {getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined},
            publicProjection: {
                get: async () => null,
                set: async () => { throw new Error('quota'); },
            },
            logger: {warn: warnSpy},
        });
        await bgFailProj.writePublicProjection!({to: 'en'});
        expect(warnSpy).toHaveBeenCalled();

        // 4. Remote config storage reads projection with 0 runtime.sendMessage calls & receives live watch updates
        const sendMessage = vi.fn(async () => ({success: true, value: {to: 'ipc-fallback', __fluentConfigRevision: 1}}));
        const msgListeners = new Set<(m: unknown) => void>();
        const runtimePort: ConfigStorageRuntimePort = {
            sendMessage,
            onMessage: {addListener: (fn) => msgListeners.add(fn)},
        };
        let projState: Record<string, unknown> | null = {to: 'de', __fluentConfigRevision: 3};
        let projWatchCb: ((v: Record<string, unknown> | null) => void) | null = null;
        const projStop = vi.fn(() => { projWatchCb = null; });
        const mockProj: PublicConfigProjectionPort = {
            get: vi.fn(async () => projState),
            set: vi.fn(async (v) => { projState = v; }),
            watch: vi.fn((cb) => {
                projWatchCb = cb;
                return projStop;
            }),
        };
        const remote = createRemoteConfigStorage(runtimePort, {publicProjection: mockProj});
        const initial = await remote.getItem<Record<string, unknown>>('local:config');
        expect(initial).toEqual({to: 'de', __fluentConfigRevision: 3});
        expect(sendMessage).not.toHaveBeenCalled(); // ZERO SW WAKEUPS!

        // Live storage.onChanged pushes updates with 0 SW wakeups & deduplicates identical updates
        const received: unknown[] = [];
        const unsub = remote.watch('local:config', (next) => received.push(next));
        projWatchCb!({to: 'de', __fluentConfigRevision: 3}); // identical -> deduped
        projWatchCb!(null); // null ignored
        projWatchCb!({to: 'ko', __fluentConfigRevision: 4});
        expect(received).toEqual([{to: 'ko', __fluentConfigRevision: 4}]);
        expect(sendMessage).not.toHaveBeenCalled();
        // Redundant CONFIG_STORAGE_CHANGED_MESSAGE with same projection value does not double-fire listener
        projState = {to: 'ko', __fluentConfigRevision: 4};
        for (const fn of msgListeners) fn({type: 'configStorageChanged', key: 'local:config'});
        await new Promise((r) => setTimeout(r, 10));
        expect(received).toEqual([{to: 'ko', __fluentConfigRevision: 4}]);
        unsub();
        expect(projStop).toHaveBeenCalledTimes(1);

        // Restricted context (projection.get throws) transparently falls back to IPC
        const restrictedRemote = createRemoteConfigStorage(runtimePort, {
            publicProjection: {
                get: async () => { throw new Error('Access to storage.local denied'); },
                set: async () => undefined,
            },
        });
        expect(await restrictedRemote.getItem('local:config')).toEqual({to: 'ipc-fallback', __fluentConfigRevision: 1});
        expect(sendMessage).toHaveBeenCalledTimes(1);
        warnSpy.mockRestore();
    });

    it('2a. incremental JSONL segment parser emits paragraphs as each line completes and handles think blocks, fences & JSON fallback', () => {
        expect(COMPACT_BATCH_STREAM_PROMPT).toContain('{"i":zero-based index,"t":"translated string"}');
        const emitted: Array<[number, string]> = [];
        const parser = createIncrementalJsonlSegmentParser(3, (i, t) => emitted.push([i, t]));
        parser.push('<thi');
        parser.push('nk>internal reasoning</thi');
        parser.push('nk>\n```jsonl\n{"i":0,"t":"第一段"}\n');
        // Segment 0 arrived immediately before segments 1 & 2 even finished streaming!
        expect(emitted).toEqual([[0, '第一段']]);
        parser.push('[1,"第二段"]\n{"i":0,"t":"重复忽略"}\nnot-json\n{"i":2,"t":"第三段"}');
        expect(emitted).toEqual([[0, '第一段'], [1, '第二段']]);
        expect(parser.finish()).toEqual(['第一段', '第二段', '第三段']);
        expect(emitted).toEqual([[0, '第一段'], [1, '第二段'], [2, '第三段']]);

        // Transparent fallback when model outputs standard JSON array instead of JSONL
        const fallbackEmitted: Array<[number, string]> = [];
        const fallbackParser = createIncrementalJsonlSegmentParser(2, (i, t) => fallbackEmitted.push([i, t]));
        fallbackParser.push('');
        fallbackParser.push('[[0,"甲"],[1,"乙"]]');
        expect(fallbackParser.finish()).toEqual(['甲', '乙']);
        expect(fallbackEmitted).toEqual([[0, '甲'], [1, '乙']]);

        // parseCompactBatch also accepts complete JSONL and rejects malformed / out-of-order JSONL
        expect(parseCompactBatch('{"i":0,"t":"A"}\n{"i":1,"t":"B"}', 2)).toEqual(['A', 'B']);
        expect(() => parseCompactBatch('{"i":1,"t":"B"}\n{"i":0,"t":"A"}', 2)).toThrow('批量翻译返回格式异常');
        // Think block spanning short (<=7) and long (>7) chunks trims buffer safely
        const longThinkParser = createIncrementalJsonlSegmentParser(1);
        longThinkParser.push('<think>abc'); // <= 7 chars (covers buffer.length > 7 false branch)
        longThinkParser.push('reasoning '.repeat(5) + '</think>\n{"i":0,"t":"完成"}');
        expect(longThinkParser.finish()).toEqual(['完成']);
    });

    it('2b. openai-transport streams SSE text/event-stream deltas, falls back transparently on JSON response, and handles errors', async () => {
        const cfg = Object.freeze({
            ...createTranslationProviderConfigSnapshot(normalizeConfig({
                service: 'openai',
                token: {openai: 'sk-test'},
                model: {openai: 'gpt-4o-mini'},
            })),
            [TRANSLATION_COMPACT_BATCH]: true as const,
            [TRANSLATION_COMPACT_BATCH_STREAM]: true as const,
        });
        const deltas: string[] = [];
        let capturedRequestBody: Record<string, unknown> | undefined;
        const sseFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
            capturedRequestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return createSseResponse([
                ': comment\ndata: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"{\\"i\\":0,\\"t\\":\\"第一"}}]}\n',
                'data: {"choices":[{"delta":{"content":"段\\"}\\n{\\"i\\":1,\\"t\\":\\"第二段\\"}\\n"}}]}\n',
                'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n',
                'data: malformed-json\ndata: {"choices":[]}\ndata: [DONE]\n',
            ]);
        });
        vi.stubGlobal('fetch', sseFetch);
        const req = attachTranslationProviderConfig({
            origin: JSON.stringify(['First para', 'Second para']),
            serviceOverride: 'openai',
            [TRANSLATION_STREAM_OBSERVER]: (delta: string) => deltas.push(delta),
        }, cfg);
        const fullText = await translateOpenAICompatible(req, standaloneOpenAIExecution);
        expect(capturedRequestBody?.stream).toBe(true);
        expect(deltas.join('')).toBe(fullText);
        expect(parseCompactBatch(fullText, 2)).toEqual(['第一段', '第二段']);

        // Transparent fallback: upstream ignores stream:true and returns normal application/json
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            model: 'gpt-4o-mini',
            choices: [{message: {role: 'assistant', content: '[[0,"甲"],[1,"乙"]]'}, finish_reason: 'stop'}],
        }), {status: 200, headers: {'content-type': 'application/json'}})));
        expect(await translateOpenAICompatible(req, standaloneOpenAIExecution)).toBe('[[0,"甲"],[1,"乙"]]');

        // Stream refusal & empty/missing body error paths
        vi.stubGlobal('fetch', vi.fn(async () => createSseResponse([
            'data: {"choices":[{"delta":{"refusal":"blocked"},"finish_reason":"content_filter"}]}\n',
        ])));
        await expect(translateOpenAICompatible(req, standaloneOpenAIExecution)).rejects.toThrow('没有返回有效译文');

        vi.stubGlobal('fetch', vi.fn(async () => createSseResponse(['data: [DONE]\n'])));
        await expect(translateOpenAICompatible(req, standaloneOpenAIExecution)).rejects.toThrow('未包含有效事件');

        vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status: 200, headers: {'content-type': 'text/event-stream'}})));
        await expect(translateOpenAICompatible(req, standaloneOpenAIExecution)).rejects.toThrow('缺少数据体');

        // Custom executor invoking call.fetch without signal hits readOpenAISseStream fallback signal (openai-transport.ts:159)
        vi.stubGlobal('fetch', vi.fn(async () => createSseResponse([
            'data: {"choices":[{"delta":{"content":"[[0,\\"无信号\\"],[1,\\"流\\"]]"},"finish_reason":"stop"}]}\n',
            'data: [DONE]\n',
        ])));
        const noSignalText = await translateOpenAICompatible(req, {
            async run(call) {
                const resp = await call.fetch('https://api.openai.com/v1/chat/completions', {
                    method: 'POST',
                    body: JSON.stringify(call.requestBody),
                });
                return await resp.text();
            },
            normalizeError: standaloneOpenAIExecution.normalizeError,
        });
        expect(noSignalText).toContain('无信号');
    });

    it('2c. background pageContextId registry, persistent Port streaming with abort-on-disconnect, and broker per-segment delivery', async () => {
        // 1. Page context registry register/resolve/LRU/validation
        const pageCtxRegistry = createTranslationPageContextRegistry(2);
        const registerHandler = createTranslationPageContextRegisterHandler(pageCtxRegistry);
        const ctx = {sender: {id: 'ext', tab: {id: 1}, frameId: 0}};
        const pageContext = 'Article context about browser extension performance engineering. '.repeat(20);
        const pageContextId = sha256Hex(pageContext).slice(0, 16);
        expect(registerHandler.handle({
            type: TRANSLATION_REGISTER_PAGE_CONTEXT_MESSAGE,
            pageContextId,
            pageContext,
        }, ctx)).toEqual({success: true, pageContextId});
        expect(pageCtxRegistry.resolve(pageContextId, ctx)).toBe(pageContext.trim());
        // LRU eviction beyond maxEntries=2
        const id2 = sha256Hex('ctx-2').slice(0, 16);
        const id3 = sha256Hex('ctx-3').slice(0, 16);
        pageCtxRegistry.register(id2, 'ctx-2', ctx);
        pageCtxRegistry.register(id3, 'ctx-3', ctx);
        expect(pageCtxRegistry.resolve(pageContextId, ctx)).toBeUndefined();
        expect(pageCtxRegistry.resolve(id2, ctx)).toBe('ctx-2');
        expect(() => pageCtxRegistry.register('bad', 'x', ctx)).toThrow('pageContextId 格式无效');
        expect(() => pageCtxRegistry.register(id2, '   ', ctx)).toThrow('pageContext 必须是非空字符串');
        expect(() => parseTranslationRequest({origin: 'hi', pageContextId: 'invalid'})).toThrow('pageContextId 格式无效');

        // Re-register for fallback + port tests
        pageCtxRegistry.register(pageContextId, pageContext, ctx);
        const seenMessages: unknown[] = [];
        const fallback = createTranslationRequestFallback({
            pageContextRegistry: pageCtxRegistry,
            translate: async (m) => {
                seenMessages.push(m);
                return 'ok';
            },
            serializeError: serializeTranslationError,
        });
        expect(await fallback.handle({origin: 'Hello', pageContextId}, ctx as never)).toBe('ok');
        expect((seenMessages[0] as {pageContext?: string}).pageContext).toBe(pageContext.trim());
        // Unknown pageContextId returns structured TRANSLATION_PAGE_CONTEXT_UNKNOWN error
        const missResponse = await fallback.handle({origin: 'Hello', pageContextId: '0000000000000000'}, ctx as never) as {code?: string};
        expect(missResponse.code).toBe(TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE);

        // 2. Full Broker -> Provider SSE streaming -> Port segment delivery + cache hit segment delivery + disconnect abort
        const store = new Map<string, string>();
        let streamProviderCalls = 0;
        const broker = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => createTranslationProviderConfigSnapshot(normalizeConfig({
                service: 'openai',
                from: 'en',
                to: 'zh-Hans',
                useCache: true,
                enableAIContext: false,
                token: {openai: 'sk-test'},
                model: {openai: 'gpt-4o-mini'},
            })),
            providers: {
                openai: vi.fn(async (req: Record<string, unknown>) => {
                    streamProviderCalls += 1;
                    const streamObserver = (req as Record<PropertyKey, unknown>)[TRANSLATION_STREAM_OBSERVER] as ((delta: string) => void) | undefined;
                    const rawOrigin = String(req.origin);
                    if (!rawOrigin.trim().startsWith('[')) {
                        return `流译:${rawOrigin}`;
                    }
                    const items = JSON.parse(rawOrigin) as string[];
                    if (streamObserver) {
                        const lines = items.map((text, idx) => JSON.stringify({i: idx, t: `流译:${text}`}) + '\n');
                        for (const line of lines) streamObserver(line);
                        return lines.join('');
                    }
                    return JSON.stringify(items.map((text, idx) => [idx, `批译:${text}`]));
                }) as never,
            },
            cache: {
                get: async (k) => store.get(k) ?? null,
                set: async (k, v) => { store.set(k, v); return true; },
                getMany: async (keys) => keys.map((k) => store.get(k) ?? null),
                setMany: async (entries) => { for (const e of entries) store.set(e.key, e.value); return entries.length; },
                clear: async () => { store.clear(); },
                cleanup: async () => undefined,
            },
            serviceTypes: servicesType,
            endpointResolver: {
                resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://api.openai.com/v1', baseURL: 'https://api.openai.com/v1'}),
                aiSdkTransportProfile: 'test-profile',
            },
            promptBuilder: {
                buildPageSummaryPrompt: (p) => `Summary: ${p}`,
                buildPageSummarySystemPrompt: () => 'Summarize',
            },
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: (o) => ({sourceLanguage: o?.sourceLanguage || 'en', targetLanguage: o?.targetLanguage || 'zh-Hans'}),
            resolveConfiguredModel: (m) => m || 'gpt-4o-mini',
            buildTranslationCacheKey,
        });

        // Connect virtual persistent Port
        const portEvents: TranslationStreamPortEvent[] = [];
        let onMsg!: (msg: unknown) => void;
        let onDisc!: () => void;
        const port: TranslationStreamPortLike = {
            sender: ctx.sender,
            postMessage: (ev) => portEvents.push(ev),
            onMessage: {addListener: (fn) => { onMsg = fn; }},
            onDisconnect: {addListener: (fn) => { onDisc = fn; }},
        };
        const attachPort = createTranslationStreamPortHandler({
            pageContextRegistry: pageCtxRegistry,
            translate: (m) => broker.translateWithCache(m),
            serializeError: serializeTranslationError,
        });
        attachPort(port);

        const p1 = 'First standalone paragraph long enough for per-paragraph caching.';
        const p2 = 'Second standalone paragraph long enough for per-paragraph caching.';
        const p3 = 'Third standalone paragraph long enough for per-paragraph caching.';
        onMsg({type: 'translate', requestId: 'req-1', message: {origin: [p1, p2], aiMultiSegment: true}});
        await vi.waitFor(() => expect(portEvents.some(ev => ev.type === 'done' && ev.requestId === 'req-1')).toBe(true));
        expect(portEvents).toEqual([
            {type: 'segment', requestId: 'req-1', index: 0, text: `流译:${p1}`},
            {type: 'segment', requestId: 'req-1', index: 1, text: `流译:${p2}`},
            {type: 'done', requestId: 'req-1', result: [`流译:${p1}`, `流译:${p2}`]},
        ]);
        expect(streamProviderCalls).toBe(1);

        // Partial cache hit (p2 cached, p3 streamed) -> emits p2 immediately from cache & remaps subset p3 to index 1!
        portEvents.length = 0;
        onMsg({type: 'translate', requestId: 'req-2', message: {origin: [p2, p3], aiMultiSegment: true}});
        await vi.waitFor(() => expect(portEvents.some(ev => ev.type === 'done' && ev.requestId === 'req-2')).toBe(true));
        expect(portEvents).toEqual([
            {type: 'segment', requestId: 'req-2', index: 0, text: `流译:${p2}`},
            {type: 'segment', requestId: 'req-2', index: 1, text: `流译:${p3}`},
            {type: 'done', requestId: 'req-2', result: [`流译:${p2}`, `流译:${p3}`]},
        ]);
        expect(streamProviderCalls).toBe(2);

        // Full cache hit -> emits all cached segments with 0 upstream calls!
        portEvents.length = 0;
        onMsg({type: 'translate', requestId: 'req-3', message: {origin: [p1, p3], aiMultiSegment: true}});
        await vi.waitFor(() => expect(portEvents.some(ev => ev.type === 'done' && ev.requestId === 'req-3')).toBe(true));
        expect(portEvents).toEqual([
            {type: 'segment', requestId: 'req-3', index: 0, text: `流译:${p1}`},
            {type: 'segment', requestId: 'req-3', index: 1, text: `流译:${p3}`},
            {type: 'done', requestId: 'req-3', result: [`流译:${p1}`, `流译:${p3}`]},
        ]);
        expect(streamProviderCalls).toBe(2);

        // Invalid message / duplicate requestId / cancel / disconnect abort
        portEvents.length = 0;
        onMsg(null);
        onMsg({type: 'unknown'});
        onMsg({type: 'translate', requestId: 'req-bad', message: {type: 'not-translation'}});
        await vi.waitFor(() => expect(portEvents[0]?.type).toBe('error'));

        let abortedSignal: AbortSignal | undefined;
        const slowPortEvents: TranslationStreamPortEvent[] = [];
        let slowMsg!: (m: unknown) => void;
        let slowDisc!: () => void;
        const attachSlowPort = createTranslationStreamPortHandler({
            translate: (m) => new Promise((_res, rej) => {
                const ctrl = (m as unknown as Record<PropertyKey, {signal?: AbortSignal}>)[Object.getOwnPropertySymbols(m).find(s => s.description === 'fluentread.translation-request-control')!];
                abortedSignal = ctrl?.signal;
                abortedSignal?.addEventListener('abort', () => rej(new Error('aborted')));
            }),
            serializeError: serializeTranslationError,
        });
        attachSlowPort({
            sender: ctx.sender,
            postMessage: (ev) => slowPortEvents.push(ev),
            onMessage: {addListener: (fn) => { slowMsg = fn; }},
            onDisconnect: {addListener: (fn) => { slowDisc = fn; }},
        });
        slowMsg({type: 'translate', requestId: 'slow-1', message: {origin: 'Hold'}});
        slowMsg({type: 'translate', requestId: 'slow-1', message: {origin: 'Dup'}}); // duplicate rejected
        expect(slowPortEvents[0]?.type).toBe('error');
        slowMsg({type: 'cancel', requestId: 123}); // non-string cancel requestId ignored (covers translation.ts:476 false)
        slowMsg({type: 'cancel', requestId: 'slow-1'});
        expect(abortedSignal?.aborted).toBe(true);

        // Disconnect aborts active request immediately
        slowMsg({type: 'translate', requestId: 'slow-2', message: {origin: 'Hold2'}});
        expect(abortedSignal?.aborted).toBe(false);
        slowDisc();
        expect(abortedSignal?.aborted).toBe(true);
        onDisc();
    });

    it('2d. client pageContextId auto-registration + SW-restart re-register + persistent Port streaming + batchQueue [2,2,2,2]+[6-8] progressive waves', async () => {
        // 1. Client pageContextId + persistent Port streaming
        vi.resetModules();
        const sentMessages: Array<Record<string, unknown>> = [];
        let portMsgHandler: ((ev: unknown) => void) | null = null;
        let portDiscHandler: (() => void) | null = null;
        const portPosted: unknown[] = [];
        const fakePort = {
            postMessage: vi.fn((msg: {type: string; requestId: string; message?: {origin?: string[]}}) => {
                portPosted.push(msg);
                if (msg.type === 'translate' && msg.message?.origin) {
                    const origins = msg.message.origin;
                    origins.forEach((text, idx) => {
                        portMsgHandler?.({type: 'segment', requestId: msg.requestId, index: idx, text: `S:${text}`});
                    });
                    portMsgHandler?.({type: 'done', requestId: msg.requestId, result: origins.map(t => `S:${t}`)});
                }
            }),
            onMessage: {addListener: (fn: (ev: unknown) => void) => { portMsgHandler = fn; }},
            onDisconnect: {addListener: (fn: () => void) => { portDiscHandler = fn; }},
        };
        let simulateSwRestart = false;
        vi.doMock('webextension-polyfill', () => ({
            default: {
                runtime: {
                    sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
                        sentMessages.push(msg);
                        if (simulateSwRestart && msg.pageContextId && !msg.pageContext) {
                            simulateSwRestart = false;
                            return {
                                marker: 'fluentread-translation-error-v1',
                                message: '页面上下文尚未注册',
                                kind: 'bad-request',
                                retryable: true,
                                code: TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
                            };
                        }
                        return Array.isArray(msg.origin) ? msg.origin.map((t: string) => `T:${t}`) : `T:${msg.origin}`;
                    }),
                    connect: vi.fn(() => fakePort),
                },
            },
        }));
        const mockCfg = normalizeConfig({
            service: 'openai',
            from: 'en',
            to: 'zh-Hans',
            enableAIContext: true,
            token: {openai: 'sk-1'},
            model: {openai: 'gpt-4o-mini'},
        });
        vi.doMock('@/src/services/config/store', () => ({
            config: mockCfg,
            requestConfigCountIncrement: vi.fn(async () => 1),
        }));
        vi.doMock('@/src/platform/storage/credentialContext', () => ({
            isTrustedCredentialStorageContext: () => false,
        }));
        const clientMod = await import('@/src/services/translation/client');
        clientMod.resetRegisteredPageContextIdsForTesting();
        const sharedCtx = 'Long shared page context body text. '.repeat(30);
        const expectedCtxId = sha256Hex(sharedCtx.trim()).slice(0, 16);
        const r1 = await clientMod.translateText('Hello world', 'Title', {pageContext: sharedCtx, skipLanguageDetection: true});
        const r2 = await clientMod.translateText('Second sentence', 'Title', {pageContext: sharedCtx, skipLanguageDetection: true});
        expect(r1).toBe('T:Hello world');
        expect(r2).toBe('T:Second sentence');
        // 0 extra registration round-trips! Request #1 piggybacks pageContext + pageContextId; request #2 sends ONLY pageContextId!
        expect(sentMessages).toHaveLength(2);
        expect(sentMessages[0]!.pageContextId).toBe(expectedCtxId);
        expect(sentMessages[0]!.pageContext).toBe(sharedCtx.trim());
        expect(sentMessages[1]!.pageContextId).toBe(expectedCtxId);
        expect(sentMessages[1]!.pageContext).toBeUndefined();

        // Simulate SW restart evicting pageContextRegistry -> client auto-resends with pageContext + pageContextId & recovers!
        simulateSwRestart = true;
        const r3 = await clientMod.translateText('After SW wake', 'Title', {pageContext: sharedCtx, skipLanguageDetection: true});
        expect(r3).toBe('T:After SW wake');
        expect(sentMessages).toHaveLength(4);
        expect(sentMessages[2]!.pageContext).toBeUndefined();
        expect(sentMessages[3]!.pageContext).toBe(sharedCtx.trim());
        expect(sentMessages[3]!.pageContextId).toBe(expectedCtxId);

        // Persistent Port streaming delivers each segment incrementally
        const streamedSegments: Array<[number, string]> = [];
        const streamRes = await clientMod.translateTextBatchStreaming(
            ['First', 'Second'],
            'Title',
            {pageContext: sharedCtx, skipLanguageDetection: true},
            (idx, text) => streamedSegments.push([idx, text]),
        );
        expect(streamRes).toEqual(['S:First', 'S:Second']);
        expect(streamedSegments).toEqual([[0, 'S:First'], [1, 'S:Second']]);
        (portDiscHandler as (() => void) | null)?.();
        vi.doUnmock('webextension-polyfill');
        vi.doUnmock('@/src/services/config/store');
        vi.doUnmock('@/src/platform/storage/credentialContext');
        vi.resetModules();

        // 2. batchQueue viewport-first progressive AI waves [2, 2, 2, 2] -> [6-8] + early per-task resolution on segment arrival
        const {document: domDoc} = parseHTML('<!doctype html><html><head><title>Wave3</title></head><body></body></html>');
        vi.stubGlobal('document', domDoc);
        const streamBatches: string[][] = [];
        vi.doMock('@/src/services/translation/client', () => ({
            translateText: vi.fn(async (t: string) => `T:${t}`),
            translateTextBatch: vi.fn(async (origins: string[]) => origins.map(t => `T:${t}`)),
            translateTextBatchStreaming: vi.fn(async (
                origins: string[],
                _ctx: string,
                _opts: unknown,
                onSegment?: (idx: number, text: string) => void,
            ) => {
                streamBatches.push([...origins]);
                const results = origins.map(t => `ST:${t}`);
                results.forEach((text, idx) => onSegment?.(idx, text));
                return results;
            }),
        }));
        const {enqueueTranslationBatchTask, getAIBatchSlotCap} = await import('@/src/features/full-page-translation/content/batchQueue');
        expect([0, 1, 2, 3, 4, 5].map(w => getAIBatchSlotCap(8, w, true))).toEqual([2, 2, 2, 2, 8, 8]);
        expect([0, 1, 2, 3, 4, 5].map(w => getAIBatchSlotCap(6, w, true))).toEqual([2, 2, 2, 2, 6, 6]);
        expect([0, 1, 2, 3, 4, 5].map(w => getAIBatchSlotCap(12, w, true))).toEqual([12, 12, 12, 12, 12, 12]);
        expect([0, 1, 2, 3, 4, 5].map(w => getAIBatchSlotCap(32, w, true))).toEqual([32, 32, 32, 32, 32, 32]);
        expect(getAIBatchSlotCap(8, 0, false)).toBe(8);
        expect(getAIBatchSlotCap(32, 0, false)).toBe(32);

        const aiSnap = {
            service: 'openai',
            model: 'gpt-4o-mini',
            thinking: 'off',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            excludedLanguages: [],
            useCache: true,
            enableAIContext: false,
            enableNativeBatch: false,
            aiMultiSegmentEnabled: true,
            aiMultiSegmentMaxSegments: 6,
            aiMultiSegmentMaxCharacters: 4000,
            aiProgressiveStreaming: true,
            glossaryRevision: 'rev-1',
            glossaryIds: [],
            compositeConnectionFingerprint: '',
        } as never;
        const session = {} as never;
        const container = domDoc.createElement('article');
        const paragraphs = Array.from({length: 14}, (_, i) => {
            const p = domDoc.createElement('p');
            p.textContent = `Para ${i}`;
            container.append(p);
            return p;
        });
        domDoc.body.append(container);
        vi.useFakeTimers();
        const tasks = paragraphs.map((p, i) => enqueueTranslationBatchTask([`Para ${i}`], aiSnap, undefined, undefined, session, p));
        await vi.advanceTimersByTimeAsync(40);
        const settled = await Promise.all(tasks);
        expect(settled).toHaveLength(14);
        // 14 paragraphs split into [2, 2, 2, 2, 6] progressive waves!
        expect(streamBatches.map(b => b.length)).toEqual([2, 2, 2, 2, 6]);

        // Explicit large budget (>8) bypasses [2,2,2,2] wave caps even with progressive streaming / runtime.connect!
        streamBatches.length = 0;
        const largeAiSnap = {
            ...(aiSnap as Record<string, unknown>),
            aiMultiSegmentMaxSegments: 12,
        } as never;
        const largeSession = {} as never;
        const largeTasks = paragraphs.slice(0, 12).map((p, i) => enqueueTranslationBatchTask([`Large ${i}`], largeAiSnap, undefined, undefined, largeSession, p));
        await vi.advanceTimersByTimeAsync(40);
        const largeSettled = await Promise.all(largeTasks);
        expect(largeSettled).toHaveLength(12);
        expect(streamBatches.map(b => b.length)).toEqual([12]);
        vi.useRealTimers();
        vi.doUnmock('@/src/services/translation/client');
        vi.resetModules();
    });

    it('2e. covers all remaining edge/fallback branches across projection, SSE, Port, client & batchQueue', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        // 1. configStorageRuntime global browser.storage discovery + throwing onChanged getter
        vi.stubGlobal('browser', {
            storage: {
                local: {get: async () => ({}), set: async () => undefined},
                get onChanged() { throw new Error('no-onChanged'); },
            },
        });
        expect(createBrowserPublicConfigProjectionPort()?.watch).toBeUndefined();
        vi.unstubAllGlobals();

        // 2. authorityPersistence syncPublicConfigProjection rejection warning
        const rejectingStorage: ConfigStoragePort = {
            writeOwner: true,
            getItem: vi.fn(async (k: string) => (k === 'local:config'
                ? {...sanitizeConfigCredentials(normalizeConfig({to: 'en'})), __fluentConfigRevision: 1}
                : null)) as ConfigStoragePort['getItem'],
            setItem: vi.fn(async () => undefined),
            removeItem: vi.fn(async () => undefined),
            writePublicProjection: vi.fn(async () => { throw new Error('proj-write-reject'); }),
            watch: vi.fn(() => () => undefined),
        };
        const rejectAuth = createConfigAuthority({
            storage: rejectingStorage,
            trustedContext: true,
            client: () => ({
                queue: Promise.resolve(),
                deferStoredChange: () => false,
                acceptStoredChange: () => true,
                overlayPendingCredentialEdits: (v: unknown) => v,
            }) as never,
            history: () => ({
                ready: Promise.resolve(),
                schedule: () => undefined,
                flush: async () => undefined,
                flushSnapshot: async () => undefined,
            }) as never,
        });
        await rejectAuth.start();
        await new Promise((r) => setTimeout(r, 10));
        expect(warnSpy).toHaveBeenCalled();

        // 3. openai-transport multi-chunk refusal + trailing SSE line without \n
        const cfgStream = Object.freeze({
            ...createTranslationProviderConfigSnapshot(normalizeConfig({
                service: 'openai',
                token: {openai: 'sk-test'},
                model: {openai: 'gpt-4o-mini'},
            })),
            [TRANSLATION_COMPACT_BATCH]: true as const,
            [TRANSLATION_COMPACT_BATCH_STREAM]: true as const,
        });
        vi.stubGlobal('fetch', vi.fn(async () => createSseResponse([
            'data: {"choices":[{"delta":{"refusal":"part1"}}]}\n',
            'data: {"choices":[{"delta":{"refusal":"part2"},"finish_reason":"content_filter"}]}', // no trailing \n
        ])));
        await expect(translateOpenAICompatible(attachTranslationProviderConfig({
            origin: JSON.stringify(['a']),
            serviceOverride: 'openai',
            [TRANSLATION_STREAM_OBSERVER]: () => undefined,
        }, cfgStream), standaloneOpenAIExecution)).rejects.toThrow('没有返回有效译文');
        vi.unstubAllGlobals();

        // 4. providerTransport non-streaming fallback when segmentObserver is attached but provider ignores TRANSLATION_STREAM_OBSERVER
        const brokerNonStream = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => createTranslationProviderConfigSnapshot(normalizeConfig({
                service: 'openai',
                from: 'en',
                to: 'zh-Hans',
                useCache: false,
                token: {openai: 'sk-1'},
                model: {openai: 'gpt-4o-mini'},
            })),
            providers: {
                openai: vi.fn(async (req: Record<string, unknown>) => {
                    const items = JSON.parse(String(req.origin)) as string[];
                    // Deliberately ignore TRANSLATION_STREAM_OBSERVER and return full JSON array
                    return JSON.stringify(items.map((t, i) => [i, `整包:${t}`]));
                }) as never,
            },
            cache: {
                get: async () => null,
                set: async () => true,
                clear: async () => undefined,
                cleanup: async () => undefined,
            },
            serviceTypes: servicesType,
            endpointResolver: {
                resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://api.openai.com/v1', baseURL: 'https://api.openai.com/v1'}),
                aiSdkTransportProfile: 'test',
            },
            promptBuilder: {
                buildPageSummaryPrompt: (p) => p,
                buildPageSummarySystemPrompt: () => 'S',
            },
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: () => ({sourceLanguage: 'en', targetLanguage: 'zh-Hans'}),
            resolveConfiguredModel: () => 'gpt-4o-mini',
            buildTranslationCacheKey,
        });
        const segMsg = {origin: ['Alpha text long enough', 'Beta text long enough'], aiMultiSegment: true};
        Object.defineProperty(segMsg, TRANSLATION_SEGMENT_OBSERVER, {value: () => undefined});
        expect(await brokerNonStream.translateWithCache(segMsg)).toEqual(['整包:Alpha text long enough', '整包:Beta text long enough']);

        // Also cover cachedExecution.ts:504 (2 non-streamed missing items with cache enabled) & providerTransport.ts:224 (empty streamed slot)
        const emptySlotStore = new Map<string, string>();
        const brokerCachedMulti = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => createTranslationProviderConfigSnapshot(normalizeConfig({
                service: 'openai',
                from: 'en',
                to: 'zh-Hans',
                useCache: true,
                enableAIContext: false,
                token: {openai: 'sk-1'},
                model: {openai: 'gpt-4o-mini'},
            })),
            providers: {
                openai: vi.fn(async (req: Record<string, unknown>) => {
                    const obs = (req as Record<PropertyKey, unknown>)[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    const items = JSON.parse(String(req.origin)) as string[];
                    if (obs && items[0]?.includes('EmptyStream')) {
                        // Emit empty segment 0 (covers providerTransport.ts:224 false branch) then valid segment 1; return full array
                        obs('{"i":0,"t":""}\n{"i":1,"t":"第二段"}\n');
                        return '[{"i":0,"t":"第一段"},{"i":1,"t":"第二段"}]';
                    }
                    // Non-streaming fallback for 2 cached-mode missing items (covers cachedExecution.ts:504 false branch)
                    return JSON.stringify(items.map((t, i) => [i, `缓存译:${t}`]));
                }) as never,
            },
            cache: {
                get: async (k) => emptySlotStore.get(k) ?? null,
                set: async (k, v) => { emptySlotStore.set(k, v); return true; },
                getMany: async (keys) => keys.map((k) => emptySlotStore.get(k) ?? null),
                setMany: async (entries) => { for (const e of entries) emptySlotStore.set(e.key, e.value); return entries.length; },
                clear: async () => { emptySlotStore.clear(); },
                cleanup: async () => undefined,
            },
            serviceTypes: servicesType,
            endpointResolver: {
                resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://api.openai.com/v1', baseURL: 'https://api.openai.com/v1'}),
                aiSdkTransportProfile: 'test',
            },
            promptBuilder: {
                buildPageSummaryPrompt: (p) => p,
                buildPageSummarySystemPrompt: () => 'S',
            },
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: () => ({sourceLanguage: 'en', targetLanguage: 'zh-Hans'}),
            resolveConfiguredModel: () => 'gpt-4o-mini',
            buildTranslationCacheKey,
        });
        const cachedMultiMsg = {
            origin: [
                'First cached standalone paragraph for multi-miss branch test.',
                'Second cached standalone paragraph for multi-miss branch test.',
            ],
            aiMultiSegment: true,
        };
        Object.defineProperty(cachedMultiMsg, TRANSLATION_SEGMENT_OBSERVER, {value: () => undefined});
        expect(await brokerCachedMulti.translateWithCache(cachedMultiMsg)).toEqual([
            '缓存译:First cached standalone paragraph for multi-miss branch test.',
            '缓存译:Second cached standalone paragraph for multi-miss branch test.',
        ]);
        const emptyStreamMsg = {
            origin: [
                'EmptyStream standalone paragraph triggering empty slot callback.',
                'Second standalone paragraph paired with empty stream slot test.',
            ],
            aiMultiSegment: true,
        };
        Object.defineProperty(emptyStreamMsg, TRANSLATION_SEGMENT_OBSERVER, {value: () => undefined});
        await brokerCachedMulti.translateWithCache(emptyStreamMsg).catch(() => undefined);

        // 5. handlers/translation piggyback pageContext + pageContextId registration & throwing port.postMessage
        const reg = createTranslationPageContextRegistry(4);
        const fb = createTranslationRequestFallback({
            pageContextRegistry: reg,
            translate: async () => 'ok',
            serializeError: serializeTranslationError,
        });
        const piggyId = sha256Hex('Piggyback context').slice(0, 16);
        expect(await fb.handle({origin: 'x', pageContext: 'Piggyback context', pageContextId: piggyId}, undefined as never)).toBe('ok');
        expect(reg.resolve(piggyId, {})).toBe('Piggyback context');

        let throwPortMsg!: (m: unknown) => void;
        const attachThrowPort = createTranslationStreamPortHandler({
            translate: async () => 'ok',
            serializeError: serializeTranslationError,
        });
        attachThrowPort({
            postMessage: () => { throw new Error('port-closed'); },
            onMessage: {addListener: (fn) => { throwPortMsg = fn; }},
            onDisconnect: {addListener: () => undefined},
        });
        throwPortMsg({type: 'translate', requestId: 'p-throw', message: {origin: 'hi'}});
        await new Promise((r) => setTimeout(r, 15));

        // 6. client.ts streaming port edge cases: LRU > 16 pageContextIds, connect absent fallback,
        //    all-skipped origins, malformed/error/invalid-done events, abort, timeout, disconnect, userscript fallback
        vi.resetModules();
        let clientPortMsg: ((ev: unknown) => void) | null = null;
        let clientPortDisc: (() => void) | null = null;
        let throwOnPost = false;
        const mockPort = {
            postMessage: vi.fn((msg: {type: string; requestId: string}) => {
                if (throwOnPost && (msg.type === 'cancel' || (msg as {message?: {origin?: string[]}}).message?.origin?.[0] === 'SyncThrow')) {
                    throw new Error('port closed');
                }
                void msg;
            }),
            onMessage: {addListener: (fn: (ev: unknown) => void) => { clientPortMsg = fn; }},
            onDisconnect: {addListener: (fn: () => void) => { clientPortDisc = fn; }},
        };
        let hasConnect = true;
        vi.doMock('webextension-polyfill', () => ({
            default: {
                runtime: {
                    sendMessage: vi.fn(async (msg: {origin?: string | string[]}) => (
                        Array.isArray(msg.origin) ? msg.origin.map(t => `FB:${t}`) : `FB:${msg.origin}`
                    )),
                    get connect() {
                        return hasConnect ? (() => mockPort) : undefined;
                    },
                },
            },
        }));
        const clientCfg = normalizeConfig({
            service: 'openai',
            from: 'en',
            to: 'zh-Hans',
            enableAIContext: true,
            token: {openai: 'sk-1'},
            model: {openai: 'gpt-4o-mini'},
        });
        vi.doMock('@/src/services/config/store', () => ({
            config: clientCfg,
            requestConfigCountIncrement: vi.fn(async () => 1),
        }));
        vi.doMock('@/src/platform/storage/credentialContext', () => ({
            isTrustedCredentialStorageContext: () => false,
        }));
        const cMod = await import('@/src/services/translation/client');
        // LRU > 16 pageContextIds eviction
        for (let i = 0; i < 18; i += 1) {
            await cMod.translateText('Hi', 'T', {
                pageContext: `Unique context #${i} ` + 'z'.repeat(260),
                skipLanguageDetection: true,
            });
        }
        // Fallback when connect is unavailable
        hasConnect = false;
        expect(await cMod.translateTextBatchStreaming(['A'], 'T', {skipLanguageDetection: true}, () => undefined)).toEqual(['FB:A']);
        hasConnect = true;
        // All-skipped language origins (already zh-Hans)
        const skippedSegs: string[] = [];
        expect(await cMod.translateTextBatchStreaming(['已经是中文段落'], 'T', {}, (_i, t) => skippedSegs.push(t))).toEqual(['已经是中文段落']);
        expect(skippedSegs).toEqual(['已经是中文段落']);
        const waitNextPostedRequest = async (previousCount: number) => {
            await vi.waitFor(() => expect(mockPort.postMessage.mock.calls.length).toBeGreaterThan(previousCount));
            return mockPort.postMessage.mock.calls.at(-1)![0] as {requestId: string};
        };
        // Port error event (structured error) + non-object / missing requestId / unknown requestId noise
        let postedBefore = mockPort.postMessage.mock.calls.length;
        const errP = cMod.translateTextBatchStreaming(['Eng1'], 'T', {skipLanguageDetection: true}, () => undefined);
        const reqId1 = (await waitNextPostedRequest(postedBefore)).requestId;
        clientPortMsg!(null);
        clientPortMsg!({});
        clientPortMsg!({type: 'done', requestId: 'unknown'});
        clientPortMsg!({type: 'noop', requestId: reqId1}); // covers event.type === 'error' false
        clientPortMsg!({type: 'segment', requestId: reqId1, index: 99, text: 'oob'}); // covers originalIndex !== undefined false
        clientPortMsg!({type: 'error', requestId: reqId1, error: {marker: 'fluentread-translation-error-v1', message: 'boom', kind: 'network', retryable: false}});
        await expect(errP).rejects.toThrow('boom');
        // Port error event (non-marker payload) + reused sharedStreamPort
        postedBefore = mockPort.postMessage.mock.calls.length;
        const errP2 = cMod.translateTextBatchStreaming(['Eng2'], 'T', {skipLanguageDetection: true}, () => undefined);
        const reqId2 = (await waitNextPostedRequest(postedBefore)).requestId;
        clientPortMsg!({type: 'error', requestId: reqId2, error: 'plain-err'});
        await expect(errP2).rejects.toThrow('流式翻译返回异常');
        // Port done event with invalid result shape
        postedBefore = mockPort.postMessage.mock.calls.length;
        const badDoneP = cMod.translateTextBatchStreaming(['Eng3'], 'T', {skipLanguageDetection: true}, () => undefined);
        const reqId3 = (await waitNextPostedRequest(postedBefore)).requestId;
        clientPortMsg!({type: 'done', requestId: reqId3, result: 'not-array'});
        await expect(badDoneP).rejects.toThrow('批量翻译返回格式异常');
        // Abort during stream (with throwing cancel postMessage)
        const ac = new AbortController();
        postedBefore = mockPort.postMessage.mock.calls.length;
        const abortP = cMod.translateTextBatchStreaming(['Eng4'], 'T', {skipLanguageDetection: true, signal: ac.signal}, () => undefined);
        await waitNextPostedRequest(postedBefore);
        throwOnPost = true;
        ac.abort();
        await expect(abortP).rejects.toThrow('翻译已取消');
        // Timeout during stream
        vi.useFakeTimers();
        const timeoutP = cMod.translateTextBatchStreaming(['Eng5'], 'T', {skipLanguageDetection: true, timeout: 100}, () => undefined);
        timeoutP.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(150);
        await expect(timeoutP).rejects.toThrow('翻译请求超时');
        vi.useRealTimers();
        throwOnPost = false;
        // Disconnect falls back to translateTextBatch transparently with remaining budget and isolates onSegment throws
        postedBefore = mockPort.postMessage.mock.calls.length;
        const discSegs: Array<[number, string]> = [];
        const discP = cMod.translateTextBatchStreaming(['Eng6', 'Eng7'], 'T', {skipLanguageDetection: true}, (i, t) => {
            discSegs.push([i, t]);
            if (i === 0) throw new Error('segment callback failed');
        });
        const discReq = await waitNextPostedRequest(postedBefore);
        // Simulate one segment received (and throwing in callback) before port disconnect
        clientPortMsg!({type: 'segment', requestId: discReq.requestId, index: 0, text: 'S0'});
        clientPortDisc!();
        await expect(discP).resolves.toEqual(['FB:Eng6', 'FB:Eng7']);
        expect(discSegs).toEqual([[0, 'S0'], [1, 'FB:Eng7']]);

        // Disconnect with insufficient remaining budget rejects with typed stream disconnected error
        postedBefore = mockPort.postMessage.mock.calls.length;
        const shortDiscP = cMod.translateTextBatchStreaming(['EngShort'], 'T', {skipLanguageDetection: true, timeout: 1500}, () => undefined);
        await waitNextPostedRequest(postedBefore);
        clientPortDisc!();
        await expect(shortDiscP).rejects.toThrow('流式翻译通道已断开');
        // Userscript env returns null from getOrCreateTranslationStreamPort -> falls back to translateTextBatch
        vi.stubEnv('BROWSER', 'userscript');
        expect(await cMod.translateTextBatchStreaming(['U1'], 'T', {skipLanguageDetection: true}, () => undefined)).toEqual(['FB:U1']);
        vi.unstubAllEnvs();

        // Empty origins or missing callback bypass port entirely and fall back to translateTextBatch
        expect(await cMod.translateTextBatchStreaming([], 'T', {skipLanguageDetection: true}, () => undefined)).toEqual([]);

        // Synchronous postMessage throw cleans up timer and active request
        throwOnPost = true;
        await expect(cMod.translateTextBatchStreaming(['SyncThrow'], 'T', {skipLanguageDetection: true}, () => undefined))
            .rejects.toThrow('port closed');
        throwOnPost = false;

        // Queued request reconnects onto a fresh port when old port disconnects while waiting for concurrency slot
        clientCfg.maxConcurrentTranslations = 1;
        postedBefore = mockPort.postMessage.mock.calls.length;
        const firstQueuedP = cMod.translateTextBatchStreaming(['Q1'], 'T', {skipLanguageDetection: true}, () => undefined);
        const secondQueuedP = cMod.translateTextBatchStreaming(['Q2'], 'T', {skipLanguageDetection: true}, () => undefined);
        const q1Req = await waitNextPostedRequest(postedBefore);
        postedBefore = mockPort.postMessage.mock.calls.length;
        clientPortDisc!();
        await expect(firstQueuedP).resolves.toEqual(['FB:Q1']);
        const q2Req = await waitNextPostedRequest(postedBefore);
        expect(q2Req.requestId).not.toBe(q1Req.requestId);
        clientPortMsg!({type: 'done', requestId: q2Req.requestId, result: ['重连成功']});
        await expect(secondQueuedP).resolves.toEqual(['重连成功']);

        // If connect becomes unavailable while queued after disconnect, sendStreamingPortRequest rejects cleanly without deadlocking queue
        postedBefore = mockPort.postMessage.mock.calls.length;
        const holdP = cMod.translateTextBatchStreaming(['Hold'], 'T', {skipLanguageDetection: true}, () => undefined);
        const unavailableP = cMod.translateTextBatchStreaming(['NoPort'], 'T', {skipLanguageDetection: true}, () => undefined);
        await waitNextPostedRequest(postedBefore);
        hasConnect = false;
        clientPortDisc!();
        await expect(holdP).resolves.toEqual(['FB:Hold']);
        await expect(unavailableP).rejects.toThrow('翻译流式通道不可用');
        hasConnect = true;
        clientCfg.maxConcurrentTranslations = 0;

        vi.doUnmock('webextension-polyfill');
        vi.doUnmock('@/src/services/config/store');
        vi.doUnmock('@/src/platform/storage/credentialContext');
        vi.resetModules();

        // 7. batchQueue ignores empty & duplicate streaming segments and handles multi-slot task remaining > 0
        const {document: domDoc2} = parseHTML('<!doctype html><html><head><title>EmptySeg</title></head><body></body></html>');
        vi.stubGlobal('document', domDoc2);
        vi.doMock('@/src/services/translation/client', () => ({
            translateText: vi.fn(async (t: string) => `T:${t}`),
            translateTextBatch: vi.fn(async (origins: string[]) => origins.map(t => `T:${t}`)),
            translateTextBatchStreaming: vi.fn(async (origins: string[], _c: string, _o: unknown, onSeg?: (i: number, t: string) => void) => {
                onSeg?.(0, '   '); // empty segment ignored!
                onSeg?.(0, `Final:${origins[0]}`); // multi-slot task remaining 2 -> 1 (covers remaining === 0 false!)
                onSeg?.(0, `Dup:${origins[0]}`); // duplicate segment ignored (covers received[localIdx] === undefined false!)
                onSeg?.(1, `Final:${origins[1]}`); // multi-slot task remaining 1 -> 0 -> resolves!
                return origins.map(t => `Final:${t}`);
            }),
        }));
        const bq = await import('@/src/features/full-page-translation/content/batchQueue');
        const snap2 = {
            service: 'openai', model: 'gpt-4o-mini', thinking: 'off', sourceLanguage: 'en', targetLanguage: 'zh-Hans',
            excludedLanguages: [], useCache: true, enableAIContext: false, enableNativeBatch: false,
            aiMultiSegmentEnabled: true, aiMultiSegmentMaxSegments: 6, aiMultiSegmentMaxCharacters: 4000,
            aiProgressiveStreaming: true, glossaryRevision: 'rev-1', glossaryIds: [], compositeConnectionFingerprint: '',
        } as never;
        const art = domDoc2.createElement('article');
        const elW = Array.from({length: 8}, (_, i) => {
            const p = domDoc2.createElement('p');
            p.textContent = `W${i}`;
            return p;
        });
        const elA = domDoc2.createElement('p'); elA.textContent = 'A';
        const elB = domDoc2.createElement('p'); elB.textContent = 'B';
        art.append(...elW, elA, elB);
        domDoc2.body.append(art);
        vi.useFakeTimers();
        const s2 = {} as never;
        // Advance past initial 4 progressive waves [2, 2, 2, 2] so wave 4 has cap 6 and packs ['A1','A2'] + ['B'] together
        const warmup: Array<Promise<string[]>> = [];
        for (let w = 0; w < 4; w++) {
            warmup.push(bq.enqueueTranslationBatchTask([`W${w * 2}`], snap2, undefined, undefined, s2, elW[w * 2]));
            warmup.push(bq.enqueueTranslationBatchTask([`W${w * 2 + 1}`], snap2, undefined, undefined, s2, elW[w * 2 + 1]));
            await vi.advanceTimersByTimeAsync(40);
        }
        await Promise.all(warmup);
        const pA = bq.enqueueTranslationBatchTask(['A1', 'A2'], snap2, undefined, undefined, s2, elA);
        const pB = bq.enqueueTranslationBatchTask(['B'], snap2, undefined, undefined, s2, elB);
        await vi.advanceTimersByTimeAsync(40);
        expect(await Promise.all([pA, pB])).toEqual([['Final:A1', 'Final:A2'], ['Final:B']]);
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.doUnmock('@/src/services/translation/client');
        vi.resetModules();
        warnSpy.mockRestore();
    });

    it('Batch 2: compactBatch 跨 chunk 行缓冲、streaming 未知 pageContextId 恢复与视频字幕 pageContextId 复用', async () => {
        // 1. compactBatch split-chunk lines (including empty slice right before \n and split </think>)
        const emitted: Array<[number, string]> = [];
        const parser = createIncrementalJsonlSegmentParser(2, (i, t) => emitted.push([i, t]));
        parser.push('<th');
        parser.push('ink>long reasoning ');
        parser.push('still thinking </th');
        parser.push('ink>');
        parser.push('{"i":0,"t":"Split');
        parser.push(' line"}\n');
        parser.push('{"i":1,"t":"Sec');
        parser.push('ond"}');
        parser.push('\n');
        expect(parser.finish()).toEqual(['Split line', 'Second']);
        expect(emitted).toEqual([[0, 'Split line'], [1, 'Second']]);

        // Single partial chunk and multi-chunk without newline flushed in finish()
        const emitted2: Array<[number, string]> = [];
        const parser2 = createIncrementalJsonlSegmentParser(1, (i, t) => emitted2.push([i, t]));
        parser2.push('{"i":0,"t":"NoThink"}');
        expect(parser2.finish()).toEqual(['NoThink']);
        expect(emitted2).toEqual([[0, 'NoThink']]);

        const emitted3: Array<[number, string]> = [];
        const parser3 = createIncrementalJsonlSegmentParser(1, (i, t) => emitted3.push([i, t]));
        parser3.push('{"i":0,');
        parser3.push('"t":"MultiPart"}');
        expect(parser3.finish()).toEqual(['MultiPart']);
        expect(emitted3).toEqual([[0, 'MultiPart']]);

        // Whitespace-only trailing chunk after complete lines is ignored cleanly
        const parser4 = createIncrementalJsonlSegmentParser(1);
        parser4.push('{"i":0,"t":"Trimmed"}\n   ');
        expect(parser4.finish()).toEqual(['Trimmed']);

        // Clean privacy block-mode preflight bypass with streaming compact batch (covers providerTransport.ts restoreSlot bypass)
        const {createTranslationBroker} = await import('@/src/services/translation/broker');
        const {
            TRANSLATION_SEGMENT_OBSERVER: freshSegObs,
            TRANSLATION_STREAM_OBSERVER: freshStreamObs,
        } = await import('@/src/services/translation/types');
        const {servicesType, resolveConfiguredModel} = await import('@/src/core/config/catalog');
        const {Config: BlockConfig} = await import('@/src/core/config/model');
        const blockCfg = Object.assign(new BlockConfig(), {
            service: 'openai',
            from: 'en',
            to: 'zh-Hans',
            useCache: false,
            privacyProtection: {enabled: true, mode: 'block' as const, categories: ['email' as const]},
        });
        blockCfg.model.openai = 'gpt-4o';
        const blockBroker = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => blockCfg,
            providers: {
                openai: async (req) => {
                    const obs = (req as unknown as Record<PropertyKey, unknown>)[freshStreamObs] as ((delta: string) => void) | undefined;
                    obs?.('{"i":0,"t":"甲"}\n{"i":1,"t":"乙"}\n');
                    return '{"i":0,"t":"甲"}\n{"i":1,"t":"乙"}';
                },
            },
            cache: {get: async () => null, set: async () => true, clear: async () => {}, cleanup: async () => {}},
            serviceTypes: servicesType,
            endpointResolver: {resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://fixture.invalid/v1'}), aiSdkTransportProfile: 'fixture'},
            promptBuilder: {buildPageSummaryPrompt: text => text, buildPageSummarySystemPrompt: () => 'fixture'},
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: () => ({sourceLanguage: 'en', targetLanguage: 'zh-Hans'}),
            resolveConfiguredModel,
            buildTranslationCacheKey: identity => JSON.stringify(identity),
            logger: {warn: vi.fn()},
        });
        const blockStreamed: Array<[number, string]> = [];
        const blockMsg = {origin: ['Clean alpha text.', 'Clean beta text.'], aiMultiSegment: true, useCache: false};
        Object.defineProperty(blockMsg, freshSegObs, {
            value: (index: number, text: string) => blockStreamed.push([index, text]),
        });
        expect(await blockBroker.translateWithCache(blockMsg)).toEqual(['甲', '乙']);
        expect(blockStreamed).toEqual([[0, '甲'], [1, '乙']]);

        // Direct providerTransport invocation without abortSignal (covers providerTransport.ts:167)
        const {createBrokerProviderTransport} = await import('@/src/services/translation/broker/providerTransport');
        const {createTranslationRequestScheduler} = await import('@/src/services/translation/requestScheduler');
        const {createTranslationProviderConfigSnapshot} = await import('@/src/services/translation/requestSnapshot');
        const transport = createBrokerProviderTransport({
            deps: {
                ready: Promise.resolve(),
                getConfig: () => blockCfg,
                providers: {openai: async () => 'direct-ok'},
                cache: {get: async () => null, set: async () => true, clear: async () => {}, cleanup: async () => {}},
                serviceTypes: servicesType,
                endpointResolver: {resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://fixture.invalid/v1'}), aiSdkTransportProfile: 'fixture'},
                promptBuilder: {buildPageSummaryPrompt: text => text, buildPageSummarySystemPrompt: () => 'fixture'},
                getMissingCredentialMessage: () => null,
                getTranslationLanguages: () => ({sourceLanguage: 'en', targetLanguage: 'zh-Hans'}),
                resolveConfiguredModel,
                buildTranslationCacheKey: identity => JSON.stringify(identity),
            },
            now: () => Date.now(),
            requestScheduler: createTranslationRequestScheduler(() => blockCfg),
            identity: {getSelectedModel: () => 'gpt-4o', getEffectiveRequestModel: () => 'gpt-4o'},
            quotaDigest: () => 'q',
            telemetry: {
                collectRouteAttempt: () => undefined,
                addUpstreamElapsed: () => undefined,
                persistModelUsage: async () => undefined,
            } as never,
        });
        const snap = createTranslationProviderConfigSnapshot(blockCfg);
        expect(await transport.callProviderWithinDeadline({
            config: snap,
            service: 'openai',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            enableAIContext: false,
            nativeBatchEnabled: false,
            thinking: false,
            subtitleContextEnabled: false,
            acceptUnchangedResult: false,
            trace: {upstreamCalls: 0, upstreamElapsedMs: 0, shared: false, routeAttempts: [], privacyActivityGeneration: 0},
        } as never, {origin: 'hello', requestTimeoutMs: 5_000})).toBe('direct-ok');

        // 2. Client streaming unknown-pageContextId recovery + translateVideoText pageContextId reuse
        vi.resetModules();
        const {Config} = await import('@/src/core/config/model');
        const mockCfg = new Config();
        mockCfg.service = 'openai';
        mockCfg.videoService = 'openai';
        mockCfg.model.openai = 'gpt-4o';
        mockCfg.maxConcurrentTranslations = 1;
        mockCfg.enableAIContext = true;
        mockCfg.useCache = true;
        mockCfg.from = 'en';
        mockCfg.to = 'zh-Hans';
        const longCtx = 'Video and page context '.repeat(20);
        const expectedId = sha256Hex(longCtx).slice(0, 16);
        const videoMessages: Array<Record<string, unknown>> = [];
        const portPayloads: Array<Record<string, unknown>> = [];
        let portMsgListener: ((event: unknown) => void) | undefined;
        let portDisconnected: (() => void) | undefined;
        let failFirstIdOnlyStream = true;
        const fakePort = {
            postMessage(raw: Record<string, unknown>) {
                if (raw.type === 'translate') {
                    const msg = raw.message as Record<string, unknown>;
                    portPayloads.push(msg);
                    queueMicrotask(() => {
                        if (failFirstIdOnlyStream && msg.pageContextId && !msg.pageContext) {
                            failFirstIdOnlyStream = false;
                            const listener = portMsgListener;
                            listener?.({
                                type: 'error',
                                requestId: raw.requestId,
                                error: {
                                    marker: 'fluentread-translation-error-v1',
                                    message: 'unknown ctx',
                                    kind: 'bad-request',
                                    retryable: true,
                                    code: 'TRANSLATION_PAGE_CONTEXT_UNKNOWN',
                                },
                            });
                            portDisconnected?.();
                            return;
                        }
                        const origins = msg.origin as string[];
                        origins.forEach((text, i) => portMsgListener?.({type: 'segment', requestId: raw.requestId, index: i, text: `S:${text}`}));
                        portMsgListener?.({type: 'done', requestId: raw.requestId, result: origins.map(t => `S:${t}`)});
                    });
                }
            },
            onMessage: {addListener(fn: (event: unknown) => void) { portMsgListener = fn; }},
            onDisconnect: {addListener(fn: () => void) { portDisconnected = fn; }},
        };
        vi.doMock('webextension-polyfill', () => ({
            default: {
                runtime: {
                    connect: () => fakePort,
                    sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
                        videoMessages.push(msg);
                        return `V:${String(msg.origin)}`;
                    }),
                },
            },
        }));
        vi.doMock('@/src/services/config/store', () => ({
            config: mockCfg,
            requestConfigCountIncrement: vi.fn(async () => 1),
        }));
        vi.doMock('@/src/services/translation/context', () => ({
            getPageTranslationContext: vi.fn(async () => longCtx),
        }));
        vi.doMock('@/src/platform/storage/credentialContext', () => ({
            isTrustedCredentialStorageContext: () => false,
        }));
        const cMod = await import('@/src/services/translation/client');
        cMod.resetRegisteredPageContextIdsForTesting();
        // First video call piggybacks pageContext + pageContextId; second sends ONLY pageContextId!
        expect(await cMod.translateVideoText('Hello subtitle')).toBe('V:Hello subtitle');
        expect(await cMod.translateVideoText('Second subtitle')).toBe('V:Second subtitle');
        expect(videoMessages[0]).toMatchObject({priority: 'interactive', pageContext: longCtx, pageContextId: expectedId});
        expect(videoMessages[1]?.pageContext).toBeUndefined();
        expect(videoMessages[1]?.pageContextId).toBe(expectedId);
        // Streaming call hits stale SW memory (pageContextId only), recovers with full pageContext + pageContextId!
        const streamed: Array<[number, string]> = [];
        expect(await cMod.translateTextBatchStreaming(['P1', 'P2'], 'T', {skipLanguageDetection: true}, (i, t) => streamed.push([i, t])))
            .toEqual(['S:P1', 'S:P2']);
        expect(portPayloads[0]?.pageContext).toBeUndefined();
        expect(portPayloads[0]?.pageContextId).toBe(expectedId);
        expect(portPayloads[1]).toMatchObject({pageContext: longCtx, pageContextId: expectedId, priority: 'batch'});
        expect(streamed).toEqual([[0, 'S:P1'], [1, 'S:P2']]);
        portDisconnected?.();
        vi.doUnmock('webextension-polyfill');
        vi.doUnmock('@/src/services/config/store');
        vi.doUnmock('@/src/services/translation/context');
        vi.doUnmock('@/src/platform/storage/credentialContext');
        vi.resetModules();
    });

    it('2f. BG-01/BG-06/BG-11: interleaved UTF-8 SSE decoding, non-blocking abort with hanging cancel(), and no duplicate fallback emits', async () => {
        // 1. BG-01: two interleaved SSE streams splitting 3-byte Chinese UTF-8 characters across chunk boundaries
        const encoder = new TextEncoder();
        const makeUtf8Sse = (text: string) => {
            const raw = encoder.encode(`data: ${JSON.stringify({choices: [{delta: {content: text}}]})}\n\n`);
            const mid = Math.floor(raw.length / 2);
            let step = 0;
            const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (step === 0) {
                        step = 1;
                        controller.enqueue(raw.subarray(0, mid));
                    } else if (step === 1) {
                        step = 2;
                        controller.enqueue(raw.subarray(mid));
                    } else {
                        controller.close();
                    }
                },
            });
            return new Response(stream, {status: 200, headers: {'content-type': 'text/event-stream'}});
        };
        const cfgStream = Object.freeze({
            ...createTranslationProviderConfigSnapshot(normalizeConfig({
                service: 'openai',
                token: {openai: 'sk-test'},
                model: {openai: 'gpt-4o-mini'},
            })),
            [TRANSLATION_COMPACT_BATCH]: true as const,
            [TRANSLATION_COMPACT_BATCH_STREAM]: true as const,
        });
        const chineseA = '中文第一条测试内容😀';
        const chineseB = '日本語と한국어テスト🚀';
        let fetchCount = 0;
        vi.stubGlobal('fetch', vi.fn(async () => (++fetchCount === 1 ? makeUtf8Sse(chineseA) : makeUtf8Sse(chineseB))));
        const [resA, resB] = await Promise.all([
            translateOpenAICompatible(attachTranslationProviderConfig({
                origin: JSON.stringify(['a']),
                serviceOverride: 'openai',
                [TRANSLATION_STREAM_OBSERVER]: () => undefined,
            }, cfgStream), standaloneOpenAIExecution),
            translateOpenAICompatible(attachTranslationProviderConfig({
                origin: JSON.stringify(['b']),
                serviceOverride: 'openai',
                [TRANSLATION_STREAM_OBSERVER]: () => undefined,
            }, cfgStream), standaloneOpenAIExecution),
        ]);
        expect(resA).toBe(chineseA);
        expect(resB).toBe(chineseB);
        vi.unstubAllGlobals();

        // 2. BG-06: readSseEvents aborts promptly when cancel() returns a never-resolving Promise and releases lock
        const {readSseEvents} = await import('@/src/providers/translation/aiSse');
        const hangStream = new ReadableStream<Uint8Array>({
            start() {},
            cancel() {
                return new Promise<void>(() => undefined);
            },
        });
        const hangResponse = new Response(hangStream, {status: 200, headers: {'content-type': 'text/event-stream'}});
        const controller = new AbortController();
        const readPromise = readSseEvents(hangResponse, controller.signal, () => undefined);
        controller.abort();
        await expect(readPromise).rejects.toMatchObject({name: 'AbortError'});
        expect(hangStream.locked).toBe(false);

        // 3. BG-11: streaming JSONL emits each segment once; JSON array fallback also emits each segment once
        const seen: Array<[number, string]> = [];
        const parser = createIncrementalJsonlSegmentParser(3, (index, text) => seen.push([index, text]));
        parser.push('{"i":0,"t":"甲"}\n');
        parser.push('{"i":1,"t":"乙"}\n');
        expect(seen).toEqual([[0, '甲'], [1, '乙']]);
        parser.push('{"i":2,"t":"丙"}');
        expect(parser.finish()).toEqual(['甲', '乙', '丙']);
        expect(seen).toEqual([[0, '甲'], [1, '乙'], [2, '丙']]);

        const fallbackSeen: Array<[number, string]> = [];
        const fbParser = createIncrementalJsonlSegmentParser(2, (index, text) => fallbackSeen.push([index, text]));
        // Pretty-printed JSON array: line `[1, "乙"]` parses during streaming while `[0, "甲"],` does not;
        // finish() falls back to parseCompactBatch and must emit only missing index 0 (no duplicate index 1).
        fbParser.push('[\n  [0, "甲"],\n  [1, "乙"]\n]');
        expect(fbParser.finish()).toEqual(['甲', '乙']);
        expect(fallbackSeen).toEqual([[1, '乙'], [0, '甲']]);
    });

    it('2g. [P2-06] streaming recovery budget guard, language detection evidence dedup, malformed fallback, recovery disconnect, aiSse post-read abort & scheduler deadline', async () => {
        // 1. aiSse.ts:85 — post-read signal.aborted check throws abortErrorFromSignal
        const {readSseEvents} = await import('@/src/providers/translation/aiSse');
        const lateAbortSignal = {
            aborted: false,
            reason: new DOMException('post-read abort', 'AbortError'),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        } as unknown as AbortSignal;
        const sseResp = new Response(null, {status: 200, headers: {'content-type': 'text/event-stream'}});
        Object.defineProperty(sseResp, 'body', {
            get: () => ({
                getReader: () => ({
                    read: async () => {
                        (lateAbortSignal as {aborted: boolean}).aborted = true;
                        return {done: false, value: new TextEncoder().encode('data: x\n\n')};
                    },
                    cancel: vi.fn(async () => undefined),
                    releaseLock: vi.fn(),
                }),
            }),
        });
        await expect(readSseEvents(sseResp, lateAbortSignal, () => undefined)).rejects.toMatchObject({name: 'AbortError'});

        // 2. providerTransport.ts:325-326 — TranslationRequestSchedulerDeadlineError maps to TranslationProviderDeadlineError
        const {createBrokerProviderTransport} = await import('@/src/services/translation/broker/providerTransport');
        const {createTranslationRequestScheduler, TranslationRequestSchedulerDeadlineError} = await import('@/src/services/translation/requestScheduler');
        const {TranslationProviderDeadlineError} = await import('@/src/services/translation/requestDeadline');
        const {Config: TransportConfig} = await import('@/src/core/config/model');
        const {resolveConfiguredModel} = await import('@/src/core/config/catalog');
        const tCfg = Object.assign(new TransportConfig(), {service: 'openai', from: 'en', to: 'zh-Hans', useCache: false});
        tCfg.model.openai = 'gpt-4o';
        const sched = createTranslationRequestScheduler(() => tCfg);
        vi.spyOn(sched, 'schedule').mockRejectedValueOnce(new TranslationRequestSchedulerDeadlineError());
        const transport = createBrokerProviderTransport({
            deps: {
                ready: Promise.resolve(),
                getConfig: () => tCfg,
                providers: {openai: async () => 'never'},
                cache: {get: async () => null, set: async () => true, clear: async () => {}, cleanup: async () => {}},
                serviceTypes: servicesType,
                endpointResolver: {resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://fixture.invalid/v1'}), aiSdkTransportProfile: 'fixture'},
                promptBuilder: {buildPageSummaryPrompt: text => text, buildPageSummarySystemPrompt: () => 'fixture'},
                getMissingCredentialMessage: () => null,
                getTranslationLanguages: () => ({sourceLanguage: 'en', targetLanguage: 'zh-Hans'}),
                resolveConfiguredModel,
                buildTranslationCacheKey: identity => JSON.stringify(identity),
            },
            now: () => Date.now(),
            requestScheduler: sched,
            identity: {getSelectedModel: () => 'gpt-4o', getEffectiveRequestModel: () => 'gpt-4o'},
            quotaDigest: () => 'q',
            telemetry: {
                collectRouteAttempt: () => undefined,
                addUpstreamElapsed: () => undefined,
                persistModelUsage: async () => undefined,
            } as never,
        });
        await expect(transport.callProviderWithinDeadline({
            config: createTranslationProviderConfigSnapshot(tCfg),
            service: 'openai',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            enableAIContext: false,
            nativeBatchEnabled: false,
            thinking: false,
            subtitleContextEnabled: false,
            acceptUnchangedResult: false,
            trace: {upstreamCalls: 0, upstreamElapsedMs: 0, shared: false, routeAttempts: [], privacyActivityGeneration: 0},
        } as never, {origin: 'hello', requestTimeoutMs: 5_000})).rejects.toBeInstanceOf(TranslationProviderDeadlineError);

        // 3. client.ts: language detection dedup (772-784), malformed fallback (830-834), [P2-06] recovery budget guard,
        //    and recovery stream disconnect fallback / non-disconnect rethrow (882-883)
        vi.resetModules();
        const {Config} = await import('@/src/core/config/model');
        const mockCfg = new Config();
        mockCfg.service = 'openai';
        mockCfg.model.openai = 'gpt-4o';
        mockCfg.enableAIContext = true;
        mockCfg.useCache = true;
        mockCfg.from = 'en';
        mockCfg.to = 'zh-Hans';
        const longCtx = 'Shared streaming recovery context '.repeat(20);
        let portMsg: ((ev: unknown) => void) | undefined;
        let portDisc: (() => void) | undefined;
        let mode: 'lang-ok' | 'malformed-fb' | 'recover-disconnect-ok' | 'recover-err' | 'recover-expired' = 'lang-ok';
        let streamCalls = 0;
        const fakePort = {
            postMessage(raw: Record<string, unknown>) {
                if (raw.type !== 'translate') return;
                const msg = raw.message as Record<string, unknown>;
                const origins = msg.origin as string[];
                streamCalls += 1;
                queueMicrotask(() => {
                    if (mode === 'malformed-fb') {
                        portDisc?.();
                        return;
                    }
                    if (mode === 'recover-expired' && msg.pageContextId && !msg.pageContext) {
                        vi.setSystemTime(Date.now() + 20_000);
                        portMsg?.({
                            type: 'error',
                            requestId: raw.requestId,
                            error: {
                                marker: 'fluentread-translation-error-v1',
                                message: 'unknown ctx expired',
                                kind: 'bad-request',
                                retryable: true,
                                code: TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
                            },
                        });
                        return;
                    }
                    if ((mode === 'recover-disconnect-ok' || mode === 'recover-err') && msg.pageContextId && !msg.pageContext) {
                        portMsg?.({
                            type: 'error',
                            requestId: raw.requestId,
                            error: {
                                marker: 'fluentread-translation-error-v1',
                                message: 'unknown ctx',
                                kind: 'bad-request',
                                retryable: true,
                                code: TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
                            },
                        });
                        return;
                    }
                    if (mode === 'recover-disconnect-ok' && msg.pageContext) {
                        portDisc?.();
                        return;
                    }
                    if (mode === 'recover-err' && msg.pageContext) {
                        portMsg?.({
                            type: 'error',
                            requestId: raw.requestId,
                            error: {
                                marker: 'fluentread-translation-error-v1',
                                message: 'recovery hard failure',
                                kind: 'network',
                                retryable: false,
                            },
                        });
                        return;
                    }
                    origins.forEach((text, i) => portMsg?.({type: 'segment', requestId: raw.requestId, index: i, text: `S:${text}`}));
                    portMsg?.({type: 'done', requestId: raw.requestId, result: origins.map(t => `S:${t}`)});
                });
            },
            onMessage: {addListener(fn: (ev: unknown) => void) { portMsg = fn; }},
            onDisconnect: {addListener(fn: () => void) { portDisc = fn; }},
        };
        vi.doMock('webextension-polyfill', () => ({
            default: {
                runtime: {
                    connect: () => fakePort,
                    sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
                        if (mode === 'malformed-fb') return ['only-one-when-two-expected'];
                        const origins = msg.origin as string[];
                        return Array.isArray(origins) ? origins.map(t => `FB:${t}`) : `FB:${String(origins)}`;
                    }),
                },
            },
        }));
        vi.doMock('@/src/services/config/store', () => ({
            config: mockCfg,
            requestConfigCountIncrement: vi.fn(async () => 1),
        }));
        vi.doMock('@/src/platform/storage/credentialContext', () => ({
            isTrustedCredentialStorageContext: () => false,
        }));
        const cMod = await import('@/src/services/translation/client');
        cMod.resetRegisteredPageContextIdsForTesting();

        // 3a. Language detection runs with duplicate origins (covers evidenceByText hit/miss)
        mode = 'lang-ok';
        const langRes = await cMod.translateTextBatchStreaming(
            ['Hello world from browser', 'Hello world from browser', 'Another English line'],
            'Title',
            {pageContext: longCtx, documentBatch: true, maxRetries: 0, priority: 'interactive'},
            () => undefined,
        );
        expect(langRes).toHaveLength(3);

        // 3b. Malformed batch fallback rejects
        mode = 'malformed-fb';
        await expect(cMod.translateTextBatchStreaming(
            ['First line', 'Second line'],
            'Title',
            {skipLanguageDetection: true, pageContext: longCtx},
            () => undefined,
        )).rejects.toThrow('批量翻译返回格式异常');

        // 3c. Recovery stream disconnects -> falls back to batch
        mode = 'recover-disconnect-ok';
        expect(await cMod.translateTextBatchStreaming(
            ['Rec disc 1', 'Rec disc 2'],
            'Title',
            {skipLanguageDetection: true, pageContext: longCtx},
            () => undefined,
        )).toEqual(['FB:Rec disc 1', 'FB:Rec disc 2']);

        // 3d. Recovery stream throws non-disconnect error -> rethrows
        mode = 'recover-err';
        await expect(cMod.translateTextBatchStreaming(
            ['Rec err 1'],
            'Title',
            {skipLanguageDetection: true, pageContext: longCtx},
            () => undefined,
        )).rejects.toThrow('recovery hard failure');

        // 3e. [P2-06] Recovery skipped when elapsed time leaves <= TRANSLATION_RESPONSE_GRACE_MS + 1_000
        mode = 'lang-ok';
        await cMod.translateTextBatchStreaming(
            ['Register ctx first'],
            'Title',
            {skipLanguageDetection: true, pageContext: longCtx},
            () => undefined,
        );
        vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
        try {
            mode = 'recover-expired';
            const beforeExpired = streamCalls;
            await expect(cMod.translateTextBatchStreaming(
                ['Expired recovery'],
                'Title',
                {skipLanguageDetection: true, pageContext: longCtx, timeout: 10_000},
                () => undefined,
            )).rejects.toThrow('unknown ctx expired');
            expect(streamCalls).toBe(beforeExpired + 1);
        } finally {
            vi.useRealTimers();
        }
        portDisc?.();
        vi.doUnmock('webextension-polyfill');
        vi.doUnmock('@/src/services/config/store');
        vi.doUnmock('@/src/platform/storage/credentialContext');
        vi.resetModules();
    });
});
