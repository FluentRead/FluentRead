# FluentRead for Zotero

流畅阅读深度融入 **Zotero 7（Firefox 115 ESR）与 Zotero 8–10** 的独立开源桌面插件，自动跟随 `Zotero.locale` 切换中英文界面。内置 **24 项翻译服务**（含免密钥**智能免费加速池**、主流大模型与本地 Ollama）、主工具栏**二次确认菜单**、后台无弹窗零孤儿矢量 PDF 翻译、右侧信息栏**标题与摘要双语速译**、增强**内联划词**与默认关闭的三大阅读辅助（**段落级双语悬停高亮**、**正文智能信息高亮**、**动态段落阅读焦点聚光灯**）。

![FluentRead for Zotero 原生界面预览](../../docs/public/guides/zotero/zotero-overview.svg)

## 核心亮点

- **24 项翻译服务与多服务独立密钥库**：
  - **免费免密钥**：智能免费加速池（多路自动负载均衡与限流故障切换）、微软翻译、B站 35B 大模型、Google、讯飞听见、火山、阿里、Lara、Vivaldi。
  - **主流大模型预设**：DeepSeek、OpenAI、Claude（原生 Messages API）、Gemini（原生 `generateContent`）、通义千问、智谱 GLM、Kimi、豆包、硅基流动、OpenRouter、Groq。
  - **专业引擎与本地**：DeepL（自动区分 `:fx` Free/Pro）、DeepLX、Ollama 本地模型、自定义 OpenAI 兼容接口。
  - 各服务自动记忆模型、可选代理地址与密钥（`credentials.json` 最小权限独立存储）。
- **深度原生融入 Zotero**：
  - **主文献库工具栏二次确认菜单**：顶部品牌图标（带后台活动任务数角标）单击弹出原生确认菜单，展示真实论文标题、服务、排版与目标语言，确认后再入队；右键直达工作台。
  - **PDF 阅读器内联矢量双图标**：翻译中显示实时百分比；已译文献单击**一键切换 原文 ↔ 双语 PDF**；`✦` 图标呼出视口安全阅读辅助浮层。
  - **增强零弹窗内联划词**：支持**智能 `中 ↔ 英` 反向检测与一键切换**、双语对照切换、复制、**`+ 术语`** 一键入库、优雅降级 **TTS 朗读**、存为带页码链接的双语笔记与重译。
  - **右侧信息栏（`ItemPaneManager`）**：PDF 译文状态 + **标题与摘要分离式双语速译**（持久化缓存秒开，支持复制、存为文献笔记与重译），并支持文献右键菜单 `翻译标题与摘要`。
  - **原生偏好设置页（`PreferencePanes`）**：独立 HTML5 iframe 承载 `Zotero → 设置 → 流畅阅读`，提供连接测试、学术翻译优化、PDF 质量预设、领域术语预设与字体/译文缓存清理。
- **零孤儿矢量 PDF 导出与性能架构**：
  - 与主应用共享矢量排版管道（中文字体子集嵌入、舒适中文行距、**PDF 书签目录自动翻译**、`pdfBlockRasterizer` 单块缺字微补丁），支持 **轻量省空间 / 均衡 / 高保真** 导出质量与按任务**页码范围**（仅译目标页省 Token）。
  - 后台常驻单例 Runner 帧独立托管 PDF 引擎与 1024 条持久化 `cache.json`，工作台零重复打包 PDF 引擎，关闭窗口不中断翻译，导出后立即释放源字节内存。
- **三大阅读辅助（默认全部关闭，关闭时零重排开销）**：
  - **双语悬停逐句高亮**：段落分块 + 顶边纵坐标 + 引文锚点精准同步，杜绝跨段跳动。
  - **智能信息高亮**：按正文段落评分并过滤作者/机构/邮箱/短标题/纯引文，视口裁剪与 rAF 分帧渲染。
  - **动态段落阅读焦点聚光灯**：自动识别并完整照亮当前悬停段落（双语页同步照亮对应段），页边距平滑回落为柔和引导带。

## 安装与构建

### 方式一：从 GitHub Releases 安装（推荐）

1. 前往 [FluentRead GitHub Releases 最新版本](https://github.com/FluentRead/FluentRead/releases/latest) 下载对应版本的 `fluent-read-<version>-zotero.xpi`。
2. 在 Zotero 桌面版中打开 **工具 → 插件**，点击右上角齿轮菜单，选择 **从文件安装插件**，选择下载的 XPI 文件。
3. 打开 **Zotero 设置 → 流畅阅读** 选择翻译服务（默认微软翻译或智能免费加速池免密钥即开即用），在主工具栏点击图标确认即可开始翻译。

### 方式二：从源码构建

在 [FluentRead](https://github.com/FluentRead/FluentRead) 仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm test:zotero
pnpm build:zotero
pnpm verify:zotero
```

产物为 `integrations/zotero/dist/fluentread-zotero.xpi`。此安装包是独立的 Zotero 插件，无需安装流畅阅读浏览器扩展，也不会读取浏览器扩展的密钥或设置。

## 模块结构

- `bootstrap.js`：Zotero 插件生命周期与 `content` / `locale` chrome 协议注册。
- `native.ts` / `nativeReaderUI.ts` / `nativeItemPane.ts` / `nativeStyles.ts`：主工具栏二次确认菜单、阅读器内联 SVG 双图标与增强划词、右侧 `ItemPaneManager`（含缓存标题/摘要双语卡）、`PreferencePanes`、`MenuManager` 与可选状态列。
- `serviceCatalog.ts`：3 分组 24 项翻译服务元数据、协议定义、默认端点/推荐模型与显示名格式化。
- `readingAssist.ts`：基于空间 `PageBlock[]` 聚类的段落级双语悬停高亮、正文过滤智能信息高亮与动态段落阅读焦点聚光灯（含关闭态零重排与视口分帧优化）。
- `runner.ts` / `runner.html`：隐藏后台常驻帧，托管单例矢量 PDF 引擎、持久断点队列与持久化 `cache.json`。
- `workspace.{html,css,ts}`：遵循 FluentRead `DESIGN.md` 的轻量任务工作台（挂载共享 `LiveQueueBridge`，零重复 PDF 引擎，支持按任务页码范围、批量重试失败项与 4 分组设置子视图）。
- `preferences.{xhtml,html,css,ts}`：XUL 容器 + HTML5 iframe 原生设置页（24 项服务配置、学术优化、领域术语预设与字体/译文缓存管理）。
- `platform.ts` / `queue.ts` / `engine.ts` / `translation.ts` / `translationCache.ts` / `settings.ts` / `fontCache.ts` / `compat.ts` / `icons.ts`：多服务凭据库、持久化原子缓存、PR #1563 矢量导出与微补丁适配、学术风格与自定义提示词、页码范围过滤及矢量图标工厂。

此集成按 FluentRead 的 GPL-3.0 协议独立实现，XPI 内随附第三方依赖的授权说明。
