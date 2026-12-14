# 翻译服务与模型配置

在**设置 → 基础配置 → 翻译服务**中管理全部翻译引擎。

安装后默认启用**免费翻译服务组合**。你可以在弹窗服务条或**基础配置 → 通用设置 → 翻译服务选择**中，为网页、划词、文档、字幕等 9 项功能分别指定引擎。

<LiveDemo kind="engines-live" />

## 按场景选服务 {#怎么选}

| 类别 | 推荐方案与适用场景 | 需要密钥 |
| --- | --- | --- |
| **免费组合** | **免费翻译服务组合** — 内置 22 条免费线路，装完即用，自动均衡与冷却回退 | 否 |
| **云 API** | **DeepL / 微软 / 谷歌**及云厂商接口 — 长文与批量文档稳定快速 | 是 |
| **AI 大模型** | **DeepSeek / OpenAI / Claude / Gemini** — 论文、深度阅读、AI 讲解与写作 | 是 |
| **本机离线** | **内置本地模型 / Ollama** 或[浏览器内置翻译](/guide/chrome-translator) — 断网可用，数据不出设备 | 否 |
| **组合回退** | **组合翻译服务** — 多引擎自动容灾，降低单线限流影响 | 视成员而定 |

::: warning 聊天会员不等同于 API 额度
流畅阅读免费开源，第三方接口由对应服务商计费。ChatGPT Plus、Claude Pro 等网页订阅通常**不包含** API 额度，请以开发者控制台为准。
:::

## 快速配置 {#配置并开始使用}

1. 打开**设置 → 基础配置 → 翻译服务**，点击目标服务。此时仅打开表单，不会改掉当前默认引擎。
2. 填写 API Key、接口地址或区域。AI 服务需选择模型；列表外可在**自定义模型**填官方 ID，Azure 填写**部署名称**，也可按模型配置思考开关。
3. 点击**检查连接**，确认接口与密钥可用。
4. 点击**设为默认翻译服务**，或在**通用设置 → 翻译服务选择**中按功能单独指定。未单独指定的功能会自动**跟随默认**。

点击目录行末的 **×** 可隐藏暂不使用的引擎。随时可在**自定义服务 → 恢复已移除服务**中找回，原有密钥与模型完整保留。

在桌面版 Chrome、Edge 或 Firefox，可以先收藏常用服务，再在浏览器的扩展快捷键设置中为 **Cycle favorite translation services** 指定按键。在网页上每按一次，就按收藏顺序切换到下一个可用的默认服务，临时列表会标记当前项。组合翻译服务至少有一个可用成员才参与轮换。下一次开启全文翻译时使用新服务，跟随默认服务的悬浮翻译也随之切换。

## 本机离线翻译 {#本地模型翻译}

### 内置本地模型

前往**基础配置 → 翻译服务 → 本地模型翻译**下载语言包，状态变为**可离线使用**后即可断网翻译。

你也可以在**系统与数据 → 高级与隐私 → 端侧 AI 资源中心**检测 WebGPU / SIMD 硬件能力、测速镜像并管理存储配额。下载支持断点续传，空闲后自动释放内存（见[本地模型内存说明](/guide/faq#本地模型会每次重新加载吗-会一直占用内存吗)）。

| 模型 | 下载体积 | 适合场景 |
| --- | --- | --- |
| **混元 Hy-MT3 1.8B** | 约 1.32 GB | 支持 102 种语言，准确度、专业术语与格式还原更强；支持显卡加速，需较多内存 |
| **中英轻量语言包** | 约 239 MB | 轻巧快速，适合日常中英双向阅读 |
| **日 / 法 / 德 / 西 / 俄 ↔ 英语轻量包** | 约 214–239 MB | 对应语种与英语的轻量双向阅读 |

### 用本地算力伴侣运行混元

在电脑上已有混元权重时，可以直接用它试译和翻译网页。使用 Node.js 22 和适配显卡的新版 `llama-server`（如 NVIDIA CUDA、AMD ROCm 或 Apple Metal 构建），在源码根目录运行：

```sh
node scripts/local-companion/hy-mt.mjs /path/to/Hy-MT3-1.8B-Q4_K_M.gguf
```

将 `llama-server` 加入 PATH 或用 `LLAMA_SERVER` 指定路径。普通构建自动分配模型层。Radeon 可对比 ROCm 和 Vulkan 构建。Intel OpenVINO 构建先试 NPU，再逐个尝试 GPU，启动失败时使用服务默认设备。也可用 `GGML_OPENVINO_DEVICE` 指定 `NPU` 或 `GPU.1` 等实际设备名。

已有本机服务时，无需另下 GGUF。服务需提供免密的 `/v1/models` 和 `/v1/chat/completions`。先启动服务，再在另一终端连接伴侣。`--model` 使用服务列表中的完整 ID；只列出一个模型时可省略。实际设备由服务管理。

| 运行时 | 启动服务 | 连接伴侣 |
| --- | --- | --- |
| Apple Silicon · [MLX LM](https://huggingface.co/netprojects/Hy-MT3-1.8B-MLX-4bit) | `mlx_lm.server --model netprojects/Hy-MT3-1.8B-MLX-4bit --port 8000` | `node scripts/local-companion/hy-mt.mjs --server-port 8000 --model netprojects/Hy-MT3-1.8B-MLX-4bit` |
| AMD Ryzen AI · [FastFlowLM 1.0.14+](https://fastflowlm.com/docs/models/hy-mt3/) | `flm serve hy-mt3-flash:1.8b` | `node scripts/local-companion/hy-mt.mjs --server-port 52625 --model hy-mt3-flash:1.8b` |

在**高级与隐私 → 端侧 AI 资源中心 → 本地算力伴侣**打开开关并粘贴终端配对码，然后在**翻译服务 → 本地模型翻译**选择对应混元模型。配对码单次有效，重启伴侣后需重新配对。浏览器内下载仅用于离线备用；伴侣断开时，扩展会尝试使用已下载的同款模型。

### 其他离线引擎

- **Ollama（本地）**：启动本机 Ollama 并拉取模型后，在 **聚合平台与接口 → Ollama（本地）** 中填入模型名即可直连 `http://127.0.0.1:11434`。低配设备建议在[请求限制](/config/#请求限制)中将并发设为 `1`。
- **Rapid-MLX（Apple Silicon）**：`pip install rapid-mlx` 安装后，允许扩展来源启动：`rapid-mlx serve qwen3.5-4b-4bit --cors-origins chrome-extension://djnlaiohfaaifbibleebjggkghlmcpcj`（解压加载版换成 `chrome://extensions` 显示的 ID；Firefox 用 `moz-extension://<uuid>`）。选择 **Rapid-MLX → 自定义模型**，填写 `curl http://127.0.0.1:8000/v1/models` 返回的准确模型 ID，默认无需 Key；改端口时在服务地址填写完整的 `/v1/chat/completions` URL。
- **浏览器内置翻译**：桌面 Chrome 138+ 与 Edge 148+ 支持调用系统级 Translator API 离线翻译，详见[浏览器内置翻译](/guide/chrome-translator)。

## 进阶能力

### 免费组合与合批 {#免费翻译如何工作}

- **免费翻译服务组合**内置 22 个免费提供方（含微软、Bilibili Index-Translate、谷歌、火山、阿里、有道、金山、讯飞听见、360、Lara、Yandex、MyMemory、Wikimedia MinT、Vivaldi 等）。默认按健康度与速度**自动均衡**并自动冷却异常线路，也可切换为**优先顺序**或锁定单线。
- 谷歌、微软、DeepL、Azure 与谷歌云默认合并短段落，以减轻限流压力；批次异常时自动回退逐段翻译。

### 云厂商 API {#使用云服务厂商}

| 服务 | 必填项 | 注意事项 |
| --- | --- | --- |
| **DeepL** | API Key（区分 Free / Pro） | 网页订阅与 API 套餐不互通 |
| **DeepLX** | 接口地址与 Token（可选） | 自定义网址支持占位符 <code v-pre>{{apiKey}}</code>（如 <code v-pre>?token={{apiKey}}</code>） |
| **谷歌云 / Azure** | API Key（Azure 另需区域） | 区域须与云控制台资源一致 |
| **阿里云 / 腾讯云 / 百度 / 火山** | 控制台密钥与地域 | 凭据仅存本机，不进公开分享 |
| **MyMemory** | 联系邮箱（可选） | 极短句识别不准时可手动指定源语言 |

### AI 进阶调度 {#使用-ai-服务}

<span id="ai-精翻与多段翻译"></span>
<span id="组合翻译服务"></span>
<span id="使用多个-api-key"></span>

- **AI 智能上下文与多段翻译**：位于**翻译与交互 → 网页翻译 → 全文翻译**（默认关闭）。智能上下文会附带页面标题与相邻段落消歧；多段翻译位于**高级**选项，默认每批合并最多 8 段或 2,000 字符，异常自动回退逐段。
- **智能分级路由**：位于**高级与隐私 → 请求与重试**。开启后按段落长度、代码/公式与术语密度自动分配快速档或深度档服务，或动态调节推理思考档位。
- **组合翻译服务**：在**翻译服务 → 自定义服务 → 组合翻译**将 2 个以上已配服务编组，支持**轮流**、**随机**与**智能**回退。回退会消耗备用成员额度。
- **多 API Key 轮换**：在**密钥管理**逐行填入多个 Key，系统会自动分担并发并冷却触发限流的 Key。
- **用量追踪**：前往**规则与工具 → 翻译统计**查看[模型用量](/guide/model-usage)与[翻译统计](/guide/translation-stats)。

## 接口兼容

### 接口地址规则

| 填写方式 | 实际请求地址 |
| --- | --- |
| `https://api.example.com` | 自动补全 `/v1/chat/completions` |
| `https://api.example.com/v1` | 自动补全 `/chat/completions` |
| 完整接口路径或代理地址 | 原样请求，不自动补全 |

以 [OpenCode Zen](https://opencode.ai/docs/zen/) 为例，地址填 `https://opencode.ai/zen/v1`，模型填不带 `opencode/` 前缀的 ID。仅支持 `/responses`、`/messages` 或原生 Gemini 协议的接口不能填在 OpenAI 兼容处。

### 请求头与代理

- **自定义请求头**：在**接口兼容 → 自定义请求头**填写 JSON（如 `{"X-Title": "My client"}`）。按凭据级存储，不进公开分享。
- **移除来源请求头**：自建接口拒绝浏览器来源时填写精确域名。默认移除 `Origin`，可按需同时移除 `Referer`。
- **Gemini 代理**：支持地址模板 `https://myproxy.example/v1beta/models/{model}:generateContent?key={key}`。
- **腾讯混元模型**：已迁移至 [TokenHub 控制台](https://console.cloud.tencent.com/tokenhub/)，需匹配区域域名（国际与华南密钥不互通）；**腾讯混元翻译**仍使用 SecretId 与 SecretKey。
- **本机 Agent 桥接（实验性）**：运行 `node scripts/agent-bridge/bridge.mjs --agent=copilot`（或 `--agent=opencode`），将输出的回环地址与临时令牌填入兼容接口，仅支持非流式文本翻译。

## 常见问题与排查

- **ChatGPT 套餐**：当前公开版本暂未开放网页登录接入，详情见[ChatGPT 套餐接入状态](/config/chatgpt-plan)；维护者申请流程见[申请 ChatGPT 接入](/guide/chatgpt-application)。
- **检查连接失败**：先核对接口路径（返回 HTML 404 通常是路径错误）、账户余额与地域。若短句正常但长页频繁报错，请前往[请求限制](/config/#请求限制)调低并发。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/chrome-translator">浏览器内置翻译 →</a>
    <a href="/config/privacy-protection">翻译隐私防护 →</a>
    <a href="/guide/model-usage">模型用量 →</a>
  </div>
</div>
