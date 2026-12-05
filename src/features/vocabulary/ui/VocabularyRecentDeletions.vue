<!--
 * @file src/features/vocabulary/ui/VocabularyRecentDeletions.vue
 * 文件职责：以紧凑单行提示条呈现最近 24 小时内可恢复的收藏删除票据，并提供一键恢复与按需展开列表。
 * 主要内容：默认单行展示待恢复数量、最近删除词条与快速恢复按钮，减少对主列表空间的挤压；用户展开后显示全部票据、逐条恢复/移除操作与保留期限说明。
 * 模块边界：仅负责删除票据的展示与事件转发，不直接调用后台撤销接口或持有删除快照数据。
 -->
<template>
  <section
    v-if="tickets.length > 0"
    class="recent-deletions"
    :aria-label="summaryText"
  >
    <div class="recent-deletions-strip" :title="notice || undefined">
      <div class="recent-deletions-lead">
        <UiIcon name="rotate-ccw" :size="14" />
        <span class="recent-deletions-count">{{ summaryText }}</span>
        <span v-if="latestTicket" class="recent-deletions-latest" data-i18n-ignore>{{ latestTicket.term }}</span>
      </div>
      <div class="recent-deletions-strip-actions">
        <button
          v-if="latestTicket"
          type="button"
          class="recent-deletion-restore"
          :disabled="busy"
          @click="emit('restore', latestTicket)"
        >
          {{ tickets.length === 1 ? restoreLabel : restoreLatestLabel }}
        </button>
        <button
          v-if="tickets.length === 1 && latestTicket"
          type="button"
          class="recent-deletion-discard"
          :disabled="busy"
          @click="emit('discard', latestTicket)"
        >
          {{ discardLabel }}
        </button>
        <button
          v-if="tickets.length > 1"
          type="button"
          class="recent-deletion-toggle"
          :aria-expanded="expanded"
          @click="expanded = !expanded"
        >
          {{ expanded ? collapseLabel : expandLabel }}
        </button>
      </div>
    </div>

    <div v-if="expanded && tickets.length > 1" class="recent-deletions-expanded">
      <p v-if="notice" class="recent-deletions-notice">{{ notice }}</p>
      <div v-for="ticket in tickets" :key="ticket.id" class="recent-deletion-row">
        <span class="recent-deletion-term" data-i18n-ignore>{{ ticket.term }}</span>
        <div class="recent-deletion-actions">
          <button
            class="recent-deletion-restore"
            type="button"
            :disabled="busy"
            @click="emit('restore', ticket)"
          >
            {{ restoreLabel }}
          </button>
          <button
            type="button"
            class="recent-deletion-discard"
            :disabled="busy"
            @click="emit('discard', ticket)"
          >
            {{ discardLabel }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import type {VocabularyUndoTicket} from '../learningModel';

const props = defineProps<{
    tickets: readonly VocabularyUndoTicket[];
    busy: boolean;
    notice: string;
    summaryText: string;
    restoreLabel: string;
    restoreLatestLabel: string;
    discardLabel: string;
    expandLabel: string;
    collapseLabel: string;
}>();

const emit = defineEmits<{
    restore: [ticket: VocabularyUndoTicket];
    discard: [ticket: VocabularyUndoTicket];
}>();

const expanded = ref(false);
const latestTicket = computed(() => props.tickets[0]);

watch(() => props.tickets.length, (count) => {
    if (count <= 1) expanded.value = false;
});
</script>

<style scoped>
.recent-deletions {
  border: 1px solid var(--fr-border-subtle, var(--line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface);
  padding: 8px 12px;
}

.recent-deletions-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 28px;
}

.recent-deletions-lead {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  color: var(--muted);
  font-size: var(--fr-text-sm, 12px);
}

.recent-deletions-count {
  flex: none;
  color: var(--ink);
  font-weight: 600;
}

.recent-deletions-latest {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
}

.recent-deletions-strip-actions,
.recent-deletion-actions {
  display: flex;
  align-items: center;
  flex: none;
  gap: 4px;
}

.recent-deletions button {
  min-height: 28px;
  padding: 0 9px;
  border: 0;
  border-radius: var(--fr-radius-sm, 7px);
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
}

.recent-deletions .recent-deletion-restore {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
  font-weight: 500;
}

.recent-deletions button:hover:not(:disabled) {
  color: var(--fr-color-brand-on-soft, var(--brand-strong));
  background: var(--brand-soft);
}

.recent-deletions button:disabled {
  opacity: .5;
  cursor: not-allowed;
}

.recent-deletions button:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

.recent-deletions-expanded {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--fr-border-subtle, var(--line));
  display: grid;
  gap: 6px;
}

.recent-deletions-notice {
  margin: 0 0 2px;
  color: var(--muted);
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
}

.recent-deletion-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.recent-deletion-term {
  min-width: 0;
  color: var(--ink);
  font-size: var(--fr-text-sm, 12px);
  overflow-wrap: anywhere;
}

@media (max-width: 560px) {
  .recent-deletions-strip {
    flex-wrap: wrap;
  }
}
</style>
