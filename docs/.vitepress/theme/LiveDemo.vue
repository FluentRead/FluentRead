<!-- 流畅循环的贴近真实操作 HTML/CSS 交互动画路由包装：按单个 Demo ID 懒加载子组件，支持亮暗双轨与 prefers-reduced-motion。 -->
<script setup lang="ts">
import { computed } from 'vue'
import { useData } from 'vitepress'
import './demos/demo-shared.css'
import {
  resolveLiveDemoComponent,
  type AdvancedDemoKind,
  type CoreReadingDemoKind,
  type LiveDemoKind,
} from './demos/registry'

export type { AdvancedDemoKind, CoreReadingDemoKind, LiveDemoKind }

const props = defineProps<{
  kind: LiveDemoKind
  en?: boolean
}>()

const { lang } = useData()
const english = computed(() => props.en ?? lang.value.startsWith('en'))
const demoComponent = computed(() => resolveLiveDemoComponent(props.kind))
</script>

<template>
  <figure class="ld" :class="`ld-${kind}`">
    <component :is="demoComponent" v-if="demoComponent" :en="english" />
  </figure>
</template>
