/**
 * @file src/core/config/featureServices.ts
 * 文件职责：定义功能与翻译服务及模型的对应关系，供设置中心、Popup、文档工作区与各运行时统一读取和修改现有配置字段。
 * 主要内容：区分继承默认、独立翻译服务与仅支持 AI 的功能，单独允许阅读使用B站免费讲解而不开放写作；统一解析和写入各功能的显式模型覆盖（含“跟随服务默认”与文档/输入框/阅读/写作的同步语义），并在切换服务时维护旧模型或文档镜像的一致性。
 * 模块边界：只操作调用方传入的配置草稿，不保存数据、不调用供应商、不维护第二份功能状态；各运行时继续读取同一配置字段。
 */
import type {Config} from './model';
import {customModelString, models, resolveConfiguredModel, services, servicesType} from './catalog';
import {isHarnessService, isReadingService, resolveHarnessModel} from './harness';
import {isCustomOpenAIProviderId, type CustomOpenAIProvider} from './customOpenAI';
import {isCompositeTranslationProviderId} from './compositeTranslation';
import {isFeatureModelOverrideService, normalizeModelIdentifierValue} from './featureModels';

export const featureServiceDefinitions = [
    {id: 'hover', field: 'hoverTranslationService', inherit: true, aiOnly: false},
    {id: 'selection', field: 'selectionTranslationService', inherit: true, aiOnly: false},
    {id: 'input', field: 'inputBoxTranslationService', inherit: true, aiOnly: false},
    {id: 'video', field: 'videoService', inherit: true, aiOnly: false},
    {id: 'document', field: 'documentService', inherit: true, aiOnly: false},
    {id: 'image', field: 'imageTranslationService', inherit: true, aiOnly: false},
    {id: 'area', field: 'areaTranslationService', inherit: true, aiOnly: false},
    {id: 'reading', field: 'harness', inherit: true, aiOnly: true},
    {id: 'writing', field: 'writing', inherit: true, aiOnly: true},
] as const;
export type FeatureServiceDefinition = typeof featureServiceDefinitions[number];
export type FeatureServiceId = FeatureServiceDefinition['id'];

const featureDefinitionById = new Map<FeatureServiceId, FeatureServiceDefinition>(
    featureServiceDefinitions.map(definition => [definition.id, definition]),
);

function resolveEffectiveFeatureService(
    config: Partial<Config> & {service: string},
    feature: FeatureServiceDefinition,
    serviceOverride?: string,
): string {
    if (serviceOverride !== undefined) return serviceOverride;
    const raw = config[feature.field];
    const configured = typeof raw === 'string' ? raw : raw?.service || '';
    return configured || config.service;
}

function resolveDocumentLegacyOverride(
    config: Partial<Config>,
    service: string,
): string {
    if (!config.documentService) return '';
    const documentModel = resolveConfiguredModel(config.documentModel?.[service], config.documentCustomModel?.[service]).trim();
    if (!documentModel) return '';
    const providerDefault = resolveConfiguredModel(config.model?.[service], config.customModel?.[service]).trim();
    return documentModel !== providerDefault ? documentModel : '';
}

function mirrorDocumentModelSelection(config: Config, service: string, model: string): void {
    if (!servicesType.isUseModel(service)) return;
    if (!model) {
        if (config.model[service] !== undefined) config.documentModel[service] = config.model[service];
        if (config.customModel[service] !== undefined) config.documentCustomModel[service] = config.customModel[service];
        else delete config.documentCustomModel[service];
        return;
    }
    if (isCustomOpenAIProviderId(service) || service === services.chatgptPlan || models.get(service)?.includes(model)) {
        config.documentModel[service] = model;
        delete config.documentCustomModel[service];
        return;
    }
    config.documentCustomModel[service] = model;
    config.documentModel[service] = customModelString;
}

function readFeatureModelOverride(
    config: Partial<Config> & {service: string},
    feature: FeatureServiceDefinition,
    serviceOverride?: string,
): string {
    const service = resolveEffectiveFeatureService(config, feature, serviceOverride);
    if (!service) return '';
    if (feature.id === 'reading') {
        return service === services.bilibili ? '' : normalizeModelIdentifierValue(config.harness?.model);
    }
    if (feature.id === 'writing') return normalizeModelIdentifierValue(config.writing?.model);
    if (feature.id === 'input') return normalizeModelIdentifierValue(config.inputBoxTranslationModel);
    const explicit = normalizeModelIdentifierValue(config.featureModels?.[feature.id]?.[service]);
    if (feature.id === 'document') {
        const legacy = resolveDocumentLegacyOverride(config, service);
        if (legacy && legacy !== explicit) return legacy;
    }
    return explicit;
}

/** 阅读验证过的匿名模型不能被自动提升为写作能力。 */
export function isFeatureServiceSupported(feature: FeatureServiceDefinition, service: string, customProviders: readonly CustomOpenAIProvider[] = []): boolean {
    return !feature.aiOnly || (feature.id === 'reading' ? isReadingService(service, customProviders) : isHarnessService(service, customProviders));
}

export function getFeatureService(config: Config, feature: FeatureServiceDefinition): string {
    const value = config[feature.field];
    return typeof value === 'string' ? value : value.service;
}

export function setFeatureService(config: Config, feature: FeatureServiceDefinition, service: string): void {
    if (getFeatureService(config, feature) === service) return;
    if (feature.field === 'harness' || feature.field === 'writing') {
        config[feature.field].service = service;
        config[feature.field].model = '';
    } else {
        config[feature.field] = service;
        if (feature.field === 'inputBoxTranslationService') config.inputBoxTranslationModel = '';
        if (feature.field === 'documentService') {
            const effective = service || config.service;
            const explicit = config.featureModels?.document?.[effective]?.trim() || '';
            if (!explicit) mirrorDocumentModelSelection(config, effective, '');
        }
    }
}

/** 判定当前功能在所选服务下是否应展示独立模型选择器（排除机器翻译、组合服务、本地模型和固定匿名模型）。 */
export function supportsFeatureModelSelection(
    config: Config,
    feature: FeatureServiceDefinition,
    serviceOverride?: string,
): boolean {
    const service = resolveEffectiveFeatureService(config, feature, serviceOverride);
    if (!service || isCompositeTranslationProviderId(service)) return false;
    if (feature.id === 'reading' && service === services.bilibili) return false;
    if (!isFeatureServiceSupported(feature, service, config.customOpenAIProviders)) return false;
    return isFeatureModelOverrideService(service);
}

/** 读取指定功能的显式模型覆盖；空字符串表示“跟随服务默认”。 */
export function getFeatureModelOverride(
    config: Config,
    feature: FeatureServiceDefinition,
    serviceOverride?: string,
): string {
    return readFeatureModelOverride(config, feature, serviceOverride);
}

/** 供各运行时按功能 ID 读取显式模型覆盖，兼容仅含部分字段的配置快照。 */
export function getFeatureModelOverrideById(
    config: Partial<Config> & {service: string},
    featureId: FeatureServiceId,
    serviceOverride?: string,
): string {
    const feature = featureDefinitionById.get(featureId);
    return feature ? readFeatureModelOverride(config, feature, serviceOverride) : '';
}

/** 设置或清除指定功能的显式模型覆盖；传入空字符串恢复“跟随服务默认”。 */
export function setFeatureModelOverride(
    config: Config,
    feature: FeatureServiceDefinition,
    model: string,
    serviceOverride?: string,
): void {
    const normalized = normalizeModelIdentifierValue(model);
    if (feature.id === 'reading') {
        config.harness.model = normalized;
        return;
    }
    if (feature.id === 'writing') {
        config.writing.model = normalized;
        return;
    }
    if (feature.id === 'input') {
        config.inputBoxTranslationModel = normalized;
        return;
    }
    const service = resolveEffectiveFeatureService(config, feature, serviceOverride);
    if (!service) return;
    const nextFeatureModels = {...config.featureModels};
    const nextServiceMap = {...(nextFeatureModels[feature.id] || {})};
    if (normalized) nextServiceMap[service] = normalized;
    else delete nextServiceMap[service];
    if (Object.keys(nextServiceMap).length > 0) nextFeatureModels[feature.id] = nextServiceMap;
    else delete nextFeatureModels[feature.id];
    config.featureModels = nextFeatureModels;
    if (feature.id === 'document') {
        mirrorDocumentModelSelection(config, service, normalized);
    }
}

export function getFeatureModel(config: Config, feature: FeatureServiceDefinition): string {
    if (feature.id === 'reading') return resolveHarnessModel(config).model;
    const service = getFeatureService(config, feature) || config.service;
    const override = readFeatureModelOverride(config, feature, service);
    if (override) return override;
    return resolveConfiguredModel(config.model[service], config.customModel[service]);
}

/** 按功能 ID 解析最终生效模型（优先功能覆盖，否则回落到该服务的默认模型）。 */
export function getFeatureModelById(
    config: Partial<Config> & {service: string},
    featureId: FeatureServiceId,
    serviceOverride?: string,
): string {
    const feature = featureDefinitionById.get(featureId);
    if (!feature) return '';
    if (featureId === 'reading' && !serviceOverride) return resolveHarnessModel(config as Config).model;
    const service = resolveEffectiveFeatureService(config, feature, serviceOverride);
    const override = readFeatureModelOverride(config, feature, service);
    if (override) return override;
    return resolveConfiguredModel(config.model?.[service], config.customModel?.[service]);
}
