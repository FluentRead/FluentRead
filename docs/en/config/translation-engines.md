# Translation services

Manage all translation engines under **Settings → Basics → Translation services**.

FluentRead starts with **Free translation combo** out of the box. You can assign different services across 9 features from the popup provider strip or **Basics → General settings → Translation service selection**.

<LiveDemo kind="engines-live" en />

## Choose a service {#how-to-choose}

| Category | Recommended option & best use | API key |
| --- | --- | --- |
| **Free combo** | **Free translation combo** — 22 built-in free providers with auto-balancing and cooldown fallback | No |
| **Cloud APIs** | **DeepL / Microsoft / Google** & cloud vendors — fast and steady for long articles and docs | Yes |
| **AI models** | **DeepSeek / OpenAI / Claude / Gemini** — nuanced papers, reading, selection AI, and writing | Yes |
| **On-device** | **Built-in local models / Ollama** or [Built-in browser translation](/en/guide/chrome-translator) — offline, zero cloud upload | No |
| **Combo failover** | **Combo translation providers** — automatic failover across multiple engines | Depends |

::: warning Web subscriptions do not include API credits
FluentRead is free and open source, while third-party services bill separately. Consumer chat plans such as ChatGPT Plus or Claude Pro usually do **not** include API credits—check your provider's developer console.
:::

## Quick setup {#configure-and-start}

1. Open **Settings → Basics → Translation services** and click a service. Viewing its form never changes your current default.
2. Enter your API key, endpoint URL, or region. For AI services, pick a model (use **Custom model** for unlisted IDs, enter the **deployment name** for Azure, and set Thinking toggles per model if needed).
3. Click **Check connection** to verify credentials and endpoint access.
4. Click **Set as default service**, or assign per feature in **General settings → Translation service selection**. Unassigned features inherit **Follow default**.

Click **×** on any row to hide engines you do not use. Restore them anytime under **Custom providers → Restore removed providers** with keys and models intact.

In desktop Chrome, Edge, or Firefox, favorite the services you use and assign a key to **Cycle favorite translation services** in the browser's extension shortcut settings. Each press on a webpage selects the next available favorite and briefly shows the list with the active choice marked. A composite service needs at least one available member to appear in the cycle. The next full-page translation session and hover translation that follows the default use the new service.

## Offline models {#local-model-translation}

### Built-in local models

Download language packs under **Basics → Translation services → Local model translation**. Once a model reads **Ready offline**, you can translate without internet.

Open **System and data → Advanced & Privacy → Edge AI Resource Hub** to check WebGPU/SIMD hardware, benchmark mirrors, and manage storage quota. Downloads support pause/resume and release idle RAM automatically (see [local model memory FAQ](/en/guide/faq#do-local-models-reload-on-every-request-or-stay-in-memory-forever)).

| Model | Download size | Best for |
| --- | --- | --- |
| **Hunyuan Hy-MT3 1.8B** | ~1.32 GB | 102 languages with stronger accuracy, terminology, and formatting fidelity; supports GPU acceleration (uses more RAM) |
| **ZH ↔ EN lightweight pack** | ~239 MB | Fast everyday Chinese–English reading |
| **JA / FR / DE / ES / RU ↔ EN packs** | ~214–239 MB | Lightweight bidirectional reading with English |

### Run Hy-MT with Local Companion

Use an existing model file for trial and page translations. With Node.js 22 and a recent `llama-server` build for your hardware (e.g. NVIDIA CUDA, AMD ROCm or Apple Metal), run this from the source checkout:

```sh
node scripts/local-companion/hy-mt.mjs /path/to/Hy-MT3-1.8B-Q4_K_M.gguf
```

Put `llama-server` on PATH or set `LLAMA_SERVER` to its path. The launcher uses automatic layer offload. On Radeon, compare ROCm and Vulkan builds. For Intel OpenVINO builds it tries the listed NPU, then each GPU, then the server default if startup fails. Set `GGML_OPENVINO_DEVICE` to a listed name such as `NPU` or `GPU.1` to override this choice.

Already serving Hy-MT locally? You can skip the GGUF download. Start a server that exposes `/v1/models` and `/v1/chat/completions` without a key, then connect the companion in another terminal. Use the exact listed ID for `--model` or omit it if only one model is listed. The server selects the device.

| Runtime | Start server | Connect companion |
| --- | --- | --- |
| Apple Silicon · [MLX LM](https://huggingface.co/netprojects/Hy-MT3-1.8B-MLX-4bit) | `mlx_lm.server --model netprojects/Hy-MT3-1.8B-MLX-4bit --port 8000` | `node scripts/local-companion/hy-mt.mjs --server-port 8000 --model netprojects/Hy-MT3-1.8B-MLX-4bit` |
| AMD Ryzen AI · [FastFlowLM 1.0.14+](https://fastflowlm.com/docs/models/hy-mt3/) | `flm serve hy-mt3-flash:1.8b` | `node scripts/local-companion/hy-mt.mjs --server-port 52625 --model hy-mt3-flash:1.8b` |

Enable **Local Companion** under **Advanced & Privacy → Edge AI**, paste the one-time code from the terminal, then pick the matching model under **Translation services → Local model translation**. Pair again after restarting the companion. The browser download is optional and provides a fallback if the companion goes offline.

### Other offline engines

- **Ollama (local):** Start Ollama locally, pull a model, and enter its name under **Aggregators & endpoints → Ollama (local)** (`http://127.0.0.1:11434`). On lower-spec machines, set concurrency to `1` under [Request limits](/en/config/#request-limits).
- **Rapid-MLX (Apple Silicon):** Install with `pip install rapid-mlx`, then allow the extension origin: `rapid-mlx serve qwen3.5-4b-4bit --cors-origins chrome-extension://djnlaiohfaaifbibleebjggkghlmcpcj` (unpacked builds: use the ID from `chrome://extensions`; Firefox: `moz-extension://<uuid>`). Select **Rapid-MLX → Custom model** and enter an exact model ID from `curl http://127.0.0.1:8000/v1/models`; no key required. For another port, enter the full `/v1/chat/completions` URL in the server URL field.
- **Built-in browser translation:** Desktop Chrome 138+ and Edge 148+ provide a native on-device Translator API—see [Built-in browser translation](/en/guide/chrome-translator).

## Advanced features

### Free combo & batching {#how-free-translation-works}

- **Free translation combo** bundles 22 built-in free providers (including Microsoft, Bilibili Index-Translate, Google, Volcengine, Alibaba, Youdao Web, iCIBA, iFlyRec, 360, Lara, Yandex, MyMemory, Wikimedia MinT, and Vivaldi). It defaults to **Auto-balance** with automatic cooldown fallback, or you can switch to **Priority order** or lock one route.
- Google, Microsoft, DeepL, Azure, and Google Cloud batch short segments by default to reduce rate-limit pressure, falling back per segment if a batch response looks off.

### Cloud vendor APIs {#using-cloud-providers}

| Provider | Required fields | Notes |
| --- | --- | --- |
| **DeepL** | API key (Free or Pro) | Separate from DeepL web subscriptions |
| **DeepLX** | Optional URL & token | URL auth supports <code v-pre>{{apiKey}}</code> (e.g. <code v-pre>?token={{apiKey}}</code>) |
| **Google Cloud / Azure** | API key (+ Region for Azure) | Region must match your cloud resource |
| **Alibaba / Tencent / Baidu / Volcengine** | Console credentials & region | Stored locally; excluded from public shares |
| **MyMemory** | Optional contact email | Set source language manually for very short text |

### AI routing & keys {#using-ai-providers}

<span id="ai-context-and-multi-segment-translation"></span>
<span id="combo-translation-providers"></span>
<span id="using-multiple-api-keys"></span>

- **AI context & multi-segment translation:** Located under **Translation & Interaction → Web translation → Full page** (off by default). AI Context sends page title and nearby paragraphs for disambiguation; AI Multi-segment (under **Advanced**) batches up to 8 paragraphs or 2,000 characters with per-segment fallback.
- **Smart Tiered Routing:** Located under **Advanced & Privacy → Requests & retries**. Routes simple and complex segments across fast/deep tiers or adjusts thinking budgets dynamically based on length, code/math, and terminology density.
- **Combo translation providers:** Group 2+ configured engines under **Translation services → Custom providers → Combo translation** with **Round-robin**, **Random**, or **Smart** failover. Failover uses backup member quota.
- **Multiple API keys:** Enter one key per line under **Key management** to distribute concurrency and cool down rate-limited keys automatically.
- **Usage visibility:** Open **Rules & Tools → Translation statistics** to inspect [AI model usage](/en/guide/model-usage) and [Translation statistics](/en/guide/translation-stats).

## Custom endpoints

### Base URL rules

| Input | Resolved request URL |
| --- | --- |
| `https://api.example.com` | Appends `/v1/chat/completions` |
| `https://api.example.com/v1` | Appends `/chat/completions` |
| Full endpoint or proxy URL | Sent as-is without modification |

For example, [OpenCode Zen](https://opencode.ai/docs/zen/) uses `https://opencode.ai/zen/v1` with the model ID minus the `opencode/` prefix. Endpoints speaking only `/responses`, `/messages`, or native Gemini protocols cannot be used as OpenAI-compatible URLs.

### Headers & proxies

- **Custom headers:** Enter JSON under **Endpoint compatibility → Custom headers** (e.g. `{"X-Title": "My client"}`). Stored as credentials and excluded from public shares.
- **Strip origin headers:** Add exact hostnames when a self-hosted endpoint rejects browser origins. Removes `Origin` by default, with `Referer` optional.
- **Gemini proxy:** Supports templates such as `https://myproxy.example/v1beta/models/{model}:generateContent?key={key}`.
- **Tencent Hunyuan models:** Migrated to [TokenHub](https://console.cloud.tencent.com/tokenhub/) with regional domains (international and South China keys are separate); **Tencent Hunyuan Translate** still uses SecretId / SecretKey.
- **Local ACP bridge (experimental):** Run `node scripts/agent-bridge/bridge.mjs --agent=copilot` (or `--agent=opencode`) and paste the loopback URL and temporary token into an OpenAI-compatible provider (non-streaming text only).

## Troubleshooting

- **ChatGPT plan:** Sign in with ChatGPT is not yet open in public releases—see [ChatGPT plan availability](/en/config/chatgpt-plan) or the maintainer [ChatGPT access application](/en/guide/chatgpt-application).
- **Connection check failed:** Check the endpoint path first (an HTML 404 usually means the URL is wrong), then check balance and region. If short text works while full pages fail, lower concurrency under [Request limits](/en/config/#request-limits).

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/chrome-translator">Built-in browser translation →</a>
    <a href="/en/config/privacy-protection">Translation privacy →</a>
    <a href="/en/guide/model-usage">AI model usage →</a>
  </div>
</div>
