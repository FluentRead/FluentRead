# 在 Thunderbird 中翻译邮件

流畅阅读提供独立的 Thunderbird MailExtension 插件（支持 Thunderbird 140 ESR 及更高版本），可翻译正在阅读的 HTML 与纯文本邮件正文。它与 Firefox 扩展使用独立 ID，分别保存设置。

<GuideVisual kind="email" />

## 下载与安装

### 方式一：直接下载预构建安装包（推荐）

1. 前往 GitHub Releases 页面下载对应版本的 `fluent-read-<版本>-thunderbird.xpi`。
2. 在 Thunderbird 140 ESR 或更高版本中打开 **附加组件和主题**，点击右上角齿轮图标选择 **从文件安装附加组件**，选中下载的 XPI 文件完成安装。
3. 点击主工具栏上的流畅阅读图标，选择翻译服务、语言和显示模式。

### 方式二：从源码本地构建与校验

1. 在流畅阅读源码目录运行 `pnpm build:thunderbird`，生成 `.output/fluent-read-<版本>-thunderbird.xpi`。
2. 运行 `pnpm verify:thunderbird` 校验清单权限、运行时资源与 XPI 字节一致性。
3. 在 Thunderbird 140+ 中通过 **从文件安装附加组件** 安装生成的 XPI。

## 阅读与翻译邮件

- **一键翻译与恢复**：打开任意邮件，点击邮件阅读工具栏的 **FluentRead**（翻译 / 恢复当前邮件）按钮，即可在原文与翻译视图间切换；工具栏角标会同步显示翻译中（`…`）、已完成（`✓`）和失败（`!`）状态。
- **已打开邮件即时可用**：安装或重启后，已经打开的邮件会自动补注入脚本；若个别邮件尚未注入，点击邮件工具栏按钮也会按需注入并启动翻译，无需手动重开邮件。
- **纯文本与 HTML 邮件**：同时支持 HTML 邮件与 Thunderbird 纯文本 / flowed 邮件正文，并自动跳过邮件签名（`.moz-signature` / `.moz-txt-sig`）与引用前缀（`.moz-cite-prefix`），避免污染信头与签名。
- **3-pane 列表切换**：在 3-pane 邮件列表中切换不同邮件时，翻译状态与工具栏角标会自动重置；开启全局自动翻译后，新显示的邮件会自动翻译。

翻译会将邮件正文发送给所选翻译服务，请按邮件保密要求选择合适的服务（例如本地模型或自建接口）。插件仅作用于正在阅读的邮件正文，不干预撰写窗口；目前在 Thunderbird 中不提供图片 OCR、圈选翻译、侧边栏翻译中心、文档翻译和本地语音播放。

## 相关文档

- [选择翻译服务](/config/translation-engines)
- [数据与隐私](/guide/privacy)
