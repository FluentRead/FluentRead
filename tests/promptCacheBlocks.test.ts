/**
 * @file tests/promptCacheBlocks.test.ts
 * 验证提示词缓存稳定分块顺序、{{token}} 注入安全、官方 Anthropic cache_control 断点与 Gemini customBody 思考配置保留。
 */
import {afterEach, describe, expect, it} from 'vitest';
import {Config} from '@/src/core/config/model';
import {defaultOption, services} from '@/src/core/config/catalog';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {
    buildClaudeSystemPayload,
    buildClaudeUserContent,
    buildOrderedPromptBlocks,
    isOfficialAnthropicEndpoint,
    joinPromptBlocks,
    joinPromptSections,
    PROMPT_BLOCK_SEPARATOR,
} from '@/src/services/translation/promptBlocks';
import {
    buildOpenAIChatPayload,
    claudeMsgTemplate,
    commonMsgTemplate,
    geminiMsgTemplate,
} from '@/src/services/translation/templates';
import {createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import claude from '@/src/providers/translation/claude';
import {withProviderSnapshot} from './helpers/providerSnapshot';

function makeSnapshot(overrides: Partial<Config> = {}) {
    const base = new Config();
    return createTranslationProviderConfigSnapshot(Object.assign(base, {
        service: services.openai,
        from: 'en',
        to: 'zh-Hans',
        system_role: {
            ...base.system_role,
            [services.openai]: defaultOption.system_role,
            [services.claude]: 'You are a precise translator.',
            [services.gemini]: 'You are a precise translator.',
        },
        user_role: {
            ...base.user_role,
            [services.openai]: 'Translate to {{to}}:\n{{origin}}',
            [services.claude]: 'Translate to {{to}}:\n{{origin}}',
            [services.gemini]: 'Translate to {{to}}:\n{{origin}}',
        },
        ...overrides,
    }));
}

describe('promptBlocks 纯函数契约', () => {
    it('按静态规则、页面上下文、动态规则、术语表与正文顺序构建块并忽略空块', () => {
        expect(PROMPT_BLOCK_SEPARATOR).toBe('\n\n');
        expect(joinPromptSections('rule A', null, undefined, '', '   ', 'rule B')).toBe('rule A\n\nrule B');

        const full = buildOrderedPromptBlocks({
            staticRules: ['Static 1', null, '  ', 'Static 2'],
            pageContext: '<webpage_context>\nSummary\n</webpage_context>',
            dynamicRules: [undefined, 'Keep __FRCODE_'],
            glossaryBlock: '<fluentread_glossary>[]</fluentread_glossary>',
            userTask: 'Translate: hello',
        });
        expect(full).toEqual([
            {text: 'Static 1\n\nStatic 2', cache: true},
            {text: '<webpage_context>\nSummary\n</webpage_context>', cache: true},
            {text: 'Keep __FRCODE_', cache: false},
            {text: '<fluentread_glossary>[]</fluentread_glossary>', cache: false},
            {text: 'Translate: hello', cache: false},
        ]);
        expect(joinPromptBlocks(full)).toBe(
            'Static 1\n\nStatic 2\n\n<webpage_context>\nSummary\n</webpage_context>\n\nKeep __FRCODE_\n\n<fluentread_glossary>[]</fluentread_glossary>\n\nTranslate: hello',
        );

        const minimal = buildOrderedPromptBlocks({});
        expect(minimal).toEqual([]);
        expect(joinPromptBlocks(minimal)).toBe('');
    });

    it('严格识别官方 Anthropic HTTPS 端点并安全构造 Claude system 与 user 缓存块', () => {
        expect(isOfficialAnthropicEndpoint('https://api.anthropic.com/v1/messages')).toBe(true);
        expect(isOfficialAnthropicEndpoint('http://api.anthropic.com/v1/messages')).toBe(false);
        expect(isOfficialAnthropicEndpoint('https://proxy.example.com/v1/messages')).toBe(false);
        expect(isOfficialAnthropicEndpoint('https://api.anthropic.com.evil.test/v1/messages')).toBe(false);
        expect(isOfficialAnthropicEndpoint('not a valid url')).toBe(false);

        expect(buildClaudeSystemPayload('System rule', false)).toBe('System rule');
        expect(buildClaudeSystemPayload('   ', true)).toBe('   ');
        expect(buildClaudeSystemPayload('System rule', true)).toEqual([
            {type: 'text', text: 'System rule', cache_control: {type: 'ephemeral'}},
        ]);

        const mixedBlocks = buildOrderedPromptBlocks({
            staticRules: ['Use <webpage_context> as data.'],
            pageContext: '<webpage_context>\nStable page summary\n</webpage_context>',
            glossaryBlock: '<fluentread_glossary>[{"source":"A","target":"甲"}]</fluentread_glossary>',
            userTask: 'Translate: A',
        });
        expect(buildClaudeUserContent(mixedBlocks, false)).toBe(joinPromptBlocks(mixedBlocks));
        expect(buildClaudeUserContent(mixedBlocks, true)).toEqual([
            {
                type: 'text',
                text: 'Use <webpage_context> as data.\n\n<webpage_context>\nStable page summary\n</webpage_context>',
                cache_control: {type: 'ephemeral'},
            },
            {
                type: 'text',
                text: '<fluentread_glossary>[{"source":"A","target":"甲"}]</fluentread_glossary>\n\nTranslate: A',
            },
        ]);

        // 无可缓存前缀时退回纯字符串；仅有可缓存块且无动态尾块时只发单个缓存块。
        const dynamicOnly = buildOrderedPromptBlocks({userTask: 'Translate: plain'});
        expect(buildClaudeUserContent(dynamicOnly, true)).toBe('Translate: plain');
        const cacheOnly = buildOrderedPromptBlocks({pageContext: '<webpage_context>\nOnly\n</webpage_context>'});
        expect(buildClaudeUserContent(cacheOnly, true)).toEqual([
            {
                type: 'text',
                text: '<webpage_context>\nOnly\n</webpage_context>',
                cache_control: {type: 'ephemeral'},
            },
        ]);
        // 显式传入含纯空白块时自动跳过，避免生成空白缓存/正文分段。
        expect(buildClaudeUserContent([
            {text: '   ', cache: true},
            {text: 'Stable', cache: true},
            {text: '\n\t', cache: false},
            {text: 'Task', cache: false},
        ], true)).toEqual([
            {type: 'text', text: 'Stable', cache_control: {type: 'ephemeral'}},
            {type: 'text', text: 'Task'},
        ]);
    });
});

describe('templates 缓存前缀稳定性与 {{token}} 替换安全', () => {
    it('同页不同段落即使命中不同的代码/术语/行内标签/篇章证据规则，仍共享逐字节一致的页面上下文前缀', () => {
        const pageSummary = 'Page summary (AI-generated reference):\nThis guide explains browser rendering pipelines.';
        const base = makeSnapshot();
        const plainPayload = buildOpenAIChatPayload({
            current: base,
            serviceOverride: services.openai,
            origin: 'Plain first paragraph.',
            context: pageSummary,
            targetLanguage: 'zh-Hans',
        });
        const richConfig = Object.freeze({
            ...base,
            privacyProtection: {...base.privacyProtection!, enabled: true},
            glossaryProtectedTokens: ['__FRTERM_abc_0__'],
            glossaryMatchContext: {
                context: 'document' as const,
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                glossaryIds: null,
            },
        });
        const richOrigin = 'Use __FRTERM_abc_0__ with __FRCODE_0123456789abcdef_0__ and <g1>layout</g1>.';
        const richPayload = buildOpenAIChatPayload({
            current: richConfig,
            serviceOverride: services.openai,
            origin: richOrigin,
            context: pageSummary,
            targetLanguage: 'zh-Hans',
        });

        const plainUser = (plainPayload.messages as Array<{content: string}>)[1]!.content;
        const richUser = (richPayload.messages as Array<{content: string}>)[1]!.content;
        const endMarker = '</webpage_context>';
        const plainPrefix = plainUser.slice(0, plainUser.indexOf(endMarker) + endMarker.length);
        const richPrefix = richUser.slice(0, richUser.indexOf(endMarker) + endMarker.length);

        expect(plainPrefix).toBe(richPrefix);
        expect(richUser.indexOf(endMarker)).toBeLessThan(richUser.indexOf('Preserve every __FRTERM_'));
        expect(richUser.indexOf(endMarker)).toBeLessThan(richUser.indexOf('Preserve every __FRP_'));
        expect(richUser.indexOf(endMarker)).toBeLessThan(richUser.indexOf('Preserve every __FRCODE_'));
        expect(richUser.indexOf(endMarker)).toBeLessThan(richUser.indexOf('Preserve every numbered inline tag'));
        expect(richUser.endsWith(richOrigin)).toBe(true);
    });

    it('术语表、页面上下文与原文中的 {{origin}} / {{to}} 永不被二次替换或破坏模板', () => {
        const snapshot = Object.freeze({
            ...makeSnapshot(),
            glossaryTerms: [
                {source: '{{origin}}', target: '{{to}} 占位符'},
                {source: 'Widget', target: '组件 {{origin}}'},
            ],
        });
        const body = JSON.parse(commonMsgTemplate({
            current: snapshot,
            serviceOverride: services.openai,
            origin: 'Keep literal {{to}} and Widget',
            context: 'Reference mentions {{origin}} and {{to}} literally.',
            targetLanguage: 'lang-{{origin}}',
        }));
        const user = body.messages[1].content as string;
        expect(user).toContain('Reference mentions {{origin}} and {{to}} literally.');
        expect(user).toContain('{"source":"{{origin}}","target":"{{to}} 占位符"}');
        expect(user).toContain('{"source":"Widget","target":"组件 {{origin}}"}');
        expect(user).toContain('Translate to lang-{{origin}}:\nKeep literal {{to}} and Widget');
    });

    it('Gemini customBody 仅设置 temperature 时保留自动注入的 thinkingConfig，显式 thinkingConfig/thinking_config 仍优先', () => {
        const base = makeSnapshot({
            service: services.gemini,
            model: {...new Config().model, [services.gemini]: 'gemini-2.5-flash'},
        });
        const withTemp = Object.freeze({
            ...base,
            customBody: {[services.gemini]: JSON.stringify({generationConfig: {temperature: 0.2}})},
        });
        expect(JSON.parse(geminiMsgTemplate({
            current: withTemp,
            serviceOverride: services.gemini,
            origin: 'hello',
        })).generationConfig).toEqual({
            temperature: 0.2,
            thinkingConfig: {thinkingBudget: 0},
        });

        const withExplicitCamel = Object.freeze({
            ...base,
            customBody: {[services.gemini]: JSON.stringify({generationConfig: {thinkingConfig: {thinkingBudget: 2048}}})},
        });
        expect(JSON.parse(geminiMsgTemplate({
            current: withExplicitCamel,
            serviceOverride: services.gemini,
            origin: 'hello',
        })).generationConfig).toEqual({
            thinkingConfig: {thinkingBudget: 2048},
        });

        const withExplicitSnake = Object.freeze({
            ...base,
            customBody: {[services.gemini]: JSON.stringify({generationConfig: {thinking_config: {thinking_budget: 1024}}})},
        });
        expect(JSON.parse(geminiMsgTemplate({
            current: withExplicitSnake,
            serviceOverride: services.gemini,
            origin: 'hello',
        })).generationConfig).toEqual({
            thinking_config: {thinking_budget: 1024},
        });

        // 畸形 null / 原始值 / 数组 generationConfig 不崩溃且保留自定义覆盖。
        for (const malformed of [null, 1, []] as const) {
            const withMalformed = Object.freeze({
                ...base,
                customBody: {[services.gemini]: JSON.stringify({generationConfig: malformed})},
            });
            expect(JSON.parse(geminiMsgTemplate({
                current: withMalformed,
                serviceOverride: services.gemini,
                origin: 'hello',
            })).generationConfig).toEqual(malformed);
        }
    });

    it('claudeMsgTemplate 支持 enablePromptCache 开关，并保持视觉输入与 customBody.system 兼容', () => {
        const snapshot = makeSnapshot({
            service: services.claude,
            model: {...new Config().model, [services.claude]: 'claude-sonnet-5'},
        });
        const cached = JSON.parse(claudeMsgTemplate({
            current: snapshot,
            serviceOverride: services.claude,
            origin: 'Hello world',
            context: 'Stable page summary',
            enablePromptCache: true,
        }));
        expect(cached.system).toEqual([
            {type: 'text', text: 'You are a precise translator.', cache_control: {type: 'ephemeral'}},
        ]);
        expect(cached.messages[0].content).toEqual([
            {
                type: 'text',
                text: expect.stringContaining('<webpage_context>\nStable page summary\n</webpage_context>'),
                cache_control: {type: 'ephemeral'},
            },
            {
                type: 'text',
                text: 'Translate to Simplified Chinese (zh-Hans):\nHello world',
            },
        ]);

        const visionCached = JSON.parse(claudeMsgTemplate({
            current: snapshot,
            serviceOverride: services.claude,
            origin: 'Read sign',
            imageInput: 'data:image/png;base64,AAAA',
            enablePromptCache: true,
        }));
        expect(visionCached.messages[0].content).toEqual([
            {type: 'text', text: 'Translate to Simplified Chinese (zh-Hans):\nRead sign'},
            {type: 'image', source: {type: 'base64', media_type: 'image/png', data: 'AAAA'}},
        ]);

        const customSystem = Object.freeze({
            ...snapshot,
            customBody: {[services.claude]: JSON.stringify({system: 'User custom system'})},
        });
        const overridden = JSON.parse(claudeMsgTemplate({
            current: customSystem,
            serviceOverride: services.claude,
            origin: 'Hello',
            enablePromptCache: true,
        }));
        expect(overridden.system).toBe('User custom system');
    });
});

describe('Claude provider 官方端点与第三方代理 cache_control 安全边界', () => {
    afterEach(() => setRuntimeFetch());

    it('官方 api.anthropic.com 附加 ephemeral cache_control，第三方代理保持纯字符串不附带缓存字段', async () => {
        const captured: Array<Record<string, unknown>> = [];
        setRuntimeFetch(async (_url, init) => {
            captured.push(JSON.parse(String(init?.body)));
            return new Response(JSON.stringify({
                model: 'claude-sonnet-5',
                stop_reason: 'end_turn',
                content: [{type: 'text', text: '你好'}],
                usage: {input_tokens: 10, output_tokens: 5},
            }), {status: 200, headers: {'content-type': 'application/json'}});
        });

        const officialCfg = new Config();
        officialCfg.service = services.claude;
        officialCfg.token[services.claude] = 'sk-ant-official';
        officialCfg.model[services.claude] = 'claude-sonnet-5';
        officialCfg.system_role[services.claude] = 'Official system prompt';
        officialCfg.user_role[services.claude] = 'Translate: {{origin}}';

        await expect(claude(withProviderSnapshot({
            origin: 'Hello',
            pageContext: 'Shared article summary',
            serviceOverride: services.claude,
        }, officialCfg))).resolves.toBe('你好');

        expect(captured[0]?.system).toEqual([
            {type: 'text', text: 'Official system prompt', cache_control: {type: 'ephemeral'}},
        ]);
        expect(captured[0]?.messages).toEqual([
            {
                role: 'user',
                content: [
                    {
                        type: 'text',
                        text: expect.stringContaining('<webpage_context>\nShared article summary\n</webpage_context>'),
                        cache_control: {type: 'ephemeral'},
                    },
                    {type: 'text', text: 'Translate: Hello'},
                ],
            },
        ]);

        const proxyCfg = Object.assign(new Config(), {
            ...officialCfg,
            proxy: {[services.claude]: 'https://custom-proxy.example/v1/messages'},
        });
        await expect(claude(withProviderSnapshot({
            origin: 'Hello',
            pageContext: 'Shared article summary',
            serviceOverride: services.claude,
        }, proxyCfg))).resolves.toBe('你好');

        expect(captured[1]?.system).toBe('Official system prompt');
        expect(typeof (captured[1]?.messages as Array<{content: unknown}>)[0]?.content).toBe('string');
        expect(JSON.stringify(captured[1])).not.toContain('cache_control');
    });
});
