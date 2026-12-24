# Mobile & Safari

Choose the right setup for bilingual reading on iPhone, iPad, Android, or macOS Safari. Desktop ZIP packages cannot be installed on iPhone.

## Installation options

| Environment | How to install | Capability scope |
| --- | --- | --- |
| **Android Edge** | Search **FluentRead** in Edge's extension store | Full extension capabilities (subject to browser version & policies) |
| **Android Firefox** | Add-on manager or [Mozilla Add-ons](https://addons.mozilla.org/en-US/firefox/addon/%E6%B5%81%E7%95%85%E9%98%85%E8%AF%BB/) ([Mozilla help](https://support.mozilla.org/en-US/kb/find-and-install-add-ons-firefox-android)) | Core webpage and selection features |
| **Android Via** | [Install standalone userscript](/en/guide/userscript#via-setup-and-troubleshooting) | Core bilingual webpage and selection translation |
| **Safari Userscripts** | [Install userscript](/en/guide/userscript#safari-userscripts-setup-and-troubleshooting) (iOS / iPadOS / macOS) | Core webpage & selection (no captions, OCR, or area crop) |
| **Safari Native Extension** | Build from source with Xcode below | Developer preview for Safari / iOS 26+; no App Store build yet |

## Everyday mobile use

1. **Translate a page:** Open any regular HTTP(S) page and tap **Translate** in the extension menu or floating ball. Tap again to restore before changing language or provider.
2. **Selection translation:** Long-press to select text and adjust handles, keep the selection active even if the system copy bar appears, and tap the FluentRead icon.
3. **Switch providers quickly:** Search providers or models in the panel. Use **Back to page** under **Selection translation → More settings** to return to your article.
4. If rotating the screen or returning from background reloads the page, wait for loading to finish and translate again.

## Mobile video captions

Video captions require the extension edition. Turn on native captions in YouTube's web player first. If you turned caption translation off earlier, re-enable it under **Settings → Translation & Interaction → Video Subtitles**.

::: info iOS native fullscreen limitation
iOS native fullscreen players cover webpage overlays. The Safari native preview prepares a system subtitle track named **FluentRead** and switches to it automatically when entering system fullscreen (restoring the site's original track on exit). If you manually turn captions Off or switch to another track in the iOS caption menu, FluentRead respects your choice across re-entry. You can reselect **FluentRead** in the iOS caption menu at any time, or exit fullscreen to view styled bilingual overlays on the page.
:::

## Safari native preview

Targets **Safari / iOS 26+** and runs separately from Safari Userscripts—do not enable both on the same page:

- **Explicit permissions:** Grant webpage access and provider host permissions separately. Free translation only tries already-authorized hosts and never nags after a denial.
- **Scope:** Image OCR/translation (routed through Safari's same-origin extension page channel), area translation, in-extension read-aloud, and **WebDAV** (default on Safari) plus **GitHub Gist** cloud sync are supported. Built-in browser translation and OAuth-based cloud providers (Google Drive, OneDrive, Dropbox) are unavailable on Safari.
- **Container & metadata:** The native container app supports all 8 FluentRead locales with high-resolution brand icon syncing. Xcode packaging supports both `project.pbxproj` and modern macOS `project.xcproj`, automatically injecting versions, category, `PrivacyInfo.xcprivacy`, and macOS App Sandbox + `network.client` entitlements.
- **Build from source:** Requires macOS, full Xcode, and the Node.js / pnpm versions in `.nvmrc` and `package.json`:

```sh
pnpm safari:check
pnpm build:safari
pnpm safari:verify
pnpm safari:package --bundle-id org.example.FluentRead --build-number 1 --build-unsigned
pnpm safari:verify-project .output/safari-xcode --bundle-id org.example.FluentRead --build-number 1
pnpm verify:store-preflight -- --target safari --safari-project .output/safari-xcode --out-dir reports/release/preflight
pnpm safari:signing-preflight --team-id <YOUR_10_CHAR_TEAM_ID> --bundle-id org.example.FluentRead --emit-export-options .output/safari-export-options
```

Replace the sample bundle ID with your own, open `.output/safari-xcode` in Xcode (pass `--project-location` on repeat builds), configure Apple Developer signing, build to your device or simulator, and enable **FluentRead** in system Safari Extensions settings.

> Verification status: Automated checks cover Safari simulator settings, permissions, webpage translate/restore, and Android emulator core flows. Full physical-device touch, fullscreen video, and background-resume sign-off remains ongoing before App Store / Android store listings.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/userscript">Userscript guide →</a>
    <a href="/en/guide/offline-install">Offline installation →</a>
    <a href="/en/config/backup-sync">Backup & sync →</a>
  </div>
</div>
