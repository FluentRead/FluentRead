<!--
 * @file src/features/reading-assistant/ui/HarnessReadingHistory.vue
 * 文件职责：在学习中心集中展示本机保存的 30 天阅读记录，支持客户端防抖搜索、按学习意图筛选与对齐排版的多轮问答详情回看。
 * 主要内容：使用共享 LearningToolbar、LearningEmptyState 与 IconActionButton 统一工具栏和空态；以 shallowRef 持有摘要列表与当前详情并预建小写检索索引，移除内层 420px 嵌套滚动容器；用语义色意图徽章、悬浮操作按钮与信息提示气泡替代冗余文本与未定义的 --accent 变量，保留异步代次隔离及清空确认的页面可见性归属校验。
 * 模块边界：仅通过 reading-assistant 内部客户端读写本机 30 天会话，不发起模型请求、不跨 feature 导入设置模块，也不拥有词书或全局配置状态。
 -->
<template>
  <section class="harness-history" :aria-label="lc['tabs.history']">
    <p v-if="historyError" class="harness-history-alert" role="alert">
      <span>{{ historyError }}</span>
      <button
        v-if="!historyLoading && !selectedHistory"
        type="button"
        class="harness-inline-action"
        @click="reloadHistory"
      >
        {{ lc['common.retry'] }}
      </button>
    </p>

    <template v-if="selectedHistory">
      <div class="harness-history-detail-bar">
        <button
          type="button"
          class="harness-back-button"
          data-history-action="back"
          @click="backToHistoryList"
        >
          <UiIcon name="arrow-left" :size="15" />
          <span>{{ lc['history.backToList'] }}</span>
        </button>
        <div class="harness-history-detail-actions">
          <IconActionButton
            icon="info"
            size="sm"
            :label="lc['history.continueTip']"
            :tooltip="lc['history.continueTip']"
            placement="bottom-end"
            data-history-action="continue-hint"
          />
          <IconActionButton
            icon="trash"
            variant="danger"
            size="sm"
            :label="lc['history.deleteTip']"
            :disabled="historyMutating"
            data-history-action="delete-selected"
            @click="removeHistory(selectedHistory.id)"
          />
        </div>
      </div>

      <article class="harness-history-detail">
        <header class="harness-history-source">
          <span class="harness-source-kicker">{{ lc['history.sourceLabel'] }}</span>
          <blockquote data-i18n-ignore>{{ selectedHistory.text }}</blockquote>
          <div class="harness-source-meta">
            <span class="harness-intent-pill" :class="`is-${intentTone(selectedHistory.intent)}`">
              {{ intentLabel(selectedHistory.intent) }}
            </span>
            <span>{{ formatDate(selectedHistory.updatedAt) }}</span>
            <span aria-hidden="true">·</span>
            <span>{{ formatTurnCount(selectedHistory.turns.length) }}</span>
          </div>
        </header>

        <div class="harness-history-turns">
          <section
            v-for="(turn, index) in selectedHistory.turns"
            :key="turn.id"
            class="harness-history-turn"
          >
            <header class="harness-turn-head">
              <h3 data-i18n-ignore>{{ turn.question || intentLabel(turn.intent) }}</h3>
              <div class="harness-turn-meta">
                <span class="harness-intent-pill" :class="`is-${intentTone(turn.intent)}`">
                  {{ intentLabel(turn.intent) }}
                </span>
                <span>{{ formatDate(turn.createdAt) }}</span>
                <span
                  v-if="turn.status !== 'completed'"
                  class="harness-status-pill"
                  :class="`is-${turn.status}`"
                >
                  {{ statusLabel(turn.status) }}
                </span>
              </div>
            </header>
            <ReadingAnswer v-if="turn.answer" data-i18n-ignore :text="turn.answer" :compact="false" />
            <p v-else class="harness-history-empty-answer">
              {{ turn.status === 'streaming' ? translateLegacy('回答仍在生成中，稍后重新打开这条记录查看。') : translateLegacy('这次提问没有保存回答。') }}
            </p>
            <span class="harness-visually-hidden">{{ t('reading.turnEnd', {number: index + 1}) }}</span>
          </section>
        </div>
      </article>
    </template>

    <template v-else>
      <LearningToolbar :label="lc['tabs.history']">
        <template #search>
          <label class="harness-search-field">
            <UiIcon name="search" :size="15" />
            <input
              v-model="searchInput"
              type="search"
              :aria-label="lc['history.searchPlaceholder']"
              :placeholder="lc['history.searchPlaceholder']"
            />
          </label>
        </template>
        <template #filters>
          <div class="harness-intent-chips" role="group" :aria-label="lc['tabs.history']">
            <button
              v-for="chip in intentChips"
              :key="chip.value"
              type="button"
              class="harness-chip"
              :class="{active: intentFilter === chip.value}"
              :data-history-intent="chip.value"
              :aria-pressed="intentFilter === chip.value"
              @click="intentFilter = chip.value"
            >
              {{ chip.label }}
            </button>
          </div>
        </template>
        <template #actions>
          <span v-if="historySessions.length" class="harness-count-pill">
            {{ formatRecordCount(filtersActive ? filteredSessions.length : historySessions.length) }}
          </span>
          <IconActionButton
            icon="refresh"
            :label="lc['common.refresh']"
            :loading="historyLoading"
            :disabled="historyMutating"
            data-history-action="refresh"
            @click="reloadHistory"
          />
          <IconActionButton
            v-if="historySessions.length"
            icon="trash"
            variant="danger"
            :label="lc['history.clearAll']"
            :disabled="historyMutating || confirmingClear"
            data-history-action="clear"
            @click="clearHistory"
          />
        </template>
      </LearningToolbar>

      <p v-if="historyLoading && !historySessions.length" class="harness-history-status" role="status">
        {{ t('common.loading') }}
      </p>

      <LearningEmptyState
        v-else-if="!historySessions.length && !historyError"
        class="harness-history-empty"
        icon="history"
        :title="lc['history.emptyTitle']"
        :description="lc['history.emptyHint']"
      />

      <LearningEmptyState
        v-else-if="historySessions.length && !filteredSessions.length"
        class="harness-history-empty"
        icon="search"
        compact
        :title="lc['history.noMatchesTitle']"
        :description="lc['history.noMatchesHint']"
      >
        <button
          type="button"
          class="harness-secondary-button"
          data-history-action="reset-filters"
          @click="resetFilters"
        >
          {{ lc['common.resetFilters'] }}
        </button>
      </LearningEmptyState>

      <div v-if="visibleSessions.length" class="harness-history-list" :aria-label="lc['tabs.history']">
        <article v-for="item in visibleSessions" :key="item.id" class="harness-history-row">
          <button
            type="button"
            class="harness-history-open"
            :disabled="historyMutating"
            @click="openHistory(item.id)"
          >
            <span class="harness-row-text" data-i18n-ignore>{{ item.text }}</span>
            <span class="harness-row-meta">
              <span class="harness-intent-pill" :class="`is-${intentTone(item.intent)}`">
                {{ intentLabel(item.intent) }}
              </span>
              <span>{{ formatTurnCount(item.turnCount) }}</span>
              <span aria-hidden="true">·</span>
              <span>{{ formatDate(item.updatedAt) }}</span>
            </span>
          </button>
          <div class="harness-row-actions">
            <IconActionButton
              icon="trash"
              variant="danger"
              size="sm"
              :label="lc['history.deleteTip']"
              :disabled="historyMutating"
              data-history-action="delete"
              @click="removeHistory(item.id)"
            />
          </div>
        </article>
      </div>

      <p v-if="historyDetailLoading" class="harness-history-status" role="status">
        {{ t('common.loading') }}
      </p>

      <div v-if="hiddenSessionCount > 0 || (historyHasMore && historySessions.length)" class="harness-history-footer">
        <button
          v-if="hiddenSessionCount > 0"
          type="button"
          class="harness-secondary-button"
          data-history-action="show-more-window"
          @click="visibleLimit += HISTORY_WINDOW_STEP"
        >
          {{ lc['common.loadMore'] }} ({{ visibleSessions.length }} / {{ filteredSessions.length }})
        </button>
        <button
          v-else
          type="button"
          class="harness-secondary-button"
          data-history-action="load-more"
          :disabled="historyLoading || historyMutating"
          @click="loadMoreHistory"
        >
          {{ historyLoading ? t('common.loading') : lc['common.loadMore'] }}
        </button>
      </div>
    </template>

    <el-dialog
      :key="clearRevision"
      :model-value="confirmingClear"
      :onUpdate:modelValue="clearActions.open"
      :title="t('common.confirm')"
      width="min(460px, calc(100vw - 32px))"
      destroy-on-close
    >
      <p>{{ lc['history.clearConfirm'] }}</p>
      <template #footer>
        <el-button :onClick="clearActions.cancel">{{ t('common.cancel') }}</el-button>
        <el-button type="danger" :onClick="clearActions.confirm">{{ t('common.confirm') }}</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch} from 'vue'
import {useUiI18n} from '@/src/ui/i18n'
import {useRenderDateFormatter} from '@/src/ui/dateFormat'
import {getLearningCenterMessage, getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import IconActionButton from '@/src/ui/components/IconActionButton.vue'
import LearningToolbar from '@/src/ui/components/LearningToolbar.vue'
import LearningEmptyState from '@/src/ui/components/LearningEmptyState.vue'
import ReadingAnswer from './ReadingAnswer.vue'
import {clearHarnessSessions, deleteHarnessSession, getHarnessSession, listHarnessSessions} from '../client'
import type {HarnessSession, HarnessSessionSummary} from '@/src/services/harness/sessionTypes'

type HistoryIntentFilter = 'all' | 'meaning' | 'grammar' | 'usage' | 'practice'

const props = defineProps<{isVisible?: () => boolean}>()
const {language, t, translateLegacy} = useUiI18n()
const lc = computed(() => getLearningCenterMessages(language.value))

const historySessions = shallowRef<HarnessSessionSummary[]>([])
const selectedHistory = shallowRef<HarnessSession | null>(null)
const historyOffset = ref(0)
const historyHasMore = ref(false)
const historyLoading = ref(false)
const historyDetailLoading = ref(false)
const historyMutating = ref(false)
const confirmingClear = ref(false)
const historyError = ref('')
const clearRevision = ref(0)

const searchInput = ref('')
const debouncedQuery = ref('')
const intentFilter = ref<HistoryIntentFilter>('all')
let searchTimer: ReturnType<typeof setTimeout> | null = null

let historyGeneration = 0
let detailGeneration = 0
let active = true

function clearSearchTimer(): void {
  if (searchTimer === null) return
  clearTimeout(searchTimer)
  searchTimer = null
}

watch(searchInput, value => {
  clearSearchTimer()
  const trimmed = value.trim()
  if (!trimmed) {
    debouncedQuery.value = ''
    return
  }
  searchTimer = setTimeout(() => {
    searchTimer = null
    debouncedQuery.value = trimmed.toLocaleLowerCase()
  }, 130)
}, {flush: 'sync'})

const intentChips = computed<Array<{value: HistoryIntentFilter; label: string}>>(() => [
  {value: 'all', label: lc.value['history.intentAll']},
  {value: 'meaning', label: lc.value['history.intentMeaning']},
  {value: 'grammar', label: lc.value['history.intentGrammar']},
  {value: 'usage', label: lc.value['history.intentUsage']},
  {value: 'practice', label: lc.value['history.intentPractice']},
])

const indexedSessions = computed(() => historySessions.value.map(item => ({
  item,
  lowerText: item.text.toLocaleLowerCase(),
})))

const filtersActive = computed(() => intentFilter.value !== 'all' || debouncedQuery.value.length > 0)

const filteredSessions = computed(() => {
  const term = debouncedQuery.value
  const intent = intentFilter.value
  if (intent === 'all' && !term) return historySessions.value
  const matched: HarnessSessionSummary[] = []
  for (const entry of indexedSessions.value) {
    if (intent !== 'all' && entry.item.intent !== intent) continue
    if (term && !entry.lowerText.includes(term)) continue
    matched.push(entry.item)
  }
  return matched
})

const HISTORY_WINDOW_STEP = 30
const visibleLimit = ref(HISTORY_WINDOW_STEP)
const visibleSessions = computed(() => filteredSessions.value.slice(0, visibleLimit.value))
const hiddenSessionCount = computed(() => Math.max(0, filteredSessions.value.length - visibleSessions.value.length))

watch([debouncedQuery, intentFilter], () => {
  visibleLimit.value = HISTORY_WINDOW_STEP
})

function resetFilters(): void {
  clearSearchTimer()
  searchInput.value = ''
  debouncedQuery.value = ''
  intentFilter.value = 'all'
  visibleLimit.value = HISTORY_WINDOW_STEP
}

function intentLabel(value: string): string {
  const map: Record<string, string> = {
    meaning: lc.value['history.intentMeaning'],
    grammar: lc.value['history.intentGrammar'],
    usage: lc.value['history.intentUsage'],
    practice: lc.value['history.intentPractice'],
  }
  return map[value] || lc.value['history.intentDefault']
}

function intentTone(value: string): string {
  if (value === 'meaning' || value === 'grammar' || value === 'usage' || value === 'practice') return value
  return 'default'
}

function statusLabel(value: string): string {
  const map: Record<string, string> = {
    streaming: translateLegacy('生成中'),
    completed: translateLegacy('已完成'),
    stopped: translateLegacy('已停止'),
    error: translateLegacy('未完成'),
  }
  return map[value] || translateLegacy('未完成')
}

function formatTurnCount(count: number): string {
  return getLearningCenterMessage(language.value, 'history.turnCount', {count})
}

function formatRecordCount(count: number): string {
  return getLearningCenterMessage(language.value, 'history.count', {count})
}

const formatDate = useRenderDateFormatter({month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit'})

function invalidateClearConfirmation(): void {
  clearRevision.value += 1
  confirmingClear.value = false
}

watch(() => props.isVisible?.() ?? true, visible => {
  if (!visible) invalidateClearConfirmation()
}, {flush: 'sync'})
onDeactivated(() => {
  clearSearchTimer()
  invalidateClearConfirmation()
})

function backToHistoryList(): void {
  detailGeneration += 1
  selectedHistory.value = null
  historyDetailLoading.value = false
}

async function reloadHistory(): Promise<void> {
  historyGeneration += 1
  historyLoading.value = false
  historySessions.value = []
  historyOffset.value = 0
  historyHasMore.value = false
  backToHistoryList()
  await loadMoreHistory()
}

async function loadMoreHistory(): Promise<void> {
  if (historyLoading.value || historyMutating.value) return
  const generation = historyGeneration
  historyLoading.value = true
  historyError.value = ''
  try {
    const result = await listHarnessSessions(historyOffset.value)
    if (generation !== historyGeneration) return
    const existingIds = new Set(historySessions.value.map(item => item.id))
    historySessions.value = [...historySessions.value, ...result.sessions.filter(item => !existingIds.has(item.id))]
    historyOffset.value += result.sessions.length
    historyHasMore.value = result.hasMore
  } catch {
    if (generation === historyGeneration) historyError.value = translateLegacy('读取记录失败，请重试。')
  } finally {
    if (generation === historyGeneration) historyLoading.value = false
  }
}

async function openHistory(id: string): Promise<void> {
  const generation = ++detailGeneration
  historyDetailLoading.value = true
  historyError.value = ''
  try {
    const record = await getHarnessSession(id)
    if (generation !== detailGeneration) return
    if (record) {
      selectedHistory.value = record
    } else {
      historySessions.value = historySessions.value.filter(item => item.id !== id)
      historyOffset.value = historySessions.value.length
      historyError.value = translateLegacy('这条记录已过期或已被删除。')
    }
  } catch {
    if (generation === detailGeneration) historyError.value = translateLegacy('读取记录详情失败，请重试。')
  } finally {
    if (generation === detailGeneration) historyDetailLoading.value = false
  }
}

async function removeHistory(id: string): Promise<void> {
  if (historyMutating.value) return
  historyMutating.value = true
  historyError.value = ''
  historyGeneration += 1
  historyLoading.value = false
  detailGeneration += 1
  historyDetailLoading.value = false
  try {
    await deleteHarnessSession(id)
    historySessions.value = historySessions.value.filter(item => item.id !== id)
    historyOffset.value = historySessions.value.length
    if (selectedHistory.value?.id === id) backToHistoryList()
  } catch {
    historyError.value = translateLegacy('删除记录失败，请重试。')
  } finally {
    historyMutating.value = false
  }
}

function clearHistory(): void {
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

async function commitClear(): Promise<void> {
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
    if (active) historyError.value = translateLegacy('清空记录失败，请重试。')
  } finally {
    if (active) historyMutating.value = false
  }
}

onMounted(() => {void reloadHistory()})
onBeforeUnmount(() => {
  active = false
  clearSearchTimer()
  invalidateClearConfirmation()
  historyGeneration += 1
  detailGeneration += 1
})
</script>

<style scoped>
.harness-history {
  display: grid;
  gap: var(--fr-space-3, 12px);
  width: 100%;
  min-width: 0;
  color: var(--ink);
}

.harness-history button {
  font: inherit;
  cursor: pointer;
}

.harness-history button:disabled {
  cursor: not-allowed;
  opacity: .55;
}

.harness-history button:focus-visible,
.harness-history input:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.harness-search-field {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2, 8px);
  width: 100%;
  min-width: 0;
  height: 36px;
  box-sizing: border-box;
  padding: 0 11px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--muted);
}

.harness-search-field:focus-within {
  border-color: var(--brand);
  box-shadow: var(--fr-focus-ring);
}

.harness-search-field input {
  width: 100%;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
}

.harness-search-field input:focus-visible {
  outline: 0;
}

.harness-intent-chips {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.harness-chip {
  min-height: 30px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  white-space: nowrap;
  transition:
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.harness-chip:hover {
  color: var(--ink);
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.harness-chip.active {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
  border-color: var(--fr-color-brand-border, transparent);
  font-weight: 600;
}

.harness-count-pill {
  flex: none;
  padding: 3px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  white-space: nowrap;
}

.harness-history-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3, 12px);
  margin: 0;
  padding: 10px 14px;
  border: 1px solid color-mix(in srgb, var(--fr-danger) 30%, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.6;
}

.harness-inline-action {
  flex: none;
  padding: 4px 10px;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
}

.harness-history-status {
  margin: 0;
  padding: var(--fr-space-4, 16px) 0;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  text-align: center;
}

.harness-history-list {
  display: grid;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface);
  overflow: hidden;
}

.harness-history-row {
  display: flex;
  align-items: center;
  gap: var(--fr-space-3, 12px);
  padding: 2px 10px 2px 14px;
  border-bottom: 1px solid var(--fr-border-subtle, var(--line));
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.harness-history-row:last-child {
  border-bottom: 0;
}

.harness-history-row:hover {
  background: var(--surface-soft);
}

.harness-history-open {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
  padding: 12px 2px;
  border: 0;
  background: transparent;
  color: var(--ink);
  text-align: left;
}

.harness-history-open:hover .harness-row-text {
  color: var(--brand-strong);
}

.harness-row-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: var(--fr-text-base, 13px);
  font-weight: 500;
  line-height: 1.55;
  overflow-wrap: anywhere;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.harness-row-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
}

.harness-row-actions {
  display: flex;
  align-items: center;
  flex: none;
  opacity: .55;
  transition: opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.harness-history-row:hover .harness-row-actions,
.harness-history-row:focus-within .harness-row-actions {
  opacity: 1;
}

.harness-intent-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: 1.6;
}

.harness-intent-pill.is-meaning {
  color: var(--fr-info);
  background: var(--fr-info-soft);
}

.harness-intent-pill.is-grammar {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.harness-intent-pill.is-usage {
  color: var(--fr-success);
  background: var(--fr-success-soft);
}

.harness-intent-pill.is-practice {
  color: var(--fr-warning);
  background: var(--fr-warning-soft);
}

.harness-intent-pill.is-default {
  color: var(--fr-neutral-badge-ink, var(--muted));
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
}

.harness-status-pill {
  padding: 1px 7px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
}

.harness-status-pill.is-error {
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.harness-history-footer {
  display: flex;
  justify-content: center;
  padding-top: var(--fr-space-1, 4px);
}

.harness-secondary-button {
  min-height: 32px;
  padding: 0 14px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
}

.harness-secondary-button:hover:not(:disabled) {
  color: var(--brand-strong);
  border-color: var(--fr-color-brand-border, var(--line));
  background: var(--brand-soft);
}

.harness-history-detail-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3, 12px);
}

.harness-back-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 10px 0 6px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
}

.harness-back-button:hover {
  color: var(--brand-strong);
  border-color: var(--fr-color-brand-border, var(--line));
  background: var(--brand-soft);
}

.harness-history-detail-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.harness-history-detail {
  display: grid;
  gap: var(--fr-space-4, 16px);
  width: 100%;
  min-width: 0;
  overflow-wrap: anywhere;
}

.harness-history-source {
  padding: var(--fr-space-4, 16px);
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-inline-start: 3px solid var(--brand);
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface);
}

.harness-source-kicker {
  display: block;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
}

.harness-history-source blockquote {
  margin: 8px 0 10px;
  color: var(--ink);
  font-size: var(--fr-text-md, 14px);
  line-height: 1.7;
  white-space: pre-wrap;
}

.harness-source-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}

.harness-history-turns {
  display: grid;
  gap: var(--fr-space-3, 12px);
}

.harness-history-turn {
  padding: var(--fr-space-4, 16px) var(--fr-space-5, 20px);
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface);
}

.harness-turn-head {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: var(--fr-space-3, 12px);
  padding-bottom: 10px;
  border-bottom: 1px solid var(--fr-border-subtle, var(--line));
}

.harness-turn-head h3 {
  margin: 0;
  color: var(--ink);
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  line-height: 1.5;
  white-space: pre-wrap;
}

.harness-turn-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}

.harness-history-empty-answer {
  margin: 0;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.65;
}

.harness-visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

@media (max-width: 560px) {
  .harness-history-row {
    padding: 2px 8px 2px 12px;
  }

  .harness-row-actions {
    opacity: 1;
  }

  .harness-history-turn {
    padding: var(--fr-space-3, 12px) var(--fr-space-4, 16px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .harness-chip,
  .harness-history-row,
  .harness-row-text,
  .harness-row-actions {
    transition: none;
  }
}
</style>
