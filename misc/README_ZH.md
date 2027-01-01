<div align="center">

<img src="../assets/brand/icon-512.png" alt="流畅阅读" width="84" />

# 流畅阅读

**让语言更近，让世界更大。**

一款开源、免费的浏览器双语翻译插件。

[**Chrome 安装**](https://chromewebstore.google.com/detail/djnlaiohfaaifbibleebjggkghlmcpcj) · [**Edge 安装**](https://microsoftedge.microsoft.com/addons/detail/kakgmllfpjldjhcnkghpplmlbnmcoflp) · [**Firefox 安装**](https://addons.mozilla.org/zh-CN/firefox/addon/%E6%B5%81%E7%95%85%E9%98%85%E8%AF%BB/) · [Safari](../docs/guide/mobile-safari.md) · [油猴脚本](../docs/guide/userscript.md)

[官网](https://read.thinkstu.com/) · [使用指南](https://read.thinkstu.com/guide/) · [▶ 56 秒宣传片](https://read.thinkstu.com/videos/fluentread-promo-zh.mp4) · [B 站完整介绍](https://www.bilibili.com/video/BV1qhHJ6uEiF/) · [English](../README.md) · [GPL-3.0](../LICENSE)

<br />

<a href="../docs/public/screenshots/readme-hero-zh.png"><img src="../docs/public/screenshots/readme-hero-zh.png" alt="流畅阅读核心能力一览：网页双语对照翻译、图片与漫画翻译、文档双语翻译与多引擎自由切换" width="820" /></a>

</div>

---

## 核心亮点

- **网页双语对照翻译** — 支持全文对照、仅译文、悬浮/划词/局部翻译、一键还原原文与网站专属规则，保留原有页面排版与阅读节奏。
- **文档、图片与漫画翻译** — 支持 19 种格式文档双语对照与导出（PDF、ePub、Word、PPT、Excel、Markdown、字幕等），并支持网页图片、漫画原位识别替换与屏幕圈选翻译。
- **开源免费，自由切换引擎** — 自 2024 年 1 月起始终开源免费；内置免费引擎装上即用，也可按需接入 DeepL、主流 AI 模型（OpenAI / Claude / Gemini / DeepSeek）或本地 Ollama / 离线模型，支持术语库与自定义译文样式。
- **视频字幕、语言学习与写作辅助** — 支持 YouTube / X / B 站与在线会议双语字幕、语境 AI 阅读卡片、离线词典与 Anki 同步、输入框翻译润色，以及 `Alt+K` 全局命令面板。

<details>
<summary><strong>查看完整能力清单、支持格式与多端生态</strong></summary>

- **网页与写作** — 全文双语对照与仅译文模式、悬浮/划词/局部翻译、原文恢复、网站专属适配规则、零下载纯本地跨段 TF-IDF 智能高亮、网页输入框翻译与润色，以及云端请求前敏感信息自动脱敏。
- **19 种文档格式** — PDF（单文件最大 300 MB，含扫描版 PDF OCR）、ePub、Word（`.docx`/`.doc`）、PowerPoint（`.pptx`/`.ppt`）、Excel（`.xlsx`/`.xls`）、LaTeX、Markdown、HTML、TXT、JSON/CSV/TSV 以及 SRT/VTT/ASS/LRC 字幕，支持双语对照阅读、逐段校订与多格式导出。
- **漫画、图片与音视频** — PaddleOCR 文字检测与 LaMa 背景修复（支持漫画连续翻译、网页图片翻译与屏幕区域圈选识别）；YouTube、X、B 站及在线会议双语字幕，无原生字幕时可调用本地 Whisper 或 Qwen3-ASR 离线生成 AI 字幕。
- **学习与个性化** — 结合段落语境解释含义、拆解句式并连续追问的 AI 阅读卡片，内置离线词典、单词本、AnkiConnect 同步与「再次遇见」网页重现复习；支持术语库、自定义提示词、译文样式与 8 种界面语言（简体中文、繁體中文、English、日本語、한국어、Français、Русский、Español）。
- **同步与集成** — 支持 Google Drive、OneDrive、Dropbox、GitHub Gist、浏览器原生同步与 WebDAV 端到端加密同步，并提供 Obsidian、Zotero、Thunderbird [第三方集成](../integrations/)。

各功能的使用方法与支持范围见[使用指南](https://read.thinkstu.com/guide/)。AI 讲解需要配置可用的 AI 服务；第三方服务的费用与可用性由服务商决定。

</details>

## 30 秒上手

1. 从上方商店安装扩展，刷新需要翻译的网页。
2. 打开流畅阅读，选择界面语言，可按需一键应用使用场景预设（学术论文、技术文档、社媒信息流、漫画、追剧学外语）。
3. 点击 **翻译页面**，或随时按 `Alt+K` 呼出全局命令面板快速操作。

各浏览器商店的版本更新可能存在时间差；油猴脚本提供核心网页翻译能力。完整支持范围见[安装指南](https://read.thinkstu.com/guide/getting-started)。

## 隐私与开源

- **默认本地保存** — 设置与学习记录默认留存本机；云端翻译前支持自动识别与脱敏敏感隐私内容。
- **端到端加密云同步（可选）** — 支持 Google Drive、OneDrive、Dropbox、GitHub Gist、浏览器原生同步与 [WebDAV](https://read.thinkstu.com/guide/webdav) 端到端加密同步（`PBKDF2-SHA256` + `HKDF` + `AES-256-GCM`）；单词本与 API 密钥默认关闭按需开启，聊天记录、翻译缓存与用量统计不参与同步。完整加密边界、各云盘授权范围与数据移除方式见[隐私政策](https://read.thinkstu.com/guide/privacy)。
- **开源协议** — 按 [GPL-3.0](../LICENSE) 开源发布，第三方组件的来源与许可见[第三方声明](../public/third-party-notices/)。

## 参与贡献与本地开发

欢迎通过 [Issue](https://github.com/FluentRead/FluentRead/issues) 报告问题或提出建议，通过 Pull Request 改进代码、文档、界面翻译及[网站适配](../docs/config/site-adaptation.md)，也欢迎在 [LINUX DO 社区](https://linux.do) 交流。

<details>
<summary><strong>展开本地开发与构建命令</strong></summary>

按 `.nvmrc` 和 `package.json` 的 `packageManager` 字段准备 Node.js 与 pnpm：

```sh
nvm install
corepack pnpm install --frozen-lockfile
corepack pnpm dev              # 启动本地开发
corepack pnpm zip              # 构建并打包 Chrome 扩展
corepack pnpm storybook        # 本地预览组件与设计系统
corepack pnpm docs:build:site  # 一并构建文档与组件展示站
```

常用目录：[扩展源码](../src/) · [第三方集成](../integrations/) · [文档源码](../docs/) · [设计系统](../docs/guide/design-system.md) · [组件预览](../docs/development/storybook/) · [测试](../tests/) · [其他浏览器打包](../docs/maintainers/releases.md#本地打包) · [Firefox 源码审核](../scripts/amo/README.md)

</details>

## 赞助与支持

流畅阅读目前每月的维护开销达数百美元，所有赞助都将全部投入项目维护。感谢每一位支持者。

**赞助伙伴**

- <img src="../docs/public/support/bilibili.svg" width="20" height="20" align="absmiddle" alt="" /> [**哔哩哔哩 Index-Translate**](https://index-translate.bilibili.com/) — 哔哩哔哩开源翻译模型，流畅阅读已内置免费接入。
- <img src="../docs/public/support/88api-icon.png" width="20" height="20" align="absmiddle" alt="" /> [**88API**](https://88api.net/sign-up?aff=vnFk) — 一站式多模型 API 平台，覆盖文本、图片、语音与视频模型，流畅阅读已内置预设。

**商业/项目赞助**：[成为赞助伙伴](https://read.thinkstu.com/guide/support#sponsorship) · [邮件联系](mailto:a1914493943@gmail.com?subject=FluentRead%20sponsorship) · [添加微信](https://read.thinkstu.com/support/wechat-contact.jpg)

<table>
<tr><th>微信赞赏</th><th>Ko-fi · 国际支持</th></tr>
<tr>
<td align="center"><a href="./approve.jpg"><img src="./approve.jpg" width="200" alt="Thinkstu 的微信赞赏码" /></a><br /><sub>使用微信扫码，点击图片可查看原图。</sub></td>
<td align="center"><a href="https://ko-fi.com/thinkstu"><strong>通过 Ko-fi 支持 thinkstu ↗</strong></a><br /><br /><sub>ko-fi.com/thinkstu</sub></td>
</tr>
</table>

## 致谢

流畅阅读的成长离不开开源社区。感谢以下项目及其贡献者的开放与分享：

- [陪读蛙](https://github.com/mengxi-ream/read-frog)
- [简约翻译](https://github.com/fishjar/kiss-translator)
- [Duo Translator](https://github.com/linuxscreen/duo-translator)
- [InfoLens](https://github.com/dqy08/InfoLens)

<!-- contributors:start -->
<a href="https://github.com/FluentRead/FluentRead/graphs/contributors">
  <table>
    <tr>
      <th>
        <br>
        <img src="https://avatars.githubusercontent.com/u/91378285?s=96&v=4" width="48" height="48" alt="Bistutu"><img src="https://avatars.githubusercontent.com/u/69024461?s=96&v=4" width="48" height="48" alt="ArietidsZ"><img src="https://avatars.githubusercontent.com/u/3325888?s=96&v=4" width="48" height="48" alt="faintbear"><img src="https://avatars.githubusercontent.com/u/267095040?s=96&v=4" width="48" height="48" alt="amanayayatu-tech"><img src="https://avatars.githubusercontent.com/u/67351121?s=96&v=4" width="48" height="48" alt="WindChimeEcho"><img src="https://avatars.githubusercontent.com/u/6224049?s=96&v=4" width="48" height="48" alt="zhitiao"><img src="https://avatars.githubusercontent.com/u/66169324?s=96&v=4" width="48" height="48" alt="ryanuo"><img src="https://avatars.githubusercontent.com/u/15028142?s=96&v=4" width="48" height="48" alt="df123"><img src="https://avatars.githubusercontent.com/u/27531296?s=96&v=4" width="48" height="48" alt="Meursau1T"><img src="https://avatars.githubusercontent.com/u/10784701?s=96&v=4" width="48" height="48" alt="memwey"><img src="https://avatars.githubusercontent.com/u/16676760?s=96&v=4" width="48" height="48" alt="hhelibeb"><img src="https://avatars.githubusercontent.com/u/360470?s=96&v=4" width="48" height="48" alt="hewigovens"><img src="https://avatars.githubusercontent.com/u/106456682?s=96&v=4" width="48" height="48" alt="RayySummers"><img src="https://avatars.githubusercontent.com/u/68281696?s=96&v=4" width="48" height="48" alt="joe0515"><img src="https://avatars.githubusercontent.com/u/26181899?s=96&v=4" width="48" height="48" alt="Traveler0014"><img src="https://avatars.githubusercontent.com/u/45133544?s=96&v=4" width="48" height="48" alt="520250"><img src="https://avatars.githubusercontent.com/u/104964583?s=96&v=4" width="48" height="48" alt="lemonteaau"><img src="https://avatars.githubusercontent.com/u/4397354?s=96&v=4" width="48" height="48" alt="seiry"><img src="https://avatars.githubusercontent.com/u/65748067?s=96&v=4" width="48" height="48" alt="JoeHQiao"><img src="https://avatars.githubusercontent.com/u/114637243?s=96&v=4" width="48" height="48" alt="RalphFH"><img src="https://avatars.githubusercontent.com/u/61247483?s=96&v=4" width="48" height="48" alt="Calcium-Ion"><img src="https://avatars.githubusercontent.com/u/51481522?s=96&v=4" width="48" height="48" alt="celadonmist"><img src="https://avatars.githubusercontent.com/u/555720?s=96&v=4" width="48" height="48" alt="pluwen"><img src="https://avatars.githubusercontent.com/u/30524126?s=96&v=4" width="48" height="48" alt="z0gSh1u"><img src="https://avatars.githubusercontent.com/u/6076894?s=96&v=4" width="48" height="48" alt="lunring"><img src="https://avatars.githubusercontent.com/u/78135443?s=96&v=4" width="48" height="48" alt="LIBai11"><img src="https://avatars.githubusercontent.com/u/23336862?s=96&v=4" width="48" height="48" alt="landvd"><img src="https://avatars.githubusercontent.com/u/31530787?s=96&v=4" width="48" height="48" alt="damingsu"><img src="https://avatars.githubusercontent.com/u/86344183?s=96&v=4" width="48" height="48" alt="LinmonK"><img src="https://avatars.githubusercontent.com/u/8399882?s=96&v=4" width="48" height="48" alt="chen86860"><img src="https://avatars.githubusercontent.com/u/113257654?s=96&v=4" width="48" height="48" alt="Alkacid"><img src="https://avatars.githubusercontent.com/u/327629069?s=96&v=4" width="48" height="48" alt="aiapienthusiast"><img src="https://avatars.githubusercontent.com/u/10754850?s=96&v=4" width="48" height="48" alt="yolo2h"><img src="https://avatars.githubusercontent.com/u/253238660?s=96&v=4" width="48" height="48" alt="SyrupyTasty"><img src="https://avatars.githubusercontent.com/u/48842933?s=96&v=4" width="48" height="48" alt="heydryft"><img src="https://avatars.githubusercontent.com/u/19927582?s=96&v=4" width="48" height="48" alt="nicho810"><img src="https://avatars.githubusercontent.com/u/57394205?s=96&v=4" width="48" height="48" alt="NaCodermer"><img src="https://avatars.githubusercontent.com/u/57748455?s=96&v=4" width="48" height="48" alt="MrWangJustToDo"><img src="https://avatars.githubusercontent.com/u/4717125?s=96&v=4" width="48" height="48" alt="jiongxuan"><img src="https://avatars.githubusercontent.com/u/19755727?s=96&v=4" width="48" height="48" alt="hu3rror"><img src="https://avatars.githubusercontent.com/u/142159803?s=96&v=4" width="48" height="48" alt="Feather-P"><img src="https://avatars.githubusercontent.com/u/73932916?s=96&v=4" width="48" height="48" alt="BalconyJH"><img src="https://avatars.githubusercontent.com/u/274179610?s=96&v=4" width="48" height="48" alt="x7lovelife-dev"><br>
        <br>
      </th>
    </tr>
  </table>
</a>
<!-- contributors:end -->

感谢每一位为流畅阅读做出贡献的朋友，包括许多未能在此一一列出的人；也感谢每一位用户包容这个仍不完美的产品。希望与你们一起，为这个世界带来更多美好。

## Star 历史

<table align="center"><tr><td>
<a href="https://star-history.com/#FluentRead/FluentRead&amp;Date"><img src="https://api.star-history.com/svg?repos=FluentRead/FluentRead&amp;type=Date" alt="FluentRead Star 历史图表" width="600" /></a>
</td></tr></table>
