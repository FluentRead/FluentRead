# Translate email in Thunderbird

FluentRead ships a dedicated Thunderbird MailExtension (for Thunderbird 140 ESR and later) that translates both HTML and plain-text email bodies you are reading. It uses its own add-on ID and stores settings separately from the Firefox extension.

<GuideVisual kind="email" en />

## Download and install

### Option 1: Install the prebuilt XPI (recommended)

1. Download `fluent-read-<version>-thunderbird.xpi` from the GitHub Releases page.
2. In Thunderbird 140 ESR or later, open **Add-ons and Themes**, open the gear menu, choose **Install Add-on From File**, and select the downloaded XPI.
3. Click the FluentRead button on the main toolbar to configure your translation service, languages, and display mode.

### Option 2: Build and verify from source

1. Run `pnpm build:thunderbird` in the FluentRead source directory to build `.output/fluent-read-<version>-thunderbird.xpi`.
2. Run `pnpm verify:thunderbird` to verify the manifest, required runtime assets, and byte-for-byte XPI parity.
3. Install the generated XPI in Thunderbird 140+ via **Install Add-on From File**.

## Reading and translating email

- **One-click translate and restore**: Open any message and click **FluentRead** (Translate / Restore current message) on the message display toolbar to toggle between original and translated views. The button badge reflects live progress (`…`), completion (`✓`), and errors (`!`).
- **Works on already-open messages**: On startup, FluentRead automatically injects into already-open mail tabs with a displayed message; if a message still lacks a content receiver, clicking the message toolbar button injects on demand without requiring you to reopen the email.
- **Plain-text and HTML email**: Supports both HTML emails and Thunderbird plain-text / flowed (`text/plain`) message bodies while automatically skipping email signatures (`.moz-signature` / `.moz-txt-sig`) and reply attribution prefixes (`.moz-cite-prefix`).
- **3-pane message switching**: Switching messages in a 3-pane mail tab automatically resets the translation state and toolbar badge. When global auto-translation is enabled, newly displayed messages translate automatically.

Translation sends the message body text to your selected provider, so choose a provider appropriate for private mail (such as a local or self-hosted endpoint). The add-on only runs on displayed message bodies, not compose windows. Image OCR, area translation, translation sidepanel, document translation, and local speech playback are currently unavailable in Thunderbird.

## Related guides

- [Choose a translation service](/en/config/translation-engines)
- [Data and privacy](/en/guide/privacy)
