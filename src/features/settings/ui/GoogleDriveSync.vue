<!--
@file src/features/settings/ui/GoogleDriveSync.vue
文件职责：把 Google Drive 作为配置云备份的一种存储方式接入新版多供应商云同步界面。
主要内容：注入既有 Google Drive 后台客户端、供应商名称与首帧缓存状态；支持每次操作的 Google 账号授权与更换账号入口，并将忙碌与同步状态向上透传给云同步中心。
模块边界：不读取配置或令牌；状态横幅、范围选择、自定义端到端加密与预览确认均由 RemoteConfigSync 统一实现。
-->
<template>
  <RemoteConfigSync
    :client="googleDriveSyncClient"
    provider="Google Drive"
    kind="google-drive"
    allow-switch-account
    :initial-status="initialStatus"
    @busy="emit('busy', $event)"
    @status-updated="emit('statusUpdated', $event)"
  />
</template>

<script setup lang="ts">
import RemoteConfigSync from './RemoteConfigSync.vue';
import {googleDriveSyncClient} from '@/src/services/config/googleDriveSyncClient';
import type {DriveSyncStatus} from '@/src/services/config/remoteConfigSync';

defineProps<{
  initialStatus?: DriveSyncStatus;
}>();

const emit = defineEmits<{
  busy: [value: boolean];
  statusUpdated: [status: DriveSyncStatus];
}>();
</script>
