# Page & section translation

Read full foreign articles side by side, or target just the main body or comments. Trigger from the **toolbar popup** or press <kbd>Alt</kbd> + <kbd>T</kbd> (<kbd>Option</kbd> + <kbd>T</kbd> on Mac).

<LiveDemo kind="webpage-live" en />

## Full-page translation

1. Open any foreign webpage and click **FluentRead** in your toolbar, or press <kbd>Alt</kbd> + <kbd>T</kbd> (<kbd>Option</kbd> + <kbd>T</kbd> on Mac).
2. Confirm your **target language** and **Translation services** (defaults to **Free translation combo**), then click **Translate**.
3. Translations appear progressively as you scroll. Use the display icon in the popup card to switch between **Bilingual** and **Translation only** from cache with zero extra requests.
4. Click **Restore** or press the shortcut again anytime to return to the original text.

::: tip Readable font toggle (Aa)
When a site's font is thin or hard to scan, click **Aa** in the popup card footer to switch to your browser's default readable font. Click again to restore.
:::

## Section translation {#section-translation}

When a page is cluttered and you only want the article body, GitHub README, or comments:

1. Click **Section** beside **Translate** in the popup. You can also enable <kbd>Alt</kbd> + <kbd>R</kbd> (<kbd>Option</kbd> + <kbd>R</kbd> on Mac) under **Settings → Translation & Interaction → Web translation → Hover & section** (off by default).
2. Move your pointer to preview a block and click to lock, or drag across multiple paragraphs.
3. Fine-tune boundaries with <kbd>↑</kbd> / <kbd>↓</kbd> or the toolbar, then press <kbd>Enter</kbd> to translate. Press <kbd>Esc</kbd> or right-click to exit.

### Remembered areas

Check **Remember this section** after locking a block to **Remind me** or **Auto-translate** that region on future visits. Manage up to 100 saved rules under **Settings → Translation & Interaction → Web translation → Hover & section**.

## Academic papers

Supported academic sites show a one-click entry button directly on the page:

| Platform | Entry button | Behavior |
| --- | --- | --- |
| arXiv (HTML) | Bilingual translation (FluentRead) | Opens the official HTML paper in a new tab with TOC, math, and citations intact |
| PubMed Central | Bilingual translation (FluentRead) | Starts bilingual translation directly on the full-text page |
| Hugging Face / ACL / CVF / NeurIPS / arXiv PDF | Read PDF (FluentRead) | Opens the PDF directly in [Document translation](/en/guide/document-translation) |

## Context & glossaries

- **AI Context**: Turn this on under **Settings → Translation & Interaction → Web translation → Full page** with a supported AI model to pass the title, headings, and nearby paragraphs for better disambiguation. It is off by default; restore and re-translate to apply, and pair with AI multi-segment translation under **Full page → Advanced** for smoother flow.
- **Glossaries**: Enforce consistent terms or keep brand names intact with [Glossaries](/en/guide/glossary). Rules apply to both machine and AI providers.

## Retry & missed text

- **Retry failures**: Click any failed paragraph to retry, or open the **Progress panel** to jump to and retry all failed blocks without losing completed translations.
- **Skipped sections**: Scroll down first so viewport translation catches up; if text is still skipped, check [Site rules](/en/config/site-adaptation).
- **Text in images**: For charts, screenshots, or illustrations, use [Images & manga](/en/guide/image-translation) or [Area crop](/en/guide/area-translation).

## Reading aids & tuning

- **Personal edits**: Enable under **Settings → Translation & Interaction → Web translation → Reading assistance**, then hover any bilingual paragraph or press <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>E</kbd> to refine wording. Edits stay local per page or per project (up to 1,000 edits and 100 projects).
- **Floating button & menu**: Enable the edge floating button under **Settings → Translation & Interaction → Floating Button & Menu** (off by default) for one-click toggle and quick hide. Right-click menus also cover full-page, selection, and image translation.
- **Per-site rules**: Toggle **Always translate this website** or **Disable extension on this website** in the popup, or configure domains under **Settings → Rules & Tools → Website rules → Site preferences**.
- **Smart protection**: Code blocks, inputs, timestamps, numbers, and buttons stay untouched while target-language text is skipped automatically (when targeting Chinese, paragraphs with eight or more Han characters and no kana/hangul stay untranslated even with embedded English terms, commands, or links, while Simplified/Traditional conversion and passages containing separate English sentences still translate). Adjust sidebar translation, **Translate all nodes**, minimum length, eager characters, and long paragraph breaks under **Settings → Translation & Interaction → Web translation → Full page → Advanced**.
- **Translate only the selected source language**: To translate only one source language on a webpage, select a specific source language in the extension popup, then enable **Translate only the selected source language** under **Settings → Translation & Interaction → Web translation → Full page**. Page, section, and hover translation keep short or mixed text as written when its language cannot be confirmed.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/appearance">Appearance →</a>
    <a href="/en/guide/custom-hotkey">Shortcuts →</a>
    <a href="/en/config/site-adaptation">Site rules →</a>
  </div>
</div>
