/**
 * @file src/features/full-page-translation/content/browserBuiltinTranslate.ts
 * 文件职责：封装极简整页翻译在页面用户手势上下文中探测并准备 Chrome 138+／Edge 148+ 浏览器内置 Translator API 语言包的能力。
 * 主要内容：导出 BrowserBuiltinPrepareResult、normalizeBrowserTranslationTag、detectPageSourceLanguageForBuiltin 与 prepareBrowserBuiltinTranslation；优先读取文档 lang 属性并按需调用已就绪的 LanguageDetector 识别源语言，在页面暴露 Translator API（兼容 WebIDL 函数构造器与对象）时检查可用性、按需触发语言包下载并上报进度后释放临时实例，缺失时返回 unsupported-browser（或仅在显式开启离屏透传时放行）。
 * 模块边界：本模块属于内容页浏览器内置翻译准备适配层，不直接修改页面 DOM、不持久化配置存储，也不启动全文翻译会话；会话与顶部翻译条状态流转归 wholePageTranslateState.ts。
 */
import {normalizeChineseLanguageCode} from '@/src/core/language/chinese';
import {MIN_CHROME_LANGUAGE_CONFIDENCE} from '@/src/core/language/detect';

export type BrowserBuiltinPrepareResult =
    | {readonly status: 'ready'}
    | {readonly status: 'unsupported-browser'}
    | {readonly status: 'unsupported-language'}
    | {readonly status: 'preparation-failed'};

export interface BrowserLanguageDetectorApi {
    readonly availability?: () => Promise<unknown>;
    readonly create?: () => Promise<{
        detect(text: string): Promise<unknown>;
        destroy?: () => void;
    }>;
}

interface BrowserDownloadProgressEvent {
    readonly loaded?: unknown;
    readonly total?: unknown;
}

interface BrowserTranslatorMonitor {
    readonly addEventListener?: (
        type: 'downloadprogress',
        listener: (event: BrowserDownloadProgressEvent) => void,
    ) => void;
}

interface BrowserTranslatorApi {
    readonly availability: (options: {sourceLanguage: string; targetLanguage: string}) => Promise<unknown>;
    readonly create: (options: {
        sourceLanguage: string;
        targetLanguage: string;
        monitor?: (monitor: BrowserTranslatorMonitor) => void;
    }) => Promise<{destroy?: () => void} | undefined>;
}

export interface BrowserBuiltinPrepareDeps {
    readonly globalObj?: typeof globalThis;
    readonly doc?: Document;
    readonly supportsOffscreenBrowserTranslation?: boolean;
}

const LANGUAGE_SAMPLE_MAX_CHARS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 浏览器 WebIDL 接口（如 globalThis.Translator / LanguageDetector）在运行时通常是 function 构造器，单元测试常注入普通对象。 */
function isApiNamespace(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function baseLanguageCode(tag: string): string {
    return tag.trim().toLowerCase().split('-')[0] || '';
}

function readTranslatorApi(globalObj: unknown): BrowserTranslatorApi | undefined {
    if (!isRecord(globalObj)) return undefined;
    const translator = globalObj.Translator;
    if (!isApiNamespace(translator)) return undefined;
    if (typeof translator.availability !== 'function' || typeof translator.create !== 'function') {
        return undefined;
    }
    return translator as unknown as BrowserTranslatorApi;
}

function readLanguageDetectorApi(globalObj: object): BrowserLanguageDetectorApi | undefined {
    const detector = (globalObj as Record<string, unknown>).LanguageDetector;
    if (!isApiNamespace(detector)) return undefined;
    return detector as unknown as BrowserLanguageDetectorApi;
}

function safelyDestroy(resource: {destroy?: () => void} | undefined): void {
    try {
        resource?.destroy?.();
    } catch {
        // 清理临时浏览器模型实例失败不影响已完成的准备结果。
    }
}

/** 规范化浏览器内置翻译接口使用的 BCP-47 语言标签（如 zh-Hans -> zh-CN、zh-Hant -> zh-TW）。 */
export function normalizeBrowserTranslationTag(lang: string): string {
    if (typeof lang !== 'string') return '';
    const trimmed = lang.trim().replace(/_/gu, '-');
    if (!trimmed) return '';
    if (trimmed.toLowerCase() === 'auto') return 'auto';
    const normalizedChinese = normalizeChineseLanguageCode(trimmed);
    if (normalizedChinese === 'zh-Hans') return 'zh-CN';
    if (normalizedChinese === 'zh-Hant') return 'zh-TW';
    const [primary, ...rest] = normalizedChinese.split('-').filter(Boolean);
    if (!primary) return '';
    return [primary.toLowerCase(), ...rest].join('-');
}

function extractConfidentDetectedTag(value: unknown): string {
    if (!Array.isArray(value) || value.length === 0) return '';
    const first = value[0];
    if (!isRecord(first) || typeof first.detectedLanguage !== 'string') return '';
    const detected = normalizeBrowserTranslationTag(first.detectedLanguage);
    if (!detected || detected === 'auto' || detected.toLowerCase() === 'und') return '';
    const confidence = first.confidence;
    if (confidence !== undefined && (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < MIN_CHROME_LANGUAGE_CONFIDENCE)) {
        return '';
    }
    return detected;
}

const LANGUAGE_SAMPLE_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template']);

function collectBuiltinLanguageSample(doc: Document, body: HTMLElement, maxChars: number): string {
    if (typeof doc.createTreeWalker !== 'function') {
        return body.textContent!.trim().slice(0, maxChars);
    }
    const walker = doc.createTreeWalker(body, 4 /* NodeFilter.SHOW_TEXT */);
    const parts: string[] = [];
    let remaining = maxChars;
    let node: Node | null;
    while (remaining > 0 && (node = walker.nextNode())) {
        const text = node.nodeValue!.trim();
        if (!text) continue;
        const parent = node.parentElement;
        if (parent && (LANGUAGE_SAMPLE_SKIP_TAGS.has(parent.localName) || parent.closest('[hidden]'))) continue;
        const chunk = text.slice(0, remaining);
        parts.push(chunk);
        remaining -= chunk.length + 1;
    }
    return parts.join(' ').trim().slice(0, maxChars);
}

/**
 * 为浏览器内置 Translator API 推断页面源语言标签。
 * 优先读取 documentElement.lang，其次尝试已就绪的 LanguageDetector 检测正文样本，
 * 均不可确定时按目标语言回退为 zh-CN 或 en。
 */
export async function detectPageSourceLanguageForBuiltin(
    targetTag: string,
    doc?: Document,
    detectorApi?: BrowserLanguageDetectorApi,
): Promise<string> {
    const normalizedTarget = normalizeBrowserTranslationTag(targetTag);
    const targetBase = baseLanguageCode(normalizedTarget);
    const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);

    const htmlLang = normalizeBrowserTranslationTag(targetDoc?.documentElement?.lang ?? '');
    if (htmlLang && htmlLang !== 'auto' && htmlLang.toLowerCase() !== 'und' && baseLanguageCode(htmlLang) !== targetBase) {
        return htmlLang;
    }

    const body = targetDoc?.body;
    const hasBodyContent = Boolean(body && (body.firstChild || (typeof targetDoc?.createTreeWalker !== 'function' && body.textContent)));
    const detector = detectorApi ?? readLanguageDetectorApi(globalThis);
    if (hasBodyContent && detector && typeof detector.availability === 'function' && typeof detector.create === 'function') {
        let instance: {detect(text: string): Promise<unknown>; destroy?: () => void} | undefined;
        try {
            const availability = await detector.availability();
            if (availability === 'available') {
                const sample = collectBuiltinLanguageSample(targetDoc!, body!, LANGUAGE_SAMPLE_MAX_CHARS);
                if (sample) {
                    instance = await detector.create();
                    const detected = extractConfidentDetectedTag(await instance?.detect(sample));
                    if (detected && baseLanguageCode(detected) !== targetBase) {
                        return detected;
                    }
                }
            }
        } catch {
            // 语言检测异常时静默回退默认源语言，不阻断翻译准备。
        } finally {
            safelyDestroy(instance);
        }
    }

    return targetBase === 'en' ? 'zh-CN' : 'en';
}

/**
 * 在内容页用户手势中检查浏览器内置 Translator API 可用性并按需触发语言包下载。
 * 仅下载和校验模型就绪状态并立即释放临时实例，后续正文翻译仍经统一 chromeTranslator 通道执行。
 */
export async function prepareBrowserBuiltinTranslation(
    targetLanguage: string,
    onProgress?: (percent: number) => void,
    deps?: BrowserBuiltinPrepareDeps,
): Promise<BrowserBuiltinPrepareResult> {
    const globalObj = deps?.globalObj ?? globalThis;
    const translatorApi = readTranslatorApi(globalObj);
    const supportsOffscreen = deps?.supportsOffscreenBrowserTranslation === true;

    if (!translatorApi && !supportsOffscreen) {
        return {status: 'unsupported-browser'};
    }

    const targetTag = normalizeBrowserTranslationTag(targetLanguage);
    if (!targetTag || targetTag === 'auto') {
        return {status: 'unsupported-language'};
    }

    if (!translatorApi) {
        return {status: 'ready'};
    }

    try {
        const detectorApi = readLanguageDetectorApi(globalObj);
        const sourceLanguage = await detectPageSourceLanguageForBuiltin(targetTag, deps?.doc, detectorApi);
        const availability = await translatorApi!.availability({
            sourceLanguage,
            targetLanguage: targetTag,
        });

        if (availability === 'available') {
            return {status: 'ready'};
        }
        if (availability === 'unavailable') {
            return {status: 'unsupported-language'};
        }
        if (availability === 'downloadable' || availability === 'downloading') {
            onProgress?.(0);
            const instance = await translatorApi!.create({
                sourceLanguage,
                targetLanguage: targetTag,
                monitor(monitor) {
                    monitor?.addEventListener?.('downloadprogress', (event) => {
                        const loaded = Number(event?.loaded ?? 0);
                        const total = Number(event?.total ?? 1);
                        const ratio = total > 0
                            ? (loaded > 1 && total === 1 ? loaded / 100 : loaded / total)
                            : loaded;
                        const percent = Number.isFinite(ratio)
                            ? Math.max(0, Math.min(100, Math.round(ratio * 100)))
                            : 0;
                        onProgress?.(percent);
                    });
                },
            });
            safelyDestroy(instance);
            onProgress?.(100);
            return {status: 'ready'};
        }
        return {status: 'preparation-failed'};
    } catch {
        return {status: 'preparation-failed'};
    }
}
