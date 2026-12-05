# Quick start

Install FluentRead and start reading foreign webpages side by side in 3 minutes. Use the **toolbar popup** for the current tab, and **Settings** for global providers and rules.

## Install extension {#install}

Choose your browser to install from the official store:

<BrowserInstall en />

- **Store unreachable?** Follow [Offline install](/en/guide/offline-install) to load the official ZIP package.
- **Mobile or other apps?** See [Mobile & Safari](/en/guide/mobile-safari), [Userscript](/en/guide/userscript), [Thunderbird](/en/guide/thunderbird), or [Zotero](/en/guide/zotero).

::: tip Refresh existing tabs
Reload pages opened before installing so the extension can attach. Browser internal pages (`chrome://`) and extension stores cannot be translated.
:::

## Pin the icon

Click the puzzle-shaped **Extensions** icon beside your address bar, find **FluentRead**, and pin it to the toolbar:

<LiveDemo kind="pin-toolbar" en />

## Translate first page

1. Open any foreign webpage and click **FluentRead** in your toolbar. The top bar also opens **Sidebar translation**, **Sponsor**, and **Settings**.
2. Confirm your **target language**. Keep source language on **Auto-detect**—the default **Free translation combo** includes 22 free providers out of the box.
3. Click **Translate**, or press <kbd>Alt</kbd> + <kbd>T</kbd> (<kbd>Option</kbd> + <kbd>T</kbd> on Mac). Press again anytime to restore the original text.

<LiveDemo kind="popup-live" en />

The popup also puts everyday controls within reach:

- **Section & site pills**: Click **Section** to translate one block only, or toggle **Always translate this website** / **Disable extension on this website**.
- **Display toggles**: Switch between **Bilingual** and **Translation only** from the card footer, or click **Aa** for a cleaner reading font.
- **Quick cards**: Toggle **Hover translation** (<kbd>Control</kbd>), **Selection translation** (off by default), **Image translation** (with <kbd>Shift</kbd> + <kbd>Z</kbd> area crop), and **Document translation**.

Translations appear below each paragraph as you scroll while preserving the original layout:

<LiveDemo kind="webpage-live" en />

::: info Interface vs. target language
**Interface language** controls menus and settings; **target language** sets the language webpages are translated into.
:::

<span id="translate-selected-text"></span>
<span id="translate-a-paragraph"></span>
<span id="troubleshooting"></span>

## Troubleshooting

- **Nothing happens on click**: Refresh a regular `http(s)://` webpage. Internal browser pages and web stores block extensions.
- **Provider busy or timed out**: Retry in a moment, or switch engines under [Providers & models](/en/config/translation-engines).
- **Changes did not apply**: Click **Restore** first, then click **Translate** again.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/webpage-translation">Page &amp; section translation →</a>
    <a href="/en/guide/deepseek-harness">Selection translation →</a>
    <a href="/en/config/">Settings overview →</a>
  </div>
</div>
