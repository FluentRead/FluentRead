<!--
 * @file src/ui/components/FrThemeToggle.vue
 * 文件职责：提供带日/月月牙遮罩形态变形与 8 条光线旋转动画的主题切换按钮，并联动 View Transitions API 圆形扩散揭示新外观。
 * 主要内容：单击始终在当前生效的浅色/深色之间即时翻转以给予明确视觉反馈，按住 Shift 或 Alt 点击重置为跟随系统 auto 模式；auto 状态下显示低调指示圆点，内置国际化 aria-label / title 提示与四维无障碍样式（焦点环、降动效、高对比、粗指针）。
 * 模块边界：仅派发 toggle 与 update:mode 事件（'light' | 'dark' | 'auto'），不直接修改存储或主题根节点属性，由宿主页面执行实际主题切换逻辑。
 -->
<template>
  <button
    ref="buttonEl"
    type="button"
    class="fr-theme-toggle"
    :class="[`is-${size}`, { 'is-dark': isDark, 'is-auto': mode === 'auto' }]"
    :aria-label="computedLabel"
    :aria-pressed="isDark"
    :title="computedTitle"
    :data-theme-mode="mode"
    @click="handleClick"
  >
    <svg
      class="fr-theme-icon"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <mask :id="maskId">
        <rect x="0" y="0" width="24" height="24" fill="white" />
        <circle
          class="fr-theme-cutout"
          :cx="isDark ? 16 : 26"
          :cy="isDark ? 8 : 2"
          r="7"
          fill="black"
        />
      </mask>
      <circle
        class="fr-theme-core"
        cx="12"
        cy="12"
        :r="isDark ? 8.5 : 5"
        fill="currentColor"
        :mask="`url(#${maskId})`"
      />
      <g class="fr-theme-rays" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">
        <line
          v-for="(ray, index) in THEME_SUN_RAYS"
          :key="index"
          :x1="ray.x1"
          :y1="ray.y1"
          :x2="ray.x2"
          :y2="ray.y2"
        />
      </g>
    </svg>
    <span
      v-if="showAutoDot && mode === 'auto'"
      class="fr-theme-auto-dot"
      aria-hidden="true"
    />
  </button>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { triggerThemeViewTransition } from '@/src/ui/motion';
import { useUiI18n } from '@/src/ui/i18n/useUiI18n';

export type ThemeToggleMode = 'auto' | 'light' | 'dark';
export type ThemeToggleSize = 'sm' | 'md';

const THEME_SUN_RAYS = [
  { x1: '12', y1: '2.2', x2: '12', y2: '4.4' },
  { x1: '12', y1: '19.6', x2: '12', y2: '21.8' },
  { x1: '2.2', y1: '12', x2: '4.4', y2: '12' },
  { x1: '19.6', y1: '12', x2: '21.8', y2: '12' },
  { x1: '5.07', y1: '5.07', x2: '6.63', y2: '6.63' },
  { x1: '17.37', y1: '17.37', x2: '18.93', y2: '18.93' },
  { x1: '5.07', y1: '18.93', x2: '6.63', y2: '17.37' },
  { x1: '17.37', y1: '6.63', x2: '18.93', y2: '5.07' },
] as const;

let maskCounter = 0;

const props = withDefaults(defineProps<{
  mode?: ThemeToggleMode;
  isDark: boolean;
  size?: ThemeToggleSize;
  label?: string;
  showAutoDot?: boolean;
}>(), {
  mode: 'light',
  size: 'md',
  showAutoDot: true,
});

const emit = defineEmits<{
  toggle: [nextMode: ThemeToggleMode];
  'update:mode': [nextMode: ThemeToggleMode];
}>();

const { t } = useUiI18n();
const buttonEl = ref<HTMLButtonElement | null>(null);
const maskId = `fr-theme-mask-${++maskCounter}`;

const computedLabel = computed(() => {
  if (props.label) return props.label;
  return props.isDark
    ? t('uiCraft.theme.switchToLight')
    : t('uiCraft.theme.switchToDark');
});

const computedTitle = computed(() => {
  const autoSuffix = props.mode === 'auto' ? ` (${t('uiCraft.theme.autoBadge')})` : '';
  return `${computedLabel.value}${autoSuffix} · ${t('uiCraft.theme.resetAutoHint')}`;
});

const handleClick = (event: MouseEvent) => {
  const nextMode: ThemeToggleMode =
    event.shiftKey || event.altKey ? 'auto' : props.isDark ? 'light' : 'dark';
  const hasPointerOrigin = event.clientX !== 0 || event.clientY !== 0;

  void triggerThemeViewTransition({
    origin: hasPointerOrigin ? { x: event.clientX, y: event.clientY } : null,
    sourceEl: buttonEl.value,
    update: () => {
      emit('update:mode', nextMode);
      emit('toggle', nextMode);
    },
  });
};
</script>

<style scoped>
.fr-theme-toggle {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  border-radius: var(--fr-radius-sm, 8px);
  background-color: var(--fr-color-surface);
  color: var(--fr-color-ink);
  cursor: pointer;
  transition:
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-micro, 90ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.fr-theme-toggle.is-sm {
  width: 28px;
  height: 28px;
}

.fr-theme-toggle:hover {
  background-color: var(--fr-color-surface-hover);
  border-color: var(--fr-color-line-strong);
}

.fr-theme-toggle:active {
  transform: scale(0.95);
}

.fr-theme-toggle:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: 2px;
}

.fr-theme-icon {
  width: 17px;
  height: 17px;
  overflow: visible;
  transform: rotate(0deg);
  transition: transform var(--fr-duration-normal, 220ms) var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
}

.fr-theme-toggle.is-sm .fr-theme-icon {
  width: 15px;
  height: 15px;
}

.fr-theme-toggle.is-dark .fr-theme-icon {
  transform: rotate(-28deg);
}

.fr-theme-cutout,
.fr-theme-core {
  transition: transform var(--fr-duration-normal, 220ms) var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
}

.fr-theme-rays {
  transform-origin: 12px 12px;
  opacity: 1;
  transform: scale(1) rotate(0deg);
  transition:
    opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--fr-duration-normal, 220ms) var(--fr-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
}

.fr-theme-toggle.is-dark .fr-theme-rays {
  opacity: 0;
  transform: scale(0.55) rotate(45deg);
}

.fr-theme-auto-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: var(--fr-radius-full, 9999px);
  background-color: var(--fr-color-brand);
  pointer-events: none;
}

.fr-theme-toggle.is-sm .fr-theme-auto-dot {
  top: 3px;
  right: 3px;
  width: 4px;
  height: 4px;
}

@media (any-pointer: coarse) {
  .fr-theme-toggle,
  .fr-theme-toggle.is-sm {
    min-width: 44px;
    min-height: 44px;
  }
}

@media (forced-colors: active) {
  .fr-theme-toggle {
    border-color: ButtonText;
    color: ButtonText;
    background-color: ButtonFace;
  }
  .fr-theme-auto-dot {
    background-color: Highlight;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-theme-toggle,
  .fr-theme-icon,
  .fr-theme-cutout,
  .fr-theme-core,
  .fr-theme-rays {
    transition: none;
  }
  .fr-theme-toggle:active {
    transform: none;
  }
}

:root[data-reduced-motion="true"] .fr-theme-toggle,
:root[data-reduced-motion="true"] .fr-theme-icon,
:root[data-reduced-motion="true"] .fr-theme-cutout,
:root[data-reduced-motion="true"] .fr-theme-core,
:root[data-reduced-motion="true"] .fr-theme-rays,
:host([data-reduced-motion="true"]) .fr-theme-toggle,
:host([data-reduced-motion="true"]) .fr-theme-icon,
:host([data-reduced-motion="true"]) .fr-theme-cutout,
:host([data-reduced-motion="true"]) .fr-theme-core,
:host([data-reduced-motion="true"]) .fr-theme-rays {
  transition: none;
}

:root[data-reduced-motion="true"] .fr-theme-toggle:active,
:host([data-reduced-motion="true"]) .fr-theme-toggle:active {
  transform: none;
}
</style>
