# Smart Highlighting

Highlight keywords or high-information terms on-device to skim long articles faster without layout shift (off by default). Configure under **Settings → Translation & Interaction → Web translation → Reading assistance → Smart Highlighting**, and toggle with <kbd>Alt</kbd> + <kbd>H</kbd> (<kbd>Option</kbd> + <kbd>H</kbd> on Mac) once enabled.

<LiveDemo kind="highlight-live" en />

::: info Smart Highlighting vs. Bilingual Sentence Highlight
**Smart Highlighting** analyzes text locally to mark key terms for faster scanning; **Bilingual Sentence Highlight** lights up matching original and translated sentences on hover (see [Appearance](/en/config/appearance)). Both work independently.
:::

## Quick start

1. Open **Settings → Translation & Interaction → Web translation → Reading assistance → Smart Highlighting**, pick an analysis mode and style, and compare **Highlighted / Original** in the live preview.
2. Enable the shortcut, then press <kbd>Alt</kbd> + <kbd>H</kbd> (<kbd>Option</kbd> + <kbd>H</kbd> on Mac) on any article to toggle marks for that page. Shortcut-only marks clear on refresh or navigation.
3. To highlight articles automatically, turn on **Highlight every page automatically**. The FluentRead PDF reader follows this setting as well (scanned PDFs without a text layer cannot be highlighted).

- **Click to look up**: Turn on **Click highlighted words to translate** (alongside [Selection translation](/en/guide/deepseek-harness)) to open the selection card whenever you click a highlighted word.

## Analysis modes

| Mode | Best for | Model download |
| --- | --- | --- |
| Keywords (recommended) | Spotting topic terms, names, and rarer words immediately | None |
| Surprisal | Surfacing words that are harder to predict in context | Qwen2.5 0.5B Base (~490 MB, confirmation required) |

Both modes analyze text locally in your browser—webpage text is never uploaded to model hosts or cloud services.

::: tip How to read Surprisal scores
A high surprisal score only means the model found a word harder to predict—it does not establish importance or correctness. Names, rare terms, and typos can all light up, while unmarked negations and conditions still matter.
:::

## Styles & local model

- **Styles & exclusions**: Choose **Gradient (default)**, **Soft background**, or **Underline**, and tune density, color, and intensity. Visible paragraphs process first; code, forms, equations, and navigation are excluded automatically.
- **Model downloads & fallback**: **Surprisal** downloads only after you click **Download model** and confirm, supports resuming interrupted downloads, and can be deleted anytime. If a device cannot run the local model, the page falls back to **Keywords** and explains why without uploading page text.
- **Attribution**: Inspired by [InfoLens](https://github.com/dqy08/InfoLens/tree/205c45b8fac0b2ded7f8aac764fcba5f6b0719db), implemented independently inside FluentRead.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/deepseek-harness">Selection translation →</a>
    <a href="/en/config/appearance">Appearance →</a>
    <a href="/en/guide/document-translation">Document translation →</a>
  </div>
</div>
