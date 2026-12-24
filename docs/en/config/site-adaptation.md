# Site rules & reading area

Set auto-translate, translation-only, or disable rules per domain, or fix missed article text.

Quick toggles live in the popup. Full rules live under **Settings → Rules & Tools → Website rules** across three tabs: **Site preferences**, **Content rules**, and **Effective preview**.

<LiveDemo kind="site-rules-live" en />

## Rule priority

When multiple rules match the same page, FluentRead applies them from highest to lowest priority:

| Priority | Rule source | Behavior |
| --- | --- | --- |
| **1 (Highest)** | Disable extension | Restores originals and disables all features on the domain |
| **2** | Custom content rules | Applies your CSS selectors and `forceTranslate` overrides |
| **3** | Built-in site adapters | Protects UI controls and handles on sites like GitHub and X |
| **4** | General page detection | Progressively translates article paragraphs as you scroll |

## Site preferences {#always-translate-or-leave-a-site-untouched}

Toggle **Always translate this website** or **Disable extension on this website** in the popup, or manage all domains under **Rules & Tools → Website rules → Site preferences**:

| Preference | Effect |
| --- | --- |
| **Always translate** | Translates new pages on this domain automatically; manual restore stays original on the current tab |
| **Disable extension** | Restores originals and turns off all extension features (highest priority) |
| **Hide floating ball** | Hides only the floating ball while keeping popup actions and shortcuts active |
| **Translation only** | Hides original text on this domain only; applies immediately to translated paragraphs |

> Site preferences match by **registrable domain** (covering subdomains automatically) and ignore path and port.

## Missed content {#missing-article-text}

1. Refresh the page once after installing or updating the extension.
2. Scroll down—FluentRead translates progressively as paragraphs enter the viewport.
3. To include menus, sidebars, and buttons, turn on **Translate all nodes** under **Translation & Interaction → Web translation → Full page → Advanced**, then restore and translate again.
4. For text inside images, charts, or manga panels, use [Image & manga translation](/en/guide/image-translation) or [Area crop translation](/en/guide/area-translation).

::: info Built-in protection for popular sites
GitHub usernames and repository slugs, hashtags, X expand buttons, Twitch logins, and `@` mentions stay untranslated by default so site controls keep working.
:::

## Custom CSS rules {#still-not-matching-the-right-area}

Everyday reading rarely needs custom rules. If a site still misses article blocks or translates menus, open **Rules & Tools → Website rules → Content rules**, follow [Custom site rules](/en/guide/custom-site-rules), and verify the match order in **Effective preview**.

### Override notranslate {#a-section-is-blocked-by-no-translate-markers}

When a site wraps readable comments or prose in `translate="no"` or `.notranslate`, target that container with `forceTranslate` in the advanced JSON editor. Nested code blocks, inputs, and `protect` regions stay untouched:

```json
{
  "version": 1,
  "rules": [{
    "id": "itch-comments",
    "name": "itch.io comments",
    "match": {"hosts": ["*.itch.io"]},
    "forceTranslate": ["div[id^='game_comments_react_'][id*='_Game-Comments_']"],
    "content": [{"css": [".post_body", ".post_body p", ".post_body li"], "atomic": false}]
  }]
}
```

If CSS selectors are unfamiliar, share the public URL and a redacted screenshot in [GitHub Issues](https://github.com/FluentRead/FluentRead/issues). Full schema reference: [site-rule-pack JSON Schema](https://github.com/FluentRead/FluentRead/blob/main/docs/public/site-rule-pack.schema.json) and [TypeScript types](https://github.com/FluentRead/FluentRead/blob/main/src/core/site-adaptation/types.ts).

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/custom-site-rules">Custom site rules →</a>
    <a href="/en/guide/webpage-translation">Page & section translation →</a>
    <a href="/en/guide/faq">FAQ →</a>
  </div>
</div>
