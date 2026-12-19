<!--
 * @file src/app/popup/PopupSiteRule.vue
 * 文件职责：渲染 Popup 的当前网站规则模块，使该区域既能保持默认嵌套视觉，也能作为独立模块参与用户布局排序。
 * 主要内容：提供精确域名与 *.子域通配的紧凑作用域切换，展示始终翻译、不自动翻译和禁用扩展三个开关及生效来源说明，用悬停与无障碍说明交代网站范围及禁用优先级；保存期间独占规则，禁用可中断在途翻译，操作意图绑定当前页面、配置、作用域和活跃会话。
 * 模块边界：组件不读取标签页、不修改配置、不发送浏览器消息；域名解析、状态计算、保存与即时页面通知仍由 PopupApp 负责。
-->
<template>
  <div class="site-rule-row" data-popup-module="siteRule" :title="!props.supported ? t('popup.unsupportedPage') : undefined">
    <div
      v-if="props.supported && props.wildcardDomain"
      class="site-rule-scope"
      role="group"
      data-setting="site-rule-scope"
      :aria-label="translateLegacy('规则作用范围')"
    >
      <button
        type="button"
        class="site-rule-scope-option"
        :class="{ active: selectedScope === 'exact' }"
        data-scope-option="exact"
        :aria-pressed="selectedScope === 'exact'"
        :disabled="props.saving"
        :title="`${translateLegacy('仅此域名')} ${exactTarget}`"
        :onClick="actions.scopeExact"
      >
        <span>{{ translateLegacy('仅此域名') }}</span>
        <code data-i18n-ignore>{{ exactTarget }}</code>
      </button>
      <button
        type="button"
        class="site-rule-scope-option"
        :class="{ active: selectedScope === 'wildcard' }"
        data-scope-option="wildcard"
        :aria-pressed="selectedScope === 'wildcard'"
        :disabled="props.saving"
        :title="`${translateLegacy('含所有子域名')} ${props.wildcardDomain}`"
        :onClick="actions.scopeWildcard"
      >
        <span>{{ translateLegacy('含所有子域名') }}</span>
        <code data-i18n-ignore>{{ props.wildcardDomain }}</code>
      </button>
    </div>

    <div class="site-rule-actions">
      <button
        class="site-rule-button"
        :class="{ enabled: props.alwaysTranslated, 'global-enabled': globalAutoEffective }"
        data-setting="always-translate-site"
        :data-site-domain="props.domain"
        :data-enabled="props.alwaysTranslated"
        type="button"
        role="switch"
        :aria-checked="props.alwaysTranslated"
        :aria-label="props.switchLabel"
        :aria-description="siteScopeHint"
        :aria-busy="props.saving"
        :title="`${props.switchLabel} · ${siteScopeHint}`"
        :disabled="!props.supported || props.translating || props.saving || globalAutoEffective || props.extensionDisabled"
        :onClick="actions.always"
      >
        <span>{{ props.alwaysPaused ? '自动翻译已暂停' : globalAutoEffective ? '全局自动翻译' : props.alwaysTranslated ? '始终翻译已开启' : '始终翻译此网站' }}</span>
        <i aria-hidden="true" :class="{'site-rule-saving': props.saving}" />
      </button>
      <button
        class="site-rule-button site-never-rule-button"
        :class="{ enabled: Boolean(props.neverAutoTranslated) }"
        data-setting="never-auto-translate-site"
        :data-site-domain="props.domain"
        :data-enabled="Boolean(props.neverAutoTranslated)"
        type="button"
        role="switch"
        :aria-checked="Boolean(props.neverAutoTranslated)"
        :aria-label="neverSwitchLabel"
        :aria-description="`${siteScopeHint}；${translateLegacy('排除自动翻译后仍可手动翻译此网站')}`"
        :aria-busy="props.saving"
        :title="`${neverSwitchLabel} · ${siteScopeHint}`"
        :disabled="!props.supported || props.translating || props.saving || props.extensionDisabled"
        :onClick="actions.never"
      >
        <span>{{ props.neverAutoTranslated ? translateLegacy('已排除自动翻译') : translateLegacy('不自动翻译') }}</span>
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

    <p
      v-if="props.supported && props.effectiveHint"
      class="site-rule-effective-hint"
      data-testid="site-rule-effective-hint"
      data-i18n-ignore
    >
      {{ props.effectiveHint }}
    </p>
  </div>
</template>

<script lang="ts" setup>
import {computed} from 'vue';
import {isWildcardSitePattern} from '@/src/core/site-rules/subframeDomain';
import {useSettingsActionContext} from '@/src/features/settings/model/useSettingsActionContext';
import {useUiI18n} from '@/src/ui/i18n';
const {t, translateLegacy} = useUiI18n();
const props = withDefaults(defineProps<{
  active?: boolean
  context?: unknown
  domain: string
  exactDomain?: string
  wildcardDomain?: string | null
  scope?: 'exact' | 'wildcard'
  supported: boolean
  alwaysTranslated: boolean
  neverAutoTranslated?: boolean
  alwaysPaused?: boolean
  extensionDisabled: boolean
  autoTranslate: boolean
  translating: boolean
  saving?: boolean
  switchLabel: string
  neverSwitchLabel?: string
  extensionSwitchLabel: string
  effectiveHint?: string
}>(), {active: true, scope: 'exact', neverAutoTranslated: false});

const emit = defineEmits<{
  'set-always-translated': [enabled: boolean]
  'set-never-auto-translated': [enabled: boolean]
  'set-extension-disabled': [enabled: boolean]
  'set-scope': [scope: 'exact' | 'wildcard']
}>();
const selectedScope = computed<'exact' | 'wildcard'>(() => (
  props.scope === 'wildcard' && props.wildcardDomain ? 'wildcard' : 'exact'
));
const exactTarget = computed(() => props.exactDomain || props.domain);
const globalAutoEffective = computed(() => props.autoTranslate && !props.neverAutoTranslated);
const neverSwitchLabel = computed(() => props.neverSwitchLabel || (
  props.supported
    ? props.neverAutoTranslated
      ? `取消 ${props.domain} 的不自动翻译`
      : `在 ${props.domain} 不自动翻译`
    : '不自动翻译当前网站（当前页面不可用）'
));
const {capture} = useSettingsActionContext(
  () => props.active && props.supported,
  () => [
    props.context,
    props.domain,
    props.exactDomain,
    props.wildcardDomain,
    selectedScope.value,
    props.alwaysTranslated,
    props.neverAutoTranslated,
    props.alwaysPaused,
    props.extensionDisabled,
    props.autoTranslate,
    props.translating,
    props.saving,
  ],
);
const siteScopeHint = computed(() => translateLegacy(
  selectedScope.value === 'wildcard' || isWildcardSitePattern(props.domain)
    ? '应用于此网站及其子域名，跳转后按新网站规则执行'
    : '仅应用于当前域名，不影响其他子域名',
));
const actions = computed(() => {
  const current = capture();
  const always = !props.alwaysTranslated;
  const never = !props.neverAutoTranslated;
  const disabled = !props.extensionDisabled;
  return {
    always: () => {
      if (current() && !props.translating && !props.saving && !globalAutoEffective.value && !props.extensionDisabled) {
        emit('set-always-translated', always);
      }
    },
    never: () => {
      if (current() && !props.translating && !props.saving && !props.extensionDisabled) {
        emit('set-never-auto-translated', never);
      }
    },
    disabled: () => {
      if (current() && !props.saving) emit('set-extension-disabled', disabled);
    },
    scopeExact: () => {
      if (current() && !props.saving && selectedScope.value !== 'exact') emit('set-scope', 'exact');
    },
    scopeWildcard: () => {
      if (current() && !props.saving && props.wildcardDomain && selectedScope.value !== 'wildcard') emit('set-scope', 'wildcard');
    },
  };
});
</script>
