# Backup & sync

Protect your settings, API credentials, and learning data before switching browsers, moving devices, or reinstalling—with clear boundaries between local files, automatic snapshots, and optional cloud sync.

<GuideVisual kind="backup" en />

<DocDiagram kind="backup-sync-compare" en />

## 1. Local full backup (Recommended for migration) {#local-full-backup}

Best for migrating all settings, vocabulary, and model usage together:

1. Open **Settings → Backup & restore → Local backup** and click **Export backup**.
2. Optionally check **Include word context** (off by default) and save the JSON file.
3. On the destination browser, import the file, review the scope summary and diffs, and confirm restore.

::: warning Keep full backup files private
Local full backups are **unencrypted JSON** and may contain API keys, credentials, saved sentences, and source URLs. Never attach them to public bug reports. Legacy backups remain importable.
:::

For Anki flashcards alone, see [Export to Anki](/en/guide/vocabulary-book#data-and-migration).

## 2. Settings history & 6-hour automatic snapshots {#recent-changes-and-automatic-snapshots}

Undo accidental configuration tweaks instantly without needing a backup file:

- **Settings history → Recent changes:** Lists changed keys, before/after values, timestamps, and a **Compare with current** preview.
- **Automatic snapshots:** Captured every **6 hours** (up to **10 entries** each). Excludes vocabulary, usage stats, and API credentials.

## 3. Comparing cloud sync options {#cloud-sync-comparison}

FluentRead shows **5 ready-to-use cloud sync providers** in Settings by default (**Google Drive, Dropbox, GitHub Gist, Browser Sync, and WebDAV**), plus optional **Microsoft OneDrive** support (hidden from the Settings UI by default when `WXT_ONEDRIVE_CLIENT_ID` is not configured at build time, and automatically revealed once a build provides it). Each provider keeps its own remote file, account metadata, merge baseline, and optional E2EE passphrase—data is never automatically transferred between providers:

| Cloud sync provider | Auth & setup | Browser support & availability | Storage location & visibility | Scheduled auto-sync | Encryption & sensitive-data notes |
| --- | --- | --- | --- | --- | --- |
| **Google Drive** | Google OAuth (no refresh token) | Chrome (native) & desktop Chromium (Dia, Brave, Vivaldi, Arc, Opera, Edge via web OAuth) | Hidden `appDataFolder` (not listed in My Drive) | Manual only | Custom E2EE passphrase supported & recommended |
| **Dropbox** | Scoped App Folder OAuth 2.0 + S256 PKCE (no refresh token) | Chrome, Edge, Firefox (built-in official public App key by default; public availability depends on Production Approval) | Visible `Apps/<app>` folder | Manual only | Custom E2EE passphrase supported & recommended |
| **GitHub Gist** | Minimal `gist`-only PAT (zero OAuth approval) | **All browsers** (Chrome, Edge, Firefox, Safari) | Strictly **Secret Gist (`public: false`)** | **Supported** (opt-in) | Secret Gists are URL-readable; Custom E2EE strongly recommended |
| **Browser Native Sync** | **Zero config** (uses browser account `browser.storage.sync`) | Chrome, Edge, Firefox & browsers with `storage.sync` | Browser account extension sync (~**92 KB** compressed cap) | **Supported** (opt-in) | **Strict E2EE gate:** Custom E2EE passphrase is **required** to upload Sensitive settings / API keys |
| **WebDAV** | Server URL + username + app password | **All browsers** (Nutstore, Koofr, Synology NAS, Nextcloud, etc.) | Chosen folder `FluentRead/fluentread-config.encrypted.json` | **Supported** (opt-in) | Custom E2EE passphrase supported & recommended |
| **Microsoft OneDrive** *(optional build)* | Entra ID OAuth 2.0 + S256 PKCE (no refresh token) | Chrome, Edge, Firefox (hidden by default when `WXT_ONEDRIVE_CLIENT_ID` is unset; auto-shown once configured) | Visible `Apps/FluentRead` folder | Manual only | Custom E2EE passphrase supported & recommended |

- **Zero-config everyday settings sync:** Pick **Browser Native Sync** (add a Custom E2EE passphrase if you also want to sync API keys).
- **Cross-browser sync including Safari & Firefox with auto-sync:** Pick **GitHub Gist** or **WebDAV**.
- **One-click OAuth with major cloud drives:** Pick **Google Drive** or **Dropbox** (plus **Microsoft OneDrive** on builds configured with `WXT_ONEDRIVE_CLIENT_ID`).

## 4. Cloud backup scope, E2EE passphrase & learning sync {#cloud-backup-scope-and-sensitive-settings}

All 6 cloud sync options share the same scope controls, two-step diff preview, and local encryption model:

| Sync scope | Included data | Default |
| --- | --- | --- |
| **Basic settings (v2)** | Languages, appearance, shortcuts, site rules, UI preferences | **Always on** (restoring preserves local keys & connections) |
| **Sensitive settings (v1)** | API keys, credentials, provider/model choices, endpoints, auth headers, custom bodies & private prompts | **Off by default** (requires reading risks & clicking **Agree and enable**; Browser Native Sync additionally requires a Custom E2EE passphrase) |
| **Wordbook** | Saved entries, review schedules, mastery levels, and notes (source contexts have a separate opt-in toggle, off by default) | **Off by default** (confirmed in sync preview) |
| **Personal corrections** | Confirmed translation correction rules and project assignments, merged deterministically by identity and latest version | **Off by default** (confirmed in sync preview) |
| **Reading materials metadata** | Titles, source URLs, reading progress, topics, and personal notes without large local file blobs | **Off by default** (confirmed in sync preview) |

All learning asset toggles are off by default; when enabled, the sync preview shows per-category local/cloud counts and incoming `+N / ~M` diffs before confirmation.

### End-to-end encryption: Default encryption vs. Custom passphrase (zero-knowledge)

Every cloud backup derives an `AES-256-GCM` key locally with `PBKDF2-SHA256` (600,000 iterations + random 16-byte salt) and authenticated additional data (AAD) to prevent downgrade attacks. Two modes are available:

| Encryption mode | Mechanism & envelope version | Trade-offs & security boundary |
| --- | --- | --- |
| **Default encryption (no password to remember)** | Encrypts locally with the built-in default application passphrase (v1 envelope) | Zero password to remember across devices; however, **anyone who obtains the file can decrypt it using the default method**. Protection depends on your cloud account, folder permissions, and device security. **Browser Native Sync blocks Sensitive settings under Default encryption.** |
| **Custom passphrase (Personal passphrase / zero-knowledge)** | Combines your personal passphrase (**minimum 6 characters**, e.g. a 6-digit PIN or any 6–1024 character passphrase) with FluentRead’s app-scoped identifier before PBKDF2-SHA256 (600,000 iterations) derivation (v3 envelope binding `keyMode: "custom"` & `app-bound` into AAD) | **Only you can decrypt the backup**—neither cloud providers nor maintainers can read it. Longer mixed passphrases resist offline brute-force attacks significantly better. **Forgotten passphrases cannot be recovered.** |

- **Passphrase retention boundary:** Custom passphrases are never stored in `browser.storage.sync`, config exports, logs, or cloud files. You can keep the passphrase for a single sync, for the current browser session only, or saved on this device in the extension’s background encrypted store (for scheduled GitHub Gist, Browser Native Sync, or WebDAV auto-sync), with one-click forget.
  - **Device retention boundary:** When “Keep on this device” is selected, the passphrase is stored in the extension’s background local encrypted IndexedDB using the same at-rest protection boundary as `local:credentials`—protecting against `browser.storage.sync`, config exports, logs, and web page / content-script access. However, anyone with full access to your local browser profile could still reach local extension storage; choose per-sync or session-only retention for maximum isolation.

::: danger Encryption & passphrase safety notice
- **Default encryption** uses the fixed public application passphrase—anyone who obtains the file can decrypt it. Enable a **Custom passphrase** when syncing sensitive settings or using GitHub Gist / visible app folders.
- **Browser Native Sync (`browser.storage.sync`) strictly requires a Custom passphrase before sensitive credentials can be uploaded**, preventing browser vendor sync servers from ever receiving credentials encrypted under Default encryption.
- While custom passphrases accept a minimum of **6 characters** for convenience, **longer passphrases mixing letters, digits, and symbols resist offline brute-force attacks much better**. Under zero-knowledge encryption, **forgetting your passphrase means remote backups cannot be recovered**—keep a safe copy.
:::

- Cloud backups exclude reading chats, usage statistics, and recent documents; sensitive and learning toggles are stored per browser.
- Short-lived OAuth access tokens, GitHub PATs, and WebDAV connection URLs/usernames/passwords are **never** included in cloud backups or config exports.
- Turning off Sensitive settings does not retroactively scrub older cloud files—perform a Basic save/merge to rewrite the current file and manage provider version history separately.
- **Backward compatibility & automatic upgrade:** Current versions seamlessly decrypt both **Default encryption (v1)** and legacy **Custom passphrase (v2)** backups, and automatically re-encrypt them into the app-bound **v3** envelope on your next confirmed save or merge (while AAD strictly blocks v1/v2/v3 downgrade or spoofing). If a remote backup uses a custom passphrase and none (or the wrong one) is supplied, FluentRead prompts without modifying local data.

### Optional scheduled auto-sync (GitHub Gist / Browser Native Sync / WebDAV)

All three non-interactive providers—**GitHub Gist**, **Browser Native Sync**, and **WebDAV**—support optional **Scheduled auto-sync** (off by default, with isolated schedules and state per provider) at intervals of 30 minutes, 1 hour, 6 hours, or 24 hours, plus an on-demand **Run now** trigger:

- Performs **safe three-way merges** only: never blindly overwrites local or remote data when there is no common baseline or when conflicts exist. Conflicts pause automatic writes and surface a clear status for manual review.
- Pauses safely without data loss when a custom E2EE passphrase is locked.
- Serializes with manual sync operations, skips cleanly while offline, and retries transient failures with exponential backoff.

## 5. Provider setup & behavior

### Google Drive {#google-drive-configuration-sync}

Supported on **desktop Google Chrome** and compatible desktop Chromium browsers running the Chrome Web Store or official Chromium package (such as **Dia, Brave, Vivaldi, Arc, Opera, and Edge**—Chrome uses native authorization while other desktop Chromium browsers automatically use standard web OAuth and share the exact same `appDataFolder` backup):

1. Select **Google Drive** under **Cloud backup** and confirm sync scope.
2. Start sync and authorize (`drive.appdata` hidden app-data scope only—never accesses regular Drive files, Gmail, or contacts, and never stores a refresh token).
3. Verify the account, choose **Save local**, **Restore cloud**, or **Smart merge**, review diffs, and confirm.

See [Privacy policy · Google Drive sync](/en/guide/privacy#google-drive-configuration-sync) for full permissions and retention details.

### Microsoft OneDrive {#onedrive-configuration-sync}

Supported on **Chrome, Edge, and Firefox**, **hidden from the Settings UI by default when `WXT_ONEDRIVE_CLIENT_ID` is not set at build time**, and automatically revealed once a build includes a valid public `WXT_ONEDRIVE_CLIENT_ID`:

1. Select **Microsoft OneDrive** under **Cloud backup** and confirm sync scope & E2EE settings.
2. Start sync and sign in with a personal Microsoft account or permitted work/school account (Entra ID Authorization Code + S256 PKCE, minimal delegated scopes `Files.ReadWrite.AppFolder` and `User.Read`, no `offline_access` / refresh token; short-lived token lives only in `browser.storage.session` for the active transaction).
3. Backups are stored visibly at `Apps/FluentRead/fluentread-config.encrypted.json` with strong-ETag (`If-Match`) optimistic locking on both writes and deletes.

See [Privacy policy · Microsoft OneDrive sync](/en/guide/privacy#onedrive-configuration-sync).

### Dropbox {#dropbox-configuration-sync}

Supported on **Chrome, Edge, and Firefox** (uses the built-in official public App key by default, overridable via `WXT_DROPBOX_APP_KEY`; wide public availability depends on Dropbox Production Approval):

1. Select **Dropbox** under **Cloud backup** and confirm sync scope & E2EE settings.
2. Start sync and authorize (Scoped App Folder + S256 PKCE with `token_access_type=online`, minimal scopes `account_info.read`, `files.metadata.read`, `files.content.read`, `files.content.write`, no refresh token).
3. Backups are stored visibly at `Apps/<app>/fluentread-config.encrypted.json`, with `rev`-locked updates and conditional deletion via `files/delete_v2` (`parent_rev`).

See [Privacy policy · Dropbox sync](/en/guide/privacy#dropbox-configuration-sync).

### GitHub Gist {#github-gist-cloud-sync}

Ideal for **all browsers (including Safari, Firefox, Edge, and Chrome)** with optional **Scheduled auto-sync**:

1. Create a classic GitHub Personal Access Token (`ghp_`) with **only the `gist` scope** checked (FluentRead warns automatically if overly broad scopes like `repo` are detected).
2. Select **GitHub Gist** under **Cloud backup**, click **Set up GitHub Gist**, enter your PAT (leave Gist ID blank on first setup for auto-create/auto-discovery), and click **Test & save**.
3. FluentRead strictly enforces **Secret Gists (`public: false`)** and refuses to read, write, or delete any Public Gist. Because Secret Gists are readable by anyone with the URL, enabling a Custom E2EE passphrase is strongly recommended.

Step-by-step guide: [GitHub Gist cloud sync guide](/en/config/github-gist-sync).

### Browser Native Sync (`browser.storage.sync`) {#browser-native-sync}

Ideal for **zero-config** syncing across devices signed into the same browser profile (available where `browser.storage.sync` is supported such as Chrome, Edge, and Firefox; unsupported environments like Safari or userscripts degrade gracefully):

- **Compression & chunked quota:** Encrypted envelopes are gzip-compressed and split into Base64URL chunks (each `<= 7,400 B` under the 8,192 B per-item limit, total cap **92,000 B / ~92 KB** under the 102,400 B sync quota) with a live quota progress bar and chunk count in Settings.
- **Strict E2EE gate for sensitive data:** Uploading **Sensitive settings** shows a **Set passphrase now** gate prompt and is blocked at both preview and commit unless a **Custom E2EE passphrase** is enabled—ensuring browser vendor sync servers never receive API keys encrypted with the public app passphrase.
- **Optimistic locking & auto-sync:** Verified with a SHA-256 manifest and monotonic revision lock; supports scheduled auto-sync and full cleanup of all chunks on delete. If your settings + learning assets exceed ~92 KB compressed, use **GitHub Gist**, **WebDAV**, or a cloud drive provider instead.

### WebDAV cloud backup {#webdav-cloud-backup}

Works with Nutstore, Koofr, Synology NAS, Nextcloud, and standard WebDAV servers. Enter directory URL, username, and app password, click **Test and save** (connection credentials never enter cloud backups), then run a manual sync and confirm upload—or enable optional scheduled auto-sync.

Step-by-step setup: [WebDAV cloud backup guide](/en/guide/webdav).

## 6. Deleting a cloud backup {#delete-a-cloud-backup}

Choose your cloud service under **Cloud backup**, click **Delete cloud backup**, verify the account/server/storage target, type the confirmation phrase, and confirm:

- Removes only the remote backup file (or all Browser Native Sync manifest/chunk keys; for GitHub Gist, deletes the dedicated Secret Gist or only the backup file if other files exist) and clears local sync metadata while **keeping local settings, API keys, and connection details**.
- Every provider enforces conditional version verification before deleting and aborts safely if another device updated the backup.
- Revoking access, clearing a connection, or uninstalling does not delete cloud files; check your cloud provider’s trash/version history separately.

## Cache vs. backup {#how-cache-differs-from-backup}

The **translation cache** only speeds up repeated passages; clearing it never deletes vocabulary and cannot replace backups.

## Related guides

- [GitHub Gist cloud sync guide](/en/config/github-gist-sync)
- [WebDAV cloud backup guide](/en/guide/webdav)
- [Learning center data & migration](/en/guide/vocabulary-book#data-and-migration)
- [Privacy policy](/en/guide/privacy)
