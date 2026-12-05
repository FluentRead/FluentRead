# Settings overview

Use the extension popup for quick tab actions and Settings for global preferences.

Click **Settings** in the top-right corner of the popup to open Settings. You can search any control from the top left, and most changes save automatically.

<LiveDemo kind="settings-live" en />

## Popup vs. Settings

| Surface | How to open | Core role |
| --- | --- | --- |
| **Extension popup** | Click the toolbar icon | Switch languages and providers, run full-page (<kbd>Alt</kbd> + <kbd>T</kbd>) or section translation, toggle bilingual mode and **Aa** readable font, set site rules, and open quick cards |
| **Settings** | Click **Settings** in the popup | Manage global options across four groups: keys and local models, appearance, shortcuts, site rules, glossaries, learning center, statistics, and backups |

The popup header provides **Sidebar translation**, **Sponsor**, and **Settings**. Below the main card, a default 2×2 grid covers Hover translation, Selection translation, Image translation, and Document translation.

## Settings structure

| Group | Sections | Common uses |
| --- | --- | --- |
| **Basics** | General settings · Translation services · Appearance | Master switch, default language and routing, command palette, presets, credentials, styles, and 16 skins |
| **Translation & Interaction** | Web translation · Floating Button & Menu · Selection translation · Input & Writing · Image & Manga · Video Subtitles | Page/hover/section behavior, reading assistance, floating ball and context menu, selection AI, writing, images, and captions |
| **Rules & Tools** | Website rules · Glossaries · Translation center · Learning center · Translation statistics | Per-domain rules and content selectors, glossaries, parallel comparison, vocabulary and history, and usage stats |
| **System and data** | Advanced & Privacy · Backup and restore · About FluentRead | Translation privacy, rate limits and Smart Tiered Routing, cache, Edge AI Resource Hub, backups, and 6-hour snapshots |

## Quick lookup

| Goal | Where to go |
| --- | --- |
| Change default language, master switch, or presets | **Settings → Basics → General settings** |
| Assign different services across 9 features | **Settings → Basics → General settings → Translation service selection** or [Translation services](/en/config/translation-engines) |
| Pick translation styles, skins, fonts, or popup layout | **Settings → Basics → Appearance** (see [Appearance & reading assistance](/en/config/appearance)) |
| Customize shortcuts, reading aids, or skipped languages | **Settings → Translation & Interaction → Web translation** (see [Shortcuts](/en/guide/custom-hotkey)) |
| Set per-domain auto-translate, disable, or content rules | **Settings → Rules & Tools → Website rules** (see [Site rules & reading area](/en/config/site-adaptation)) |
| Redact or block sensitive text before sending | **Settings → System and data → Advanced & Privacy** (see [Translation privacy](/en/config/privacy-protection)) |
| Check WebGPU/SIMD hardware and local models | **Settings → System and data → Advanced & Privacy → Edge AI Resource Hub** |
| Export backups, inspect snapshots, or set up sync | **Settings → System and data → Backup and restore** (see [Backup & sync](/en/config/backup-sync)) |

## Core global options

- **Start extension (Master switch):** Located at the top of **Basics → General settings**. Turning it off pauses translation and the writing assistant while keeping completed translations ready to view or export.
- **Command Palette & Scenario Presets:** Manage the Global Command Palette (default <kbd>Alt</kbd> + <kbd>K</kbd> / <kbd>Option</kbd> + <kbd>K</kbd>) and 5 presets (Academic papers, Technical docs, Social feeds, Manga, Language learning with videos) under **Basics → General settings**.
- **Editing a service keeps your default:** Clicking a service in **Basics → Translation services** only opens its form. Click **Set as default service** after testing, or route per feature in **Translation service selection**.
- **Languages & tags to skip:** Exclude specific languages (Simplified and Traditional Chinese separately) and HTML tags under **Translation & Interaction → Web translation**. This skips full-page, hover, and title translation without affecting selection, documents, images, or captions.
- **Skins, fonts & layout:** **Basics → Appearance** offers 16 popup skins and 10 built-in font stacks. You can reorder or hide popup cards without turning off features, and set sidebar scope (`tab` or `window`).
- **Resource Hub & statistics:** Open **Advanced & Privacy → Edge AI Resource Hub** to check hardware and manage offline models. Open **Rules & Tools → Translation statistics** for [Translation statistics](/en/guide/translation-stats) and [AI model usage](/en/guide/model-usage).

## Request limits {#request-limits}

If an engine hits rate limits or long pages time out, tune concurrency, rate caps, retries, and timeout under **Settings → System and data → Advanced & Privacy → Requests & retries**:

| Setting | Default | Notes |
| --- | --- | --- |
| **Concurrent requests** | `10` | Global concurrency cap; extra requests queue cleanly |
| **Max requests per second** | `10` | Set to `0` for unlimited |
| **Max requests per minute** | `250` | Set to `0` for unlimited |
| **AI request timeout** | `120 s` | Tunable `10–600 s` for slower reasoning models |

- **Per-service & per-model limits:** Override caps for a specific service or model under **Basics → Translation services**, and return to **Follow global settings** anytime.
- **Smart Tiered Routing:** Also lives under **Advanced & Privacy → Requests & retries**. It routes simple and complex webpage segments across fast/deep tiers or thinking budgets to balance speed, cost, and quality.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/config/appearance">Appearance & reading assistance →</a>
    <a href="/en/config/backup-sync">Backup & sync →</a>
    <a href="/en/config/github-gist-sync">GitHub Gist cloud sync →</a>
  </div>
</div>
