/**
 * @file src/features/video-subtitle/content/videoSubtitleStyles.ts
 * 文件职责：集中维护视频双语字幕覆盖层、播放器控制按钮、交互菜单及 Shadow Root 复用的完整 CSS 样式表生成逻辑。
 * 主要内容：重导出 VideoSubtitleStyleTokens 并按固定顺序组合 styles/ 下的 overlay、toolbar、panel、responsive 四个纯字符串子模块，保证输出 CSS 逐字节不变。
 * 模块边界：纯字符串构建模块，不直接访问 DOM、window 或配置状态，也不反向依赖 ui.ts，避免产生循环引用。
 */
import {buildVideoSubtitleOverlayCss} from './styles/overlayCss';
import {buildVideoSubtitleToolbarCss} from './styles/toolbarCss';
import {buildVideoSubtitlePanelCss} from './styles/panelCss';
import {buildVideoSubtitleResponsiveCss} from './styles/responsiveCss';
export type {VideoSubtitleStyleTokens} from './styles/types';
import type {VideoSubtitleStyleTokens} from './styles/types';

export function buildVideoSubtitleStyleText(tokens: VideoSubtitleStyleTokens): string {
  return [
    buildVideoSubtitleOverlayCss(tokens),
    buildVideoSubtitleToolbarCss(tokens),
    buildVideoSubtitlePanelCss(tokens),
    buildVideoSubtitleResponsiveCss(tokens),
  ].join("\n");
}
