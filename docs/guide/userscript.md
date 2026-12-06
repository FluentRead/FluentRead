# 油猴脚本

在无法安装浏览器扩展的环境中，可通过 Tampermonkey、Violentmonkey、Via 或 Safari Userscripts 运行核心网页双语与划词翻译。

安装后刷新普通网页，点击边缘悬浮球即可开始使用。

## 快速安装

1. 在浏览器中安装并启用兼容的脚本管理器（如 Tampermonkey、Violentmonkey、ScriptCat 或 iOS Safari Userscripts）。
2. 直接点击固定安装直链 **[一键安装最新油猴脚本 (`fluent-read.user.js`)](https://github.com/FluentRead/FluentRead/releases/latest/download/fluent-read.user.js)**，或前往 [FluentRead GitHub Releases 最新版本](https://github.com/FluentRead/FluentRead/releases/latest) 下载对应版本的 `fluent-read-*-userscript.user.js`。脚本已内置 `@updateURL`（指向轻量的 `fluent-read.meta.js`）与 `@downloadURL`，后续版本由脚本管理器自动检查并更新。
3. 确保浏览器中只启用了**一个**流畅阅读脚本副本。刷新普通 HTTP(S) 网页，点击悬浮球即可翻译、打开快捷面板或进入完整设置中心。

::: tip Chromium 浏览器用户脚本权限
在 Chrome 或 Edge（含 Android Edge）中使用 Tampermonkey 时，可能需要手动开启「允许运行用户脚本」，详见 [Tampermonkey FAQ Q209](https://www.tampermonkey.net/faq.php?q=Q209)。
:::

## Via 浏览器 {#via-安装与排查}

1. 从 GitHub Releases 下载最新 `.user.js`，或在仓库根目录运行 `pnpm test:userscript` 生成统一独立版 `.output/userscript/fluent-read.user.js`（内置全部依赖、快捷面板与完整设置中心）。
2. 在 Via 打开**设置 → 脚本 → + → 导入脚本**，选中该 `.user.js` 文件并启用，同时停用其他流畅阅读副本。
3. 打开普通网页。若看不到悬浮球，请检查脚本总开关、网址是否为 HTTP(S) 协议以及已安装版本。

## Safari 脚本 {#safari-userscripts-安装与排查}

1. 从 App Store 安装 **Userscripts**，在系统 Safari 扩展设置里启用并授予网站访问权限。
2. 将从 GitHub Releases 下载或本地构建的 `.user.js` 放入 Userscripts 目录并在扩展弹窗刷新列表。
3. 确认 **Enable Injection** 已开启，刷新网页后点击悬浮球打开流畅阅读设置（Safari Userscripts 无脚本菜单命令）。
4. 按弹窗提示分别授予网页访问与翻译服务域名权限，详见 [Userscripts 文档](https://github.com/quoid/userscripts/tree/release/4.x.x)。

## 能力范围与存储

- **已包含**：网页双语翻译与还原、划词与悬浮翻译，以及管理器支持时的输入框翻译、段落复制与在线朗读；支持免费、云端、AI 与自定义服务。
- **不包含**：图片/漫画 OCR、圈选翻译、浏览器内置翻译、视频双语字幕、文档阅读器、写作助手、翻译统计/模型用量，以及扩展右键菜单与弹窗布局定制。
- **存储与语言**：配置保存在脚本管理器私有存储中。中英文界面内置于脚本；日/韩/法/俄/西语界面在切换时从 jsDelivr 或 GitHub 拉取一次并本地缓存，请求不含网页文字或密钥（离线未缓存时回退中文）。

## 从源码构建

在仓库根目录安装依赖后，执行统一独立版构建：

| 构建命令 | 输出文件 | 适用场景 |
| --- | --- | --- |
| `pnpm test:userscript` | `.output/userscript/fluent-read.user.js` 与 `.output/userscript/fluent-read.meta.js` | **统一独立版（全管理器通用）**：零远程 `@require` 依赖，内置快捷面板、完整设置中心与轻量自动更新元信息 |

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/mobile-safari">移动端与 Safari →</a>
    <a href="/config/translation-engines">翻译服务与模型配置 →</a>
    <a href="/guide/privacy">隐私政策 →</a>
  </div>
</div>
