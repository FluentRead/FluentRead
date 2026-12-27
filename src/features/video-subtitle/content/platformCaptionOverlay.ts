/**
 * @file src/features/video-subtitle/content/platformCaptionOverlay.ts
 * 文件职责：管理平台字幕的隔离 Shadow DOM 浮层、外观变量缓存、几何定位、自适应字号与读音行更新。
 * 主要内容：懒创建 #fluent-read-platform-captions 宿主与双语/读音/内联工具条结构；跨全屏容器自动迁移宿主；缓存外观 CSS 变量与几何尺寸以减少重排；复用 fitVideoSubtitleFontSize 与 setSubtitlePanelScrollable 处理长字幕和读音滚动；独立协调读音请求与后继句预取。
 * 模块边界：不拥有视频轨道、翻译缓存请求策略或配置订阅，仅通过注入端口读取配置与回调并暴露 render/clear/fit/invalidateLayout/destroy 接口。
 */
import type {Config} from '@/src/core/config/model';
import {translate} from '@/src/core/i18n';
import {getVideoSubtitleAppearanceCssVars} from '@/src/core/config/videoSubtitleAppearance';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {getFullscreenElement} from '@/src/platform/dom/fullscreen';
import type {VisualViewportRect} from '@/src/platform/dom/visualViewport';
import type {VideoCoursePlatform} from '@/src/core/config/videoCourse';
import {setStyleIfChanged} from './platformCaptionLifecycle';
import {normalizeVideoCaptionText} from './subtitleLogic';
import {fitVideoSubtitleFontSize} from './subtitleLayout';
import {resetSubtitlePanelLayout, setSubtitlePanelScrollable} from './subtitleControlLayout';
import type {VideoSubtitleCue} from './youtubeSubtitleData';
import type {VideoReadingAnnotationSession} from './readingAnnotationSession';

export interface PlatformCaptionOverlayPorts {
    doc: Document;
    cfg: Config;
    course: VideoCoursePlatform | 'coursera' | null;
    label: (text: string) => string;
    patch: (patch: Partial<Config>) => void;
    hideTools: () => boolean;
    viewport: () => VisualViewportRect;
    readings: Pick<VideoReadingAnnotationSession, 'peek' | 'request' | 'cancelPending' | 'retainPrefetches'>;
    dead: () => boolean;
    onRetry: () => void;
}

export interface PlatformCaptionOverlayRenderInput {
    source: string;
    language: string;
    cues: readonly VideoSubtitleCue[];
    currentMs: number;
    bounds?: DOMRect;
}

export interface PlatformCaptionOverlay {
    ensure(): void;
    render(input: PlatformCaptionOverlayRenderInput): void;
    clear(): void;
    fit(): void;
    invalidateLayout(): void;
    isRetryVisible(): boolean;
    setRetryHidden(hidden: boolean): void;
    setTranslatedText(text: string): void;
    getTranslatedText(): string;
    destroy(): void;
}

const SUB_VAR = '--fluent-read-video-subtitle-';
const OVERLAY_CSS = `:host([data-course]){text-align:center}:host([data-course]) .panel{display:inline-flex;flex-direction:column;max-width:100%;vertical-align:bottom}:host([hidden]){display:none!important}*{box-sizing:border-box}.panel{font-family:var(${SUB_VAR}font-family);text-align:center;line-height:var(${SUB_VAR}line-spacing);font-size:20px;text-shadow:var(${SUB_VAR}text-shadow);background:var(${SUB_VAR}background);border-radius:8px;padding:8px 12px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:45vh;overflow:hidden}.panel[data-fluent-read-subtitle-scrollable="true"]{overflow-y:auto;overflow-x:hidden;pointer-events:auto;overscroll-behavior:contain;touch-action:pan-y pinch-zoom}.panel[data-fluent-read-subtitle-scrollable="true"]:focus-visible{outline:2px solid currentColor;outline-offset:-2px}.source,.reading{color:var(${SUB_VAR}text-color)}.reading{font-size:max(12px,.72em);line-height:1.35}.translation{color:var(${SUB_VAR}translation-color)}.source,.translation{-webkit-text-stroke:var(${SUB_VAR}text-stroke);paint-order:stroke fill}.tools{display:flex;justify-content:center;gap:8px;margin-top:4px;opacity:.8;pointer-events:auto;text-shadow:none;-webkit-text-stroke:0}select,button{font:12px system-ui;color:#fff;background:#17222e;border:1px solid #8c98a5;border-radius:5px;padding:3px 7px}select:focus-visible,button:focus-visible{outline:2px solid #ffe45c}[hidden]{display:none!important}`;

/** 创建隔离的平台字幕 Shadow DOM 浮层控制器。 */
export function createPlatformCaptionOverlay(ports: PlatformCaptionOverlayPorts): PlatformCaptionOverlay {
    const {doc, cfg, course, label, patch, hideTools, viewport: readViewport, readings, dead, onRetry} = ports;
    const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string) => {
        const node = doc.createElement(tag);
        if (cls) node.className = cls;
        return node;
    };
    const setText = (el: Element | null, v: string) => { if (el && el.textContent !== v) el.textContent = v; };
    const setAttr = (el: Element, k: string, v: string) => { if (el.getAttribute(k) !== v) el.setAttribute(k, v); };
    const setHid = (el: HTMLElement | null, h: boolean) => { if (el && el.hidden !== h) el.hidden = h; };
    let host: HTMLElement | null = null;
    let sourceLine: HTMLElement | null = null;
    let readingLine: HTMLElement | null = null;
    let translatedLine: HTMLElement | null = null;
    let toolsBar: HTMLElement | null = null;
    let retry: HTMLButtonElement | null = null;
    let mode: HTMLSelectElement | null = null;
    let layoutInputs: {width: number; height: number; maximumHeight: number; fontSize: number; fontFamily: string; lineSpacing: string} | null = null;
    let fittedInputs: readonly unknown[] | null = null;
    let readingSignature = '';
    let readingGeneration = 0;
    let appliedAppearanceHost: HTMLElement | null = null;
    let appliedAppearanceKey = '';
    let cachedAppearanceKey = '';
    let cachedAppearanceVars: Record<string, string> | null = null;
    let lastHostGeometryKey = '';

    const readAppearanceVars = () => {
        const s = cfg.videoSubtitleAppearance;
        const key = Object.values(s).join('|');
        if (!cachedAppearanceVars || cachedAppearanceKey !== key) {
            cachedAppearanceKey = key;
            cachedAppearanceVars = getVideoSubtitleAppearanceCssVars(s);
        }
        return {key, vars: cachedAppearanceVars};
    };

    const ensure = () => {
        const parent = getFullscreenElement(doc) || doc.body;
        if (!parent) return;
        if (host) {
            if (host.parentElement !== parent) { parent.appendChild(host); fittedInputs = null; }
            return;
        }
        host = mk('div', 'notranslate');
        host.id = 'fluent-read-platform-captions';
        host.setAttribute('translate', 'no');
        host.setAttribute('data-fluent-read-owned', 'true');
        if (course) host.dataset.course = course;
        host.style.cssText = 'all:initial!important;position:fixed!important;z-index:2147483646!important;pointer-events:none!important;box-sizing:border-box!important;';
        if (course) host.style.setProperty('text-align', 'center', 'important');
        const shadow = host.attachShadow({mode: 'open'});
        const style = mk('style');
        style.textContent = OVERLAY_CSS;
        const panel = mk('div', 'panel');
        setAttr(panel, 'role', 'region');
        setAttr(panel, 'aria-label', label('双语字幕'));
        sourceLine = mk('div', 'source fluent-read-video-subtitle-original');
        readingLine = mk('div', 'reading'); readingLine.hidden = true;
        translatedLine = mk('div', 'translation');
        const tools = mk('div', 'tools');
        toolsBar = tools;
        // 原生选择框与重试按钮保留自身键盘动作，不由长字幕的滚动快捷键接管。
        for (const event of ['keydown', 'keyup']) tools.addEventListener(event, key => key.stopPropagation());
        mode = mk('select'); setAttr(mode, 'aria-label', label('字幕显示模式'));
        for (const [value, text] of [['bilingual', '双语'], ['translation-only', '仅译文'], ['original-only', '仅原文'], ['off', '关闭']]) {
            const option = mk('option'); option.value = value; option.textContent = label(text); mode.appendChild(option);
        }
        mode.addEventListener('change', () => patch(mode!.value === 'off' ? {videoSubtitleVisible: false}
            : {videoSubtitleDisplayMode: mode!.value as Config['videoSubtitleDisplayMode']}));
        retry = mk('button'); retry.type = 'button'; retry.textContent = label('重试'); retry.hidden = true;
        retry.addEventListener('click', onRetry);
        const hidden = hideTools();
        mode.hidden = hidden; tools.hidden = hidden;
        tools.append(mode, retry); panel.append(sourceLine, readingLine, translatedLine, tools); shadow.append(style, panel); parent.appendChild(host);
    };

    const fit = () => {
        const panel = sourceLine?.parentElement;
        if (!panel || !sourceLine || !translatedLine || !retry || !mode || !layoutInputs) return;
        const {width, height, maximumHeight, fontSize, fontFamily, lineSpacing} = layoutInputs;
        const inputs = [width, height, maximumHeight, fontSize, fontFamily, lineSpacing, cfg.videoSubtitleAppearance.bilingualOrder, mode.value, mode.textContent,
            sourceLine.textContent, sourceLine.hidden, readingLine?.textContent, readingLine?.hidden,
            translatedLine.textContent, retry.hidden, retry.textContent];
        if (fittedInputs && inputs.every((value, index) => value === fittedInputs![index])) return;
        const readingVisible = Boolean(readingLine && !readingLine.hidden && readingLine.textContent);
        fitVideoSubtitleFontSize(fontSize, maximumHeight,
            size => setStyleIfChanged(panel.style, 'font-size', `${size}px`), () => panel.scrollHeight, readingVisible ? 16 : 8);
        if (readingVisible) {
            setSubtitlePanelScrollable(panel, panel.scrollHeight > maximumHeight + 1);
            setAttr(panel, 'role', 'region');
        } else if (panel.dataset.fluentReadSubtitleScrollable === 'true') {
            setSubtitlePanelScrollable(panel, false); setAttr(panel, 'role', 'region');
        }
        fittedInputs = inputs;
    };

    const applyReadingResult = (result: {text: string; language: string} | null) => {
        if (!result?.text) {
            readingLine!.textContent = '';
            readingLine!.hidden = true;
            return;
        }
        const primary = result.language.split('-')[0];
        readingLine!.textContent = result.text;
        readingLine!.lang = `${primary}-Latn`;
        setAttr(readingLine!, 'aria-label', translate(`video.readingAnnotation.${primary}`, cfg.uiLanguage));
        readingLine!.hidden = false;
    };

    const prefetchUpcomingReadings = (cues: readonly VideoSubtitleCue[], currentMs: number, language: string) => {
        if (!cues.length) {
            readings.retainPrefetches([]);
            return;
        }
        const upcoming: Array<{text: string; language: string}> = [];
        for (const item of cues) {
            if (item.startMs <= currentMs) continue;
            upcoming.push({text: normalizeVideoCaptionText(item.text).slice(0, 3000), language});
            if (upcoming.length >= 3) break;
        }
        readings.retainPrefetches(upcoming);
        for (const item of upcoming) {
            if (readings.peek(item.text, item.language) !== undefined) continue;
            void readings.request(item.text, item.language, true).catch(() => undefined);
        }
    };

    const syncReading = (source: string, language: string, cues: readonly VideoSubtitleCue[], currentMs: number) => {
        const visible = browserCapabilities.extensionDom && cfg.videoSubtitleAppearance.readingAnnotation === true && cfg.videoSubtitleDisplayMode !== 'translation-only';
        const next = visible ? JSON.stringify([source, language]) : '';
        if (next === readingSignature) return;
        readingSignature = next;
        const current = ++readingGeneration;
        if (!visible) {
            readings.cancelPending();
            applyReadingResult(null);
            return;
        }
        const cached = readings.peek(source, language);
        if (cached !== undefined) {
            applyReadingResult(cached);
            prefetchUpcomingReadings(cues, currentMs, language);
            return;
        }
        applyReadingResult(null);
        void readings.request(source, language).then(result => {
            if (dead() || current !== readingGeneration || !result?.text || !host || host.hidden) return;
            applyReadingResult(result);
            fit();
        }).catch(() => { /* 注音失败保留原文与译文；切句或重新开启时可再次尝试。 */ });
        prefetchUpcomingReadings(cues, currentMs, language);
    };

    const render = (input: PlatformCaptionOverlayRenderInput) => {
        ensure();
        if (!host || !sourceLine || !translatedLine || !mode) return;
        const ap = cfg.videoSubtitleAppearance, dm = cfg.videoSubtitleDisplayMode;
        const hidden = hideTools();
        setHid(mode, hidden);
        setHid(toolsBar, hidden);
        const {key: appearanceKey, vars: appearance} = readAppearanceVars();
        if (appliedAppearanceHost !== host || appliedAppearanceKey !== appearanceKey) {
            for (const [key, value] of Object.entries(appearance)) setStyleIfChanged(host.style, key, value);
            appliedAppearanceHost = host;
            appliedAppearanceKey = appearanceKey;
        }
        const vp = readViewport(), b = input.bounds;
        const areaWidth = b?.width || vp.width, height = b?.height || vp.height;
        const width = areaWidth * ap.maxWidth / 100;
        const left = (b ? b.left : vp.left) + (areaWidth - width) / 2;
        const top = b ? b.top : vp.top;
        const position = ap.position;
        const maximumHeight = Math.max(24, height * (position === 'center' ? .9 : .84));
        const panel = sourceLine.parentElement!;
        const hostGeometryKey = `${left}|${top}|${width}|${height}|${position}|${ap.bottomOffset}`;
        if (lastHostGeometryKey !== hostGeometryKey) {
            lastHostGeometryKey = hostGeometryKey;
            setStyleIfChanged(host.style, 'left', `${left}px`, 'important');
            setStyleIfChanged(host.style, 'width', `${width}px`, 'important');
            setStyleIfChanged(host.style, 'top', `${top + height * (position === 'top' ? .08 : position === 'center' ? .5 : 1 - Math.max(.08, ap.bottomOffset / 100))}px`, 'important');
            setStyleIfChanged(host.style, 'transform', position === 'top' ? 'none' : position === 'center' ? 'translateY(-50%)' : 'translateY(-100%)', 'important');
            setStyleIfChanged(panel.style, 'max-height', `${maximumHeight}px`);
        }
        setHid(host, false);
        if (mode.value !== dm) mode.value = dm;
        setHid(sourceLine, dm === 'translation-only');
        // 只移动现有译文节点；翻译、读音请求和工具焦点不随顺序切换重建。
        if (ap.bilingualOrder === 'translation-first') {
            if (translatedLine.nextElementSibling !== sourceLine) panel.insertBefore(translatedLine, sourceLine);
        } else if (readingLine && readingLine.nextElementSibling !== translatedLine) {
            panel.insertBefore(translatedLine, readingLine.nextElementSibling);
        }
        layoutInputs = {
            width,
            height,
            maximumHeight,
            fontSize: 20 * ap.fontScale / 100,
            fontFamily: appearance[`${SUB_VAR}font-family`],
            lineSpacing: appearance[`${SUB_VAR}line-spacing`],
        };
        setText(sourceLine, input.source);
        syncReading(input.source, input.language, input.cues, input.currentMs);
        if (readingLine && !readingLine.hidden) setAttr(readingLine, 'aria-label', translate(`video.readingAnnotation.${readingLine.lang.split('-')[0]}`, cfg.uiLanguage));
    };

    const clear = () => {
        layoutInputs = null;
        fittedInputs = null;
        readingGeneration += 1; readingSignature = ''; readings.cancelPending();
        if (sourceLine?.parentElement) {
            resetSubtitlePanelLayout(sourceLine.parentElement);
            sourceLine.parentElement.setAttribute('role', 'region');
        }
        setText(sourceLine, '');
        setText(translatedLine, '');
        if (readingLine) { readingLine.textContent = ''; readingLine.hidden = true; }
        setHid(retry, true);
        setHid(host, true);
    };

    return {
        ensure,
        render,
        clear,
        fit,
        invalidateLayout: () => { fittedInputs = null; lastHostGeometryKey = ''; },
        isRetryVisible: () => Boolean(retry && !retry.hidden),
        setRetryHidden: (hidden: boolean) => setHid(retry, hidden),
        setTranslatedText: (text: string) => setText(translatedLine, text),
        getTranslatedText: () => translatedLine?.textContent || '',
        destroy: () => {
            if (sourceLine?.parentElement) resetSubtitlePanelLayout(sourceLine.parentElement, true);
            host?.remove();
            host = null;
            sourceLine = null;
            readingLine = null;
            translatedLine = null;
            toolsBar = null;
            retry = null;
            mode = null;
        },
    };
}
