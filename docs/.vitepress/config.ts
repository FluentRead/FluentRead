import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import brandTaglines from '../../src/core/i18n/messages/brand-taglines.json'
import { defineConfig, type DefaultTheme } from 'vitepress'

const DOCS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = path.resolve(DOCS_DIR, '..')
const HUB_RELATIVE_PATHS = new Set([
  'docs/index.md',
  'en/docs/index.md',
  'guide/index.md',
  'en/guide/index.md',
])

function readGitTimestampMs(paths: string[]): number {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%at', '--', ...paths], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const sec = Number(out)
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0
  } catch {
    return 0
  }
}

function readDirtyFilesMtimeMs(prefix: string): Map<string, number> {
  const dirty = new Map<string, number>()
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--', prefix], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue
      const status = line.slice(0, 2)
      if (status.includes('D')) continue
      const rel = line.slice(3).replace(/^"|"$/g, '')
      try {
        const stat = fs.statSync(path.join(REPO_ROOT, rel))
        dirty.set(rel, Math.floor(stat.mtimeMs))
      } catch {
        // Ignore deleted or transient files.
      }
    }
  } catch {
    // Ignore when git metadata is unavailable.
  }
  return dirty
}

let cachedTimestamps: {
  docsLatestMs: number
  themeLatestMs: number
  dirtyDocs: Map<string, number>
} | null = null

function getRealtimeTimestamps() {
  if (cachedTimestamps) return cachedTimestamps
  const dirtyDocs = readDirtyFilesMtimeMs('docs/')
  let docsLatestMs = readGitTimestampMs(['docs/'])
  let themeLatestMs = readGitTimestampMs(['docs/.vitepress/theme/'])
  for (const [rel, mtime] of dirtyDocs.entries()) {
    if (mtime > docsLatestMs) docsLatestMs = mtime
    if (rel.startsWith('docs/.vitepress/theme/') && mtime > themeLatestMs) {
      themeLatestMs = mtime
    }
  }
  cachedTimestamps = { docsLatestMs, themeLatestMs, dirtyDocs }
  return cachedTimestamps
}

const guide = (en = false): DefaultTheme.SidebarItem[] => {
  const p = en ? '/en' : ''
  const item = (zh: string, english: string, path: string) => ({
    text: en ? english : zh,
    link: p + path,
  })
  return [
    {
      collapsed: false,
      text: en ? 'Getting started' : '入门导览',
      items: [
        item('文档首页', 'Overview', '/docs/'),
        item('快速开始', 'Quick start', '/guide/getting-started'),
        item('功能全景', 'All features', '/guide/features'),
        item('设置中心导览', 'Settings overview', '/config/'),
      ],
    },
    {
      collapsed: false,
      text: en ? 'Webpage reading' : '网页阅读',
      items: [
        item('全文与局部翻译', 'Page & section', '/guide/webpage-translation'),
        item('划词翻译', 'Selection', '/guide/deepseek-harness'),
        item('悬浮段落翻译', 'Hover paragraph', '/guide/hover-translation'),
        item('输入框翻译', 'Input field', '/guide/input-translation'),
        item('翻译中心', 'Translation center', '/guide/translation-center'),
        item('智能高亮', 'Smart highlighting', '/guide/information-highlight'),
      ],
    },
    {
      collapsed: true,
      text: en ? 'Docs & media' : '文档与多媒体',
      items: [
        item('文档翻译', 'Documents', '/guide/document-translation'),
        item('图片与漫画翻译', 'Images & manga', '/guide/image-translation'),
        item('圈选翻译', 'Area crop', '/guide/area-translation'),
        item('视频与会议字幕', 'Video & meetings', '/guide/video-subtitles'),
      ],
    },
    {
      collapsed: true,
      text: en ? 'Learning & writing' : '学习与写作',
      items: [
        item('学习中心与词书', 'Learning center', '/guide/vocabulary-book'),
        item('词典与学习卡', 'Dictionaries', '/guide/dictionaries'),
        item('词性与句法', 'Sentence structure', '/guide/sentence-analysis'),
        item('双语分享卡片', 'Share cards', '/guide/share-cards'),
        item('写作助手', 'Writing assistant', '/guide/writing-assistant'),
      ],
    },
    {
      collapsed: true,
      text: en ? 'Providers & rules' : '服务与规则',
      items: [
        item('翻译服务与模型', 'Providers', '/config/translation-engines'),
        item('浏览器内置翻译', 'Browser built-in', '/guide/chrome-translator'),
        item('翻译隐私防护', 'Privacy shield', '/config/privacy-protection'),
        item('译文外观', 'Appearance', '/config/appearance'),
        item('快捷键', 'Shortcuts', '/guide/custom-hotkey'),
        item('术语库', 'Glossaries', '/guide/glossary'),
        item('网站规则', 'Site rules', '/config/site-adaptation'),
        item('自定义正文规则', 'Custom CSS rules', '/guide/custom-site-rules'),
      ],
    },
    {
      collapsed: true,
      text: en ? 'Sync, apps & help' : '多平台与帮助',
      items: [
        item('备份与同步', 'Backup & sync', '/config/backup-sync'),
        item('GitHub Gist 云同步', 'GitHub Gist sync', '/config/github-gist-sync'),
        item('WebDAV 备份', 'WebDAV', '/guide/webdav'),
        item('翻译统计', 'Statistics', '/guide/translation-stats'),
        item('离线安装', 'Offline install', '/guide/offline-install'),
        item('移动端与 Safari', 'Mobile & Safari', '/guide/mobile-safari'),
        item('油猴脚本', 'Userscript', '/guide/userscript'),
        item('Thunderbird', 'Thunderbird', '/guide/thunderbird'),
        item('Zotero', 'Zotero', '/guide/zotero'),
        item('常见问题', 'FAQ', '/guide/faq'),
        item('隐私政策', 'Privacy policy', '/guide/privacy'),
        item('赞助与支持', 'Support', '/guide/support'),
      ],
    },
  ]
}

const theme = (en = false): DefaultTheme.Config => ({
  siteTitle: false,
  nav: [
    {
      text: en ? 'Documentation' : '使用文档',
      link: en ? '/en/docs/' : '/docs/',
      activeMatch: '^/(en/)?(docs/|guide/(?!faq(?:\\.html)?$)|config/(?!translation-engines(?:\\.html)?$))',
    },
    {
      text: en ? 'Providers' : '翻译服务',
      link: en ? '/en/config/translation-engines' : '/config/translation-engines',
    },
    {
      text: en ? 'FAQ' : '常见问题',
      link: en ? '/en/guide/faq' : '/guide/faq',
    },
  ],
  sidebar: en
    ? { '/en/docs/': guide(true), '/en/guide/': guide(true), '/en/config/': guide(true) }
    : { '/docs/': guide(), '/guide/': guide(), '/config/': guide() },
  outline: {
    level: [2, 3] as [number, number],
    label: en ? 'On this page' : '本页目录',
  },
  docFooter: { prev: en ? 'Previous' : '上一篇', next: en ? 'Next' : '下一篇' },
  sidebarMenuLabel: en ? 'Menu' : '目录',
  returnToTopLabel: en ? 'Back to top' : '回到顶部',
  darkModeSwitchLabel: en ? 'Appearance' : '外观',
  lightModeSwitchTitle: en ? 'Switch to light theme' : '切换浅色',
  darkModeSwitchTitle: en ? 'Switch to dark theme' : '切换深色',
  langMenuLabel: en ? 'Language' : '切换语言',
  lastUpdated: { text: en ? 'Last updated' : '最后更新' },
  footer: {
    message: en
      ? `${brandTaglines['en-US']} · <a href="/en/guide/privacy">Privacy policy</a>`
      : `${brandTaglines['zh-CN']} · <a href="/guide/privacy">隐私政策</a>`,
    copyright: '© FluentRead · GPL-3.0',
  },
})

export default defineConfig({
  title: '流畅阅读',
  description: `${brandTaglines['zh-CN']} 一款开源的浏览器双语翻译插件。`,
  lang: 'zh-CN',
  appearance: true,
  base: '/',
  vite: {
    css: {
      postcss: {
        plugins: [],
      },
    },
  },
  sitemap: { hostname: 'https://read.thinkstu.com' },
  transformHead({ pageData }) {
    if (pageData.relativePath === '404.md') {
      return [['meta', { name: 'robots', content: 'noindex' }]]
    }
    let route = pageData.relativePath.replace(/index\.md$/, '').replace(/\.md$/, '')
    route = route.replace(/^(en\/)?guide\/$/, '$1docs/')
    route = route.replace(/^(en\/)?writing-assistant$/, '$1guide/writing-assistant')
    route = route.replace(/^(en\/)?guide\/privacy-policy$/, '$1guide/privacy')
    const canonical = `https://read.thinkstu.com/${route}`
    const opposite = route.startsWith('en/') ? route.slice(3) : `en/${route}`
    return [
      ['link', { rel: 'canonical', href: canonical }],
      [
        'link',
        { rel: 'alternate', hreflang: route.startsWith('en/') ? 'en' : 'zh-CN', href: canonical },
      ],
      [
        'link',
        {
          rel: 'alternate',
          hreflang: route.startsWith('en/') ? 'zh-CN' : 'en',
          href: `https://read.thinkstu.com/${opposite}`,
        },
      ],
      ['meta', { property: 'og:type', content: 'website' }],
      ['meta', { property: 'og:url', content: canonical }],
    ]
  },
  lastUpdated: true,
  transformPageData(pageData) {
    if (!pageData.relativePath || pageData.relativePath === '404.md') return
    const { docsLatestMs, themeLatestMs, dirtyDocs } = getRealtimeTimestamps()
    let latest = pageData.lastUpdated ?? 0

    if (HUB_RELATIVE_PATHS.has(pageData.relativePath)) {
      latest = Math.max(latest, docsLatestMs)
    } else {
      const repoRel = `docs/${pageData.relativePath}`
      const dirtyMtime = dirtyDocs.get(repoRel)
      if (dirtyMtime) latest = Math.max(latest, dirtyMtime)

      try {
        const content = fs.readFileSync(path.join(DOCS_DIR, pageData.relativePath), 'utf8')
        if (content.includes('<LiveDemo') || content.includes('<DocDiagram') || content.includes('<DocsHome')) {
          latest = Math.max(latest, themeLatestMs)
        }
      } catch {
        // Ignore synthetic test paths.
      }
    }

    if (latest > 0) {
      pageData.lastUpdated = latest
    }
  },
  cleanUrls: true,
  srcExclude: [
    'architecture.md',
    'testing.md',
    'testing/**',
    'reports/**',
    'maintainers/**',
    'contributing/**',
    'development/**',
    'free-translation-apis.md',
  ],
  head: [
    ['meta', { name: 'theme-color', content: '#ef4776', media: '(prefers-color-scheme: light)' }],
    ['meta', { name: 'theme-color', content: '#14171c', media: '(prefers-color-scheme: dark)' }],
    ['link', { rel: 'icon', href: '/brand-icon.webp' }],
  ],
  locales: {
    // GuideLayout provides a stable page-level switch; translated headings have different hashes.
    root: {
      label: '',
      lang: 'zh-CN',
      title: '流畅阅读',
      head: [['meta', { property: 'og:site_name', content: '流畅阅读' }]],
      themeConfig: theme(),
    },
    en: {
      label: '',
      lang: 'en',
      title: 'FluentRead',
      head: [['meta', { property: 'og:site_name', content: 'FluentRead' }]],
      description: `${brandTaglines['en-US']} An open-source browser extension for bilingual translation.`,
      themeConfig: theme(true),
    },
  },
  themeConfig: {
    logo: '/brand-icon.webp',
    siteTitle: '流畅阅读',
    socialLinks: [{ icon: 'github', link: 'https://github.com/FluentRead/FluentRead' }],
    search: {
      provider: 'local',
      options: {
        locales: {
          root: {
            translations: {
              button: { buttonText: '搜索', buttonAriaLabel: '搜索使用指南' },
              modal: {
                noResultsText: '没有找到相关内容',
                resetButtonTitle: '清空搜索',
                footer: {
                  selectText: '选择',
                  navigateText: '切换',
                  closeText: '关闭',
                },
              },
            },
          },
        },
      },
    },
  },
})
