/**
 * @file src/features/image-translation/content/mangaCanvas.ts
 * 文件职责：把可读正文画布、背景图片和长图分段快照接入既有漫画识别与局部译图合成，保留宿主正文及翻页交互。
 * 主要内容：自动布局以小尺寸指纹提示重绘，显式操作先隐藏旧译层并以完整 PNG 摘要验证来源；update 支持传入本帧已算身份并在内部先批量读取布局再统一写回样式，避免布局抖动与重复采样；翻译超过 150ms 显示封闭 Shadow DOM 深色磨砂加载胶囊，完成页支持 150ms 轻柔渐显以及无损原图速览 setPeekOriginal，不在漫画画面上悬浮“未绘制/已识别”角标（未绘制译文保留在漫画文字面板查看）；失败恢复控件支持按扩展主题同步深浅样式；任务复用独立快照编码，合成后复核完整来源再发布；原生画布仅在译层真正显示时借用透明度与过渡样式隐藏下层原字，撤层时归还并保留宿主后续改写；背景等载体可异步准备自身绘制层资源，发布前复核任务归属，暂停时隐藏复用、取消或淘汰时销毁；会话端口串行调度，失败时复用图片的紧凑恢复控件并通过原会话重试，取消、来源变化和关闭释放控件且不伪造成功；缓存只保留有界压缩图块。最后捕获之后的无事件重绘不作逐帧一致性承诺。
 * 模块边界：只读取公开 DOM 画布或注入的已展示正文快照，不访问站点接口、不读取受污染像素、不更改原画布像素；本模块仅为原生画布借用透明度，背景资源与样式归还由载体端口负责，不隐藏背景元素或共享长图宿主；识别和翻译由注入的现有图片客户端完成。
 * 分段核心：纯坐标 viewport 同时参与译层、阅读及压缩缓存身份；新任务复制冻结一次，识别请求和最终裁切使用同一快照，等待期间范围漂移则撤回迟到结果，不增加布局读取。
 */
import {compressMangaPage, createMangaLightCache, type MangaCompressedPage} from '../mangaPatchResult';
import {encodeImageCanvas} from '../core/imageEncoding';
import {composeMangaPage} from './mangaCompositor';
import {createImageControls} from './controls';
import {resolveImageErrorPresentation} from './errorPresentation';
import type {ImageViewport} from '@/src/shared/image/types';
import {
    anchorElement,
    captureNativeCanvas,
    clearLoading,
    cropSurfaceToViewport,
    ensureCanvasShadowRoot,
    imageDigest,
    LOADING_CAPSULE_DELAY_MS,
    releaseCanvasState,
    releaseSurface,
    resolveCanvasIdentity,
    restoreSource,
    sourceIdentity,
    syncFeedbackTheme,
    untrackCanvasState,
    type CanvasState,
    type MangaCanvasPorts,
    type MangaCanvasRuntime,
    type MangaSurfacePresentation,
} from './mangaCanvasStyle';
import {
    isMangaCanvasReadingVisible,
    readMangaCanvasLines,
    resolveCanvasReadingIdentity,
    updateMangaCanvasLayouts,
} from './mangaCanvasLayout';

export type {MangaSurfacePresentation} from './mangaCanvasStyle';

function storeReadingSnapshotForEvictedOrCompleted<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    state: CanvasState,
    lines: MangaCompressedPage['lines'],
): void {
    try {
        const readingKey = runtime.ports.readingSnapshots!.allocateKey();
        if (readingKey === undefined) state.readingFailure = 'overBudget';
        else {
            const stored = runtime.ports.readingSnapshots!.put(readingKey, lines);
            if (stored === 'stored') state.readingKey = readingKey;
            else state.readingFailure = stored === 'overBudget' ? 'overBudget' : 'error';
        }
    } catch {
        state.readingFailure = 'error';
    }
}

function scheduleCanvasLoading<T extends object>(runtime: MangaCanvasRuntime<T>, canvas: T, state: CanvasState): void {
    state.loadingTimer = setTimeout(() => {
        state.loadingTimer = undefined;
        if (runtime.disposed || runtime.states.get(canvas) !== state || state.completed || state.failed || !state.showing || !runtime.ports.enabled()) return;
        const capsule = document.createElement('div');
        capsule.className = 'fr-manga-loading';
        capsule.setAttribute('role', 'status');
        capsule.setAttribute('aria-live', 'polite');
        const row = document.createElement('div');
        row.className = 'fr-manga-loading-row';
        const spinner = document.createElement('span');
        spinner.className = 'fr-manga-loading-spinner';
        spinner.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'fr-manga-loading-text';
        text.textContent = runtime.ports.recovery?.translateUi?.('翻译中…') ?? '翻译中…';
        row.append(spinner, text);
        const bar = document.createElement('div');
        bar.className = 'fr-manga-loading-bar';
        bar.setAttribute('aria-hidden', 'true');
        bar.append(document.createElement('span'));
        capsule.append(row, bar);
        state.loading = capsule;
        ensureCanvasShadowRoot(runtime).append(capsule);
        updateMangaCanvasLayouts(runtime);
    }, LOADING_CAPSULE_DELAY_MS);
}

function showCanvasSurface<T extends object>(runtime: MangaCanvasRuntime<T>, state: CanvasState): void {
    clearLoading(state);
    state.showing = true;
    if (state.surface) {
        state.surface.className = 'fr-manga-surface';
        state.surface.dataset.reveal = 'true';
        ensureCanvasShadowRoot(runtime).append(state.surface);
    }
    updateMangaCanvasLayouts(runtime);
}

function showCanvasFailure<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    canvas: T,
    state: CanvasState,
    error: unknown,
): void {
    clearLoading(state);
    const recovery = runtime.ports.recovery;
    if (!recovery) return;
    const resolved = resolveImageErrorPresentation(error, {
        online: typeof navigator === 'undefined' ? undefined : navigator.onLine,
    });
    if (resolved.kind === 'no-text') return;
    const current = () => !runtime.disposed && state.showing && runtime.states.get(canvas) === state
        && anchorElement(runtime, canvas).isConnected && runtime.ports.enabled() && resolveCanvasIdentity(runtime, canvas) === state.identity;
    const retry = () => {if (current() && recovery.retry(canvas)) controls.button.disabled = true;};
    const controls = state.recovery = createImageControls({
        translate: recovery.translateUi,
        onAction: retry,
        onPrepare: retry,
        onDismiss: () => {controls.dispose(); state.recovery = null;},
        onSettings: (section) => {
            void Promise.resolve().then(() => {
                if (current() && state.recovery === controls) return recovery.openSettings(section);
            }).catch((cause) => {
                if (current() && state.recovery === controls) {
                    controls.update('error', '无法打开设置，请从扩展菜单打开设置后重试',
                        {quiet: true, primaryAction: 'retry', errorDetails: cause instanceof Error ? cause.message : String(cause)});
                    updateMangaCanvasLayouts(runtime);
                }
            });
        },
    });
    controls.update('error', resolved.message, {
        quiet: true,
        modelSettings: Boolean(resolved.localFailure),
        serviceSettings: resolved.showServiceSettings,
        primaryAction: resolved.primaryAction,
        errorDetails: resolved.errorDetails,
    });
    syncFeedbackTheme(runtime, controls.feedback);
    ensureCanvasShadowRoot(runtime).append(controls.feedback);
    updateMangaCanvasLayouts(runtime);
}

async function resolveTranslatedMangaPage<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    original: HTMLCanvasElement,
    key: string,
    encodedImage: string | undefined,
    mangaViewport: ImageViewport | undefined,
    signal: AbortSignal,
    current: () => boolean,
): Promise<{page: MangaCompressedPage; retainedInLightCache: boolean} | null> {
    const {ports} = runtime;
    let page = ports.cacheEnabled() ? runtime.lightCache.get(key) : undefined;
    let retainedInLightCache = !!page;
    if (!page) {
        const image = encodedImage ?? await encodeImageCanvas(original, signal);
        if (!current()) return null;
        const result = mangaViewport === undefined
            ? await ports.translate(image, signal)
            : await ports.translate(image, signal, mangaViewport);
        if (!current()) return null;
        if (result.lines.length === 0) page = {width: original.width, height: original.height, patches: [], lines: []};
        else {
            if (!result.mangaPatches) throw new Error('漫画译图数据无效');
            page = compressMangaPage(result.mangaPatches, result.lines);
        }
        if (ports.source && ports.cacheEnabled()) retainedInLightCache = runtime.lightCache.put(key, page);
    }
    return {page, retainedInLightCache};
}

async function verifyNativeCanvasStillMatches<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    canvas: T,
    original: HTMLCanvasElement,
    owner: string,
    key: string,
    page: MangaCompressedPage,
    signal: AbortSignal,
    current: () => boolean,
): Promise<{aborted: boolean; retainedInLightCache: boolean}> {
    // 合成已读完初始快照；复用同一画布重新捕获，避免额外保留整页像素。
    captureNativeCanvas(canvas, original);
    const latest = await encodeImageCanvas(original, signal);
    if (!current()) return {aborted: true, retainedInLightCache: false};
    const latestKey = `${owner}:${await imageDigest(latest)}`;
    if (!current()) return {aborted: true, retainedInLightCache: false};
    if (latestKey !== key) throw new Error('画布内容已变化，请重试');
    return {
        aborted: false,
        retainedInLightCache: runtime.ports.cacheEnabled() ? runtime.lightCache.put(key, page) : false,
    };
}

async function runCanvasTranslationPipeline<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    canvas: T,
    state: CanvasState,
    owner: string,
    retained: CanvasState | undefined,
    mangaViewport: ImageViewport | undefined,
    controller: AbortController,
    current: () => boolean,
): Promise<void> {
    const {ports} = runtime;
    const original = document.createElement('canvas');
    let surface: HTMLCanvasElement | null = null;
    let presentation: MangaSurfacePresentation | undefined;
    try {
        if (ports.source) {
            await ports.source.capture(canvas, original, controller.signal);
            if (!current()) return;
        } else captureNativeCanvas(canvas, original);
        let key = owner, image: string | undefined;
        if (!ports.source) {
            image = await encodeImageCanvas(original, controller.signal);
            if (!current()) return;
            key = `${owner}:${await imageDigest(image)}`;
            if (!current()) return;
            if (retained?.contentKey === key) {
                state.contentKey = key; state.completed = true; state.validationPending = false;
                runtime.completedByKey.set(key, state); showCanvasSurface(runtime, state);
                return;
            }
            if (state.readingKey !== undefined) ports.readingSnapshots?.remove(state.readingKey);
            state.readingKey = undefined; state.readingFailure = undefined;
            releaseSurface(state.surface); state.surface = null;
        }
        const resolved = await resolveTranslatedMangaPage(runtime, original, key, image, mangaViewport, controller.signal, current);
        if (!resolved) return;
        let {page, retainedInLightCache} = resolved;
        surface = page.patches.length ? await composeMangaPage(original, page, controller.signal) : null;
        if (!current()) return;
        if (!ports.source) {
            const verified = await verifyNativeCanvasStillMatches(runtime, canvas, original, owner, key, page, controller.signal, current);
            if (verified.aborted) return;
            retainedInLightCache = verified.retainedInLightCache;
        }
        if (surface && mangaViewport !== undefined) surface = cropSurfaceToViewport(surface, mangaViewport);
        if (surface && ports.source?.presentation) {
            presentation = await ports.source.presentation(canvas, surface, controller.signal);
            if (!current()) return;
            releaseSurface(surface); surface = null;
        }
        if (!retainedInLightCache && ports.readingSnapshots) storeReadingSnapshotForEvictedOrCompleted(runtime, state, page.lines);
        state.presentation = presentation; presentation = undefined;
        state.surface = surface; surface = null; state.contentKey = key; state.completed = true; state.validationPending = false;
        runtime.completedByKey.set(key, state);
        showCanvasSurface(runtime, state);
    } catch (error) {
        if (current()) {
            untrackCanvasState(runtime, state);
            if (state.readingKey !== undefined) {
                try {ports.readingSnapshots?.remove(state.readingKey);} catch {/* 文字快照故障不影响译图错误处理 */}
            }
            state.readingKey = undefined; restoreSource(runtime, canvas, state);
            state.presentation?.dispose(); state.presentation = undefined;
            state.failed = true; state.validationPending = false;
            releaseSurface(state.surface); state.surface = null;
            showCanvasFailure(runtime, canvas, state, error);
            throw error;
        }
    } finally {
        clearLoading(state); presentation?.dispose(); releaseSurface(surface);
        original.width = original.height = 0;
        if (runtime.states.get(canvas) === state) state.controller = null;
    }
}

function reuseCanvasState<T extends object>(runtime: MangaCanvasRuntime<T>, canvas: T): boolean {
    const state = runtime.states.get(canvas);
    if (!state?.completed || state.failed || state.validationPending
        || state.identity !== resolveCanvasIdentity(runtime, canvas) || !runtime.ports.enabled()) return false;
    showCanvasSurface(runtime, state);
    return true;
}

async function translateMangaCanvas<T extends object>(runtime: MangaCanvasRuntime<T>, canvas: T): Promise<void> {
    if (reuseCanvasState(runtime, canvas) || runtime.disposed) return;
    const {ports} = runtime;
    const viewport = ports.source?.viewport?.(canvas);
    const mangaViewport = viewport === undefined ? undefined : Object.freeze({x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height});
    const owner = ports.source ? sourceIdentity(runtime, canvas, ports.source.identity(canvas), mangaViewport) : resolveCanvasIdentity(runtime, canvas);
    if (!owner || !ports.enabled() || !anchorElement(runtime, canvas).isConnected) return;
    const previous = runtime.states.get(canvas);
    const retained = !ports.source && previous?.completed && !previous.failed ? previous : undefined;
    if (retained) {untrackCanvasState(runtime, retained); restoreSource(runtime, canvas, retained); retained.surface?.remove();}
    else releaseCanvasState(runtime, canvas);
    const controller = new AbortController(), revision = runtime.revisions.get(canvas) ?? 0;
    const state: CanvasState = {
        identity: owner, controller, surface: retained?.surface ?? null, completed: false, failed: false, showing: true,
        recovery: null, validationPending: !ports.source, readingKey: retained?.readingKey, readingFailure: retained?.readingFailure,
    };
    runtime.states.set(canvas, state);
    scheduleCanvasLoading(runtime, canvas, state);
    const current = () => !runtime.disposed && !controller.signal.aborted && runtime.states.get(canvas) === state
        && (runtime.revisions.get(canvas) ?? 0) === revision && anchorElement(runtime, canvas).isConnected
        && ports.enabled() && resolveCanvasIdentity(runtime, canvas) === owner;
    return runCanvasTranslationPipeline(runtime, canvas, state, owner, retained, mangaViewport, controller, current);
}

function invalidateCanvasState<T extends object>(runtime: MangaCanvasRuntime<T>, canvas: T): void {
    if (runtime.disposed || runtime.ports.source) return;
    runtime.revisions.set(canvas, (runtime.revisions.get(canvas) ?? 0) + 1);
    const state = runtime.states.get(canvas);
    if (state) {
        clearLoading(state); restoreSource(runtime, canvas, state); state.controller?.abort();
        state.validationPending = true; state.showing = false; state.surface?.remove();
        state.recovery?.dispose(); state.recovery = null;
    }
}

function restoreCanvasState<T extends object>(runtime: MangaCanvasRuntime<T>, canvas: T): void {
    const state = runtime.states.get(canvas);
    if (!state) return;
    clearLoading(state);
    if (state.readingKey !== undefined) runtime.ports.readingSnapshots?.remove(state.readingKey);
    state.readingKey = undefined; restoreSource(runtime, canvas, state); state.presentation?.hide();
    state.controller?.abort(); state.showing = false; state.surface?.remove();
    state.recovery?.dispose(); state.recovery = null;
}

export function createMangaCanvas<T extends object = HTMLCanvasElement>(ports: MangaCanvasPorts<T>) {
    const completedByKey = new Map<string, CanvasState>();
    const lightCache = createMangaLightCache(ports.lightCacheLimits?.pages, ports.lightCacheLimits?.bytes, (key, page) => {
        // 仅容量淘汰时将仍显示的活动结果转移到共享预算；未淘汰的缓存无需重复驻留。
        if (!ports.readingSnapshots) return;
        const state = completedByKey.get(key);
        if (state?.completed && state.showing && state.readingKey === undefined) {
            storeReadingSnapshotForEvictedOrCompleted(runtime, state, page.lines);
        }
    });
    const runtime: MangaCanvasRuntime<T> = {
        ports, states: new Map(), completedByKey, ids: new WeakMap(), revisions: new WeakMap(), lightCache,
        sequence: 0, sample: null, host: null, root: null, peekingOriginal: false, disposed: false,
    };
    const clear = () => {Array.from(runtime.states.keys()).forEach((canvas) => releaseCanvasState(runtime, canvas)); runtime.lightCache.clear();};
    return {
        identity: (element: T) => resolveCanvasIdentity(runtime, element),
        readingIdentity: (canvas: T) => resolveCanvasReadingIdentity(runtime, canvas),
        readingVisible: (canvas: T, verifiedIdentity?: string | null, readingHost?: HTMLElement | null, waiting = false) =>
            isMangaCanvasReadingVisible(runtime, canvas, verifiedIdentity, readingHost, waiting),
        translate: (canvas: T) => translateMangaCanvas(runtime, canvas),
        reuse: (canvas: T) => reuseCanvasState(runtime, canvas),
        release: (canvas: T) => releaseCanvasState(runtime, canvas),
        update: (knownIdentities?: ReadonlyMap<T, string | null>) => updateMangaCanvasLayouts(runtime, knownIdentities),
        invalidate: (canvas: T) => invalidateCanvasState(runtime, canvas),
        readLines: (canvas: T, signal: AbortSignal) => readMangaCanvasLines(runtime, canvas, signal),
        setPeekOriginal(peeking: boolean) {
            if (runtime.disposed || runtime.peekingOriginal === peeking) return;
            runtime.peekingOriginal = peeking;
            updateMangaCanvasLayouts(runtime);
        },
        readingVersion(canvas: T): object | undefined {const state = runtime.states.get(canvas); return state?.completed ? state : undefined;},
        refreshLanguage() {
            runtime.states.forEach((state) => {
                state.recovery?.refreshLanguage();
                const loadingText = state.loading?.querySelector('.fr-manga-loading-text');
                if (loadingText) loadingText.textContent = ports.recovery?.translateUi?.('翻译中…') ?? '翻译中…';
            });
        },
        failed: (canvas: T) => runtime.states.get(canvas)?.failed === true,
        restore: (canvas: T) => restoreCanvasState(runtime, canvas),
        resetCache: clear,
        dispose() {
            runtime.disposed = true; runtime.peekingOriginal = false; clear();
            if (runtime.sample) runtime.sample.width = runtime.sample.height = 0;
            runtime.host?.remove(); runtime.host = null; runtime.root = null;
        },
    };
}
