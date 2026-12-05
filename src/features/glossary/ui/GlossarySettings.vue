<!--
 * @file src/features/glossary/ui/GlossarySettings.vue
 * 文件职责：作为个人术语库设置页的精简编排壳，协调总开关、页签切换（我的术语库 / 内置词库）、工具栏与独立弹窗。
 * 主要内容：将原单体 593 行组件拆分为 useGlossaryStore 状态机与 6 个专注子组件；默认仅展示用户自己的词库工作区，内置词库按页签惰性挂载，低频词库设置、优先级、匹配预览与导入各自收纳在独立弹窗中。
 * 模块边界：配置持久化与权威回读全部委托给 useGlossaryStore；通过 public.ts 暴露给设置中心，不访问宿主页面 DOM 或翻译网络。
 -->
<template>
  <div class="fluentread-glossary" data-testid="glossary-settings" data-i18n-ignore>
    <FeatureEnableCard
      :model-value="enabled"
      :title="t('glossary.enable')"
      :description="t('glossary.simpleIntro')"
      :disabled="busy || !ready"
      @update:model-value="setEnabled"
    />

    <p v-if="error" class="glossary-error glossary-notice" role="alert">{{ error }}</p>
    <p v-if="exportError" class="glossary-error glossary-notice" role="alert">{{ t('glossary.exportFailed') }}</p>

    <div class="glossary-toolbar glossary-main-toolbar">
      <div
        class="glossary-tabs"
        role="tablist"
        :aria-label="t('glossary.title')"
        @keydown="handleTabKeydown"
      >
        <button
          type="button"
          role="tab"
          class="glossary-tab"
          :class="{active: activeTab === 'libraries'}"
          :aria-selected="activeTab === 'libraries'"
          :tabindex="activeTab === 'libraries' ? 0 : -1"
          data-testid="glossary-tab-libraries"
          @click="activeTab = 'libraries'"
        >
          <span>{{ ws('tabMyLibraries') }}</span>
          <span v-if="libraries.length" class="glossary-tab-count">{{ libraries.length }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="glossary-tab"
          :class="{active: activeTab === 'builtins'}"
          :aria-selected="activeTab === 'builtins'"
          :tabindex="activeTab === 'builtins' ? 0 : -1"
          data-testid="glossary-tab-builtins"
          @click="activeTab = 'builtins'"
        >
          <span>{{ ws('tabBuiltins') }}</span>
          <span class="glossary-tab-count">{{ BUILTIN_GLOSSARIES.length }}</span>
          <span v-if="installedBuiltinCount" class="glossary-tab-added">
            {{ ws('addedCount', {count: installedBuiltinCount}) }}
          </span>
        </button>
      </div>

      <span class="glossary-save-status" role="status" aria-live="polite">
        <UiIcon v-if="!busy && saved && !hasMetadataDraft && !entryDraft" name="check-circle" :size="14" />
        <span class="glossary-save-state">{{ busy ? t('glossary.saving') : saved && !hasMetadataDraft && !entryDraft ? t('glossary.saved') : '' }}</span>
      </span>

      <div class="glossary-actions glossary-management-actions">
        <button v-if="totalEntries" type="button" @click="previewOpen = true">
          <UiIcon name="search" :size="15" />
          <span>{{ t('glossary.preview') }}</span>
        </button>
        <button type="button" :disabled="busy || !ready || atLibraryLimit" @click="openImport()">
          <UiIcon name="upload" :size="15" />
          <span>{{ t('glossary.import') }}</span>
        </button>
        <button type="button" :disabled="busy || !ready || atLibraryLimit" @click="addLibrary()">
          <UiIcon name="plus" :size="15" />
          <span>{{ t('glossary.newLibrary') }}</span>
        </button>
      </div>
    </div>

    <p v-if="atLibraryLimit" class="glossary-warning glossary-inline-banner" role="status">{{ t('glossary.capacity') }}</p>

    <div v-if="activeTab === 'libraries'" class="glossary-libraries-panel" role="tabpanel">
      <div v-if="!selected" class="glossary-card glossary-start">
        <div class="glossary-start-icon" aria-hidden="true">
          <UiIcon name="glossary" :size="24" />
        </div>
        <h3>{{ t('glossary.emptyTitle') }}</h3>
        <p class="glossary-help">{{ ws('emptyQuickHint') }}</p>
        <div class="glossary-start-actions">
          <button type="button" class="primary" :disabled="busy || !ready" @click="startEntry()">
            <UiIcon name="plus" :size="15" />
            <span>{{ t('glossary.addEntry') }}</span>
          </button>
          <button type="button" @click="showBuiltins()">
            <UiIcon name="book" :size="15" />
            <span>{{ t('glossary.browseBuiltins') }}</span>
          </button>
        </div>
      </div>

      <template v-else>
        <GlossaryLibraryRail
          :libraries="libraries"
          :selected-id="selectedId"
          :priority-open="priorityOpen"
          :busy="busy"
          @select="selectLibrary"
          @move="moveLibrary"
          @update:priority-open="priorityOpen = $event"
        />

        <GlossaryEntryWorkspace
          :library="selected"
          :base-language-options="baseLanguageOptions"
          :ready="ready"
          :busy="busy"
          :settings-open="settingsOpen"
          :at-entry-limit="atEntryLimit"
          :query="query"
          :search-active="searchActive"
          :entry-page="entryPage"
          :page-size="PAGE_SIZE"
          :entry-draft="entryDraft"
          :duplicate-entry="duplicateEntry"
          :filtered-entries="filteredEntries"
          :visible-entries="visibleEntries"
          @open-settings="settingsOpen = true"
          @toggle-enabled="patchLibrary({enabled: $event})"
          @update:query="query = $event"
          @update:entry-page="entryPage = $event"
          @edit-entry="editEntry"
          @cancel-entry="cancelEntry"
          @save-entry="saveEntry"
          @delete-entry="deleteEntry"
          @source-input-ref="sourceInput = $event"
        />
      </template>
    </div>

    <div v-else class="glossary-builtins-page" role="tabpanel">
      <BuiltinGlossaries :libraries="libraries" :enabled="enabled" :disabled="busy || !ready" @add="addBuiltin" />
    </div>

    <GlossaryLibrarySettingsDialog
      :open="settingsOpen"
      :library="selected"
      :ready="ready"
      :busy="busy"
      :view-revision="viewRevision"
      :export-format="exportFormat"
      :metadata-value="metadataValue"
      :language-options="languageOptions"
      @update:open="settingsOpen = $event"
      @update:export-format="exportFormat = $event"
      @patch-library="patchLibrary"
      @edit-metadata="editMetadata"
      @update-name="updateName"
      @update-language="updateLanguage"
      @update-domains="updateDomains"
      @download="downloadLibrary"
      @delete-library="deleteLibrary"
      @name-input-ref="nameInput = $event"
    />

    <GlossaryPreviewDialog
      :open="previewOpen"
      :ready="ready"
      :busy="busy"
      :total-entries="totalEntries"
      :at-entry-limit="atEntryLimit"
      :libraries="libraries"
      :preview-text="previewText"
      :preview-source="previewSource"
      :preview-target="previewTarget"
      :preview-url="previewUrl"
      :preview="previewOpen ? preview : EMPTY_PREVIEW"
      :preview-libraries="previewOpen ? previewLibraries : EMPTY_PREVIEW_LIBRARIES"
      :language-options="languageOptions"
      @update:open="previewOpen = $event"
      @update:preview-text="previewText = $event"
      @update:preview-source="previewSource = $event"
      @update:preview-target="previewTarget = $event"
      @update:preview-url="previewUrl = $event"
      @start-entry="startEntry"
      @show-builtins="showBuiltins"
      @select-library="selectLibrary($event); activeTab = 'libraries'"
    />

    <GlossaryImportDialog
      :open="importOpen"
      :busy="busy"
      :import-method="importMethod"
      :import-file-name="importFileName"
      :reading-import-file="readingImportFile"
      :import-text="importText"
      :import-format="importFormat"
      :accept-warnings="acceptWarnings"
      :file-error="fileError"
      :import-save-error="importSaveError"
      :import-preview="importOpen ? importPreview : EMPTY_IMPORT_PREVIEW"
      :import-sample="importOpen ? importSample : EMPTY_ENTRIES"
      :import-errors="importOpen ? importErrors : EMPTY_STRINGS"
      :can-import="importOpen ? canImport : false"
      @update:open="importOpen = $event"
      @update:import-text="importText = $event"
      @update:import-format="importFormat = $event"
      @update:accept-warnings="acceptWarnings = $event"
      @change-method="changeImportMethod"
      @read-file="readImportFile"
      @invalidate-file="invalidateFileRead"
      @confirm="confirmImport"
    />
  </div>
</template>

<script setup lang="ts">
import {computed, toRef} from 'vue';
import './glossary-settings.css';
import FeatureEnableCard from '@/src/ui/components/FeatureEnableCard.vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {BUILTIN_GLOSSARIES} from '@/src/core/glossary/builtins';
import type {GlossaryEntry, GlossaryLibrary} from '@/src/core/glossary';
import type {GlossaryConflict, GlossaryTerm} from '@/src/core/glossary/match';
import type {GlossaryImportPreview} from '@/src/core/glossary/transfer';
import {getGlossaryWorkspaceMessage, type GlossaryWorkspaceMessageKey} from '@/src/core/i18n/messages/glossaryWorkspace';
import {buildInstalledBuiltinMap} from '../model/glossaryViewModel';
import {useGlossaryStore} from '../model/useGlossaryStore';
import BuiltinGlossaries from './BuiltinGlossaries.vue';
import GlossaryEntryWorkspace from './GlossaryEntryWorkspace.vue';
import GlossaryImportDialog from './GlossaryImportDialog.vue';
import GlossaryLibraryRail from './GlossaryLibraryRail.vue';
import GlossaryLibrarySettingsDialog from './GlossaryLibrarySettingsDialog.vue';
import GlossaryPreviewDialog from './GlossaryPreviewDialog.vue';

const props = withDefaults(defineProps<{active?: boolean}>(), {active: true});

const {
  t,
  language,
  active,
  activeTab,
  libraries,
  enabled,
  previewOpen,
  settingsOpen,
  priorityOpen,
  sourceInput,
  nameInput,
  entryDrafts,
  selectedId,
  ready,
  busy,
  saved,
  error,
  exportError,
  viewRevision,
  query,
  entryPage,
  PAGE_SIZE,
  entryDraft,
  metadataDrafts,
  hasMetadataDraft,
  exportFormat,
  latestConfig,
  totalEntries,
  atLibraryLimit,
  selected,
  atEntryLimit,
  searchActive,
  searchTexts,
  filteredEntries,
  visibleEntries,
  duplicateEntry,
  entryDirty,
  baseLanguageOptions,
  hydrate,
  persist,
  setEnabled,
  showBuiltins,
  selectLibrary,
  startEntry,
  addLibrary,
  addBuiltin,
  patchLibrary,
  updateName,
  updateLanguage,
  updateDomains,
  metadataValue,
  editMetadata,
  saveMetadata,
  languageOptions,
  moveLibrary,
  deleteLibrary,
  editEntry,
  cancelEntry,
  saveEntry,
  deleteEntry,
  downloadLibrary,
  previewText,
  previewSource,
  previewTarget,
  previewUrl,
  preview,
  previewLibraries,
  importOpen,
  importMethod,
  importFileName,
  readingImportFile,
  importText,
  importFormat,
  acceptWarnings,
  fileError,
  importSaveError,
  importPreview,
  importSample,
  importErrors,
  canImport,
  invalidateFileRead,
  changeImportMethod,
  openImport,
  readImportFile,
  confirmImport,
} = useGlossaryStore(toRef(props, 'active'));

const ws = (key: GlossaryWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getGlossaryWorkspaceMessage(language.value, key, values);

const installedBuiltinCount = computed(() => buildInstalledBuiltinMap(libraries.value).size);
const EMPTY_PREVIEW: {terms: GlossaryTerm[]; conflicts: GlossaryConflict[]} = {terms: [], conflicts: []};
const EMPTY_PREVIEW_LIBRARIES: ReadonlyArray<{library: GlossaryLibrary; reason: string}> = [];
const EMPTY_IMPORT_PREVIEW: GlossaryImportPreview = {libraries: [], warnings: [], errors: [], totalEntries: 0, acceptedEntries: 0};
const EMPTY_ENTRIES: readonly GlossaryEntry[] = [];
const EMPTY_STRINGS: readonly string[] = [];

defineExpose({
  active,
  entryDrafts,
  metadataDrafts,
  latestConfig,
  searchTexts,
  entryDirty,
  hydrate,
  persist,
  saveMetadata,
});

function handleTabKeydown(event: KeyboardEvent): void {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  const nextTab = event.key === 'Home' ? 'libraries'
    : event.key === 'End' ? 'builtins'
      : activeTab.value === 'libraries' ? 'builtins' : 'libraries';
  activeTab.value = nextTab;
  const container = event.currentTarget as HTMLElement | null;
  container?.querySelector<HTMLButtonElement>(`[data-testid="glossary-tab-${nextTab}"]`)?.focus();
}
</script>
