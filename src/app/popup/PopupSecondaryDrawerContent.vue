<!--
 @file src/app/popup/PopupSecondaryDrawerContent.vue
 文件职责：承载 Popup 抽屉中除翻译服务列表外的次级功能面板（悬停快捷预览、划词模式、图片与圈选开关、全局显示模式、当前网站规则与作用域），实现主弹窗次级面板按需懒加载。
 主要内容：按 activeDrawer 切换五类次级抽屉内容并透传父级绑定的受控动作回调与能力开关状态，保留原有无障碍角色、测试标识、快捷键预览与站点仅译文覆盖提示；当前网站规则抽屉采用无边框状态行、嵌入式作用范围分段器、默认/始终翻译/不自动翻译三态分段控制和细线分隔禁用开关。
 模块边界：本组件属于 app/popup 次级抽屉视图层，不直接持有配置草稿、不发起配置持久化，也不接管抽屉容器生命周期或视口定位。
-->
<template>
  <div v-if="activeDrawer === 'hover'" class="drawer-content">
    <div class="interaction-preview hover-translation-preview" :class="{'preview-disabled': !hoverProfileCount}">
      <span class="cursor" aria-hidden="true">↖</span><span aria-hidden="true">＋</span>
      <button class="hover-keycap" type="button" :aria-label="t('popup.quickSettings.chooseHoverShortcut')" :title="t('popup.quickSettings.chooseHoverShortcut')" :onClick="drawerActions.translationSettings" data-i18n-ignore>{{ hoverPreviewKey }}</button>
      <span aria-hidden="true">＝</span><strong>即时翻译</strong>
    </div>
    <div v-if="quickHoverProfiles.length" class="quick-profile-preview" data-testid="popup-quick-hover-profiles">
      <label>{{ t('popup.quickTranslation.extraProfiles') }}</label>
      <div v-for="profile in quickHoverProfiles.slice(0, 3)" :key="profile.id" class="quick-profile-preview-row">
        <kbd>{{ profile.hotkey }}</kbd>
        <span>{{ quickProfileSummary(profile) }}</span>
      </div>
      <small v-if="quickHoverProfiles.length > 3">{{ t('popup.quickTranslation.moreProfiles', {count: quickHoverProfiles.length - 3}) }}</small>
    </div>
  </div>

  <div v-else-if="activeDrawer === 'selection'" class="drawer-content">
    <div class="choice-block">
      <label>翻译模式</label>
      <div class="chips two" role="group" aria-label="划词翻译模式">
        <button v-for="item in drawerSelectionModes" :key="item.value" type="button" :class="{ selected: (config.selectionTranslatorMode === 'disabled' ? config.selectionTranslatorModeBeforeDisable : config.selectionTranslatorMode) === item.value }" :aria-pressed="(config.selectionTranslatorMode === 'disabled' ? config.selectionTranslatorModeBeforeDisable : config.selectionTranslatorMode) === item.value" :disabled="config.selectionTranslatorMode === 'disabled'" :onClick="item.choose">{{ item.label }}</button>
      </div>
    </div>
  </div>

  <div v-else-if="activeDrawer === 'image'" class="drawer-content image-methods">
    <div v-if="!imageTranslationSupported" class="capability-unavailable" role="status">
      <strong>当前浏览器暂不支持图片翻译与 OCR</strong>
      <small>{{ t('ocr.packs.unavailable') }}</small>
    </div>
    <button v-if="imageTranslationSupported" class="image-method" :class="{enabled: !config.disableImageTranslator}" type="button" role="switch" :aria-checked="!config.disableImageTranslator" aria-label="启用或关闭图片翻译" :onClick="drawerActions.image">
      <svg class="image-method-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 4-6 5 7"/></svg>
      <span class="image-method-copy"><strong>{{ t('popup.image.web') }}</strong><small>{{ t('popup.image.webHint') }}</small></span>
      <span class="switch compact" :aria-checked="!config.disableImageTranslator" aria-hidden="true"><i /></span>
    </button>
    <div v-if="!areaTranslationSupported" class="capability-unavailable" role="status">
      <strong>当前浏览器暂不支持圈选翻译</strong>
      <small>{{ t('area.settings.unavailable') }}</small>
    </div>
    <button v-else class="image-method" :class="{enabled: config.selectionAreaEnabled}" type="button" role="switch" :aria-checked="config.selectionAreaEnabled" aria-label="启用或关闭圈选翻译" :onClick="drawerActions.area">
      <svg class="image-method-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5"/><rect x="7" y="7" width="10" height="10" rx="1"/></svg>
      <span class="image-method-copy"><strong>{{ t('popup.image.area') }}</strong><small>{{ t('popup.image.areaHint') }}</small></span>
      <span class="switch compact" :aria-checked="config.selectionAreaEnabled" aria-hidden="true"><i /></span>
    </button>
    <div v-if="areaTranslationSupported" class="area-translation-preview quick-area-preview" :class="{'preview-disabled': !config.selectionAreaEnabled}" data-testid="area-translation-demo">
      <span class="area-hotkey"><kbd v-for="(key, index) in areaPreviewKeys" :key="index" data-i18n-ignore>{{ key }}</kbd></span>
      <span aria-hidden="true">＋</span><span class="area-ring" aria-hidden="true" /><span aria-hidden="true">＝</span><strong>翻译选中区域</strong>
    </div>
  </div>

  <div v-else-if="activeDrawer === 'siteRule' && siteRule" class="drawer-content site-rule-drawer-content" data-testid="site-rule-drawer">
    <p
      v-if="siteRule.effectiveHint"
      class="site-rule-drawer-status"
      :class="`is-${siteRule.effectiveTone}`"
      data-testid="site-rule-effective-hint"
      role="status"
      data-i18n-ignore
    >
      <i aria-hidden="true" />
      <span>{{ siteRule.effectiveHint }}</span>
    </p>

    <div class="site-rule-drawer-section">
      <span class="site-rule-drawer-label">{{ translateLegacy('规则作用范围') }}</span>
      <div
        v-if="siteRule.wildcardDomain"
        class="site-rule-drawer-scope"
        role="group"
        data-setting="site-rule-scope"
        :aria-label="translateLegacy('规则作用范围')"
      >
        <button
          type="button"
          class="site-rule-drawer-scope-option"
          :class="{ active: siteRule.scope === 'exact' }"
          data-scope-option="exact"
          :aria-pressed="siteRule.scope === 'exact'"
          :aria-description="translateLegacy('仅应用于当前域名，不影响其他子域名')"
          :disabled="siteRule.saving"
          :title="`${translateLegacy('仅此域名')} ${siteRule.exactDomain}`"
          :onClick="siteRule.selectExact"
        >
          <span>{{ translateLegacy('仅此域名') }}</span>
          <code data-i18n-ignore>{{ siteRule.exactDomain }}</code>
        </button>
        <button
          type="button"
          class="site-rule-drawer-scope-option"
          :class="{ active: siteRule.scope === 'wildcard' }"
          data-scope-option="wildcard"
          :aria-pressed="siteRule.scope === 'wildcard'"
          :aria-description="translateLegacy('应用于此网站及其子域名，跳转后按新网站规则执行')"
          :disabled="siteRule.saving"
          :title="`${translateLegacy('含所有子域名')} ${siteRule.wildcardDomain}`"
          :onClick="siteRule.selectWildcard"
        >
          <span>{{ translateLegacy('含所有子域名') }}</span>
          <code data-i18n-ignore>{{ siteRule.wildcardDomain }}</code>
        </button>
      </div>
      <p v-else-if="siteRule.exactDomain" class="site-rule-drawer-host" data-i18n-ignore>
        <span>{{ translateLegacy('仅此域名') }}</span>
        <code>{{ siteRule.exactDomain }}</code>
      </p>
    </div>

    <div class="site-rule-drawer-section" :class="{ 'is-dimmed': siteRule.extensionDisabled }">
      <span class="site-rule-drawer-label">{{ wt('prefs.autoTranslateLabel') }}</span>
      <div
        class="site-rule-drawer-autotranslate"
        role="group"
        data-testid="drawer-auto-translate-group"
        :aria-label="`${wt('prefs.autoTranslateLabel')} ${siteRule.domain}`"
      >
        <button
          type="button"
          class="site-rule-drawer-segment is-neutral"
          :class="{ active: siteRule.autoTranslateMode === 'default' }"
          data-testid="drawer-auto-translate-default"
          data-auto-translate-option="default"
          :data-site-domain="siteRule.domain"
          :aria-pressed="siteRule.autoTranslateMode === 'default'"
          :aria-busy="siteRule.saving"
          :disabled="!siteRule.supported || siteRule.translating || siteRule.saving || siteRule.extensionDisabled"
          :onClick="siteRule.selectAutoDefault"
        >
          {{ wt('prefs.autoTranslateDefault') }}
        </button>
        <button
          type="button"
          class="site-rule-drawer-segment is-brand"
          :class="{ active: siteRule.autoTranslateMode === 'always' }"
          data-testid="drawer-always-translate-site"
          data-auto-translate-option="always"
          :data-site-domain="siteRule.domain"
          :aria-pressed="siteRule.autoTranslateMode === 'always'"
          :aria-label="siteRule.switchLabel"
          :aria-busy="siteRule.saving"
          :disabled="!siteRule.supported || siteRule.translating || siteRule.saving || siteRule.extensionDisabled"
          :onClick="siteRule.selectAutoAlways"
        >
          {{ wt('prefs.autoTranslateAlways') }}
        </button>
        <button
          type="button"
          class="site-rule-drawer-segment is-warning"
          :class="{ active: siteRule.autoTranslateMode === 'never' }"
          data-testid="drawer-never-auto-translate-site"
          data-setting="never-auto-translate-site"
          data-auto-translate-option="never"
          :data-site-domain="siteRule.domain"
          :aria-pressed="siteRule.autoTranslateMode === 'never'"
          :aria-label="siteRule.neverSwitchLabel"
          :aria-busy="siteRule.saving"
          :disabled="!siteRule.supported || siteRule.translating || siteRule.saving || siteRule.extensionDisabled"
          :onClick="siteRule.selectAutoNever"
        >
          {{ translateLegacy('不自动翻译') }}
        </button>
      </div>
      <p v-if="siteRule.alwaysPaused" class="site-rule-drawer-caption">{{ translateLegacy('自动翻译已暂停') }}</p>
      <p v-else-if="siteRule.autoTranslateMode === 'never'" class="site-rule-drawer-caption">{{ translateLegacy('排除自动翻译后仍可手动翻译此网站') }}</p>
    </div>

    <button
      class="site-rule-drawer-disable-row"
      :class="{ enabled: siteRule.extensionDisabled }"
      type="button"
      role="switch"
      data-testid="drawer-disable-extension-site"
      :data-site-domain="siteRule.domain"
      :aria-checked="siteRule.extensionDisabled"
      :aria-label="siteRule.extensionSwitchLabel"
      :aria-busy="siteRule.saving"
      :disabled="!siteRule.supported || siteRule.saving"
      :onClick="siteRule.toggleDisabled"
    >
      <span class="site-rule-drawer-item-copy">
        <strong>{{ siteRule.extensionDisabled ? translateLegacy('已禁用扩展') : translateLegacy('在此网站禁用扩展') }}</strong>
        <small>{{ translateLegacy('禁用优先于自动翻译') }}</small>
      </span>
      <span class="switch compact" :aria-checked="siteRule.extensionDisabled" aria-hidden="true"><i /></span>
    </button>
  </div>

  <div v-else class="drawer-content">
    <div class="choice-block">
      <label>{{ translateLegacy('全局翻译模式') }}</label>
      <div class="chips two" role="group" aria-label="翻译模式">
        <button v-for="item in drawerDisplayModes" :key="item.value" type="button" :class="{ selected: config.display === item.value }" :aria-pressed="config.display === item.value" :disabled="item.disabled" :onClick="item.choose">{{ item.label }}</button>
      </div>
      <p v-if="currentSiteTranslationOnly" class="drawer-help">{{ translateLegacy('此网站已设为仅译文，可在网站偏好中修改') }} <button type="button" :onClick="onOpenSiteSettings">{{ translateLegacy('网站偏好') }}</button></p>
    </div>
  </div>
</template>

<script lang="ts" setup>
import type {Config} from '@/src/core/config/model';
import type {QuickTranslationProfile} from '@/src/core/config/quickTranslation';
import {getSiteRulesWorkspaceMessage, type SiteRulesWorkspaceMessageKey} from '@/src/core/i18n/messages/siteRulesWorkspace';
import {useUiI18n} from '@/src/ui/i18n';

export interface PopupDrawerChoiceItem<TValue = string | number> {
  readonly value: TValue;
  readonly label: string;
  readonly disabled?: boolean;
  readonly choose: () => void;
}

export interface PopupSecondaryDrawerActions {
  readonly image: () => void | Promise<void>;
  readonly area: () => void | Promise<void>;
  readonly translationSettings: () => void | Promise<void>;
}

export interface PopupSiteRuleDrawerModel {
  readonly domain: string;
  readonly exactDomain: string;
  readonly wildcardDomain: string | null;
  readonly scope: 'exact' | 'wildcard';
  readonly supported: boolean;
  readonly autoTranslateMode: 'default' | 'always' | 'never';
  readonly alwaysPaused: boolean;
  readonly extensionDisabled: boolean;
  readonly autoTranslate: boolean;
  readonly translating: boolean;
  readonly saving: boolean;
  readonly effectiveHint: string;
  readonly effectiveTone: 'disabled' | 'excluded' | 'active' | 'neutral';
  readonly switchLabel: string;
  readonly neverSwitchLabel: string;
  readonly extensionSwitchLabel: string;
  readonly selectExact: () => void;
  readonly selectWildcard: () => void;
  readonly selectAutoDefault: () => void | Promise<void>;
  readonly selectAutoAlways: () => void | Promise<void>;
  readonly selectAutoNever: () => void | Promise<void>;
  readonly toggleDisabled: () => void | Promise<void>;
}

defineProps<{
  activeDrawer: 'services' | 'hover' | 'selection' | 'appearance' | 'image' | 'siteRule';
  config: Config;
  hoverProfileCount: number;
  hoverPreviewKey: string;
  quickHoverProfiles: readonly QuickTranslationProfile[];
  quickProfileSummary: (profile: QuickTranslationProfile) => string;
  drawerSelectionModes: readonly PopupDrawerChoiceItem[];
  drawerDisplayModes: readonly PopupDrawerChoiceItem[];
  areaPreviewKeys: readonly string[];
  imageTranslationSupported: boolean;
  areaTranslationSupported: boolean;
  currentSiteTranslationOnly: boolean;
  drawerActions: PopupSecondaryDrawerActions;
  siteRule?: PopupSiteRuleDrawerModel;
  onOpenSiteSettings: () => void | Promise<void>;
}>();

const {language, t, translateLegacy} = useUiI18n();
const wt = (key: SiteRulesWorkspaceMessageKey) => getSiteRulesWorkspaceMessage(language?.value, key);
</script>
