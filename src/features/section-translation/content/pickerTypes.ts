/**
 * @file src/features/section-translation/content/pickerTypes.ts
 * 文件职责：定义局部翻译区域选择器在手势监听、划选算法与控制器之间共享的公共接口、拖拽状态结构及时间/阈值常量。
 * 主要内容：导出 SectionRememberChoice、SectionPickerOptions、PickerSession、PickerDragState，以及悬停稳定窗、盘点延迟、指针容差、确认动画和事件拦截常量表。
 * 模块边界：仅声明类型与只读常量，不依赖浏览器运行态或 DOM 实例；由 picker.ts、pickerDrag.ts 与 pickerController.ts 共同引用。
 */
import type {SectionLabelSummary} from '../core';
import type {SectionPickerPoint} from './pickerOverlay';

export interface SectionRememberChoice {
    readonly site: string;
    readonly mode: 'auto' | 'remind';
}

export interface SectionPickerOptions {
    /** 进入选择模式时已知的指针位置；快捷键进入时可立即高亮鼠标下的区域。 */
    initialPoint?: SectionPickerPoint | null;
    /** 盘点区域状态，决定标签显示翻译、恢复原文还是无可翻译内容。 */
    inspect(element: Element | readonly Element[]): SectionLabelSummary;
    /** 用户确认区域后调用；此时选择模式已经退出，网页恢复正常交互。 */
    onPick(element: Element | readonly Element[]): void;
    /** 当前地址可记忆的网站及路径范围；无此端口时维持一次性选择。 */
    rememberScopes?: {readonly site: string; readonly path: string};
    /** 仅成功持久化后退出；失败或旧选区结果保留当前选择供重试。 */
    onRemember?(element: Element | readonly Element[], choice: SectionRememberChoice): Promise<boolean>;
    /** 界面文案解析，按当前界面语言返回文字。 */
    text(key: string, params?: Readonly<Record<string, string | number>>): string;
    /** 选择期间再次按下进入快捷键即退出。 */
    isExitHotkey?(event: KeyboardEvent): boolean;
    /** 焦点在输入场景时方向键与 Enter 留给网页。 */
    isEditing?(event: KeyboardEvent): boolean;
}

export interface PickerSession {
    dispose(confirmed: boolean): void;
}

export interface PickerDragState {
    id: number;
    start: SectionPickerPoint;
    last: SectionPickerPoint;
    points: SectionPickerPoint[];
    anchor: Element | null;
    moved: boolean;
}

export const INSPECT_DELAY_MS = 90;
export const TARGET_SETTLE_MS = 80;
export const POINTER_TOLERANCE = 6;
export const CONFIRM_ANIMATION_MS = 320;
export const TOPMOST_NOTICE_MS = 1200;

/** 选择期间这些指针事件不交给网页，避免链接跳转、按钮触发、拖拽或划词浮层。 */
export const INTERCEPTED_MOUSE_EVENTS = ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick'] as const;
/** 悬停卡片、下拉菜单等网页悬停反应会遮挡目标区域，选择期间一并屏蔽。 */
export const SUPPRESSED_HOVER_EVENTS = ['pointerover', 'mouseover'] as const;
