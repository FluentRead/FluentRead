# Userscript

Run FluentRead's core bilingual webpage and selection translation via Tampermonkey, Violentmonkey, Via, or Safari Userscripts.

Refresh any regular webpage after installation and tap the floating ball to start.

## Quick install

1. Install and enable a compatible userscript manager such as Tampermonkey, Violentmonkey, ScriptCat, or Safari Userscripts.
2. Open the stable direct-install link **[Install latest Userscript (`fluent-read.user.js`)](https://github.com/FluentRead/FluentRead/releases/latest/download/fluent-read.user.js)**, or pick a versioned `fluent-read-*-userscript.user.js` file from the [latest GitHub Releases](https://github.com/FluentRead/FluentRead/releases/latest). The script declares `@updateURL` (pointing to lightweight `fluent-read.meta.js`) and `@downloadURL` so your manager checks and applies updates automatically.
3. Keep only **one** FluentRead script enabled. Refresh any regular HTTP(S) page and click the floating ball to translate, open the Quick Panel, or open the full Settings Center.

::: tip Chromium user-script permission
Tampermonkey on Chromium browsers (including Android Edge) may require turning on "Allow User Scripts"—see [Tampermonkey FAQ Q209](https://www.tampermonkey.net/faq.php?q=Q209).
:::

## Via browser {#via-setup-and-troubleshooting}

1. Download the `.user.js` release asset from GitHub Releases or build the unified standalone script locally (`pnpm test:userscript`), which bundles all dependencies, the Quick Panel, and the full Settings Center into `.output/userscript/fluent-read.user.js`.
2. In Via, open **Settings → Scripts → + → Import script**, select `.output/userscript/fluent-read.user.js`, enable it, and disable any older copies.
3. Open a regular HTTP(S) webpage. If the floating ball does not appear, check the script switch, URL scheme, and installed version.

## Safari Userscripts {#safari-userscripts-setup-and-troubleshooting}

1. Install **Userscripts** from the App Store, enable it in system Safari Extensions settings, and grant website permissions.
2. Place the `.user.js` file from GitHub Releases or your local build into the Userscripts folder and refresh the file list from the extension popup.
3. Confirm **Enable Injection** is on, refresh your page, and open FluentRead settings from the floating ball (Safari Userscripts does not expose script menu commands).
4. Grant both webpage-access and translation-provider host permissions when prompted. See [Userscripts docs](https://github.com/quoid/userscripts/tree/release/4.x.x).

## Scope & storage

- **Included:** Bilingual webpage translation and restore, selection and hover translation, plus input translation, paragraph copy, and online read-aloud where supported, with free, cloud, AI, or custom providers.
- **Not included:** Image/manga OCR, area translation, built-in browser translation, video captions, document reader, writing assistant, statistics/AI usage, and extension context-menu/popup layout controls.
- **Storage & locales:** Settings stay in your script manager's private storage. Chinese and English UI ship inside the script; JA/KO/FR/RU/ES fetch once from jsDelivr or GitHub and cache locally with no page text or keys sent.

## Build from source

Install dependencies in the repository root and run the unified standalone build:

| Command | Output file | Notes |
| --- | --- | --- |
| `pnpm test:userscript` | `.output/userscript/fluent-read.user.js` & `.output/userscript/fluent-read.meta.js` | **Unified standalone build (all managers):** zero external `@require` dependencies, with Quick Panel, full Settings Center, and lightweight auto-update metadata |

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/mobile-safari">Mobile & Safari →</a>
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/guide/privacy">Privacy policy →</a>
  </div>
</div>
