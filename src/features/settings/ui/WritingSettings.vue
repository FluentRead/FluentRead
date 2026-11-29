<!--
 * @file src/features/settings/ui/WritingSettings.vue
 * 文件职责：提供写作助手总开关、输出语言、呼出快捷键、正交默认偏好（篇幅、语气、默认写作要求）及单层高级设置（对照语言、服务与模型、已隐藏入口网站）。
 * 主要内容：与输入框翻译保持对称的 FeatureEnableCard + SettingsGroup + SettingsDisclosure 视觉结构；通过 useHotkeyDraft 与 active 生命周期保护快捷键录制草稿；接入 core/config/hotkeyConflicts 统一冲突校验；就绪检查直接提供服务配置或功能服务跳转入口；模型输入经裁剪、限长并拒绝自定义哨兵值。
 * 模块边界：服务候选与就绪提示遵循共享平台可用性；只编辑设置中心持久化的同一份写作配置并通过事件委托跨分区跳转；不加载网页写作面板、不请求模型也不生成真实正文。
 -->
<template>
  <div id="writing-assistant-settings" class="writing-settings" data-testid="writing-settings">
    <SettingsGroup>
      <FeatureEnableCard
        :model-value="config.writing.enabled"
        :title="t('inputWriting.writing.enableTitle')"
        :description="t('inputWriting.writing.enableDescription')"
        @update:model-value="handleWritingEnabledChange"
      />
      <template v-if="config.writing.enabled">
        <p v-if="!config.on" class="writing-paused-banner" role="status">
          {{ t('inputWriting.writing.globalPaused') }}
        </p>
        <div v-if="!readiness.ready" class="writing-setup-banner" role="status">
          <span>{{ translateLegacy(readiness.message) }}</span>
          <button
            v-if="readiness.issue === 'service' || readiness.issue === 'credential' || readiness.issue === 'unavailable'"
            type="button"
            class="writing-banner-action"
            data-testid="writing-readiness-action"
            @click="handleReadinessAction"
          >
            {{ t('inputWriting.writing.configureService') }} →
          </button>
        </div>

        <SettingsItem :label="t('inputWriting.writing.outputLanguage')">
          <el-select
            v-model="config.writing.language"
            class="writing-default-language"
            data-testid="writing-language"
            data-i18n-ignore
            :aria-label="t('inputWriting.writing.outputLanguage')"
            :wrap-label="false"
            filterable
          >
            <el-option
              v-for="item in WRITING_LANGUAGES"
              :key="item.value"
              data-i18n-ignore
              :value="item.value"
              :label="item.value === 'target' ? t('writing.experience.inheritTargetLanguage', {language: targetLanguageLabel}) : getMultilingualTargetLanguageLabel(item.value, item.label, uiLanguage)"
            />
          </el-select>
        </SettingsItem>

        <SettingsItem :label="t('inputWriting.writing.hotkeyLabel')" :help="t('inputWriting.writing.hotkeyHelp')">
          <div class="writing-hotkey-controls">
            <div class="custom-hotkey-display writing-hotkey-badge" data-testid="writing-hotkey-display">
              <span v-if="hotkeyDisplay" class="hotkey-text" data-i18n-ignore>{{ hotkeyDisplay }}</span>
              <span v-else class="hotkey-text placeholder-text">{{ t('inputWriting.writing.hotkeyDisabled') }}</span>
              <el-button
                size="small"
                text
                data-testid="writing-hotkey-button"
                :aria-label="t('writing.hotkey.edit')"
                :title="t('writing.hotkey.edit')"
                @click="openCustomHotkeyDialog"
              >
                <el-icon><Edit /></el-icon>
              </el-button>
            </div>
            <div class="writing-hotkey-actions">
              <button
                v-if="config.writing.writingHotkey"
                type="button"
                class="writing-text-button"
                data-testid="writing-hotkey-clear"
                @click="clearWritingHotkey"
              >
                {{ t('inputWriting.writing.hotkeyClear') }}
              </button>
              <button
                v-if="config.writing.writingHotkey !== DEFAULT_WRITING_HOTKEY"
                type="button"
                class="writing-text-button"
                data-testid="writing-hotkey-reset"
                @click="resetWritingHotkey"
              >
                {{ t('inputWriting.writing.hotkeyReset') }}
              </button>
            </div>
          </div>
        </SettingsItem>

        <SettingsItem :label="t('inputWriting.writing.lengthLabel')">
          <SegmentedControl
            v-model="config.writing.length"
            class="writing-segmented"
            :options="lengthOptions"
            :label="t('inputWriting.writing.lengthLabel')"
            compact
            data-testid="writing-length"
          />
        </SettingsItem>

        <SettingsItem :label="t('inputWriting.writing.toneLabel')">
          <SegmentedControl
            v-model="config.writing.tone"
            class="writing-segmented"
            :options="toneOptions"
            :label="t('inputWriting.writing.toneLabel')"
            compact
            data-testid="writing-tone"
          />
        </SettingsItem>

        <SettingsItem :label="t('inputWriting.writing.customPromptLabel')" :help="t('inputWriting.writing.customPromptHelp')">
          <el-input
            :model-value="customPromptDraft"
            :maxlength="WRITING_CUSTOM_PROMPT_MAX_LENGTH"
            data-testid="writing-custom-prompt"
            :aria-label="t('inputWriting.writing.customPromptLabel')"
            :placeholder="t('inputWriting.writing.customPromptPlaceholder')"
            clearable
            @update:model-value="updateCustomPrompt"
          />
        </SettingsItem>
      </template>
    </SettingsGroup>

    <SettingsDisclosure
      v-if="config.writing.enabled"
      :title="t('inputWriting.writing.advancedTitle')"
      :status="advancedStatusLabel"
      data-testid="writing-advanced"
    >
      <SettingsItem
        :label="t('inputWriting.writing.referenceLanguageLabel')"
        :help="t('inputWriting.writing.referenceLanguageHelp')"
      >
        <el-select
          v-model="config.writing.referenceLanguage"
          class="writing-default-language"
          data-testid="writing-reference-language"
          data-i18n-ignore
          :aria-label="t('inputWriting.writing.referenceLanguageLabel')"
          :wrap-label="false"
          filterable
        >
          <el-option value="off" data-i18n-ignore :label="t('inputWriting.writing.referenceOff')" />
          <el-option value="ui" data-i18n-ignore :label="t('inputWriting.writing.referenceUi')" />
          <el-option
            v-for="item in referenceLanguageOptions"
            :key="item.value"
            data-i18n-ignore
            :value="item.value"
            :label="getMultilingualTargetLanguageLabel(item.value, item.label, uiLanguage)"
          />
        </el-select>
      </SettingsItem>

      <SettingsItem :label="t('inputWriting.writing.serviceLabel')">
        <div class="writing-service-readout">
          <span class="writing-service-name">{{ effectiveServiceLabel }}</span>
          <button
            type="button"
            class="writing-text-button"
            data-testid="writing-manage-service"
            @click="handleManageService"
          >
            {{ t('inputWriting.writing.manageService') }}
          </button>
        </div>
      </SettingsItem>

      <SettingsItem :label="t('inputWriting.writing.modelLabel')">
        <template v-if="readiness.issue === 'model'" #description>
          <small class="writing-setup-message" role="status">{{ translateLegacy(readiness.message) }}</small>
        </template>
        <el-select
          :model-value="config.writing.model"
          data-testid="writing-model"
          data-i18n-ignore
          :empty-values="[null, undefined]"
          filterable
          allow-create
          default-first-option
          :aria-label="t('inputWriting.writing.modelLabel')"
          :placeholder="t('inputWriting.writing.modelPlaceholder')"
          :disabled="!supported"
          @update:model-value="updateWritingModel"
        >
          <el-option
            value=""
            data-i18n-ignore
            :label="resolvedModel ? t('writing.experience.inheritModel', {model: resolvedModel}) : t('inputWriting.writing.modelPlaceholder')"
          />
          <el-option v-for="item in modelOptions" :key="item" data-i18n-ignore :label="item" :value="item" />
        </el-select>
      </SettingsItem>

      <SettingsItem
        v-if="config.writing.disabledDomains.length"
        :label="t('inputWriting.writing.disabledSitesLabel')"
        stacked
      >
        <div class="writing-disabled-sites" data-testid="writing-disabled-sites">
          <div class="writing-disabled-sites-header">
            <small>{{ t('writing.entry.siteHelp') }}</small>
            <button
              type="button"
              class="writing-text-button"
              data-testid="writing-restore-all-sites"
              @click="restoreAllDisabledSites"
            >
              {{ t('inputWriting.writing.restoreAllSites') }}
            </button>
          </div>
          <div
            v-for="domain in config.writing.disabledDomains"
            :key="domain"
            class="writing-disabled-site"
            :data-writing-disabled-site="domain"
          >
            <span>{{ domain }}</span>
            <button
              type="button"
              :aria-label="t('writing.entry.restoreSite', {domain})"
              @click="restoreDisabledSite(domain)"
            >
              {{ t('inputWriting.writing.restoreSite') }}
            </button>
          </div>
        </div>
      </SettingsItem>
    </SettingsDisclosure>

    <CustomHotkeyInput
      v-if="showCustomHotkeyDialog"
      v-model="showCustomHotkeyDialog"
      :current-value="config.writing.writingHotkey"
      :validate="findWritingHotkeyConflict"
      @confirm="handleWritingHotkeyConfirm"
      @cancel="closeCustomHotkeyDialog"
    />
  </div>
</template>

<script setup lang="ts">
import {computed, defineAsyncComponent, ref, toRef, watch} from 'vue';
import {ElMessage} from 'element-plus';
import {Edit} from '@element-plus/icons-vue';
import {useUiI18n} from '@/src/ui/i18n';
import type {Config} from '@/src/core/config/model';
import {customModelString, getMultilingualTargetLanguageLabel, models, options, resolveConfiguredModel, services} from '@/src/core/config/catalog';
import {isHarnessService} from '@/src/core/config/harness';
import {resolveWritingReadiness} from '@/src/core/config/writingReadiness';
import {filterAvailableTranslationServices, getTranslationServiceUnavailableMessage} from '@/src/services/translation/capabilities';
import {markDisabledTranslationServices} from '@/src/core/config/serviceAvailability';
import {getCustomOpenAIProviderModels, isCustomOpenAIProviderId} from '@/src/core/config/customOpenAI';
import {findHotkeyConflict as findReservedHotkeyConflict} from '@/src/core/config/hotkeyConflicts';
import {
  DEFAULT_WRITING_HOTKEY,
  WRITING_CUSTOM_PROMPT_MAX_LENGTH,
  WRITING_LANGUAGES,
  normalizeWritingCustomPrompt,
  normalizeWritingHotkey,
  resolveWritingLanguage,
  writingHotkeyDisplayName,
} from '@/src/core/config/writing';
import {parseHotkey} from '@/src/core/hotkey';
import FeatureEnableCard from '@/src/ui/components/FeatureEnableCard.vue';
import SettingsGroup from './components/SettingsGroup.vue';
import SettingsDisclosure from './components/SettingsDisclosure.vue';
import SettingsItem from './components/SettingsItem.vue';
import SegmentedControl from './components/SegmentedControl.vue';
import {useHotkeyDraft} from './useHotkeyDraft';
import {useSettingsActionContext} from '../model/useSettingsActionContext';

const CustomHotkeyInput = defineAsyncComponent(() => import('@/src/ui/components/CustomHotkeyInput.vue'));

interface ServiceOption {
  value: string;
  label: string;
  disabled?: boolean;
}

const props = withDefaults(defineProps<{
  active?: boolean;
  config: Config;
  serviceOptions?: readonly ServiceOption[];
}>(), {active: true, serviceOptions: () => []});

const emit = defineEmits<{
  'configure-service': [service: string];
  'manage-service': [];
}>();

const config = toRef(props, 'config');
const {t, translateLegacy, language: uiLanguage} = useUiI18n();
const {active} = useSettingsActionContext(() => props.active, () => [props.config]);
const {
  showCustomHotkeyDialog,
  isCurrentDraft,
  openCustomHotkeyDialog,
  closeCustomHotkeyDialog,
  commitHotkeyDraft,
} = useHotkeyDraft(
  () => props.config,
  {nested: 'writing', custom: 'writingHotkey'},
  () => active.value,
  () => props.config.writing.enabled,
);

const targetLanguageLabel = computed(() => {
  const item = WRITING_LANGUAGES.find(entry => entry.value === resolveWritingLanguage('target', config.value.to))!;
  return getMultilingualTargetLanguageLabel(item.value, item.label, uiLanguage.value);
});
const referenceLanguageOptions = computed(() => WRITING_LANGUAGES.filter(item => item.value !== 'target'));
const lengthOptions = computed(() => [
  {value: 'auto', label: t('inputWriting.writing.lengthAuto')},
  {value: 'short', label: t('inputWriting.writing.lengthShort')},
  {value: 'standard', label: t('inputWriting.writing.lengthStandard')},
  {value: 'detailed', label: t('inputWriting.writing.lengthDetailed')},
]);
const toneOptions = computed(() => [
  {value: 'auto', label: t('inputWriting.writing.toneAuto')},
  {value: 'professional', label: t('inputWriting.writing.toneProfessional')},
  {value: 'friendly', label: t('inputWriting.writing.toneFriendly')},
  {value: 'direct', label: t('inputWriting.writing.toneDirect')},
]);

const customPromptDraft = ref(config.value.writing.customPrompt || '');
let localPromptValue: string | undefined;
watch(() => config.value.writing.customPrompt, (value) => {
  if (value === localPromptValue) {
    localPromptValue = undefined;
    return;
  }
  customPromptDraft.value = value || '';
});
function updateCustomPrompt(value: string | number): void {
  if (!active.value) return;
  const sanitized = String(value ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, WRITING_CUSTOM_PROMPT_MAX_LENGTH);
  customPromptDraft.value = sanitized;
  const normalized = normalizeWritingCustomPrompt(sanitized);
  if (config.value.writing.customPrompt === normalized) return;
  localPromptValue = normalized;
  config.value.writing.customPrompt = normalized;
}

const serviceOptions = computed(() => markDisabledTranslationServices(
  filterAvailableTranslationServices([
    ...options.services.filter(item => !item.disabled && isHarnessService(item.value)).map(item => ({...item, label: translateLegacy(item.label)})),
    ...config.value.customOpenAIProviders.map(item => ({value: item.id, label: item.name})),
  ]),
  config.value.disabledTranslationServices,
));
const service = computed(() => config.value.writing.service || config.value.service);
const serviceUnavailableMessage = computed(() => (
  config.value.disabledTranslationServices.includes(service.value)
    ? t('settings.services.library.serviceDisabledMessage')
    : getTranslationServiceUnavailableMessage(service.value)
));
const readiness = computed(() => resolveWritingReadiness(config.value, true, serviceUnavailableMessage.value));
const supported = computed(() => readiness.value.supported);
const effectiveServiceLabel = computed(() => {
  const fromParent = props.serviceOptions.find(item => item.value === service.value)?.label;
  if (fromParent) return fromParent;
  const builtin = options.services.find(item => item.value === service.value);
  if (builtin) return translateLegacy(builtin.label);
  return serviceOptions.value.find(item => item.value === service.value)?.label
    || config.value.compositeTranslationProviders?.find(item => item.id === service.value)?.name
    || service.value;
});
const resolvedModel = computed(() => resolveConfiguredModel(config.value.model[service.value], config.value.customModel[service.value]));
const modelOptions = computed(() => {
  if (service.value === services.chatgptPlan) {
    return [...new Set([resolvedModel.value, config.value.writing.model].filter(Boolean))];
  }
  const providerModels = isCustomOpenAIProviderId(service.value)
    ? getCustomOpenAIProviderModels(config.value.customOpenAIProviders, service.value)
    : models.get(service.value) ?? [];
  const configuredModels = config.value.customModels?.[service.value] ?? [];
  return Array.from(new Set([...providerModels, ...configuredModels].filter(item => item && item !== customModelString)));
});
const advancedStatusLabel = computed(() => config.value.writing.model || resolvedModel.value || effectiveServiceLabel.value);

const hotkeyDisplay = computed(() => writingHotkeyDisplayName(config.value.writing.writingHotkey));

function findWritingHotkeyConflict(hotkey: string): string {
  if (!hotkey || hotkey === 'none') return '';
  const parsed = parseHotkey(hotkey);
  if (!parsed.isValid || parsed.modifiers.length === 0 || parsed.modifiers.includes('meta')) {
    return t('writing.hotkey.requireModifier');
  }
  const conflict = findReservedHotkeyConflict(config.value, hotkey, 'writing');
  if (!conflict) return '';
  const feature = conflict.featureId === 'quickProfile' && conflict.profileActionKey
    ? t('inputWriting.conflicts.quickProfile', {name: t(`quickTranslation.heading.${conflict.profileActionKey}`)})
    : t(conflict.labelKey);
  return t('inputWriting.conflicts.inUse', {feature});
}

function handleWritingEnabledChange(enabled: boolean): void {
  if (!active.value) return;
  if (enabled && config.value.writing.writingHotkey) {
    const conflict = findWritingHotkeyConflict(config.value.writing.writingHotkey);
    if (conflict) {
      ElMessage.warning(conflict);
      config.value.writing.writingHotkey = '';
    }
  }
  config.value.writing.enabled = enabled;
}

function handleWritingHotkeyConfirm(hotkey: string): void {
  if (!isCurrentDraft()) { closeCustomHotkeyDialog(); return; }
  const conflict = findWritingHotkeyConflict(hotkey);
  if (conflict) { ElMessage.warning(conflict); return; }
  const normalized = normalizeWritingHotkey(hotkey === 'none' ? '' : hotkey);
  if (!commitHotkeyDraft('', normalized)) return;
  ElMessage.success(t(normalized ? 'inputWriting.writing.hotkeySaved' : 'inputWriting.writing.hotkeyCleared'));
}

function clearWritingHotkey(): void {
  if (!active.value || !config.value.writing.writingHotkey) return;
  closeCustomHotkeyDialog();
  config.value.writing.writingHotkey = '';
  ElMessage.success(t('inputWriting.writing.hotkeyCleared'));
}

function resetWritingHotkey(): void {
  if (!active.value) return;
  const conflict = findWritingHotkeyConflict(DEFAULT_WRITING_HOTKEY);
  if (conflict) { ElMessage.warning(conflict); return; }
  closeCustomHotkeyDialog();
  config.value.writing.writingHotkey = DEFAULT_WRITING_HOTKEY;
  ElMessage.success(t('inputWriting.writing.hotkeySaved'));
}

function handleReadinessAction(): void {
  if (!active.value) return;
  if (readiness.value.issue === 'service') {
    emit('manage-service');
    return;
  }
  if (readiness.value.issue === 'credential' || readiness.value.issue === 'unavailable') {
    emit('configure-service', readiness.value.service);
  }
}

function handleManageService(): void {
  if (!active.value) return;
  emit('manage-service');
}

function updateWritingModel(value: unknown): void {
  if (!active.value || !supported.value) return;
  if (value === undefined || value === null || value === '') {
    config.value.writing.model = '';
    return;
  }
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed === customModelString) return;
  config.value.writing.model = trimmed.slice(0, 128);
}

function restoreDisabledSite(domain: string): void {
  if (!active.value) return;
  config.value.writing.disabledDomains = config.value.writing.disabledDomains.filter(item => item !== domain);
}

function restoreAllDisabledSites(): void {
  if (!active.value) return;
  config.value.writing.disabledDomains = [];
}
</script>

<style scoped>
.writing-settings { min-width: 0; }
.writing-settings :deep(.settings-group-body > .feature-enable-card) { margin: 0; border: 0; border-radius: 0; box-shadow: none; }
.writing-settings :deep(.settings-group-body > * + .settings-item) { border-top: 1px solid var(--fr-card-border, var(--line)); }
.writing-paused-banner { margin: 0; padding: 12px var(--fr-card-padding-inline, 20px); border-top: 1px solid var(--line); background: var(--surface-soft); color: var(--muted); font-size: 12px; line-height: 1.6; }
.writing-setup-banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px var(--fr-card-padding-inline, 20px); border-top: 1px solid var(--line); background: var(--fr-warning-soft); color: var(--fr-warning); font-size: 12px; line-height: 1.55; }
.writing-banner-action { flex: none; padding: 4px 10px; border: 1px solid color-mix(in srgb, var(--fr-warning) 35%, transparent); border-radius: 8px; color: var(--fr-warning); background: color-mix(in srgb, var(--fr-warning) 8%, transparent); font: inherit; font-weight: 600; cursor: pointer; transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease); }
.writing-banner-action:hover { background: color-mix(in srgb, var(--fr-warning) 14%, transparent); border-color: color-mix(in srgb, var(--fr-warning) 50%, transparent); }
.writing-banner-action:focus-visible,
.writing-text-button:focus-visible,
.writing-disabled-site button:focus-visible { outline: 2px solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }

.writing-hotkey-controls { display: flex; flex-direction: row; align-items: center; flex-wrap: wrap; gap: 6px 10px; width: 100%; max-width: none; }
.writing-hotkey-badge { display: flex; flex: 1 1 160px; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; min-height: 36px; padding: 4px 6px 4px 12px; border: 1px dashed var(--fr-color-line-strong, var(--line)); border-radius: 8px; background: var(--surface-soft); }
.hotkey-text { font-family: var(--fr-font-mono); font-size: 12px; font-weight: 600; color: var(--ink, #172033); overflow-wrap: anywhere; }
.placeholder-text { font-family: inherit; font-weight: 400; color: var(--muted, #737c8f); }
.writing-hotkey-actions { display: inline-flex; flex: none; align-items: center; gap: 10px; }

.writing-segmented.segmented-control { min-width: 0; width: 100%; grid-auto-columns: auto; }
.writing-segmented.segmented-control :deep(button) { white-space: nowrap; }

.writing-service-readout { display: inline-flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 10px; }
.writing-service-name { color: var(--ink); font-size: 13px; font-weight: 500; }
.writing-text-button { display: inline-flex; align-items: center; min-height: 22px; padding: 0; border: 0; color: var(--brand-strong); background: transparent; cursor: pointer; font: inherit; font-size: 12px; font-weight: 550; line-height: 1.5; }
.writing-text-button:hover { text-decoration: underline; text-underline-offset: 3px; }
.writing-settings small.writing-setup-message { color: var(--fr-warning); }

.writing-disabled-sites { display: grid; gap: 8px; width: 100%; }
.writing-disabled-sites-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.writing-disabled-sites-header small { color: var(--muted); font-size: 12px; line-height: 1.5; }
.writing-disabled-site { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 12px; border: 1px solid var(--line); border-radius: 8px; font-size: 13px; }
.writing-disabled-site > span { min-width: 0; overflow-wrap: anywhere; }
.writing-disabled-site button { flex-shrink: 0; white-space: nowrap; padding: 4px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--brand-strong); font: inherit; font-size: 12px; cursor: pointer; transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease); }
.writing-disabled-site button:hover { background: var(--surface-soft); border-color: var(--fr-color-line-strong, var(--line)); }

@media (max-width: 820px) {
  .writing-segmented.segmented-control {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-columns: minmax(0, 1fr);
    grid-auto-flow: row;
    gap: 3px;
  }
  .writing-segmented.segmented-control :deep(button) {
    white-space: normal;
  }
}

@media (max-width: 480px) {
  .writing-service-readout { justify-content: flex-start; }
}
</style>
