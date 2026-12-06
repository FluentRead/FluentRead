<!--
@file src/features/settings/ui/InformationHighlightSettings.vue
文件职责：以可按需展开的设置卡组织智能高亮的开关、阅读预览与持久偏好。
主要内容：标题旁保留纯本地跨段 TF-IDF 原理说明气泡及开启状态摘要，未启用自动高亮与快捷键时默认折叠以保持页面简洁；展开后并排展示实时阅读预览与阅读偏好控件。
模块边界：组件不分析网页正文或触发网络请求；开关与偏好写入由共享控件处理。
-->
<template>
  <SettingsDisclosure
    id="information-highlight-settings"
    class="information-highlight-disclosure"
    :title="t('informationHighlight.title')"
    :description="t('informationHighlight.description')"
    :status="statusLabel"
    :default-open="initiallyActive"
  >
    <div class="information-highlight-header-bar">
      <FieldHelp :content="t('informationHighlight.principle.help')" :label="t('informationHighlight.principle')" data-information-highlight-principle />
      <span class="information-highlight-principle-label">{{ t('informationHighlight.principle') }}</span>
    </div>
    <div class="information-highlight-workspace">
      <div class="information-highlight-example"><InformationHighlightPreview :preferences="config.informationHighlight" /></div>
      <InformationHighlightPreferences :config="config" :active="active" />
    </div>
  </SettingsDisclosure>
</template>
<script setup lang="ts">
import {computed} from 'vue'
import type {Config} from '@/src/core/config/model'
import {useUiI18n} from '@/src/ui/i18n'
import SettingsDisclosure from './components/SettingsDisclosure.vue'
import FieldHelp from './components/FieldHelp.vue'
import InformationHighlightPreferences from './InformationHighlightPreferences.vue'
import InformationHighlightPreview from './InformationHighlightPreview.vue'
const props = withDefaults(defineProps<{config: Config; active?: boolean}>(), {active: true})
const {t} = useUiI18n()
const initiallyActive = Boolean(props.config.informationHighlight.enabled || props.config.informationHighlight.hotkeyEnabled)
const statusLabel = computed(() => {
  const {enabled, hotkeyEnabled, hotkey} = props.config.informationHighlight
  const activeHotkey = hotkeyEnabled && hotkey ? hotkey : ''
  if (enabled) return activeHotkey ? `${t('informationHighlight.status.autoOn')} · ${activeHotkey}` : t('informationHighlight.status.autoOn')
  if (activeHotkey) return activeHotkey
  return t('common.none')
})
</script>
<style scoped>
.information-highlight-header-bar { display: flex; align-items: center; gap: 4px; padding: 12px 20px 0; color: var(--muted); font-size: 12px; }
.information-highlight-principle-label { color: var(--muted); font-size: 12px; }
.information-highlight-workspace { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; padding: 16px 20px 20px; align-items: start; }
.information-highlight-example { min-width: 0; }
@media (max-width: 850px) { .information-highlight-workspace { grid-template-columns: minmax(0, 1fr); gap: 20px; padding: 14px 16px 16px; } .information-highlight-header-bar { padding: 10px 16px 0; } }
@media (max-width: 480px) { .information-highlight-workspace { padding: 12px; } .information-highlight-header-bar { padding: 10px 12px 0; } }
</style>
