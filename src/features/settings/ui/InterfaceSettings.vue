<!--
 * @file src/features/settings/ui/InterfaceSettings.vue
 * 文件职责：组织译文样式、Popup 专属皮肤展台（含固定皮肤、每日随机、每次随机切换）、动画加载效果、菜单栏布局与界面字体及逐句高亮、完整句学习外观分组，其中网页译文样式排在第一位，完整句学习外观紧随菜单栏布局。
 * 主要内容：Popup 皮肤面板采用双栏 Studio 展台：左侧粘性 1:1 实时 Popup 舞台（支持浅/深/跟随预览切换、随机模式状态徽标与悬停即时预演且零配置污染），右侧提供皮肤切换方式分段单选（固定皮肤/每日随机/每次随机与随机预览换款）、系列筛选与纯 CSS 微缩弹窗卡片网格（支持滚动期抑制悬停抖动、按明暗极性缓存卡片样式对象、键盘二维方向导航与 Home/End、一键恢复默认），并确保皮肤仅作用于 Popup 与局部 `.popup-skin-scope` 预览容器而不影响设置页本体；菜单栏布局与字体下载、重试、确认清除均保留完整生命周期保护。
 * 侧边栏：在菜单栏布局中为支持原生侧边栏的 Chromium 宿主提供显示范围选择。
 * 模块边界：本组件只负责界面配置的展示与双向绑定，不直接读写浏览器存储、不负责全局主题切换，也不关闭翻译功能本身；译文样式细节由 TranslationStyleSettings 负责。
-->
<template>
  <SettingsPanel name="translation" :active="props.activePanel">
    <TranslationStyleSettings :config="props.config" />
  </SettingsPanel>

  <SettingsPanel name="skin" :active="props.activePanel">
    <SettingsGroup
      class="popup-skin-studio-group"
      :title="translateLegacy('界面与弹窗')"
      :description="t('settings.interface.skinStudio.description')"
    >
      <template v-if="props.config.interfaceSkin !== 'default' || normalizedSkinMode !== 'fixed'" #heading-extra>
        <button
          type="button"
          class="popup-skin-reset-btn"
          data-skin-reset
          @click="selectInterfaceSkin('default')"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.2 6.2A5.2 5.2 0 1 1 4.2 11.4M3 3v3.5h3.5" />
          </svg>
          <span>{{ t('settings.interface.skinStudio.resetDefault') }}</span>
        </button>
      </template>

      <div class="popup-skin-studio">
        <InterfaceSkinPreview
          :skin="activePreviewSkin"
          :preview-label="`${translateLegacy('弹窗风格')}: ${translateLegacy(activePreviewSkin.label)}`"
          :theme-mode="previewThemeMode"
          :app-dark="appDark"
          :previewing="isHoverPreviewing"
          :status-label="stageStatusLabel"
          @update:theme-mode="previewThemeMode = $event"
        />

        <div ref="skinGalleryElement" class="skin-gallery" @pointerleave="clearGalleryHover">
          <div class="skin-mode-panel">
            <div class="skin-mode-row">
              <span id="skin-mode-label" class="skin-mode-label">{{ t('settings.interface.skinRandom.modeLabel') }}</span>
              <div
                class="skin-mode-segmented"
                role="radiogroup"
                aria-labelledby="skin-mode-label"
                @keydown="handleSkinModeKeydown"
              >
                <button
                  v-for="mode in skinModeOptions"
                  :key="mode.value"
                  type="button"
                  class="skin-mode-btn"
                  role="radio"
                  :data-skin-mode="mode.value"
                  :aria-checked="normalizedSkinMode === mode.value"
                  :tabindex="normalizedSkinMode === mode.value ? 0 : -1"
                  @click="selectInterfaceSkinMode(mode.value)"
                >
                  {{ t(mode.labelKey) }}
                </button>
              </div>
            </div>
            <div v-if="normalizedSkinMode === 'random-daily'" class="skin-mode-hint" data-skin-mode-hint="random-daily">
              <span>{{ t('settings.interface.skinRandom.dailyHint', {skin: translateLegacy(selectedSkinOption.label)}) }}</span>
            </div>
            <div v-else-if="normalizedSkinMode === 'random-each'" class="skin-mode-hint" data-skin-mode-hint="random-each">
              <span>{{ t('settings.interface.skinRandom.eachHint') }}</span>
              <button
                type="button"
                class="skin-reroll-btn"
                data-skin-reroll
                @click="rerollEachPreviewSkin"
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M13 3.5v3.5H9.5M3 12.5V9h3.5" />
                  <path d="M3.6 6.8A4.8 4.8 0 0 1 11.7 4.7L13 6M12.4 9.2A4.8 4.8 0 0 1 4.3 11.3L3 10" />
                </svg>
                <span>{{ t('settings.interface.skinRandom.rerollPreview') }}</span>
              </button>
            </div>
          </div>
          <div class="skin-filter-bar" role="group" :aria-label="translateLegacy('弹窗风格')">
            <button
              type="button"
              class="skin-filter-pill"
              data-skin-collection="all"
              :aria-pressed="activeCollection === 'all'"
              @click="activeCollection = 'all'"
            >
              {{ t('settings.interface.skinStudio.allCollections') }}
              <span>{{ interfaceSkinOptions.length }}</span>
            </button>
            <button
              v-for="group in groupedSkinOptions"
              :key="group.value"
              type="button"
              class="skin-filter-pill"
              :data-skin-collection="group.value"
              :aria-pressed="activeCollection === group.value"
              @click="activeCollection = group.value"
            >
              {{ translateLegacy(group.label) }}
              <span>{{ group.options.length }}</span>
            </button>
          </div>

          <div
            class="interface-skin-picker"
            role="radiogroup"
            :aria-label="translateLegacy('弹窗风格')"
            @keydown="handleSkinKeydown"
          >
            <div
              v-for="group in displayedSkinGroups"
              :key="group.value"
              class="interface-skin-group"
              role="group"
              :aria-labelledby="activeCollection === 'all' ? `interface-skin-group-${group.value}` : undefined"
            >
              <div v-if="activeCollection === 'all'" class="interface-skin-group-heading">
                <strong :id="`interface-skin-group-${group.value}`">{{ translateLegacy(group.label) }}</strong>
              </div>
              <div class="interface-skin-grid">
                <button
                  v-for="skin in group.options"
                  :key="skin.value"
                  class="interface-skin-option"
                  :class="{
                    selected: normalizedSkinMode === 'fixed' && props.config.interfaceSkin === skin.value,
                    'is-random-current': normalizedSkinMode !== 'fixed' && resolvedActiveSkinId === skin.value,
                    previewing: isHoverPreviewing && activePreviewSkin.value === skin.value,
                  }"
                  type="button"
                  role="radio"
                  :aria-checked="normalizedSkinMode === 'fixed' && props.config.interfaceSkin === skin.value"
                  :tabindex="getSkinTabindex(skin.value)"
                  :aria-label="`${translateLegacy(skin.label)}: ${translateLegacy(skin.description).replace('FluentRead', t('common.brand'))}`"
                  :title="translateLegacy(skin.description).replace('FluentRead', t('common.brand'))"
                  :data-skin="skin.value"
                  @click="selectInterfaceSkin(skin.value)"
                  @pointerenter="handleSkinPointerEnter($event, skin.value)"
                  @pointerleave="handleSkinPointerLeave(skin.value)"
                  @focus="handleSkinFocus(skin.value)"
                  @blur="handleSkinBlur(skin.value)"
                >
                  <span
                    class="skin-card-stage"
                    :data-card-style="skin.preview.cardStyle"
                    :data-card-dark="cardPreviewMeta[skin.value].dark ? 'true' : 'false'"
                    :style="cardPreviewMeta[skin.value].vars"
                    aria-hidden="true"
                  >
                    <span
                      class="skin-mini-popup"
                      :data-frameless="skin.preview.framelessHero ? 'true' : undefined"
                      :data-dense="skin.preview.dense ? 'true' : undefined"
                      :data-icon-shape="skin.preview.iconShape"
                    >
                      <span class="skin-mini-header">
                        <span class="skin-mini-brand"><i /><b /></span>
                        <span class="skin-mini-chip" />
                      </span>
                      <span class="skin-mini-hero">
                        <span class="skin-mini-langs"><i /><i /></span>
                        <span class="skin-mini-cta"><i /></span>
                      </span>
                      <span class="skin-mini-tiles">
                        <span><i /><b /></span>
                        <span><i /><b /></span>
                      </span>
                    </span>
                    <span v-if="skin.toneMode === 'dark'" class="skin-card-dark-badge">
                      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M13 9.7A5.2 5.2 0 0 1 6.3 3a5.4 5.4 0 1 0 6.7 6.7Z" />
                      </svg>
                    </span>
                  </span>

                  <span class="skin-card-footer">
                    <span class="skin-card-title-row interface-skin-copy">
                      <strong>{{ translateLegacy(skin.label) }}</strong>
                      <span class="skin-card-check" aria-hidden="true">
                        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                          <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
                        </svg>
                      </span>
                    </span>
                    <span class="skin-card-meta-row">
                      <span class="skin-card-swatches" aria-hidden="true">
                        <i :style="cardPreviewMeta[skin.value].swatchStyles[0]" />
                        <i :style="cardPreviewMeta[skin.value].swatchStyles[1]" />
                        <i :style="cardPreviewMeta[skin.value].swatchStyles[2]" />
                      </span>
                      <span class="skin-card-tag">{{ translateLegacy(skin.badge) }}</span>
                    </span>
                  </span>
                </button>
              </div>
            </div>
          </div>
          <span class="sr-only" aria-live="polite">{{ skinAnnouncement }}</span>
        </div>
      </div>
    </SettingsGroup>
  </SettingsPanel>

  <SettingsPanel name="motion" :active="props.activePanel">
    <TranslationLoadingStyleSettings :config="props.config" />
  </SettingsPanel>

  <SettingsPanel v-if="browserCapabilities.browser !== 'userscript'" name="layout" :active="props.activePanel">
    <SettingsGroup
      :title="t('settings.interface.popupLayout.label')"
      :description="t('settings.interface.popupLayout.description')"
    >
      <SidepanelScopeSetting v-if="SidepanelScopeSetting" :config="props.config" :active="layoutEditorActive" />
      <div class="interface-layout-settings">
        <div class="popup-layout-workbench" data-popup-layout-workbench>
          <div class="popup-layout-tabs" role="tablist" :aria-label="t('settings.interface.popupLayout.label')" @keydown="handleLayoutTabKeydown">
            <button
              id="popup-layout-modules-tab"
              type="button"
              role="tab"
              data-popup-layout-tab="popupModule"
              :aria-selected="activeLayoutPanel === 'popupModule'"
              :tabindex="activeLayoutPanel === 'popupModule' ? 0 : -1"
              aria-controls="popup-layout-modules-panel"
              @click="activeLayoutPanel = 'popupModule'"
            >
              {{ t('settings.interface.popupLayout.moduleTab') }}
            </button>
            <button
              id="popup-layout-features-tab"
              type="button"
              role="tab"
              data-popup-layout-tab="quickFeature"
              :aria-selected="activeLayoutPanel === 'quickFeature'"
              :tabindex="activeLayoutPanel === 'quickFeature' ? 0 : -1"
              aria-controls="popup-layout-features-panel"
              @click="activeLayoutPanel = 'quickFeature'"
            >
              {{ t('settings.interface.popupLayout.featureTab') }}
            </button>
          </div>
          <section class="popup-layout-preview-panel">
            <header class="popup-layout-panel-heading">
              <span>
                <strong>{{ t('settings.interface.popupLayout.previewTitle') }}</strong>
              </span>
              <em>{{ translateLegacy(selectedSkinOption.label) }}</em>
            </header>
            <PopupLayoutPreview
              :skin="selectedSkinOption"
              :skin-label="translateLegacy(selectedSkinOption.label)"
              :module-items="popupModuleEditorItems"
              :module-order="props.config.popupModuleOrder"
              :quick-feature-items="popupQuickFeatureEditorItems"
              :quick-feature-order="props.config.popupQuickFeatureOrder"
              :inline-tool-visibility="props.config.popupInlineToolVisibility"
              :edit-scope="activeLayoutPanel"
              :app-dark="appDark"
              @update:module-order="setPopupModuleOrder"
              @update:quick-feature-order="setPopupQuickFeatureOrder"
              @edit:scope="activeLayoutPanel = $event"
            />
          </section>

          <section class="popup-layout-control-panel">
            <div
              v-show="activeLayoutPanel === 'popupModule'"
              id="popup-layout-modules-panel"
              class="popup-layout-tab-panel"
              role="tabpanel"
              aria-labelledby="popup-layout-modules-tab"
            >
              <PopupLayoutEditor
                :items="popupModuleEditorItems"
                :order="props.config.popupModuleOrder"
                :default-order="popupModuleDefaultOrder"
                scope="popupModule"
                copy-prefix="settings.interface.popupLayout"
                @update:order="setPopupModuleOrder"
                @update:visibility="setPopupModuleVisibility"
              />
              <section
                v-if="!isThunderbird"
                class="popup-inline-tools-editor"
                :aria-label="t('settings.interface.popupInlineTools.title')"
              >
                <header class="popup-inline-tools-header">
                  <strong>{{ t('settings.interface.popupInlineTools.title') }}</strong>
                  <p>{{ t('settings.interface.popupInlineTools.description') }}</p>
                </header>
                <ul class="popup-inline-tools-list">
                  <li
                    v-for="tool in popupInlineToolEditorItems"
                    :key="tool.id"
                    class="popup-inline-tools-item"
                    :data-popup-inline-tool-setting="tool.id"
                  >
                    <div class="popup-inline-tools-copy">
                      <span>{{ tool.label }}</span>
                      <small>{{ tool.description }}</small>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      class="popup-inline-tool-switch"
                      :class="{ 'is-checked': tool.visible }"
                      :aria-checked="tool.visible"
                      :aria-label="tool.label"
                      @click="setPopupInlineToolVisibility(tool.id, !tool.visible)"
                    >
                      <span class="popup-inline-tool-thumb" aria-hidden="true" />
                    </button>
                  </li>
                </ul>
              </section>
            </div>

            <div
              v-show="activeLayoutPanel === 'quickFeature'"
              id="popup-layout-features-panel"
              class="popup-layout-tab-panel"
              role="tabpanel"
              aria-labelledby="popup-layout-features-tab"
            >
              <div v-if="!props.config.interfaceVisibility.popupQuickFeatures" class="popup-layout-section-hidden" role="status">
                <span>{{ t('settings.interface.popupLayout.featureSectionHidden') }}</span>
                <button type="button" @click="setPopupModuleVisibility('quickFeatures', true)">{{ t('settings.interface.popupLayout.addFeatureSection') }}</button>
              </div>
              <PopupLayoutEditor
                :items="popupQuickFeatureEditorItems"
                :order="props.config.popupQuickFeatureOrder"
                :default-order="popupQuickFeatureDefaultOrder"
                scope="quickFeature"
                copy-prefix="settings.interface.popupLayout"
                @update:order="setPopupQuickFeatureOrder"
                @update:visibility="setPopupQuickFeatureVisibility"
              />
            </div>
          </section>
        </div>
      </div>
    </SettingsGroup>
  </SettingsPanel>

  <SettingsPanel name="font" :active="props.activePanel">
    <SettingsGroup
      class="interface-font-group"
      :title="t('settings.interface.font.label')"
      :description="t('settings.interface.font.description')"
    >
      <div class="interface-font-settings">
        <div class="interface-font-picker" role="radiogroup" :aria-label="t('settings.interface.font.label')">
          <label
            v-for="font in interfaceFontOptions"
            :key="font.value"
            class="interface-font-option"
            :class="{ selected: props.config.interfaceFont === font.value }"
            :data-font="font.value"
          >
            <input
              :id="`interface-font-${font.value}`"
              :checked="props.config.interfaceFont === font.value"
              @change="selectInterfaceFont(font.value)"
              type="radio"
              name="interface-font"
              :value="font.value"
              :aria-label="t(font.labelKey)"
            />
            <span class="interface-font-copy" :style="{ fontFamily: font.fontFamily.replace(/FluentRead /g, 'FluentRead Preview ') }">
              <strong>{{ t(font.labelKey) }}</strong>
              <small>{{ t(font.descriptionKey) }}</small>
              <span class="interface-font-sample" aria-hidden="true">Aa Bb Cc · 0123456789</span>
            </span>
            <div class="interface-font-action-area">
              <div v-if="font.value === interfaceFontLoadState.font && interfaceFontLoadState.status === 'loading'" class="interface-font-card-status" role="status" aria-live="polite" :data-status="interfaceFontLoadState.status">
                <span>{{ fontStatusText }}</span>
                <progress :value="interfaceFontLoadState.loaded" :max="interfaceFontLoadState.total" :aria-label="t('settings.interface.font.downloading')" />
              </div>
              <div v-else-if="font.value === interfaceFontLoadState.font && interfaceFontLoadState.status === 'error'" class="interface-font-card-status is-error" role="status" aria-live="polite" :data-status="interfaceFontLoadState.status">
                <span>{{ fontStatusText }}</span>
                <button type="button" @click.stop.prevent="selectInterfaceFont(font.value)">{{ t('settings.interface.font.retry') }}</button>
              </div>
              <template v-else>
                <span v-if="font.value === props.config.interfaceFont" class="interface-font-action is-active">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></svg>
                  {{ t('settings.interface.font.active') }}
                </span>
                <button v-else type="button" class="interface-font-action" :class="{'is-download': !availableFontSet.has(font.value)}" @click.stop.prevent="selectInterfaceFont(font.value)">
                  <svg v-if="!availableFontSet.has(font.value)" class="interface-font-cloud" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M7 17H6a4 4 0 0 1-.6-7.95 6.5 6.5 0 0 1 12.5-1.9A5 5 0 0 1 19 17h-2M12 11v10m-3-3 3 3 3-3" />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></svg>
                  {{ t(availableFontSet.has(font.value) ? 'settings.interface.font.useFont' : 'settings.interface.font.downloadAndUse') }}
                </button>
              </template>
              <button
                v-if="canClearFont(font.value)"
                type="button"
                class="interface-font-clear"
                :disabled="clearingFont !== null"
                :aria-label="`${t('settings.interface.font.clear', {size: clearFontSize(font.value)})} · ${t(font.labelKey)}`"
                :title="`${t('settings.interface.font.clear', {size: clearFontSize(font.value)})} · ${t(font.labelKey)}`"
                @click.stop.prevent="confirmClearFont(font.value)"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 11v5m4-5v5" /></svg>
                {{ clearingFont === font.value ? t('settings.interface.font.clearingCache') : clearFontSize(font.value) }}
              </button>
            </div>
          </label>
          <div class="interface-font-preview" :style="{ fontFamily: selectedFontOption.fontFamily.replace(/FluentRead /g, 'FluentRead Preview ') }">
            <span>{{ t('settings.interface.font.preview') }}</span>
            <small aria-hidden="true">Aa Bb Cc · 0123456789</small>
          </div>
        </div>
      </div>
    </SettingsGroup>
  </SettingsPanel>

  <el-dialog v-model="fontClearDialogOpen" :title="t('settings.interface.font.clearConfirmTitle')" width="min(460px, calc(100vw - 32px))" :append-to-body="!optionsUiRoot" destroy-on-close>
    <p>{{ t('settings.interface.font.clearConfirmMessage', {font: pendingFontLabel}) }}</p>
    <template #footer>
      <el-button @click="fontClearActions.cancel">{{ t('settings.interface.font.clearConfirmCancel') }}</el-button>
      <el-button type="primary" @click="fontClearActions.confirm">{{ t('settings.interface.font.clearConfirmButton') }}</el-button>
    </template>
  </el-dialog>
</template>

<script lang="ts" setup>
import {ensureInterfaceFontPreviewsLoaded} from './interfaceFontPreviews'
import '@/src/ui/styles/interface-skins.css'
import SettingsPanel from './components/SettingsPanel.vue'
import {computed, defineAsyncComponent, inject, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch} from 'vue'
import {ElMessage} from 'element-plus'
import type {Config} from '@/src/core/config/model'
import {
  DEFAULT_INTERFACE_SKIN_MODE,
  DEFAULT_POPUP_MODULE_ORDER,
  DEFAULT_POPUP_QUICK_FEATURE_ORDER,
  INTERFACE_SKIN_MODES,
  getInterfaceFontOption,
  getInterfaceSkinOption,
  interfaceFontOptions,
  interfaceSkinGroups,
  interfaceSkinOptions,
  normalizeInterfaceSkinMode,
  normalizePopupModuleOrder,
  normalizePopupQuickFeatureOrder,
  popupInlineToolOptions,
  popupModuleOptions,
  popupQuickFeatureOptions,
  withInterfaceVisibility,
  withPopupInlineToolVisibility,
  withPopupQuickFeatureVisibility,
  type InterfaceFont,
  type InterfaceSkin,
  type InterfaceSkinGroupId,
  type InterfaceSkinMode,
  type PopupInlineToolId,
} from '@/src/core/config/interfaceAppearance'
import {
  formatLocalDateKey,
  pickNextRandomInterfaceSkin,
  resolveDailyRandomInterfaceSkin,
} from '@/src/core/config/interfaceSkinRandom'
import {useUiI18n} from '@/src/ui/i18n'
import {getClearableInterfaceFontAssets} from '@/src/core/config/interfaceFontAssets'
import {browserCapabilities} from '@/src/platform/browser/capabilities'
import {canOpenTranslationSidepanel} from '@/src/platform/browser/translationSidepanel'
import {availableInterfaceFonts, cachedInterfaceFonts, clearInterfaceFont, interfaceFontLoadState, refreshInterfaceFontAvailability, retryInterfaceFont} from '@/src/ui/interfaceAppearance'
import InterfaceSkinPreview, {type SkinPreviewThemeMode} from './components/InterfaceSkinPreview.vue'
import PopupLayoutPreview from './components/PopupLayoutPreview.vue'
import PopupLayoutEditor from './PopupLayoutEditor.vue'
import TranslationLoadingStyleSettings from './TranslationLoadingStyleSettings.vue'
import TranslationStyleSettings from './TranslationStyleSettings.vue'
import SettingsGroup from './components/SettingsGroup.vue'
const SidepanelScopeSetting = import.meta.env.BROWSER === 'userscript'
  || browserCapabilities.browser === 'firefox' || !canOpenTranslationSidepanel()
  ? null : defineAsyncComponent(() => import('./components/SidepanelScopeSetting.vue'))

const props = withDefaults(defineProps<{
  config: Config
  activePanel?: string
  active?: boolean
}>(), {active: true})
const optionsUiRoot = inject<HTMLElement | null | undefined>('fluentread:options-ui-root', undefined)
const {t, translateLegacy} = useUiI18n()
const viewActive = ref(true)
const settingsActive = computed(() => viewActive.value && props.active)
const fontEditorActive = computed(() => settingsActive.value && (!props.activePanel || props.activePanel === 'font'))
const layoutEditorActive = computed(() => settingsActive.value && (!props.activePanel || props.activePanel === 'layout'))
const skinEditorActive = computed(() => settingsActive.value && (!props.activePanel || props.activePanel === 'skin'))

const systemThemeMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null
const systemDark = ref(Boolean(systemThemeMedia?.matches))
function handleSystemThemeChange(event: MediaQueryListEvent): void {
  systemDark.value = event.matches
}
systemThemeMedia?.addEventListener('change', handleSystemThemeChange)

const appDark = computed(() => props.config.theme === 'dark' || ((!props.config.theme || props.config.theme === 'auto') && systemDark.value))
const previewThemeMode = ref<SkinPreviewThemeMode>('auto')
const effectiveStudioTheme = computed<'light' | 'dark'>(() => previewThemeMode.value === 'auto' ? (appDark.value ? 'dark' : 'light') : previewThemeMode.value)

const activeCollection = ref<'all' | InterfaceSkinGroupId>('all')
const skinGalleryElement = shallowRef<HTMLElement | null>(null)
const hoveredSkinId = ref<InterfaceSkin | null>(null)
const focusedSkinId = ref<InterfaceSkin | null>(null)
const skinAnnouncement = ref('')
const SKIN_HOVER_ENTER_DELAY_MS = 48
const SKIN_HOVER_LEAVE_DELAY_MS = 80
const SKIN_SCROLL_SUPPRESS_MS = 160
let hoverEnterTimer: ReturnType<typeof setTimeout> | null = null
let hoverLeaveTimer: ReturnType<typeof setTimeout> | null = null
let scrollCooldownTimer: ReturnType<typeof setTimeout> | null = null
let scrollHoverSuppressed = false
let scrollContainer: HTMLElement | null = null
let wheelHost: HTMLElement | null = null

function cancelHoverEnter(): void {
  if (hoverEnterTimer !== null) {
    clearTimeout(hoverEnterTimer)
    hoverEnterTimer = null
  }
}

function cancelHoverLeave(): void {
  if (hoverLeaveTimer !== null) {
    clearTimeout(hoverLeaveTimer)
    hoverLeaveTimer = null
  }
}

function cancelScrollCooldown(): void {
  if (scrollCooldownTimer !== null) {
    clearTimeout(scrollCooldownTimer)
    scrollCooldownTimer = null
  }
  scrollHoverSuppressed = false
}

function markSkinGalleryScrolling(): void {
  cancelHoverEnter()
  scrollHoverSuppressed = true
  if (scrollCooldownTimer !== null) clearTimeout(scrollCooldownTimer)
  scrollCooldownTimer = setTimeout(() => {
    scrollCooldownTimer = null
    scrollHoverSuppressed = false
  }, SKIN_SCROLL_SUPPRESS_MS)
}

function clearGalleryHover(): void {
  cancelHoverEnter()
  cancelHoverLeave()
  hoveredSkinId.value = null
}

function handleSkinPointerEnter(event: PointerEvent, skin: InterfaceSkin): void {
  if (event.pointerType !== 'mouse' || !skinEditorActive.value || scrollHoverSuppressed) return
  cancelHoverLeave()
  cancelHoverEnter()
  if (hoveredSkinId.value === skin) return
  hoverEnterTimer = setTimeout(() => {
    hoverEnterTimer = null
    if (!scrollHoverSuppressed && skinEditorActive.value) hoveredSkinId.value = skin
  }, SKIN_HOVER_ENTER_DELAY_MS)
}

function handleSkinPointerLeave(skin: InterfaceSkin): void {
  cancelHoverEnter()
  if (hoveredSkinId.value !== skin) return
  cancelHoverLeave()
  hoverLeaveTimer = setTimeout(() => {
    hoverLeaveTimer = null
    if (hoveredSkinId.value === skin) hoveredSkinId.value = null
  }, SKIN_HOVER_LEAVE_DELAY_MS)
}

function handleSkinFocus(skin: InterfaceSkin): void {
  if (!skinEditorActive.value) return
  focusedSkinId.value = skin
}

function handleSkinBlur(skin: InterfaceSkin): void {
  if (focusedSkinId.value === skin) focusedSkinId.value = null
}

const skinModeOptions = [
  {value: 'fixed', labelKey: 'settings.interface.skinRandom.fixed'},
  {value: 'random-daily', labelKey: 'settings.interface.skinRandom.daily'},
  {value: 'random-each', labelKey: 'settings.interface.skinRandom.each'},
] as const

const currentDateKey = ref(formatLocalDateKey())
function syncCurrentDateKey(): void {
  const nextKey = formatLocalDateKey()
  if (currentDateKey.value !== nextKey) currentDateKey.value = nextKey
}
function handleDocumentVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') syncCurrentDateKey()
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('focus', syncCurrentDateKey)
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', handleDocumentVisibilityChange)

const normalizedSkinMode = computed<InterfaceSkinMode>(() => normalizeInterfaceSkinMode(props.config.interfaceSkinMode))
const dailyRandomSkinId = computed<InterfaceSkin>(() => {
  const [year, month, day] = currentDateKey.value.split('-').map(Number)
  return resolveDailyRandomInterfaceSkin(new Date(year, month - 1, day, 12, 0, 0))
})
const eachPreviewSkinId = ref<InterfaceSkin>(pickNextRandomInterfaceSkin(props.config.interfaceSkin))

const resolvedActiveSkinId = computed<InterfaceSkin>(() => {
  if (normalizedSkinMode.value === 'random-daily') return dailyRandomSkinId.value
  if (normalizedSkinMode.value === 'random-each') return eachPreviewSkinId.value
  return getInterfaceSkinOption(props.config.interfaceSkin).value
})
const selectedSkinOption = computed(() => getInterfaceSkinOption(resolvedActiveSkinId.value))
const activePreviewSkin = computed(() => getInterfaceSkinOption(hoveredSkinId.value ?? focusedSkinId.value ?? resolvedActiveSkinId.value))
const isHoverPreviewing = computed(() => activePreviewSkin.value.value !== selectedSkinOption.value.value)
const stageStatusLabel = computed(() => {
  if (normalizedSkinMode.value === 'random-daily') return t('settings.interface.skinRandom.dailyBadge')
  if (normalizedSkinMode.value === 'random-each') return t('settings.interface.skinRandom.eachBadge')
  return ''
})

const groupedSkinOptions = interfaceSkinGroups.map((group) => ({
  ...group,
  options: interfaceSkinOptions.filter((skin) => skin.group === group.value),
}))

const displayedSkinGroups = computed(() => activeCollection.value === 'all'
  ? groupedSkinOptions
  : groupedSkinOptions.filter((group) => group.value === activeCollection.value))

const visibleSkinValues = computed(() => displayedSkinGroups.value.flatMap((group) => group.options.map((skin) => skin.value)))

function getSkinTabindex(skinValue: InterfaceSkin): number {
  const activeSkin = normalizedSkinMode.value === 'fixed' ? props.config.interfaceSkin : resolvedActiveSkinId.value
  if (visibleSkinValues.value.includes(activeSkin)) {
    return activeSkin === skinValue ? 0 : -1
  }
  return visibleSkinValues.value[0] === skinValue ? 0 : -1
}

function selectInterfaceSkinMode(mode: InterfaceSkinMode): void {
  if (!skinEditorActive.value) return
  const normalized = normalizeInterfaceSkinMode(mode)
  if (normalized === 'random-each' && normalizedSkinMode.value !== 'random-each') {
    eachPreviewSkinId.value = pickNextRandomInterfaceSkin(resolvedActiveSkinId.value)
  }
  props.config.interfaceSkinMode = normalized
  clearGalleryHover()
  const modeOption = skinModeOptions.find((item) => item.value === normalized)!
  skinAnnouncement.value = t('settings.interface.skinRandom.modeAppliedAnnouncement', {mode: t(modeOption.labelKey)})
}

function rerollEachPreviewSkin(): void {
  if (!skinEditorActive.value || normalizedSkinMode.value !== 'random-each') return
  const next = pickNextRandomInterfaceSkin(eachPreviewSkinId.value)
  eachPreviewSkinId.value = next
  clearGalleryHover()
  const nextOption = getInterfaceSkinOption(next)
  skinAnnouncement.value = `${t('settings.interface.skinStudio.previewing')}: ${translateLegacy(nextOption.label)}`
}

function handleSkinModeKeydown(event: KeyboardEvent): void {
  if (!skinEditorActive.value || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const current = Math.max(0, INTERFACE_SKIN_MODES.indexOf(normalizedSkinMode.value))
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? INTERFACE_SKIN_MODES.length - 1
      : (current + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + INTERFACE_SKIN_MODES.length) % INTERFACE_SKIN_MODES.length
  const nextMode = INTERFACE_SKIN_MODES[next]
  selectInterfaceSkinMode(nextMode)
  const target = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLButtonElement>(`[data-skin-mode="${nextMode}"]`)
  target?.focus()
}

type SkinCardPreviewMeta = {
  dark: boolean
  vars: Record<string, string>
  swatchStyles: readonly [{background: string}, {background: string}, {background: string}]
}

const cardPreviewMeta = computed<Record<InterfaceSkin, SkinCardPreviewMeta>>(() => {
  const studioDark = effectiveStudioTheme.value === 'dark'
  const entries = {} as Record<InterfaceSkin, SkinCardPreviewMeta>
  for (const skin of interfaceSkinOptions) {
    const dark = skin.toneMode === 'dark' || studioDark
    const tone = dark ? skin.preview.dark : skin.preview.light
    entries[skin.value] = {
      dark,
      vars: {
        '--mini-mat': tone.mat,
        '--mini-canvas': tone.canvas,
        '--mini-surface': tone.surface,
        '--mini-soft': tone.surfaceSoft,
        '--mini-border': tone.border,
        '--mini-ink': tone.ink,
        '--mini-accent': tone.accent,
        '--mini-action': tone.actionBg,
        '--mini-action-ink': tone.actionInk,
        '--mini-icon-fg': tone.iconFg,
        '--mini-panel-radius': `${skin.preview.panelRadius}px`,
        '--mini-control-radius': `${skin.preview.controlRadius}px`,
        '--mini-border-width': `${skin.preview.borderWidth}px`,
      },
      swatchStyles: [
        {background: tone.swatches[0]},
        {background: tone.swatches[1]},
        {background: tone.swatches[2]},
      ],
    }
  }
  return entries
})

function selectInterfaceSkin(skin: string): void {
  if (!skinEditorActive.value) return
  const option = interfaceSkinOptions.find(item => item.value === skin)
  if (!option) return
  props.config.interfaceSkin = option.value
  props.config.interfaceSkinMode = DEFAULT_INTERFACE_SKIN_MODE
  clearGalleryHover()
  skinAnnouncement.value = t('settings.interface.skinStudio.appliedAnnouncement', {name: translateLegacy(option.label)})
}

function findVerticalRadio(radios: HTMLButtonElement[], current: number, direction: -1 | 1): number {
  const hasLayout = typeof radios[current]?.getBoundingClientRect === 'function'
    && radios.some((el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    })
  if (!hasLayout) return (current + direction + radios.length) % radios.length
  const currentRect = radios[current].getBoundingClientRect()
  const centerX = currentRect.left + currentRect.width / 2
  const candidates = radios
    .map((el, index) => ({index, rect: el.getBoundingClientRect()}))
    .filter(({rect}) => direction > 0 ? rect.top >= currentRect.bottom - 4 : rect.bottom <= currentRect.top + 4)
  if (!candidates.length) return direction > 0 ? 0 : radios.length - 1
  const targetRowY = direction > 0
    ? Math.min(...candidates.map(c => c.rect.top))
    : Math.max(...candidates.map(c => c.rect.top))
  const row = candidates.filter(c => Math.abs(c.rect.top - targetRowY) < 16)
  row.sort((a, b) => Math.abs((a.rect.left + a.rect.width / 2) - centerX) - Math.abs((b.rect.left + b.rect.width / 2) - centerX))
  return row[0].index
}

function handleSkinKeydown(event: KeyboardEvent): void {
  if (!skinEditorActive.value || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
  const radios = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="radio"]'))
  if (!radios.length) return
  event.preventDefault()
  const focusedIndex = radios.indexOf(event.target as HTMLButtonElement)
  const activeSkin = normalizedSkinMode.value === 'fixed' ? props.config.interfaceSkin : resolvedActiveSkinId.value
  const selectedIndex = radios.findIndex(button => button.dataset.skin === activeSkin)
  const current = Math.max(0, focusedIndex >= 0 ? focusedIndex : selectedIndex)
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? radios.length - 1
      : event.key === 'ArrowUp' ? findVerticalRadio(radios, current, -1)
        : event.key === 'ArrowDown' ? findVerticalRadio(radios, current, 1)
          : (current + (event.key === 'ArrowLeft' ? -1 : 1) + radios.length) % radios.length
  if (normalizedSkinMode.value === 'fixed') {
    selectInterfaceSkin(radios[next].dataset.skin || '')
  } else {
    const previewSkin = interfaceSkinOptions.find(item => item.value === radios[next].dataset.skin)
    if (previewSkin) focusedSkinId.value = previewSkin.value
  }
  radios[next].focus()
}

watch(activeCollection, () => {
  clearGalleryHover()
  focusedSkinId.value = null
})

watch(skinEditorActive, (active) => {
  if (!active) {
    clearGalleryHover()
    focusedSkinId.value = null
  }
})

const activeLayoutPanel = ref<'popupModule' | 'quickFeature'>('popupModule')
function handleLayoutTabKeydown(event: KeyboardEvent) {
  if (!layoutEditorActive.value) return
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  activeLayoutPanel.value = event.key === 'Home' ? 'popupModule'
    : event.key === 'End' ? 'quickFeature'
      : activeLayoutPanel.value === 'popupModule' ? 'quickFeature' : 'popupModule'
  const tabs = (event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="tab"]')
  tabs[activeLayoutPanel.value === 'popupModule' ? 0 : 1]?.focus()
}
const selectedFontOption = computed(() => getInterfaceFontOption(props.config.interfaceFont))
function selectInterfaceFont(font: InterfaceFont) {
  if (!fontEditorActive.value) return
  if (font === props.config.interfaceFont) {
    if (interfaceFontLoadState.value.status === 'error') retryInterfaceFont()
    return
  }
  props.config.interfaceFont = font
}
const clearingFont = ref<InterfaceFont | null>(null)
const fontClearDialogOpen = ref(false)
let clearVersion = 0
type FontClearOperation = {font: InterfaceFont; config: Config; selectedFont: InterfaceFont; version: number; label: string}
const pendingClear = ref<FontClearOperation | null>(null)
const pendingFontLabel = computed(() => pendingClear.value?.label || '')
const fontClearActions = computed(() => {
  const operation = pendingClear.value
  return {confirm: () => performClearFont(operation), cancel: () => {
    if (pendingClear.value === operation) closeFontClearDialog()
  }}
})
function closeFontClearDialog(): void {pendingClear.value = null;fontClearDialogOpen.value = false}
function isCurrentClear(operation: FontClearOperation): boolean {
  return fontEditorActive.value && operation.version === clearVersion && operation.config === props.config
    && operation.selectedFont === props.config.interfaceFont
}
watch(() => [fontEditorActive.value, props.config, props.config.interfaceFont], () => {
  clearVersion++;closeFontClearDialog()
}, {flush: 'sync'})
watch(fontClearDialogOpen, open => {if (!open) pendingClear.value = null}, {flush: 'sync'})
watch(fontEditorActive, active => {
  if (active) {
    void refreshInterfaceFontAvailability()
    void ensureInterfaceFontPreviewsLoaded()
  }
}, {immediate: true})
function detachScrollSuppression(): void {
  scrollContainer?.removeEventListener('scroll', markSkinGalleryScrolling)
  scrollContainer = null
  wheelHost?.removeEventListener('wheel', markSkinGalleryScrolling)
  wheelHost = null
}

function attachScrollSuppression(): void {
  detachScrollSuppression()
  const gallery = skinGalleryElement.value
  if (gallery) {
    wheelHost = gallery
    wheelHost.addEventListener('wheel', markSkinGalleryScrolling, {passive: true})
  }
  const container = gallery?.closest<HTMLElement>('.settings-card') ?? null
  if (container) {
    scrollContainer = container
    scrollContainer.addEventListener('scroll', markSkinGalleryScrolling, {passive: true})
  }
}

onMounted(attachScrollSuppression)
onActivated(() => {viewActive.value = true;syncCurrentDateKey();attachScrollSuppression()})
onDeactivated(() => {viewActive.value = false;clearGalleryHover();cancelScrollCooldown();detachScrollSuppression();focusedSkinId.value = null})
onBeforeUnmount(() => {
  viewActive.value = false
  clearGalleryHover()
  cancelScrollCooldown()
  detachScrollSuppression()
  focusedSkinId.value = null
  systemThemeMedia?.removeEventListener('change', handleSystemThemeChange)
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('focus', syncCurrentDateKey)
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', handleDocumentVisibilityChange)
})
const availableFontSet = computed(() => new Set(availableInterfaceFonts.value))
const clearableFontMeta = computed(() => {
  const cached = cachedInterfaceFonts.value
  const cachedSet = new Set(cached)
  const loadState = interfaceFontLoadState.value
  const meta = {} as Record<InterfaceFont, {canClear: boolean; sizeLabel: string}>
  for (const option of interfaceFontOptions) {
    const font = option.value
    const assets = font !== 'system' && cachedSet.has(font) ? getClearableInterfaceFontAssets(font, cached) : []
    const canClear = assets.length > 0 && !(loadState.font === font && loadState.status === 'loading')
    const bytes = assets.reduce((sum, asset) => sum + asset.bytes, 0)
    const sizeLabel = bytes < 1024 ? `${bytes} B`
      : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB`
        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    meta[font] = {canClear, sizeLabel}
  }
  return meta
})
function clearFontSize(font: InterfaceFont): string {
  return clearableFontMeta.value[font]?.sizeLabel ?? '0 B'
}
function canClearFont(font: InterfaceFont): boolean {
  return Boolean(clearableFontMeta.value[font]?.canClear)
}
function confirmClearFont(font: InterfaceFont): void {
  if (!fontEditorActive.value || !canClearFont(font) || clearingFont.value || fontClearDialogOpen.value) return
  const option = interfaceFontOptions.find(item => item.value === font)
  const label = option ? t(option.labelKey) : font
  pendingClear.value = {font, config: props.config, selectedFont: props.config.interfaceFont, version: ++clearVersion, label}
  fontClearDialogOpen.value = true
}
async function performClearFont(operation: FontClearOperation | null = pendingClear.value): Promise<void> {
  if (!operation || operation !== pendingClear.value || !fontClearDialogOpen.value || clearingFont.value || !isCurrentClear(operation) || !canClearFont(operation.font)) return
  clearingFont.value = operation.font
  closeFontClearDialog()
  try {
    await clearInterfaceFont(operation.font)
    if (!isCurrentClear(operation)) return
    if (props.config.interfaceFont === operation.font) props.config.interfaceFont = 'system'
    ElMessage({message: t('settings.interface.font.clearSuccess', {font: operation.label}), type: 'success', duration: 1800, ...(optionsUiRoot ? {appendTo: optionsUiRoot} : {})})
  } catch {
    if (isCurrentClear(operation)) ElMessage({message: t('settings.interface.font.clearFailed', {font: operation.label}), type: 'error', duration: 2200, ...(optionsUiRoot ? {appendTo: optionsUiRoot} : {})})
  } finally {
    clearingFont.value = null
  }
}
const fontStatusText = computed(() => {
  const state = interfaceFontLoadState.value
  if (state.status === 'system') return t('settings.interface.font.noDownload')
  if (state.status === 'error') return t('settings.interface.font.failed')
  if (state.status === 'ready') return t(state.persistent ? 'settings.interface.font.saved' : 'settings.interface.font.sessionOnly')
  return `${t('settings.interface.font.downloading')} ${Math.floor(state.loaded / Math.max(1, state.total) * 100)}%`
})

const isThunderbird = computed(() => browserCapabilities.browser === 'thunderbird')
const popupModuleDefaultOrder = computed(() => isThunderbird.value
  ? DEFAULT_POPUP_MODULE_ORDER.filter((id) => id !== 'siteRule')
  : DEFAULT_POPUP_MODULE_ORDER)
const popupQuickFeatureDefaultOrder = computed(() => isThunderbird.value
  ? DEFAULT_POPUP_QUICK_FEATURE_ORDER.filter((id) => ['hover', 'selection', 'appearance'].includes(id))
  : DEFAULT_POPUP_QUICK_FEATURE_ORDER)

const popupModuleEditorItems = computed(() => popupModuleOptions.map((module) => ({
  id: module.id,
  label: t(module.labelKey),
  description: t(module.descriptionKey),
  visible: module.visibilityKey ? props.config.interfaceVisibility[module.visibilityKey] : true,
  required: module.required,
})).filter((module) => !isThunderbird.value || module.id !== 'siteRule'))

const popupQuickFeatureEditorItems = computed(() => popupQuickFeatureOptions.map((feature) => ({
  id: feature.id,
  label: t(feature.labelKey),
  description: t(feature.descriptionKey),
  visible: props.config.popupQuickFeatureVisibility[feature.id],
})).filter((feature) => !isThunderbird.value || ['hover', 'selection', 'appearance'].includes(feature.id)))

const popupInlineToolEditorItems = computed(() => popupInlineToolOptions.map((tool) => ({
  id: tool.id,
  label: t(tool.labelKey),
  description: t(tool.descriptionKey),
  visible: props.config.popupInlineToolVisibility[tool.id],
})))

function setPopupModuleOrder(order: string[]) {
  if (!layoutEditorActive.value) return
  props.config.popupModuleOrder = normalizePopupModuleOrder(order)
}

function setPopupModuleVisibility(moduleId: string, visible: boolean) {
  if (!layoutEditorActive.value) return
  const module = popupModuleOptions.find((item) => item.id === moduleId)
  if (!module?.visibilityKey) return
  props.config.interfaceVisibility = withInterfaceVisibility(
    props.config.interfaceVisibility,
    module.visibilityKey,
    visible,
  )
}

function setPopupQuickFeatureOrder(order: string[]) {
  if (!layoutEditorActive.value) return
  props.config.popupQuickFeatureOrder = normalizePopupQuickFeatureOrder(order)
}

function setPopupQuickFeatureVisibility(featureId: string, visible: boolean) {
  if (!layoutEditorActive.value) return
  const feature = popupQuickFeatureOptions.find((item) => item.id === featureId)
  if (!feature) return
  props.config.popupQuickFeatureVisibility = withPopupQuickFeatureVisibility(
    props.config.popupQuickFeatureVisibility,
    feature.id,
    visible,
  )
}

function setPopupInlineToolVisibility(toolId: PopupInlineToolId, visible: boolean) {
  if (!layoutEditorActive.value) return
  props.config.popupInlineToolVisibility = withPopupInlineToolVisibility(
    props.config.popupInlineToolVisibility,
    toolId,
    visible,
  )
}
</script>

<style scoped src="./interface-settings.css"></style>
