# Glossaries

Lock preferred translations for names, products, and technical terms—or keep them untranslated—across machine and AI providers.

Manage them under **Settings → Rules & Tools → Glossaries**.

<LiveDemo kind="glossary-live" en />

> Glossaries keep translation wording consistent. To save words and sentences for review, use the [Learning center](/en/guide/vocabulary-book).

## Add a term

1. Open **Rules & Tools → Glossaries** and click **Add entry** (a glossary is created automatically if none exists).
2. Enter the source term and preferred translation, then click **Save**. Leave the translation blank to keep the original spelling (for example, `FluentRead`).
3. Turn on the top **Glossary master switch** and translate. For already-translated pages, restore original text first.

> Glossary settings save automatically, while entry edits require clicking **Save**. Switching glossaries keeps drafts on the current page—save before leaving Settings.

::: tip Built-in technical protection & 8 starter glossaries
Web and plain-text translation automatically preserve common abbreviations like `API`, `SDK`, `JSON`, `HTML`, and `ChatGPT` (case-sensitive, so `myAPI` stays untouched), with custom entries taking priority. You can also add editable copies from **8 built-in glossaries** (AI & machine learning, software development, finance & reports, academic research, computer hardware, networking & cloud, mathematics, and product names kept original) without overwriting existing edits.
:::

## Extract from papers

Open an English PDF with a text layer or a saved webpage article in [Document translation](/en/guide/document-translation), then open its translation settings and choose **Find glossary candidates**:

1. FluentRead scans locally for defined abbreviations, full forms, and recurring proper names alongside their original sentences.
2. Candidates are sent to your current engine for suggested translations. Pick the terms to lock, adjust wording, and save them to a glossary.
3. Confirm to retranslate only the paragraphs affected by changed terms. Existing edits are replaced only after a request succeeds, and you can resume paused runs with **Resume glossary retranslation**.

## Scope & preview

- **Website, language, or document scope:** Set language direction and website filters in **Glossary settings**. Leave websites blank to apply everywhere; website-scoped glossaries do not apply to local documents without a URL. Documents and video captions can pick their own glossaries.
- **Conflict priority:** Longer overlapping phrases beat shorter terms. When multiple glossaries define the same term, the earlier one in **Glossary priority** wins. Case sensitivity is configurable per entry.
- **Local match preview:** Click **Match preview** after saving and paste sample text to inspect matched terms and counts offline—even with the master switch off.

## Import, export & data

- **Import & export:** Click **Import glossaries** to upload or paste **CSV, TSV, or JSON** (supports UTF-8, BOM-marked UTF-16, and GB18030) with a preview before confirming. Importing always creates a new glossary. Export as JSON (full settings) or CSV/TSV (spreadsheet editing); configuration backups also include glossaries.
- **Data handling:** Editing and matching run locally. Translation sends only protected text and matched term instructions—never your whole glossary.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/document-translation">Document translation →</a>
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/guide/privacy">Privacy policy →</a>
  </div>
</div>
