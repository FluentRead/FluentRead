<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{
  kind: 'image-pipeline' | 'document-workflow' | 'video-matrix'
  en: boolean
}>()

const t = (zh: string, english: string) => (props.en ? english : zh)
const pdfView = ref<'original' | 'reflow'>('original')

const imageSteps = computed(() => [
  {
    num: '1',
    title: t('本机 OCR 识字', 'Local OCR'),
    desc: t('在浏览器本地识别文字，原图不上传。', 'Recognizes text locally; pixels stay on device.'),
  },
  {
    num: '2',
    title: t('仅发送文字翻译', 'Translate text'),
    desc: t('只把识别到的文字发给所选翻译服务。', 'Sends only extracted text to your provider.'),
  },
  {
    num: '3',
    title: t('本机擦字回填', 'Inpaint & render'),
    desc: t('在本地修补底色并把译文排回原位置。', 'Inpaints background and fits translations back.'),
  },
  {
    num: '4',
    title: t('原图 / 文字面板', 'Toggle & copy'),
    desc: t('随时切回原图对照，或在文字面板复制。', 'Switch back to original or copy in the text panel.'),
  },
])

const videoPlatforms = computed(() => [
  { name: 'YouTube', native: true, aiAsr: false, study: true, exportable: true },
  { name: t('哔哩哔哩 (普通/分P/番剧)', 'Bilibili (Standard/Multi-P/PGC)'), native: true, aiAsr: true, study: true, exportable: true },
  { name: 'Netflix / Prime Video / Disney+', native: true, aiAsr: false, study: false, exportable: false },
  { name: 'TED / Vimeo', native: true, aiAsr: false, study: true, exportable: true },
  { name: 'X (Twitter)', native: true, aiAsr: true, study: false, exportable: true },
  { name: 'Udemy / edX / Coursera', native: true, aiAsr: false, study: true, exportable: true },
  { name: 'Google Meet / Teams / Zoom', native: true, aiAsr: false, study: false, exportable: false },
  { name: t('普通网页 HTML / 本地音视频', 'HTML media & local files'), native: true, aiAsr: true, study: true, exportable: true },
])
</script>

<template>
  <!-- 1. 图片与漫画本地管线（极简单行四步） -->
  <div v-if="kind === 'image-pipeline'" class="fr-dg-flow">
    <template v-for="(s, idx) in imageSteps" :key="s.num">
      <div class="fr-dg-step">
        <div class="fr-dg-step-top">
          <span class="fr-dg-step-num">{{ s.num }}</span>
          <span>{{ s.title }}</span>
        </div>
        <p>{{ s.desc }}</p>
      </div>
      <div v-if="idx < imageSteps.length - 1" class="fr-dg-arrow" aria-hidden="true">→</div>
    </template>
  </div>

  <!-- 2. PDF 双视图极简交互对比 -->
  <div v-else-if="kind === 'document-workflow'" class="dw-clean">
    <div class="fr-dg-tabs" role="group" :aria-label="t('切换 PDF 阅读模式', 'Switch PDF reading mode')">
      <button type="button" class="fr-dg-tab" :aria-pressed="pdfView === 'original'" @click="pdfView = 'original'">
        {{ t('原版排版（左右对照）', 'Original layout (Side by side)') }}
      </button>
      <button type="button" class="fr-dg-tab" :aria-pressed="pdfView === 'reflow'" @click="pdfView = 'reflow'">
        {{ t('重排阅读（流式单栏）', 'Reflow reading (Single column)') }}
      </button>
    </div>

    <div v-if="pdfView === 'original'" class="fr-dg-grid-2">
      <div class="dw-page">
        <small>{{ t('原页版式', 'Original page') }}</small>
        <strong>2.1 Architecture</strong>
        <p>Formula: E = mc² · Table 1 stays intact.</p>
      </div>
      <div class="dw-page dw-page-tr">
        <small>{{ t('同步译文页', 'Translated mirror') }}</small>
        <strong>2.1 架构设计</strong>
        <p>{{ t('公式 E = mc² 与图表保持原位，长段悬停即可展开。', 'Equations and figures stay aligned; hover long passages to expand.') }}</p>
      </div>
    </div>

    <div v-else class="dw-page">
      <small>{{ t('流式单栏 · 可调字号、行距与纸张/深色配色', 'Single column · custom font size, spacing & themes') }}</small>
      <p class="dw-orig">2.1 Architecture — The modular pipeline keeps layout and text synchronized.</p>
      <p class="dw-tr">{{ t('2.1 架构设计 — 原文与译文在同一栏内逐段对齐，适合窄屏与长时间阅读。', 'Original and translation flow paragraph by paragraph for effortless reading.') }}</p>
    </div>
  </div>

  <!-- 3. 视频与会议平台能力表（干净直给） -->
  <div v-else class="fr-dg-matrix-wrap">
    <table class="fr-dg-matrix">
      <thead>
        <tr>
          <th>{{ t('平台 / 媒体', 'Platform / Media') }}</th>
          <th>{{ t('原生字幕', 'Native') }}</th>
          <th>{{ t('本地转写', 'Local ASR') }}</th>
          <th>{{ t('逐句精听', 'Study') }}</th>
          <th>{{ t('导出字幕', 'Export') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in videoPlatforms" :key="row.name">
          <td><strong>{{ row.name }}</strong></td>
          <td :class="row.native ? 'fr-dg-status-yes' : 'fr-dg-status-no'">{{ row.native ? '✓' : '—' }}</td>
          <td :class="row.aiAsr ? 'fr-dg-status-yes' : 'fr-dg-status-no'">{{ row.aiAsr ? '✓' : '—' }}</td>
          <td :class="row.study ? 'fr-dg-status-yes' : 'fr-dg-status-no'">{{ row.study ? '✓' : '—' }}</td>
          <td :class="row.exportable ? 'fr-dg-status-yes' : 'fr-dg-status-no'">{{ row.exportable ? 'SRT / VTT / MD' : '—' }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.dw-page {
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.dw-page-tr {
  background: var(--fr-docs-brand-soft, #fff0f5);
}
.dw-page small {
  display: block;
  font-size: 11px;
  color: var(--fr-docs-muted, #5d6678);
  margin-bottom: 5px;
}
.dw-page strong {
  display: block;
  font-size: 13px;
  margin-bottom: 4px;
}
.dw-page p {
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}
.dw-orig {
  color: var(--fr-docs-ink, #172033) !important;
}
.dw-tr {
  margin-top: 6px !important;
  padding-left: 9px;
  border-left: 2px solid var(--vp-c-brand-1, #d4235a);
  color: var(--vp-c-brand-1, #d4235a) !important;
}
</style>
