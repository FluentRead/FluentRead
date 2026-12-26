/**
 * @file src/platform/i18n/uiLanguageBundles.ts
 *
 * 文件职责：在扩展运行时按当前界面语言加载构建期生成的非中文资源包，并注册到 core i18n。
 * 主要内容：createUiLanguageBundleLoader 对同一语言的并发请求去重，同时支持完整本地 JSON、离线无损 compact-v1 紧凑包（en-US 与 zh-TW）以及 delta-v1 增量包（其余五语通过国内外多镜像校验并缓存固定基线后无损合并，离线短路并在新基线落盘后清理同语种旧哈希缓存），失败时回退中文且允许下次重试；
 * ensureUiLanguageBundle 保持完整等待语义，prepareUiLanguageBundleForBoot 在冷缓存 delta-v1 缺失时立即后台预取而不阻塞首屏挂载；renderWithUiLanguageBundle 让非响应式 UI 在资源到达后补一次渲染。
 * 模块边界：这里只负责资源读取和注册，不决定当前语言、不订阅配置，也不修改 DOM；
 * userscript 构建用静态注册全部语言的实现替换本模块，扩展 bundle 不得回退到静态 import 全部语言。
 */

import {
    getUiLanguageBundlePath,
    hasUiLanguageBundle,
    normalizeUiLanguage,
    registerUiLanguageBundle,
    type RegisteredUiLanguage,
    type UiLanguageBundle,
} from '@/src/core/i18n';
import {
    expandCompactUiLanguageBundleLazy,
    EXTENSION_I18N_BASE_CACHE,
    EXTENSION_I18N_BASE_REVISION,
    getRemoteLanguageBaseUrls,
    isCompactUiLanguageBundle,
    isDeltaUiLanguageBundle,
    isRemoteDeltaUiLanguage,
    mergeDeltaUiLanguageBundle,
    REMOTE_LANGUAGE_BASE_ASSETS,
    type DeltaUiLanguageBundle,
    type RemoteDeltaUiLanguage,
} from '@/src/core/i18n/remoteLanguagePacks';
import {detectPreferredMirrorLocale} from '@/src/core/assets/mirrors';
import {
    fetchVerifiedAsset,
    readVerifiedCachedAsset,
    type VerifiedAssetSpec,
} from '@/src/platform/assets/verifiedAssetCache';

export const UI_LANGUAGE_BASE_MESSAGE_TYPE = 'loadUiLanguageBase' as const;

export interface UiLanguageBaseRequest {
    readonly type: typeof UI_LANGUAGE_BASE_MESSAGE_TYPE;
    readonly language: RemoteDeltaUiLanguage;
}

export type UiLanguageBaseResponse =
    | {readonly success: true; readonly bundle: UiLanguageBundle}
    | {readonly success: false; readonly error?: string};

const EXTENSION_ORIGIN_PROTOCOLS = new Set(['chrome-extension:', 'moz-extension:', 'safari-web-extension:']);
const UTF8_DECODER = new TextDecoder();
const pinnedBaseMemoryCache = new Map<RemoteDeltaUiLanguage, UiLanguageBundle>();
const pinnedBasePending = new Map<RemoteDeltaUiLanguage, Promise<UiLanguageBundle>>();

export function isExtensionOriginContext(protocol = globalThis.location?.protocol): boolean {
    return typeof protocol === 'string' && EXTENSION_ORIGIN_PROTOCOLS.has(protocol);
}

/** 仅供测试清理后台内存中的远程语言基线缓存。 */
export function clearPinnedRemoteUiLanguageBaseCache(): void {
    pinnedBaseMemoryCache.clear();
    pinnedBasePending.clear();
}

interface BundleResponse {
    readonly ok: boolean;
    readonly status: number;
    json(): Promise<unknown>;
}

export interface UiLanguageBundleLoaderDependencies {
    readonly resolveUrl: (path: string) => string;
    readonly fetch: (url: string) => Promise<BundleResponse>;
    readonly warn: (message: string, error: unknown) => void;
    readonly loadRemoteBase?: (delta: DeltaUiLanguageBundle) => Promise<UiLanguageBundle>;
    readonly resolveBundlePath?: (language: RegisteredUiLanguage) => string;
}

export function getPopupUiLanguageBundlePath(language: RegisteredUiLanguage): string {
    return `i18n/popup/${language}.json`;
}

export type EnsureUiLanguageBundle = (language: unknown) => Promise<boolean>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
    if (!isPlainRecord(value)) return false;
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
        if (typeof value[keys[i]] !== 'string') return false;
    }
    return true;
}

function isLegacyPatternList(value: unknown): boolean {
    if (!Array.isArray(value)) return false;
    for (let i = 0; i < value.length; i += 1) {
        const entry = value[i];
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') return false;
        const groups = entry[2];
        if (groups !== undefined) {
            if (!Array.isArray(groups)) return false;
            for (let j = 0; j < groups.length; j += 1) {
                if (!Number.isSafeInteger(groups[j])) return false;
            }
        }
    }
    return true;
}

export function isUiLanguageBundle(value: unknown): value is UiLanguageBundle {
    return isPlainRecord(value) && value.format === undefined && isStringRecord(value.messages) && isStringRecord(value.legacyText)
        && isPlainRecord(value.legacyPatterns)
        && isLegacyPatternList(value.legacyPatterns.early)
        && isLegacyPatternList(value.legacyPatterns.late);
}

const REMOTE_BASE_TIMEOUT_MS = 6_000;

function buildRemoteBaseSpec(
    spec: Pick<DeltaUiLanguageBundle, 'language' | 'baseRevision' | 'basePath' | 'baseBytes' | 'baseSha256'>,
): VerifiedAssetSpec {
    return {
        id: `i18n-base:${spec.language}`,
        cacheName: EXTENSION_I18N_BASE_CACHE,
        cacheKey: `https://fluentread.app/__optional_assets__/i18n/${spec.language}/${spec.baseSha256}.json`,
        bytes: spec.baseBytes,
        sha256: spec.baseSha256,
        contentType: 'application/json',
        urls: getRemoteLanguageBaseUrls(spec, detectPreferredMirrorLocale()),
        timeoutMs: REMOTE_BASE_TIMEOUT_MS,
    };
}

function decodeVerifiedRemoteBase(bytes: Uint8Array, language: RemoteDeltaUiLanguage): UiLanguageBundle {
    const parsed: unknown = JSON.parse(UTF8_DECODER.decode(bytes));
    if (!isUiLanguageBundle(parsed)) throw new TypeError(`远程语言基线格式无效：${language}`);
    return parsed;
}

async function pruneStaleRemoteBaseCacheEntries(
    language: RemoteDeltaUiLanguage,
    activeCacheKey: string,
): Promise<void> {
    if (typeof globalThis.caches?.open !== 'function') return;
    try {
        const cache = await globalThis.caches.open(EXTENSION_I18N_BASE_CACHE);
        if (typeof cache.keys !== 'function') return;
        const prefix = `https://fluentread.app/__optional_assets__/i18n/${language}/`;
        const requests = await cache.keys();
        await Promise.all(
            requests
                .filter(request => request.url.startsWith(prefix) && request.url !== activeCacheKey)
                .map(request => cache.delete(request)),
        );
    } catch {
        // 旧版本语言基线清理失败不影响本次已校验语言包的正常使用。
    }
}

async function loadVerifiedRemoteBase(
    spec: Pick<DeltaUiLanguageBundle, 'language' | 'baseRevision' | 'basePath' | 'baseBytes' | 'baseSha256'>,
): Promise<UiLanguageBundle> {
    const assetSpec = buildRemoteBaseSpec(spec);
    let bytes = await readVerifiedCachedAsset(assetSpec);
    if (!bytes) {
        if (globalThis.navigator?.onLine === false) {
            throw new Error(`离线状态下无法下载远程语言基线：${spec.language}`);
        }
        bytes = await fetchVerifiedAsset(assetSpec);
        await pruneStaleRemoteBaseCacheEntries(spec.language, assetSpec.cacheKey);
    }
    return decodeVerifiedRemoteBase(bytes, spec.language);
}

/** 供后台在扩展自有安全源下按固定哈希加载并内存复用远程语言基线，并发请求去重，不接受来自内容脚本的外部 URL/哈希参数。 */
export function loadPinnedRemoteUiLanguageBase(language: RemoteDeltaUiLanguage): Promise<UiLanguageBundle> {
    const cached = pinnedBaseMemoryCache.get(language);
    if (cached) return Promise.resolve(cached);
    const inflight = pinnedBasePending.get(language);
    if (inflight) return inflight;
    const asset = REMOTE_LANGUAGE_BASE_ASSETS[language];
    const request = loadVerifiedRemoteBase({
        language,
        baseRevision: EXTENSION_I18N_BASE_REVISION,
        basePath: asset.path,
        baseBytes: asset.bytes,
        baseSha256: asset.sha256,
    }).then((bundle) => {
        if (pinnedBasePending.get(language) === request) pinnedBaseMemoryCache.set(language, bundle);
        return bundle;
    }).finally(() => {
        if (pinnedBasePending.get(language) === request) pinnedBasePending.delete(language);
    });
    pinnedBasePending.set(language, request);
    return request;
}

async function tryHydrateCachedRemoteBase(language: RemoteDeltaUiLanguage): Promise<boolean> {
    if (pinnedBaseMemoryCache.has(language)) return true;
    if (!isExtensionOriginContext()) return false;
    const asset = REMOTE_LANGUAGE_BASE_ASSETS[language];
    const cached = await readVerifiedCachedAsset(buildRemoteBaseSpec({
        language,
        baseRevision: EXTENSION_I18N_BASE_REVISION,
        basePath: asset.path,
        baseBytes: asset.bytes,
        baseSha256: asset.sha256,
    }));
    if (!cached) return false;
    try {
        pinnedBaseMemoryCache.set(language, decodeVerifiedRemoteBase(cached, language));
        return true;
    } catch {
        return false;
    }
}

async function requestRemoteBaseFromBackground(language: RemoteDeltaUiLanguage): Promise<UiLanguageBundle> {
    const extensionGlobal = globalThis as ExtensionRuntimeGlobal;
    const runtime = extensionGlobal.browser?.runtime ?? extensionGlobal.chrome?.runtime;
    if (typeof runtime?.sendMessage !== 'function') {
        throw new Error('扩展后台消息通道不可用，无法加载界面语言基线');
    }
    const reply: unknown = await runtime.sendMessage({
        type: UI_LANGUAGE_BASE_MESSAGE_TYPE,
        language,
    } satisfies UiLanguageBaseRequest);
    if (!isPlainRecord(reply) || reply.success !== true || !isUiLanguageBundle(reply.bundle)) {
        const reason = isPlainRecord(reply) && typeof reply.error === 'string' ? reply.error : '后台返回无效界面语言基线';
        throw new Error(reason);
    }
    return reply.bundle;
}

async function defaultLoadRemoteBase(delta: DeltaUiLanguageBundle): Promise<UiLanguageBundle> {
    // 扩展自有页与后台直接读写扩展唯一 CacheStorage；内容脚本处于宿主网页 Origin，统一经后台拉取，
    // 彻底避免 http:// 非安全上下文缺少 crypto.subtle/caches 失败以及跨站重复下载和宿主 CacheStorage 污染。
    if (isExtensionOriginContext()) {
        const asset = REMOTE_LANGUAGE_BASE_ASSETS[delta.language];
        if (delta.baseRevision === EXTENSION_I18N_BASE_REVISION
            && delta.basePath === asset.path
            && delta.baseBytes === asset.bytes
            && delta.baseSha256 === asset.sha256) {
            return loadPinnedRemoteUiLanguageBase(delta.language);
        }
        return loadVerifiedRemoteBase(delta);
    }
    return requestRemoteBaseFromBackground(delta.language);
}

/** 返回的函数只在资源包可用时解析为 true；任何失败都降级为中文界面，而不是阻断页面功能。 */
export function createUiLanguageBundleLoader(dependencies: UiLanguageBundleLoaderDependencies): EnsureUiLanguageBundle {
    const pending = new Map<RegisteredUiLanguage, Promise<boolean>>();
    const loadRemoteBase = dependencies.loadRemoteBase ?? defaultLoadRemoteBase;
    const resolveBundlePath = dependencies.resolveBundlePath ?? getUiLanguageBundlePath;

    async function load(language: RegisteredUiLanguage): Promise<boolean> {
        const response = await dependencies.fetch(dependencies.resolveUrl(resolveBundlePath(language)));
        if (!response.ok) throw new Error(`界面语言资源加载失败：HTTP ${response.status}`);
        const payload = await response.json();
        if (isDeltaUiLanguageBundle(payload) && payload.language === language) {
            const baseline = await loadRemoteBase(payload);
            const merged = mergeDeltaUiLanguageBundle(baseline, payload);
            registerUiLanguageBundle(language, merged);
            return true;
        }
        if (isCompactUiLanguageBundle(payload)) {
            registerUiLanguageBundle(language, expandCompactUiLanguageBundleLazy(payload));
            return true;
        }
        if (isUiLanguageBundle(payload)) {
            registerUiLanguageBundle(language, payload);
            return true;
        }
        throw new TypeError('界面语言资源格式无效');
    }

    return (value) => {
        const language = normalizeUiLanguage(value);
        if (hasUiLanguageBundle(language)) return Promise.resolve(true);
        const registered = language as RegisteredUiLanguage;
        const existing = pending.get(registered);
        if (existing) return existing;
        const request = Promise.resolve()
            .then(() => load(registered))
            .catch((error: unknown) => {
                dependencies.warn('[FluentRead] UI language bundle unavailable; falling back to Chinese:', error);
                return false;
            })
            .finally(() => pending.delete(registered));
        pending.set(registered, request);
        return request;
    };
}

type ExtensionRuntimeGlobal = typeof globalThis & {
    browser?: {runtime?: {getURL?: (path: string) => string; sendMessage?: (message: unknown) => Promise<unknown>}};
    chrome?: {runtime?: {getURL?: (path: string) => string; sendMessage?: (message: unknown) => Promise<unknown>}};
};

function resolveExtensionUrl(path: string): string {
    const extensionGlobal = globalThis as ExtensionRuntimeGlobal;
    const runtime = extensionGlobal.browser?.runtime ?? extensionGlobal.chrome?.runtime;
    if (typeof runtime?.getURL !== 'function') throw new Error('扩展运行时不可用，无法加载界面语言资源');
    return runtime.getURL(path);
}

export const ensureUiLanguageBundle: EnsureUiLanguageBundle = createUiLanguageBundleLoader({
    resolveUrl: resolveExtensionUrl,
    fetch: (url) => fetch(url),
    warn: (message, error) => console.warn(message, error),
});

const loadScopedPopupUiLanguageBundle: EnsureUiLanguageBundle = createUiLanguageBundleLoader({
    resolveUrl: resolveExtensionUrl,
    fetch: (url) => fetch(url),
    warn: () => undefined,
    resolveBundlePath: getPopupUiLanguageBundlePath,
});

/** Popup 专属语言包加载器：优先读取体积小且 100% 离线的 i18n/popup/{locale}.json，缺失时无损回退至全量资源包。 */
export async function ensurePopupUiLanguageBundle(value: unknown): Promise<boolean> {
    if (await loadScopedPopupUiLanguageBundle(value)) return true;
    return ensureUiLanguageBundle(value);
}

/** Popup 首屏语言准备：7 种非中文语言均直接离线命中紧凑包（零远程基线合并），缺失时回退全量首屏准备策略。 */
export async function preparePopupUiLanguageBundleForBoot(value: unknown): Promise<boolean> {
    if (await loadScopedPopupUiLanguageBundle(value)) return true;
    return prepareUiLanguageBundleForBoot(value);
}

/**
 * 面向首屏启动的非阻塞语言包准备：内置中文、离线紧凑包（en-US/zh-TW）以及已命中内存或 CacheStorage
 * 缓存的 delta-v1 语言包立即加载并注册；冷缓存 delta-v1 语言包不阻塞首屏，仅在后台启动预取并在完成后经 bundleRevision 响应重绘。
 */
export async function prepareUiLanguageBundleForBoot(value: unknown): Promise<boolean> {
    const language = normalizeUiLanguage(value);
    if (hasUiLanguageBundle(language)) return true;
    if (!isRemoteDeltaUiLanguage(language)) return ensureUiLanguageBundle(language);
    if (await tryHydrateCachedRemoteBase(language)) return ensureUiLanguageBundle(language);
    void ensureUiLanguageBundle(language);
    return false;
}

/**
 * 立即按当前已可用的资源渲染一次；目标语言资源尚未注册时，加载成功后再渲染一次。
 * 供切换语言时同步重绘的非 Vue 浮层使用，避免在资源到达前停留在中文回退文案。
 */
export function renderWithUiLanguageBundle(
    language: unknown,
    render: () => void,
    ensure: EnsureUiLanguageBundle = ensureUiLanguageBundle,
): void {
    render();
    if (hasUiLanguageBundle(normalizeUiLanguage(language))) return;
    void ensure(language).then((loaded) => { if (loaded) render(); });
}
