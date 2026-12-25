/**
 * @file src/features/video-subtitle/content/styles/panelCss.ts
 * 文件职责：提供视频字幕菜单、侧栏滚动面板与 X 小框视频紧凑交互样式片段，与其余样式分片按固定顺序拼装出完整 CSS。
 * 主要内容：导出 buildVideoSubtitlePanelCss 纯字符串构建函数，仅解构本分片实际引用的样式令牌并保持原始 CSS 字节完全一致。
 * 模块边界：纯字符串模块，不访问 DOM 或配置状态，由 videoSubtitleStyles.ts 统一编排导出。
 */
import type {VideoSubtitleStyleTokens} from './types';

export function buildVideoSubtitlePanelCss(tokens: VideoSubtitleStyleTokens): string {
  const {translationMenuId} = tokens;
  return `justify-content: flex-start !important;
gap: 6px !important;
overflow: hidden !important;
border-radius: 8px !important;
background: var(--fr-video-menu-brand-soft) !important;
box-shadow: inset 0 0 0 1px rgba(239, 71, 118, .3) !important;
color: var(--fr-video-menu-brand-text) !important;
}
#${translationMenuId} .fluent-read-video-menu-ai:hover:not(:disabled) { background: rgba(239, 71, 118, .28) !important; }
#${translationMenuId} .fluent-read-video-menu-ai[data-native="true"],
#${translationMenuId} .fluent-read-video-menu-ai[data-ready="true"] {
background: var(--fr-video-menu-control) !important;
box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .1) !important;
color: var(--fr-video-menu-text) !important;
}
#${translationMenuId} .fluent-read-video-menu-ai[data-ready="true"]:hover { background: var(--fr-video-menu-control-hover) !important; }
#${translationMenuId} .fluent-read-video-menu-ai:disabled[data-processing="true"] { opacity: 1 !important; }
#${translationMenuId} .fluent-read-video-menu-ai .fluent-read-video-menu-label {
flex: 0 1 auto !important;
min-width: 0 !important;
overflow: hidden !important;
font-size: 12px !important;
font-weight: 600 !important;
text-overflow: ellipsis !important;
}
#${translationMenuId} .fluent-read-video-menu-ai .fluent-read-video-menu-value {
flex: 0 1 auto !important;
min-width: 0 !important;
margin-left: auto !important;
overflow: hidden !important;
color: var(--fr-video-menu-muted) !important;
font-size: 11px !important;
font-variant-numeric: tabular-nums !important;
text-overflow: ellipsis !important;
}
#${translationMenuId} .fluent-read-video-menu-ai .fluent-read-video-menu-value:empty { display: none !important; }
#${translationMenuId} .fluent-read-video-menu-ai[data-downloading="true"] .fluent-read-video-menu-value,
#${translationMenuId} .fluent-read-video-menu-ai[data-progress="determinate"] .fluent-read-video-menu-value { flex: 0 0 auto !important; color: var(--fr-video-menu-brand-text) !important; font-weight: 600 !important; }
#${translationMenuId} .fluent-read-video-menu-ai[data-ready="true"] .fluent-read-video-menu-value { color: #8ce0c4 !important; }
#${translationMenuId} .fluent-read-video-menu-ai[data-error="true"] {
flex-wrap: wrap !important;
row-gap: 0 !important;
padding: 6px 8px !important;
}
#${translationMenuId} .fluent-read-video-menu-ai[data-error="true"] .fluent-read-video-menu-value {
flex: 1 0 100% !important;
margin: 0 !important;
padding-left: 20px !important;
color: #f5a3b8 !important;
white-space: normal !important;
overflow-wrap: anywhere !important;
display: -webkit-box !important;
-webkit-line-clamp: 2 !important;
-webkit-box-orient: vertical !important;
}
#${translationMenuId} .fluent-read-video-menu-progress {
position: absolute !important;
left: 0 !important;
bottom: 0 !important;
display: none !important;
width: 100% !important;
height: 2px !important;
background: var(--fr-video-menu-brand) !important;
transform-origin: left center !important;
transform: scaleX(var(--fluent-read-video-ai-progress-scale, 0)) !important;
transition: transform 220ms cubic-bezier(0.23, 1, 0.32, 1) !important;
}
#${translationMenuId} .fluent-read-video-menu-ai[data-progress="determinate"] .fluent-read-video-menu-progress { display: block !important; }
#${translationMenuId} .fluent-read-video-menu-ai[data-progress="indeterminate"] .fluent-read-video-menu-progress {
display: block !important;
width: 36% !important;
transform: none !important;
animation: fluent-read-video-menu-indeterminate 1.2s ease-in-out infinite !important;
}
@keyframes fluent-read-video-menu-indeterminate { from { transform: translateX(-100%); } to { transform: translateX(280%); } }
#${translationMenuId} .fluent-read-video-menu-downloads {
display: grid !important;
grid-template-columns: repeat(3, minmax(0, 1fr)) !important;
gap: 4px !important;
}
#${translationMenuId} .fluent-read-video-menu-format-select {
grid-column: 1 / -1 !important;
width: 100% !important;
min-height: 28px !important;
padding: 4px 8px !important;
border: 1px solid var(--fr-video-menu-border) !important;
border-radius: 6px !important;
color: var(--fr-video-menu-text) !important;
background: var(--fr-video-menu-control) !important;
font: inherit !important;
font-size: 11px !important;
cursor: pointer !important;
}
#${translationMenuId} .fluent-read-video-menu-format-select:hover {
background: var(--fr-video-menu-control-hover) !important;
}
#${translationMenuId} .fluent-read-video-menu-format-select:focus-visible {
outline: 2px solid var(--fr-video-menu-brand-text) !important;
outline-offset: -2px !important;
}
#${translationMenuId} .fluent-read-video-menu-format-select option {
background: var(--fr-video-menu-surface) !important;
color: var(--fr-video-menu-text) !important;
}
#${translationMenuId} .fluent-read-video-menu-download {
flex-direction: column !important;
gap: 1px !important;
min-height: 38px !important;
padding: 4px 4px !important;
font-size: 11px !important;
background: var(--fr-video-menu-control) !important;
color: var(--fr-video-menu-text) !important;
}
#${translationMenuId} .fluent-read-video-menu-download:hover:not(:disabled) { background: var(--fr-video-menu-control-hover) !important; color: var(--fr-video-menu-text) !important; }
#${translationMenuId} .fluent-read-video-menu-download .fluent-read-video-menu-icon { width: 13px !important; height: 13px !important; }
#${translationMenuId} .fluent-read-video-menu-download .fluent-read-video-menu-label { min-width: 0 !important; overflow: hidden !important; text-overflow: ellipsis !important; }
#${translationMenuId} .fluent-read-video-menu-download[aria-busy="true"] { opacity: 1 !important; }
#${translationMenuId} .fluent-read-video-menu-download[aria-busy="true"] .fluent-read-video-menu-icon { display: none !important; }
#${translationMenuId} .fluent-read-video-menu-download[aria-busy="true"]::before {
content: "" !important;
display: block !important;
flex: 0 0 auto !important;
width: 9px !important;
height: 9px !important;
margin: 0 2px !important;
border: 1.5px solid rgba(255, 255, 255, .28) !important;
border-top-color: var(--fr-video-menu-brand-text) !important;
border-radius: 50% !important;
animation: fluent-read-video-download-spin .72s linear infinite !important;
}
#${translationMenuId} .fluent-read-video-menu-download-status {
margin: -2px 0 0 !important;
padding: 0 4px 2px !important;
color: var(--fr-video-menu-muted) !important;
font-size: 11px !important;
overflow-wrap: anywhere !important;
}
#${translationMenuId} .fluent-read-video-menu-download-status:empty,
#${translationMenuId}[data-measuring] .fluent-read-video-menu-download-status { display: none !important; }
#${translationMenuId} .fluent-read-video-menu-export {
display: grid !important;
grid-template-columns: minmax(0, 1fr) !important;
gap: 4px !important;
min-width: 0 !important;
width: 100% !important;
}
#${translationMenuId} .fluent-read-video-menu-reading,
#${translationMenuId} .fluent-read-video-menu-reading-feedback { display: contents !important; }
#${translationMenuId} .fluent-read-video-menu-reading-header { flex: 0 0 auto !important; }
#${translationMenuId} .fluent-read-video-menu-reading-toggle {
position: relative !important;
width: 28px !important;
height: 28px !important;
padding: 3px !important;
border: 1px solid transparent !important;
background: transparent !important;
color: var(--fr-video-menu-muted) !important;
}
#${translationMenuId} .fluent-read-video-menu-reading-toggle .fluent-read-video-menu-icon { width: 20px !important; height: 20px !important; stroke-width: 1.7 !important; }
#${translationMenuId} .fluent-read-video-menu-reading-toggle[aria-checked="false"]:is(:hover, :focus-visible):not(:disabled) {
background: var(--fr-video-menu-control) !important;
color: var(--fr-video-menu-text) !important;
}
#${translationMenuId} .fluent-read-video-menu-reading-toggle[aria-checked="true"] {
background: var(--fr-video-menu-brand-soft) !important;
border-color: rgba(239, 71, 118, .32) !important;
color: var(--fr-video-menu-brand-text) !important;
}
#${translationMenuId} .fluent-read-video-menu-reading-toggle[aria-checked="true"]:hover:not(:disabled) {
background: rgba(239, 71, 118, .28) !important;
}
#${translationMenuId} .fluent-read-video-menu-reading-help {
padding: 9px !important;
border: 1px solid var(--fr-video-menu-border) !important;
border-radius: 8px !important;
background: var(--fr-video-menu-control) !important;
font-size: 11px !important;
line-height: 1.55 !important;
white-space: normal !important;
overflow-wrap: anywhere !important;
}
#${translationMenuId} .fluent-read-video-menu-reading-help[popover] {
position: fixed !important;
inset: auto !important;
top: var(--fr-reading-help-top, 8px) !important;
left: var(--fr-reading-help-left, 8px) !important;
margin: 0 !important;
width: var(--fr-reading-help-width, 280px) !important;
max-height: var(--fr-reading-help-max-height, calc(100vh - 16px)) !important;
overflow: auto !important;
background: var(--fr-video-menu-surface) !important;
color: var(--fr-video-menu-text) !important;
box-shadow: var(--fr-video-menu-shadow) !important;
}
#${translationMenuId} .fluent-read-video-menu-reading-help::backdrop { background: transparent !important; pointer-events: none !important; }
#${translationMenuId} .fluent-read-video-menu-reading-help p { margin: 0 !important; padding: 0 !important; }
#${translationMenuId} .fluent-read-video-menu-reading-example {
display: grid !important;
gap: 2px !important;
margin: 8px 0 !important;
padding: 7px 9px !important;
border-radius: 6px !important;
background: var(--fr-video-menu-surface) !important;
}
#${translationMenuId} .fluent-read-video-menu-reading-example-label,
#${translationMenuId} .fluent-read-video-menu-reading-note { color: var(--fr-video-menu-muted) !important; font-size: 11px !important; }
#${translationMenuId} .fluent-read-video-menu-reading-example-text { color: var(--fr-video-menu-brand-text) !important; }
#${translationMenuId} .fluent-read-video-menu-reading-help .fluent-read-video-menu-reading-note + p { margin-top: 6px !important; }
#${translationMenuId} .fluent-read-video-menu-reading > .fluent-read-video-menu-source-hint { padding: 0 4px !important; }
#${translationMenuId} .fluent-read-video-menu-download-toggle {
flex: 0 0 28px !important;
width: 28px !important;
height: 28px !important;
padding: 3px !important;
color: var(--fr-video-menu-muted) !important;
}
#${translationMenuId} .fluent-read-video-menu-download-toggle:hover { color: var(--fr-video-menu-text) !important; background: var(--fr-video-menu-control) !important; }
#${translationMenuId} .fluent-read-video-menu-download-toggle[aria-expanded="true"] { color: var(--fr-video-menu-brand-text) !important; background: var(--fr-video-menu-brand-soft) !important; }
#${translationMenuId} .fluent-read-video-menu-export .fluent-read-video-menu-download {
flex-direction: row !important;
gap: 4px !important;
min-height: 28px !important;
padding: 4px !important;
}
#${translationMenuId}[data-view="export-prompt"] .fluent-read-video-model-prompt.fluent-read-video-export-prompt { display: flex !important; flex-direction: column !important; gap: 8px !important; }
#${translationMenuId} .fluent-read-video-export-actions { flex-wrap: wrap !important; }
#${translationMenuId} .fluent-read-video-export-actions button { white-space: normal !important; }
#${translationMenuId} .fluent-read-video-model-prompt {
display: grid !important;
grid-template-columns: minmax(0, 1fr) !important;
gap: 6px !important;
margin: 0 !important;
padding: 0 2px !important;
}
#${translationMenuId} .fluent-read-video-model-prompt-head {
display: flex !important;
align-items: center !important;
gap: 5px !important;
min-height: 20px !important;
padding: 0 2px !important;
color: var(--fr-video-menu-brand-text) !important;
}
#${translationMenuId} .fluent-read-video-model-prompt-title {
flex: 1 1 auto !important;
min-width: 0 !important;
color: var(--fr-video-menu-text) !important;
font-size: 12px !important;
font-weight: 600 !important;
}
#${translationMenuId} .fluent-read-video-model-prompt-description {
margin: 0 !important;
padding: 0 2px !important;
color: var(--fr-video-menu-muted) !important;
font-size: 11px !important;
line-height: 1.4 !important;
}
#${translationMenuId} .fluent-read-video-model-options {
display: grid !important;
grid-template-columns: repeat(3, minmax(0, 1fr)) !important;
align-items: stretch !important;
gap: 4px !important;
}
#${translationMenuId} .fluent-read-video-model-option {
position: relative !important;
display: flex !important;
flex-direction: column !important;
align-items: center !important;
justify-content: center !important;
gap: 2px !important;
width: 100% !important;
min-height: 44px !important;
padding: 6px 4px !important;
border-radius: 8px !important;
background: var(--fr-video-menu-control) !important;
box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .05) !important;
text-align: center !important;
white-space: normal !important;
}
#${translationMenuId} .fluent-read-video-model-option:hover { background: var(--fr-video-menu-control-hover) !important; }
#${translationMenuId} .fluent-read-video-model-option[aria-checked="true"] {
background: var(--fr-video-menu-brand-soft) !important;
box-shadow: inset 0 0 0 1px rgba(244, 101, 144, .62) !important;
}
#${translationMenuId} .fluent-read-video-model-option-radio { display: none !important; }
#${translationMenuId} .fluent-read-video-model-option-name {
display: inline-flex !important;
flex-wrap: wrap !important;
align-items: center !important;
justify-content: center !important;
gap: 2px 3px !important;
min-width: 0 !important;
color: var(--fr-video-menu-text) !important;
font-size: 12px !important;
font-weight: 600 !important;
line-height: 1.25 !important;
white-space: normal !important;
}
#${translationMenuId} .fluent-read-video-model-option-badge {
max-width: 100% !important;
padding: 0 3px !important;
border-radius: 9999px !important;
background: rgba(244, 101, 144, .22) !important;
color: var(--fr-video-menu-brand-text) !important;
font-size: 11px !important;
font-weight: 600 !important;
line-height: 1.3 !important;
white-space: nowrap !important;
overflow: hidden !important;
text-overflow: ellipsis !important;
}
#${translationMenuId} .fluent-read-video-model-option-size {
color: var(--fr-video-menu-muted) !important;
font-size: 11px !important;
font-variant-numeric: tabular-nums !important;
white-space: nowrap !important;
}
#${translationMenuId} .fluent-read-video-model-option-size.is-downloaded { color: #8ce0c4 !important; }
#${translationMenuId} .fluent-read-video-model-option-hint {
position: absolute !important;
width: 1px !important;
height: 1px !important;
margin: 0 !important;
padding: 0 !important;
overflow: hidden !important;
clip-path: inset(50%) !important;
white-space: nowrap !important;
}
#${translationMenuId} .fluent-read-video-model-prompt-actions {
display: flex !important;
flex-wrap: wrap !important;
justify-content: flex-end !important;
gap: 5px !important;
padding-top: 2px !important;
}
#${translationMenuId} .fluent-read-video-model-prompt-actions button {
flex: 0 1 auto !important;
max-width: 100% !important;
min-height: 26px !important;
padding: 3px 10px !important;
border-radius: 7px !important;`;
}
