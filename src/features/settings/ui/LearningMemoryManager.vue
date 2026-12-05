<!--
 * @file src/features/settings/ui/LearningMemoryManager.vue
 * 文件职责：在学习中心中展示和维护用户主动保存的本机学习笔记，提供分类筛选、防抖检索、模态编辑与 AI 参考状态快捷入口。
 * 主要内容：以统一 LearningToolbar 收纳搜索框、AI 参考状态胶囊、容量提示、新建主按钮及刷新/清空图标操作；采用 shallowRef、预构建小写索引与每次 30 条增量分页优化长列表渲染；卡片以单一正文节点配合 CSS 三行截断与展开/收起按钮消除双倍 DOM 文本重复，新增与编辑通过 el-dialog 模态完成并保留列表上下文；维持异步代次隔离与清空确认的可见性归属校验。
 * 模块边界：只通过 reading-assistant 无 UI 的公共客户端读写本机学习记忆，不加载阅读卡、不调用模型、不直接访问数据库，导航至 AI 设置通过事件交由父级处理。
 -->
<template>
  <section class="fr-learning-memory" :aria-label="lc['tabs.memory']">
    <LearningToolbar :label="lc['tabs.memory']">
      <template #search>
        <label class="fr-memory-search">
          <UiIcon name="search" :size="15" />
          <input
            v-model="searchInput"
            type="search"
            :aria-label="lc['memory.searchPlaceholder']"
            :placeholder="lc['memory.searchPlaceholder']"
          />
        </label>
      </template>
      <template #actions>
        <component
          :is="tooltipComponent"
          :content="enabled ? lc['memory.aiRefOnTip'] : lc['memory.aiRefOffTip']"
          :persistent="false"
          :show-after="250"
          :teleported="tooltipTeleported"
          placement="bottom"
          popper-class="fr-memory-pill-tooltip"
        >
          <span class="fr-memory-pill-host">
            <button
              ref="aiPillElement"
              type="button"
              class="fr-memory-ai-pill"
              :class="{enabled}"
              :title="useFloatingTooltip ? undefined : (enabled ? lc['memory.aiRefOnTip'] : lc['memory.aiRefOffTip'])"
              data-memory-action="ai-settings"
              @click="emit('navigate', 'settings-selection')"
            >
              <span class="fr-memory-ai-dot" aria-hidden="true" />
              <span>{{ enabled ? lc['memory.aiRefOn'] : lc['memory.aiRefOff'] }}</span>
            </button>
          </span>
        </component>

        <span
          v-if="memories.length"
          class="fr-memory-capacity"
          :class="{'is-full': memories.length >= 200}"
          :title="lc['memory.capacityTip']"
        >
          {{ formatCapacity(memories.length) }}
        </span>

        <IconActionButton
          icon="refresh"
          :label="lc['common.refresh']"
          :loading="loading"
          :disabled="mutating"
          data-memory-action="refresh"
          @click="loadMemories"
        />

        <IconActionButton
          v-if="memories.length"
          icon="trash"
          variant="danger"
          :label="lc['memory.clearAll']"
          :disabled="mutating || confirmingClear"
          data-memory-action="clear"
          @click="clearMemories"
        />

        <button
          type="button"
          class="fr-memory-primary-cta"
          data-memory-action="add"
          :disabled="loading || mutating || memories.length >= 200"
          :title="memories.length >= 200 ? t('learning.memoryLimit') : undefined"
          @click="createMemory"
        >
          <UiIcon name="plus" :size="14" />
          <span>{{ lc['memory.add'] }}</span>
        </button>
      </template>
    </LearningToolbar>

    <div v-if="memories.length" class="fr-memory-subbar">
      <div class="fr-memory-kind-chips" role="group" :aria-label="lc['memory.kindLabel']">
        <button
          v-for="chip in kindChips"
          :key="chip.value"
          type="button"
          class="fr-memory-chip"
          :class="{active: kindFilter === chip.value}"
          :data-memory-kind="chip.value"
          :aria-pressed="kindFilter === chip.value"
          @click="kindFilter = chip.value"
        >
          <span>{{ chip.label }}</span>
          <span class="fr-memory-chip-count">{{ chip.count }}</span>
        </button>
      </div>
      <small v-if="memories.length >= 200" class="fr-memory-limit-note">{{ t('learning.memoryLimit') }}</small>
    </div>

    <p v-if="error" class="fr-memory-feedback is-error" role="alert">
      <span>{{ error }}</span>
      <button
        v-if="!mutating && !editor"
        type="button"
        class="fr-memory-inline-btn"
        @click="loadMemories"
      >
        {{ lc['common.retry'] }}
      </button>
    </p>
    <p v-if="feedback" class="fr-memory-feedback is-status" role="status">{{ feedback }}</p>

    <p v-if="loading && !memories.length" class="fr-memory-loading" role="status">
      {{ t('learning.memoryLoading') }}
    </p>

    <LearningEmptyState
      v-else-if="!memories.length && !error"
      class="fr-memory-empty"
      icon="pen"
      :title="lc['memory.emptyTitle']"
      :description="lc['memory.emptyHint']"
    >
      <button
        type="button"
        class="fr-memory-primary-cta"
        :disabled="mutating"
        @click="createMemory"
      >
        <UiIcon name="plus" :size="14" />
        <span>{{ lc['memory.add'] }}</span>
      </button>
    </LearningEmptyState>

    <LearningEmptyState
      v-else-if="memories.length && !filteredMemories.length"
      class="fr-memory-empty"
      icon="search"
      compact
      :title="lc['memory.noMatchesTitle']"
      :description="lc['memory.noMatchesHint']"
    >
      <button
        type="button"
        class="fr-memory-secondary-btn"
        data-memory-action="reset-filters"
        @click="resetFilters"
      >
        {{ lc['common.resetFilters'] }}
      </button>
    </LearningEmptyState>

    <div v-if="visibleMemories.length" class="fr-memory-list">
      <article v-for="memory in visibleMemories" :key="memory.id" class="fr-memory-item">
        <header class="fr-memory-item-head">
          <div class="fr-memory-item-meta">
            <span class="fr-memory-kind-badge" :class="`is-${memory.kind}`">
              {{ kindLabel(memory.kind) }}
            </span>
            <time class="fr-memory-date">{{ formatDate(memory.updatedAt) }}</time>
          </div>
          <div class="fr-memory-item-actions">
            <IconActionButton
              icon="pen"
              size="sm"
              :label="lc['common.edit']"
              :disabled="mutating"
              data-memory-action="edit"
              @click="editMemory(memory)"
            />
            <IconActionButton
              icon="trash"
              variant="danger"
              size="sm"
              :label="lc['common.delete']"
              :disabled="mutating"
              data-memory-action="delete"
              @click="removeMemory(memory.id)"
            />
          </div>
        </header>

        <p
          class="fr-memory-body"
          :class="{'is-clamped': isLongMemory(memory.content) && !expandedIds.has(memory.id)}"
          data-i18n-ignore
        >
          {{ memory.content }}
        </p>

        <button
          v-if="isLongMemory(memory.content)"
          type="button"
          class="fr-memory-toggle"
          :aria-expanded="expandedIds.has(memory.id)"
          data-memory-action="toggle-expand"
          @click="toggleExpand(memory.id)"
        >
          <span>{{ expandedIds.has(memory.id) ? lc['memory.collapse'] : lc['memory.expand'] }}</span>
          <UiIcon
            name="chevron-down"
            :size="13"
            class="fr-memory-toggle-icon"
            :class="{open: expandedIds.has(memory.id)}"
          />
        </button>
      </article>
    </div>

    <div v-if="hasMoreMemories" class="fr-memory-load-more">
      <button
        type="button"
        class="fr-memory-secondary-btn"
        data-memory-action="load-more"
        @click="visibleLimit += MEMORY_PAGE_SIZE"
      >
        {{ lc['common.loadMore'] }} ({{ visibleMemories.length }} / {{ filteredMemories.length }})
      </button>
    </div>

    <el-dialog
      :model-value="Boolean(editor)"
      :onUpdate:modelValue="handleEditorDialogChange"
      :title="editor?.id ? lc['memory.edit'] : lc['memory.add']"
      width="min(520px, calc(100vw - 32px))"
      destroy-on-close
      class="fr-memory-editor-dialog"
    >
      <form v-if="editor" class="fr-memory-editor" @submit.prevent="saveMemory">
        <label class="fr-memory-field">
          <span>{{ lc['memory.kindLabel'] }}</span>
          <UiSelect v-model="editor.kind" :disabled="mutating" :aria-label="lc['memory.kindLabel']">
            <ElOption v-for="kind in kinds" :key="kind.value" :value="kind.value" :label="kind.label" />
          </UiSelect>
        </label>
        <label class="fr-memory-field">
          <span>{{ lc['memory.contentLabel'] }}</span>
          <textarea
            v-model="editor.content"
            rows="6"
            maxlength="2000"
            required
            :disabled="mutating"
            :aria-label="lc['memory.contentLabel']"
            :placeholder="lc['memory.contentPlaceholder']"
            data-i18n-ignore
          />
        </label>
        <small class="fr-memory-counter">{{ t('learning.memoryCharacters', {count: editor.content.length}) }}</small>
      </form>
      <template #footer>
        <el-button
          data-memory-action="editor-cancel"
          :disabled="mutating"
          :onClick="closeEditor"
        >
          {{ lc['common.cancel'] }}
        </el-button>
        <el-button
          type="primary"
          data-memory-action="editor-save"
          :disabled="mutating || !editor?.content.trim()"
          :onClick="saveMemory"
        >
          {{ mutating ? lc['common.saving'] : lc['common.save'] }}
        </el-button>
      </template>
    </el-dialog>

    <el-dialog
      :key="clearRevision"
      :model-value="confirmingClear"
      :onUpdate:modelValue="clearActions.open"
      :title="t('common.confirm')"
      width="min(460px, calc(100vw - 32px))"
      destroy-on-close
    >
      <p>{{ lc['memory.clearConfirm'] }}</p>
      <template #footer>
        <el-button :onClick="clearActions.cancel">{{ t('common.cancel') }}</el-button>
        <el-button type="danger" :onClick="clearActions.confirm">{{ t('common.confirm') }}</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch, type FunctionalComponent} from 'vue'
import {ElOption, ElTooltip} from 'element-plus'
import UiSelect from '@/src/ui/components/UiSelect.vue'
import UiIcon from '@/src/ui/components/UiIcon.vue'
import IconActionButton from '@/src/ui/components/IconActionButton.vue'
import LearningToolbar from '@/src/ui/components/LearningToolbar.vue'
import LearningEmptyState from '@/src/ui/components/LearningEmptyState.vue'
import {clearLearningMemories, deleteLearningMemory, listLearningMemories, saveLearningMemory, type LearningMemory} from '@/src/features/reading-assistant/public'
import {useUiI18n} from '@/src/ui/i18n'
import {useRenderDateFormatter} from '@/src/ui/dateFormat'
import {getLearningCenterMessage, getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter'

type MemoryKindFilter = 'all' | LearningMemory['kind']

const MEMORY_PAGE_SIZE = 30
const PassThrough: FunctionalComponent = (_props, {slots}) => slots.default?.()

const props = defineProps<{enabled: boolean; isVisible?: () => boolean}>()
const emit = defineEmits<{navigate: [section: string]}>()
const {language, t} = useUiI18n()
const lc = computed(() => getLearningCenterMessages(language.value))

const useFloatingTooltip = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
const tooltipComponent = useFloatingTooltip ? ElTooltip : PassThrough
const aiPillElement = ref<HTMLButtonElement | null>(null)
const tooltipTeleported = ref(false)

const memories = shallowRef<LearningMemory[]>([])
const expandedIds = shallowRef<ReadonlySet<string>>(new Set())
const searchInput = ref('')
const debouncedQuery = ref('')
const kindFilter = ref<MemoryKindFilter>('all')
const visibleLimit = ref(MEMORY_PAGE_SIZE)
const loading = ref(false)
const mutating = ref(false)
const error = ref('')
const feedback = ref('')
const editor = ref<{id?: string; content: string; kind: LearningMemory['kind']} | null>(null)
const confirmingClear = ref(false)
const clearRevision = ref(0)

let searchTimer: ReturnType<typeof setTimeout> | null = null
let generation = 0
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
  }, 150)
}, {flush: 'sync'})

watch([debouncedQuery, kindFilter], () => {
  visibleLimit.value = MEMORY_PAGE_SIZE
})

const kinds = computed<Array<{value: LearningMemory['kind']; label: string}>>(() => [
  {value: 'preference', label: lc.value['memory.kindPreference']},
  {value: 'lesson', label: lc.value['memory.kindLesson']},
  {value: 'note', label: lc.value['memory.kindNote']},
])

function kindLabel(kind: LearningMemory['kind']): string {
  return kinds.value.find(item => item.value === kind)?.label || lc.value['memory.kindNote']
}

const kindCounts = computed(() => {
  let preference = 0
  let lesson = 0
  let note = 0
  for (const memory of memories.value) {
    if (memory.kind === 'preference') preference += 1
    else if (memory.kind === 'lesson') lesson += 1
    else note += 1
  }
  return {all: memories.value.length, preference, lesson, note}
})

const kindChips = computed<Array<{value: MemoryKindFilter; label: string; count: number}>>(() => [
  {value: 'all', label: lc.value['memory.kindAll'], count: kindCounts.value.all},
  {value: 'preference', label: lc.value['memory.kindPreference'], count: kindCounts.value.preference},
  {value: 'lesson', label: lc.value['memory.kindLesson'], count: kindCounts.value.lesson},
  {value: 'note', label: lc.value['memory.kindNote'], count: kindCounts.value.note},
])

const indexedMemories = computed(() => memories.value.map(memory => ({
  memory,
  lowerContent: memory.content.toLocaleLowerCase(),
  lowerKind: kindLabel(memory.kind).toLocaleLowerCase(),
})))

const filteredMemories = computed(() => {
  const term = debouncedQuery.value
  const kind = kindFilter.value
  if (kind === 'all' && !term) return memories.value
  const matched: LearningMemory[] = []
  for (const entry of indexedMemories.value) {
    if (kind !== 'all' && entry.memory.kind !== kind) continue
    if (term && !entry.lowerContent.includes(term) && !entry.lowerKind.includes(term)) continue
    matched.push(entry.memory)
  }
  return matched
})

const visibleMemories = computed(() => filteredMemories.value.slice(0, visibleLimit.value))
const hasMoreMemories = computed(() => filteredMemories.value.length > visibleLimit.value)

function isLongMemory(content: string): boolean {
  return content.length > 180 || content.split('\n').length > 3
}

function toggleExpand(id: string): void {
  const next = new Set(expandedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expandedIds.value = next
}

function resetFilters(): void {
  clearSearchTimer()
  searchInput.value = ''
  debouncedQuery.value = ''
  kindFilter.value = 'all'
}

function formatCapacity(count: number): string {
  return getLearningCenterMessage(language.value, 'memory.capacity', {count})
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

const errorText = (failure: unknown) => failure instanceof Error ? failure.message : t('learning.memoryError')
function sortMemories(items: LearningMemory[]): LearningMemory[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
}

async function loadMemories(): Promise<void> {
  if (mutating.value) return
  const request = ++generation
  loading.value = true
  error.value = ''
  try {
    const items = await listLearningMemories()
    if (active && request === generation) memories.value = sortMemories(items)
  } catch (failure) {
    if (active && request === generation) error.value = errorText(failure)
  } finally {
    if (active && request === generation) loading.value = false
  }
}

function createMemory(): void {
  editor.value = {content: '', kind: kindFilter.value === 'all' ? 'note' : kindFilter.value}
  error.value = ''
  feedback.value = ''
}

function editMemory(memory: LearningMemory): void {
  editor.value = {id: memory.id, content: memory.content, kind: memory.kind}
  error.value = ''
  feedback.value = ''
}

function closeEditor(): void {
  if (mutating.value) return
  editor.value = null
}

function handleEditorDialogChange(open: boolean): void {
  if (!open) closeEditor()
}

async function saveMemory(): Promise<void> {
  if (!editor.value || mutating.value || !editor.value.content.trim()) return
  const input = {...editor.value, content: editor.value.content.trim()}
  generation += 1
  loading.value = false
  mutating.value = true
  error.value = ''
  try {
    const saved = await saveLearningMemory(input)
    if (!active) return
    memories.value = sortMemories([...memories.value.filter(memory => memory.id !== saved.id), saved])
    editor.value = null
    clearSearchTimer()
    searchInput.value = ''
    debouncedQuery.value = ''
    feedback.value = t('learning.memorySaved')
  } catch (failure) {
    if (active) error.value = errorText(failure)
  } finally {
    if (active) mutating.value = false
  }
}

async function removeMemory(id: string): Promise<void> {
  if (mutating.value) return
  generation += 1
  loading.value = false
  mutating.value = true
  error.value = ''
  try {
    await deleteLearningMemory(id)
    if (!active) return
    memories.value = memories.value.filter(memory => memory.id !== id)
    if (expandedIds.value.has(id)) {
      const next = new Set(expandedIds.value)
      next.delete(id)
      expandedIds.value = next
    }
    feedback.value = t('learning.memoryDeleted')
  } catch (failure) {
    if (active) error.value = errorText(failure)
  } finally {
    if (active) mutating.value = false
  }
}

function clearMemories(): void {
  if (!active || mutating.value || confirmingClear.value || props.isVisible?.() === false) return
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
  if (mutating.value) return
  generation += 1
  loading.value = false
  mutating.value = true
  error.value = ''
  try {
    await clearLearningMemories()
    if (!active) return
    memories.value = []
    expandedIds.value = new Set()
    feedback.value = t('learning.memoryCleared')
  } catch (failure) {
    if (active) error.value = errorText(failure)
  } finally {
    if (active) mutating.value = false
  }
}

onMounted(() => {
  const root = aiPillElement.value?.getRootNode() as {host?: unknown} | undefined
  tooltipTeleported.value = useFloatingTooltip && !root?.host
  void loadMemories()
})

onBeforeUnmount(() => {
  active = false
  clearSearchTimer()
  invalidateClearConfirmation()
  generation += 1
})
</script>

<style scoped>
.fr-learning-memory {
  display: grid;
  gap: var(--fr-space-3, 12px);
  color: var(--ink);
  min-width: 0;
}

.fr-learning-memory button {
  font: inherit;
  cursor: pointer;
}

.fr-learning-memory button:disabled {
  opacity: .55;
  cursor: not-allowed;
}

.fr-learning-memory button:focus-visible,
.fr-learning-memory input:focus-visible,
.fr-learning-memory textarea:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-memory-search {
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

.fr-memory-search:focus-within {
  border-color: var(--brand);
  box-shadow: var(--fr-focus-ring);
}

.fr-memory-search input {
  width: 100%;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
}

.fr-memory-search input:focus-visible {
  outline: 0;
}

.fr-memory-pill-host {
  display: inline-flex;
  flex: none;
}

.fr-memory-ai-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface);
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  white-space: nowrap;
  transition:
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-memory-ai-pill:hover {
  color: var(--ink);
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--surface-soft);
}

.fr-memory-ai-pill.enabled {
  color: var(--fr-success);
  border-color: color-mix(in srgb, var(--fr-success) 32%, var(--line));
  background: var(--fr-success-soft);
}

.fr-memory-ai-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted);
}

.fr-memory-ai-pill.enabled .fr-memory-ai-dot {
  background: var(--fr-success-indicator);
  box-shadow: var(--fr-success-indicator-ring);
}

.fr-memory-capacity {
  flex: none;
  padding: 3px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  white-space: nowrap;
}

.fr-memory-capacity.is-full {
  color: var(--fr-warning);
  background: var(--fr-warning-soft);
}

.fr-memory-primary-cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  flex: none;
  min-height: 34px;
  padding: 0 13px;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-brand-action-gradient, var(--brand));
  color: var(--fr-on-brand);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  white-space: nowrap;
  box-shadow: var(--fr-shadow-brand-action, none);
  transition:
    background var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    box-shadow var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-memory-primary-cta:hover:not(:disabled) {
  background: var(--fr-color-brand-action-gradient-hover, var(--brand-strong));
  box-shadow: var(--fr-shadow-brand-action-hover, none);
}

.fr-memory-subbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2, 8px);
}

.fr-memory-kind-chips {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.fr-memory-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  transition:
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-memory-chip:hover {
  color: var(--ink);
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.fr-memory-chip.active {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
  border-color: var(--fr-color-brand-border, transparent);
  font-weight: 600;
}

.fr-memory-chip-count {
  font-size: var(--fr-text-xs, 11px);
  opacity: .8;
}

.fr-memory-limit-note {
  color: var(--fr-warning);
  font-size: var(--fr-text-xs, 11px);
}

.fr-memory-feedback {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-3, 12px);
  margin: 0;
  padding: 9px 13px;
  border-radius: var(--fr-radius-md, 10px);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
}

.fr-memory-feedback.is-status {
  border: 1px solid var(--fr-border-subtle, var(--line));
  background: var(--surface-soft);
  color: var(--muted);
}

.fr-memory-feedback.is-error {
  border: 1px solid color-mix(in srgb, var(--fr-danger) 30%, var(--line));
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-memory-inline-btn {
  flex: none;
  padding: 3px 9px;
  border: 1px solid color-mix(in srgb, currentColor 32%, transparent);
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
}

.fr-memory-loading {
  margin: 0;
  padding: var(--fr-space-4, 16px) 0;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  text-align: center;
}

.fr-memory-secondary-btn {
  min-height: 32px;
  padding: 0 14px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
}

.fr-memory-secondary-btn:hover:not(:disabled) {
  color: var(--brand-strong);
  border-color: var(--fr-color-brand-border, var(--line));
  background: var(--brand-soft);
}

.fr-memory-list {
  display: grid;
  gap: 10px;
}

.fr-memory-item {
  min-width: 0;
  padding: 13px 15px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface);
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-memory-item:hover {
  border-color: var(--fr-color-line-strong, var(--line));
}

.fr-memory-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2, 8px);
}

.fr-memory-item-meta {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2, 8px);
  min-width: 0;
}

.fr-memory-kind-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
  line-height: 1.5;
}

.fr-memory-kind-badge.is-preference {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.fr-memory-kind-badge.is-lesson {
  color: var(--fr-info);
  background: var(--fr-info-soft);
}

.fr-memory-kind-badge.is-note {
  color: var(--fr-neutral-badge-ink, var(--muted));
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
}

.fr-memory-date {
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  white-space: nowrap;
}

.fr-memory-item-actions {
  display: flex;
  align-items: center;
  flex: none;
  gap: 2px;
  opacity: .55;
  transition: opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-memory-item:hover .fr-memory-item-actions,
.fr-memory-item:focus-within .fr-memory-item-actions {
  opacity: 1;
}

.fr-memory-body {
  margin: 9px 0 0;
  color: var(--ink);
  font-size: var(--fr-text-base, 13px);
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.fr-memory-body.is-clamped {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.fr-memory-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 6px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--brand-strong);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
}

.fr-memory-toggle:hover {
  text-decoration: underline;
}

.fr-memory-toggle-icon {
  transition: transform var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-memory-toggle-icon.open {
  transform: rotate(180deg);
}

.fr-memory-load-more {
  display: flex;
  justify-content: center;
  padding-top: var(--fr-space-1, 4px);
}

.fr-memory-editor {
  display: grid;
  gap: 14px;
}

.fr-memory-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.fr-memory-field > span {
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
}

.fr-memory-field textarea {
  width: 100%;
  min-height: 140px;
  max-height: 360px;
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-base, 13px);
  line-height: 1.7;
  resize: vertical;
}

.fr-memory-counter {
  display: block;
  margin-top: -6px;
  text-align: right;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}

@media (max-width: 560px) {
  .fr-memory-item-actions {
    opacity: 1;
  }

  .fr-memory-ai-pill {
    padding: 0 8px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-memory-ai-pill,
  .fr-memory-primary-cta,
  .fr-memory-chip,
  .fr-memory-item,
  .fr-memory-item-actions,
  .fr-memory-toggle-icon {
    transition: none;
  }
}
</style>
