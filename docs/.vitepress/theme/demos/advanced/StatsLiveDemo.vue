<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-stats">
      <div class="adv-stats-top">
        <div class="adv-stats-tabs">
          <span class="adv-st-tab adv-st-tab1">
            {{ t('翻译概览', 'Translation overview') }}
            <span class="adv-ripple adv-st-r1" aria-hidden="true"></span>
          </span>
          <span class="adv-st-tab adv-st-tab2">
            {{ t('模型用量', 'Model usage') }}
            <span class="adv-ripple adv-st-r2" aria-hidden="true"></span>
          </span>
          <span class="adv-ptr adv-st-ptr" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
          </span>
        </div>
        <small class="adv-stats-local">{{ t('仅保存在本机', 'Stored locally') }}</small>
      </div>

      <div class="adv-stats-body">
        <!-- Tab 1：翻译概览 -->
        <div class="adv-stats-panel adv-sp-overview">
          <div class="adv-stats-kpis">
            <div class="adv-kpi">
              <small>{{ t('今日译段', 'Paragraphs') }}</small>
              <strong class="adv-kpi-brand">1,284</strong>
            </div>
            <div class="adv-kpi">
              <small>{{ t('缓存命中', 'Cache hit') }}</small>
              <strong class="adv-kpi-ok">68%</strong>
            </div>
            <div class="adv-kpi">
              <small>{{ t('平均耗时', 'Avg latency') }}</small>
              <strong>210ms</strong>
            </div>
          </div>

          <div class="adv-stats-bars" aria-hidden="true">
            <div class="adv-stat-bar-col"><span class="adv-stat-bar adv-b1" style="--h: 26px"></span><em>Mon</em></div>
            <div class="adv-stat-bar-col"><span class="adv-stat-bar adv-b2" style="--h: 38px"></span><em>Tue</em></div>
            <div class="adv-stat-bar-col"><span class="adv-stat-bar adv-b3" style="--h: 32px"></span><em>Wed</em></div>
            <div class="adv-stat-bar-col"><span class="adv-stat-bar adv-b4" style="--h: 48px"></span><em>Thu</em></div>
            <div class="adv-stat-bar-col"><span class="adv-stat-bar adv-b5 adv-stat-bar-accent" style="--h: 60px"></span><em>Fri</em></div>
            <div class="adv-stat-bar-col"><span class="adv-stat-bar adv-b6" style="--h: 40px"></span><em>Sat</em></div>
            <div class="adv-stat-bar-col"><span class="adv-stat-bar adv-b7" style="--h: 52px"></span><em>Sun</em></div>
          </div>
        </div>

        <!-- Tab 2：模型用量 -->
        <div class="adv-stats-panel adv-sp-models">
          <div class="adv-model-summary">
            <span>{{ t('近 7 日模型 Token 消耗', '7-day AI model token usage') }}</span>
            <strong>61.0k tokens</strong>
          </div>
          <div class="adv-model-list">
            <div class="adv-model-row">
              <div class="adv-model-meta">
                <strong>DeepSeek</strong>
                <span>42.8k tokens · 70%</span>
              </div>
              <div class="adv-model-track"><i class="adv-mt-1"></i></div>
            </div>
            <div class="adv-model-row">
              <div class="adv-model-meta">
                <strong>Claude</strong>
                <span>18.2k tokens · 30%</span>
              </div>
              <div class="adv-model-track"><i class="adv-mt-2"></i></div>
            </div>
          </div>
          <p class="adv-model-foot">
            {{ t('区分输入与输出 Token 统计，仅保存在浏览器本地。', 'Tracks input & output tokens per model, stored locally in your browser.') }}
          </p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ==========================================================================
   12. stats-live (v0.0.44 2-Tab 翻译概览 ↔ 模型用量)
   ========================================================================== */
.adv-stats-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 15px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-stats-tabs {
  position: relative;
  display: inline-flex;
  gap: 6px;
}
.adv-st-tab {
  position: relative;
  padding: 4px 11px;
  border-radius: 7px;
  font-size: 11.5px;
  font-weight: 700;
  border: 1px solid transparent;
}
.adv-st-tab1 {
  animation: adv-st-tab1 9.4s ease-in-out infinite;
}
.adv-st-tab2 {
  animation: adv-st-tab2 9.4s ease-in-out infinite;
}
.adv-st-r1 {
  animation: adv-st-r1 9.4s ease-out infinite;
}
.adv-st-r2 {
  animation: adv-st-r2 9.4s ease-out infinite;
}
.adv-st-ptr {
  left: 26%;
  top: 15px;
  animation: adv-st-ptr 9.4s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}
.adv-stats-local {
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-stats-body {
  display: grid;
  padding: 14px 16px;
}
.adv-stats-panel {
  grid-area: 1 / 1;
}
.adv-sp-overview {
  animation: adv-sp-ov 9.4s ease-in-out infinite;
}
.adv-sp-models {
  opacity: 0;
  animation: adv-sp-mod 9.4s ease-in-out infinite;
}
.adv-stats-kpis {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 13px;
}
.adv-kpi {
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-kpi small {
  display: block;
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-kpi strong {
  font-size: 17px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  color: var(--fr-docs-ink, #172033);
}
.adv-kpi-brand {
  color: var(--vp-c-brand-1, #d4235a) !important;
}
.adv-kpi-ok {
  color: var(--fr-docs-success, #147e5c) !important;
}
.adv-stats-bars {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  align-items: end;
  gap: 8px;
  height: 86px;
  padding: 6px 4px 0;
}
.adv-stat-bar-col {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: center;
  gap: 5px;
}
.adv-stat-bar {
  width: 100%;
  max-width: 28px;
  height: var(--h, 36px);
  border-radius: 5px 5px 2px 2px;
  background: var(--fr-docs-line-strong, #d2d7e2);
  transform-origin: bottom center;
  animation: adv-bar-grow 9.4s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}
.adv-stat-bar-accent {
  background: var(--fr-docs-brand, #ef4776);
}
.adv-stat-bar-col em {
  font-style: normal;
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
}

.adv-model-summary {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
  font-size: 12px;
}
.adv-model-summary strong {
  font-size: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-model-list {
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.adv-model-meta {
  display: flex;
  justify-content: space-between;
  font-size: 11.5px;
  margin-bottom: 5px;
}
.adv-model-meta span {
  font-variant-numeric: tabular-nums;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-model-track {
  height: 8px;
  border-radius: 999px;
  background: var(--fr-docs-surface-soft, #eff1f6);
  overflow: hidden;
}
.adv-model-track i {
  display: block;
  height: 100%;
  border-radius: inherit;
  transform-origin: left center;
}
.adv-mt-1 {
  width: 70%;
  background: var(--fr-docs-brand, #ef4776);
  animation: adv-mt-1 9.4s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}
.adv-mt-2 {
  width: 30%;
  background: var(--fr-docs-info, #2563a6);
  animation: adv-mt-2 9.4s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}
.adv-model-foot {
  margin-top: 12px !important;
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}

@keyframes adv-st-ptr {
  0%, 4% { opacity: 0; left: 16%; transform: translateY(16px); }
  9%, 12% { opacity: 1; left: 26%; transform: translateY(0); }
  14% { opacity: 1; left: 26%; transform: translateY(2px) scale(0.9); }
  22%, 42% { opacity: 0.7; left: 38%; transform: translateY(14px); }
  49%, 52% { opacity: 1; left: 78%; transform: translateY(0); }
  54% { opacity: 1; left: 78%; transform: translateY(2px) scale(0.9); }
  62%, 100% { opacity: 0; left: 86%; transform: translateY(16px); }
}
@keyframes adv-st-r1 {
  0%, 13% { opacity: 0; transform: scale(0.35); }
  15% { opacity: 0.9; transform: scale(0.8); }
  22%, 100% { opacity: 0; transform: scale(2); }
}
@keyframes adv-st-r2 {
  0%, 53% { opacity: 0; transform: scale(0.35); }
  55% { opacity: 0.9; transform: scale(0.8); }
  62%, 100% { opacity: 0; transform: scale(2); }
}
@keyframes adv-st-tab1 {
  0%, 53%, 93%, 100% {
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    color: var(--vp-c-brand-1, #d4235a);
  }
  56%, 89% {
    background: transparent;
    border-color: transparent;
    color: var(--fr-docs-muted, #5d6678);
  }
}
@keyframes adv-st-tab2 {
  0%, 53%, 93%, 100% {
    background: transparent;
    border-color: transparent;
    color: var(--fr-docs-muted, #5d6678);
  }
  56%, 89% {
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    color: var(--vp-c-brand-1, #d4235a);
  }
}
@keyframes adv-sp-ov {
  0%, 52%, 93%, 100% { opacity: 1; transform: none; }
  57%, 88% { opacity: 0; transform: translateY(-6px); }
}
@keyframes adv-sp-mod {
  0%, 53%, 93%, 100% { opacity: 0; transform: translateY(8px); }
  58%, 88% { opacity: 1; transform: none; }
}
@keyframes adv-bar-grow {
  0% { transform: scaleY(0.22); }
  16%, 53% { transform: scaleY(1); }
  60%, 91% { transform: scaleY(0.22); }
  100% { transform: scaleY(0.22); }
}
@keyframes adv-mt-1 {
  0%, 56% { transform: scaleX(0); }
  68%, 88% { transform: scaleX(1); }
  94%, 100% { transform: scaleX(0); }
}
@keyframes adv-mt-2 {
  0%, 60% { transform: scaleX(0); }
  72%, 88% { transform: scaleX(1); }
  94%, 100% { transform: scaleX(0); }
}

@container (max-width: 560px) {
  .adv-stats-kpis {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .adv-sp-models {
    opacity: 0 !important;
  }
  .adv-st-chk,
  .adv-sp-overview {
    opacity: 1 !important;
    transform: none !important;
  }
  .adv-stat-bar {
    transform: scale(1) !important;
  }
  .adv-st-tab1 {
    background: var(--fr-docs-brand-soft, #fff0f5) !important;
    border-color: var(--fr-docs-brand-border, #f3cdd9) !important;
    color: var(--vp-c-brand-1, #d4235a) !important;
  }
}
</style>
