# Built-in browser translation

Translate webpages offline with zero API keys using the native Translator API in desktop Chrome 138+ and Edge 148+.

Configure it under **Settings → Basics → Translation services → Built-in browser translation**.

<LiveDemo kind="chrome-local-live" en />

## Quick setup

1. Open **Basics → Translation services → Built-in browser translation** to check the language pack status for your language pair. Older configs labeled "Chrome built-in AI translation" migrate automatically.
2. Click **Prepare language pack** to download and verify the model, or click **Check language pack** if it is already installed.
3. Once marked **Ready**, click **Set as default translation provider** and return to any webpage to translate offline. Repeat when switching to a new language pair.

## Offline on Firefox

Firefox provides on-device translation in its browser menu, but does not yet expose a translation API to extensions.

To keep translations offline inside FluentRead on Firefox, use [Built-in local models](/en/config/translation-engines#local-model-translation) or local Ollama instead.

## Diagnostics

Settings checks whether your browser exposes the Translator API right away. If a language pair is unavailable, check your browser version, network access during initial pack download, or enterprise policies—and switch back to another engine anytime.

- [Chrome Translator API](https://developer.chrome.com/docs/ai/translator-api) · [Debug Chrome built-in models](https://developer.chrome.com/docs/ai/debug-built-in-model)
- [Microsoft Edge Translator API](https://learn.microsoft.com/microsoft-edge/web-platform/translator-api)
- [Firefox local translation help](https://support.mozilla.org/kb/website-translation)

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/translation-engines#local-model-translation">On-device local models →</a>
    <a href="/en/config/privacy-protection">Translation privacy →</a>
    <a href="/en/guide/privacy">Privacy policy →</a>
  </div>
</div>
