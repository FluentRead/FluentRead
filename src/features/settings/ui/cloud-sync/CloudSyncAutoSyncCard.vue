<!--
@file src/features/settings/ui/cloud-sync/CloudSyncAutoSyncCard.vue
文件职责：在双列安全与同步工具区右列承载精简的定时自动同步控制与 OAuth 手动按次同步说明卡，长文案全部收敛至悬停气泡以保持卡片冷静等高。
主要内容：支持自动同步且供应商可用时展示标题、ⓘ 悬停说明与开关，关闭态仅保留单行空闲状态，开启后按需展开紧凑周期分段与立即安全合并入口；手动 OAuth 供应商或未配置态呈现等高极简的单行「手动按次同步」与 ⓘ 悬停说明。
模块边界：只接收自动同步状态快照与支持标记并向上发出开关、间隔和立即执行事件；不持有后台定时任务状态或直接调用浏览器 alarms API。
-->
<template>
  <div v-if="supported && available" class="cloud-autosync cloud-utility-card" data-testid="cloud-auto-sync-card">
    <div class="cloud-utility-head">
      <div class="cloud-utility-label">
        <span class="cloud-utility-title-row">
          <span class="cloud-utility-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.35" />
              <path d="M8 5v3.2l2.2 1.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
          <label :for="`${kind}-auto-sync-enabled`" class="e2ee-title">
            <span>{{ t('settings.cloud.autoSync.title') }}</span>
          </label>
          <el-tooltip effect="light" placement="top" :show-after="200">
            <template #content>
              <div class="cloud-tooltip-copy">{{ t('settings.cloud.autoSync.description') }}</div>
            </template>
            <button
              type="button"
              class="cloud-info-btn"
              :aria-label="t('settings.cloud.autoSync.description')"
              data-testid="cloud-auto-sync-help"
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.3" />
                <path d="M8 7.2v3.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
                <circle cx="8" cy="4.9" r="0.75" fill="currentColor" />
              </svg>
            </button>
          </el-tooltip>
        </span>
        <div class="cloud-utility-status-row">
          <span v-if="autoSyncState?.enabled" class="e2ee-badge" :class="badgeClass" data-testid="cloud-auto-sync-badge">{{ badgeLabel }}</span>
          <span v-if="autoSyncState?.enabled" class="cloud-utility-caption" role="status" data-testid="cloud-auto-sync-status">{{ statusText }}</span>
          <span v-else class="cloud-utility-caption">{{ t('settings.cloud.autoSync.statusIdle') }}</span>
        </div>
        <span :id="`${kind}-auto-sync-description`" class="cloud-sr-only">{{ t('settings.cloud.autoSync.description') }}</span>
      </div>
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
    <div v-if="autoSyncState && autoSyncState.enabled" class="cloud-autosync-controls">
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
        size="small"
        :disabled="disabled"
        data-testid="cloud-auto-sync-run-now"
        @click="emit('runNow')"
      >
        {{ t('settings.cloud.autoSync.runNow') }}
      </el-button>
    </div>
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
          <el-tooltip effect="light" placement="top" :show-after="200">
            <template #content>
              <div class="cloud-tooltip-copy">{{ t(supported ? 'settings.cloud.autoSync.description' : 'settings.cloudHub.autoSync.manualHint') }}</div>
            </template>
            <button
              type="button"
              class="cloud-info-btn"
              :aria-label="t(supported ? 'settings.cloud.autoSync.description' : 'settings.cloudHub.autoSync.manualHint')"
              data-testid="cloud-auto-sync-help"
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.3" />
                <path d="M8 7.2v3.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
                <circle cx="8" cy="4.9" r="0.75" fill="currentColor" />
              </svg>
            </button>
          </el-tooltip>
        </span>
        <div class="cloud-utility-status-row">
          <span class="cloud-utility-caption">{{ t(supported ? 'settings.cloud.autoSync.statusIdle' : 'settings.cloudHub.autoSync.manualTitle') }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import {ElSwitch, ElTooltip} from 'element-plus';
import 'element-plus/es/components/switch/style/css';
import 'element-plus/es/components/tooltip/style/css';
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
