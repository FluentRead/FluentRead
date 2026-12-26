/**
 * @file src/features/settings/ui/cloud-sync/useCloudStepUpFlow.ts
 * 文件职责：管理 FluentRead 云同步的二次验证高危操作流程（重置保险库与永久删除账号），包含确认口令校验与倒计时定时器清理。
 * 主要内容：导出 useCloudStepUpFlow composable，统一管理 reset 与 delete 两个弹窗的表单状态、发送验证码倒计时、提交流程及卸载清理。
 * 模块边界：不直接处理登录 OTP 或密钥轮换；通过传入的 bridge 与回调通知主面板清空内联密钥表单并应用新快照。
 */
import {computed, ref, type Ref} from 'vue';
import {
  FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN,
  FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN,
  type CloudStepUpPurpose,
  type CloudSyncStatusSnapshot,
} from '@/src/services/config/fluentReadCloudBridge';
import {fluentReadCloudMessages, type FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';

export interface CloudStepUpBridge {
  requestStepUpOtp: (purpose: CloudStepUpPurpose) => Promise<{expiresInSec?: number}>;
  resetVault: (confirm: string, code: string) => Promise<CloudSyncStatusSnapshot>;
  deleteAccount: (confirm: string, code: string) => Promise<CloudSyncStatusSnapshot>;
}

export interface UseCloudStepUpFlowOptions {
  client: CloudStepUpBridge;
  busy: Ref<boolean>;
  isAlive: () => boolean;
  tc: (key: FluentReadCloudMessageKey) => string;
  describeError: (error: unknown) => string;
  applySnapshot: (snapshot: CloudSyncStatusSnapshot) => void;
  onCleared: () => void;
}

export function useCloudStepUpFlow(options: UseCloudStepUpFlowOptions) {
  const sendingStepUpOtp = ref(false);
  const resetVisible = ref(false);
  const resetConfirmInput = ref('');
  const resetOtpCode = ref('');
  const resetOtpSent = ref(false);
  const resetOtpCountdown = ref(0);
  const resetError = ref('');
  let resetOtpTimer: ReturnType<typeof setInterval> | null = null;

  const deleteAccountVisible = ref(false);
  const deleteConfirmInput = ref('');
  const deleteOtpCode = ref('');
  const deleteOtpSent = ref(false);
  const deleteOtpCountdown = ref(0);
  const deleteError = ref('');
  let deleteOtpTimer: ReturnType<typeof setInterval> | null = null;

  const canSubmitReset = computed(() => {
    const normalized = resetConfirmInput.value.trim();
    const tokenOk = normalized === '清空'
      || normalized.toUpperCase() === 'RESET'
      || normalized.toUpperCase() === FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN
      || normalized === options.tc('reset.token');
    return tokenOk && /^\d{6}$/.test(resetOtpCode.value.trim());
  });

  const canSubmitDeleteAccount = computed(() => {
    const normalized = deleteConfirmInput.value.trim();
    const tokenOk = normalized === '删除'
      || normalized === fluentReadCloudMessages['zh-TW']['deleteAccount.token']
      || normalized.toUpperCase() === 'DELETE'
      || normalized.toUpperCase() === FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN
      || normalized === options.tc('deleteAccount.token');
    return tokenOk && /^\d{6}$/.test(deleteOtpCode.value.trim());
  });

  function clearStepUpTimer(purpose: CloudStepUpPurpose) {
    if (purpose === 'vault_reset') {
      if (resetOtpTimer !== null) {
        clearInterval(resetOtpTimer);
        resetOtpTimer = null;
      }
    } else if (deleteOtpTimer !== null) {
      clearInterval(deleteOtpTimer);
      deleteOtpTimer = null;
    }
  }

  function startStepUpCountdown(purpose: CloudStepUpPurpose, seconds = 60) {
    clearStepUpTimer(purpose);
    const clamped = Math.max(0, Math.floor(seconds));
    if (purpose === 'vault_reset') {
      resetOtpCountdown.value = clamped;
      if (clamped <= 0) return;
      resetOtpTimer = setInterval(() => {
        resetOtpCountdown.value = Math.max(0, resetOtpCountdown.value - 1);
        if (resetOtpCountdown.value <= 0) clearStepUpTimer('vault_reset');
      }, 1000);
    } else {
      deleteOtpCountdown.value = clamped;
      if (clamped <= 0) return;
      deleteOtpTimer = setInterval(() => {
        deleteOtpCountdown.value = Math.max(0, deleteOtpCountdown.value - 1);
        if (deleteOtpCountdown.value <= 0) clearStepUpTimer('account_delete');
      }, 1000);
    }
  }

  async function requestStepUpCode(purpose: CloudStepUpPurpose) {
    if (options.busy.value || sendingStepUpOtp.value) return;
    if (purpose === 'vault_reset') resetError.value = '';
    else deleteError.value = '';
    sendingStepUpOtp.value = true;
    try {
      const res = await options.client.requestStepUpOtp(purpose);
      if (!options.isAlive()) return;
      if (purpose === 'vault_reset') resetOtpSent.value = true;
      else deleteOtpSent.value = true;
      startStepUpCountdown(purpose, Math.min(60, res.expiresInSec || 60));
    } catch (error) {
      if (!options.isAlive()) return;
      const message = options.describeError(error);
      if (purpose === 'vault_reset') resetError.value = message;
      else deleteError.value = message;
    } finally {
      if (options.isAlive()) sendingStepUpOtp.value = false;
    }
  }

  function openResetDialog() {
    resetConfirmInput.value = '';
    resetOtpCode.value = '';
    resetOtpSent.value = false;
    resetOtpCountdown.value = 0;
    clearStepUpTimer('vault_reset');
    resetError.value = '';
    resetVisible.value = true;
  }

  function resetResetDialog() {
    clearStepUpTimer('vault_reset');
    resetConfirmInput.value = '';
    resetOtpCode.value = '';
    resetOtpSent.value = false;
    resetOtpCountdown.value = 0;
    resetError.value = '';
  }

  async function submitResetVault() {
    if (!canSubmitReset.value || options.busy.value) return;
    resetError.value = '';
    options.busy.value = true;
    try {
      const nextSnapshot = await options.client.resetVault(resetConfirmInput.value.trim(), resetOtpCode.value.trim());
      if (!options.isAlive()) return;
      options.applySnapshot(nextSnapshot);
      resetVisible.value = false;
      resetResetDialog();
      options.onCleared();
    } catch (error) {
      if (options.isAlive()) resetError.value = options.describeError(error);
    } finally {
      if (options.isAlive()) options.busy.value = false;
    }
  }

  function openDeleteAccountDialog() {
    deleteConfirmInput.value = '';
    deleteOtpCode.value = '';
    deleteOtpSent.value = false;
    deleteOtpCountdown.value = 0;
    clearStepUpTimer('account_delete');
    deleteError.value = '';
    deleteAccountVisible.value = true;
  }

  function resetDeleteAccountDialog() {
    clearStepUpTimer('account_delete');
    deleteConfirmInput.value = '';
    deleteOtpCode.value = '';
    deleteOtpSent.value = false;
    deleteOtpCountdown.value = 0;
    deleteError.value = '';
  }

  async function submitDeleteAccount() {
    if (!canSubmitDeleteAccount.value || options.busy.value) return;
    deleteError.value = '';
    options.busy.value = true;
    try {
      const nextSnapshot = await options.client.deleteAccount(
        deleteConfirmInput.value.trim(),
        deleteOtpCode.value.trim(),
      );
      if (!options.isAlive()) return;
      options.applySnapshot(nextSnapshot);
      deleteAccountVisible.value = false;
      resetDeleteAccountDialog();
      options.onCleared();
    } catch (error) {
      if (options.isAlive()) deleteError.value = options.describeError(error);
    } finally {
      if (options.isAlive()) options.busy.value = false;
    }
  }

  function dispose() {
    clearStepUpTimer('vault_reset');
    clearStepUpTimer('account_delete');
    resetOtpCode.value = '';
    deleteOtpCode.value = '';
  }

  return {
    sendingStepUpOtp,
    resetVisible,
    resetConfirmInput,
    resetOtpCode,
    resetOtpSent,
    resetOtpCountdown,
    resetError,
    canSubmitReset,
    deleteAccountVisible,
    deleteConfirmInput,
    deleteOtpCode,
    deleteOtpSent,
    deleteOtpCountdown,
    deleteError,
    canSubmitDeleteAccount,
    requestStepUpCode,
    openResetDialog,
    resetResetDialog,
    submitResetVault,
    openDeleteAccountDialog,
    resetDeleteAccountDialog,
    submitDeleteAccount,
    dispose,
  };
}
