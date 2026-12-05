# Translate email in Thunderbird

A dedicated MailExtension for **Thunderbird 140 ESR+** that translates HTML and plain-text email bodies inline while skipping signatures and reply headers.

## Install

### Prebuilt XPI

1. Download `fluent-read-<version>-thunderbird.xpi` from the [latest GitHub Releases](https://github.com/FluentRead/FluentRead/releases/latest).
2. In Thunderbird 140+, open **Add-ons and Themes → gear menu → Install Add-on From File** and select the XPI.
3. Click the **FluentRead** button on the main toolbar to choose your service, languages, and display mode.

### Build from source

Run these commands in the repository root to build `.output/fluent-read-<version>-thunderbird.xpi` and verify manifest, assets, and byte-for-byte parity, then install from file:

```sh
pnpm build:thunderbird
pnpm verify:thunderbird
```

## Reading email

- **One-click translate & restore:** Open any message and click **FluentRead** on the message toolbar to translate or restore. The badge shows live status: translating (`…`), done (`✓`), and error (`!`).
- **Works on open tabs:** Injects into open mail tabs at startup, or injects on demand when you click the toolbar button—no need to reopen messages.
- **HTML & plain-text:** Translates both HTML and `text/plain` messages while skipping signatures (`.moz-signature`, `.moz-txt-sig`) and reply lines (`.moz-cite-prefix`).
- **3-pane switching & auto-translate:** Switching messages resets translation state and badge automatically. When global auto-translate is on, newly opened messages translate right away.

## Scope & privacy

- **Scope:** Applies only to displayed message bodies, never compose windows. Image OCR, area translation, sidepanel, document reader, and local read-aloud are not included in Thunderbird.
- **Confidential mail:** Translation sends email text to your chosen service. Pick a local or self-hosted endpoint for sensitive correspondence.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/guide/privacy">Privacy policy →</a>
    <a href="/en/guide/offline-install">Offline installation →</a>
  </div>
</div>
