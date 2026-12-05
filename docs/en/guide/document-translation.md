# Document translation

Read, annotate, and export 16 local formats (19 file extensions—PDF, EPUB, Office, LaTeX, subtitles) inside your browser. Open **toolbar popup → Document translation**, click **Read PDF** on academic paper pages, or paste an arXiv URL directly.

<LiveDemo kind="document-live" en />

## Quick start

1. Open **Document translation** from the toolbar popup and drop a local file, paste a public PDF / arXiv URL, or try a built-in sample.
2. Pick your **provider** and **target language** at the top, then click **Start translation**.
3. Translations stream from your current page onward. Switch **Original / Bilingual / Translation** or **Pause / Resume** anytime.

::: info Files stay on your device
All 16 formats (19 extensions) are parsed and exported locally in your browser. Only text segments go to your chosen provider—or stay 100% offline with local models.
:::

## Supported formats

Supports 16 formats (19 extensions):

| Category | Formats | Limits & highlights |
| --- | --- | --- |
| PDF | `.pdf` | 50 MB; direct arXiv / public URL open, scanned OCR & embedded image OCR translation |
| eBooks & Office | `.epub`, `.docx`, `.pptx`, `.xlsx` | PPTX 50 MB, others 10 MB; preserves layout, tables & formulas |
| Academic & text | `.tex`, `.html`/`.htm`, `.md`/`.markdown`, `.txt` | 10 MB; compilable LaTeX protecting math & environments |
| Data tables | `.json`, `.csv`, `.tsv` | 10 MB; pick specific columns in CSV / TSV |
| Subtitles | `.srt`, `.vtt`, `.ass`/`.ssa`, `.lrc` | 10 MB; keeps timestamps & styling tags |

> Convert legacy `.doc`, `.ppt`, or `.xls` files to `.docx`, `.pptx`, or `.xlsx` before importing.

## PDF views & notes {#what-are-the-limits-for-pdfs}

- **Original layout (default)**: Side-by-side bilingual mirror preserving page coordinates, equations, figures, and numbers. Hover long translations to expand.
- **Reflow reading**: Single-column bilingual flow with custom font size, line spacing, and Paper, Mint, or Dark themes.
- **Scanned & embedded image OCR**: Runs local OCR automatically on scanned pages with no text layer, and translates text inside embedded PDF charts and figures (on by default). Fix recognition errors with **Correct OCR text**.
- **Local annotations & export**: Highlight, underline, or add notes locally (up to 1,000 per file) and export a standard annotated PDF, or enable **Hypothesis** for collaborative notes.

## Export & batch {#edit-and-download}

1. **Review & edit**: Search or filter untranslated segments and polish any wording inline.
2. **Download**: Export **Bilingual** or **Translation only** (Original or Reflow for PDF). Local history keeps up to 20 recent documents (80 MiB total) across refreshes.

### Batch queue {#batch-translation}

Drop multiple files at once or use **Files → Add files**, click **Translate remaining**, and export finished results as a single **ZIP**.

### Reading materials {#save-materials-and-keep-reading}

Click **Add to reading materials** to sync progress with the [Learning center](/en/guide/vocabulary-book) and jump straight back to your last page next time.

### Obsidian plugin {#translate-in-obsidian}

Follow the [experimental Obsidian integration](https://github.com/FluentRead/FluentRead/tree/main/integrations/obsidian) to generate side-by-side bilingual Markdown and PDF notes in Obsidian.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/glossary">Glossaries →</a>
    <a href="/en/config/translation-engines">Providers &amp; models →</a>
    <a href="/en/guide/vocabulary-book">Learning center →</a>
  </div>
</div>
