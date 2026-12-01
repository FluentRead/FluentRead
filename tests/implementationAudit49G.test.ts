import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createContext, runInContext} from 'node:vm';
import {createHash, createHmac, createCipheriv} from 'node:crypto';
import {createRequire} from 'node:module';
import {describe, expect, it, vi} from 'vitest';
import {IDBFactory, IDBKeyRange} from 'fake-indexeddb';
import {parseHTML} from 'linkedom';
import {TranslationCandidateCore} from '@/src/core/translation/engine';
import {compileSiteRulePack} from '@/src/core/site-adaptation/compiler';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';
import type {SiteRulePack} from '@/src/core/site-adaptation/types';

// 直接求值被审查的发布资源；基线也执行原 catalog producer，依赖与构建输入使用当前版本。
const resourceRoot = process.env.FLUENTREAD_AUDIT49G_SOURCE_ROOT || process.cwd();
const asset = (file: string) => readFileSync(resolve(resourceRoot, file), 'utf8');
const vendorFile = 'userscript/resources/fluentread-vendor.v1.js';
const {window: eventWindow} = parseHTML('<html><body></body></html>');

type Vendor = {
    sha256: typeof import('crypto-js/sha256');
    md5: typeof import('crypto-js/md5');
    hmacSha256: typeof import('crypto-js/hmac-sha256');
    aes: typeof import('crypto-js/aes');
    encUtf8: typeof import('crypto-js/enc-utf8');
    encBase64: typeof import('crypto-js/enc-base64');
    modeEcb: typeof import('crypto-js/mode-ecb');
    padPkcs7: typeof import('crypto-js/pad-pkcs7');
    ai: Pick<typeof import('ai'), 'generateText' | 'APICallError' | 'RetryError'>;
    openAICompatible: Pick<typeof import('@ai-sdk/openai-compatible'), 'createOpenAICompatible'>;
    francMin: typeof import('franc-min');
    Dexie: typeof import('dexie')['default'];
};

function vendorRealm(extra: Record<PropertyKey, unknown> = {}) {
    const context = createContext({
        console: {log: vi.fn(), warn: vi.fn(), error: vi.fn()},
        URL, URLSearchParams, Headers, Response, Request, Blob, FormData,
        TextEncoder, TextDecoder, AbortController, AbortSignal, Uint8Array,
        setTimeout, clearTimeout, ReadableStream, TransformStream, queueMicrotask,
        structuredClone, DOMException, CustomEvent: eventWindow.CustomEvent,
        fetch: () => {throw new Error('Unexpected fixture network');},
        ...extra,
    });
    runInContext(asset(vendorFile), context, {filename: resolve(resourceRoot, vendorFile), timeout: 5_000});
    return {context, vendor: context.FluentReadUserscriptVendor as Vendor};
}

async function shippedCatalogs() {
    const env = {
        FLUENTREAD_USERSCRIPT_GREASYFORK_SOURCE: '1',
        FLUENTREAD_USERSCRIPT_VENDOR_URL: 'https://fixture.invalid/vendor.js',
        FLUENTREAD_USERSCRIPT_DATA_URL: 'https://fixture.invalid/data.js',
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    try {
        const vite = await import('vite');
        let createPlugin: typeof import('@/userscript/vite.config')['createUserscriptCatalogCompressionPlugin'];
        if (resourceRoot === process.cwd()) {
            ({createUserscriptCatalogCompressionPlugin: createPlugin} = await import('@/userscript/vite.config'));
        } else {
            // 原生产 plugin 在当前依赖与构建输入上执行；只绑定模块端口，不复制虚拟目录逻辑。
            const file = resolve(resourceRoot, 'userscript/vite.config.ts');
            const compiled = await vite.transformWithEsbuild(readFileSync(file, 'utf8'), file, {format: 'cjs', target: 'es2018'});
            const dependencies: Record<string, unknown> = {
                './metadata': await import('@/userscript/metadata'),
                '../src/core/i18n/bundles': await import('@/src/core/i18n/bundles'),
                '../src/core/i18n/messages/zh-CN': await import('@/src/core/i18n/messages/zh-CN'),
                '@vitejs/plugin-vue': await import('@vitejs/plugin-vue'),
                vite,
            };
            const requirePackage = createRequire(resolve(process.cwd(), 'package.json'));
            const module = {exports: {}};
            const realm = createContext({module, exports: module.exports, Buffer,
                __dirname: resolve(process.cwd(), 'userscript'), __filename: file, process: {env},
                require(name: string) {
                    if (Object.hasOwn(dependencies, name)) return {__esModule: true, ...dependencies[name] as object};
                    if (name.startsWith('node:') || name === 'typescript') return requirePackage(name);
                    throw new Error(`Uncontrolled baseline plugin dependency: ${name}`);
                },
            });
            runInContext(compiled.code, realm, {filename: file, timeout: 5_000});
            createPlugin = (module.exports as typeof import('@/userscript/vite.config')).createUserscriptCatalogCompressionPlugin;
        }
        const plugin = createPlugin();
        const realm = createContext({});
        runInContext(asset('userscript/resources/fluentread-data.v1.js'), realm, {timeout: 5_000});
        const original = realm.__FLUENTREAD_USERSCRIPT_DATA__.siteCatalogs;
        const catalogs: Record<string, any> = {};
        for (const name of ['established', 'websites', 'profiles']) {
            const resolver = typeof plugin.resolveId === 'function' ? plugin.resolveId : plugin.resolveId!.handler;
            const loader = typeof plugin.load === 'function' ? plugin.load : plugin.load!.handler;
            const id = await Reflect.apply(resolver, {}, [`./catalog/${name}.json`, resolve(process.cwd(), 'src/core/site-adaptation/pack.ts')]);
            if (typeof id !== 'string') throw new Error(`Catalog producer did not resolve ${name}`);
            const source = await Reflect.apply(loader, {}, [id]);
            if (typeof source !== 'string') throw new Error(`Catalog producer did not load ${name}`);
            const compiled = await vite.transformWithEsbuild(source, `${name}.js`, {format: 'cjs', target: 'es2018'});
            realm.module = {exports: {}};
            // CommonJS 模块各自拥有词法作用域；发布 data 仍在同一个管理器 realm 中共享。
            runInContext(`(function () {\n${compiled.code}\n})()`, realm, {timeout: 5_000});
            catalogs[name] = realm.module.exports.default;
        }
        return {catalogs, original};
    } finally {
        vi.unstubAllEnvs();
    }
}

describe('audit 49G shipped userscript resources', () => {
    it('publishes data into its manager realm and leaves the supplied host object untouched', () => {
        const host = {existing: 'host'};
        const realm = createContext({window: host});
        runInContext(asset('userscript/resources/fluentread-data.v1.js'), realm, {filename: resolve(resourceRoot, 'userscript/resources/fluentread-data.v1.js'), timeout: 5_000});
        const data = realm.__FLUENTREAD_USERSCRIPT_DATA__;
        expect(Object.keys(data).sort()).toEqual(['css', 'english', 'siteCatalogs', 'zhCNMessages']);
        expect(data.english.messages['settings.excludedLanguages.title']).toBe('Languages to skip');
        expect(data.zhCNMessages['settings.excludedLanguages.title']).toBe('不翻译的语言');
        expect(Object.keys(data.siteCatalogs).sort()).toEqual(['established', 'profiles', 'websites']);
        expect(host).toEqual({existing: 'host'});
    });

    it('delivers the actual site catalogs without introducing executable functions', async () => {
        const realm = createContext({});
        runInContext(asset('userscript/resources/fluentread-data.v1.js'), realm, {filename: resolve(resourceRoot, 'userscript/resources/fluentread-data.v1.js'), timeout: 5_000});
        const {catalogs, original} = await shippedCatalogs();
        expect(original.established.length).toBeGreaterThan(0);
        expect(realm.__FLUENTREAD_USERSCRIPT_DATA__.siteCatalogs.established).toEqual(original.established);
        for (const name of ['established', 'profiles', 'websites']) {
            const expected = JSON.parse(readFileSync(resolve(process.cwd(), `src/core/site-adaptation/catalog/${name}.json`), 'utf8'));
            expect(catalogs[name]).toEqual(expected);
            // 三个目录都可能有固定资源发布后的数据补丁；未更新的对象必须复用，更新对象必须替换。
            if (JSON.stringify(expected) === JSON.stringify(original[name])) expect(catalogs[name]).toBe(original[name]);
            else expect(catalogs[name]).not.toBe(original[name]);
            for (const [key, rule] of Object.entries(original[name]) as Array<[string, any]>) {
                const current = Array.isArray(expected) ? catalogs[name].find((candidate: any) => candidate.id === rule.id) : catalogs[name][key];
                const wanted = Array.isArray(expected) ? expected.find((candidate: any) => candidate.id === rule.id) : expected[key];
                if (!wanted) expect(current).toBeUndefined();
                else if (JSON.stringify(wanted) === JSON.stringify(rule)) expect(current).toBe(rule);
                else expect(current).not.toBe(rule);
            }
        }
        const pending = [realm.__FLUENTREAD_USERSCRIPT_DATA__, catalogs];
        while (pending.length) {
            const current = pending.pop();
            expect(typeof current).not.toBe('function');
            if (current && typeof current === 'object') pending.push(...Object.values(current));
        }
    });

    it('preserves native player captions when the shipped data feeds the real candidate engine', async () => {
        const {catalogs} = await shippedCatalogs();
        const shippedPack: SiteRulePack = {version: 1, profiles: catalogs.profiles, rules: [...catalogs.established, ...catalogs.websites]};
        const {document} = parseHTML('<html><body><p id="caption" data-caption-text>Native player subtitle text.</p><p id="prose">An ordinary article paragraph.</p></body></html>');
        const control = new TranslationCandidateCore({url: new URL('https://meet.google.com/fixture'), adapters: compileSiteRulePack(builtinSiteRulePack)});
        expect(control.discover(document).map(candidate => candidate.element.id)).toEqual(['prose']);
        const shipped = new TranslationCandidateCore({url: new URL('https://meet.google.com/fixture'), adapters: compileSiteRulePack(shippedPack)});
        expect(shipped.discover(document).map(candidate => candidate.element.id)).toEqual(['prose']);
    });

    it('preserves GitHub code and discovers ordinary prose through the shipped virtual catalog', async () => {
        const {catalogs} = await shippedCatalogs();
        const shippedPack: SiteRulePack = {version: 1, profiles: catalogs.profiles, rules: [...catalogs.established, ...catalogs.websites]};
        const {document} = parseHTML('<html><body><div class="markdown-body"><p id="code" class="blob-code">const nativeCode = 42;</p><p id="prose">An ordinary article paragraph.</p></div></body></html>');
        const control = new TranslationCandidateCore({url: new URL('https://github.com/fixture'), adapters: compileSiteRulePack(builtinSiteRulePack)});
        expect(control.discover(document).map(candidate => candidate.element.id)).toEqual(['prose']);
        const shipped = new TranslationCandidateCore({url: new URL('https://github.com/fixture'), adapters: compileSiteRulePack(shippedPack)});
        expect(shipped.discover(document).map(candidate => candidate.element.id)).toEqual(['prose']);
    });

    it('hashes UTF-8, empty and bounded large inputs through the shipped crypto exports', () => {
        const {vendor} = vendorRealm();
        for (const input of ['', 'FluentRead 中文🙂', 'bounded-input\0'.repeat(8_192)]) {
            expect(vendor.sha256(input).toString()).toBe(createHash('sha256').update(input).digest('hex'));
            expect(vendor.md5(input).toString()).toBe(createHash('md5').update(input).digest('hex'));
            expect(vendor.hmacSha256(input, 'synthetic-key').toString()).toBe(createHmac('sha256', 'synthetic-key').update(input).digest('hex'));
        }
    });

    it('encrypts with the shipped AES/ECB/PKCS7 exports and round-trips UTF-8', () => {
        const {vendor} = vendorRealm();
        const input = 'FluentRead 密文🙂';
        const key = '0123456789abcdef';
        const encrypted = vendor.aes.encrypt(input, vendor.encUtf8.parse(key), {mode: vendor.modeEcb, padding: vendor.padPkcs7});
        const cipher = createCipheriv('aes-128-ecb', Buffer.from(key), null);
        expect(encrypted.ciphertext.toString(vendor.encBase64)).toBe(Buffer.concat([cipher.update(input), cipher.final()]).toString('base64'));
        expect(vendor.aes.decrypt(encrypted, vendor.encUtf8.parse(key), {mode: vendor.modeEcb, padding: vendor.padPkcs7}).toString(vendor.encUtf8)).toBe(input);
    });

    it('returns undefined-language for empty input and respects franc candidate restrictions', () => {
        const {vendor} = vendorRealm();
        expect(vendor.francMin.franc('')).toBe('und');
        expect(vendor.francMin.francAll('abc')).toEqual([['und', 1]]);
        const input = 'This is an English paragraph about reading and translating a complete page.';
        expect(vendor.francMin.franc(input, {only: ['eng']})).toBe('eng');
        expect(vendor.francMin.francAll(input, {only: ['eng', 'fra'], ignore: ['eng']}).map(item => item[0])).toEqual(['fra']);
        expect(vendor.francMin.francAll(input, {only: ['missing-language']})).toEqual([['und', 1]]);
    });

    it('keeps Dexie storage and its singleton marker inside the synthetic realm', async () => {
        const hostDexie = {version: 'fixture-host'};
        const {context, vendor} = vendorRealm({indexedDB: new IDBFactory(), IDBKeyRange, [Symbol.for('Dexie')]: hostDexie});
        const database = new vendor.Dexie('audit49g-memory-only');
        database.version(1).stores({words: '++id,text'});
        try {
            await database.open();
            await database.table('words').add({text: 'synthetic-word'});
            expect(await database.table('words').toArray()).toEqual([{id: 1, text: 'synthetic-word'}]);
            expect(context[Symbol.for('Dexie') as any]).toBe(hostDexie);
        } finally {
            database.close();
            await database.delete();
        }
    });

    it('uses the shipped AI SDK public entry and sends only the explicit synthetic credentials', async () => {
        const requests: {url: string; body: any; headers: Headers}[] = [];
        const {vendor} = vendorRealm();
        const provider = vendor.openAICompatible.createOpenAICompatible({
            name: 'fixture', baseURL: 'https://fixture.invalid/v1/', apiKey: 'synthetic-key',
            fetch: async (input, init) => {
                requests.push({url: String(input), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers)});
                return Response.json({id: 'fixture-id', model: 'fixture-model', choices: [{index: 0, message: {role: 'assistant', content: 'Fixture translation'}, finish_reason: 'stop'}], usage: {prompt_tokens: 3, completion_tokens: 2, total_tokens: 5}});
            },
        });
        const result = await vendor.ai.generateText({model: provider.chatModel('fixture-model'), prompt: 'Synthetic source', maxRetries: 0});
        expect(result.text).toBe('Fixture translation');
        expect(result.usage.inputTokens).toBe(3);
        expect(result.usage.outputTokens).toBe(2);
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe('https://fixture.invalid/v1/chat/completions');
        expect(requests[0].headers.get('authorization')).toBe('Bearer synthetic-key');
        expect(requests[0].body.messages).toEqual([{role: 'user', content: 'Synthetic source'}]);
    });

    it('reports a provider failure through the shipped APICallError without retrying', async () => {
        const {vendor} = vendorRealm();
        const fetchPort = vi.fn(async () => Response.json({error: {message: 'fixture rate limit', type: 'fixture', code: 'fixture-limit'}}, {status: 429}));
        const provider = vendor.openAICompatible.createOpenAICompatible({name: 'fixture', baseURL: 'https://fixture.invalid/v1', apiKey: 'synthetic-key', fetch: fetchPort});
        let failure: unknown;
        try {await vendor.ai.generateText({model: provider.chatModel('fixture-model'), prompt: 'Synthetic source', maxRetries: 0});} catch (error) {failure = error;}
        expect(vendor.ai.APICallError.isInstance(failure)).toBe(true);
        expect(failure).toMatchObject({statusCode: 429, message: 'fixture rate limit', isRetryable: true});
        expect(fetchPort).toHaveBeenCalledTimes(1);
    });

    it('aborts an in-flight AI request and permits a separate request to complete', async () => {
        const {vendor} = vendorRealm();
        const controller = new AbortController();
        let reached!: () => void;
        const started = new Promise<void>(resolveStarted => {reached = resolveStarted;});
        const fetchPort: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
            const signal = init!.signal!;
            const abort = () => {signal.removeEventListener('abort', abort); reject(new DOMException('Fixture cancellation', 'AbortError'));};
            signal.addEventListener('abort', abort, {once: true});
            reached();
        });
        const provider = vendor.openAICompatible.createOpenAICompatible({name: 'fixture', baseURL: 'https://fixture.invalid/v1', apiKey: 'synthetic-key', fetch: fetchPort});
        const result = vendor.ai.generateText({model: provider.chatModel('fixture-model'), prompt: 'Synthetic source', abortSignal: controller.signal, maxRetries: 0});
        const rejection = expect(result).rejects.toMatchObject({name: 'AbortError'});
        await started;
        controller.abort();
        await rejection;
        const second = vendor.openAICompatible.createOpenAICompatible({name: 'fixture', baseURL: 'https://fixture.invalid/v1', fetch: async () => Response.json({choices: [{message: {role: 'assistant', content: 'Next request'}, finish_reason: 'stop'}]})});
        expect((await vendor.ai.generateText({model: second.chatModel('fixture-model'), prompt: 'Synthetic next source', maxRetries: 0})).text).toBe('Next request');
    });

    it('bridges manager-lexical Vue to an actual mounted Element Plus client template', async () => {
        const {document, window} = parseHTML('<html><body><div id="app"></div><p id="host">Host text</p></body></html>');
        const context = createContext({document, window, Element: window.Element, HTMLElement: window.HTMLElement,
            SVGElement: window.SVGElement, Node: window.Node, Event: window.Event, navigator: {userAgent: 'fixture'},
            console: {log: vi.fn(), warn: vi.fn(), error: vi.fn()}, setTimeout, clearTimeout,
            requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), cancelAnimationFrame: clearTimeout});
        const vue = readFileSync(resolve(process.cwd(), 'node_modules/vue/dist/vue.global.prod.js'), 'utf8');
        const elementPlus = readFileSync(resolve(process.cwd(), 'node_modules/element-plus/dist/index.full.min.js'), 'utf8');
        runInContext(`let Vue = (function () {${vue}\nreturn Vue;})()`, context, {timeout: 5_000});
        expect(context.Vue).toBeUndefined();
        runInContext(asset('userscript/vueElementPlusBridge.v1.js'), context, {filename: resolve(resourceRoot, 'userscript/vueElementPlusBridge.v1.js'), timeout: 5_000});
        runInContext(elementPlus, context, {timeout: 5_000});
        runInContext('globalThis.fixtureApp = Vue.createApp({template: `<el-button @click="count++">{{count}}</el-button>`, setup() {return {count: Vue.ref(0)}}});' +
            'globalThis.fixtureVue = Vue; fixtureApp.use(ElementPlus); fixtureApp.mount("#app");', context, {filename: 'audit49g-client-template.js', timeout: 5_000});
        try {
            expect(context.Vue).toBe(context.fixtureVue);
            expect(document.querySelector('button')!.textContent).toBe('0');
            document.querySelector('button')!.dispatchEvent(new window.Event('click', {bubbles: true}));
            await context.Vue.nextTick();
            expect(document.querySelector('button')!.textContent).toBe('1');
            expect(document.querySelector('#host')!.textContent).toBe('Host text');
        } finally {
            context.fixtureApp.unmount();
        }
        expect(document.querySelector('#app')!.childNodes).toHaveLength(0);
    });
});
