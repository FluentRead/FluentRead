/**
 * @file src/app/background/popupViewModelMirror.ts
 * 文件职责：在后台权威配置变更边界将完整 Config 投影为严格非敏感的 PopupViewModelV1，并按最新胜出串行写入 browser.storage.session。
 * 主要内容：实现 projectPopupViewModel 投影（仅暴露 Popup 展示所需标量与预计算的非敏感摘要，零凭据/请求头/计数日志），以及 createPopupViewModelMirror 串行镜像器（订阅全部写入路径、永不回退 configRev、缺失 storage.session 时严禁回落写入 storage.local）。
 * 模块边界：仅在后台权威端运行；不直接修改配置存储、不读取网页内容，也不向非扩展上下文暴露镜像。
 */

import type {Config} from '@/src/core/config/model';
import {
    POPUP_VIEW_MODEL_STORAGE_KEY,
    type PopupQuickTranslationProfileSummary,
    type PopupViewModelV1,
} from '@/src/core/config/popupViewModel';
import {options, resolveConfiguredModel, servicesType} from '@/src/core/config/catalog';
import {getCustomOpenAIProvider} from '@/src/core/config/customOpenAI';
import {featureServiceDefinitions, getFeatureService} from '@/src/core/config/featureServices';
import {enabledQuickTranslationProfiles} from '@/src/core/config/quickTranslation';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {createApiKeyCheckRevision} from '@/src/core/config/apiKeyCheckIdentity';
import {
    getTranslationServiceUnavailableMessage,
    isTranslationServiceAvailable,
} from '@/src/services/translation/capabilities';

const BUILT_IN_SERVICE_LABELS = new Map<string, string>(
    options.services
        .filter((item: {disabled?: boolean}) => !item.disabled)
        .map((item: {value: string; label: string}) => [item.value, item.label]),
);

const VALID_POPUP_MODULE_IDS = new Set(['translation', 'siteRule', 'quickFeatures', 'footer'] as const);
const VALID_POPUP_QUICK_FEATURE_IDS = new Set(['hover', 'selection', 'appearance', 'image', 'document'] as const);

const STYLE_LABELS = new Map<number, string>(
    options.styles
        .filter((item): item is {value: number; label: string; disabled?: boolean} => typeof item.value === 'number' && !item.disabled)
        .map(item => [item.value, item.label]),
);

const SELECTION_TRIGGER_LABELS = new Map<string, string>(
    options.selectionTranslatorTriggers.map((item: {value: string; label: string}) => [item.value, item.label]),
);

export interface PopupViewModelSessionStorage {
    set(items: Record<string, unknown>): Promise<void> | void;
}

export interface PopupViewModelMirrorDependencies {
    ready: Promise<unknown>;
    getConfig: () => Config;
    getRevision: () => number;
    subscribe: (listener: (config: Config) => void) => () => void;
    getExtVersion: () => string;
    sessionStorage?: PopupViewModelSessionStorage;
    warn?: (message: string, error: unknown) => void;
}

export interface PopupViewModelMirror {
    projectCurrent: () => PopupViewModelV1;
    syncNow: () => Promise<PopupViewModelV1>;
    dispose: () => void;
}

/** 将后台权威 Config 投影为 strictly non-sensitive 的 PopupViewModelV1。 */
export function projectPopupViewModel(
    config: Config,
    configRev: number,
    extVersion: string,
): PopupViewModelV1 {
    const customProviderNames: Record<string, string> = {};
    for (const provider of config.customOpenAIProviders) {
        customProviderNames[provider.id] = provider.name;
    }
    for (const provider of config.customScriptProviders) {
        customProviderNames[provider.id] = provider.name;
    }
    for (const provider of config.compositeTranslationProviders) {
        customProviderNames[provider.id] = provider.name;
    }

    const enabledQuickProfiles = enabledQuickTranslationProfiles(config.quickTranslationProfiles);
    const assignedProviders = [...new Set([
        config.service,
        ...featureServiceDefinitions.map(feature => getFeatureService(config, feature) || config.service),
        ...enabledQuickProfiles.map(profile => profile.service).filter(Boolean),
    ])];

    const serviceLabels: Record<string, string> = {};
    const collectLabel = (serviceId: string): void => {
        if (!serviceId || serviceId in serviceLabels) return;
        if (serviceId in customProviderNames) {
            serviceLabels[serviceId] = customProviderNames[serviceId] || serviceId;
            return;
        }
        const builtIn = BUILT_IN_SERVICE_LABELS.get(serviceId);
        if (builtIn) serviceLabels[serviceId] = builtIn;
    };
    for (const serviceId of assignedProviders) collectLabel(serviceId);

    const quickTranslationProfiles: PopupQuickTranslationProfileSummary[] = enabledQuickProfiles.map(profile => {
        const effectiveService = profile.service || config.service;
        collectLabel(effectiveService);
        let model = '';
        if (servicesType.isUseModel(effectiveService)) {
            model = profile.model || resolveConfiguredModel(config.model[effectiveService], config.customModel[effectiveService]);
        }
        return {
            id: profile.id,
            enabled: profile.enabled,
            action: profile.action,
            hotkey: profile.hotkey,
            service: profile.service,
            model,
            serviceAvailable: isTranslationServiceAvailable(effectiveService),
        };
    });

    const selectedCustomOpenAI = getCustomOpenAIProvider(config.customOpenAIProviders, config.service);
    const aiContextModel = selectedCustomOpenAI
        ? config.model[config.service] || selectedCustomOpenAI.models[0] || ''
        : resolveConfiguredModel(config.model[config.service], config.customModel[config.service]);
    const providerSummaryModel = servicesType.isUseModel(config.service) ? aiContextModel : '';

    const disabledMessage = isTranslationServiceDisabled(config.disabledTranslationServices, config.service)
        ? '__SERVICE_DISABLED__'
        : '';
    const unavailableMessage = getTranslationServiceUnavailableMessage(config.service) || '';
    const missingCredential = getMissingCredentialMessage(config.service, config) || '';
    const credentialWarning = disabledMessage || unavailableMessage || missingCredential;

    return {
        v: 1,
        extVersion,
        configRev: Number.isFinite(configRev) && configRev >= 0 ? configRev : 0,
        on: config.on,
        uiLanguage: config.uiLanguage,
        uiLanguageSetupCompleted: config.uiLanguageSetupCompleted,
        theme: config.theme === 'dark' || config.theme === 'light' ? config.theme : 'auto',
        interfaceSkin: config.interfaceSkin,
        interfaceSkinMode: config.interfaceSkinMode,
        interfaceFont: config.interfaceFont,
        animations: config.animations !== false,
        popupModuleOrder: config.popupModuleOrder.filter(id => VALID_POPUP_MODULE_IDS.has(id)),
        popupQuickFeatureOrder: config.popupQuickFeatureOrder.filter(id => VALID_POPUP_QUICK_FEATURE_IDS.has(id)),
        popupQuickFeatureVisibility: {...config.popupQuickFeatureVisibility},
        popupInlineToolVisibility: {...config.popupInlineToolVisibility},
        interfaceVisibility: {
            popupQuickFeatures: config.interfaceVisibility.popupQuickFeatures,
            popupSiteRule: config.interfaceVisibility.popupSiteRule,
            popupFooter: config.interfaceVisibility.popupFooter,
        },
        from: config.from,
        to: config.to,
        service: config.service,
        display: config.display,
        style: config.style,
        styleLabel: STYLE_LABELS.get(config.style) || '默认样式',
        count: config.count,
        autoTranslate: config.autoTranslate,
        browserDefaultTranslationFont: config.browserDefaultTranslationFont,
        translationSidepanelScope: config.translationSidepanelScope === 'window' ? 'window' : 'tab',
        alwaysTranslateDomains: [...config.alwaysTranslateDomains],
        disabledExtensionDomains: [...config.disabledExtensionDomains],
        translationOnlyDomains: [...(config.translationOnlyDomains ?? [])],
        hotkey: config.hotkey,
        customHotkey: config.customHotkey,
        hoverShortcutBeforeDisable: config.hoverShortcutBeforeDisable,
        floatingBallHotkey: config.floatingBallHotkey,
        customFloatingBallHotkey: config.customFloatingBallHotkey,
        sectionTranslationHotkeyEnabled: config.sectionTranslationHotkeyEnabled,
        sectionTranslationHotkey: config.sectionTranslationHotkey,
        customSectionTranslationHotkey: config.customSectionTranslationHotkey,
        selectionTranslatorMode: config.selectionTranslatorMode === 'disabled' || config.selectionTranslatorMode === 'translation-only'
            ? config.selectionTranslatorMode
            : 'bilingual',
        selectionTranslatorModeBeforeDisable: config.selectionTranslatorModeBeforeDisable === 'translation-only'
            ? 'translation-only'
            : 'bilingual',
        disableSelectionTranslator: config.disableSelectionTranslator,
        selectionTranslatorTrigger: config.selectionTranslatorTrigger,
        selectionTriggerLabel: SELECTION_TRIGGER_LABELS.get(config.selectionTranslatorTrigger) || '显示图标',
        disableImageTranslator: config.disableImageTranslator,
        selectionAreaEnabled: config.selectionAreaEnabled,
        selectionAreaHotkey: config.selectionAreaHotkey,
        customSelectionAreaHotkey: config.customSelectionAreaHotkey,
        freeTranslationOrder: [...config.freeTranslationOrder],
        assignedProviders,
        serviceLabels,
        customProviderNames,
        providerSummaryModel,
        credentialWarning,
        apiKeyCheckRevision: createApiKeyCheckRevision(config, config.service),
        quickTranslationProfiles,
    };
}

/**
 * 安装后台 Popup 视图模型 session 镜像：
 * - 任意配置写入后通过最新胜出串行队列更新 `browser.storage.session['fr_popup_vm_v1']`；
 * - 永不回退已写入的 `configRev`；
 * - 缺失 `storage.session` 时只做内存投影与 `popupBootstrap` 响应，绝不回退写入 `storage.local`。
 */
export function createPopupViewModelMirror(
    dependencies: PopupViewModelMirrorDependencies,
): PopupViewModelMirror {
    let disposed = false;
    let readySettled = false;
    let lastWrittenRev = -1;
    let inFlightRev = -1;
    let pendingVm: PopupViewModelV1 | null = null;
    let activeWrite: Promise<void> | null = null;

    const projectCurrent = (overrideConfig?: Config): PopupViewModelV1 => projectPopupViewModel(
        overrideConfig ?? dependencies.getConfig(),
        dependencies.getRevision(),
        dependencies.getExtVersion(),
    );

    const flush = (session: PopupViewModelSessionStorage): Promise<void> => {
        if (activeWrite) return activeWrite;
        activeWrite = (async () => {
            while (!disposed && pendingVm) {
                const candidate = pendingVm;
                pendingVm = null;
                inFlightRev = candidate.configRev;
                try {
                    await session.set({[POPUP_VIEW_MODEL_STORAGE_KEY]: candidate});
                    if (candidate.configRev > lastWrittenRev) lastWrittenRev = candidate.configRev;
                } catch (error) {
                    dependencies.warn?.('[FluentRead] 写入 Popup 视图模型 session 缓存失败', error);
                } finally {
                    inFlightRev = -1;
                }
            }
        })().finally(() => {
            activeWrite = null;
        });
        return activeWrite;
    };

    const scheduleWrite = (vm: PopupViewModelV1): Promise<void> => {
        const session = dependencies.sessionStorage;
        if (disposed || !session) return Promise.resolve();
        if (vm.configRev < Math.max(lastWrittenRev, inFlightRev)) return Promise.resolve();
        if (pendingVm && vm.configRev < pendingVm.configRev) return Promise.resolve();
        pendingVm = vm;
        return flush(session);
    };

    const unsubscribe = dependencies.subscribe((nextConfig) => {
        if (!readySettled || disposed) return;
        void scheduleWrite(projectCurrent(nextConfig));
    });

    void Promise.resolve(dependencies.ready).then(() => {
        if (disposed) return;
        readySettled = true;
        void scheduleWrite(projectCurrent());
    }).catch(() => {});

    return {
        projectCurrent: () => projectCurrent(),
        async syncNow() {
            await dependencies.ready;
            readySettled = true;
            const vm = projectCurrent();
            await scheduleWrite(vm);
            return vm;
        },
        dispose() {
            disposed = true;
            pendingVm = null;
            unsubscribe();
        },
    };
}
