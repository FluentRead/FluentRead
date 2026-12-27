/**
 * @file src/features/video-subtitle/content/platformCaptionLifecycle.ts
 * 文件职责：封装平台字幕运行时的作用域化 DOM 观察器、基于共享播放帧时钟的轮询调度以及前后台与 bfcache 生命周期守卫。
 * 主要内容：识别并过滤 FluentRead 自有节点（含文本节点、控制宿主与通知宿主）及安全区探针；将高频 characterData 观察收敛到已知字幕或播放器容器，全局仅保留轻量结构发现并在已绑定视频/时间轴时忽略无关增删；用 createVideoCaptionClock 驱动播放态视频字幕同步，仅在无视频元素的会议页面维持可见期路由检测计时器；统一管理 pause、ended、play、seeked、visibilitychange 与 pagehide 的启停边界。
 * 模块边界：不直接访问全局配置存储、翻译客户端或业务样式，仅通过注入端口和回调与 platformRuntime.ts 及 runtime.ts 协同；销毁时完整断开观察器并取消帧与计时器。
 */
import {hasSelectorDeep} from '@/src/shared/dom/shadowQuery';
import {createVideoCaptionClock} from './captionClock';

export const OWNED_PLATFORM_UI_SELECTOR = [
    '#fluent-read-platform-captions',
    '#fluent-read-course-controls',
    '#fluent-read-platform-controls',
    '#fluent-read-page-notice-host',
    '[data-fr-page-notice-host]',
    '.fluent-read-video-ui',
    '[data-fluent-read-owned="true"]',
    '[data-fluent-read-ui]',
].join(', ');

export const PLATFORM_MEETING_POLL_MS = 250;

export function isOwnedPlatformMutationNode(node: Node): boolean {
    const element = node instanceof Element ? node : node.parentElement;
    return Boolean(element?.closest(OWNED_PLATFORM_UI_SELECTOR));
}

export function isIgnoredPlatformMutationNode(node: Node): boolean {
    return isOwnedPlatformMutationNode(node)
        || (node instanceof Element && node.tagName === 'SPAN' && node.getAttribute('aria-hidden') === 'true'
            && Boolean(node.getAttribute('style')?.includes('safe-area-inset-top')));
}

export interface PlatformCaptionObserverPorts {
    document: Document;
    captionSelector: string;
    isMeeting: boolean;
    hasConnectedVideo: () => boolean;
    hasCompleteTimeline: () => boolean;
    onRelevantMutation: () => void;
}

export interface PlatformCaptionObserver {
    updateScope(roots: readonly Element[], watchCharacterData: boolean): void;
    destroy(): void;
}

/** 分层观察字幕 DOM：全局仅做结构发现，characterData 严格收敛到已知字幕或播放器容器。 */
export function createPlatformCaptionObserver(ports: PlatformCaptionObserverPorts): PlatformCaptionObserver {
    let destroyed = false;
    let observedRoots: Element[] = [];
    let observedCharacterData = false;
    const structuralSelector = ports.isMeeting ? ports.captionSelector : `video, track, ${ports.captionSelector}`;

    const isRecordIgnored = (record: MutationRecord): boolean => {
        if (isOwnedPlatformMutationNode(record.target)) return true;
        if (record.type === 'childList') {
            const nodes = [...record.addedNodes, ...record.removedNodes];
            if (nodes.length > 0 && nodes.every(isIgnoredPlatformMutationNode)) return true;
        }
        return false;
    };

    const nodeAffectsStructure = (node: Node): boolean => {
        if (node.nodeType !== 1 && node.nodeType !== 11) return false;
        if (isIgnoredPlatformMutationNode(node)) return false;
        const element = node as Element;
        return Boolean(element.matches?.(structuralSelector) || hasSelectorDeep(node as ParentNode, structuralSelector));
    };

    const handleRootRecords = (records: MutationRecord[]) => {
        if (destroyed) return;
        const filterStructure = !ports.isMeeting && ports.hasConnectedVideo() && ports.hasCompleteTimeline();
        const relevant = records.some(record => {
            if (isRecordIgnored(record)) return false;
            if (record.type !== 'childList' || !filterStructure) return true;
            const nodes = [...record.addedNodes, ...record.removedNodes];
            return nodes.some(nodeAffectsStructure);
        });
        if (relevant) ports.onRelevantMutation();
    };

    const handleScopeRecords = (records: MutationRecord[]) => {
        if (destroyed) return;
        if (records.some(record => !isRecordIgnored(record))) ports.onRelevantMutation();
    };

    const rootObserver = new MutationObserver(handleRootRecords);
    const scopeObserver = new MutationObserver(handleScopeRecords);
    rootObserver.observe(ports.document.documentElement, {childList: true, subtree: true});

    const updateScope = (roots: readonly Element[], watchCharacterData: boolean) => {
        if (destroyed) return;
        const connected = watchCharacterData ? roots.filter(root => root.isConnected) : [];
        const same = watchCharacterData === observedCharacterData
            && connected.length === observedRoots.length
            && connected.every((root, index) => root === observedRoots[index]);
        if (same) return;
        scopeObserver.disconnect();
        observedRoots = connected;
        observedCharacterData = watchCharacterData;
        for (const root of connected) {
            scopeObserver.observe(root, {childList: true, subtree: true, characterData: true});
        }
    };

    return {
        updateScope,
        destroy() {
            if (destroyed) return;
            destroyed = true;
            rootObserver.disconnect();
            scopeObserver.disconnect();
            observedRoots = [];
            observedCharacterData = false;
        },
    };
}

export interface PlatformCaptionSchedulerPorts {
    window: Window;
    document: Document;
    isMeeting: boolean;
    isDisposed: () => boolean;
    isEnabled: () => boolean;
    getVideo: () => HTMLVideoElement | null;
    onVideoTick: (video: HTMLVideoElement) => void;
    onMeetingTick: () => void;
}

export interface PlatformCaptionScheduler {
    start(): void;
    stop(): void;
    destroy(): void;
}

/** 播放态视频由共享 captionClock（rVFC/rAF）驱动；仅在无视频元素的会议页面或缺失帧调度 API 的环境下启用可见期回退计时器。 */
export function createPlatformCaptionScheduler(ports: PlatformCaptionSchedulerPorts): PlatformCaptionScheduler {
    let fallbackTimer: ReturnType<typeof setInterval> | undefined;
    const hasWindowRaf = typeof ports.window.requestAnimationFrame === 'function';
    const videoClock = createVideoCaptionClock({
        getVideo: ports.getVideo,
        isActive: () => !ports.isDisposed() && ports.document.visibilityState !== 'hidden' && ports.isEnabled(),
        onTick: ports.onVideoTick,
        ...(hasWindowRaf
            ? {
                requestFrame: cb => ports.window.requestAnimationFrame(cb),
                cancelFrame: id => ports.window.cancelAnimationFrame?.(id),
            }
            : {}),
    });

    const stopFallbackTimer = () => {
        if (fallbackTimer !== undefined) {
            clearInterval(fallbackTimer);
            fallbackTimer = undefined;
        }
    };

    const stop = () => {
        videoClock.stop();
        stopFallbackTimer();
    };

    const start = () => {
        if (ports.isDisposed() || ports.document.visibilityState === 'hidden' || !ports.isEnabled()) {
            stop();
            return;
        }
        const video = ports.getVideo();
        const hasVideoVfc = typeof (video as HTMLVideoElement | null)?.requestVideoFrameCallback === 'function';
        if (ports.isMeeting || (!hasVideoVfc && !hasWindowRaf)) {
            videoClock.stop();
            if (fallbackTimer === undefined) {
                fallbackTimer = setInterval(ports.onMeetingTick, PLATFORM_MEETING_POLL_MS);
            }
            return;
        }
        stopFallbackTimer();
        videoClock.start();
    };

    return {start, stop, destroy: stop};
}

/** 将 TextTrackCue 列表拼成纯文本，剥离标签并去除首尾空白。 */
export function formatTrackCues(cues: ArrayLike<TextTrackCue>): string {
    return Array.from(cues)
        .map(cue => (cue as VTTCue).text || '')
        .join(' ')
        .replace(/<[^>]*>/g, '')
        .trim();
}

/** 优先 O(1) 读取 activeCues，仅在偏移校时或 activeCues 为空时扫描 track.cues。 */
export function trackTextAt(track: TextTrack | null, time: number, offsetMs = 0): string {
    if (!track || !Number.isFinite(time)) return '';
    if (offsetMs === 0 && track.activeCues?.length) {
        return formatTrackCues(track.activeCues);
    }
    if (!track.cues?.length) return '';
    return formatTrackCues(Array.from(track.cues).filter(cue => time >= cue.startTime && time < cue.endTime));
}

export function setStyleIfChanged(style: CSSStyleDeclaration, property: string, value: string, priority = ''): void {
    if (style.getPropertyValue(property) !== value || style.getPropertyPriority(property) !== priority) {
        style.setProperty(property, value, priority);
    }
}

export function queryLightThenDeep<T extends Element>(
    root: ParentNode,
    selector: string,
    queryDeep: <U extends Element>(target: ParentNode, query: string) => U[],
): T[] {
    const light = Array.from(root.querySelectorAll<T>(selector))
        .filter(node => !node.closest(OWNED_PLATFORM_UI_SELECTOR));
    return light.length ? light : queryDeep<T>(root, selector);
}

/** 管理原生字幕节点可见性与 TextTrack mode 的可逆所有权，卸载/关闭时精确恢复原值。 */
export function createPlatformCaptionOwnership() {
    const trackModes = new Map<TextTrack, {previous: TextTrackMode; applied: TextTrackMode}>();
    const captionVisibility = new Map<HTMLElement, {value: string; priority: string}>();

    const restoreCaptionVisibility = () => {
        captionVisibility.forEach((previous, node) => {
            if (node.style.getPropertyValue('visibility') === 'hidden' && node.style.getPropertyPriority('visibility') === 'important') {
                if (previous.value) node.style.setProperty('visibility', previous.value, previous.priority);
                else node.style.removeProperty('visibility');
            }
        });
        captionVisibility.clear();
    };
    const restoreTrackMode = (track: TextTrack) => {
        const state = trackModes.get(track);
        if (!state) return;
        try { if (track.mode === state.applied) track.mode = state.previous; }
        catch { /* 宿主页可能已移除或锁定只读轨道。 */ }
        trackModes.delete(track);
    };
    const restoreCaptions = () => {
        restoreCaptionVisibility();
        for (const track of [...trackModes.keys()]) restoreTrackMode(track);
    };
    const setTrackMode = (track: TextTrack, next: TextTrackMode) => {
        try {
            const owned = trackModes.get(track);
            if (owned && track.mode !== owned.applied) trackModes.delete(track);
            if (track.mode === next) return;
            const previous = trackModes.get(track)?.previous || track.mode;
            trackModes.set(track, {previous, applied: next});
            track.mode = next;
        } catch {
            trackModes.delete(track);
        }
    };
    const hideNodes = (nodes: readonly HTMLElement[]) => {
        nodes.forEach(node => {
            if (!captionVisibility.has(node)) {
                captionVisibility.set(node, {
                    value: node.style.getPropertyValue('visibility'),
                    priority: node.style.getPropertyPriority('visibility'),
                });
            }
            setStyleIfChanged(node.style, 'visibility', 'hidden', 'important');
        });
        pruneDisconnected();
    };
    const pruneDisconnected = () => {
        for (const node of captionVisibility.keys()) if (!node.isConnected) captionVisibility.delete(node);
    };
    return {restoreTrackMode, restoreCaptions, setTrackMode, hideNodes, pruneDisconnected};
}

