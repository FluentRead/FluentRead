# 移动端与 Safari

在 iPhone、iPad、Android 或 Mac Safari 上双语阅读外文网页，请按设备选择对应方案。桌面 ZIP 包不能直接安装到 iPhone。

## 选择安装方式

| 设备与浏览器 | 安装入口 | 支持范围 |
| --- | --- | --- |
| **Android Edge** | 在 Edge 扩展商店搜索**流畅阅读**安装 | 完整扩展能力（视版本与权限策略而定） |
| **Android Firefox** | 扩展管理器或 [Mozilla Add-ons](https://addons.mozilla.org/en-US/firefox/addon/%E6%B5%81%E7%95%85%E9%98%85%E8%AF%BB/)（见 [Mozilla 帮助](https://support.mozilla.org/en-US/kb/find-and-install-add-ons-firefox-android)） | 核心网页与划词扩展能力 |
| **Android Via** | [安装独立油猴脚本](/guide/userscript#via-安装与排查) | 核心网页双语与划词翻译 |
| **Safari Userscripts** | [安装 Safari 脚本](/guide/userscript#safari-userscripts-安装与排查)（iOS / iPadOS / macOS） | 核心网页与划词（不含字幕、OCR 与圈选） |
| **Safari 原生扩展** | 使用下方 Xcode 源码步骤本地构建 | Safari / iOS 26+ 开发预览，暂无 App Store 包 |

## 手机端日常阅读

1. **翻译整页**：打开普通 HTTP(S) 网页，点击扩展菜单或悬浮球中的**翻译**；再点一次还原原文。切换语言或服务前请先还原。
2. **划词翻译**：长按选中文字并拖动手柄，保持选区不取消（即使弹出系统复制条），轻点浮出的流畅阅读图标。
3. **快速切服务**：在面板中搜索服务或模型；在**划词翻译 → 更多设置**点**返回页面**可快速回到阅读标签页。
4. 若旋转屏幕或后台切回导致网页重载，等待加载完成后再次点击翻译即可。

## 移动端视频字幕

视频字幕仅在扩展版提供。在 YouTube 网页播放器中先打开原生字幕即可启用双语字幕；若此前手动关闭过，可前往**设置 → 翻译与交互 → 视频字幕**重新开启。

::: info iOS 系统全屏播放器限制
iOS 原生全屏播放器会遮挡网页自定义浮层。Safari 原生预览版会自动准备名为 **FluentRead** 的系统字幕轨，并在进入系统全屏时自动切换显示（退出后恢复站点原字幕轨）；若你在系统字幕菜单手动关闭或切换为其他轨道，FluentRead 会尊重你的选择不再强行覆盖。你也可以随时在 iOS 字幕菜单重新勾选 **FluentRead**，或退出系统全屏在网页内直接观看带样式的双语字幕。
:::

## Safari 预览版

原生扩展面向 **Safari / iOS 26+**，请勿与 Safari Userscripts 在同一网页同时启用：

- **分级授权**：首次使用需分别授予网页访问与翻译服务域名权限。免费翻译仅尝试已授权域名，拒绝后不会反复弹窗。
- **能力边界**：已接入图片 OCR 与翻译（同源扩展页通道）、圈选翻译、扩展内朗读，以及 **WebDAV**（Safari 默认选中）与 **GitHub Gist** 云同步。浏览器内置翻译及依赖浏览器 OAuth 弹窗的云同步（Google Drive、OneDrive、Dropbox）在 Safari 不可用。
- **容器与元数据**：原生容器引导页支持 8 种语言并同步高清图标；Xcode 打包兼容 `project.pbxproj` 与新版 macOS `project.xcproj`，自动写入版本号、分类、`PrivacyInfo.xcprivacy` 与沙盒/网络 entitlements。
- **从源码构建**：需要 macOS、完整 Xcode，以及 `.nvmrc` / `package.json` 要求的 Node.js 与 pnpm：

```sh
pnpm safari:check
pnpm build:safari
pnpm safari:verify
pnpm safari:package --bundle-id org.example.FluentRead --build-number 1 --build-unsigned
pnpm safari:verify-project .output/safari-xcode --bundle-id org.example.FluentRead --build-number 1
pnpm verify:store-preflight -- --target safari --safari-project .output/safari-xcode --out-dir reports/release/preflight
pnpm safari:signing-preflight --team-id <YOUR_10_CHAR_TEAM_ID> --bundle-id org.example.FluentRead --emit-export-options .output/safari-export-options
```

请将示例 Bundle ID 替换为你的专属标识，在 Xcode 打开 `.output/safari-xcode`（重复构建可传 `--project-location`）配置 Apple Developer 签名并安装到设备或模拟器，随后在系统 **Safari 扩展**设置中开启 **FluentRead**。

> 当前验证状态：自动化检查已覆盖 Safari 模拟器设置、权限、网页翻译/还原及 Android 模拟器核心流程。真机触控、全屏视频与后台恢复仍在持续完善中，待真机验收完成后开放正式商店声明与 Safari 上架。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/userscript">油猴脚本安装与排查 →</a>
    <a href="/guide/offline-install">离线下载与安装 →</a>
    <a href="/config/backup-sync">备份与同步 →</a>
  </div>
</div>
