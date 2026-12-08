<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-sr">
      <div class="adv-sr-head">
        <strong>{{ t('按域名网站规则', 'Per-domain website rules') }}</strong>
        <span class="adv-sr-pill">{{ t('3 条规则逐项生效', '3 active site rules') }}</span>
      </div>

      <div class="adv-sr-list">
        <div class="adv-sr-row adv-srr-1">
          <code class="adv-sr-domain">arxiv.org</code>
          <span class="adv-sr-badge adv-srb-brand">{{ t('始终翻译此网站', 'Always translate') }}</span>
          <span class="adv-sr-sw adv-sw-1" aria-hidden="true">
            <i></i>
            <span class="adv-ripple adv-sr-r1"></span>
          </span>
        </div>

        <div class="adv-sr-row adv-srr-2">
          <code class="adv-sr-domain">github.com</code>
          <span class="adv-sr-badge adv-srb-info">{{ t('仅翻正文', 'Main content only') }}</span>
          <span class="adv-sr-sw adv-sw-2" aria-hidden="true">
            <i></i>
            <span class="adv-ripple adv-sr-r2"></span>
          </span>
        </div>

        <div class="adv-sr-row adv-srr-3">
          <code class="adv-sr-domain">internal.corp</code>
          <span class="adv-sr-badge adv-srb-warn">{{ t('在此网站禁用扩展', 'Disable extension') }}</span>
          <span class="adv-sr-sw adv-sw-3" aria-hidden="true">
            <i></i>
            <span class="adv-ripple adv-sr-r3"></span>
          </span>
        </div>

        <span class="adv-ptr adv-sr-ptr" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
        </span>
      </div>
    </div>

    <!-- 11. sync-live：点击「立即加密同步」→ 数据包经脉冲加密锁中心 → 分发至 WebDAV / Google Drive / JSON 并亮绿勾 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   10. site-rules-live (Sequential Arrow Clicks on All 3 Switches)
   ========================================================================== */
.adv-sr-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  font-size: 12px;
}
.adv-sr-pill {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-sr-list {
  position: relative;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.adv-sr-row {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 12px;
  border-radius: 9px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
}
.adv-sr-domain {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  font-weight: 600;
  color: var(--fr-docs-ink, #172033);
  background: transparent;
  padding: 0;
}
.adv-sr-badge {
  margin-right: auto;
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
}
.adv-srb-brand {
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-srb-info {
  background: var(--fr-docs-info-soft, #edf4ff);
  color: var(--fr-docs-info, #2563a6);
}
.adv-srb-warn {
  background: var(--fr-docs-warning-soft, #fff6e2);
  color: var(--fr-docs-warning, #8f5f16);
}
.adv-sr-sw {
  position: relative;
  width: 34px;
  height: 20px;
  border-radius: 999px;
  background: var(--fr-docs-line-strong, #d2d7e2);
  flex-shrink: 0;
}
.adv-sr-sw i {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.22);
}
.adv-sw-1 {
  animation: adv-sw1-bg 8.8s ease-in-out infinite;
}
.adv-sw-1 i {
  animation: adv-sw1-k 8.8s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-sw-2 {
  animation: adv-sw2-bg 8.8s ease-in-out infinite;
}
.adv-sw-2 i {
  animation: adv-sw2-k 8.8s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-sw-3 {
  animation: adv-sw3-bg 8.8s ease-in-out infinite;
}
.adv-sw-3 i {
  animation: adv-sw3-k 8.8s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-srr-3 {
  animation: adv-srr3 8.8s ease-in-out infinite;
}
.adv-sr-r1 {
  animation: adv-sr-r1 8.8s ease-out infinite;
}
.adv-sr-r2 {
  animation: adv-sr-r2 8.8s ease-out infinite;
}
.adv-sr-r3 {
  animation: adv-sr-r3 8.8s ease-out infinite;
}
/* Anchored to right side of .adv-sr-list matching the 3 fixed 40px rows + 10px gaps */
.adv-sr-ptr {
  right: 22px;
  top: 32px;
  animation: adv-sr-ptr 8.8s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}

@keyframes adv-sr-ptr {
  0%, 6% { opacity: 0; transform: translate(18px, -16px); }
  14%, 17% { opacity: 1; transform: translate(0, 0); }
  19% { opacity: 1; transform: translate(0, 2px) scale(0.9); }
  36%, 40% { opacity: 1; transform: translate(0, 50px); }
  42% { opacity: 1; transform: translate(0, 52px) scale(0.9); }
  60%, 64% { opacity: 1; transform: translate(0, 100px); }
  66% { opacity: 1; transform: translate(0, 102px) scale(0.9); }
  74%, 100% { opacity: 0; transform: translate(16px, 114px); }
}
@keyframes adv-sr-r1 {
  0%, 18% { opacity: 0; transform: scale(0.35); }
  20% { opacity: 0.9; transform: scale(0.8); }
  27%, 100% { opacity: 0; transform: scale(2); }
}
@keyframes adv-sr-r2 {
  0%, 41% { opacity: 0; transform: scale(0.35); }
  43% { opacity: 0.9; transform: scale(0.8); }
  50%, 100% { opacity: 0; transform: scale(2); }
}
@keyframes adv-sr-r3 {
  0%, 65% { opacity: 0; transform: scale(0.35); }
  67% { opacity: 0.9; transform: scale(0.8); }
  74%, 100% { opacity: 0; transform: scale(2); }
}
@keyframes adv-sw1-bg {
  0%, 18%, 94%, 100% { background: var(--fr-docs-line-strong, #d2d7e2); }
  22%, 88% { background: var(--fr-docs-brand-action, #eb3a70); }
}
@keyframes adv-sw1-k {
  0%, 18%, 94%, 100% { transform: translateX(0); }
  22%, 88% { transform: translateX(14px); }
}
@keyframes adv-sw2-bg {
  0%, 41%, 94%, 100% { background: var(--fr-docs-line-strong, #d2d7e2); }
  45%, 88% { background: var(--fr-docs-brand-action, #eb3a70); }
}
@keyframes adv-sw2-k {
  0%, 41%, 94%, 100% { transform: translateX(0); }
  45%, 88% { transform: translateX(14px); }
}
@keyframes adv-sw3-bg {
  0%, 65%, 94%, 100% { background: var(--fr-docs-line-strong, #d2d7e2); }
  69%, 88% { background: #d97706; }
}
@keyframes adv-sw3-k {
  0%, 65%, 94%, 100% { transform: translateX(0); }
  69%, 88% { transform: translateX(14px); }
}
@keyframes adv-srr3 {
  0%, 65%, 94%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  69%, 88% { border-color: var(--fr-docs-warning-border, #f0dbb4); }
}

@media (prefers-reduced-motion: reduce) {
  .adv-sw-1,
  .adv-sw-2 {
    background: var(--fr-docs-brand-action, #eb3a70) !important;
  }
  .adv-sw-3 {
    background: #d97706 !important;
  }
  .adv-sw-1 i,
  .adv-sw-2 i,
  .adv-sw-3 i {
    transform: translateX(14px) !important;
  }
}
</style>
