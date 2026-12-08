<!--
@file src/features/settings/ui/InformationHighlightPreferences.vue
文件职责：提供智能高亮的开关与阅读偏好控件，让用户直接比较密度、渐变配色和绘制效果。
主要内容：首行设置当前页面的开关快捷键，其下开关决定是否自动高亮（开启时弹出二次确认框防误触，关闭直接生效）及点击高亮词查词；当划词翻译关闭时在点击翻译项下给出柔和提示；以密度、色阶卡、浓度和绘制方式控制外观，所有写入绑定活跃配置归属。
模块边界：只修改已有 Config.informationHighlight，不分析正文；设置持久化由父级现有配置服务负责。
-->
<template>
  <div class="information-highlight-preferences" :class="{'is-compact': compact}" data-testid="information-highlight-preferences">
    <div class="highlight-enable">
      <span class="highlight-enable-copy"><strong>{{ t('informationHighlight.hotkey') }}</strong><small>{{ t('informationHighlight.hotkey.description') }}</small></span>
      <span class="highlight-hotkey-controls"><button type="button" class="highlight-hotkey" :disabled="!context.active.value" :aria-label="t('informationHighlight.hotkey')" :onClick="actions.editHotkey" data-information-highlight-hotkey>{{ config.informationHighlight.hotkey || t('informationHighlight.hotkey.none') }}</button>
      <ElSwitch :model-value="config.informationHighlight.hotkeyEnabled" :disabled="!context.active.value" :aria-label="t('informationHighlight.hotkey.enabled')" :onUpdate:modelValue="actions.hotkeyEnabled" data-information-highlight-hotkey-enabled /></span>
    </div>
    <div class="highlight-enable">
      <span class="highlight-enable-copy"><strong>{{ t('informationHighlight.enabled') }}</strong><small>{{ t('informationHighlight.enabled.description') }}</small></span>
      <ElSwitch :model-value="config.informationHighlight.enabled" :disabled="!context.active.value || confirmingEnabled" :aria-label="t('informationHighlight.enabled')" :onUpdate:modelValue="actions.enabled" data-information-highlight-enabled />
    </div>
    <div v-if="!compact" class="highlight-enable">
      <span class="highlight-enable-copy"><strong>{{ t('informationHighlight.clickToTranslate') }}</strong><small>{{ t('informationHighlight.clickToTranslate.description') }}</small><small v-if="selectionTranslationDisabled" class="highlight-inline-hint" data-information-highlight-selection-disabled-hint>{{ t('informationHighlight.clickToTranslate.selectionDisabledHint') }}</small></span>
      <ElSwitch :model-value="config.informationHighlight.clickToTranslate === true" :disabled="!context.active.value"
        :aria-label="t('informationHighlight.clickToTranslate')" :onUpdate:modelValue="actions.clickToTranslate" data-information-highlight-click-to-translate />
    </div>
    <div v-if="showDensity" class="highlight-field">
      <span id="information-highlight-density-label">{{ t('informationHighlight.density') }}</span>
      <div class="highlight-segments" role="group" :aria-label="t('informationHighlight.density')">
        <button v-for="item in densityChoices" :key="item.value" type="button" :disabled="!context.active.value" :aria-pressed="config.informationHighlight.density === item.value" :class="{selected: config.informationHighlight.density === item.value}" :onClick="item.choose" :data-information-highlight-density="item.value">{{ t(`informationHighlight.density.${item.value}`) }}</button>
      </div>
    </div>
    <div v-if="showAppearance" class="highlight-field">
      <span>{{ t('informationHighlight.color') }}</span>
      <div class="highlight-colors" role="group" :aria-label="t('informationHighlight.color')">
        <button v-for="item in colorChoices" :key="item.value" type="button" :disabled="!context.active.value" :aria-pressed="config.informationHighlight.color === item.value" :class="{selected: config.informationHighlight.color === item.value}" :onClick="item.choose" :data-information-highlight-color="item.value">
          <span class="highlight-color-ramp" aria-hidden="true"><i v-for="shade in item.shades" :key="shade" data-information-highlight-palette-sample :style="{backgroundColor: `rgb(${item.rgb} / ${shade})`}" /></span>
          <span class="highlight-color-name">{{ t(`informationHighlight.color.${item.value}`) }}<svg v-if="config.informationHighlight.color === item.value" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8 3 3 6-6" /></svg></span>
        </button>
      </div>
    </div>
    <div v-if="showAppearance" class="highlight-field">
      <span>{{ t('informationHighlight.intensity') }}</span>
      <div class="highlight-segments" role="group" :aria-label="t('informationHighlight.intensity')">
        <button v-for="item in intensityChoices" :key="item.value" type="button" :disabled="!context.active.value" :aria-pressed="config.informationHighlight.intensity === item.value" :class="{selected: config.informationHighlight.intensity === item.value}" :onClick="item.choose" :data-information-highlight-intensity="item.value">{{ t(`informationHighlight.intensity.${item.value}`) }}</button>
      </div>
    </div>
    <div v-if="showAppearance" class="highlight-field">
      <span>{{ t('informationHighlight.style') }}</span>
      <div class="highlight-styles" role="group" :aria-label="t('informationHighlight.style')" :style="{'--highlight-palette-rgb': INFORMATION_HIGHLIGHT_PALETTES[config.informationHighlight.color].rgb}">
        <button v-for="item in styleChoices" :key="item.value" type="button" :disabled="!context.active.value" :aria-pressed="config.informationHighlight.style === item.value" :class="{selected: config.informationHighlight.style === item.value}" :onClick="item.choose" :data-information-highlight-style="item.value">
          <span class="highlight-style-sample" :class="`sample-${item.value}`" aria-hidden="true"><i v-for="level in rampLevels" :key="level" :style="{'--highlight-sample-opacity': informationHighlightOpacity(item.value, level, config.informationHighlight.intensity)}" /></span>
          <span>{{ t(`informationHighlight.style.${item.value}`) }}</span>
        </button>
      </div>
    </div>
    <CustomHotkeyInput v-if="hotkeyDialog" :model-value="hotkeyDialog" :current-value="config.informationHighlight.hotkey" :validate="hotkeyConflict" :onUpdate:modelValue="closeHotkey" :onConfirm="actions.hotkey" :onCancel="closeHotkey" />
    <ElDialog v-if="enabledConfirmation" :key="enabledConfirmation.sequence" :model-value="true" class="fluentread-information-highlight-enable-dialog" :title="t('informationHighlight.enabled.confirmTitle')" width="min(380px, calc(100vw - 24px))" align-center append-to-body destroy-on-close :show-close="false" :close-on-click-modal="false" :close-on-press-escape="true" :before-close="enabledConfirmationActions.cancel" :onUpdate:modelValue="enabledConfirmationActions.open" :onClose="enabledConfirmationActions.cancel" :onOpenAutoFocus="focusEnabledConfirmCancel" :onOpened="focusEnabledConfirmCancel" data-information-highlight-enabled-dialog data-information-highlight-enabled-confirmation>
      <template #header>
        <div class="highlight-confirm-heading"><h2>{{ t('informationHighlight.enabled.confirmTitle') }}</h2><button type="button" class="highlight-confirm-close" :aria-label="t('common.cancel')" :onClick="enabledConfirmationActions.cancel" data-information-highlight-enabled-close><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg></button></div>
      </template>
      <div class="highlight-confirm-body" data-testid="information-highlight-enabled-confirmation">
        <p>{{ t('informationHighlight.enabled.confirmBody') }}</p>
      </div>
      <template #footer>
        <div class="highlight-confirm-actions"><button ref="enabledConfirmCancel" type="button" class="highlight-confirm-cancel" :onClick="enabledConfirmationActions.cancel" data-information-highlight-enabled-cancel>{{ t('common.cancel') }}</button><button type="button" class="highlight-confirm-primary" :onClick="enabledConfirmationActions.confirm" data-information-highlight-enabled-confirm>{{ t('informationHighlight.enabled.confirmAction') }}</button></div>
      </template>
    </ElDialog>
  </div>
</template>
<script setup lang="ts">
import {computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch} from 'vue'
import {ElDialog, ElMessage, ElSwitch} from 'element-plus'
import type {Config} from '@/src/core/config/model'
import type {InformationHighlightDensity, InformationHighlightColor, InformationHighlightIntensity, InformationHighlightStyle} from '@/src/core/config/informationHighlight'
import {INFORMATION_HIGHLIGHT_COLORS, INFORMATION_HIGHLIGHT_PALETTES, informationHighlightOpacity} from '@/src/features/information-highlight/domain/public'
import {useSettingsActionContext} from '../model/useSettingsActionContext'
import {useUiI18n} from '@/src/ui/i18n'
import {canonicalizeHotkey, resolveConfiguredHotkey} from '@/src/core/hotkey'
import {resolveSectionTranslationHotkey} from '@/src/core/config/sectionTranslation'
import {resolveParagraphCopyHotkey} from '@/src/core/config/paragraphCopy'
import {resolveReservedClickSelectionHotkey} from '@/src/core/config/clickSelection'
import {resolveAreaTranslationHotkey} from '@/src/core/config/areaTranslation'
import {resolveCommandPaletteHotkey} from '@/src/core/config/commandPalette'
import {resolveReservedVideoSubtitleModeHotkey} from '@/src/core/config/videoSubtitleShortcut'
import {resolveWritingHotkey} from '@/src/core/config/writing'
import {findEnabledQuickTranslationHotkeyConflict, inputBoxTranslationTriggerHotkey} from '@/src/core/config/quickTranslation'
const CustomHotkeyInput = defineAsyncComponent(() => import('@/src/ui/components/CustomHotkeyInput.vue'))
const props = withDefaults(defineProps<{config: Config; active?: boolean; compact?: boolean; showDensity?: boolean; showAppearance?: boolean}>(), {active: true, compact: false, showDensity: true, showAppearance: true})
const {t} = useUiI18n()
const context = useSettingsActionContext(() => props.active, () => [props.config, props.config.informationHighlight])
const selectionTranslationDisabled = computed(() => props.config.disableSelectionTranslator === true || props.config.selectionTranslatorMode === 'disabled')
const densities: InformationHighlightDensity[] = ['low', 'medium', 'high']
const colors: readonly InformationHighlightColor[] = INFORMATION_HIGHLIGHT_COLORS
const styles: InformationHighlightStyle[] = ['heatmap', 'background', 'underline']
const intensities: InformationHighlightIntensity[] = ['soft', 'standard', 'strong']
const rampLevels = [0, 2, 3, 5, 7]
const hotkeyDialog = ref(false)
const closeHotkey = () => {hotkeyDialog.value = false}
interface AutoHighlightConfirmation {
  sequence: number
  confirm: () => void
  cancel: () => void
}
const enabledConfirmation = ref<AutoHighlightConfirmation | null>(null)
const confirmingEnabled = computed(() => enabledConfirmation.value !== null)
const enabledConfirmCancel = ref<HTMLButtonElement>()
let enabledConfirmationSequence = 0
const pageDocument = typeof document === 'undefined' ? undefined : document
function cancelEnabledConfirmation() {
  enabledConfirmationSequence++
  enabledConfirmation.value = null
}
function requestEnabledConfirmation(current: () => boolean) {
  if (!current() || pageDocument?.visibilityState === 'hidden' || confirmingEnabled.value || props.config.informationHighlight.enabled) return
  const sequence = ++enabledConfirmationSequence
  enabledConfirmation.value = {
    sequence,
    confirm: () => {
      if (!current() || sequence !== enabledConfirmationSequence || enabledConfirmation.value?.sequence !== sequence) return
      // 消费本次确认后再写入配置；重复点击或旧弹窗回调不能再次开启自动高亮。
      cancelEnabledConfirmation()
      props.config.informationHighlight = {...props.config.informationHighlight, enabled: true}
    },
    cancel: () => {if (sequence === enabledConfirmationSequence) cancelEnabledConfirmation()},
  }
}
const enabledConfirmationActions = computed(() => {
  const pending = enabledConfirmation.value
  return {confirm: () => pending?.confirm(), cancel: () => pending?.cancel(), open: (value: boolean) => {if (!value) pending?.cancel()}}
})
function focusEnabledConfirmCancel() {
  const sequence = enabledConfirmation.value?.sequence
  void nextTick(() => {if (sequence !== undefined && enabledConfirmation.value?.sequence === sequence) enabledConfirmCancel.value?.focus({preventScroll: true})})
}
function visibilityChanged() {if (pageDocument?.visibilityState === 'hidden') cancelEnabledConfirmation()}
watch(context.revision, () => {closeHotkey(); cancelEnabledConfirmation()}, {flush: 'sync'})
onMounted(() => {pageDocument?.addEventListener('visibilitychange', visibilityChanged)})
onUnmounted(() => {cancelEnabledConfirmation(); pageDocument?.removeEventListener('visibilitychange', visibilityChanged)})
/** 已启用快捷键不能抢占其他动作；停用草稿可编辑，重新启用时重读当前占用。 */
function hotkeyConflict(hotkey: string, enabled = props.config.informationHighlight.hotkeyEnabled): string {
  if (!enabled) return ''
  const identity = canonicalizeHotkey(hotkey).toLocaleLowerCase(), config = props.config
  if (!identity) return ''
  const taken = [resolveConfiguredHotkey(config.hotkey, config.customHotkey), resolveConfiguredHotkey(config.floatingBallHotkey, config.customFloatingBallHotkey),
    config.selectionTranslatorMode === 'disabled' || config.disableSelectionTranslator === true ? '' : resolveConfiguredHotkey(config.selectionTranslatorTrigger, config.customSelectionTranslatorHotkey),
    config.sectionTranslationHotkeyEnabled ? resolveSectionTranslationHotkey(config.sectionTranslationHotkey, config.customSectionTranslationHotkey) : '',
    config.paragraphCopyEnabled ? resolveParagraphCopyHotkey(config.paragraphCopyHotkey, config.customParagraphCopyHotkey) : '',
    config.selectionAreaEnabled ? resolveAreaTranslationHotkey(config.selectionAreaHotkey, config.customSelectionAreaHotkey) : '',
    resolveReservedVideoSubtitleModeHotkey(config),
    config.commandPaletteEnabled ? resolveCommandPaletteHotkey(config.commandPaletteHotkey, config.customCommandPaletteHotkey) : '',
    inputBoxTranslationTriggerHotkey(config.inputBoxTranslationTrigger, config.customInputBoxTranslationHotkey), resolveReservedClickSelectionHotkey(config), resolveWritingHotkey(config.writing)]
  return taken.some(item => canonicalizeHotkey(item || '').toLocaleLowerCase() === identity) || findEnabledQuickTranslationHotkeyConflict(config.quickTranslationProfiles ?? [], hotkey)
    ? t('informationHighlight.hotkey.conflict') : ''
}
const actions = computed(() => {
  const current = context.capture()
  return {editHotkey: () => {if (current()) hotkeyDialog.value = true}, hotkey: (value: unknown) => {
    const hotkey = typeof value === 'string' ? canonicalizeHotkey(value) : ''
    if (!current() || hotkeyConflict(hotkey)) return
    props.config.informationHighlight = {...props.config.informationHighlight, hotkey}; closeHotkey()
  }, hotkeyEnabled: (value: unknown) => {
    if (!current()) return
    const conflict = value === true ? hotkeyConflict(props.config.informationHighlight.hotkey, true) : ''
    if (conflict) {ElMessage.warning(conflict); return}
    closeHotkey(); props.config.informationHighlight = {...props.config.informationHighlight, hotkeyEnabled: value === true}
  }, enabled: (value: unknown) => {
    if (!current()) return
    if (value === true) {
      if (!props.config.informationHighlight.enabled) requestEnabledConfirmation(current)
      return
    }
    cancelEnabledConfirmation()
    props.config.informationHighlight = {...props.config.informationHighlight, enabled: false}
  }, clickToTranslate: (value: unknown) => {
    if (!current()) return
    const {clickToTranslate: _previous, ...rest} = props.config.informationHighlight
    props.config.informationHighlight = value === true ? {...rest, clickToTranslate: true} : rest
  }}
})
const densityChoices = computed(() => {const current = context.capture(); return densities.map(value => ({value, choose: () => {
  if (current()) props.config.informationHighlight = {...props.config.informationHighlight, density: value}
}}))})
const colorChoices = computed(() => {const current = context.capture(); return colors.map(value => ({value, rgb: INFORMATION_HIGHLIGHT_PALETTES[value].rgb, shades: rampLevels.map(level => informationHighlightOpacity('heatmap', level, props.config.informationHighlight.intensity)), choose: () => {
  if (current()) props.config.informationHighlight = {...props.config.informationHighlight, color: value}
}}))})
const intensityChoices = computed(() => {const current = context.capture(); return intensities.map(value => ({value, choose: () => {
  if (current()) props.config.informationHighlight = {...props.config.informationHighlight, intensity: value}
}}))})
const styleChoices = computed(() => {const current = context.capture(); return styles.map(value => ({value, choose: () => {
  if (current()) props.config.informationHighlight = {...props.config.informationHighlight, style: value}
}}))})
</script>
<style scoped>
.information-highlight-preferences { display: grid; gap: 22px; min-width: 0; }
.highlight-enable { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-width: 0; padding-bottom: 18px; border-bottom: 1px solid var(--line, #dce3eb); color: var(--ink, #25354b); }
.highlight-hotkey-controls { display: inline-flex; flex: none; align-items: center; gap: 12px; }
.highlight-hotkey { flex: none; min-width: 84px; padding: 8px 14px; border: 1px solid var(--line, #dce3eb); border-radius: 8px; color: var(--ink, #25354b); background: var(--surface-soft, #f6f8fb); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
.highlight-hotkey:hover { border-color: var(--brand, #3680dd); }
.highlight-hotkey:focus-visible { outline: 2px solid var(--brand, #3680dd); outline-offset: 2px; }
.highlight-hotkey:disabled { cursor: default; opacity: .55; }
.highlight-enable-copy { display: grid; gap: 4px; min-width: 0; }
.highlight-enable-copy strong { font-size: 14px; font-weight: 600; }
.highlight-enable-copy small { color: var(--muted, #637184); font-size: 12px; line-height: 1.6; }
.highlight-enable-copy .highlight-inline-hint { color: var(--warning, rgb(180 83 9)); }
.highlight-field { display: grid; gap: 9px; min-width: 0; color: var(--ink, #25354b); font-size: 12px; font-weight: 600; }
.highlight-field small { color: var(--muted, #637184); font-weight: 400; line-height: 1.6; }
.highlight-segments, .highlight-styles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; min-width: 0; }
.highlight-colors { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.highlight-segments button, .highlight-colors button, .highlight-styles button { min-width: 0; border: 1px solid var(--line, #dce3eb); border-radius: 10px; padding: 10px 8px; color: var(--muted, #637184); background: var(--surface, #fff); font: inherit; font-weight: 500; cursor: pointer; overflow-wrap: anywhere; transition: border-color .15s ease, background-color .15s ease; }
.highlight-segments button:hover, .highlight-colors button:hover, .highlight-styles button:hover { border-color: var(--brand, #3680dd); }
.highlight-segments button.selected, .highlight-colors button.selected, .highlight-styles button.selected { border-color: var(--brand, #3680dd); color: var(--brand-strong, #2464b8); background: var(--brand-soft, #edf5ff); }
.highlight-segments button:focus-visible, .highlight-colors button:focus-visible, .highlight-styles button:focus-visible { outline: 2px solid var(--brand, #3680dd); outline-offset: 2px; }
.highlight-segments button:disabled, .highlight-colors button:disabled, .highlight-styles button:disabled { cursor: default; opacity: .55; }
.highlight-colors button { display: grid; gap: 8px; padding: 10px; text-align: left; }
.highlight-color-ramp { display: flex; gap: 2px; overflow: hidden; height: 18px; border-radius: 5px; background: var(--surface, #fff); }
.highlight-color-ramp i { flex: 1; min-width: 0; }
.highlight-color-name { display: flex; align-items: center; justify-content: space-between; gap: 3px; }
.highlight-color-name svg { width: 14px; height: 14px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.highlight-styles button { display: grid; justify-items: center; gap: 9px; }
.highlight-style-sample { display: flex; width: min(100%, 68px); height: 14px; gap: 3px; align-items: center; }
.highlight-style-sample i { flex: 1; height: 10px; min-width: 0; border-radius: 3px; background: rgb(var(--highlight-palette-rgb) / var(--highlight-sample-opacity)); }
.sample-underline i { height: 7px; border-radius: 0; border-bottom: 2px solid rgb(var(--highlight-palette-rgb) / var(--highlight-sample-opacity)); background: transparent; }
.is-compact { gap: 14px; }
:global(.el-overlay .el-dialog.fluentread-information-highlight-enable-dialog) { display: flex; flex-direction: column; max-height: calc(100dvh - 24px); margin: auto; padding: 0; overflow: hidden; border: 1px solid var(--line, #e5e8ef); border-radius: 18px; color: var(--ink, #172033); background: var(--surface, #fff); box-shadow: 0 20px 60px rgba(23, 32, 51, .2); font-family: inherit; --el-dialog-bg-color: var(--surface, #fff); }
:global(.el-overlay .el-dialog.fluentread-information-highlight-enable-dialog .el-dialog__header) { margin: 0; padding: 20px 22px 0; flex: none; }
:global(.el-overlay .el-dialog.fluentread-information-highlight-enable-dialog .el-dialog__body) { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 14px 22px 20px; color: var(--ink, #172033); }
:global(.el-overlay .el-dialog.fluentread-information-highlight-enable-dialog .el-dialog__footer) { padding: 0 22px 20px; flex: none; }
.highlight-confirm-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.highlight-confirm-heading h2 { margin: 0; color: var(--ink); font-size: 17px; font-weight: 600; line-height: 1.45; }
.highlight-confirm-close { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; flex: none; border: 0; border-radius: 8px; color: var(--muted); background: transparent; cursor: pointer; }
.highlight-confirm-close:hover { color: var(--ink); background: var(--surface-soft); }
.highlight-confirm-close svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; }
.highlight-confirm-body p { margin: 0; color: var(--muted, #637184); font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
.highlight-confirm-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.highlight-confirm-actions button { min-height: 36px; padding: 7px 14px; border: 1px solid var(--line, #dce3eb); border-radius: 9px; color: var(--ink, #25354b); background: var(--surface, #fff); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
.highlight-confirm-actions .highlight-confirm-primary { border-color: var(--brand, #3680dd); color: var(--skin-action-text, #fff); background: var(--brand, #3680dd); }
.highlight-confirm-actions .highlight-confirm-primary:hover { border-color: var(--brand-strong, #2464b8); background: var(--brand-strong, #2464b8); }
.highlight-confirm-actions .highlight-confirm-cancel:hover { background: var(--surface-soft, #f6f8fb); }
.highlight-confirm-actions button:focus-visible, .highlight-confirm-close:focus-visible { outline: 2px solid var(--brand, #3680dd); outline-offset: 2px; }
@media (max-width: 480px) { :global(.el-overlay .el-dialog.fluentread-information-highlight-enable-dialog .el-dialog__header) { padding: 16px 16px 0; } :global(.el-overlay .el-dialog.fluentread-information-highlight-enable-dialog .el-dialog__body) { padding: 12px 16px 16px; } :global(.el-overlay .el-dialog.fluentread-information-highlight-enable-dialog .el-dialog__footer) { padding: 0 16px 16px; } }
@media (max-width: 370px) { .highlight-colors { grid-template-columns: repeat(2, minmax(0, 1fr)); } .highlight-styles { gap: 5px; } .highlight-styles button { padding: 9px 4px; } }
@media (prefers-reduced-motion: reduce) { .highlight-segments button, .highlight-colors button, .highlight-styles button { transition: none; } }
</style>
