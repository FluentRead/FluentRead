/**
 * @file src/app/popup/popupServicesLoader.ts
 * 文件职责：按需加载 Popup 服务抽屉所需的完整配置权威客户端与服务目录构建函数，将 `store.ts`、`cs-config-runtime` 与 `cs-shared-core` 完全移出 Popup 首屏启动图。
 * 主要内容：仅在用户点击或悬停预热服务摘要入口时动态导入完整配置 store 与自定义/组合服务选项拼装器，返回实时 Config、服务选项构建器及补丁提交端口。
 * 模块边界：不参与 Popup 首屏初始化；普通查看与页面翻译流程绝不导入本模块。
 */

import browser from 'webextension-polyfill';
import {
    config as runtimeConfig,
    configReady,
    handoffPendingConfigPatches,
    requestConfigPatch,
    subscribeConfig,
} from '@/src/services/config/store';
import {normalizeConfig, type Config} from '@/src/core/config/model';
import {options} from '@/src/core/config/catalog';
import {withCustomOpenAIServiceOptions} from '@/src/core/config/customOpenAI';
import {withCompositeTranslationServiceOptions} from '@/src/core/config/compositeTranslation';
import type {ServiceOption} from '@/src/ui/view-model/serviceCatalog';

export interface PopupServicesRuntime {
    config: Config;
    normalize: (value: Config) => Config;
    subscribe: (listener: (config: Config) => void) => () => void;
    persistPatch: (value: unknown) => Promise<void>;
    handoffPending: () => Promise<void>;
    buildServiceOptions: (config: Config, translateLegacy: (text: string) => string) => ServiceOption[];
}

export function buildPopupServiceOptions(
    config: Config,
    translateLegacy: (text: string) => string,
): ServiceOption[] {
    const customNames = new Map([
        ...config.customOpenAIProviders,
        ...config.compositeTranslationProviders,
    ].map(provider => [provider.id, provider.name]));
    return withCompositeTranslationServiceOptions(withCustomOpenAIServiceOptions(
        options.services,
        config.customOpenAIProviders,
        config.customScriptProviders,
    ), config.compositeTranslationProviders)
        .filter((item: {disabled?: boolean}) => !item.disabled)
        .map((item: ServiceOption) => {
            const localizedLabel = customNames.get(item.value) ?? translateLegacy(item.label);
            return {
                ...item,
                label: localizedLabel,
                description: item.description ? translateLegacy(item.description) : item.description,
                searchTerms: [...(item.searchTerms || []), localizedLabel],
            };
        });
}

export async function loadPopupServicesRuntime(): Promise<PopupServicesRuntime> {
    await configReady;
    const sendMessage = browser.runtime.sendMessage.bind(browser.runtime);
    return {
        config: runtimeConfig,
        normalize: normalizeConfig,
        subscribe: subscribeConfig,
        persistPatch: (value: unknown) => requestConfigPatch(value, sendMessage),
        handoffPending: () => handoffPendingConfigPatches(sendMessage, sendMessage),
        buildServiceOptions: buildPopupServiceOptions,
    };
}
