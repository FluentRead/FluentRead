<script setup lang="ts">
import './advanced-shared.css'

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <!-- 1. document-live：点击「开始翻译」→ 右栏译出并保留 E = mc² → 点击「双语对照 → 译文」真正切换为单栏译文排版 -->
    <div class="adv-frame adv-doc">
      <div class="adv-bar adv-doc-bar">
        <span class="adv-dots" aria-hidden="true"><i></i><i></i><i></i></span>
        <span class="adv-url">relativity-notes.pdf · p. 4 / 18</span>
        <div class="adv-doc-controls">
          <span class="adv-doc-cta">
            <span class="adv-doc-cta-idle">{{ t('开始翻译', 'Translate') }}</span>
            <span class="adv-doc-cta-done">{{ t('已翻译', 'Translated') }}</span>
            <span class="adv-ripple adv-doc-r1" aria-hidden="true"></span>
          </span>
          <span class="adv-doc-mode">
            <span class="adv-doc-mode-thumb" aria-hidden="true"></span>
            <span class="adv-doc-m-bi">{{ t('双语对照', 'Bilingual') }}</span>
            <span class="adv-doc-m-tr">
              {{ t('译文', 'Translation') }}
              <span class="adv-ripple adv-doc-r2" aria-hidden="true"></span>
            </span>
          </span>
          <span class="adv-ptr adv-doc-ptr" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
          </span>
        </div>
      </div>

      <div class="adv-doc-stage-wrap ld-lock">
        <!-- Invisible 50/50 split sizer locks document frame height to 0px shift -->
        <div class="ld-sizer adv-doc-stage adv-doc-sizer" aria-hidden="true">
          <div class="adv-doc-pane adv-doc-orig adv-doc-orig-static">
            <div class="adv-doc-orig-inner">
              <span class="adv-doc-tag">{{ t('原文版面 · PDF', 'Original · PDF') }}</span>
              <h4 class="adv-doc-h">{{ t('2.1 Mass–Energy Equivalence', '2.1 质能等价关系') }}</h4>
              <p class="adv-doc-p">
                {{
                  t(
                    'Rest energy is directly proportional to invariant mass in any inertial frame.',
                    '在任意惯性参考系中，静止能量与不变质量成严格正比。'
                  )
                }}
              </p>
              <div class="adv-doc-formula">
                <span>E = mc²</span>
                <em>Eq. (1)</em>
              </div>
              <p class="adv-doc-p">
                {{
                  t(
                    'Equations, headings, and citations remain anchored in place.',
                    '公式、标题与文献编号均完整保留原有排版位置。'
                  )
                }}
              </p>
            </div>
          </div>

          <div class="adv-doc-pane adv-doc-tr">
            <div class="adv-doc-tr-head">
              <span class="adv-doc-tag adv-doc-tag-tr">
                <span class="adv-doc-t-bi-static">{{ t('译文对照 · 保留公式', 'Translated · Formulas kept') }}</span>
                <span class="adv-doc-t-single-static">{{ t('单栏译文视图 · 沉浸阅读', 'Translation-only view · Focused') }}</span>
              </span>
              <span class="adv-doc-eq-badge">{{ t('公式已锁定', 'Eq. locked') }}</span>
            </div>
            <h4 class="adv-doc-h adv-doc-h-tr">
              {{ t('2.1 质能等价关系', '2.1 Mass–Energy Equivalence') }}
            </h4>
            <p class="adv-doc-p adv-doc-p-tr">
              {{
                t(
                  '在任意惯性参考系中，静止能量与不变质量成严格正比。',
                  'Rest energy is directly proportional to invariant mass in any inertial frame.'
                )
              }}
            </p>
            <div class="adv-doc-formula adv-doc-formula-tr">
              <span>E = mc²</span>
              <em>Eq. (1)</em>
            </div>
            <p class="adv-doc-p adv-doc-p-tr">
              {{
                t(
                  '公式、标题与文献编号均完整保留原有排版位置。',
                  'Equations, headings, and citations remain anchored in place.'
                )
              }}
            </p>
          </div>
        </div>

        <div class="ld-live adv-doc-stage">
          <div class="adv-doc-pane adv-doc-orig">
            <div class="adv-doc-orig-inner">
              <span class="adv-doc-tag">{{ t('原文版面 · PDF', 'Original · PDF') }}</span>
              <h4 class="adv-doc-h">{{ t('2.1 Mass–Energy Equivalence', '2.1 质能等价关系') }}</h4>
              <p class="adv-doc-p">
                {{
                  t(
                    'Rest energy is directly proportional to invariant mass in any inertial frame.',
                    '在任意惯性参考系中，静止能量与不变质量成严格正比。'
                  )
                }}
              </p>
              <div class="adv-doc-formula">
                <span>E = mc²</span>
                <em>Eq. (1)</em>
              </div>
              <p class="adv-doc-p">
                {{
                  t(
                    'Equations, headings, and citations remain anchored in place.',
                    '公式、标题与文献编号均完整保留原有排版位置。'
                  )
                }}
              </p>
            </div>
          </div>

          <div class="adv-doc-pane adv-doc-tr">
            <div class="adv-doc-tr-head">
              <span class="adv-doc-tag adv-doc-tag-tr">
                <span class="adv-doc-t-bi">{{ t('译文对照 · 保留公式', 'Translated · Formulas kept') }}</span>
                <span class="adv-doc-t-single">{{ t('单栏译文视图 · 沉浸阅读', 'Translation-only view · Focused') }}</span>
              </span>
              <span class="adv-doc-eq-badge">{{ t('公式已锁定', 'Eq. locked') }}</span>
            </div>
            <h4 class="adv-doc-h adv-doc-h-tr adv-doc-rv1">
              {{ t('2.1 质能等价关系', '2.1 Mass–Energy Equivalence') }}
            </h4>
            <p class="adv-doc-p adv-doc-p-tr adv-doc-rv2">
              {{
                t(
                  '在任意惯性参考系中，静止能量与不变质量成严格正比。',
                  'Rest energy is directly proportional to invariant mass in any inertial frame.'
                )
              }}
            </p>
            <div class="adv-doc-formula adv-doc-formula-tr adv-doc-rv2">
              <span>E = mc²</span>
              <em>Eq. (1)</em>
            </div>
            <p class="adv-doc-p adv-doc-p-tr adv-doc-rv3">
              {{
                t(
                  '公式、标题与文献编号均完整保留原有排版位置。',
                  'Equations, headings, and citations remain anchored in place.'
                )
              }}
            </p>
          </div>
        </div>
      </div>
    </div>

    <!-- 2. compare-live：点击「翻译」→ 3 路服务并行竞速（免费翻译服务组合 / DeepL / DeepSeek）与阶梯耗时徽章 -->
  </div>
</template>

<style scoped>
/* ==========================================================================
   1. document-live
   ========================================================================== */
.adv-doc-bar {
  flex-wrap: wrap;
  row-gap: 6px;
}
.adv-doc-controls {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex-shrink: 0;
}
.adv-doc-cta {
  position: relative;
  display: inline-grid;
  place-items: center;
  padding: 3px 10px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 600;
  color: #ffffff;
  background: var(--fr-docs-brand-action, #eb3a70);
  animation: adv-doc-cta-anim 9.6s ease-in-out infinite;
}
.adv-doc-cta-idle,
.adv-doc-cta-done {
  grid-area: 1 / 1;
  white-space: nowrap;
}
.adv-doc-cta-idle {
  animation: adv-doc-cta-idle 9.6s ease-in-out infinite;
}
.adv-doc-cta-done {
  opacity: 0;
  animation: adv-doc-cta-done 9.6s ease-in-out infinite;
}
.adv-doc-mode {
  position: relative;
  display: inline-grid;
  grid-template-columns: 1fr 1fr;
  padding: 2px;
  border-radius: 999px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line-strong, #d2d7e2);
  font-size: 10.5px;
  font-weight: 600;
}
.adv-doc-mode-thumb {
  position: absolute;
  top: 2px;
  bottom: 2px;
  left: 2px;
  width: calc(50% - 2px);
  border-radius: 999px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  animation: adv-doc-thumb 9.6s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-doc-m-bi,
.adv-doc-m-tr {
  position: relative;
  z-index: 1;
  padding: 1px 8px;
  text-align: center;
  white-space: nowrap;
}
.adv-doc-m-bi {
  color: var(--vp-c-brand-1, #d4235a);
  animation: adv-doc-mbi 9.6s ease-in-out infinite;
}
.adv-doc-m-tr {
  color: var(--fr-docs-muted, #5d6678);
  animation: adv-doc-mtr 9.6s ease-in-out infinite;
}
.adv-doc-r1 {
  animation: adv-doc-r1 9.6s ease-out infinite;
}
.adv-doc-r2 {
  animation: adv-doc-r2 9.6s ease-out infinite;
}
.adv-doc-ptr {
  top: 12px;
  left: 16%;
  animation: adv-doc-ptr 9.6s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}
.adv-doc-stage-wrap {
  align-items: stretch;
}
.adv-doc-stage {
  display: flex;
  align-items: stretch;
  min-height: 196px;
}
.adv-doc-orig-static {
  animation: none !important;
}
.adv-doc-pane {
  padding: 15px 16px;
  min-width: 0;
}
.adv-doc-orig {
  flex: 1 1 50%;
  max-width: 50%;
  overflow: hidden;
  border-right: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  animation: adv-doc-orig-collapse 9.6s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-doc-orig-inner {
  min-width: 210px;
}
.adv-doc-tr {
  flex: 1 1 50%;
  background: var(--fr-docs-surface, #ffffff);
  transition: padding 240ms ease;
}
.adv-doc-tr-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}
.adv-doc-tag {
  display: inline-grid;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--fr-docs-muted, #5d6678);
  margin-bottom: 6px;
}
.adv-doc-tr-head .adv-doc-tag {
  margin-bottom: 0;
}
.adv-doc-tag-tr {
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-doc-t-bi,
.adv-doc-t-single,
.adv-doc-t-bi-static,
.adv-doc-t-single-static {
  grid-area: 1 / 1;
}
.adv-doc-t-bi {
  animation: adv-doc-tbi 9.6s ease-in-out infinite;
}
.adv-doc-t-single {
  opacity: 0;
  animation: adv-doc-tsingle 9.6s ease-in-out infinite;
}
.adv-doc-eq-badge {
  font-size: 10px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--fr-docs-success-soft, #eaf7f3);
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
  color: var(--fr-docs-success, #147e5c);
  opacity: 0;
  animation: adv-doc-rv2 9.6s ease-in-out infinite;
}
.adv-doc-h {
  font-size: 13.5px;
  font-weight: 700;
  margin-bottom: 6px !important;
  color: var(--fr-docs-ink, #172033);
}
.adv-doc-h-tr {
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-doc-p {
  font-size: 12px;
  line-height: 1.6;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-doc-p-tr {
  color: var(--fr-docs-ink, #172033);
}
.adv-doc-formula {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin: 9px 0;
  padding: 6px 11px;
  border-radius: 7px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 13.5px;
  color: var(--fr-docs-ink, #172033);
}
.adv-doc-formula em {
  font-style: normal;
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
  font-family: system-ui, sans-serif;
}
.adv-doc-formula-tr {
  background: var(--fr-docs-brand-soft, #fff0f5);
  border-color: var(--fr-docs-brand-border, #f3cdd9);
}
.adv-doc-rv1 {
  animation: adv-doc-rv1 9.6s ease-in-out infinite;
}
.adv-doc-rv2 {
  animation: adv-doc-rv2 9.6s ease-in-out infinite;
}
.adv-doc-rv3 {
  animation: adv-doc-rv3 9.6s ease-in-out infinite;
}

@keyframes adv-doc-ptr {
  0%, 7% { opacity: 0; left: 8%; transform: translateY(20px); }
  12%, 17% { opacity: 1; left: 16%; transform: translateY(0); }
  19% { opacity: 1; left: 16%; transform: translateY(2px) scale(0.92); }
  23%, 44% { opacity: 1; left: 22%; transform: translateY(14px); }
  52%, 56% { opacity: 1; left: 83%; transform: translateY(0); }
  58% { opacity: 1; left: 83%; transform: translateY(2px) scale(0.92); }
  64%, 84% { opacity: 0; left: 90%; transform: translateY(16px); }
  100% { opacity: 0; left: 8%; transform: translateY(20px); }
}
@keyframes adv-doc-r1 {
  0%, 18% { opacity: 0; transform: scale(0.35); }
  20% { opacity: 0.9; transform: scale(0.8); }
  27%, 100% { opacity: 0; transform: scale(2.1); }
}
@keyframes adv-doc-r2 {
  0%, 57% { opacity: 0; transform: scale(0.35); }
  59% { opacity: 0.9; transform: scale(0.8); }
  66%, 100% { opacity: 0; transform: scale(2.1); }
}
@keyframes adv-doc-cta-anim {
  0%, 17% { transform: scale(1); background: var(--fr-docs-brand-action, #eb3a70); }
  19% { transform: scale(0.94); background: var(--fr-docs-brand-strong, #d4235a); }
  24%, 88% { transform: scale(1); background: var(--fr-docs-success, #147e5c); }
  94%, 100% { transform: scale(1); background: var(--fr-docs-brand-action, #eb3a70); }
}
@keyframes adv-doc-cta-idle {
  0%, 22%, 92%, 100% { opacity: 1; }
  24%, 88% { opacity: 0; }
}
@keyframes adv-doc-cta-done {
  0%, 22%, 92%, 100% { opacity: 0; }
  25%, 88% { opacity: 1; }
}
@keyframes adv-doc-thumb {
  0%, 57%, 90%, 100% { transform: translateX(0); }
  61%, 86% { transform: translateX(100%); }
}
@keyframes adv-doc-mbi {
  0%, 57%, 90%, 100% { color: var(--vp-c-brand-1, #d4235a); }
  61%, 86% { color: var(--fr-docs-muted, #5d6678); }
}
@keyframes adv-doc-mtr {
  0%, 57%, 90%, 100% { color: var(--fr-docs-muted, #5d6678); }
  61%, 86% { color: var(--vp-c-brand-1, #d4235a); }
}
@keyframes adv-doc-orig-collapse {
  0%, 58%, 92%, 100% {
    flex-basis: 50%;
    max-width: 50%;
    opacity: 1;
    padding-left: 16px;
    padding-right: 16px;
    border-right-width: 1px;
  }
  64%, 86% {
    flex-basis: 0%;
    max-width: 0%;
    opacity: 0;
    padding-left: 0;
    padding-right: 0;
    border-right-width: 0;
  }
}
@keyframes adv-doc-tbi {
  0%, 58%, 91%, 100% { opacity: 1; }
  63%, 86% { opacity: 0; }
}
@keyframes adv-doc-tsingle {
  0%, 58%, 91%, 100% { opacity: 0; }
  63%, 86% { opacity: 1; }
}
@keyframes adv-doc-rv1 {
  0%, 21% { opacity: 0; transform: translateY(6px); }
  29%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}
@keyframes adv-doc-rv2 {
  0%, 28% { opacity: 0; transform: translateY(6px); }
  36%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}
@keyframes adv-doc-rv3 {
  0%, 35% { opacity: 0; transform: translateY(6px); }
  43%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}

:global(.dark) .adv-doc-orig {
  background: var(--fr-docs-surface-soft, #232833);
}

@container (max-width: 560px) {
  .adv-doc-stage {
    flex-direction: column;
  }
  .adv-doc-orig {
    max-width: 100%;
    flex-basis: auto;
    border-right: 0;
    border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
    animation: none;
  }
  .adv-doc-orig-inner {
    min-width: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .adv-doc-cta-idle,
  .adv-doc-t-single {
    opacity: 0 !important;
  }
  .adv-doc-cta-done,
  .adv-doc-eq-badge,
  .adv-doc-rv1,
  .adv-doc-rv2,
  .adv-doc-rv3 {
    opacity: 1 !important;
    transform: none !important;
  }
}
</style>
