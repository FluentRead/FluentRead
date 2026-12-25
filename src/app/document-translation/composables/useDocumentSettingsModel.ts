/**
 * @file src/app/document-translation/composables/useDocumentSettingsModel.ts
 * 文件职责：派生文档翻译工作台的服务可用性、默认模型、特征模型覆盖、AI 上下文开关、术语库支持度与凭据告警计算属性。
 * 主要内容：导出 useDocumentSettingsModel composable，集中封装文档级服务/模型读写与缺失凭据校验逻辑。
 * 模块边界：不直接持久化配置或打开弹窗，仅读写传入的 reactive config 与文档级覆盖 ref。
 */
import {computed, type Ref} from 'vue';
import {
  getAvailableServiceModels,
  getCustomOpenAIProvider,
  getFeatureModelOverrideById,
  getMissingCredentialMessage,
  getTranslationServiceUnavailableMessage,
  hasCompositeTranslationAIContext,
  isCompositeTranslationProviderId,
  isTranslationServiceDisabled,
  options as catalogOptions,
  resolveConfiguredModel,
  servicesType,
  setFeatureModelOverride,
  supportsTranslationGlossary,
  type Config,
} from '@/src/app/document-translation';

export interface UseDocumentSettingsModelOptions {
  config: Config;
  documentFeatureDefinition: Parameters<typeof setFeatureModelOverride>[1];
  serviceOptions: Ref<ReadonlyArray<{value: string; label: string}>>;
  documentAIContextOverride: Ref<boolean | null>;
  clearRequestEvidence: () => void;
  t: (key: string, params?: Record<string, string | number>) => string;
  translateLegacy: (text: string) => string;
}

export function useDocumentSettingsModel(opts: UseDocumentSettingsModelOptions) {
  const {config} = opts;
  const effectiveDocumentService = computed(() => config.documentService || config.service);
  const unavailableDocumentServiceLabel = computed(() =>
    config.customOpenAIProviders.find(item => item.id === effectiveDocumentService.value)?.name
    || config.compositeTranslationProviders.find(item => item.id === effectiveDocumentService.value)?.name
    || opts.translateLegacy(catalogOptions.services.find(item => item.value === effectiveDocumentService.value)?.label || effectiveDocumentService.value),
  );
  const followDefaultLabel = computed(() => {
    const name = opts.serviceOptions.value.find(item => item.value === config.service)?.label
      || opts.translateLegacy(catalogOptions.services.find(item => item.value === config.service)?.label || config.service);
    return name ? `${opts.t('featureServices.followDefault')} · ${name}` : opts.t('featureServices.followDefault');
  });
  const activeDocumentModels = computed(() => config.documentService ? config.documentModel : config.model);
  const activeDocumentCustomModels = computed(() => config.documentService ? config.documentCustomModel : config.customModel);
  const documentServiceUnavailableMessage = computed(() => isTranslationServiceDisabled(config.disabledTranslationServices, effectiveDocumentService.value)
    ? opts.t('settings.services.library.serviceDisabledMessage')
    : getTranslationServiceUnavailableMessage(effectiveDocumentService.value));
  const selectedCustomOpenAIProvider = computed(() => getCustomOpenAIProvider(
    config.customOpenAIProviders,
    effectiveDocumentService.value,
  ));
  const documentIsCustomOpenAIProvider = computed(() => Boolean(selectedCustomOpenAIProvider.value));
  const documentUsesModel = computed(() => documentIsCustomOpenAIProvider.value
    || servicesType.isUseModel(effectiveDocumentService.value));
  const documentProviderDefaultModel = computed(() => resolveConfiguredModel(
    config.model[effectiveDocumentService.value],
    config.customModel[effectiveDocumentService.value],
  ).trim());
  const documentModelOptions = computed(() => {
    const service = effectiveDocumentService.value;
    const legacyModel = config.documentService
      ? resolveConfiguredModel(config.documentModel[service], config.documentCustomModel[service])
      : '';
    const overrideModel = getFeatureModelOverrideById(config, 'document', service);
    return getAvailableServiceModels(config, service, [overrideModel, legacyModel]);
  });
  const documentDefaultModelLabel = computed(() => documentProviderDefaultModel.value
    ? opts.t('featureModels.useProviderDefaultWithModel', {model: documentProviderDefaultModel.value})
    : opts.t('featureModels.useProviderDefault'));
  const selectedDocumentModelSelection = computed({
    get: () => getFeatureModelOverrideById(config, 'document', effectiveDocumentService.value),
    set: (value: string) => {
      setFeatureModelOverride(config, opts.documentFeatureDefinition, value, effectiveDocumentService.value);
    },
  });
  const selectedDocumentModel = computed({
    get: () => selectedDocumentModelSelection.value
      || documentProviderDefaultModel.value
      || (config.documentService
        ? resolveConfiguredModel(config.documentModel[effectiveDocumentService.value], config.documentCustomModel[effectiveDocumentService.value])
        : '')
      || documentModelOptions.value[0]
      || '',
    set: (value: string) => {
      setFeatureModelOverride(config, opts.documentFeatureDefinition, value, effectiveDocumentService.value);
    },
  });
  const documentModelValue = computed(() => selectedDocumentModel.value);
  const documentAIContextPreference = computed({
    get: () => opts.documentAIContextOverride.value ?? config.enableAIContext,
    set: (enabled: boolean) => {
      opts.documentAIContextOverride.value = enabled;
      opts.clearRequestEvidence();
    },
  });
  const documentAIContextSupported = computed(() => servicesType.isUseAIContext(effectiveDocumentService.value, documentModelValue.value)
    || hasCompositeTranslationAIContext(config, effectiveDocumentService.value));
  const documentAIContextEnabled = computed(() => Boolean(documentAIContextPreference.value && documentAIContextSupported.value));
  const documentSupportsGlossary = computed(() => isCompositeTranslationProviderId(effectiveDocumentService.value)
    || supportsTranslationGlossary(effectiveDocumentService.value, selectedDocumentModel.value));
  const credentialWarning = computed(() => {
    if (documentServiceUnavailableMessage.value) return documentServiceUnavailableMessage.value;
    if (documentUsesModel.value && !documentModelValue.value.trim()) {
      return documentIsCustomOpenAIProvider.value
        ? '这个自定义服务尚未保存模型，请先前往服务设置添加模型。'
        : '文档翻译模型尚未配置，请先选择模型或填写自定义模型名称。';
    }
    const credentialConfig = {
      ...config,
      model: {...config.model, [effectiveDocumentService.value]: activeDocumentModels.value[effectiveDocumentService.value]},
      customModel: {...config.customModel, [effectiveDocumentService.value]: activeDocumentCustomModels.value[effectiveDocumentService.value]},
    };
    return getMissingCredentialMessage(effectiveDocumentService.value, credentialConfig);
  });

  return {
    effectiveDocumentService,
    unavailableDocumentServiceLabel,
    followDefaultLabel,
    activeDocumentModels,
    activeDocumentCustomModels,
    documentServiceUnavailableMessage,
    selectedCustomOpenAIProvider,
    documentIsCustomOpenAIProvider,
    documentUsesModel,
    documentProviderDefaultModel,
    documentModelOptions,
    documentDefaultModelLabel,
    selectedDocumentModelSelection,
    selectedDocumentModel,
    documentModelValue,
    documentAIContextPreference,
    documentAIContextSupported,
    documentAIContextEnabled,
    documentSupportsGlossary,
    credentialWarning,
  };
}
