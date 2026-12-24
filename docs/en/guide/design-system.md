---
title: Design system & component previews
description: Explore FluentRead colors, typography, and live Vue components across themes, skins, and viewports.
---

# Design system & component previews

Explore FluentRead's colors, typography, and real Vue controls across Light, Dark, and 16 interface skins (4 series) in our static Storybook explorer. It runs locally with zero access to your extension settings.

<a class="bv-button bv-primary" href="/storybook/?path=/docs/foundations-colors--docs" target="_blank" rel="noopener noreferrer">Open the component explorer →</a>

::: tip Powered by the exact live components and tokens
**Settings → Basics → Appearance** inside the extension shares the exact Vue components and CSS variables from `src/ui/components/` and `src/ui/styles/tokens.css` shown in Storybook.
:::

## Using the explorer

1. Pick a section or component in the sidebar to view docs or individual stories.
2. Switch Light/Dark themes, skins, or component locale in the toolbar (story descriptions stay in their original language).
3. Adjust disabled states, icon sizes, or progress values in **Controls**.
4. Switch between Popup, Mobile, and Desktop viewports to inspect wrapping, keyboard focus, and live behavior.

| Section | Contents |
| --- | --- |
| **Overview** | Introduction to the component explorer |
| **Foundations** | Theme colors, text contrast, typography, radii, and elevation tokens |
| **UI** | Selects, switches, collapsible cards, progress bars, icons, buttons, and dialogs |
| **Examples** | Real settings-card compositions covering long copy and narrow viewports |

> Note: Previews never read or change extension settings, call translation providers, or download models or fonts; missing fonts fall back to system fonts.

## Contributing to UI

Install dependencies and launch Storybook locally from the repository root (defaults to `http://127.0.0.1:6006`):

```sh
pnpm install --frozen-lockfile
pnpm storybook
```

Stories and config live in `docs/development/storybook/`, reusing live components from `src/ui/components/` and styles from `src/ui/styles/`.

### Cards & hierarchy

- Start settings pages directly with navigation or content; the sidebar, narrow-screen category, and accessible heading supply the page title.
- Reuse `SettingsGroup`, `SettingsItem`, and `SettingsDisclosure` from `src/features/settings/ui/components/` and tokens from `src/ui/styles/tokens.css`.
- Keep everyday settings expanded; collapse secondary controls while showing setup or error states in the summary, and preserve drafts when collapsed.
- Group titles with descriptions, keep one primary action per area, and place technical notes in help entries.
- Follow the **minimalist density and icon-first guidance** in `DESIGN.md`: remove duplicate explanations and secondary subtitles, hide unavailable downstream controls in prerequisite states, prefer icons, subtle motion, and tooltips for status/mechanics, and tuck low-frequency or developer options into compact icon popovers or single-line disclosures.
- Task dialogs and confirmations share `src/ui/styles/dialogs.css`: scrollable body, persistent footer actions, and Cancel always cancels.
- Wrap standalone controls in `fr-settings-controls` with `settings-controls.css` for consistent switch sizes, touch targets, and focus rings.
- Verify dark mode, narrow viewports, long copy, keyboard focus, and collapsed/reopened drafts before submitting.

### Build & verify

```sh
pnpm storybook:typecheck
pnpm docs:build:site
pnpm storybook:check
pnpm docs:check
pnpm docs:preview
```

`docs:build:site` bundles Storybook into the `storybook/` subdirectory of the docs build, matching the exact static artifact deployed to GitHub Pages.

## References

All components and styles are built independently with FluentRead's Vue, Element Plus, and Vite stack. See [Storybook for Vue & Vite](https://storybook.js.org/docs/get-started/frameworks/vue3-vite) for tooling docs.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/appearance">Appearance & reading assistance →</a>
    <a href="/en/config/">Settings overview →</a>
    <a href="/en/guide/support">Support FluentRead →</a>
  </div>
</div>
