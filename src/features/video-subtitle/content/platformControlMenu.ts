/**
 * @file src/features/video-subtitle/content/platformControlMenu.ts
 * 文件职责：封装课程与流媒体平台的播放器控制栏入口按钮、Shadow DOM 弹出菜单、Popover/视口翻转定位与交互分发。
 * 主要内容：复用 YouTube/X 品牌图标与菜单样式，按原生按钮可见内容对齐控制栏高度与基线；使用 menuStateKey 避免隐藏态无意义刷新；处理显示模式、双语顺序、校时偏移、读音开关、B 站 AI 生成、课程自动开启、重试、完整句学习与下载动作，并保护 B 站可信点击边界与外部指针关闭。
 * 模块边界：只管理控制栏宿主 DOM 和菜单渲染/交互，不直接拥有字幕时间轴、翻译缓存或视频轨道，所有状态与动作经注入端口协同。
 */
import type {Config} from '@/src/core/config/model';
import {hasUiLanguageBundle, translate} from '@/src/core/i18n';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import type {VisualViewportRect} from '@/src/platform/dom/visualViewport';
import type {VideoCoursePlatform} from '@/src/core/config/videoCourse';
import {videoSubtitleModeHotkeyDisplayName} from '@/src/core/config/videoSubtitleShortcut';
import {setStyleIfChanged} from './platformCaptionLifecycle';
import {findPlatformControlMount} from './platformProfiles';
import type {CaptionPlatform} from './platforms';
import type {CourseCaptionStatus} from './courseCaptionSource';
import type {CourseSubtitleTools} from './courseSubtitleTools';
import type {BilibiliAiSource} from './bilibiliAiSource';
import type {SubtitleExportFormat} from './subtitleExport';
import {cuesToSrt, type VideoSubtitleCue} from './youtubeSubtitleData';
import {videoSubtitleModeLabelKey} from './modeShortcut';
import {getVideoServiceLabel} from './serviceProfile';
import {
    closeVideoMenuDisclosure,
    createVideoPlayerMenu,
    createVideoSubtitleButtonIcon,
    handleVideoMenuDisclosure,
    handleVideoMenuNavigation,
    renderVideoMenuMode,
    renderVideoMenuModeShortcut,
    renderVideoSubtitleOrder,
    renderVideoSubtitleTiming,
    resetVideoMenuDisclosures,
    setVideoMenuToolsOpen,
} from './playerMenu';
import {
    createVideoSubtitleStyle,
    refreshVideoUiText,
    VIDEO_TRANSLATION_ACTIVE_CLASS,
    VIDEO_TRANSLATION_BUTTON_ID,
    VIDEO_TRANSLATION_MENU_ID,
} from './ui';

export interface PlatformControlMenuPorts {
    doc: Document;
    win: Window;
    cfg: Config;
    platform: CaptionPlatform;
    course: VideoCoursePlatform | 'coursera' | null;
    autoCourse: VideoCoursePlatform | null;
    hasBar: boolean;
    ai: BilibiliAiSource | null;
    tools: CourseSubtitleTools | undefined;
    label: (text: string) => string;
    patch: (patch: Partial<Config>) => void;
    download?: (srt: string, language: string, cues?: readonly VideoSubtitleCue[], format?: SubtitleExportFormat) => void;
    settings?: () => void;
    viewport: () => VisualViewportRect;
    player: () => HTMLElement | null;
    video: () => HTMLVideoElement | null;
    enabled: () => boolean;
    active: () => boolean;
    status: () => CourseCaptionStatus;
    lang: () => string;
    cues: () => readonly VideoSubtitleCue[];
    hasCues: () => boolean;
    complete: () => boolean;
    txFailed: () => boolean;
    epoch: () => number;
    setManual: (value: boolean) => void;
    sync: () => void;
    retrySrc: () => void;
    retryTx: () => void;
}

export interface PlatformControlMenu {
    hasHost(): boolean;
    sync(): void;
    remove(): void;
    handleOutsidePointerDown(event: Event): void;
}

const MENU_SEL = `#${VIDEO_TRANSLATION_MENU_ID}`;
const MC = '.fluent-read-video-menu-';
const DL_ORIG = 'download-subtitles', DL_TR = 'download-translated-subtitles', DL_BI = 'download-bilingual-subtitles';
const ACT_AI = 'generate-bilibili-ai', ACT_AUTO = 'toggle-course-auto', ACT_LEARN = 'open-sentence-learning', ACT_RST = 'reset-subtitle-timing';
const CONTROL_MENU_STYLE = `:host{all:initial;display:inline-flex;position:relative;flex:0 0 auto;align-self:auto;z-index:1000}${MENU_SEL}[data-original-download-only] ${MC}downloads{grid-template-columns:minmax(0,1fr)!important}${MENU_SEL} ${MC}course-auto{justify-content:space-between!important;gap:12px!important}${MENU_SEL} ${MC}switch{width:30px!important;height:18px!important;min-height:18px!important;border-radius:9px!important;position:relative!important;background:var(--fr-video-menu-control-hover)!important;padding:0!important}${MENU_SEL} ${MC}switch::after{content:'';position:absolute;width:12px;height:12px;top:3px;left:3px;border-radius:50%;background:var(--fr-video-menu-text)}${MENU_SEL} ${MC}switch[aria-checked="true"]{background:var(--fr-video-menu-brand)!important}${MENU_SEL} ${MC}switch[aria-checked="true"]::after{left:15px}${MENU_SEL} [hidden]{display:none!important}#${VIDEO_TRANSLATION_BUTTON_ID} .fluent-read-video-subtitle-button-icon{width:min(22px,78%)!important;height:min(22px,78%)!important}#${VIDEO_TRANSLATION_BUTTON_ID}::before{bottom:min(3px,8%)!important}`;

/** 创建课程与流媒体平台的控制栏入口按钮与弹出菜单控制器。 */
export function createPlatformControlMenu(ports: PlatformControlMenuPorts): PlatformControlMenu {
    const {
        doc, win, cfg, platform, course, autoCourse, hasBar, ai, tools, label, patch, download,
        settings, viewport: readViewport, player: playerRoot, video: getVideo, enabled: isFeatureOn,
        active: isCaptionsOn, status: getStatus, lang: getLang, cues: getCues, hasCues, complete,
        txFailed, epoch: getEpoch, setManual, sync: onSync, retrySrc, retryTx,
    } = ports;
    const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string) => {
        const node = doc.createElement(tag);
        if (cls) node.className = cls;
        return node;
    };
    const setAttr = (el: Element, name: string, value: string) => {
        if (el.getAttribute(name) !== value) el.setAttribute(name, value);
    };
    const rect = (el: Element) => el.getBoundingClientRect();
    const setText = (el: Element, value: string) => { if (el.textContent !== value) el.textContent = value; };
    const mkBtn = (cls: string, role: string, action: string) => {
        const b = mk('button', cls);
        b.type = 'button';
        setAttr(b, 'role', role);
        b.dataset.action = action;
        return b;
    };
    let controlsHost: HTMLElement | null = null;
    let courseButton: HTMLButtonElement | null = null;
    let courseMenu: HTMLElement | null = null;
    let courseStatus: HTMLElement | null = null;
    let courseAuto: HTMLButtonElement | null = null;
    let courseRetry: HTMLButtonElement | null = null;
    let courseDownload: HTMLButtonElement | null = null;
    let orderSetting: HTMLElement | null = null;
    let serviceEl: HTMLElement | null = null;
    let aiButton: HTMLButtonElement | null = null;
    let retryTxBtn: HTMLButtonElement | null = null;
    let autoLabelEl: Element | null = null;
    let studyBtn: HTMLButtonElement | null = null;
    let downloadButtons: HTMLButtonElement[] = [];
    let downloadsToggle: HTMLButtonElement | null = null;
    let readingBtn: HTMLButtonElement | null = null;
    let menuLocale = '';
    let lastMenuStateKey = '';

    const courseText = (key: string) => translate(`video.course.${key}`, cfg.uiLanguage);

    const positionCourseMenu = () => {
        if (!courseMenu || courseMenu.hidden || !courseButton) return;
        const vp = readViewport();
        const button = courseButton.getBoundingClientRect?.();
        const bounds = courseMenu.getBoundingClientRect?.();
        const width = Math.max(120, Math.min(280, vp.width - 16)), height = bounds?.height || 150;
        const left = Math.max(vp.left + 8, Math.min((button?.right || (vp.left + width)) - width, vp.right - width - 8));
        const aboveTop = (button?.top ?? vp.bottom) - height - 8;
        const belowTop = (button?.bottom ?? vp.top) + 8;
        const top = aboveTop >= vp.top + 8
            ? aboveTop
            : belowTop + height <= vp.bottom - 8
                ? belowTop
                : Math.max(vp.top + 8, Math.min(aboveTop, vp.bottom - height - 8));
        for (const [k, v] of [['width', `${width}px`], ['max-width', `${width}px`], ['left', `${left}px`], ['top', `${top}px`], ['max-height', `${Math.max(80, vp.height - 16)}px`]] as const) {
            setStyleIfChanged(courseMenu.style, k, v, 'important');
        }
    };

    const setCourseMenuOpen = (open: boolean) => {
        if (open) {
            courseMenu!.hidden = false;
            if (typeof courseMenu!.showPopover === 'function') {
                try { courseMenu!.showPopover(); } catch { /* 不支持或已在顶层时保留 fixed 展示。 */ }
            }
            sync();
            courseMenu!.querySelector<HTMLButtonElement>('[data-mode][aria-checked="true"]')?.focus({preventScroll: true});
        } else {
            tools?.cancelExports();
            if (courseMenu!.isConnected && typeof courseMenu!.hidePopover === 'function') {
                try {
                    if (courseMenu!.matches(':popover-open')) courseMenu!.hidePopover();
                } catch { /* 旧浏览器不支持 :popover-open 或节点不在顶层。 */ }
            }
            resetVideoMenuDisclosures(courseMenu!);
            setVideoMenuToolsOpen(courseMenu!, false);
            courseMenu!.hidden = true;
        }
        courseButton!.setAttribute('aria-expanded', String(open));
    };

    const remove = () => {
        tools?.cancelExports();
        controlsHost?.remove();
        controlsHost = courseMenu = courseButton = courseStatus = courseAuto = courseRetry = courseDownload = null;
        orderSetting = serviceEl = aiButton = retryTxBtn = autoLabelEl = studyBtn = downloadsToggle = readingBtn = null;
        downloadButtons = [];
        menuLocale = '';
        lastMenuStateKey = '';
    };

    const buildControls = () => {
        controlsHost = mk('span');
        controlsHost.id = course ? 'fluent-read-course-controls' : 'fluent-read-platform-controls';
        setAttr(controlsHost, 'data-fluent-read-owned', 'true');
        setAttr(controlsHost, 'translate', 'no');
        const shadow = controlsHost.attachShadow({mode: 'open'});
        const style = mk('style');
        style.textContent = CONTROL_MENU_STYLE;
        courseButton = mk('button', 'fluent-read-video-subtitle-button fluent-read-video-ui notranslate');
        courseButton.type = 'button';
        courseButton.id = VIDEO_TRANSLATION_BUTTON_ID;
        setAttr(courseButton, 'aria-haspopup', 'menu');
        setAttr(courseButton, 'aria-expanded', 'false');
        setAttr(courseButton, 'aria-controls', VIDEO_TRANSLATION_MENU_ID);
        courseButton.appendChild(createVideoSubtitleButtonIcon(doc));
        const m = createVideoPlayerMenu(cfg.uiLanguage, true);
        courseMenu = m;
        const q = <T extends HTMLElement>(s: string) => m.querySelector<T>(s)!;
        m.dataset.course = course || platform;
        m.toggleAttribute('data-original-download-only', !tools);
        if (typeof m.showPopover === 'function') setAttr(m, 'popover', 'manual');
        q('[data-subtitle-order-hint]').remove();
        // 课程与流媒体菜单保留读音开关，不在悬停时展开下载体积、语言清单和示例说明。
        q('[data-reading-help]').removeAttribute('popover');
        readingBtn = q<HTMLButtonElement>('[data-action="toggle-reading-annotation"]');
        readingBtn.removeAttribute('aria-describedby');
        const unavailable = [`${MC}primary-ai`, `${MC}secondary-ai`,
            '[data-action="select-ai-model"]', '[data-action="regenerate-ai-subtitle"]', '.fluent-read-video-model-prompt'];
        if (!tools) unavailable.push(`[data-action="${ACT_LEARN}"]`, '[data-subtitle-format]',
            `[data-action="${DL_TR}"]`, `[data-action="${DL_BI}"]`);
        for (const selector of unavailable) m.querySelector(selector)?.remove();
        for (const [k, v] of [['position', 'fixed'], ['inset', 'auto'], ['margin', '0']]) m.style.setProperty(k, v, 'important');
        const source = q(`${MC}source`);
        courseStatus = source.querySelector<HTMLElement>('[data-source-status]')!;
        setAttr(courseStatus, 'role', 'status');
        source.querySelector('[data-source-hint]')!.remove();
        courseRetry = mkBtn('fluent-read-video-menu-secondary', 'menuitem', 'retry-course-source');
        source.querySelector(`${MC}source-actions`)!.appendChild(courseRetry);
        const toolsBox = q(`${MC}tools`);
        const autoRow = mk('div', 'fluent-read-video-menu-row fluent-read-video-menu-course-auto');
        if (!autoCourse) autoRow.hidden = true;
        autoLabelEl = mk('span', 'fluent-read-video-menu-row-label');
        (autoLabelEl as HTMLElement).dataset.courseAutoLabel = '';
        courseAuto = mkBtn('fluent-read-video-menu-switch', 'switch', ACT_AUTO);
        autoRow.append(autoLabelEl, courseAuto);
        toolsBox.appendChild(autoRow);
        if (ai) {
            aiButton = mkBtn('fluent-read-video-menu-secondary', 'menuitem', ACT_AI);
            toolsBox.appendChild(aiButton);
        }
        orderSetting = q(`${MC}order-setting`);
        serviceEl = q('[data-service-label]');
        retryTxBtn = q<HTMLButtonElement>('[data-action="retry-subtitle-translation"]');
        studyBtn = tools ? q<HTMLButtonElement>(`[data-action="${ACT_LEARN}"]`) : null;
        downloadButtons = tools ? Array.from(m.querySelectorAll<HTMLButtonElement>('[data-subtitle-downloads] button')) : [];
        downloadsToggle = q<HTMLButtonElement>('[data-action="toggle-subtitle-downloads"]');
        courseDownload = q<HTMLButtonElement>(`[data-action="${DL_ORIG}"]`);
        courseButton.addEventListener('click', event => { event.stopPropagation(); setCourseMenuOpen(Boolean(m.hidden)); });
        m.addEventListener('click', event => {
            const target = (event.target as Element).closest<HTMLButtonElement>('button');
            if (!target || target.disabled) return;
            const action = target.dataset.action;
            // B 站开放的 Shadow DOM 可被页面派发合成点击；音轨授权只接受浏览器的真实事件。
            if (ai && !event.isTrusted && (target.dataset.mode || action === ACT_AUTO || action === ACT_AI)) return;
            if (target.dataset.mode) {
                const ep = getEpoch();
                if (course) {
                    const nextEnabled = target.dataset.mode !== 'off';
                    setManual(nextEnabled);
                    if (nextEnabled) patch({videoSubtitleVisible: true, videoSubtitleDisplayMode: target.dataset.mode as Config['videoSubtitleDisplayMode']});
                } else if (target.dataset.mode === 'off') {
                    patch({videoSubtitleVisible: false});
                } else {
                    patch({videoSubtitleVisible: true, videoSubtitleDisplayMode: target.dataset.mode as Config['videoSubtitleDisplayMode']});
                }
                if (getEpoch() === ep) onSync();
            } else if (target.dataset.subtitleOrder) {
                patch({videoSubtitleAppearance: {...cfg.videoSubtitleAppearance, bilingualOrder: target.dataset.subtitleOrder as Config['videoSubtitleAppearance']['bilingualOrder']}});
            } else if (handleVideoMenuDisclosure(m, action)) positionCourseMenu();
            else if (action === 'close-menu') { setCourseMenuOpen(false); courseButton!.focus({preventScroll: true}); }
            else if (action === 'open-subtitle-tools' || action === 'close-subtitle-tools') { setVideoMenuToolsOpen(m, action === 'open-subtitle-tools'); positionCourseMenu(); }
            else if (action === ACT_AUTO && autoCourse) patch({videoCourseAutoStart: {...cfg.videoCourseAutoStart, [autoCourse]: !cfg.videoCourseAutoStart[autoCourse]}});
            else if (action === ACT_AI && ai) {
                if (ai.status === 'running' || ai.status === 'checking') ai.stop();
                else if (getStatus() !== 'ready') {
                    setManual(true);
                    if (cfg.videoSubtitleVisible === false) patch({videoSubtitleVisible: true});
                    onSync();
                    void ai.start();
                }
            }
            else if (action === 'retry-course-source') retrySrc();
            else if (action === 'retry-subtitle-translation') retryTx();
            else if (action === 'toggle-reading-annotation') patch({videoSubtitleAppearance: {...cfg.videoSubtitleAppearance, readingAnnotation: !cfg.videoSubtitleAppearance.readingAnnotation}});
            else if (action === 'subtitle-earlier' || action === 'subtitle-later' || action === ACT_RST) {
                patch({videoSubtitleOffsetMs: action === ACT_RST ? 0 : Math.max(-10_000, Math.min(10_000, cfg.videoSubtitleOffsetMs + (action === 'subtitle-earlier' ? -500 : 500)))});
            } else if (action === 'open-settings') { setCourseMenuOpen(false); settings?.(); }
            else if (action === ACT_LEARN && tools) {
                setCourseMenuOpen(false);
                void tools.openLearning().catch(error => console.warn('[FluentRead] 无法打开字幕学习面板', error));
            } else if (tools && (action === DL_ORIG || action === DL_BI || action === DL_TR)) {
                void tools.startDownload(m, target, action === DL_ORIG ? 'original' : action === DL_BI ? 'bilingual' : 'translated');
            }
            else if (action === DL_ORIG) {
                try { download?.(cuesToSrt([...getCues()]), getLang()); }
                catch { courseStatus!.textContent = courseText('downloadFailed'); source.hidden = false; }
            }
        });
        m.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault(); event.stopPropagation();
                if (!closeVideoMenuDisclosure(m)) {
                    if (m.dataset.panel === 'tools') setVideoMenuToolsOpen(m, false);
                    else { setCourseMenuOpen(false); courseButton!.focus({preventScroll: true}); }
                }
            } else handleVideoMenuNavigation(event);
        });
        for (const type of ['keyup', 'click']) m.addEventListener(type, event => event.stopPropagation());
        shadow.append(createVideoSubtitleStyle(doc), style, courseButton, m);
    };

    const sync = () => {
        const root = playerRoot();
        if (!hasBar || !root || !isFeatureOn()) { remove(); return; }
        const mountTarget = findPlatformControlMount(root, platform, getVideo(), win, Boolean(course));
        if (!mountTarget) { remove(); return; }
        const {controls, anchor, nativeFallback} = mountTarget;
        if (!controlsHost) buildControls();
        if (controlsHost!.parentElement !== controls || (anchor && controlsHost!.nextSibling !== anchor)) {
            setCourseMenuOpen(false);
            controls.insertBefore(controlsHost!, anchor);
        }
        // B 站按钮悬停后会增加不对称留白；对齐可见文字/SVG，不能用整栏或扩大的命中外框。
        const marker = anchor && Array.from(anchor.querySelectorAll<HTMLElement>('.bpx-player-ctrl-subtitle-result, svg'))
            .find(node => rect(node).height > 0);
        const anchorStyle = anchor ? win.getComputedStyle(anchor) : null;
        const inset = (side: 'paddingTop' | 'borderTopWidth' | 'paddingBottom' | 'borderBottomWidth') => Number.parseFloat(anchorStyle?.[side] || '') || 0;
        const topInset = inset('paddingTop') + inset('borderTopWidth');
        const bottomInset = inset('paddingBottom') + inset('borderBottomWidth');
        const anchorScale = anchor?.offsetHeight ? rect(anchor).height / anchor.offsetHeight || 1 : 1;
        const nativeHeight = marker ? rect(marker).height / anchorScale : (anchor?.offsetHeight || 0) - topInset - bottomInset;
        const controlHeight = Math.max(16, Math.min(48, nativeHeight || (controls !== root ? controls.clientHeight : 32) || 32));
        if (controls === root) {
            setStyleIfChanged(controlsHost!.style, 'position', 'absolute');
            setStyleIfChanged(controlsHost!.style, 'right', `${nativeFallback ? 152 : 8}px`);
            setStyleIfChanged(controlsHost!.style, 'bottom', `${nativeFallback ? 32 : 8}px`);
        } else {
            for (const p of ['position', 'right', 'bottom']) if (controlsHost!.style.getPropertyValue(p)) controlsHost!.style.removeProperty(p);
        }
        setStyleIfChanged(controlsHost!.style, 'height', `${controlHeight}px`);
        for (const p of ['width', 'height']) setStyleIfChanged(courseButton!.style, p, `${controlHeight}px`, 'important');
        if (anchor) {
            const nativeBounds = rect(marker || anchor), ownBounds = rect(controlsHost!);
            if (nativeBounds.height && ownBounds.height) {
                const scale = ownBounds.height / controlHeight;
                const nativeCenter = nativeBounds.top + nativeBounds.height / 2 + (marker ? 0 : (topInset - bottomInset) * anchorScale / 2);
                // controlsHost 为 position: relative，ownBounds 已包含当前的 top 偏移，必须相对当前偏移增量修正而非直接覆写。
                const currentTop = Number.parseFloat(controlsHost!.style.top) || 0;
                const delta = (nativeCenter - ownBounds.top - ownBounds.height / 2) / scale;
                if (Math.abs(delta) >= 0.5) setStyleIfChanged(controlsHost!.style, 'top', `${Math.round((currentTop + delta) * 2) / 2}px`);
            }
        }
        const ap = cfg.videoSubtitleAppearance, dm = cfg.videoSubtitleDisplayMode, uiLang = cfg.uiLanguage;
        const enabled = isCaptionsOn();
        const selectedMode = enabled ? dm : 'off';
        const activeShortcut = cfg.videoSubtitleModeHotkeyEnabled === true
            ? videoSubtitleModeHotkeyDisplayName(cfg.videoSubtitleModeHotkey, cfg.customVideoSubtitleModeHotkey)
            : '';
        const toggleLabel = courseText('toggle');
        const toggleTitle = `${toggleLabel} · ${translate(videoSubtitleModeLabelKey(selectedMode), uiLang)}${activeShortcut ? ` · ${activeShortcut}` : ''}`;
        setAttr(courseButton!, 'aria-label', toggleLabel);
        if (courseButton!.title !== toggleTitle) courseButton!.title = toggleTitle;
        const available = hasCues();
        courseButton!.classList.toggle(VIDEO_TRANSLATION_ACTIVE_CLASS, enabled && available);
        const locale = `${uiLang}:${hasUiLanguageBundle(uiLang)}`;
        const serviceText = label(getVideoServiceLabel(cfg.videoService || cfg.service, cfg.customOpenAIProviders, cfg.compositeTranslationProviders));
        const timelineStatus = getStatus();
        const status = !enabled ? '' : timelineStatus === 'loading' ? 'loading' : timelineStatus === 'error' ? 'error'
            : timelineStatus === 'empty' ? course === 'bilibili' ? 'bilibiliEmpty' : 'empty' : available ? '' : 'waiting';
        const translationFailed = dm !== 'original-only' && txFailed();
        const aiStatus = ai?.error || (ai?.status === 'checking' ? label('正在检查本地模型')
            : ai?.status === 'running' ? `${label('正在生成 AI 字幕')} ${Math.round(ai.progress * 100)}%` : '');
        const statusText = aiStatus || (translationFailed ? label('这句翻译失败') : status && ai?.status !== 'ready' ? courseText(status) : '');
        const toolsReady = tools ? tools.canOpen() : complete();
        const autoChecked = Boolean(autoCourse && cfg.videoCourseAutoStart[autoCourse]);
        const menuStateKey = [
            enabled, dm, ap.bilingualOrder, ap.readingAnnotation, cfg.videoSubtitleOffsetMs, locale,
            serviceText, statusText, timelineStatus, translationFailed, ai?.status || '', toolsReady,
            autoChecked, Boolean(download), browserCapabilities.extensionDom, activeShortcut,
        ].join('|');
        if (courseMenu!.hidden && menuStateKey === lastMenuStateKey) return;
        lastMenuStateKey = menuStateKey;
        if (menuLocale !== locale) { refreshVideoUiText(courseMenu!, uiLang); menuLocale = locale; }
        renderVideoMenuMode(courseMenu!, selectedMode, false, '');
        renderVideoMenuModeShortcut(courseMenu!, activeShortcut || null, uiLang);
        renderVideoSubtitleOrder(courseMenu!, ap.bilingualOrder, !enabled, dm === 'bilingual');
        orderSetting!.hidden = !enabled || dm !== 'bilingual';
        renderVideoSubtitleTiming(courseMenu!, cfg.videoSubtitleOffsetMs, enabled && complete(), uiLang);
        setText(serviceEl!, serviceText);
        if (aiButton && ai) {
            aiButton.hidden = timelineStatus === 'ready' || ai.status === 'ready';
            setText(aiButton, label(ai.status === 'running' || ai.status === 'checking' ? '停止生成' : '生成 AI 字幕'));
        }
        setText(courseStatus!, statusText);
        courseStatus!.parentElement!.hidden = !statusText;
        courseRetry!.hidden = !enabled || timelineStatus !== 'error'; courseRetry!.textContent = label('重试');
        retryTxBtn!.hidden = !translationFailed;
        const autoText = courseText('auto');
        setAttr(courseAuto!, 'aria-checked', String(autoChecked));
        setAttr(courseAuto!, 'aria-label', autoText);
        setText(autoLabelEl!, autoText);
        if (tools) {
            studyBtn!.disabled = !toolsReady;
            for (const button of downloadButtons) button.disabled = !toolsReady || button.getAttribute('aria-busy') === 'true';
        } else courseDownload!.disabled = !toolsReady;
        downloadsToggle!.hidden = !course || !download;
        const ext = browserCapabilities.extensionDom;
        readingBtn!.hidden = !ext;
        readingBtn!.removeAttribute('aria-pressed');
        setAttr(readingBtn!, 'aria-checked', String(ap.readingAnnotation === true));
        readingBtn!.disabled = !ext || !enabled;
        const readingTitle = enabled && dm === 'translation-only'
            ? translate('video.readingAnnotation.originalRequired', uiLang)
            : (readingBtn!.getAttribute('aria-label') || '');
        if (readingBtn!.title !== readingTitle) readingBtn!.title = readingTitle;
        positionCourseMenu();
    };

    return {
        hasHost: () => Boolean(controlsHost),
        sync,
        remove,
        handleOutsidePointerDown: (event: Event) => {
            if (courseMenu && !courseMenu.hidden && !event.composedPath().includes(controlsHost!)) setCourseMenuOpen(false);
        },
    };
}
