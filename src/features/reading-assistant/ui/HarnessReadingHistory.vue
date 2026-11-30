<!--
 * @file src/features/reading-assistant/ui/HarnessReadingHistory.vue
 * 文件职责：在学习中心集中展示本机保存的 30 天阅读记录，并按原文查看完整问答。
 * 主要内容：提供分页记录列表、独立 Markdown 详情、刷新、删除和清空操作，以异步代次避免迟到读取覆盖当前界面；清空确认只在发起页面仍挂载时继续；日期格式器在本组件每轮同步模板渲染内复用，下轮重新读取系统默认语言与时区。
 * 模块边界：只调用 reading-assistant 的记录客户端，不发起模型请求、不访问数据库实现，也不拥有设置或收藏功能。
 -->
<template>
  <section class="harness-history" aria-label="阅读记录">
    <div class="harness-history-heading">
      <div><h2>阅读记录</h2><p>查看本机保存的句子和回答，记录保留 30 天，查看时不会调用模型</p></div>
      <button type="button" class="harness-secondary-button" :disabled="historyLoading || historyMutating" @click="reloadHistory">
        刷新记录
      </button>
    </div>
    <div class="harness-history-body">
      <p v-if="historyError" class="harness-history-feedback" role="alert">{{ historyError }}<button v-if="!historyLoading && !selectedHistory" type="button" @click="reloadHistory">重试</button></p>
      <template v-if="selectedHistory">
        <div class="harness-history-toolbar">
          <button type="button" class="harness-secondary-button" @click="backToHistoryList">返回记录列表</button>
          <button type="button" class="harness-text-button" :disabled="historyMutating" @click="removeHistory(selectedHistory.id)">删除此条</button>
        </div>
        <article class="harness-history-detail">
          <header class="harness-history-source">
            <small>当时选中的原文</small>
            <blockquote data-i18n-ignore>{{ selectedHistory.text }}</blockquote>
            <p>{{ formatDate(selectedHistory.updatedAt) }} · {{ selectedHistory.turns.length }} 次问答</p>
          </header>
          <section v-for="(turn, index) in selectedHistory.turns" :key="turn.id" class="harness-history-turn">
            <header><h3 data-i18n-ignore>{{ turn.question || translateLegacy(actionLabelFor(turn.intent)) }}</h3><small>{{ actionLabelFor(turn.intent) }} · {{ formatDate(turn.createdAt) }}<template v-if="turn.status !== 'completed'"> · {{ statusLabel(turn.status) }}</template></small></header>
            <ReadingAnswer v-if="turn.answer" data-i18n-ignore :text="turn.answer" :compact="false" />
            <p v-else class="harness-history-empty-answer">{{ turn.status === 'streaming' ? '回答仍在生成中，稍后重新打开这条记录查看。' : '这次提问没有保存回答。' }}</p>
            <span class="harness-visually-hidden">{{ t("reading.turnEnd", {number: index + 1}) }}</span>
          </section>
        </article>
        <p class="harness-history-footnote">想继续提问？回到网页，在阅读卡的“阅读记录”中打开这条记录。</p>
      </template>
      <template v-else>
        <p v-if="historyLoading && !historySessions.length" class="harness-history-feedback" role="status">正在读取记录…</p>
        <div v-else-if="!historySessions.length && !historyError" class="harness-history-empty">
          <strong>还没有阅读记录</strong>
          <p>在网页中选中文字后点击“读懂”或“拆句”，回答会自动保存在这里，方便回看</p>
        </div>
        <div v-if="historySessions.length" class="harness-history-list" aria-label="阅读记录列表">
          <div v-for="item in historySessions" :key="item.id" class="harness-history-row">
            <button type="button" class="harness-history-open" :disabled="historyMutating" @click="openHistory(item.id)">
              <span data-i18n-ignore>{{ item.text }}</span><small>{{ actionLabelFor(item.intent) }} · {{ formatDate(item.updatedAt) }} · {{ item.turnCount }} 次问答</small>
            </button>
            <button type="button" class="harness-text-button" :disabled="historyMutating" aria-label="删除这条阅读记录" @click="removeHistory(item.id)">删除</button>
          </div>
        </div>
        <p v-if="historyDetailLoading" class="harness-history-feedback" role="status">正在打开记录…</p>
        <div v-if="historySessions.length" class="harness-history-toolbar">
          <button v-if="historyHasMore" type="button" class="harness-secondary-button" :disabled="historyLoading || historyMutating" @click="loadMoreHistory">{{ historyLoading ? '正在读取…' : '加载更多' }}</button>
          <span v-else class="harness-history-count">{{ historySessions.length }} 条记录</span>
          <button type="button" class="harness-text-button" :disabled="historyMutating || confirmingClear" @click="clearHistory">清空记录</button>
        </div>
      </template>
    </div>
    <el-dialog :key="clearRevision" :model-value="confirmingClear" :onUpdate:modelValue="clearActions.open" :title="t('common.confirm')" width="min(460px, calc(100vw - 32px))" destroy-on-close>
      <p>{{ translateLegacy('清空本机全部阅读记录？删除后无法恢复。') }}</p>
      <template #footer><el-button :onClick="clearActions.cancel">{{ t('common.cancel') }}</el-button><el-button type="danger" :onClick="clearActions.confirm">{{ t('common.confirm') }}</el-button></template>
    </el-dialog>
  </section>
</template>
<script setup lang="ts">
import {useUiI18n} from "@/src/ui/i18n"
import {useRenderDateFormatter} from '@/src/ui/dateFormat'
const {t, translateLegacy} = useUiI18n()
import {computed, onBeforeUnmount, onDeactivated, onMounted, ref, watch} from 'vue'
import ReadingAnswer from './ReadingAnswer.vue'
import {clearHarnessSessions, deleteHarnessSession, getHarnessSession, listHarnessSessions} from '../client'
import type {HarnessSession, HarnessSessionSummary} from '@/src/services/harness/sessionTypes'

const props = defineProps<{isVisible?: () => boolean}>()
const historySessions = ref<HarnessSessionSummary[]>([])
const historyOffset = ref(0)
const historyHasMore = ref(false)
const selectedHistory = ref<HarnessSession | null>(null)
const historyLoading = ref(false)
const historyDetailLoading = ref(false)
const historyMutating = ref(false)
const confirmingClear = ref(false)
const historyError = ref('')
let historyGeneration = 0
let detailGeneration = 0
let active = true
const clearRevision = ref(0)
function invalidateClearConfirmation() { clearRevision.value += 1; confirmingClear.value = false }
watch(() => props.isVisible?.() ?? true, visible => {if (!visible) invalidateClearConfirmation()}, {flush: 'sync'})
onDeactivated(invalidateClearConfirmation)
const actionLabelFor = (value: string) => ({meaning: '读懂', grammar: '拆句', usage: '用法', practice: '练习'}[value] || '学习')
const statusLabel = (value: string) => ({streaming: '生成中', completed: '已完成', stopped: '已停止', error: '未完成'}[value] || '未完成')
const formatDate = useRenderDateFormatter({month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit'})

function backToHistoryList() {
  detailGeneration += 1
  selectedHistory.value = null
  historyDetailLoading.value = false
}
async function reloadHistory() {
  historyGeneration += 1
  historyLoading.value = false
  historySessions.value = []
  historyOffset.value = 0
  historyHasMore.value = false
  backToHistoryList()
  await loadMoreHistory()
}
async function loadMoreHistory() {
  if (historyLoading.value || historyMutating.value) return
  const generation = historyGeneration
  historyLoading.value = true
  historyError.value = ''
  try {
    const result = await listHarnessSessions(historyOffset.value)
    if (generation !== historyGeneration) return
    const existingIds = new Set(historySessions.value.map((item) => item.id))
    historySessions.value = [...historySessions.value, ...result.sessions.filter((item) => !existingIds.has(item.id))]
    historyOffset.value += result.sessions.length
    historyHasMore.value = result.hasMore
  } catch {
    if (generation === historyGeneration) historyError.value = '读取记录失败，请重试。'
  } finally {
    if (generation === historyGeneration) historyLoading.value = false
  }
}
async function openHistory(id: string) {
  const generation = ++detailGeneration
  historyDetailLoading.value = true
  historyError.value = ''
  try {
    const record = await getHarnessSession(id)
    if (generation !== detailGeneration) return
    if (record) selectedHistory.value = record
    else {
      historySessions.value = historySessions.value.filter((item) => item.id !== id)
      historyOffset.value = historySessions.value.length
      historyError.value = '这条记录已过期或已被删除。'
    }
  } catch {
    if (generation === detailGeneration) historyError.value = '读取记录详情失败，请重试。'
  } finally {
    if (generation === detailGeneration) historyDetailLoading.value = false
  }
}
async function removeHistory(id: string) {
  if (historyMutating.value) return
  historyMutating.value = true
  historyError.value = ''
  historyGeneration += 1
  historyLoading.value = false
  detailGeneration += 1
  historyDetailLoading.value = false
  try {
    await deleteHarnessSession(id)
    historySessions.value = historySessions.value.filter((item) => item.id !== id)
    historyOffset.value = historySessions.value.length
    if (selectedHistory.value?.id === id) backToHistoryList()
  } catch {
    historyError.value = '删除记录失败，请重试。'
  } finally {
    historyMutating.value = false
  }
}
function clearHistory() {
  if (!active || historyMutating.value || confirmingClear.value || props.isVisible?.() === false) return
  clearRevision.value += 1
  confirmingClear.value = true
}
const clearActions = computed(() => {
  const revision = clearRevision.value
  const isCurrent = () => active && confirmingClear.value && revision === clearRevision.value && props.isVisible?.() !== false
  return {
    open: (value: boolean) => {if (!value && isCurrent()) invalidateClearConfirmation()},
    cancel: () => {if (isCurrent()) invalidateClearConfirmation()},
    confirm: () => {if (isCurrent()) void commitClear()},
  }
})
async function commitClear() {
  confirmingClear.value = false
  if (historyMutating.value) return
  historyMutating.value = true
  historyError.value = ''
  historyGeneration += 1
  historyLoading.value = false
  backToHistoryList()
  try {
    await clearHarnessSessions()
    if (!active) return
    historySessions.value = []
    historyOffset.value = 0
    historyHasMore.value = false
  } catch {
    if (active) historyError.value = '清空记录失败，请重试。'
  } finally {
    if (active) historyMutating.value = false
  }
}
onMounted(() => { void reloadHistory() })
onBeforeUnmount(() => {
  active = false
  invalidateClearConfirmation()
  historyGeneration += 1
  detailGeneration += 1
})
</script>
<style scoped>
.harness-history { width:100%; }
.harness-history-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:2px 0; }
.harness-history-heading h2 { margin:0 0 4px; font-size:15px; font-weight:600; line-height:1.45; color:var(--ink); }
.harness-history-heading p { margin:0; font-size:12px; line-height:1.65; color:var(--muted); }
.harness-history button { font:inherit; font-size:12px; cursor:pointer; }
.harness-history button:disabled { cursor:wait; opacity:.6; }
.harness-history button:focus-visible { outline:var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset:2px; }
.harness-secondary-button { flex-shrink:0; min-height:34px; border:1px solid var(--line); border-radius:var(--fr-radius-sm, 8px); padding:0 12px; background:var(--surface); color:var(--ink); font-weight:500; transition:border-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease), color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease), background-color var(--fr-duration-fast, 160ms) var(--fr-ease-out, ease); }
.harness-secondary-button:hover:not(:disabled) { border-color:var(--fr-color-line-strong, var(--line)); background:var(--surface-soft); color:var(--brand-strong); }
.harness-text-button { border:0; border-radius:var(--fr-radius-xs, 6px); padding:7px 8px; background:transparent; color:var(--muted); }
.harness-text-button:hover:not(:disabled) { color:var(--brand-strong); }
.harness-history-body { color:var(--ink); margin-top:14px; padding:16px 20px; border:1px solid var(--line); border-radius:var(--fr-card-radius, 12px); background:var(--surface); box-shadow:var(--fr-card-shadow); }
.harness-history-list { max-height:420px; overflow:auto; }
.harness-history-row { display:flex; align-items:center; gap:10px; border-bottom:1px solid var(--line); }
.harness-history-row:last-child { border-bottom:0; }
.harness-history-row > .harness-text-button { flex-shrink:0; }
.harness-history-open { display:flex; flex:1; min-width:0; flex-direction:column; gap:5px; padding:12px 4px; text-align:left; border:0; background:transparent; color:var(--ink); border-radius:var(--fr-radius-xs, 6px); }
.harness-history-open:hover { color:var(--brand-strong); }
.harness-history-open > span { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; font-size:13px; line-height:1.6; overflow-wrap:anywhere; }
.harness-history-open > small { color:var(--muted); font-size:11px; line-height:1.5; font-variant-numeric:tabular-nums; }
.harness-history-toolbar { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:12px; }
.harness-history-toolbar:first-child { margin:0 0 14px; }
.harness-history-count { color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums; }
.harness-history-detail { max-width:740px; margin-inline:auto; overflow-wrap:anywhere; }
.harness-history-source { padding:14px 16px; border-radius:var(--fr-radius-md, 10px); background:var(--surface-soft); }
.harness-history-source > small { color:var(--muted); font-size:11px; }
.harness-history-source blockquote { margin:7px 0; color:var(--ink); font-size:13px; line-height:1.7; white-space:pre-wrap; }
.harness-history-source p { margin:6px 0 0; color:var(--muted); font-size:11px; font-variant-numeric:tabular-nums; }
.harness-history-turn { padding:20px 2px; border-bottom:1px solid var(--line); }
.harness-history-turn:last-child { border-bottom:0; padding-bottom:4px; }
.harness-history-turn > header { margin-bottom:13px; }
.harness-history-turn h3 { margin:0 0 5px; color:var(--ink); font-size:14px; line-height:1.55; white-space:pre-wrap; }
.harness-history-turn > header > small { color:var(--muted); font-size:11px; font-variant-numeric:tabular-nums; }
.harness-history-feedback, .harness-history-empty-answer, .harness-history-footnote { margin:10px 0; color:var(--muted); font-size:12px; line-height:1.65; }
.harness-history-feedback button { margin-left:7px; padding:3px 8px; border:0; border-radius:var(--fr-radius-xs, 6px); background:var(--surface-soft); color:var(--brand-strong); }
.harness-history-footnote { margin:18px 0 0; }
.harness-history-empty { display:grid; min-height:188px; place-items:center; align-content:center; gap:8px; padding:24px 12px; text-align:center; }
.harness-history-empty strong { color:var(--ink); font-size:15px; font-weight:600; }
.harness-history-empty p { max-width:440px; margin:0; color:var(--muted); font-size:12px; line-height:1.65; }
.harness-visually-hidden { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
@media (max-width:480px) {
  .harness-history-heading { align-items:flex-start; }
  .harness-history-body { padding:12px; }
  .harness-history-row { gap:4px; }
  .harness-history-source { padding:11px; }
}
</style>
