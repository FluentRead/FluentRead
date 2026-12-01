# FluentRead for Zotero

流畅阅读的独立 Zotero 桌面插件，兼容 **Zotero 7（Firefox 115 ESR）与 Zotero 8–10**，并自动跟随 `Zotero.locale` 切换中英文界面。可从文献库选择 PDF 批量翻译，在 Zotero 阅读器中划词翻译并复制或存为双语笔记，并将译文 PDF 或双语笔记保存回文献库。翻译在本地提取的文字上进行，原始附件与批注保持不变。

## 安装与构建

### 方式一：从 GitHub Releases 安装（推荐）

1. 前往 [FluentRead GitHub Releases](https://github.com/FluentRead/FluentRead/releases) 下载对应版本的 `fluent-read-<version>-zotero.xpi`。
2. 在 Zotero 桌面版中打开 **工具 → 插件**，点击右上角齿轮菜单，选择 **从文件安装插件**，选择下载的 XPI 文件。
3. 从工具栏或文献右键菜单打开流畅阅读工作台，配置语言与翻译服务。

### 方式二：从源码构建

在 [FluentRead](https://github.com/FluentRead/FluentRead) 仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm test:zotero
pnpm build:zotero
pnpm verify:zotero
```

产物为 `integrations/zotero/dist/fluentread-zotero.xpi`。此安装包是独立的 Zotero 插件；无需安装流畅阅读浏览器扩展，也不会读取浏览器扩展的密钥或设置。

插件内置面向 Zotero 7（Firefox 115 ESR）的 `Promise.withResolvers` / `AbortSignal.any` 运行时兼容层，同时支持 Zotero 7 与 Zotero 8–10。已在 macOS 的 Zotero 10 独立 profile 与 Windows 11 环境中完成核心流程与设置交互验证；建议首次使用时先在测试文献库体验。

## 使用说明

### 翻译服务与参数

在流畅阅读工作台配置源语言、目标语言与输出方式（工具栏改动会自动防抖保存）：

- **微软翻译**：无需模型 API Key；批量响应异常时自动逐段降级。
- **自定义兼容模型**：支持 OpenAI Chat Completions 兼容接口（含非标准完整路径），远程地址要求 HTTPS，本机模型支持回环 HTTP（`localhost` / `127.0.0.1` / `[::1]`）。支持：
  - **API 密钥显示/隐藏**与**测试连接**（先发极小样本校验配置，避免解析大 PDF 后才发现错误）。
  - **思考深度（Thinking Effort）**：`自动` / `关闭` / `低` / `中` / `高`，按所选推理档位向兼容网关透传 `reasoning_effort`，默认`自动`不额外注入参数。
- **PDF 排版模式**：
  - **原版排版**：保留原页版式与原图，适合双语对照精读。
  - **流畅重排**：将译文重排为易读页面并保留公式与图表原图，适合窄屏或密集双栏论文。
- **学术术语表**：每行一条，支持最多 500 条（以 `#` 开头的行为注释）：
  - `原词 = 译法` 或 `原词<Tab>译法`：按指定译法固定替换。
  - `原词 =`（留空译法）：保留原词不译（例如 `BERT =`）。
  - 2–8 位全大写缩写（如 `LLM`、`BERT`、`CUDA`）自动按大小写精确匹配，普通词汇不区分大小写。

### 批量队列与划词翻译

- 在文献库中选择带本地 PDF 的文献或 PDF 附件，从流畅阅读菜单加入翻译队列。多个文件依次处理，任务记录持久保存进度；支持单条暂停/继续/取消/删除、**用当前设置重试**，以及**全部暂停 / 全部继续 / 重试失败项 / 清理已结束记录**。
- 若遇到 401/403 鉴权失败，队列会自动暂停其余排队任务，避免连续消耗失败请求。
- 关闭或停用插件后，未完成任务恢复为暂停，由用户继续。继续前会校验附件身份与 SHA-256 内容摘要，避免把旧译文填入已修改的 PDF。
- 译文以新 PDF 附件保存到原文献下；独立 PDF 保留在原文献库和分类中。完成后可打开译文，或一键保存按页排列的双语笔记（含跳转回原 PDF 页码的链接）。
- 在 Zotero PDF 阅读器中选中文字可通过流畅阅读入口快速翻译，支持一键**复制译文**或**保存为双语笔记**；划词读取仅访问轻量元数据，不加载整份 PDF 字节。

### 无障碍与键盘操作

自绘下拉设置支持鼠标点选、滚轮/滚动条拖动（不提前失焦关闭）、方向键、`Home`/`End` 以及按语言名称或语言码首字母定位，按 `Enter` 或空格确认，按 `Escape`/`Tab` 或点击外部取消并保留原选项。

## 范围与隐私

- 面向 Zotero 桌面版（Zotero 7–10）和带文字层的 PDF。
  - **纯扫描件**需先添加 OCR 文字层；没有内置扫描件 OCR。
  - **混合扫描页 PDF**（部分页面为纯图/扫描页，其余页面有文字层）可正常翻译文字页，纯图/扫描页保留原页并在任务卡片给出非阻塞提示。
  - **受加密保护的 PDF** 会在解析阶段提前预检并提示，避免翻译完成后导出才失败。
- PDF 解析、排版和结果生成均在本机完成。发起翻译时仅发送待译文字和必要提示词；不会将整份 PDF 上传到 FluentRead 云端，不收集遥测。
- 配置位于当前 Zotero 配置目录的 `fluentread/settings.json`，API Key 单独保存在 `credentials.json`，任务进度和译文在 `tasks.json`。密钥不会写入任务快照、错误消息或笔记；本地凭据文件以最小权限写入，但非系统加密钥匙串。
- 首次使用重排或溢出续页导出时，可能按需下载约 5 MB 的固定版本开放许可字体，经长度与 SHA-256 校验后缓存在 `fluentread/fonts/`；此请求不含文献内容或密钥。PDF.js worker、CMap 与标准字体随 XPI 打包，不从 CDN 加载可执行代码。
- 工作台页启用严格 Content-Security-Policy，仅允许自身脚本、WASM 与 HTTPS/回环接口连接。

## 结构与授权

- `compat.ts`：Zotero 7（Firefox 115 ESR）运行时补丁、跨 Realm 错误辅助与中英文文案工具。
- `contracts.ts`：宿主、存储、任务与引擎的交接类型契约。
- `settings.ts`：设置归一化、安全端点校验与按语言推导默认目标语言。
- `translation.ts`：微软协议与 OpenAI 兼容执行器、精确路径转发、有界错误读取、非标准响应归一、术语保护与连接测试。
- `engine.ts`：PDF 解析（含 `.pdf` 后缀规范、加密预检与混合扫描页容错）、分段续译与原版/重排导出。
- `fontCache.ts`：支持窄存储桥接与离线快速失败的 PDF 字体缓存。
- `queue.ts`：持久任务队列、原子回滚、鉴权批量保护、双语笔记去重与批量操作。
- `workspace.{html,css,ts}`：Vue 工作台界面、CSP、中英文适配与无障碍下拉。
- `native.ts` / `platform.ts` / `bootstrap.js` / `package.mjs`：Zotero 生命周期绑定、原生文献库/文件/笔记端口与 XPI 打包。

此集成按 FluentRead 的 GPL-3.0 协议独立实现，XPI 内随附第三方依赖的授权说明。
