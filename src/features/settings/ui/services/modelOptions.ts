/**
 * @file src/features/settings/ui/services/modelOptions.ts
 *
 * 文件职责：为设置页翻译服务目录与高级配置派生当前实际模型、Thinking 状态和可选择模型列表。
 * 主要内容：统一内置服务与动态 OpenAI-compatible 服务的模型解析，合并内置预设、已发现模型目录与用户手动自定义模型并去重，同时保持手动自定义模型计数与移除边界不受自动发现目录挤占。
 * 模块边界：本文件只创建 Vue 计算状态，不修改配置、不持久化数据也不发起翻译；模型增删仍由 SettingsSections 的原子更新边界负责。
 */

import {computed, type Ref} from 'vue';
import {customModelString, models, resolveConfiguredModel} from '@/src/core/config/catalog';
import type {Config} from '@/src/core/config/model';
import {resolveModelThinkingPreference} from '@/src/core/config/modelThinking';
import {getCustomOpenAIProvider} from '@/src/core/config/customOpenAI';

export interface ConfigurationModelOption {
    value: string;
    label?: string;
    removable?: boolean;
}

export function useServiceModelOptions(config: Ref<Config>, service: Readonly<Ref<string>>) {
    const selectedCustomProvider = computed(() => getCustomOpenAIProvider(
        config.value.customOpenAIProviders,
        service.value,
    ));
    const selectedModel = computed(() => resolveConfiguredModel(
        config.value.model[service.value],
        config.value.customModel[service.value],
    ));
    const selectedModelThinking = computed(() => resolveModelThinkingPreference(
        config.value.modelThinking,
        service.value,
        selectedModel.value,
    ));
    const builtInModels = computed(() => (
        models.get(service.value) || []
    ).filter((model) => model !== customModelString));
    const option = (model: string, removable = false): ConfigurationModelOption => ({
        value: model,
        ...(removable ? {removable: true} : {}),
    });
    const modelOptions = computed<ConfigurationModelOption[]>(() => {
        const provider = selectedCustomProvider.value;
        const discovered = (config.value.discoveredModels?.[service.value] || []).filter(Boolean);
        if (provider) {
            const manualSet = new Set(provider.models);
            const extraDiscovered = Array.from(new Set(discovered)).filter((model) => !manualSet.has(model));
            return [
                ...provider.models.map((model) => option(model, true)),
                ...extraDiscovered.map((model) => option(model)),
            ];
        }

        const builtIn = builtInModels.value.map((model) => option(model));
        const builtInSet = new Set(builtInModels.value);
        const discoveredOnly = Array.from(new Set(discovered)).filter((model) => !builtInSet.has(model));
        const discoveredSet = new Set(discoveredOnly);
        const activeCustomModel = config.value.model[service.value] === customModelString
            ? config.value.customModel[service.value]?.trim()
            : '';
        const customModels = Array.from(new Set([
            ...(config.value.customModels[service.value] || []),
            activeCustomModel,
        ].filter((model): model is string => Boolean(model))))
            .filter((model) => !builtInSet.has(model) && !discoveredSet.has(model));
        return [
            ...builtIn,
            ...discoveredOnly.map((model) => option(model)),
            ...customModels.map((model) => option(model, true)),
        ];
    });
    const customModelCount = computed(() => (
        selectedCustomProvider.value?.models.length
        ?? config.value.customModels[service.value]?.length
        ?? 0
    ));

    return {
        builtInModels,
        customModelCount,
        modelOptions,
        selectedCustomProvider,
        selectedModel,
        selectedModelThinking,
    };
}
