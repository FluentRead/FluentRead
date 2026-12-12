import { defineAsyncComponent, type AsyncComponentLoader, type Component } from 'vue'

export const CORE_READING_DEMO_KINDS = [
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
] as const

export type CoreReadingDemoKind = (typeof CORE_READING_DEMO_KINDS)[number]

export const ADVANCED_DEMO_KINDS = [
  'document-live',
  'compare-live',
  'vocab-live',
  'glossary-live',
  'share-card-live',
  'chrome-local-live',
  'settings-live',
  'engines-live',
  'privacy-live',
  'site-rules-live',
  'sync-live',
  'stats-live',
] as const

export type AdvancedDemoKind = (typeof ADVANCED_DEMO_KINDS)[number]

export const ALL_LIVE_DEMO_KINDS = [
  ...CORE_READING_DEMO_KINDS,
  ...ADVANCED_DEMO_KINDS,
] as const

export type LiveDemoKind = CoreReadingDemoKind | AdvancedDemoKind

export const CORE_DEMO_LOADERS: Record<CoreReadingDemoKind, AsyncComponentLoader> = {
  'pin-toolbar': () => import('./core/PinToolbarDemo.vue'),
  'popup-live': () => import('./core/PopupLiveDemo.vue'),
  'webpage-live': () => import('./core/WebpageLiveDemo.vue'),
  'selection-live': () => import('./core/SelectionLiveDemo.vue'),
  'hover-live': () => import('./core/HoverLiveDemo.vue'),
  'input-live': () => import('./core/InputLiveDemo.vue'),
  'image-live': () => import('./core/ImageLiveDemo.vue'),
  'area-live': () => import('./core/AreaLiveDemo.vue'),
  'video-live': () => import('./core/VideoLiveDemo.vue'),
  'writing-live': () => import('./core/WritingLiveDemo.vue'),
  'highlight-live': () => import('./core/HighlightLiveDemo.vue'),
  'hotkey-live': () => import('./core/HotkeyLiveDemo.vue'),
}

export const ADVANCED_DEMO_LOADERS: Record<AdvancedDemoKind, AsyncComponentLoader> = {
  'document-live': () => import('./advanced/DocumentLiveDemo.vue'),
  'compare-live': () => import('./advanced/CompareLiveDemo.vue'),
  'vocab-live': () => import('./advanced/VocabLiveDemo.vue'),
  'glossary-live': () => import('./advanced/GlossaryLiveDemo.vue'),
  'share-card-live': () => import('./advanced/ShareCardLiveDemo.vue'),
  'chrome-local-live': () => import('./advanced/ChromeLocalLiveDemo.vue'),
  'settings-live': () => import('./advanced/SettingsLiveDemo.vue'),
  'engines-live': () => import('./advanced/EnginesLiveDemo.vue'),
  'privacy-live': () => import('./advanced/PrivacyLiveDemo.vue'),
  'site-rules-live': () => import('./advanced/SiteRulesLiveDemo.vue'),
  'sync-live': () => import('./advanced/SyncLiveDemo.vue'),
  'stats-live': () => import('./advanced/StatsLiveDemo.vue'),
}

export const LIVE_DEMO_LOADERS: Record<LiveDemoKind, AsyncComponentLoader> = {
  ...CORE_DEMO_LOADERS,
  ...ADVANCED_DEMO_LOADERS,
}

function createAsyncDemoMap<K extends string>(
  loaders: Record<K, AsyncComponentLoader>
): Record<K, Component> {
  const entries = (Object.keys(loaders) as K[]).map((kind) => [
    kind,
    defineAsyncComponent(loaders[kind]),
  ])
  return Object.fromEntries(entries) as Record<K, Component>
}

export const CORE_ASYNC_DEMOS: Record<CoreReadingDemoKind, Component> =
  createAsyncDemoMap(CORE_DEMO_LOADERS)

export const ADVANCED_ASYNC_DEMOS: Record<AdvancedDemoKind, Component> =
  createAsyncDemoMap(ADVANCED_DEMO_LOADERS)

export const LIVE_ASYNC_DEMOS: Record<LiveDemoKind, Component> = {
  ...CORE_ASYNC_DEMOS,
  ...ADVANCED_ASYNC_DEMOS,
}

const CORE_KIND_SET: ReadonlySet<string> = new Set<string>(CORE_READING_DEMO_KINDS)
const ADVANCED_KIND_SET: ReadonlySet<string> = new Set<string>(ADVANCED_DEMO_KINDS)

export function isCoreReadingDemoKind(kind: string): kind is CoreReadingDemoKind {
  return CORE_KIND_SET.has(kind)
}

export function isAdvancedDemoKind(kind: string): kind is AdvancedDemoKind {
  return ADVANCED_KIND_SET.has(kind)
}

export function resolveLiveDemoComponent(kind: LiveDemoKind): Component | null {
  return LIVE_ASYNC_DEMOS[kind] ?? null
}
