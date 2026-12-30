<!--
 * @file src/features/settings/ui/LearningCenter.vue
 * 文件职责：作为学习中心的统一顶层壳层，组织收藏与复习、阅读材料、阅读记录与学习笔记四个栏目，并提供紧凑的本机存储说明与备份快捷入口。
 * 主要内容：在单一紧凑顶栏中提供带图标、标签与悬停说明的键盘可导航栏目切换（脚本版自动隐藏不支持的材料栏），右侧集中收纳本机存储护盾提示与备份恢复快捷图标按钮，移除各栏目重复描述与底部冗余折叠区；四个业务面板统一通过 defineAsyncComponent 按需加载，保留实时可见性 getter 透传、外层 KeepAlive 兼容、延迟加载态与重载错误恢复。
 * 模块边界：只组合 vocabulary、reading-assistant 与 learning-memory 的公开 UI 面板及共享图标原语；各子栏目独立拥有数据读写与生命周期，页面重载与全局导航由外层 Options 壳层处理。
 -->
<template>
  <div id="settings-vocabulary" class="fr-learning-center">
    <header class="fr-learning-center-header">
      <div
        ref="tabListElement"
        class="fr-learning-tabs"
        :class="{'has-tab-indicator': tabIndicatorVisible}"
        role="radiogroup"
        :aria-label="lc['shell.navLabel']"
      >
        <span
          class="fr-learning-tab-indicator"
          :class="{'is-visible': tabIndicatorVisible}"
          :style="tabIndicatorStyle"
          aria-hidden="true"
        />
        <component
          :is="tooltipComponent"
          v-for="(tab, index) in tabs"
          :key="tab.value"
          :content="tab.tooltip"
          :disabled="activeTab === tab.value"
          :persistent="false"
          :show-after="320"
          :teleported="tooltipTeleported"
          placement="top"
          popper-class="fr-learning-tab-tooltip"
        >
          <span class="fr-learning-tab-host">
            <button
              type="button"
              role="radio"
              class="fr-learning-tab"
              :class="{active: activeTab === tab.value}"
              :data-option-index="index"
              :data-learning-tab="tab.value"
              :aria-checked="activeTab === tab.value"
              :tabindex="activeTab === tab.value ? 0 : -1"
              :title="useFloatingTooltip ? undefined : tab.tooltip"
              @click="selectTab(tab.value)"
              @keydown="handleTabKeydown($event, index)"
            >
              <UiIcon :name="tab.icon" :size="15" />
              <span>{{ tab.label }}</span>
            </button>
          </span>
        </component>
      </div>
      <div class="fr-learning-utilities">
        <IconActionButton
          icon="shield"
          :label="lc['shell.localStorageLabel']"
          :tooltip="lc['shell.localStorageTip']"
          placement="bottom-end"
          data-learning-utility="storage"
        />
        <IconActionButton
          icon="download"
          :label="lc['shell.backupLabel']"
          :tooltip="lc['shell.backupTip']"
          placement="bottom-end"
          data-learning-utility="backup"
          @click="emit('navigate', 'settings-data')"
        />
      </div>
    </header>

    <div class="fr-learning-center-body">
      <VocabularyBook v-if="activeTab === 'saved'" :is-visible="isPanelVisible" @navigate="emit('navigate', $event)" />
      <MaterialWorkspace v-else-if="materialWorkspaceAvailable && activeTab === 'materials'" :is-visible="isPanelVisible" @open-tab="activeTab = $event" />
      <HarnessReadingHistory v-else-if="activeTab === 'history'" :is-visible="isPanelVisible" />
      <LearningMemoryManager v-else :enabled="memoryEnabled" :is-visible="isPanelVisible" @navigate="emit('navigate', $event)" />
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed, defineAsyncComponent, h, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type CSSProperties, type FunctionalComponent} from 'vue'
import {ElTooltip} from 'element-plus'
import * as vocabularyUi from '@/src/features/vocabulary/ui/public'
import {useUiI18n} from '@/src/ui/i18n'
import {getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import IconActionButton from '@/src/ui/components/IconActionButton.vue'
import {config, configReady, subscribeConfig} from '@/src/services/config/store'
import {browserCapabilities} from '@/src/platform/browser/capabilities'

const emit = defineEmits<{navigate: [section: string]; reload: [tab: string]}>()
const {language, t} = useUiI18n()
const lc = computed(() => getLearningCenterMessages(language.value))
const props = defineProps<{initialTab?: string; isVisible?: () => boolean}>()

const PassThrough: FunctionalComponent = (_props, {slots}) => slots.default?.()
const useFloatingTooltip = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
const tooltipComponent = useFloatingTooltip ? ElTooltip : PassThrough
const tabListElement = ref<HTMLElement | null>(null)
const tooltipTeleported = ref(false)
const keptAliveVisible = ref(true)
const viewActive = computed(() => (props.isVisible?.() ?? true) && keptAliveVisible.value)
function isPanelVisible(): boolean {return viewActive.value}

let pendingTabFocus: number | null = null
function cancelPendingTabFocus(): void {
  if (pendingTabFocus === null) return
  cancelAnimationFrame(pendingTabFocus)
  pendingTabFocus = null
}

onActivated(() => {keptAliveVisible.value = true})
onDeactivated(() => {keptAliveVisible.value = false; cancelPendingTabFocus()})

const materialWorkspaceAvailable = browserCapabilities.browser !== 'userscript'
function resolveTab(tab?: string): string | undefined {
  if (tab === 'materials' && !materialWorkspaceAvailable) return 'saved'
  return tab && ['saved', 'materials', 'history', 'memory'].includes(tab) ? tab : undefined
}
const activeTab = ref(resolveTab(props.initialTab) ?? 'saved')
const tabIndicatorX = ref(0)
const tabIndicatorWidth = ref(0)
const tabIndicatorVisible = computed(() => tabIndicatorWidth.value > 0)
const tabIndicatorStyle = computed<CSSProperties>(() => ({
  transform: `translate3d(${tabIndicatorX.value}px, 0, 0) scaleX(${tabIndicatorWidth.value / 100})`,
}))

function updateTabIndicator(): void {
  const list = tabListElement.value
  const activeButton = list?.querySelector<HTMLElement>(`button[data-learning-tab="${activeTab.value}"]`) ?? null
  if (!list || !activeButton || activeButton.offsetWidth <= 0) {
    tabIndicatorWidth.value = 0
    return
  }
  const host = activeButton.parentElement
  tabIndicatorX.value = host && host !== list ? host.offsetLeft + activeButton.offsetLeft : activeButton.offsetLeft
  tabIndicatorWidth.value = activeButton.offsetWidth
}

watch(() => props.initialTab, tab => {
  const nextTab = resolveTab(tab)
  if (nextTab) activeTab.value = nextTab
})

const PanelLoading = () => h('p', {class: 'fr-learning-load', role: 'status'}, t('common.loading'))
const PanelLoadError = () => h('div', {class: 'fr-learning-load', role: 'alert'}, [
  h('p', t('learning.panelLoadError')),
  h('button', {type: 'button', onClick: () => emit('reload', activeTab.value)}, t('learning.reloadPage')),
])

const VocabularyBook = vocabularyUi.VocabularyBook
const MaterialWorkspace = defineAsyncComponent({
  loader: async () => 'loadMaterialWorkspace' in vocabularyUi && typeof vocabularyUi.loadMaterialWorkspace === 'function'
    ? await vocabularyUi.loadMaterialWorkspace()
    : await vocabularyUi.MaterialWorkspace,
  loadingComponent: PanelLoading,
  errorComponent: PanelLoadError,
})
const HarnessReadingHistory = defineAsyncComponent({
  loader: () => import('@/src/features/reading-assistant/ui/public').then(module => module.HarnessReadingHistory),
  loadingComponent: PanelLoading,
  errorComponent: PanelLoadError,
})
const LearningMemoryManager = defineAsyncComponent({
  loader: () => import('./LearningMemoryManager.vue'),
  loadingComponent: PanelLoading,
  errorComponent: PanelLoadError,
})

const memoryEnabled = ref(config.harness.memoryEnabled)
let mounted = true
const unsubscribe = subscribeConfig(nextConfig => {memoryEnabled.value = nextConfig.harness.memoryEnabled})
void configReady.then(() => {if (mounted) memoryEnabled.value = config.harness.memoryEnabled}).catch(() => undefined)

onMounted(() => {
  const root = tabListElement.value!.getRootNode() as {host?: unknown}
  tooltipTeleported.value = useFloatingTooltip && !root.host
  void nextTick(updateTabIndicator)
})
onBeforeUnmount(() => {
  mounted = false
  cancelPendingTabFocus()
  unsubscribe()
})

const tabs = computed(() => [
  {value: 'saved', icon: 'book', label: lc.value['tabs.saved'], tooltip: lc.value['tabs.savedTip']},
  ...(materialWorkspaceAvailable ? [{value: 'materials', icon: 'card', label: lc.value['tabs.materials'], tooltip: lc.value['tabs.materialsTip']}] : []),
  {value: 'history', icon: 'history', label: lc.value['tabs.history'], tooltip: lc.value['tabs.historyTip']},
  {value: 'memory', icon: 'pen', label: lc.value['tabs.memory'], tooltip: lc.value['tabs.memoryTip']},
])

watch([activeTab, tabs], () => {
  void nextTick(updateTabIndicator)
})

function selectTab(value: string): void {
  cancelPendingTabFocus()
  activeTab.value = value
}

function handleTabKeydown(event: KeyboardEvent, currentIndex: number): void {
  const count = tabs.value.length
  let nextIndex: number
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % count
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + count) % count
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = count - 1
  else return
  event.preventDefault()
  cancelPendingTabFocus()
  const nextValue = tabs.value[nextIndex].value
  const list = tabListElement.value!
  const origin = event.currentTarget
  pendingTabFocus = requestAnimationFrame(() => {
    pendingTabFocus = null
    const root = list.getRootNode() as Document | ShadowRoot
    if (list.isConnected && root.activeElement === origin && activeTab.value === nextValue) {
      list.querySelector<HTMLButtonElement>(`button[data-option-index="${nextIndex}"]`)!.focus()
    }
  })
  activeTab.value = nextValue
}
</script>

<style scoped>
.fr-learning-center {
  width: min(100%, 1080px);
  margin-inline: auto;
  color: var(--ink);
}

.fr-learning-center-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3, 12px);
  margin-bottom: var(--fr-space-4, 16px);
  border-bottom: 1px solid var(--line);
}

.fr-learning-tabs {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--fr-space-5, 20px);
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.fr-learning-tab-indicator {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 100px;
  height: 2px;
  border-radius: var(--fr-radius-full, 9999px);
  background-color: var(--fr-color-brand, var(--brand));
  pointer-events: none;
  opacity: 0;
  transform-origin: left center;
  transform: translate3d(0, 0, 0) scaleX(0);
  transition:
    transform var(--fr-duration-normal, 220ms) var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)),
    opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease);
}

.fr-learning-tab-indicator.is-visible {
  opacity: 1;
}

.fr-learning-tabs::-webkit-scrollbar {
  display: none;
}

.fr-learning-tab-host {
  display: inline-flex;
  flex: none;
}

.fr-learning-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: none;
  min-height: 42px;
  padding: 8px 2px 10px;
  border: 0;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition:
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-learning-tab:hover {
  color: var(--ink);
}

.fr-learning-tab.active {
  color: var(--brand-strong);
  border-bottom-color: var(--brand);
  font-weight: 500;
}

.fr-learning-tabs.has-tab-indicator .fr-learning-tab.active {
  border-bottom-color: transparent;
}

.fr-learning-tab:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: -2px;
  border-radius: var(--fr-radius-xs, 6px);
}

.fr-learning-utilities {
  display: flex;
  align-items: center;
  flex: none;
  gap: var(--fr-space-1, 4px);
  padding-bottom: 4px;
}

.fr-learning-center-body {
  min-width: 0;
}

.fr-learning-center :deep(.fr-learning-load) {
  padding: var(--fr-space-4, 16px);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.7;
}

.fr-learning-center :deep(.fr-learning-load p) {
  margin: 0;
}

.fr-learning-center :deep(.fr-learning-load button) {
  margin-top: var(--fr-space-3, 12px);
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--brand-strong);
  font: inherit;
  cursor: pointer;
}

.fr-learning-center :deep(.fr-learning-load button:focus-visible) {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

@media (max-width: 600px) {
  .fr-learning-center-header {
    gap: var(--fr-space-2, 8px);
  }

  .fr-learning-tabs {
    flex: 1 1 auto;
    gap: var(--fr-space-3, 12px);
  }

  .fr-learning-tab {
    font-size: var(--fr-text-sm, 12px);
    gap: 4px;
  }

  .fr-learning-tab > :deep(svg) {
    display: none;
  }

  .fr-learning-utilities {
    gap: 2px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-learning-tab,
  .fr-learning-tab-indicator {
    transition: none;
  }
}

:root[data-reduced-motion="true"] .fr-learning-tab,
:root[data-reduced-motion="true"] .fr-learning-tab-indicator {
  transition: none;
}
</style>
