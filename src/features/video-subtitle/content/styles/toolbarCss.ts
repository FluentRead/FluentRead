/**
 * @file src/features/video-subtitle/content/styles/toolbarCss.ts
 * 文件职责：提供视频播放器控制按钮、进度环与独立回退控件样式片段，与其余样式分片按固定顺序拼装出完整 CSS。
 * 主要内容：导出 buildVideoSubtitleToolbarCss 纯字符串构建函数，仅解构本分片实际引用的样式令牌并保持原始 CSS 字节完全一致。
 * 模块边界：纯字符串模块，不访问 DOM 或配置状态，由 videoSubtitleStyles.ts 统一编排导出。
 */
import type {VideoSubtitleStyleTokens} from './types';

export function buildVideoSubtitleToolbarCss(tokens: VideoSubtitleStyleTokens): string {
  const {translationMenuId} = tokens;
  return `cursor: default !important;
}
#${translationMenuId}[data-layout="wide"] { width: min(440px, calc(100% - 16px)) !important; }
#${translationMenuId}[data-layout="wide"][data-view="model-prompt"] { width: min(280px, calc(100% - 16px)) !important; }
#${translationMenuId}#${translationMenuId}[hidden],
#${translationMenuId}#${translationMenuId} [hidden] { display: none !important; }
#${translationMenuId} * {
box-sizing: border-box !important;
font-family: inherit !important;
text-transform: none !important;
letter-spacing: normal !important;
text-shadow: none !important;
}
#${translationMenuId} button {
all: unset !important;
box-sizing: border-box !important;
display: inline-flex !important;
align-items: center !important;
justify-content: center !important;
gap: 4px !important;
min-width: 0 !important;
border-radius: 6px !important;
color: inherit !important;
font: inherit !important;
cursor: pointer !important;
white-space: nowrap !important;
-webkit-tap-highlight-color: transparent !important;
}
#${translationMenuId} button:focus-visible {
outline: 2px solid var(--fr-video-menu-brand-text) !important;
outline-offset: -2px !important;
}
#${translationMenuId} button:disabled { cursor: default !important; opacity: .45 !important; }
#${translationMenuId} .fluent-read-video-menu-icon {
display: block !important;
flex: 0 0 auto !important;
width: 14px !important;
height: 14px !important;
margin: 0 !important;
fill: none !important;
stroke: currentColor !important;
stroke-width: 2 !important;
stroke-linecap: round !important;
stroke-linejoin: round !important;
}
#${translationMenuId} .fluent-read-video-menu-icon-sparkle { fill: currentColor !important; stroke-width: 1 !important; }
#${translationMenuId} .fluent-read-video-menu-learning {
display: flex !important;
align-items: center !important;
justify-content: flex-start !important;
gap: 9px !important;
width: 100% !important;
padding: 9px 11px !important;
border: 1px solid rgba(244, 101, 144, .3) !important;
border-radius: 10px !important;
color: var(--fr-video-menu-brand-text) !important;
background: var(--fr-video-menu-brand-soft) !important;
font-weight: 600 !important;
text-align: left !important;
}
#${translationMenuId} .fluent-read-video-menu-learning:hover { background: rgba(244, 101, 144, .26) !important; }
#${translationMenuId} .fluent-read-video-menu-learning:disabled { opacity: .45 !important; cursor: default !important; }
#${translationMenuId} .fluent-read-video-menu-learning-label { flex: 1 !important; }
#${translationMenuId} .fluent-read-video-menu-learning .fluent-read-video-menu-icon-next { width: 16px !important; height: 16px !important; }
#${translationMenuId} .fluent-read-video-menu-main,
#${translationMenuId} .fluent-read-video-menu-body,
#${translationMenuId} .fluent-read-video-menu-section {
display: grid !important;
grid-template-columns: minmax(0, 1fr) !important;
gap: 6px !important;
min-width: 0 !important;
}
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-section {
display: flex !important;
flex-wrap: wrap !important;
align-items: center !important;
column-gap: 10px !important;
}
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-mode-group { flex: 0 0 auto !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-timing { flex: 1 1 0 !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-timing .fluent-read-video-menu-row-label { contain: inline-size !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-ai-group { flex: 1 1 0 !important; min-width: 128px !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-downloads { flex: 1 0 auto !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-ai-group + .fluent-read-video-menu-downloads { flex-grow: 0 !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-download {
flex-direction: row !important;
gap: 4px !important;
min-height: 26px !important;
padding: 0 8px !important;
font-size: 11px !important;
}
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-download .fluent-read-video-menu-label { min-width: auto !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-download-status { flex: 1 0 100% !important; }
#${translationMenuId} .fluent-read-video-menu-title {
position: sticky !important;
top: -6px !important;
z-index: 2 !important;
background: var(--fr-video-menu-surface) !important;
display: flex !important;
align-items: center !important;
justify-content: space-between !important;
gap: 6px !important;
min-height: 22px !important;
margin: -6px -6px 6px !important;
padding: 6px 6px 4px 10px !important;
border-bottom: 1px solid rgba(255, 255, 255, .06) !important;
}
#${translationMenuId} .fluent-read-video-menu-brand {
flex: 0 0 auto !important;
color: var(--fr-video-menu-brand-text) !important;
font-size: 11px !important;
font-weight: 600 !important;
}
#${translationMenuId} .fluent-read-video-menu-settings {
min-width: 24px !important;
min-height: 24px !important;
padding: 0 5px !important;
color: var(--fr-video-menu-muted) !important;
font-size: 11px !important;
}
#${translationMenuId} .fluent-read-video-menu-settings:hover { background: var(--fr-video-menu-control) !important; color: var(--fr-video-menu-text) !important; }
#${translationMenuId} .fluent-read-video-menu-settings .fluent-read-video-menu-icon { width: 13px !important; height: 13px !important; }
#${translationMenuId} .fluent-read-video-menu-service {
min-width: 0 !important;
max-width: 120px !important;
overflow: hidden !important;
text-overflow: ellipsis !important;
white-space: nowrap !important;
}
#${translationMenuId} .fluent-read-video-menu-close {
width: 28px !important;
height: 28px !important;
flex: 0 0 28px !important;
color: var(--fr-video-menu-muted) !important;
}
#${translationMenuId} .fluent-read-video-menu-title .fluent-read-video-menu-settings { margin-left: auto !important; }
#${translationMenuId} .fluent-read-video-menu-close:hover { background: var(--fr-video-menu-control-hover) !important; }
#${translationMenuId} .fluent-read-video-menu-source,
#${translationMenuId} .fluent-read-video-menu-translation-status {
display: grid !important;
grid-template-columns: minmax(0, 1fr) auto !important;
align-items: center !important;
gap: 2px 8px !important;
padding: 0 4px !important;
color: var(--fr-video-menu-muted) !important;
font-size: 12px !important;
line-height: 1.5 !important;
overflow-wrap: anywhere !important;
}
#${translationMenuId} .fluent-read-video-menu-source-status { grid-column: 1 / -1 !important; font-weight: 400 !important; }
#${translationMenuId} .fluent-read-video-menu-source-hint {
margin: 0 !important;
padding: 0 !important;
color: var(--fr-video-menu-muted) !important;
font: inherit !important;
}
#${translationMenuId} .fluent-read-video-menu-source[data-error="true"] .fluent-read-video-menu-source-hint,
#${translationMenuId} .fluent-read-video-menu-translation-status[data-error="true"] .fluent-read-video-menu-source-hint,
#${translationMenuId} .fluent-read-video-menu-translation-status[data-status="retrying"] .fluent-read-video-menu-source-hint,
#${translationMenuId} .fluent-read-video-menu-translation-status[data-status="slow"] .fluent-read-video-menu-source-hint { color: #ebca84 !important; }
#${translationMenuId} .fluent-read-video-menu-translation-status[data-status="loading"] .fluent-read-video-menu-source-hint { color: var(--fr-video-menu-brand-text) !important; }
#${translationMenuId} .fluent-read-video-menu-source-actions { display: flex !important; flex-wrap: wrap !important; gap: 4px 12px !important; }
#${translationMenuId} .fluent-read-video-menu-secondary {
min-height: 30px !important;
color: var(--fr-video-menu-muted) !important;
white-space: normal !important;
text-align: left !important;
}
#${translationMenuId} .fluent-read-video-menu-secondary[data-action="retry-subtitle-translation"] { color: var(--fr-video-menu-brand-text) !important; font-weight: 600 !important; }
#${translationMenuId} .fluent-read-video-menu-secondary:hover { text-decoration: underline !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-watch,
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-tools {
display: grid !important;
grid-template-columns: minmax(0, 1fr) !important;
gap: 6px !important;
}
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-close { height: 26px !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-source .fluent-read-video-menu-secondary { min-height: 26px !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-title { gap: 4px !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-brand { color: var(--fr-video-menu-text) !important; font-size: 12px !important; font-weight: 600 !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-settings { font-size: 11px !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-more {
justify-content: space-between !important;
min-height: 30px !important;
padding: 2px 4px 0 !important;
border-top: 1px solid rgba(255,255,255,.08) !important;
border-radius: 0 !important;
color: var(--fr-video-menu-muted) !important;
}
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-more:hover { color: var(--fr-video-menu-text) !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-model {
justify-content: space-between !important;
min-height: 32px !important;
padding: 2px 4px !important;
gap: 8px !important;
color: var(--fr-video-menu-text) !important;
text-align: left !important;
white-space: normal !important;
}
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-model .fluent-read-video-menu-label { min-width: 0 !important; overflow-wrap: anywhere !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-model .fluent-read-video-menu-icon { flex: none !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-back { width: 24px !important; height: 28px !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-export { display: grid !important; gap: 6px !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-download { flex-direction: row !important; min-height: 32px !important; padding: 2px 4px !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-secondary-ai .fluent-read-video-menu-ai {
min-height: 28px !important;
padding: 0 4px !important;
background: transparent !important;
box-shadow: none !important;
color: var(--fr-video-menu-muted) !important;
}
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-secondary-ai .fluent-read-video-menu-ai[data-ready="true"] .fluent-read-video-menu-value { display: none !important; }
#${translationMenuId}[data-compact="true"] .fluent-read-video-menu-tools > .fluent-read-video-menu-secondary { justify-content: flex-start !important; padding: 0 4px !important; }
#${translationMenuId}[data-compact="true"][data-layout="wide"] .fluent-read-video-menu-tools { gap: 4px !important; }
#${translationMenuId}[data-compact="true"][data-layout="wide"] .fluent-read-video-menu-export { grid-template-columns: minmax(0, 1fr) !important; }
#${translationMenuId}[data-compact="true"][data-layout="wide"] .fluent-read-video-menu-export .fluent-read-video-menu-download-status { grid-column: 1 / -1 !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-source {
display: grid !important;
grid-template-columns: minmax(0, 1fr) auto !important;
align-items: center !important;
column-gap: 8px !important;
padding: 4px 8px !important;
}
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-source-hint { grid-column: 1 / -1 !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-source-actions { grid-column: 2 !important; grid-row: 1 !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-main,
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-section { gap: 4px !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-close { height: 24px !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-secondary { min-height: 24px !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-mode { min-height: 28px !important; }
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-ai { min-height: 30px !important; }
#${translationMenuId} .fluent-read-video-menu-order-controls { min-width: 0 !important; flex: 1 1 auto !important; }
#${translationMenuId} .fluent-read-video-menu-order-setting { display: grid !important; gap: 3px !important; min-width: 0 !important; }
#${translationMenuId} .fluent-read-video-menu-order-choice { display: inline-flex !important; align-items: center !important; justify-content: center !important; gap: 5px !important; }
#${translationMenuId} .fluent-read-video-menu-order-choice > span:last-child { min-width: 0 !important; overflow: hidden !important; text-overflow: ellipsis !important; }
#${translationMenuId} .fluent-read-video-menu-order-diagram { display: grid !important; gap: 3px !important; flex: 0 0 12px !important; width: 12px !important; }
#${translationMenuId} .fluent-read-video-menu-order-diagram > span { display: block !important; height: 2px !important; border-radius: 1px !important; }
#${translationMenuId} .fluent-read-video-menu-order-original { background: var(--fr-video-menu-text) !important; }
#${translationMenuId} .fluent-read-video-menu-order-translation { background: var(--fr-video-menu-brand-text) !important; width: 9px !important; }
#${translationMenuId} .fluent-read-video-menu-order-setting[data-active="false"] .fluent-read-video-menu-mode[aria-checked="true"] { background: var(--fr-video-menu-control) !important; box-shadow: inset 0 0 0 1px var(--fr-video-menu-border) !important; color: var(--fr-video-menu-muted) !important; }
#${translationMenuId} .fluent-read-video-menu-mode-shortcut {
display: inline-flex !important;
align-items: center !important;
justify-self: end !important;
max-width: 100% !important;
padding: 1px 6px !important;
border-radius: 9999px !important;
background: var(--fr-video-menu-control) !important;
color: var(--fr-video-menu-muted) !important;
font-size: 11px !important;
font-weight: 500 !important;
line-height: 1.4 !important;
white-space: nowrap !important;
overflow: hidden !important;
text-overflow: ellipsis !important;
}
#${translationMenuId}[data-layout="wide"] .fluent-read-video-menu-mode-shortcut {
flex: 1 0 100% !important;
width: fit-content !important;
margin-left: auto !important;
}
#${translationMenuId} .fluent-read-video-menu-mode-group,
#${translationMenuId} .fluent-read-video-menu-order-controls {
display: flex !important;
gap: 2px !important;
padding: 2px !important;
border-radius: 8px !important;
background: var(--fr-video-menu-control) !important;
}
#${translationMenuId} .fluent-read-video-menu-mode {
flex: 1 1 auto !important;
min-height: 32px !important;
padding: 0 4px !important;
color: var(--fr-video-menu-muted) !important;
font-size: 11px !important;
font-weight: 500 !important;
overflow: hidden !important;
text-overflow: ellipsis !important;
}
#${translationMenuId} .fluent-read-video-menu-mode:hover { color: var(--fr-video-menu-text) !important; }
#${translationMenuId} .fluent-read-video-menu-mode[aria-checked="true"] {
background: var(--fr-video-menu-brand-soft) !important;
box-shadow: inset 0 0 0 1px rgba(239, 71, 118, .32) !important;
color: var(--fr-video-menu-brand-text) !important;
font-weight: 600 !important;
}
#${translationMenuId} .fluent-read-video-menu-mode[data-mode="off"][aria-checked="true"] {
background: rgba(255, 255, 255, .14) !important;
box-shadow: none !important;
color: var(--fr-video-menu-text) !important;
}
#${translationMenuId} .fluent-read-video-menu-row {
display: flex !important;
align-items: center !important;
justify-content: space-between !important;
gap: 8px !important;
min-height: 26px !important;
padding: 0 0 0 4px !important;
}
#${translationMenuId} .fluent-read-video-menu-row-label {
flex: 1 1 auto !important;
min-width: 0 !important;
overflow: hidden !important;
color: var(--fr-video-menu-muted) !important;
text-overflow: ellipsis !important;
white-space: nowrap !important;
}
#${translationMenuId} .fluent-read-video-menu-timing-controls {
display: inline-flex !important;
flex: 0 0 auto !important;
align-items: center !important;
gap: 2px !important;
direction: ltr !important;
}
#${translationMenuId} .fluent-read-video-menu-step {
width: 24px !important;
height: 24px !important;
background: var(--fr-video-menu-control) !important;
}
#${translationMenuId} .fluent-read-video-menu-step:hover:not(:disabled) { background: var(--fr-video-menu-control-hover) !important; }
#${translationMenuId} .fluent-read-video-menu-step-reset { width: 24px !important; min-height: 24px !important; margin-right: 2px !important; background: transparent !important; color: var(--fr-video-menu-muted) !important; }
#${translationMenuId} .fluent-read-video-menu-step-reset:hover { color: var(--fr-video-menu-text) !important; }
#${translationMenuId} .fluent-read-video-menu-step-reset:disabled { display: none !important; }
#${translationMenuId} .fluent-read-video-menu-timing-value {
min-width: 40px !important;
color: var(--fr-video-menu-text) !important;
font-size: 11px !important;
font-variant-numeric: tabular-nums !important;
text-align: center !important;
}
#${translationMenuId} .fluent-read-video-menu-ai-group { container: fluent-read-video-ai / inline-size !important; }
@container fluent-read-video-ai (max-width: 190px) {
#${translationMenuId} .fluent-read-video-menu-ai:not([data-error="true"]):not([data-progress="determinate"]):not([data-downloading="true"]) .fluent-read-video-menu-value { display: none !important; }
}
@container fluent-read-video-ai (max-width: 120px) {
#${translationMenuId} .fluent-read-video-menu-ai:not([data-error="true"]) .fluent-read-video-menu-value { display: none !important; }
}
#${translationMenuId} .fluent-read-video-menu-ai {
position: relative !important;
width: 100% !important;
min-height: 34px !important;
padding: 0 8px !important;`;
}
