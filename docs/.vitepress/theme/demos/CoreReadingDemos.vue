<!-- 核心阅读 12 组动画的向后兼容薄壳出口：按 kind 通过 defineAsyncComponent 按需加载 demos/core/ 独立子组件。 -->
<script setup lang="ts">
import { computed } from 'vue'
import './demo-shared.css'
import { CORE_ASYNC_DEMOS, type CoreReadingDemoKind } from './registry'

export type { CoreReadingDemoKind }

const props = defineProps<{
  kind: CoreReadingDemoKind
  en: boolean
}>()

const demoComponent = computed(() => CORE_ASYNC_DEMOS[props.kind] ?? null)
</script>

<template>
  <component :is="demoComponent" v-if="demoComponent" :en="en" />
</template>
