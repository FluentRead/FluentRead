<!--
@file src/features/settings/ui/components/TranslationFontAlignmentDemo.vue
文件职责：在“译文字体对齐原文”设置旁提供可悬停、聚焦或点击唤出的动态效果演示图标与浮层卡片，直观对比衬线、等宽与手写体的对齐前后差异。
主要内容：渲染带排版星芒图标的触发按钮与自适应浮层，打开时自动循环播放“未对齐（默认黑体）→ 已对齐（宋体/等宽/楷体）”的过渡动画，并支持用户随时点击风格标签或“对齐前/对齐后”手动切换对比；遵循减弱动画偏好，关闭、失活或卸载时彻底清理所有定时器与文档监听。
模块边界：纯展示型教学浮层，不读写配置、不发起翻译、不修改宿主网页；示例文案仅用于字体可视化演示并标记 data-i18n-ignore，界面标签统一走模块化 i18n。
-->
<template>
  <span
    ref="root"
    class="font-align-demo"
    :class="{ 'is-open': open }"
    @mouseenter="onHostEnter"
    @mouseleave="onHostLeave"
    @keydown.esc.stop="close(true)"
  >
    <button
      ref="trigger"
      type="button"
      class="font-align-demo-trigger"
      data-testid="translation-font-alignment-demo-trigger"
      :aria-label="t('settings.translationStyle.matchSourceFontDemoTrigger')"
      :title="t('settings.translationStyle.matchSourceFontDemoTrigger')"
      :aria-expanded="open"
      aria-controls="translation-font-alignment-demo-popover"
      @click="togglePinned"
      @focus="onTriggerFocus"
    >
      <svg class="font-align-demo-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 19 9.5 6 15 19" />
        <path d="M6.2 14.5h6.6" />
        <path class="font-align-demo-sparkle" d="M18.5 3.5v4M16.5 5.5h4M19.5 11.5v2.5M18.25 12.75h2.5" />
      </svg>
    </button>

    <div
      v-if="open"
      id="translation-font-alignment-demo-popover"
      class="font-align-demo-popover"
      role="region"
      :aria-label="t('settings.translationStyle.matchSourceFontDemoTitle')"
      data-testid="translation-font-alignment-demo-popover"
      :data-demo-scene="activeScene.id"
      :data-demo-aligned="String(aligned)"
    >
      <header class="font-align-demo-header">
        <strong>{{ t('settings.translationStyle.matchSourceFontDemoTitle') }}</strong>
        <div class="font-align-demo-tabs" role="tablist" :aria-label="t('settings.translationStyle.matchSourceFontDemoTitle')">
          <button
            v-for="(scene, index) in DEMO_SCENES"
            :key="scene.id"
            type="button"
            role="tab"
            class="font-align-demo-tab"
            :class="{ active: index === activeIndex }"
            :aria-selected="index === activeIndex"
            :data-demo-tab="scene.id"
            @click="selectScene(index)"
          >
            {{ t(scene.tabKey) }}
          </button>
        </div>
      </header>

      <div class="font-align-demo-stage" data-i18n-ignore>
        <div class="font-align-demo-line font-align-demo-source-line">
          <div class="font-align-demo-line-meta">
            <span>{{ t('settings.translationStyle.matchSourceFontDemoSourceLabel') }}</span>
            <code class="font-align-demo-tag">{{ activeScene.sourceTag }}</code>
          </div>
          <p class="font-align-demo-sample" :style="{ fontFamily: activeScene.sourceFont }">
            {{ activeScene.source }}
          </p>
        </div>

        <div class="font-align-demo-bridge" :class="{ 'is-aligned': aligned }">
          <span class="font-align-demo-arrow" aria-hidden="true">↓</span>
          <span class="font-align-demo-status" data-testid="translation-font-alignment-demo-status">
            {{ aligned ? t(activeScene.matchedKey) : t('settings.translationStyle.matchSourceFontDemoUnmatched') }}
          </span>
        </div>

        <div
          :key="`${activeScene.id}-${aligned}`"
          class="font-align-demo-line font-align-demo-target-line"
          :class="{ 'is-aligned': aligned }"
        >
          <p
            class="font-align-demo-sample font-align-demo-translation"
            data-testid="translation-font-alignment-demo-translation"
            :lang="language"
            :style="{ fontFamily: aligned ? alignedFontFamily : UNALIGNED_FONT }"
          >
            {{ t(activeScene.sampleKey) }}
          </p>
        </div>
      </div>

      <footer class="font-align-demo-footer">
        <div class="font-align-demo-compare">
          <button
            type="button"
            class="font-align-demo-phase"
            :class="{ active: !aligned }"
            :aria-pressed="!aligned"
            data-demo-phase="before"
            @click="selectAligned(false)"
          >
            {{ t('settings.translationStyle.matchSourceFontDemoBefore') }}
          </button>
          <button
            type="button"
            class="font-align-demo-phase"
            :class="{ active: aligned }"
            :aria-pressed="aligned"
            data-demo-phase="after"
            @click="selectAligned(true)"
          >
            {{ t('settings.translationStyle.matchSourceFontDemoAfter') }}
          </button>
        </div>
        <small>{{ t('settings.translationStyle.matchSourceFontDemoCaption') }}</small>
      </footer>
    </div>
  </span>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, onDeactivated, ref} from 'vue'
import {resolveTranslationFontFamily} from '@/src/core/translation/font'
import {useUiI18n} from '@/src/ui/i18n'

interface FontAlignmentDemoScene {
  readonly id: 'serif' | 'mono' | 'cursive'
  readonly tabKey: string
  readonly matchedKey: string
  readonly sampleKey: string
  readonly sourceTag: string
  readonly source: string
  readonly sourceFont: string
}

const UNALIGNED_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'

const DEMO_SCENES: readonly FontAlignmentDemoScene[] = [
  {
    id: 'serif',
    tabKey: 'settings.translationStyle.matchSourceFontDemoStyleSerif',
    matchedKey: 'settings.translationStyle.matchSourceFontDemoMatchedSerif',
    sampleKey: 'settings.translationStyle.matchSourceFontDemoSampleSerif',
    sourceTag: 'Georgia',
    source: 'The history of wheat and Ashnan.',
    sourceFont: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
  },
  {
    id: 'mono',
    tabKey: 'settings.translationStyle.matchSourceFontDemoStyleMono',
    matchedKey: 'settings.translationStyle.matchSourceFontDemoMatchedMono',
    sampleKey: 'settings.translationStyle.matchSourceFontDemoSampleMono',
    sourceTag: 'Menlo',
    source: "const voice = 'monospace';",
    sourceFont: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  },
  {
    id: 'cursive',
    tabKey: 'settings.translationStyle.matchSourceFontDemoStyleCursive',
    matchedKey: 'settings.translationStyle.matchSourceFontDemoMatchedCursive',
    sampleKey: 'settings.translationStyle.matchSourceFontDemoSampleCursive',
    sourceTag: 'Cursive',
    source: 'Margin notes written by hand.',
    sourceFont: '"Bradley Hand", "Caveat", "Segoe Print", cursive',
  },
]

const OPEN_DELAY_MS = 120
const CLOSE_DELAY_MS = 240
const BEFORE_DURATION_MS = 1150
const AFTER_DURATION_MS = 2200

const {t, language} = useUiI18n()
const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const open = ref(false)
const pinned = ref(false)
const manualPaused = ref(false)
const activeIndex = ref(0)
const aligned = ref(false)

const activeScene = computed(() => DEMO_SCENES[activeIndex.value]!)
const alignedFontFamily = computed(() => resolveTranslationFontFamily(
  activeScene.value.source,
  language.value,
  activeScene.value.sourceFont,
  {matchSourceFont: true},
) ?? activeScene.value.sourceFont)

let hoverTimer: ReturnType<typeof setTimeout> | null = null
let stepTimer: ReturnType<typeof setTimeout> | null = null
let suppressFocusOpen = false

function clearHoverTimer(): void {
  if (hoverTimer !== null) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
}

function clearStepTimer(): void {
  if (stepTimer !== null) {
    clearTimeout(stepTimer)
    stepTimer = null
  }
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function handleDocumentPointerDown(event: Event): void {
  const target = event.target as Node | null
  if (target && root.value?.contains(target)) return
  close(false)
}

function scheduleNextStep(): void {
  clearStepTimer()
  if (manualPaused.value || prefersReducedMotion()) return
  const delay = aligned.value ? AFTER_DURATION_MS : BEFORE_DURATION_MS
  stepTimer = setTimeout(() => {
    if (aligned.value) {
      activeIndex.value = (activeIndex.value + 1) % DEMO_SCENES.length
      aligned.value = false
    } else {
      aligned.value = true
    }
    scheduleNextStep()
  }, delay)
}

function openPopover(): void {
  clearHoverTimer()
  if (open.value) return
  activeIndex.value = 0
  manualPaused.value = false
  aligned.value = prefersReducedMotion()
  open.value = true
  document.addEventListener('pointerdown', handleDocumentPointerDown, true)
  scheduleNextStep()
}

function close(restoreFocus: boolean): void {
  clearHoverTimer()
  clearStepTimer()
  if (open.value) document.removeEventListener('pointerdown', handleDocumentPointerDown, true)
  open.value = false
  pinned.value = false
  if (restoreFocus) {
    suppressFocusOpen = true
    trigger.value?.focus({preventScroll: true})
    suppressFocusOpen = false
  }
}

function onHostEnter(): void {
  clearHoverTimer()
  if (open.value) return
  hoverTimer = setTimeout(() => {
    hoverTimer = null
    openPopover()
  }, OPEN_DELAY_MS)
}

function onHostLeave(): void {
  clearHoverTimer()
  if (pinned.value || !open.value) return
  hoverTimer = setTimeout(() => {
    hoverTimer = null
    close(false)
  }, CLOSE_DELAY_MS)
}

function onTriggerFocus(): void {
  if (suppressFocusOpen) return
  openPopover()
}

function togglePinned(): void {
  if (open.value && pinned.value) {
    close(false)
    return
  }
  pinned.value = true
  openPopover()
}

function selectScene(index: number): void {
  activeIndex.value = index
  aligned.value = true
  manualPaused.value = true
  clearStepTimer()
}

function selectAligned(value: boolean): void {
  aligned.value = value
  manualPaused.value = true
  clearStepTimer()
}

onDeactivated(() => close(false))
onBeforeUnmount(() => close(false))
</script>

<style scoped>
.font-align-demo {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.font-align-demo-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid color-mix(in srgb, var(--brand) 24%, var(--line));
  border-radius: var(--fr-radius-full, 9999px);
  color: var(--brand-strong);
  background: color-mix(in srgb, var(--brand) 8%, var(--surface));
  cursor: pointer;
  transition: transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.font-align-demo-trigger:hover,
.font-align-demo.is-open .font-align-demo-trigger {
  border-color: var(--brand);
  background: var(--brand-soft);
}

.font-align-demo-trigger:active {
  transform: scale(0.96);
}

.font-align-demo-trigger:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

.font-align-demo-sparkle {
  transform-origin: 18px 8px;
  transition: transform 220ms ease;
}

.font-align-demo-trigger:hover .font-align-demo-sparkle,
.font-align-demo.is-open .font-align-demo-sparkle {
  animation: font-demo-sparkle 1.4s ease-in-out infinite;
}

.font-align-demo-popover {
  position: absolute;
  bottom: calc(100% + 10px);
  left: -12px;
  z-index: 30;
  box-sizing: border-box;
  width: min(344px, calc(100vw - 48px));
  display: grid;
  gap: 10px;
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--brand) 22%, var(--line));
  border-radius: 13px;
  color: var(--ink);
  background: var(--surface);
  box-shadow: 0 18px 36px -14px rgba(15, 23, 42, .28), 0 4px 12px -4px rgba(15, 23, 42, .12);
  animation: font-demo-pop-in var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.font-align-demo-popover::after {
  content: "";
  position: absolute;
  top: 100%;
  left: 18px;
  width: 10px;
  height: 10px;
  border-right: 1px solid color-mix(in srgb, var(--brand) 22%, var(--line));
  border-bottom: 1px solid color-mix(in srgb, var(--brand) 22%, var(--line));
  background: var(--surface);
  transform: translateY(-5px) rotate(45deg);
}

.font-align-demo-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
}

.font-align-demo-header strong {
  font-size: var(--fr-text-sm, 12px);
  font-weight: 700;
  color: var(--ink);
}

.font-align-demo-tabs {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface-soft);
}

.font-align-demo-tab {
  min-height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.font-align-demo-tab.active {
  color: var(--brand-strong);
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(15, 23, 42, .08);
}

.font-align-demo-stage {
  display: grid;
  gap: 7px;
  padding: 10px 11px;
  border: 1px solid var(--line);
  border-radius: 10px;
  color: #1f2328;
  background: #faf8f3;
}

.font-align-demo-line {
  display: grid;
  gap: 3px;
}

.font-align-demo-line-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: #64748b;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
}

.font-align-demo-tag {
  padding: 1px 6px;
  border-radius: 5px;
  color: #475569;
  background: rgba(15, 23, 42, .06);
  font-family: var(--fr-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: var(--fr-text-xs, 11px);
}

.font-align-demo-sample {
  margin: 0;
  font-size: 14px;
  font-weight: 400;
  line-height: 1.5;
  color: #1e293b;
}

.font-align-demo-bridge {
  display: flex;
  align-items: center;
  gap: 6px;
}

.font-align-demo-arrow {
  display: inline-grid;
  width: 18px;
  height: 18px;
  place-items: center;
  border-radius: var(--fr-radius-full, 9999px);
  color: #64748b;
  background: rgba(15, 23, 42, .07);
  font-size: 11px;
  font-weight: 700;
  transition: background-color 220ms ease, color 220ms ease, transform 220ms ease;
}

.font-align-demo-bridge.is-aligned .font-align-demo-arrow {
  color: var(--fr-on-brand);
  background: var(--brand);
  transform: translateY(1px);
}

.font-align-demo-status {
  padding: 2px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  color: #475569;
  background: rgba(15, 23, 42, .07);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 700;
  transition: background-color var(--fr-duration-normal, 220ms) var(--fr-ease-out, ease), color var(--fr-duration-normal, 220ms) var(--fr-ease-out, ease);
}

.font-align-demo-bridge.is-aligned .font-align-demo-status {
  color: var(--brand-strong);
  background: color-mix(in srgb, var(--brand) 14%, var(--fr-on-brand));
}

.font-align-demo-target-line {
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: rgba(255, 255, 255, .72);
  animation: font-demo-morph var(--fr-duration-normal, 220ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.font-align-demo-target-line.is-aligned {
  border-color: color-mix(in srgb, var(--brand) 28%, transparent);
  background: var(--fr-on-brand);
  box-shadow: 0 3px 12px -6px color-mix(in srgb, var(--brand) 42%, transparent);
}

.font-align-demo-footer {
  display: grid;
  gap: 6px;
}

.font-align-demo-compare {
  display: inline-flex;
  justify-self: start;
  gap: 4px;
}

.font-align-demo-phase {
  min-height: 22px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-full, 9999px);
  color: var(--muted);
  background: var(--surface-soft);
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease), background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.font-align-demo-phase.active {
  border-color: var(--brand);
  color: var(--brand-strong);
  background: var(--brand-soft);
}

.font-align-demo-footer small {
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.45;
}

@keyframes font-demo-pop-in {
  from { opacity: 0; transform: translateY(6px) scale(.97); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

@keyframes font-demo-morph {
  from { opacity: .55; transform: translateY(2px); }
  to { opacity: 1; transform: translateY(0); }
}

@keyframes font-demo-sparkle {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.16); opacity: .72; }
}

@media (any-pointer: coarse) {
  .font-align-demo-trigger { min-width: 36px; min-height: 36px; }
  .font-align-demo-tab,
  .font-align-demo-phase { min-height: 34px; }
}

@media (forced-colors: active) {
  .font-align-demo-trigger,
  .font-align-demo-tab.active,
  .font-align-demo-phase.active { border-color: Highlight; }
}

@media (prefers-reduced-motion: reduce) {
  .font-align-demo-trigger,
  .font-align-demo-popover,
  .font-align-demo-target-line,
  .font-align-demo-sparkle,
  .font-align-demo-arrow,
  .font-align-demo-status,
  .font-align-demo-tab,
  .font-align-demo-phase {
    animation: none !important;
    transition: none !important;
  }
}

:global(:root[data-reduced-motion="true"]) .font-align-demo-trigger,
:global(:root[data-reduced-motion="true"]) .font-align-demo-popover,
:global(:root[data-reduced-motion="true"]) .font-align-demo-target-line,
:global(:root[data-reduced-motion="true"]) .font-align-demo-sparkle,
:global(:root[data-reduced-motion="true"]) .font-align-demo-arrow,
:global(:root[data-reduced-motion="true"]) .font-align-demo-status,
:global(:root[data-reduced-motion="true"]) .font-align-demo-tab,
:global(:root[data-reduced-motion="true"]) .font-align-demo-phase {
  animation: none !important;
  transition: none !important;
}
</style>
