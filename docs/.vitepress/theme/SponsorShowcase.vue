<script setup lang="ts">
import { withBase } from 'vitepress'
const props = defineProps<{ en?: boolean }>()
const t = (zh: string, english: string) => (props.en ? english : zh)
const sponsors = [
  {
    name: t('哔哩哔哩 Index-Translate', 'bilibili Index-Translate'),
    summary: t(
      '哔哩哔哩开源翻译模型，流畅阅读已内置免费接入。',
      'Open translation model by bilibili, built in for free in FluentRead.'
    ),
    icon: '/support/bilibili.svg',
    framed: true,
    href: 'https://index-translate.bilibili.com/',
    domain: 'index-translate.bilibili.com',
  },
  {
    name: '88API',
    summary: t(
      '一站式多模型 API 聚合平台，流畅阅读已内置预设。',
      'One-stop multi-model API platform, built into FluentRead as a preset.'
    ),
    icon: '/support/88api-icon.png',
    framed: false,
    href: 'https://88api.net/sign-up?aff=vnFk',
    domain: '88api.net',
  },
]
</script>

<template>
  <div class="sponsor-showcase" :aria-label="t('赞助伙伴', 'Sponsors')">
    <a
      v-for="item in sponsors"
      :key="item.domain"
      class="sponsor-card"
      :href="item.href"
      target="_blank"
      rel="noopener noreferrer"
    >
      <div class="sponsor-head">
        <span v-if="item.framed" class="sponsor-icon sponsor-icon--svg">
          <img :src="withBase(item.icon)" width="26" height="26" alt="" />
        </span>
        <img
          v-else
          class="sponsor-icon sponsor-icon--photo"
          :src="withBase(item.icon)"
          width="40"
          height="40"
          alt=""
        />
        <div class="sponsor-title-group">
          <h3 class="sponsor-name">{{ item.name }}</h3>
          <span class="sponsor-label">{{ t('赞助伙伴', 'Sponsor') }}</span>
        </div>
        <span class="sponsor-arrow" aria-hidden="true">↗</span>
      </div>
      <p class="sponsor-summary">{{ item.summary }}</p>
      <span class="sponsor-domain">{{ item.domain }}</span>
    </a>
  </div>
</template>

<style scoped>
.sponsor-showcase {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin: 20px 0 24px;
}
.sponsor-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  background: var(--vp-c-bg-soft);
  color: inherit !important;
  text-decoration: none !important;
  transition: border-color 140ms var(--fr-docs-ease-out);
}
.sponsor-card:hover {
  border-color: var(--vp-c-brand-1);
}
.sponsor-card:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 2px;
}
.sponsor-head {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.sponsor-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  flex: none;
  border-radius: 10px;
}
.sponsor-icon--svg {
  border: 1px solid var(--fr-docs-line);
  background: var(--fr-docs-surface);
}
.sponsor-icon--svg img {
  display: block;
  width: 26px;
  height: 26px;
}
.sponsor-icon--photo {
  display: block;
  object-fit: cover;
}
.sponsor-title-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
}
.sponsor-name {
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  color: var(--vp-c-text-1);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.35;
}
.sponsor-label {
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
}
.sponsor-arrow {
  flex: none;
  align-self: flex-start;
  color: var(--vp-c-text-3);
  font-size: 14px;
  line-height: 1.35;
  transition: color 140ms var(--fr-docs-ease-out);
}
.sponsor-card:hover .sponsor-arrow {
  color: var(--vp-c-brand-1);
}
.sponsor-summary {
  margin: 0 !important;
  color: var(--vp-c-text-2);
  font-size: 13px;
  line-height: 1.6;
}
.sponsor-domain {
  margin-top: auto;
  color: var(--vp-c-text-3);
  font-size: 12px;
  line-height: 1.4;
}
@media (max-width: 600px) {
  .sponsor-showcase {
    grid-template-columns: 1fr;
  }
}
@media (prefers-reduced-motion: reduce) {
  .sponsor-card,
  .sponsor-arrow {
    transition: none;
  }
}
</style>
