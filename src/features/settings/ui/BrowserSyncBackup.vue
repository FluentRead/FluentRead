<!--
@file src/features/settings/ui/BrowserSyncBackup.vue
文件职责：将浏览器原生同步（browser.storage.sync）接入多供应商云同步中心，提供免配置一键同步、实时存储配额进度条、敏感凭据 E2EE 门禁提醒与定时自动同步入口。
主要内容：绑定 browserSyncClient 到共用 RemoteConfigSync 界面，并在状态横幅的 telemetry 插槽渲染精确的已用/上限 KB 配额进度条与分片数量；在同步完成、删除备份或状态刷新后自动刷新配额读数，容量吃紧时提示关闭学习数据或切换其他供应商。
模块边界：只消费扩展后台返回的脱敏同步状态与配额摘要，不直接访问 browser.storage.sync，不读写用户配置或 API 密钥。
-->
<template>
  <RemoteConfigSync
    :client="browserSyncClient"
    :provider="providerLabel"
    kind="browser-sync"
    require-custom-passphrase-for-sensitive
    :account-display="t('settings.cloudHub.browserSync.accountLabel')"
    @busy="emit('busy', $event)"
    @status-updated="handleStatusUpdated"
  >
    <template #telemetry>
      <div v-if="quota" class="browser-quota" data-testid="browser-sync-quota">
        <div class="browser-quota-header">
          <strong>{{ t('settings.cloudHub.browserSync.quotaTitle') }}</strong>
          <span data-testid="browser-sync-quota-text">
            {{ t('settings.cloudHub.browserSync.quotaUsage', {used: usedKb, max: maxKb, chunks: quota.chunkCount}) }}
          </span>
        </div>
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
        <el-alert
          v-if="!quota.fits || quotaPercent >= 92"
          :title="t('settings.cloudHub.browserSync.quotaFull')"
          type="warning"
          :closable="false"
          show-icon
          data-testid="browser-sync-quota-warning"
        />
      </div>
    </template>

    <template #connection="{status}">
      <p v-if="status?.available && !status.lastSyncedAt" class="browser-sync-hint" data-testid="browser-sync-hint">
        {{ t('settings.cloudHub.browserSync.zeroConfigHint') }}
      </p>
    </template>
  </RemoteConfigSync>
</template>

<script setup lang="ts">
import {computed, onUnmounted, ref} from 'vue';
import {ElAlert} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import {useUiI18n} from '@/src/ui/i18n';
import {browserSyncClient, type BrowserSyncQuotaStatus} from '@/src/services/config/browserSyncClient';
import type {DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
import RemoteConfigSync from './RemoteConfigSync.vue';

const emit = defineEmits<{
  busy: [value: boolean];
  statusUpdated: [status: DriveSyncStatus];
}>();

const {t} = useUiI18n();
const providerLabel = computed(() => t('settings.cloudHub.provider.browser-sync.name'));
const quota = ref<BrowserSyncQuotaStatus | null>(null);
let alive = true;

const quotaPercent = computed(() => {
  if (!quota.value) return 0;
  return Math.max(0, Math.min(100, Math.round(quota.value.percent)));
});
const usedKb = computed(() => quota.value ? (quota.value.usedBytes / 1024).toFixed(1) : '0.0');
const maxKb = computed(() => quota.value ? Math.round(quota.value.maxBytes / 1024) : 90);
const quotaToneClass = computed(() => {
  if (!quota.value) return '';
  if (!quota.value.fits || quotaPercent.value >= 92) return 'is-danger';
  if (quotaPercent.value >= 75) return 'is-warning';
  return '';
});

async function refreshQuota() {
  try {
    const next = await browserSyncClient.quotaStatus();
    if (alive) quota.value = next;
  } catch {
    if (alive) quota.value = null;
  }
}

function handleStatusUpdated(nextStatus: DriveSyncStatus) {
  emit('statusUpdated', nextStatus);
  void refreshQuota();
}

onUnmounted(() => {
  alive = false;
});
</script>

<style scoped>
.browser-sync-hint {
  margin: 0 0 var(--fr-space-4, 16px);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.65;
  color: var(--muted, var(--el-text-color-secondary));
}
</style>
