<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  kind: 'learning-loop' | 'backup-sync-compare' | 'platform-matrix'
  en: boolean
}>()

const t = (zh: string, english: string) => (props.en ? english : zh)

const learningSteps = computed(() => [
  {
    num: '1',
    title: t('划词收藏', 'Save'),
    desc: t('网页、PDF 或视频中随手收藏词句。', 'Save words or sentences while reading.'),
  },
  {
    num: '2',
    title: t('语境理解', 'Understand'),
    desc: t('听原句发音，按需看用法或亲自造句。', 'Listen in context, check usage, or practice.'),
  },
  {
    num: '3',
    title: t('间隔复习', 'Review'),
    desc: t('先回忆再看答案，按「记得/忘了」排期。', 'Recall first and grade to schedule reviews.'),
  },
  {
    num: '4',
    title: t('再次遇见', 'Re-encounter'),
    desc: t('读新文章时自动柔和标出已收藏表达。', 'Spot saved phrases softly on new webpages.'),
  },
])

const backupRows = computed(() => [
  {
    method: t('本地完整备份 (JSON)', 'Local full backup'),
    basic: true,
    keys: t('包含（未加密）', 'Yes (unencrypted)'),
    vocab: t('包含', 'Yes'),
    note: t('换电脑或重装前首选', 'Best before moving devices'),
  },
  {
    method: t('设置历史与 6 小时快照', 'History & 6h snapshots'),
    basic: true,
    keys: t('不含', 'No'),
    vocab: t('不含', 'No'),
    note: t('撤回误改（保留最近 10 份）', 'Quick undo (last 10)'),
  },
  {
    method: t('云备份 · 基础配置 (v2)', 'Cloud · Basic (v2)'),
    basic: true,
    keys: t('不含（默认）', 'No (default)'),
    vocab: t('可选', 'Opt-in'),
    note: t('多云端跨设备加密同步', 'Multi-provider encrypted cross-device sync'),
  },
  {
    method: t('云备份 · 含敏感配置 (v1)', 'Cloud · Sensitive (v1)'),
    basic: true,
    keys: t('包含（建议设自定义口令）', 'Yes (use custom passphrase)'),
    vocab: t('可选', 'Opt-in'),
    note: t('需手动确认风险后开启', 'Requires explicit opt-in'),
  },
])

const platformRows = computed(() => [
  { env: t('桌面扩展 (Chrome / Edge / Firefox)', 'Desktop (Chrome / Edge / Firefox)'), web: '✓', selection: '✓', media: '✓', docs: '✓', local: '✓' },
  { env: t('移动扩展 (Android Edge / Firefox)', 'Mobile (Android Edge / Firefox)'), web: '✓', selection: '✓', media: t('部分', 'Partial'), docs: '✓', local: t('部分', 'Partial') },
  { env: t('油猴脚本 (Via / Safari / 桌面)', 'Userscript (Via / Safari / Desktop)'), web: '✓', selection: '✓', media: '—', docs: '—', local: '—' },
  { env: t('Safari 原生扩展（开发预览）', 'Safari Native (Preview)'), web: '✓', selection: '✓', media: t('预览', 'Preview'), docs: '✓', local: t('部分', 'Partial') },
  { env: t('Thunderbird 邮件插件', 'Thunderbird Add-on'), web: t('邮件正文', 'Email'), selection: '—', media: '—', docs: '—', local: '—' },
  { env: t('Zotero 文献插件', 'Zotero Add-on'), web: '—', selection: t('PDF 划词', 'PDF select'), media: '—', docs: t('文字层 PDF', 'Text PDF'), local: '—' },
])
</script>

<template>
  <!-- 1. 学习中心极简四步闭环 -->
  <div v-if="kind === 'learning-loop'" class="fr-dg-flow">
    <template v-for="(s, idx) in learningSteps" :key="s.num">
      <div class="fr-dg-step">
        <div class="fr-dg-step-top">
          <span class="fr-dg-step-num">{{ s.num }}</span>
          <span>{{ s.title }}</span>
        </div>
        <p>{{ s.desc }}</p>
      </div>
      <div v-if="idx < learningSteps.length - 1" class="fr-dg-arrow" aria-hidden="true">→</div>
    </template>
  </div>

  <!-- 2. 备份与同步范围对照 -->
  <div v-else-if="kind === 'backup-sync-compare'" class="fr-dg-matrix-wrap">
    <table class="fr-dg-matrix">
      <thead>
        <tr>
          <th>{{ t('方式', 'Method') }}</th>
          <th>{{ t('普通设置', 'Settings') }}</th>
          <th>{{ t('API 密钥', 'API keys') }}</th>
          <th>{{ t('词书', 'Vocab') }}</th>
          <th>{{ t('适用场景', 'Best for') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in backupRows" :key="row.method">
          <td><strong>{{ row.method }}</strong></td>
          <td class="fr-dg-status-yes">✓</td>
          <td :class="row.keys.includes('不含') || row.keys.startsWith('No') ? 'fr-dg-status-no' : 'fr-dg-status-part'">{{ row.keys }}</td>
          <td :class="row.vocab.includes('不含') || row.vocab === 'No' ? 'fr-dg-status-no' : 'fr-dg-status-yes'">{{ row.vocab }}</td>
          <td>{{ row.note }}</td>
        </tr>
      </tbody>
    </table>
  </div>

  <!-- 3. 跨平台能力对照 -->
  <div v-else class="fr-dg-matrix-wrap">
    <table class="fr-dg-matrix">
      <thead>
        <tr>
          <th>{{ t('平台 / 版本', 'Platform') }}</th>
          <th>{{ t('网页', 'Web') }}</th>
          <th>{{ t('划词', 'Select') }}</th>
          <th>{{ t('图 / 视频', 'Media') }}</th>
          <th>{{ t('文档', 'Docs') }}</th>
          <th>{{ t('本地模型', 'Local') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in platformRows" :key="row.env">
          <td><strong>{{ row.env }}</strong></td>
          <td :class="row.web === '✓' ? 'fr-dg-status-yes' : row.web === '—' ? 'fr-dg-status-no' : 'fr-dg-status-part'">{{ row.web }}</td>
          <td :class="row.selection === '✓' ? 'fr-dg-status-yes' : row.selection === '—' ? 'fr-dg-status-no' : 'fr-dg-status-part'">{{ row.selection }}</td>
          <td :class="row.media === '✓' ? 'fr-dg-status-yes' : row.media === '—' ? 'fr-dg-status-no' : 'fr-dg-status-part'">{{ row.media }}</td>
          <td :class="row.docs === '✓' ? 'fr-dg-status-yes' : row.docs === '—' ? 'fr-dg-status-no' : 'fr-dg-status-part'">{{ row.docs }}</td>
          <td :class="row.local === '✓' ? 'fr-dg-status-yes' : row.local === '—' ? 'fr-dg-status-no' : 'fr-dg-status-part'">{{ row.local }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
