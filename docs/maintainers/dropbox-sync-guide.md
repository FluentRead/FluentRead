# Dropbox 配置同步：从创建应用到生产审批

核对日期：2026-12-05。适用于 FluentRead 重新设计的云同步架构中的 Dropbox 集成（基于 Dropbox OAuth 2.0 授权码 + S256 PKCE、`token_access_type=online`、Scoped App Folder 与共享 `src/platform/oauth/pkceSession.ts` 会话层）。

> 面向维护者：当前仓库已内置 FluentRead 官方公开 Dropbox App key（`j4xsci8j10d7j53`，Scoped access + App folder，**不含 App secret**），默认构建即可用于开发与测试账号联调；如需对接独立开发应用，可通过环境变量 `WXT_DROPBOX_APP_KEY` 覆盖。**面向所有公开用户开放前，仍须在 Dropbox App Console 完成 Production Approval（生产审批）。**

若通过自定义构建显式覆盖为空值（未配置 App key），扩展会安全降级并提示“当前构建未配置 Dropbox App Key”（`settings.dropbox.error.notConfigured`），不会打开注定失败的授权窗口。本页为维护者文档（位于 `docs/maintainers/`，不进入 VitePress 官网输出）；面向用户的数据处理说明见[隐私政策](../guide/privacy.md)与 [Privacy policy](../en/guide/privacy.md)。

## 当前官方应用配置状态

| 配置项 | 当前值 / 状态 |
| --- | --- |
| 公开 App key（默认常量） | `j4xsci8j10d7j53`（`DROPBOX_DEFAULT_APP_KEY`，公开标识，非密钥） |
| 访问类型 | **Scoped access** + **App folder**（绝不使用 Full Dropbox 或 App secret） |
| 官方 Chrome Web Store 回调 URI | `https://djnlaiohfaaifbibleebjggkghlmcpcj.chromiumapp.org/dropbox` |
| 审批状态 | **开发模式测试可直接联调**；面向全体公开用户正式开放前，**仍需在 Dropbox App Console 完成 Production Approval** |

## 1. 架构升级与能力范围

相较早期实现，当前 Dropbox 同步已接入 FluentRead 统一云同步框架，包含以下关键升级：

- **主动触发的一次性同步**：授权 → 预览 → 确认 → 清理临时令牌，不做后台定时轮询。账号信息、同步时间与比较基线独立存储于 `local:dropboxEncryptedSyncState`，与 Google Drive / OneDrive / GitHub Gist / 浏览器原生同步 / WebDAV 互不干扰。
- **分级同步范围与学习资产**：
  - **基础配置（v2）**：始终开启，恢复或合并时保留本机密钥与连接设置。
  - **敏感配置（v1）**：默认关闭，需阅读风险并勾选同意后才纳入 API Key、服务凭据、鉴权请求头、自定义请求体与私密提示词。本次 Dropbox 短期访问令牌**绝不**写入配置备份。
  - **学习资产（默认关闭，按需开启）**：支持**单词本**（含复习调度、掌握度、笔记及独立开关的来源上下文）、**个人校订**与**阅读材料元数据**（不含本地大型文件）；不包含聊天记录、用量统计与最近文档。
- **端到端加密（E2EE v3）**：
  - 本机使用 `PBKDF2-SHA256`（600,000 次迭代）派生 `AES-256-GCM` 密钥并绑定认证附加数据（AAD），预览到确认的同一事务复用不可导出 `CryptoKey` 并在结束时立即清理。
  - 支持**默认加密（v1 内置公开应用口令）**与**自定义口令（v3 应用绑定零知识保护，至少 6 位，联合应用域标识派生且 AAD 绑定 `keyMode: "custom"` / `app-bound`，兼容旧版 v2 自动升级）**；口令经 `cloudPassphraseStore('dropbox')` 管理，绝不进入 `browser.storage.sync`、配置导出、日志或云端文件。
- **基于 `rev` 的条件写入与安全删除（`files/delete_v2`）**：
  - 每次读取均记录 Dropbox 文件的 `rev` 并标记 `conditionalVersion: true`；更新文件按 `mode: { ".tag": "update", update: rev }` 条件写入，首次创建按 `add`（不自动重命名）写入。
  - 删除云端备份调用 `POST https://api.dropboxapi.com/2/files/delete_v2` 并附带 `parent_rev: previous.version`；若文件已被其他设备修改返回 `409 conflict`，扩展立即中止删除并要求重新预览；若文件已不存在（`path_lookup/not_found`）则按幂等完成并清理本机同步记录。
- **MV3 会话安全**：短期令牌以 `token_access_type=online` 申请，暂存于 `browser.storage.session`（键名 `fluentreadDropboxSyncSession`），可平滑跨 MV3 Service Worker 休眠保持本次事务，结束后立即销毁；**不请求也不保留 `refresh_token`**。

## 2. 原理与文件保存位置

扩展属于公开客户端，无法安全隐藏 App secret，因此严格采用 **OAuth 2.0 Authorization Code + S256 PKCE**（参见 [Dropbox OAuth 指南](https://docs.dropboxapi.com/dropbox-api/docs/oauth)）：

```mermaid
sequenceDiagram
    actor U as 用户
    participant UI as 设置页
    participant BG as 扩展后台 (pkceSession)
    participant DB as Dropbox OAuth / API
    participant F as Apps/<应用名>
    U->>UI: 点击立即同步
    UI->>BG: prepare (校验可信设置页发送者)
    BG->>DB: App key + state + S256 challenge + 4 项最小 scope + token_access_type=online
    DB->>U: 登录并确认授权
    DB-->>BG: 回调 code + state (校验精确匹配)
    BG->>DB: code + code_verifier (无 App secret)
    DB-->>BG: 短期 Access Token (无 refresh_token)
    BG->>BG: 暂存至 browser.storage.session
    BG->>F: 读取 /fluentread-config.encrypted.json 及 rev
    BG-->>UI: 账号邮箱、脱敏差异与学习资产摘要、预览 ID
    U->>UI: 确认保存 / 恢复 / 合并或安全删除
    UI->>BG: commit / commitDelete
    BG->>F: 按 rev 条件更新、首次 add 或 files/delete_v2(parent_rev)
    BG->>BG: 清除预览、派生 CryptoKey 与 session 令牌
    BG-->>UI: 更新上次同步账号与时间
```

在 Dropbox 网页端中，文件位于可见的应用文件夹 **Apps / `<应用名>` / `fluentread-config.encrypted.json`**。API 路径为 `/fluentread-config.encrypted.json`（App folder 应用所见根目录即自身专属目录）。与 Google Drive 的隐藏 `appDataFolder` 不同，用户可在 Dropbox 网页直接查看、管理版本历史或删除此文件，请勿将其设为公开分享链接。

## 3. 创建与配置 Dropbox 应用

### 3.1 新建应用

打开 [Dropbox App Console 创建页面](https://www.dropbox.com/developers/apps/create)：

1. **Choose an API**：选择 **Scoped access**。
2. **Choose the type of access you need**：选择 **App folder**（绝不选择 Full Dropbox）。
3. **Name your app**：填写全局唯一应用名称（如 `FluentRead` 或发布用名），点击 **Create app**。

### 3.2 勾选 4 项最小 Permissions

进入应用 **Permissions** 标签页，仅勾选以下 4 项用户 API 权限，然后滚动到页面底部点击 **Submit** 保存：

| Scope | 本实现中的用途 |
| --- | --- |
| `account_info.read` | 读取账号标识与邮箱，展示当前账号并隔离不同账号的合并基线 |
| `files.metadata.read` | 读取配置文件元数据与版本号 `rev` |
| `files.content.read` | 下载加密配置备份以生成差异预览与恢复配置 |
| `files.content.write` | 首次创建、按 `rev` 条件更新，以及通过 `files/delete_v2` 条件删除备份文件 |

切勿勾选 Team、分享、联系人或其他业务权限。这 4 项权限仍严格受限于 **App folder** 隔离目录。修改权限后旧令牌不会自动生效，需重新授权。

### 3.3 获取各浏览器的准确回调 URI

在 **Settings** 中找到并复制 **App key**（**不要**复制或提交 App secret，也**不要**点击 Generated access token）。

然后从**实际安装的各浏览器扩展后台**获取精确回调地址（不要凭空拼接，不要加尾部斜杠，不要填官网或 `options.html`）：

1. **Chrome（官方包预期 ID `djnlaiohfaaifbibleebjggkghlmcpcj`）**：
   - 在 `chrome://extensions` 打开 FluentRead Service Worker 控制台执行：
     ```js
     chrome.identity.getRedirectURL('dropbox')
     ```
   - 官方 Chrome 包预期值：`https://djnlaiohfaaifbibleebjggkghlmcpcj.chromiumapp.org/dropbox`
2. **Edge**：
   - 在 `edge://extensions` 打开实际 Edge 扩展的 Service Worker 控制台执行 `chrome.identity.getRedirectURL('dropbox')`。
3. **Firefox**：
   - 在 `about:debugging#/runtime/this-firefox` 打开 FluentRead 检查控制台执行：
     ```js
     browser.identity.getRedirectURL('dropbox')
     ```
   - 复制生成的 `https://<hash>.extensions.allizom.org/dropbox`。

回到 Dropbox **Settings → OAuth 2**：

1. 将上述 Chrome、Edge、Firefox 回调 URI 逐条粘贴到 **Redirect URIs** 并点击 **Add**。
2. 确认 **Allow public clients (Implicit Grant & PKCE)** 保持 **Allow**（若控制台拆分了开关，仅需启用 PKCE，无需 Implicit Grant）。

### 3.4 Branding 与生产审批（Production Approval）

1. 在 **Branding** 标签页填写与官网一致的名称、图标与说明：
   - 应用简介：说明 FluentRead 是开源浏览器双语翻译扩展，Dropbox 仅用于用户主动备份、恢复与合并扩展配置（切勿宣称 Dropbox 提供翻译或 AI 推理）。
   - Website：`https://read.thinkstu.com/`
   - Privacy policy：`https://read.thinkstu.com/guide/privacy`
   - Support email：维护者真实支持邮箱。
2. **开发模式 vs 生产审批（Production Approval）**：
   - 新建应用默认处于 **Development** 状态，初始仅允许应用所有者及在 **Settings → Development users / Enable additional users** 中有限放行的测试账号连接（有用户数上限）。
   - 面向所有公开用户发布前，**必须**在 Dropbox App Console 提交 **Apply for production** 生产审批（参见 [Dropbox 开发者指南](https://docs.dropboxapi.com/dropbox-api/docs/developer-resources/developer-guide)），并确保：
     - 官网首页与隐私政策可匿名公开访问且已明确说明 Dropbox 数据用途、App folder 范围与删除方式；
     - 已用至少两个独立测试账号完成真实联调（含首次保存、恢复、冲突合并、换账号、自定义 E2EE 口令与安全删除）；
     - 审批通过后再对外宣称 Dropbox 同步对全部用户开放。

> **合并代码、发布扩展商店包、通过 Dropbox Production Approval 是三件独立的事情**；三者缺一不可。

## 4. 注入构建变量与代码模块对照

默认构建已回退至 `src/platform/dropbox/constants.ts` 中的官方公开 App key（`DROPBOX_DEFAULT_APP_KEY = 'j4xsci8j10d7j53'`），**直接构建即可开始开发测试**。仅当需要替换为独立开发 Dropbox 应用时，再复制 `docs/development/.env.example` 为 `.env.local`（或在 CI 构建环境变量中设置）：

```dotenv
WXT_DROPBOX_APP_KEY=你的独立开发公开AppKey
```

重新构建并加载扩展（当前仓库锁定 **WXT 0.21.5**，通过 Vite `define` 注入 `__FLUENTREAD_DROPBOX_APP_KEY__`，未设置时由 `dropboxSyncRuntime.ts` 自动回退到 `DROPBOX_DEFAULT_APP_KEY`）：

```bash
pnpm compile
pnpm build
pnpm build:firefox
```

核心模块对照：

| 模块 | 职责 |
| --- | --- |
| `src/platform/oauth/pkceSession.ts` | 共享 S256 PKCE、`state`、HTTPS 回调校验、`browser.storage.session` 短期会话与 `AbortSignal` 取消 |
| `src/platform/dropbox/constants.ts` | 默认官方公开 App key（`DROPBOX_DEFAULT_APP_KEY`）、Dropbox OAuth / RPC / Content 端点、4 项最小 scope、`/fluentread-config.encrypted.json` 路径与消息类型 `dropboxEncryptedSync` |
| `src/platform/dropbox/auth.ts` | 可用性检测、PKCE 在线授权（`token_access_type=online`）、scope 与账号一致性核验 |
| `src/platform/dropbox/api.ts` | 文件读取/条件写入（`rev` 锁与 `conditionalVersion: true`）、`files/delete_v2`（带 `parent_rev` 安全删除）、字节上限与流释放 |
| `src/services/config/dropboxSync.ts` | 复用 `remoteConfigSync`、`cloudPassphraseStore('dropbox')` 与 `learningCloudSync` |
| `src/app/background/dropboxSyncRuntime.ts` | 后台运行时装配，经 `createCloudSyncHandler` 强制校验可信设置页发送者 |
| `src/features/settings/ui/DropboxSync.vue` | 设置页 Dropbox 面板与两步预览/安全删除界面 |

## 5. 真实验收清单与常见问题

### 真实验收清单（提交 Production Approval 前完成）

- [ ] 打开设置页时不发起任何 Dropbox 授权或网络请求。
- [ ] 使用测试账号 A 首次同步：授权后在 `Apps/<应用名>/` 创建 `fluentread-config.encrypted.json`。
- [ ] 在第二台设备或干净浏览器配置文件登录同一账号：完整预览并恢复基础配置、敏感配置与学习资产。
- [ ] 开启自定义 E2EE v3 口令（至少 6 位）后保存备份；另一设备未输口令或口令错误时正确提示且不修改本机配置。
- [ ] 两端分别修改不同/相同设置：验证三方逐项合并，确认密钥等敏感项在差异视图中脱敏显示。
- [ ] 预览中点击**更换 Dropbox 账号**切换到测试账号 B：确认重建比较基线且不覆盖账号 A 的云端文件或本机历史。
- [ ] 预览后从另一设备修改云端文件：确认旧预览提交因 `rev` 不匹配（`409`）被拒绝，不会静默覆盖。
- [ ] 点击**删除云端备份**：确认通过 `files/delete_v2`（`parent_rev`）删除固定备份文件并清理本机同步记录，保留本机配置与 API Key；云端已被修改时中止删除。
- [ ] 在 Firefox 与 Edge 构建中复测上述核心链路；Safari / 用户脚本环境应优雅显示不支持提示。

### 常见排查

| 提示或现象 | 优先检查 |
| --- | --- |
| 提示“未配置 Dropbox App Key” | 检查 `WXT_DROPBOX_APP_KEY` 是否有效（5–128 位字母数字）并已重新构建与重载扩展 |
| `redirect_uri` 不匹配 | 从实际扩展后台运行 `identity.getRedirectURL('dropbox')` 并完整添加到 Settings → Redirect URIs |
| 无法交换授权码 | 确认 **Allow public clients (PKCE)** 已启用；切勿往扩展打包 App secret |
| 授权范围不完整（`scope`） | 在 Permissions 勾选全部 4 项并点击 **Submit**，再重新发起同步 |
| 其他用户无法连接 | 检查 Development users 配额或是否已完成 **Production Approval** |
| 409 云端已变化 | 重新生成预览再确认；写入与 `files/delete_v2` 删除均严格校验 `rev` |
| 401 授权过期 | 重新发起同步；扩展采用 `online` 短期令牌，不会在确认阶段悄悄再弹登录框 |
| 文件过大 | 明文上限 20 MiB、密文上限 32 MiB；精简大请求体或改用本地完整备份 |

排查时切勿上传 App secret、授权码、访问令牌、个人测试邮箱或真实密文备份。
