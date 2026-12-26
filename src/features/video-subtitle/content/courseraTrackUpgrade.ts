/**
 * @file src/features/video-subtitle/content/courseraTrackUpgrade.ts
 * 文件职责：解决 Coursera 页面中 video 节点先于 Video.js 异步挂载 track[src] 导致的课程字幕运行时降级滞留问题。
 * 主要内容：检测当前页面是否存在可读取的 Coursera 课程字幕轨；若挂载瞬间尚未就绪，则先启动 HTML 媒体回退运行时，同时通过轻量 DOM 观察器与 loadedmetadata 事件在轨道出现后平滑切换至平台课程运行时。
 * 模块边界：本模块仅服务于非 userscript 的 Coursera 页面，不请求网络、不修改播放器节点也不保留全局状态；升级完成或外部卸载时必须立即断开观察器、移除事件并清理旧运行时。
 */
import {querySelectorAllDeep} from '@/src/shared/dom/shadowQuery';
import {getCourseCaptionRequest} from './courseCaptionData';

/** 检测文档中是否存在至少一个已发布可读 src 的 Coursera 字幕轨。 */
export function hasCourseraCourseTrack(doc: Document, href: string): boolean {
    let url: URL;
    try {
        url = new URL(href);
    } catch {
        return false;
    }
    return querySelectorAllDeep(doc, 'video')
        .some(video => getCourseCaptionRequest('coursera', url, video as HTMLVideoElement));
}

/** Coursera 首帧无轨道时先挂载回退运行时，待 Video.js 异步追加 track[src] 后原子升级为平台运行时。 */
export function mountCourseraWithTrackUpgrade(
    doc: Document,
    getHref: () => string,
    mountFallback: () => () => void,
    mountPlatform: () => () => void,
): () => void {
    let activeDispose: (() => void) | undefined = mountFallback();
    let upgraded = false;
    let disposed = false;
    let scheduled = false;

    const cleanupWatchers = () => {
        observer.disconnect();
        doc.removeEventListener('loadedmetadata', onMetadata, true);
    };
    const check = () => {
        scheduled = false;
        if (disposed || upgraded || !hasCourseraCourseTrack(doc, getHref())) return;
        upgraded = true;
        cleanupWatchers();
        const previous = activeDispose;
        activeDispose = undefined;
        previous?.();
        activeDispose = mountPlatform();
    };
    const scheduleCheck = () => {
        if (disposed || upgraded || scheduled) return;
        scheduled = true;
        queueMicrotask(check);
    };
    const onMetadata = (event: Event) => {
        if ((event.target as Element | null)?.tagName === 'VIDEO') scheduleCheck();
    };
    const observer = new MutationObserver(records => {
        for (const record of records) {
            if (record.type === 'attributes') {
                if ((record.target as Element).tagName === 'TRACK') { scheduleCheck(); return; }
                continue;
            }
            for (const node of record.addedNodes) {
                if (node.nodeType === 1) {
                    const element = node as Element;
                    if (element.tagName === 'TRACK' || element.tagName === 'VIDEO' || element.querySelector('track')) {
                        scheduleCheck();
                        return;
                    }
                }
            }
        }
    });
    if (doc.documentElement) {
        observer.observe(doc.documentElement, {childList: true, subtree: true, attributes: true, attributeFilter: ['src']});
    }
    doc.addEventListener('loadedmetadata', onMetadata, true);

    return () => {
        disposed = true;
        cleanupWatchers();
        const previous = activeDispose;
        activeDispose = undefined;
        previous?.();
    };
}
