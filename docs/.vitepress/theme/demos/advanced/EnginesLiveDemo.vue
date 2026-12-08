<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-eng">
      <div class="adv-eng-head">
        <strong>{{ t('按功能分流路由', 'Per-feature service routing') }}</strong>
        <span class="adv-eng-status">
          <i class="adv-eng-dot" aria-hidden="true"></i>
          <span class="adv-eng-st-a">{{ t('智能分流运行中', 'Routing active') }}</span>
          <span class="adv-eng-st-b">{{ t('线路限流 → 自动切备用线路', 'Rate-limited → Fallback ready') }}</span>
        </span>
      </div>

      <div class="adv-eng-list">
        <div class="adv-eng-row adv-er-1">
          <span class="adv-eng-task">{{ t('网页默认服务', 'Default webpage') }}</span>
          <span class="adv-eng-wire" aria-hidden="true"><i class="adv-eng-pkt adv-pkt-1"></i></span>
          <span class="adv-eng-dest">
            <span class="adv-eng-provider adv-ep-1">{{ t('免费翻译服务组合', 'Free translation combo') }}</span>
            <span class="adv-eng-fb-tag">{{ t('自动切备用线路 ✓', 'Fallback ready ✓') }}</span>
          </span>
        </div>

        <div class="adv-eng-row adv-er-2">
          <span class="adv-eng-task">{{ t('划词 AI 讲解', 'Selection AI') }}</span>
          <span class="adv-eng-wire" aria-hidden="true"><i class="adv-eng-pkt adv-pkt-2"></i></span>
          <span class="adv-eng-dest">
            <span class="adv-eng-provider">DeepSeek</span>
          </span>
        </div>

        <div class="adv-eng-row adv-er-3">
          <span class="adv-eng-task">{{ t('文档翻译', 'Documents') }}</span>
          <span class="adv-eng-wire" aria-hidden="true"><i class="adv-eng-pkt adv-pkt-3"></i></span>
          <span class="adv-eng-dest">
            <span class="adv-eng-provider">{{ t('本地 Ollama / Claude', 'Local Ollama / Claude') }}</span>
          </span>
        </div>
      </div>
    </div>

    <!-- 9. privacy-live：3 区定向隐私边界（本机浏览器 → 发往云端 → 本机还原）与真实 __FRP_a9x_0__ 占位符 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   8. engines-live
   ========================================================================== */
.adv-eng-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  font-size: 12px;
}
.adv-eng-status {
  display: inline-grid;
  align-items: center;
  padding: 2px 10px 2px 22px;
  position: relative;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
  background: var(--fr-docs-success-soft, #eaf7f3);
  color: var(--fr-docs-success, #147e5c);
  animation: adv-eng-st-box 8.6s ease-in-out infinite;
}
.adv-eng-dot {
  position: absolute;
  left: 9px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}
.adv-eng-st-a,
.adv-eng-st-b {
  grid-area: 1 / 1;
  white-space: nowrap;
}
.adv-eng-st-a {
  animation: adv-eng-sta 8.6s ease-in-out infinite;
}
.adv-eng-st-b {
  opacity: 0;
  animation: adv-eng-stb 8.6s ease-in-out infinite;
}
.adv-eng-list {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.adv-eng-row {
  display: grid;
  grid-template-columns: 118px minmax(48px, 1fr) minmax(150px, 1.25fr);
  align-items: center;
  gap: 10px;
}
.adv-eng-task {
  font-size: 11.5px;
  font-weight: 600;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  text-align: center;
  white-space: nowrap;
}
.adv-eng-wire {
  position: relative;
  height: 2px;
  background: var(--fr-docs-line-strong, #d2d7e2);
  border-radius: 999px;
  overflow: hidden;
}
.adv-eng-pkt {
  position: absolute;
  top: -2px;
  left: -26px;
  width: 26px;
  height: 6px;
  border-radius: 999px;
  background: linear-gradient(90deg, transparent, var(--fr-docs-brand, #ef4776));
}
.adv-pkt-1 {
  animation: adv-pkt-1 2.4s linear infinite;
}
.adv-pkt-2 {
  background: linear-gradient(90deg, transparent, var(--fr-docs-info, #2563a6));
  animation: adv-pkt-flow 2.8s linear 0.6s infinite;
}
.adv-pkt-3 {
  background: linear-gradient(90deg, transparent, var(--fr-docs-success, #147e5c));
  animation: adv-pkt-flow 3.1s linear 1.1s infinite;
}
.adv-eng-dest {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.adv-eng-provider {
  font-size: 11.5px;
  font-weight: 700;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  color: var(--fr-docs-ink, #172033);
}
.adv-ep-1 {
  animation: adv-ep1 8.6s ease-in-out infinite;
}
.adv-eng-fb-tag {
  font-size: 10px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--fr-docs-warning-soft, #fff6e2);
  border: 1px solid var(--fr-docs-warning-border, #f0dbb4);
  color: var(--fr-docs-warning, #8f5f16);
  animation: adv-eng-fb 8.6s ease-in-out infinite;
}

@keyframes adv-pkt-flow {
  0% { left: -28px; opacity: 0; }
  12% { opacity: 1; }
  88% { opacity: 1; }
  100% { left: 100%; opacity: 0; }
}
@keyframes adv-pkt-1 {
  0% { left: -28px; opacity: 0; }
  12% { opacity: 1; }
  88% { opacity: 1; }
  100% { left: 100%; opacity: 0; }
}
@keyframes adv-eng-st-box {
  0%, 34%, 76%, 100% {
    background: var(--fr-docs-success-soft, #eaf7f3);
    border-color: var(--fr-docs-success-border, #c7e6e0);
    color: var(--fr-docs-success, #147e5c);
  }
  40%, 70% {
    background: var(--fr-docs-warning-soft, #fff6e2);
    border-color: var(--fr-docs-warning-border, #f0dbb4);
    color: var(--fr-docs-warning, #8f5f16);
  }
}
@keyframes adv-eng-sta {
  0%, 35%, 75%, 100% { opacity: 1; }
  40%, 70% { opacity: 0; }
}
@keyframes adv-eng-stb {
  0%, 35%, 75%, 100% { opacity: 0; }
  40%, 70% { opacity: 1; }
}
@keyframes adv-ep1 {
  0%, 35%, 75%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  40%, 70% { border-color: var(--fr-docs-warning-border, #f0dbb4); }
}
@keyframes adv-eng-fb {
  0%, 36% { opacity: 0; transform: translateX(-4px); }
  43%, 72% { opacity: 1; transform: none; }
  78%, 100% { opacity: 0; transform: translateX(4px); }
}

@container (max-width: 560px) {
  .adv-eng-row {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  .adv-eng-wire {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .adv-eng-pkt {
    display: none !important;
  }
  .adv-eng-st-b {
    opacity: 0 !important;
  }
  .adv-eng-fb-tag {
    opacity: 1 !important;
    transform: none !important;
  }
}
</style>
