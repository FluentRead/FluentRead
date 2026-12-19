<!--
 * @file userscript/QuickPanel.vue
 * 文件职责：为油猴独立版提供停靠在悬浮球旁（移动端底部抽屉）的轻量快捷控制面板，所有修改即时响应式自动保存。
 * 主要内容：视觉语言与 FluentRead 扩展 Popup（PopupApp.vue）严格统一：头部品牌/版本号与暂停/设置/关闭胶囊、单一圆角白卡承载语言对/多头像服务条/玫红主操作+竖排局部翻译/同行网站规则与双语切换图标、对称 2x2 白卡快捷功能区（含绿点状态与翻译中心入口）、三列极简页脚（次数/开源项目胶囊/清除缓存）；零 Element Plus 依赖，动态响应浅深主题与 16 套界面皮肤变量，内层选择器优先响应 Escape 键。
 * 模块边界：只负责快捷面板渲染、交互与基于 requestConfigPatch 的即时配置写入；宿主挂载、视口锚定、外部点击与焦点恢复归 userscript/quickPanel.ts。
 -->
<template>
  <div
    ref="panelRoot"
    class="fr-qp"
    :class="{
      'is-sheet': isSheet,
      'is-dark': isDark,
      'is-paused': isPaused,
      'is-site-disabled': isSiteDisabled,
    }"
    :data-theme="isDark ? 'dark' : 'light'"
    :data-interface-skin="activeSkin.value"
    :style="skinCssVars"
    role="dialog"
    aria-modal="false"
    :aria-label="`${t('common.brand')} · ${t('userscript.quickPanel.title')}`"
    tabindex="-1"
    data-testid="userscript-quick-panel"
  >
    <div v-if="isSheet" class="fr-qp-sheet-handle" aria-hidden="true">
      <span />
    </div>

    <!-- 1. Header (matches PopupApp .popup-header) -->
    <header class="fr-qp-header">
      <div class="fr-qp-brand">
        <img v-if="iconUrl" class="fr-qp-logo" :src="iconUrl" alt="" width="36" height="36" draggable="false" />
        <span v-else class="fr-qp-logo-fallback" aria-hidden="true">
          <svg viewBox="0 0 36 36" fill="none">
            <rect width="36" height="36" rx="10" fill="#ef4776" />
            <text x="18" y="23" text-anchor="middle" fill="#ffffff" font-size="14" font-weight="700" font-family="system-ui, sans-serif">A中</text>
          </svg>
        </span>
        <div class="fr-qp-brand-text">
          <strong class="fr-qp-title">{{ t('common.brand') }}</strong>
          <small class="fr-qp-status" :data-state="statusKind" data-testid="qp-status">
            {{ statusLabel }}
          </small>
        </div>
      </div>

      <div class="fr-qp-header-actions">
        <button
          type="button"
          class="fr-qp-header-btn fr-qp-pause-btn"
          :class="{'is-paused': isPaused}"
          data-testid="qp-toggle-pause"
          :title="isPaused ? t('userscript.quickPanel.resume') : t('userscript.quickPanel.pause')"
          :aria-label="isPaused ? t('userscript.quickPanel.resume') : t('userscript.quickPanel.pause')"
          :aria-pressed="isPaused"
          @click="togglePause"
        >
          <svg v-if="isPaused" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polygon points="7,5 16,10 7,15" fill="currentColor" stroke="none" />
          </svg>
          <svg v-else viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
            <path d="M7.5 5.5v9M12.5 5.5v9" />
          </svg>
          <span>{{ isPaused ? t('userscript.quickPanel.resume') : t('userscript.quickPanel.pause') }}</span>
        </button>

        <button
          type="button"
          class="fr-qp-header-btn fr-qp-settings-btn"
          data-testid="qp-open-full-settings"
          :title="t('userscript.quickPanel.fullSettings')"
          :aria-label="t('userscript.quickPanel.fullSettings')"
          @click="handleOpenFullSettings()"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
          </svg>
          <span>{{ t('popup.settingsButton') }}</span>
        </button>

        <button
          type="button"
          class="fr-qp-close-btn"
          data-testid="qp-close"
          :title="t('common.close')"
          :aria-label="t('common.close')"
          @click="handleClose(true)"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
    </header>

    <!-- Scrollable body -->
    <div class="fr-qp-body">
      <!-- Inner Picker Overlay: Service Picker -->
      <section
        v-if="activePicker === 'service'"
        class="fr-qp-picker"
        data-testid="qp-service-picker"
        :aria-label="t('userscript.quickPanel.chooseService')"
      >
        <div class="fr-qp-picker-head">
          <button
            type="button"
            class="fr-qp-picker-back"
            data-testid="qp-picker-back"
            :aria-label="t('featureServices.back')"
            @click="closePicker(true)"
          >
            ←
          </button>
          <strong>{{ t('userscript.quickPanel.chooseService') }}</strong>
        </div>
        <div class="fr-qp-search">
          <UiIcon name="search" :size="14" />
          <input
            ref="pickerSearchInput"
            v-model.trim="serviceQuery"
            type="search"
            data-testid="qp-service-search"
            :placeholder="t('popup.serviceSearchPlaceholder')"
            :aria-label="t('popup.serviceSearchPlaceholder')"
          />
          <button
            v-if="serviceQuery"
            type="button"
            class="fr-qp-search-clear"
            :aria-label="t('popup.clearSearch')"
            @click="serviceQuery = ''"
          >
            ×
          </button>
        </div>
        <div class="fr-qp-picker-list" role="listbox" :aria-label="t('userscript.quickPanel.chooseService')">
          <template v-for="group in serviceChoiceGroups" :key="group.id">
            <button
              v-if="group.toggle"
              type="button"
              class="fr-qp-more-btn"
              data-testid="qp-service-more"
              :aria-expanded="moreServicesOpen"
              @click="moreServicesOpen = !moreServicesOpen"
            >
              <span>{{ t('popup.moreServices') }} <small>{{ moreServiceChoices.length }}</small></span>
              <span class="fr-qp-chevron" :class="{'is-open': moreServicesOpen}" aria-hidden="true">›</span>
            </button>
            <div v-if="group.items.length" role="group" :aria-label="group.label" class="fr-qp-picker-group">
              <span class="fr-qp-picker-group-label">{{ group.label }}</span>
              <div class="fr-qp-service-grid">
                <button
                  v-for="item in group.items"
                  :key="item.value"
                  type="button"
                  role="option"
                  class="fr-qp-service-option"
                  :data-service-option="item.value"
                  :aria-selected="draft.service === item.value"
                  @click="selectService(item.value)"
                >
                  <ServiceIcon :service="item.value" :label="item.label" size="small" />
                  <span class="fr-qp-service-option-copy">
                    <strong>{{ item.label }}</strong>
                    <small v-if="item.note" :class="{'is-setup': item.needsSetup}">{{ item.note }}</small>
                  </span>
                  <span v-if="draft.service === item.value" class="fr-qp-check" aria-hidden="true">✓</span>
                </button>
              </div>
            </div>
          </template>
          <p v-if="!filteredServiceChoices.length" class="fr-qp-empty" role="status">
            {{ t('popup.noServiceFound') }}
          </p>
        </div>
      </section>

      <!-- Inner Picker Overlay: Source / Target Language Picker -->
      <section
        v-else-if="activePicker === 'from' || activePicker === 'to'"
        class="fr-qp-picker"
        :data-testid="`qp-lang-picker-${activePicker}`"
        :aria-label="activePicker === 'from' ? t('popup.sourceLanguage') : t('popup.targetLanguage')"
      >
        <div class="fr-qp-picker-head">
          <button
            type="button"
            class="fr-qp-picker-back"
            data-testid="qp-picker-back"
            :aria-label="t('common.close')"
            @click="closePicker(true)"
          >
            ←
          </button>
          <strong>{{ activePicker === 'from' ? t('popup.sourceLanguage') : t('popup.targetLanguage') }}</strong>
        </div>
        <div class="fr-qp-search">
          <UiIcon name="search" :size="14" />
          <input
            ref="pickerSearchInput"
            v-model.trim="langQuery"
            type="search"
            data-testid="qp-lang-search"
            :placeholder="t('userscript.quickPanel.searchLanguage')"
            :aria-label="t('userscript.quickPanel.searchLanguage')"
          />
          <button
            v-if="langQuery"
            type="button"
            class="fr-qp-search-clear"
            :aria-label="t('popup.clearSearch')"
            @click="langQuery = ''"
          >
            ×
          </button>
        </div>
        <div class="fr-qp-picker-list" role="listbox">
          <button
            v-for="item in filteredLanguageOptions"
            :key="item.value"
            type="button"
            role="option"
            class="fr-qp-lang-option"
            :data-lang-option="item.value"
            :aria-selected="(activePicker === 'from' ? draft.from : draft.to) === item.value"
            @click="selectLanguage(activePicker, item.value)"
          >
            <span>{{ item.label }}</span>
            <span
              v-if="(activePicker === 'from' ? draft.from : draft.to) === item.value"
              class="fr-qp-check"
              aria-hidden="true"
            >✓</span>
          </button>
          <p v-if="!filteredLanguageOptions.length" class="fr-qp-empty" role="status">
            {{ t('popup.noServiceFound') }}
          </p>
        </div>
      </section>

      <!-- Main Quick Panel Content -->
      <template v-else>
        <!-- 2. Hero Card (matches PopupApp section.hero-card) -->
        <section class="fr-qp-hero-card" data-testid="qp-core-card">
          <!-- Row 1: Language Pair -->
          <div class="fr-qp-lang-pair">
            <div class="fr-qp-lang-field">
              <span class="fr-qp-field-label">{{ t('popup.sourceLanguage') }}</span>
              <button
                ref="fromTriggerRef"
                type="button"
                class="fr-qp-lang-trigger"
                data-testid="qp-from-lang"
                :disabled="isPaused"
                :title="sourceLanguageLabel"
                :aria-label="`${t('popup.sourceLanguage')}: ${sourceLanguageShortLabel}`"
                @click="openPicker('from')"
              >
                <span class="fr-qp-lang-val">{{ sourceLanguageShortLabel }}</span>
                <svg class="fr-qp-select-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M4.25 6.25 8 10l3.75-3.75" />
                </svg>
              </button>
            </div>

            <button
              type="button"
              class="fr-qp-arrow-btn"
              data-testid="qp-swap-lang"
              :disabled="!canSwapLanguages || isPaused"
              :title="canSwapLanguages ? t('translationCenter.swap') : t('translationCenter.swapAuto')"
              :aria-label="t('translationCenter.swap')"
              @click="handleSwapLanguages"
            >
              →
            </button>

            <div class="fr-qp-lang-field">
              <span class="fr-qp-field-label">{{ t('popup.targetLanguage') }}</span>
              <button
                ref="toTriggerRef"
                type="button"
                class="fr-qp-lang-trigger"
                data-testid="qp-to-lang"
                :disabled="isPaused"
                :title="targetLanguageLabel"
                :aria-label="`${t('popup.targetLanguage')}: ${targetLanguageShortLabel}`"
                @click="openPicker('to')"
              >
                <span class="fr-qp-lang-val">{{ targetLanguageShortLabel }}</span>
                <svg class="fr-qp-select-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M4.25 6.25 8 10l3.75-3.75" />
                </svg>
              </button>
            </div>
          </div>

          <!-- Row 2: Provider Summary Strip -->
          <div class="fr-qp-provider-strip">
            <button
              ref="serviceTriggerRef"
              type="button"
              class="fr-qp-provider-summary"
              data-testid="qp-service-trigger"
              :title="providerSummaryTitle"
              :aria-label="`${t('userscript.quickPanel.chooseService')}: ${currentServiceLabel}`"
              @click="openPicker('service')"
            >
              <span class="fr-qp-provider-copy">
                <span class="fr-qp-provider-heading">
                  <small>{{ t('popup.providers.title') }}</small>
                  <strong>{{ currentServiceLabel }}</strong>
                </span>
                <small v-if="currentServiceModel" class="fr-qp-provider-model">{{ currentServiceModel }}</small>
              </span>
              <span class="fr-qp-provider-icons" aria-hidden="true">
                <span v-for="service in visiblePreviewProviders" :key="service" class="fr-qp-provider-avatar">
                  <ServiceIcon :service="service" :label="serviceLabelMap.get(service) || service" size="small" />
                </span>
                <span v-if="overflowProviderCount > 0" class="fr-qp-provider-avatar fr-qp-provider-overflow">
                  +{{ overflowProviderCount }}
                </span>
                <span class="fr-qp-provider-chevron">›</span>
              </span>
            </button>

            <div v-if="currentServiceMissingCredential" class="fr-qp-credential-warning" role="alert">
              <span class="fr-qp-credential-copy">
                <strong>{{ t('notice.configurationReminder') }}</strong>
                <span>{{ currentServiceMissingCredential }}</span>
              </span>
              <button
                type="button"
                class="fr-qp-configure-link"
                data-testid="qp-configure-service"
                :title="currentServiceMissingCredential"
                @click="handleConfigureCurrentService"
              >
                {{ t('userscript.quickPanel.configureService') }}
              </button>
            </div>
          </div>

          <!-- Row 3: Primary CTA + Stacked Section Translation -->
          <div class="fr-qp-cta-row">
            <button
              type="button"
              class="fr-qp-primary-btn"
              :class="{'is-active': pageState.fullPageActive}"
              data-testid="qp-translate-page"
              :disabled="translateBusy || isPaused || isSiteDisabled"
              :aria-busy="translateBusy"
              :aria-pressed="pageState.fullPageActive"
              :title="pageTranslationTitle"
              @click="handleTogglePageTranslation"
            >
              <span v-if="translateBusy" class="fr-qp-spinner" aria-hidden="true" />
              <span class="fr-qp-primary-label">{{ pageTranslationButtonLabel }}</span>
            </button>

            <button
              type="button"
              class="fr-qp-section-btn"
              data-testid="qp-section-translate"
              :disabled="isPaused || isSiteDisabled || translateBusy"
              :title="t('userscript.quickPanel.sectionTranslate')"
              :aria-label="t('userscript.quickPanel.sectionTranslate')"
              @click="handleStartSectionTranslation"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15M10 10l7 2.6-3 1.1-1.1 3z" />
              </svg>
              <span>{{ t('popup.sectionTranslation') }}</span>
            </button>
          </div>

          <p v-if="inlineError" class="fr-qp-inline-error" role="alert" data-testid="qp-inline-error">
            {{ inlineError }}
          </p>

          <!-- Row 4: Site Rules & Bilingual Icon Toggle (inside Hero Card, matches PopupApp .translation-meta) -->
          <div class="fr-qp-translation-meta" :data-domain="pageState.domain || ''">
            <div class="fr-qp-site-rules">
              <button
                type="button"
                role="switch"
                class="fr-qp-site-rule-btn"
                data-testid="qp-always-translate-site"
                :data-domain="pageState.domain || ''"
                :aria-checked="isAlwaysTranslateCurrentSite"
                :class="{'is-on': isAlwaysTranslateCurrentSite}"
                :disabled="!pageState.domain || isSiteDisabled || isPaused"
                :title="pageState.domain ? `${t('userscript.quickPanel.alwaysTranslateSite')} · ${pageState.domain}` : t('popup.unsupportedPage')"
                @click="toggleAlwaysTranslateSite"
              >
                <span>{{ t('userscript.quickPanel.alwaysTranslateSite') }}</span>
                <i class="fr-qp-site-dot" aria-hidden="true" />
              </button>

              <button
                type="button"
                role="switch"
                class="fr-qp-site-rule-btn is-disable-rule"
                data-testid="qp-disable-site"
                :data-domain="pageState.domain || ''"
                :aria-checked="isSiteDisabled"
                :class="{'is-on': isSiteDisabled}"
                :disabled="!pageState.domain || isPaused"
                :title="pageState.domain ? `${t('userscript.quickPanel.disableSite')} · ${pageState.domain}` : t('popup.unsupportedPage')"
                @click="toggleDisableSite"
              >
                <span>{{ t('userscript.quickPanel.disableSite') }}</span>
                <i class="fr-qp-site-dot" aria-hidden="true" />
              </button>
            </div>

            <div class="fr-qp-display-slot">
              <button
                type="button"
                class="fr-qp-display-btn"
                :class="{'is-bilingual': draft.display === 1}"
                data-testid="qp-display-toggle"
                :data-display-mode="draft.display === 1 ? 'bilingual' : 'translation-only'"
                :disabled="isPaused"
                :aria-pressed="draft.display === 1"
                :aria-label="displayModeActionLabel"
                :title="displayModeTooltip"
                @click="toggleDisplayMode"
              >
                <svg v-if="draft.display === 1" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M9.5 17h-5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2H12a2 2 0 0 1 2 2v3M5.5 12.5l2-5.5 2 5.5M6.2 10.5h2.6" />
                  <rect x="9.5" y="8" width="12" height="13" rx="2" />
                  <path d="M15.5 10.5v2M12.5 12.5h6M13.3 12.5c.4 2.5 2.3 4.5 5.2 5.5M17.7 12.5c-.4 2.5-2.3 4.5-5.2 5.5" />
                </svg>
                <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="5" y="3" width="14" height="18" rx="2" />
                  <path d="M12 7v2M8 9h8M9 9c.5 3.5 2.7 6.5 7 8M15 9c-.5 3.5-2.7 6.5-7 8" />
                </svg>
              </button>
            </div>
          </div>
        </section>

        <!-- 3. Quick Feature Grid (Symmetric 2x2 white cards matching PopupApp .feature-grid) -->
        <section class="fr-qp-features" data-testid="qp-feature-grid">
          <button
            type="button"
            role="switch"
            class="fr-qp-feature-card"
            data-testid="qp-toggle-hover"
            :disabled="isPaused"
            :aria-checked="hoverEnabled"
            :title="`${t('popup.hoverTranslation')} · ${hoverHotkeyBadge}`"
            @click="toggleHover"
          >
            <span class="fr-qp-feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path :d="popupQuickFeatureIconPaths.hover" />
              </svg>
            </span>
            <span class="fr-qp-feature-copy">
              <strong>{{ t('popup.hoverTranslation') }}</strong>
              <small>{{ hoverHotkeyBadge }}</small>
            </span>
            <i class="fr-qp-feature-dot" :class="{'is-active': hoverEnabled}" aria-hidden="true" />
          </button>

          <button
            type="button"
            role="switch"
            class="fr-qp-feature-card"
            data-testid="qp-toggle-selection"
            :disabled="isPaused"
            :aria-checked="selectionEnabled"
            :title="`${t('popup.selectionTranslation')} · ${selectionSubtitle}`"
            @click="toggleSelection"
          >
            <span class="fr-qp-feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path :d="popupQuickFeatureIconPaths.selection" />
              </svg>
            </span>
            <span class="fr-qp-feature-copy">
              <strong>{{ t('popup.selectionTranslation') }}</strong>
              <small>{{ selectionSubtitle }}</small>
            </span>
            <i class="fr-qp-feature-dot" :class="{'is-active': selectionEnabled}" aria-hidden="true" />
          </button>

          <button
            type="button"
            role="switch"
            class="fr-qp-feature-card"
            data-testid="qp-toggle-input"
            :disabled="isPaused"
            :aria-checked="inputEnabled"
            :title="`${t('userscript.quickPanel.inputTranslation')} · ${inputSubtitle}`"
            @click="toggleInputTranslation"
          >
            <span class="fr-qp-feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z M7 9h.01 M12 9h.01 M17 9h.01 M7 13h.01 M12 13h.01 M17 13h.01 M8 16h8" />
              </svg>
            </span>
            <span class="fr-qp-feature-copy">
              <strong>{{ t('userscript.quickPanel.inputTranslation') }}</strong>
              <small>{{ inputSubtitle }}</small>
            </span>
            <i class="fr-qp-feature-dot" :class="{'is-active': inputEnabled}" aria-hidden="true" />
          </button>

          <button
            v-if="showAiContextToggle"
            type="button"
            role="switch"
            class="fr-qp-feature-card"
            data-testid="qp-toggle-ai-context"
            :disabled="isPaused"
            :aria-checked="draft.enableAIContext"
            :title="`${t('popup.aiContext.settingsTitle')} · ${draft.enableAIContext ? t('userscript.quickPanel.on') : t('userscript.quickPanel.off')}`"
            @click="toggleAiContext"
          >
            <span class="fr-qp-feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 3l1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7L12 3z M18.5 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z" />
              </svg>
            </span>
            <span class="fr-qp-feature-copy">
              <strong>{{ t('popup.aiContext.title') }}</strong>
              <small>{{ draft.enableAIContext ? t('userscript.quickPanel.on') : t('userscript.quickPanel.off') }}</small>
            </span>
            <i class="fr-qp-feature-dot" :class="{'is-active': draft.enableAIContext}" aria-hidden="true" />
          </button>

          <button
            v-else
            type="button"
            class="fr-qp-feature-card"
            data-testid="qp-open-translation-center"
            :disabled="isPaused"
            :title="`${translateLegacy('翻译中心')} · ${translateLegacy('多服务对比')}`"
            @click="handleOpenTranslationCenter"
          >
            <span class="fr-qp-feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 5h12 M9 3v2 M12 5c-1 5-4 8-9 10 M5 8c1 3 4 5 7 6 M13 21l4-11 4 11 M14.5 17h5" />
              </svg>
            </span>
            <span class="fr-qp-feature-copy">
              <strong>{{ translateLegacy('翻译中心') }}</strong>
              <small>{{ translateLegacy('多服务对比') }}</small>
            </span>
            <span class="fr-qp-feature-arrow" aria-hidden="true">↗</span>
          </button>
        </section>
      </template>
    </div>

    <!-- 4. Footer (Exact 3-column layout matching PopupApp footer) -->
    <footer class="fr-qp-footer">
      <span
        class="fr-qp-count"
        data-testid="qp-count"
        :title="t('popup.translationCount', {count: draft.count})"
      >{{ t('popup.translationCount', {count: draft.count}) }}</span>

      <a
        class="fr-qp-opensource"
        href="https://github.com/Bistutu/FluentRead"
        target="_blank"
        rel="noopener noreferrer"
        data-testid="qp-open-source"
        :aria-label="t('popup.openSourceProject')"
        :title="t('popup.openSourceProject')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 .3a12 12 0 0 0-3.79 23.39c.6.11.82-.26.82-.58v-2.26c-3.34.73-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.09-.75.08-.74.08-.74 1.2.08 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5.99.11-.77.42-1.3.76-1.6-2.67-.3-5.47-1.34-5.47-5.95 0-1.31.47-2.38 1.24-3.22-.12-.3-.54-1.52.12-3.17 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.65.24 2.87.12 3.17.77.84 1.24 1.91 1.24 3.22 0 4.62-2.81 5.65-5.49 5.95.43.37.81 1.1.81 2.22v3.29c0 .32.22.69.83.57A12 12 0 0 0 12 .3" />
        </svg>
        <span>{{ t('popup.openSourceProject') }}</span>
        <span class="fr-qp-external-mark" aria-hidden="true">↗</span>
      </a>

      <button
        type="button"
        class="fr-qp-clear-btn"
        data-testid="qp-clear-cache"
        :disabled="cacheStatus === 'busy'"
        @click="handleClearCache"
      >
        {{ cacheStatus === 'busy'
          ? t('popup.clearingCache')
          : cacheStatus === 'done'
            ? t('userscript.quickPanel.cacheCleared')
            : t('popup.clearCache') }}
      </button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, onScopeDispose, reactive, ref, shallowRef} from 'vue';
import browser from 'webextension-polyfill';
import {
  customModelString,
  getMultilingualTargetLanguageLabel,
  models,
  options,
  resolveConfiguredModel,
  services,
  servicesType,
} from '@/src/core/config/catalog';
import {getCompositeTranslationProvider, withCompositeTranslationServiceOptions} from '@/src/core/config/compositeTranslation';
import {getCustomOpenAIProvider, isCustomOpenAIProviderId, withCustomOpenAIServiceOptions} from '@/src/core/config/customOpenAI';
import {featureServiceDefinitions, getFeatureService} from '@/src/core/config/featureServices';
import {getInterfaceSkinOption} from '@/src/core/config/interfaceAppearance';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {enabledQuickTranslationProfiles} from '@/src/core/config/quickTranslation';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {parseHotkey, resolveConfiguredHotkey} from '@/src/core/hotkey';
import {
  findBestSiteRuleMatch,
  isExtensionDisabledOnSite,
  normalizeAlwaysTranslateDomains,
  normalizeDisabledExtensionDomains,
  normalizeNeverAutoTranslateDomains,
  normalizeSiteHostname,
  resolveSiteAutoTranslateState,
} from '@/src/core/site-rules/domain';
import {subscribeFullPageTranslationProgress} from '@/src/features/full-page-translation/public';
import {config as runtimeConfig, configReady, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {filterAvailableTranslationServices, isTranslationServiceAvailable} from '@/src/services/translation/capabilities';
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {localizeServiceOptions, useUiI18n} from '@/src/ui/i18n';
import {resolveRuntimeInterfaceSkin} from '@/src/ui/interfaceAppearance';
import {popupQuickFeatureIconPaths} from '@/src/ui/popupQuickFeatureIcons';
import {searchServiceOptions, splitServiceChoices, type ServiceSearchOption} from '@/src/ui/view-model/serviceCatalog';
import {getUserscriptPageStateBridge} from './pageState';

const props = withDefaults(defineProps<{
  layoutMode?: 'anchored' | 'sheet';
  layoutState?: {layoutMode: 'anchored' | 'sheet'};
  onClose?: (restoreFocus?: boolean) => void;
  onOpenOptions?: (options?: {section?: string; service?: string}) => void;
  onStartSectionTranslation?: () => void;
  onTogglePageTranslation?: () => Promise<{success?: boolean; error?: string} | void> | {success?: boolean; error?: string} | void;
}>(), {
  layoutMode: 'anchored',
});

const {language, t, translateLegacy} = useUiI18n();
const iconUrl = globalThis.__FLUENTREAD_ICON_DATA__ || '';
const appVersion = (typeof process !== 'undefined' ? process.env.VUE_APP_VERSION : undefined) || '0.0.44';
const isSheet = computed(() => (props.layoutState?.layoutMode ?? props.layoutMode) === 'sheet');

const panelRoot = shallowRef<HTMLElement | null>(null);
const fromTriggerRef = shallowRef<HTMLButtonElement | null>(null);
const toTriggerRef = shallowRef<HTMLButtonElement | null>(null);
const serviceTriggerRef = shallowRef<HTMLButtonElement | null>(null);
const pickerSearchInput = shallowRef<HTMLInputElement | null>(null);

const draft = reactive<Config>(normalizeConfig(runtimeConfig));
const pageState = reactive({
  domain: (typeof window !== 'undefined' ? normalizeSiteHostname(window.location.href) : '') || null,
  fullPageActive: false,
});

const activePicker = ref<null | 'service' | 'from' | 'to'>(null);
const serviceQuery = ref('');
const langQuery = ref('');
const moreServicesOpen = ref(false);
const translateBusy = ref(false);
const inlineError = ref('');
const cacheStatus = ref<'idle' | 'busy' | 'done'>('idle');
let cacheResetTimer: ReturnType<typeof setTimeout> | null = null;
let rememberedHoverHotkey = runtimeConfig.hotkey && runtimeConfig.hotkey !== 'none' ? runtimeConfig.hotkey : 'Control';
let rememberedSelectionMode: 'bilingual' | 'translation-only' = runtimeConfig.selectionTranslatorMode === 'translation-only' ? 'translation-only' : 'bilingual';
let rememberedInputTrigger = runtimeConfig.inputBoxTranslationTrigger && runtimeConfig.inputBoxTranslationTrigger !== 'disabled'
  ? runtimeConfig.inputBoxTranslationTrigger
  : 'triple_space';

const systemThemeMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;
const systemDark = ref(Boolean(systemThemeMedia?.matches));
function handleSystemThemeChange(event: MediaQueryListEvent): void {
  systemDark.value = event.matches;
}

const activeSkin = computed(() => getInterfaceSkinOption(
  resolveRuntimeInterfaceSkin(draft.interfaceSkin, draft.interfaceSkinMode),
));
const isDark = computed(() => {
  if (activeSkin.value.toneMode === 'dark') return true;
  if (draft.theme === 'dark') return true;
  if (draft.theme === 'light') return false;
  return systemDark.value;
});
const skinCssVars = computed((): Record<string, string> => {
  const skin = activeSkin.value;
  if (skin.kind === 'default') return {};
  const palette = isDark.value ? skin.preview.dark : skin.preview.light;
  return {
    '--qp-shell-bg': palette.canvas,
    '--qp-surface': palette.surface,
    '--qp-surface-soft': palette.surfaceSoft,
    '--qp-line': palette.border,
    '--qp-ink': palette.ink,
    '--qp-muted': palette.muted,
    '--qp-brand': palette.accent,
    '--qp-brand-strong': palette.accent,
    '--qp-brand-soft': palette.iconBg,
    '--qp-icon-fg': palette.iconFg,
    '--qp-action-bg': palette.actionBg,
    '--qp-action-bg-hover': palette.actionBg,
    '--qp-action-ink': palette.actionInk,
  };
});

function syncFromRuntime(): void {
  Object.assign(draft, normalizeConfig(runtimeConfig));
  if (draft.hotkey && draft.hotkey !== 'none') rememberedHoverHotkey = draft.hotkey;
  if (draft.selectionTranslatorMode === 'bilingual' || draft.selectionTranslatorMode === 'translation-only') {
    rememberedSelectionMode = draft.selectionTranslatorMode;
  }
  if (draft.inputBoxTranslationTrigger && draft.inputBoxTranslationTrigger !== 'disabled') {
    rememberedInputTrigger = draft.inputBoxTranslationTrigger;
  }
  const snapshot = getUserscriptPageStateBridge()?.readPageState();
  if (snapshot) {
    pageState.domain = snapshot.domain;
    pageState.fullPageActive = snapshot.fullPageActive;
  } else if (typeof window !== 'undefined') {
    pageState.domain = normalizeSiteHostname(window.location.href) || null;
  }
}

const isPaused = computed(() => draft.on === false);
const currentHref = () => (typeof window !== 'undefined' ? window.location.href : '');
const currentSiteTarget = () => currentHref() || pageState.domain || '';
const isSiteDisabled = computed(() => Boolean(pageState.domain) && isExtensionDisabledOnSite(currentSiteTarget(), draft.disabledExtensionDomains));
const isAlwaysTranslateCurrentSite = computed(() => Boolean(pageState.domain) && resolveSiteAutoTranslateState(currentSiteTarget(), {
  on: true,
  autoTranslate: draft.autoTranslate === true,
  alwaysTranslateDomains: draft.alwaysTranslateDomains,
  neverAutoTranslateDomains: draft.neverAutoTranslateDomains,
  disabledExtensionDomains: [],
}).shouldAutoTranslate);

const statusKind = computed<'active' | 'paused' | 'disabled'>(() => (
  isPaused.value ? 'paused' : isSiteDisabled.value ? 'disabled' : 'active'
));
const statusLabel = computed(() => (
  statusKind.value === 'paused'
    ? t('userscript.quickPanel.statusPaused')
    : statusKind.value === 'disabled'
      ? t('userscript.quickPanel.statusSiteDisabled')
      : `v${appVersion}`
));

const sendMessage = () => browser.runtime.sendMessage.bind(browser.runtime);

async function applyPatch(patch: Partial<Config>): Promise<boolean> {
  inlineError.value = '';
  Object.assign(draft, patch);
  try {
    await requestConfigPatch(patch, sendMessage());
    syncFromRuntime();
    return true;
  } catch (error) {
    syncFromRuntime();
    inlineError.value = error instanceof Error ? error.message : translateLegacy('保存设置失败');
    return false;
  }
}

// Language pickers (clean single-line display in triggers matching PopupLanguageSelect.vue)
const sourceLanguageOptions = computed(() => options.from.map((item) => ({
  value: item.value,
  label: item.value === 'auto'
    ? translateLegacy(item.label)
    : getMultilingualTargetLanguageLabel(item.value, item.label, language.value),
})));
const targetLanguageOptions = computed(() => options.to.map((item) => ({
  value: item.value,
  label: getMultilingualTargetLanguageLabel(item.value, item.label, language.value),
})));
const sourceLanguageLabel = computed(() => sourceLanguageOptions.value.find((item) => item.value === draft.from)?.label || draft.from);
const targetLanguageLabel = computed(() => targetLanguageOptions.value.find((item) => item.value === draft.to)?.label || draft.to);
const sourceLanguageShortLabel = computed(() => sourceLanguageLabel.value.split(' / ')[0] || sourceLanguageLabel.value);
const targetLanguageShortLabel = computed(() => targetLanguageLabel.value.split(' / ')[0] || targetLanguageLabel.value);
const canSwapLanguages = computed(() => draft.from !== 'auto' && options.from.some((item) => item.value === draft.to) && options.to.some((item) => item.value === draft.from));

const filteredLanguageOptions = computed(() => {
  const list = activePicker.value === 'from' ? sourceLanguageOptions.value : targetLanguageOptions.value;
  const q = langQuery.value.toLocaleLowerCase();
  if (!q) return list;
  return list.filter((item) => item.label.toLocaleLowerCase().includes(q) || item.value.toLocaleLowerCase().includes(q));
});

async function selectLanguage(kind: 'from' | 'to', value: string): Promise<void> {
  closePicker(true);
  await applyPatch(kind === 'from' ? {from: value} : {to: value});
}

async function handleSwapLanguages(): Promise<void> {
  if (!canSwapLanguages.value) return;
  await applyPatch({from: draft.to, to: draft.from});
}

// Service catalog (strictly userscript-supported & enabled)
const localizedServiceOptions = computed(() => localizeServiceOptions(
  withCompositeTranslationServiceOptions(
    withCustomOpenAIServiceOptions(options.services, draft.customOpenAIProviders),
    draft.compositeTranslationProviders,
  ),
  [...draft.customOpenAIProviders, ...draft.compositeTranslationProviders],
  translateLegacy,
));

const availableServiceOptions = computed(() => filterAvailableTranslationServices(localizedServiceOptions.value)
  .filter((option) => !option.disabled
    && !isTranslationServiceDisabled(draft.disabledTranslationServices, option.value)
    && isTranslationServiceAvailable(option.value)
    && (!isCustomOpenAIProviderId(option.value) || Boolean(getCustomOpenAIProvider(draft.customOpenAIProviders, option.value)))));

const serviceLabelMap = computed(() => {
  const map = new Map<string, string>();
  for (const option of localizedServiceOptions.value) {
    if (!map.has(option.value)) map.set(option.value, option.label);
  }
  return map;
});

const currentServiceLabel = computed(() => serviceLabelMap.value.get(draft.service)
  || getCompositeTranslationProvider(draft.compositeTranslationProviders, draft.service)?.name
  || draft.service);

const currentServiceModel = computed(() => (
  servicesType.isUseModel(draft.service)
    ? resolveConfiguredModel(draft.model[draft.service], draft.customModel[draft.service])
    : ''
));

const currentServiceMissingCredential = computed(() => {
  const message = getMissingCredentialMessage(draft.service, draft, currentServiceModel.value);
  return message ? translateLegacy(message) : '';
});

// Overlapping service avatars on the provider strip (matches PopupApp.vue)
const USERSCRIPT_FEATURE_IDS = new Set(['hover', 'selection', 'input', 'reading']);
const assignedProviders = computed(() => {
  const seen = new Set<string>();
  const list: string[] = [];
  const push = (service: string | undefined) => {
    if (!service || seen.has(service) || !isTranslationServiceAvailable(service)) return;
    seen.add(service);
    list.push(service);
  };
  push(draft.service);
  for (const feature of featureServiceDefinitions) {
    if (!USERSCRIPT_FEATURE_IDS.has(feature.id)) continue;
    push(getFeatureService(draft, feature) || draft.service);
  }
  for (const profile of enabledQuickTranslationProfiles(draft.quickTranslationProfiles)) {
    push(profile.service);
  }
  return list;
});

const previewProviders = computed(() => {
  const list = [...assignedProviders.value];
  const fallbackPool = [
    ...(draft.freeTranslationOrder || []),
    services.microsoft,
    services.bilibili,
    services.deepseek,
    services.google,
  ];
  for (const service of fallbackPool) {
    if (list.length >= 3) break;
    if (!list.includes(service) && isTranslationServiceAvailable(service) && !isTranslationServiceDisabled(draft.disabledTranslationServices, service)) {
      list.push(service);
    }
  }
  return list;
});

const visiblePreviewProviders = computed(() => (
  assignedProviders.value.length > 4
    ? assignedProviders.value.slice(0, 3)
    : previewProviders.value.slice(0, 4)
));
const overflowProviderCount = computed(() => (
  assignedProviders.value.length > 4 ? assignedProviders.value.length - 3 : 0
));
const providerSummaryTitle = computed(() => [
  currentServiceLabel.value,
  currentServiceModel.value ? t('featureServices.configuredModel', {model: currentServiceModel.value}) : '',
].filter(Boolean).join('\n'));

const searchableModels = computed(() => {
  const merged = new Map<string, readonly string[]>(models);
  const serviceIds = new Set([
    ...Object.keys(draft.customModels || {}),
    ...Object.keys(draft.discoveredModels || {}),
  ]);
  serviceIds.forEach((service) => merged.set(service, [...new Set([
    ...(merged.get(service) || []).filter((model) => model !== customModelString),
    ...(draft.discoveredModels?.[service] || []),
    ...(draft.customModels?.[service] || []),
  ])]));
  draft.customOpenAIProviders.forEach((provider) => merged.set(provider.id, [...new Set([
    ...provider.models,
    ...(draft.discoveredModels?.[provider.id] || []),
  ])]));
  return merged;
});

const filteredServiceChoices = computed(() => searchServiceOptions(
  availableServiceOptions.value,
  serviceQuery.value,
  searchableModels.value,
  draft.model,
  draft.customModel,
));

function hasSavedCredential(service: string): boolean {
  return Boolean(
    draft.token[service]?.trim()
    || (service === services.youdao && draft.youdaoAppKey?.trim())
    || (servicesType.isTencent(service) && draft.tencentSecretId?.trim()),
  );
}

const configuredServiceSet = computed(() => {
  const result = new Set<string>([draft.service].filter(Boolean));
  for (const option of availableServiceOptions.value) {
    if (hasSavedCredential(option.value) && !getMissingCredentialMessage(option.value, draft)) {
      result.add(option.value);
    }
  }
  return result;
});

const needsSetupServiceSet = computed(() => new Set(
  availableServiceOptions.value
    .filter((option) => Boolean(getMissingCredentialMessage(option.value, draft)))
    .map((option) => option.value),
));

const splitServices = computed(() => splitServiceChoices(filteredServiceChoices.value, {
  configured: configuredServiceSet.value,
  needsSetup: needsSetupServiceSet.value,
  selected: draft.service,
}));
const moreServiceChoices = computed(() => splitServices.value.more);

function describeServiceChoice(option: ServiceSearchOption): {note: string; needsSetup: boolean} {
  if (option.matchingModels.length) return {note: option.matchingModels.join(' · '), needsSetup: false};
  if (needsSetupServiceSet.value.has(option.value)) return {note: t('featureServices.needsSetup'), needsSetup: true};
  const model = servicesType.isUseModel(option.value) && configuredServiceSet.value.has(option.value)
    ? resolveConfiguredModel(draft.model[option.value], draft.customModel[option.value])
    : '';
  return {note: model || '', needsSetup: false};
}

const serviceCategories = [
  {id: 'machine', label: 'translationCenter.machine', match: (service: string) => !servicesType.isCloudVendor(service) && !servicesType.isAI(service)},
  {id: 'cloud', label: 'translationCenter.cloud', match: (service: string) => servicesType.isCloudVendor(service)},
  {id: 'ai', label: 'translationCenter.ai', match: (service: string) => servicesType.isAI(service)},
] as const;

const serviceChoiceGroups = computed(() => {
  const decorate = (items: readonly ServiceSearchOption[]) => items.map((item) => ({...item, ...describeServiceChoice(item)}));
  if (serviceQuery.value.trim()) {
    return [{id: 'search', label: t('popup.providers.title'), toggle: false, items: decorate(filteredServiceChoices.value)}];
  }
  const more = serviceCategories.map((category) => ({
    id: category.id,
    label: t(category.label),
    toggle: false,
    items: moreServicesOpen.value ? decorate(moreServiceChoices.value.filter((option) => category.match(option.value))) : [],
  }));
  if (moreServiceChoices.value.length) more[0].toggle = true;
  return [{id: 'common', label: t('popup.commonServices'), toggle: false, items: decorate(splitServices.value.common)}, ...more];
});

async function selectService(service: string): Promise<void> {
  closePicker(true);
  if (service === draft.service) return;
  await applyPatch({service});
}

function openPicker(kind: 'service' | 'from' | 'to'): void {
  activePicker.value = kind;
  serviceQuery.value = '';
  langQuery.value = '';
  moreServicesOpen.value = false;
  void nextTick(() => pickerSearchInput.value?.focus({preventScroll: true}));
}

function closePicker(restoreTriggerFocus = false): void {
  const previous = activePicker.value;
  if (!previous) return;
  activePicker.value = null;
  serviceQuery.value = '';
  langQuery.value = '';
  if (restoreTriggerFocus) {
    void nextTick(() => {
      const target = previous === 'service'
        ? serviceTriggerRef.value
        : previous === 'from'
          ? fromTriggerRef.value
          : toTriggerRef.value;
      target?.focus({preventScroll: true});
    });
  }
}

// Primary Translate Button Label (matches PopupApp.vue compact label + shortcut)
const pageTranslationHotkey = computed(() => {
  const shortcut = resolveConfiguredHotkey(draft.floatingBallHotkey, draft.customFloatingBallHotkey);
  if (!shortcut || shortcut === 'none') return '';
  let displayName = parseHotkey(shortcut).displayName;
  if (typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/u.test(navigator.platform || '')) {
    displayName = displayName.replace(/Control(?=\+)/gu, '⌃').replace(/Option(?=\+)/gu, '⌥')
      .replace(/Shift(?=\+)/gu, '⇧').replace(/Cmd(?=\+)/gu, '⌘');
  }
  return displayName.replace(/Pageup$/u, 'PgUp').replace(/Pagedown$/u, 'PgDn');
});

const pageTranslationButtonLabel = computed(() => {
  if (pageState.fullPageActive) return t('userscript.quickPanel.restorePage');
  const shortcut = pageTranslationHotkey.value;
  if (!shortcut || shortcut.length > 10) return t('userscript.quickPanel.translatePage');
  if (language.value === 'zh-CN') return `翻译（${shortcut}）`;
  if (language.value === 'zh-TW') return `翻譯（${shortcut}）`;
  return `${t('translationCenter.start')} (${shortcut})`;
});

const pageTranslationTitle = computed(() => {
  const base = pageState.fullPageActive
    ? t('userscript.quickPanel.restorePage')
    : t('userscript.quickPanel.translatePage');
  return pageTranslationHotkey.value ? `${base} · ${pageTranslationHotkey.value}` : base;
});

// Display Mode Toggle & Site Rules
const displayModeActionLabel = computed(() => (
  draft.display === 1
    ? t('userscript.quickPanel.translationOnly')
    : t('userscript.quickPanel.bilingual')
));
const displayModeTooltip = computed(() => (
  draft.display === 1
    ? `${t('userscript.quickPanel.bilingual')} → ${t('userscript.quickPanel.translationOnly')}`
    : `${t('userscript.quickPanel.translationOnly')} → ${t('userscript.quickPanel.bilingual')}`
));

async function toggleDisplayMode(): Promise<void> {
  if (isPaused.value) return;
  await applyPatch({display: draft.display === 1 ? 0 : 1});
}

async function toggleAlwaysTranslateSite(): Promise<void> {
  const domain = pageState.domain;
  if (!domain || isSiteDisabled.value || isPaused.value) return;
  const target = currentSiteTarget();
  const alwaysList = normalizeAlwaysTranslateDomains(draft.alwaysTranslateDomains);
  const neverList = normalizeNeverAutoTranslateDomains(draft.neverAutoTranslateDomains);
  const disabledList = normalizeDisabledExtensionDomains(draft.disabledExtensionDomains);
  if (isAlwaysTranslateCurrentSite.value) {
    const nextAlways = alwaysList.filter((item) => item !== domain);
    const stillAuto = resolveSiteAutoTranslateState(target, {
      on: true,
      autoTranslate: draft.autoTranslate === true,
      alwaysTranslateDomains: nextAlways,
      neverAutoTranslateDomains: neverList,
      disabledExtensionDomains: [],
    }).shouldAutoTranslate;
    const patch: Partial<Config> = {};
    if (nextAlways.length !== alwaysList.length) patch.alwaysTranslateDomains = nextAlways;
    if (stillAuto) {
      patch.neverAutoTranslateDomains = neverList.includes(domain) ? neverList : [...neverList, domain];
    }
    if (Object.keys(patch).length > 0) await applyPatch(patch);
  } else {
    const nextNever = neverList.filter((item) => item !== domain);
    const autoAfterUnexclude = resolveSiteAutoTranslateState(target, {
      on: true,
      autoTranslate: draft.autoTranslate === true,
      alwaysTranslateDomains: alwaysList,
      neverAutoTranslateDomains: nextNever,
      disabledExtensionDomains: [],
    }).shouldAutoTranslate;
    const patch: Partial<Config> = {
      disabledExtensionDomains: disabledList.filter((item) => item !== domain),
    };
    if (nextNever.length !== neverList.length) patch.neverAutoTranslateDomains = nextNever;
    if (!autoAfterUnexclude) {
      patch.alwaysTranslateDomains = alwaysList.includes(domain) ? alwaysList : [...alwaysList, domain];
    }
    await applyPatch(patch);
  }
}

async function toggleDisableSite(): Promise<void> {
  const domain = pageState.domain;
  if (!domain || isPaused.value) return;
  const disabledList = normalizeDisabledExtensionDomains(draft.disabledExtensionDomains);
  const alwaysList = normalizeAlwaysTranslateDomains(draft.alwaysTranslateDomains);
  const matched = findBestSiteRuleMatch(currentSiteTarget(), disabledList);
  if (matched) {
    await applyPatch({disabledExtensionDomains: disabledList.filter((item) => item !== matched.pattern)});
  } else {
    await applyPatch({
      disabledExtensionDomains: [...disabledList, domain],
      alwaysTranslateDomains: alwaysList.filter((item) => item !== domain),
    });
  }
}

// Quick Feature Toggles (Balanced 2x2)
const hoverEnabled = computed(() => Boolean(draft.hotkey) && draft.hotkey !== 'none');
const hoverHotkeyBadge = computed(() => {
  if (!hoverEnabled.value) return t('userscript.quickPanel.off');
  const map: Record<string, string> = {
    Control: 'Ctrl',
    Alt: 'Alt',
    Shift: 'Shift',
    Backquote: '`',
    none: t('userscript.quickPanel.off'),
  };
  if (draft.hotkey === 'custom') return draft.customHotkey || 'Custom';
  return map[draft.hotkey] || draft.hotkey;
});

const selectionEnabled = computed(() => draft.disableSelectionTranslator !== true && draft.selectionTranslatorMode !== 'disabled');
const selectionSubtitle = computed(() => {
  if (!selectionEnabled.value) return t('userscript.quickPanel.off');
  if (draft.selectionTranslatorTrigger === 'contextMenu') return t('selectionTrigger.contextMenu');
  const found = options.selectionTranslatorTriggers.find((item) => item.value === draft.selectionTranslatorTrigger);
  return translateLegacy(found?.label || '显示图标');
});

const inputEnabled = computed(() => draft.inputBoxTranslationTrigger !== 'disabled');
const inputSubtitle = computed(() => {
  if (!inputEnabled.value) return t('userscript.quickPanel.off');
  const found = options.inputBoxTranslationTrigger.find((item) => item.value === draft.inputBoxTranslationTrigger);
  return found ? translateLegacy(found.label) : t('userscript.quickPanel.on');
});

const showAiContextToggle = computed(() => servicesType.isAI(draft.service) || isCustomOpenAIProviderId(draft.service));

async function toggleHover(): Promise<void> {
  if (isPaused.value) return;
  if (hoverEnabled.value) {
    rememberedHoverHotkey = draft.hotkey;
    await applyPatch({hotkey: 'none'});
  } else {
    await applyPatch({hotkey: rememberedHoverHotkey || 'Control'});
  }
}

async function toggleSelection(): Promise<void> {
  if (isPaused.value) return;
  if (selectionEnabled.value) {
    if (draft.selectionTranslatorMode === 'bilingual' || draft.selectionTranslatorMode === 'translation-only') {
      rememberedSelectionMode = draft.selectionTranslatorMode;
    }
    await applyPatch({disableSelectionTranslator: true, selectionTranslatorMode: 'disabled'});
  } else {
    await applyPatch({disableSelectionTranslator: false, selectionTranslatorMode: rememberedSelectionMode});
  }
}

async function toggleInputTranslation(): Promise<void> {
  if (isPaused.value) return;
  if (inputEnabled.value) {
    rememberedInputTrigger = draft.inputBoxTranslationTrigger;
    await applyPatch({inputBoxTranslationTrigger: 'disabled'});
  } else {
    await applyPatch({inputBoxTranslationTrigger: rememberedInputTrigger || 'triple_space'});
  }
}

async function toggleAiContext(): Promise<void> {
  if (isPaused.value) return;
  await applyPatch({enableAIContext: !draft.enableAIContext});
}

function handleOpenTranslationCenter(): void {
  if (isPaused.value) return;
  handleOpenFullSettings({section: 'settings-translation-center'});
}

// Primary Actions & Footer
async function handleTogglePageTranslation(): Promise<void> {
  if (translateBusy.value || isPaused.value || isSiteDisabled.value) return;
  inlineError.value = '';
  translateBusy.value = true;
  try {
    const result = props.onTogglePageTranslation
      ? await props.onTogglePageTranslation()
      : await browser.runtime.sendMessage({type: 'userscriptTogglePageTranslation'}) as {success?: boolean; error?: string} | undefined;
    syncFromRuntime();
    if (result && result.success === false) {
      inlineError.value = result.error || translateLegacy('翻译操作失败');
    }
  } catch (error) {
    inlineError.value = error instanceof Error ? error.message : translateLegacy('翻译操作失败');
  } finally {
    translateBusy.value = false;
  }
}

function handleStartSectionTranslation(): void {
  if (isPaused.value || isSiteDisabled.value || translateBusy.value) return;
  props.onClose?.(false);
  if (props.onStartSectionTranslation) {
    props.onStartSectionTranslation();
  } else {
    void browser.runtime.sendMessage({type: 'userscriptStartSectionTranslation'}).catch(() => undefined);
  }
}

function handleOpenFullSettings(optionsArg?: {section?: string; service?: string}): void {
  props.onClose?.(false);
  if (props.onOpenOptions) {
    props.onOpenOptions(optionsArg);
  } else {
    void browser.runtime.sendMessage({
      type: 'openOptionsPage',
      ...(optionsArg?.section ? {section: optionsArg.section} : {}),
      ...(optionsArg?.service ? {service: optionsArg.service} : {}),
    }).catch(() => undefined);
  }
}

function handleConfigureCurrentService(): void {
  handleOpenFullSettings({section: 'settings-services', service: draft.service});
}

function handleClose(restoreFocus = true): void {
  props.onClose?.(restoreFocus);
}

async function handleClearCache(): Promise<void> {
  if (cacheStatus.value === 'busy') return;
  inlineError.value = '';
  cacheStatus.value = 'busy';
  try {
    const response = await browser.runtime.sendMessage({type: 'clearTranslationCache'}) as {success?: boolean} | undefined;
    if (response?.success === false) {
      cacheStatus.value = 'idle';
      inlineError.value = t('userscript.cacheClearFailedNotice');
      return;
    }
    cacheStatus.value = 'done';
    if (cacheResetTimer) clearTimeout(cacheResetTimer);
    cacheResetTimer = setTimeout(() => {
      cacheStatus.value = 'idle';
      cacheResetTimer = null;
    }, 1800);
  } catch {
    cacheStatus.value = 'idle';
    inlineError.value = t('userscript.cacheClearFailedNotice');
  }
}

async function togglePause(): Promise<void> {
  await applyPatch({on: isPaused.value});
}

function handleEscape(): boolean {
  if (activePicker.value) {
    closePicker(true);
    return true;
  }
  return false;
}

function focusInitial(): void {
  panelRoot.value?.focus({preventScroll: true});
}

defineExpose({handleEscape, focusInitial});

let disposed = false;
let unsubscribeConfig: (() => void) | undefined;
let unsubscribeProgress: (() => void) | undefined;
function handleRouteChange(): void {
  syncFromRuntime();
}
function cleanupRuntimeSubscriptions(): void {
  const stopConfig = unsubscribeConfig;
  unsubscribeConfig = undefined;
  stopConfig?.();
  const stopProgress = unsubscribeProgress;
  unsubscribeProgress = undefined;
  stopProgress?.();
  document.removeEventListener('fluentread-route-change', handleRouteChange);
  systemThemeMedia?.removeEventListener?.('change', handleSystemThemeChange);
  if (cacheResetTimer) {
    clearTimeout(cacheResetTimer);
    cacheResetTimer = null;
  }
}
onMounted(() => {
  if (disposed || !panelRoot.value?.isConnected) return;
  syncFromRuntime();
  void configReady.then(() => {
    if (!disposed) syncFromRuntime();
  }).catch(() => undefined);
  unsubscribeConfig = subscribeConfig(() => syncFromRuntime());
  unsubscribeProgress = subscribeFullPageTranslationProgress((progress) => {
    pageState.fullPageActive = progress.active;
  });
  document.addEventListener('fluentread-route-change', handleRouteChange);
  systemThemeMedia?.addEventListener?.('change', handleSystemThemeChange);
});

onBeforeUnmount(() => {
  disposed = true;
  cleanupRuntimeSubscriptions();
});

onScopeDispose(() => {
  disposed = true;
  cleanupRuntimeSubscriptions();
});
</script>

<style scoped>
.fr-qp {
  --qp-shell-bg: var(--fr-color-surface, #ffffff);
  --qp-surface: var(--fr-color-surface, #ffffff);
  --qp-surface-soft: var(--fr-color-surface-soft, #f7f8fb);
  --qp-surface-hover: var(--fr-color-surface-hover, #eff1f6);
  --qp-line: var(--fr-color-line, #e7eaf1);
  --qp-line-strong: var(--fr-color-line-strong, #d2d7e2);
  --qp-ink: var(--fr-color-ink, #172033);
  --qp-muted: var(--fr-color-muted, #5d6678);
  --qp-brand: var(--fr-color-brand, #ef4776);
  --qp-brand-strong: var(--fr-color-brand-strong, #d4235a);
  --qp-brand-soft: var(--fr-color-brand-soft, #fff0f5);
  --qp-icon-fg: var(--qp-brand);
  --qp-action-bg: var(--fr-color-brand-action-gradient, linear-gradient(135deg, #f45686, #e53268));
  --qp-action-bg-hover: var(--fr-color-brand-action-gradient-hover, linear-gradient(135deg, #eb4677, #d6265c));
  --qp-action-ink: #ffffff;
  --qp-dot-active: #10b981;
  --qp-dot-active-ring: 0 0 0 3.5px rgba(16, 185, 129, 0.20);
  --qp-warning: var(--fr-warning, #8f5f16);
  --qp-warning-soft: var(--fr-warning-soft, #fff6e2);
  --qp-danger: var(--fr-danger, #b42348);
  --qp-danger-soft: var(--fr-danger-soft, #fff0f3);

  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  max-height: 100%;
  overflow: hidden;
  border: 1px solid var(--qp-line);
  border-radius: 16px;
  background: var(--qp-shell-bg);
  color: var(--qp-ink);
  font-family: var(--fr-font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  line-height: 1.4;
  box-shadow: var(--fr-shadow-lg, 0 18px 44px rgba(22, 27, 38, .16), 0 2px 8px rgba(22, 27, 38, .06));
  outline: none;
  color-scheme: light;
  -webkit-font-smoothing: antialiased;
}

.fr-qp *,
.fr-qp *::before,
.fr-qp *::after {
  box-sizing: border-box;
}

.fr-qp.is-dark {
  color-scheme: dark;
  --qp-shell-bg: #14171c;
  --qp-surface: #1c2028;
  --qp-surface-soft: #232833;
  --qp-surface-hover: #2b313e;
  --qp-line: #2f3542;
  --qp-line-strong: #434b5c;
  --qp-ink: #f1f3f7;
  --qp-muted: #a5aebf;
  --qp-brand: #f46590;
  --qp-brand-strong: #ff85ab;
  --qp-brand-soft: rgba(244, 101, 144, .16);
  --qp-icon-fg: #f46590;
  --qp-action-bg: linear-gradient(135deg, #f35484, #df2e63);
  --qp-action-bg-hover: linear-gradient(135deg, #f66591, #e83b6e);
  --qp-action-ink: #ffffff;
  --qp-dot-active: #34d399;
  --qp-dot-active-ring: 0 0 0 3.5px rgba(52, 211, 153, 0.22);
  --qp-warning: #ebca84;
  --qp-warning-soft: #382e1d;
  --qp-danger: #f5a3b8;
  --qp-danger-soft: #3b2029;
  box-shadow: 0 22px 52px rgba(0, 0, 0, .52), 0 4px 12px rgba(0, 0, 0, .28);
}

.fr-qp.is-sheet {
  border-bottom: 0;
  border-radius: 20px 20px 0 0;
  overscroll-behavior: contain;
}

.fr-qp-sheet-handle {
  display: flex;
  justify-content: center;
  padding: 8px 0 2px;
}

.fr-qp-sheet-handle span {
  width: 36px;
  height: 4px;
  border-radius: 999px;
  background: var(--qp-line-strong);
}

button {
  font: inherit;
  color: inherit;
  cursor: pointer;
}

button:focus-visible,
input:focus-visible,
a:focus-visible {
  outline: 2px solid var(--qp-brand-strong);
  outline-offset: 2px;
}

/* 1. Header */
.fr-qp-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px 10px;
  flex: none;
}

.fr-qp-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1 1 auto;
}

.fr-qp-logo,
.fr-qp-logo-fallback {
  display: block;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  flex: none;
  overflow: hidden;
}

.fr-qp-logo-fallback svg {
  display: block;
  width: 100%;
  height: 100%;
}

.fr-qp-brand-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}

.fr-qp-title {
  font-size: 15px;
  font-weight: 650;
  line-height: 1.25;
  color: var(--qp-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-qp-status {
  display: block;
  font-size: 11.5px;
  line-height: 1.25;
  color: var(--qp-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-qp-status[data-state="paused"] {
  color: var(--qp-warning);
  font-weight: 550;
}

.fr-qp-status[data-state="disabled"] {
  color: var(--qp-danger);
  font-weight: 550;
}

.fr-qp-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.fr-qp-header-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--qp-line);
  border-radius: 9px;
  background: var(--qp-surface);
  color: var(--qp-ink);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition: border-color 120ms ease, color 120ms ease, background-color 120ms ease, transform 120ms ease;
}

.fr-qp-header-btn svg {
  width: 15px;
  height: 15px;
  flex: none;
}

.fr-qp-header-btn:hover {
  border-color: color-mix(in srgb, var(--qp-brand) 38%, var(--qp-line));
  color: var(--qp-brand-strong);
  background: var(--qp-brand-soft);
}

.fr-qp-header-btn:active {
  transform: scale(0.97);
}

.fr-qp-pause-btn {
  color: var(--qp-muted);
}

.fr-qp-pause-btn.is-paused {
  border-color: color-mix(in srgb, var(--qp-brand) 42%, var(--qp-line));
  background: var(--qp-brand-soft);
  color: var(--qp-brand-strong);
  font-weight: 600;
}

.fr-qp-close-btn {
  display: grid;
  place-items: center;
  width: 30px;
  height: 32px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--qp-muted);
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.fr-qp-close-btn svg {
  width: 14px;
  height: 14px;
}

.fr-qp-close-btn:hover {
  background: var(--qp-surface-soft);
  color: var(--qp-ink);
}

/* Body container */
.fr-qp-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 14px 10px;
  overflow-y: auto;
  overscroll-behavior: contain;
  flex: 1 1 auto;
  min-height: 0;
}

/* 2. Hero Card */
.fr-qp-hero-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--qp-line);
  border-radius: 16px;
  background: var(--qp-surface);
  box-shadow: 0 1px 3px rgba(23, 32, 51, .04);
}

.fr-qp.is-dark .fr-qp-hero-card {
  box-shadow: 0 1px 3px rgba(0, 0, 0, .24);
}

/* Row 1: Language Pair */
.fr-qp-lang-pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 20px minmax(0, 1fr);
  align-items: end;
  gap: 6px;
}

.fr-qp-lang-field {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.fr-qp-field-label {
  display: block;
  margin: 0 0 5px 2px;
  color: var(--qp-muted);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.25;
}

.fr-qp-lang-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 0 10px;
  border: 1px solid var(--qp-line);
  border-radius: 10px;
  background: var(--qp-surface-soft);
  color: var(--qp-ink);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  transition: border-color 120ms ease, background-color 120ms ease;
}

.fr-qp-lang-trigger:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--qp-brand) 42%, var(--qp-line));
}

.fr-qp-lang-trigger:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.fr-qp-lang-val {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-qp-select-chevron {
  width: 15px;
  height: 15px;
  flex: none;
  color: var(--qp-muted);
}

.fr-qp-arrow-btn {
  display: grid;
  place-items: center;
  width: 20px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--qp-muted);
  font-size: 13px;
  transition: background-color 120ms ease, color 120ms ease;
}

.fr-qp-arrow-btn:hover:not(:disabled) {
  background: var(--qp-surface-soft);
  color: var(--qp-ink);
}

.fr-qp-arrow-btn:disabled {
  opacity: 0.7;
  cursor: default;
}

/* Row 2: Provider Summary Strip */
.fr-qp-provider-strip {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.fr-qp-provider-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 46px;
  padding: 7px 10px 7px 12px;
  border: 1px solid var(--qp-line);
  border-radius: 12px;
  background: var(--qp-surface-soft);
  color: var(--qp-ink);
  text-align: left;
  transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
}

.fr-qp-provider-summary:hover {
  border-color: color-mix(in srgb, var(--qp-brand) 42%, var(--qp-line));
  background: var(--qp-brand-soft);
  color: var(--qp-brand-strong);
}

.fr-qp-provider-copy {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.fr-qp-provider-heading {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.fr-qp-provider-heading > small {
  flex: none;
  color: var(--qp-muted);
  font-size: 12px;
  font-weight: 500;
}

.fr-qp-provider-heading > strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 650;
  color: inherit;
}

.fr-qp-provider-model {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--qp-muted);
  font-size: 11px;
  line-height: 1.3;
}

.fr-qp-provider-icons {
  display: flex;
  flex: none;
  align-items: center;
  padding-left: 7px;
}

.fr-qp-provider-avatar {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  margin-left: -7px;
  border: 2px solid var(--qp-surface);
  border-radius: 50%;
  overflow: hidden;
  background: var(--qp-surface);
}

.fr-qp-provider-avatar :deep(.service-brand-icon) {
  width: 100%;
  height: 100%;
  border-radius: 50%;
}

.fr-qp-provider-overflow {
  font-size: 10px;
  font-weight: 600;
  color: var(--qp-muted);
  background: var(--qp-surface-hover);
  font-variant-numeric: tabular-nums;
}

.fr-qp-provider-chevron {
  margin-left: 6px;
  font-size: 19px;
  line-height: 1;
  color: var(--qp-muted);
}

.fr-qp-credential-warning {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--qp-warning) 30%, var(--qp-line));
  border-radius: 10px;
  background: var(--qp-warning-soft);
  color: var(--qp-warning);
  font-size: 11.5px;
  line-height: 1.45;
}

.fr-qp-credential-copy {
  min-width: 0;
  flex: 1 1 auto;
}

.fr-qp-credential-copy strong {
  margin-right: 4px;
  font-weight: 700;
}

.fr-qp-configure-link {
  flex: none;
  padding: 2px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--qp-warning);
  font-size: 11.5px;
  font-weight: 700;
  text-decoration: underline;
  white-space: nowrap;
}

.fr-qp-configure-link:hover {
  background: color-mix(in srgb, var(--qp-warning) 12%, transparent);
}

/* Row 3: Primary CTA + Section Translate */
.fr-qp-cta-row {
  display: flex;
  align-items: stretch;
  gap: 8px;
}

.fr-qp-primary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  flex: 1 1 0;
  min-width: 0;
  min-height: 46px;
  padding: 8px 14px;
  border: 1px solid transparent;
  border-radius: 12px;
  background: var(--qp-action-bg);
  color: var(--qp-action-ink);
  font-size: 14px;
  font-weight: 650;
  letter-spacing: 0.01em;
  box-shadow: 0 4px 12px rgba(233, 50, 103, .20);
  transition: background 120ms ease, border-color 120ms ease, box-shadow 120ms ease, transform 120ms ease, opacity 120ms ease;
}

.fr-qp-primary-btn:hover:not(:disabled) {
  background: var(--qp-action-bg-hover);
  box-shadow: 0 5px 14px rgba(220, 45, 99, .26);
}

.fr-qp-primary-btn:active:not(:disabled) {
  transform: scale(0.985);
}

.fr-qp-primary-btn.is-active {
  border-color: color-mix(in srgb, var(--qp-brand) 38%, var(--qp-line));
  background: var(--qp-brand-soft);
  color: var(--qp-brand-strong);
  box-shadow: none;
}

.fr-qp-primary-btn.is-active:hover:not(:disabled) {
  border-color: var(--qp-brand);
  background: color-mix(in srgb, var(--qp-brand) 14%, var(--qp-surface));
  box-shadow: none;
}

.fr-qp-primary-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.fr-qp-primary-btn[aria-busy="true"] {
  opacity: 0.8;
  cursor: wait;
}

.fr-qp-primary-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-qp-spinner {
  width: 15px;
  height: 15px;
  flex: none;
  border: 2px solid rgba(255, 255, 255, .45);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: fr-qp-spin 0.75s linear infinite;
}

@keyframes fr-qp-spin {
  to { transform: rotate(360deg); }
}

.fr-qp-section-btn {
  display: inline-flex;
  flex: none;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 56px;
  min-height: 46px;
  padding: 5px 8px;
  border: 1px solid var(--qp-line);
  border-radius: 12px;
  background: var(--qp-surface);
  color: var(--qp-ink);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.15;
  white-space: nowrap;
  transition: border-color 120ms ease, color 120ms ease, background-color 120ms ease, transform 120ms ease;
}

.fr-qp-section-btn svg {
  width: 16px;
  height: 16px;
  color: var(--qp-brand);
  flex: none;
}

.fr-qp-section-btn:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--qp-brand) 38%, var(--qp-line));
  color: var(--qp-brand-strong);
  background: var(--qp-brand-soft);
}

.fr-qp-section-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.fr-qp-section-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.fr-qp-inline-error {
  margin: 0;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--qp-danger-soft);
  color: var(--qp-danger);
  font-size: 12px;
  line-height: 1.4;
}

/* Row 4: Site Rules & Bilingual Icon Toggle (matches PopupSiteRule + PopupApp .translation-meta) */
.fr-qp-translation-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.fr-qp-site-rules {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}

.fr-qp-site-rule-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  min-height: 32px;
  padding: 0 9px;
  border: 1px solid color-mix(in srgb, var(--qp-brand) 24%, var(--qp-line));
  border-radius: 8px;
  background: var(--qp-surface);
  color: var(--qp-brand-strong);
  font-size: 11.5px;
  font-weight: 550;
  text-align: left;
  transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
}

.fr-qp-site-rule-btn > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-qp-site-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--qp-line-strong);
}

.fr-qp-site-rule-btn.is-on {
  border-color: color-mix(in srgb, var(--qp-brand) 42%, var(--qp-line));
  background: var(--qp-brand-soft);
}

.fr-qp-site-rule-btn.is-on .fr-qp-site-dot {
  background: var(--qp-dot-active);
  box-shadow: var(--qp-dot-active-ring);
}

.fr-qp-site-rule-btn:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--qp-brand) 48%, var(--qp-line));
  background: var(--qp-brand-soft);
}

.fr-qp-site-rule-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.fr-qp-site-rule-btn.is-disable-rule {
  border-color: var(--qp-line);
  color: var(--qp-muted);
}

.fr-qp-site-rule-btn.is-disable-rule:hover:not(:disabled) {
  border-color: var(--qp-line-strong);
  color: var(--qp-ink);
  background: var(--qp-surface-soft);
}

.fr-qp-site-rule-btn.is-disable-rule.is-on {
  border-color: color-mix(in srgb, var(--qp-ink) 35%, var(--qp-line));
  color: var(--qp-ink);
  background: var(--qp-surface-soft);
}

.fr-qp-site-rule-btn.is-disable-rule.is-on .fr-qp-site-dot {
  background: var(--qp-danger);
  box-shadow: none;
}

.fr-qp-display-slot {
  display: grid;
  place-items: center;
  flex: none;
  width: 36px;
}

.fr-qp-display-btn {
  display: grid;
  place-items: center;
  width: 34px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--qp-line);
  border-radius: 8px;
  background: var(--qp-surface-soft);
  color: var(--qp-brand);
  transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
}

.fr-qp-display-btn.is-bilingual {
  border-color: color-mix(in srgb, var(--qp-brand) 22%, var(--qp-line));
  background: var(--qp-brand-soft);
  color: var(--qp-brand);
}

.fr-qp-display-btn svg {
  display: block;
  width: 18px;
  height: 18px;
}

.fr-qp-display-btn:hover:not(:disabled) {
  border-color: var(--qp-brand);
  background: var(--qp-brand-soft);
}

.fr-qp-display-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

/* 3. Quick Feature Grid (Symmetric 2x2 white cards matching PopupApp .feature-card) */
.fr-qp-features {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.fr-qp-feature-card {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) 10px;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 54px;
  padding: 8px 9px;
  border: 1px solid var(--qp-line);
  border-radius: 12px;
  background: var(--qp-surface);
  color: var(--qp-ink);
  text-align: left;
  transition: border-color 120ms ease, background-color 120ms ease, transform 120ms ease;
}

.fr-qp-feature-card:hover:not(:disabled) {
  background: var(--qp-surface-soft);
  border-color: color-mix(in srgb, var(--qp-brand) 36%, var(--qp-line));
}

.fr-qp-feature-card:active:not(:disabled) {
  transform: scale(0.985);
}

.fr-qp-feature-card:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.fr-qp-feature-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--qp-brand-soft);
  color: var(--qp-icon-fg, var(--qp-brand));
  flex: none;
}

.fr-qp-feature-icon svg {
  display: block;
  width: 17px;
  height: 17px;
}

.fr-qp-feature-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}

.fr-qp-feature-copy strong {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--qp-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-qp-feature-copy small {
  font-size: 11px;
  line-height: 1.3;
  color: var(--qp-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-qp-feature-dot {
  justify-self: center;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--qp-line-strong);
  transition: background-color 120ms ease, box-shadow 120ms ease;
}

.fr-qp-feature-dot.is-active {
  background: var(--qp-dot-active);
  box-shadow: var(--qp-dot-active-ring);
}

.fr-qp-feature-arrow {
  justify-self: center;
  color: var(--qp-muted);
  font-size: 13px;
  line-height: 1;
}

/* 4. Footer (Exact 3-column layout matching PopupApp footer) */
.fr-qp-footer {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 6px;
  padding: 9px 14px 11px;
  border-top: 1px solid var(--qp-line);
  background: var(--qp-shell-bg);
  color: var(--qp-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  flex: none;
}

.fr-qp-count {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fr-qp-opensource {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 26px;
  padding: 3px 10px;
  border: 1px solid transparent;
  border-radius: 9999px;
  background: var(--qp-surface-soft);
  color: var(--qp-ink);
  font-size: 12px;
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
  transition: color 120ms ease, background-color 120ms ease;
}

.fr-qp-opensource:hover {
  background: var(--qp-surface-hover);
  color: var(--qp-ink);
}

.fr-qp-opensource svg {
  width: 14px;
  height: 14px;
  fill: currentColor;
  flex: none;
}

.fr-qp-external-mark {
  font-size: 11px;
  line-height: 1;
  color: var(--qp-muted);
}

.fr-qp-clear-btn {
  justify-self: end;
  padding: 3px 2px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--qp-muted);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition: color 120ms ease;
}

.fr-qp-clear-btn:hover:not(:disabled) {
  color: var(--qp-ink);
}

.fr-qp-clear-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

/* Inline Pickers */
.fr-qp-picker {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 240px;
  max-height: 390px;
}

.fr-qp-picker-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.fr-qp-picker-head strong {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--qp-ink);
}

.fr-qp-picker-back {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--qp-line);
  border-radius: 8px;
  background: var(--qp-surface-soft);
  color: var(--qp-ink);
}

.fr-qp-picker-back:hover {
  border-color: var(--qp-brand);
  color: var(--qp-brand-strong);
  background: var(--qp-brand-soft);
}

.fr-qp-search {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--qp-line);
  border-radius: 10px;
  background: var(--qp-surface-soft);
  color: var(--qp-muted);
}

.fr-qp-search:focus-within {
  border-color: var(--qp-brand);
  box-shadow: 0 0 0 2px var(--qp-brand-soft);
}

.fr-qp-search input {
  width: 100%;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--qp-ink);
  font: inherit;
  font-size: 12.5px;
}

.fr-qp-search input:focus-visible {
  outline: none;
}

.fr-qp-search input::-webkit-search-cancel-button {
  display: none;
}

.fr-qp-search-clear {
  border: 0;
  background: transparent;
  color: var(--qp-muted);
  padding: 0 4px;
}

.fr-qp-picker-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  overscroll-behavior: contain;
  flex: 1 1 auto;
  min-height: 0;
}

.fr-qp-picker-group-label {
  display: block;
  padding: 6px 4px 4px;
  color: var(--qp-muted);
  font-size: 11px;
  font-weight: 600;
}

.fr-qp-service-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.fr-qp-service-option {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  min-height: 38px;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--qp-ink);
  text-align: left;
}

.fr-qp-service-option:hover {
  background: var(--qp-surface-soft);
}

.fr-qp-service-option[aria-selected="true"] {
  border-color: color-mix(in srgb, var(--qp-brand) 36%, transparent);
  background: var(--qp-brand-soft);
  color: var(--qp-brand-strong);
}

.fr-qp-service-option-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}

.fr-qp-service-option-copy strong {
  font-size: 12px;
  font-weight: 550;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-qp-service-option-copy small {
  font-size: 11px;
  color: var(--qp-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-qp-service-option-copy small.is-setup {
  color: var(--qp-warning);
}

.fr-qp-lang-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--qp-ink);
  font-size: 12.5px;
  text-align: left;
}

.fr-qp-lang-option:hover {
  background: var(--qp-surface-soft);
}

.fr-qp-lang-option[aria-selected="true"] {
  background: var(--qp-brand-soft);
  color: var(--qp-brand-strong);
  font-weight: 600;
}

.fr-qp-more-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 34px;
  margin-top: 4px;
  padding: 6px 10px;
  border: 1px solid var(--qp-line);
  border-radius: 9px;
  background: var(--qp-surface-soft);
  color: var(--qp-ink);
  font-size: 12px;
  font-weight: 550;
}

.fr-qp-more-btn small {
  color: var(--qp-muted);
  font-weight: 500;
}

.fr-qp-chevron {
  color: var(--qp-muted);
  font-size: 15px;
  line-height: 1;
  transition: transform 140ms ease;
}

.fr-qp-chevron.is-open {
  transform: rotate(90deg);
}

.fr-qp-check {
  flex: none;
  color: var(--qp-brand-strong);
  font-weight: 700;
}

.fr-qp-empty {
  margin: 16px 0;
  color: var(--qp-muted);
  font-size: 12px;
  text-align: center;
}

@media (prefers-reduced-motion: reduce) {
  .fr-qp *,
  .fr-qp *::before,
  .fr-qp *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}

/* Mobile bottom-sheet touch target sizing (>= 44px, scrollWidth <= 390) */
.fr-qp.is-sheet .fr-qp-header-btn,
.fr-qp.is-sheet .fr-qp-close-btn,
.fr-qp.is-sheet .fr-qp-lang-trigger,
.fr-qp.is-sheet .fr-qp-provider-summary,
.fr-qp.is-sheet .fr-qp-primary-btn,
.fr-qp.is-sheet .fr-qp-section-btn,
.fr-qp.is-sheet .fr-qp-site-rule-btn,
.fr-qp.is-sheet .fr-qp-display-btn,
.fr-qp.is-sheet .fr-qp-feature-card,
.fr-qp.is-sheet .fr-qp-lang-option,
.fr-qp.is-sheet .fr-qp-service-option,
.fr-qp.is-sheet .fr-qp-picker-back {
  min-height: 44px;
}

.fr-qp.is-sheet .fr-qp-header-btn {
  height: auto;
  padding: 0 9px;
}

.fr-qp.is-sheet .fr-qp-close-btn,
.fr-qp.is-sheet .fr-qp-picker-back {
  width: 44px;
  height: 44px;
}

.fr-qp.is-sheet .fr-qp-display-slot {
  width: 44px;
}

.fr-qp.is-sheet .fr-qp-display-btn {
  width: 44px;
  height: 44px;
}

.fr-qp.is-sheet .fr-qp-search input {
  font-size: 16px;
}
</style>
