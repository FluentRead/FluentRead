# Userscript

Run FluentRead's core bilingual webpage and selection translation via Tampermonkey, Violentmonkey, Via, or Safari Userscripts.

Refresh any regular webpage after installation and tap the floating ball to start.

## Quick install

1. Install and enable a compatible userscript manager such as Tampermonkey or Violentmonkey.
2. Open the [FluentRead Greasy Fork page](https://greasyfork.org/zh-CN/scripts/482986) and confirm installation.
3. Keep only **one** FluentRead script enabled. Refresh any regular HTTP(S) page and click the floating ball to translate or open settings.

::: tip Chromium user-script permission
Tampermonkey on Chromium browsers (including Android Edge) may require turning on "Allow User Scripts"—see [Tampermonkey FAQ Q209](https://www.tampermonkey.net/faq.php?q=Q209).
:::

## Via browser {#via-setup-and-troubleshooting}

1. Build the standalone script below (`pnpm test:userscript:standalone`) so all dependencies and the full Settings Center bundle offline.
2. In Via, open **Settings → Scripts → + → Import script**, select `.output/userscript-standalone/fluent-read.user.js`, enable it, and disable any older copies.
3. Open a regular HTTP(S) webpage. If the floating ball does not appear, check the script switch, URL scheme, and that you imported the standalone build.

## Safari Userscripts {#safari-userscripts-setup-and-troubleshooting}

1. Install **Userscripts** from the App Store, enable it in system Safari Extensions settings, and grant website permissions.
2. Install from Greasy Fork, or place a local `.user.js` in the Userscripts folder and refresh the file list from the extension popup.
3. Confirm **Enable Injection** is on, refresh your page, and open FluentRead settings from the floating ball (Safari Userscripts does not expose script menu commands).
4. Grant both webpage-access and translation-provider host permissions when prompted. See [Userscripts docs](https://github.com/quoid/userscripts/tree/release/4.x.x).

## Scope & storage

- **Included:** Bilingual webpage translation and restore, selection and hover translation, plus input translation, paragraph copy, and online read-aloud where supported, with free, cloud, AI, or custom providers.
- **Not included:** Image/manga OCR, area translation, built-in browser translation, video captions, document reader, writing assistant, statistics/AI usage, and extension context-menu/popup layout controls.
- **Storage & locales:** Settings stay in your script manager's private storage. Chinese and English UI ship inside the script; JA/KO/FR/RU/ES fetch once from jsDelivr or GitHub and cache locally with no page text or keys sent.

## Build from source

Install dependencies in the repository root and pick the build for your script manager:

| Command | Output file | Best for |
| --- | --- | --- |
| `pnpm test:userscript:standalone` | `.output/userscript-standalone/fluent-read.user.js` | **Standalone (required for Via):** bundles all dependencies and full Settings Center |
| `pnpm test:userscript` | `.output/userscript/fluent-read.user.js` | Compact build loading dependencies from jsDelivr with compact settings |
| `pnpm build:userscript:greasyfork` | `.output/userscript-greasyfork/fluent-read.user.js` | Greasy Fork release build loading declared external dependencies |

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/mobile-safari">Mobile & Safari →</a>
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/guide/privacy">Privacy policy →</a>
  </div>
</div>
