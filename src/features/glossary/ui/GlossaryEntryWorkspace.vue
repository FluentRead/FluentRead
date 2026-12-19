<!--
 * @file src/features/glossary/ui/GlossaryEntryWorkspace.vue
 * 文件职责：承载当前选中术语库的日常词条编辑、搜索、分页与快捷范围概览，将低频元数据设置剥离到独立弹窗。
 * 主要内容：顶部展示词库名称、可点击的语言与网站范围徽标、快捷启停开关与词库设置入口；中部提供搜索过滤、精简行内词条表单（直接内置区分大小写选项与提示图标）和清晰的三列表格与图标分页。
 * 模块边界：只渲染传入的词库视图状态并向父级派发编辑、保存、删除与设置触发事件，不直接读写配置或操作存储。
 -->
<template>
  <section class="glossary-card glossary-editor" :aria-label="t('glossary.librarySettings')">
    <header class="glossary-workspace-header">
      <div class="glossary-workspace-title-block">
        <div class="glossary-workspace-title-row">
          <h4 class="glossary-workspace-name">{{ library.name }}</h4>
          <span class="glossary-state-pill" :class="library.enabled ? 'is-enabled' : 'is-disabled'">
            {{ ws(library.enabled ? 'enabledBadge' : 'disabledBadge') }}
          </span>
        </div>
        <div class="glossary-scope-chips">
          <ElTooltip :content="ws('scopeEditTip')" placement="top" :show-after="220">
            <button
              type="button"
              class="glossary-scope-chip"
              :disabled="!ready"
              @click="$emit('open-settings')"
            >
              <UiIcon name="translate" :size="13" />
              <span>{{ scope.languageLabel }}</span>
            </button>
          </ElTooltip>
          <ElTooltip :content="scope.hasDomainFilter ? scope.domainTitle : ws('scopeEditTip')" placement="top" :show-after="220">
            <button
              type="button"
              class="glossary-scope-chip"
              :disabled="!ready"
              @click="$emit('open-settings')"
            >
              <UiIcon name="globe" :size="13" />
              <span>{{ scope.domainLabel }}</span>
            </button>
          </ElTooltip>
        </div>
      </div>

      <div class="glossary-workspace-header-actions">
        <ElTooltip :content="ws('quickEnableTip')" placement="top" :show-after="220">
          <button
            type="button"
            role="switch"
            class="glossary-inline-switch"
            :class="{enabled: library.enabled}"
            :aria-checked="library.enabled"
            :aria-label="t('glossary.libraryEnabled')"
            :disabled="busy || !ready"
            @click="$emit('toggle-enabled', !library.enabled)"
          >
            <i aria-hidden="true"><b /></i>
          </button>
        </ElTooltip>
        <button
          type="button"
          class="glossary-settings-toggle"
          :aria-label="t('glossary.librarySettings')"
          :aria-expanded="settingsOpen"
          :disabled="!ready"
          @click="$emit('open-settings')"
        >
          <UiIcon name="settings" :size="15" />
          <span>{{ t('glossary.librarySettings') }}</span>
        </button>
      </div>
    </header>

    <div v-if="library.entries.length || !entryDraft" class="glossary-entry-toolbar">
      <div v-if="library.entries.length" class="glossary-search">
        <UiIcon name="search" :size="16" />
        <input
          :value="query"
          type="search"
          :aria-label="t('glossary.search')"
          :placeholder="t('glossary.search')"
          @input="$emit('update:query', ($event.target as HTMLInputElement).value)"
        />
        <span v-if="searchActive" class="glossary-search-count">
          {{ ws('filterCount', {matched: filteredEntries.length, total: library.entries.length}) }}
        </span>
        <button
          v-if="query"
          type="button"
          class="glossary-search-clear"
          :aria-label="t('glossary.clearSearch')"
          @click="$emit('update:query', '')"
        >
          <UiIcon name="close" :size="14" />
        </button>
      </div>
      <p v-else class="glossary-help glossary-empty-copy">{{ ws('emptyLibraryQuickHint') }}</p>
      <button
        v-if="!entryDraft"
        type="button"
        class="primary"
        :disabled="!ready || busy || atEntryLimit"
        @click="$emit('edit-entry')"
      >
        <UiIcon name="plus" :size="15" />
        <span>{{ t('glossary.addEntry') }}</span>
      </button>
    </div>

    <p v-if="atEntryLimit" class="glossary-warning">{{ t('glossary.capacity') }}</p>

    <form v-if="entryDraft" class="glossary-entry-form" @submit.prevent="$emit('save-entry')">
      <div class="glossary-form-heading">
        <strong>{{ t(library.entries.some(entry => entry.id === entryDraft?.id) ? 'glossary.edit' : 'glossary.addEntry') }}</strong>
      </div>
      <label class="glossary-field">
        <span class="glossary-field-label">{{ t('glossary.source') }}</span>
        <input
          ref="localSourceInput"
          v-model="entryDraft.source"
          required
          :maxlength="GLOSSARY_LIMITS.termLength"
          placeholder="large language model"
        />
      </label>
      <div class="glossary-field">
        <span class="glossary-field-label">
          <label for="glossary-entry-target">{{ t('glossary.target') }}</label>
          <GlossaryHelpTip :content="ws('targetTip')" :label="t('glossary.blankTarget')" />
        </span>
        <input
          id="glossary-entry-target"
          v-model="entryDraft.target"
          :aria-label="t('glossary.target')"
          :maxlength="GLOSSARY_LIMITS.termLength"
          :placeholder="t('glossary.keepOriginal')"
        />
      </div>
      <div class="glossary-entry-form-footer glossary-wide">
        <div class="glossary-case-option">
          <label class="glossary-check">
            <input v-model="entryDraft.caseSensitive" type="checkbox" />
            <span class="glossary-case-chip">Aa</span>
            <span>{{ t('glossary.caseSensitive') }}</span>
          </label>
          <GlossaryHelpTip :content="ws('caseSensitiveTip')" :label="t('glossary.caseSensitive')" />
        </div>
        <div class="glossary-actions">
          <button type="button" @click="$emit('cancel-entry')">{{ t('common.cancel') }}</button>
          <button
            type="submit"
            class="primary"
            :disabled="busy || Boolean(duplicateEntry) || !entryDraft.source.trim()"
          >
            {{ t('common.save') }}
          </button>
        </div>
      </div>
      <div v-if="duplicateEntry" class="glossary-warning glossary-wide glossary-inline-banner" role="status">
        <span>{{ t('glossary.duplicateHelp') }}</span>
        <button type="button" class="glossary-text-button" @click="$emit('edit-entry', duplicateEntry)">
          {{ t('glossary.editExisting') }}
        </button>
      </div>
    </form>

    <div v-if="library.entries.length" class="glossary-table-scroll">
      <table class="glossary-table">
        <thead>
          <tr>
            <th>{{ t('glossary.source') }}</th>
            <th>{{ t('glossary.target') }}</th>
            <th>{{ t('glossary.actions') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="entry in visibleEntries" :key="entry.id">
            <td>
              <span class="glossary-source-cell">
                <span>{{ entry.source }}</span>
                <ElTooltip v-if="entry.caseSensitive" :content="t('glossary.caseSensitive')" placement="top" :show-after="200">
                  <small class="glossary-case-badge">Aa</small>
                </ElTooltip>
              </span>
            </td>
            <td>
              <span :class="{'glossary-original': !entry.target}">{{ entry.target || t('glossary.keepOriginal') }}</span>
            </td>
            <td>
              <div class="glossary-actions">
                <ElTooltip :content="t('glossary.edit')" placement="top" :show-after="300">
                  <button
                    type="button"
                    class="glossary-icon-btn"
                    :disabled="busy"
                    :aria-label="t('glossary.editNamed', {name: entry.source})"
                    @click="$emit('edit-entry', entry)"
                  >
                    <UiIcon name="pen" :size="15" />
                  </button>
                </ElTooltip>
                <ElTooltip :content="t('glossary.delete')" placement="top" :show-after="300">
                  <button
                    type="button"
                    class="glossary-icon-btn is-danger"
                    :disabled="busy"
                    :aria-label="t('glossary.deleteNamed', {name: entry.source})"
                    @click="$emit('delete-entry', entry)"
                  >
                    <UiIcon name="trash" :size="15" />
                  </button>
                </ElTooltip>
              </div>
            </td>
          </tr>
          <tr v-if="!filteredEntries.length">
            <td colspan="3" class="glossary-no-results">
              <UiIcon :name="query ? 'search' : 'glossary'" :size="24" />
              <p>{{ query ? t('glossary.noResults') : t('glossary.noEntries') }}</p>
              <button v-if="query" type="button" @click="$emit('update:query', '')">{{ t('glossary.clearSearch') }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <footer v-if="library.entries.length" class="glossary-editor-footer">
      <small>{{ t('glossary.entryCount', {count: filteredEntries.length}) }}</small>
      <div v-if="filteredEntries.length > pageSize" class="glossary-pagination">
        <button
          type="button"
          class="glossary-page-btn"
          :aria-label="t('glossary.previousPage')"
          :disabled="entryPage === 0"
          @click="$emit('update:entryPage', entryPage - 1)"
        >
          <UiIcon name="chevron-left" :size="15" />
        </button>
        <span class="glossary-page-indicator">{{ entryPage + 1 }} / {{ Math.ceil(filteredEntries.length / pageSize) }}</span>
        <button
          type="button"
          class="glossary-page-btn"
          :aria-label="t('glossary.nextPage')"
          :disabled="(entryPage + 1) * pageSize >= filteredEntries.length"
          @click="$emit('update:entryPage', entryPage + 1)"
        >
          <UiIcon name="chevron-right" :size="15" />
        </button>
      </div>
    </footer>
  </section>
</template>

<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import {ElTooltip} from 'element-plus';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {GLOSSARY_LIMITS, type GlossaryEntry, type GlossaryLibrary} from '@/src/core/glossary';
import {getGlossaryWorkspaceMessage, type GlossaryWorkspaceMessageKey} from '@/src/core/i18n/messages/glossaryWorkspace';
import {useUiI18n} from '@/src/ui/i18n';
import {summarizeLibraryScope, type GlossaryLanguageOption} from '../model/glossaryViewModel';
import GlossaryHelpTip from './GlossaryHelpTip.vue';

const props = defineProps<{
  library: GlossaryLibrary;
  baseLanguageOptions: readonly GlossaryLanguageOption[];
  ready: boolean;
  busy: boolean;
  settingsOpen: boolean;
  atEntryLimit: boolean;
  query: string;
  searchActive: boolean;
  entryPage: number;
  pageSize: number;
  entryDraft: GlossaryEntry | null;
  duplicateEntry: GlossaryEntry | null | undefined;
  filteredEntries: readonly GlossaryEntry[];
  visibleEntries: readonly GlossaryEntry[];
}>();

const emit = defineEmits<{
  'open-settings': [];
  'toggle-enabled': [enabled: boolean];
  'update:query': [query: string];
  'update:entryPage': [page: number];
  'edit-entry': [entry?: GlossaryEntry];
  'cancel-entry': [];
  'save-entry': [];
  'delete-entry': [entry: GlossaryEntry];
  'source-input-ref': [input: HTMLInputElement | undefined];
}>();

const {t, language} = useUiI18n();
const ws = (key: GlossaryWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getGlossaryWorkspaceMessage(language.value, key, values);

const localSourceInput = ref<HTMLInputElement>();
watch(localSourceInput, value => {emit('source-input-ref', value);}, {immediate: true});

const scope = computed(() => summarizeLibraryScope(
  props.library,
  props.baseLanguageOptions,
  t('glossary.anyLanguage'),
  t('glossary.allWebsites'),
));
</script>
