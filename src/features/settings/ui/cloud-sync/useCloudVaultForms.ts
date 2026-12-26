/**
 * @file src/features/settings/ui/cloud-sync/useCloudVaultForms.ts
 * 文件职责：管理 FluentRead 云同步加密保险库的首次设置、设备解锁与密钥轮换三组表单状态、强度评估及提交流程。
 * 主要内容：导出 useCloudVaultForms composable，封装 passphrase 校验、强度文案与熔丝状态派生、clearInlineSetupForm、submitSetupVault、submitUnlock、openRotateDialog、resetRotateDialog、submitRotatePassphrase 与卸载清空。
 * 模块边界：仅管理密钥表单与对应 bridge 调用，不维护 OTP、服务地址或危险操作弹窗状态，通过回调通知主面板应用快照。
 */
import {computed, ref, type Ref} from 'vue';
import {
  evaluateCloudPassphraseStrength,
  FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
  FluentReadCloudError,
  type CloudKeyRetentionMode,
  type CloudPassphraseStrengthLevel,
  type CloudSyncStatusSnapshot,
} from '@/src/services/config/fluentReadCloudBridge';
import type {FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';
import {strengthLabelKey} from './cloudSyncFormatters';

export interface CloudVaultFormsBridge {
  setupVault: (passphrase: string, retentionMode: CloudKeyRetentionMode) => Promise<CloudSyncStatusSnapshot>;
  unlockVault: (passphrase: string, retentionMode: CloudKeyRetentionMode) => Promise<CloudSyncStatusSnapshot>;
  rotatePassphrase: (
    currentPassphrase: string,
    nextPassphrase: string,
    retentionMode: CloudKeyRetentionMode,
  ) => Promise<CloudSyncStatusSnapshot>;
}

export interface UseCloudVaultFormsOptions {
  client: CloudVaultFormsBridge;
  busy: Ref<boolean>;
  syncing: Ref<boolean>;
  status: Ref<CloudSyncStatusSnapshot | null>;
  isAlive: () => boolean;
  tc: (key: FluentReadCloudMessageKey) => string;
  describeError: (error: unknown) => string;
  applySnapshot: (snapshot: CloudSyncStatusSnapshot) => void;
}

export function useCloudVaultForms(options: UseCloudVaultFormsOptions) {
  const setupPassphrase = ref('');
  const setupConfirm = ref('');
  const setupAck = ref(false);
  const setupError = ref('');

  const unlockPassphrase = ref('');
  const unlockError = ref('');
  const unlockWrongKey = ref(false);

  const rotateVisible = ref(false);
  const rotateCurrent = ref('');
  const rotateNew = ref('');
  const rotateConfirm = ref('');
  const rotateError = ref('');

  const strengthLabel = (strength: CloudPassphraseStrengthLevel): string => options.tc(strengthLabelKey(strength));

  const setupLengthValid = computed(() => setupPassphrase.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH);
  const setupStrengthResult = computed(() => evaluateCloudPassphraseStrength(setupPassphrase.value));
  const setupStrength = computed(() => setupStrengthResult.value.level);
  const setupWeakPattern = computed(() => setupStrengthResult.value.isWeakPattern);
  const setupStrengthText = computed(() => strengthLabel(setupStrength.value));
  const setupMismatch = computed(() => Boolean(setupConfirm.value && setupPassphrase.value !== setupConfirm.value));
  const canSubmitSetup = computed(() => (
    setupLengthValid.value
    && !setupWeakPattern.value
    && setupPassphrase.value === setupConfirm.value
    && setupAck.value
  ));
  const setupProgress = computed(() => Math.min(1, setupPassphrase.value.trim().length / FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH));
  const setupFuseState = computed<'idle' | 'typing' | 'locked' | 'error'>(() => {
    if (setupError.value || setupMismatch.value || (setupLengthValid.value && setupWeakPattern.value)) return 'error';
    if (setupLengthValid.value && !setupWeakPattern.value && setupPassphrase.value === setupConfirm.value) return 'locked';
    return setupPassphrase.value ? 'typing' : 'idle';
  });

  const unlockPassphraseValid = computed(() => unlockPassphrase.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH);
  const unlockProgress = computed(() => Math.min(1, unlockPassphrase.value.trim().length / FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH));
  const unlockFuseState = computed<'idle' | 'typing' | 'locked' | 'error'>(() => {
    if (unlockWrongKey.value) return 'error';
    if (unlockPassphraseValid.value) return 'locked';
    return unlockPassphrase.value ? 'typing' : 'idle';
  });

  const rotateLengthValid = computed(() => rotateNew.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH);
  const rotateStrengthResult = computed(() => evaluateCloudPassphraseStrength(rotateNew.value));
  const rotateStrength = computed(() => rotateStrengthResult.value.level);
  const rotateWeakPattern = computed(() => rotateStrengthResult.value.isWeakPattern);
  const rotateMismatch = computed(() => Boolean(rotateConfirm.value && rotateNew.value !== rotateConfirm.value));
  const canSubmitRotate = computed(() => (
    rotateCurrent.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH
    && rotateLengthValid.value
    && !rotateWeakPattern.value
    && rotateNew.value === rotateConfirm.value
  ));
  const rotateProgress = computed(() => Math.min(1, rotateNew.value.trim().length / FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH));
  const rotateFuseState = computed<'idle' | 'typing' | 'locked' | 'error'>(() => {
    if (rotateError.value || rotateMismatch.value || (rotateLengthValid.value && rotateWeakPattern.value)) return 'error';
    if (canSubmitRotate.value) return 'locked';
    return rotateNew.value ? 'typing' : 'idle';
  });

  function clearInlineSetupForm() {
    setupPassphrase.value = '';
    setupConfirm.value = '';
    setupAck.value = false;
    setupError.value = '';
  }

  function clearUnlockState() {
    unlockPassphrase.value = '';
    unlockError.value = '';
    unlockWrongKey.value = false;
  }

  async function submitSetupVault() {
    if (!canSubmitSetup.value || options.busy.value) return;
    setupError.value = '';
    options.busy.value = true;
    options.syncing.value = true;
    try {
      const nextSnapshot = await options.client.setupVault(setupPassphrase.value, 'device');
      if (!options.isAlive()) return;
      options.applySnapshot(nextSnapshot);
      clearInlineSetupForm();
    } catch (error) {
      if (options.isAlive()) setupError.value = options.describeError(error);
    } finally {
      if (options.isAlive()) {
        options.syncing.value = false;
        options.busy.value = false;
      }
    }
  }

  async function submitUnlock() {
    if (!unlockPassphraseValid.value || options.busy.value) return;
    unlockError.value = '';
    unlockWrongKey.value = false;
    options.busy.value = true;
    options.syncing.value = true;
    try {
      const nextSnapshot = await options.client.unlockVault(
        unlockPassphrase.value,
        options.status.value?.retentionMode ?? 'device',
      );
      if (!options.isAlive()) return;
      options.applySnapshot(nextSnapshot);
      if (!(nextSnapshot.authState === 'locked' && nextSnapshot.syncState === 'conflict')) {
        unlockPassphrase.value = '';
      }
    } catch (error) {
      if (!options.isAlive()) return;
      if (error instanceof FluentReadCloudError && error.code === 'WRONG_PASSPHRASE') {
        unlockWrongKey.value = true;
        unlockError.value = options.tc('unlock.wrongKey');
      } else {
        unlockError.value = options.describeError(error);
      }
    } finally {
      if (options.isAlive()) {
        options.syncing.value = false;
        options.busy.value = false;
      }
    }
  }

  function openRotateDialog() {
    rotateCurrent.value = '';
    rotateNew.value = '';
    rotateConfirm.value = '';
    rotateError.value = '';
    rotateVisible.value = true;
  }

  function resetRotateDialog() {
    rotateCurrent.value = '';
    rotateNew.value = '';
    rotateConfirm.value = '';
    rotateError.value = '';
  }

  async function submitRotatePassphrase() {
    if (!canSubmitRotate.value || options.busy.value) return;
    rotateError.value = '';
    options.busy.value = true;
    try {
      const nextSnapshot = await options.client.rotatePassphrase(
        rotateCurrent.value,
        rotateNew.value,
        options.status.value?.retentionMode ?? 'device',
      );
      if (!options.isAlive()) return;
      options.applySnapshot(nextSnapshot);
      rotateVisible.value = false;
      resetRotateDialog();
    } catch (error) {
      if (options.isAlive()) rotateError.value = options.describeError(error);
    } finally {
      if (options.isAlive()) options.busy.value = false;
    }
  }

  function disposeVaultForms() {
    clearInlineSetupForm();
    unlockPassphrase.value = '';
    rotateCurrent.value = '';
    rotateNew.value = '';
    rotateConfirm.value = '';
  }

  return {
    setupPassphrase,
    setupConfirm,
    setupAck,
    setupError,
    setupLengthValid,
    setupStrength,
    setupWeakPattern,
    setupStrengthText,
    setupMismatch,
    canSubmitSetup,
    setupProgress,
    setupFuseState,
    unlockPassphrase,
    unlockError,
    unlockWrongKey,
    unlockPassphraseValid,
    unlockProgress,
    unlockFuseState,
    rotateVisible,
    rotateCurrent,
    rotateNew,
    rotateConfirm,
    rotateError,
    rotateLengthValid,
    rotateStrength,
    rotateWeakPattern,
    rotateMismatch,
    canSubmitRotate,
    rotateProgress,
    rotateFuseState,
    strengthLabel,
    clearInlineSetupForm,
    clearUnlockState,
    submitSetupVault,
    submitUnlock,
    openRotateDialog,
    resetRotateDialog,
    submitRotatePassphrase,
    disposeVaultForms,
  };
}
