# Mobile & Safari

Pick the right installation path for your phone, tablet, or Mac. Note that desktop extension ZIP files **cannot** be installed directly on iPhone.

<DocDiagram kind="platform-matrix" en />

## Choose your installation method

| Environment | How to install | Capability scope |
| --- | --- | --- |
| **Android Edge** | Search **FluentRead** in Edge’s extension store | Features & permissions depend on browser version and policies |
| **Android Firefox** | Add-on manager or [Mozilla Add-ons](https://addons.mozilla.org/en-US/firefox/addon/%E6%B5%81%E7%95%85%E9%98%85%E8%AF%BB/) | Core extension features managed by Firefox ([Mozilla help](https://support.mozilla.org/en-US/kb/find-and-install-add-ons-firefox-android)) |
| **Android Via** | [Install standalone userscript](/en/guide/userscript#via-setup-and-troubleshooting) | Core bilingual webpage & selection translation |
| **Safari Userscripts (iOS / iPadOS / macOS)** | [Install userscript](/en/guide/userscript#safari-userscripts-setup-and-troubleshooting) | Core webpage & selection translation (no extension captions, OCR, or area mode) |
| **Safari Native Extension (Preview)** | Build from source with Xcode below | Developer preview for Safari/iOS 26+; no App Store package yet |

## Everyday mobile usage

1. Open any regular HTTP(S) webpage and trigger **Translate** from the extension menu or floating ball (use the same control to restore; restore before switching language or provider).
2. **Selection translation:** Long-press to select text, adjust handles, then tap the FluentRead icon (keep the selection active even if the system copy bar appears).
3. **Switching providers:** Search providers or models inside the panel; use **Back to page** under **Selection translation → More settings** to return to your reading tab.
4. If rotating your screen or returning from background reloads the page, wait for reload and translate again.

## Mobile video captions

Video captions require the extension edition: enable native captions in YouTube’s web player first. If you turn captions off, re-enable them under **Settings → Video subtitle translation**.

::: info iOS native fullscreen limitation
iOS native fullscreen players hide webpage overlays. The Safari native preview prepares a system subtitle track named **FluentRead** that you can select manually in the iOS caption menu, or exit fullscreen to view styled web overlays.
:::

## Safari native developer preview

Targets **Safari / iOS 26+** and runs separately from Safari Userscripts—**do not enable both on the same webpage**.

- **Explicit permissions:** Grant webpage access and translation-service host permissions separately; free translation only tries already-authorized hosts and never nags consecutively after a denial.
- **Scope:** Image OCR/translation (routed through Safari's same-origin extension page channel), area screenshot translation, in-extension TTS, and WebDAV cloud backup (default on Safari) are supported. Built-in Chrome translation and Chrome-only Google Drive OAuth sync are unavailable.
- **Container & App Store metadata:** The native container app supports all 8 FluentRead locales (`en`, `zh-Hans`, `zh-Hant`, `ja`, `ko`, `es`, `fr`, `ru`) with high-resolution brand icon syncing. Xcode packaging supports both legacy `project.pbxproj` and modern macOS `project.xcproj`, automatically injecting `MARKETING_VERSION`, `CURRENT_PROJECT_VERSION`, `LSApplicationCategoryType` (default `public.app-category.productivity`), `ITSAppUsesNonExemptEncryption = false`, Apple ITMS-91053 `PrivacyInfo.xcprivacy`, and macOS App Sandbox + `com.apple.security.network.client` entitlements.

<details class="guide-details">
<summary>Build and prepare a Safari release package with Xcode</summary>

Requires macOS, full Xcode, and the Node.js / pnpm versions in `.nvmrc` and `package.json`:

```sh
pnpm safari:check
pnpm build:safari
pnpm safari:verify
pnpm safari:package --bundle-id org.example.FluentRead --build-number 1 --build-unsigned
pnpm safari:verify-project .output/safari-xcode --bundle-id org.example.FluentRead --build-number 1
pnpm verify:store-preflight -- --target safari --safari-project .output/safari-xcode --out-dir reports/release/preflight
pnpm safari:signing-preflight --team-id <YOUR_10_CHAR_TEAM_ID> --bundle-id org.example.FluentRead --emit-export-options .output/safari-export-options
```

Replace the example bundle ID and `TEAM_ID` with your own Apple Developer credentials (pass `--category` to customize macOS category or `--platform both|macos|ios` to narrow platforms). `--build-unsigned` performs local macOS unsigned `xcodebuild` verification (`signed: false, notarized: false`); `safari:signing-preflight` classifies local keychain certificates (`Apple Distribution` / `Developer ID Application`), emits `ExportOptions-{macos,ios}.plist`, and prints exact archive, export, and (`developer-id`) `ditto` + `notarytool` + `stapler` + `spctl` commands. Pass `--project-location` for subsequent builds; final signing, 1024×1024 AppIcon check, notarization, and App Store Connect submission remain maintainer-executed with an Apple Developer account. After installation, enable **FluentRead** under Safari Extensions settings.

</details>

## Verification status

Automated checks are split into three distinct layers that do not substitute for one another:

1. **Cross-platform unsigned CI verification:** Audits Safari WebExtension manifest/resource hashes, `PrivacyInfo.xcprivacy`, cross-platform Xcode project invariants (`pbxproj` and `xcproj`), Safari MV2 runtime readiness, and mobile viewport/touch regressions (`pnpm test:mobile:ui`).
2. **Local macOS unsigned build & signing preflight:** Runs `--build-unsigned` `xcodebuild` verification and checks local `TEAM_ID`, signing identities, and `notarytool` via `pnpm safari:signing-preflight`.
3. **Physical-device & store acceptance (maintainer-executed):** Real iOS/macOS device touch selection, native fullscreen captions, background resume, signing, and App Store review remain independent maintainer checks.

## Related guides

- [Userscript installation & troubleshooting](/en/guide/userscript)
- [Offline download & installation (Desktop)](/en/guide/offline-install)
