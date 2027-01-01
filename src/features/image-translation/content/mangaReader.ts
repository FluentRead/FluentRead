/**
 * @file src/features/image-translation/content/mangaReader.ts
 * 文件职责：把漫画站点的正文图片、超长图分段、可读画布、公开背景图和页面生命周期接入同一连续翻译会话。
 * 主要内容：按站点规则发现正文，圈选页发布区域入口；单次刷新帧内复用元素与祖先矩形测量并将本帧已算身份透传给画布、背景和分段更新，长图分段查询包裹帧缓存以消除重复布局读取；无可预合成轻量缓存时跳过刷新后的全量几何重测；已确认的 GANMA 路径内页码和 Mangahub 正整数查询页码不视为换章，其他查询参数仍参与章节身份，来源授权保留完整地址；已开启的同章哔哩哔哩会话在可见的原站加载提示期间保留等待，不识别空像素；通用站点支持宽扁条漫切片并保持懒加载图片受 IntersectionObserver 观察；滚动及可见性移动后短暂停留才启动新识别，隐藏事件同步关闭调度闸，正文混合载体线性合并为 DOM 页序，变动通知同步关闸并在布局刷新后排队；已完成结果仍按实际位置立即交接，普通图片滚动通过可见性通知减少全量测量；画布显式开启、单页重试与批量重试失败页先隐藏旧译层并要求完整来源验证，自动布局保留轻量指纹；当前页优先的有界队列支持可选并发上限并与附近页共享一千六百万像素预算，换章、隐藏和卸载清理监听器与停留计时器。
 * 模块边界：只检查已展示正文，不抓取章节、不读取站点私有数据或绕过访问限制；图片与画布的读取、翻译、缓存和原图恢复通过注入端口复用图片运行时。
 */
import {createMangaSession, type MangaTranslationStatus} from './mangaSession';
import {normalizeMangaPrefetchPages, resolveMangaSite, type MangaSiteRule} from '@/src/core/config/manga';
import {imageLoadTracker} from './imageLoads';
import type {MangaImageSegment} from './mangaImageSegments';
import {createMangaReadingCoordinator, type MangaReadingSource} from './mangaReadingCoordinator';
import {
    buildAllMangaCandidates,
    computeRetainedSurfaces,
    createViewportChecker,
    detectAreaFallback,
    detectSiteLoadingIndicator,
    discoverMangaElements,
    filterSiteImages,
    isCanvas,
    isImage,
    isSegment,
    resolveChapterRoute,
    syncObservedElements,
    warmNearbyMangaPages,
    type MangaReaderPorts,
    type MangaReaderState,
    type MangaSurface,
} from './mangaReaderDiscovery';

/** 精确站点与通用阅读器都需要 DOM 候选检查；网站目录不等同于逐站实测通过。 */
export function mangaReaderSelector(href: string, rules: MangaSiteRule[] = []): string | null {
    return resolveMangaSite(href, rules)?.selector ?? null;
}

function createMangaReaderState(): MangaReaderState {
    return {
        disposed: false,
        cacheRoute: '',
        frame: null,
        readingFrame: null,
        settleTimer: null,
        settling: false,
        needsScrollLayout: true,
        observed: new Set(),
        ioObserved: new Set(),
        discovered: [],
        discoveredCanvases: [],
        discoveredBackgrounds: [],
        backgroundReader: false,
        discoveryDirty: true,
        discoverySelector: null,
        areaFallback: false,
        candidateCount: 0,
        selectedCanvases: [],
        readingHref: '',
        readingPending: true,
        readingAllocated: false,
        intersection: null,
        mutation: null,
    };
}

function createMangaSessionBridge(
    ports: MangaReaderPorts,
    decorate: (status: MangaTranslationStatus) => MangaTranslationStatus,
) {
    return createMangaSession<MangaSurface>({
        maxConcurrent: ports.maxConcurrent,
        translate: (surface) => isSegment(surface) ? ports.segments!.translate(surface) : isImage(surface) ? ports.translate(surface) : isCanvas(surface) ? ports.canvas!.translate(surface) : ports.background!.translate(surface),
        reuse: (surface) => isSegment(surface) ? ports.segments!.reuse(surface) : isImage(surface) ? ports.reuse?.(surface) === true : isCanvas(surface) ? ports.canvas!.reuse(surface) : ports.background!.reuse(surface),
        restore: (surface) => isSegment(surface) ? ports.segments!.restore(surface) : isImage(surface) ? ports.restore(surface) : isCanvas(surface) ? ports.canvas!.restore(surface) : ports.background!.restore(surface),
        release: (surface) => isSegment(surface) ? ports.segments!.release(surface) : isImage(surface) ? ports.release(surface) : isCanvas(surface) ? ports.canvas!.release(surface) : ports.background!.release(surface),
        failed: (surface) => isSegment(surface) ? ports.segments!.failed(surface) : isImage(surface) ? ports.failed(surface) : isCanvas(surface) ? ports.canvas!.failed(surface) : ports.background!.failed(surface),
        changed: (status) => ports.changed(decorate(status)),
    });
}

function clearReaderDiscovery(state: MangaReaderState, cancelSettling: () => void): void {
    cancelSettling();
    state.intersection?.disconnect();
    state.mutation?.disconnect();
    state.intersection = null;
    state.mutation = null;
    state.observed.clear();
    state.ioObserved.clear();
    state.candidateCount = 0;
    state.discovered = [];
    state.discoveredCanvases = [];
    state.discoveredBackgrounds = [];
    state.discoveryDirty = true;
}

function collectSurfaceIdentities(state: MangaReaderState, ports: MangaReaderPorts) {
    const canvasIdentities = new Map<HTMLCanvasElement, string | null>();
    const canvases = state.discoveredCanvases.map((canvas) => {
        const id = ports.canvas!.identity(canvas);
        canvasIdentities.set(canvas, id);
        return {canvas, identity: id};
    }).filter((page) => page.identity !== null);
    ports.background?.prepare(state.discoveredBackgrounds);
    const backgroundIdentities = new Map<HTMLElement, string | null>();
    const backgrounds = state.discoveredBackgrounds.map((element) => {
        const id = ports.background!.identity(element);
        backgroundIdentities.set(element, id);
        return {element, identity: id};
    }).filter((page) => page.identity !== null);
    return {canvasIdentities, canvases, backgroundIdentities, backgrounds};
}

function refreshMangaReader(
    state: MangaReaderState,
    ports: MangaReaderPorts,
    session: ReturnType<typeof createMangaSession<MangaSurface>>,
    reading: ReturnType<typeof createMangaReadingCoordinator<MangaSurface>>,
    callbacks: {
        cancelSettling: () => void;
        observeReader: () => void;
        checkOpened: () => void;
    },
): void {
    if (state.disposed) return;
    const url = new URL(window.location?.href || 'about:blank');
    const site = resolveMangaSite(url.href, ports.siteRules?.());
    const route = resolveChapterRoute(url.href, site);
    const sameChapter = route === state.cacheRoute;
    if (!sameChapter) {
        callbacks.cancelSettling();
        ports.resetCache?.();
        state.cacheRoute = route;
        state.discoveryDirty = true;
    }
    state.backgroundReader = !!site?.backgroundSelector;
    const selector = site?.selector ?? null;
    const available = ports.enabled() && selector !== null;
    if (available) callbacks.observeReader();
    else clearReaderDiscovery(state, callbacks.cancelSettling);

    const rawImages = discoverMangaElements(state, ports, site, selector, available);
    // 单帧内缓存刷新前的元素矩形，避免通用过滤、Pixiv 检测、祖先裁切和候选构造重复触发布局读取。
    const frameRects = new Map<Element, DOMRect>();
    const rectOf = (element: Element): DOMRect => {
        let rect = frameRects.get(element);
        if (!rect) {rect = element.getBoundingClientRect(); frameRects.set(element, rect);}
        return rect;
    };
    const {images, lazyImages} = filterSiteImages(rawImages, site, rectOf);
    const collectAll = () => {
        const surfaceIdentities = collectSurfaceIdentities(state, ports);
        const current = new Set<HTMLElement>([...images, ...surfaceIdentities.canvases.map((page) => page.canvas), ...surfaceIdentities.backgrounds.map((page) => page.element)]);
        syncObservedElements(state, current, lazyImages);

        const inViewport = createViewportChecker(rectOf);
        state.areaFallback = detectAreaFallback(site, available, images.length > 0 || surfaceIdentities.canvases.length > 0 || surfaceIdentities.backgrounds.length > 0, rectOf, inViewport);
        const segmentIdentities = new Map<MangaImageSegment, string | null>();
        const candidates = buildAllMangaCandidates(ports, images, surfaceIdentities.canvases, surfaceIdentities.backgrounds, rectOf, inViewport, segmentIdentities);
        return {surfaceIdentities, current, inViewport, segmentIdentities, candidates};
    };
    const {
        surfaceIdentities: {canvasIdentities, backgroundIdentities},
        current,
        inViewport,
        segmentIdentities,
        candidates,
    } = ports.withIdentityFrame ? ports.withIdentityFrame(collectAll) : collectAll();
    state.candidateCount = candidates.length;
    // 原生 IO 会通知普通图片进出视口；分段在同一张长图内移动、画布和自定义选择器仍逐帧更新。
    state.needsScrollLayout = !state.intersection || site?.custom === true || !!site?.generic || candidates.some((page) => !isImage(page.image));
    const ahead = ports.prefetchPages ? normalizeMangaPrefetchPages(ports.prefetchPages()) : 0;
    const {nearby, upcoming} = computeRetainedSurfaces(candidates, ahead);
    const waiting = detectSiteLoadingIndicator(site, available, sameChapter, session.status().active, current.size, rectOf, inViewport);
    state.selectedCanvases = candidates.filter((page) => isCanvas(page.image) && (page.visible || nearby.has(page.image))).map((page) => page.image as HTMLCanvasElement);
    session.refresh({
        route,
        available: available && (!(site?.generic || site?.requireContent) || current.size > 0 || state.areaFallback || waiting),
        suspended: document.hidden,
        deferNewWork: state.settling,
        pages: candidates.map((page, index) => ({
            image: page.image, identity: page.identity, ordinal: index + 1,
            visible: page.visible && !document.hidden, retain: nearby.has(page.image),
            prefetch: upcoming.has(page.image) || (document.hidden && page.visible),
        })),
    });
    warmNearbyMangaPages(ports, candidates);
    ports.canvas?.update(canvasIdentities);
    ports.background?.update(backgroundIdentities);
    ports.segments?.update(segmentIdentities);
    reading.invalidate();
    state.readingHref = window.location?.href || 'about:blank';
    state.readingPending = false;
    state.readingAllocated = false;
    callbacks.checkOpened();
}

function handleMangaMutations(
    state: MangaReaderState,
    records: MutationRecord[],
    callbacks: {checkOpened: () => void; schedule: () => void; scheduleLayout: () => void; scheduleOpenedCheck: () => void},
): void {
    // 页面可伪造 UI 标记；选中目标或其祖先发生变更时仍必须直接检查当前快照。
    let checked = false;
    if (state.opened) {
        const selected = isSegment(state.opened.source.surface) ? state.opened.source.surface.image : state.opened.source.surface;
        if (!selected.isConnected || records.some((record) => record.target instanceof Element
            && (record.target === selected || record.target.contains(selected) || selected.contains(record.target)))) {
            checked = true;
            callbacks.checkOpened();
        }
    }
    const content = records.filter((record) => !(record.target instanceof Element && record.target.closest('[data-fluent-read-ui]')));
    if (content.some((record) => record.type === 'childList' || record.attributeName !== 'style' || state.backgroundReader)) callbacks.schedule();
    else if (content.length) callbacks.scheduleLayout();
    // 标记也可能由站点的兄弟遮罩伪造；不相信它，按帧只测量当前已选目标一次。
    else if (records.length && !checked) callbacks.scheduleOpenedCheck();
}

function createMangaReaderLifecycle(
    state: MangaReaderState,
    ports: MangaReaderPorts,
    session: ReturnType<typeof createMangaSession<MangaSurface>>,
    reading: ReturnType<typeof createMangaReadingCoordinator<MangaSurface>>,
    snapshotLive: (source: MangaReadingSource<MangaSurface>) => boolean,
) {
    const checkOpened = (): void => {
        const current = state.opened;
        if (!current) return;
        let valid = false;
        try {valid = snapshotLive(current.source) && ports.reading?.version?.(current.source) === current.version;} catch {/* 保守失效 */}
        if (!valid) {state.opened = undefined; try {current.invalid();} catch {/* 不影响会话 */}}
    };
    const scheduleOpenedCheck = (): void => {
        if (state.opened && state.frame === null && state.readingFrame === null) {
            state.readingFrame = window.requestAnimationFrame(() => {state.readingFrame = null; checkOpened();});
        }
    };
    const invalidateReading = (check = true): void => {
        state.readingPending = true;
        state.readingAllocated = false;
        reading.invalidate();
        if (check) checkOpened();
    };
    const cancelSettling = (): void => {
        if (state.settleTimer !== null) clearTimeout(state.settleTimer);
        state.settleTimer = null;
        state.settling = false;
    };
    const refresh = () => refreshMangaReader(state, ports, session, reading, {cancelSettling, observeReader, checkOpened});
    const scheduleLayout = (check = true): void => {
        invalidateReading(check);
        if (state.readingFrame !== null) {window.cancelAnimationFrame(state.readingFrame); state.readingFrame = null;}
        if (state.disposed) return;
        if (state.frame !== null) {session.deferScheduling(); return;}
        if (!session.status().available && !mangaReaderSelector(window.location?.href || 'about:blank', ports.siteRules?.())) return;
        // 通知与测量之间旧任务可能完成，先关闸，避免按旧页序启动下一页。
        session.deferScheduling();
        state.frame = window.requestAnimationFrame(() => {state.frame = null; refresh();});
    };
    const schedule = (): void => {state.discoveryDirty = true; scheduleLayout();};
    const deferUntilSettled = (): boolean => {
        if (state.disposed || !session.status().active) return false;
        const starting = !state.settling;
        state.settling = true;
        session.deferScheduling();
        if (state.settleTimer !== null) clearTimeout(state.settleTimer);
        // 180 ms 足以避开快速掠过的页面；停下后只重新测量最终视口，不积压中途页。
        state.settleTimer = setTimeout(() => {state.settleTimer = null; state.settling = false; scheduleLayout();}, 180);
        return starting;
    };
    const intersected = (): void => {
        deferUntilSettled();
        // IO 只作变化通知，快返页仍以本帧实际位置复用位图，不能直接相信旧条目。
        scheduleLayout();
    };
    const observeReader = (): void => {
        if (state.mutation) return;
        state.intersection = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(intersected);
        state.mutation = new MutationObserver((records) => handleMangaMutations(state, records, {checkOpened, schedule, scheduleLayout, scheduleOpenedCheck}));
        state.mutation.observe(document.documentElement, {
            subtree: true, childList: true, attributes: true,
            attributeFilter: ['src', 'srcset', 'sizes', 'media', 'type', 'class', 'id', 'data-manga-reader', 'hidden', 'aria-hidden', 'width', 'height', 'style'],
        });
    };
    return {checkOpened, scheduleOpenedCheck, invalidateReading, cancelSettling, refresh, scheduleLayout, schedule, deferUntilSettled};
}

function bindMangaReaderWindowEvents(
    state: MangaReaderState,
    session: ReturnType<typeof createMangaSession<MangaSurface>>,
    lifecycle: ReturnType<typeof createMangaReaderLifecycle>,
): () => void {
    const scrolled = (): void => {
        // 令牌同步失效，选中快照的测量则按帧合并，避免高频滚动重复采样画布。
        lifecycle.invalidateReading(false);
        const starting = lifecycle.deferUntilSettled();
        if (starting || state.needsScrollLayout) lifecycle.scheduleLayout(false);
        else lifecycle.scheduleOpenedCheck();
    };
    const visibilityChanged = (): void => {
        lifecycle.cancelSettling();
        if (document.hidden) session.deferScheduling();
        lifecycle.scheduleLayout();
    };
    const resized = (): void => {lifecycle.scheduleLayout();};
    const loaded = (event: Event): void => {
        const image = event.target as HTMLImageElement;
        if (state.observed.has(image)) imageLoadTracker.loaded(event);
        lifecycle.schedule();
    };
    document.addEventListener('load', loaded, true);
    document.addEventListener('visibilitychange', visibilityChanged);
    document.addEventListener('fluentread-route-change', lifecycle.schedule);
    window.addEventListener('scroll', scrolled, true);
    window.addEventListener('resize', resized);
    return () => {
        document.removeEventListener('load', loaded, true);
        document.removeEventListener('visibilitychange', visibilityChanged);
        document.removeEventListener('fluentread-route-change', lifecycle.schedule);
        window.removeEventListener('scroll', scrolled, true);
        window.removeEventListener('resize', resized);
    };
}

function disposeMangaReader(
    state: MangaReaderState,
    ports: MangaReaderPorts,
    session: ReturnType<typeof createMangaSession<MangaSurface>>,
    reading: ReturnType<typeof createMangaReadingCoordinator<MangaSurface>>,
    lifecycle: ReturnType<typeof createMangaReaderLifecycle>,
    unbindWindowEvents: () => void,
): void {
    state.disposed = true;
    lifecycle.checkOpened();
    reading.dispose();
    lifecycle.cancelSettling();
    if (state.frame !== null) window.cancelAnimationFrame(state.frame);
    if (state.readingFrame !== null) window.cancelAnimationFrame(state.readingFrame);
    state.intersection?.disconnect();
    state.mutation?.disconnect();
    state.observed.clear();
    state.ioObserved.clear();
    state.candidateCount = 0;
    state.discovered = [];
    state.discoveredCanvases = [];
    state.discoveredBackgrounds = [];
    state.selectedCanvases = [];
    ports.background?.prepare([]);
    ports.segments?.prepare([]);
    unbindWindowEvents();
    state.areaFallback = false;
    session.dispose();
}

function getMangaReaderReadingCandidates(
    state: MangaReaderState,
    ports: MangaReaderPorts,
    session: ReturnType<typeof createMangaSession<MangaSurface>>,
    reading: ReturnType<typeof createMangaReadingCoordinator<MangaSurface>>,
) {
    if (!ports.reading || state.disposed || state.readingPending || document.hidden || !session.status().active) return {status: 'unavailable' as const};
    if (!state.readingAllocated) {
        // 完全按需复用会话已有保留页，不重新扫描宿主或预读文字。
        const sources = session.readingPages().map((page) => ({
            surface: page.image,
            identity: page.identity,
            ordinal: page.ordinal,
            kind: isSegment(page.image) ? 'segment' as const : isImage(page.image) ? 'image' as const : isCanvas(page.image) ? 'canvas' as const : 'background' as const,
            ...(isSegment(page.image) ? {segment: {top: page.image.top, height: page.image.height}} : {}),
        }));
        reading.update(sources);
        state.readingAllocated = true;
    }
    return reading.list();
}

export function createMangaReader(ports: MangaReaderPorts) {
    const state = createMangaReaderState();
    const decorate = (status: MangaTranslationStatus): MangaTranslationStatus => ({...status, pageCount: state.candidateCount, areaFallback: state.areaFallback});
    const session = createMangaSessionBridge(ports, decorate);
    const snapshotLive = (source: MangaReadingSource<MangaSurface>) => !state.disposed && !document.hidden && session.status().active
        && (window.location?.href || 'about:blank') === state.readingHref && ports.reading?.live(source, !!session.readingWaiting(source.surface, source.identity)) === true;
    const reading = createMangaReadingCoordinator<MangaSurface>({
        live: (source) => !state.readingPending && snapshotLive(source),
        load: (source, signal) => {
            const waiting = session.readingWaiting(source.surface, source.identity);
            return waiting ? Promise.resolve({status: waiting})
                : ports.reading?.load(source, signal) ?? Promise.resolve({status: 'unavailable'});
        },
    });
    const lifecycle = createMangaReaderLifecycle(state, ports, session, reading, snapshotLive);
    const unbindWindowEvents = bindMangaReaderWindowEvents(state, session, lifecycle);
    lifecycle.refresh();

    const invalidateOpenedForSurface = (surface: MangaSurface) => {
        if (isCanvas(surface)) ports.canvas?.invalidate?.(surface);
        if (state.opened?.source.surface === surface) {
            const current = state.opened;
            state.opened = undefined;
            try {current.invalid();} catch {/* 不影响重试 */}
        }
    };

    return {
        status: () => decorate(session.status()),
        readingCandidates: () => getMangaReaderReadingCandidates(state, ports, session, reading),
        readReadingCandidate: (token: object, signal: AbortSignal) => reading.read(token, signal),
        observeReadingCandidate(token: object, invalid: () => void): (() => void) | undefined {
            const source = reading.source(token);
            if (!source || state.readingPending) return;
            let version: object | undefined;
            try {if (snapshotLive(source)) version = ports.reading?.version?.(source);} catch {return;}
            if (!version) return;
            if (state.opened) {const previous = state.opened; state.opened = undefined; try {previous.invalid();} catch {/* 不影响会话 */}}
            const current = state.opened = {source, version, invalid};
            return () => {if (state.opened === current) state.opened = undefined;};
        },
        deferForRefresh() {session.deferScheduling(); lifecycle.schedule();},
        schedule: lifecycle.schedule,
        scheduleLayout: () => lifecycle.scheduleLayout(),
        retry(image: MangaSurface) {
            lifecycle.cancelSettling(); lifecycle.refresh();
            const retried = session.retry(image);
            if (retried) invalidateOpenedForSurface(image);
            return retried;
        },
        retryFailed() {lifecycle.cancelSettling(); lifecycle.refresh(); return session.retryFailed(invalidateOpenedForSurface);},
        toggle() {
            lifecycle.cancelSettling(); state.discoveryDirty = true; lifecycle.refresh();
            if (state.areaFallback) return false;
            if (!session.status().active) state.selectedCanvases.forEach((canvas) => ports.canvas?.invalidate?.(canvas));
            const toggled = session.toggle();
            lifecycle.checkOpened(); lifecycle.refresh();
            return toggled;
        },
        dispose: () => disposeMangaReader(state, ports, session, reading, lifecycle, unbindWindowEvents),
    };
}
