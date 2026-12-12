<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-gl">
      <div class="adv-gl-top">
        <div class="adv-gl-head">
          <span class="adv-gl-label">{{ t('术语库规则', 'Glossary rules') }}</span>
          <span class="adv-gl-status">{{ t('2 条规则已锁定', '2 rules locked') }}</span>
        </div>
        <div class="adv-gl-chips">
          <span class="adv-gl-chip adv-gl-c1">
            <svg class="adv-lock-ico" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="5" y="11" width="14" height="9" rx="2" />
              <path d="M8 11V8a4 4 0 0 1 8 0v3" />
            </svg>
            <code>Transformer</code>
            <span class="adv-gl-arr" aria-hidden="true">→</span>
            <strong>{{ t('保持原文', 'Keep original') }}</strong>
          </span>
          <span class="adv-gl-chip adv-gl-c2">
            <svg class="adv-lock-ico" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="5" y="11" width="14" height="9" rx="2" />
              <path d="M8 11V8a4 4 0 0 1 8 0v3" />
            </svg>
            <code>{{ t('Attention', '注意力机制') }}</code>
            <span class="adv-gl-arr" aria-hidden="true">→</span>
            <strong>{{ t('注意力机制', 'Attention') }}</strong>
          </span>
        </div>
      </div>

      <div class="adv-gl-body">
        <p class="adv-orig adv-gl-src">
          <template v-if="!en">
            The <span class="adv-gl-src-hit adv-gl-sh1">Transformer</span> architecture relies entirely on
            <span class="adv-gl-src-hit adv-gl-sh2">Attention</span> to model long-range dependencies.
          </template>
          <template v-else>
            <span class="adv-gl-src-hit adv-gl-sh1">Transformer</span> 中的
            <span class="adv-gl-src-hit adv-gl-sh2">注意力机制</span>能够直接建模长距离上下文依赖。
          </template>
        </p>
        <p class="adv-tr adv-gl-tr">
          <template v-if="!en">
            <mark class="adv-gl-term adv-gl-t1">Transformer</mark> 架构完全依赖
            <mark class="adv-gl-term adv-gl-t2">注意力机制</mark> 来建模长距离依赖关系。
          </template>
          <template v-else>
            The <mark class="adv-gl-term adv-gl-t1">Transformer</mark> architecture relies on
            <mark class="adv-gl-term adv-gl-t2">Attention</mark> to model long-range context directly.
          </template>
        </p>
      </div>
    </div>

    <!-- 5. share-card-live：点击「生成双语卡片」→ 涟漪 → 摘录卡 0→1 渲染并带 coral/sky/prism 主题色点 → PNG 已就绪 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   4. glossary-live
   ========================================================================== */
.adv-gl-top {
  padding: 13px 16px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-gl-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 9px;
}
.adv-gl-label {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
}
.adv-gl-status {
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--fr-docs-success-soft, #eaf7f3);
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
  color: var(--fr-docs-success, #147e5c);
  animation: adv-gl-st 8.2s ease-in-out infinite;
}
.adv-gl-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.adv-gl-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  font-size: 11.5px;
}
.adv-gl-chip code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  color: var(--fr-docs-ink, #172033);
  background: transparent;
  padding: 0;
}
.adv-gl-arr {
  color: var(--fr-docs-muted, #5d6678);
}
.adv-gl-chip strong {
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-lock-ico {
  width: 13px;
  height: 13px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.9;
  stroke-linecap: round;
  stroke-linejoin: round;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-gl-c1 {
  animation: adv-gl-c1 8.2s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-gl-c2 {
  animation: adv-gl-c2 8.2s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-gl-c1 .adv-lock-ico {
  animation: adv-gl-l1 8.2s ease-in-out infinite;
}
.adv-gl-c2 .adv-lock-ico {
  animation: adv-gl-l2 8.2s ease-in-out infinite;
}
.adv-gl-body {
  padding: 16px;
}
.adv-gl-src-hit {
  border-bottom: 1.5px dashed transparent;
  padding-bottom: 1px;
}
.adv-gl-sh1 {
  animation: adv-gl-sh1 8.2s ease-in-out infinite;
}
.adv-gl-sh2 {
  animation: adv-gl-sh2 8.2s ease-in-out infinite;
}
.adv-gl-tr {
  margin-top: 11px;
  animation: adv-gl-tr 8.2s ease-in-out infinite;
}
.adv-gl-term {
  display: inline-block;
  padding: 0 5px;
  border-radius: 5px;
  font-weight: 700;
}
.adv-gl-t1 {
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  animation: adv-gl-t1 8.2s ease-in-out infinite;
}
.adv-gl-t2 {
  background: var(--fr-docs-success-soft, #eaf7f3);
  color: var(--fr-docs-success, #147e5c);
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
  animation: adv-gl-t2 8.2s ease-in-out infinite;
}

@keyframes adv-gl-c1 {
  0%, 16%, 92%, 100% {
    border-color: var(--fr-docs-line, #e7eaf1);
    transform: scale(1);
    box-shadow: none;
  }
  21% {
    transform: scale(1.04);
    border-color: var(--fr-docs-brand, #ef4776);
    box-shadow: 0 0 0 3px var(--fr-docs-brand-soft, #fff0f5);
  }
  27%, 88% {
    transform: scale(1);
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    background: var(--fr-docs-brand-soft, #fff0f5);
    box-shadow: none;
  }
}
@keyframes adv-gl-c2 {
  0%, 26%, 92%, 100% {
    border-color: var(--fr-docs-line, #e7eaf1);
    transform: scale(1);
    box-shadow: none;
  }
  31% {
    transform: scale(1.04);
    border-color: var(--fr-docs-success, #147e5c);
    box-shadow: 0 0 0 3px var(--fr-docs-success-soft, #eaf7f3);
  }
  37%, 88% {
    transform: scale(1);
    border-color: var(--fr-docs-success-border, #c7e6e0);
    background: var(--fr-docs-success-soft, #eaf7f3);
    box-shadow: none;
  }
}
@keyframes adv-gl-l1 {
  0%, 16%, 92%, 100% { color: var(--fr-docs-muted, #5d6678); }
  21%, 88% { color: var(--vp-c-brand-1, #d4235a); }
}
@keyframes adv-gl-l2 {
  0%, 26%, 92%, 100% { color: var(--fr-docs-muted, #5d6678); }
  31%, 88% { color: var(--fr-docs-success, #147e5c); }
}
@keyframes adv-gl-st {
  0%, 30% { opacity: 0; transform: translateY(-3px); }
  36%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; }
}
@keyframes adv-gl-sh1 {
  0%, 16%, 92%, 100% { border-color: transparent; }
  20%, 88% { border-color: var(--fr-docs-brand, #ef4776); }
}
@keyframes adv-gl-sh2 {
  0%, 26%, 92%, 100% { border-color: transparent; }
  30%, 88% { border-color: var(--fr-docs-success, #147e5c); }
}
@keyframes adv-gl-tr {
  0%, 39% { opacity: 0; transform: translateY(7px); }
  48%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}
@keyframes adv-gl-t1 {
  0%, 44% { transform: scale(0.95); }
  50% { transform: scale(1.06); }
  55%, 100% { transform: scale(1); }
}
@keyframes adv-gl-t2 {
  0%, 48% { transform: scale(0.95); }
  54% { transform: scale(1.06); }
  59%, 100% { transform: scale(1); }
}

@media (prefers-reduced-motion: reduce) {
  .adv-gl-status,
  .adv-gl-tr {
    opacity: 1 !important;
    transform: none !important;
  }
}
</style>
