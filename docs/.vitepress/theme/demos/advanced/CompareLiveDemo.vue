<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <div class="adv-frame adv-cmp">
      <div class="adv-cmp-top">
        <div class="adv-cmp-input-wrap">
          <span class="adv-cmp-lang">{{ t('原文 · EN → ZH', 'Source · ZH → EN') }}</span>
          <p class="adv-cmp-src">
            {{
              t(
                'Good interfaces disappear so you can stay immersed in the work.',
                '好的界面会隐去存在感，让你专注投入手头的工作。'
              )
            }}
          </p>
        </div>
        <span class="adv-cmp-btn">
          {{ t('翻译', 'Translate') }}
          <span class="adv-ripple adv-cmp-r" aria-hidden="true"></span>
          <span class="adv-ptr adv-cmp-ptr" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
          </span>
        </span>
      </div>

      <div class="adv-cmp-cols">
        <div class="adv-cmp-col adv-cmp-c1">
          <div class="adv-cmp-head">
            <strong>{{ t('免费翻译服务组合', 'Free translation combo') }}</strong>
            <span class="adv-cmp-ms adv-cmp-ms1">180ms ✓</span>
          </div>
          <div class="adv-cmp-bar" aria-hidden="true"><i></i></div>
          <p class="adv-cmp-out adv-cmp-o1">
            {{
              t(
                '好的界面会隐去存在感，让你专注投入手头工作。',
                'Good interfaces fade away so you can stay focused on the work.'
              )
            }}
          </p>
        </div>

        <div class="adv-cmp-col adv-cmp-c2">
          <div class="adv-cmp-head">
            <strong>DeepL</strong>
            <span class="adv-cmp-ms adv-cmp-ms2">240ms ✓</span>
          </div>
          <div class="adv-cmp-bar" aria-hidden="true"><i></i></div>
          <p class="adv-cmp-out adv-cmp-o2">
            {{
              t(
                '优秀的界面悄然退场，助你沉浸于工作本身。',
                'Great interfaces recede quietly, keeping you immersed in the work.'
              )
            }}
          </p>
        </div>

        <div class="adv-cmp-col adv-cmp-c3">
          <div class="adv-cmp-head">
            <strong>DeepSeek</strong>
            <span class="adv-cmp-ms adv-cmp-ms3">320ms ✓</span>
          </div>
          <div class="adv-cmp-bar" aria-hidden="true"><i></i></div>
          <p class="adv-cmp-out adv-cmp-o3">
            {{
              t(
                '克制的界面懂得退居幕后，让你全心沉浸于创作。',
                'Restrained interfaces step aside so you stay absorbed in your craft.'
              )
            }}
          </p>
        </div>
      </div>
    </div>

    <!-- 3. vocab-live：点击收藏星标 → 脉冲沿连线下行 → 闪卡翻转释义与 +3d → 脉冲下行 → 新网页自动高亮「再次遇见」 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   2. compare-live
   ========================================================================== */
.adv-cmp-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-cmp-input-wrap {
  min-width: 0;
  flex: 1;
}
.adv-cmp-lang {
  display: inline-block;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--fr-docs-muted, #5d6678);
  margin-bottom: 3px;
}
.adv-cmp-src {
  font-size: 13px;
  font-weight: 600;
  color: var(--fr-docs-ink, #172033);
}
.adv-cmp-btn {
  position: relative;
  flex-shrink: 0;
  padding: 6px 14px;
  border-radius: 8px;
  background: var(--fr-docs-brand-action, #eb3a70);
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 3px 10px rgba(235, 58, 112, 0.24);
  animation: adv-cmp-btn 7.6s ease-in-out infinite;
}
.adv-cmp-r {
  animation: adv-cmp-r 7.6s ease-out infinite;
}
.adv-cmp-ptr {
  left: 56%;
  top: 56%;
  animation: adv-cmp-ptr 7.6s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}
.adv-cmp-cols {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  padding: 14px 16px;
}
.adv-cmp-col {
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  min-height: 114px;
}
.adv-cmp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 8px;
}
.adv-cmp-head strong {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.adv-cmp-ms {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--fr-docs-success-soft, #eaf7f3);
  color: var(--fr-docs-success, #147e5c);
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
}
.adv-cmp-ms1 {
  animation: adv-cmp-m1 7.6s ease-in-out infinite;
}
.adv-cmp-ms2 {
  background: var(--fr-docs-info-soft, #edf4ff);
  color: var(--fr-docs-info, #2563a6);
  border-color: var(--fr-docs-info-border, #cfe0f5);
  animation: adv-cmp-m2 7.6s ease-in-out infinite;
}
.adv-cmp-ms3 {
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
  border-color: var(--fr-docs-brand-border, #f3cdd9);
  animation: adv-cmp-m3 7.6s ease-in-out infinite;
}
.adv-cmp-bar {
  height: 4px;
  border-radius: 999px;
  background: var(--fr-docs-surface-soft, #eff1f6);
  overflow: hidden;
  margin-bottom: 9px;
}
.adv-cmp-bar i {
  display: block;
  height: 100%;
  width: 100%;
  transform-origin: left center;
  border-radius: inherit;
}
.adv-cmp-c1 .adv-cmp-bar i {
  background: var(--fr-docs-success, #147e5c);
  animation: adv-cmp-b1 7.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}
.adv-cmp-c2 .adv-cmp-bar i {
  background: var(--fr-docs-info, #2563a6);
  animation: adv-cmp-b2 7.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}
.adv-cmp-c3 .adv-cmp-bar i {
  background: var(--fr-docs-brand, #ef4776);
  animation: adv-cmp-b3 7.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}
.adv-cmp-out {
  font-size: 12px;
  line-height: 1.58;
  color: var(--fr-docs-ink, #172033);
}
.adv-cmp-o1 {
  animation: adv-cmp-m1 7.6s ease-in-out infinite;
}
.adv-cmp-o2 {
  animation: adv-cmp-m2 7.6s ease-in-out infinite;
}
.adv-cmp-o3 {
  animation: adv-cmp-m3 7.6s ease-in-out infinite;
}

@keyframes adv-cmp-ptr {
  0%, 6% { opacity: 0; transform: translate(26px, 24px); }
  13%, 16% { opacity: 1; transform: translate(0, 0); }
  18% { opacity: 1; transform: translate(0, 2px) scale(0.9); }
  25%, 100% { opacity: 0; transform: translate(20px, 18px); }
}
@keyframes adv-cmp-btn {
  0%, 16%, 22%, 100% { transform: scale(1); }
  18% { transform: scale(0.94); }
}
@keyframes adv-cmp-r {
  0%, 17% { opacity: 0; transform: scale(0.35); }
  19% { opacity: 0.9; transform: scale(0.8); }
  27%, 100% { opacity: 0; transform: scale(2.2); }
}
@keyframes adv-cmp-b1 {
  0%, 19% { transform: scaleX(0); }
  31%, 88% { transform: scaleX(1); }
  94%, 100% { transform: scaleX(0); }
}
@keyframes adv-cmp-b2 {
  0%, 19% { transform: scaleX(0); }
  40%, 88% { transform: scaleX(1); }
  94%, 100% { transform: scaleX(0); }
}
@keyframes adv-cmp-b3 {
  0%, 19% { transform: scaleX(0); }
  50%, 88% { transform: scaleX(1); }
  94%, 100% { transform: scaleX(0); }
}
@keyframes adv-cmp-m1 {
  0%, 28% { opacity: 0; transform: translateY(5px); }
  34%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; }
}
@keyframes adv-cmp-m2 {
  0%, 37% { opacity: 0; transform: translateY(5px); }
  43%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; }
}
@keyframes adv-cmp-m3 {
  0%, 47% { opacity: 0; transform: translateY(5px); }
  53%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; }
}

@container (max-width: 560px) {
  .adv-cmp-top {
    flex-direction: column;
    align-items: flex-start;
  }
  .adv-cmp-cols {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .adv-cmp-ms,
  .adv-cmp-out {
    opacity: 1 !important;
    transform: none !important;
  }
  .adv-cmp-bar i {
    transform: scale(1) !important;
  }
}
</style>
