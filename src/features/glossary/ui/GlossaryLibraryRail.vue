<!--
 * @file src/features/glossary/ui/GlossaryLibraryRail.vue
 * 文件职责：在多词库场景下提供紧凑的词库切换条与独立的优先级调整弹窗，让用户一眼掌握各词库启用状态、词条数与生效顺序。
 * 主要内容：渲染可键盘操作的词库切换胶囊列表（含状态圆点与词条数徽标），并通过弹窗内的上移/下移按钮和说明提示管理多词库优先级，替代原页面底部的独立折叠块。
 * 模块边界：仅通过 props/emits 与父级协调选中项、弹窗开关与排序动作，不直接读写配置存储。
 -->
<template>
  <div v-if="libraries.length > 1" class="glossary-library-rail" data-testid="glossary-library-rail">
    <div class="glossary-rail-list" role="listbox" :aria-label="t('glossary.selection')">
      <button
        v-for="library in libraries"
        :key="library.id"
        type="button"
        role="option"
        class="glossary-rail-pill"
        :class="{active: library.id === selectedId, disabled: !library.enabled}"
        :aria-selected="library.id === selectedId"
        :title="`${library.name} · ${t('glossary.entryCount', {count: library.entries.length})}`"
        @click="$emit('select', library.id)"
      >
        <span
          class="glossary-status-dot"
          :class="library.enabled ? 'is-on' : 'is-off'"
          aria-hidden="true"
        />
        <span class="glossary-rail-name">{{ library.name }}</span>
        <span class="glossary-count-badge">{{ library.entries.length }}</span>
      </button>
    </div>
    <button
      type="button"
      class="glossary-rail-order-btn"
      :aria-label="t('glossary.manageOrder')"
      @click="$emit('update:priorityOpen', true)"
    >
      <UiIcon name="sliders" :size="15" />
      <span>{{ ws('priorityButton') }}</span>
    </button>
  </div>

  <el-dialog
    :model-value="priorityOpen"
    :title="ws('priorityTitle')"
    width="min(480px, calc(100vw - 28px))"
    class="glossary-priority-dialog"
    @update:model-value="$emit('update:priorityOpen', Boolean($event))"
  >
    <div class="fluentread-glossary glossary-priority-body" data-testid="glossary-priority-dialog" data-i18n-ignore>
      <div class="glossary-dialog-hint-row">
        <p class="glossary-help">{{ ws('priorityTip') }}</p>
      </div>
      <div class="glossary-priority-list">
        <div
          v-for="(library, index) in libraries"
          :key="library.id"
          class="glossary-library-row"
          :class="{selected: selectedId === library.id}"
        >
          <span class="glossary-priority-rank">{{ index + 1 }}</span>
          <button
            type="button"
            class="glossary-library-name"
            @click="$emit('select', library.id); $emit('update:priorityOpen', false)"
          >
            <span class="glossary-library-name-main">
              <span class="glossary-status-dot" :class="library.enabled ? 'is-on' : 'is-off'" aria-hidden="true" />
              <span>{{ library.name }}</span>
            </span>
            <small>{{ t('glossary.entryCount', {count: library.entries.length}) }}</small>
          </button>
          <div class="glossary-library-order">
            <button
              type="button"
              :aria-label="t('glossary.moveUp', {name: library.name})"
              :disabled="busy || index === 0"
              @click="$emit('move', library.id, -1)"
            >
              <UiIcon name="arrow-up" :size="15" />
            </button>
            <button
              type="button"
              :aria-label="t('glossary.moveDown', {name: library.name})"
              :disabled="busy || index === libraries.length - 1"
              @click="$emit('move', library.id, 1)"
            >
              <UiIcon name="arrow-down" :size="15" />
            </button>
          </div>
        </div>
      </div>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import UiIcon from '@/src/ui/components/UiIcon.vue';
import type {GlossaryLibrary} from '@/src/core/glossary';
import {getGlossaryWorkspaceMessage, type GlossaryWorkspaceMessageKey} from '@/src/core/i18n/messages/glossaryWorkspace';
import {useUiI18n} from '@/src/ui/i18n';

defineProps<{
  libraries: readonly GlossaryLibrary[];
  selectedId: string;
  priorityOpen: boolean;
  busy: boolean;
}>();

defineEmits<{
  select: [id: string];
  move: [id: string, direction: number];
  'update:priorityOpen': [open: boolean];
}>();

const {t, language} = useUiI18n();
const ws = (key: GlossaryWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getGlossaryWorkspaceMessage(language.value, key, values);
</script>
