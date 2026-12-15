import {describe, expect, it} from 'vitest';

import {services} from '@/src/core/config/catalog';
import {resolveModelThinkingControlView} from '@/src/features/settings/ui/services/modelThinkingOptions';

describe('设置页深度思考视图模型', () => {
    it('本机直译默认值随地址切换，保留用户选择的自动模式', () => {
        const connection = {custom: 'http://localhost:8090/v1', customBody: {}, proxy: {}};
        const input = {service: services.custom, model: 'Qwen/Qwen4-35B-A3B', connection};
        expect(resolveModelThinkingControlView(input).selectedValue).toBe('off');
        expect(resolveModelThinkingControlView({...input, preference: 'auto'}).selectedValue).toBe('auto');
        connection.custom = 'https://example.com/v1';
        expect(resolveModelThinkingControlView(input).selectedValue).toBe('auto');
    });

    it('为支持关闭的档位模型生成自动、关闭与精确档位，并平滑映射历史布尔与越界档位', () => {
        const defaultView = resolveModelThinkingControlView({
            service: services.openai,
            model: 'gpt-6-luna',
        });
        expect(defaultView.editable).toBe(true);
        expect(defaultView.selectedValue).toBe('off');
        expect(defaultView.options.map((item) => item.value)).toEqual([
            'auto', 'off', 'low', 'medium', 'high', 'xhigh',
        ]);
        expect(defaultView.note).toEqual({
            key: 'modelThinking.note.effort',
            params: {param: 'reasoning_effort'},
        });

        expect(resolveModelThinkingControlView({
            service: services.openai,
            model: 'gpt-6-luna',
            preference: true,
        }).selectedValue).toBe('low');

        expect(resolveModelThinkingControlView({
            service: services.openai,
            model: 'gpt-6-luna',
            preference: 'auto',
        }).selectedValue).toBe('auto');

        // gpt-5.1 不支持 xhigh，视图层同步收敛到 high
        expect(resolveModelThinkingControlView({
            service: services.openai,
            model: 'gpt-5.1',
            preference: 'xhigh',
        }).selectedValue).toBe('high');
    });

    it('为不可关闭的档位模型省略关闭项并展示最低可用档位提示', () => {
        const view = resolveModelThinkingControlView({
            service: services.openai,
            model: 'gpt-6.1-sol',
            preference: false,
        });
        expect(view.editable).toBe(true);
        expect(view.selectedValue).toBe('low');
        expect(view.options.map((item) => item.value)).toEqual([
            'auto', 'low', 'medium', 'high', 'xhigh',
        ]);
        expect(view.note).toEqual({
            key: 'modelThinking.note.minimum',
            params: {effort: 'low', param: 'reasoning_effort'},
        });

        const glm = resolveModelThinkingControlView({
            service: services.zhipu,
            model: 'glm-5.3',
            preference: 'max',
        });
        expect(glm.selectedValue).toBe('max');
        expect(glm.options.map((item) => item.value)).toEqual(['auto', 'low', 'high', 'max']);
    });

    it('为二值模型仅展示自动/关闭/开启，并区分 DeepSeek Chat 与不可关闭预算模型提示', () => {
        const deepseekChat = resolveModelThinkingControlView({
            service: services.deepseek,
            model: 'deepseek-flash',
            deepseekApiType: 'chat',
            preference: false,
        });
        expect(deepseekChat.editable).toBe(true);
        expect(deepseekChat.selectedValue).toBe('off');
        expect(deepseekChat.options.map((item) => item.value)).toEqual(['auto', 'off', 'on']);
        expect(deepseekChat.note).toEqual({key: 'modelThinking.note.deepseekChat'});

        const deepseekResponses = resolveModelThinkingControlView({
            service: services.deepseek,
            model: 'deepseek-flash',
            deepseekApiType: 'responses',
            preference: 'high',
        });
        expect(deepseekResponses.options.map((item) => item.value)).toEqual(['auto', 'off', 'low', 'high', 'max']);
        expect(deepseekResponses.selectedValue).toBe('high');

        const tongyi = resolveModelThinkingControlView({
            service: services.tongyi,
            model: 'qwen3.8-flash',
            preference: true,
        });
        expect(tongyi.selectedValue).toBe('on');
        expect(tongyi.note).toEqual({
            key: 'modelThinking.note.toggle',
            params: {param: 'enable_thinking'},
        });

        expect(resolveModelThinkingControlView({
            service: services.tongyi,
            model: 'qwen3.8-flash',
            preference: 'auto',
        }).selectedValue).toBe('auto');

        const gemini25Pro = resolveModelThinkingControlView({
            service: services.gemini,
            model: 'gemini-2.5-pro',
            preference: false,
        });
        expect(gemini25Pro.options.map((item) => item.labelKey)).toEqual([
            'modelThinking.option.auto',
            'modelThinking.option.minimum',
            'modelThinking.option.on',
        ]);
        expect(gemini25Pro.note).toEqual({
            key: 'modelThinking.note.minimumToggle',
            params: {param: 'generationConfig.thinkingConfig.thinkingBudget'},
        });
    });

    it('为未逐模型验证的通用兼容服务与 OpenRouter 默认展示自动（不传参）并支持显式选档', () => {
        const genericDefault = resolveModelThinkingControlView({
            service: 'custom:1',
            model: 'my-private-reasoning-model',
            preference: false,
        });
        expect(genericDefault.editable).toBe(true);
        expect(genericDefault.selectedValue).toBe('auto');
        expect(genericDefault.options.map((item) => item.value)).toEqual([
            'auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh',
        ]);
        expect(genericDefault.note).toEqual({
            key: 'modelThinking.note.generic',
            params: {param: 'reasoning_effort'},
        });

        expect(resolveModelThinkingControlView({
            service: 'custom:1',
            model: 'my-private-reasoning-model',
            preference: 'off',
        }).selectedValue).toBe('off');

        const openrouterGeneric = resolveModelThinkingControlView({
            service: services.openrouter,
            model: 'deepseek/deepseek-v4.1-flash',
            preference: 'max',
        });
        expect(openrouterGeneric.selectedValue).toBe('xhigh');
        expect(openrouterGeneric.note).toEqual({
            key: 'modelThinking.note.generic',
            params: {param: 'reasoning.effort'},
        });
    });

    it('为明确不支持或空模型禁用选择器并只在有模型时给出说明', () => {
        const unsupported = resolveModelThinkingControlView({
            service: services.openai,
            model: 'gpt-4.1',
            preference: 'high',
        });
        expect(unsupported.editable).toBe(false);
        expect(unsupported.selectedValue).toBe('');
        expect(unsupported.options).toEqual([]);
        expect(unsupported.note).toEqual({key: 'modelThinking.note.unsupported'});

        const emptyModel = resolveModelThinkingControlView({
            service: services.openai,
            model: '   ',
        });
        expect(emptyModel.editable).toBe(false);
        expect(emptyModel.note).toBeUndefined();
    });
});
