/**
 * @file entrypoints/youtubeEmbed.content.ts
 * 文件职责：作为 YouTube /embed/、Coursera 课程与 Vimeo 嵌入媒体的超轻量 document_start 引导入口，避免在无关顶层页面与广告/第三方 iframe 分配隔离世界与解析字幕引导脚本。
 * 主要内容：限定精准主机匹配范围（含 youtube-nocookie.com 根域），仅包含零配置、零 Vue 的轻量 URL 与音视频存在检测，确认存在真实媒体后按需请求后台向当前子 frame 注入完整字幕运行时。
 * 模块边界：不静态引入视频字幕、配置 store 或语言包，不产生 CSS 资产，也不读取父 frame DOM。
 */
import {startYoutubeEmbedBootstrap} from '@/src/app/content/youtubeEmbedBootstrap';

export default defineContentScript({
  matches: [
    '*://*.youtube.com/embed/*',
    '*://youtube.com/embed/*',
    '*://*.youtube-nocookie.com/embed/*',
    '*://youtube-nocookie.com/embed/*',
    '*://coursera.org/learn/*/lecture/*',
    '*://www.coursera.org/learn/*/lecture/*',
    '*://vimeo.com/*',
    '*://www.vimeo.com/*',
    '*://player.vimeo.com/*',
  ],
  allFrames: true,
  runAt: 'document_start',
  main: startYoutubeEmbedBootstrap,
});
