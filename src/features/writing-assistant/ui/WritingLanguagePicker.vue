<!--
 * @file src/features/writing-assistant/ui/WritingLanguagePicker.vue
 * 文件职责：以轻量内联下拉菜单形式提供本次写作会话的输出语言选择，支持搜索过滤、视口自适应翻转与完整键盘导航。
 * 主要内容：挂载后自动聚焦搜索框并监听视口尺寸与滚动以按 visualViewport 可用空间自动向上翻转或择宽对齐避免窄屏截断，支持 ArrowDown/ArrowUp/Home/End/Enter/Escape 键盘导航与输入法合成态保护，展示跟随目标语言及完整语言目录，选择后仅发出会话语言事件而不主动修改全局配置。
 * 模块边界：纯受控下拉选择组件，不保存配置、不调用翻译或写作服务，也不修改宿主页面滚动。
 -->
<template>
  <div
    ref="dropdownEl"
    class="writing-language-dropdown"
    :class="{'is-flip-up': resolvedFlipUp, 'is-align-left': alignLeft}"
    @keydown="handleKeydown"
  >
    <div class="writing-language-search-wrap">
      <input
        ref="searchInput"
        v-model="search"
        type="search"
        class="writing-lang-search"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded="true"
        :aria-controls="listboxId"
        :aria-activedescendant="activeOptionId"
        :aria-label="t('inputWriting.writing.searchLanguage')"
        :placeholder="t('inputWriting.writing.searchLanguage')"
        autocomplete="off"
        data-1p-ignore="true"
        data-lpignore="true"
      />
    </div>
    <div
      :id="listboxId"
      ref="listbox"
      class="writing-language-options"
      role="listbox"
      :aria-label="t(reference ? 'inputWriting.writing.referenceLanguageLabel' : 'inputWriting.writing.outputLanguage')"
    >
      <button
        v-for="(item, index) in filtered"
        :id="optionId(item.value)"
        :key="item.value"
        type="button"
        tabindex="-1"
        role="option"
        :disabled="disabled"
        :aria-selected="modelValue === item.value"
        :data-active="index === activeIndex ? 'true' : undefined"
        @mouseenter="activeIndex = index"
        @click="selectValue(item.value)"
      >
        <span class="writing-language-name">
          <span>{{ item.label }}</span>
          <small v-if="item.value === 'target' || item.value === 'ui'">{{ targetLabel }}</small>
        </span>
        <Check v-if="modelValue === item.value" class="writing-language-check" />
      </button>
      <p v-if="!filtered.length" class="writing-language-empty">—</p>
    </div>
  </div>
</template>
<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import {Check} from '@element-plus/icons-vue';
import {WRITING_LANGUAGES} from '@/src/core/config/writing';
import {useUiI18n} from '@/src/ui/i18n';

const props = withDefaults(defineProps<{
  modelValue: string;
  targetLabel: string;
  disabled?: boolean;
  reference?: boolean;
  flipUp?: boolean;
}>(), {
  flipUp: undefined,
});
const emit = defineEmits<{select: [value: string]; cancel: []}>();

const {t, translateLegacy} = useUiI18n();
const search = ref('');
const dropdownEl = ref<HTMLElement>();
const searchInput = ref<HTMLInputElement>();
const listbox = ref<HTMLElement>();
const activeIndex = ref(0);
const resolvedFlipUp = ref(Boolean(props.flipUp));
const alignLeft = ref(false);
const listboxId = 'fr-writing-language-listbox';

const choices = computed(() => props.reference
  ? [
      {value: 'off', label: t('inputWriting.writing.referenceOff')},
      {value: 'ui', label: t('inputWriting.writing.referenceUi')},
      ...WRITING_LANGUAGES.filter(item => item.value !== 'target').map(item => ({value: item.value, label: translateLegacy(item.label)})),
    ]
  : WRITING_LANGUAGES.map(item => ({value: item.value, label: translateLegacy(item.label)})));

const filtered = computed(() => {
  const query = search.value.trim().toLowerCase();
  if (!query) return choices.value;
  return choices.value.filter(item => {
    const raw = WRITING_LANGUAGES.find(entry => entry.value === item.value)?.label ?? item.label;
    const extra = item.value === 'target' || item.value === 'ui' ? props.targetLabel : '';
    return `${item.label} ${raw} ${item.value} ${extra}`.toLowerCase().includes(query);
  });
});

function optionId(value: string) {
  return `fr-writing-lang-opt-${value}`;
}

const activeOptionId = computed(() => {
  const active = filtered.value[activeIndex.value];
  return active ? optionId(active.value) : undefined;
});

function updatePlacement() {
  const parent = dropdownEl.value?.parentElement;
  if (!parent) return;
  const parentRect = parent.getBoundingClientRect();
  const viewport = window.visualViewport;
  const vpLeft = viewport?.offsetLeft ?? 0;
  const vpTop = viewport?.offsetTop ?? 0;
  const vpWidth = viewport?.width ?? (document.documentElement.clientWidth || window.innerWidth);
  const vpHeight = viewport?.height ?? (document.documentElement.clientHeight || window.innerHeight);
  const spaceBelow = vpTop + vpHeight - parentRect.bottom;
  const spaceAbove = parentRect.top - vpTop;
  resolvedFlipUp.value = props.flipUp ?? (spaceBelow < 280 && spaceAbove > spaceBelow);
  const spaceLeft = parentRect.right - vpLeft;
  const spaceRight = vpLeft + vpWidth - parentRect.left;
  alignLeft.value = spaceLeft < 264 && spaceRight >= spaceLeft;
}

function syncActiveToSelected() {
  const selectedIdx = filtered.value.findIndex(item => item.value === props.modelValue);
  activeIndex.value = selectedIdx >= 0 ? selectedIdx : 0;
}

function scrollActiveIntoView() {
  const active = filtered.value[activeIndex.value];
  if (!active) return;
  const target = listbox.value?.querySelector<HTMLElement>(`[id="${optionId(active.value)}"]`);
  target?.scrollIntoView?.({block: 'nearest'});
}

function selectValue(value: string) {
  if (props.disabled) return;
  emit('select', value);
}

function handleKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    emit('cancel');
    return;
  }
  const total = filtered.value.length;
  if (!total) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % total;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + total) % total;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (event.key === 'Home') {
    event.preventDefault();
    activeIndex.value = 0;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (event.key === 'End') {
    event.preventDefault();
    activeIndex.value = total - 1;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    event.stopPropagation();
    selectValue(filtered.value[activeIndex.value].value);
  }
}

watch(search, () => {
  if (activeIndex.value >= filtered.value.length) activeIndex.value = 0;
});

watch(() => [props.modelValue, props.reference], syncActiveToSelected, {immediate: true});
watch(() => props.flipUp, updatePlacement);

const placementAbort = new AbortController();

onMounted(() => {
  syncActiveToSelected();
  updatePlacement();
  const {signal} = placementAbort;
  window.addEventListener('resize', updatePlacement, {passive: true, signal});
  window.addEventListener('scroll', updatePlacement, {capture: true, passive: true, signal});
  window.visualViewport?.addEventListener('resize', updatePlacement, {passive: true, signal});
  window.visualViewport?.addEventListener('scroll', updatePlacement, {passive: true, signal});
  void nextTick(() => searchInput.value?.focus({preventScroll: true}));
});

onBeforeUnmount(() => {
  placementAbort.abort();
});
</script>
<style scoped>
.writing-language-dropdown {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 25;
  width: 248px;
  max-width: min(248px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  background: var(--w-popover-bg, var(--w-bg));
  color: var(--w-ink);
  border: 1px solid var(--w-popover-border, var(--w-line));
  border-radius: 12px;
  box-shadow: var(--w-popover-shadow, 0 10px 28px rgba(15, 23, 42, 0.16));
  overflow: hidden;
}
.writing-language-dropdown.is-flip-up {
  top: auto;
  bottom: calc(100% + 6px);
}
.writing-language-dropdown.is-align-left {
  right: auto;
  left: 0;
}
.writing-language-search-wrap {
  padding: 8px;
  border-bottom: 1px solid var(--w-line);
}
.writing-language-search-wrap input {
  display: block;
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--w-line);
  border-radius: 8px;
  background: var(--w-soft);
  color: var(--w-ink);
  padding: 6px 9px;
  font-size: 12.5px;
  line-height: 1.4;
  outline: none;
  transition: border-color 0.12s ease;
}
.writing-language-search-wrap input::placeholder {
  color: var(--w-muted);
}
.writing-language-search-wrap input:focus-visible {
  border-color: var(--w-brand-accent, var(--w-brand));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--w-brand-accent, var(--w-brand)) 18%, transparent);
  outline: none;
}
.writing-language-options {
  max-height: 224px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.writing-language-options button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--w-ink);
  font-size: 12.5px;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.1s ease, color 0.1s ease;
}
.writing-language-options button[data-active='true'],
.writing-language-options button:hover {
  background: var(--w-hover, var(--w-soft));
}
.writing-language-options button[aria-selected='true'] {
  color: var(--w-brand-accent, var(--w-brand));
  background: var(--w-brand-soft);
}
.writing-language-options button[aria-selected='true'][data-active='true'] {
  box-shadow: inset 0 0 0 1.5px var(--w-brand-accent, var(--w-brand));
}
.writing-language-name {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.writing-language-name > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.writing-language-name small {
  font-size: 11px;
  font-weight: 400;
  color: var(--w-muted);
  flex-shrink: 0;
}
.writing-language-check {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.writing-language-empty {
  margin: 0;
  padding: 12px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--w-muted);
}
@media (prefers-reduced-motion: reduce) {
  .writing-language-search-wrap input,
  .writing-language-options button {
    transition: none;
  }
}
:root[data-reduced-motion="true"] :is(.writing-language-search-wrap input, .writing-language-options button),
:host([data-reduced-motion="true"]) :is(.writing-language-search-wrap input, .writing-language-options button) {
  transition: none;
}
</style>
