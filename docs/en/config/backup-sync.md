# Backup & sync

Protect your settings and learning data under **Settings → System and data → Backup and restore**.

Use **Backup & import** for local JSON, WebDAV, and Google Drive, and **Settings history** for 6-hour automatic snapshots with diff restore. You decide which preferences sync to the cloud and which credentials stay local.

<LiveDemo kind="sync-live" en />

## Compare options

| Option | Best for | Scope & highlights |
| --- | --- | --- |
| **Local full backup** | Moving computers or reinstalling browser | Exports all settings, glossaries, vocabulary, and stats (unencrypted JSON) |
| **Google Drive** | Syncing across desktop Chrome & Chromium | Uses hidden app folder only; syncs basic settings by default |
| **WebDAV** | Syncing across browsers (Nutstore / NAS) | Works with standard WebDAV servers; optional scheduled sync |

## Local full backup {#local-full-backup}

1. Open **System and data → Backup and restore → Backup & import** and click **Export backup**.
2. Optionally check **Include word context** (off by default) and save the JSON file.
3. On your new browser, click **Import backup**, review the diff preview, and confirm.

::: warning Keep full backups private
Local full backups are unencrypted JSON and may contain API keys, credentials, and saved sentences. Never share them publicly. To export only vocabulary to Anki, use **Rules & Tools →** [Learning center](/en/guide/vocabulary-book).
:::

## Settings history {#recent-changes-and-automatic-snapshots}

Undo accidental changes without digging for backup files under **Backup and restore → Settings history**:

- **Recent changes:** Logs each setting edit with before/after comparison and one-click restore.
- **Automatic snapshots:** Captures settings every 6 hours. Both lists keep the 10 most recent entries and exclude vocabulary, stats, and API keys.

## Cloud sync scope {#cloud-backup-scope-and-sensitive-settings}

Cloud sync is **manual by default** and always shows a diff preview before uploading or applying changes:

| Sync category | Included data | Default |
| --- | --- | --- |
| **Basic settings (v2)** | Languages, appearance, shortcuts, site rules, and glossaries | Always on (no keys) |
| **Sensitive settings (v1)** | API keys, credentials, custom endpoints, and private prompts | Off by default (requires consent) |
| **Vocabulary / Personal edits / Material metadata** | Separate opt-in toggles with preview counts | Off by default |

### Google Drive {#google-drive-configuration-sync}

Supported on **desktop Google Chrome** and compatible desktop Chromium browsers running the Chrome Web Store or official Chromium package (such as **Dia, Brave, Vivaldi, Arc, Opera, and Edge**—Chrome uses native auth while other desktop Chromium browsers automatically use standard web OAuth and share the same `appDataFolder` backup). Use WebDAV or local backup on Firefox, Safari, and mobile browsers.

1. Select **Google Drive** under **Backup & import → Cloud backup**, click **Sync with Google Drive now**, and grant `drive.appdata` permission. FluentRead accesses only its hidden app folder, never regular Drive files or Gmail.
2. Choose **Save local**, **Restore cloud**, or **Merge item by item**, review the preview, and confirm. See [Privacy policy · Google Drive sync](/en/guide/privacy#google-drive-configuration-sync).

### WebDAV backup {#webdav-cloud-backup}

Works with Nutstore, Koofr, Synology NAS, Nextcloud, and any standard WebDAV server. Enter the directory URL, username, and app password, click **Test and save** (connection details stay strictly local), then sync on demand. See the [WebDAV cloud backup guide](/en/guide/webdav).

## Delete cloud backup {#delete-a-cloud-backup}

Select your cloud provider under **Backup & import → Cloud backup**, click **Delete cloud backup**, verify the account or server URL, and confirm. This deletes only the remote backup file while keeping local settings, API keys, and connection details intact.

## Encryption & schedule

### E2EE passphrase

Cloud backups encrypt locally using `PBKDF2-SHA256` (600,000 iterations) to derive an `AES-256-GCM` key:

- **Compatibility mode (default app passphrase):** Needs no extra password, though anyone holding the file can decrypt it with the public passphrase. Use a custom passphrase when syncing sensitive settings.
- **Custom zero-knowledge passphrase:** Choose a 12+ character passphrase never written to browser sync storage or the cloud file, with lifetime options ("this operation only", "current session", or "encrypted local storage"). **Forgotten passphrases cannot be recovered.**

### Scheduled sync

Scheduled WebDAV sync is off by default and supports 30-minute, 1-hour, 6-hour, or 24-hour intervals. It uses safe three-way merge and pauses for manual review on conflicts or a locked passphrase—never overwriting changes silently.

### Cache vs. backup {#how-cache-differs-from-backup}

**Translation cache** (under **Advanced & Privacy → Translation cache**) only speeds up repeated paragraphs and saves quota. Clearing it never deletes vocabulary collections and cannot restore settings.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/webdav">WebDAV cloud backup guide →</a>
    <a href="/en/guide/vocabulary-book">Learning center →</a>
    <a href="/en/guide/privacy">Privacy policy →</a>
  </div>
</div>
