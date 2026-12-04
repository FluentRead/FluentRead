import vm from 'node:vm';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {getErrorMessage, installZoteroRuntimeCompat, isAbortError, isTimeoutError, resolveZoteroLocale, zoteroText} from '../integrations/zotero/compat';
import {createZoteroTranslator, parseZoteroGlossary, testZoteroTranslationConnection} from '../integrations/zotero/translation';
import {
    appendGlossaryEntry,
    applyServiceSelection,
    defaultSettings,
    defaultTargetLanguageForLocale,
    detectSmartTargetLanguage,
    GLOSSARY_DOMAIN_PRESETS,
    mergeGlossaryPreset,
    normalizeCompatibleEndpoint,
    normalizeSettings,
    parsePageRangeInput,
    validatePageRangeInput,
} from '../integrations/zotero/settings';
import {formatServiceDisplayName, ZOTERO_SERVICE_GROUPS, ZOTERO_SERVICES} from '../integrations/zotero/serviceCatalog';
import {translationCacheKey, ZoteroTextTranslationCache} from '../integrations/zotero/translationCache';
import type {TranslationSettings} from '../integrations/zotero/contracts';
import type {RuntimeFetch} from '../src/platform/http/runtime';

const response = (text: string) => new Response(JSON.stringify({choices: [{message: {role: 'assistant', content: text}, finish_reason: 'stop'}]}));
const settings = (extra: Partial<TranslationSettings> = {}): TranslationSettings => ({...defaultSettings, ...extra});
const compatible = (extra: Partial<TranslationSettings> = {}) => settings({service: 'compatible', endpoint: 'https://model.example/v1', model: 'academic-model', apiKey: 'private-test-key', ...extra});
const signal = () => new AbortController().signal;
const body = (init?: RequestInit) => JSON.parse(String(init?.body));
const microsoft = (transform: (source: string) => string): RuntimeFetch => async (_url, init) => new Response(JSON.stringify(
    (body(init) as string[]).map(text => ({translations: [{text: transform(text)}]})),
));
afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals();});

describe('Zotero runtime compat and cross-realm helpers', () => {
    it('installs idempotent Promise.withResolvers and AbortSignal.any polyfills for Zotero 7 (Firefox 115 ESR)', async () => {
        const MockPromise = function MockPromise<T>(
            executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: unknown) => void) => void,
        ) {
            return new Promise<T>(executor);
        } as unknown as typeof Promise & {withResolvers?: typeof Promise.withResolvers};
        const MockAbortSignal = {} as typeof AbortSignal & {any?: typeof AbortSignal.any};
        const target: Record<string, unknown> = {
            Promise: MockPromise,
            AbortSignal: MockAbortSignal,
            AbortController,
        };
        expect(MockPromise.withResolvers).toBeUndefined();
        expect(MockAbortSignal.any).toBeUndefined();

        installZoteroRuntimeCompat(target);
        const withResolvers = MockPromise.withResolvers;
        expect(typeof withResolvers).toBe('function');
        const deferred = MockPromise.withResolvers!<string>();
        deferred.resolve('ok');
        expect(await deferred.promise).toBe('ok');

        const any = MockAbortSignal.any;
        expect(typeof any).toBe('function');
        const a = new AbortController();
        const b = new AbortController();
        const combined = MockAbortSignal.any!([a.signal, b.signal]);
        expect(combined.aborted).toBe(false);
        b.abort(new Error('stopped'));
        expect(combined.aborted).toBe(true);
        expect((combined.reason as Error).message).toBe('stopped');

        const alreadyAborted = MockAbortSignal.any!([b.signal, a.signal]);
        expect(alreadyAborted.aborted).toBe(true);
        // Calling a second time is idempotent and keeps the installed functions.
        installZoteroRuntimeCompat(target);
        expect(MockPromise.withResolvers).toBe(withResolvers);
        expect(MockAbortSignal.any).toBe(any);
    });

    it('detects cross-realm Error, AbortError, and TimeoutError from node:vm sandboxes', () => {
        const realmError = vm.runInNewContext('new Error("cross-realm failure")');
        const realmAbort = vm.runInNewContext('Object.assign(new Error("aborted"), {name: "AbortError"})');
        const realmTimeout = vm.runInNewContext('Object.assign(new Error("timed out"), {name: "TimeoutError"})');
        expect(realmError instanceof Error).toBe(false);
        expect(getErrorMessage(realmError, 'fallback')).toBe('cross-realm failure');
        expect(getErrorMessage({}, 'fallback')).toBe('fallback');
        expect(isAbortError(realmAbort)).toBe(true);
        expect(isAbortError(realmError)).toBe(false);
        expect(isTimeoutError(realmTimeout)).toBe(true);
        expect(resolveZoteroLocale(undefined)).toBe('zh');
        expect(resolveZoteroLocale('zh-CN')).toBe('zh');
        expect(resolveZoteroLocale('en-US')).toBe('en');
        expect(zoteroText('zh', '中文', 'English')).toBe('中文');
        expect(zoteroText('en', '中文', 'English')).toBe('English');
    });
});

describe('Zotero settings and endpoint trust boundary', () => {
    it.each(['https://user:secret@example.com/v1', 'https://example.com/v1?key=private', 'https://example.com/#secret',
        'http://example.com/v1', 'file:///tmp/api', 'javascript:alert(1)', 'not-url'])('rejects unsafe endpoint without reflecting it: %s', value => {
        expect(() => normalizeCompatibleEndpoint(value)).toThrow();
        expect(normalizeSettings({endpoint: value}).endpoint).toBe('');
    });
    it.each([
        ['https://model.example', 'https://model.example/v1/chat/completions'],
        ['https://model.example/v1/', 'https://model.example/v1/chat/completions'],
        ['http://127.0.0.1:11434/v1', 'http://127.0.0.1:11434/v1/chat/completions'],
        ['http://[::1]:8080/chat/completions', 'http://[::1]:8080/chat/completions'],
        ['http://localhost:8080/custom', 'http://localhost:8080/custom'],
    ])('accepts secure or local endpoint %s', (value, expected) => expect(normalizeCompatibleEndpoint(value)).toBe(expected));
    it('normalizes only bounded explicit fields and never trusts prototype data', () => {
        expect(normalizeSettings(null)).toEqual(defaultSettings);
        expect(normalizeSettings({sourceLanguage: 'xx-TEST', targetLanguage: 'auto', service: 'other', model: ' m ', autoOpen: false,
            output: 'translated', apiKey: ' x ', glossary: ' s = t ', thinkingEffort: 'high', pdfPresentation: 'readable'})).toEqual({
            ...defaultSettings, sourceLanguage: 'xx-TEST', model: 'm', autoOpen: false,
            output: 'translated', apiKey: 'x', glossary: 's = t', thinkingEffort: 'high', pdfPresentation: 'readable',
        });
        expect(normalizeSettings({thinkingEffort: 'invalid' as never, pdfPresentation: 'other' as never})).toMatchObject({
            thinkingEffort: 'auto', pdfPresentation: 'layout',
        });
        expect(normalizeSettings({sourceLanguage: 'invalid source language', targetLanguage: 'en', glossary: 'a'.repeat(30_000)}).glossary).toHaveLength(20_000);
        expect(defaultSettings.apiKey).toBe('');
        expect(normalizeSettings(Object.create({service: 'compatible', apiKey: 'inherited'}))).toEqual(defaultSettings);
    });
    it('maps Zotero locales to default target languages', () => {
        expect(defaultTargetLanguageForLocale(undefined)).toBe('zh-Hans');
        expect(defaultTargetLanguageForLocale('zh-CN')).toBe('zh-Hans');
        expect(defaultTargetLanguageForLocale('zh-TW')).toBe('zh-Hant');
        expect(defaultTargetLanguageForLocale('en-US')).toBe('en');
        expect(defaultTargetLanguageForLocale('ja')).toBe('ja');
        expect(defaultTargetLanguageForLocale('ko-KR')).toBe('ko');
        expect(defaultTargetLanguageForLocale('fr-FR')).toBe('fr');
        expect(defaultTargetLanguageForLocale('de-DE')).toBe('de');
        expect(defaultTargetLanguageForLocale('es-ES')).toBe('es');
        expect(defaultTargetLanguageForLocale('ru-RU')).toBe('ru');
    });
    it('parses strict literal glossary data including empty do-not-translate targets and short acronyms', () => {
        expect(parseZoteroGlossary('# comment\nTransformer = 变换器\nattention\t注意力\n')).toEqual([
            {source: 'Transformer', target: '变换器', caseSensitive: false}, {source: 'attention', target: '注意力', caseSensitive: false},
        ]);
        expect(parseZoteroGlossary('BERT =\nCUDA = \nPyTorch =')).toEqual([
            {source: 'BERT', target: '', caseSensitive: true},
            {source: 'CUDA', target: '', caseSensitive: true},
            {source: 'PyTorch', target: '', caseSensitive: false},
        ]);
        expect(() => parseZoteroGlossary('missing delimiter')).toThrow('原词');
        expect(() => parseZoteroGlossary('= targetOnly')).toThrow('原词');
        expect(() => parseZoteroGlossary(Array.from({length: 501}, (_, i) => `source${i} = target`).join('\n'))).toThrow('500');
    });
});

describe('Zotero translation uses shared protocols', () => {
    it('preserves glossary spelling including do-not-translate entries in Microsoft translation and uses a credential-free fixed endpoint', async () => {
        const fetch = vi.fn(microsoft(source => source.replace(' learns', ' 学习')));
        const translator = createZoteroTranslator(settings({glossary: 'Transformer = 变换器\nBERT ='}), {fetch});
        expect(await translator.selection('Transformer and BERT learns', signal())).toBe('变换器 and BERT 学习');
        const [url, init] = fetch.mock.calls[0];
        expect(String(url)).toContain('https://edge.microsoft.com/translate/translatetext');
        expect(init).toMatchObject({credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error'});
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
    });
    it('falls back to single-segment requests when Microsoft batch returns mismatched length', async () => {
        const fetch = vi.fn(async (_url, init) => {
            const texts = body(init) as string[];
            if (texts.length > 1) return new Response(JSON.stringify([{translations: [{text: 'only-one'}]}]));
            return new Response(JSON.stringify([{translations: [{text: `译:${texts[0]}`}]}]));
        }) as unknown as RuntimeFetch;
        const result = await createZoteroTranslator(settings(), {fetch}).segments([
            {id: 0, source: 'First'}, {id: 1, source: 'Second'},
        ], {fileName: 'paper.pdf', signal: signal()});
        expect(result).toEqual(['译:First', '译:Second']);
        expect(fetch).toHaveBeenCalledTimes(3);
    });
    it('reports a Microsoft-specific error instead of API key invalid on HTTP 401/403', async () => {
        const fetch: RuntimeFetch = async () => new Response('denied', {status: 403});
        await expect(createZoteroTranslator(settings(), {fetch}).selection('Paper', signal())).rejects.toSatisfy((error: unknown) =>
            error instanceof Error && error.message.includes('微软公共翻译接口暂时拒绝访问') && !error.message.includes('API Key'));
    });
    it('freezes settings before async requests and resumes only missing document segments', async () => {
        const original = settings();
        const fetch = vi.fn(microsoft(text => `译文 ${text}`));
        const translator = createZoteroTranslator(original, {fetch});
        original.targetLanguage = 'fr';
        const segment = vi.fn(), progress = vi.fn();
        expect(await translator.segments([{id: 0, source: 'First sentence.'}, {id: 1, source: 'Second sentence.'}], {
            fileName: 'paper.pdf', signal: signal(), initialTranslations: ['已完成'], onSegment: segment, onProgress: progress,
        })).toEqual(['已完成', '译文 Second sentence.']);
        expect(String(fetch.mock.calls[0][0])).toContain('to=zh-Hans');
        expect(fetch.mock.calls.flatMap(([, init]) => body(init))).toEqual(['Second sentence.']);
        expect(segment).toHaveBeenCalledWith({id: 1, translation: '译文 Second sentence.'});
        expect(progress).toHaveBeenLastCalledWith({completed: 2, total: 2});
    });
    it('uses shared AI payload, preserves terms, respects exactEndpoint, and strips closed and unclosed reasoning', async () => {
        const fetch = vi.fn(async (_url, init) => {
            const prompt = body(init).messages.at(-1).content as string;
            const token = prompt.match(/__FRTERM_[a-z0-9_]+__/u)![0];
            return response(`<think>internal</think>${token} 学习<think>unclosed reasoning tail`);
        }) as unknown as RuntimeFetch;
        const translator = createZoteroTranslator(compatible({endpoint: 'http://localhost:8080/custom', glossary: 'Transformer = 变换器', thinkingEffort: 'high'}), {fetch});
        expect(await translator.selection('Transformer learns', signal())).toBe('变换器 学习');
        const [url, init] = vi.mocked(fetch).mock.calls[0];
        expect(String(url)).toBe('http://localhost:8080/custom');
        expect(body(init)).toMatchObject({model: 'academic-model', stream: false, reasoning_effort: 'high'});
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-test-key');
    });
    it('rejects output that consists solely of an unclosed <think> block', async () => {
        const fetch: RuntimeFetch = async () => response('<think>still thinking without answer');
        await expect(createZoteroTranslator(compatible(), {fetch}).selection('Paper', signal())).rejects.toThrow('有效译文');
    });
    it('normalizes non-standard OpenAI-compatible JSON quirks (numeric id, string created/usage, object reasoning)', async () => {
        const fetch: RuntimeFetch = async () => new Response(JSON.stringify({
            id: 12345,
            created: '1700000000',
            model: 'gateway-model',
            usage: {prompt_tokens: '10', completion_tokens: '20', total_tokens: '30'},
            choices: [{
                finish_reason: 'stop',
                message: {role: 'assistant', content: '规范译文', reasoning: {summary: 'hidden'}},
            }],
        }));
        expect(await createZoteroTranslator(compatible(), {fetch}).selection('Paper', signal())).toBe('规范译文');
    });
    it('rejects finish_reason length (retryable), content_filter, and refusal responses', async () => {
        await expect(createZoteroTranslator(compatible(), {
            fetch: async () => new Response(JSON.stringify({choices: [{finish_reason: 'length', message: {role: 'assistant', content: '截断'}}]})),
        }).selection('Paper', signal())).rejects.toMatchObject({code: 'OUTPUT_TRUNCATED', retryable: true});

        await expect(createZoteroTranslator(compatible(), {
            fetch: async () => new Response(JSON.stringify({choices: [{finish_reason: 'content_filter', message: {role: 'assistant', content: ''}}]})),
        }).selection('Paper', signal())).rejects.toMatchObject({code: 'CONTENT_FILTER', retryable: false});

        await expect(createZoteroTranslator(compatible(), {
            fetch: async () => new Response(JSON.stringify({choices: [{finish_reason: 'stop', message: {role: 'assistant', content: '', refusal: 'policy'}}]})),
        }).selection('Paper', signal())).rejects.toMatchObject({code: 'MODEL_REFUSAL', retryable: false});
    });
    it('bounds non-2xx error response reading to 64 KiB and cancels oversized error streams', async () => {
        let pulledChunks = 0;
        let canceled = false;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulledChunks++;
                controller.enqueue(new Uint8Array(32 * 1024).fill(65));
                if (pulledChunks >= 20) controller.close();
            },
            cancel() {canceled = true;},
        });
        const fetch: RuntimeFetch = async () => new Response(stream, {
            status: 500,
            headers: {'content-length': '99999999', 'content-encoding': 'gzip', 'content-type': 'text/plain'},
        });
        await expect(createZoteroTranslator(compatible(), {fetch}).selection('Paper', signal())).rejects.toMatchObject({statusCode: 500});
        expect(canceled).toBe(true);
        expect(pulledChunks).toBeLessThanOrEqual(3);
    });
    it('guards null-body statuses (204/205/304) and strips stale content-length/content-encoding in synthetic responses', async () => {
        const fetch204: RuntimeFetch = async () => new Response(null, {
            status: 204,
            headers: {'content-length': '42', 'content-encoding': 'gzip'},
        });
        await expect(createZoteroTranslator(compatible(), {fetch: fetch204}).selection('Paper', signal())).rejects.toSatisfy((error: unknown) =>
            error instanceof Error && !/null body status/iu.test(error.message));

        const fetchCompressedOk: RuntimeFetch = async () => new Response(JSON.stringify({
            id: 77,
            choices: [{finish_reason: 'stop', message: {role: 'assistant', content: '合成响应译文'}}],
        }), {
            status: 200,
            headers: {'content-type': 'application/json', 'content-length': '9999', 'content-encoding': 'gzip'},
        });
        expect(await createZoteroTranslator(compatible(), {fetch: fetchCompressedOk}).selection('Paper', signal())).toBe('合成响应译文');
    });
    it('surfaces a clear message when a compatible endpoint triggers redirect: error', async () => {
        const fetch: RuntimeFetch = async () => {throw new TypeError('Failed to fetch: unexpected redirect');};
        await expect(createZoteroTranslator(compatible(), {fetch}).selection('Paper', signal())).rejects.toMatchObject({
            code: 'REDIRECT_NOT_ALLOWED', retryable: false,
        });
    });
    it('strictly validates AI multi-segment results and automatically falls back to single segments with pageContext wired', async () => {
        const fetch = vi.fn(async (_url, init) => {
            const prompt = body(init).messages.at(-1).content as string;
            if (prompt.includes('___FLUENTREAD_')) return response('lost markers');
            const withoutContext = prompt.replace(/<webpage_context>[\s\S]*?<\/webpage_context>/u, '');
            return response(withoutContext.includes('Alpha sentence.') ? '阿尔法句。' : '贝塔句。');
        }) as unknown as RuntimeFetch;
        const result = await createZoteroTranslator(compatible(), {fetch}).segments([
            {id: 0, source: 'Alpha sentence.'}, {id: 1, source: 'Beta sentence.'},
        ], {fileName: 'paper.pdf', signal: signal()});
        expect(result).toEqual(['阿尔法句。', '贝塔句。']);
        expect(fetch).toHaveBeenCalledTimes(3);
        const sentPrompt = body(vi.mocked(fetch).mock.calls[0][1]).messages.at(-1).content as string;
        expect(sentPrompt).toContain('<webpage_context>');
    });
    it('uses one AI request for a valid ordered multi-segment response', async () => {
        const fetch = vi.fn(async (_url, init) => {
            const prompt = body(init).messages.at(-1).content as string;
            const packet = prompt.match(/___FLUENTREAD_([a-z0-9_-]+)_0_BEGIN___[\s\S]+?___FLUENTREAD_\1_1_END___/u)![0];
            return response(packet.replace('Alpha sentence.', '阿尔法句。').replace('Beta sentence.', '贝塔句。'));
        }) as unknown as RuntimeFetch;
        expect(await createZoteroTranslator(compatible(), {fetch}).segments([
            {id: 0, source: 'Alpha sentence.'}, {id: 1, source: 'Beta sentence.'},
        ], {fileName: 'paper.pdf', signal: signal()})).toEqual(['阿尔法句。', '贝塔句。']);
        expect(fetch).toHaveBeenCalledOnce();
    });
    it('supports connection testing with a tiny sample before parsing PDFs', async () => {
        const fetch = vi.fn(async () => response('你好')) as unknown as RuntimeFetch;
        expect(await testZoteroTranslationConnection(compatible({thinkingEffort: 'off'}), {fetch})).toBe('你好');
        expect(body(vi.mocked(fetch).mock.calls[0][1])).toMatchObject({reasoning_effort: 'none'});
    });
    it('rejects a lost glossary token rather than displaying broken terminology', async () => {
        await expect(createZoteroTranslator(compatible({glossary: 'Transformer = 变换器'}), {fetch: async () => response('lost token')})
            .selection('Transformer learns', signal())).rejects.toMatchObject({code: 'GLOSSARY_PLACEHOLDER_INVALID'});
    });
    it('masks credentials in provider failures', async () => {
        const fetch: RuntimeFetch = async () => new Response(JSON.stringify({error: {message: 'Rejected private-test-key'}}), {status: 401});
        await expect(createZoteroTranslator(compatible(), {fetch}).selection('Paper', signal())).rejects.toSatisfy((error: unknown) =>
            error instanceof Error && !error.message.includes('private-test-key') && error.message.length > 0);
    });
    it('keeps Microsoft rate limits and Retry-After available to the document retry budget', async () => {
        const fetch: RuntimeFetch = async () => new Response('upstream text is hidden', {status: 429, headers: {'Retry-After': '3'}});
        await expect(createZoteroTranslator(settings(), {fetch}).selection('Paper', signal())).rejects.toMatchObject({
            kind: 'rate-limit', statusCode: 429, retryable: true, retryAfterMs: 3000,
        });
    });
    it('fails locally for missing endpoint or model without sending text', async () => {
        const fetch = vi.fn();
        await expect(createZoteroTranslator(compatible({endpoint: ''}), {fetch}).selection('Paper', signal())).rejects.toThrow();
        await expect(createZoteroTranslator(compatible({model: ''}), {fetch}).selection('Paper', signal())).rejects.toThrow();
        expect(fetch).not.toHaveBeenCalled();
    });
    it('cancels a transport that ignores AbortSignal and observes its late rejection', async () => {
        let reject!: (error: Error) => void;
        const fetch = vi.fn(() => new Promise<Response>((_resolve, no) => {reject = no;}));
        const controller = new AbortController();
        const work = createZoteroTranslator(settings(), {fetch}).selection('Paper', controller.signal);
        const settled = expect(work).rejects.toMatchObject({name: 'AbortError'});
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        controller.abort();
        await settled;
        reject(new Error('late failure')); await Promise.resolve();
    });
    it('bounds a stalled request with its own deadline', async () => {
        vi.useFakeTimers();
        const fetch = vi.fn(() => new Promise<Response>(() => {}));
        const work = createZoteroTranslator(compatible(), {fetch, timeoutMs: 50}).selection('Paper', signal());
        const settled = expect(work).rejects.toMatchObject({kind: 'timeout'});
        await vi.advanceTimersByTimeAsync(51);
        await settled;
    });
    it('rejects canceled or oversized selections before sending', async () => {
        const fetch = vi.fn(); const controller = new AbortController(); controller.abort();
        const translator = createZoteroTranslator(settings(), {fetch});
        await expect(translator.selection('Paper', controller.signal)).rejects.toThrow();
        await expect(translator.selection(' ', signal())).rejects.toThrow('请选择');
        await expect(translator.selection('x'.repeat(30_001), signal())).rejects.toThrow('30000');
        expect(fetch).not.toHaveBeenCalled();
    });

    it('exposes 24 curated services across 3 groups and preserves per-service profiles across switches', () => {
        expect(ZOTERO_SERVICE_GROUPS.map(g => g.id)).toEqual(['free', 'ai', 'pro']);
        expect(ZOTERO_SERVICES).toHaveLength(24);
        expect(formatServiceDisplayName({service: 'free'}, 'zh-CN')).toBe('智能免费加速池');
        expect(formatServiceDisplayName({service: 'deepseek', model: 'deepseek-v4-pro'}, 'en-US', {includeModel: true})).toBe('DeepSeek · deepseek-v4-pro');

        const s1 = normalizeSettings({...defaultSettings, service: 'deepseek', model: 'deepseek-v4-pro', endpoint: 'https://proxy.example/v1', apiKey: 'k-ds'});
        const s2 = applyServiceSelection(s1, 'free');
        expect(s2.service).toBe('free');
        expect(s2.apiKey).toBe('');
        expect(s2.serviceProfiles?.deepseek).toMatchObject({model: 'deepseek-v4-pro', endpoint: 'https://proxy.example/v1/chat/completions'});

        const s3 = applyServiceSelection(s2, 'deepseek', 'k-ds');
        expect(s3.model).toBe('deepseek-v4-pro');
        expect(s3.endpoint).toBe('https://proxy.example/v1/chat/completions');
        expect(s3.apiKey).toBe('k-ds');

        // Translation cache key distinguishes model and translationStyle on preset AI services.
        const keyAcademic = translationCacheKey('Hello', {...defaultSettings, service: 'deepseek', model: 'deepseek-flash', translationStyle: 'academic'});
        const keyFluent = translationCacheKey('Hello', {...defaultSettings, service: 'deepseek', model: 'deepseek-flash', translationStyle: 'fluent'});
        const keyPro = translationCacheKey('Hello', {...defaultSettings, service: 'deepseek', model: 'deepseek-v4-pro', translationStyle: 'academic'});
        expect(keyAcademic).not.toBe(keyFluent);
        expect(keyAcademic).not.toBe(keyPro);
    });

    it('supports DeepSeek preset, Ollama local, Claude native, Gemini native, DeepL native batch, DeepLX, and Free Pool failover', async () => {
        // 1. DeepSeek preset uses official URL, default model, and academic system prompt.
        const dsFetch = vi.fn(async () => response('注意力机制')) as unknown as RuntimeFetch;
        expect(await createZoteroTranslator(settings({service: 'deepseek', apiKey: 'sk-ds', translationStyle: 'academic'}), {fetch: dsFetch}).selection('Attention mechanism', signal())).toBe('注意力机制');
        expect(String(vi.mocked(dsFetch).mock.calls[0][0])).toBe('https://api.deepseek.com/chat/completions');
        const dsPayload = body(vi.mocked(dsFetch).mock.calls[0][1]);
        expect(dsPayload.model).toBe('deepseek-flash');
        expect(dsPayload.messages[0].content).toContain('academic paper translator');

        // 2. Ollama local requires zero API key and defaults to 127.0.0.1:11434 + gemma3:4b.
        const ollamaFetch = vi.fn(async () => response('本地译文')) as unknown as RuntimeFetch;
        expect(await createZoteroTranslator(settings({service: 'ollama'}), {fetch: ollamaFetch}).selection('Local text', signal())).toBe('本地译文');
        expect(String(vi.mocked(ollamaFetch).mock.calls[0][0])).toBe('http://127.0.0.1:11434/v1/chat/completions');
        expect(body(vi.mocked(ollamaFetch).mock.calls[0][1]).model).toBe('gemma3:4b');

        // 3. Claude native Messages API.
        const claudeFetch = vi.fn(async () => new Response(JSON.stringify({
            type: 'message', stop_reason: 'end_turn', content: [{type: 'text', text: '克劳德译文'}],
        }))) as unknown as RuntimeFetch;
        expect(await createZoteroTranslator(settings({service: 'claude', apiKey: 'sk-ant', translationStyle: 'fluent'}), {fetch: claudeFetch}).selection('Scholarly prose', signal())).toBe('克劳德译文');
        expect(String(vi.mocked(claudeFetch).mock.calls[0][0])).toBe('https://api.anthropic.com/v1/messages');
        expect(new Headers(vi.mocked(claudeFetch).mock.calls[0][1]?.headers).get('x-api-key')).toBe('sk-ant');

        // 4. Gemini native generateContent API.
        const geminiFetch = vi.fn(async () => new Response(JSON.stringify({
            candidates: [{finishReason: 'STOP', content: {parts: [{text: '双子座译文'}]}}],
        }))) as unknown as RuntimeFetch;
        expect(await createZoteroTranslator(settings({service: 'gemini', apiKey: 'gm-key'}), {fetch: geminiFetch}).selection('Paper abstract', signal())).toBe('双子座译文');
        expect(String(vi.mocked(geminiFetch).mock.calls[0][0])).toContain('generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
        expect(new Headers(vi.mocked(geminiFetch).mock.calls[0][1]?.headers).get('x-goog-api-key')).toBe('gm-key');

        // 5. DeepL native batch auto-detects Free (:fx) vs Pro endpoint.
        const deeplFetch = vi.fn(async (_url, init) => {
            const payload = body(init) as {text: string[]};
            return new Response(JSON.stringify({translations: payload.text.map(t => ({text: `DL:${t}`}))}));
        }) as unknown as RuntimeFetch;
        expect(await createZoteroTranslator(settings({service: 'deepl', apiKey: 'my-key:fx'}), {fetch: deeplFetch}).segments([
            {id: 0, source: 'Alpha'}, {id: 1, source: 'Beta'},
        ], {fileName: 'p.pdf', signal: signal()})).toEqual(['DL:Alpha', 'DL:Beta']);
        expect(String(vi.mocked(deeplFetch).mock.calls[0][0])).toBe('https://api-free.deepl.com/v2/translate');
        expect(new Headers(vi.mocked(deeplFetch).mock.calls[0][1]?.headers).get('authorization')).toBe('DeepL-Auth-Key my-key:fx');

        // 6. DeepLX local endpoint.
        const deeplxFetch = vi.fn(async () => new Response(JSON.stringify({code: 200, data: 'DeepLX译文'}))) as unknown as RuntimeFetch;
        expect(await createZoteroTranslator(settings({service: 'deeplx', apiKey: 'dlx-tok'}), {fetch: deeplxFetch}).selection('Hello', signal())).toBe('DeepLX译文');
        expect(String(vi.mocked(deeplxFetch).mock.calls[0][0])).toBe('http://127.0.0.1:1188/translate');
        expect(new Headers(vi.mocked(deeplxFetch).mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer dlx-tok');

        // 7. Smart Free Pool fails over automatically when Microsoft returns 503.
        const freeFetch = vi.fn(async (input) => {
            const url = String(input);
            if (url.includes('microsoft.com')) return new Response('unavailable', {status: 503});
            if (url.includes('bilibili')) {
                return new Response(JSON.stringify({choices: [{finish_reason: 'stop', message: {content: '免费池回退译文'}}]}));
            }
            if (url.includes('translate-pa.googleapis.com')) {
                return new Response(JSON.stringify(['免费池谷歌译文']));
            }
            return new Response('unavailable', {status: 503});
        }) as unknown as RuntimeFetch;
        const poolOut = await createZoteroTranslator(settings({service: 'free'}), {fetch: freeFetch}).selection('Attention is all you need.', signal());
        expect(poolOut).toMatch(/免费池/u);
    });

    it('parses and validates page ranges, detects smart target language reversal, and merges domain glossary presets', () => {
        expect(parsePageRangeInput('')).toBeUndefined();
        expect(parsePageRangeInput('3')).toEqual({start: 3, end: 3});
        expect(parsePageRangeInput('2-5')).toEqual({start: 2, end: 5});
        expect(parsePageRangeInput(' 1 – 12 ')).toEqual({start: 1, end: 12});
        expect(parsePageRangeInput('5-2')).toBeUndefined();
        expect(parsePageRangeInput('0-3')).toBeUndefined();
        expect(parsePageRangeInput('abc')).toBeUndefined();

        expect(validatePageRangeInput('')).toEqual({ok: true, range: undefined});
        expect(validatePageRangeInput('2-6')).toEqual({ok: true, range: {start: 2, end: 6}});
        expect(validatePageRangeInput('6-2')).toMatchObject({ok: false});
        expect(validatePageRangeInput('1,2,3')).toMatchObject({ok: false});

        // Zero-dep smart target language reversal: Han-dominant text targeting zh-Hans auto-reverses to en
        expect(detectSmartTargetLanguage('注意力机制在现代大语言模型中起着核心作用。', 'auto', 'zh-Hans')).toEqual({
            effectiveSource: 'zh-Hans', effectiveTarget: 'en', autoReversed: true,
        });
        expect(detectSmartTargetLanguage('Attention mechanisms drive modern language models.', 'auto', 'zh-Hans')).toEqual({
            effectiveSource: 'auto', effectiveTarget: 'zh-Hans', autoReversed: false,
        });
        // Explicit non-auto source disables auto-reversal
        expect(detectSmartTargetLanguage('注意力机制非常有效。', 'zh-Hans', 'zh-Hans')).toEqual({
            effectiveSource: 'zh-Hans', effectiveTarget: 'zh-Hans', autoReversed: false,
        });

        // Domain glossary presets & deduplicating appends
        expect(GLOSSARY_DOMAIN_PRESETS.map(p => p.id)).toEqual(['cs-ai', 'biomed', 'physics-math', 'economics']);
        const merged = mergeGlossaryPreset('Transformer = 变换器', 'cs-ai');
        expect(merged.added).toBeGreaterThan(0);
        expect(merged.glossary).toContain('Transformer = 变换器');
        expect(merged.glossary).toContain('self-attention = 自注意力');
        expect(merged.glossary.match(/Transformer\s*=/giu)).toHaveLength(1);
        expect(appendGlossaryEntry('Attention = 注意力', 'attention', '注意')).toEqual({glossary: 'Attention = 注意力', added: false});
        expect(appendGlossaryEntry('Attention = 注意力', 'Encoder', '编码器')).toEqual({glossary: 'Attention = 注意力\nEncoder = 编码器', added: true});
    });

    it('appends sanitized customPrompt to AI system prompts and distinguishes cache keys + supports persistent cache hydration', async () => {
        const aiFetch = vi.fn(async () => response('自定义风格译文')) as unknown as RuntimeFetch;
        const customSettings = compatible({customPrompt: '保留所有缩写词\x00并偏向临床医学表达'});
        expect(await createZoteroTranslator(customSettings, {fetch: aiFetch}).selection('MRI scan', signal())).toBe('自定义风格译文');
        const systemMsg = body(vi.mocked(aiFetch).mock.calls[0][1]).messages[0].content as string;
        expect(systemMsg).toContain('保留所有缩写词并偏向临床医学表达');
        expect(systemMsg).not.toContain('\x00');

        const k1 = translationCacheKey('MRI scan', customSettings);
        const k2 = translationCacheKey('MRI scan', compatible({customPrompt: ''}));
        expect(k1).not.toBe(k2);

        // Persistent LRU cache: hydrate, peekText, debounced onPersist + flush, bypassCache
        vi.useFakeTimers();
        const persisted: Array<Array<readonly [string, string]>> = [];
        const cache = new ZoteroTextTranslationCache({
            maxEntries: 4,
            persistDebounceMs: 100,
            onPersist: entries => {persisted.push(entries);},
        });
        cache.hydrate([[k1, '预热译文']]);
        expect(cache.peekText('MRI scan', customSettings)).toBe('预热译文');

        const loader = vi.fn(async () => '新译文');
        expect(await cache.getOrTranslate('MRI scan', customSettings, loader)).toBe('预热译文');
        expect(loader).not.toHaveBeenCalled();

        // bypassCache forces fresh translation and updates cache
        expect(await cache.getOrTranslate('MRI scan', customSettings, loader, undefined, true)).toBe('新译文');
        expect(loader).toHaveBeenCalledOnce();
        expect(cache.peekText('MRI scan', customSettings)).toBe('新译文');

        await vi.advanceTimersByTimeAsync(110);
        expect(persisted).toHaveLength(1);
        expect(persisted[0]).toEqual([[k1, '新译文']]);

        // Clear persists empty snapshot
        await cache.clear(true);
        expect(cache.size).toBe(0);
        expect(persisted.at(-1)).toEqual([]);
    });
});
