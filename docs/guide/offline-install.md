---
title: 离线下载与安装
description: 无法访问官方扩展商店时，通过官方 ZIP 安装包手动安装并安全升级流畅阅读。
---

# 离线下载与安装

当扩展商店无法访问时，可下载官方 ZIP 包并在 `chrome://extensions`（Edge 为 `edge://extensions`）手动加载使用。

<LiveDemo kind="pin-toolbar" />

> 提示：「离线安装」指不经过扩展商店安装。如需断网翻译，请配置[本机离线模型](/config/translation-engines#本地模型翻译)或[浏览器内置翻译](/guide/chrome-translator)。

## 下载官方安装包

前往 [GitHub Releases 最新版本](https://github.com/FluentRead/FluentRead/releases/latest)，展开 **Assets** 按平台下载对应安装包：

| 平台 | 选择文件 | 说明 |
| --- | --- | --- |
| **Chrome** | `*-chrome.zip` | 适用于桌面 Chrome 及常见 Chromium 浏览器 |
| **Edge** | `*-edge.zip` | 适用于桌面 Edge（旧版无 Edge 包时可用 Chrome 包） |
| **Thunderbird** | `*-thunderbird.xpi` | 详见[Thunderbird 邮件翻译](/guide/thunderbird) |
| **Zotero** | `*-zotero.xpi` | 详见[Zotero 文献翻译](/guide/zotero) |

- 请勿下载 `-sources.zip` 或 GitHub 自动生成的 **Source code**，源码包无法直接加载。如需校验完整性，可一并下载同版本的 `SHA256SUMS.txt`。
- 也可通过 [CRX搜搜](https://www.crxsoso.com/webstore/detail/djnlaiohfaaifbibleebjggkghlmcpcj) 获取镜像包，下载前请核对版本号。

## 手动加载扩展

1. 将下载的 ZIP 解压到一个**不会误删的固定目录**，安装后需长期保留。
2. 在地址栏输入 `chrome://extensions`（Edge 输入 `edge://extensions`）并回车。网页链接无法直接打开浏览器内部地址。
3. 打开页面右上角的**开发者模式**开关。
4. 点击**加载已解压的扩展程序**，选中里面直接包含 `manifest.json` 的目录。
5. 将流畅阅读固定到工具栏，并刷新此前已打开的网页即可开始使用。

## 安全升级版本 {#更新离线安装的版本}

手动加载的版本不会自动接收商店更新。按以下三步升级可完整保留你的配置与学习记录：

1. 先前往**设置 → 系统与数据 → 备份与恢复**导出一次[本地完整备份](/config/backup-sync#本地完整备份)，并备份原安装目录。
2. 下载新版 ZIP，将解压后的文件**直接覆盖到原来的安装目录**，复用原目录可避免装出两个扩展副本。
3. 回到 `chrome://extensions`（或 `edge://extensions`），点击流畅阅读卡片上的**重新加载**，再刷新网页。

> 若不慎装出两个副本，请先停用新副本，确认旧副本数据已导出后再决定保留哪一个（扩展 ID 不同的旧包不会自动迁移数据）。商店安装的版本由商店自动更新即可。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/getting-started">快速开始 →</a>
    <a href="/config/translation-engines#本地模型翻译">本机离线模型 →</a>
    <a href="/config/backup-sync">备份与同步 →</a>
  </div>
</div>
