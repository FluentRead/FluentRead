# Troubleshooting & FAQ

Before troubleshooting, confirm the master switch under **Settings → Basics → General settings** is on and refresh your tab after installing or updating. Then check the symptom below.

## Webpage translation

| Symptom | Quick fix |
| --- | --- |
| **Clicking Translate does nothing** | Test on a normal `http(s)://` page (browser internal pages and stores are restricted); confirm target language differs from the page; run **Check connection** under **Basics → Translation services** |
| **Only the top section translated** | FluentRead translates progressively as you scroll; if content is still missed, review [Site rules & reading area](/en/config/site-adaptation) |
| **Selection works, full page fails** | Hover one paragraph with <kbd>Control</kbd>; if full-page calls hit rate limits, lower concurrency under [Request limits](/en/config/#request-limits) or check site rules |
| **Language or service change didn't apply** | Click **Restore** (<kbd>Alt</kbd> + <kbd>T</kbd> / Mac <kbd>Option</kbd> + <kbd>T</kbd>) first, then translate again |
| **Occasional mixed-language phrases** | Confirm target language, restore, and re-translate; whole-segment wrong-language replies retry automatically, while brand names stay original |
| **Webmail message bodies** | Supports QQ Mail classic and NetEase 163/126/yeah JS6 reading panes while leaving compose editors untouched |

## Selection & sites

- **Selection not firing on DeepSeek:** Confirm **Selection translation** is on, update FluentRead, refresh DeepSeek, and highlight regular response text.
- **No AI explanation on the selection card:** Selection cards show translation and dictionary by default so they do not spend AI tokens. Enable **AI deep explanation** in [Selection translation](/en/guide/deepseek-harness), or click **AI explanations** on the card to enable built-in basic explanations without an API key.

## Media & local models

- **Image translation stuck preparing:** First use downloads the ~30 MB local PaddleOCR model—confirm the prompt, or enable **Prefer Vision AI** in [Area crop translation](/en/guide/area-translation) on restricted networks.
- **No bilingual captions on video:** Confirm native captions are on in the player. For uncaptioned videos on X, Bilibili, or standard HTML players, click **Generate AI captions** in the player menu (see [Video & meeting captions](/en/guide/video-subtitles)).

### Local model memory {#do-local-models-reload-on-every-request-or-stay-in-memory-forever}

- **On disk:** Saved in the browser's extension cache (delete anytime in model management). When **Cross-browser shared folder** is enabled, files live in your chosen directory and remain even after uninstalling the extension.
- **In memory:** Loaded local translation, read-aloud, speech recognition, and OCR instances reuse active memory and **automatically unload after 1–3 minutes of idle time**. Running tasks are never interrupted, and cached disk files reload in seconds.

## Keys & connection

1. **HTTP 404 returning an HTML page:** Almost always a wrong endpoint URL path rather than a bad API key.
2. **Quota or permission errors:** Consumer chat subscriptions (such as ChatGPT Plus or Claude Pro) typically do not include API credits—check your developer billing console.
3. **Local Ollama cannot connect:** Confirm Ollama is running, the model is pulled, and extension origins are allowed (see [Translation services](/en/config/translation-engines)).

## Layout & backups

- **Duplicate translations or broken layout:** Restore the page, turn off built-in browser translation or other translation extensions, and try again.
- **Conflict with Font Rendering userscript:** Update FluentRead and refresh; if it persists, turn off that script's bold-fix option temporarily.
- **Importing older backups:** Supported directly under **System and data → Backup and restore → Backup & import**. Review the JSON preview before confirming (local full backups are unencrypted; keep them private). See [Backup & sync](/en/config/backup-sync).

## Report an issue

If the problem remains, open a [GitHub Issue](https://github.com/FluentRead/FluentRead/issues) with:

1. Your browser name and FluentRead version;
2. A public reproduction URL and exact steps;
3. Redacted error codes or screenshots without private text, cookies, or API keys.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/translation-stats">Translation statistics →</a>
    <a href="/en/config/site-adaptation">Site rules & reading area →</a>
    <a href="/en/config/">Settings overview →</a>
  </div>
</div>
