<script setup lang="ts">
import { withBase } from 'vitepress'
import pkg from '../../../../package.json'

const appVersion = `v${pkg.version}`

export type CoreReadingDemoKind =
  | 'pin-toolbar'
  | 'popup-live'
  | 'webpage-live'
  | 'selection-live'
  | 'hover-live'
  | 'input-live'
  | 'image-live'
  | 'area-live'
  | 'video-live'
  | 'writing-live'
  | 'highlight-live'
  | 'hotkey-live'

const props = defineProps<{
  kind: CoreReadingDemoKind
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <!-- 1. pin-toolbar: Puzzle click -> Extensions popover drops -> Pin click -> FluentRead pops into toolbar -->
  <div v-if="kind === 'pin-toolbar'" class="ld-frame ld-pin">
    <div class="ld-chrome-bar ld-pin-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">news.ycombinator.com</span>
      <span class="ld-pill-badge ld-pill-success ld-pin-done-badge">✓ {{ t('已固定', 'Pinned') }}</span>
      <div class="ld-pin-tools">
        <span class="ld-pin-toolbar-icon" aria-hidden="true">
          <img :src="withBase('/brand-icon.webp')" width="18" height="18" alt="" />
        </span>
        <span class="ld-pin-puzzle" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M9 4v3H5v5H3a2 2 0 0 0 0 4h2v5h5v-2a2 2 0 0 1 4 0v2h5v-5h-2a2 2 0 0 1 0-4h2V7h-5V4a2.5 2.5 0 0 0-5 0Z" />
          </svg>
          <span class="ld-ripple ld-pin-ripple-puzzle"></span>
        </span>
      </div>
    </div>

    <div class="ld-pin-stage">
      <div class="ld-pin-skeleton" aria-hidden="true">
        <i style="width: 38%"></i>
        <i style="width: 84%"></i>
        <i style="width: 72%"></i>
        <i style="width: 56%"></i>
      </div>

      <div class="ld-ext-popover">
        <div class="ld-ext-head">{{ t('扩展程序', 'Extensions') }}</div>
        <div class="ld-ext-row">
          <img :src="withBase('/brand-icon.webp')" width="20" height="20" alt="" />
          <div class="ld-ext-meta">
            <strong>{{ t('流畅阅读', 'FluentRead') }}</strong>
            <small>{{ t('全能双语翻译', 'Bilingual reader') }}</small>
          </div>
          <span class="ld-ext-pin-btn" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <path d="m8 3 8 0-1 7 3 4v2H6v-2l3-4ZM12 16v6" />
            </svg>
            <span class="ld-ripple ld-pin-ripple-btn"></span>
          </span>
        </div>
      </div>
    </div>

    <span class="ld-ptr ld-ptr-arrow ld-pin-ptr" aria-hidden="true">
      <svg viewBox="0 0 20 22">
        <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
      </svg>
    </span>
  </div>

  <!-- 2. popup-live: 1:1 faithful v0.0.44 Popup clicking pink 翻译（⌥+T）-> flips to 还原（⌥+T）& translates page -->
  <div v-else-if="kind === 'popup-live'" class="ld-frame ld-pop">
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
              <span>{{ t('在此网站禁用扩展', 'Disable here') }}</span>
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
  <div v-else-if="kind === 'webpage-live'" class="ld-frame ld-web">
    <div class="ld-chrome-bar ld-web-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">blog.example.org/designing-for-reading</span>

      <span class="ld-keycap-group ld-web-hotkey" aria-hidden="true">
        <kbd class="ld-keycap ld-web-k1">⌥/Alt</kbd>
        <span class="ld-keycap-plus">+</span>
        <kbd class="ld-keycap ld-web-k2">T</kbd>
      </span>

      <span class="ld-web-mode-btn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M9.5 17h-5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2H12a2 2 0 0 1 2 2v3" />
          <rect x="9.5" y="8" width="12" height="13" rx="2" />
        </svg>
        <span class="ld-web-mode-swap">
          <span class="ld-web-mode-a">{{ t('双语对照', 'Bilingual') }}</span>
          <span class="ld-web-mode-b">{{ t('仅译文', 'Translation only') }}</span>
        </span>
        <span class="ld-ripple ld-web-ripple"></span>
      </span>
    </div>

    <div class="ld-web-body ld-lock">
      <!-- Invisible bilingual sizer locks frame height to 0px shift across all modes -->
      <div class="ld-sizer ld-web-article" aria-hidden="true">
        <h4 class="ld-web-h">
          {{ t('Reading across languages without losing your place.', '跨语言阅读，不再打断思绪。') }}
        </h4>
        <div class="ld-web-para">
          <p class="ld-orig ld-web-orig-static">
            {{
              t(
                'A calm bilingual layout keeps the original rhythm intact while translations appear right underneath.',
                '克制的双语排版完整保留原有节奏，译文自然出现在每段下方。'
              )
            }}
          </p>
          <p class="ld-tr">
            {{
              t(
                '克制的双语排版完整保留原有节奏，译文自然出现在每段下方。',
                'A calm bilingual layout keeps the original rhythm intact while translations appear right underneath.'
              )
            }}
          </p>
        </div>
        <div class="ld-web-para">
          <p class="ld-orig ld-web-orig-static">
            {{
              t(
                'Switch between bilingual and translation-only mode anytime with a single click.',
                '随时一键在「双语对照」和「仅译文」之间切换，无需重新请求。'
              )
            }}
          </p>
          <p class="ld-tr">
            {{
              t(
                '随时一键在「双语对照」和「仅译文」之间切换，无需重新请求。',
                'Switch between bilingual and translation-only mode anytime with a single click.'
              )
            }}
          </p>
        </div>
      </div>

      <div class="ld-live ld-web-article">
        <h4 class="ld-web-h">
          {{ t('Reading across languages without losing your place.', '跨语言阅读，不再打断思绪。') }}
        </h4>
        <div class="ld-web-para">
          <div class="ld-web-orig-wrap">
            <p class="ld-orig ld-collapse-inner">
              {{
                t(
                  'A calm bilingual layout keeps the original rhythm intact while translations appear right underneath.',
                  '克制的双语排版完整保留原有节奏，译文自然出现在每段下方。'
                )
              }}
            </p>
          </div>
          <div class="ld-web-tr-wrap ld-web-tr-1">
            <p class="ld-tr ld-collapse-inner">
              {{
                t(
                  '克制的双语排版完整保留原有节奏，译文自然出现在每段下方。',
                  'A calm bilingual layout keeps the original rhythm intact while translations appear right underneath.'
                )
              }}
            </p>
          </div>
        </div>
        <div class="ld-web-para">
          <div class="ld-web-orig-wrap">
            <p class="ld-orig ld-collapse-inner">
              {{
                t(
                  'Switch between bilingual and translation-only mode anytime with a single click.',
                  '随时一键在「双语对照」和「仅译文」之间切换，无需重新请求。'
                )
              }}
            </p>
          </div>
          <div class="ld-web-tr-wrap ld-web-tr-2">
            <p class="ld-tr ld-collapse-inner">
              {{
                t(
                  '随时一键在「双语对照」和「仅译文」之间切换，无需重新请求。',
                  'Switch between bilingual and translation-only mode anytime with a single click.'
                )
              }}
            </p>
          </div>
        </div>
      </div>
    </div>

    <span class="ld-ptr ld-ptr-arrow ld-web-ptr" aria-hidden="true">
      <svg viewBox="0 0 20 22">
        <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
      </svg>
    </span>
  </div>

  <!-- 4. selection-live: I-beam drags across phrase (relative to phrase!) -> FluentRead icon pops -> arrow clicks -> Selection Card opens -->
  <div v-else-if="kind === 'selection-live'" class="ld-frame ld-sel">
    <div class="ld-sel-stage">
      <p class="ld-sel-text">
        <span>{{ t('Great tools stay quiet until you need them. ', '良い道具は必要な時まで静かに寄り添う。') }}</span>
        <span class="ld-sel-phrase">
          <span class="ld-sel-hl" aria-hidden="true"></span>
          <span class="ld-sel-phrase-text">{{ t('Stay curious about the world.', '好奇心は世界への扉を開く。') }}</span>

          <!-- I-beam cursor positioned strictly relative to .ld-sel-phrase -->
          <span class="ld-ptr ld-ptr-ibeam ld-sel-ibeam" aria-hidden="true">
            <svg viewBox="0 0 14 20">
              <path d="M4 2h6M7 2v16M4 18h6" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" />
              <path d="M4 2h6M7 2v16M4 18h6" fill="none" stroke="#172033" stroke-width="1.8" stroke-linecap="round" />
            </svg>
          </span>

          <!-- Floating FluentRead trigger icon right beside the selected phrase -->
          <span class="ld-sel-trigger" aria-hidden="true">
            <img :src="withBase('/brand-icon.webp')" width="15" height="15" alt="" />
            <span class="ld-ripple ld-sel-ripple"></span>
          </span>

          <!-- Arrow pointer clicking the floating trigger icon -->
          <span class="ld-ptr ld-ptr-arrow ld-sel-arrow" aria-hidden="true">
            <svg viewBox="0 0 20 22">
              <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
            </svg>
          </span>
        </span>
        <span>{{ t(' Keep exploring every day.', ' 毎日少しずつ探求しよう。') }}</span>
      </p>

      <div class="ld-sel-card">
        <div class="ld-sel-card-head">
          <div class="ld-sel-card-title">
            <img :src="withBase('/brand-icon.webp')" width="16" height="16" alt="" />
            <strong>{{ t('划词翻译', 'Selection') }}</strong>
            <span class="ld-sel-wave" aria-hidden="true"><i></i><i></i><i></i></span>
          </div>
          <div class="ld-sel-tabs">
            <span class="ld-sel-tab-active">{{ t('译文', 'Translate') }}</span>
            <span>{{ t('句法', 'Grammar') }}</span>
            <span>{{ t('收藏', 'Save') }}</span>
            <span>AI</span>
          </div>
        </div>
        <p class="ld-sel-orig">{{ t('Stay curious about the world.', '好奇心は世界への扉を開く。') }}</p>
        <p class="ld-sel-tr">{{ t('对世界保持好奇。', 'Curiosity opens the door to the world.') }}</p>
      </div>
    </div>
  </div>

  <!-- 5. hover-live: Real arrow glides onto P1 -> Control keycap presses -> P1 highlights & translates -> glides to P2 -> focus transfers -->
  <div v-else-if="kind === 'hover-live'" class="ld-frame ld-hover">
    <div class="ld-hover-stage ld-lock">
      <!-- Invisible expanded sizer locks stage height to 0px shift -->
      <div class="ld-sizer ld-hover-list" aria-hidden="true">
        <div class="ld-hover-p">
          <p class="ld-orig">
            {{
              t(
                'Hover over any unfamiliar paragraph and press Control to see its translation immediately.',
                '把鼠标停在任意看不懂的段落上，轻按 Control 就能立刻展开这一段的译文。'
              )
            }}
          </p>
          <p class="ld-tr">
            {{
              t(
                '把鼠标停在任意看不懂的段落上，轻按 Control 就能立刻看到译文。',
                'Hover over any unfamiliar paragraph and press Control to see its translation immediately.'
              )
            }}
          </p>
        </div>
        <div class="ld-hover-p">
          <p class="ld-orig">
            {{
              t(
                'Keep holding Control as you glide down to translate the next paragraph effortlessly.',
                '顺手把鼠标移到下一段再按 Control，焦点随之切换并流畅译出。'
              )
            }}
          </p>
          <p class="ld-tr">
            {{
              t(
                '按住 Control 顺手往下移，焦点自然切到下一段并流畅译出。',
                'Move down to the next paragraph with Control — focus transfers cleanly and translates on the spot.'
              )
            }}
          </p>
        </div>
      </div>

      <div class="ld-live ld-hover-list">
        <div class="ld-hover-p ld-hp-1">
          <p class="ld-orig">
            {{
              t(
                'Hover over any unfamiliar paragraph and press Control to see its translation immediately.',
                '把鼠标停在任意看不懂的段落上，轻按 Control 就能立刻展开这一段的译文。'
              )
            }}
          </p>
          <div class="ld-htr-wrap ld-htr-1">
            <p class="ld-tr ld-collapse-inner">
              {{
                t(
                  '把鼠标停在任意看不懂的段落上，轻按 Control 就能立刻看到译文。',
                  'Hover over any unfamiliar paragraph and press Control to see its translation immediately.'
                )
              }}
            </p>
          </div>
        </div>

        <div class="ld-hover-p ld-hp-2">
          <p class="ld-orig">
            {{
              t(
                'Keep holding Control as you glide down to translate the next paragraph effortlessly.',
                '顺手把鼠标移到下一段再按 Control，焦点随之切换并流畅译出。'
              )
            }}
          </p>
          <div class="ld-htr-wrap ld-htr-2">
            <p class="ld-tr ld-collapse-inner">
              {{
                t(
                  '按住 Control 顺手往下移，焦点自然切到下一段并流畅译出。',
                  'Move down to the next paragraph with Control — focus transfers cleanly and translates on the spot.'
                )
              }}
            </p>
          </div>
        </div>
      </div>

      <!-- Pointer + paired tactile Control keycap moving together -->
      <div class="ld-hover-cursor-rig" aria-hidden="true">
        <span class="ld-ptr ld-ptr-arrow ld-hover-ptr">
          <svg viewBox="0 0 20 22">
            <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
          </svg>
        </span>
        <kbd class="ld-keycap ld-hover-ctrl">Control</kbd>
      </div>
    </div>
  </div>

  <!-- 6. input-live: Blinking caret at end of source text -> 1/3 -> 2/3 -> 3/3 Space taps -> morphs to EN while Send stays untouched -->
  <div v-else-if="kind === 'input-live'" class="ld-frame ld-input">
    <div class="ld-chat-box">
      <div class="ld-chat-header">
        <div class="ld-chat-ch">
          <strong># product-design</strong>
          <span class="ld-pill-badge ld-pill-neutral">{{ t('中文 → EN', 'ZH → EN') }}</span>
        </div>
        <span class="ld-pill-badge ld-pill-success ld-input-toast">
          ✓ {{ t('已译回 · 绝不自动发送', 'Translated · Never auto-sends') }}
        </span>
      </div>

      <div class="ld-chat-field">
        <span class="ld-chat-shimmer" aria-hidden="true"></span>
        <p class="ld-typed-src">
          <span>明天下午三点开会，我们一起核对方案。</span><span class="ld-caret ld-caret-src" aria-hidden="true"></span>
        </p>
        <p class="ld-typed-dst">
          <span>Let's meet tomorrow at 3 PM to review the plan.</span><span class="ld-caret ld-caret-dst" aria-hidden="true"></span>
        </p>
      </div>

      <div class="ld-chat-foot">
        <div class="ld-space-rig">
          <kbd class="ld-keycap ld-space-bar">
            <span>Space</span>
            <span class="ld-ripple ld-space-ripple"></span>
          </kbd>
          <span class="ld-space-counter" aria-hidden="true">
            <i class="ld-sc-1">1/3</i>
            <i class="ld-sc-2">2/3</i>
            <i class="ld-sc-3">3/3</i>
          </span>
        </div>
        <div class="ld-send-group">
          <small class="ld-send-safe">{{ t('手动确认', 'Manual send') }}</small>
          <span class="ld-send-btn">{{ t('发送', 'Send') }}</span>
        </div>
      </div>
    </div>
  </div>

  <!-- 7. image-live: Arrow hovers poster -> image-translate badge pops & clicks -> local OCR scan sweeps -> bubble text replaces in place -->
  <div v-else-if="kind === 'image-live'" class="ld-frame ld-img">
    <div class="ld-img-stage">
      <div class="ld-poster">
        <div class="ld-poster-decor" aria-hidden="true">
          <span class="ld-poster-sun"></span>
          <span class="ld-poster-wave"></span>
        </div>

        <div class="ld-poster-top">
          <span class="ld-poster-kicker">
            <span class="ld-img-t-orig">{{ t('TOKYO DESIGN · 2026', '東京デザイン展 · 2026') }}</span>
            <span class="ld-img-t-new">{{ t('东京设计展 · 2026', 'TOKYO DESIGN · 2026') }}</span>
          </span>

          <span class="ld-img-action-badge">
            <img :src="withBase('/brand-icon.webp')" width="14" height="14" alt="" />
            <span>{{ t('翻译图片', 'Translate image') }}</span>
            <span class="ld-ripple ld-img-ripple"></span>
          </span>
        </div>

        <div class="ld-poster-bubble">
          <span class="ld-img-t-orig">{{ t("Let's explore the city after rain!", '雨上がりの街を一緒に歩こう！') }}</span>
          <span class="ld-img-t-new">{{ t('雨停了，一起去探索这座城市吧！', "Let's walk the city together after the rain!") }}</span>
        </div>

        <p class="ld-poster-sub">
          <span class="ld-img-t-orig">{{ t('Open daily 10:00 – 20:00 · Free entry', '毎日 10:00 – 20:00 開催 · 入場無料') }}</span>
          <span class="ld-img-t-new">{{ t('每日 10:00 – 20:00 开放 · 免费入场', 'Open daily 10:00 – 20:00 · Free entry') }}</span>
        </p>

        <div class="ld-ocr-beam" aria-hidden="true"></div>

        <span class="ld-pill-badge ld-pill-success ld-ocr-badge">
          {{ t('本机 OCR · 原图不上传', 'Local OCR · On-device') }}
        </span>

        <span class="ld-ptr ld-ptr-arrow ld-img-ptr" aria-hidden="true">
          <svg viewBox="0 0 20 22">
            <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
          </svg>
        </span>
      </div>
    </div>
  </div>

  <!-- 8. area-live: Shift+Z keycaps press -> viewport dims -> SVG crosshair drags dashed pink marquee -> floating translation card opens -->
  <div v-else-if="kind === 'area-live'" class="ld-frame ld-area">
    <div class="ld-chrome-bar ld-area-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">{{ t('architecture-diagram.png', 'system-overview-jp.png') }}</span>
      <span class="ld-keycap-group ld-area-hotkey" aria-hidden="true">
        <kbd class="ld-keycap ld-area-k1">Shift</kbd>
        <span class="ld-keycap-plus">+</span>
        <kbd class="ld-keycap ld-area-k2">Z</kbd>
      </span>
    </div>

    <div class="ld-area-canvas">
      <div class="ld-area-chart">
        <small>{{ t('SYSTEM OVERVIEW', 'システム概要') }}</small>
        <strong>{{ t('Zero-latency local pipeline', 'ゼロ遅延ローカル処理') }}</strong>
        <p>{{ t('All files stay in your browser memory.', 'すべてのデータはブラウザ内で完結します。') }}</p>
      </div>

      <div class="ld-area-dim" aria-hidden="true"></div>

      <div class="ld-area-marquee" aria-hidden="true">
        <span class="ld-area-marquee-tag">Shift+Z</span>
      </div>

      <span class="ld-ptr ld-ptr-crosshair ld-area-cross" aria-hidden="true">
        <svg viewBox="0 0 24 24">
          <path d="M12 2v7M12 15v7M2 12h7M15 12h7" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" />
          <path d="M12 2v7M12 15v7M2 12h7M15 12h7" fill="none" stroke="#172033" stroke-width="1.8" stroke-linecap="round" />
        </svg>
      </span>

      <div class="ld-area-card">
        <div class="ld-area-card-head">
          <img :src="withBase('/brand-icon.webp')" width="14" height="14" alt="" />
          <small>{{ t('圈选译文', 'Area result') }}</small>
        </div>
        <strong>{{ t('零延迟本地处理管线', 'Zero-latency local pipeline') }}</strong>
        <p>{{ t('所有文件均保留在浏览器本地内存中。', 'All data stays inside your browser.') }}</p>
      </div>
    </div>
  </div>

  <!-- 9. video-live: Dark video stage + timeline + audio wave + bilingual subs + Alt+M toggles 双语 <-> 仅原文 -->
  <div v-else-if="kind === 'video-live'" class="ld-frame ld-video">
    <div class="ld-video-screen">
      <div class="ld-video-glow" aria-hidden="true"></div>

      <div class="ld-video-top">
        <span class="ld-video-sites">YouTube · Bilibili · X · Meet · Teams · Zoom</span>
        <div class="ld-video-controls">
          <span class="ld-keycap-group ld-video-hotkey" aria-hidden="true">
            <kbd class="ld-keycap ld-vid-k1">Alt</kbd>
            <span class="ld-keycap-plus">+</span>
            <kbd class="ld-keycap ld-vid-k2">M</kbd>
          </span>
          <span class="ld-video-pill">
            <span class="ld-vid-mode-a">{{ t('双语', 'Bilingual') }}</span>
            <span class="ld-vid-mode-b">{{ t('仅原文', 'Original') }}</span>
          </span>
        </div>
      </div>

      <div class="ld-video-mid" aria-hidden="true">
        <span class="ld-video-wave">
          <i></i><i></i><i></i><i></i><i></i>
        </span>
      </div>

      <div class="ld-video-subs-slot ld-lock">
        <div class="ld-sizer ld-video-subs" aria-hidden="true">
          <p class="ld-sub-orig">
            {{ t('When language gets out of the way, ideas travel faster.', '言葉の壁が消えると、思考はもっと速く届く。') }}
          </p>
          <p class="ld-sub-tr-static">
            {{ t('当语言不再成为障碍，思想传播得更快。', 'When language barriers fade, ideas travel faster.') }}
          </p>
        </div>
        <div class="ld-live ld-video-subs">
          <p class="ld-sub-orig">
            {{ t('When language gets out of the way, ideas travel faster.', '言葉の壁が消えると、思考はもっと速く届く。') }}
          </p>
          <div class="ld-sub-tr-wrap">
            <p class="ld-sub-tr ld-collapse-inner">
              {{ t('当语言不再成为障碍，思想传播得更快。', 'When language barriers fade, ideas travel faster.') }}
            </p>
          </div>
        </div>
      </div>

      <div class="ld-video-bar" aria-hidden="true">
        <span class="ld-vplay">▶</span>
        <div class="ld-vtrack"><i></i></div>
        <span class="ld-vcc">CC</span>
      </div>
    </div>
  </div>

  <!-- 10. writing-live: Arrow clicks 写作助手 -> panel opens & reveals draft line-by-line -> arrow clicks 插入回复 -> drops into compose box -->
  <div v-else-if="kind === 'writing-live'" class="ld-frame ld-write">
    <div class="ld-write-grid">
      <div class="ld-write-editor">
        <div class="ld-write-bar">
          <span>Gmail · GitHub · Slack</span>
          <small class="ld-write-safe">{{ t('发送按钮保持未触发', 'Send stays untouched') }}</small>
        </div>
        <div class="ld-write-body">
          <p class="ld-write-draft-out">
            Thank you for the clear feedback. We will update the docs and share the preview tomorrow.
          </p>
          <span class="ld-write-empty">{{ t('等待插入润色后的回复…', 'Ready to insert polished reply…') }}</span>
        </div>
        <div class="ld-write-foot">
          <span class="ld-send-btn">{{ t('发送', 'Send') }}</span>
          <span class="ld-write-trigger">
            <img :src="withBase('/brand-icon.webp')" width="14" height="14" alt="" />
            <span>{{ t('写作助手', 'Writing assistant') }}</span>
            <span class="ld-ripple ld-write-ripple-1"></span>
          </span>
        </div>
      </div>

      <div class="ld-write-panel">
        <div class="ld-write-panel-head">
          <small>{{ t('AI 起草 · 礼貌专业', 'AI draft · Polite & concise') }}</small>
        </div>
        <div class="ld-write-lines">
          <span class="ld-wline ld-wl-1">Thank you for the clear feedback.</span>
          <span class="ld-wline ld-wl-2">We will update the docs and share</span>
          <span class="ld-wline ld-wl-3">the preview tomorrow morning.</span>
        </div>
        <span class="ld-insert-pill">
          <span>{{ t('插入回复', 'Insert reply') }}</span>
          <span class="ld-ripple ld-write-ripple-2"></span>
        </span>
      </div>

      <span class="ld-ptr ld-ptr-arrow ld-write-ptr" aria-hidden="true">
        <svg viewBox="0 0 20 22">
          <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
        </svg>
      </span>
    </div>
  </div>

  <!-- 11. highlight-live: Tactile Alt+H press -> horizontal reading sweep -> 3 key concepts highlight cleanly (padding: 1px 0) + local badge lights up -->
  <div v-else-if="kind === 'highlight-live'" class="ld-frame ld-hl">
    <div class="ld-chrome-bar ld-hl-bar">
      <span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="ld-url">blog.example.org/local-first-reading</span>
      <span class="ld-keycap-group ld-hl-hotkey" aria-hidden="true">
        <kbd class="ld-keycap ld-hl-k1">Alt</kbd>
        <span class="ld-keycap-plus">+</span>
        <kbd class="ld-keycap ld-hl-k2">H</kbd>
      </span>
      <span class="ld-pill-badge ld-pill-success ld-hl-local">
        {{ t('本机分析 · 0 上传', 'On-device · 0 upload') }}
      </span>
    </div>

    <div class="ld-hl-stage">
      <div class="ld-hl-beam" aria-hidden="true"></div>
      <p class="ld-hl-p">
        Long technical posts often hide the main point inside dense prose.
        <mark class="ld-hl-span ld-hls-1">Smart Highlighting ranks key concepts locally</mark>
        so your eyes land on what matters first.
      </p>
      <p class="ld-hl-p">
        Because scoring runs in your browser,
        <mark class="ld-hl-span ld-hls-2">zero page text leaves your device</mark>
        and you can
        <mark class="ld-hl-span ld-hls-3">skim 3× faster before translating in full</mark>.
      </p>
      <div class="ld-hl-foot">
        <span class="ld-hl-count">{{ t('已标出 3 处重点 · 本机评分', '3 key concepts highlighted · Local scoring') }}</span>
      </div>
    </div>
  </div>

  <!-- 12. hotkey-live: 3 clear tactile keycap press cycles (Alt/⌥+T, Control, Shift+Z) immediately triggering live scenes -->
  <div v-else-if="kind === 'hotkey-live'" class="ld-frame ld-hk">
    <div class="ld-hk-bar">
      <span class="ld-hk-chip ld-hk-c1">
        <span class="ld-keycap-group">
          <kbd class="ld-keycap ld-hk-k1">Alt/⌥</kbd>
          <span class="ld-keycap-plus">+</span>
          <kbd class="ld-keycap ld-hk-k1">T</kbd>
        </span>
        <em>{{ t('全文双语', 'Page bilingual') }}</em>
      </span>

      <span class="ld-hk-chip ld-hk-c2">
        <kbd class="ld-keycap ld-hk-k2">Control</kbd>
        <em>{{ t('悬浮单段', 'Hover paragraph') }}</em>
      </span>

      <span class="ld-hk-chip ld-hk-c3">
        <span class="ld-keycap-group">
          <kbd class="ld-keycap ld-hk-k3">Shift</kbd>
          <span class="ld-keycap-plus">+</span>
          <kbd class="ld-keycap ld-hk-k3">Z</kbd>
        </span>
        <em>{{ t('圈选识图', 'Area crop') }}</em>
      </span>
    </div>

    <div class="ld-hk-stage">
      <!-- Invisible expanded sizers lock stage height to max(Scene1, Scene2, Scene3) -->
      <div class="ld-sizer ld-hk-scene" aria-hidden="true">
        <p class="ld-orig">
          {{ t('Design systems keep interfaces calm and predictable across screens.', '设计系统让界面在不同屏幕下都保持克制、可预期。') }}
        </p>
        <p class="ld-tr">
          {{ t('设计系统让界面在不同屏幕下都保持克制、可预期。', 'Design systems keep interfaces calm and predictable across screens.') }}
        </p>
        <p class="ld-orig ld-hk-gap">
          {{ t('Press once to translate the page, and press again to restore.', '按一次开始全文对照，再按一次立即还原原文。') }}
        </p>
        <p class="ld-tr">
          {{ t('按一次开始全文对照，再按一次立即还原原文。', 'Press once to translate the page, and press again to restore.') }}
        </p>
      </div>
      <div class="ld-sizer ld-hk-scene" aria-hidden="true">
        <p class="ld-orig ld-hk-muted">
          {{ t('Most paragraphs are easy enough to read in the original language.', '大多数段落直接看原文就能顺利理解。') }}
        </p>
        <div class="ld-hk-focus">
          <p class="ld-orig">
            {{ t('Point at one tricky paragraph and tap Control to reveal only that block.', '把鼠标停在卡壳的那一段，轻按 Control 只译这一段。') }}
          </p>
          <p class="ld-tr">
            {{ t('把鼠标停在卡壳的那一段，轻按 Control 只译这一段。', 'Point at one tricky paragraph and tap Control to reveal only that block.') }}
          </p>
        </div>
      </div>

      <!-- Scene 1: Alt/⌥ + T -> Full page bilingual -->
      <div class="ld-hk-scene ld-hk-s1">
        <p class="ld-orig">
          {{ t('Design systems keep interfaces calm and predictable across screens.', '设计系统让界面在不同屏幕下都保持克制、可预期。') }}
        </p>
        <div class="ld-hk-tr-wrap ld-hk-tr-1">
          <p class="ld-tr ld-collapse-inner">
            {{ t('设计系统让界面在不同屏幕下都保持克制、可预期。', 'Design systems keep interfaces calm and predictable across screens.') }}
          </p>
        </div>
        <p class="ld-orig ld-hk-gap">
          {{ t('Press once to translate the page, and press again to restore.', '按一次开始全文对照，再按一次立即还原原文。') }}
        </p>
        <div class="ld-hk-tr-wrap ld-hk-tr-2">
          <p class="ld-tr ld-collapse-inner">
            {{ t('按一次开始全文对照，再按一次立即还原原文。', 'Press once to translate the page, and press again to restore.') }}
          </p>
        </div>
      </div>

      <!-- Scene 2: Control + Arrow hover -> Single paragraph -->
      <div class="ld-hk-scene ld-hk-s2">
        <p class="ld-orig ld-hk-muted">
          {{ t('Most paragraphs are easy enough to read in the original language.', '大多数段落直接看原文就能顺利理解。') }}
        </p>
        <div class="ld-hk-focus">
          <p class="ld-orig">
            {{ t('Point at one tricky paragraph and tap Control to reveal only that block.', '把鼠标停在卡壳的那一段，轻按 Control 只译这一段。') }}
          </p>
          <div class="ld-hk-tr-wrap ld-hk-tr-focus">
            <p class="ld-tr ld-collapse-inner">
              {{ t('把鼠标停在卡壳的那一段，轻按 Control 只译这一段。', 'Point at one tricky paragraph and tap Control to reveal only that block.') }}
            </p>
          </div>
          <span class="ld-ptr ld-ptr-arrow ld-hk-ptr" aria-hidden="true">
            <svg viewBox="0 0 20 22">
              <path d="M2 1.8v16.4l4.1-3.9 2.7 5.7 2.5-1.2-2.7-5.6 5.6-.3Z" fill="#172033" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
            </svg>
          </span>
        </div>
      </div>

      <!-- Scene 3: Shift + Z + Crosshair drag -> Area crop -->
      <div class="ld-hk-scene ld-hk-s3">
        <div class="ld-hk-crop-wrap">
          <div class="ld-hk-diagram">
            <small>{{ t('FIG. 2 · ARCHITECTURE', '图 2 · 本地架构') }}</small>
            <strong>{{ t('Local OCR + Layout', '本地识图与排版还原') }}</strong>
            <div class="ld-hk-marquee" aria-hidden="true"></div>
            <span class="ld-ptr ld-ptr-crosshair ld-hk-cross" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M12 2v7M12 15v7M2 12h7M15 12h7" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" />
                <path d="M12 2v7M12 15v7M2 12h7M15 12h7" fill="none" stroke="#172033" stroke-width="1.8" stroke-linecap="round" />
              </svg>
            </span>
          </div>
          <div class="ld-hk-result">
            <small>{{ t('圈选译文', 'Area result') }}</small>
            <strong>{{ t('图 2 · 本地识图与排版', 'Fig. 2 · Local OCR & layout') }}</strong>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ==========================================================================
   1. pin-toolbar (7.2s cycle)
   ========================================================================== */
.ld-pin-tools {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.ld-pin-done-badge {
  animation: ld-pin-badge 7.2s ease-in-out infinite;
}

.ld-pin-toolbar-icon {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  overflow: hidden;
  animation: ld-pin-toolbar-pop 7.2s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-pin-puzzle {
  position: relative;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
  animation: ld-pin-puzzle-active 7.2s ease-in-out infinite;
}

.ld-pin-puzzle svg,
.ld-ext-pin-btn svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.ld-pin-ripple-puzzle {
  left: 50%;
  top: 50%;
  animation: ld-pin-ripple-1 7.2s ease-out infinite;
}

.ld-pin-stage {
  position: relative;
  height: 176px;
  padding: 20px 22px;
  background: var(--fr-docs-surface, #ffffff);
}

.ld-pin-skeleton {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 58%;
}

.ld-pin-skeleton i {
  display: block;
  height: 9px;
  border-radius: 99px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
}

.ld-ext-popover {
  position: absolute;
  top: 8px;
  right: 14px;
  width: 236px;
  padding: 10px 12px 12px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.1));
  transform-origin: top right;
  animation: ld-pin-popover 7.2s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-ext-head {
  font-size: 11px;
  font-weight: 600;
  color: var(--fr-docs-muted, #5d6678);
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
}

.ld-ext-row {
  display: flex;
  align-items: center;
  gap: 9px;
}

.ld-ext-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  line-height: 1.3;
}

.ld-ext-meta strong {
  font-size: 12.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-ext-meta small {
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-ext-pin-btn {
  position: relative;
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
  animation: ld-pin-btn-fill 7.2s ease-in-out infinite;
}

.ld-ext-pin-btn svg {
  animation: ld-pin-icon-fill 7.2s ease-in-out infinite;
}

.ld-pin-ripple-btn {
  left: 50%;
  top: 50%;
  animation: ld-pin-ripple-2 7.2s ease-out infinite;
}

/* Pointer anchored to right edge of .ld-pin frame so it hits Puzzle (top:21px, right:24px) & Pin button (top:105px, right:38px) cleanly */
.ld-pin-ptr {
  top: 0;
  right: 0;
  animation: ld-pin-ptr-move 7.2s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-pin-ptr-move {
  0%, 8% {
    opacity: 0;
    transform: translate(-120px, 118px) scale(1);
  }
  12% {
    opacity: 1;
    transform: translate(-96px, 84px) scale(1);
  }
  19% {
    opacity: 1;
    transform: translate(-18px, 18px) scale(1);
  }
  22% {
    opacity: 1;
    transform: translate(-18px, 20px) scale(0.9);
  }
  26% {
    opacity: 1;
    transform: translate(-18px, 18px) scale(1);
  }
  38% {
    opacity: 1;
    transform: translate(-30px, 102px) scale(1);
  }
  45% {
    opacity: 1;
    transform: translate(-30px, 102px) scale(1);
  }
  48% {
    opacity: 1;
    transform: translate(-30px, 104px) scale(0.9);
  }
  53%, 68% {
    opacity: 1;
    transform: translate(-30px, 102px) scale(1);
  }
  78%, 100% {
    opacity: 0;
    transform: translate(-64px, 128px) scale(1);
  }
}

@keyframes ld-pin-ripple-1 {
  0%, 20% { opacity: 0; transform: scale(0.3); }
  23% { opacity: 0.95; transform: scale(0.8); }
  32%, 100% { opacity: 0; transform: scale(1.65); }
}

@keyframes ld-pin-ripple-2 {
  0%, 46% { opacity: 0; transform: scale(0.3); }
  49% { opacity: 0.95; transform: scale(0.8); }
  58%, 100% { opacity: 0; transform: scale(1.65); }
}

@keyframes ld-pin-puzzle-active {
  0%, 20%, 72%, 100% {
    border-color: var(--fr-docs-line, #e7eaf1);
    color: var(--fr-docs-muted, #5d6678);
    background: var(--fr-docs-surface, #ffffff);
  }
  23%, 68% {
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    color: var(--vp-c-brand-1, #d4235a);
    background: var(--fr-docs-brand-soft, #fff0f5);
  }
}

@keyframes ld-pin-popover {
  0%, 22% {
    opacity: 0;
    transform: translateY(-8px) scale(0.95);
  }
  29%, 67% {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
  74%, 100% {
    opacity: 0;
    transform: translateY(-6px) scale(0.96);
  }
}

@keyframes ld-pin-btn-fill {
  0%, 47% {
    border-color: var(--fr-docs-line, #e7eaf1);
    background: transparent;
    color: var(--fr-docs-muted, #5d6678);
  }
  51%, 88% {
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    background: var(--fr-docs-brand-soft, #fff0f5);
    color: var(--vp-c-brand-1, #d4235a);
  }
  94%, 100% {
    border-color: var(--fr-docs-line, #e7eaf1);
    background: transparent;
    color: var(--fr-docs-muted, #5d6678);
  }
}

@keyframes ld-pin-icon-fill {
  0%, 47% { fill: none; }
  51%, 88% { fill: var(--fr-docs-brand, #ef4776); }
  94%, 100% { fill: none; }
}

@keyframes ld-pin-toolbar-pop {
  0%, 49% {
    width: 0;
    opacity: 0;
    border-width: 0;
    transform: scale(0.35);
  }
  56% {
    width: 24px;
    opacity: 1;
    border-width: 1px;
    transform: scale(1.12);
  }
  61%, 88% {
    width: 24px;
    opacity: 1;
    border-width: 1px;
    transform: scale(1);
  }
  95%, 100% {
    width: 0;
    opacity: 0;
    border-width: 0;
    transform: scale(0.35);
  }
}

@keyframes ld-pin-badge {
  0%, 52% { opacity: 0; transform: translateY(3px); }
  59%, 88% { opacity: 1; transform: translateY(0); }
  95%, 100% { opacity: 0; transform: translateY(3px); }
}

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

/* ==========================================================================
   3. webpage-live (8.8s cycle) — Alt+T press -> bilingual -> click toggle -> originals ACTUALLY collapse
   ========================================================================== */
.ld-web-k1,
.ld-web-k2 {
  animation: ld-web-key-press 8.8s ease-in-out infinite;
}

.ld-web-mode-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  color: var(--fr-docs-ink, #172033);
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
  animation: ld-web-mode-pill 8.8s ease-in-out infinite;
}

.ld-web-mode-btn svg {
  width: 13px;
  height: 13px;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-web-mode-swap {
  display: grid;
}

.ld-web-mode-a,
.ld-web-mode-b {
  grid-area: 1 / 1;
  white-space: nowrap;
}

.ld-web-mode-a {
  animation: ld-web-mode-a 8.8s ease-in-out infinite;
}

.ld-web-mode-b {
  animation: ld-web-mode-b 8.8s ease-in-out infinite;
}

.ld-web-ripple {
  left: 50%;
  top: 50%;
  animation: ld-web-ripple-anim 8.8s ease-out infinite;
}

.ld-web-body {
  background: var(--fr-docs-surface, #ffffff);
}

.ld-web-article {
  padding: 18px 22px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ld-web-h {
  font-size: 15.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
  line-height: 1.35;
}

.ld-web-para {
  display: flex;
  flex-direction: column;
}

.ld-web-orig-static {
  margin-bottom: 6px;
}

.ld-web-orig-wrap {
  display: grid;
  grid-template-rows: 1fr;
  animation: ld-web-orig-collapse 8.8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-web-tr-wrap {
  display: grid;
  grid-template-rows: 0fr;
  animation: ld-web-tr-show 8.8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-web-tr-2 {
  animation-delay: 0.14s;
}

.ld-web-ptr {
  top: 0;
  right: 0;
  animation: ld-web-ptr-move 8.8s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-web-key-press {
  0%, 10% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  14%, 20% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
  25%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
}

@keyframes ld-web-ptr-move {
  0%, 44% {
    opacity: 0;
    transform: translate(-110px, 118px) scale(1);
  }
  51% {
    opacity: 1;
    transform: translate(-44px, 18px) scale(1);
  }
  54% {
    opacity: 1;
    transform: translate(-44px, 20px) scale(0.9);
  }
  58%, 68% {
    opacity: 1;
    transform: translate(-44px, 18px) scale(1);
  }
  75%, 100% {
    opacity: 0;
    transform: translate(-88px, 78px) scale(1);
  }
}

@keyframes ld-web-ripple-anim {
  0%, 52% { opacity: 0; transform: scale(0.3); }
  55% { opacity: 0.95; transform: scale(0.85); }
  64%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-web-mode-pill {
  0%, 53% {
    border-color: var(--fr-docs-line, #e7eaf1);
    background: var(--fr-docs-surface, #ffffff);
    color: var(--fr-docs-ink, #172033);
  }
  56%, 86% {
    border-color: var(--fr-docs-brand-border, #f3cdd9);
    background: var(--fr-docs-brand-soft, #fff0f5);
    color: var(--vp-c-brand-1, #d4235a);
  }
  92%, 100% {
    border-color: var(--fr-docs-line, #e7eaf1);
    background: var(--fr-docs-surface, #ffffff);
    color: var(--fr-docs-ink, #172033);
  }
}

@keyframes ld-web-mode-a {
  0%, 54% { opacity: 1; }
  57%, 86% { opacity: 0; }
  92%, 100% { opacity: 1; }
}

@keyframes ld-web-mode-b {
  0%, 54% { opacity: 0; }
  57%, 86% { opacity: 1; }
  92%, 100% { opacity: 0; }
}

@keyframes ld-web-orig-collapse {
  0%, 55% {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-bottom: 6px;
  }
  63%, 84% {
    grid-template-rows: 0fr;
    opacity: 0;
    margin-bottom: 0;
  }
  93%, 100% {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-bottom: 6px;
  }
}

@keyframes ld-web-tr-show {
  0%, 16% {
    grid-template-rows: 0fr;
    opacity: 0;
    transform: translateY(-4px);
  }
  25%, 85% {
    grid-template-rows: 1fr;
    opacity: 1;
    transform: translateY(0);
  }
  94%, 100% {
    grid-template-rows: 0fr;
    opacity: 0;
    transform: translateY(-4px);
  }
}

/* ==========================================================================
   4. selection-live (7.6s cycle) — I-beam relative to phrase -> icon pops -> arrow clicks -> card opens
   ========================================================================== */
.ld-sel-stage {
  padding: 20px 22px 22px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.ld-sel-text {
  font-size: 14px;
  line-height: 1.75;
  color: var(--fr-docs-ink, #172033);
}

.ld-sel-phrase {
  position: relative;
  display: inline-block;
  padding: 0 2px;
  z-index: 1;
}

.ld-sel-phrase-text {
  position: relative;
  z-index: 2;
}

.ld-sel-hl {
  position: absolute;
  inset: 1px 0;
  border-radius: 4px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  box-shadow: inset 0 0 0 1px var(--fr-docs-brand-border, #f3cdd9);
  transform-origin: left center;
  z-index: 1;
  animation: ld-sel-hl-sweep 7.6s ease-in-out infinite;
}

.ld-sel-ibeam {
  top: 2px;
  left: 0;
  animation: ld-sel-ibeam-drag 7.6s ease-in-out infinite;
}

.ld-sel-trigger {
  position: absolute;
  top: -26px;
  right: -6px;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  box-shadow: 0 4px 12px rgba(22, 27, 38, 0.14);
  z-index: 10;
  animation: ld-sel-trigger-pop 7.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-sel-ripple {
  left: 50%;
  top: 50%;
  animation: ld-sel-ripple-anim 7.6s ease-out infinite;
}

.ld-sel-arrow {
  top: -16px;
  right: -12px;
  animation: ld-sel-arrow-click 7.6s ease-in-out infinite;
}

.ld-sel-card {
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.1));
  display: flex;
  flex-direction: column;
  gap: 8px;
  animation: ld-sel-card-open 7.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-sel-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ld-sel-card-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--fr-docs-ink, #172033);
}

.ld-sel-wave {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 12px;
  margin-left: 2px;
}

.ld-sel-wave i {
  width: 2.5px;
  height: 6px;
  border-radius: 99px;
  background: var(--fr-docs-brand, #ef4776);
  animation: ld-wave-bar 1.1s ease-in-out infinite;
}

.ld-sel-wave i:nth-child(2) { animation-delay: 0.18s; }
.ld-sel-wave i:nth-child(3) { animation-delay: 0.36s; }

.ld-sel-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-sel-tabs span {
  padding: 2px 6px;
  border-radius: 5px;
}

.ld-sel-tab-active {
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
  font-weight: 600;
}

.ld-sel-orig {
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-sel-tr {
  font-size: 14px;
  font-weight: 600;
  color: var(--vp-c-brand-1, #d4235a);
}

@keyframes ld-sel-hl-sweep {
  0%, 10% { transform: scaleX(0); opacity: 0; }
  12% { transform: scaleX(0); opacity: 1; }
  30%, 88% { transform: scaleX(1); opacity: 1; }
  95%, 100% { transform: scaleX(0); opacity: 0; }
}

@keyframes ld-sel-ibeam-drag {
  0%, 8% { opacity: 0; left: 0%; }
  11% { opacity: 1; left: 0%; }
  30% { opacity: 1; left: 98%; }
  35%, 100% { opacity: 0; left: 98%; }
}

@keyframes ld-sel-trigger-pop {
  0%, 30% { opacity: 0; transform: translateY(4px) scale(0.75); }
  36%, 54% { opacity: 1; transform: translateY(0) scale(1); }
  60%, 100% { opacity: 0; transform: translateY(-2px) scale(0.88); }
}

@keyframes ld-sel-arrow-click {
  0%, 36% { opacity: 0; transform: translate(26px, 24px) scale(1); }
  44% { opacity: 1; transform: translate(-2px, 0) scale(1); }
  47% { opacity: 1; transform: translate(-2px, 2px) scale(0.9); }
  52% { opacity: 1; transform: translate(-2px, 0) scale(1); }
  59%, 100% { opacity: 0; transform: translate(18px, 16px) scale(1); }
}

@keyframes ld-sel-ripple-anim {
  0%, 45% { opacity: 0; transform: scale(0.3); }
  48% { opacity: 0.95; transform: scale(0.85); }
  57%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-sel-card-open {
  0%, 48% { opacity: 0; transform: translateY(8px) scale(0.98); }
  55%, 88% { opacity: 1; transform: translateY(0) scale(1); }
  95%, 100% { opacity: 0; transform: translateY(6px) scale(0.98); }
}

@keyframes ld-wave-bar {
  0%, 100% { transform: scaleY(0.5); }
  50% { transform: scaleY(1.7); }
}

/* ==========================================================================
   5. hover-live (8.0s cycle) — Arrow + Control on P1 -> transfers cleanly to P2
   ========================================================================== */
.ld-hover-stage {
  position: relative;
}

.ld-hover-list {
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ld-hover-p {
  padding: 11px 13px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ld-hp-1 {
  animation: ld-hp1-focus 8s ease-in-out infinite;
}

.ld-hp-2 {
  animation: ld-hp2-focus 8s ease-in-out infinite;
}

.ld-htr-wrap {
  display: grid;
  grid-template-rows: 0fr;
}

.ld-htr-1 {
  animation: ld-htr1-reveal 8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-htr-2 {
  animation: ld-htr2-reveal 8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-hover-cursor-rig {
  position: absolute;
  top: 0;
  left: 0;
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
  pointer-events: none;
  z-index: 20;
  animation: ld-hover-rig-move 8s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

.ld-hover-ptr {
  position: static;
}

.ld-hover-ctrl {
  margin-top: 8px;
  animation: ld-hover-ctrl-press 8s ease-in-out infinite;
}

@keyframes ld-hover-rig-move {
  0%, 8% { opacity: 0; transform: translate(34px, 6px); }
  14%, 44% { opacity: 1; transform: translate(110px, 30px); }
  54%, 84% { opacity: 1; transform: translate(118px, 128px); }
  92%, 100% { opacity: 0; transform: translate(118px, 146px); }
}

@keyframes ld-hover-ctrl-press {
  0%, 15% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  18%, 26% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
  31%, 54% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  57%, 65% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
  70%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
}

@keyframes ld-hp1-focus {
  0%, 15% {
    background: transparent;
    border-color: transparent;
  }
  19%, 47% {
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand-border, #f3cdd9);
  }
  53%, 100% {
    background: transparent;
    border-color: transparent;
  }
}

@keyframes ld-hp2-focus {
  0%, 53% {
    background: transparent;
    border-color: transparent;
  }
  57%, 86% {
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand-border, #f3cdd9);
  }
  94%, 100% {
    background: transparent;
    border-color: transparent;
  }
}

@keyframes ld-htr1-reveal {
  0%, 18% { grid-template-rows: 0fr; opacity: 0; transform: translateY(-4px); }
  26%, 88% { grid-template-rows: 1fr; opacity: 1; transform: translateY(0); }
  95%, 100% { grid-template-rows: 0fr; opacity: 0; transform: translateY(-4px); }
}

@keyframes ld-htr2-reveal {
  0%, 57% { grid-template-rows: 0fr; opacity: 0; transform: translateY(-4px); }
  65%, 88% { grid-template-rows: 1fr; opacity: 1; transform: translateY(0); }
  95%, 100% { grid-template-rows: 0fr; opacity: 0; transform: translateY(-4px); }
}

/* ==========================================================================
   6. input-live (7.8s cycle) — Caret at end -> 1/3 2/3 3/3 Space taps -> morph to EN -> Send untouched
   ========================================================================== */
.ld-chat-box {
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ld-chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ld-chat-ch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-input-toast {
  animation: ld-input-toast-show 7.8s ease-in-out infinite;
}

.ld-chat-field {
  position: relative;
  display: grid;
  align-items: center;
  min-height: 54px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line-strong, #d2d7e2);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  overflow: hidden;
  animation: ld-chat-field-border 7.8s ease-in-out infinite;
}

.ld-chat-shimmer {
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent, rgba(239, 71, 118, 0.16), transparent);
  transform: translateX(-100%);
  pointer-events: none;
  animation: ld-chat-shimmer-pass 7.8s ease-in-out infinite;
}

.ld-typed-src,
.ld-typed-dst {
  grid-area: 1 / 1;
  font-size: 13.5px;
  line-height: 1.5;
}

.ld-typed-src {
  color: var(--fr-docs-ink, #172033);
  animation: ld-typed-src-fade 7.8s ease-in-out infinite;
}

.ld-typed-dst {
  color: var(--vp-c-brand-1, #d4235a);
  font-weight: 500;
  animation: ld-typed-dst-fade 7.8s ease-in-out infinite;
}

.ld-caret {
  display: inline-block;
  width: 1.5px;
  height: 15px;
  margin-left: 2px;
  vertical-align: -2px;
  background: var(--vp-c-brand-1, #d4235a);
  animation: ld-caret-blink 0.9s steps(2, start) infinite;
}

.ld-chat-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.ld-space-rig {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ld-space-bar {
  position: relative;
  min-width: 78px;
  height: 26px;
  animation: ld-space-tap3 7.8s ease-in-out infinite;
}

.ld-space-ripple {
  left: 50%;
  top: 50%;
  animation: ld-space-ripples 7.8s ease-out infinite;
}

.ld-space-counter {
  display: grid;
  min-width: 30px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-space-counter i {
  grid-area: 1 / 1;
  font-style: normal;
}

.ld-sc-1 { animation: ld-sc1 7.8s linear infinite; }
.ld-sc-2 { animation: ld-sc2 7.8s linear infinite; }
.ld-sc-3 { animation: ld-sc3 7.8s linear infinite; }

.ld-send-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ld-send-safe {
  font-size: 10.5px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 5px 14px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line-strong, #d2d7e2);
  background: var(--fr-docs-surface, #ffffff);
  color: var(--fr-docs-muted, #5d6678);
  font-size: 11.5px;
  font-weight: 600;
}

@keyframes ld-caret-blink {
  0%, 49% { opacity: 1; }
  50%, 100% { opacity: 0; }
}

@keyframes ld-space-tap3 {
  0%, 21%, 28%, 31%, 38%, 41%, 48%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  24%, 34%, 44% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
}

@keyframes ld-space-ripples {
  0%, 22% { opacity: 0; transform: scale(0.3); }
  25% { opacity: 0.9; transform: scale(0.9); }
  30% { opacity: 0; transform: scale(1.65); }
  32% { opacity: 0; transform: scale(0.3); }
  35% { opacity: 0.9; transform: scale(0.9); }
  40% { opacity: 0; transform: scale(1.65); }
  42% { opacity: 0; transform: scale(0.3); }
  45% { opacity: 0.95; transform: scale(0.95); }
  52%, 100% { opacity: 0; transform: scale(1.75); }
}

@keyframes ld-sc1 {
  0%, 22% { opacity: 0; }
  24%, 32% { opacity: 1; }
  33%, 100% { opacity: 0; }
}

@keyframes ld-sc2 {
  0%, 32% { opacity: 0; }
  34%, 42% { opacity: 1; }
  43%, 100% { opacity: 0; }
}

@keyframes ld-sc3 {
  0%, 42% { opacity: 0; }
  44%, 64% { opacity: 1; }
  70%, 100% { opacity: 0; }
}

@keyframes ld-chat-shimmer-pass {
  0%, 46% { transform: translateX(-100%); }
  58%, 100% { transform: translateX(120%); }
}

@keyframes ld-chat-field-border {
  0%, 47% { border-color: var(--fr-docs-line-strong, #d2d7e2); }
  52%, 88% { border-color: var(--fr-docs-brand-border, #f3cdd9); }
  94%, 100% { border-color: var(--fr-docs-line-strong, #d2d7e2); }
}

@keyframes ld-typed-src-fade {
  0%, 48% { opacity: 1; transform: translateY(0); }
  53%, 88% { opacity: 0; transform: translateY(-4px); }
  94%, 100% { opacity: 1; transform: translateY(0); }
}

@keyframes ld-typed-dst-fade {
  0%, 49% { opacity: 0; transform: translateY(4px); }
  55%, 88% { opacity: 1; transform: translateY(0); }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}

@keyframes ld-input-toast-show {
  0%, 51% { opacity: 0; transform: translateY(3px); }
  57%, 88% { opacity: 1; transform: translateY(0); }
  94%, 100% { opacity: 0; transform: translateY(3px); }
}

/* ==========================================================================
   7. image-live (7.8s cycle) — Hover poster -> badge pops & clicks -> local OCR scan -> in-place bubble morph
   ========================================================================== */
.ld-img-stage {
  padding: 16px 18px;
  background: var(--fr-docs-canvas, #f6f7fa);
}

.ld-poster {
  position: relative;
  border-radius: 11px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: linear-gradient(135deg, #fff5f8 0%, #f5f7ff 100%);
  padding: 18px 20px 22px;
  min-height: 172px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
}

:global(.dark) .ld-poster {
  background: linear-gradient(135deg, #271e26 0%, #1d2331 100%);
}

.ld-poster-decor {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}

.ld-poster-sun {
  position: absolute;
  right: -28px;
  top: -28px;
  width: 120px;
  height: 120px;
  border-radius: 50%;
  background: rgba(239, 71, 118, 0.12);
}

.ld-poster-wave {
  position: absolute;
  left: -30px;
  bottom: -55px;
  width: 220px;
  height: 100px;
  border-radius: 50%;
  background: rgba(37, 99, 166, 0.08);
}

.ld-poster-top {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.ld-poster-kicker {
  display: grid;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-img-action-badge {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  box-shadow: 0 4px 12px rgba(22, 27, 38, 0.12);
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-brand-1, #d4235a);
  animation: ld-img-badge-pop 7.8s ease-in-out infinite;
}

.ld-img-ripple {
  left: 50%;
  top: 50%;
  animation: ld-img-ripple-anim 7.8s ease-out infinite;
}

.ld-poster-bubble {
  position: relative;
  z-index: 2;
  align-self: flex-start;
  display: grid;
  padding: 11px 16px;
  border-radius: 16px 16px 16px 4px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1.5px solid var(--fr-docs-line-strong, #d2d7e2);
  box-shadow: 0 4px 14px rgba(22, 27, 38, 0.07);
  font-size: 15px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
  animation: ld-img-bubble-highlight 7.8s ease-in-out infinite;
}

.ld-poster-sub {
  position: relative;
  z-index: 2;
  display: grid;
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-img-t-orig,
.ld-img-t-new {
  grid-area: 1 / 1;
}

.ld-img-t-orig {
  animation: ld-img-orig-out 7.8s ease-in-out infinite;
}

.ld-img-t-new {
  color: var(--vp-c-brand-1, #d4235a);
  animation: ld-img-new-in 7.8s ease-in-out infinite;
}

.ld-ocr-beam {
  position: absolute;
  left: 0;
  right: 0;
  height: 28px;
  top: -32px;
  background: linear-gradient(180deg, transparent, rgba(239, 71, 118, 0.24), var(--fr-docs-brand, #ef4776));
  z-index: 6;
  pointer-events: none;
  animation: ld-ocr-sweep 7.8s ease-in-out infinite;
}

.ld-ocr-badge {
  position: absolute;
  right: 16px;
  bottom: 14px;
  z-index: 4;
  animation: ld-ocr-badge-show 7.8s ease-in-out infinite;
}

.ld-img-ptr {
  top: 0;
  right: 0;
  animation: ld-img-ptr-move 7.8s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-img-ptr-move {
  0%, 8% { opacity: 0; transform: translate(-180px, 115px) scale(1); }
  15% { opacity: 1; transform: translate(-140px, 84px) scale(1); }
  25% { opacity: 1; transform: translate(-52px, 24px) scale(1); }
  28% { opacity: 1; transform: translate(-52px, 26px) scale(0.9); }
  34%, 44% { opacity: 1; transform: translate(-52px, 24px) scale(1); }
  52%, 100% { opacity: 0; transform: translate(-90px, 76px) scale(1); }
}

@keyframes ld-img-badge-pop {
  0%, 12% { opacity: 0; transform: translateY(-4px) scale(0.9); }
  18%, 42% { opacity: 1; transform: translateY(0) scale(1); }
  48%, 100% { opacity: 0; transform: translateY(-4px) scale(0.92); }
}

@keyframes ld-img-ripple-anim {
  0%, 26% { opacity: 0; transform: scale(0.3); }
  29% { opacity: 0.95; transform: scale(0.85); }
  38%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-ocr-sweep {
  0%, 30% { opacity: 0; top: -32px; }
  34% { opacity: 1; top: -10px; }
  50% { opacity: 1; top: 105%; }
  54%, 100% { opacity: 0; top: 105%; }
}

@keyframes ld-img-orig-out {
  0%, 42% { opacity: 1; }
  48%, 88% { opacity: 0; }
  94%, 100% { opacity: 1; }
}

@keyframes ld-img-new-in {
  0%, 42% { opacity: 0; }
  48%, 88% { opacity: 1; }
  94%, 100% { opacity: 0; }
}

@keyframes ld-img-bubble-highlight {
  0%, 44% { border-color: var(--fr-docs-line-strong, #d2d7e2); }
  50%, 88% { border-color: var(--fr-docs-brand-border, #f3cdd9); }
  94%, 100% { border-color: var(--fr-docs-line-strong, #d2d7e2); }
}

@keyframes ld-ocr-badge-show {
  0%, 34% { opacity: 0; transform: translateY(4px); }
  42%, 88% { opacity: 1; transform: translateY(0); }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}

/* ==========================================================================
   8. area-live (8.0s cycle) — Shift+Z press -> dim -> crosshair drags marquee -> result card opens
   ========================================================================== */
.ld-area-k1,
.ld-area-k2 {
  animation: ld-area-key-press 8s ease-in-out infinite;
}

.ld-area-canvas {
  position: relative;
  min-height: 184px;
  padding: 20px;
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  gap: 16px;
  align-items: center;
  background: var(--fr-docs-surface, #ffffff);
}

.ld-area-chart {
  position: relative;
  padding: 16px 18px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  display: flex;
  flex-direction: column;
  gap: 5px;
  z-index: 1;
}

.ld-area-chart small {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-area-chart strong {
  font-size: 14.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-area-chart p {
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-area-dim {
  position: absolute;
  inset: 0;
  background: rgba(15, 23, 42, 0.14);
  pointer-events: none;
  z-index: 4;
  animation: ld-area-dim-fade 8s ease-in-out infinite;
}

:global(.dark) .ld-area-dim {
  background: rgba(0, 0, 0, 0.34);
}

.ld-area-marquee {
  position: absolute;
  top: 26px;
  left: 16px;
  border: 2px dashed var(--fr-docs-brand, #ef4776);
  background: rgba(239, 71, 118, 0.08);
  border-radius: 8px;
  pointer-events: none;
  z-index: 8;
  animation: ld-area-marquee-drag 8s cubic-bezier(0.35, 0, 0.25, 1) infinite;
}

.ld-area-marquee-tag {
  position: absolute;
  top: -19px;
  left: 0;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--fr-docs-brand-action, #eb3a70);
  color: #ffffff;
  font-size: 9.5px;
  font-weight: 700;
  white-space: nowrap;
}

.ld-area-cross {
  top: 26px;
  left: 16px;
  animation: ld-area-cross-drag 8s cubic-bezier(0.35, 0, 0.25, 1) infinite;
}

.ld-area-card {
  position: relative;
  z-index: 10;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.1));
  display: flex;
  flex-direction: column;
  gap: 5px;
  animation: ld-area-card-open 8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-area-card-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.ld-area-card-head small {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-area-card strong {
  font-size: 14px;
  color: var(--fr-docs-ink, #172033);
}

.ld-area-card p {
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

@keyframes ld-area-key-press {
  0%, 10% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  14%, 20% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
  25%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
}

@keyframes ld-area-dim-fade {
  0%, 16% { opacity: 0; }
  22%, 52% { opacity: 1; }
  58%, 100% { opacity: 0; }
}

@keyframes ld-area-marquee-drag {
  0%, 20% { opacity: 0; width: 0; height: 0; }
  22% { opacity: 1; width: 0; height: 0; }
  50%, 86% { opacity: 1; width: calc(52% - 16px); height: 128px; }
  94%, 100% { opacity: 0; width: calc(52% - 16px); height: 128px; }
}

@keyframes ld-area-cross-drag {
  0%, 18% { opacity: 0; left: 16px; top: 26px; }
  22% { opacity: 1; left: 16px; top: 26px; }
  50% { opacity: 1; left: 52%; top: 154px; }
  56%, 100% { opacity: 0; left: 52%; top: 154px; }
}

@keyframes ld-area-card-open {
  0%, 50% { opacity: 0; transform: translateX(-8px) scale(0.96); }
  57%, 88% { opacity: 1; transform: translateX(0) scale(1); }
  95%, 100% { opacity: 0; transform: translateX(-6px) scale(0.97); }
}

/* ==========================================================================
   9. video-live (8.4s cycle) — Dark stage + timeline + wave + Alt+M toggles Bilingual <-> Original
   ========================================================================== */
.ld-video-screen {
  position: relative;
  min-height: 204px;
  padding: 14px 18px 14px;
  background: linear-gradient(155deg, #131826 0%, #1d2233 58%, #261b29 100%);
  color: #f3f5fa;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 12px;
  overflow: hidden;
}

.ld-video-glow {
  position: absolute;
  width: 240px;
  height: 140px;
  right: -40px;
  top: -30px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(239, 71, 118, 0.24), transparent 70%);
  pointer-events: none;
}

.ld-video-top {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.ld-video-sites {
  font-size: 11px;
  color: rgba(241, 243, 247, 0.72);
}

.ld-video-controls {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ld-video-hotkey .ld-keycap {
  background: rgba(255, 255, 255, 0.12);
  border-color: rgba(255, 255, 255, 0.28);
  color: #ffffff;
  box-shadow: none;
}

.ld-video-hotkey .ld-keycap-plus {
  color: rgba(255, 255, 255, 0.7);
}

.ld-vid-k1,
.ld-vid-k2 {
  animation: ld-vid-key-press 8.4s ease-in-out infinite;
}

.ld-video-pill {
  display: grid;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid rgba(255, 133, 171, 0.45);
  background: rgba(239, 71, 118, 0.22);
  color: #ffd3e1;
  font-size: 10.5px;
  font-weight: 700;
  animation: ld-vid-pill-state 8.4s ease-in-out infinite;
}

.ld-vid-mode-a,
.ld-vid-mode-b {
  grid-area: 1 / 1;
  text-align: center;
  white-space: nowrap;
}

.ld-vid-mode-a { animation: ld-vid-mode-a 8.4s ease-in-out infinite; }
.ld-vid-mode-b { animation: ld-vid-mode-b 8.4s ease-in-out infinite; }

.ld-video-mid {
  position: relative;
  z-index: 2;
  display: flex;
  justify-content: center;
  align-items: center;
  height: 22px;
}

.ld-video-wave {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 18px;
}

.ld-video-wave i {
  width: 3px;
  height: 7px;
  border-radius: 99px;
  background: rgba(255, 133, 171, 0.65);
  animation: ld-wave-bar 1.2s ease-in-out infinite;
}

.ld-video-wave i:nth-child(2) { animation-delay: 0.15s; height: 12px; }
.ld-video-wave i:nth-child(3) { animation-delay: 0.3s; height: 15px; }
.ld-video-wave i:nth-child(4) { animation-delay: 0.45s; height: 10px; }
.ld-video-wave i:nth-child(5) { animation-delay: 0.6s; height: 6px; }

.ld-video-subs-slot {
  position: relative;
  z-index: 2;
  width: 100%;
  display: flex;
  justify-content: center;
}

.ld-video-subs-slot > .ld-live {
  inset: auto auto 0 50%;
  transform: translateX(-50%);
  width: max-content;
  max-width: 92%;
}

.ld-video-subs {
  text-align: center;
  padding: 9px 16px;
  border-radius: 9px;
  background: rgba(11, 14, 22, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.1);
  max-width: 92%;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.ld-sub-orig {
  font-size: 13.5px;
  font-weight: 600;
  color: #ffffff;
  line-height: 1.45;
}

.ld-sub-tr-static {
  font-size: 13px;
  color: #ff9abb;
  line-height: 1.45;
  margin-top: 2px;
}

.ld-sub-tr-wrap {
  display: grid;
  grid-template-rows: 1fr;
  animation: ld-sub-tr-toggle 8.4s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-sub-tr {
  font-size: 13px;
  color: #ff9abb;
  line-height: 1.45;
}

.ld-video-bar {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 10px;
  color: rgba(255, 255, 255, 0.8);
}

.ld-vtrack {
  flex: 1;
  height: 4px;
  border-radius: 99px;
  background: rgba(255, 255, 255, 0.18);
  overflow: hidden;
}

.ld-vtrack i {
  display: block;
  height: 100%;
  background: var(--fr-docs-brand, #ef4776);
  animation: ld-vprogress 8.4s linear infinite;
}

.ld-vcc {
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  font-weight: 700;
}

@keyframes ld-vid-key-press {
  0%, 40%, 51%, 76%, 87%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: rgba(255, 255, 255, 0.12);
    border-color: rgba(255, 255, 255, 0.28);
  }
  44%, 48%, 80%, 84% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: rgba(239, 71, 118, 0.36);
    border-color: #ff85ab;
  }
}

@keyframes ld-vid-pill-state {
  0%, 45% {
    border-color: rgba(255, 133, 171, 0.45);
    background: rgba(239, 71, 118, 0.22);
    color: #ffd3e1;
  }
  49%, 80% {
    border-color: rgba(255, 255, 255, 0.28);
    background: rgba(255, 255, 255, 0.12);
    color: #ffffff;
  }
  84%, 100% {
    border-color: rgba(255, 133, 171, 0.45);
    background: rgba(239, 71, 118, 0.22);
    color: #ffd3e1;
  }
}

@keyframes ld-vid-mode-a {
  0%, 45% { opacity: 1; }
  49%, 80% { opacity: 0; }
  84%, 100% { opacity: 1; }
}

@keyframes ld-vid-mode-b {
  0%, 45% { opacity: 0; }
  49%, 80% { opacity: 1; }
  84%, 100% { opacity: 0; }
}

@keyframes ld-sub-tr-toggle {
  0%, 45% { grid-template-rows: 1fr; opacity: 1; margin-top: 2px; }
  51%, 79% { grid-template-rows: 0fr; opacity: 0; margin-top: 0; }
  85%, 100% { grid-template-rows: 1fr; opacity: 1; margin-top: 2px; }
}

@keyframes ld-vprogress {
  0% { width: 12%; }
  100% { width: 92%; }
}

/* ==========================================================================
   10. writing-live (8.2s cycle) — Click 写作助手 -> panel opens & streams line-by-line -> click 插入回复 -> drops in
   ========================================================================== */
.ld-write-grid {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
  gap: 14px;
  padding: 16px;
  background: var(--fr-docs-canvas, #f6f7fa);
}

.ld-write-editor {
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  min-height: 158px;
}

.ld-write-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
  padding-bottom: 6px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
}

.ld-write-safe {
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-write-body {
  display: grid;
  align-items: start;
  min-height: 60px;
}

.ld-write-draft-out,
.ld-write-empty {
  grid-area: 1 / 1;
  font-size: 12.5px;
  line-height: 1.55;
}

.ld-write-empty {
  color: var(--fr-docs-muted, #5d6678);
  animation: ld-write-empty-fade 8.2s ease-in-out infinite;
}

.ld-write-draft-out {
  color: var(--fr-docs-ink, #172033);
  animation: ld-write-out-in 8.2s ease-in-out infinite;
}

.ld-write-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ld-write-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
  font-size: 11px;
  font-weight: 600;
}

.ld-write-ripple-1 {
  left: 50%;
  top: 50%;
  animation: ld-write-rip-1 8.2s ease-out infinite;
}

.ld-write-panel {
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  border-radius: 10px;
  padding: 12px 14px;
  box-shadow: var(--fr-docs-shadow-md, 0 8px 24px rgba(22, 27, 38, 0.08));
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  min-height: 158px;
  animation: ld-write-panel-open 8.2s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.ld-write-panel-head small {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-write-lines {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--fr-docs-ink, #172033);
}

.ld-wline {
  display: block;
  white-space: nowrap;
  overflow: hidden;
}

.ld-wl-1 { animation: ld-wline-1 8.2s ease-out infinite; }
.ld-wl-2 { animation: ld-wline-2 8.2s ease-out infinite; }
.ld-wl-3 { animation: ld-wline-3 8.2s ease-out infinite; }

.ld-insert-pill {
  position: relative;
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  padding: 5px 12px;
  border-radius: 7px;
  background: var(--fr-docs-brand-action, #eb3a70);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  animation: ld-insert-press 8.2s ease-in-out infinite;
}

.ld-write-ripple-2 {
  left: 50%;
  top: 50%;
  animation: ld-write-rip-2 8.2s ease-out infinite;
}

.ld-write-ptr {
  top: 0;
  left: 0;
  animation: ld-write-ptr-move 8.2s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ld-write-ptr-move {
  0%, 7% { opacity: 0; left: 26%; top: 70%; transform: scale(1); }
  14% { opacity: 1; left: 42%; top: 76%; transform: scale(1); }
  17% { opacity: 1; left: 42%; top: 78%; transform: scale(0.9); }
  21%, 48% { opacity: 1; left: 42%; top: 76%; transform: scale(1); }
  57% { opacity: 1; left: 66%; top: 76%; transform: scale(1); }
  60% { opacity: 1; left: 66%; top: 78%; transform: scale(0.9); }
  64%, 74% { opacity: 1; left: 66%; top: 76%; transform: scale(1); }
  82%, 100% { opacity: 0; left: 74%; top: 88%; transform: scale(1); }
}

@keyframes ld-write-rip-1 {
  0%, 15% { opacity: 0; transform: scale(0.3); }
  18% { opacity: 0.95; transform: scale(0.85); }
  27%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-write-rip-2 {
  0%, 58% { opacity: 0; transform: scale(0.3); }
  61% { opacity: 0.95; transform: scale(0.85); }
  70%, 100% { opacity: 0; transform: scale(1.7); }
}

@keyframes ld-write-panel-open {
  0%, 18% { opacity: 0; transform: translateX(10px) scale(0.97); }
  25%, 90% { opacity: 1; transform: translateX(0) scale(1); }
  96%, 100% { opacity: 0; transform: translateX(8px) scale(0.97); }
}

@keyframes ld-wline-1 {
  0%, 24% { clip-path: inset(0 100% 0 0); opacity: 0; }
  34%, 90% { clip-path: inset(0 0 0 0); opacity: 1; }
  96%, 100% { clip-path: inset(0 100% 0 0); opacity: 0; }
}

@keyframes ld-wline-2 {
  0%, 33% { clip-path: inset(0 100% 0 0); opacity: 0; }
  43%, 90% { clip-path: inset(0 0 0 0); opacity: 1; }
  96%, 100% { clip-path: inset(0 100% 0 0); opacity: 0; }
}

@keyframes ld-wline-3 {
  0%, 42% { clip-path: inset(0 100% 0 0); opacity: 0; }
  51%, 90% { clip-path: inset(0 0 0 0); opacity: 1; }
  96%, 100% { clip-path: inset(0 100% 0 0); opacity: 0; }
}

@keyframes ld-insert-press {
  0%, 58%, 64%, 100% { transform: scale(1); }
  60% { transform: scale(0.95); }
}

@keyframes ld-write-empty-fade {
  0%, 60% { opacity: 1; }
  65%, 90% { opacity: 0; }
  96%, 100% { opacity: 1; }
}

@keyframes ld-write-out-in {
  0%, 61% { opacity: 0; transform: translateY(4px); }
  67%, 90% { opacity: 1; transform: translateY(0); }
  96%, 100% { opacity: 0; transform: translateY(4px); }
}

/* ==========================================================================
   11. highlight-live (7.6s cycle) — Alt+H press -> sweep beam -> 3 inline highlights (padding: 1px 0) + local badge
   ========================================================================== */
.ld-hl-k1,
.ld-hl-k2 {
  animation: ld-hl-key-press 7.6s ease-in-out infinite;
}

.ld-hl-local {
  animation: ld-hl-badge-glow 7.6s ease-in-out infinite;
}

.ld-hl-stage {
  position: relative;
  padding: 18px 22px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: hidden;
}

.ld-hl-beam {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 68px;
  left: -80px;
  background: linear-gradient(90deg, transparent, rgba(239, 71, 118, 0.16), transparent);
  pointer-events: none;
  z-index: 4;
  animation: ld-hl-sweep 7.6s ease-in-out infinite;
}

.ld-hl-p {
  position: relative;
  z-index: 2;
  font-size: 13.5px;
  line-height: 1.72;
  color: var(--fr-docs-ink, #172033);
}

.ld-hl-span {
  padding: 1px 0;
  border-radius: 3px;
  background-color: transparent;
  color: inherit;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}

.ld-hls-1 { animation: ld-hls-1-on 7.6s ease-in-out infinite; }
.ld-hls-2 { animation: ld-hls-2-on 7.6s ease-in-out infinite; }
.ld-hls-3 { animation: ld-hls-3-on 7.6s ease-in-out infinite; }

.ld-hl-foot {
  padding-top: 4px;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-hl-count {
  animation: ld-hl-count-show 7.6s ease-in-out infinite;
}

@keyframes ld-hl-key-press {
  0%, 10% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
  14%, 20% {
    transform: translateY(2px);
    border-bottom-width: 1px;
    background: var(--fr-docs-brand-soft, #fff0f5);
    border-color: var(--fr-docs-brand, #ef4776);
    color: var(--vp-c-brand-1, #d4235a);
  }
  25%, 100% {
    transform: translateY(0);
    border-bottom-width: 3px;
    background: var(--fr-docs-surface, #ffffff);
    border-color: var(--fr-docs-line-strong, #d2d7e2);
    color: var(--fr-docs-ink, #172033);
  }
}

@keyframes ld-hl-sweep {
  0%, 20% { opacity: 0; left: -80px; }
  24% { opacity: 1; left: -40px; }
  52% { opacity: 1; left: 105%; }
  56%, 100% { opacity: 0; left: 105%; }
}

@keyframes ld-hls-1-on {
  0%, 28% { background-color: transparent; }
  34%, 88% { background-color: rgba(239, 71, 118, 0.16); }
  94%, 100% { background-color: transparent; }
}

@keyframes ld-hls-2-on {
  0%, 36% { background-color: transparent; }
  42%, 88% { background-color: rgba(239, 71, 118, 0.16); }
  94%, 100% { background-color: transparent; }
}

@keyframes ld-hls-3-on {
  0%, 44% { background-color: transparent; }
  50%, 88% { background-color: rgba(239, 71, 118, 0.16); }
  94%, 100% { background-color: transparent; }
}

@keyframes ld-hl-badge-glow {
  0%, 22% { opacity: 0.55; transform: scale(0.98); }
  30%, 88% { opacity: 1; transform: scale(1); }
  94%, 100% { opacity: 0.55; transform: scale(0.98); }
}

@keyframes ld-hl-count-show {
  0%, 45% { opacity: 0.4; }
  52%, 88% { opacity: 1; color: var(--vp-c-brand-1, #d4235a); }
  94%, 100% { opacity: 0.4; }
}

/* ==========================================================================
   12. hotkey-live (9.6s cycle) — 3 tactile keycap cycles immediately triggering live scenes
   ========================================================================== */
.ld-hk-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  flex-wrap: wrap;
}

.ld-hk-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 9px;
  border-radius: 8px;
  border: 1px solid transparent;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-hk-chip em {
  font-style: normal;
  font-weight: 600;
}

.ld-hk-c1 { animation: ld-hk-chip-1 9.6s ease-in-out infinite; }
.ld-hk-c2 { animation: ld-hk-chip-2 9.6s ease-in-out infinite; }
.ld-hk-c3 { animation: ld-hk-chip-3 9.6s ease-in-out infinite; }

.ld-hk-k1 { animation: ld-hk-press-1 9.6s ease-in-out infinite; }
.ld-hk-k2 { animation: ld-hk-press-2 9.6s ease-in-out infinite; }
.ld-hk-k3 { animation: ld-hk-press-3 9.6s ease-in-out infinite; }

.ld-hk-stage {
  position: relative;
  display: grid;
  min-height: 158px;
  padding: 18px 20px;
  align-items: center;
}

.ld-hk-scene {
  grid-area: 1 / 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ld-hk-s1 { animation: ld-hk-scene-1 9.6s ease-in-out infinite; }
.ld-hk-s2 { animation: ld-hk-scene-2 9.6s ease-in-out infinite; }
.ld-hk-s3 { animation: ld-hk-scene-3 9.6s ease-in-out infinite; }

.ld-hk-gap {
  margin-top: 6px;
}

.ld-hk-tr-wrap {
  display: grid;
  grid-template-rows: 0fr;
}

.ld-hk-tr-1,
.ld-hk-tr-2 {
  animation: ld-hk-s1-tr 9.6s ease-out infinite;
}

.ld-hk-tr-2 {
  animation-delay: 0.14s;
}

.ld-hk-muted {
  opacity: 0.55;
}

.ld-hk-focus {
  position: relative;
  padding: 10px 12px;
  border-radius: 9px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ld-hk-tr-focus {
  animation: ld-hk-s2-tr 9.6s ease-out infinite;
}

.ld-hk-ptr {
  right: 18px;
  top: 12px;
  animation: ld-hk-s2-ptr 9.6s ease-in-out infinite;
}

.ld-hk-crop-wrap {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
  align-items: center;
}

.ld-hk-diagram {
  position: relative;
  padding: 16px;
  border-radius: 9px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ld-hk-diagram small {
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--fr-docs-muted, #5d6678);
}

.ld-hk-diagram strong {
  font-size: 13.5px;
  color: var(--fr-docs-ink, #172033);
}

.ld-hk-marquee {
  position: absolute;
  top: 6px;
  left: 6px;
  border: 2px dashed var(--fr-docs-brand, #ef4776);
  background: rgba(239, 71, 118, 0.08);
  border-radius: 7px;
  animation: ld-hk-s3-marquee 9.6s ease-out infinite;
}

.ld-hk-cross {
  top: 6px;
  left: 6px;
  animation: ld-hk-s3-cross 9.6s ease-out infinite;
}

.ld-hk-result {
  padding: 14px 16px;
  border-radius: 9px;
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  background: var(--fr-docs-surface, #ffffff);
  box-shadow: var(--fr-docs-shadow-md, 0 6px 18px rgba(22, 27, 38, 0.08));
  display: flex;
  flex-direction: column;
  gap: 4px;
  animation: ld-hk-s3-res 9.6s ease-out infinite;
}

.ld-hk-result small {
  font-size: 10px;
  font-weight: 700;
  color: var(--vp-c-brand-1, #d4235a);
}

.ld-hk-result strong {
  font-size: 13.5px;
  color: var(--fr-docs-ink, #172033);
}

@keyframes ld-hk-chip-1 {
  0%, 31% { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); color: var(--vp-c-brand-1, #d4235a); }
  34%, 100% { background: transparent; border-color: transparent; color: var(--fr-docs-muted, #5d6678); }
}

@keyframes ld-hk-chip-2 {
  0%, 32%, 67%, 100% { background: transparent; border-color: transparent; color: var(--fr-docs-muted, #5d6678); }
  35%, 64% { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); color: var(--vp-c-brand-1, #d4235a); }
}

@keyframes ld-hk-chip-3 {
  0%, 65% { background: transparent; border-color: transparent; color: var(--fr-docs-muted, #5d6678); }
  68%, 97% { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); color: var(--vp-c-brand-1, #d4235a); }
  100% { background: transparent; border-color: transparent; color: var(--fr-docs-muted, #5d6678); }
}

@keyframes ld-hk-press-1 {
  0%, 2%, 12%, 100% { transform: translateY(0); border-bottom-width: 3px; border-color: var(--fr-docs-line-strong, #d2d7e2); background: var(--fr-docs-surface, #ffffff); color: var(--fr-docs-ink, #172033); }
  5%, 9% { transform: translateY(2px); border-bottom-width: 1px; border-color: var(--fr-docs-brand, #ef4776); background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); }
}

@keyframes ld-hk-press-2 {
  0%, 35%, 45%, 100% { transform: translateY(0); border-bottom-width: 3px; border-color: var(--fr-docs-line-strong, #d2d7e2); background: var(--fr-docs-surface, #ffffff); color: var(--fr-docs-ink, #172033); }
  38%, 42% { transform: translateY(2px); border-bottom-width: 1px; border-color: var(--fr-docs-brand, #ef4776); background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); }
}

@keyframes ld-hk-press-3 {
  0%, 68%, 78%, 100% { transform: translateY(0); border-bottom-width: 3px; border-color: var(--fr-docs-line-strong, #d2d7e2); background: var(--fr-docs-surface, #ffffff); color: var(--fr-docs-ink, #172033); }
  71%, 75% { transform: translateY(2px); border-bottom-width: 1px; border-color: var(--fr-docs-brand, #ef4776); background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); }
}

@keyframes ld-hk-scene-1 {
  0%, 30% { opacity: 1; pointer-events: auto; }
  34%, 97% { opacity: 0; pointer-events: none; }
  100% { opacity: 1; }
}

@keyframes ld-hk-scene-2 {
  0%, 32%, 67%, 100% { opacity: 0; pointer-events: none; }
  35%, 63% { opacity: 1; pointer-events: auto; }
}

@keyframes ld-hk-scene-3 {
  0%, 65% { opacity: 0; pointer-events: none; }
  68%, 96% { opacity: 1; pointer-events: auto; }
  100% { opacity: 0; }
}

@keyframes ld-hk-s1-tr {
  0%, 7% { grid-template-rows: 0fr; opacity: 0; }
  14%, 30% { grid-template-rows: 1fr; opacity: 1; }
  34%, 100% { grid-template-rows: 0fr; opacity: 0; }
}

@keyframes ld-hk-s2-tr {
  0%, 40% { grid-template-rows: 0fr; opacity: 0; }
  47%, 63% { grid-template-rows: 1fr; opacity: 1; }
  67%, 100% { grid-template-rows: 0fr; opacity: 0; }
}

@keyframes ld-hk-s2-ptr {
  0%, 33% { opacity: 0; transform: translate(16px, -16px); }
  39%, 62% { opacity: 1; transform: translate(0, 0); }
  66%, 100% { opacity: 0; }
}

@keyframes ld-hk-s3-marquee {
  0%, 72% { opacity: 0; width: 0; height: 0; }
  74% { opacity: 1; width: 0; height: 0; }
  82%, 96% { opacity: 1; width: calc(100% - 12px); height: calc(100% - 12px); }
  100% { opacity: 0; }
}

@keyframes ld-hk-s3-cross {
  0%, 72% { opacity: 0; left: 6px; top: 6px; }
  74% { opacity: 1; left: 6px; top: 6px; }
  82% { opacity: 1; left: calc(100% - 6px); top: calc(100% - 6px); }
  86%, 100% { opacity: 0; left: calc(100% - 6px); top: calc(100% - 6px); }
}

@keyframes ld-hk-s3-res {
  0%, 81% { opacity: 0; transform: translateX(-6px); }
  86%, 96% { opacity: 1; transform: translateX(0); }
  100% { opacity: 0; }
}

/* ==========================================================================
   Responsive (@container max-width: 560px)
   ========================================================================== */
@container (max-width: 560px) {
  .ld-pop-stage {
    grid-template-columns: 1fr;
  }

  .ld-pop-card {
    width: 100%;
    max-width: 280px;
    margin: 0 auto;
  }

  .ld-area-canvas,
  .ld-write-grid,
  .ld-hk-crop-wrap {
    grid-template-columns: 1fr;
  }

  .ld-area-marquee {
    animation-name: ld-area-marquee-drag-sm;
  }

  .ld-web-hotkey,
  .ld-hl-hotkey {
    display: none;
  }

  .ld-ext-popover {
    width: 212px;
  }
}

@keyframes ld-area-marquee-drag-sm {
  0%, 20% { opacity: 0; width: 0; height: 0; }
  22% { opacity: 1; width: 0; height: 0; }
  50%, 86% { opacity: 1; width: calc(100% - 32px); height: 104px; }
  94%, 100% { opacity: 0; width: calc(100% - 32px); height: 104px; }
}

/* ==========================================================================
   Reduced Motion — clean static resting state for all 12 demos
   ========================================================================== */
@media (prefers-reduced-motion: reduce) {
  .ld-pin-done-badge,
  .ld-pin-toolbar-icon,
  .ld-pin-puzzle,
  .ld-ext-popover,
  .ld-ext-pin-btn,
  .ld-ext-pin-btn svg,
  .ld-pop-tr-wrap,
  .ld-pop-cta,
  .ld-pop-cta-a,
  .ld-pop-cta-b,
  .ld-web-k1,
  .ld-web-k2,
  .ld-web-mode-btn,
  .ld-web-mode-a,
  .ld-web-mode-b,
  .ld-web-orig-wrap,
  .ld-web-tr-wrap,
  .ld-sel-hl,
  .ld-sel-trigger,
  .ld-sel-card,
  .ld-sel-wave i,
  .ld-hp-1,
  .ld-hp-2,
  .ld-htr-1,
  .ld-htr-2,
  .ld-hover-cursor-rig,
  .ld-hover-ctrl,
  .ld-input-toast,
  .ld-chat-field,
  .ld-chat-shimmer,
  .ld-typed-src,
  .ld-typed-dst,
  .ld-caret,
  .ld-space-bar,
  .ld-sc-1,
  .ld-sc-2,
  .ld-sc-3,
  .ld-img-action-badge,
  .ld-poster-bubble,
  .ld-img-t-orig,
  .ld-img-t-new,
  .ld-ocr-beam,
  .ld-ocr-badge,
  .ld-area-k1,
  .ld-area-k2,
  .ld-area-dim,
  .ld-area-marquee,
  .ld-area-card,
  .ld-vid-k1,
  .ld-vid-k2,
  .ld-video-pill,
  .ld-vid-mode-a,
  .ld-vid-mode-b,
  .ld-video-wave i,
  .ld-sub-tr-wrap,
  .ld-vtrack i,
  .ld-write-empty,
  .ld-write-draft-out,
  .ld-write-panel,
  .ld-wl-1,
  .ld-wl-2,
  .ld-wl-3,
  .ld-insert-pill,
  .ld-hl-k1,
  .ld-hl-k2,
  .ld-hl-local,
  .ld-hl-beam,
  .ld-hls-1,
  .ld-hls-2,
  .ld-hls-3,
  .ld-hl-count,
  .ld-hk-c1,
  .ld-hk-c2,
  .ld-hk-c3,
  .ld-hk-k1,
  .ld-hk-k2,
  .ld-hk-k3,
  .ld-hk-s1,
  .ld-hk-s2,
  .ld-hk-s3,
  .ld-hk-tr-1,
  .ld-hk-tr-2,
  .ld-hk-tr-focus,
  .ld-hk-marquee,
  .ld-hk-result {
    animation: none !important;
  }

  /* Clean completed resting states */
  .ld-pin-toolbar-icon { width: 24px; opacity: 1; transform: none; }
  .ld-pin-done-badge { opacity: 1; }
  .ld-ext-popover { opacity: 1; transform: none; }
  .ld-ext-pin-btn { border-color: var(--fr-docs-brand-border, #f3cdd9); background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); }
  .ld-ext-pin-btn svg { fill: var(--fr-docs-brand, #ef4776); }

  .ld-pop-tr-wrap { grid-template-rows: 1fr; opacity: 1; }
  .ld-pop-cta-a { opacity: 0; }
  .ld-pop-cta-b { opacity: 1; }
  .ld-pop-cta { background: var(--fr-docs-brand-soft, #fff0f5); color: var(--vp-c-brand-1, #d4235a); box-shadow: inset 0 0 0 1px var(--fr-docs-brand-border, #f3cdd9); }

  .ld-web-orig-wrap { grid-template-rows: 1fr; opacity: 1; margin-bottom: 6px; }
  .ld-web-tr-wrap { grid-template-rows: 1fr; opacity: 1; }
  .ld-web-mode-a { opacity: 1; }
  .ld-web-mode-b { opacity: 0; }

  .ld-sel-hl { transform: scaleX(1); opacity: 1; }
  .ld-sel-trigger { opacity: 0; }
  .ld-sel-card { opacity: 1; transform: none; }

  .ld-hover-cursor-rig { display: none; }
  .ld-hp-1 { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); }
  .ld-htr-1, .ld-htr-2 { grid-template-rows: 1fr; opacity: 1; }

  .ld-typed-src { opacity: 0; }
  .ld-typed-dst { opacity: 1; }
  .ld-input-toast { opacity: 1; }
  .ld-sc-1, .ld-sc-2 { opacity: 0; }
  .ld-sc-3 { opacity: 1; }

  .ld-img-action-badge, .ld-ocr-beam { opacity: 0; }
  .ld-img-t-orig { opacity: 0; }
  .ld-img-t-new, .ld-ocr-badge { opacity: 1; }

  .ld-area-dim { opacity: 0; }
  .ld-area-marquee { opacity: 1; width: calc(52% - 16px); height: 128px; }
  .ld-area-card { opacity: 1; transform: none; }

  .ld-vid-mode-a { opacity: 1; }
  .ld-vid-mode-b { opacity: 0; }
  .ld-sub-tr-wrap { grid-template-rows: 1fr; opacity: 1; margin-top: 2px; }
  .ld-vtrack i { width: 58%; }

  .ld-write-empty { opacity: 0; }
  .ld-write-draft-out, .ld-write-panel { opacity: 1; transform: none; }
  .ld-wl-1, .ld-wl-2, .ld-wl-3 { clip-path: inset(0 0 0 0); opacity: 1; }

  .ld-hl-beam { opacity: 0; }
  .ld-hls-1, .ld-hls-2, .ld-hls-3 { background-color: rgba(239, 71, 118, 0.16); }
  .ld-hl-local, .ld-hl-count { opacity: 1; }

  .ld-hk-c1 { background: var(--fr-docs-brand-soft, #fff0f5); border-color: var(--fr-docs-brand-border, #f3cdd9); color: var(--vp-c-brand-1, #d4235a); }
  .ld-hk-s1 { opacity: 1; }
  .ld-hk-s2, .ld-hk-s3 { opacity: 0; }
  .ld-hk-tr-1, .ld-hk-tr-2 { grid-template-rows: 1fr; opacity: 1; }
}
</style>
