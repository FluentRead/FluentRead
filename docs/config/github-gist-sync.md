# GitHub Gist 云同步指南

使用你自己的 GitHub 账号与最小权限个人访问令牌（PAT），把流畅阅读的配置与可选学习资产加密同步到专属 **Secret Gist**。无需开发者 OAuth 应用审批，支持 **Chrome、Edge、Firefox、Safari** 等全部主流桌面浏览器，并支持自定义端到端加密口令与可选定时自动同步。

## 为什么选择 GitHub Gist？

- **全浏览器通用**：不依赖 `chrome.identity` 弹窗授权，在 Safari、Firefox、Edge、Chrome 及各类 Chromium 浏览器表现一致。
- **最小权限隔离**：仅需单独勾选 `gist` 权限的令牌，无需授予仓库代码（`repo`）、组织或工作流权限。
- **严格 Secret Gist 守卫**：仅创建私有（Secret，`public: false`）Gist，并拒绝读写或删除任何公开（Public）Gist。
- **支持定时自动同步**：可选开启后台定时安全三方合并，跨设备自动保持同步。

## 1. 创建最小 `gist` 权限的 PAT

1. 登录 GitHub，打开 [新建 Classic Personal Access Token](https://github.com/settings/tokens/new)。
2. **Note** 填写便于辨认的名称，例如 `FluentRead Cloud Sync`。
3. **Expiration** 按个人安全偏好选择有效期（建议定期轮换，例如 90 天或 1 年）。
4. 在 **Select scopes** 中，**仅勾选 `gist`**（Create gists），不要勾选 `repo`、`admin:org`、`delete_repo`、`workflow`、`user` 等任何其他权限。
5. 点击页面底部 **Generate token**，立即复制生成的 `ghp_...` 令牌。

::: tip 过度权限自动提醒
FluentRead 支持经典令牌（`ghp_`）以及具备 Gist 权限的细粒度令牌（`github_pat_`）。验证经典令牌时，扩展会检查 GitHub 返回的 `X-OAuth-Scopes`：若缺少 `gist` 权限会直接拒绝；若检测到包含 `repo`、`delete_repo`、`admin:org`、`workflow` 等多余高危权限，会显示非阻塞安全提醒，建议更换为仅含 `gist` 权限的最小令牌。
:::

## 2. 在流畅阅读中连接 GitHub Gist

1. 打开**设置 → 备份与恢复 → 云备份**，选择 **GitHub Gist**。
2. 点击**配置 GitHub Gist**，粘贴刚才复制的 PAT：
   - **已有私密 Gist ID（可选）**：首次使用请**留空**。首次确认保存时，扩展会自动查找已有的 FluentRead Secret Gist，或创建一个新的专属 Secret Gist 并自动回填其 Gist ID 与**打开私密 Gist**链接。
   - **在新设备复用已有备份**：粘贴 PAT 后留空（由扩展自动发现），或直接填入原设备展示的 16–64 位十六进制 Gist ID。
3. 点击**测试并保存**：扩展仅向 `https://api.github.com/user` 验证令牌有效性，不会在此步骤上传任何配置；PAT 仅用于 GitHub API 请求，绝不会发送到 `gist.githubusercontent.com` 或其他第三方域名。

连接凭据仅保存在当前浏览器的扩展后台加密存储（`local:githubGistConnection`）中，**绝不进入云端备份、本地配置导出或日志，也不会回显明文令牌给设置页**。

## 3. Secret Gist 机制与端到端加密（E2EE）

- **固定加密文件**：所有同步内容先在本机加密，再以单文件 `fluentread-config.encrypted.json` 写入你的 Secret Gist（描述为 `FluentRead Encrypted Config Backup (Secret)`）。
- **强制禁止 Public Gist**：扩展创建 Gist 时固定传入 `public: false`；每次读取、更新或删除已有 Gist 前都会再次核验 `public === false`，**一旦检测到公开 Gist 会立即拒绝操作**。
- **版本并发锁**：通过 Gist 提交版本（`history[0].version` / `updated_at`）实现条件写入；若另一设备在你预览期间更新了云端文件，本次确认会安全中止并提示重新预览。

::: warning 重要：Secret Gist ≠ 私有访问控制，强烈建议启用自定义 E2EE 口令
GitHub 的 **Secret Gist** 仅表示不会被公开索引或搜索，**任何获得该 Gist 链接的人仍可直接查看其文件内容**。

- **默认加密**使用内置公开应用口令（v1），拿到文件的人可按默认方式解开；
- 强烈建议在同步前（尤其是开启**敏感配置**同步 API Key 时）设置**至少 6 位自定义口令（个人口令保护 / v3 零知识加密）**，口令先与 FluentRead 应用域标识联合再经 `PBKDF2-SHA256`（600,000 次迭代）+ `AES-256-GCM` + AAD 本地加密后上传。即使 Secret Gist 链接意外泄露，没有你的口令也无法解密内容（较长的混合字符口令抗暴力破解更强，遗忘无法找回）。
:::

## 4. 首次同步、范围选择与定时自动同步

1. **选择同步范围**：**基础配置**始终开启；**敏感配置**（API Key 与私密提示词）与**学习资产**（单词本、个人校订、阅读材料元数据）默认全部关闭，可按需开启。
2. **手动同步与差异预览**：点击同步按钮，审阅账号、变更差异与学习资产摘要，选择**保存本机**、**恢复云端**或**智能合并**后确认。
3. **可选定时自动同步**：
   - 默认关闭；开启后可选择周期（30 分钟、1 小时、6 小时或 24 小时），并支持随时点击立即执行。
   - 仅执行**安全三方合并**；若存在字段冲突、缺少共同基线或自定义 E2EE 口令处于锁定状态，自动同步会安全暂停并保留状态提示，绝不盲目覆盖。
   - 若希望启用自定义 E2EE 口令的同时支持后台自动同步，可将口令保留策略设为“在本机留存”。

## 5. 删除云端备份与清除连接

- **删除云端备份**：核对账号与 Gist 信息并确认后，扩展再次校验 `public === false` 与最新版本号：
  - 若该 Secret Gist 仅包含 `fluentread-config.encrypted.json`，直接删除该专属 Secret Gist；
  - 若该 Gist 还包含你手动添加的其他文件，仅通过 `PATCH` 删除 `fluentread-config.encrypted.json`，不触碰其他文件。
  - 删除成功后仅清理本机同步记录，**保留本机配置、API Key 与连接设置**。
- **清除令牌与连接**：移除本机保存的 PAT、同步记录与该供应商的本机留存 E2EE 口令，并自动关闭 GitHub Gist 定时自动同步；**不会删除云端 Gist**。如需彻底撤销访问，请同时前往 [GitHub Tokens 设置](https://github.com/settings/tokens) 删除或撤销该令牌。

## 相关文档

- [备份与同步总览（6 种云同步对比）](/config/backup-sync)
- [隐私政策 · GitHub Gist 云同步](/guide/privacy#github-gist-云同步)
- [WebDAV 云备份指南](/guide/webdav)
