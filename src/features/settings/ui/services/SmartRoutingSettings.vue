<!--
 * @file src/features/settings/ui/services/SmartRoutingSettings.vue
 * 文件职责：在高级与隐私的请求策略分区中以默认折叠容器提供智能分级路由（Smart Tiered Routing）的配置界面与实时文本分级预览。
 * 主要内容：未启用时默认折叠收起、摘要展示当前开关/策略状态；展开后提供显式启停开关、仅思考/分级服务/混合三态策略分段切换、快速档与深度档非组合服务选择器及禁用/未配置一键重置回主服务提示、三档 Thinking Effort 矩阵与目标模型能力实时收敛徽章、失败回退主服务开关、折叠式字符阈值调优（含区间摘要、20 字符间隔夹紧提示与默认阈值一键复位），以及带三档一键示例、清空按钮、局部信号筹码与 250ms 防抖无障碍播报的实时复杂度与路由预览。
 * 模块边界：本组件属于设置 UI 编排层，复用 core/config/smartRouting 与 services/translation/smartRouting 纯决策规则，仅消费 tokens.css 语义变量和 smartRouting 模块化多语言文案，不发起网络请求也不直接写浏览器存储。
 -->
<template>
  <SettingsDisclosure
    id="smart-routing-settings"
    data-testid="smart-routing-settings"
    class="smart-routing-disclosure"
    :title="t('smartRouting.title')"
    :description="t('smartRouting.description')"
    :status="disclosureStatus"
    :default-open="routing.enabled"
  >
    <SettingsGroup>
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
            <div v-if="fastServiceWarning" class="smart-routing-warning" role="alert" data-testid="smart-routing-fast-warning">
              <span>{{ fastServiceWarning }}</span>
              <button
                type="button"
                class="smart-routing-warning-action"
                data-testid="smart-routing-fast-reset"
                @click="updateRouting({ fastService: '' })"
              >
                {{ t('smartRouting.resetToPrimary') }}
              </button>
            </div>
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
            <div v-if="deepServiceWarning" class="smart-routing-warning" role="alert" data-testid="smart-routing-deep-warning">
              <span>{{ deepServiceWarning }}</span>
              <button
                type="button"
                class="smart-routing-warning-action"
                data-testid="smart-routing-deep-reset"
                @click="updateRouting({ deepService: '' })"
              >
                {{ t('smartRouting.resetToPrimary') }}
              </button>
            </div>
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
        <div class="smart-routing-threshold-meta">
          <p class="smart-routing-tier-bands" data-testid="smart-routing-tier-bands">
            {{ thresholdBandSummary }}
          </p>
          <button
            v-if="thresholdsModified"
            type="button"
            class="smart-routing-inline-btn"
            data-testid="smart-routing-thresholds-reset"
            @click="resetThresholds"
          >
            {{ t('smartRouting.resetThresholds') }}
          </button>
        </div>
        <p
          v-if="thresholdClampHint"
          class="smart-routing-threshold-hint"
          role="status"
          data-testid="smart-routing-threshold-hint"
        >
          {{ thresholdClampHint }}
        </p>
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
        <div class="smart-routing-preview-head">
          <strong>{{ t('smartRouting.previewTitle') }}</strong>
          <div class="smart-routing-sample-presets">
            <button
              v-for="preset in PREVIEW_SAMPLE_PRESETS"
              :key="preset.tier"
              type="button"
              class="smart-routing-inline-btn"
              :data-sample-preset="preset.tier"
              @click="sampleText = preset.text"
            >
              {{ t(preset.labelKey) }}
            </button>
            <button
              type="button"
              class="smart-routing-inline-btn"
              data-testid="smart-routing-sample-clear"
              :disabled="!sampleText"
              @click="sampleText = ''"
            >
              {{ t('smartRouting.sampleClear') }}
            </button>
          </div>
        </div>
        <textarea
          :value="sampleText"
          rows="3"
          class="smart-routing-textarea"
          data-testid="smart-routing-sample-input"
          :aria-label="t('smartRouting.previewTitle')"
          :placeholder="t('smartRouting.previewPlaceholder')"
          @input="sampleText = ($event.target as HTMLTextAreaElement).value"
        />
        <p v-if="previewSummary" class="smart-routing-preview-result" data-testid="smart-routing-preview-result">
          {{ previewSummary }}
        </p>
        <div v-if="previewPlan" class="smart-routing-signals" data-testid="smart-routing-preview-signals">
          <span class="smart-routing-signal-chip is-chars" data-signal="effective-chars">
            {{ t('smartRouting.effectiveChars', { count: previewPlan.effectiveChars }) }}
          </span>
          <span
            v-for="reason in previewPlan.reasons"
            :key="reason"
            class="smart-routing-signal-chip"
            :data-signal="reason"
          >
            {{ t(`smartRouting.reason.${reason}`) }}
          </span>
        </div>
        <span class="smart-routing-sr-only" role="status" aria-live="polite" data-testid="smart-routing-preview-live">
          {{ announcedPreview }}
        </span>
      </div>
    </template>
    </SettingsGroup>
  </SettingsDisclosure>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, ref, watch} from 'vue';
import {resolveConfiguredModel, servicesType} from '@/src/core/config/catalog';
import {isCompositeTranslationProviderId} from '@/src/core/config/compositeTranslation';
import type {Config} from '@/src/core/config/model';
import type {ModelThinkingMode, ModelThinkingPreference} from '@/src/core/config/modelThinking';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {
  DEFAULT_SMART_ROUTING_COMPLEX_MIN_CHARS,
  DEFAULT_SMART_ROUTING_SIMPLE_MAX_CHARS,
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
import SettingsDisclosure from '../components/SettingsDisclosure.vue';
import SettingsGroup from '../components/SettingsGroup.vue';
import SettingsItem from '../components/SettingsItem.vue';
import SettingsNumberInput from '../components/SettingsNumberInput.vue';

export interface SmartRoutingServiceOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

const PREVIEW_ANNOUNCE_DEBOUNCE_MS = 250;

const PREVIEW_SAMPLE_PRESETS: readonly {tier: SmartRoutingTier; labelKey: string; text: string}[] = [
  {
    tier: 'simple',
    labelKey: 'smartRouting.sampleSimple',
    text: 'Save changes',
  },
  {
    tier: 'standard',
    labelKey: 'smartRouting.sampleStandard',
    text: 'This release improves translation responsiveness across long articles by batching nearby paragraphs and reusing cached results while you scroll through documentation.',
  },
  {
    tier: 'complex',
    labelKey: 'smartRouting.sampleComplex',
    text: 'Although `computeTensorNorm(input_vec)` satisfies ∑ x_i ≤ 1 (Vaswani et al., 2017) [1], nevertheless multi-head attention requires careful scaling; therefore we normalize variance across heads. See Fig. 2.',
  },
];

const props = defineProps<{
  config: Config;
  serviceOptions: readonly SmartRoutingServiceOption[];
}>();

const {t} = useUiI18n();
const sampleText = ref('');
const thresholdClampHint = ref('');
const announcedPreview = ref('');
let announceTimer: ReturnType<typeof setTimeout> | null = null;

const routing = computed<SmartRoutingPreferences>(() => normalizeSmartRoutingPreferences(props.config.smartRouting));

const disclosureStatus = computed(() =>
  routing.value.enabled
    ? t(`smartRouting.mode.${routing.value.mode}`)
    : t('featureEnable.off'),
);

const thresholdsModified = computed(() =>
  routing.value.simpleMaxChars !== DEFAULT_SMART_ROUTING_SIMPLE_MAX_CHARS
  || routing.value.complexMinChars !== DEFAULT_SMART_ROUTING_COMPLEX_MIN_CHARS,
);

const thresholdBandSummary = computed(() => t('smartRouting.thresholdBands', {
  simpleMax: routing.value.simpleMaxChars,
  standardMin: routing.value.simpleMaxChars + 1,
  standardMax: routing.value.complexMinChars - 1,
  complexMin: routing.value.complexMinChars,
}));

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

const previewPlan = computed(() => {
  if (!sampleText.value.trim()) return null;
  const snapshot = createTranslationProviderConfigSnapshot({
    ...props.config,
    smartRouting: routing.value,
  });
  return resolveSmartRoutingPlan({
    config: snapshot,
    primaryService: props.config.service,
    origin: sampleText.value,
    resolveSelectedModel: (service) => resolveConfiguredModel(props.config.model[service], props.config.customModel[service]),
    isServiceSupported: (service) => servicesType.machine.has(service) || servicesType.isAI(service),
    getMissingCredentialMessage: (service, cfg) => getMissingCredentialMessage(service, cfg),
  });
});

const previewSummary = computed(() => {
  const plan = previewPlan.value;
  if (!plan) return '';
  return t('smartRouting.previewResult', {
    tier: t(`smartRouting.tier.${plan.tier}`),
    score: plan.score,
    service: serviceLabel(plan.service),
    thinking: formatThinkingPreference(plan.thinking),
  });
});

function clearAnnounceTimer(): void {
  if (announceTimer !== null) {
    clearTimeout(announceTimer);
    announceTimer = null;
  }
}

watch(previewSummary, (next) => {
  clearAnnounceTimer();
  announceTimer = setTimeout(() => {
    announceTimer = null;
    announcedPreview.value = next;
  }, PREVIEW_ANNOUNCE_DEBOUNCE_MS);
});

onBeforeUnmount(clearAnnounceTimer);

function updateRouting(patch: Partial<SmartRoutingPreferences>): SmartRoutingPreferences {
  const next = normalizeSmartRoutingPreferences({
    ...routing.value,
    ...patch,
    thinkingByTier: {
      ...routing.value.thinkingByTier,
      ...(patch.thinkingByTier ?? {}),
    },
  });
  props.config.smartRouting = next;
  return next;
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
  const previousComplex = routing.value.complexMinChars;
  const next = updateRouting({simpleMaxChars: value});
  thresholdClampHint.value = next.complexMinChars !== previousComplex
    ? t('smartRouting.thresholdClamped', {
        gap: MIN_SMART_ROUTING_TIER_GAP_CHARS,
        simpleMax: next.simpleMaxChars,
        complexMin: next.complexMinChars,
      })
    : '';
}

function updateComplexMinChars(value: number | undefined): void {
  if (value === undefined) return;
  const gapFloor = routing.value.simpleMaxChars + MIN_SMART_ROUTING_TIER_GAP_CHARS;
  const next = updateRouting({complexMinChars: value});
  thresholdClampHint.value = Math.round(value) < gapFloor && next.complexMinChars === gapFloor
    ? t('smartRouting.thresholdClamped', {
        gap: MIN_SMART_ROUTING_TIER_GAP_CHARS,
        simpleMax: next.simpleMaxChars,
        complexMin: next.complexMinChars,
      })
    : '';
}

function resetThresholds(): void {
  thresholdClampHint.value = '';
  updateRouting({
    simpleMaxChars: DEFAULT_SMART_ROUTING_SIMPLE_MAX_CHARS,
    complexMinChars: DEFAULT_SMART_ROUTING_COMPLEX_MIN_CHARS,
  });
}
</script>

<style scoped>
.smart-routing-service-field {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  width: 100%;
  min-width: 0;
}
.smart-routing-warning {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
  margin: 0;
  padding: var(--fr-space-1) var(--fr-space-2);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
  font-size: var(--fr-text-xs);
}
.smart-routing-warning-action {
  padding: 2px var(--fr-space-2);
  border: 1px solid var(--fr-warning);
  border-radius: var(--fr-radius-xs);
  background: var(--fr-color-surface);
  color: var(--fr-warning);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.smart-routing-warning-action:focus-visible,
.smart-routing-inline-btn:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}
.smart-routing-matrix,
.smart-routing-preview {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
  padding: var(--fr-space-4);
  margin: var(--fr-space-3) var(--fr-card-padding-inline, var(--fr-space-5)) 0;
  background: var(--fr-color-surface-soft);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
}
.smart-routing-preview {
  margin-bottom: var(--fr-space-4);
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
  grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr));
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
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}
.smart-routing-target-label {
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
}
.smart-routing-capability-badge {
  display: inline-flex;
  align-items: center;
  align-self: flex-start;
  max-width: 100%;
  overflow-wrap: anywhere;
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
  margin: var(--fr-space-3) var(--fr-card-padding-inline, var(--fr-space-5)) 0;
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
.smart-routing-thresholds summary:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
  border-radius: var(--fr-radius-xs);
}
.smart-routing-threshold-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
  margin-top: var(--fr-space-2);
}
.smart-routing-tier-bands {
  margin: 0;
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
}
.smart-routing-threshold-hint {
  margin: var(--fr-space-2) 0 0;
  padding: var(--fr-space-1) var(--fr-space-2);
  border-radius: var(--fr-radius-xs);
  background: var(--fr-info-soft);
  color: var(--fr-info);
  font-size: var(--fr-text-xs);
  font-variant-numeric: tabular-nums;
}
.smart-routing-threshold-fields {
  margin-top: var(--fr-space-2);
}
.smart-routing-threshold-fields :deep(.settings-item) {
  padding-inline: 0;
}
.smart-routing-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
}
.smart-routing-preview-head strong {
  font-size: var(--fr-text-md);
  color: var(--fr-color-ink);
}
.smart-routing-sample-presets {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-1);
}
.smart-routing-inline-btn {
  padding: 3px var(--fr-space-2);
  border: 1px solid var(--fr-color-line-strong);
  border-radius: var(--fr-radius-xs);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font: inherit;
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
}
.smart-routing-inline-btn:hover:not(:disabled) {
  border-color: var(--fr-color-brand);
  color: var(--fr-color-brand-strong);
}
.smart-routing-inline-btn:disabled {
  opacity: 0.55;
  cursor: default;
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
  outline: 2px solid transparent;
  border-color: var(--fr-color-brand);
  box-shadow: var(--fr-focus-ring);
}
.smart-routing-textarea:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}
.smart-routing-preview-result {
  margin: 0;
  padding: var(--fr-space-2) var(--fr-space-3);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
  font-size: var(--fr-text-sm);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.smart-routing-signals {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-1);
}
.smart-routing-signal-chip {
  padding: 2px var(--fr-space-2);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-surface);
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-variant-numeric: tabular-nums;
}
.smart-routing-signal-chip.is-chars {
  color: var(--fr-color-ink);
}
.smart-routing-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
@media (max-width: 700px) {
  .smart-routing-tier-grid {
    grid-template-columns: 1fr;
  }
}
</style>
