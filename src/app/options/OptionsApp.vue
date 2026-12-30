<!--
 @file src/app/options/OptionsApp.vue
 文件职责：实现扩展 Options 页的顶层布局，组织设置导航、全局搜索结果和学习中心入口，并把选中分区交给对应 feature UI。
 主要内容：页面名称由 main 辅助技术标签提供，内容直接从统一的紧凑页内导航或表单开始，不再渲染重复页面标题；侧栏展示品牌与多语言宣传语；关于页以随界面语言显示产品名的宽幅品牌介绍、项目链接卡片、开源项目下方的微信交流按钮和独立赞赏区组织内容，联系二维码与赞赏码在当前页弹窗展示；渲染默认展开的分组侧栏、窄屏分类选择和全局搜索，搜索只在同次派生内复用原始查询的小写值和语言入口判断，语言恢复查询优先展示现有软件语言入口并定位选择控件；普通设置连续展示并提供顶部滚动定位导航，统计保留任务视图切换，智能高亮锚点及搜索入口随脚本版能力隐藏，服务目录使用完整工作区，复用 settingsNavigation 的项目解析/过滤逻辑，在 SettingsSections 与 LearningCenter 之间切换并重置内容区滚动，通过当前导航 getter 向迟到学习面板提供可见性，同步 URL hash 的深链接与前进后退导航，URL 目标仅接受当前分区登记的具体设置或可用分类并复用已有滚动定位，兼容模型用量迁入翻译统计后的旧链接；界面根节点注册在卸载时只释放本页面句柄。
 模块边界：组件负责页面壳、导航状态和主题、界面字体根属性同步（Popup 皮肤仅作用于扩展弹窗与设置页内的局部预览容器，不改动 Options 根节点），不定义具体配置字段、不直接写 browser.storage，也不实现词汇仓库；设置表单、收藏与阅读记录业务由各 feature 组件拥有；学习栏目加载失败的重载动作在普通设置页保留栏目参数，页内设置只重载宿主文档。
-->
<template>
  <div class="settings-app" :class="{'has-overlay-close': Boolean(props.onClose)}" @click="dismissSearchOutside">
    <aside class="sidebar">
      <a class="brand" :href="websiteUrl" target="_blank" rel="noopener noreferrer" :aria-label="t('options.aboutWebsite')" :title="t('options.aboutWebsite')">
        <img :src="iconUrl" alt="" />
        <div class="brand-copy">
          <strong data-i18n-ignore>{{ t('common.brand') }}</strong>
          <p class="sidebar-tagline" data-testid="brand-tagline" data-i18n-ignore>{{ t('brand.tagline') }}</p>
        </div>
      </a>

      <label class="search-box">
        <UiIcon name="search" :size="16" />
        <input
          ref="searchInput"
          v-model.trim="query"
          type="search"
          :placeholder="t('options.search')"
          :aria-label="t('options.search')"
          @keydown.esc="query = ''"
          @keydown.down="focusSearchResult"
        />
        <button
          type="button"
          class="search-cmdk-trigger"
          data-testid="options-cmdk-trigger"
          :aria-label="t('uiCraft.optionsPalette.triggerHint')"
          :title="t('uiCraft.optionsPalette.triggerHint')"
          @click.stop.prevent="openCommandPalette"
        >
          <kbd>{{ commandPaletteShortcutLabel }}</kbd>
        </button>
      </label>

      <nav ref="navigationElement" :aria-label="t('options.navLabel')">
        <section v-for="(group, index) in localizedNavigationGroups" :key="group.label" class="nav-group">
          <button type="button" class="nav-group-toggle" :aria-expanded="isGroupOpen(index)" :aria-controls="`settings-nav-group-${index}`" @click="toggleGroup(index)">
            <span>{{ group.label }}</span><span class="nav-chevron" :class="{open: isGroupOpen(index)}" aria-hidden="true">›</span>
          </button>
          <div v-show="isGroupOpen(index)" :id="`settings-nav-group-${index}`" class="nav-group-items">
          <button
            v-for="item in group.items"
            :key="item.id"
            type="button"
            :data-section="item.id"
            :class="{ active: activeSection === item.id }"
            :aria-current="activeSection === item.id ? 'page' : undefined"
            @click="selectSection(item.id)"
          >
            <span class="nav-icon"><SettingsNavigationIcon :section="item.id" /></span>
            <strong>{{ item.label }}</strong>
          </button>
          </div>
        </section>
      </nav>
      <div class="sidebar-footer">
        <button
          type="button"
          class="modified-summary-trigger"
          :class="{'has-changes': modifiedSettingsCount > 0}"
          data-testid="modified-settings-trigger"
          :aria-label="t('settingsUx.modified.buttonAria', {count: modifiedSettingsCount})"
          aria-haspopup="dialog"
          @click="openModifiedSettingsSummary"
        >
          <UiIcon name="sliders" :size="14" />
          <span>{{ t('settingsUx.modified.button') }}</span>
          <span class="modified-summary-badge" data-testid="modified-settings-badge">{{ modifiedSettingsCount }}</span>
        </button>
        <FrThemeToggle
          :mode="themeMode"
          :is-dark="isDarkTheme"
          size="sm"
          data-testid="options-theme-toggle"
          @toggle="updateThemeMode"
        />
      </div>
      <select class="mobile-settings-navigation" :value="activeSection" :aria-label="t('options.navLabel')" @change="selectSection(($event.target as HTMLSelectElement).value)">
        <optgroup v-for="group in localizedNavigationGroups" :key="group.label" :label="group.label">
          <option v-for="item in group.items" :key="item.id" :value="item.id">{{ item.label }}</option>
        </optgroup>
      </select>
    </aside>

    <main class="workspace" :aria-label="activeItem.title">
      <header v-show="((activePanels.length || hasSectionAnchors) && !userscriptUnavailableSection) || props.onClose || props.onOpenInNewTab" class="topbar">
        <nav v-if="activePanels.length && !userscriptUnavailableSection" class="settings-page-tabs settings-subnavigation" :aria-label="t('options.categories')">
        <button v-for="panel in activePanels" :key="panel.id" type="button" :data-settings-category="panel.id" :aria-current="activePanel === panel.id ? 'true' : undefined" @click="selectPanel(panel.id)">{{ t(panel.labelKey) }}</button>
      </nav>
        <SettingsSectionNavigation
          v-else-if="!userscriptUnavailableSection"
          ref="sectionNavigationElement"
          :container="settingsContentElement"
          :section-id="activeSection"
          :panels="sectionPanels"
          @availability-change="hasSectionAnchors = $event"
          @navigate="cancelPendingSearchReveal?.()"
        />
        <div v-if="props.onOpenInNewTab || props.onClose" class="userscript-settings-topbar-actions">
          <button
            v-if="props.onOpenInNewTab"
            type="button"
            class="userscript-settings-newtab"
            data-testid="userscript-open-in-new-tab"
            :aria-label="t('userscript.quickPanel.openInNewTab')"
            :title="t('userscript.quickPanel.openInNewTab')"
            @click="props.onOpenInNewTab()"
          >
            <UiIcon name="external" :size="15" />
            <span>{{ t('userscript.quickPanel.openInNewTab') }}</span>
          </button>
          <button v-if="props.onClose" type="button" class="userscript-settings-close" :aria-label="t('common.close')" :title="t('common.close')" @click="props.onClose()">
            <UiIcon name="close" :size="18" />
          </button>
        </div>
      </header>

      <div v-if="query && filteredResults.length" ref="searchResultsElement" class="search-results" role="listbox" :aria-label="t('options.search')" @keydown="handleSearchResultsKeydown" @keydown.esc.stop.prevent="closeSearchResults">
        <button v-for="result in filteredResults" :key="result.id" type="button" role="option" @click="selectResult(result)">
          <span><strong>{{ result.label }}</strong><small>{{ result.searchDescription }}</small></span>
          <UiIcon name="arrow-right" :size="14" />
        </button>
      </div>
      <div v-else-if="query" class="search-empty">{{ t('options.searchEmpty', {query}) }}</div>

      <section ref="settingsContentElement" class="settings-card" :class="{ 'services-view': activeSection === 'settings-services', 'translation-center-view': activeSection === 'settings-translation-center', 'vocabulary-view': activeSection === 'settings-vocabulary' }" :aria-label="activeItem.heading">
        <KeepAlive>
        <section v-if="userscriptUnavailableSection" :id="activeSection" class="userscript-unavailable" role="status">
          <h2>{{ t('options.userscriptUnavailableTitle') }}</h2>
          <p>{{ t('options.userscriptUnavailableDescription') }}</p>
        </section>
        <section v-else-if="activeSection === 'settings-about'" id="settings-about" class="about-page" :aria-label="t('options.aboutTitle')">
          <header class="about-hero">
            <div class="about-intro">
              <div class="about-identity">
                <img class="about-logo" :src="iconUrl" alt="" />
                <div>
                  <strong>{{ t('common.brand') }}</strong>
                  <span class="about-version">V{{ version }} · {{ t('options.aboutHeroDescription') }}</span>
                </div>
              </div>
              <h2 data-i18n-ignore>{{ t('brand.tagline') }}</h2>
            </div>
          </header>
          <div class="about-grid" :class="{ 'about-grid-single': !sponsorEnabled }">
            <section ref="aboutLinksPanelEl" class="about-panel about-links-panel fr-magic-card" :aria-label="t('options.aboutLearnMore')">
              <h3>{{ t('options.aboutLearnMore') }}</h3>
              <p class="about-panel-description">{{ t('options.aboutLinksDescription') }}</p>
              <div class="about-links">
                <a v-for="link in aboutLinks" :key="link.label" :class="{ 'about-website': link.href === websiteUrl }" :href="link.href" target="_blank" rel="noopener noreferrer">
                  <span class="about-link-icon"><UiIcon :name="link.icon" :size="23" /></span>
                  <span class="about-link-copy"><strong>{{ t(link.label) }}</strong><small>{{ t(link.description) }}</small></span>
                  <UiIcon name="external" :size="16" />
                </a>
                <button
                  v-if="sponsorEnabled"
                  ref="wechatContactTrigger"
                  class="about-wechat-contact"
                  type="button"
                  aria-haspopup="dialog"
                  @click="openQrPreview('contact')"
                >
                  <span class="about-link-icon"><UiIcon name="scan" :size="23" /></span>
                  <span class="about-link-copy"><strong>{{ t('options.aboutWechatContact') }}</strong><small>{{ t('options.aboutWechatContactDescription') }}</small></span>
                  <UiIcon name="arrow-right" :size="16" />
                </button>
              </div>
            </section>
            <article v-if="sponsorEnabled" ref="aboutSupportPanelEl" class="about-panel about-support-panel fr-magic-card">
              <h3>{{ t('popup.donationTitle') }}</h3>
              <p class="about-panel-description">{{ t('options.aboutThanks') }}</p>
              <div class="about-support-options">
                <button
                  ref="approvePreviewTrigger"
                  class="about-support-method about-support-wechat"
                  data-support-method="wechat"
                  type="button"
                  :aria-label="t('options.aboutEnlargeCode')"
                  :title="t('options.aboutEnlargeCode')"
                  @click="openQrPreview('support')"
                >
                  <!-- 绑定表达式让模板编译器保留 public 路径，避免再打包一份带 hash 的同图。 -->
                  <img class="about-support-qr" :src="getSupportImageUrl(approveUrl)" :alt="t('popup.donationCodeAlt')" width="1152" height="1152" />
                  <span>{{ t('popup.donationWechat') }}</span>
                </button>
                <a class="about-support-method about-support-kofi-link" data-support-method="kofi" href="https://ko-fi.com/thinkstu" target="_blank" rel="noopener noreferrer">
                  <span class="about-support-mark" aria-hidden="true"><UiIcon name="star" :size="26" /></span>
                  <span class="about-support-kofi-label">{{ t('popup.donationKofi') }}<UiIcon name="external" :size="15" /></span>
                </a>
              </div>
            </article>
          </div>

        </section>
          <component
            v-else
            :is="activeSection === 'settings-vocabulary' ? LearningCenter : SettingsSections"
            :key="activeSection === 'settings-vocabulary' ? 'learning' : 'settings'"
            v-bind="contentComponentProps"
          />
        </KeepAlive>
      </section>

    </main>
    <el-dialog
      v-if="sponsorEnabled"
      v-model="approvePreviewVisible"
      class="about-qr-dialog"
      :class="qrPreviewKind === 'contact' ? 'about-wechat-contact-dialog' : 'about-approve-dialog'"
      :title="qrPreviewKind === 'contact' ? t('options.aboutWechatContact') : t('popup.donationWechat')"
      width="min(560px, calc(100vw - 32px))"
      align-center
      :close-on-click-modal="true"
      :close-on-press-escape="true"
      destroy-on-close
      @closed="restoreApprovePreviewFocus"
    >
      <img
        class="about-approve-preview"
        :src="qrPreviewUrl"
        :alt="qrPreviewKind === 'contact' ? t('options.aboutWechatContactCodeAlt') : t('popup.donationCodeAlt')"
        :width="qrPreviewKind === 'contact' ? 888 : 1152"
        :height="qrPreviewKind === 'contact' ? 1131 : 1152"
      />
    </el-dialog>
    <ModifiedSettingsSummary
      v-if="modifiedSummaryRequested"
      v-model:visible="modifiedSummaryVisible"
      :config-snapshot="configSnapshot"
      @navigate="navigateFromModifiedSummary"
    />
    <OptionsCommandPalette
      v-model="commandPaletteOpen"
      :items="commandPaletteItems"
      :recent-ids="recentPaletteIds"
      @select="onSelectPaletteItem"
    />
  </div>
</template>

<script lang="ts">
import {ensureAppUiPortsRegistered} from '@/src/app/ui/registerUiPorts'
ensureAppUiPortsRegistered()
</script>

<script setup lang="ts">
import '@/src/ui/styles/magic-craft.css'
import '@/src/features/settings/ui/components/settings-navigation.css'
import FrThemeToggle, {type ThemeToggleMode} from '@/src/ui/components/FrThemeToggle.vue'
import OptionsCommandPalette from '@/src/features/settings/ui/components/OptionsCommandPalette.vue'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import {useMagicSpotlight} from '@/src/ui/motion'
import {
  readRecentPaletteIds,
  recordRecentPaletteId,
  shouldIgnorePaletteShortcut,
  type OptionsPaletteItem,
} from '@/src/features/settings/model/optionsCommandPalette'
import {getSupportImageUrl, getContactImageUrl} from './aboutImages'
import {
  SETTINGS_TABBED_SECTION_IDS,
  settingsPagePanels,
  resolveSettingsPanel,
  filterNavigationWithTokens,
  filterTargetsWithTokens,
  isUiLanguageSearch,
  prepareOptionsSearchQuery,
  settingsSearchTargets,
  navigationGroups,
  navigationItems,
  resolveNavigationItem,
  resolveRequestedSection,
  resolveSettingsSearchTargetDefaultLabel,
} from '@/src/features/settings/model/navigation';
import {scoreSearchFields} from '@/src/features/settings/model/searchScoring';
import {countModifiedSettings, type ModifiedSettingDestination} from '@/src/features/settings/model/modifiedSettings';
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import SettingsNavigationIcon from '@/src/features/settings/ui/SettingsNavigationIcon.vue'
import SettingsSectionNavigation from '@/src/features/settings/ui/components/SettingsSectionNavigation.vue'
import {useUiI18n} from '@/src/ui/i18n'
import {
  config as runtimeConfig,
  configReady,
  requestConfigPatch,
  subscribeConfig,
} from '@/src/services/config/store'
import {applyInterfaceFont, applyInterfaceReducedMotion, applyInterfaceTheme, registerInterfaceAppearanceRoot} from '@/src/ui/interfaceAppearance'
import {browserCapabilities} from '@/src/platform/browser/capabilities'
const SettingsSections = defineAsyncComponent(() => import('@/src/features/settings/ui/SettingsSections.vue'))
const LearningCenter = defineAsyncComponent(() => import('@/src/features/settings/ui/LearningCenter.vue'))
const ModifiedSettingsSummary = defineAsyncComponent(() => import('@/src/features/settings/ui/ModifiedSettingsSummary.vue'))

const props = defineProps<{
  appearanceRoot?: HTMLElement | null
  queryRoot?: ParentNode | null
  settingsHashPrefix?: string
  initialSection?: string
  initialService?: string
  locationRouting?: 'internal'
  onClose?: () => void
  onOpenInNewTab?: () => void
}>()
let disposed = false
const version = process.env.VUE_APP_VERSION
const sponsorEnabled = computed(() => browserCapabilities.browser !== 'safari')
const websiteUrl = 'https://read.thinkstu.com'
const iconUrl = globalThis.__FLUENTREAD_ICON_DATA__ || '/icon/128.png'
const approveUrl = globalThis.__FLUENTREAD_APPROVE_DATA__ || '/misc/approve.jpg'
const approvePreviewVisible = ref(false)
const qrPreviewUrl = ref<string>()
const approvePreviewTrigger = ref<HTMLButtonElement | null>(null)
const wechatContactTrigger = ref<HTMLButtonElement | null>(null)
const qrPreviewKind = ref<'contact' | 'support'>('support')
function openQrPreview(kind: 'contact' | 'support') {
  if (!sponsorEnabled.value) return
  const nextUrl = kind === 'contact' ? getContactImageUrl() : getSupportImageUrl(approveUrl)
  qrPreviewKind.value = kind
  qrPreviewUrl.value = nextUrl
  approvePreviewVisible.value = true
}
function restoreApprovePreviewFocus() {
  if (disposed || activeSection.value !== 'settings-about') return
  const trigger = qrPreviewKind.value === 'contact' ? wechatContactTrigger : approvePreviewTrigger
  trigger.value?.focus({preventScroll: true})
}
const aboutLinks = [
  {href: websiteUrl, icon: 'globe', label: 'options.aboutWebsite', description: 'options.aboutWebsiteDescription'},
  {href: 'https://read.thinkstu.com/guide/getting-started', icon: 'book', label: 'options.aboutDocs', description: 'options.aboutDocsDescription'},
  {href: 'https://github.com/Bistutu/FluentRead', icon: 'card', label: 'options.aboutProject', description: 'options.aboutProjectDescription'},
  {href: 'https://github.com/Bistutu/FluentRead/issues', icon: 'info', label: 'options.aboutFeedback', description: 'options.aboutFeedbackDescription'},
]
const {t, translateLegacy} = useUiI18n()
const query = ref('')
const searchInput = ref<HTMLInputElement>()
const searchResultsElement = ref<HTMLElement>()

function dismissSearchOutside(event: MouseEvent) {
  if (query.value && event.target instanceof Element && !event.target.closest('.search-box, .search-results, .search-empty')) {
    query.value = ''
  }
}

function focusSearchResult(event: KeyboardEvent) {
  const result = searchResultsElement.value?.querySelector('button')
  if (event.isComposing || !result) return
  event.preventDefault()
  result.focus()
}

function handleSearchResultsKeydown(event: KeyboardEvent) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const buttons = Array.from(searchResultsElement.value?.querySelectorAll<HTMLButtonElement>('button') ?? [])
  if (!buttons.length) return
  event.preventDefault()
  const current = buttons.indexOf(event.target as HTMLButtonElement)
  if (event.key === 'Home') {
    buttons[0].focus()
    return
  }
  if (event.key === 'End') {
    buttons[buttons.length - 1].focus()
    return
  }
  if (event.key === 'ArrowUp') {
    if (current <= 0) searchInput.value?.focus()
    else buttons[current - 1].focus()
    return
  }
  buttons[(current + 1) % buttons.length].focus()
}

function closeSearchResults() {
  query.value = ''
  searchInput.value?.focus()
}

function sectionFromHash(hash: string): string {
  if (!props.settingsHashPrefix) return hash.replace(/^#/, '')
  const prefix = `${props.settingsHashPrefix}/`
  return hash.startsWith(prefix) ? hash.slice(prefix.length) : ''
}

function hashForSection(section: string): string {
  return props.settingsHashPrefix ? `${props.settingsHashPrefix}/${section}` : `#${section}`
}

const initialDestination = props.initialSection || sectionFromHash(window.location.hash)
const activeSection = ref(resolveRequestedSection(initialDestination))
const expandedGroups = ref(new Set<number>(navigationGroups.map((_, index) => index)))
function isGroupOpen(index: number): boolean {
  return expandedGroups.value.has(index)
}
function toggleGroup(index: number): void {
  const next = new Set(expandedGroups.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  expandedGroups.value = next
}
const isUserscript = import.meta.env.BROWSER === 'userscript' || browserCapabilities.browser === 'userscript'
const extensionOnlyPanelAvailable = !isUserscript
const contextMenuAvailable = !isUserscript && browserCapabilities.browser !== 'thunderbird'
const userscriptUnavailableSections = new Set([
  'settings-image-translation',
  'settings-area-translation',
  'settings-video',
  'settings-translation-stats',
  'settings-model-usage',
])
const userscriptUnavailablePanels = new Set(['writing', 'context-menu', 'layout'])
const extensionOnlyTargetIds = new Set([
  'information-highlight',
  'edge-ai',
  'edge-ai-hub',
  'scenario-presets',
  'command-palette',
  'personal-corrections',
  'popup-layout',
  'writing-assistant',
  'cloud-sync',
])
const isAvailableSettingsEntry = (entry: {id: string; sectionId?: string}) => (entry.id !== 'edge-ai' || extensionOnlyPanelAvailable)
  && (!extensionOnlyTargetIds.has(entry.id) || extensionOnlyPanelAvailable)
  && (entry.id !== 'context-menu' || contextMenuAvailable)
  && (!isUserscript || (!userscriptUnavailablePanels.has(entry.id) && (!entry.sectionId || !userscriptUnavailableSections.has(entry.sectionId))))
function resolveAvailablePanel(sectionId: string, panelOrTargetId?: string): string {
  const panel = resolveSettingsPanel(sectionId, panelOrTargetId)
  if (panel === 'context-menu' && !contextMenuAvailable) return 'floating-ball'
  if (isUserscript && panel === 'writing') return 'input'
  if (isUserscript && panel === 'layout') return 'translation'
  return panel
}
const selectedPanels = ref<Record<string, string>>({[activeSection.value]: resolveAvailablePanel(initialDestination)})
const sectionPanels = computed(() => (settingsPagePanels[activeSection.value] || [])
  .filter(isAvailableSettingsEntry))
const activePanels = computed(() => SETTINGS_TABBED_SECTION_IDS.has(activeSection.value)
  ? (settingsPagePanels[activeSection.value] || []).filter(isAvailableSettingsEntry)
  : [])
const activePanel = computed(() => resolveAvailablePanel(activeSection.value, selectedPanels.value[activeSection.value]))
function selectPanel(id: string): void {
  selectSection(activeSection.value, id)
}
const userscriptUnavailableSection = computed(() => isUserscript
  && userscriptUnavailableSections.has(activeSection.value))
const navigationElement = ref<HTMLElement | null>(null)
const settingsContentElement = ref<HTMLElement | null>(null)
const hasSectionAnchors = ref(false)
const sectionNavigationElement = ref<{cancelPendingAnchor: () => void; highlightAnchor: (id: string) => void} | null>(null)
const mobileNavigationMedia = window.matchMedia('(max-width: 700px)')
const systemThemeMedia = window.matchMedia('(prefers-color-scheme: dark)')
const systemThemeMatches = ref(Boolean(systemThemeMedia.matches))
function syncInterfaceTheme(theme: string | undefined): void {
  if (disposed) return
  applyInterfaceTheme(theme === 'dark' || ((!theme || theme === 'auto') && systemThemeMedia.matches), props.appearanceRoot)
}
function handleSystemThemeChange(): void {
  systemThemeMatches.value = Boolean(systemThemeMedia.matches)
  syncInterfaceTheme(runtimeConfig.theme)
}
let searchRevealGeneration = 0
let cancelPendingSearchReveal: (() => void) | null = null
let activeHighlightElement: HTMLElement | null = null
let activeHighlightTimer: number | undefined
const SEARCH_TARGET_HIGHLIGHT_DURATION_MS = 1800

function clearSearchTargetHighlight(): void {
  if (activeHighlightTimer !== undefined) {
    window.clearTimeout(activeHighlightTimer)
    activeHighlightTimer = undefined
  }
  if (activeHighlightElement) {
    activeHighlightElement.classList?.remove('fr-search-target-highlight', 'is-reduced-motion')
    activeHighlightElement = null
  }
}

function applySearchTargetHighlight(target: HTMLElement): void {
  clearSearchTargetHighlight()
  const reduceMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) || runtimeConfig.animations === false
  activeHighlightElement = target
  target.classList?.add('fr-search-target-highlight')
  if (reduceMotion) target.classList?.add('is-reduced-motion')
  activeHighlightTimer = window.setTimeout(clearSearchTargetHighlight, SEARCH_TARGET_HIGHLIGHT_DURATION_MS)
}

const configSnapshot = shallowRef<unknown>({...runtimeConfig})
const aboutLinksPanelEl = ref<HTMLElement | null>(null)
const aboutSupportPanelEl = ref<HTMLElement | null>(null)
useMagicSpotlight(aboutLinksPanelEl)
useMagicSpotlight(aboutSupportPanelEl)

const themeMode = computed<ThemeToggleMode>(() => {
  const current = (configSnapshot.value as {theme?: string} | null)?.theme
  if (current === 'dark' || current === 'light') return current
  return 'auto'
})
const isDarkTheme = computed(() =>
  themeMode.value === 'dark' || (themeMode.value === 'auto' && systemThemeMatches.value),
)
async function updateThemeMode(nextMode: ThemeToggleMode): Promise<void> {
  if (disposed) return
  configSnapshot.value = {...((configSnapshot.value as Record<string, unknown> | null) ?? {}), theme: nextMode}
  syncInterfaceTheme(nextMode)
  try {
    const {default: browser} = await import('webextension-polyfill')
    if (typeof browser?.runtime?.sendMessage === 'function') {
      await requestConfigPatch({theme: nextMode}, browser.runtime.sendMessage.bind(browser.runtime))
    }
  } catch {
    // Keep immediate UI appearance update when persistence bridge is unavailable.
  }
}

async function openDocumentTranslator(): Promise<void> {
  if (isUserscript) return
  try {
    const {default: browser} = await import('webextension-polyfill')
    const url = browser.runtime.getURL('document.html')
    if (typeof browser.tabs?.create === 'function') {
      await browser.tabs.create({url})
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } catch {
    // Ignore when extension runtime is unavailable.
  }
}

const commandPaletteOpen = ref(false)
const recentPaletteIds = ref<string[]>(readRecentPaletteIds())
const isApplePlatform = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/iu.test(navigator.platform || navigator.userAgent || '')
const commandPaletteShortcutLabel = isApplePlatform ? '⌘K' : 'Ctrl K'

function openCommandPalette(): void {
  if (disposed) return
  commandPaletteOpen.value = true
}

function handleGlobalPaletteShortcut(event: KeyboardEvent): void {
  if (disposed || shouldIgnorePaletteShortcut(event)) return
  event.preventDefault()
  commandPaletteOpen.value = !commandPaletteOpen.value
}

const modifiedSummaryRequested = ref(false)
const modifiedSummaryVisible = ref(false)
const modifiedSettingsCount = computed(() => countModifiedSettings(configSnapshot.value))

function openModifiedSettingsSummary(): void {
  modifiedSummaryRequested.value = true
  modifiedSummaryVisible.value = true
}

function navigateFromModifiedSummary(destination: ModifiedSettingDestination): void {
  selectSection(destination.sectionId, destination.targetId ?? destination.panelId)
}

const releaseInterfaceAppearanceRoot = props.appearanceRoot ? registerInterfaceAppearanceRoot(props.appearanceRoot) : () => {}

const navigation = navigationItems
function reloadLearningPage(tab: string): void {
  if (props.locationRouting !== 'internal') {
    const url = new URL(window.location.href)
    url.searchParams.set('learningTab', tab)
    window.history.replaceState(window.history.state, '', url)
  }
  window.location.reload()
}
// getter 在旧 KeepAlive VNode 中仍读取当前导航，异步面板迟到挂载时不会使用过期的布尔快照。
function isLearningVisible(): boolean {return activeSection.value === 'settings-vocabulary'}
const contentComponentProps = computed(() => activeSection.value === 'settings-vocabulary'
  ? {onNavigate: selectSection, onReload: reloadLearningPage, isVisible: isLearningVisible, initialTab: new URLSearchParams(window.location.search).get('learningTab') || 'saved'}
  : {
      activeSection: activeSection.value,
      activePanel: activePanels.value.length ? activePanel.value : undefined,
      appearanceRoot: props.appearanceRoot,
      queryRoot: props.queryRoot,
      settingsHashPrefix: props.settingsHashPrefix,
      initialService: props.initialService,
      onNavigateSection: selectSection,
    })
const localizedNavigationGroups = computed(() => navigationGroups.map((group) => ({
  ...group,
  label: translateLegacy(group.label),
  items: group.items
    .filter((item) => !isUserscript || !userscriptUnavailableSections.has(item.id))
    .map((item) => {
      const label = isUserscript && item.id === 'settings-writing'
        ? t('userscript.options.navInput')
        : isUserscript && item.id === 'settings-interactions'
          ? t('userscript.options.navFloatingBall')
          : translateLegacy(item.label)
      return {
        ...item,
        label,
        description: translateLegacy(item.description),
        heading: translateLegacy(item.heading).replace('FluentRead', t('common.brand')),
        summary: translateLegacy(item.summary),
        kicker: translateLegacy(item.kicker),
        title: translateLegacy(item.title),
        detail: translateLegacy(item.detail),
        searchDescription: item.id === 'settings-interface'
          ? `${translateLegacy(item.searchDescription)} ${t('settings.interface.font.label')} Inter Noto Sans SC Roboto Source Sans 3 IBM Plex Sans Manrope Nunito Sans LXGW WenKai Noto Serif SC`
          : translateLegacy(item.searchDescription),
      }
    }),
})).filter((group) => group.items.length > 0))
const localizedNavigationItems = computed(() => localizedNavigationGroups.value.flatMap((group) => group.items))
const localizedSearchTargets = computed(() => settingsSearchTargets.filter(isAvailableSettingsEntry).map((target) => ({
  ...target,
  label: target.id === 'information-highlight'
    ? t('informationHighlight.title')
    : target.labelKey
      ? t(target.labelKey)
      : translateLegacy(target.label),
  description: translateLegacy(target.description),
  searchTerms: `${resolveSettingsSearchTargetDefaultLabel(target)} ${target.searchTerms}`,
})))
const activeItem = computed(() => localizedNavigationItems.value.find((item) => item.id === resolveNavigationItem(activeSection.value).id)
  || localizedNavigationItems.value[0])

const commandPaletteItems = computed<OptionsPaletteItem[]>(() => {
  const quickActions: OptionsPaletteItem[] = [
    {
      id: 'action:toggle-theme',
      group: 'quick-actions',
      actionId: 'toggle-theme',
      label: t('uiCraft.optionsPalette.actionToggleTheme'),
      description: isDarkTheme.value ? t('uiCraft.theme.switchToLight') : t('uiCraft.theme.switchToDark'),
      keywords: 'theme dark light appearance 主题 深色 浅色 外观',
    },
    {
      id: 'action:modified-settings',
      group: 'quick-actions',
      actionId: 'modified-settings',
      label: t('uiCraft.optionsPalette.actionModifiedSettings'),
      description: t('settingsUx.modified.button'),
      badge: String(modifiedSettingsCount.value),
      keywords: 'modified changed reset diff 已修改 重置',
    },
  ]
  if (!isUserscript) {
    quickActions.push({
      id: 'action:open-document',
      group: 'quick-actions',
      actionId: 'open-document',
      label: t('uiCraft.optionsPalette.actionOpenDocument'),
      keywords: 'document pdf epub translate 文档 翻译',
    })
  }
  const navLabelById = new Map<string, string>(localizedNavigationItems.value.map(item => [item.id, item.label]))
  const settingItems: OptionsPaletteItem[] = []
  const seen = new Set<string>()
  const pushUnique = (item: OptionsPaletteItem) => {
    const dest = `${item.sectionId ?? ''}:${item.targetId ?? ''}:${item.panelId ?? ''}`
    if (seen.has(dest)) return
    seen.add(dest)
    settingItems.push(item)
  }
  for (const item of localizedNavigationItems.value) {
    pushUnique({
      id: `section:${item.id}`,
      group: 'settings',
      sectionId: item.id,
      label: item.label,
      description: item.description,
      keywords: item.searchDescription,
    })
  }
  for (const [sectionId, panels] of Object.entries(settingsPagePanels)) {
    if (isUserscript && userscriptUnavailableSections.has(sectionId)) continue
    for (const panel of panels) {
      if (!isAvailableSettingsEntry(panel)) continue
      pushUnique({
        id: `panel:${sectionId}/${panel.id}`,
        group: 'settings',
        sectionId,
        panelId: panel.id,
        label: t(panel.labelKey),
        description: navLabelById.get(sectionId) ?? '',
        keywords: panel.searchTerms,
      })
    }
  }
  for (const target of localizedSearchTargets.value) {
    pushUnique({
      id: `target:${target.id}`,
      group: 'settings',
      sectionId: target.sectionId,
      panelId: target.panelId,
      targetId: target.targetId,
      label: target.label,
      description: target.description,
      keywords: target.searchTerms,
    })
  }
  return [...quickActions, ...settingItems]
})

function onSelectPaletteItem(item: OptionsPaletteItem): void {
  if (disposed) return
  recentPaletteIds.value = recordRecentPaletteId(item.id)
  if (item.actionId === 'toggle-theme') {
    void updateThemeMode(isDarkTheme.value ? 'light' : 'dark')
    return
  }
  if (item.actionId === 'modified-settings') {
    openModifiedSettingsSummary()
    return
  }
  if (item.actionId === 'open-document') {
    void openDocumentTranslator()
    return
  }
  if (item.sectionId) {
    selectSection(item.sectionId, item.targetId || item.panelId)
  }
}
const unsubscribeInterfaceConfig = subscribeConfig((nextConfig) => {
  if (disposed) return
  configSnapshot.value = {...nextConfig}
  syncInterfaceTheme(nextConfig.theme)
  applyInterfaceFont(nextConfig.interfaceFont, props.appearanceRoot)
  applyInterfaceReducedMotion(nextConfig.animations === false, props.appearanceRoot)
})

void configReady
  .then(() => {
    if (disposed) return
    configSnapshot.value = {...runtimeConfig}
    syncInterfaceTheme(runtimeConfig.theme)
    applyInterfaceFont(runtimeConfig.interfaceFont, props.appearanceRoot)
    applyInterfaceReducedMotion(runtimeConfig.animations === false, props.appearanceRoot)
  })
  .catch(() => {
    if (disposed) return
    syncInterfaceTheme('auto')
    applyInterfaceFont('system', props.appearanceRoot)
    applyInterfaceReducedMotion(false, props.appearanceRoot)
  })

type SearchResult = {id: string; sectionId: string; targetId?: string; panelId?: string; label: string; searchDescription: string}
const filteredResults = computed<SearchResult[]>(() => {
  const searchQuery = query.value
  if (!searchQuery) return []
  const {tokens, languageSearch} = prepareOptionsSearchQuery(searchQuery)
  if (tokens.length === 0) return []
  const navLabelById = new Map<string, string>(localizedNavigationItems.value.map(item => [item.id, item.label]))
  const matchedPanels: Array<{result: SearchResult; score: number; index: number}> = []
  let panelIndex = 0
  for (const [sectionId, panels] of Object.entries(settingsPagePanels)) {
    if (isUserscript && userscriptUnavailableSections.has(sectionId)) continue
    for (const panel of panels) {
      panelIndex += 1
      if (!isAvailableSettingsEntry(panel)) continue
      const label = t(panel.labelKey)
      const score = scoreSearchFields(tokens, [
        {text: label, weight: 42},
        {text: panel.searchTerms, weight: 30},
      ])
      if (score > 0) {
        matchedPanels.push({
          result: {id: `${sectionId}/${panel.id}`, sectionId, panelId: panel.id, label, searchDescription: navLabelById.get(sectionId) ?? ''},
          score,
          index: panelIndex,
        })
      }
    }
  }
  matchedPanels.sort((left, right) => right.score - left.score || left.index - right.index)
  const rawResults: SearchResult[] = [
    ...matchedPanels.map(entry => entry.result),
    ...filterTargetsWithTokens(tokens, localizedSearchTargets.value).map(target => ({
      id: target.id,
      sectionId: target.sectionId,
      targetId: target.targetId,
      panelId: target.panelId,
      label: target.label,
      searchDescription: target.description,
    })),
    ...filterNavigationWithTokens(tokens, languageSearch, localizedNavigationItems.value).map(item => ({
      id: item.id,
      sectionId: item.id,
      label: item.id === 'settings-general' && languageSearch
        ? `${t('language.selectorLabel')} / Language`
        : item.label,
      searchDescription: item.id === 'settings-general' && languageSearch
        ? t('language.settingsDescription')
        : item.description,
    })),
  ]
  if (languageSearch) {
    const languageIndex = rawResults.findIndex(result => result.id === 'settings-general')
    if (languageIndex > 0) rawResults.unshift(...rawResults.splice(languageIndex, 1))
  }
  const seenDestinations = new Set<string>()
  const results: SearchResult[] = []
  for (const result of rawResults) {
    const destination = `${result.sectionId}:${result.targetId ?? ''}:${result.panelId ?? ''}`
    if (seenDestinations.has(destination)) continue
    seenDestinations.add(destination)
    results.push(result)
  }
  return results
})

function selectSection(requestedId: string, panelOrTargetId?: string) {
  if (disposed) return
  const id = resolveRequestedSection(requestedId)
  if (requestedId === 'settings-model-usage') panelOrTargetId = 'usage'
  if (requestedId === 'settings-area-translation') panelOrTargetId = 'area'
  if (!navigation.some((item) => item.id === id)) return
  sectionNavigationElement.value?.cancelPendingAnchor()
  searchRevealGeneration += 1
  cancelPendingSearchReveal?.()
  clearSearchTargetHighlight()
  selectedPanels.value[id] = resolveAvailablePanel(panelOrTargetId ? id : requestedId, panelOrTargetId)
  expandedGroups.value = new Set([...expandedGroups.value, navigationGroups.findIndex(group => group.items.some(item => item.id === id))])
  activeSection.value = id
  query.value = ''
  if (props.locationRouting !== 'internal') {
    const nextHash = hashForSection(id === 'settings-translation-stats' && selectedPanels.value[id] === 'usage' ? 'settings-model-usage' : id)
    if (window.location.hash !== nextHash) {
      history.replaceState(null, '', nextHash)
    }
  }
  // 分区 DOM 更新后归零真正的内容滚动区，避免切换菜单仍停留在上个长表单的底部。
  const generation = searchRevealGeneration
  void nextTick(() => {
    if (!disposed && generation === searchRevealGeneration) settingsContentElement.value?.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  })
  if (panelOrTargetId && !SETTINGS_TABBED_SECTION_IDS.has(id)) {
    void revealSettingsTarget({id, sectionId: id, targetId: settingsPagePanels[id]?.some(panel => panel.id === panelOrTargetId) ? undefined : panelOrTargetId, panelId: selectedPanels.value[id], label: '', searchDescription: ''})
  }
}

// 同页定位保留懒加载：目标挂载后滚动，用户开始操作即停止定位。
async function revealSettingsTarget(result: SearchResult) {
  if (result.targetId || result.panelId) {
    const generation = searchRevealGeneration
    await nextTick()
    if (disposed || generation !== searchRevealGeneration) return
    const content = settingsContentElement.value
    if (!content) return
    let timeoutId: number | undefined
    let highlightedOnce = false
    const stop = () => {
      observer.disconnect()
      sizeObserver.disconnect()
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
      for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
        content.removeEventListener(event, stop, true)
      }
      if (cancelPendingSearchReveal === stop) cancelPendingSearchReveal = null
    }
    const revealTarget = () => {
      if (disposed || generation !== searchRevealGeneration || query.value || activeSection.value !== result.sectionId) {
        stop()
        return
      }
      const selector = result.targetId ? `#${result.targetId}` : `[data-settings-panel="${result.panelId}"]`
      // 连续表单可能由多个同级 section 组成，目标不一定是首个 section 的后代。
      let target = Array.from(content.querySelectorAll<HTMLElement>(selector)).find(element => element.getClientRects().length)
      if (!target && result.targetId && result.panelId) {
        target = Array.from(content.querySelectorAll<HTMLElement>(`[data-settings-panel="${result.panelId}"]`)).find(element => element.getClientRects().length)
      }
      if (!target?.getClientRects().length) return
      if (target.tagName === 'DETAILS' && !target.hasAttribute('open')) target.setAttribute('open', '')
      const targetRect = target.getBoundingClientRect()
      const contentTop = content.getBoundingClientRect().top
      const centerOffset = result.targetId && !target.matches('.settings-section, .settings-page-panel') && targetRect.height < content.clientHeight
        ? (content.clientHeight - targetRect.height) / 2
        : 0
      content.scrollTo({
        top: Math.max(0, content.scrollTop + targetRect.top - contentTop - centerOffset),
        behavior: 'instant',
      })
      if (result.panelId) sectionNavigationElement.value?.highlightAnchor(result.panelId)
      if (!highlightedOnce) {
        highlightedOnce = true
        applySearchTargetHighlight(target)
        const focusTarget = target.querySelector<HTMLElement>('[role="switch"]')
          ?? target.querySelector<HTMLElement>('input:not([type="hidden"]):not(:disabled), select:not(:disabled), button:not(:disabled), textarea:not(:disabled), summary')
        focusTarget?.focus({preventScroll: true})
      }
    }
    const observer = new MutationObserver(revealTarget)
    const sizeObserver = new ResizeObserver(revealTarget)
    observer.observe(content, {subtree: true, childList: true, attributes: true, attributeFilter: ['style']})
    sizeObserver.observe(content.firstElementChild ?? content)
    for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      content.addEventListener(event, stop, {capture: true, passive: true})
    }
    cancelPendingSearchReveal = stop
    timeoutId = window.setTimeout(stop, 3000)
    revealTarget()
  }
}

async function selectResult(result: SearchResult) {
  const revealLanguage = result.id === 'settings-general' && isUiLanguageSearch(query.value)
  selectSection(result.sectionId, result.targetId || result.panelId)
  const generation = searchRevealGeneration
  if (revealLanguage) {
    await nextTick()
    if (disposed || generation !== searchRevealGeneration) return
    const control = (props.queryRoot || document).querySelector<HTMLElement>('[data-testid="ui-language-select"] input')
    control?.scrollIntoView({block: 'center'})
    control?.focus()
  }
}

async function revealActiveNavigation() {
  const section = activeSection.value
  await nextTick()
  if (disposed || section !== activeSection.value) return
  navigationElement.value
    ?.querySelector<HTMLElement>(`button[data-section="${activeSection.value}"]`)
    ?.scrollIntoView({
      block: 'nearest',
      inline: mobileNavigationMedia.matches ? 'center' : 'nearest',
    })
}

watch(activeSection, () => {
  approvePreviewVisible.value = false
  void revealActiveNavigation()
})

function handleMobileNavigationChange() {
  void revealActiveNavigation()
}

function syncSectionFromHash() {
  const requested = sectionFromHash(window.location.hash)
  const section = resolveRequestedSection(requested)
  const targetId = new URLSearchParams(window.location.search).get('target')
  // 优先具体设置，再接受当前分区已登记且可用的分类；URL 永远不能成为任意 CSS 或跨分区目标。
  const target = localizedSearchTargets.value.find(item => item.sectionId === section && item.targetId === targetId)
  const panel = settingsPagePanels[section]?.find(item => item.id === targetId && isAvailableSettingsEntry(item))
  selectSection(requested, target?.targetId ?? panel?.id)
}

onMounted(() => {
  if (props.locationRouting !== 'internal') {
    syncSectionFromHash()
    window.addEventListener('hashchange', syncSectionFromHash)
  }
  window.addEventListener('keydown', handleGlobalPaletteShortcut)
  mobileNavigationMedia.addEventListener('change', handleMobileNavigationChange)
  systemThemeMedia.addEventListener('change', handleSystemThemeChange)
  void revealActiveNavigation()
})

onBeforeUnmount(() => {
  disposed = true
  searchRevealGeneration += 1
  releaseInterfaceAppearanceRoot()
  cancelPendingSearchReveal?.()
  clearSearchTargetHighlight()
  unsubscribeInterfaceConfig()
  window.removeEventListener('hashchange', syncSectionFromHash)
  window.removeEventListener('keydown', handleGlobalPaletteShortcut)
  mobileNavigationMedia.removeEventListener('change', handleMobileNavigationChange)
  systemThemeMedia.removeEventListener('change', handleSystemThemeChange)
})
</script>
