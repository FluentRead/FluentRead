# Custom site rules

Fine-tune which page regions translate or stay untouched using visual CSS selector rules.

Open **Settings → Rules & Tools → Website rules → Content rules** to get started.

<LiveDemo kind="site-rules-live" en />

## Create & edit rules

1. Export a rule backup first, then search by site name, domain, or rule ID.
2. Open a rule and choose **Customize from this rule** or **Edit custom rule**, or create a new rule.
3. Put one domain, path, or CSS selector per line (commas inside a CSS selector stay intact).
4. Pick **Augment** (add regions to general detection) or **Focus** (translate only declared regions).
5. Click **Save and apply**, then test on the live webpage. The editor stays open for quick edits; click **Finish editing** when done.

### Regions & drafts

- **Region controls:** Each region holds a list of CSS selectors. **Atomic / translate as whole** treats each matched node as a separate unit (when off, FluentRead scans inside it); **Use matched node** targets the node itself; **Use nearest matching ancestor** climbs up to the first matching container (such as grouping a `span` inside `article p`); **Split on direct `<br>` children** splits only on direct `<br>` elements without breaking nested tags. The sticky save bar stays visible as you scroll.
- **Drafts & saves:** Switching settings tabs keeps your draft, while refreshing or closing the page may discard unsaved edits; failed saves preserve your form. Rule IDs generate automatically and can be edited under advanced fields.
- **Overrides & conflict safety:** A custom rule with the same ID replaces the built-in rule; deleting it and saving restores the built-in version while keeping its disabled state. If another settings tab updates rules, your draft will not silently overwrite newer changes—export the draft, reload, and merge.

## Verify changes

Enter a full HTTP(S) URL in **Effective preview** to inspect site preferences, matched rules, and precedence. Preview does not fetch the webpage or test permissions, language filters, or provider connections.

Then verify on the live site:

1. Open the page, restore the original text, and translate again.
2. Confirm headings and body text are complete while author names, buttons, and code remain untouched.
3. Scroll, expand comments, or switch articles to verify dynamically loaded content.
4. If anything looks wrong, disable the rule or restore your backup.

When **Translate all nodes** is on, only rules declaring `allScopes` support apply.

## Updates & backup

- **Official rule updates:** Builds with signed updates check for official rules periodically. Check the release number or click **Check for rule updates** under **Website rules → Content rules**. Reopen pages to apply updates while preserving your custom rules and disabled entries. Offline, FluentRead uses the last verified release or bundled rules.
- **Import, export & cloud backup:** Expand **JSON & backup** to import, export, or edit raw JSON (changes stay in draft until **Save and apply**). Import merges by default (matching IDs replace whole rules; conflicting profile names must be renamed first), with an optional whole-draft replacement undoable before saving. Basic cloud sync backups include site rules, switches, disabled IDs, custom rules, and profiles.

For the full schema definition, see [site-rule-pack.schema.json](https://github.com/FluentRead/FluentRead/blob/main/docs/public/site-rule-pack.schema.json) and [src/core/site-adaptation/types.ts](https://github.com/FluentRead/FluentRead/blob/main/src/core/site-adaptation/types.ts).

## Report site issues

Search lists, articles, comments, and signed-in feeds on the same site often use different layouts. A dedicated rule does not mean every page type is covered, and unmatched pages fall back to general detection.

Include the full URL, browser and extension versions, what should translate vs. stay original, and whether scrolling, expanding comments, or switching articles triggers the issue (never share credentials or private text). This lets maintainers verify translate → restore → re-translate behavior cleanly.

## Maintainer audit

Run `node scripts/site-translation/audit-site-coverage.cjs` in the repository root (add `--json` for structured output) to inspect current rule counts, categories, fixture evidence, page types needing separate review, registered browser contracts, and priority hosts without dedicated rules.

Historical `scopeAudit`, public HTML probes, and browser records in `coverage.json` reflect their original scope rather than current live-site passes. Record semantic fixtures, site fixtures, live pages, and live providers separately.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/site-adaptation">Site rules & reading area →</a>
    <a href="/en/config/backup-sync">Backup & sync →</a>
    <a href="/en/guide/faq">FAQ →</a>
  </div>
</div>
