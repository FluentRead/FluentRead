<!--
 * @file src/features/settings/ui/InputTranslationSettings.vue
 * 文件职责：承载输入框翻译的对称化独立设置，通过总开关控制启停，呈现触发、目标语言与输出方式三项核心配置，并将连按间隔、服务模型与自定义提示词收纳于单层高级折叠区。
 * 主要内容：使用 FeatureEnableCard 记住并恢复上次有效触发方式；启用后展示全局暂停与服务凭据/不可用引导横幅；提供三连击与自定义快捷键录制及全功能统一冲突校验；在单层 SettingsDisclosure 中直接编辑连按识别间隔、服务跳转、AI 模型与提示词模板并按配置/服务/模型严格隔离回调归属。
 * 模块边界：组件只编排设置页状态并写入父级配置副本，预设触发切换、服务配置与功能服务跳转通过事件委托外层；快捷键归一化归 core/config/inputTranslation，跨功能冲突归 core/config/hotkeyConflicts，持久化由外层设置链路负责。
 -->
<template>
  <section class="input-translation-settings" data-testid="input-translation-settings">
    <SettingsGroup>
      <FeatureEnableCard
        :model-value="isInputTranslationEnabled"
        :title="t('inputWriting.input.enableTitle')"
        :description="t('inputWriting.input.enableDescription')"
        @update:model-value="actions.toggleEnabled"
      />
      <template v-if="isInputTranslationEnabled">
        <p v-if="!inputConfig.on" class="input-translation-paused-banner" role="status">
          {{ t('inputWriting.input.globalPaused') }}
        </p>
        <div v-if="credentialWarning" class="input-translation-warning-banner" role="status">
          <span>{{ credentialWarning }}</span>
          <button
            type="button"
            class="input-translation-banner-action"
            data-testid="input-translation-configure-service"
            :onClick="actions.configureService"
          >
            {{ t('inputWriting.input.configureService') }} →
          </button>
        </div>

        <SettingsItem :label="t('inputTranslation.trigger')" :help="t('inputTranslation.triggerDescription')">
          <div class="hotkey-config">
            <el-select
              :model-value="props.config.inputBoxTranslationTrigger"
              data-testid="input-translation-trigger"
              :aria-label="t('inputTranslation.trigger')"
              :placeholder="t('inputWriting.input.triggerPlaceholder')"
              :onChange="actions.trigger"
            >
              <el-option
                v-for="item in triggerOptions"
                :key="item.value"
                :label="item.value === 'custom' ? t('inputTranslation.hotkeyCustom') : translateLegacy(item.label)"
                :value="item.value"
              />
            </el-select>
            <div
              v-if="inputConfig.inputBoxTranslationTrigger === 'custom'"
              class="custom-hotkey-display input-translation-hotkey-custom"
              data-testid="input-translation-custom-hotkey"
            >
              <span v-if="customHotkeyDisplayName" class="hotkey-text" data-i18n-ignore>{{ customHotkeyDisplayName }}</span>
              <span v-else class="hotkey-text placeholder-text">{{ t('inputTranslation.hotkeyCustomEmpty') }}</span>
              <el-button
                size="small"
                text
                data-testid="input-translation-hotkey-edit"
                :aria-label="t('inputTranslation.hotkeyEdit')"
                :title="t('inputTranslation.hotkeyEdit')"
                :onClick="actions.editHotkey"
              >
                <el-icon><Edit /></el-icon>
              </el-button>
            </div>
          </div>
        </SettingsItem>

        <SettingsItem :label="t('inputTranslation.target')" :help="t('inputWriting.input.targetHelp')">
          <el-select
            :model-value="targetLanguage"
            :onUpdate:modelValue="actions.target"
            data-testid="input-translation-target"
            :aria-label="t('inputTranslation.target')"
            filterable
          >
            <el-option
              v-for="item in targetOptions"
              :key="item.value"
              class="select-left"
              data-i18n-ignore
              :label="item.value === 'auto' ? t('inputWriting.input.targetAuto') : getMultilingualTargetLanguageLabel(item.value, item.label, language)"
              :value="item.value"
            />
          </el-select>
        </SettingsItem>

        <SettingsItem :label="t('inputTranslation.outputMode')" :help="t('inputWriting.input.outputHelp')">
          <SegmentedControl
            :model-value="outputMode"
            :options="outputModeOptions"
            :label="t('inputTranslation.outputMode')"
            compact
            data-testid="input-translation-output-mode"
            :onUpdate:modelValue="actions.output"
          />
        </SettingsItem>
      </template>
    </SettingsGroup>

    <SettingsDisclosure
      v-if="isInputTranslationEnabled"
      :title="t('inputWriting.input.advancedTitle')"
      :status="advancedStatusLabel"
      data-testid="input-translation-advanced"
    >
      <SettingsItem
        v-if="isTripleTrigger"
        :label="t('inputWriting.input.intervalLabel')"
        :help="t('inputWriting.input.intervalHelp')"
      >
        <div class="input-translation-interval-row">
          <SettingsNumberInput
            :model-value="interval"
            unit="ms"
            data-testid="input-translation-interval"
            :aria-label="t('inputWriting.input.intervalLabel')"
            :min="INPUT_BOX_TRANSLATION_INTERVAL_MIN"
            :max="INPUT_BOX_TRANSLATION_INTERVAL_MAX"
            :step="INPUT_BOX_TRANSLATION_INTERVAL_STEP"
            :onUpdate:modelValue="actions.interval"
          />
          <button
            type="button"
            class="input-translation-text-button"
            data-testid="input-translation-interval-reset"
            :aria-label="`${t('inputWriting.input.intervalLabel')} · ${t('inputWriting.input.intervalReset')}`"
            :disabled="interval === DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL"
            :onClick="actions.resetInterval"
          >
            {{ t('inputWriting.input.intervalReset') }}
          </button>
        </div>
      </SettingsItem>

      <SettingsItem :label="t('inputWriting.input.delimiterLabel')" :help="t('inputWriting.input.delimiterHelp')">
        <el-switch
          :model-value="delimiterEnabled"
          class="settings-toggle"
          data-testid="input-translation-delimiter-enabled"
          :aria-label="t('inputWriting.input.delimiterLabel')"
          :onUpdate:modelValue="actions.delimiterEnabled"
        />
      </SettingsItem>

      <SettingsItem
        v-if="delimiterEnabled"
        :label="t('inputWriting.input.delimiterCharLabel')"
        :help="t('inputWriting.input.delimiterCharHint')"
      >
        <div class="input-translation-interval-row">
          <el-input
            :model-value="delimiterDraft"
            data-testid="input-translation-delimiter"
            :aria-label="t('inputWriting.input.delimiterCharLabel')"
            :placeholder="t('inputWriting.input.delimiterCharPlaceholder')"
            :maxlength="MAX_INPUT_BOX_TRANSLATION_DELIMITER_LENGTH"
            style="max-width: 140px;"
            :onUpdate:modelValue="actions.delimiterInput"
            @blur="actions.delimiterCommit"
            @keydown.enter.prevent="actions.delimiterCommit"
          />
          <button
            type="button"
            class="input-translation-text-button"
            data-testid="input-translation-delimiter-reset"
            :aria-label="`${t('inputWriting.input.delimiterCharLabel')} · ${t('inputWriting.input.intervalReset')}`"
            :disabled="delimiterValue === DEFAULT_INPUT_BOX_TRANSLATION_DELIMITER"
            :onClick="actions.resetDelimiter"
          >
            {{ t('inputWriting.input.intervalReset') }}
          </button>
        </div>
      </SettingsItem>

      <SettingsItem :label="t('inputWriting.input.serviceLabel')">
        <div class="input-translation-service-readout">
          <span class="input-translation-service-name">{{ effectiveServiceLabel }}</span>
          <button
            type="button"
            class="input-translation-text-button"
            data-testid="input-translation-manage-service"
            :onClick="actions.manageService"
          >
            {{ t('inputWriting.input.manageService') }}
          </button>
        </div>
      </SettingsItem>

      <SettingsItem v-if="showModel" :label="t('inputTranslation.model')">
        <el-select
          id="input-translation-model-control"
          :model-value="translationModel"
          :onUpdate:modelValue="actions.model"
          data-testid="input-translation-model"
          :aria-label="t('inputTranslation.model')"
          filterable
        >
          <el-option value="" :label="t('inputTranslation.modelPlaceholder')" />
          <el-option v-for="model in modelOptions" :key="model" :label="model" :value="model" />
        </el-select>
      </SettingsItem>

      <div v-if="showPrompt" class="input-translation-prompts" data-testid="input-translation-prompts">
        <div class="input-translation-prompt-section">
          <PromptTemplateEditor
            :active="active && showPrompt"
            :context="props.config"
            :context-key="revision"
            :model-value="systemPrompt"
            :onUpdate:modelValue="actions.systemPrompt"
            role="system"
            :role-label="t('inputTranslation.systemRoleLabel')"
            :title="t('inputTranslation.systemPrompt')"
            :description="t('inputTranslation.systemPromptDescription')"
            :placeholder="defaultSystemPrompt"
            :aria-label="t('inputTranslation.systemPrompt')"
            :limit-label="t('inputTranslation.promptLimit', {count: MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH})"
            :tokens="[]"
          />
          <button
            v-if="!systemPrompt.trim()"
            type="button"
            class="input-translation-text-button"
            data-testid="input-translation-system-default"
            :onClick="actions.systemDefault"
          >
            {{ t('inputTranslation.editDefaultPrompt') }}
          </button>
          <button
            v-else
            type="button"
            class="input-translation-text-button"
            :aria-label="t('inputTranslation.promptResetAria')"
            :onClick="actions.resetSystem"
          >
            {{ t('inputTranslation.promptReset') }}
          </button>
        </div>
        <div class="input-translation-prompt-section">
          <PromptTemplateEditor
            :active="active && showPrompt"
            :context="props.config"
            :context-key="revision"
            :model-value="userPrompt"
            :onUpdate:modelValue="actions.userPrompt"
            role="user"
            :role-label="t('inputTranslation.userRoleLabel')"
            :title="t('inputTranslation.userPrompt')"
            :description="t('inputTranslation.userPromptDescription')"
            :placeholder="defaultUserPrompt"
            :aria-label="t('inputTranslation.userPrompt')"
            :limit-label="t('inputTranslation.promptLimit', {count: MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH})"
            :token-hint="t('inputTranslation.promptVariablesHelp', {origin: '{origin}', to: '{to}'})"
            :token-list-aria-label="t('inputTranslation.promptVariablesHelp', {origin: '{origin}', to: '{to}'})"
            :token-aria-label="promptTokenAriaLabel"
            :tokens="promptTokens"
          />
          <p v-if="promptWarnings.length" class="input-translation-prompt-warning" role="status">
            <el-icon aria-hidden="true"><WarningFilled /></el-icon>
            <span>{{ promptWarnings.join(' ') }}</span>
          </p>
          <button
            v-if="!userPrompt.trim()"
            type="button"
            class="input-translation-text-button"
            data-testid="input-translation-user-default"
            :onClick="actions.userDefault"
          >
            {{ t('inputTranslation.editDefaultPrompt') }}
          </button>
          <button
            v-else
            type="button"
            class="input-translation-text-button"
            :aria-label="t('inputTranslation.promptResetAria')"
            :onClick="actions.resetUser"
          >
            {{ t('inputTranslation.promptReset') }}
          </button>
        </div>
      </div>
    </SettingsDisclosure>

    <CustomHotkeyInput
      v-if="showCustomHotkeyDialog"
      v-model="showCustomHotkeyDialog"
      :current-value="props.config.customInputBoxTranslationHotkey"
      :validate="findHotkeyConflict"
      @confirm="handleCustomHotkeyConfirm"
      @cancel="handleCustomHotkeyCancel"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Edit, WarningFilled } from '@element-plus/icons-vue'
import { getMultilingualTargetLanguageLabel, options, resolveConfiguredModel, servicesType } from '@/src/core/config/catalog'
import { getMissingCredentialMessage } from '@/src/core/config/validation'
import type { Config } from '@/src/core/config/model'
import { isCustomOpenAIProviderId } from '@/src/core/config/customOpenAI'
import { getAvailableServiceModels } from '@/src/core/config/featureModels'
import { findHotkeyConflict as findReservedHotkeyConflict } from '@/src/core/config/hotkeyConflicts'
import {
  DEFAULT_INPUT_BOX_TRANSLATION_DELIMITER,
  DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL,
  DEFAULT_INPUT_BOX_TRANSLATION_PROMPT,
  DEFAULT_INPUT_BOX_TRANSLATION_SYSTEM_PROMPT,
  INPUT_BOX_TRANSLATION_INTERVAL_MAX,
  INPUT_BOX_TRANSLATION_INTERVAL_MIN,
  INPUT_BOX_TRANSLATION_INTERVAL_STEP,
  MAX_INPUT_BOX_TRANSLATION_DELIMITER_LENGTH,
  MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH,
  inputBoxTranslationHotkeyDisplayName,
  isSupportedCustomInputBoxTranslationHotkey,
  normalizeCustomInputBoxTranslationHotkey,
  normalizeInputBoxTranslationDelimiter,
  normalizeInputBoxTranslationDelimiterEnabled,
  normalizeInputBoxTranslationInterval,
  normalizeInputBoxTranslationOutputMode,
  type InputBoxTranslationOutputMode,
  supportsInputBoxTranslationPrompt,
} from '@/src/core/config/inputTranslation'
import { getTranslationServiceUnavailableMessage } from '@/src/services/translation/capabilities'
import { useUiI18n } from '@/src/ui/i18n'
import FeatureEnableCard from '@/src/ui/components/FeatureEnableCard.vue'
import SettingsGroup from './components/SettingsGroup.vue'
import SettingsDisclosure from './components/SettingsDisclosure.vue'
import SettingsItem from './components/SettingsItem.vue'
import SettingsNumberInput from './components/SettingsNumberInput.vue'
import SegmentedControl from './components/SegmentedControl.vue'
import PromptTemplateEditor from './services/PromptTemplateEditor.vue'
import { useHotkeyDraft } from './useHotkeyDraft'
import { useSettingsActionContext } from '../model/useSettingsActionContext'

const CustomHotkeyInput = defineAsyncComponent(() => import('@/src/ui/components/CustomHotkeyInput.vue'))

interface ServiceOption {
  value: string
  label: string
  disabled?: boolean
}

const props = withDefaults(defineProps<{
  active?: boolean
  config: Config
  serviceOptions: readonly ServiceOption[]
}>(), {active: true})

const emit = defineEmits<{
  'trigger-change': [value: string]
  'configure-service': [service: string]
  'manage-service': []
}>()

const { language, t, translateLegacy } = useUiI18n()
const inputConfig = computed(() => props.config)

const lastActiveTrigger = ref<string>(
  props.config.inputBoxTranslationTrigger && props.config.inputBoxTranslationTrigger !== 'disabled'
    ? props.config.inputBoxTranslationTrigger
    : 'triple_space',
)
const lastNonCustomTrigger = ref<string>(
  props.config.inputBoxTranslationTrigger
    && props.config.inputBoxTranslationTrigger !== 'disabled'
    && props.config.inputBoxTranslationTrigger !== 'custom'
    ? props.config.inputBoxTranslationTrigger
    : 'triple_space',
)
watch(
  () => inputConfig.value.inputBoxTranslationTrigger,
  (value) => {
    if (value && value !== 'disabled') {
      lastActiveTrigger.value = value
      if (value !== 'custom') lastNonCustomTrigger.value = value
    }
  },
  {flush: 'sync'},
)

const isInputTranslationEnabled = computed(() => inputConfig.value.inputBoxTranslationTrigger !== 'disabled')
const isTripleTrigger = computed(() => inputConfig.value.inputBoxTranslationTrigger.startsWith('triple_'))

const triggerOptions = computed(() => {
  const activeOptions = options.inputBoxTranslationTrigger.filter((item) => item.value !== 'disabled')
  return inputConfig.value.inputBoxTranslationTrigger === 'ctrl_enter'
    ? [...activeOptions, {value: 'ctrl_enter', label: 'Ctrl+Enter'}]
    : activeOptions
})
const targetOptions = computed(() => options.inputBoxTranslationTarget)
const outputModeOptions = computed(() => [
  {value: 'replace', label: t('inputWriting.input.outputReplace')},
  {value: 'append', label: t('inputWriting.input.outputAppend')},
  {value: 'prepend', label: t('inputWriting.input.outputPrepend')},
])

const interval = computed({
  get: () => normalizeInputBoxTranslationInterval(inputConfig.value.inputBoxTranslationInterval),
  set: (value: number) => {
    if (active.value && isTripleTrigger.value) {
      inputConfig.value.inputBoxTranslationInterval = normalizeInputBoxTranslationInterval(value)
    }
  },
})

const targetLanguage = computed({
  get: () => inputConfig.value.inputBoxTranslationTarget,
  set: (value: string) => {
    if (active.value && targetOptions.value.some((item) => item.value === value)) {
      inputConfig.value.inputBoxTranslationTarget = value
    }
  },
})

const outputMode = computed({
  get: () => normalizeInputBoxTranslationOutputMode(inputConfig.value.inputBoxTranslationOutputMode),
  set: (value: InputBoxTranslationOutputMode) => {
    if (active.value && ['replace', 'append', 'prepend'].includes(value)) {
      inputConfig.value.inputBoxTranslationOutputMode = value
    }
  },
})

const delimiterEnabled = computed({
  get: () => normalizeInputBoxTranslationDelimiterEnabled(inputConfig.value.inputBoxTranslationDelimiterEnabled),
  set: (value: boolean) => {
    if (active.value) inputConfig.value.inputBoxTranslationDelimiterEnabled = value === true
  },
})

const delimiterValue = computed(() => normalizeInputBoxTranslationDelimiter(
  inputConfig.value.inputBoxTranslationDelimiter,
  inputConfig.value.inputBoxTranslationTrigger,
))
const delimiterDraft = ref(delimiterValue.value)
watch(delimiterValue, (value) => { delimiterDraft.value = value }, {flush: 'sync'})

function commitDelimiterDraft(): void {
  const normalized = normalizeInputBoxTranslationDelimiter(
    delimiterDraft.value,
    inputConfig.value.inputBoxTranslationTrigger,
  )
  inputConfig.value.inputBoxTranslationDelimiter = normalized
  delimiterDraft.value = normalized
}

const effectiveTranslationService = computed(() => inputConfig.value.inputBoxTranslationService || inputConfig.value.service)
const effectiveServiceLabel = computed(() => (
  props.serviceOptions.find((item) => item.value === effectiveTranslationService.value)?.label || effectiveTranslationService.value
))

const translationModel = computed({
  get: () => inputConfig.value.inputBoxTranslationModel || '',
  set: (value: string | undefined) => {
    if (!active.value || !showModel.value || (value !== undefined && typeof value !== 'string')) return
    const model = value?.trim() || ''
    if (!model || modelOptions.value.includes(model)) inputConfig.value.inputBoxTranslationModel = model
  },
})

const serviceUnavailableMessage = computed(() => (
  inputConfig.value.disabledTranslationServices.includes(effectiveTranslationService.value)
    ? t('settings.services.library.serviceDisabledMessage')
    : getTranslationServiceUnavailableMessage(effectiveTranslationService.value)
))

const credentialWarning = computed(() => {
  if (serviceUnavailableMessage.value) return serviceUnavailableMessage.value
  const service = effectiveTranslationService.value
  const config = props.config
  const message = getMissingCredentialMessage(service, config, translationModel.value || config.model[service])
  return message ? translateLegacy(message) : ''
})

const defaultSystemPrompt = DEFAULT_INPUT_BOX_TRANSLATION_SYSTEM_PROMPT
const defaultUserPrompt = DEFAULT_INPUT_BOX_TRANSLATION_PROMPT
const systemPrompt = computed({
  get: () => inputConfig.value.inputBoxTranslationSystemPrompt || '',
  set: (value: string) => {
    if (active.value && showPrompt.value && typeof value === 'string' && value.length <= MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH) {
      inputConfig.value.inputBoxTranslationSystemPrompt = value
    }
  },
})
const userPrompt = computed({
  get: () => inputConfig.value.inputBoxTranslationPrompt || '',
  set: (value: string) => {
    if (active.value && showPrompt.value && typeof value === 'string' && value.length <= MAX_INPUT_BOX_TRANSLATION_PROMPT_LENGTH) {
      inputConfig.value.inputBoxTranslationPrompt = value
    }
  },
})

const isMachineService = computed(() => servicesType.isMachine(effectiveTranslationService.value))
const customHotkeyDisplayName = computed(() => inputBoxTranslationHotkeyDisplayName(inputConfig.value.customInputBoxTranslationHotkey))
const effectiveModel = computed(() => translationModel.value || resolveConfiguredModel(
  inputConfig.value.model[effectiveTranslationService.value],
  inputConfig.value.customModel[effectiveTranslationService.value],
))
const {active, capture, revision} = useSettingsActionContext(() => props.active, () => [props.config, effectiveTranslationService.value, effectiveModel.value])
const {showCustomHotkeyDialog, isCurrentDraft, openCustomHotkeyDialog, closeCustomHotkeyDialog, commitHotkeyDraft} = useHotkeyDraft(
  () => props.config,
  {mode: 'inputBoxTranslationTrigger', custom: 'customInputBoxTranslationHotkey'},
  () => active.value,
)

/** 供自定义录制对话框与触发切换实时校验；返回空字符串表示可以使用。 */
function findHotkeyConflict(hotkey: string): string {
  if (hotkey === 'none') return ''
  if (!isSupportedCustomInputBoxTranslationHotkey(hotkey)) return t('inputTranslation.hotkeyRequireModifier')
  const resolved = normalizeCustomInputBoxTranslationHotkey(hotkey)
  const conflict = findReservedHotkeyConflict(props.config, resolved, 'inputBox')
  if (!conflict) return ''
  const feature = conflict.featureId === 'quickProfile' && conflict.profileActionKey
    ? t('inputWriting.conflicts.quickProfile', {name: t(`quickTranslation.heading.${conflict.profileActionKey}`)})
    : t(conflict.labelKey)
  return t('inputWriting.conflicts.inUse', {feature})
}

function handleCustomHotkeyConfirm(hotkey: string): void {
  if (!isCurrentDraft()) { closeCustomHotkeyDialog(); return }
  if (hotkey === 'none') {
    if (!commitHotkeyDraft(lastNonCustomTrigger.value, '')) return
    ElMessage({message: t('inputTranslation.hotkeyCleared'), type: 'success', duration: 2000})
    return
  }
  const canonical = normalizeCustomInputBoxTranslationHotkey(hotkey)
  if (!canonical || findHotkeyConflict(canonical)) return
  if (!commitHotkeyDraft('custom', canonical)) return
  ElMessage({message: t('inputTranslation.hotkeySet', {shortcut: customHotkeyDisplayName.value}), type: 'success', duration: 2000})
}

function handleCustomHotkeyCancel(): void {
  closeCustomHotkeyDialog()
}

const isAiService = computed(() => !isMachineService.value && (
  isCustomOpenAIProviderId(effectiveTranslationService.value) || servicesType.isAI(effectiveTranslationService.value)
))
const showModel = computed(() => isAiService.value && servicesType.isUseModel(effectiveTranslationService.value))
const showPrompt = computed(() => supportsInputBoxTranslationPrompt(
  effectiveTranslationService.value,
  effectiveModel.value,
  inputConfig.value,
))
const modelOptions = computed(() => getAvailableServiceModels(
  inputConfig.value,
  effectiveTranslationService.value,
  [translationModel.value],
))

const promptTokens = computed(() => [
  {value: '{{to}}', label: t('inputTranslation.target')},
  {value: '{{origin}}', label: t('inputTranslation.sourceText')},
])
const promptTokenAriaLabel = (token: {value: string; label: string}) => t('inputTranslation.promptInsert', {token: token.value, label: token.label})
const promptWarnings = computed(() => {
  const warnings: string[] = []
  if (inputConfig.value.inputBoxTranslationPrompt?.trim() && !inputConfig.value.inputBoxTranslationPrompt.includes('{{origin}}')) {
    warnings.push(t('inputTranslation.promptMissingOrigin', {origin: '{origin}'}))
  }
  if (inputConfig.value.inputBoxTranslationPrompt?.trim() && !inputConfig.value.inputBoxTranslationPrompt.includes('{{to}}')) {
    warnings.push(t('inputTranslation.promptMissingTarget', {to: '{to}'}))
  }
  return warnings
})
const promptStateLabel = computed(() => (
  inputConfig.value.inputBoxTranslationPrompt?.trim() || inputConfig.value.inputBoxTranslationSystemPrompt?.trim()
    ? t('inputTranslation.promptEdited')
    : t('inputTranslation.promptDefault')
))
const advancedStatusLabel = computed(() => (
  translationModel.value || (showPrompt.value ? promptStateLabel.value : effectiveServiceLabel.value)
))

function setIntervalValue(value: number | undefined): void {
  interval.value = value ?? DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL
}

function resetInterval(): void {
  interval.value = DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL
}

function resetSystemPrompt(): void {
  systemPrompt.value = ''
}

function resetUserPrompt(): void {
  userPrompt.value = ''
}

const actions = computed(() => {
  const current = capture()
  return {
    toggleEnabled: (enabled: boolean) => {
      if (!current()) return
      closeCustomHotkeyDialog()
      if (!enabled) {
        if (inputConfig.value.inputBoxTranslationTrigger !== 'disabled') {
          lastActiveTrigger.value = inputConfig.value.inputBoxTranslationTrigger
        }
        emit('trigger-change', 'disabled')
        return
      }
      let nextTrigger = lastActiveTrigger.value || 'triple_space'
      if (nextTrigger === 'custom') {
        const saved = normalizeCustomInputBoxTranslationHotkey(props.config.customInputBoxTranslationHotkey)
        if (!saved || findHotkeyConflict(saved)) nextTrigger = 'triple_space'
      }
      emit('trigger-change', nextTrigger)
    },
    configureService: () => {if (current()) emit('configure-service', effectiveTranslationService.value)},
    manageService: () => {if (current()) emit('manage-service')},
    target: (value: string) => {if (current()) targetLanguage.value = value},
    output: (value: string | number) => {if (current() && typeof value === 'string') outputMode.value = value as InputBoxTranslationOutputMode},
    model: (value: string | undefined) => {if (current()) translationModel.value = value},
    interval: (value: number | undefined) => {if (current()) setIntervalValue(value)},
    resetInterval: () => {if (current()) resetInterval()},
    delimiterEnabled: (value: boolean | string | number) => {if (current()) delimiterEnabled.value = value === true},
    delimiterInput: (value: string) => {if (current() && typeof value === 'string') delimiterDraft.value = value},
    delimiterCommit: () => {if (current()) commitDelimiterDraft()},
    resetDelimiter: () => {if (current()) { delimiterDraft.value = DEFAULT_INPUT_BOX_TRANSLATION_DELIMITER; commitDelimiterDraft() }},
    editHotkey: () => {if (current()) openCustomHotkeyDialog()},
    trigger: (value: string) => {
      if (!current() || !triggerOptions.value.some((item) => item.value === value)) return
      if (value === 'custom') {
        const saved = normalizeCustomInputBoxTranslationHotkey(props.config.customInputBoxTranslationHotkey)
        if (!saved) { openCustomHotkeyDialog(); return }
        const conflict = findHotkeyConflict(saved)
        if (conflict) { ElMessage.warning(conflict); openCustomHotkeyDialog(); return }
      }
      closeCustomHotkeyDialog()
      emit('trigger-change', value)
    },
    systemPrompt: (value: string) => {if (current() && showPrompt.value) systemPrompt.value = value},
    userPrompt: (value: string) => {if (current() && showPrompt.value) userPrompt.value = value},
    systemDefault: () => {if (current() && showPrompt.value) systemPrompt.value = defaultSystemPrompt},
    userDefault: () => {if (current() && showPrompt.value) userPrompt.value = defaultUserPrompt},
    resetSystem: () => {if (current() && showPrompt.value) resetSystemPrompt()},
    resetUser: () => {if (current() && showPrompt.value) resetUserPrompt()},
  }
})
</script>

<style scoped>
.input-translation-settings { min-width: 0; }
.input-translation-settings :deep(.settings-group-body > .feature-enable-card) { margin: 0; border: 0; border-radius: 0; box-shadow: none; }
.input-translation-settings :deep(.settings-group-body > * + .settings-item) { border-top: 1px solid var(--fr-card-border, var(--line)); }
.input-translation-paused-banner { margin: 0; padding: 12px var(--fr-card-padding-inline, 20px); border-top: 1px solid var(--line); background: var(--surface-soft); color: var(--muted); font-size: 12px; line-height: 1.6; }
.input-translation-warning-banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px var(--fr-card-padding-inline, 20px); border-top: 1px solid var(--line); background: var(--fr-warning-soft); color: var(--fr-warning); font-size: 12px; line-height: 1.55; }
.input-translation-banner-action { flex: none; padding: 4px 10px; border: 1px solid color-mix(in srgb, var(--fr-warning) 35%, transparent); border-radius: 8px; color: var(--fr-warning); background: color-mix(in srgb, var(--fr-warning) 8%, transparent); font: inherit; font-weight: 600; cursor: pointer; transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease); }
.input-translation-banner-action:hover { background: color-mix(in srgb, var(--fr-warning) 14%, transparent); border-color: color-mix(in srgb, var(--fr-warning) 50%, transparent); }
.input-translation-banner-action:focus-visible,
.input-translation-text-button:focus-visible { outline: 2px solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; }

.hotkey-config { display: flex; flex-direction: column; gap: 8px; width: 100%; }
.input-translation-hotkey-custom { display: flex; flex: 0 0 auto; align-items: center; justify-content: space-between; gap: 8px; box-sizing: border-box; width: 100%; min-width: 0; min-height: 36px; padding: 4px 6px 4px 12px; border: 1px dashed var(--fr-color-line-strong, var(--line)); border-radius: 8px; background: var(--surface-soft); }
.hotkey-text { font-family: var(--fr-font-mono); font-size: 12px; font-weight: 600; color: var(--ink, #172033); overflow-wrap: anywhere; }
.placeholder-text { font-family: inherit; font-weight: 400; color: var(--muted, #737c8f); }

.input-translation-interval-row,
.input-translation-service-readout { display: inline-flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 10px; }
.input-translation-service-name { color: var(--ink); font-size: 13px; font-weight: 500; }
.input-translation-text-button { display: inline-flex; align-items: center; min-height: 22px; padding: 0; border: 0; color: var(--brand-strong); background: transparent; cursor: pointer; font: inherit; font-size: 12px; font-weight: 550; line-height: 1.5; text-align: left; }
.input-translation-text-button:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 3px; }
.input-translation-text-button:disabled { color: var(--muted); cursor: default; }

.input-translation-prompts { display: grid; gap: 24px; padding: var(--fr-settings-row-padding-block, 16px) var(--fr-card-padding-inline, 20px); border-top: 1px solid var(--line); }
.input-translation-prompt-section { display: grid; min-width: 0; gap: 8px; }
.input-translation-prompt-section > .input-translation-text-button { justify-self: start; }
.input-translation-prompts :deep(.prompt-template-field) { padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
.input-translation-prompts :deep(.prompt-template-field:hover) { background: transparent; box-shadow: none; }
.input-translation-prompts :deep(.prompt-role-badge) { display: none; }
.input-translation-prompts :deep(.prompt-template-textarea) { box-sizing: border-box; min-height: 116px; margin-top: 12px; border-color: var(--line); border-radius: 10px; font-size: 12px; }
.input-translation-prompts :deep(.prompt-template-footer) { flex-wrap: wrap; margin-top: 8px; }
.input-translation-prompts :deep(.prompt-token-list) { justify-content: flex-start; }
.input-translation-prompt-warning { display: flex; align-items: flex-start; gap: 6px; margin: 0; color: var(--ink); font-size: 11px; line-height: 1.5; }
.input-translation-prompt-warning .el-icon { flex: none; margin-top: 2px; color: var(--fr-warning); }
@media (max-width: 540px) {
  .input-translation-prompts :deep(.prompt-template-header) { flex-wrap: wrap; gap: 4px; }
}
@media (max-width: 480px) {
  .input-translation-interval-row,
  .input-translation-service-readout { justify-content: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .input-translation-banner-action { transition: none; }
}
</style>
