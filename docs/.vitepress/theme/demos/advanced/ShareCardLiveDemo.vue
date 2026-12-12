<script setup lang="ts">
import { withBase } from 'vitepress'
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-share">
      <div class="adv-share-grid">
        <div class="adv-share-left">
          <small class="adv-share-kicker">{{ t('网页选中句段', 'Selected bilingual quote') }}</small>
          <p class="adv-share-src-orig">
            <span class="adv-share-mark">
              {{ t('Good typography is invisible until it breaks.', '好的排版悄然无声，直到被破坏时才引人察觉。') }}
            </span>
          </p>
          <p class="adv-share-src-tr">
            {{ t('好的排版悄然无声，直到被破坏时才引人察觉。', 'Good typography is invisible until it breaks.') }}
          </p>
          <span class="adv-share-btn">
            {{ t('生成双语卡片', 'Create share card') }}
            <span class="adv-ripple adv-share-r" aria-hidden="true"></span>
            <span class="adv-ptr adv-share-ptr" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
            </span>
          </span>
        </div>

        <div class="adv-share-right">
          <div class="adv-share-swatches" aria-hidden="true">
            <span class="adv-sw adv-sw-coral"></span>
            <span class="adv-sw adv-sw-sky"></span>
            <span class="adv-sw adv-sw-prism"></span>
            <small>coral · sky · prism</small>
          </div>
          <div class="adv-quote-card">
            <span class="adv-quote-title">{{ t('关于克制阅读的笔记', 'Notes on Calm Reading') }}</span>
            <p class="adv-quote-orig">
              {{ t('“Good typography is invisible until it breaks.”', '“好的排版悄然无声，直到被破坏时才引人察觉。”') }}
            </p>
            <p class="adv-quote-tr">
              {{ t('好的排版悄然无声，直到被破坏时才引人察觉。', 'Good typography is invisible until it breaks.') }}
            </p>
            <div class="adv-quote-foot">
              <span class="adv-quote-domain">typography.example.org</span>
              <span class="adv-quote-brand">
                <img :src="withBase('/brand-icon.webp')" width="14" height="14" alt="" />
                {{ t('流畅阅读', 'FluentRead') }}
              </span>
            </div>
          </div>
          <span class="adv-share-done">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5 7.5-8" /></svg>
            {{ t('PNG 已就绪 · 本机渲染', 'PNG ready · Rendered locally') }}
          </span>
        </div>
      </div>
    </div>

    <!-- 6. chrome-local-live：离线模式 0 KB 上传绿脉 → 浏览器内置语言包激活 → 本机逐段译出 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   5. share-card-live
   ========================================================================== */
.adv-share-grid {
  display: grid;
  grid-template-columns: 1fr 1.08fr;
  gap: 16px;
  padding: 16px;
  align-items: center;
}
.adv-share-kicker {
  display: block;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--fr-docs-muted, #5d6678);
  margin-bottom: 7px;
}
.adv-share-src-orig {
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--fr-docs-ink, #172033);
}
.adv-share-mark {
  background: var(--fr-docs-brand-soft, #fff0f5);
  border-radius: 4px;
  padding: 1px 3px;
}
.adv-share-src-tr {
  margin-top: 6px !important;
  font-size: 12.5px;
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-share-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  margin-top: 13px;
  padding: 6px 13px;
  border-radius: 8px;
  background: var(--fr-docs-brand-action, #eb3a70);
  color: #ffffff;
  font-size: 11.5px;
  font-weight: 600;
  box-shadow: 0 3px 10px rgba(235, 58, 112, 0.22);
  animation: adv-share-btn 8s ease-in-out infinite;
}
.adv-share-r {
  animation: adv-share-r 8s ease-out infinite;
}
.adv-share-ptr {
  left: 62%;
  top: 62%;
  animation: adv-share-ptr 8s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}
.adv-share-right {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.adv-share-swatches {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
  animation: adv-share-card 8s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-sw {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  border: 1.5px solid #ffffff;
  box-shadow: 0 0 0 1px rgba(23, 32, 51, 0.16);
}
.adv-sw-coral {
  background: linear-gradient(135deg, #f472b6, #fb7185);
}
.adv-sw-sky {
  background: linear-gradient(135deg, #60a5fa, #38bdf8);
}
.adv-sw-prism {
  background: linear-gradient(135deg, #a78bfa, #34d399);
}
.adv-quote-card {
  padding: 13px 14px;
  border-radius: 11px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: linear-gradient(145deg, var(--fr-docs-surface, #ffffff), var(--fr-docs-brand-soft, #fff0f5));
  box-shadow: 0 10px 24px rgba(22, 27, 38, 0.08);
  animation: adv-share-card 8s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-quote-title {
  display: block;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--vp-c-brand-1, #d4235a);
  margin-bottom: 5px;
}
.adv-quote-orig {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--fr-docs-ink, #172033);
}
.adv-quote-tr {
  margin-top: 5px !important;
  font-size: 11.5px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-quote-foot {
  margin-top: 9px;
  padding-top: 7px;
  border-top: 1px solid var(--fr-docs-line, #e7eaf1);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-quote-brand {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  color: var(--fr-docs-ink, #172033);
}
.adv-share-done {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  background: var(--fr-docs-success-soft, #eaf7f3);
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
  color: var(--fr-docs-success, #147e5c);
  animation: adv-share-done 8s ease-in-out infinite;
}
.adv-share-done svg {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.3;
  stroke-linecap: round;
  stroke-linejoin: round;
}

@keyframes adv-share-ptr {
  0%, 7% { opacity: 0; transform: translate(28px, 20px); }
  15%, 19% { opacity: 1; transform: translate(0, 0); }
  21% { opacity: 1; transform: translate(0, 2px) scale(0.9); }
  28%, 100% { opacity: 0; transform: translate(22px, 16px); }
}
@keyframes adv-share-btn {
  0%, 19%, 25%, 100% { transform: scale(1); }
  21% { transform: scale(0.94); }
}
@keyframes adv-share-r {
  0%, 20% { opacity: 0; transform: scale(0.35); }
  22% { opacity: 0.9; transform: scale(0.8); }
  30%, 100% { opacity: 0; transform: scale(2.2); }
}
@keyframes adv-share-card {
  0%, 23% { opacity: 0; transform: translateY(14px) scale(0.92); }
  36%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(8px) scale(0.96); }
}
@keyframes adv-share-done {
  0%, 38% { opacity: 0; transform: translateY(5px); }
  46%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; }
}

:global(.dark) .adv-quote-card {
  background: linear-gradient(145deg, #1c2028, rgba(244, 101, 144, 0.14));
}

@container (max-width: 560px) {
  .adv-share-grid {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .adv-share-swatches,
  .adv-quote-card,
  .adv-share-done {
    opacity: 1 !important;
    transform: none !important;
  }
}
</style>
