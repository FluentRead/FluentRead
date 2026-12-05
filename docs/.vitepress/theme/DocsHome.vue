<script setup lang="ts">
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'
import LiveDemo from './LiveDemo.vue'

const { lang } = useData()
const en = computed(() => lang.value.startsWith('en'))
const t = (zh: string, english: string) => (en.value ? english : zh)
const link = (path: string) => withBase((en.value ? '/en' : '') + path)

interface GuideLinkItem {
  title: string
  desc: string
  path: string
}

interface GuideSection {
  id: string
  title: string
  items: GuideLinkItem[]
}

const sections = computed<GuideSection[]>(() => [
  {
    id: 'webpage',
    title: t('网页阅读', 'Webpage reading'),
    items: [
      { title: t('全文与局部翻译', 'Page & section'), desc: t('双语对照、仅译文与局部框选', 'Bilingual, translation-only & sections'), path: '/guide/webpage-translation' },
      { title: t('划词翻译', 'Selection'), desc: t('译文卡、词典、朗读与 AI 讲解', 'Popup card, dictionary, TTS & AI'), path: '/guide/deepseek-harness' },
      { title: t('悬浮段落翻译', 'Hover paragraph'), desc: t('鼠标指上按 Control 译单段', 'Hover + Control for one paragraph'), path: '/guide/hover-translation' },
      { title: t('输入框翻译', 'Input field'), desc: t('三连按空格生成译文，不自动发送', 'Triple-Space to translate drafts'), path: '/guide/input-translation' },
      { title: t('翻译中心', 'Translation center'), desc: t('多服务并行对比与侧边栏速译', 'Compare providers or use sidebar'), path: '/guide/translation-center' },
      { title: t('智能高亮', 'Smart highlighting'), desc: t('本机标出长文关键词辅助扫读', 'On-device keyword highlights'), path: '/guide/information-highlight' },
    ],
  },
  {
    id: 'media',
    title: t('文档与多媒体', 'Docs & media'),
    items: [
      { title: t('文档翻译', 'Documents'), desc: t('PDF / EPUB / Office 等 19 种格式（最高 300 MB）', '19 formats (up to 300 MB PDF, native .doc/.ppt/.xls)'), path: '/guide/document-translation' },
      { title: t('图片与漫画翻译', 'Images & manga'), desc: t('本机 OCR 擦字排版与漫画预译', 'Local OCR, inpainting & manga prefetch'), path: '/guide/image-translation' },
      { title: t('圈选翻译', 'Area crop'), desc: t('Shift+Z 框选图表或视频画面', 'Shift+Z to crop any screen region'), path: '/guide/area-translation' },
      { title: t('视频与会议字幕', 'Video & meetings'), desc: t('双语字幕、听力切换与本地转写', 'Bilingual captions & local Whisper ASR'), path: '/guide/video-subtitles' },
    ],
  },
  {
    id: 'learning',
    title: t('学习与写作', 'Learning & writing'),
    items: [
      { title: t('学习中心与词书', 'Learning center'), desc: t('收藏词句、间隔复习与再次遇见', 'Vocabulary, review & re-encounter'), path: '/guide/vocabulary-book' },
      { title: t('词典与学习卡', 'Dictionaries'), desc: t('离线词典导入与 AnkiConnect', 'Offline dictionaries & AnkiConnect'), path: '/guide/dictionaries' },
      { title: t('词性与句法', 'Sentence structure'), desc: t('可视化拆解长难句主干成分', 'Visual sentence breakdown'), path: '/guide/sentence-analysis' },
      { title: t('双语分享卡片', 'Share cards'), desc: t('本机生成极简双语摘录图片', 'Generate bilingual quote images locally'), path: '/guide/share-cards' },
      { title: t('写作助手', 'Writing assistant'), desc: t('起草或润色回复，核对后再插入', 'Draft and polish replies safely'), path: '/guide/writing-assistant' },
    ],
  },
  {
    id: 'setup',
    title: t('服务、规则与多平台', 'Providers, rules & platforms'),
    items: [
      { title: t('设置中心导览', 'Settings overview'), desc: t('弹窗与设置分工、全局搜索与限速', 'Popup vs. Settings, search & rate limits'), path: '/config/' },
      { title: t('翻译服务与模型', 'Providers'), desc: t('免费池、云 API、AI 与离线模型', 'Free pool, cloud, AI & offline models'), path: '/config/translation-engines' },
      { title: t('浏览器内置翻译', 'Browser built-in'), desc: t('Chrome / Edge 设备端离线翻译', 'On-device browser Translator API'), path: '/guide/chrome-translator' },
      { title: t('翻译隐私防护', 'Privacy shield'), desc: t('本机脱敏还原或拦截敏感内容', 'Local redaction or blocking'), path: '/config/privacy-protection' },
      { title: t('译文外观', 'Appearance'), desc: t('样式预设、自定义 CSS 与逐句高亮', 'Presets, custom CSS & sentence highlight'), path: '/config/appearance' },
      { title: t('快捷键', 'Shortcuts'), desc: t('快捷键速查、两点选取与多方案', 'Shortcut cheat sheet & profiles'), path: '/guide/custom-hotkey' },
      { title: t('术语库', 'Glossaries'), desc: t('固定专名译法或保留原文拼写', 'Lock terms or keep originals'), path: '/guide/glossary' },
      { title: t('网站规则与自定义正文', 'Site rules'), desc: t('自动翻译、禁用站点与漏译排查', 'Auto-translate, disable & fix missed text'), path: '/config/site-adaptation' },
      { title: t('备份与同步', 'Backup & sync'), desc: t('本地备份、Google Drive 与 WebDAV', 'Local backup, Google Drive & WebDAV'), path: '/config/backup-sync' },
      { title: t('翻译统计', 'Statistics'), desc: t('请求耗时、缓存命中与 Token 用量', 'Latency, cache hits & token stats'), path: '/guide/translation-stats' },
      { title: t('离线安装', 'Offline install'), desc: t('下载官方 ZIP 包手动安装升级', 'Manual ZIP install & upgrades'), path: '/guide/offline-install' },
      { title: t('移动端与多端支持', 'Mobile & platforms'), desc: t('Android、Safari、油猴、Thunderbird 与 Zotero', 'Android, Safari, Userscript, Thunderbird & Zotero'), path: '/guide/mobile-safari' },
    ],
  },
])
</script>

<template>
  <div class="fr-docs">
    <header class="fr-docs-intro">
      <h1>{{ t('使用文档', 'Documentation') }}</h1>
      <p>
        {{
          t(
            '点工具栏图标翻译当前网页，点设置齿轮管理翻译服务、样式与规则。',
            'Click the toolbar icon to translate the current page; open Settings for providers, style, and rules.'
          )
        }}
      </p>
    </header>

    <section class="fr-docs-start" aria-labelledby="fr-start-title">
      <div class="fr-docs-start-top">
        <div>
          <h2 id="fr-start-title">{{ t('快速开始', 'Quick start') }}</h2>
          <p>
            {{
              t(
                '3 分钟安装扩展并固定图标，马上开始双语阅读网页。',
                'Install and pin the extension in 3 minutes to start bilingual reading.'
              )
            }}
          </p>
        </div>
        <a class="bv-button bv-primary" :href="link('/guide/getting-started')">
          {{ t('开始上手', 'Get started') }} →
        </a>
      </div>
    </section>

    <div class="fr-docs-preview">
      <LiveDemo kind="webpage-live" :en="en" />
      <p class="fr-docs-preview-caption">
        {{ t('双语对照实时预览 · ', 'Live bilingual preview · ') }}
        <a :href="link('/guide/features')">{{ t('功能全景', 'All features') }}</a>
        {{ t(' · ', ' · ') }}
        <a :href="link('/config/')">{{ t('设置中心导览', 'Settings overview') }}</a>
      </p>
    </div>

    <div class="fr-docs-directory">
      <section v-for="section in sections" :key="section.id" class="fr-docs-section">
        <h2 :id="section.id">{{ section.title }}</h2>
        <div class="fr-docs-links">
          <a v-for="item in section.items" :key="item.path" :href="link(item.path)">
            <span class="fr-docs-link-copy">
              <strong>{{ item.title }}</strong>
              <small>{{ item.desc }}</small>
            </span>
            <span class="fr-docs-link-arrow" aria-hidden="true">→</span>
          </a>
        </div>
      </section>
    </div>

    <footer class="fr-docs-foot-links">
      <a :href="link('/guide/faq')">{{ t('常见问题', 'FAQ') }}</a>
      <a :href="link('/guide/privacy')">{{ t('隐私政策', 'Privacy policy') }}</a>
      <a :href="link('/guide/custom-site-rules')">{{ t('自定义正文规则', 'Custom CSS rules') }}</a>
      <a :href="link('/guide/webdav')">{{ t('WebDAV 备份', 'WebDAV') }}</a>
      <a :href="link('/guide/userscript')">{{ t('油猴脚本', 'Userscript') }}</a>
      <a :href="link('/guide/thunderbird')">Thunderbird</a>
      <a :href="link('/guide/zotero')">Zotero</a>
      <a :href="link('/guide/support')">{{ t('赞助与支持', 'Support') }}</a>
    </footer>
  </div>
</template>

<style scoped>
.fr-docs-preview {
  margin: 0 0 48px;
}
.fr-docs-preview-caption {
  margin: 12px 0 0 !important;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--fr-muted);
  text-align: center;
}
.fr-docs-preview-caption a {
  color: var(--vp-c-brand-1);
  font-weight: 500;
}
.fr-docs-preview-caption a:hover {
  text-decoration: underline !important;
  text-underline-offset: 3px;
}

.fr-docs-section + .fr-docs-section {
  margin-top: 40px;
}
.fr-docs-section h2 {
  margin: 0 0 12px !important;
  padding: 0 0 10px !important;
  border-top: 0 !important;
  border-bottom: 1px solid var(--fr-line);
  font-size: 15px !important;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--fr-ink);
}

.fr-docs-foot-links {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 20px;
  margin-top: 44px;
  padding-top: 20px;
  border-top: 1px solid var(--fr-line);
  font-size: 13px;
}
.fr-docs-foot-links a {
  color: var(--fr-muted);
  transition: color 140ms ease;
}
.fr-docs-foot-links a:hover {
  color: var(--vp-c-brand-1);
}
</style>
