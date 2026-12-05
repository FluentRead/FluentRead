<!--
 * @file src/features/vocabulary/ui/MaterialDetailPane.vue
 * 文件职责：渲染选中阅读材料的右侧学习详情工作区，聚合来源续读入口、主题整理表单、位置原句、分类筛选的关联内容与材料笔记输入。
 * 主要内容：顶部提供清晰标题、主色实心继续阅读/观看按钮、工具提示图标操作按钮（整理/移除或恢复）与保持垂直间距的主题胶囊；内联支持按类型芯片（全部/收藏/问答/笔记）筛选关联引用，并通过 MaterialReferenceCard 视觉区分各类学习记录；暴露受控焦点方法供父级保留键盘与可见性焦点归属。
 * 模块边界：不直接发送后台分页或写消息，也不持有跨材料草稿缓存；所有读写动作通过事件委托给 MaterialWorkspace，自身仅管理当前详情的引用类型筛选状态。
 -->
<template>
  <article class="fr-material-detail" aria-label="材料学习内容">
    <header class="fr-material-heading">
      <button class="fr-material-back" type="button" @click="emit('backToList')">
        <UiIcon name="arrow-left" :size="14" />
        <span>{{ messages['materials.backToList'] }}</span>
      </button>

      <div class="fr-material-detail-meta">
        <span class="fr-material-detail-kind">
          <UiIcon :name="kindIcon" :size="13" />
          <span>{{ kindLabel }}</span>
        </span>
        <span class="fr-material-detail-dot" aria-hidden="true">·</span>
        <span
          class="fr-material-detail-host"
          :title="sourceTooltip"
          :data-i18n-ignore="sourceInfo.isUserHost ? '' : undefined"
        >{{ sourceInfo.label }}</span>
      </div>

      <h2 ref="detailHeading" class="fr-material-detail-title" data-i18n-ignore tabindex="-1">
        {{ material.title }}
      </h2>

      <div class="fr-material-actions">
        <a
          v-if="resume.href && !archived"
          class="fr-material-primary"
          :href="resume.href"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span>{{ resumeCtaLabel }}</span>
          <UiIcon name="external-link" :size="14" />
        </a>
        <button
          v-if="archived"
          class="fr-material-primary"
          type="button"
          :disabled="busy"
          @click="emit('restore')"
        >
          <UiIcon name="rotate-ccw" :size="14" />
          <span>{{ messages['materials.restore'] }}</span>
        </button>
        <span ref="organizeSlot" class="fr-material-icon-slot">
          <IconActionButton
            icon="pen"
            :label="messages['materials.organize']"
            :disabled="busy"
            @click="emit('startEdit')"
          />
        </span>
        <IconActionButton
          v-if="!archived"
          icon="archive"
          variant="danger"
          :label="messages['materials.archive']"
          :disabled="busy"
          @click="emit('archive')"
        />
      </div>

      <div v-if="material.topics.length" class="fr-material-detail-topics">
        <span
          v-for="topicName in material.topics"
          :key="topicName"
          class="fr-material-detail-topic-chip"
          data-i18n-ignore
        >{{ topicName }}</span>
      </div>

      <p v-if="resume.recovery" class="fr-material-recovery">
        <UiIcon name="info" :size="13" />
        <span>{{ resume.recovery }}</span>
      </p>
    </header>

    <form
      v-if="editing"
      class="fr-material-editor"
      @submit.prevent="emit('saveEdit')"
      @keydown.esc.stop.prevent="emit('cancelEdit')"
    >
      <label>
        <span>材料标题</span>
        <input
          ref="titleInput"
          :value="draft.title"
          maxlength="200"
          required
          :disabled="busy"
          @input="onDraftField('title', ($event.target as HTMLInputElement).value)"
        />
      </label>
      <label>
        <span>主题</span>
        <input
          :value="draft.topics"
          maxlength="400"
          list="fr-material-topic-list"
          placeholder="用逗号分隔，例如：语言学习, 设计"
          :disabled="busy"
          @input="onDraftField('topics', ($event.target as HTMLInputElement).value)"
        />
      </label>
      <small>主题本身包含逗号时，用双引号括起；双引号可写成两个连续引号。</small>
      <datalist id="fr-material-topic-list">
        <option v-for="item in topics" :key="item" :value="item" />
      </datalist>
      <label v-if="material.kind !== 'document'">
        <span>来源地址</span>
        <input
          :value="draft.url"
          type="url"
          required
          maxlength="2048"
          :disabled="busy"
          @input="onDraftField('url', ($event.target as HTMLInputElement).value)"
        />
      </label>
      <small>更换地址后会重新核对材料身份；原句仍可用于找回位置。</small>
      <div class="fr-material-editor-actions">
        <button type="submit" class="fr-material-primary" :disabled="busy || !draft.title.trim()">
          {{ messages['common.save'] }}
        </button>
        <button type="button" class="fr-material-secondary" :disabled="busy" @click="emit('cancelEdit')">
          {{ messages['common.cancel'] }}
        </button>
      </div>
    </form>

    <blockquote v-if="material.locator?.quote" class="fr-material-quote">
      <span data-i18n-ignore>{{ material.locator.quote }}</span>
      <footer>
        {{ positionLabel }}<span v-if="material.locator.kind === 'document' && material.locator.section" data-i18n-ignore> · {{ material.locator.section }}</span>
      </footer>
    </blockquote>

    <div v-if="detailLoading" class="fr-material-feedback" role="status">正在读取学习内容…</div>
    <p v-if="detailError" class="fr-material-feedback error" role="alert">
      <span>{{ detailError }}</span>
      <button type="button" class="fr-material-inline-btn" @click="emit('retryDetail')">
        {{ messages['common.retry'] }}
      </button>
    </p>

    <div v-if="material.references.length" class="fr-material-ref-filters" role="tablist" :aria-label="messages['materials.filterReferencesLabel']">
      <button
        v-for="chip in filterChips"
        :key="chip.id"
        type="button"
        role="tab"
        class="fr-material-filter-chip"
        :class="{'is-active': activeFilter === chip.id}"
        :aria-selected="activeFilter === chip.id ? 'true' : 'false'"
        @click="activeFilter = chip.id"
      >
        <span>{{ chip.label }}</span>
        <span class="fr-material-filter-count">{{ chip.count }}</span>
      </button>
    </div>

    <section class="fr-material-references" aria-label="材料中的原句、问答与笔记">
      <MaterialReferenceCard
        v-for="reference in filteredReferences"
        :key="referenceKey(reference)"
        :reference="reference"
        :resolved="resolved[referenceKey(reference)]"
        :archived="archived"
        :busy="busy"
        :kind-label="referenceLabel(reference.kind)"
        :missing-tip="messages['materials.missingRefTip']"
        :edit-label="messages['common.edit']"
        :delete-label="messages['common.delete']"
        @edit-note="emit('editNote', $event)"
        @remove-note="emit('removeNote', $event)"
      />
      <p v-if="!material.references.length" class="fr-material-empty-refs">
        阅读位置已保存。收藏原句或添加笔记，稍后在这里继续。
      </p>
      <p v-else-if="!filteredReferences.length" class="fr-material-empty-refs">
        <span>{{ messages['materials.filterEmpty'] }}</span>
        <button type="button" class="fr-material-inline-btn" @click="activeFilter = 'all'">
          {{ messages['common.resetFilters'] }}
        </button>
      </p>
      <button
        v-if="referenceNext !== null"
        type="button"
        class="fr-material-load-more"
        :disabled="detailLoading"
        @click="emit('showMoreReferences')"
      >显示更多学习内容</button>
    </section>

    <form v-if="!archived" class="fr-material-note-form" @submit.prevent="emit('saveNote')">
      <label for="fr-material-note">记下这份材料的想法</label>
      <textarea
        ref="noteInput"
        id="fr-material-note"
        :value="note"
        rows="3"
        maxlength="2000"
        :placeholder="messages['materials.notePlaceholder']"
        :disabled="busy"
        @input="emit('updateNote', ($event.target as HTMLTextAreaElement).value)"
      />
      <div class="fr-material-note-footer">
        <small>仅保存在本机</small>
        <div class="fr-material-note-actions">
          <button
            v-if="editingNoteId"
            type="button"
            class="fr-material-secondary"
            :disabled="busy"
            @click="emit('cancelEditNote')"
          >取消编辑</button>
          <button type="submit" class="fr-material-primary" :disabled="busy || !note.trim()">
            {{ editingNoteId ? messages['materials.updateNote'] : messages['materials.saveNote'] }}
          </button>
        </div>
      </div>
    </form>
  </article>
</template>

<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import IconActionButton from '@/src/ui/components/IconActionButton.vue';
import type {LearningCenterCatalog} from '@/src/core/i18n/messages/learningCenter';
import type {MaterialDetailMetadata} from '../materialDetailPage';
import type {MaterialReference} from '../materialProtocol';
import MaterialReferenceCard, {type MaterialResolvedReference} from './MaterialReferenceCard.vue';

export type MaterialReferenceFilter = 'all' | 'vocabulary' | 'session' | 'note';

const props = defineProps<{
  material: MaterialDetailMetadata & {references: MaterialReference[]};
  resolved: Record<string, MaterialResolvedReference>;
  resume: {href?: string; label?: string; recovery?: string};
  archived: boolean;
  busy: boolean;
  editing: boolean;
  draft: {title: string; topics: string; url: string};
  topics: string[];
  note: string;
  editingNoteId: string;
  detailLoading: boolean;
  detailError: string;
  referenceNext: number | null;
  messages: LearningCenterCatalog;
}>();

const emit = defineEmits<{
  backToList: [];
  startEdit: [];
  cancelEdit: [];
  saveEdit: [];
  updateDraftField: [field: 'title' | 'topics' | 'url', value: string];
  archive: [];
  restore: [];
  editNote: [reference: MaterialReference];
  removeNote: [reference: MaterialReference];
  updateNote: [value: string];
  cancelEditNote: [];
  saveNote: [];
  retryDetail: [];
  showMoreReferences: [];
}>();

const activeFilter = ref<MaterialReferenceFilter>('all');
const detailHeading = ref<HTMLElement | null>(null);
const organizeSlot = ref<HTMLElement | null>(null);
const titleInput = ref<HTMLInputElement | null>(null);
const noteInput = ref<HTMLTextAreaElement | null>(null);

watch(() => props.material.id, () => {
  activeFilter.value = 'all';
});

const kindIcon = computed(() => {
  if (props.material.kind === 'video') return 'captions';
  if (props.material.kind === 'document') return 'file-text';
  return 'book';
});

const kindLabel = computed(() => {
  if (props.material.kind === 'video') return props.messages['materials.kindVideo'];
  if (props.material.kind === 'document') return props.messages['materials.kindDocument'];
  return props.messages['materials.kindArticle'];
});

const resumeCtaLabel = computed(() => {
  if (props.material.kind === 'video') return props.messages['materials.continueWatch'];
  return props.messages['materials.continueRead'];
});

const sourceInfo = computed(() => {
  const raw = props.material.source.url;
  if (!raw) return {label: props.messages['materials.localFile'], isUserHost: false};
  try {
    const parsed = new URL(raw);
    return parsed.host
      ? {label: parsed.host, isUserHost: true}
      : {label: props.messages['materials.sourceMissing'], isUserHost: false};
  } catch {
    return {label: props.messages['materials.sourceMissing'], isUserHost: false};
  }
});

const sourceTooltip = computed(() => props.material.source.url || sourceInfo.value.label);

const positionLabel = computed(() => {
  const locator = props.material.locator;
  if (locator?.kind === 'document') return `第 ${locator.page || 1} 页`;
  if (locator?.kind === 'video') {
    const minutes = Math.floor((locator.startMs || 0) / 60000);
    const seconds = String(Math.floor((locator.startMs || 0) / 1000) % 60).padStart(2, '0');
    return `上次看到 ${minutes}:${seconds}`;
  }
  return '上次阅读的原文';
});

const referenceCounts = computed(() => {
  let vocabulary = 0;
  let session = 0;
  let note = 0;
  for (const reference of props.material.references) {
    if (reference.kind === 'vocabulary') vocabulary++;
    else if (reference.kind === 'session') session++;
    else note++;
  }
  return {all: props.material.references.length, vocabulary, session, note};
});

const filterChips = computed(() => [
  {id: 'all' as const, label: props.messages['materials.filterAll'], count: referenceCounts.value.all},
  {id: 'vocabulary' as const, label: props.messages['materials.filterVocab'], count: referenceCounts.value.vocabulary},
  {id: 'session' as const, label: props.messages['materials.filterSession'], count: referenceCounts.value.session},
  {id: 'note' as const, label: props.messages['materials.filterNote'], count: referenceCounts.value.note},
]);

const filteredReferences = computed(() => {
  const references = props.material.references;
  if (activeFilter.value === 'all') return references;
  if (activeFilter.value === 'note') {
    return references.filter(reference => reference.kind === 'note' || reference.kind === 'memory');
  }
  return references.filter(reference => reference.kind === activeFilter.value);
});

function referenceKey(reference: MaterialReference): string {
  return `${reference.kind}:${reference.id}`;
}

function referenceLabel(kind: MaterialReference['kind']): string {
  if (kind === 'vocabulary') return props.messages['materials.refVocab'];
  if (kind === 'session') return props.messages['materials.refSession'];
  if (kind === 'memory') return props.messages['materials.refMemory'];
  return props.messages['materials.refNote'];
}

function onDraftField(field: 'title' | 'topics' | 'url', value: string): void {
  emit('updateDraftField', field, value);
}

defineExpose({
  focusHeading: () => detailHeading.value?.focus({preventScroll: true}),
  focusTitleInput: () => titleInput.value?.focus(),
  focusOrganizeButton: () => organizeSlot.value?.querySelector<HTMLButtonElement>('button')?.focus(),
  focusNoteInput: () => noteInput.value?.focus(),
});
</script>

<style scoped>
.fr-material-detail {
  min-width: 0;
}

.fr-material-heading {
  display: grid;
  gap: 10px;
  margin-bottom: var(--fr-space-5, 20px);
  padding-bottom: var(--fr-space-4, 16px);
  border-bottom: 1px solid var(--fr-border-subtle, var(--line));
}

.fr-material-back {
  display: none;
  align-items: center;
  gap: 6px;
  justify-self: start;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--brand-strong);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
}

.fr-material-back:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
  border-radius: var(--fr-radius-xs, 6px);
}

.fr-material-detail-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.4;
}

.fr-material-detail-kind {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.fr-material-detail-dot {
  flex: none;
}

.fr-material-detail-host {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-material-detail-title {
  margin: 0;
  color: var(--ink);
  font-size: var(--fr-text-xl, 18px);
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.fr-material-detail-title:focus {
  outline: 0;
}

.fr-material-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--fr-space-2, 8px);
  margin-top: 2px;
}

.fr-material-icon-slot {
  display: inline-flex;
  align-items: center;
}

.fr-material-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 6px 14px;
  border: 0;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-brand-action-gradient, var(--fr-color-brand-action));
  color: var(--fr-on-brand);
  box-shadow: var(--fr-shadow-brand-action);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  transition:
    background var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    box-shadow var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-material-primary:hover:not(:disabled) {
  background: var(--fr-color-brand-action-gradient-hover, var(--fr-color-brand-action-hover));
  box-shadow: var(--fr-shadow-brand-action-hover);
}

.fr-material-primary:disabled {
  opacity: .55;
  cursor: wait;
}

.fr-material-primary:focus-visible,
.fr-material-secondary:focus-visible,
.fr-material-inline-btn:focus-visible,
.fr-material-load-more:focus-visible,
.fr-material-filter-chip:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-material-secondary,
.fr-material-load-more,
.fr-material-inline-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 30px;
  padding: 5px 12px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  cursor: pointer;
}

.fr-material-secondary:hover:not(:disabled),
.fr-material-load-more:hover:not(:disabled),
.fr-material-inline-btn:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.fr-material-secondary:disabled,
.fr-material-load-more:disabled {
  opacity: .55;
  cursor: wait;
}

.fr-material-detail-topics {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}

.fr-material-detail-topic-chip {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--brand-soft);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.4;
}

.fr-material-recovery {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 2px 0 0;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.6;
}

.fr-material-editor {
  display: grid;
  gap: 10px;
  padding: var(--fr-space-4, 16px);
  margin: 0 0 var(--fr-space-5, 20px);
  border: 1px solid var(--fr-color-brand-border, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
}

.fr-material-editor label {
  display: grid;
  gap: 5px;
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
}

.fr-material-editor input,
.fr-material-note-form textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fr-text-base, 13px);
}

.fr-material-editor input:focus-visible,
.fr-material-note-form textarea:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-material-editor small,
.fr-material-note-footer small {
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
}

.fr-material-editor-actions {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2, 8px);
  margin-top: 2px;
}

.fr-material-quote {
  margin: 0 0 var(--fr-space-4, 16px);
  padding: 10px 14px;
  border-inline-start: 3px solid var(--brand);
  border-radius: 0 var(--fr-radius-sm, 8px) var(--fr-radius-sm, 8px) 0;
  background: var(--surface-soft);
  color: var(--ink);
  font-size: var(--fr-text-md, 14px);
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.fr-material-quote footer {
  margin-top: 6px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
}

.fr-material-feedback {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0 0 var(--fr-space-3, 12px);
  padding: 8px 12px;
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.fr-material-feedback.error {
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.fr-material-ref-filters {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: var(--fr-space-3, 12px);
}

.fr-material-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 3px 10px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface);
  color: var(--muted);
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-material-filter-chip:hover {
  color: var(--ink);
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.fr-material-filter-chip.is-active {
  border-color: var(--fr-color-brand-border, var(--brand));
  background: var(--brand-soft);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  font-weight: 600;
}

.fr-material-filter-count {
  font-variant-numeric: tabular-nums;
  opacity: .85;
}

.fr-material-references {
  display: grid;
  gap: 10px;
}

.fr-material-empty-refs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  padding: 12px;
  border: 1px dashed var(--line);
  border-radius: var(--fr-radius-md, 10px);
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.fr-material-load-more {
  justify-self: start;
}

.fr-material-note-form {
  display: grid;
  gap: 8px;
  margin-top: var(--fr-space-5, 20px);
  padding: var(--fr-space-4, 16px);
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface-soft);
}

.fr-material-note-form label {
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  font-weight: 600;
}

.fr-material-note-form textarea {
  resize: vertical;
}

.fr-material-note-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.fr-material-note-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

@media (max-width: 850px) {
  .fr-material-back {
    display: inline-flex;
  }
}

@media (max-width: 480px) {
  .fr-material-references {
    /* 覆盖式滚动条不为 gutter 留位，局部内边距保护原句和问答行尾。 */
    padding-inline-end: 16px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-material-primary,
  .fr-material-filter-chip { transition: none; }
}
</style>
