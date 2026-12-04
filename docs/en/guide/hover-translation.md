# Hover paragraph translation

Point at any paragraph and press <kbd>Control</kbd> to translate it in place, then press again to restore. Enable under **toolbar popup → Hover translation**.

<LiveDemo kind="hover-live" en />

## Quick start

1. Open **toolbar popup → Hover translation** (or **Settings → Translation & Interaction → Web translation → Hover & section**) and verify that the toggle and default <kbd>Control</kbd> key are enabled.
2. Rest your pointer over any paragraph and press <kbd>Control</kbd>.
3. Hold <kbd>Control</kbd> while moving across nearby paragraphs to keep translating. Press <kbd>Control</kbd> again on a translated block to restore the original.

::: tip Yields while typing
Hover hotkeys automatically step aside inside text fields, comment boxes, and active IME composition so your typing is never interrupted.
:::

## Customizations

| Goal | Where to configure |
| --- | --- |
| Change trigger key or delay | Adjust under [Shortcuts](/en/guide/custom-hotkey); set delay to `0` for instant response |
| Copy hovered paragraph | Press <kbd>Alt</kbd> + <kbd>C</kbd> (<kbd>Option</kbd> + <kbd>C</kbd> on Mac, off by default); enable under **Settings → Translation & Interaction → Web translation → Reading assistance** and choose Original, Translation, or Both |
| Extra shortcut profiles | Configure up to 8 independent hover profiles with separate keys, languages, and providers |

## Troubleshooting

- **Single paragraph failed**: Click the inline error hint beside the paragraph to retry, or focus it and press <kbd>Enter</kbd>.
- **Skipped after scrolling or switching tabs**: Pending requests cancel when you scroll away or leave the tab—hover again and press <kbd>Control</kbd>.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/custom-hotkey">Shortcuts →</a>
    <a href="/en/guide/webpage-translation">Page &amp; section translation →</a>
    <a href="/en/config/translation-engines">Providers &amp; models →</a>
  </div>
</div>
