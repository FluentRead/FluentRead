import {describe, expect, it} from 'vitest';

import {services} from '@/src/core/config/catalog';
import {
    getModelThinkingPreference,
    hasModelThinkingPreference,
    isModelThinkingEffort,
    isModelThinkingMode,
    isModelThinkingPreference,
    isModelThinkingPreferenceEnabled,
    isVideoThinkingEffort,
    normalizeModelThinkingMapping,
    normalizeVideoThinkingEffort,
    resolveModelThinkingPreference,
    resolveVideoModelThinkingPreference,
    withModelThinkingPreference,
    withoutModelThinkingPreference,
    type ModelThinkingPreference,
} from '@/src/core/config/modelThinking';
import {
    applyModelThinkingPreference,
    clampModelThinkingEffort,
    describeModelThinkingCapability,
    resolveModelThinkingProtocol,
} from '@/src/services/translation/modelThinking';

describe('模型级 Thinking 配置', () => {
    it('只保留非空服务和模型下的布尔值', () => {
        expect(normalizeModelThinkingMapping(null)).toEqual({});
        expect(normalizeModelThinkingMapping('invalid')).toEqual({});
        expect(normalizeModelThinkingMapping([])).toEqual({});
        expect(normalizeModelThinkingMapping({
            '': {'model-a': true},
            openai: null,
            empty: {'': true, '   ': false, invalid: 'true'},
            valid: {'model-a': true, 'model-b': false, invalid: 1},
        })).toEqual({
            valid: {'model-a': true, 'model-b': false},
        });
    });

    it('缺省为关闭，但能区分显式 false', () => {
        const mapping = {openai: {'model-a': false, 'model-b': true}};
        expect(isModelThinkingPreferenceEnabled(getModelThinkingPreference(mapping, 'openai', 'missing'))).toBe(false);
        expect(isModelThinkingPreferenceEnabled(getModelThinkingPreference(undefined, 'openai', 'model-a'))).toBe(false);
        expect(isModelThinkingPreferenceEnabled(getModelThinkingPreference(mapping, 'openai', 'model-a'))).toBe(false);
        expect(isModelThinkingPreferenceEnabled(getModelThinkingPreference(mapping, 'openai', 'model-b'))).toBe(true);
        expect(hasModelThinkingPreference(mapping, 'openai', 'model-a')).toBe(true);
        expect(hasModelThinkingPreference(mapping, 'openai', 'missing')).toBe(false);
        expect(hasModelThinkingPreference(undefined, 'openai', 'model-a')).toBe(false);
        expect(hasModelThinkingPreference({openai: undefined as unknown as Record<string, boolean>}, 'openai', 'model-a')).toBe(false);
    });

    it('不可变地写入和删除单模型或整个服务，并清理畸形源值', () => {
        const source = {
            openai: {'model-a': true, malformed: 'yes' as unknown as boolean},
            gemini: {'model-b': false},
        };
        const updated = withModelThinkingPreference(source, 'openai', 'model-c', false);
        expect(updated).toEqual({
            openai: {'model-a': true, 'model-c': false},
            gemini: {'model-b': false},
        });
        expect(source.openai).toHaveProperty('malformed');
        expect(withModelThinkingPreference(updated, 'claude', 'model-d', true).claude)
            .toEqual({'model-d': true});
        expect(withModelThinkingPreference(updated, '', 'model-d', true)).toEqual(updated);
        expect(withModelThinkingPreference(updated, 'openai', '   ', true)).toEqual(updated);

        expect(withoutModelThinkingPreference(updated, 'missing', 'model-a')).toEqual(updated);
        expect(withoutModelThinkingPreference(updated, 'openai', 'model-a')).toEqual({
            openai: {'model-c': false},
            gemini: {'model-b': false},
        });
        expect(withoutModelThinkingPreference(updated, 'gemini', 'model-b')).toEqual({
            openai: {'model-a': true, 'model-c': false},
        });
        expect(withoutModelThinkingPreference(updated, 'openai')).toEqual({
            gemini: {'model-b': false},
        });
    });

    it('支持保存和读取 auto、off、on 与各级推理档位，并过滤非法值', () => {
        expect(isModelThinkingEffort('xhigh')).toBe(true);
        expect(isModelThinkingEffort('off')).toBe(false);
        expect(isModelThinkingMode('auto')).toBe(true);
        expect(isModelThinkingMode('ultra')).toBe(false);
        expect(isModelThinkingPreference(true)).toBe(true);
        expect(isModelThinkingPreference('high')).toBe(true);
        expect(isModelThinkingPreference(123)).toBe(false);

        const normalized = normalizeModelThinkingMapping({
            openai: {
                'gpt-6-luna': 'xhigh',
                'gpt-5.4-mini': 'auto',
                'gpt-5.1': 'off',
                legacy: true,
                invalid: 'ultra',
            },
        });
        expect(normalized).toEqual({
            openai: {
                'gpt-6-luna': 'xhigh',
                'gpt-5.4-mini': 'auto',
                'gpt-5.1': 'off',
                legacy: true,
            },
        });
        expect(getModelThinkingPreference(normalized, 'openai', 'gpt-6-luna')).toBe('xhigh');
        expect(getModelThinkingPreference({openai: {broken: 'bad' as unknown as ModelThinkingPreference}}, 'openai', 'broken')).toBeUndefined();
        expect(resolveModelThinkingPreference(normalized, 'openai', 'gpt-6-luna')).toBe('xhigh');
        expect(resolveModelThinkingPreference(normalized, 'openai', 'missing')).toBe(false);
        expect(isModelThinkingPreferenceEnabled(getModelThinkingPreference(normalized, 'openai', 'gpt-6-luna'))).toBe(true);
        expect(isModelThinkingPreferenceEnabled(getModelThinkingPreference(normalized, 'openai', 'gpt-5.4-mini'))).toBe(false);
        expect(isModelThinkingPreferenceEnabled(getModelThinkingPreference(normalized, 'openai', 'gpt-5.1'))).toBe(false);
        expect(isModelThinkingPreferenceEnabled(getModelThinkingPreference({deepseek: {'deepseek-flash': 'on'}}, 'deepseek', 'deepseek-flash'))).toBe(true);
        expect(withModelThinkingPreference(normalized, 'openai', 'gpt-6-luna', 'bad' as unknown as ModelThinkingPreference))
            .toEqual(normalized);
    });
});

describe('模型 Thinking 协议映射', () => {
    const apply = (
        protocol: Parameters<typeof applyModelThinkingPreference>[1]['protocol'],
        service: string,
        model: string,
        enabled: boolean,
        payload: Record<string, unknown> = {model},
    ) => applyModelThinkingPreference(payload, {protocol, service, model, preference: enabled});

    it.each(['deepseek-v4-flash', 'deepseek-flash'])('映射 DeepSeek Chat 的 %s 开关字段', (model) => {
        expect(apply('deepseek-chat', services.deepseek, model, true)).toEqual({
            effect: 'toggle',
            payload: {model, thinking: {type: 'enabled'}},
        });
        expect(apply('deepseek-chat', services.deepseek, model, false).payload)
            .toMatchObject({thinking: {type: 'disabled'}});
    });

    it.each(['deepseek-v4-flash', 'deepseek-flash'])('映射 DeepSeek Responses 的 %s 开关字段', (model) => {
        expect(apply('deepseek-responses', services.deepseek, model, true).payload)
            .toMatchObject({reasoning: {effort: 'high'}});
        expect(apply('deepseek-responses', services.deepseek, model, false).payload)
            .toMatchObject({reasoning: {effort: 'none'}});
    });

    it('只给通义已确认的混合思考模型添加布尔开关', () => {
        expect(apply('tongyi-chat', services.tongyi, 'qwen3.7-plus', true).payload)
            .toMatchObject({enable_thinking: true});
        expect(apply('tongyi-chat', services.tongyi, 'qwen3.7-plus', false).payload)
            .toMatchObject({enable_thinking: false});
        expect(apply('tongyi-chat', services.tongyi, 'qwen-mt-plus', true))
            .toEqual({effect: 'unsupported', payload: {model: 'qwen-mt-plus'}});
        expect(apply('tongyi-chat', services.tongyi, 'qwen3-235b-a22b-thinking-2507', false))
            .toEqual({effect: 'unsupported', payload: {model: 'qwen3-235b-a22b-thinking-2507'}});
        expect(apply('tongyi-chat', services.tongyi, 'qwen-long-latest', true))
            .toEqual({effect: 'unsupported', payload: {model: 'qwen-long-latest'}});
    });

    it.each([
        ['gemini-2.5-flash', true, 'toggle', {thinkingBudget: -1}],
        ['gemini-2.5-flash-lite', false, 'toggle', {thinkingBudget: 0}],
        ['gemini-2.5-pro', true, 'toggle', {thinkingBudget: -1}],
        ['gemini-2.5-pro', false, 'minimum', {thinkingBudget: 128}],
        ['gemini-3.7-flash', true, 'toggle', {thinkingLevel: 'medium'}],
        ['gemini-3.7-flash', false, 'minimum', {thinkingLevel: 'low'}],
        ['gemini-3.8-flash', true, 'toggle', {thinkingLevel: 'medium'}],
        ['gemini-3.8-flash', false, 'minimum', {thinkingLevel: 'low'}],
        ['gemini-4-argon', true, 'toggle', {thinkingLevel: 'medium'}],
        ['gemini-4-argon', false, 'minimum', {thinkingLevel: 'low'}],
        ['gemini-3-flash', false, 'minimum', {thinkingLevel: 'minimal'}],
        ['gemini-3.1-flash-lite', true, 'toggle', {thinkingLevel: 'medium'}],
        ['gemini-3.5-flash', false, 'minimum', {thinkingLevel: 'minimal'}],
        ['gemini-3.6-flash', true, 'toggle', {thinkingLevel: 'medium'}],
        ['gemini-3.1-pro-preview', false, 'minimum', {thinkingLevel: 'low'}],
        ['gemini-3-pro-preview', true, 'toggle', {thinkingLevel: 'high'}],
    ] as const)('映射 Gemini %s 的 %s 状态', (model, enabled, effect, thinkingConfig) => {
        const result = apply(
            'gemini-generate-content',
            services.gemini,
            model,
            enabled,
            {generationConfig: {temperature: 0}},
        );
        expect(result.effect).toBe(effect);
        expect(result.payload).toEqual({
            generationConfig: {temperature: 0, thinkingConfig},
        });
    });

    it('未知 Gemini 模型不猜字段，并防御畸形 generationConfig', () => {
        const payload = {generationConfig: []};
        expect(apply('gemini-generate-content', services.gemini, 'gemini-future', true, payload))
            .toEqual({effect: 'unsupported', payload});
        for (const specializedModel of [
            'gemini-3.1-flash-lite-image',
            'gemini-2.5-flash-preview-tts',
            'gemini-live-2.5-flash-preview',
        ]) {
            expect(apply('gemini-generate-content', services.gemini, specializedModel, true, payload))
                .toEqual({effect: 'unsupported', payload});
        }
        expect(apply('gemini-generate-content', services.gemini, 'gemini-2.5-flash', false, payload).payload)
            .toEqual({generationConfig: {thinkingConfig: {thinkingBudget: 0}}});
        expect(apply(
            'gemini-generate-content',
            services.gemini,
            'gemini-2.5-flash',
            false,
            {generationConfig: 1},
        ).payload).toEqual({generationConfig: {thinkingConfig: {thinkingBudget: 0}}});
        expect(apply('gemini-generate-content', services.gemini, 'gemini-2.5-flash', false, {}).payload)
            .toEqual({generationConfig: {thinkingConfig: {thinkingBudget: 0}}});
    });

    it('映射 Claude 可切换与强制思考模型，未知模型保持不变', () => {
        expect(apply('claude-messages', services.claude, 'claude-fable-5', true))
            .toMatchObject({effect: 'mandatory', payload: {thinking: {type: 'adaptive'}}});
        expect(apply('claude-messages', services.claude, 'claude-mythos-5', false))
            .toEqual({
                effect: 'mandatory',
                payload: {
                    model: 'claude-mythos-5',
                    thinking: {type: 'adaptive'},
                    output_config: {effort: 'low'},
                },
            });
        expect(apply(
            'claude-messages',
            services.claude,
            'claude-fable-5',
            false,
            {output_config: {verbosity: 'low'}},
        ).payload).toEqual({
            thinking: {type: 'adaptive'},
            output_config: {verbosity: 'low', effort: 'low'},
        });
        expect(apply(
            'claude-messages',
            services.claude,
            'claude-fable-5',
            false,
            {output_config: []},
        ).payload).toEqual({
            output_config: {effort: 'low'},
            thinking: {type: 'adaptive'},
        });
        expect(apply(
            'claude-messages',
            services.claude,
            'claude-fable-5',
            false,
            {output_config: 'invalid'},
        ).payload).toEqual({
            output_config: {effort: 'low'},
            thinking: {type: 'adaptive'},
        });
        expect(apply('claude-messages', services.claude, 'claude-sonnet-5', true).payload)
            .toMatchObject({thinking: {type: 'adaptive'}});
        expect(apply('claude-messages', services.claude, 'claude-opus-4-6', false).payload)
            .toMatchObject({thinking: {type: 'disabled'}});
        expect(apply('claude-messages', services.claude, 'claude-haiku-4-5', true).payload)
            .toMatchObject({thinking: {type: 'enabled', budget_tokens: 1024}});
        expect(apply('claude-messages', services.claude, 'claude-sonnet-4-5', false).payload)
            .toMatchObject({thinking: {type: 'disabled'}});
        expect(apply(
            'claude-messages',
            services.claude,
            'claude-haiku-4-5',
            true,
            {model: 'claude-haiku-4-5', max_tokens: 1024},
        )).toEqual({
            effect: 'unsupported',
            payload: {model: 'claude-haiku-4-5', max_tokens: 1024},
        });
        expect(apply('claude-messages', services.claude, 'claude-haiku-4-0', true))
            .toEqual({effect: 'unsupported', payload: {model: 'claude-haiku-4-0'}});
    });

    it('按 Claude 5.5 的不同能力生成有效的思考字段', () => {
        expect(apply('claude-messages', services.claude, 'claude-opus-5-5', false))
            .toMatchObject({effect: 'mandatory', payload: {thinking: {type: 'adaptive'}, output_config: {effort: 'low'}}});
        expect(apply('claude-messages', services.claude, 'claude-opus-5-5', true).payload)
            .toMatchObject({thinking: {type: 'adaptive'}});
        expect(apply('claude-messages', services.claude, 'claude-sonnet-5-5', false).payload)
            .toMatchObject({thinking: {type: 'between_tools'}});
        expect(apply('claude-messages', services.claude, 'claude-sonnet-5-5', true).payload)
            .toMatchObject({thinking: {type: 'adaptive'}});
        expect(apply('claude-messages', services.claude, 'claude-haiku-5-5', false).payload)
            .toMatchObject({thinking: {type: 'disabled'}});
        expect(apply('claude-messages', services.claude, 'claude-haiku-5-5', true).payload)
            .toMatchObject({thinking: {type: 'adaptive'}});
    });

    it('限制 GPT-6.1 Sol 的最低思考档，并支持 GPT-6 与豆包 2.1 的开关', () => {
        expect(apply('openai-chat', services.openai, 'gpt-6.1-sol', false))
            .toMatchObject({effect: 'minimum', payload: {reasoning_effort: 'low'}});
        for (const model of ['gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-terra']) {
            expect(apply('openai-chat', services.openai, model, false).payload).toMatchObject({reasoning_effort: 'none'});
            expect(apply('openai-chat', services.openai, model, true).payload).toMatchObject({reasoning_effort: 'low'});
        }
        for (const model of ['doubao-seed-2-1-lite-260915', 'doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-turbo-260628', 'doubao-seed-evolving']) {
            expect(apply('openai-chat', services.doubao, model, false).payload).toMatchObject({thinking: {type: 'disabled'}});
            expect(apply('openai-chat', services.doubao, model, true).payload).toMatchObject({thinking: {type: 'enabled'}});
        }
        expect(apply('openai-chat', services.doubao, 'doubao-seed-unknown', false))
            .toEqual({effect: 'unsupported', payload: {model: 'doubao-seed-unknown'}});
    });

    it('只给已确认的 OpenAI、OpenRouter 与 Kimi 模型添加兼容字段', () => {
        expect(apply('openai-chat', services.openai, 'gpt-6-astra', true).payload)
            .toMatchObject({reasoning_effort: 'low'});
        expect(apply('openai-chat', services.openai, 'gpt-6-astra', false))
            .toMatchObject({effect: 'minimum', payload: {reasoning_effort: 'low'}});
        expect(apply('openai-chat', services.openai, 'gpt-6.2-astra', false))
            .toMatchObject({effect: 'minimum', payload: {reasoning_effort: 'low'}});
        expect(apply('openai-chat', services.zhipu, 'glm-5.3-flash', false))
            .toMatchObject({effect: 'minimum', payload: {reasoning_effort: 'low'}});
        expect(apply('openai-chat', services.zhipu, 'glm-5.3', true))
            .toMatchObject({effect: 'toggle', payload: {reasoning_effort: 'high'}});
        expect(apply('openai-chat', services.zhipu, 'glm-4.5-flash', false))
            .toMatchObject({effect: 'toggle', payload: {thinking: {type: 'disabled'}}});
        expect(apply('openai-chat', services.zhipu, 'glm-5.2', true))
            .toMatchObject({effect: 'toggle', payload: {thinking: {type: 'enabled'}}});
        expect(apply('openai-chat', services.jieyue, 'step-3.7-flash', false))
            .toMatchObject({effect: 'minimum', payload: {reasoning_effort: 'low'}});
        expect(apply('openai-chat', services.jieyue, 'step-3.7-flash', true))
            .toMatchObject({effect: 'toggle', payload: {reasoning_effort: 'medium'}});
        expect(apply('openai-chat', services.openai, 'gpt-5.6-luna', true).payload)
            .toMatchObject({reasoning_effort: 'low'});
        expect(apply('openai-chat', services.azureOpenai, 'gpt-5.1', false).payload)
            .toMatchObject({reasoning_effort: 'none'});
        expect(apply('openai-chat', services.openai, 'gpt-5-mini', true).payload)
            .toMatchObject({reasoning_effort: 'low'});
        expect(apply('openai-chat', services.openai, 'gpt-5-nano', false))
            .toMatchObject({effect: 'minimum', payload: {reasoning_effort: 'minimal'}});
        expect(apply('openai-chat', services.openrouter, 'google/gemini-3.6-flash', true).payload)
            .toMatchObject({reasoning: {effort: 'medium'}});
        expect(apply('openai-chat', services.openrouter, 'google/gemini-3.5-flash', false))
            .toMatchObject({effect: 'minimum', payload: {reasoning: {effort: 'minimal'}}});
        expect(apply('openai-chat', services.moonshot, 'kimi-k2.5', true).payload)
            .toMatchObject({thinking: {type: 'enabled'}});
        expect(apply('openai-chat', services.moonshot, 'kimi-k2.6', false).payload)
            .toMatchObject({thinking: {type: 'disabled'}});
    });

    it('未知服务或模型保持请求体原样', () => {
        const payload = {model: 'unknown', messages: []};
        expect(apply('openai-chat', services.openrouter, 'openrouter/auto', false, payload))
            .toEqual({effect: 'unsupported', payload});
        expect(apply('openai-chat', services.openai, 'gpt-4.1', true, payload))
            .toEqual({effect: 'unsupported', payload});
        expect(apply('openai-chat', services.moonshot, 'kimi-k3', true, payload))
            .toEqual({effect: 'unsupported', payload});
        expect(apply('openai-chat', 'custom:1', 'private-model', true, payload))
            .toEqual({effect: 'unsupported', payload});
    });

    it('支持协议解析、能力描述、档位收敛与全协议 auto 省略参数', () => {
        expect(resolveModelThinkingProtocol(services.deepseek, 'responses')).toBe('deepseek-responses');
        expect(resolveModelThinkingProtocol(services.deepseek, 'auto')).toBe('deepseek-chat');
        expect(resolveModelThinkingProtocol(services.tongyi)).toBe('tongyi-chat');
        expect(resolveModelThinkingProtocol(services.gemini)).toBe('gemini-generate-content');
        expect(resolveModelThinkingProtocol(services.claude)).toBe('claude-messages');
        expect(resolveModelThinkingProtocol(services.openai)).toBe('openai-chat');

        expect(clampModelThinkingEffort('high', ['low', 'high', 'max'])).toBe('high');
        expect(clampModelThinkingEffort('minimal', ['low', 'high', 'max'])).toBe('low');
        expect(clampModelThinkingEffort('medium', ['low', 'high', 'max'])).toBe('high');
        expect(clampModelThinkingEffort('xhigh', ['low', 'high', 'max'])).toBe('max');
        expect(clampModelThinkingEffort('max', ['minimal', 'low', 'medium', 'high', 'xhigh'])).toBe('xhigh');

        expect(describeModelThinkingCapability({protocol: 'openai-chat', service: services.openai, model: '   '}).kind).toBe('unsupported');
        expect(describeModelThinkingCapability({protocol: 'deepseek-chat', service: services.deepseek, model: 'deepseek-flash'}).kind).toBe('toggle');
        expect(describeModelThinkingCapability({protocol: 'deepseek-responses', service: services.deepseek, model: 'deepseek-flash'}).efforts).toEqual(['low', 'high', 'max']);
        expect(describeModelThinkingCapability({protocol: 'tongyi-chat', service: services.tongyi, model: 'qwen3.8-flash'}).kind).toBe('toggle');
        expect(describeModelThinkingCapability({protocol: 'tongyi-chat', service: services.tongyi, model: 'qwen-mt-plus'}).kind).toBe('unsupported');
        expect(describeModelThinkingCapability({protocol: 'gemini-generate-content', service: services.gemini, model: 'gemini-future'}).kind).toBe('unsupported');
        expect(describeModelThinkingCapability({protocol: 'claude-messages', service: services.claude, model: 'claude-haiku-4-0'}).kind).toBe('unsupported');
        expect(describeModelThinkingCapability({protocol: 'openai-chat', service: services.minimax, model: 'MiniMax-M3'}).kind).toBe('unsupported');
        expect(describeModelThinkingCapability({protocol: 'openai-chat', service: services.zhipu, model: 'glm-4-air'}).kind).toBe('unsupported');
        expect(describeModelThinkingCapability({protocol: 'openai-chat', service: services.jieyue, model: 'step-3'}).kind).toBe('unsupported');

        const base = {model: 'm'};
        expect(applyModelThinkingPreference(base, {protocol: 'deepseek-chat', service: services.deepseek, model: 'deepseek-flash', preference: 'auto'}))
            .toEqual({effect: 'auto', payload: base});
        expect(applyModelThinkingPreference(base, {protocol: 'deepseek-responses', service: services.deepseek, model: 'deepseek-flash', preference: 'auto'}))
            .toEqual({effect: 'auto', payload: base});
        expect(applyModelThinkingPreference(base, {protocol: 'tongyi-chat', service: services.tongyi, model: 'qwen3.8-flash', preference: 'auto'}))
            .toEqual({effect: 'auto', payload: base});
        expect(applyModelThinkingPreference(base, {protocol: 'gemini-generate-content', service: services.gemini, model: 'gemini-3.8-flash', preference: 'auto'}))
            .toEqual({effect: 'auto', payload: base});
        expect(applyModelThinkingPreference(base, {protocol: 'claude-messages', service: services.claude, model: 'claude-opus-5-5', preference: 'auto'}))
            .toEqual({effect: 'auto', payload: base});
        expect(applyModelThinkingPreference(base, {protocol: 'openai-chat', service: services.openai, model: 'gpt-6-luna', preference: 'auto'}))
            .toEqual({effect: 'auto', payload: base});
        // 省略 preference 与 enabled 时回落为默认关闭
        expect(applyModelThinkingPreference(base, {protocol: 'openai-chat', service: services.openai, model: 'gpt-6-luna'}))
            .toEqual({effect: 'toggle', payload: {model: 'm', reasoning_effort: 'none'}});
    });

    it('按所选推理档位准确映射各主流厂商参数并安全收敛不支持档位', () => {
        const applyPref = (
            protocol: Parameters<typeof applyModelThinkingPreference>[1]['protocol'],
            service: string,
            model: string,
            preference: ModelThinkingPreference,
            payload: Record<string, unknown> = {model},
        ) => applyModelThinkingPreference(payload, {protocol, service, model, preference});

        // OpenAI / Azure：支持关闭的 5.2+/6、仅 low..high 的 5.1、不可关闭的 6.1-sol/o3/gpt-5
        expect(applyPref('openai-chat', services.openai, 'gpt-6-luna', 'xhigh'))
            .toEqual({effect: 'effort', payload: {model: 'gpt-6-luna', reasoning_effort: 'xhigh'}});
        expect(applyPref('openai-chat', services.openai, 'gpt-6.1-sol', 'high'))
            .toEqual({effect: 'effort', payload: {model: 'gpt-6.1-sol', reasoning_effort: 'high'}});
        expect(applyPref('openai-chat', services.openai, 'gpt-5.1', 'xhigh'))
            .toEqual({effect: 'effort', payload: {model: 'gpt-5.1', reasoning_effort: 'high'}});
        expect(applyPref('openai-chat', services.openai, 'gpt-5', 'medium'))
            .toEqual({effect: 'effort', payload: {model: 'gpt-5', reasoning_effort: 'medium'}});
        expect(applyPref('openai-chat', services.openai, 'o3', 'off'))
            .toEqual({effect: 'minimum', payload: {model: 'o3', reasoning_effort: 'low'}});
        expect(applyPref('openai-chat', services.openai, 'o4-mini', 'high'))
            .toEqual({effect: 'effort', payload: {model: 'o4-mini', reasoning_effort: 'high'}});
        expect(applyPref('openai-chat', services.openai, 'o1-mini', 'high'))
            .toEqual({effect: 'unsupported', payload: {model: 'o1-mini'}});

        // DeepSeek Responses 档位
        expect(applyPref('deepseek-responses', services.deepseek, 'deepseek-flash', 'minimal'))
            .toEqual({effect: 'effort', payload: {model: 'deepseek-flash', reasoning: {effort: 'low'}}});
        expect(applyPref('deepseek-responses', services.deepseek, 'deepseek-flash', 'max'))
            .toEqual({effect: 'effort', payload: {model: 'deepseek-flash', reasoning: {effort: 'max'}}});

        // Gemini thinkingLevel 档位
        expect(applyPref('gemini-generate-content', services.gemini, 'gemini-3.5-flash-lite', 'high'))
            .toEqual({effect: 'effort', payload: {model: 'gemini-3.5-flash-lite', generationConfig: {thinkingConfig: {thinkingLevel: 'high'}}}});
        expect(applyPref('gemini-generate-content', services.gemini, 'gemini-3-pro-preview', 'medium'))
            .toEqual({effect: 'effort', payload: {model: 'gemini-3-pro-preview', generationConfig: {thinkingConfig: {thinkingLevel: 'high'}}}});

        // Claude adaptive + output_config.effort
        expect(applyPref('claude-messages', services.claude, 'claude-opus-5-5', 'max'))
            .toEqual({effect: 'mandatory', payload: {model: 'claude-opus-5-5', thinking: {type: 'adaptive'}, output_config: {effort: 'max'}}});
        expect(applyPref('claude-messages', services.claude, 'claude-sonnet-5-5', 'medium'))
            .toEqual({effect: 'effort', payload: {model: 'claude-sonnet-5-5', thinking: {type: 'adaptive'}, output_config: {effort: 'medium'}}});
        expect(applyPref('claude-messages', services.claude, 'claude-haiku-5-5', 'xhigh'))
            .toEqual({effect: 'effort', payload: {model: 'claude-haiku-5-5', thinking: {type: 'adaptive'}, output_config: {effort: 'max'}}});

        // 智谱 GLM-5.3 与阶跃 Step 3.7 Flash
        expect(applyPref('openai-chat', services.zhipu, 'glm-5.3', 'max'))
            .toEqual({effect: 'effort', payload: {model: 'glm-5.3', reasoning_effort: 'max'}});
        expect(applyPref('openai-chat', services.zhipu, 'glm-5.3', 'medium'))
            .toEqual({effect: 'effort', payload: {model: 'glm-5.3', reasoning_effort: 'high'}});
        expect(applyPref('openai-chat', services.jieyue, 'step-3.7-flash', 'high'))
            .toEqual({effect: 'effort', payload: {model: 'step-3.7-flash', reasoning_effort: 'high'}});

        // OpenRouter 已知模型（Gemini 4 / GPT-6 / Claude / StepFun）
        expect(applyPref('openai-chat', services.openrouter, 'google/gemini-4-argon', 'high'))
            .toEqual({effect: 'effort', payload: {model: 'google/gemini-4-argon', reasoning: {effort: 'high'}}});
        expect(applyPref('openai-chat', services.openrouter, 'openai/gpt-6-luna', 'xhigh'))
            .toEqual({effect: 'effort', payload: {model: 'openai/gpt-6-luna', reasoning: {effort: 'xhigh'}}});
        expect(applyPref('openai-chat', services.openrouter, 'openai/gpt-6.1-sol', 'off'))
            .toEqual({effect: 'minimum', payload: {model: 'openai/gpt-6.1-sol', reasoning: {effort: 'low'}}});
        expect(applyPref('openai-chat', services.openrouter, 'anthropic/claude-opus-5.5', 'off'))
            .toEqual({effect: 'minimum', payload: {model: 'anthropic/claude-opus-5.5', reasoning: {effort: 'low'}}});
        expect(applyPref('openai-chat', services.openrouter, 'anthropic/claude-sonnet-5.5', 'off'))
            .toEqual({effect: 'toggle', payload: {model: 'anthropic/claude-sonnet-5.5', reasoning: {effort: 'none'}}});
        expect(applyPref('openai-chat', services.openrouter, 'stepfun/step-3.7-flash', 'high'))
            .toEqual({effect: 'effort', payload: {model: 'stepfun/step-3.7-flash', reasoning: {effort: 'high'}}});
    });

    it('通用 OpenAI 兼容网关与未登记 OpenRouter 模型在默认/历史布尔下保持安全，显式选档后透传标准参数', () => {
        const applyPref = (service: string, model: string, preference: ModelThinkingPreference) =>
            applyModelThinkingPreference({model}, {protocol: 'openai-chat', service, model, preference});

        // 历史布尔与 on/auto 保持安全不猜字段
        expect(applyPref('custom:1', 'private-reasoning', false)).toEqual({effect: 'unsupported', payload: {model: 'private-reasoning'}});
        expect(applyPref('custom:1', 'private-reasoning', 'on')).toEqual({effect: 'unsupported', payload: {model: 'private-reasoning'}});
        expect(applyPref('custom:1', 'private-reasoning', 'auto')).toEqual({effect: 'auto', payload: {model: 'private-reasoning'}});

        // 显式选择关闭或档位后发送 reasoning_effort
        expect(applyPref('custom:1', 'private-reasoning', 'off'))
            .toEqual({effect: 'toggle', payload: {model: 'private-reasoning', reasoning_effort: 'none'}});
        expect(applyPref(services.newapi, 'my-new-model', 'high'))
            .toEqual({effect: 'effort', payload: {model: 'my-new-model', reasoning_effort: 'high'}});
        expect(applyPref(services.rapidmlx, 'mlx-community/Qwen3.5-4B-MLX-4bit', 'auto'))
            .toEqual({effect: 'auto', payload: {model: 'mlx-community/Qwen3.5-4B-MLX-4bit'}});
        expect(applyPref(services.rapidmlx, 'mlx-community/Qwen3.5-4B-MLX-4bit', 'low'))
            .toEqual({effect: 'effort', payload: {model: 'mlx-community/Qwen3.5-4B-MLX-4bit', reasoning_effort: 'low'}});
        expect(applyPref(services.openai, 'gpt-7-future', 'max'))
            .toEqual({effect: 'effort', payload: {model: 'gpt-7-future', reasoning_effort: 'xhigh'}});

        // OpenRouter 未登记模型透传 reasoning.effort
        expect(applyPref(services.openrouter, 'deepseek/deepseek-v4.1-flash', false))
            .toEqual({effect: 'unsupported', payload: {model: 'deepseek/deepseek-v4.1-flash'}});
        expect(applyPref(services.openrouter, 'deepseek/deepseek-v4.1-flash', 'off'))
            .toEqual({effect: 'toggle', payload: {model: 'deepseek/deepseek-v4.1-flash', reasoning: {effort: 'none'}}});
        expect(applyPref(services.openrouter, 'deepseek/deepseek-v4.1-flash', 'high'))
            .toEqual({effect: 'effort', payload: {model: 'deepseek/deepseek-v4.1-flash', reasoning: {effort: 'high'}}});
    });

    it('覆盖已验证的 Claude 3.7/4、GLM-4.6、Qwen3 开源混合、Doubao Seed 1.6-2.0 与 OpenRouter Gemini 2.5 / GPT-5.1 默认关思考，且不污染通用代理', () => {
        const applyOff = (
            protocol: Parameters<typeof applyModelThinkingPreference>[1]['protocol'],
            service: string,
            model: string,
        ) => applyModelThinkingPreference({model}, {protocol, service, model, preference: false});

        // Claude 3.7 Sonnet / 4.0 / 4.1 预算思考默认关闭，Haiku 4.0 仍不支持。
        for (const model of ['claude-3-7-sonnet', 'claude-3-7-sonnet-20250219', 'claude-sonnet-4-0', 'claude-opus-4-1', 'claude-sonnet-4-20250514']) {
            expect(applyOff('claude-messages', services.claude, model))
                .toEqual({effect: 'toggle', payload: {model, thinking: {type: 'disabled'}}});
        }
        expect(applyOff('claude-messages', services.claude, 'claude-haiku-4-0'))
            .toEqual({effect: 'unsupported', payload: {model: 'claude-haiku-4-0'}});

        // Zhipu GLM-4.6 系列默认关闭思考。
        expect(applyOff('openai-chat', services.zhipu, 'glm-4.6'))
            .toEqual({effect: 'toggle', payload: {model: 'glm-4.6', thinking: {type: 'disabled'}}});
        expect(applyOff('openai-chat', services.zhipu, 'glm-4.6-flash'))
            .toEqual({effect: 'toggle', payload: {model: 'glm-4.6-flash', thinking: {type: 'disabled'}}});

        // Tongyi / DashScope Qwen3 开源混合模型默认关闭思考，排除 instruct-only 与 thinking-only。
        for (const model of ['qwen3-8b', 'qwen3-32b', 'qwen3-30b-a3b', 'qwen3-235b-a22b', 'qwen3-0.6b']) {
            expect(applyOff('tongyi-chat', services.tongyi, model))
                .toEqual({effect: 'toggle', payload: {model, enable_thinking: false}});
        }
        expect(applyOff('tongyi-chat', services.tongyi, 'qwen3-30b-a3b-instruct-2507'))
            .toEqual({effect: 'unsupported', payload: {model: 'qwen3-30b-a3b-instruct-2507'}});
        expect(applyOff('tongyi-chat', services.tongyi, 'qwen3-235b-a22b-thinking-2507'))
            .toEqual({effect: 'unsupported', payload: {model: 'qwen3-235b-a22b-thinking-2507'}});

        // Doubao Seed 1.6 / 1.8 / 2.0 混合模型默认关闭思考，未知型号保持不动。
        for (const model of ['doubao-seed-1-6', 'doubao-seed-1-6-flash-250828', 'doubao-seed-1-8-251228', 'doubao-seed-2-0-lite']) {
            expect(applyOff('openai-chat', services.doubao, model))
                .toEqual({effect: 'toggle', payload: {model, thinking: {type: 'disabled'}}});
        }
        expect(applyOff('openai-chat', services.doubao, 'doubao-seed-unknown'))
            .toEqual({effect: 'unsupported', payload: {model: 'doubao-seed-unknown'}});

        // OpenRouter Gemini 2.5 Flash / Pro 与 GPT-5.1 默认关闭或降至最低档。
        expect(applyOff('openai-chat', services.openrouter, 'google/gemini-2.5-flash'))
            .toEqual({effect: 'toggle', payload: {model: 'google/gemini-2.5-flash', reasoning: {effort: 'none'}}});
        expect(applyOff('openai-chat', services.openrouter, 'google/gemini-2.5-flash-lite'))
            .toEqual({effect: 'toggle', payload: {model: 'google/gemini-2.5-flash-lite', reasoning: {effort: 'none'}}});
        expect(applyOff('openai-chat', services.openrouter, 'google/gemini-2.5-pro'))
            .toEqual({effect: 'minimum', payload: {model: 'google/gemini-2.5-pro', reasoning: {effort: 'low'}}});
        expect(applyOff('openai-chat', services.openrouter, 'openai/gpt-5.1'))
            .toEqual({effect: 'toggle', payload: {model: 'openai/gpt-5.1', reasoning: {effort: 'none'}}});

        // 通用 OpenAI 兼容代理在默认 false 下绝不注入未知思考字段，避免触发 HTTP 400。
        for (const service of [services.custom, 'custom:proxy-1', services.newapi, services.ollama]) {
            expect(applyOff('openai-chat', service, 'gemini-2.5-flash'))
                .toEqual({effect: 'unsupported', payload: {model: 'gemini-2.5-flash'}});
        }
    });

    it('支持视频字幕独立 Thinking 偏好覆盖与回退 inherit', () => {
        expect(isVideoThinkingEffort('inherit')).toBe(true);
        expect(isVideoThinkingEffort('minimal')).toBe(true);
        expect(isVideoThinkingEffort('invalid')).toBe(false);
        expect(normalizeVideoThinkingEffort('low')).toBe('low');
        expect(normalizeVideoThinkingEffort('bogus')).toBe('inherit');
        const mapping = {gemini: {'gemini-3.8-flash': 'high' as const}};
        expect(resolveVideoModelThinkingPreference(mapping, 'inherit', 'gemini', 'gemini-3.8-flash')).toBe('high');
        expect(resolveVideoModelThinkingPreference(mapping, undefined, 'gemini', 'gemini-3.8-flash')).toBe('high');
        expect(resolveVideoModelThinkingPreference(mapping, 'low', 'gemini', 'gemini-3.8-flash')).toBe('low');
        expect(resolveVideoModelThinkingPreference(mapping, 'off', 'gemini', 'gemini-3.8-flash')).toBe('off');
    });
});
