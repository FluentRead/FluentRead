# 自动发布安装包

`.github/workflows/release-packages.yml` 在推送 `vX.Y.Z` 标签后，校验版本、执行完整确定性测试及严格覆盖率、构建各端产物，并将完整附件上传到同名 GitHub Release。标签必须指向 `main` 历史中的提交，并与根 `package.json.version` 完全一致。

修改版本号只触发普通 CI，**推送标签才会发布安装包**。无需个人访问令牌；只有最终发布 job 使用仓库自带的 `GITHUB_TOKEN` 写入 Release，构建和测试 job 仅有读取权限。

## 交付内容

| 目标 | Release 附件 | 版本与安装边界 |
| --- | --- | --- |
| Chrome | `fluent-read-X.Y.Z-chrome.zip` | 保留现有公开身份 key；解压加载或准备既有商店条目的更新 |
| Edge | `fluent-read-X.Y.Z-edge.zip` | 独立 Edge MV3 构建，不混入 Chrome OAuth 配置 |
| Firefox | `fluent-read-X.Y.Z-firefox.zip` 与 `fluent-read-X.Y.Z-sources.zip` | 未经 Mozilla 签名，用于提交审核或开发测试；普通正式版安装仍需签名 |
| Thunderbird | `fluent-read-X.Y.Z-thunderbird.xpi` | 从同一次 Firefox 构建生成，未签名 |
| Zotero | `fluent-read-X.Y.Z-zotero.xpi` | 校验并保留 Zotero 自身 manifest 版本 |
| Obsidian | `fluent-read-X.Y.Z-obsidian.zip` | 含 `main.js` 和 `manifest.json`，解压至 Obsidian 插件目录；保留独立插件版本 |
| 油猴脚本 | `fluent-read-U.V.W-userscript.user.js`、`fluent-read.user.js` 与 `fluent-read.meta.js` | `U.V.W` 来自 `userscriptVersion`，统一自包含独立版（零远程 `@require` 依赖，内置快捷面板与完整设置中心；固定名 `.user.js` / `.meta.js` 供 `@downloadURL` / `@updateURL` 自动更新） |
| Safari | `fluent-read-X.Y.Z-safari-webextension-unsigned.zip` | 网页扩展资源包，仍需 Apple 工具包装和签名，不是已签名 Safari App |

附件另含 `release-manifest.json` 和 `SHA256SUMS.txt`。清单记录源提交、目标、实际内部版本、未签名状态、文件大小和 SHA-256；校验和同时覆盖安装包与清单自身。发布说明包括安装边界及 GitHub 自动生成的变更记录。

Zotero、Obsidian、油猴版本目前独立维护。根版本标签表示整组产物的快照，不会将所有组件强行改成同一版本。如需让插件自身识别更新，发版前应显式更新相应 manifest 或 `userscriptVersion`。

此流程发布 GitHub 下载附件。Chrome Web Store、Edge Add-ons、Firefox AMO 和 Apple App Store 的账号认证、审核与分发需要各自接入。本流程发布统一独立版 `.user.js` 安装脚本，不自动改写托管资源。对于正式版（非 prerelease）标签，`release-packages.yml` 会校验候选 `zotero-updates.json` 并在发布完成后同步 `integrations/zotero/updates.json` 回 `main`（遵循**不覆盖已发布版本**策略：若 `integrations/zotero/manifest.json#version` 在 `updates.json` 中已绑定其他 tag/摘要，会原样保留历史条目、跳过写入与提交并输出告警；若直接推送 `main` 受阻，会重新拉取 `origin/main` 并重放 `updates.json` 变更重试，仍受阻时回退推送 `chore/zotero-updates-<tag>` 分支并在 Step Summary 提示）；预览版标签会跳过生成与同步 `zotero-updates.json`。`check-ecosystem-matrix.mjs` 与 `manifest.mjs --check` 在本地存在对应 release tag 时还会对 Zotero 及共享源码变动输出非阻塞漂移告警（不改变退出码）。注意：Zotero 客户端仅在 `integrations/zotero/manifest.json#version` 递增时才会识别到新版本更新。

## 本地打包

- Chrome 使用 `pnpm build` 构建，`pnpm zip` 生成安装包；固定扩展 ID、Google OAuth 配置与打包契约维护在 [`scripts/release/ecosystem-compatibility.json`](../../scripts/release/ecosystem-compatibility.json) 与 [`scripts/testing/wxt-manifest-helpers.ts`](../../scripts/testing/wxt-manifest-helpers.ts)（参见[生态兼容矩阵与商店预检](#生态兼容矩阵商店审核预检与移动safari-交付边界)及[维护者文档索引](./README.md)）。
- Edge 使用 `pnpm zip:edge` 生成独立的商店包。
- Firefox 使用 `pnpm build:firefox` 构建，`pnpm zip:firefox` 同时生成安装包和审核源码包。提交 AMO 时使用同一次打包的两个文件。
- Thunderbird 使用 `pnpm build:thunderbird` 生成独立 XPI，`pnpm verify:thunderbird` 校验清单、邮件内容脚本与压缩包一致性。
- Zotero 使用 `pnpm test:zotero` 运行测试，`pnpm build:zotero` 组装 XPI，`pnpm verify:zotero` 校验清单、Zotero 7 Worker 兼容垫片与压缩包一致性。

## Firefox AMO 告警检查

先构建 Firefox 扩展，再单独安装 Mozilla 的校验器并执行检查。

```sh
pnpm build:firefox
npm install --prefix /tmp/fluentread-amo-tools --ignore-scripts --no-audit --no-fund addons-linter@10.15.0
pnpm lint:firefox:amo --linter /tmp/fluentread-amo-tools/node_modules/.bin/addons-linter --report /tmp/fluentread-amo-report.json
```

脚本默认检查构建目录。核对实际上传内容时，把安装 ZIP 作为 `pnpm lint:firefox:amo` 的第一个参数。脚本保存完整 JSON 报告和告警，出现校验错误或校验器执行失败时返回非零状态。签名和审核由 AMO 完成。[Mozilla 本地校验说明](https://extensionworkshop.com/documentation/develop/getting-started-with-web-ext/) · [源码提交要求](https://extensionworkshop.com/documentation/publish/source-code-submission/)

在干净目录解压本次提交的源码 ZIP，按 [Firefox 审核构建指南](https://github.com/FluentRead/FluentRead/blob/main/scripts/amo/README.md) 构建。该指南随源码 ZIP 提供。固定 Node.js、pnpm 和锁文件版本，并记录完整日志。对照后台实际上传包，逐一比较解压后的文件路径和内容。用提交审核的源码版本复现，版本号、文件数量、ZIP 时间戳和压缩参数无法证明内容一致。[Mozilla 自动构建入口说明](https://discourse.mozilla.org/t/help-our-source-code-review-process-add-a-build-for-amo-script/148822)

扩展运行时已完全改用纯 TypeScript 密码学实现（`src/shared/crypto/lightCrypto.ts` 与 `@noble/hashes`），不再将 `crypto-js` 打入后台或内容脚本；`crypto-js` 仅保留在 `devDependencies` 中供密码学一致性测试对照。升级 Vite 或调整后台依赖后，仍应核对相关密码学回归与跨目录复现结果，不能只重跑构建直到偶然匹配。

补充待审版本的构建入口或审核文档时，以该版本已上传的源码包为基础；核对生产源码和锁文件没有变化，再重新验证生成内容与原安装包一致。审核说明应给出构建环境、命令、输出目录、实际复现结果，以及本次校验器警告的来源和输入边界；准备好材料后再按授权更新 AMO。

2026-10-27 的告警修复保留了桌面 Firefox 140（含 ESR 140），没有提高最低版本或未经验收声明 Android 支持。内置数据同意功能在桌面 140、Android 142 起提供，因此这组清单会保留 Android 最低版本提示；向审核者说明桌面兼容范围。后续支持 Android 时应先完成设备验证，再明确声明兼容版本。[Mozilla 内置数据同意机制](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)、[Android 兼容性验证](https://extensionworkshop.com/documentation/develop/developing-extensions-for-firefox-for-android/)

依赖适配由 `scripts/testing/extension-csp-build.ts`、`scripts/testing/defuddle-entity-build.ts` 和 `scripts/wasm/package-diagnostics.ts` 在构建中执行：完整源码 SHA-256 不符即停止，不直接修改上游包；WASM 二进制不变。全局回退改用 `globalThis`，ZIP 不再编译历史字符串回调，PDF 使用已有解释器，ONNX 使用静态调用闭包，Defuddle 的实体解码改用共享纯文本解码器。升级依赖时必须重新审查固定输入与语义测试，不应通过忽略校验规则维持通过。

剩余告警需结合本次 ZIP 的实际报告逐项审阅：

| 来源 | 需说明的输入与边界 |
| --- | --- |
| Vue 静态模板 | 来自编译的包内模板；产品没有启用 `v-html` 或组件原始 HTML 选项 |
| Defuddle | 操作独立、已清洗的页面快照；不把解析节点插回宿主页面 |
| 上下文 Markdown 解析 | 输入经过上下文隐私清洗，在独立节点中解析后转换为文本/Markdown |
| ONNX 与 PDF 的动态导入 | 模型运行时和 PDF Worker 地址由包内资源配置提供；模型下载内容作为数据使用 |

验证通过表示本地校验器没有错误，不代表 Mozilla 已签名、审核批准，也不代表完成所有 Firefox/Android 真机功能验收。

## 发版步骤

1. 在正常 PR 中更新根 `package.json.version`，按需更新独立组件版本（如 `integrations/zotero/manifest.json#version`），合入 `main`。
2. 推送标签前先完成预检：
   - 确认目标 `origin/main` 提交已通过 `pnpm verify:ecosystem-matrix` 与 `node scripts/release/manifest.mjs --check --tag vX.Y.Z`；
   - 确认远端不存在同名标签（`git ls-remote origin refs/tags/vX.Y.Z`），**不要依赖本地旧标签或执行 `git push --tags`**；
   - 确认该精确 `HEAD` 提交已有通过的 6 分片 `quality-coverage-gate` 演练（通过 `Release packages` 的 `workflow_dispatch` 或定时演练确认），避免在合并 `main` 后才暴露四维 100% 覆盖率缺口导致被迫移动标签。
3. 获取最新 `main`，核对提交，然后创建并推送对应标签。例如版本已更新至 `0.0.44` 时：

```sh
git fetch origin
git tag -a v0.0.44 origin/main -m 'FluentRead 0.0.44'
git push origin refs/tags/v0.0.44
```

4. 在 Actions 查看 `Release packages`。测试及所有构建成功后，流程先创建草稿并上传全部附件（遇到瞬时 5xx / 限流 / 网络错误会执行有界指数退避重试，并并发上传附件），再发布完整 Release；途中失败保留草稿，不提前公开残缺版本。
5. 若手动编辑双语 Release 说明，**必须原样保留第 1 行的 `<!-- fluentread-release {...} -->` 归属标记注释**，否则后续幂等重跑校验会被拒绝。
6. 从 Release 下载全部附件，使用 `shasum -a 256 -c SHA256SUMS.txt`（Linux 也可用 `sha256sum -c`）校验；正式版发布后执行 `git fetch origin main && git merge --ff-only origin/main` 同步 bot 回写的 `integrations/zotero/updates.json`。

不要移动已经发布的标签。重跑会核对相同来源、附件名称、字节大小和摘要：完整且一致的公开版本直接成功，不覆盖公开附件；同一构建的未完成草稿仅补齐缺失附件。若重新构建产生不同字节，或存在其他来源的同名 Release，流程失败并要求维护者检查，避免静默替换已分发内容。

## 本地商店提交（Chrome / Edge / Firefox AMO）

GitHub Release 发布完成后，维护者可在本地通过 `pnpm release:stores`（基于仓库内已安装的 `wxt submit` / `publish-extension`）定向拉取 Release 附件、逐文件核对 `SHA256SUMS.txt` 与 `release-manifest.json`，再提交至 Chrome Web Store、Microsoft Edge Add-ons 与 Firefox AMO。脚本不会把凭据写入仓库，且默认拒绝包含 `-` 的 prerelease 标签（除非显式传入 `--allow-prerelease`）。

1. 准备本地凭据文件（推荐放在用户配置目录，避免进入任何 Git 工作树；回退查找顺序为 `~/.config/fluentread/store-submit.env` → 仓库根目录 `.env.submit`）：

```sh
mkdir -p ~/.config/fluentread
cp scripts/release/store-submit.env.example ~/.config/fluentread/store-submit.env
chmod 600 ~/.config/fluentread/store-submit.env
```

按模板填写目标商店凭据：
- **Chrome（推荐 API v2 Service Account）**：`CHROME_PUBLISHER_ID` + `CHROME_SERVICE_ACCOUNT_KEY_FILE`（自动读取 JSON 中的 `client_email` 与 `private_key`），或直接配置 `CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL` + `CHROME_SERVICE_ACCOUNT_PRIVATE_KEY`；亦兼容已弃用的 API v1.1 OAuth（`CHROME_CLIENT_ID` / `CHROME_CLIENT_SECRET` / `CHROME_REFRESH_TOKEN`，2026-10-15 停用）。`CHROME_EXTENSION_ID` 默认从 `scripts/release/ecosystem-compatibility.json` 预填。
- **Edge（Partner Center API v1.1）**：`EDGE_PRODUCT_ID`、`EDGE_CLIENT_ID`、`EDGE_API_KEY`。
- **Firefox AMO（API v5 JWT）**：`FIREFOX_JWT_ISSUER`、`FIREFOX_JWT_SECRET`；`FIREFOX_EXTENSION_ID` 默认从 `scripts/release/ecosystem-compatibility.json` 预填，并因 `androidManifestDeclared: false` 强制使用 `--firefox-compatibility firefox`，同时自动上传配套 `*-sources.zip` 与审核构建说明元数据（可用 `--firefox-notes-file <path>` 自定义 JSON 或文本/Markdown 审核说明）。

2. 常用命令：

```sh
# 仅校验商店认证与 Release 附件 SHA-256（不上传 ZIP、不提交审核）
pnpm release:stores -- --tag v0.0.44 --dry-run

# 仅上传草稿包、不提交审核（可按 --targets 指定子集）
pnpm release:stores -- --tag v0.0.44 --targets chrome,edge,firefox --skip-submit-review

# 正式提交审核（下载目录默认在结束后自动清理，排错时可加 --keep-downloads）
pnpm release:stores -- --tag v0.0.44 --targets chrome,edge,firefox

# 查询 Chrome Web Store API v2 当前发布与审核状态（不下载 ZIP）
pnpm release:stores:status
```

> 注：`publish-extension@6.2.0` 的 `status` 子命令仅支持 Chrome Web Store API v2；Edge 与 Firefox AMO 的审核状态请在各自开发者后台查看。

## 演练与维护

在 Actions 手动运行 `Release packages`，或等待每日凌晨 `main` 自动巡检（`cron: '0 19 * * *'`），会使用所选 ref 的版本做完整测试、6 分片并行严格覆盖率汇总（`scripts/testing/merge-coverage-shards.mjs`，未达 100% 时直接输出行级缺口）、构建与汇总，生成保留三天的 `release-packages` 下载附件，**不会创建或发布 Release**。修改此流水线、发布脚本或其测试的 PR，也会执行各端打包演练与发布夹具测试；PR 中不运行完整覆盖率，由现有 `Extension quality` 执行受影响测试门禁。

实际推送标签、定时巡检及手动演练会通过 6 分片并行运行全套确定性 Vitest 并汇总校验四维 100% 严格覆盖率（含 Zotero 和发布夹具测试）。发布阶段对 GitHub API 写后即读的瞬时最终一致性延迟以及瞬时写失败（5xx / 限流 / 网络超时）执行有界指数退避重试，并发上传附件，遇到非自有草稿或摘要不符仍立即拒绝。构建包括现有清单、脚本、集成验证及 Edge 包逐文件比较。这些不替代真实浏览器、商店审核或 Apple 原生签名验收。

本地定向验证发布脚本（标签需与当前源码版本一致）：

```sh
pnpm verify:ecosystem-matrix
node --test --test-concurrency=1 tests/release*.test.mjs
node scripts/release/manifest.mjs --check --tag v0.0.44
pnpm verify:store-preflight -- --target chrome --target edge --target firefox-amo --target safari --out-dir reports/release/preflight
```

## 生态兼容矩阵、商店审核预检与移动/Safari 交付边界

- **统一生态兼容矩阵**：`scripts/release/ecosystem-compatibility.json` 记录锁定工具链（`.nvmrc`、`package.json`、`wxt`）、12 组共享协议/数据结构版本，以及全部 8 个分发目标（Chrome、Edge、Firefox、Safari、Thunderbird、统一独立版油猴脚本、Zotero、Obsidian）的版本源、身份标识、宿主最低版本、ONNX WASM 变体与未签名边界。`pnpm verify:ecosystem-matrix` 逐项对照实时源码和清单，`manifest.mjs --check` 与 `--finalize` 同步校验并将 `compatibilityMatrixSha256` 与 `protocols` 摘要写入 `release-manifest.json`。
- **多商店审核预检**：`scripts/release/store-disclosures.json` 维护全部扩展权限与 `docs/en/guide/privacy.md` 锚点（以及 `PRIVACY.md` / `docs/guide/privacy.md` 隐私文档入口）的映射及 Firefox AMO 已记录告警边界。`pnpm verify:store-preflight` 校验 Chrome / Edge / Firefox AMO / Safari 构建产物并生成 `<target>-preflight.json` 与 `<target>-review-notes.md`；预检不执行商店上传或签名。
- **Firefox Android 运行时就绪与真机边界**：后台已对缺失 `windows` / `commands` / `sidebarAction` / `contextMenus` / `downloads` / `tabs.captureVisibleTab` 与部分 `browserAction` 接口做好防护，并保留 `FIREFOX_ANDROID_MIN_VERSION = '142.0'` 就绪门槛；遵循 2026-10-27 的桌面 140 / Android 142 内置数据同意边界，未完成真机验收前 `gecko_android` 仍保持未声明（`androidManifestDeclared: false`），Thunderbird 打包器也显式剔除 `gecko_android`。`pnpm test:mobile:ui` 在隔离非抢焦点桌面浏览器中校验移动端视口、零横向溢出与 `>=44px` 触控目标，但不替代真实 Android 设备验收。
- **Safari 工程校验与签名分层**：`scripts/safari/container/` 提供支持 8 种语言（`en`/`zh-Hans`/`zh-Hant`/`ja`/`ko`/`es`/`fr`/`ru`）的原生容器引导页与符合 Apple ITMS-91053 的 `PrivacyInfo.xcprivacy`；`scripts/safari/xcode-project.mjs` 与 `pnpm safari:verify-project` 同时兼容传统 `project.pbxproj` 与新版 macOS `project.xcproj`，支持在 Linux/macOS 跨平台静态校验 bundle ID、deployment target、营销/构建版本号、App Store 元数据（`LSApplicationCategoryType` 与 `ITSAppUsesNonExemptEncryption`）、高清容器图标同步、内嵌扩展 `buildSha256`、macOS 沙盒与 `network.client` entitlements 及 `PrivacyInfo.xcprivacy` 注册；macOS 本地可用 `pnpm safari:package --bundle-id <ID> --build-number <N> --build-unsigned` 执行无签名 `xcodebuild` 验证（明确报告 `signed: false, notarized: false`），并由维护者使用 `pnpm safari:signing-preflight` 分类核对本机 Apple Developer `TEAM_ID`、签名证书（区分 `Apple Distribution` / `Developer ID Application`）、公证工具、导出 `ExportOptions-{macos,ios}.plist` 并获取完整归档/导出/`ditto`+`notarytool`+`stapler`+`spctl` 命令。CI 仅执行无签名验证，不持有 Apple 凭据。

打包器只收集已构建且通过相应验证的产物，例如 `node scripts/release/bundle.mjs --target chrome`；不会自动构建或发布。临时目录统一为 `reports/release/`，已加入 Git 忽略并从 Firefox 源码 ZIP 排除，避免本地再次打包时夹带旧安装包。

相关官方说明：[GitHub 事件与标签过滤](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)、[GitHub Release 创建](https://cli.github.com/manual/gh_release_create)、[Firefox 签名与分发](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)。
