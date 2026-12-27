/**
 * @file src/features/video-subtitle/content/youtubeControlsScope.ts
 * 文件职责：只读确定 YouTube 字幕避让控件所属的同视频范围（含移动观看页与桌面/移动 Shorts）。
 * 主要内容：移动观看页沿用 player-container 容器校验；桌面 Shorts 支持新版 ViewModel 与旧版 ytd-reel-video-renderer（不依赖 is-active），移动 Shorts 支持无 ytp-mweb-player 类名的 #movie_player；均验证与当前播放器共享唯一 video，并仅收集具体控件/元数据/进度条/操作栏矩形（排除整屏遮罩根节点）。
 * 模块边界：只提供查询范围、Shorts 范围识别和原生控件选择器，不改变播放器定位、菜单挂载、宿主样式或媒体状态。
 */

export const YOUTUBE_SUBTITLE_CONTROLS_SELECTOR = [
  '.ytp-chrome-bottom',
  '.player-controls-bottom',
  '.ytm-player-controls',
  '.ytp-right-controls',
  '.player-controls-top',
  '.player-controls-middle-core-buttons',
  'player-middle-controls.player-controls-middle',
  '.ytPlayerProgressBarDragContainer',
  'ytd-reel-video-renderer .player-controls',
  'ytd-reel-video-renderer #scrubber',
  '.ytReelPlayerOverlayViewModelMetadataContainer',
  'yt-reel-metapanel-view-model',
  '.ytReelPlayerOverlayViewModelActionsContainer',
  'yt-progress-bar.ytPlayerProgressBarHost',
  'ytd-reel-player-header-renderer',
  'reel-player-header-renderer',
  'ytd-reel-player-overlay-renderer #actions',
  'ytd-reel-player-overlay-renderer #metapanel',
].join(', ');

function scopeOwnsOnlyVideo(scope: HTMLElement, video: HTMLMediaElement): boolean {
  const videos = scope.querySelectorAll('video');
  return videos.length === 1 && videos[0] === video;
}

function resolveYoutubeControlsScope(
  player: HTMLElement,
  video: HTMLMediaElement | null,
): {scope: HTMLElement; kind: 'player' | 'mweb' | 'shorts'} {
  if (!video || !player.contains(video)) return {scope: player, kind: 'player'};
  // 桌面 Shorts（新版 ViewModel 与旧版均位于 ytd-reel-video-renderer 内，不依赖 is-active 属性）。
  if (player.matches('#shorts-player') || player.closest('ytd-reel-video-renderer, #reel-video-renderer')) {
    const reelScope = player.closest<HTMLElement>('ytd-reel-video-renderer, #reel-video-renderer');
    if (reelScope && scopeOwnsOnlyVideo(reelScope, video)) return {scope: reelScope, kind: 'shorts'};
    return {scope: player, kind: 'player'};
  }
  const container = player.closest<HTMLElement>('div#player-container-id.player-container');
  if (!container || !scopeOwnsOnlyVideo(container, video)) return {scope: player, kind: 'player'};
  // 移动 YouTube Shorts 的 #movie_player 可能带或不带 ytp-mweb-player；优先识别 Shorts 容器避免误判为普通观看页。
  if (player.matches('div#movie_player.html5-video-player')
    && container.querySelector('#player-shorts-container, shorts-page, shorts-carousel')) {
    return {scope: container, kind: 'shorts'};
  }
  // 移动 YouTube 观看页（ytp-mweb-player）。
  if (player.matches('div#movie_player.html5-video-player.ytp-mweb-player')) {
    return {scope: container, kind: 'mweb'};
  }
  return {scope: player, kind: 'player'};
}

/** 判断播放器是否处于可安全扩展到外层 Shorts 覆盖容器的同视频范围。 */
export function isYoutubeShortsControlsScope(
  player: HTMLElement,
  video: HTMLMediaElement | null = player.querySelector('video'),
): boolean {
  return resolveYoutubeControlsScope(player, video).kind === 'shorts';
}

/** 移动 YouTube 与 Shorts 将控件/元数据放在播放器外；不能因此把其他视频或整页纳入字幕安全区。 */
export function getYoutubeSubtitleControlsScope(
  player: HTMLElement,
  video: HTMLMediaElement | null = player.querySelector('video'),
): HTMLElement {
  return resolveYoutubeControlsScope(player, video).scope;
}
