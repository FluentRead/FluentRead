<!--
 * @file src/features/vocabulary/ui/MaterialBackupAlerts.vue
 * 文件职责：统一呈现材料备份导出、大备份恢复、容量超限二次确认、降级下载释放与迟到/待确认回执提醒，供 MaterialBackupDialog 在弹窗内外复用，消除两处 40+ 行重复模板。
 * 主要内容：根据备份运行态、警告/状态文本与待确认恢复状态渲染语义化 role="alert"/role="status" 横幅与操作按钮，并将取消恢复、中止导出、容量确认、降级重试/释放及待确认回执处理等事件透传给父弹窗协调器。
 * 模块边界：本组件为纯受控展示与事件转发子组件，不直接触发导出/恢复 IPC、不持有异步控制器或定时器，也不修改存储状态。
 -->
<template>
  <p v-if="backupWarning" class="fr-material-alert is-danger" role="alert">{{ backupWarning }}</p>
  <p v-if="largeRestoreRunning" class="fr-material-alert" role="status">
    <span>正在读取并恢复材料备份…</span>
    <span>请保持此页面打开，以便中断后查询结果。</span>
    <button type="button" class="fr-material-alert-btn" @click="emit('cancelLargeRestore')">取消恢复</button>
  </p>
  <p v-if="exportRunning" class="fr-material-alert" role="status">
    <span>正在导出材料备份…</span>
    <span v-if="exportKeepOpen">下载完成前请保持此页面打开。</span>
    <span v-if="exportBuffered">正在为下载准备备份。较大备份需要临时存储，请确保有足够空间。</span>
    <button type="button" class="fr-material-alert-btn" @click="emit('abortExport')">取消导出</button>
  </p>
  <section v-if="exportCapacityPrompt" class="fr-material-capacity-box" aria-label="确认保存超出恢复上限的备份">
    <strong>备份超过当前恢复上限</strong>
    <p v-if="exportCapacityPrompt.recordTooLarge">备份中有材料超过 128 MiB，当前版本无法恢复该材料。</p>
    <p v-if="exportCapacityPrompt.tooManyFrames">备份超过 20,000 个恢复分片，当前版本无法完整恢复。</p>
    <p>仍可保存以备后续处理；恢复还受设备可用空间限制。</p>
    <div class="fr-material-dialog-actions">
      <button type="button" class="fr-material-dialog-primary" @click="emit('answerExportCapacity', true)">仍然保存备份</button>
      <button type="button" class="fr-material-dialog-btn" @click="emit('answerExportCapacity', false)">取消导出</button>
    </div>
  </section>
  <p v-if="fallbackDownloadPending" class="fr-material-alert" role="status">
    <span>{{ fallbackDownloadUncertain ? '无法确认下载是否开始，请检查浏览器下载。' : '下载已发起，关闭页面可能中断下载。' }} 请先确认浏览器下载完成，再释放临时数据。</span>
    <button v-if="fallbackDownloadUncertain" type="button" class="fr-material-alert-btn" :disabled="fallbackReleasing" @click="emit('retryFallbackDownload')">重新下载</button>
    <button type="button" class="fr-material-alert-btn" :disabled="fallbackReleasing" @click="emit('releaseFallbackDownload')">下载已完成，释放临时数据</button>
  </p>
  <p v-if="lateBackupWarning" class="fr-material-alert is-danger" role="alert">
    <span>{{ lateBackupWarning }}</span>
    <button type="button" class="fr-material-alert-btn" @click="emit('clearLateBackupWarning')">知道了</button>
  </p>
  <p v-if="lateBackupStatus" class="fr-material-alert" role="status">
    <span>{{ lateBackupStatus }}</span>
    <button type="button" class="fr-material-alert-btn" aria-label="关闭保存结果提示" @click="emit('clearLateBackupStatus')">知道了</button>
  </p>
  <p v-if="hasPendingImport && !largeRestoreRunning" class="fr-material-alert" role="status">
    <span>上次恢复结果或暂存状态尚待确认。关闭此页面后将无法继续查询本次结果。</span>
    <button type="button" class="fr-material-alert-btn" :disabled="busy" @click="emit('checkPendingImport')">检查恢复结果</button>
    <button type="button" class="fr-material-alert-btn" :disabled="busy" @click="emit('endPendingImport')">结束未完成恢复</button>
    <button v-if="canForgetPending" type="button" class="fr-material-alert-btn" :disabled="busy" @click="emit('forgetPendingImport')">不再查询</button>
  </p>
</template>

<script setup lang="ts">
export interface MaterialBackupCapacityPrompt {
  recordTooLarge: boolean;
  tooManyFrames: boolean;
}

defineProps<{
  backupWarning: string;
  largeRestoreRunning: boolean;
  exportRunning: boolean;
  exportKeepOpen: boolean;
  exportBuffered: boolean;
  exportCapacityPrompt: MaterialBackupCapacityPrompt | null;
  fallbackDownloadPending: boolean;
  fallbackDownloadUncertain: boolean;
  fallbackReleasing: boolean;
  lateBackupWarning: string;
  lateBackupStatus: string;
  hasPendingImport: boolean;
  canForgetPending: boolean;
  busy: boolean;
}>();

const emit = defineEmits<{
  cancelLargeRestore: [];
  abortExport: [];
  answerExportCapacity: [proceed: boolean];
  retryFallbackDownload: [];
  releaseFallbackDownload: [];
  clearLateBackupWarning: [];
  clearLateBackupStatus: [];
  checkPendingImport: [];
  endPendingImport: [];
  forgetPendingImport: [];
}>();
</script>

<style scoped>
.fr-material-alert {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  padding: 9px 12px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
}

.fr-material-alert.is-danger {
  border-color: color-mix(in srgb, var(--fr-danger) 30%, var(--line));
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-material-alert-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 26px;
  padding: 2px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  cursor: pointer;
}

.fr-material-alert-btn:disabled {
  opacity: .55;
  cursor: wait;
}

.fr-material-capacity-box {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--fr-color-brand-border, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
}

.fr-material-capacity-box strong {
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
}

.fr-material-capacity-box p {
  margin: 0;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.55;
}

.fr-material-dialog-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.fr-material-dialog-btn,
.fr-material-dialog-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  gap: 6px;
  min-height: 32px;
  padding: 6px 12px;
  border-radius: var(--fr-radius-sm, 8px);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.fr-material-dialog-btn {
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--ink);
}

.fr-material-dialog-primary {
  border: 0;
  background: var(--fr-color-brand-action-gradient, var(--brand));
  color: var(--fr-on-brand);
  font-weight: 600;
}

.fr-material-dialog-btn:focus-visible,
.fr-material-dialog-primary:focus-visible,
.fr-material-alert-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}
</style>
