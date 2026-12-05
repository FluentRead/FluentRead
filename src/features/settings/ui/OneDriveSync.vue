<!--
@file src/features/settings/ui/OneDriveSync.vue
文件职责：将 Microsoft OneDrive 加密同步接入多供应商云同步中心，并在构建未注入 WXT_ONEDRIVE_CLIENT_ID 时给出清晰友好的说明与替代建议。
主要内容：绑定 oneDriveSyncClient 到共用 RemoteConfigSync 界面并透传首帧缓存状态，开启 OAuth 更换账号入口；当后台返回未配置或不支持状态时在连接槽位展示结构化提示卡片，引导用户改用免配置的浏览器原生同步或 GitHub Gist。
模块边界：不读取 OAuth 令牌、不发起 Graph 请求；认证、PKCE 会话与加密读写由扩展后台和 RemoteConfigSync 协调完成。
-->
<template>
  <RemoteConfigSync
    :client="oneDriveSyncClient"
    provider="Microsoft OneDrive"
    kind="onedrive"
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
        data-testid="onedrive-unavailable"
      >
        <strong>{{ isUnconfigured(status.reason) ? t('settings.cloudHub.oauth.unconfiguredTitle', {provider: 'Microsoft OneDrive'}) : resolveReason(status.reason) }}</strong>
        <p>{{ isUnconfigured(status.reason) ? t('settings.cloudHub.oauth.onedriveUnconfiguredHint') : t('settings.cloudHub.recommendation') }}</p>
      </div>
    </template>
  </RemoteConfigSync>
</template>

<script setup lang="ts">
import {useUiI18n} from '@/src/ui/i18n';
import RemoteConfigSync from './RemoteConfigSync.vue';
import {oneDriveSyncClient} from '@/src/services/config/oneDriveSyncClient';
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
  return reason === 'settings.onedrive.error.notConfigured';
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
