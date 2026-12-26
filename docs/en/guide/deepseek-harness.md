# Selection translation

Select any word or sentence for instant translation, dictionary phonetics, multi-source audio, and on-demand AI breakdowns (off by default). Enable from **toolbar popup → Selection translation** or **Settings → Translation & Interaction → Selection translation**.

<LiveDemo kind="selection-live" en />

## Quick start

1. Turn on **Selection translation** in the toolbar popup or **Settings → Translation & Interaction → Selection translation**.
2. Drag to highlight any word or sentence on a webpage, then click the **FluentRead** icon beside it.
3. Read original and translation together, click the speaker icon to listen, or use the top-right actions to save or build a share card.

::: tip Instant English lookup without AI
Highlighting an English word shows phonetics, definitions, and examples right away. Drag the title bar to move the card, resize from its edges, or press <kbd>Esc</kbd> to close.
:::

## Selecting editable text

Select text in a text input, textarea, rich-text editor or code editor and use your existing icon, direct translation, selection shortcut or context menu. Text controls translate only the selected substring. The card keeps its captured source after taking focus; editing that source discards stale results. Translation does not rewrite source content or editor attributes.

Explicit selections may cross editing blocks and include text marked `translate="no"` or `notranslate`. Password fields, disabled controls, buttons, hidden document content and extension UI remain excluded. An active hidden textarea used by an editor can supply explicitly selected text. When a valid selection has no text rectangle, the icon uses the end of the same mouse selection gesture.

The browser must expose a native text or text-control selection. Canvas-only text, closed components and child documents without an injected content script are not guaranteed to work.

## AI explanations

Enable **AI deep explanation** in selection settings and choose a model. Opening a card never consumes tokens—requests run only when you click a learning tab:

| Action | What it provides | Availability |
| --- | --- | --- |
| Understand | Core meaning, tone, and contextual references | Free Bilibili (basic) · General AI (full) |
| Structure | Visual clause roles and [sentence breakdown](/en/guide/sentence-analysis) | General AI (full) |
| Usage | Common collocations, idioms, and natural phrasing | Free Bilibili (basic) · General AI (full) |
| Practice | One quick reinforcement question from the sentence | General AI (full) |

- **Free trial**: Click **Free AI explanation** inside the card to try Understand and Usage via the free Bilibili service without changing your default provider.
- **Keyboard & citations**: Step through clause spans with <kbd>←</kbd> / <kbd>→</kbd>. Hover inline citation markers to verify against the original sentence.

## Read-aloud {#read-aloud-settings}

Play back original or translated text at `0.5×–2.0×` speed with pause and ±5 second skip controls:

| Source | Details |
| --- | --- |
| Online auto-fallback | Edge Neural TTS (free default), Youdao, Google TTS, and OpenAI / compatible TTS (Realtime API & `/v1/audio/speech`) |
| On-device offline TTS | Download a local voice model in your browser; check **Local only** to prevent online fallback |
| Browser system voice | Uses your operating system's built-in speech engine |

## Triggers & dictionaries

- **Trigger modes**: Pick **Show icon (default)**, **Small dot**, **Popup directly**, **Hover icon**, **Shortcut**, or **Context menu only**. Pair with [Two-point selection](/en/guide/custom-hotkey#two-point-selection) (<kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>S</kbd>) to select long passages by clicking start and end points.
- **Dictionaries & bidirectional**: **Auto** checks the built-in 3,000-word ECDICT first, silently loads the ~3.9 MB full local dictionary when needed, and falls back to online sources or [imported offline dictionaries](/en/guide/dictionaries). Turn on **Bidirectional Chinese ↔ English** for automatic reverse translation.
- **Privacy & history**: AI context is scoped strictly to the selection or current paragraph—never the whole page. Q&A history stays locally for 30 days in normal windows and is never saved in private windows.
- **Chat Completions compatibility**: Understand and the writing assistant inherit custom JSON body fields (`service_tier`, `reasoning_effort`) and automatically choose `max_completion_tokens` or `max_tokens` per endpoint rules.

## Troubleshooting

- **No icon after double-clicking a word**: Double-clicking a word or triple-clicking a paragraph does not trigger Selection translation by default, to prevent accidental activation. Hold the left mouse button and drag to select the text, or double-click the word and use the translation command in the context menu if enabled, or your configured selection shortcut. If your version offers **Trigger on double/triple-click** under **Settings → Translation & Interaction → Selection translation → Trigger & display** (v0.0.44 does not), enable it to trigger Selection translation when double-clicking words or triple-clicking paragraphs in non-editable page text.
- **"Invalid key or permission"**: Click **Configure provider** in the card, check credentials under **Settings → Basics → General settings → Service routing → Selection translation**, and retry.
- **"The translation matches the original"**: When the selection needs no translation (names, code, or already in the target language) or the service returns it unchanged, the card shows the original with this note instead of a generic failure. Click **Retry** or switch the translation service from the card toolbar.
- **Card closes when scrolling**: Turn off **Auto-close when resuming reading** in selection settings if you want the card to stay pinned while scrolling.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/sentence-analysis">Sentence structure →</a>
    <a href="/en/guide/dictionaries">Dictionaries &amp; cards →</a>
    <a href="/en/guide/vocabulary-book">Learning center →</a>
  </div>
</div>
