<!--
@file src/features/settings/ui/GitHubGistSync.vue
文件职责：在云同步中心提供 GitHub Gist 个人访问令牌（PAT）引导配置、私密 Gist 直达链接、过度权限告警及定时自动同步入口。
主要内容：通过受控弹窗完成最小 gist 权限 PAT 输入、可选私密 Gist ID 填写、只读连接测试、测试并保存及清除连接；在状态横幅展示已验证账号、私密 Gist 快捷链接与过度 OAuth Scope 告警徽章，令牌明文仅在提交时传往后台且从不回显。
模块边界：只向可信扩展后台发送连接配置与同步请求，不直接调用 GitHub API；预览、合并、自定义端到端加密与安全删除由 RemoteConfigSync 统一承载。
-->
<template>
  <RemoteConfigSync
    ref="syncUi"
    :client="client"
    provider="GitHub Gist"
    kind="github-gist"
    :account-display="accountLabel"
    :location-display="locationSummary"
    :initial-status="initialStatus"
    @busy="setSyncBusy"
    @status-updated="emit('statusUpdated', $event)"
  >
    <template v-if="connection && safeGistUrl" #hero-right>
      <a
        :href="safeGistUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="gist-open-link"
        data-testid="github-gist-open-link"
      >
        {{ t('settings.cloudHub.gist.openGist') }}
      </a>
    </template>

    <template v-if="connection?.scopeWarning" #telemetry>
      <div class="gist-scope-warning" role="status" data-testid="github-gist-scope-warning">
        <span class="e2ee-badge is-locked">{{ t('settings.cloudHub.gist.scopeWarningBadge') }}</span>
        <p>{{ t('settings.cloudHub.gist.scopeWarningText') }}</p>
      </div>
    </template>

    <template #delete-account>{{ connection ? `@${connection.username}` : '' }}</template>
    <template #delete-location>
      <p v-if="connection?.gistId" data-testid="github-gist-delete-location">Gist ID: {{ connection.gistId }}</p>
    </template>

    <template #connection>
      <div v-if="!connection" class="gist-connection" data-testid="github-gist-unconfigured">
        <strong>{{ t('settings.cloudHub.gist.notConfigured') }}</strong>
        <p>{{ t('settings.cloudHub.gist.connectionHint') }}</p>
      </div>
      <el-alert v-if="error && !settingsVisible" :title="error" type="error" :closable="false" show-icon class="gist-inline-error" />
    </template>

    <template #actions="{available, busy: syncActionBusy, sync}">
      <el-button
        :type="connection ? 'default' : 'primary'"
        :loading="settingsBusy && action === 'load'"
        :disabled="busy"
        data-testid="github-gist-setup"
        @click="openSettings"
      >
        {{ t(connection ? 'settings.cloudHub.gist.editConnection' : 'settings.cloudHub.gist.setup') }}
      </el-button>
      <el-button
        v-if="connection && available"
        type="primary"
        :loading="syncActionBusy"
        :disabled="busy"
        :aria-label="t('settings.cloud.syncNow', {provider: 'GitHub Gist'})"
        data-testid="github-gist-sync-now"
        @click="sync"
      >
        {{ t('settings.cloudHub.hero.syncAction') }}
      </el-button>
    </template>

    <template #record="{status, statusText}">
      <template v-if="connection">
        <span data-testid="github-gist-account">{{ accountLabel }}</span>
        <span v-if="locationSummary" data-testid="cloud-hero-location">{{ locationSummary }}</span>
        <span data-testid="cloud-hero-last-sync">{{ matchesConnectionAccount(connection, status?.account?.id) && status?.lastSyncedAt ? statusText : t('settings.cloudHub.hero.notSyncedYet') }}</span>
      </template>
      <span v-else data-testid="cloud-hero-last-sync">{{ t('settings.cloudHub.gist.notConfigured') }}</span>
    </template>
  </RemoteConfigSync>

  <el-dialog
    v-model="settingsVisible"
    :title="t('settings.cloudHub.gist.connectionTitle')"
    class="gist-settings-dialog fluentread-cloud-sync-dialog"
    width="min(540px, calc(100vw - 24px))"
    :close-on-click-modal="!settingsBusy"
    :close-on-press-escape="!settingsBusy"
    :show-close="!settingsBusy"
    destroy-on-close
    @closed="clearSensitiveDraft"
  >
    <form id="github-gist-connection-form" class="gist-form" @submit.prevent="save">
      <label for="github-gist-token">{{ t('settings.cloudHub.gist.tokenLabel') }}</label>
      <el-input
        id="github-gist-token"
        v-model="draft.token"
        type="password"
        show-password
        :placeholder="connection?.hasToken ? t('settings.cloudHub.gist.tokenSaved') : t('settings.cloudHub.gist.tokenPlaceholder')"
        :disabled="settingsBusy"
        :maxlength="512"
        autocomplete="new-password"
        data-testid="github-gist-token"
      />
      <p class="gist-hint">
        {{ t('settings.cloudHub.gist.tokenTip') }}
        <a
          href="https://github.com/settings/tokens/new?scopes=gist&description=FluentRead+Sync"
          target="_blank"
          rel="noopener noreferrer"
          data-testid="github-gist-create-token-link"
        >
          {{ t('settings.cloudHub.gist.createTokenLink') }}
        </a>
      </p>

      <label for="github-gist-id">{{ t('settings.cloudHub.gist.gistIdLabel') }}</label>
      <el-input
        id="github-gist-id"
        v-model="draft.gistId"
        :placeholder="t('settings.cloudHub.gist.gistIdPlaceholder')"
        :disabled="settingsBusy"
        :maxlength="128"
        autocomplete="off"
        data-testid="github-gist-id"
      />
      <p class="gist-hint">{{ t('settings.cloudHub.gist.gistIdHint') }}</p>

      <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon data-testid="github-gist-form-error" />
      <el-alert
        v-if="testedSummary"
        :title="t('settings.cloudHub.gist.testSuccess', {username: testedSummary.username})"
        type="success"
        :closable="false"
        show-icon
        data-testid="github-gist-test-success"
      />
      <el-alert
        v-if="testedSummary?.scopeWarning"
        :title="t('settings.cloudHub.gist.scopeWarningText')"
        type="warning"
        :closable="false"
        show-icon
        data-testid="github-gist-test-scope-warning"
      />

      <el-button
        v-if="connection"
        link
        type="danger"
        :disabled="settingsBusy"
        data-testid="github-gist-clear"
        @click="clearConnection"
      >
        {{ t('settings.cloudHub.gist.clear') }}
      </el-button>
    </form>

    <template #footer>
      <div class="gist-footer">
        <el-button :disabled="settingsBusy" data-testid="github-gist-cancel" @click="settingsVisible = false">
          {{ t('settings.drive.cancelSync') }}
        </el-button>
        <el-button
          :loading="settingsBusy && action === 'test'"
          :disabled="settingsBusy || !ready"
          data-testid="github-gist-test"
          @click="test"
        >
          {{ t('settings.cloudHub.gist.test') }}
        </el-button>
        <el-button
          type="primary"
          :loading="settingsBusy && action === 'save'"
          :disabled="settingsBusy || !ready"
          data-testid="github-gist-save"
          @click="save"
        >
          {{ t('settings.cloudHub.gist.save') }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import {computed, onUnmounted, reactive, ref, watch} from 'vue';
import {ElAlert, ElInput, ElMessage, ElMessageBox} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/input/style/css';
import {useUiI18n} from '@/src/ui/i18n';
import {githubGistSyncClient as connectionClient, type GitHubGistConnectionSummary} from '@/src/services/config/githubGistSyncClient';
import {CloudBackupRequestError, type CloudBackupPrepareOptions} from '@/src/services/config/cloudBackupClient';
import type {DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
import RemoteConfigSync from './RemoteConfigSync.vue';
import {useSettingsActionContext} from '../model/useSettingsActionContext';

defineProps<{
  initialStatus?: DriveSyncStatus;
}>();

const emit = defineEmits<{
  busy: [value: boolean];
  statusUpdated: [status: DriveSyncStatus];
}>();

const {t, translateLegacy} = useUiI18n();
const connection = ref<GitHubGistConnectionSummary | null>(null);
const settingsVisible = ref(false);
const settingsBusy = ref(false);
const syncBusy = ref(false);
const busy = computed(() => settingsBusy.value || syncBusy.value);
const settingsContext = useSettingsActionContext(() => settingsVisible.value, () => [connection.value?.revision]);
watch(() => busy.value || settingsVisible.value, value => emit('busy', value));

const syncUi = ref<InstanceType<typeof RemoteConfigSync>>();
const error = ref('');
const testedSummary = ref<GitHubGistConnectionSummary | null>(null);
const action = ref('');
let alive = true;

const draft = reactive({
  token: '',
  gistId: '',
  revision: null as string | null,
});

const accountLabel = computed(() => (
  connection.value ? t('settings.cloudHub.gist.accountLabel', {username: connection.value.username}) : ''
));
const locationSummary = computed(() => (
  connection.value?.gistId ? `Secret Gist (${connection.value.gistId.slice(0, 10)}…)` : ''
));
const safeGistUrl = computed(() => {
  const url = connection.value?.gistUrl;
  return url && /^https:\/\/gist\.github\.com\/[A-Za-z0-9._/-]+$/u.test(url) ? url : '';
});
const ready = computed(() => Boolean(draft.token.trim() || connection.value?.hasToken));

watch([() => draft.token, () => draft.gistId], () => {
  testedSummary.value = null;
});

function matchesConnectionAccount(saved: GitHubGistConnectionSummary | null, accountId?: string): boolean {
  if (!saved || !accountId) return false;
  return accountId === `github-gist:${saved.username}:${saved.gistId || 'default'}`
    || accountId === `github-gist:${saved.username}:${saved.revision}`;
}

function clearSensitiveDraft() {
  draft.token = '';
  error.value = '';
  testedSummary.value = null;
}

onUnmounted(() => {
  alive = false;
  clearSensitiveDraft();
});

async function refreshConnection() {
  const saved = await connectionClient.getConnection();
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
      if (!saved || (before && saved.revision !== before.revision) || !matchesConnectionAccount(saved, result.account.id)) {
        throw new CloudBackupRequestError('同步连接已变化，请重新生成预览', 'settings.cloud.connectionChanged');
      }
      return result;
    } catch (failure) {
      await connectionClient.cancel(result.id).catch(() => undefined);
      throw failure;
    }
  },
  async commit(...args: Parameters<typeof connectionClient.commit>) {
    const result = await connectionClient.commit(...args);
    await refreshConnection();
    return result;
  },
  async runAutoSyncNow() {
    const result = await connectionClient.runAutoSyncNow();
    await refreshConnection();
    return result;
  },
  async prepareDelete() {
    const before = await refreshConnection();
    const result = await connectionClient.prepareDelete();
    try {
      const saved = await refreshConnection();
      if (!saved || (before && saved.revision !== before.revision) || !matchesConnectionAccount(saved, result.account.id)) {
        throw new CloudBackupRequestError('同步连接已变化，请重新生成预览', 'settings.cloud.connectionChanged');
      }
      return result;
    } catch (failure) {
      await connectionClient.cancel(result.id).catch(() => undefined);
      throw failure;
    }
  },
  async commitDelete(id: string) {
    const result = await connectionClient.commitDelete(id);
    await refreshConnection();
    return result;
  },
};

function setSyncBusy(value: boolean) {
  syncBusy.value = value;
}

async function perform(nextAction: string, operation: () => Promise<void>) {
  if (!alive || settingsBusy.value) return;
  settingsBusy.value = true;
  action.value = nextAction;
  error.value = '';
  try {
    await operation();
  } catch (failure) {
    if (!alive) return;
    error.value = failure instanceof CloudBackupRequestError && failure.errorKey
      ? t(failure.errorKey, failure.params)
      : failure instanceof Error
        ? translateLegacy(failure.message)
        : t('settings.webdav.error.failure');
  } finally {
    if (alive) {
      settingsBusy.value = false;
      action.value = '';
    }
  }
}

async function openSettings() {
  if (busy.value) return;
  await perform('load', async () => {
    const saved = await refreshConnection();
    if (!alive) return;
    draft.token = '';
    draft.gistId = saved?.gistId ?? '';
    draft.revision = saved?.revision ?? null;
    testedSummary.value = null;
    settingsVisible.value = true;
  });
}

async function test() {
  if (!ready.value) return;
  await perform('test', async () => {
    const summary = await connectionClient.testConnection({
      token: draft.token,
      gistId: draft.gistId,
      revision: draft.revision,
    });
    if (alive) testedSummary.value = summary;
  });
}

async function save() {
  if (!ready.value) return;
  await perform('save', async () => {
    const saved = await connectionClient.saveConnection({
      token: draft.token,
      gistId: draft.gistId,
      revision: draft.revision,
    });
    if (!alive) return;
    connection.value = saved;
    clearSensitiveDraft();
    settingsVisible.value = false;
    await syncUi.value?.refreshStatus();
    if (alive) ElMessage.success(t('settings.cloudHub.gist.saveSuccess'));
  });
}

async function clearConnection() {
  if (!settingsContext.active.value || busy.value) return;
  const current = settingsContext.capture();
  const revision = connection.value?.revision ?? null;
  try {
    await ElMessageBox.confirm(
      t('settings.cloudHub.gist.clearDescription'),
      t('settings.cloudHub.gist.clear'),
      {
        confirmButtonText: t('settings.cloudHub.gist.clear'),
        cancelButtonText: t('settings.drive.cancelSync'),
        type: 'warning',
      },
    );
  } catch {
    return;
  }
  if (!current() || busy.value) return;
  await perform('clear', async () => {
    await connectionClient.clearConnection(revision);
    if (!current()) return;
    connection.value = null;
    clearSensitiveDraft();
    settingsVisible.value = false;
    await syncUi.value?.refreshStatus();
    if (alive) ElMessage.success(t('settings.cloudHub.gist.cleared'));
  });
}
</script>

<style scoped>
.gist-telemetry {
  display: grid;
  gap: 8px;
}
.gist-link-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.gist-open-link {
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  color: var(--brand-strong, var(--el-color-primary));
  text-decoration: none;
}
.gist-open-link:hover {
  text-decoration: underline;
}
.gist-open-link:focus-visible {
  outline: 2px solid var(--fr-focus-color, var(--el-color-primary));
  outline-offset: 2px;
  border-radius: 4px;
}
.gist-scope-warning {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 6px 10px;
  padding: 8px 10px;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-warning-soft, var(--el-color-warning-light-9));
}
.gist-scope-warning p {
  margin: 0;
  flex: 1 1 200px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
  color: var(--ink, var(--el-text-color-regular));
}
.gist-connection {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  margin-bottom: var(--fr-space-3, 12px);
  padding: 10px 14px;
  border: 1px solid var(--line, var(--el-border-color-lighter));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft, var(--el-fill-color-light));
}
.gist-connection strong {
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
}
.gist-connection p {
  margin: 0;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
  color: var(--muted, var(--el-text-color-secondary));
}
.gist-inline-error {
  margin-bottom: var(--fr-space-3, 12px);
}
.gist-form {
  display: grid;
  gap: 8px;
}
.gist-form > label {
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  margin-top: 6px;
  color: var(--ink, var(--el-text-color-primary));
}
.gist-form > label:first-child {
  margin-top: 0;
}
.gist-hint {
  margin: 0 0 6px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
  color: var(--muted, var(--el-text-color-secondary));
}
.gist-hint a {
  color: var(--brand-strong, var(--el-color-primary));
}
.gist-form > .el-button {
  justify-self: start;
  margin-top: 8px;
}
.gist-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
.gist-footer .el-button {
  margin: 0;
}
@media (max-width: 600px) {
  .gist-record {
    flex: none;
    width: 100%;
    margin-inline-start: 0;
    text-align: left;
  }
  .gist-footer {
    display: grid;
    grid-template-columns: 1fr 1fr;
  }
  .gist-footer > .el-button:last-child {
    grid-column: 1 / -1;
  }
  .gist-footer .el-button {
    height: auto;
    min-height: 34px;
    white-space: normal;
    line-height: 1.5;
  }
}
</style>
