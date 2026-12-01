/**
 * @file src/platform/browser/capabilities.ts
 *
 * 文件职责：集中计算编译目标与运行时浏览器能力，为 Chrome、Edge、Firefox 和 userscript 的功能装配提供确定契约。
 * 主要内容：由构建目标和宿主 UA 决定浏览器能力；可信扩展页面还探测原生 Translator，网页和后台 Worker 由离屏文档确认 API 可用性。
 * 模块边界：本文件属于 platform 基础设施边界，只封装浏览器、网络、存储上下文或 Shadow DOM 机制；不决定翻译业务策略，不直接实现 feature，业务层通过类型化端口消费这里的能力。
 */

export interface BrowserBuildTarget {
    readonly browser: string;
    readonly manifestVersion: 2 | 3;
}

export interface BrowserCapabilities extends BrowserBuildTarget {
    /** 原生 Chrome/Edge Offscreen API，仅用于权限与浏览器容器选择。 */
    readonly offscreenDocument: boolean;
    /** 可承载共享 DOM 运行时：Chromium MV3 Offscreen 或 Firefox MV2 后台 iframe。 */
    readonly extensionDom: boolean;
    /** 扩展可使用浏览器原生翻译的候选能力，扩展文档会进一步检查 API 是否存在。 */
    readonly browserTranslation: boolean;
    readonly imageOcr: boolean;
    readonly imageTranslation: boolean;
    readonly areaTranslation: boolean;
    readonly selectionTtsExtensionPlayback: boolean;
    /** Edge TTS 始终能够返回合成音频字节，供内容页面播放。 */
    readonly selectionTtsPageFallback: true;
}

export type BrowserFeatureCapability =
    | 'areaTranslation'
    | 'browserTranslation'
    | 'imageOcr'
    | 'imageTranslation'
    | 'offscreenDocument'
    | 'extensionDom'
    | 'selectionTtsExtensionPlayback'
    | 'selectionTtsPageFallback';

function normalizeBrowser(browser: string): string {
    return browser.trim().toLowerCase() || 'unknown';
}

/**
 * 浏览器能力的唯一纯契约。WXT manifest 与扩展各 runtime 都从同一个构建目标解析，
 * 测试可直接注入 browser/MV，不需要伪造真实浏览器全局。
 */
export function resolveBrowserCapabilities(target: BrowserBuildTarget): BrowserCapabilities {
    const browser = normalizeBrowser(target.browser);
    const chromiumMv3 = target.manifestVersion === 3 && (browser === 'chrome' || browser === 'edge');

    // Safari 的 MV2 后台是页面而不是 service worker，同样拥有 DOM，可复用后台 iframe 容器。
    const backgroundPageDom = (browser === 'firefox' || browser === 'safari') && target.manifestVersion === 2;
    const extensionDom = chromiumMv3 || backgroundPageDom;

    return Object.freeze({
        browser,
        manifestVersion: target.manifestVersion,
        offscreenDocument: chromiumMv3,
        extensionDom,
        // Offscreen 只是传输前提；offscreen runtime 仍会动态检查 Translator API 就绪状态。
        browserTranslation: chromiumMv3,
        imageOcr: extensionDom,
        imageTranslation: extensionDom,
        areaTranslation: extensionDom,
        selectionTtsExtensionPlayback: extensionDom,
        selectionTtsPageFallback: true as const,
    });
}

/** Edge 可加载 Chrome 产物；只有宿主扩展文档能可靠检查原生翻译 API，Firefox Android 需收窄缺失的桌面截图能力。 */
export function applyRuntimeBrowserConstraints(
    capabilities: BrowserCapabilities,
    userAgent: string,
    translationApiAvailable?: boolean,
    captureApiAvailable?: boolean,
): BrowserCapabilities {
    // Thunderbird 复用 Firefox MV2 产物，但不具备浏览器标签页的共享 DOM 容器。
    // 邮件正文的基础全文/划词翻译仍可用；OCR、圈选和本地语音需另行适配。
    if (capabilities.browser === 'firefox' && /\bThunderbird\//i.test(userAgent)) {
        return resolveBrowserCapabilities({browser: 'thunderbird', manifestVersion: capabilities.manifestVersion});
    }
    const browser = capabilities.browser === 'chrome' && /\bEdg(?:A|iOS)?\//i.test(userAgent)
        ? 'edge'
        : capabilities.browser;
    const browserTranslation = capabilities.browserTranslation
        && !/\b(?:Android\b|Edg(?:A|iOS)\/)/i.test(userAgent)
        && translationApiAvailable !== false;
    // Firefox Android 保留全文、划词、悬浮球、Popup 与设置，但桌面截屏 API 不可用时显式关闭圈选翻译。
    const firefoxAndroid = browser === 'firefox' && /\bAndroid\b/i.test(userAgent);
    const areaTranslation = firefoxAndroid
        ? capabilities.areaTranslation && captureApiAvailable === true
        : capabilities.areaTranslation;
    if (browser === capabilities.browser
        && browserTranslation === capabilities.browserTranslation
        && areaTranslation === capabilities.areaTranslation) return capabilities;
    return Object.freeze({...capabilities, browser, browserTranslation, areaTranslation});
}

interface BrowserTranslationApiHost {
    readonly Translator?: {readonly create?: unknown};
    readonly translation?: {readonly createTranslator?: unknown};
}

interface CaptureVisibleTabApiHost {
    readonly browser?: {readonly tabs?: {readonly captureVisibleTab?: unknown}};
}

export function hasBrowserTranslationApi(host: BrowserTranslationApiHost): boolean {
    return typeof host.Translator?.create === 'function'
        || typeof host.translation?.createTranslator === 'function';
}

export function hasCaptureVisibleTabApi(host: CaptureVisibleTabApiHost): boolean {
    return typeof host.browser?.tabs?.captureVisibleTab === 'function';
}

export function readRuntimeUserAgent(host: {navigator?: {userAgent?: unknown}}): string {
    return typeof host.navigator?.userAgent === 'string' ? host.navigator.userAgent : '';
}

function defaultManifestVersion(browser: string): 2 | 3 {
    return browser === 'chrome' || browser === 'edge' ? 3 : 2;
}

/** 读取 WXT 的编译期常量，无需由 Node/Vitest 提供。 */
export function browserBuildTargetFromEnv(env?: Partial<ImportMetaEnv>): BrowserBuildTarget {
    const browser = normalizeBrowser(typeof env?.BROWSER === 'string' ? env.BROWSER : 'unknown');
    const manifestVersion = env?.MANIFEST_VERSION === 2 || env?.MANIFEST_VERSION === 3
        ? env.MANIFEST_VERSION
        : defaultManifestVersion(browser);
    return {browser, manifestVersion};
}

/**
 * 构建标记同时服务于产物审计。这里必须直接读取静态属性；把整个 import.meta 传给函数会绕过
 * Vite/WXT 的编译期替换，导致 Chrome 生产包被误判为 unknown/MV2。
 */
export const browserCapabilityBuildMarker = `__FLUENTREAD_BROWSER_CAPABILITY_BUILD__:${import.meta.env.BROWSER}:mv${import.meta.env.MANIFEST_VERSION}__`;
const compiledBrowserBuildTarget = browserBuildTargetFromEnv({
    BROWSER: import.meta.env.BROWSER,
    MANIFEST_VERSION: import.meta.env.MANIFEST_VERSION,
});
const runtimeBrowserCapabilities = applyRuntimeBrowserConstraints(
    resolveBrowserCapabilities(compiledBrowserBuildTarget),
    readRuntimeUserAgent(globalThis),
    // Translator 不在 Worker 中开放，网站权限策略也可能影响内容脚本看到的 API。
    globalThis.location?.protocol === 'chrome-extension:' && typeof globalThis.document !== 'undefined'
        ? hasBrowserTranslationApi(globalThis as BrowserTranslationApiHost)
        : undefined,
    // 内容脚本不暴露 browser.tabs；仅在 Firefox 扩展页上下文检查 captureVisibleTab，其余上下文保持一致的 Android 收窄结果。
    globalThis.location?.protocol === 'moz-extension:'
        ? hasCaptureVisibleTabApi(globalThis as CaptureVisibleTabApiHost)
        : undefined,
);

/** 生产环境单例；组合根允许覆盖它，以便能力测试获得确定结果。 */
export const browserCapabilities = Object.freeze({
    ...runtimeBrowserCapabilities,
    buildTargetMarker: browserCapabilityBuildMarker,
});
