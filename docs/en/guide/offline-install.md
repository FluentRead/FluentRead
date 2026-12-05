---
title: Offline download & installation
description: Install and safely update FluentRead manually via official ZIP packages when the extension store is unavailable.
---

# Offline download & installation

When extension stores are unavailable, download an official ZIP package and load it manually at `chrome://extensions` or `edge://extensions`.

<LiveDemo kind="pin-toolbar" en />

> Note: "Offline install" installs without a store. For offline translation itself, configure [on-device local models](/en/config/translation-engines#local-model-translation) or [built-in browser translation](/en/guide/chrome-translator).

## Download package

Open the [latest GitHub Releases page](https://github.com/FluentRead/FluentRead/releases/latest), expand **Assets**, and pick the package for your platform:

| Platform | File | Notes |
| --- | --- | --- |
| **Chrome** | `*-chrome.zip` | Desktop Chrome and Chromium-based browsers |
| **Edge** | `*-edge.zip` | Desktop Edge (older releases can use the Chrome ZIP) |
| **Thunderbird** | `*-thunderbird.xpi` | See [Thunderbird email translation](/en/guide/thunderbird) |
| **Zotero** | `*-zotero.xpi` | See [Zotero literature translation](/en/guide/zotero) |

- Do not download `-sources.zip` or GitHub's **Source code** archives—those cannot be loaded directly. Download `SHA256SUMS.txt` from the same release if you want to verify checksums.
- You can also use the third-party mirror [CRXSOso](https://www.crxsoso.com/webstore/detail/djnlaiohfaaifbibleebjggkghlmcpcj); verify the version number before downloading.

## Load unpacked

1. Extract the ZIP into a **permanent folder** you will not accidentally delete.
2. Enter `chrome://extensions` (or `edge://extensions` in Edge) in your address bar and press <kbd>Enter</kbd>. Webpages cannot open internal browser URLs directly.
3. Turn on **Developer mode** at the top right.
4. Click **Load unpacked** and select the folder that directly contains `manifest.json`.
5. Pin FluentRead to your toolbar and refresh any already-open webpages.

## Update safely {#update-an-offline-installation}

Unpacked builds do not auto-update from stores. Follow these three steps to upgrade without losing settings or vocabulary:

1. Export a [local full backup](/en/config/backup-sync#local-full-backup) under **Settings → System and data → Backup and restore** and back up your install folder.
2. Download the new ZIP and **replace the contents of your original install folder** so browser data stays linked and no duplicate extension appears.
3. Return to `chrome://extensions` (or `edge://extensions`), click **Reload** on the FluentRead card, and refresh open tabs.

> If two copies ever appear, disable the new copy first and verify your data is exported from the original before removing either (different extension IDs do not migrate data automatically). Store installs update automatically.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/getting-started">Quick start →</a>
    <a href="/en/config/translation-engines#local-model-translation">On-device local models →</a>
    <a href="/en/config/backup-sync">Backup & sync →</a>
  </div>
</div>
