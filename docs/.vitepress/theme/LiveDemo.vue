<!-- 流畅循环的贴近真实操作 HTML/CSS 交互动画路由包装：按功能拆分为核心阅读与进阶配置两组，支持亮暗双轨与 prefers-reduced-motion。 -->
<script setup lang="ts">
import { computed } from 'vue'
import { useData } from 'vitepress'
import './demos/demo-shared.css'
import CoreReadingDemos, { type CoreReadingDemoKind } from './demos/CoreReadingDemos.vue'
import AdvancedDemos from './demos/AdvancedDemos.vue'

export type AdvancedDemoKind =
  | 'document-live'
  | 'compare-live'
  | 'vocab-live'
  | 'glossary-live'
  | 'share-card-live'
  | 'chrome-local-live'
  | 'settings-live'
  | 'engines-live'
  | 'privacy-live'
  | 'site-rules-live'
  | 'sync-live'
  | 'stats-live'

export type LiveDemoKind = CoreReadingDemoKind | AdvancedDemoKind

const CORE_KINDS: ReadonlySet<string> = new Set<CoreReadingDemoKind>([
  'pin-toolbar',
  'popup-live',
  'webpage-live',
  'selection-live',
  'hover-live',
  'input-live',
  'image-live',
  'area-live',
  'video-live',
  'writing-live',
  'highlight-live',
  'hotkey-live',
])

const props = defineProps<{
  kind: LiveDemoKind
  en?: boolean
}>()

const { lang } = useData()
const english = computed(() => props.en ?? lang.value.startsWith('en'))

const coreKind = computed<CoreReadingDemoKind | null>(() =>
  CORE_KINDS.has(props.kind) ? (props.kind as CoreReadingDemoKind) : null
)

const advancedKind = computed<AdvancedDemoKind | null>(() =>
  CORE_KINDS.has(props.kind) ? null : (props.kind as AdvancedDemoKind)
)
</script>

<template>
  <figure class="ld" :class="`ld-${kind}`">
    <CoreReadingDemos v-if="coreKind" :kind="coreKind" :en="english" />
    <AdvancedDemos v-else-if="advancedKind" :kind="advancedKind" :en="english" />
  </figure>
</template>
