/**
 * @file src/features/settings/ui/services/modelThinkingOptions.ts
 * 文件职责：根据当前服务、模型、协议与已保存偏好，派生深度思考选择器的可选项、有效展示值与兼容性提示文案键。
 * 主要内容：复用翻译层单源能力描述，分别组装 effort、toggle、generic 与 unsupported 四类视图模型，确保界面仅展示目标模型实际支持的档位，并保留历史布尔偏好向对应档位的平滑映射。
 * 模块边界：纯视图模型推导，不读写配置存储、不绑定 Vue 响应式状态也不发起网络请求；由扩展设置页与 Userscript 设置面板共享。
 */
import {
    isModelThinkingEffort,
    isModelThinkingPreferenceEnabled,
    type ModelThinkingMode,
    type ModelThinkingPreference,
} from '@/src/core/config/modelThinking';
import {
    clampModelThinkingEffort,
    describeModelThinkingCapability,
    isLocalQwenTranslation,
    resolveModelThinkingProtocol,
    type ModelThinkingCapability,
} from '@/src/services/translation/modelThinking';

export interface ModelThinkingSelectOption {
    value: ModelThinkingMode;
    labelKey: string;
}

export interface ModelThinkingNoteSpec {
    key: string;
    params?: Record<string, string>;
}

export interface ModelThinkingControlView {
    capability: ModelThinkingCapability;
    editable: boolean;
    selectedValue: ModelThinkingMode | '';
    options: readonly ModelThinkingSelectOption[];
    note?: ModelThinkingNoteSpec;
}

export function resolveModelThinkingControlView(input: {
    service: string;
    model: string;
    deepseekApiType?: string;
    preference?: ModelThinkingPreference;
    connection?: Parameters<typeof isLocalQwenTranslation>[0];
}): ModelThinkingControlView {
    const protocol = resolveModelThinkingProtocol(input.service, input.deepseekApiType);
    const capability = describeModelThinkingCapability({
        protocol,
        service: input.service,
        model: input.model,
    });
    const preference = input.preference;

    if (capability.kind === 'unsupported') {
        return {
            capability,
            editable: false,
            selectedValue: '',
            options: [],
            note: input.model.trim() ? {key: 'modelThinking.note.unsupported'} : undefined,
        };
    }

    if (capability.kind === 'toggle') {
        const selectedValue: ModelThinkingMode = preference === 'auto'
            ? 'auto'
            : isModelThinkingPreferenceEnabled(preference) ? 'on' : 'off';
        const note: ModelThinkingNoteSpec = !capability.canDisable
            ? {key: 'modelThinking.note.minimumToggle', params: {param: capability.parameterHint!}}
            : protocol === 'deepseek-chat'
                ? {key: 'modelThinking.note.deepseekChat'}
                : {key: 'modelThinking.note.toggle', params: {param: capability.parameterHint!}};
        return {
            capability,
            editable: true,
            selectedValue,
            options: [
                {value: 'auto', labelKey: 'modelThinking.option.auto'},
                {value: 'off', labelKey: capability.canDisable ? 'modelThinking.option.off' : 'modelThinking.option.minimum'},
                {value: 'on', labelKey: 'modelThinking.option.on'},
            ],
            note,
        };
    }

    if (capability.kind === 'generic') {
        const selectedValue: ModelThinkingMode = preference === 'off' || (!preference && input.connection
            && isLocalQwenTranslation(input.connection, input.service, input.model))
            ? 'off'
            : isModelThinkingEffort(preference)
                ? clampModelThinkingEffort(preference, capability.efforts)
                : 'auto';
        return {
            capability,
            editable: true,
            selectedValue,
            options: [
                {value: 'auto', labelKey: 'modelThinking.option.autoGeneric'},
                {value: 'off', labelKey: 'modelThinking.option.offNone'},
                ...capability.efforts.map((effort) => ({
                    value: effort,
                    labelKey: `modelThinking.option.${effort}`,
                })),
            ],
            note: {key: 'modelThinking.note.generic', params: {param: capability.parameterHint!}},
        };
    }

    const selectedValue: ModelThinkingMode = preference === 'auto'
        ? 'auto'
        : isModelThinkingEffort(preference)
            ? clampModelThinkingEffort(preference, capability.efforts)
            : isModelThinkingPreferenceEnabled(preference)
                ? capability.defaultActiveEffort!
                : capability.canDisable ? 'off' : capability.minimumEffort!;

    const options: ModelThinkingSelectOption[] = [
        {value: 'auto', labelKey: 'modelThinking.option.auto'},
        ...(capability.canDisable ? [{value: 'off' as const, labelKey: 'modelThinking.option.off'}] : []),
        ...capability.efforts.map((effort) => ({
            value: effort,
            labelKey: `modelThinking.option.${effort}`,
        })),
    ];

    const note: ModelThinkingNoteSpec = !capability.canDisable
        ? {
            key: 'modelThinking.note.minimum',
            params: {effort: capability.minimumEffort!, param: capability.parameterHint!},
        }
        : {
            key: 'modelThinking.note.effort',
            params: {param: capability.parameterHint!},
        };

    return {
        capability,
        editable: true,
        selectedValue,
        options,
        note,
    };
}
