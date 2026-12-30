<!--
 * @file src/ui/components/FrMorphIcon.vue
 * 文件职责：为复制、显隐、播放、折叠箭头与置顶五组常用语义状态切换提供 GPU 合成层形变过渡图标原语，替代生硬的图标瞬切。
 * 主要内容：基于常量 SVG 图元描述数组通过 v-for 渲染（避免 Vue createStaticVNode 在无 insertStaticContent 的自定义渲染器测试中报错），在 copy↔check、eye↔eye-off、play↔pause、chevron-right↔down 与 pin↔unpin 之间执行 160ms transform + opacity 弹性过渡，内置双重减少动效与 forced-colors 高对比守卫。
 * 模块边界：无业务语义的装饰性图标原语（aria-hidden="true"），不绑定事件监听、不读取配置存储或触发网络请求；无障碍标签与点击行为由宿主按钮负责。
 -->
<template>
  <svg
    class="fr-morph-icon"
    :class="[`is-${name}`, { 'is-active': active }]"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    :data-icon-name="name"
    :data-active="active ? 'true' : 'false'"
    aria-hidden="true"
  >
    <g
      v-for="(layer, layerIndex) in layers"
      :key="`${name}-${layerIndex}`"
      class="fr-morph-layer"
      :class="layer.roleClass"
    >
      <path
        v-for="(d, idx) in layer.paths"
        :key="`p-${idx}`"
        :d="d"
      />
      <rect
        v-for="(rect, idx) in layer.rects"
        :key="`r-${idx}`"
        :x="rect.x"
        :y="rect.y"
        :width="rect.width"
        :height="rect.height"
        :rx="rect.rx"
        :ry="rect.ry"
      />
      <circle
        v-for="(circle, idx) in layer.circles"
        :key="`c-${idx}`"
        :cx="circle.cx"
        :cy="circle.cy"
        :r="circle.r"
      />
      <line
        v-for="(line, idx) in layer.lines"
        :key="`l-${idx}`"
        :x1="line.x1"
        :y1="line.y1"
        :x2="line.x2"
        :y2="line.y2"
      />
    </g>
  </svg>
</template>

<script setup lang="ts">
import { computed } from 'vue';

export type MorphIconName = 'copy' | 'eye' | 'play' | 'chevron' | 'pin';

interface SvgLayerDescriptor {
  roleClass: 'is-base' | 'is-alt' | 'is-single';
  paths: readonly string[];
  rects: readonly { x: number; y: number; width: number; height: number; rx?: number; ry?: number }[];
  circles: readonly { cx: number; cy: number; r: number }[];
  lines: readonly { x1: number; y1: number; x2: number; y2: number }[];
}

const ICON_LAYERS: Readonly<Record<MorphIconName, readonly SvgLayerDescriptor[]>> = {
  copy: [
    {
      roleClass: 'is-base',
      paths: ['M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'],
      rects: [{ x: 9, y: 9, width: 13, height: 13, rx: 2, ry: 2 }],
      circles: [],
      lines: [],
    },
    {
      roleClass: 'is-alt',
      paths: ['M20 6 9 17l-5-5'],
      rects: [],
      circles: [],
      lines: [],
    },
  ],
  eye: [
    {
      roleClass: 'is-single',
      paths: ['M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0'],
      rects: [],
      circles: [{ cx: 12, cy: 12, r: 3 }],
      lines: [],
    },
    {
      roleClass: 'is-alt',
      paths: [],
      rects: [],
      circles: [],
      lines: [{ x1: 3, y1: 3, x2: 21, y2: 21 }],
    },
  ],
  play: [
    {
      roleClass: 'is-base',
      paths: ['M6 4l14 8-14 8V4z'],
      rects: [],
      circles: [],
      lines: [],
    },
    {
      roleClass: 'is-alt',
      paths: [],
      rects: [
        { x: 6, y: 4, width: 4, height: 16, rx: 1 },
        { x: 14, y: 4, width: 4, height: 16, rx: 1 },
      ],
      circles: [],
      lines: [],
    },
  ],
  chevron: [
    {
      roleClass: 'is-single',
      paths: ['m9 18 6-6-6-6'],
      rects: [],
      circles: [],
      lines: [],
    },
  ],
  pin: [
    {
      roleClass: 'is-single',
      paths: ['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'],
      rects: [],
      circles: [],
      lines: [],
    },
  ],
};

const props = withDefaults(defineProps<{
  name: MorphIconName;
  active?: boolean;
  size?: number;
}>(), {
  active: false,
  size: 16,
});

const layers = computed(() => ICON_LAYERS[props.name]);
</script>

<style scoped>
.fr-morph-icon {
  display: inline-block;
  flex: none;
  vertical-align: middle;
  overflow: visible;
  transform-origin: center;
  transition: transform var(--fr-duration-fast, 160ms) var(--fr-ease-bounce, cubic-bezier(0.34, 1.36, 0.64, 1));
}

.fr-morph-layer {
  transform-origin: 12px 12px;
  transition:
    transform var(--fr-duration-fast, 160ms) var(--fr-ease-bounce, cubic-bezier(0.34, 1.36, 0.64, 1)),
    opacity var(--fr-duration-fast, 160ms) var(--fr-ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

/* 基础/备用双图层切换：copy↔check、play↔pause */
.fr-morph-layer.is-base {
  opacity: 1;
  transform: scale(1) rotate(0deg);
}

.fr-morph-icon.is-active .fr-morph-layer.is-base {
  opacity: 0;
  transform: scale(0.55) rotate(-18deg);
}

.fr-morph-layer.is-alt {
  opacity: 0;
  transform: scale(0.55) rotate(18deg);
}

.fr-morph-icon.is-active .fr-morph-layer.is-alt {
  opacity: 1;
  transform: scale(1) rotate(0deg);
}

/* eye↔eye-off：眼球常显并轻度淡化，斜杠划入 */
.fr-morph-icon.is-eye.is-active .fr-morph-layer.is-single {
  opacity: 0.72;
}

/* chevron-right↔down：90° 弹性旋转 */
.fr-morph-icon.is-chevron.is-active {
  transform: rotate(90deg);
}

/* pin↔unpin：未置顶轻斜，置顶回正强调 */
.fr-morph-icon.is-pin {
  transform: rotate(35deg);
}

.fr-morph-icon.is-pin.is-active {
  transform: rotate(0deg) scale(1.04);
}

@media (forced-colors: active) {
  .fr-morph-icon {
    stroke: currentColor;
  }
}

@media (prefers-reduced-motion: reduce) {
  .fr-morph-icon,
  .fr-morph-layer {
    transition: none;
  }
}

:root[data-reduced-motion="true"] .fr-morph-icon,
:root[data-reduced-motion="true"] .fr-morph-layer,
:host([data-reduced-motion="true"]) .fr-morph-icon,
:host([data-reduced-motion="true"]) .fr-morph-layer {
  transition: none;
}
</style>
