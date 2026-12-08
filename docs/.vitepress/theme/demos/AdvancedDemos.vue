<!-- 进阶能力与架构类 12 组动画的向后兼容薄壳出口：按 kind 通过 defineAsyncComponent 按需加载 demos/advanced/ 独立子组件。 -->
<script setup lang="ts">
import { computed } from 'vue'
import { ADVANCED_ASYNC_DEMOS, type AdvancedDemoKind } from './registry'

export type { AdvancedDemoKind }

const props = defineProps<{
  kind: AdvancedDemoKind
  en: boolean
}>()

const demoComponent = computed(() => ADVANCED_ASYNC_DEMOS[props.kind] ?? null)
</script>

<template>
  <component :is="demoComponent" v-if="demoComponent" :en="en" />
</template>
