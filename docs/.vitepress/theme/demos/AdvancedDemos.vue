<!-- 进阶能力与架构类 12 组高指向性交互动画：严格对齐 FluentRead v0.0.44 真实界面、亮暗双轨、容器响应式与 prefers-reduced-motion。 -->
<script setup lang="ts">
import { withBase } from 'vitepress'

const props = defineProps<{
  kind:
    | 'document-live'
    | 'compare-live'
    | 'vocab-live'
    | 'glossary-live'
    | 'share-card-live'
    | 'chrome-local-live'
    | 'settings-live'
    | 'engines-live'
    | 'privacy-live'
    | 'site-rules-live'
    | 'sync-live'
    | 'stats-live'
  en: boolean
}>()

const t = (zh: string, en: string) => (props.en ? en : zh)
</script>

<template>
  <div class="adv-shell">
    <!-- 1. document-live：点击「开始翻译」→ 右栏译出并保留 E = mc² → 点击「双语对照 → 译文」真正切换为单栏译文排版 -->
    <div v-if="kind === 'document-live'" class="adv-frame adv-doc">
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
    <div v-else-if="kind === 'compare-live'" class="adv-frame adv-cmp">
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
    <div v-else-if="kind === 'vocab-live'" class="adv-frame adv-vocab">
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
    <div v-else-if="kind === 'glossary-live'" class="adv-frame adv-gl">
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
    <div v-else-if="kind === 'share-card-live'" class="adv-frame adv-share">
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
    <div v-else-if="kind === 'chrome-local-live'" class="adv-frame adv-chrome">
      <div class="adv-bar">
        <span class="adv-dots" aria-hidden="true"><i></i><i></i><i></i></span>
        <span class="adv-url">developer.chrome.com/docs/ai/translator</span>
        <span class="adv-offline-pill">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z" />
          </svg>
          <i class="adv-offline-dot" aria-hidden="true"></i>
          {{ t('离线模式 · 0 KB 上传', 'Offline · 0 KB uploaded') }}
        </span>
      </div>

      <div class="adv-chrome-body">
        <div class="adv-chrome-strip">
          <span class="adv-pack-badge">
            <i class="adv-pack-check" aria-hidden="true">✓</i>
            {{ t('Chrome / Edge 内置语言包', 'Chrome / Edge built-in pack') }}
          </span>
          <span class="adv-chrome-meter">{{ t('本机直接推理 · 无需密钥', 'On-device model · No API key') }}</span>
        </div>

        <div class="adv-para">
          <p class="adv-orig">
            {{
              t(
                'Built-in browser translation processes text directly on your machine with the local language pack.',
                'ブラウザ内蔵の翻訳機能は、ローカル言語パックを使って端末内で直接処理します。'
              )
            }}
          </p>
          <p class="adv-tr adv-ch-tr1">
            {{
              t(
                '浏览器内置翻译直接调用本机语言包在设备端完成翻译。',
                'Built-in browser translation processes text directly on your machine with the local language pack.'
              )
            }}
          </p>
        </div>

        <div class="adv-para">
          <p class="adv-orig">
            {{
              t(
                'Even on a flight or internal network, bilingual reading keeps working without an API key.',
                '機内モードや社内ネットワークでも、API キーなしで二言語表示を続けられます。'
              )
            }}
          </p>
          <p class="adv-tr adv-ch-tr2">
            {{
              t(
                '即便在航班断网或公司内网环境，无需密钥也能流畅对照阅读。',
                'Even on a flight or internal network, bilingual reading keeps working without an API key.'
              )
            }}
          </p>
        </div>
      </div>
    </div>

    <!-- 7. settings-live：1:1 还原 v0.0.44 工具栏弹窗（管当前页）vs 设置中心 4 分组侧栏（管全局） -->
    <div v-else-if="kind === 'settings-live'" class="adv-frame adv-set">
      <div class="adv-set-grid">
        <!-- 左栏：v0.0.44 真实工具栏弹窗 -->
        <div class="adv-set-pane adv-set-popup">
          <div class="adv-set-pane-head">
            <span class="adv-set-brand">
              <img :src="withBase('/brand-icon.webp')" width="15" height="15" alt="" />
              <strong>{{ t('工具栏弹窗', 'Toolbar popup') }}</strong>
            </span>
            <span class="adv-scope-pill adv-scope-tab">{{ t('管当前页', 'This tab') }}</span>
          </div>

          <div class="adv-mini-popup">
            <div class="adv-mp-lang">
              <span>{{ t('自动检测', 'Auto') }}</span>
              <i aria-hidden="true">→</i>
              <strong>{{ t('简体中文', 'English') }}</strong>
            </div>
            <div class="adv-mp-provider">
              <span>{{ t('翻译服务', 'Service') }}</span>
              <strong>{{ t('免费翻译服务组合', 'Free translation combo') }} ›</strong>
            </div>
            <div class="adv-mp-actions">
              <span class="adv-mp-cta">
                <span class="adv-mp-cta-a">{{ t('翻译（⌥+T）', 'Translate (⌥+T)') }}</span>
                <span class="adv-mp-cta-b">{{ t('还原（⌥+T）', 'Restore (⌥+T)') }}</span>
                <span class="adv-ripple adv-set-r1" aria-hidden="true"></span>
                <span class="adv-ptr adv-set-ptr1" aria-hidden="true">
                  <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
                </span>
              </span>
              <span class="adv-mp-sec">{{ t('局部', 'Section') }}</span>
            </div>
            <div class="adv-mp-meta">
              <span class="adv-mp-rule-pill">{{ t('始终翻译此网站', 'Always translate') }}</span>
              <span class="adv-mp-tools">
                <i>Aa</i>
                <i>⇄</i>
              </span>
            </div>
            <div class="adv-mp-live-note">
              <i aria-hidden="true"></i>
              {{ t('仅影响当前标签页', 'Affects current tab only') }}
            </div>
          </div>
        </div>

        <!-- 右栏：v0.0.44 真实 4 分组设置中心 -->
        <div class="adv-set-pane adv-set-global">
          <div class="adv-set-pane-head">
            <strong>{{ t('设置中心', 'Settings center') }}</strong>
            <span class="adv-scope-pill adv-scope-global">{{ t('管全局', 'Global defaults') }}</span>
          </div>

          <div class="adv-mini-settings">
            <div class="adv-ms-sidebar">
              <div class="adv-ms-group adv-ms-group-active">
                <span class="adv-ms-g-title">{{ t('基础配置', 'Basics') }}</span>
                <span class="adv-ms-sub">{{ t('通用设置 · 翻译服务 · 外观与界面', 'General · Services · Appearance') }}</span>
              </div>
              <div class="adv-ms-group">
                <span class="adv-ms-g-title">{{ t('翻译与交互', 'Translation & Interaction') }}</span>
              </div>
              <div class="adv-ms-group">
                <span class="adv-ms-g-title">{{ t('规则与工具', 'Rules & Tools') }}</span>
              </div>
              <div class="adv-ms-group">
                <span class="adv-ms-g-title">{{ t('系统与数据', 'System and data') }}</span>
              </div>
            </div>

            <div class="adv-ms-detail">
              <div class="adv-ms-row">
                <span>{{ t('默认服务', 'Default') }}</span>
                <strong>{{ t('免费翻译服务组合', 'Free translation combo') }}</strong>
              </div>
              <div class="adv-ms-row">
                <span>{{ t('译文样式', 'Style') }}</span>
                <strong>{{ t('加粗显示', 'Bold') }}</strong>
              </div>
              <div class="adv-ms-row">
                <span>{{ t('目标语言', 'Target') }}</span>
                <strong>{{ t('简体中文', 'English') }}</strong>
              </div>
              <span class="adv-ptr adv-set-ptr2" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 8. engines-live：v0.0.44 按功能分流路由 + 线路限流自动切备用线路 -->
    <div v-else-if="kind === 'engines-live'" class="adv-frame adv-eng">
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
    <div v-else-if="kind === 'privacy-live'" class="adv-frame adv-priv">
      <div class="adv-priv-zones">
        <!-- Zone 1：本机原地脱敏 -->
        <div class="adv-priv-zone adv-pz-1">
          <span class="adv-pz-head">{{ t('1. 本机浏览器', '1. Local browser') }}</span>
          <p class="adv-pz-text">
            {{ t('Contact ', '请联系 ') }}
            <span class="adv-token-swap">
              <mark class="adv-tk-raw">alice@acme.test</mark>
              <mark class="adv-tk-mask">__FRP_a9x_0__</mark>
            </span>
            {{ t(' & verify ', ' 并核对 ') }}
            <span class="adv-token-swap">
              <mark class="adv-tk-raw">sk-9821</mark>
              <mark class="adv-tk-mask">__FRP_a9x_1__</mark>
            </span>
          </p>
          <small class="adv-pz-note">{{ t('敏感字段原地替换', 'Masked in-place') }}</small>
        </div>

        <div class="adv-priv-boundary adv-pb-1" aria-hidden="true">
          <i></i>
        </div>

        <!-- Zone 2：云端仅见占位符 -->
        <div class="adv-priv-zone adv-pz-2">
          <span class="adv-pz-head adv-pz-head-cloud">{{ t('2. 发往云端', '2. Sent to cloud') }}</span>
          <p class="adv-pz-text">
            {{ t('Contact ', '请联系 ') }}
            <mark class="adv-tk-cloud">__FRP_a9x_0__</mark>
            {{ t(' & verify ', ' 并核对 ') }}
            <mark class="adv-tk-cloud">__FRP_a9x_1__</mark>
          </p>
          <small class="adv-pz-note adv-pz-note-cloud">{{ t('云端仅见占位符 · 0 泄露', 'Tokens only · 0 raw secrets') }}</small>
        </div>

        <div class="adv-priv-boundary adv-pb-2" aria-hidden="true">
          <i></i>
        </div>

        <!-- Zone 3：本机还原 -->
        <div class="adv-priv-zone adv-pz-3">
          <span class="adv-pz-head adv-pz-head-ok">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z" />
              <path d="M9 12l2 2 4-4" />
            </svg>
            {{ t('3. 本机还原', '3. Restored locally') }}
          </span>
          <p class="adv-pz-text">
            {{ t('请联系 ', 'Contact ') }}<mark class="adv-tk-ok">alice@acme.test</mark>{{ t(' 并核对 ', ' & verify ') }}<mark class="adv-tk-ok">sk-9821</mark>
          </p>
          <small class="adv-pz-note adv-pz-note-ok">{{ t('译回后自动还原原文', 'Restored after translation') }}</small>
        </div>
      </div>
    </div>

    <!-- 10. site-rules-live：箭头依次点击 3 个域名规则开关，第 3 行「禁用扩展」也准确切换为开启（琥珀禁用态） -->
    <div v-else-if="kind === 'site-rules-live'" class="adv-frame adv-sr">
      <div class="adv-sr-head">
        <strong>{{ t('按域名网站规则', 'Per-domain website rules') }}</strong>
        <span class="adv-sr-pill">{{ t('3 条规则逐项生效', '3 active site rules') }}</span>
      </div>

      <div class="adv-sr-list">
        <div class="adv-sr-row adv-srr-1">
          <code class="adv-sr-domain">arxiv.org</code>
          <span class="adv-sr-badge adv-srb-brand">{{ t('始终翻译此网站', 'Always translate') }}</span>
          <span class="adv-sr-sw adv-sw-1" aria-hidden="true">
            <i></i>
            <span class="adv-ripple adv-sr-r1"></span>
          </span>
        </div>

        <div class="adv-sr-row adv-srr-2">
          <code class="adv-sr-domain">github.com</code>
          <span class="adv-sr-badge adv-srb-info">{{ t('仅翻正文', 'Main content only') }}</span>
          <span class="adv-sr-sw adv-sw-2" aria-hidden="true">
            <i></i>
            <span class="adv-ripple adv-sr-r2"></span>
          </span>
        </div>

        <div class="adv-sr-row adv-srr-3">
          <code class="adv-sr-domain">internal.corp</code>
          <span class="adv-sr-badge adv-srb-warn">{{ t('在此网站禁用扩展', 'Disable extension') }}</span>
          <span class="adv-sr-sw adv-sw-3" aria-hidden="true">
            <i></i>
            <span class="adv-ripple adv-sr-r3"></span>
          </span>
        </div>

        <span class="adv-ptr adv-sr-ptr" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M4 3l14 9-6.2 1.4L9 19.5 4 3z" /></svg>
        </span>
      </div>
    </div>

    <!-- 11. sync-live：点击「立即加密同步」→ 数据包经脉冲加密锁中心 → 分发至 WebDAV / Google Drive / JSON 并亮绿勾 -->
    <div v-else-if="kind === 'sync-live'" class="adv-frame adv-sync">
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
    <div v-else-if="kind === 'stats-live'" class="adv-frame adv-stats">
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
   Shared self-contained tokens, frame, crisp SVG arrow pointer & click ripple
   ========================================================================== */
.adv-shell {
  container-type: inline-size;
  width: 100%;
}
.adv-shell p,
.adv-shell h4 {
  margin: 0;
}
.adv-frame {
  position: relative;
  border: 1px solid var(--fr-docs-line, var(--fr-line, #e7eaf1));
  border-radius: 12px;
  background: var(--fr-docs-surface, #ffffff);
  color: var(--fr-docs-ink, var(--fr-ink, #172033));
  overflow: hidden;
  box-shadow: 0 4px 18px rgba(22, 27, 38, 0.05);
  font-size: 13px;
  line-height: 1.55;
}
:global(.dark) .adv-frame {
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.26);
}
.adv-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  box-sizing: border-box;
  padding: 9px 14px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  font-size: 11.5px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-dots {
  display: inline-flex;
  gap: 5px;
  flex-shrink: 0;
}
.adv-dots i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--fr-docs-line-strong, #d2d7e2);
  opacity: 0.8;
}
.adv-url {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.adv-orig {
  font-size: 13.5px;
  line-height: 1.65;
  color: var(--fr-docs-ink, #172033);
}
.adv-tr {
  margin-top: 6px;
  padding-left: 10px;
  border-left: 2px solid var(--fr-docs-brand, #ef4776);
  color: var(--vp-c-brand-1, #d4235a);
  font-size: 13px;
  line-height: 1.6;
}
.adv-para + .adv-para {
  margin-top: 12px;
}

/* Crisp inline SVG arrow pointer (#172033 fill + white stroke + drop-shadow) */
.adv-ptr {
  position: absolute;
  width: 20px;
  height: 20px;
  pointer-events: none;
  z-index: 12;
  filter: drop-shadow(0 2px 4px rgba(15, 23, 42, 0.28));
  will-change: transform, opacity;
}
.adv-ptr svg {
  display: block;
  width: 100%;
  height: 100%;
}
.adv-ptr path {
  fill: #172033;
  stroke: #ffffff;
  stroke-width: 1.8;
  stroke-linejoin: round;
}

/* Click ripple ring anchored directly on target button/control */
.adv-ripple {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 18px;
  height: 18px;
  margin-left: -9px;
  margin-top: -9px;
  border-radius: 50%;
  border: 2px solid var(--vp-c-brand-1, #d4235a);
  background: rgba(239, 71, 118, 0.18);
  opacity: 0;
  pointer-events: none;
  z-index: 9;
}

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

/* ==========================================================================
   6. chrome-local-live
   ========================================================================== */
.adv-offline-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
  background: var(--fr-docs-success-soft, #eaf7f3);
  border: 1px solid var(--fr-docs-success-border, #c7e6e0);
  color: var(--fr-docs-success, #147e5c);
  animation: adv-ch-off 7.8s ease-in-out infinite;
}
.adv-offline-pill svg {
  width: 12px;
  height: 12px;
  fill: currentColor;
}
.adv-offline-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fr-docs-success, #147e5c);
  animation: adv-ch-dot 1.8s ease-in-out infinite;
}
.adv-chrome-body {
  padding: 15px 16px;
}
.adv-chrome-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 11px;
  margin-bottom: 13px;
  border-radius: 8px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  animation: adv-ch-strip 7.8s ease-in-out infinite;
}
.adv-pack-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
}
.adv-pack-check {
  display: inline-grid;
  place-items: center;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  font-style: normal;
  font-size: 9.5px;
  background: var(--fr-docs-success, #147e5c);
  color: #ffffff;
  animation: adv-ch-chk 7.8s ease-in-out infinite;
}
.adv-chrome-meter {
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-ch-tr1 {
  animation: adv-ch-tr1 7.8s ease-in-out infinite;
}
.adv-ch-tr2 {
  animation: adv-ch-tr2 7.8s ease-in-out infinite;
}

@keyframes adv-ch-dot {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(1.35); }
}
@keyframes adv-ch-off {
  0%, 14%, 100% { box-shadow: 0 0 0 0 rgba(20, 126, 92, 0); }
  20% { box-shadow: 0 0 0 4px rgba(20, 126, 92, 0.22); }
  30% { box-shadow: 0 0 0 0 rgba(20, 126, 92, 0); }
}
@keyframes adv-ch-strip {
  0%, 16%, 94%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  24%, 88% { border-color: var(--fr-docs-success-border, #c7e6e0); }
}
@keyframes adv-ch-chk {
  0%, 17% { opacity: 0.25; transform: scale(0.7); }
  25%, 88% { opacity: 1; transform: scale(1); }
  94%, 100% { opacity: 0.25; transform: scale(0.7); }
}
@keyframes adv-ch-tr1 {
  0%, 28% { opacity: 0; transform: translateY(6px); }
  37%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}
@keyframes adv-ch-tr2 {
  0%, 40% { opacity: 0; transform: translateY(6px); }
  49%, 88% { opacity: 1; transform: none; }
  94%, 100% { opacity: 0; transform: translateY(4px); }
}

/* ==========================================================================
   7. settings-live (1:1 v0.0.44 Popup vs 4-Group Settings Center)
   ========================================================================== */
.adv-set-grid {
  display: grid;
  grid-template-columns: 0.96fr 1.16fr;
  gap: 12px;
  padding: 14px;
}
.adv-set-pane {
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.adv-set-popup {
  animation: adv-set-left-glow 9s ease-in-out infinite;
}
.adv-set-global {
  animation: adv-set-right-glow 9s ease-in-out infinite;
}
.adv-set-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 10px;
  font-size: 11.5px;
}
.adv-set-brand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.adv-scope-pill {
  font-size: 10px;
  font-weight: 700;
  padding: 1.5px 7px;
  border-radius: 999px;
}
.adv-scope-tab {
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-scope-global {
  background: var(--fr-docs-info-soft, #edf4ff);
  border: 1px solid var(--fr-docs-info-border, #cfe0f5);
  color: var(--fr-docs-info, #2563a6);
}
.adv-mini-popup {
  padding: 10px;
  border-radius: 9px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.adv-mp-lang {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
  font-size: 10.5px;
}
.adv-mp-lang i {
  font-style: normal;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-mp-provider {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 10.5px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
}
.adv-mp-provider span {
  color: var(--fr-docs-muted, #5d6678);
}
.adv-mp-provider strong {
  color: var(--fr-docs-ink, #172033);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.adv-mp-actions {
  display: flex;
  gap: 6px;
}
.adv-mp-cta {
  position: relative;
  flex: 1;
  display: inline-grid;
  place-items: center;
  padding: 6px 8px;
  border-radius: 7px;
  font-size: 11px;
  font-weight: 700;
  color: #ffffff;
  background: var(--fr-docs-brand-action, #eb3a70);
  animation: adv-mp-cta 9s ease-in-out infinite;
}
.adv-mp-cta-a,
.adv-mp-cta-b {
  grid-area: 1 / 1;
  white-space: nowrap;
}
.adv-mp-cta-a {
  animation: adv-mp-cta-a 9s ease-in-out infinite;
}
.adv-mp-cta-b {
  opacity: 0;
  animation: adv-mp-cta-b 9s ease-in-out infinite;
}
.adv-mp-sec {
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line-strong, #d2d7e2);
  background: var(--fr-docs-surface, #ffffff);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--fr-docs-ink, #172033);
}
.adv-mp-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 10px;
}
.adv-mp-rule-pill {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
}
.adv-mp-tools {
  display: inline-flex;
  gap: 4px;
}
.adv-mp-tools i {
  font-style: normal;
  font-weight: 700;
  padding: 1.5px 5px;
  border-radius: 5px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  color: var(--fr-docs-muted, #5d6678);
}
.adv-mp-live-note {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 10px;
  font-weight: 600;
  color: var(--vp-c-brand-1, #d4235a);
  animation: adv-mp-note 9s ease-in-out infinite;
}
.adv-mp-live-note i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--fr-docs-brand, #ef4776);
}
.adv-set-r1 {
  animation: adv-set-r1 9s ease-out infinite;
}
.adv-set-ptr1 {
  left: 50%;
  top: 56%;
  animation: adv-set-ptr1 9s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}

.adv-mini-settings {
  display: grid;
  grid-template-columns: 1.05fr 1fr;
  gap: 8px;
}
.adv-ms-sidebar {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.adv-ms-group {
  padding: 5px 7px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: var(--fr-docs-surface, #ffffff);
}
.adv-ms-group-active {
  background: var(--fr-docs-brand-soft, #fff0f5);
  border-color: var(--fr-docs-brand-border, #f3cdd9);
}
.adv-ms-g-title {
  display: block;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
}
.adv-ms-group-active .adv-ms-g-title {
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-ms-sub {
  display: block;
  margin-top: 2px;
  font-size: 9.5px;
  line-height: 1.35;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-ms-detail {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.adv-ms-row {
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.adv-ms-row span {
  font-size: 9.5px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-ms-row strong {
  font-size: 10.5px;
  color: var(--fr-docs-ink, #172033);
}
.adv-set-ptr2 {
  right: 12px;
  top: 24px;
  animation: adv-set-ptr2 9s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}

@keyframes adv-set-ptr1 {
  0%, 7% { opacity: 0; transform: translate(22px, 20px); }
  15%, 19% { opacity: 1; transform: translate(0, 0); }
  21% { opacity: 1; transform: translate(0, 2px) scale(0.9); }
  29%, 100% { opacity: 0; transform: translate(18px, 14px); }
}
@keyframes adv-set-r1 {
  0%, 20% { opacity: 0; transform: scale(0.35); }
  22% { opacity: 0.9; transform: scale(0.8); }
  30%, 100% { opacity: 0; transform: scale(2.1); }
}
@keyframes adv-mp-cta {
  0%, 19%, 25%, 100% { transform: scale(1); }
  21% { transform: scale(0.95); }
}
@keyframes adv-mp-cta-a {
  0%, 23%, 92%, 100% { opacity: 1; }
  26%, 88% { opacity: 0; }
}
@keyframes adv-mp-cta-b {
  0%, 23%, 92%, 100% { opacity: 0; }
  26%, 88% { opacity: 1; }
}
@keyframes adv-mp-note {
  0%, 23% { opacity: 0.35; }
  28%, 50% { opacity: 1; }
  58%, 100% { opacity: 0.55; }
}
@keyframes adv-set-left-glow {
  0%, 14%, 52%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  22%, 48% { border-color: var(--fr-docs-brand-border, #f3cdd9); }
}
@keyframes adv-set-right-glow {
  0%, 50%, 92%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  58%, 86% { border-color: var(--fr-docs-info-border, #cfe0f5); }
}
@keyframes adv-set-ptr2 {
  0%, 50% { opacity: 0; transform: translate(18px, -10px); }
  58%, 68% { opacity: 1; transform: translate(0, 0); }
  76%, 84% { opacity: 1; transform: translate(-4px, 38px); }
  90%, 100% { opacity: 0; transform: translate(14px, 50px); }
}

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

/* ==========================================================================
   9. privacy-live (3-Zone Directional Boundary)
   ========================================================================== */
.adv-priv-zones {
  display: grid;
  grid-template-columns: 1fr 22px 1fr 22px 1fr;
  align-items: stretch;
  gap: 0;
  padding: 15px 14px;
}
.adv-priv-zone {
  padding: 11px 11px;
  border-radius: 10px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.adv-pz-2 {
  border-style: dashed;
  border-color: var(--fr-docs-info-border, #cfe0f5);
  background: var(--fr-docs-surface, #ffffff);
  animation: adv-pz2 9.2s ease-in-out infinite;
}
.adv-pz-3 {
  animation: adv-pz3 9.2s ease-in-out infinite;
}
.adv-pz-head {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--fr-docs-ink, #172033);
}
.adv-pz-head-cloud {
  color: var(--fr-docs-info, #2563a6);
}
.adv-pz-head-ok {
  color: var(--fr-docs-success, #147e5c);
}
.adv-pz-head-ok svg {
  width: 13px;
  height: 13px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.adv-pz-text {
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--fr-docs-ink, #172033);
}
.adv-token-swap {
  display: inline-grid;
  vertical-align: baseline;
}
.adv-tk-raw,
.adv-tk-mask {
  grid-area: 1 / 1;
  padding: 0 5px;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  font-weight: 700;
}
.adv-tk-raw {
  background: var(--fr-docs-warning-soft, #fff6e2);
  color: var(--fr-docs-warning, #8f5f16);
  border: 1px solid var(--fr-docs-warning-border, #f0dbb4);
  animation: adv-tk-raw 9.2s ease-in-out infinite;
}
.adv-tk-mask {
  background: var(--fr-docs-info-soft, #edf4ff);
  color: var(--fr-docs-info, #2563a6);
  border: 1px solid var(--fr-docs-info-border, #cfe0f5);
  opacity: 0;
  animation: adv-tk-mask 9.2s ease-in-out infinite;
}
.adv-tk-cloud {
  display: inline-block;
  padding: 0 4px;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  font-weight: 700;
  background: var(--fr-docs-info-soft, #edf4ff);
  color: var(--fr-docs-info, #2563a6);
}
.adv-tk-ok {
  display: inline-block;
  padding: 0 4px;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  font-weight: 700;
  background: var(--fr-docs-success-soft, #eaf7f3);
  color: var(--fr-docs-success, #147e5c);
}
.adv-pz-note {
  margin-top: auto;
  font-size: 10px;
  color: var(--fr-docs-muted, #5d6678);
}
.adv-pz-note-cloud {
  color: var(--fr-docs-info, #2563a6);
}
.adv-pz-note-ok {
  color: var(--fr-docs-success, #147e5c);
}
.adv-priv-boundary {
  position: relative;
  display: grid;
  place-items: center;
}
.adv-priv-boundary::before {
  content: '';
  width: 100%;
  height: 2px;
  border-top: 2px dashed var(--fr-docs-line-strong, #d2d7e2);
}
.adv-priv-boundary i {
  position: absolute;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--fr-docs-info, #2563a6);
  opacity: 0;
}
.adv-pb-1 i {
  animation: adv-pb1 9.2s ease-in-out infinite;
}
.adv-pb-2 i {
  background: var(--fr-docs-success, #147e5c);
  animation: adv-pb2 9.2s ease-in-out infinite;
}

@keyframes adv-tk-raw {
  0%, 15%, 94%, 100% { opacity: 1; transform: none; }
  21%, 88% { opacity: 0; transform: translateY(-4px) scale(0.95); }
}
@keyframes adv-tk-mask {
  0%, 17%, 94%, 100% { opacity: 0; transform: translateY(4px) scale(0.95); }
  23%, 88% { opacity: 1; transform: none; }
}
@keyframes adv-pb1 {
  0%, 28% { opacity: 0; transform: translateX(-9px); }
  33% { opacity: 1; }
  41% { opacity: 1; transform: translateX(9px); }
  45%, 100% { opacity: 0; transform: translateX(11px); }
}
@keyframes adv-pz2 {
  0%, 34% { opacity: 0.4; }
  42%, 88% { opacity: 1; }
  94%, 100% { opacity: 0.4; }
}
@keyframes adv-pb2 {
  0%, 54% { opacity: 0; transform: translateX(-9px); }
  59% { opacity: 1; }
  67% { opacity: 1; transform: translateX(9px); }
  71%, 100% { opacity: 0; transform: translateX(11px); }
}
@keyframes adv-pz3 {
  0%, 60% { opacity: 0.35; border-color: var(--fr-docs-line, #e7eaf1); }
  68%, 88% { opacity: 1; border-color: var(--fr-docs-success-border, #c7e6e0); }
  94%, 100% { opacity: 0.35; }
}

/* ==========================================================================
   10. site-rules-live (Sequential Arrow Clicks on All 3 Switches)
   ========================================================================== */
.adv-sr-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface-soft, #f7f8fb);
  font-size: 12px;
}
.adv-sr-pill {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-sr-list {
  position: relative;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.adv-sr-row {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 12px;
  border-radius: 9px;
  border: 1px solid var(--fr-docs-line, #e7eaf1);
  background: var(--fr-docs-surface, #ffffff);
}
.adv-sr-domain {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  font-weight: 600;
  color: var(--fr-docs-ink, #172033);
  background: transparent;
  padding: 0;
}
.adv-sr-badge {
  margin-right: auto;
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
}
.adv-srb-brand {
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
}
.adv-srb-info {
  background: var(--fr-docs-info-soft, #edf4ff);
  color: var(--fr-docs-info, #2563a6);
}
.adv-srb-warn {
  background: var(--fr-docs-warning-soft, #fff6e2);
  color: var(--fr-docs-warning, #8f5f16);
}
.adv-sr-sw {
  position: relative;
  width: 34px;
  height: 20px;
  border-radius: 999px;
  background: var(--fr-docs-line-strong, #d2d7e2);
  flex-shrink: 0;
}
.adv-sr-sw i {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.22);
}
.adv-sw-1 {
  animation: adv-sw1-bg 8.8s ease-in-out infinite;
}
.adv-sw-1 i {
  animation: adv-sw1-k 8.8s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-sw-2 {
  animation: adv-sw2-bg 8.8s ease-in-out infinite;
}
.adv-sw-2 i {
  animation: adv-sw2-k 8.8s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-sw-3 {
  animation: adv-sw3-bg 8.8s ease-in-out infinite;
}
.adv-sw-3 i {
  animation: adv-sw3-k 8.8s cubic-bezier(0.23, 1, 0.32, 1) infinite;
}
.adv-srr-3 {
  animation: adv-srr3 8.8s ease-in-out infinite;
}
.adv-sr-r1 {
  animation: adv-sr-r1 8.8s ease-out infinite;
}
.adv-sr-r2 {
  animation: adv-sr-r2 8.8s ease-out infinite;
}
.adv-sr-r3 {
  animation: adv-sr-r3 8.8s ease-out infinite;
}
/* Anchored to right side of .adv-sr-list matching the 3 fixed 40px rows + 10px gaps */
.adv-sr-ptr {
  right: 22px;
  top: 32px;
  animation: adv-sr-ptr 8.8s cubic-bezier(0.25, 0.8, 0.25, 1) infinite;
}

@keyframes adv-sr-ptr {
  0%, 6% { opacity: 0; transform: translate(18px, -16px); }
  14%, 17% { opacity: 1; transform: translate(0, 0); }
  19% { opacity: 1; transform: translate(0, 2px) scale(0.9); }
  36%, 40% { opacity: 1; transform: translate(0, 50px); }
  42% { opacity: 1; transform: translate(0, 52px) scale(0.9); }
  60%, 64% { opacity: 1; transform: translate(0, 100px); }
  66% { opacity: 1; transform: translate(0, 102px) scale(0.9); }
  74%, 100% { opacity: 0; transform: translate(16px, 114px); }
}
@keyframes adv-sr-r1 {
  0%, 18% { opacity: 0; transform: scale(0.35); }
  20% { opacity: 0.9; transform: scale(0.8); }
  27%, 100% { opacity: 0; transform: scale(2); }
}
@keyframes adv-sr-r2 {
  0%, 41% { opacity: 0; transform: scale(0.35); }
  43% { opacity: 0.9; transform: scale(0.8); }
  50%, 100% { opacity: 0; transform: scale(2); }
}
@keyframes adv-sr-r3 {
  0%, 65% { opacity: 0; transform: scale(0.35); }
  67% { opacity: 0.9; transform: scale(0.8); }
  74%, 100% { opacity: 0; transform: scale(2); }
}
@keyframes adv-sw1-bg {
  0%, 18%, 94%, 100% { background: var(--fr-docs-line-strong, #d2d7e2); }
  22%, 88% { background: var(--fr-docs-brand-action, #eb3a70); }
}
@keyframes adv-sw1-k {
  0%, 18%, 94%, 100% { transform: translateX(0); }
  22%, 88% { transform: translateX(14px); }
}
@keyframes adv-sw2-bg {
  0%, 41%, 94%, 100% { background: var(--fr-docs-line-strong, #d2d7e2); }
  45%, 88% { background: var(--fr-docs-brand-action, #eb3a70); }
}
@keyframes adv-sw2-k {
  0%, 41%, 94%, 100% { transform: translateX(0); }
  45%, 88% { transform: translateX(14px); }
}
@keyframes adv-sw3-bg {
  0%, 65%, 94%, 100% { background: var(--fr-docs-line-strong, #d2d7e2); }
  69%, 88% { background: #d97706; }
}
@keyframes adv-sw3-k {
  0%, 65%, 94%, 100% { transform: translateX(0); }
  69%, 88% { transform: translateX(14px); }
}
@keyframes adv-srr3 {
  0%, 65%, 94%, 100% { border-color: var(--fr-docs-line, #e7eaf1); }
  69%, 88% { border-color: var(--fr-docs-warning-border, #f0dbb4); }
}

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

/* ==========================================================================
   Dark-mode fine-tuning
   ========================================================================== */
:global(.dark) .adv-doc-orig,
:global(.dark) .adv-set-pane,
:global(.dark) .adv-vocab-row,
:global(.dark) .adv-priv-zone {
  background: var(--fr-docs-surface-soft, #232833);
}
:global(.dark) .adv-quote-card {
  background: linear-gradient(145deg, #1c2028, rgba(244, 101, 144, 0.14));
}

/* ==========================================================================
   Responsive @container (max-width: 560px)
   ========================================================================== */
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
  .adv-cmp-top {
    flex-direction: column;
    align-items: flex-start;
  }
  .adv-cmp-cols {
    grid-template-columns: 1fr;
  }
  .adv-share-grid,
  .adv-set-grid,
  .adv-mini-settings {
    grid-template-columns: 1fr;
  }
  .adv-eng-row {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  .adv-eng-wire {
    display: none;
  }
  .adv-priv-zones {
    grid-template-columns: 1fr;
    gap: 8px;
  }
  .adv-priv-boundary {
    height: 16px;
  }
  .adv-priv-boundary::before {
    width: 2px;
    height: 100%;
    border-top: 0;
    border-left: 2px dashed var(--fr-docs-line-strong, #d2d7e2);
  }
  .adv-sync-flow {
    grid-template-columns: 1fr;
    gap: 8px;
  }
  .adv-sync-track {
    width: 2px;
    height: 18px;
    justify-self: center;
  }
  .adv-stats-kpis {
    grid-template-columns: 1fr;
  }
}

/* ==========================================================================
   prefers-reduced-motion: clean informative resting states
   ========================================================================== */
@media (prefers-reduced-motion: reduce) {
  .adv-shell *,
  .adv-shell *::before,
  .adv-shell *::after {
    animation: none !important;
    transition: none !important;
  }
  .adv-ptr,
  .adv-ripple,
  .adv-vocab-conn i,
  .adv-eng-pkt,
  .adv-priv-boundary i,
  .adv-sync-track i {
    display: none !important;
  }
  .adv-doc-cta-idle,
  .adv-doc-t-single,
  .adv-mp-cta-b,
  .adv-eng-st-b,
  .adv-tk-raw,
  .adv-sp-models {
    opacity: 0 !important;
  }
  .adv-doc-cta-done,
  .adv-doc-eq-badge,
  .adv-doc-rv1,
  .adv-doc-rv2,
  .adv-doc-rv3,
  .adv-cmp-ms,
  .adv-cmp-out,
  .adv-vocab-card,
  .adv-vocab-flip,
  .adv-vb-seen,
  .adv-gl-status,
  .adv-gl-tr,
  .adv-share-swatches,
  .adv-quote-card,
  .adv-share-done,
  .adv-ch-tr1,
  .adv-ch-tr2,
  .adv-mp-cta-a,
  .adv-eng-fb-tag,
  .adv-tk-mask,
  .adv-pz-2,
  .adv-pz-3,
  .adv-st-chk,
  .adv-sp-overview {
    opacity: 1 !important;
    transform: none !important;
  }
  .adv-vb-star-svg {
    fill: #eab308 !important;
    stroke: #ca8a04 !important;
  }
  .adv-cmp-bar i,
  .adv-stat-bar {
    transform: scale(1) !important;
  }
  .adv-sw-1,
  .adv-sw-2 {
    background: var(--fr-docs-brand-action, #eb3a70) !important;
  }
  .adv-sw-3 {
    background: #d97706 !important;
  }
  .adv-sw-1 i,
  .adv-sw-2 i,
  .adv-sw-3 i {
    transform: translateX(14px) !important;
  }
  .adv-st-tab1 {
    background: var(--fr-docs-brand-soft, #fff0f5) !important;
    border-color: var(--fr-docs-brand-border, #f3cdd9) !important;
    color: var(--vp-c-brand-1, #d4235a) !important;
  }
}
</style>
