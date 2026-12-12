<!--
@file src/features/settings/ui/cloud-sync/CloudSyncStatusHero.vue
文件职责：在云同步供应商面板顶部呈现轻量级状态遥测横条，展示供应商连接状态、账号与最近同步时间及右侧内联配额或快捷链接，不放置主操作按钮以保持自上而下的自然阅读流。
主要内容：左侧展示状态圆点、供应商名称与紧凑单行连接/同步元信息；右侧具名插槽承载浏览器原生同步内联配额胶囊或私密 Gist 直达链接；底部可选遥测插槽仅在存在配额预警或令牌权限告警时展开。
模块边界：纯展示型顶部状态横条，不发起后台消息或读写本地配置，所有状态数据均由父级 RemoteConfigSync 与供应商包装组件注入。
-->
<template>
  <div class="cloud-hero" data-testid="cloud-sync-hero">
    <div class="cloud-hero-top">
      <div class="cloud-hero-identity">
        <div class="cloud-hero-provider-row">
          <span class="cloud-hero-dot" :class="statusDotClass" aria-hidden="true" />
          <h3 class="cloud-hero-title" data-testid="cloud-hero-provider">{{ provider }}</h3>
          <span v-if="available === true" class="cloud-hero-pill" :class="e2eeBadgeClass" data-testid="cloud-hero-e2ee-badge">
            <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 1.5L3 3.6v3.7c0 3.2 2.1 5.9 5 7.2 2.9-1.3 5-4 5-7.2V3.6L8 1.5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
              <path v-if="e2eeTone === 'unlocked' || e2eeTone === 'ready'" d="M5.7 8.1l1.6 1.6 3.1-3.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>{{ e2eeBadgeLabel }}</span>
          </span>
        </div>
        <div class="cloud-hero-meta" role="status">
          <slot v-if="$slots.meta" name="meta" />
          <template v-else>
            <span v-if="accountLabel" data-testid="cloud-hero-account">{{ accountLabel }}</span>
            <span v-if="locationLabel" data-testid="cloud-hero-location">{{ locationLabel }}</span>
            <span data-testid="cloud-hero-last-sync">{{ lastSyncedLabel }}</span>
          </template>
        </div>
      </div>
      <div v-if="$slots.right" class="cloud-hero-right" data-testid="cloud-hero-right">
        <slot name="right" />
      </div>
    </div>
    <div v-if="$slots.telemetry" class="cloud-hero-telemetry" data-testid="cloud-hero-telemetry">
      <slot name="telemetry" />
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import {useUiI18n} from '@/src/ui/i18n';

const props = defineProps<{
  provider: string;
  available: boolean | null;
  accountText?: string;
  locationText?: string;
  statusText?: string;
  e2eeTone: 'legacy' | 'unlocked' | 'ready' | 'locked';
}>();

const {t} = useUiI18n();

const statusDotClass = computed(() => {
  if (props.available === true) return 'is-ready';
  if (props.available === false) return 'is-unavailable';
  return '';
});

const accountLabel = computed(() => props.accountText?.trim() || '');
const locationLabel = computed(() => props.locationText?.trim() || '');
const lastSyncedLabel = computed(() => props.statusText?.trim() || t('settings.cloudHub.hero.notSyncedYet'));

const e2eeBadgeClass = computed(() => {
  if (props.e2eeTone === 'unlocked' || props.e2eeTone === 'ready') return 'is-zero-knowledge';
  if (props.e2eeTone === 'locked') return 'is-locked';
  return '';
});

const e2eeBadgeLabel = computed(() => {
  if (props.e2eeTone === 'unlocked' || props.e2eeTone === 'ready') return t('settings.cloudHub.hero.e2eeZeroKnowledge');
  if (props.e2eeTone === 'locked') return t('settings.cloudHub.hero.e2eeLocked');
  return t('settings.cloudHub.hero.e2eeCompatible');
});
</script>
