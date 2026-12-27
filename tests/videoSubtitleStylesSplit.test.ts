import {createHash} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {buildVideoSubtitleStyleText, type VideoSubtitleStyleTokens} from '@/src/features/video-subtitle/content/videoSubtitleStyles';

const SAMPLE_TOKENS: VideoSubtitleStyleTokens = {
  aiCaptionContainerId: 'fr-ai-cap',
  captionSegmentClass: 'fr-cap-seg',
  translationLayerId: 'fr-trans-layer',
  subtitleScrollHostId: 'fr-scroll-host',
  subtitlePanelId: 'fr-sub-panel',
  subtitlePanelActiveClass: 'is-active',
  translationOverlayId: 'fr-trans-overlay',
  normalizedCaptionOverlayId: 'fr-norm-overlay',
  readingOverlayId: 'fr-read-overlay',
  displayTranslationOnlyClass: 'fr-trans-only',
  karaokeUnitClass: 'fr-k-unit',
  karaokeStateAttribute: 'data-fr-k-state',
  karaokeTextAttribute: 'data-fr-k-text',
  karaokeFillProperty: '--fr-k-fill',
  normalizedCaptionActiveClass: 'fr-norm-active',
  displayOriginalOnlyClass: 'fr-orig-only',
  displayHiddenClass: 'fr-hidden',
  nativeCaptionHiddenClass: 'fr-native-hidden',
  normalizedCaptionClass: 'fr-norm-cap',
  nativeCueHiddenClass: 'fr-cue-hidden',
  translationButtonId: 'fr-trans-btn',
  playerProgressAttribute: 'data-fr-progress',
  translationActiveClass: 'fr-active',
  playerStatusAttribute: 'data-fr-status',
  fallbackControlsClass: 'fr-fallback-ctrl',
  playerHostClass: 'fr-player-host',
  playerActiveAttribute: 'data-fr-player-active',
  fallbackVisibleAttribute: 'data-fr-fallback-visible',
  translationMenuId: 'fr-trans-menu',
};

describe('videoSubtitleStyles split byte identity', () => {
  it('assembles all four CSS submodules into byte-identical stylesheet output', () => {
    const css = buildVideoSubtitleStyleText(SAMPLE_TOKENS);
    const digest = createHash('sha256').update(css, 'utf8').digest('hex');
    expect(css).toContain('#fr-ai-cap');
    expect(css).toContain('#fr-trans-menu');
    expect(css).toContain('--fr-k-fill');
    expect(css.includes('${')).toBe(false);
    expect(digest).toBe('3cd8576da730af34f2da1b2a39f47df3e897200c3ac9fb517017c0d54b18b66e');
  });

  it('uses a balanced 2x2 grid for local ASR model options while keeping 3 columns for downloads', () => {
    const css = buildVideoSubtitleStyleText(SAMPLE_TOKENS);
    expect(css).toMatch(/#fr-trans-menu \.fluent-read-video-model-options\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\) !important;/s);
    expect(css).toMatch(/#fr-trans-menu \.fluent-read-video-menu-downloads\s*\{[^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\) !important;/s);
  });

  it('renders borderless white line-art player button states with accessible focus, reduced-motion, and forced-colors rules', () => {
    const css = buildVideoSubtitleStyleText(SAMPLE_TOKENS);

    expect(css).toMatch(/#fr-trans-btn\s*\{[^}]*width:\s*38px !important;[^}]*height:\s*38px !important;[^}]*border-radius:\s*9999px !important;[^}]*opacity:\s*\.85 !important;[^}]*transition:\s*opacity 150ms cubic-bezier\(0\.23, 1, 0\.32, 1\), background-color 150ms cubic-bezier\(0\.23, 1, 0\.32, 1\), color 150ms cubic-bezier\(0\.23, 1, 0\.32, 1\) !important;/s);
    expect(css).toMatch(/#fr-trans-btn::before\s*\{[^}]*width:\s*14px !important;[^}]*height:\s*2px !important;[^}]*background:\s*#ef4776 !important;[^}]*opacity:\s*0 !important;/s);
    expect(css).toMatch(/#fr-trans-btn\.fr-active\s*\{\s*opacity:\s*1 !important;\s*\}/);
    expect(css).toMatch(/#fr-trans-btn\.fr-active::before\s*\{\s*opacity:\s*1 !important;\s*transform:\s*translateX\(-50%\) scaleX\(1\) !important;\s*\}/);
    expect(css).toContain('#fr-trans-btn:is(:hover, :focus-visible, [aria-expanded="true"]),\n#fr-trans-btn.fr-active:is(:hover, :focus-visible, [aria-expanded="true"]) {\nopacity: 1 !important;\nbackground: rgba(255, 255, 255, .16) !important;\n}');
    expect(css).toMatch(/#fr-trans-btn:focus-visible\s*\{\s*outline:\s*2px solid rgba\(255, 255, 255, \.9\) !important;\s*outline-offset:\s*-2px !important;\s*\}/);
    expect(css).not.toMatch(/#fr-trans-btn:hover[^{]*\{[^}]*outline:/s);
    expect(css).toMatch(/#fr-trans-btn\[data-fr-progress\]::after\s*\{[^}]*font-variant-numeric:\s*tabular-nums !important;/s);

    const iconRules = [...css.matchAll(/[^{}]*\.fluent-read-video-subtitle-button-icon[^{]*\{[^}]*\}/g)].map((match) => match[0]);
    expect(iconRules.length).toBeGreaterThanOrEqual(5);
    for (const rule of iconRules) {
      expect(rule).not.toContain('grayscale(');
      expect(rule).not.toContain('transition: all');
      expect(rule).not.toMatch(/transition:[^;]*box-shadow/);
    }

    expect(css).toContain('#fr-trans-btn .fluent-read-video-subtitle-button-icon :is(g, path, rect) {\nfill: none !important;\nstroke: currentColor !important;\nstroke-linecap: round !important;\nstroke-linejoin: round !important;\n}');
    expect(css).toContain('#fr-trans-btn:active .fluent-read-video-subtitle-button-icon {\ntransform: scale(.92) !important;\n}');
    expect(css).toMatch(/#fr-trans-btn#fr-trans-btn\[data-fr-status="error"\]\s*\{[^}]*color:\s*#ebca84 !important;/s);
    expect(css).toMatch(/#fr-trans-btn#fr-trans-btn\[data-fr-status="error"\]::before\s*\{[^}]*background:\s*#ebca84 !important;/s);
    expect(css).toMatch(/#fr-trans-btn#fr-trans-btn\[data-fr-status="retrying"\]\s*\{[^}]*color:\s*rgba\(235, 202, 132, \.9\) !important;/s);
    expect(css).toMatch(/#fr-trans-btn#fr-trans-btn\[data-fr-status="retrying"\]::before\s*\{[^}]*background:\s*rgba\(235, 202, 132, \.72\) !important;/s);

    const reducedMotion = css.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(reducedMotion).toContain('#fr-trans-btn,');
    expect(reducedMotion).toContain('#fr-trans-btn::before,');
    expect(reducedMotion).toContain('#fr-trans-btn .fluent-read-video-subtitle-button-icon,');
    expect(reducedMotion).toContain('transition: none !important;');
    expect(reducedMotion).toContain('#fr-trans-btn:active .fluent-read-video-subtitle-button-icon { transform: none !important; }');

    const forcedColors = css.match(/@media \(forced-colors: active\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(forcedColors).toContain('#fr-trans-btn#fr-trans-btn { opacity: 1 !important; color: ButtonText !important; }');
    expect(forcedColors).toContain('#fr-trans-btn#fr-trans-btn .fluent-read-video-subtitle-button-icon { filter: none !important; }');
    expect(forcedColors).toContain('#fr-trans-btn#fr-trans-btn.fr-active::before { background: Highlight !important; }');
  });
});
