/**
 * @file src/features/writing-assistant/ui/composables/useWritingCopy.ts
 * 文件职责：封装写作助手结果的纯文本/双语拼接与剪贴板复制（含 execCommand 回退及提示定时器清理）。
 * 主要内容：导出 fallbackExecCopy 与 useWritingCopy，提供 replyText、copied 状态、clearCopyState 及带竞态守卫的 copy 异步操作。
 * 模块边界：仅负责复制输出与 UI 反馈状态更新，不修改编辑器 DOM 也不触发模型请求；通过回调接收当前文案与错误提示。
 */
import {ref, type Ref} from 'vue';
import {writingPlainText} from '../../markdown';
import type {WritingErrorCode} from '../../types';

export function fallbackExecCopy(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('data-fluent-read-ui', 'writing-copy-helper');
    textarea.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
    document.body.appendChild(textarea);
    try {
      textarea.focus?.({preventScroll: true});
      textarea.select?.();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      return Boolean(ok);
    } finally {
      textarea.remove();
    }
  } catch {
    return false;
  }
}

export interface WritingCopyOptions {
  result: Ref<string>;
  canUseBilingual: Ref<boolean>;
  referenceText: () => string;
  plainTextOutput: () => boolean;
  notice: Ref<string>;
  noticeRetryable: Ref<boolean>;
  error: Ref<string>;
  errorCode: Ref<WritingErrorCode | null>;
  applyFailed: Ref<boolean>;
  lastFailedBilingual: Ref<boolean>;
  t: (key: string) => string;
  capturePanelAction: () => () => boolean;
  closeInsertOptions: () => void;
}

export function useWritingCopy(options: WritingCopyOptions) {
  const copied = ref(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  function replyText(bilingual = false): string {
    if (!options.result.value.trim() || (bilingual && !options.canUseBilingual.value)) return '';
    const text = bilingual ? `${options.result.value.trim()}\n\n${options.referenceText().trim()}` : options.result.value;
    return options.plainTextOutput() ? writingPlainText(text) : text;
  }

  function clearCopyState() {
    clearTimeout(copyTimer);
    copyTimer = undefined;
    if (copied.value) {
      copied.value = false;
      if (options.notice.value === options.t('inputWriting.writing.copied')) options.notice.value = '';
    }
  }

  async function copy(bilingual = false) {
    options.closeInsertOptions();
    const text = replyText(bilingual);
    const current = options.capturePanelAction();
    if (!text || !current()) return;
    let success = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        success = true;
      } else {
        success = fallbackExecCopy(text);
      }
    } catch {
      success = fallbackExecCopy(text);
    }
    if (!current() || replyText(bilingual) !== text) return;
    if (success) {
      copied.value = true;
      options.applyFailed.value = false;
      options.lastFailedBilingual.value = false;
      options.error.value = '';
      options.errorCode.value = null;
      const copiedNotice = options.t('inputWriting.writing.copied');
      options.notice.value = copiedNotice;
      options.noticeRetryable.value = false;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copied.value = false;
        if (options.notice.value === copiedNotice) options.notice.value = '';
        copyTimer = undefined;
      }, 1500);
    } else {
      options.error.value = options.t('inputWriting.input.tooltipCopyFailed');
      options.errorCode.value = 'unknown';
    }
  }

  return {copied, replyText, clearCopyState, copy};
}
