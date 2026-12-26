<script setup lang="ts">
import { withBase } from 'vitepress'
import pkg from '../../../../../package.json'

const appVersion = `v${pkg.version}`

const props = defineProps<{
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="ld-frame ld-pop">
    <div class="ld-chrome-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">{{ t('read.thinkstu.com/blog/calm-reading', 'read.thinkstu.com/zh/calm-reading') }}</span>
      <span class="ld-pop-bar-icon" aria-hidden="true">
        <img :src="withBase('/brand-icon.webp')" width="16" height="16" alt="" />
      </span>
    </div>

    <div class="ld-pop-stage">
      <!-- Webpage preview behind / left (locked to full bilingual height) -->
      <div class="ld-pop-page ld-lock">
        <div class="ld-sizer ld-pop-page-inner" aria-hidden="true">
          <span class="ld-pop-page-kicker">{{ t('ARTICLE · EN → ZH', '文章 · 中文 → EN') }}</span>
          <h4 class="ld-pop-page-h">
            {{ t('Calm bilingual reading', '跨语言阅读，不再打断思绪') }}
          </h4>
          <div class="ld-pop-para">
            <p class="ld-orig">
              {{
                t(
                  'Good translation tools stay out of the way until you click translate.',
                  '克制的双语排版完整保留原有节奏，让你专注在内容本身。'
                )
              }}
            </p>
            <p class="ld-tr">
              {{
                t(
                  '好的翻译工具平时悄然退场，点击翻译后才清晰呈现。',
                  'A calm bilingual layout keeps the original rhythm intact so you stay focused.'
                )
              }}
            </p>
          </div>
          <div class="ld-pop-para">
            <p class="ld-orig">
              {{
                t(
                  'Click once to compare both languages side by side, or restore anytime.',
                  '点击一次即可展开对照，随时一键还原原文。'
                )
              }}
            </p>
            <p class="ld-tr">
              {{
                t(
                  '点击一次即可逐段双语对照，随时一键还原原文。',
                  'Click once to read side by side, or restore the original anytime.'
                )
              }}
            </p>
          </div>
        </div>

        <div class="ld-live ld-pop-page-inner">
          <span class="ld-pop-page-kicker">{{ t('ARTICLE · EN → ZH', '文章 · 中文 → EN') }}</span>
          <h4 class="ld-pop-page-h">
            {{ t('Calm bilingual reading', '跨语言阅读，不再打断思绪') }}
          </h4>
          <div class="ld-pop-para">
            <p class="ld-orig">
              {{
                t(
                  'Good translation tools stay out of the way until you click translate.',
                  '克制的双语排版完整保留原有节奏，让你专注在内容本身。'
                )
              }}
            </p>
            <div class="ld-pop-tr-wrap ld-pop-tr-1">
              <p class="ld-tr ld-collapse-inner">
                {{
                  t(
                    '好的翻译工具平时悄然退场，点击翻译后才清晰呈现。',
                    'A calm bilingual layout keeps the original rhythm intact so you stay focused.'
                  )
                }}
              </p>
            </div>
          </div>
          <div class="ld-pop-para">
            <p class="ld-orig">
              {{
                t(
                  'Click once to compare both languages side by side, or restore anytime.',
                  '点击一次即可展开对照，随时一键还原原文。'
                )
              }}
            </p>
            <div class="ld-pop-tr-wrap ld-pop-tr-2">
              <p class="ld-tr ld-collapse-inner">
                {{
                  t(
                    '点击一次即可逐段双语对照，随时一键还原原文。',
                    'Click once to read side by side, or restore the original anytime.'
                  )
                }}
              </p>
            </div>
          </div>
        </div>
      </div>

      <!-- 1:1 miniature v0.0.44 Popup -->
      <div class="ld-pop-card">
        <div class="ld-pop-header">
          <div class="ld-pop-brand">
            <img :src="withBase('/brand-icon.webp')" width="18" height="18" alt="" />
            <div class="ld-pop-brand-text">
              <strong>{{ t('流畅阅读', 'FluentRead') }}</strong>
              <small>{{ appVersion }}</small>
            </div>
          </div>
          <div class="ld-pop-hactions">
            <span class="ld-pop-iconbtn" aria-hidden="true">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
                <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" />
                <path d="M12.5 3.5v13M5.5 8h4M5.5 11h4" />
              </svg>
            </span>
            <span class="ld-pop-txtbtn">{{ t('赞助', 'Sponsor') }}</span>
            <span class="ld-pop-txtbtn">{{ t('设置', 'Settings') }}</span>
          </div>
        </div>

        <!-- Hero Card: NO title, NO master toggle -->
        <div class="ld-pop-hero">
          <div class="ld-pop-langs">
            <span class="ld-pop-lang-box">{{ t('自动检测', 'Auto') }}</span>
            <span class="ld-pop-arrow" aria-hidden="true">→</span>
            <span class="ld-pop-lang-box">{{ t('简体中文', 'English') }}</span>
          </div>

          <div class="ld-pop-provider">
            <div class="ld-pop-prov-copy">
              <small>{{ t('翻译服务', 'Service') }}</small>
              <strong>{{ t('免费翻译服务组合', 'Free translation combo') }}</strong>
            </div>
            <div class="ld-pop-prov-dots" aria-hidden="true">
              <i class="p1"></i><i class="p2"></i><i class="p3"></i>
              <span>›</span>
            </div>
          </div>

          <!-- Split primary CTA row -->
          <div class="ld-pop-cta-row">
            <span class="ld-pop-cta">
              <span class="ld-pop-cta-a">{{ t('翻译（⌥+T）', 'Translate (⌥+T)') }}</span>
              <span class="ld-pop-cta-b">{{ t('还原（⌥+T）', 'Restore (⌥+T)') }}</span>
              <span class="ld-ripple ld-pop-ripple"></span>
            </span>
            <span class="ld-pop-sec">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15M10 10l7 2.6-3 1.1-1.1 3z" />
              </svg>
              <span>{{ t('局部', 'Section') }}</span>
            </span>
          </div>

          <!-- Meta row: inline site rules + Aa & bilingual toggle -->
          <div class="ld-pop-meta">
            <div class="ld-pop-site-pills">
              <span>{{ t('始终翻译此网站', 'Always translate') }}</span>
              <span>{{ t('此网站禁用', 'Disable on this site') }}</span>
            </div>
            <div class="ld-pop-tools" aria-hidden="true">
              <span class="ld-pop-tool-aa">Aa</span>
              <span class="ld-pop-tool-bi">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M9.5 17h-5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2H12a2 2 0 0 1 2 2v3" />
                  <rect x="9.5" y="8" width="12" height="13" rx="2" />
                </svg>
              </span>
            </div>
          </div>
        </div>

        <!-- 4 default 2x2 quick feature cards (no heading) -->
        <div class="ld-pop-grid">
          <div class="ld-pop-tile">
            <strong>{{ t('鼠标悬停翻译', 'Hover translate') }}</strong>
            <small><i class="ld-dot-on"></i>Ctrl</small>
          </div>
          <div class="ld-pop-tile">
            <strong>{{ t('划词翻译', 'Selection') }}</strong>
            <small><i class="ld-dot-off"></i>{{ t('已关闭', 'Off') }}</small>
          </div>
          <div class="ld-pop-tile">
            <strong>{{ t('图片翻译', 'Image translate') }}</strong>
            <small><i class="ld-dot-on"></i>Shift+Z</small>
          </div>
          <div class="ld-pop-tile">
            <strong>{{ t('文档翻译', 'Documents') }}</strong>
            <small>PDF / Word ↗</small>
          </div>
        </div>

        <!-- Arrow pointer anchored to popup card for pixel-exact CTA click -->
        <span class="ld-ptr ld-ptr-arrow ld-pop-ptr" aria-hidden="true">
          <svg viewBox="0 0 20 22">
            <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
          </svg>
        </span>
      </div>
    </div>
  </div>

  <!-- 3. webpage-live: Tactile Alt/⌥+T press -> bilingual glide-in -> pointer clicks 双语↔仅译文 -> originals ACTUALLY collapse -->
</template>

<style scoped>
/* ==========================================================================
   2. popup-live (7.6s cycle) — 1:1 faithful v0.0.44 Popup
   ========================================================================== */
.ld-pop-bar-icon {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
}

.ld-pop-stage {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 256px;
  gap: 14px;
  padding: 16px;
  background: var(--fr-docs-canvas, #f6f7fa);
  align-items: start;
}

.ld-collapse-inner {
  min-height: 0;
  overflow: hidden;
}

.ld-pop-page {
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  border-radius: 10px;
}

.ld-pop-page-inner {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ld-pop-page-kicker {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-pop-page-h {
  font-size: 15px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
  line-height: 1.35;
}

.ld-pop-para {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ld-pop-tr-wrap {
  display: grid;
  grid-template-rows: 0fr;
  animation: ld-pop-tr-reveal 7.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-pop-tr-2 {
  animation-delay: 0.14s;
}

/* Miniature v0.0.44 Popup Card */
.ld-pop-card {
  position: relative;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  border-radius: 12px;
  padding: 10px;
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.1));
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ld-pop-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.ld-pop-brand {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.ld-pop-brand-text {
  display: flex;
  flex-direction: column;
  line-height: 1.15;
}

.ld-pop-brand-text strong {
  font-size: 11.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-pop-brand-text small {
  font-size: 9.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-pop-hactions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.ld-pop-iconbtn {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
}

.ld-pop-iconbtn svg {
  width: 12px;
  height: 12px;
}

.ld-pop-txtbtn {
  padding: 2px 5px;
  border-radius: 5px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  font-size: 9.5px;
  font-weight: 600;
  color: var(--fr-docs-muted, #5d6678);
  white-space: nowrap;
}

.ld-pop-hero {
  background: var(--fr-docs-surface-soft, #f7f8fb);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  border-radius: 9px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ld-pop-langs {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 5px;
}

.ld-pop-lang-box {
  padding: 3px 6px;
  border-radius: 6px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  font-size: 10px;
  font-weight: 600;
  text-align: center;
  color: var(--fr-docs-ink, #172033);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ld-pop-arrow {
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-pop-provider {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 7px;
  border-radius: 7px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
}

.ld-pop-prov-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.25;
}

.ld-pop-prov-copy small {
  font-size: 8.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-pop-prov-copy strong {
  font-size: 10px;
  color: var(--fr-docs-ink, #172033);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ld-pop-prov-dots {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
  flex-shrink: 0;
}

.ld-pop-prov-dots i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.ld-pop-prov-dots .p1 { background: #ef4776; }
.ld-pop-prov-dots .p2 { background: #2563a6; }
.ld-pop-prov-dots .p3 { background: #147e5c; }

.ld-pop-cta-row {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 5px;
}

.ld-pop-cta {
  position: relative;
  display: grid;
  place-items: center;
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  background: var(--fr-docs-brand-action, #eb3a70);
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 700;
  animation: ld-pop-cta-state 7.6s ease-in-out infinite;
}

.ld-pop-cta-a,
.ld-pop-cta-b {
  grid-area: 1 / 1;
  white-space: nowrap;
}

.ld-pop-cta-a {
  animation: ld-pop-cta-label-a 7.6s ease-in-out infinite;
}

.ld-pop-cta-b {
  animation: ld-pop-cta-label-b 7.6s ease-in-out infinite;
}

.ld-pop-ripple {
  left: 50%;
  top: 50%;
  animation: ld-pop-ripple-anim 7.6s ease-out infinite;
}

.ld-pop-sec {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 28px;
  padding: 0 7px;
  border-radius: 7px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-ink, #172033);
  font-size: 10px;
  font-weight: 600;
}

.ld-pop-sec svg {
  width: 11px;
  height: 11px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-pop-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}

.ld-pop-site-pills {
  display: flex;
  flex-wrap: nowrap;
  gap: 3px;
  min-width: 0;
  overflow: hidden;
}

.ld-pop-site-pills span {
  padding: 2px 5px;
  border-radius: 5px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  font-size: 8.5px;
  color: var(--fr-docs-muted, #5d6678);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ld-pop-tools {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.ld-pop-tool-aa,
.ld-pop-tool-bi {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  font-size: 9.5px;
  font-weight: 700;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-pop-tool-bi svg {
  width: 11px;
  height: 11px;
}

.ld-pop-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.ld-pop-tile {
  padding: 6px 7px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ld-pop-tile strong {
  font-size: 9.5px;
  color: var(--fr-docs-ink, #172033);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ld-pop-tile small {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 8.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-dot-on,
.ld-dot-off {
  width: 5px;
  height: 5px;
  border-radius: 50%;
}

.ld-dot-on { background: var(--fr-docs-success, #147e5c); }
.ld-dot-off { background: var(--fr-docs-line-strong, #d2d7e2); }

.ld-pop-ptr {
  left: 0;
  top: 0;
  animation: ld-pop-ptr-move 7.6s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-pop-ptr-move {
  0%, 8% {
    opacity: 0;
    transform: translate(168px, 198px) scale(1);
  }
  14% {
    opacity: 1;
    transform: translate(122px, 152px) scale(1);
  }
  22% {
    opacity: 1;
    transform: translate(86px, 128px) scale(1);
  }
  25% {
    opacity: 1;
    transform: translate(86px, 130px) scale(0.9);
  }
  30%, 54% {
    opacity: 1;
    transform: translate(86px, 128px) scale(1);
  }
  64%, 100% {
    opacity: 0;
    transform: translate(148px, 180px) scale(1);
  }
}

@keyframes ld-pop-ripple-anim {
  0%, 23% { opacity: 0; transform: scale(0.3); }
  26% { opacity: 0.95; transform: scale(0.85); }
  36%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-pop-cta-state {
  0%, 24% {
    background: var(--fr-docs-brand-action, #eb3a70);
    color: #ffffff;
    transform: scale(1);
  }
  26% {
    transform: scale(0.96);
  }
  30%, 84% {
    background: var(--fr-docs-brand-soft, #fff0f5);
    color: var(--vp-c-brand-1, #d4235a);
    box-shadow: inset 0 0 0 1px var(--fr-docs-brand-border, #f3cdd9);
    transform: scale(1);
  }
  92%, 100% {
    background: var(--fr-docs-brand-action, #eb3a70);
    color: #ffffff;
    transform: scale(1);
  }
}

@keyframes ld-pop-cta-label-a {
  0%, 27% { opacity: 1; }
  31%, 85% { opacity: 0; }
  92%, 100% { opacity: 1; }
}

@keyframes ld-pop-cta-label-b {
  0%, 27% { opacity: 0; }
  31%, 85% { opacity: 1; }
  92%, 100% { opacity: 0; }
}

@keyframes ld-pop-tr-reveal {
  0%, 28% {
    grid-template-rows: 0fr;
    opacity: 0;
    transform: translateY(-4px);
  }
  37%, 84% {
    grid-template-rows: 1fr;
    opacity: 1;
    transform: translateY(0);
  }
  93%, 100% {
    grid-template-rows: 0fr;
    opacity: 0;
    transform: translateY(-4px);
  }
}

@container (max-width: 560px) {
  .ld-pop-stage {
    grid-template-columns: 1fr;
  }

  .ld-pop-card {
    width: 100%;
    max-width: 280px;
    margin: 0 auto;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ld-pop-tr-wrap,
  .ld-pop-cta,
  .ld-pop-cta-a,
  .ld-pop-cta-b {
    animation: none !important;
  }

  .ld-pop-tr-wrap { grid-template-rows: 1fr; opacity: 1; }
  .ld-pop-cta-a { opacity: 0; }
  .ld-pop-cta-b { opacity: 1; }
  .ld-pop-cta { background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); box-shadow: inset 0 0 0 1px var(--fr-docs-brand-border, #f3cdd9); }
}
</style>
