/**
 * @file src/features/settings/ui/cloud-sync/cloudSyncFormatters.ts
 * 文件职责：提供 FluentRead 云同步 UI 的纯格式化、错误码映射、自定义服务地址校验与错误文案解析工具。
 * 主要内容：导出 ERROR_CODE_KEYS、formatExactTime、formatBytes、strengthLabelKey、isLoopbackHost、validateCustomApiUrl 与 describeCloudError。
 * 模块边界：纯函数模块，不持有 Vue 响应式状态、定时器或网络/存储依赖，可直接进行单元测试并达到四维 100% 覆盖。
 */
import {FluentReadCloudError, type CloudErrorCode, type CloudPassphraseStrengthLevel} from '@/src/services/config/fluentReadCloudBridge';
import type {FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';

export const ERROR_CODE_KEYS: Partial<Record<CloudErrorCode | 'PRIVACY_CONSENT_REQUIRED', FluentReadCloudMessageKey>> = {
  INVALID_OTP: 'error.INVALID_OTP',
  RATE_LIMITED: 'error.RATE_LIMITED',
  UNAUTHORIZED: 'error.UNAUTHORIZED',
  ACCOUNT_SUSPENDED: 'error.ACCOUNT_SUSPENDED',
  REGISTRATION_CLOSED: 'error.REGISTRATION_CLOSED',
  EMAIL_NOT_ALLOWED: 'error.EMAIL_NOT_ALLOWED',
  REGISTRATION_LIMIT_REACHED: 'error.REGISTRATION_LIMIT_REACHED',
  INSTANCE_STORAGE_FULL: 'error.INSTANCE_STORAGE_FULL',
  WRONG_PASSPHRASE: 'error.WRONG_PASSPHRASE',
  INVALID_PASSPHRASE: 'error.INVALID_PASSPHRASE',
  VAULT_LOCKED: 'error.VAULT_LOCKED',
  PRECONDITION_FAILED: 'error.PRECONDITION_FAILED',
  CONFLICT_PENDING: 'error.CONFLICT_PENDING',
  QUOTA_EXCEEDED: 'error.QUOTA_EXCEEDED',
  PAYLOAD_TOO_LARGE: 'error.PAYLOAD_TOO_LARGE',
  NETWORK_ERROR: 'error.NETWORK_ERROR',
  INVALID_API_URL: 'error.INVALID_API_URL',
  INSECURE_API_URL: 'error.INSECURE_API_URL',
  ENDPOINT_NOT_FOUND: 'error.ENDPOINT_NOT_FOUND',
  INVALID_INPUT: 'error.INVALID_INPUT',
  PRIVACY_CONSENT_REQUIRED: 'error.PRIVACY_CONSENT_REQUIRED',
  ROLLBACK_DETECTED: 'error.ROLLBACK_DETECTED',
  IDEMPOTENCY_CONFLICT: 'error.IDEMPOTENCY_CONFLICT',
  UNAVAILABLE: 'error.UNAVAILABLE',
  SERVER_ERROR: 'error.SERVER_ERROR',
};

export function formatExactTime(ts: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb.toFixed(Number.isInteger(kb) ? 0 : 1)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(Number.isInteger(mb) ? 0 : 1)} MB`;
}

export function strengthLabelKey(strength: CloudPassphraseStrengthLevel): FluentReadCloudMessageKey {
  if (strength === 'strong') return 'strength.strong';
  if (strength === 'fair') return 'strength.fair';
  if (strength === 'weak') return 'strength.weak';
  return 'strength.tooShort';
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

export function validateCustomApiUrl(
  input: string,
): {ok: true; url: string} | {ok: false; reason: 'invalid' | 'https-required'} {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (!trimmed) return {ok: false, reason: 'invalid'};
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {ok: false, reason: 'invalid'};
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {ok: false, reason: 'invalid'};
  }
  if (parsed.protocol === 'https:') {
    return {ok: true, url: trimmed};
  }
  if (parsed.protocol === 'http:') {
    return isLoopbackHost(parsed.hostname)
      ? {ok: true, url: trimmed}
      : {ok: false, reason: 'https-required'};
  }
  return {ok: false, reason: 'invalid'};
}

export function describeCloudError(
  error: unknown,
  tc: (key: FluentReadCloudMessageKey) => string,
): string {
  if (error instanceof FluentReadCloudError) {
    const mapped = ERROR_CODE_KEYS[error.code];
    if (mapped) return tc(mapped);
    if (error.message) return error.message;
  }
  return error instanceof Error && error.message ? error.message : tc('error.SERVER_ERROR');
}
