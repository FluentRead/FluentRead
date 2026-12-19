---
name: fluentread-release-publish
description: >-
  Standard operating runbook for releasing FluentRead on GitHub (creating annotated
  tags, shepherding Release packages CI, writing bilingual release notes, and verifying
  live artifacts) and submitting verified GitHub Release ZIPs to Chrome Web Store,
  Microsoft Edge Add-ons, and Firefox AMO using local-only credentials. Use whenever
  the user asks to release a new FluentRead version, tag and publish on GitHub,
  submit packages to browser extension stores, or set up store publishing on a new machine.
---

# FluentRead Release & Store Submission Runbook

This skill is portable across machines and safe for version control. It contains **no**
machine-specific paths, account emails, publisher/product IDs, or secrets.

## Security Boundaries (Always Enforce)

- **Never store secrets in git or skills**: Store submission credentials live strictly outside
  the repository at `~/.config/fluentread/store-submit.env` and
  `~/.config/fluentread/chrome-service-account.json` (both `chmod 600`), or in a gitignored
  repo-local `.env.submit` fallback.
- **Never echo or log secret values**: Never print API keys, JWT secrets, refresh tokens,
  or private keys in terminal output, release notes, PR descriptions, or chat replies.
- **No accidental store submissions**: Always run `--dry-run` first, and obtain explicit user
  confirmation before uploading drafts (`--skip-submit-review`) or submitting for live store review.

## Part 1: GitHub Tag & Release Workflow

Reference: [docs/maintainers/releases.md](../../../docs/maintainers/releases.md) and
[.github/workflows/release-packages.yml](../../../.github/workflows/release-packages.yml).

1. **Preflight checks (read-only)**:
   - Confirm `git status` is clean, `main` matches `origin/main`, and `package.json#version`
     matches the target version `X.Y.Z` (update version via normal PR first if needed).
   - Verify `vX.Y.Z` does not exist locally or remotely (`git ls-remote origin refs/tags/vX.Y.Z`).
   - Run lightweight metadata checks:
     - `node scripts/release/check-ecosystem-matrix.mjs`
     - `node scripts/release/manifest.mjs --check --tag vX.Y.Z`
   - Check latest `Extension quality` CI status on `main`.
2. **Create and push ONLY the single annotated tag**:
   ```sh
   git tag -a vX.Y.Z origin/main -m "FluentRead X.Y.Z"
   git push origin refs/tags/vX.Y.Z
   ```
   - **Never run `git push --tags`**: Historical local tags can differ from remote tags.
   - **Do NOT pre-create the GitHub Release manually**: `release-packages.yml` enforces ownership
     via its generated line-1 HTML comment and fails if an unmanaged release already exists.
3. **Shepherd `Release packages` CI**:
   - Monitor the triggered workflow at low frequency (typical duration ~8–22 min).
   - The workflow runs 6-shard Vitest 100% 4-dimension global coverage (`quality-coverage-gate`),
     builds all targets (`browsers`, `integrations`, `userscripts`, `safari`), verifies hashes,
     publishes the GitHub Release as `Latest` (for stable tags without `-`), and commits the
     Zotero `integrations/zotero/updates.json` update to `main`.
   - If `quality-coverage-gate` fails before `publish` runs: add targeted unit tests covering
     the missing lines/branches on `main`, move the unpublished `vX.Y.Z` tag to the fix commit,
     and re-push only `refs/tags/vX.Y.Z`.
4. **Prepare & apply bilingual release notes**:
   - Compare against the **remote** previous stable tag commit (`git ls-remote origin 'refs/tags/vPREV^{}'`),
     not a potentially stale local tag.
   - Inventory merged PRs, direct merges, and external contributors (check both merged PR authors
     and `Co-authored-by` trailers so rebased/ported external PRs are credited).
   - Match the established bilingual structure (`## English` + 4 feature/fix sections + `### Downloads`
     table, then `## 中文` + matching sections + `### 下载说明` table, `Source commit / 发布提交`,
     thanks line, and `[Full Changelog / 完整更新记录](.../compare/vPREV...vX.Y.Z)`).
   - **Preserve line 1 verbatim**: Keep the exact workflow-generated
     `<!-- fluentread-release {...} -->` ownership marker on line 1 when running:
     ```sh
     gh release edit vX.Y.Z --title "FluentRead X.Y.Z" --notes-file <prepared-notes.md>
     ```
5. **Post-publish verification**:
   - Confirm `vX.Y.Z` is marked `Latest`, `isDraft: false`, `isPrerelease: false`, title is
     `FluentRead X.Y.Z`, and all 13 assets (including `fluent-read.user.js`,
     `fluent-read-2.0.2-userscript.user.js`, `fluent-read.meta.js`, `release-manifest.json`,
     `SHA256SUMS.txt`) are uploaded and linked in both EN and ZH tables.
   - Confirm `sha256(release-manifest.json)` matches `manifestSha256` in the line-1 marker and
     `/releases/latest/download/fluent-read.{user,meta}.js` return `HTTP 200`.
   - Fast-forward local `main` (`git fetch origin main && git merge --ff-only origin/main`) to
     pull the auto-synced `integrations/zotero/updates.json` commit.

## Part 2: Local One-Click Browser Store Submission

Tooling: [scripts/release/submit-stores.mjs](../../../scripts/release/submit-stores.mjs)
(wraps installed `wxt submit` / `publish-browser-extension`, downloads exact ZIPs from the
GitHub Release via `gh release download`, verifies SHA-256 against `SHA256SUMS.txt` and
`release-manifest.json`, and cleans up temporary downloads automatically).

### New Machine Setup (One-Time)

1. Ensure `gh` is authenticated (`gh auth status`) and project dependencies are installed (`pnpm install`).
2. Create the local-only credentials directory outside any git repo:
   ```sh
   mkdir -p ~/.config/fluentread
   cp scripts/release/store-submit.env.example ~/.config/fluentread/store-submit.env
   chmod 600 ~/.config/fluentread/store-submit.env
   ```
3. Populate `~/.config/fluentread/store-submit.env` locally with your developer credentials:
   - **Chrome Web Store (API v2 Service Account — required; v1.1 OAuth is retired)**:
     - Set `CHROME_API_VERSION=v2` and `CHROME_PUBLISHER_ID` (from Chrome Web Store Developer Console → Account).
     - Save the GCP Service Account JSON key (with `chromewebstore.googleapis.com` enabled and
       its `client_email` linked in CWS Developer Console → Account → Service account) at
       `~/.config/fluentread/chrome-service-account.json` (`chmod 600`).
   - **Microsoft Edge Add-ons (Partner Center Publish API v1.1)**:
     - Set `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID`, and `EDGE_API_KEY` (single-quote if the key
       contains `#`, `$`, or `!`). Rotate the Edge API Key before its Partner Center expiry date.
   - **Firefox AMO (API v5 JWT)**:
     - Set `FIREFOX_JWT_ISSUER` and `FIREFOX_JWT_SECRET` (from AMO Developer Hub → Manage API Keys).
     - `CHROME_EXTENSION_ID` and `FIREFOX_EXTENSION_ID` default automatically from
       `scripts/release/ecosystem-compatibility.json`; `submit-stores.mjs` automatically
       percent-encodes braced Firefox GUIDs to work around `publish-browser-extension@6.2.0`
       stripping `{}` and enforces `--firefox-compatibility firefox` while `androidManifestDeclared: false`.

### Standard Submission Commands

Run with `pnpm release:stores -- ...` (or directly with `node scripts/release/submit-stores.mjs ...`
if the host shell's global Node/pnpm differs from `package.json#engines`):

```sh
# 1. Check Chrome Web Store API v2 published/review status
node scripts/release/submit-stores.mjs --status

# 2. Always dry-run first (downloads from GitHub Release, verifies SHA-256, checks store auth)
node scripts/release/submit-stores.mjs --tag vX.Y.Z --targets chrome,edge,firefox --dry-run

# 3. Upload drafts only (skip submitting for review)
node scripts/release/submit-stores.mjs --tag vX.Y.Z --targets chrome,edge,firefox --skip-submit-review

# 4. Submit directly for store review (only after user confirmation)
node scripts/release/submit-stores.mjs --tag vX.Y.Z --targets chrome,edge,firefox
```

### Verification & Guardrails

- Prerelease tags containing `-` (e.g. `vX.Y.Z-preview.1`) are blocked by default unless
  `--allow-prerelease` is explicitly passed.
- Always confirm whether Firefox AMO has a pending version awaiting review before deciding
  whether to include `firefox` in `--targets`.
- Validate script changes with:
  ```sh
  node --test tests/releaseStoreSubmit.test.mjs
  ```
