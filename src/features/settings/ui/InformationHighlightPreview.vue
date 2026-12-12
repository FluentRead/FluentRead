<!--
@file src/features/settings/ui/InformationHighlightPreview.vue
文件职责：在多段自然文本中即时预览纯本地跨段 TF-IDF 智能高亮的密度、六套配色、绘制方式与浅/深背景可读性，并可切换到未高亮的原文对比。
主要内容：示例段落整体输入 scoreInformationDocument 计算跨段 TF-IDF 与参考峰值，复用真实热力层级校准和浅/深色透明度映射；提供纯本地视图对比开关（浅/深背景、高亮/原文），底部实时显示当前标注数与纯本地零改文说明。
模块边界：纯展示组件，不访问网页正文、不发起网络请求、不写入用户配置。
-->
<template>
  <figure
    class="information-highlight-preview"
    :class="[`style-${preferences.style}`, {'is-compact': compact, 'is-dark-surface': darkSurface}]"
    :style="{'--highlight-preview-rgb': palette.rgb}"
    :data-information-highlight-preview-color="preferences.color"
    :data-information-highlight-preview-style="preferences.style"
    :data-information-highlight-preview-density="preferences.density"
    :data-information-highlight-preview-surface="darkSurface ? 'dark' : 'light'"
    data-testid="information-highlight-preview"
  >
    <div class="highlight-preview-heading">
      <span>{{ t('informationHighlight.preview.label') }}</span>
      <span class="highlight-preview-controls">
        <span class="highlight-preview-compare" role="group" :aria-label="t('informationHighlight.preview.surfaceLabel')">
          <button
            v-for="item in surfaces"
            :key="String(item.value)"
            type="button"
            :aria-pressed="darkSurface === item.value"
            :class="{selected: darkSurface === item.value}"
            :onClick="item.choose"
            :data-information-highlight-preview-surface="item.value ? 'dark' : 'light'"
          >{{ t(item.value ? 'informationHighlight.preview.darkSurface' : 'informationHighlight.preview.lightSurface') }}</button>
        </span>
        <span class="highlight-preview-compare" role="group" :aria-label="t('informationHighlight.preview.label')">
          <button
            v-for="item in views"
            :key="String(item.value)"
            type="button"
            :aria-pressed="original === item.value"
            :class="{selected: original === item.value}"
            :onClick="item.choose"
            :data-information-highlight-preview-view="item.value ? 'original' : 'highlighted'"
          >{{ t(item.value ? 'informationHighlight.preview.original' : 'informationHighlight.preview.highlighted') }}</button>
        </span>
      </span>
    </div>
    <div class="highlight-preview-page">
      <p v-for="(paragraph, index) in rendered.paragraphs" :key="index" class="highlight-preview-text"><template v-for="(piece, pieceIndex) in paragraph" :key="pieceIndex"><mark v-if="piece.level !== undefined && !original" :data-information-highlight-preview-level="piece.level" :style="{'--highlight-preview-opacity': informationHighlightOpacity(preferences.style, piece.level, preferences.intensity, darkSurface)}">{{ piece.text }}</mark><span v-else>{{ piece.text }}</span></template></p>
    </div>
    <div v-if="preferences.style === 'heatmap'" class="highlight-preview-legend" :class="{'is-hidden': original}" :aria-label="`${t('informationHighlight.preview.legend.low')} — ${t('informationHighlight.preview.legend.high')}`"><span>{{ t('informationHighlight.preview.legend.low') }}</span><span class="highlight-preview-ramp" aria-hidden="true"><i v-for="level in rampLevels" :key="level" :style="{backgroundColor: `rgb(${palette.rgb} / ${informationHighlightOpacity('heatmap', level, preferences.intensity, darkSurface)})`}" /></span><span>{{ t('informationHighlight.preview.legend.high') }}</span></div>
    <figcaption data-information-highlight-preview-summary>{{ original ? t('informationHighlight.preview.localNote') : t('informationHighlight.preview.summary', {count: rendered.highlightedCount}) }}</figcaption>
  </figure>
</template>
<script setup lang="ts">
import {computed, ref} from 'vue'
import type {InformationHighlightPreferences} from '@/src/core/config/informationHighlight'
import {INFORMATION_HIGHLIGHT_PALETTES, informationHighlightOpacity, presentInformationHeatmap, scoreInformationDocument, selectInformationSpans} from '@/src/features/information-highlight/domain/public'
import {useUiI18n} from '@/src/ui/i18n'
const props = defineProps<{preferences: InformationHighlightPreferences; compact?: boolean}>()
const {t} = useUiI18n()
const palette = computed(() => INFORMATION_HIGHLIGHT_PALETTES[props.preferences.color])
const rampLevels = [0, 2, 3, 5, 7]
// 仅用于当前预览区的本地查看切换，不写入配置。
const original = ref(false)
const darkSurface = ref(false)
const views = [false, true].map(value => ({value, choose: () => {original.value = value}}))
const surfaces = [false, true].map(value => ({value, choose: () => {darkSurface.value = value}}))
const rawParagraphs = computed(() => t('informationHighlight.preview.story').split('\n\n'))
const scoredDocument = computed(() => scoreInformationDocument(rawParagraphs.value))
const rendered = computed(() => {
  const {results, referenceCeiling} = scoredDocument.value
  let highlightedCount = 0
  const paragraphs = rawParagraphs.value.map((text, index) => {
    const scored = results[index]?.spans ?? []
    const spans = props.preferences.style === 'heatmap'
      ? presentInformationHeatmap(text, scored, props.preferences.density, {referenceCeiling})
      : selectInformationSpans(text, scored, props.preferences.density).map(span => ({...span, level: 7}))
    highlightedCount += spans.length
    const pieces: {text: string; level?: number}[] = []
    let cursor = 0
    for (const span of spans) {
      if (span.start > cursor) pieces.push({text: text.slice(cursor, span.start)})
      pieces.push({text: text.slice(span.start, span.end), level: span.level}); cursor = span.end
    }
    if (cursor < text.length) pieces.push({text: text.slice(cursor)})
    return pieces
  })
  return {paragraphs, highlightedCount}
})
</script>
<style scoped>
.information-highlight-preview { margin: 0; overflow: hidden; border: 1px solid var(--line, #dce3eb); border-radius: 16px; color: var(--ink, #25354b); background: var(--surface, #fff); box-shadow: 0 4px 18px rgb(29 43 65 / .035); }
.highlight-preview-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; padding: 14px 20px; border-bottom: 1px solid var(--line, #dce3eb); color: var(--muted, #637184); background: var(--surface-soft, #f6f8fb); font-size: 11px; }
.highlight-preview-controls { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.highlight-preview-compare { display: inline-flex; padding: 2px; border: 1px solid var(--line, #dce3eb); border-radius: 8px; background: var(--surface, #fff); }
.highlight-preview-compare button { min-width: 44px; padding: 3px 9px; border: 0; border-radius: 6px; color: var(--muted, #637184); background: transparent; font: inherit; font-size: 11px; cursor: pointer; }
.highlight-preview-compare button.selected { color: var(--brand-strong, #2464b8); background: var(--brand-soft, #edf5ff); font-weight: 600; }
.highlight-preview-compare button:focus-visible { outline: 2px solid var(--brand, #3680dd); outline-offset: 1px; }
.highlight-preview-legend.is-hidden { visibility: hidden; }
.highlight-preview-page { padding: 20px 22px 16px; transition: background-color .15s ease, color .15s ease; }
.highlight-preview-text { margin: 0; font-size: 15px; line-height: 2.05; overflow-wrap: anywhere; }
.highlight-preview-text + .highlight-preview-text { margin-top: 18px; }
mark { padding: 0; border-radius: 3px; color: inherit; background: rgb(var(--highlight-preview-rgb) / var(--highlight-preview-opacity)); box-decoration-break: clone; -webkit-box-decoration-break: clone; }
.style-underline mark { background: transparent; text-decoration: underline; text-decoration-color: rgb(var(--highlight-preview-rgb) / var(--highlight-preview-opacity)); text-decoration-thickness: 2px; text-underline-offset: 3px; }
.highlight-preview-legend { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 0 20px 12px; color: var(--muted, #637184); font-size: 11px; transition: background-color .15s ease, color .15s ease; }
.highlight-preview-ramp { display: flex; width: 94px; height: 9px; border-radius: 999px; overflow: hidden; }
.highlight-preview-ramp i { flex: 1; min-width: 0; }
.information-highlight-preview:not(.is-dark-surface) .highlight-preview-page { color: rgb(37 53 75); background: rgb(255 255 255); }
.information-highlight-preview:not(.is-dark-surface) .highlight-preview-legend { color: rgb(99 113 132); background: rgb(255 255 255); }
.is-dark-surface .highlight-preview-page { color: rgb(232 238 247); background: rgb(19 24 34); }
.is-dark-surface .highlight-preview-legend { color: rgb(163 176 196); background: rgb(19 24 34); }
figcaption { margin: 0; padding: 10px 20px 14px; border-top: 1px solid var(--line); color: var(--muted, #637184); font-size: 11px; line-height: 1.6; text-align: center; }
.is-compact .highlight-preview-heading { padding: 10px 12px; }.is-compact .highlight-preview-page { padding: 12px; }.is-compact .highlight-preview-text { font-size: 12px; }.is-compact figcaption { padding: 8px 12px 10px; }
@media (max-width: 480px) { .highlight-preview-heading { padding: 12px 14px; }.highlight-preview-page { padding: 16px 14px; }.highlight-preview-text { font-size: 14px; line-height: 2; }.highlight-preview-legend { padding-inline: 14px; }figcaption { padding-inline: 14px; } }
@media (prefers-reduced-motion: reduce) { .highlight-preview-page, .highlight-preview-legend { transition: none; } }
</style>
