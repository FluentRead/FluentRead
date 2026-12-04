# Thunderbird 邮件翻译

面向 **Thunderbird 140 ESR+** 的独立 MailExtension 插件，一键双语对照翻译 HTML 与纯文本邮件正文，自动跳过签名与引用头。

## 安装方式

### 预构建 XPI

1. 前往 [GitHub Releases 最新版本](https://github.com/FluentRead/FluentRead/releases/latest) 下载 `fluent-read-<版本>-thunderbird.xpi`。
2. 在 Thunderbird 140+ 中打开**附加组件和主题 → 右上角齿轮 → 从文件安装附加组件**，选中该 XPI 文件。
3. 点击主工具栏上的**流畅阅读**图标，先选好翻译服务、目标语言与显示模式。

### 从源码构建

在仓库根目录执行以下命令生成 `.output/fluent-read-<版本>-thunderbird.xpi`，校验 manifest、运行资源与逐字节一致性后，按上方步骤从文件安装：

```sh
pnpm build:thunderbird
pnpm verify:thunderbird
```

## 邮件阅读与翻译

- **一键翻译与还原**：打开任意邮件，点击邮件显示工具栏的 **FluentRead** 按钮即可切换双语译文或还原原文。按钮角标实时反映状态：翻译中（`…`）、已完成（`✓`）、失败（`!`）。
- **已打开邮件直接生效**：启动插件时自动注入已打开的邮件标签页；个别邮件尚未注入时，点击工具栏按钮会按需注入，无需重开邮件。
- **兼容 HTML 与纯文本**：自动跳过常见邮件签名（`.moz-signature` / `.moz-txt-sig`）与回复引用前缀（`.moz-cite-prefix`），不破坏原邮件版式。
- **三栏切换与自动翻译**：在三栏视图切换邮件时自动重置状态与角标。开启全局自动翻译后，新打开的邮件会自动开始翻译。

## 适用范围与保密

- **支持范围**：仅作用于正在阅读的邮件正文，不干预写信窗口。暂不包含图片 OCR、圈选翻译、翻译侧栏、文档阅读器与本地语音朗读。
- **保密提醒**：翻译会把邮件正文发送给你选择的翻译服务。涉及工作或机密邮件时，请优先选用本机离线模型或企业自建接口。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/config/translation-engines">翻译服务与模型配置 →</a>
    <a href="/guide/privacy">隐私政策 →</a>
    <a href="/guide/offline-install">离线下载与安装 →</a>
  </div>
</div>
