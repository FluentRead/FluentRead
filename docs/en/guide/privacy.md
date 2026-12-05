# Privacy policy

Updated: December 5, 2026.

FluentRead does not operate its own translation server. This policy explains what stays in your browser and what is sent to chosen providers or optional cloud backups.

<LiveDemo kind="privacy-live" en />

## Translation privacy

Under **Settings → System and data → Advanced & Privacy →** [Translation privacy](/en/config/privacy-protection), you can locally redact detected sensitive values before translation and restore them afterwards, or block matching requests completely.

Custom secret phrases stay in local credential storage, and protected requests bypass persistent translation caching. Pattern detection has scope limits and does not replace the separate data-handling rules for features such as the reading assistant or cloud OCR.

## What gets sent

| Feature | Content and destination |
| --- | --- |
| Page, hover, selection, and input translation | Text and language details sent to your selected provider |
| Free translation combo | Text sent to enabled candidates chosen by success rate, latency, and recent errors; retries on failure may send the same text to another candidate |
| AI Context | Page title, description, article excerpts, section definitions, and completed translations sent to the AI provider; off by default, with references kept only in current-session memory |
| Reading card and explanations | Submitted expressions, permitted source context, necessary conversation, and enabled memories used for the reply, sent to your chosen AI provider |
| Glossaries | Only matched terms and preferred translations attached to supported AI requests—never your entire glossary |
| Images and local OCR area capture | Images recognized locally; recognized text sent to the translation provider |
| Area capture with model recognition | When enabled and supported, the cropped region goes to the area provider for recognition, then text translation; full screens are never uploaded |
| Documents | Files parsed in the browser; text segments sent to your chosen provider |
| Hypothesis collaboration | After enabling Hypothesis in the PDF reader, the official service receives the PDF fingerprint, document title, selected text, and annotations (or an eligible public PDF URL when no fingerprint exists). The official sidebar handles accounts; PDFs are not uploaded, and local paths, local hosts, and URLs with query parameters are withheld |
| Video subtitles | Caption text sent to the subtitle provider; X local AI audio recognition runs on your device |
| Dictionary and read-aloud | Queried words or spoken text sent to the corresponding dictionary or voice provider |
| Google Drive backup | Deliberate operations read or write your hidden application data within the confirmed scope, as detailed below |
| WebDAV backup | Connection credentials and backup requests go directly to your server without passing through a developer server, as detailed below |

Input translation is off by default and processes only deliberately triggered ordinary inputs, never password fields. Sites set to auto-translate may send requests automatically. Choosing a local translation model changes only translation requests—online dictionaries, read-aloud, and static asset downloads may still access the network.

OCR language packs and local models require an initial download. Looking up words absent from the bundled English dictionary may download and cache a fixed ~3.9 MB full dictionary from JSDMirror, GitHub Raw, or jsDelivr. That static request never contains your queried word, though an online dictionary may still receive it.

The first translated PDF export downloads a fixed ~5 MB font from JSDMirror, an onmicrosoft mirror, jsDelivr, or GitHub Raw, verifies it, and caches it (falling back across mirrors if needed). That request fetches font data only and sends no documents, translations, API keys, or credentials.

## What stays local

| Local data | Storage and removal |
| --- | --- |
| Settings, site rules, glossaries, collections, and review records | Stored in this browser's extension storage; manage each on its own page |
| Free-provider health, errors, and performance | Local records used for routing, cooldowns, and recovery |
| API keys and service credentials | Stored locally by default for chosen services; anyone with access to your browser profile or backups may still read them |
| Reading-card conversations | Regular windows retain history for 30 days (view or delete anytime); private windows neither read nor save history and do not store persistent collections |
| Translation cache | Defaults to at most 5 MiB or 2,000 entries for up to 24 hours; adjustable and clearable |
| English dictionary and PDF font | Verified files cached in browser CacheStorage for reuse, excluded from cloud backups; clearing browser data or uninstalling may require re-downloading |
| X recognition transcripts | Text and timing for up to 32 videos and 7 days, with no saved audio; clearable in video settings |
| Recent documents | Local split-store IndexedDB stores metadata/translations separately from original files and parsed snapshots; up to 20 documents and 300 MiB total pool (originals over 100 MiB skip payload caching while keeping lightweight metadata), evicting least-recently-updated items with no time expiry |

Delete individual or all recent documents from the document home page; they never enter cloud backups. Download files you want to keep. Uninstalling or clearing browser data may remove local records. Clearing translation cache preserves learning collections.

## Cloud backup scope

Google Drive and WebDAV default to **Basic settings**: language, appearance, shortcuts, website rules, and general preferences. This excludes all sensitive connection data: API keys, configured service OAuth tokens, auth headers, service URLs, service and model picks, custom request bodies, URL auth parameters, private prompts, and unknown fields. Restoring or merging basic settings preserves local keys, services, URLs, and custom connections.

Subsequent saves or merges include sensitive connections and private prompts only after you enable **Sensitive settings**, review the risk, and confirm consent. Restoration applies only what the file actually contains. The option starts off and stays saved in this browser until turned off (even after completion, failure, cancellation, reopening settings, or switching methods/accounts); other devices require separate consent.

Cloud backups exclude wordbooks, chat history, usage stats, and recent documents, and never scan webpages. Current Google sync tokens and WebDAV URLs, usernames, app passwords, and auth headers are always excluded. Optional backed-up OAuth tokens refer to credentials you configured for other services.

Compatibility mode encrypts uploads locally with a fixed public application passphrase so no extra password is required. **Anyone who obtains the file can decrypt it using that public passphrase.** It does not act as a private secret. A compromised account, shared directory, or leaked file can expose API keys and sensitive settings. Prefer basic backups, or switch to a custom zero-knowledge passphrase; protect accounts, folders, browser profiles, and devices, and never share backup files publicly.

Current versions read complete v1 and basic v2 backups. Sensitive backups use v1 (readable by older extensions), while basic v2 requires an updated extension. Unconfirmed previews from before an upgrade must be regenerated. Turning sensitive settings off or reading/restoring an older backup does not strip sensitive data from that old file—only a confirmed basic-settings save or merge removes it from the current file. Manage older files, provider version history, and copies separately.

## Google Drive {#google-drive-configuration-sync}

Drive sync is supported on desktop Google Chrome and compatible desktop Chromium browsers running the Chrome Web Store or official package (Chrome uses native authorization while other desktop Chromium browsers use standard web OAuth, subject to your installed build) to back up and restore settings across your own devices without keeping an ongoing connection.

### Data accessed

Starting Google Drive sync requests authorization and reads the backup to build a preview. Uploading or applying settings requires confirming the direction and diff. Opening settings never contacts Drive, and Google authorization is separate from sensitive-settings consent.

| Data | Purpose |
| --- | --- |
| Configuration within the chosen scope (older files may hold sensitive data) | Upload, diff, restore, or merge within your confirmed scope |
| Drive account identifier and email when Google returns it | Prevent mixing accounts, display the active account, and keep the last successful sync locally; no extra email scope is requested, and sync works without an email response |
| File ID, name, version, modified time, and version checks | Locate the backup and detect concurrent changes before overwriting newer settings |
| Temporary Google token managed by Chrome's identity API | Authenticate the active Google API calls; never uploaded as settings or sent to translation providers |

FluentRead requests only `drive.appdata` for its hidden application folder, with zero access to regular Drive files, Gmail, or contacts. See [Google's documentation](https://developers.google.com/workspace/drive/api/guides/appdata).

### Storage & retention

`fluentread-config.encrypted.json` uploads over HTTPS directly to your Drive hidden application data. It does not appear in My Drive or pass through a developer server. Encryption limits are explained above.

| Location | Retention |
| --- | --- |
| Your Google Drive | Current configuration file remains until deleted; subsequent uploads update it |
| Local extension storage | Account ID, returned email, sync time, and encrypted comparison copy remain until cloud deletion, browser-data clearing, or uninstalling; switching accounts rebuilds the baseline, while cancel/failure keeps the last success record |
| Temporary operation state | Account/file metadata, preview, and encrypted snapshot; previews expire after 10 minutes, and completion, failure, cancellation, or leaving settings clears pending state and identity cache |

Clearing the identity cache does not revoke Google account permission or delete your backup.

### Stop & delete

Stop running manual syncs to stop new requests. To revoke permission, remove FluentRead in [Google third-party connections](https://myaccount.google.com/connections); future syncs will request authorization again.

**Change Google account** cancels the current preview, clears identity cache, and requests authorization again; **Cancel** ends only the current operation. Neither signs you out of Google in the browser, deletes a backup, or clears your last sync record.

Use **Cloud backup → Google Drive → Delete cloud backup**, confirm the account, and delete—or delete hidden app data in Drive under **Settings → Manage apps → FluentRead → Options**. The extension deletes only the confirmed file version conditionally; account or file changes require re-checking, and cancel keeps the file. Deletion needs no decryption, clears local sync records and comparison data, and keeps local settings and API keys.

Revoking permission, uninstalling, or clearing local records does not delete the Drive backup. Manage copies on other devices separately; future syncs may recreate a backup.

### Use of Google data

Account identifiers and backups are used strictly for account checks, configuration comparison, sync, and restoration. Sync never sends account identifiers or complete backups to third parties other than Google. FluentRead does not sell this data or use it for advertising, profiling, or unrelated content generation, and Google Workspace API data is never used to develop, improve, or train non-personalized AI or machine-learning models. Developers cannot inspect backups through sync. Bug reports are voluntary—remove credentials and private content first. Restored credentials authenticate your chosen providers as covered under "What gets sent".

Use of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements. Google APIs are used solely for backup and restoration, never for non-consensual intimate imagery. Google's own handling follows [Google's Privacy Policy](https://policies.google.com/privacy).

## WebDAV backup {#webdav-cloud-configuration-backup}

Your server is contacted only when you test or save a connection or run a backup operation. Opening settings reads a local summary only; records stay separate from Google Drive.

- **Requests and destination:** Your username and app password authenticate via Basic headers directly to your drive, NAS, or server. Testing and saving check directories read-only; starting sync reads the fixed file, and directory creation/writing happen only after you confirm save or merge. Traffic never passes through a developer server or Google, carries no browser cookies, and never forwards passwords across redirects. Server logs and retention follow your provider's policy; operators and anyone with file access can read the backup.
- **Scope and consent:** The basic/sensitive scopes, saved consent, v1/v2 compatibility, and older-file rules above apply. Connection credentials never enter backups or exports and are never echoed back to the form.
- **Storage and retention:** `FluentRead/fluentread-config.encrypted.json` stays in your chosen directory until deleted. Connection details and passwords remain in the local background's private encrypted store. Account, sync time, and encrypted comparison copy remain until cloud deletion, clearing connection/browser data, or uninstalling. Previews expire after 10 minutes, and pending snapshots clear on completion, failure, cancellation, leaving, or expiry.
- **Protection:** Compatibility mode follows the public-passphrase note above. HTTPS protects data in transit; plain HTTP exposes credentials and files in transit and requires explicit confirmation. Account security, folder permissions, and device security provide primary access protection.
- **Stopping and deletion:** Stop manual actions to stop new requests. **Delete cloud backup** confirms account and server, then deletes only the fixed file and clears local sync records and comparison data while keeping local settings, API keys, connection details, and other files. Without a strong ETag, FluentRead re-checks contents and applies available conditions; avoid simultaneous device syncs. A changed version or HTTP 412 aborts without weaker retries—delete through your provider if verification fails. **Clear connection settings** removes only local connection details, app password, and sync records, leaving server files intact.

Uninstalling or revoking an app password does not remove server files. Manage trash, version history, and other device copies separately; later syncs can recreate a backup. WebDAV data is used solely for requested backup, restoration, and comparison—never sold or used for ads, profiling, or model training. Restored credentials continue authenticating chosen services. See the [WebDAV guide](/en/guide/webdav).

## Manage other data

Turn off automatic translation, AI Context, learning memories, or collection controls you do not need. Setting reading-card context to the current selection reduces submitted context. Manage collections, history, and memories on their respective pages; clearing translation cache keeps them intact.

Local full backups are unencrypted and can contain keys, source text, and metadata. Check scope before exporting and review contents before sharing. Third-party translation services govern requests under their own policies.

## Website & links

GitHub Pages hosts this website. Chinese and English live at separate URLs and switch only when you choose—the homepage never auto-redirects by language. Site preferences such as theme stay in your browser and clear with site data; the website never reads extension backups or credentials.

Hosting requests follow [GitHub's Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement). Extension stores, Google, and provider websites follow their own policies.

## Updates & contact

This policy updates alongside features and data flows; check the date at the top. If Google data purposes or access scopes change, we will update this notice and request consent before any new use.

For privacy or deletion inquiries, contact maintainers via [GitHub Issues](https://github.com/FluentRead/FluentRead/issues) or [email](mailto:a1914493943@gmail.com). Remove credentials, account details, and private text before posting publicly.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/privacy-protection">Translation privacy →</a>
    <a href="/en/config/backup-sync">Backup & sync →</a>
    <a href="/en/config/translation-engines#local-model-translation">On-device local models →</a>
  </div>
</div>
