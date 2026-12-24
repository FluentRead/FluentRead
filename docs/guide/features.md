# 功能全景

按日常场景速览流畅阅读的核心能力。**工具栏弹窗**负责当前页面的即时操作，**设置中心**管理全局服务与规则。

<span id="页面悬浮球"></span>
<span id="按钮和操作文字只显示译文"></span>
<span id="补充翻译菜单和动态界面"></span>
<span id="时间数字与持续变化的内容"></span>
<span id="调整段落处理方式"></span>
<span id="右键翻译"></span>
<span id="局部翻译"></span>

## 网页阅读

整页双语通读、悬停查单段、外语回复与多引擎对照，都能在不离开原网页的情况下完成。

<LiveDemo kind="webpage-live" />

- [全文与局部翻译](/guide/webpage-translation)：切换双语或仅译文、框选正文区块，并支持学术论文一键双语打开。
- [悬浮段落翻译](/guide/hover-translation)：鼠标指到段落后按 <kbd>Control</kbd> 即时译出，再按恢复原文。
- [输入框翻译](/guide/input-translation)：在聊天或邮件框写母语，连按三下 <kbd>Space</kbd> 转为外语，绝不自动发送。
- [翻译中心与侧边栏](/guide/translation-center)：并行对比多家译文，或在浏览器侧边栏随时贴入文本翻译。
- [智能高亮](/guide/information-highlight)：本机标出长文关键词与信息焦点，帮助快速扫读。
- [快捷键](/guide/custom-hotkey)：自定义全套按键，支持两点选取和最多 8 套独立方案。

## 查词与写作

划选生词或长难句弹出轻量词卡，查词典、听朗读、拆解句法并收藏复习。

<LiveDemo kind="selection-live" />

- [划词翻译](/guide/deepseek-harness)：查看词典音标、多源朗读、按需调用 AI 精讲并一键收藏。
- [学习中心与词书](/guide/vocabulary-book)：按间隔回忆复习生词、导出 Anki，并在新网页自动标记再次遇见。
- [词典与学习卡](/guide/dictionaries)：导入 MDict、StarDict、DSL 与 Yomitan 离线词典，支持 AnkiConnect 同步。
- [词性与句法](/guide/sentence-analysis)：以可视化层次拆解长难句的主谓宾与词性作用。
- [双语分享卡片](/guide/share-cards)：本机一键生成双语引文图片，方便复制或保存。
- [写作助手](/guide/writing-assistant)：在 Gmail、GitHub、X 等编辑器旁结合上下文起草与润色。

## 文档翻译

支持 19 种文档格式（22 种扩展名，含原生 `.doc`/`.ppt`/`.xls` 与最高 300 MB PDF）在浏览器本机解析与导出。PDF 支持原版左右对照、嵌入图 OCR 翻译、流式重排、扫描件 OCR 与批注校订。

<LiveDemo kind="document-live" />

- [文档翻译](/guide/document-translation)：本地处理 PDF、EPUB、Office、LaTeX、Markdown 与常见字幕文件。

## 图片与视频

图片识字、擦字与视频离线语音转写全部在本机运行，原图与音轨不离开设备。

<LiveDemo kind="video-live" />

- [图片与漫画翻译](/guide/image-translation)：本机 PaddleOCR 识字搭配 LaMa 擦字，支持漫画滚动连续预译。
- [圈选翻译](/guide/area-translation)：按 <kbd>Shift</kbd> + <kbd>Z</kbd> 框选任意图表、海报或暂停的视频画面直接译出。
- [视频与会议字幕](/guide/video-subtitles)：覆盖 YouTube、B 站、X、Netflix、网页会议双语字幕与本地转写。

## 服务与隐私

默认的**免费翻译服务组合**内置 22 家免费服务，也可按场景指派云 API、AI 大模型或本机离线模型，并配合隐私脱敏与网站规则使用。

<LiveDemo kind="engines-live" />

- [翻译服务与模型](/config/translation-engines)：按功能分流引擎、组合回退、多 Key 轮换与本机离线模型。
- [翻译隐私防护](/config/privacy-protection)：发往云端前本机自动脱敏并还原，或命中敏感词直接拦截。
- [译文外观](/config/appearance)：切换译文风格、自定义 CSS、界面皮肤与双语逐句同步高亮。
- [术语库](/guide/glossary)：统一专有名词译法或保留原名，支持从论文自动提取术语。
- [网站规则](/config/site-adaptation)：按主域名配置自动翻译、仅译文、禁用扩展或自定义正文范围。
- [备份与同步](/config/backup-sync)：本地完整备份、6 小时自动快照，以及 Google Drive、Dropbox、GitHub Gist、浏览器原生同步、WebDAV 与可选 OneDrive 端到端加密云同步。
- [翻译统计](/guide/translation-stats)与[模型用量](/guide/model-usage)：查看请求规模、耗时、缓存命中与 AI Token 用量。

### 请求限制 {#请求限制}

服务提示限流或请求过快时，前往[请求限制](/config/#请求限制)降低全局或单服务并发即可。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/getting-started">快速开始 →</a>
    <a href="/config/">设置中心导览 →</a>
    <a href="/config/translation-engines">翻译服务与模型 →</a>
  </div>
</div>
