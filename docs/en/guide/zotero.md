# Zotero Literature Translation

A deeply integrated, open-source academic translation plugin for **Zotero 7 and Zotero 8–10**: **24 built-in translation services** (including a keyless **Smart Free Pool**, major LLM presets, and local Ollama), a **two-step library toolbar confirmation menu**, background zero-orphan vector PDF export, instant cached **Title & Abstract** translation in the Right Item Pane, rich inline reader selection translation, and three opt-in Reading Assist tools (**paragraph-anchored bilingual hover sync**, **prose-filtered Smart Info Highlight**, and **dynamic paragraph Focus Spotlight**) — with 100% local PDF parsing.

> Installed and configured independently from the browser extension; API keys are stored separately and full PDFs are never uploaded.

## 3-Step Install & Setup

<GuideVisual kind="zotero-install" :en="true" />

1. **Install XPI**: Download `fluent-read-<version>-zotero.xpi` from the [latest GitHub Releases](https://github.com/FluentRead/FluentRead/releases/latest), then open **Tools → Plugins → Gear Menu → Install Plugin From File** in Zotero.
2. **Configure in Native Preferences**: Open **Zotero Settings → FluentRead**. Start immediately with keyless services (**Smart Free Pool**, **Microsoft Translate**, **Bilibili 35B**, **Google**, etc.) or pick from **24 services** across 3 groups (**DeepSeek, OpenAI, Claude, Gemini, Qwen, GLM, Kimi, DeepL, DeepLX, local Ollama**, and custom OpenAI-compatible endpoints) with independent per-service key storage and 1-click **Test Connection**.
3. **Translate Effortlessly**: FluentRead blends natively into Zotero's main toolbar, PDF reader toolbar, right item pane, and item context menu.

## 6 Native Zotero Integration Points

<GuideVisual kind="zotero-workflow" :en="true" />

| Surface | Icon & Interaction | Best For |
| --- | --- | --- |
| **Main Library Toolbar** | Brand translate icon with live active-task badge | Click opens an anchored **two-step confirmation menu** showing the real paper title, active provider, layout mode, and target language (zero accidental clicks); right-click opens the lightweight Workspace |
| **Item Context Menu** | `FluentRead` submenu: `Bilingual PDF`, `Translation-Only`, `Open Translated PDF`, `Translate Title & Abstract` | Choose output mode per paper, jump straight to generated PDFs, or translate Title & Abstract even for items without PDFs |
| **Right Item Pane** | Native sidebar section (both Library & PDF Reader) | Check PDF status, view instant cached **Title & Abstract** bilingual cards (with Copy, Save Item Note, and Retranslate), and toggle reading assist |
| **PDF Reader Toolbar** | Crisp inline SVG dual icons: `Translate / Switch` + `✦ Reading Assist` | Live `%` progress while translating; **1-click Original ↔ Bilingual toggle** once ready; `✦` opens the viewport-safe Reading Assist popover |
| **Background Runner + Lean Workspace** | Background singleton runner with Zotero's native bottom-right progress toast | **Closing the Workspace never interrupts translation**; supports per-task **Page Range** (e.g. `1-5`), batch **Retry Failed**, and keeps originals & annotations untouched |
| **Library Status Column (Opt-in)** | Optional `FluentRead` status dot column in the item tree header | Spot translated papers (green dot) or active jobs (rose dot) at a glance |

## Rich Inline Selection & Opt-In Reading Assist (Default OFF)

<GuideVisual kind="zotero-reading" :en="true" />

- **Rich Zero-Popup Inline Selection**: Select text in Zotero's PDF, EPUB, or snapshot reader to see translations inline (backed by a persistent local LRU cache):
  - **Smart Reverse Direction**: When source is `Auto Detect` and target is Chinese, selecting Chinese text automatically flips to `ZH → EN` with a clickable direction pill to swap manually anytime.
  - **Compact Micro-Toolbar**: Toggle **Bilingual Pairs**, **Copy**, **Read Aloud (TTS)** when available, **`+ Term`** (1-click deduped append to your academic glossary for concise selections), **Save Page-Linked Bilingual Note**, and **Retranslate**.
- **Bilingual Hover Sentence Sync** *(default OFF)*: Uses spatial paragraph clustering, top-Y alignment, and citation-token matching (`[13]`, `BLEU`, etc.) so hovering any sentence illuminates its **exact paired sentence** without cross-paragraph jumps.
- **Smart Information Highlight** *(default OFF)*: Scores body prose per paragraph, automatically filtering out author names, affiliations, emails, short headings, and bare citations, with viewport culling & rAF chunking for smooth 100-page PDF scrolling.
- **Dynamic Paragraph Focus Spotlight** *(default OFF)*: Smoothly expands to illuminate the **entire hovered paragraph block** (and its paired opposite-side paragraph on bilingual spreads), falling back to a soft guide band only over empty margins.

## 24 Services, Vector PDF Export & Academic Optimizations

| Feature | Details |
| --- | --- |
| **24 Services in 3 Groups** | **Free (No API Key)** (Smart Free Pool, Microsoft, Bilibili 35B, Google, iFlyrec, Volcengine, Alibaba, Lara, Vivaldi), **AI Models** (DeepSeek, OpenAI, Claude, Gemini, Qwen, Zhipu GLM, Kimi, Doubao, SiliconFlow, OpenRouter, Groq), and **Pro & Local** (DeepL, DeepLX, Ollama Local, Custom OpenAI-Compatible); per-service profiles & keys are preserved automatically |
| **Zero-Orphan Vector PDF Export** | Shares FluentRead's native vector layout pipeline: subsetted CJK fonts with comfortable line leading, **auto-translated PDF bookmarks/outlines**, single-block glyph-fallback micro-patching (`pdfBlockRasterizer`), **Preserve Layout / Readable Reflow**, and **Compact / Balanced / High Fidelity** quality presets |
| **Per-Task Page Range** | Optional `Pages` input in the Workspace Hero card (e.g. `1-5` or `3`) filters translated segments to only those pages — saving tokens and time when previewing long papers |
| **Academic Optimizations** | **Academic / Faithful / Fluent** translation styles, AI **Discourse Term Consistency**, configurable **Concurrency** (`Auto / 2 / 3 / 5`), optional **Custom Academic Prompt**, and **Thinking Effort** for reasoning models |
| **Academic Glossary & Domain Presets** | One rule per line (`Source = Target`, up to 500 rules; `BERT =` keeps acronyms untouched) plus 4 one-click deduped domain presets (**CS & AI**, **BioMed**, **Physics & Math**, **Economics**) |

<details class="guide-details">
<summary>Advanced: Architecture, Building from Source & Local Privacy</summary>

- **Lean Separated Architecture**: PDF.js and `pdf-lib` live strictly inside the background singleton Runner frame, keeping the Workspace UI lightweight and instant to open; source PDF byte buffers are released immediately after export to keep peak memory flat.
- **Local Privacy & Persistent Cache**: PDF parsing and export run locally with zero telemetry. Settings live in `<Zotero Profile>/fluentread/settings.json`, per-service API keys live in restrictive-permission `credentials.json`, resumable queues in `tasks.json`, and persistent selection/abstract translations (up to 1,024 entries / 2 MB atomic write) in `cache.json`. Both font cache and translation cache can be cleared anytime from **Zotero Settings → FluentRead**.
- **Build from source**: Run `pnpm build:zotero` at the repository root to generate `integrations/zotero/dist/fluentread-zotero.xpi`; run `pnpm test:zotero` for the offline test suite. Source details live in the [Zotero plugin directory](https://github.com/FluentRead/FluentRead/tree/main/integrations/zotero).
- **Supported PDFs**: Desktop Zotero 7–10 with text-layer PDFs. Fully scanned PDFs require OCR first; mixed scanned pages are preserved as-is with a non-blocking warning; encrypted PDFs fail fast before spending tokens.

</details>

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/document-translation">Document translation →</a>
    <a href="/en/guide/information-highlight">Smart highlighting →</a>
    <a href="/en/config/translation-engines">Translation services →</a>
  </div>
</div>
