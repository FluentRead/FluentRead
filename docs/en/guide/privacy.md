# Privacy policy

Updated: December 5, 2026.

This policy explains how the FluentRead browser extension handles translation content, local records, service credentials, and optional cloud backup & sync (Google Drive, Microsoft OneDrive, Dropbox, GitHub Gist, Browser Native Sync, and WebDAV). FluentRead is maintained by its open-source contributors. The website and policy require no sign-in, and translation does not require connecting any third-party cloud account.

FluentRead does not run its own translation server or configuration sync server. The features you enable and providers you choose determine what leaves the browser.

<GuideVisual kind="privacy" en />

## Optional translation privacy

[Translation privacy](/en/config/privacy-protection) can locally mask detected sensitive values before text translation and restore them afterwards, or block matching requests. Custom phrases use local credential storage, and protected requests skip persistent translation caching. Detection is limited and does not replace the separate data-handling rules for features such as the reading assistant or cloud OCR.

<DocDiagram kind="privacy-shield" en />

## What gets sent?

| Feature | Content and destination |
| --- | --- |
| Page, hover, selection, and input translation | Text and language details to the selected provider |
| Free translation | Text to enabled candidates selected by success rate, response time, and recent errors; failure may send the same text to another candidate |
| Extra AI context | Page title, description, article excerpts, chapter definitions, and completed translations to the AI provider; off by default, with references kept only in current-session memory |
| Reading card and explanations | Submitted expressions, permitted source context, necessary conversation, and enabled memories used for the response, to the selected AI provider |
| Glossaries | Only matched terms and preferred translations attached to supported AI requests, not the full glossary |
| Images and local OCR area capture | Images recognized locally; recognized text to the translation provider |
| Area capture with model recognition | When enabled and supported, the cropped selection goes to the area provider for recognition, followed by text translation; the full screen is not uploaded |
| Documents | Files parsed in the browser; text to translate sent to the chosen provider |
| Hypothesis collaboration | After you enable Hypothesis in the FluentRead PDF reader, the official service receives the PDF fingerprint, document title, selected text and annotations. An eligible public PDF URL can identify a PDF without a fingerprint. The official sidebar handles login and account data. PDF files are not uploaded. Local paths, recognized local hosts and PDF URLs with query parameters are withheld |
| Video subtitles | Caption text to the subtitle translation provider; X local AI audio recognition runs on the device |
| Dictionary and read-aloud | Requested words or text to the corresponding dictionary or voice provider |
| Google Drive backup | Deliberate operations read or write your hidden application data within the confirmed scope, as explained below |
| Microsoft OneDrive backup | Deliberate operations read or write your visible `Apps/FluentRead` app folder within the confirmed scope, as explained below |
| Dropbox backup | Deliberate operations read or write your Scoped App Folder within the confirmed scope, as explained below |
| GitHub Gist sync | Deliberate sync or opt-in scheduled auto-sync reads or writes a dedicated Secret Gist (`public: false`) using your minimal PAT, as explained below |
| Browser Native Sync | Deliberate sync or opt-in scheduled auto-sync reads or writes compressed encrypted chunks in `browser.storage.sync`, as explained below |
| WebDAV backup | Deliberate sync or opt-in scheduled auto-sync sends connection credentials and backup requests to your chosen server, without a developer server, as explained below |

Input translation is off by default and processes only deliberately submitted ordinary input, not password fields. Sites configured for automatic translation can start requests automatically. Choosing local translation does not make dictionaries, read-aloud, or resource downloads offline.

OCR language packs and local models need an initial download. Looking up words missing from the included English dictionary may download and cache a fixed full dictionary of about 3.9 MB from JSDMirror, GitHub Raw, or jsDelivr. That static request does not include the queried word. An online dictionary may still receive it.

The first translated PDF export downloads a fixed font of about 5 MB from JSDMirror, an onmicrosoft mirror, jsDelivr, or GitHub Raw, verifies it, and caches it. Failed sources fall back to another source. This retrieves only font data, without sending documents, translations, API keys, or other service credentials.

## What stays in the browser?

| Local data | Storage and removal |
| --- | --- |
| Settings, website rules, glossaries, collections, and review records | This browser’s extension storage; manage them in their respective pages |
| Free-provider health, errors, and performance | Local records for routing, cooldowns, and recovery |
| API keys and service credentials | Local by default for the chosen service; people with access to the browser profile or backups may still read them |
| Reading-card conversations | Regular-window history retained for 30 days and available to view or delete; private windows neither read nor save it and do not provide persistent learning collections |
| Translation cache | Defaults to at most 5 MiB or 2,000 entries, for up to 24 hours; adjustable and clearable |
| English dictionary and PDF font | Verified files in browser CacheStorage for reuse, including offline use; excluded from configuration cloud backup. Clearing browser data or uninstalling may remove them and require a new download |
| X recognition transcripts | Text and timing for at most 32 videos and seven days, without recognition audio; clear in video settings |
| Recent documents | Local IndexedDB stores original files, parsed content, translations, edits, progress, and the translation-settings fingerprint; at most 20 documents and 80 MiB of original files, evicting the least recently updated when full, without time-based expiry |

Delete individual or all recent documents on the document home page. They are excluded from configuration cloud backups. Download files you need to keep. Uninstalling or clearing browser data may remove local records. Clearing translation cache keeps learning collections.

## Cloud backup scope, key encryption & protection boundaries

All 6 cloud sync options (Google Drive, OneDrive, Dropbox, GitHub Gist, Browser Native Sync, and WebDAV) keep separate remote files, account records, merge baselines, and optional personal key settings. FluentRead never automatically copies backups from one provider to another.

- **Basic settings (always on):** Language, appearance, shortcuts, website rules, and general UI preferences. Excludes the entire sensitive connection configuration (API keys, configured service OAuth tokens, authentication headers, service URLs, provider/model selections, custom request bodies, URL auth parameters, private prompts, and unknown fields). Restoring or merging basic settings preserves local keys, services, URLs, and custom connections.
- **Sensitive settings (off by default, opt-in consent):** Included only after you enable **Sensitive settings**, review the risk, and confirm consent. Consent stays saved per browser until disabled; other devices require separate confirmation. **For Browser Native Sync (`browser.storage.sync`), a Personal encryption key is also strictly required—uploads of sensitive settings are blocked otherwise.**
- **Learning assets (off by default, opt-in per category):** Optional toggles for **Wordbook** (entries, review schedules, mastery, notes, and a separate opt-in toggle for source webpage contexts), **Personal corrections**, and **Reading materials metadata** (excluding large local files). Cloud backups still **exclude** reading chats, usage statistics, and recent documents, and never scan webpages for backup content.
- **Credential isolation:** Short-lived sync OAuth tokens, GitHub PATs, WebDAV URLs/usernames/app passwords/auth headers, and your Personal encryption key are **never** included in cloud backups, config exports, or logs.
- **Key encryption (Default key / Personal key) & truthful threat boundaries:** Every upload is encrypted locally before leaving the browser using **`AES-256-GCM`** with keys derived via **`PBKDF2-SHA256` (600,000 iterations + random 16-byte salt + random 12-byte IV)** and authenticated additional data (AAD) for tamper protection:
  - **Default key (no password to remember, v1 envelope):** Encrypts locally with the built-in public application key so no extra password is needed across devices, but **anyone obtaining the file can decrypt it using the default method**. It is not zero-knowledge (E2EE) protection; security relies on your cloud account, folder permissions, and device security.
  - **Personal key (zero-knowledge E2EE, v3 envelope):** Uses your own encryption key of **at least 6 characters** (6–1024 characters), combined with FluentRead’s app-scoped identifier before `PBKDF2-SHA256` (600,000 iterations) derivation into `AES-256-GCM` (v3 envelope binding `keyMode: "custom"` and `app-bound` into AAD). Only ciphertext is uploaded; neither cloud providers, FluentRead maintainers, nor anyone obtaining a file copy can read the plaintext without your personal key. Longer mixed keys resist offline brute-force attacks better, and **your key is never uploaded—forgotten keys cannot be recovered**. Personal keys are never written to `browser.storage.sync`, exports, logs, or cloud files. If you choose “Keep on this device” to support scheduled auto-sync, the key is stored in the extension’s encrypted background IndexedDB (the same local boundary as `local:credentials`; an attacker with full access to your local browser profile could still reach it—use per-sync or session-only retention for maximum isolation).
- **Compatibility & scrubbing older files:** Turning off Sensitive settings or restoring Basic settings does not scrub keys from an older cloud file; perform a confirmed Basic save/merge to rewrite the current file and manage provider version history separately. Existing v1 (Default key) and legacy v2 (Personal key) backups are decrypted seamlessly on read and upgraded automatically to the app-bound v3 envelope on your next confirmed save or merge.
- **Optional scheduled auto-sync:** Available only on non-interactive providers (**GitHub Gist**, **Browser Native Sync**, and **WebDAV**; off by default). Runs safe three-way merges only and pauses cleanly on conflicts, missing baselines, or locked personal encryption keys.

## Google Drive configuration sync {#google-drive-configuration-sync}

Supported on desktop Google Chrome (native authorization) and compatible desktop Chromium browsers (such as Dia, Brave, Vivaldi, Arc, Opera, and Edge, using standard web OAuth and sharing the same `appDataFolder` backup). It backs up and restores settings across your own devices on demand without requiring a persistent connection.

### When is data accessed, and what is accessed?

Starting Google Drive sync requests authorization and reads the backup for a preview. Uploading or applying settings requires confirmation of the direction and changes. Opening settings does not access Drive. Google authorization and sensitive-settings consent are separate steps.

| Data | Purpose |
| --- | --- |
| Configuration and optional learning assets within the chosen scope | Upload, compare, restore, or merge within the confirmed scope |
| Drive account identifier and email when Google returns it | Prevent mixing accounts, identify the current account, and retain the last successful sync locally; no separate email permission is requested, and sync works without an email response |
| File ID, name, version, modification time, and version-check details | Locate the backup and detect changes before overwriting newer settings |
| Temporary Google access token from browser identity or web OAuth | Authenticate the current Google API requests; no refresh token is requested; never uploaded as configuration or supplied to translation services |

Only `drive.appdata` is requested for FluentRead’s hidden application data, without access to regular Drive files, Gmail, or contacts. See [Google’s documentation](https://developers.google.com/workspace/drive/api/guides/appdata).

### Storage and protection

`fluentread-config.encrypted.json` is sent over HTTPS directly to your Drive hidden application data. It does not appear as a regular My Drive file or pass through a developer configuration server. Encryption modes and zero-knowledge passphrase details are described above.

| Location | Retention |
| --- | --- |
| Your Google Drive | Current configuration file until deletion; successful uploads update it |
| Local extension storage | Account identifier, email when returned, successful sync time, and encrypted comparison copy until successful cloud deletion, relevant browser-data clearing, or uninstalling. Changing accounts rebuilds the comparison baseline; cancellation and failure keep the last successful record |
| Temporary operation state | Account and file details, preview, derived key, and encrypted snapshot; previews last ten minutes. Completion, failure, cancellation, or leaving settings clears pending state, derived keys, and identity cache |

Clearing the identity cache neither revokes Google account permission nor deletes the backup.

### Stop access and delete data

Stop initiating sync to stop new operations. To revoke permission, remove FluentRead from [Google third-party connections](https://myaccount.google.com/connections). Future sync needs authorization again.

**Change Google account** cancels the current preview, clears identity cache, and requests authorization again. **Cancel** ends only the current operation. Neither signs you out of Google in the browser, deletes a backup, or removes the last successful record.

Use **Cloud backup → Google Drive → Delete cloud backup**, check the actual account, and confirm. You can also delete hidden app data in Drive under **Settings → Manage apps → FluentRead → Options**. The extension deletes only the confirmed file version with a condition; account or file changes require another check, and cancellation keeps it. Deletion does not need decryption. Success clears local sync records and the comparison copy, keeping local settings and API keys.

Revoking access, uninstalling, or clearing local records does not remove the Drive backup. Manage copies on other devices separately. Later sync may upload a new backup.

### Use of Google data

Account identifiers and backups are used only for account checks, configuration comparison, sync, and restoration. The sync operation does not send account identifiers or complete backups to third parties other than Google. FluentRead does not sell this data or use it for advertising, profiling, or unrelated content generation. Google Workspace API data is not used to develop, improve, or train non-personalized AI or machine-learning models. Developers do not inspect backups through the sync service. Reports are voluntary; remove credentials and private content first. Restored credentials authenticate your chosen providers, whose request scope is described in the first section.

Use of information received from Google APIs follows the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including applicable Limited Use requirements. Google APIs support backup and restoration, not non-consensual intimate imagery. Google’s processing also follows [Google’s Privacy Policy](https://policies.google.com/privacy).

## Microsoft OneDrive configuration sync {#onedrive-configuration-sync}

Available in Chrome, Edge, and Firefox builds configured with a public `WXT_ONEDRIVE_CLIENT_ID`. Contacts Microsoft only when you deliberately start a sync or deletion—never polls in the background.

- **Authorization & tokens:** Uses Microsoft Entra ID public-client Authorization Code + S256 PKCE with **no client secret, no `offline_access`, and no refresh token**. Requests only the minimal delegated scopes `Files.ReadWrite.AppFolder` and `User.Read` (never accesses your regular OneDrive files, mail, or contacts). Short-lived access tokens are held only in background `browser.storage.session` for the active transaction and cleared immediately on commit, cancel, error, or leaving settings.
- **Storage & transport:** Saves `fluentread-config.encrypted.json` visibly inside your OneDrive `Apps/FluentRead` folder directly over HTTPS (signed transfer URLs are restricted to official Microsoft domains—`1drv.com`, `sharepoint.com`, `onedrive.com`, `storage.live.com`, `microsoftpersonalcontent.com`—and never receive the Graph Bearer token). Never passes through a developer server. Do not share the app folder; setting a Personal encryption key is recommended.
- **Version locks, stopping & deletion:** Writes and deletes (`DELETE /me/drive/items/{id}`) enforce strong-ETag (`If-Match`) checks and abort if the remote file changed. Delete the remote file anytime via **Delete cloud backup** (preserving local settings and API keys) or revoke consent in [Microsoft Account App Permissions](https://account.live.com/consent/Manage). Microsoft’s processing follows the [Microsoft Privacy Statement](https://privacy.microsoft.com/privacystatement).

## Dropbox configuration sync {#dropbox-configuration-sync}

Available in Chrome, Edge, and Firefox builds (uses the built-in official public App key by default; wide public availability depends on Dropbox Production Approval). Contacts Dropbox only when you deliberately start a sync or deletion—never polls in the background.

- **Authorization & tokens:** Uses Scoped App Folder public-client Authorization Code + S256 PKCE with `token_access_type=online` (**no App secret and no refresh token**). Requests only four minimal scopes (`account_info.read`, `files.metadata.read`, `files.content.read`, `files.content.write`), strictly confined to FluentRead’s App Folder. Short-lived tokens live only in `browser.storage.session` and are wiped when the transaction ends.
- **Storage & version locks:** Saves `fluentread-config.encrypted.json` visibly inside `Apps/<app>` (API path `/fluentread-config.encrypted.json`) directly over HTTPS without a developer server. Updates require a matching `rev`; deletions call `files/delete_v2` with `parent_rev` and abort on conflicts.
- **Stopping & deletion:** Use **Delete cloud backup** to delete only the remote backup file and local sync metadata (keeping local settings and API keys), or revoke access in [Dropbox Connected Apps](https://www.dropbox.com/account/connected_apps). Dropbox’s processing follows the [Dropbox Privacy Policy](https://www.dropbox.com/privacy).

## GitHub Gist cloud sync {#github-gist-cloud-sync}

Available across Chrome, Edge, Firefox, Safari, and other desktop browsers. Contacts `https://api.github.com` only when testing/saving a connection, running manual sync, or running opt-in scheduled auto-sync—never passes through a developer server.

- **Token & minimal scope:** Uses a Personal Access Token you supply (a classic `ghp_` token with **only the `gist` scope** is recommended). The PAT is stored solely in encrypted background storage (`local:githubGistConnection`), sent only to `https://api.github.com` (never to `gist.githubusercontent.com`), and never exported in backups, logged, or echoed in plaintext to the settings page. FluentRead inspects `X-OAuth-Scopes` on classic tokens and warns if overly broad scopes (such as `repo`, `admin:org`, `delete_repo`, or `workflow`) are present.
- **Strict Secret Gist enforcement:** Creation always sends `public: false` with file `fluentread-config.encrypted.json`, and every read, write, and delete re-verifies `public === false`—**strictly refusing any Public Gist**. Note that GitHub Secret Gists are unlisted rather than access-controlled (anyone with the exact URL can view them), so setting a **Personal key** (v3 zero-knowledge encryption) is strongly recommended.
- **Stopping, clearing & deletion:** **Delete cloud backup** re-checks `public === false` and the Gist revision; it deletes the dedicated Secret Gist if it contains only the backup file, or removes only `fluentread-config.encrypted.json` via `PATCH` if other files exist, while keeping local settings and API keys. **Clear token & connection** deletes the locally stored PAT, sync metadata, and saved Gist personal key and disables auto-sync without deleting the remote Gist; revoke the token in [GitHub Token Settings](https://github.com/settings/tokens). GitHub’s processing follows [GitHub’s Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement). See the [GitHub Gist cloud sync guide](/en/config/github-gist-sync).

## Browser Native Sync (`browser.storage.sync`) {#browser-native-sync}

Requires no third-party credentials. Reads or writes your browser’s built-in `browser.storage.sync` storage only during manual sync or opt-in scheduled auto-sync, without passing through a developer server.

- **Strict key encryption gate for sensitive credentials:** Uploading **Sensitive settings** (API keys and private prompts) to `browser.storage.sync` is **blocked at both preview and commit unless a Personal key (zero-knowledge v3) is enabled**—preventing browser vendor sync servers from ever receiving credentials encrypted under Default key.
- **Compression, chunking & quota:** Encrypted envelopes are gzip-compressed and split into Base64URL chunks (`fluentreadSync:m` and `fluentreadSync:c:0..n`, `<= 7,400 B` per item, `<= 92,000 B` total) with SHA-256 verification and optimistic revision locking.
- **Stopping & deletion:** Disable scheduled auto-sync to stop background writes. **Delete cloud backup** verifies the revision and deletes the manifest plus all chunks while keeping local settings and API keys. Browser-level sync storage follows your browser vendor’s privacy policy (e.g., Google, Microsoft, or Mozilla).

## WebDAV cloud configuration backup {#webdav-cloud-configuration-backup}

Only testing or saving a connection, starting a manual backup operation, or running opt-in scheduled auto-sync contacts your chosen server. Opening settings reads a local summary, and records remain separate from the other five cloud sync options.

- **Requests and destination:** The username and app password authenticate through Basic headers to your drive, NAS, or server. Connection testing and saving check directories read-only. Starting sync reads the fixed file; directory creation and writing follow confirmation of save/merge (or safe automated three-way merge). Requests do not pass through a developer server or Google, include browser cookies, or forward passwords through redirects. Server logs and retention follow your provider’s policy. Operators and people with file access can read the backup.
- **Scope and consent:** The basic, sensitive, and learning scopes, saved consent, E2EE v1/v2/v3 compatibility, and older-file rules above apply. Connection credentials are always excluded from backups and exports and are not returned to the form.
- **Storage and retention:** `FluentRead/fluentread-config.encrypted.json` under the chosen directory (or directly inside the directory when the subfolder is left blank) remains until deleted. Connection details and passwords stay in the device background’s private encrypted store. Successful account, time, and encrypted comparison copy remain until successful cloud deletion, clearing the connection or related browser data, or uninstalling. Previews last ten minutes, and pending snapshots are cleared on completion, failure, cancellation, leaving, or expiry.
- **Protection:** Key encryption (Default key / Personal key) details are described above. HTTPS protects transport; HTTP leaves the username, password, and file unprotected in transit and requires explicit acknowledgement. Without a personal encryption key, account security, directory permissions, and device security provide the main access protection.
- **Stopping and deletion:** Stop manual operations and disable scheduled auto-sync to stop new requests. **Delete cloud backup** displays the account and server, then deletes only the fixed file after confirmation. Local sync records and comparison data are cleared; local settings, API keys, connection details, and other files remain. Without a strong ETag, contents are checked again and deletion uses an available version or existence condition. Avoid simultaneous device operations. A changed version or HTTP 412 stops deletion without weaker retries. If verification is unavailable, delete through the provider. **Clear connection settings** removes only local connection details, app password, and sync records, leaving server files.

Uninstalling or revoking an app password does not delete cloud files. Manage trash, retained versions, and copies on other devices separately. Later sync can recreate a backup. Cloud backup data across all providers is used only for requested backup, restoration, and comparison—never for sale, advertising, profiling, or model training. Restored credentials continue to authenticate selected services. See the [WebDAV guide](/en/guide/webdav).

## Control and remove other data

Disable automatic translation, extra AI context, learning memories, or collection controls you do not need. Restricting reading-card context to the current selection reduces submitted context. Manage collections, reading history, and memories in their respective pages; clearing translation cache keeps them.

Local full backups are unencrypted and can contain keys, source text, and source information. Check scope before export and contents before sharing. Third-party translation services apply their own retention and use policies to submitted requests.

## Website and external links

GitHub Pages hosts the website without registration. Chinese and English have separate URLs and switch only when you choose; the homepage does not redirect languages automatically. Preferences such as appearance stay in the browser and can be removed by clearing this site’s data. The website does not read extension backups or credentials.

Hosting access requests follow [GitHub’s Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement). Extension stores, Google, Microsoft, Dropbox, and translation-provider websites apply their own policies.

## Policy updates and contact

The policy changes with features and data handling; its date appears above. Changes to Google data purposes or access scope will be disclosed and consent requested before the new access or use.

For privacy questions or deletion help, contact maintainers through [GitHub Issues](https://github.com/FluentRead/FluentRead/issues) or [email](mailto:a1914493943@gmail.com). Remove credentials, account information, and private text from public reports.
