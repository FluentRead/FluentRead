# Area crop translation

Press <kbd>Shift</kbd> + <kbd>Z</kbd> and drag across any chart, poster, restricted image, or paused video frame for instant OCR translation (on by default). Manage under **toolbar popup → Image translation** or **Settings → Translation & Interaction → Image & Manga → Area translation**.

<LiveDemo kind="area-live" en />

## Quick start

1. Confirm area translation is enabled and choose a recognition mode in **toolbar popup → Image translation** or **Settings → Translation & Interaction → Image & Manga → Area translation**.
2. Press <kbd>Shift</kbd> + <kbd>Z</kbd> on any webpage and drag over the region you want to read.
3. Read the floating result card—drag to move, copy the translation, or expand the recognized text and cropped preview. Press <kbd>Esc</kbd> to close.

::: tip No need to capture again
Click **Re-select area** to tighten the crop, or switch providers and click **Retranslate** to reuse the same cropped image.
:::

## Recognition modes

| Mode | How it works & data boundary | Best for |
| --- | --- | --- |
| Prefer Vision AI (default) | Sends only your cropped box to a vision-capable model; falls back to local OCR if unsupported | Complex charts, tables, formulas, handwriting, or busy backgrounds |
| Local OCR | Runs OCR locally in your browser and sends only recognized text to your provider (shares packs with image translation) | Privacy-first cropping of clean printed text |

- **No full-screen uploads**: Vision AI receives only your cropped box, skips the translation cache, and discards the temporary image when you close the card.
- **AI text cleanup**: Optionally merges broken multi-column line wraps before translating.

## Shortcuts & prompts

- **Custom shortcut**: Rebind under **Settings → Translation & Interaction → Image & Manga → Area translation → Shortcut**. It automatically yields inside text inputs.
- **Vision capability detection**: Unknown models are probed once with a tiny locally generated random-character image (never your webpage screenshot). Results cache locally for 7 days, or can be overridden under **Settings → Basics → Translation services → Model preferences**.
- **Custom vision OCR prompt**: Edit the OCR prompt (for example, to preserve tables, math, or symbols) without affecting regular webpage translation.

## Troubleshooting

- **Missing OCR language pack**: Click **Download pack & retry** directly inside the card; your current crop is reused automatically.
- **Restricted pages**: Browser internal pages (`chrome://`) and DRM-protected videos cannot be captured due to browser security rules.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/image-translation">Image &amp; manga translation →</a>
    <a href="/en/guide/custom-hotkey">Shortcuts →</a>
    <a href="/en/config/translation-engines">Providers &amp; models →</a>
  </div>
</div>
