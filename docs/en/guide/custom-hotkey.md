# Shortcuts & triggers

Open the Command Palette, translate pages, hover paragraphs, or crop screen areas without leaving the keyboard. Customize bindings under **Settings → Translation & Interaction**, **Settings → Basics → General settings**, or each popup card (<kbd>Alt</kbd> maps to <kbd>Option</kbd> on macOS).

<LiveDemo kind="hotkey-live" en />

## Customize keys {#where-to-change-them}

- **Command Palette**: Default <kbd>Alt</kbd> + <kbd>K</kbd> (<kbd>Option</kbd> + <kbd>K</kbd> on Mac, on by default). Manage under **Settings → Basics → General settings → Command palette** to search and trigger actions from anywhere.
- **Page, hover & section**: Record new combos under **Settings → Translation & Interaction → Web translation** or the matching popup card; conflicts are flagged automatically. Defaults: full page <kbd>Alt</kbd> + <kbd>T</kbd> (on), hover <kbd>Control</kbd> (on), section <kbd>Alt</kbd> + <kbd>R</kbd> (off), Smart Highlighting <kbd>Alt</kbd> + <kbd>H</kbd> (off), paragraph copy <kbd>Alt</kbd> + <kbd>C</kbd> (off).
- **Selection, writing, crop & captions**: Customize under **Settings → Translation & Interaction** in **Selection translation**, **Input & Writing** (writing assistant <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>W</kbd>), **Image & Manga → Area translation** (<kbd>Shift</kbd> + <kbd>Z</kbd>, on by default), and **Video Subtitles** (<kbd>Alt</kbd> + <kbd>M</kbd> mode switch, off by default).
- **Standalone window**: Assign a global shortcut for FluentRead on your browser's extension shortcuts page.

::: tip Never interrupts typing
Translation shortcuts automatically yield inside text fields, editors, and active IME composition so typing stays smooth.
:::

## Shortcut map

Switch between Windows / Linux and macOS layouts below:

<DocDiagram kind="shortcuts-board" en />

## Profiles & triggers

### Two-point selection {#two-point-selection}

Enable under **Settings → Translation & Interaction → Selection translation → Trigger & display**:

1. Press <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>S</kbd> (<kbd>Option</kbd> + <kbd>Shift</kbd> + <kbd>S</kbd> on Mac) to start two-point selection.
2. Click the start of a passage and then the end—no dragging needed across long or multi-column text. Press <kbd>Esc</kbd> to cancel.

### Extra profiles {#section-translation-and-extra-profiles}

Hover, full-page, and section translation each support up to 8 extra profiles with their own shortcut, provider, model, target language, and display mode. For example, bind <kbd>Alt</kbd> + <kbd>1</kbd> to **Free translation combo** for fast bilingual reading and <kbd>Alt</kbd> + <kbd>2</kbd> to an AI model for deep study. Unspecified fields inherit your default webpage provider; clearing a profile's model reverts to that provider's default model.

### Copy & trigger styles

- **Paragraph copy (off by default)**: Hover any paragraph and press <kbd>Alt</kbd> + <kbd>C</kbd> (<kbd>Option</kbd> + <kbd>C</kbd> on Mac) to copy it without affecting native <kbd>Ctrl</kbd> + <kbd>C</kbd>. Enable and choose the output format under **Settings → Translation & Interaction → Web translation → Reading assistance**:

| Copy mode | Copied content |
| --- | --- |
| Follow page display (default) | Copies bilingual or translation-only when translated; copies original if untranslated |
| Original / Translation / Both | Always copies the selected format |

- **Selection trigger styles**: Under **Settings → Translation & Interaction → Selection translation → Trigger & display**, pick Icon (default), Small dot, Direct popup, Hover icon, Shortcut only, or Context menu only.

## Troubleshooting {#not-working-or-conflicting}

1. Confirm the feature toggle is on and you are on a regular webpage (browser internal pages and web stores block extension scripts).
2. Make sure focus is outside a text field, editor, or active IME composition.
3. Rebind to another combo if it collides with your OS, input method, or site shortcuts.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/hover-translation">Hover paragraph translation →</a>
    <a href="/en/guide/webpage-translation">Page &amp; section translation →</a>
    <a href="/en/guide/deepseek-harness">Selection translation →</a>
  </div>
</div>
