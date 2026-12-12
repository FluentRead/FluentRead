/**
 * @file src/features/floating-ball/types.ts
 * 文件职责：定义悬浮球 feature 在运行时与视图之间传递的展示契约类型，让高级外观配置有唯一的结构来源。
 * 主要内容：FloatingBallPresentation 描述展示与点击设置，FloatingBallHideScope 区分本次、网站和全局的隐藏动作。
 * 模块边界：本文件只包含类型声明，不读取配置、不包含默认值推导，也不触碰 DOM；归一化属于 core/config，装配与订阅属于 content/runtime，渲染属于 ui。
 */
import type {FloatingBallClickAction, FloatingBallToolsDisplay} from '@/src/core/config/model';

export type FloatingBallHideScope = 'page' | 'site' | 'global';

export type FloatingBallDisplayMode = 'bilingual' | 'single';

/** 当前页面译文显示模式与站点固定仅译文约束；由 content/runtime 同步给悬浮球。 */
export interface FloatingBallDisplayModeState {
  /** 当前页面生效的显示模式：双语对照或仅译文。 */
  mode: FloatingBallDisplayMode;
  /** 当前网站是否被 translationOnlyDomains 固定为仅译文。 */
  locked: boolean;
}

export interface FloatingBallHighlightStatus {
  available: boolean;
  active: boolean;
}

export interface FloatingBallHighlightPort {
  isSupported(): boolean;
  isActive(): boolean;
  subscribe(listener: (active: boolean) => void): () => void;
  toggle(event: MouseEvent): void;
}

/** 悬浮球的高级外观与交互参数；由 content/runtime 依据实时配置提供给组件。 */
export interface FloatingBallPresentation {
  /** 主题模式，沿用扩展的外观设置。 */
  theme: string;
  /** 辅助翻译与设置按钮的显示方式：悬停展开、始终显示或完全隐藏。 */
  toolsDisplay: FloatingBallToolsDisplay;
  /** 指针停留多久（毫秒）后展开按钮；0 表示立即展开。 */
  hoverDelay: number;
  /** 点击悬浮球主体时执行的动作；扩展的设置动作在球旁显示当前网页的快捷面板。 */
  clickAction: FloatingBallClickAction;
  /** 是否使用更小的悬浮球尺寸。 */
  compact: boolean;
  /** 是否显示独立的设置入口按钮；扩展在按钮旁显示页内快捷面板，用户脚本保留原设置入口。 */
  settingsEntryVisible: boolean;
  /** 收起状态下的不透明度百分比（20-100）。 */
  collapsedOpacity: number;
  /** 收起或常驻状态下，悬浮球主体到视口边缘的水平距离（px，可为负数）。 */
  defaultMargin: number;
  /** 鼠标悬停展开时，悬浮球主体到视口边缘的水平距离（px，可为负数）。 */
  popoutMargin: number;
}
