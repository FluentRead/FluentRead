import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkRawHexColors } from '../scripts/testing/check-staged-fast.mjs'

const root = resolve(__dirname, '..')
const read = (relPath: string) => readFileSync(resolve(root, relPath), 'utf8')

type Rgb = [number, number, number]

function parseHex(value: string): Rgb {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim())
  if (!match) throw new Error(`Expected 6-digit hex color, got: ${value}`)
  const n = Number.parseInt(match[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function luminance([r, g, b]: Rgb): number {
  const toLin = (c: number) => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b)
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(parseHex(a)), luminance(parseHex(b))].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

function blockTokens(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(selector)
  if (start < 0) return {}
  const open = css.indexOf('{', start)
  const close = css.indexOf('\n}', open)
  return Object.fromEntries(
    [...css.slice(open, close).matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
  )
}

describe('FluentRead Design System tokens & editorial guardrails', () => {
  const tokensCss = read('src/ui/styles/tokens.css')
  const light = blockTokens(tokensCss, ':root {\n  /* 品牌与核心操作色')
  const dark = blockTokens(tokensCss, ':root.dark {\n  --fr-color-brand:')
  const feedbackLight = blockTokens(tokensCss, ':root {\n  --fr-success:')
  const feedbackDark = blockTokens(tokensCss, ':root.dark {\n  --fr-menu-shadow:')

  it('declares complete semantic token scales for spacing, radius, typography, elevation, and motion', () => {
    for (const token of [
      '--fr-color-brand',
      '--fr-color-brand-action',
      '--fr-color-brand-action-hover',
      '--fr-color-brand-action-gradient',
      '--fr-color-brand-action-gradient-hover',
      '--fr-color-brand-strong',
      '--fr-color-canvas',
      '--fr-color-surface',
      '--fr-color-surface-soft',
      '--fr-color-ink',
      '--fr-color-muted',
      '--fr-color-line',
      '--fr-space-1',
      '--fr-space-4',
      '--fr-space-8',
      '--fr-radius-xs',
      '--fr-radius-sm',
      '--fr-radius-md',
      '--fr-radius-lg',
      '--fr-radius-full',
      '--fr-text-xs',
      '--fr-text-sm',
      '--fr-text-base',
      '--fr-text-md',
      '--fr-text-lg',
      '--fr-text-xl',
      '--fr-text-2xl',
      '--fr-shadow-xs',
      '--fr-shadow-brand-action',
      '--fr-shadow-brand-action-hover',
      '--fr-shadow-md',
      '--fr-shadow-lg',
      '--fr-ease-out',
      '--fr-ease-in-out',
      '--fr-duration-instant',
      '--fr-duration-fast',
      '--fr-duration-normal',
      '--fr-focus-ring',
    ]) {
      expect(light[token], `missing light token ${token}`).toBeTruthy()
    }
    for (const token of [
      '--fr-color-canvas',
      '--fr-color-surface',
      '--fr-color-surface-soft',
      '--fr-color-ink',
      '--fr-color-muted',
      '--fr-color-line',
      '--fr-color-brand-action',
      '--fr-color-brand-action-gradient',
      '--fr-color-brand-strong',
      '--fr-shadow-brand-action',
    ]) {
      expect(dark[token], `missing dark token ${token}`).toBeTruthy()
    }
    expect(feedbackLight['--fr-success-indicator']).toBeTruthy()
    expect(feedbackLight['--fr-success-indicator-ring']).toBeTruthy()
    expect(feedbackDark['--fr-success-indicator']).toBeTruthy()
    expect(feedbackDark['--fr-success-indicator-ring']).toBeTruthy()
    expect(feedbackLight['--fr-success-indicator']).not.toBe(feedbackLight['--fr-success'])
  })

  it('meets stratified WCAG 2.2 AA contrast ratios across default light and dark themes', () => {
    // Light theme: body & brand text strict AA >= 4.5:1; icons >= 3.0:1; primary CTA >= 3.5:1
    expect(contrast(light['--fr-color-ink'], light['--fr-color-surface'])).toBeGreaterThanOrEqual(10)
    expect(contrast(light['--fr-color-ink'], light['--fr-thumb-bg'])).toBeGreaterThanOrEqual(10)
    expect(contrast(light['--fr-color-muted'], light['--fr-color-surface'])).toBeGreaterThanOrEqual(4.5)
    expect(contrast(light['--fr-color-muted'], light['--fr-color-surface-soft'])).toBeGreaterThanOrEqual(4.5)
    expect(contrast(light['--fr-color-line'], light['--fr-color-surface-soft'])).toBeGreaterThanOrEqual(1.22)
    expect(contrast(light['--fr-color-brand-strong'], light['--fr-color-surface'])).toBeGreaterThanOrEqual(4.5)
    expect(contrast(light['--fr-color-brand-strong'], light['--fr-color-brand-soft'])).toBeGreaterThanOrEqual(4.5)
    expect(contrast(light['--fr-color-brand'], light['--fr-color-surface'])).toBeGreaterThanOrEqual(3.0)
    expect(contrast(light['--fr-color-brand'], light['--fr-color-brand-soft'])).toBeGreaterThanOrEqual(3.0)
    expect(contrast('#ffffff', light['--fr-color-brand-action'])).toBeGreaterThanOrEqual(4.5)

    // Dark theme
    expect(contrast(dark['--fr-color-ink'], dark['--fr-color-surface'])).toBeGreaterThanOrEqual(10)
    expect(contrast(dark['--fr-color-ink'], dark['--fr-thumb-bg'])).toBeGreaterThanOrEqual(10)
    expect(contrast(dark['--fr-color-muted'], dark['--fr-color-surface'])).toBeGreaterThanOrEqual(4.5)
    expect(contrast(dark['--fr-color-muted'], dark['--fr-color-surface-soft'])).toBeGreaterThanOrEqual(4.5)
    expect(contrast(dark['--fr-color-line'], dark['--fr-color-surface-soft'])).toBeGreaterThanOrEqual(1.35)
    expect(contrast(dark['--fr-color-brand-strong'], dark['--fr-color-surface'])).toBeGreaterThanOrEqual(4.5)
    expect(contrast(dark['--fr-color-brand'], dark['--fr-color-surface'])).toBeGreaterThanOrEqual(3.0)
    expect(contrast('#ffffff', dark['--fr-color-brand-action'])).toBeGreaterThanOrEqual(4.5)

    // Feedback text colors (strict AA >= 4.5:1)
    for (const kind of ['success', 'warning', 'danger', 'info']) {
      expect(contrast(feedbackLight[`--fr-${kind}`], light['--fr-color-surface'])).toBeGreaterThanOrEqual(4.5)
      expect(contrast(feedbackLight[`--fr-${kind}`], feedbackLight[`--fr-${kind}-soft`])).toBeGreaterThanOrEqual(4.5)
      expect(contrast(feedbackDark[`--fr-${kind}`], dark['--fr-color-surface'])).toBeGreaterThanOrEqual(4.5)
      expect(contrast(feedbackDark[`--fr-${kind}`], feedbackDark[`--fr-${kind}-soft`])).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('removes background radial blobs and logo halo shadows while keeping tokenized CTA & indicator accents', () => {
    const popupCss = read('src/app/popup/popup.css')
    const settingsCss = read('src/features/settings/ui/settings-page.css')
    const docCss = read('src/app/document-translation/document-page.css')
    const selectionTranslator = read('src/features/selection-translation/ui/SelectionTranslator.vue')
    const popupPreview = read('src/features/settings/ui/components/PopupPreview.vue')
    const floatingBall = read('src/features/floating-ball/ui/FloatingBall.vue')
    const progressPanel = read('src/features/full-page-translation/ui/TranslationProgressPanel.vue')

    expect(popupCss).not.toContain('linear-gradient(135deg, #f35482')
    expect(popupCss).not.toContain('radial-gradient(circle at 92% 0')
    expect(popupCss).not.toContain('box-shadow: 0 8px 18px rgba(239, 71, 118')
    expect(popupCss).toContain('var(--fr-color-brand-action-gradient')
    expect(popupCss).toContain('var(--fr-shadow-brand-action')
    expect(popupCss).toContain('var(--fr-success-indicator')
    expect(settingsCss).not.toContain('radial-gradient(ellipse at top left')
    expect(docCss).not.toContain('radial-gradient(circle at 91% 0')
    expect(docCss).toContain('var(--fr-color-brand-action-gradient')
    expect(selectionTranslator).not.toContain('linear-gradient(135deg, #f35482')
    expect(popupPreview).not.toContain('radial-gradient(')
    expect(floatingBall).toContain('--fr-surface: #171b24;')
    expect(progressPanel).toContain('rgba(23, 27, 36, 0.86)')
  })

  it('ships the runtime design token stylesheets (tokens.css and shadow-tokens.css)', () => {
    for (const relPath of [
      'src/ui/styles/tokens.css',
      'src/ui/styles/shadow-tokens.css',
    ]) {
      expect(existsSync(resolve(root, relPath)), `missing ${relPath}`).toBe(true)
    }
  })

  it('keeps shadow-tokens.css in 1:1 parity with tokens.css across light and dark modes', () => {
    const shadowCss = read('src/ui/styles/shadow-tokens.css')
    const shadowLight = blockTokens(shadowCss, ':host,')
    const shadowDark = blockTokens(shadowCss, ':host([data-theme="dark"]),')

    for (const token of [
      '--fr-color-brand',
      '--fr-color-brand-action',
      '--fr-color-brand-action-hover',
      '--fr-color-brand-strong',
      '--fr-color-brand-soft',
      '--fr-color-canvas',
      '--fr-color-surface',
      '--fr-color-surface-soft',
      '--fr-color-surface-hover',
      '--fr-border-subtle',
      '--fr-field-bg',
      '--fr-field-hover',
      '--fr-thumb-bg',
      '--fr-color-ink',
      '--fr-color-muted',
      '--fr-color-line',
      '--fr-color-line-strong',
      '--fr-shadow-ring',
      '--fr-shadow-sheet',
      '--fr-shadow-thumb',
      '--fr-radius-xs',
      '--fr-radius-sm',
      '--fr-radius-md',
      '--fr-radius-lg',
      '--fr-radius-full',
      '--fr-text-xs',
      '--fr-text-sm',
      '--fr-text-base',
      '--fr-text-md',
      '--fr-text-lg',
      '--fr-text-xl',
      '--fr-text-2xl',
      '--fr-ease-out',
      '--fr-ease-in-out',
      '--fr-duration-instant',
      '--fr-duration-fast',
      '--fr-duration-normal',
    ]) {
      expect(shadowLight[token], `shadow light mismatch on ${token}`).toBe(light[token])
    }

    for (const token of [
      '--fr-color-brand',
      '--fr-color-brand-action',
      '--fr-color-brand-action-hover',
      '--fr-color-brand-strong',
      '--fr-color-brand-soft',
      '--fr-color-canvas',
      '--fr-color-surface',
      '--fr-color-surface-soft',
      '--fr-color-surface-hover',
      '--fr-border-subtle',
      '--fr-field-bg',
      '--fr-field-hover',
      '--fr-thumb-bg',
      '--fr-color-ink',
      '--fr-color-muted',
      '--fr-color-line',
      '--fr-color-line-strong',
      '--fr-shadow-ring',
      '--fr-shadow-sheet',
      '--fr-shadow-thumb',
    ]) {
      expect(shadowDark[token], `shadow dark mismatch on ${token}`).toBe(dark[token])
    }

    expect(shadowLight['--fr-duration-instant']).toBe('120ms')
    expect(shadowLight['--fr-duration-fast']).toBe('160ms')
    expect(shadowLight['--fr-duration-normal']).toBe('220ms')
    expect(shadowLight['--fr-duration-base']).toBeUndefined()
    expect(shadowLight['--fr-duration-slow']).toBeUndefined()

    // shadow-tokens.css must be wired into runtime Shadow DOM foundation
    const shadowUiDefaults = read('src/app/content/shadowUiDefaults.ts')
    expect(shadowUiDefaults).toContain("shadow-tokens.css?inline")
    expect(shadowUiDefaults).toContain("configureShadowUiDefaults")
    const shadowUiVue = read('src/platform/shadow-ui/vue.ts')
    expect(shadowUiVue).toContain('${defaults.sharedTokensCss}')
  })

  it('enforces Phase 4 token alignment, typography floor (>=11px), and zero hover-jump regressions across Surfaces A-E', () => {
    const sub11OrFractionalFont = /font-size:\s*(?:[0-9]|10|[0-9]+\.[0-9]+)px\b/i
    const hoverJump = /transform:\s*translateY\(-[12]px\)/i

    for (const relPath of [
      'src/features/selection-translation/ui/selection-translator.css',
      'src/features/video-subtitle/ui/videoSentenceLearning.css',
      'src/features/image-translation/ui/manga-entry.css',
      'src/features/image-translation/ui/image-controls.css',
      'src/features/image-translation/ui/image-text-reader.css',
      'src/features/image-translation/ui/image-ocr-settings.css',
      'docs/.vitepress/theme/custom.css',
      'docs/.vitepress/theme/homepage.css',
      'docs/.vitepress/theme/diagrams/diagrams.css',
    ]) {
      const css = read(relPath)
      expect(css, `${relPath} must not contain <11px or fractional font sizes`).not.toMatch(sub11OrFractionalFont)
      expect(css, `${relPath} must not contain hover jump translateY(-1px/-2px)`).not.toMatch(hoverJump)
    }

    // Surface B: LocalMediaTranscriptionPanel must not fall back to Tailwind Blue/Red or dead tokens
    const localMedia = read('src/features/video-subtitle/local-media/LocalMediaTranscriptionPanel.vue')
    expect(localMedia).not.toContain('#2563eb')
    expect(localMedia).not.toContain('#dc2626')
    expect(localMedia).not.toContain('var(--fr-border')
    expect(localMedia).not.toContain('var(--fr-accent')
    expect(localMedia).not.toContain('var(--fr-surface-subtle')
    expect(localMedia).toContain('var(--fr-color-brand-action')

    // Surface B: videoSentenceLearning.css must self-define --fr-video-menu-* tokens for light DOM hosts
    const videoLearningCss = read('src/features/video-subtitle/ui/videoSentenceLearning.css')
    expect(videoLearningCss).toContain('#fluent-read-video-learning-panel {')
    expect(videoLearningCss).toContain('--fr-video-menu-surface: #1c2028;')
    expect(videoLearningCss).toContain('--fr-video-menu-text: #f1f3f7;')
    expect(videoLearningCss).toContain('--fr-video-menu-muted: #a5aebf;')
    expect(videoLearningCss).toContain('--fr-video-menu-brand: #f46590;')

    // Surface A: DictionaryCardTools dark theme must not inherit light --fr-color-surface
    const dictTools = read('src/features/selection-translation/ui/DictionaryCardTools.vue')
    const dictDarkBlock = blockTokens(dictTools, '.fr-dictionary-tools--dark {')
    expect(dictDarkBlock['--fr-dt-bg']).toBe('#1c2028')
    expect(dictDarkBlock['--fr-color-surface']).toBe('#1c2028')
    const selTranslator = read('src/features/selection-translation/ui/SelectionTranslator.vue')
    expect(selTranslator).toContain("'fr-dark-theme': isDarkTheme")

    // Surface B: videoSubtitleStyles must not retain drifted colors, <11px, or 650 weight
    const videoStyles = read('src/features/video-subtitle/content/videoSubtitleStyles.ts')
    expect(videoStyles).not.toMatch(sub11OrFractionalFont)
    expect(videoStyles).not.toContain('font-weight: 650')
    expect(videoStyles).not.toContain('#18181c')
    expect(videoStyles).not.toContain('#dc315f')
    expect(videoStyles).not.toContain('#ec4899')
    expect(videoStyles).not.toContain('transition: transform .3s ease')
    expect(videoStyles).not.toContain('border-radius: 16px')

    // Surface C: manga-entry & image-controls canonical tokens + dark actions + reduced-motion
    const mangaCss = read('src/features/image-translation/ui/manga-entry.css')
    expect(mangaCss).not.toMatch(/font-weight:\s*(?:550|560|570|580|590|620|650|680)\b/)
    expect(mangaCss).not.toContain('border-radius: 999px')
    expect(mangaCss).toContain('#1c2028')
    expect(mangaCss).toContain('#a5aebf')

    const imageControlsCss = read('src/features/image-translation/ui/image-controls.css')
    expect(imageControlsCss).not.toContain('#cbd5e1')
    expect(imageControlsCss).not.toContain('#171b24')
    expect(imageControlsCss).toContain('.fr-image-controls[data-theme=dark]:not([data-manga-actions=true]):not([data-phase=idle]) .fr-image-actions {')
    expect(imageControlsCss).toContain('.fr-image-controls:not([data-theme=light]):not([data-manga-actions=true]):not([data-phase=idle]) .fr-image-actions {')
    expect(imageControlsCss).not.toContain('.fr-image-controls[data-theme=dark]:not([data-manga-actions=true]) .fr-image-actions {')
    expect(imageControlsCss).not.toContain('.fr-image-controls:not([data-theme=light]):not([data-manga-actions=true]) .fr-image-actions {')
    expect(imageControlsCss).toContain('.fr-image-controls .fr-image-actions > button,.fr-image-controls .fluent-read-image-translation-button::before')

    // PopupApp onboarding scenario apply must send minimal patch only
    const popupApp = `${read('src/app/popup/PopupApp.vue')}\n${read('src/app/popup/PopupDonationOverlay.vue')}`
    expect(popupApp).toContain('await runtime.persistPatch(patch);')
    expect(popupApp).toContain('await persistConfigPatch(patch as Partial<PopupViewModelV1>);')

    // Surface D: AreaTranslator must eliminate fractional fonts and align dark semantic colors
    const areaVue = read('src/features/area-translation/ui/AreaTranslator.vue')
    expect(areaVue).not.toMatch(sub11OrFractionalFont)
    expect(areaVue).toContain('#ebca84')
    expect(areaVue).toContain('#f5a3b8')

    // Surface E: VitePress docs dark mode enabled and tokenized
    const docsConfig = read('docs/.vitepress/config.ts')
    const docsHeader = read('docs/.vitepress/theme/LandingHeader.vue')
    const docsCustomCss = read('docs/.vitepress/theme/custom.css')
    expect(docsConfig).toContain('appearance: true')
    expect(docsConfig).toContain('#14171c')
    expect(docsHeader).toContain('bv-theme-toggle')
    expect(docsCustomCss).not.toMatch(/:root,\s*\.dark\s*\{\s*color-scheme:\s*light/s)
    expect(docsCustomCss).toContain('.dark {\n  color-scheme: dark;')
    expect(docsCustomCss).toContain('--fr-docs-canvas: #14171c;')
  })

  it('enforces zero raw-hex warnings, typography/radius discipline, dark CTA contrast, focus-visible, and reduced-motion across reading surfaces', () => {
    const sub11OrFractionalFont = /font-size:\s*(?:[0-9]|10|[0-9]+\.[0-9]+)px\b/i
    const nonStandardWeight = /font-weight:\s*(?:550|650|750)\b/
    const legacyPillRadius = /border-radius:\s*999px\b/

    const governedUiFiles = [
      'src/features/vocabulary/ui/ReencounterPanel.vue',
      'src/features/personal-corrections/ui/PersonalCorrectionPanel.vue',
      'src/features/vocabulary/ui/VocabularyBook.vue',
      'src/features/vocabulary/ui/MaterialWorkspace.vue',
      'src/features/video-subtitle/ui/videoSentenceLearning.css',
      'src/features/selection-translation/ui/selection-translator.css',
      'src/features/selection-translation/ui/DictionaryCardTools.vue',
      'src/features/image-translation/ui/manga-entry.css',
      'src/features/image-translation/ui/image-controls.css',
      'src/features/image-translation/ui/image-text-reader.css',
      'src/features/image-translation/ui/image-ocr-settings.css',
      'src/features/image-translation/ui/MangaModelSettings.vue',
      'src/features/area-translation/ui/AreaTranslator.vue',
      'src/app/document-translation/document-page.css',
      'src/features/document-translation/ui/pdf-reader.css',
      'src/app/document-translation/components/DocumentConfigPopover.vue',
      'src/app/document-translation/PdfSourceEditor.vue',
      'src/features/document-translation/ui/ReadAlongBar.vue',
      'src/ui/components/UiSelectLite.vue',
    ]

    for (const relPath of governedUiFiles) {
      const source = read(relPath)
      expect(checkRawHexColors(relPath, source), `${relPath} must emit zero raw-hex warnings`).toEqual([])
      expect(source, `${relPath} must not contain <11px or fractional font sizes`).not.toMatch(sub11OrFractionalFont)
      expect(source, `${relPath} must not contain non-standard weights 550/650/750`).not.toMatch(nonStandardWeight)
      expect(source, `${relPath} must not use border-radius: 999px (use 9999px / --fr-radius-full)`).not.toMatch(legacyPillRadius)
      expect(source, `${relPath} must define prefers-reduced-motion`).toContain('prefers-reduced-motion')
      expect(source, `${relPath} must define :focus-visible styling`).toContain(':focus-visible')
    }

    const docFocusInheritedFiles = [
      'src/app/document-translation/DocumentLanding.vue',
      'src/app/document-translation/DocumentWorkspace.vue',
      'src/app/document-translation/components/DocumentActivityPill.vue',
      'src/app/document-translation/components/DocumentAppearancePopover.vue',
      'src/app/document-translation/components/DocumentExportMenu.vue',
      'src/app/document-translation/components/WorkspaceTopbar.vue',
      'src/features/document-translation/ui/PdfAnnotations.vue',
    ]

    for (const relPath of docFocusInheritedFiles) {
      const source = read(relPath)
      expect(checkRawHexColors(relPath, source), `${relPath} must emit zero raw-hex warnings`).toEqual([])
      expect(source, `${relPath} must not contain <11px or fractional font sizes`).not.toMatch(sub11OrFractionalFont)
      expect(source, `${relPath} must not contain non-standard weights 550/650/750`).not.toMatch(nonStandardWeight)
      expect(source, `${relPath} must not use border-radius: 999px (use 9999px / --fr-radius-full)`).not.toMatch(legacyPillRadius)
      expect(source, `${relPath} must define prefers-reduced-motion`).toContain('prefers-reduced-motion')
    }

    const glossarySelect = read('src/ui/components/GlossaryLibrarySelect.vue')
    expect(checkRawHexColors('src/ui/components/GlossaryLibrarySelect.vue', glossarySelect)).toEqual([])
    expect(glossarySelect).not.toMatch(sub11OrFractionalFont)
    expect(glossarySelect).not.toMatch(nonStandardWeight)
    expect(glossarySelect).not.toMatch(legacyPillRadius)
    expect(glossarySelect).toContain(':focus-visible')
    expect(glossarySelect).toContain('forced-colors: active')
    expect(glossarySelect).toContain('any-pointer: coarse')

    const docEditor = read('src/app/document-translation/DocumentSegmentEditor.vue')
    expect(checkRawHexColors('src/app/document-translation/DocumentSegmentEditor.vue', docEditor)).toEqual([])
    expect(docEditor).not.toMatch(sub11OrFractionalFont)
    expect(docEditor).not.toMatch(nonStandardWeight)
    expect(docEditor).not.toMatch(legacyPillRadius)
    expect(docEditor).toContain('font-variant-numeric: tabular-nums')
    expect(docEditor).toContain(':focus-visible')
    expect(docEditor).toContain('prefers-reduced-motion: reduce')

    // Canonical dark contrast tokens in ReencounterPanel & PersonalCorrectionPanel
    const reencounterVue = read('src/features/vocabulary/ui/ReencounterPanel.vue')
    expect(reencounterVue).toContain('--surface:#1c2028')
    expect(reencounterVue).toContain('--brand-strong:#ff85ab')
    expect(reencounterVue).toContain('--brand-action:#e6376b')
    expect(reencounterVue).toContain('--danger:#f5a3b8')

    const personalVue = read('src/features/personal-corrections/ui/PersonalCorrectionPanel.vue')
    expect(personalVue).toContain('--surface:#1c2028')
    expect(personalVue).toContain('--accent:#ff85ab')
    expect(personalVue).toContain('--accent-action:#e6376b')
    expect(personalVue).toContain('--danger:#f5a3b8')

    // Primary CTA contrast token (--fr-color-brand-action) & review-complete checkmark contrast in Vocabulary & Materials views
    const vocabToolbarVue = read('src/features/vocabulary/ui/VocabularyToolbar.vue')
    expect(vocabToolbarVue).toContain('background: var(--fr-color-brand-action)')
    expect(vocabToolbarVue).toContain('background: var(--fr-color-brand-action-hover)')
    const vocabReviewVue = read('src/features/vocabulary/ui/VocabularyReviewView.vue')
    expect(vocabReviewVue).toContain('background: var(--fr-color-brand-action)')
    expect(vocabReviewVue).toContain('background: var(--fr-color-brand-action-hover)')
    expect(vocabReviewVue).toMatch(/\.review-complete-icon\s*\{[^}]*color:\s*var\(--fr-success\);[^}]*background:\s*var\(--fr-success-soft\);/s)

    const materialDetailVue = read('src/features/vocabulary/ui/MaterialDetailPane.vue')
    expect(materialDetailVue).toContain('--fr-color-brand-action')
    expect(materialDetailVue).toContain('--fr-color-brand-action-hover')

    // Image loading overlay stays invariant white on dark stroke across light and dark modes
    const imageControlsCss = read('src/features/image-translation/ui/image-controls.css')
    expect(imageControlsCss).toContain('--fr-image-on-overlay:#ffffff;')
    expect(imageControlsCss).toContain('.fr-image-feedback[data-phase=loading] {')
    expect(imageControlsCss).toContain('color:var(--fr-image-on-overlay);')
    expect(imageControlsCss.match(/--fr-image-on-overlay\s*:/g)).toHaveLength(1)

    // Selection indicator splits :hover from :focus-visible (no focus ring on mouse hover)
    const selectionCss = read('src/features/selection-translation/ui/selection-translator.css')
    expect(selectionCss).not.toMatch(/\.fr-selection-indicator:hover,\s*\.fr-selection-indicator:focus-visible\s*\{[^}]*outline:/s)
    expect(selectionCss).toContain('.fr-word-meaning-toolbar button:focus-visible { outline: 2px solid var(--fr-card-focus); outline-offset: -2px; }')
    expect(selectionCss).toContain('.fr-text-copy-btn:focus-visible { outline: 2px solid var(--fr-card-focus); outline-offset: -2px; }')
    expect(selectionCss).toContain('.fr-text-audio-btn:focus-visible { outline: 2px solid var(--fr-card-focus); outline-offset: -2px; }')
  })

  it('keeps popup drawers, craft skin dots, dark primary buttons, tooltips, and previews aligned', () => {
    const popupCss = `${read('src/app/popup/popup.css')}\n${read('src/app/popup/popup-drawer.css')}`
    const popupApp = `${read('src/app/popup/PopupApp.vue')}\n${read('src/app/popup/PopupDonationOverlay.vue')}`
    const popupServices = read('src/app/popup/PopupServices.vue')
    const skinBaseCss = read('src/ui/styles/interface-skins/popup-skins-base.css')
    const skinPreview = read('src/features/settings/ui/components/InterfaceSkinPreview.vue')
    const layoutPreview = read('src/features/settings/ui/components/PopupLayoutPreview.vue')
    const settingsPageCss = read('src/features/settings/ui/settings-page.css')
    const edgeHub = read('src/features/settings/ui/EdgeAiResourceHub.vue')
    const serviceCfgCss = read('src/features/settings/ui/services/service-configuration.css')
    const docCss = read('src/app/document-translation/document-page.css')

    // Popup drawers match widened localized popup width (incl. Japanese)
    expect(popupCss).toContain('width: min(100vw, var(--fluentread-localized-popup-width, var(--interface-popup-width, 320px))) !important;')
    expect(popupCss).toContain(':root[data-interface-skin]:is(:lang(en), :lang(fr), :lang(ru), :lang(es), :lang(ja))')
    expect(popupCss).toContain(':root.dark :is(.interaction-preview, .area-translation-preview) kbd')
    expect(popupCss).toContain(':root.dark :is(.popup-brand-tooltip, .translation-tool-tooltip).el-popper')
    expect(popupApp).toContain("v-if=\"t('popup.donationWechat') !== 'WeChat Support'\"")
    expect(popupServices).not.toContain('.assignment-follow::after { content: "·";')

    // Craft skins distinguish inactive status dots from bright accent borders
    expect(skinBaseCss).toContain('.feature-card > i:not(.active)')
    expect(skinBaseCss).toContain('.site-rule-button:not(.enabled) > i:not(.site-rule-saving)')

    // Skin Studio and Menu Layout previews widen default skin cleanly for widened locales
    expect(skinPreview).not.toContain(':not([data-preview-kind="default"])')
    expect(layoutPreview).not.toContain(':not([data-preview-kind="default"])')
    expect(skinPreview).toContain(':lang(ja)')

    // Options filled Element Plus primary buttons use brand-action contrast token and dark poppers elevate
    expect(settingsPageCss).toContain('.settings-app .settings-card .el-button--primary:not(.is-plain, .is-text, .is-link)')
    expect(settingsPageCss).toContain('var(--fr-color-brand-action, var(--brand-strong))')
    expect(settingsPageCss).toContain(':root.dark .el-popper.is-light')

    // Edge AI Resource Hub puts Refresh inside SettingsGroup heading-extra, Service label keeps help icon inline, Document preset widens
    expect(edgeHub).toContain('<template #heading-extra>')
    expect(edgeHub).not.toContain('edge-hub-toolbar')
    expect(serviceCfgCss).toContain('.connection-field-label:has(> small)')
    expect(docCss).toContain('.landing-preset-langs { overflow: hidden; max-width: 240px;')

    // Round 3 Audit UX guardrails (A3UX-1, A3UX-2, A3UX-4, A3UX-5)
    const aiAssignNudge = read('src/features/settings/ui/services/ServiceAiAssignNudge.vue')
    const diagnosticNotice = read('src/features/self-help/ui/DiagnosticNotice.vue')
    expect(aiAssignNudge).toContain('background: var(--fr-color-brand-action, var(--brand-strong));')
    expect(aiAssignNudge).toContain('background: var(--fr-color-brand-action-hover, var(--brand-strong));')
    expect(diagnosticNotice).not.toContain('--fr-color-on-brand')
    expect(diagnosticNotice).toContain(':global(:root.dark) .fluentread-diagnostic .diagnostic-trigger')
    expect(popupCss).not.toContain('--fr-color-on-brand')
    expect(popupCss).toContain(':root.dark .popup-shell[data-interface-skin] .translate-action > .fluentread-diagnostic .diagnostic-trigger')
    expect(popupCss).not.toContain('.information-highlight-toggle')
    expect(popupApp).toContain("currentSiteExtensionDisabled ? t('informationHighlight.siteDisabled') : !currentSiteSupported || pageState.highlightSupported === false")
    expect(settingsPageCss).toContain('@media (any-pointer: coarse) {\n  .settings-app .sidebar .modified-summary-trigger {\n    min-height: 46px;')
    // Sidebar modified-settings footer trigger stays quiet and neutral at rest (no brand-colored frame or badge)
    expect(settingsPageCss).not.toContain('.modified-summary-trigger.has-changes {')
    expect(settingsPageCss).toContain('.settings-app .sidebar .modified-summary-trigger.has-changes .modified-summary-badge {\n  color: var(--fr-neutral-badge-ink, var(--muted));\n  background: var(--fr-neutral-badge-bg, var(--surface-soft));')

    // Unified crisp white settings card surface, hairline divider hierarchy, compact rose-anchored nav, and de-hazed Popup default skin
    const featureEnableCard = read('src/ui/components/FeatureEnableCard.vue')
    const settingsGroup = read('src/features/settings/ui/components/SettingsGroup.vue')
    const settingsItem = read('src/features/settings/ui/components/SettingsItem.vue')
    const settingsNavCss = read('src/features/settings/ui/components/settings-navigation.css')
    expect(featureEnableCard).not.toContain('.feature-enable-card.enabled {')
    expect(featureEnableCard).toContain('background: var(--fr-card-background, var(--surface));')
    expect(settingsGroup).toContain('background: var(--fr-card-background, var(--surface));')
    expect(settingsGroup).toContain('border: 1px solid var(--fr-card-border, var(--line));')
    expect(settingsGroup).toContain('background: var(--fr-border-subtle, var(--line));')
    expect(settingsItem).toContain('.settings-item:not(.disabled):hover { background: var(--fr-nav-hover, var(--fr-color-surface-hover)); }')
    expect(settingsNavCss).toContain('background: var(--fr-color-surface, var(--surface));')
    expect(settingsNavCss).toContain('background: var(--fr-color-brand-soft, var(--brand-soft));')
    expect(settingsPageCss).toContain('width: fit-content;')
    expect(popupCss).not.toContain('.popup-shell[data-interface-skin="default"] .section-translate-button {\n  border-color: transparent;\n  background: var(--fr-field-bg')
  })

  it('guards post-merge cross-PR UI fixes across craft skins, document pages, learning center, and selection tokens', () => {
    const skinBaseCss = read('src/ui/styles/interface-skins/popup-skins-base.css')
    const docLanding = read('src/app/document-translation/DocumentLanding.vue')
    const docWorkspace = read('src/app/document-translation/DocumentWorkspace.vue')
    const docTopbar = read('src/app/document-translation/components/WorkspaceTopbar.vue')
    const docCss = read('src/app/document-translation/document-page.css')
    const learningCenter = read('src/features/settings/ui/LearningCenter.vue')
    const selectionCss = read('src/features/selection-translation/ui/selection-translator.css')
    const selectionPageCss = read('src/app/selection/selection-page.css')

    // Layer 3 craft skins rebind PR #1781 tokens so always-dark and warm light drawers stay readable
    for (const token of [
      '--fr-border-subtle: color-mix(in srgb, var(--skin-line) 72%, transparent);',
      '--fr-card-border: var(--fr-border-subtle);',
      '--fr-field-bg: var(--skin-surface-soft);',
      '--fr-field-hover: var(--skin-surface-hover);',
      '--fr-nav-hover: color-mix(in srgb, var(--skin-ink) 5%, transparent);',
      '--fr-nav-picked: color-mix(in srgb, var(--skin-ink) 9%, transparent);',
    ]) {
      expect(skinBaseCss).toContain(token)
    }

    // DocumentLanding inset focus ring, semantic AA history badges, and V10 workspace responsive sidebar
    expect(docLanding).toContain('.doc-landing-drop:focus-visible{outline-offset:-3px}')
    expect(docLanding).toContain('.doc-landing-history-badge[data-tone="coral"]{background:var(--fr-color-brand-soft);color:var(--fr-color-brand-on-soft)}')
    expect(docLanding).toContain('.doc-landing-history-badge[data-tone="teal"]{background:var(--fr-info-soft);color:var(--fr-info)}')
    expect(docLanding).toContain('.doc-landing-history-badge[data-tone="violet"]{background:var(--fr-success-soft);color:var(--fr-success)}')
    expect(docWorkspace).toContain('.fr-doc-workspace-body {\n  position: relative;')
    expect(docWorkspace).toContain('.fr-doc-sidebar {\n    position: absolute;\n    top: 0;')
    expect(docCss).toContain('.doc-landing, .doc-landing-sheet, .pdf-menu-panel')
    expect(docCss).toContain('.fr-doc-topbar-icon-btn, .fr-doc-split-caret')
    expect(docCss).toContain('.document-app :is(.fr-doc-split-primary, .fr-doc-segmented-item){min-height:44px;}')
    expect(docCss).toContain('.document-app .fr-doc-split-cta{height:auto;}')

    // WorkspaceTopbar continuous split-CTA hover border and divider
    expect(docTopbar).toContain('.fr-doc-split-cta:is([data-emphasis="running"],[data-emphasis="secondary"]):has(> :is(.fr-doc-split-primary,.fr-doc-split-caret):hover:not(:disabled)) .fr-doc-split-divider{background:var(--fr-color-line-strong)}')

    // LearningCenter keeps all narrow-viewport tabs unclipped
    expect(learningCenter).toContain('.fr-learning-tab > :deep(svg) {\n    display: none;')

    // Selection Shadow DOM and standalone page align with PR #1781 dark tokens without stale light overrides
    expect(selectionCss).not.toContain('--fr-color-canvas: #f6f7fa;')
    expect(selectionCss).not.toContain('--fr-color-on-brand')
    expect(selectionCss).not.toContain('#2f3542')
    expect(selectionCss).not.toContain('#434b5c')
    expect(selectionCss).toContain('--fr-dark-line: #394152;')
    expect(selectionCss).toContain('--fr-color-muted: #b0b9ca;')
    expect(selectionCss).toContain('var(--fr-on-brand)')
    expect(selectionPageCss).toContain('--fr-color-line: #394152;')
    expect(selectionPageCss).toContain('--fr-color-line-strong: #525d73;')
  })
})
