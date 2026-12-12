# Document translation

Read, annotate, and export 19 local formats (22 file extensions—PDF, EPUB, Office including native `.doc`/`.ppt`/`.xls`, LaTeX, subtitles) inside your browser. Open **toolbar popup → Document translation**, click **Read PDF** on academic paper pages, or paste an arXiv URL directly.

<LiveDemo kind="document-live" en />

## Quick start

1. Open **Document translation** from the toolbar popup and drop a local file, paste a public PDF / arXiv URL, or try a built-in sample.
2. Pick your **provider** and **target language** at the top, then click **Start translation**.
3. Translations stream from your current page onward. Switch **Original / Bilingual / Translation** or **Pause / Resume** anytime.

::: info Files stay on your device
All 19 formats (22 extensions) are parsed and exported locally in your browser. Only text segments go to your chosen provider—or stay 100% offline with local models.
:::

## Reader mode: extract a web article to translate it {#reader-mode}

Full-page translation has to preserve the host page structure, so it works paragraph by paragraph and often sends sidebars, tables of contents and subscribe buttons along. When you only want to read the article, open the [command palette](/en/guide/custom-hotkey) on the page and choose **Open this page in the reader**: the extension extracts the readable article (scripts and interactive elements removed) and opens it in the **Document translation** workspace, where it is translated as one article with bilingual reading, edits and export, free of the original site's layout.

- The article is saved as a **webpage article** with its source URL, so it can be reopened from Document History at your last reading position, with **View original webpage** under the title.
- Pages without a readable article (login walls, purely interactive apps or blank pages) do not open the workspace; the command is also unavailable when the extension is disabled on that site.
- The article is extracted and saved in your own browser and only sent to the translation service you choose when you start translating, exactly like local documents.

## Supported formats

Supports 19 formats (22 extensions) with tiered per-file size limits:

| Category | Formats | Limits & highlights |
| --- | --- | --- |
| PDF | `.pdf` | 300 MB; direct arXiv / public URL open, 64 KiB range-transport streaming, scanned OCR & embedded image OCR translation |
| Presentations | `.pptx`, `.ppt` | 250 MB; native legacy `.ppt` binary parsing, exports as modern `.pptx` to preserve layout |
| eBooks & Office | `.epub`, `.docx`, `.doc`, `.xlsx`, `.xls` | 150 MB; native legacy `.doc`/`.xls` parsing (OLE2/BIFF/RTF/WordML/HTML sniffing), exports as modern `.docx`/`.xlsx` |
| Academic & text | `.tex`, `.html`/`.htm`, `.md`/`.markdown`, `.txt` | 50 MB; compilable LaTeX protecting math & environments |
| Data tables | `.json`, `.csv`, `.tsv` | 50 MB; pick specific columns in CSV / TSV |
| Subtitles | `.srt`, `.vtt`, `.ass`/`.ssa`, `.lrc` | 50 MB; keeps timestamps & styling tags |

> Legacy `.doc`, `.ppt`, and `.xls` files are parsed natively right in the browser (including magic-byte sniffing for misnamed containers) and exported as modern `.docx`, `.pptx`, and `.xlsx` files to preserve formatting. Remove password encryption or DRM before importing protected legacy Office files.

## PDF views & notes {#what-are-the-limits-for-pdfs}

- **Original layout (default)**: Side-by-side bilingual mirror preserving page coordinates, equations, figures, and numbers. Hover long translations to expand.
- **Reflow reading**: Single-column bilingual flow with custom font size, line spacing, and Paper, Mint, or Dark themes.
- **Scanned & embedded image OCR**: Runs local OCR automatically on scanned pages with no text layer, and translates text inside embedded PDF charts and figures (on by default). Fix recognition errors with **Correct OCR text**.
- **Local annotations & export**: Highlight, underline, or add notes locally (up to 1,000 per file) and export a standard annotated PDF, or enable **Hypothesis** for collaborative notes.

## Export & batch {#edit-and-download}

1. **Review & edit**: Search or filter untranslated segments and polish any wording inline.
2. **Download**: Export **Bilingual** or **Translation only** (Original or Reflow for PDF). Local split-store IndexedDB history keeps up to 20 recent documents (300 MiB total pool, caching original files up to 100 MiB per file; files above 100 MiB retain lightweight translation metadata) across refreshes.

<details class="guide-details">
<summary>Large-file handling &amp; performance optimizations</summary>

- **On-demand PDF chunk loading**: Uses a 64 KiB Range Transport with a bounded 2-page prefetch pipeline so large PDFs are never cloned whole into the worker heap.
- **Zero-recompression archives &amp; tiered zip-bomb guards**: Supports ZIP64 and `STORE` passthrough for unchanged media entries while enforcing tiered text/media caps and compression-ratio checks.
- **Auto-paginated preview &amp; in-place patching**: Rich documents over 1,000 segments auto-paginate in the reader and patch only visible-page DOM nodes as translations stream in.
- **Split-store IndexedDB history**: Separates lightweight metadata and translations from original binary payloads so progress updates never rewrite large files; files over 100 MiB skip original payload caching with a reminder to download.

</details>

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
