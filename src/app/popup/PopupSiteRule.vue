<!--
 * @file src/app/popup/PopupSiteRule.vue
 * 文件职责：渲染 Popup 的当前网站规则模块，使该区域既能保持默认单行嵌套视觉，也能作为独立模块参与用户布局排序。
 * 主要内容：严格以单行紧凑布局展示始终翻译此网站与在此网站禁用扩展两个开关，保留精确域名一键智能切换（受通配或全局覆盖时自动写入精确排除、再次点击恢复），并在独立模块或触控模式下提供更多规则抽屉入口；保存期间独占规则，禁用可中断在途翻译，操作意图绑定当前页面、配置与活跃会话。
 * 模块边界：组件不读取标签页、不修改配置、不发送浏览器消息；域名解析、状态计算、保存、抽屉展示与即时页面通知均由 PopupApp 负责。
-->
<template>
  <div
    class="site-rule-row"
    :class="{ 'is-standalone': props.standalone, 'has-more': props.supported }"
    data-popup-module="siteRule"
    :title="!props.supported ? t('popup.unsupportedPage') : undefined"
  >
    <div class="site-rule-actions">
      <button
        class="site-rule-button"
        :class="{ enabled: effectiveAlways, 'global-enabled': globalAutoEffective && !props.extensionDisabled, 'is-excluded': Boolean(props.neverAutoTranslated) && !props.extensionDisabled }"
        data-setting="always-translate-site"
        :data-site-domain="props.domain"
        :data-enabled="effectiveAlways"
        type="button"
        role="switch"
        :aria-checked="effectiveAlways"
        :aria-label="props.switchLabel"
        :aria-description="siteScopeHint"
        :aria-busy="props.saving"
        :title="`${props.switchLabel} · ${siteScopeHint}`"
        :disabled="!props.supported || props.translating || props.saving || props.extensionDisabled"
        :onClick="actions.always"
      >
        <span>{{ alwaysButtonLabel }}</span>
        <i aria-hidden="true" :class="{'site-rule-saving': props.saving}" />
      </button>
      <button
        class="site-rule-button site-disable-rule-button"
        :class="{ enabled: props.extensionDisabled }"
        data-setting="disable-extension-site"
        :data-site-domain="props.domain"
        :data-enabled="props.extensionDisabled"
        type="button"
        role="switch"
        :aria-checked="props.extensionDisabled"
        :aria-label="props.extensionSwitchLabel"
        :aria-description="`${siteScopeHint}；${translateLegacy('禁用会停止此网站的翻译，保留始终翻译偏好')}`"
        :aria-busy="props.saving"
        :title="`${props.extensionSwitchLabel} · ${siteScopeHint} · ${translateLegacy('禁用优先于自动翻译')}`"
        :disabled="!props.supported || props.saving"
        :onClick="actions.disabled"
      >
        <span>{{ props.extensionDisabled ? '已禁用扩展' : '在此网站禁用扩展' }}</span>
        <i aria-hidden="true" :class="{'site-rule-saving': props.saving}" />
      </button>
    </div>
    <button
      v-if="props.supported"
      class="site-rule-more-button"
      type="button"
      data-testid="site-rule-more"
      aria-haspopup="dialog"
      :aria-label="translateLegacy('更多网站规则选项')"
      :title="translateLegacy('作用域与规则')"
      :disabled="props.saving"
      :onClick="actions.more"
    >
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
        <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
        <circle cx="5.5" cy="4.5" r="1.25" fill="currentColor" stroke="none" />
        <circle cx="10.5" cy="8" r="1.25" fill="currentColor" stroke="none" />
        <circle cx="6.5" cy="11.5" r="1.25" fill="currentColor" stroke="none" />
      </svg>
    </button>
  </div>
</template>

<script lang="ts" setup>
import {computed} from 'vue';
import {useSettingsActionContext} from '@/src/features/settings/model/useSettingsActionContext';
import {useUiI18n} from '@/src/ui/i18n';
const {t, translateLegacy} = useUiI18n();
const props = withDefaults(defineProps<{
  active?: boolean
  context?: unknown
  domain: string
  standalone?: boolean
  supported: boolean
  alwaysTranslated: boolean
  neverAutoTranslated?: boolean
  alwaysPaused?: boolean
  extensionDisabled: boolean
  autoTranslate: boolean
  translating: boolean
  saving?: boolean
  switchLabel: string
  extensionSwitchLabel: string
}>(), {active: true, standalone: false, neverAutoTranslated: false});

const emit = defineEmits<{
  'set-always-translated': [enabled: boolean]
  'set-extension-disabled': [enabled: boolean]
  'open-details': []
}>();
const globalAutoEffective = computed(() => props.autoTranslate && !props.neverAutoTranslated);
const effectiveAlways = computed(() => !props.extensionDisabled && (props.alwaysTranslated || globalAutoEffective.value));
const alwaysButtonLabel = computed(() => {
  if (props.alwaysPaused) return '自动翻译已暂停';
  if (props.neverAutoTranslated && !props.extensionDisabled) return translateLegacy('已排除自动翻译');
  if (globalAutoEffective.value && !props.extensionDisabled) return '全局自动翻译';
  if (props.alwaysTranslated && !props.extensionDisabled) return '始终翻译已开启';
  return '始终翻译此网站';
});
const {capture} = useSettingsActionContext(
  () => props.active && props.supported,
  () => [
    props.context,
    props.domain,
    props.alwaysTranslated,
    props.neverAutoTranslated,
    props.alwaysPaused,
    props.extensionDisabled,
    props.autoTranslate,
    props.translating,
    props.saving,
  ],
);
const siteScopeHint = computed(() => translateLegacy('仅应用于当前域名，不影响其他子域名'));
const actions = computed(() => {
  const current = capture();
  const always = !effectiveAlways.value;
  const disabled = !props.extensionDisabled;
  return {
    always: () => {
      if (current() && !props.translating && !props.saving && !props.extensionDisabled) {
        emit('set-always-translated', always);
      }
    },
    disabled: () => {
      if (current() && !props.saving) emit('set-extension-disabled', disabled);
    },
    more: () => {
      if (current() && !props.saving) emit('open-details');
    },
  };
});
</script>
