/**
 * @file src/features/video-subtitle/content/styles/responsiveCss.ts
 * 文件职责：提供视频字幕高对比度、移动端安全区与动态媒体查询样式片段，与其余样式分片按固定顺序拼装出完整 CSS。
 * 主要内容：导出 buildVideoSubtitleResponsiveCss 纯字符串构建函数，仅解构本分片实际引用的样式令牌并保持原始 CSS 字节完全一致。
 * 模块边界：纯字符串模块，不访问 DOM 或配置状态，由 videoSubtitleStyles.ts 统一编排导出。
 */
import type {VideoSubtitleStyleTokens} from './types';

export function buildVideoSubtitleResponsiveCss(tokens: VideoSubtitleStyleTokens): string {
  const {translationMenuId, translationButtonId, translationActiveClass, fallbackControlsClass, displayTranslationOnlyClass, displayOriginalOnlyClass, translationOverlayId, displayHiddenClass} = tokens;
  return `font-size: 12px !important;
line-height: 1.3 !important;
white-space: normal !important;
text-align: center !important;
}
#${translationMenuId} .fluent-read-video-model-prompt-cancel { background: var(--fr-video-menu-control) !important; color: var(--fr-video-menu-muted) !important; }
#${translationMenuId} .fluent-read-video-model-prompt-cancel:hover { background: var(--fr-video-menu-control-hover) !important; color: var(--fr-video-menu-text) !important; }
#${translationMenuId} .fluent-read-video-model-prompt-confirm { background: var(--fr-video-menu-brand-strong) !important; color: #fff !important; font-weight: 600 !important; }
#${translationMenuId} .fluent-read-video-model-prompt-confirm:hover { background: var(--fr-video-menu-brand-strong-hover) !important; }
#${translationMenuId} .fluent-read-video-native-fullscreen-hint {
margin: 4px 0 0 !important;
color: var(--fr-video-menu-muted) !important;
font-size: 11px !important;
line-height: 1.45 !important;
white-space: normal !important;
overflow-wrap: anywhere !important;
}
@media (pointer: coarse) {
#${translationButtonId} { min-width: 44px !important; min-height: 44px !important; }
#${translationMenuId} { scroll-padding-top: calc(44px + 6px) !important; }
#${translationMenuId}#${translationMenuId} button,
#${translationMenuId}#${translationMenuId} .fluent-read-video-menu-format-select {
min-width: 44px !important;
min-height: 44px !important;
touch-action: manipulation !important;
}
#${translationMenuId}[data-layout] .fluent-read-video-menu-step { width: 44px !important; height: 44px !important; }
#${translationMenuId}[data-layout] .fluent-read-video-menu-timing {
flex: 1 0 100% !important;
flex-wrap: wrap !important;
}
#${translationMenuId}[data-layout] .fluent-read-video-menu-timing .fluent-read-video-menu-row-label {
contain: none !important;
overflow: visible !important;
text-overflow: clip !important;
white-space: normal !important;
overflow-wrap: anywhere !important;
}
}
#${translationMenuId}[data-presentation="viewport"] {
left: 50% !important;
right: auto !important;
bottom: 8px !important;
transform: translateX(-50%) !important;
display: flex !important;
flex-direction: column !important;
width: min(560px, calc(100% - 16px)) !important;
max-height: calc(100% - 16px) !important;
padding: 8px !important;
border-radius: 12px !important;
font-size: 14px !important;
overflow: hidden !important;
scroll-padding-top: 0 !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-main {
display: flex !important;
flex-direction: column !important;
min-height: 0 !important;
gap: 6px !important;
overflow: hidden !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-title {
position: static !important;
flex: 0 0 auto !important;
min-height: 44px !important;
gap: 4px !important;
margin: 0 0 6px !important;
padding: 0 !important;
border-bottom: 0 !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-body {
display: flex !important;
flex-direction: column !important;
min-height: 0 !important;
gap: 10px !important;
padding: 0 8px 4px !important;
overflow: auto !important;
overscroll-behavior: contain !important;
scrollbar-width: thin !important;
scrollbar-gutter: stable !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-brand { font-size: 13px !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-settings {
flex: 1 1 0 !important;
min-width: 0 !important;
justify-content: flex-end !important;
padding: 0 4px !important;
font-size: 12px !important;
overflow: hidden !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-close,
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-back {
flex: 0 0 44px !important;
width: 44px !important;
height: 44px !important;
}
#${translationMenuId}#${translationMenuId}[data-presentation="viewport"] button,
#${translationMenuId}#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-format-select {
min-width: 44px !important;
min-height: 44px !important;
flex-shrink: 0 !important;
touch-action: manipulation !important;
}
#${translationMenuId}[data-presentation="viewport"][data-viewport-state="close-only"] {
bottom: 0 !important;
max-height: 100% !important;
padding: 0 !important;
border: 0 !important;
border-radius: 0 !important;
}
#${translationMenuId}[data-presentation="viewport"][data-viewport-state="close-only"] .fluent-read-video-menu-title {
flex: 0 0 44px !important;
height: 44px !important;
justify-content: flex-end !important;
margin-bottom: 0 !important;
}
#${translationMenuId}[data-presentation="viewport"][data-viewport-state="close-only"] > :not(.fluent-read-video-menu-title),
#${translationMenuId}[data-presentation="viewport"][data-viewport-state="close-only"] > .fluent-read-video-menu-title > :not(.fluent-read-video-menu-close) {
display: none !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-section,
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-watch,
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-tools {
display: grid !important;
flex: 0 0 auto !important;
grid-template-columns: minmax(0, 1fr) !important;
gap: 10px !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-mode-group {
display: grid !important;
grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
gap: 4px !important;
padding: 3px !important;
}
#${translationMenuId}[data-presentation="viewport"][data-layout="wide"] .fluent-read-video-menu-mode-group {
grid-template-columns: repeat(4, minmax(0, 1fr)) !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-mode {
padding: 6px 4px !important;
font-size: 14px !important;
white-space: normal !important;
overflow-wrap: anywhere !important;
text-overflow: clip !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-timing {
display: flex !important;
flex-wrap: wrap !important;
gap: 4px 8px !important;
padding-left: 4px !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-timing .fluent-read-video-menu-row-label {
contain: none !important;
overflow: visible !important;
text-overflow: clip !important;
white-space: normal !important;
overflow-wrap: anywhere !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-step { width: 44px !important; height: 44px !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-download-toggle { flex-basis: 44px !important; width: 44px !important; height: 44px !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-reading-toggle { width: 44px !important; height: 44px !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-timing-value { font-size: 14px !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-downloads {
display: grid !important;
grid-template-columns: repeat(3, minmax(0, 1fr)) !important;
gap: 6px !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-download {
flex-direction: row !important;
gap: 4px !important;
padding: 6px !important;
font-size: 12px !important;
white-space: normal !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-download .fluent-read-video-menu-label {
min-width: 0 !important;
white-space: normal !important;
overflow-wrap: anywhere !important;
text-overflow: clip !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-learning {
flex: 0 0 auto !important;
padding: 6px 8px !important;
background: transparent !important;
font-size: 13px !important;
font-weight: 500 !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-menu-learning-label { white-space: normal !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-native-fullscreen-hint { font-size: 12px !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-prompt {
grid-template-columns: minmax(0, 1fr) !important;
min-height: 0 !important;
overflow: auto !important;
overscroll-behavior: contain !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-prompt-head,
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-prompt-description,
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-options,
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-prompt-actions {
grid-area: auto !important;
grid-column: auto !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-prompt-title,
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-option-name { font-size: 14px !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-prompt-description,
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-option-hint { font-size: 12px !important; }
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-prompt-actions {
flex-wrap: wrap !important;
gap: 6px !important;
}
#${translationMenuId}[data-presentation="viewport"] .fluent-read-video-model-prompt-actions button {
padding: 6px 10px !important;
white-space: normal !important;
font-size: 13px !important;
}
#${translationMenuId}[data-view="model-prompt"] .fluent-read-video-menu-back,
#${translationMenuId}[data-view="export-prompt"] .fluent-read-video-menu-back,
#${translationMenuId}[data-view="model-prompt"] .fluent-read-video-menu-tools-toggle,
#${translationMenuId}[data-view="export-prompt"] .fluent-read-video-menu-tools-toggle { display: none !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) {
right: 6px !important;
bottom: 36px !important;
width: min(224px, calc(100% - 12px)) !important;
max-width: calc(100% - 12px) !important;
max-height: calc(100% - 42px) !important;
padding: 5px !important;
border-radius: 10px !important;
border-color: var(--fr-video-menu-border) !important;
background: rgba(28, 32, 40, .94) !important;
backdrop-filter: blur(12px) !important;
box-shadow: 0 10px 30px rgba(0, 0, 0, .34), 0 2px 6px rgba(0, 0, 0, .18) !important;
font-size: 11px !important;
line-height: 1.35 !important;
scroll-padding-top: 34px !important;
}
@supports (-moz-appearance: none) {
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) {
backdrop-filter: none !important;
}
}
#${translationMenuId}[data-platform="x"][data-layout="wide"]:not([data-presentation="viewport"]) {
width: min(352px, calc(100% - 12px)) !important;
}
#${translationMenuId}[data-platform="x"]:is([data-view="model-prompt"], [data-view="export-prompt"]):not([data-presentation="viewport"]) {
width: min(276px, calc(100% - 12px)) !important;
}
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-model-prompt {
gap: 5px !important;
padding: 0 1px !important;
}
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-model-prompt-head { min-height: 18px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-model-prompt-title { font-size: 11px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-model-option { min-height: 40px !important; padding: 5px 3px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-model-option-name { font-size: 11px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-model-prompt-actions button { min-height: 24px !important; padding: 3px 9px !important; font-size: 11px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-title {
top: -5px !important;
min-height: 22px !important;
margin: -5px -5px 4px !important;
padding: 5px 5px 4px 7px !important;
gap: 2px !important;
background: var(--fr-video-menu-surface) !important;
}
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-brand {
flex: 0 1 auto !important;
min-width: 0 !important;
overflow: hidden !important;
text-overflow: ellipsis !important;
white-space: nowrap !important;
font-size: 11px !important;
font-weight: 600 !important;
}
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-service { display: none !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-settings,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-reading-toggle,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-download-toggle,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-tools-toggle,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-close,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-back {
flex: 0 0 22px !important;
width: 22px !important;
height: 22px !important;
min-width: 22px !important;
min-height: 22px !important;
padding: 0 !important;
border: 0 !important;
border-radius: 6px !important;
}
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-reading-toggle .fluent-read-video-menu-icon { width: 15px !important; height: 15px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-tools-toggle { color: var(--fr-video-menu-muted) !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-tools-toggle:hover { color: var(--fr-video-menu-text) !important; background: var(--fr-video-menu-control) !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-tools-toggle[aria-expanded="true"] { color: var(--fr-video-menu-brand-text) !important; background: var(--fr-video-menu-brand-soft) !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-icon-more { stroke-width: 2.6 !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-main,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-body,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-watch,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-tools { gap: 4px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-mode-group,
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-order-controls { padding: 2px !important; border-radius: 8px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-mode { min-height: 26px !important; padding: 0 3px !important; font-size: 11px !important; border-radius: 6px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-source {
gap: 2px 6px !important;
padding: 2px 4px !important;
font-size: 11px !important;
line-height: 1.35 !important;
}
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-source-status { grid-column: auto !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-source-hint { grid-column: 1 / -1 !important; font-size: 11px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-source .fluent-read-video-menu-secondary { min-height: 20px !important; font-size: 11px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-ai { min-height: 28px !important; padding: 0 7px !important; border-radius: 8px !important; gap: 5px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-ai .fluent-read-video-menu-label { font-size: 11px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-ai .fluent-read-video-menu-value { font-size: 11px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-ai[data-error="true"] { padding: 5px 7px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-ai[data-error="true"] .fluent-read-video-menu-value { padding-left: 19px !important; line-height: 1.3 !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-row { min-height: 24px !important; gap: 6px !important; padding-left: 2px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-model { min-height: 26px !important; padding: 2px !important; font-size: 11px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-order-setting .fluent-read-video-menu-row { flex-direction: column !important; align-items: stretch !important; gap: 3px !important; padding-left: 2px !important; }
#${translationMenuId}[data-platform="x"]:not([data-presentation="viewport"]) .fluent-read-video-menu-order-controls { width: 100% !important; }
#${translationMenuId}[data-platform="x"][data-presentation="viewport"] .fluent-read-video-menu-tools-toggle {
flex: 0 0 44px !important;
width: 44px !important;
height: 44px !important;
padding: 3px !important;
color: var(--fr-video-menu-muted) !important;
}
#${translationMenuId}[data-platform="x"][data-presentation="viewport"] .fluent-read-video-menu-tools-toggle[aria-expanded="true"] {
color: var(--fr-video-menu-brand-text) !important;
background: var(--fr-video-menu-brand-soft) !important;
}
@keyframes fluent-read-video-download-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
.${fallbackControlsClass},
#${translationButtonId},
#${translationButtonId}::before,
#${translationButtonId} .fluent-read-video-subtitle-button-icon,
#${translationMenuId} .fluent-read-video-menu-download[aria-busy="true"]::before,
#${translationMenuId} .fluent-read-video-menu-ai .fluent-read-video-menu-progress { animation: none !important; transition: none !important; }
#${translationButtonId}:active .fluent-read-video-subtitle-button-icon { transform: none !important; }
}
@media (forced-colors: active) {
#${translationButtonId}#${translationButtonId} { opacity: 1 !important; color: ButtonText !important; }
#${translationButtonId}#${translationButtonId} .fluent-read-video-subtitle-button-icon { filter: none !important; }
#${translationButtonId}#${translationButtonId}.${translationActiveClass}::before { background: Highlight !important; }
#${translationMenuId} .fluent-read-video-menu-mode[aria-checked="true"],
#${translationMenuId} .fluent-read-video-model-option[aria-checked="true"],
#${translationMenuId} .fluent-read-video-menu-reading-toggle[aria-checked="true"],
#${translationMenuId} .fluent-read-video-menu-download-toggle[aria-expanded="true"],
#${translationMenuId} .fluent-read-video-menu-tools-toggle[aria-expanded="true"] {
border: 2px solid Highlight !important;
}
#${translationMenuId} .fluent-read-video-model-option-radio {
border: 1.5px solid CanvasText !important;
}
#${translationMenuId} .fluent-read-video-model-option[aria-checked="true"] .fluent-read-video-model-option-radio {
border: 4px solid Highlight !important;
}
}
#ytp-caption-window-container.${displayTranslationOnlyClass} .ytp-caption-segment,
#ytp-caption-window-container.${displayTranslationOnlyClass} .captions-text,
.ytp-caption-window-container.${displayTranslationOnlyClass} .ytp-caption-segment,
.ytp-caption-window-container.${displayTranslationOnlyClass} .captions-text {
visibility: hidden !important;
}
#ytp-caption-window-container.${displayOriginalOnlyClass} #${translationOverlayId},
.ytp-caption-window-container.${displayOriginalOnlyClass} #${translationOverlayId},
#ytp-caption-window-container.${displayHiddenClass},
.ytp-caption-window-container.${displayHiddenClass} {
visibility: hidden !important;
}`;
}
