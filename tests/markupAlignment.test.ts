/**
 * @file tests/markupAlignment.test.ts
 * 文件职责：验证行内 HTML 标记对齐协议（markupAlignment）、四层翻译协议白名单/缓存隔离与 Bergamot 引擎适配器的全部正常与异常分支。
 * 主要内容：覆盖 <gN> 编码与属性保留、保护原子槽 <code>/translate="no"/.notranslate、标记错位/缺失/嵌套破坏/空可见槽确定性降级纯文本、'inline-markup-v1' 缓存键隔离、Offscreen/Worker 协议白名单与 Bergamot interactive 优先队列调度。
 * 模块边界：纯离线 Vitest 单元测试，使用 linkedom 构造离线 DOM 克隆树，不发起网络或真实浏览器操作。
 */

import {parseHTML} from 'linkedom';
import {describe, expect, it, vi} from 'vitest';
import {
    encodeInlineMarkup,
    projectMarkupToClone,
    validateProjectedMarkup,
} from '@/src/core/translation/markupAlignment';
import {parseOffscreenRequest} from '@/src/core/messaging/offscreen';
import {createLocalTranslationOffscreenAdapter} from '@/src/platform/offscreen/localTranslation';
import {parseLocalTranslationWorkerRequest} from '@/src/features/local-translation/workerProtocol';
import {createBergamotTranslationAdapter} from '@/src/features/local-translation/offscreen/bergamotAdapter';
import {createTranslationIdentityPolicy} from '@/src/services/translation/requestIdentity';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {validatePublicTranslationRequest} from '@/src/services/translation/broker/protocol';
import {parseTranslationRequest} from '@/src/app/background/handlers/translation';
import {LOCAL_TRANSLATION_MODEL_IDS, BERGAMOT_MODEL_SPECS} from '@/src/core/config/localTranslation';
import {bergamotTranslationChineseMessages, bergamotTranslationMessages} from '@/src/core/i18n/messages/bergamotTranslation';

function makeElement(html: string): Element {
    const {document} = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    return document.body.firstElementChild!;
}

describe('inline HTML markup alignment protocol', () => {
    it('encodes translatable inline tags and protected atoms while preserving DOM metadata', () => {
        const p = makeElement(
            '<div>Read <a href="https://example.com" target="_blank">the <strong>docs</strong></a> and run <code>pnpm test</code> <span translate="no">API</span> <em class="notranslate">v2</em><!-- comment --><span></span><section>block</section>.</div>',
        );
        const encoded = encodeInlineMarkup(p);

        expect(encoded.serialized).toBe('Read <g1>the <g2>docs</g2></g1> and run <g3/> <g4/> <g5/><g6></g6><g7/>.');
        expect(encoded.plainDetectionText).toBe('Read the docs and run pnpm test API v2block.');
        expect(encoded.sourceHash).toMatch(/^[a-f0-9]{8}$/u);
        expect(encoded.tags.map(tag => [tag.id, tag.tagName, tag.kind, tag.parentId])).toEqual([
            [1, 'A', 'inline', null],
            [2, 'STRONG', 'inline', 1],
            [3, 'CODE', 'protected-atom', null],
            [4, 'SPAN', 'protected-atom', null],
            [5, 'EM', 'protected-atom', null],
            [6, 'SPAN', 'inline', null],
            [7, 'SECTION', 'protected-atom', null],
        ]);
    });

    it('validates and projects aligned markup back to cloned DOM preserving attributes and protected code nodes', () => {
        const p = makeElement(
            '<p>Visit <a href="https://fluentread.app" rel="noopener">our <em>fast</em> guide</a> with <code>npm run build</code> now.</p>',
        );
        const encoded = encodeInlineMarkup(p);
        // 支持全角写法与空对原子槽 <g3></g3> 规整以及兄弟标签重排。
        const translated = '现在使用＜g3＞＜/g3＞访问<g1>我们的<g2>极速</g2>指南</g1>。';

        const validation = validateProjectedMarkup(encoded, translated);
        expect(validation.ok).toBe(true);
        expect(validation.normalized).toBe('现在使用<g3/>访问<g1>我们的<g2>极速</g2>指南</g1>。');

        const outcome = projectMarkupToClone(p, encoded, translated);
        expect(outcome.projected).toBe(true);
        expect(outcome.fallbackApplied).toBe(false);
        const link = p.querySelector('a')!;
        expect(link.getAttribute('href')).toBe('https://fluentread.app');
        expect(link.getAttribute('rel')).toBe('noopener');
        expect(link.querySelector('em')?.textContent).toBe('极速');
        expect(p.querySelector('code')?.textContent).toBe('npm run build');
        expect(p.textContent).toBe('现在使用npm run build访问我们的极速指南。');
    });

    it('handles plain text paragraphs with zero inline tags cleanly', () => {
        const p = makeElement('<p>Simple plain paragraph</p>');
        const encoded = encodeInlineMarkup(p);
        expect(encoded.tags).toEqual([]);

        const outcome = projectMarkupToClone(p, encoded, '简单纯文本段落');
        expect(outcome).toMatchObject({projected: true, fallbackApplied: false, plainText: '简单纯文本段落'});
        expect(p.textContent).toBe('简单纯文本段落');
    });

    it('deterministically falls back to plain text with diagnostic reason on malformed markup', () => {
        const cases: Array<{html: string; translated: string; reason: string}> = [
            {
                html: '<p>See <a href="/a">link</a> and <em>note</em></p>',
                translated: '查看<g1>链接</g1>',
                reason: 'missing-tag',
            },
            {
                html: '<p>See <a href="/a">link</a></p>',
                translated: '查看<g1>链接',
                reason: 'unbalanced',
            },
            {
                html: '<p>See <a href="/a">link</a></p>',
                translated: '查看</g1><g1>链接</g1>',
                reason: 'unbalanced',
            },
            {
                html: '<p>See <a href="/a">link</a></p>',
                translated: '查看<g99>未知</g99><g1>链接</g1>',
                reason: 'unbalanced',
            },
            {
                html: '<p>See <a href="/a">link</a></p>',
                translated: '查看</g1/>',
                reason: 'unbalanced',
            },
            {
                html: '<p>See <a href="/a">the <strong>doc</strong></a></p>',
                translated: '查看<g2>文档</g2><g1>这里</g1>',
                reason: 'invalid-nesting',
            },
            {
                html: '<p><a href="/a">first</a> <em>second</em></p>',
                translated: '<g1>第一<g2>第二</g2></g1>',
                reason: 'invalid-nesting',
            },
            {
                html: '<p>See <a href="/a">link</a></p>',
                translated: '查看<g1>一</g1><g1>二</g1>',
                reason: 'invalid-nesting',
            },
            {
                html: '<p>See <a href="/a">link</a></p>',
                translated: '查看<g1>   </g1>',
                reason: 'empty-visible-slot',
            },
            {
                html: '<p>See <a href="/a">link</a></p>',
                translated: '查看<g1/>',
                reason: 'empty-visible-slot',
            },
            {
                html: '<p>Run <code>npm test</code></p>',
                translated: '运行<g1>已被篡改</g1>',
                reason: 'protected-atom-mutated',
            },
        ];

        for (const item of cases) {
            const node = makeElement(item.html);
            const encoded = encodeInlineMarkup(node);
            const outcome = projectMarkupToClone(node, encoded, item.translated);
            expect(outcome.projected, item.reason).toBe(false);
            expect(outcome.fallbackApplied, item.reason).toBe(true);
            expect(outcome.reason, item.reason).toBe(item.reason);
            expect(outcome.diagnostic, item.reason).toBeTruthy();
            expect(node.querySelector('a')).toBeNull();
            expect(node.textContent).toBe(outcome.plainText);
        }
    });

    it('handles empty inline wrapper with nested protected atom inside', () => {
        const node = makeElement('<p><a href="/x"><code>cli</code></a></p>');
        const encoded = encodeInlineMarkup(node);
        expect(encoded.serialized).toBe('<g1><g2/></g1>');
        const outcome = projectMarkupToClone(node, encoded, '<g1><g2/></g1>');
        expect(outcome.projected).toBe(true);
        expect(node.querySelector('a code')?.textContent).toBe('cli');
    });

    it('preserves empty protected atom without text content', () => {
        const node = makeElement('<p>Line<br>next</p>');
        const encoded = encodeInlineMarkup(node);
        expect(encoded.serialized).toBe('Line<g1/>next');
        const outcome = projectMarkupToClone(node, encoded, '第一行<g1/>下一行');
        expect(outcome.projected).toBe(true);
        expect(node.querySelector('br')).not.toBeNull();
    });
});

describe('four-layer inline-markup contract and Bergamot adapter', () => {
    it('isolates inline-markup-v1 cache keys from plain single mode', async () => {
        const keys: Array<Record<string, unknown>> = [];
        const policy = createTranslationIdentityPolicy({
            resolveConfiguredModel: (selected, custom) => custom || selected || '',
            serviceTypes: {
                machine: {has: () => true},
                isAI: () => false,
                isAiSdk: () => false,
                isUseAIContext: () => false,
            },
            endpointResolver: {
                resolveOpenAICompatibleEndpoint: () => ({endpoint: ''}),
                aiSdkTransportProfile: 'standard',
            },
            buildTranslationCacheKey: (identity) => {
                keys.push(identity);
                return JSON.stringify(identity);
            },
        });
        const execution = {
            config: {
                service: 'localTranslation',
                from: 'en',
                to: 'zh-Hans',
                useCache: true,
                enableAIContext: false,
                model: {},
                customModel: {},
                proxy: {},
                custom: '',
                deeplx: '',
                newApiUrl: '',
                minimaxBillingPlan: 'payg',
                minimaxRegion: 'cn',
                mimoBillingPlan: 'payg',
                mimoRegion: 'cn',
                azureOpenaiEndpoint: '',
                customBody: {},
                system_role: {},
                user_role: {},
                deepseekApiType: 'chat',
                deepseekThinkingMode: 'auto',
                token: {},
                secret: {},
                requireApiKey: {},
                youdaoAppKey: '',
                youdaoAppSecret: '',
                tencentSecretId: '',
                tencentSecretKey: '',
            },
            service: 'localTranslation',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            enableAIContext: false,
            nativeBatchEnabled: false,
            thinking: 'off' as const,
        };

        const plainKey = policy.buildCacheKey(execution, '<g1>Hello</g1>', '', '', 'single');
        const markupKey = policy.buildCacheKey(execution, '<g1>Hello</g1>', '', '', 'inline-markup-v1');
        expect(plainKey).not.toBe(markupKey);
        expect(keys[1]?.requestMode).toBe('inline-markup-v1');

        // 真实 broker 链路校验 markupMode='inline-markup' 走 inline-markup-v1 独立缓存键
        const brokerKeys: Array<Record<string, unknown>> = [];
        const cacheMap = new Map<string, string>();
        const broker = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => execution.config,
            providers: {
                localTranslation: async (req) => `translated:${String(req.origin)}`,
            },
            cache: {
                get: async (k) => cacheMap.get(k) ?? null,
                set: async (k, v) => { cacheMap.set(k, v); return true; },
                clear: async () => { cacheMap.clear(); },
                cleanup: async () => undefined,
            },
            serviceTypes: {
                machine: {has: () => true},
                isAI: () => false,
                isAiSdk: () => false,
                isUseAIContext: () => false,
            },
            endpointResolver: {
                resolveOpenAICompatibleEndpoint: () => ({endpoint: ''}),
                aiSdkTransportProfile: 'standard',
            },
            promptBuilder: {
                buildPageSummaryPrompt: s => s,
                buildPageSummarySystemPrompt: () => '',
            },
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: () => ({sourceLanguage: 'en', targetLanguage: 'zh-Hans'}),
            resolveConfiguredModel: (s, c) => c || s || '',
            buildTranslationCacheKey: (id) => {
                brokerKeys.push(id);
                return JSON.stringify(id);
            },
        });
        const brokerOut = await broker.translateWithCache({origin: '<g1>Hello</g1>', markupMode: 'inline-markup'});
        expect(brokerOut).toBe('translated:<g1>Hello</g1>');
        expect(brokerKeys.some(entry => entry.requestMode === 'inline-markup-v1')).toBe(true);
    });

    it('validates markupMode and priority across public, offscreen, adapter, and worker protocols', async () => {
        const parsedPublic = parseTranslationRequest({
            origin: '<g1>Hello</g1>',
            markupMode: 'inline-markup',
            priority: 'interactive',
        });
        expect(parsedPublic).toMatchObject({markupMode: 'inline-markup', priority: 'interactive'});
        expect(() => parseTranslationRequest({origin: 'hi', markupMode: 'xml'})).toThrow(TypeError);
        expect(() => parseTranslationRequest({origin: 'hi', priority: 'urgent'})).toThrow(TypeError);

        expect(() => validatePublicTranslationRequest({origin: 'hi', markupMode: 'xml' as 'plain'})).toThrow(TypeError);
        expect(() => validatePublicTranslationRequest({origin: 'hi', priority: 'urgent' as 'batch'})).toThrow(TypeError);
        expect(() => validatePublicTranslationRequest({origin: 'hi', markupMode: 'inline-markup', priority: 'batch'})).not.toThrow();

        const offscreenPayload = parseOffscreenRequest('LOCAL_TRANSLATION_TRANSLATE', {
            requestId: 'req-1',
            model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn,
            text: '<g1>Hi</g1>',
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            format: 'inline-markup',
            priority: 'interactive',
        });
        expect(offscreenPayload).toMatchObject({format: 'inline-markup', priority: 'interactive'});
        expect(() => parseOffscreenRequest('LOCAL_TRANSLATION_TRANSLATE', {
            requestId: 'req-2',
            model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn,
            text: 'Hi',
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            format: 'html',
        })).toThrow();

        const workerPayload = parseLocalTranslationWorkerRequest({
            requestId: 1,
            type: 'translate',
            model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn,
            text: '<g1>Hi</g1>',
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            format: 'inline-markup',
            priority: 'batch',
        });
        expect(workerPayload).toMatchObject({format: 'inline-markup', priority: 'batch'});
        expect(() => parseLocalTranslationWorkerRequest({
            requestId: 2,
            type: 'translate',
            model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn,
            text: 'Hi',
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            priority: 'realtime',
        })).toThrow();

        const sent: unknown[] = [];
        const adapter = createLocalTranslationOffscreenAdapter({
            send: async (message: unknown) => {
                sent.push(message);
                return {success: true, result: '<g1>你好</g1>'};
            },
        } as never);
        const result = await adapter.translate({
            model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn,
            text: '<g1>Hello</g1>',
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            format: 'inline-markup',
            priority: 'interactive',
        });
        expect(result).toBe('<g1>你好</g1>');
        expect(sent[0]).toMatchObject({format: 'inline-markup', priority: 'interactive'});
    });

    it('schedules interactive requests ahead of batch in Bergamot adapter and falls back cleanly', async () => {
        expect(BERGAMOT_MODEL_SPECS.length).toBeGreaterThanOrEqual(3);
        expect(bergamotTranslationChineseMessages['bergamotTranslation.title']).toBeTruthy();
        expect(Object.keys(bergamotTranslationMessages)).toHaveLength(8);

        const unattached = createBergamotTranslationAdapter();
        expect(unattached.hasRuntime()).toBe(false);
        expect(unattached.supportsInlineMarkup()).toBe(false);
        await expect(unattached.translate({text: 'hi', sourceLanguage: 'en', targetLanguage: 'zh'}))
            .rejects.toThrow('BERGAMOT_RUNTIME_NOT_ATTACHED');

        const fallbackAdapter = createBergamotTranslationAdapter({
            fallback: async (input) => `fallback:${input.format}:${input.text}`,
        });
        const fallbackResult = await fallbackAdapter.translate({
            text: '<g1>Hello</g1>',
            sourceLanguage: 'en',
            targetLanguage: 'zh',
            format: 'inline-markup',
        });
        expect(fallbackResult).toMatchObject({
            text: 'fallback:plain:<g1>Hello</g1>',
            alignedMarkup: false,
            engine: 'fallback',
        });

        const order: string[] = [];
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
        const disposeSpy = vi.fn();

        const adapter = createBergamotTranslationAdapter({now: () => 100});
        adapter.attachRuntime({
            id: 'mock-bergamot',
            supportsInlineMarkup: true,
            async translate(input) {
                order.push(`${input.priority}:${input.text}`);
                if (input.text === 'first') await firstGate;
                if (input.text === 'fail') throw new Error('RUNTIME_ERR');
                return `translated:${input.format}:${input.text}`;
            },
            dispose: disposeSpy,
        });
        expect(adapter.hasRuntime()).toBe(true);
        expect(adapter.supportsInlineMarkup()).toBe(true);

        const p1 = adapter.translate({text: 'first', sourceLanguage: 'en', targetLanguage: 'zh', priority: 'batch'});
        const p2 = adapter.translate({text: 'batch-2', sourceLanguage: 'en', targetLanguage: 'zh', priority: 'batch'});
        const p3 = adapter.translate({text: 'urgent', sourceLanguage: 'en', targetLanguage: 'zh', priority: 'interactive', format: 'inline-markup'});
        const p4 = adapter.translate({text: 'fail', sourceLanguage: 'en', targetLanguage: 'zh', priority: 'batch'});
        releaseFirst();

        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
        await expect(p4).rejects.toThrow('RUNTIME_ERR');
        expect(order).toEqual(['batch:first', 'interactive:urgent', 'batch:batch-2', 'batch:fail']);
        expect(r1.alignedMarkup).toBe(false);
        expect(r2.engine).toBe('bergamot-wasm');
        expect(r3).toMatchObject({text: 'translated:inline-markup:urgent', alignedMarkup: true});

        adapter.attachRuntime({
            id: 'plain-only',
            supportsInlineMarkup: false,
            translate: async (input) => `${input.format}:${input.text}`,
        });
        const plainOnly = await adapter.translate({text: '<g1>x</g1>', sourceLanguage: 'en', targetLanguage: 'zh', format: 'inline-markup'});
        expect(plainOnly).toMatchObject({text: 'plain:<g1>x</g1>', alignedMarkup: false});

        await adapter.dispose();
        expect(adapter.hasRuntime()).toBe(false);

        adapter.attachRuntime({
            id: 'with-dispose',
            supportsInlineMarkup: true,
            translate: async () => 'ok',
            dispose: disposeSpy,
        });
        await adapter.dispose();
        expect(disposeSpy).toHaveBeenCalledOnce();
    });
});
