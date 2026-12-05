<!--
@file src/features/settings/ui/cloud-sync/CloudSyncAutoSyncCard.vue
文件职责：在双列安全与同步工具区右列承载非交互式供应商的定时自动同步控制，以及 OAuth 供应商的等高手动按次同步说明卡，避免切换供应商时出现纵向高度跳动。
主要内容：当支持定时自动同步且供应商可用时，展示自动同步开关、状态语义徽章、30 分钟至 24 小时分段间隔选择器与立即执行安全合并按钮；当供应商采用手动 OAuth 授权或尚未完成连接配置时，呈现结构等高、温和清晰的手动同步说明态。
模块边界：只接收自动同步状态快照与支持标记并向上发出开关、间隔和立即执行事件；不持有后台定时任务状态或直接调用浏览器 alarms API。
-->
<template>
  <div v-if="supported && available" class="cloud-autosync cloud-utility-card" data-testid="cloud-auto-sync-card">
    <div class="cloud-utility-head">
      <label :for="`${kind}-auto-sync-enabled`" class="cloud-utility-label">
        <span class="cloud-utility-title-row">
          <span class="cloud-utility-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.35" />
              <path d="M8 5v3.2l2.2 1.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
          <strong class="e2ee-title">
            <span>{{ t('settings.cloud.autoSync.title') }}</span>
            <span v-if="autoSyncState?.enabled" class="e2ee-badge" :class="badgeClass" data-testid="cloud-auto-sync-badge">{{ badgeLabel }}</span>
          </strong>
        </span>
        <span :id="`${kind}-auto-sync-description`" class="cloud-utility-desc">{{ t('settings.cloud.autoSync.description') }}</span>
      </label>
      <el-switch
        :id="`${kind}-auto-sync-enabled`"
        :model-value="autoSyncState?.enabled === true"
        :disabled="disabled"
        :aria-label="t('settings.cloud.autoSync.title')"
        :aria-describedby="`${kind}-auto-sync-description`"
        data-testid="cloud-auto-sync-enabled"
        @change="emit('toggle', $event)"
      />
    </div>
    <div v-if="autoSyncState" class="cloud-autosync-controls">
      <div class="seg" role="radiogroup" :aria-label="t('settings.cloud.autoSync.interval')">
        <button
          v-for="([minutes, suffix]) in autoSyncIntervals"
          :key="minutes"
          type="button"
          role="radio"
          :aria-checked="autoSyncState.intervalMinutes === minutes"
          class="seg-btn"
          :class="{'is-active': autoSyncState.intervalMinutes === minutes}"
          :disabled="disabled"
          :data-testid="`cloud-auto-sync-interval-${minutes}`"
          @click="emit('selectInterval', minutes)"
        >
          {{ t(`settings.cloud.autoSync.interval${suffix}`) }}
        </button>
      </div>
      <el-button
        v-if="autoSyncState.enabled"
        size="small"
        :disabled="disabled"
        data-testid="cloud-auto-sync-run-now"
        @click="emit('runNow')"
      >
        {{ t('settings.cloud.autoSync.runNow') }}
      </el-button>
    </div>
    <p v-if="autoSyncState && autoSyncState.enabled" class="cloud-autosync-status" role="status" data-testid="cloud-auto-sync-status">
      {{ statusText }}
    </p>
  </div>

  <div v-else class="cloud-autosync cloud-utility-card is-manual" data-testid="cloud-auto-sync-manual">
    <div class="cloud-utility-head">
      <div class="cloud-utility-label">
        <span class="cloud-utility-title-row">
          <span class="cloud-utility-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16" fill="none">
              <path d="M8 1.7L3.1 3.7v3.6c0 3.1 2 5.7 4.9 7 2.9-1.3 4.9-3.9 4.9-7V3.7L8 1.7z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
              <path d="M5.7 8.1l1.5 1.5 3.1-3.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
          <strong class="e2ee-title">
            <span>{{ t(supported ? 'settings.cloud.autoSync.title' : 'settings.cloudHub.autoSync.manualTitle') }}</span>
          </strong>
        </span>
        <span class="cloud-utility-desc">
          {{ t(supported ? 'settings.cloud.autoSync.description' : 'settings.cloudHub.autoSync.manualHint') }}
        </span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import {ElSwitch} from 'element-plus';
import 'element-plus/es/components/switch/style/css';
import {useUiI18n} from '@/src/ui/i18n';
import type {CloudSyncProviderId} from '@/src/core/config/cloudSync';
import type {CloudAutoSyncIntervalMinutes, CloudAutoSyncStatus} from '@/src/services/config/cloudAutoSync';

const props = withDefaults(defineProps<{
  kind: CloudSyncProviderId;
  autoSyncState: CloudAutoSyncStatus | null;
  disabled: boolean;
  supported?: boolean;
  available?: boolean;
}>(), {
  supported: true,
  available: true,
});

const emit = defineEmits<{
  toggle: [value: boolean | string | number];
  selectInterval: [minutes: CloudAutoSyncIntervalMinutes];
  runNow: [];
}>();

const {t} = useUiI18n();
const autoSyncIntervals = [[30, '30m'], [60, '60m'], [360, '6h'], [1440, '24h']] as const;

const statusKeyMap: Record<CloudAutoSyncStatus['state'], string> = {
  synced: 'Synced',
  conflict: 'Conflict',
  'passphrase-locked': 'Locked',
  offline: 'Offline',
  error: 'Error',
  idle: 'Idle',
};

const statusText = computed(() => {
  const current = props.autoSyncState;
  return current ? t(`settings.cloud.autoSync.status${statusKeyMap[current.state]}`, {count: current.conflictCount || 1}) : '';
});

const badgeLabel = computed(() => {
  const current = props.autoSyncState;
  if (!current) return '';
  return t(`settings.cloudHub.autoSync.badge${statusKeyMap[current.state]}`);
});

const badgeClass = computed(() => {
  const state = props.autoSyncState?.state;
  if (state === 'synced') return 'is-unlocked';
  if (state === 'conflict' || state === 'passphrase-locked' || state === 'offline') return 'is-locked';
  if (state === 'error') return 'is-danger';
  return '';
});
</script>
