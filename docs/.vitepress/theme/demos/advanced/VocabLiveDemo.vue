<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-vocab">
      <div class="adv-vocab-stage">
        <div class="adv-vocab-row adv-vb-r1">
          <div class="adv-vocab-row-head">
            <span class="adv-vocab-kicker">{{ t('阅读收藏 · tech.example.org', 'Saved in article · tech.example.org') }}</span>
            <span class="adv-vb-star-btn">
              <svg class="adv-vb-star-svg" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 3.4l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.3 6.6 20.2l1-6.1-4.4-4.3 6.1-.9L12 3.4z" />
              </svg>
              <span class="adv-vb-star-label">{{ t('收藏', 'Save') }}</span>
              <span class="adv-ripple adv-vb-r" aria-hidden="true"></span>
              <span class="adv-ptr adv-vb-ptr" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
              </span>
            </span>
          </div>
          <p class="adv-vocab-line">
            Teams that share context build <mark class="adv-vb-mark adv-vb-m1">resilient</mark> systems.
          </p>
        </div>

        <div class="adv-vocab-conn adv-vb-c1" aria-hidden="true"><i></i></div>

        <div class="adv-vocab-card">
          <div class="adv-vocab-word">
            <strong>resilient</strong>
            <span>/rɪˈzɪliənt/</span>
          </div>
          <div class="adv-vocab-flip">
            <span class="adv-vb-meaning">{{ t('有韧性的 · 迅速恢复的 · adj.', 'Able to recover quickly · adj.') }}</span>
            <span class="adv-vb-srs">{{ t('间隔复习 · +3d', 'SRS · +3d') }}</span>
          </div>
        </div>

        <div class="adv-vocab-conn adv-vb-c2" aria-hidden="true"><i></i></div>

        <div class="adv-vocab-row adv-vb-r3">
          <div class="adv-vocab-row-head">
            <span class="adv-vocab-kicker">{{ t('新网页 · engineering.blog', 'New page · engineering.blog') }}</span>
            <span class="adv-vb-seen">{{ t('再次遇见', 'Seen again') }}</span>
          </div>
          <p class="adv-vocab-line">
            A <mark class="adv-vb-mark adv-vb-m2">resilient</mark> architecture recovers gracefully under load.
          </p>
        </div>
      </div>
    </div>

    <!-- 4. glossary-live：源句出现 → 两条术语规则带锁扣激活 → 译文按锁定术语精准译出 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   3. vocab-live
   ========================================================================== */
.adv-vocab-stage {
  padding: 15px 18px;
  display: flex;
  flex-direction: column;
  align-items: stretch;
}
.adv-vocab-row {
  padding: 10px 13px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-vocab-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
}
.adv-vocab-kicker {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-vb-star-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  border: 1px solid var(--fr-docs-line-strong, #d2d7e2);
  background: var(--fr-docs-surface, #ffffff);
  color: var(--fr-docs-muted, #5d6678);
  animation: adv-vb-star-btn 9s ease-in-out infinite;
}
.adv-vb-star-svg {
  width: 12px;
  height: 12px;
  fill: transparent;
  stroke: currentColor;
  stroke-width: 1.9;
  animation: adv-vb-star-fill 9s ease-in-out infinite;
}
.adv-vb-r {
  animation: adv-vb-r 9s ease-out infinite;
}
.adv-vb-ptr {
  left: 50%;
  top: 62%;
  animation: adv-vb-ptr 9s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}
.adv-vocab-line {
  font-size: 13px;
  color: var(--fr-docs-ink, #172033);
}
.adv-vb-mark {
  background: transparent;
  color: inherit;
  padding: 1px 4px;
  border-radius: 5px;
  font-weight: 600;
}
.adv-vb-m1 {
  animation: adv-vb-m1 9s ease-in-out infinite;
}
.adv-vb-m2 {
  animation: adv-vb-m2 9s ease-in-out infinite;
}
.adv-vocab-conn {
  position: relative;
  align-self: center;
  width: 2px;
  height: 22px;
  background: var(--fr-docs-line-strong, #d2d7e2);
  overflow: hidden;
}
.adv-vocab-conn i {
  position: absolute;
  left: -1px;
  top: -10px;
  width: 4px;
  height: 12px;
  border-radius: 999px;
  background: var(--fr-docs-brand, #ef4776);
  box-shadow: 0 0 8px rgba(239, 71, 118, 0.65);
  opacity: 0;
}
.adv-vb-c1 i {
  animation: adv-vb-p1 9s ease-in-out infinite;
}
.adv-vb-c2 i {
  animation: adv-vb-p2 9s ease-in-out infinite;
}
.adv-vocab-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: 0 6px 16px rgba(239, 71, 118, 0.08);
  animation: adv-vb-card 9s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-vocab-word {
  display: flex;
  align-items: baseline;
  gap: 7px;
}
.adv-vocab-word strong {
  font-size: 14.5px;
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-vocab-word span {
  font-size: 11.5px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-vocab-flip {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
  animation: adv-vb-flip 9s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-vb-meaning {
  font-size: 12px;
  font-weight: 600;
  color: var(--fr-docs-ink, #172033);
}
.adv-vb-srs {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--fr-docs-success-soft, #eaf7f3);
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
  color: var(--fr-docs-success, #147e5c);
}
.adv-vb-seen {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  color: var(--vp-c-brand-1, #d4235a);
  animation: adv-vb-seen 9s ease-in-out infinite;
}

@keyframes adv-vb-ptr {
  0%, 6% { opacity: 0; transform: translate(24px, 18px); }
  13%, 17% { opacity: 1; transform: translate(0, 0); }
  19% { opacity: 1; transform: translate(0, 2px) scale(0.9); }
  26%, 100% { opacity: 0; transform: translate(22px, 16px); }
}
@keyframes adv-vb-r {
  0%, 18% { opacity: 0; transform: scale(0.35); }
  20% { opacity: 0.9; transform: scale(0.85); }
  28%, 100% { opacity: 0; transform: scale(2.1); }
}
@keyframes adv-vb-star-btn {
  0%, 18%, 94%, 100% {
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    background: var(--fr-docs-surface, #ffffff);
    color: var(--fr-docs-muted, #5d6678);
  }
  22%, 88% {
    border-color: var(--fr-docs-warning-border, #f0dbb4);
    background: var(--fr-docs-warning-soft, #fff6e2);
    color: var(--fr-docs-warning, #8f5f16);
  }
}
@keyframes adv-vb-star-fill {
  0%, 18%, 94%, 100% { fill: transparent; }
  22%, 88% { fill: #eab308; stroke: #ca8a04; }
}
@keyframes adv-vb-m1 {
  0%, 18%, 94%, 100% { background: transparent; color: inherit; }
  22%, 88% { background: var(--fr-docs-warning-soft, #fff6e2); color: var(--fr-docs-warning, #8f5f16); }
}
@keyframes adv-vb-p1 {
  0%, 24% { opacity: 0; transform: translateY(0); }
  28% { opacity: 1; }
  37% { opacity: 1; transform: translateY(28px); }
  40%, 100% { opacity: 0; transform: translateY(32px); }
}
@keyframes adv-vb-card {
  0%, 34% { opacity: 0.45; transform: translateY(4px); border-color: var(--fr-docs-line, #e7eaf1); }
  42%, 88% { opacity: 1; transform: none; border-color: var(--fr-docs-brand-border, #f3cdd9); }
  94%, 100% { opacity: 0.45; transform: translateY(4px); }
}
@keyframes adv-vb-flip {
  0%, 38% { opacity: 0; transform: perspective(400px) rotateX(-75deg); }
  48%, 88% { opacity: 1; transform: perspective(400px) rotateX(0deg); }
  94%, 100% { opacity: 0; transform: perspective(400px) rotateX(-75deg); }
}
@keyframes adv-vb-p2 {
  0%, 56% { opacity: 0; transform: translateY(0); }
  60% { opacity: 1; }
  69% { opacity: 1; transform: translateY(28px); }
  72%, 100% { opacity: 0; transform: translateY(32px); }
}
@keyframes adv-vb-m2 {
  0%, 67%, 94%, 100% { background: transparent; color: inherit; box-shadow: none; }
  72%, 88% {
    background: var(--fr-docs-brand-soft, #fff0f5);
    color: var(--vp-c-brand-1, #d4235a);
    box-shadow: inset 0 -2px 0 var(--fr-docs-brand, #ef4776);
  }
}
@keyframes adv-vb-seen {
  0%, 68% { opacity: 0; transform: scale(0.88); }
  74%, 88% { opacity: 1; transform: scale(1); }
  94%, 100% { opacity: 0; transform: scale(0.88); }
}

:global(.dark) .adv-vocab-row {
  background: var(--fr-docs-surface-soft, #232833);
}

@media (prefers-reduced-motion: reduce) {
  .adv-vocab-conn i {
    display: none !important;
  }
  .adv-vocab-card,
  .adv-vocab-flip,
  .adv-vb-seen {
    opacity: 1 !important;
    transform: none !important;
  }
  .adv-vb-star-svg {
    fill: #eab308 !important;
    stroke: #ca8a04 !important;
  }
}
</style>
