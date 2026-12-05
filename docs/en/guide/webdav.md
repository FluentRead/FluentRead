# WebDAV cloud backup

Back up and restore FluentRead settings across browsers and devices using Nutstore, Koofr, Synology NAS, or Nextcloud.

Configure it under **Settings → System and data → Backup and restore → Backup & import → WebDAV**.

<LiveDemo kind="sync-live" en />

## Nutstore setup

1. Sign in to the [Nutstore website](https://www.jianguoyun.com/) and open **Account information → Security options → Third-party application management**.
2. Add an app password named `FluentRead`, then generate and copy it. Never use your main login password (see [Nutstore instructions](https://help.jianguoyun.com/?p=2064)).
3. Open **Backup and restore → Backup & import → WebDAV → Set up WebDAV** and enter:

| Field | Nutstore value |
| --- | --- |
| **WebDAV directory URL** | `https://dav.jianguoyun.com/dav/` |
| **Backup subdirectory** | Keep default `FluentRead/` |
| **Username** | Your Nutstore email (e.g. `yourname@example.com`) |
| **App password** | The third-party app password generated above |

Enter the exact directory URL—not a homepage, share link, or file path—and do not append `FluentRead/` manually (see [Nutstore parameters](https://help.jianguoyun.com/?p=5677)). Click **Test connection**, then **Test and save**. Neither uploads a backup, and connection credentials stay strictly on this device.

## Other servers

- **Koofr:** Use `https://app.koofr.net/dav/Koofr/` with your Koofr email and a dedicated app password. `/dav/` only lists mount points and cannot store files directly (see [Koofr WebDAV docs](https://koofr.eu/help/koofr_with_webdav/how-do-i-connect-a-service-to-koofr-through-webdav/)).
- **Synology NAS & custom folders:** Enable WebDAV Server and grant read/write access on the shared folder. Enter the final directory URL such as `https://nas.example.com:5006/shared-folder/`, not the DSM login page or a share link.
  - **WebDAV directory URL** must already exist; if the root forbids folder creation, point directly to an accessible shared folder.
  - **Backup subdirectory** defaults to `FluentRead/` or can be nested like `Backups/FluentRead` (created after the first confirmed save).
  - Leave **Backup subdirectory blank** if the URL already points to the final folder—FluentRead writes `fluentread-config.encrypted.json` directly there. Keep the same URL and subdirectory across devices.
- **Nextcloud & other servers:** Use an existing directory URL (e.g. [Nextcloud](https://docs.nextcloud.com/server/latest/user_manual/en/files/access_webdav.html) `https://cloud.example.com/remote.php/dav/files/your-username/`) with Basic auth and read, mkdir, write, and `DELETE` permissions. Prefer HTTPS; plain HTTP requires confirmation, and FluentRead never sends passwords across redirects.

## First cloud save

1. Confirm scope: **Basic settings** are always on; **Sensitive settings** are off by default.
2. To include API keys, service/model picks, or private prompts, turn on **Sensitive settings**, review the risk, and confirm (stays enabled on this browser until turned off).
3. Click **Sync with WebDAV now**, inspect the account, scope, and diff preview, then click **Save to cloud**.
4. With the default subdirectory, the first save creates `FluentRead/fluentread-config.encrypted.json`; later syncs update it.

> Note: Compatibility mode encrypts locally with a public app passphrase—anyone holding the file can decrypt it. Protect your folder permissions or switch to a [custom zero-knowledge passphrase](/en/config/backup-sync). Your app password authenticates storage access and is not the encryption key.

## Restore or merge

1. Install the latest FluentRead on your new device.
2. Enter the same WebDAV directory URL, backup subdirectory, and account (a separate app password per device is recommended), then click **Test and save**. Connection details never sync.
3. If restoring backed-up keys, enable **Sensitive settings** and confirm the risk on this device too.
4. Click **Sync with WebDAV now**, choose **Restore cloud configuration**, **Save device configuration**, or **Merge individually**, check the preview, and confirm.

Basic-scope restore or merge keeps local keys and connections intact. To move full vocabulary decks, history, and stats, use [Local full backup](/en/config/backup-sync#local-full-backup). Previews expire after 10 minutes; avoid syncing multiple devices at the same time.

## Manage & delete

- **Edit connection:** Change URL, username, or password anytime. Leave password blank when URL and username stay unchanged; changing either requires re-entering the password and invalidates old previews.
- **Clear connection settings:** Removes only local connection settings, app password, and sync records—leaving local settings and cloud files untouched. Revoke the app password on your provider to remove access.
- **Delete cloud backup:** Verify account and server, type **DELETE**, and confirm. Removes only the backup file and local sync records while keeping local settings, API keys, and other files. Clear provider trash or version history separately.
- **Versions & conflict safety:** Basic backups use v2 (older extensions must update to read them) while sensitive backups stay v1. Strong ETags enable conditional writes; without them, FluentRead verifies contents before and after writing and aborts on concurrent edits. See [Privacy policy · WebDAV cloud backup](/en/guide/privacy#webdav-cloud-configuration-backup).

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Incorrect username or password | Use your account email and **app password**; regenerate if revoked and update the connection |
| Missing or invalid directory | Verify `https://dav.jianguoyun.com/dav/` for Nutstore; use an existing writable shared folder for NAS |
| Test passed, no file created | Testing checks connectivity only—run a sync, review the preview, and confirm saving |
| Missing keys or providers | Check whether sensitive settings were backed up and enabled on this device |
| Cloud backup changed | Check whether another device just synced, then generate a fresh preview |
| Connection failed or rate limited | Check network and URL, wait, and avoid rapid test clicks (see [Nutstore limits](https://help.jianguoyun.com/?p=2064)) |
| Full storage or oversized file | Free cloud space or use local backup (JSON limit 20 MiB; encrypted limit 32 MiB) |

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/backup-sync">Backup & sync →</a>
    <a href="/en/guide/privacy#webdav-cloud-configuration-backup">Privacy policy · WebDAV →</a>
    <a href="/en/config/">Settings overview →</a>
  </div>
</div>
