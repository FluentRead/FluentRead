<!--
 * @file src/features/settings/ui/services/SmartRoutingSettings.vue
 * 文件职责：在翻译服务设置中提供智能分级路由（Smart Tiered Routing）的配置界面与实时文本分级预览。
 * 主要内容：提供显式启停开关、仅思考/分级服务/混合三态策略分段切换、快速档与深度档非组合服务选择器、三档 Thinking Effort 矩阵与目标模型能力实时收敛徽章、失败回退主服务开关、折叠式字符阈值调优，以及交互式示例文本实时复杂度与路由预览。
 * 模块边界：本组件属于设置 UI 编排层，复用 core/config/smartRouting 与 services/translation/smartRouting 纯决策规则，仅消费 tokens.css 语义变量和 smartRouting 模块化多语言文案，不发起网络请求也不直接写浏览器存储。
 -->
<template>
  <SettingsGroup
    id="smart-routing-settings"
    data-testid="smart-routing-settings"
    :title="t('smartRouting.title')"
    :description="t('smartRouting.description')"
  >
    <SettingsItem
      :label="t('smartRouting.enabled')"
      :description="t('smartRouting.enabledDescription')"
    >
      <el-switch
        :model-value="routing.enabled"
        class="settings-toggle"
        data-testid="smart-routing-enabled"
        :aria-label="t('smartRouting.enabled')"
        @change="updateRouting({ enabled: Boolean($event) })"
      />
    </SettingsItem>

    <template v-if="routing.enabled">
      <SettingsItem :label="t('smartRouting.mode')">
        <SegmentedControl
          :model-value="routing.mode"
          :options="modeOptions"
          :label="t('smartRouting.mode')"
          data-testid="smart-routing-mode"
          @update:model-value="updateRouting({ mode: $event as SmartRoutingMode })"
        />
      </SettingsItem>

      <template v-if="routing.mode !== 'thinking-only'">
        <SettingsItem
          :label="t('smartRouting.fastService')"
          :description="t('smartRouting.fastServiceDescription')"
        >
          <div class="smart-routing-service-field">
            <el-select
              :model-value="routing.fastService"
              data-testid="smart-routing-fast-service"
              :aria-label="t('smartRouting.fastService')"
              @update:model-value="updateRouting({ fastService: String($event || '') })"
            >
              <el-option value="" :label="t('smartRouting.followPrimary')" />
              <el-option
                v-for="item in routableServiceOptions"
                :key="item.value"
                :value="item.value"
                :label="item.label"
                :disabled="item.disabled"
              />
            </el-select>
            <p v-if="fastServiceWarning" class="smart-routing-warning" role="alert" data-testid="smart-routing-fast-warning">
              {{ fastServiceWarning }}
            </p>
          </div>
        </SettingsItem>

        <SettingsItem
          :label="t('smartRouting.deepService')"
          :description="t('smartRouting.deepServiceDescription')"
        >
          <div class="smart-routing-service-field">
            <el-select
              :model-value="routing.deepService"
              data-testid="smart-routing-deep-service"
              :aria-label="t('smartRouting.deepService')"
              @update:model-value="updateRouting({ deepService: String($event || '') })"
            >
              <el-option value="" :label="t('smartRouting.followPrimary')" />
              <el-option
                v-for="item in routableServiceOptions"
                :key="item.value"
                :value="item.value"
                :label="item.label"
                :disabled="item.disabled"
              />
            </el-select>
            <p v-if="deepServiceWarning" class="smart-routing-warning" role="alert" data-testid="smart-routing-deep-warning">
              {{ deepServiceWarning }}
            </p>
          </div>
        </SettingsItem>

        <SettingsItem
          :label="t('smartRouting.fallbackToPrimary')"
          :description="t('smartRouting.fallbackToPrimaryDescription')"
        >
          <el-switch
            :model-value="routing.fallbackToPrimary"
            class="settings-toggle"
            data-testid="smart-routing-fallback"
            :aria-label="t('smartRouting.fallbackToPrimary')"
            @change="updateRouting({ fallbackToPrimary: Boolean($event) })"
          />
        </SettingsItem>
      </template>

      <div v-if="routing.mode !== 'tiered-service'" class="smart-routing-matrix" data-testid="smart-routing-thinking-matrix">
        <div class="smart-routing-section-head">
          <strong>{{ t('smartRouting.thinkingMatrix') }}</strong>
          <p>{{ t('smartRouting.thinkingMatrixDescription') }}</p>
        </div>
        <div class="smart-routing-tier-grid">
          <div
            v-for="row in tierMatrixRows"
            :key="row.tier"
            class="smart-routing-tier-card"
            :data-tier-row="row.tier"
          >
            <div class="smart-routing-tier-head">
              <strong>{{ t(`smartRouting.tier.${row.tier}`) }}</strong>
              <span class="smart-routing-target-label">{{ row.serviceLabel }}</span>
            </div>
            <el-select
              :model-value="row.selectedValue"
              :data-tier-thinking="row.tier"
              :aria-label="t(`smartRouting.tier.${row.tier}`)"
              @update:model-value="updateTierThinking(row.tier, $event as ModelThinkingMode)"
            >
              <el-option
                v-for="opt in thinkingSelectOptions"
                :key="opt.value"
                :value="opt.value"
                :label="t(opt.labelKey)"
              />
            </el-select>
            <span
              class="smart-routing-capability-badge"
              :class="row.supported ? 'is-supported' : 'is-unsupported'"
              :data-tier-effective="row.tier"
            >
              {{ row.badgeText }}
            </span>
          </div>
        </div>
      </div>

      <details class="smart-routing-thresholds" data-testid="smart-routing-thresholds">
        <summary>{{ t('smartRouting.thresholdsSummary') }}</summary>
        <div class="smart-routing-threshold-fields">
          <SettingsItem :label="t('smartRouting.simpleMaxChars')">
            <SettingsNumberInput
              :model-value="routing.simpleMaxChars"
              :unit="t('smartRouting.charsUnit')"
              :aria-label="t('smartRouting.simpleMaxChars')"
              :min="MIN_SMART_ROUTING_SIMPLE_MAX_CHARS"
              :max="MAX_SMART_ROUTING_SIMPLE_MAX_CHARS"
              :step="10"
              :onChange="updateSimpleMaxChars"
            />
          </SettingsItem>
          <SettingsItem :label="t('smartRouting.complexMinChars')">
            <SettingsNumberInput
              :model-value="routing.complexMinChars"
              :unit="t('smartRouting.charsUnit')"
              :aria-label="t('smartRouting.complexMinChars')"
              :min="Math.max(MIN_SMART_ROUTING_COMPLEX_MIN_CHARS, routing.simpleMaxChars + MIN_SMART_ROUTING_TIER_GAP_CHARS)"
              :max="MAX_SMART_ROUTING_COMPLEX_MIN_CHARS"
              :step="20"
              :onChange="updateComplexMinChars"
            />
          </SettingsItem>
        </div>
      </details>

      <div class="smart-routing-preview" data-testid="smart-routing-preview">
        <label class="smart-routing-preview-label">
          <strong>{{ t('smartRouting.previewTitle') }}</strong>
          <textarea
            :value="sampleText"
            rows="3"
            class="smart-routing-textarea"
            data-testid="smart-routing-sample-input"
            :placeholder="t('smartRouting.previewPlaceholder')"
            @input="sampleText = ($event.target as HTMLTextAreaElement).value"
          />
        </label>
        <p v-if="previewSummary" class="smart-routing-preview-result" role="status" data-testid="smart-routing-preview-result">
          {{ previewSummary }}
        </p>
      </div>
    </template>
  </SettingsGroup>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue';
import {resolveConfiguredModel, servicesType} from '@/src/core/config/catalog';
import {isCompositeTranslationProviderId} from '@/src/core/config/compositeTranslation';
import type {Config} from '@/src/core/config/model';
import type {ModelThinkingMode, ModelThinkingPreference} from '@/src/core/config/modelThinking';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {
  MAX_SMART_ROUTING_COMPLEX_MIN_CHARS,
  MAX_SMART_ROUTING_SIMPLE_MAX_CHARS,
  MIN_SMART_ROUTING_COMPLEX_MIN_CHARS,
  MIN_SMART_ROUTING_SIMPLE_MAX_CHARS,
  MIN_SMART_ROUTING_TIER_GAP_CHARS,
  normalizeSmartRoutingPreferences,
  SMART_ROUTING_TIERS,
  type SmartRoutingMode,
  type SmartRoutingPreferences,
  type SmartRoutingTier,
} from '@/src/core/config/smartRouting';
import {getModelThinkingCapability, resolveModelThinkingProtocol} from '@/src/services/translation/modelThinking';
import {createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import {clampTierThinkingForModel, resolveSmartRoutingPlan} from '@/src/services/translation/smartRouting';
import {useUiI18n} from '@/src/ui/i18n';
import SegmentedControl from '../components/SegmentedControl.vue';
import SettingsGroup from '../components/SettingsGroup.vue';
import SettingsItem from '../components/SettingsItem.vue';
import SettingsNumberInput from '../components/SettingsNumberInput.vue';

export interface SmartRoutingServiceOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

const props = defineProps<{
  config: Config;
  serviceOptions: readonly SmartRoutingServiceOption[];
}>();

const {t} = useUiI18n();
const sampleText = ref('');

const routing = computed<SmartRoutingPreferences>(() => normalizeSmartRoutingPreferences(props.config.smartRouting));

const modeOptions = computed(() => [
  {value: 'thinking-only', label: t('smartRouting.mode.thinking-only')},
  {value: 'tiered-service', label: t('smartRouting.mode.tiered-service')},
  {value: 'hybrid', label: t('smartRouting.mode.hybrid')},
]);

const thinkingSelectOptions: readonly {value: ModelThinkingMode; labelKey: string}[] = [
  {value: 'off', labelKey: 'modelThinking.option.off'},
  {value: 'auto', labelKey: 'modelThinking.option.auto'},
  {value: 'minimal', labelKey: 'modelThinking.option.minimal'},
  {value: 'low', labelKey: 'modelThinking.option.low'},
  {value: 'medium', labelKey: 'modelThinking.option.medium'},
  {value: 'high', labelKey: 'modelThinking.option.high'},
  {value: 'xhigh', labelKey: 'modelThinking.option.xhigh'},
  {value: 'max', labelKey: 'modelThinking.option.max'},
];

const routableServiceOptions = computed(() => props.serviceOptions.filter(
  item => item.value !== 'machine' && item.value !== 'ai' && !isCompositeTranslationProviderId(item.value),
));

function serviceLabel(serviceId: string): string {
  return props.serviceOptions.find(item => item.value === serviceId)?.label || serviceId;
}

function getServiceRouteWarning(serviceId: string): string {
  if (!serviceId) return '';
  if (isTranslationServiceDisabled(props.config.disabledTranslationServices, serviceId)) {
    return t('smartRouting.serviceDisabledWarning');
  }
  if (getMissingCredentialMessage(serviceId, props.config)) {
    return t('smartRouting.serviceUnconfiguredWarning');
  }
  return '';
}

const fastServiceWarning = computed(() => getServiceRouteWarning(routing.value.fastService));
const deepServiceWarning = computed(() => getServiceRouteWarning(routing.value.deepService));

function resolveTierTargetService(tier: SmartRoutingTier): string {
  if (routing.value.mode === 'thinking-only') return props.config.service;
  const candidate = tier === 'simple'
    ? routing.value.fastService
    : tier === 'complex'
      ? routing.value.deepService
      : '';
  if (candidate && !getServiceRouteWarning(candidate)) return candidate;
  return props.config.service;
}

function formatThinkingPreference(value: ModelThinkingPreference): string {
  if (value === true || value === 'on') return t('modelThinking.option.on');
  if (value === false || value === 'off') return t('modelThinking.option.off');
  return t(`modelThinking.option.${value}`);
}

const tierMatrixRows = computed(() => SMART_ROUTING_TIERS.map((tier) => {
  const targetService = resolveTierTargetService(tier);
  const targetModel = resolveConfiguredModel(props.config.model[targetService], props.config.customModel[targetService]);
  const capability = getModelThinkingCapability({
    protocol: resolveModelThinkingProtocol(targetService, props.config.deepseekApiType),
    service: targetService,
    model: targetModel,
  });
  const selectedValue = routing.value.thinkingByTier[tier] as ModelThinkingMode;
  const supported = capability.kind !== 'unsupported';
  const effective = clampTierThinkingForModel(selectedValue, capability, 'off');
  return {
    tier,
    serviceLabel: serviceLabel(targetService),
    selectedValue,
    supported,
    badgeText: supported
      ? t('smartRouting.capabilityBadge', {effective: formatThinkingPreference(effective)})
      : t('smartRouting.capabilityUnsupported'),
  };
}));

const previewSummary = computed(() => {
  if (!sampleText.value.trim()) return '';
  const snapshot = createTranslationProviderConfigSnapshot({
    ...props.config,
    smartRouting: routing.value,
  });
  const plan = resolveSmartRoutingPlan({
    config: snapshot,
    primaryService: props.config.service,
    origin: sampleText.value,
    resolveSelectedModel: (service) => resolveConfiguredModel(props.config.model[service], props.config.customModel[service]),
    isServiceSupported: (service) => servicesType.machine.has(service) || servicesType.isAI(service),
    getMissingCredentialMessage: (service, cfg) => getMissingCredentialMessage(service, cfg),
  });
  return t('smartRouting.previewResult', {
    tier: t(`smartRouting.tier.${plan.tier}`),
    score: plan.score,
    service: serviceLabel(plan.service),
    thinking: formatThinkingPreference(plan.thinking),
  });
});

function updateRouting(patch: Partial<SmartRoutingPreferences>): void {
  props.config.smartRouting = normalizeSmartRoutingPreferences({
    ...routing.value,
    ...patch,
    thinkingByTier: {
      ...routing.value.thinkingByTier,
      ...(patch.thinkingByTier ?? {}),
    },
  });
}

function updateTierThinking(tier: SmartRoutingTier, value: ModelThinkingMode): void {
  updateRouting({
    thinkingByTier: {
      ...routing.value.thinkingByTier,
      [tier]: value,
    },
  });
}

function updateSimpleMaxChars(value: number | undefined): void {
  if (value === undefined) return;
  updateRouting({simpleMaxChars: value});
}

function updateComplexMinChars(value: number | undefined): void {
  if (value === undefined) return;
  updateRouting({complexMinChars: value});
}
</script>

<style scoped>
.smart-routing-service-field {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
}
.smart-routing-warning {
  margin: 0;
  padding: var(--fr-space-1) var(--fr-space-2);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
  font-size: var(--fr-text-xs);
}
.smart-routing-matrix,
.smart-routing-preview {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
  padding: var(--fr-space-4);
  margin-top: var(--fr-space-3);
  background: var(--fr-color-surface-soft);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
}
.smart-routing-section-head strong {
  display: block;
  font-size: var(--fr-text-md);
  color: var(--fr-color-ink);
}
.smart-routing-section-head p {
  margin: var(--fr-space-1) 0 0;
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
}
.smart-routing-tier-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--fr-space-3);
}
.smart-routing-tier-card {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
  padding: var(--fr-space-3);
  background: var(--fr-color-surface);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-sm);
}
.smart-routing-tier-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--fr-space-2);
}
.smart-routing-target-label {
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
}
.smart-routing-capability-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px var(--fr-space-2);
  border-radius: var(--fr-radius-full);
  font-size: var(--fr-text-xs);
}
.smart-routing-capability-badge.is-supported {
  background: var(--fr-info-soft);
  color: var(--fr-info);
}
.smart-routing-capability-badge.is-unsupported {
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}
.smart-routing-thresholds {
  margin-top: var(--fr-space-3);
  padding: var(--fr-space-3) var(--fr-space-4);
  background: var(--fr-color-surface-soft);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
}
.smart-routing-thresholds summary {
  cursor: pointer;
  font-size: var(--fr-text-base);
  font-weight: 600;
  color: var(--fr-color-ink);
}
.smart-routing-threshold-fields {
  margin-top: var(--fr-space-2);
}
.smart-routing-preview-label {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-2);
}
.smart-routing-preview-label strong {
  font-size: var(--fr-text-md);
  color: var(--fr-color-ink);
}
.smart-routing-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: var(--fr-space-2) var(--fr-space-3);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  border: 1px solid var(--fr-color-line-strong);
  border-radius: var(--fr-control-radius);
  font-size: var(--fr-text-base);
  resize: vertical;
}
.smart-routing-textarea:focus {
  outline: none;
  border-color: var(--fr-color-brand);
  box-shadow: var(--fr-focus-ring);
}
.smart-routing-preview-result {
  margin: 0;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
  font-size: var(--fr-text-sm);
  font-weight: 500;
}
@media (max-width: 720px) {
  .smart-routing-tier-grid {
    grid-template-columns: 1fr;
  }
}
</style>
