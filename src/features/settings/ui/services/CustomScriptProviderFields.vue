<!--
 * @file src/features/settings/ui/services/CustomScriptProviderFields.vue
 * 文件职责：为脚本翻译服务的创建弹窗与服务详情编辑提供统一的紧凑表单字段，包含起步模板、公网 HTTPS 端点、可选 API Key、双脚本分段切换代码框与超时预算。
 * 主要内容：模板芯片点击即填入示例端点与请求/解析脚本；请求构造与响应解析脚本通过图标分段标签切换共用单编辑区，并以状态圆点标示填写与校验态、以 FieldHelp 悬停图标呈现 QuickJS 沙箱与 SSRF 安全边界；创建模式下 API Key 与超时并排紧凑排布；所有写入经活动上下文守卫拦截过期事件。
 * 模块边界：仅发出草稿补丁事件，不生成服务 ID、不修改 Config、不执行脚本或发起网络请求；表单校验与持久化由外层对话框或服务配置组件负责。
 -->
<template>
  <div class="script-fields" :class="{'is-stacked': !showName}" data-custom-script-fields>
    <div v-if="showName" class="script-setting-row">
      <label :for="nameId" class="setting-label">{{ t('settings.services.script.name') }}</label>
      <div class="setting-control">
        <input
          :id="nameId"
          type="text"
          autocomplete="off"
          :value="draft.name"
          :disabled="!active"
          :maxlength="MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH"
          :aria-label="t('settings.services.script.name')"
          :placeholder="t('settings.services.script.namePlaceholder')"
          :aria-invalid="Boolean(errors.name)"
          data-testid="custom-script-name"
          :onInput="actions.name"
        />
        <small v-if="errors.name" class="field-error" role="alert">{{ t(errors.name) }}</small>
      </div>
    </div>

    <div class="script-setting-row script-templates-row">
      <div class="setting-label">{{ t('settings.services.script.templates') }}</div>
      <div class="setting-control">
        <div class="script-template-chips" role="group" :aria-label="t('settings.services.script.templates')">
          <button
            v-for="template in CUSTOM_SCRIPT_TEMPLATES"
            :key="template.id"
            type="button"
            class="script-template-chip"
            :data-script-template="template.id"
            :aria-pressed="activeTemplateId === template.id"
            :disabled="!active"
            :onClick="actions.template.bind(null, template.id)"
          >
            <svg class="chip-icon" viewBox="0 0 20 20" aria-hidden="true">
              <path d="m7 6-4 4 4 4M13 6l4 4-4 4M11 4l-2 12" />
            </svg>
            <span>{{ template.label }}</span>
          </button>
        </div>
      </div>
    </div>

    <div class="script-setting-row">
      <label :for="endpointId" class="setting-label">{{ t('settings.services.script.endpoint') }}</label>
      <div class="setting-control">
        <input
          :id="endpointId"
          type="url"
          autocomplete="url"
          :value="draft.endpoint"
          :disabled="!active"
          :maxlength="MAX_CUSTOM_SCRIPT_PROVIDER_ENDPOINT_LENGTH"
          :aria-label="t('settings.services.script.endpoint')"
          :placeholder="t('settings.services.script.endpointPlaceholder')"
          :aria-invalid="Boolean(errors.endpoint)"
          data-testid="custom-script-endpoint"
          :onInput="actions.endpoint"
        />
        <small v-if="errors.endpoint" class="field-error" role="alert">{{ t(errors.endpoint) }}</small>
      </div>
    </div>

    <div v-if="showApiKey" class="script-setting-row script-pair-row">
      <div class="script-pair-cell">
        <label :for="apiKeyId" class="setting-label">
          <svg class="label-icon" viewBox="0 0 20 20" aria-hidden="true">
            <circle cx="7.5" cy="10" r="3.2" />
            <path d="M10.7 10H17M14.5 10v2.5M17 10v2" />
          </svg>
          <span>{{ t('settings.services.script.apiKey') }}</span>
        </label>
        <div class="setting-control">
          <input
            :id="apiKeyId"
            type="text"
            class="custom-secret-input"
            autocomplete="off"
            spellcheck="false"
            autocapitalize="off"
            autocorrect="off"
            data-secret-input
            data-secret-masked="true"
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            :value="draft.apiKey"
            :disabled="!active"
            :aria-label="t('settings.services.script.apiKey')"
            :placeholder="t('settings.services.script.apiKeyPlaceholder')"
            data-testid="custom-script-api-key"
            :onInput="actions.apiKey"
          />
        </div>
      </div>

      <div class="script-pair-cell is-timeout">
        <label :for="timeoutId" class="setting-label">
          <svg class="label-icon" viewBox="0 0 20 20" aria-hidden="true">
            <circle cx="10" cy="10" r="6.8" />
            <path d="M10 6.5V10l2.4 1.6" />
          </svg>
          <span>{{ t('settings.services.script.timeout') }}</span>
          <FieldHelp :content="t('settings.services.script.timeoutHelp')" />
        </label>
        <div class="setting-control">
          <div class="script-timeout-control">
            <input
              :id="timeoutId"
              type="number"
              :value="timeoutSeconds"
              :min="timeoutMinSeconds"
              :max="timeoutMaxSeconds"
              step="1"
              :disabled="!active"
              :aria-label="`${t('settings.services.script.timeout')} (${t('settings.requestLimits.seconds')})`"
              :aria-invalid="Boolean(errors.timeoutMs)"
              data-testid="custom-script-timeout"
              :onInput="actions.timeout"
            />
            <span class="timeout-unit" aria-hidden="true">{{ t('settings.requestLimits.seconds') }}</span>
          </div>
          <small v-if="errors.timeoutMs" class="field-error" role="alert">{{ t(errors.timeoutMs) }}</small>
        </div>
      </div>
    </div>

    <div class="script-setting-row script-editor-row">
      <div class="script-editor-bar">
        <div class="script-tab-switcher" role="tablist" :aria-label="t('settings.services.script.type')">
          <button
            type="button"
            role="tab"
            class="script-tab-button"
            :aria-selected="activeScriptTab === 'build'"
            :disabled="!active"
            data-testid="custom-script-tab-build"
            :onClick="actions.scriptTab.bind(null, 'build')"
          >
            <svg class="chip-icon" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M4 10h11M11 6l4 4-4 4" />
            </svg>
            <span>{{ t('settings.services.script.buildRequestScript') }}</span>
            <span
              class="script-tab-dot"
              :class="{'is-error': Boolean(errors.buildRequestScript), 'is-filled': Boolean(draft.buildRequestScript.trim())}"
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            role="tab"
            class="script-tab-button"
            :aria-selected="activeScriptTab === 'parse'"
            :disabled="!active"
            data-testid="custom-script-tab-parse"
            :onClick="actions.scriptTab.bind(null, 'parse')"
          >
            <svg class="chip-icon" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M7 5c-1.5 0-2 .8-2 2v1.6c0 .8-.5 1.4-1.3 1.4.8 0 1.3.6 1.3 1.4V13c0 1.2.5 2 2 2M13 5c1.5 0 2 .8 2 2v1.6c0 .8.5 1.4 1.3 1.4-.8 0-1.3.6-1.3 1.4V13c0 1.2-.5 2-2 2" />
            </svg>
            <span>{{ t('settings.services.script.parseResponseScript') }}</span>
            <span
              class="script-tab-dot"
              :class="{'is-error': Boolean(errors.parseResponseScript), 'is-filled': Boolean(draft.parseResponseScript.trim())}"
              aria-hidden="true"
            />
          </button>
        </div>
        <FieldHelp :content="t('settings.services.script.securityHelp')" />
      </div>

      <div class="setting-control script-editor-control">
        <textarea
          v-if="activeScriptTab === 'build'"
          :id="buildId"
          class="script-code-input"
          rows="5"
          spellcheck="false"
          autocapitalize="off"
          autocorrect="off"
          :value="draft.buildRequestScript"
          :disabled="!active"
          :maxlength="MAX_CUSTOM_SCRIPT_LENGTH"
          :aria-label="t('settings.services.script.buildRequestScript')"
          :aria-invalid="Boolean(errors.buildRequestScript)"
          data-testid="custom-script-build"
          :onInput="actions.buildRequestScript"
        />
        <textarea
          v-else
          :id="parseId"
          class="script-code-input"
          rows="5"
          spellcheck="false"
          autocapitalize="off"
          autocorrect="off"
          :value="draft.parseResponseScript"
          :disabled="!active"
          :maxlength="MAX_CUSTOM_SCRIPT_LENGTH"
          :aria-label="t('settings.services.script.parseResponseScript')"
          :aria-invalid="Boolean(errors.parseResponseScript)"
          data-testid="custom-script-parse"
          :onInput="actions.parseResponseScript"
        />
        <small v-if="activeScriptError" class="field-error" role="alert">{{ t(activeScriptError) }}</small>
      </div>
    </div>

    <div v-if="!showApiKey" class="script-setting-row timeout-row">
      <label :for="timeoutId" class="setting-label">
        <svg class="label-icon" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="6.8" />
          <path d="M10 6.5V10l2.4 1.6" />
        </svg>
        <span>{{ t('settings.services.script.timeout') }}</span>
        <FieldHelp :content="t('settings.services.script.timeoutHelp')" />
      </label>
      <div class="setting-control">
        <div class="script-timeout-control">
          <input
            :id="timeoutId"
            type="number"
            :value="timeoutSeconds"
            :min="timeoutMinSeconds"
            :max="timeoutMaxSeconds"
            step="1"
            :disabled="!active"
            :aria-label="`${t('settings.services.script.timeout')} (${t('settings.requestLimits.seconds')})`"
            :aria-invalid="Boolean(errors.timeoutMs)"
            data-testid="custom-script-timeout"
            :onInput="actions.timeout"
          />
          <span class="timeout-unit" aria-hidden="true">{{ t('settings.requestLimits.seconds') }}</span>
        </div>
        <small v-if="errors.timeoutMs" class="field-error" role="alert">{{ t(errors.timeoutMs) }}</small>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed, ref, useId, watch} from 'vue'
import {
  CUSTOM_SCRIPT_TIMEOUT_MAX_MS,
  CUSTOM_SCRIPT_TIMEOUT_MIN_MS,
  MAX_CUSTOM_SCRIPT_LENGTH,
  MAX_CUSTOM_SCRIPT_PROVIDER_ENDPOINT_LENGTH,
  MAX_CUSTOM_SCRIPT_PROVIDER_NAME_LENGTH,
  type CustomScriptProviderDraft,
  type CustomScriptProviderDraftErrors,
} from '@/src/core/config/customScriptProvider'
import {CUSTOM_SCRIPT_TEMPLATES} from '@/src/core/config/customScriptTemplates'
import {useUiI18n} from '@/src/ui/i18n'
import {
  applyCustomScriptTemplate,
  formatCustomScriptTimeoutSeconds,
  parseCustomScriptTimeoutSeconds,
} from '@/src/ui/view-model/customScriptServiceEditor'
import {useSettingsActionContext} from '../../model/useSettingsActionContext'
import FieldHelp from '../components/FieldHelp.vue'

type ScriptEditorTab = 'build' | 'parse'

const props = withDefaults(defineProps<{
  draft: CustomScriptProviderDraft
  errors?: CustomScriptProviderDraftErrors
  active?: boolean
  context?: unknown
  showName?: boolean
  showApiKey?: boolean
}>(), {
  active: true,
  showName: true,
  showApiKey: false,
  errors: () => ({}),
})

const emit = defineEmits<{update: [patch: Partial<CustomScriptProviderDraft>]}>()
const {t} = useUiI18n()

const nameId = useId()
const endpointId = useId()
const apiKeyId = useId()
const buildId = useId()
const parseId = useId()
const timeoutId = useId()

const activeScriptTab = ref<ScriptEditorTab>('build')
const timeoutMinSeconds = CUSTOM_SCRIPT_TIMEOUT_MIN_MS / 1000
const timeoutMaxSeconds = CUSTOM_SCRIPT_TIMEOUT_MAX_MS / 1000
const timeoutSeconds = computed(() => formatCustomScriptTimeoutSeconds(props.draft.timeoutMs))
const activeScriptError = computed(() => (
  activeScriptTab.value === 'build' ? props.errors.buildRequestScript : props.errors.parseResponseScript
))
const activeTemplateId = computed(() => CUSTOM_SCRIPT_TEMPLATES.find((template) => (
  template.buildRequestScript === props.draft.buildRequestScript
  && template.parseResponseScript === props.draft.parseResponseScript
))?.id)

watch(
  () => [props.errors.buildRequestScript, props.errors.parseResponseScript] as const,
  ([buildError, parseError]) => {
    if (parseError && !buildError) activeScriptTab.value = 'parse'
    else if (buildError && !parseError) activeScriptTab.value = 'build'
  },
)
watch(() => props.context, () => { activeScriptTab.value = 'build' })

const {active, capture} = useSettingsActionContext(
  () => props.active,
  () => [props.context, props.draft, props.showName, props.showApiKey],
)

function controlValue(event: Event): string {
  return (event.currentTarget as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? ''
}

const actions = computed(() => {
  const current = capture()
  return {
    name: (event: Event) => {
      if (current() && props.showName) emit('update', {name: controlValue(event)})
    },
    template: (templateId: string) => {
      if (!current()) return
      const patch = applyCustomScriptTemplate(templateId)
      if (patch) emit('update', patch)
    },
    endpoint: (event: Event) => {
      if (current()) emit('update', {endpoint: controlValue(event)})
    },
    apiKey: (event: Event) => {
      if (current() && props.showApiKey) emit('update', {apiKey: controlValue(event)})
    },
    scriptTab: (tab: ScriptEditorTab) => {
      if (current()) activeScriptTab.value = tab
    },
    buildRequestScript: (event: Event) => {
      if (current()) emit('update', {buildRequestScript: controlValue(event)})
    },
    parseResponseScript: (event: Event) => {
      if (current()) emit('update', {parseResponseScript: controlValue(event)})
    },
    timeout: (event: Event) => {
      if (current()) emit('update', {timeoutMs: parseCustomScriptTimeoutSeconds(controlValue(event))})
    },
  }
})
</script>

<style scoped>
.script-fields {
  container: script-fields / inline-size;
  display: grid;
  gap: 0;
  min-width: 0;
  color: var(--fr-color-ink);
}

.script-setting-row {
  display: grid;
  grid-template-columns: var(--fr-service-label-width, 140px) minmax(0, 1fr);
  gap: var(--fr-service-column-gap, 16px);
  align-items: start;
  padding: var(--fr-settings-row-padding-block, 14px) 0;
}

.script-setting-row + .script-setting-row {
  border-top: 1px solid var(--fr-color-line);
}

.script-pair-row {
  grid-template-columns: minmax(0, 1fr) 128px;
  gap: 12px;
}

.script-pair-cell {
  display: grid;
  gap: 6px;
  min-width: 0;
}

.script-editor-row {
  grid-template-columns: 1fr;
  gap: 8px;
}

.script-editor-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.script-tab-switcher {
  display: inline-grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, auto);
  gap: 3px;
  padding: 3px;
  max-width: 100%;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
}

.script-tab-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 4px 10px;
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-color-muted);
  font: inherit;
  font-size: var(--fr-text-sm);
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  transition: background-color var(--fr-duration-fast) var(--fr-ease-out),
    color var(--fr-duration-fast) var(--fr-ease-out),
    box-shadow var(--fr-duration-fast) var(--fr-ease-out);
}

.script-tab-button:hover:not(:disabled):not([aria-selected='true']) {
  color: var(--fr-color-ink);
}

.script-tab-button[aria-selected='true'] {
  background: var(--fr-color-surface);
  color: var(--fr-color-brand-strong);
  font-weight: 600;
  box-shadow: var(--fr-shadow-xs);
}

.script-tab-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fr-color-line-strong);
}

.script-tab-dot.is-filled {
  background: var(--fr-success);
}

.script-tab-dot.is-error {
  background: var(--fr-danger);
}

.setting-label {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: var(--fr-service-control-height, 40px);
  font-size: var(--fr-text-base);
  font-weight: 600;
  line-height: 1.5;
}

.label-icon,
.chip-icon {
  flex: none;
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.label-icon {
  color: var(--fr-color-muted);
}

.setting-control {
  display: grid;
  gap: 6px;
  min-width: 0;
  width: 100%;
  max-width: var(--fr-service-control-width, 640px);
  justify-self: start;
}

.script-editor-control {
  max-width: none;
}

.script-template-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.script-template-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 3px 10px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-ink);
  font: inherit;
  font-size: var(--fr-text-sm);
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  transition: border-color var(--fr-duration-fast) var(--fr-ease-out),
    background-color var(--fr-duration-fast) var(--fr-ease-out),
    color var(--fr-duration-fast) var(--fr-ease-out);
}

.script-template-chip:hover:not(:disabled) {
  border-color: var(--fr-color-brand-border);
  background: var(--fr-color-surface-hover);
}

.script-template-chip[aria-pressed='true'] {
  border-color: var(--fr-color-brand);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
}

input,
textarea {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 8px 11px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface);
  color: inherit;
  font: inherit;
  font-size: var(--fr-text-base);
  line-height: 1.5;
  transition: border-color var(--fr-duration-fast) var(--fr-ease-out);
}

input {
  min-height: var(--fr-service-control-height, 38px);
}

input.custom-secret-input {
  -webkit-text-security: disc;
}

input.custom-secret-input::placeholder {
  -webkit-text-security: none;
}

textarea.script-code-input {
  min-height: 112px;
  resize: vertical;
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-sm);
  line-height: 1.5;
}

input:hover:not(:disabled),
textarea:hover:not(:disabled) {
  border-color: var(--fr-color-brand);
}

input:focus-visible,
textarea:focus-visible,
button:focus-visible {
  outline: 2px solid var(--fr-color-brand);
  outline-offset: 2px;
}

input[aria-invalid='true'],
textarea[aria-invalid='true'] {
  border-color: var(--fr-danger);
}

.field-error {
  color: var(--fr-danger);
  font-size: var(--fr-text-sm);
  font-weight: 400;
}

.script-timeout-control {
  display: flex;
  align-items: center;
  width: 128px;
  max-width: 100%;
  border-radius: var(--fr-radius-md);
  background: var(--fr-color-surface);
  box-shadow: inset 0 0 0 1px var(--fr-color-line);
}

.script-timeout-control:focus-within {
  outline: 2px solid var(--fr-color-brand);
  outline-offset: 2px;
}

.script-timeout-control:has(input[aria-invalid='true']) {
  box-shadow: inset 0 0 0 1px var(--fr-danger);
}

.script-timeout-control input {
  width: 100%;
  min-width: 0;
  min-height: var(--fr-service-control-height, 38px);
  border: 0;
  border-radius: var(--fr-radius-md) 0 0 var(--fr-radius-md);
  background: transparent;
  font-variant-numeric: tabular-nums;
}

.script-timeout-control input:focus-visible {
  outline: none;
}

.timeout-unit {
  flex: none;
  padding-inline-end: 10px;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-sm);
  line-height: 1.5;
}

button:disabled,
input:disabled,
textarea:disabled {
  opacity: 0.45;
  cursor: default;
}

.is-stacked .script-setting-row {
  grid-template-columns: 1fr;
  gap: 6px;
  padding: 8px 0;
}

.is-stacked .script-setting-row.script-templates-row {
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 10px;
}

.is-stacked .script-setting-row.script-pair-row {
  grid-template-columns: minmax(0, 1fr) 128px;
  gap: 12px;
}

.is-stacked .script-setting-row:first-child {
  padding-top: 0;
}

.is-stacked .script-setting-row:last-child {
  padding-bottom: 0;
}

.is-stacked .setting-label {
  min-height: 20px;
  font-size: var(--fr-text-sm);
}

@container script-fields (max-width: 600px) {
  .script-setting-row {
    grid-template-columns: 1fr;
    gap: 6px;
  }

  .setting-label {
    min-height: 20px;
  }
}

@container script-fields (max-width: 460px) {
  .script-pair-row,
  .is-stacked .script-setting-row.script-pair-row,
  .is-stacked .script-setting-row.script-templates-row {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .script-template-chip,
  .script-tab-button,
  input,
  textarea {
    transition: none;
  }
}

@media (forced-colors: active) {
  .script-template-chip[aria-pressed='true'],
  .script-tab-button[aria-selected='true'] {
    outline: 2px solid Highlight;
  }
}

@media (any-pointer: coarse) {
  .script-template-chip,
  .script-tab-button,
  input {
    min-height: 44px;
  }
}
</style>
