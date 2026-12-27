<!--
 * @file src/features/settings/ui/FeatureServiceSettings.vue
 * 文件职责：在通用设置中默认展开各功能的翻译服务与独立模型分配，沿用默认服务与服务默认模型，标题栏仅在需要处理配置问题时显示提醒状态。
 * 主要内容：按当前配置和功能选择限定缓存事件，复验服务能力，缓存各行模型与凭据提示；桌面端无独立模型行将服务选择器右对齐紧邻连接配置按钮并与常规设置项 320px 右列及多模型行模型选择器对齐，多模型行以单行紧凑横排呈现服务选择器、独立模型选择器（保持“跟随服务默认”与显式模型选择）及连接配置图标按钮，中窄容器堆叠后自动铺满全宽；左侧仅保留单行功能标题，AI 专属功能以紧凑图标徽章配悬停/聚焦提示说明限制，不重复展示冗余模型副标题；关闭的功能服务保留为不可选的当前值并显示已关闭提示，阅读单独支持B站免费讲解，写作保留通用AI限制；配置连接定位到翻译服务页，默认选择保持独立。
 * 模块边界：仅修改父级传入的配置草稿，复用现有字段与自动保存；不保存第二份映射，不发起翻译或测试连接请求。
 -->
<template>
  <SettingsDisclosure
    class="feature-services"
    :class="{'has-model-column': hasAnyModelSelect}"
    default-open
    data-testid="feature-services"
    data-i18n-ignore
    :title="t('featureServices.open')"
    :description="t('featureServices.shortHelp')"
    :status-tone="summaryWarning ? 'warning' : 'neutral'"
  >
    <template v-if="summaryWarning" #status><span class="feature-services-status" :title="summaryWarning">{{ t('featureServices.needsSetup') }}</span></template>
    <SettingsGroup>
      <SettingsItem v-for="row in rows" :key="row.feature.id" :label="t(`featureServices.${row.feature.id}`)">
        <template #copy>
          <div class="feature-service-heading">
            <strong>{{ t(`featureServices.${row.feature.id}`) }}</strong>
            <el-tooltip
              v-if="row.feature.aiOnly"
              effect="light"
              placement="top"
              :show-after="150"
              :teleported="teleported"
              :trigger="['hover', 'focus']"
              :content="t('featureServices.aiOnly')"
            >
              <button
                type="button"
                class="feature-service-ai-only"
                :aria-label="`${t(`featureServices.${row.feature.id}`)} · ${t('featureServices.aiOnly')}`"
              >
                <UiIcon name="sparkles" :size="13" />
              </button>
            </el-tooltip>
          </div>
        </template>
        <div
          class="feature-service-control"
          :class="{'is-with-model': row.showModelSelect}"
          :data-feature-service="row.feature.id"
        >
          <el-select
            class="feature-service-select"
            :model-value="row.selected"
            :empty-values="[null, undefined]"
            :aria-label="t(`featureServices.${row.feature.id}`)"
            filterable
            :wrap-label="false"
            :search-placeholder="t('select.searchService')"
            :disabled="!active"
            :onUpdate:modelValue="row.choose"
          >
            <template #prefix><ServiceIcon :service="row.service" :label="serviceLabel(row.service)" size="small" /></template>
            <el-option v-if="row.feature.inherit" value="" :label="t('featureServices.follow', {service: serviceLabel(config.service)})" />
            <el-option v-for="option in row.choices" :key="option.value" :value="option.value" :label="option.label" :disabled="option.disabled"><span class="feature-service-option"><ServiceIcon :service="option.value" :label="option.label" size="small" />{{ option.label }}</span></el-option>
          </el-select>
          <el-select
            v-if="row.showModelSelect"
            class="feature-model-select"
            :data-feature-model="row.feature.id"
            :model-value="row.modelOverride"
            :empty-values="[null, undefined]"
            :aria-label="`${t(`featureServices.${row.feature.id}`)} · ${t('featureModels.modelLabel')}`"
            :title="row.modelOverride || row.defaultModelLabel"
            filterable
            :show-search-icon="false"
            :wrap-label="false"
            :search-placeholder="t('featureModels.searchModel')"
            :disabled="!active"
            :onUpdate:modelValue="row.chooseModel"
          >
            <el-option value="" :label="row.defaultModelLabel" />
            <el-option v-for="modelOption in row.modelOptions" :key="modelOption" :value="modelOption" :label="modelOption" />
          </el-select>
          <el-tooltip
            effect="light"
            placement="top"
            :show-after="150"
            :teleported="teleported"
            :trigger="['hover', 'focus']"
            :content="t('featureServices.connection')"
          >
            <button
              class="feature-service-connection"
              :class="{'is-attention': Boolean(row.warning)}"
              type="button"
              :aria-label="`${t(`featureServices.${row.feature.id}`)} · ${t('featureServices.connection')}`"
              :disabled="!active"
              :onClick="row.configure"
            >
              <UiIcon name="sliders" :size="15" />
            </button>
          </el-tooltip>
          <small v-if="row.warning" class="feature-service-warning" role="status">{{ row.warning }}</small>
        </div>
      </SettingsItem>
    </SettingsGroup>
  </SettingsDisclosure>
</template>
<script setup lang="ts">
import {computed} from 'vue';
import {useSettingsActionContext} from '../model/useSettingsActionContext';
import {type Config} from '@/src/core/config/model';
import {getAvailableServiceModels} from '@/src/core/config/featureModels';
import {
  featureServiceDefinitions,
  getFeatureModel,
  getFeatureModelOverride,
  getFeatureService,
  isFeatureServiceSupported,
  setFeatureModelOverride,
  setFeatureService,
  supportsFeatureModelSelection,
} from '@/src/core/config/featureServices';
import {isHarnessService, isReadingService} from '@/src/core/config/harness';
import {options, resolveConfiguredModel} from '@/src/core/config/catalog';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {useUiI18n} from '@/src/ui/i18n';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import SettingsGroup from './components/SettingsGroup.vue';
import SettingsDisclosure from './components/SettingsDisclosure.vue';
import SettingsItem from './components/SettingsItem.vue';
type ServiceOption = {value: string; label: string; disabled?: boolean};
const props = withDefaults(defineProps<{config: Config; serviceOptions: readonly ServiceOption[]; active?: boolean}>(), {active: true});
const emit = defineEmits<{'configure-service': [service: string]}>();
const {t, translateLegacy} = useUiI18n();
const {active, capture} = useSettingsActionContext(() => props.active, () => [props.config]);
const labels = computed(() => {
  const result = new Map<string, string>();
  for (const option of props.serviceOptions) if (!result.has(option.value)) result.set(option.value, option.label);
  return result;
});
const serviceLabel = (service: string) => labels.value.get(service)
  || (() => {
    const savedLabel = options.services.find(option => option.value === service)?.label;
    return savedLabel ? translateLegacy(savedLabel) : service;
  })();
const choices = computed(() => {
  const general = props.serviceOptions.filter(option => !option.disabled);
  return {general, ai: general.filter(option => isHarnessService(option.value, props.config.customOpenAIProviders)), reading: general.filter(option => isReadingService(option.value, props.config.customOpenAIProviders))};
});
const USERSCRIPT_FEATURE_IDS = new Set(['hover', 'selection', 'input', 'reading']);
const isUserscript = computed(() => import.meta.env.BROWSER === 'userscript' || browserCapabilities.browser === 'userscript');
const teleported = computed(() => !isUserscript.value);
const visibleFeatureServiceDefinitions = computed(() => (
  isUserscript.value
    ? featureServiceDefinitions.filter(feature => USERSCRIPT_FEATURE_IDS.has(feature.id))
    : featureServiceDefinitions
));
const rows = computed(() => visibleFeatureServiceDefinitions.value.map(feature => {
  const config = props.config, selected = getFeatureService(config, feature), service = selected || config.service;
  const model = getFeatureModel(config, feature), visible = feature.id === 'reading' ? choices.value.reading : feature.aiOnly ? choices.value.ai : choices.value.general;
  const available = visible.some(option => option.value === selected);
  const current = capture();
  const ownsSelection = () => current() && getFeatureService(config, feature) === selected
    && (selected || config.service) === service;
  const supported = isFeatureServiceSupported(feature, service, config.customOpenAIProviders);
  const disabled = config.disabledTranslationServices.includes(service);
  const modelOverride = getFeatureModelOverride(config, feature, service);
  const providerDefaultModel = resolveConfiguredModel(config.model[service], config.customModel[service]).trim();
  const modelOptions = supportsFeatureModelSelection(config, feature, service) && !disabled
    ? getAvailableServiceModels(config, service, [modelOverride])
    : [];
  const showModelSelect = supportsFeatureModelSelection(config, feature, service)
    && !disabled
    && (modelOptions.length > 0 || Boolean(modelOverride));
  const defaultModelLabel = providerDefaultModel
    ? t('featureModels.useProviderDefaultWithModel', {model: providerDefaultModel})
    : t('featureModels.useProviderDefault');
  const message = disabled
    ? t('settings.services.library.serviceDisabledMessage')
    : !supported
    ? t(selected ? 'featureServices.aiOnly' : 'featureServices.needsAi') : getMissingCredentialMessage(service, config, model);
  const needsAttention = Boolean(message && (selected || supported || !feature.aiOnly
    || (feature.id === 'reading' ? config.harness.enabled : config.writing.enabled)));
  return {
    feature, selected, service, model, modelOverride, modelOptions, showModelSelect, defaultModelLabel,
    needsAttention, warning: message ? translateLegacy(message) : '',
    choices: selected && !available ? [{value: selected, label: serviceLabel(selected), disabled: true}, ...visible] : visible,
    choose: (value: unknown) => {
      if (!ownsSelection() || typeof value !== 'string') return;
      const permitted = feature.id === 'reading' ? choices.value.reading : feature.aiOnly ? choices.value.ai : choices.value.general;
      if ((value === '' && feature.inherit) || permitted.some(option => option.value === value)) setFeatureService(config, feature, value);
    },
    chooseModel: (value: unknown) => {
      if (!ownsSelection() || getFeatureModelOverride(config, feature, service) !== modelOverride || typeof value !== 'string') return;
      if (value === '' || modelOptions.includes(value)) setFeatureModelOverride(config, feature, value, service);
    },
    configure: () => {
      if (ownsSelection() && props.serviceOptions.some(option => option.value === service && !option.disabled)) emit('configure-service', service);
    },
  };
}));
const hasAnyModelSelect = computed(() => rows.value.some(row => row.showModelSelect));
// 仅忽略未启用且未单独配置的 AI 功能能力说明；继承服务的缺凭据和已启用功能的问题仍在摘要提醒。
const summaryWarning = computed(() => rows.value.filter(row => row.needsAttention).map(row => `${t(`featureServices.${row.feature.id}`)} · ${row.warning}`).join('\n'));
</script>
<style scoped>
.feature-services {
  container-type: inline-size;
  container-name: feature-services;
  --fr-settings-row-padding-block: 10px;
  --fr-settings-row-min-height: 56px;
}
.feature-services :deep(.settings-item) {
  grid-template-columns: minmax(140px, 1fr) minmax(240px, 320px);
  align-items: center;
  gap: 16px;
  min-height: var(--fr-settings-row-min-height, 56px);
  padding: var(--fr-settings-row-padding-block, 10px) var(--fr-card-padding-inline, 20px);
}
.feature-services.has-model-column :deep(.settings-item) {
  /* 240fr + 8px gap + 276fr + 8px gap + 36px button = 568px, keeping col 2 + col 3 at 320px. */
  grid-template-columns: minmax(136px, 1fr) minmax(380px, 568px);
}
.feature-service-heading {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.feature-service-heading strong {
  min-width: 0;
}
.feature-service-ai-only {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 22px;
  height: 22px;
  margin: -2px 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-xs, 6px);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--fr-color-brand-soft, var(--brand-soft));
  cursor: help;
  transition:
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease);
}
.feature-service-ai-only:hover,
.feature-service-ai-only:focus-visible {
  background: var(--fr-color-brand-soft-strong, var(--brand-soft));
  border-color: var(--fr-color-brand-border, var(--line));
}
.feature-service-ai-only:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}
.feature-service-control {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 6px 8px;
  width: 100%;
  min-width: 0;
}
.feature-services.has-model-column .feature-service-control {
  grid-template-columns: minmax(0, 240fr) minmax(0, 276fr) auto;
}
.feature-services .feature-service-control :deep(.el-select) {
  width: 100%;
  max-width: none;
  min-width: 0;
}
.feature-services .feature-service-control :deep(.el-select .el-select__wrapper) {
  min-height: 36px;
  padding: 4px 10px;
}
.feature-services .feature-service-control :deep(.el-select__selected-item) {
  font-size: var(--fr-text-base, 13px);
}
.feature-service-select {
  grid-column: 1;
}
.feature-model-select {
  grid-column: 2;
}
.feature-service-connection {
  grid-column: -2 / -1;
  justify-self: end;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--fr-control-radius, 8px);
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  transition:
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out, ease),
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}
.feature-service-connection.is-attention {
  color: var(--brand-strong);
  background: var(--fr-color-brand-soft, var(--brand-soft));
}
.feature-service-connection:hover:not(:disabled) {
  color: var(--brand-strong);
  background: var(--fr-color-brand-soft, var(--brand-soft));
  border-color: var(--fr-color-brand-border, var(--line));
}
.feature-service-connection:active:not(:disabled) {
  transform: scale(0.96);
}
.feature-service-connection:disabled {
  opacity: .45;
  cursor: not-allowed;
}
.feature-service-connection:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}
.feature-service-option {
  display: flex;
  align-items: center;
  gap: 9px;
}
.feature-service-warning {
  grid-column: 1 / -1;
  color: var(--fr-warning);
  font-size: var(--fr-text-sm, 12px);
  line-height: var(--fr-leading-ui, 1.45);
}
/* Anchor non-model rows to col 2 beside the sliders button so they align with model selects and 320px SettingsItem controls. */
.feature-services.has-model-column .feature-service-control:not(.is-with-model) .feature-service-select {
  grid-column: 2;
}
.feature-services.has-model-column .feature-service-control:not(.is-with-model) .feature-service-warning {
  grid-column: 2 / -1;
}
@container feature-services (max-width: 680px) {
  .feature-services.has-model-column :deep(.settings-item) {
    grid-template-columns: minmax(0, 1fr);
    align-items: stretch;
    gap: 8px;
  }
  .feature-services.has-model-column .feature-service-control:not(.is-with-model) {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .feature-services.has-model-column .feature-service-control:not(.is-with-model) .feature-service-select {
    grid-column: 1;
  }
  .feature-services.has-model-column .feature-service-control:not(.is-with-model) .feature-service-connection {
    grid-column: 2;
  }
  .feature-services.has-model-column .feature-service-control:not(.is-with-model) .feature-service-warning {
    grid-column: 1 / -1;
  }
}
@container feature-services (max-width: 460px) {
  .feature-services :deep(.settings-item) {
    grid-template-columns: minmax(0, 1fr);
    align-items: stretch;
    gap: 8px;
  }
  .feature-services.has-model-column .feature-service-control {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .feature-services.has-model-column .feature-service-select {
    grid-column: 1;
  }
  .feature-services.has-model-column .feature-model-select {
    grid-column: 1 / -1;
  }
  .feature-services.has-model-column .feature-service-connection {
    grid-column: 2;
    grid-row: 1;
  }
  .feature-services.has-model-column .feature-service-warning {
    grid-column: 1 / -1;
  }
}
@media (any-pointer: coarse) {
  .feature-service-connection {
    width: 40px;
    height: 40px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .feature-service-ai-only,
  .feature-service-connection {
    transition: none;
  }
  .feature-service-connection:active:not(:disabled) {
    transform: none;
  }
}
:global(:root[data-reduced-motion="true"]) .feature-service-ai-only,
:global(:root[data-reduced-motion="true"]) .feature-service-connection {
  transition: none;
}
:global(:root[data-reduced-motion="true"]) .feature-service-connection:active:not(:disabled) {
  transform: none;
}
@media (forced-colors: active) {
  .feature-service-ai-only,
  .feature-service-connection {
    border: 1px solid ButtonText;
  }
}
</style>
