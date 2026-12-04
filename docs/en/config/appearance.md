# Appearance & reading assistance

Customize translation styles, popup skins, loading animations, menu layout, and interface fonts under **Settings → Basics → Appearance**.

Switch presets below to compare styles live. Pick **Blur mask** and hover the translated line to preview the reveal effect.

<DocDiagram kind="appearance-styles" en />

## Five appearance panels

| Sub-panel | What you can customize |
| --- | --- |
| **Translation style** | 30+ built-in presets (default **Bold**), light/dark previews, color/size/weight/opacity tuning, and saved profiles |
| **Interface skin** | 16 popup skins across 4 series with fixed, random daily, or random-on-open modes |
| **Animation** | Choose loading animations shown while translating |
| **Menu layout** | Reorder or hide popup cards (hiding never disables features) and set sidebar scope (`tab` / `window`) |
| **Interface font** | 10 built-in font stacks; downloaded font packs cache locally and can be cleared individually |

## Translation styles

1. Open **Basics → Appearance → Translation style**.
2. Click any style card (default **Bold**) and compare legibility in **Light webpage** and **Dark webpage** previews.
3. Expand **Customize appearance** to fine-tune color, font size (`50%–250%`), weight, opacity, and bilingual order. Micro-adjustments apply immediately; switching presets applies on the next translation.

| Style family | Best for |
| --- | --- |
| **Plain text / Lines (Bold, Quote bar)** | Minimal noise for technical docs, papers, and long reads |
| **Markers / Adaptive cards** | Adapts to light and dark sections for fast scanning |
| **Blur / Spoiler mask** | Hides translations until hovered or focused—ideal for reading practice |

> Blur and spoiler masks reveal automatically on touch devices without hover, and decorative backgrounds are stripped when printing.

::: tip Readable font toggle (Aa)
When a site uses a thin or hard-to-read font, click **Aa** in the popup translation card to switch translations to your browser's default readable typeface across sites. Click again to restore.
:::

## Sentence highlight

**Bilingual sentence highlight** is on by default. Hover any sentence (including inline math) on a bilingual page to highlight the matching original and translated lines together with zero extra requests.

1. Open **Settings → Translation & Interaction → Web translation → Reading assistance** to adjust the toggle and style.
2. Pick from 8 built-in presets or save up to 12 custom profiles under **Sentence highlight style**. Choose **None** to turn it off while keeping custom settings. Active in bilingual mode only.

## Custom CSS

Write plain CSS property declarations (without selectors) directly under **Appearance → Translation style** or **Web translation → Reading assistance → Sentence highlight style**, then save for reuse.

**Custom translation CSS example:**

```css
color: rebeccapurple;
background: rgb(255, 248, 204);
font-size: 117%;
```

**Custom sentence highlight CSS example** (supports standard browser `::highlight` paint properties):

```css
background-color: rgba(255, 220, 100, 0.3);
text-decoration: underline wavy #9d4edd;
text-decoration-thickness: 2px;
```

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/information-highlight">Smart Highlighting →</a>
    <a href="/en/config/">Settings overview →</a>
    <a href="/en/guide/webpage-translation">Page & section translation →</a>
  </div>
</div>
