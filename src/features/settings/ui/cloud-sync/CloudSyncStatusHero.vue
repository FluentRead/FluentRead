<!--
@file src/features/settings/ui/cloud-sync/CloudSyncStatusHero.vue
文件职责：在当前云同步供应商面板顶部呈现紧凑统一的状态与主操作横幅，集中展示供应商标识、连接与同步状态、默认加密/个人口令保护徽章、内联主次操作区与遥测配额条。
主要内容：将状态圆点、供应商名称、加密模式徽章、账号/目录/最近同步元信息与主要操作按钮收拢至首屏横幅内；支持通过具名插槽注入供应商自定义记录元信息、主次操作按钮（含删除备份快捷入口）与浏览器配额内联进度条。
模块边界：纯展示型横幅布局组件，不发起后台消息或读写本地配置，所有状态与操作回调均由父级 RemoteConfigSync 与供应商包装组件注入。
-->
<template>
  <div class="cloud-hero" data-testid="cloud-sync-hero">
    <div class="cloud-hero-top">
      <div class="cloud-hero-identity">
        <div class="cloud-hero-provider-row">
          <span class="cloud-hero-dot" :class="statusDotClass" aria-hidden="true" />
          <h3 class="cloud-hero-title" data-testid="cloud-hero-provider">{{ provider }}</h3>
          <span class="cloud-hero-pill" :class="e2eeBadgeClass" data-testid="cloud-hero-e2ee-badge">
            <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 1.5L3 3.6v3.7c0 3.2 2.1 5.9 5 7.2 2.9-1.3 5-4 5-7.2V3.6L8 1.5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
              <path v-if="e2eeTone === 'unlocked' || e2eeTone === 'ready'" d="M5.7 8.1l1.6 1.6 3.1-3.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>{{ e2eeBadgeLabel }}</span>
          </span>
        </div>
        <div class="cloud-hero-meta" role="status">
          <slot name="meta">
            <span v-if="accountLabel" data-testid="cloud-hero-account">{{ accountLabel }}</span>
            <span v-if="locationLabel" data-testid="cloud-hero-location">{{ locationLabel }}</span>
            <span data-testid="cloud-hero-last-sync">{{ lastSyncedLabel }}</span>
          </slot>
        </div>
      </div>
      <div v-if="$slots.actions" class="cloud-hero-actions" data-testid="cloud-hero-actions">
        <slot name="actions" />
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
