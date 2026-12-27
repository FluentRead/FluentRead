<!--
 @file src/app/document-translation/components/DocumentAppearancePopover.vue
 文件职责：统一文档阅读器（PDF 与富文本 HTML/Markdown/TXT/TeX/ePub 及结构化视图）的 Aa 外观弹层，集中管理版式、主题、字体、字号/缩放、行距、段距与悬停对照高亮。
 主要内容：基于 --fr-* 令牌与同心圆角构建单层锚定浮层，恒定 font-weight: 500 切换选项，等宽数字显示百分比与间距值，支持捕获阶段 Escape 与外部指针关闭、高对比度与粗指针 44px 触控区。
 模块边界：仅通过受控 props 与 emits 同步外观偏好，不直接读写 localStorage 或修改 iframe/PDF DOM。
-->
<template>
  <div ref="wrapRef" class="fr-doc-appearance-wrap">
    <button
      ref="triggerRef"
      type="button"
      class="fr-doc-icon-btn fr-doc-aa-trigger"
      :class="{ 'is-active': open }"
      aria-haspopup="dialog"
      :aria-expanded="open"
      :aria-label="resolvedLabels.appearance"
      :title="resolvedLabels.appearance"
      data-testid="workspace-appearance-trigger"
      @click="open = !open"
    >
      <span class="fr-doc-aa-glyph" aria-hidden="true">Aa</span>
    </button>

    <div
      v-if="open"
      class="fr-doc-appearance-popover"
        role="dialog"
        :aria-label="resolvedLabels.appearance"
        data-testid="workspace-appearance-popover"
        @pointerdown.stop
      >
        <div v-if="isPdf" class="fr-doc-appearance-group">
          <span class="fr-doc-appearance-label">{{ resolvedLabels.presentation }}</span>
          <div class="fr-doc-appearance-seg" role="group" :aria-label="resolvedLabels.presentation">
            <button
              type="button"
              :class="{ selected: pdfPresentation === 'layout' }"
              :aria-pressed="pdfPresentation === 'layout'"
              @click="emit('update:pdfPresentation', 'layout')"
            >
              {{ resolvedLabels.pdfLayout }}
            </button>
            <button
              type="button"
              :class="{ selected: pdfPresentation === 'readable' }"
              :aria-pressed="pdfPresentation === 'readable'"
              @click="emit('update:pdfPresentation', 'readable')"
            >
              {{ resolvedLabels.pdfReflow }}
            </button>
          </div>
        </div>

        <div v-else-if="isRich && previewMode === 'bilingual'" class="fr-doc-appearance-group">
          <span class="fr-doc-appearance-label">{{ resolvedLabels.presentation }}</span>
          <div class="fr-doc-appearance-seg" role="group" :aria-label="resolvedLabels.presentation">
            <button
              type="button"
              :class="{ selected: richBilingualLayout === 'split' }"
              :aria-pressed="richBilingualLayout === 'split'"
              @click="emit('update:richBilingualLayout', 'split')"
            >
              {{ resolvedLabels.bilingualSplit }}
            </button>
            <button
              type="button"
              :class="{ selected: richBilingualLayout === 'stacked' }"
              :aria-pressed="richBilingualLayout === 'stacked'"
              @click="emit('update:richBilingualLayout', 'stacked')"
            >
              {{ resolvedLabels.bilingualStacked }}
            </button>
          </div>
        </div>

        <div class="fr-doc-appearance-group">
          <span class="fr-doc-appearance-label">{{ resolvedLabels.theme }}</span>
          <div class="fr-doc-theme-swatches" role="group" :aria-label="resolvedLabels.theme">
            <button
              v-for="item in themeChoices"
              :key="item.value"
              type="button"
              class="fr-doc-theme-chip"
              :class="{ selected: activeTheme === item.value }"
              :data-theme-swatch="item.value"
              :aria-pressed="activeTheme === item.value"
              @click="selectTheme(item.value)"
            >
              {{ item.label }}
            </button>
          </div>
        </div>

        <div class="fr-doc-appearance-group">
          <span class="fr-doc-appearance-label">{{ resolvedLabels.font }}</span>
          <div class="fr-doc-appearance-seg" role="group" :aria-label="resolvedLabels.font">
            <button
              type="button"
              :class="{ selected: activeFont === 'sans' }"
              :aria-pressed="activeFont === 'sans'"
              @click="selectFont('sans')"
            >
              {{ resolvedLabels.fontSans }}
            </button>
            <button
              type="button"
              :class="{ selected: activeFont === 'serif' }"
              :aria-pressed="activeFont === 'serif'"
              @click="selectFont('serif')"
            >
              {{ resolvedLabels.fontSerif }}
            </button>
          </div>
        </div>

        <div class="fr-doc-appearance-row">
          <span class="fr-doc-appearance-label">{{ isPdf ? resolvedLabels.textSize : resolvedLabels.zoom }}</span>
          <div class="fr-doc-stepper" role="group">
            <button
              type="button"
              :disabled="isPdf ? pdfTextScale <= 0.8 : readerScale <= 0.5"
              :aria-label="resolvedLabels.zoomOut"
              @click="stepSize(-1)"
            >
              −
            </button>
            <button
              type="button"
              class="fr-doc-stepper-value"
              :aria-label="resolvedLabels.resetZoom"
              @click="resetSize"
            >
              {{ Math.round((isPdf ? pdfTextScale : readerScale) * 100) }}%
            </button>
            <button
              type="button"
              :disabled="isPdf ? pdfTextScale >= 1.3 : readerScale >= 3"
              :aria-label="resolvedLabels.zoomIn"
              @click="stepSize(1)"
            >
              +
            </button>
          </div>
        </div>

        <template v-if="isPdf && pdfPresentation === 'readable'">
          <label class="fr-doc-appearance-range-row">
            <span class="fr-doc-appearance-label">{{ resolvedLabels.lineSpacing }}</span>
            <input
              type="range"
              min="1.3"
              max="2.2"
              step="0.1"
              :value="pdfLineSpacing"
              @input="emit('update:pdfLineSpacing', Number(($event.target as HTMLInputElement).value))"
            >
            <output>{{ pdfLineSpacing.toFixed(1) }}</output>
          </label>
          <label class="fr-doc-appearance-range-row">
            <span class="fr-doc-appearance-label">{{ resolvedLabels.paragraphSpacing }}</span>
            <input
              type="range"
              min="0.4"
              max="1.8"
              step="0.1"
              :value="pdfParagraphSpacing"
              @input="emit('update:pdfParagraphSpacing', Number(($event.target as HTMLInputElement).value))"
            >
            <output>{{ pdfParagraphSpacing.toFixed(1) }}</output>
          </label>
        </template>

        <label v-if="isPdf && pdfPresentation === 'layout' && previewMode !== 'source'" class="fr-doc-appearance-switch-row">
          <span class="fr-doc-appearance-label">{{ resolvedLabels.hoverHighlight }}</span>
          <input
            type="checkbox"
            class="fr-doc-switch-input"
            :checked="pdfHoverHighlight"
            @change="emit('update:pdfHoverHighlight', ($event.target as HTMLInputElement).checked)"
          >
        </label>
      </div>
  </div>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';

export interface DocumentAppearanceLabels {
  appearance: string;
  presentation: string;
  pdfLayout: string;
  pdfReflow: string;
  bilingualSplit: string;
  bilingualStacked: string;
  theme: string;
  themeAuto: string;
  themeLight: string;
  themeSepia: string;
  themeGreen: string;
  themeDark: string;
  font: string;
  fontSans: string;
  fontSerif: string;
  textSize: string;
  zoom: string;
  zoomOut: string;
  zoomIn: string;
  resetZoom: string;
  lineSpacing: string;
  paragraphSpacing: string;
  hoverHighlight: string;
}

const DEFAULT_LABELS: DocumentAppearanceLabels = {
  appearance: 'Appearance',
  presentation: 'Presentation',
  pdfLayout: 'Original layout',
  pdfReflow: 'Reflow',
  bilingualSplit: 'Side-by-side',
  bilingualStacked: 'Stacked',
  theme: 'Theme',
  themeAuto: 'Auto',
  themeLight: 'Light',
  themeSepia: 'Sepia',
  themeGreen: 'Mint',
  themeDark: 'Dark',
  font: 'Font',
  fontSans: 'Sans',
  fontSerif: 'Serif',
  textSize: 'Text size',
  zoom: 'Zoom',
  zoomOut: 'Zoom out',
  zoomIn: 'Zoom in',
  resetZoom: 'Reset zoom',
  lineSpacing: 'Line spacing',
  paragraphSpacing: 'Paragraph spacing',
  hoverHighlight: 'Hover highlight',
};

const props = withDefaults(defineProps<{
  isPdf: boolean;
  isRich: boolean;
  previewMode: 'source' | 'bilingual' | 'translated';
  richBilingualLayout: 'split' | 'stacked';
  richReadingTheme: 'auto' | 'light' | 'sepia' | 'green' | 'dark';
  richFontFamily: 'sans' | 'serif';
  readerScale: number;
  pdfPresentation?: 'layout' | 'readable';
  pdfReadingTheme?: 'auto' | 'light' | 'sepia' | 'green' | 'dark';
  pdfTextFont?: 'sans' | 'serif';
  pdfTextScale?: number;
  pdfLineSpacing?: number;
  pdfParagraphSpacing?: number;
  pdfHoverHighlight?: boolean;
  labels?: Partial<DocumentAppearanceLabels>;
}>(), {
  pdfPresentation: 'layout',
  pdfReadingTheme: 'auto',
  pdfTextFont: 'sans',
  pdfTextScale: 1,
  pdfLineSpacing: 1.6,
  pdfParagraphSpacing: 0.8,
  pdfHoverHighlight: true,
});

const emit = defineEmits<{
  (event: 'update:richBilingualLayout', value: 'split' | 'stacked'): void;
  (event: 'update:richReadingTheme', value: 'auto' | 'light' | 'sepia' | 'green' | 'dark'): void;
  (event: 'update:richFontFamily', value: 'sans' | 'serif'): void;
  (event: 'step-reader-zoom', delta: number): void;
  (event: 'reset-reader-zoom'): void;
  (event: 'update:pdfPresentation', value: 'layout' | 'readable'): void;
  (event: 'update:pdfReadingTheme', value: 'auto' | 'light' | 'sepia' | 'green' | 'dark'): void;
  (event: 'update:pdfTextFont', value: 'sans' | 'serif'): void;
  (event: 'update:pdfTextScale', value: number): void;
  (event: 'update:pdfLineSpacing', value: number): void;
  (event: 'update:pdfParagraphSpacing', value: number): void;
  (event: 'update:pdfHoverHighlight', value: boolean): void;
}>();

const open = ref(false);
const wrapRef = ref<HTMLElement | null>(null);
const triggerRef = ref<HTMLButtonElement | null>(null);

const resolvedLabels = computed<DocumentAppearanceLabels>(() => ({
  ...DEFAULT_LABELS,
  ...(props.labels ?? {}),
}));

const activeTheme = computed(() => (props.isPdf ? props.pdfReadingTheme : props.richReadingTheme));
const activeFont = computed(() => (props.isPdf ? props.pdfTextFont : props.richFontFamily));

const themeChoices = computed(() => [
  {value: 'auto' as const, label: resolvedLabels.value.themeAuto},
  {value: 'light' as const, label: resolvedLabels.value.themeLight},
  {value: 'sepia' as const, label: resolvedLabels.value.themeSepia},
  {value: 'green' as const, label: resolvedLabels.value.themeGreen},
  {value: 'dark' as const, label: resolvedLabels.value.themeDark},
]);

function selectTheme(value: 'auto' | 'light' | 'sepia' | 'green' | 'dark'): void {
  if (props.isPdf) emit('update:pdfReadingTheme', value);
  else emit('update:richReadingTheme', value);
}

function selectFont(value: 'sans' | 'serif'): void {
  if (props.isPdf) emit('update:pdfTextFont', value);
  else emit('update:richFontFamily', value);
}

function stepSize(direction: -1 | 1): void {
  if (props.isPdf) {
    const next = Math.max(0.8, Math.min(1.3, Math.round((props.pdfTextScale + direction * 0.05) * 100) / 100));
    emit('update:pdfTextScale', next);
  } else {
    emit('step-reader-zoom', direction);
  }
}

function resetSize(): void {
  if (props.isPdf) emit('update:pdfTextScale', 1);
  else emit('reset-reader-zoom');
}

function close(restoreFocus = false): void {
  open.value = false;
  if (restoreFocus) void nextTick(() => triggerRef.value?.focus?.());
}

function handleOutsidePointerDown(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (target && wrapRef.value?.contains(target)) return;
  close(false);
}

function handleKeydownCapture(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  close(true);
}

watch(open, (isOpen) => {
  if (isOpen) {
    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleKeydownCapture, true);
  } else {
    window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
    window.removeEventListener('keydown', handleKeydownCapture, true);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
  window.removeEventListener('keydown', handleKeydownCapture, true);
});
</script>

<style>
.fr-doc-appearance-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.fr-doc-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: var(--fr-radius-sm);
  background: transparent;
  color: var(--fr-color-muted);
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-icon-btn:hover,
.fr-doc-icon-btn.is-active {
  background: var(--fr-nav-hover);
  color: var(--fr-color-ink);
}

.fr-doc-aa-glyph {
  font-size: var(--fr-text-sm);
  font-weight: 500;
  letter-spacing: -0.02em;
}

.fr-doc-appearance-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 1100;
  width: 280px;
  max-width: calc(100vw - 24px);
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
  padding: var(--fr-space-3);
  border-radius: var(--fr-radius-lg);
  border: 1px solid var(--fr-border-subtle);
  background: var(--fr-surface-elevated);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-md);
}

.fr-doc-appearance-group {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
}

.fr-doc-appearance-label {
  font-size: var(--fr-text-xs);
  font-weight: 500;
  color: var(--fr-color-muted);
}

.fr-doc-appearance-seg {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-md);
  background: var(--fr-field-bg);
}

.fr-doc-appearance-seg button {
  min-height: 28px;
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

.fr-doc-appearance-seg button.selected {
  background: var(--fr-thumb-bg);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-thumb);
}

.fr-doc-theme-swatches {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: var(--fr-space-1);
}

.fr-doc-theme-chip {
  min-height: 28px;
  padding: 0 var(--fr-space-1);
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-sm);
  background: var(--fr-color-surface-soft);
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out), background-color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-theme-chip.selected {
  border-color: var(--fr-color-brand);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-on-soft);
}

.fr-doc-appearance-row,
.fr-doc-appearance-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
}

.fr-doc-stepper {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-md);
  background: var(--fr-field-bg);
}

.fr-doc-stepper button {
  min-width: 28px;
  height: 26px;
  padding: 0 var(--fr-space-2);
  border: 0;
  border-radius: var(--fr-radius-xs);
  background: transparent;
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.fr-doc-stepper button:hover:not(:disabled) {
  background: var(--fr-thumb-bg);
}

.fr-doc-stepper button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.fr-doc-stepper-value {
  min-width: 48px;
  font-size: var(--fr-text-xs);
}

.fr-doc-appearance-range-row {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr) 32px;
  align-items: center;
  gap: var(--fr-space-2);
}

.fr-doc-appearance-range-row input {
  width: 100%;
  accent-color: var(--fr-color-brand);
}

.fr-doc-appearance-range-row output {
  text-align: right;
  font-size: var(--fr-text-xs);
  font-variant-numeric: tabular-nums;
  color: var(--fr-color-muted);
}

.fr-doc-appearance-seg button:focus-visible,
.fr-doc-theme-chip:focus-visible,
.fr-doc-stepper button:focus-visible,
.fr-doc-appearance-range-row input:focus-visible,
.fr-doc-appearance-switch-row .fr-doc-switch-input:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

.fr-doc-appearance-popover {
  animation: fr-doc-pop-in var(--fr-duration-fast) var(--fr-ease-out);
  transform-origin: top right;
}
@media (prefers-reduced-motion:reduce){.fr-doc-appearance-popover,.fr-doc-appearance-seg button,.fr-doc-theme-chip{animation:none!important;transition:none!important}}
:root[data-reduced-motion="true"] .fr-doc-appearance-popover,
:root[data-reduced-motion="true"] .fr-doc-appearance-seg button,
:root[data-reduced-motion="true"] .fr-doc-theme-chip{animation:none!important;transition:none!important}
</style>
