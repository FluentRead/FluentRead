<!--
@file src/features/settings/ui/WebDavBackup.vue
文件职责：在左下主要操作区提供 WebDAV 设置与同步入口，右侧显示账号、服务器和同步时间，接入 WebDAV 配置云备份。
主要内容：已有 WebDAV 目录和可留空的备份子目录、应用密码输入、只读测试与测试后保存；同步或删除前刷新连接摘要并显示实际备份目录，密码不回显。
模块边界：只向可信后台发送连接参数，不直接请求 WebDAV；共用 RemoteConfigSync 的预览和确认流程。
-->
<template>
  <RemoteConfigSync
    ref="syncUi"
    :client="client"
    provider="WebDAV"
    kind="webdav"
    :account-display="connection?.username"
    :location-display="backupDirectory"
    :initial-status="initialStatus"
    @busy="setSyncBusy"
    @status-updated="emit('statusUpdated', $event)"
  >
    <template #delete-account>{{ connection?.username }}</template>
    <template #delete-location><p v-if="connection" data-testid="webdav-delete-server">{{ backupDirectory }}</p></template>
    <template #connection>
      <div v-if="!connection" class="webdav-connection">
        <div><strong>{{ t('settings.webdav.notConfigured') }}</strong><p>{{ t('settings.webdav.connectionHint') }}</p></div>
      </div>
      <el-alert v-if="error && !settingsVisible" :title="error" type="error" :closable="false" show-icon />
    </template>
    <template #actions="{available, busy: syncActionBusy, sync}">
      <el-button :type="connection ? 'default' : 'primary'" :loading="settingsBusy && action === 'load'" :disabled="busy" data-testid="webdav-setup" @click="openSettings">{{ t(connection ? 'settings.webdav.editConnection' : 'settings.webdav.setup') }}</el-button>
      <el-button v-if="connection && available" type="primary" :loading="syncActionBusy" :disabled="busy" :aria-label="t('settings.cloud.syncNow', {provider: 'WebDAV'})" data-testid="webdav-sync-now" @click="sync">{{ t('settings.cloudHub.hero.syncAction') }}</el-button>
    </template>
    <template #record="{status, statusText}">
      <template v-if="connection">
        <span data-testid="webdav-account">{{ t('settings.cloud.currentAccount', {email: connection.username}) }}</span>
        <span data-testid="webdav-server">{{ backupDirectory }}</span>
        <span data-testid="cloud-hero-last-sync">{{ matchesConnectionAccount(connection, status?.account?.id) && status?.lastSyncedAt ? statusText : t('settings.cloudHub.hero.notSyncedYet') }}</span>
      </template>
      <span v-else>{{ t('settings.webdav.notConfigured') }}</span>
    </template>
  </RemoteConfigSync>
  <el-dialog v-model="settingsVisible" :title="t('settings.webdav.connectionTitle')" class="webdav-settings-dialog fluentread-webdav-connection-dialog" width="min(540px, calc(100vw - 24px))" :close-on-click-modal="!settingsBusy" :close-on-press-escape="!settingsBusy" :show-close="!settingsBusy" destroy-on-close @closed="handleSettingsClosed">
    <form id="webdav-connection-form" class="webdav-form" @submit.prevent="save">
      <label for="webdav-url">{{ t('settings.webdav.url') }}</label><el-input id="webdav-url" v-model="draft.url" placeholder="https://cloud.example.com/dav/" :disabled="settingsBusy" :maxlength="4096" autocomplete="off" />
      <label for="webdav-backup-path">{{ t('settings.webdav.backupPath') }}</label><el-input id="webdav-backup-path" v-model="draft.backupPath" :disabled="settingsBusy" :maxlength="1024" autocomplete="off" aria-describedby="webdav-backup-path-hint" />
      <p id="webdav-backup-path-hint" class="webdav-hint">{{ t('settings.webdav.backupPathHint') }}</p>
      <label for="webdav-username">{{ t('settings.webdav.username') }}</label><el-input id="webdav-username" v-model="draft.username" :disabled="settingsBusy" :maxlength="512" autocomplete="off" />
      <label for="webdav-password">{{ t('settings.webdav.password') }}</label><el-input id="webdav-password" v-model="draft.password" type="password" show-password :placeholder="canKeepPassword ? t('settings.webdav.passwordSaved') : t('settings.webdav.passwordHint')" :disabled="settingsBusy" :maxlength="4096" autocomplete="new-password" />
      <p class="webdav-hint">{{ t('settings.webdav.connectionHint') }} <a :href="guideUrl" target="_blank" rel="noopener noreferrer">{{ t('settings.webdav.openGuide') }}</a></p>
      <template v-if="insecure"><el-alert :title="t('settings.webdav.httpWarning')" type="warning" :closable="false" show-icon /><label class="webdav-http-consent"><input v-model="draft.allowInsecure" type="checkbox" :disabled="settingsBusy" /><span>{{ t('settings.webdav.httpConsent') }}</span></label></template>
      <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
      <el-alert v-if="tested" :title="t('settings.webdav.testSuccess')" type="success" :closable="false" show-icon />
      <el-button v-if="connection" link type="danger" :disabled="settingsBusy" data-testid="webdav-clear" @click="clearConnection">{{ t('settings.webdav.clear') }}</el-button>
    </form>
    <template #footer><div class="webdav-footer"><el-button :disabled="settingsBusy" @click="settingsVisible = false">{{ t('settings.drive.cancelSync') }}</el-button><el-button :loading="settingsBusy && action === 'test'" :disabled="settingsBusy || !ready" data-testid="webdav-test" @click="test">{{ t('settings.webdav.test') }}</el-button><el-button type="primary" :loading="settingsBusy && action === 'save'" :disabled="settingsBusy || !ready" data-testid="webdav-save" @click="save">{{ t('settings.webdav.save') }}</el-button></div></template>
  </el-dialog>
</template>
<script setup lang="ts">
import {computed, onUnmounted, reactive, ref, watch} from 'vue';
import {ElAlert, ElMessage, ElMessageBox} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import {useUiI18n} from '@/src/ui/i18n';
import {webDavBackupClient as connectionClient} from '@/src/services/config/webDavBackupClient';
import {CloudBackupRequestError, type CloudBackupPrepareOptions} from '@/src/services/config/cloudBackupClient';
import {WEBDAV_DEFAULT_BACKUP_PATH, type WebDavConnectionSummary} from '@/src/platform/webdav/connection';
import RemoteConfigSync from './RemoteConfigSync.vue';
import {useSettingsActionContext} from '../model/useSettingsActionContext';
import type {DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
defineProps<{initialStatus?: DriveSyncStatus}>();
const emit = defineEmits<{busy: [value: boolean]; statusUpdated: [status: DriveSyncStatus]}>();
const {t, translateLegacy, language} = useUiI18n();
const connection = ref<WebDavConnectionSummary | null>(null);
const backupDirectory = computed(() => connection.value ? new URL(connection.value.backupPath ?? WEBDAV_DEFAULT_BACKUP_PATH, connection.value.url).href : '');
const settingsVisible = ref(false);
const settingsBusy = ref(false);
const syncBusy = ref(false);
const busy = computed(() => settingsBusy.value || syncBusy.value);
const settingsContext = useSettingsActionContext(() => settingsVisible.value, () => [connection.value?.revision]);
watch(() => busy.value || settingsVisible.value, value => emit('busy', value));
const syncUi = ref<InstanceType<typeof RemoteConfigSync>>();
const error = ref('');
const tested = ref(false);
const action = ref('');
let alive = true;
onUnmounted(() => {alive = false; draft.password = '';});
function matchesConnectionAccount(saved: WebDavConnectionSummary | null, accountId?: string): boolean {
  if (!saved || !accountId) return false;
  const backupPath = saved.backupPath ?? WEBDAV_DEFAULT_BACKUP_PATH;
  return accountId === `webdav:${saved.url}${backupPath}:${saved.username}` || accountId === `webdav:${saved.revision}`;
}
function handleSettingsClosed() {
  draft.password = '';
  error.value = '';
  tested.value = false;
}
async function refreshConnection() {
  const saved = await connectionClient.settings();
  if (alive) connection.value = saved;
  return saved;
}
const client = {
  ...connectionClient,
  async status() {
    const [result] = await Promise.all([connectionClient.status(), refreshConnection()]);
    return result;
  },
  async prepare(includeSensitive = false, options?: CloudBackupPrepareOptions) {
    const before = await refreshConnection();
    const result = options === undefined
      ? await connectionClient.prepare(includeSensitive)
      : await connectionClient.prepare(includeSensitive, options);
    try {
      const saved = await refreshConnection();
      if (!saved || (before && saved.revision !== before.revision) || !matchesConnectionAccount(saved, result.account.id)) throw new CloudBackupRequestError('同步连接已变化，请重新生成预览', 'settings.cloud.connectionChanged');
      return result;
    } catch (failure) {
      await connectionClient.cancel(result.id).catch(() => undefined);
      throw failure;
    }
  },
  async prepareDelete() {
    const before = await refreshConnection();
    const result = await connectionClient.prepareDelete();
    try {
      const saved = await refreshConnection();
      if (!saved || (before && saved.revision !== before.revision) || !matchesConnectionAccount(saved, result.account.id)) throw new CloudBackupRequestError('同步连接已变化，请重新生成预览', 'settings.cloud.connectionChanged');
      return result;
    } catch (failure) {await connectionClient.cancel(result.id).catch(() => undefined); throw failure;}
  },
};
const draft = reactive({url: '', backupPath: WEBDAV_DEFAULT_BACKUP_PATH, username: '', password: '', allowInsecure: false, revision: null as string | null});
const insecure = computed(() => /^http:\/\//iu.test(draft.url.trim()));
const canKeepPassword = computed(() => Boolean(connection.value?.hasPassword && draft.url.trim().replace(/\/+$/u, '') === connection.value.url.replace(/\/+$/u, '') && draft.username.trim() === connection.value.username));
const ready = computed(() => Boolean(draft.url.trim() && draft.username.trim() && (draft.password || canKeepPassword.value) && (!insecure.value || draft.allowInsecure)));
const guideUrl = computed(() => `https://read.thinkstu.com/${language.value === 'zh-CN' ? '' : 'en/'}guide/webdav`);
watch(draft, () => {tested.value = false;});
function setSyncBusy(value: boolean) {syncBusy.value = value;}
async function perform(nextAction: string, operation: () => Promise<void>) {
  if (!alive || settingsBusy.value) return;
  settingsBusy.value = true; action.value = nextAction; error.value = '';
  try {await operation();} catch (failure) {if (!alive) return; error.value = failure instanceof CloudBackupRequestError && failure.errorKey ? t(failure.errorKey, failure.params) : failure instanceof Error ? translateLegacy(failure.message) : t('settings.webdav.error.failure');}
  finally {settingsBusy.value = false; action.value = '';}
}
async function openSettings() {
  if (busy.value) return;
  await perform('load', async () => {
    const saved = await client.settings();
    if (!alive) return;
    connection.value = saved;
    // 展示可读目录名，保留开头空白、百分号、问号和片段字符的编码，确保重新提交仍指向同一目录。
    const backupPath = decodeURIComponent(connection.value?.backupPath ?? WEBDAV_DEFAULT_BACKUP_PATH).replace(/^\s+|[?#%]/gu, encodeURIComponent);
    Object.assign(draft, {url: connection.value?.url ?? '', backupPath, username: connection.value?.username ?? '', password: '', allowInsecure: connection.value?.allowInsecure ?? false, revision: connection.value?.revision ?? null});
    tested.value = false; settingsVisible.value = true;
  });
}
async function test() {if (ready.value) await perform('test', async () => {await client.test({...draft}); tested.value = true;});}
async function save() {if (ready.value) await perform('save', async () => {
  const saved = await client.save({...draft});
  if (!alive) return;
  connection.value = saved; draft.password = ''; settingsVisible.value = false;
  await syncUi.value?.refreshStatus(); if (alive) ElMessage.success(t('settings.webdav.saveSuccess'));
});}
async function clearConnection() {
  if (!settingsContext.active.value || busy.value) return;
  const current = settingsContext.capture(), revision = connection.value?.revision ?? null;
  try {await ElMessageBox.confirm(t('settings.webdav.clearDescription'), t('settings.webdav.clear'), {confirmButtonText: t('settings.webdav.clear'), cancelButtonText: t('settings.drive.cancelSync'), type: 'warning'});} catch {return;}
  if (!current() || busy.value) return;
  await perform('clear', async () => {
    await client.clear(revision);
    if (!current()) return;
    connection.value = null; draft.password = ''; settingsVisible.value = false;
    await syncUi.value?.refreshStatus(); if (alive) ElMessage.success(t('settings.webdav.cleared'));
  });
}
</script>
<style scoped>
.webdav-connection {margin-bottom:12px; padding:10px 14px; border:1px solid var(--line, var(--el-border-color-lighter)); border-radius:var(--fr-radius-md, 10px); background:var(--surface-soft, var(--el-fill-color-light));}
.webdav-connection>div {display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 10px; min-width:0;}
.webdav-connection strong {font-size:var(--fr-text-sm, 12px); font-weight:600; overflow-wrap:anywhere;}
.webdav-connection p {color:var(--muted, var(--el-text-color-secondary)); font-size:var(--fr-text-sm, 12px); line-height:1.55; margin:0; overflow-wrap:anywhere;}
.webdav-form {display:grid; gap:8px;}
.webdav-form>label {font-size:13px; font-weight:500; margin-top:6px; color:var(--el-text-color-primary);}
.webdav-form>label:first-child {margin-top:0;}
.webdav-hint {font-size:12px; line-height:1.55; color:var(--el-text-color-secondary); margin:0 0 6px;}
.webdav-hint a {color:var(--el-color-primary);}
.webdav-http-consent {display:flex; gap:8px; align-items:flex-start; font-size:12px; line-height:1.6;}
.webdav-http-consent input {margin:3px 0 0; accent-color:var(--el-color-primary);}
.webdav-form>.el-button {justify-self:start; margin-top:12px;}
.webdav-footer {display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap;}
.webdav-footer .el-button {margin:0;}
:global(.fluentread-webdav-connection-dialog) {display:flex; flex-direction:column; max-height:calc(100dvh - 32px); margin:16px auto;}
:global(.fluentread-webdav-connection-dialog .el-dialog__body) {min-height:0; overflow-y:auto;}
:global(.fluentread-webdav-connection-dialog .el-dialog__footer) {border-top:1px solid var(--el-border-color-lighter);}
@media(max-width:600px) {.webdav-record {flex:none; width:100%; margin-inline-start:0; text-align:left;}.webdav-footer {display:grid; grid-template-columns:1fr 1fr;}.webdav-footer>.el-button:last-child {grid-column:1 / -1;}.webdav-footer .el-button {height:auto; min-height:34px; white-space:normal; line-height:1.5;}}
</style>
