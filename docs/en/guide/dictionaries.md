# Dictionaries & study cards

Import offline MDict, StarDict, DSL, or Yomitan dictionaries, add custom lookup APIs, and push cards directly to Anki. Open **Settings → Translation & Interaction → Selection translation → Dictionaries & study cards**.

<LiveDemo kind="selection-live" en />

## Offline dictionaries

Click **Import offline dictionary** and select all related files for a dictionary together:

| Format | Files to select |
| --- | --- |
| MDict | `.mdx` (optionally with `.mdd`, `.css`, and media files) |
| StarDict | `.ifo`, `.idx` (or `.idx.gz`), and `.dict` (or `.dict.dz` / `.dict.gz`) |
| DSL | UTF-8 or BOM UTF-16 `.dsl` (`.dsl.dz` / `.dsl.gz` supported) |
| Yomitan | ZIP archive containing `index.json` and `term_bank_*.json` |

- **Local indexing & limits**: Accepts up to 128 MiB selected (256 MiB expanded, 500,000 entries) indexed in a background Worker. Offline dictionaries stay in the current browser and are excluded from backups or exported recipes.
- **Safe original layout**: Expand **Original dictionary layout** to view HTML, CSS, and local media; scripts, forms, and external resources never run. Supports MDict 1.x / 2.x and `Encrypted=2` indexes (password-encrypted bodies and DRM are unsupported).

## Cards & AnkiConnect

Expand **Preview & export card** inside any selection card to check front and back fields, export **CSV / Markdown**, or push directly to Anki:

- **AnkiConnect setup**: Run Anki locally with the AnkiConnect add-on and enter an existing deck, note type, and field names (defaults: `Basic` / `Front` / `Back`). Loopback addresses only; never creates decks and prevents duplicates by default.
- **Template placeholders**: `{{word}}`, `{{phonetic}}`, `{{definition}}`, `{{example}}`, `{{audio}}`, `{{etymology}}`, `{{inflections}}`, `{{ai_explanation}}`, `{{context_sentence}}`, `{{source}}`, and `{{source_url}}`. Missing fields stay blank, and `ai_explanation` reuses a completed explanation without triggering a new AI call.

## Custom sources

### JSON API recipe

Click **Add source** and enter a lookup URL containing `{{word}}` (HTTPS, or HTTP on `localhost` / `127.0.0.1` / `[::1]`):

```text
https://api.dictionaryapi.dev/api/v2/entries/en/{{word}}
```

Map response fields with dot paths, numeric indexes, `[*]`, and optional leading `$`:

```text
Definition: [0].meanings[*].definitions[*].definition
Phonetic: [0].phonetic
Audio: [0].phonetics[0].audio
Example: [0].meanings[*].definitions[*].example
```

### JS & web sources

- **JavaScript recipe**: The background fetches your declared URL and passes `word` and JSON `data` to a sandboxed QuickJS script that returns a normalized JSON object, with no page, file, or network access inside the script.
- **Website source**: Enter a URL containing `{{word}}`. The card contacts the site only when you click **Load dictionary website** in a sandboxed iframe; if embedding is blocked, click **Open in new tab**.
- **Export recipes**: Exports sources, field paths, and scripts while stripping auth headers and offline dictionaries. Available in the browser extension (the userscript retains its standard online lookup flow).

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/deepseek-harness">Selection translation →</a>
    <a href="/en/guide/vocabulary-book">Learning center →</a>
    <a href="/en/guide/share-cards">Bilingual share cards →</a>
  </div>
</div>
