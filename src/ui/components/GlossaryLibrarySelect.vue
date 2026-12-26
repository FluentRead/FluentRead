<!--
 * @file src/ui/components/GlossaryLibrarySelect.vue
 * 文件职责：为快捷方案、文档和字幕提供一致且零 Element Plus 依赖的术语库选择控件。
 * 主要内容：使用 UiSelectLite 在跟随全局、不使用和指定词库之间切换，展示可用词库及总开关状态；允许页面替换模式控件与外置说明，按当前 props 拒绝停用、过期与重复事件，共享同一套受控选库行为。
 * 模块边界：不读写配置、不执行翻译或联网；词库范围和服务支持由领域解析器及翻译服务负责。
 -->
<template>
  <div class="glossary-library-select" data-testid="glossary-library-select">
    <span v-if="showCopy" class="glossary-select-label">{{ t('glossary.title') }}</span>
    <slot name="mode-control" :mode="mode" :change-mode="changeMode">
      <UiSelectLite
        :model-value="mode"
        :options="modeOptions"
        :disabled="disabled"
        :wrap-label="false"
        :aria-label="t('glossary.mode')"
        @update:model-value="changeMode"
      />
    </slot>
    <fieldset
      v-if="mode === 'selected'"
      :disabled="disabled"
      :aria-label="t('glossary.selection')"
    >
      <label v-for="library in libraries" :key="library.id">
        <input type="checkbox" :checked="modelValue?.includes(library.id)" @change="toggleLibrary(library.id, ($event.target as HTMLInputElement).checked)" />
        <span>{{ library.name }}</span>
      </label>
    </fieldset>
    <template v-if="showCopy">
      <small v-if="!enabled">{{ t('glossary.disabledHint') }}</small>
      <small v-else-if="unsupported">{{ t('glossary.unsupportedHint') }}</small>
      <small v-else>{{ t('glossary.scopeHint') }}</small>
    </template>
  </div>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import UiSelectLite, {type UiSelectLiteOption} from '@/src/ui/components/UiSelectLite.vue';
import type {GlossaryLibrary} from '@/src/core/glossary';
import {useUiI18n} from '@/src/ui/i18n';

const props = withDefaults(defineProps<{
  modelValue: string[] | null | undefined;
  libraries: readonly GlossaryLibrary[];
  enabled: boolean;
  unsupported?: boolean;
  disabled?: boolean;
  showCopy?: boolean;
}>(), {showCopy: true});
const emit = defineEmits<{'update:modelValue': [value: string[] | null]}>();
const {t, translateLegacy: translateControlLabel} = useUiI18n();
const mode = computed(() => props.modelValue == null ? 'inherit' : props.modelValue.length ? 'selected' : 'none');
const modeOptions = computed<UiSelectLiteOption[]>(() => [
  {value: 'inherit', label: translateControlLabel(t('glossary.inherit'))},
  {value: 'none', label: translateControlLabel(t('glossary.none'))},
  {value: 'selected', label: translateControlLabel(t('glossary.choose')), disabled: !props.libraries.length},
]);
function changeMode(value: string): void {
  if (props.disabled || value === mode.value || !['inherit', 'none', 'selected'].includes(value)) return;
  if (value === 'selected' && !props.libraries.length) return;
  emit('update:modelValue', value === 'inherit' ? null : value === 'selected' && props.libraries.length
    ? [props.libraries[0].id] : []);
}
function toggleLibrary(id: string, checked: boolean): void {
  // 事件可能在父级停用、切换模式或移除词库之后才送达，必须重新校验当前 props。
  if (props.disabled || mode.value !== 'selected' || !props.libraries.some(library => library.id === id)) return;
  const ids = new Set(props.modelValue);
  if (ids.has(id) === checked) return;
  if (checked) ids.add(id);
  else ids.delete(id);
  emit('update:modelValue', [...ids]);
}
</script>

<style scoped>
.glossary-library-select { display: flex; width: 100%; min-width: 0; flex-direction: column; gap: 8px; }
.glossary-select-label { font-size: var(--fr-text-sm, 12px); color: var(--ink, var(--fr-color-ink)); font-weight: 500; }
.glossary-library-select small { font-size: var(--fr-text-xs, 11px); line-height: 1.5; color: var(--muted, var(--fr-color-muted)); }
.glossary-library-select select {
  width: 100%;
  min-width: 0;
  min-height: 36px;
  padding: 6px 10px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--fr-color-surface, var(--surface));
  color: var(--fr-color-ink, var(--ink));
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
}
.glossary-library-select fieldset {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  max-height: 150px;
  overflow-y: auto;
  margin: 0;
  padding: 8px;
  border: 1px solid var(--fr-color-line, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
}
.glossary-library-select label { display: flex; align-items: start; gap: 8px; font-size: var(--fr-text-sm, 12px); overflow-wrap: anywhere; }
.glossary-library-select input { flex-shrink: 0; accent-color: var(--fr-color-brand-action, var(--brand)); }
.glossary-library-select select:focus-visible,
.glossary-library-select input:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: 2px;
}
.glossary-library-select select:disabled,
.glossary-library-select fieldset:disabled { opacity: 0.6; }
@media (forced-colors: active) {
  .glossary-library-select select,
  .glossary-library-select fieldset {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }
  .glossary-library-select select:focus-visible,
  .glossary-library-select input:focus-visible { outline: 2px solid Highlight; }
}
@media (any-pointer: coarse) {
  .glossary-library-select label { min-height: 36px; align-items: center; }
  .glossary-library-select select { min-height: 44px; font-size: 16px; }
}
</style>
