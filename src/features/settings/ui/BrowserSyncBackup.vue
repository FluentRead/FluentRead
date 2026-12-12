<!--
@file src/features/settings/ui/BrowserSyncBackup.vue
文件职责：将浏览器原生同步（browser.storage.sync）接入多供应商云同步中心，提供免配置一键同步、顶部状态条内联配额胶囊、敏感凭据 E2EE 门禁提醒与定时自动同步入口。
主要内容：绑定 browserSyncClient 到共用 RemoteConfigSync 界面并透传首帧缓存状态；在顶部状态横幅右侧以轻量单行胶囊展示已用/上限 KB 与进度条（悬停 ⓘ 气泡显示分片数），仅在容量吃紧时展开底部告警条；同步完成或状态刷新后自动更新配额读数。
模块边界：只消费扩展后台返回的脱敏同步状态与配额摘要，不直接访问 browser.storage.sync，不读写用户配置或 API 密钥。
-->
<template>
  <RemoteConfigSync
    :client="browserSyncClient"
    :provider="providerLabel"
    kind="browser-sync"
    require-custom-passphrase-for-sensitive
    :account-display="t('settings.cloudHub.browserSync.accountLabel')"
    :initial-status="initialStatus"
    @busy="emit('busy', $event)"
    @status-updated="handleStatusUpdated"
  >
    <template #hero-right>
      <div v-if="quota?.available" class="browser-quota-pill" data-testid="browser-sync-quota">
        <div
          class="browser-quota-track"
          role="progressbar"
          :aria-label="t('settings.cloudHub.browserSync.quotaTitle')"
          :aria-valuenow="quotaPercent"
          aria-valuemin="0"
          aria-valuemax="100"
          data-testid="browser-sync-quota-bar"
        >
          <div class="browser-quota-fill" :class="quotaToneClass" :style="{width: `${quotaPercent}%`}" />
        </div>
        <span class="browser-quota-value" data-testid="browser-sync-quota-text">{{ usedKb }} / {{ maxKb }} KB</span>
        <el-tooltip effect="light" placement="top" :show-after="200" :content="quotaTooltip">
          <button
            type="button"
            class="cloud-info-btn"
            :aria-label="quotaTooltip"
            data-testid="browser-sync-quota-help"
          >
            <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.3" />
              <path d="M8 7.2v3.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
              <circle cx="8" cy="4.9" r="0.75" fill="currentColor" />
            </svg>
          </button>
        </el-tooltip>
      </div>
    </template>

    <template v-if="quota?.available && (!quota.fits || quotaPercent >= 92)" #telemetry>
      <el-alert
        :title="t('settings.cloudHub.browserSync.quotaFull')"
        type="warning"
        :closable="false"
        show-icon
        data-testid="browser-sync-quota-warning"
      />
    </template>
  </RemoteConfigSync>
</template>

<script setup lang="ts">
import {computed, onActivated, onDeactivated, onUnmounted, ref} from 'vue';
import {ElAlert, ElTooltip} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/tooltip/style/css';
import {useUiI18n} from '@/src/ui/i18n';
import {browserSyncClient, type BrowserSyncQuotaStatus} from '@/src/services/config/browserSyncClient';
import type {DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
import RemoteConfigSync from './RemoteConfigSync.vue';

defineProps<{
  initialStatus?: DriveSyncStatus;
}>();

const emit = defineEmits<{
  busy: [value: boolean];
  statusUpdated: [status: DriveSyncStatus];
}>();

const {t} = useUiI18n();
const providerLabel = computed(() => t('settings.cloudHub.provider.browser-sync.name'));
const quota = ref<BrowserSyncQuotaStatus | null>(null);
let alive = true;
let quotaSeq = 0;
let deactivated = false;

const quotaPercent = computed(() => {
  if (!quota.value) return 0;
  return Math.max(0, Math.min(100, Math.round(quota.value.percent)));
});
const usedKb = computed(() => quota.value ? (quota.value.usedBytes / 1024).toFixed(1) : '0.0');
const maxKb = computed(() => quota.value ? Math.round(quota.value.maxBytes / 1024) : 90);
const quotaTooltip = computed(() => (
  quota.value
    ? t('settings.cloudHub.browserSync.quotaUsage', {used: usedKb.value, max: maxKb.value, chunks: quota.value.chunkCount})
    : ''
));
const quotaToneClass = computed(() => {
  if (!quota.value) return '';
  if (!quota.value.fits || quotaPercent.value >= 92) return 'is-danger';
  if (quotaPercent.value >= 75) return 'is-warning';
  return '';
});

async function refreshQuota() {
  const seq = ++quotaSeq;
  try {
    const next = await browserSyncClient.quotaStatus();
    if (alive && seq === quotaSeq) quota.value = next;
  } catch {
    if (alive && seq === quotaSeq) quota.value = null;
  }
}

function handleStatusUpdated(nextStatus: DriveSyncStatus) {
  emit('statusUpdated', nextStatus);
  void refreshQuota();
}

onDeactivated(() => {
  deactivated = true;
});

onActivated(() => {
  if (!deactivated) return;
  deactivated = false;
  void refreshQuota();
});

onUnmounted(() => {
  alive = false;
});
</script>
