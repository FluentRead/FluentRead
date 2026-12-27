/**
 * @file src/features/video-subtitle/content/subtitleDropOverlay.ts
 * 文件职责：为任意 HTML5 视频提供通用字幕文件拖放覆盖层（ShadowDOM + DESIGN 语义令牌样式）与 .srt / .vtt / .ass 纯解析器。
 * 主要内容：解析 SRT、WebVTT 与 ASS/SSA 字幕为规范化 VideoSubtitleCue 数组；拖入文件时按当前视频包围盒展示隔离样式的拖放区，严格校验 event.isTrusted 拦截宿主页面伪造的合成 drop 事件，并在离开、放下或销毁时完整清理监听与宿主节点。
 * 模块边界：不直接访问全局配置存储或发起网络请求；通过注入回调把解析后的字幕轨交回视频运行时，样式仅消费 --fr-* 令牌且无裸 hex 色值。
 */
import shadowTokensCss from '@/src/ui/styles/shadow-tokens.css?inline';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

export type DroppedSubtitleFormat = 'srt' | 'vtt' | 'ass';

export interface DroppedSubtitlePayload {
    fileName: string;
    format: DroppedSubtitleFormat;
    cues: VideoSubtitleCue[];
}

export interface SubtitleDropOverlayPorts {
    getVideo: () => HTMLMediaElement | null;
    isEnabled?: () => boolean;
    onLoadSubtitles: (payload: DroppedSubtitlePayload) => void;
    onError?: (reason: string) => void;
    document?: Document;
    window?: Window;
    label?: string;
}

const SUPPORTED_EXTENSIONS = new Set(['srt', 'vtt', 'ass', 'ssa']);
const MAX_SUBTITLE_FILE_BYTES = 10 * 1024 * 1024;

const DEFAULT_DROP_PILL_LABEL = 'SRT · VTT · ASS';

const SVG_NS = 'http://www.w3.org/2000/svg';

function createDropIconSvg(doc: Document): SVGSVGElement {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'fr-subtitle-drop-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const arrow = doc.createElementNS(SVG_NS, 'path');
    arrow.setAttribute('d', 'M12 14V4m0 0-3.5 3.5M12 4l3.5 3.5');
    const tray = doc.createElementNS(SVG_NS, 'rect');
    tray.setAttribute('x', '3');
    tray.setAttribute('y', '13');
    tray.setAttribute('width', '18');
    tray.setAttribute('height', '7');
    tray.setAttribute('rx', '2');
    const line = doc.createElementNS(SVG_NS, 'path');
    line.setAttribute('d', 'M7 16.5h4m2 0h4');
    svg.append(arrow, tray, line);
    return svg;
}

const DROP_OVERLAY_STYLE = `:host{all: initial !important;display:block !important;position:fixed !important;inset:0 !important;width:0 !important;height:0 !important;margin:0 !important;padding:0 !important;border:0 !important;overflow:visible !important;pointer-events:none !important;z-index:2147483647 !important;color-scheme:light dark !important;font-family:var(--fr-font-sans,system-ui,sans-serif) !important}.fr-subtitle-drop-zone{position:fixed;box-sizing:border-box;display:flex;align-items:center;justify-content:center;padding:var(--fr-space-4,16px);border:2px dashed var(--fr-color-line,currentColor);border-radius:var(--fr-radius-lg,12px);background:var(--fr-color-surface,rgba(16,19,26,0.84));color:var(--fr-color-text,inherit);z-index:2147483647;opacity:0;pointer-events:none;transition:opacity 160ms var(--fr-ease-out,ease-out),border-color 160ms var(--fr-ease-out,ease-out)}.fr-subtitle-drop-zone[data-fr-drop-visible="true"],.fr-subtitle-drop-zone:hover{border-color:var(--fr-color-brand,currentColor)}.fr-subtitle-drop-zone[data-fr-drop-visible="true"]{opacity:1;pointer-events:auto}.fr-subtitle-drop-zone:focus-visible{outline:2px solid var(--fr-color-brand,currentColor);outline-offset:2px}.fr-subtitle-drop-card{display:inline-flex;flex-direction:column;align-items:center;gap:var(--fr-space-2,8px);padding:var(--fr-space-3,12px) var(--fr-space-4,16px);border:1px solid var(--fr-color-line,rgba(255,255,255,0.16));border-radius:var(--fr-radius-md,10px);background:var(--fr-color-surface-soft,rgba(24,28,38,0.92))}.fr-subtitle-drop-icon{display:block;width:24px;height:24px;color:var(--fr-color-brand,currentColor)}.fr-subtitle-drop-pill{font-size:var(--fr-text-xs,12px);font-weight:600;line-height:1.2;letter-spacing:0.04em;color:var(--fr-color-text,inherit)}@media (prefers-reduced-motion:reduce){.fr-subtitle-drop-zone{transition:none}}`;

function extractExtension(fileName: string): string {
    const dot = fileName.lastIndexOf('.');
    if (dot < 0) return '';
    return fileName.slice(dot + 1).trim().toLowerCase();
}

/** 判断文件名是否为受支持的字幕格式（.srt / .vtt / .ass / .ssa）。 */
export function isSupportedSubtitleFileName(fileName: string): boolean {
    return SUPPORTED_EXTENSIONS.has(extractExtension(fileName));
}

/** 根据文件名与正文特征推断字幕格式。 */
export function detectSubtitleFormat(fileName = '', content = ''): DroppedSubtitleFormat | null {
    const ext = extractExtension(fileName);
    if (ext === 'srt') return 'srt';
    if (ext === 'vtt') return 'vtt';
    if (ext === 'ass' || ext === 'ssa') return 'ass';
    const trimmed = content.replace(/^\uFEFF/, '').trimStart();
    if (/^WEBVTT\b/i.test(trimmed)) return 'vtt';
    if (/^\[Script Info\]/i.test(trimmed) || /^Dialogue:/im.test(trimmed)) return 'ass';
    if (/\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(trimmed)) return 'srt';
    return null;
}

function parseTimestampMs(raw: string): number | null {
    const cleaned = raw.trim().replace(',', '.');
    if (cleaned.startsWith('-')) return null;
    const parts = cleaned.split(':');
    if (parts.length !== 2 && parts.length !== 3) return null;
    const secondsPart = parts[parts.length - 1];
    const minutesPart = parts[parts.length - 2];
    const hoursPart = parts.length === 3 ? parts[0] : '0';
    const hours = Number(hoursPart);
    const minutes = Number(minutesPart);
    const seconds = Number(secondsPart);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
    if (hours < 0 || minutes < 0 || seconds < 0) return null;
    return Math.round(((hours * 60 + minutes) * 60 + seconds) * 1000);
}

function decodeBasicEntities(value: string): string {
    return value
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'");
}

function cleanCueText(raw: string): string {
    return decodeBasicEntities(
        raw
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]*>/g, '')
            .replace(/[\u200B\uFEFF]/g, ''),
    )
        .split('\n')
        .map(line => line.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
        .trim();
}

function parseSrtOrVtt(normalized: string, isVtt: boolean): VideoSubtitleCue[] {
    const blocks = normalized.split(/\n{2,}/);
    const cues: VideoSubtitleCue[] = [];
    for (const block of blocks) {
        const lines = block.split('\n').map(line => line.trimEnd());
        const first = lines[0].trim();
        if (isVtt && (/^WEBVTT\b/i.test(first) || /^(?:NOTE|STYLE|REGION)\b/i.test(first))) continue;

        const arrowIndex = lines.findIndex(line => line.includes('-->'));
        if (arrowIndex < 0) continue;

        const timingLine = lines[arrowIndex];
        const [rawStart, rawEndWithSettings] = timingLine.split('-->');
        const rawEnd = rawEndWithSettings.trim().split(/\s+/)[0];
        const startMs = parseTimestampMs(rawStart);
        const endMs = parseTimestampMs(rawEnd);
        if (startMs === null || endMs === null || endMs <= startMs) continue;

        const text = cleanCueText(lines.slice(arrowIndex + 1).join('\n'));
        if (!text) continue;
        cues.push({startMs, durationMs: endMs - startMs, text});
    }
    return cues;
}

function parseAssTimestampMs(raw: string): number | null {
    const match = /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(raw.trim());
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const fraction = match[4] ?? '0';
    const ms = fraction.length === 1
        ? Number(fraction) * 100
        : fraction.length === 2
            ? Number(fraction) * 10
            : Number(fraction);
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

function parseAss(normalized: string): VideoSubtitleCue[] {
    const lines = normalized.split('\n');
    const cues: VideoSubtitleCue[] = [];
    let inEvents = false;
    let startIdx = 1;
    let endIdx = 2;
    let textIdx = 9;
    let fieldCount = 10;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(';')) continue;
        if (line.startsWith('[') && line.endsWith(']')) {
            inEvents = line.toLowerCase() === '[events]';
            continue;
        }
        if (inEvents && /^Format\s*:/i.test(line)) {
            const fields = line.replace(/^Format\s*:/i, '').split(',').map(item => item.trim().toLowerCase());
            const foundStart = fields.indexOf('start');
            const foundEnd = fields.indexOf('end');
            const foundText = fields.indexOf('text');
            if (foundStart >= 0 && foundEnd >= 0 && foundText >= 0) {
                startIdx = foundStart;
                endIdx = foundEnd;
                textIdx = foundText;
                fieldCount = fields.length;
            }
            continue;
        }
        if (!/^Dialogue\s*:/i.test(line)) continue;
        const payload = line.replace(/^Dialogue\s*:/i, '').trimStart();
        const parts = new Array<string>(fieldCount);
        let cursor = 0;
        let valid = true;
        for (let field = 0; field < textIdx; field += 1) {
            const comma = payload.indexOf(',', cursor);
            if (comma < 0) {
                valid = false;
                break;
            }
            parts[field] = payload.slice(cursor, comma).trim();
            cursor = comma + 1;
        }
        if (!valid) continue;
        let endCursor = payload.length;
        for (let field = fieldCount - 1; field > textIdx; field -= 1) {
            if (endCursor <= cursor) {
                valid = false;
                break;
            }
            const comma = payload.lastIndexOf(',', endCursor - 1);
            if (comma < cursor) {
                valid = false;
                break;
            }
            parts[field] = payload.slice(comma + 1, endCursor).trim();
            endCursor = comma;
        }
        if (!valid) continue;
        parts[textIdx] = payload.slice(cursor, endCursor);

        const startMs = parseAssTimestampMs(parts[startIdx]);
        const endMs = parseAssTimestampMs(parts[endIdx]);
        if (startMs === null || endMs === null || endMs <= startMs) continue;

        const cleaned = parts[textIdx]
            .replace(/\{[^}]*\}/g, '')
            .replace(/\\N|\\n/g, '\n')
            .replace(/\\h/g, ' ');
        const text = cleanCueText(cleaned);
        if (!text) continue;
        cues.push({startMs, durationMs: endMs - startMs, text});
    }
    return cues;
}

/** 将 .srt / .vtt / .ass 字幕文本解析为按开始时间排序的 VideoSubtitleCue 列表。 */
export function parseDroppedSubtitleText(text: string, fileName = ''): VideoSubtitleCue[] {
    const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    if (!normalized) return [];
    const format = detectSubtitleFormat(fileName, normalized);
    if (!format) return [];
    const parsed = format === 'ass'
        ? parseAss(normalized)
        : parseSrtOrVtt(normalized, format === 'vtt');
    return parsed.sort((a, b) => a.startMs - b.startMs);
}

function hasDraggedFiles(event: DragEvent): boolean {
    const transfer = event.dataTransfer;
    if (!transfer) return false;
    if (transfer.files && transfer.files.length > 0) return true;
    return Array.from(transfer.types || []).includes('Files');
}

const sharedDropStylesheets = new WeakMap<Document, {tokens: CSSStyleSheet; overlay: CSSStyleSheet}>();

function adoptSharedDropStylesheets(shadow: ShadowRoot, ownerDocument: Document): boolean {
    let sheets = sharedDropStylesheets.get(ownerDocument);
    if (!sheets) {
        const Ctor = (ownerDocument.defaultView as (Window & {CSSStyleSheet?: typeof CSSStyleSheet}) | null)?.CSSStyleSheet;
        if (typeof Ctor !== 'function') return false;
        try {
            const tokens = new Ctor();
            if (typeof tokens.replaceSync !== 'function') return false;
            const overlay = new Ctor();
            tokens.replaceSync(shadowTokensCss);
            overlay.replaceSync(DROP_OVERLAY_STYLE);
            sheets = {tokens, overlay};
            sharedDropStylesheets.set(ownerDocument, sheets);
        } catch {
            return false;
        }
    }
    try {
        const adopted = shadow.adoptedStyleSheets;
        if (!Array.isArray(adopted)) return false;
        shadow.adoptedStyleSheets = [...adopted, sheets.tokens, sheets.overlay];
        return true;
    } catch {
        return false;
    }
}

/** 通用视频字幕拖放覆盖层：仅在受信任文件拖放时解析字幕并回调运行时。 */
export class SubtitleDropOverlay {
    private readonly doc: Document;
    private readonly win: Window;
    private readonly isEnabled: () => boolean;
    private readonly label: string;
    private host: HTMLDivElement | null = null;
    private zone: HTMLDivElement | null = null;
    private dragDepth = 0;
    private visible = false;
    private disposed = false;

    constructor(private readonly ports: SubtitleDropOverlayPorts) {
        this.doc = ports.document ?? document;
        this.win = ports.window ?? window;
        this.isEnabled = ports.isEnabled ?? (() => true);
        this.label = ports.label ?? DEFAULT_DROP_PILL_LABEL;

        this.doc.addEventListener('dragenter', this.handleDragEnter, true);
        this.doc.addEventListener('dragover', this.handleDragOver, true);
        this.doc.addEventListener('dragleave', this.handleDragLeave, true);
        this.doc.addEventListener('drop', this.handleDrop, true);
        this.doc.addEventListener('dragend', this.handleDragEnd, true);
        this.win.addEventListener('resize', this.syncPosition);
        this.win.addEventListener('scroll', this.syncPosition, true);
    }

    isVisible(): boolean {
        return this.visible;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.doc.removeEventListener('dragenter', this.handleDragEnter, true);
        this.doc.removeEventListener('dragover', this.handleDragOver, true);
        this.doc.removeEventListener('dragleave', this.handleDragLeave, true);
        this.doc.removeEventListener('drop', this.handleDrop, true);
        this.doc.removeEventListener('dragend', this.handleDragEnd, true);
        this.win.removeEventListener('resize', this.syncPosition);
        this.win.removeEventListener('scroll', this.syncPosition, true);
        this.hide();
        this.host?.remove();
        this.host = null;
        this.zone = null;
    }

    private ensureElements(): HTMLDivElement {
        if (this.zone && this.host?.isConnected) return this.zone;
        const host = this.doc.createElement('div');
        host.className = 'fr-subtitle-drop-host';
        host.setAttribute('data-fluent-read-ui', 'true');
        host.setAttribute('data-theme', 'auto');
        host.setAttribute('translate', 'no');

        const zone = this.doc.createElement('div');
        zone.className = 'fr-subtitle-drop-zone';
        zone.setAttribute('role', 'region');
        zone.setAttribute('aria-label', this.label);
        zone.setAttribute('data-fr-drop-visible', 'false');

        const card = this.doc.createElement('div');
        card.className = 'fr-subtitle-drop-card';
        card.appendChild(createDropIconSvg(this.doc));

        const pill = this.doc.createElement('span');
        pill.className = 'fr-subtitle-drop-pill';
        pill.textContent = this.label;
        card.appendChild(pill);
        zone.appendChild(card);

        if (typeof host.attachShadow === 'function') {
            const shadow = host.attachShadow({mode: 'open'});
            if (adoptSharedDropStylesheets(shadow, this.doc)) {
                shadow.append(zone);
            } else {
                const style = this.doc.createElement('style');
                style.textContent = `${shadowTokensCss}\n${DROP_OVERLAY_STYLE}`;
                shadow.append(style, zone);
            }
        } else {
            const style = this.doc.createElement('style');
            style.textContent = `${shadowTokensCss}\n${DROP_OVERLAY_STYLE}`;
            host.append(style, zone);
        }
        this.doc.documentElement.appendChild(host);

        this.host = host;
        this.zone = zone;
        return zone;
    }

    private getTargetVideo(): HTMLMediaElement | null {
        if (!this.isEnabled()) return null;
        const video = this.ports.getVideo();
        if (!video || !video.isConnected) return null;
        const rect = video.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        return video;
    }

    private syncPosition = (): void => {
        if (!this.visible) return;
        const video = this.getTargetVideo();
        if (!video) {
            this.hide();
            return;
        }
        const rect = video.getBoundingClientRect();
        const zone = this.zone!;
        zone.style.top = `${Math.round(rect.top)}px`;
        zone.style.left = `${Math.round(rect.left)}px`;
        zone.style.width = `${Math.round(rect.width)}px`;
        zone.style.height = `${Math.round(rect.height)}px`;
    };

    private show(): void {
        const zone = this.ensureElements();
        this.visible = true;
        zone.setAttribute('data-fr-drop-visible', 'true');
        this.syncPosition();
    }

    private hide(): void {
        this.visible = false;
        this.dragDepth = 0;
        this.zone?.setAttribute('data-fr-drop-visible', 'false');
    }

    private handleDragEnter = (event: DragEvent): void => {
        if (!hasDraggedFiles(event)) return;
        if (!this.getTargetVideo()) return;
        event.preventDefault();
        this.dragDepth += 1;
        this.show();
    };

    private handleDragOver = (event: DragEvent): void => {
        if (!this.visible) return;
        event.preventDefault();
        try {
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        } catch { /* 只读 dataTransfer 忽略设置。 */ }
        this.syncPosition();
    };

    private handleDragLeave = (): void => {
        if (!this.visible) return;
        this.dragDepth = Math.max(0, this.dragDepth - 1);
        if (this.dragDepth === 0) this.hide();
    };

    private handleDragEnd = (): void => {
        if (this.visible) this.hide();
    };

    private handleDrop = (event: DragEvent): void => {
        // 安全守卫：拒绝页面脚本派发的合成 drop 事件，防止宿主页面静默注入字幕。
        if (!event.isTrusted) return;
        if (!this.visible) return;
        event.preventDefault();
        this.hide();

        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) {
            this.ports.onError?.('no-subtitle-file');
            return;
        }

        const matchedFile = Array.from(files).find(file => isSupportedSubtitleFileName(file.name));
        if (!matchedFile) {
            this.ports.onError?.('unsupported-subtitle-file');
            return;
        }

        void this.readAndLoadFile(matchedFile);
    };

    private async readAndLoadFile(file: File): Promise<void> {
        if (typeof file.size === 'number' && file.size > MAX_SUBTITLE_FILE_BYTES) {
            this.ports.onError?.('subtitle-file-too-large');
            return;
        }
        try {
            const text = await file.text();
            if (this.disposed) return;
            const format = detectSubtitleFormat(file.name, text)!;
            const cues = parseDroppedSubtitleText(text, file.name);
            if (cues.length === 0) {
                this.ports.onError?.('empty-subtitle-file');
                return;
            }
            this.ports.onLoadSubtitles({fileName: file.name, format, cues});
        } catch {
            if (!this.disposed) this.ports.onError?.('subtitle-read-failed');
        }
    }
}
