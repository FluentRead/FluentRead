<!--
 @file src/app/document-translation/components/DocumentExportMenu.vue
 文件职责：渲染文档工作台导出下拉菜单（双语版、仅译文版、原文、离线双语快照、PDF 排版与画质快捷预设及完整导出设置入口）。
 主要内容：遵循同心圆角（12px 外框 + 4px 内距 + 8px 菜单项）与 --fr-* 语义令牌，支持 Escape 关闭、键盘可达与触屏 44px 命中区。
 模块边界：无状态受控菜单组件，仅发出导出意图与预设切换事件，不触发真实下载或二进制编码。
-->
<template>
  <div
    id="document-download-menu"
    class="fr-doc-export-menu"
    role="menu"
    data-testid="download-split-menu"
    @keydown.esc.stop.prevent="emit('close')"
  >
    <button
      type="button"
      role="menuitem"
      class="fr-doc-menu-item"
      data-testid="download-menu-bilingual"
      :disabled="!canDirectExport"
      @click="emit('direct-download', 'bilingual')"
    >
      <span>{{ labels.bilingual }}</span>
      <span class="fr-doc-menu-badge">{{ labels.defaultBadge }}</span>
    </button>
    <button
      type="button"
      role="menuitem"
      class="fr-doc-menu-item"
      data-testid="download-menu-translated"
      :disabled="!canDirectExport"
      @click="emit('direct-download', 'translated')"
    >
      <span>{{ labels.translatedOnly }}</span>
    </button>
    <button
      v-if="showOriginalOption"
      type="button"
      role="menuitem"
      class="fr-doc-menu-item"
      data-testid="download-menu-original"
      @click="emit('download-original')"
    >
      <span>{{ labels.originalFile }}</span>
    </button>
    <button
      type="button"
      role="menuitem"
      class="fr-doc-menu-item"
      data-testid="download-menu-archive"
      :disabled="disabled"
      @click="emit('export-archive')"
    >
      <span>{{ labels.archiveSnapshot }}</span>
    </button>

    <template v-if="showPdfOptions">
      <div class="fr-doc-menu-sep" role="separator" />
      <div class="fr-doc-menu-section">
        <span class="fr-doc-menu-heading">{{ labels.pdfPresentationHeading }}</span>
        <div class="fr-doc-menu-pills is-2" role="group" :aria-label="labels.pdfPresentationHeading">
          <button
            type="button"
            class="fr-doc-menu-pill"
            :class="{ selected: pdfPresentation === 'layout' }"
            :aria-pressed="pdfPresentation === 'layout'"
            :disabled="disabled"
            data-testid="download-menu-presentation-layout"
            @click="emit('update:pdfPresentation', 'layout')"
          >
            {{ labels.layoutOriginal }}
          </button>
          <button
            type="button"
            class="fr-doc-menu-pill"
            :class="{ selected: pdfPresentation === 'readable' }"
            :aria-pressed="pdfPresentation === 'readable'"
            :disabled="disabled"
            data-testid="download-menu-presentation-readable"
            @click="emit('update:pdfPresentation', 'readable')"
          >
            {{ labels.layoutReadable }}
          </button>
        </div>
      </div>

      <div class="fr-doc-menu-section">
        <span class="fr-doc-menu-heading">{{ labels.pdfQualityHeading }}</span>
        <div class="fr-doc-menu-pills is-3" role="group" :aria-label="labels.pdfQualityHeading">
          <button
            v-for="preset in qualityPresets"
            :key="preset.value"
            type="button"
            class="fr-doc-menu-pill"
            :class="{ selected: pdfQualityPreset === preset.value }"
            :aria-pressed="pdfQualityPreset === preset.value"
            :disabled="disabled"
            :data-testid="`download-menu-quality-${preset.value}`"
            @click="emit('update:pdfQualityPreset', preset.value)"
          >
            {{ preset.label }}
          </button>
        </div>
      </div>
    </template>

    <div class="fr-doc-menu-sep" role="separator" />
    <button
      type="button"
      role="menuitem"
      class="fr-doc-menu-item is-subtle"
      data-testid="download-menu-more"
      @click="emit('more-options')"
    >
      <span>{{ labels.moreOptions }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
export interface DocumentExportMenuLabels {
  bilingual: string;
  defaultBadge: string;
  translatedOnly: string;
  originalFile: string;
  archiveSnapshot: string;
  pdfPresentationHeading: string;
  pdfQualityHeading: string;
  layoutOriginal: string;
  layoutReadable: string;
  moreOptions: string;
}

defineProps<{
  canDirectExport: boolean;
  showOriginalOption: boolean;
  showPdfOptions: boolean;
  disabled: boolean;
  pdfPresentation: 'layout' | 'readable';
  pdfQualityPreset: string;
  qualityPresets: ReadonlyArray<{value: string; label: string}>;
  labels: DocumentExportMenuLabels;
}>();

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'direct-download', mode: 'bilingual' | 'translated'): void;
  (event: 'download-original'): void;
  (event: 'export-archive'): void;
  (event: 'update:pdfPresentation', value: 'layout' | 'readable'): void;
  (event: 'update:pdfQualityPreset', value: string): void;
  (event: 'more-options'): void;
}>();
</script>

<style scoped>
.fr-doc-export-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 1100;
  min-width: 244px;
  max-width: min(300px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--fr-space-1);
  border-radius: var(--fr-radius-lg);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-surface-elevated);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-md);
}

.fr-doc-menu-item {
  width: 100%;
  min-height: 32px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  padding: 0 var(--fr-space-3);
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-menu-item:hover:not(:disabled) {
  background: var(--fr-color-surface-hover);
}

.fr-doc-menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fr-doc-menu-item.is-subtle {
  color: var(--fr-color-muted);
}

.fr-doc-menu-badge {
  padding: 1px 6px;
  border-radius: var(--fr-radius-xs);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
}

.fr-doc-menu-sep {
  height: 1px;
  margin: var(--fr-space-1) var(--fr-space-2);
  background: var(--fr-border-subtle);
}

.fr-doc-menu-section {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  padding: var(--fr-space-1) var(--fr-space-2);
}

.fr-doc-menu-heading {
  font-size: var(--fr-text-xs);
  font-weight: 500;
  color: var(--fr-color-muted);
}

.fr-doc-menu-pills {
  display: grid;
  gap: 2px;
  padding: 2px;
  border-radius: var(--fr-radius-sm);
  background: var(--fr-field-bg);
}

.fr-doc-menu-pills.is-2 {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.fr-doc-menu-pills.is-3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.fr-doc-menu-pill {
  min-height: 26px;
  padding: 0 var(--fr-space-2);
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-menu-pill.selected {
  background: var(--fr-thumb-bg);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-thumb);
}

.fr-doc-menu-pill:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fr-doc-menu-item:focus-visible,
.fr-doc-menu-pill:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: -2px;
}

@media (prefers-reduced-motion: reduce) {
  .fr-doc-export-menu * {
    transition-duration: 0.01ms !important;
  }
}

:root[data-reduced-motion="true"] .fr-doc-export-menu * {
  transition-duration: 0.01ms !important;
}

@media (forced-colors: active) {
  .fr-doc-export-menu {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }
}

@media (any-pointer: coarse) {
  .fr-doc-menu-item,
  .fr-doc-menu-pill {
    min-height: 44px;
  }
}
</style>
