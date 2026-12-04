# Zotero 文献翻译

面向桌面端 **Zotero 7 及 8–10** 的独立插件，支持批量翻译带文字层的 PDF 论文、阅读器划词翻译，并将双语 PDF 附件或按页笔记自动存回文献库。

## 安装插件

### 官方安装包

1. 前往 [FluentRead GitHub Releases](https://github.com/FluentRead/FluentRead/releases) 下载 `fluent-read-<version>-zotero.xpi`。
2. 在 Zotero 打开**工具 → 插件 → 右上角齿轮 → 从文件安装插件**，选中下载的 XPI 文件。
3. 打开流畅阅读工作台，设置目标语言与翻译引擎。

### 从源码构建

在 [FluentRead](https://github.com/FluentRead/FluentRead) 仓库根目录运行 `pnpm build:zotero`，产物输出至 `integrations/zotero/dist/fluentread-zotero.xpi`。建议先在测试文献库试用。

## 引擎与排版设置

工作台顶栏的源语言、目标语言与输出格式修改后会自动保存：

- **微软翻译**：默认开箱即用，无需 API Key；批次返回异常时自动回退逐段翻译。
- **OpenAI 兼容服务**：填入 Chat Completions 地址（根地址或完整自定义路径）、模型名与 API Key。远程地址要求 HTTPS，本机模型可使用 `localhost`、`127.0.0.1` 或 `[::1]` 的 HTTP 回环地址；支持密钥显隐切换及**测试连接**。
- **思考深度**：兼容推理模型支持 `自动 / 关闭 / 低 / 中 / 高`（默认 `自动` 不改动请求体）。
- **PDF 排版模式**：可选**原版排版**（保留版式、图表与公式位置）或**流畅重排**（重排段落更适合长文连续阅读，同时保留公式、表格与插图）。
- **学术术语表**：每行一条，最多 500 条，`#` 开头为注释。`原词 = 译法`（或 Tab 分隔）固定译文，`原词 =` 留空表示保留专名不翻译（如 `BERT =`）。2–8 位全大写缩写（如 `LLM`、`BERT`、`CUDA`）区分大小写，其余词条默认不区分。
- **输出方式**：可选双语或纯译文 PDF，并设置完成后是否自动打开。

## 批量队列与划词

1. 在文献库选中带本地 PDF 的论文条目（或直接选中 PDF 附件），通过流畅阅读菜单加入队列。
2. 在工作台按顺序跟踪进度，支持单条暂停、继续、重试、**用当前设置重译**、删除，以及批量**全部暂停 / 全部继续 / 重试失败 / 清理已完成**。遇到 HTTP 401 或 403 鉴权错误会自动暂停后续队列，避免无效消耗。
3. 译文 PDF 作为新附件挂在原条目下，完整保留原 PDF 与批注；独立 PDF 保留在原库与分类中，也可保存按页关联的双语笔记。
4. **阅读器划词**：在 Zotero PDF 阅读器中选中任意段落点击流畅阅读动作即可快速翻译（仅读取轻量元数据，不解析整份 PDF），支持一键**复制**或**存为双语笔记**。

> 关闭或禁用插件会暂停未完成任务，恢复后继续请求。修改语言或引擎只影响新任务，清理任务记录不会删除已生成的 PDF 或笔记。

## 边界与本地存储

- **支持格式**：支持桌面 Zotero（7–10）中带文字层的 PDF。纯扫描件需先 OCR；混合 PDF 会翻译文字页并原样保留扫描页同时给出提示；加密 PDF 在预检阶段快速拦截，不消耗额度。暂不支持 EPUB、网页库或移动端。
- **本地解析**：PDF 解析与导出全部在本机执行，仅发送待译文字与必要提示词给你配置的服务，不上传整份 PDF，无任何遥测。
- **本地存储与字体**：设置与进度保存在 Zotero 配置目录的 `fluentread/` 下，密钥存于本机 `credentials.json`（不写入任务记录、报错或笔记，但未使用系统钥匙串加密）。首次导出重排或续页 PDF 时会下载约 5 MB 开放字体，经大小与 SHA-256 校验后本地缓存，字体请求不含论文内容或密钥。

保存失败请确认文献库可写，找不到 PDF 请先确认附件已下载。更多源码与构建细节见 [Zotero 插件目录](https://github.com/FluentRead/FluentRead/tree/main/integrations/zotero)。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/document-translation">文档翻译 →</a>
    <a href="/config/translation-engines">翻译服务与模型配置 →</a>
    <a href="/guide/glossary">术语库 →</a>
  </div>
</div>
