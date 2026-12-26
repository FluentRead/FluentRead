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
    expect(digest).toBe('9bbc00b878a9f2f33e5facfa0b5afd8455a1ec4a966b713b4c657fd718921129');
  });
});
