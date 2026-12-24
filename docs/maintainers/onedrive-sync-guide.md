# OneDrive 配置同步：原理、申请与接入教程

核对日期：2026-12-05。适用于 FluentRead 重新设计的云同步架构中的 OneDrive 集成（基于 Microsoft Graph、`browser.identity.launchWebAuthFlow`、OAuth 2.0 授权码 + S256 PKCE，以及共享的 `src/platform/oauth/pkceSession.ts` 会话层）。

> 面向维护者：你只需在 Microsoft Entra 管理中心创建一次公开客户端应用，并在构建时注入公开的 `WXT_ONEDRIVE_CLIENT_ID`。最终用户只需在 **设置 → 系统与数据 → 备份与恢复 → 云备份 → Microsoft OneDrive** 中点击同步，登录自己的微软账号并确认保存、恢复或逐项合并，无需注册应用或填写 Client ID。

当构建未配置合法的 `WXT_ONEDRIVE_CLIENT_ID`（当前默认构建状态）时，**设置页云同步中心会自动隐藏 Microsoft OneDrive 入口**（展示 Google Drive、Dropbox、GitHub Gist、浏览器原生同步、WebDAV 共 5 项，且不轮询 OneDrive 状态）；后台同步模块亦会返回 `settings.onedrive.error.notConfigured`，绝不打开无效授权窗口。一旦构建注入合法 UUID 格式的 `WXT_ONEDRIVE_CLIENT_ID`，OneDrive 卡片会自动显示并启用。本页属于维护者文档（位于 `docs/maintainers/`，不进入 VitePress 官网输出）；面向用户的数据处理说明见[隐私政策](../guide/privacy.md)与 [Privacy policy](../en/guide/privacy.md)。

## 1. 架构升级与能力范围

相较早期方案，当前 OneDrive 同步基于统一云同步基础设施构建，具备以下能力与安全边界：

- **主动触发的一次性同步**：授权 → 预览 → 确认 → 清理临时会话，不做后台定时轮询。账号记录、上次同步时间和比较基线独立保存于 `local:oneDriveEncryptedSyncState`，与 Google Drive / Dropbox / GitHub Gist / 浏览器原生同步 / WebDAV 互不转存。
- **分级同步范围**：
  - **基础配置（v2）**：始终开启（语言、译文外观、快捷键、网站规则、界面偏好等），恢复或合并时保留本机密钥与连接。
  - **敏感配置（v1）**：默认关闭，需阅读风险并显式确认后才纳入 API Key、服务凭据、鉴权请求头、自定义请求体与私密提示词。本次微软同步访问令牌**绝不**进入配置备份。
  - **学习资产（默认全部关闭，按项开启）**：支持同步**单词本**（含复习调度、掌握度、笔记及独立开关的来源上下文）、**个人校订**与**阅读材料元数据**（不含本地大型原文件）；不包含聊天记录、用量统计与最近文档。
- **端到端加密（E2EE v3）**：
  - 本机采用 `PBKDF2-SHA256`（600,000 次迭代）派生 `AES-256-GCM` 密钥并绑定认证附加数据（AAD）防降级；预览到确认的同一事务内复用不可导出 `CryptoKey`（提交、取消或过期立即清除）。
  - 支持**默认加密（v1 内置公开应用口令）**与**自定义口令（v3 应用绑定零知识保护，至少 6 位，联合应用域标识派生且 AAD 绑定 `keyMode: "custom"` / `app-bound`，兼容旧版 v2 自动升级）**；口令由 `cloudPassphraseStore('onedrive')` 管理，绝不写入 `browser.storage.sync`、配置导出、日志或云端文件。
- **MV3 Service Worker 会话持久化**：短期访问令牌通过共享 `pkceSession` 暂存于 `browser.storage.session`（键名 `fluentreadOneDriveSyncSession`），在用户审阅差异预览期间即使 MV3 Service Worker 休眠重启也不会丢失本次事务令牌；提交、取消、出错、超时或关闭设置页时立即清除。
- **条件安全删除**：支持在设置页发起**删除云端备份**，对云端文件执行带 `If-Match` 强 ETag 条件的 `DELETE /me/drive/items/{id}`，版本不匹配（`412`）直接中止、不降级重试，避免误删其他设备刚刚更新的备份。

## 2. 文件实际保存位置

授权后，扩展通过 Microsoft Graph 访问 `GET /me/drive/special/approot`，微软会在首次访问时自动创建当前应用专属文件夹，在用户 OneDrive 网页端可见：

```text
用户自己的 OneDrive
└── Apps / 应用
    └── FluentRead
        └── fluentread-config.encrypted.json
```

文件夹名由 Entra 应用名称决定；与 Google Drive 隐藏的 `appDataFolder` 不同，OneDrive 应用文件夹在云盘中可见，支持个人微软账号和工作/学校账号（受限于组织同意策略）。参见[微软应用文件夹说明](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder)。文件经 HTTPS 直接在扩展与微软之间传输，不经过 FluentRead 开发者服务器。

## 3. 授权原理：Client ID、S256 PKCE 与 `browser.storage.session`

| 名称 | 作用 | 在本实现中的处理 |
| --- | --- | --- |
| Application (client) ID | 向微软标识请求授权的应用 | 公开 UUID（匹配 `/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i`），构建时注入 `WXT_ONEDRIVE_CLIENT_ID`，不是用户密码 |
| Redirect URI | 登录完成后返回浏览器的回调地址 | 来自 `browser.identity.getRedirectURL('onedrive')`，严格校验 HTTPS 且登记为 **SPA** 回调 |
| `state` | 绑定授权请求与回调，防 CSRF | 每次随机生成，回调必须精确匹配 |
| PKCE `verifier` / `challenge` | 防止仅截获授权码的一方换取令牌 | 每次生成随机 `code_verifier`，提交 `S256` challenge，换令牌时校验 `code_verifier` |
| Access token | 代表本次用户授权访问 Graph | 仅存于扩展后台 `browser.storage.session`（单次事务有效），不交给设置页、不写入备份、不落日志 |
| Client Secret | 服务端机密凭证 | **禁止创建与使用**；公开客户端绝不提交 `client_secret` |
| Refresh token | 长期续期令牌 | **禁止请求 `offline_access`**；`pkceSession` 代码层拦截并剥离 `refresh_token` |

```mermaid
sequenceDiagram
    actor U as 用户
    participant UI as 设置页
    participant BG as 扩展后台 (pkceSession)
    participant MS as Microsoft Entra ID
    participant OD as OneDrive AppFolder
    U->>UI: 点击立即同步
    UI->>BG: prepare (校验可信设置页发送者)
    BG->>MS: launchWebAuthFlow (Client ID + state + S256 PKCE + 最小委托权限)
    MS-->>BG: 回调 code + state (校验精确匹配)
    BG->>MS: 换取短期 Access Token (无 Client Secret、无 offline_access)
    BG->>BG: 暂存令牌至 browser.storage.session
    BG->>OD: 读取 /me/drive/special/approot 与密文文件、强 ETag
    BG-->>UI: 账号标识、脱敏差异与学习资产摘要、预览 ID
    U->>UI: 选择保存 / 恢复 / 合并并确认
    UI->>BG: commit (预览 ID、方向、选择)
    BG->>OD: 校验版本 (If-Match) 并条件上传或本机应用
    BG->>BG: 清除预览、派生 CryptoKey 与 session 令牌
    BG-->>UI: 更新上次同步账号与时间
```

## 4. 在 Microsoft Entra 管理中心创建并配置应用

打开 [Microsoft Entra 管理中心](https://entra.microsoft.com/)，进入 **Entra ID → 应用注册（App registrations）**。若当前账号不属于可管理目录，请按[微软创建租户说明](https://learn.microsoft.com/en-us/entra/fundamentals/create-new-tenant)准备开发目录，无需启用 B2C 或付费资源。

### 4.1 新建应用注册

点击 **新注册（New registration）**：

| 字段 | 填写内容 |
| --- | --- |
| 名称 / Name | `FluentRead` |
| 支持的账号类型 | **任何组织目录中的账号和个人 Microsoft 账号**（Multitenant + Personal Microsoft accounts），以匹配 `https://login.microsoftonline.com/common/oauth2/v2.0` |
| 重定向 URI | 此处先留空，稍后在 **Authentication** 中添加 **SPA** 平台 |

点击 **Register / 注册** 后，在 **Overview / 概述** 复制 **Application (client) ID**（注意不是 Directory/tenant ID 或 Object ID）。

### 4.2 获取 Chrome / Edge / Firefox 各自的 SPA 回调地址

不同浏览器与发行渠道的扩展 ID 不同，**必须分别从实际安装的扩展后台获取回调地址**并全部登记到同一个 SPA 平台下：

1. **Chrome（含官方 Chrome Web Store 包）**：
   - 执行 `pnpm build`，在 `chrome://extensions` 加载 `.output/chrome-mv3`，打开扩展 Service Worker 控制台运行：
     ```js
     chrome.identity.getRedirectURL('onedrive')
     ```
   - 官方 Chrome 公钥对应的预期值为：
     ```text
     https://djnlaiohfaaifbibleebjggkghlmcpcj.chromiumapp.org/onedrive
     ```
2. **Edge（Edge Add-ons 或本地开发包）**：
   - 在 `edge://extensions` 加载 Edge 构建产物，在 Service Worker 控制台运行 `chrome.identity.getRedirectURL('onedrive')`（Edge 商店扩展 ID 与 Chrome 不同，必须单独登记）。
3. **Firefox（AMO 固定 ID `{3096bd53-3bda-4556-b076-ebf47442a5c1}` 或临时开发包）**：
   - 执行 `pnpm build:firefox`，在 `about:debugging#/runtime/this-firefox` 加载并打开扩展检查控制台运行：
     ```js
     browser.identity.getRedirectURL('onedrive')
     ```
   - Firefox 生成 `https://<hash>.extensions.allizom.org/onedrive`，**不能**照抄 Chromium 的 `chromiumapp.org` 地址。

> 注意：不要填写官网、隐私政策链接或 `chrome-extension://.../options.html`，不要删除 `/onedrive`，也不要添加尾部斜杠或通配符。Safari 与 Thunderbird 构建不包含 `identity` 权限，应使用 GitHub Gist、WebDAV 或本地备份。

### 4.3 添加 SPA 平台与回调 URI

进入 **Authentication / 身份验证 → Add a platform / 添加平台 → Single-page application / 单页应用（SPA）**：

1. 将 4.2 得到的 Chrome、Edge、Firefox 回调 URI 逐条添加到 **Redirect URIs** 并保存。
2. **切勿**改用 Web 或 Mobile and desktop applications 平台（扩展以浏览器 Origin 执行 PKCE 换码，非 SPA 会触发 `AADSTS9002326`）。
3. 无需勾选 Implicit grant（Access tokens / ID tokens），也无需在 **Certificates & secrets** 创建任何客户端密码。

### 4.4 配置最小 Microsoft Graph 委托权限

进入 **API permissions / API 权限 → Add a permission → Microsoft Graph → Delegated permissions（委托权限）**，仅保留以下两项：

| 权限 | 用途 |
| --- | --- |
| `Files.ReadWrite.AppFolder` | 读写并条件删除 FluentRead 专属应用文件夹内的 `fluentread-config.encrypted.json` |
| `User.Read` | 读取当前登录用户的账号 ID 及返回时的邮箱/UPN，用于界面核对与账号隔离 |

切勿添加 `Files.ReadWrite.All`、`offline_access`、邮件或联系人等无关权限。参见 [Microsoft Graph 权限参考](https://learn.microsoft.com/en-us/graph/permissions-reference#filesreadwriteappfolder)。

### 4.5 品牌与隐私政策链接

在 **Branding & properties / 品牌与属性** 中填写：

- 名称：`FluentRead`
- 主页 URL：`https://read.thinkstu.com/`
- 隐私声明 URL：`https://read.thinkstu.com/guide/privacy`

提交前请匿名打开上述链接，确认无需登录且已包含 OneDrive 数据处理说明。

## 5. 注入构建变量与代码模块对照

在仓库根目录复制 `docs/development/.env.example` 为 `.env.local`（或由 CI 构建环境变量注入），填写公开 Client ID：

```dotenv
WXT_ONEDRIVE_CLIENT_ID=你的公开Application-client-ID
```

重新构建并在对应浏览器重新加载（当前仓库锁定 **WXT 0.21.5**，通过 Vite `define` 注入 `__FLUENTREAD_ONEDRIVE_CLIENT_ID__`）：

```bash
pnpm compile
pnpm build
pnpm build:firefox
```

核心模块对照：

| 模块 | 职责 |
| --- | --- |
| `src/platform/oauth/pkceSession.ts` | 共享 S256 PKCE、`state`、HTTPS 回调校验、`browser.storage.session` 短期会话与 `AbortSignal` 取消 |
| `src/platform/onedrive/constants.ts` | Entra 端点、最小委托权限、应用文件夹文件名、传输域名白名单与消息类型 `oneDriveEncryptedSync` |
| `src/platform/onedrive/auth.ts` | 可用性检查、PKCE 委托授权、scope 与账号一致性核验、401 单次续期 |
| `src/platform/onedrive/api.ts` | AppFolder 读写、强 ETag 校验、官方传输域名校验（`1drv.com` / `sharepoint.com` / `onedrive.com` / `storage.live.com` / `microsoftpersonalcontent.com`）、字节上限与条件删除 `DELETE /me/drive/items/{id}` |
| `src/services/config/oneDriveSync.ts` | 复用 `remoteConfigSync`、`cloudPassphraseStore('onedrive')` 与 `learningCloudSync` |
| `src/app/background/oneDriveSyncRuntime.ts` | 后台运行时装配，经 `createCloudSyncHandler` 强制校验可信设置页发送者 |
| `src/features/settings/ui/OneDriveSync.vue` | 设置页 OneDrive 面板与两步预览/安全删除界面 |

## 6. 安全边界与真实验收清单

- **大小与传输安全**：明文上限 20 MiB，密文上限 32 MiB；请求固定 `redirect: 'error'`、`credentials: 'omit'`、`cache: 'no-store'`、`referrerPolicy: 'no-referrer'`；签名上传/下载 URL 仅允许上述微软官方传输域名且不附带 Graph Bearer Token，未读响应流在出错或中止时立即释放。
- **并发与安全删除**：已有文件写入与删除均校验强 ETag（`If-Match`），遇 `412` / 版本变更立即中止并要求重新预览。删除云端备份仅移除云端固定文件并清理本机同步记录，保留本机配置与密钥。

完成真实应用注册后，请在发布前逐项实测（自动化测试与夹具不能替代真实账号验证）：

| 验收项 | 预期结果 |
| --- | --- |
| 个人微软账号首次同步 | 登录授权后在 `Apps/FluentRead/` 生成 `fluentread-config.encrypted.json` |
| Chrome / Edge / Firefox 跨浏览器恢复 | 同一微软账号在不同浏览器均能完整预览并恢复基础配置、敏感配置与学习资产 |
| 自定义 E2EE v3 口令 | 启用自定义口令（至少 6 位）后新备份升级为应用绑定 v3；另一设备未输口令或口令错误时安全拦截且不改本机数据 |
| Service Worker 休眠恢复 | 停留在差异预览页超过 30 秒后确认提交，仍可借助 `browser.storage.session` 正常完成并清理令牌 |
| 换账号 / 取消 / 过期 | 切换账号重建合并基线；取消或 10 分钟预览超时不修改本机配置且清空临时令牌 |
| 云端并发冲突（409 / 412） | 另一设备修改云端文件后，旧预览提交被拒绝并提示重新预览 |
| 安全删除云端备份 | 核对账号并确认后删除云端文件，本机配置与 API Key 保持完好；若云端已更新则中止删除 |
| 工作/学校账号 | 正常授权或按租户策略清晰提示管理员批准要求 |

## 7. 常见排查

| 现象或错误 | 优先检查 |
| --- | --- |
| 设置页看不到 OneDrive 入口 / 提示未配置客户端标识 | 核对 `WXT_ONEDRIVE_CLIENT_ID` 是否为合法 UUID（留空或无效时设置页默认隐藏 OneDrive）并确认已重新构建与重载扩展 |
| `AADSTS50011` / 回调地址不匹配 | 检查 Entra SPA 平台的 Redirect URI 是否与当前浏览器的 `identity.getRedirectURL('onedrive')` 一字不差 |
| `AADSTS9002326` / 跨域换码被拒 | 平台类型误选 Web 或 Desktop；必须改为 **Single-page application (SPA)** |
| 个人账号无法登录 | 应用注册的“支持的账号类型”需选“任何组织目录 + 个人 Microsoft 账号” |
| 403 / 权限不足或需管理员同意 | 确认已添加 Microsoft Graph 委托权限 `Files.ReadWrite.AppFolder` 与 `User.Read`；企业租户需检查管理员同意策略 |
| `driveUnavailable` | 目标账号尚未初始化 OneDrive，先访问一次 OneDrive 网页端完成初始化 |
| 409 / 412 云端已变化 | 重新生成预览再确认，切勿绕过 `If-Match` 版本锁 |
| 无法解密 | 确认是否启用了自定义 E2EE 口令；先在 OneDrive 保留原文件或历史版本再排查 |

排查反馈时**仅提供**公开 Client ID、脱敏错误码与回调 URI 形态；切勿在 Issue 中贴出授权码、访问令牌、签名下载/上传 URL、自定义口令或备份密文。
