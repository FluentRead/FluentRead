<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useData, withBase } from 'vitepress'

const props = defineProps<{ en?: boolean; languageLink: string }>()
const data = useData()
const fallbackDark = ref(false)
const mounted = ref(false)
const scrolled = ref(false)

function updateScrolled() {
  if (typeof window === 'undefined') return
  const next = window.scrollY > 12
  if (scrolled.value !== next) scrolled.value = next
}

onMounted(() => {
  mounted.value = true
  if (typeof window === 'undefined') return
  updateScrolled()
  window.addEventListener('scroll', updateScrolled, { passive: true })
})

onBeforeUnmount(() => {
  if (typeof window === 'undefined') return
  window.removeEventListener('scroll', updateScrolled)
})

const darkRef = computed({
  get: () => Boolean(data?.isDark?.value ?? fallbackDark.value),
  set: (value: boolean) => {
    if (data?.isDark) data.isDark.value = value
    else fallbackDark.value = value
  },
})

function toggleAppearance() {
  darkRef.value = !darkRef.value
}

const themeToggleLabel = computed(() => (props.en ? 'Dark mode' : '深色模式'))
</script>
<template>
  <a class="bv-home-skip" href="#VPContent">{{ en ? 'Skip to content' : '跳到正文' }}</a>
  <header class="bv-home-header" :class="{ 'is-scrolled': scrolled }">
    <nav :aria-label="en ? 'Main navigation' : '主导航'">
      <a
        class="bv-home-brand"
        :href="withBase(en ? '/en/' : '/')"
        :aria-label="en ? 'FluentRead' : '流畅阅读'"
        ><img :src="withBase('/brand-icon.webp')" width="38" height="38" alt="" />
        <span class="bv-home-brand-text"
          ><strong :lang="en ? 'en' : 'zh-CN'">{{ en ? 'FluentRead' : '流畅阅读' }}</strong></span
        ></a
      >
      <div class="bv-home-links">
        <a class="bv-home-features" :href="withBase((en ? '/en/' : '/') + '#features')">{{
          en ? 'Features' : '功能'
        }}</a>
        <a :href="withBase((en ? '/en' : '') + '/docs/')">{{ en ? 'Docs' : '使用文档' }}</a>
        <a
          href="https://github.com/FluentRead/FluentRead"
          aria-label="GitHub"
          target="_blank"
          rel="noopener noreferrer"
          ><svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.86c-2.78.6-3.37-1.18-3.37-1.18-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1.01.07 1.54 1.03 1.54 1.03.89 1.52 2.34 1.08 2.91.83.09-.65.35-1.08.64-1.33-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.26-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.02a9.6 9.6 0 0 1 5 0c1.91-1.29 2.75-1.02 2.75-1.02.55 1.38.2 2.39.1 2.65.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.57 4.93.36.31.68.92.68 1.85v2.75c0 .27.18.58.69.48A10 10 0 0 0 12 2Z"
            /></svg
        ></a>
        <button
          type="button"
          class="bv-theme-toggle"
          data-testid="landing-theme-toggle"
          :aria-label="themeToggleLabel"
          :aria-pressed="mounted ? darkRef : undefined"
          :title="themeToggleLabel"
          @click="toggleAppearance"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" class="bv-theme-icon bv-theme-icon-sun">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
          </svg>
          <svg viewBox="0 0 24 24" aria-hidden="true" class="bv-theme-icon bv-theme-icon-moon">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
        </button>
        <a
          class="bv-home-language bv-language"
          :href="languageLink"
          :hreflang="en ? 'zh-CN' : 'en'"
          :aria-label="en ? '切换到简体中文' : 'Switch to English'"
          >{{ en ? '中文' : 'EN' }}</a
        >
      </div>
    </nav>
  </header>
</template>
