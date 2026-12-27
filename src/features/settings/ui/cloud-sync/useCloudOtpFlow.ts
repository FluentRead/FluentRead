/**
 * @file src/features/settings/ui/cloud-sync/useCloudOtpFlow.ts
 * 文件职责：管理 FluentRead 云同步登录的邮箱 + 6 位 OTP 验证码流程，包括倒计时定时器、隐私权限申请、6 格输入粘贴及键盘导航。
 * 主要内容：导出 useCloudOtpFlow composable，封装状态、弹窗开关重置、OTP 单元格聚焦/退格/粘贴自动提交以及验证码校验提交逻辑。
 * 模块边界：不直接持久化凭据或维护全局状态，通过传入的 bridge、busy、activeApiBaseUrl 与回调完成服务端通信和快照应用。
 */
import {computed, nextTick, ref, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import type {CloudSyncStatusSnapshot} from '@/src/services/config/fluentReadCloudBridge';
import type {FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';

export interface CloudOtpBridge {
  requestOtp: (email: string, apiBaseUrl: string) => Promise<{expiresInSec?: number}>;
  verifyOtp: (email: string, code: string, apiBaseUrl: string) => Promise<CloudSyncStatusSnapshot>;
}

export interface UseCloudOtpFlowOptions {
  client: CloudOtpBridge;
  busy: Ref<boolean>;
  activeApiBaseUrl: Ref<string>;
  requireEmailDataCollectionPermission: () => boolean;
  isAlive: () => boolean;
  tc: (key: FluentReadCloudMessageKey, params?: Record<string, string | number>) => string;
  describeError: (error: unknown) => string;
  applySnapshot: (snapshot: CloudSyncStatusSnapshot) => void;
  onNeedsSetup: () => void;
}

export function useCloudOtpFlow(options: UseCloudOtpFlowOptions) {
  const otpVisible = ref(false);
  const otpStep = ref<'email' | 'code'>('email');
  const otpEmail = ref('');
  const otpEmailInputRef = ref<{focus?: () => void} | HTMLInputElement | null>(null);
  const otpDigits = ref<string[]>(['', '', '', '', '', '']);
  const otpError = ref('');
  const otpCountdown = ref(0);
  const otpCellRefs = ref<Array<HTMLInputElement | null>>([null, null, null, null, null, null]);
  let otpTimer: ReturnType<typeof setInterval> | null = null;

  const emailValid = computed(() => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(otpEmail.value.trim()));
  const otpCode = computed(() => otpDigits.value.join(''));
  const otpComplete = computed(() => /^\d{6}$/.test(otpCode.value));

  function clearOtpTimer() {
    if (otpTimer !== null) {
      clearInterval(otpTimer);
      otpTimer = null;
    }
  }

  function startOtpCountdown(seconds = 60) {
    clearOtpTimer();
    otpCountdown.value = Math.max(0, Math.floor(seconds));
    if (otpCountdown.value <= 0) return;
    otpTimer = setInterval(() => {
      otpCountdown.value = Math.max(0, otpCountdown.value - 1);
      if (otpCountdown.value <= 0) clearOtpTimer();
    }, 1000);
  }

  function focusOtpEmailInput() {
    if (options.isAlive() && otpVisible.value && otpStep.value === 'email') {
      otpEmailInputRef.value?.focus?.();
    }
  }

  function openOtpDialog() {
    otpError.value = '';
    otpStep.value = 'email';
    otpDigits.value = ['', '', '', '', '', ''];
    otpVisible.value = true;
    void nextTick(focusOtpEmailInput);
  }

  function resetOtpDialog() {
    clearOtpTimer();
    otpStep.value = 'email';
    otpDigits.value = ['', '', '', '', '', ''];
    otpError.value = '';
    otpCountdown.value = 0;
  }

  function setOtpCellRef(index: number, el: HTMLInputElement | null) {
    otpCellRefs.value[index] = el;
  }

  async function requestEmailDataCollectionPermission(): Promise<boolean> {
    if (!options.requireEmailDataCollectionPermission()) return true;
    const permissionsApi = browser?.permissions as {request?: (perms: Record<string, unknown>) => Promise<boolean>} | undefined;
    if (typeof permissionsApi?.request !== 'function') return true;
    try {
      return Boolean(await permissionsApi.request({data_collection: ['personallyIdentifyingInfo']}));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? '');
      if (/data_collection/i.test(message)) return true;
      return false;
    }
  }

  async function submitRequestOtp() {
    if (options.busy.value) return;
    if (!emailValid.value) {
      otpError.value = options.tc('otp.invalidEmail');
      return;
    }
    otpError.value = '';
    // 必须在用户手势同步链路中先请求 Firefox 可选邮箱数据收集权限，避免 await 其他异步后丢失手势。
    const consentGranted = await requestEmailDataCollectionPermission();
    if (!options.isAlive()) return;
    if (!consentGranted) {
      otpError.value = options.tc('error.PRIVACY_CONSENT_REQUIRED');
      return;
    }
    options.busy.value = true;
    try {
      const res = await options.client.requestOtp(otpEmail.value.trim(), options.activeApiBaseUrl.value);
      if (!options.isAlive()) return;
      otpStep.value = 'code';
      otpDigits.value = ['', '', '', '', '', ''];
      startOtpCountdown(Math.min(60, res.expiresInSec || 60));
      await nextTick();
      if (options.isAlive()) otpCellRefs.value[0]?.focus();
    } catch (error) {
      if (options.isAlive()) otpError.value = options.describeError(error);
    } finally {
      if (options.isAlive()) options.busy.value = false;
    }
  }

  async function submitVerifyOtp() {
    if (!otpComplete.value || options.busy.value) {
      if (!otpComplete.value) otpError.value = options.tc('otp.invalidCode');
      return;
    }
    otpError.value = '';
    options.busy.value = true;
    try {
      const nextSnapshot = await options.client.verifyOtp(
        otpEmail.value.trim(),
        otpCode.value,
        options.activeApiBaseUrl.value,
      );
      if (!options.isAlive()) return;
      options.applySnapshot(nextSnapshot);
      otpVisible.value = false;
      resetOtpDialog();
      if (nextSnapshot.authState === 'needs-setup') {
        options.onNeedsSetup();
      }
    } catch (error) {
      if (options.isAlive()) otpError.value = options.describeError(error);
    } finally {
      if (options.isAlive()) options.busy.value = false;
    }
  }

  function handleOtpCellInput(index: number, event: Event) {
    const input = event.target as HTMLInputElement;
    const digits = input.value.replace(/\D/g, '');
    const next = [...otpDigits.value];
    if (digits.length > 1) {
      const startIndex = digits.length >= 6 ? 0 : index;
      const slice = digits.slice(0, 6 - startIndex);
      for (let i = 0; i < slice.length; i++) {
        next[startIndex + i] = slice[i]!;
      }
      otpDigits.value = next;
      input.value = next[index] ?? '';
      otpError.value = '';
      const focusIndex = Math.min(5, startIndex + slice.length);
      otpCellRefs.value[focusIndex]?.focus();
      if (otpComplete.value) void submitVerifyOtp();
      return;
    }
    const digit = digits.slice(-1);
    next[index] = digit;
    otpDigits.value = next;
    input.value = digit;
    otpError.value = '';
    if (digit && index < 5) {
      otpCellRefs.value[index + 1]?.focus();
    }
    if (otpComplete.value) void submitVerifyOtp();
  }

  function handleOtpCellKeydown(index: number, event: KeyboardEvent) {
    if (event.key === 'ArrowLeft' && index > 0) {
      event.preventDefault();
      otpCellRefs.value[index - 1]?.focus();
      return;
    }
    if (event.key === 'ArrowRight' && index < 5) {
      event.preventDefault();
      otpCellRefs.value[index + 1]?.focus();
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      otpCellRefs.value[0]?.focus();
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      otpCellRefs.value[5]?.focus();
      return;
    }
    if (event.key === 'Backspace' && !otpDigits.value[index] && index > 0) {
      const next = [...otpDigits.value];
      next[index - 1] = '';
      otpDigits.value = next;
      otpCellRefs.value[index - 1]?.focus();
    }
  }

  function handleOtpPaste(event: ClipboardEvent) {
    const text = event.clipboardData?.getData('text') ?? '';
    const digits = text.replace(/\D/g, '').slice(0, 6);
    if (!digits) return;
    event.preventDefault();
    const next = ['', '', '', '', '', ''];
    for (let i = 0; i < digits.length; i++) next[i] = digits[i]!;
    otpDigits.value = next;
    otpError.value = '';
    const focusIndex = Math.min(5, digits.length);
    otpCellRefs.value[focusIndex]?.focus();
    if (digits.length === 6) void submitVerifyOtp();
  }

  return {
    otpVisible,
    otpStep,
    otpEmail,
    otpEmailInputRef,
    otpDigits,
    otpError,
    otpCountdown,
    emailValid,
    otpCode,
    otpComplete,
    clearOtpTimer,
    focusOtpEmailInput,
    openOtpDialog,
    resetOtpDialog,
    setOtpCellRef,
    submitRequestOtp,
    handleOtpCellInput,
    handleOtpCellKeydown,
    handleOtpPaste,
    submitVerifyOtp,
  };
}
