<!--
 * @file src/features/settings/ui/TranslationLoadingStyleSettings.vue
 * 文件职责：用一个样式选择器控制界面动画，让用户在“界面风格”页面选择每日随机、每次随机、23 种具象预设或末尾“无”关闭动态效果。
 * 主要内容：用单层标题和说明引出动态随机模式、23 种运行时预览及独立静态选项，原生单选控件支持关闭后直接选择任意样式恢复动画；通过 IntersectionObserver、KeepAlive 与页面可见性在离屏时原地暂停所有预览动画并停止随机轮播，避免滑动设置页时产生额外合成开销。
 * 模块边界：本组件只修改父级传入的 Config 字段，不持久化配置、不创建网页内加载指示器，也不决定运行时动画调度策略。
-->
<template>
  <SettingsGroup
    :title="t('settings.advanced.translationLoadingStyle')"
    :description="t('settings.interface.animationLoading.description')"
  >
    <div class="loading-style-settings">
      <div
        ref="pickerElement"
        class="loading-style-picker"
        role="radiogroup"
        :aria-label="t('settings.advanced.translationLoadingStyleAria')"
      >
        <label
          v-for="option in translationLoadingStyleChoices"
          :key="option.value"
          class="loading-style-option"
          :class="{
            selected: selectedStyle === option.value,
            'is-none': option.value === 'none',
            'is-random': isRandomTranslationLoadingStyle(option.value),
          }"
          :data-loading-style-choice="option.value"
        >
          <input
            v-model="selectedStyle"
            class="loading-style-radio"
            type="radio"
            name="translation-loading-style"
            :value="option.value"
            :aria-label="t('settings.advanced.translationLoadingStyleOptionAria', {
              label: t(option.labelKey),
              description: t(option.descriptionKey),
            })"
          >

          <span
            class="loading-style-preview"
            aria-hidden="true"
          >
            <i class="loading-style-preview-line" />
            <TranslationLoadingPreview
              v-if="option.value === 'daily-random'"
              :loading-style="dailyPreviewStyle"
              :animated="props.config.animations"
              :paused="previewsPaused"
              data-random-preview="daily-random"
            />
            <TranslationLoadingPreview
              v-else-if="option.value === 'each-random'"
              :loading-style="eachPreviewStyle"
              :animated="props.config.animations"
              :paused="previewsPaused"
              data-random-preview="each-random"
            />
            <TranslationLoadingPreview
              v-else-if="option.value !== 'none'"
              :loading-style="option.value"
              :animated="props.config.animations"
              :paused="previewsPaused"
            />
          </span>

          <span class="loading-style-copy">
            <strong>
              <span>{{ t(option.labelKey) }}</span>
              <span v-if="option.value === 'daily-random'" class="loading-style-mode-badge">{{ t('settings.advanced.translationLoadingStyle.dailyRandom.todayBadge', { style: t(dailyPreviewOption.labelKey) }) }}</span>
              <span v-else-if="option.value === 'each-random'" class="loading-style-mode-badge">{{ t('settings.advanced.translationLoadingStyle.eachRandom.badge') }}</span>
              <span v-else-if="option.value === 'none'" class="loading-style-static-badge">{{ t('settings.advanced.translationLoadingStyle.none.badge') }}</span>
            </strong>
            <small v-if="option.value === 'daily-random' || option.value === 'each-random' || option.value === 'none'">{{ t(option.descriptionKey) }}</small>
          </span>

          <span class="loading-style-check" aria-hidden="true"><i /></span>
        </label>
      </div>
    </div>
  </SettingsGroup>
</template>

<script lang="ts" setup>
import type { Config } from '@/src/core/config/model'
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue'
import {
  applyTranslationLoadingStyleChoice,
  getTranslationLoadingStyleChoice,
  isRandomTranslationLoadingStyle,
  pickDailyTranslationLoadingStyle,
  pickRandomTranslationLoadingStyle,
  translationLoadingStyleChoices,
  translationLoadingStyleOptions,
  type ConcreteTranslationLoadingStyle,
} from '@/src/core/config/translationLoadingStyle'
import TranslationLoadingPreview from '@/src/ui/components/TranslationLoadingPreview.vue'
import { useUiI18n } from '@/src/ui/i18n'
import SettingsGroup from './components/SettingsGroup.vue'

const EACH_RANDOM_PREVIEW_INTERVAL_MS = 1800

const props = defineProps<{
  config: Config
}>()
const { t } = useUiI18n()
const pickerElement = shallowRef<HTMLElement | null>(null)
const inViewport = ref(typeof IntersectionObserver !== 'function')
const viewActive = ref(true)
const pageHidden = ref(typeof document !== 'undefined' && document.visibilityState === 'hidden')
const previewsPaused = computed(() => !inViewport.value || !viewActive.value || pageHidden.value)

const dailyPreviewStyle = ref<ConcreteTranslationLoadingStyle>(pickDailyTranslationLoadingStyle())
const dailyPreviewOption = computed(() => (
  translationLoadingStyleOptions.find(option => option.value === dailyPreviewStyle.value)
  ?? translationLoadingStyleOptions[0]
))
const eachPreviewStyle = ref<ConcreteTranslationLoadingStyle>(pickRandomTranslationLoadingStyle())

let visibilityObserver: IntersectionObserver | null = null
let eachPreviewTimer: ReturnType<typeof setInterval> | null = null

function stopEachPreviewTimer(): void {
  if (eachPreviewTimer !== null) {
    clearInterval(eachPreviewTimer)
    eachPreviewTimer = null
  }
}

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches === true
  } catch {
    return false
  }
}

function syncEachPreviewTimer(): void {
  stopEachPreviewTimer()
  if (!props.config.animations || previewsPaused.value || prefersReducedMotion()) return
  eachPreviewTimer = setInterval(() => {
    eachPreviewStyle.value = pickRandomTranslationLoadingStyle(Math.random, eachPreviewStyle.value)
  }, EACH_RANDOM_PREVIEW_INTERVAL_MS)
}

function handleVisibilityChange(): void {
  pageHidden.value = typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

watch(() => [props.config.animations, previewsPaused.value] as const, syncEachPreviewTimer, { immediate: true })

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }
  if (typeof IntersectionObserver === 'function' && pickerElement.value) {
    visibilityObserver = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1]
        if (latest) inViewport.value = latest.isIntersecting
      },
      { rootMargin: '80px 0px', threshold: 0 },
    )
    visibilityObserver.observe(pickerElement.value)
  }
})

onActivated(() => {
  viewActive.value = true
  dailyPreviewStyle.value = pickDailyTranslationLoadingStyle()
})

onDeactivated(() => {
  viewActive.value = false
  stopEachPreviewTimer()
})

onBeforeUnmount(() => {
  viewActive.value = false
  stopEachPreviewTimer()
  visibilityObserver?.disconnect()
  visibilityObserver = null
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
})

const selectedStyle = computed({
  get: () => getTranslationLoadingStyleChoice(props.config),
  set: value => applyTranslationLoadingStyleChoice(props.config, value),
})
</script>

<style scoped>
.loading-style-settings {
  padding: 16px 20px;
}

.loading-style-picker {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 156px), 1fr));
  width: 100%;
  gap: 8px;
}

.loading-style-option {
  position: relative;
  display: grid;
  grid-template-rows: 44px auto;
  gap: 8px;
  min-width: 0;
  min-height: 112px;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 12px;
  color: var(--ink);
  background: var(--surface);
  cursor: pointer;
  contain: layout style paint;
  transition: border-color 150ms ease, background-color 150ms ease;
}

.loading-style-option:hover {
  border-color: rgba(239, 71, 118, .38);
  background: var(--surface-soft);
}

.loading-style-option.selected {
  border-color: var(--brand);
  background: var(--brand-soft);
  box-shadow: 0 0 0 2px rgba(239, 71, 118, .08);
}

.loading-style-option.is-random:not(.selected) {
  border-color: color-mix(in srgb, var(--brand) 28%, var(--line));
}

.loading-style-option.is-none:not(.selected) {
  border-style: dashed;
  border-color: var(--muted);
}

.loading-style-mode-badge {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 1px 5px;
  border-radius: 4px;
  color: var(--brand-strong);
  background: var(--brand-soft);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.35;
}

.loading-style-static-badge {
  margin-left: 6px;
  padding: 1px 5px;
  border-radius: 4px;
  color: var(--muted);
  background: var(--surface-soft);
  font-size: 11px;
  font-weight: 400;
}

.loading-style-radio {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  border: 0;
  white-space: nowrap;
}

.loading-style-radio:focus-visible ~ .loading-style-preview {
  outline: 2px solid rgba(239, 71, 118, .34);
  outline-offset: 2px;
}

.loading-style-preview {
  position: relative;
  display: flex;
  width: 100%;
  height: 44px;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-soft);
  contain: layout style paint;
}

.loading-style-preview-line {
  display: block;
  width: 30px;
  height: 3px;
  margin-right: 1px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--muted);
  opacity: .34;
}

.loading-style-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 3px;
  padding-right: 15px;
}

.loading-style-copy strong {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  line-height: 1.35;
}

.loading-style-copy small {
  color: var(--muted);
  font-size: 11px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.loading-style-check {
  position: absolute;
  right: 9px;
  bottom: 10px;
  display: grid;
  width: 13px;
  height: 13px;
  place-items: center;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface);
}

.loading-style-option.selected .loading-style-check {
  border-color: var(--brand);
  background: var(--brand);
}

.loading-style-check > i {
  width: 4px;
  height: 4px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-on-brand);
  opacity: 0;
}

.loading-style-option.selected .loading-style-check > i {
  opacity: 1;
}

@media (max-width: 700px) {
  .loading-style-settings {
    padding: 11px 12px;
  }
}

@media (max-width: 480px) {
  .loading-style-picker {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 340px) {
  .loading-style-picker {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .loading-style-option {
    transition: none;
  }
}

:root[data-reduced-motion="true"] .loading-style-option {
  transition: none;
}
</style>
