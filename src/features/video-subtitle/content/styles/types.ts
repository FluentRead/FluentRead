/**
 * @file src/features/video-subtitle/content/styles/types.ts
 * 文件职责：定义视频字幕样式构建所需的 DOM 标识与状态类名令牌接口，打破主门面与样式分片之间的类型依赖循环。
 * 主要内容：导出 VideoSubtitleStyleTokens 纯类型契约，覆盖字幕层、卡拉 OK、播放器按钮、菜单与回退控件全部标识符。
 * 模块边界：仅包含纯 TypeScript 接口声明，零运行时代码与零外部模块依赖。
 */
export interface VideoSubtitleStyleTokens {
  aiCaptionContainerId: string;
  captionSegmentClass: string;
  translationLayerId: string;
  subtitleScrollHostId: string;
  subtitlePanelId: string;
  subtitlePanelActiveClass: string;
  translationOverlayId: string;
  normalizedCaptionOverlayId: string;
  readingOverlayId: string;
  displayTranslationOnlyClass: string;
  karaokeUnitClass: string;
  karaokeStateAttribute: string;
  karaokeTextAttribute: string;
  karaokeFillProperty: string;
  normalizedCaptionActiveClass: string;
  displayOriginalOnlyClass: string;
  displayHiddenClass: string;
  nativeCaptionHiddenClass: string;
  normalizedCaptionClass: string;
  nativeCueHiddenClass: string;
  translationButtonId: string;
  playerProgressAttribute: string;
  translationActiveClass: string;
  playerStatusAttribute: string;
  fallbackControlsClass: string;
  playerHostClass: string;
  playerActiveAttribute: string;
  fallbackVisibleAttribute: string;
  translationMenuId: string;
}
