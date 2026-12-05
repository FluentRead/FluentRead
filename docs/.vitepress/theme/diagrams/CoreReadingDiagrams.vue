<script setup lang="ts">
import { computed, ref } from 'vue'
import { withBase } from 'vitepress'

const props = defineProps<{
  kind: 'ecosystem-map' | 'webpage-modes' | 'shortcuts-board' | 'appearance-styles'
  en: boolean
}>()

const t = (zh: string, english: string) => (props.en ? english : zh)
const link = (path: string) => withBase((props.en ? '/en' : '') + path)

type StylePreset = 'quote' | 'highlight' | 'card' | 'blur'
const activeStyle = ref<StylePreset>('quote')
const stylePresets = computed(() => [
  { key: 'quote' as const, label: t('引用色条', 'Quote bar'), desc: t('轻量克制，适合长时间读文档和论文。', 'Clean and quiet for long docs and papers.') },
  { key: 'highlight' as const, label: t('柔和标记', 'Soft marker'), desc: t('一眼区分原文与译文，适合快速扫读。', 'Clear visual contrast for fast scanning.') },
  { key: 'card' as const, label: t('自适应卡片', 'Adaptive card'), desc: t('随网页明暗自动配色，深浅页都清晰。', 'Adapts automatically to light and dark sections.') },
  { key: 'blur' as const, label: t('模糊遮罩', 'Blur until hover'), desc: t('先读原文，鼠标移上去再看译文。', 'Hover or focus to reveal the translation.') },
])
const activeStyleMeta = computed(
  () => stylePresets.value.find((s) => s.key === activeStyle.value) ?? stylePresets.value[0]
)

type WebpageModeKey = 'full' | 'section' | 'hover' | 'selection'
const activeWebMode = ref<WebpageModeKey>('full')

const webModes = computed(() => [
  {
    key: 'full' as const,
    label: t('全文双语', 'Full page'),
    trigger: t('点击工具栏图标 / Alt+T', 'Toolbar icon / Alt+T'),
    bestFor: t('整篇英文文章、技术文档、arXiv 论文', 'Full articles, docs, and arXiv papers'),
    guidePath: '/guide/webpage-translation',
  },
  {
    key: 'section' as const,
    label: t('局部翻译', 'Section'),
    trigger: t('菜单点「局部」/ Alt+R', 'Menu "Section" / Alt+R'),
    bestFor: t('只想翻评论区、README 或单个区块', 'Just one README, post, or comment thread'),
    guidePath: t('/guide/webpage-translation#局部翻译', '/guide/webpage-translation#section-translation'),
  },
  {
    key: 'hover' as const,
    label: t('悬浮单段', 'Hover'),
    trigger: t('鼠标指段落 + 按 Control', 'Hover paragraph + Control'),
    bestFor: t('大部分看得懂，偶尔翻卡壳的那一段', 'Occasional tough paragraphs while skimming'),
    guidePath: '/guide/hover-translation',
  },
  {
    key: 'selection' as const,
    label: t('划词卡片', 'Selection'),
    trigger: t('选中文字点图标', 'Select text + click icon'),
    bestFor: t('查词音标、听朗读、拆句法与收藏', 'Word lookup, TTS, grammar & vocabulary'),
    guidePath: '/guide/deepseek-harness',
  },
])

const currentWebMode = computed(
  () => webModes.value.find((m) => m.key === activeWebMode.value) ?? webModes.value[0]
)

const isMac = ref(false)
const modAlt = computed(() => (isMac.value ? 'Option' : 'Alt'))
const modCmd = computed(() => (isMac.value ? '⌘' : 'Ctrl'))

const shortcutGroups = computed(() => [
  {
    title: t('网页阅读', 'Webpage reading'),
    items: [
      { keys: [modAlt.value, 'T'], desc: t('整页翻译 / 恢复原文', 'Translate / restore page') },
      { keys: ['Control'], desc: t('悬停翻译 / 恢复单段', 'Toggle hovered paragraph') },
      { keys: [modAlt.value, 'C'], desc: t('复制鼠标所在段落', 'Copy hovered paragraph') },
      { keys: [modAlt.value, 'R'], desc: t('局部框选翻译', 'Section picker') },
    ],
  },
  {
    title: t('圈选、视频与工具', 'Area, video & tools'),
    items: [
      { keys: ['Shift', 'Z'], desc: t('圈选截屏翻译', 'Area screenshot translation') },
      { keys: [modAlt.value, 'M'], desc: t('切换视频字幕模式', 'Switch video caption mode') },
      { keys: ['Space ×3'], desc: t('输入框翻译草稿', 'Translate input draft') },
      { keys: [modCmd.value, 'Enter'], desc: t('翻译中心立即翻译', 'Translate in center') },
    ],
  },
])

const quickMap = computed(() => [
  {
    title: t('网页阅读', 'Webpages'),
    links: [
      { text: t('全文与局部', 'Page & section'), to: '/guide/webpage-translation' },
      { text: t('划词翻译', 'Selection'), to: '/guide/deepseek-harness' },
      { text: t('悬浮单段', 'Hover'), to: '/guide/hover-translation' },
      { text: t('输入框翻译', 'Input'), to: '/guide/input-translation' },
    ],
  },
  {
    title: t('文档与媒体', 'Docs & media'),
    links: [
      { text: t('文档翻译', 'Documents'), to: '/guide/document-translation' },
      { text: t('图片与漫画', 'Image & manga'), to: '/guide/image-translation' },
      { text: t('圈选翻译', 'Area crop'), to: '/guide/area-translation' },
      { text: t('视频与会议字幕', 'Video & meetings'), to: '/guide/video-subtitles' },
    ],
  },
  {
    title: t('学习与设置', 'Study & setup'),
    links: [
      { text: t('学习中心', 'Learning center'), to: '/guide/vocabulary-book' },
      { text: t('翻译服务', 'Providers'), to: '/config/translation-engines' },
      { text: t('隐私防护', 'Privacy shield'), to: '/config/privacy-protection' },
      { text: t('备份与同步', 'Backup & sync'), to: '/config/backup-sync' },
    ],
  },
])
</script>

<template>
  <!-- 1. 极简能力速览 -->
  <div v-if="kind === 'ecosystem-map'" class="eco-clean">
    <div v-for="row in quickMap" :key="row.title" class="eco-row">
      <strong>{{ row.title }}</strong>
      <div class="eco-links">
        <a v-for="item in row.links" :key="item.to" class="fr-dg-link-pill" :href="link(item.to)">
          {{ item.text }} →
        </a>
      </div>
    </div>
  </div>

  <!-- 2. 四种网页翻译方式对比 -->
  <div v-else-if="kind === 'webpage-modes'">
    <div class="fr-dg-tabs" role="group" :aria-label="t('切换网页翻译模式', 'Choose webpage translation mode')">
      <button
        v-for="mode in webModes"
        :key="mode.key"
        type="button"
        class="fr-dg-tab"
        :aria-pressed="activeWebMode === mode.key"
        @click="activeWebMode = mode.key"
      >
        {{ mode.label }}
      </button>
    </div>

    <div class="wm-grid">
      <div class="wm-preview" aria-hidden="true">
        <div class="wm-p" :class="{ active: activeWebMode === 'full' || activeWebMode === 'hover' }">
          <p class="wm-orig">
            <span v-if="activeWebMode === 'selection'" class="wm-sel">Clear guides turn complex tools</span>
            <span v-else>Clear guides turn complex tools</span> into daily habits.
          </p>
          <p v-if="activeWebMode === 'full' || activeWebMode === 'hover'" class="wm-tr">
            清晰的指南能把复杂工具变成日常习惯。
          </p>
          <p v-if="activeWebMode === 'selection'" class="wm-pop">
            {{ t('划词卡片：清晰的指南能把复杂工具…', 'Card: Clear guides turn complex tools…') }}
          </p>
        </div>

        <div class="wm-p" :class="{ dashed: activeWebMode === 'section' }">
          <p class="wm-orig">Compare originals and translations right on the page.</p>
          <p v-if="activeWebMode === 'full' || activeWebMode === 'section'" class="wm-tr">
            无需离开原网页，逐段对照原文与译文。
          </p>
        </div>
      </div>

      <div class="wm-info">
        <div>
          <small>{{ t('怎么触发', 'Trigger') }}</small>
          <strong>{{ currentWebMode.trigger }}</strong>
        </div>
        <div>
          <small>{{ t('适合什么场景', 'Best for') }}</small>
          <p>{{ currentWebMode.bestFor }}</p>
        </div>
        <a class="fr-dg-link-pill" :href="link(currentWebMode.guidePath)">
          {{ t('查看详细步骤', 'Read steps') }} →
        </a>
      </div>
    </div>
  </div>

  <!-- 3. 译文样式实时预览 -->
  <div v-else-if="kind === 'appearance-styles'">
    <div class="fr-dg-tabs" role="group" :aria-label="t('预览译文样式预设', 'Preview translation style presets')">
      <button
        v-for="preset in stylePresets"
        :key="preset.key"
        type="button"
        class="fr-dg-tab"
        :aria-pressed="activeStyle === preset.key"
        @click="activeStyle = preset.key"
      >
        {{ preset.label }}
      </button>
    </div>

    <div class="ap-box">
      <p class="ap-orig">
        {{ t('Good typography stays quiet until you need to compare a difficult phrase.', '克制的排版在平时保持安静，只在核对难句时清晰浮现。') }}
      </p>
      <div class="ap-trans-slot">
        <p class="ap-trans ap-style-card ap-sizer" aria-hidden="true">
          {{ t('克制的排版在平时保持安静，只在核对难句时清晰浮现。', 'Good typography stays quiet until you need to compare a difficult phrase.') }}
        </p>
        <p class="ap-trans ap-live" :class="`ap-style-${activeStyle}`" tabindex="0">
          {{ t('克制的排版在平时保持安静，只在核对难句时清晰浮现。', 'Good typography stays quiet until you need to compare a difficult phrase.') }}
        </p>
      </div>
      <div class="ap-desc-slot">
        <small v-for="preset in stylePresets" :key="preset.key" class="ap-desc ap-sizer" aria-hidden="true">{{ preset.desc }}</small>
        <small class="ap-desc ap-live">{{ activeStyleMeta.desc }}</small>
      </div>
    </div>
  </div>

  <!-- 4. 快捷键速查 -->
  <div v-else>
    <div class="fr-dg-tabs" role="group" :aria-label="t('切换操作系统键位', 'Switch keyboard layout')">
      <button type="button" class="fr-dg-tab" :aria-pressed="!isMac" @click="isMac = false">
        Windows / Linux
      </button>
      <button type="button" class="fr-dg-tab" :aria-pressed="isMac" @click="isMac = true">
        macOS
      </button>
    </div>

    <div class="fr-dg-grid-2">
      <div v-for="group in shortcutGroups" :key="group.title" class="fr-dg-card">
        <div class="fr-dg-card-title">{{ group.title }}</div>
        <ul class="kb-list">
          <li v-for="item in group.items" :key="item.desc">
            <span class="fr-dg-kbd-row">
              <template v-for="(k, idx) in item.keys" :key="k + idx">
                <kbd class="fr-dg-kbd">{{ k }}</kbd>
                <span v-if="idx < item.keys.length - 1" class="fr-dg-plus">+</span>
              </template>
            </span>
            <span class="kb-desc">{{ item.desc }}</span>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>

<style scoped>
.eco-clean {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.eco-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
}
.eco-row strong {
  min-width: 76px;
  font-size: 12.5px;
  color: var(--fr-docs-muted, #5d6678);
}
.eco-links {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.wm-grid {
  display: grid;
  grid-template-columns: 1.25fr 1fr;
  gap: 14px;
  align-items: stretch;
}
.wm-preview {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wm-p {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
  border: 1px solid transparent;
}
.wm-p.active {
  background: var(--fr-docs-brand-soft, #fff0f5);
}
.wm-p.dashed {
  border: 1.5px dashed var(--vp-c-brand-1, #d4235a);
  background: var(--fr-docs-brand-soft, #fff0f5);
}
.wm-orig {
  font-size: 12.5px;
  color: var(--fr-docs-ink, #172033);
}
.wm-sel {
  background: var(--fr-docs-brand-soft, #fff0f5);
  border-bottom: 2px solid var(--vp-c-brand-1, #d4235a);
}
.wm-tr {
  margin-top: 5px !important;
  padding-left: 8px;
  border-left: 2px solid var(--vp-c-brand-1, #d4235a);
  font-size: 12.5px;
  color: var(--vp-c-brand-1, #d4235a);
}
.wm-pop {
  margin-top: 6px !important;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--fr-docs-surface, #ffffff);
  border: 1px solid var(--fr-docs-brand-border, #f3cdd9);
  font-size: 12px;
  color: var(--vp-c-brand-1, #d4235a);
}
.wm-info {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.wm-info small {
  display: block;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
}
.wm-info strong {
  font-size: 13px;
}
.wm-info p {
  font-size: 12.5px;
  color: var(--fr-docs-ink, #172033);
}
.wm-info a {
  margin-top: auto;
  align-self: flex-start;
}

.ap-box {
  padding: 14px;
  border-radius: 8px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.ap-orig {
  font-size: 13.5px;
  color: var(--fr-docs-ink, #172033);
}
.ap-trans-slot,
.ap-desc-slot {
  display: grid;
  align-items: center;
}
.ap-sizer,
.ap-live {
  grid-area: 1 / 1;
  min-width: 0;
}
.ap-sizer {
  visibility: hidden;
  pointer-events: none;
  user-select: none;
}
.ap-trans {
  margin-top: 8px !important;
  font-size: 14px;
  transition: filter 0.2s ease;
}
.ap-style-quote {
  padding-left: 10px;
  border-left: 3px solid var(--vp-c-brand-1, #d4235a);
  color: var(--vp-c-brand-1, #d4235a);
}
.ap-style-highlight {
  display: inline-block;
  padding: 3px 9px;
  border-radius: 5px;
  background: var(--fr-docs-warning-soft, #fff6e2);
  color: var(--fr-docs-ink, #172033);
}
.ap-style-card {
  padding: 8px 11px;
  border-radius: 7px;
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
}
.ap-style-blur {
  padding: 7px 10px;
  border-radius: 6px;
  background: var(--fr-docs-surface, #ffffff);
  filter: blur(5px);
  cursor: pointer;
}
.ap-style-blur:hover,
.ap-style-blur:focus {
  filter: none;
}
.ap-desc {
  display: block;
  margin-top: 10px;
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}

.kb-list {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.kb-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}
.kb-desc {
  color: var(--fr-docs-muted, #5d6678);
  text-align: right;
}

@container (max-width: 600px) {
  .wm-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
