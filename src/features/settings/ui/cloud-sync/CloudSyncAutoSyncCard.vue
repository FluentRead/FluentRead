<!--
@file src/features/settings/ui/cloud-sync/CloudSyncAutoSyncCard.vue
文件职责：为非交互式云同步供应商（WebDAV、GitHub Gist、浏览器原生同步）提供统一的定时自动同步开关、周期分段选择与实时状态卡片。
主要内容：展示自动同步总开关、状态语义徽章（已同步/待解锁口令/存在冲突/离线/待重试/待机）、30 分钟至 24 小时分段间隔选择器、立即执行安全合并按钮及当前自动同步状态说明。
模块边界：只接收自动同步状态快照并向上发出开关、间隔和立即执行事件；不持有后台定时任务状态或直接调用浏览器 alarms API。
-->
<template>
  <div class="cloud-autosync" data-testid="cloud-auto-sync-card">
    <div class="cloud-scope-option">
      <label :for="`${kind}-auto-sync-enabled`">
        <strong class="e2ee-title">
          <span>{{ t('settings.cloud.autoSync.title') }}</span>
          <span v-if="autoSyncState?.enabled" class="e2ee-badge" :class="badgeClass" data-testid="cloud-auto-sync-badge">{{ badgeLabel }}</span>
        </strong>
        <span :id="`${kind}-auto-sync-description`">{{ t('settings.cloud.autoSync.description') }}</span>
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
      <span class="e2ee-lbl">{{ t('settings.cloud.autoSync.interval') }}</span>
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
</template>

<script setup lang="ts">
import {computed} from 'vue';
import {ElSwitch} from 'element-plus';
import 'element-plus/es/components/switch/style/css';
import {useUiI18n} from '@/src/ui/i18n';
import type {CloudSyncProviderId} from '@/src/core/config/cloudSync';
import type {CloudAutoSyncIntervalMinutes, CloudAutoSyncStatus} from '@/src/services/config/cloudAutoSync';

const props = defineProps<{
  kind: CloudSyncProviderId;
  autoSyncState: CloudAutoSyncStatus | null;
  disabled: boolean;
}>();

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
