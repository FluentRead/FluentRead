# 词典与学习卡

导入 MDict、StarDict、DSL 或 Yomitan 离线词典，自定义查词接口并一键推送 Anki。入口在**设置 → 翻译与交互 → 划词翻译 → 词典与学习卡**。

<LiveDemo kind="selection-live" />

## 导入离线词典

点击**导入离线词典**，一次性多选同一本词典的相关文件：

| 词典格式 | 需要选择的文件 |
| --- | --- |
| MDict | `.mdx`（可附选 `.mdd`、`.css` 与媒体文件） |
| StarDict | `.ifo`、`.idx`（或 `.idx.gz`）、`.dict`（或 `.dict.dz` / `.dict.gz`） |
| DSL | `.dsl`（UTF-8 / 带 BOM 的 UTF-16，支持 `.dz` / `.gz` 压缩） |
| Yomitan | 包含 `index.json` 与 `term_bank_*.json` 的 ZIP 包 |

- **本地索引与上限**：单次选择上限 128 MiB（解压后 256 MiB、50 万词条），在独立 Worker 中建索引。词库仅存当前浏览器本地，不进入配置备份或配方导出，换设备重新导入即可。
- **原版排版展示**：展开**词典原版排版**可查看原 HTML、样式与本地音图；脚本、表单与外部资源默认禁用。支持 MDict 1.x / 2.x 与 `Encrypted=2` 索引，不支持密码加密正文和 DRM。

## 制卡与 Anki

在划词卡片中展开**学习卡预览与导出**，核对正反面后即可导出 **CSV / Markdown**，或一键推送至 Anki：

- **AnkiConnect 配置**：本机打开 Anki 并安装 AnkiConnect 插件，填入已有牌组名、笔记类型与正反面字段（默认 `Basic` / `Front` / `Back`）。仅接受本机回环地址，不自动新建牌组，默认开启防重。
- **可用占位符**：`{{word}}`、`{{phonetic}}`、`{{definition}}`、`{{example}}`、`{{audio}}`、`{{etymology}}`、`{{inflections}}`、`{{ai_explanation}}`、`{{context_sentence}}`、`{{source}}`、`{{source_url}}`。缺失字段自动留空，`ai_explanation` 仅复用当前卡片已完成的讲解，不会额外调 AI。

## 自定义查词来源

### JSON 配方

点击**添加来源**，填写含 `{{word}}` 的查询地址（仅限 HTTPS 或本机 `localhost` / `127.0.0.1` / `[::1]`）：

```text
https://api.dictionaryapi.dev/api/v2/entries/en/{{word}}
```

随后按返回结构填写字段路径（支持点号、数组下标、`[*]` 与开头 `$`）：

```text
释义：[0].meanings[*].definitions[*].definition
音标：[0].phonetic
音频：[0].phonetics[0].audio
例句：[0].meanings[*].definitions[*].example
```

### 脚本与网页词典

- **JavaScript 配方**：后台抓取接口后把 `word` 和 JSON `data` 交给内置 QuickJS 沙箱整理成标准对象，再按字段路径提取。脚本无网络、文件与网页读写权限。
- **网页词典来源**：填写含 `{{word}}` 的词典网址，划词后点击**加载词典网页**才会请求目标站；若站点禁止 iframe 嵌入，点击**在新标签页打开**即可。
- **配方导出与分享**：**导出配方**仅含来源、字段路径与脚本，自动剔除鉴权请求头与离线词库。此工作区仅在浏览器扩展中提供，油猴脚本保持原有在线查词流程。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/deepseek-harness">划词翻译 →</a>
    <a href="/guide/vocabulary-book">学习中心与词书 →</a>
    <a href="/guide/share-cards">双语分享卡片 →</a>
  </div>
</div>
