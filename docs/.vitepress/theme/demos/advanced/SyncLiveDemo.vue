<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-sync">
      <div class="adv-sync-bar">
        <span class="adv-sync-title">{{ t('本地优先 · 加密备份与同步', 'Local-first · Encrypted backup & sync') }}</span>
        <span class="adv-sync-btn">
          {{ t('立即加密同步', 'Sync now') }}
          <span class="adv-ripple adv-sync-r" aria-hidden="true"></span>
          <span class="adv-ptr adv-sync-ptr" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
          </span>
        </span>
      </div>

      <div class="adv-sync-flow">
        <div class="adv-sync-src">
          <small>{{ t('本机数据', 'Local vault') }}</small>
          <strong>{{ t('本机配置 · 词书 · 术语库', 'Settings · Vocab · Glossaries') }}</strong>
        </div>

        <div class="adv-sync-track adv-sync-t1" aria-hidden="true"><i></i></div>

        <div class="adv-sync-hub">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="5" y="11" width="14" height="9" rx="2" />
            <path d="M8 11V8a4 4 0 0 1 8 0v3" />
          </svg>
          <span>{{ t('本地加密快照', 'Encrypted snapshot') }}</span>
        </div>

        <div class="adv-sync-track adv-sync-t2" aria-hidden="true"><i></i></div>

        <div class="adv-sync-targets">
          <span class="adv-sync-tgt adv-st-1">
            <span>WebDAV</span>
            <i class="adv-st-chk" aria-hidden="true">✓</i>
          </span>
          <span class="adv-sync-tgt adv-st-2">
            <span>Google Drive</span>
            <i class="adv-st-chk" aria-hidden="true">✓</i>
          </span>
          <span class="adv-sync-tgt adv-st-3">
            <span>{{ t('JSON 文件', 'JSON file') }}</span>
            <i class="adv-st-chk" aria-hidden="true">✓</i>
          </span>
        </div>
      </div>
    </div>

    <!-- 12. stats-live：v0.0.44 真实 2 标签「翻译统计」（翻译概览 ↔ 模型用量）切换动画 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   11. sync-live
   ========================================================================== */
.adv-sync-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-sync-title {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
}
.adv-sync-btn {
  position: relative;
  flex-shrink: 0;
  padding: 5px 12px;
  border-radius: 7px;
  background: var(--fr-docs-brand-action, #eb3a70);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  animation: adv-sync-btn 8.2s ease-in-out infinite;
}
.adv-sync-r {
  animation: adv-sync-r 8.2s ease-out infinite;
}
.adv-sync-ptr {
  left: 55%;
  top: 58%;
  animation: adv-sync-ptr 8.2s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}
.adv-sync-flow {
  display: grid;
  grid-template-columns: 1.15fr 34px 1fr 34px 1.05fr;
  align-items: center;
  padding: 16px;
}
.adv-sync-src {
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-sync-src small {
  display: block;
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
  margin-bottom: 3px;
}
.adv-sync-src strong {
  font-size: 11.5px;
  color: var(--fr-docs-ink, #172033);
}
.adv-sync-track {
  position: relative;
  height: 2px;
  background: var(--fr-docs-line-strong, #d2d7e2);
  overflow: hidden;
}
.adv-sync-track i {
  position: absolute;
  top: -2px;
  left: -14px;
  width: 14px;
  height: 6px;
  border-radius: 999px;
  background: var(--fr-docs-brand, #ef4776);
  opacity: 0;
}
.adv-sync-t1 i {
  animation: adv-sync-t1 8.2s ease-in-out infinite;
}
.adv-sync-t2 i {
  background: var(--fr-docs-success, #147e5c);
  animation: adv-sync-t2 8.2s ease-in-out infinite;
}
.adv-sync-hub {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 11px 10px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
  font-size: 11px;
  font-weight: 700;
  text-align: center;
  animation: adv-sync-hub 8.2s ease-in-out infinite;
}
.adv-sync-hub svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.9;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.adv-sync-targets {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.adv-sync-tgt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  font-size: 11px;
  font-weight: 600;
}
.adv-st-chk {
  font-style: normal;
  font-weight: 800;
  color: var(--fr-docs-success, #147e5c);
  opacity: 0;
}
.adv-st-1 {
  animation: adv-st1-b 8.2s ease-in-out infinite;
}
.adv-st-1 .adv-st-chk {
  animation: adv-st1-c 8.2s ease-in-out infinite;
}
.adv-st-2 {
  animation: adv-st2-b 8.2s ease-in-out infinite;
}
.adv-st-2 .adv-st-chk {
  animation: adv-st2-c 8.2s ease-in-out infinite;
}
.adv-st-3 {
  animation: adv-st3-b 8.2s ease-in-out infinite;
}
.adv-st-3 .adv-st-chk {
  animation: adv-st3-c 8.2s ease-in-out infinite;
}

@keyframes adv-sync-ptr {
  0%, 6% { opacity: 0; transform: translate(22px, 18px); }
  14%, 17% { opacity: 1; transform: translate(0, 0); }
  19% { opacity: 1; transform: translate(0, 2px) scale(0.9); }
  27%, 100% { opacity: 0; transform: translate(18px, 14px); }
}
@keyframes adv-sync-btn {
  0%, 17%, 23%, 100% { transform: scale(1); }
  19% { transform: scale(0.94); }
}
@keyframes adv-sync-r {
  0%, 18% { opacity: 0; transform: scale(0.35); }
  20% { opacity: 0.9; transform: scale(0.8); }
  28%, 100% { opacity: 0; transform: scale(2.1); }
}
@keyframes adv-sync-t1 {
  0%, 22% { opacity: 0; left: -14px; }
  25% { opacity: 1; }
  36% { opacity: 1; left: 100%; }
  39%, 100% { opacity: 0; left: 100%; }
}
@keyframes adv-sync-hub {
  0%, 33%, 55%, 100% { transform: scale(1); box-shadow: none; }
  43% { transform: scale(1.04); box-shadow: 0 0 0 4px var(--fr-docs-brand-soft, #fff0f5); }
}
@keyframes adv-sync-t2 {
  0%, 48% { opacity: 0; left: -14px; }
  51% { opacity: 1; }
  62% { opacity: 1; left: 100%; }
  65%, 100% { opacity: 0; left: 100%; }
}
@keyframes adv-st1-b {
  0%, 60%, 94%, 100% { border-color: var(--fr-docs-line, #e7eaf1); background: var(--fr-docs-surface, #ffffff); }
  65%, 88% { border-color: var(--fr-docs-success-border, #c7e6e0); background: var(--fr-docs-success-soft, #eaf7f3); }
}
@keyframes adv-st1-c {
  0%, 60%, 94%, 100% { opacity: 0; }
  65%, 88% { opacity: 1; }
}
@keyframes adv-st2-b {
  0%, 66%, 94%, 100% { border-color: var(--fr-docs-line, #e7eaf1); background: var(--fr-docs-surface, #ffffff); }
  71%, 88% { border-color: var(--fr-docs-success-border, #c7e6e0); background: var(--fr-docs-success-soft, #eaf7f3); }
}
@keyframes adv-st2-c {
  0%, 66%, 94%, 100% { opacity: 0; }
  71%, 88% { opacity: 1; }
}
@keyframes adv-st3-b {
  0%, 72%, 94%, 100% { border-color: var(--fr-docs-line, #e7eaf1); background: var(--fr-docs-surface, #ffffff); }
  77%, 88% { border-color: var(--fr-docs-success-border, #c7e6e0); background: var(--fr-docs-success-soft, #eaf7f3); }
}
@keyframes adv-st3-c {
  0%, 72%, 94%, 100% { opacity: 0; }
  77%, 88% { opacity: 1; }
}

@container (max-width: 560px) {
  .adv-sync-flow {
    grid-template-columns: 1fr;
    gap: 8px;
  }
  .adv-sync-track {
    width: 2px;
    height: 18px;
    justify-self: center;
  }
}

@media (prefers-reduced-motion: reduce) {
  .adv-sync-track i {
    display: none !important;
  }
}
</style>
