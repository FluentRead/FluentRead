/**
 * @file src/features/image-translation/content/controls.ts
 * 失败层级：错误时仅突出语言准备、模型、服务或重试中的一个主操作，其余动作放入默认收起的原生详情；状态变化仍由同一操作条承接。
 * 文件职责：创建图片翻译的极简纯图标角标操作条与居中毛玻璃旋转指示器，支持单图反馈、单图按住对比原图与一键重译、不遮挡阅读的漫画模式与单页悬停微胶囊，支持取消、重试、单页原图切换与重译以及首次语言准备和设置导航。
 * 主要内容：单图提供左下角无框低饱和图标入口、居中纯图标毛玻璃旋转加载球（悬停切换取消图标，首次下载资源时平滑展开百分比胶囊）、纯图标已译微胶囊与全文详情；支持按场景控制是否在文案旁显示百分比，避免常规翻译阶段文字抖动；缺资源回退的已有译文在状态探测或失败时保留可见主入口和展开面板，普通加载与错误仍默认隐藏旧阅读器；文字面板记录实际触发入口并按焦点所有权归还，入口消失时仅回退到同一结果的可见文字按钮，品牌提示沿用注入的界面本地化端口；漫画处理时在图片可见边缘延迟显示同质感极简圆环，暂停会话后的单页排队可取消，失败时在同一边缘提供紧凑的重试、详情及设置入口，恢复动作先于独立滚动的长错误详情，完成页在未悬停或聚焦时完全隐藏，悬停或键盘聚焦才按需显现轻量单页原图/译图切换与重新翻译微胶囊，不展开常驻阅读面板；任务旋转独立于装饰动画开关并保留系统减少动态效果偏好。
 * 模块边界：仅操作所属 Shadow DOM，不读取配置、不访问网络、不持有图片请求；业务动作及生命周期由 content/runtime 注入。
 */
import shadowTokensCss from '@/src/ui/styles/shadow-tokens.css?inline';
import {createImageTextReader, IMAGE_READER_CSS, isArticleReaderLines, type ImageReaderLanguages, type ImageReaderLine} from './textReader';
import imageControlsCss from '../ui/image-controls.css?inline';
import brandIcon from '../../../../public/icon/32.png?inline';
import {
    applyControlsUpdate,
    canReadControls,
    createControlsDom,
    ISOLATED_CONTROL_EVENTS,
    mayFocusReader,
    refreshControlsLanguage,
    type ControlsDomRefs,
    type ControlsRuntimeState,
    type ImageControlPhase,
    type ImageControlsActions,
    type ImageControlsUpdateOptions,
} from './controlsDom';

export type {ImageControlPhase, ImageSettingsSection} from './controlsDom';

const IMAGE_EXPORT_MENU_CSS = `
.fr-image-controls[data-phase=translated] .fr-image-more {position:relative;margin-left:2px;}
.fr-image-controls[data-phase=translated] .fr-image-more > summary {display:inline-flex;align-items:center;justify-content:center;min-height:24px;padding:0 var(--fr-space-2);border-radius:var(--fr-radius-sm);font-size:var(--fr-text-xs);font-weight:500;color:var(--fr-color-muted);transition:background-color var(--fr-duration-instant) var(--fr-ease-out),color var(--fr-duration-instant) var(--fr-ease-out);}
.fr-image-controls[data-phase=translated] .fr-image-more > summary:hover {background:var(--fr-nav-hover);color:var(--fr-color-ink);}
.fr-image-controls[data-phase=translated] .fr-image-more > summary:focus-visible {outline:var(--fr-focus-width) solid var(--fr-focus-color);outline-offset:1px;}
.fr-image-controls[data-phase=translated] .fr-image-more > div {position:absolute;left:0;bottom:calc(100% + var(--fr-space-1));display:flex;flex-direction:column;min-width:max-content;padding:var(--fr-space-1);border:1px solid var(--fr-color-line);border-radius:var(--fr-radius-md);background:var(--fr-color-surface);box-shadow:var(--fr-shadow-md);z-index:4;}
.fr-image-controls .fr-image-export,.fr-image-controls .fr-image-copy {width:auto;min-height:26px;padding:0 var(--fr-space-2);border-radius:var(--fr-radius-xs);color:var(--fr-color-ink);font-size:var(--fr-text-xs);font-weight:500;white-space:nowrap;transition:background-color var(--fr-duration-instant) var(--fr-ease-out),color var(--fr-duration-instant) var(--fr-ease-out);}
.fr-image-controls .fr-image-export:hover,.fr-image-controls .fr-image-copy:hover {background:var(--fr-color-surface-hover);color:var(--fr-color-ink);}
.fr-image-controls .fr-image-export:focus-visible,.fr-image-controls .fr-image-copy:focus-visible {outline:var(--fr-focus-width) solid var(--fr-focus-color);outline-offset:1px;}
.fr-image-controls .fr-image-copy[data-copy-state=copied] {color:var(--fr-success);}
.fr-image-controls .fr-image-copy[data-copy-state=failed] {color:var(--fr-danger);}
.fr-image-controls[data-manga-actions=true] .fr-image-more > summary {min-height:22px;padding:0 var(--fr-space-2);border-radius:var(--fr-radius-full);color:var(--fr-on-brand);}
.fr-image-controls[data-theme=dark] .fr-image-more > div {background:var(--fr-color-surface);border-color:var(--fr-color-line);}
@media (prefers-reduced-motion: reduce) {.fr-image-controls[data-phase=translated] .fr-image-more > summary,.fr-image-controls .fr-image-export,.fr-image-controls .fr-image-copy {transition:none;}}
@media (forced-colors: active) {.fr-image-controls[data-phase=translated] .fr-image-more > div {border-color:CanvasText;background:Canvas;color:CanvasText;}.fr-image-controls .fr-image-export:focus-visible,.fr-image-controls .fr-image-copy:focus-visible,.fr-image-controls[data-phase=translated] .fr-image-more > summary:focus-visible {outline-color:Highlight;}}
@media (any-pointer: coarse) {.fr-image-controls[data-phase=translated] .fr-image-more > summary,.fr-image-controls .fr-image-export,.fr-image-controls .fr-image-copy {min-height:32px;padding:0 var(--fr-space-3);}}
`;

// 基础颜色和字体由 shadow-tokens.css 与 reader CSS 在所属 Shadow UI 内统一声明，避免重复打包及宿主变量串入。
export const IMAGE_CONTROLS_CSS = shadowTokensCss + IMAGE_READER_CSS
    + `.fr-image-controls,.fr-image-feedback{--fr-image-icon:url("${brandIcon}")}` + imageControlsCss + IMAGE_EXPORT_MENU_CSS;

function createControlsEventHandlers(
    dom: ControlsDomRefs,
    state: ControlsRuntimeState,
    details: HTMLElement,
    reader: ReturnType<typeof createImageTextReader>,
    actions: ImageControlsActions,
    handlers: {
        cancelPeek: (suppress?: boolean) => void;
        openReader: (trigger: HTMLElement) => void;
        refreshVisibility: () => void;
    },
) {
    const handleButtonPointerDown = (event: PointerEvent) => {
        if (!event.isTrusted || state.disposed || !state.peekable || event.button !== 0) return;
        handlers.cancelPeek(false);
        state.peekTimer = setTimeout(() => {
            state.peekTimer = null;
            state.peeking = true;
            dom.element.dataset.peeking = 'true';
            actions.onPeekOriginal?.(true);
        }, 180);
    };
    const handleButtonPointerUp = () => handlers.cancelPeek(true);
    const handleButtonPointerAbort = () => handlers.cancelPeek(false);
    const handleClick = (event: MouseEvent) => {
        if (!event.isTrusted || state.disposed) return;
        event.stopPropagation();
        const target = event.target;
        if (target === dom.button) {
            if (state.suppressClick) {state.suppressClick = false; return;}
            if (state.phase === 'error' && dom.feedback.dataset.preparation === 'true') actions.onDismiss?.();
            else actions.onAction();
        }
        if (target === dom.prepare) actions.onPrepare();
        if (target === dom.modelSettings) actions.onSettings?.('settings-services');
        if (target === dom.serviceSettings) actions.onSettings?.('settings-image-translation');
        if (target === dom.dismiss) actions.onDismiss?.();
        if (target === dom.retranslate) actions.onRetranslate?.();
        if (target === dom.partialFailure) {
            if (dom.feedback.dataset.manga === 'true') {
                if (!actions.onWarning || actions.onWarning(event) === false) actions.onRetranslate?.();
            } else if (details.hidden) {
                handlers.openReader(dom.partialFailure);
            }
        }
        if (target === dom.exportImage) {dom.more.open = false; actions.onExportImage?.();}
        if (target === dom.copyImage) {actions.onCopyImage?.();}
        if (target === dom.inspect) {
            if (details.hidden) handlers.openReader(dom.inspect);
            else {reader.close(); actions.onInspect?.(); handlers.refreshVisibility();}
        }
    };
    const focusIn = (event: FocusEvent) => {
        // 鼠标点击也会产生焦点；只有键盘可见焦点才在离开图片后保留入口。
        state.focused = state.returningFocus || (event.target as Element).matches(':focus-visible');
        handlers.refreshVisibility();
    };
    const focusOut = (event: FocusEvent) => {
        const target = event.relatedTarget as Node | null;
        state.focused = Boolean(target && (dom.element.contains(target) || details.contains(target))
            && (state.returningFocus || (target as Element).matches(':focus-visible')));
        handlers.refreshVisibility();
    };
    const isolate = (event: Event) => event.stopPropagation();
    const handleWarning = (event: MouseEvent) => {
        if (!event.isTrusted || state.disposed) return;
        event.stopPropagation();
        if (dom.feedback.dataset.manga === 'true') actions.onWarning?.(event);
        else if (state.hasLines && details.hidden) handlers.openReader(dom.warningButton);
    };
    return {
        handleButtonPointerDown, handleButtonPointerUp, handleButtonPointerAbort,
        handleClick, focusIn, focusOut, isolate, handleWarning,
    };
}

function bindControlsEvents(
    dom: ControlsDomRefs,
    state: ControlsRuntimeState,
    details: HTMLElement,
    reader: ReturnType<typeof createImageTextReader>,
    actions: ImageControlsActions,
    handlers: {
        cancelPeek: (suppress?: boolean) => void;
        openReader: (trigger: HTMLElement) => void;
        refreshVisibility: () => void;
    },
): () => void {
    const bound = createControlsEventHandlers(dom, state, details, reader, actions, handlers);
    const toggleListeners = (mode: 'add' | 'remove') => {
        const op = mode === 'add' ? 'addEventListener' : 'removeEventListener';
        dom.element[op]('focusin', bound.focusIn as EventListener);
        dom.element[op]('focusout', bound.focusOut as EventListener);
        details[op]('focusin', bound.focusIn as EventListener);
        details[op]('focusout', bound.focusOut as EventListener);
        // 只隔离本操作条的输入，绝不在 document 注册会影响宿主快捷键/滚轮的监听器。
        dom.element[op]('click', bound.handleClick as EventListener);
        dom.row[op]('click', bound.handleClick as EventListener);
        dom.button[op]('pointerdown', bound.handleButtonPointerDown as EventListener);
        dom.button[op]('pointerup', bound.handleButtonPointerUp);
        dom.button[op]('pointercancel', bound.handleButtonPointerAbort);
        dom.button[op]('pointerleave', bound.handleButtonPointerAbort);
        dom.button[op]('blur', bound.handleButtonPointerAbort);
        for (const event of ISOLATED_CONTROL_EVENTS) {
            dom.element[op](event, bound.isolate);
            dom.row[op](event, bound.isolate);
            dom.feedback[op](event, bound.isolate);
        }
        dom.warningButton[op]('click', bound.handleWarning as EventListener);
        dom.feedback[op]('click', bound.isolate);
    };
    toggleListeners('add');
    return () => toggleListeners('remove');
}

function createInitialControlsState(): ControlsRuntimeState {
    return {
        readerTrigger: null, returningFocus: false, hovered: true, focused: false,
        hasLines: false, articleMode: false, phase: 'idle', retainedReading: false, sourceMessage: '翻译图片',
        progress: undefined, showPercent: true, disposed: false, peekable: false,
        peeking: false, suppressClick: false, peekTimer: null,
        copyFeedback: 'idle', copyTimer: null,
    };
}

function handleReaderClose(
    dom: ControlsDomRefs,
    state: ControlsRuntimeState,
    ownedFocus: boolean,
    refreshVisibility: () => void,
): void {
    dom.inspect.setAttribute('aria-expanded', 'false');
    const trigger = state.readerTrigger;
    state.readerTrigger = null;
    const readable = canReadControls(state);
    const canInspect = readable && !dom.inspect.hidden
        && dom.feedback.dataset.manga !== 'true' && dom.inspect.isConnected;
    const canPartialFailure = readable && trigger === dom.partialFailure
        && !dom.partialFailure.hidden && dom.partialFailure.isConnected;
    const available = readable && trigger === dom.warningButton && !dom.feedback.hidden
        && !dom.warningButton.hidden && dom.warningButton.isConnected
        ? dom.warningButton
        : canPartialFailure ? dom.partialFailure
        : trigger && canInspect ? dom.inspect : null;
    if (!state.disposed && ownedFocus && available) {
        // 文字入口与面板同属操作条；仅当入口在操作条内时才先显示祖先，避免焦点留在已隐藏容器内。
        state.returningFocus = dom.element.contains(available);
        if (state.returningFocus) {dom.element.hidden = false; state.focused = true;}
        // focus() 会同步派发 focusout/focusin；归还期间二者都不能隐藏目标祖先。
        try {available.focus({preventScroll: true});}
        finally {state.returningFocus = false;}
    }
    if (!state.disposed) refreshVisibility();
}

export function createImageControls(actions: ImageControlsActions) {
    const localize = (source: string) => actions.translate?.(source) ?? source;
    const dom = createControlsDom();
    const state = createInitialControlsState();
    const refreshVisibility = () => {
        const mangaActions = dom.element.dataset.mangaActions === 'true';
        const partialFailure = dom.element.dataset.partialFailure === 'true';
        const expanded = state.hovered || state.focused || !details.hidden || dom.more.open;
        dom.element.dataset.expanded = String(expanded);
        dom.element.hidden = (dom.feedback.dataset.manga === 'true' && !mangaActions && !partialFailure)
            || (state.phase === 'loading' && details.hidden)
            || (state.phase === 'translated' && !partialFailure && !state.articleMode && !expanded);
    };
    const reader = createImageTextReader(localize, (ownedFocus) => handleReaderClose(dom, state, ownedFocus, refreshVisibility));
    const details = reader.element;
    const openReader = (trigger: HTMLElement) => {
        if (!canReadControls(state)) return;
        const takeFocus = mayFocusReader(trigger);
        state.readerTrigger = trigger;
        // warning 位于独立 feedback 中；隐藏的操作条会让浏览器忽略面板 focus。
        dom.element.hidden = false;
        reader.open(takeFocus);
        dom.inspect.setAttribute('aria-expanded', 'true');
        actions.onInspect?.();
        refreshVisibility();
    };
    const cancelPeek = (suppress = false) => {
        if (state.peekTimer !== null) {clearTimeout(state.peekTimer); state.peekTimer = null;}
        if (state.peeking) {
            state.peeking = false;
            dom.element.dataset.peeking = 'false';
            actions.onPeekOriginal?.(false);
            if (suppress) state.suppressClick = true;
        }
    };
    const clearCopyFeedback = () => {
        if (state.copyTimer !== null) {clearTimeout(state.copyTimer); state.copyTimer = null;}
        state.copyFeedback = 'idle';
    };
    const refreshLanguage = () => refreshControlsLanguage(dom, state, localize, () => reader.refreshLanguage());
    const flashCopyResult = (copied: boolean) => {
        if (state.disposed) return;
        if (state.copyTimer !== null) {clearTimeout(state.copyTimer); state.copyTimer = null;}
        state.copyFeedback = copied ? 'copied' : 'failed';
        refreshLanguage();
        state.copyTimer = setTimeout(() => {
            state.copyTimer = null;
            state.copyFeedback = 'idle';
            refreshLanguage();
        }, 1800);
    };
    const unbindEvents = bindControlsEvents(dom, state, details, reader, actions, {cancelPeek, openReader, refreshVisibility});
    dom.row.append(...dom.actionButtons, dom.more);
    dom.feedback.append(dom.heading, dom.status, dom.progressBar, dom.errorDetails);
    dom.element.append(details, dom.row);
    const update = (next: ImageControlPhase, message: string, options: ImageControlsUpdateOptions = {}) => {
        if (next !== 'translated' || options.exportable !== true) clearCopyFeedback();
        applyControlsUpdate(dom, state, details, next, message, options, cancelPeek, refreshLanguage, refreshVisibility);
    };
    update('idle', '翻译图片');
    return {
        element: dom.element, feedback: dom.feedback, button: dom.button, status: dom.status,
        spinner: dom.spinner, dismiss: dom.dismiss, update, refreshLanguage, reader: details,
        flashCopyResult,
        setHovered(value: boolean) {state.hovered = value; refreshVisibility();},
        hideReader() {details.hidden = true; state.readerTrigger = null; dom.inspect.setAttribute('aria-expanded', 'false'); refreshVisibility();},
        setLines(lines: ImageReaderLine[], languages?: ImageReaderLanguages) {
            state.hasLines = lines.length > 0;
            state.articleMode = lines.length > 0 && dom.feedback.dataset.manga !== 'true'
                && (languages?.articleMode ?? isArticleReaderLines(lines));
            dom.element.dataset.articleMode = String(state.articleMode);
            reader.setLines(lines, languages);
            dom.inspect.hidden = !canReadControls(state) || dom.feedback.dataset.manga === 'true';
            refreshVisibility();
        },
        dispose() {
            state.disposed = true;
            cancelPeek(false);
            clearCopyFeedback();
            reader.dispose();
            unbindEvents();
            dom.element.remove();
            dom.feedback.remove();
        },
    };
}
