# Smart Highlighting

Highlight key concepts and high-information terms on-device with a pure-local cross-paragraph TF-IDF engine—zero downloads, instant activation, and zero layout shift (off by default). Configure under **Settings → Translation & Interaction → Web translation → Reading assistance → Smart Highlighting**, and toggle with <kbd>Alt</kbd> + <kbd>H</kbd> (<kbd>Option</kbd> + <kbd>H</kbd> on Mac) once enabled.

<LiveDemo kind="highlight-live" en />

::: info Smart Highlighting vs. Bilingual Sentence Highlight
**Smart Highlighting** analyzes text locally to mark key terms for faster scanning; **Bilingual Sentence Highlight** lights up matching original and translated sentences on hover (see [Appearance](/en/config/appearance)). Both work independently.
:::

## Quick start

1. Open **Settings → Translation & Interaction → Web translation → Reading assistance → Smart Highlighting**, adjust density, palette, intensity, and style, and test both **Light / Dark** surfaces and **Highlighted / Original** views in the live preview.
2. Enable the shortcut, then press <kbd>Alt</kbd> + <kbd>H</kbd> (<kbd>Option</kbd> + <kbd>H</kbd> on Mac) or use the Command Palette on any article to toggle marks for that page. Shortcut-only marks clear on refresh or navigation.
3. To highlight articles automatically, turn on **Highlight every page automatically**. The FluentRead PDF reader follows this setting and seeds full-document statistics upfront so page 1 immediately benefits from document-wide IDF (scanned PDFs without a text layer cannot be highlighted).

- **Click to look up**: Turn on **Click highlighted words to translate** (alongside [Selection translation](/en/guide/deepseek-harness)) to open the selection card whenever you click a highlighted word.

## How it works: pure-local cross-paragraph TF-IDF

Smart Highlighting runs synchronously inside your browser with **0 MB of downloads, 100% offline execution, and zero text uploads**:

- **Cross-paragraph IDF**: Tracks document frequency across paragraphs in the active reading band (or across the entire PDF). Generic framing words repeated in every paragraph automatically fade, while paragraph-unique concepts stand out.
- **Lexical rarity & structural cues**: Combines Han/Kana/Latin word rarity with cues for numbers and metrics, acronyms, camelCase technical terms, quoted or parenthetical terms, and lead-sentence context.
- **Document-calibrated gradient**: Calibrates heatmap intensity against the document's overall information ceiling so low-information filler paragraphs are not over-emphasized.

::: tip How to read highlight intensity
Highlight depth reflects how distinctive a term is within the passage to serve as a visual anchor—it does not establish importance or factual correctness. Unmarked negations, qualifiers, and conditions still matter.
:::

## Appearance & readability

- **Styles & light/dark contrast**: Choose **Gradient (default)**, **Soft background**, or **Underline** across six palettes, with adjustable density and intensity. Opacity automatically adapts on dark web pages and PDF Night/OLED themes to keep all levels distinct and legible.
- **Non-invasive rendering & exclusions**: Uses the native CSS Custom Highlight API so original DOM nodes and text stay untouched. Visible paragraphs process first; code, forms, equations, and navigation are excluded automatically.
- **Attribution**: Heatmap visual reading cues were inspired by [InfoLens](https://github.com/dqy08/InfoLens/tree/205c45b8fac0b2ded7f8aac764fcba5f6b0719db), implemented independently inside FluentRead with a pure-local cross-paragraph TF-IDF engine.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/deepseek-harness">Selection translation →</a>
    <a href="/en/config/appearance">Appearance →</a>
    <a href="/en/guide/document-translation">Document translation →</a>
  </div>
</div>
