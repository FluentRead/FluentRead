import {describe, expect, it, vi} from 'vitest';
import {
    buildCustomProviderRequest,
    CustomProviderBridgeError,
    DEFAULT_SANDBOX_LIMITS,
    executeCustomProviderSingle,
    executeCustomProviderTranslation,
    parseCustomProviderResponse,
    runExportTemplateScript,
    runProviderTransformScript,
    runQuickJsSandbox,
    SandboxError,
    sanitizeCustomProviderHeaders,
    validateCustomProviderUrl,
    type CustomProviderScriptConfig,
} from '@/src/core/sandbox';

describe('core QuickJS sandbox executor', () => {
    it('executes scripts via VM global JSON injection without source interpolation or host globals', async () => {
        const result = await runQuickJsSandbox({
            script: `
                return {
                    greeting: word + " -> " + data.meaning,
                    escaped: data.tricky,
                    globals: [typeof fetch, typeof browser, typeof document, typeof __FR_SANDBOX_ARGS__, typeof __FR_SANDBOX_CODE__, typeof __FR_SANDBOX_NAMES__],
                };
            `,
            params: ['word', 'data'],
            args: ['hello', {meaning: '你好', tricky: '"); return "injected"; // \u2028\u2029'}],
        });

        expect(result).toEqual({
            greeting: 'hello -> 你好',
            escaped: '"); return "injected"; // \u2028\u2029',
            globals: ['undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined'],
        });

        // 零参数脚本与显式 filename 均可正常运行。
        expect(await runQuickJsSandbox({
            script: 'return 40 + 2; // trailing comment',
            params: [],
            args: [],
            filename: 'zero-param.js',
        })).toBe(42);
    });

    it('preserves undefined arguments and undefined return values without crashing', async () => {
        expect(await runQuickJsSandbox({
            script: 'return input === undefined ? undefined : input;',
            params: ['input'],
            args: [undefined],
        })).toBeUndefined();

        expect(await runQuickJsSandbox({
            script: 'const x = 1;',
            params: ['input'],
            args: [{ok: true}],
        })).toBeUndefined();

        expect(await runQuickJsSandbox({
            script: 'return null;',
            params: ['input'],
            args: [null],
        })).toBeNull();
    });

    it('rejects invalid parameter whitelists, non-JSON inputs, and syntax breakout attempts', async () => {
        await expect(runQuickJsSandbox({
            script: 'return 1;',
            params: ['a'],
            args: [],
        })).rejects.toMatchObject({name: 'SandboxError', code: 'INVALID_PARAM_NAME'});

        await expect(runQuickJsSandbox({
            script: 'return 1;',
            params: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
            args: [1, 2, 3, 4, 5, 6, 7, 8, 9],
        })).rejects.toMatchObject({code: 'INVALID_PARAM_NAME'});

        for (const badName of ['1bad', 'a-b', '__proto__', 'constructor', 'eval', 'globalThis']) {
            await expect(runQuickJsSandbox({
                script: 'return 1;',
                params: [badName],
                args: [1],
            })).rejects.toMatchObject({code: 'INVALID_PARAM_NAME'});
        }

        await expect(runQuickJsSandbox({
            script: 'return a;',
            params: ['a', 'a'],
            args: [1, 2],
        })).rejects.toMatchObject({code: 'INVALID_PARAM_NAME'});

        await expect(runQuickJsSandbox({
            script: 'return x;',
            params: ['x'],
            args: [() => 1],
        })).rejects.toMatchObject({code: 'INVALID_INPUT'});

        await expect(runQuickJsSandbox({
            script: 'return x;',
            params: ['x'],
            args: [Symbol('secret')],
        })).rejects.toMatchObject({code: 'INVALID_INPUT'});

        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        await expect(runQuickJsSandbox({
            script: 'return x;',
            params: ['x'],
            args: [cyclic],
        })).rejects.toMatchObject({code: 'INVALID_INPUT'});

        await expect(runQuickJsSandbox({
            script: '}); return "pwned"; (function(){',
            params: ['x'],
            args: [1],
        })).rejects.toMatchObject({code: 'EXECUTION_FAILED'});

        await expect(runQuickJsSandbox({
            script: 'return function() { return 1; };',
            params: [],
            args: [],
        })).rejects.toMatchObject({code: 'EXECUTION_FAILED'});
    });

    it('enforces script, input, output, timeout, stack, and memory circuit breakers', async () => {
        expect(DEFAULT_SANDBOX_LIMITS.timeoutMs).toBe(100);

        await expect(runQuickJsSandbox({
            script: 'a'.repeat(129),
            params: [],
            args: [],
            limits: {maxScriptLength: 128},
        })).rejects.toMatchObject({code: 'SCRIPT_TOO_LARGE'});

        await expect(runQuickJsSandbox({
            script: 'return x;',
            params: ['x'],
            args: ['x'.repeat(200)],
            limits: {maxInputBytes: 64},
        })).rejects.toMatchObject({code: 'INPUT_TOO_LARGE'});

        // 多字节输入触发精确 UTF-8 字节计数分支：超限拒绝，未超限放行
        await expect(runQuickJsSandbox({
            script: 'return x;',
            params: ['x'],
            args: ['中文'.repeat(10)],
            limits: {maxInputBytes: 40},
        })).rejects.toMatchObject({code: 'INPUT_TOO_LARGE'});

        expect(await runQuickJsSandbox({
            script: 'return x;',
            params: ['x'],
            args: ['中文'],
            limits: {maxInputBytes: 24},
        })).toBe('中文');

        await expect(runQuickJsSandbox({
            script: 'return "z".repeat(200);',
            params: [],
            args: [],
            limits: {maxOutputLength: 64},
        })).rejects.toMatchObject({code: 'OUTPUT_TOO_LARGE'});

        await expect(runQuickJsSandbox({
            script: 'while (true) {}',
            params: [],
            args: [],
            limits: {timeoutMs: 25},
        })).rejects.toMatchObject({code: 'TIMEOUT'});

        await expect(runQuickJsSandbox({
            script: 'function boom() { return boom(); } return boom();',
            params: [],
            args: [],
            limits: {maxStackSizeBytes: 64 * 1024},
        })).rejects.toMatchObject({code: 'EXECUTION_FAILED'});

        await expect(runQuickJsSandbox({
            script: 'const a = []; while (true) { a.push("x".repeat(4096)); }',
            params: [],
            args: [],
            limits: {memoryLimitBytes: 2 * 1024 * 1024, timeoutMs: 2000},
        })).rejects.toBeInstanceOf(SandboxError);
    });

    it('provides provider transform and export template helpers with strict return checks', async () => {
        const transformed = await runProviderTransformScript(
            'return {count: input.items.length, first: input.items[0].toUpperCase()};',
            {items: ['alpha', 'beta']},
        );
        expect(transformed).toEqual({count: 2, first: 'ALPHA'});

        const rendered = await runExportTemplateScript(
            'return `# ${context.title}\\n${context.body}`;',
            {title: 'Notes', body: 'Hello'},
        );
        expect(rendered).toBe('# Notes\nHello');

        await expect(runExportTemplateScript('return 123;', {title: 'Bad'})).rejects.toMatchObject({
            code: 'EXECUTION_FAILED',
        });
    });
});

describe('custom provider sandbox bridge', () => {
    it('enforces public HTTPS-only URLs and blocks SSRF bypass patterns', () => {
        expect(validateCustomProviderUrl(' https://api.example.com:8443/v1/translate?to=zh ')).toBe(
            'https://api.example.com:8443/v1/translate?to=zh',
        );

        for (const bad of [
            123,
            '',
            `https://api.example.com/${'a'.repeat(2050)}`,
            'not-a-url',
            'http://api.example.com/translate',
            'https://user:pass@api.example.com/translate',
            'https://api.example.com/translate#frag',
            'https://localhost/translate',
            'https://127.0.0.1/translate',
            'https://10.0.0.1/translate',
            'https://0x7f000001/translate',
            'https://a.local%68ost/translate',
        ]) {
            expect(() => validateCustomProviderUrl(bad)).toThrow(CustomProviderBridgeError);
        }
    });

    it('filters restricted headers and rejects malformed header inputs or CRLF injection', () => {
        expect(sanitizeCustomProviderHeaders(undefined)).toEqual({});
        expect(sanitizeCustomProviderHeaders({
            Authorization: 'Bearer secret-token',
            'Content-Type': 'application/json',
            Host: 'evil.com',
            Cookie: 'sid=1',
            Origin: 'https://evil.com',
            Referer: 'https://evil.com',
            'Sec-Fetch-Mode': 'cors',
            'Proxy-Authorization': 'Basic abc',
            'X-Custom-Header': 'ok',
        })).toEqual({
            Authorization: 'Bearer secret-token',
            'Content-Type': 'application/json',
            'X-Custom-Header': 'ok',
        });

        expect(() => sanitizeCustomProviderHeaders(['bad'])).toThrow(CustomProviderBridgeError);
        const tooMany = Object.fromEntries(Array.from({length: 33}, (_, i) => [`X-H-${i}`, '1']));
        expect(() => sanitizeCustomProviderHeaders(tooMany)).toThrow(CustomProviderBridgeError);
        expect(() => sanitizeCustomProviderHeaders({'Bad Header': 'value'})).toThrow(CustomProviderBridgeError);
        expect(() => sanitizeCustomProviderHeaders({'X-Num': 42})).toThrow(CustomProviderBridgeError);
        expect(() => sanitizeCustomProviderHeaders({'X-Big': 'a'.repeat(4097)})).toThrow(CustomProviderBridgeError);
        expect(() => sanitizeCustomProviderHeaders({'X-Inject': 'ok\r\nX-Evil: 1'})).toThrow(CustomProviderBridgeError);
    });

    it('builds validated HTTP requests and rejects malformed request specs', async () => {
        const postReq = await buildCustomProviderRequest(
            `return {
                url: input.endpoint,
                headers: {'Content-Type': 'application/json', Cookie: 'drop=1', 'X-Key': input.apiKey},
                body: {q: input.texts, target: input.to},
            };`,
            {texts: ['Hello'], from: 'en', to: 'zh-CN', apiKey: 'k1', endpoint: 'https://translate.example.com/v1'},
        );
        expect(postReq).toEqual({
            url: 'https://translate.example.com/v1',
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-Key': 'k1'},
            body: JSON.stringify({q: ['Hello'], target: 'zh-CN'}),
        });

        const getReq = await buildCustomProviderRequest(
            'return {url: "https://translate.example.com/v1?q=hi", method: "get"};',
            {texts: ['hi'], from: 'en', to: 'zh-CN'},
        );
        expect(getReq).toEqual({
            url: 'https://translate.example.com/v1?q=hi',
            method: 'GET',
            headers: {},
        });

        const stringBodyReq = await buildCustomProviderRequest(
            'return {url: "https://translate.example.com/v1", method: "PUT", body: "raw-text"};',
            {texts: ['hi'], from: 'en', to: 'zh-CN'},
        );
        expect(stringBodyReq.body).toBe('raw-text');

        const arrayBodyReq = await buildCustomProviderRequest(
            'return {url: "https://translate.example.com/v1", method: "PATCH", body: ["a", "b"]};',
            {texts: ['a', 'b'], from: 'en', to: 'zh-CN'},
        );
        expect(arrayBodyReq.body).toBe('["a","b"]');

        await expect(buildCustomProviderRequest('return "not-an-object";', {texts: ['a'], from: 'en', to: 'zh'}))
            .rejects.toMatchObject({code: 'INVALID_REQUEST_SPEC'});
        await expect(buildCustomProviderRequest('return {url: "https://api.example.com/t", method: 123};', {texts: ['a'], from: 'en', to: 'zh'}))
            .rejects.toMatchObject({code: 'INVALID_METHOD'});
        await expect(buildCustomProviderRequest('return {url: "https://api.example.com/t", method: "DELETE"};', {texts: ['a'], from: 'en', to: 'zh'}))
            .rejects.toMatchObject({code: 'INVALID_METHOD'});
        await expect(buildCustomProviderRequest('return {url: "https://api.example.com/t", method: "GET", body: "x"};', {texts: ['a'], from: 'en', to: 'zh'}))
            .rejects.toMatchObject({code: 'INVALID_REQUEST_SPEC'});
        await expect(buildCustomProviderRequest('return {url: "https://api.example.com/t", body: 123};', {texts: ['a'], from: 'en', to: 'zh'}))
            .rejects.toMatchObject({code: 'INVALID_REQUEST_SPEC'});
        await expect(buildCustomProviderRequest('throw new Error("boom");', {texts: ['a'], from: 'en', to: 'zh'}))
            .rejects.toMatchObject({code: 'SANDBOX_ERROR', sandboxCode: 'EXECUTION_FAILED'});
    });

    it('parses single and batch responses and enforces exact output shape', async () => {
        const baseResp = {status: 200, headers: {'content-type': 'application/json'}, body: '{"out":["你好","世界"]}', json: {out: ['你好', '世界']}};
        expect(await parseCustomProviderResponse('return input.json.out[0];', baseResp, 1)).toEqual(['你好']);
        expect(await parseCustomProviderResponse('return input.json.out;', baseResp, 2)).toEqual(['你好', '世界']);

        await expect(parseCustomProviderResponse('return 123;', baseResp, 1))
            .rejects.toMatchObject({code: 'INVALID_RESPONSE_RESULT'});
        await expect(parseCustomProviderResponse('return ["only-one"];', baseResp, 2))
            .rejects.toMatchObject({code: 'INVALID_RESPONSE_RESULT'});
        await expect(parseCustomProviderResponse('return ["ok", 42];', baseResp, 2))
            .rejects.toMatchObject({code: 'INVALID_RESPONSE_RESULT'});
        await expect(parseCustomProviderResponse('throw new Error("bad");', baseResp, 1))
            .rejects.toMatchObject({code: 'SANDBOX_ERROR', sandboxCode: 'EXECUTION_FAILED'});
    });

    it('runs end-to-end single and batch custom provider pipelines and maps transport errors', async () => {
        const config: CustomProviderScriptConfig = {
            buildRequestScript: `return {
                url: "https://translate.example.com/batch",
                method: "POST",
                headers: {"Content-Type": "application/json", Host: "blocked.test"},
                body: {texts: input.texts, to: input.to},
            };`,
            parseResponseScript: 'return input.json ? input.json.translations : [input.body.trim()];',
        };

        const transport = vi.fn(async (req) => {
            const parsed = JSON.parse(req.body ?? '{}') as {texts: string[]; to: string};
            return {
                status: 200,
                headers: {'content-type': 'application/json'},
                body: JSON.stringify({translations: parsed.texts.map((t) => `[${parsed.to}] ${t}`)}),
            };
        });

        expect(await executeCustomProviderTranslation(config, {texts: [], from: 'en', to: 'zh-CN'}, transport)).toEqual([]);
        expect(transport).not.toHaveBeenCalled();

        const batch = await executeCustomProviderTranslation(
            config,
            {texts: ['Hello', 'World'], from: 'en', to: 'zh-CN'},
            transport,
        );
        expect(batch).toEqual(['[zh-CN] Hello', '[zh-CN] World']);

        const single = await executeCustomProviderSingle(
            config,
            {text: 'Good morning', from: 'en', to: 'ja'},
            async () => ({status: 200, headers: {}, body: 'plain text translation'}),
        );
        expect(single).toBe('plain text translation');

        const preParsed = await executeCustomProviderSingle(
            config,
            {text: 'Hi', from: 'en', to: 'fr'},
            async () => ({status: 200, headers: {}, body: '', json: {translations: ['Salut']}}),
        );
        expect(preParsed).toBe('Salut');

        await expect(executeCustomProviderSingle(
            config,
            {text: 'Hi', from: 'en', to: 'fr'},
            async () => { throw new Error('socket hang up'); },
        )).rejects.toMatchObject({code: 'TRANSPORT_ERROR'});
    });

    it('maps non-SandboxError VM initialization failures into SANDBOX_ERROR without leaking raw crash', async () => {
        vi.resetModules();
        const actual = await import('quickjs-emscripten-core');
        const failingCreate = vi.fn(actual.newQuickJSWASMModuleFromVariant)
            .mockRejectedValueOnce(new Error('wasm init failed'));
        vi.doMock('quickjs-emscripten-core', () => ({...actual, newQuickJSWASMModuleFromVariant: failingCreate}));
        try {
            const bridge = await import('@/src/core/sandbox/customProviderBridge');
            await expect(bridge.buildCustomProviderRequest(
                'return {url: "https://api.example.com/t"};',
                {texts: ['hello'], from: 'en', to: 'zh-CN'},
            )).rejects.toMatchObject({
                code: 'SANDBOX_ERROR',
                message: expect.stringContaining('wasm init failed'),
            });
        } finally {
            vi.doUnmock('quickjs-emscripten-core');
            vi.resetModules();
        }
    });
});
