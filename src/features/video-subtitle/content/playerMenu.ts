/**
 * @file src/features/video-subtitle/content/playerMenu.ts
 * 文件职责：组装播放器字幕菜单，以紧凑行呈现显示方式、字幕时间、本地 AI 字幕、翻译异常/重试反馈、下载与按站点能力可选的完整句学习入口，并在同一弹层内提供模型下载确认与 X 小框视频专属超紧凑图标布局。
 * 主要内容：常驻标题与可滚动正文分离，显示、带示意的双语顺序、读音图标开关与校时先于次级学习入口；X 平台启用 `data-platform="x"` 特化结构，将字幕选项收进标题栏图标按钮、将双语顺序收纳进选项子页，并隐去空闲/关闭/识别中的冗余说明文字；单语时保留顺序偏好并说明生效条件，读音说明支持悬停驻留延迟与键盘聚焦且按根节点识别 ShadowRoot 焦点；非本地 AI 播放器也内置默认隐藏的翻译错误/退避重试行，导出格式选择改用主题样式类并纳入键盘导航；低频字幕下载默认收起；触屏安全视口按可用宽度排布，桌面按几何与可见区签名记忆化测量避免周期重排，状态渲染均做变更守卫。
 * 模块边界：只操作 FluentRead 自己的菜单与播放器按钮状态节点，稳定文案不重复改写，仅在可切换的桌面布局变更时读取内容高度；运行时负责配置、请求、全局事件与清理。
 * 课程复用：读音提示按控件所属 Document 或 ShadowRoot 识别焦点，支持课程菜单复用同一套结构和样式。
 */
import type {VideoSubtitleAppearance} from '@/src/core/config/videoSubtitleAppearance';
import type {VideoSubtitleDisplayMode} from '@/src/core/config/model';
import {
    createTextElement, markVideoUi, translateVideoUi, localizeVideoUiText,
    setAttrIfChanged, setDataIfChanged, setStyleIfChanged,
    VIDEO_PLAYER_STATUS_ATTRIBUTE, VIDEO_TRANSLATION_MENU_ID, type UiLanguage,
} from './ui';
import type {VideoAiFullCapturePhase, VideoAiFullCaptureProgress} from './video-ai/fullCapture';
import type {VideoLocalTranscriptionModel} from '@/src/features/video-subtitle/transcription';
import {
    LOCAL_VIDEO_MODEL_BUSY_ERROR,
    LOCAL_VIDEO_MODEL_CANCELLED_ERROR,
    LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR,
    LOCAL_VIDEO_MODEL_SHARED_DIRECTORY_PERMISSION_ERROR,
    LOCAL_VIDEO_MODEL_STORAGE_QUOTA_ERROR,
    LOCAL_VIDEO_MODEL_TIMEOUT_ERROR,
} from './localModelReadiness';
import {downloadProgressPercent, formatDownloadBytes, formatDownloadProgress, type DownloadProgress} from '@/src/core/download/progress';

/** 菜单里的“关闭”与三种显示方式同属一个选择：用户只需回答“现在看哪种字幕”。 */
export type VideoMenuMode = VideoSubtitleDisplayMode | 'off';
export const VIDEO_MENU_MODES: readonly VideoMenuMode[] = ['bilingual', 'translation-only', 'original-only', 'off'];
const VIDEO_MENU_MODE_KEYS: Record<VideoMenuMode, string> = {
    bilingual: 'video.modeBilingual',
    'translation-only': 'video.modeTranslation',
    'original-only': 'video.modeOriginal',
    off: 'video.modeOff',
};

/** 菜单底边与播放器底边的距离，需与样式中的 bottom 保持一致。 */
const MENU_BOTTOM_OFFSET_PX = 40;
const MENU_TOP_GAP_PX = 8;
/** 矮行布局至少需要这么宽；更窄时各组会自动换行，仍比单列矮。 */
const WIDE_LAYOUT_MIN_PLAYER_WIDTH_PX = 300;
/** 模型确认页的双列布局需要容纳说明、按钮与三张模型卡，过窄时保持单列避免挤压溢出。 */
const MODEL_PROMPT_WIDE_MIN_PLAYER_WIDTH_PX = 380;
/** 触屏安全视口达到此宽度时，四种显示方式可以保留一行；窄屏分成两行。 */
const VIEWPORT_MENU_WIDE_MIN_WIDTH_PX = 380;
/** 正常外框/标题 84px 之外，至少留出可滚动显露一个 44px 操作的正文窗口。 */
const VIEWPORT_MENU_CLOSE_ONLY_HEIGHT_PX = 128;
/** 单列菜单高度超过播放器可用高度的这一比例时，改用更矮的双列，留出画面上半部分。 */
const STACK_LAYOUT_MAX_HEIGHT_RATIO = .8;

type IconName = 'settings' | 'minus' | 'plus' | 'reset' | 'sparkle' | 'download' | 'close' | 'back' | 'next' | 'learning' | 'reading' | 'more';
const ICON_PATHS: Record<IconName, string[]> = {
    settings: ['M4 7h9', 'M17 7h3', 'M4 17h3', 'M11 17h9', 'M15 5v4', 'M9 15v4'],
    minus: ['M6 12h12'],
    plus: ['M12 6v12', 'M6 12h12'],
    reset: ['M4 12a8 8 0 1 0 2.4-5.7', 'M4 4.5V9h4.5'],
    sparkle: ['M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9-1.9 5.1-1.9-5.1L5 10.5l5.1-1.9z', 'M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z'],
    download: ['M12 4v10.5', 'M7.5 10.5 12 15l4.5-4.5', 'M5 19.5h14'],
    close: ['M7 7l10 10', 'M17 7 7 17'],
    back: ['M14 6l-6 6 6 6'],
    next: ['M10 6l6 6-6 6'],
    learning: ['M5 4h14v16H5z', 'M8 8h8', 'M8 12h5'],
    reading: ['M3 18 8 6l5 12', 'M5 14h6', 'M16 6h5', 'M16 10h3', 'M17 15c1 1 1 3 0 4', 'M21 13c2 2 2 6 0 8'],
    more: ['M6 12h.01', 'M12 12h.01', 'M18 12h.01'],
};

// YouTube 启用 Trusted Types，图标只能逐个创建节点，不能写入 innerHTML。
function createIcon(name: IconName): SVGSVGElement {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', `fluent-read-video-menu-icon fluent-read-video-menu-icon-${name}`);
    for (const d of ICON_PATHS[name]) {
        const path = document.createElementNS(namespace, 'path');
        path.setAttribute('d', d);
        svg.appendChild(path);
    }
    return svg;
}

const VIDEO_SUBTITLE_BUTTON_ARC_PATHS = [
    'M7.2 5.3C9.6 3.2 14.4 3.2 16.8 5.3',
    'M14.6 5.6l2.5-.2-.2-2.5',
    'M16.8 18.7C14.4 20.8 9.6 20.8 7.2 18.7',
    'M9.4 18.4l-2.5.2.2 2.5',
] as const;

const VIDEO_SUBTITLE_BUTTON_GLYPH_PATHS = [
    'M3.8 15.6 6.6 8.2l2.8 7.4',
    'M4.7 13.4h3.8',
    'M16 7.9v8.4',
] as const;

/** 播放器入口使用纯净无框「A↔中」矢量白稿，逐节点创建以兼容 YouTube Trusted Types。 */
export function createVideoSubtitleButtonIcon(doc: Document): SVGSVGElement {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', 'fluent-read-video-subtitle-button-icon');

    const arcs = doc.createElementNS(namespace, 'g');
    arcs.setAttribute('class', 'fluent-read-video-subtitle-button-icon-arcs');
    arcs.setAttribute('stroke-width', '1.65');
    for (const d of VIDEO_SUBTITLE_BUTTON_ARC_PATHS) {
        const path = doc.createElementNS(namespace, 'path');
        path.setAttribute('d', d);
        arcs.appendChild(path);
    }

    const glyphs = doc.createElementNS(namespace, 'g');
    glyphs.setAttribute('class', 'fluent-read-video-subtitle-button-icon-glyphs');
    glyphs.setAttribute('stroke-width', '1.75');
    for (const d of VIDEO_SUBTITLE_BUTTON_GLYPH_PATHS) {
        const path = doc.createElementNS(namespace, 'path');
        path.setAttribute('d', d);
        glyphs.appendChild(path);
    }
    const mouth = doc.createElementNS(namespace, 'rect');
    mouth.setAttribute('x', '12.2');
    mouth.setAttribute('y', '10');
    mouth.setAttribute('width', '7.6');
    mouth.setAttribute('height', '4.4');
    mouth.setAttribute('rx', '0.55');
    glyphs.appendChild(mouth);

    svg.append(arcs, glyphs);
    return svg;
}

/** 带 data-i18n-key 的节点会在界面语言变化时由 refreshVideoUiText 重新填充。 */
function keyedText<K extends keyof HTMLElementTagNameMap>(
    tagName: K, className: string, key: string, language: UiLanguage, params?: Record<string, string | number>,
): HTMLElementTagNameMap[K] {
    const element = document.createElement(tagName);
    element.className = className;
    element.dataset.i18nKey = key;
    if (params) element.dataset.i18nParams = JSON.stringify(params);
    element.textContent = translateVideoUi(key, language, params);
    return element;
}

function createButton(className: string, attributes: Record<string, string>): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    for (const [name, value] of Object.entries(attributes)) button.setAttribute(name, value);
    return button;
}

function setAccessibleName(element: HTMLElement, label: string): void {
    if (element.getAttribute('aria-label') !== label) element.setAttribute('aria-label', label);
    if (element.title !== label) element.title = label;
}

function createHeader(language: UiLanguage, compact = false): HTMLElement {
    const title = createTextElement('div', 'fluent-read-video-menu-title', '');
    if (compact) {
        const back = createButton('fluent-read-video-menu-back', {'data-action': 'close-subtitle-tools', role: 'menuitem'});
        back.dataset.i18nAriaKey = 'video.back';
        setAccessibleName(back, translateVideoUi('video.back', language));
        back.hidden = true;
        back.appendChild(createIcon('back'));
        title.append(back, keyedText('span', 'fluent-read-video-menu-brand', 'video.subtitleTitle', language));
    } else title.appendChild(createTextElement('span', 'fluent-read-video-menu-brand', localizeVideoUiText('流畅阅读', language)));
    const settings = createButton('fluent-read-video-menu-item fluent-read-video-menu-settings', {
        'data-action': 'open-settings', role: 'menuitem',
    });
    settings.dataset.i18nAriaKey = 'video.openSettings';
    setAccessibleName(settings, translateVideoUi('video.openSettings', language));
    const service = createTextElement('span', 'fluent-read-video-menu-service', '');
    service.dataset.serviceLabel = 'true';
    settings.append(service, createIcon('settings'));
    const close = createButton('fluent-read-video-menu-close', {'data-action': 'close-menu', role: 'menuitem'});
    close.dataset.i18nAriaKey = 'video.closeMenu';
    setAccessibleName(close, translateVideoUi('video.closeMenu', language));
    close.appendChild(createIcon('close'));
    title.append(settings, close);
    return title;
}

function createModeShortcutBadge(): HTMLElement {
    const badge = createTextElement('span', 'fluent-read-video-menu-mode-shortcut', '');
    badge.dataset.modeShortcutBadge = 'true';
    badge.hidden = true;
    return badge;
}

function createModeGroup(language: UiLanguage): HTMLElement {
    const group = createTextElement('div', 'fluent-read-video-menu-mode-group', '');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', translateVideoUi('video.displayMode', language));
    for (const mode of VIDEO_MENU_MODES) {
        const item = keyedText('button', 'fluent-read-video-menu-mode', VIDEO_MENU_MODE_KEYS[mode], language);
        item.type = 'button';
        item.dataset.mode = mode;
        item.setAttribute('role', 'menuitemradio');
        item.setAttribute('aria-checked', 'false');
        if (mode === 'off') {
            item.dataset.i18nTitleKey = 'video.modeOffHint';
            item.title = translateVideoUi('video.modeOffHint', language);
        }
        group.appendChild(item);
    }
    return group;
}

/** 双语顺序与显示模式独立；复用稳定单选按钮，只改变排版偏好。 */
function createSubtitleOrderRow(language: UiLanguage): HTMLElement {
    const setting = createTextElement('div', 'fluent-read-video-menu-order-setting', '');
    const row = createTextElement('div', 'fluent-read-video-menu-row', '');
    row.appendChild(keyedText('span', 'fluent-read-video-menu-row-label', 'video.bilingualOrder', language));
    const group = createTextElement('div', 'fluent-read-video-menu-order-controls', '');
    group.setAttribute('role', 'group');
    group.dataset.i18nAriaKey = 'video.bilingualOrder';
    group.setAttribute('aria-label', translateVideoUi('video.bilingualOrder', language));
    for (const [order, key] of [['original-first', 'video.originalFirst'], ['translation-first', 'video.translationFirst']]) {
        const button = createButton('fluent-read-video-menu-mode fluent-read-video-menu-order-choice', {});
        button.type = 'button'; button.dataset.subtitleOrder = order;
        button.setAttribute('role', 'menuitemradio'); button.setAttribute('aria-checked', 'false');
        const diagram = createTextElement('span', 'fluent-read-video-menu-order-diagram', '');
        diagram.setAttribute('aria-hidden', 'true');
        const original = createTextElement('span', 'fluent-read-video-menu-order-original', '');
        const translation = createTextElement('span', 'fluent-read-video-menu-order-translation', '');
        diagram.append(...(order === 'original-first' ? [original, translation] : [translation, original]));
        button.append(diagram, keyedText('span', '', key, language));
        group.appendChild(button);
    }
    row.appendChild(group);
    const hint = keyedText('p', 'fluent-read-video-menu-source-hint', 'video.bilingualOrderHint', language);
    hint.dataset.subtitleOrderHint = 'true';
    hint.hidden = true;
    setting.append(row, hint);
    return setting;
}

export function renderVideoSubtitleOrder(menu: HTMLElement, order: VideoSubtitleAppearance['bilingualOrder'], disabled: boolean, bilingual = true): void {
    const setting = menu.querySelector<HTMLElement>('.fluent-read-video-menu-order-setting');
    const active = String(!disabled && bilingual);
    if (setting && setting.dataset.active !== active) setting.dataset.active = active;
    const hint = menu.querySelector<HTMLElement>('[data-subtitle-order-hint]');
    if (hint && hint.hidden !== (bilingual || disabled)) hint.hidden = bilingual || disabled;
    menu.querySelectorAll<HTMLButtonElement>('[data-subtitle-order]').forEach(button => {
        const checked = String(button.dataset.subtitleOrder === order);
        if (button.getAttribute('aria-checked') !== checked) button.setAttribute('aria-checked', checked);
        if (button.disabled !== (disabled || !bilingual)) button.disabled = disabled || !bilingual;
    });
}

function createTimingRow(language: UiLanguage): HTMLElement {
    const timing = createTextElement('div', 'fluent-read-video-menu-row fluent-read-video-menu-timing', '');
    timing.dataset.timingRow = 'true';
    timing.appendChild(keyedText('span', 'fluent-read-video-menu-row-label', 'video.timingShort', language));
    const controls = createTextElement('div', 'fluent-read-video-menu-timing-controls', '');
    const stepper = (action: string, icon: IconName) => {
        const button = createButton('fluent-read-video-menu-step', {'data-action': action, role: 'menuitem'});
        button.appendChild(createIcon(icon));
        return button;
    };
    const value = createTextElement('output', 'fluent-read-video-menu-timing-value', '0.0 s');
    value.dataset.subtitleOffset = 'true';
    value.setAttribute('aria-live', 'polite');
    const reset = stepper('reset-subtitle-timing', 'reset');
    reset.classList.add('fluent-read-video-menu-step-reset');
    // 重置按钮只在有偏移时出现，放在最左侧，出现或消失时不移动连续点击中的步进按钮。
    controls.append(reset, stepper('subtitle-earlier', 'minus'), value, stepper('subtitle-later', 'plus'));
    timing.appendChild(controls);
    return timing;
}

function createAiGroup(language: UiLanguage): HTMLElement {
    const group = createTextElement('div', 'fluent-read-video-menu-ai-group', '');
    const button = createButton('fluent-read-video-menu-item fluent-read-video-menu-ai', {
        'data-action': 'toggle-ai-subtitle', role: 'menuitemcheckbox', 'aria-checked': 'false',
    });
    const label = keyedText('span', 'fluent-read-video-menu-label', 'video.aiGenerate', language);
    const state = createTextElement('span', 'fluent-read-video-menu-value', '');
    state.dataset.state = 'true';
    const progress = createTextElement('span', 'fluent-read-video-menu-progress', '');
    progress.setAttribute('aria-hidden', 'true');
    button.append(createIcon('sparkle'), label, state, progress);
    group.appendChild(button);
    return group;
}

function createDownloadActions(language: UiLanguage): HTMLElement {
    const actions = createTextElement('div', 'fluent-read-video-menu-downloads', '');
    const format = document.createElement('select');
    format.className = 'fluent-read-video-menu-format-select';
    format.dataset.subtitleFormat = 'true';
    format.dataset.i18nAriaKey = 'video.exportFormat';
    format.setAttribute('aria-label', translateVideoUi('video.exportFormat', language));
    for (const [value, label] of [['srt', 'SRT'], ['vtt', 'WebVTT'], ['md', 'Markdown']]) {
        const option = document.createElement('option'); option.value = value; option.textContent = label; format.appendChild(option);
    }
    actions.appendChild(format);
    for (const [action, key, ariaKey] of [
        ['download-subtitles', 'video.downloadOriginalShort', 'video.downloadOriginal'],
        ['download-translated-subtitles', 'video.downloadTranslatedShort', 'video.downloadTranslated'],
        ['download-bilingual-subtitles', 'video.downloadBilingualShort', 'video.downloadBilingual'],
    ]) {
        const button = createButton('fluent-read-video-menu-item fluent-read-video-menu-download', {'data-action': action, role: 'menuitem'});
        button.dataset.i18nAriaKey = ariaKey;
        setAccessibleName(button, translateVideoUi(ariaKey, language));
        button.append(createIcon('download'), keyedText('span', 'fluent-read-video-menu-label', key, language));
        actions.appendChild(button);
    }
    return actions;
}

/** 低频导出只保留一行入口，进度仍在折叠区外反馈。 */
function createDownloadToggle(language: UiLanguage): HTMLButtonElement {
    const button = createButton('fluent-read-video-menu-download-toggle', {
        'data-action': 'toggle-subtitle-downloads', role: 'menuitem',
        'aria-expanded': 'false', 'aria-controls': 'fluent-read-video-subtitle-downloads',
    });
    button.dataset.i18nAriaKey = 'video.downloadGroup';
    setAccessibleName(button, translateVideoUi('video.downloadGroup', language));
    button.appendChild(createIcon('download'));
    return button;
}

function createDownloadDisclosure(language: UiLanguage): HTMLElement {
    const group = createTextElement('div', 'fluent-read-video-menu-export', '');
    group.dataset.downloadGroup = 'true';
    group.hidden = true;
    const actions = createDownloadActions(language);
    actions.id = 'fluent-read-video-subtitle-downloads';
    actions.dataset.subtitleDownloads = 'true';
    actions.hidden = true;
    group.append(actions, createDownloadStatus());
    return group;
}

function createDownloadStatus(): HTMLElement {
    const status = createTextElement('p', 'fluent-read-video-menu-download-status', '');
    status.dataset.downloadStatus = 'true';
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    return status;
}

function createAiModelSelection(): HTMLButtonElement {
    const button = createButton('fluent-read-video-menu-item fluent-read-video-menu-model', {
        'data-action': 'select-ai-model', role: 'menuitem',
        'aria-controls': 'fluent-read-video-model-prompt', 'aria-expanded': 'false',
    });
    // 运行时确认 X 本地能力和配置状态后才显示，其他平台不引入空入口。
    button.hidden = true;
    button.append(createTextElement('span', 'fluent-read-video-menu-label', ''), createIcon('next'));
    return button;
}

/** 读音开关是原文辅助，不增加新的显示模式；状态与重试保留稳定节点。 */
function createReadingAnnotationRow(language: UiLanguage): HTMLElement {
    const row = createTextElement('div', 'fluent-read-video-menu-reading', '');
    const header = createTextElement('div', 'fluent-read-video-menu-reading-header', '');
    const toggle = createButton('fluent-read-video-menu-reading-toggle', {
        'data-action': 'toggle-reading-annotation', role: 'menuitemcheckbox', 'aria-checked': 'false',
        'aria-label': translateVideoUi('video.readingAnnotation.label', language),
    });
    toggle.dataset.i18nAriaKey = 'video.readingAnnotation.label';
    toggle.dataset.i18nTitleKey = 'video.readingAnnotation.explanation';
    toggle.title = translateVideoUi('video.readingAnnotation.explanation', language);
    toggle.appendChild(createIcon('reading'));
    const explanation = createTextElement('div', 'fluent-read-video-menu-reading-help', '');
    explanation.id = 'fluent-read-video-reading-help';
    explanation.dataset.readingHelp = 'true';
    explanation.hidden = true;
    explanation.setAttribute('role', 'tooltip');
    // 原生顶层避开播放器 overflow/transform；旧浏览器使用原生 title 和无障碍描述。
    if (typeof explanation.showPopover === 'function') explanation.setAttribute('popover', 'manual');
    toggle.setAttribute('aria-describedby', explanation.id);
    const sample = createTextElement('div', 'fluent-read-video-menu-reading-example', '');
    sample.append(keyedText('span', 'fluent-read-video-menu-reading-example-label', 'video.readingAnnotation.exampleLabel', language));
    const original = createTextElement('span', '', '今日はいい天気ですね。');
    original.lang = 'ja';
    const reading = createTextElement('span', 'fluent-read-video-menu-reading-example-text', 'kyō wa ii tenki desu ne.');
    reading.lang = 'ja-Latn';
    sample.append(original, reading);
    explanation.append(keyedText('strong', '', 'video.readingAnnotation.label', language), keyedText('p', '', 'video.readingAnnotation.explanation', language), sample,
        keyedText('p', 'fluent-read-video-menu-reading-note', 'video.readingAnnotation.description', language),
        keyedText('p', 'fluent-read-video-menu-reading-note', 'video.readingAnnotation.approximation', language));
    let suppressNextFocusHelp = false;
    toggle.addEventListener('pointerenter', () => scheduleReadingHelpOpen(row));
    toggle.addEventListener('pointerleave', event => {
        suppressNextFocusHelp = false;
        cancelReadingHelpOpen(row);
        if (event.relatedTarget instanceof Node && explanation.contains(event.relatedTarget)) return;
        if ((toggle.getRootNode() as Document | ShadowRoot).activeElement !== toggle) scheduleReadingHelpClose(row);
    });
    toggle.addEventListener('pointerdown', () => {
        suppressNextFocusHelp = true;
        cancelReadingHelpOpen(row);
    });
    toggle.addEventListener('focus', () => {
        if (suppressNextFocusHelp) {
            suppressNextFocusHelp = false;
            return;
        }
        setReadingHelpOpen(row, true);
    });
    toggle.addEventListener('click', () => {
        suppressNextFocusHelp = false;
        setReadingHelpOpen(row, false);
    });
    toggle.addEventListener('blur', () => {
        suppressNextFocusHelp = false;
        if (!toggle.matches(':hover') && !explanation.matches(':hover')) {
            cancelReadingHelpOpen(row);
            scheduleReadingHelpClose(row);
        }
    });
    explanation.addEventListener('pointerenter', () => cancelReadingHelpClose(row));
    explanation.addEventListener('pointerleave', event => {
        if (event.relatedTarget instanceof Node && toggle.contains(event.relatedTarget)) return;
        if ((toggle.getRootNode() as Document | ShadowRoot).activeElement !== toggle) scheduleReadingHelpClose(row);
    });
    header.append(toggle);
    const status = createTextElement('span','fluent-read-video-menu-source-hint','');
    status.dataset.readingStatus='true'; status.setAttribute('role','status'); status.hidden=true;
    const retry = keyedText('button','fluent-read-video-menu-secondary','video.readingAnnotation.retry',language);
    retry.type='button'; retry.dataset.action='retry-reading-annotation'; retry.setAttribute('role','menuitem'); retry.hidden=true;
    row.append(header, explanation, status, retry);
    return row;
}

/** 悬停读音图标达到该驻留时长后再展开说明卡片，避免光标滑过标题栏时误弹出遮挡画面。 */
export const VIDEO_READING_HELP_OPEN_DELAY_MS = 500;
/** 留出跨越图标与顶层说明之间间隙的宽限时长；重新进入任一节点会取消，明确关闭始终立即执行。 */
export const VIDEO_READING_HELP_CLOSE_DELAY_MS = 120;

const readingHelpOpenTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function cancelReadingHelpOpen(row: HTMLElement): void {
    const timer = readingHelpOpenTimers.get(row);
    if (timer !== undefined) {clearTimeout(timer); readingHelpOpenTimers.delete(row);}
}

function scheduleReadingHelpOpen(row: HTMLElement): void {
    cancelReadingHelpClose(row);
    const help = row.querySelector<HTMLElement>('[data-reading-help]')!;
    if (!help.hasAttribute('popover') || row.closest('[hidden], [inert]') || (!help.hidden && isReadingHelpPopoverOpen(help)) || readingHelpOpenTimers.has(row)) return;
    const wasConnected = row.isConnected;
    readingHelpOpenTimers.set(row, setTimeout(() => {
        readingHelpOpenTimers.delete(row);
        if (wasConnected && !row.isConnected) return;
        setReadingHelpOpen(row, true);
    }, VIDEO_READING_HELP_OPEN_DELAY_MS));
}

const readingHelpCloseTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function cancelReadingHelpClose(row: HTMLElement): void {
    const timer = readingHelpCloseTimers.get(row);
    if (timer !== undefined) {clearTimeout(timer); readingHelpCloseTimers.delete(row);}
}

/** 留出跨越图标与顶层说明之间间隙的时间；重新进入任一节点会取消，明确关闭始终立即执行。 */
function scheduleReadingHelpClose(row: HTMLElement): void {
    const help = row.querySelector<HTMLElement>('[data-reading-help]')!;
    if (help.hidden || readingHelpCloseTimers.has(row)) return;
    readingHelpCloseTimers.set(row, setTimeout(() => {
        readingHelpCloseTimers.delete(row);
        const toggle = row.querySelector<HTMLElement>('[data-action="toggle-reading-annotation"]')!;
        if ((toggle.getRootNode() as Document | ShadowRoot).activeElement !== toggle && !toggle.matches(':hover') && !help.matches(':hover')) setReadingHelpOpen(row, false);
    }, VIDEO_READING_HELP_CLOSE_DELAY_MS));
}

const EXPECTED_POPOVER_ERRORS = new Set([
    'InvalidStateError',
    'NotSupportedError',
    'SyntaxError',
    'HierarchyRequestError',
    'TypeError',
]);

function isExpectedPopoverError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const name = (error as {name?: unknown}).name;
    return typeof name === 'string' && EXPECTED_POPOVER_ERRORS.has(name);
}

function safeHidePopover(help: HTMLElement): void {
    if (typeof help.hidePopover !== 'function') return;
    try {
        help.hidePopover();
    } catch (error) {
        if (!isExpectedPopoverError(error)) throw error;
    }
}

function safeShowPopover(help: HTMLElement): boolean {
    if (typeof help.showPopover !== 'function') return false;
    try {
        help.showPopover();
        return true;
    } catch (error) {
        if (!isExpectedPopoverError(error)) throw error;
        return false;
    }
}

function setReadingHelpOpen(row: HTMLElement, open: boolean): void {
    cancelReadingHelpOpen(row);
    cancelReadingHelpClose(row);
    const help = row.querySelector<HTMLElement>('[data-reading-help]')!;
    if (open && row.closest('[hidden], [inert]')) return;
    // 不支持顶层提示时只使用按钮的原生 title，避免把整张说明卡挤进标题工具栏。
    if (open && !help.hasAttribute('popover')) return;
    if (!open && isReadingHelpPopoverOpen(help)) {
        safeHidePopover(help);
    }
    help.hidden = !open;
    if (open && help.hasAttribute('popover')) {
        if (!isReadingHelpPopoverOpen(help) && !safeShowPopover(help)) {
            help.hidden = true;
            return;
        }
        positionReadingHelp(row);
    }
}

function isReadingHelpPopoverOpen(help: HTMLElement): boolean {
    // 菜单在全屏或触屏宿主间搬移时，浏览器会自动收起顶层提示，不能用缓存状态判断。
    if (!help.hasAttribute('popover') || typeof help.matches !== 'function') return false;
    try {
        return help.matches(':popover-open');
    } catch (error) {
        if (!isExpectedPopoverError(error)) throw error;
        return false;
    }
}

function positionReadingHelp(row: HTMLElement): void {
    const help = row.querySelector<HTMLElement>('[data-reading-help]')!;
    if (!isReadingHelpPopoverOpen(help)) return;
    const bounds = row.querySelector<HTMLElement>('[data-action="toggle-reading-annotation"]')!.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const width = viewport?.width || window.innerWidth, height = viewport?.height || window.innerHeight;
    help.style.setProperty('--fr-reading-help-width', `${Math.min(280, width - 16)}px`);
    help.style.setProperty('--fr-reading-help-max-height', `${height - 16}px`);
    const helpHeight = help.getBoundingClientRect().height;
    help.style.setProperty('--fr-reading-help-left', `${Math.max(left + 8, Math.min(bounds.right - Math.min(280, width - 16), left + width - Math.min(280, width - 16) - 8))}px`);
    const preferredTop = bounds.top - helpHeight - 8 >= top + 8 ? bounds.top - helpHeight - 8 : bounds.bottom + 8;
    help.style.setProperty('--fr-reading-help-top', `${Math.max(top + 8, Math.min(preferredTop, top + height - helpHeight - 8))}px`);
}

/** 顶层提示不依赖祖先的 hidden，切入确认页时必须显式收起。 */
export function closeVideoMenuReadingHelp(menu: HTMLElement): void {
    const row = menu.querySelector<HTMLElement>('.fluent-read-video-menu-reading');
    if (row) setReadingHelpOpen(row, false);
}

/** 折叠状态由菜单节点拥有，不触发配置保存、翻译或下载。 */
export function handleVideoMenuDisclosure(menu: HTMLElement, action: string | undefined): boolean {
    if (action !== 'toggle-subtitle-downloads') return false;
    const button = menu.querySelector<HTMLButtonElement>('[data-action="toggle-subtitle-downloads"]')!;
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(open));
    menu.querySelector<HTMLElement>('[data-subtitle-downloads]')!.hidden = !open;
    syncDownloadGroupVisibility(menu);
    syncVideoPlayerMenuLayout(menu);
    return true;
}

/** Escape 先收起辅助内容，再由宿主处理选项页或菜单本身。 */
export function closeVideoMenuDisclosure(menu: HTMLElement): boolean {
    const help = menu.querySelector<HTMLElement>('[data-reading-help]');
    if (help && !help.closest('[hidden], [inert]') && (!help.hasAttribute('popover') || isReadingHelpPopoverOpen(help))) {
        const row = help.closest<HTMLElement>('.fluent-read-video-menu-reading')!;
        setReadingHelpOpen(row, false);
        return true;
    }
    const downloads = menu.querySelector<HTMLElement>('[data-subtitle-downloads]');
    if (downloads && !downloads.closest('[hidden], [inert]')) {
        handleVideoMenuDisclosure(menu, 'toggle-subtitle-downloads');
        menu.querySelector<HTMLButtonElement>('[data-action="toggle-subtitle-downloads"]')!.focus({preventScroll: true});
        return true;
    }
    return false;
}

/** 关闭菜单或离开工具页时重置临时内容，不移动焦点或改动用户偏好。 */
export function resetVideoMenuDisclosures(menu: HTMLElement): void {
    closeVideoMenuReadingHelp(menu);
    menu.querySelector<HTMLElement>('[data-subtitle-downloads]')!.hidden = true;
    menu.querySelector('[data-action="toggle-subtitle-downloads"]')!.setAttribute('aria-expanded', 'false');
    syncDownloadGroupVisibility(menu);
}

function syncDownloadGroupVisibility(menu: HTMLElement): void {
    const group = menu.querySelector<HTMLElement>('[data-download-group]');
    if (group) group.hidden = menu.querySelector('[data-action="toggle-subtitle-downloads"]')?.getAttribute('aria-expanded') !== 'true'
        && !menu.querySelector('[data-download-status]')?.textContent;
}

export interface VideoPlayerMenuOptions {
    /** 是否在菜单中提供完整句学习入口；默认开启，X 等不提供学习面板的站点传 false 省略该入口。 */
    allowSentenceLearning?: boolean;
    /** 站点特化标识；'x' 启用面向小框信息流视频的超紧凑图标布局并收纳低频设置。 */
    platform?: 'x';
}

/** 菜单始终由同一组节点更新，避免进度变化时丢失焦点与键盘状态。 */
export function createVideoPlayerMenu(language: UiLanguage, withLocalGeneration: boolean, options: VideoPlayerMenuOptions = {}): HTMLElement {
    const xPlatform = options.platform === 'x';
    const menu = document.createElement('div');
    menu.id = VIDEO_TRANSLATION_MENU_ID;
    menu.className = 'fluent-read-video-subtitle-menu fluent-read-video-ui notranslate';
    menu.hidden = true;
    menu.dataset.layout = 'stack';
    menu.dataset.view = 'main';
    menu.dataset.compact = String(withLocalGeneration);
    menu.dataset.panel = 'watch';
    if (xPlatform) menu.dataset.platform = 'x';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', translateVideoUi('video.menuAriaLabel', language));
    markVideoUi(menu);
    menu.addEventListener('pointerleave', event => {
        const row = menu.querySelector<HTMLElement>('.fluent-read-video-menu-reading')!;
        cancelReadingHelpOpen(row);
        const toggle = row.querySelector<HTMLElement>('[data-action="toggle-reading-annotation"]')!;
        const help = row.querySelector('[data-reading-help]');
        if (event.relatedTarget && event.relatedTarget instanceof Node && help?.contains(event.relatedTarget)) return;
        if ((toggle.getRootNode() as Document | ShadowRoot).activeElement !== toggle) scheduleReadingHelpClose(row);
    });

    // 子页只切换正文，所有页面共用同一标题和关闭按钮。
    const header = createHeader(language, withLocalGeneration);
    const reading = createReadingAnnotationRow(language);
    header.insertBefore(reading, header.querySelector('[data-action="close-menu"]'));
    header.insertBefore(createDownloadToggle(language), header.querySelector('[data-action="close-menu"]'));
    menu.appendChild(header);
    const main = createTextElement('div', 'fluent-read-video-menu-main', '');
    // 标题不进入滚动正文，软键盘或横屏压缩可用高度时仍能立即关闭菜单。
    const body = createTextElement('div', 'fluent-read-video-menu-body', '');
    const feedback = createTextElement('div', 'fluent-read-video-menu-reading-feedback', '');
    feedback.append(reading.querySelector('[data-reading-status]')!, reading.querySelector('[data-action="retry-reading-annotation"]')!);
    const showOriginal = keyedText('button', 'fluent-read-video-menu-secondary', 'settings.translationStyle.switchToBilingual', language);
    showOriginal.type = 'button';
    showOriginal.dataset.readingBilingual = 'true';
    showOriginal.dataset.action = 'show-reading-original';
    showOriginal.setAttribute('role', 'menuitem');
    showOriginal.hidden = true;
    feedback.appendChild(showOriginal);
    body.appendChild(feedback);
    main.appendChild(body);
    const learning = options.allowSentenceLearning === false
        ? null
        : (() => {
            const button = createButton('fluent-read-video-menu-item fluent-read-video-menu-learning', {'data-action': 'open-sentence-learning', role: 'menuitem'});
            button.append(createIcon('learning'), keyedText('span', 'fluent-read-video-menu-learning-label', 'video.learning.start', language), createIcon('next'));
            return button;
        })();
    if (withLocalGeneration) {
        const watch = createTextElement('div', 'fluent-read-video-menu-watch', '');
        const primary = createTextElement('div', 'fluent-read-video-menu-primary-ai', '');
        primary.appendChild(createAiGroup(language));
        const orderRow = createSubtitleOrderRow(language);
        const tools = createTextElement('div', 'fluent-read-video-menu-tools', '');
        tools.id = 'fluent-read-video-menu-tools';
        tools.hidden = true;
        if (xPlatform) {
            // X 视频框较小：将字幕选项收为标题栏图标按钮、双语顺序移入选项子页，首页仅保留模式与核心操作。
            const more = createButton('fluent-read-video-menu-more fluent-read-video-menu-tools-toggle', {
                'data-action': 'open-subtitle-tools',
                role: 'menuitem',
                'aria-expanded': 'false',
                'aria-controls': 'fluent-read-video-menu-tools',
            });
            more.dataset.i18nAriaKey = 'video.subtitleTools';
            setAccessibleName(more, translateVideoUi('video.subtitleTools', language));
            more.appendChild(createIcon('more'));
            header.insertBefore(more, header.querySelector('[data-action="close-menu"]'));
            watch.append(createModeShortcutBadge(), createModeGroup(language), createSourceStatus(language), primary);
            tools.append(orderRow);
        } else {
            const more = keyedText('button', 'fluent-read-video-menu-more', 'video.subtitleTools', language);
            more.type = 'button';
            more.dataset.action = 'open-subtitle-tools';
            more.setAttribute('role', 'menuitem');
            more.setAttribute('aria-expanded', 'false');
            more.setAttribute('aria-controls', 'fluent-read-video-menu-tools');
            // 标签与箭头分开，避免语言刷新移除图标。
            const label = keyedText('span', '', 'video.subtitleTools', language);
            delete more.dataset.i18nKey;
            more.replaceChildren(label, createIcon('next'));
            watch.append(createModeShortcutBadge(), createModeGroup(language), orderRow, createSourceStatus(language), primary, more);
        }

        const downloads = createDownloadDisclosure(language);
        const secondary = createTextElement('div', 'fluent-read-video-menu-secondary-ai', '');
        const regenerate = keyedText('button', 'fluent-read-video-menu-secondary', 'video.regenerate', language);
        regenerate.type = 'button';
        regenerate.dataset.action = 'regenerate-ai-subtitle';
        regenerate.setAttribute('role', 'menuitem');
        regenerate.hidden = true;
        tools.append(createAiModelSelection(), createTimingRow(language), secondary, regenerate);
        body.append(watch, tools, downloads);
        if (learning) body.append(learning);
        menu.append(main, createModelPrompt(language));
        return menu;
    }

    const display = createTextElement('div', 'fluent-read-video-menu-section fluent-read-video-menu-display', '');
    display.append(createModeShortcutBadge(), createModeGroup(language), createSubtitleOrderRow(language), createTimingRow(language));
    const translationStatus = createTranslationStatus(language);
    const actions = createDownloadDisclosure(language);
    actions.classList.add('fluent-read-video-menu-actions');
    const nativeHint = keyedText('p', 'fluent-read-video-menu-source-hint fluent-read-video-native-fullscreen-hint', 'video.nativeFullscreenHint', language);
    nativeHint.dataset.nativeFullscreenHint = 'true';
    nativeHint.hidden = true;
    body.append(display, translationStatus, actions);
    if (learning) body.append(learning);
    body.append(nativeHint);
    menu.appendChild(main);
    return menu;
}

/** 非本地 AI 播放器默认隐藏翻译异常行，仅在限流/失败/退避重试时显现并允许一键重试。 */
function createTranslationStatus(language: UiLanguage): HTMLElement {
    const row = createTextElement('div', 'fluent-read-video-menu-translation-status', '');
    row.dataset.translationStatus = 'true';
    row.hidden = true;
    const hint = createTextElement('p', 'fluent-read-video-menu-source-hint', '');
    hint.dataset.translationStatusHint = 'true';
    hint.setAttribute('role', 'status');
    hint.setAttribute('aria-live', 'polite');
    hint.setAttribute('aria-atomic', 'true');
    const actions = createTextElement('div', 'fluent-read-video-menu-source-actions', '');
    const retry = keyedText('button', 'fluent-read-video-menu-secondary', 'video.retryTranslation', language);
    retry.type = 'button';
    retry.dataset.action = 'retry-subtitle-translation';
    retry.setAttribute('role', 'menuitem');
    actions.appendChild(retry);
    row.append(hint, actions);
    return row;
}

export interface VideoTranslationStatusState {
    readonly status: 'idle' | 'error' | 'retrying';
    readonly message?: string;
    readonly canRetry?: boolean;
}

/** 同步翻译错误/退避重试状态到播放器入口按钮与非本地 AI 菜单行，无变化不触发 DOM 写入。 */
export function renderVideoTranslationStatus(
    menu: HTMLElement | null,
    button: HTMLElement | null,
    state: VideoTranslationStatusState,
    language: UiLanguage = 'zh-CN',
): void {
    if (button) {
        if (state.status === 'idle') {
            if (button.hasAttribute(VIDEO_PLAYER_STATUS_ATTRIBUTE)) button.removeAttribute(VIDEO_PLAYER_STATUS_ATTRIBUTE);
        } else {
            setAttrIfChanged(button, VIDEO_PLAYER_STATUS_ATTRIBUTE, state.status);
        }
    }
    if (!menu) return;
    const row = menu.querySelector<HTMLElement>('[data-translation-status]');
    if (!row) return;
    const visible = state.status !== 'idle';
    const hideRow = !visible;
    const visibilityChanged = row.hidden !== hideRow;
    if (visibilityChanged) row.hidden = hideRow;
    setDataIfChanged(row, 'error', String(state.status === 'error'));
    setDataIfChanged(row, 'status', state.status);
    const hint = row.querySelector<HTMLElement>('[data-translation-status-hint]')!;
    const defaultText = state.status === 'retrying'
        ? localizeVideoUiText('翻译服务暂时没有响应，将自动重试', language)
        : state.status === 'error'
            ? translateVideoUi('video.translationFailedHint', language)
            : '';
    const text = visible ? (state.message ? localizeVideoUiText(state.message, language) : defaultText) : '';
    const textChanged = hint.textContent !== text;
    if (textChanged) hint.textContent = text;
    const retry = row.querySelector<HTMLButtonElement>('[data-action="retry-subtitle-translation"]')!;
    const hideRetry = !visible || state.canRetry === false;
    const retryChanged = retry.hidden !== hideRetry;
    if (retryChanged) retry.hidden = hideRetry;
    if (visibilityChanged || textChanged || retryChanged) syncVideoPlayerMenuLayout(menu);
}

/** 选项页复用原节点；每秒状态更新不能把用户弹回首页。 */
export function setVideoMenuToolsOpen(menu: HTMLElement, open: boolean): void {
    const watch = menu.querySelector<HTMLElement>('.fluent-read-video-menu-watch');
    const tools = menu.querySelector<HTMLElement>('.fluent-read-video-menu-tools');
    if (!watch || !tools) return;
    const nextPanel = open ? 'tools' : 'watch';
    const panelChanged = menu.dataset.panel !== nextPanel;
    if (!open) resetVideoMenuDisclosures(menu);
    watch.hidden = open;
    tools.hidden = !open;
    menu.dataset.panel = nextPanel;
    if (panelChanged) menu.scrollTop = 0;
    menu.querySelector<HTMLElement>('[data-action="close-subtitle-tools"]')!.hidden = !open;
    menu.querySelector<HTMLElement>('[data-action="open-subtitle-tools"]')!.setAttribute('aria-expanded', String(open));
    syncVideoPlayerMenuLayout(menu);
}

/** 来源与错误只在菜单内解释，不在视频画面上反复弹出提示。 */
function createSourceStatus(language: UiLanguage): HTMLElement {
    const group = createTextElement('div', 'fluent-read-video-menu-source', '');
    const status = createTextElement('div', 'fluent-read-video-menu-source-status', '');
    status.dataset.sourceStatus = 'true';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    const hint = createTextElement('p', 'fluent-read-video-menu-source-hint', '');
    hint.dataset.sourceHint = 'true';
    const actions = createTextElement('div', 'fluent-read-video-menu-source-actions', '');
    for (const [action, key] of [
        ['retry-subtitle-translation', 'video.retryTranslation'],
    ]) {
        const button = keyedText('button', 'fluent-read-video-menu-secondary', key, language);
        button.type = 'button';
        button.dataset.action = action;
        button.setAttribute('role', 'menuitem');
        button.hidden = true;
        actions.appendChild(button);
    }
    group.append(status, hint, actions);
    return group;
}

export interface VideoSourceStatus {
    enabled: boolean;
    source: 'none' | 'native' | 'cache' | 'ai';
    cueCount: number;
    checking: boolean;
    generating: boolean;
    translationFailed: boolean;
    canRegenerate: boolean;
    /** 本地模型选择不依赖字幕来源，尚无字幕时也可打开工具页。 */
    canChooseModel?: boolean;
}

const renderingSourceMenus = new WeakSet<HTMLElement>();

export function renderVideoSourceStatus(menu: HTMLElement, state: VideoSourceStatus, language: UiLanguage): void {
    // 移动正在聚焦的 AI 操作会触发播放器 blur → 状态同步，不能重入同一次节点移动。
    if (renderingSourceMenus.has(menu)) return;
    renderingSourceMenus.add(menu);
    try { renderSourceStatus(menu, state, language); }
    finally { renderingSourceMenus.delete(menu); }
}

function renderSourceStatus(menu: HTMLElement, state: VideoSourceStatus, language: UiLanguage): void {
    const group = menu.querySelector<HTMLElement>('.fluent-read-video-menu-source');
    if (!group) return;
    const xPlatform = menu.dataset.platform === 'x';
    const key = !state.enabled ? 'video.sourceOff'
        : state.source !== 'none' ? `video.source.${state.source}`
            : state.generating ? 'video.sourcePreparing'
                : state.checking ? 'video.sourceChecking' : 'video.sourceMissing';
    const status = group.querySelector<HTMLElement>('[data-source-status]')!;
    const label = translateVideoUi(key, language, {count: state.cueCount});
    // 每秒同步不重写 live region，避免读屏器反复播报同一条状态。
    if (status.textContent !== label) status.textContent = label;
    const hintKey = !state.enabled ? ''
        : state.translationFailed ? 'video.translationFailedHint'
            : !xPlatform && state.source === 'none' && !state.generating && !state.checking ? 'video.sourceMissingHint' : '';
    const hint = group.querySelector<HTMLElement>('[data-source-hint]')!;
    const hintText = hintKey ? translateVideoUi(hintKey, language) : '';
    if (hint.textContent !== hintText) hint.textContent = hintText;
    const hideHint = !hintText;
    if (hint.hidden !== hideHint) hint.hidden = hideHint;
    setDataIfChanged(group, 'error', String(state.translationFailed && state.enabled));
    // X 信息流小视频去除“已关闭 / 暂未检测到字幕 / 正在生成字幕”等冗余说明，仅保留真实状态与异常反馈。
    const hideSourceGroup = xPlatform && (
        !state.enabled
        || (state.source === 'none' && !state.checking && !state.translationFailed)
        || (state.generating && !state.translationFailed)
    );
    if (group.hidden !== hideSourceGroup) group.hidden = hideSourceGroup;
    const aiButton = menu.querySelector<HTMLElement>('[data-action="toggle-ai-subtitle"]');
    if (aiButton) {
        setDataIfChanged(aiButton, 'native', String(state.source === 'native'));
        const aiGroup = aiButton.parentElement!;
        const primary = menu.querySelector<HTMLElement>('.fluent-read-video-menu-primary-ai')!;
        const secondary = menu.querySelector<HTMLElement>('.fluent-read-video-menu-secondary-ai')!;
        const destination = state.source === 'none' || state.generating ? primary : secondary;
        if (aiGroup.parentElement !== destination) {
            const heldFocus = aiGroup.contains(document.activeElement);
            destination.appendChild(aiGroup);
            // 重新识别先清空旧来源，可能在进入 generating 前已经移回首页。
            // 此时也要返回首页，否则失败提示会藏在不可见的 AI 操作中。
            if (destination === primary && menu.dataset.panel === 'tools') {
                setVideoMenuToolsOpen(menu, false);
            }
            if (heldFocus && destination === secondary && menu.dataset.panel === 'watch') {
                menu.querySelector<HTMLButtonElement>('[data-mode][aria-checked="true"]')?.focus();
            }
        }
        const hidePrimary = !state.enabled || destination !== primary;
        const hideSecondary = destination !== secondary;
        if (primary.hidden !== hidePrimary) primary.hidden = hidePrimary;
        if (secondary.hidden !== hideSecondary) secondary.hidden = hideSecondary;
    }
    const hideRetry = !state.enabled || !state.translationFailed;
    const retryButton = group.querySelector<HTMLButtonElement>('[data-action="retry-subtitle-translation"]')!;
    if (retryButton.hidden !== hideRetry) retryButton.hidden = hideRetry;
    const sourceActions = group.querySelector<HTMLElement>('.fluent-read-video-menu-source-actions')!;
    if (sourceActions.hidden !== hideRetry) sourceActions.hidden = hideRetry;
    const regenerateButton = menu.querySelector<HTMLButtonElement>('[data-action="regenerate-ai-subtitle"]')!;
    const hideRegenerate = !state.canRegenerate;
    if (regenerateButton.hidden !== hideRegenerate) regenerateButton.hidden = hideRegenerate;
    const canResetTiming = menu.querySelector<HTMLElement>('[data-timing-row]')?.hidden === false;
    const toolsButton = menu.querySelector<HTMLElement>('[data-action="open-subtitle-tools"]')!;
    const hideToolsButton = !state.enabled || (!xPlatform && state.source === 'none' && !canResetTiming && !state.canChooseModel);
    if (toolsButton.hidden !== hideToolsButton) toolsButton.hidden = hideToolsButton;
    for (const button of menu.querySelectorAll<HTMLButtonElement>('.fluent-read-video-menu-download')) {
        // 导出中由原操作释放按钮；来源刷新不能提前解除 busy 状态。
        if (button.getAttribute('aria-busy') === 'true') continue;
        const disableDownload = !state.enabled || state.cueCount === 0 || (state.source === 'ai' && state.generating);
        if (button.disabled !== disableDownload) button.disabled = disableDownload;
    }
}

/** 菜单内的方向键移动焦点，Space 等按键不冒泡成宿主播放器的暂停/快进。 */
export function handleVideoMenuNavigation(event: KeyboardEvent): void {
    if (!event.isTrusted) return;
    const menu = event.currentTarget as HTMLElement;
    if (!(event.target instanceof HTMLElement) || !menu.contains(event.target)) return;
    event.stopPropagation();
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    if (event.target.tagName === 'SELECT'
        && (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End')) return;
    const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    const scope = horizontal
        ? event.target.closest('.fluent-read-video-menu-mode-group, .fluent-read-video-menu-order-controls, .fluent-read-video-menu-timing-controls, .fluent-read-video-model-options, .fluent-read-video-model-prompt-actions')
        : menu;
    if (!scope) return;
    const controls = Array.from(scope.querySelectorAll<HTMLButtonElement | HTMLSelectElement>('button, select'))
        .filter(control => !control.disabled && !control.closest('[hidden], [inert]')
            && ((control.dataset.action !== 'close-subtitle-tools' && !control.classList.contains('fluent-read-video-menu-tools-toggle'))
                || menu.dataset.view === 'main'));
    if (!controls.length) return;
    event.preventDefault();
    const current = controls.indexOf(event.target as HTMLButtonElement | HTMLSelectElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1
        : (current + (event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1) + controls.length) % controls.length;
    const target = controls[next];
    const ownsBodyTarget = menu.querySelector('.fluent-read-video-menu-body')?.contains(target);
    if (menu.dataset.presentation === 'viewport' && (ownsBodyTarget || menu.dataset.viewportState === 'close-only')) {
        target.focus({preventScroll: true});
        revealVideoMenuBodyControl(menu, target);
    } else target.focus(); // 正常标题/提示面板沿用原生 focus 显露行为，不把自有正文规则扩到其他滚动区域。
}

/** “关闭”由总开关或隐藏字幕决定；三种显示方式只在字幕实际可见时高亮。 */
export function renderVideoMenuMode(menu: HTMLElement, selected: VideoMenuMode, disabled: boolean, disabledReason: string): void {
    menu.querySelectorAll<HTMLButtonElement>('.fluent-read-video-menu-mode-group [data-mode]').forEach((item) => {
        const checked = String(item.dataset.mode === selected);
        if (item.getAttribute('aria-checked') !== checked) item.setAttribute('aria-checked', checked);
        if (item.disabled !== disabled) item.disabled = disabled;
    });
    const group = menu.querySelector<HTMLElement>('.fluent-read-video-menu-mode-group');
    const title = disabled ? disabledReason : '';
    if (group && group.title !== title) group.title = title;
}

/** 按需展示模式切换快捷键胶囊；未启用或无快捷键时隐藏，不触发多余 DOM 写入。 */
export function renderVideoMenuModeShortcut(menu: HTMLElement, shortcut: string | null, language: UiLanguage): void {
    const badge = menu.querySelector<HTMLElement>('[data-mode-shortcut-badge]');
    if (!badge) return;
    const normalized = shortcut?.trim() || '';
    const hide = !normalized;
    if (badge.hidden !== hide) badge.hidden = hide;
    if (hide) {
        if (badge.textContent) badge.textContent = '';
        return;
    }
    const text = translateVideoUi('video.modeShortcut.menuBadge', language, {shortcut: normalized});
    if (badge.textContent !== text) badge.textContent = text;
}

/** 持久配置更新时复用按钮；无时间轴且无偏移时整行收起，仍允许清除已有偏移。 */
export function renderVideoSubtitleTiming(menu: HTMLElement, offsetMs: number, available: boolean, language: UiLanguage): void {
    const row = menu.querySelector<HTMLElement>('[data-timing-row]')!;
    const hideRow = !available && offsetMs === 0;
    if (row.hidden !== hideRow) row.hidden = hideRow;
    const title = available ? '' : localizeVideoUiText('当前字幕暂不支持时间调整', language);
    if (row.title !== title) row.title = title;
    const value = menu.querySelector<HTMLOutputElement>('[data-subtitle-offset]')!;
    const text = `${offsetMs > 0 ? '+' : ''}${(offsetMs / 1000).toFixed(1)} s`;
    if (value.textContent !== text) value.textContent = text;
    const label = localizeVideoUiText('字幕时间偏移', language);
    setAttrIfChanged(value, 'aria-label', label);
    const earlier = menu.querySelector<HTMLButtonElement>('[data-action="subtitle-earlier"]')!;
    const later = menu.querySelector<HTMLButtonElement>('[data-action="subtitle-later"]')!;
    const reset = menu.querySelector<HTMLButtonElement>('[data-action="reset-subtitle-timing"]')!;
    const disableEarlier = !available || offsetMs <= -10_000;
    const disableLater = !available || offsetMs >= 10_000;
    const disableReset = offsetMs === 0;
    if (earlier.disabled !== disableEarlier) earlier.disabled = disableEarlier;
    if (later.disabled !== disableLater) later.disabled = disableLater;
    if (reset.disabled !== disableReset) reset.disabled = disableReset;
    setAccessibleName(earlier, localizeVideoUiText('提前 0.5 秒', language));
    setAccessibleName(later, localizeVideoUiText('延后 0.5 秒', language));
    setAccessibleName(reset, localizeVideoUiText('重置字幕时间', language));
}

const SELF_CONTAINED_MODEL_DOWNLOAD_ERRORS = new Set<string>([
    LOCAL_VIDEO_MODEL_DOWNLOAD_ERROR,
    LOCAL_VIDEO_MODEL_SHARED_DIRECTORY_PERMISSION_ERROR,
    LOCAL_VIDEO_MODEL_STORAGE_QUOTA_ERROR,
    LOCAL_VIDEO_MODEL_TIMEOUT_ERROR,
    LOCAL_VIDEO_MODEL_CANCELLED_ERROR,
    LOCAL_VIDEO_MODEL_BUSY_ERROR,
]);

/**
 * 格式化本地 AI 模型下载失败文案：
 * 已是完整可展示的下载/授权/空间/超时/取消/忙碌提示，或本地化后已自带失败前缀时不再重复拼接
 * `video.aiModelDownloadFailed`（避免出现“模型下载失败：模型下载失败，请检查网络后重试”或把完整引导挤出两行）。
 */
export function formatVideoAiModelDownloadError(message: string, language: UiLanguage): string {
    const trimmed = message.trim();
    const localized = localizeVideoUiText(trimmed, language);
    const prefix = translateVideoUi('video.aiModelDownloadFailed', language, {error: ''}).replace(/[:：\s]+$/u, '');
    if (!localized) return prefix;
    if (SELF_CONTAINED_MODEL_DOWNLOAD_ERRORS.has(trimmed)) return localized;
    if (prefix && localized.toLowerCase().startsWith(prefix.toLowerCase())) return localized;
    return translateVideoUi('video.aiModelDownloadFailed', language, {error: localized});
}

export interface VideoAiMenuState {
    available: boolean;
    checking: boolean;
    downloading?: boolean;
    /** 模型下载的真实字节进度；尚未收到或总量未知时菜单保持循环动画。 */
    downloadProgress?: DownloadProgress;
    active: boolean;
    fullActive: boolean;
    phase: VideoAiFullCapturePhase;
    progress: VideoAiFullCaptureProgress;
    error: string;
}

export function renderVideoAiMenu(menu: HTMLElement, state: VideoAiMenuState, language: UiLanguage): void {
    const button = menu.querySelector<HTMLButtonElement>('[data-action="toggle-ai-subtitle"]');
    if (!button) return;
    const ready = state.fullActive && state.phase === 'ready';
    const downloading = state.downloading === true;
    const processing = state.active && !ready;
    const labelKey = !state.available ? 'video.aiUnavailable'
        : downloading ? 'video.aiDownloadingModel'
            : state.checking ? 'video.aiCheckingModel'
                : ready ? 'video.aiDisable'
                    : processing ? 'video.aiStop'
                        : state.error ? 'video.aiRetry'
                            : 'video.aiGenerate';
    let detail = '';
    let percent: number | undefined;
    if (state.fullActive) {
        if (state.phase === 'capturing') {
            detail = translateVideoUi('video.aiReadingAudio', language);
            if (state.progress.captureMode !== 'playback' && state.progress.capturedMs > 0 && state.progress.durationMs > 0) {
                percent = Math.round(state.progress.progress * 100);
                detail = state.progress.transcribedMs > 0
                    ? translateVideoUi('video.aiTranscribing', language, {percent})
                    : `${detail} ${percent}%`;
            }
        }
        else if (state.phase === 'transcribing' || state.phase === 'translating') {
            percent = Math.round(state.progress.progress * 100);
            detail = translateVideoUi(state.phase === 'transcribing' ? 'video.aiTranscribing' : 'video.aiTranslating', language, {percent});
        } else if (ready) detail = translateVideoUi('video.aiReady', language);
        else detail = translateVideoUi('video.aiPreparing', language);
    }
    if (state.error && !downloading && !state.checking) detail = localizeVideoUiText(state.error, language);
    const title = state.error && !downloading ? localizeVideoUiText(state.error, language) : (downloading ? '' : detail);
    let downloadDescription = '';
    if (downloading && state.downloadProgress) {
        // 菜单宽度有限：按钮上只写百分比（总量未知时写已下载体积），完整字节数写入无障碍描述；
        // 不使用原生 title 悬停提示，避免禁用按钮上的动态下载进度在 macOS Chrome 弹出遮挡并滞留到失败后。
        percent = downloadProgressPercent(state.downloadProgress);
        detail = percent === undefined ? formatDownloadBytes(state.downloadProgress.loaded) : `${percent}%`;
        downloadDescription = formatDownloadProgress(state.downloadProgress);
    }
    const nextDisabled = !state.available || state.checking || downloading;
    if (button.disabled !== nextDisabled) button.disabled = !state.available || state.checking || downloading;
    setAttrIfChanged(button, 'aria-checked', String(state.active));
    setDataIfChanged(button, 'processing', String(processing || state.checking || downloading));
    setDataIfChanged(button, 'downloading', String(downloading));
    setDataIfChanged(button, 'error', String(Boolean(state.error) && !downloading));
    setDataIfChanged(button, 'ready', String(ready));
    // 确定进度显示为进度条；读取音频、尚未收到下载进度等无法给出比例的阶段使用循环动画。
    setDataIfChanged(button, 'progress', percent === undefined ? (processing || downloading ? 'indeterminate' : 'none') : 'determinate');
    const rawPercent = percent ?? 0;
    const progress = `${rawPercent}%`;
    const progressScale = String(Math.max(0, Math.min(1, rawPercent / 100)));
    setStyleIfChanged(button, '--fluent-read-video-ai-progress', progress);
    setStyleIfChanged(button, '--fluent-read-video-ai-progress-scale', progressScale);
    const labelElement = button.querySelector<HTMLElement>('.fluent-read-video-menu-label')!;
    setDataIfChanged(labelElement, 'i18nKey', labelKey);
    const label = translateVideoUi(labelKey, language);
    if (labelElement.textContent !== label) labelElement.textContent = label;
    const stateElement = button.querySelector<HTMLElement>('[data-state]')!;
    if (stateElement.textContent !== detail) stateElement.textContent = detail;
    if (title) {
        if (button.title !== title) button.title = title;
    } else if (button.hasAttribute('title')) {
        button.removeAttribute('title');
    }
    if (downloadDescription) {
        setAttrIfChanged(button, 'aria-description', downloadDescription);
    } else if (button.hasAttribute('aria-description')) {
        button.removeAttribute('aria-description');
    }
}

const downloadStatusTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/**
 * 两个下载共用一行状态。每次写入取消前一次清理，避免旧下载清掉新反馈；
 * 卸载时写入空状态即可释放菜单拥有的计时器。
 */
export function setVideoMenuDownloadStatus(menu: HTMLElement, text: string, clearAfterMs?: number): void {
    clearTimeout(downloadStatusTimers.get(menu));
    downloadStatusTimers.delete(menu);
    menu.querySelector<HTMLElement>('[data-download-status]')!.textContent = text;
    syncDownloadGroupVisibility(menu);
    syncVideoPlayerMenuLayout(menu);
    if (clearAfterMs === undefined) return;
    downloadStatusTimers.set(menu, setTimeout(() => {
        downloadStatusTimers.delete(menu);
        setVideoMenuDownloadStatus(menu, '');
    }, clearAfterMs));
}

export interface VideoModelPromptOption {
    readonly value: VideoLocalTranscriptionModel;
    readonly downloadSizeMb: number;
}

export interface VideoModelPromptState {
    readonly options: readonly VideoModelPromptOption[];
    readonly downloaded: readonly VideoLocalTranscriptionModel[];
    readonly recommended: VideoLocalTranscriptionModel;
    readonly selected: VideoLocalTranscriptionModel;
    /** 同一菜单视图可用于首次下载或用户主动更换当前识别模型。 */
    readonly purpose?: 'setup' | 'selection';
}

export interface VideoAiModelSelectionState {
    readonly model: VideoLocalTranscriptionModel;
    readonly available: boolean;
    readonly disabled: boolean;
}

const MODEL_NAME_KEYS: Record<VideoLocalTranscriptionModel, [name: string, hint: string]> = {
    tiny: ['video.modelTinyName', 'video.modelTinyHint'],
    base: ['video.modelBaseName', 'video.modelBaseHint'],
    small: ['video.modelSmallName', 'video.modelSmallHint'],
    'sensevoice-small': ['video.modelSenseVoiceName', 'video.modelSenseVoiceHint'],
};

/** 只呈现当前配置与是否可操作，不替用户选择模型或中断现有字幕。 */
export function renderVideoAiModelSelection(menu: HTMLElement, state: VideoAiModelSelectionState, language: UiLanguage): void {
    const button = menu.querySelector<HTMLButtonElement>('[data-action="select-ai-model"]');
    if (!button) return;
    const params = {model: translateVideoUi(MODEL_NAME_KEYS[state.model][0], language)};
    const serializedParams = JSON.stringify(params);
    const hideButton = !state.available;
    const disableButton = !state.available || state.disabled;
    if (button.hidden !== hideButton) button.hidden = hideButton;
    if (button.disabled !== disableButton) button.disabled = disableButton;
    setDataIfChanged(button, 'model', state.model);
    setDataIfChanged(button, 'i18nAriaKey', 'video.modelSelectionAria');
    setDataIfChanged(button, 'i18nParams', serializedParams);
    setAccessibleName(button, translateVideoUi('video.modelSelectionAria', language, params));
    setAttrIfChanged(button, 'aria-expanded', String(menu.dataset.view === 'model-prompt'
        && menu.querySelector<HTMLElement>('[data-model-prompt]')?.dataset.purpose === 'selection'));
    const label = button.querySelector<HTMLElement>('.fluent-read-video-menu-label')!;
    setDataIfChanged(label, 'i18nKey', 'video.modelSelection');
    setDataIfChanged(label, 'i18nParams', serializedParams);
    const text = translateVideoUi('video.modelSelection', language, params);
    if (label.textContent !== text) label.textContent = text;
}

function createModelPrompt(language: UiLanguage): HTMLElement {
    const prompt = createTextElement('section', 'fluent-read-video-model-prompt', '');
    prompt.id = 'fluent-read-video-model-prompt';
    prompt.dataset.modelPrompt = 'true';
    prompt.hidden = true;
    prompt.setAttribute('role', 'group');
    prompt.setAttribute('aria-labelledby', 'fluent-read-video-model-prompt-title');
    const head = createTextElement('div', 'fluent-read-video-model-prompt-head', '');
    const title = keyedText('span', 'fluent-read-video-model-prompt-title', 'video.modelPromptTitle', language);
    title.id = 'fluent-read-video-model-prompt-title';
    head.append(createIcon('sparkle'), title);
    const options = createTextElement('div', 'fluent-read-video-model-options', '');
    options.dataset.modelOptions = 'true';
    options.setAttribute('role', 'radiogroup');
    options.setAttribute('aria-labelledby', 'fluent-read-video-model-prompt-title');
    const actions = createTextElement('div', 'fluent-read-video-model-prompt-actions', '');
    const cancel = keyedText('button', 'fluent-read-video-model-prompt-cancel', 'video.modelPromptCancel', language);
    cancel.type = 'button';
    cancel.dataset.action = 'model-prompt-cancel';
    cancel.setAttribute('role', 'menuitem');
    const confirm = keyedText('button', 'fluent-read-video-model-prompt-confirm', 'video.modelPromptDownload', language);
    confirm.type = 'button';
    confirm.dataset.action = 'model-prompt-confirm';
    confirm.setAttribute('role', 'menuitem');
    actions.append(cancel, confirm);
    prompt.append(head, options, actions);
    return prompt;
}

function renderModelOption(option: VideoModelPromptOption, state: VideoModelPromptState, language: UiLanguage): HTMLButtonElement {
    const button = createButton('fluent-read-video-model-option', {role: 'menuitemradio'});
    button.dataset.modelChoice = option.value;
    const [nameKey, hintKey] = MODEL_NAME_KEYS[option.value];
    button.dataset.i18nTitleKey = hintKey;
    const isSenseVoice = option.value === 'sensevoice-small';
    button.title = isSenseVoice
        ? `${translateVideoUi(hintKey, language)} · ${translateVideoUi('video.modelSenseVoiceLicense', language)}`
        : translateVideoUi(hintKey, language);
    const radio = createTextElement('span', 'fluent-read-video-model-option-radio', '');
    radio.setAttribute('aria-hidden', 'true');
    const name = createTextElement('span', 'fluent-read-video-model-option-name', '');
    name.appendChild(keyedText('span', '', nameKey, language));
    if (option.value === state.recommended) {
        name.appendChild(keyedText('span', 'fluent-read-video-model-option-badge', 'video.modelRecommended', language));
    }
    const downloaded = state.downloaded.includes(option.value);
    const size = downloaded
        ? keyedText('span', 'fluent-read-video-model-option-size is-downloaded', 'video.modelDownloaded', language)
        : keyedText('span', 'fluent-read-video-model-option-size', 'video.modelSize', language, {size: option.downloadSizeMb});
    button.append(radio, name, size, keyedText('span', 'fluent-read-video-model-option-hint', hintKey, language));
    if (isSenseVoice) button.appendChild(keyedText('span', 'fluent-read-video-model-option-hint', 'video.modelSenseVoiceLicense', language));
    return button;
}

/** 在同一弹层内切换到模型确认视图；传入 null 回到主菜单。 */
export function renderVideoModelPrompt(menu: HTMLElement, state: VideoModelPromptState | null, language: UiLanguage): void {
    // 常规状态刷新没有确认视图时不访问其节点，也不重测主菜单。
    if (!state && !isVideoModelPromptOpen(menu)) return;
    const prompt = menu.querySelector<HTMLElement>('[data-model-prompt]');
    if (!prompt) return;
    const main = menu.querySelector<HTMLElement>('.fluent-read-video-menu-main')!;
    menu.querySelector<HTMLElement>('[data-action="select-ai-model"]')?.setAttribute('aria-expanded', String(state?.purpose === 'selection'));
    const wasOpen = isVideoModelPromptOpen(menu);
    if (!state) {
        prompt.hidden = true;
        main.hidden = false;
        menu.dataset.view = 'main';
        menu.scrollTop = 0;
        syncVideoPlayerMenuLayout(menu);
        return;
    }
    const selection = state.purpose === 'selection';
    prompt.dataset.purpose = selection ? 'selection' : 'setup';
    const title = prompt.querySelector<HTMLElement>('.fluent-read-video-model-prompt-title')!;
    title.dataset.i18nKey = selection ? 'video.modelSelectionTitle' : 'video.modelPromptTitle';
    title.textContent = translateVideoUi(title.dataset.i18nKey, language);
    // 菜单状态每秒都会刷新；选项只在内容变化时重建，切换选择时原地更新，避免移除正在聚焦的按钮。
    const options = prompt.querySelector<HTMLElement>('[data-model-options]')!;
    const optionsKey = JSON.stringify([language, state.recommended, state.downloaded, state.options]);
    if (options.dataset.renderKey !== optionsKey) {
        options.dataset.renderKey = optionsKey;
        options.replaceChildren(...state.options.map(option => renderModelOption(option, state, language)));
    }
    options.querySelectorAll<HTMLElement>('[data-model-choice]').forEach((option) => {
        option.setAttribute('aria-checked', String(option.dataset.modelChoice === state.selected));
    });
    const confirm = prompt.querySelector<HTMLButtonElement>('[data-action="model-prompt-confirm"]')!;
    const confirmKey = state.downloaded.includes(state.selected) ? 'video.modelPromptStart' : 'video.modelPromptDownload';
    confirm.dataset.i18nKey = confirmKey;
    confirm.textContent = translateVideoUi(confirmKey, language);
    prompt.dataset.selectedModel = state.selected;
    closeVideoMenuReadingHelp(menu);
    main.hidden = true;
    prompt.hidden = false;
    menu.dataset.view = 'model-prompt';
    if (!wasOpen) menu.scrollTop = 0;
    syncVideoPlayerMenuLayout(menu);
}

export function isVideoModelPromptOpen(menu: HTMLElement): boolean {
    return menu.dataset.view === 'model-prompt';
}

/** 退出原位模型视图后只恢复可见操作的焦点，不切换工具页或播放器。 */
export function focusVideoModelPromptReturn(menu: HTMLElement, purpose?: 'selection'): void {
    const selectors = [
        ...(purpose === 'selection' ? ['[data-action="select-ai-model"]'] : []),
        '[data-action="toggle-ai-subtitle"]',
        '[data-action="close-subtitle-tools"]',
        '[data-mode][aria-checked="true"]',
    ];
    for (const selector of selectors) {
        const button = menu.querySelector<HTMLButtonElement>(selector);
        if (!button || button.disabled || button.closest('[hidden]')) continue;
        button.focus();
        return;
    }
}

/** 极矮视口不改子页/选中值/滚动位置；只隔离暂时折叠的自有分支，恢复时不搬回焦点。 */
function syncVideoMenuCloseOnly(menu: HTMLElement, closeOnly: boolean): void {
    const wasCloseOnly = menu.dataset.viewportState === 'close-only';
    if (!closeOnly && !wasCloseOnly) return;
    const folded = Array.from(menu.querySelectorAll<HTMLElement>(
        ':scope > :not(.fluent-read-video-menu-title), :scope > .fluent-read-video-menu-title > :not(.fluent-read-video-menu-close)',
    ));
    const active = menu.ownerDocument.activeElement;
    const heldFoldedFocus = closeOnly && folded.some(node => node.contains(active));
    if (closeOnly && !wasCloseOnly) menu.dataset.viewportState = 'close-only';
    if (!closeOnly) delete menu.dataset.viewportState;
    for (const node of folded) {
        if (closeOnly && !node.hasAttribute('inert')) {
            node.setAttribute('inert', '');
            node.dataset.viewportInert = 'true';
        } else if (!closeOnly && node.dataset.viewportInert === 'true') {
            node.removeAttribute('inert');
            delete node.dataset.viewportInert;
        }
    }
    if (heldFoldedFocus) menu.querySelector<HTMLButtonElement>('[data-action="close-menu"]')!.focus({preventScroll: true});
}

/** 只显露自有正文内的明确焦点目标；不用 scrollIntoView，也不改变宿主页面或焦点。 */
export function revealVideoMenuBodyControl(menu: HTMLElement, control: HTMLElement | null): void {
    if (menu.hidden || menu.dataset.presentation !== 'viewport' || menu.dataset.viewportState === 'close-only'
        || !control || control.closest('[hidden], [inert]')) return;
    const body = menu.querySelector<HTMLElement>('.fluent-read-video-menu-body');
    if (!body?.contains(control)) return;
    const bounds = body.getBoundingClientRect(), target = control.getBoundingClientRect();
    if (!(bounds.height > 0 && body.clientHeight > 0 && target.height > 0)) return;
    // 外接矩形可能带站点变换；scrollTop 使用未变换的 CSS 像素，正文边框不属于滚动窗口。
    const scale = bounds.height / (body.offsetHeight || bounds.height);
    const top = bounds.top + body.clientTop * scale, bottom = top + body.clientHeight * scale;
    if (!(scale > 0) || ![scale, top, bottom, target.top, target.bottom].every(Number.isFinite)) return;
    const delta = target.top < top ? target.top - top : target.bottom > bottom ? target.bottom - bottom : 0;
    if (delta) body.scrollTop += delta / scale;
}

const viewportMenuSizes = new WeakMap<HTMLElement, {width: number; height: number}>();
const desktopMenuLayoutKeys = new WeakMap<HTMLElement, string>();

/**
 * 触屏安全视口按宽度分列，不测量短视频溢出；桌面宿主保持播放器布局尺寸，
 * 矮而宽的播放器改为双列，其余保持单列，并按几何与可见状态记忆化避免周期抖动。
 */
export function syncVideoPlayerMenuLayout(menu: HTMLElement): void {
    const hideTools = menu.dataset.view !== 'main';
    for (const tool of menu.querySelectorAll<HTMLElement>('.fluent-read-video-menu-reading-header, [data-action="toggle-subtitle-downloads"]')) {
        if (tool.hidden !== hideTools) tool.hidden = hideTools;
    }
    const player = menu.parentElement;
    if (menu.hidden || !player) {desktopMenuLayoutKeys.delete(menu); return;}
    // 使用布局尺寸而非变换后的外接矩形，与菜单自身的 CSS 像素保持同一坐标系。
    const width = player.clientWidth;
    const height = player.clientHeight;
    if (!width || !height) return;
    const reading = menu.querySelector<HTMLElement>('.fluent-read-video-menu-reading');
    if (reading) positionReadingHelp(reading);
    syncVideoMenuCloseOnly(menu, menu.dataset.presentation === 'viewport' && height < VIEWPORT_MENU_CLOSE_ONLY_HEIGHT_PX);
    // 触屏菜单的宿主是已扣除安全区的可见视口，不能再按短视频的高度测量/压缩。
    if (menu.dataset.presentation === 'viewport') {
        desktopMenuLayoutKeys.delete(menu);
        const layout = width >= VIEWPORT_MENU_WIDE_MIN_WIDTH_PX ? 'wide' : 'stack';
        if (menu.dataset.layout !== layout) menu.dataset.layout = layout;
        const previous = viewportMenuSizes.get(menu);
        viewportMenuSizes.set(menu, {width, height});
        // 只在宿主尺寸确实变化时照顾已有正文焦点，周期状态刷新不能拉回用户手动滚动的位置。
        if (!previous || previous.width !== width || previous.height !== height) {
            revealVideoMenuBodyControl(menu, menu.ownerDocument.activeElement as HTMLElement | null);
        }
        return;
    }
    viewportMenuSizes.delete(menu);
    const minWideWidth = menu.dataset.view === 'model-prompt'
        ? MODEL_PROMPT_WIDE_MIN_PLAYER_WIDTH_PX
        : WIDE_LAYOUT_MIN_PLAYER_WIDTH_PX;
    // 窄播放器和 X 观看首页固定单列，无需强制测量内容高度。
    if (width < minWideWidth
        || (menu.dataset.compact === 'true' && menu.dataset.panel === 'watch' && menu.dataset.view === 'main')) {
        desktopMenuLayoutKeys.delete(menu);
        if (menu.dataset.layout !== 'stack') menu.dataset.layout = 'stack';
        return;
    }
    const rowVisible = (selector: string) => {
        const element = menu.querySelector<HTMLElement>(selector);
        return element && !element.hidden ? 1 : 0;
    };
    const rowText = (selector: string) => {
        const element = menu.querySelector<HTMLElement>(selector);
        return element && !element.hidden ? element.textContent : '';
    };
    const hasDownloadStatus = Boolean(menu.querySelector('[data-download-status]')?.textContent);
    const downloadsOpen = menu.querySelector('[data-action="toggle-subtitle-downloads"]')?.getAttribute('aria-expanded') === 'true';
    const sourceError = menu.querySelector<HTMLElement>('.fluent-read-video-menu-source')?.dataset.error === 'true';
    const translationStatusVisible = rowVisible('[data-translation-status]');
    const translationStatusText = translationStatusVisible ? rowText('[data-translation-status-hint]') : '';
    const translationRetryVisible = translationStatusVisible ? rowVisible('[data-translation-status] [data-action="retry-subtitle-translation"]') : 0;
    const modelPrompt = menu.querySelector<HTMLElement>('[data-model-prompt]');
    const modelOptions = menu.querySelector<HTMLElement>('[data-model-options]');
    const layoutKey = [
        width,
        height,
        menu.dataset.presentation,
        menu.dataset.view,
        menu.dataset.panel,
        menu.dataset.compact,
        downloadsOpen,
        hasDownloadStatus,
        sourceError,
        translationStatusVisible,
        translationStatusText,
        translationRetryVisible,
        rowVisible('[data-mode-shortcut-badge]'),
        rowVisible('[data-timing-row]'),
        rowVisible('[data-subtitle-order-hint]'),
        rowVisible('[data-native-fullscreen-hint]'),
        rowVisible('[data-reading-status]'),
        rowText('[data-reading-status]'),
        rowVisible('[data-action="retry-reading-annotation"]'),
        rowVisible('[data-reading-bilingual]'),
        rowVisible('.fluent-read-video-menu-source'),
        rowVisible('[data-source-hint]'),
        rowText('[data-source-hint]'),
        rowVisible('.fluent-read-video-menu-primary-ai'),
        rowVisible('.fluent-read-video-menu-secondary-ai'),
        rowVisible('[data-action="regenerate-ai-subtitle"]'),
        rowVisible('[data-action="open-subtitle-tools"]'),
        rowVisible('[data-action="select-ai-model"]'),
        modelPrompt?.dataset.purpose,
        modelOptions?.dataset.renderKey,
        menu.querySelector('.fluent-read-video-menu-mode')?.textContent,
    ].join('\u001f');
    if (desktopMenuLayoutKeys.get(menu) === layoutKey) return;
    // 下载反馈只短暂出现，不参与布局判断，避免文字出现和消失时菜单来回切换形状。
    if (menu.dataset.layout !== 'stack') menu.dataset.layout = 'stack';
    if (hasDownloadStatus) menu.dataset.measuring = 'true';
    const needed = menu.scrollHeight;
    if (hasDownloadStatus) delete menu.dataset.measuring;
    const available = height - MENU_BOTTOM_OFFSET_PX - MENU_TOP_GAP_PX;
    if (needed > available * STACK_LAYOUT_MAX_HEIGHT_RATIO) menu.dataset.layout = 'wide';
    desktopMenuLayoutKeys.set(menu, layoutKey);
}
