<!-- 官网 Zotero 插件交互式动画演示：以 Zotero 7–10 原生界面还原三步安装与 24 项服务配置、工具栏二次确认与后台矢量双语翻译、增强内联划词与动态段落聚光灯。 -->
<script setup lang="ts">
import { computed, ref } from 'vue'
import DemoSteps from './DemoSteps.vue'
import { useDemoPlayback } from './useDemoPlayback'

type ZoteroGuideKind = 'zotero-install' | 'zotero-workflow' | 'zotero-reading'

const props = defineProps<{ kind: ZoteroGuideKind; en?: boolean }>()
const t = (zh: string, en: string) => (props.en ? en : zh)
const root = ref<HTMLElement | null>(null)
const { step, playing, reduced, select, replay } = useDemoPlayback(
  root,
  6,
  true,
  [1800, 1600, 1800, 1700, 1900, 2200]
)

const hoveredSentence = ref<number | null>(null)
const activeSentence = computed(() => {
  if (hoveredSentence.value !== null) return hoveredSentence.value
  if (props.kind === 'zotero-reading' && step.value >= 2 && step.value <= 3) {
    return step.value === 2 ? 0 : 1
  }
  return null
})

const stageLabels = computed(() => {
  if (props.kind === 'zotero-install') {
    return [
      t('安装 XPI 插件', 'Install XPI'),
      t('24 项服务配置', '24 Services Setup'),
      t('工具栏即刻就绪', 'Toolbar Ready'),
    ]
  }
  if (props.kind === 'zotero-workflow') {
    return [
      t('二次确认触发', 'Confirm to Start'),
      t('后台矢量翻译', 'Vector Export'),
      t('原文↔双语切换', 'Source ↔ Bilingual'),
    ]
  }
  return [
    t('增强内联划词', 'Rich Selection'),
    t('段落双语高亮', 'Hover Pair Sync'),
    t('智能高亮与聚光灯', 'Smart Focus & Spotlight'),
  ]
})

const activeStage = computed(() => (step.value < 2 ? 0 : step.value < 4 ? 1 : 2))
const workflowProgress = computed(() => [0, 12, 48, 86, 100, 100][step.value] ?? 0)
const installLabel = computed(() =>
  props.kind === 'zotero-install'
    ? t('Zotero 插件安装与 24 项服务配置流程', 'Zotero plugin install & 24-service setup flow')
    : props.kind === 'zotero-workflow'
      ? t('Zotero 工具栏二次确认与后台矢量翻译流程', 'Zotero confirmation menu & background vector PDF flow')
      : t('Zotero 阅读器增强划词与动态段落聚光灯流程', 'Zotero rich selection & dynamic paragraph spotlight flow')
)
</script>

<template>
  <figure ref="root" class="zg" :aria-label="installLabel">
    <DemoSteps
      :labels="stageLabels"
      :active="activeStage"
      :label="installLabel"
      :playing="playing"
      :reduced="reduced"
      :en="en"
      @select="select($event, [0, 2, 4])"
    />

    <div class="zg-window">
      <!-- Zotero 桌面端窗口顶栏 -->
      <div class="zg-chrome">
        <div class="zg-dots" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="zg-tabs">
          <span class="zg-tab" :class="{ 'is-active': kind !== 'zotero-reading' && !(kind === 'zotero-workflow' && step >= 4) }">
            {{ t('我的文库', 'My Library') }}
          </span>
          <span class="zg-tab" :class="{ 'is-active': kind === 'zotero-reading' || (kind === 'zotero-workflow' && step >= 4) }">
            Attention Is All You Need
          </span>
        </div>
        <span class="zg-ver">Zotero 7–10</span>
      </div>

      <!-- 场景 1：三步安装与 24 项服务原生设置 -->
      <div v-if="kind === 'zotero-install'" class="zg-stage">
        <div class="zg-toolbar">
          <span class="zg-tb-ghost"></span>
          <span class="zg-tb-ghost"></span>
          <span class="zg-tb-ghost"></span>
          <span
            class="zg-brand-btn"
            :class="{ 'is-visible': step >= 4, 'is-pulse': step >= 4 }"
            :title="t('流畅阅读工具栏图标', 'FluentRead toolbar icon')"
          >
            <img src="/brand-icon.webp" width="20" height="20" alt="" class="zg-brand-img" />
          </span>
          <span class="zg-tb-spacer"></span>
          <span class="zg-tb-chip" :class="{ 'is-focus': step < 2 }">
            {{ t('工具 → 插件 ⚙', 'Tools → Plugins ⚙') }}
          </span>
        </div>

        <div class="zg-install-body">
          <div v-if="step < 2" class="zg-modal">
            <div class="zg-modal-head">
              <strong>{{ t('插件管理器', 'Plugin Manager') }}</strong>
              <span class="zg-pill-accent">{{ t('从文件安装插件…', 'Install Plugin From File…') }}</span>
            </div>
            <div class="zg-file-pick" :class="{ 'is-picked': step === 1 }">
              <span class="zg-xpi-badge">XPI</span>
              <div>
                <strong>fluent-read-zotero.xpi</strong>
                <small>{{ t('兼容 Zotero 7 / 8 / 10 · 独立运行不读取扩展密钥', 'Zotero 7 / 8 / 10 · Standalone, zero shared keys') }}</small>
              </div>
              <span v-if="step === 1" class="zg-ok">✓</span>
            </div>
          </div>

          <div v-else-if="step < 4" class="zg-prefs">
            <aside class="zg-prefs-nav">
              <span>{{ t('常规', 'General') }}</span>
              <span>{{ t('同步', 'Sync') }}</span>
              <span class="is-active">{{ t('流畅阅读', 'FluentRead') }}</span>
            </aside>
            <div class="zg-prefs-main">
              <div class="zg-prefs-row">
                <small>{{ t('翻译引擎 · 3 分组 24 项服务', 'Engine · 24 Services in 3 Groups') }}</small>
                <span class="zg-select-mock">
                  {{ t('智能免费加速池 · 免密钥（或 DeepSeek / Claude / Ollama）', 'Smart Free Pool · Free (or DeepSeek / Claude / Ollama)') }}
                </span>
              </div>
              <div class="zg-prefs-row">
                <small>{{ t('学术优化与导出', 'Academic & Export') }}</small>
                <div class="zg-chip-row">
                  <span class="zg-mini-on">{{ t('学术论文风格', 'Academic Style') }}</span>
                  <span class="zg-mini-on">{{ t('矢量 PDF · 均衡', 'Vector · Balanced') }}</span>
                  <span class="zg-mini-off">{{ t('阅读辅助默认关', 'Assists Default OFF') }}</span>
                </div>
              </div>
              <div class="zg-prefs-foot">
                <span class="zg-btn-mock">{{ t('测试连接', 'Test Connection') }}</span>
                <span v-if="step >= 3" class="zg-ok-pill">✓ {{ t('连接成功：你好', 'Connection OK') }}</span>
              </div>
            </div>
          </div>

          <div v-else class="zg-ready">
            <div class="zg-ready-row">
              <span class="zg-ready-dot"></span>
              <strong>Attention Is All You Need</strong>
              <span class="zg-ready-meta">Vaswani et al. · 2017</span>
            </div>
            <div class="zg-callout-bar">
              <span>{{ t('安装完成！点击顶部玫红图标弹出二次确认菜单，或右键翻译标题与摘要。', 'Ready! Click the rose icon for the confirmation menu, or right-click to translate Title & Abstract.') }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 场景 2：工具栏二次确认 + 后台矢量翻译 + 右侧栏标题摘要双语卡 + 原文↔双语切换 -->
      <div v-else-if="kind === 'zotero-workflow'" class="zg-stage">
        <div class="zg-toolbar">
          <span class="zg-tb-ghost"></span>
          <span class="zg-tb-ghost"></span>
          <span class="zg-brand-btn is-visible" :class="{ 'is-pulse': step === 0 || step === 1 }">
            <img src="/brand-icon.webp" width="20" height="20" alt="" class="zg-brand-img" />
            <i v-if="step >= 2 && step < 4" class="zg-badge-num">1</i>
          </span>
          <span class="zg-tb-spacer"></span>
          <span v-if="step >= 4" class="zg-switch-pill" :class="{ 'is-pulse': step === 5 }">
            ⇄ {{ step === 5 ? t('已切回原文 PDF', 'Switched to Original') : t('矢量双语 PDF', 'Vector Bilingual PDF') }}
          </span>
        </div>

        <div class="zg-split">
          <div class="zg-main-pane">
            <template v-if="step < 4">
              <div class="zg-item-row is-selected">
                <span class="zg-pdf-tag">PDF</span>
                <div class="zg-item-info">
                  <strong>Attention Is All You Need</strong>
                  <small>Vaswani et al. · NeurIPS 2017</small>
                </div>
                <span v-if="step >= 2" class="zg-status-dot is-busy"></span>
              </div>
              <div v-if="step === 1" class="zg-ctx-menu">
                <span class="zg-ctx-head">{{ t('已选文献：Attention Is All You Need', 'Selected: Attention Is All You Need') }}</span>
                <span class="zg-ctx-sub">{{ t('免费加速池 · 原版排版 · 译至简体中文', 'Free Pool · Layout · To Simplified Chinese') }}</span>
                <span class="zg-ctx-sep"></span>
                <span class="is-hi">{{ t('翻译该文献（双语对照 PDF · 默认）', 'Translate This Document (Bilingual PDF · Default)') }}</span>
                <span>{{ t('翻译该文献（仅译文 PDF）', 'Translate This Document (Translated PDF)') }}</span>
              </div>
              <div class="zg-item-row">
                <span class="zg-pdf-tag">PDF</span>
                <div class="zg-item-info">
                  <strong>BERT: Pre-training of Deep Bidirectional Transformers</strong>
                  <small>Devlin et al. · NAACL 2019</small>
                </div>
              </div>
            </template>

            <template v-else>
              <div class="zg-pdf-spread">
                <div class="zg-pdf-page">
                  <small>EN · P.1</small>
                  <h5>Attention Is All You Need</h5>
                  <p>The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.</p>
                </div>
                <div class="zg-pdf-page is-zh" :class="{ 'is-dim': step === 5 }">
                  <small>{{ t('矢量双语 · P.1', 'Vector Bilingual · P.1') }}</small>
                  <h5>注意力机制就是你所需的一切</h5>
                  <p>主流的序列转换模型基于复杂的循环神经网络或卷积神经网络。</p>
                </div>
              </div>
            </template>

            <!-- Zotero 原生右下角进度浮窗 -->
            <div v-if="step >= 2 && step < 4" class="zg-toast">
              <div class="zg-toast-top">
                <strong>{{ t('流畅阅读 · 后台矢量导出', 'FluentRead · Background') }}</strong>
                <span>{{ workflowProgress }}%</span>
              </div>
              <div class="zg-bar"><i :style="{ width: `${workflowProgress}%` }"></i></div>
              <small>{{ t('自动翻译 PDF 目录书签 · 关闭工作台不中断', 'Auto-translates PDF bookmarks · Non-blocking') }}</small>
            </div>
          </div>

          <!-- 右侧原生 ItemPaneManager 分区（含标题与摘要缓存双语卡） -->
          <aside class="zg-sidebar">
            <div class="zg-side-head">
              <strong>{{ t('流畅阅读', 'FluentRead') }}</strong>
              <span>{{ t('免费加速池', 'Free Pool') }}</span>
            </div>
            <div class="zg-side-card">
              <div class="zg-side-status">
                <i :class="step >= 4 ? 'is-ok' : step >= 2 ? 'is-busy' : ''"></i>
                <span>
                  {{
                    step >= 4
                      ? t('双语 PDF 已就绪', 'Bilingual Ready')
                      : step >= 2
                        ? t(`翻译中 ${workflowProgress}%`, `Translating ${workflowProgress}%`)
                        : t('PDF 未翻译', 'Not Translated')
                  }}
                </span>
              </div>
              <div v-if="step >= 2 && step < 4" class="zg-bar"><i :style="{ width: `${workflowProgress}%` }"></i></div>
              <div class="zg-side-btns">
                <span class="zg-side-primary">
                  {{ step >= 4 ? t('打开译文', 'Open') : step >= 2 ? t('暂停', 'Pause') : t('双语 PDF', 'Bilingual') }}
                </span>
                <span class="zg-side-ghost">⚙</span>
              </div>
            </div>
            <div class="zg-side-abstract">
              <small>{{ t('标题与摘要 · 已缓存', 'Title & Abstract · Cached') }}</small>
              <strong>{{ t('注意力机制就是你所需的一切', 'Attention Is All You Need') }}</strong>
            </div>
          </aside>
        </div>
      </div>

      <!-- 场景 3：增强内联划词 + 段落级双语悬停高亮 + 正文智能高亮与动态段落聚光灯 -->
      <div v-else class="zg-stage">
        <div class="zg-toolbar">
          <span class="zg-tb-ghost"></span>
          <span class="zg-tb-ghost"></span>
          <span class="zg-tb-spacer"></span>
          <span class="zg-reader-icon" :title="t('翻译 / 切换双语', 'Translate / Switch')">
            <img src="/brand-icon.webp" width="16" height="16" alt="" class="zg-brand-img-sm" />
          </span>
          <span class="zg-reader-icon" :class="{ 'is-active': step >= 4 }" :title="t('阅读辅助（按需开启）', 'Reading Assist (opt-in)')">
            ✦
          </span>
        </div>

        <div class="zg-reader-canvas" :class="{ 'has-ruler': step >= 5 }">
          <!-- 动态段落阅读焦点聚光灯（第 5 帧完整框住当前双语段落） -->
          <div v-if="step >= 5" class="zg-ruler-overlay" aria-hidden="true">
            <div class="zg-ruler-top"></div>
            <div class="zg-ruler-band"></div>
            <div class="zg-ruler-bottom"></div>
          </div>

          <div class="zg-bi-demo">
            <div class="zg-bi-col">
              <small>{{ t('原文 · 段落锚定悬停同步', 'Original · Block-Anchored Hover') }}</small>
              <p>
                <span
                  class="zg-sent"
                  :class="{ 'is-selected-sel': step < 2, 'is-pair': activeSentence === 0 }"
                  @pointerenter="hoveredSentence = 0"
                  @pointerleave="hoveredSentence = null"
                >
                  <template v-if="step >= 4">
                    We propose a new simple network architecture, the <mark class="zg-hi-3">Transformer</mark>, based solely on <mark class="zg-hi-2">attention mechanisms</mark>.
                  </template>
                  <template v-else>
                    We propose a new simple network architecture, the Transformer, based solely on attention mechanisms.
                  </template>
                </span>
                {{ ' ' }}
                <span
                  class="zg-sent"
                  :class="{ 'is-pair': activeSentence === 1 }"
                  @pointerenter="hoveredSentence = 1"
                  @pointerleave="hoveredSentence = null"
                >
                  <template v-if="step >= 4">
                    Experiments show these models are <mark class="zg-hi-2">superior in quality</mark> while being more <mark class="zg-hi-3">parallelizable</mark>.
                  </template>
                  <template v-else>
                    Experiments show these models are superior in quality while being more parallelizable.
                  </template>
                </span>
              </p>

              <!-- 增强内联划词翻译卡（第 0–1 帧：含反向译向胶囊、+术语、朗读、双语切换） -->
              <div v-if="step < 2" class="zg-inline-popup">
                <div class="zg-inline-dots" aria-hidden="true">
                  <i style="background:#f5c249"></i>
                  <i style="background:#74c97e"></i>
                  <i style="background:#6fa8f5"></i>
                  <img src="/brand-icon.webp" width="15" height="15" alt="" class="zg-brand-img-sm" />
                  <span class="zg-dir-pill">{{ t('英 → 中', 'EN → ZH') }}</span>
                </div>
                <div class="zg-inline-result">
                  <span v-if="step === 0">{{ t('正在内联翻译…', 'Translating inline…') }}</span>
                  <span v-else>我们提出了一种全新的简洁网络架构 Transformer，完全基于注意力机制。</span>
                  <div v-if="step === 1" class="zg-inline-acts">
                    <span class="zg-term-chip">+ {{ t('术语', 'Term') }}</span>
                    <span :title="t('双语对照', 'Bilingual')">⇄</span>
                    <span :title="t('朗读', 'Speak')">🔊</span>
                    <span :title="t('复制', 'Copy')">⧉</span>
                    <span :title="t('存为双语笔记', 'Save Note')">✎</span>
                  </div>
                </div>
              </div>
            </div>

            <div class="zg-bi-col">
              <small>{{ t('译文 · 对应句精准点亮', 'Translation · Synced Highlight') }}</small>
              <p>
                <span
                  class="zg-sent"
                  :class="{ 'is-pair': activeSentence === 0 }"
                  @pointerenter="hoveredSentence = 0"
                  @pointerleave="hoveredSentence = null"
                >
                  <template v-if="step >= 4">
                    我们提出了一种全新的简洁网络架构 <mark class="zg-hi-3">Transformer</mark>，完全基于<mark class="zg-hi-2">注意力机制</mark>。
                  </template>
                  <template v-else>
                    我们提出了一种全新的简洁网络架构 Transformer，完全基于注意力机制。
                  </template>
                </span>
                {{ ' ' }}
                <span
                  class="zg-sent"
                  :class="{ 'is-pair': activeSentence === 1 }"
                  @pointerenter="hoveredSentence = 1"
                  @pointerleave="hoveredSentence = null"
                >
                  <template v-if="step >= 4">
                    实验表明这类模型在<mark class="zg-hi-2">质量上更优</mark>，同时具备更高的<mark class="zg-hi-3">并行化能力</mark>。
                  </template>
                  <template v-else>
                    实验表明这类模型在质量上更优，同时具备更高的并行化能力。
                  </template>
                </span>
              </p>
              <div v-if="step >= 4" class="zg-assist-pill-bar">
                <span class="is-on">✦ {{ t('正文智能高亮', 'Prose Highlight') }}</span>
                <span :class="{ 'is-on': step >= 5 }">▤ {{ t('动态段落聚光灯', 'Paragraph Spotlight') }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <figcaption class="zg-controls">
      <small>{{ t('交互式动态演示 · 可点击上方步骤或悬停双语句子体验', 'Interactive demo · click steps or hover bilingual sentences') }}</small>
      <div>
        <button type="button" @click="playing = !playing">
          {{ playing ? t('Ⅱ 暂停', 'Ⅱ Pause') : t('▶ 播放', '▶ Play') }}
        </button>
        <button type="button" @click="replay">{{ t('↻ 重播', '↻ Replay') }}</button>
      </div>
    </figcaption>
  </figure>
</template>

<style scoped>
.zg {
  margin: 18px 0 22px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.zg-window {
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
  overflow: hidden;
  box-shadow: 0 10px 28px rgba(23, 32, 51, 0.06);
}
.zg-chrome {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  background: var(--vp-c-bg-elv);
  border-bottom: 1px solid var(--vp-c-divider);
  font-size: 12px;
}
.zg-dots { display: inline-flex; gap: 5px; }
.zg-dots i { width: 9px; height: 9px; border-radius: 9999px; background: var(--vp-c-divider); display: block; }
.zg-tabs { display: flex; gap: 6px; min-width: 0; overflow: hidden; }
.zg-tab {
  padding: 3px 9px;
  border-radius: 6px;
  font-size: 11.5px;
  color: var(--vp-c-text-2);
  white-space: nowrap;
}
.zg-tab.is-active {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font-weight: 600;
  border: 1px solid var(--vp-c-divider);
}
.zg-ver { margin-left: auto; font-size: 11px; color: var(--vp-c-text-3); }

.zg-stage { padding: 12px; display: flex; flex-direction: column; gap: 10px; min-height: 248px; }
.zg-toolbar {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 10px;
  border-radius: 9px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}
.zg-tb-ghost { width: 18px; height: 18px; border-radius: 5px; background: var(--vp-c-bg-soft); border: 1px solid var(--vp-c-divider); }
.zg-tb-spacer { flex: 1; }
.zg-brand-btn {
  position: relative;
  width: 24px; height: 24px; border-radius: 6px;
  display: inline-flex; align-items: center; justify-content: center;
  opacity: 0.25; transition: opacity 220ms ease, transform 220ms ease, box-shadow 220ms ease;
}
.zg-brand-img { width: 20px; height: 20px; border-radius: 5px; display: block; }
.zg-brand-img-sm { width: 16px; height: 16px; border-radius: 4px; display: block; }
.zg-brand-btn.is-visible { opacity: 1; }
.zg-brand-btn.is-pulse { box-shadow: 0 0 0 4px rgba(239, 71, 118, 0.24); transform: scale(1.06); }
.zg-badge-num {
  position: absolute; top: -4px; right: -4px;
  width: 14px; height: 14px; border-radius: 9999px;
  background: #172033; color: #fff; font-style: normal;
  font-size: 9.5px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center;
}
.zg-tb-chip {
  font-size: 11.5px; padding: 3px 8px; border-radius: 6px;
  background: var(--vp-c-bg-soft); color: var(--vp-c-text-2);
}
.zg-tb-chip.is-focus { background: rgba(239, 71, 118, 0.14); color: #d4235a; font-weight: 600; }
.zg-switch-pill {
  font-size: 11.5px; padding: 3px 9px; border-radius: 9999px;
  background: rgba(20, 126, 92, 0.12); color: #147e5c; font-weight: 600;
}
.zg-switch-pill.is-pulse { background: rgba(239, 71, 118, 0.14); color: #d4235a; }

.zg-install-body { flex: 1; display: flex; flex-direction: column; justify-content: center; }
.zg-modal, .zg-prefs, .zg-ready {
  background: var(--vp-c-bg); border: 1px solid var(--vp-c-divider); border-radius: 10px; padding: 12px;
}
.zg-modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; font-size: 13px; }
.zg-pill-accent { font-size: 11.5px; padding: 3px 9px; border-radius: 6px; background: rgba(239, 71, 118, 0.14); color: #d4235a; font-weight: 600; }
.zg-file-pick {
  display: flex; align-items: center; gap: 10px; padding: 10px; border-radius: 8px;
  border: 1px dashed var(--vp-c-divider); transition: border-color 180ms ease, background-color 180ms ease;
}
.zg-file-pick.is-picked { border-style: solid; border-color: #ef4776; background: rgba(239, 71, 118, 0.06); }
.zg-file-pick small { display: block; font-size: 11.5px; color: var(--vp-c-text-2); }
.zg-xpi-badge { font-size: 11px; font-weight: 700; padding: 4px 7px; border-radius: 6px; background: #ef4776; color: #fff; }
.zg-ok { margin-left: auto; color: #147e5c; font-weight: 700; }

.zg-prefs { display: grid; grid-template-columns: 110px 1fr; gap: 12px; padding: 10px; }
.zg-prefs-nav { display: flex; flex-direction: column; gap: 4px; border-right: 1px solid var(--vp-c-divider); padding-right: 10px; font-size: 12px; color: var(--vp-c-text-2); }
.zg-prefs-nav span { padding: 4px 8px; border-radius: 6px; }
.zg-prefs-nav span.is-active { background: rgba(239, 71, 118, 0.14); color: #d4235a; font-weight: 600; }
.zg-prefs-main { display: flex; flex-direction: column; gap: 8px; }
.zg-prefs-row { display: flex; flex-direction: column; gap: 3px; }
.zg-prefs-row small { font-size: 11px; color: var(--vp-c-text-2); }
.zg-select-mock { font-size: 12px; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-soft); }
.zg-chip-row { display: flex; gap: 6px; flex-wrap: wrap; }
.zg-mini-on { font-size: 11px; padding: 2px 8px; border-radius: 9999px; background: rgba(239, 71, 118, 0.12); color: #d4235a; font-weight: 500; }
.zg-mini-off { font-size: 11px; padding: 2px 8px; border-radius: 9999px; background: var(--vp-c-bg-soft); color: var(--vp-c-text-2); border: 1px solid var(--vp-c-divider); }
.zg-prefs-foot { display: flex; align-items: center; gap: 8px; margin-top: 2px; }
.zg-btn-mock { font-size: 11.5px; padding: 4px 10px; border-radius: 6px; background: #eb3a70; color: #fff; font-weight: 600; }
.zg-ok-pill { font-size: 11.5px; color: #147e5c; font-weight: 600; }

.zg-ready { display: flex; flex-direction: column; gap: 10px; }
.zg-ready-row { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.zg-ready-dot { width: 8px; height: 8px; border-radius: 9999px; background: #24b47e; box-shadow: 0 0 0 3px rgba(36, 180, 126, 0.2); }
.zg-ready-meta { margin-left: auto; font-size: 11.5px; color: var(--vp-c-text-2); }
.zg-callout-bar { font-size: 12px; padding: 8px 10px; border-radius: 8px; background: rgba(239, 71, 118, 0.08); color: var(--vp-c-text-1); }

/* 场景 2 布局 */
.zg-split { display: grid; grid-template-columns: 1fr 196px; gap: 10px; flex: 1; }
.zg-main-pane {
  position: relative; background: var(--vp-c-bg); border: 1px solid var(--vp-c-divider);
  border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 8px; min-height: 178px;
}
.zg-item-row { display: flex; align-items: center; gap: 8px; padding: 7px 9px; border-radius: 8px; border: 1px solid transparent; }
.zg-item-row.is-selected { background: rgba(239, 71, 118, 0.08); border-color: rgba(239, 71, 118, 0.3); }
.zg-pdf-tag { font-size: 10px; font-weight: 700; padding: 2px 5px; border-radius: 4px; background: var(--vp-c-bg-soft); border: 1px solid var(--vp-c-divider); }
.zg-item-info { min-width: 0; }
.zg-item-info strong { display: block; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.zg-item-info small { font-size: 11px; color: var(--vp-c-text-2); }
.zg-status-dot { margin-left: auto; width: 8px; height: 8px; border-radius: 9999px; background: #ef4776; }
.zg-ctx-menu {
  align-self: flex-start; margin-left: 24px; padding: 6px; border-radius: 9px;
  background: var(--vp-c-bg-elv); border: 1px solid var(--vp-c-divider);
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.14); display: flex; flex-direction: column; gap: 2px; font-size: 11.5px;
}
.zg-ctx-menu span { padding: 3px 8px; border-radius: 5px; }
.zg-ctx-head { font-weight: 600; color: var(--vp-c-text-1); font-size: 11px; }
.zg-ctx-sub { color: var(--vp-c-text-2); font-size: 10.5px; }
.zg-ctx-sep { height: 1px; padding: 0 !important; margin: 2px 4px; background: var(--vp-c-divider); }
.zg-ctx-menu span.is-hi { background: #eb3a70; color: #fff; font-weight: 600; }

.zg-pdf-spread { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; flex: 1; }
.zg-pdf-page {
  padding: 9px; border-radius: 8px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-soft);
  font-size: 11.5px; line-height: 1.5; transition: opacity 200ms ease;
}
.zg-pdf-page.is-zh { border-color: rgba(239, 71, 118, 0.32); }
.zg-pdf-page.is-dim { opacity: 0.45; }
.zg-pdf-page small { font-size: 10.5px; color: var(--vp-c-text-2); display: block; margin-bottom: 4px; }
.zg-pdf-page h5 { margin: 0 0 4px; font-size: 12.5px; font-weight: 600; }
.zg-pdf-page p { margin: 0; color: var(--vp-c-text-2); }

.zg-toast {
  position: absolute; right: 10px; bottom: 10px; width: 236px; padding: 8px 10px;
  border-radius: 9px; background: var(--vp-c-bg-elv); border: 1px solid var(--vp-c-divider);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14); display: flex; flex-direction: column; gap: 4px;
}
.zg-toast-top { display: flex; justify-content: space-between; font-size: 11.5px; font-variant-numeric: tabular-nums; }
.zg-toast small { font-size: 10.5px; color: var(--vp-c-text-2); }
.zg-bar { height: 4px; border-radius: 9999px; background: var(--vp-c-divider); overflow: hidden; }
.zg-bar > i { display: block; height: 100%; background: linear-gradient(90deg, #f45686, #e53268); transition: width 260ms ease; }

.zg-sidebar {
  background: var(--vp-c-bg); border: 1px solid var(--vp-c-divider); border-radius: 10px;
  padding: 9px; display: flex; flex-direction: column; gap: 8px;
}
.zg-side-head { display: flex; justify-content: space-between; align-items: center; font-size: 12px; }
.zg-side-head span { font-size: 10.5px; padding: 1px 6px; border-radius: 9999px; background: var(--vp-c-bg-soft); color: var(--vp-c-text-2); }
.zg-side-card { padding: 8px; border-radius: 8px; background: var(--vp-c-bg-soft); display: flex; flex-direction: column; gap: 7px; }
.zg-side-status { display: flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 600; }
.zg-side-status i { width: 7px; height: 7px; border-radius: 9999px; background: #94a3b8; display: block; }
.zg-side-status i.is-busy { background: #ef4776; }
.zg-side-status i.is-ok { background: #24b47e; }
.zg-side-btns { display: flex; gap: 5px; }
.zg-side-primary { flex: 1; text-align: center; font-size: 11.5px; font-weight: 600; padding: 4px 8px; border-radius: 9999px; background: linear-gradient(135deg, #f45686, #e53268); color: #fff; }
.zg-side-ghost { width: 26px; text-align: center; font-size: 12px; padding: 4px 0; border-radius: 6px; border: 1px solid var(--vp-c-divider); }
.zg-side-abstract {
  padding: 7px 8px; border-radius: 8px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-soft);
  display: flex; flex-direction: column; gap: 2px;
}
.zg-side-abstract small { font-size: 10px; color: #147e5c; font-weight: 600; }
.zg-side-abstract strong { font-size: 11px; line-height: 1.35; color: var(--vp-c-text-1); }

/* 场景 3 阅读辅助与双语悬停 */
.zg-reader-icon {
  width: 24px; height: 24px; border-radius: 6px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 13px; color: var(--vp-c-text-2);
}
.zg-reader-icon.is-active { background: rgba(239, 71, 118, 0.14); color: #ef4776; }
.zg-reader-canvas {
  position: relative; background: var(--vp-c-bg); border: 1px solid var(--vp-c-divider);
  border-radius: 10px; padding: 12px; overflow: hidden;
}
.zg-ruler-overlay { position: absolute; inset: 0; pointer-events: none; z-index: 2; }
.zg-ruler-top { position: absolute; top: 0; left: 0; right: 0; height: 22%; background: rgba(15, 23, 42, 0.14); }
.zg-ruler-band {
  position: absolute; top: 22%; left: 0; right: 0; height: 54%;
  border-top: 1.5px solid rgba(239, 71, 118, 0.55); border-bottom: 1.5px solid rgba(239, 71, 118, 0.55);
  background: rgba(239, 71, 118, 0.03);
}
.zg-ruler-bottom { position: absolute; top: 76%; bottom: 0; left: 0; right: 0; background: rgba(15, 23, 42, 0.14); }

.zg-bi-demo { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; position: relative; z-index: 1; }
.zg-bi-col small { display: block; font-size: 11px; color: var(--vp-c-text-2); margin-bottom: 6px; }
.zg-bi-col p { margin: 0; font-size: 12.5px; line-height: 1.65; }
.zg-sent { border-radius: 4px; padding: 1px 2px; cursor: pointer; transition: background-color 140ms ease, box-shadow 140ms ease; }
.zg-sent.is-selected-sel { background: rgba(111, 168, 245, 0.24); }
.zg-sent.is-pair { background: rgba(239, 71, 118, 0.18); box-shadow: 0 0 0 1px rgba(239, 71, 118, 0.4); }
.zg-hi-2 { background: rgba(239, 71, 118, 0.16); color: inherit; border-radius: 3px; padding: 0 2px; }
.zg-hi-3 { background: rgba(239, 71, 118, 0.30); color: inherit; border-radius: 3px; padding: 0 2px; }

.zg-inline-popup {
  margin-top: 8px; padding: 8px 10px; border-radius: 9px;
  background: var(--vp-c-bg-soft); border: 1px solid var(--vp-c-divider);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.08);
}
.zg-inline-dots { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.zg-inline-dots i { width: 12px; height: 12px; border-radius: 9999px; display: block; }
.zg-dir-pill {
  margin-left: auto; font-size: 10px; font-weight: 600; padding: 1px 6px;
  border-radius: 9999px; background: rgba(239, 71, 118, 0.12); color: #d4235a;
}
.zg-inline-result { font-size: 12px; line-height: 1.5; }
.zg-inline-acts { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 6px; font-size: 12px; color: var(--vp-c-text-2); }
.zg-term-chip {
  margin-right: auto; font-size: 10.5px; font-weight: 600; padding: 1px 7px;
  border-radius: 9999px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg); color: var(--vp-c-text-1);
}

.zg-assist-pill-bar { display: flex; gap: 6px; margin-top: 10px; flex-wrap: wrap; }
.zg-assist-pill-bar span {
  font-size: 11px; padding: 2px 8px; border-radius: 9999px;
  border: 1px solid var(--vp-c-divider); color: var(--vp-c-text-2);
}
.zg-assist-pill-bar span.is-on { border-color: #ef4776; background: rgba(239, 71, 118, 0.12); color: #d4235a; font-weight: 600; }

.zg-controls {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  font-size: 12px; color: var(--vp-c-text-2);
}
.zg-controls > div { display: inline-flex; gap: 6px; }
.zg-controls button {
  border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-soft); color: var(--vp-c-text-1);
  border-radius: 7px; padding: 3px 9px; font-size: 12px; cursor: pointer;
}
.zg-controls button:hover { border-color: #ef4776; color: #d4235a; }

@media (max-width: 640px) {
  .zg-split, .zg-bi-demo, .zg-pdf-spread, .zg-prefs { grid-template-columns: 1fr; }
  .zg-prefs-nav { border-right: 0; border-bottom: 1px solid var(--vp-c-divider); padding: 0 0 8px; flex-direction: row; }
  .zg-toast { position: static; width: auto; margin-top: 6px; }
}
@media (prefers-reduced-motion: reduce) {
  .zg-brand-btn, .zg-bar > i, .zg-sent { transition: none; }
}
</style>
