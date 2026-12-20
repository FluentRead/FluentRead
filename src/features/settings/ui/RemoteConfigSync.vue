<!--
@file src/features/settings/ui/RemoteConfigSync.vue
文件职责：作为六类云同步供应商共用的配置云备份编排界面，按自上而下的自然阅读流依次组织轻量状态横条、同步范围与加密/自动同步配置区及底部统一操作栏。
主要内容：顶部 CloudSyncStatusHero 仅展示连接状态与右侧内联遥测；存储方式未配置或暂不可用时隐藏同步范围、密钥加密与自动同步配置区，配置可用后组合紧凑图标化 CloudSyncScopeSecurityBar 与等高 CloudSyncAutoSyncCard；底部统一操作栏左置次要管理与删除入口、右置唯一主视觉同步/配置按钮，支持 initialStatus 首帧零闪烁与 6 位应用绑定自定义口令校验，保留全部既有 data-testid、脱敏预览、两步确认与安全删除契约。
模块边界：只消费后台脱敏预览、口令状态、自动同步状态与同步记录，不直接发起云端网络请求或读写扩展敏感凭据；单次自定义口令仅在组件内存短暂持有并随取消或卸载立即清空。
-->
<template>
  <section class="drive-sync" :data-testid="`${kind}-sync`" :aria-busy="busy">
    <CloudSyncStatusHero
      :provider="provider"
      :available="status ? status.available : null"
      :account-text="resolvedHeroAccount"
      :location-text="locationDisplay"
      :status-text="statusText"
      :e2ee-tone="e2eeStatusTone"
    >
      <template #meta>
        <slot v-if="$slots.record" name="record" :status="status" :status-text="statusText" />
        <template v-else>
          <span v-if="resolvedHeroAccount" :data-testid="status?.account?.email ? `${kind}-last-account` : 'cloud-hero-account'">
            {{ status?.account?.email ? t('settings.drive.lastAccount', {email: status.account.email}) : resolvedHeroAccount }}
          </span>
          <span v-if="locationDisplay" data-testid="cloud-hero-location">{{ locationDisplay }}</span>
          <span class="drive-record" data-testid="cloud-hero-last-sync">{{ statusText || t('settings.cloudHub.hero.notSyncedYet') }}</span>
        </template>
      </template>

      <template v-if="$slots['hero-right']" #right>
        <slot name="hero-right" :status="status" :busy="busy" />
      </template>

      <template v-if="$slots.telemetry" #telemetry>
        <slot name="telemetry" :status="status" :busy="busy" />
      </template>
    </CloudSyncStatusHero>
    <el-alert v-if="error && !previewVisible" :title="error" :type="uploadUnverified ? 'warning' : 'error'" :closable="false" show-icon class="drive-error" />
    <el-alert v-if="status?.cleanupPending && !previewVisible" :title="t('settings.cloud.cleanupPending')" type="warning" :closable="false" show-icon class="drive-error" />

    <slot name="connection" :busy="busy" :status="status" />

    <CloudSyncScopeSecurityBar
      v-if="status?.available"
      ref="scopeSecurityRef"
      :kind="kind"
      :busy="busy"
      :disabled="busy || previewVisible"
      :learning-enabled="learningEnabled"
      :include-sensitive="includeSensitive"
      :require-custom-passphrase-for-sensitive="resolvedRequireCustomPassphraseForSensitive"
      :require-custom-passphrase="resolvedRequireCustomPassphrase"
      :has-passphrase-support="hasPassphraseSupport"
      :passphrase-state="passphraseState"
      :e2ee-enabled="e2eeEnabled"
      :e2ee-status-tone="e2eeStatusTone"
      :e2ee-status-text="e2eeStatusText"
      :show-unlocked-bar="showUnlockedBar"
      :show-ephemeral-ready-bar="showEphemeralReadyBar"
      :show-unlock-bar="showUnlockBar"
      :show-auto-sync-retention-nudge="showAutoSyncRetentionNudge"
      :just-enabled-e2ee="justEnabledE2ee"
      :e2ee-validation-error="e2eeValidationError"
      :unlock-draft="unlockDraft"
      :unlock-remember="unlockRemember"
      :unlock-length-valid="unlockLengthValid"
      :e2ee-setup-visible="e2eeSetupVisible"
      :e2ee-disable-visible="e2eeDisableVisible"
      :setup-passphrase="setupPassphrase"
      :setup-confirm="setupConfirm"
      :setup-remember="setupRemember"
      :setup-acknowledged="setupAcknowledged"
      :setup-strength="setupStrength"
      :setup-strength-label="setupStrengthLabel"
      :setup-length-valid="setupLengthValid"
      :setup-mismatch="setupMismatch"
      :can-submit-setup="canSubmitSetup"
      @toggle-learning="toggleLearningAll"
      @toggle-sensitive="toggleSensitive"
      @toggle-e2ee="toggleE2ee"
      @switch-retention="switchStoredRetention"
      @forget-passphrase="forgetStoredPassphrase"
      @clear-ephemeral="clearEphemeralPassphrase"
      @update:unlock-draft="unlockDraft = $event"
      @update:unlock-remember="unlockRemember = $event"
      @submit-unlock-on-enter="submitUnlockOnEnter"
      @apply-unlock="applyUnlock"
      @update:e2ee-setup-visible="e2eeSetupVisible = $event"
      @update:e2ee-disable-visible="e2eeDisableVisible = $event"
      @update:setup-passphrase="setupPassphrase = $event"
      @update:setup-confirm="setupConfirm = $event"
      @update:setup-remember="setupRemember = $event"
      @update:setup-acknowledged="setupAcknowledged = $event"
      @reset-setup-dialog="resetSetupDialog"
      @submit-setup-on-enter="submitSetupOnEnter"
      @confirm-setup-e2ee="confirmSetupE2ee"
      @confirm-disable-e2ee="confirmDisableE2ee"
    >
      <template #utility-side>
        <CloudSyncAutoSyncCard
          :kind="kind"
          :auto-sync-state="autoSyncState"
          :disabled="busy || previewVisible"
          :supported="hasAutoSyncSupport"
          :available="status?.available === true"
          @toggle="toggleAutoSync"
          @select-interval="selectAutoSyncInterval"
          @run-now="runAutoSyncNow"
        />
      </template>
    </CloudSyncScopeSecurityBar>

    <footer class="cloud-action-footer" data-testid="cloud-action-footer">
      <div class="cloud-footer-secondary">
        <el-button
          v-if="status?.available"
          class="cloud-footer-delete"
          link
          type="danger"
          :loading="deleting"
          :aria-busy="deleting"
          :disabled="busy || previewVisible || consentVisible || deleteVisible"
          :title="t('settings.cloud.deleteBackup')"
          :aria-label="t('settings.cloud.deleteBackup')"
          :data-testid="`${kind}-delete-backup`"
          @click="prepareDeletion"
        >
          <el-icon v-if="!deleting"><Delete /></el-icon>
          <span>{{ t('settings.cloud.deleteBackup') }}</span>
        </el-button>
      </div>
      <div class="cloud-footer-primary">
        <div class="drive-action-buttons">
          <slot name="actions" :available="status?.available === true" :busy="busy" :sync="prepare">
            <el-button
              v-if="status?.available"
              type="primary"
              :loading="busy"
              :disabled="busy"
              :aria-label="t('settings.cloud.syncNow', {provider})"
              :data-testid="`${kind}-sync-now`"
              @click="prepare"
            >
              {{ t('settings.cloudHub.hero.syncAction') }}
            </el-button>
          </slot>
        </div>
      </div>
    </footer>

    <el-dialog
      v-model="deleteVisible"
      class="cloud-delete-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="t(deletion?.hasRemote ? 'settings.cloud.deleteTitle' : 'settings.cloud.deleteAbsent')"
      width="min(480px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      :before-close="cancelDeletion"
      destroy-on-close
      @closed="deletion = null"
    >
      <template v-if="deletion">
        <div class="cloud-delete-account">
          <div class="cloud-delete-target">
            <strong><slot name="delete-account">{{ deletion.account.email || t('settings.cloud.selectedAccount') }}</slot></strong>
            <slot name="delete-location" />
          </div>
          <el-button v-if="resolvedAllowSwitchAccount" link :disabled="busy" :data-testid="`${kind}-delete-switch-account`" @click="changeDeletionAccount">
            {{ t('settings.cloud.changeAccount') }}
          </el-button>
        </div>
        <div v-if="deletion.hasRemote" class="cloud-delete-impact" data-testid="cloud-delete-impact">
          <el-icon><Warning /></el-icon>
          <div class="cloud-delete-impact-content">
            <strong>{{ t('settings.cloud.deleteCloudEffect', {provider}) }}</strong>
            <p>{{ t('settings.cloud.deleteDescription') }}</p>
            <label v-if="deletion.canDelete" :for="`${kind}-delete-verification`" :id="`${kind}-delete-instruction`" class="cloud-delete-instruction">
              {{ deleteInstruction[0] }}<strong data-testid="cloud-delete-phrase">{{ t('settings.cloud.deletePhrase') }}</strong>{{ deleteInstruction[1] }}
            </label>
          </div>
        </div>
        <p v-else class="cloud-delete-description">{{ t('settings.cloud.deleteAbsentDescription') }}</p>
        <div v-if="deletion.hasRemote && deletion.canDelete" class="cloud-delete-verification" data-testid="cloud-delete-verification">
          <el-input
            :id="`${kind}-delete-verification`"
            v-model="deleteConfirmation"
            :placeholder="t('settings.cloud.deleteVerification', {phrase: t('settings.cloud.deletePhrase')})"
            :aria-label="t('settings.cloud.deleteVerification', {phrase: t('settings.cloud.deletePhrase')})"
            :aria-describedby="`${kind}-delete-instruction`"
            :disabled="busy"
            :maxlength="64"
            autocomplete="off"
            :spellcheck="false"
            @keydown.enter.prevent
          />
        </div>
        <el-alert
          v-if="deletion.hasRemote && !deletion.canDelete"
          :title="t('settings.cloud.deleteUnsupported')"
          :description="t(resolvedDeleteManualKey)"
          type="warning"
          :closable="false"
          show-icon
          data-testid="cloud-delete-unsupported"
        />
        <el-alert
          v-else-if="deletion.requiresExclusiveAccess"
          :title="t('settings.webdav.concurrentWarning')"
          type="warning"
          :closable="false"
          show-icon
          data-testid="webdav-delete-compatibility"
        />
      </template>
      <template #footer>
        <div class="cloud-delete-footer">
          <el-popover
            v-if="deletion?.hasRemote"
            v-model:visible="deleteDetailsVisible"
            role="dialog"
            :title="t('settings.cloud.deleteDetails')"
            trigger="click"
            placement="top-start"
            width="min(320px, calc(100vw - 40px))"
            :persistent="false"
            :hide-after="0"
            popper-class="fluentread-cloud-delete-help"
          >
            <template #reference>
              <el-button link class="cloud-delete-details-toggle" :disabled="busy" data-testid="cloud-delete-details-toggle" @keydown.esc.stop.prevent="deleteDetailsVisible = false">
                {{ t('settings.cloud.deleteDetails') }}<el-icon><component :is="deleteDetailsVisible ? ArrowUp : ArrowDown" /></el-icon>
              </el-button>
            </template>
            <div :id="`${kind}-delete-details`" class="cloud-delete-details">
              <p class="cloud-delete-note">{{ t('settings.cloud.deleteHistory') }}</p>
              <p class="cloud-delete-note">{{ t('settings.cloud.deleteRecreate') }}</p>
            </div>
          </el-popover>
          <div class="cloud-consent-actions">
            <el-button :disabled="busy" data-testid="cloud-delete-cancel" @click="cancelDeletion">{{ t('settings.drive.cancelSync') }}</el-button>
            <el-button type="primary" :loading="busy" :disabled="busy || !canConfirmDeletion" data-testid="cloud-delete-confirm" @click="confirmDeletion">
              {{ t(deletion?.hasRemote ? 'settings.cloud.deleteConfirm' : 'settings.cloud.deleteFinish') }}
            </el-button>
          </div>
        </div>
      </template>
    </el-dialog>

    <el-dialog
      v-model="consentVisible"
      class="cloud-consent-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="t('settings.cloud.consentTitle')"
      width="min(480px, calc(100vw - 24px))"
      destroy-on-close
      @closed="riskAcknowledged = false"
    >
      <p class="cloud-consent-intro">{{ t('settings.cloud.consentStorage', {provider}) }}</p>
      <div class="cloud-consent-risk">
        <el-icon><Warning /></el-icon>
        <p data-testid="cloud-consent-risk-text">{{ t(e2eeEnabled ? 'settings.cloud.e2ee.consentRisk' : 'settings.cloud.consentRisk', {provider}) }}</p>
      </div>
      <label class="cloud-consent-checkbox">
        <input v-model="riskAcknowledged" type="checkbox" data-testid="cloud-risk-acknowledgement" />
        <span>{{ t('settings.cloud.consentAcknowledgement') }}</span>
      </label>
      <template #footer>
        <div class="cloud-consent-actions">
          <el-button data-testid="cloud-consent-cancel" @click="consentVisible = false">{{ t('settings.drive.cancelSync') }}</el-button>
          <el-button type="primary" :disabled="!riskAcknowledged" data-testid="cloud-consent-confirm" @click="confirmSensitive">{{ t('settings.cloud.consentConfirm') }}</el-button>
        </div>
      </template>
    </el-dialog>

    <CloudSyncPreviewDialog
      :visible="previewVisible"
      :kind="kind"
      :provider="provider"
      :allow-switch-account="resolvedAllowSwitchAccount"
      :busy="busy"
      :switching-account="switchingAccount"
      :error="error"
      :upload-unverified="uploadUnverified"
      :preview="preview"
      :direction="direction"
      :step="step"
      :choices="choices"
      :identical="identical"
      @update:visible="previewVisible = $event"
      @update:direction="direction = $event"
      @select-merge="selectMerge"
      @back-to-choose="backToChoose"
      @continue-to-review="step = 'review'"
      @choose-row="chooseRow"
      @choose-all="chooseAll"
      @switch-account="switchAccount"
      @commit="commit"
      @cancel="cancelPreview"
      @closed="clearPreview"
    />
  </section>
</template>

<script setup lang="ts">
import {computed, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref, watch} from 'vue';
import {ElAlert, ElIcon, ElInput, ElMessage, ElPopover} from 'element-plus';
import {ArrowDown, ArrowUp, Delete, Warning} from '@element-plus/icons-vue';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/input/style/css';
import 'element-plus/es/components/popover/style/css';
import './cloud-sync/cloud-sync.css';
import {useUiI18n} from '@/src/ui/i18n';
import {CLOUD_SYNC_PROVIDERS, type CloudSyncProviderId} from '@/src/core/config/cloudSync';
import {CloudBackupRequestError, type CloudBackupCommitOptions, type CloudBackupPrepareOptions, type createCloudBackupClient} from '@/src/services/config/cloudBackupClient';
import {DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH, evaluatePassphraseStrength} from '@/src/platform/google-drive/encryption';
import {DEFAULT_LEARNING_SYNC_SCOPE, hasAnyLearningSyncScope, type LearningSyncScope} from '@/src/core/config/learningSync';
import type {CloudPassphraseConfigInput, CloudPassphraseRememberScope, CloudPassphraseStatus} from '@/src/services/config/cloudPassphraseStore';
import type {CloudAutoSyncConfigPatch, CloudAutoSyncIntervalMinutes, CloudAutoSyncStatus} from '@/src/services/config/cloudAutoSync';
import {chooseDriveRow, groupDrivePreviewChanges, initialDriveDirection, unresolvedDriveChanges, type DrivePreviewRow} from '../model/googleDrivePreview';
import type {DriveChoice} from '@/src/core/config/driveSync';
import type {CloudBackupDeletePreview, DriveSyncDirection, DriveSyncPreview, DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
import CloudSyncStatusHero from './cloud-sync/CloudSyncStatusHero.vue';
import CloudSyncScopeSecurityBar from './cloud-sync/CloudSyncScopeSecurityBar.vue';
import CloudSyncAutoSyncCard from './cloud-sync/CloudSyncAutoSyncCard.vue';
import CloudSyncPreviewDialog from './cloud-sync/CloudSyncPreviewDialog.vue';

export type RemoteSyncClient = Pick<ReturnType<typeof createCloudBackupClient>, 'status' | 'prepare' | 'commit' | 'cancel' | 'prepareDelete' | 'commitDelete'> & {
  passphraseStatus?: () => Promise<CloudPassphraseStatus>;
  configurePassphrase?: (input: CloudPassphraseConfigInput) => Promise<CloudPassphraseStatus>;
  clearPassphrase?: () => Promise<CloudPassphraseStatus>;
  autoSyncStatus?: () => Promise<CloudAutoSyncStatus>;
  configureAutoSync?: (patch: CloudAutoSyncConfigPatch) => Promise<CloudAutoSyncStatus>;
  runAutoSyncNow?: () => Promise<CloudAutoSyncStatus>;
};

const props = withDefaults(defineProps<{
  client: RemoteSyncClient;
  provider: string;
  kind: CloudSyncProviderId;
  allowSwitchAccount?: boolean;
  requireCustomPassphraseForSensitive?: boolean;
  requireCustomPassphrase?: boolean;
  accountDisplay?: string;
  locationDisplay?: string;
  deleteManualKey?: string;
  initialStatus?: DriveSyncStatus;
}>(), {
  allowSwitchAccount: undefined,
  requireCustomPassphraseForSensitive: undefined,
  requireCustomPassphrase: undefined,
  initialStatus: undefined,
});

const emit = defineEmits<{
  busy: [value: boolean];
  statusUpdated: [status: DriveSyncStatus];
}>();

const {t: baseT, translateLegacy, language} = useUiI18n();
const client = props.client;
const mapping: Record<string, string> = {
  'settings.drive.downloadDescription': 'settings.cloud.downloadDescription',
  'settings.drive.uploadDescription': 'settings.cloud.uploadDescription',
  'settings.drive.firstTitle': 'settings.cloud.firstTitle',
  'settings.drive.selectedAccount': 'settings.cloud.selectedAccount',
};
function t(key: string, params?: Record<string, string | number>) {
  return baseT(mapping[key] ?? key, {...params, provider: props.provider});
}

const descriptor = computed(() => CLOUD_SYNC_PROVIDERS[props.kind]);
const resolvedAllowSwitchAccount = computed(() => props.allowSwitchAccount ?? descriptor.value.authKind === 'oauth');
const resolvedRequireCustomPassphraseForSensitive = computed(() => (
  props.requireCustomPassphraseForSensitive ?? descriptor.value.requireCustomPassphraseForSensitive
));
const resolvedRequireCustomPassphrase = computed(() => (
  props.requireCustomPassphrase ?? Boolean(descriptor.value.requireCustomPassphrase)
));
const resolvedDeleteManualKey = computed(() => {
  if (props.deleteManualKey) return props.deleteManualKey;
  if (props.kind === 'google-drive') return 'settings.cloud.deleteManualDrive';
  if (props.kind === 'onedrive') return 'settings.cloudHub.oauth.deleteManualOneDrive';
  if (props.kind === 'dropbox') return 'settings.cloudHub.oauth.deleteManualDropbox';
  if (props.kind === 'github-gist') return 'settings.cloudHub.gist.deleteManual';
  if (props.kind === 'browser-sync') return 'settings.cloudHub.browserSync.deleteManual';
  return 'settings.cloud.deleteManualWebDav';
});

const hasPassphraseSupport = computed(() => (
  typeof client.passphraseStatus === 'function'
  && typeof client.configurePassphrase === 'function'
  && typeof client.clearPassphrase === 'function'
));
const hasAutoSyncSupport = computed(() => (
  typeof client.autoSyncStatus === 'function'
  && typeof client.configureAutoSync === 'function'
  && typeof client.runAutoSyncNow === 'function'
));

const status = ref<DriveSyncStatus | null>(props.initialStatus ?? null);
watch(() => props.initialStatus, next => {
  if (!status.value && next) status.value = next;
});
const busy = ref(false);
const deleting = ref(false);
const includeSensitive = ref(false);
const legacySensitivePreferenceKey = 'fluentread-cloud-backup-include-sensitive';
const legacyLearningPreferenceKey = 'fluentread-cloud-backup-learning-scope';
const sensitivePreferenceKey = props.kind === 'webdav' ? legacySensitivePreferenceKey : `${legacySensitivePreferenceKey}:${props.kind}`;
const learningPreferenceKey = props.kind === 'webdav' ? legacyLearningPreferenceKey : `${legacyLearningPreferenceKey}:${props.kind}`;
const learningScope = reactive<LearningSyncScope>({...DEFAULT_LEARNING_SYNC_SCOPE});
const learningEnabled = computed(() => learningScope.includeVocabulary || learningScope.includePersonalCorrections || learningScope.includeReadingMaterials);
function setLearningScope(enabled: boolean) {
  learningScope.includeVocabulary = enabled;
  learningScope.includePersonalCorrections = enabled;
  learningScope.includeReadingMaterials = enabled;
  learningScope.includeVocabularyContext = enabled;
}
function readSensitivePreference(): {hasExplicit: boolean; value: boolean} {
  try {
    const specific = localStorage.getItem(sensitivePreferenceKey);
    if (specific !== null) return {hasExplicit: true, value: specific === 'true'};
    if (sensitivePreferenceKey !== legacySensitivePreferenceKey) {
      const legacy = localStorage.getItem(legacySensitivePreferenceKey);
      if (legacy !== null) return {hasExplicit: false, value: legacy === 'true'};
    }
  } catch { /* 无法读取已保存选择时保持默认关闭。 */ }
  return {hasExplicit: false, value: false};
}
function readLearningPreference(): {hasExplicit: boolean; enabled: boolean} {
  try {
    const specific = localStorage.getItem(learningPreferenceKey);
    const raw = specific ?? (learningPreferenceKey !== legacyLearningPreferenceKey ? localStorage.getItem(legacyLearningPreferenceKey) : null);
    if (raw === null) return {hasExplicit: false, enabled: false};
    const parsed = JSON.parse(raw) as Partial<LearningSyncScope>;
    return {
      hasExplicit: specific !== null,
      enabled: parsed.includeVocabulary === true || parsed.includePersonalCorrections === true || parsed.includeReadingMaterials === true,
    };
  } catch { /* 无法读取学习同步偏好时保持默认全部关闭。 */ }
  return {hasExplicit: false, enabled: false};
}
function loadLearningPreference() {
  setLearningScope(readLearningPreference().enabled);
}
function loadPreferences() {
  includeSensitive.value = readSensitivePreference().value;
  loadLearningPreference();
}
loadPreferences();

const scopeSecurityRef = ref<InstanceType<typeof CloudSyncScopeSecurityBar> | null>(null);
const passphraseState = ref<CloudPassphraseStatus | null>(null);
const e2eeSetupVisible = ref(false);
const e2eeDisableVisible = ref(false);
const setupPassphrase = ref('');
const setupConfirm = ref('');
const setupRemember = ref<CloudPassphraseRememberScope>('session');
const setupAcknowledged = ref(false);
const unlockDraft = ref('');
const unlockRemember = ref<CloudPassphraseRememberScope>('session');
const ephemeralReadyPassphrase = ref<string | undefined>(undefined);
const remoteRequiresUnlock = ref(false);
const forceUnlockPrompt = ref(false);
const justEnabledE2ee = ref(false);
const e2eeValidationError = ref('');
const activeEphemeralPassphrase = ref<string | undefined>(undefined);
const pendingPassphrasePersist = ref<{rememberScope: CloudPassphraseRememberScope; passphrase: string} | null>(null);

const e2eeEnabled = computed(() => passphraseState.value?.mode === 'custom' || remoteRequiresUnlock.value);
const showUnlockedBar = computed(() => passphraseState.value?.mode === 'custom' && passphraseState.value.hasStoredPassphrase && !forceUnlockPrompt.value);
const showEphemeralReadyBar = computed(() => !showUnlockedBar.value && e2eeEnabled.value && Boolean(ephemeralReadyPassphrase.value));
const showUnlockBar = computed(() => e2eeEnabled.value && !showUnlockedBar.value && !showEphemeralReadyBar.value);

const setupStrength = computed(() => evaluatePassphraseStrength(setupPassphrase.value));
const setupStrengthLabel = computed(() => t(`settings.cloud.e2ee.strength.${setupStrength.value}`));
const setupLengthValid = computed(() => setupPassphrase.value.trim().length >= DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH && setupPassphrase.value.length <= 1024);
const setupMismatch = computed(() => Boolean(setupConfirm.value && setupPassphrase.value !== setupConfirm.value));
const canSubmitSetup = computed(() => setupLengthValid.value && setupPassphrase.value === setupConfirm.value && setupAcknowledged.value);

const unlockLengthValid = computed(() => unlockDraft.value.trim().length >= DRIVE_CUSTOM_PASSPHRASE_MIN_LENGTH && unlockDraft.value.length <= 1024);
const canSyncWithCustomPassphrase = computed(() => showUnlockedBar.value || showEphemeralReadyBar.value || unlockLengthValid.value);

const autoSyncState = ref<CloudAutoSyncStatus | null>(null);
const showAutoSyncRetentionNudge = computed(() => hasAutoSyncSupport.value && autoSyncState.value?.enabled === true && passphraseState.value?.storageScope !== 'device');

const e2eeStatusTone = computed<'legacy' | 'unlocked' | 'ready' | 'locked'>(() => {
  if (!e2eeEnabled.value) return 'legacy';
  if (showUnlockedBar.value) return 'unlocked';
  if (showEphemeralReadyBar.value || (unlockRemember.value === 'none' && unlockLengthValid.value)) return 'ready';
  return 'locked';
});
const e2eeStatusText = computed(() => {
  if (!e2eeEnabled.value) return t('settings.cloud.e2ee.badgeLegacy');
  if (showUnlockedBar.value) {
    return t(passphraseState.value?.storageScope === 'device' ? 'settings.cloud.e2ee.rememberDeviceTitle' : 'settings.cloud.e2ee.rememberSessionTitle');
  }
  if (showEphemeralReadyBar.value || (unlockRemember.value === 'none' && unlockLengthValid.value)) return t('settings.cloud.e2ee.rememberNoneTitle');
  return t('settings.cloud.e2ee.badgeLocked');
});
watch([unlockDraft, unlockRemember], () => {e2eeValidationError.value = '';});

const consentVisible = ref(false);
const riskAcknowledged = ref(false);
const switchingAccount = ref(false);
const error = ref('');
const uploadUnverified = ref(false);
const preview = ref<DriveSyncPreview | null>(null);
const previewVisible = ref(false);
const deletion = ref<CloudBackupDeletePreview | null>(null);
const deleteVisible = ref(false);
const deleteDetailsVisible = ref(false);
const deleteConfirmation = ref('');
const deleteInstruction = computed(() => t('settings.cloud.deleteVerificationPrompt', {phrase: '{phrase}'}).split('{phrase}'));
const canConfirmDeletion = computed(() => Boolean(deleteVisible.value && deletion.value?.canDelete && (!deletion.value.hasRemote || deleteConfirmation.value === t('settings.cloud.deletePhrase'))));
watch(() => busy.value || consentVisible.value || previewVisible.value || deleteVisible.value || e2eeSetupVisible.value || e2eeDisableVisible.value, value => emit('busy', value));
watch(deleteVisible, value => {if (!value) deleteDetailsVisible.value = false;});

const direction = ref<DriveSyncDirection | ''>('');
const step = ref<'choose' | 'review'>('review');
const choices = ref<Record<string, string>>({});
const identical = computed(() => Boolean(
  preview.value?.hasRemote
  && !preview.value.changes.length
  && preview.value.includeSensitive === preview.value.remoteIncludesSensitive
  && !preview.value.learningSummary?.hasAnyChanges
  && !(preview.value.keyMode === 'custom' && preview.value.remoteKeyMode === 'app'),
));
const rows = computed(() => groupDrivePreviewChanges(preview.value?.changes ?? []));
const conflictRows = computed(() => rows.value.filter(row => !row.recommended));
const unresolved = computed(() => preview.value ? unresolvedDriveChanges(preview.value, choices.value) : 0);
const canCommit = computed(() => Boolean(
  preview.value
  && direction.value
  && (preview.value.canUpload !== false || direction.value === 'download')
  && (direction.value !== 'merge' || unresolved.value === 0),
));
function resolveStatusReason(reason: string) {
  if (!reason) return '';
  const localized = t(reason);
  return localized !== reason ? localized : translateLegacy(reason);
}
const statusText = computed(() => (
  !status.value
    ? translateLegacy('正在检查同步状态…')
    : !status.value.available
      ? resolveStatusReason(status.value.reason)
      : status.value.lastSyncedAt
        ? t('settings.drive.lastSync', {time: new Date(status.value.lastSyncedAt).toLocaleString(language.value)})
        : ''
));
const resolvedHeroAccount = computed(() => props.accountDisplay || status.value?.account?.email || '');

function chooseRow(row: DrivePreviewRow, choice: DriveChoice) {
  choices.value = chooseDriveRow(row, choice, choices.value);
}
function chooseAll(choice: DriveChoice) {
  for (const row of conflictRows.value) chooseRow(row, choice);
}
function selectMerge() {
  direction.value = 'merge';
  step.value = 'review';
}
function backToChoose() {
  step.value = 'choose';
  direction.value = '';
}

let alive = true;
let deactivated = false;
let statusRefreshSeq = 0;
let autoSyncPatchQueue: Promise<void> = Promise.resolve();
function focusUnlockInput() {
  void nextTick(() => scopeSecurityRef.value?.focusUnlockInput?.());
}
function formatError(failure: unknown): string {
  return failure instanceof CloudBackupRequestError && failure.errorKey
    ? t(failure.errorKey, failure.params)
    : failure instanceof Error
      ? translateLegacy(failure.message)
      : translateLegacy('同步未完成，请重试');
}
function sameLearningScope(left: LearningSyncScope, right: LearningSyncScope): boolean {
  return left.includeVocabulary === right.includeVocabulary
    && left.includeVocabularyContext === right.includeVocabularyContext
    && left.includePersonalCorrections === right.includePersonalCorrections
    && left.includeReadingMaterials === right.includeReadingMaterials;
}
function queueAutoSyncPatch(patch: CloudAutoSyncConfigPatch): Promise<void> {
  if (!hasAutoSyncSupport.value) return Promise.resolve();
  const task = autoSyncPatchQueue.then(async () => {
    if (!alive || !autoSyncState.value?.enabled) return;
    const next = await client.configureAutoSync!(patch);
    if (alive) autoSyncState.value = next;
  });
  autoSyncPatchQueue = task.catch(() => undefined);
  return task.catch(failure => {
    if (alive) error.value = formatError(failure);
  });
}
async function refreshAutoSyncStatus() {
  if (!hasAutoSyncSupport.value || !alive) return;
  try {
    const nextAutoSync = await client.autoSyncStatus!();
    if (alive) autoSyncState.value = nextAutoSync;
  } catch (failure) {
    if (alive) error.value = formatError(failure);
  }
}

async function perform(operation: () => Promise<void>, deletionOperation = false) {
  if (busy.value) return;
  statusRefreshSeq++;
  busy.value = true; deleting.value = deletionOperation; error.value = ''; uploadUnverified.value = false;
  try {await operation();} catch (failure) {if (alive) {
    uploadUnverified.value = failure instanceof CloudBackupRequestError && failure.errorKey === 'settings.cloud.uploadUnverified';
    if (failure instanceof CloudBackupRequestError && (failure.errorKey === 'settings.cloud.e2ee.passphraseRequired' || failure.errorKey === 'settings.cloud.e2ee.wrongPassphrase')) {
      remoteRequiresUnlock.value = true;
      if (failure.errorKey === 'settings.cloud.e2ee.wrongPassphrase') {
        forceUnlockPrompt.value = true;
        unlockDraft.value = '';
        ephemeralReadyPassphrase.value = undefined;
      }
      focusUnlockInput();
    }
    error.value = formatError(failure);
  }}
  finally {if (alive) {busy.value = false; deleting.value = false;}}
}

function persistLearningPreference() {
  try {localStorage.setItem(learningPreferenceKey, JSON.stringify({...learningScope}));} catch { /* 本地偏好写入受限时仅保持当前页面有效。 */ }
  if (hasAutoSyncSupport.value && autoSyncState.value?.enabled) {
    void queueAutoSyncPatch({learningScope: {...learningScope}});
  }
}
function toggleLearningAll(value: boolean | string | number) {
  if (busy.value || previewVisible.value) return;
  setLearningScope(value === true);
  persistLearningPreference();
}

function buildPrepareOptions(): CloudBackupPrepareOptions | undefined {
  const options: CloudBackupPrepareOptions = {};
  if (hasAnyLearningSyncScope(learningScope)) options.learningScope = {...learningScope};
  if (hasPassphraseSupport.value) {
    options.keyMode = e2eeEnabled.value ? 'custom' : 'app';
    if (e2eeEnabled.value) {
      if (showEphemeralReadyBar.value && ephemeralReadyPassphrase.value) {
        activeEphemeralPassphrase.value = ephemeralReadyPassphrase.value;
        pendingPassphrasePersist.value = null;
        options.passphrase = ephemeralReadyPassphrase.value;
      } else if (showUnlockBar.value && unlockLengthValid.value) {
        activeEphemeralPassphrase.value = unlockDraft.value;
        pendingPassphrasePersist.value = {rememberScope: unlockRemember.value, passphrase: unlockDraft.value};
        options.passphrase = unlockDraft.value;
      } else {
        activeEphemeralPassphrase.value = undefined;
        pendingPassphrasePersist.value = null;
      }
    } else {
      activeEphemeralPassphrase.value = undefined;
      pendingPassphrasePersist.value = null;
    }
  } else {
    activeEphemeralPassphrase.value = undefined;
    pendingPassphrasePersist.value = null;
  }
  return Object.keys(options).length > 0 ? options : undefined;
}

function buildCommitOptions(): CloudBackupCommitOptions | undefined {
  if (!hasPassphraseSupport.value) return undefined;
  if (e2eeEnabled.value) {
    return {
      keyMode: 'custom',
      ...(activeEphemeralPassphrase.value ? {passphrase: activeEphemeralPassphrase.value} : {}),
    };
  }
  return {keyMode: 'app'};
}

async function requestPreview() {
  const prepareOptions = buildPrepareOptions();
  const result = prepareOptions
    ? await client.prepare(includeSensitive.value, prepareOptions)
    : await client.prepare(includeSensitive.value);
  if (!alive) {await client.cancel(result.id); return;}
  preview.value = result;
  choices.value = Object.fromEntries(result.changes.filter(change => change.recommended).map(change => [change.id, change.recommended!]));
  direction.value = initialDriveDirection(result);
  if (result.hasRemote && result.canUpload !== false && result.includeSensitive !== result.remoteIncludesSensitive) direction.value = '';
  step.value = direction.value ? 'review' : 'choose';
  previewVisible.value = true;
}

async function prepare() {
  if (resolvedRequireCustomPassphrase.value && !e2eeEnabled.value) {
    error.value = t('settings.cloudHub.e2eeRequired.title');
    return;
  }
  if (resolvedRequireCustomPassphraseForSensitive.value && includeSensitive.value && !e2eeEnabled.value) {
    error.value = t('settings.cloudHub.e2eeGate.title');
    return;
  }
  if (hasPassphraseSupport.value && e2eeEnabled.value && !canSyncWithCustomPassphrase.value) {
    e2eeValidationError.value = unlockDraft.value.length > 0
      ? t('settings.cloud.e2ee.invalidPassphrase')
      : t('settings.cloud.e2ee.passphraseRequired');
    focusUnlockInput();
    return;
  }
  e2eeValidationError.value = '';
  await perform(requestPreview);
}

function resetSetupDialog() {setupPassphrase.value = ''; setupConfirm.value = ''; setupAcknowledged.value = false; setupRemember.value = 'session';}
function clearE2eeTransient(resetUpgrade = false) {
  unlockDraft.value = ''; ephemeralReadyPassphrase.value = undefined; activeEphemeralPassphrase.value = undefined;
  pendingPassphrasePersist.value = null; remoteRequiresUnlock.value = false; forceUnlockPrompt.value = false; e2eeValidationError.value = '';
  if (resetUpgrade) justEnabledE2ee.value = false;
}
function toggleE2ee(value: boolean | string | number) {
  if (busy.value || previewVisible.value || e2eeSetupVisible.value || e2eeDisableVisible.value) return;
  if (value === true) {resetSetupDialog(); e2eeSetupVisible.value = true; return;}
  if (resolvedRequireCustomPassphrase.value) return;
  if (passphraseState.value?.mode !== 'custom') {clearE2eeTransient(); return;}
  e2eeDisableVisible.value = true;
}
function submitSetupOnEnter() {if (!busy.value && canSubmitSetup.value) void confirmSetupE2ee();}
async function confirmSetupE2ee() {
  if (!hasPassphraseSupport.value || !canSubmitSetup.value) return;
  const remember = setupRemember.value, pass = setupPassphrase.value;
  await perform(async () => {
    const next = await client.configurePassphrase!(remember === 'none' ? {mode: 'custom', rememberScope: 'none'} : {mode: 'custom', rememberScope: remember, passphrase: pass});
    if (!alive) return;
    passphraseState.value = next; clearE2eeTransient();
    ephemeralReadyPassphrase.value = remember === 'none' ? pass : undefined;
    justEnabledE2ee.value = true; e2eeSetupVisible.value = false; resetSetupDialog();
    await refreshAutoSyncStatus();
    if (alive) ElMessage.success(t('settings.cloud.e2ee.saved'));
  });
}
async function confirmDisableE2ee() {
  if (!hasPassphraseSupport.value || resolvedRequireCustomPassphrase.value) return;
  await perform(async () => {
    const next = await client.configurePassphrase!({mode: 'app'});
    if (!alive) return;
    passphraseState.value = next; clearE2eeTransient(true); e2eeDisableVisible.value = false;
    await refreshAutoSyncStatus();
    if (alive) ElMessage.success(t('settings.cloud.e2ee.saved'));
  });
}
function submitUnlockOnEnter() {
  if (busy.value || previewVisible.value || !unlockLengthValid.value) return;
  void (unlockRemember.value === 'none' ? prepare() : applyUnlock());
}
async function applyUnlock() {
  if (!hasPassphraseSupport.value || !unlockLengthValid.value || unlockRemember.value === 'none') return;
  await perform(async () => {
    const next = await client.configurePassphrase!({mode: 'custom', rememberScope: unlockRemember.value, passphrase: unlockDraft.value});
    if (!alive) return;
    passphraseState.value = next; clearE2eeTransient();
    await refreshAutoSyncStatus();
    if (alive) ElMessage.success(t('settings.cloud.e2ee.saved'));
  });
}
function clearEphemeralPassphrase() {ephemeralReadyPassphrase.value = undefined; activeEphemeralPassphrase.value = undefined; justEnabledE2ee.value = false;}
async function switchStoredRetention(scope: 'session' | 'device') {
  if (!hasPassphraseSupport.value || !passphraseState.value?.hasStoredPassphrase || passphraseState.value.storageScope === scope) return;
  await perform(async () => {
    const next = await client.configurePassphrase!({mode: 'custom', rememberScope: scope});
    if (!alive) return;
    passphraseState.value = next; unlockRemember.value = next.storageScope === 'none' ? 'session' : next.storageScope;
    await refreshAutoSyncStatus();
    if (alive) ElMessage.success(t('settings.cloud.e2ee.saved'));
  });
}
async function forgetStoredPassphrase() {
  if (!hasPassphraseSupport.value) return;
  await perform(async () => {
    const next = await client.clearPassphrase!();
    if (!alive) return;
    passphraseState.value = next; clearE2eeTransient(true);
    await refreshAutoSyncStatus();
    if (alive) ElMessage.success(t('settings.cloud.e2ee.cleared'));
  });
}
async function toggleAutoSync(value: boolean | string | number) {
  if (!hasAutoSyncSupport.value) return;
  if (value === true && resolvedRequireCustomPassphrase.value && !e2eeEnabled.value) {
    error.value = t('settings.cloudHub.e2eeRequired.title');
    return;
  }
  if (value === true && resolvedRequireCustomPassphraseForSensitive.value && includeSensitive.value && !e2eeEnabled.value) {
    error.value = t('settings.cloudHub.e2eeGate.title');
    return;
  }
  await perform(async () => {
    const next = await client.configureAutoSync!({
      enabled: value === true,
      includeSensitive: includeSensitive.value,
      learningScope: {...learningScope},
    });
    if (alive) autoSyncState.value = next;
  });
}
async function selectAutoSyncInterval(minutes: CloudAutoSyncIntervalMinutes) {
  if (!hasAutoSyncSupport.value || autoSyncState.value?.intervalMinutes === minutes) return;
  await perform(async () => {
    const next = await client.configureAutoSync!({intervalMinutes: minutes});
    if (alive) autoSyncState.value = next;
  });
}
async function runAutoSyncNow() {
  if (!hasAutoSyncSupport.value) return;
  await perform(async () => {
    const next = await client.runAutoSyncNow!();
    if (alive) {
      autoSyncState.value = next;
      const nextStatus = await client.status();
      if (alive) {
        status.value = nextStatus;
        emit('statusUpdated', nextStatus);
      }
    }
  });
}

async function requestDeletion() {
  deleteConfirmation.value = '';
  const result = await client.prepareDelete();
  if (!alive) {await client.cancel(result.id); return;}
  deletion.value = result; deleteDetailsVisible.value = false; deleteVisible.value = true;
}
async function prepareDeletion() {
  if (previewVisible.value || consentVisible.value || deleteVisible.value) return;
  await perform(requestDeletion, true);
}
async function changeDeletionAccount() {await perform(async () => {
  await client.cancel(deletion.value?.id);
  if (!alive) return;
  try {await requestDeletion();} catch (failure) {deleteVisible.value = false; throw failure;}
}, true);}
async function confirmDeletion() {
  if (!canConfirmDeletion.value || !deletion.value) return;
  const id = deletion.value.id;
  await perform(async () => {
    try {
      const result = await client.commitDelete(id);
      if (alive) {
        status.value = result;
        emit('statusUpdated', result);
        await refreshAutoSyncStatus();
        if (alive) ElMessage.success(t(result.deleted ? 'settings.cloud.deleteSuccess' : 'settings.cloud.deleteAbsent'));
      }
    } finally {if (alive) deleteVisible.value = false;}
  }, true);
}
async function cancelDeletion() {
  await perform(async () => {
    try {await client.cancel(deletion.value?.id);}
    finally {if (alive) deleteVisible.value = false;}
  });
}

function toggleSensitive(value: boolean | string | number) {
  if (busy.value || previewVisible.value || deleteVisible.value) return;
  if (value === true) {riskAcknowledged.value = false; consentVisible.value = true;}
  else saveSensitivePreference(false);
}
function saveSensitivePreference(value: boolean): boolean {
  try {
    // 同步保存本机偏好，立即关闭设置页也不会丢失；不进入配置备份或由远端恢复。
    localStorage.setItem(sensitivePreferenceKey, String(value));
    includeSensitive.value = value;
    error.value = '';
    if (hasAutoSyncSupport.value && autoSyncState.value?.enabled) {
      void queueAutoSyncPatch({includeSensitive: value});
    }
    return true;
  } catch {error.value = t('settings.cloud.sensitiveSaveFailed'); return false;}
}
function handleSensitivePreferenceChange(event: StorageEvent) {
  if (event.storageArea !== localStorage) return;
  let legacySensitiveAffected = false;
  if (sensitivePreferenceKey !== legacySensitivePreferenceKey && event.key === legacySensitivePreferenceKey) {
    try { legacySensitiveAffected = localStorage.getItem(sensitivePreferenceKey) === null; }
    catch { /* 无法读取已保存选择时保持当前状态。 */ }
  }
  if (event.key === sensitivePreferenceKey || event.key === null || legacySensitiveAffected) {
    includeSensitive.value = event.newValue === 'true';
    if (hasAutoSyncSupport.value && autoSyncState.value?.enabled) {
      void queueAutoSyncPatch({includeSensitive: includeSensitive.value});
    }
  }
  let legacyLearningAffected = false;
  if (learningPreferenceKey !== legacyLearningPreferenceKey && event.key === legacyLearningPreferenceKey) {
    try { legacyLearningAffected = localStorage.getItem(learningPreferenceKey) === null; }
    catch { /* 无法读取学习同步偏好时保持当前状态。 */ }
  }
  if (event.key === learningPreferenceKey || event.key === null || legacyLearningAffected) {
    loadLearningPreference();
    if (hasAutoSyncSupport.value && autoSyncState.value?.enabled) {
      void queueAutoSyncPatch({learningScope: {...learningScope}});
    }
  }
}
function confirmSensitive() {
  if (!riskAcknowledged.value) return;
  if (saveSensitivePreference(true)) consentVisible.value = false;
  else {consentVisible.value = false; riskAcknowledged.value = false;}
}
async function switchAccount() {
  await perform(async () => {
    switchingAccount.value = true;
    try {
      await client.cancel(preview.value?.id);
      if (!alive) return;
      try {await requestPreview();} catch (failure) {previewVisible.value = false; throw failure;}
    } finally {if (alive) switchingAccount.value = false;}
  });
}
async function commit() {
  if (step.value !== 'review' || !canCommit.value || !preview.value || !direction.value) return;
  const selected = {id: preview.value.id, direction: direction.value, choices: {...choices.value}};
  const commitOptions = buildCommitOptions();
  await perform(async () => {
    if (!alive) return;
    try {
      const result = commitOptions
        ? await client.commit(selected.id, selected.direction, selected.choices, commitOptions)
        : await client.commit(selected.id, selected.direction, selected.choices);
      if (alive) {
        status.value = result;
        emit('statusUpdated', result);
        const persist = pendingPassphrasePersist.value;
        activeEphemeralPassphrase.value = undefined;
        pendingPassphrasePersist.value = null;
        if (hasPassphraseSupport.value && persist && (persist.rememberScope !== 'none' || passphraseState.value?.mode !== 'custom' || passphraseState.value.hasStoredPassphrase)) {
          const nextPassphrase = await client.configurePassphrase!(
            persist.rememberScope === 'none'
              ? {mode: 'custom', rememberScope: 'none'}
              : {mode: 'custom', rememberScope: persist.rememberScope, passphrase: persist.passphrase},
          );
          if (alive) passphraseState.value = nextPassphrase;
        }
        if (alive) {
          ephemeralReadyPassphrase.value = undefined;
          unlockDraft.value = '';
          remoteRequiresUnlock.value = false;
          forceUnlockPrompt.value = false;
          justEnabledE2ee.value = false;
        }
        await refreshAutoSyncStatus();
        if (alive) ElMessage.success(t('settings.cloud.syncComplete', {provider: props.provider}));
      }
    } finally {if (alive) previewVisible.value = false;}
  });
}
async function cancelPreview() {
  await perform(async () => {
    try {await client.cancel(preview.value?.id);}
    finally {if (alive) previewVisible.value = false;}
  });
}
function clearPreview() {preview.value = null; choices.value = {}; direction.value = ''; activeEphemeralPassphrase.value = undefined; pendingPassphrasePersist.value = null;}
function endSession() {if (preview.value || deletion.value || busy.value) void client.cancel(preview.value?.id ?? deletion.value?.id).catch(() => undefined);}
async function refreshStatus() {
  const seq = ++statusRefreshSeq;
  error.value = '';
  uploadUnverified.value = false;
  const [statusResult, passphraseResult, autoSyncResult] = await Promise.allSettled([
    Promise.resolve().then(() => client.status()),
    hasPassphraseSupport.value ? Promise.resolve().then(() => client.passphraseStatus!()) : Promise.resolve(null),
    hasAutoSyncSupport.value ? Promise.resolve().then(() => client.autoSyncStatus!()) : Promise.resolve(null),
  ]);
  if (!alive || seq !== statusRefreshSeq) return;
  if (statusResult.status === 'rejected') {
    const fallback: DriveSyncStatus = {available: false, reason: t('settings.cloud.unavailable'), account: null, lastSyncedAt: null};
    status.value = fallback;
    emit('statusUpdated', fallback);
    error.value = formatError(statusResult.reason);
    return;
  }
  status.value = statusResult.value;
  emit('statusUpdated', statusResult.value);
  if (passphraseResult.status === 'fulfilled' && passphraseResult.value) {
    const nextPassphrase = passphraseResult.value;
    passphraseState.value = nextPassphrase;
    remoteRequiresUnlock.value = false;
    forceUnlockPrompt.value = false;
    if (nextPassphrase.mode === 'custom' && nextPassphrase.hasStoredPassphrase) {
      unlockRemember.value = nextPassphrase.storageScope;
      ephemeralReadyPassphrase.value = undefined;
    } else if (nextPassphrase.mode === 'app') {
      unlockRemember.value = 'session';
      ephemeralReadyPassphrase.value = undefined;
      justEnabledE2ee.value = false;
    }
    if (!nextPassphrase.hasStoredPassphrase) unlockDraft.value = '';
  }
  if (autoSyncResult.status === 'fulfilled' && autoSyncResult.value) {
    const nextAutoSync = autoSyncResult.value;
    autoSyncState.value = nextAutoSync;
    if (nextAutoSync.enabled) {
      const sensitivePref = readSensitivePreference();
      const learningPref = readLearningPreference();
      const e2eeGateBlocked = resolvedRequireCustomPassphraseForSensitive.value && !e2eeEnabled.value;
      const patch: CloudAutoSyncConfigPatch = {};
      if (nextAutoSync.includeSensitive !== includeSensitive.value) {
        if (e2eeGateBlocked) {
          if (nextAutoSync.includeSensitive) patch.includeSensitive = false;
        } else if (sensitivePref.hasExplicit || !nextAutoSync.includeSensitive) {
          patch.includeSensitive = includeSensitive.value;
        } else {
          includeSensitive.value = nextAutoSync.includeSensitive;
        }
      }
      if (!sameLearningScope(nextAutoSync.learningScope, learningScope)) {
        if (learningPref.hasExplicit || !hasAnyLearningSyncScope(nextAutoSync.learningScope)) {
          patch.learningScope = {...learningScope};
        } else {
          setLearningScope(true);
        }
      }
      if (Object.keys(patch).length > 0) {
        void queueAutoSyncPatch(patch);
      }
    }
  }
  if (passphraseResult.status === 'rejected') error.value = formatError(passphraseResult.reason);
  else if (autoSyncResult.status === 'rejected') error.value = formatError(autoSyncResult.reason);
}

let storageListening = false;
function attachStorageListener() {
  if (storageListening) return;
  window.addEventListener('storage', handleSensitivePreferenceChange);
  storageListening = true;
}
function detachStorageListener() {
  if (!storageListening) return;
  window.removeEventListener('storage', handleSensitivePreferenceChange);
  storageListening = false;
}
function clearSensitiveDrafts() {
  setupPassphrase.value = '';
  setupConfirm.value = '';
  unlockDraft.value = '';
  ephemeralReadyPassphrase.value = undefined;
  activeEphemeralPassphrase.value = undefined;
  pendingPassphrasePersist.value = null;
}

defineExpose({refreshStatus});
onMounted(() => {attachStorageListener(); void refreshStatus();});
onDeactivated(() => {deactivated = true; detachStorageListener(); clearSensitiveDrafts();});
onActivated(() => {
  attachStorageListener();
  if (!deactivated) return;
  deactivated = false;
  loadPreferences();
  void refreshStatus();
});
onUnmounted(() => {detachStorageListener(); alive = false; clearSensitiveDrafts(); endSession(); clearPreview();});
</script>
