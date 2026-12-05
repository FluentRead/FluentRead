# 维护者文档索引

本目录存放面向 FluentRead 维护者的发布流程、第三方云盘 OAuth 应用接入教程与宣传素材规范。`docs/maintainers/**` 位于 VitePress `srcExclude` 列表内，不进入面向用户的官网站点输出；用户可见的同步说明与隐私政策维护在 `docs/config/`、`docs/guide/` 及其 `/en/` 对应目录。

## 云同步 OAuth 应用接入指南

- [OneDrive 配置同步：原理、申请与接入教程](./onedrive-sync-guide.md) — Microsoft Entra ID SPA + S256 PKCE 应用注册、Chrome / Edge / Firefox 回调地址、最小委托权限（`Files.ReadWrite.AppFolder`、`User.Read`）、`WXT_ONEDRIVE_CLIENT_ID` 注入、E2EE v3、学习资产同步与条件安全删除验收。
- [Dropbox 配置同步：从创建应用到生产审批](./dropbox-sync-guide.md) — Dropbox Scoped access + App folder 应用创建、4 项最小权限、Chrome / Edge / Firefox 回调地址、`WXT_DROPBOX_APP_KEY`（默认官方公开 App key）注入、`files/delete_v2` 条件删除、E2EE v3 与 Production Approval 流程。
- 环境变量模板：[docs/development/.env.example](../development/.env.example)（公开客户端标识：`WXT_GOOGLE_CLIENT_ID`、`WXT_GOOGLE_WEB_CLIENT_ID`、`WXT_EXTENSION_KEY`、`WXT_ONEDRIVE_CLIENT_ID`、`WXT_DROPBOX_APP_KEY`）。

## 发布与宣传素材

- [发布流程与商店检查](./releases.md)
- `google-drive-sync-assets/`：Google Cloud OAuth 同意屏幕与范围配置参考截图。
- `marketing/`：商店与官网宣传素材规范。
