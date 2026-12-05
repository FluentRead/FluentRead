<!--
@file src/features/settings/ui/DropboxSync.vue
文件职责：将 Dropbox 隔离应用目录加密同步接入多供应商云同步中心，并在构建未注入 WXT_DROPBOX_APP_KEY 时展示明确的不可用原因与替代方案。
主要内容：绑定 dropboxSyncClient 到共用 RemoteConfigSync 界面并透传首帧缓存状态，启用 OAuth 账号切换入口；当构建未提供应用密钥或浏览器环境不支持 identity 授权时在连接区给出温和提示。
模块边界：不接触 Dropbox 访问令牌或内容接口，不保存凭据；所有 OAuth PKCE 会话与条件写入逻辑位于扩展后台与共用组件。
-->
<template>
  <RemoteConfigSync
    :client="dropboxSyncClient"
    provider="Dropbox"
    kind="dropbox"
    allow-switch-account
    :initial-status="initialStatus"
    @busy="emit('busy', $event)"
    @status-updated="emit('statusUpdated', $event)"
  >
    <template #connection="{status}">
      <div
        v-if="status && !status.available"
        class="oauth-unavailable-card"
        role="status"
        data-testid="dropbox-unavailable"
      >
        <strong>{{ isUnconfigured(status.reason) ? t('settings.cloudHub.oauth.unconfiguredTitle', {provider: 'Dropbox'}) : resolveReason(status.reason) }}</strong>
        <p>{{ isUnconfigured(status.reason) ? t('settings.cloudHub.oauth.dropboxUnconfiguredHint') : t('settings.cloudHub.recommendation') }}</p>
      </div>
    </template>
  </RemoteConfigSync>
</template>

<script setup lang="ts">
import {useUiI18n} from '@/src/ui/i18n';
import RemoteConfigSync from './RemoteConfigSync.vue';
import {dropboxSyncClient} from '@/src/services/config/dropboxSyncClient';
import type {DriveSyncStatus} from '@/src/services/config/remoteConfigSync';

defineProps<{
  initialStatus?: DriveSyncStatus;
}>();

const emit = defineEmits<{
  busy: [value: boolean];
  statusUpdated: [status: DriveSyncStatus];
}>();

const {t, translateLegacy} = useUiI18n();

function isUnconfigured(reason: string): boolean {
  return reason === 'settings.dropbox.error.notConfigured';
}

function resolveReason(reason: string): string {
  const localized = t(reason);
  return localized !== reason ? localized : translateLegacy(reason);
}
</script>

<style scoped>
.oauth-unavailable-card {
  display: grid;
  gap: 4px;
  margin-bottom: var(--fr-space-3, 12px);
  padding: 10px 14px;
  border: 1px solid var(--line, var(--el-border-color-lighter));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-info-soft, var(--el-fill-color-light));
}
.oauth-unavailable-card strong {
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  color: var(--ink, var(--el-text-color-primary));
}
.oauth-unavailable-card p {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
  color: var(--muted, var(--el-text-color-secondary));
}
</style>
