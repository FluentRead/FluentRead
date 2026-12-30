<!--
 * @file src/features/vocabulary/ui/MaterialListItem.vue
 * 文件职责：渲染阅读材料工作区左侧列表中的单张材料摘要卡片，以高密度、低噪音方式呈现类型、域名、标题与主题标签。
 * 主要内容：仅显示材料类型图标（悬停提示类型名称）与精简域名（完整 URL 放入提示），限制标题最多两行，最多展示两个主题胶囊并将剩余主题折叠为 +N 提示徽章，同时展示条目计数与最近阅读日期；在亮暗双主题选中态使用 --fr-color-brand-on-soft 与 --fr-color-brand-soft-strong 保证清晰对比度。
 * 模块边界：受控列表项展示与选择组件，不直接请求分页接口、不持有全局筛选或草稿状态，点击后仅通过 select 事件向父组件上报材料 ID。
 -->
<template>
  <button
    type="button"
    class="fr-material-card"
    :class="{selected, 'is-compact': compact}"
    :disabled="disabled"
    :data-material-id="item.id"
    :aria-current="selected ? 'true' : undefined"
    @click="emit('select', item.id)"
  >
    <span class="fr-material-card-head">
      <span class="fr-material-kind-badge" :title="kindLabel" :aria-label="kindLabel">
        <UiIcon :name="kindIcon" :size="13" />
      </span>
      <span
        class="fr-material-host"
        :title="sourceTooltip"
        :data-i18n-ignore="sourceInfo.isUserHost ? '' : undefined"
      >{{ sourceInfo.label }}</span>
      <span class="fr-material-date">{{ dateLabel }}</span>
    </span>
    <strong class="fr-material-card-title" data-i18n-ignore>{{ item.title }}</strong>
    <span v-if="item.preview && !compact" class="fr-material-preview" data-i18n-ignore>{{ item.preview }}</span>
    <span class="fr-material-card-foot">
      <span v-if="visibleTopics.length" class="fr-material-topics">
        <span
          v-for="topicName in visibleTopics"
          :key="topicName"
          class="fr-material-topic-pill"
          data-i18n-ignore
        >{{ topicName }}</span>
        <span
          v-if="hiddenTopics.length"
          class="fr-material-topic-overflow"
          :title="overflowTitle"
        >+{{ hiddenTopics.length }}</span>
      </span>
      <span class="fr-material-count">{{ itemCountLabel }}</span>
    </span>
  </button>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import type {MaterialSummary} from '../materialSummary';

const props = withDefaults(defineProps<{
  item: MaterialSummary;
  selected?: boolean;
  compact?: boolean;
  disabled?: boolean;
  dateLabel: string;
  kindLabel: string;
  itemCountLabel: string;
  localFileLabel: string;
  sourceMissingLabel: string;
}>(), {
  selected: false,
  compact: false,
  disabled: false,
});

const emit = defineEmits<{
  select: [id: string];
}>();

const kindIcon = computed(() => {
  if (props.item.kind === 'video') return 'captions';
  if (props.item.kind === 'document') return 'file-text';
  return 'book';
});

const sourceInfo = computed(() => {
  const raw = props.item.sourceUrl;
  if (!raw) return {label: props.localFileLabel, isUserHost: false};
  try {
    const parsed = new URL(raw);
    return parsed.host
      ? {label: parsed.host, isUserHost: true}
      : {label: props.sourceMissingLabel, isUserHost: false};
  } catch {
    return {label: props.sourceMissingLabel, isUserHost: false};
  }
});

const sourceTooltip = computed(() => props.item.sourceUrl || sourceInfo.value.label);
const visibleTopics = computed(() => props.item.topics.slice(0, 2));
const hiddenTopics = computed(() => props.item.topics.slice(2));
const overflowTitle = computed(() => hiddenTopics.value.join(' · '));
</script>

<style scoped>
.fr-material-card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface);
  color: var(--ink);
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease);
}

.fr-material-card:hover:not(:disabled) {
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--fr-color-surface-hover, var(--surface-soft));
}

.fr-material-card.selected {
  border-color: var(--fr-color-brand-border, var(--brand));
  background: var(--brand-soft);
}

.fr-material-card.selected:hover:not(:disabled) {
  background: var(--fr-color-brand-soft-strong, var(--brand-soft));
}

.fr-material-card:disabled {
  cursor: wait;
  opacity: .6;
}

.fr-material-card:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-material-card.is-compact {
  padding: 10px 11px;
  gap: 5px;
}

.fr-material-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.4;
}

.fr-material-kind-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
}

.fr-material-card.selected .fr-material-kind-badge {
  background: var(--fr-color-brand-soft-strong, var(--brand-soft));
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
}

.fr-material-host {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-material-date {
  flex: none;
  font-variant-numeric: tabular-nums;
}

.fr-material-card-title {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.fr-material-card.is-compact .fr-material-card-title {
  font-size: var(--fr-text-base, 13px);
}

.fr-material-preview {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.55;
}

.fr-material-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  margin-top: 2px;
}

.fr-material-topics {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}

.fr-material-topic-pill {
  display: inline-flex;
  align-items: center;
  max-width: 128px;
  padding: 2px 7px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--brand-soft);
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fr-material-card.selected .fr-material-topic-pill {
  background: var(--fr-color-brand-soft-strong, var(--brand-soft));
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
}

.fr-material-topic-overflow {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-neutral-badge-bg, var(--surface-soft));
  color: var(--fr-neutral-badge-ink, var(--muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.4;
}

.fr-material-count {
  flex: none;
  margin-inline-start: auto;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  font-variant-numeric: tabular-nums;
}

@media (prefers-reduced-motion: reduce) {
  .fr-material-card { transition: none; }
}

:root[data-reduced-motion="true"] .fr-material-card {
  transition: none;
}
</style>
