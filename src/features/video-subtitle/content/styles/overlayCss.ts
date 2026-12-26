/**
 * @file src/features/video-subtitle/content/styles/overlayCss.ts
 * 文件职责：提供视频字幕覆盖层、双语行排版与卡拉 OK 逐字高亮样式片段，与其余样式分片按固定顺序拼装出完整 CSS。
 * 主要内容：导出 buildVideoSubtitleOverlayCss 纯字符串构建函数，仅解构本分片实际引用的样式令牌并保持原始 CSS 字节完全一致。
 * 模块边界：纯字符串模块，不访问 DOM 或配置状态，由 videoSubtitleStyles.ts 统一编排导出。
 */
import type {VideoSubtitleStyleTokens} from './types';

export function buildVideoSubtitleOverlayCss(tokens: VideoSubtitleStyleTokens): string {
  const {aiCaptionContainerId, captionSegmentClass, translationLayerId, subtitleScrollHostId, subtitlePanelId, subtitlePanelActiveClass, translationOverlayId, normalizedCaptionOverlayId, readingOverlayId, displayTranslationOnlyClass, karaokeUnitClass, karaokeStateAttribute, karaokeTextAttribute, karaokeFillProperty, normalizedCaptionActiveClass, displayOriginalOnlyClass, displayHiddenClass, nativeCaptionHiddenClass, normalizedCaptionClass, nativeCueHiddenClass, translationButtonId, playerProgressAttribute, translationActiveClass, playerStatusAttribute, fallbackControlsClass, playerHostClass, fallbackVisibleAttribute, translationMenuId} = tokens;
  return `#${aiCaptionContainerId} {
position: absolute !important;
inset: auto 0 0 !important;
z-index: 1 !important;
width: 100% !important;
min-height: 1px !important;
opacity: 0 !important;
pointer-events: none !important;
user-select: none !important;
overflow: hidden !important;
}
#${aiCaptionContainerId} .${captionSegmentClass} {
display: block !important;
}
:is(#${translationLayerId}, #${subtitleScrollHostId}) {
position: absolute !important;
inset: 0 !important;
z-index: 2147483645 !important;
overflow: hidden !important;
pointer-events: none !important;
visibility: visible !important;
}
#${translationLayerId} {
contain: layout style !important;
}
#${subtitleScrollHostId} {
inset: auto !important;
left: 0 !important;
top: 0 !important;
margin: 0 !important;
padding: 0 !important;
border: 0 !important;
transform-origin: 0 0 !important;
z-index: 2147483646 !important;
}
#${subtitlePanelId} {
display: none !important;
position: absolute !important;
z-index: 2 !important;
box-sizing: border-box !important;
contain: layout style !important;
max-width: calc(100% - 24px) !important;
min-width: 0 !important;
bottom: var(--fluent-read-video-subtitle-bottom, clamp(52px, 10%, 96px)) !important;
margin: 0 !important;
padding: var(--fluent-read-video-subtitle-padding, 5px 8px 6px) !important;
border: 1px solid var(--fluent-read-video-subtitle-border, rgba(255, 255, 255, .1)) !important;
border-radius: 6px !important;
background: var(--fluent-read-video-subtitle-background, rgba(12, 15, 22, .56)) !important;
box-shadow: var(--fluent-read-video-subtitle-shadow, 0 2px 6px rgba(0, 0, 0, .24)) !important;
backdrop-filter: var(--fluent-read-video-subtitle-backdrop-filter, blur(2px)) !important;
flex-direction: column !important;
align-items: center !important;
gap: var(--fluent-read-video-subtitle-gap, 6px) !important;
overflow: hidden !important;
pointer-events: none !important;
user-select: none !important;
text-align: center !important;
}
#${subtitlePanelId}.${subtitlePanelActiveClass} {
display: flex !important;
}
#${subtitlePanelId}[data-fluent-read-subtitle-scrollable="true"] {
overflow-y: auto !important;
overflow-x: hidden !important;
pointer-events: auto !important;
touch-action: pan-y pinch-zoom !important;
overscroll-behavior: contain !important;
}
#${subtitlePanelId}[data-fluent-read-subtitle-scrollable="true"] > div { flex-shrink: 0 !important; }
#${subtitlePanelId}[data-fluent-read-subtitle-scrollable="true"]:focus-visible { outline: 2px solid currentColor !important; outline-offset: -2px !important; }
#${translationOverlayId} {
order: var(--fluent-read-video-subtitle-translation-order, 3) !important;
display: block !important;
position: relative !important;
z-index: 2 !important;
box-sizing: border-box !important;
width: auto !important;
max-width: 100% !important;
margin: 0 !important;
padding: 0 !important;
color: var(--fluent-read-video-subtitle-translation-color, #ffe45c) !important;
font-family: var(--fluent-read-video-subtitle-font-family, Arial), "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif !important;
font-size: var(--fluent-read-video-subtitle-font-size, clamp(16px, 2.2vw, 30px)) !important;
font-weight: 700 !important;
line-height: var(--fluent-read-video-subtitle-line-spacing, 1.28) !important;
text-align: center !important;
-webkit-text-stroke: var(--fluent-read-video-subtitle-text-stroke, 1px #000) !important;
paint-order: stroke fill !important;
text-shadow: var(--fluent-read-video-subtitle-text-shadow, 0 1px 2px rgba(0, 0, 0, .72)) !important;
white-space: pre-wrap !important;
text-wrap: balance !important;
-webkit-font-smoothing: antialiased !important;
overflow-wrap: anywhere !important;
min-width: 0 !important;
pointer-events: none !important;
user-select: none !important;
visibility: visible !important;
}
#${translationOverlayId}:empty { display: none !important; }
#${normalizedCaptionOverlayId} {
order: 1 !important;
display: none !important;
position: relative !important;
z-index: 1 !important;
box-sizing: border-box !important;
width: auto !important;
max-width: 100% !important;
margin: 0 !important;
padding: 0 !important;
color: var(--fluent-read-video-subtitle-text-color, #fff) !important;
font-family: var(--fluent-read-video-subtitle-font-family, Arial), "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif !important;
font-size: var(--fluent-read-video-subtitle-font-size, clamp(16px, 2.2vw, 30px)) !important;
font-weight: 600 !important;
line-height: var(--fluent-read-video-subtitle-line-spacing, 1.28) !important;
text-align: center !important;
-webkit-text-stroke: var(--fluent-read-video-subtitle-text-stroke, 0) !important;
paint-order: stroke fill !important;
text-shadow: var(--fluent-read-video-subtitle-text-shadow, 0 1px 2px rgba(0, 0, 0, .9)) !important;
white-space: pre-wrap !important;
text-wrap: balance !important;
-webkit-font-smoothing: antialiased !important;
overflow-wrap: anywhere !important;
min-width: 0 !important;
pointer-events: none !important;
user-select: none !important;
visibility: visible !important;
}
#${normalizedCaptionOverlayId}:empty { display: none !important; }
#${readingOverlayId} {
order: 2 !important; display: block !important; max-width: 100% !important; min-width: 0 !important;
margin: 0 !important; padding: 0 !important; border: 0 !important;
font: 500 max(12px, calc(var(--fluent-read-video-subtitle-font-size, 20px) * .72))/1.4 Arial, sans-serif !important;
color: var(--fluent-read-video-subtitle-text-color, #fff) !important;
text-align: center !important; white-space: pre-wrap !important; overflow-wrap: anywhere !important;
text-shadow: var(--fluent-read-video-subtitle-text-shadow, 0 1px 2px #000) !important;
pointer-events: none !important; user-select: none !important;
}
#${readingOverlayId}:empty,
:is(#${translationLayerId}, #${subtitleScrollHostId}).${displayTranslationOnlyClass} #${readingOverlayId} {display:none !important;}
#${translationOverlayId} { --fluent-read-video-karaoke-color: var(--fluent-read-video-subtitle-translation-color, #ffe45c); }
#${normalizedCaptionOverlayId} { --fluent-read-video-karaoke-color: var(--fluent-read-video-subtitle-text-color, #fff); }
.${karaokeUnitClass} {
display: inline-block !important;
position: relative !important;
color: color-mix(in srgb, var(--fluent-read-video-karaoke-color) 46%, transparent) !important;
}
.${karaokeUnitClass}[${karaokeStateAttribute}="sung"] { color: var(--fluent-read-video-karaoke-color) !important; }
.${karaokeUnitClass}[${karaokeStateAttribute}="active"]::after {
content: attr(${karaokeTextAttribute}) !important;
content: attr(${karaokeTextAttribute}) / "" !important;
position: absolute !important;
inset: 0 !important;
color: var(--fluent-read-video-karaoke-color) !important;
text-shadow: none !important;
clip-path: inset(-.3em calc(100% - var(${karaokeFillProperty}, 0%)) -.3em -.3em) !important;
pointer-events: none !important;
}
.${karaokeUnitClass}[${karaokeStateAttribute}="active"]:dir(rtl)::after {
clip-path: inset(-.3em -.3em -.3em calc(100% - var(${karaokeFillProperty}, 0%))) !important;
}
:is(#${translationLayerId}, #${subtitleScrollHostId}).${normalizedCaptionActiveClass} #${normalizedCaptionOverlayId} {
display: block !important;
}
:is(#${translationLayerId}, #${subtitleScrollHostId}).${displayTranslationOnlyClass} #${normalizedCaptionOverlayId},
:is(#${translationLayerId}, #${subtitleScrollHostId}).${displayOriginalOnlyClass} #${translationOverlayId},
:is(#${translationLayerId}, #${subtitleScrollHostId}).${displayHiddenClass} {
visibility: hidden !important;
}
:is(#${translationLayerId}, #${subtitleScrollHostId}).${displayTranslationOnlyClass} #${normalizedCaptionOverlayId},
:is(#${translationLayerId}, #${subtitleScrollHostId}).${displayOriginalOnlyClass} #${translationOverlayId} {
display: none !important;
}
.${nativeCaptionHiddenClass} :is(#ytp-caption-window-container, .ytp-caption-window-container) {
opacity: 0 !important;
}
.${nativeCaptionHiddenClass} :is(#ytp-caption-window-container, .ytp-caption-window-container) :is(.ytp-caption-segment, .captions-text),
#ytp-caption-window-container.${normalizedCaptionClass} .ytp-caption-segment,
#ytp-caption-window-container.${normalizedCaptionClass} .captions-text,
.ytp-caption-window-container.${normalizedCaptionClass} .ytp-caption-segment,
.ytp-caption-window-container.${normalizedCaptionClass} .captions-text {
visibility: hidden !important;
}
video.${nativeCueHiddenClass}::-webkit-media-text-track-container {
display: none !important;
visibility: hidden !important;
opacity: 0 !important;
}
video.${nativeCueHiddenClass}::-webkit-media-text-track-display {
display: none !important;
visibility: hidden !important;
opacity: 0 !important;
}
video.${nativeCueHiddenClass}::cue {
color: transparent !important;
background: transparent !important;
background-color: transparent !important;
text-shadow: none !important;
outline: none !important;
opacity: 0 !important;
visibility: hidden !important;
}
:is(#${translationLayerId}, #${subtitleScrollHostId}).${displayHiddenClass} {
visibility: hidden !important;
}
#${translationButtonId} {
display: inline-flex !important;
align-items: center !important;
justify-content: center !important;
align-self: center !important;
flex: 0 0 auto !important;
width: 32px !important;
height: 32px !important;
margin: 0 !important;
padding: 0 !important;
border: 0 !important;
background: transparent !important;
color: #fff !important;
cursor: pointer !important;
font: inherit !important;
line-height: 1 !important;
vertical-align: middle !important;
opacity: .52 !important;
transition: opacity 160ms cubic-bezier(0.23, 1, 0.32, 1) !important;
}
#${translationButtonId}[${playerProgressAttribute}] {
width: auto !important;
min-width: 32px !important;
gap: 4px !important;
white-space: nowrap !important;
}
#${translationButtonId}[${playerProgressAttribute}]::after {
content: attr(${playerProgressAttribute}) !important;
display: inline-block !important;
color: rgba(255, 255, 255, .82) !important;
font-size: 11px !important;
font-weight: 600 !important;
font-variant-numeric: tabular-nums !important;
line-height: 1 !important;
white-space: nowrap !important;
}
#${translationButtonId}.${translationActiveClass} {
opacity: .72 !important;
}
#${translationButtonId}:is(:hover, :focus-visible, [aria-expanded="true"]),
#${translationButtonId}.${translationActiveClass}:is(:hover, :focus-visible, [aria-expanded="true"]) {
opacity: .94 !important;
}
#${translationButtonId}:focus-visible {
outline: 2px solid rgba(255, 255, 255, .86) !important;
outline-offset: -2px !important;
border-radius: 6px !important;
}
#${translationButtonId} .fluent-read-video-subtitle-button-icon {
display: block !important;
width: 16px !important;
height: 16px !important;
border-radius: 4px !important;
background: transparent !important;
box-shadow: none !important;
object-fit: cover !important;
overflow: hidden !important;
transform: translateY(0) !important;
filter: grayscale(1) brightness(1.02) drop-shadow(0 1px 2px rgba(0, 0, 0, .24)) !important;
transition: filter 160ms cubic-bezier(0.23, 1, 0.32, 1), transform 120ms cubic-bezier(0.23, 1, 0.32, 1) !important;
}
#${translationButtonId}.fluent-read-video-subtitle-x-button {
width: 28px !important;
height: 28px !important;
}
#${translationButtonId}.fluent-read-video-subtitle-x-button[${playerProgressAttribute}] {
width: auto !important;
}
#${translationButtonId}.${translationActiveClass} .fluent-read-video-subtitle-button-icon {
background: transparent !important;
box-shadow: 0 0 0 1px rgba(255, 255, 255, .24) !important;
filter: grayscale(1) brightness(1.16) contrast(1.04) drop-shadow(0 1px 2px rgba(0, 0, 0, .28)) !important;
}
#${translationButtonId}:not(.${translationActiveClass}) .fluent-read-video-subtitle-button-icon {
background: transparent !important;
box-shadow: none !important;
filter: grayscale(1) brightness(1.02) drop-shadow(0 1px 2px rgba(0, 0, 0, .24)) !important;
}
#${translationButtonId}:is(:hover, :focus-visible, [aria-expanded="true"]) .fluent-read-video-subtitle-button-icon {
filter: grayscale(.72) brightness(1.08) drop-shadow(0 1px 2px rgba(0, 0, 0, .28)) !important;
}
#${translationButtonId}.${translationActiveClass}:is(:hover, :focus-visible, [aria-expanded="true"]) .fluent-read-video-subtitle-button-icon {
box-shadow: 0 0 0 1px rgba(255, 255, 255, .3) !important;
filter: grayscale(.32) brightness(1.04) drop-shadow(0 1px 2px rgba(0, 0, 0, .3)) !important;
}
#${translationButtonId}:active .fluent-read-video-subtitle-button-icon {
transform: scale(.94) !important;
}
#${translationButtonId}#${translationButtonId}[${playerStatusAttribute}="error"] .fluent-read-video-subtitle-button-icon {
box-shadow: 0 0 0 1.5px rgba(235, 202, 132, .88) !important;
}
#${translationButtonId}#${translationButtonId}[${playerStatusAttribute}="retrying"] .fluent-read-video-subtitle-button-icon {
box-shadow: 0 0 0 1.5px rgba(235, 202, 132, .62) !important;
}
.${fallbackControlsClass} {
position: absolute !important;
right: 8px !important;
bottom: 8px !important;
z-index: 2147483646 !important;
display: flex !important;
align-items: center !important;
min-height: 32px !important;
border-radius: 8px !important;
background: rgba(20, 23, 28, .32) !important;
backdrop-filter: blur(8px) !important;
opacity: 0 !important;
visibility: hidden !important;
pointer-events: none !important;
transition: opacity 160ms cubic-bezier(0.23, 1, 0.32, 1), visibility 160ms cubic-bezier(0.23, 1, 0.32, 1) !important;
}
.${playerHostClass}[${fallbackVisibleAttribute}="true"] .${fallbackControlsClass},
.${fallbackControlsClass}:focus-within {
opacity: 1 !important;
visibility: visible !important;
pointer-events: auto !important;
}
.fluent-read-html-media-host[hidden] {
display: none !important;
}
.fluent-read-html-media-host > #${translationMenuId} { pointer-events: auto !important; }
#${translationMenuId}, #fluent-read-video-learning-panel {
--fr-video-menu-brand: #f46590;
--fr-video-menu-brand-strong: #e6376b;
--fr-video-menu-brand-strong-hover: #ef4778;
--fr-video-menu-brand-text: #ff85ab;
--fr-video-menu-brand-soft: rgba(244, 101, 144, .16);
--fr-video-menu-surface: #1c2028;
--fr-video-menu-border: #2f3542;
--fr-video-menu-radius: 12px;
--fr-video-menu-shadow: 0 10px 30px rgba(0, 0, 0, .34), 0 2px 6px rgba(0, 0, 0, .18);
--fr-video-menu-text: #f1f3f7;
--fr-video-menu-muted: #a5aebf;
--fr-video-menu-control: #232833;
--fr-video-menu-control-hover: #2b313e;
}
#${translationMenuId} {
position: absolute !important;
right: 8px !important;
bottom: 40px !important;
z-index: 2147483646 !important;
display: block !important;
width: min(280px, calc(100% - 16px)) !important;
min-width: 0 !important;
max-width: calc(100% - 16px) !important;
max-height: calc(100% - 48px) !important;
box-sizing: border-box !important;
margin: 0 !important;
padding: 6px !important;
border: 1px solid var(--fr-video-menu-border) !important;
border-radius: var(--fr-video-menu-radius) !important;
background: var(--fr-video-menu-surface) !important;
box-shadow: var(--fr-video-menu-shadow) !important;
color: var(--fr-video-menu-text) !important;
font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
text-align: left !important;
writing-mode: horizontal-tb !important;
text-orientation: mixed !important;
word-break: normal !important;
white-space: normal !important;
overflow: auto !important;
scroll-padding-top: calc(28px + 12px) !important;
overscroll-behavior: contain !important;
scrollbar-width: thin !important;`;
}
