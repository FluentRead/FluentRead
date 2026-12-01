# Zotero literature translation

FluentRead provides a standalone Zotero desktop plugin compatible with **Zotero 7 and Zotero 8–10**, automatically matching `Zotero.locale` for Chinese and English interfaces. It batch-translates PDFs, translates reader selections, and saves translated PDF attachments or page-linked bilingual notes back into your Zotero library. Install and configure it separately from the browser extension; keys are never shared.

## Install

### From GitHub Releases (recommended)

1. Download `fluent-read-<version>-zotero.xpi` from [FluentRead GitHub Releases](https://github.com/FluentRead/FluentRead/releases).
2. In Zotero, open **Tools → Plugins**, choose **Install Plugin From File** from the gear menu, and select the XPI file.
3. Open the FluentRead workspace to configure languages and your translation service.

### From source

To build locally, run `pnpm build:zotero` in the [FluentRead](https://github.com/FluentRead/FluentRead) repository root to generate `integrations/zotero/dist/fluentread-zotero.xpi`. Try the plugin in a test library first.

## Configure translation

Toolbar changes to source language, target language, and output format are automatically saved. Available options:

- **Microsoft Translator:** no API key required, with automatic single-segment fallback if a batch response is malformed.
- **OpenAI-compatible services:** enter a Chat Completions endpoint (root URL or exact custom path), model name, and API key. Remote endpoints require HTTPS; local models may use HTTP loopback addresses (`localhost`, `127.0.0.1`, `[::1]`). Settings include an **API key show/hide toggle** and a **Test Connection** button to verify configuration before parsing a PDF.
- **Thinking Effort:** choose `Auto`, `Off`, `Low`, `Medium`, or `High` for compatible reasoning models (`Auto` leaves the request body untouched).
- **PDF Layout Mode:** choose **Preserve Layout** (keeps original page layout) or **Readable Reflow** (reflows translated paragraphs while preserving equations, tables, and figures).
- **Glossary:** one rule per line (up to 500 entries; `#` lines are comments). Use `Source = Target` (or tab-separated) for fixed translations, or `Source =` with an empty target to keep terms untranslated (e.g. `BERT =`). Short all-caps acronyms (2–8 chars such as `LLM`, `BERT`, `CUDA`) match case-sensitively; regular terms match case-insensitively.
- **Output:** choose a bilingual or translation-only PDF and whether to open it automatically when finished.

Settings are stored independently from the browser extension; its keys are never read or synced.

## Translate and continue reading

1. Select library items with local PDFs, or PDF attachments directly, and add them to the queue from the FluentRead menu.
2. Track progress in the workspace. Documents run sequentially. Pause, resume, retry, **Retry with Current Settings**, or delete individual tasks, or use batch controls (**Pause All**, **Resume All**, **Retry Failed**, **Clear Finished**). If a service returns HTTP 401/403 authentication errors, remaining queued tasks pause automatically.
3. Each translated PDF is saved as a new attachment under the original item, preserving the original file and annotations. Standalone PDF results remain in the original library and collections. You can also save page-linked bilingual notes.

Closing or disabling the plugin pauses unfinished tasks; new requests start only when you resume. Changing language or service affects new tasks only, while existing tasks keep their captured settings. If the source PDF changes, create a new task. Clearing task records never deletes generated PDFs or notes.

For a short passage, select text in Zotero's PDF reader and click the FluentRead action. Selection translation uses lightweight metadata (without reading the entire PDF file), and supports one-click **Copy** and **Save Bilingual Note**.

## Files and data

- Supports desktop Zotero (7–10) and PDFs with a text layer. **Fully scanned PDFs** require OCR first. **Mixed PDFs** with occasional image/scanned pages translate the text pages and preserve scanned pages as-is with a non-blocking warning. **Encrypted PDFs** fail fast during preflight before spending translation tokens. EPUB, the web library, and mobile apps are unsupported.
- PDF parsing and export run locally. Translation sends only text and required prompt instructions to your chosen service, without uploading complete PDFs to FluentRead's cloud. No telemetry is collected.
- Settings and task progress live in `fluentread/` inside your Zotero profile. API keys are stored separately in local `credentials.json` with restrictive permissions and are excluded from tasks, error messages, and notes; this file is not encrypted by an OS keychain.
- The first reflow or overflow-page export may download about 5 MB of openly licensed fonts, verified by size and SHA-256 and cached locally for offline reuse. Font requests contain no paper text, translations, or keys.

If saving fails, verify that the library is writable. If a PDF is missing, download or locate the attachment in Zotero first. See the [Zotero plugin directory](https://github.com/FluentRead/FluentRead/tree/main/integrations/zotero) for source and build details.
