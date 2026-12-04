# Zotero literature translation

A standalone desktop plugin for **Zotero 7 and 8–10** that batch-translates text-layer PDFs, translates reader selections, and saves bilingual attachments or notes right into your library.

## Install plugin

### From Releases

1. Download `fluent-read-<version>-zotero.xpi` from [FluentRead GitHub Releases](https://github.com/FluentRead/FluentRead/releases).
2. In Zotero, open **Tools → Plugins → gear menu → Install Plugin From File** and select the XPI.
3. Open the FluentRead workspace to configure languages and your translation service.

### From source

Run `pnpm build:zotero` in the [FluentRead](https://github.com/FluentRead/FluentRead) repository root to build `integrations/zotero/dist/fluentread-zotero.xpi`. Test in a scratch library first.

## Engine & layout

Toolbar changes to source language, target language, and output format save automatically:

- **Microsoft Translator:** Ready out of the box with no API key, automatically falling back per segment if a batch response fails.
- **OpenAI-compatible services:** Enter a Chat Completions URL (root or exact custom path), model name, and API key. Remote endpoints require HTTPS; local models may use HTTP loopback (`localhost`, `127.0.0.1`, or `[::1]`). Includes key visibility toggle and **Test Connection**.
- **Thinking Effort:** Choose `Auto`, `Off`, `Low`, `Medium`, or `High` for reasoning models (`Auto` leaves request payloads untouched).
- **PDF Layout Mode:** Pick **Preserve Layout** (keeps page geometry, equations, and figures) or **Readable Reflow** (reflows paragraphs for long-form reading while preserving equations, tables, and figures).
- **Glossary:** One rule per line (up to 500 entries; `#` comments). Use `Source = Target` (or tab-separated) to lock wording, or `Source =` with an empty target to preserve terms (e.g. `BERT =`). All-caps 2–8 character acronyms (`LLM`, `BERT`, `CUDA`) match case-sensitively; regular terms match case-insensitively.
- **Output:** Choose bilingual or translation-only PDFs and whether finished files open automatically.

## Queue & selection

1. Select library items containing local PDFs—or PDF attachments directly—and queue them from the FluentRead menu.
2. Track progress in the workspace: pause, resume, retry, **Retry with Current Settings**, or delete single tasks, or use **Pause All / Resume All / Retry Failed / Clear Finished**. HTTP 401/403 auth errors automatically pause remaining tasks to avoid wasted quota.
3. Translated PDFs attach under the original item while keeping the original file and annotations intact; standalone PDFs stay in their original library and collections, and you can also save page-linked bilingual notes.
4. **Reader selection:** Highlight any passage in Zotero's PDF reader and click the FluentRead action for quick translation (reads lightweight metadata without parsing the whole PDF), with one-click **Copy** and **Save Bilingual Note**.

> Closing or disabling the plugin pauses active tasks until resumed. Changing language or provider affects new tasks only, and clearing history never deletes generated PDFs or notes.

## Limits & storage

- **Supported files:** Desktop Zotero (7–10) PDFs with a text layer. Fully scanned PDFs require OCR first; mixed PDFs translate text pages and keep scanned pages with a warning; encrypted PDFs stop during preflight before using quota. EPUB, web library, and mobile apps are not supported.
- **Local processing:** PDF parsing and export run locally. Only text segments and required prompts go to your provider—never full PDFs, with zero telemetry.
- **Local files & fonts:** Settings and queue state live under `fluentread/` in your Zotero profile, and keys live in local `credentials.json` with restrictive permissions (excluded from tasks, errors, and notes, though not OS-keychain encrypted). The first reflow or overflow export downloads ~5 MB of openly licensed fonts verified by size and SHA-256 and cached locally; font downloads carry no paper text or keys.

If saving fails, confirm your library is writable; if a PDF is missing, download it in Zotero first. Source and build details live in the [Zotero plugin directory](https://github.com/FluentRead/FluentRead/tree/main/integrations/zotero).

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/document-translation">Document translation →</a>
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/guide/glossary">Glossaries →</a>
  </div>
</div>
