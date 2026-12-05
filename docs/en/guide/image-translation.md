# Image & manga translation

Recognize text in webpage images and manga bubbles locally, inpaint the background, and render translations back in place with a copyable text panel. Manage under **Settings → Translation & Interaction → Image & Manga** or **toolbar popup → Image translation**.

<LiveDemo kind="image-live" en />

## Single images

1. Open **Settings → Translation & Interaction → Image & Manga** and turn on **Webpage image translation** (off by default).
2. Hover any webpage image for about 0.6 s and click the bottom-left translate icon, or right-click and choose **Translate image**.
3. Follow the first-use prompt to download local OCR models. Toggle **Original / Translated** anytime, or open the **Text panel** to copy lines.

::: tip Original pixels stay on your device
OCR and background inpainting run locally in your browser. Only recognized text is sent to your translation provider, and you can switch back to the original image anytime.
:::

## Continuous manga

On MANGA Plus, Pixiv, or self-hosted readers (`localhost` and LAN supported):

1. Confirm **Continuous manga translation** is enabled under **Settings → Translation & Interaction → Image & Manga** (on by default for adapted manga readers).
2. Click the floating manga button on a chapter page and confirm local model setup on first use.
3. The visible page translates first while upcoming pages prefetch automatically (default: 3 pages prefetched, 12 cached; configurable from `0–5`).

- **Hold to compare**: Press and hold the compare button to peek at raw artwork without pausing prefetch.
- **Manga text panel**: Search and copy translated lines; protected lines kept off the artwork are flagged separately.

## Local models

| Component | Size | Purpose |
| --- | --- | --- |
| PaddleOCR (default) | ~30 MB | Horizontal text, comic bubbles, and colorful typography |
| Tesseract (on demand) | Per language | Russian, Korean, Arabic, Hebrew, and vertical Japanese |
| LaMa inpainting | ~197 MB | Complex manga screentones and gradients (manga only) |

## Protection & resources

- **Artwork protection & typography**: Keeps brand names, standalone numbers, dates, and transparent cutouts intact while showing protected lines in the text panel. Supports Japanese furigana merging, angled text, vertical spines, RTL Arabic/Hebrew, and extended CJK glyphs.
- **Lightboxes & animated images**: Opening a translated image in a lightbox reuses the translation; animated GIFs resume animation as soon as you switch back to **Original**.
- **Model management & CORS**: Check status, import offline packs, or clear models under **Settings → Translation & Interaction → Image & Manga → Recognition resources**. Public cross-origin HTTPS images load without credentials; for images over 16 MiB or behind logins, use [Area crop](/en/guide/area-translation).

## Troubleshooting

| Issue | Fix |
| --- | --- |
| No icon on hover | Small avatars and video thumbnails are skipped; right-click **Translate image** or press <kbd>Shift</kbd> + <kbd>Z</kbd> |
| Restricted or login-only image | Use <kbd>Shift</kbd> + <kbd>Z</kbd> [Area crop](/en/guide/area-translation) on the visible frame |
| Browser feels sluggish | Switch **Local backend** to **CPU (WASM)** to skip WebGPU |
| Single manga page failed | Original artwork stays visible; hover bottom-left and click **Retry** |

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/area-translation">Area crop translation →</a>
    <a href="/en/config/translation-engines">Providers &amp; models →</a>
    <a href="/en/guide/document-translation">Document translation →</a>
  </div>
</div>
