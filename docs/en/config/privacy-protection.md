# Translation privacy

Redact or block sensitive strings locally before text leaves your browser for cloud or AI services.

Enable it under **Settings → System and data → Advanced & Privacy → Translation privacy**. It is off by default and needs no extra model or proxy.

<LiveDemo kind="privacy-live" en />

## Protection modes

| Strategy | How it works | Safety fallback |
| --- | --- | --- |
| **Redact & restore locally** | Replaces matched values with randomized per-request mask tokens (`__FRP_...`), then restores them locally | Validates returned tokens strictly; if any token is missing or altered, stops display and **never retries plaintext** |
| **Block on match** | Stops the request immediately when text, context, or prompts match any rule | Zero bytes leave your device |

## Rules & local preview

- **6 built-in categories:** Covers email, phone numbers, ID documents, bank cards / IBAN, passwords & secrets, and optional IPv4 addresses (off by default). Checksum checks cut false positives on dates or version numbers.
- **Custom secret terms:** Click **Manage** to add up to 128 case-sensitive terms such as codenames or internal projects. Terms stay in local credential storage and never enter normal cloud backups.
- **Local preview & log:** Test rules at the bottom of the panel with zero network requests. Activity logs keep only irreversible `***` summaries, and private/incognito windows are never logged.

## Scope & limits

- **Covered:** Unified text translation across webpages, hover, selection, input boxes, documents, captions, and post-OCR image text.
- **Not covered:** Separate selection AI explanations, writing assistant, audio transcription, and cloud Vision AI flows. Raw image pixels are blocked on unified endpoints while active—use local OCR instead.
- **Cache bypassed:** Protected requests skip persistent translation cache automatically, and in-memory token maps clear right after each request finishes.
- **Strictly confidential files:** Pattern rules cannot catch every phrasing. Switch to [on-device offline models](/en/config/translation-engines#local-model-translation) or [built-in browser translation](/en/guide/chrome-translator) instead.

> Detection ideas draw from [OneAIFW](https://github.com/funstory-ai/aifw), [Microsoft Presidio](https://github.com/microsoft/presidio), and [Gitleaks](https://github.com/gitleaks/gitleaks), implemented independently inside FluentRead with zero external runtime dependencies.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/privacy">Privacy policy →</a>
    <a href="/en/config/translation-engines#local-model-translation">On-device local models →</a>
    <a href="/en/guide/chrome-translator">Built-in browser translation →</a>
  </div>
</div>
