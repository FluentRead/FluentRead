# GitHub Gist cloud sync guide

Sync your FluentRead settings and optional learning assets to a dedicated **Secret Gist** under your own GitHub account using a minimal Personal Access Token (PAT). No OAuth app approval is required, it works across **Chrome, Edge, Firefox, Safari**, and other desktop browsers, and it supports both zero-knowledge custom E2EE passphrases and optional scheduled auto-sync.

## Why choose GitHub Gist?

- **Works in every browser:** Does not depend on `chrome.identity` OAuth popups, so it works consistently on Safari, Firefox, Edge, Chrome, and Chromium derivatives.
- **Minimal permission scope:** Needs only the `gist` scope—never repository (`repo`), organization, or workflow permissions.
- **Strict Secret Gist enforcement:** Always creates Secret Gists (`public: false`) and refuses to read, write, or delete any Public Gist.
- **Optional scheduled auto-sync:** Supports background safe three-way merges across devices.

## 1. Create a minimal `gist`-only PAT

1. Sign in to GitHub and open [New classic personal access token](https://github.com/settings/tokens/new).
2. Set **Note** to a recognizable label such as `FluentRead Cloud Sync`.
3. Choose an **Expiration** that fits your security habits (e.g., 90 days or 1 year).
4. Under **Select scopes**, check **ONLY `gist`** (Create gists). Leave `repo`, `admin:org`, `delete_repo`, `workflow`, `user`, and all other scopes unchecked.
5. Click **Generate token** and copy the `ghp_...` token immediately.

::: tip Excessive-scope detection
FluentRead accepts classic PATs (`ghp_`) as well as fine-grained tokens (`github_pat_`) when Gist access is permitted. When validating classic tokens, FluentRead inspects GitHub’s `X-OAuth-Scopes` response header: tokens missing `gist` are rejected, and tokens carrying overly broad scopes (`repo`, `delete_repo`, `admin:org`, `workflow`, etc.) trigger a non-blocking security warning recommending a minimal `gist`-only token.
:::

## 2. Connect GitHub Gist in FluentRead

1. Open **Settings → System and data → Backup and restore → Cloud backup** and select **GitHub Gist**.
2. Click **Set up GitHub Gist** and paste your PAT:
   - **Existing Secret Gist ID (optional):** Leave blank on your first device. On the first confirmed save, FluentRead automatically discovers an existing FluentRead Secret Gist or creates a new dedicated Secret Gist and fills in its Gist ID and **Open Secret Gist** link.
   - **On another device:** Paste your PAT and either leave Gist ID blank for auto-discovery or enter the 16–64 character hex Gist ID shown on your first device.
3. Click **Test & save**: FluentRead validates the token against `https://api.github.com/user` without uploading any settings. The PAT is sent only to `https://api.github.com` and is never forwarded to `gist.githubusercontent.com` or any third-party host.

Your PAT is stored strictly in the extension’s encrypted background store (`local:githubGistConnection`). It is **never exported in backups, never logged, and never echoed back** in plaintext to the settings page.

## 3. Secret Gist guarantees & key encryption

- **Single encrypted file:** FluentRead encrypts your payload locally and stores it in `fluentread-config.encrypted.json` inside your Secret Gist (description: `FluentRead Encrypted Config Backup (Secret)`).
- **Public Gists strictly blocked:** Creation always sends `public: false`. Every read, write, and delete re-verifies `gist.public === false` and immediately aborts if the target Gist is public.
- **Optimistic version locking:** Writes and deletes check the Gist commit version (`history[0].version` / `updated_at`); if another device updated the Gist while you reviewed the preview, FluentRead aborts safely and asks you to preview again.

::: warning Important: Secret Gist ≠ private access control — set a Personal encryption key
On GitHub, a **Secret Gist** is unlisted (not indexed in search), **not** access-controlled to your account alone—anyone who obtains the exact URL can read its raw contents.

- **Default key** uses the built-in public application key (v1), which anyone holding the file can decrypt.
- **Strongly recommended** (especially when syncing **Sensitive settings** / API keys): set a **Personal encryption key** of **at least 6 characters** (v3 zero-knowledge E2EE app-bound envelope using **`PBKDF2-SHA256` with 600,000 iterations + `AES-256-GCM` + AAD** encrypted locally before upload). Even if the Secret Gist URL is leaked, the file cannot be decrypted without your personal key (longer mixed keys resist offline brute-force better; forgotten keys cannot be recovered).
:::

## 4. First sync, scopes & scheduled auto-sync

1. **Choose sync scope:** **Basic settings** are always included; **Sensitive settings** (API keys & private prompts) and **Learning assets** (Wordbook, Personal corrections, Reading materials metadata) are all off by default and opt-in per browser.
2. **Manual sync & diff preview:** Trigger sync, verify the GitHub username and masked diffs, choose **Save local**, **Restore cloud**, or **Smart merge**, and confirm.
3. **Optional scheduled auto-sync:**
   - Off by default; enable with intervals of 30 minutes, 1 hour, 6 hours, or 24 hours, plus an on-demand **Run now** trigger.
   - Runs **safe three-way merges** only: pauses cleanly without overwriting whenever a conflict occurs, no common baseline exists, or your personal encryption key is locked.
   - To combine a personal encryption key with unattended scheduled auto-sync, choose device-local key retention.

## 5. Deleting a cloud backup & clearing the connection

- **Delete cloud backup:** After verifying the account and Gist, FluentRead re-checks `public === false` and the remote version:
  - If the Secret Gist contains only `fluentread-config.encrypted.json`, FluentRead deletes that dedicated Secret Gist.
  - If the Secret Gist also contains other files, FluentRead removes only `fluentread-config.encrypted.json` via `PATCH` and leaves your other files intact.
  - Local settings, API keys, and connection details remain preserved; only local sync metadata is cleared.
- **Clear token & connection:** Removes the locally stored PAT, sync metadata, and saved Gist E2EE passphrase, and disables GitHub Gist auto-sync without deleting the remote Gist. To revoke access completely, revoke or delete the token in [GitHub Token Settings](https://github.com/settings/tokens).

## Related guides

- [Backup & sync overview (6-provider comparison)](/en/config/backup-sync)
- [Privacy policy · GitHub Gist sync](/en/guide/privacy#github-gist-cloud-sync)
- [WebDAV cloud backup guide](/en/guide/webdav)
