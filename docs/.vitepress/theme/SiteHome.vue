<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { withBase } from 'vitepress'
import FeatureDemo from './FeatureDemo.vue'
import HeroOrbit from './HeroOrbit.vue'
import BrowserInstall from './BrowserInstall.vue'
import PromoVideo from './PromoVideo.vue'
import brandTaglines from '../../../src/core/i18n/messages/brand-taglines.json'
const props = defineProps<{ en?: boolean }>()
const t = (zh: string, english: string) => (props.en ? english : zh)
const link = (path: string) => withBase((props.en ? '/en' : '') + path)

const homeRoot = ref<HTMLElement | null>(null)
let spotFrame: number | null = null
let activeSpotCard: HTMLElement | null = null
let pendingSpotCard: HTMLElement | null = null
let pendingSpotX = 0
let pendingSpotY = 0
let disposeSpotlight: (() => void) | null = null
let revealObserver: IntersectionObserver | null = null

function clearSpotlight() {
  if (spotFrame !== null) {
    cancelAnimationFrame(spotFrame)
    spotFrame = null
  }
  if (activeSpotCard) {
    activeSpotCard.removeAttribute('data-spot-active')
    activeSpotCard = null
  }
  pendingSpotCard = null
}

function flushSpotlight() {
  spotFrame = null
  const card = pendingSpotCard
  if (!card) return
  if (activeSpotCard && activeSpotCard !== card) {
    activeSpotCard.removeAttribute('data-spot-active')
  }
  const rect = card.getBoundingClientRect()
  card.style.setProperty('--bv-spot-x', `${Math.round(pendingSpotX - rect.left)}px`)
  card.style.setProperty('--bv-spot-y', `${Math.round(pendingSpotY - rect.top)}px`)
  card.setAttribute('data-spot-active', 'true')
  activeSpotCard = card
}

onMounted(() => {
  const root = homeRoot.value
  if (!root || typeof window === 'undefined') return
  const reducedQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)')

  // 一次性滚动入场揭示：SSR/无 JS/不支持 IntersectionObserver/减少动效时默认完全可见。
  if (typeof IntersectionObserver !== 'undefined' && !reducedQuery?.matches) {
    const sections = [...root.querySelectorAll<HTMLElement>('.bv-section')]
    const fold = window.innerHeight * 0.92
    const pending: HTMLElement[] = []
    for (const section of sections) {
      if (section.getBoundingClientRect().top < fold) {
        section.setAttribute('data-revealed', 'true')
      } else {
        pending.push(section)
      }
    }
    if (pending.length > 0) {
      root.setAttribute('data-reveal-ready', 'true')
      revealObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue
            const el = entry.target as HTMLElement
            el.setAttribute('data-revealed', 'true')
            revealObserver?.unobserve(el)
          }
        },
        { threshold: 0.08, rootMargin: '0px 0px -32px 0px' },
      )
      for (const section of pending) revealObserver.observe(section)
    }
  }

  const coarse = window.matchMedia?.('(any-pointer: coarse)').matches
  if (coarse) return

  const handlePointerMove = (event: PointerEvent) => {
    if (reducedQuery?.matches) {
      clearSpotlight()
      return
    }
    const target = event.target instanceof Element
      ? event.target.closest<HTMLElement>('.feature-card')
      : null
    if (!target || !root.contains(target)) {
      clearSpotlight()
      return
    }
    pendingSpotCard = target
    pendingSpotX = event.clientX
    pendingSpotY = event.clientY
    if (spotFrame === null) {
      spotFrame = requestAnimationFrame(flushSpotlight)
    }
  }

  root.addEventListener('pointermove', handlePointerMove, { passive: true })
  root.addEventListener('pointerleave', clearSpotlight, { passive: true })
  disposeSpotlight = () => {
    clearSpotlight()
    root.removeEventListener('pointermove', handlePointerMove)
    root.removeEventListener('pointerleave', clearSpotlight)
  }
})

onBeforeUnmount(() => {
  revealObserver?.disconnect()
  revealObserver = null
  disposeSpotlight?.()
  disposeSpotlight = null
})
const sponsors: Array<{
  name: string
  project: string
  icon: string
  href: string
  recognition: string
  logoTile?: boolean
}> = [
  {
    name: t('哔哩哔哩', 'bilibili'),
    project: 'Index-Translate',
    icon: '/support/bilibili.svg',
    href: 'https://index-translate.bilibili.com/',
    recognition: t('赞助伙伴', 'Sponsor'),
  },
  {
    name: '88API',
    project: t('多模型 API 平台', 'Multi-Model API'),
    icon: '/support/88api-icon.png',
    href: 'https://88api.net/sign-up?aff=vnFk',
    recognition: t('赞助伙伴', 'Sponsor'),
    logoTile: true,
  },
]
const features = [
  {
    kind: 'webpage',
    title: t('网页双语翻译', 'Bilingual webpage translation'),
    description: t(
      '在文章、资讯和社交动态的原文下方显示译文，保留网页排版，方便对照阅读。',
      'Read articles, news and social posts with translations below the original text, keeping the page layout intact.'
    ),
    path: '/guide/webpage-translation',
  },
  {
    kind: 'selection',
    title: t('划词翻译', 'Selection translation'),
    description: t(
      '选中文字后打开翻译卡片，查看译文、朗读原文或译文，还可查音标、释义，理解句子结构。',
      'Select text and open its translation card to read or listen in both languages, check pronunciation and definitions, and explore sentence structure.'
    ),
    path: '/guide/deepseek-harness',
  },
  {
    kind: 'document',
    title: t('文档翻译', 'Document translation'),
    description: t(
      '支持 PDF（最高 300 MB）、ePub、Office（含原生 .doc/.ppt/.xls）等 19 种格式，本机对照阅读、校订并导出翻译结果。',
      'Translate 19 local formats including up to 300 MB PDFs, ePub, and native .doc/.ppt/.xls files with side-by-side reading, editing, and export.'
    ),
    path: '/guide/document-translation',
  },
  {
    kind: 'image',
    title: t('图片与漫画翻译', 'Image & comic translation'),
    description: t(
      '识别图片和漫画中的文字，在原图上显示译文，保留画面与阅读顺序。',
      'Read translated text directly on images and comic panels while keeping the artwork and reading order.'
    ),
    path: '/guide/image-translation',
  },
  {
    kind: 'video',
    title: t('视频与会议翻译', 'Video & meeting translation'),
    description: t(
      '为视频和网页会议添加双语字幕，观看或交流时同步查看原文与译文。',
      'Follow videos and web meetings with bilingual captions that show the original text and translation together.'
    ),
    path: '/guide/video-subtitles',
  },
] as const
const faqs = [
  [
    t('免费开源', 'Free and open source'),
    t(
      '流畅阅读是一款免费开源的浏览器插件，安装后即可使用内置免费翻译服务；连接其他服务时，费用与额度以对应服务商的要求为准。',
      'FluentRead is free and open source with built-in free translation services ready to use; third-party providers apply their own fees and usage limits.'
    ),
    '/config/translation-engines',
    t('选择翻译服务', 'Choose a provider'),
  ],
  [
    t('浏览器兼容性', 'Browser compatibility'),
    t(
      'Chrome、Edge、Firefox 可从官方商店安装。脚本版与手机浏览器的能力和入口有所不同，安装指南中有具体说明。',
      'Install from the Chrome, Edge, or Firefox store. The installation guide explains userscript and mobile availability.'
    ),
    '/guide/getting-started',
    t('查看安装指南', 'Installation guide'),
  ],
  [
    t('翻译服务选择', 'Translation providers'),
    t(
      '可以连接 DeepSeek、OpenAI、Gemini 等服务，或使用本地 Ollama；不同功能可以独立选择服务。',
      'Connect DeepSeek, OpenAI, Gemini, or local Ollama. Each feature can use its own provider.'
    ),
    '/config/translation-engines',
    t('查看连接方法', 'Connection guide'),
  ],
  [
    t('数据处理与隐私', 'Data and privacy'),
    t(
      '使用云端翻译时，待译文字发送给你选择的服务。设置与学习记录保存在浏览器中；图片、文件和可选同步的具体范围见隐私政策。',
      'Cloud translation sends text to your selected provider. Settings and learning records stay in your browser. See the privacy policy for images, files, and optional sync.'
    ),
    '/guide/privacy',
    t('数据与隐私', 'Data & privacy'),
  ],
]
</script>
<template>
  <div ref="homeRoot" class="bv-site product-home">
    <section class="bv-hero" :class="{ 'bv-hero-en': en }" aria-labelledby="fr-title">
      <HeroOrbit :en="en" />
      <div class="bv-hero-copy">
        <div class="bv-hero-icon-stage">
          <span class="bv-border-beam" aria-hidden="true"></span>
          <img
            class="bv-hero-icon"
            :src="withBase('/brand-icon.webp')"
            width="64"
            height="64"
            alt=""
          />
        </div>
        <h1 id="fr-title" class="bv-hero-slogan product-tagline" :lang="en ? 'en' : 'zh-CN'">
          <span class="bv-slogan-line"
            ><span>{{ t('让语言更近', 'Closer languages') }}</span
            ><span class="bv-slogan-punctuation">{{ t('，', '. ') }}</span></span
          >
          <span class="bv-slogan-line"
            ><span>{{ t('让世界更大', 'A bigger world') }}</span
            ><span class="bv-slogan-punctuation">{{ t('。', '.') }}</span></span
          >
        </h1>
        <p class="bv-hero-intro">
          <span
            ><span class="bv-hero-name">{{ t('流畅阅读', 'FluentRead') }}</span
            >{{
              t(
                '，一款开源的浏览器双语翻译插件',
                ' is an open-source browser extension for bilingual translation.'
              )
            }}</span
          >
          <span v-if="!en" class="bv-hero-capabilities"
            ><span
              v-for="(capability, index) in [
                '双语翻译',
                '划词翻译',
                '文档翻译',
                '图片/漫画翻译',
                '视频翻译',
              ]"
              :key="capability"
              >{{ index === 0 ? '支持' : '' }}{{ capability }}{{ index === 4 ? '。' : '、' }}</span
            ></span
          >
          <span v-else
            >Translate webpages, selected text, documents, images and comics, and video
            captions.</span
          >
        </p>
        <BrowserInstall :en="en" show-docs />
      </div>
    </section>
    <section class="bv-section bv-promo" aria-labelledby="bv-promo-title">
      <span class="bv-section-number">{{ t('56 秒介绍', 'A 56-SECOND TOUR') }}</span>
      <h2 id="bv-promo-title">{{ t('先看一遍，再往下读', 'Watch first, then read on') }}</h2>
      <div class="bv-promo-stage">
        <span class="bv-border-beam" aria-hidden="true"></span>
        <PromoVideo :en="en" />
      </div>
      <p class="bv-promo-more">
        {{ t('想了解更多，可以', 'For more details,') }}
        <a
          class="bv-text-link"
          href="https://www.bilibili.com/video/BV1qhHJ6uEiF/"
          target="_blank"
          rel="noopener noreferrer"
          >{{
            t(
              '观看完整官方介绍片（4 分多钟 · B 站）',
              'watch the full official introduction (4+ minutes, in Chinese on Bilibili)'
            )
          }} <span aria-hidden="true">↗</span></a
        >
      </p>
    </section>
    <section
      v-for="feature in features"
      :key="feature.kind"
      :id="feature.kind === 'webpage' ? 'features' : `feature-${feature.kind}`"
      class="bv-section bv-feature-row"
      :class="{ 'bv-translation-section': feature.kind === 'webpage' }"
      :data-feature="feature.kind"
      :aria-labelledby="`bv-${feature.kind}-title`"
    >
      <div class="bv-feature-copy">
        <h2 :id="`bv-${feature.kind}-title`">{{ feature.title }}</h2>
        <p>{{ feature.description }}</p>
        <div
          v-if="feature.kind === 'video'"
          class="bv-video-platforms"
          :aria-label="t('支持的视频与会议平台', 'Supported video and meeting platforms')"
        >
          <span>YouTube</span><span>X</span><span>Google Meet</span><span>Teams</span
          ><span>Zoom</span>
        </div>
        <small v-if="feature.kind === 'video'">{{
          t(
            '会议翻译适用于已开启且可读取字幕的网页会议。',
            'Meeting translation requires a web client with accessible captions enabled.'
          )
        }}</small>
        <a class="bv-text-link" :href="link(feature.path)"
          >{{ t('使用指南', 'Read the guide') }} <span aria-hidden="true">→</span></a
        >
      </div>
      <div class="bv-feature-stage feature-card">
        <FeatureDemo :kind="feature.kind" :en="en" />
      </div>
    </section>
    <section id="sponsors" class="bv-section bv-sponsors" aria-labelledby="bv-sponsors-title">
      <div>
        <span class="bv-section-number">{{ t('企业与项目赞助', 'SPONSOR FLUENTREAD') }}</span>
        <h2 id="bv-sponsors-title">{{ t('支持开源，与流畅阅读同行', 'Support open source with FluentRead') }}</h2>
        <p>{{
          t(
            '项目目前主要由个人支持，每月投入数百美元用于项目维护。我们相信，流畅阅读能为世界带来更多美好。',
            'The project is currently funded mainly out of pocket, with a few hundred US dollars spent each month on maintenance. We believe FluentRead can make the world a little better.'
          )
        }}</p>
      </div>
      <div>
        <ul class="fr-sponsor-grid" :aria-label="t('赞助伙伴', 'Sponsors')">
          <li v-for="sponsor in sponsors" :key="sponsor.href">
            <a
              class="fr-sponsor-tile"
              :href="sponsor.href"
              target="_blank"
              rel="noopener noreferrer"
            >
              <img
                :src="withBase(sponsor.icon)"
                :class="{ 'fr-sponsor-logo-tile': sponsor.logoTile }"
                alt=""
                width="38"
                height="38"
              />
              <strong>{{ sponsor.name }}</strong>
              <span>{{ sponsor.project }}</span>
            </a>
            <span v-if="sponsor.recognition" class="fr-sponsor-recognition">{{ sponsor.recognition }}</span>
          </li>
          <li>
            <a class="fr-sponsor-tile fr-sponsor-invite" :href="link('/guide/support#sponsorship')">
              <svg width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                <circle cx="16" cy="16" r="13" />
                <path d="M16 10v12m-6-6h12" stroke-linecap="round" />
              </svg>
              <strong>{{ t('成为赞助伙伴', 'Become a sponsor') }}</strong>
            </a>
          </li>
        </ul>
      </div>
    </section>
    <section class="bv-section bv-faq">
      <div>
        <span class="bv-section-number">{{ t('使用须知', 'GETTING STARTED') }}</span>
        <h2>{{ t('常见问题', 'Common questions') }}</h2>
        <a class="bv-text-link" :href="link('/guide/faq')">{{ t('更多帮助', 'More help') }} →</a>
      </div>
      <div>
        <details v-for="faq in faqs" :key="faq[0]">
          <summary>{{ faq[0] }}</summary>
          <p>
            {{ faq[1] }}<a :href="link(faq[2])">{{ faq[3] }} →</a>
          </p>
        </details>
      </div>
    </section>
    <footer class="bv-footer">
      <div class="bv-footer-brand">
        <img
          :src="withBase('/brand-icon.webp')"
          width="32"
          height="32"
          alt=""
          loading="lazy"
        /><strong>{{ t('流畅阅读', 'FluentRead') }}</strong>
      </div>
      <div>
        <a :href="link('/docs/')">{{ t('使用指南', 'User guide') }}</a
        ><a :href="link('/guide/privacy')">{{ t('隐私政策', 'Privacy policy') }}</a
        ><a href="https://github.com/FluentRead/FluentRead">GitHub</a
        ><a :href="link('/guide/support')">{{
          t('支持项目', 'Support the project')
        }}</a>
      </div>
      <small>{{ en ? brandTaglines['en-US'] : brandTaglines['zh-CN'] }} · GPL-3.0</small>
    </footer>
  </div>
</template>

<style scoped>
.fr-sponsor-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.fr-sponsor-grid > li {
  width: 112px;
  text-align: center;
}
.fr-sponsor-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  aspect-ratio: 1;
  padding: 10px 6px;
  border: 1px solid var(--fr-docs-line);
  border-radius: 14px;
  background: var(--fr-docs-surface-soft);
  color: var(--vp-c-text-1);
  line-height: 1.3;
  text-decoration: none;
  transition: border-color 160ms, background-color 160ms;
}
.fr-sponsor-tile:hover {
  border-color: var(--vp-c-brand-1);
  background: var(--fr-docs-brand-soft);
}
.fr-sponsor-tile:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 4px;
}
.fr-sponsor-tile img {
  margin-bottom: 2px;
}
.fr-sponsor-logo-tile {
  border-radius: 10px;
  object-fit: cover;
}
.fr-sponsor-tile strong {
  font-size: 14px;
  font-weight: 600;
}
.fr-sponsor-tile > span {
  color: var(--fr-muted);
  font-size: 11px;
}
.fr-sponsor-invite {
  gap: 8px;
  border-color: var(--fr-docs-brand-border);
  border-style: dashed;
  background: var(--fr-docs-brand-soft);
  color: var(--vp-c-brand-1);
}
.fr-sponsor-invite:hover {
  background: var(--fr-docs-brand-soft);
}
.fr-sponsor-recognition {
  display: block;
  margin-top: 6px;
  color: var(--vp-c-brand-1);
  font-size: 12px;
}
@media (prefers-reduced-motion: reduce) {
  .fr-sponsor-tile {
    transition: none;
  }
}
</style>
